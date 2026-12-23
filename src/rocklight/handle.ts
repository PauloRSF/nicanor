import { logger } from "../_lib/logger.js";
import type { InboundMessage } from "../_lib/whatsapp/client.js";
import { isBareBotMediaStickerReply } from "../messages/policy.js";
import { isAddressed } from "./address.js";
import {
	intakeMessageWithRetry,
	type RocklightChatMessage,
	requestReply,
	toRocklightMediaMessage,
	toRocklightMessage,
	toRocklightQuotedMessage,
} from "./client.js";
import { isAllowedGroup, loadRocklightConfig } from "./config.js";
import { enqueueIntake } from "./intake-queue.js";
import { prepareAudio, prepareImage, prepareSticker } from "./media.js";
import { optionalRocklightText, rocklightText } from "./mentions.js";

let loggedMissingConfig = false;

function displayNameFor(message: InboundMessage): string {
	return message.senderName?.trim() || message.senderId;
}

function identityFor(message: InboundMessage) {
	return {
		id: message.messageId,
		chatId: message.chatId,
		senderId: message.senderId,
		displayName: displayNameFor(message),
		timestamp: message.timestamp,
	};
}

function captionOnly(message: InboundMessage, caption: string | undefined): RocklightChatMessage | null {
	if (!caption?.trim()) return null;
	return toRocklightMessage({ ...identityFor(message), text: rocklightText(message, caption) });
}

async function payloadFor(message: InboundMessage): Promise<RocklightChatMessage | null> {
	if (message.type === "text") {
		return toRocklightMessage({ ...identityFor(message), text: rocklightText(message, message.text) });
	}

	if (message.type === "audio") {
		try {
			const bytes = message.audio ?? (await message.download());
			const audio = prepareAudio(bytes, message.mimeType);
			if (!audio) return null;
			return toRocklightMediaMessage({ ...identityFor(message), audio });
		} catch (error) {
			logger.error(
				{ err: error, messageId: message.messageId, chatId: message.chatId },
				"Could not download voice note",
			);
			return null;
		}
	}

	if (message.type === "image") {
		try {
			const bytes = message.image ?? (await message.download());
			const image = await prepareImage(bytes, message.mimeType);
			if (image) {
				return toRocklightMediaMessage({
					...identityFor(message),
					text: optionalRocklightText(message, message.caption),
					image,
				});
			}
			return captionOnly(message, message.caption);
		} catch (error) {
			logger.error({ err: error, messageId: message.messageId, chatId: message.chatId }, "Could not download image");
			return captionOnly(message, message.caption);
		}
	}

	if (message.type === "gif" && message.gifInputExt === "gif") {
		try {
			const bytes = message.gif ?? (await message.download());
			const image = await prepareImage(bytes, message.mimeType ?? "image/gif");
			if (image) {
				return toRocklightMediaMessage({
					...identityFor(message),
					text: optionalRocklightText(message, message.caption),
					image,
				});
			}
			return captionOnly(message, message.caption);
		} catch (error) {
			logger.error({ err: error, messageId: message.messageId, chatId: message.chatId }, "Could not download image");
			return captionOnly(message, message.caption);
		}
	}

	if (message.type === "sticker") {
		try {
			const downloaded = message.sticker ? { sticker: message.sticker } : await message.download();
			const sticker = prepareSticker(downloaded.sticker);
			if (!sticker) return null;
			return toRocklightMediaMessage({ ...identityFor(message), sticker });
		} catch (error) {
			logger.error({ err: error, messageId: message.messageId, chatId: message.chatId }, "Could not download sticker");
			return null;
		}
	}

	return null;
}

async function sendReplies(message: InboundMessage, replies: string[]): Promise<void> {
	for (const text of replies) {
		await message.reply.text(text);
	}
}

export async function handleRocklightGroupMessage(message: InboundMessage): Promise<void> {
	if (!message.isGroup) return;

	const config = loadRocklightConfig();
	if (!config) {
		if (!loggedMissingConfig) {
			loggedMissingConfig = true;
			logger.warn("RockLight is not configured. Group replies stay off.");
		}
		return;
	}

	if (!isAllowedGroup(config, message.chatId)) return;

	const payload = await payloadFor(message);
	if (!payload) return;

	const eventsLogger = logger.child({ class: "rocklight", jid: message.chatId, messageId: message.messageId });

	enqueueIntake(() => intakeMessageWithRetry(config, payload));

	if (isBareBotMediaStickerReply(message)) {
		return;
	}

	if (!isAddressed({ mentioned: message.mentioned, quotedFromBot: message.quotedFromBot })) {
		return;
	}

	const quotedMessage = message.quotedMessage
		? toRocklightQuotedMessage({
				...message.quotedMessage,
				text: rocklightText(message, message.quotedMessage.text),
			})
		: null;

	let replies: string[] | null = null;
	try {
		replies = await requestReply(config, payload, quotedMessage ?? undefined);
	} catch (error) {
		eventsLogger.error(error, "RockLight reply failed");
		return;
	}

	if (!replies) {
		eventsLogger.info("RockLight returned no reply");
		return;
	}

	await sendReplies(message, replies);
}
