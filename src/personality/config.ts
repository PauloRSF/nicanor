import { normalizeJid } from "./ids.js";

export type PersonalityConfig = {
	enabled: boolean;
	dbPath: string;
	apiKey: string | null;
	baseUrl: string;
	model: string;
	inputUsdPerMTok: number;
	outputUsdPerMTok: number;
	adminJids: string[];
	allowedGroups: string[];
	maxGroups: number;
	observationBatchSize: number;
	observationIdleMs: number;
	liveContextMessages: number;
	retentionDays: number;
	defaultParticipationFrequency: number;
};

function envFlag(name: string): boolean {
	const value = process.env[name]?.trim().toLowerCase();
	return value === "1" || value === "true" || value === "yes" || value === "on";
}

function envNumber(name: string, fallback: number): number {
	const raw = process.env[name]?.trim();
	if (!raw) return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) ? parsed : fallback;
}

function envList(name: string): string[] {
	return (process.env[name] ?? "")
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean)
		.map(normalizeJid);
}

export function loadPersonalityConfig(): PersonalityConfig {
	return {
		enabled: envFlag("NICANOR_GROUP_PERSONALITY"),
		dbPath: process.env.NICANOR_PERSONALITY_DB?.trim() || "data/personality.sqlite",
		apiKey: process.env.NICANOR_AI_API_KEY?.trim() || null,
		baseUrl: (process.env.NICANOR_AI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/$/, ""),
		model: process.env.NICANOR_AI_MODEL?.trim() || "gpt-4o-mini",
		inputUsdPerMTok: envNumber("NICANOR_AI_INPUT_USD_PER_MTOK", 0.15),
		outputUsdPerMTok: envNumber("NICANOR_AI_OUTPUT_USD_PER_MTOK", 0.6),
		adminJids: envList("NICANOR_ADMIN_JIDS"),
		allowedGroups: envList("NICANOR_PERSONALITY_GROUPS"),
		maxGroups: Math.max(1, Math.floor(envNumber("NICANOR_PERSONALITY_MAX_GROUPS", 5))),
		observationBatchSize: Math.max(5, Math.floor(envNumber("NICANOR_OBSERVATION_BATCH_SIZE", 50))),
		observationIdleMs: Math.max(60_000, Math.floor(envNumber("NICANOR_OBSERVATION_IDLE_MS", 30 * 60 * 1000))),
		liveContextMessages: Math.max(5, Math.floor(envNumber("NICANOR_LIVE_CONTEXT_MESSAGES", 20))),
		retentionDays: Math.max(1, Math.floor(envNumber("NICANOR_MESSAGE_RETENTION_DAYS", 90))),
		defaultParticipationFrequency: Math.min(1, Math.max(0, envNumber("NICANOR_PARTICIPATION_FREQUENCY", 0.18))),
	};
}

export function isPersonalityEnabled(): boolean {
	return loadPersonalityConfig().enabled;
}
