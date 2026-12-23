import {
	type Contact,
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

import { logger } from "../logger.js";
import { MentionNameIndex, mentionedJidsIncludeBot, normalizeJid } from "./mentions.js";

const RECENT_OUTBOUND_TTL_MS = 10 * 60 * 1000;
const RECENT_QUOTE_TTL_MS = 24 * 60 * 60 * 1000;

const DEFAULT_AUTH_DIR = "auth_info";
const DEFAULT_MAX_RETRIES = 10;
const DEFAULT_BASE_DELAY_MS = 2_000;

const MAX_MEDIA_SIZE_BYTES = {
	sticker: 2 * 1024 * 1024,
	// Allow photos above the 4 MiB intake cap so they can be compressed before sending.
	image: 16 * 1024 * 1024,
	gif: 8 * 1024 * 1024,
	video: 16 * 1024 * 1024,
	ptv: 16 * 1024 * 1024,
	document: 8 * 1024 * 1024,
	// Allow voice notes above the 1 MiB intake cap so oversized notes can be skipped.
	audio: 4 * 1024 * 1024,
};

export type ReplyHandle = {
	text: (body: string) => Promise<void>;
	sticker: (bytes: Buffer, audio?: Buffer) => Promise<void>;
	image: (bytes: Buffer) => Promise<void>;
	gif: (bytes: Buffer) => Promise<void>;
	video: (bytes: Buffer) => Promise<void>;
};

export type Session = {
	chatId: string;
	senderId: string;
	senderName?: string;
	messageId: string;
	timestamp: number;
	isGroup: boolean;
	mentioned: boolean;
	quotedFromBot: boolean;
	quotedMessage?: QuotedChatMessage;
	/** `@` tokens that tag this bot in message text, such as `@5511...`. */
	botMentionTags: string[];
	/**
	 * Known display or push names keyed by mention user id (`726491739492`).
	 * Used only when rewriting text for RockLight. Local routing still sees raw `@` tokens.
	 */
	mentionNameByUser: Record<string, string>;
	reply: ReplyHandle;
};

export type QuotedChatMessage = {
	id: string;
	senderId: string;
	displayName: string;
	timestamp: number;
	text: string;
};

export type QuotedMedia =
	| { type: "image"; image: Buffer; caption?: string }
	| { type: "gif"; gif: Buffer; gifInputExt: "mp4" | "gif"; caption?: string }
	| { type: "video"; video: Buffer; circular?: boolean; caption?: string };

export type QuotedMediaRef = {
	kind: QuotedMedia["type"];
	download: () => Promise<QuotedMedia | null>;
};

export type StickerDownload = {
	sticker: Buffer;
	audio?: Buffer;
};

export type InboundMessage = Session &
	(
		| { type: "text"; text: string; quotedMedia?: QuotedMediaRef }
		| {
				type: "sticker";
				hasAudio: boolean;
				mimeType?: string;
				sticker?: Buffer;
				audio?: Buffer;
				download: () => Promise<StickerDownload>;
		  }
		| { type: "image"; caption?: string; mimeType?: string; image?: Buffer; download: () => Promise<Buffer> }
		| {
				type: "gif";
				gifInputExt: "mp4" | "gif";
				caption?: string;
				mimeType?: string;
				gif?: Buffer;
				download: () => Promise<Buffer>;
		  }
		| {
				type: "video";
				circular?: boolean;
				caption?: string;
				video?: Buffer;
				download: () => Promise<Buffer>;
		  }
		| { type: "audio"; mimeType?: string; audio?: Buffer; download: () => Promise<Buffer> }
	);

export type DisconnectedEvent = {
	reason: unknown;
	willRetry: boolean;
};

export type WhatsAppBotEventMap = {
	qr: string;
	ready: undefined;
	disconnected: DisconnectedEvent;
};

type MessageHandler = (message: InboundMessage) => void | Promise<void>;

export type WhatsAppBot = {
	on: <E extends keyof WhatsAppBotEventMap>(
		event: E,
		handler: WhatsAppBotEventMap[E] extends undefined ? () => void : (payload: WhatsAppBotEventMap[E]) => void,
	) => void;
	onMessage: (handler: MessageHandler) => void;
	connect: () => Promise<void>;
	shutdown: () => void;
};

type CreateWhatsAppBotOptions = {
	authDir?: string;
	maxRetries?: number;
	baseDelayMs?: number;
	/**
	 * When true, inbound media is classified and delivered as facts first.
	 * Bytes are fetched only when the handler calls `download()`.
	 */
	deferMediaDownload?: boolean;
};

function isGroupJid(jid: string): boolean {
	return jid.endsWith("@g.us");
}

function botIdCandidates(socket: WASocket): string[] {
	const me = socket.user;

	if (!me) return [];

	return [me.id, me.lid, me.phoneNumber].filter((value): value is string => Boolean(value)).map(normalizeJid);
}

function botMentionTags(socket: WASocket): string[] {
	const tags = new Set<string>();

	for (const jid of botIdCandidates(socket)) {
		const user = jid.split("@")[0];
		if (user) tags.add(`@${user}`);
	}

	return [...tags];
}

function isBotMentioned(socket: WASocket, mentionedJid?: string[] | null): boolean {
	return mentionedJidsIncludeBot(mentionedJid, botIdCandidates(socket));
}

function messageTimestampSeconds(msg: WAMessage): number {
	const raw = msg.messageTimestamp;
	const timestamp = typeof raw === "number" ? raw : Number(raw);
	return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : Math.floor(Date.now() / 1000);
}

function quotedFromBot(socket: WASocket, contextInfo: proto.IContextInfo | undefined | null): boolean {
	if (!contextInfo?.quotedMessage) return false;

	const participant = contextInfo.participant;
	if (!participant) return false;

	return botIdCandidates(socket).includes(normalizeJid(participant));
}

function senderIdFor(msg: WAMessage, chatId: string, isGroup: boolean): string {
	if (!isGroup) return chatId;

	const participant = msg.key.participantAlt ?? msg.key.participant;
	return participant ?? chatId;
}

function getMessageContextInfo(message: proto.IMessage): proto.IContextInfo | undefined | null {
	return (
		message.extendedTextMessage?.contextInfo ??
		message.imageMessage?.contextInfo ??
		message.videoMessage?.contextInfo ??
		message.ptvMessage?.contextInfo ??
		message.documentMessage?.contextInfo ??
		message.stickerMessage?.contextInfo ??
		message.audioMessage?.contextInfo
	);
}

function mediaCaption(message: proto.IMessage): string | undefined {
	const caption =
		message.imageMessage?.caption ??
		message.videoMessage?.caption ??
		message.ptvMessage?.caption ??
		message.documentMessage?.caption;

	return caption || undefined;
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

function quotedTextFrom(raw: proto.IMessage): string | undefined {
	const message = extractMessageContent(raw) ?? raw;
	const text = message.conversation ?? message.extendedTextMessage?.text;
	if (text?.trim()) return text;

	const caption = mediaCaption(message);
	if (caption?.trim()) return caption;

	if (message.stickerMessage) return "sticker";
	if (message.audioMessage) return "voice note";
	if (message.imageMessage) return "image";
	if (message.videoMessage?.gifPlayback === true) return "gif";
	if (message.videoMessage || message.ptvMessage) return "video";
	if (message.documentMessage && isGifDocumentFile(message.documentMessage)) return "gif";
	return undefined;
}

function inboundQuoteText(message: InboundMessage): string | undefined {
	if (message.type === "text") return message.text;
	if (message.type === "image" || message.type === "gif" || message.type === "video") {
		return message.caption?.trim() ? message.caption : message.type;
	}
	if (message.type === "sticker") return "sticker";
	if (message.type === "audio") return "voice note";
	return undefined;
}

function quotedMediaKind(raw: proto.IMessage): QuotedMedia["type"] | null {
	const message = extractMessageContent(raw) ?? raw;

	if (message.imageMessage) return "image";
	if (message.videoMessage?.gifPlayback === true) return "gif";
	if (message.videoMessage || message.ptvMessage) return "video";
	if (message.documentMessage && isGifDocumentFile(message.documentMessage)) return "gif";
	return null;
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
	| { kind: "image"; imageBytes: Buffer; caption?: string }
	| { kind: "gif"; gifBytes: Buffer; gifInputExt: "mp4" | "gif"; caption?: string }
	| { kind: "video"; videoBytes: Buffer; circular?: boolean; caption?: string };

async function downloadMessageMedia(raw: proto.IMessage): Promise<DownloadedMedia | null> {
	const message = extractMessageContent(raw) ?? raw;
	const caption = mediaCaption(message);

	if (message.imageMessage) {
		return { kind: "image", imageBytes: await downloadMediaToBuffer(message.imageMessage, "image"), caption };
	}

	if (message.videoMessage?.gifPlayback === true) {
		return {
			kind: "gif",
			gifBytes: await downloadMediaToBuffer(message.videoMessage, "gif"),
			gifInputExt: "mp4",
			caption,
		};
	}

	if (message.videoMessage) {
		return { kind: "video", videoBytes: await downloadMediaToBuffer(message.videoMessage, "video"), caption };
	}

	// Video notes (PTV): same bytes as video, but crop/mask to a filled circle for stickers.
	if (message.ptvMessage) {
		return {
			kind: "video",
			videoBytes: await downloadMediaToBuffer(message.ptvMessage, "ptv"),
			circular: true,
			caption,
		};
	}

	if (message.documentMessage && isGifDocumentFile(message.documentMessage)) {
		return {
			kind: "gif",
			gifBytes: await downloadMediaToBuffer(message.documentMessage, "document"),
			gifInputExt: "gif",
			caption,
		};
	}

	return null;
}

function quotedMediaFromDownload(media: DownloadedMedia): QuotedMedia {
	if (media.kind === "image") {
		return { type: "image", image: media.imageBytes, caption: media.caption };
	}

	if (media.kind === "gif") {
		return { type: "gif", gif: media.gifBytes, gifInputExt: media.gifInputExt, caption: media.caption };
	}

	return { type: "video", video: media.videoBytes, circular: media.circular, caption: media.caption };
}

type ClassifiedMedia =
	| { type: "sticker"; hasAudio: boolean; mimeType?: string }
	| { type: "image"; caption?: string; mimeType?: string }
	| { type: "gif"; gifInputExt: "mp4" | "gif"; caption?: string; mimeType?: string }
	| { type: "video"; circular?: boolean; caption?: string }
	| { type: "audio"; mimeType?: string };

function optionalMime(value: string | null | undefined): string | undefined {
	const mime = value?.trim();
	return mime ? mime : undefined;
}

function classifyDirectMedia(message: proto.IMessage): ClassifiedMedia | null {
	if (message.stickerMessage) {
		return {
			type: "sticker",
			hasAudio: Boolean(message.stickerMessage.audioMessage),
			mimeType: optionalMime(message.stickerMessage.mimetype),
		};
	}

	const caption = mediaCaption(message);

	if (message.imageMessage) {
		return { type: "image", caption, mimeType: optionalMime(message.imageMessage.mimetype) };
	}

	if (message.videoMessage?.gifPlayback === true) {
		return { type: "gif", gifInputExt: "mp4", caption, mimeType: optionalMime(message.videoMessage.mimetype) };
	}

	if (message.videoMessage) {
		return { type: "video", caption };
	}

	if (message.ptvMessage) {
		return { type: "video", circular: true, caption };
	}

	if (message.documentMessage && isGifDocumentFile(message.documentMessage)) {
		return {
			type: "gif",
			gifInputExt: "gif",
			caption,
			mimeType: optionalMime(message.documentMessage.mimetype) ?? "image/gif",
		};
	}

	if (message.audioMessage) {
		return { type: "audio", mimeType: optionalMime(message.audioMessage.mimetype) };
	}

	return null;
}

function cachedDownload<T>(download: () => Promise<T>): () => Promise<T> {
	let pending: Promise<T> | null = null;

	return () => {
		pending ??= download();
		return pending;
	};
}

export function createWhatsAppBot({
	authDir = DEFAULT_AUTH_DIR,
	maxRetries = DEFAULT_MAX_RETRIES,
	baseDelayMs = DEFAULT_BASE_DELAY_MS,
	deferMediaDownload = false,
}: CreateWhatsAppBotOptions = {}): WhatsAppBot {
	let shuttingDown = false;
	let retryCount = 0;
	let currentSocket: WASocket | null = null;
	let connectedAt = 0;
	let openedOnce = false;
	let connecting = false;

	let onQr: ((qr: string) => void) | null = null;
	let onReady: (() => void) | null = null;
	let onDisconnected: ((event: DisconnectedEvent) => void) | null = null;
	let onMessageHandler: MessageHandler | null = null;
	const handlerWaiters: Array<() => void> = [];

	let connectResolve: (() => void) | null = null;
	let connectReject: ((err: Error) => void) | null = null;
	let connectPromise: Promise<void> | null = null;

	const incomingQueuesByJid = new Map<string, PQueue>();
	const groupCache = new Map<string, GroupMetadata>();
	const recentOutbound = new Map<string, proto.IMessage>();
	const recentQuotes = new Map<string, QuotedChatMessage>();
	const mentionNames = new MentionNameIndex();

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

	function rememberQuote(quote: QuotedChatMessage) {
		recentQuotes.set(quote.id, quote);
		setTimeout(() => recentQuotes.delete(quote.id), RECENT_QUOTE_TTL_MS);
	}

	function botSenderId(socket: WASocket): string | undefined {
		return socket.user?.id ?? socket.user?.lid ?? socket.user?.phoneNumber ?? undefined;
	}

	function quotedChatMessage(
		socket: WASocket,
		contextInfo: proto.IContextInfo | undefined | null,
		fallbackTimestamp: number,
	): QuotedChatMessage | undefined {
		if (!contextInfo?.quotedMessage || isViewOnceMessage(contextInfo.quotedMessage)) return undefined;

		const id = contextInfo.stanzaId?.trim();
		if (!id) return undefined;

		const cached = recentQuotes.get(id);
		if (cached) return cached;

		const participant = contextInfo.participant;
		const fromBot = quotedFromBot(socket, contextInfo);
		const senderId = fromBot ? (botSenderId(socket) ?? participant) : participant;
		if (!senderId) return undefined;

		const outbound = recentOutbound.get(id);
		const text = quotedTextFrom(outbound ?? contextInfo.quotedMessage);
		if (!text?.trim()) return undefined;

		const displayName = fromBot ? socket.user?.name?.trim() || senderId : senderId;

		return {
			id,
			senderId,
			displayName,
			timestamp: fallbackTimestamp,
			text,
		};
	}

	function rememberContactNames(contacts: Array<Partial<Contact> | Contact>) {
		for (const contact of contacts) {
			mentionNames.remember(contact);
		}
	}

	function rememberGroupParticipantNames(metadata: GroupMetadata) {
		for (const participant of metadata.participants ?? []) {
			mentionNames.remember(participant);
		}
	}

	function mentionNameByUserFor(socket: WASocket, chatId: string, isGroup: boolean): Record<string, string> {
		if (isGroup) {
			const metadata = groupCache.get(chatId);
			if (metadata) rememberGroupParticipantNames(metadata);
		}

		mentionNames.rememberDisplayName(botIdCandidates(socket), socket.user?.name);

		return mentionNames.snapshot();
	}

	function cacheGroupMetadata(metadata: GroupMetadata) {
		if (!metadata.id) return;
		groupCache.set(metadata.id, metadata);
		rememberGroupParticipantNames(metadata);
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
		const caption = mediaCaption(message);

		return (
			!!message.stickerMessage ||
			!!message.imageMessage ||
			!!message.videoMessage ||
			!!message.ptvMessage ||
			!!message.audioMessage ||
			(!!message.documentMessage && isGifDocumentFile(message.documentMessage)) ||
			!!text ||
			!!caption
		);
	}

	async function waitForMessageHandler(): Promise<MessageHandler> {
		if (onMessageHandler) return onMessageHandler;

		await new Promise<void>((resolve) => {
			handlerWaiters.push(resolve);
		});

		if (!onMessageHandler) {
			throw new Error("Message handler detached before delivery");
		}

		return onMessageHandler;
	}

	function createReplyHandle(chatId: string, isGroup: boolean, sourceMessage: WAMessage): ReplyHandle {
		const quotedOptions = isGroup
			? {
					quoted: {
						key: {
							remoteJid: sourceMessage.key.remoteJid,
							id: sourceMessage.key.id,
							fromMe: sourceMessage.key.fromMe,
							participant: sourceMessage.key.participant,
						},
						message: sourceMessage.message,
					},
				}
			: undefined;

		async function send(
			content: Parameters<WASocket["sendMessage"]>[1],
			logFields: Record<string, unknown>,
			logMsg: string,
		): Promise<void> {
			const socket = currentSocket;
			if (!socket) {
				throw new Error("WhatsApp socket is not connected");
			}

			logger.info({ ...logFields, chatId, isGroup }, logMsg);

			try {
				await socket.sendMessage(chatId, content, quotedOptions);
			} catch (error) {
				if (!quotedOptions) throw error;

				logger.warn({ err: error, chatId }, "Quoted group send failed, retrying without quote");
				await socket.sendMessage(chatId, content);
			}
		}

		return {
			text: async (body: string) => {
				await send({ text: body }, { text: body }, "Sending text");
			},
			sticker: async (bytes: Buffer, audio?: Buffer) => {
				if (audio?.length) {
					await send(
						{ sticker: bytes, sound: audio },
						{ stickerByteLength: bytes.length, audioByteLength: audio.length },
						"Sending sticker with sound",
					);
					return;
				}

				await send({ sticker: bytes }, { stickerByteLength: bytes.length }, "Sending sticker");
			},
			image: async (bytes: Buffer) => {
				await send({ image: bytes }, { imageByteLength: bytes.length }, "Sending image");
			},
			gif: async (bytes: Buffer) => {
				await send({ video: bytes, gifPlayback: true }, { gifByteLength: bytes.length }, "Sending gif playback");
			},
			video: async (bytes: Buffer) => {
				await send({ video: bytes, mimetype: "video/mp4" }, { videoByteLength: bytes.length }, "Sending video");
			},
		};
	}

	async function deliver(message: InboundMessage): Promise<void> {
		const text = inboundQuoteText(message);
		if (text?.trim()) {
			rememberQuote({
				id: message.messageId,
				senderId: message.senderId,
				displayName: message.senderName?.trim() || message.senderId,
				timestamp: message.timestamp,
				text,
			});
		}

		const handler = await waitForMessageHandler();
		await handler(message);
	}

	async function handleIncomingMessage(msg: WAMessage): Promise<void> {
		const socket = currentSocket;
		if (!socket) return;

		try {
			const chatId = getRemoteIncomingJid(msg);

			if (!chatId) return;

			if (!msg.message) return;

			// Never turn view-once / one-time media into stickers.
			if (isViewOnceWaMessage(msg)) return;

			// extractMessageContent unwraps audioStickerMessage into stickerMessage (+ optional audioMessage).
			const message = extractMessageContent(msg.message) ?? msg.message;
			const contextInfo = getMessageContextInfo(message);
			const isGroup = isGroupJid(chatId);
			const mentioned = isBotMentioned(socket, contextInfo?.mentionedJid);
			const senderId = senderIdFor(msg, chatId, isGroup);

			// Warm group metadata before handlers send — avoids a live IQ on every sendMessage.
			if (isGroup) {
				await ensureGroupMetadata(socket, chatId);
			}

			mentionNames.rememberPushName(
				isGroup
					? [senderId, msg.key.participant, msg.key.participantAlt]
					: [senderId, msg.key.remoteJid, msg.key.remoteJidAlt],
				msg.pushName,
			);

			const session: Session = {
				chatId,
				senderId,
				senderName: msg.pushName?.trim() || undefined,
				messageId: msg.key.id ?? `${chatId}:${messageTimestampSeconds(msg)}:${senderId}`,
				timestamp: messageTimestampSeconds(msg),
				isGroup,
				mentioned,
				quotedFromBot: quotedFromBot(socket, contextInfo),
				quotedMessage: quotedChatMessage(socket, contextInfo, messageTimestampSeconds(msg)),
				botMentionTags: botMentionTags(socket),
				mentionNameByUser: mentionNameByUserFor(socket, chatId, isGroup),
				reply: createReplyHandle(chatId, isGroup, msg),
			};

			const classified = classifyDirectMedia(message);

			if (classified?.type === "sticker" && message.stickerMessage) {
				const stickerMessage = message.stickerMessage;
				const download = cachedDownload(async () => {
					const sticker = await downloadMediaToBuffer(stickerMessage, "sticker");
					const audio = stickerMessage.audioMessage
						? await downloadMediaToBuffer(stickerMessage.audioMessage, "audio")
						: undefined;

					return { sticker, audio };
				});

				if (deferMediaDownload) {
					await deliver({
						...session,
						type: "sticker",
						hasAudio: classified.hasAudio,
						mimeType: classified.mimeType,
						download,
					});
					return;
				}

				const downloaded = await download();
				await deliver({
					...session,
					type: "sticker",
					hasAudio: classified.hasAudio,
					mimeType: classified.mimeType,
					sticker: downloaded.sticker,
					audio: downloaded.audio,
					download,
				});
				return;
			}

			if (classified && classified.type !== "sticker") {
				const download = cachedDownload(async () => {
					const media = await downloadMessageMedia(message);
					if (!media) {
						throw new Error("Classified media could not be downloaded");
					}

					if (media.kind === "image") return media.imageBytes;
					if (media.kind === "gif") return media.gifBytes;
					return media.videoBytes;
				});

				if (classified.type === "image") {
					if (deferMediaDownload) {
						await deliver({
							...session,
							type: "image",
							caption: classified.caption,
							mimeType: classified.mimeType,
							download,
						});
						return;
					}

					await deliver({
						...session,
						type: "image",
						caption: classified.caption,
						mimeType: classified.mimeType,
						image: await download(),
						download,
					});
					return;
				}

				if (classified.type === "gif") {
					if (deferMediaDownload) {
						await deliver({
							...session,
							type: "gif",
							gifInputExt: classified.gifInputExt,
							caption: classified.caption,
							mimeType: classified.mimeType,
							download,
						});
						return;
					}

					await deliver({
						...session,
						type: "gif",
						gifInputExt: classified.gifInputExt,
						caption: classified.caption,
						mimeType: classified.mimeType,
						gif: await download(),
						download,
					});
					return;
				}

				if (classified.type === "audio") {
					const audioMessage = message.audioMessage;
					if (!audioMessage) return;

					const downloadAudio = cachedDownload(() => downloadMediaToBuffer(audioMessage, "audio"));

					if (deferMediaDownload) {
						await deliver({ ...session, type: "audio", mimeType: classified.mimeType, download: downloadAudio });
						return;
					}

					await deliver({
						...session,
						type: "audio",
						mimeType: classified.mimeType,
						audio: await downloadAudio(),
						download: downloadAudio,
					});
					return;
				}

				if (deferMediaDownload) {
					await deliver({
						...session,
						type: "video",
						circular: classified.circular,
						caption: classified.caption,
						download,
					});
					return;
				}

				await deliver({
					...session,
					type: "video",
					circular: classified.circular,
					caption: classified.caption,
					video: await download(),
					download,
				});
				return;
			}

			const text = message.conversation ?? message.extendedTextMessage?.text;
			if (!text) return;

			const quoted = contextInfo?.quotedMessage;
			const quotedKind = quoted && !isViewOnceMessage(quoted) ? quotedMediaKind(quoted) : null;
			const quotedMedia: QuotedMediaRef | undefined =
				quoted && quotedKind
					? {
							kind: quotedKind,
							download: async () => {
								const downloaded = await downloadMessageMedia(quoted);
								return downloaded ? quotedMediaFromDownload(downloaded) : null;
							},
						}
					: undefined;

			await deliver({ ...session, type: "text", text, quotedMedia });
		} catch (err) {
			logger.error(err, "Error processing incoming message");
		}
	}

	function emitDisconnected(reason: unknown, willRetry: boolean) {
		onDisconnected?.({ reason, willRetry });
	}

	async function connectSocket(
		state: Awaited<ReturnType<typeof useMultiFileAuthState>>["state"],
		saveCreds: () => Promise<void>,
		version: [number, number, number],
	) {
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

		socket.ev.on("contacts.upsert", rememberContactNames);
		socket.ev.on("contacts.update", rememberContactNames);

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
				onQr?.(qr);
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

				onReady?.();

				if (!openedOnce) {
					openedOnce = true;
					connectResolve?.();
					connectResolve = null;
					connectReject = null;
				}
			}

			if (connection === "close") {
				if (shuttingDown) return;

				const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode;

				if (statusCode === DisconnectReason.loggedOut) {
					const error = lastDisconnect?.error ?? new Error("Logged out from WhatsApp.");
					const reason = error instanceof Error ? error : new Error("Logged out");

					if (!openedOnce) {
						connectReject?.(reason);
						connectResolve = null;
						connectReject = null;
						return;
					}

					emitDisconnected(reason, false);
					return;
				}

				retryCount++;

				if (retryCount > maxRetries) {
					const message = `Failed to connect after ${maxRetries} retries`;
					const error = lastDisconnect?.error ?? new Error(message);
					const reason = error instanceof Error ? error : new Error(message);

					if (!openedOnce) {
						connectReject?.(reason);
						connectResolve = null;
						connectReject = null;
						return;
					}

					emitDisconnected(reason, false);
					return;
				}

				const delay = Math.min(baseDelayMs * 2 ** (retryCount - 1), 60_000);

				logger.info(`Retry ${retryCount}/${maxRetries} in ${(delay / 1000).toFixed(0)}s...`);
				emitDisconnected(lastDisconnect?.error ?? new Error("WhatsApp connection closed"), true);

				setTimeout(() => {
					void connectSocket(state, saveCreds, version);
				}, delay);
			}
		});

		socket.ev.on("messages.upsert", ({ messages }) => {
			for (const msg of messages) {
				if (msg.key.fromMe) {
					rememberOutboundMessage(msg.key, msg.message);
					const id = msg.key.id;
					const text = msg.message ? quotedTextFrom(msg.message) : undefined;
					const senderId = botSenderId(socket);
					if (id && text?.trim() && senderId) {
						rememberQuote({
							id,
							senderId,
							displayName: socket.user?.name?.trim() || senderId,
							timestamp: messageTimestampSeconds(msg),
							text,
						});
					}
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

	return {
		on: (event, handler) => {
			if (event === "qr") {
				onQr = handler as (qr: string) => void;
				return;
			}

			if (event === "ready") {
				onReady = handler as () => void;
				return;
			}

			onDisconnected = handler as (payload: DisconnectedEvent) => void;
		},
		onMessage: (handler) => {
			onMessageHandler = handler;
			for (const resolve of handlerWaiters) resolve();
			handlerWaiters.length = 0;
		},
		connect: async () => {
			if (connectPromise) return connectPromise;
			if (connecting) return connectPromise ?? Promise.resolve();

			connecting = true;

			connectPromise = (async () => {
				const { version } = await fetchLatestBaileysVersion();
				const { state, saveCreds } = await useMultiFileAuthState(authDir);

				logger.info(`Using WA version ${version.join(".")}`);

				await new Promise<void>((resolve, reject) => {
					connectResolve = resolve;
					connectReject = reject;
					void connectSocket(state, saveCreds, version);
				});
			})();

			try {
				await connectPromise;
			} catch (error) {
				connectPromise = null;
				connecting = false;
				throw error;
			}
		},
		shutdown: () => {
			shuttingDown = true;
			currentSocket?.end(undefined);
		},
	};
}
