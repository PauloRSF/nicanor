import type { RocklightConfig } from "./config.js";

const ID_MAX = 256;
const DISPLAY_NAME_MAX = 128;
const TEXT_MAX = 8192;

export type RocklightChatMessage = {
	id: string;
	chatId: string;
	senderId: string;
	displayName: string;
	timestamp: number;
	text: string;
};

export type IntakeResult = {
	accepted: number;
	duplicates: number;
};

function clip(value: string, max: number): string {
	return value.length <= max ? value : value.slice(0, max);
}

export function toRocklightMessage(input: {
	id: string;
	chatId: string;
	senderId: string;
	displayName: string;
	timestamp: number;
	text: string;
}): RocklightChatMessage | null {
	const id = clip(input.id.trim(), ID_MAX);
	const chatId = clip(input.chatId.trim(), ID_MAX);
	const senderId = clip(input.senderId.trim(), ID_MAX);
	const displayName = clip(input.displayName.trim(), DISPLAY_NAME_MAX);
	const text = input.text.length <= TEXT_MAX ? input.text : input.text.slice(0, TEXT_MAX);

	if (!id || !chatId || !senderId || !displayName || !text.trim()) return null;
	if (!Number.isFinite(input.timestamp) || input.timestamp <= 0) return null;

	return { id, chatId, senderId, displayName, timestamp: input.timestamp, text };
}

async function postJson(
	config: RocklightConfig,
	path: string,
	body: unknown,
	timeoutMs: number,
): Promise<{ status: number; json: unknown }> {
	const response = await fetch(`${config.baseUrl}${path}`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${config.sharedSecret}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(timeoutMs),
	});

	const text = await response.text();
	let json: unknown = null;
	if (text) {
		try {
			json = JSON.parse(text) as unknown;
		} catch {
			json = null;
		}
	}

	return { status: response.status, json };
}

export async function intakeMessage(config: RocklightConfig, message: RocklightChatMessage): Promise<IntakeResult> {
	const { status, json } = await postJson(config, "/v1/intake", { messages: [message] }, config.intakeTimeoutMs);

	if (status !== 200 || !json || typeof json !== "object") {
		throw new Error(`RockLight intake failed with HTTP ${status}`);
	}

	const accepted = "accepted" in json && typeof json.accepted === "number" ? json.accepted : 0;
	const duplicates = "duplicates" in json && typeof json.duplicates === "number" ? json.duplicates : 0;
	return { accepted, duplicates };
}

/** Returns reply texts, or null when RockLight says nothing usable. */
export async function requestReply(config: RocklightConfig, message: RocklightChatMessage): Promise<string[] | null> {
	const { status, json } = await postJson(
		config,
		"/v1/reply",
		{
			chatId: message.chatId,
			message: {
				id: message.id,
				senderId: message.senderId,
				displayName: message.displayName,
				timestamp: message.timestamp,
				text: message.text,
			},
			recentContext: [],
		},
		config.replyTimeoutMs,
	);

	if (status !== 200 || !json || typeof json !== "object" || !("messages" in json) || !Array.isArray(json.messages)) {
		return null;
	}

	const messages = json.messages.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
	if (messages.length === 0) return null;
	return messages;
}
