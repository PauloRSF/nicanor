import { startsWithCommand } from "../_lib/command-router.js";
import type { InboundMessage } from "../_lib/whatsapp/client.js";

type MessageMetadata = Pick<InboundMessage, "type" | "isGroup" | "mentioned" | "quotedFromBot" | "botMentionTags"> & {
	text?: string;
	caption?: string;
	quotedMedia?: { kind: "image" | "gif" | "video" };
};

/** True when the text is empty or only the bot's own @ tag. */
export function isOnlyOptionalBotTag(text: string, botMentionTags: readonly string[]): boolean {
	let rest = text;

	for (const tag of botMentionTags) {
		if (!tag) continue;
		rest = rest.split(tag).join("");
	}

	return rest.trim().length === 0;
}

/**
 * A group reply to the bot's image, video, or GIF, with no text beyond an
 * optional bot tag. That reply should become a sticker and not a RockLight answer.
 */
export function isBareBotMediaStickerReply(message: MessageMetadata): boolean {
	if (!message.isGroup || message.type !== "text" || !message.quotedFromBot || !message.quotedMedia) {
		return false;
	}

	const kind = message.quotedMedia.kind;
	if (kind !== "image" && kind !== "video" && kind !== "gif") return false;

	return isOnlyOptionalBotTag(message.text ?? "", message.botMentionTags);
}

/** Nicanor routing: stickers are DM-only; other group messages need an @mention. */
export function shouldAcceptMessage(message: MessageMetadata): boolean {
	if (isBareBotMediaStickerReply(message)) {
		return true;
	}

	if (message.type === "sticker") {
		return !message.isGroup;
	}

	if (message.type === "audio") {
		return false;
	}

	if (message.isGroup && !message.mentioned) {
		return false;
	}

	if (
		message.isGroup &&
		message.type === "image" &&
		message.mentioned &&
		!isOnlyOptionalBotTag(message.caption ?? "", message.botMentionTags)
	) {
		return false;
	}

	return true;
}

/**
 * Treat a text reply that quotes media as media, except a DM `!command`,
 * which stays text. Group commands are disabled, so quoted media wins there.
 * A group reply that tags the bot and also has other text does not turn a
 * quoted image into a sticker.
 */
export function shouldTreatQuotedMediaAsMedia(message: Extract<InboundMessage, { type: "text" }>): boolean {
	if (!message.quotedMedia) return false;

	if (
		message.isGroup &&
		message.quotedMedia.kind === "image" &&
		message.mentioned &&
		!isOnlyOptionalBotTag(message.text, message.botMentionTags)
	) {
		return false;
	}

	return message.isGroup || !startsWithCommand(message.text);
}

/** Group text `!commands` are dropped. */
export function shouldDropGroupCommand(message: Extract<InboundMessage, { type: "text" }>): boolean {
	return message.isGroup && startsWithCommand(message.text);
}
