import PQueue from "p-queue";

import { logger } from "../_lib/logger.js";

const intakeQueue = new PQueue({ concurrency: 1 });

/** Queue an intake send so the inbound handler does not wait for the HTTP call. */
export function enqueueIntake(task: () => Promise<void>): void {
	void intakeQueue.add(task).catch((error) => {
		logger.error(error, "RockLight intake queue failed");
	});
}
