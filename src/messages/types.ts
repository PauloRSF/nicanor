import type { Logger } from "../_lib/logger.js";

export type Context = {
	/** Chat id used as the sticker-store key. Same value as `chatId`. */
	userId: string;
	chatId: string;
	senderId: string;
	logger: Logger;
	isGroup: boolean;
	mentioned: boolean;
	sendText: (text: string) => Promise<void>;
	/** Send a sticker; pass audio to attach sound when available. */
	sendSticker: (bytes: Buffer, audio?: Buffer) => Promise<void>;
	sendImage: (bytes: Buffer) => Promise<void>;
	sendGif: (bytes: Buffer) => Promise<void>;
	sendVideo: (bytes: Buffer) => Promise<void>;
};

export type StickerMedia = {
	sticker: Buffer;
	audio?: Buffer;
};

export type ImageMedia = {
	image: Buffer;
};

export type GifMedia = {
	gif: Buffer;
	gifInputExt?: "mp4" | "gif";
	/** Center-crop + circular alpha (video notes / PTV). */
	circular?: boolean;
};

export type VideoMedia = {
	video: Buffer;
	circular?: boolean;
};
