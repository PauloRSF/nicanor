import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { InboundMessage } from "../_lib/whatsapp/client.js";
import { collectInboundMessage } from "./collector.js";
import { loadPersonalityConfig } from "./config.js";
import { PersonalityStore } from "./db.js";
import { decideParticipation } from "./participation.js";
import { fingerprint } from "./text.js";
import { DEFAULT_CORE_PERSONALITY } from "./types.js";

function testConfig() {
	return {
		...loadPersonalityConfig(),
		enabled: true,
		dbPath: ":memory:",
		defaultParticipationFrequency: 0.2,
		observationBatchSize: 50,
		observationIdleMs: 30 * 60 * 1000,
		retentionDays: 90,
	};
}

function textMessage(
	overrides: Partial<Extract<InboundMessage, { type: "text" }>> = {},
): Extract<InboundMessage, { type: "text" }> {
	return {
		type: "text",
		text: "oi",
		chatId: "group-a@g.us",
		senderId: "alice@s.whatsapp.net",
		senderIds: ["alice@s.whatsapp.net"],
		isGroup: true,
		mentioned: false,
		messageId: "msg-1",
		timestamp: 1_700_000_000,
		quotedFromBot: false,
		reply: {
			text: async () => {},
			sticker: async () => {},
			image: async () => {},
			gif: async () => {},
			video: async () => {},
		},
		...overrides,
	};
}

describe("personality store isolation", () => {
	it("never returns another group's memories or messages", () => {
		const store = new PersonalityStore(":memory:");
		const config = testConfig();
		store.ensureGroup("group-a@g.us", config, "A");
		store.ensureGroup("group-b@g.us", config, "B");

		store.insertMessage({
			groupId: "group-a@g.us",
			messageId: "1",
			senderId: "alice",
			senderName: "Alice",
			content: "a piada do jacaré voador",
			kind: "text",
			timestamp: 1,
			quotedMessageId: null,
			mentioned: false,
		});
		store.insertMessage({
			groupId: "group-b@g.us",
			messageId: "1",
			senderId: "bob",
			senderName: "Bob",
			content: "segredo do grupo b",
			kind: "text",
			timestamp: 1,
			quotedMessageId: null,
			mentioned: false,
		});

		store.upsertMemory({
			groupId: "group-a@g.us",
			category: "joke",
			title: "jacaré voador",
			content: "sempre voltam nisso",
			confidence: 0.7,
			fingerprint: fingerprint(["group-a@g.us", "joke", "jacaré voador"]),
		});
		store.upsertMemory({
			groupId: "group-b@g.us",
			category: "joke",
			title: "segredo",
			content: "não pode vazar",
			confidence: 0.7,
			fingerprint: fingerprint(["group-b@g.us", "joke", "segredo"]),
		});

		assert.equal(store.recentMessages("group-a@g.us", 10).length, 1);
		assert.equal(store.recentMessages("group-a@g.us", 10)[0]?.content.includes("jacaré"), true);
		assert.equal(store.searchMemories("group-b@g.us", "jacaré voador", 5).length, 0);
		assert.equal(store.searchMemories("group-a@g.us", "jacaré voador", 5)[0]?.title, "jacaré voador");
		assert.equal(store.getMemory("group-b@g.us", store.listMemories("group-a@g.us")[0]?.id ?? 0), null);

		store.close();
	});

	it("deduplicates messages and memories inside one group", () => {
		const store = new PersonalityStore(":memory:");
		store.ensureGroup("group-a@g.us", testConfig(), "A");

		const message = {
			groupId: "group-a@g.us",
			messageId: "same",
			senderId: "alice",
			senderName: "Alice",
			content: "oi",
			kind: "text",
			timestamp: 1,
			quotedMessageId: null,
			mentioned: false,
		};

		assert.equal(store.insertMessage(message), true);
		assert.equal(store.insertMessage(message), false);

		const first = store.upsertMemory({
			groupId: "group-a@g.us",
			category: "topic",
			title: "futebol",
			content: "falam muito de futebol",
			confidence: 0.4,
			fingerprint: fingerprint(["group-a@g.us", "topic", "futebol"]),
		});
		const second = store.upsertMemory({
			groupId: "group-a@g.us",
			category: "topic",
			title: "futebol",
			content: "falam muito de futebol",
			confidence: 0.5,
			fingerprint: fingerprint(["group-a@g.us", "topic", "futebol"]),
		});

		assert.equal(first.id, second.id);
		assert.equal(second.frequency, 2);
		store.close();
	});

	it("skips opted-out members", () => {
		const store = new PersonalityStore(":memory:");
		store.ensureGroup("group-a@g.us", testConfig(), "A");
		store.optOut("group-a@g.us", "alice@s.whatsapp.net");

		assert.equal(collectInboundMessage(store, textMessage()), false);
		assert.equal(store.recentMessages("group-a@g.us", 5).length, 0);
		store.close();
	});
});

describe("selective participation", () => {
	it("usually replies when mentioned and stays quiet on ordinary cooldown", () => {
		const settings = new PersonalityStore(":memory:");
		const group = settings.ensureGroup("group-a@g.us", testConfig(), "A");
		settings.updateGroup("group-a@g.us", { enabled: true });
		const enabled = settings.getGroup("group-a@g.us") ?? group;

		const mentioned = decideParticipation({
			message: textMessage({ mentioned: true, text: "nicanor, e aí?" }),
			text: "nicanor, e aí?",
			settings: enabled,
			botName: DEFAULT_CORE_PERSONALITY.name,
			recent: [],
			memories: [],
			lastReplyAt: null,
			random: () => 0.99,
		});
		assert.equal(mentioned.participate, true);

		const cooldown = decideParticipation({
			message: textMessage({ text: "kkkk verdade" }),
			text: "kkkk verdade",
			settings: enabled,
			botName: DEFAULT_CORE_PERSONALITY.name,
			recent: [],
			memories: [],
			lastReplyAt: Date.now(),
			random: () => 0,
		});
		assert.equal(cooldown.participate, false);
		assert.equal(cooldown.reason, "cooldown");
		settings.close();
	});

	it("does not joke through a serious message unless mentioned", () => {
		const store = new PersonalityStore(":memory:");
		const group = store.ensureGroup("group-a@g.us", testConfig(), "A");
		const decision = decideParticipation({
			message: textMessage({ text: "meu tio faleceu ontem" }),
			text: "meu tio faleceu ontem",
			settings: { ...group, enabled: true },
			botName: "Nicanor",
			recent: [],
			memories: [],
			lastReplyAt: null,
			random: () => 0,
		});
		assert.equal(decision.participate, false);
		assert.equal(decision.serious, true);
		store.close();
	});
});
