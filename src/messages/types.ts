import type { Logger } from "../_lib/logger.js";

export type Context = {
	userId: string;
	logger: Logger;
	isGroup: boolean;
	sticker?: Buffer;
	image?: Buffer;
	gif?: Buffer;
	video?: Buffer;
	/** Optional Opus audio attached to an incoming sticker. */
	audio?: Buffer;
	sendText: (text: string) => Promise<void>;
	/** Send a sticker; pass audio to attach sound when available. */
	sendSticker: (bytes: Buffer, audio?: Buffer) => Promise<void>;
	sendImage: (bytes: Buffer) => Promise<void>;
	sendGif: (bytes: Buffer) => Promise<void>;
	sendVideo: (bytes: Buffer) => Promise<void>;
};
