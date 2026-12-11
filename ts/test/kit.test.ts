import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
	AgySession,
	AgySessionPool,
	AgyTurnAccumulator,
	budgetPromptBlocks,
	buildAgyEnv,
	cleanCliOutput,
	createAgyToolWorkspace,
	discoverAgyAppDataDir,
	formatAgyUserEvent,
	guardInlinePrompt,
	normalizeAppDataDir,
	parseAgyModelsOutput,
	parseAgyStreamLine,
	parseAgyUsageOutput,
	resolveAgyModelFlags,
	runAgyTurn,
	setupWorkerWorkspace,
} from "../src/index.ts";

test("binary helpers: strip proxy env vars, normalize relative app_data_dir, and discover newest profile", async () => {
	const env = buildAgyEnv({
		PATH: "/usr/bin",
		HTTP_PROXY: "http://127.0.0.1:8080",
		https_proxy: "http://127.0.0.1:8080",
		ALL_PROXY: "socks5://127.0.0.1:1080",
		KEEP_ME: "1",
	});
	assert.equal(env.HTTP_PROXY, undefined);
	assert.equal(env.https_proxy, undefined);
	assert.equal(env.ALL_PROXY, undefined);
	assert.equal(env.KEEP_ME, "1");

	assert.equal(normalizeAppDataDir("/home/alice/.gemini/my-profile"), "my-profile");
	assert.equal(normalizeAppDataDir(" /custom-dir/ "), "custom-dir");

	const fakeGemini = await mkdtemp(path.join(os.tmpdir(), "agy-gemini-"));
	try {
		await mkdir(path.join(fakeGemini, "prof-old"), { recursive: true });
		await mkdir(path.join(fakeGemini, "prof-new"), { recursive: true });
		await writeFile(path.join(fakeGemini, "prof-old", "antigravity-oauth-token"), "tok-old");
		await new Promise((r) => setTimeout(r, 20));
		await writeFile(path.join(fakeGemini, "prof-new", "antigravity-oauth-token"), "tok-new");

		assert.equal(discoverAgyAppDataDir(fakeGemini, {}), "prof-new");
		assert.equal(discoverAgyAppDataDir(fakeGemini, { AGY_APP_DATA_DIR: "/abs/override-prof" }), "override-prof");
	} finally {
		await rm(fakeGemini, { recursive: true, force: true });
	}
});

test("binary parsers: clean ANSI/spinners, parse agy models & usage, and resolve non-conflicting model flags", () => {
	assert.equal(cleanCliOutput("\x1b[32mspinner\rready\x1b[0m"), "ready");

	const modelsRaw = [
		"Fetching...\rgemini-4-neon-low\tGemini 4 Neon (Low)",
		"gemini-4-neon-high       Gemini 4 Neon (High)",
		"gemini-pro-orchestrator  Orchestrator",
	].join("\n");
	const models = parseAgyModelsOutput(modelsRaw);
	assert.equal(models.length, 2);
	assert.deepEqual(models[0]?.effortSlugs, {
		low: "gemini-4-neon-low",
		high: "gemini-4-neon-high",
	});
	assert.deepEqual(resolveAgyModelFlags("gemini-4-neon", "low", models), ["--model", "gemini-4-neon-low"]);
	assert.deepEqual(resolveAgyModelFlags("gemini-4-neon-high", "low", models), ["--model", "gemini-4-neon-high"]);
	assert.deepEqual(resolveAgyModelFlags("custom-base", "medium", models), ["--model", "custom-base", "--effort", "medium"]);

	const usageRaw = [
		"Quota:",
		"Gemini Models          Weekly Limit Remaining     44%   2026-12-08 06:04 UTC",
		"Gemini Models          Five Hour Limit Remaining  89%   2026-12-05 15:34 UTC",
		"Other Models           Weekly Limit Remaining     100%  1970-01-01 00:00 UTC",
	].join("\n");
	const usage = parseAgyUsageOutput(usageRaw, 1000);
	assert.equal(usage.groups.length, 2);
	assert.equal(usage.groups[0]?.buckets[0]?.remainingPercent, 44);
	assert.equal(usage.groups[0]?.buckets[0]?.resetTime, "2026-12-08T06:04Z");
	assert.equal(usage.groups[1]?.buckets[0]?.resetTime, undefined);
});

test("events & AgyTurnAccumulator: retry draft rollback, MCP tool parsing, and short-turn fallback", () => {
	const resets: string[] = [];
	const acc = new AgyTurnAccumulator({ onTextReset: (t) => resets.push(t) });

	const lines = [
		JSON.stringify({ event: "init", conversation_id: "11111111-1111-4111-8111-111111111111" }),
		JSON.stringify({
			event: "step_update",
			step_update: { step_index: 1, step_type: "agent_response", state: "ACTIVE", text_delta: "Bad draft " },
		}),
		// Retry jump without tool step -> should discard "Bad draft "
		JSON.stringify({
			event: "step_update",
			step_update: { step_index: 2, step_type: "agent_response", state: "DONE", text_delta: "Good intro. " },
		}),
		JSON.stringify({
			event: "step_update",
			step_update: {
				step_index: 3,
				step_type: "tool",
				state: "ACTIVE",
				tool_name: "call_mcp_tool",
				tool_info: {
					parameters: {
						ServerName: "host-tools",
						ToolName: "lookup",
						Arguments: { id: "T-1" },
					},
				},
			},
		}),
		JSON.stringify({
			event: "step_update",
			step_update: { step_index: 4, step_type: "agent_response", state: "DONE", text_delta: "Final answer." },
		}),
		JSON.stringify({
			event: "result",
			result: {
				conversation_id: "11111111-1111-4111-8111-111111111111",
				status: "SUCCESS",
				response: "Good intro. Final answer.",
				usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 80 },
			},
		}),
	];

	let sawMcpTool: string | undefined;
	for (const line of lines) {
		const ev = parseAgyStreamLine(line);
		assert.ok(ev);
		if (ev.type === "toolStep") sawMcpTool = `${ev.mcpServer}:${ev.mcpTool}`;
		acc.handleEvent(ev);
	}

	assert.equal(sawMcpTool, "host-tools:lookup");
	assert.equal(resets.length, 1);
	const snap = acc.snapshot();
	assert.equal(snap.text, "Good intro. Final answer.");
	assert.equal(snap.usage?.cacheReadTokens, 80);

	// Short-turn fallback when no deltas arrived
	const shortAcc = new AgyTurnAccumulator();
	shortAcc.handleEvent(
		parseAgyStreamLine(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "PONG" } }))!,
	);
	assert.equal(shortAcc.snapshot().text, "PONG");
});

test("guard: keeps inline prompt below budget while preserving pinned head and verbatim tail", () => {
	const blocks = [
		{ label: "[goal]", text: "PINNED GOAL ANCHOR", pinned: true },
		{ label: "[tool:read]", text: "A".repeat(8_000), offloadable: true },
		{ label: "[middle-1]", text: "M".repeat(8_000) },
		{ label: "[middle-2]", text: "N".repeat(8_000) },
		{ label: "[user-latest]", text: "LATEST USER ANSWER MUST SURVIVE VERBATIM", neverOffload: true },
	];
	const guarded = budgetPromptBlocks(blocks, { maxBytes: 4_500, offloadThresholdBytes: 2_000 });
	assert.equal(guarded.truncated, true);
	assert.ok(guarded.byteLength <= 4_500, `Expected <= 4500 bytes, got ${guarded.byteLength}`);
	assert.ok(guarded.promptText.includes("PINNED GOAL ANCHOR"));
	assert.ok(guarded.promptText.includes("LATEST USER ANSWER MUST SURVIVE VERBATIM"));
	assert.ok(guarded.stagedFiles.has("full-transcript"));

	const single = guardInlinePrompt("X".repeat(5_000) + "TAIL_MARKER", { maxBytes: 2_000 });
	assert.equal(single.truncated, true);
	assert.ok(single.promptText.includes("TAIL_MARKER"));
	assert.ok(single.stagedFiles.has("user-input"));
});

test("Pattern A E2E: runAgyTurn streams NDJSON, feeds stdin, writes trace, and PreToolUse blocks dangerous cmds", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "agy-kit-pattern-a-"));
	try {
		await setupWorkerWorkspace({ cwd: dir, blockedCommands: ["rm -rf /", "git push --force"] });
		const guardScript = path.join(dir, ".agents", "pre-tool-guard.mjs");

		const denied = JSON.parse(
			execFileSync(process.execPath, [guardScript], {
				input: JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "sudo rm -rf /" } } }),
				encoding: "utf8",
			}),
		);
		assert.equal(denied.decision, "deny");

		const allowed = JSON.parse(
			execFileSync(process.execPath, [guardScript], {
				input: JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "ls -la" } } }),
				encoding: "utf8",
			}),
		);
		assert.equal(allowed.decision, "allow");

		// Create fake one-shot agy executable
		const fakeAgy = path.join(dir, "fake-agy.mjs");
		await writeFile(
			fakeAgy,
			`#!/usr/bin/env node
import * as fs from "node:fs";
const prompt = fs.readFileSync(0, "utf8").trim();
const cid = "22222222-2222-4222-8222-222222222222";
console.log(JSON.stringify({ event: "init", conversation_id: cid }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "ACTIVE", text_delta: "ECHO: " } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "DONE", text_delta: prompt } }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: cid, status: "SUCCESS", response: "ECHO: " + prompt } }));
`,
			{ mode: 0o755 },
		);

		const traceFile = path.join(dir, "trace.ndjson");
		const deltas: string[] = [];
		const result = await runAgyTurn({
			prompt: "hello pattern A",
			cwd: dir,
			commandPrefix: [process.execPath, fakeAgy],
			traceFile,
			onTextDelta: (d) => deltas.push(d),
		});

		assert.equal(result.status, "SUCCESS");
		assert.equal(result.conversationId, "22222222-2222-4222-8222-222222222222");
		assert.equal(result.text, "ECHO: hello pattern A");
		assert.deepEqual(deltas, ["ECHO: ", "hello pattern A"]);

		const traceLines = (await readFile(traceFile, "utf8")).trim().split("\n");
		assert.equal(traceLines.length, 4);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("Pattern B E2E: AgySession bidirectional turns, Unix-socket MCP tool bridge, confined read_file guard & pool", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "agy-kit-pattern-b-"));
	try {
		// Verify confined read_file guard blocks escapes and allows staged context files
		const ws = await createAgyToolWorkspace({
			systemPrompt: "Test",
			stagedContextFiles: new Map([["doc1", "hello staged"]]),
		});
		try {
			const guardPath = path.join(ws.cwd, ".agents", "guard-read-file.mjs");
			const stagedFile = path.join(ws.contextDir, "doc1.txt");
			const allowRes = JSON.parse(
				execFileSync(process.execPath, [guardPath], {
					input: JSON.stringify({ toolCall: { name: "read_file", args: { Path: stagedFile } } }),
					encoding: "utf8",
				}),
			);
			assert.equal(allowRes.decision, "allow");

			const outsideFile = path.join(dir, "secret.txt");
			await writeFile(outsideFile, "secret");
			const escapeLink = path.join(ws.contextDir, "escape.txt");
			await symlink(outsideFile, escapeLink);
			const denyRes = JSON.parse(
				execFileSync(process.execPath, [guardPath], {
					input: JSON.stringify({ toolCall: { name: "read_file", args: { Path: escapeLink } } }),
					encoding: "utf8",
				}),
			);
			assert.equal(denyRes.decision, "deny");
		} finally {
			await ws.close();
		}

		// Fake bidirectional agy process that boots the real `.agents/mcp-bridge.mjs` from `.agents/mcp_config.json`
		// and executes an actual MCP `tools/call` on turn 1, then stays alive for turn 2!
		const fakeBidiAgy = path.join(dir, "fake-bidi-agy.mjs");
		await writeFile(
			fakeBidiAgy,
			`#!/usr/bin/env node
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

const cfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), ".agents", "mcp_config.json"), "utf8"));
const srv = cfg.mcpServers["host-tools"];
const mcp = spawn(srv.command, srv.args, { env: { ...process.env, ...srv.env }, stdio: ["pipe", "pipe", "pipe"] });
const mcpRl = readline.createInterface({ input: mcp.stdout });
const mcpWaiters = new Map();
mcpRl.on("line", (ln) => {
	const msg = JSON.parse(ln);
	if (msg.id !== undefined && mcpWaiters.has(msg.id)) {
		const res = mcpWaiters.get(msg.id);
		mcpWaiters.delete(msg.id);
		res(msg);
	}
});
function rpc(id, method, params) {
	return new Promise((resolve) => {
		mcpWaiters.set(id, resolve);
		mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
	});
}

const cid = "33333333-3333-4333-8333-333333333333";
console.log(JSON.stringify({ event: "init", conversation_id: cid }));

let turn = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
	const msg = JSON.parse(line);
	turn++;
	const text = msg.message.content;
	if (turn === 1) {
		await rpc(1, "initialize", { protocolVersion: "2024-11-05" });
		const listed = await rpc(2, "tools/list", {});
		const callRes = await rpc(3, "tools/call", { name: "add", arguments: { a: 20, b: 22 } });
		const toolOut = callRes.result.content[0].text;
		const reply = "tools=" + listed.result.tools.length + " sum=" + toolOut + " q=" + text;
		console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "DONE", text_delta: reply } }));
		console.log(JSON.stringify({ event: "result", result: { conversation_id: cid, status: "SUCCESS", response: reply } }));
	} else {
		const reply = "turn2:" + text;
		console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 2, step_type: "agent_response", state: "DONE", text_delta: reply } }));
		console.log(JSON.stringify({ event: "result", result: { conversation_id: cid, status: "SUCCESS", response: reply } }));
	}
});
rl.on("close", () => {
	mcp.kill();
	process.exit(0);
});
`,
			{ mode: 0o755 },
		);

		const session = await AgySession.start({
			systemPrompt: "Test bidirectional agent",
			commandPrefix: [process.execPath, fakeBidiAgy],
			tools: [
				{
					name: "add",
					description: "Add two numbers",
					inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } },
				},
			],
			onToolCall: async (call) => {
				const sum = Number(call.arguments.a) + Number(call.arguments.b);
				return { content: [{ type: "text", text: String(sum) }] };
			},
		});

		const pool = new AgySessionPool({ maxSessions: 1, idleTimeoutMs: 60_000 });
		await pool.set("s1", session);

		const r1 = await session.send("compute");
		assert.equal(r1.status, "SUCCESS");
		assert.equal(r1.text, "tools=1 sum=42 q=compute");
		assert.equal(session.getConversationId(), "33333333-3333-4333-8333-333333333333");
		assert.equal(session.isAlive(), true);

		const r2 = await session.send("followup");
		assert.equal(r2.text, "turn2:followup");

		// Verify user event format
		assert.equal(formatAgyUserEvent("hi"), '{"event":"user","message":{"content":"hi"}}');

		await pool.closeAll();
		assert.equal(pool.size, 0);
		assert.equal(session.isAlive(), false);
		assert.equal(fs.existsSync(dir), true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
