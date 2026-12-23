import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { optionalRocklightText, rocklightText } from "./mentions.js";

describe("rocklight mention rewrite", () => {
	const message = { mentionNameByUser: { "726491739492": "John" } };

	it("rewrites intake and reply text, including quoted text", () => {
		assert.equal(rocklightText(message, "Hey @726491739492"), "Hey John");
		assert.equal(rocklightText(message, "quoted @726491739492"), "quoted John");
		assert.equal(optionalRocklightText(message, "caption @726491739492"), "caption John");
	});

	it("leaves unknown mention tokens unchanged", () => {
		assert.equal(rocklightText(message, "Hey @111222333444"), "Hey @111222333444");
	});
});
