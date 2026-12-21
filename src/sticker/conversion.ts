import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import sharp from "sharp";
import type { AnimatedWebpFit } from "../_lib/ffmpeg.js";
import { ffmpegPath, getExtractStickerSoundOptions } from "../_lib/ffmpeg.js";
import { logger } from "../_lib/logger.js";
import { convertAnimatedStickerToGifPlayback } from "../gifs/conversion.js";
import { convertGifToWebp } from "../gifs/pool.js";
import { STICKER_SIZE } from "./size.js";

const execFileAsync = promisify(execFile);

export { STICKER_SIZE };

export async function isAnimatedSticker(stickerBytes: Buffer): Promise<boolean> {
	const { pages } = await sharp(stickerBytes).metadata();

	return (pages ?? 1) > 1;
}

export async function stickerToGifPlayback(stickerBytes: Buffer): Promise<Buffer> {
	return convertAnimatedStickerToGifPlayback(stickerBytes);
}

export async function imageToSticker(imageBytes: Buffer): Promise<Buffer> {
	return sharp(imageBytes)
		.resize(STICKER_SIZE, STICKER_SIZE, {
			fit: "contain",
			background: { r: 0, g: 0, b: 0, alpha: 0 },
		})
		.webp()
		.toBuffer();
}

/**
 * Extract Ogg Opus sound for a sticker from video bytes.
 * Returns null when the source has no usable audio track.
 */
export async function extractStickerSound(videoBytes: Buffer): Promise<Buffer | null> {
	const workDir = await mkdtemp(join(tmpdir(), "nicanor-sticker-sound-"));
	const inputPath = join(workDir, "input.mp4");
	const outputPath = join(workDir, "sound.ogg");

	try {
		await writeFile(inputPath, videoBytes);

		await execFileAsync(ffmpegPath, getExtractStickerSoundOptions({ inputPath, outputPath }), {
			maxBuffer: 2 * 1024 * 1024,
		});

		const audio = await readFile(outputPath);
		if (!audio.length) return null;

		logger.info({ audioByteLength: audio.length }, "Extracted sticker sound from video");
		return audio;
	} catch (error) {
		logger.info({ err: error }, "No sticker sound extracted from video");
		return null;
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
}

export async function gifToSticker(
	userId: string,
	gifBytes: Buffer,
	inputExt: "mp4" | "gif" = "mp4",
	fit: AnimatedWebpFit = "contain",
): Promise<Buffer> {
	logger.info({ userId, inputExt, fit, gifByteLength: gifBytes.length }, "Queued animation sticker conversion");

	const stickerBytes = await convertGifToWebp(userId, gifBytes, inputExt, fit);

	logger.info(
		{ userId, inputExt, fit, stickerByteLength: stickerBytes.length },
		"Animation sticker conversion finished",
	);

	return stickerBytes;
}
