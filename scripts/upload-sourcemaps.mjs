import { runSentry } from "./sentry-cli.mjs";

const ORG_PROJECT = "personal-rcy/nicanor";
const release = process.env.SENTRY_RELEASE?.trim();

runSentry(["sourcemap", "inject", "dist"], { stdio: "inherit", encoding: undefined });

const uploadArgs = ["sourcemap", "upload", ORG_PROJECT, "dist"];
if (release) uploadArgs.push("--release", release);

runSentry(uploadArgs, { stdio: "inherit", encoding: undefined });
