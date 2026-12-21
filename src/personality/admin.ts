import { startsWithCommand } from "../_lib/command-router.js";
import type { GroupSnapshot, InboundMessage } from "../_lib/whatsapp/client.js";
import { backupDatabaseFile } from "./backup.js";
import type { PersonalityConfig } from "./config.js";
import type { PersonalityStore } from "./db.js";
import { idsOverlap, normalizeJid } from "./ids.js";
import { PRIVACY_NOTICE } from "./privacy.js";

export type AdminHost = {
	getGroup: (chatId: string) => Promise<GroupSnapshot | null>;
};

function commandParts(text: string): string[] {
	return text.trim().split(/\s+/).filter(Boolean);
}

export function isPersonalityCommand(text: string): boolean {
	if (!startsWithCommand(text)) return false;
	const [command] = commandParts(text);
	return command === "!personalidade" || command === "!personality";
}

async function isGroupAdmin(host: AdminHost, message: InboundMessage): Promise<boolean> {
	const group = await host.getGroup(message.chatId);
	if (!group) return false;

	return group.participants.some((participant) => participant.admin && idsOverlap(participant.ids, message.senderIds));
}

function isBotOwner(config: PersonalityConfig, message: InboundMessage): boolean {
	return config.adminJids.some((adminJid) => message.senderIds.map(normalizeJid).includes(normalizeJid(adminJid)));
}

async function canAdminister(config: PersonalityConfig, host: AdminHost, message: InboundMessage): Promise<boolean> {
	return isBotOwner(config, message) || (await isGroupAdmin(host, message));
}

function formatTraits(traits: {
	humor: number;
	sarcasm: number;
	friendliness: number;
	seriousness: number;
	verbosity: number;
}): string {
	return `humor ${traits.humor.toFixed(2)} · sarcasmo ${traits.sarcasm.toFixed(2)} · simpatia ${traits.friendliness.toFixed(2)} · seriedade ${traits.seriousness.toFixed(2)} · verbosidade ${traits.verbosity.toFixed(2)}`;
}

export async function handlePersonalityCommand(
	store: PersonalityStore,
	config: PersonalityConfig,
	host: AdminHost,
	message: Extract<InboundMessage, { type: "text" }>,
): Promise<string | null> {
	if (!message.isGroup || !isPersonalityCommand(message.text)) return null;

	const [, action = "ajuda", ...rest] = commandParts(message.text);
	const group = store.ensureGroup(message.chatId, config, (await host.getGroup(message.chatId))?.subject);
	const admin = await canAdminister(config, host, message);
	const arg = rest.join(" ").trim();

	if (action === "ajuda" || action === "help") {
		return [
			"*Personalidade do grupo*",
			"*!personalidade status* — estado atual",
			"*!personalidade ver* — personalidade",
			"*!personalidade cultura* — o que aprendi do grupo",
			"*!personalidade memorias [busca]* — memórias",
			"*!personalidade sair* — parar de registrar suas mensagens",
			"*!personalidade voltar* — voltar a participar da coleta",
			"*!personalidade apagar-meus-dados* — apagar seus dados neste grupo",
			admin
				? "*Admin:* ligar, pausar, retomar, frequencia, observacao, apagar-memoria, resetar-evolucao, restaurar, uso, historico, backup"
				: "Peça a um admin para ligar ou ajustar a participação.",
		].join("\n");
	}

	if (action === "sair") {
		for (const memberId of message.senderIds) store.optOut(message.chatId, memberId);
		store.deleteMemberData(message.chatId, message.senderIds);
		return "Beleza. Parei de registrar suas mensagens neste grupo e apaguei o que já estava guardado sobre você aqui.";
	}

	if (action === "voltar") {
		for (const memberId of message.senderIds) store.optIn(message.chatId, memberId);
		return "Voltando a considerar suas mensagens neste grupo.";
	}

	if (action === "apagar-meus-dados") {
		store.deleteMemberData(message.chatId, message.senderIds);
		return "Apaguei as mensagens e o perfil associados a você neste grupo.";
	}

	if (action === "status") {
		const usage = store.usageSummary(message.chatId);
		return [
			`Grupo: ${group.subject ?? message.chatId}`,
			`Coleta: ${group.enabled ? "ligada" : "desligada"}`,
			`Participação: ${group.paused ? "pausada" : "ativa"}`,
			`Frequência: ${group.participationFrequency}`,
			`Observação: a cada ${group.observationBatchSize} msgs ou ${Math.round(group.observationIdleMs / 60000)} min`,
			`Retenção: ${group.retentionDays} dias`,
			`Uso de IA neste grupo: ${usage.requests} pedidos, ~$${usage.estimatedCostUsd.toFixed(4)}`,
		].join("\n");
	}

	if (action === "ver") {
		const personality = store.ensurePersonality(message.chatId);
		return [
			`*${personality.core.name}*`,
			personality.core.identity,
			`Fundamental: ${formatTraits(personality.core.traits)}`,
			`Evoluída: ${formatTraits(personality.evolving.traits)}`,
			`Humor: ${personality.evolving.preferredHumor || "ainda observando"}`,
			`Expressões: ${personality.evolving.learnedExpressions.join(", ") || "nenhuma"}`,
			`Piadas: ${personality.evolving.recurringJokes.join("; ") || "nenhuma"}`,
		].join("\n");
	}

	if (action === "cultura") {
		const culture = store.getCulture(message.chatId);
		if (!culture) return "Ainda não observei o bastante para descrever a cultura deste grupo.";
		return [
			`Atmosfera: ${culture.atmosphere ?? "?"}`,
			`Humor: ${culture.humor ?? "?"}`,
			`Gírias: ${culture.slang.join(", ") || "nenhuma"}`,
			`Tamanho típico: ${culture.typicalLength ?? "?"}`,
			`Temas: ${culture.topics.join(", ") || "nenhum"}`,
			`Interação: ${culture.interaction ?? "?"}`,
		].join("\n");
	}

	if (action === "memorias" || action === "memórias") {
		const memories = arg ? store.searchMemories(message.chatId, arg, 8) : store.listMemories(message.chatId, 8);
		if (memories.length === 0) return "Não achei memórias neste grupo.";
		return memories
			.map(
				(memory) =>
					`#${memory.id} [${memory.category}] ${memory.title}: ${memory.content} (${memory.confidence.toFixed(2)})`,
			)
			.join("\n");
	}

	if (!admin) {
		return "Só admin do grupo ou o dono do bot pode usar esse comando.";
	}

	if (action === "ligar") {
		if (config.allowedGroups.length > 0 && !config.allowedGroups.includes(normalizeJid(message.chatId))) {
			return "Este grupo não está na lista permitida para a prova de conceito.";
		}

		if (!group.enabled && store.countEnabledGroups() >= config.maxGroups) {
			return `Já existem ${config.maxGroups} grupos com personalidade ligada.`;
		}

		store.updateGroup(message.chatId, { enabled: true, paused: false, noticeSent: true });
		store.ensurePersonality(message.chatId);
		return `${PRIVACY_NOTICE}\n\nPersonalidade ligada neste grupo.`;
	}

	if (action === "pausar") {
		store.updateGroup(message.chatId, { paused: true });
		return "Participação pausada. Continuo observando o grupo.";
	}

	if (action === "retomar") {
		store.updateGroup(message.chatId, { paused: false });
		return "Participação retomada.";
	}

	if (action === "frequencia" || action === "frequência") {
		const value = Number(arg.replace(",", "."));
		if (!Number.isFinite(value) || value < 0 || value > 1) {
			return "Use *!personalidade frequencia 0.2* com um valor entre 0 e 1.";
		}
		store.updateGroup(message.chatId, { participationFrequency: value });
		return `Frequência de participação ajustada para ${value}.`;
	}

	if (action === "observacao" || action === "observação") {
		const value = Number(arg);
		if (!Number.isFinite(value) || value < 5 || value > 200) {
			return "Use *!personalidade observacao 50* com um lote entre 5 e 200.";
		}
		store.updateGroup(message.chatId, { observationBatchSize: Math.floor(value) });
		return `Observação passa a analisar lotes de ${Math.floor(value)} mensagens.`;
	}

	if (action === "apagar-memoria" || action === "apagar-memória") {
		const id = Number(arg);
		if (!Number.isInteger(id)) return "Informe o número da memória. Ex: *!personalidade apagar-memoria 3*";
		return store.deleteMemory(message.chatId, id) ? `Memória #${id} apagada.` : "Não achei essa memória neste grupo.";
	}

	if (action === "resetar-evolucao" || action === "resetar-evolução") {
		store.resetEvolvingPersonality(message.chatId);
		return "A camada evolutiva voltou ao ponto de partida. A identidade fundamental ficou igual.";
	}

	if (action === "restaurar") {
		store.restoreOriginalPersonality(message.chatId);
		return "Personalidade original restaurada neste grupo.";
	}

	if (action === "uso") {
		const usage = store.usageSummary(message.chatId);
		return `Uso neste grupo: ${usage.requests} pedidos, ${usage.promptTokens} tokens de entrada, ${usage.completionTokens} de saída, ~$${usage.estimatedCostUsd.toFixed(4)}.`;
	}

	if (action === "historico" || action === "histórico") {
		const history = store.listEvolution(message.chatId, 8);
		if (history.length === 0) return "Ainda não há histórico de evolução.";
		return history.map((item) => `${new Date(item.createdAt).toISOString()} [${item.kind}] ${item.summary}`).join("\n");
	}

	if (action === "backup") {
		const destination = backupDatabaseFile(config.dbPath);
		return destination ? `Backup salvo em ${destination}.` : "Não consegui fazer o backup agora.";
	}

	return "Não reconheci esse subcomando. Use *!personalidade ajuda*.";
}
