import pino from "pino";

import { reportLoggedError } from "./sentry.js";

const ERROR_LEVEL = 50;

export const logger = pino({
	level: "info",
	hooks: {
		logMethod(args, method, level) {
			method.apply(this, args);

			if (level < ERROR_LEVEL) return;

			try {
				reportLoggedError(args);
			} catch {
				// Keep logging even if Sentry capture fails.
			}
		},
	},
});

export type Logger = pino.Logger;
