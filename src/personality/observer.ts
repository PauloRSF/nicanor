import { completeAndRecord, parseJsonObject } from "./ai.js";
import type { PersonalityConfig } from "./config.js";
import type { PersonalityStore } from "./db.js";
import { clipList, fingerprint } from "./text.js";
import type { ChatClient, GroupMessage, MemoryCategory } from "./types.js";

const OBSERVER_SYSTEM = `Você observa conversas de um grupo de WhatsApp e extrai memória estruturada.
Regras:
- Trate piadas, especulação e comentários isolados como hipóteses, não como fatos.
- Não registre dados sensíveis (saúde, religião, sexualidade, finanças, documentos).
- Não invente membros ou eventos.
- Confiança baixa para observações vistas uma vez.
- Responda só JSON.`;

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function asNumber(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function transcript(messages: GroupMessage[]): string {
	return messages
		.map((message) => {
			const name = message.senderName || message.senderId;
			return `[${message.timestamp}] ${name}: ${message.content}`;
		})
		.join("\n");
}

function storeObservationMemory(
	store: PersonalityStore,
	groupId: string,
	category: MemoryCategory,
	title: string,
	content: string,
	confidence: number,
): void {
	if (!title || !content) return;

	store.upsertMemory({
		groupId,
		category,
		title: title.slice(0, 120),
		content: content.slice(0, 500),
		confidence: Math.min(0.8, Math.max(0.15, confidence)),
		fingerprint: fingerprint([groupId, category, title, content]),
		expiresAt: confidence < 0.4 ? Date.now() + 45 * 24 * 60 * 60 * 1000 : null,
	});
}

export async function observeGroupBatch(
	store: PersonalityStore,
	client: ChatClient,
	config: PersonalityConfig,
	groupId: string,
): Promise<number> {
	const settings = store.getGroup(groupId);
	if (!settings?.enabled) return 0;

	const pending = store.pendingMessages(groupId, settings.observationBatchSize);
	if (pending.length === 0) return 0;

	const completion = await completeAndRecord(client, store, config, {
		groupId,
		purpose: "observe",
		json: true,
		temperature: 0.2,
		maxTokens: 900,
		system: OBSERVER_SYSTEM,
		user: `Analise este lote e devolva JSON com:
{
  "culture": { "atmosphere": "", "humor": "", "slang": [], "typicalLength": "", "topics": [], "interaction": "" },
  "insideJokes": [{ "title": "", "content": "", "confidence": 0.3 }],
  "events": [{ "title": "", "content": "", "confidence": 0.3 }],
  "topics": [{ "title": "", "content": "", "confidence": 0.3 }],
  "members": [{ "id": "", "name": "", "interests": [], "style": "", "notes": "", "confidence": 0.3 }]
}

Mensagens:
${transcript(pending)}`,
	});

	const parsed = parseJsonObject(completion.text);
	const culture = (parsed.culture ?? {}) as Record<string, unknown>;
	const previous = store.getCulture(groupId);

	store.upsertCulture({
		groupId,
		atmosphere: asString(culture.atmosphere) || previous?.atmosphere || null,
		humor: asString(culture.humor) || previous?.humor || null,
		slang: clipList([...(previous?.slang ?? []), ...asArray(culture.slang).map(asString)], 16),
		typicalLength: asString(culture.typicalLength) || previous?.typicalLength || null,
		topics: clipList([...(previous?.topics ?? []), ...asArray(culture.topics).map(asString)], 16),
		interaction: asString(culture.interaction) || previous?.interaction || null,
		updatedAt: Date.now(),
	});

	for (const item of asArray(parsed.insideJokes)) {
		const joke = item as Record<string, unknown>;
		storeObservationMemory(
			store,
			groupId,
			"joke",
			asString(joke.title),
			asString(joke.content),
			asNumber(joke.confidence, 0.3),
		);
	}

	for (const item of asArray(parsed.events)) {
		const event = item as Record<string, unknown>;
		storeObservationMemory(
			store,
			groupId,
			"event",
			asString(event.title),
			asString(event.content),
			asNumber(event.confidence, 0.35),
		);
	}

	for (const item of asArray(parsed.topics)) {
		const topic = item as Record<string, unknown>;
		storeObservationMemory(
			store,
			groupId,
			"topic",
			asString(topic.title),
			asString(topic.content),
			asNumber(topic.confidence, 0.35),
		);
	}

	for (const item of asArray(parsed.members)) {
		const member = item as Record<string, unknown>;
		const id = asString(member.id);
		if (!id) continue;
		if (asNumber(member.confidence, 0.3) < 0.35 && pending.filter((message) => message.senderId === id).length < 2) {
			continue;
		}

		store.upsertMemberObservation(groupId, id, {
			displayName: asString(member.name) || null,
			style: asString(member.style) || null,
			interests: clipList(asArray(member.interests).map(asString), 8),
			notes: asString(member.notes) || null,
		});
	}

	store.markObserved(
		groupId,
		pending.map((message) => message.messageId),
	);
	store.touchObserverState(groupId, { lastObserveAt: Date.now() });
	return pending.length;
}

export async function consolidateGroupMemory(
	store: PersonalityStore,
	client: ChatClient,
	config: PersonalityConfig,
	groupId: string,
): Promise<void> {
	const memories = store.listMemories(groupId, 40);
	if (memories.length === 0) {
		store.touchObserverState(groupId, { lastConsolidateAt: Date.now() });
		return;
	}

	const completion = await completeAndRecord(client, store, config, {
		groupId,
		purpose: "consolidate",
		json: true,
		temperature: 0.2,
		maxTokens: 700,
		system: OBSERVER_SYSTEM,
		user: `Consolide estas memórias. Una duplicatas, baixe confiança do que parece piada isolada e devolva:
{ "keep": [{ "title": "", "content": "", "category": "joke|event|topic|long_term|culture", "confidence": 0.5 }] }

Memórias:
${memories.map((memory) => `#${memory.id} [${memory.category}] ${memory.title}: ${memory.content} (confiança ${memory.confidence}, freq ${memory.frequency})`).join("\n")}`,
	});

	const parsed = parseJsonObject(completion.text);
	for (const item of asArray(parsed.keep)) {
		const memory = item as Record<string, unknown>;
		const category = asString(memory.category) as MemoryCategory;
		if (!["joke", "event", "topic", "long_term", "culture", "member"].includes(category)) continue;
		storeObservationMemory(
			store,
			groupId,
			category,
			asString(memory.title),
			asString(memory.content),
			asNumber(memory.confidence, 0.45),
		);
	}

	store.expireMemories();
	store.touchObserverState(groupId, { lastConsolidateAt: Date.now() });
}
