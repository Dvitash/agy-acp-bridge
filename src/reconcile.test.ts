import { describe, expect, it, mock } from "bun:test";
import type { AssistantMessage, Message, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";

mock.module("@oh-my-pi/pi-utils", () => ({
	prompt: { render: (template: string) => template.trim() },
	stableStringifyJson: (value: unknown) => JSON.stringify(value),
}));

const { AGY_PROMPT_BYTES, replayPrompt } = await import("./reconcile");

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function assistantToolCall(id: string, name: string, args: Record<string, unknown>): AssistantMessage {
	return {
		role: "assistant",
		api: "antigravity-acp",
		provider: "antigravity-cli",
		model: "gemini-4-neon",
		stopReason: "toolUse",
		timestamp: 2,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		content: [{ type: "toolCall", id, name, arguments: args }],
	};
}

function assistantText(text: string): AssistantMessage {
	return {
		role: "assistant",
		api: "antigravity-acp",
		provider: "antigravity-cli",
		model: "gemini-4-neon",
		stopReason: "stop",
		timestamp: 4,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		content: [{ type: "text", text }],
	};
}

function toolResult(id: string, name: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 3,
	};
}

function turn(): Message[] {
	return [
		user("check foo"),
		assistantToolCall("call-1", "read", { path: "foo.ts" }),
		toolResult("call-1", "read", "export const foo = 1;"),
		assistantText("foo is 1"),
	];
}

describe("agy-acp-bridge replayPrompt", () => {
	it("resumes the running turn when a mid-turn transcript ends in a tool result", () => {
		const blocks = replayPrompt(turn().slice(0, 3));
		const last = blocks.at(-1);

		expect(blocks).toContainEqual({ type: "text", text: "check foo" });
		expect(blocks.at(-2)).toEqual({ type: "text", text: "</conversation-checkpoint>" });
		expect(last?.type === "text" && last.text).toContain("latest user request in the checkpoint");
		expect(blocks[0]?.type === "text" && blocks[0].text).toContain("Continue from what follows this checkpoint.");
	});

	it("sends trailing input after the checkpoint without a resume instruction", () => {
		const blocks = replayPrompt([...turn(), user("commit and push the changes")]);

		expect(blocks.at(-2)).toEqual({ type: "text", text: "</conversation-checkpoint>" });
		expect(blocks.at(-1)).toEqual({ type: "text", text: "commit and push the changes" });
	});

	it("sends a fresh turn without a checkpoint or resume instruction", () => {
		const blocks = replayPrompt([user("hello")]);

		expect(blocks).toEqual([{ type: "text", text: "hello" }]);
	});

	it("keeps the resume instruction whole under the 192 KB prompt budget when the reminder overflows", () => {
		const hugeReminder = "x".repeat(AGY_PROMPT_BYTES + 20_000);
		const blocks = replayPrompt(turn().slice(0, 3), hugeReminder);
		const totalBytes = blocks.reduce(
			(sum, block) => sum + (block.type === "text" ? Buffer.byteLength(block.text) : 0),
			0,
		);
		const last = blocks.at(-1);

		expect(totalBytes).toBeLessThanOrEqual(AGY_PROMPT_BYTES);
		expect(blocks.at(-2)).toEqual({ type: "text", text: "</conversation-checkpoint>" });
		expect(last?.type === "text" && last.text).toContain("latest user request in the checkpoint");
	});
});
