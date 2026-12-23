import { startsWithCommand } from "../_lib/command-router.js";
import type { InboundMessage } from "../_lib/whatsapp/client.js";

type MessageMetadata = Pick<InboundMessage, "type" | "isGroup" | "mentioned">;

/** Nicanor routing: stickers are DM-only; other group messages need an @mention. */
export function shouldAcceptMessage(message: MessageMetadata): boolean {
	if (message.type === "sticker") {
		return !message.isGroup;
	}

	if (message.type === "audio") {
		return false;
	}

	if (message.isGroup && !message.mentioned) {
		return false;
	}

	return true;
}

/**
 * Treat a text reply that quotes media as media, except a DM `!command`,
 * which stays text. Group commands are disabled, so quoted media wins there.
 */
export function shouldTreatQuotedMediaAsMedia(message: Extract<InboundMessage, { type: "text" }>): boolean {
	return Boolean(message.quotedMedia) && (message.isGroup || !startsWithCommand(message.text));
}

/** Group text `!commands` are dropped. */
export function shouldDropGroupCommand(message: Extract<InboundMessage, { type: "text" }>): boolean {
	return message.isGroup && startsWithCommand(message.text);
}
