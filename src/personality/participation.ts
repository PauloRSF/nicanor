import type { InboundMessage } from "../_lib/whatsapp/client.js";
import { looksSerious, normalizeForMatch } from "./text.js";
import type { GroupMessage, GroupSettings, StoredMemory } from "./types.js";

export type ParticipationDecision = {
	participate: boolean;
	reason: string;
	serious: boolean;
};

function isQuestion(text: string): boolean {
	return text.includes("?") || /^(quem|qual|quando|onde|como|por que|porque|o que|cad[eê])\b/i.test(text.trim());
}

function mentionsName(text: string, name: string): boolean {
	return normalizeForMatch(text).includes(normalizeForMatch(name));
}

function jokeHit(text: string, memories: StoredMemory[]): boolean {
	const haystack = normalizeForMatch(text);
	return memories.some((memory) => {
		if (memory.category !== "joke" && memory.category !== "event") return false;
		const needle = normalizeForMatch(memory.title);
		return needle.length >= 4 && haystack.includes(needle);
	});
}

export function decideParticipation(input: {
	message: InboundMessage;
	text: string;
	settings: GroupSettings;
	botName: string;
	recent: GroupMessage[];
	memories: StoredMemory[];
	lastReplyAt: number | null;
	random?: () => number;
}): ParticipationDecision {
	const { message, text, settings } = input;
	const serious = looksSerious(text);
	const random = input.random ?? Math.random;

	if (settings.paused) {
		return { participate: false, reason: "paused", serious };
	}

	if (message.mentioned || mentionsName(text, input.botName)) {
		return { participate: true, reason: "mentioned", serious };
	}

	if (message.quotedFromBot) {
		return { participate: true, reason: "reply-to-bot", serious };
	}

	if (serious) {
		return { participate: false, reason: "serious", serious };
	}

	const cooldownMs = 45_000;
	if (input.lastReplyAt && Date.now() - input.lastReplyAt < cooldownMs) {
		return { participate: false, reason: "cooldown", serious };
	}

	if (isQuestion(text) && mentionsName(text, input.botName)) {
		return { participate: true, reason: "question", serious };
	}

	if (jokeHit(text, input.memories)) {
		return {
			participate: random() < Math.min(0.7, settings.participationFrequency + 0.35),
			reason: "inside-joke",
			serious,
		};
	}

	if (isQuestion(text)) {
		return {
			participate: random() < Math.min(0.45, settings.participationFrequency + 0.15),
			reason: "group-question",
			serious,
		};
	}

	const recentBotTurns = input.recent.filter((item) => item.senderName === input.botName).length;
	if (recentBotTurns >= 3) {
		return { participate: false, reason: "already-talkative", serious };
	}

	if (text.trim().length < 4) {
		return { participate: false, reason: "too-short", serious };
	}

	return {
		participate: random() < settings.participationFrequency,
		reason: "ordinary",
		serious,
	};
}
