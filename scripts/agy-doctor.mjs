#!/usr/bin/env node
/**
 * Zero-dependency preflight diagnostic script for `agy` JSON CLI integrations.
 *
 * Usage:
 *   node scripts/agy-doctor.mjs [--json] [--live] [--app-data-dir <name>]
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	discoverAgyAppDataDir,
	fetchAgyUsage,
	findAgyBinary,
	listAgyModels,
	readAgyVersion,
	resolveAgyInvocation,
} from "../ts/src/binary.ts";
import { runAgyTurn } from "../ts/src/runner.ts";

const argv = process.argv.slice(2);
if (argv.includes("-h") || argv.includes("--help")) {
	console.log(
		[
			"Usage: node scripts/agy-doctor.mjs [options]",
			"",
			"Options:",
			"  --json                 Emit machine-readable JSON report",
			"  --live                 Run a live one-shot stream-json echo turn",
			"  --app-data-dir <name>  Explicit relative --app_data_dir under ~/.gemini/",
			"  -h, --help             Show this help message",
		].join("\n"),
	);
	process.exit(0);
}

const asJson = argv.includes("--json");
const runLive = argv.includes("--live");
const appDirIdx = argv.indexOf("--app-data-dir");
const explicitAppDir = appDirIdx >= 0 ? argv[appDirIdx + 1] : undefined;

const checks = [];

const agyBin = findAgyBinary();
const inv = resolveAgyInvocation(["--version"], { appDataDir: explicitAppDir });
checks.push({
	id: "binary",
	status: inv ? "ok" : "error",
	detail: inv ? `${inv.command}${agyBin && agyBin !== inv.command ? ` (agy=${agyBin})` : ""}` : "agy not found on PATH",
	remediation: inv ? undefined : "Install Antigravity CLI (`agy`) or set AGY_BIN / AGY_CMD.",
});

const proxyVarsPresent = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"].filter(
	(k) => Boolean(process.env[k]?.trim()),
);
checks.push({
	id: "proxy_env",
	status: proxyVarsPresent.length > 0 ? "warn" : "ok",
	detail:
		proxyVarsPresent.length > 0
			? `Detected proxy env vars (${proxyVarsPresent.join(", ")}); agy-stream-kit strips these automatically for child processes`
			: "No proxy env vars set",
});

const geminiRoot = path.join(os.homedir(), ".gemini");
const discoveredProfile = explicitAppDir || discoverAgyAppDataDir(geminiRoot);
const tokenExists =
	Boolean(discoveredProfile) &&
	fs.existsSync(path.join(geminiRoot, discoveredProfile, "antigravity-oauth-token"));
checks.push({
	id: "app_data_dir",
	status: discoveredProfile ? "ok" : "warn",
	detail: discoveredProfile
		? `Relative profile: ${discoveredProfile}${tokenExists ? " (oauth token present)" : ""}`
		: "No oauth token found under ~/.gemini/* (fine if using a custom AGY_CMD wrapper)",
});

let version = null;
let models = [];
let quota = null;

if (inv) {
	version = await readAgyVersion({ appDataDir: explicitAppDir });
	checks.push({
		id: "version",
		status: version ? "ok" : "warn",
		detail: version ? `agy ${version}` : "Could not read `agy --version`",
	});

	try {
		models = await listAgyModels({ appDataDir: explicitAppDir });
		checks.push({
			id: "models",
			status: models.length > 0 ? "ok" : "warn",
			detail:
				models.length > 0
					? `Discovered ${models.length} model families (${models.slice(0, 4).map((m) => m.id).join(", ")}${models.length > 4 ? ", ..." : ""})`
					: "No models parsed from `agy models`",
		});
	} catch (err) {
		checks.push({
			id: "models",
			status: "warn",
			detail: `agy models failed: ${err instanceof Error ? err.message : String(err)}`,
		});
	}

	try {
		quota = await fetchAgyUsage({ appDataDir: explicitAppDir });
		checks.push({
			id: "usage",
			status: quota.groups.length > 0 ? "ok" : "warn",
			detail:
				quota.groups.length > 0
					? quota.groups
							.map((g) => `${g.displayName}: ${g.buckets.map((b) => `${b.label}=${b.remainingPercent}%`).join(", ")}`)
							.join(" | ")
					: "No quota lines parsed from `agy usage`",
		});
	} catch (err) {
		checks.push({
			id: "usage",
			status: "warn",
			detail: `agy usage failed: ${err instanceof Error ? err.message : String(err)}`,
		});
	}

	if (runLive) {
		try {
			const live = await runAgyTurn({
				prompt: "Reply with exactly: PONG",
				appDataDir: explicitAppDir,
				effort: "low",
				disableSlashCommands: true,
				timeoutMs: 60_000,
			});
			checks.push({
				id: "live_stream_json",
				status: live.status.toUpperCase() === "SUCCESS" ? "ok" : "error",
				detail:
					live.status.toUpperCase() === "SUCCESS"
						? `Received stream-json turn (conv=${live.conversationId || "none"}, chars=${live.text.length})`
						: `Live turn failed (${live.status}): ${live.error || "unknown error"}`,
			});
		} catch (err) {
			checks.push({
				id: "live_stream_json",
				status: "error",
				detail: `Live stream-json error: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}
}

const ok = checks.every((c) => c.status !== "error");
const report = { ok, version, discoveredProfile, modelCount: models.length, checks };

if (asJson) {
	console.log(JSON.stringify(report, null, 2));
} else {
	console.log(`agy-stream-kit doctor: ${ok ? "READY" : "ISSUES FOUND"}`);
	for (const c of checks) {
		const tag = c.status === "ok" ? "[OK]  " : c.status === "warn" ? "[WARN]" : "[ERR] ";
		console.log(`  ${tag} ${c.id}: ${c.detail}`);
		if (c.remediation) console.log(`         -> ${c.remediation}`);
	}
}
process.exit(ok ? 0 : 1);
