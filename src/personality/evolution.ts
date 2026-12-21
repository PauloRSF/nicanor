import { completeAndRecord, parseJsonObject } from "./ai.js";
import type { PersonalityConfig } from "./config.js";
import type { PersonalityStore } from "./db.js";
import { clamp, clipList } from "./text.js";
import type { ChatClient, EvolvingPersonality, PersonalityTraits } from "./types.js";

const TRAIT_KEYS: Array<keyof PersonalityTraits> = ["humor", "sarcasm", "friendliness", "seriousness", "verbosity"];

function stringList(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

const MAX_DRIFT = 0.3;
const MAX_STEP = 0.1;

function clampTrait(core: number, current: number, suggested: number): number {
	const bounded = clamp(suggested, core - MAX_DRIFT, core + MAX_DRIFT);
	const delta = clamp(bounded - current, -MAX_STEP, MAX_STEP);
	return clamp(current + delta);
}

export async function reflectPersonality(
	store: PersonalityStore,
	client: ChatClient,
	config: PersonalityConfig,
	groupId: string,
): Promise<string | null> {
	const personality = store.ensurePersonality(groupId);
	const culture = store.getCulture(groupId);
	const memories = store.listMemories(groupId, 25);

	const completion = await completeAndRecord(client, store, config, {
		groupId,
		purpose: "reflect",
		json: true,
		temperature: 0.3,
		maxTokens: 700,
		system: `Você sugere ajustes graduais para a personalidade evolutiva de um personagem de grupo.
A identidade fundamental não muda. Os traços só podem se mover um pouco.
Responda só JSON.`,
		user: `Personalidade fundamental: ${JSON.stringify(personality.core)}
Personalidade evolutiva atual: ${JSON.stringify(personality.evolving)}
Cultura: ${JSON.stringify(culture)}
Memórias: ${memories.map((memory) => `${memory.title}: ${memory.content}`).join(" | ")}

Devolva:
{
  "reason": "",
  "traits": { "humor": 0.5, "sarcasm": 0.5, "friendliness": 0.5, "seriousness": 0.5, "verbosity": 0.5 },
  "learnedExpressions": [],
  "preferredHumor": "",
  "recurringJokes": [],
  "conversationalHabits": [],
  "learnedPreferences": []
}`,
	});

	const parsed = parseJsonObject(completion.text);
	const suggestedTraits = (parsed.traits ?? {}) as Record<string, unknown>;
	const nextTraits = { ...personality.evolving.traits };

	for (const key of TRAIT_KEYS) {
		const suggested = typeof suggestedTraits[key] === "number" ? (suggestedTraits[key] as number) : nextTraits[key];
		nextTraits[key] = clampTrait(personality.core.traits[key], personality.evolving.traits[key], suggested);
	}

	const next: EvolvingPersonality = {
		traits: nextTraits,
		learnedExpressions: clipList(
			[...personality.evolving.learnedExpressions, ...stringList(parsed.learnedExpressions)],
			16,
		),
		preferredHumor:
			typeof parsed.preferredHumor === "string" && parsed.preferredHumor.trim()
				? parsed.preferredHumor.trim()
				: personality.evolving.preferredHumor,
		recurringJokes: clipList([...personality.evolving.recurringJokes, ...stringList(parsed.recurringJokes)], 12),
		conversationalHabits: clipList(
			[...personality.evolving.conversationalHabits, ...stringList(parsed.conversationalHabits)],
			12,
		),
		learnedPreferences: clipList(
			[...personality.evolving.learnedPreferences, ...stringList(parsed.learnedPreferences)],
			12,
		),
	};

	const reason = typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : "Reflexão semanal.";
	store.saveEvolvingPersonality(groupId, next);
	store.addEvolution(groupId, "applied", reason, { before: personality.evolving, after: next });
	store.touchObserverState(groupId, { lastReflectAt: Date.now() });
	return reason;
}
