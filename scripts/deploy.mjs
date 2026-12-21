import { spawnSync } from "node:child_process";

import { runSentry } from "./sentry-cli.mjs";

const HOST = process.env.DEPLOY_HOST ?? "cenoura";
const REMOTE_DIR = process.env.DEPLOY_DIR ?? "~/apps/nicanor";
const APP_NAME = process.env.DEPLOY_APP ?? "nicanor";
const ORG = "personal-rcy";
const PROJECT = "nicanor";

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { stdio: "inherit", shell: false, ...options });

	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
}

const dirty = spawnSync("git", ["status", "--porcelain"], { encoding: "utf8", shell: false });
if (dirty.error) throw dirty.error;
if (dirty.status !== 0) process.exit(dirty.status ?? 1);
if (dirty.stdout.trim()) {
	console.error("Uncommitted changes detected. Commit (or stash) before deploying:");
	console.error(dirty.stdout.trimEnd());
	process.exit(1);
}

const proposed = runSentry(["release", "propose-version", "--json"]);
const release = JSON.parse(proposed.stdout).version;
if (!release) {
	console.error("Could not propose a Sentry release version.");
	process.exit(1);
}

console.log(`Creating Sentry release ${release}...`);
runSentry(["release", "create", `${ORG}/${release}`, "--project", PROJECT], { stdio: "inherit", encoding: undefined });
runSentry(["release", "set-commits", `${ORG}/${release}`, "--auto"], { stdio: "inherit", encoding: undefined });

console.log(`Pushing to origin...`);
run("git", ["push", "origin", "HEAD"]);

// Non-interactive SSH skips ~/.bashrc (interactive-only). Load asdf the same way
// an interactive login on cenoura does: go bin (asdf) + asdf shims.
const remoteScript = [
	"set -euo pipefail",
	'export GOPATH="${GOPATH:-$HOME/.local/go}"',
	'export PATH="$GOPATH/bin:${ASDF_DATA_DIR:-$HOME/.asdf}/shims:$HOME/.local/bin:$PATH"',
	`cd ${REMOTE_DIR}`,
	"git pull --ff-only",
	"node scripts/secrets.mjs check",
	"node scripts/secrets.mjs decrypt",
	"npm ci",
	`export SENTRY_RELEASE=${release}`,
	"npm run build",
	`if grep -q '^SENTRY_RELEASE=' .env; then sed -i "s/^SENTRY_RELEASE=.*/SENTRY_RELEASE=${release}/" .env; else printf '\\nSENTRY_RELEASE=%s\\n' "${release}" >> .env; fi`,
	`pm2 restart ${APP_NAME} --update-env`,
].join("\n");

console.log(`Deploying on ${HOST}:${REMOTE_DIR}...`);
run("ssh", [HOST, remoteScript]);

runSentry(["release", "finalize", `${ORG}/${release}`], { stdio: "inherit", encoding: undefined });
runSentry(["release", "deploy", `${ORG}/${release}`, "production"], { stdio: "inherit", encoding: undefined });

console.log("Deploy complete.");
