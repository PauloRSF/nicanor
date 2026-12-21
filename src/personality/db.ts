import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { PersonalityConfig } from "./config.js";
import { ftsQuery } from "./text.js";
import {
	type CorePersonality,
	DEFAULT_CORE_PERSONALITY,
	defaultEvolvingPersonality,
	type EvolvingPersonality,
	type GroupCulture,
	type GroupMessage,
	type GroupSettings,
	type MemberProfile,
	type MemoryCategory,
	type StoredMemory,
} from "./types.js";

type SqlRow = Record<string, unknown>;

function asString(value: unknown, fallback = ""): string {
	return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
	return typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : fallback;
}

function asBool(value: unknown): boolean {
	return asNumber(value) === 1;
}

function parseJson<T>(value: unknown, fallback: T): T {
	if (typeof value !== "string" || !value) return fallback;
	try {
		return JSON.parse(value) as T;
	} catch {
		return fallback;
	}
}

export class PersonalityStore {
	readonly db: DatabaseSync;

	constructor(path: string) {
		if (path !== ":memory:") {
			mkdirSync(dirname(path), { recursive: true });
		}

		this.db = new DatabaseSync(path);
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.db.exec("PRAGMA foreign_keys = ON;");
		this.migrate();
	}

	close(): void {
		this.db.close();
	}

	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS groups (
				group_id TEXT PRIMARY KEY,
				subject TEXT,
				enabled INTEGER NOT NULL DEFAULT 0,
				paused INTEGER NOT NULL DEFAULT 0,
				notice_sent INTEGER NOT NULL DEFAULT 0,
				participation_frequency REAL NOT NULL,
				observation_batch_size INTEGER NOT NULL,
				observation_idle_ms INTEGER NOT NULL,
				retention_days INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS messages (
				group_id TEXT NOT NULL,
				message_id TEXT NOT NULL,
				sender_id TEXT NOT NULL,
				sender_name TEXT,
				content TEXT NOT NULL,
				kind TEXT NOT NULL,
				timestamp INTEGER NOT NULL,
				quoted_message_id TEXT,
				mentioned INTEGER NOT NULL DEFAULT 0,
				observed INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (group_id, message_id)
			);

			CREATE INDEX IF NOT EXISTS messages_group_time ON messages (group_id, timestamp);
			CREATE INDEX IF NOT EXISTS messages_group_observed ON messages (group_id, observed, timestamp);

			CREATE TABLE IF NOT EXISTS opt_outs (
				group_id TEXT NOT NULL,
				member_id TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				PRIMARY KEY (group_id, member_id)
			);

			CREATE TABLE IF NOT EXISTS memories (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				group_id TEXT NOT NULL,
				category TEXT NOT NULL,
				title TEXT NOT NULL,
				content TEXT NOT NULL,
				confidence REAL NOT NULL,
				frequency INTEGER NOT NULL DEFAULT 1,
				last_seen_at INTEGER NOT NULL,
				expires_at INTEGER,
				fingerprint TEXT NOT NULL,
				UNIQUE (group_id, fingerprint)
			);

			CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
				title,
				content,
				group_id UNINDEXED,
				memory_id UNINDEXED
			);

			CREATE TABLE IF NOT EXISTS members (
				group_id TEXT NOT NULL,
				member_id TEXT NOT NULL,
				display_name TEXT,
				style TEXT,
				interests TEXT,
				notes TEXT,
				message_count INTEGER NOT NULL DEFAULT 0,
				last_seen_at INTEGER NOT NULL,
				PRIMARY KEY (group_id, member_id)
			);

			CREATE TABLE IF NOT EXISTS culture (
				group_id TEXT PRIMARY KEY,
				atmosphere TEXT,
				humor TEXT,
				slang TEXT,
				typical_length TEXT,
				topics TEXT,
				interaction TEXT,
				updated_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS personalities (
				group_id TEXT PRIMARY KEY,
				core_json TEXT NOT NULL,
				evolving_json TEXT NOT NULL,
				updated_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS evolution_history (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				group_id TEXT NOT NULL,
				kind TEXT NOT NULL,
				summary TEXT NOT NULL,
				details_json TEXT,
				created_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS ai_usage (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				group_id TEXT,
				purpose TEXT NOT NULL,
				model TEXT NOT NULL,
				prompt_tokens INTEGER NOT NULL,
				completion_tokens INTEGER NOT NULL,
				estimated_cost_usd REAL NOT NULL,
				created_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS observer_state (
				group_id TEXT PRIMARY KEY,
				last_observe_at INTEGER,
				last_consolidate_at INTEGER,
				last_reflect_at INTEGER,
				last_reply_at INTEGER
			);
		`);
	}

	ensureGroup(groupId: string, config: PersonalityConfig, subject?: string | null): GroupSettings {
		const existing = this.getGroup(groupId);
		if (existing) {
			if (subject && subject !== existing.subject) {
				this.db.prepare("UPDATE groups SET subject = ? WHERE group_id = ?").run(subject, groupId);
				return { ...existing, subject };
			}
			return existing;
		}

		const createdAt = Date.now();
		this.db
			.prepare(
				`INSERT INTO groups (
					group_id, subject, enabled, paused, notice_sent, participation_frequency,
					observation_batch_size, observation_idle_ms, retention_days, created_at
				) VALUES (?, ?, 0, 0, 0, ?, ?, ?, ?, ?)`,
			)
			.run(
				groupId,
				subject ?? null,
				config.defaultParticipationFrequency,
				config.observationBatchSize,
				config.observationIdleMs,
				config.retentionDays,
				createdAt,
			);

		this.ensurePersonality(groupId);
		this.db.prepare("INSERT OR IGNORE INTO observer_state (group_id) VALUES (?)").run(groupId);
		this.touchObserverState(groupId, { lastConsolidateAt: createdAt, lastReflectAt: createdAt });

		return this.getGroup(groupId) as GroupSettings;
	}

	getGroup(groupId: string): GroupSettings | null {
		const row = this.db.prepare("SELECT * FROM groups WHERE group_id = ?").get(groupId) as SqlRow | undefined;
		return row ? this.mapGroup(row) : null;
	}

	listEnabledGroups(): GroupSettings[] {
		const rows = this.db.prepare("SELECT * FROM groups WHERE enabled = 1").all() as SqlRow[];
		return rows.map((row) => this.mapGroup(row));
	}

	countEnabledGroups(): number {
		const row = this.db.prepare("SELECT COUNT(*) AS count FROM groups WHERE enabled = 1").get() as SqlRow;
		return asNumber(row.count);
	}

	updateGroup(groupId: string, patch: Partial<Omit<GroupSettings, "groupId" | "createdAt">>): GroupSettings {
		const current = this.getGroup(groupId);
		if (!current) throw new Error(`Unknown group ${groupId}`);

		const next: GroupSettings = { ...current, ...patch, groupId, createdAt: current.createdAt };
		this.db
			.prepare(
				`UPDATE groups SET
					subject = ?, enabled = ?, paused = ?, notice_sent = ?, participation_frequency = ?,
					observation_batch_size = ?, observation_idle_ms = ?, retention_days = ?
				WHERE group_id = ?`,
			)
			.run(
				next.subject,
				next.enabled ? 1 : 0,
				next.paused ? 1 : 0,
				next.noticeSent ? 1 : 0,
				next.participationFrequency,
				next.observationBatchSize,
				next.observationIdleMs,
				next.retentionDays,
				groupId,
			);

		return next;
	}

	insertMessage(message: GroupMessage): boolean {
		const result = this.db
			.prepare(
				`INSERT OR IGNORE INTO messages (
					group_id, message_id, sender_id, sender_name, content, kind, timestamp, quoted_message_id, mentioned, observed
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
			)
			.run(
				message.groupId,
				message.messageId,
				message.senderId,
				message.senderName,
				message.content,
				message.kind,
				message.timestamp,
				message.quotedMessageId,
				message.mentioned ? 1 : 0,
			);

		return result.changes > 0;
	}

	recentMessages(groupId: string, limit: number): GroupMessage[] {
		const rows = this.db
			.prepare(`SELECT * FROM messages WHERE group_id = ? ORDER BY timestamp DESC, message_id DESC LIMIT ?`)
			.all(groupId, limit) as SqlRow[];

		return rows.map((row) => this.mapMessage(row)).reverse();
	}

	pendingMessages(groupId: string, limit: number): GroupMessage[] {
		const rows = this.db
			.prepare(`SELECT * FROM messages WHERE group_id = ? AND observed = 0 ORDER BY timestamp ASC LIMIT ?`)
			.all(groupId, limit) as SqlRow[];

		return rows.map((row) => this.mapMessage(row));
	}

	pendingCount(groupId: string): number {
		const row = this.db
			.prepare("SELECT COUNT(*) AS count FROM messages WHERE group_id = ? AND observed = 0")
			.get(groupId) as SqlRow;
		return asNumber(row.count);
	}

	oldestPendingTimestamp(groupId: string): number | null {
		const row = this.db
			.prepare("SELECT MIN(timestamp) AS ts FROM messages WHERE group_id = ? AND observed = 0")
			.get(groupId) as SqlRow;
		return row.ts == null ? null : asNumber(row.ts);
	}

	markObserved(groupId: string, messageIds: string[]): void {
		const stmt = this.db.prepare("UPDATE messages SET observed = 1 WHERE group_id = ? AND message_id = ?");
		for (const messageId of messageIds) {
			stmt.run(groupId, messageId);
		}
	}

	isOptedOut(groupId: string, memberIds: string[]): boolean {
		const stmt = this.db.prepare("SELECT 1 AS ok FROM opt_outs WHERE group_id = ? AND member_id = ?");
		return memberIds.some((memberId) => Boolean(stmt.get(groupId, memberId)));
	}

	optOut(groupId: string, memberId: string): void {
		this.db
			.prepare("INSERT OR IGNORE INTO opt_outs (group_id, member_id, created_at) VALUES (?, ?, ?)")
			.run(groupId, memberId, Date.now());
	}

	optIn(groupId: string, memberId: string): void {
		this.db.prepare("DELETE FROM opt_outs WHERE group_id = ? AND member_id = ?").run(groupId, memberId);
	}

	deleteMemberData(groupId: string, memberIds: string[]): void {
		const deleteMessages = this.db.prepare("DELETE FROM messages WHERE group_id = ? AND sender_id = ?");
		const deleteMember = this.db.prepare("DELETE FROM members WHERE group_id = ? AND member_id = ?");

		for (const memberId of memberIds) {
			deleteMessages.run(groupId, memberId);
			deleteMember.run(groupId, memberId);
		}
	}

	touchMember(groupId: string, memberId: string, displayName: string | null, timestamp: number): void {
		this.db
			.prepare(
				`INSERT INTO members (group_id, member_id, display_name, interests, message_count, last_seen_at)
				VALUES (?, ?, ?, '[]', 1, ?)
				ON CONFLICT(group_id, member_id) DO UPDATE SET
					display_name = COALESCE(excluded.display_name, members.display_name),
					message_count = members.message_count + 1,
					last_seen_at = excluded.last_seen_at`,
			)
			.run(groupId, memberId, displayName, timestamp);
	}

	upsertMemberObservation(
		groupId: string,
		memberId: string,
		patch: { displayName?: string | null; style?: string | null; interests?: string[]; notes?: string | null },
	): void {
		const current = this.getMember(groupId, memberId);
		this.db
			.prepare(
				`INSERT INTO members (group_id, member_id, display_name, style, interests, notes, message_count, last_seen_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(group_id, member_id) DO UPDATE SET
					display_name = COALESCE(excluded.display_name, members.display_name),
					style = COALESCE(excluded.style, members.style),
					interests = excluded.interests,
					notes = COALESCE(excluded.notes, members.notes)`,
			)
			.run(
				groupId,
				memberId,
				patch.displayName ?? current?.displayName ?? null,
				patch.style ?? current?.style ?? null,
				JSON.stringify(patch.interests ?? current?.interests ?? []),
				patch.notes ?? current?.notes ?? null,
				current?.messageCount ?? 0,
				current?.lastSeenAt ?? Date.now(),
			);
	}

	getMember(groupId: string, memberId: string): MemberProfile | null {
		const row = this.db.prepare("SELECT * FROM members WHERE group_id = ? AND member_id = ?").get(groupId, memberId) as
			| SqlRow
			| undefined;
		return row ? this.mapMember(row) : null;
	}

	listMembers(groupId: string): MemberProfile[] {
		const rows = this.db
			.prepare("SELECT * FROM members WHERE group_id = ? ORDER BY last_seen_at DESC")
			.all(groupId) as SqlRow[];
		return rows.map((row) => this.mapMember(row));
	}

	upsertMemory(input: {
		groupId: string;
		category: MemoryCategory;
		title: string;
		content: string;
		confidence: number;
		fingerprint: string;
		expiresAt?: number | null;
	}): StoredMemory {
		const now = Date.now();
		const existing = this.db
			.prepare("SELECT * FROM memories WHERE group_id = ? AND fingerprint = ?")
			.get(input.groupId, input.fingerprint) as SqlRow | undefined;

		if (existing) {
			const frequency = asNumber(existing.frequency) + 1;
			const confidence = Math.min(0.95, Math.max(asNumber(existing.confidence), input.confidence) + 0.05);
			this.db
				.prepare(
					`UPDATE memories SET frequency = ?, confidence = ?, last_seen_at = ?, content = ?, title = ?, expires_at = ?
					WHERE id = ? AND group_id = ?`,
				)
				.run(
					frequency,
					confidence,
					now,
					input.content,
					input.title,
					input.expiresAt ?? (existing.expires_at == null ? null : asNumber(existing.expires_at)),
					asNumber(existing.id),
					input.groupId,
				);
			this.db
				.prepare("DELETE FROM memories_fts WHERE memory_id = ? AND group_id = ?")
				.run(String(existing.id), input.groupId);
			this.db
				.prepare("INSERT INTO memories_fts (title, content, group_id, memory_id) VALUES (?, ?, ?, ?)")
				.run(input.title, input.content, input.groupId, String(existing.id));
			return this.getMemory(input.groupId, asNumber(existing.id)) as StoredMemory;
		}

		const result = this.db
			.prepare(
				`INSERT INTO memories (group_id, category, title, content, confidence, frequency, last_seen_at, expires_at, fingerprint)
				VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
			)
			.run(
				input.groupId,
				input.category,
				input.title,
				input.content,
				input.confidence,
				now,
				input.expiresAt ?? null,
				input.fingerprint,
			);

		const id = Number(result.lastInsertRowid);
		this.db
			.prepare("INSERT INTO memories_fts (title, content, group_id, memory_id) VALUES (?, ?, ?, ?)")
			.run(input.title, input.content, input.groupId, String(id));

		return this.getMemory(input.groupId, id) as StoredMemory;
	}

	getMemory(groupId: string, id: number): StoredMemory | null {
		const row = this.db.prepare("SELECT * FROM memories WHERE group_id = ? AND id = ?").get(groupId, id) as
			| SqlRow
			| undefined;
		return row ? this.mapMemory(row) : null;
	}

	listMemories(groupId: string, limit = 30): StoredMemory[] {
		const rows = this.db
			.prepare("SELECT * FROM memories WHERE group_id = ? ORDER BY last_seen_at DESC LIMIT ?")
			.all(groupId, limit) as SqlRow[];
		return rows.map((row) => this.mapMemory(row));
	}

	searchMemories(groupId: string, query: string, limit = 8): StoredMemory[] {
		const match = ftsQuery(query);
		if (!match) {
			return this.listMemories(groupId, limit).filter((memory) => memory.confidence >= 0.45);
		}

		const rows = this.db
			.prepare(
				`SELECT m.* FROM memories_fts f
				JOIN memories m ON m.id = CAST(f.memory_id AS INTEGER)
				WHERE f.group_id = ? AND m.group_id = ? AND memories_fts MATCH ?
				ORDER BY m.confidence DESC, m.frequency DESC
				LIMIT ?`,
			)
			.all(groupId, groupId, match, limit) as SqlRow[];

		return rows.map((row) => this.mapMemory(row));
	}

	deleteMemory(groupId: string, id: number): boolean {
		const existing = this.getMemory(groupId, id);
		if (!existing) return false;

		this.db.prepare("DELETE FROM memories WHERE group_id = ? AND id = ?").run(groupId, id);
		this.db.prepare("DELETE FROM memories_fts WHERE group_id = ? AND memory_id = ?").run(groupId, String(id));
		return true;
	}

	expireMemories(now = Date.now()): void {
		const rows = this.db
			.prepare(
				`SELECT id, group_id FROM memories
				WHERE (expires_at IS NOT NULL AND expires_at <= ?)
				OR (confidence < 0.35 AND frequency <= 1 AND last_seen_at <= ?)`,
			)
			.all(now, now - 60 * 24 * 60 * 60 * 1000) as SqlRow[];

		for (const row of rows) {
			this.deleteMemory(asString(row.group_id), asNumber(row.id));
		}
	}

	upsertCulture(culture: GroupCulture): void {
		this.db
			.prepare(
				`INSERT INTO culture (group_id, atmosphere, humor, slang, typical_length, topics, interaction, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(group_id) DO UPDATE SET
					atmosphere = excluded.atmosphere,
					humor = excluded.humor,
					slang = excluded.slang,
					typical_length = excluded.typical_length,
					topics = excluded.topics,
					interaction = excluded.interaction,
					updated_at = excluded.updated_at`,
			)
			.run(
				culture.groupId,
				culture.atmosphere,
				culture.humor,
				JSON.stringify(culture.slang),
				culture.typicalLength,
				JSON.stringify(culture.topics),
				culture.interaction,
				culture.updatedAt,
			);
	}

	getCulture(groupId: string): GroupCulture | null {
		const row = this.db.prepare("SELECT * FROM culture WHERE group_id = ?").get(groupId) as SqlRow | undefined;
		if (!row) return null;

		return {
			groupId,
			atmosphere: asString(row.atmosphere) || null,
			humor: asString(row.humor) || null,
			slang: parseJson<string[]>(row.slang, []),
			typicalLength: asString(row.typical_length) || null,
			topics: parseJson<string[]>(row.topics, []),
			interaction: asString(row.interaction) || null,
			updatedAt: asNumber(row.updated_at),
		};
	}

	ensurePersonality(groupId: string): { core: CorePersonality; evolving: EvolvingPersonality } {
		const existing = this.getPersonality(groupId);
		if (existing) return existing;

		const core = DEFAULT_CORE_PERSONALITY;
		const evolving = defaultEvolvingPersonality(core);
		this.db
			.prepare("INSERT INTO personalities (group_id, core_json, evolving_json, updated_at) VALUES (?, ?, ?, ?)")
			.run(groupId, JSON.stringify(core), JSON.stringify(evolving), Date.now());

		return { core, evolving };
	}

	getPersonality(groupId: string): { core: CorePersonality; evolving: EvolvingPersonality } | null {
		const row = this.db.prepare("SELECT * FROM personalities WHERE group_id = ?").get(groupId) as SqlRow | undefined;
		if (!row) return null;

		return {
			core: parseJson(row.core_json, DEFAULT_CORE_PERSONALITY),
			evolving: parseJson(row.evolving_json, defaultEvolvingPersonality()),
		};
	}

	saveEvolvingPersonality(groupId: string, evolving: EvolvingPersonality): void {
		this.ensurePersonality(groupId);
		this.db
			.prepare("UPDATE personalities SET evolving_json = ?, updated_at = ? WHERE group_id = ?")
			.run(JSON.stringify(evolving), Date.now(), groupId);
	}

	saveCorePersonality(groupId: string, core: CorePersonality): void {
		this.ensurePersonality(groupId);
		this.db
			.prepare("UPDATE personalities SET core_json = ?, updated_at = ? WHERE group_id = ?")
			.run(JSON.stringify(core), Date.now(), groupId);
	}

	resetEvolvingPersonality(groupId: string): EvolvingPersonality {
		const { core } = this.ensurePersonality(groupId);
		const evolving = defaultEvolvingPersonality(core);
		this.saveEvolvingPersonality(groupId, evolving);
		this.addEvolution(groupId, "reset", "Personalidade evolutiva restaurada ao ponto de partida.", { evolving });
		return evolving;
	}

	restoreOriginalPersonality(groupId: string): { core: CorePersonality; evolving: EvolvingPersonality } {
		const core = DEFAULT_CORE_PERSONALITY;
		const evolving = defaultEvolvingPersonality(core);
		this.saveCorePersonality(groupId, core);
		this.saveEvolvingPersonality(groupId, evolving);
		this.addEvolution(groupId, "restore", "Personalidade original restaurada.", { core, evolving });
		return { core, evolving };
	}

	addEvolution(groupId: string, kind: string, summary: string, details?: unknown): void {
		this.db
			.prepare(
				"INSERT INTO evolution_history (group_id, kind, summary, details_json, created_at) VALUES (?, ?, ?, ?, ?)",
			)
			.run(groupId, kind, summary, details ? JSON.stringify(details) : null, Date.now());
	}

	listEvolution(groupId: string, limit = 10): Array<{ kind: string; summary: string; createdAt: number }> {
		const rows = this.db
			.prepare("SELECT kind, summary, created_at FROM evolution_history WHERE group_id = ? ORDER BY id DESC LIMIT ?")
			.all(groupId, limit) as SqlRow[];

		return rows.map((row) => ({
			kind: asString(row.kind),
			summary: asString(row.summary),
			createdAt: asNumber(row.created_at),
		}));
	}

	recordUsage(input: {
		groupId: string | null;
		purpose: string;
		model: string;
		promptTokens: number;
		completionTokens: number;
		estimatedCostUsd: number;
	}): void {
		this.db
			.prepare(
				`INSERT INTO ai_usage (group_id, purpose, model, prompt_tokens, completion_tokens, estimated_cost_usd, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				input.groupId,
				input.purpose,
				input.model,
				input.promptTokens,
				input.completionTokens,
				input.estimatedCostUsd,
				Date.now(),
			);
	}

	usageSummary(groupId?: string): {
		requests: number;
		promptTokens: number;
		completionTokens: number;
		estimatedCostUsd: number;
	} {
		const row = (
			groupId
				? this.db
						.prepare(
							`SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
							COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
							COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
							FROM ai_usage WHERE group_id = ?`,
						)
						.get(groupId)
				: this.db
						.prepare(
							`SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
							COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
							COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
							FROM ai_usage`,
						)
						.get()
		) as SqlRow;

		return {
			requests: asNumber(row.requests),
			promptTokens: asNumber(row.prompt_tokens),
			completionTokens: asNumber(row.completion_tokens),
			estimatedCostUsd: asNumber(row.estimated_cost_usd),
		};
	}

	getObserverState(groupId: string): {
		lastObserveAt: number | null;
		lastConsolidateAt: number | null;
		lastReflectAt: number | null;
		lastReplyAt: number | null;
	} {
		this.db.prepare("INSERT OR IGNORE INTO observer_state (group_id) VALUES (?)").run(groupId);
		const row = this.db.prepare("SELECT * FROM observer_state WHERE group_id = ?").get(groupId) as SqlRow;
		return {
			lastObserveAt: row.last_observe_at == null ? null : asNumber(row.last_observe_at),
			lastConsolidateAt: row.last_consolidate_at == null ? null : asNumber(row.last_consolidate_at),
			lastReflectAt: row.last_reflect_at == null ? null : asNumber(row.last_reflect_at),
			lastReplyAt: row.last_reply_at == null ? null : asNumber(row.last_reply_at),
		};
	}

	touchObserverState(
		groupId: string,
		patch: Partial<{ lastObserveAt: number; lastConsolidateAt: number; lastReflectAt: number; lastReplyAt: number }>,
	): void {
		const current = this.getObserverState(groupId);
		this.db
			.prepare(
				`UPDATE observer_state SET last_observe_at = ?, last_consolidate_at = ?, last_reflect_at = ?, last_reply_at = ?
				WHERE group_id = ?`,
			)
			.run(
				patch.lastObserveAt ?? current.lastObserveAt,
				patch.lastConsolidateAt ?? current.lastConsolidateAt,
				patch.lastReflectAt ?? current.lastReflectAt,
				patch.lastReplyAt ?? current.lastReplyAt,
				groupId,
			);
	}

	applyRetention(now = Date.now()): void {
		const groups = this.db.prepare("SELECT group_id, retention_days FROM groups").all() as SqlRow[];
		const deleteStmt = this.db.prepare("DELETE FROM messages WHERE group_id = ? AND timestamp < ?");

		for (const group of groups) {
			const cutoff = Math.floor(now / 1000) - asNumber(group.retention_days) * 24 * 60 * 60;
			deleteStmt.run(asString(group.group_id), cutoff);
		}

		this.expireMemories(now);
	}

	private mapGroup(row: SqlRow): GroupSettings {
		return {
			groupId: asString(row.group_id),
			subject: asString(row.subject) || null,
			enabled: asBool(row.enabled),
			paused: asBool(row.paused),
			noticeSent: asBool(row.notice_sent),
			participationFrequency: asNumber(row.participation_frequency),
			observationBatchSize: asNumber(row.observation_batch_size),
			observationIdleMs: asNumber(row.observation_idle_ms),
			retentionDays: asNumber(row.retention_days),
			createdAt: asNumber(row.created_at),
		};
	}

	private mapMessage(row: SqlRow): GroupMessage {
		return {
			groupId: asString(row.group_id),
			messageId: asString(row.message_id),
			senderId: asString(row.sender_id),
			senderName: asString(row.sender_name) || null,
			content: asString(row.content),
			kind: asString(row.kind),
			timestamp: asNumber(row.timestamp),
			quotedMessageId: asString(row.quoted_message_id) || null,
			mentioned: asBool(row.mentioned),
		};
	}

	private mapMember(row: SqlRow): MemberProfile {
		return {
			groupId: asString(row.group_id),
			memberId: asString(row.member_id),
			displayName: asString(row.display_name) || null,
			style: asString(row.style) || null,
			interests: parseJson<string[]>(row.interests, []),
			notes: asString(row.notes) || null,
			messageCount: asNumber(row.message_count),
			lastSeenAt: asNumber(row.last_seen_at),
		};
	}

	private mapMemory(row: SqlRow): StoredMemory {
		return {
			id: asNumber(row.id),
			groupId: asString(row.group_id),
			category: asString(row.category) as MemoryCategory,
			title: asString(row.title),
			content: asString(row.content),
			confidence: asNumber(row.confidence),
			frequency: asNumber(row.frequency),
			lastSeenAt: asNumber(row.last_seen_at),
			expiresAt: row.expires_at == null ? null : asNumber(row.expires_at),
		};
	}
}
