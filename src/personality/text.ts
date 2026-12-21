import { createHash } from "node:crypto";

const SENSITIVE_PATTERNS: Array<[RegExp, string]> = [
	[/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, "[cpf]"],
	[/\b(?:\+?55\s?)?(?:\(?\d{2}\)?\s?)?\d{4,5}-?\d{4}\b/g, "[telefone]"],
	[/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email]"],
	[/\b(?:senha|password|token|api[_-]?key)\s*[:=]\s*\S+/gi, "[segredo]"],
];

const SERIOUS_PATTERN =
	/\b(luto|funeral|morreu|faleceu|hospital|c[aâ]ncer|suicid|depress[aã]o|estupro|viol[eê]ncia|abuso|enterro|vel[oó]rio|uti)\b/i;

export function redactSensitive(text: string): string {
	return SENSITIVE_PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), text);
}

export function looksSerious(text: string): boolean {
	return SERIOUS_PATTERN.test(text);
}

export function fingerprint(parts: string[]): string {
	return createHash("sha256").update(parts.map(normalizeForMatch).join("|")).digest("hex").slice(0, 32);
}

export function normalizeForMatch(text: string): string {
	return text
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export function ftsQuery(text: string): string | null {
	const tokens = normalizeForMatch(text)
		.split(" ")
		.filter((token) => token.length >= 3)
		.slice(0, 8);

	if (tokens.length === 0) return null;

	return tokens.map((token) => `"${token.replaceAll('"', "")}"`).join(" OR ");
}

export function clamp(value: number, min = 0, max = 1): number {
	return Math.min(max, Math.max(min, value));
}

export function clipList(values: string[], max: number): string[] {
	const seen = new Set<string>();
	const result: string[] = [];

	for (const value of values) {
		const trimmed = value.trim();
		if (!trimmed) continue;
		const key = normalizeForMatch(trimmed);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		result.push(trimmed);
		if (result.length >= max) break;
	}

	return result;
}
