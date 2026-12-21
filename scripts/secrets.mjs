import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SECRETS_FILE = join(ROOT, "secrets.env");
const ENV_FILE = join(ROOT, ".env");
const command = process.argv[2] ?? "decrypt";

function fail(message) {
	console.error(message);
	process.exit(1);
}

function runSops(args, options = {}) {
	const result = spawnSync("sops", args, {
		cwd: ROOT,
		encoding: "utf8",
		shell: false,
		...options,
	});

	if (result.error?.code === "ENOENT") {
		fail("sops is not installed or not on PATH. Install SOPS 3.12+ and age 1.3+.");
	}
	if (result.error) throw result.error;
	if (result.status !== 0) {
		if (result.stderr) process.stderr.write(result.stderr);
		process.exit(result.status ?? 1);
	}

	return result;
}

function encryptedSecretsText() {
	if (!existsSync(SECRETS_FILE)) {
		fail("Missing secrets.env. Encrypt secrets with SOPS before continuing.");
	}

	return readFileSync(SECRETS_FILE, "utf8");
}

function assertEncrypted() {
	const text = encryptedSecretsText();
	const lines = text.split(/\r?\n/);
	const plaintextAssignments = [];

	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		const separator = trimmed.indexOf("=");
		if (separator === -1) continue;

		const key = trimmed.slice(0, separator);
		const value = trimmed.slice(separator + 1);
		if (key.startsWith("sops_")) continue;
		if (!value.startsWith("ENC[")) plaintextAssignments.push(key);
	}

	if (!text.includes("ENC[AES256_GCM")) {
		fail("secrets.env is not SOPS-encrypted.");
	}
	if (plaintextAssignments.length > 0) {
		fail(`secrets.env has unencrypted values: ${plaintextAssignments.join(", ")}`);
	}
}

function decrypt() {
	assertEncrypted();

	const result = runSops(["--decrypt", "--input-type", "dotenv", "--output-type", "dotenv", SECRETS_FILE]);
	writeFileSync(ENV_FILE, result.stdout, { encoding: "utf8", mode: 0o600 });
	try {
		chmodSync(ENV_FILE, 0o600);
	} catch {
		// Windows cannot always apply POSIX modes.
	}

	console.log("Wrote .env from secrets.env");
}

function edit() {
	assertEncrypted();
	runSops([SECRETS_FILE], { stdio: "inherit", encoding: undefined });
	decrypt();
}

if (command === "check") {
	assertEncrypted();
	console.log("secrets.env is encrypted");
} else if (command === "decrypt") {
	decrypt();
} else if (command === "edit") {
	edit();
} else {
	fail("Usage: node scripts/secrets.mjs <decrypt|edit|check>");
}
