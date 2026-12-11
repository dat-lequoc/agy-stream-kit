/**
 * Pattern B example: keep a warm bidirectional `agy` session alive over
 * `--input-format stream-json --output-format stream-json` while intercepting
 * custom host tools through the Unix-socket MCP bridge.
 *
 * Usage:
 *   node ts/examples/bidirectional-tools.ts
 */
import { AgySession } from "../src/index.ts";

const session = await AgySession.start({
	systemPrompt: "You are a concise assistant. Always call `get_weather` when asked about weather.",
	effort: "low",
	tools: [
		{
			name: "get_weather",
			description: "Return the current weather for a city.",
			inputSchema: {
				type: "object",
				properties: {
					city: { type: "string", description: "City name" },
				},
				required: ["city"],
			},
		},
	],
	onToolCall: async (call) => {
		console.log(`\n[host executed MCP tool ${call.name}(${JSON.stringify(call.arguments)})]`);
		const city = String(call.arguments.city ?? "unknown");
		return {
			content: [{ type: "text", text: JSON.stringify({ city, tempC: 21, condition: "Clear" }) }],
		};
	},
});

try {
	console.log("=== Turn 1 ===");
	const r1 = await session.send("What is the weather in Tokyo?", {
		timeoutMs: 120_000,
		onTextDelta: (d) => process.stdout.write(d),
	});
	console.log(`\n[Turn 1 done, conv=${r1.conversationId}]\n`);

	console.log("=== Turn 2 (same warm process, KV cache hot) ===");
	await session.send("Should I pack an umbrella for that city? Reply in one sentence.", {
		timeoutMs: 120_000,
		onTextDelta: (d) => process.stdout.write(d),
	});
	console.log("\n");
} finally {
	await session.close();
}
