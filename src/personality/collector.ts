import type { InboundMessage } from "../_lib/whatsapp/client.js";
import type { PersonalityStore } from "./db.js";
import { redactSensitive } from "./text.js";

export function inboundContent(message: InboundMessage): { kind: string; content: string } | null {
	if (message.type === "text") {
		const text = message.text.trim();
		return text ? { kind: "text", content: text } : null;
	}

	if (message.type === "sticker") {
		return { kind: "sticker", content: message.hasAudio ? "[figurinha com áudio]" : "[figurinha]" };
	}

	if (message.type === "image") {
		return { kind: "image", content: message.caption?.trim() ? `[imagem] ${message.caption.trim()}` : "[imagem]" };
	}

	if (message.type === "gif") {
		return { kind: "gif", content: message.caption?.trim() ? `[gif] ${message.caption.trim()}` : "[gif]" };
	}

	if (message.type === "video") {
		const label = message.circular ? "[vídeo circular]" : "[vídeo]";
		return { kind: "video", content: message.caption?.trim() ? `${label} ${message.caption.trim()}` : label };
	}

	return null;
}

export function collectInboundMessage(store: PersonalityStore, message: InboundMessage): boolean {
	if (!message.isGroup) return false;

	const extracted = inboundContent(message);
	if (!extracted) return false;

	if (store.isOptedOut(message.chatId, message.senderIds)) {
		return false;
	}

	const inserted = store.insertMessage({
		groupId: message.chatId,
		messageId: message.messageId,
		senderId: message.senderId,
		senderName: message.senderName ?? null,
		content: redactSensitive(extracted.content).slice(0, 2000),
		kind: extracted.kind,
		timestamp: message.timestamp,
		quotedMessageId: message.quotedMessageId ?? null,
		mentioned: message.mentioned,
	});

	if (inserted) {
		store.touchMember(message.chatId, message.senderId, message.senderName ?? null, Date.now());
	}

	return inserted;
}

export function collectBotReply(
	store: PersonalityStore,
	input: { groupId: string; botId: string; botName: string; text: string },
): void {
	store.insertMessage({
		groupId: input.groupId,
		messageId: `bot:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
		senderId: input.botId,
		senderName: input.botName,
		content: input.text.slice(0, 2000),
		kind: "text",
		timestamp: Math.floor(Date.now() / 1000),
		quotedMessageId: null,
		mentioned: false,
	});
}
