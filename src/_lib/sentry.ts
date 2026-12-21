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

	Sentry.captureException(error, logMessage ? { extra: { logMessage } } : undefined);
}
