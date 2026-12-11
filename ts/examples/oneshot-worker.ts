/**
 * Pattern A example: run an autonomous one-shot `agy` turn inside a workspace
 * with a `PreToolUse` command blocker, then resume the same conversation by UUID.
 *
 * Usage:
 *   node ts/examples/oneshot-worker.ts
 */
import * as os from "node:os";
import * as path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { runAgyTurn, setupWorkerWorkspace } from "../src/index.ts";

const workspace = await mkdtemp(path.join(os.tmpdir(), "agy-worker-example-"));
try {
	await setupWorkerWorkspace({
		cwd: workspace,
		blockedCommands: ["rm -rf /", "git push --force"],
	});

	console.log("=== Turn 1 (fresh session) ===");
	const first = await runAgyTurn({
		prompt: "Remember the secret token `ORBIT-77` and reply with exactly: READY",
		cwd: workspace,
		effort: "low",
		timeoutMs: 120_000,
		onTextDelta: (delta) => process.stdout.write(delta),
	});
	console.log(`\n[Turn 1 status=${first.status} conv=${first.conversationId}]\n`);

	if (first.conversationId) {
		console.log("=== Turn 2 (resumed via --conversation) ===");
		const second = await runAgyTurn({
			prompt: "What was the secret token from Turn 1?",
			cwd: workspace,
			conversationId: first.conversationId,
			effort: "low",
			timeoutMs: 120_000,
			onTextDelta: (delta) => process.stdout.write(delta),
		});
		console.log(`\n[Turn 2 status=${second.status}]\n`);
	}
} finally {
	await rm(workspace, { recursive: true, force: true });
}
