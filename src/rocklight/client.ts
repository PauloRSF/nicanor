import { logger } from "../_lib/logger.js";
import type { RocklightConfig } from "./config.js";
import type { PreparedMedia } from "./media.js";

const ID_MAX = 256;
const DISPLAY_NAME_MAX = 128;
const TEXT_MAX = 8192;
const INTAKE_MAX_ATTEMPTS = 4;
const INTAKE_BAD_REQUEST_ATTEMPTS = 3;
const INTAKE_RETRY_DELAYS_MS = [400, 1_200, 3_000];

export type RocklightChatMessage = {
	id: string;
	chatId: string;
	senderId: string;
	displayName: string;
	timestamp: number;
	text?: string;
	audio?: PreparedMedia;
	image?: PreparedMedia;
	sticker?: PreparedMedia;
};

export type IntakeResult = {
	accepted: number;
	duplicates: number;
};

export type RocklightQuotedMessage = {
	id: string;
	senderId: string;
	displayName: string;
	timestamp: number;
	text: string;
};

type IdentityInput = {
	id: string;
	chatId: string;
	senderId: string;
	displayName: string;
	timestamp: number;
};

function clip(value: string, max: number): string {
	return value.length <= max ? value : value.slice(0, max);
}

function clipText(text: string | undefined): string | undefined {
	if (text == null) return undefined;
	const clipped = text.length <= TEXT_MAX ? text : text.slice(0, TEXT_MAX);
	return clipped.trim() ? clipped : undefined;
}

function toIdentity(input: IdentityInput): Omit<RocklightChatMessage, "text" | "audio" | "image" | "sticker"> | null {
	const id = clip(input.id.trim(), ID_MAX);
	const chatId = clip(input.chatId.trim(), ID_MAX);
	const senderId = clip(input.senderId.trim(), ID_MAX);
	const displayName = clip(input.displayName.trim(), DISPLAY_NAME_MAX);

	if (!id || !chatId || !senderId || !displayName) return null;
	if (!Number.isFinite(input.timestamp) || input.timestamp <= 0) return null;

	return { id, chatId, senderId, displayName, timestamp: input.timestamp };
}

export function toRocklightMessage(
	input: IdentityInput & {
		text: string;
	},
): RocklightChatMessage | null {
	const identity = toIdentity(input);
	const text = clipText(input.text);
	if (!identity || !text) return null;
	return { ...identity, text };
}

export function toRocklightMediaMessage(
	input: IdentityInput & {
		text?: string;
		audio?: PreparedMedia;
		image?: PreparedMedia;
		sticker?: PreparedMedia;
	},
): RocklightChatMessage | null {
	const identity = toIdentity(input);
	if (!identity) return null;

	const mediaCount = Number(Boolean(input.audio)) + Number(Boolean(input.image)) + Number(Boolean(input.sticker));
	if (mediaCount !== 1) return null;

	const text = clipText(input.text);
	return {
		...identity,
		...(text ? { text } : {}),
		...(input.audio ? { audio: input.audio } : {}),
		...(input.image ? { image: input.image } : {}),
		...(input.sticker ? { sticker: input.sticker } : {}),
	};
}

export function toRocklightQuotedMessage(input: {
	id: string;
	senderId: string;
	displayName: string;
	timestamp: number;
	text: string;
}): RocklightQuotedMessage | null {
	const id = clip(input.id.trim(), ID_MAX);
	const senderId = clip(input.senderId.trim(), ID_MAX);
	const displayName = clip(input.displayName.trim(), DISPLAY_NAME_MAX);
	const text = clipText(input.text);
	if (!id || !senderId || !displayName || !text) return null;
	if (!Number.isFinite(input.timestamp) || input.timestamp <= 0) return null;
	return { id, senderId, displayName, timestamp: input.timestamp, text };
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

function isTransientStatus(status: number): boolean {
	return status === 408 || status === 409 || status === 429 || status >= 500;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

export async function intakeMessage(config: RocklightConfig, message: RocklightChatMessage): Promise<IntakeResult> {
	const { status, json } = await postJson(config, "/v1/intake", { messages: [message] }, config.intakeTimeoutMs);

	if (status !== 200 || !json || typeof json !== "object") {
		const error = new Error(`RockLight intake failed with HTTP ${status}`) as Error & { status: number };
		error.status = status;
		throw error;
	}

	const accepted = "accepted" in json && typeof json.accepted === "number" ? json.accepted : 0;
	const duplicates = "duplicates" in json && typeof json.duplicates === "number" ? json.duplicates : 0;
	return { accepted, duplicates };
}

/** Retry transient intake failures. A duplicate counts as success. Permanent 400 stops after a few tries. */
export async function intakeMessageWithRetry(config: RocklightConfig, message: RocklightChatMessage): Promise<void> {
	let badRequests = 0;

	for (let attempt = 1; attempt <= INTAKE_MAX_ATTEMPTS; attempt++) {
		try {
			await intakeMessage(config, message);
			return;
		} catch (error) {
			const status = error && typeof error === "object" && "status" in error ? Number(error.status) : undefined;
			const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
			const network = error instanceof TypeError || status == null;
			const transient = timedOut || network || (status != null && isTransientStatus(status));
			const badRequest = status === 400;

			if (badRequest) {
				badRequests += 1;
				if (badRequests >= INTAKE_BAD_REQUEST_ATTEMPTS) {
					logger.error(
						{ err: error, messageId: message.id, chatId: message.chatId, status },
						"RockLight intake rejected",
					);
					return;
				}
			} else if (!transient || attempt === INTAKE_MAX_ATTEMPTS) {
				logger.error({ err: error, messageId: message.id, chatId: message.chatId, status }, "RockLight intake failed");
				return;
			}

			const waitMs = INTAKE_RETRY_DELAYS_MS[Math.min(attempt - 1, INTAKE_RETRY_DELAYS_MS.length - 1)] ?? 3_000;
			logger.warn(
				{ err: error, messageId: message.id, chatId: message.chatId, status, attempt },
				"RockLight intake retrying",
			);
			await delay(waitMs);
		}
	}
}

function replyMessageBody(message: RocklightChatMessage): Record<string, unknown> {
	return {
		id: message.id,
		senderId: message.senderId,
		displayName: message.displayName,
		timestamp: message.timestamp,
		...(message.text ? { text: message.text } : {}),
		...(message.audio ? { audio: message.audio } : {}),
		...(message.image ? { image: message.image } : {}),
		...(message.sticker ? { sticker: message.sticker } : {}),
	};
}

/** Returns reply texts, or null when RockLight says nothing usable. */
export async function requestReply(
	config: RocklightConfig,
	message: RocklightChatMessage,
	quotedMessage?: RocklightQuotedMessage,
): Promise<string[] | null> {
	const { status, json } = await postJson(
		config,
		"/v1/reply",
		{
			chatId: message.chatId,
			message: replyMessageBody(message),
			recentContext: [],
			...(quotedMessage ? { quotedMessage } : {}),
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
