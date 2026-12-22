# 7tv-discord-sync

A Discord bot that keeps your server's emojis in sync with emotes from [7TV](https://7tv.app).

Point it at a 7TV user and their active emote set shows up as Discord emojis. When they add, remove or switch sets, the bot follows. You can also import single emotes by link or search, and fill leftover slots with trending emotes. Emojis you uploaded yourself are never touched.

Sync is one-way, from 7TV to Discord. The terms used here (Source Set, Requested Emote, Reserved Slot and so on) are defined in the [glossary](GLOSSARY.md).

> [!NOTE]
> This is an independent project. It is not affiliated with, endorsed by, or sponsored by Discord Inc. or 7TV. "Discord" and "7TV" are used only to describe what the bot works with; all trademarks belong to their respective owners.

## Contents

- [Features](#features)
- [Quick start](#quick-start)
- [Using the bot](#using-the-bot)
- [Install from source](#install-from-source)
- [Development](#development)
- [Contributing](#contributing)
- [License](#license)

## Features

- **Mirror a 7TV emote set.** Link a 7TV user and the bot mirrors their active set, following them when they switch sets.
- **Add single emotes.** Paste a 7TV link or search the public catalog, preview the emote privately, then add it under its own or a custom name.
- **Trending fill.** Optionally use free slots for trending emotes by day, week, month or all time.
- **Respects your own emojis.** Emojis you uploaded are Reserved Slots: the bot never renames, deletes or displaces them.
- **Fits Discord's limits.** Animated emotes are converted and shrunk to Discord's 256 KB limit, and slots are shared by a fixed priority when they run out.
- **Clear feedback.** Results arrive as colour-coded cards in your private reply or a log channel, and `/status` shows slot usage and problems at any time.

## Quick start

The recommended install is Docker Compose with a published image. You don't need Bun or a clone.

Start at the [container package page](https://github.com/users/RobDeFlop/packages/container/package/7tv-discord-sync). Its description explains how to copy the [operator install guide](install/README.md), Compose files and example environment from the release image without logging in. You can use bundled PostgreSQL (default) or your existing database.

Once the bot is running and invited, set it up in Discord:

1. `/config log-channel #bot-log`: where messages from automatic syncs are posted.
2. `/source link https://7tv.app/users/<id>`: mirror that user's active emote set.
3. `/config trending on`: optionally fill the remaining free slots with trending emotes.
4. `/status`: check slot usage and any problems.

To run from source instead, see [Install from source](#install-from-source).

## Using the bot

All commands are for administrators only, and only you see the replies.

### Commands

| Command | What it does |
| --- | --- |
| `/emote add <link>` | Preview a 7TV emote, then add it as a Requested Emote |
| `/emote remove <name>` | Remove an emoji the bot created |
| `/emote search <name>` | Preview the highest-ranked exact name match in the public 7TV catalog, then confirm to import |
| `/source link <link>` | Mirror a 7TV user's active emote set (Source Set) |
| `/source unlink <delete\|keep>` | Stop mirroring; delete the emotes or keep them as Reserved Slots |
| `/config log-channel <channel>` | Where automatic sync messages are posted |
| `/config trending <on\|off> [period]` | Fill free slots with trending emotes (day, week, month, all-time). The period is week until you set another, and your choice is kept |
| `/sync` | Queue a sync and get the result in the same private reply |
| `/status` | Slot usage, settings, problems, pending Discord writes and the latest sync summary |

### Adding single emotes

The private `/emote add` and `/emote search` previews show the full frame by default. For a rectangular emote, the preview also shows a crop sheet: five numbered square candidates, left to right, at 0, 25, 50, 75 and 100% of the artwork's travel (a short travel shows fewer). Use the select under the preview to pick **Full frame** or one of the crops: **1 · left edge** to **5 · right edge** for wide artwork, or **1 · top edge** to **5 · bottom edge** for tall artwork. Picking a crop renders the final preview once, so you see exactly what Add uploads. For an animated emote the sheet is animated too, so you can judge each crop over the whole motion; the cropped emoji stays animated. Changing the preview does not save anything or replace an existing emoji.

For a Managed Emote that is already on this Server, **Replace <name>** saves the previewed crop as a Requested Emote with a new Discord emoji ID. With a free slot, the bot uploads the crop before deleting the original. At quota, **Delete and replace <name>** backs up the original image, then deletes the old emoji to free its slot. If the upload fails, the bot tries to restore the backup; restoration can fail and cannot recover the old ID. Cancelling leaves the original untouched.

While the crop updates, the previous image stays visible with “Updating crop preview…” instead of the controls.

Choose **Add** to upload the image shown with the displayed name, **Choose name** to upload it with a custom name, or **Cancel** to leave without adding anything. A saved crop and its position apply only to the Requested Emote on this Server. If an existing sync rule later recreates that emote, it uses the saved crop; saving a crop does not itself make sync restore deleted emojis.

Names must be 2–32 characters and use only letters (A–Z), numbers, and underscores. The suggested name may already include a numeric suffix. If your custom name is taken, or the displayed name becomes taken before confirmation, the bot rejects it rather than adding a suffix. If the preview expires, repeat `/emote add` or `/emote search`.

Private previews prepared from the 7TV source and new uploads, including automatic imports, trim fully transparent outer rows and columns. For an animation, the full frame includes all artwork visible in any frame; the square crop uses one fixed rectangle within those bounds. Automatic imports do not replace existing emojis. If the bot cannot prepare the 7TV image, it may show the existing Discord image as-is.

When the image shown cannot fit Discord's 256 KB emoji limit, the preview disables confirmation instead of uploading a different image. If a crop select is offered, you can still change the framing. Preview failures do not add a problem to `/status`.

### How slots are shared

Discord limits static and animated emojis separately (50, 100, 150 or 250 each, depending on boost level). When slots run out, they go in this order:

1. Emojis you uploaded yourself (never changed by the bot)
2. Emotes added with `/emote add` or `/emote search`
3. The mirrored 7TV set
4. Trending emotes

A sync can replace your trending emotes. It removes the ones that dropped out of the top 150 of the current list, for example after you switch from `week` to `day`, then fills free slots in trending order. If the sync cannot fetch the list, or the list is empty, the sync removes no trending emotes.

An emote higher in the list pushes out one lower in the list. Animated emotes are converted and shrunk to fit Discord's 256 KB limit. If an image still exceeds the limit or fails permanently, syncs skip it while the problem appears in `/status`. A complete sync clears the problem once the emote leaves both the Source Set and Trending Fill. Adding it back then retries the download. You can also retry right away with `/emote add`.

### Sync results

The bot retries Discord writes after waits of up to 10 seconds, with at most five attempts per write. For longer waits, the sync pauses for that Server and resumes from saved state. The bot does not replay a direct command. If a Square crop requires deleting the original first, both the crop upload and any backup upload wait through longer limits, still with at most five attempts each. That Server stays locked during the wait.

If Discord rejects an emote's name or image, the sync lists it in `/status` and continues. While the problem is saved, Trending Fill skips the emote and the Source Set retries it only in a free Slot. You can still try `/emote add`. If a staged crop cannot be rolled back, the next sync removes the extra emoji.

Results arrive as colour-coded cards: green when everything worked, amber for warnings or a rate-limit pause, red when something failed. Added, removed, renamed and kept emojis are listed separately. Where the bot lacks **Embed Links**, the same card is sent as plain text.

`/sync`, `/source link`, and `/config trending` acknowledge immediately in a private reply. The bot edits that same reply with the result, including any pause and resumption due to Discord rate limits. If Discord's roughly 15-minute edit window passes or the edit fails, the bot posts the result to the configured log channel. `/status` shows the latest sync summary since startup and any saved problems, even without a log channel. Automatic syncs that have nothing to report do not replace that summary.

### Automatic syncs

The bot also syncs on its own when it joins a Server, when emojis change, when the boost level changes, when the Source Set changes, and once for each Server at startup. Automatic sync feedback goes to the configured log channel.

If you enable Trending Fill, the bot also requests a sync every hour, starting one hour after the bot is ready. It checks your chosen ranking period even without a Source Set or free Slots. Other syncs do not reset the timer. Discord rate limits can delay updates.

Removing the bot from a Server deletes that Server's stored data; the emojis stay.

## Install from source

### Requirements

- [Bun](https://bun.sh) 1.4 or newer
- A Postgres database (local or hosted, e.g. Neon or Supabase)
- A Discord application with a bot

### 1. Get the code

```sh
git clone https://github.com/RobDeFlop/7tv-discord-sync.git
cd 7tv-discord-sync
bun install
```

### 2. Create the Discord bot

1. Open the [Discord developer portal](https://discord.com/developers/applications) and click **New Application**.
2. Open the **Bot** tab, click **Reset Token** and copy the token. Keep it secret.
3. No privileged intents are needed. Leave Message Content, Server Members and Presence off.

### 3. Invite the bot to your server

Copy the **Application ID** from **General Information**, put it into this URL and open it:

```
https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&scope=bot+applications.commands&permissions=1073761280
```

This grants **Manage Expressions** (to add, rename and remove emojis), plus **View Channel**, **Send Messages** and **Embed Links** (for the log channel). Make sure the bot has these three channel permissions in the channel you'll use as the log channel.

If the bot is already installed with an older invite, open the configured log channel's **Edit Channel → Permissions** settings and allow **Embed Links** for the bot or its role. Run `/status` to check for a missing **Embed Links** warning.

### 4. Set up a database

Create an empty Postgres database, for example `7tv_sync`, or use the [local Postgres example](#local-postgres). Note its connection string. The bot creates its tables on startup.

### 5. Configure

In a directory you control, create `.env` readable and writable only by your account before adding credentials (Linux/macOS). If it already exists, keep its contents:

```sh
if [ -e .env ]; then chmod 600 .env; else install -m 600 .example.env .env; fi
```

| Variable | Value |
| --- | --- |
| `DISCORD_TOKEN` | The bot token from step 2 |
| `DATABASE_URL` | Your Postgres connection string, e.g. `postgres://user:password@localhost:5432/7tv_sync` |
| `LOG_LEVEL` | Optional minimum console level: `debug`, `info` (default), `warn`, or `error` |

Bun loads `.env` automatically. On Windows, restrict the file using account permissions. Keep `.env` private; do not share or commit it.

### 6. Run

```sh
bun run start
```

On startup the bot applies the database migrations, registers its slash commands and syncs every server it is in. Slash commands are registered globally, so the first time they can take a few minutes to show up in Discord. Then follow the Discord setup steps in [Quick start](#quick-start).

## Development

```sh
bun test            # run the tests
bun run typecheck   # type-check
bun run db:generate # regenerate migrations after a schema change (needs DATABASE_URL)
```

With Docker Compose available, `bash scripts/test-compose.sh` checks both operator install paths using a local image and disposable databases. It does not require a Discord token or a published image.

Maintainers: see [Publishing the GHCR image](docs/publishing.md) for the release tag policy, one-time package setup, and anonymous pull check.

### Run the development bot in Docker

Create a private `.env.develop` in the repo root and set `DEV_DISCORD_TOKEN` to the token for a separate Discord application invited to a test server. Don't use the production bot's token. Git ignores `.env.develop`. You can also set `LOG_LEVEL` there.

```sh
docker compose --env-file .env.develop -f compose.develop.yaml up --build
```

[`compose.develop.yaml`](compose.develop.yaml) builds the bot from your checkout and starts it when Postgres is healthy. No host Bun install or published bot image is needed. Run the same command after editing source to rebuild. The dev stack has its own database volume and does not publish a database port. Use `docker compose --env-file .env.develop -f compose.develop.yaml down` to remove the containers and keep the database.

For deployment, use the [operator install guide](install/README.md) instead.

### Local Postgres

To run only the database in Docker, copy [`compose.example.yaml`](compose.example.yaml) to `compose.yaml` in the repo root if you don't already have one, then start it:

```sh
docker compose up -d --wait postgres
```

Set `DATABASE_URL=postgres://sync:sync_local@127.0.0.1:5433/7tv_sync` in `.env` to run the bot with Bun on your host. The example credentials are for local development only, and the port is published only on loopback. Git ignores the local `compose.yaml` so you can customize it.

Run `docker compose stop postgres` to stop the development database without deleting its data.

### Store tests

The store tests ignore `DATABASE_URL`. They migrate the database and delete test rows, so run them against a separate disposable instance (Bash):

```sh
docker run --rm -d --name 7tv-sync-test-db -e POSTGRES_PASSWORD=test-only -p 127.0.0.1:55432:5432 postgres:18
# Wait until pg_isready reports that PostgreSQL is accepting connections over TCP.
docker exec 7tv-sync-test-db pg_isready -h 127.0.0.1 -U postgres
TEST_DATABASE_URL=postgres://postgres:test-only@127.0.0.1:55432/postgres bun test --timeout 30000
docker stop 7tv-sync-test-db
```

## Contributing

Specs, requests and progress are tracked in [GitHub Issues](https://github.com/RobDeFlop/7tv-discord-sync/issues). Contributor and agent rules, including architecture and TypeScript standards, are in [AGENTS.md](AGENTS.md) and [CODING_STANDARDS.md](CODING_STANDARDS.md); architectural decisions are under [`docs/adr/`](docs/adr/).

## License

Released under the [MIT License](LICENSE).
