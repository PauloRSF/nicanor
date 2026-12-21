import { logger } from "../_lib/logger.js";
import { supabase } from "../_lib/supabase.js";
import type { Sticker } from "./model.js";

const BUCKET = "stickers";

function webpPath(hash: Sticker["hash"]): string {
	return `${hash}.webp`;
}

function audioPath(hash: Sticker["hash"]): string {
	return `${hash}.ogg`;
}

export const StickerStorage = {
	setup: async (): Promise<void> => {
		const { error } = await supabase.storage.createBucket(BUCKET, { public: false });

		if (error && !error.message.includes("already exists")) {
			throw new Error(`Failed to create storage bucket: ${error.message}`);
		}
	},

	save: async (hash: Sticker["hash"], data: Buffer, audio?: Buffer | null): Promise<void> => {
		if (!(await StickerStorage.exists(hash))) {
			const { error } = await supabase.storage.from(BUCKET).upload(webpPath(hash), data, {
				contentType: "image/webp",
			});

			if (error) throw error;
		}

		if (audio?.length && !(await StickerStorage.hasAudio(hash))) {
			const { error } = await supabase.storage.from(BUCKET).upload(audioPath(hash), audio, {
				contentType: "audio/ogg",
			});

			if (error) throw error;
		}
	},

	delete: async (hash: Sticker["hash"]): Promise<void> => {
		const paths = [webpPath(hash)];

		if (await StickerStorage.hasAudio(hash)) {
			paths.push(audioPath(hash));
		}

		const { error } = await supabase.storage.from(BUCKET).remove(paths);

		if (error) throw error;
	},

	get: async (hash: Sticker["hash"]): Promise<Buffer> => {
		const { data, error } = await supabase.storage.from(BUCKET).download(webpPath(hash));

		if (error || !data) throw new Error(`Failed to download sticker ${hash}: ${error?.message}`);

		return Buffer.from(await data.arrayBuffer());
	},

	getAudio: async (hash: Sticker["hash"]): Promise<Buffer | null> => {
		const { data, error } = await supabase.storage.from(BUCKET).download(audioPath(hash));

		if (error || !data) return null;

		return Buffer.from(await data.arrayBuffer());
	},

	exists: async (hash: Sticker["hash"]): Promise<boolean> => {
		const { data, error } = await supabase.storage.from(BUCKET).list("", { search: webpPath(hash), limit: 1 });

		if (error) {
			logger.error(error, `Failed to check sticker file ${hash}`);
			return false;
		}

		return (data ?? []).some((f) => f.name === webpPath(hash));
	},

	hasAudio: async (hash: Sticker["hash"]): Promise<boolean> => {
		const { data, error } = await supabase.storage.from(BUCKET).list("", { search: audioPath(hash), limit: 1 });

		if (error) {
			logger.error(error, `Failed to check sticker audio ${hash}`);
			return false;
		}

		return (data ?? []).some((f) => f.name === audioPath(hash));
	},
};
