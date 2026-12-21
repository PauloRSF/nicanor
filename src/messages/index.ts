import qrcode from "qrcode-terminal";

import { type CommandParams, CommandRouter, startsWithCommand } from "../_lib/command-router.js";
import { logger } from "../_lib/logger.js";
import { createWhatsAppBot, type InboundMessage, type QuotedMedia, type Session } from "../_lib/whatsapp/client.js";
import { closeSentry } from "../instrument.js";
import {
	handlePersonalityInbound,
	initPersonality,
	isGroupPersonalityEnabled,
	maybePersonalityReply,
	shutdownPersonality,
} from "../personality/index.js";
import { downloadSocialMediaCommand, socialMediaToSticker } from "../social/commands.js";
import { extractHttpUrl, extractSocialUrl } from "../social/detect.js";
import {
	deleteSticker,
	saveGifAsSticker,
	saveImageAsSticker,
	saveSticker,
	saveVideoToSticker,
	searchStickers,
	sendRawLastSticker,
	tagSticker,
} from "../sticker/commands.js";
import { isStickerTaggingEnabled, toggleStickerTagging } from "../user-settings/index.js";
import { shouldAcceptMessage, shouldDropGroupCommand, shouldTreatQuotedMediaAsMedia } from "./policy.js";
import type { Context } from "./types.js";

const TAGGING_DISABLED_REPLY = "A marcação de tags está desativada. Use *!habilitartags* para ativá-la.";
const TAGGING_COMMANDS = new Set(["!tag", "!t", "!search", "!s"]);

function toContext(session: Session): Context {
	const enrichedLogger = logger.child({ jid: session.chatId });

	return {
		userId: session.chatId,
		chatId: session.chatId,
		senderId: session.senderId,
		logger: enrichedLogger,
		isGroup: session.isGroup,
		mentioned: session.mentioned,
		sendText: (text) => session.reply.text(text),
		sendSticker: (bytes, audio) => session.reply.sticker(bytes, audio),
		sendImage: (bytes) => session.reply.image(bytes),
		sendGif: (bytes) => session.reply.gif(bytes),
		sendVideo: (bytes) => session.reply.video(bytes),
	};
}

function requireStickerTagging(
	handler: (context: CommandParams<Context>) => Promise<void>,
): (context: CommandParams<Context>) => Promise<void> {
	return async (context) => {
		if (!(await isStickerTaggingEnabled(context.userId))) {
			return await context.sendText(TAGGING_DISABLED_REPLY);
		}

		return await handler(context);
	};
}

async function toggleTaggingCommand({ userId, sendText }: CommandParams<Context>): Promise<void> {
	const enabled = await toggleStickerTagging(userId);

	if (enabled) {
		return await sendText("Marcação de tags ativada. Use *!tag* para marcar e *!search* para buscar.");
	}

	return await sendText("Marcação de tags desativada.");
}

let shutdownFn: (() => void) | null = null;

export function shutdown(): void {
	shutdownFn?.();
	shutdownFn = null;
	shutdownPersonality();
}

async function handleQuotedMedia(context: Context, media: QuotedMedia): Promise<void> {
	if (media.type === "image") {
		context.logger
			.child({ class: "message-events" })
			.info({ imageByteLength: media.image.length, isGroup: context.isGroup }, "Received image message");

		try {
			await saveImageAsSticker(context, { image: media.image });
		} catch (error) {
			logger.error(error, "Error processing image message");
			if (context.isGroup) {
				await context.sendText("Não consegui converter esta imagem para figurinha.");
			}
		}
		return;
	}

	if (media.type === "gif") {
		context.logger
			.child({ class: "message-events" })
			.info(
				{ gifByteLength: media.gif.length, gifInputExt: media.gifInputExt, isGroup: context.isGroup },
				media.gifInputExt === "gif" ? "Received gif document message" : "Received gif playback message",
			);

		try {
			await saveGifAsSticker(context, { gif: media.gif, gifInputExt: media.gifInputExt });
		} catch (error) {
			logger.error(error, "Error processing gif message");
			await context.sendText("Não consegui converter este GIF para figurinha.");
		}
		return;
	}

	context.logger
		.child({ class: "message-events" })
		.info(
			{ videoByteLength: media.video.length, circular: media.circular, isGroup: context.isGroup },
			"Received video message",
		);

	try {
		await saveVideoToSticker(context, { video: media.video, circular: media.circular });
	} catch (error) {
		logger.error(error, "Error processing video message");
		await context.sendText("Não consegui converter este vídeo para figurinha.");
	}
}

async function handleInboundMessage(
	message: InboundMessage,
	commandRouter: ReturnType<typeof CommandRouter<Context>>,
	bot: ReturnType<typeof createWhatsAppBot>,
): Promise<void> {
	const personalityHost = {
		botIds: () => bot.botIds(),
		getGroup: (chatId: string) => bot.getGroup(chatId),
	};

	if (isGroupPersonalityEnabled()) {
		try {
			const consumed = await handlePersonalityInbound(message, personalityHost);
			if (consumed) return;
		} catch (error) {
			logger.error(error, "Group personality inbound handling failed");
		}
	}

	if (!shouldAcceptMessage(message)) {
		if (isGroupPersonalityEnabled()) {
			try {
				await maybePersonalityReply(message, personalityHost);
			} catch (error) {
				logger.error(error, "Group personality reply failed");
			}
		}
		return;
	}

	const context = toContext(message);
	const eventsLogger = context.logger.child({ class: "message-events" });

	if (message.type === "sticker") {
		let sticker: Buffer;
		let audio: Buffer | undefined;

		try {
			({ sticker, audio } = await message.download());
		} catch (error) {
			logger.error(error, "Error processing incoming message");
			return;
		}

		eventsLogger.info(
			{ stickerByteLength: sticker.length, audioByteLength: audio?.length ?? 0 },
			"Received sticker message",
		);

		try {
			await saveSticker(context, { sticker, audio });
		} catch (error) {
			logger.error(error, "Error processing sticker message");
		}
		return;
	}

	if (message.type === "image") {
		let image: Buffer;

		try {
			image = await message.download();
		} catch (error) {
			logger.error(error, "Error processing incoming message");
			return;
		}

		eventsLogger.info({ imageByteLength: image.length, isGroup: message.isGroup }, "Received image message");

		try {
			await saveImageAsSticker(context, { image });
		} catch (error) {
			logger.error(error, "Error processing image message");
			if (message.isGroup) {
				await context.sendText("Não consegui converter esta imagem para figurinha.");
			}
		}
		return;
	}

	if (message.type === "gif") {
		let gif: Buffer;

		try {
			gif = await message.download();
		} catch (error) {
			logger.error(error, "Error processing incoming message");
			return;
		}

		eventsLogger.info(
			{ gifByteLength: gif.length, gifInputExt: message.gifInputExt, isGroup: message.isGroup },
			message.gifInputExt === "gif" ? "Received gif document message" : "Received gif playback message",
		);

		try {
			await saveGifAsSticker(context, { gif, gifInputExt: message.gifInputExt });
		} catch (error) {
			logger.error(error, "Error processing gif message");
			await context.sendText("Não consegui converter este GIF para figurinha.");
		}
		return;
	}

	if (message.type === "video") {
		let video: Buffer;

		try {
			video = await message.download();
		} catch (error) {
			logger.error(error, "Error processing incoming message");
			return;
		}

		eventsLogger.info(
			{ videoByteLength: video.length, circular: message.circular, isGroup: message.isGroup },
			"Received video message",
		);

		try {
			await saveVideoToSticker(context, { video, circular: message.circular });
		} catch (error) {
			logger.error(error, "Error processing video message");
			await context.sendText("Não consegui converter este vídeo para figurinha.");
		}
		return;
	}

	try {
		if (shouldTreatQuotedMediaAsMedia(message) && message.quotedMedia) {
			try {
				const quoted = await message.quotedMedia.download();

				if (quoted) {
					await handleQuotedMedia(context, quoted);
					return;
				}
			} catch (error) {
				logger.warn(error, "Failed to download quoted media");
			}
		}

		if (shouldDropGroupCommand(message)) {
			return;
		}

		eventsLogger.info({ text: message.text, isGroup: message.isGroup }, "Received text message");

		if (!startsWithCommand(message.text)) {
			const socialUrl = extractSocialUrl(message.text);

			if (socialUrl) {
				await socialMediaToSticker({ ...context, args: [socialUrl] });
				return;
			}

			const candidateUrl = extractHttpUrl(message.text);
			if (candidateUrl) {
				context.logger.error(
					{ text: message.text, candidateUrl, isGroup: message.isGroup },
					"Message contained a URL that Nicanor did not try to convert to a sticker",
				);
			}
		}

		// Sticker commands stay DM-only. Group text can still get a personality reply.
		if (message.isGroup) {
			if (isGroupPersonalityEnabled()) {
				try {
					await maybePersonalityReply(message, personalityHost);
				} catch (error) {
					logger.error(error, "Group personality reply failed");
				}
			}
			return;
		}

		await commandRouter.handle(context, message.text);
	} catch (error) {
		logger.error(error, "Error processing text message");
		if (message.isGroup) {
			await context.sendText("Não consegui processar essa mensagem.");
		}
	}
}

export async function init(): Promise<void> {
	await initPersonality();

	const bot = createWhatsAppBot({ deferMediaDownload: true });
	shutdownFn = () => {
		bot.shutdown();
	};

	bot.on("qr", (qr) => {
		qrcode.generate(qr, { small: true });
	});

	bot.on("disconnected", ({ reason, willRetry }) => {
		if (willRetry) return;

		void (async () => {
			logger.error(reason, "WhatsApp disconnected. Exiting.");
			await closeSentry();
			process.exit(1);
		})();
	});

	const commandRouter = CommandRouter<Context>();

	commandRouter.command({
		command: ["<default>"],
		help: "Mostra esta mensagem",
		handler: ({ sendText }) =>
			sendText(
				"Envie somente mídias (imagens, vídeos ou GIFs) para que eu transforme em figurinha.\n\nEnvie *!h* para ver a lista dos comandos que eu posso executar.",
			),
	});

	commandRouter.command({
		command: ["!help", "!h"],
		help: "Mostra esta mensagem",
		handler: async ({ userId, sendText }) => {
			const taggingEnabled = await isStickerTaggingEnabled(userId);
			const intro =
				"Oi, eu sou o Nicanor 🤖!\n\nVocê pode me enviar images, vídeos ou GIFs e eu vou transformá-los em figurinha. Em grupos, você pode me marcar (@) em mensagem com mídias.\n\nMeus comandos são:\n\n";

			const help = commandRouter.helpText((cmd) => {
				if (!taggingEnabled && cmd.command.some((alias) => TAGGING_COMMANDS.has(alias))) {
					return false;
				}

				return true;
			});

			await sendText(`${intro}${help}`);
		},
	});

	commandRouter.command({
		command: ["!figurinha", "!f", "!x", "!twitter"],
		help: "Converte uma mídia do X/Twitter, TikTok ou Instagram em figurinha (informe o link)",
		handler: socialMediaToSticker,
	});

	commandRouter.command({
		command: ["!baixar", "!b"],
		help: "Baixa uma mídia do X/Twitter, TikTok ou Instagram (informe o link)",
		handler: downloadSocialMediaCommand,
	});

	commandRouter.command({
		command: ["!raw", "!r"],
		help: "Envia o arquivo da última figurinha",
		handler: sendRawLastSticker,
	});

	commandRouter.command({
		command: ["!habilitartags"],
		help: "Ativa ou desativa a marcação de figurinhas com tags",
		handler: toggleTaggingCommand,
	});

	commandRouter.command({
		command: ["!tag", "!t"],
		help: "Marca a última figurinha com tags",
		handler: requireStickerTagging(tagSticker),
	});

	commandRouter.command({
		command: ["!search", "!s"],
		help: "Busca figurinhas por tags",
		handler: requireStickerTagging(searchStickers),
	});

	commandRouter.command({
		command: ["!delete", "!d"],
		help: "Apaga a última figurinha",
		handler: deleteSticker,
	});

	bot.onMessage(async (message) => {
		await handleInboundMessage(message, commandRouter, bot);
	});

	await bot.connect();
}
