import { existsSync } from "node:fs";

import * as Sentry from "@sentry/node";

if (existsSync(".env")) {
	process.loadEnvFile(".env");
}

const dsn = process.env.SENTRY_DSN?.trim();
const environment = process.env.SENTRY_ENVIRONMENT?.trim() || process.env.NODE_ENV || "production";

function tracesSampleRate(): number {
	const fromEnv = process.env.SENTRY_TRACES_SAMPLE_RATE?.trim();
	if (fromEnv) {
		const parsed = Number(fromEnv);
		if (!Number.isNaN(parsed)) return parsed;
	}

	return environment === "production" ? 0.1 : 1.0;
}

if (dsn && !Sentry.isInitialized()) {
	Sentry.init({
		dsn,
		environment,
		release: process.env.SENTRY_RELEASE?.trim() || undefined,
		tracesSampleRate: tracesSampleRate(),
		integrations: [
			Sentry.pinoIntegration({
				log: { levels: ["info", "warn", "error", "fatal"] },
			}),
		],
		dataCollection: {
			userInfo: false,
			cookies: false,
			httpBodies: [],
			stackFrameVariables: false,
		},
	});
}

export async function closeSentry(): Promise<void> {
	if (!Sentry.isInitialized()) return;

	await Sentry.close(2000);
}
