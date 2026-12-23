import sharp from "sharp";

const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const STICKER_MAX_BYTES = 2 * 1024 * 1024;
const AUDIO_MAX_BYTES = 1 * 1024 * 1024;

const IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const AUDIO_MIME_TYPES = new Set(["audio/ogg", "audio/mpeg", "audio/mp4", "audio/wav", "audio/webm", "audio/flac"]);

const AUDIO_MIME_ALIASES: Record<string, string> = {
	"audio/opus": "audio/ogg",
	"audio/mp3": "audio/mpeg",
	"audio/aac": "audio/mp4",
	"audio/x-m4a": "audio/mp4",
	"audio/m4a": "audio/mp4",
	"audio/x-wav": "audio/wav",
	"audio/wave": "audio/wav",
};

export type PreparedMedia = {
	mimeType: string;
	data: string;
};

function stripMime(value: string | undefined): string {
	return (value ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

function sniffImageMime(bytes: Buffer): string | undefined {
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
		return "image/png";
	}
	if (bytes.length >= 6 && bytes.subarray(0, 3).toString("ascii") === "GIF") return "image/gif";
	if (
		bytes.length >= 12 &&
		bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
		bytes.subarray(8, 12).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	return undefined;
}

function sniffAudioMime(bytes: Buffer): string | undefined {
	if (bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "OggS") return "audio/ogg";
	if (bytes.length >= 3 && bytes.subarray(0, 3).toString("ascii") === "ID3") return "audio/mpeg";
	if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return "audio/mpeg";
	if (bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "fLaC") return "audio/flac";
	if (
		bytes.length >= 12 &&
		bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
		bytes.subarray(8, 12).toString("ascii") === "WAVE"
	) {
		return "audio/wav";
	}
	if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
		return "audio/webm";
	}
	if (bytes.length >= 8 && bytes.subarray(4, 8).toString("ascii") === "ftyp") return "audio/mp4";
	return undefined;
}

function normalizeImageMime(declared: string | undefined, bytes: Buffer): string | undefined {
	const stripped = stripMime(declared);
	const aliased = stripped === "image/jpg" ? "image/jpeg" : stripped;
	if (IMAGE_MIME_TYPES.has(aliased)) return aliased;
	return sniffImageMime(bytes);
}

function normalizeAudioMime(declared: string | undefined, bytes: Buffer): string | undefined {
	const stripped = stripMime(declared);
	const aliased = AUDIO_MIME_ALIASES[stripped] ?? stripped;
	if (AUDIO_MIME_TYPES.has(aliased)) return aliased;
	return sniffAudioMime(bytes);
}

function toBase64(bytes: Buffer): string {
	return bytes.toString("base64");
}

async function compressImage(bytes: Buffer): Promise<Buffer | null> {
	const edges = [2048, 1600, 1280, 960, 640];
	const qualities = [82, 70, 58, 45];

	for (const edge of edges) {
		for (const quality of qualities) {
			try {
				const out = await sharp(bytes, { animated: false, failOn: "none" })
					.rotate()
					.resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
					.jpeg({ quality, mozjpeg: true })
					.toBuffer();
				if (out.length > 0 && out.length <= IMAGE_MAX_BYTES) return out;
			} catch {
				return null;
			}
		}
	}

	return null;
}

/** Fit a voice note under the 1 MiB decoded cap, or return null. */
export function prepareAudio(bytes: Buffer, declaredMime: string | undefined): PreparedMedia | null {
	if (bytes.length === 0 || bytes.length > AUDIO_MAX_BYTES) return null;
	const mimeType = normalizeAudioMime(declaredMime, bytes);
	if (!mimeType) return null;
	return { mimeType, data: toBase64(bytes) };
}

/**
 * Send the original image when it already fits. If it is over 4 MiB, compress or
 * resize it under that cap. Return null when it still cannot be sent.
 */
export async function prepareImage(bytes: Buffer, declaredMime: string | undefined): Promise<PreparedMedia | null> {
	if (bytes.length === 0) return null;

	const mimeType = normalizeImageMime(declaredMime, bytes);
	if (mimeType && bytes.length <= IMAGE_MAX_BYTES) {
		return { mimeType, data: toBase64(bytes) };
	}

	const compressed = await compressImage(bytes);
	if (!compressed) return null;
	return { mimeType: "image/jpeg", data: toBase64(compressed) };
}

/** Send the original webp, including animated stickers, when it fits in 2 MiB. */
export function prepareSticker(bytes: Buffer): PreparedMedia | null {
	if (bytes.length === 0 || bytes.length > STICKER_MAX_BYTES) return null;
	const sniffed = sniffImageMime(bytes);
	if (sniffed && sniffed !== "image/webp") return null;
	return { mimeType: "image/webp", data: toBase64(bytes) };
}
