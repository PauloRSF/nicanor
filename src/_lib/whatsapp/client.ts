import {
	DisconnectReason,
	downloadContentFromMessage,
	extractMessageContent,
	fetchLatestBaileysVersion,
	type GroupMetadata,
	makeCacheableSignalKeyStore,
	makeWASocket,
	type proto,
	useMultiFileAuthState,
	type WAMessage,
	type WAMessageKey,
	type WASocket,
} from "baileys";
import PQueue from "p-queue";
import qrcode from "qrcode-terminal";

import { closeSentry } from "../../instrument.js";
import { logger } from "../logger.js";

const RECENT_OUTBOUND_TTL_MS = 10 * 60 * 1000;

export type MessageContext = {
	jid: string;
	socket: WASocket;
	isGroup: boolean;
	sourceMessage: WAMessage;
};

type TextMessageEvent = MessageContext & { text: string };
type StickerMessageEvent = MessageContext & {
	stickerBytes: Buffer;
	/** Optional Opus audio attached to the sticker. */
	audioBytes?: Buffer;
};
type ImageMessageEvent = MessageContext & { imageBytes: Buffer };
type GifMessageEvent = MessageContext & {
	gifBytes: Buffer;
	gifInputExt: "mp4" | "gif";
};
type VideoMessageEvent = MessageContext & { videoBytes: Buffer; circular?: boolean };

type MessageEventHandler<T> = (event: T) => void | Promise<void>;

export type WhatsAppClient = {
	onTextMessage: (cb: MessageEventHandler<TextMessageEvent>) => void;
	onStickerMessage: (cb: MessageEventHandler<StickerMessageEvent>) => void;
	onImageMessage: (cb: MessageEventHandler<ImageMessageEvent>) => void;
	onGifMessage: (cb: MessageEventHandler<GifMessageEvent>) => void;
	onVideoMessage: (cb: MessageEventHandler<VideoMessageEvent>) => void;
	shutdown: () => void;
};

const DEFAULT_MAX_RETRIES = 10;
const DEFAULT_BASE_DELAY_MS = 2_000;

const MAX_MEDIA_SIZE_BYTES = {
	sticker: 2 * 1024 * 1024,
	image: 4 * 1024 * 1024,
	gif: 8 * 1024 * 1024,
	video: 16 * 1024 * 1024,
	ptv: 16 * 1024 * 1024,
	document: 8 * 1024 * 1024,
	audio: 1 * 1024 * 1024,
};

function isGroupJid(jid: string): boolean {
	return jid.endsWith("@g.us");
}

function normalizeJid(jid: string): string {
	const at = jid.indexOf("@");
	if (at < 0) return jid;

	const user = jid.slice(0, at);
	const server = jid.slice(at + 1);
	return `${user.split(":")[0]}@${server}`;
}

function botIdCandidates(socket: WASocket): string[] {
	const me = socket.user;

	if (!me) return [];

	return [me.id, me.lid, me.phoneNumber].filter((value): value is string => Boolean(value)).map(normalizeJid);
}

function isBotMentioned(socket: WASocket, mentionedJid?: string[] | null): boolean {
	if (!mentionedJid?.length) return false;

	const mine = new Set(botIdCandidates(socket));

	return mentionedJid.some((jid) => mine.has(normalizeJid(jid)));
}

function getMessageContextInfo(message: proto.IMessage): proto.IContextInfo | undefined | null {
	return (
		message.extendedTextMessage?.contextInfo ??
		message.imageMessage?.contextInfo ??
		message.videoMessage?.contextInfo ??
		message.ptvMessage?.contextInfo ??
		message.documentMessage?.contextInfo ??
		message.stickerMessage?.contextInfo
	);
}

function isGifDocumentFile(doc: proto.Message.IDocumentMessage): boolean {
	const mime = doc.mimetype?.toLowerCase() ?? "";
	if (mime === "image/gif" || mime.startsWith("image/gif;")) return true;
	const name = doc.fileName?.toLowerCase() ?? "";
	return name.endsWith(".gif");
}

function isViewOnceMessage(message: proto.IMessage | null | undefined): boolean {
	if (!message) return false;

	if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) {
		return true;
	}

	const content = extractMessageContent(message) ?? message;

	return Boolean(content.imageMessage?.viewOnce || content.videoMessage?.viewOnce || content.audioMessage?.viewOnce);
}

function isViewOnceWaMessage(msg: WAMessage): boolean {
	if (msg.key?.isViewOnce) return true;
	return isViewOnceMessage(msg.message);
}

async function downloadMediaToBuffer(
	message:
		| proto.Message.IStickerMessage
		| proto.Message.IImageMessage
		| proto.Message.IVideoMessage
		| proto.Message.IDocumentMessage
		| proto.Message.IAudioMessage,
	type: "sticker" | "image" | "gif" | "video" | "ptv" | "document" | "audio",
): Promise<Buffer> {
	const stream = await downloadContentFromMessage(message, type);

	const chunks: Buffer[] = [];
	let totalBytes = 0;
	const maxBytes = MAX_MEDIA_SIZE_BYTES[type];

	for await (const chunk of stream) {
		totalBytes += chunk.length;
		if (totalBytes > maxBytes) {
			throw new Error(`Media (type: ${type}) exceeds ${maxBytes} byte limit`);
		}
		chunks.push(chunk as Buffer);
	}

	return Buffer.concat(chunks);
}

type DownloadedMedia =
	| { kind: "image"; imageBytes: Buffer }
	| { kind: "gif"; gifBytes: Buffer; gifInputExt: "mp4" | "gif" }
	| { kind: "video"; videoBytes: Buffer; circular?: boolean };

async function downloadMessageMedia(raw: proto.IMessage): Promise<DownloadedMedia | null> {
	const message = extractMessageContent(raw) ?? raw;

	if (message.imageMessage) {
		return { kind: "image", imageBytes: await downloadMediaToBuffer(message.imageMessage, "image") };
	}

	if (message.videoMessage?.gifPlayback === true) {
		return {
			kind: "gif",
			gifBytes: await downloadMediaToBuffer(message.videoMessage, "gif"),
			gifInputExt: "mp4",
		};
	}

	if (message.videoMessage) {
		return { kind: "video", videoBytes: await downloadMediaToBuffer(message.videoMessage, "video") };
	}

	// Video notes (PTV): same bytes as video, but crop/mask to a filled circle for stickers.
	if (message.ptvMessage) {
		return {
			kind: "video",
			videoBytes: await downloadMediaToBuffer(message.ptvMessage, "ptv"),
			circular: true,
		};
	}

	if (message.documentMessage && isGifDocumentFile(message.documentMessage)) {
		return {
			kind: "gif",
			gifBytes: await downloadMediaToBuffer(message.documentMessage, "document"),
			gifInputExt: "gif",
		};
	}

	return null;
}

function startsWithCommand(text: string): boolean {
	return text.trimStart().startsWith("!");
}

type CreateWhatsAppClientOptions = {
	maxRetries?: number;
	baseDelayMs?: number;
};

export async function createWhatsAppClient({
	maxRetries = DEFAULT_MAX_RETRIES,
	baseDelayMs = DEFAULT_BASE_DELAY_MS,
}: CreateWhatsAppClientOptions = {}): Promise<WhatsAppClient> {
	const { version } = await fetchLatestBaileysVersion();
	const { state, saveCreds } = await useMultiFileAuthState("auth_info");

	logger.info(`Using WA version ${version.join(".")}`);

	let shuttingDown = false;
	let retryCount = 0;
	let currentSocket: WASocket | null = null;

	let onText: MessageEventHandler<TextMessageEvent> | null = null;
	let onSticker: MessageEventHandler<StickerMessageEvent> | null = null;
	let onImage: MessageEventHandler<ImageMessageEvent> | null = null;
	let onGif: MessageEventHandler<GifMessageEvent> | null = null;
	let onVideo: MessageEventHandler<VideoMessageEvent> | null = null;

	let connectedAt = 0;

	const incomingQueuesByJid = new Map<string, PQueue>();
	const groupCache = new Map<string, GroupMetadata>();
	const recentOutbound = new Map<string, proto.IMessage>();

	function incomingQueueFor(jid: string): PQueue {
		let queue = incomingQueuesByJid.get(jid);

		if (!queue) {
			queue = new PQueue({ concurrency: 1, autoStart: true });

			queue.once("idle", () => incomingQueuesByJid.delete(jid));

			incomingQueuesByJid.set(jid, queue);
		}

		return queue;
	}

	function rememberOutboundMessage(key: WAMessageKey | undefined | null, message: proto.IMessage | undefined | null) {
		const id = key?.id;
		if (!id || !message) return;

		recentOutbound.set(id, message);
		setTimeout(() => recentOutbound.delete(id), RECENT_OUTBOUND_TTL_MS);
	}

	function cacheGroupMetadata(metadata: GroupMetadata) {
		if (!metadata.id) return;
		groupCache.set(metadata.id, metadata);
	}

	async function ensureGroupMetadata(socket: WASocket, jid: string): Promise<void> {
		if (groupCache.has(jid)) return;

		try {
			cacheGroupMetadata(await socket.groupMetadata(jid));
		} catch (err) {
			logger.warn({ jid, err }, "Failed to load group metadata");
		}
	}

	function getRemoteIncomingJid(msg: WAMessage): string | null {
		const { message, key, messageTimestamp } = msg;

		if (!message || key.fromMe) return null;

		const timestamp = typeof messageTimestamp === "number" ? messageTimestamp : Number(messageTimestamp);

		if (timestamp < connectedAt) return null;

		return key.remoteJid ?? null;
	}

	function hasDispatchablePayload(raw: proto.IMessage): boolean {
		if (isViewOnceMessage(raw)) return false;

		const message = extractMessageContent(raw) ?? raw;
		const text = message.conversation ?? message.extendedTextMessage?.text;
		const caption =
			message.imageMessage?.caption ??
			message.videoMessage?.caption ??
			message.ptvMessage?.caption ??
			message.documentMessage?.caption;

		return (
			!!message.stickerMessage ||
			!!message.imageMessage ||
			!!message.videoMessage ||
			!!message.ptvMessage ||
			(!!message.documentMessage && isGifDocumentFile(message.documentMessage)) ||
			!!text ||
			!!caption
		);
	}

	async function handleIncomingMessage(msg: WAMessage): Promise<void> {
		const socket = currentSocket;
		if (!socket) return;

		try {
			const jid = getRemoteIncomingJid(msg);

			if (!jid) return;

			if (!msg.message) return;

			// Never turn view-once / one-time media into stickers.
			if (isViewOnceWaMessage(msg)) return;

			// extractMessageContent unwraps audioStickerMessage into stickerMessage (+ optional audioMessage).
			const message = extractMessageContent(msg.message) ?? msg.message;
			const contextInfo = getMessageContextInfo(message);
			const isGroup = isGroupJid(jid);
			const mentionedBot = isBotMentioned(socket, contextInfo?.mentionedJid);
			const isStickerLike = Boolean(message.stickerMessage);

			// Stickers stay DM-only. Everything else: DMs always, groups only when @mentioned.
			if (isStickerLike) {
				if (isGroup) return;
			} else if (isGroup && !mentionedBot) {
				return;
			}

			// Warm group metadata before handlers send — avoids a live IQ on every sendMessage.
			if (isGroup) {
				await ensureGroupMetadata(socket, jid);
			}

			const base: MessageContext = { jid, socket, isGroup, sourceMessage: msg };
			const text = message.conversation ?? message.extendedTextMessage?.text;

			if (message.stickerMessage) {
				const stickerBytes = await downloadMediaToBuffer(message.stickerMessage, "sticker");
				const audioBytes = message.stickerMessage.audioMessage
					? await downloadMediaToBuffer(message.stickerMessage.audioMessage, "audio")
					: undefined;

				await Promise.resolve(onSticker?.({ ...base, stickerBytes, audioBytes }));
				return;
			}

			async function dispatchMedia(media: DownloadedMedia): Promise<void> {
				if (media.kind === "image") {
					await Promise.resolve(onImage?.({ ...base, imageBytes: media.imageBytes }));
					return;
				}

				if (media.kind === "gif") {
					await Promise.resolve(onGif?.({ ...base, gifBytes: media.gifBytes, gifInputExt: media.gifInputExt }));
					return;
				}

				await Promise.resolve(onVideo?.({ ...base, videoBytes: media.videoBytes, circular: media.circular }));
			}

			const directMedia = await downloadMessageMedia(message);

			if (directMedia) {
				await dispatchMedia(directMedia);
				return;
			}

			if (!text) return;

			// Reply-to-media: treat quoted media like a normal media message. In DMs, !commands
			// still win; in groups commands are disabled so quoted media always wins.
			if (
				contextInfo?.quotedMessage &&
				!isViewOnceMessage(contextInfo.quotedMessage) &&
				(isGroup || !startsWithCommand(text))
			) {
				try {
					const quotedMedia = await downloadMessageMedia(contextInfo.quotedMessage);

					if (quotedMedia) {
						await dispatchMedia(quotedMedia);
						return;
					}
				} catch (err) {
					logger.warn(err, "Failed to download quoted media");
				}
			}

			// Groups: no !commands (text handler also enforces this).
			if (isGroup && startsWithCommand(text)) {
				return;
			}

			await Promise.resolve(onText?.({ ...base, text }));
		} catch (err) {
			logger.error(err, "Error processing incoming message");
		}
	}

	async function reportFatalAndExit(error: unknown, logMessage: string): Promise<void> {
		logger.error(error, logMessage);
		await closeSentry();
		process.exit(1);
	}

	let bootResolve: () => void;
	let bootReject: (err: Error) => void;
	let booted = false;

	function connectSocket() {
		const socket = makeWASocket({
			auth: {
				creds: state.creds,
				keys: makeCacheableSignalKeyStore(state.keys, logger),
			},
			version,
			printQRInTerminal: false,
			syncFullHistory: false,
			cachedGroupMetadata: async (jid) => groupCache.get(jid),
			getMessage: async (key) => {
				const id = key.id;
				if (!id) return undefined;
				return recentOutbound.get(id);
			},
		});

		currentSocket = socket;

		socket.ev.on("creds.update", saveCreds);

		socket.ev.on("groups.upsert", (groups) => {
			for (const group of groups) {
				cacheGroupMetadata(group);
			}
		});

		socket.ev.on("groups.update", (updates) => {
			for (const update of updates) {
				if (!update.id) continue;
				const current = groupCache.get(update.id);
				if (current) {
					groupCache.set(update.id, { ...current, ...update });
				}
			}
		});

		socket.ev.on("group-participants.update", (event) => {
			void socket
				.groupMetadata(event.id)
				.then(cacheGroupMetadata)
				.catch((err) => {
					logger.warn({ jid: event.id, err }, "Failed to refresh group metadata after participant update");
				});
		});

		socket.ev.on("connection.update", (update) => {
			const { connection, lastDisconnect, qr } = update;

			if (qr) {
				qrcode.generate(qr, { small: true });
			}

			if (connection === "open") {
				connectedAt = Math.floor(Date.now() / 1000);
				retryCount = 0;
				logger.info("Connected to WhatsApp!");

				void socket
					.groupFetchAllParticipating()
					.then((groups) => {
						for (const metadata of Object.values(groups)) {
							cacheGroupMetadata(metadata);
						}
						logger.info({ groupCount: Object.keys(groups).length }, "Cached participating group metadata");
					})
					.catch((err) => {
						logger.warn(err, "Failed to prefetch participating groups");
					});

				if (!booted) {
					booted = true;
					bootResolve();
				}
			}

			if (connection === "close") {
				if (shuttingDown) return;

				const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode;

				if (statusCode === DisconnectReason.loggedOut) {
					const error = lastDisconnect?.error ?? new Error("Logged out from WhatsApp.");

					if (!booted) return bootReject(error instanceof Error ? error : new Error("Logged out"));

					void reportFatalAndExit(error, "Logged out from WhatsApp.");
					return;
				}

				retryCount++;

				if (retryCount > maxRetries) {
					const message = `Failed to connect after ${maxRetries} retries`;
					const error = lastDisconnect?.error ?? new Error(message);

					if (!booted) {
						return bootReject(error instanceof Error ? error : new Error(message));
					}

					void reportFatalAndExit(error, `${message}. Exiting.`);
					return;
				}

				const delay = Math.min(baseDelayMs * 2 ** (retryCount - 1), 60_000);

				logger.info(`Retry ${retryCount}/${maxRetries} in ${(delay / 1000).toFixed(0)}s...`);

				setTimeout(connectSocket, delay);
			}
		});

		socket.ev.on("messages.upsert", ({ messages }) => {
			for (const msg of messages) {
				if (msg.key.fromMe) {
					rememberOutboundMessage(msg.key, msg.message);
				}

				const jid = getRemoteIncomingJid(msg);

				if (!jid) continue;

				if (!msg.message || !hasDispatchablePayload(msg.message)) continue;

				void incomingQueueFor(jid)
					.add(() => handleIncomingMessage(msg))
					.catch((err) => {
						logger.error(err, "Incoming message queue error");
					});
			}
		});
	}

	await new Promise<void>((resolve, reject) => {
		bootResolve = resolve;
		bootReject = reject;
		connectSocket();
	});

	return {
		onTextMessage: (cb) => {
			onText = cb;
		},
		onStickerMessage: (cb) => {
			onSticker = cb;
		},
		onImageMessage: (cb) => {
			onImage = cb;
		},
		onGifMessage: (cb) => {
			onGif = cb;
		},
		onVideoMessage: (cb) => {
			onVideo = cb;
		},
		shutdown: () => {
			shuttingDown = true;
			currentSocket?.end(undefined);
		},
	};
}
