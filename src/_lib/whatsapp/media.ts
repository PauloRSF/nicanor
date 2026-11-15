import sharp from "sharp";

import { convertAnimatedStickerToGifPlayback } from "../../gifs/conversion.js";
import { convertGifToWebp } from "../../gifs/pool.js";
import type { AnimatedWebpFit } from "../ffmpeg.js";
import { logger } from "../logger.js";

export const STICKER_SIZE = 512;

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
