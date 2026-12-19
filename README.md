# TitanBot

A multi-feature Discord bot built with Node.js, Discord.js v14 and persistent JSON-file storage. The bot runs as **one Node.js deployment** and does not require PostgreSQL, SQL migrations, Redis, or a separate database service.

## Features

- Moderation: ban, kick, timeout, warnings, cases, notes, mass actions and channel locks
- Tickets: setup panels, claims, priority, transcripts and feedback
- Leveling: XP, ranks, leaderboards and level roles
- Economy: balances, bank, shop, inventory, transfers and activities
- Giveaways: creation, entries, winners and rerolls
- Welcome, goodbye, autoroles and server logging
- Birthdays, applications, verification and reaction roles
- Server statistics and temporary voice channels
- Music through Riffy and Lavalink nodes
- Utility, fun, search and administration commands
- Claude AI assistant with web search, BoberBuilders knowledge, private conversation history, channel summaries and public member lookups
- Web health endpoints at `/health` and `/ready`

## Deploy on Bot-Hosting.net

1. Create **one Node.js server** and connect this GitHub repository.
2. Select Node.js 20.10 or newer.
3. Use `npm install` as the install command and `npm start` as the start command (or let the host run the package start script).
4. Add these two required environment variables:
   - `DISCORD_TOKEN` — token from the Discord Developer Portal
   - `CLIENT_ID` — Application ID from the Discord Developer Portal
5. Start the server. No SQL credentials, database deployment, or migration command are needed.

Optional: set `OWNER_IDS` to comma-separated Discord user IDs for owner-only commands. `BOT_DATA_DIR` changes the data folder; by default it is `./data`.

### Claude AI setup

Add `ANTHROPIC_API_KEY` as a Secret environment variable in your hosting panel. Optional settings:

- `ANTHROPIC_MODEL` — Claude model ID (default: `claude-haiku-5-5`).
- `BOBERBUILDERS_AGENTINFO_URL` — official BoberBuilders knowledge document (default: `https://boberbuilders.pl/agentinfo.md`).

AI commands:

- `/ai ask` — write a natural-language request. Claude can choose Discord tools itself: inspect server details, list text channels, look up a member, check recently joined members, and read recent channel messages.
- `/ai ask` can also prepare a message or a reaction-based poll. Publishing either requires confirmation from the person who invoked the command. The user needs Manage Messages or Manage Server permission for these publishing actions.
- `/ai summarize` — summarize recent messages in the current channel. Private by default.
- `/ai history` — view your own saved Claude conversations (only visible to you).
- `/ai clear` — delete your own saved Claude conversation history.

Claude cannot perform moderation or destructive actions through these tools (such as bans, kicks, timeouts, role changes, or channel/permission changes). Discord tools only work in the current server and respect the bot's channel permissions. Conversation history is stored separately for each user and server, with up to eight recent exchanges per user.

## BoberBot Web Verification

The verification system is hosted by the bot's existing Express server. It does not need a second deployment.

### Required hosting variables

Add these as private environment variables in Bot-Hosting:

- `VERIFY_PUBLIC_URL` — the public HTTPS URL assigned to this bot, for example `https://verify.example.com` (no path).
- `VERIFY_HOSTNAME` — the exact hostname only, for example `verify.example.com`. It must be included in the Turnstile widget's allowed hostnames.
- `TURNSTILE_SITE_KEY` — the public Site Key from the Cloudflare Turnstile widget.
- `TURNSTILE_SECRET_KEY` — the private Secret Key from the same widget.
- `VERIFY_CODE_SECRET` — a private random secret of at least 32 characters used to hash one-time codes.

Generate a random code secret locally with Node.js:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Never put `TURNSTILE_SECRET_KEY` or `VERIFY_CODE_SECRET` in GitHub, a public message, the website HTML, or a Discord channel.

### Cloudflare Turnstile

1. In Cloudflare, open **Turnstile** and create a widget in **Managed** mode.
2. Add the exact Bot-Hosting domain hostname to the widget's allowed hostnames.
3. Copy the Site Key and Secret Key into the matching hosting variables above.
4. Save the variables and restart the bot.

The web backend validates each Turnstile token with Cloudflare Siteverify and checks the returned hostname and action. Client-side CAPTCHA success alone never grants a Discord role.

### Discord setup

1. In the Discord Developer Portal, enable the **Server Members Intent** for the bot. BoberBot already requests the Guild Members intent in code.
2. Invite or configure the bot with **Manage Roles** and **Manage Channels**.
3. Move the BoberBot role above the `Verified` and `Unverified` roles. The Verified role must be a normal member role without Administrator, server-management, role-management, or moderation permissions.
4. Make sure the hosting deployment keeps its `data/` directory between restarts.
5. Run `/verify-auto-setup` in the server with Manage Server permission.

The setup reuses a previously configured verification role when available, creates or reuses the `Verified` and `Unverified` roles and `#verify` channel, posts the verification panel, protects existing channels from the Unverified role, and starts a background scan of current members. Existing members with the previous configured verified role remain verified. Members without that role are assigned Unverified and receive a personal link when DMs are available.

The member scan persists its cursor and resumes after a bot restart. A large server may take time to scan because member DMs and role changes are processed gradually. The admin panel shows scan status and counts.

### Admin panel buttons

The setup command returns an ephemeral admin panel. Its buttons allow administrators to edit link/code lifetimes, maximum code attempts and lockout duration, rescan all members, resend verification links, and view scan statistics. Run `/verify-auto-setup` again to reopen the panel.

### Web Dashboard with Discord Login

The `/webverify-dashboard` command includes a **Web Dashboard Setup** link. The web dashboard uses Discord OAuth2 sign-in; there is no separate BoberBot username or password to create. The user signs in on Discord's official authorization page, then chooses one of their servers.

In the Discord Developer Portal, add this exact OAuth2 Redirect URL:

`https://boberbot.apps.bot-hosting.cloud/dashboard/callback`

Add these variables in Bot-Hosting:

- `DISCORD_CLIENT_SECRET` — the OAuth2 Client Secret from the same Discord application as `CLIENT_ID`. Keep it private.
- `DASHBOARD_REDIRECT_URI` — exactly `https://boberbot.apps.bot-hosting.cloud/dashboard/callback`.

The existing `CLIENT_ID` is reused. The dashboard requests only the `identify` and `guilds` scopes; it does not request the user's email or Discord password. It lists only servers where the signed-in user has Owner, Administrator, or Manage Server permission and BoberBot is installed. The selected server's current permissions are checked again by the bot before its dashboard page is shown.

Dashboard login sessions are stored in memory for up to two hours and are cleared when the bot restarts. The first web dashboard version shows verification status and scan information. The existing action controls (settings, pause/resume, rescan, and verification-DM cleanup/resend) remain available in the Discord `/webverify-dashboard` panel.

Never commit `DISCORD_CLIENT_SECRET` to GitHub or post it in Discord.

### Web Dashboard with Discord Login

The `/webverify-dashboard` command includes a **Web Dashboard Setup** link. The web dashboard uses Discord OAuth2 sign-in; there is no separate BoberBot username or password to create. The user signs in on Discord's official authorization page, then chooses one of their servers.

In the Discord Developer Portal, add this exact OAuth2 Redirect URL:

`https://boberbot.apps.bot-hosting.cloud/dashboard/callback`

Add these variables in Bot-Hosting:

- `DISCORD_CLIENT_SECRET` — the OAuth2 Client Secret from the same Discord application as `CLIENT_ID`. Keep it private.
- `DASHBOARD_REDIRECT_URI` — exactly `https://boberbot.apps.bot-hosting.cloud/dashboard/callback`.

The existing `CLIENT_ID` is reused. The dashboard requests only the `identify` and `guilds` scopes; it does not request the user's email or Discord password. It lists only servers where the signed-in user has Owner, Administrator, or Manage Server permission and BoberBot is installed. The selected server's current permissions are checked again by the bot before its dashboard page is shown.

Dashboard login sessions are stored in memory for up to two hours and are cleared when the bot restarts. The first web dashboard version shows verification status and scan information. The existing action controls (settings, pause/resume, rescan, and verification-DM cleanup/resend) remain available in the Discord `/webverify-dashboard` panel.

Never commit `DISCORD_CLIENT_SECRET` to GitHub or post it in Discord.

Default timings are a 60-minute link, a 5-minute code, five code attempts, and a 15-minute lockout. The actual Cloudflare challenge token expires after five minutes independently.

### Member flow

New and existing unverified members receive a personal link. They complete Turnstile, receive a six-digit code by Discord DM, and enter it on the page. Only then does BoberBot assign `Verified` and remove `Unverified`. The **Send verification link DMs** setting controls whether the initial personal link is sent by DM; when disabled or when that DM fails, the `#verify` button shows the personal link privately. The six-digit code is always sent by Discord DM, so members must allow server DMs to receive it.

Unverified channel access is restricted using channel permission overwrites, and the Unverified role itself is cleared of server permissions. On servers that use private, role-gated categories, administrators may also need to grant the Verified role access to the intended member categories. Other roles that independently grant channel access can affect Discord's permission resolution, so avoid assigning access-granting roles to unverified users before verification.

## Data and restarts

Bot records are saved as individual JSON files in the `data/` directory. Writes use temporary files and atomic renames, and the storage layer serializes updates to the same key. Normal process restarts preserve data **as long as the hosting provider keeps the server's filesystem**.

A restart is not the same as deleting/recreating the server. Reinstalling, deleting the deployment, moving to a host without persistent disk, or clearing its files can remove the JSON data. Keep a backup of the `data/` directory before destructive hosting changes.

## Fresh storage — no SQL migration

This version starts with a new, empty JSON data store. It does not connect to, read from, change, or migrate an old PostgreSQL database. Existing SQL data is left untouched; existing guild settings, tickets, balances and levels will not appear in the new store unless you add them again in Discord.

## Local run

```bash
npm install
cp .env.example .env
# Fill in DISCORD_TOKEN and CLIENT_ID
npm start
```

## Music

Music is enabled in the bot configuration and uses the Lavalink nodes listed in `lavalink/nodes.json`. The public nodes may change availability. You do not need to deploy a separate Lavalink server to run the other bot modules.

## Required Discord intents

Enable Guilds, Guild Members, Guild Messages, Message Content, Message Reactions and Guild Voice States in the Discord Developer Portal. Invite the bot with `bot` and `applications.commands` scopes and the permissions required by the modules you plan to use.

## Runtime

- Node.js 20.10+
- npm
- One running bot process

The bot's data folder is runtime data and should not be committed to GitHub.
