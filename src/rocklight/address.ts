const BOT_NAMES = ["nicanor", "nicas", "nica"];

export function normalizeForMatch(text: string): string {
	return text
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** Same whole-word name rule the earlier group replies used, plus an @ tag or a reply to the bot. */
export function isAddressed(input: { mentioned: boolean; quotedFromBot: boolean; text: string }): boolean {
	if (input.mentioned || input.quotedFromBot) return true;

	const haystack = ` ${normalizeForMatch(input.text)} `;
	return BOT_NAMES.some((name) => haystack.includes(` ${name} `));
}
