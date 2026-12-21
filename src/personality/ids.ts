export function normalizeJid(jid: string): string {
	const at = jid.indexOf("@");
	if (at < 0) return jid.trim();

	const user = jid.slice(0, at);
	const server = jid.slice(at + 1);
	return `${user.split(":")[0]}@${server}`;
}

export function idsOverlap(left: string[], right: string[]): boolean {
	const rightSet = new Set(right.map(normalizeJid));
	return left.some((id) => rightSet.has(normalizeJid(id)));
}
