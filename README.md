# Nicanor 🤖

Nicanor is a WhatsApp bot for creating, tagging and searching stickers.

## Motivation

I love using stickers in my WhatsApp conversations. Yes, fight me.

However, since i have tons of them and whatsapp doesn't have a proper sticker search, i usually spend ~1 minute looking for a specific sticker i want to send. Sometimes i can't even find the one i want and have to use another one in its place.

## How does Nicanor solve this?

It provides a way of searching for stickers in an efficient way: you can send it a sticker, an image or a GIF, specify tags and later, when you want to use it, search for those tags.

### Demo

_TBA_

## Tech Stack

[ffmpeg-static](https://github.com/eugeneware/ffmpeg-static): bundled ffmpeg for turning GIF-playback videos and GIF files into animated WebP stickers

[Baileys](https://github.com/WhiskeySockets/Baileys): used to connect to WhatsApp and receive/send messages

[Supabase](https://supabase.com): used to store the sticker images and metadata

## Group personalities (proof of concept)

This stays off unless `NICANOR_GROUP_PERSONALITY=1`.

When enabled, Nicanor can keep a separate evolving personality for each opted-in WhatsApp group. It records group messages locally in SQLite, observes them in batches, and only replies when participation rules say it should. Sticker commands and DM behavior stay the same.

Turn a group on with `!personalidade ligar` (group admin or a JID listed in `NICANOR_ADMIN_JIDS`). Members can opt out with `!personalidade sair`. Live replies and background learning need `NICANOR_AI_API_KEY`.
