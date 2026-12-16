import { createRequire } from "node:module";

const requireFromFile = createRequire(import.meta.url);
export const ffmpegPath: string = requireFromFile("ffmpeg-static");

if (!ffmpegPath) {
	throw new Error("Bundled ffmpeg binary path is unavailable (ffmpeg-static)");
}

export type AnimatedWebpFit = "contain" | "cover-circle";

type GetAnimatedWebpOptionsParams = {
	inputPath: string;
	outputPath: string;
	maxFps?: number;
	quality: number;
	size: number;
	compressionLevel?: number;
	crThreshold?: number;
	/** contain: letterbox into a transparent square. cover-circle: center-crop square, fill, circular alpha. */
	fit?: AnimatedWebpFit;
};

export function getAnimatedWebpOptions({
	inputPath,
	outputPath,
	maxFps,
	quality,
	size,
	compressionLevel = 4,
	crThreshold,
	fit = "contain",
}: GetAnimatedWebpOptionsParams) {
	const filterGraphParts = ["setpts=PTS-STARTPTS"];

	if (maxFps !== undefined) {
		filterGraphParts.push(`fps=${maxFps}:round=down`);
	}

	if (fit === "cover-circle") {
		// Video notes: crop to the largest centered square, scale to fill, mask to a circle.
		const cropSquare = "crop=min(iw\\,ih):min(iw\\,ih)";
		const scaleFill = `scale=${size}:${size}:flags=lanczos+accurate_rnd+full_chroma_int`;
		const circularAlpha =
			"format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lte(hypot(X-W/2\\,Y-H/2)\\,min(W\\,H)/2)\\,255\\,0)'";

		filterGraphParts.push(cropSquare, scaleFill, circularAlpha, "format=bgra");
	} else {
		// Contain in size×size at maximum scale: factor = min(size/iw, size/ih) (may upscale small sources),
		// then transparent pad to a square so clients don't stretch non-square frames.
		const scaleContain = `scale=iw*min(${size}/iw\\,${size}/ih):ih*min(${size}/iw\\,${size}/ih):flags=lanczos+accurate_rnd+full_chroma_int`;
		const padSquare = `pad=w=${size}:h=${size}:x=(ow-iw)/2:y=(oh-ih)/2:color=black@0`;

		filterGraphParts.push(scaleContain, "format=bgra", padSquare);
	}

	const filterGraph = filterGraphParts.join(",");

	const args = [
		"-y",
		"-hide_banner",
		"-loglevel",
		"error",
		"-sws_flags",
		"accurate_rnd+full_chroma_int",
		"-i",
		inputPath,
		"-an",
		"-vcodec",
		"libwebp_anim",
		"-loop",
		"0",
		"-pix_fmt",
		"bgra",
		"-vf",
		filterGraph,
		"-lossless",
		"0",
		"-compression_level",
		String(compressionLevel),
		"-quality",
		String(quality),
	];

	if (crThreshold !== undefined) {
		args.push("-cr_threshold", String(crThreshold), "-cr_size", "16");
	}

	args.push(outputPath);
	return args;
}

type GetGifToMp4OptionsParams = {
	inputPath: string;
	outputPath: string;
	fps: number;
};

export function getGifToMp4Options({ inputPath, outputPath, fps }: GetGifToMp4OptionsParams) {
	return [
		"-y",
		"-hide_banner",
		"-loglevel",
		"error",
		"-i",
		inputPath,
		"-an",
		"-vcodec",
		"libx264",
		"-pix_fmt",
		"yuv420p",
		"-vf",
		`fps=${fps},scale=trunc(iw/2)*2:trunc(ih/2)*2`,
		"-crf",
		"23",
		"-preset",
		"fast",
		"-movflags",
		"+faststart",
		outputPath,
	];
}

/** Baileys / WA Web sound-sticker limits: Ogg Opus, ≤1 MB, ≤30 s. */
export const MAX_STICKER_SOUND_SECONDS = 30;

type GetExtractStickerSoundOptionsParams = {
	inputPath: string;
	outputPath: string;
	/** Cap duration; WA rejects sticker sound longer than 30 s. */
	maxSeconds?: number;
};

export function getExtractStickerSoundOptions({
	inputPath,
	outputPath,
	maxSeconds = MAX_STICKER_SOUND_SECONDS,
}: GetExtractStickerSoundOptionsParams) {
	return [
		"-y",
		"-hide_banner",
		"-loglevel",
		"error",
		"-i",
		inputPath,
		"-t",
		String(maxSeconds),
		"-vn",
		"-map",
		"0:a:0",
		"-ac",
		"1",
		"-af",
		"loudnorm,aresample=48000:async=1:first_pts=0",
		"-c:a",
		"libopus",
		"-b:a",
		"64k",
		"-map_metadata",
		"-1",
		outputPath,
	];
}
