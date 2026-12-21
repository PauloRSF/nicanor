export type SocialPlatform = "twitter" | "tiktok" | "instagram";

const TWITTER_HOSTS = new Set([
	"x.com",
	"twitter.com",
	"mobile.twitter.com",
	"fxtwitter.com",
	"vxtwitter.com",
	"fixupx.com",
]);

const TIKTOK_HOST_SUFFIXES = ["tiktok.com"];

const INSTAGRAM_HOSTS = new Set(["instagram.com", "www.instagram.com", "instagr.am", "www.instagr.am"]);

function normalizeHost(hostname: string): string {
	return hostname.toLowerCase().replace(/^www\./, "");
}

function isTikTokHost(host: string): boolean {
	const normalized = normalizeHost(host);
	return TIKTOK_HOST_SUFFIXES.some((suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`));
}

function isInstagramPath(pathname: string): boolean {
	return /^\/(p|reel|reels|tv|share)\//i.test(pathname);
}

export function isInstagramShareUrl(url: string): boolean {
	try {
		const parsed = new URL(url.includes("://") ? url : `https://${url}`);
		const host = normalizeHost(parsed.hostname);
		return (host === "instagram.com" || host === "instagr.am") && /^\/share\//i.test(parsed.pathname);
	} catch {
		return false;
	}
}

export function extractHttpUrl(text: string): string | null {
	const tokens = text.trim().split(/\s+/).filter(Boolean);

	for (const token of tokens) {
		const cleaned = stripTrailingPunctuation(token);
		if (!cleaned) continue;

		if (/^https?:\/\//i.test(cleaned)) return cleaned;

		try {
			const parsed = new URL(`https://${cleaned}`);
			if (parsed.hostname.includes(".")) return parsed.toString();
		} catch {
			// Ignore tokens that are not URLs.
		}
	}

	return null;
}

export function detectPlatform(url: string): SocialPlatform | null {
	let parsed: URL;

	try {
		parsed = new URL(url.includes("://") ? url : `https://${url}`);
	} catch {
		return null;
	}

	const host = parsed.hostname.toLowerCase();
	const normalized = normalizeHost(host);

	if (TWITTER_HOSTS.has(normalized) || TWITTER_HOSTS.has(host)) {
		return "twitter";
	}

	if (isTikTokHost(host)) {
		return "tiktok";
	}

	if (INSTAGRAM_HOSTS.has(normalized) || INSTAGRAM_HOSTS.has(host)) {
		if (isInstagramPath(parsed.pathname) || normalized === "instagr.am") {
			return "instagram";
		}
		return null;
	}

	return null;
}

function stripTrailingPunctuation(token: string): string {
	return token.replace(/[.,;:!?）】」』»"'”’]+$/u, "");
}

/** Find the first X/Twitter, TikTok, or Instagram URL in free-form text. */
export function extractSocialUrl(text: string): string | null {
	const tokens = text.trim().split(/\s+/).filter(Boolean);

	for (const token of tokens) {
		const cleaned = stripTrailingPunctuation(token);
		if (!cleaned) continue;

		if (detectPlatform(cleaned)) {
			return cleaned.includes("://") ? cleaned : `https://${cleaned}`;
		}
	}

	return null;
}
