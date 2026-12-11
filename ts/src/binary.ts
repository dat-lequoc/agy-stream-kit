import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type AgyEffort = "none" | "low" | "medium" | "high" | "xhigh" | "max";

export interface AgyInvocation {
	command: string;
	args: string[];
}

export interface DiscoveredAgyModel {
	id: string;
	name: string;
	effortSlugs?: Partial<Record<AgyEffort, string>>;
	rawSlug?: string;
}

export interface AgyQuotaBucket {
	id: string;
	label: string;
	window?: "5h" | "7d";
	remainingPercent: number;
	remainingFraction: number;
	resetTime?: string;
}

export interface AgyQuotaGroup {
	displayName: string;
	buckets: AgyQuotaBucket[];
}

export interface AgyQuotaSnapshot {
	groups: AgyQuotaGroup[];
	fetchedAt: number;
}

const EFFORT_SUFFIX_RE = /^(.+)-(none|low|medium|high|xhigh|max)$/i;
const DISPLAY_EFFORT_RE = /\s*\((none|low|medium|high|xhigh|max)\)\s*$/i;
const VALID_EFFORTS = new Set<AgyEffort>(["none", "low", "medium", "high", "xhigh", "max"]);

const PROXY_ENV_KEYS = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
] as const;

function isExecutableFile(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.X_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function knownBinaryDirs(env: NodeJS.ProcessEnv, homeDir: string): string[] {
	if (process.platform === "win32") {
		const appData = env.APPDATA ?? path.win32.join(homeDir, "AppData", "Roaming");
		const localAppData = env.LOCALAPPDATA ?? path.win32.join(homeDir, "AppData", "Local");
		return [
			path.win32.join(homeDir, ".local", "bin"),
			path.win32.join(localAppData, "Programs", "antigravity-cli"),
			path.win32.join(appData, "npm"),
		];
	}
	return [
		path.posix.join(homeDir, ".local", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		...(env.USER ? [path.posix.join("/etc/profiles/per-user", env.USER, "bin")] : []),
		path.posix.join(homeDir, ".nix-profile", "bin"),
		"/run/current-system/sw/bin",
	];
}

/**
 * Split a shell-like command string (e.g. `AGY_CMD="my-wrapper run p1 --"`) into argv tokens.
 */
export function splitCommandString(raw: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escape = false;

	for (const ch of raw.trim()) {
		if (escape) {
			current += ch;
			escape = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escape = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			else current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current) tokens.push(current);
	return tokens;
}

/** Locate the `agy` executable via `AGY_BIN`, `PATH`, or common user install directories. */
export function findAgyBinary(env: NodeJS.ProcessEnv = process.env): string | null {
	const explicit = env.AGY_BIN?.trim();
	if (explicit) {
		const resolved = path.resolve(explicit);
		if (isExecutableFile(resolved)) return resolved;
	}

	const names = process.platform === "win32" ? ["agy.exe", "agy.cmd"] : ["agy"];
	const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
	const dirs = [...pathDirs, ...knownBinaryDirs(env, os.homedir())];

	for (const exe of names) {
		for (const dir of dirs) {
			const candidate = path.resolve(dir, exe);
			if (isExecutableFile(candidate)) return candidate;
		}
	}
	return null;
}

/**
 * Normalize an `--app_data_dir` value to a relative directory name under `~/.gemini/`.
 * Passing an absolute path to `agy --app_data_dir` fails at startup with `must not be absolute`.
 */
export function normalizeAppDataDir(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	return path.isAbsolute(trimmed) ? path.basename(trimmed) : trimmed.replace(/^\/+|\/+$/g, "");
}

/**
 * Auto-discover a relative `--app_data_dir` profile name under `~/.gemini/` holding a
 * non-empty `antigravity-oauth-token` file (checking `AGY_APP_DATA_DIR` first, then
 * `~/.gemini/antigravity-cli`, then the most recently modified profile).
 */
export function discoverAgyAppDataDir(
	geminiRoot: string = path.join(os.homedir(), ".gemini"),
	env: NodeJS.ProcessEnv = process.env,
): string {
	const explicit = normalizeAppDataDir(env.AGY_APP_DATA_DIR ?? "");
	if (explicit) return explicit;

	if (!fs.existsSync(geminiRoot)) return "";
	const defaultToken = path.join(geminiRoot, "antigravity-cli", "antigravity-oauth-token");
	try {
		if (fs.statSync(defaultToken).size > 0) return "antigravity-cli";
	} catch {
		// fall through to scan sibling profile dirs
	}

	const candidates: Array<{ mtimeMs: number; name: string }> = [];
	try {
		for (const entry of fs.readdirSync(geminiRoot, { withFileTypes: true })) {
			if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
			const tok = path.join(geminiRoot, entry.name, "antigravity-oauth-token");
			try {
				const st = fs.statSync(tok);
				if (st.isFile() && st.size > 0) {
					candidates.push({ mtimeMs: st.mtimeMs, name: entry.name });
				}
			} catch {
				// ignore unreadable entries
			}
		}
	} catch {
		return "";
	}
	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
	return candidates[0]?.name ?? "";
}

/**
 * Build a clean child environment for `agy`:
 * - Strips `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` (upper & lower case) because
 *   the shipped `agy` binary exits silently when proxy env vars are present.
 * - Ensures `~/.local/bin` is on `PATH`.
 */
export function buildAgyEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	extraEnv: Record<string, string> = {},
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv, ...extraEnv };
	for (const key of PROXY_ENV_KEYS) {
		delete env[key];
	}
	const localBin = path.join(os.homedir(), ".local", "bin");
	const curPath = env.PATH ?? "";
	const parts = curPath.split(path.delimiter).filter(Boolean);
	if (!parts.includes(localBin)) {
		env.PATH = [localBin, ...parts].join(path.delimiter);
	}
	return env;
}

/**
 * Resolve the executable and argv for running `agy`.
 * Supports:
 * - explicit `commandPrefix` (e.g. `["my-wrapper", "run", "profile", "--"]`)
 * - `AGY_CMD` environment override (shell-split)
 * - plain `agy` binary lookup + optional relative `--app_data_dir=<name>`
 */
export function resolveAgyInvocation(
	agyArgs: string[],
	options: {
		commandPrefix?: string[];
		appDataDir?: string;
		env?: NodeJS.ProcessEnv;
	} = {},
): AgyInvocation | null {
	const env = options.env ?? process.env;
	let prefix = options.commandPrefix?.filter(Boolean) ?? [];
	if (prefix.length === 0 && env.AGY_CMD?.trim()) {
		prefix = splitCommandString(env.AGY_CMD);
	}

	if (prefix.length > 0) {
		return {
			command: prefix[0]!,
			args: [...prefix.slice(1), ...agyArgs],
		};
	}

	const agyBin = findAgyBinary(env);
	if (!agyBin) return null;

	const extra: string[] = [];
	const relAppDir = normalizeAppDataDir(options.appDataDir ?? env.AGY_APP_DATA_DIR ?? "");
	const alreadyHasAppDir = agyArgs.some(
		(a) =>
			a === "--app_data_dir" ||
			a === "--app-data-dir" ||
			a.startsWith("--app_data_dir=") ||
			a.startsWith("--app-data-dir="),
	);
	if (relAppDir && !alreadyHasAppDir) {
		extra.push(`--app_data_dir=${relAppDir}`);
	}

	return {
		command: agyBin,
		args: [...extra, ...agyArgs],
	};
}

/** Strip ANSI CSI/OSC sequences and `\r` spinner frames from CLI output. */
export function cleanCliOutput(raw: string): string {
	const noAnsi = raw
		.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "");
	return noAnsi
		.split("\n")
		.map((line) => {
			const idx = line.lastIndexOf("\r");
			return idx >= 0 ? line.slice(idx + 1) : line;
		})
		.join("\n");
}

export function parseAgyVersion(raw: string): string | null {
	const cleaned = cleanCliOutput(raw).trim();
	const match = cleaned.match(/\b(\d+\.\d+\.\d+)\b/);
	return match?.[1] ?? null;
}

/**
 * Parse `agy models` output (both non-TTY TSV and TTY space-padded columns)
 * into family-grouped `DiscoveredAgyModel[]`.
 */
export function parseAgyModelsOutput(raw: string): DiscoveredAgyModel[] {
	const cleaned = cleanCliOutput(raw);
	const families = new Map<string, DiscoveredAgyModel>();
	const order: string[] = [];

	for (const rawLine of cleaned.split("\n")) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = line.match(/^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/i);
		if (!match) continue;
		const slug = match[1]!;
		const displayName = match[2]!.trim();

		const slugEffort = slug.match(EFFORT_SUFFIX_RE);
		const displayEffort = displayName.match(DISPLAY_EFFORT_RE);

		if (slugEffort && displayEffort) {
			const baseId = slugEffort[1]!;
			const effort = slugEffort[2]!.toLowerCase() as AgyEffort;
			const baseName = displayName.replace(DISPLAY_EFFORT_RE, "").trim() || baseId;
			let existing = families.get(baseId);
			if (!existing) {
				existing = { id: baseId, name: baseName, effortSlugs: {} };
				families.set(baseId, existing);
				order.push(baseId);
			}
			existing.effortSlugs = { ...existing.effortSlugs, [effort]: slug };
		} else if (!families.has(slug)) {
			families.set(slug, { id: slug, name: displayName, rawSlug: slug });
			order.push(slug);
		}
	}

	return order.map((id) => families.get(id)!);
}

/**
 * Parse `agy usage` output into structured quota buckets.
 * Ignores `1970-01-01` placeholder timestamps.
 */
export function parseAgyUsageOutput(raw: string, nowMs: number = Date.now()): AgyQuotaSnapshot {
	const cleaned = cleanCliOutput(raw);
	const groupsMap = new Map<string, AgyQuotaGroup>();
	const groupOrder: string[] = [];

	for (const rawLine of cleaned.split("\n")) {
		const line = rawLine.trim();
		if (!line || /^Quota:?$/i.test(line)) continue;
		const match = line.match(
			/^(.+?)(?:\t+|\s{2,})(.+?)(?:\t+|\s+)(\d+(?:\.\d+)?)%(?:(?:\t+|\s+)(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}Z|\s+\d{2}:\d{2}\s+UTC)))?\s*$/i,
		);
		if (!match) continue;
		const groupName = match[1]!.trim();
		const bucketRaw = match[2]!.trim();
		const pct = Number(match[3]);
		const rawTime = match[4]?.trim();

		let resetTime: string | undefined;
		if (rawTime) {
			const normalizedIso = /^\d{4}-\d{2}-\d{2}T/.test(rawTime)
				? rawTime
				: rawTime.replace(/\s+UTC$/i, "Z").replace(" ", "T");
			if (!normalizedIso.startsWith("1970-01-01")) {
				resetTime = normalizedIso;
			}
		}

		const isFiveHour = /five\s*hour|5\s*h/i.test(bucketRaw);
		const isWeekly = /weekly|7\s*d/i.test(bucketRaw);
		const windowLabel: "5h" | "7d" | undefined = isFiveHour ? "5h" : isWeekly ? "7d" : undefined;
		const label = isFiveHour
			? "5-hour limit"
			: isWeekly
				? "Weekly limit"
				: bucketRaw.replace(/\s+remaining$/i, "");

		const bucket: AgyQuotaBucket = {
			id: `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${windowLabel ?? bucketRaw.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
			label,
			...(windowLabel ? { window: windowLabel } : {}),
			remainingPercent: pct,
			remainingFraction: Math.max(0, Math.min(1, pct / 100)),
			...(resetTime ? { resetTime } : {}),
		};

		let grp = groupsMap.get(groupName);
		if (!grp) {
			grp = { displayName: groupName, buckets: [] };
			groupsMap.set(groupName, grp);
			groupOrder.push(groupName);
		}
		grp.buckets.push(bucket);
	}

	return {
		groups: groupOrder.map((name) => groupsMap.get(name)!),
		fetchedAt: nowMs,
	};
}

/**
 * Resolve exact `--model` (and optional `--effort`) CLI flags without emitting
 * conflicting `--model <slug>-high --effort low` pairs.
 */
export function resolveAgyModelFlags(
	modelId?: string,
	effort?: AgyEffort,
	discoveredModels: readonly DiscoveredAgyModel[] = [],
): string[] {
	const cleanModel = modelId?.trim();
	const cleanEffort = effort && VALID_EFFORTS.has(effort) ? effort : undefined;

	if (!cleanModel) {
		return cleanEffort ? ["--effort", cleanEffort] : [];
	}

	const entry = discoveredModels.find((m) => m.id === cleanModel);
	if (entry?.effortSlugs) {
		if (cleanEffort && entry.effortSlugs[cleanEffort]) {
			return ["--model", entry.effortSlugs[cleanEffort]!];
		}
		for (const pref of ["high", "medium", "xhigh", "low", "max"] as const) {
			if (entry.effortSlugs[pref]) return ["--model", entry.effortSlugs[pref]!];
		}
	}
	if (entry?.rawSlug) {
		return ["--model", entry.rawSlug];
	}
	if (EFFORT_SUFFIX_RE.test(cleanModel)) {
		return ["--model", cleanModel];
	}
	return cleanEffort ? ["--model", cleanModel, "--effort", cleanEffort] : ["--model", cleanModel];
}

export function execAgyCommand(
	invocation: AgyInvocation,
	options: { timeoutMs?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(
			invocation.command,
			invocation.args,
			{
				cwd: options.cwd ?? os.tmpdir(),
				env: options.env ?? buildAgyEnv(),
				windowsHide: true,
				timeout: options.timeoutMs ?? 20_000,
				killSignal: "SIGKILL",
				maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				if (error) {
					const detail = cleanCliOutput(String(stderr || stdout || error.message)).trim();
					reject(new Error(detail || error.message));
				} else {
					resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
				}
			},
		);
	});
}

export async function readAgyVersion(options: { commandPrefix?: string[]; appDataDir?: string } = {}): Promise<string | null> {
	const inv = resolveAgyInvocation(["--version"], options);
	if (!inv) return null;
	try {
		const { stdout, stderr } = await execAgyCommand(inv, { timeoutMs: 8_000 });
		return parseAgyVersion(stdout) ?? parseAgyVersion(stderr);
	} catch {
		return null;
	}
}

export async function listAgyModels(options: { commandPrefix?: string[]; appDataDir?: string } = {}): Promise<DiscoveredAgyModel[]> {
	const inv = resolveAgyInvocation(["models"], options);
	if (!inv) return [];
	const { stdout } = await execAgyCommand(inv, { timeoutMs: 25_000 });
	return parseAgyModelsOutput(stdout);
}

export async function fetchAgyUsage(options: { commandPrefix?: string[]; appDataDir?: string } = {}): Promise<AgyQuotaSnapshot> {
	const inv = resolveAgyInvocation(["usage"], options);
	if (!inv) throw new Error("agy binary not found");
	const { stdout } = await execAgyCommand(inv, { timeoutMs: 25_000 });
	return parseAgyUsageOutput(stdout);
}
