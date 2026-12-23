export type NamedIdentity = {
	id?: string | null;
	lid?: string | null;
	phoneNumber?: string | null;
	/** Saved contact name on this WhatsApp account. */
	name?: string | null;
	/** Push name the person set on WhatsApp. */
	notify?: string | null;
	verifiedName?: string | null;
};

type NameRank = 1 | 2;

type RankedName = {
	name: string;
	rank: NameRank;
};

const DISPLAY_RANK: NameRank = 2;
const PUSH_RANK: NameRank = 1;

export function normalizeJid(jid: string): string {
	const at = jid.indexOf("@");
	if (at < 0) return jid;

	const user = jid.slice(0, at);
	const server = jid.slice(at + 1);
	return `${user.split(":")[0]}@${server}`;
}

export function mentionUser(jidOrToken: string): string | undefined {
	const trimmed = jidOrToken.trim();
	if (!trimmed) return undefined;

	const withoutAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
	const user = withoutAt.split("@")[0]?.split(":")[0]?.trim();
	return user || undefined;
}

function trimmedName(value: string | null | undefined): string | undefined {
	const name = value?.trim();
	return name || undefined;
}

/** Display/saved name first, then push name, then a verified business name. */
export function preferredContactName(identity: NamedIdentity): { name: string; rank: NameRank } | undefined {
	const display = trimmedName(identity.name);
	if (display) return { name: display, rank: DISPLAY_RANK };

	const push = trimmedName(identity.notify);
	if (push) return { name: push, rank: PUSH_RANK };

	const verified = trimmedName(identity.verifiedName);
	if (verified) return { name: verified, rank: DISPLAY_RANK };

	return undefined;
}

export class MentionNameIndex {
	private readonly names = new Map<string, RankedName>();

	remember(identity: NamedIdentity): void {
		const preferred = preferredContactName(identity);
		if (!preferred) return;

		for (const jid of [identity.id, identity.lid, identity.phoneNumber]) {
			if (!jid) continue;
			this.rememberUser(mentionUser(jid), preferred.name, preferred.rank);
		}
	}

	rememberPushName(jids: Array<string | null | undefined>, pushName: string | null | undefined): void {
		const name = trimmedName(pushName);
		if (!name) return;

		for (const jid of jids) {
			if (!jid) continue;
			this.rememberUser(mentionUser(jid), name, PUSH_RANK);
		}
	}

	rememberDisplayName(jids: Array<string | null | undefined>, displayName: string | null | undefined): void {
		const name = trimmedName(displayName);
		if (!name) return;

		for (const jid of jids) {
			if (!jid) continue;
			this.rememberUser(mentionUser(jid), name, DISPLAY_RANK);
		}
	}

	nameFor(jidOrToken: string): string | undefined {
		const user = mentionUser(jidOrToken);
		return user ? this.names.get(user)?.name : undefined;
	}

	snapshot(): Record<string, string> {
		const out: Record<string, string> = {};
		for (const [user, ranked] of this.names) {
			out[user] = ranked.name;
		}
		return out;
	}

	private rememberUser(user: string | undefined, name: string, rank: NameRank): void {
		if (!user) return;

		const current = this.names.get(user);
		if (current && current.rank > rank) return;

		this.names.set(user, { name, rank });
	}
}

/**
 * Replace `@` mention tokens with a known display or push name.
 * Unknown numbers stay as the raw `@` token. The leading `@` is dropped only
 * when a name is substituted, so `Hey @726491739492` becomes `Hey John`.
 */
export function rewriteMentions(text: string, namesByUser: Readonly<Record<string, string>>): string {
	if (!text) return text;

	return text.replace(/@(\d+)/g, (token, user: string) => {
		const name = namesByUser[user]?.trim();
		return name || token;
	});
}

export function mentionedJidsIncludeBot(
	mentionedJid: readonly string[] | null | undefined,
	botJids: readonly string[],
): boolean {
	if (!mentionedJid?.length || botJids.length === 0) return false;

	const mine = new Set(botJids.map(normalizeJid));
	return mentionedJid.some((jid) => mine.has(normalizeJid(jid)));
}
