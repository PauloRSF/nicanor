import * as Sentry from "@sentry/node";

function wrapUnknownError(error: unknown, fallbackMessage: string): Error {
	if (error instanceof Error) return error;

	if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
		return new Error(error.message, { cause: error });
	}

	return new Error(fallbackMessage, { cause: error });
}

function logMessageFromArgs(args: unknown[]): string | undefined {
	if (typeof args[0] === "string") return args[0];
	if (typeof args[1] === "string") return args[1];
	return undefined;
}

function extrasFromLogArgs(args: unknown[]): Record<string, unknown> | undefined {
	const [first] = args;
	if (!first || typeof first !== "object" || first instanceof Error) return undefined;

	const extras: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(first as Record<string, unknown>)) {
		if (key === "err" || key === "error") continue;
		if (Buffer.isBuffer(value)) continue;
		extras[key] = value;
	}

	return Object.keys(extras).length > 0 ? extras : undefined;
}

function errorFromLogArgs(args: unknown[]): Error {
	const [first] = args;
	const fallbackMessage = logMessageFromArgs(args) ?? "Logged error";

	if (first instanceof Error) return first;

	if (first && typeof first === "object") {
		const record = first as Record<string, unknown>;
		const nested = record.err ?? record.error;
		if (nested !== undefined) return wrapUnknownError(nested, fallbackMessage);
		return wrapUnknownError(first, fallbackMessage);
	}

	return wrapUnknownError(first, fallbackMessage);
}

export function reportLoggedError(args: unknown[]): void {
	if (!Sentry.isInitialized()) return;

	const error = errorFromLogArgs(args);
	const logMessage = logMessageFromArgs(args);
	const extras = extrasFromLogArgs(args);

	Sentry.captureException(error, {
		extra: {
			...(logMessage ? { logMessage } : {}),
			...extras,
		},
	});
}
