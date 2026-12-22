/** Reply only when the bot is @-tagged or the message quotes one the bot sent. */
export function isAddressed(input: { mentioned: boolean; quotedFromBot: boolean }): boolean {
	return input.mentioned || input.quotedFromBot;
}
