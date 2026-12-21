import type { PersonalityConfig } from "./config.js";
import type { PersonalityStore } from "./db.js";
import type { AiUsagePurpose, ChatClient, ChatCompletion, TokenUsage } from "./types.js";

function estimateTokens(text: string): number {
	return Math.max(1, Math.ceil(text.length / 4));
}

function estimateCost(config: PersonalityConfig, usage: TokenUsage): number {
	return (usage.promptTokens * config.inputUsdPerMTok + usage.completionTokens * config.outputUsdPerMTok) / 1_000_000;
}

export function createChatClient(config: PersonalityConfig): ChatClient | null {
	if (!config.apiKey) return null;

	return {
		async complete({ system, user, json, maxTokens, temperature }) {
			const body: Record<string, unknown> = {
				model: config.model,
				temperature: temperature ?? 0.7,
				max_tokens: maxTokens ?? 400,
				messages: [
					{ role: "system", content: system },
					{ role: "user", content: user },
				],
			};

			if (json) {
				body.response_format = { type: "json_object" };
			}

			const response = await fetch(`${config.baseUrl}/chat/completions`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${config.apiKey}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
			});

			if (!response.ok) {
				const detail = await response.text();
				throw new Error(`AI request failed (${response.status}): ${detail.slice(0, 300)}`);
			}

			const payload = (await response.json()) as {
				choices?: Array<{ message?: { content?: string } }>;
				usage?: { prompt_tokens?: number; completion_tokens?: number };
				model?: string;
			};

			const text = payload.choices?.[0]?.message?.content?.trim() ?? "";
			const usage: TokenUsage = {
				promptTokens: payload.usage?.prompt_tokens ?? estimateTokens(system) + estimateTokens(user),
				completionTokens: payload.usage?.completion_tokens ?? estimateTokens(text),
			};

			return {
				text,
				usage,
				model: payload.model ?? config.model,
			};
		},
	};
}

export async function completeAndRecord(
	client: ChatClient,
	store: PersonalityStore,
	config: PersonalityConfig,
	input: {
		groupId: string | null;
		purpose: AiUsagePurpose;
		system: string;
		user: string;
		json?: boolean;
		maxTokens?: number;
		temperature?: number;
	},
): Promise<ChatCompletion> {
	const completion = await client.complete(input);
	store.recordUsage({
		groupId: input.groupId,
		purpose: input.purpose,
		model: completion.model,
		promptTokens: completion.usage.promptTokens,
		completionTokens: completion.usage.completionTokens,
		estimatedCostUsd: estimateCost(config, completion.usage),
	});
	return completion;
}

export function parseJsonObject(text: string): Record<string, unknown> {
	const trimmed = text.trim();
	const start = trimmed.indexOf("{");
	const end = trimmed.lastIndexOf("}");
	if (start < 0 || end <= start) {
		throw new Error("AI response did not contain a JSON object");
	}

	return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
}
