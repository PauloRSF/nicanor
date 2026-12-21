import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function cliCandidates() {
	const fromEnv = process.env.SENTRY_CLI?.trim();
	const localBin = join(homedir(), ".local", "bin", process.platform === "win32" ? "sentry.exe" : "sentry");

	return [fromEnv, localBin, "sentry"].filter(Boolean);
}

function cliVersion(command) {
	const result = spawnSync(command, ["--version"], { encoding: "utf8", shell: false });
	if (result.status !== 0) return null;
	return `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
}

export function resolveSentryCli() {
	for (const command of cliCandidates()) {
		if (command !== "sentry" && !existsSync(command)) continue;

		const version = cliVersion(command);
		if (version && /^4\./.test(version)) return command;
	}

	throw new Error(
		"Sentry CLI 4.x is required. Install it from https://cli.sentry.dev and keep it ahead of node_modules/.bin on PATH.",
	);
}

export function runSentry(args, options = {}) {
	const command = resolveSentryCli();
	const result = spawnSync(command, args, { encoding: "utf8", shell: false, ...options });

	if (result.error) throw result.error;
	if (result.status !== 0) {
		if (result.stdout) process.stdout.write(result.stdout);
		if (result.stderr) process.stderr.write(result.stderr);
		process.exit(result.status ?? 1);
	}

	return result;
}
