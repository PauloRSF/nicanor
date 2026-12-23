import type { InboundMessage } from "../_lib/whatsapp/client.js";
import { rewriteMentions } from "../_lib/whatsapp/mentions.js";

export function rocklightText(message: Pick<InboundMessage, "mentionNameByUser">, text: string): string {
	return rewriteMentions(text, message.mentionNameByUser);
}

export function optionalRocklightText(
	message: Pick<InboundMessage, "mentionNameByUser">,
	text: string | undefined,
): string | undefined {
	if (text == null) return undefined;
	return rocklightText(message, text);
}
