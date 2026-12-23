import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isOnlyOptionalBotTag } from "../../messages/policy.js";
import { MentionNameIndex, mentionedJidsIncludeBot, preferredContactName, rewriteMentions } from "./mentions.js";

describe("rewriteMentions", () => {
	it("replaces a known participant mention with their name", () => {
		const names = new MentionNameIndex();
		names.remember({
			id: "726491739492@lid",
			lid: "726491739492@lid",
			phoneNumber: "5511999999999@s.whatsapp.net",
			name: "John",
			notify: "Johnny",
		});

		assert.equal(rewriteMentions("Hey @726491739492", names.snapshot()), "Hey John");
		assert.equal(rewriteMentions("Hey @5511999999999", names.snapshot()), "Hey John");
	});

	it("uses a push name when no display name is known", () => {
		const names = new MentionNameIndex();
		names.remember({
			id: "726491739492@lid",
			notify: "John",
		});

		assert.equal(preferredContactName({ notify: "John" })?.name, "John");
		assert.equal(rewriteMentions("Hey @726491739492", names.snapshot()), "Hey John");
	});

	it("leaves an unknown number as the raw @ token", () => {
		const names = new MentionNameIndex();
		names.remember({ id: "726491739492@lid", name: "John" });

		assert.equal(rewriteMentions("Hey @111222333444", names.snapshot()), "Hey @111222333444");
		assert.equal(
			rewriteMentions("Hey @726491739492 and @111222333444", names.snapshot()),
			"Hey John and @111222333444",
		);
	});
});

describe("bot mention detection", () => {
	const botJids = ["5511888888888:12@s.whatsapp.net", "123456789012345@lid"];

	it("still detects a bot tag from mentioned JIDs", () => {
		assert.equal(mentionedJidsIncludeBot(["123456789012345@lid"], botJids), true);
		assert.equal(mentionedJidsIncludeBot(["5511888888888@s.whatsapp.net"], botJids), true);
		assert.equal(mentionedJidsIncludeBot(["726491739492@lid"], botJids), false);
	});

	it("keeps sticker routing able to strip only an optional bot tag", () => {
		const botMentionTags = ["@5511888888888", "@123456789012345"];

		assert.equal(isOnlyOptionalBotTag("@123456789012345", botMentionTags), true);
		assert.equal(isOnlyOptionalBotTag("  @5511888888888  ", botMentionTags), true);
		assert.equal(isOnlyOptionalBotTag("@123456789012345 look at this", botMentionTags), false);
		assert.equal(mentionedJidsIncludeBot(["123456789012345@lid"], botJids), true);
	});
});
