import { logger } from "../_lib/logger.js";
import type { PersonalityConfig } from "./config.js";
import type { PersonalityStore } from "./db.js";
import { reflectPersonality } from "./evolution.js";
import { consolidateGroupMemory, observeGroupBatch } from "./observer.js";
import type { ChatClient } from "./types.js";

const TICK_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

export function startPersonalityScheduler(
	store: PersonalityStore,
	config: PersonalityConfig,
	client: ChatClient | null,
): () => void {
	let running = false;

	const tick = async () => {
		if (running) return;
		running = true;

		try {
			store.applyRetention();

			if (!client) return;

			for (const group of store.listEnabledGroups()) {
				const pending = store.pendingCount(group.groupId);
				const oldest = store.oldestPendingTimestamp(group.groupId);
				const idleDue = oldest != null && Date.now() - oldest * 1000 >= group.observationIdleMs;
				const state = store.getObserverState(group.groupId);

				if (pending >= group.observationBatchSize || (pending > 0 && idleDue)) {
					try {
						const observed = await observeGroupBatch(store, client, config, group.groupId);
						if (observed > 0) {
							logger.info({ groupId: group.groupId, observed }, "Observed group message batch");
						}
					} catch (error) {
						logger.error({ err: error, groupId: group.groupId }, "Group observation failed");
					}
				}

				if (!state.lastConsolidateAt || Date.now() - state.lastConsolidateAt >= DAY_MS) {
					try {
						await consolidateGroupMemory(store, client, config, group.groupId);
					} catch (error) {
						logger.error({ err: error, groupId: group.groupId }, "Group memory consolidation failed");
					}
				}

				if (!state.lastReflectAt || Date.now() - state.lastReflectAt >= WEEK_MS) {
					try {
						await reflectPersonality(store, client, config, group.groupId);
					} catch (error) {
						logger.error({ err: error, groupId: group.groupId }, "Personality reflection failed");
					}
				}
			}
		} finally {
			running = false;
		}
	};

	const timer = setInterval(() => {
		void tick();
	}, TICK_MS);
	timer.unref();

	void tick();

	return () => {
		clearInterval(timer);
	};
}
