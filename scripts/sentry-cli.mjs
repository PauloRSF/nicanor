import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL_CLI = join(ROOT, "node_modules", "sentry", "dist", "bin.cjs");

if (existsSync(join(ROOT, ".env"))) {
	process.loadEnvFile(join(ROOT, ".env"));
}

function cliCandidates() {
	const fromEnv = process.env.SENTRY_CLI?.trim();
	const localBin = join(homedir(), ".local", "bin", process.platform === "win32" ? "sentry.exe" : "sentry");

	return [fromEnv, LOCAL_CLI, localBin, "sentry"].filter(Boolean);
}

function cliCommand(command) {
	if (command === LOCAL_CLI) {
		return { command: process.execPath, prefix: [LOCAL_CLI] };
	}

	return { command, prefix: [] };
}

function cliVersion(command) {
	const resolved = cliCommand(command);
	const result = spawnSync(resolved.command, [...resolved.prefix, "--version"], { encoding: "utf8", shell: false });
	if (result.status !== 0) return null;
	return `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
}

export function resolveSentryCli() {
	for (const command of cliCandidates()) {
		if (command !== "sentry" && !existsSync(command)) continue;

		const version = cliVersion(command);
		if (version && /^4\./.test(version)) return command;
	}

	throw new Error("Sentry CLI 4.x is required. Install project dependencies so node_modules/sentry is available.");
}

export function runSentry(args, options = {}) {
	const resolved = cliCommand(resolveSentryCli());
	const result = spawnSync(resolved.command, [...resolved.prefix, ...args], {
		encoding: "utf8",
		shell: false,
		...options,
	});

	if (result.error) throw result.error;
	if (result.status !== 0) {
		if (result.stdout) process.stdout.write(result.stdout);
		if (result.stderr) process.stderr.write(result.stderr);
		process.exit(result.status ?? 1);
	}

	return result;
}
