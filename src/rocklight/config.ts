function normalizeJid(jid: string): string {
	const at = jid.indexOf("@");
	if (at < 0) return jid.trim();

	const user = jid.slice(0, at);
	const server = jid.slice(at + 1);
	return `${user.split(":")[0]}@${server}`;
}

function envList(name: string): string[] {
	return (process.env[name] ?? "")
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean)
		.map(normalizeJid);
}

export type RocklightConfig = {
	baseUrl: string;
	sharedSecret: string;
	allowedGroups: string[];
	intakeTimeoutMs: number;
	replyTimeoutMs: number;
};

/**
 * RockLight binds 127.0.0.1:8787. NICANOR_PERSONALITY_GROUPS must list the
 * group JIDs that may send data. An unset or empty list allows none.
 */
export function loadRocklightConfig(): RocklightConfig | null {
	const sharedSecret = process.env.ROCKLIGHT_SHARED_SECRET?.trim() ?? "";
	if (sharedSecret.length < 32) return null;

	const baseUrl = (process.env.ROCKLIGHT_URL?.trim() || "http://127.0.0.1:8787").replace(/\/$/, "");

	return {
		baseUrl,
		sharedSecret,
		allowedGroups: envList("NICANOR_PERSONALITY_GROUPS"),
		intakeTimeoutMs: 15_000,
		replyTimeoutMs: 370_000,
	};
}

export function isAllowedGroup(config: RocklightConfig, groupId: string): boolean {
	if (config.allowedGroups.length === 0) return false;
	return config.allowedGroups.includes(normalizeJid(groupId));
}
