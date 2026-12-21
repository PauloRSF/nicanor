import { logger } from "../_lib/logger.js";
import type { GroupSnapshot, InboundMessage } from "../_lib/whatsapp/client.js";
import { handlePersonalityCommand, isPersonalityCommand } from "./admin.js";
import { createChatClient } from "./ai.js";
import { collectBotReply, collectInboundMessage, inboundContent } from "./collector.js";
import { loadPersonalityConfig, type PersonalityConfig } from "./config.js";
import { PersonalityStore } from "./db.js";
import { generateLiveReply } from "./live.js";
import { decideParticipation } from "./participation.js";
import { startPersonalityScheduler } from "./scheduler.js";

export type PersonalityHost = {
	botIds: () => string[];
	getGroup: (chatId: string) => Promise<GroupSnapshot | null>;
};

type PersonalityRuntime = {
	config: PersonalityConfig;
	store: PersonalityStore;
	stopScheduler: () => void;
	client: ReturnType<typeof createChatClient>;
};

let runtime: PersonalityRuntime | null = null;

export function isGroupPersonalityEnabled(): boolean {
	return runtime?.config.enabled ?? false;
}

export async function initPersonality(): Promise<void> {
	const config = loadPersonalityConfig();
	if (!config.enabled) {
		logger.info("Group personality feature is disabled.");
		return;
	}

	const store = new PersonalityStore(config.dbPath);
	const client = createChatClient(config);
	if (!client) {
		logger.warn("Group personality is enabled, but NICANOR_AI_API_KEY is missing. Collection and admin still work.");
	}

	const stopScheduler = startPersonalityScheduler(store, config, client);
	runtime = { config, store, stopScheduler, client };
	logger.info({ dbPath: config.dbPath, model: config.model }, "Group personality feature enabled.");
}

export function shutdownPersonality(): void {
	if (!runtime) return;
	runtime.stopScheduler();
	runtime.store.close();
	runtime = null;
}

export async function handlePersonalityInbound(message: InboundMessage, host: PersonalityHost): Promise<boolean> {
	if (!runtime || !message.isGroup) return false;

	const { store, config } = runtime;
	const snapshot = await host.getGroup(message.chatId);
	const group = store.ensureGroup(message.chatId, config, snapshot?.subject);

	if (message.type === "text" && isPersonalityCommand(message.text)) {
		const reply = await handlePersonalityCommand(store, config, host, message);
		if (reply) {
			await message.reply.text(reply);
			return true;
		}
	}

	if (group.enabled && !(message.type === "text" && isPersonalityCommand(message.text))) {
		collectInboundMessage(store, message);
	}

	return false;
}

export async function maybePersonalityReply(message: InboundMessage, host: PersonalityHost): Promise<boolean> {
	if (!runtime || !message.isGroup) return false;

	const { store, config, client } = runtime;
	const group = store.getGroup(message.chatId);
	if (!group?.enabled || group.paused) return false;

	const extracted = inboundContent(message);
	if (!extracted) return false;
	if (message.type !== "text" && !("caption" in message && message.caption)) return false;

	if (!client) return false;

	const personality = store.ensurePersonality(message.chatId);
	const recent = store.recentMessages(message.chatId, config.liveContextMessages);
	const memories = store.searchMemories(message.chatId, extracted.content, 8);
	const decision = decideParticipation({
		message,
		text: extracted.content,
		settings: group,
		botName: personality.core.name,
		recent,
		memories,
		lastReplyAt: store.getObserverState(message.chatId).lastReplyAt,
	});

	if (!decision.participate) return false;

	try {
		const reply = await generateLiveReply(store, client, config, {
			groupId: message.chatId,
			incomingText: extracted.content,
			senderName: message.senderName || message.senderId,
			serious: decision.serious,
		});

		if (!reply) return false;

		await message.reply.text(reply);
		const botId = host.botIds()[0] ?? "bot";
		collectBotReply(store, {
			groupId: message.chatId,
			botId,
			botName: personality.core.name,
			text: reply,
		});
		store.touchObserverState(message.chatId, { lastReplyAt: Date.now() });
		return true;
	} catch (error) {
		logger.error({ err: error, groupId: message.chatId }, "Live personality reply failed");
		return false;
	}
}
