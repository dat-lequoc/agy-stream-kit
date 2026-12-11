import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { stagedContextPlaceholder } from "./guard.ts";

export const AGY_MCP_TIMEOUT_SECONDS = 86_400;
const PROGRESS_HEARTBEAT_MS = 30_000;
const PRIVATE_FILE_MODE = 0o600;
const EXECUTABLE_FILE_MODE = 0o700;

export interface HostToolSpec {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface HostContentBlock {
	type: "text" | "image";
	text?: string;
	data?: string;
	mimeType?: string;
}

export interface HostToolResult {
	content: HostContentBlock[];
	isError?: boolean;
}

export interface HostToolCall {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	rpcId: string | number;
	progressToken?: string | number;
}

export interface StagedImage {
	data: string;
	mimeType: string;
}

export interface CreateAgyToolWorkspaceOptions {
	agentName?: string;
	mcpServerName?: string;
	systemPrompt: string;
	tools?: readonly HostToolSpec[];
	attachedImages?: ReadonlyMap<string, StagedImage>;
	stagedContextFiles?: ReadonlyMap<string, string>;
	/** Allow confined built-in `read_file` on staged `.agy-images/` and `.agy-context/` dirs (default true). */
	allowReadFileInStagedDirs?: boolean;
	/** Async callback mode: return a `HostToolResult` (can await arbitrary I/O or human input). */
	onToolCall?: (call: HostToolCall) => Promise<HostToolResult> | HostToolResult;
	/** Manual hold/resume mode: receives pending call; resolve later via `bridge.resolveToolCall(call.id, result)`. */
	onPendingToolCall?: (call: HostToolCall) => void;
	onError?: (error: Error) => void;
}

export interface AgyToolWorkspace {
	cwd: string;
	agentName: string;
	mcpServerName: string;
	socketPath: string;
	imagesDir: string;
	contextDir: string;
	/** User-owned PID of the `agy` parent that launched `mcp-bridge.mjs` (when connected). */
	getAgyPid(): number | null;
	stageTurnInputs(
		attachedImages?: ReadonlyMap<string, StagedImage>,
		stagedContextFiles?: ReadonlyMap<string, string>,
	): Promise<void>;
	resolvePlaceholders(promptText: string): string;
	resolveToolCall(callId: string, result: HostToolResult): boolean;
	getPendingToolCalls(): HostToolCall[];
	close(): Promise<void>;
}

export function stagedImagePlaceholder(id: string): string {
	return `__AGY_IMAGE_${id}__`;
}

function imageExtForMime(mimeType: string): string {
	switch (mimeType.toLowerCase()) {
		case "image/jpeg":
		case "image/jpg":
			return "jpg";
		case "image/webp":
			return "webp";
		case "image/gif":
			return "gif";
		default:
			return "png";
	}
}

function constantTimeMatch(expected: string, candidate: string): boolean {
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(candidate, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

const BLOCKED_BUILTINS_MATCHER = [
	"manage_task",
	"list_resources",
	"read_resource",
	"run_command",
	"view_file",
	"write_to_file",
	"write_file",
	"edit_file",
	"replace_file_content",
	"multi_replace_file_content",
	"grep_search",
	"find_by_name",
	"list_dir",
	"ask_question",
	"search_web",
	"read_url_content",
	"browser_.*",
	"invoke_subagent",
	"define_subagent",
	"schedule",
].join("|");

/**
 * Self-contained zero-dependency Node stdio MCP server spawned by `agy`.
 * Bridges JSON-RPC 2.0 stdio <-> host Unix domain socket (`0600`) so it works even
 * across container/VPN network namespaces where `127.0.0.1` is isolated.
 */
const STDIO_MCP_BRIDGE_SCRIPT = `#!/usr/bin/env node
import * as net from "node:net";
import * as readline from "node:readline";

const socketPath = process.argv[2];
const serverName = process.argv[3] || "host-tools";
const authToken = process.env.AGY_KIT_BRIDGE_TOKEN || "";
if (!socketPath) {
	process.stderr.write("agy-mcp-bridge: missing socketPath\\n");
	process.exit(2);
}

function writeJsonRpc(msg) {
	process.stdout.write(JSON.stringify(msg) + "\\n");
}

const pending = new Map();
let connected = false;
const outboundQueue = [];
const sock = net.createConnection(socketPath);
sock.setEncoding("utf8");

function sendToHost(payload) {
	const line = JSON.stringify(payload) + "\\n";
	if (connected) sock.write(line);
	else outboundQueue.push(line);
}

sock.on("connect", () => {
	connected = true;
	sock.write(JSON.stringify({ type: "hello", token: authToken, pid: process.pid, ppid: process.ppid }) + "\\n");
	while (outboundQueue.length > 0) sock.write(outboundQueue.shift());
});

let sockBuf = "";
sock.on("data", (chunk) => {
	sockBuf += chunk;
	let nl;
	while ((nl = sockBuf.indexOf("\\n")) >= 0) {
		const raw = sockBuf.slice(0, nl).trim();
		sockBuf = sockBuf.slice(nl + 1);
		if (!raw) continue;
		let msg;
		try { msg = JSON.parse(raw); } catch { continue; }
		if (msg.type === "list_result") {
			if (pending.delete(msg.rpcId)) {
				writeJsonRpc({ jsonrpc: "2.0", id: msg.rpcId, result: { tools: msg.tools || [] } });
			}
		} else if (msg.type === "call_result") {
			if (pending.delete(msg.rpcId)) {
				writeJsonRpc({ jsonrpc: "2.0", id: msg.rpcId, result: msg.result });
			}
		} else if (msg.type === "progress" && msg.progressToken !== undefined) {
			writeJsonRpc({
				jsonrpc: "2.0",
				method: "notifications/progress",
				params: {
					progressToken: msg.progressToken,
					progress: msg.progress ?? 1,
					message: "Waiting for host tool result",
				},
			});
		}
	}
});

sock.on("close", () => {
	for (const [rpcId] of pending) {
		writeJsonRpc({
			jsonrpc: "2.0",
			id: rpcId,
			result: { content: [{ type: "text", text: "Host tool bridge closed." }], isError: true },
		});
	}
	pending.clear();
});

sock.on("error", () => process.exit(1));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let msg;
	try { msg = JSON.parse(trimmed); } catch { return; }
	if (!msg || typeof msg !== "object") return;
	const { id, method } = msg;

	if (method === "initialize") {
		writeJsonRpc({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: msg.params?.protocolVersion || "2024-11-05",
				capabilities: { tools: {} },
				serverInfo: { name: serverName, version: "1.0.0" },
			},
		});
		return;
	}
	if (typeof method === "string" && method.startsWith("notifications/")) return;
	if (method === "ping") {
		if (id !== undefined) writeJsonRpc({ jsonrpc: "2.0", id, result: {} });
		return;
	}
	if (method === "tools/list") {
		pending.set(id, "list");
		sendToHost({ type: "list", rpcId: id });
		return;
	}
	if (method === "tools/call") {
		pending.set(id, "call");
		sendToHost({
			type: "call",
			rpcId: id,
			name: msg.params?.name || "",
			arguments: msg.params?.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments : {},
			progressToken: msg.params?._meta?.progressToken,
		});
		return;
	}
	if (id !== undefined) writeJsonRpc({ jsonrpc: "2.0", id, result: {} });
});

rl.on("close", () => {
	try { sock.end(); } catch {}
	process.exit(0);
});
`;

function buildReadFileGuardScript(allowedDirs: readonly string[]): string {
	return `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";

try {
	const raw = fs.readFileSync(0, "utf8");
	const payload = JSON.parse(raw || "{}");
	const args = payload?.toolCall?.args || payload?.tool_input || payload?.input || {};
	const candidate = typeof args.Path === "string" ? args.Path : typeof args.path === "string" ? args.path : "";
	if (!candidate) throw new Error("missing path");
	const stat = fs.lstatSync(candidate);
	if (!stat.isFile()) throw new Error("not a regular file");
	const resolved = fs.realpathSync(candidate);
	const allowedRoots = ${JSON.stringify(allowedDirs)}.map((d) => fs.realpathSync(d));
	if (allowedRoots.some((root) => resolved.startsWith(root + path.sep))) {
		process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");
		process.exit(0);
	}
} catch {}
process.stdout.write(JSON.stringify({
	decision: "deny",
	reason: "Built-in read_file is restricted strictly to staged image/context directories.",
}) + "\\n");
`;
}

const DENY_BUILTIN_HOOK_SCRIPT = `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
	decision: "deny",
	reason: "Built-in CLI tools are disabled in this session. Call only the declared host MCP tools.",
}) + "\\n");
`;

function formatInlineToolReference(mcpServerName: string, tools: readonly HostToolSpec[]): string {
	if (tools.length === 0) return "";
	const lines = [
		"",
		`## Host MCP Tools (ServerName: "${mcpServerName}")`,
		`Call these tools exclusively via \`call_mcp_tool\` with all three top-level fields:`,
		`\`{"ServerName": "${mcpServerName}", "ToolName": "<tool_name>", "Arguments": { ... }}\``,
		"Never omit `ServerName` or `ToolName`. Every tool's `Arguments` schema is inlined below:",
		"",
	];
	for (const tool of tools) {
		lines.push(`### \`${tool.name}\` (\`ServerName: "${mcpServerName}"\`, \`ToolName: "${tool.name}"\`)`);
		if (tool.description) lines.push(tool.description);
		lines.push(`Arguments schema: \`${JSON.stringify(tool.inputSchema)}\``);
		lines.push("");
	}
	return lines.join("\n");
}

/**
 * Create an isolated Pattern B temp workspace with:
 * - `.agents/agents/<agentName>/agent.md` (`mainAgent: true`)
 * - `.agents/hooks.json` denying built-ins (and confining `read_file` to staged dirs)
 * - `.agents/mcp_config.json` (`timeoutSeconds: 86400`) + Unix-socket MCP bridge
 */
export async function createAgyToolWorkspace(options: CreateAgyToolWorkspaceOptions): Promise<AgyToolWorkspace> {
	const agentName = options.agentName ?? "host-agent";
	const mcpServerName = options.mcpServerName ?? "host-tools";
	const allowReadFile = options.allowReadFileInStagedDirs !== false;
	const tools = [...(options.tools ?? [])];
	const allowedToolNames = new Set(tools.map((t) => t.name));

	const cwd = await mkdtemp(path.join(tmpdir(), "agy-kit-"));
	const agentsDir = path.join(cwd, ".agents");
	const customAgentDir = path.join(agentsDir, "agents", agentName);
	const imagesDir = path.join(cwd, ".agy-images");
	const contextDir = path.join(cwd, ".agy-context");

	await mkdir(customAgentDir, { recursive: true });
	await mkdir(imagesDir, { recursive: true, mode: 0o700 });
	await mkdir(contextDir, { recursive: true, mode: 0o700 });

	const stagedImagePaths = new Map<string, string>();
	const stagedContextPaths = new Map<string, string>();

	async function stageInputs(
		attachedImages?: ReadonlyMap<string, StagedImage>,
		stagedContextFiles?: ReadonlyMap<string, string>,
	): Promise<void> {
		if (attachedImages) {
			for (const [id, img] of attachedImages) {
				const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "_");
				const imgPath = path.join(imagesDir, `${safeId}.${imageExtForMime(img.mimeType)}`);
				await writeFile(imgPath, Buffer.from(img.data, "base64"), { mode: PRIVATE_FILE_MODE });
				stagedImagePaths.set(id, imgPath);
			}
		}
		if (stagedContextFiles) {
			for (const [id, text] of stagedContextFiles) {
				const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "_");
				const ctxPath = path.join(contextDir, `${safeId}.txt`);
				await writeFile(ctxPath, text, { encoding: "utf8", mode: PRIVATE_FILE_MODE });
				stagedContextPaths.set(id, ctxPath);
			}
		}
	}

	await stageInputs(options.attachedImages, options.stagedContextFiles);

	const agentMdParts = [
		"---",
		`name: ${agentName}`,
		"description: Host-managed agy stream-json bridge agent",
		...(allowReadFile ? ["tools:", "  - read_file"] : ["tools: []"]),
		"mainAgent: true",
		"---",
		options.systemPrompt || "You are a helpful assistant.",
	];
	if (allowReadFile) {
		agentMdParts.push(
			"",
			"## Staged Context & Images",
			`Built-in \`read_file\` is confined ONLY to staged files inside \`${imagesDir}\` and \`${contextDir}\`. Use host MCP tools for everything else.`,
		);
	}
	agentMdParts.push(formatInlineToolReference(mcpServerName, tools));
	await writeFile(path.join(customAgentDir, "agent.md"), agentMdParts.join("\n"), { mode: PRIVATE_FILE_MODE });

	// Write PreToolUse hooks
	const denyHookPath = path.join(agentsDir, "deny-builtin.mjs");
	await writeFile(denyHookPath, DENY_BUILTIN_HOOK_SCRIPT, { mode: EXECUTABLE_FILE_MODE });

	const preToolHooks: Array<Record<string, unknown>> = [
		{
			matcher: allowReadFile ? BLOCKED_BUILTINS_MATCHER : `${BLOCKED_BUILTINS_MATCHER}|read_file`,
			hooks: [{ type: "command", command: `"${process.execPath}" ./deny-builtin.mjs`, timeout: 5 }],
		},
	];
	if (allowReadFile) {
		const readGuardPath = path.join(agentsDir, "guard-read-file.mjs");
		await writeFile(readGuardPath, buildReadFileGuardScript([imagesDir, contextDir]), {
			mode: EXECUTABLE_FILE_MODE,
		});
		preToolHooks.push({
			matcher: "read_file",
			hooks: [{ type: "command", command: `"${process.execPath}" ./guard-read-file.mjs`, timeout: 5 }],
		});
	}

	await writeFile(
		path.join(agentsDir, "hooks.json"),
		JSON.stringify({ "agy-kit-lockdown": { enabled: true, PreToolUse: preToolHooks } }, null, 2) + "\n",
		{ mode: PRIVATE_FILE_MODE },
	);

	// Optional Unix-socket MCP bridge when host tools are declared
	const socketPath = path.join(cwd, "bridge.sock");
	const authToken = randomBytes(32).toString("hex");
	let server: net.Server | null = null;
	let agyPid: number | null = null;
	let closed = false;
	const sockets = new Set<net.Socket>();
	const pendingCalls = new Map<
		string,
		{ call: HostToolCall; socket: net.Socket; heartbeat?: NodeJS.Timeout }
	>();

	function resolveCallInternal(callId: string, result: HostToolResult): boolean {
		const entry = pendingCalls.get(callId);
		if (!entry) return false;
		pendingCalls.delete(callId);
		if (entry.heartbeat) clearInterval(entry.heartbeat);
		if (entry.socket.destroyed) return false;
		entry.socket.write(JSON.stringify({ type: "call_result", rpcId: entry.call.rpcId, result }) + "\n");
		return true;
	}

	if (tools.length > 0) {
		const bridgeScriptPath = path.join(agentsDir, "mcp-bridge.mjs");
		await writeFile(bridgeScriptPath, STDIO_MCP_BRIDGE_SCRIPT, { mode: EXECUTABLE_FILE_MODE });
		await writeFile(
			path.join(agentsDir, "mcp_config.json"),
			JSON.stringify(
				{
					mcpServers: {
						[mcpServerName]: {
							command: process.execPath,
							args: [bridgeScriptPath, socketPath, mcpServerName],
							env: { AGY_KIT_BRIDGE_TOKEN: authToken },
							timeoutSeconds: AGY_MCP_TIMEOUT_SECONDS,
						},
					},
				},
				null,
				2,
			) + "\n",
			{ mode: PRIVATE_FILE_MODE },
		);

		server = net.createServer((socket) => {
			sockets.add(socket);
			socket.setEncoding("utf8");
			let authenticated = false;
			let buf = "";

			socket.on("close", () => sockets.delete(socket));
			socket.on("error", () => sockets.delete(socket));

			socket.on("data", (chunk: string) => {
				buf += chunk;
				let nl: number;
				while ((nl = buf.indexOf("\n")) >= 0) {
					const raw = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!raw) continue;
					let msg: Record<string, unknown>;
					try {
						msg = JSON.parse(raw) as Record<string, unknown>;
					} catch {
						continue;
					}

					if (!authenticated) {
						if (msg.type === "hello" && typeof msg.token === "string" && constantTimeMatch(authToken, msg.token)) {
							authenticated = true;
							if (typeof msg.ppid === "number" && Number.isInteger(msg.ppid) && msg.ppid > 1) {
								agyPid = msg.ppid;
							}
							continue;
						}
						socket.destroy();
						return;
					}

					if (msg.type === "list") {
						socket.write(JSON.stringify({ type: "list_result", rpcId: msg.rpcId, tools }) + "\n");
						continue;
					}

					if (msg.type === "call") {
						const rpcId = msg.rpcId as string | number;
						const name = typeof msg.name === "string" ? msg.name : "";
						const args =
							typeof msg.arguments === "object" && msg.arguments !== null && !Array.isArray(msg.arguments)
								? (msg.arguments as Record<string, unknown>)
								: {};
						const progressToken =
							typeof msg.progressToken === "string" || typeof msg.progressToken === "number"
								? msg.progressToken
								: undefined;

						if (!allowedToolNames.has(name)) {
							socket.write(
								JSON.stringify({
									type: "call_result",
									rpcId,
									result: { content: [{ type: "text", text: `Unknown tool "${name}".` }], isError: true },
								}) + "\n",
							);
							continue;
						}

						const call: HostToolCall = {
							id: `agy_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
							name,
							arguments: args,
							rpcId,
							progressToken,
						};

						let tick = 0;
						const heartbeat =
							progressToken !== undefined
								? setInterval(() => {
										if (socket.destroyed) return;
										tick++;
										socket.write(JSON.stringify({ type: "progress", progressToken, progress: tick }) + "\n");
									}, PROGRESS_HEARTBEAT_MS)
								: undefined;
						heartbeat?.unref();

						pendingCalls.set(call.id, { call, socket, heartbeat });

						if (options.onPendingToolCall) {
							options.onPendingToolCall(call);
						} else if (options.onToolCall) {
							Promise.resolve(options.onToolCall(call))
								.then((res) => resolveCallInternal(call.id, res))
								.catch((err: unknown) => {
									const message = err instanceof Error ? err.message : String(err);
									resolveCallInternal(call.id, {
										content: [{ type: "text", text: `Tool "${name}" failed: ${message}` }],
										isError: true,
									});
								});
						} else {
							resolveCallInternal(call.id, {
								content: [{ type: "text", text: `No handler registered for tool "${name}".` }],
								isError: true,
							});
						}
					}
				}
			});
		});

		await new Promise<void>((resolve, reject) => {
			server!.once("error", reject);
			server!.listen(socketPath, () => {
				server!.off("error", reject);
				resolve();
			});
		});
		await chmod(socketPath, PRIVATE_FILE_MODE).catch(() => {});
	}

	return {
		cwd,
		agentName,
		mcpServerName,
		socketPath,
		imagesDir,
		contextDir,
		getAgyPid: () => agyPid,
		stageTurnInputs: async (imgs, ctx) => {
			if (!closed) await stageInputs(imgs, ctx);
		},
		resolvePlaceholders(promptText: string): string {
			let out = promptText;
			for (const [id, imgPath] of stagedImagePaths) {
				out = out.replaceAll(stagedImagePlaceholder(id), imgPath);
			}
			for (const [id, ctxPath] of stagedContextPaths) {
				out = out.replaceAll(stagedContextPlaceholder(id), ctxPath);
			}
			return out;
		},
		resolveToolCall: resolveCallInternal,
		getPendingToolCalls: () => [...pendingCalls.values()].map((e) => e.call),
		async close(): Promise<void> {
			if (closed) return;
			closed = true;
			for (const entry of pendingCalls.values()) {
				if (entry.heartbeat) clearInterval(entry.heartbeat);
				if (!entry.socket.destroyed) {
					try {
						entry.socket.write(
							JSON.stringify({
								type: "call_result",
								rpcId: entry.call.rpcId,
								result: { content: [{ type: "text", text: "Session closed." }], isError: true },
							}) + "\n",
						);
					} catch {
						// ignore
					}
				}
			}
			pendingCalls.clear();
			for (const sock of sockets) {
				try {
					sock.destroy();
				} catch {
					// ignore
				}
			}
			sockets.clear();
			if (server) {
				await new Promise<void>((resolve) => server!.close(() => resolve()));
				server = null;
			}
			await rm(cwd, { recursive: true, force: true }).catch(() => {});
		},
	};
}
