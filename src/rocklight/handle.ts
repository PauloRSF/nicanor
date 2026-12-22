import { logger } from "../_lib/logger.js";
import type { InboundMessage } from "../_lib/whatsapp/client.js";
import { isAddressed } from "./address.js";
import { intakeMessage, requestReply, toRocklightMessage } from "./client.js";
import { isAllowedGroup, loadRocklightConfig } from "./config.js";

let loggedMissingConfig = false;

function displayNameFor(message: InboundMessage): string {
	return message.senderName?.trim() || message.senderId;
}

export async function handleRocklightGroupMessage(message: InboundMessage): Promise<void> {
	if (!message.isGroup || message.type !== "text") return;

	const config = loadRocklightConfig();
	if (!config) {
		if (!loggedMissingConfig) {
			loggedMissingConfig = true;
			logger.warn("RockLight is not configured. Group replies stay off.");
		}
		return;
	}

	if (!isAllowedGroup(config, message.chatId)) return;

	const payload = toRocklightMessage({
		id: message.messageId,
		chatId: message.chatId,
		senderId: message.senderId,
		displayName: displayNameFor(message),
		timestamp: message.timestamp,
		text: message.text,
	});
	if (!payload) return;

	const eventsLogger = logger.child({ class: "rocklight", jid: message.chatId, messageId: message.messageId });

	try {
		await intakeMessage(config, payload);
	} catch (error) {
		eventsLogger.error(error, "RockLight intake failed");
	}

	if (!isAddressed({ mentioned: message.mentioned, quotedFromBot: message.quotedFromBot, text: message.text })) {
		return;
	}

	let replies: string[] | null = null;
	try {
		replies = await requestReply(config, payload);
	} catch (error) {
		eventsLogger.error(error, "RockLight reply failed");
		return;
	}

	if (!replies) {
		eventsLogger.info("RockLight returned no reply");
		return;
	}

	for (const text of replies) {
		await message.reply.text(text);
	}
}
