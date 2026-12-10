# Architecture Overview

One-page reference for what's in this codebase, where it lives, and how it fits together. Read this before diving into individual files.

This is a Discord bot that wraps a Plex Media Server, ties in optional integrations (Tautulli for stats, Playnite for PC game data), and uses Google Gemini for AI-driven commands (trivia games, recommendations, D&D character sheets, etc.). It runs on Node.js 18+ and is intended to be self-hosted alongside a Plex install.

---

## Repository layout

| Directory       | What's in it                                                                 |
| --------------- | ---------------------------------------------------------------------------- |
| `index.js`      | Entry point. Claims the single-instance lock, then calls `start()` from `app/utils.js`. |
| `app/`          | Process lifecycle, Discord client setup, the `Bot` class, message dispatch. |
| `commands/`     | One file per Discord command. Auto-loaded by `commands/index.js`.            |
| `commands/playlist.js/` | Sub-commands of `!playlist` (it's a directory named `*.js` — see Quirks). |
| `commands/book.js/` | `/book` and `!book`: `index.js` holds the slash spec, autocomplete and dispatch, and requires `play.js`, `controls.js`, `library.js`, `admin.js`, `text.js` (the read-along's `text` and `link`), `marks.js` (its `marks` and `unmark`), `edit.js` and `calibre.js` by name. Same directory trick as `playlist.js/`. |
| `commands/apmedia.js/` | `/apmedia` and `!apmedia`, the Plex Media world: `index.js` holds the slash spec, autocomplete, sub-help and dispatch, and requires `common.js` and the sixteen subcommand files (`yaml.js`, `apworld.js`, `account.js`, `link.js`, `unlink.js`, `retry.js`, `status.js`, `list.js`, `progress.js`, `check.js`, `redeem.js`, `ff.js`, `snackbar.js`, `announce.js`, `switch.js`, `leave.js`) by name; `help` is answered in `index.js` with the sub-help. Same directory trick. |
| `helpers/`      | Shared utilities: API clients, Gemini wrapper, logger, health check, etc.    |
| `config/`       | Config files (`config.js`, `keys.js`, `plex.js`) + `.example.js` templates.  |
| `lang/`         | Localized message strings + the `String.prototype.format` polyfill.          |
| `data/`         | Persistent state files (leaderboards, character sheets, playtime, requests). |
| `playlists/`    | User-created custom playlists (one `.playlist` JSON file per playlist).      |
| `test/`         | Smoke tests for helpers. Run with `npm test`.                                |
| `apworld/`      | The Plex Media Archipelago world: `plex_media/` is the Python package that `npm run build:apworld` and `/apmedia apworld` pack into `plex_media.apworld`, and `tests/` is what `npm run test:apworld` runs. |
| `dist/`         | Build output, gitignored: `npm run build:apworld` writes `plex_media.apworld` here. |
| `compendium/`   | (Optional) Houses `FightClub5e.xml` for the D&D character commands.          |

---

## Boot sequence

When you run `node index.js`:

1. `index.js` claims the single-instance lock (`helpers/singleInstance.js`): a named pipe on Windows, an abstract socket on Linux, keyed by a hash of the bot token. If another copy already holds it, this one logs the holder's PID, exits with code 1 and never logs in. Otherwise it calls `start()` from `app/utils.js`.
2. `start()` applies the process priority (`helpers/processPriority.js`, `above_normal` by default, logged as `Process priority: <name>`) and switches the voice-health log on or off (`helpers/voiceHealth.js`, off by default). Both happen before the login so the first track already runs at the chosen priority, both subscribe to `/config` changes, and both are safe to repeat when `!restart` runs `start()` again. See "Voice health and process priority".
3. `start()` creates the Discord `Client` with the needed gateway intents (`Guilds`, `GuildMessages`, `GuildVoiceStates`, `MessageContent`, `DirectMessages`) and `Channel`/`Message` partials for DMs. Its `rest` options come from `helpers/discordRetry.js`, which holds sends through a lost connection; see "Discord sends through a connection drop".
4. Constructs a `new Bot(client)` (`app/bot.js`). The Bot's constructor instantiates the Plex API client and initializes empty state (`songQueue`, `cache_library`, `books = null`, `loadingRuns = 0`, etc.).
5. Calls `require('./music.js')(client, bot)`. This:
   - Requires `commands/` (the loader runs and logs `Loaded N commands (M aliases)`).
   - Creates the audiobook director, `bot.books = createBookDirector({ client, bot })` (`helpers/bookEngine.js`). This happens at module init rather than on ready, because the music gate and `utils.stop()`'s shutdown both need it before the gateway is up. It reads nothing and opens nothing until a book is played.
   - Creates the read-along, `bot.readAlong = createReadAlong({ client, books: bot.books })` (`helpers/readAlong.js`), which subscribes to the director's change events and supplies the card's 📖. A failure there is logged and leaves it `null`, so no card shows 📖. It reads nothing until a book starts.
   - Registers the `clientReady` and `messageCreate` event handlers.
6. Calls `client.login(keys.botToken)`. Discord login is async, so the next two steps run in the same tick, before the gateway answers.
7. Installs `uncaughtException` / `unhandledRejection` handlers (log only, don't exit).
8. Installs `SIGTERM` / `SIGINT` handlers for graceful shutdown. `utils.stop()` calls `bot.books.shutdown()` first, before the music queue is emptied: book saves are synchronous, and on a quit `process.exit` follows within 3.5 s. `bot.readAlong.shutdown()` comes next, after the books; it also kills any running EPUB parse child, and the read-along pictures' PDF child with its tools (`bookPictures.shutdown()`, a synchronous `taskkill /T /F`). Each session's end queues the edit that turns its open read-along DM page into a stub. On `!restart` that edit goes out; on `SIGINT` or `SIGTERM` the process exits first, so the page keeps its text and buttons until it is clicked, and the click answers that the book is no longer playing (or adopts the page into a book playing then). `apMediaGame.stop()` follows the Archipelago monitor's detach: it stops the Plex Media game clients, the Plex pollers and the voice and book listeners, and holds any line not yet posted for the next Discord client (see "Plex Media world (Archipelago)"). It returns a promise for the plays that lift the Plex pauses its traps made, and `utils.stop()` hands it back: the handler waits for it, 3 s at most, then 500 ms more before `process.exit(0)`.
9. On `clientReady` (Discord ready), `app/music.js` calls `startHealthMonitor(client)`, which runs an initial health check and schedules re-checks every 15 minutes.
10. Still on `clientReady`, `app/music.js` calls `startEventServer(client)` (`helpers/eventServer.js`). When `config.eventServerEnabled` is true it opens a localhost-only HTTP listener that relays Kometa run + Playnite game-launch pushes to the broadcast channel; otherwise it logs "disabled" and no-ops.
11. Then `app/music.js` calls `startGamePresence(client)` (`helpers/gamePresence.js`). When `config.gamePresenceEnabled` is true it subscribes to `presenceUpdate` and broadcasts games the owner starts (detected via Discord activity). No-op otherwise. The `GuildPresences` intent it needs is added in `app/utils.js` only when the flag is on, so the default keeps login working.
12. `app/music.js` calls `startKometaTheater(client)` (`helpers/kometaTheater.js`). When `config.kometaTheaterEnabled` is true it starts tailing `config.kometaLogPath` to narrate Kometa runs in-character (and `broadcast.broadcastKometaRun` routes run boundaries + changes to it instead of factual cards). No-op otherwise.
13. `app/music.js` calls `startArchipelagoMonitor(client)` (`helpers/archipelagoMonitor.js`), which reopens any saved Archipelago watches. Returns immediately when `config.archipelagoEnabled` is false, which is the default.
14. `app/music.js` calls `bot.books.start()`, which hands over to `helpers/bookLibrary.js`: read the stored catalog, rebuild it in the background if the library changed, and arm the hourly library check. Returns `null` and arms nothing while `config.audiobooksEnabled` is false, which is the default. If the setting is switched on later, the first `/book play` or `/book library` arms it.
15. `app/music.js` calls `apMediaGame.start({ discord: client, bot })` (`helpers/apMediaGame.js`), after the monitor its slots connect through and the books it credits. It keeps the client and bot even while `config.apMediaEnabled` is false, the default, and binds `/config` changes once per process, so turning the setting on starts the Plex Media world with no restart. See "Plex Media world (Archipelago)".
16. Finally `app/music.js` calls `broadcast.broadcastStartup(client)`. When `config.broadcastStartup` is true it posts a "System has started" card to a single channel (the general `broadcastChannelId`, else the first configured channel), confirming the bot is live and the listener is bound. No-op when the toggle is off or no channel is set.

A clean boot looks like:
```
INFO  Process priority: above_normal
INFO  Loaded 57 commands (4 aliases)
INFO  Bot ready — logged in as <BotName>
INFO  Boot health check:
  ✓ Config: all required keys present
  ✓ Plex: <ServerName> v...
  ✓ Gemini: API key present
  − Tautulli: disabled
  − Playnite: disabled
  − EventServer: disabled
  − Archipelago: archipelagoEnabled is off (/config → Archipelago)
  − ApMedia: apMediaEnabled is off (/config → AP Media)
INFO  Health monitor scheduled — re-checking every 15 minutes
```

---

## The Bot class (`app/bot.js`)

A single `Bot` instance is created at startup. It extends `EventEmitter` and owns:

- **Plex client.** `this.plex`, a `PlexAPI` instance. Used for queries against the Plex server (`this.plex.query(path)`).
- **Audio state.** `this.songQueue`, `this.isPlaying`, `this.isPaused`, `this.pauseCount` (one more for each pause `commands/pause.js` makes, the card's toggle included; unset until the first, and read by the Plex Media trap runner, see "Items and traps"), `this.dispatcher` (the `@discordjs/voice` AudioPlayer), `this.voiceChannel`, `this.conn`. `stop(cause)` records `this.stopCause` (`'skip'` from `commands/skip.js`, `'stop'` from `commands/stop.js`, null from every other caller) and `this.stopPaused`, and `this.closeWatch` holds the playing run's listener for a voice connection Discord closed; the Idle reads them into `track-heard`'s `cut` and `paused` (see "DeathLink and TrapLink").
- **Pagination state.** `this.plexQuery`, `this.plexOffset`, `this.plexPageSize`, `this.tracks` (last search results).
- **Library cache.** `this.cache_library` keyed by Plex section key.
- **Concurrency control.** `this.workingTask` semaphore + `this.waitForStart` flag, used to serialize song additions while audio is being prepared.
- **The audiobook seam.** `this.books` is the book director, assigned by `app/music.js`. `this.loadingRuns` counts `playSong` calls in flight. `musicBusy()` says whether music owns, or is about to own, the bot's voice: `loadingRuns`, `waitForStart`, `workingTask`, a connection that is not destroyed, or `isPlaying`. `openConnection(channel)` takes the channel to join, so the book engine can join with it. The engine reads nothing else on the Bot apart from `songQueue.length`. See "Audiobooks and podcasts".

Commands receive `bot` as their first arg and call methods on it (`bot.findSong(...)`, `bot.songQueue.push(...)`, `bot.playSong(message)`, etc.).

---

## Command system

### Loader (`commands/index.js`)

Reads every `*.js` file in `commands/` at startup. Each file is expected to export:

```js
module.exports = {
  name: 'play',                  // primary invocation name (used as !play)
  aliases: ['p'],                // optional — additional invocation names
  command: {
    usage: '<song>',             // shown in error replies / help
    description: 'Play a song.', // shown in help
    process: async function(bot, client, message, query) { ... }
  }
};
```

The loader registers `module.exports[name]` and `module.exports[alias]` to point at `command`. Failures during `require()` are caught and logged as `❌ Failed to load command file "X.js": <error>`, so a single broken command doesn't take down the bot.

### Dispatcher (`app/music.js`)

On every `messageCreate`:

1. Check if the message starts with `config.commandPrefix` (default `!`).
2. Check the channel matches `config.listenChannel` if set.
3. Strip the prefix, lowercase the first word, look it up in the command registry.
4. Call `cmd.process(bot, client, message, query)`. Sync throws are caught and logged.

On `interactionCreate`, a button is offered to six handlers in turn, and each returns false for a
custom id outside its namespace: `helpers/playbackButtons.js` (`playback:`), `bookButtons.js`
(`book:`), `readAlongButtons.js` (`bookread:`, `bookpage:`), `archipelagoNextButtons.js`
(`apnext:`), `apMediaButtons.js` (`apmedia:`) and last `tagInference.js` (`tagprop:`). The click is
logged with path `button` and the first two `:` parts of its custom id as the command.

On `interactionCreate`, a string select menu whose `customId` starts `book:lib:` (the library's
menus) is logged with path `select`, command `book:lib:<action>` and args `<customId> <values>`,
and handed to `helpers/bookButtons.js`. **Every other select menu gets no answer from here**, so
the collectors that `/config` and `!buildcharacter` attach to their own messages still handle
theirs.

### Command file patterns

Two signature styles coexist in the codebase:

- **Old style** (most commands): `function(bot, client, message, query)`. The dispatcher passes all four positionally.
- **New style** (AI commands): `function(...args)` plus a defensive scan for the message object. This pattern exists because some AI commands were written defensively; the args are always passed positionally though, so the scan is technically unnecessary.

---

## Helpers (`helpers/`)

| File                       | Role                                                                                                                                    |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `logger.js`                | Tiny no-deps leveled logger (`debug`/`info`/`warn`/`error`) with ISO timestamps. Level set via `LOG_LEVEL` env var. Default: `info`. Every argument is made a string and redacted through `logSecrets.js` before the console or the file gets it. |
| `singleInstance.js`        | Refuses a second copy of the bot. `claim(token)` listens on a named pipe (Windows), an abstract socket (Linux) or a socket file in the temp dir, all named from a SHA-256 of the token; the OS drops it when the process dies, so a crash leaves no stale lock. A refused copy asks the holder for its PID over the same pipe and names it. On Windows the holder also accepts one request line, `stop`, from `scripts/stop-bot.ps1` (through `scripts/stop-bot-pipe.ps1`): it answers `not ready` until the SIGINT shutdown hook in `app/utils.js` is bound, otherwise it accepts and emits SIGINT once, when the asker hangs up or 1 s after the answer. `holderInfo` lists `accepts: ['stop']` only where the request works; a silent asker is cut off after 2 s. Lock errors other than a live holder fail open with a warning. |
| `geminiAPI.js`             | Centralized Gemini SDK. Exports `DEFAULT_MODEL`, `getGenAI()`, `getModel(options?)`, and `generateCharacterSheet(...)`. **Single place to change the model name.** |
| `plexClient.js`            | Memoized Plex client. `getPlex()` returns a single shared `PlexAPI` instance for the bot's *default* account.                          |
| `plexHome.js`              | Handles Plex Home managed-user switching for the `!playlist plex-copy` / `plex-list <user>` flows. Uses `plexConfig.homeOwnerToken` against plex.tv's `/api/v2/home/users/<id>/switch` endpoint; caches switched clients in memory by `(discordUserId, plexUsername)` for 30 minutes. See "Plex multi-account auth" below. |
| `slashRegistry.js`         | Collects each command's `slash` metadata (if declared), builds Discord ApplicationCommand JSON, registers with Discord on boot. Per-guild when `config.testGuildId` is set, global otherwise. Also exports `buildQueryString(interaction, slashSpec)` for the dispatcher. |
| `interactionFallback.js`   | What to say when a slash command could not be acknowledged. The interaction's token is dead by then, so this posts an ordinary channel message; without it the user sees only Discord's "This interaction failed". |
| `interactionAdapter.js`    | Wraps a Discord `ChatInputCommandInteraction` to look like a `Message` so existing command process functions work unchanged against slash commands. First `.reply()` / `.channel.send()` routes through `interaction.editReply()`; subsequent calls use the real channel. See "Slash commands" below. |
| `aiErrorHandler.js`        | `handleAIError(err, statusMsg, defaultMsg)` for AI commands; replies with an inferred reason (503 / 429 / bad key / 404 / network / SyntaxError) or the command-specific fallback. Also exports `inferReason(err)` as a pure function. |
| `clueCache.js`             | Persistent XML clue cache for AI minigames. `getOrGenerate(media, minigame, fn, model)` checks `data/clues/<slug>-<year>.xml` first; on miss runs `fn` and appends the result as a new variant. Multiple variants per (media, minigame) accumulate; lookups pick one at random. See "AI clue cache" section below. |
| `commandLog.js`            | Structured JSONL record of every command invocation, its outcome and the bot's replies, in `data/logs/commands-<date>.jsonl`. Secrets redacted, kept indefinitely, `npm run logs` reads it back. A payload carrying a read-along page (any `bookpage:` button) is recorded as `[book text not logged]`, and each line of a reply's content, embed title or embed description that holds 🔑 and ` key item` (a Plex Media list row's waiting-on mark, or the status line that adds them up) as `[waiting-on marks not logged]`. |
| `selection.js`             | The probabilistic bits of queue assembly: `discoveryQuota()` (stochastic rounding, so a percentage setting behaves at small queue sizes) and `weightedShuffle()` (stronger tag matches surface near the front without being guaranteed a slot). Pure, with an injectable RNG. |
| `plexTags.js`              | Plex mood/genre/style vocabulary + server-side tag filtering. Plex never returns Mood/Style inline on a track in a *section listing* — only `/library/metadata/<key>` carries them — so tag search must go through the section's tag filters. Exports `getVocabulary()`, `fetchTracksByTags()`, `fetchTracksByRatingKeys()`, `countTracks()`, `sampleRandomTracks()`. |
| `tagSidecar.js`            | Local store of **approved, AI-inferred** track tags filling the gap where Plex has none (~70% of tracks here). Plex always wins per dimension; an inferred dimension Plex later fills is marked `supersededAt` rather than deleted. Atomic writes, persisted pending proposals, and the `discoveryPercent` / `repeatMemory` tuning. Writes `data/inferred_tags.json`. Never writes to Plex. |
| `tagInference.js`          | Asks Gemini to fill only the dimensions Plex is missing, constrained to the library's own vocabulary, and renders the approval card. Nothing is stored without a human clicking Approve; the handler answers every click through an update → reply → followUp → channel fallback chain and leaves the proposal live if the disk write fails. |
| `recentPicks.js`           | Short memory of tracks already served, so a library's well-tagged minority doesn't monopolise every AI-curated queue. A score *handicap*, not a ban. Writes `data/recent_picks.json`. |
| `healthCheck.js`           | Validates config + tries each integration (Plex/Gemini/Tautulli/Playnite), and reads the event server, the Archipelago monitor and the Plex Media world. Returns a structured `{config, plex, gemini, tautulli, playnite, eventServer, archipelago, apMedia}` result, and exports `checkApMedia()` on its own too. Used by `!diag` and the boot monitor. |
| `healthMonitor.js`         | Runs `runHealthCheck()` at boot + every 15 minutes. Logs status transitions and DMs the owner (if `config.ownerId` is set) on any change. A check may also return `problems: [{key, text}]`: a key the previous check did not have is logged (`Health check: new problem: …`) and DMed as **New health problem(s)** even while the status stays the same (red stays red), and a key that went away is only logged (`Health check: cleared: …`). The disabled details name the `/config` page that turns each integration on (`tautulliEnabled is off (/config → Integrations)`; the event server's adds `then a restart`). |
| `tautulliAPI.js`           | Wraps the Tautulli HTTP API. Currently exposes `getLibraryStats()`. Disabled unless `config.tautulliEnabled`.                          |
| `playniteAPI.js`           | Wraps the local Playnite HTTP server (port 8787). Exposes `getLibrary()`, `searchGame(q)`, `launchGame(id)`, `getStats()`. Disabled unless `config.playniteEnabled`. |
| `eventServer.js`           | Localhost-only inbound HTTP listener (`config.eventServerPort`, default 8799). `POST /kometa` and `POST /playnite/start` relay to the broadcast channel; `GET /health` is a ping. Optional `?token=` check. Disabled unless `config.eventServerEnabled`. See "Broadcasts" below. |
| `broadcast.js`            | Builds + sends the broadcast embeds. Pure builders `buildKometaEmbed` / `buildKometaChangesEmbed` / `buildGameLaunchEmbed` / `buildGamePresenceEmbed` / `buildStartupEmbed` + `pickChannelId(type)` / `startupChannelId()` / `isNoteworthyChange(payload)` (all unit-tested); senders route Kometa → `kometaChannelId` and game launches → `gameLaunchChannelId` (each falling back to `broadcastChannelId`), gate `changes` events through the noteworthy filter, attach Playnite cover art, and swallow send failures. `broadcastStartup(client)` posts a boot confirmation to a single channel. |
| `gamePresence.js`         | Launcher-agnostic game-launch detection via Discord activity. `startGamePresence(client)` watches `presenceUpdate` for the owner and broadcasts newly-started `Playing` games (pure `startedGames(prev, activities)` diff, unit-tested). No-op unless `config.gamePresenceEnabled` (which also gates the privileged `GuildPresences` intent in `app/utils.js`). |
| `kometaTheater.js`        | "Silly mode" that narrates a Kometa run in-character. Tails `meta.log` for per-collection coverage, the owning library, and missing counts, plus `changes` webhooks (fed via `onChanges`) for detail; a paced worker posts per-collection persona dialogue (fast Gemini, persisted per library+name) or garbled `buildStaticText` for unseen+unadded collections. Errors arrive via `onError` and are batched into the sign-off. Pure `parseFinishedCollection`/`parseProcessed`/`parseMissing`/`parseLibraryHeader`/`collectionKey`/`describeCompleteness`/`extractJsonObject`/`normalizeName`/`classifyKind`/`buildStaticText` unit-tested. No-op unless `config.kometaTheaterEnabled`. See "Kometa Theater" below. |
| `configStore.js`          | Backing store + schema for the `/config` wizard. Holds the editable `SETTINGS` list, pure `formatValue`/`validate`/`panelFields` helpers (unit-tested), and `readOverrides`/`writeOverride`/`removeOverride`. Writes `data/config.overrides.json` and mutates the live config object so most changes apply without a restart. No discord.js. See "In-Discord config wizard" below. |
| `archipelagoClient.js`     | One read-only WebSocket connection to an Archipelago multiworld. Runs the `RoomInfo` → `GetDataPackage` → `Connect` handshake, resolves item/location/player ids to names, renders `PrintJSON` packets into log lines, reconnects with backoff. Also exports the pure `parseTarget()`, `extractConnectAddress()` and `renderPrintJSON()`. |
| `archipelagoData.js`       | Disk cache for AP data packages under `data/archipelago/datapackage/`, keyed by the per-game checksum the server publishes in `RoomInfo`. A reconnect re-downloads only the games whose checksum moved. |
| `archipelagoMonitor.js`    | Holds one client per watched room, batches its log lines, posts them to the channel the watch was created in. Watches persist to `data/archipelago_watches.json` and reopen on boot. Disabled unless `config.archipelagoEnabled`. See "Archipelago room monitor" below. |
| `archipelagoTracker.js`    | Reads per-slot completion (`124/124`) off a room's multiworld tracker page, which is the only place a slot's total location count exists. Pure `extractTrackerId` / `parseTrackerRows` / `fullyCheckedSlots` plus one `readCompletion` fetch. Degrades to no information rather than throwing. `readProgress` takes every slot's checked locations and received items from one `/api/tracker` read, for `!ap next`. |
| `archipelagoLogic.js`      | Finds what `scripts/ap-logic-worker.py` needs for a seed (the install, its Python version, the output zip, and the seed number from Archipelago's Generate log as a spare), keeps the bot's own copy of a seed's yamls and multidata in `data/archipelago/seeds/<seed>/` (`seedSnapshot`), keeps one worker running at a time, and talks JSON lines to it. `prewarm()` starts the worker when a room connects and `acquire()` when `!ap next` needs one; a failed start is remembered for ten minutes, `configChanged()` forgets that when the install or Python setting changes, and `release()` stops a seed's worker when its last watch ends. See "Suggesting what to check next" below. |
| `archipelagoNextButtons.js` | The ◀ ▶ buttons on a one-slot `!ap next` reply. Keeps each reply's rendered pages in memory under a token its buttons carry (`apnext:<token>:<page>`), for 30 minutes after their last use and at most 50 lists, and turns them for the person who asked and nobody else. |
| `archipelagoSpheres.js`    | Sphere data for a seed, from the extracted multidata table or a spoiler log, and the sphere 1 fallback `!ap next` answers with when the seed's own logic is unavailable. |
| `archipelagoNextPrefs.js`  | Each person's own `!ap next` settings, persisted to `data/archipelago_next.json` and keyed by Discord user id. One so far, `hideFinished` (`!ap nexthide`), off for anyone who never set it. See "Leaving out what goes to finished slots" below. |
| `archipelagoReleases.js`   | The slots each watch heard released, per seed, in `data/archipelago_releases.json` (durable). The only copy of a release, since the server keeps none; the monitor writes one as it is heard and puts the list back into the client on every connect. See "Releases the bot heard are kept" below. |
| `archipelagoTrackerHide.js` | The data storage key `!ap trackerhide` keeps for a Divinity Original Sin 2 slot's tracker, `plexbot_finished_<team>_<slot>`: its name and value, the placements read off the seed's multidata, and the record of the keys written into each room, in `data/archipelago_trackerhide.json` (durable). See "A tracker's list of checks for finished slots" below. |
| `archipelagoClaims.js`     | Which Discord user holds which slot in which watch, persisted to `data/archipelago_claims.json`. Storage and lookup only; whether a line is worth a ping is decided by `archipelagoMonitor.shouldPing`. See "Slot claims" below. |
| `archipelagoCatchup.js`    | Which lines each watch has already posted, per watch and seed, persisted to `data/archipelago_catchup.json`, plus the pure `buildCatchup` that diffs a tracker read against that record and renders the missed lines exactly as the live relay would. See "Catching up after downtime" below. |
| `jsonStore.js`             | One small JSON file holding one collection: env-overridable path, test gate, lazy cache, atomic write, and a corrupt file moved aside to `<file>.corrupt-<timestamp>` rather than overwritten. The claims, goals, roles, catch-up, `!ap next` settings, release and `!ap trackerhide` record stores are built on it, and so are the audiobook catalog and bookmarks. Two opt-in options: `feature` names the feature in its log lines (default `'Archipelago'`, so the five Archipelago stores log byte for byte as before), and `durable` fsyncs each write before the rename, keeps an hourly `<file>.bak`, and loads from that backup when the main file is damaged. The bookmarks, the Plex Media bindings and account links, the Archipelago releases and the `!ap trackerhide` record set `durable`, each the only copy of what it holds. |
| `logPrune.js`              | Day-file housekeeping shared by every day-file writer under `data/logs/` (bot log, command log, voice-health log): the `PLEXBOT_LOG_RETENTION_DAYS` parse, the hourly throttle and the cutoff. No dependencies, so `logger.js` can use it. |
| `logSecrets.js`            | The values no log may carry: the bot token, the Gemini key, the Plex `token` and `homeOwnerToken`, the Tautulli key and the Calibre password, each of 8 characters or more. The config modules are required on the first redact and held; every redact reads the six values off them again and builds the list anew only when one changed, so a key or password `/config` sets on the live config is redacted from the next line on. `redact(text)` puts `[redacted]` in their place for `logger.js` and `commandLog.js`. It requires the config files only inside `secrets()` and logs nothing, since a line it logged would come back through it; `_reset()` forgets the modules, the values and the list, for tests. |
| `leaderboard.js`           | One ranked-list renderer. Only the Archipelago leaderboard calls in so far; the four game commands still carry their own copies and disagree on the fourth-place marker. |
| `archipelagoGoals.js`      | Lifetime count of multiworlds each user has goaled, keyed `<seed>::<slot>` so it outlives the watch that saw it and so a slot changing hands cannot re-credit a finished game. Recording is idempotent, because the goal set is rebuilt on every reconnect. Goals only, never releases. Migrates the original user-keyed file shape on read. |
| `archipelagoRoles.js`      | Creates and assigns the participant role and the per-count "N Games Goaled" roles, and deletes count roles nobody holds. Records every role id it creates in `data/archipelago_roles.json` and only ever touches those. Degrades to doing nothing rather than throwing. |
| `apMediaContracts.js`      | The Plex Media world's shared names, ids, limits, YAML option tables (`OPTIONS`, the game options, and `LIST_OPTIONS`, the list settings), presets, settings, store paths and data shapes (`CreditEvent`, slot_data). `apworld/plex_media/constants.py` mirrors it and `naming.py` mirrors its `sanitizeText`. Ids, keys and names are frozen per `BUILDER_VERSION`. See "Plex Media world (Archipelago)". |
| `apMediaGame.js`           | The Plex Media orchestrator: one game client per bound slot, the one serialized queue every credit and change runs on, refusal, stale and lost-watch notices, the goal, the welcome, what the useful items and traps of a world 0.3.0 seed do (holds, armed traps, Remote Controls, Fast Forwards, the Snack Bar), each slot's record of its own checks and the collected titles it gives, the waiting-on marks, a polite exit, when the Plex playlists sync and what they hold, DeathLink (a walk-out on Plex and a song lost in voice sent, a death from the room received), TrapLink both ways, which of a slot's Plex sessions Plex control may reach, batched announcements held across `!restart`, `health()`, and the data API `/apmedia` calls. |
| `apMediaClient.js`         | `ApMediaClient`, the observer client made a game client through its four hooks: connects as `Plex Media` with items, sends checks and the goal, re-reads its watch before every attempt, scouts what its own missing locations hold (`scout`, answered as `scouted`) and says a line of chat in the room (`say`). It carries the `DeathLink` and `TrapLink` tags its slot's switches turn on, tells the room when they change (`updateTags`), bounces deaths and traps (`sendDeath`, `sendTrapLink`) and hands the room's to the game (`death`, `traplink`). |
| `apMediaCredit.js`         | Pure: the slot index built from slot_data, the hits an event lands on (rating key, part id, work id, `artist\|title`, or a metadata match), the location ids a hit earns, unlocks, the item counts (units, Wild Tickets, snacks, Fast Forwards, Remote Controls, traps), progress, `parseDuration` and `normTitle`. |
| `apMediaStore.js`          | Bindings, account links and the progress an unlink kept (three durable jsonStore stores), Plex history marks, and the slot_data cache under `data/archipelago/apmedia/`. Never keeps a field named like a password, token or secret. |
| `apMediaWatch.js`          | Plex history (a 7-day window read every poll, a seen-set, the credit floor) and live sessions (timesanity spans) of the consented accounts, as credit events; `backfill` for a slot joining an account already read, or for a slot restored from an unlink, from where its credit stopped or a week before it, less the rows read by the unlink; an episode's jump (a forward step too long for its wall time) to `onJump`, and the pure `introStep()` that tells a jump over an intro; each movie or episode session as a sitting, whose start and end go to `onSession` and `onEnd` (DeathLink's walk-out); and `liveSessions(accountId)`, the last good poll's snapshot of an account's sessions (`sessionSnapshot`), which Plex control reads. |
| `apMediaVoice.js`          | The bot's own music in voice as credit, from `app/bot.js`'s `track-heard`: 85% of a track heard, for the people present at both ends; a shorter listen earns the album or playlist checkpoints it played past, and a Hitster clip nothing. A listen a person cut short (a `!skip`, a `!stop`, the bot disconnected from the channel) also goes to `onCut`, which the game turns into DeathLink deaths. Off with `apMediaVoiceCredit`. |
| `apMediaBooks.js`          | The bot's audiobooks as credit: 10 s spans read from the book engine, and finished bookmarks every 60 s. |
| `apMediaTraps.js`          | The trap runner: Commercial Break, Shuffle Mode, Rewind, Intermission and Slow Motion on the bot's music in voice or on the listener's own audiobook, one effect per guild, and the undoing of each (a pause lifted unless someone paused under it, a clip taken off, a book speed put back); and `death(userId)`, a received DeathLink death, which makes the bot leave the voice channel that person hears it in. Never reads or writes the game's store. |
| `apMediaPlex.js`           | Plex client for the world: history, sessions, accounts, sections, listings and metadata with its markers (a 2,000-item cache; `markers()` reads an item cached without any again at most once an hour), and the writes of the Plex Media playlists and the player commands of Plex control (`companion`, `terminate`). A read takes `homeOwnerToken`, else `token`; a write, a player command, and every read the playlists module makes (`ownerGet`, `ownerPages`), takes `homeOwnerToken` alone and fails `NO_OWNER_TOKEN` before any request without it. A token counts only as a string with something besides spaces in it. The token travels only in the `X-Plex-Token` header, and its `PmsError` carries a `code` and never the token. |
| `apMediaPlexLists.js`      | The two Plex playlists of a slot, `<slot> Watch` and `<slot> Listen`, in the server owner's account: `createPlexLists({pms, logger})` gives `titles`, `sync` and `remove`, which make, adopt, fill and delete them through `apMediaPlex.js`'s owner calls, after an ownership check, and never throw. Never reads or writes the game's store. See "Plex playlists" under "Plex Media world (Archipelago)". |
| `apMediaPlexControl.js`    | Plex control: `createPlexControl({pms, now, timers, logger, onEnd, random})` gives `canApply`, `apply` (Commercial Break and Intermission pause a slot's own Plex player, Rewind and Shuffle Mode move it back), `pauseNow` (a received death's pause), `stopStream` (a read of the session list, terminate, then the Companion stop), `end` and `stop`, each command read back from the session list; `capability(session)` says which players take the Companion relay. Reads neither the game's store nor the config. See "Plex control" under "Plex Media world (Archipelago)". |
| `apMediaLinks.js`          | What Plex Media shares with the room's DeathLink and TrapLink games, with no state and no I/O: the two tags, the trap names out (`TRAP_LINK_OUT`) and in (`TRAP_LINK_IN`, read through `trapLinkKind`), and the plain-text causes and reasons a death carries (`walkoutCause`, `voiceCause`, `deathReason`). See "DeathLink and TrapLink" under "Plex Media world (Archipelago)". |
| `apMediaYaml.js`           | The YAML builder behind `/apmedia yaml`: hand-picks, up to 10 playlists and a collection, random picks, the unwatched rule, album curation and twin copies, caps and warnings, and `renderYaml`; and `readPlayerYaml`, which reads a player's own YAML (an Options Creator export, or a list the bot wrote) into build params. |
| `apMediaPlan.js`           | The JavaScript twin of the world's `plan.py` (units, steps, starting copies, checkpoint minutes, the goal count, and the pool's Wild Tickets, Fast Forwards, Remote Controls, traps and snacks), checked against `test/fixtures/apmedia/plan_cases.json`. |
| `apMediaButtons.js`        | The `apmedia:page:` page buttons (asker only, 30 minutes), the stateless `apmedia:consent:` Accept and `apmedia:decline:` Decline buttons, the `apmedia:unlink:` keep-or-drop question of an unlink (asker only, 10 minutes), the `apmedia:send:` Send to the owner button (the list's builder only, 30 minutes) and the `apmedia:leave:` question before the owner gives up a slot (Give it up and Cancel, or Stop leaving; the asker only, while still the owner, 10 minutes, at most 20). |
| `apworldBuild.js`          | Packs `apworld/plex_media` into a reproducible, store-only `.apworld` zip in memory and checks its manifest; `readApworldManifest` reads an installed copy's manifest without writing anything. |
| `aiGameRecommender.js`     | "Pick a game" AI helper. Uses centralized `getModel()`. Powers `!pickgame`.                                                            |
| `aiCharacterMapper.js`     | Maps gaming/media habits to a D&D class. Uses centralized `getModel()`. Powers `!buildcharacter`.                                      |
| `characterStorage.js`      | Persists character sheets to `data/characters.json`. Used by `!buildcharacter` and `!mysheet`.                                          |
| `compendiumProvider.js`    | Loads `compendium/FightClub5e.xml` on first access; exposes class/spell/item lookups for the D&D commands.                              |
| `voiceClaims.js`           | Which feature holds a guild's voice apart from the music queue: a Hitster game or an audiobook. Each registers a predicate over its own live state (`register(owner, guildId => label \| null)`), so there is no flag to forget to release; `holder(guildId, { ignore })` asks. A predicate that throws counts as free. Same pattern as `channelClaims.js`. |
| `bookModel.js`             | The arithmetic of a book, pure: where an absolute millisecond falls among a work's parts, its chapters, where a bookmark lands after a rebuild (`resolveBookmark`), how the end of a part's stream is read (`classifyPartEnd`), where `/book play` starts (`resumeStart`), the resume rewind, and the speed, sleep and `goto` inputs. Uses the sum of the part durations, never the work's stored `totalMs`. |
| `bookCatalog.js`           | Turns a Plex music listing into the long-form catalog, pure: which tracks are parts of a book or podcast, which work each belongs to, in what order they play, the overrides, the alias match after a rebuild, and the membership index. Works are built from folders on disk first and Plex albums second. `RULES_VERSION` goes up whenever a rule change would build a different catalog from the same listing. |
| `bookCatalogStore.js`      | The current catalog in memory and in `data/book_catalog.json`, plus `data/book_overrides.json`: `readOverrides()`, and `editOverrides(mutator)`, the one writer, for `!book edit` (raw read, refuses a file that does not parse, `.bak` then `.tmp` and a rename). `metadataContext()` gathers the overrides, the lookup cache, the Calibre pointers and the Calibre index; `refreshMetadata()` lays them over the stored works again in milliseconds. Lazy (nothing at require time), atomic `replace()`, `findWorks(text)` (accent-folded, retried without a leading article when nothing matches), `partKeyFor(workId, { trackRatingKey, file })` by identity, and the memoised `index()` of track, album, artist and part-id Sets that the music exclusion reads. No Plex. |
| `bookLibrary.js`           | The Plex side of the catalog: full listing and build (single flight, plus `after: 'current'` to queue exactly one more), the section folders (`meta.roots`), the embedded-tag read with its 45 s budget, chapter probes, the metadata layers applied before `replace()`, the online lookup batch queued after a build, the hourly library signature check, the once-an-hour freshness check from `/book play`, and part-key repair through the track's own ratingKey. Never `/search`. |
| `bookSearch.js`            | Pure helpers for finding a work by what someone typed: accent-folded keys, `namedGroup` (a query naming a whole series or author), `suggest` (the typo fallback behind every "Did you mean"), Damerau-Levenshtein, and `shortKey(id)`, the `~<16 hex>` stand-in for an id too long for a 100-character button id. |
| `bookSections.js`          | The library section (genre) of every work, by the precedence under "Library sections", and `groupBySection` for the landing. |
| `calibreMatch.js`          | Pure: matches a work to a Calibre record (pin, link, read-along pointer, ISBN, title and surname, series, number and author, then likely title overlap), with the series-name trap, the translation guard and the ambiguity rule. |
| `calibreIndex.js`          | The Calibre index: a GET-only copy of the library's records in `data/book_calibre.json`, the matches recomputed after every rebuild, pin and link, the 15-minute check with backoff, and `matchFor`, `metadataFor`, `genreOf` and `readAlongPick` for the other layers. Off unless `audiobookCalibreSort`. |
| `bookLibraryButtons.js`    | The `book:lib:*` menus and buttons of `/book library`: the view memory (8-hex token, 1 h sliding TTL, 500 views), page turns, "Open a section", and the Play menus. |
| `bookTags.js`              | Embedded tags of one sample file per long album (every file of a long-file or interleaved group), for the catalog: `ffmpeg -i` in a child process at Below Normal, at most 2 at once, a 13-key whitelist capped at 300 characters, cached in `data/book_tags.json` by path, size and mtime (failed opens cached too). `read(list, { budgetMs })` never throws and leaves late reads finishing in the background. |
| `bookMetadata.js`          | Which value each displayed field of a work shows and where it came from (`sources`): overrides, author-level overrides, detection, then Calibre and online filling blanks only, with the guarded title case fix. `extrasFor` reads the owner's `genre` and Calibre pin by id, then alias. Pure; never touches an id, alias, folder key or part. |
| `bookLookup.js`            | The opt-in online lookup: Audible's catalog search, one request a second, title and author only, cached in `data/book_lookup.json`. Matches an edition by runtime or a book by series agreement, and only proposes: `compare()` labels each field and `bookMetadata` decides. Off unless `audiobookOnlineLookup`. |
| `bookChapterLabel.js`      | The card's chapter words ("Book 4 · Chapter 7", "Episode 3 of 8", "Part 13 of 31 · Section 1 of 6") from the track or embedded chapter title, through the read-along's own parsers. Pure; the slot numbers `/book chapter` jumps by are unchanged. |
| `longForm.js`              | Keeps catalogued books and podcasts out of music. `enabled()`, `isLongFormTrack/Album/Artist/Entry`, `partition(list)` into `{ music, books }`, the Plex-side exclusion fragment (`plexExclusion()`, `withExclusion(url)`), and the "📚 Also in your books" redirect lines. |
| `bookmarks.js`             | Each listener's place in each work, in `data/book_bookmarks.json` (durable store, hourly `.bak`), and the stats and leaderboard derived from it. `record()` writes only when the place or the listening time moved by a second or more; a failed write keeps memory, flips `healthy()` and records `book-save-failed` once per failure streak. `setSpeed()` changes a saved bookmark's speed alone, written at once: its place, hint and `updatedAt` stay, so the work keeps its turn in `lastInProgress` and `lastSpeed`. The Plex Media trap runner puts a Slow Motion speed back through it on a book nobody is playing. |
| `bookAudio.js`             | The ffmpeg arguments for a book part (input `-ss` before `-i`, reconnect flags, `atempo` off 1x, Ogg Opus out) and the environment with every proxy variable removed. Pure. |
| `partProxy.js`             | Loopback HTTP proxy between ffmpeg and Plex, so the Plex token never appears on a command line. `127.0.0.1`, random port, a 128-bit path secret per boot, GET and HEAD of `/library/parts/...` only, Host header checked. `probe(partKey)` checks a key with a one-byte range request. Started lazily on the first book play. |
| `bookResource.js`          | One part as an `AudioResource`: spawns ffmpeg-static with the cleaned environment, wraps its stdout as `StreamType.OggOpus`, and SIGKILLs it when voice closes the stream. A spawn failure logs, records `book-stream-error`, and ends the stream. |
| `bookEngine.js`            | The audiobook player. `createBookDirector({ client, bot })` returns `bot.books`: one session per guild with its own AudioPlayer and voice join, controls, saves, sleep and chapter timers, the runPlayback gate (`blocksMusic`), the generic-command delegation (`routeGeneric`), the card lifecycle and `shutdown()`. Every dependency is injectable for tests. Three hooks serve the read-along: `onChange(fn)`, `setTextInfo(fn)` and `refreshCard(s)`. See "Audiobooks and podcasts". |
| `bookCard.js`              | The public book card as raw embed and component JSON, rendered from the engine's `view()`. Pure, no discord.js, so a renderer fault cannot reach playback. Shows 📖 Text when `view().text.button` is set, and never any book text. |
| `bookButtons.js`           | The `book:*` button namespace. A control click runs the engine action and answers with `interaction.update`, which acks and edits the card in one call. A stale card (its session id is not the live one) has its buttons stripped. Routes `book:lib:*` to `bookLibraryButtons.js`, and `playFromList` plays a pick from a list for the clicker (deferUpdate, then a private followUp). |
| `epubText.js`              | Pure EPUB to text, no packages: a zip reader that works from a file descriptor and reads only the entries it needs, the OPF, the nav or NCX table of contents, HTML to paragraphs, the DRM gate (font obfuscation passes), sections split at 20,000 words, and the byte-offset index of the cache. Runs only inside the parse child. |
| `epubTextWorker.js`        | The parse child and its queue. Forks itself with `--epub-text-child` and sets the child to Below Normal priority; one parse at a time, single flight per cache base, 120 s timeout. The child writes `<base>.txt`, then `<base>.json` (or `<base>.fail.json`), and sends back counts only. `shutdown()` leaves the queue usable for `!restart`. |
| `readAlongModel.js`        | Pure: chapter keys from track titles, embedded chapter markers and table-of-contents labels, front, body and back matter, the anchor map from audio time to word and back, pages of about 180 words, and the "approximate" labels. |
| `bookTextStore.js`         | The read-along's five small stores in `data/book_text/`: `links.json` (`!book link`), `readers.json` (who has the read-along on), `works.json` (which cache files each work uses), `marks.json` (the sync marks) and `pictures.json` (which PDF analysis each work's pictures come from, and the owner's per-book switch). Looked up by work id, then by alias. |
| `calibreClient.js`         | GET-only client for Calibre's content server: library info, search, book metadata, and a format's download (`downloadFormat`, `/get/<FORMAT>/<id>/<lib>`; `downloadEpub` is its EPUB case) streamed to a file. Answers Digest logins, and Basic ones over https only; refuses redirects and any URL with a login in it, caps a download at 300 MB, and names only `host:port` in its errors. |
| `bookTextSource.js`        | Finds a work's ebook (a link, then the Calibre index's exact match for a work with no pointer, then a Calibre search, then EPUBs beside the audio), converts a MOBI/AZW3-only Calibre record to EPUB through `ebookConvert.js`, fingerprints it, keeps the content-addressed cache, and hands out text handles that read one section at a time. Remembers failures (stable ones until a catalog rebuild or `!book link`, transient ones for 30 s, a conversion timeout for 10 minutes), serves a cached copy while Calibre is closed, re-checks in the background, and runs `!book link` and its report. |
| `ebookConvert.js`          | Calibre's `ebook-convert`: `pickFormat` (which format of a record the read-along reads), `findConverter` (`calibreConvertPath`, else Calibre's install folder, else PATH; a configured path must be a local file named `ebook-convert(.exe)`), and the converter: one conversion at a time for the whole bot, Below Normal, no shell, a 5-minute timeout, `taskkill /T` on timeout and shutdown. |
| `readAlongCard.js`         | Pure: the DM and ephemeral page payloads, the no-text page and the stubs a page turns into. Every payload with book text carries the `bookpage:` row the command log redacts by, and no other payload does. Every payload carries a `files` array and only a page fills it, with its pictures (at most 10 and 8 MB); `stripPictures` is the same page without them. |
| `readAlong.js`             | The pager: one DM page per listener, edited as the narration advances and never skipping a page; the 📖 ephemeral; `!book text` on, off, now and its status reply; the one closed-DMs line per session. Hooks into the engine through `onChange` and `setTextInfo`, and into `bookPictures` through `ensure` on each text open and `onChange`. |
| `readAlongButtons.js`      | The `bookread:<sid>` (📖) and `bookpage:*` buttons. Acknowledges each click at once; 📖 answers the listener, and anyone in the book's voice channel at the time of the click. |
| `bookPictures.js`          | Read-along pictures, the bot's side: checks the text's Calibre record for a PDF, queues one analysis at a time for the whole process, downloads the PDF only when its turn comes, installs what the child wrote, and serves each text's pictures from memory (`forText`). The 🖼 status lines, `!book link`'s pictures report and `pictures:redo`/`off`/`on`, the failure records, the sweep and the 1 GB size cap. Never parses a PDF or renders a page. |
| `bookPicturesWorker.js`    | The pictures queue and its child, built like `epubTextWorker.js`: forks itself with `--book-pictures-child` at Below Normal, one job at a time with align jobs ahead of waiting full ones, single flight per key and text base, killed after 2 minutes without progress or 30 minutes in all (for a book over 500 pages, 5 minutes plus 3 s a page: 55 minutes at 1,000). The child writes the JPGs, `pages.json`, `align-<base>.json` and `index.json` last, and sends back counts only. |
| `bookPicturesScan.js`      | Child only: `pdftotext -bbox-layout` once, then each page rendered once by `pdftoppm` to PPM on stdout, scored for art on a 110 px box average, and its picture encoded by ffmpeg-static from stdin (cropped, whole, or two facing pages tiled into one spread). Also the scan's folio offset, for printed page numbers, and the failure codes, `crash` among them when more than a few pages or pictures are lost. |
| `bookPicturesAlign.js`     | Pure, child only: OCR words in column reading order, the ebook's words numbered as the pager numbers them, n-gram votes, a DP that places each printed page on the text and a pass that puts back pages it left out beside a gap, and each picture's word and fallback word. |
| `pdfTools.js`              | Finds Calibre's poppler `pdftotext` and `pdftoppm` (beside `ebook-convert`, then Calibre's install folders, then PATH; both must answer `-v` as Poppler, and a tool that gave no answer is asked again a minute later) and ffmpeg-static, and runs one tool call: argument array, no shell, stdout capped, stderr dropped, a timeout kills the tree. |
| `processPriority.js`       | Sets the bot process to `above_normal` (default) or `normal` priority from `config.processPriority`, and again whenever `/config` changes it. Never throws; a refused raise warns once. |
| `discordRetry.js`          | The Client's `rest` options: a `makeRequest` that holds a Discord REST request while discord.com cannot be reached and sends it once it can, with a 30 s attempt window. See "Discord sends through a connection drop". |
| `voiceHealth.js`           | The opt-in voice-health sampler behind `!voicehealth`: per-packet send gaps, source underruns, connection and networking changes, event-loop delay, CPU, memory and GC, rolled into one record per active minute in `data/logs/voice-<date>.jsonl`. Every hook returns on its first line while `config.voiceHealthEnabled` is off. |
| `voiceHealthFormat.js`     | Renders a `voiceHealth.snapshot()` as one Discord message inside 2,000 characters, dropping the oldest minutes first. |

---

## Configuration

Three files in `config/`. The two with secrets are **gitignored**; templates are committed as `.example.js`.

| File                   | Tracked? | What it holds                                                              |
| ---------------------- | -------- | -------------------------------------------------------------------------- |
| `config/config.js`     | yes      | Feature flags + display strings: `commandPrefix`, `listenChannel`, `playlistsDir`, `serverName`, `ownerId`, `launchRoleId`, `playniteEnabled`, `tautulliEnabled` + `tautulliApiKey` + `tautulliUrl`, `language`, `youtube_quality`, the broadcast block (`broadcastChannelId`, `eventServerEnabled`, `eventServerPort`, `eventServerToken`, `broadcastKometa`, `broadcastGameLaunch`), `archipelagoEnabled` + `archipelagoBatchSeconds`, `archipelagoInstallDir` + `archipelagoPython` for `!ap next`, the audiobook settings (online lookup and `audiobookCalibreSort` included), the nine read-along settings (five of them for Calibre), the two voice settings and the thirteen Plex Media settings (tables below; `apMediaAutoskip`, `apMediaSendToOwner`, `apMediaPlexControl` and `apMediaPlexOwnPlayers` have no `/config` row). |
| `config/keys.js`       | **no**   | `botToken` (Discord) + `geminiApiKey` (Gemini). Copy from `keys.example.js`. |
| `config/plex.js`       | **no**   | Plex `hostname`, `port`, `https`, `token` (the bot's default user), `homeOwnerToken` (optional: `!playlist plex-copy`, `plex-list` and `plex-play` across accounts, and Plex Media's history reads, Plex playlists and Plex control), `managedUser`, `options`. Copy from `plex.example.js`. |

The boot health check validates the critical keys in `config.js` (`commandPrefix`, `language`, `serverName`, `playlistsDir`) and prints a loud warning if any are missing.

**Runtime overrides.** `config/config.js` defines its values as a `defaults` object, then merges
`data/config.overrides.json` (if present) over them on load, applying only keys that already
exist in `defaults`. That overrides file is written by the `/config` wizard (`helpers/configStore.js`).
Because `bot.config` is the *same* object as `require('config/config.js')` and consumers read
`config.X` at call time, the wizard mutating that object takes effect live for most settings; the
JSON file makes the change durable across restarts. A missing/malformed overrides file is ignored.

**Audiobook settings** (`/config` → Audiobooks). All apply live, and every consumer reads them
with a code fallback (15 s saves, 10 minutes idle, 10 s rewind, speed 1), so a missing or
out-of-range value cannot break playback.

| Key | Type | Default | What it does |
| --- | ---- | ------- | ------------ |
| `audiobooksEnabled` | bool | `false` | Turns `/book` on. Off, every subcommand answers "Audiobooks are turned off…", nothing reads the library and the loopback proxy never opens. Read at call time, so turning it on needs no restart. |
| `audiobooksExcludeFromMusic` | bool | `true` | Keeps catalogued books and podcast episodes out of music once a catalog exists. Turning `audiobooksEnabled` off does not let books back into music; only this does. |
| `audiobookSaveSeconds` | int 5–300 | `15` | Bookmark save interval while playing. The most a crash or hard kill can lose. |
| `audiobookDefaultSpeed` | choice `0.75` `0.9` `1` `1.1` `1.25` `1.5` `1.75` `2` | `'1'` | Speed for a listener's first book; after that each listener keeps their last speed. Stored as a string because it is a menu choice. |
| `audiobookIdleLeaveMinutes` | int 1–180 | `10` | How long a paused or abandoned book keeps the voice channel. |
| `audiobookResumeRewindSeconds` | int 0–120 | `10` | Rewind on resume after more than 5 minutes away, three times this after a day. 0 resumes exactly. |
| `audiobookOnlineLookup` | bool | `false` | After each catalog rebuild, ask Audible's unofficial catalog search for every eligible book's series, number, narrators and publisher, sending the title and author only. The answers fill blanks and nothing else. The panel shows a warning line saying what is sent. Read on every call. See "Online lookup". |
| `audiobookLookupRegion` | choice `us` `ca` `uk` `au` `fr` `de` `jp` `it` `in` `es` | `'us'` | Which Audible store to ask (`api.audible.<tld>`), which also sets the language a candidate must be in. Changing it changes every work's query key, so the next batch asks again. |
| `audiobookCalibreSort` | bool | `false` | The Calibre index ("Sort and fill details from Calibre"): match every audiobook to a Calibre record for its section and blank details, and `!book calibre`. Needs `calibreUrl` too. Read on every call; the 15-minute check returns early while it is off. See "The Calibre index". |
| `audiobookControls` | choice `started` `voice` `listener` `everyone` | `'started'` | Who besides the listener may use a book card's buttons and the gated `!book` commands. Read on every click; a blank or unknown value reads as `started`. See "Permissions" under "The engine". |

**Read-along settings.** The first four are under `/config` → Audiobooks, the five Calibre ones
under Integrations. All are read at call time, and the Calibre client is rebuilt whenever any of
the four Calibre server values changes, so none needs a restart. Where `ebook-convert` is, is
remembered for a minute per `calibreConvertPath` value, since a card render asks on every redraw.

| Key | Type | Default | What it does |
| --- | ---- | ------- | ------------ |
| `audiobookTextEnabled` | bool | `true` | `!book text`, `!book link` and the card's 📖. Nothing is downloaded or parsed until someone uses it; the only background work is the read-only probe when a book starts (a Calibre search and a folder listing). Off: the commands refuse, no card shows 📖, and an open DM page says so on its next event. |
| `audiobookTextSidecars` | bool | `true` | Also look for `.epub` files in the folders that hold a book's audio. |
| `audiobookTextConvert` | bool | `true` | Convert a Calibre record with no EPUB but a MOBI, AZW3 or similar to EPUB on its first open. Off: no new conversion, such a record shows no 📖 and the replies say why; a text converted earlier still opens from the cache. |
| `audiobookTextPictures` | bool | `false` | Pictures from a scanned PDF on the same Calibre record as the text, on the DM page and the 📖 page. Read at call time; turning it off cancels a running analysis and clears the pictures from open DM pages at once (a 📖 page on its next click), and turning it on serves analyses kept from before without reading the PDF again. See "Pictures from a scanned PDF". |
| `calibreUrl` | string | `'http://127.0.0.1:8080'` | Calibre's content server. Blank turns Calibre off. Must be http(s); a URL with a login in it is refused by `/config` and again by the client, and the refusal never repeats the value. |
| `calibreLibraryId` | string | `''` | Blank uses the server's default library (`/ajax/library-info`). |
| `calibreUsername` | string | `''` | Only when Calibre's "Require username and password" is on. |
| `calibrePassword` | string, secret | `''` | Masked in `/config` like `tautulliApiKey`, and redacted from both logs when it has 8 characters or more. |
| `calibreConvertPath` | string | `''` | Calibre's `ebook-convert`. Blank finds it in `Program Files\Calibre2` (or `Calibre`) or on PATH. A set value must be a local file named `ebook-convert` or `ebook-convert.exe`; a `\\host\share` path is refused before any file access, so Windows never sends the bot account's NTLM hash to that host. |

**Voice settings** (`/config` → Voice). Both apply at once through `configStore.onChange`.

| Key | Type | Default | What it does |
| --- | ---- | ------- | ------------ |
| `processPriority` | choice `above_normal` `normal` | `above_normal` | Priority of the bot process. ffmpeg children stay at normal either way. |
| `voiceHealthEnabled` | bool | `false` | The per-minute voice-health log and `!voicehealth`. |

The constants behind the audiobook engine are code, not settings: the 5 s natural-end slack, 1 s
retry, three early ends in 2 minutes before parking, the 20 s Buffering watchdog, the proxy's 15 s
header timeout and 5 s probe timeout, the hourly library check and bookmark backup, the 120 s
"Mark finished" window, the 24 h catalog age, the 120 s card refresh, 1.5 s card-edit coalescing
and the 30 s gate-explanation limit. So are the read-along's: 180-word pages of at most 1,400
characters, 12 s between page turns, 1.5 s jump coalescing, 1.5 s before a DM says "Preparing",
the 30 s transient memo, the 10-minute background re-check, the 120 s parse timeout, and the
300 MB EPUB limit.

**Plex Media settings** (`/config` → AP Media). All apply live: `apMediaGame` subscribes to
`configStore.onChange`, so `apMediaEnabled` starts or halts the world (off puts each Slow Motion
speed still pending back first), the two intervals re-arm the watcher, `apMediaTraps` and
`apMediaVoiceTraps` run the trap sweep at once, and the other four are read each time they are
used. None is named `archipelago*`: the monitor re-applies its whole configuration on every save
of one of those.

| Key | Type | Default | What it does |
| --- | ---- | ------- | ------------ |
| `apMediaEnabled` | bool | `false` | Turns `/apmedia` and the world on. Needs `archipelagoEnabled` too, since every slot connects through a watched room; while that is off the health line says so. Turned off, it puts every Slow Motion speed still pending back at once, with no line, before the world halts (`speedsBackForOff`). A `!restart` leaves them, and its start hands them back to the runner. |
| `apMediaChannelId` | snowflake or blank | `''` | Where credit lines, the welcome and notices post. Blank posts in each watch's own channel. |
| `apMediaHistorySeconds` | int 30–86400 | `120` | Seconds between reads of the consented accounts' Plex history. |
| `apMediaSessionSeconds` | int 5–86400 | `15` | Seconds between reads of live Plex sessions, which earn checkpoints while a title plays. |
| `apMediaVoiceCredit` | bool | `true` | Credit music the bot plays in voice (`apMediaVoice`). The bot's audiobooks are credited either way: `apMediaBooks` does not read it. |
| `apMediaAnnounce` | choice `completions` `all` `off` | `'completions'` | `completions` posts a title finished, banked or unlocked; `all` adds a line for credit that finishes nothing; `off` posts no credit line and no welcome. Notices post in every mode. |
| `apMediaTraps` | bool | `true` | The traps a world 0.3.0 seed sends. Off: each one that arrives fizzles with a line naming the switch, and the sweep ends every hold (its checks sent), fizzles the traps waiting for a listen (the one the runner has in hand waits for its answer) and puts a Slow Motion speed back. |
| `apMediaVoiceTraps` | bool | `true` | The five voice and book traps, which everyone in the bot's voice channel hears. Off: the same for those five alone; Buffering and Rights Expired still hold. |
| `apMediaTrapClips` | string, at most 200 characters | `''` | The Plex playlist, by title or ratingKey, whose audio tracks of 3 minutes or less Commercial Break splices after the current track. Blank: a 30 s pause instead. |

`apMediaAutoskip` (bool, `true`) is the tenth, in `config/config.js` alone: the autoskip of
locked playlist songs in voice ("Locked playlist songs in voice"). It has no `/config` row, since
the panel's worst case measures 5,986 of Discord's 6,000 characters, and it stays out of
`contracts.SETTINGS`, whose every key `test/apMediaConfig.test.js` holds to a row. `lockedFor`
reads it at each check, but only `data/config.overrides.json` changes it, read when the process
starts. False: nothing is skipped, and a locked song plays and counts as any locked title's play
does.

`apMediaSendToOwner` (bool, `true`) is the eleventh, kept the same way: the Send to the owner button
under a player's own `/apmedia yaml` reply ("Send to the owner" under "`/apmedia` and its
buttons"). `yaml.js` reads it for each reply and `apMediaButtons.js` for each press, as
`config.apMediaSendToOwner !== false`. False: no reply carries the button, and a list already held
sends nothing.

`apMediaPlexControl` (bool, `true`) is the twelfth and `apMediaPlexOwnPlayers` (array, `[]`) the
thirteenth, kept the same way ("Plex control" under "Plex Media world (Archipelago)"). The game
reads both at each use: `plexOn()` takes `apMediaPlexControl !== false` as the kill switch of the
`control` and `stops` switches, and `ownSessions()` takes `apMediaPlexOwnPlayers` as the
machineIdentifiers of the players on Plex account 1 that a trap or a death may reach, none while it
is empty. False: traps and deaths act on the bot's voice and audiobooks alone, and every slot's
switches stay as they are.

The watcher clamps both intervals to a day too (`MAX_POLL_S`), because Node runs a timer set past
about 24.8 days after 1 ms. The constants are code: the 7-day history window, 10 tries before a
failing history row is given up, the 2.5x-plus-20 s session bound, the 85% voice line, the 10 s
book span poll and the 60 s finish poll, the 5-minute hold of unposted lines, and the 7-day expiry
of an Accept button. So are the traps': Buffering's 15 minutes a time, up to 60, Rights Expired's
45 minutes, the 12 hours a trap waits for a listen (20 waiting at most), two traps a batch, the
10 minutes a strict Fast Forward counts as heard, the 30 s and 60 s pauses, 0.75x for 10 minutes,
the 3-minute clip cap with 200 playlist rows read, the 15 s clip check, and the minute tick.

---

## Data & state

All persistent runtime state lives under `data/`. The directory is created if missing (the `.gitkeep` keeps it present even when empty).

| File                              | Written by                          |
| --------------------------------- | ----------------------------------- |
| `data/playtime_stats.json`        | (gaming tracker — feeds `!profile`) |
| `data/character_sheets.json`      | `commands/profile.js`               |
| `data/characters.json`            | `helpers/characterStorage.js` (used by `!buildcharacter`/`!mysheet`) |
| `data/plex_requests.json`         | `commands/request.js`               |
| `data/inferred_tags.json`         | `helpers/tagSidecar.js` (approved inferred tags + pending proposals + tuning; documented, stable shape for use outside the bot) |
| `data/inferred_tags.export.json`  | `commands/tags.js` (`/tags export` — portable copy including file paths) |
| `data/recent_picks.json`          | `helpers/recentPicks.js`            |
| `data/logs/bot-<date>.log`        | `helpers/logger.js` (console mirror) |
| `data/logs/commands-<date>.jsonl` | `helpers/commandLog.js` (invocations, outcomes, outputs) |
| `data/hitster_stats.json`         | `commands/hitster.js`               |
| `data/trivia_leaderboard.json`    | `commands/trivia.js`                |
| `data/badplot_leaderboard.json`   | `commands/badplot.js`               |
| `data/castingcouch_leaderboard.json` | `commands/castingcouch.js`       |
| `data/bard_leaderboard.json`      | `commands/quotethebard.js`          |
| `data/rumor_leaderboard.json`     | `commands/rumor.js`                 |
| `data/reviewbomb_leaderboard.json` | `commands/reviewbomb.js`           |
| `data/survival_<category>_leaderboard.json` | `commands/releasesurvival.js` |
| `data/archipelago_watches.json`   | `helpers/archipelagoMonitor.js`     |
| `data/archipelago_claims.json`    | `helpers/archipelagoClaims.js`      |
| `data/archipelago_goals.json`     | `helpers/archipelagoGoals.js`       |
| `data/archipelago_roles.json`     | `helpers/archipelagoRoles.js`       |
| `data/archipelago_catchup.json`   | `helpers/archipelagoCatchup.js`     |
| `data/archipelago_next.json`      | `helpers/archipelagoNextPrefs.js`   |
| `data/archipelago_releases.json`  | `helpers/archipelagoReleases.js` (the slots each watch heard released, per seed; durable, with an hourly `.bak`) |
| `data/archipelago/datapackage/*.json` | `helpers/archipelagoData.js`    |
| `data/apmedia_slots.json`         | `helpers/apMediaStore.js` (Plex Media slot bindings with their unsent, banked and held checks, their item and trap state, the checks each slot earned itself, a polite exit under way and the ids of its Plex playlists; durable, with an hourly `.bak`) |
| `data/apmedia_accounts.json`      | `helpers/apMediaStore.js` (Discord user to Plex account links and their consent; durable, with an hourly `.bak`) |
| `data/apmedia_marks.json`         | `helpers/apMediaStore.js` (per Plex account, the history rows already read) |
| `data/apmedia_archive.json`       | `helpers/apMediaStore.js` (the progress an unlink kept, by seed, slot and Discord user, for 30 days; durable, with an hourly `.bak`) |
| `data/archipelago/apmedia/<seed>/<slot>.json` | `helpers/apMediaStore.js` (each bound slot's slot_data, written once) |
| `data/kometa_theater.json`        | `helpers/kometaTheater.js` (personas + the `seen` set, keyed `library::collection`) |
| `data/kometa_theater_queue.json`  | `helpers/kometaTheater.js` (rendered-but-unposted transmissions) |
| `data/kometa_theater_tail.json`   | `helpers/kometaTheater.js` (log byte offset + whether a session was open) |
| `data/book_catalog.json`          | `helpers/bookCatalogStore.js` (the audiobook and podcast catalog built from the Plex music library: works, parts, file names, Plex keys, rejected folders, the chapter cache and the membership index; about 340 KB on a 21-work library; rebuilt from Plex whenever it is missing or damaged) |
| `data/book_bookmarks.json`        | `helpers/bookmarks.js` (each listener's place, speed and listening time per work, keyed `<discordUserId>::<workId>`) |
| `data/book_bookmarks.json.bak`    | `helpers/jsonStore.js` (hourly copy of the bookmarks, written only from a file that decodes; loaded in place of a damaged main file) |
| `data/book_overrides.json`        | **You**, by hand or through `!book edit`: catalog corrections. Read by `helpers/bookCatalogStore.js` `readOverrides()`; written only by its `editOverrides()`, which refuses a file that does not parse. Format under "Audiobooks and podcasts". |
| `data/book_overrides.json.bak`    | `helpers/bookCatalogStore.js` (`editOverrides()`: the text from just before the latest `!book edit` write; one copy, overwritten each time. A `.tmp` beside it exists only during a write) |
| `data/book_tags.json`             | `helpers/bookTags.js` (the embedded tags of each sampled audiobook file, keyed `<lower-cased path>\|<size>\|<mtime>`, plus `{ failed: true }` entries for files ffmpeg could not open; entries unseen for 30 days are pruned) |
| `data/book_lookup.json`           | `helpers/bookLookup.js` (the online lookup's answer per work id: query key, outcome, the picked factual fields, fetch time; only while `audiobookOnlineLookup` has been on) |
| `data/book_calibre.json`          | `helpers/calibreIndex.js` (the Calibre index: library id, change token, fetch and check times, a slim copy of every record, and each work's match with the record's uuid; only while `audiobookCalibreSort` has been on. A `.tmp` beside it exists only during a write) |
| `data/logs/voice-<date>.jsonl`    | `helpers/voiceHealth.js` (only while `voiceHealthEnabled` is on) |
| `data/book_text/cache/<base>.txt`, `.json` | `helpers/epubTextWorker.js` (the parse child): an ebook's extracted text and its section index, named by a hash of the source fingerprint. Read by `helpers/bookTextSource.js`, whose start-up sweep deletes files no work points at |
| `data/book_text/cache/<base>.fail.json` | `helpers/epubTextWorker.js` (an ebook that could not be read: DRM, damaged, too large; deleted after 30 days or by `!book link`) |
| `data/book_text/cache/<base>.download.tmp` | `helpers/calibreClient.js` (a Calibre download in flight, deleted after its parse) |
| `data/book_text/links.json`       | `helpers/bookTextStore.js` (`!book link`: work id to Calibre id, EPUB path or off) |
| `data/book_text/readers.json`     | `helpers/bookTextStore.js` (the per-user read-along preference: who ran `!book text on`, by Discord user id, kept across books and restarts until `!book text off`) |
| `data/book_text/works.json`       | `helpers/bookTextStore.js` (which cache files each work uses, and the source they came from) |
| `data/book_text/marks.json`       | `helpers/bookTextStore.js` (the read-along's sync marks set with 📌, by work id: audio time, word index, text version, Discord user id and time; no book text) |
| `data/book_text/pictures.json`    | `helpers/bookTextStore.js` (read-along pictures, by work id: `{ key, base, pdf: { libraryId, id, uuid, size, mtime, fingerprint }, count, at, usedAt, off, offBy, offAt, redo? }`, never the PDF's path. A pointer with `off` and a null key keeps the owner's switch for a book with no analysis; after a failed alignment it still names its key, with `count` 0, so the sweep keeps `pages.json` for the next text. `redo` is the key of an analysis another work shows that `pictures:redo` still has to read again: it outlives a restart, and goes once that read is in or has failed for good) |
| `data/book_text/pictures/<key>/`  | `helpers/bookPicturesWorker.js` (the PDF child): one PDF's analysis. `index.json` (the picture list and the scan's folio offset, written last, so it marks a complete folder), `pages.json` (each printed page's word hashes and art boxes, no readable text), the JPGs (`p022.jpg`, `p062-063.jpg` for a spread), and per text an `align-<base>.json` (each picture's word, plus a fallback word for one placed off its own page) or `align-<base>.fail.json`. `helpers/bookPictures.js`'s sweep removes a key no pointer names and align files of bases nothing names; its 1 GB cap removes whole keys, least recently used first, never one used in the last hour |
| `data/book_text/pictures/<key>.fail.json` | `helpers/bookPictures.js` (a PDF that gives no pictures: encrypted, damaged, no text layer, over 1,000 pages or 300 MB, or failed 3 times; or the strikes of an analysis that hung, crashed or hit a disk error. Deleted after 30 days, by `pictures:redo`, or once the key is read whole) |
| `data/book_text/pictures/<key>.work/` | `helpers/bookPictures.js` (an analysis in flight: the downloaded `book.pdf` and the child's `out/`. Deleted when the job ends, whatever the result. After a killed bot the sweep deletes it, and the sweep runs before an instance's first picture load or job, so only once a text opens with `audiobookTextPictures` on; until then the PDF stays here) |
| `data/book_text/pictures/<key>.old/` | `helpers/bookPictures.js` (the analysis a new one of the same PDF replaces, for the moment between two renames, as when `pictures:redo` runs on a key another work shows. After a crash in that moment the sweep moves it back to `<key>/` when a pointer names the key and `<key>/` is missing, and deletes it otherwise) |

The catalog, bookmarks, bookmark `.bak`, overrides (with its `.bak` and `.tmp`), tag cache,
lookup cache and Calibre index (with its `.tmp`) files are gitignored, each on its own line: the bookmarks are keyed by Discord user
id, the tag cache by local file paths, and the rest describe your library. `data/book_text/` is gitignored as a
whole: it holds text extracted from your own ebooks, pictures from your own PDFs, user ids and local paths. Each has an env
override, which the tests set to a pid-suffixed temp path before the first require:

| Env var | Default path |
| ------- | ------------ |
| `PLEXBOT_BOOK_CATALOG_FILE` | `data/book_catalog.json` |
| `PLEXBOT_BOOK_BOOKMARKS_FILE` | `data/book_bookmarks.json` (the backup is always `<that>.bak`) |
| `PLEXBOT_BOOK_OVERRIDES_FILE` | `data/book_overrides.json` (the backup and temp file are always `<that>.bak` and `<that>.tmp`) |
| `PLEXBOT_BOOK_TAGS_FILE` | `data/book_tags.json` |
| `PLEXBOT_BOOK_LOOKUP_FILE` | `data/book_lookup.json` |
| `PLEXBOT_BOOK_CALIBRE_FILE` | `data/book_calibre.json`. Under the test runner without it, the default Calibre index is off and arms no timer. |
| `PLEXBOT_BOOK_TEXT_DIR` | `data/book_text` (the cache goes in its `cache/` folder, the read-along pictures in `pictures/`) |
| `PLEXBOT_BOOK_TEXT_LINKS_FILE` | `data/book_text/links.json` |
| `PLEXBOT_BOOK_TEXT_READERS_FILE` | `data/book_text/readers.json` |
| `PLEXBOT_BOOK_TEXT_WORKS_FILE` | `data/book_text/works.json` |
| `PLEXBOT_BOOK_TEXT_MARKS_FILE` | `data/book_text/marks.json` |
| `PLEXBOT_BOOK_PICTURES_FILE` | `data/book_text/pictures.json` |

Under the test runner without its env var, each book store is memory-only and the overrides
file is never read or written (`editOverrides` answers "off limits"), the same rule as every other `jsonStore` store, so the bot tests (`app/bot.js`
now asks the catalog whether a track is a book) never see the real catalog or the real overrides.
The read-along's text source goes further: under the runner without `PLEXBOT_BOOK_TEXT_DIR` it
refuses to read or write any cache at all and reports the read-along as off, and the pictures
module (`helpers/bookPictures.js`) serves nothing and starts nothing.
Outside the runner the stores write to their real
paths, so an ad-hoc `node -e` check against them should set the env vars first.

Custom user playlists are separate — they live in `playlists/<name>.playlist` (gitignored). On-disk shape uses legacy French keys (`musiques`, `nom`, `titre`, `artiste`, `cle`) for backward compatibility with older playlist files; code reads/writes them using English variable names internally.

### Slash commands

The bot supports both `!`-prefix and `/`-slash invocations for the same commands. Both paths dispatch through the same `plexCommands` map. The slash path is opt-in per command: any command that declares a `slash` block in its export becomes reachable via `/name`, while commands without one stay prefix-only.

**Per-command shape:**

```js
module.exports = {
    name: 'play',
    command: {
        usage: '<song>',
        description: 'Add a song to the queue',     // prefix help text
        slash: {                                    // optional — opt-in slash registration
            description: 'Add a song to the queue', // 1-100 chars, shown in Discord's UI
            options: [
                { name: 'song', type: 'STRING', description: 'Song name', required: false }
            ]
        },
        process: async function(bot, client, message, query) { ... }
    }
};
```

For subcommand patterns (e.g. `/playlist create`, `/playlist play`), use `subcommands` instead of `options`:

```js
slash: {
    description: 'Manage custom playlists',
    subcommands: [
        { name: 'create', description: 'Create a new playlist',
          options: [{ name: 'name', type: 'STRING', required: true, description: '...' }] },
        ...
    ]
}
```

**Boot-time registration.** On `clientReady`, `app/music.js` calls `slashRegistry.registerAll(client, plexCommands)`. The helper:
1. Walks the loaded commands, dedupes aliases by object identity, validates names against Discord's `^[\w-]{1,32}$` rule.
2. Builds Discord's `ApplicationCommand` JSON for each (mapping string type names like `'STRING'` to the numeric enum values discord.js expects).
3. If `config.testGuildId` is set, registers via `guild.commands.set()` (instant). Otherwise registers globally via `client.application.commands.set()` (up to 1 hour to propagate). Use the test-guild path during development to avoid the wait.

**Dispatch.** `app/music.js`'s `interactionCreate` handler:
1. Filters to chat-input commands only.
2. Looks up the command in `plexCommands` and confirms it has a `slash` block.
3. Calls `interaction.deferReply()` immediately (Discord's 3-second acknowledgement window). A command may set `slash.ephemeral: true` to defer privately (`flags: MessageFlags.Ephemeral`), which `/config` uses so the settings panel is only visible to the owner who ran it. `slash.ephemeral` may also be a function of the interaction: `/book` is private for every subcommand except `leaderboard`. A function that throws counts as public. The same value is used for the defer and for the failed-defer fallback.
4. Builds a `query` string from the interaction's options, in the same shape the prefix dispatcher produces (so the existing parser code in each command works).
5. Wraps the interaction in `interactionAdapter.adaptInteraction()` → a Message-shaped facade.

**When the defer fails there is no interaction left to answer with.** Its token is dead, so Discord shows the user a bare "This interaction failed", which reads like the command broke rather than that it never started. `helpers/interactionFallback.js` posts an ordinary channel message instead, and that is the only route left.

A `10062 Unknown interaction` on a *fast* defer means the event reached the bot already expired, not that the bot was slow: one measured case answered in 261 ms against the 3000 ms budget, with the bot idle for the seven minutes before it. A gateway resume replaying a queued interaction is the usual reason, so that case says to run it again. Any other failure reports its own reason instead. Neither message echoes the command arguments, because slash options are private to whoever ran the command and this reply is public.
6. Calls `cmd.process(bot, client, fakeMessage, query)` — same signature the prefix dispatcher uses.

**The adapter contract** (`helpers/interactionAdapter.js`): `message.content` is rebuilt in prefix form (`!name args`) rather than set to the bare argument string, because several commands parse arguments as `content.split(' ').slice(1)` and would otherwise lose the first one. The first call to `message.reply(...)` or `message.channel.send(...)` routes through `interaction.editReply(...)`, which appears in chat as the bot's response to the slash command. Subsequent calls go through the real `interaction.channel.send(...)`. That means commands like `!trivia` (which post a "Loading..." status, then edit it, then post game messages) work unchanged: the initial `channel.send` becomes the slash command's primary response, then the game's follow-up messages are normal channel posts.

**Coverage:** every command in `commands/` declares a `slash` block. The loader picks up 57 command entries (54 files plus the `playlist.js/`, `book.js/` and `apmedia.js/` directories) and logs `Loaded 57 commands (4 aliases)`; the aliases `?`, `plextest`, `archipelago` and `books` are prefix-only, so 57 slash commands register. Subcommand sets include `/playlist`, `/request`, `/hitster`, `/library`, `/list`, `/tags`, `/ap`, `/apmedia`, `/book`, `/voicehealth` and the game commands. `npm run check:slash` validates the whole set against Discord's rules without booting the bot: 57 commands and 38,035 bytes of registration payload, measured 2026-12-08 after `/ap` gained `trackerhide` (DeathLink, TrapLink and Plex control added no slash option). The largest is `/apmedia` at 3,719 of 4,000 characters with 17 subcommands. The run prints only the largest; `commandChars` over `buildSpec` on the same tree gives `/ap` 3,168 with 24 subcommands and `/book` 2,917 with 24. `test/validateSlash.test.js` warns early when `/book` reaches 3,100, well inside Discord's 4,000.

`scripts/validate-slash.js` exports `validate(commands)` so its rules are tested (`test/validateSlash.test.js`). Beyond names, descriptions, option counts and required-before-optional, it checks:

- **Choice values match their option's type.** A STRING option needs string values of 1–100 characters, INTEGER needs integers, NUMBER finite numbers, and every choice name is 1–100 characters. Discord rejects the whole registration payload over one bad choice, and the earlier validator only checked that a value was present, so `/book speed` declared with numeric values on its STRING `rate` option would have passed `check:slash` and taken every `/command` down with it.
- **The 4,000-character budget per command**, which Discord counts across names, descriptions and choices.
- **Choices and autocomplete only on STRING, INTEGER or NUMBER.**

**Option conventions.** Two beyond plain options:
- `flag: '-r'` on a BOOLEAN emits a literal token into the query string when true, so the `!`-prefix parser sees the argument shape it already understands (`/playlist play shuffle:True` → `play <name> -r`).
- `omitFromQuery: true` keeps an option out of the query string entirely, for commands that read it straight off the interaction — `/vibe`'s `ttrpg:` boolean does this.

**The trap.** A command that refuses to run without an argument must declare that argument as an option. This has shipped twice: the parser demanded input the slash spec gave no way to supply, so `/x` was permanently unusable while `!x` worked fine. `npm run check:slash` warns about exactly this case.

---

### Plex multi-account auth

The bot ships with a two-token model:

- **`plexConfig.token`**: the user the bot *acts as* by default. Used for library reads, audio playback, queue ownership. Recommended setup: create a PIN-less Plex Home managed user dedicated to the bot ("BotAccount" or similar), sign in as them once, and grab their token. This keeps the bot's watch history isolated and avoids contaminating the owner account.
- **`plexConfig.homeOwnerToken`**: your Plex Home OWNER token. Optional. Used by `helpers/plexHome.js` when an explicit cross-account command is invoked, and by the Plex Media world, which reads Plex history with it (with `token` while it is blank) and writes the Plex playlists a slot turns on with `/apmedia switch playlists on`, and sends Plex control's player commands and stream stops (`/apmedia switch control on`, `stops on`), with it alone, never with `token`.

Cross-account flow (used by `!playlist plex-copy` and `!playlist plex-list <username>`):

1. User invokes the command in a channel; bot opens a DM with them.
2. Bot calls `GET https://plex.tv/api/v2/home/users` with `homeOwnerToken` to enumerate managed users.
3. Bot asks the user which account they want, then DM-prompts for that user's PIN.
4. Bot calls `POST https://plex.tv/api/v2/home/users/<id>/switch?pin=<pin>` with `homeOwnerToken`. Plex returns a `authToken` scoped to that managed user.
5. Bot constructs a new `PlexAPI` client pointed at the local server, using the switched token.
6. The switched client is cached in memory by `(discordUserId, plexUsername)` for 30 minutes. Subsequent invocations from the same Discord user against the same managed user within that window skip the PIN prompt entirely.

Security shape:
- PINs are **never persisted**. They're prompted via DM, used immediately for the switch call, and dropped from memory after the request completes.
- Switched tokens live **only in process memory**. Process restart clears them.
- The cache is keyed by Discord user, so PIN entry by user A doesn't grant user B implicit access to that managed account.
- Without `homeOwnerToken` configured, cross-account commands degrade gracefully — the bot still works as its default user, the relevant commands just refuse with a clear "feature disabled" message.

### AI clue cache (`data/clues/`)

The AI minigames (`!trivia`, `!badplot`, etc.) cache their generated clues in `data/clues/<slug>-<year>.xml`. One XML file per media item, every minigame's clues for that item collected side-by-side, multiple variants per minigame accumulate over time. Sample:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<media>
  <title>The Matrix</title>
  <year>1999</year>
  <type>movie</type>
  <plexKey>/library/metadata/12345</plexKey>
  <minigames>
    <trivia>
      <variant>
        <generated>2026-05-16T11:45:58.944Z</generated>
        <model>gemini-2.5-flash</model>
        <data>
          <clue1>Vague clue about a guy who learns reality isn't real.</clue1>
          <clue2>Mention Neo learning kung fu via download.</clue2>
          <clue3>Bullet time and a red pill.</clue3>
        </data>
      </variant>
    </trivia>
    <badplot>
      <variant>...</variant>
    </badplot>
  </minigames>
</media>
```

Files are hand-editable. Delete a `<variant>` to retire a clue set; delete the whole file to force fresh generation next time the bot picks that media.

**Randomness contract (important):** the cache lookup runs *after* a minigame independently picks its target via uniform random sampling from the Plex library. The cache never influences which media gets chosen — its only job is to skip the Gemini call when we've already generated clues for that media. Cache-hit and cache-miss media are equally likely to be picked.

Wiring in a command is one block:

```js
const cacheTarget = { title: target.title, year: target.year, type: target.type, plexKey: target.key };
const clues = await clueCache.getOrGenerate(cacheTarget, 'trivia', async () => {
    const aiResult = await model.generateContent(prompt);
    const m = aiResult.response.text().match(/\{[\s\S]*\}/);
    if (!m) throw new Error('Failed to parse AI JSON');
    return JSON.parse(m[0]);
}, DEFAULT_MODEL);
```

If the generator throws (e.g. a malformed Gemini response), nothing is written and the error bubbles up to the existing `handleAIError` flow. Successful generations append a new `<variant>` block; if cache writing itself fails (disk full, permissions), it's logged at WARN but the user's game still proceeds.

---

## In-Discord config wizard (`/config`)

`commands/config.js` is an **owner-only** wizard for editing `config/config.js` from Discord —
no file editing or restart needed for most settings.

- **UI.** An ephemeral panel: an embed of current values grouped by section, a menu to pick a
  section, then a menu of that section's settings. Picking one edits it via a **modal**
  (text/number), **buttons** (on/off), or a small **select** (choice like `youtube_quality`).
  Built with a message component collector + `awaitModalSubmit`, the same self-contained pattern
  as `commands/buildcharacter.js`, so the global `interactionCreate` handler needs no changes.
- **Panel limits.** Discord rejects a select carrying more than 25 options, and a message
  carrying more than 5 action rows, by refusing the whole payload rather than trimming it. Two
  earlier shapes both hit a ceiling: one flat menu died at 26 settings, and a menu per group
  died at the fifth group. The section-then-setting split has no such number, since only one
  group's menu is on screen at a time. `configStore.groupNames()` and `selectPages(group)` do
  the division. The embed above the menus lists every group at once, and discord.js throws on
  an embed field value over 1,024 characters: a 60-character room URL, host and role name took
  the 23-setting Archipelago field to 1,050 and `/config` threw. `configStore.panelFields()`
  carries a group that outgrows one field on into a `<Group> (continued)` field, breaking
  between settings. `test/configStore.test.js` asserts all three limits with every setting at
  its longest rendering (Archipelago measures 1,337 characters unsplit, 991 + 345 split), runs
  the fields through discord.js's own `EmbedBuilder`, and checks that every setting stays
  reachable. `test/apMediaConfig.test.js` checks Discord's 6,000-character total per embed, which
  discord.js leaves to the API: with the AP Media group's nine settings the worst case measures
  5,986 (2026-11-13), 14 under the limit. The three trap settings of that day added 147 to the
  5,839 of 2026-11-12, all of it in the AP Media field (454 characters to 601).
- **Change hook.** `configStore.onChange(fn)` fires after a save is written and applied to the
  live config object. The Archipelago monitor subscribes so a new room, channel or filter takes
  effect on the next batch instead of the next boot. `processPriority.js` and `voiceHealth.js`
  subscribe so a change to either Voice setting applies at once. The audiobook settings need no
  subscription: the engine reads them each time it uses them. `apMediaGame.js` subscribes once per
  process: `apMediaEnabled` starts or halts the Plex Media world (off puts the Slow Motion speeds
  still pending back first), the two Plex poll intervals re-arm its watcher, `apMediaTraps` and
  `apMediaVoiceTraps` run its trap sweep, and any `archipelago*` key re-checks every Plex Media
  slot against its watch.
- **Groups.** General, Access, Integrations, Broadcasts, Archipelago, AP Media, Audiobooks and
  Voice, in that order. AP Media is a group of its own: the Archipelago group already holds 25
  settings, and every save of an `archipelago*` key re-applies the monitor.
- **Schema + persistence** live in `helpers/configStore.js`: the `SETTINGS` list (key, label,
  group, type, `secret`/`restartRequired`/`snowflake` flags, validators), pure `validate` /
  `formatValue`, and `writeOverride` (persists to `data/config.overrides.json` + mutates the
  live config object). See "Runtime overrides" under Configuration.
- **Security.** Owner-gated via `config.ownerId` (bootstrap: if `ownerId` is blank, the first
  caller may set it, then it locks to owner). Secret fields (`tautulliApiKey`,
  `eventServerToken`) are entered through a modal and **never displayed** (shown as `set`/`not set`).
  Tokens in `config/keys.js` / `config/plex.js` are intentionally **out of scope**.
- **Restart-scoped.** `eventServerEnabled` / `eventServerPort` only affect the already-bound
  listener at next boot; the panel labels these `(restart)`.

---

## Broadcasts (Kometa runs + Playnite game launches)

The bot can announce two kinds of on-machine events to a Discord channel. Both arrive by
**push** — the bot exposes a tiny inbound HTTP listener (`helpers/eventServer.js`) that
Kometa and Playnite POST to; the bot never polls.

```
Kometa   --webhook run_end/error-->  POST /kometa          ┐
                                                            ├─ eventServer ─> broadcast.js ─> channel embed
Playnite --"after starting" script-> POST /playnite/start  ┘
```

- **Listener.** Node core `http`, bound to `127.0.0.1` only (never reachable off the box).
  Enabled by `config.eventServerEnabled`; port from `config.eventServerPort` (default 8799).
  If `config.eventServerToken` is set, senders must pass `?token=<it>` or a `401` is returned.
  Body cap 64 KB; malformed JSON → `400`; unknown route → `404`. Listen failures (e.g. port
  in use) are logged and degrade the feature rather than crashing the bot.
- **Routing.** `POST /kometa` → `broadcast.broadcastKometaRun` (which applies the right per-event
  toggle: `config.broadcastKometa` for run summaries, `config.broadcastKometaChanges` for live
  changes); `POST /playnite/start` → `broadcast.broadcastGameLaunch` (gated by
  `config.broadcastGameLaunch`); `GET /health` → `{ ok: true }` for connectivity testing.
  Broadcasts fire-and-forget so a slow/failed Discord send never delays the HTTP response back to
  Kometa/Playnite.
- **Live Kometa changes.** Kometa's `changes` webhook fires once per collection/playlist during a
  run. `broadcastKometaRun` routes those to `buildKometaChangesEmbed` (added/removed titles,
  Radarr/Sonarr "requested for the server" items, collection poster), but only after
  `isNoteworthyChange(payload)` passes — created, has server requests, or grew by at least
  `config.kometaChangesMinAdds` (floored at 1, so pure removals never post). This keeps a big run
  from spamming every tiny tweak.
- **Startup confirmation.** On boot (`clientReady`), `broadcastStartup(client)` posts a "System has
  started" card — listing the event-listener status and which broadcasts are enabled — to a single
  channel (`startupChannelId()`: the general `broadcastChannelId`, else the first configured type
  channel). Gated by `config.broadcastStartup`.
- **Game-launch detection — two independent paths.** (1) The **Playnite script** POSTs to
  `/playnite/start` → `broadcastGameLaunch` (rich card w/ cover art, but only for Playnite-launched
  games). (2) **Discord activity** via `helpers/gamePresence.js` → `broadcastGamePresence` (works
  for any launcher Discord detects, e.g. Steam-direct; needs the privileged Presence Intent + a
  restart). Both post to the game channel; enabling both can double-post a Playnite launch.
- **Embeds.** `helpers/broadcast.js` maps the Kometa webhook JSON (`run_time`,
  `collections_*`, `items_*`, `added_to_radarr/sonarr`; `error`/`run_start` also handled) and
  the Playnite payload (`name`, `source`, `platform`, `cover`) to embeds. Kometa runs post to
  `config.kometaChannelId` and game launches to `config.gameLaunchChannelId`, each falling back
  to `config.broadcastChannelId` when its dedicated channel is blank (`pickChannelId(type)`).
  For game launches, `cover` is an absolute path the Playnite
  script resolves via `$PlayniteApi.Database.GetFullFilePath(...)`; the bot validates it
  (image extension, exists, size cap) and attaches it as the embed thumbnail, falling back to
  a text-only embed otherwise. Everything no-ops (with a one-time WARN) when
  `broadcastChannelId` is blank.

### Host-side setup (`scripts/`)

These are **not** run by the bot — the user runs them once on the host, in the main install dir:

- `start-bot.vbs` — launches `node index.js` hidden (no console), cwd = repo root resolved
  relative to the script, output appended to `bot.log`.
- `install-startup-shortcut.ps1` / `uninstall-startup-shortcut.ps1` — add/remove a shortcut to
  `start-bot.vbs` in the Windows Startup folder so the bot launches at login.
- `playnite-game-start.ps1` — the snippet to paste into Playnite → Settings → Scripts →
  "Execute script after starting a game". POSTs the launched game to `POST /playnite/start`.

Kometa is pointed at the listener from its own `config.yml`:

```yaml
settings:
  webhooks:
    run_end: http://127.0.0.1:8799/kometa?token=YOUR_TOKEN
    error:   http://127.0.0.1:8799/kometa?token=YOUR_TOKEN
    changes: http://127.0.0.1:8799/kometa?token=YOUR_TOKEN
```

### Kometa Theater (`helpers/kometaTheater.js`)

Opt-in "silly mode" (`config.kometaTheaterEnabled`) that narrates a run in-character instead of the
factual change cards. It **replaces** the `changes`/`run_*` cards while on (`broadcastKometaRun`
routes those events into the theater via `onChanges`/`onRunStart`/`onRunEnd`).

- **Hybrid inputs.** Kometa's `changes` webhook only reports *changed* collections, so it can't see
  the ones that pass through unchanged. The theater tails **`meta.log`** for coverage — one clean
  `Finished <Name> Collection` line per collection (incl. unchanged) — and uses the buffered
  `changes` webhooks for the add/remove detail. It also reads the `<Name> Library` section header
  (`parseLibraryHeader`) and the per-collection `N Movies Missing` line (`parseMissing`).
  Correlated by `collectionKey(library, name)`. Two libraries can hold collections of the same
  name, and keying on the name alone made the second library's pass read as the roll call starting
  over. A short grace period before each post lets the webhook arrive.
- **Classification** (`classifyKind(isSeen, hasAdditions)`): unseen **and** gained nothing → garbled
  `buildStaticText` (no Gemini); otherwise it "reports in" — a brand-new collection with items
  introduces itself, an established one just reports (commenting on changes when present).
- **Mood** (`describeCompleteness`): what a collection holds against what its source list wanted
  (the `Processed` count vs the `Missing` count) grades it complete / nearly / patchy / threadbare,
  and that tier goes into the prompt so a full collection sounds smug and a gutted one sounds
  furious. A collection that never built has no held count, so it gets no mood rather than a wrong one.
- **Personas** are per library+collection-name, minted once via a fast model (`config.kometaTheaterModel`
  → `getModel`) and persisted in `data/kometa_theater.json` alongside the `seen` set. The reply's
  JSON is taken with `extractJsonObject`, which scans for the first *balanced* object. A greedy
  `{…}` match spanned into trailing prose and threw once the token budget gave the model room to
  ramble.
  Gemini and Discord failures fall back to templated text; a parse error can't crash the bot.
- **Pacing**: a self-scheduling worker drains one collection every `config.kometaTheaterDelayMs`
  (the deliberate Discord-side slowdown). No cap — bounded by the number of collections processed.
- **Log tailer**: polls the file, handles rotation (`size < offset` → reset), decodes UTF-8 via
  `StringDecoder`, read-only. Its byte offset is persisted to `data/kometa_theater_tail.json` after
  every read, so a restart mid-run **resumes where it stopped**: `postQueue` already survived a
  restart, but the generation queue behind it did not, so seeking to EOF silently dropped every
  collection still to come. A saved position larger than the current file means the log rotated
  while the bot was down → start at byte 0; no saved position at all → seek to EOF as before. The
  file also records whether a session was open, so a resumed run continues the roll call instead of
  re-announcing the opener.

- **Session end**: `run_end` (webhook, or the `Finished … Run` separator) drains the queue and posts
  the sign-off. If Kometa dies without either, a watchdog closes the session after `WATCHDOG_MS` of
  no log movement. Without it `sessionActive` stayed true and swallowed the *next* run's opener.
  Errors are collected by `onError` and appended to the sign-off as a single card, never posted one
  by one: Kometa fires that hook once per config warning too.

**Brittleness (accepted):** depends on Kometa's log wording: `Finished (.+?) Collection`,
`N X Processed M X Added`, `N X Missing`, `<Name> Library`, `Finished … Run`. Each is one isolated
regex that degrades to less detail rather than failing. Kometa 2.4.8 added a `Mapping <Name> Library`
separator that `parseLibraryHeader` must reject, so re-check these after a Kometa upgrade.

---

## Archipelago room monitor

There are two ways to point the bot at a multiworld, and they run side by side.

**From `/config` → Archipelago.** Twenty-five settings live there. Eighteen describe one room: where it is (`archipelagoRoomUrl`, or `archipelagoHost` + `archipelagoPort`), which slot to observe from, its password, which channel the log goes to, the seven category filters, and five display toggles (progression sends only, hiding sends to finished slots, counting fully-checked slots as finished, colour, markers). Four of those toggles also set the starting value for a room added with `!ap watch`. The other seven are shared by every watch: `archipelagoEnabled`, the batch window, the tracker poll interval, the two role settings, and the two that let `!ap next` rebuild a seed's logic (`archipelagoInstallDir`, `archipelagoPython`; see "Suggesting what to check next"). While `archipelagoEnabled` is on, saving any Archipelago setting re-applies the configured room with no restart, and `syncConfigWatch()` below decides whether that costs a reconnect. The tracker poll interval is the exception: a watch reads it once, when its poll starts, so a saved value reaches a running watch only after that watch is restarted (a changed room, slot, password or DeathLink setting), its inference is toggled, or the bot restarts.

**From `!ap watch <room url|host:port> <slot name>`,** which binds a room to the channel the command was run in and persists it to the watch file.

Off by default either way: `archipelagoEnabled` gates both.

### The configured room

The config-defined room holds the reserved watch id `0` and is marked `managed`. Three consequences:

- It is **never written to `data/archipelago_watches.json`**. It is derived from config on every change, so a stored copy would go stale the moment a setting moved. `!ap watch` rooms number from 1 and cannot collide with it.
- `!ap unwatch 0`, `filter`, `password` and `progression` **refuse** and point at `/config`, because the next config change would silently undo them.
- It only exists once `archipelagoChannelId`, a target, and `archipelagoSlot` are all set. `configGaps()` names whatever is still missing, and both `!ap list` and `!diag` report it.

`syncConfigWatch()` decides whether a change costs a reconnect. Target, slot, password and the DeathLink tag are read during the connect handshake, so those rebuild the socket. Filters, the progression toggle, the batch window and the channel apply to the next batch on the existing connection.

### Watch ids

**A watch id is handed out once.** Plex Media slot links outlive their watch (an unwatch orphans them) and key on its id, so an id that came back attached a removed room's links to the next room watched. `nextWatchId` in `archipelagoMonitor.js` only rises: `addWatch` moves it past the id it takes, `currentStore()` saves it as `nextId` even when no watch is left, and a load raises it to the saved `nextId` and past every saved id. A saved value that is not a whole number is ignored.

**One watch of a room per channel.** `!ap watch` asks `findWatchFor(raw, channelId)` first, which keys the parsed target with `roomKey()`: `room:<host><path>` for a room URL (host lower-cased, trailing slashes dropped) and `direct:<host>:<port>` for a host and port. The first watch in that channel with the same key, paused, refused, reconnecting or connected, refuses the new one, and the reply names it, the slot it watches as and the way to wake or replace it. A host:port is never matched against a room watch's last address, since archipelago.gg moves a room's port; once a new watch connects, the reply compares its `seedName` with the other watches in the channel and warns when one follows the same multiworld.

The counter used to be rebuilt from the watches still listed, `max(1, ...ids + 1)`, so removing the last watch saved `{"nextId": 1, "watches": []}`. Seen live: `/ap unwatch 1` removed the rehearsal room on 2026-11-14, a new room watched on 2026-11-17 became #1 again, and the rehearsal's binding `ZackPlex` connected to it and was refused `InvalidSlot` at every start.

Two cases can still give an id to another room later: #0, which passes to whatever room `/config` names, and any id after a start that moved the watch file aside as unreadable, since the count then starts at 1 again. Plex Media guards both with its seed check ("The game client" under "Plex Media world (Archipelago)"). An unwatch drops a watch's claims, and the claims on #0 go when `/config` re-points or clears its room; the claims on watches lost with a moved-aside file stay in `data/archipelago_claims.json` and ping for the room that next takes their id. The saved `nextId` is the counter alone: a saved id that is not a whole number moves it by its value (`"5"` counts as 5) or not at all. `test/archipelagoWatchIds.test.js` pins the counter across removals, restarts, turning the monitor off and on with a watch listed, and hand-edited files.

### How the log is read

The web host serves a room's log at `/log/<room>`, gated on the room owner's browser session (`room.owner == session["_id"]`, otherwise `403`). Scraping it needs a cookie that expires, only ever covers rooms you own, and hands back text that has to be re-parsed. **The bot connects to the game server instead**, speaking the AP network protocol over a WebSocket, and receives the same events as structured packets. That path is identical for archipelago.gg and for a self-hosted server.

`PrintJSON` packets arrive as a list of parts where ids stand in for names, so rendering a line is a concatenation plus three lookups: player slot to name from `Connected.players`, item and location ids to names from the game's data package.

### The observer contract

The `Connect` handshake sends `game: ""`, `items_handling: 0`, `slot_data: false` and the `Tracker` tag. The server forwards no items and expects no location checks, so attaching to a slot leaves the person playing it untouched. AP permits many clients on one slot, which is how the stock text client rides along beside a game client.

`test/archipelagoConnect.test.js` asserts those four fields on the wire against a loopback server. A change there stops the bot being an observer of the slot it attaches to.

**The one thing the observer writes is data storage**, and only for a slot whose player turned on `!ap trackerhide`: a `Set` that replaces one `plexbot_finished_<team>_<slot>` key (`client.storeValue`). The server takes a `Set` from any connected client for a key outside `_read_`, prints nothing for it, and moves no item and no check, so the connection stays inert. See "A tracker's list of checks for finished slots".

### Visible side effects

- The room sees a client join on the watched slot, and it shows in everyone's log.
- Holding the socket open stops a hosted room idling to sleep. Resolving a room URL fetches the room page, which is also what wakes a paused room.
- For a slot with `!ap trackerhide` on, every client in the room can read the list the bot keeps for it.

### Ports move

A hosted room is assigned a new port every time it spins up. A watch created from a room URL therefore stores the URL and re-reads the `'/connect host:port'` line off the room page on every connection attempt, including reconnects. A watch created from a literal `host:port` skips the lookup and connects straight out.

Reconnect backoff runs 5s, 10s, 20s, 40s, 80s, 160s, then holds at 300s. The **first** failure of
a fresh sequence against a room URL is logged at debug rather than warn: requesting a paused
room's page is what starts it, and the port is not listening for a few seconds afterwards, so
that attempt fails as a matter of course. `client.isWakingRoom()` is the test, and `attempt`
resets on every successful connect, so each two-hourly cycle gets its own quiet attempt instead
of the allowance being spent once at boot. The second attempt onwards warns, and a `host:port`
target has no wake-up step so it warns the first time. A `ConnectionRefused` (bad slot name, bad password) is treated as fatal instead: the watch is marked paused and says so in the channel, because retrying cannot fix it.

**Only the first connect is announced in the channel.** A hosted room sleeps on its own and returns on the next connect, so drops and reconnects are routine rather than incidents; posting each one turned the channel into a status feed with the log buried inside it. Drops and retries go to the bot log at WARN, and `!ap list` and `!diag` report the live state on request. `connectionNotice()` is the whole decision, kept pure and tested. A deliberate restart (a changed room, `!ap retry`) builds a fresh state and so does announce again, which is the confirmation worth having after changing something.

### Batching and safety

Lines are collected for `archipelagoBatchSeconds` (default 5) and posted as fenced blocks of up to 1,900 characters each, about 20 lines. A busy multiworld emits dozens of item sends a minute, and one message per line would hit Discord's per-channel rate limit and bury everything else in the channel.

**Every post for a watch runs on one serial pipeline.** `pipelines` in `archipelagoMonitor.js` holds a promise chain per watch id, and each flush, catch-up, connection notice, refusal notice and hint-ping run is one task on it, so a multi-message burst always lands contiguously. Two bugs forced this. Two flushes interleaved once one of them took longer than the batch window: the second burst's block landed between the first burst's blocks. And `restartWatch` builds a new state, so the old and new states each had a chain, and a flush still sending on the old one ran alongside the new one's catch-up and both posted the same lines. The pipeline, and the buffer with it, is keyed by watch id and outlives the state: a restart's new tasks queue behind the old ones, and chat and joins waiting to post survive it. Only `removeWatch`, switching the monitor off and clearing the `/config` room drop a pipeline. Every task compares its pipeline with the map before each send, so a flood already under way stops at its next message. A hint-ping task whose state a restart replaced before it ran does nothing: recording the hint then would leave the replacement, whose own hint read replays it, nothing new to announce.

**Nothing is capped.** A flush takes the whole buffer when its task starts, so lines that arrived while an earlier task was sending go out in this one, and posts every chunk; discord.js holds each send until the channel's rate limit allows it. This used to be bounded two more ways: 3 messages per flush with a "…N further block(s) of log trimmed" note, and 500 buffered lines before the oldest were silently dropped. The user asked for every line, and with the catch-up recording exactly what posted, a trimmed line would only have come back later out of order. A 1,000-location release now posts as about 50 messages over about a minute.

A chunk Discord refuses does not stop the flush: the chat and joins in later chunks cannot be rebuilt, and the keyed lines in the refused one can, so its keys stay unrecorded and a catch-up is scheduled 30 seconds out. A channel that cannot be fetched at all schedules the same retry. Each attempt that ends with something refused doubles the wait, up to `archipelagoTrackerPollMinutes`, and only an attempt that posts everything, with nothing still owed, resets it: a channel the bot has lost refuses every retry, and at a flat 30 seconds each one downloaded the whole tracker, about 2,880 times a day per watch. A channel that accepts the header and refuses one block, as AutoMod matching an item name would, used to reset the wait on every accepted header and post a fresh one every 30 seconds. A refused block, a refused header or an unreachable channel shows in `!ap list` as `failing since`. Every keyed line that was due and did not post is held as owed on the pipeline, tagged with its seed, until it is recorded. The tracker can take two minutes to show a send and the first retry comes after 30 seconds, so a retry that finds an owed line missing from the tracker schedules another instead of leaving it to the poll; with `archipelagoCatchup` off, an automatic run posts owed lines rather than recording them silently. Refusal counts are tagged with the seed the same way, since another seed of the same game reuses the same location ids. Claim pings go after the chunks and only for lines whose chunk posted, so a ping never arrives ahead of its own line. `lineCount`, shown as `Relayed:` in `!ap list`, counts lines Discord accepted, live and caught up.

Relayed text is untrusted: it comes from whoever is playing. Every post goes out with `allowedMentions: { parse: [] }`, and any ` ``` ` inside a log line is rewritten to `'''` so it cannot close the fence early and let the rest render as markdown.

### Catching up after downtime

The server replays no history: a client that connects gets `RoomInfo`, `Connected` and a welcome, and nothing that happened before. The room log at `/log/<room>` has everything but needs the room owner's session (see "How the log is read"). What is left is the web host's tracker API, `/api/tracker/<id>`, whose `player_items_received` holds every item each slot has ever received as `[item, location, sender, flags]`, and the socket, which re-reads every goal and hint on each connect. `helpers/archipelagoCatchup.js` diffs those against a record of what the channel has already been shown and posts the difference.

**Identity keys.** Each recoverable line has one, computed the same way from a live packet and from the tracker:

| Line | Key | Live source | Rebuilt from |
| ---- | --- | ----------- | ------------ |
| Item send | `i:<sender>:<location>` | `packet.item.player`, `packet.item.location` | `player_items_received` |
| Goal | `g:<slot>` | `packet.slot`, when `packet.team` matches ours | `client.goaled` |
| Hint | `h:<finder>:<location>` | `packet.item.player`, `packet.item.location` | `client.hints` |

Items at location 0 or below are never keyed. `!getitem` records its item at location -1 from the cheater's own slot and admin `/send` at -1 from slot 0, so every cheat by the same sender would share one key.

**A key is recorded when Discord accepted the message carrying it**, or at once when the watch's filters dropped the line, so switching a filter back on never dumps what it hid. The store persists after every chunk that posts, so a crash between a send and its write costs at most one message of duplicates and never a lost line. The record lives per `<watchId>::<seed>` in `data/archipelago_catchup.json`: relay is per channel, and a seed-keyed record would let one channel's posts hide a catch-up a second channel on the same room needs. A live item send or goal whose key is already recorded is dropped, both on arrival and again when its flush starts, which covers a catch-up posting it from the tracker first. Hints are exempt: the server sends a hint again whenever somebody re-asks for it, and live relays each one.

The Sets behind `has()` live in a separate index and never inside the jsonStore object. `load()` hands back the object `persist()` stringifies, and `JSON.stringify` writes a Set as `{}`: the record would keep its `seededAt`, lose every key, and the next catch-up would post the room's whole history. Sorted arrays are written back just before each persist, only for the records that changed, and the file is written without indentation. It is rewritten after every posted chunk, and a full 79-slot room is about 1.1 MB per watch indented and about 220 KB compact; one persist of two such watches went from 15-25 ms to 6-14 ms. One `process.on('exit')` hook writes anything still unsaved, because the SIGINT and SIGTERM handler in `app/utils.js` calls `process.exit(0)` soon after `stop()` has run: it waits at most 3 s more while Plex Media lifts a pause it made on a Plex player, then 500 ms.

**When it runs.** 130 seconds after every connect (`catchupTiming.settleMs`), again every `archipelagoTrackerPollMinutes`, 30 seconds after a refused send (backing off as above), after an in-process restart, and on `!ap catchup`. 130 seconds is the tracker's worst-case lag plus a margin: the room process saves at most once every 60 seconds, and the API memoizes each tracker for another 60. `!getitem` and admin `/send` do not mark the save dirty, so those can lag longer, and they are cheats the catch-up skips anyway. One run per watch at a time. A request made while a run is going joins it only if that run's tracker read started after the request; otherwise one more run follows. The tracker is fetched from the room URL's own origin, outside the serial chain, so a tracker taking its full 30-second timeout does not hold up the live feed. The diff and the posting then run as one task on the pipeline, after `await client.queue` so every frame already received has been relayed, buffered or filtered first. Lines sitting in the buffer are treated as in flight and skipped.

**Inside the settle window** the tracker can still be missing what happened just before the connect. An automatic run due then, a retry or the periodic one, is skipped, since the run at the end of the window follows anyway; a retry that asked to post passes that on to it. `!ap catchup` still runs: it posts what the tracker already shows, leaves the dated header to the settled run (which can find more), and returns `settlingUntil` so the reply says when that run is due.

A run refuses, without fetching, when the watch is a `host:port` (no web host, so no tracker), not connected, has no seed name yet, or has not yet had its status and hint `Get` answered on this connection (`client.roomStateReadAt`). Without that last gate `client.goaled` is still empty after a reconnect and every goal would look missed. An automatic `loading` answer retries every 10 seconds, at most 6 times per connection.

**First sight of a watch and seed posts nothing.** It records every key the tracker and socket hold, regardless of filters, and logs `catch-up baseline recorded (N items, M goals, H hints)`. The baseline also waits for the settle delay after connecting, so the lagging tracker snapshot covers everything from before the connection; a baseline read earlier would miss those lines and the next run would post them as missed. A baseline that cannot be written is not treated as one, and nothing posts until it can be. A line still waiting in the live buffer when the baseline runs is left out of it, so its flush posts and records it; recorded by the baseline, the flush would have dropped it as already posted.

**The gap snapshot.** On every connect, before anything of that connection posts, the monitor copies the record's `lastPostedAt` and its snapshot of finished slots into `state.gapSince` and `state.gapFinished`. A live flush a few seconds after connecting moves `lastPostedAt` to now, and the header would otherwise say the room was missed since a moment ago on nearly every restart of an active room. The finished snapshot decides `skipgoaled` for recovered items: a slot that goaled during the gap still gets its pre-goal items, as live would have posted them, which errs towards a few extra lines after a mid-gap auto-collect. The record's finished set only grows, since a goal, a release and a full check cannot be undone. It is added to on every posted chunk, on goal and release lines, on filtered lines, on each status read and after each tracker poll while the socket is connected, all without a write of their own, so a slot that finished while nothing posted still counts as finished before the next gap.

**Rendering.** Items are rebuilt as the exact `ItemSend` packet the server would have sent and rendered by `renderPrintJSON` with the client's own colour and marker settings, so a recovered line matches a live one character for character apart from its `[missed]` prefix. Goals use the server's sentence with the display alias. Hints are limited to what the live feed would have received, those where the watched slot is the finder or the receiver or a member of the receiving item-link group, and show their current status. An item-link item appears under every group member in the tracker and renders once, addressed to the group. Order is approximate: each receiver's list is append-only, so items are merged topologically across receivers, with ties broken by same sender as the previous line, then sender activity time, then slot and location. Goals follow, then hints.

The posts go out as a `📜` header outside the fence, naming the watch, the count and the time of the last post before the gap (or when tracking began, if nothing had posted yet), then the lines in the watch's usual fence. A later run in the same connection says `the live feed missed` instead of giving a time. A header Discord refuses stops the run with nothing recorded, so lines never post without it. A line refused before goes out in a message of its own on the next attempt, because a refusal aimed at one line takes down the roughly 20 packed with it. A line refused three times (`MAX_REFUSALS`) is recorded as reported, left out of the next run and named in a warning in the bot log, and the command reply counts it as skipped: discord.js has already retried rate limits and server errors by then, so the refusal is about the content and would repeat forever. Claimants get one summary ping per slot, counted over the lines that posted, and the live ping state is not touched. A run a restart cuts short still sends the summary for the chunks it posted, since the replacement's run skips those committed lines; if the restart lands between the header and the first chunk, that header stands alone and the replacement posts its own.

**Not recoverable:** chat, joins, parts and tag changes, DeathLink, countdowns, the Release and Collect notices (their item sends are recovered and read as ordinary sends), the "Team #N has completed all of their games!" notice, cheated items, start inventory (held only in server memory), hints for items already found, and a bare `!hint` replay.

**`archipelagoCatchup: false`** in `config/config.js` makes automatic runs record what they find without posting it, so switching it back on never dumps an old backlog. `!ap catchup` posts either way. So does the retry after a refused post, live or caught up, since those lines were already being posted and recording them silently lost them for good; and so does the next run after a restart cut a `!ap catchup` short. It stays out of the `/config` wizard because the Archipelago embed field is already about 936 of Discord's 1,024 characters.

Covered by `test/archipelagoCatchup.test.js` (the store and `buildCatchup`), three files that run the live relay and the catch-up together against the stand-in server with the room page and tracker stubbed (`archipelagoCatchupRelay.test.js` for the baseline, gaps, the settle window and filters; `archipelagoCatchupFlood.test.js` for floods, ordering and restarts; `archipelagoCatchupRefusals.test.js` for refused posts, pings and the off switch, sharing `test/helpers/catchupRelay.js`) and the reply paths in `test/archipelagoCommand.test.js`. They lower `relayTiming.minFlushMs` and use a 250 ms batch window. Not covered by a test: the periodic poll, the six-retry cap on `loading`, the in-process restart path, the real `process.exit` path, the `await client.queue` before the diff (no test has a frame still queued in the client when the diff starts), the arrival dedupe on its own (the dedupe at flush start catches the same lines, so only removing both fails a test), and the finished-snapshot refresh on a status read, after a tracker poll and on a filtered Release line.

### What the server says to us, rather than about the room

Two kinds of packet are addressed to this connection rather than reporting room activity, and
both were reaching the channel. `client.isSelfDirected(packet)` recognises them and `shouldRelay`
drops them unconditionally, ahead of the category filters. The same check also catches the join and
leave lines of the bot's own Plex Media game client, on any slot, by its `PlexMediaBot` tag: see
"The game client" under "Plex Media world (Archipelago)".

**The bot's own join.** The room announces every client that attaches to a slot, the watched one
included, so each reconnect produced `ZackWord (Team #1) tracking Wordipelago has joined.
Client(0.6.1), ['Tracker'].` The real player shares the slot but not the tag list, so tags are
what separate the two: a `Join`/`Part`/`TagsChanged` for our numeric slot whose tags cover ours
and include `Tracker` is us. A player's own join and part still come through under the `joins`
filter, which is what makes a slot going quiet visible.

**The connect welcome.** `Tutorial` ("Now that you are connected, you can use !help ...") is sent
to a client the instant it connects, to that client alone. Relaying it republished the bot's own
welcome text on every reconnect. A hosted room is cycled roughly every two hours, so it arrived
on that cadence: the observed connects ran 01:00, 03:01, 05:01, 07:01 and on through the day.

### Filters

Seven categories. The configured room takes them from the `archipelagoShow*` settings; a `!ap watch` room takes them from `!ap filter <id> <category> <on|off>`:

| Category | PrintJSON types |
| -------- | --------------- |
| `items`  | `ItemSend`, `ItemCheat` |
| `hints`  | `Hint` |
| `chat`   | `Chat`, `ServerChat` |
| `joins`  | `Join`, `Part`, `TagsChanged` |
| `goals`  | `Goal`, `Release`, `Collect` |
| `deaths` | DeathLink broadcasts |
| `misc`   | `Countdown`, `Tutorial`, `CommandResult`, `AdminCommandResult`, plain text, and any type added to the protocol later |

Everything except `deaths` is on by default. `!ap progression <id> on` narrows `items` to sends whose `NetworkItem.flags` carry the advancement bit, which is the usual fix for a noisy async.

`deaths` is separate because DeathLink arrives on `Bounced` rather than `PrintJSON`, and the server only routes those to clients advertising the `DeathLink` tag. Turning it on reconnects the watch so the tag is included in a fresh handshake. The watch never sends a death of its own. A Plex Media slot's game client can, with its `deathlink` switch on, and the relay leaves out a death whose `source` is a slot that game holds on the watch while the game posts its own line for it, which it does with the slot's announcements and the server's on ("DeathLink and TrapLink" under "Plex Media world (Archipelago)").

### Item colour and markers

Item class is signalled two ways, because one of them only works on some clients.

**Colour** (`archipelagoColorLines`, default on): batches post as ```` ```ansi ```` blocks and each item name is wrapped by its own `NetworkItem.flags`: **progression magenta, useful blue, trap red, filler cyan**. That mapping is Archipelago's own, so a colour means the same thing here as in the game's text client. **Discord renders ANSI code blocks on desktop and web only**; the mobile apps show the same block as plain uncoloured text, which is how the gap was found.

**Markers** (`archipelagoItemMarkers`, default on): a coloured square prefixed to the item name, 🟪 progression, 🟦 useful, 🟥 trap. Plain text, so every client shows it, mobile included. Filler is deliberately unmarked: most sends are filler and marking them all would be noise rather than signal.

The two are independent toggles and both are on by default, so a desktop reader gets colour and a phone reader gets the marker off the same message. The marker sits inside the colour span, so on desktop it is coloured too.

Class is decided per JSONMessagePart rather than from the packet's headline item, so a line mentioning two items marks each one correctly. A trap that is also flagged progression renders as a trap, on the grounds that the warning is the more useful signal.

`client.colorize` and `client.markers` are both read at render time, so either toggle applies to the next batch instead of costing a reconnect. A plain fence is used when colour is off, because a ```` ``` ```` block would show the escape codes as literal text.

### Finished slots, and skipping items sent to them

Late in an async, much of the remaining item traffic is addressed to players who are already done. `archipelagoSkipGoaled` (default on) drops those `ItemSend` lines. **Done means goaled or released**: releasing hands out everything the slot was still holding, so it is as finished as a goal even when the player never completed. Only items are suppressed; a goal, a hint or a chat line involving that slot still comes through.

The two halves are tracked differently, because the server stores one and only announces the other.

**Goals** are read back from data storage on every `Connected`, since a watch outlives its socket and a hosted room restarts often:

- `Get` with a `_read_client_status` key per slot, and `SetNotify` on the same keys
- `Retrieved` and `SetReply` parsed for `ClientStatus.CLIENT_GOAL` (30)
- a `PrintJSON` of type `Goal` also marks the slot

**Releases** have no readable key anywhere, so that set is built purely from `PrintJSON` type `Release` and deliberately survives a reconnect, since it cannot be rebuilt. A release announced before the bot first connected is invisible to it; a goal is not.

**Fully-checked slots** come from the room's tracker page (`helpers/archipelagoTracker.js`), because the protocol exposes no other slot's locations at all. Gated on `archipelagoInferFinished`, room-URL watches only, polled every `archipelagoTrackerPollMinutes` (default 15). Measured against a live 29-player room: 15 slots were at 100%, and **9 of those had never goaled**, so this is where most of the filtering comes from late in an async.

The tracker's JSON API at `/api/tracker/<id>` looks like the right source and is not: it returns `player_checks_done` as raw location ids with no per-slot total to compare against, since the host computes the total from the seed. The HTML table carries both, as a `124/124` column, so that is what gets parsed. Columns are located by header text rather than position, the parse returns nothing rather than throwing on unexpected markup, and a failed read leaves the filter falling back to goals and releases.

**The caveat:** a player can have every location checked and still be waiting on an item to actually goal. Items sent to them do still matter in that window, and this filter hides them. `archipelagoInferFinished` is the switch for anyone who would rather see those.

**Only `_read_client_status_{team}_{slot}` is read, and only it counts.** The server keeps that key itself (`on_client_status_change` writes it) and refuses a `Set` on anything starting `_read_`. The bare `client_status_{team}_{slot}` used to be requested too, as a guess at the protocol docs, which give the read-only prefix for the sibling keys but not consistently for this one. No server writes the bare key (against archipelago.gg it returns null), but it is ordinary data storage that any client in the room can `Set`, and a 30 written there counted as a goal: in the relay filter, in the goal tally and its roles, and in what `!ap trackerhide` tells a tracker to hide. Reviewed on 2026-11-29 against the installed 0.6.x `MultiServer`, whose `Set` handler refuses only the `_read_` prefix. `_statusKeys` now asks for the `_read_` form alone, `_absorbStatuses` matches it anchored, and `test/archipelagoConnect.test.js` sends a forged bare 30 that must not count.

**A null answer is not a status.** While both spellings were asked for, both arrived in one `Retrieved`, so every slot answered once with a status and once with null. Reading the null as "not goaled" deleted the status parsed one key earlier, which left the goal set empty and disabled the whole filter with no error anywhere. `_absorbStatuses` skips null and undefined, and `test/archipelago.test.js` pins that response shape.

### Store durability

Claims, goals and roles go through `helpers/jsonStore.js`, which owns the rules below so they cannot drift apart. Each had its own copy of the same forty lines, differing only in the filename, the wrapper key and whether the empty value was an array or an object.

The feature owns a **fourth** file, `data/archipelago_watches.json`, which does not. Its `{nextId, watches}` envelope does not fit `createStore`'s single-key shape, so `archipelagoMonitor.js` implements the same two rules directly rather than changing the on-disk format. It went without them for longer than the others, and it is the file that holds a room password: a kill during the old bare `writeFileSync` truncated it, the next boot read zero watches, and the first `persist()` after that wrote the empty store straight over it, taking every saved room and its password with it.

They are written through a `.tmp` sibling and renamed over the target, so a kill between the truncate and the write cannot leave a half-file. A file that cannot be used is **moved aside** to `<file>.corrupt-<timestamp>` and the store starts empty but fully writable. That covers both an unparseable file and one that parses into the wrong shape, and the raw value is shape-checked before any `migrate` hook sees it, because a hook that normalises as it goes turns a bad value into a valid-looking empty one.

**This rule has been wrong twice, in opposite directions, and both were worse than quarantine.** Overwriting the damaged file turned one interrupted write into permanent loss. Freezing the store read-only instead was worse still: writes were accepted and reported as successful while never reaching disk, so a run's goals were announced and role-synced against a tally that did not exist, and `sweepCounts` then deleted the count roles the real tally would have kept. Quarantine gives both halves, and `archipelagoRoles.sweepCounts` additionally refuses to sweep when the tally reads empty while count roles exist, since the tally only ever grows.

If the quarantine rename itself fails — a held handle, EPERM from a backup agent — the store sets `blocked` and `persist()` refuses from then on. Without that, the next write destroyed the damaged file one line after the log said `Refusing to overwrite ...; fix it by hand`. Callers are told: `goals.record`/`recordAll` roll their entry back out of the cache and report nothing recorded, and `claims.claim` restores the previous holder and throws, because a claim confirmed with `✅ You are now on ...` that never reached disk works until the next restart and then stops with nothing to point at.

The goal and role stores are built on null-prototype objects, since their keys come from server data and a file edited by hand could otherwise reach `Object.prototype` through one. The old shape (parse-fail, reset the cache to empty, then overwrite on the next write) turned one interrupted write into a permanently lost tally, which is the one thing here that cannot be re-derived from any server. `helpers/tagSidecar.js:118` had the pattern already.

### Slot claims

A claim ties one Discord user to one slot in one watch, so the relay can notify the person who plays that slot. The watch id is part of the key because a slot name only means anything inside its own multiworld. The reverse is left open: on the 29-slot room this was built against, one player held 8 slots, so a user may claim as many as they like.

`!ap claim` is the only mutating subcommand that is not owner-gated. Claiming for yourself is open to anyone; naming someone else still requires the owner. The alternative was the owner hand-registering every player in a large async. `/apmedia link` takes a free claim the same way, through the monitor's `claimSlot`, for someone linking a Plex Media slot to themselves (see "`/apmedia` and its buttons").

**Claims key on `NetworkPlayer.name`, not on the display name.** `client.players` holds `alias || name` for rendering, and an alias can be changed mid-game. Matching claims against that map would unclaim anyone who set one, silently. `client.slotNames` carries the seed name alongside it, and `canonicalSlotName()` resolves user input against that map case-insensitively so `zackword` stores and reads back as `ZackWord`.

`shouldPing` runs after `shouldRelay`, so every filter above it applies for free: a line dropped by `progression`, `skipgoaled` or a category toggle cannot ping. Ping modes are `all`, `progression` (default) and `off`, held per claim rather than per watch. Only the `items` group pings. A `Hint` packet also names a receiving slot and would be nearly free to add, left out here so it can have its own toggle.

**The ping is a separate message, posted after the log block.** A mention inside a code fence renders as literal text and notifies nobody, and the relay puts everything in a fence. That message is the one place in the monitor that sends with anything other than `allowedMentions: { parse: [] }`; it passes an explicit `users` whitelist of exactly the claimants named in it, so a player who names themselves `@everyone` still cannot reach anyone. The quoted line has its ANSI stripped, since colour outside a fence shows as escape text, and its markdown escaped.

Claims are dropped when their watch is unwatched. Watch ids are not handed out twice ("Watch ids" above), but a watch file moved aside as unreadable starts the count at 1 again, and a claim left behind would then attach itself to whatever room next took that id.

Covered by 13 checks across `test/archipelagoClaims.test.js` (storage, casing, ping policy, the alias distinction) and `test/archipelagoPings.test.js`, which drives a real client against a stand-in server and asserts on what reaches the channel.

### The optional watch id

Every id-taking sub-command accepts the id optionally and falls back to the only watch there is. With a single room the number carries no information, and requiring it made `/ap claim` read like it wanted something the user did not have.

That makes the first word ambiguous in the prefix form: `!ap claim 0 ZackWord` gives an id and `!ap claim ZackWord` does not. `argBase` is where the arguments after the id start, and the rest of the parsing indexes off it rather than off fixed positions. With two or more watches the id is required again and the reply says which case it is: no rooms at all reads differently from too many to guess between. The too-many reply names every watch by id, label and the slot it watches as, and says where the id goes, so a player who never ran `!ap list` can choose.

**A leading integer is always the id, including one no watch holds.** Deciding that on whether the id exists reads as friendlier and is the more dangerous half of the trade: a stale id then falls through to the next argument position, which silently retargets the only watch. All three of these were reproduced against the real command layer before the fix. `!ap unwatch 999` deleted the one live room and dropped its claims; `!ap password 7 hunter2` stored the password `"7 hunter2"` after the source message had already been deleted, locking the room out with the real password unrecoverable; and `!ap progression 0 on` read the `0` through `falsy()` and turned the setting **off** while replying that it had. Answering "no watch with ID 7" is recoverable and none of those were. The cost is that a slot literally named `12345` needs `!ap claim <id> 12345`, and `test/archipelagoCommand.test.js` pins both halves.

**A slot name is contained by the code span, not by escaping.** `slotLabel()` wraps the name in backticks and replaces any backtick inside it. Running `escapeMarkdown` first was actively wrong: Discord does no escape processing inside an inline span, so the backslashes it inserts are literal characters on screen, and a slot named `Zack_Word` displayed as `Zack\_Word`. Underscores are everywhere in slot names.

**No reply from this command may ping.** Every send goes through one `say()` helper that sets `allowedMentions: { parse: [] }`, and the connect flow's status edits go through `editQuietly()`, which falls back to a fresh message when `say()` returned null because the first send failed. Both swallow, because handlers `return` them without awaiting and a rejection would otherwise escape the try/catch. Replies quote slot names, player names and server error text, none of which the bot authors: `slotArg` strips user mentions but not role mentions, so `!ap unclaim <@&role>` had the bot echo a live role mention, and the participant role it creates is mentionable. Suppressing at the one helper rather than at the four sites that happened to interpolate user text is what stops the next reply reintroducing it.

In the slash form `id` is declared last on every sub-command. Discord rejects the whole registration payload when a required option follows an optional one, and `scripts/validate-slash.js` fails the build on it.

### Hints

`_read_hints_{team}_{slot}` is readable for every slot, not only the connected one, and until now
nothing read it. It rides the same `Get`/`SetNotify` the status keys use, added to the same
request on connect.

**Each hint arrives twice.** The server files one under the finder and again under the receiver,
so reading all 29 slots on the room this was built against returned 2,031 entries for 1,043
hints. `client.hints` keys on `team:finding_player:location`, which is what collapses the pair.

`outstandingHints()` filters on `found`, since an already-collected hint is history. 45 of those
1,043 were outstanding.

Name resolution follows the same split as `PrintJSON`: **the item belongs to the receiver's game
and the location to the finder's.** Getting that backwards mostly resolves to nothing, and
occasionally to a name from the wrong game. One item id in this room's packages exists in five
of them.

`!ap hints [id] [slot]` lists them, priority first (`HintStatus` 30; 0 is unspecified and 40 is
found). The slot filter matches either side, so a claimant sees both what they owe and what they
are waiting on.

### The hint ping, and why it starts off

When somebody hints an item out of your world, **the finder is pinged, not the receiver.** The
receiver placed the hint and already knows; the finder is the one who can act on it.

Per claim, `off` by default, set with `!ap hintpings [id] <slot> <off|dm|channel>`. It is a
separate setting from `pings` rather than a mode of it, because it is a different event and a
much easier one to resent: it is a request for someone's time, it arrives whether or not they are
playing, and one slot can be the target of many at once. `dm` never falls back to the channel,
because choosing it was a choice to keep this out of the channel.

**The first read of a multiworld is seeded silently.** Every connect replays the entire hint list,
and a hosted room forces a reconnect roughly every two hours, so without a record of what has been
seen each cycle would re-announce everything outstanding. Worse, the first read is a backlog
rather than news: on the live room 45 hints were outstanding and **20 of them sat against a single
slot**, so announcing on discovery would have opened with twenty pings for whoever held it.
`archipelagoHints.seedBaseline()` records them all as seen without notifying anyone, and only
hints created after that point are announced.

The seeded marker is explicit rather than inferred from "this seed has no keys yet". A room whose
first hint had not been placed would otherwise seed on that first hint and swallow it.

Keyed `<seed>::<team>:<finder>:<location>`, on the seed for the same reason the goal tally is: a
hint belongs to a multiworld, which outlives the watch id pointing at it. A failed write returns
nothing rather than risk announcing twice, since a ping sent against a record that never persisted
fires again on every connect after it.

Covered by `test/archipelagoHints.test.js` (16 checks on the reading, the baseline and the opt-in)
and `test/archipelagoHintPings.test.js`, which drives a real client against the stand-in server
and asserts a 20-hint backlog pings nobody.

### Goal tally and roles

**Only a `Goal` counts.** `recordGoals` reads `client.goaled` and nothing else. A release hands out the slot's remaining items without anybody finishing it, and a fully-checked slot can still be waiting on an item to goal. Both make `hasFinished()` true, which is the right answer for the relay filter and the wrong one for a tally of games completed. Reaching for `hasFinished()` here is the mistake this section exists to prevent, and `test/archipelagoGoals.test.js` pins it with a state carrying one goal, one release and one 100%-checked slot.

**The record is keyed by the goal, not by the person:** `{ "<seed>::<slot>": { userId, at } }`. Keying it per user made the idempotence per user too, so a slot changing hands re-credited a game the previous holder had already finished — the new claimant simply had no key for it, and every reconnect replays the whole goal set. `load()` migrates the original user-keyed shape on read, idempotently, so no file needs converting by hand.

**Only the connection's own team is counted.** `client.goaled` carries every team the server reports and slot numbers repeat across them, while a claim has no team at all, so `recordGoals` skips any id whose team is not `client.team`. Both `slotNames` and `players` are keyed `team:slot` to match `goaled`/`released`/`fullyChecked`; keyed by slot number alone, team 1's entry overwrote team 0's, so either team's goal was credited to whoever claimed the surviving name and every relayed line naming that slot rendered the wrong player. `slotsOnTeam()` backs the two places that need a per-team roster: `_statusKeys`, which would otherwise ask for another team's slot numbers under this team's prefix, and the slot count reported on connect.

**A reconnect may be to a different room.** `_handleConnected` clears `players`, `slotNames` and `slotGames` before absorbing, because `_absorbPlayers` only ever sets, and `_handleRoomInfo` assigns `seedName` unconditionally. `restartWatch` takes a `sameRoom` flag and carries nothing identifying the old multiworld when `/config` is re-pointed. Without all three, a re-pointed watch kept the old seed in its goal key, so a slot name present in both rooms was deduped against a goal from the room that no longer exists.

Records key on `<seed_name>::<slot>`. `RoomInfo.seed_name` is stable for the life of a multiworld and unique across them, which is what lets the tally outlive the things around it: a reconnect, a hosted room restarting on a new port, the watch being removed, and a watch id naming another room later (#0 passes to whatever room `/config` names). A watch id or a `host:port` would fail all four. When a server sends no seed name the target string is used instead, which is stable for a room URL and not for a hosted room's moving port.

Recording is idempotent because the goal set is rebuilt from `_read_client_status_{team}_{slot}` on every connect, so the same goal is offered many times. `record()` returns true only the first time, which is what drives the role update.

Two triggers, both needed:

- `client.on('statuses')`, emitted by `_absorbStatuses` when the server answers the status `Get`. Goals that happened before the bot connected arrive here. The `connected` status fires too early, when the goal set is still empty.
- A `PrintJSON` of type `Goal`, checked **ahead of `shouldRelay`** so a goal still counts when the goals category is switched off for that channel.

**Roles.** The participant role follows whether the user holds any claim at all, across every watch, because a watch is not guild-scoped and the configured room has no guild id to compare against. The count role is a lifetime tally and is never removed for having dropped, only swapped upwards.

The sweep asks `archipelagoGoals.leaderboard()` which counts are still held rather than asking Discord who holds a role. `role.members` reads the member cache, and the bot runs without the `GuildMembers` intent, so that cache holds only members it happens to have seen. Single-member `guild.members.fetch(id)` is a REST call and works without the intent, which is what member lookups use.

Role creation is serialised per guild and role by a small in-flight guard. `syncRoles` is fire-and-forget, so two goals landing in the same frame both passed the check-then-create and made a duplicate role that the store never recorded, which meant the sweep could never delete it and it had to be removed by hand. The new count role is also added **before** the stale one is removed: the other order left a member on no count role at all if the add hit a rate limit, and nothing retries, because a sync only runs when the tally actually changes.

Every role id the bot creates is recorded per guild in `data/archipelago_roles.json`, and assignment and deletion only ever touch ids in that file. Name matching would let the bot delete a hand-made role that happened to fit the pattern. A recorded role that has been deleted in Discord, or dragged above the bot in the hierarchy, is treated as absent and replaced rather than retried forever.

### Suggesting what to check next

`!ap next [id] [slot]` answers with the unchecked locations a slot can reach **in logic right
now**: the seed's own access rules, evaluated against the items every slot of the room has
received, since one game's rules can wait on another slot's items (see "Rules that read
placements"). The rules live in each game's Python world, so the answer comes from a Python process
loaded from the Archipelago install that generated the seed (`scripts/ap-logic-worker.py`, managed
by `helpers/archipelagoLogic.js`). When that cannot be had, the answer is the slot's sphere 1, and
the reply says why. A sphere is a generation-time idea: sphere 1 is reachable with nothing, sphere
2 needs sphere 1's items, and so on.

**Only for slots the caller has claimed**, the bot owner included. A suggestion is a nudge about
what is in somebody's world, so it goes to the person playing it and to nobody else.

**Naming a slot is optional, and leaving it out answers for every slot the caller holds.** Asking
per slot was the first shape and it was the wrong default: somebody playing four games had to
remember and type four slot names to be told the same four things, and the answer they wanted was
always the union. A named slot still narrows it, and a slot the caller has not claimed is refused
whether or not they hold others.

The read behind an answer is split in two for that reason. `prepareSuggest(id, { onWait,
slotNames })` does the I/O once per command: resolving the room page to a tracker id, getting a
ready logic worker for the seed (or, when there is none, loading sphere data), and one tracker read
for every slot's checks and received items. `answerAll(prep, names)` then asks the worker about
every slot in a single `inLogic` request, which carries the received items of every slot on the
team, asked about or not, or, with no worker, runs `suggestFor(prep, slot)` per slot, which is
arithmetic with no I/O at all. Answering eight claimed slots through a single-slot path would have
re-fetched the tracker's 400 KB of check data eight times to answer one command.

A reply holding several slots gives each a summary line and three names, and stops at a
1,900-character budget, counting off any slots it could not fit rather than being cut in half by
Discord at 2,000. A list one name over the cap shows that name rather than `…1 more`. A reply about
one slot, named or the only live one the caller holds, walks everything the slot has in logic,
fifteen to a page (see "Pages for one slot").

**In a reply about several slots, a block lists only the soonest sphere with anything in logic,
and counts the rest.** `answerFromLogic` sorts the slot's in-logic locations by sphere and then
name, returns that sphere's names as `locations` and its number as `sphere`, and counts each later
sphere into `later` as `{ sphere, count }`, in sphere order. `total` is everything in logic and
`open` every unchecked location. Three more fields serve hints and pages: `hinted`, the in-logic
locations somebody has hinted, as `{ name, sphere }`; `hintedLocked`, how many hinted locations are
not in logic; and `all`, every in-logic location in the order a one-slot reply walks it. The
soonest-sphere block replaced one list run across every sphere, which showed the first few names
in logic and never said which sphere they came from.

The summary line after the slot name, with counts in thousands separators:

- **Several slots:** `sphere 1: 56 in logic · +1,177 later · 1,696 locked`, then the names and
  `…N more`. The line ends ` · ⭐ 1 hinted locked` while hinted locations are out of logic.
- **One slot:** `sphere 1: 228 in logic`, then a page of names, and an italic closing line,
  `Also in logic: sphere 2 (21) · 665 still locked · ⭐ 1 hinted still locked` (ZackLL1Warhammer on
  the 35-slot room, 2026-11-10). With nothing later it reads
  `Nothing later in logic yet · 3,825 still locked`, and with nothing later, nothing locked and no
  hinted location locked it is left out. With nothing in logic at all the block is
  `nothing in logic yet; 73 still locked.`
- **The sphere 1 fallback:** `sphere 1 only: 12 open · 40 further in`. For one slot the sphere 1
  list is paged the same way, and its closing line carries only the hinted count. An answer from a
  spoiler has no "further in" (see "The sphere 1 fallback").

"Locked" and "further in" are the rest of the slot's unchecked locations, `open` less `total`.
Locations in an unreachable remainder (see "The self-check") carry no sphere and read as
`sphere unknown`, counted after every numbered sphere.

**A slot with nothing to list gets no block in a reply about several slots.** A slot with nothing
in logic, a fallback slot with nothing open in sphere 1, and a slot with nothing left to check are
each named in the footer instead, as ``2 with nothing in logic yet: `A`, `B`.``,
`N with nothing open in sphere 1: …` and `N with nothing left to check: …`, at most ten names and
then `and N more`. The header counts only the slots given a block,
`What is in logic across 19 of your slots`, and reads `Nothing in logic yet across your N slots`
when every live slot went to the footer. A slot not in the room, or whose query failed, still gets
its one-line block.

**Slots are listed earliest sphere first** (`orderBySoonest`): slots with locations listed, by
their soonest sphere, then slots with no answer at all. `orderBySoonest` still sorts slots with
nothing listed between the two, which a several-slot reply no longer holds. Ties go by slot name,
ignoring case, so the same room always lists the same way. Claim order said nothing about where to
go, and it decided which slots the budget cut. Now the first block is the nearest thing to do, and
the budget cuts from the far end. On the room this shipped against, one player held 21 slots: 2
had nothing in logic and went to the footer, and 10 of the other 19 fit.

**Within a slot, hinted locations come first, and the rest go by sphere and then in natural
order**, so `Chest 2` comes before `Chest 10`, whichever source answered. The worker's own list
comes back in location id order within a sphere, and `answerFromLogic` re-sorts it by sphere and
then name. `suggestFor` sorts the table fallback's names once it has resolved their ids, and
`sphereOneFromRows` sorts the spoiler's the same way.

**Finished slots are skipped, and that is settled first** (`resolveSlot`), before any logic, sphere
or tracker work. A goaled slot can still have locations open, and the logic would list them. A
finished slot never goes into the worker's request, and `suggestFor` resolves the slot before it
looks for sphere data, so a finished slot is never told there is no sphere data. When `slotNames`
holds no slot that resolves (every one finished, or not in this room), `prepareSuggest` returns a
`settled` prep without touching the worker, the sphere files or the tracker, and `answerAll`
answers from `resolveSlot` alone. A player whose slots have all goaled is told so at once, rather
than after a minute-long rebuild that nothing in the reply would use. Finished slots are counted
off in the footer rather than given a block each: anyone deep into a big async has more slots done
than running, and a reply that is mostly "nothing left to check" buries the ones they can act on.
Naming a finished slot explicitly still answers about that slot.

**How a slot finished is often unknowable, and the reply does not guess.** Goal status is read back
from data storage at every connect, so it survives a restart. A release is not: it arrives once as
a live `PrintJSON`, and there is no key to re-read it from. `client.released` starts empty on every
boot and is refilled only with the releases this watch heard on this seed (see "Releases the bot
heard are kept" below). A slot released while the bot was down is therefore indistinguishable from
one that goaled without its client ever reporting it; both are simply at 100% checked. That third
state is carried as `how: 'complete'` and rendered as "finished".

This is not hypothetical. On the room this was built against, six slots were done: three carried
`client_status` 30 and three carried 0 while sitting at 100% checked, and all three of the latter
were releases. Calling 100%-checked "goaled" would have been wrong every time it mattered.

The relay filter is unaffected by any of this. A release checks every remaining location, so
`inferFinished` already catches released slots through the tracker's 100% column.

**Releases the bot heard are kept** in `data/archipelago_releases.json`
(`helpers/archipelagoReleases.js`), per `<watchId>::<seed>`, since nothing else holds one. A release
line calls `noteRelease` before the relay filter, so a channel with goal lines filtered out still
keeps it, and the store writes as soon as a release is new: the items a release hands out may all
be filtered, leaving no post to carry it, and `stop-bot.ps1`'s forced fallback ends the bot with
`Stop-Process -Force`, which skips every exit hook. On every connect `restoreReleases` puts the
current seed's list back into `client.released`. The store is durable (fsync before the rename,
and an hourly `.bak` it falls back on), unlike the catch-up record, which is rewritten after every
post and whose loss costs only a silent baseline. A watch's lists go with the watch, and the
configured room's go when /config points it at another room, running or not ("A tracker's list
of checks for finished slots"). The client
drops its releases when a server at the same address comes back on another seed, so none is kept
as the new seed's. Before this store, a restart forgot every release: `resolveSlot` called such a
slot `complete`, the relay caught it only once a tracker poll marked it fully checked, and
`!ap nexthide`, which does not count full checks, listed its items again.
`test/archipelagoReleases.test.js` covers the store and `test/archipelagoNextHideRoom.test.js` the
monitor's use of it.

**The item at a location is never shown, and no location is preferred over another for what it
holds.** Locations are ordered by hint, sphere and name and nothing else, and every hint is public
in the room already. The reply says where to go, never what is there, because the second sentence
is the spoiler. The worker's input is the items every slot has *received*, which the room's own
tracker shows anyone. Placements are read in two places, and no item from either reaches a reply:
the rebuild has generation's items put back into its locations, because some rules read what a
location holds (see "Rules that read placements"), and the self-check below replays what each
sphere handed out. Under the one such rule met so far, Dungeon Defenders', a location holding one
of its actions stays out of logic until the hero for that action has arrived, so a location
missing from an otherwise open area says a little about what it holds. Generation's sphere
numbers, which every reply shows, were computed under the same rule. **The one exception is a
setting each person turns on for their own answers**, `!ap nexthide`, which leaves out the checks
whose items go to finished slots (see "Leaving out what goes to finished slots"). Outside
`!ap next`, the Plex Media game reads what its own slot's locations hold in two places, its
waiting-on marks and the third tier of a polite exit's order, both from one `LocationScouts` per
seed per process, sent with `create_as_hint: 0`, which the room keeps nothing of. The answer stays
in memory and no item from it is shown: the marks give counts and receivers' names in the slot's
own player's private replies, and the order is never shown ("Waiting-on marks" and "A polite
exit" under "Plex Media world (Archipelago)"). `!ap trackerhide` reads, off the seed's multidata,
which slot each location of a claimed Divinity Original Sin 2 slot gives its item to, and keeps a
list in the room of the ones that only go to finished slots, for that slot's own player's tracker
("A tracker's list of checks for finished slots").

#### Hinted locations

**A location somebody has hinted leads the list, marked ⭐.** `hintedIn(client, slotId)` takes the
room's hints whose item is still to be found in the slot's world (`client.hintsToFindIn(slotId,
team)`, which leaves out found ones) and drops any with status 20, avoid, which the waiting player
sets on an item they do not want. Every other status counts, priority or not. A hinted location in
logic is listed ahead of everything else, from whatever sphere it is in, as `⭐ <name>`, with
` · sphere N` when N is not the slot's soonest sphere (` · sphere unknown` when generation gave it
no number); in a reply about several slots it takes one of the block's three places. A hinted
location out of logic is counted and never named: ` · ⭐ N hinted locked` on a several-slot line,
`⭐ N hinted still locked` in a one-slot closing line. Only an answer verified against the
rebuild counts these, since a sphere 1 fallback knows only what is outside sphere 1, and much of
that may be in logic. The footer adds `⭐ marks a location somebody has hinted.` only to a message
that shows a ⭐, so a slot cut for length takes the note with it. A hint the room has announced
names its item and its location, so the star tells nobody anything `!ap hints` does not.
`!ap hints` uses the same ⭐ for priority hints only.

On the 35-slot room on 2026-11-10, the asker's 24 slots held 31 hinted locations and none of them
was in logic, so the live run showed the counts and no starred name.

**A game may note its own locations.** `setGameDescriber(game, { next, hint })` registers one
describer per game name and returns a function that removes only that describer.
`describe(client, slotId, kind, query)` finds the slot's game in `client.slotGames` and never
throws: a describer that throws is logged and the reply stays as it was. `!ap next` asks it once
per slot about every listed location id, and each note it returns (trimmed, at most 48
characters) follows the location as ` 🚧 <note>`, on a hinted line and a plain one alike. A game
notes its locations from its player's progress, never from what they hold, so a note says nothing
`!ap next` does not already allow. The footer adds
`🚧 marks a checkpoint that waits until the gap shown is heard (Timesanity Strict).` only to a
message that shows a 🚧, and the length budget is measured with both marks' notes.

The `hint` half rides on the hint pings. `announceHints` asks the finder's game once per ping,
with `{watchId, seedName, team, slot, slotId, location, status}`, and a string it returns,
trimmed and cut to 300 code points (`hintNote`), goes on a new line under the ping, in a DM and in
the channel alike. Null, a blank string or a throw leaves the ping as it was, and a game with no
`hint` describer pings as before. `listHints` rows carry the hint's `status` too (0 from a server
that sends none), `avoid` (status 20) and `done` (its receiver has goaled or released, through
`goesNowhere` over one `goaledOrReleased` per call), for a game's own views to leave those hints
out.

#### Leaving out what goes to finished slots

**`!ap nexthide on` makes a person's own `!ap next` leave out every check whose item goes to a slot
that has goaled or released.** It is the one place the command reads what a location holds, so it
is a setting each person turns on for themselves (`helpers/archipelagoNextPrefs.js`,
`data/archipelago_next.json`), off for anyone who never did, and nobody else's answers change.
With nothing after it, it says which the caller has. The setting covers every room, but a leading
integer is still taken as a watch id, as everywhere else in `!ap`, and the switch is the one word
after it. Read as the switch, `1` and `0` are on and off, so a habitual `!ap nexthide 1` would have
turned it on for somebody asking what it was set to. A line with more than one word after any id
gets the usage line and changes nothing.

**Which slots are done** is `goaledOrReleased(client)`: the client's `goaled` and `released` sets,
this team only. A fully checked slot is left out of it, though `hasFinished` and the relay's
`skipgoaled` count one, because it can still be waiting on an item out of another world, and that
item's location is the check that matters most to it. `client.released` holds the releases heard
since the seed was first watched, restarts included (see "Releases the bot heard are kept"),
and a release announced while the bot was down is not in it.

**In practice the releases are what it catches.** Both seeds kept under `data/archipelago/seeds/`
on 2026-11-18 carry `collect_mode: auto` and `release_mode: auto` in their multidata, as this
install's `host.yaml` does, and a room hosted on archipelago.gg runs with the options its multidata
carries. MultiServer's `on_goal_achieved` then calls `collect_player`, which checks every location
anywhere that holds the goaled slot's items, so they are gone from `!ap next` before this setting
looks. `release_player` checks only the releasing slot's own world, so a slot the host releases
without a goal, a dropout, leaves its items unchecked in everybody else's. The 35-slot room had one
finished slot on 2026-11-18, ZackLL1Crab, goaled and auto-collected, and no release.

**Only the logic worker knows where items are, so it does the leaving out.** `answerAll` sends the
done slots as `finished` in the `inLogic` request, sorted, and only for somebody who asked. An
empty list still goes, and the `hidden: 0` that comes back shows the worker applied it. For each
asked slot the worker drops every unchecked location whose receiver, read from the multidata's
`locations`, is in `finished` or is an item-link group whose members all are, from `locations` and
`open` alike, and returns how many it dropped as `hidden`. A dropped location is never judged.
The state is built exactly as without the setting, since a rule elsewhere can still read the item
sitting there. A group whose members `link_items` dropped is never done. The sphere 1 answers of a
slot that did not verify, and of a seed that could not be rebuilt, are thinned the same way, since
both still come from the multidata.

**`answerFromLogic` carries `hidden` onto the answer**, a nothing-left answer included, and only
when the worker sent it. It also drops from the stars and from `hintedLocked` any hint whose
receiver is done (`goesNowhere`, the worker's rule applied to the hint's public
`receiving_player`), and only when the worker applied the setting, so a location still listed keeps
its star.

**The footer counts what was left out**, summed over every slot still in play:
`Nothing here says what is in them. 1,207 left out because their items go to slots that have goaled
or released.` A slot whose remaining checks all went reads `nothing left to check`. Sphere data
files have no placements (`archipelagoSpheres.js` drops the item column unread), so an answer from
them carries no `hidden`. Such an answer comes when the worker cannot start, or for the rest of a
command whose worker dies or stalls mid-question (see "The sphere 1 fallback"). For somebody with
the setting on, the footer then says
`Nothing was left out for slots that have finished: that needs this seed loaded from the Archipelago install.`
A sphere 1 answer from the worker itself, for a seed it could not rebuild, carries its count as
usual.

`test/archipelagoLogicHide.test.js` runs the real `ap-logic-worker.py` against a stand-in install
(an empty `python313.dll` and two small `Utils` and `settings` modules) and a multidata the test
writes, so the field names are checked across both languages. The rebuilt-logic path needs
Archipelago itself and is driven through `Logic.answer` with stand-in locations instead.
`test/archipelagoNextHideRoom.test.js` runs a real room watch: the command's `hideFinished`
reaching the worker through `suggestNextAll`, and a real `Release` packet surviving a fresh boot.

#### Pages for one slot

**A reply about one slot walks everything the slot has in logic, a page at a time.** `pagesFor`
takes `all` (hinted first, then by sphere and name) and fills pages of at most fifteen entries that
also fit the 1,900-character budget less the slot's line, the closing line and room for the page
line. The one exception is a last entry that fits: it goes on the full page before it rather than
on a page of its own, as a several-slot block shows a fourth name rather than `…1 more`. The
slot's line names the soonest sphere, and the walk puts an italic `_Sphere N_` line before the
first name of each later sphere, and again at the top of a page that starts inside one.
Every page repeats the slot's line and the closing line, and ends `_Page i of n_` when there is
more than one, so a page read on its own still says where it sits. A one-slot reply once carried a
heading per sphere inside its fifteen lines and lost it when the list stopped at the soonest
sphere; walking on into the later spheres brought it back.

The pages are rendered once, when the command runs, and kept by
`helpers/archipelagoNextButtons.js` under a token: `register({ userId, pages })` returns it, and
`row(token, page, total)` builds ◀ ▶, each button's custom id naming the page it turns to
(`apnext:<token>:<page>`), greyed out at either end. `app/music.js` hands it any click the
playback, book and read-along buttons did not claim, and `handle()` answers with
`interaction.update`, which edits the reply in place. A click shows the list as the command worked
it out rather than asking the worker again. **Only the asker can turn the pages**, since the reply
is one message the whole channel sees; anybody else gets a private "Only the person who asked can
turn these pages." A list is kept for 30 minutes after its last use, a page turn counts as a use,
and at most 50 are kept, the one used longest ago going first. A click on a list that has gone gets
a private "This list has expired. Ask for it again to see what is in logic now." The lists live in
memory, so `!restart`, which keeps the process, keeps them, and a stop and start of the bot drops
them. Every page goes out with mentions off.

Measured on the 35-slot room: ZackLL1Warhammer's 249 locations in logic made 17 pages and
ZackLL1Divinity's 561 made 38. The first two pages of each ran 580 to 814 characters, so the
fifteen-entry cap ended them well inside the budget.

#### Why spheres cannot say what is in logic

`!ap next` used to answer from sphere numbers alone. **If a location in sphere N had been checked,
every unchecked location of that slot in spheres up to N was offered**, on the reading that sphere
N had been reachable and spheres are ordered by what they require. That reading is unsound. A
sphere is what became reachable once every item from the spheres before it had been collected,
across the whole multiworld, so a slot's sphere 3 location can hang on an item still sitting in an
idle player's sphere 1, and a different sphere 3 check proves nothing about it. Measured on the
live 79-slot room: the rule listed 13,155 locations, and 11,409 of them could not be proven in
logic. The seed's own rules list 6,174 for the same room, and a rule that stays sound on spheres
alone would list 1,778. The rule is gone, and `soonestInLogic`, `soonestFromTable` and `reachOver`
with it.

**The web sphere tracker cannot help either, which was measured rather than assumed.**
`/sphere_tracker/<id>` is linked from every room page and looks like exactly the right source. It
lists only locations that have **already been checked**. Every slot's row count on the room this
was built against equalled its checked count exactly, and so did the totals, 13,768 against 13,768.
DaveSMetroid had 87 rows for 87 checks with its 13 unchecked locations absent entirely. It is a
record of what has been found, sphere by sphere, so asking it what to do next can only ever answer
"nothing". The code does not use it, and this paragraph is here so nobody re-derives that.

#### The logic worker (`scripts/ap-logic-worker.py`)

It imports the Archipelago install as a library, rebuilds the seed's multiworld with every rule in
place, puts generation's items back into its locations, checks that rebuild against the seed's
multidata, and then answers queries until stdin closes. Its module docstring holds the protocol.

**The install is a cx_Freeze build, and the worker loads it the way `ArchipelagoGenerate.exe`
does.** Its compiled modules load into the Python minor version it was frozen with and no other,
3.13 for Archipelago 0.6.7 and 0.6.8 (the 0.6.8 Generate log opens with
`running Python 3.13.15 (frozen)`). The worker reads that version off the `python3XX.dll` shipped
beside it and stops at once on any other. `bootstrap()` repeats the parts of cx_Freeze's own
startup that matter: an import finder for the extension modules cx_Freeze keeps flat in `lib/` (as
`lib/bsdiff4.core.cp313-win_amd64.pyd`), without which every world that imports one fails to load;
`sys.frozen` and `SKIP_REQUIREMENTS_UPDATE`, since `ModuleUpdate` otherwise pip-installs whatever it
thinks is missing into this Python at import; and `argv[0]` pointed at `ArchipelagoGenerate.exe`,
since a frozen process's `Utils.local_path` is the folder of `argv[0]`. The interpreter runs with
`-O -s -S -B`: `-O` because the frozen build was compiled with `optimize=1`, and an assert that
fires here but was stripped there would make the rebuild differ; `-s -S` so nothing installed into
this Python can shadow what `library.zip` ships; `-B` so nothing is compiled into the install's
folders.

**Nothing is written into the install.** An audit hook refuses any file opened for writing, and any
rename, removal, link, permission or timestamp change or new folder, under the install's path. A
rename, replace or move is checked at both ends, so moving a file out of the install is refused as
well as moving one in. `host.yaml`'s save-on-exit, the file dialog a world opens when it wants a
ROM (which would wait for a click nobody makes), and pip auto-updates are all switched off before
generation runs. Generation's own output goes to a temporary folder.

**The seed number comes from the spoiler inside the output zip, with the Generate log as a
spare.** A rebuild needs the seed's yamls, the apworlds and the seed number. The multidata has
only the seed name, which is derived from the number. Archipelago writes the number in two places:
the first line of the spoiler it packs into `output/AP_<seed name>.zip`
(`Archipelago Version 0.6.7  -  Seed: <number>`), and `<install>/logs/Generate_*.txt`, on a line
like `Generating for 79 players, <seed name> Seed <number> with plando: ...`. **Archipelago deletes
its logs after a week**, and the first version read only the log, so every seed stopped being
rebuildable seven days after it was generated. The worker now reads the spoiler first
(`seed_from_spoiler`) and uses `--seed` only for a seed generated without one. With neither there
is no rebuild, and every slot gets sphere 1 (see "When the rebuild cannot be made").

`--seed` comes from the bot's copy of the seed (`seed.json`, see "The bot's copy of a seed"), or
else from `findGeneration` on the Node side, which reads the first 128 KB of each log, newest
first, and matches on the seed name, because a run that failed and was retried leaves a log per
attempt under a different seed. A seed that is not found is only searched for again once the
logs folder's modification time moves. A miss is not a failure: the worker is started without
`--seed`.

**Generation runs unchanged up to the fill, and stops there.** `Generate.main` re-rolls the yamls
with the real seed number before anything imports worlds: options are rolled from the global
`random` right after it is seeded, and a world that draws from it at import has to draw at the same
point it did in the real run. The yamls are the bot's copy, `--players-dir`, handed to Generate as
its own `--player_files_path`. Without a copy, `select_players` reads every yaml in the install's
`Players` folder and keeps the files whose players are all named like the seed's slots (a
`{player}` or `{number}` in a name matches as a pattern, and a weighted name keeps its file), then
copies those to a temporary folder for Generate. On 2026-11-10 it picked the seed's 35 out of 40
and verified 35 of 35. The options that are the run's own and not the yamls' come from the run,
since `host.yaml` may have changed for the next async: `--plando` carries the plando options the
Generate log recorded (kept in the copy's `seed.json`), and the race flag is cleared, because a
race seed was refused earlier and the flag would reseed the roll from the clock. A re-roll that
names a different seed means the number belongs to some other seed, and there is no rebuild.

**The rolled yamls are then compared with the multidata, slot by slot, before anything is built.**
The seed name comes from the number alone, so the check above cannot notice a yaml folder that has
moved on to the next async. Players are numbered in file name order, so one yaml added or removed
renumbers every slot after it, and one added after the last adds a slot. Every rolled slot's name
and game has to match the multidata's `slot_info` (item-link groups left out), and a mismatch ends
the rebuild with how many slots differ and the first of them, which the bot log records. The whole
seed then gets sphere 1 only. The check runs before the half-minute build, so a stale folder fails
fast. It fired live on 2026-11-10 at 23:20 UTC, before the bot kept a copy:
`the Players folder no longer matches seed 22585070207533418417 (5 slot(s) differ, first slot 36)`.
Five `ZackMafia*.yaml` for the next game had gone into `Players` that morning, sorted after the
seed's 35, and rolled as slots 36 to 40. The message now reads `the yamls no longer match`, since
the folder is usually the bot's copy.

**An item-link group is told by its slot type** (`is_group`). Both this
comparison and `select_players` leave groups out of the expected players, and both once took a
group to be a slot with a non-empty `group_members`. `link_items` drops every member of a link with
nothing left to share, and a Plex Media link always has nothing, since the world empties its pool:
the group stays in `slot_info` with `group_members` empty and slot type 2. Counted as a player, it
failed every seed whose Plex Media YAMLs named an item link with `the yamls no longer match ...
first slot 3`, and `!ap next` answered the whole room from sphere 1. A slot is now a group when it
lists members or its type has the group flag (2) set; scenario F of `apworld/tests/test_generate.py`
runs both functions on such a seed.

`Main.main` then runs as it is, with `distribute_items_restrictive` and `flood_items` swapped for a
function that raises with the multiworld in hand. Everything that decides logic (options, regions, rules, entrances, events,
locked items) is settled by then; the fill only places items, and it is where the nine minutes of a
full run go. `--skip_output` matters only for what it skips before that point, the
`assert_generate` stage, where worlds go looking for ROMs. Worlds' `stage_post_fill` hooks are run
afterwards, because some set logic state there from the item pool and the rules alone (Super
Metroid's `onlyBossLeft`, which every `CollectionState` copies). One that needs placements fails
and is skipped, and the self-check catches what that costs. A seed generated in race mode is not
rebuilt, since it cannot be reproduced.

**Evaluation is Universal Tracker's, strict tier only** (`TrackerCore.updateTracker`), against
**one state holding every slot's received items** (`Logic.state_for`), the way generation's sphere
search held every player's items at once (see "Rules that read placements" for the rule that made
this necessary). Each `inLogic` request builds one fresh `CollectionState`, since some worlds keep
logic caches on the state, and answers every slot it asks about from it. Received items arrive per
slot as `[item, location, flags]` and are recreated with the classification set from the flags
exactly: generation can end with a classification `create_item` would not give (surplus copies of
a counted item are made useful or filler, and some worlds upgrade classifications after the fill),
and matching it is what reproduces the seed's spheres. **An item nobody found is the exception.**
`/send`, `/send_multiple` and `!getitem` hand one out from location -1 with flags 0, whatever it
is, and forcing those flags would turn a key given out that way into filler that opens nothing. An
item with a location below 0 keeps `create_item`'s own classification, OR'd with the flags. The
flags also pick between two names sharing one id, which Kingdom Two Crowns does with 755177. Start
inventory is not in the tracker's received list, and `CollectionState` collects the multiworld's
precollected items itself. **Only events are swept**, every slot's (locations with no address):
every other location now holds its real item, and sweeping those would hand out everything
reachable as if it had been checked. The answer is every unchecked location of the slot that the
state can reach, each as `[id, sphere, name]`, the name from the data package inside the
multidata. A request carrying `finished` first drops the locations whose items go to those slots
(see "Leaving out what goes to finished slots"). A state that cannot be built answers every slot
asked about from sphere 1, with the error as the reason.

**Worlds print freely while they import**, so the worker points file descriptor 1 at stderr before
importing anything and keeps a duplicate of the real stdout for the protocol alone: JSON lines,
`progress`, `ready` and `fatal` events, and replies matched to requests by id.

#### Rules that read placements

**Generation's items are put back into the rebuilt locations before anything is checked**
(`inject_placements`), because a rule can depend on what a location holds. The Dungeon Defenders
apworld (`custom_worlds/dungeon_defenders.apworld`, world version 0.8.2) has such a rule. Its
`stage_pre_fill` wraps the access rule of **every location in the multiworld, whatever its game**
(`hero_logic.install_hero_order_rule`): a location holding one of Dungeon Defenders' actions, a
defense or an ability, is in logic only once the Dungeon Defenders player has the hero that action
belongs to. The wrapper reads `location.item` and the Dungeon Defenders player's items. A rebuild
stopped before the fill has nothing in its locations, so the wrapper passed everywhere and the
rebuild came out looser than the real seed. A state holding only the asking slot's items never
holds the Dungeon Defenders player's heroes either, which is why every query now shares one state.

The 35-slot seed of 2026-11-09 has one Dungeon Defenders slot (18). Its first worker, the evening
the seed was generated, verified 27 of 35 slots. All eight failures were other games, and all were
early, the rebuild reaching locations sooner than generation had: slot 4 (Cyberpunk 2077) at
`sphere 1: 0 missing, 23 early`, and slots 7, 15, 16, 17, 20, 29 and 30 with 1 to 4 early in
sphere 1 or 2. With the items put back and one state for every slot, all 35 verify.

`inject_placements` takes the item pool's own `Item` objects and puts each where the multidata says
it went, matched on receiver, item id and flags the way the fill handed them out, then on receiver
and id alone; an item the pool cannot supply is made fresh with `create_item`. A location that
already holds an item (an event, a locked item) is left alone. An item whose multidata flags say
progression becomes progression if it is not already, which is how a classification a world
changes after the fill (Stardew Valley's) reaches the rebuild. The counts placed, made and missing
go out in the `ready` event as `injected`.

#### The self-check

**Every slot is checked against the multidata before any answer from the rebuild is trusted.** Its
location ids have to match, and then generation's own spheres are replayed. Sphere k is exactly
what became reachable once every item from the spheres before it was collected, every slot's at
once, so the replay builds one state the same way. It starts from the precollected items; at each
sphere, the locations of a slot that the state newly reaches have to be exactly that slot's
locations in that sphere; then every item that sphere's locations handed out is collected, through
the same item code the queries use, and the events are swept. Anything missing means the rebuild is
stricter than the real seed and anything extra means it is looser; either way that slot is answered
with sphere 1 only. Items received by an item-link group are credited to every member. An
exception while evaluating one slot fails that slot's check with the error as its reason, and one
while collecting or sweeping fails every slot not yet judged with `the replay failed: ...`.

The replay used to run per slot, each slot holding only the items it had received, through the
query path. That caught a slot whose rules read another slot's items, by failing it: it failed
eight on the 35-slot seed (see "Rules that read placements"). The shared state answers those rules
the way generation did, and the same eight pass.

**The last sphere in the multidata may not be a sphere.** When generation leaves locations
unreachable it yields an empty sphere and then all of them, and `Main.py` drops the empty one, so
the multidata's last entry is either a real sphere or that unreachable remainder, with nothing in
the file to tell them apart. The rebuild tells them apart: with every earlier item, the remainder's
locations are reachable or they are not. That is one fact about the whole multiworld, so every slot
with locations in that entry votes on it. **When the votes disagree, every slot that voted either
way falls back to sphere 1**, whichever side had more votes: two readings of one fact cannot both
be right, and nothing says which is. `lastSphereUnreachable` in the `ready` event is then `null`, rather than
`true` or `false`. A slot with no locations in the last entry has no vote and keeps its verdict.
When the slots agree it is unreachable, its locations carry no sphere number in an answer and sort
after every numbered one.

The worker then announces `ready` with a verdict per slot, and the bot log records how many passed
and names each one that did not, with the reason. Verified live on the 79-slot room: 79 of 79 slots
passed, the worker was ready about 38 s after starting, and one request covering all 79 slots took
303 ms. Those numbers were measured before the spoiler seed number, the Players comparison and the
`/send` classification rule were added. On the 35-slot room of 2026-11-09 (Archipelago 0.6.8), with
the items put back and the shared state: 35 of 35 slots passed, the replay itself took 0.56 s, the
worker was ready 28 s after it started (the bot copied the seed first), and one request for 24
slots took 184 ms from the bot's side.

#### When the rebuild cannot be made

**A rebuild that fails leaves the worker running, answering every slot from sphere 1.** Yamls that
no longer match the seed, no seed number in the spoiler, the bot's copy or the logs, a race-mode
seed, and an exception anywhere in the rebuild or the placing all end the same way. The multidata
alone still says what sphere 1 is, so the worker skips the self-check, announces `ready` with every
slot unverified and the cause in `rebuildError`, and answers each slot with its unchecked sphere 1
locations, from the multidata's own location ids and named from its data package. Loading the
install, or a multidata for another seed, still ends the worker with `fatal`.

Before, every one of these ended the worker with `fatal`, and the bot then needed sphere data
files, which a seed generated here only had once somebody ran `scripts/extract-spheres.py` by hand.
On 2026-11-10 the 35-slot room had none, so its `!ap next` answered with a request for one, and
the command it printed did not paste into PowerShell (see "The sphere 1 fallback"). `waitFor` logs
the case as one line, `logic worker ready in N s, answering sphere 1 only until the cause is fixed
(it tries again after 10 minutes): <cause>`, rather than one per slot with the same cause, and
stamps the worker `degradedAt`. **`choose()` replaces a worker in this state** at the first
`acquire` or `prewarm` ten minutes later (`FAILURE_RETRY_MS`), or at once when `locateSeed` finds a
copy of the seed's yamls the worker was not started with (`worker.playersDir`). A healthy worker is
never replaced that way, whatever happens to the copy since: it has already rolled what it needed.
The first version kept a worker in this state until the bot was stopped and started.

#### The Node side (`helpers/archipelagoLogic.js`)

`locateSeed` finds what the worker needs, or says which piece is missing: the install
(`archipelagoInstallDir`, `C:\ProgramData\Archipelago` by default, blank for off), its Python
version from the `python3XX.dll`, the output zip at `<install>/output/AP_<seed name>.zip`, and the
bot's copy of the seed, which it makes on the way if it can (see "The bot's copy of a seed").
**The zip, or the copy's zip once the output folder has lost it, is what says the seed was
generated here**, and with neither the reason is `not-generated-here`. The seed number comes from
the copy's `seed.json`, else from the Generate logs as a spare, and is `null` when neither has it.
`--seed` goes on the worker's command line, after `--multidata`, only when it is known,
`--players-dir` only when there is a copy, and `--plando` only when the copy's `seed.json` or the
Generate log recorded the run's plando options.

Each miss carries a reason code and a `detail`. **The reply shows only a short phrase for the
code** (`LOGIC_UNAVAILABLE` in `commands/archipelago.js`: "this seed was not generated here", "the
Python it needs is not installed", and so on) and never the detail, which holds paths on the host
and the worker's own error text. That covers the footer note on a sphere 1 answer and the lead of
the reply that asks for sphere data. For `failed` the phrase points at the bot log, which has the
detail, and for a start that failed the last five lines of the worker's stderr too. A slot that
failed its self-check reads as `unverified`, "the rebuild did not match this slot", and every slot
of a seed whose rebuild could not be made as `rebuild-failed`, "the seed could not be rebuilt; the
bot log says why", since that cause is the seed's and not the slot's.

`resolvePython` uses `archipelagoPython` when it is set, and otherwise asks the Windows launcher
(`py -3.13`) for its `sys.executable`. **The worker runs on that `python.exe` directly, never
through `py`**: the launcher starts Python as a child and waits on it, so killing the launcher
would orphan the half-gigabyte process under it. A launcher that finds nothing is asked again next
time, so installing Python is picked up without a restart.

**One worker, started when its room connects, then kept while its seed is watched.** Loading every
world and rebuilding a big seed takes about half a minute and about 0.5 GB, so it is done once per
seed, before anybody asks. On every `connected` status of a room-URL watch the monitor calls
`prewarm(seedName, { label })`, which runs `acquire()` in the background, so the first `!ap next`
after the bot starts finds the worker ready. `prewarm` does nothing while `archipelagoInstallDir`
is blank. While a worker for another seed is alive it stops after `locateSeed`, which has made the
seed's copy by then, and answers `busy`: only one worker runs, and taking it from a room somebody
is using would cost them the wait instead. That check is made in `choose()`, in turn behind any
`acquire` already queued, so a prewarm arriving while a player's worker is being chosen sees that
worker rather than an empty slot. A reconnect calls it again and gets the running worker back.
`!restart` keeps the room's socket, so no `connected` fires and the worker carries on. A seed that
was not prewarmed, such as a second room's, starts its worker on its first `!ap next`. Before
`prewarm`, every first `!ap next` after a restart waited out the whole load.

`acquire(seedName, { onWait })` starts it, and calls `onWait` once before waiting on a worker that
is still starting, which the command uses to edit its status message to say the seed's logic is
loading. Callers that arrive during a startup share it. The worker is keyed
`<install>|<seed name>`, and a different seed, or a different install, replaces the running worker
rather than adding a second, since each holds a whole multiworld. It is stopped:

- **When the last watch on its seed ends**: `!ap unwatch`, or the configured room removed in
  `/config`. The monitor's `releaseLogicFor` calls `release(seedName)`, and leaves the worker alone
  while another watch is on the same multiworld. A watch restart is not an end, since the next
  `!ap next` would pay for the rebuild again.
- **When the configured room is pointed at a different room**, through the same `releaseLogicFor`.
- **When `archipelagoEnabled` is switched off, or `archipelagoInstallDir` is blanked**, as the
  setting is saved. `applyConfig` calls `configChanged()` first on every `archipelago*` save,
  whether or not the monitor is on, and it stops the worker when the install is blank; switching the
  monitor off calls `stopAll()`. Before this, both only stopped new rebuilds and left a running
  worker holding its memory until the bot exited.
- **When a query gets no answer in 60 s.** The worker answers one request at a time, so a stalled
  one holds up every question behind it. The timeout logs, marks the worker as stopping and kills
  it, and the next `!ap next` starts a fresh one.
- **When the bot exits.**

A worker gets five minutes to become ready (38 s measured idle; the same machine has taken four
times as long for a generation with other work running beside it) and 60 s per query. It keeps the
last 40 lines of its stderr, and the last five go into the bot log when it fails. **A spawn that
throws** instead of reporting an `error` event (a `.cmd` given as `archipelagoPython` is one) is
caught in `LogicWorker.start()` and leaves the worker exited, so the start fails at once rather than
leaving every later `!ap next` waiting five minutes on a process that never existed. Anything else
that throws while `acquire()` chooses a worker comes back as `failed`.

**A failed start is remembered for ten minutes** (`FAILURE_RETRY_MS`), under the same
`<install>|<seed name>` key. The cause is on disk and usually stays there, so this stops every
`!ap next` from paying another minute for the same failure. **Saving a different
`archipelagoInstallDir` or `archipelagoPython` forgets every remembered failure** and the cached
Python lookup, so a fix is tried by the next `!ap next` rather than ten minutes later. It also
tells whoever listens (`onSettingsChanged`), and the monitor ends `!ap trackerhide`'s read
back-off the same way.
`configChanged()` compares against the settings it saw last, and its first call, at boot, only
records them. **A worker stopped on purpose is not remembered as failed** (`worker.stopping`): one
replaced by another seed, or released because its watch went, while it was still starting would
otherwise hold its seed on sphere 1 for ten minutes. A worker that dies or stalls mid-question is
not remembered either; `answerAll` answers that command from sphere 1 (see below), and the next
`!ap next` starts a fresh worker. A rebuild that cannot be made still ends in `ready` (see "When
the rebuild cannot be made"), so nothing is remembered for it either.

#### The bot's copy of a seed

**The bot copies a seed's yamls and multidata the first time it can** (`seedSnapshot`), and the
worker rolls that copy from then on. The install's `Players` folder belongs to whatever async is
generated next, and the rebuild needs exactly the yamls the seed was rolled from. The 35-slot seed
was generated on 2026-11-09 and verified 27 of 35 slots that evening; the next morning five
`ZackMafia*.yaml` went into `Players`, and every rebuild after that failed the slot comparison
(quoted under "The logic worker"), with nothing about the seed itself changed.

`findGeneration(apDir, seedName)` reads the Generate log that names the seed and returns its
number, the log's path, the run's plando options (`with plando: ...` on the seed line), when the
run started (the log's creation time; its write time is the end of a run that can take ten
minutes) and the yamls it rolled, from lines like `P12 Weights: ZackLL11800.yaml >> <description>`,
each file once and in order (a yaml holding several players is named once per player).
`findSeedNumber` now returns that number and nothing else. `hostPlayersDir(apDir)` reads
`player_files_path` from `host.yaml`, relative to the install unless absolute, and `Players` when
it is not there. It takes the first such line in the file, which is the generator's; Universal
Tracker keeps a `player_files_path` of its own further down.

**A copy is made only when every yaml the log names is still in that folder and none was saved
after the run started**, since a yaml edited after the run would carry the edit rather than what
the seed rolled. The check reads each file's write time only. Windows also moves a file's change
time for attribute and metadata updates that leave its text alone. On 2026-11-10 one of the
seed's yamls had a change time of that evening, a day after the run, while its write time was
still from before the run and the rebuild from it verified 35 of 35, so a check on the change time
refused a good copy. A yaml overwritten by a copy that
keeps an older write time gets past this, and the worker's name, game and sphere checks catch it.
Yamls the log does not name are left behind, which is what makes a crowded `Players` folder
harmless. When a copy cannot be made, the bot log says which file stopped it, once per seed and
cause (`no copy kept of seed <seed>'s yamls: <file> has changed since the seed was generated`, or
`<file> is no longer in <folder>`), and the worker picks the seed's yamls out of `Players` by name
(`select_players`, under "The logic worker"). **The copy can
only be made while the Generate log exists**, and Archipelago deletes its logs after a week, so a
seed the bot first sees more than a week after it was generated gets none.

The copy is `<seedsDir>/<seed name>/`: `players/` with the yamls, `AP_<seed name>.zip` (the output
zip, byte for byte), and `seed.json` (seed name, number, plando options, file list, log path and
when it was saved). It is built in `<seed name>.partial` and renamed into place, with `seed.json`
written last, so a copy cut short is never read as a finished one, and an existing copy is used as
it is.

**One copy of a seed is made at a time, and every caller shares it** (`snapshotsMaking`). The
prewarm and `!ap trackerhide`'s read both look a seed up as its room connects, and two copies at
once went through the one `.partial` folder: the second's `rm` took yamls the first had copied,
the short folder was renamed into place, and every rebuild of the seed failed on it from then on.
Found in review on 2026-12-01. `test/archipelagoLogic.test.js` starts two lookups of a 40-yaml
seed 0, 1, 2, 4, 8 and 16 ms apart and asks for one whole copy each time; without the lock it
failed in 3 runs of 3.

`seedsDir` is `PLEXBOT_AP_SEEDS_DIR`, else `data/archipelago/seeds`, gitignored with the rest of
`data/archipelago/`. Under the test runner no copy is made unless that variable is set, the gate
the other stores use. A new copy is logged as `kept a copy of seed <seed>'s <n> yaml(s) and
multidata in <folder>`; the 35-slot seed's takes 2.4 MB. Nothing deletes a copy.

The copy also outlives the install's own files: its zip stands in for the output zip once that is
gone, and its `seed.json` keeps the number of a seed generated without a spoiler after the Generate
log is deleted.

#### The sphere 1 fallback

**Sphere 1 is the one sphere every slot can always enter.** Generation found it reachable with
nothing but the starting inventory, so it is in logic at every point in the game. `!ap next`
answers with it whenever exact logic is unavailable, in four cases:

- **For the whole seed, from sphere data files**, when there is no worker: `archipelagoInstallDir`
  is blank or holds no install, the room has not named its seed yet, the seed was not generated
  with that install (no output zip and no copy), no matching Python is found, or the worker failed
  to start. `prepareSuggest` then loads sphere data (`ensureSpheres`) and `suggestFor` answers each
  slot from it, through `sphereOneFromTable` for the multidata table and `sphereOneFromRows` for a
  spoiler. The footer carries the reason as its short phrase.
- **For the whole seed, from the worker**, when it started but the rebuild could not be made
  (yamls that no longer match, no seed number, a race-mode seed; see "When the rebuild cannot be
  made"). Every slot is answered the way a slot that failed its self-check is, below, and the
  footer gives the phrase for `rebuild-failed`, "the seed could not be rebuilt; the bot log says
  why". Such an answer counts no hinted locations as locked, since it knows only what is outside
  sphere 1.
- **For the rest of one command**, when the worker dies or stalls mid-question. That happens after
  `prepareSuggest` has handed over a worker, so it is `answerAll` that catches it: it logs the
  error, loads sphere data itself and answers every slot through `suggestFor`, with the reason
  `failed`.
- **For one slot**, when the worker is running but that slot failed its self-check, including every
  slot that voted in a disagreement over the final sphere, or when evaluating that slot's query
  throws. The worker answers it with its unchecked sphere 1 locations, built from the multidata's
  own location ids for the slot rather than the rebuild's, so a slot the rebuild got wrong is still
  answered about its real world. No sphere files are involved, and the footer gives the phrase
  for `unverified`, "the rebuild did not match this slot". `answerAll` logs a warning for each
  slot whose answer is missing or carries an error.

From the worker or the multidata table, the answer also counts every unchecked location of the
slot (`open`), so a block reads `sphere 1 only: N open · M further in`, or
`nothing open in sphere 1; M further in.` once sphere 1 is done. In a reply about several slots, a
slot with nothing open in sphere 1, from any source, is named in the footer instead.

**An answer from a spoiler carries no count and never says a slot has nothing left.** Its
Playthrough lists only the placements the seed's completion needs, so running out of its rows says
nothing about the slot being done, and the number of rows still unchecked is a count of required
items still out there, which is a hint. `suggestFor` sets `open` to `null` on that path, and a
block reads `sphere 1 only: N open` with no "further in", or
`nothing open in sphere 1 that the spoiler lists.` A slot the spoiler has no rows for at all reads
the same way. The Playthrough also lists events (boss kills, goals), which no tracker ever reports
checked; once the game's data package has loaded it tells the two apart, and until then events are
left in.

With neither logic nor sphere data, the reply leads with the short phrase for why the logic was
unavailable and then says how to get sphere data. For a seed generated here (any reason but
`not-generated-here`, `no-seed`, `disabled` and `no-install`) that is one command to run from the
bot's folder, with the real path filled in and quoted so it pastes into PowerShell as it stands:
`python scripts\extract-spheres.py "C:\ProgramData\Archipelago\output\AP_<seed name>.zip"`. The
zip it names is one that is there, the install's output, else the bot's copy (`keptMultidata`).
The first version printed `<Archipelago>/output/AP_<seed>.zip`, and PowerShell rejects `<` as a
reserved operator before running anything. With no zip in either place, and for any other seed, it
names the spoiler's path relative to the bot's folder, `data\archipelago\spoilers\<seed name>.txt`.
Now that a rebuild that fails is answered by the worker, this reply is left for a seed whose worker
cannot run at all.

#### Where the spheres come from

Two sources, and they are not close in quality. **Both now serve only the sphere 1 fallback.**
`RoomInfo.seed_name` names the file either way, which is the same identity the goal tally and the
hint store key on.

**The multidata's own sphere table, which is the good one.** Generation already worked this out and
wrote it down: the `.archipelago` multidata carries a top-level `spheres` field, a list of spheres
each mapping player to the location ids reachable in it, covering **every** location rather than
only the progression ones. `scripts/extract-spheres.py` lifts it into
`data/archipelago/spheres/<seed_name>.json`. It is keyed by location id, which is also what the
tracker reports, so the two sides compare directly and the data package is consulted only to name
the handful about to be shown. A slot whose package has not finished downloading still gets a
correct answer.

It needs the multidata, so it is available only for a multiworld generated on this machine
(`<Archipelago>/output/AP_<seed>.zip`). Such a seed normally gets exact logic, so the table is for
one whose logic worker cannot start at all, such as on a machine without Python 3.13. A `Players`
folder that has moved on to the next async no longer calls for it: the worker rolls the bot's copy
of the yamls, and a rebuild that fails anyway is still answered from sphere 1 by the worker.

**The seed's spoiler log, which is the last resort**, at `data/archipelago/spoilers/<seed_name>.txt`.
Its Playthrough section lists placements whether or not anyone has reached them, but only the ones
the seed's completion depends on. **Measured: 1,728 rows against 14,783 locations, 11.7%.** For one
slot it was 43 of 529. Under the old reach rule, after checking 42 of those the command reported
"nothing reachable yet" while **41 locations sat open and every one of them in logic**. That is what
motivated the multidata path: the spoiler had run out of things it could see, and said so in a way
that read like a logic wall rather than a data wall. The same slot against the multidata table
answered 41 reachable, 0 beyond.

The preference is not a tie-break. A spoiler left in place beside an extracted table is ignored.
A table that parses but holds no slots falls through to the spoiler rather than being trusted,
because a slotless table answers "nothing left" for every slot in the room, which reads as
everybody being finished.

**The files are rechecked on every `!ap next` that falls back to them, so the order they arrive in
does not matter.** Sphere data was first loaded once per seed and held for the life of the watch.
That made the priority above only true at load time: drop a spoiler, let somebody run the command,
then extract the table, and the watch went on answering from the spoiler's tenth of the locations
until a restart, with nothing to say a far better source was sitting beside it. `ensureSpheres` now
compares a fingerprint of both candidate files (size and modification time, two stats and no reads)
and reloads only when it moved. Either half alone misses a case: a re-extraction can land on the
same size, and a copy tool can keep the old timestamp. The fingerprint is taken before the load, so
a file changing mid-load leaves one that is already stale and the next call catches it, rather than
one matching content that was never read.

Two rules keep a reload from breaking a call already under way, both found by review and
reproduced before they were fixed:

- **Each call answers from the record it chose.** `prepareSuggest` picks the sphere data and then
  awaits a multi-second tracker fetch; `ensureSpheres` returns the record, and `suggestFor` reads
  that snapshot rather than `state.spheres`. Reading the live field let a second `!ap next` in the
  gap drop it, and the first call threw `Cannot read properties of null`.
- **While the held record's own file is still on disk, a failed or downgraded load does not cost
  it.** Windows copy tools hold the destination open exclusively, so every read during a copy
  fails with `EBUSY`. That went wrong two ways, both reproduced with real `copy`, `robocopy` and
  `Copy-Item` runs: with nothing else to load, dropping the record told the user there was no
  sphere data with the file sitting right there; and with a spoiler beside the table,
  `loadSpheres` quietly fell back to it, so a copy over the table switched every answer to a
  tenth of the locations for its duration, and a location was seen vanishing from a reply
  mid-copy. Now, if the held record's own file is present (`sourcePresent`) and the load came back
  empty or lower-ranked (`sourceRank`), the held record keeps answering and its fingerprint is left
  alone so the next call tries again. The warning is logged once per state of the disk.
- **Once the held record's own file is gone, it is not answered from memory**, even if some other
  file is present. The first version of this rule asked whether *anything* was on disk, so deleting
  a wrong table while a spoiler with no Playthrough sat beside it changed nothing, indefinitely.
  An upgrade, a table appearing beside a held spoiler, always goes through.

**Checks and received items come from the tracker's JSON API, not its HTML.** The per-slot page
carries a plain `Location | Checked` table and was the first thing tried. It is not usable: a game
with a custom tracker in the web host renders something else entirely, and Super Metroid's page had
no such table at all, which is why one slot silently reported nothing checked. `/api/tracker/<id>`
answers identically for every game, in ids. `readProgress` takes both halves from one read:
`player_checks_done` for the checked location ids, which the client's data package turns back into
the names a spoiler uses, and `player_items_received` for what the logic worker evaluates, where the
server has already copied an item-link group's items to every member. Each received item is a
NetworkItem `[item, location, finder, flags]`, and `answerAll` sends the worker
`[item, location, flags]`: the location is what tells an item handed out by `/send` or `!getitem`
(location -1) from one somebody found (see "The logic worker").

Spoilers are gitignored with the rest of `data/archipelago/`, and parsed so the item and receiver
columns are dropped where they are read rather than carried around and filtered later.

### A tracker's list of checks for finished slots

**For a claimed slot whose player turns it on with `!ap trackerhide`, the bot keeps a list in the
room's data storage of the slot's locations whose item only goes to slots that have goaled or
released.** The Divinity Original Sin 2 PopTracker pack, a project of its own (pack 0.1.0, for
dos2.apworld 0.9.1), reads that list for its own slot and hides those checks, so its map shows only
the containers that still hold something for a game in play. The pack's `docs/BOT-RELAY.md` is the
contract for the key and its value, and its `tools/relay-client.mjs`, a writer that takes its
placements from `LocationScouts`, is what this was checked against.

**The key** is `plexbot_finished_<team>_<slot>`, from the slot's own team and slot numbers
(`keyFor` in `helpers/archipelagoTrackerHide.js`). **The value** is
`{"version": 1, "seed", "updated", "finished_slots", "for_finished"}` (`valueFor`): the room's seed
name, unix seconds, the finished player slots sorted, and the listed location ids ascending. The
list covers every location of the slot, checked or not. The pack counts only unchecked ones, so a
check needs no rewrite. A location is listed when its receiver is finished, or is an item-link
group whose members all are (`goesNowhere`), the rule `!ap nexthide` applies. A fully checked slot
does not count, since it may still be waiting on an item. An item-link group is left out of
`finished_slots`: a real server reports every group as goaled from the start (`always_goal`), and
`goesNowhere` judges a group by its members anyway.

**One watch keeps each list: the watch whose claim turned it on.** It writes the key into its own
room from what it knows, and no other watch writes it or clears it. A room is the address the watch
connects to and the seed found there (`trackerRoomId`: the room URL or host:port, then the seed
name), so two rooms of one seed, such as a seed hosted again or a second room made from its page,
each keep their own list, from their own goals and releases, in data storage of their own.
**Turning it on is refused while another watch of the room has the slot on, or while somebody else
holds the slot there** (`trackerOwner`, `trackerRival`). Both read the saved claims, so a watch that
is paused, refused or not connected yet still counts. For the refusal, a watch of another address
counts as the room once both have read the same seed: a room URL and a host:port can be one room,
and two watches keeping one key would overwrite each other. The cost is that two rooms of one seed,
such as a race, cannot both keep a list for one slot name. The second is told which watch keeps it.

What goes into a write:

- **Which slots it is for** (`trackerSlots`): this watch's claims with `trackerHide: true` whose
  slot is in the room, is no item-link group, and plays a game in `GAMES`, which holds
  `Divinity Original Sin 2` alone. A key no tracker reads would only tell the room something.
- **Which slots are finished** (`trackerFinished`): `goaledOrReleased` on this watch, this team
  only.
- **What the key held before**: the record keeps the finished slots each key was last written
  with, and every write adds to them, so a list only grows within a room, even once the watch has
  lost a release it heard (the configured room forgets its releases when it is pointed elsewhere,
  below). A slot cannot un-finish.

**This replaced a per-room union after review on 2026-12-01.** The build before it (91ac1d4) worked
each key out over every watch of the multiworld that had read its room in this process, and a
second user's claim with it off vetoed the list. Review found it acting on partial views: after a
restart the first watch to read the room decided alone, and could clear a list another watch's
claim still wanted and drop its record; a watch not connected yet could neither keep a list nor
veto one; `off` on one of a person's two watches said the list was cleared while the other kept it;
and rooms were told apart by seed name alone, so a release in one room of a seed went into the
other room's list. With one keeper, read from the saved claims, none of those paths exist. The veto
survives as the refusal above, made when the list is turned on. **A claim somebody else makes after
a list is on does not stop it**; the slot's claimant or the bot owner turns it off.

**Where the placements come from.** `logic.readReceivers(seed, slots)` runs the logic worker in a
one-shot mode, `--receivers`, that reads the seed's multidata, answers with every location of each
slot and the slot its item goes to (an item-link group's own number for a link item, and no item
ids), and exits: about a third of a second on the tests' stand-in install. **It never touches the
worker `acquire()` hands out**, which serves `!ap next` for one seed at a time. The first build
asked that worker instead, and review found what that cost: a tracker read stopped another room's
worker and could abort an `!ap next` already under way there; a read that was itself stopped was not
remembered, so every status change in the room took the worker again; and the 10-minute retry
restarted a worker that failed to start while stopping the other seed's each time. The answer is
kept in memory per seed and slot (`keepReceivers`). One read of a seed runs at a time for all its
watches (`trackerReads`), and a run that waited on another's read looks again afterwards and reads
only what that read did not answer. A slot the multidata has no placements for is remembered and
never read again (`markUnreadable`). A read that fails waits 10 minutes before the next
(`trackerBackoff`, `trackerTiming.retryMs`), whatever asks in between; status changes ask often,
one for every player joining or leaving. A slot turned on inside that wait is told at once why the
last read failed (`trackerReadFailures`). **Saving a different `archipelagoInstallDir` or
`archipelagoPython` ends the wait** and reads again straight away: `logic.configChanged()` tells the
monitor through `onSettingsChanged` when either changed, as it forgets its own remembered failures
for `!ap next`. The retry timer runs 250 ms past the wait (`retryMarginMs`), since a timer and
`Date.now()` keep slightly different time, and one firing just inside the wait found the read still
held and waited a whole period more. The read looks the seed up as `!ap next` does, so a copy of the
seed it makes is the one the prewarm makes, never a second at the same time ("The bot's copy of a
seed"). A seed not generated here gets no key. `LocationScouts` from a connection as the slot would
cover one, at the price of a second client joining the room on that slot, and is not built.

**When it is written.** `syncTrackerKeys(state)` runs on every `statuses` event (the first after a
connect is the room's goals read back), on a Goal or Release line, and, for this watch and every
other watch of its address (`syncTrackerRoom`), when the setting changes, a claim moves or a watch
goes. A run writes a slot's key when the finished slots differ from the ones this connection last
wrote it with (`state.trackerKeys`, emptied on every connect), so each connect writes every key
once: data storage outlives a room restart, and a value an older build wrote gets replaced. Nothing
is written before `client.roomStateReadAt`. Connected empties the goal set, and a value written
before the read lands would leave the goaled slots out. The releases kept in
`data/archipelago_releases.json` are back in the client by then. Runs go one at a time per state on
a chain of their own (`trackerChain`), never on the posting pipeline. A run asked for while one is
already queued joins it. One that could not write a slot it keeps, for want of placements or of a
saved record, tries again after `trackerTiming.retryMs` unless something asks first, and a record
that cannot be saved is not tried again inside that time either, so it logs once per 10 minutes
rather than once per status change.

**Clearing.** Turning it off, unclaiming the slot, or its claim changing hands writes `null` over
the key, which the pack reads as no value and hides nothing for. `data/archipelago_trackerhide.json`
(durable) records per room the keys written into it, `"<team>:<slot>"` with the finished slots each
held. **A key is noted before it is written, and a key whose note cannot be saved is not sent**, so
no key is in the room without a record that can clear it. A clear asks for a reply, and the key
leaves the record only when the server's `SetReply` (the client's `stored` event) confirms the null,
so a clear lost with the socket is sent again on the next connect, and so is one for a setting
turned off while the watch was disconnected. Any watch of the address sends the clear for a
recorded key that no watch there keeps. A watch that goes, by `!ap unwatch` or the configured room
being cleared or pointed elsewhere, sends its clears before the socket closes, best effort and only
for keys no other watch of its address keeps, and every other watch of that address then runs
(`syncTrackerRoom`, `syncTrackerAddress`): a connected one sends the clear again and sees it
confirmed. With none connected the record waits for the next watch of the room to connect, and
`!ap unwatch` of a watch that was not connected says so (`trackerKeysLeft`). The configured room
keeps id 0 when it is pointed at another room, so it forgets the releases it heard in the old one
(`releases.forgetWatch(0)`), as it already released the claims: releases are kept per watch and
seed, and a new room running the same seed would take them for its own and hide checks its slots
still need. **It does the same when it starts on another room than the one it last followed**,
the move having been made while the monitor was off or the bot was stopped, when there was no
running watch to compare with. The room it follows is kept in the watch file as `configRoom`,
written whenever it starts on a room or moves to one, and read back on every start. Found on the
re-check of 56004d3: a re-point made with the monitor off carried the old room's releases into
the new room's list. The first start of a build with `configRoom` finds none in the file and
keeps what the configured room had, as it must for a plain restart, so a re-point made while the
bot was stopped just before that one start still carries the old room's releases over, that
once. Switching `archipelagoEnabled` off clears nothing: the claims stay, and the keys are written
again when it comes back on.

**`!ap trackerhide [id] <slot name> [on|off]`**, or `/ap trackerhide slot enabled id`. **Only the
slot's own claimant can turn it on**: the list is theirs to publish, as the pack's contract asks.
The owner can turn it off or ask how it stands, as with `hintpings`; anyone else is refused. Only
the words `on` and `off` switch it, because slot names have spaces in them and the wider switch
vocabulary the rest of `!ap` takes would read `!ap trackerhide Zack 1` as "turn Zack on". A line of
one word is all slot name, and the slash form never splits its `slot`. Turning it on refuses a slot
the room says plays another game, an item-link group, a claimed name the room does not have, a slot
whose list another watch of the room keeps (naming that watch and the `off` to send there first),
and a slot somebody else holds on another watch of the room. Turning it off is always allowed,
which is how a list kept for such a slot goes. Asked about, or turned off, from a watch that does
not keep the list, the reply names the watch that does and changes nothing there. The reply to
`on` waits up to 10 seconds (`trackerTiming.replyWaitMs`) for the first write, so it says how it
went: how many checks the list names, why it cannot be written (`TRACKER_UNAVAILABLE`, the
`!ap next` reasons said about the seed), or that it waits for the room or for the read. A reason
trying again cannot fix (`TRACKER_FINAL`: a seed not generated here, a slot with no placements)
promises no retry. With neither word it says what the slot has: this watch's last write
(`N of its M checks, for K finished slots, written <time>`), or why there is none. The bot log has
one line per write,
`tracker key for <slot>: N of M locations hold items only for the K finished slot(s): <numbers>`,
at debug for a reconnect's rewrite of the same list. The numbers are what the reference writer's
`--finished` takes, pasted as they stand, to check N against it.

**Known limits, none of which hides a check a game still needs.** Each only ever shows more
checks, or leaves a list readable in the room after `off`. **Watch a room once, by its room URL**,
and the first three do not come up.

- **Each address is its own room.** One room watched by its room URL and by host:port, or watched
  again at a new port after its hosted room moved, is two rooms to the bot. Each address can then
  have a keeper, the two lists overwrite each other, and one watch's `off` clears the other's list
  until that one writes again. A /config re-point between two addresses of one room starts the new
  address without the old one's releases and record.
- **A watch paused or unreachable since a restart is left out of the refusals** for another
  address of its room, since it has not read the seed this run. At one address the saved claims
  count whether the watch is connected or not.
- **A host:port watch whose hosted room comes back on another port leaves its record and key
  behind.** The watch for the new port is another address, so nothing clears the old key, which
  stays readable in the room.
- **The unwatch warning** is missing for a watch that has not read its room since the bot started
  (paused or unreachable), shows even when another connected watch of the room clears the list at
  once, also counts keys an earlier watch left, and its plural reads "lists ... stay ... clears
  it".
- **Back-off timing.** A /config fix saved while a failing read is still running is undone by
  that read's failure, so the next read waits the full 10 minutes. After a /config change that
  does not fix the read, the retry timer set before it can fire inside the new back-off and wait a
  whole extra period. No test measures the 250 ms margin.
- **Somebody else's list on another watch.** The reply to a second claimant's `on` tells them to
  send `off` there, which only that list's claimant or the bot owner can do.

**Proven, and by what.** `test/archipelagoTrackerHide.test.js` (12 checks) pins the key, the value,
the record on disk (per room, and only growing) and the claim setting.
`test/archipelagoTrackerHideRoom.test.js` (40) asserts the packets a real client sends the stand-in
server: the first write, a release, a live goal, a forged status that changes nothing, nothing for a
slot not turned on, of another game or an item link, nothing before the goals are read, the rewrite
after a fresh boot from the stored release, from the record alone once the release is forgotten, and
after the same client re-dials a dropped socket, a clear and its confirmation, a clear the server
never confirms, one confirmed only after the list was on again, an unclaim, a claim changing hands,
an unwatch and the next watch's confirmed clear, two watches of one room (the second neither writes,
clears nor turns it on, connected or not, and confirms the clear when the keeper goes), somebody
else's claim on the second watch, two rooms of one seed (each list from its own goals, each room
clearing its own, and a record one room left unconfirmed adding nothing to the other's), three
watches asking for one seed's placements with one read running at a time, both back-offs and a
/config fix ending one, a slot with no placements, and the command's replies, the 10-second cap on
the reply to `on` among them. Two of them assert that the logic worker `!ap next` uses is never
asked. `test/archipelagoTrackerHideConfig.test.js` (7) points the configured room at a second room
of the seed and back, and clears its settings, with another watch of the old address and without. It
re-points the configured room with the monitor off and with the bot stopped, and checks a start on
the same room and the first start on a watch file from before `configRoom`, which keep everything.
Each of 92 mutants of the monitor, the client, the command, the logic module, the helper and the
claim setting, every one breaking one rule above, fails at least one test.
`test/archipelagoLogicHide.test.js` runs the one-shot read on the real worker against a stand-in
install, beside a serving worker it leaves alone. On 2026-11-29, against a local Archipelago 0.6.8
server on the pack's two-slot test seed (TestDOS2, containersanity "everything", 5,647 locations,
and TestOther), the bot's monitor and the real one-shot read, outside the bot with Discord faked,
wrote the key 0.9 s after connecting, listing 0 of 5,647, with no worker started. A real
`/release TestOther` rewrote it with 153. `relay-client.mjs --finished TestOther --dry-run` counted
153 of 5,647 as well, and the list it then wrote was the bot's entry for entry (the same sha256 as
the first build's run that morning). After `/release TestDOS2` too, the bot listed all 5,647 in
27,546 bytes, and the reference writer, given the log's `1, 2` pasted as it stands, counted the
same. A fresh start from the saved stores rewrote the 5,647, and turning it off cleared the key,
confirmed by the server's own `SetReply`. On 2026-12-01 the same run against the one-keeper build,
its record now keyed `direct:127.0.0.1:<port>|<seed>`, gave the same lists: written 2.1 s after
connecting, 153 after `/release TestOther`, identical entry for entry to the reference writer's and
to the 2026-11-29 list, 5,647 in 27,546 bytes after `/release TestDOS2`, the same as before as well,
rewritten 1.25 s after a start from the saved stores, and cleared by `off`, confirmed. **Not run
yet:** the bot itself in Discord, a room on archipelago.gg, and PopTracker reading a value the bot
wrote; on 2026-11-28 it read the reference writer's identical 153 ("Phase 21" of BUGTESTING.md).

### Data package caching

`RoomInfo` carries a checksum per game. Each is looked up in `data/archipelago/datapackage/<game>-<checksum>.json` first, and `GetDataPackage` is sent only for the games that missed. Some games ship id tables in the megabytes, and without the cache every reconnect would re-download all of them. Cache files are disposable; delete any and the next connect refetches it.

### Files

| File | Role |
| ---- | ---- |
| `commands/archipelago.js` | `!ap` / `/ap` (alias `!archipelago`). Subcommands: `watch`, `list`, `status`, `unwatch`, `filter`, `progression`, `skipgoaled`, `infer`, `color`, `markers`, `claim`, `unclaim`, `claims`, `pings`, `hintpings`, `trackerhide`, `next`, `nexthide`, `hints`, `goals`, `leaderboard`, `password`, `retry`, `catchup`. Open to everyone: the read-only `list`, `status`, `claims`, `goals`, `leaderboard`, `next` (it answers only for the caller's own claims) and `hints`, `claim`, `unclaim`, `pings`, `hintpings` and `trackerhide` acting on the caller's own slot, and `nexthide`, which only ever sets the caller's own. Everything else is owner-only when `config.ownerId` is set. |
| `helpers/archipelagoClient.js` | Socket, handshake, reconnect, `PrintJSON` rendering, slot name lookups. |
| `helpers/archipelagoMonitor.js` | Watch store, batching, the per-watch serial pipeline, Discord relay, catch-up runs and their scheduling, status notices, ping policy. |
| `helpers/archipelagoCatchup.js` | What each watch has posted, per watch and seed, and the pure diff and render that rebuilds missed lines from a tracker read. |
| `helpers/archipelagoClaims.js` | Slot claim storage and lookup. |
| `helpers/archipelagoGoals.js` | Lifetime goal tally, keyed by seed and slot. |
| `helpers/archipelagoRoles.js` | Participant and goal-count Discord roles. |
| `helpers/archipelagoData.js` | Data package disk cache. |
| `helpers/archipelagoLogic.js` | Locates, starts, talks to and stops the logic worker behind `!ap next`, keeps the bot's copy of each seed it can rebuild, and runs the worker's one-shot multidata read for `!ap trackerhide` (`readReceivers`) apart from that worker. |
| `helpers/archipelagoNextButtons.js` | The ◀ ▶ page buttons on a one-slot `!ap next` reply, and the pages they turn. |
| `helpers/archipelagoNextPrefs.js` | Each person's own `!ap next` settings (`!ap nexthide`). |
| `helpers/archipelagoReleases.js` | The releases each watch heard, per seed, kept across restarts. |
| `helpers/archipelagoTrackerHide.js` | The `!ap trackerhide` key's name and value, the placements read off the seed's multidata (kept in memory per seed and slot), and the record of the keys written into each room. The monitor decides when to write and clear. |
| `helpers/archipelagoSpheres.js` | Sphere data and the sphere 1 fallback. |
| `scripts/ap-logic-worker.py` | Rebuilds a seed's logic from the Archipelago install that generated it, from the bot's copy of its yamls, and answers what is in logic. With `--receivers` it rebuilds nothing: it reads the multidata, answers who each listed slot's locations give their items to, and exits. Started by the bot, on the install's own Python version; writes nothing into the install. |
| `scripts/extract-spheres.py` | Run by hand: lifts a multidata's sphere table into `data/archipelago/spheres/<seed_name>.json` for the fallback. Needed only when the logic worker cannot run; `!ap next` then prints the command with the paths filled in. |
| `data/archipelago/seeds/<seed name>/` | The bot's copy of a seed generated here: `players/` (the yamls its Generate log names), `AP_<seed name>.zip` and `seed.json`. Made the first time the seed is seen, reused after that, never deleted by the bot. Gitignored with the rest of `data/archipelago/`. Overridable with `PLEXBOT_AP_SEEDS_DIR`, which under the test runner is required for any copy to be made. |
| `data/archipelago_watches.json` | Watches added with `!ap watch`, never the configured room, and `nextId`, the next watch id, which stays when the last watch goes ("Watch ids"). Gitignored: it holds the room URL, the Discord channel and user ids, and a room password in plain text if one was set. It also keeps `configRoom`, the room the configured room last followed, as a room key, so a /config re-point made while the monitor was off or the bot was stopped is still seen as one. Overridable with `PLEXBOT_AP_WATCHES_FILE`, which is required under the test runner so a test run cannot read or rewrite the real one. |
| `data/archipelago_claims.json` | Slot claims, including the configured room's. Gitignored: it maps Discord user ids to slot names. Overridable with `PLEXBOT_AP_CLAIMS_FILE`, required under the test runner on the same terms as the watch file. |
| `data/archipelago_goals.json` | Lifetime goal tally per Discord user id. Gitignored. Overridable with `PLEXBOT_AP_GOALS_FILE`. |
| `data/archipelago_roles.json` | Ids of the roles the bot created, per guild. Deleting it orphans those roles rather than breaking anything: the bot makes fresh ones and stops managing the old. Overridable with `PLEXBOT_AP_ROLES_FILE`. |
| `data/archipelago_catchup.json` | Per `<watchId>::<seed>`: the item, goal and hint keys already posted or filtered, when the baseline was taken, the last successful post, and the finished slots at that moment. Gitignored. Deleting it costs one silent baseline per watch on the next catch-up, and anything missed before that is not posted. Records for a watch are dropped when it is unwatched, and a new seed on the same watch replaces the old one's. Overridable with `PLEXBOT_AP_CATCHUP_FILE`. |
| `data/archipelago_next.json` | Per Discord user id, that person's `!ap next` settings: `{ "hideFinished": true }`. Gitignored. Deleting it turns `!ap nexthide` back off for everybody. Overridable with `PLEXBOT_AP_NEXT_FILE`, required under the test runner on the same terms as the watch file. |
| `data/archipelago_releases.json` | Per `<watchId>::<seed>`, the slot numbers that watch heard released, which the server keeps no record of. Durable, with an hourly `.bak`, both gitignored. Deleting it forgets every release heard so far: `!ap nexthide` lists those slots' checks again and `resolveSlot` calls them finished rather than released, for the rest of their seeds. A watch's lists are dropped when it is unwatched, and the configured room's when /config points it at another room, running or not. Overridable with `PLEXBOT_AP_RELEASES_FILE`, required under the test runner on the same terms as the watch file. |
| `data/archipelago_trackerhide.json` | Per room, keyed `<room>|<seed>` (`room:<host>/<path>` for a room URL, `direct:<host>:<port>` for a host), the `!ap trackerhide` keys written into it and not yet seen cleared, as `"<team>:<slot>"` with the finished slots each was last written with. Per room rather than per watch, so a watch that goes leaves it for the next watch of the room, and two rooms of one seed keep apart. Durable, with an hourly `.bak`, both gitignored with their `.tmp` files. Deleting it leaves any key the bot wrote in its room for good, since nothing then knows to clear it. Nothing prunes a finished room's entries, a few bytes each. Overridable with `PLEXBOT_AP_TRACKERHIDE_FILE`, required under the test runner on the same terms as the watch file. |

---

## Plex Media world (Archipelago)

Off unless `apMediaEnabled` is set, and it needs `archipelagoEnabled` too. An Archipelago world,
game `Plex Media` (`apworld/plex_media/`), made from the owner's Plex library: each slot is one
person's list of movies, TV episodes, albums, audio playlist parts and audiobooks, items from the
multiworld unlock its titles, and finishing a title, or playing past fixed times inside it (the
"timesanity" checkpoints), sends location checks. The bot builds the lists (`/apmedia yaml`), hands
out the world file (`/apmedia apworld`), plays every bound slot as a real game client, and credits
what it sees in Plex history and live sessions, in its own voice playback and in its audiobook
player. The rules a player reads ship inside the apworld,
[`docs/en_Plex Media.md`](apworld/plex_media/docs/en_Plex%20Media.md) and
[`docs/setup_en.md`](apworld/plex_media/docs/setup_en.md); the operator's side is in `README.md`.

Built and tested offline on 2026-11-11 and 2026-11-12: `npm run test:apworld` generates real seeds
with the frozen Archipelago 0.6.8, and its scenario G plays one end to end through the real
`apMediaGame` against a real MultiServer 0.6.8 on a loopback port; the Node tests run the bot side
against a stand-in room server modelled on MultiServer 0.6.8. Plex and Discord are fakes in both.
World 0.2.0, also of 2026-11-12, added the list settings that let a player start a YAML in the
Archipelago Options Creator and have `/apmedia yaml` fill in the titles ("Lists from the Options
Creator" below); its tests copy the Creator's rules from the 0.6.8 build.

**The first contact with a real room, Plex and Discord was the first-seed rehearsal of 2026-11-13
(Phase 17A of `BUGTESTING.md`: the owner and one friend, world 0.2.0): 21 checks were marked
passed, A2 (the install) was marked failed with no note, and 5 were not run.** The owner's list
was made in the Options Creator's window, attached to `/apmedia yaml` and sent back filled in; the
friend accepted their Plex link from its DM button; the seed generated beside a ChecksFinder slot,
archipelago.gg accepted its upload and hosted it, and its slot_data tracker showed no Discord id or
Plex account id; both slots were linked through a watch of that room and welcomed, and a track the
friend played before linking counted once; the owner's live Plex session (matched by `User.id`, as
the friend's were), an episode through Plex history, music in voice and an audiobook each sent
their checks. Not exercised yet: a room hosted with `ArchipelagoServer.exe` (C2; the seed went to
archipelago.gg instead), banking (E5, marked passed, though the logs show it never ran), the
friend's own checkpoints by movie and in voice and the shared movie counted for each slot apart
(F1 to F3), and the cleanup (H1).

World 0.3.0, of 2026-11-13, added snacks, Fast Forward, Remote Control, the Snack Bar and seven
traps ("Items and traps" below), tested offline in the same way, with the trap runner over the real
`app/bot.js` and a FakePlayer. **The snacks are live: ZackTestPlex's pool of 1,913 deals them. A
Fast Forward, a Remote Control, a trap and a Snack Bar trade have not fired in a live room, voice
channel, Plex playlist or book session yet.** Phase 18 of `BUGTESTING.md` is its checklist,
written for a room hosted on
this PC, whose `ArchipelagoServer.exe` window takes the server commands that send the items
(`/send`, `/send_multiple`, `/release` and `/collect`) and shows the room's log. On archipelago.gg
the room's creator types server commands in the room page's command box instead. There `/send`
worked once, when the 2026-11-13 rehearsal sent E4's book with it; `/send_multiple`, `/release`
and `/collect` were not tried there.

World 0.4.0, of 2026-11-14, added `songs_per_unlock`: a music playlist cut into parts of that many
songs that one unlock opens in turn ("World 0.4.0: songs per unlock", under "Lists from the
Options Creator"). The bot gained the autoskip with it: a song of a playlist part still locked for
someone listening is skipped before it plays in voice ("Locked playlist songs in voice"). Both
were tested offline in the same way, the autoskip over the real `app/bot.js` with a FakePlayer and
over the real voice library's connection code with a fake adapter. **Both are live: on 2026-11-15
and 16 the command log holds 51 voice credits and 103 `track-locked` stretches, 2,010 songs.**
Phase 19 of `BUGTESTING.md` is their checklist.

Built on 2026-11-26 with no world change: a record of the checks each slot earned itself, and the
collected titles and the `played` switch it gives ("Own checks and collected titles"), waiting-on
marks from one scout of the room ("Waiting-on marks"), the owner's polite exit, `/apmedia leave`
("A polite exit"), and the Plex playlists, the bot's first writes to Plex ("Plex playlists"). They
were tested offline in the same way, the Plex writes through a recording fetch on a stand-in host
that throws for any other, so no test reaches a real server or sends the live token; the full
Node suite then passed 3,705 tests in 189 files, and the 54 tests the final review's fixes added
pass file by file. **None of them has met a live room, Plex server or Discord yet.** Phase 20 of
`BUGTESTING.md` is their checklist.

Built on 2026-12-08, also with no world change: DeathLink, sent when a slot's player walks out of a
list movie or episode on Plex or loses a list song in the bot's voice channel, and received from the
room; TrapLink both ways; and Plex control, which lets a slot's traps and the room's deaths reach
the slot's own Plex player, the bot's first commands to Plex players ("DeathLink and TrapLink",
"Plex control"). Four switches per slot turn them on, off on every seed made so far; world 0.4.2
adds the YAML options that set where they start. They were tested offline in the same way: the real
`app/bot.js` over a FakePlayer and a stand-in voice connection that changes state as
`@discordjs/voice`'s does, the game client against the stand-in room's `ConnectUpdate` and `Bounce`,
and every Plex call through a fake, so no test reaches a real server; the full Node suite then
passed 4,089 of 4,089 tests in 203 files once the final review's fixes were in (2026-12-09), and the
27 tests the owner's five follow-ups added that day and the 12 his next three changes added pass
file by file, `test/quitExit.test.js` in 25 runs of 25 alone at the quit's 500 ms wait ("Testing").
What MultiServer 0.6.8 and its stock clients do with a `ConnectUpdate`, a `Bounce`, a death and a
trap name was read from the frozen install's own code.
**None of it has met a live room, Plex player, voice channel or another DeathLink or TrapLink game
yet.** Phase 22 of `BUGTESTING.md` is their checklist.

World 0.4.1, of 2026-12-09, is the first world release of wave 5, which ships in patches on the
0.4 line (0.4.2, then 0.5.0). It added two audiobook options, both off by default ("Audiobook
series order and stages" below): `book_series_order` gives the numbered books of one series one
unlock, opened in series order, and `book_progress` starts every audiobook open and opens it in
stages, one more with each Book Progress item. A list that sets neither plans, names and numbers
exactly as world 0.4.0 did, which `test_pure.py` holds against the plans 0.4.0's own modules made
before any 0.4.1 edit ("The version bump" under "Lists from the Options Creator"). Both were tested
offline in the same way, the world with the frozen Archipelago 0.6.8 and the bot against the
stand-in room. **None of it has met a live room yet.** Phase 23 of `BUGTESTING.md` is its
checklist, and its first steps install 0.4.1 beside the running 0.4.0 seeds and check the logic
worker's rebuild of each one it can rebuild. The worker has never rebuilt the 599-slot async within
its 5 minutes, under world 0.4.0 too, and that seed's Plex Media list was compared with 0.4.1
offline before the release.

### Module map

| File | Role |
| ---- | ---- |
| `apworld/plex_media/__init__.py` | `PlexMediaWorld`: builds the seed's registry in `stage_generate_early`, puts the real names on the Item and Location objects, keeps the goal counter in `collect` and `remove`, takes `Unlock i` in `create_item`, writes slot_data, and swaps the seed's data package into the multidata in `stage_modify_multidata`. |
| `apworld/plex_media/options.py` | The 29 game options (twelve, the thirteen of world 0.3.0's items and traps, world 0.4.0's `songs_per_unlock`, and world 0.4.1's `book_series_order`, `book_progress` and `book_progress_stages`), the fourteen list settings the bot reads (`list_*`), the four option groups the Options Creator shows, and `entries` and `list_info`, which the bot writes and the options page hides. |
| `apworld/plex_media/entries.py`, `plan.py` | Each entry validated (an `EntryError` names its index), then one slot's plan: units, steps (an audiobook series' in number order, `_series`), starting copies dealt round-robin (an audiobook's own with Book Progress), checkpoint minutes and a book checkpoint's stage (`stage_of`), the goal count, the caps, and the pool (`_pool`: Book Progress, Wild Tickets, Fast Forwards, Remote Controls, traps and snacks; `exclude_main` deals it again for excluded main locations, through `_deal`). |
| `apworld/plex_media/registry.py`, `naming.py` | The seed's one table of units and locations across every Plex slot, with ids and unique names; display names and the text sanitiser. |
| `apworld/plex_media/slotdata.py`, `datapackage.py`, `rules.py`, `constants.py` | slot_data schema 1; the seed's data package and its checksum; access rules (`has`, and `has_steps` for an audiobook's later stages) and the goal counter's step (`counter_change`); the ids, names and limits that `helpers/apMediaContracts.js` mirrors. |
| `apworld/tests/` | `run.py` (`npm run test:apworld`), `test_pure.py`, `test_generate.py`, `test_e2e.py` with its Node half `e2e_bot.test.js`, `test_creator.py` with its Node half `fill_creator.js`, `ap_harness.py`, `ap_child.py`, `purelib.py`, `make_plan_cases.py` and `fixtures/`. See "Testing it" below. |
| `helpers/apMediaGame.js` | The orchestrator: one game client per binding, the queue, notices and announcements, what the items and traps do, `health()`, and the data API `/apmedia` calls. |
| `helpers/apMediaTraps.js` | The trap runner (`createTrapRunner`): the five voice and book traps on the bot's music or the listener's own audiobook, and their undoing, and a received death's leave of the voice channel (`death`). The game reaches what the bot plays only through it. |
| `helpers/apMediaAutoskip.js` | Which queue entries the autoskip may offer to the game's check (`skippable`), and the line and the `track-locked` event for a stretch of skipped songs (`lineFor`, `eventFor`). Whether a song is locked is the game's to say (`apMediaGame.js` `lockedFor`). |
| `helpers/apMediaClient.js` | `ApMediaClient`, the game client. |
| `helpers/apMediaCredit.js` | Pure credit logic over a slot's index, an audiobook location's stage among it (`stageOf`, `openStage`, `idOpen`). |
| `helpers/apMediaWatch.js`, `apMediaVoice.js`, `apMediaBooks.js` | The automatic credit sources: Plex history and sessions, the bot's music in voice, the bot's audiobooks. |
| `helpers/apMediaStore.js` | Bindings, account links, the progress an unlink kept, history marks and the slot_data cache. |
| `helpers/apMediaPlex.js` | The Plex client: its reads, and the Plex playlists' writes and Plex control's player commands (`companion`, `terminate`), made with `homeOwnerToken` alone. |
| `helpers/apMediaPlexLists.js` | The Plex playlists' sync: makes, adopts, fills and deletes `<slot> Watch` and `<slot> Listen` after an ownership check. |
| `helpers/apMediaPlexControl.js` | Plex control (`createPlexControl`): a trap's pause or seek and a death's pause or stop on the Plex session the game hands it, each read back from the session list. |
| `helpers/apMediaLinks.js` | DeathLink's and TrapLink's shared words: the tags, the trap names out and in, and the causes and reasons a death carries. |
| `helpers/apMediaYaml.js`, `apMediaPlan.js` | The YAML builder and the reader of a player's own YAML (`readPlayerYaml`), and the JavaScript twin of `plan.py`, with world 0.4.1's `progressShort` for the own-places warning, which only the twin computes. |
| `helpers/apMediaButtons.js` | The page buttons, the Accept and Decline buttons, an unlink's keep-or-drop question, Send to the owner, and the owner's question before giving up a slot (Give it up and Cancel, or Stop leaving). |
| `helpers/apMediaContracts.js` | Names, ids, limits and data shapes shared by all of the above. |
| `helpers/apworldBuild.js`, `scripts/build-apworld.js` | The `.apworld` zip, and `npm run build:apworld`. |
| `commands/apmedia.js/` | `/apmedia`. Every permission check is made here: `apMediaGame` trusts its caller. |
| `commands/apmedia.js/ff.js`, `snackbar.js` | `/apmedia ff` (a title named in full or by its code, through `common.findTitle`) and `/apmedia snackbar` (`buy:` `fast-forward` or `remote-control`; on `!` also `fast forward`, `remote control`, `ff`, `rc` and `remote`, in any case), each on the caller's own slot only. How their prefix forms read the item and `slot=` is under "`/apmedia` and its buttons". |
| `commands/apmedia.js/leave.js` | `/apmedia leave`, the owner's: the question before giving up a slot, or how far its leave got, from `leaveStatus`, with the buttons; the game's `leave` does the leaving ("A polite exit"). |

Changed for it: `helpers/archipelagoClient.js` (four hooks and the self-presence rule),
`helpers/archipelagoMonitor.js` (`describeSlot`, `onWatchChange`, two `listHints` fields,
`restartWatch` sharing `slotGames`, and every masked link escaped in claim pings and hint pings),
`app/bot.js` (`track-heard`), `app/music.js` (the start and the button router), `app/utils.js` (the
stop), `helpers/healthCheck.js` (`checkApMedia`), `helpers/configStore.js` and `config/config.js`
(the AP Media group), `commands/help.js` (one line in the Archipelago section, shown while
`apMediaEnabled` is on), `scripts/ap-logic-worker.py` (`is_group`, under "The logic worker"),
`commands/archipelago.js` (`!ap next` and `!ap hints` show item and location names through the
monitor's `escapeText`, now exported), `commands/test.js` (`!diag` pings nobody and is cut to fit
2,000 characters) and `commands/hitster.js` (the clip is marked `secret`, so it earns no Plex
Media credit). World 0.2.0 added the `yaml` package to `package.json` and `package-lock.json`.
World 0.3.0 changed `commands/pause.js` (each pause it makes adds one to `bot.pauseCount`),
`helpers/bookEngine.js` (`handlers.pause` adds one to the session's `pauseCount` for every pause
request, the already-paused no-op included, with no notify) and `helpers/bookmarks.js` (`setSpeed`)
for the trap runner, and `helpers/configStore.js` and `config/config.js` for the three trap
settings. World 0.4.0 changed `app/bot.js` (the `autoskip` hook, `skipLocked` and `reportLocked`,
and a voice join that lands after a newer run took over) and `config/config.js`
(`apMediaAutoskip`, with no `configStore` row). The own checks, waiting-on marks, polite exit and
Plex playlists of 2026-11-26 changed `helpers/archipelagoMonitor.js` (`slotFinished` and
`doneSlots`, under "The game client"), `helpers/commandLog.js` (the waiting-on lines) and
`config/plex.example.js` (the `homeOwnerToken` paragraph). DeathLink, TrapLink and Plex control of
2026-12-08 changed `app/bot.js` (`stop(cause)`, the Idle's `cut` and `paused`, a kick's
`closedPaused` and `closeWatch`, the `voice-close` event), `commands/skip.js` and `commands/stop.js`
(the cause each hands `stop`), `helpers/archipelagoMonitor.js` (`sentByBoundSlot`, which asks the
game's `bound` describer before it relays a death) and `config/config.js` (`apMediaPlexControl` and
`apMediaPlexOwnPlayers`, with no `configStore` row). World 0.4.1 changed nothing outside the Plex
Media files: the book engine, the catalog, voice and the `!ap next` worker read it as they were.

`/playlist play`'s `earning:True` (`-e`) asks `earningFilter(userId)`, which is synchronous and
never throws. It answers `{ok: false, reason, slots}` with `off` (Plex Media off or not running, or
an error), `none` (the user has no active or refused binding that is not a duplicate) or `unknown`
(none of them is connected with its items, and `slots` names them all), else
`{ok: true, slots, earns}` over the bindings that are, each one's earned, checked and floor ids
(`floorIds`, below) and whether its room released it (`releasedOf`) read once per call.
`earns(entry)` finds the song's hits as voice credit does (`identify()`, then `credit.hitsFor`) and
asks `songEarns()` of each. A track of an album or mix entry that `credit.isUnlocked` opens earns
when its own location (`trackLocation()`, null for a track under 30 s) is not earned; under the
`played` switch, on a slot that is not released, when the room checked its own location and the
slot's own record (`own`) lacks it, since its replay then counts for the slot; when an unearned
checkpoint lies inside its own span (as `credit.locationsFor` counts a completed track: the first
track from 0, any other after its start, up to its end); or under `timesanity_strict` when an
unearned checkpoint lies after its start and `trackHeard()` is false. `trackHeard()` reads the
entry's heard ranges, floored at the furthest checkpoint the slot earned itself (`floorIds`), and is
true when they reach the track's end or one clean range covers the whole track. `done` counts only
a title's track locations, so a done album still keeps a track whose span holds an unearned
checkpoint. Anything else is false, and an error logs one warning and answers false.

### How a play becomes a check

```
Plex history and sessions ──> apMediaWatch ─┐
'track-heard' (app/bot.js) ─> apMediaVoice ─┤
book engine and bookmarks ──> apMediaBooks ─┼─> CreditEvent
/apmedia check ───────────────────> manual ─┘        │
                                                     v
apMediaGame's queue ─> apMediaCredit (hits, location ids) ─> pending or banked ─> ApMediaClient ─> the room
```

**One event shape** (`CreditEvent`, `apMediaContracts.js`):
`{type: 'complete' | 'span', source: 'history' | 'session' | 'voice' | 'book' | 'manual' | 'intro', at}`,
with `accountId` and `ratingKey` from Plex, the Discord `userIds` plus the track's `ratingKey`,
`partId`, `artist` and `title` from voice, `workId` and `workIds` from books, and `fromMs` and
`toMs` on a span. A history, session or intro event goes to the bindings whose user's consented
Plex account is its `accountId`, an intro event only to those under `timesanity_strict` with the
`intro` switch on ("Skip Intro" below); a voice or book event to the bindings whose Discord user
is in `userIds`. Only `active` and `refused` bindings earn, and **an event dated before the slot's
`generated_at` counts for nothing**.

**Where it lands** (`apMediaCredit.js`, pure). The slot's index, built from its slot_data, maps
rating keys, part ids, catalog work ids and a normalised `artist|title` to hits: a whole title, a
track of an album or playlist part, or a part of a book, each with its span in the title's own
timeline. Album tracks are keyed by the album's artist, since slot_data names no artist per track,
and the normaliser drops punctuation, so `AC/DC` and `AC DC` do not meet; a rating key or part id
is tried first. A rating key from history or a session that the index does not hold costs one Plex
metadata read and a second try by guid: a movie by its own guid, an episode by its show's guid with
its season and episode number, an album track by its album's guid and track number. That finds a
twin copy of an album on another drive, and a title Plex re-keyed after a rescan. A miss is
remembered per index (at most 20,000) and logged once per process, at info for a movie or an
episode and at debug for anything else, since most music a listener plays is on no list. A slot
with no movies, episodes or albums skips the read. `locationsFor(hit, event, strict)` then gives
the location ids: a completed title earns its watch, finish or track locations plus every
checkpoint unless `timesanity_strict`; a completed track earns its own location and the checkpoints
inside its span; a completed book part earns the checkpoints inside its span, and the last part
also earns the finish, with every checkpoint of the book unless `timesanity_strict`; a span earns
the checkpoints it passed. Under `timesanity_strict`, `applyEvent` calls `strictLocations` instead:
the main locations as `locationsFor` gives them, and a checkpoint only once the binding's heard
ranges for that entry reach it (`heardThrough`). The reach starts at the mark of the entry's
furthest checkpoint the slot earned itself (`earnedFloor` over `floorIds`: its own record with what
is pending, banked or held, or while that record is unknown every checked, pending, banked or held
id), so a seed running before this rule, ranges lost in a crash, and a time credited by hand all
carry on from there, and a checkpoint another player's collect checked stands for nothing heard
("Own checks and collected titles" below). A gap is forgiven below the
larger of `HEARD_GAP_MS` (30 s) and the pads of the ranges on its two sides. `apMediaWatch` gives
each session step a `padMs` of one poll at the step's own rate plus 10 s (25 s at the default 15 s
poll, at most 90 s), because a session's first and last poll of play are never seen; bot-played
books, voice and manual credit carry no pad, so the book's 30 s skip button stays unforgiven. A
span adds its stretch, and a voice completion the stretch that went out; a Plex history row or a
finished bookmark adds nothing. The ranges live on the binding as `heard`: entry key to `[lo, hi]`
or `[lo, hi, pad]` on the entry's own timeline, at most 64 a title and 4,096 a binding (once the
binding is full, a title not started yet is judged on each stretch alone and keeps nothing). After
each event what is reached collapses to
one range, and the entry is dropped once its last checkpoint is reached. The ranges are held in the
runtime and written with the next credit's patch, else by one 60 s timer, and at stop: a durable
write on every 10 to 15 s step would be synchronous disk work beside voice playback. A new seed, on
connect and when a retried stale slot takes another seed on, starts with none. Under `locked_watches: ignore` a title adds a
range only while the inventory is known and the title open, so a stretch heard while locked does not
count after the unlock.

**The queue.** Everything that changes a binding runs on one promise chain in `apMediaGame.js`:
every credit source, each slot's connection, inventory and checks, and every `/apmedia` change.
`apMediaBooks` delivers spans and finishes from separate timers, and without the queue two credits
would read the same pending list and the second write would drop the first one's checks. Plex
metadata reads run before a credit joins the queue, so a slow read holds up nothing else. **A
repeat is free**: ids already checked, pending or banked are dropped first, and a credit with
nothing new writes nothing and posts nothing. `apMediaBooks` re-sends every finished bookmark each
minute and a span every 10 s while a book plays, and `apMediaVoice` sends one event per `!loop`
pass.

**Locked or open.** New ids for an open title (its unit's count has reached the entry's step, or a
Wild Ticket opened it) join the binding's `pending` list and go out in a `LocationChecks`. A locked
title's ids are banked under `locked_watches: bank` and dropped under `ignore`. **Nothing is judged
locked before the slot's client has reported its inventory**: at boot, while a room is unreachable,
and between a `Connected` and its items, a credit is banked provisionally and saved, and the next
`items` sorts it out. A wrong "locked" under `ignore` would drop that credit for good. Each `items`
also releases the banked ids whose titles are open now. An open audiobook's id in a stage Book
Progress has not opened (world 0.4.1) is banked under either setting and released once its stage
opens (`credit.idOpen`; "Audiobook series order and stages" below).

**The sources.**

- **History** (`apMediaWatch.js`). Every `apMediaHistorySeconds` it reads
  `/status/sessions/history/all` for each consented account that has a crediting binding with a
  known list, from the earliest `generated_at` among that account's bindings, oldest first, 300
  rows a page, over a 7-day window. A row counts once, by its `historyKey`: a high-water mark on
  `viewedAt` alone loses rows, because Plexamp inserts offline plays up to 54 hours late with their
  original `viewedAt` (measured on this server). Rows with no `ratingKey`, or dated before 2000,
  are marked seen and skipped. A poll's mark is written only after every event of the poll has been
  applied, so a crash repeats a credit, which is free, rather than losing it. A row whose credit
  fails is read again on the next poll, at most 10 polls in a row, and then given up with a log line
  pointing at `/apmedia check`.
- **Sessions** (`apMediaWatch.js`). Every `apMediaSessionSeconds` it reads `/status/sessions` and
  turns a playing session's forward step into a span, while the step fits the wall time that
  passed (2.5 times it, plus 20 s), which a seek does not. A playing poll whose offset has not moved
  keeps the earlier wall time, since Plex reports `viewOffset` only every so often. A paused or
  buffering row reports where playback stopped, so the step that ends on it counts too when the
  poll before was playing: without that, a checkpoint passed in the seconds before a pause was never
  earned. Between two polls that are not playing, a move is a scrub and counts for nothing, and the
  baseline still resets at every poll that is not playing. An episode's forward step that fails
  the bound while either poll was playing goes to the game as a jump ("Skip Intro" below). A
  session's user is the local account whose id is `User.id`, or else whose name is `User.title`
  (the owner's `User.id` may be their plex.tv id), and the bot log says once which matched. It also
  keeps how far each account got in each title, for `/apmedia status`. The session fields were
  first read live in the 2026-11-13 rehearsal: the owner's and the friend's sessions matched by
  `User.id`, and a movie's and an episode's checkpoints came from sessions. Each movie or episode
  session is also a sitting, whose end may be DeathLink's walk-out, and each pass keeps a snapshot
  of every account's sessions for Plex control ("DeathLink and TrapLink", "Plex control").
- **Voice** (`apMediaVoice.js`). `app/bot.js` emits `track-heard` from every music player's Idle,
  with the queue entry, `heardMs` (the resource's `playbackDuration`, the audio that actually went
  out), `startMs` (where in the track the resource began: 0, or a `!seek`'s offset), whether the
  stream ended on its own, and the people in the channel at the track's first Playing. A track
  counts at 85% of its length heard (Tautulli's line), or, when no length is known anywhere, at a
  natural end after 30 s of audio. A shorter listen is a span from `startMs` to `startMs + heardMs`,
  which earns the album or playlist checkpoints it played past, as the same stretch through Plexamp
  does. A queue entry marked `secret` (`commands/hitster.js`'s clip) earns nothing: its credit line
  and the relay's send line would name the album before anyone had guessed. Credit goes to the
  people present at both ends, minus the deafened. The work waits for `setImmediate`, because the event fires inside the
  AudioPlayer's state setter. Off while `apMediaVoiceCredit` is false. A song the autoskip takes
  off the queue never plays, so it never reaches `track-heard` ("Locked playlist songs in voice"
  below).
- **Books** (`apMediaBooks.js`). Every 10 s while a book session exists, the step each playing
  session moved, bounded by the wall time at 1.5 times its speed plus 5 s; the engine's pause, stop,
  start and move notifications close and open steps where they happen, so the seconds before a pause
  count. The seconds between the last poll and a jump are lost: the engine has overwritten the place
  it jumped from by the time it reports the move. Every 60 s, each bound user's finished bookmarks.
  A step credits only the session's own listener, and a finish only the bookmark's owner.
  Work ids go through the catalog, which knows a renamed work by its old ids, and each event carries
  the current id first and the old ones after, since slot_data keeps the id the list was built with.
- **By hand** (`/apmedia check`): a completion of the whole title, or a span from 0 to `at:`.

**Where a title stands** is one view, `standing(b, entry, { hints })` in `helpers/apMediaGame.js`:
the title's status, whether another player's collect checked it and how many checkpoints it still
has to earn ("Own checks and collected titles" below), what opens it while locked, its
checkpoints and the next one, an album's or a
playlist part's tracks, and under Timesanity Strict what is heard (through where, the furthest
point, the first gap, the checkpoints it holds back, and whether a play while locked or a Skip
Intro the bot saw made it) with the fix and the sentences the 🚧 lines use. It reads the slot's
saved state and its runtime without a Plex call and never throws: null means no index, or an entry
outside it. `/apmedia progress` renders it.

**Gap lines and locked lines.** Under Timesanity Strict, a session, voice, book or intro hit on a
title whose first gap (`credit.firstGap`) holds checkpoints back, the unearned ones past the gap up
to the furthest point heard, queues a 🚧 line: `standingText()` gives the gap sentence and the fix
(rewind to the gap's start or `apmedia check <ref> at <time>`, for a gap of 10 minutes or less one
Fast Forward on hand or the Snack Bar's price, and the `apmedia switch intro on` hint when the
intro made the gap and the switch is off). Under `ignore`, a gap a play while locked made
(`heard.byLock`) reads `was played to <time> while it was locked`, and its fix is the rewind, with
the Fast Forward tail when one applies and never a check command (an episodes line's bullet for it
gives the rewind alone); `noteLocked()` gives a play from the last 3 hours (`LOCKED_RECENT_MS`) of
a locked movie or book a 🔒 line with its opener; a locked episode waits under its show's key and a
locked album or mix track under the songs line. Pending episodes (gaps and locked shows, at most
20) post as one line listing five and pointing at `/apmedia progress`, a gap that closed meanwhile
dropping out and a single title getting its own line; pending songs (at most 20) post as one songs
line; each grouped line goes out at most once per 30 minutes (`SONGS_LINE_MS`) a slot. `told` on
the binding records each line: `titles[key].gap` as `[reachMs, toldAt, endMs]` (where the gap
starts, when its line went out, where the gap ends), `titles[key].locked` as `[toMs, toldAt]`, or
`[toMs, 0, writtenAt]` while strict keeps how far a locked title was played before any line told
of it, then `songsAt` and `episodesAt`. `tellGaps()` skips a queued gap whose pair still names it
in the same sitting: `sameGap()` takes any reach from `reachMs` up to, not including, `endMs` as
the same gap, so filling it forward moves the reach without a second line, and any other reach is a
different gap,
told at once (a two-element pair stored before the end was kept matches only its own reach). A new
sitting (`SITTING_GAP_MS`, 3 hours with no hit) tells the same gap again, and after a restart the
stored time stands in for the hits before it. Each gap a 🚧 line tells, on its own line or in an
episodes line, records `apmedia-gap`. `apMediaStore` normalizes `told` with the rest of the
binding: a pair told, or an untold pair written, more than 7 days ago (`TOLD_TTL_MS`) is dropped,
as is a `songsAt` that old, and past 500 titles (`TOLD_MAX`) only the 500 with the newest told or
written time stay, in their stored order. `allowLine()` caps a binding at `LINES_PER_HOUR` (6) in
a rolling hour: a line over it is logged once per key
(`Plex Media: held back a line for <slot> (6 an hour)`) and not told, and a grouped line stays
pending until the hour frees a place.
`manualTail()` (the `/apmedia check` reply) and `fastForward()` end with `gapAlone` and the fix
while a gap still holds checkpoints back, and mark the gap told. With no gap left, a check of a
whole title that dropped nothing and banked nothing provisionally ends, while any checkpoint is
unearned, with `<n> of its checkpoints still wait:` and the `apmedia check <ref> at <runtime>`
that counts all of it as heard. `tell()` is the one place these lines meet the announce settings,
and today it posts whatever they say (decision D1).

**Picks, held-back titles and the `next` notes.** `progress(key, entryRef)` returns one title's
standing. With no title it lists every title a gap holds back, then the open count and up to
`PICKS_MAX` (5) picks among the ready titles: a priority hint first, then any hint, then a title a
gap holds back, then a started title (an earned checkpoint or anything heard), then the rest; those
last two tiers put the nearest next checkpoint first, and a tie keeps list order.
`statusRow(b).heldBack` counts a strict slot's titles with checkpoints a gap holds back, read from
its heard ranges, locked titles left out: the same titles progress lists. `begin()` registers `describeNext` with
`setGameDescriber(contracts.GAME, { next, hint, bound })` when the monitor has it, beside
`describeHint` (below) and `describeBound` ("The game client"), and `halt()` removes all three. It
answers only for a strict slot (the binding on the asking watch, else the first credited one of
that seed and slot name), reads no scout and no placement, never throws, and tags each unearned
checkpoint past the gap's start with `gap <from>–<to>, heard to <furthest>` or
`played while locked to <time>`.

**Hints.** `hintedEntries(b, index)` reads the monitor's `listHints` rows whose finder is the slot
and leaves out a row with `avoid` (or status 20) or `done`: the waiting player turned the item down,
or the receiver has goaled or released. A row from a monitor without those fields counts as before,
and status 30 makes a row `priority` as the row's own flag does. So those hints mark no title in
`list()`, rank no pick and reach no standing. `list()` on the ready and locked views also returns
`hinted`: every hinted title whatever its status, priority titles first and then in list order, each
`{entryKey, ref, title, kind, status, unit, step, collected, hints, tag}`, a collected title's with
`left` after `collected` and its status reclassified as the list's ("Own checks and collected
titles" below), with `hints` as `[{receiver, item, priority}]` and `tag` its standing's strict tag.
It hands each standing the `slotSets()` and the hint Map `list()` built already, since `list()`
also answers every keystroke of the redeem autocomplete; the done view returns no `hinted`.
`list.js` puts it first as a **💡 Hinted** block, `hintRow()` naming three hints and counting the
rest, paged like the groups and kept when the view has no title of its own, with the empty line
after it.

`describeHint(q)` answers a hint ping for the binding `describedBinding()` picks, as `describeNext`
does, and gives null without an index, a runtime, a reported inventory (`rt.counts`) or a location
of the list the room has not counted yet. Otherwise the first rule that fits gives the line: the
check waits in `pending` (sent and not counted yet while the client is ready, else going out at the
next connect), in `held` (until the Buffering or the title's Rights Expired ends) or in `banked`
(with what opens it); the title is locked (what opens it, `(<have> of <step> received)` past the
first step, and the redeem command while a Wild Ticket is on hand); a checkpoint, from the title's
standing (held by a gap, heard through a point, earned through a checkpoint, or not started, and for
a done title not earned); a movie's or an episode's watch, a book's finish, or a track's place in
its album or part with how many of its tracks are done. A checkpoint is named as its location names
it (`30m`, `formatDuration`), positions in `clock()` form. Unit names are cut at 80 characters
before they are escaped, so the monitor's 300-code-point cut is what bounds the line. It reads no
scout and no placement, and a throw logs at debug and answers null. `test/apMediaHinted.test.js`
covers both, and `test/archipelagoHintPings.test.js` the ping line.

**Own checks and collected titles.** The room never says who checked a location, so a binding keeps
`own`, the location ids the slot earned itself, as a base64 bitset: `credit.packIds` sets bit
`(j - 1) mod 8`, least significant first, of byte `floor((j - 1) / 8)` for id `BASE_ID + j`, trims
trailing zero bytes and leaves out ids outside the band, so all 60,000 ids take 7,500 bytes, 10,000
characters, and `credit.unpackIds` reads anything that is not base64 as the empty set. `''` is a
known, empty record and null an unknown one; the runtime decodes each stored text once (`rt.own`,
`rt.ownText`). `onConnected` seeds a null `own` with
`packIds(union(rt.checked, pending, banked, held))`, so what the room had checked by then counts as
the slot's own: a binding stored before `own` existed, a new link, a new seed (`startOver` sets
`own`, `ownSeed` and `ownAt` null) and a relink that kept nothing all start that way, while a kept
record's `own` comes back as it was. Two tags sit beside it: `ownSeed`, the seed it was seeded on,
and `ownAt`, the `lastCredit.at` it is in step with. The seed writes both (`ownAt` the binding's
`lastCredit.at`, or 0), and so do every credit's patch while `own` is known and every other patch
that writes `own` (`ownTags`), `ownAt` being the `lastCredit.at` that patch leaves. A version of the
bot from before `own` writes none of the three, so after a rollback and a roll forward `onConnected`
finds such an `own` behind (`ownBehind`): seeded on another seed than the room's, as after an
adopting retry the older version made, or with `ownAt` other than `lastCredit.at`, after a credit it
made (a later one, or an older one from a history row its poll read late). It reads that `own` as
unknown and seeds it again from the same union, emptying `ownNoted`, so a title the slot finished
meanwhile counts as its own and the old seed's record never stands for the new seed's heard floor.
Before that `Connected`, an `own` tagged with another seed than the binding's `seedName` reads as
unknown already (`ownKnown`, which `ownSet` and `goalPlayed` read): the heard floor, the collected
marks and the goal read as for a binding from before `own`, and a credit made through the cached
slot_data writes no `own`. A patch that writes `own` while it is behind writes no tags, so a credit
from the history read at a start, before the first `Connected`, cannot make it look current. An
`own` with no tags reads as before. `own` changes only while it is known. `creditIds` adds what it
sends, holds and banks, and replayed ids: ids `rt.checked` holds and `own` lacks, with the inventory
known only those of a title `credit.isUnlocked` opens (`openAt`), with it unknown every one, as the
bank then takes every fresh id. A credit with nothing new to send, hold or bank still records its
replayed ids (`keepReplayed`), and `creditManual` then answers "**The Matrix (1999)** counts as this
slot's own now: another player's collect had checked it." While the inventory is unknown the
credit's patch also appends to `ownNoted` what it added to `own`, and the next items' `settleBank`
(`settleOwn`) takes out of `own` the banked ids it drops (a title found locked under `ignore`) and
every noted id the bank does not keep whose title the items find locked, which a known inventory
would never have given `own`, and empties `ownNoted` in the same patch. `ownNoted` is stored, so a
restart between the credit and the items loses none of it. `releaseHolds` moves held ids to
`pending` by patch, so `own` holds them from the credit that held them. Every check the slot earns
itself, played, by hand, by a Fast Forward, in a polite exit or through a trap's hold, lands in
`own`.

`slotSets(b, rt)` builds `{checked, earned, own, floor, released}` once per caller: `checked` the
room's checked ids with `pending`, `earned` those with `banked` and `held` too (`earnedIds`), `own`
the decoded record or null, `floor` from `floorIds(b, rt)` (`own` with `pending`, `banked` and
`held`, or `earned` while `own` is null), and `released` from `releasedOf(b)`, true only when the
monitor's `slotFinished(watchId, slot)` answers `released: true` (a missing accessor, a throw or no
answer reads false, and so does a slot that only goaled). `isCollected(b, entry, sets)` is true when
`own` is known, the slot is not released, every main location of the entry is checked and one of
them is not in `own`; its `left` is the checkpoints not in `earned`. One reclassification,
`classify(b, entry, counts, sets)`, serves `list()` and its Hinted block, `standing()`,
`progress()`, `statusRow` and the Plex playlists' plan: a collected title `credit.entryStatus` reads
done reads ready or locked (by `credit.isUnlocked`) while `left` is above 0 or the `played` switch
is on, and stays done otherwise. `readStanding` applies it before the opener, so a collected title
that reads locked keeps its opener and gets the 🔒 line. List rows and Hinted rows of a collected
title carry `collected: true` and `left`, `list()`'s totals and first line count them, `standing()`
fills `collected` and `collectedLeft`, and `statusRow` adds `collected`, `collectedDone` (collected
titles still under done) and `doneOwn`, its `done` being their sum, so done, ready and locked add up
to the total. A release the monitor did not hear stays unknown, and such a slot keeps its marks.
`expiryPick` lets Rights Expired take a collected title with checkpoints left that
`credit.isUnlocked` opens, since a hold takes those checkpoints, and never one checked whole,
`played` on or off. `redeem`'s `done already` refusal passes over a collected title that reads open
or locked, so a Wild Ticket can open a collected locked title.

**The heard floor reads `floorIds`.** `earnedFloor(b, rt, entry, floor = floorIds(b, rt))` gives the
furthest checkpoint the slot earned itself, and every reader of the floor goes through it:
`strictIds` (the heard reach of `strictLocations` and the gap the 🚧 lines tell), `readStanding`
(`heard`, `heldBack` and `distanceMs`, and through it the progress view and its picks, `!ap next`'s
tag and the hint ping's heard line), `hintLine`, the strict Fast Forward, and `trackHeard` through
`songEarns`' `floor`. Under Timesanity Strict only the slot's own checks stand for heard time,
`played` on or off: a checkpoint another player's collect checked stays checked, is never sent again
and counts wherever a check counts, while the checkpoints before it still need their minutes heard.
`earnedIds` keeps its meaning everywhere else.

**Waiting-on marks.** With the `waiting` switch on, or while a polite exit runs (its order's third
tier), `maybeScout(b, rt)` sends one `LocationScouts` with `create_as_hint: 0` of the client's
`missingLocations` through `client.scout`, once per seed per process: at the end of `onConnected`,
at `afterSwitch('waiting', true)`, at a leave's start, and from the slot's own player's ready list
while connected, whenever no scout is held for the seed and none is in flight (`rt.scouting` counts
only while its client is still the runtime's, on the same connection, and connected; `onConnected`
clears one from an earlier connection). A slot with nothing missing gets an empty scout at once.
`onScouted` keeps `rt.scout = {seed, slotId, team, items, names, at}`, `items` a Map of location to
`{player, flags}` and `names` each receiver's name (`lookupTables().playerName`, else `Player <n>`),
and logs `Plex Media: scouted <n> locations of <slot> (kept in memory only).` The scout is never
written to disk, posted, logged beyond that count or handed to the monitor or a describer;
`forgetSeed` drops it, and a `!restart` keeps it with the runtimes.
`waitingOf(b, rt, index, entries, earned)` counts, per title handed in, the unearned locations whose
item has `flags & 1` (progression), is for a player other than the slot itself, and whose receiver
is not in the monitor's `doneSlots(watchId)` (guarded: a missing accessor or a throw leaves no
receiver out); the receivers come most key items first, then in slot order.
`marksFor(b, waitingFor, index)` gives marks only to the slot's own player with the switch on,
`waitingFor` being the asker's Discord id, which `list.js` and `status.js` pass only for a slash
reply.
`list(key, 'ready', {waitingFor})` then adds `row.waiting = {items, players}` to each ready row with
a mark and `waitingNote` to the answer (`'pending'` while connected with no answer yet, which also
asks for one, `'offline'` while not connected, else null), and `statusRow` sums the ready titles'
marks as `waiting: {titles, items, players}`, null with no scout or no mark. The locked and done
views carry neither and ask for nothing. `helpers/commandLog.js` writes
`[waiting-on marks not logged]` in place of each reply line that shows a mark ("Command log" below).

**Switches.** `helpers/apMediaSwitches.js` is the registry of a slot's switches, data only: each has
a `name`, `aliases`, a `label`, `short` and `help` texts, `onText` and `offText` for the reply, and
may have `warn(index, cfg, slot)`, a seed default `seed(index, binding)`, and `needs` with a `gate`
text for each. It holds eight, in list order: `intro` (alias `skipintro`, label
`Skip Intro as heard`), whose warning names a slot without Timesanity Strict, where it changes
nothing; `played` (alias `playedonly`, `Goal counts played titles`); `waiting` (alias `waitingfor`,
`Waiting-on marks`); `playlists` (aliases `playlist` and `plexplaylists`, `Plex playlists`),
which needs `ownerAccount` and `ownerToken`; and the four link switches of 2026-12-08, each with a
seed default from `index.links`: `deathlink` (aliases `death` and `dl`, `DeathLink`), `traplink`
(alias `tl`, `TrapLink`), `control` (alias `plexcontrol`, `Plex control`) and `stops` (alias
`plexstops`, `Plex stops`), the last two needing `ownerToken` ("DeathLink and TrapLink", "Plex
control"). Each warning names a server setting while it is off: those of `deathlink` `apMediaTraps`
or `apMediaVoiceTraps`, and `apMediaVoiceCredit`; those of `traplink` `apMediaTraps` or
`apMediaVoiceTraps`; and those of `control` `apMediaPlexControl` and `apMediaVoiceTraps`. `stops`
has none, so its view names no setting even while `plexOn` fails for `apMediaTraps` off or the kill
switch. `switchWord()` compares a typed
name as lower case letters a-z only, so `skip-intro` and `Skip Intro` name `intro` and `waiting for`
names `waiting`, and `onOffOf()` reads `on`, `true`, `yes` and `1` as on and `off`, `false`, `no`
and `0` as off. `effective(spec, stored, index, binding)` is a slot's value: the binding's own
`switches[name]` when set, else the seed's value when the index is known and the switch has a
`seed`, else off, with `from` set to `switch`, `seed` or `default`. A link switch's seed answers
nothing while `index.links.present` is false, so every seed made before world 0.4.2 reads `default`,
and the seed of `control` and `stops` counts only for the bot owner's own binding: the game hands
the registry the binding with `owner` set (`switchBinding`), so a YAML never reaches a friend's Plex
player. In the game, `switchOn(b, name, index)` gives that value (for `intro`, `eventBindings()`,
`introJump()`, `standing()` and the grouped episodes line read it; the goal reads `played` only
through `goalPlayed()`, "The goal" below), `switches(key)` lists each switch's row with its `on` and
`from`, a link switch's help carrying the warnings that hold and, on a friend's binding whose seed
asks for `control` or `stops`, "The seed asks for it; turn it on with /apmedia switch."
(`viewHelp`), and `statusRow()` carries the same rows, which `/apmedia status` turns into the
`Switches on:` line, with `(from the YAML)` after one the seed turned on.
`setSwitch(key, word, on, {by})` refuses an unknown slot, an unknown name (listing the switches) and
a value that is not on or off (giving the command's form). An on then meets the switch's needs in
order: `ownerAccount` (`ownerAccountOf`: the bot owner's own binding, on consented Plex account 1),
then `ownerToken` (`ownerTokenSet()`, the one reading of `homeOwnerToken`, read per call: a string
with something besides spaces in it), and the first that fails answers its gate text. An on of
`playlists` is then refused while a binding on another watch whose slot has the same name in any
case has the switch on or holds `plexLists` (`listsTwin`), since both pairs would carry the same
names. The refusal names that binding's slot and watch (`twinClause`): "`<slot>` on watch #<n> has
Plex playlists on already, under the same names: turn them off there first.", or with its switch off
"`<slot>` on watch #<n> still has Plex playlists the bot made under the same names, waiting to be
deleted: `/apmedia switch playlists off` there tries again." The restore of a kept record runs the
same test ("Kept progress"). An off is never refused for a need, so a stored switch whose need fails
later can still be turned off. A value the switch already has answers `already on` or `already off`
and records no event. It writes nothing, unless the binding has no seed yet: with no index to judge
the default by, it stores the value, which the restore of a kept record keeps over the record's
("Kept progress"). An `already off` for `playlists` while its lists are marked `removing` runs their
removal again ("Plex playlists"). Otherwise it patches the binding's `switches`, calls
`afterSwitch(next, name, on)`, the one place a switch's side effect starts, records `apmedia-switch`
(`{slot, name, on, by}`) and answers with `onText` or `offText`, the warning after it when one
applies. `afterSwitch` does nothing for `intro`; for `played`, it tells the Plex playlists, and when
the switch goes off with the client ready and the inventory known it sends a goal the collected
titles complete; for `waiting` on, it scouts (`maybeScout`); for `playlists` on, it clears
`removing` and each list's `ownCheck` and syncs 10 s later; for `playlists` off, it drops a failed
sync's retry (`forgetLists`), marks the lists `removing` and deletes them (`removeLists`), or with
no list stored clears `plexLists`; for `deathlink` and `traplink`, it calls the client's
`updateTags()`, since the room routes a bounce by the tags it last heard; for `control` off, it ends
a Plex pause the game still holds in force and plays again (`endPlexEffect`). `onText` and
`offText` take only the slot, so `setSwitch` builds three answers itself: `played` on adds " While
its polite exit runs, the goal still counts every finished title." while a leave runs, else " The
room released it, so the goal still counts every finished title." on a slot `releasedOf` reads
released; and `playlists` off, with `ownerTokenSet()` false while a list holds an id or a `triedAt`,
answers "Plex playlists are off for `<slot>`. The ones the bot made stay in Plex until
`homeOwnerToken` is set in config/plex.js and the bot is started again.", since nothing can be
deleted then.

**Skip Intro.** `runSessions` in `apMediaWatch.js` turns an episode's forward step that fails the
span bound, while either poll was playing, into a jump
`{accountId, ratingKey, fromMs, toMs, wallMs, padMs, at}` and hands it to the optional `onJump`
dep after the pass's spans: each one awaited, a throw only warned, none once the watcher stops.
The jump's `padMs` is a rate-1 step's pad, the poll plus 10 s (25 s at the default poll, at most
90 s): at its own rate a 75 s jump over a 15 s poll would carry 85 s, and every range it joins in
`cleanRanges` would keep that pad. A first sight only sets the baseline, so a restart, a watcher
start or a link made mid-episode makes no jump, and an intro skipped before the watcher first sees
the episode keeps its gap. `introStep(jump, intro)`, a pure export, is true when the jump starts
no earlier than one bound (`wallMs` times 2.5, plus 20 s) before the intro and no later than its
end, ends at or past the intro's end, and is at most one bound longer than the stretch of the
intro it skipped, so a seek that lands at the intro's end passes too. `apMediaPlex.metadata()`
asks with `includeMarkers=1`, so the one metadata cache holds an item's `Marker` rows, and
`markers(rk)` maps them to `[{type, startMs, endMs, final}]` sorted by start, dropping a row
without two finite offsets and an end past its start. The cache keeps an item for the process's
life and Plex marks an intro once its analysis reaches the episode, so `markers()` reads an item
cached without a `Marker` array again, past the cache, at most once an hour per rating key
(`MARKER_RECHECK_MS`, the last 2,000 keys remembered), and replaces the cached item when that
read succeeds; a failed re-read keeps the old item and waits the hour.

The game's watcher gets `onJump: (jump) => introJump(jump)`. `introJump()` runs outside the queue:
it returns before any Plex read when the jump's account has no strict binding, takes the first
marker of type `intro` (a failed read logs at debug and returns), and goes on only when
`introStep` holds. Each strict binding then takes the episodes of its list the jump hit whose plays
it records (under `ignore`, only open ones). With the switch on, it gets the jump as a `span` event
with `source: 'intro'` and the jump's `padMs` through `handleEvent(event, b.key)`, heard as a
session span is, and `apmedia-intro` (`{slot, title, fromMs, toMs}`) is recorded for each of those
episodes. With the switch off, it keeps the jump in `rt.introSeen` instead, entry key to
`{fromMs, toMs, at}` for each of them: runtime only, at most 100 titles, the oldest out, emptied by
`forgetHeard()`. `standing()` sets `heard.intro` to that jump when the first gap lies inside it,
give or take 1 s (`INTRO_SLACK_MS`). While the switch is off, `standingText()` then ends the fix
with "Plex's Skip Intro made that gap: `<p>apmedia switch intro on` counts a skipped intro as
heard.", and the grouped episodes line ends once with "Plex's Skip Intro made a gap above: …" when
a gap it shows has `heard.intro`. A jump made from the watcher's first sight of the episode, with
no span heard before it, leaves a gap that starts at the earlier reach, outside the jump, so that
gap gets no tail. A stop and start of the bot empties `introSeen` (a `!restart` keeps the
runtimes), so after one the gap's lines and `/apmedia progress` carry no tail. Skip Intro reads no
movie's markers and no credits marker; DeathLink's walk-out reads a movie's or an episode's credits
marker for where the title counts as finished ("DeathLink and TrapLink").

### Ids, names and the data package

AP 0.6.8 fixes item and location names and ids at import and has no per-seed data package. The
world's class tables therefore hold placeholders on ids every seed shares: `Popcorn` (filler) is
item 1,347,000,001, `Wild Ticket` (useful) 1,347,000,002, `Unlock i` is 1,347,001,000 + i (i up to
20,000), and location `Check j` is 1,347,000,000 + j (j up to 60,000). World 0.3.0 appended the
other fixed items in the free band below the first unlock (`constants.fixed_items`, never
renumbered): Nachos, Large Soda, Candy Bar, Hot Dog, Soft Pretzel and Ice Cream Sandwich (filler)
1,347,000,003 to 1,347,000,008, Fast Forward and Remote Control (useful) 1,347,000,100 and
1,347,000,101, and Buffering, Rights Expired, Commercial Break, Shuffle Mode, Rewind, Intermission
and Slow Motion (trap) 1,347,000,200 to 1,347,000,206. Every older id is unchanged
(`test_fixed_ids_are_appended_and_every_old_id_is_unchanged`). World 0.4.1 appended Book Progress
(progression, skipping progression balancing) at 1,347,000,103, leaving 1,347,000,102 free for a
later release. Item and location ids are
separate namespaces, so Popcorn and `Check 1` share an id. In `stage_generate_early` the world
builds one registry from every Plex slot's list. Units and locations are unioned by key, so two
lists holding the same movie share its unlock and its locations; ids come from sorted keys only;
the first player to list a key names it. A name that clashes, ignoring case, with another or with a
reserved name (every fixed item, Victory, the goal counter, Plex Media Goal, every group name,
and the placeholder spellings) gains a tag in brackets: the rating key, the show's rating key for a
show's unlock, `<playlist>:<part>` for a playlist part, the playlist's rating key alone for the
unlock a playlist's parts share under `songs_per_unlock`, the catalog id for a book, or its first
listed book's catalog id for the unlock an audiobook series shares under `book_series_order`. A
name that
would be all digits (a movie with no year, such as 1917) gains its kind: `1917 (movie)`. The real
names go on the Item and Location objects, so the fill, the rules and the spoiler see titles. Of a
list's names only a movie without a year can spell one of world 0.3.0's fixed names, so from 0.3.0
a yearless movie called Rewind is `Rewind [<rating key>]`. That rename is display only and ships
under builder 1: it moves no id or key, the bot reads every id from slot_data, and a seed already
generated keeps the data package it shipped with. World 0.4.1 reserves Book Progress and six names
later releases add (Film Reel, Plex Media Unlocked Time, Easter Eggs, Reviews, Box Sets and
Listening, `registry.SET_ASIDE`), so a yearless movie that takes one of them is renamed once, in a
seed made with 0.4.1 or later, and not again release by release.

**`stage_modify_multidata` swaps a per-seed data package into the multidata**
(`multidata["datapackage"]["Plex Media"]`): a new dict with the real names on the placeholder ids,
its four keys in alphabetical order, its groups as sorted lists, and `checksum` computed on exactly
that dict. MultiServer, archipelago.gg and every client name items and locations by it.
archipelago.gg's upload re-sorts the keys and recomputes the checksum, and refuses a seed whose
checksum differs; a copy of that check passes in scenarios A to F of `test:apworld`, and
archipelago.gg accepted the 2026-11-13 rehearsal's world 0.2.0 seed (Phase 17A's G1); no 0.3.0 seed
has been uploaded yet. `worlds.network_data_package` is never touched. The
package's item groups are Movies, Shows, Albums, Playlists and Books (the seed's unlocks by kind),
Snacks, Useful (Wild Ticket, Fast Forward and Remote Control) and Traps, and Everything (every
fixed item and unlock). Book Progress is in a seed's package, Everything and Books only while one
of the seed's lists holds a Book Progress, so a seed without one ships the package world 0.4.0
would. The class's `item_name_groups` holds Snacks, Useful and Traps, whose
members every seed shares, so a YAML can name them (`non_local_items: [Traps]`): AP expands a
group before the world reads the option, and `_real_items` passes a fixed item's name through.

**Nothing in the world may depend on a clock, a random draw or set order.** The `!ap next` worker
rebuilds the seed in another process, under another hash seed, and replays generation's placements
by the placeholder names, so `create_item` takes `Unlock i` to mean registry unit i. Scenario C of
`test:apworld` regenerates its seed under another `PYTHONHASHSEED` and requires the same locations
and checksum. Universal Tracker regenerates one slot on its own, which would give other ids, so the
world sets `disable_ut`. **A Plex Media seed therefore needs the apworld installed on the bot's PC
for its room's whole life**; without it the worker answers every slot from sphere 1.

Ids, keys and names are frozen per `BUILDER_VERSION` (1, in both `apMediaContracts.js` and
`constants.py`). A change to anything an id or a name is derived from ships as a new builder
version, and `entries.py` keeps rolling every YAML an earlier builder wrote. An item id appended
in the free band changes no existing one, so world 0.3.0's stayed under builder 1.
`test:apworld` compares two golden files, `apworld/tests/fixtures/builder1_mixed.expect.json`
(builder 1's ids and names) and `test/fixtures/apmedia/slot_data_mixed.json`, which only
`--update-golden` rewrites, and `test/fixtures/apmedia/plan_cases.json`, which only
`make_plan_cases.py` rewrites.

Generation also translates the name-keyed common options to the slot's own real names
(`local_items`, `non_local_items` and `start_hints` by unit; `exclude_locations`,
`priority_locations` and `start_location_hints` by location; `Everything` and `Everywhere` to the
slot's own units and locations), ignores `start_inventory` with a warning, since `starting_unlocks`
opens the first titles, and empties item links with a warning: their unlocks carry each seed's own
titles.

### slot_data (schema 1)

**The bot never derives an id: every location and item id it sends or counts is read from
slot_data.** Its top level holds `schema`, `game`, `world_version`, `builder`, `generated_at`,
`created_at`, `label`, `goal_percent`, `goal_count`, `entry_count`, `tv_unlock`,
`episodes_per_unlock`, `songs_per_unlock`, `locked_watches`, `checkpoint_items`,
`timesanity_strict`, `timesanity` (minutes per kind; the album timer covers playlist parts),
`items` (the Popcorn and Wild Ticket ids), `units` (`{id, name, kind, steps, start}`, `start` being
the copies given at the start) and `entries`, in list order. Each entry repeats its YAML fields
and adds `u` (its unit's item id), `s` (the copies of that unit it needs), its main location ids
(`w` for a movie or an episode, `f` for a book, and a last element on each album or playlist
track, `null` under 30 s) and `cp`, its checkpoints as `[minute, location id]`.

World 0.3.0 added keys without a new schema: `items.snacks` (name to id, Popcorn included),
`items.useful` (`{fast_forward, remote_control}`), `items.traps` (keyed as `contracts.TRAPS`:
`buffering`, `rights_expired`, `commercial_break`, `shuffle_mode`, `rewind`, `intermission`,
`slow_motion`), `snack_bar` (`{trades, price}`) and `pool`
(`{snacks, traps, fast_forwards, remote_controls, wild_tickets}`: what the slot's pool holds
after `exclude_locations` took its share, which only generation knows). **A seed without them
gets none of the new behaviour**: `apMediaCredit.itemIds` reads a snack, useful or trap id only
when slot_data names it, and `snackBarOf` and `poolOf` give null, so a 0.2.0 seed counts as it
did, has no Snack Bar, and its welcome has no pool line.

World 0.4.0 added `songs_per_unlock`, also without a new schema: 0 in a 0.4.0 file without the
setting, and missing in every 0.2.0 and 0.3.0 seed. Above 0, every part of the list's playlist
carries one unit's `u`, that unit's `steps` is the number of parts, and each part's `s` is its
place in part order; at 0 each part is a unit of its own with `s` 1. The bot reads no
`songs_per_unlock`: `credit.isUnlocked` judges each part by its own `u` and `s`, as it judges an
episode, so both kinds of seed count the same way.

World 0.4.1 added `book_series_order` (true or false) and `book_progress`, also without a new
schema, and a seed without them reads as both off. With the first on, the numbered books of one
series share one unit, keyed `book-series|<series key>`, its `steps` the number of books and each
book's `s` its place in number order; those books alone carry `se` (the series) and `sq` (the
number) after `au`, which the bot reads to show the series, whatever the YAML entries of the other
books hold. `book_progress` is null while the list holds no Book Progress, else `{stages, item}`,
the stage count and Book Progress's id; while it is set, a book's `cp` rows are
`[minute, location id, stage]`, its finish is in the last stage, and each audiobook unit's `units`
row reads `start: 1`. **The bot reads a stage from its row and never works one out.**

The bot of 2026-12-08 reads four keys no world writes yet, ahead of world 0.4.2: `death_link` and
`trap_link` (true or false), `death_link_grace` (minutes) and `plex_control` (`off`,
`pause_and_seek` or `also_stop`). `indexSlot` keeps them as
`index.links = {present, deathLink, graceMs, trapLink, plexControl}`: `present` is true only when
slot_data has `death_link`, `trap_link` or `plex_control`, the grace is rounded and held to 1 to 60
minutes (10 without the key, whatever `present` reads), and an unknown `plex_control` reads `off`.
They are the link switches' seed defaults ("Switches" above), and the walk-out's grace.

**slot_data names no person.** The room hands it to any client joined as the slot, and
archipelago.gg's tracker API (`/api/slot_data_tracker/<tracker>`) serves it to anyone, so the
Discord user id and Plex account id that `/apmedia yaml` writes into `list_info` stay in the YAML.

**A hand-edited list cannot make it any size.** `entries.py` refuses a list whose entries come to
more than 16 MiB as slot_data's JSON, and an `id`, `sid` or book `w` over 1,000 characters, and cuts
longer display text at 1,000 characters. A list at every cap of `/apmedia yaml` comes to about 3 MiB
(`test_pure.py` builds one), and the bot's game client takes at most 128 MiB a frame. The id cap
also bounds the data package: a book's id is the bracket tag of each of its names when two titles
clash. Names clip titles at 100 characters, so the text cut renames nothing.

**`generated_at` is the credit floor.** `fill_slot_data` writes `int(time.time())` there, outside
logic, so determinism holds. `apMediaCredit.indexSlot` refuses slot_data without a positive number
in it, and the game turns that refusal into a `refused` binding with reason `slot_data`, never a
credit from time 0. slot_data is fetched once per seed and slot: the client's Connect asks for it
only while the cache under `data/archipelago/apmedia/` has none, and a cached copy that cannot be
indexed is dropped, so the next Connect asks again.

### The game client (`helpers/apMediaClient.js`)

`ArchipelagoClient` has four hooks whose defaults are the observer's behaviour exactly;
`test/archipelagoConnect.test.js` still pins the observer's Connect.

| Hook | The observer | `ApMediaClient` |
| ---- | ------------ | --------------- |
| `connectPacket()` | `game: ''`, `items_handling: 0`, the `Tracker` tag, `slot_data: false` | `game: 'Plex Media'`, `items_handling: 7`, tags `AP`, `PlexMediaBot` and `NoText`, then `DeathLink` and `TrapLink` while the slot's switches have them on, `slot_data` only when it is not cached, version 0.6.1 |
| `wantsDataPackages()` | true: it names everything it relays | false: it never shows a name, and a multi-megabyte package is a synchronous parse on the thread that feeds voice |
| `subscribeRoomState()` | `Get` and `SetNotify` on every slot's status and hint keys | nothing |
| `refreshTarget()` | nothing | re-reads the watch's address and password before every connection attempt; no watch stops the client with `orphaned` |

The server refuses checks and a goal from `Tracker`, `TextOnly` and `HintGame` clients, so the game
client carries none of those tags. `NoText` keeps chat and the item feed off its socket, since the
watch on the same room relays them already.

Its events: `connected` (`{seedName, team, slot, slotId, slotData, checked, missing}`), then
exactly one `items` (`{items, added}`), because MultiServer puts the first `ReceivedItems` in the
`Connected` frame and sends none at all to a slot that holds nothing; then an `items` per change,
`checked` (`{ids}`, from `RoomUpdate`), `scouted` (`{locations}`, from `LocationInfo`), `death` and
`traplink` (from `Bounced`, "Link tags and bounces" below), `invalid`,
`orphaned`, `stale` (`{seedName, expected}`), and the inherited `fatal` (`{reason, errors}`) and
`status`. A `ReceivedItems` at index 0 replaces the list, one at the
list's length appends, and any other sends `Sync` and is dropped. `sendChecks` and `sendGoal`
return true only when the socket took the frame. `scout(ids)` sends one `LocationScouts` with
`create_as_hint: 0` of the given ids that the last `Connected` named missing, since MultiServer
looks each id up in the slot's world without a check and ends the connection on one it lacks; it
answers false while not connected, and true with nothing left to ask, sending nothing. `say(text)`
sends one `Say`, cut to 400 characters, and refuses (false) a blank text, anything but printable
ASCII on one line, and a text whose first character after spaces is `!`, a quote or a backslash:
MultiServer splits a `Say` with shlex, which drops leading spaces, quotes and backslashes, runs it
as a command when its first word then starts with `!`, and sends every `Say` but an `!admin` one
to the room as chat first. MultiServer
0.6.8 takes a `Say` from a `NoText` client, checking only `isprintable()`, and leaves the sender's
own `NoText` socket out of the chat it broadcasts. A re-pointed or re-passworded watch gets a fresh
client object: `stop()` then `start()` on one client could run packets still queued from its old
socket.

**Link tags and bounces.** The game passes `linkTags: () => linkTagsFor(binding)`, read at every
`Connect` and `updateTags()`: `DeathLink` while `switchOn(b, 'deathlink')` and `TrapLink` while
`switchOn(b, 'traplink')`. The client keeps only those two words, in that order, and a reader that
throws is warned once and reads as none. `connectPacket()` records what it sent (`sentTags`), and
`updateTags()` sends one `ConnectUpdate {tags}` when the set differs from it and the socket is ready,
and answers whether it went. The game calls it at each `Connected`, after the patch that takes the
seed on (the first `Connected` of a seed learns `death_link` only from its slot_data, after a
`Connect` sent with the tags of no seed), and when either switch changes. MultiServer 0.6.8 replaces
the client's tags on a `ConnectUpdate` and prints "<slot> (Team #1) has changed tags from [...] to
[...]." to the room's text clients as a `TagsChanged` print whose `tags` hold `PlexMediaBot`, so
every watch's relay drops it; the game client, `NoText`, gets no copy, and neither link tag stops
the server taking its checks and goal. `sendDeath(cause)` needs `DeathLink` in the tags and a ready
socket and sends `Bounce {tags: ['DeathLink'], data: {time, source, cause}}`, `time` the unix time
in seconds and `source` the slot name as the room spells it; it keeps the last 20 times it sent and
answers that time, or false when nothing went. `sendTrapLink(name)` sends
`Bounce {tags: ['TrapLink'], data: {time, source, trap_name}}` on the same terms and answers whether
it went. A `Bounce` with no teams, games or slots reaches every client of the team whose tags share
one with it, the sender included, and the server keeps nothing, so a death the bot sends comes back
to its own client and to every client of its other slots that carries the tag, and one sent while a
client was down never reaches it. `_handlePacket` takes `Bounced` itself, since the base renders a
DeathLink as a relay line. A `Bounced` with no data, a `time` that is not a finite number
(`Number.isFinite`, which converts nothing, so a word, null or a numeric string drops too) or a
`source` that is not a string, or is blank, emits nothing, whatever its tags (the owner's rules,
2026-12-08, and 2026-12-09 for a blank source; the stock clients drop only a death with no time). A
blank source is one that `plainText` (`helpers/apMediaLinks.js`, which the game shows a sender
through) turns into nothing: empty, or only white space and C0 and C1 control characters
(U+0000-U+001F, U+007F-U+009F), U+FEFF counting as white space; U+200B or U+2060 alone, zero-width
characters `plainText` keeps, are not blank. A stock client's keep-alive is a `Bounce` to its own
slot with neither tags nor data, and reaches the bot's client whenever a person plays the same slot.
Past that, a `DeathLink` one from another slot, at a time this client did not send, emits
`death {time, source, cause}`, and a `TrapLink` one, while `TrapLink` is in the client's own tags,
from another slot and with a `trap_name` (cut to 60 code points), emits
`traplink {time, source, trapName}`, the time and the source as they came (a source is never folded
or trimmed).

**A room on another seed gets no Connect.** The game passes `expectedSeed()`, which reads the
binding's `seedName` from the store at every `RoomInfo`, so a seed taken at the first `Connected`
counts from the next connection on, under the same client. When the room names a seed and the
binding holds another, the client stops before its `Connect` and emits `stale`, and the game marks
the binding `stale`. The old slot name sent to such a room was refused `InvalidSlot` when the new
seed had no slot by that name, and `InvalidGame` when its slot by that name played another game,
which the game took for a refusal and tried again at every `start()`; with a Plex Media slot by
that name in the new seed, the bot joined as that slot. A binding with no seed yet, a room that
names none and a reader that throws (logged) connect as before, and the check at `Connected` (a
new seed goes `stale`, no seed is refused `seed`) still applies to them.

**Behind a room URL, another seed is first another room.** An archipelago.gg room keeps its seed for
life. A sleeping room wakes on a new port, and the first read of its page can still name the old
one, which another room may hold by then. On 2026-11-17 the bot started after the PC had been off,
and both the watch and the slot reached a foreign room on the old port and were refused
`InvalidSlot`; under the plain check the slot would have gone `stale`, which a watch's `!ap retry`
does not rebuild. So for a target of kind `room`, another seed in the first `WRONG_ROOM_TRIES` (4)
attempts of a connection sequence closes the socket instead of stopping the client, and the base's
backoff (5, 10, 20 and 40 s) reads the room page again. `attempt` counts the sequence and a
`Connected` starts it over; each such answer logs a warning naming both seeds. The fifth answer in a
row is the room's own new seed as far as the game can tell (a `/config` room pointed at another room
URL, or a link left over from another room), and the binding goes `stale`. A `host:port` target goes
stale at the first answer, since a self-hosted server can restart on another seed at the same
address. The watch's own observer is unchanged: a foreign room still refuses it, which pauses the
watch until `!ap retry`.

**A retried stale slot clears nothing until it takes a seed on.** `/apmedia retry` sets the
runtime's `adopt`, under which `expectedSeed()` answers null, and leaves the binding's seed and
progress as they are. Its next `Connected` decides: the slot's own seed resumes it with nothing
cleared, and another seed clears the old seed's progress (`startOver`) and takes the new one on,
but only once nothing more can refuse it there: a duplicate link of that seed's slot, or slot_data
the bot cannot read, refuses the slot with the old seed whole. `adopt` covers the seed the room is
on at that retry and no other. It ends at that `Connected`, and at a refusal or a lost watch, so a
seed the room moves to later is marked stale with its notice and needs a retry of its own. Until it
ends, the old seed's armed traps and holds wait (`undecided`), since that seed may yet be cleared.
A process restart drops `adopt` too: at its next `RoomInfo` the slot is marked stale again, with
one notice, while the room is on another seed, and resumes once the room is back on its own. Before
this, a retry cleared the progress at once, which cost a slot its own seed whenever the room went
back to it.

**The bot's own join and leave lines stay out of the relay.** `isSelfDirected` is also true for a
`Join` or `TagsChanged` whose tags include `PlexMediaBot`, and for a `Part` whose text ends in a
Python tag list holding it, such as `Zack (Team #1) has left the game. Client(0.6.1), ['AP',
'PlexMediaBot', 'NoText'].`: AP 0.6.8's `Part` carries no tags field, only that text. A person's own
client on the same slot has its own tags and still relays. The rule is room-wide, so any client
tagged `PlexMediaBot` on any slot is hidden, a second bot or a spoofed tag included.

**The monitor's side** (`helpers/archipelagoMonitor.js`). `describeSlot(watchId, name)` answers
from the watch's observer what its room says about a slot: `{known, canonical, slotId, game}`, or
null for no such watch. `known` is false until the watch has read the room, and a null `game` with
`known` true means not read yet, never another game. `onWatchChange(fn)` returns an unsubscribe and
calls `fn({watchId, change, watch})` synchronously after a watch is `added`, `removed`, `restarted`
(the same room), `repointed` or `disabled` (by `archipelagoEnabled` going off); a listener's throw
is logged and swallowed, and a listener must not call back into the monitor, so the game queues its
work. `listHints` rows carry `location` and `findingPlayer`, and `/apmedia list` marks a title as
hinted by location id among the hints whose finder is the slot itself: a clipped or collision-tagged
name would not match. They also carry `status`, `avoid` and `done`, which the game reads to leave a
hint nobody can use out of its views ("Hints" under "How a play becomes a check").
`restartWatch` hands the fresh client the old one's `slotGames` along with its
`slotNames`, so `describeSlot` knows a slot's game straight after `!ap retry`.
`slotFinished(watchId, slotName)` reads the watch's client directly, never through `resolveSlot`,
which answers a finished slot with no slot id: `{goaled, released}` for a slot its room names, null
without a client or for a slot it does not name. A release announced while the bot was down, or
while the watch was disconnected, stays unknown (`restoreReleases` puts back only the ones it
heard). `doneSlots(watchId)` gives the slot ids nothing can help any more: every slot that goaled or
released, and every item-link group all of whose members did (`goesNowhere`), or null without a
client; `finishedSlots` also counts fully checked slots, which may still wait on an item. The game
reads both guarded, so a monitor without them, or one that throws, counts nothing as finished.
Before the relay posts a DeathLink, `sentByBoundSlot` asks the game's `bound` describer, which
`begin()` registers beside `next` and `hint` (`describeBound`), whether a binding on that watch
holds the slot the death's `data.source` names (on the room's seed when both are known) and posts
that slot's own 💀 line, and drops the death when one does. `describeBound` answers false while
`apMediaAnnounce` is `off` or the binding's `announce` is false, so a muted slot's death relays as
any other. The bot's client sends the slot name, while a stock client sends `<alias> (<name>)` for
an aliased slot, which names no slot here and relays.

### Bindings, refusals and the goal

A binding (`data/apmedia_slots.json`, key `<watchId>::<slot in lower case>`) ties one slot of one
watch to one Discord user: `watchId`, `slot`, `userId`, `boundAt`, `boundBy`, `seedName`, `state`,
`stateDetail`, `pending`, `banked`, `redeemed`, `wildUsed`, `goalSent`, `announce`, `welcomed`,
`lastCredit` and `lastTarget`, plus six fields the game adds: `backfillSeed` (the seed whose history
backfill has run), `gapFromS` (the second after the history mark a restored binding had been
credited through, where wave 2's read of its gap starts, until a read of it ends), `gapWindowS` (a
week before that mark, where this version's read starts instead) and `gapSkip` (the history keys
that read leaves out), `announceChosen` (set by every `setAnnounce`) and `watchChannelId` (the
watch's channel, kept for a notice after the watch is gone). `heard` holds a strict slot's heard
ranges, and world 0.3.0's items and traps added `itemsSeen`, `held`, `holdUntil`, `holdMs`,
`expired`, `armed`, `speedRestore`, `ffUsed`, `rcUsed`, `snackSpent`, `bought` and `trades` ("Items
and traps" below). `told` keeps the marks of the 🚧 and 🔒 lines and `switches` the slot's switches;
`own` and `ownNoted` hold the checks the slot earned itself, with `ownSeed` and `ownAt` the seed and
the last credit `own` is in step with ("Own checks and collected titles" above), `leave` a polite
exit under way (`{at, by, next, titles, checks, said, idle, seed}`, "A polite exit") and `plexLists`
its Plex playlists (`{watch, listen, skip, at, error, failures, removing}`, "Plex playlists"). The
slot is stored in the room's spelling, from `describeSlot`, and put right again before every
connect, so a name linked before the watch had read the room needs no `InvalidSlot` round trip.

| State | Earns | Means | Way out |
| ----- | ----- | ----- | ------- |
| `active` | yes | connected, or trying to | |
| `refused` | yes | the room refused the client (`InvalidSlot`, `InvalidGame`, `InvalidPassword`, `IncompatibleVersion`), its slot_data cannot be read (`slot_data`), or another binding holds this seed's slot already (`duplicate`) | `/apmedia retry`, a change of its watch, or any `start()`; the next `Connected` makes it `active` |
| `stale` | no | the watched room is on another seed than `seedName`, seen in `RoomInfo` before the slot name goes to the room | `/apmedia retry`; at its next `Connected` the slot's own seed resumes it, and another seed clears `pending`, `banked`, `redeemed`, `wildUsed`, `goalSent`, `welcomed`, `lastCredit`, `backfillSeed`, `heard` and every item and trap field, after putting a Slow Motion speed back, and is taken on |
| `orphaned` | no | the watch was removed | on watch #0, `/apmedia retry` once `/config`'s Archipelago settings are complete again; any other id is never handed out again ("Watch ids"), so `/apmedia unlink` and `/apmedia link` on the room's new watch. An `added` watch never revives one, since #0 may come back as another room |

A refused slot keeps earning: a changed room password refuses the client, and a retry with the new
one sends what was earned meanwhile. Each refusal posts one notice with its fix, and the same
refusal again (every `start()` retries refused slots) posts nothing more; `/apmedia retry` clears
`stateDetail`, so a manual retry reports again. `archipelagoEnabled` going off parks every client
without orphaning anything. A slot back in its room after a refusal, or after an `/apmedia retry` of
a refused, stale or orphaned slot (`rt.rejoin`), posts one 🟢 notice from `backLine()`. It names the
checks earned meanwhile that the reconnect sent, and after a stale slot's retry whether the slot is
back on its own seed with nothing lost or on the room's new seed, and then whether it picked up what
an unlink kept on that seed ("Kept progress" below). The retry's reply names the channel that gets
the line.

**One slot of a seed, one binding.** The key holds the watch id, and `addWatch` does not compare
targets, so two watches can point at one room and one slot can be bound through each, by two
people: one list would then count both people's watching and spend each Wild Ticket twice. So at
`Connected`, before the seed is taken, a binding that finds another crediting binding already
holding the same seed and slot (ignoring case, and not itself refused as `duplicate`) refuses
itself with reason `duplicate` and a fix naming that watch. It never stores the seed, so it has no
list and earns nothing; it counts once the other link goes and it is retried.

**Kept progress** (`data/apmedia_archive.json`). `unlinkPreview(key, {by})` runs on the queue and
writes nothing: it counts what an unlink would drop, the `pending`, `banked` and `held` checks, the
titles with heard ranges (from the runtime's copy when there is one, which may hold a stretch not
flushed yet), `wildUsed`, `ffUsed`, `rcUsed`, `snackSpent`, `trades`, the armed traps, and one hold
for a Buffering in force or waiting for the slot's next check plus one per title whose rights are
still out. `held` is null for a binding with no seed or nothing counted, so a slot holding only
switches, an announce flag or its own record (`own`, `ownNoted` and their tags) is never asked: an
unlink that keeps nothing forgets which titles another player's collect checked, and the relink's
first `Connected` seeds `own` whole, so every title the room had checked counts as the slot's own. A
polite exit and the Plex playlists count for nothing here either. Its question adds the retry
sentence only for a refused binding whose stored fix (`stateDetail.fix`) names
`` `/apmedia retry` ``, and not when
`stateDetail.adopting` is set: `refuse()` sets it on a refusal met by an adopting retry, after which
a plain retry expects the old seed again and the slot goes stale. The fixes of a duplicate, an
`InvalidGame` and an `InvalidSlot` in a read room without the slot say to unlink or link instead,
and the one for unreadable slot_data names no retry. A stale slot's retry would take the room's new
seed without that progress, and an orphaned one has no room to go back to. With `by` someone other
than the slot's player (the owner on a friend's slot), the question and the kept reply say
`<@player>'s next link of this slot on the same seed` where the player's own say
`a new link of this slot on the same seed` (`keptFor`).

`unlink(key, by, {keep})` flushes the runtime's heard ranges and reads the binding again first, and
with `keep` and something held puts
`{seedName, slot, userId, watchId, archivedAt, creditedToS, seenKeys, binding}` into the archive
before any teardown. `creditedToS` (`creditedThrough`) is the last second of Plex history the slot
had been credited through: its player's history mark (`newestViewedAt`), lowered for a stale or
orphaned slot to the second before `stateDetail.at`, when it stopped counting, and null with no
consented account or no mark. `seenKeys` (`keptSeen`) is the mark's seen keys, the rows of its
7-day window the poll had read by then; null for a slot outside `CREDITED`, whose rows read since it
stopped counting were never credited to it, and for a window past `ARCHIVE_SEEN_MAX` (10,000 keys;
a key over 200 characters is left out). A put that answers false (jsonStore's `persist()`: a blocked
file or a failed write) or throws logs a warning and leaves the binding linked with its client, and
the put has left memory as it found it (below). An unlink that writes no record, without `keep` or
with nothing held, removes any record of the binding's seed, slot and player: a record whose removal
at a restore never reached the disk is back after the next start, and the next link would bring back
what this unlink drops. The record is the slot's player's, never `by`'s, so the owner can keep a
friend's progress for them, and `keep` defaults to false, so a direct caller unlinks as before.

Records are keyed `<seedName>::<slot, trimmed and lower-cased>::<Discord user id>`, with no watch
id, so a link through another watch of the room finds one. The store keeps a record 30 days
(`ARCHIVE_TTL_MS`) and 20 at most (`ARCHIVE_MAX`): `get` and `list` skip an expired one, and `put`
drops the expired ones and the oldest past 20. A newer record of the same seed, slot and user
replaces the older, while another user's record of that slot stays. `put` is all-or-nothing in
memory: when `persist()` answers false it puts the cache back from a copy taken before its pruning,
the pruned records in their order and the new key gone, since the next write that works saves the
whole cache, and with it that pruning. The kept binding is shaped with `lastTarget: null`, so no
room address reaches the file. The store is durable, like the bindings, since a record exists
nowhere else, and `health()` and `healthy()` include it.

`onConnected` restores once the slot is past the duplicate and slot_data refusals, after `startOver`
for an adopting retry and before the rest of that `Connected`. A binding with no `seedName`, a new
link or a stale slot that `startOver` cleared, takes the record of that seed, slot and user
(`restoreKept`): it patches `seedName` and `KEPT_FIELDS` (`pending`, `banked`, `held`, `redeemed`,
`wildUsed`, `goalSent`, `welcomed`, `lastCredit`, `backfillSeed`, `heard`, `itemsSeen`, `holdUntil`,
`holdMs`, `expired`, `armed`, `ffUsed`, `rcUsed`, `snackSpent`, `bought`, `trades`, `told`,
`announce`, `switches`, `own`, `ownNoted`, `ownSeed` and `ownAt`; never `speedRestore`, which the
unlink put back, `leave` or `plexLists`, since a relink resumes no polite exit and makes new
playlists, or a runtime field). The record's `own` stands as it was, so a title another player's
collect checked while the slot was unlinked reads collected after the relink; the seed of a null
`own` at that `Connected` runs after the restore, so it seeds only a record that had none (one from
before `own` existed) or one behind (`ownBehind`, "Own checks and collected titles"), and the
relink's first items settle the restored `ownNoted`. The binding's own settings are the newer
choice, made on the new link before this `Connected` or on the other seed before an adopting retry:
`switches` are the record's with the binding's own entries over them (`setSwitch` stores even an
`already` answer on a binding with no seed), and the binding's `announce` stays when it is off or
`announceChosen` is set, which every `setAnnounce` sets, since an on reads the same as the default.
A kept record is no binding, so `setSwitch` let a slot of the same name on another watch turn its
playlists on meanwhile: a `playlists` on that comes back is stored off while `listsTwin` finds such
a binding, and `restoreKept` answers `{binding, listsTwin}`. It calls `forgetHeard()` so that a
runtime copy loaded before this `Connected` cannot write over the kept ranges, removes the record
and logs `Plex Media: <slot> picked up the progress kept from its unlink.` The rest of the
`Connected` runs on the restored binding: ids the room checked meanwhile leave `pending`, `banked`
and `held`, `pending` goes out, the goal check runs and overdue holds end. The ♻️ line, through
`announce()`, and `apmedia-restored` (`{slot, pending, banked, held, heard}`) count the lists after
that filter; an adopting retry that restores says so in its 🟢 line instead of a ♻️ one. With the
switch kept off, the ♻️ line, or that 🟢 line, ends " Its Plex playlists stay off: " and the other
binding's `twinClause` (`keptListsOff`). The `items` that follow keep `welcomed`, so no second
welcome, settle the bank and act once on the items after the restored `itemsSeen`.

While the slot was unlinked the history poll may have read its player's account for another binding,
and the poll marks every row it reads seen, so the restored binding reads that stretch for itself
alone. A numeric `creditedToS` whose restored `backfillSeed` is this seed sets the binding's
`gapFromS` to the second after `creditedToS`, and with the record's `seenKeys` also `gapWindowS`, a
week (`WINDOW_S`) before `creditedToS`, at least 1, and `gapSkip` to those keys; a record without
them (one an earlier version kept, a slot outside `CREDITED`, a window past the cap) sets `gapFromS`
alone. `gapFromS` keeps the meaning wave 2 gave it, so code from before 7.6, which reads it with no
skip, does wave 2's read after a rollback instead of reading the week again. A null one (no history
had reached the record) clears `backfillSeed`, so the seed's whole history is read as for a new
link; a record whose whole-seed read never finished keeps that read, which covers the stretch too.
`maybeBackfill`, after the goal check of every `Connected`, at a start or an Archipelago setting
change and at a consent grant, makes one `watcher.backfill` for the binding alone while its account
is consented: from the seed's `generated_at` while `backfillSeed` is not the seed, else from
`max(generated_at, gapWindowS ?? gapFromS)` while `gapFromS` is set, leaving out each row whose
`historyKey` `gapSkip` holds (`backfill`'s `skip`), delivered through `handleEvent(event, key)` and
held in `backfilling`. Only a read that ended sets `backfillSeed` or clears `gapFromS` with
`gapWindowS` and `gapSkip`, in a queued task that also releases `backfilling`, so a read that
failed, or was still out when the process stopped, runs again at the next of those. A row whose
handler throws (a Plex metadata read that fails) holds back none of the rows after it, and the read
counts as failed. With no history mark left for the account the read is dropped, and the three
fields with it, since the poll then reads from the floor. Without consent nothing is read. Credited
history is never read twice: under `locked_watches: ignore` that would credit plays that earned
nothing when they were made. The rows `gapSkip` leaves out are the ones read by the unlink, credited
then or, under `ignore`, earning nothing then, so a row seen while its title was locked stays
uncredited. A play that both the gap read and the next poll deliver credits once. A row that reaches
the history late, dated before `creditedToS` (a Plexamp play made offline), and that the poll read
meanwhile for another binding, is not in `gapSkip` and counts for this one now; for a record without
`seenKeys` it is never credited to this one, since that read starts after it. `startOver` clears the
three.

A trap the runner is playing when the unlink runs is still on `armed` (`takeArmed` leaves it there
until the answer), so the record keeps it. An applied answer that finds the trap off the binding,
the binding gone or a relink before its first `Connected` holding an empty `armed`, has
`dropKeptTrap` take the same trap (`sameTrap`) off the record of that seed, slot and player and put
the record back with its own `archivedAt`; a false put or a throw only warns. A busy answer leaves
it in the record, to hit after the relink.

`link()` returns `notes` for a new link: with the watch's seed known (the `seedName` of its
`listWatches()` row), the record of that seed comes back when it connects; with the seed not known
yet, the newest record of that slot and user does, if the room is still on its seed; a record of
another seed gives none. `test/apMediaRelink.test.js` covers the preview, the unlink, the restore,
its history read and the notes.

**The goal** goes out once the titles `goalIds(b, rt, index)` counts reach `goal_count`: every
finished title (its main locations checked or pending), or under the `played` switch only the ids
`own` holds, and then none at all (null) while the inventory is unknown, since the next items can
take ids back out of `own`. `goalPlayed(b, index, released)` decides which: `played` on, `own`
known, no polite exit running and the slot not released, so while a leave runs, and once the monitor
reads the slot released, the goal counts every finished title, collected ones included. `maybeGoal`,
`statusRow.goalDone` and a polite exit's done check all count through `goalIds`, so the three never
count apart. A released slot has every location checked and may get no check or item after it, and
the release's `RoomUpdate` can reach `onChecked` before the monitor hears the release, so the
minute's tick runs `releasedGoals()` after the leaves' step, which sends the goal of each crediting
slot with a ready client, a known inventory and no goal sent that `releasedOf` reads released. Once
sent, the goal goes again at every `Connected` before any count, so `goalPlayed` decides only the
first send: the server keeps a goal, so a repeat is harmless, and a goal lost to a dropped socket
goes out again whatever the `played` rule counts then. It is never announced, since the relay posts
the room's own `Goal` line. `statusRow` gives `goalOwn` (`goalPlayed`), `goalDone` (null while
`goalIds` counts nothing) and `goalReached` (`!!index && (goalSent || goalDone >= goalCount)`),
which `/apmedia status` reads as `goal of <n> reached`, `goal: finish <n> without collected titles`
under `goalOwn`, `goal: finish <n> (<goalDone> so far)` while more titles count for the goal than
are listed done, else `goal: finish <n>`.

**Accounts** (`data/apmedia_accounts.json`): `{[discordUserId]: {accountId, name, linkedAt,
linkedBy, consent, consentAt}}`. The owner (`config.ownerId`) with no record reads as Plex account
1, the server owner, with consent. Anyone else's link starts `pending`, and the watcher reads no
history for it until it is `granted`: the owner's token reads every account on the server, and the
link alone is the owner's choice. The owner linking themselves is granted at once, and so is a
re-link to the same account already granted. `grantConsent(userId, {linkedAt})` refuses a link made
since the button was drawn. A binding that joins an account the history poll has already read gets
one backfill read from its own `generated_at`, credited to that binding alone, since the poll's
seen-set and its 7-day window would otherwise hide the earlier rows. A binding restored from an
unlink reads instead from a week before the second its slot had been credited through, leaving out
the rows read by the unlink, or for a record without those rows from the second after it, when its
record holds that second ("Kept progress").

**One account, one person, unless shared.** Consent is asked of the person linked, never of the
person whose history the account holds, so `linkAccount` refuses an account another Discord user's
record holds, and account 1 while the owner reads as it unlinked, with a message naming them and
their ids in `heldBy`; the owner linking themselves gets the same answer. `shared: true` links it
anyway, for people who watch on one account together, and the result's `sharedWith` lets the
consent request say so. `unlinkAccount(userId)` is open to the user themselves through
`/apmedia account plex:none`, and the consent DM's Decline calls
`unlinkAccount(userId, {linkedAt, onlyPending: true})`. Inside the queue, a stored link whose
`linkedAt` differs (a re-link since the button was drawn) is kept and the answer is `ok: false`, as
`grantConsent` guards the same race, and so is a link granted by then (an Accept pressed just
before), answered "You accepted this already: `/apmedia account plex:none` takes it back." with
the account. When an account's last link goes (by unlink, or a re-link to another
account; the owner's implicit account 1 counts as a link), `forgetAccount` removes its history mark
and `apMediaWatch.forget(accountId)` drops its session samples; a history pass reading the account
at that moment sees its epoch change and writes no mark back. A later link reads from the seed's
start again, which the dedupe makes free.

### Announcements

| Line | When |
| ---- | ---- |
| ✅ `ZackPlex` watched **The Matrix (1999)**, 9 checks sent | a title becomes done (`listened to` for music, `finished` for a book) |
| 🔒 `ZackPlex` watched **Alien (1979)**, 9 checks waiting for its unlock | a completion is banked |
| 🔓 `ZackPlex` **Alien (1979)** unlocked, 9 checks sent | banked checks go out; for an audiobook of a seed with Book Progress, "open to stage 3 of 10" (or "open to the end") in place of "unlocked" ("Audiobook series order and stages") |
| ⏱️ `ZackPlex` **The Matrix (1999)**: 1 check sent | `all` only: sent credit that finishes nothing |
| 🔒 `ZackPlex` **Alien (1979)**: 1 check waiting for its unlock | `all` only: banked credit that finishes nothing |
| ⏳ `ZackPlex` watched **The Matrix (1999)**, 9 checks held until HH:MM | a completion a trap holds back (Buffering, or the title's Rights Expired), a banked one included once the slot's items come, with when the last of them goes out, written as a Discord `<t:…:t>` stamp; `all` adds "⏳ `ZackPlex` **…**: 1 check held until HH:MM" for held credit that finishes nothing |
| 🎬 `ZackPlex` is in the game with 5 of 35 titles open: The Matrix (1999) (2h16m), … Goal: finish 28. | the welcome, once per binding, at its first `items` (open titles need the inventory), with its Plex account (`Plex account: linked.` for a friend, whose account name stays out of the channel; the owner's as account 1), the `!ap hintpings … dm` command, after the `!ap claim` one unless `listClaims` shows the slot's player holding its claim already (as after a link that took a free claim), and for a world 0.3.0 seed its pool from slot_data: "In its pool: 2 Wild Tickets, 2 Fast Forwards, 1 Remote Control, 69 snacks and no traps. The Snack Bar trades 10 snacks for a Fast Forward or a Remote Control, 3 times (`/apmedia snackbar`)." |
| ♻️ `ZackPlex` picked up its progress from before its unlink: 3 checks waiting, what was heard of 2 titles, 1 Wild Ticket used. | a new link's first `Connected` takes what an unlink kept ("Kept progress"); a count of 0 is left out, and with none the line stops at "its unlink."; " Its Plex playlists stay off: `ZackPlex` on watch #1 has Plex playlists on already, under the same names." ends it when the restore kept the `playlists` switch off ("Kept progress"); an adopting retry says it in its 🟢 line instead, that sentence included. Silenced as a credit line is |
| 🔴 `ZackPlex`: the room refused its Plex Media client (`InvalidPassword`). *fix* | a refusal; posted in every mode |
| 🟡 `ZackPlex`: the room is on another seed now, … | a new seed; posted in every mode |
| ⚠️ `ZackPlex`: watch #0 is gone, … | the watch was removed; posted in every mode |
| 🚪 `ZackPlex` is leaving the seed: the bot sends its open titles' checks, one title every 15 minutes, hinted ones first, until nothing on its list is left to check. | a polite exit starts; posted in every mode, as are its others: "… has sent every open title; the rest go out as items open them." once, "… stopped leaving after 3 titles (24 checks)." at Stop leaving or an unlink (with " Its polite exit ended with the old seed." added at the first `Connected` onto another seed after a rollback), and "… has left the seed: every title on its list is checked (the bot sent 6 titles)." ("A polite exit") |
| ⚠️ `ZackPlex`: the Plex playlists could not be updated 3 times in a row (HTTP_503). `/apmedia switch playlists off` deletes them. | the third failed sync of the Plex playlists in a row; posted in every mode ("Plex playlists") |
| 💀 `ZackPlex` walked out of **The Matrix (1999)** and sent a DeathLink. | a walk-out's death went out ("DeathLink and TrapLink"); a song lost in voice reads "💀 `ZackPlex` lost **Hey Jude** to a skip in voice and sent a DeathLink.", "… to a stop in voice …" or "… when the bot was disconnected from voice, and sent a DeathLink." |
| 💀 `ZackPlex` got a DeathLink from `Alice` (Alice fell in a pit): the bot left voice, its queue cleared. | a death from the room acted on something, its effects joined with ", " and " and ": "the Plex stream of **…** stopped", "the Plex stream of **…** could not be stopped (`<code>`)" (never for `GONE` or `MOVED`, a stream that had ended or gone on to another title), "the Plex player paused **…**", "the bot left voice, its queue cleared", "the audiobook stopped, its place kept, and the bot left voice"; the other game's cause, escaped and cut to 150 characters, is left out when it sent none |

Each refusal's fix names its own way out: the room's spelling of the slot for `InvalidSlot`,
unlinking and linking the room's Plex Media slot for `InvalidGame`, `/config` or `!ap password` for
`InvalidPassword`, hosting with the default compatibility for `IncompatibleVersion`, because the
client reports version 0.6.1 and an exact-version room wants its own, and unlinking this binding for
`duplicate`. A room's own words in a refusal (its errors, a quoted slot_data value) are cut to 100
characters, and the slot_data one goes in inline code, since a room server can send any text.

Lines are batched per channel for `archipelagoBatchSeconds` into messages of at most 1,900
characters, sent with `allowedMentions: { parse: [] }`, titles through `escapeText` and slot names in
inline code. `escapeText` is `escapeMarkdown` with every `[` escaped as well: a list title can come
from a hand-edited YAML, discord.js leaves a masked link `[text](url)` working, and its `maskedLink`
option escapes only the first of several in one string. Every line of a batch is posted; only lines
held while no Discord client can post them are capped, at 200 per channel, with a warning that
counts the dropped ones. The channel is `apMediaChannelId`, else the watch's channel, else the
binding's `watchChannelId`. `apMediaAnnounce` `off` and a binding's own `announce: false` silence
the credit lines, the welcome and the ♻️ line, never a notice (a refusal, a lost watch, a new
seed, the 🟢 line of a slot connected again, a polite exit's 🚪 lines, the Plex playlists' ⚠️
line). The item and trap lines ("Items and traps"
below) and the 💀 lines go through the same `announce()`: those two silence them, and `completions`
and `all` both post them. Credit made while the inventory was unknown is announced at the next
`items`, against what the room reported, so a title done before is not announced again. Those notes
live in module memory, which `!restart` keeps; after a stop and start of the bot in between, the
credit is announced with a 🔓 line instead, or with the ⏳ held line when its title's rights are out.

### Items and traps (world 0.3.0)

The world deals the pool; everything an item does happens in the bot: the "traps and useful
items" section of `apMediaGame.js` (`trapsOn` to `watchListens`, with `fastForward` and
`snackBar`) and the trap runner, `apMediaTraps.js`. **No effect consumes, hides or re-locks a
received item, or drops earned credit**: a trap only holds credit back, persisted, until it lets
it go.

**The pool** (`plan.py` `_pool`, and its twin `apMediaPlan.js` `poolOf`). Nothing in it is random,
so the `!ap next` worker and the bot deal the same pool. The room for useful items is the main
locations (watches, tracks and finishes) less the unlock copies in the pool and less the slot's
own main locations that `exclude_locations` names. Wild Tickets take it first, then Fast Forwards,
then Remote Controls, each clamped to what is left, so unlocks and useful items never outnumber
the main locations, and every checkpoint (`EXCLUDED` under `filler_only`) and every excluded main
location keeps a filler item or a trap, the only items AP puts on an `EXCLUDED` location. The rest
is filler, `F` places: `T = F * trap_percentage // 100` of them are traps, split over the seven
`<key>_weight` options by largest remainder (`split_by_weight`: a tie goes to the trap listed
first in `TRAPS`, and a weight of 0 never gains one), and the other `F - T` are snacks dealt
round-robin in `SNACKS` order, or all Popcorn with `snack_variety` off. A trap due while every
weight is 0 is a `PlanError`, which generation turns into an `OptionError` naming the player.
`create_items` adds the counts in that order and raises when the pool and the placed locations
differ in number. The exclusions are known only at generation, once the registry names the
locations: `make_room_for_exclusions` calls `exclude_main`, and the useful items that no longer
fit go Remote Controls first, then Fast Forwards, then Wild Tickets. `plan_cases.json`, the JS
twin and the `/apmedia yaml` reply's "Items: …" line count the pool without them; slot_data's
`pool` carries what generation dealt, and the welcome reads that.

**Counting** (`apMediaCredit.js`). `itemIds` reads the ids from slot_data's `items`, Popcorn and
Wild Ticket falling back to the contracts' ids, and `unitCounts` counts Wild Tickets, snacks
(Popcorn among them), Fast Forwards, Remote Controls and each trap apart from the units; an id the
seed does not name falls through to the units. Fast Forwards and Remote Controls available are
received plus bought less used (`usefulOf`), and snacks held are received less `snackSpent`.

**The item cursor** (`takeItems`, after every `items`). `itemsSeen` counts how much of the room's
item list the binding has acted on, since every reconnect sends the whole list again. The first
inventory a binding sees, and a list shorter than the cursor, only set it, silently: a late link,
or a binding from before the cursor, fires no backlog. Each Remote Control, Fast Forward and trap
past the cursor acts once, in the room's order.

**At most two traps a batch** (`BURST`). MultiServer sends one `ReceivedItems` per
`register_location_checks` call, so a release is one batch and a collect one per world it collects
from. A trap that can do nothing fizzles first, before the cap and before a Remote Control on hand:
every trap while `apMediaTraps` is off, a voice or book trap while `apMediaVoiceTraps` is off or
while 20 traps already wait on the slot, and a Rights Expired with no open title. It takes no
burst place, never uses up a kept Remote Control, and is recorded as `fizzled`. A Rights Expired
with nothing to take says so on a line of its own; the others fizzled for one switch, or for the
20, share one:
"🎬 `ZackPlex`: Rewind from `Watcher` and Intermission from `Watcher` fizzled: voice traps are off on this server."
or "🎬 `ZackPlex`: Rewind from `Watcher` fizzled: 20 traps already wait to hit." Of the live traps
left, the first two of a batch act, a Remote Control's block counting as one; the rest are
announced together as dodged, with the burst cap's own line ("…: at most 2 traps hit at once."),
and recorded as `dodged`.

**Remote Control** (`remoteOn`, `finishRemotes`, `endEffect`). One that arrives, or one bought while
`apMediaTraps` is on, goes to the first of: Buffering, running or waiting for its first check; the
Rights Expired that ends last; the effect in force for the slot's player (a pause or a commercial
clip that no other Remote Control is ending, or a book's Slow Motion speed); the oldest armed trap
not in flight (`blockable`). A hold it ends is released at once with its checks. With none of those
it is kept, and blocks the next live trap to arrive; a trap that fizzles never uses it up. An effect
is ended outside the queue through the runner's `end(userId)`, marked `remoteEnding` until that
Remote Control's step, so a second Remote Control meanwhile goes past it, and a trap that hits
meanwhile with no effect of its own leaves it to that step; when the runner finds nothing of it in
force (its end notice still on the way, or a pause someone made under it), the Remote Control blocks
the oldest armed trap not in flight instead, or goes back on hand (`rcUsed` less one), with a line
either way.

**Buffering and Rights Expired** (`trapHits`, `creditIds`, `holdsFor`, `settleBank`,
`releaseHolds`, `holdsDue`, `armHolds`). Buffering adds 15 minutes to `holdMs`, at most 60, and
the slot's next credit that would go out turns that into `holdUntil`, so it always holds
something; one arriving while a window runs moves `holdUntil` 15 minutes on, at most 60 from now.
Rights Expired puts one title in `expired`, ending 45 minutes on (a second on the same title
starts the 45 again): the title the slot's player has playing now (`playingNow`: a Plex session
of their consented account seen within two session polls plus 5 s, a book session of theirs, or
the list track at the head of the bot's queue while they listen in voice), else the first ready
title in list order not under a hold already. Only a ready title, or an open one another player's
collect checked that still has checkpoints to earn, has credit to hold (`expiryPick`); one the
collect checked whole has none, `played` on or off, and with no title to take the trap fizzles
with its line.
While a hold runs, the checks of open titles that would go out join `held` instead of `pending`
(`holdsFor`, which `creditIds` and `settleBank` share): a title whose rights are out holds every
check of its own, and Buffering holds new credit only. Credit banked only because the slot's
items were not known yet (every boot before the first items, a room out of reach, a refused slot)
is new credit when they come: `settleBank` tells it apart by the notes `creditIds` keeps in
`rt.notes`, holds it under either trap, starts a Buffering that was waiting for its next credit on
it, and `resolveNotes` announces it as held:
"⏳ `ZackPlex` watched **The Matrix (1999)**, 9 checks held until HH:MM". Checks that waited in the
bank for a real unlock or a Wild Ticket go straight out, with
"🔓 `ZackPlex` **Alien (1979)** unlocked, 9 checks sent", or, when their title's rights are out,
are held, and `settleBank` posts the same ⏳ line for them. `rt.notes` lives in memory, so after a
restart credit banked before it is held only by its title's Rights Expired, with that ⏳ line when
the slot's items come, and a running Buffering lets it out with the 🔓 line. Dropped credit is
unaffected, and the strict heard ranges keep growing. Held ids count as earned for dedupe
(`earnedIds`) and as a strict floor (`floorIds`, where `own` holds them from the credit that held
them), leave `held` when the room checks them (`onConnected`,
`onChecked`), and die only with an unlink that drops the slot's progress, as `pending` does. A
hold ends by its timer
(`armHolds`, one per binding, for the next end still to come); when overdue, at every
`Connected`, minute check and start; at once by a Remote Control; and all at once when
`apMediaTraps` goes off (`holdsDue({all: true})`). A stale slot, or one without its index, keeps
an overdue hold until one of those can end it.

**The voice and book traps wait for a listen** (`armed`, `tryArmed`, `takeArmed`, `afterApply`).
Commercial Break, Shuffle Mode, Rewind, Intermission and Slow Motion act only while the slot's
person hears the bot: their own audiobook session playing, or in the bot's voice channel, not
deafened, while it plays music unpaused (`runner.listening`; a trap's own pause counts as no
listen). With the slot's `control` switch acting, `takeArmed` asks `plexTarget` first, so Commercial
Break, Intermission, Rewind and Shuffle Mode also hit the slot's own playing Plex session ("Plex
control"), the oldest of them going there when the oldest armed trap has nowhere to hit, and a
`session` credit event of the slot's account tries the armed traps again.
Each arrival joins `armed` (at most 20; one more fizzles on arrival, above) and is tried
at once, outside the queue, one pass per binding at a time. A pass takes the oldest armed trap
while its person is listening and marks it in flight (`flying`, binding key to that trap, in
memory only), with no write: the trap stays in `armed` until the runner answers. A hit or an `off`
takes it off the binding; a `busy` or `absent` answer leaves it there and writes only to mark its
waiting line said, once per trap. A trap whose person is not listening waits with
"…: it hits during their next listen through the bot, within 12 hours."; one the runner calls busy
while its person listens (another trap at work in the server, Hitster, a looping or seeking track
or a clip at the head of the queue, a book control refused, an error) waits with
"…: it hits as soon as the bot can, within 12 hours." A waiting trap is tried again on four
signals: the minute tick (`sweepTraps`), a track starting in voice, a book session change
(`books.onChange`, run through `trapDefer` once the engine's own call has returned), and a voice
or book credit event naming the person (`handleEvent`). `app/bot.js` has no track-start event, so
`will play`, which comes before the player is Playing, stands in, 3 s later (`TRACK_START_MS`); a
track still downloading by then is caught by the next minute tick. The start sweep tries the armed
traps too. One 12 hours old, or with `apMediaVoiceTraps` or `apMediaTraps` off, fizzles with a
line (`fizzleArmed`); the one in flight is left to the runner's answer, which plays it, calls it
off or leaves it for the next pass. A trap in flight that plays after an unlink, or after a new
seed's reset took it off, is still announced, and it comes off the record of an unlink that kept
the progress (`dropKeptTrap`, "Kept progress").

**The runner** (`createTrapRunner`), made on first use with `getBot`, `getBooks`, the PMS reader,
the live config, the logger, `trapTimers`, `now` and `onEnd: effectEnded`. While the module cannot
load, the voice and book traps stay armed until they fizzle. It never reads or writes the store,
and the game changes what the bot plays only through it:
- `listening(userId)`: `{where: 'music' | 'book', guildId, channelId}` or null; a playing book
  session counts first, and paused music or a paused book counts as nobody listening.
- `apply(kind, {userId, slot})`: `{applied: true, line, until?, id?, restore?}`, or
  `{applied: false, reason}` with `off` (either switch off), `absent` (not listening) or `busy`:
  another effect holds the guild (one at a time per guild), a voice claim holds it (Hitster; for
  a book, any claim but the audiobook's), or the music's head loops, waits on a seek or is itself
  a clip, or its player is not Playing. A throw counts as `busy`. `id` comes with a pause or a
  commercial clip, the effects in force until an end notice says otherwise: one module-level
  counter gives them out, so no two runners of the process share one. The game fizzles a trap
  the runner calls `off` as it acts with the line of the switch that is off,
  "🎬 `ZackPlex`: Intermission from `Watcher` fizzled: traps are off on this server." or
  "…: voice traps are off on this server.", and leaves a `busy` or `absent` one armed.
- `end(userId)`: a Remote Control. It lifts the trap's pause, takes a clip that has not played off
  the queue or skips one playing (`Bot.stop()`, the `!skip` path), and puts a Slow Motion speed
  back; true when something was still in force. A pause someone made under the trap's stays, and
  counts as nothing in force.
- `death(userId)`: a received DeathLink death makes the bot leave the voice channel that person
  hears it in ("DeathLink and TrapLink"). `{applied: true, where: 'book' | 'music', line}`, or
  `{applied: false, reason}` with `off` (voice traps off), `absent` or `busy` (Hitster holds the
  voice, or the book refused the stop). The guild lock does not hold it back.
- `restore(record)`: a persisted Slow Motion, armed again after a start, or put back at once when
  overdue.
- `stop()`: lifts the trap pauses still in force, never a pause someone made under one, takes
  queued clips off and drops every timer, quietly. A Slow Motion speed is left for `restore()`.
- `onEnd({id, userId, slot, kind, where, line, how, speed})`, `how` being `done`, `early`,
  `paused`, `gone`, `away` or `overdue`: an effect ended by itself, with the `id` `apply()` gave
  it. A Slow Motion speed put back says `speed: true` and carries no id. Never for `end()` or
  `stop()`, whose caller knows.

| Trap | Music in voice | The listener's own book |
| ---- | -------------- | ----------------------- |
| Commercial Break | the clip after the current track, with `apMediaTrapClips` set and a clip found; otherwise a 30 s pause | a 30 s pause |
| Shuffle Mode | everything after the head shuffled in place, never into the same order; with fewer than 3 entries, a Rewind | back 5 minutes, or to the start inside the first 5 |
| Rewind | the head played again from 0 (`isSeeking` with `seekOffset` 0 and a forced stop, as `!seek` does); a 30 s pause for an entry with no Plex key, such as a YouTube one | back 5 minutes, or to the start inside the first 5 |
| Intermission | a 60 s pause | a 60 s pause |
| Slow Motion | a 30 s pause: voice credit compares the audio sent with the track's length, so a slowed track would never count whole, and it would stretch the strict heard ranges | 0.75x for 10 minutes; a 30 s pause at 0.75x already |

The runner's words for each outcome are `LINE` and `END_LINE` in `apMediaTraps.js`.

**Pauses** hold the guild until they end. A music pause is `player.pause(true)` with
`Bot.isPaused` set, which the now-playing toggle reads; its timer unpauses only the player it
paused, and only while that is still Paused. A resume by anyone ends the trap there (`early`,
"someone resumed the music early"), so a pause made after it is theirs. A stop under it that moves
the queue on (`!skip` or `!stop`, told apart through `Bot.stopGeneration`, or the stream failing)
ends it as `gone` ("the paused track was stopped"). A `!seek`, or a loop replaying the same entry,
ends it as `early`: the effect keeps the head entry it paused, and the Idle finds that entry still
at the head with `isSeeking` or `replay` set. A pause someone makes under the trap's stays: the
effect keeps `Bot.pauseCount` as it was when it paused, and once `commands/pause.js` has moved it,
the timer, `end()` and `stop()` lift nothing (`paused`,
"someone paused the music, so it stays paused"). A book pause goes through the director's
`controlSession` as the session's own listener (`actorOf`), and is told apart from a pause the
listener makes by `pausedAt`; its timer resumes only that pause, leaves the book paused (`away`)
while the listener is out of the session's voice channel, and the engine's change notices end it
early or as stopped. A `/book pause` under it leaves `pausedAt` alone, so the effect keeps the
session's `pauseCount`, which the engine moves on every pause request, the already-paused no-op
included: once it moved, the book stays paused (`paused`,
"someone paused the book, so it stays paused"). Either kind is noticed when the trap's timer
fires, up to 60 s after the pause.

**The clip** (`findClip`, `commercialBreak`). `apMediaTrapClips` is a ratingKey when it is all
digits, and otherwise a playlist title matched trimmed and without case, an audio playlist first.
The first 200 rows are read and a track of 3 minutes or less with a part key is picked at random.
It goes in at queue index 1 as
`{title: 'Commercial Break', artist: 'Plex Media', key, secret: true}`: at index 0 it would
replace the playing player, and `runPlayback` would restart the interrupted track from 0. While
Plex answers, the guild is held (`pending`); then the switches, the listener and the head are
checked again, and the clip goes after whatever plays by then. A Commercial Break whose playlist
is still being read when a trap switch goes off is answered `off`: it fizzles with that switch's
line, and no clip is queued. `secret` keeps the clip out of voice credit and out of Rights
Expired's pick, and the now-playing card shows only Title "Commercial Break" and Artist "Plex
Media". The effect looks every 15 s and ends `done` once the entry has left the queue, played or
removed. A setting that names no playlist, or a playlist with no short audio track, is warned once
and gives the 30 s pause; a failed Plex read is warned each time and gives it too.

**Slow Motion on a book** returns
`restore: {kind: 'speed', userId, slot, workId, previous, until}`. The game keeps it as the
binding's `speedRestore` (`{kind, workId, previous, until}`, the user and slot being the
binding's) and times it itself (`armSpeed`, `putSpeedBack`); the runner keeps a timer of its own,
keyed by user and work. A speed goes back only while it is still 0.75, so a speed the listener
chose stays; with no live session of that work it is put back in the bookmark instead, unless the
bookmark's speed changed, through `bookmarks.setSpeed`, which changes the speed alone: the place,
the hint and `updatedAt` stay, and a bare `/book play` still resumes the book heard last. A session
still joining is tried every 5 s, six times. The binding keeps one speed record, so a Slow Motion
on a second book within the first book's 10 minutes puts the first book's speed back at once, with
no line (`afterApply`, through `speedBackNow`). At a start the sweep puts an overdue speed back at
once, or hands a running one to `restore()` and arms the game's timer again. An unlink, and a
retried stale slot taking another seed on (`startOver`), put the speed back first (`speedBackNow`),
and either trap switch going off puts it back
early with a line naming that switch, for `apMediaTraps`
"🐢 `ZackPlex`: Slow Motion ended: traps are off on this server." and for `apMediaVoiceTraps`
"🐢 `ZackPlex`: Slow Motion ended: voice traps are off on this server." `apMediaEnabled` off puts
every pending speed back at once, with no line, before `halt()` (`speedsBackForOff`): the runner
does the work inside `restore()`, and the binding's `speedRestore` clears when the runner's
`speed: true` notice comes back (`offSpeedBack`, matched by user and slot). A restore the runner
has to put off, the book's new session still starting, sends no notice before `halt()` stops the
runner, so its record stays for the next start, whose sweep puts the speed back as at any start,
with "🐢 `ZackPlex`: Slow Motion is over." A `!restart` hands the record to `restore()` again, as
before. **Accepted gap:** a book started during the 10 minutes starts at 0.75x, since a new book
takes `bookmarks.lastSpeed`, the newest bookmark's speed, and the restore puts back only the work
the trap slowed.

**What the game keeps of an effect** (`startEffect`, `effectEnded`). A hit is announced with the
runner's words, escaped. A timed effect is `rt.effect = {kind, until, id}` until the runner's
`onEnd` says it ended; a Commercial Break on music with no `until` is a clip,
`{kind, until: null, clip: true, id}`, in force until it has played; Rewind and Shuffle Mode are
over when they hit; a book's Slow Motion is kept as the binding's `speedRestore` alone.
`effectEnded` ends the effect it holds for that user, slot and kind, and only on the same id when
both the effect and the notice carry one; a `speed: true` notice goes to `offSpeedBack` and never
ends an effect, a Slow Motion pause included. It posts its line ("Intermission is over, the music
plays again.") only for an effect it still holds, so one a Remote Control ended gets no second line,
except a Plex pause whose resume the player had not confirmed, kept as `rt.resumeRetry = {kind, id}`
and matched by the same rule (`sameEffect`), whose retried end posts its line once ("Plex control");
and a clip's line carries no runner words ("Commercial Break is over."). A speed's end is
`putSpeedBack`'s own "Slow Motion is over." `rt.effect` lives in the runtime alone: a stop or
`!restart` drops it, and the runner's `stop()` lifts the pause.

**Fast Forward** (`fastForward`) needs the slot's inventory known and one available. Without
`timesanity_strict` it earns the title's first unearned checkpoint in time order, at any distance,
a movie's and an audiobook's included. Under `timesanity_strict` it adds the 10 minutes after
`heardThrough` (from the furthest checkpoint the slot earned itself, `floorIds`) as a heard span
with source `fastforward` (`strictIds`), writes the heard ranges in the same patch, and credits
what that reaches; one that
reaches no checkpoint yet is spent. It never earns a main location. A locked title banks under
`bank` and is refused under `ignore`. A refusal spends nothing. A title with no checkpoint left is
refused with "**The Matrix (1999)** has no checkpoint left to skip to.", and a seed from before
0.3.0 with "`ZackPlex`'s seed has no Fast Forwards: it was made with a Plex Media world before 0.3.0."
Its ids go through `creditIds`, so a hold holds them. The reply names the slot:
"⏩ `ZackPlex` spent a Fast Forward on **The Matrix (1999)**: 1 check sent. 1 Fast Forward left."

**The Snack Bar** (`snackBar`). A seed without `snack_bar` has none. A trade needs one left
(`snack_bar_trades` less `trades`) and the price in snacks held; it adds the price to
`snackSpent`, one to `trades` and one to `bought.fastForward` or `bought.remoteControl`, and the
reply names the slot:
"🍿 `ZackPlex` bought a Remote Control for 10 snacks: 5 snacks and 2 trades left." A Remote
Control bought while `apMediaTraps` is on goes to a trap on the slot at once, as one received
would, and the reply adds "It went straight to the trap on this slot.", or for an effect in force
"It went straight to the trap playing now."

**Switches** (`trapsOn`, `voiceTrapsOn`). A change of either runs the trap sweep at once. With
`apMediaTraps` off every trap that arrives fizzles with a line, and the sweep ends every hold with
its checks sent, fizzles the armed traps and puts a Slow Motion speed back early.
`apMediaVoiceTraps` off does the same to the five voice and book traps alone: they fizzle on
arrival and while armed, a speed goes back, and the holds stay. Each of those lines names the
switch that went off ("traps are off on this server." or "voice traps are off on this server.").
The armed trap in flight waits for the runner's answer, and the runner's `apply` answers `off`
while either is off. `apMediaTrapClips` is read at each Commercial Break. The minute tick
(`armTick`) runs the same sweep with the switches as they are.

**Status and list** (`statusRow`, `holdsOf`; `status.js` `itemLines`, `list.js` `rowLine`). A
status row adds `fastForwards` and `remoteControls` (received, bought, used, available), `snacks`
(received, spent, held), `snackBar` (price, trades, trades left), `holds` (Buffering's end and the
checks it holds, its length while it waits for a credit, and each title's Rights Expired with its
own), `armed` (each with when it would fizzle), `armedListening` (whether the slot's player listens
through the bot now, or one of its armed traps has a Plex play to hit, by `takeArmed`'s own check),
`armedListeningByTrap` (the same check for each armed trap, in armed order),
`effect` (the trap in force and its end,
`until` null for a clip) and `slowMotion`; `itemLines` prints only what applies, and no Snacks line
for a seed made with `snack_bar_trades` 0 (one whose trades are used up keeps it). Each armed trap
reads under "Waiting to hit as soon as the bot can: Rewind from `Watcher`" when its
`armedListeningByTrap` entry is true, and under "Waiting for a listen through the bot: Rewind from
`Watcher`" otherwise, a line for each kind, a trap's own pause counting as no listen. A row without
`armedListeningByTrap` reads all its traps by `armedListening`. `list` marks a row whose rights are
out (`expiredUntil`) and puts the Buffering line under the counts of every page, an empty view's
included.

**Persistence.** Each field is in `apMediaStore.js` `BINDING_FIELDS` and shaped by
`shapeBinding`; none is named like a token, secret or password, which the store drops.

| Field | Holds |
| ----- | ----- |
| `itemsSeen` | the item cursor; null until the first inventory |
| `held` | location ids a hold keeps back |
| `holdUntil` | when the running Buffering window ends (ms), or null |
| `holdMs` | Buffering's length waiting for the slot's next credit, at most 60 minutes |
| `expired` | entry key to when its Rights Expired ends (ms) |
| `armed` | `[{kind, at, from, told}]`: traps waiting for a listen, oldest first, at most 20; the one in flight stays here until the runner answers; one that came in through TrapLink adds `linked: true` and `link`, the other game's name for it (at most 60 characters), so it is never sent back out after a restart |
| `speedRestore` | `{kind: 'speed', workId, previous, until}`: a book speed to put back, or null |
| `ffUsed`, `rcUsed` | Fast Forwards and Remote Controls used |
| `snackSpent`, `trades` | snacks spent and trades made at the Snack Bar |
| `bought` | `{fastForward, remoteControl}` bought there |

A retried stale slot clears every one of them with the seed when its next `Connected` is to another
seed (back on its own seed, it keeps them), and an unlink drops `held` with
`pending` and `banked` (its reply counts all three) after putting a speed back. The rest go with
the unlinked binding, so a new link of the same slot on the same seed starts them over (see the
known gaps under "Testing it"), unless the unlink kept the progress: then all of them but
`speedRestore` wait in the kept record for that link ("Kept progress").

| Line | When |
| ---- | ---- |
| ⏩ `ZackPlex` got a Fast Forward from `Watcher`: `/apmedia ff` earns a title's next checkpoint. | a Fast Forward arrives; under `timesanity_strict` it ends "`/apmedia ff` counts 10 minutes of a title as heard."; `Archipelago` is the sender of a start item or a server `/send` (player 0) |
| 📺 `ZackPlex` got a Remote Control from `Watcher`: it blocks the next trap. | a Remote Control arrives with nothing to end or block: no trap on, or only an effect another Remote Control is ending (its play still read back, or earlier in the same batch), with no trap waiting for a listen |
| 📺 `ZackPlex`: Remote Control blocked Rewind from `Watcher`. | one on hand meets a live trap, or one arrives with a trap waiting for a listen (the oldest not in flight) |
| 📺 `ZackPlex`: Remote Control ended Buffering, 9 checks sent. | it ends a hold ("… ended Rights Expired on **Halloween (2018)**, 7 checks sent."), or an effect ("… ended Intermission.", "… ended Slow Motion."), a Plex pause whose play the player did not confirm included (the pause's own end tries the play again and posts the trap's end line, "🎬 `ZackPlex`: Intermission is over, the Plex player plays again.") |
| 📺 `ZackPlex` got a Remote Control from `Watcher`: Commercial Break was over already, so it blocks the next trap. | the effect ended as it came, or someone paused under its pause, and no armed trap is left to block; a bought one reads "📺 `ZackPlex`: Commercial Break was over already, so the Remote Control blocks the next trap." |
| ⏳ `ZackPlex` got Buffering from `Watcher`: the checks of its next credit wait 15 minutes. | Buffering with no window running (30, 45, 60 for each more) |
| ⏳ `ZackPlex` got Buffering from `Watcher`: its checks wait until HH:MM. | Buffering during a window |
| ⛔ `ZackPlex` got Rights Expired from `Watcher`: the checks of **Halloween (2018)** wait until HH:MM. | Rights Expired; with no ready title it fizzles before the burst cap: "⛔ `ZackPlex` got Rights Expired from `Watcher`, but none of its titles is open to lose." |
| ⏳ `ZackPlex`: Buffering is over, 10 checks sent. | the window ends |
| ⛔ `ZackPlex`: the rights to **Halloween (2018)** are back, 7 checks sent. | a Rights Expired ends |
| ⏳ `ZackPlex`: traps are off on this server, so its holds ended, 9 checks sent. | `apMediaTraps` turned off |
| 🎬 `ZackPlex` got Rewind from `Watcher`: it hits during their next listen through the bot, within 12 hours. | a voice or book trap waits while its player is not listening through the bot (a trap's own pause counts as no listen) |
| 🎬 `ZackPlex` got Rewind from `Watcher`: it hits as soon as the bot can, within 12 hours. | the runner called it busy while its player listens: another trap at work in the server, Hitster, a looping or seeking track or a clip at the head of the queue, a book control refused, or an error |
| 🎬 `ZackPlex` got Rewind from `Watcher`: back 5 minutes | it hits, with the runner's words |
| 🎬 `ZackPlex`: Intermission is over, the music plays again. | a pause ends by itself, with the runner's words for how: "…, someone resumed the music early." (a resume, a `!seek` or a loop), "…, someone paused the music, so it stays paused.", "…, the paused track was stopped.", and on a book "…, someone paused the book, so it stays paused." among the rest; a clip's reads "🎬 `ZackPlex`: Commercial Break is over." |
| 🐢 `ZackPlex`: Slow Motion is over. | a book's speed went back at its time, or at the next start when `apMediaEnabled` off had put it off past that time; a switch off reads "🐢 `ZackPlex`: Slow Motion ended: traps are off on this server." for `apMediaTraps` and "🐢 `ZackPlex`: Slow Motion ended: voice traps are off on this server." for `apMediaVoiceTraps`; `apMediaEnabled` off posts none |
| 🎬 `ZackPlex`: Rewind from `Watcher` fizzled: no listen through the bot in 12 hours. | an armed trap's 12 hours ran out; a switch off, on arrival, while armed or as the runner acts, reads "…fizzled: traps are off on this server." or "…fizzled: voice traps are off on this server.", several in one line ("Rewind from `Watcher` and Intermission from `Watcher` fizzled: …") |
| 🎬 `ZackPlex`: Rewind from `Watcher` fizzled: 20 traps already wait to hit. | a voice or book trap arrives while 20 wait on the slot: no burst place, no Remote Control, several in one line |
| 🎬 `ZackPlex` got Rewind from `Watcher`: it hits during their next listen through the bot or their next Plex play, within 12 hours. | the waiting line of Commercial Break, Intermission, Rewind or Shuffle Mode on a slot whose `control` switch acts ("Plex control"); its fizzle reads "…fizzled: no listen through the bot or Plex play in 12 hours." |
| ⛔ `ZackPlex`: the Plex stream of **Halloween (2018)** stopped: its rights expired. | with `stops` on, once Plex has answered Rights Expired's stop of the slot's own stream of that title; "… could not be stopped (HTTP_401)." when nothing stopped it, and no line for a stream that had ended or gone on to another title (`GONE`, `MOVED`) ("Plex control") |
| 🎬 `ZackPlex` got Intermission from `Alice` through TrapLink (Stun Trap): it hits during their next listen through the bot, within 12 hours. | a playback trap that came in through TrapLink waits; its hit line has the same clause, and a Remote Control's block reads "📺 `ZackPlex`: Remote Control blocked Intermission from `Alice` (TrapLink)." ("DeathLink and TrapLink") |
| ⏳ `ZackPlex` got Buffering from `Alice` through TrapLink (Freeze Trap): the checks of its next credit wait 15 minutes. | a freeze trap came in through TrapLink and took hold; during a window "…: its checks wait until HH:MM." |
| 🍀 `ZackPlex` dodged Rewind from `Watcher`, Intermission from `Watcher` and Shuffle Mode from `Watcher`: at most 2 traps hit at once. | the burst cap's line alone: live traps past the first two of a batch, naming five and then "and N more" |
| ⏩ `ZackPlex` spent a Fast Forward on **The Matrix (1999)**: 1 check sent. 1 Fast Forward left. | the reply to `/apmedia ff`; under `timesanity_strict` the span comes first ("…: From 45m to 55m counts as heard. 1 check sent. …") |
| 🍿 `ZackPlex` bought a Fast Forward for 10 snacks: 5 snacks and 2 trades left. `/apmedia ff <title>` spends it. | the reply to a Snack Bar trade; "🍿 `ZackPlex` bought a Remote Control for 10 snacks: …" for the other item |

### Locked playlist songs in voice

Before the bot plays a song in voice, it asks the game whether the song is locked for the people
listening, and takes it off the queue if so. The rule is the owner's: a song in a playlist part
still locked on a listener's list is skipped, unless someone listening has it open on any entry of
their own list. It covers the 15-song parts of 0.2.0 and 0.3.0 seeds too, since `lockedFor` never
reads `songs_per_unlock`. Plexamp and the other Plex apps cannot be held back: a locked song heard
there banks as before.

**The hook.** `Bot.autoskip` is null unless the game runs. `attachPlayers` sets it to `lockedFor`,
and `detachPlayers` (a stop, a `!restart`, `apMediaEnabled` going off) clears it only while it is
still the game's own, so another game attached to the same bot since keeps its check.
`bot.autoskip(entry, listenerIds, stretch)` gives `{slots, playlists}`, the slots the song is
locked on and their playlists' names, or null to play it. The bot reads the listeners itself
(`voiceListeners` on the channel `pickVoiceChannel` chose: the people in it who are not deafened,
bots left out), so the game never handles a guild.

**The rule** (`lockedFor`, `apMediaGame.js`). Null while `apMediaEnabled` is off or
`apMediaAutoskip` is false, and for any entry `apMediaAutoskip.skippable` turns down: a `secret`
clip (Hitster's, a Commercial Break's), an entry with no Plex `key` (YouTube), one with
`isSeeking` (a `!seek`, a Rewind), and one with `replay` once it is `played` (a `!loop` of a song
that has played; one set on a song still waiting at the head of an idle queue gets no pass). The
bot calls `skippable` so it never asks, and the game calls it again so it refuses on its own. For
each counting binding of a listener (`active` or `refused`, and not a duplicate, `isDuplicate`),
the song's hits come from `credit.hitsFor(index, voice.identify(entry))`, the way voice credit
finds a track: rating key, then part id, then `artist|title`. A binding with no hit changes
nothing. One with a hit but no inventory (its client not ready, or no counts yet: items not known,
reconnecting, refused) plays the song for everyone, since its credit may still count once the
items come, and so does one with any hit open (`credit.isUnlocked`, a Wild Ticket's redeemed key
included), an album's or a part's. Otherwise its locked `mix` hits lock the song: its slot and
each part's playlist name (`groupOf(hit.entry, index).name`) join the answer, and locked album
hits alone lock nothing. A stale or orphaned binding earns nothing and is never read, and a
duplicate never connects while the link that counts holds the seed. `lockedFor` is synchronous and
never throws: an error warns once per game and plays the song.

**Where the bot asks** (`Bot.skipLocked`, `app/bot.js`). In `runPlayback`, after the book gate,
the channel pick and `will play`, and before the run takes its `playRun`, its `stopGeneration` and
its head track, which `superseded()` reads, and before `openConnection`. A skipped song costs no
voice join and no Plex download, and a queue locked from its first song never joins. Nothing is
asked with no hook or nobody listening. One loop takes a whole stretch: a run per skipped song
nested on the stack, and 1,700 skips in a row overflowed it on Node 24 (measured with a mutant:
"Playback could not start: RangeError"). The check is synchronous, so only a command run inside it
lands mid-check, and the loop keeps `superseded()`'s rules: a newer run (`playRun` moved) makes
this one report what it skipped and stand down; a stop (`stopGeneration` moved) takes its
`stoppedEntry` off the queue while that is still the head, and checking goes on, so `!skip 2`
takes both songs; a queue change has the new head checked. When skips empty the queue,
`skipLocked` reports the stretch, moves `playRun` on and ends playback as `dispatcherFunc`'s finish
branch does (`isPlaying` false, `reportUnplayable`, `finish`, `playbackCompletion`), so an older
run still loading its song stands down instead of emitting a second `finish`.

**The join release.** A newer run's `openConnection` destroys an older run's unfinished join, but a
run whose skips ended playback joined nothing, so the older run's join could land and hold the bot
in voice with nothing to play: `/book play` refused, and `!stop` answering "Nothing currently
playing." `runPlayback` keeps the join in `joined` until it adopts it. One that lands after a newer
run took over (`playRun` moved) is destroyed, unless it is the connection the bot already holds
(`joinVoiceChannel` hands every run the guild's live connection), and the run returns. The bot is
seen joining and leaving, and the command log has a `voice-joined` event for that join; a join
that never lands ends quietly at `openConnection`'s 30 s timeout, with one `voice-join-failed`.
Destroying the guild's pending join in `skipLocked`'s end path was the other option, and was not
taken: `destroy()` emits neither `ready` nor `error`, so that run would wait out its 30 s with
`loadingRuns` above 0, `musicBusy()` true and `/book play` refused, while `!stop` said nothing was
playing.

**A stop owed by a replaced run** (`Bot.takeOwedStop`, M5). A `!skip` or `!stop` that lands while
a run is still joining voice or downloading moves `stopGeneration`, and a `!play` in that window
starts a newer run, which replaced the first one before it acted on the stop: the skipped song
played anyway. `stopsHandled` records the `stopGeneration` the queue has been resolved against.
Every path that acts on a stop sets it (`skipLocked`, `superseded()`, the catch around a failed
`openConnection()`, and the Idle listener when `stopped()` is true), and `runPlayback` calls
`takeOwedStop` before `skipLocked`. It marks a stop no path acted on as handled and puts its entry,
while still queued, in `owedStops`. An owed entry at the head has its pending seek taken and is
shifted off (a looped track's replay stays), and when that empties the queue playback ends once,
as `skipLocked`'s end path does. An owed entry behind another head, as when a Hitster turn unshifts
its clip in front, waits in `owedStops` until it reaches the head, whatever stops come between,
and is dropped if it leaves the queue first. The turn ends its clip with `bot.stop()` (the clip
timer, a guess, or `!hitster stop`'s two stops in one tick), which moves `stopGeneration` and
`stoppedEntry` on to the clip, and the clip's Idle marks that stop handled, so before `owedStops`
the skipped song played after the clip. A join that fails with the skipped song at the head takes
the skip there too, so `[A, B]` reports one track queued. `test/playbackSkipJoin.test.js` (9
tests) runs these over the real `app/bot.js` with a FakePlayer, two of them a Hitster turn whose
clip its timer or `!hitster stop` ends; they have not met a live voice channel.

**One read a stretch.** `skipLocked` hands every check of a stretch one object, and `lockedFor`
keeps the bindings it read for that object in a `WeakMap` (`countingBindings`): `apMediaStore`'s
`bindings.list()` JSON-clones every binding, heard maps included, on each read. A check without
the object reads afresh, and nothing is kept from one stretch to the next, so a binding written
between two checks is seen. A stretch runs inside the previous track's Idle, in the AudioPlayer's
state setter, as `dispatcherFunc` and `playSong` already do, so its time holds up the whole bot.
Measured over a 600-song stretch with the real `Bot`, game and store against the loopback room,
three runs a shape, before (a binding read and a command-log event per song) and after: one
binding of 673 bytes took 514 to 783 ms before and 3.9 to 9.8 ms after; three bindings of 163 KB
in all, 2,354 to 3,724 ms before and 8.0 to 10.4 ms after; five of 402 KB, 4,380 to 8,113 ms
before and 14.4 to 20.7 ms after. With one event a stretch, the per-song reads alone took 12 to
33 ms, 1,297 to 1,649 ms and 2,823 to 3,440 ms. After the change each measured stretch read the
bindings twice: once for its checks, and once in the game's own `will play` listener.

**The line and the event** (`reportLocked`; `apMediaAutoskip.js`). One line a stretch, sent when
the loop ends (before the next song's join or download, or as playback ends) to the channel
playback talks in, with `allowedMentions: { parse: [] }`, and one `logger.info` line. `lineFor`
counts the songs, names three ("**Song A**, **Song B**, **Song C** and 1 more"), says where they
are locked ("in Road Trip on `ZackPlex`'s list", or "on the lists of `A` and `B`"), names each slot
and playlist once and three of each at most ("and 2 more playlists"), escapes a title as the game's
lines do, every `[` included, cuts it at 100 code points, and puts a slot in inline code that a
backtick cannot end. `eventFor` makes the stretch's one `track-locked` command-log event,
`{count, songs, slots, playlists}`, `songs` being the first 20 as `Artist - Title` joined by `; `,
since the command log cuts a value at 300 characters. An event per song held the bot up 0.5 to 1 s
over a 600-song stretch on its disk appends alone.

**Gaps.** `!viewqueue` still lists locked songs: each is checked only at the head. The
`artist|title` fallback skips another recording with a locked track's artist and title as that
track. A song in a locked part and on a locked album too is skipped with its part, and the album
checks it would have banked are lost: the rule followed to the letter.

### A polite exit (`/apmedia leave`)

The owner gives a slot up and the bot plays it out: the minute's tick sends the slot's open titles'
checks itself, one whole title every `LEAVE_EVERY_MS` (15 minutes), quietly, until every location of
its list is checked or sent. The binding's `leave` holds it,
`{at, by, next, titles, checks, said, idle, seed}`, `seed` the seed it started on, stored, so it
outlives a `!restart` and a stop and start of the bot (`leaveOf` repairs a hand edit).

`leave(key, {by, stop})` runs through `api('leave')` and, as `leaveStatus` and `stepLeaves` do,
reads the binding's leave through `leaveOn`, which reads one whose `seed` is not the binding's
`seedName` as none (below). A stop of a slot that is not leaving answers "`<slot>` is not leaving,
so nothing changed."; otherwise it clears `leave`, posts the stop notice ("🚪 `<slot>` stopped
leaving after 3 titles (24 checks).") and answers "🚪 `<slot>` is staying: the bot stops sending its
titles itself." A start while leaving answers "🚪 `<slot>` is leaving already: `/apmedia leave` shows
how far it got." A start is refused for a slot that can send nothing, stale, orphaned or a duplicate
(a crediting state that never connects), with its stored fix (`leaveRefusal`), and for one with no
seed yet. Otherwise it stores `leave` with `next` now, says the room's line (`sayLeaving`), posts
the start notice, records `apmedia-leave` step `start`, scouts while connected (`maybeScout`, still
one scout per seed per process) so the order's third tier does not wait for a reconnect, runs
`maybeGoal` so a goal the finished titles complete already goes out at once, and answers the start
line that fits (`leaveStartLine`, the first that holds: not connected; every location checked or
sent; nothing open; a Buffering in force, its first title (its one open title, when only one is open) going 15 minutes after the hold ends when
that end lets a held check go (`holdReleases`), else at the end ("Buffering pauses it until <t:…:t>,
and its first title goes out then."), unless every open title's rights come back after that time, as
in the question; every open title's rights out, in the singular for one title; a Buffering that
waits for the next credit, holding the first title's checks (its one open title's) for `holdMs`, so they reach the room
about a minute plus the hold from now; else the first title within a minute), with " Its goal has
gone out." once `goalSent` is true.

`leaveStatus(key)` is synchronous and writes nothing: `{ok: false, message}` for no binding and
for one not leaving whose start `leave()` would refuse, else
`{ok: true, slot, userId, boundAt, seedName, state, leaving, connected, known, open, openChecks, allChecked, since, titles, checks, next, pausedUntil, pausedReleases, holdMs, rightsUntil, goalSent, played, channelId}`.
A leaving binding answers in any state, so a slot that went stale or orphaned while leaving still
reaches Stop leaving. `open` and `openChecks` count the open titles holding an unearned id and those
ids (`leaveTitles`), `allChecked` is the done check's own test, all three null while the inventory
is unknown; `rightsUntil` is the earliest expiry when every open title has its rights out,
`pausedUntil` a Buffering in force, `pausedReleases` whether its end lets a held check go
(`holdReleases`, the test `releaseHolds` makes then: a held id stays held while its title's Rights
Expired outlasts the hold; false with no hold in force), `holdMs` the length of one that waits for
the slot's next credit (`waitingHold`, 0 while one is in force or none waits), and `userId`,
`boundAt` and `seedName` are the stored binding's, which the buttons compare at the click.

`stepLeaves()` runs at the minute's tick after the trap check, so a hold that is due has ended
before a leave reads it, for each leaving binding in a crediting state, not a duplicate, with a
ready client and a known inventory. First, at every tick, the done check: once every location of the
list is checked or pending (`everyLocationSent`), it calls `maybeGoal` while `leave` is still set,
and only once `goalSent` is true or the count falls short of the goal does it clear `leave`, post
the done notice ("🚪 `<slot>` has left the seed: every title on its list is checked (the bot sent 6
titles).") and record step `done`, so a goal send that failed goes again at the next tick. Then,
once `leave.next` has passed and no Buffering is in force, it takes the first title of `leaveOrder`:
it moves `leave.next` 15 minutes on first, deletes the title's heard ranges, sends every unearned id
of it (main, tracks or finish, every checkpoint, strict bypassed as a hand check is) through
`creditIds(..., 'leave', {quiet: true})`, which posts no line per title and leaves `lastCredit` as
the player's own, then adds the title and its sent and held checks to `leave` and records step
`title` (`{title, sent, held}`). `leave.next` moves first because `creditIds` patches and sends
before its goal and holds, and a throw after its patch, which `queue()` only logs, would otherwise
let a title a minute through. With no title to send, nothing held and no open title left (a title
waiting for its rights counts as open), it posts the idle notice once ("🚪 `<slot>` has sent every
open title; the rest go out as items open them."). A banked check waits for an unlock the leave
cannot make, so it keeps a leave idle short of its done line. `onItems` sends nothing for a leave:
the next tick takes what an item opened.

`leaveOrder` takes the titles `credit.isUnlocked` opens that hold an unearned id, done ones with
checkpoints left included, and leaves out a title whose rights are out until they are back. It ranks
them in four tiers, each in list order: a priority hint among the title's `hintedEntries` rows
(avoid and done rows left out, as in the Hinted block), any other hinted title, a title whose
unearned locations hold another player's key item by the scout (`waitingOf`, most first), and the
rest. Nothing shows the order or the scout behind it. Since the room gives every hint on a trap item
the avoid status, a title hinted only through a trap is ranked as if nobody had hinted it.

Buffering holds every new credit while it runs, so a Buffering in force pauses the exit, and
`releaseHolds`, which a hold's end and a Remote Control both call, moves `leave.next` 15 minutes on
when it lets a leaving binding's held ids go, so the held title and the next never go out together.
A Buffering that waits for the next credit (`holdMs`) catches the next title the leave sends and
holds its checks that long. A held check keeps the leave running until it goes. `sayLeaving` says
the room's line, "Leaving this seed: the bot sends my open titles' checks itself now, one title
every 15 minutes, hinted ones first.", once (`said`): at once while connected, else at the next
`Connected`, where it reads the stored binding again before it sets `said`, so a `leave.next` that
the same `Connected`'s `holdsDue` moved stays.

While a leave runs `goalPlayed` reads false, so the goal counts every finished title, collected ones
too, and goes out once enough are checked: from the start's `maybeGoal`, from `creditIds`' own
`maybeGoal` in the step that sends the last title, from `onItems`, `onChecked`, `releaseHolds` and
`redeem`, or from the done check. A leave that ends early puts the `played` rule back and sends no
goal; a goal already sent stays sent. Four things end one early: Stop leaving (with no `maybeGoal`);
`unlink`, whose reply, keep or drop, gains " Its polite exit stops with it." while the stop notice
posts, since the slot's own player may unlink it and the channel line tells the owner; an adopting
retry onto a new seed, where `startOver` clears `leave` and the 🟢 line gains " Its polite exit ended
with the old seed." in place of a 🚪 line, with step `stop` recorded; and the first `Connected` onto
another seed than `leave.seed`. That one follows a rollback: a version of the bot from before the
polite exit keeps `leave` through its own adopting retry, so after the roll forward `leaveOn` reads
that leave as none, and the next `Connected` clears it, posts the stop notice with " Its polite exit
ended with the old seed." added and records step `stop`. Until that `Connected`, `statusRow`'s leave
line and `goalPlayed` still read it, while nothing is sent and no goal goes out. A leave with no
`seed` reads as before. A slot gone stale or orphaned keeps its leave and sends nothing, and a retry
back onto its own seed resumes it at `leave.next` with no second room line. `leave` is not in
`KEPT_FIELDS`, so a kept record never resumes one. Its notices go through `notice()`, and every
count through `plural()`. `statusRow.leave` is `{since, titles, checks, next}`, shown by
`/apmedia status` as "> 🚪 Started leaving <t:…:R>: 3 titles (24 checks) sent by the bot."

`commands/apmedia.js/leave.js` gates on `common.ownerOnly(ctx, 'give up a slot')` first, takes the
slot from the slash option or the whole prefix text (`slotFor(..., {others: true})`), and answers
from `leaveStatus`: a refusal with no buttons, else the question (not leaving) or the status line
(leaving), under `buttons.leaveRow(token, mode)` for
`buttons.registerLeave({userId: <the asker>, key, slotUser: s.userId, boundAt, seedName, mode})`.
The question's last sentence takes the first that holds: the count shows once the slot is connected;
none is open; the open titles with their checks, the first going out 15 minutes after a Buffering in
force ends (`pausedUntil`), unless every open title's rights come back later than that
(`bufferingFirst`); waiting for their rights, the first back at the earliest expiry (`rightsUntil`,
and "waiting for its rights, back <t:…:R>" for one title); Buffering holding the first title's
checks for `holdMs`, with two or more open the rest about the pace after that; the one open title
going out within a minute of Give it up; else their time at the pace (15 minutes a title after the
first while 2 to 4 are open, the hours rounded to the nearest from 5 on); its goal sentence shows
while `played` is on and the goal not sent, and with no channel set it names only the room's line.
With one open title the question's Buffering forms read in the singular, as the rights form does:
"Buffering holds its checks for <n minutes>." and "going out 15 minutes after Buffering ends at
<t:…:t>". The status line takes the first form that holds, stale or orphaned, not connected, every
title checked, nothing open, Buffering in force (the next title 15 minutes after it ends) unless
every open title's rights come back later, every open title's rights out (in the singular for one
title, as in the question), else the next title's time (`max(leave.next, now)`), with ", and
Buffering holds its checks for <n minutes>" added while `holdMs` is above 0, each ending " Its goal
has gone out." while `goalSent` is true. Both texts read a `pausedReleases` of false, a hold whose
end lets no held check go, as a next title at the hold's end (`afterBuffering`): the question then
says "waiting for Buffering to end at <t:…:t>" ("going out when Buffering ends at <t:…:t>" for one
title), the status line "; Buffering pauses it until <t:…:t>." alone, and rights back after the
hold's end take the rights form. `leaveStatus` gives `pausedReleases` (`holdReleases`), and a
missing one reads as true.

### Plex playlists (`helpers/apMediaPlexLists.js`)

The bot's first writes to Plex. With the `playlists` switch on, a slot keeps two playlists in the
server owner's Plex account (`listsPlan`): `<slot> Watch` (video), the movies and episodes
`classify` reads ready, by their slot_data `rk`, and `<slot> Listen` (audio), every track
(`credit.trackHits(entry)`) of an album or mix entry that `songEarns` keeps, read with the sets
`earningFilter` reads, by its ratingKey `tr[i][0]`. Each is in list order, holds a ratingKey once,
at its first place, and leaves books out. Only the bot owner's own binding on consented Plex account
1 (`ownerAccountOf`; a friend linked to account 1 as shared never passes), with `ownerTokenSet()`
true, syncs (`listsAllowed`), and every request of the sync carries `homeOwnerToken` alone. A
removal needs only the token and the ownership check: every id the bot stored lives in that token's
account, whatever the binding's account link reads now.

**When it syncs.** `listsChanged(key, {soonMs})`, nothing while the switch is off, arms
`rt.listsTimer` through `trapTimers()` (unref'd) when none is armed, `soonMs` from now or else
`LISTS_WAIT_MS` (3 minutes). A change without `soonMs` never moves an armed timer, so steady
listening still gets a sync every 3 minutes, and `soonMs` moves one earlier, never later. A change
is items arriving (`onItems`), a credit that sends, banks or holds, or records only replayed ids, a
check from elsewhere (`onChecked`, for an id neither `rt.checked` nor `pending` held before it:
another player's collect, the room's auto-collect, a release), a hold that lets ids go
(`releaseHolds`: held ids count as earned but not as checked), a Wild Ticket, a new seed
(`startOver`, which empties `skip` and keeps the ids for the next sync to refill), `played` turned
on or off, and the switch turned on (10 s, `LISTS_SOON_MS`). A failed sync arms the timer too while
`failures` is under 3 (`LISTS_FAILURES_NOTICE`): `retryLists` calls `listsChanged` with no `soonMs`,
which arms the 3-minute timer unless one is armed already (a change's during the sync, or the 10 s
one the same answer armed for a forgotten list), and marks that timer `retry`, which `listsRow`
reads; so a failed sync goes again within 3 minutes until one works or the third failure's notice
posts, and after that only the slot's next change syncs. No retry is armed while a removal runs for
the slot, and the switch turned off drops a `retry` timer (`forgetLists`). `runLists(key)` makes one
run at a time per binding (`rt.listsBusy`), and none while the binding's removal runs
(`rt.listsRemoving`), a timer that fires during either arming again for 3 minutes: the plan in
`serial()`, the sync outside the queue, its answer in `serial()`, and every run and removal stays in
`listsWork` until it settles, which `_internal.listsIdle()` awaits for tests. The plan (`planLists`)
skips the run, never deleting anything, while the game is not running, for a duplicate, while the
inventory is unknown, while the binding is stale or orphaned, and while the switch is off or
`listsAllowed` fails; it stores `triedAt: now()` on each list with nothing stored and something to
hold outside the stored `skip` before the sync can POST, so the next sync adopts a create whose
answer was lost rather than making it twice. The request carries `others`, the playlist ids every
other binding stores (`otherLists`, the binding itself left out by key and `boundAt`), and so does
every `remove()`.

**The sync.** `createPlexLists({pms, logger})`, made once per process as the game's `plexLists` dep,
gives `titles(slot)`, `sync({slot, watch, listen, have, skip, others})` and
`remove({slot, have, others})`, reads and writes nothing of the game's store, and never throws: a
`PmsError` becomes that list's code, anything else `ERROR` with one warning a call
(`Plex Media: updating the Plex playlists of <slot> failed:`, or `deleting` for `remove()`). A
playlist is the bot's only while Plex shows it under the name the bot gave it, of the list's type
(`video` or `audio`), and not smart (`smart` true, 1 or `'1'`, the rule of `apMediaYaml.js`: PMS
sends a playlist's flag as a boolean and a collection's as a string, so a test of `smart === 0`
would call the bot's own playlist smart). One that fails it (renamed, made smart, another type)
became the owner's, and the bot never writes to it or deletes it again. Each list on its own, so one
list's failure never costs the other its id:

- A list holding `ownCheck` makes no request and answers `ownCheck` with no error until the switch
  goes off and on.
- Nothing to hold: the stored playlist is deleted after the ownership check (with only `triedAt`
  stored, every playlist that passes the adoption filter) and forgotten, so a playlist exists only
  while it holds something; a list whose every key is skipped counts as empty.
- A stored id: GET `/playlists/{id}`. A 404 (the owner deleted it) or a failed ownership check
  forgets it with no POST in that sync, and the game's answer arms the next sync 10 s on, which
  stores `triedAt` first. Otherwise the items (`playlistItemsOf`, their ratingKeys as numbers, since
  PMS sends strings) are compared with the plan: the same keys in the same order write nothing; only
  removals, up to 25 (`REMOVE_ONE_BY_ONE`), DELETE each `playlistItemID`; anything else clears the
  playlist (DELETE `/playlists/{id}/items`) and PUTs every key in chunks of 100 (`CHUNK`). A clear
  answered 400 or 405 deletes each listed item instead, and the instance takes that per-item path
  from then on, a flag it holds, so the next start of the bot asks the server again. A clear
  answered 404 reads the playlist once (`vanished`): gone, the list forgets it with no item DELETE
  and no PUT, as a 404 on its GET does, and still there, it takes the per-item path as for a 400. On
  the per-item path (`deleteEach`) the first item DELETE answered 404 reads the playlist once too:
  gone, the list forgets it with no more item DELETEs, no PUT and no read-back, the flag kept; still
  there, the refill goes on, and no later item 404 of that refill reads again. A read that fails
  ends the list's sync with its code and keeps the id. The 25-removal path reads nothing at an item
  404: it sends no PUT, and the next sync's GET finds a playlist deleted then.
- No stored id: with `triedAt` set, the type's playlists are listed
  (`ownerPages('/playlists', {playlistType})`) and the one that passes the ownership check with
  `addedAt * 1000 >= triedAt - ADOPT_SLACK_MS` (5 s, for the two clocks) is adopted; several give
  `ADOPT_SEVERAL` and a failed listing its code, each with no POST. A playlist whose id another
  binding stores (`others`) is never adopted, nor deleted for a `triedAt` by an empty plan or
  `remove()`. With none, the first 100 keys go in a create (POST `/playlists`), and right after a
  create or an adoption one GET of the new id is the self-check: a playlist that fails the ownership
  check, or a 404, gives `OWN_CHECK` with the id and `triedAt` null, the new playlist deleted when
  it is there (whatever that delete answers), so a server that shows the bot's playlists in a way
  the check misreads cannot fill the account with copies. A self-check read that fails keeps the new
  id with that code and writes nothing more in that sync. A create that fails, or a 2xx with no
  `MediaContainer.Metadata[0].ratingKey` (`NO_ID`), keeps `triedAt`, so the next sync adopts what
  Plex may have made. The rest of the keys go in PUTs.
- After a create or a refill the items are read back once, and the planned keys still missing go
  into `skip` (at most 200, `SKIP_MAX`). PMS takes a create or a PUT holding a rating key it does
  not have with a 200 and leaves that key out (probed on the owner's server on 2026-11-26), so a
  title deleted from the library reaches `skip` through the read-back. A PUT chunk answered 401 or
  403 ends the list's sync with its code. One answered 404 reads the playlist once: gone, the list
  forgets it as a 404 on its GET does, with no read-back, and still there, the sync ends `HTTP_404`.
  Any other answer but a 4xx, a 5xx among them, a timeout (`TIMEOUT`, a 2xx whose body was still
  arriving included) and `UNREACHABLE` end it with its code, and so does a failed read of the
  playlist. Only another 4xx (400, 409, 413, 422 and the like) sends the chunk's keys one at a time
  (`putEach`): a key whose own PUT gets a 4xx stays out and goes to `skip` through the read-back,
  any other error ends the sync with no later key sent, and when the chunk's first 5 single PUTs
  (`FIRST_KEYS_REFUSED`) all get a 4xx the sync ends with the fifth's code and none of them goes to
  `skip`. A sync that ends with an error makes no read-back, so it adds nothing to `skip`, and the
  next sync tries those keys again. A skipped key makes no request and stays out of the diffs while
  either list holds it, and leaves `skip` once neither does. Each list holds at most `LISTS_MAX`
  (1,000) keys.

`apMediaPlex.js` makes the requests with `homeOwnerToken` in `X-Plex-Token` (`ownerSettings()`: the
token rule, `typeof v === 'string' ? v.trim() : ''`, so a blank, spaced, `false` or `0` token is
none, and `NO_OWNER_TOKEN` before any request without one). The writes, through
`write(method, path, params)` with `X-Plex-Client-Identifier: plex-discord-bot-apmedia` and
`X-Plex-Product: Plex Discord Bot`, are POST
`/playlists?type=video|audio&title=<title>&smart=0&uri=<uri>`, PUT `/playlists/{id}/items?uri=<uri>`
and DELETE `/playlists/{id}`, `/playlists/{id}/items` and `/playlists/{id}/items/{playlistItemID}`;
an answer that is not 2xx fails `HTTP_<status>` (`Plex answered HTTP <status> for <path>.`), a
thrown fetch `TIMEOUT` or `UNREACHABLE`, and an empty, non-JSON or broken-off 2xx body reads as `{}`
(one still arriving when the timeout ends fails `TIMEOUT`). The reads are GET `/identity` (the
machine id for the uri, kept after its first non-empty answer, `NO_MACHINE_ID` without one),
`/playlists?playlistType=` (paged), `/playlists/{id}` and `/playlists/{id}/items` (paged), through
`ownerGet` and `ownerPages`, never `get()`, which falls back to `token`. The uri is
`server://<machine id>/com.plexapp.plugins.library/library/metadata/<rk>,<rk>,…`, one query value.
`settings()`, for every other read, takes the token rule over `homeOwnerToken`, else over `token`.
A probe of the owner's server on 2026-11-26, with the token and headers `write()` sends, saw the
POST answer 200 and make the playlist, a PUT answer 200 and DELETE `/playlists/{id}` answer 204. Its
record names neither the POST's JSON body nor the `smart`, `playlistType` and `title` that GET
`/playlists/{id}` returns, and it sent no DELETE `/playlists/{id}/items`: Phase 20 of
`BUGTESTING.md` checks those.

**Its answer** (`listsDone`, in the queue) reads the binding again and takes the first case that
holds: gone, or linked again under the same key (another `boundAt`), it patches nothing and hands
what the sync made to `removeLists` with the runtime that ran it (outcome `removed`); with the
switch off it merges the result into the stored lists and, when they hold a list, stores them marked
`removing` and removes them, else clears `plexLists` (`removed`); with `listsAllowed` failing it
stores the result as it is (`held`); else it stores each list's id, count, title and `ownCheck`
(`triedAt` cleared once an id is stored), `skip`, `at`, `error` (the Watch result's code, else
Listen's) and `failures` (the syncs in a row with an error), posts "⚠️ `<slot>`: the Plex playlists
could not be updated 3 times in a row (<code>). `/apmedia switch playlists off` deletes them." at
the third, arms the next sync 10 s on for a list that held an id or a `triedAt` and whose answer
holds neither and no `ownCheck`, while its plan holds a key outside the answer's `skip` (a stored id
gone or failing the ownership check, or a playlist deleted in Plex during the sync that made or
adopted it; a create that fails keeps its `triedAt`, so it never reads as forgotten), and after a
failed sync calls `retryLists` while `failures` is under 3 (`failed` or `synced`). A sync that
throws, or a factory that does, reads as `ERROR` on both lists with the stored lists kept. Each
answer records one `apmedia-lists` (`{slot, watch, listen, outcome, code}`, `watch` and `listen`
each the result's count, or null for a list with no playlist).

**Removal.** `removeLists` clears at once a mark that holds no list (a stored binding of the same
`boundAt` marked `removing` with neither list). Otherwise it does nothing while `ownerTokenSet()` is
false, so the lists stay marked `removing`. It runs outside the queue with its own catch
(`Plex Media: could not delete the Plex playlists of <slot> (<code>).`) and first waits for the
binding's sync in flight (`rt.listsBusy`) and its removal before this one (`rt.listsRemoving`), so
one binding's removal and sync never overlap. A binding still linked is then read again: its lists
as stored now go, and none once the switch came back on (`removing` cleared). It hands `remove()` a
copy of the lists with `others` and applies the answer in `serial()`: with the binding gone or under
another `boundAt` it patches nothing and warns
`Plex Media: <title> of <slot> could not be deleted; it stays in Plex.` for each list `remove()`
kept; else it drops each list `remove()` answers deleted or forgotten while the stored list still
holds what it was handed (that id; with no id that `triedAt`; with neither, an `OWN_CHECK` list
holding neither), so a playlist a sync made after the switch came back on stays. With the switch
still off it keeps `removing` while a list is kept and clears `plexLists` once none is left; with it
on again it applies the drops alone. `remove()` answers each list `deleted` (every DELETE answered
ok or 404, at least one ok), `forgotten` (nothing of the bot's left: a 404, a failed ownership
check, nothing passing the adoption filter, or neither an id nor a `triedAt`, which makes no
request), `kept` (any other failure) or null (no list). A refused removal runs again at `begin()`
for every binding marked `removing`, whatever its state, since a removal needs no room, and at an
`already off` answer for `playlists`; nothing else retries one. `unlink` reads the lists before its
teardown, calls `forgetLists` beside `forgetTraps` and `removeLists` once the binding is gone,
handing it the runtime it took out, and with an id stored its reply ends " Its Plex playlists go
with it.", or with `ownerTokenSet()` false " Its Plex playlists stay in Plex, since deleting them
needs `homeOwnerToken` in config/plex.js." `halt()` and the reconcile's drop loop call `forgetLists`
too. `plexLists` is not in `KEPT_FIELDS`: a relink makes new playlists, so a pin of the old pair
does not carry over.

**Status.** `statusRow.plexLists` (`listsRow`) is null unless the switch is on or the lists are
marked `removing`: `{on, held, watch, listen, at, error, ownCheck, removing, refused, retrying}`,
`held` the first need that fails while on (`'ownerAccount'`, `'ownerToken'`), or `'ownerToken'`
while off with the token blank, each list `{title, count}` from the store (a stored list with no id
reads `{title: null, count: 0}`) or null, and `refused` is `{watch, listen}`: per list, its open
titles (Watch) or earning songs (Listen) while the switch is on, the inventory known, the list
stores no playlist id and every key of its plan is in `skip`, else 0. `retrying` is true while a
failed sync's retry is armed. `status.js` prints one line after the Plex account line, the first
that holds: off with the ones the bot made still in Plex (its next start and a switch off try again,
or with the token blank the token and a stop and start are needed), on hold and why, the `OWN_CHECK`
line, the last update's failure with its code, ending "the bot tries again within 3 minutes." while
`retrying` is true and "the next change tries again." otherwise, not made yet (no `at`, or a list
with no title: a create in flight or cut short), nothing open (both lists null, neither with a
`refused` count), or the lists with their counts and when they were updated. Each list that is not
there gets a sentence: nothing of its kind is open, or with a `refused` count, Plex holds none of
its open titles or songs ("Plex holds none of the 2 open titles, so there is no `ZackPlex Watch`
right now.", or for one "Plex does not hold the 1 open song"), Watch's sentence first when both are
missing.

**Known, and left.** A create that reaches Plex only after the next sync's listing found nothing
leaves a second `<slot> Watch` beside the one the bot stores, which it never reads, changes or
deletes; when that sync's create is lost too, the two read `ADOPT_SEVERAL` at every sync, the
3-failure notice posts, and a switch off deletes both. A chunk of fewer than 5 keys, each refused
alone, puts them all in `skip`, since the first-5 rule needs five single PUTs. For the 10 seconds
between a sync that loses a list's playlist (a 404 or a failed ownership check on its id, or a
delete in Plex during the sync that made or adopted it) and the sync that makes it again,
`/apmedia status` reads as if none of that list's titles were open (an open question to the owner).
The two are playlists of the owner's account like any other, so `/apmedia yaml playlist:` suggests
them to every builder (`pms.playlists()` reads with the owner's token), and a list made from one
takes what it held then.

### DeathLink and TrapLink

Two of Archipelago's community tags, built on 2026-12-08 in the "DeathLink, TrapLink and Plex
control" section of `helpers/apMediaGame.js`, with `helpers/apMediaLinks.js` for the words both
sides share. The wire is the game client's ("Link tags and bounces" under "The game client"). A slot
takes part only while its `deathlink` or `traplink` switch is on (`switchOn`), which every seed made
before world 0.4.2 leaves off until the slot's player sets it. Each outcome is recorded in the
command log ("Command log" under "Lifecycle and health").

**Sittings** (`apMediaWatch.js`). Each pass of `runSessions` keeps a sitting per movie or episode
session, keyed as its baseline (`<session>|<ratingKey>`):
`{accountId, ratingKey, type, durationMs, clientId, showKey, sessionId, firstAt, seen, offsetMs, reachMs, playedMs, state, stillSince}`,
`clientId` the player's machineIdentifier, `showKey` the show's rating key, `reachMs` the furthest
offset seen, `playedMs` the forward steps the pass took as spans this sitting, and `stillSince` null
while it plays and else the first pass that found it not playing. A new key hands `onSession` a
start, `{accountId, ratingKey, type, clientId, showKey, sessionId, offsetMs, at}`. A sitting a pass
no longer finds is deleted, and it becomes an end only when the last pass that read Plex was at most
two polls and 5 s earlier (`END_FRESH_SLACK_MS`): after a longer gap nobody knows when it ended. An
end is the sitting plus `endedAt`, `stillMs` and `stillLive`, another live sitting of the same
account and title, as after a transcode restart. Starts and then ends go out after the pass's spans
and jumps, each awaited and only warned when it throws, none once the watcher stops. `stop()` clears
the sittings and the last read's time, so nothing ends across a restart, and `forget(accountId)`
drops the account's. Each pass also keeps a `sessionSnapshot()` of every row it read, any type, with
`firstAt`, the pass that first saw it, and `liveSessions(accountId)` hands out copies; a failed pass
keeps the last lists, whose `at` ages them. Plex control reads those ("Plex control" below).

**A walk-out** (`sessionEnded`, `armWalkouts`, `fireWalkout`). The watcher's `onEnd` runs
`sessionEnded(end)` outside the queue. It returns unless the game runs, notes the end's session in
`sessionEnds` (the last 50), and returns unless the end is a movie's or an episode's and no other
sitting of that account and title is live. Its candidates are the crediting bindings of the
session's consented account, as for a session event (on account 1 that is any player, the
household's TVs included, as for credit), not duplicates, with an index and `deathlink` on, whose
list holds the title as a movie or an episode; with none it returns before any Plex read. It reads
the title's markers (`pms().markers`, a failure reading as none) for the first `credits` start and
queues `armWalkouts` with the run it began in: `runGeneration`, which `begin()` and `halt()` each
move on, so an end whose markers read or queued step outlasts a `!restart`, or `apMediaEnabled`
turned off and on, arms and records nothing. `armWalkouts` records for each candidate the first that
holds: `off` (no longer crediting, a duplicate, no index or the switch off); the title's status when
it is not ready, read as `/apmedia list` reads it (`statusFor`: `classify` with the held ids counted
as checked), so `locked`, `done` or `unknown`; `twin` (a walk-out already armed for that seed, one
per room, since two watches can point at one room); `short` (`playedMs` under `WALKOUT_MIN_MS`, 5
minutes); `finished` (`reachMs` plus one poll at or past the lower of 90% of the runtime and the
credits start); `still` (the sitting was not playing at its last pass, however short the pause,
`STILL_MAX_MS` being 0); `resumed` or `autoplay` from `recentStarts`; and `bot`, a stop the bot made
of that stream. The first candidate that would otherwise arm takes the bot's note (`takeBotNote`
through `botStopped`), once for the end, and every candidate of that end that would arm then records
`bot`, so a paused, short or finished end of the title leaves the note to the stopped session's own
end. `botStopped` tries its rules in order across all notes, newest first within each, a stop
counting within `BOT_STOP_MS` (2 minutes) of the end's `endedAt`: the same account and session; the
same player and title; the same account and title once the stopped session's own end has come
(`sessionEnds`; a note naming no session waits for none). A `still` end takes the bot's pause of its
own session, the same account and session at any age, once, and each of its `still` records carries
`bot: true`. A candidate none of those holds arms a walk-out in `walkouts`, keyed
`<binding key>|<entry key>`, with a timer of the seed's grace (`index.links.graceMs`, 10 minutes)
through `trapTimers()`, unref'd, and records `armed`.

`sessionStarted(start)` keeps the movie and episode starts of the last `AUTOPLAY_MS` (60 s) and one
poll in `recentStarts`, and drops each walk-out a start ends: one of the same account and title
(`resumed`), or an episode that ended at `AUTOPLAY_FROM` (75%) or more of its runtime when an
episode of the same show starts on the same player within `AUTOPLAY_MS` of that end (`autoplay`).
The arm step runs the same tests against `recentStarts` (a start at or after the end for `resumed`),
so the order a pass delivers a start and an end in, and a slow markers read, change nothing. At the
grace's end `fireWalkout` runs in the queue: `off` unless the binding still credits on the same seed
with the switch on and its player's consented account is still the walk-out's; the title's status
again (a history row or a check that finished it meanwhile records `done`); `resumed` when the
entry's `rt.seen` stamp is later than the end's `endedAt`, which any hit on the title after the end
sets, from another copy of it (another ratingKey with its guid), any player or a history row, while
the walked-out session's own spans were stamped by its last poll, before the end; and then
`deathOut` with `walkoutCause`. `halt()` drops every walk-out, every note of a bot stop and
`sessionEnds`, and moves the run generation on, so a restart never sends a death for a stop before
it. An unlink drops its binding's walk-outs, and `linkAccount` and `unlinkAccount` drop, as `off`,
the person's walk-outs of an account that is no longer their consented one (`dropAccountWalkouts`;
the owner's implicit account 1 and a shared account keep theirs).

**A song lost in voice** (`app/bot.js`). `stop(cause = null)` records `stopCause`, `'skip'` or
`'stop'` when the cause is one of those and null otherwise, and `stopPaused`, `isPaused` read before
the stop unpauses the player, beside `stoppedEntry`, so the latest stop decides. Only
`commands/skip.js` (after a `!skip N` has shifted its N-1 entries) and `commands/stop.js` (after it
empties the queue) pass a cause, and the slash forms and the now-playing card's Skip and Stop run
those same `process` functions. Hitster's stops, the trap runner's clip skip, a received death's
leave, the shutdown, `!restart` and `!ulala` pass none, and the forced stops of `!seek`, of Rewind
and Shuffle Mode's restart and of a new run's teardown touch neither field. Each run makes a
`streamFailed` and a `closedPaused` and, just before its player, attaches a `stateChange` listener
to its connection that sets `closedPaused` from `isPaused` when the connection enters Disconnected,
kept as `this.closeWatch`. The run's Idle removes its own; the next run's teardown, which strips the
old player's listeners so that its Idle never runs, removes the one left, since runs share a Ready
connection. A run that returns before its player attaches none, and a connection without `on`, as
the plain stand-ins of the other Bot tests, plays as before. `idleCut()` gives the Idle's `cut` and
`paused`, read before `dispatcherFunc`: null for a natural end, a replay of the head
(`seek.afterTrack` answers `replay`: a `!loop` entry, a `!seek`, Rewind and Shuffle Mode's restart)
or a run whose `'error'` handler ran (`streamFailed` is set after that handler's `stopped()` return,
so a stop made before the error keeps its cause); null too once a person has moved the bot, when the
run's connection names another channel than the run's in `joinConfig.channelId`, since the cut would
fall on the run's channel, whose listeners heard nothing after the move; after a stop, `stopCause`
with `stopPaused`; else `kick`, with `closedPaused`, when the run's connection reads Disconnected
with `closeCode` 4014 and the bot's own VoiceState in the guild's voice cache is there with
`channelId` null; else null. `@discordjs/voice` writes each channel the gateway names for the bot
into `joinConfig` (`addStatePacket`) and skips a null one, and `destroy()` leaves it alone, so a
kick after a move reads as moved too; a connection without `joinConfig`, or with a null channel,
reads as never moved.

The kick rests on the libraries as installed. `@discordjs/voice` 0.19.0 reads a voice socket closed
with 4014 as Disconnected with that code, and discord.js 14.26.4 keeps a member's VoiceState on a
disconnect with its `channelId` set to null, dropping the entry only when the member leaves the
guild or a guild payload brings a new voice list. Discord reports a person's move of the bot with
the new channel and a dropped gateway session not at all, so neither reads as a kick, and a missing
entry (a voice list rebuilt after a re-identify, or the bot gone from the guild) reads null. A
Disconnected state without 4014 (`AdapterUnavailable`, or `EndpointRemoved` when a voice server
update brings no endpoint), a drop that rejoins through Signalling and a download that stalled read
null too. A paused player outlives a closed connection and goes Idle only at the next `!resume`, or
when a trap's timed pause lifts, which is why the close itself notes `closedPaused`. A kick leaves
the queue as before: the Idle moves it on, and the next song joins its requester's channel again.
**Which of Discord's two reports of a disconnect comes first was never seen live**: should the
socket's 4014 come before the gateway's update of the bot's voice state, the cache still names the
run's channel at the Idle, and a person's disconnect sends nothing.

At an Idle whose run's connection reads Disconnected, whatever the cut, the Bot records one
command-log event, `voice-close` `{reason, closeCode, runChannelId, botChannelId, cut}`: `reason`
the name `VoiceConnectionDisconnectReason` gives the state's reason (`WebSocketClose`,
`AdapterUnavailable`, `EndpointRemoved`), `closeCode` or `'none'`, `botChannelId` the bot's cached
`channelId`, `'left'` for a cached state naming no channel and `'none'` for no entry, and `cut` or
`'none'`, since `recordEvent` drops null values; a kick after a hand move reads `left` with `cut`
`none`. It is written before the early return of a stopped
player whose run was superseded, which makes no `track-heard`. Nothing else logs the bot's own voice
state, and voiceHealth's connection lines need `voiceHealthEnabled`. Phase 22 of `BUGTESTING.md`
reads the event.

**`onCut`** (`apMediaVoice.js`). `attach` takes `onCut` beside `onEvent` and exports `CUTS`,
`['skip', 'stop', 'kick']`. Once a listen has passed every gate a voice credit passes
(`apMediaVoiceCredit` on, a queue entry, not secret, a song some slot lists, some audio out, someone
present at both ends), a `cut` in `CUTS` calls
`onCut({cut, paused, whole, userIds, ratingKey, partId, artist, title, fromMs, toMs, heardMs, guildId, channelId, at})`,
`whole` being the 85% test, in a try/catch that warns
`Plex Media: a cut in voice could not be handled:`, and the credit event goes to `onEvent` as
before. Voice deaths need `apMediaVoiceCredit` and no trap switch, as the walk-out needs none.

**The voice cut in the game** (`voiceCut`). It runs outside the queue. Its candidates are the
crediting bindings of `cut.userIds`, not duplicates, with an index, `cut.at` at or after
`generated_at` and `deathlink` on, whose voice hits (`credit.hitsFor`, as a voice event finds them)
include an album or a playlist part; with none it records nothing. A paused cut records `paused` for
each, a whole one `finished`, and one made while Hitster holds the guild's voice
(`voiceClaims().holder(guildId, {ignore: ['audiobook']})`) `hitster`. Otherwise `voiceCutQueued`
takes them in the queue: `off` (the binding gone, no longer crediting or the switch off), then the
status of the song's entries (`ready` when any reads ready, else `unknown`, `locked` or `done`),
then one death per seed: the first ready candidate whose `deathOut` sends, the ones passed over
recording `offline` or `gap`, and once one has sent, the rest `twin`. With `played` on, a song of a
part another player's collect checked whole sends, as `/apmedia list` shows that part ready. A death
a cut sent joins `voiceDeaths`, `{source, time, at}` with `source` the slot name the client sent and
`time` what `sendDeath` answered, the last 20, each for `DEATH_GAP_MS` (10 minutes), and `halt()`
empties it.

Never a death, from the code: the locked-song autoskip (`Bot.skipLocked` takes songs off before any
player exists), a song Plex refuses (`skipUnplayable`, no player), a stream that fails or stalls,
the queue running out, a restart or shutdown (`app/utils.js` stops the game, which drops the voice
listener, before `bot.stop()`), Hitster (its clips are secret, the music a clip replaces makes no
Idle, and its stops pass no cause), a stop the bot makes for a trap or a received death, a replay, a
song on no list, and a song nobody heard start (`startListeners` is read at the first Playing, so a
song cut while still joining or downloading makes no Idle).

**Sending** (`deathOut`). `deathOut(b, {cause, line, what})` needs the slot's client ready with
`sendDeath` (else `offline`: no line, nothing kept for later) and no death sent by the slot within
`DEATH_SEND_GAP_MS` (5 minutes, walk-outs and cuts together; else `gap`). It sends, sets
`rt.deathSentAt`, posts the line through `announce()` and records `apmedia-death`
`{direction: 'out', outcome: 'sent', what}`, `what` being `walkout`, `skip`, `stop` or `kick`. The
causes are plain text from `helpers/apMediaLinks.js`, the slot and the title each cut to 80
characters: `walkoutCause` gives "<slot> walked out of <title> at <clock>.", and `voiceCause`
"<slot> lost <title> to a skip at <clock>.", "… to a stop at <clock>." or "… at <clock> when the bot
was disconnected.", naming the slot that lost the title and never who cut it, since `!skip`, `!stop`
and the card's buttons check no requester.

**A death from the room** (`onDeath`, `takeDeath`, `applyDeath`). The client's `death` event queues
`onDeath(rt, client, info)`, which acts only for the runtime's own client, on a crediting binding
that is no duplicate, with an index and `deathlink` on. It drops as `own`, recorded as
`apmedia-death` `{direction: 'in'}` with no line and no window, a `(source, time)` in `voiceDeaths`,
a death one of the game's voice cuts sent, matched on the source as sent, so a skip never also makes
the bot leave through any of the game's slots, friends' included, their Plex streams too. Then it
cuts the source to one line of 100 characters at most (`links.plainText(source, SENDER_MAX)`), which
the line, `linkSeen` and the records use, and chains the death, stamped with the run generation it
arrived in, on its person's: `deathsByPerson` maps `<Discord id>|<seed>` (`personKey`) to
`{until, chain}`, so every copy of a bounce reaching the person's slots in the room waits on one
chain, and a death that arrives while another waits for Plex waits for that one's outcome. Each step
(`takeDeath`) reads, in order: `off` for a death from an earlier run, one that arrived before a
`!restart` or an `apMediaEnabled` off and on (nothing at all while the game is stopped); `seen` for
a pair `linkSeen` holds, the game-level Map keyed the same way of the last 50 pairs each, deaths and
linked playback traps alike; nothing recorded while the slot's DeathLink is off; `off` while
`apMediaTraps` is off; `cooldown` while the person's `until` is in force, taking the pair; else
`applyDeath` in the background, with the death's generation. Only a death that acted, or met the
person's window, takes the pair, and only one that acted starts the window, so one bounce reaching
two of a person's slots in one room, through one watch or two, acts once whichever the room reaches
first, and a slot that found nothing to act on, or has the switch off, leaves it to the person's
other slot. A runtime's `deathUntil` and `deathChain` read the person's record. `halt()` clears
`linkSeen`, while `deathsByPerson` outlives it, so a `!restart` keeps the window, and unlinking a
person's last slot on a seed drops their key and their window there (`forgetPerson`).

`applyDeath` takes the slot's own Plex session started most recently (`deathSession` over
`ownSessions`, "Plex control" below: the newest `firstAt`, then the higher `sessionKey`). With
`stops` acting it stops that session (`plexStop`, the reason on screen `deathReason(source, cause)`,
cut to 100: "DeathLink from <source>: <cause>" or "DeathLink from <source>."), and only a stop that
worked counts as acting; with only `control` acting, a playing session whose player takes the
Companion relay is paused (`plexPause`, the control's `pauseNow`) and stays paused. A `!restart` or
`apMediaEnabled` turned off while Plex answered (the run generation moved on, or the game stopped)
ends the death there, recorded `off`: no runner is made, no queue cleared, no window started and no
line posted, and the `apmedia-plex` record keeps what Plex did. Then, with `apMediaVoiceTraps` on,
the runner's `death(userId)`. In `serial()`, a death that acted sets the person's `until` 10 minutes
on (`DEATH_GAP_MS`), takes the pair, posts one line naming what it did and records `applied` with
`what` (`plex-stop`, `plex-pause`, `voice`, `book`); one that acted on nothing posts nothing, starts
no window, takes no pair and records `nothing`, a stop Plex refused included, whose words ride only
on a line something else gave, while a stream that had ended or gone on to another title (`GONE`,
`MOVED`) adds no words at all. The voice part waits for Plex's answer: about 3 s when terminate
lands at the first read-back, up to about 24 s when Plex is slow. A received death never drops
strict heard progress, and its leave never sends a death, since its stop carries no cause.

**The leave** (`death(userId)`, `apMediaTraps.js`). With `apMediaVoiceTraps` off it answers `off`. A
book session in `starting`, `playing` or `paused`, whoever's, whose channel holds the person, not
deafened, is stopped through `controlSession` with reason `generic`, which saves the place, destroys
the book's own connection and starts no music queued behind it (a stop with no reason is `explicit`,
which would), and the music queue is emptied, as `!stop` does for a book:
`{applied: true, where: 'book', line: 'the audiobook stopped, its place kept, and the bot left voice'}`,
or the book's refusal. Otherwise music in `bot.voiceChannel` that plays, is paused or still loads
its first track (`!stop`'s gate: `isPlaying`, or a queue), with the person among `voiceListeners`:
Hitster's claim on the guild answers `busy`, else `songQueue = []` and `bot.stop()` with no cause,
as `!stop` does: `{applied: true, where: 'music', line: 'the bot left voice, its queue cleared'}`.
Anything else is `absent`. The guild lock does not hold a death back: a trap's pause in force there
ends as `gone`, a Commercial Break clip waiting in the queue goes with it (its effect ends at its
next 15-second look), and a Slow Motion speed goes back at its own time. `Bot.stop()` destroys the
connection and stops the player; its Idle finds the queue empty and `playbackCompletion` clears
`voiceChannel`, and a run still joining or downloading takes the stop in `superseded()`, so no
player is made. Keeping the queue through a death would need a new Bot method, and was left out.

**TrapLink out** (`sendTrapLinks`). `takeItems` collects the kinds whose hit gave a line (a
Buffering or a Rights Expired that took hold) and, after `writeTrapState`, hands them to
`sendTrapLinks(b, rt, kinds)`; `afterApply` hands it the kind of a trap that hit, unless that trap
came in linked, so two TrapLink games never bounce one between them. Nothing goes out while
`traplink` is off. The first kind of a call goes out when `TRAPLINK_OUT_GAP_MS` (a minute) has
passed since the slot's last (`rt.trapLinkSentAt`), through `sendTrapLink(TRAP_LINK_OUT[kind])` on a
ready client (`sent`, else `offline`), and every other kind of the call records `linkgap`, so a
reconnect over many items bounces once. A blocked, dodged or fizzled trap never fired, so it never
goes out.

**TrapLink in** (`onTrapLink`). The client's `traplink` event queues `onTrapLink(rt, client, info)`,
which takes the source as `plainText(source, 100)` and the name as `plainText(trapName, 60)`
(`TRAP_NAME_MAX`), each once, on one line and cut between code points, for its lines, `linkSeen`,
the records and the armed trap alike. The name maps through `trapLinkKind` (`linkWord`: lower case,
letters only, a trailing `trap` dropped, looked up in `TRAP_LINK_IN`, a table with no prototype, so
`constructor` finds nothing), and a name nothing maps reads `commercial_break`. Its drops post
nothing and record
`apmedia-traplink` `{direction: 'in'}`, in this order: `switch` (TrapLink off), `uncredited`,
`duplicate`, `undecided` (a retried stale slot's `adopt`), `seen` (`linkSeen`, playback kinds only),
`off` (`apMediaTraps`), `gap` (before `rt.trapLinkUntil`), and for a playback kind `voice`
(`apMediaVoiceTraps` off) and `full` (3 linked traps armed, `LINKED_MAX`, or 20 armed in all). Past
them `rt.trapLinkUntil` moves 5 minutes on (`TRAPLINK_GAP_MS`), and a Remote Control on hand
(`usefulOf(b, rt.counts).remoteControl.available`) blocks the trap: `rcUsed` plus one, the blocked
line with " (TrapLink)", `blocked`. So a linked trap its gates drop spends no Remote Control and
starts no gap. A Buffering then takes hold at arrival, as an item Buffering does in `takeItems`,
needing neither `apMediaVoiceTraps` nor room under the two caps: `trapHits` on a `trapState(b)` copy
with ` through TrapLink (<name>)` after the sender (`via`), then `writeTrapState` and `armHolds`,
recording `held`. It never goes back out, and from there it is an ordinary Buffering, which
`holdsFor`, `holdsDue`, a Remote Control and `sweepTraps` end. A playback kind is armed as
`{kind, at, from: source, told: false, linked: true, link: name}`, records `armed` and is tried at
once (`tryArmed`); from there it is an ordinary playback trap whose waiting and hit lines carry the
same clause. The store keeps `linked` and `link` (`armedList`, which cuts `link` to 60 code points
and `from` to 100 with `charsOf`), so a restart never bounces it out when it hits.

**What lives where.** The game keeps `walkouts`, `botStops` (the stops and pauses the bot made on
Plex players, the last 50; a stop counts for 2 minutes, and a pause until its own session's paused
end takes it; a stop answered `GONE` or `MOVED` with nothing sent, or a death's pause answered
`GONE` or `NOT_PLAYING`, takes its own note back with `takeBackNote` unless an end took it already),
`sessionEnds`, `recentStarts`, `linkSeen`, `deathsByPerson`, `voiceDeaths` and `runGeneration` in
module memory, and each runtime holds `deathSentAt`, `trapLinkUntil` and `trapLinkSentAt`, so a
`!restart` keeps the windows, cooldowns and gaps and a stop and start of the bot drops them. A death
that arrives while the bot is down is lost: the room keeps no bounce.

**Known, and left.** A title paused when its session ends sends no death however short the pause:
`STILL_MAX_MS` stays 0 until Phase 22 measures how soon Plex drops a paused session. The order of
Discord's two reports of a disconnect, a hand disconnect that reaches the connection with another
reason, and a move by hand that rejoins through Connecting were not seen live; a wait of a few
seconds for the bot's own voice state, or a kick read without the 4014, is built only if Phase 22's
`voice-close` events show a hand disconnect sending nothing. After a person moves the bot, the songs
it plays on there still credit the listeners of the channel it started in (a wave 1 rule), and a
received death for a player who stayed there still makes it leave, since `death` reads
`bot.voiceChannel`, the run's channel. A bot stop's match by title also needs the same account, so a
friend's stream of that title ending within 2 minutes is no bot stop. A pause note marks its
session's paused end however that end came, so a trap's pause that the person resumed, then a pause
and a stop of their own, still records `bot: true`. Any hit on the title in the grace counts as
picked up again, a history row of an earlier play that Plex reports late among them (an offline
mobile view, a backfill at a reconnect). One linked playback trap reaching two of a person's slots
in one room is taken by the slot the room reaches first, before that slot's gap, voice and cap
tests, so a trap those tests drop arms on neither. Two of the owner's slots in one room have no live
step before the throwaway-seed test of world 0.4.2. Of the outgoing names, no TrapLink receiver in
the frozen 0.6.8 install takes Teleport Trap or Slow Trap, and Super Mario World 2.1.1 sends only
its own six trap names: Ice Trap comes in as Buffering, Stun Trap as Intermission, Literature Trap
as Commercial Break, Reverse Trap as Shuffle Mode, and Timer Trap and Thwimp Trap as the default
Commercial Break. Super Mario World sends its deaths with an empty cause. A sender made only of
U+200B or U+2060, zero-width characters `plainText` keeps, is not blank to the client: its death or
linked trap acts like any other, and the game's lines, and a death's reason on the Plex screen, show
that sender as an empty-looking name (owner, 2026-12-09).

### Plex control (`helpers/apMediaPlexControl.js`)

The `control` and `stops` switches let a slot's traps and the room's deaths reach the slot's own
Plex player, built on 2026-12-08, the bot's first commands to Plex players. `plexOn(b, need)` holds
while `apMediaTraps` is on, `apMediaPlexControl` is not false, `ownerTokenSet()` holds and the
switch is on; each feature asks it when it acts, so a stored switch whose need fails later does
nothing. Every request goes out with `homeOwnerToken` alone (the Companion relay takes the owner's
token and terminate the server admin's, one account here), never `token`.

**The target** (`plexRows`, `ownSessions`, `plexTarget`). Only a session that is the slot's own: a
row of `watcher.liveSessions` for the slot's consented account, fresh within two session polls plus
5 seconds (`sessionFreshMs`), whose title is on the slot's list (`plexRows` adds `entryKey` and
`title` through `credit.hitsFor`), and on account 1 only on a player whose machineIdentifier
`apMediaPlexOwnPlayers` lists, since the household's TVs share that account. A title not on the list
is never touched, whoever plays it. The game API's `plexSessions(key)` gives the account's rows with
those fields. `plexTarget(b, kind)` answers for the four Plex traps (`PLEX_TRAPS`: Commercial Break,
Intermission, Rewind, Shuffle Mode) with `control` acting: of the slot's own playing sessions,
movies and episodes before tracks, the first whose player takes the trap (`canApply`), as
`{where: 'plex', guildId: 'plex:<machineIdentifier>', session}`, else null. `takeArmed` asks it for
the oldest armed trap before the runner's `listeningOf`, so the Plex player goes first when both
play; when that trap has nowhere to hit (a Slow Motion while nobody listens through the bot, say),
the oldest armed trap behind it that `plexTarget` can place goes to the Plex player, and armed order
holds otherwise, a trap the runner answers busy holding the ones behind it.
`armedListeningByTrap`, behind the status's waiting lines, reads for each armed trap whether
`plexTarget` can place it (`armedListening` is true when any can). Slow Motion and Buffering never
reach Plex.

**Where the game calls it.** The control is made on first use from `deps.plexControl` (an object, or
a factory as `trapRunner` is), else
`createPlexControl({pms, now, timers: trapTimers(), logger, onEnd: effectEnded, random})`; one that
cannot load warns once, and Plex control stays off until `halt()`. `armedPass` hands a Plex target
to `apply(kind, {session, userId, slot})`, a pause noted first with `noteBotPause`, and records
`apmedia-plex` `{slot, action, product, outcome, code}`, `action` the trap's kind and `outcome`
`applied` or the reason; the answer goes to `afterApply` as the runner's does, and a pause becomes
`rt.effect = {kind, until, id, plex: true}`. A Remote Control ends it through the control's
`end(userId)` when the runner's `end` found nothing; `end` answers `'retry'` when the player did not
confirm the play, the pause's own end armed again to try it (true when another of the person's
pauses did play again). The game counts `'retry'` as ended: the line reads "📺 `<slot>`: Remote
Control ended <Trap>.", the Remote Control stays spent and `rt.effect` is cleared, so the status,
`effectOn`, the next Remote Control and the traps waiting behind it see the trap ended. While that
pause is still the effect in force at the Remote Control's step (a trap that hits during the
read-back with no effect of its own leaves it so, `remoteEnding`), the runtime also keeps
`rt.resumeRetry = {kind, id}`, and the retried end's notice, matched by `sameEffect` as
`effectEnded` matches an effect, posts the trap's end line once (owner, 2026-12-09); that line, a
new effect for the slot (`startEffect`) and `forgetTraps` (a halt, an unlink, `startOver`, a
reconcile that drops the runtime) drop it. `control` turned off ends a Plex pause the game still
holds in force (`endPlexEffect`), and the control's
`onEnd` reaches `effectEnded`, so a pause's own end reads "🎬 `<slot>`: Commercial Break is over, the
Plex player plays again." A `session` credit event of an account tries the armed traps of the slots
with `control` acting on it, and `waitLine` and `fizzleArmed` name the Plex play for the four traps
then. With `stops` acting, a Rights Expired that took hold in `takeItems` stops each of the slot's
own playing or paused sessions of the title it took (`expiredStops`), the reason on screen "Your
rights to <title> expired.", and posts its line once Plex answers, none for a stream that had ended
or gone on to another title (`GONE`, `MOVED`), sent or not. `plexStop` notes the stop with
`noteBotStop` first and records `apmedia-plex` with `action` `stop` (`stopped` or `failed`), and
`plexPause` notes `noteBotPause` and records `pause`, each record keeping what Plex answered (its
outcome and code, never `sent`). A stop answered `GONE` or `MOVED` with nothing sent (`sent` not
true; an answer without the field counts as nothing sent) takes that note back (`takeBackNote`: that
exact note, unless an end took it already), and so does a death's pause answered `GONE` or
`NOT_PLAYING`, also when its read-back found the session gone after the pause went out. That
session's own end then reads as the person's: after a stop its walk-out can arm, and after a pause
that note no longer marks a `still` record of it `bot: true`. Every other stop keeps its note
(owner, 2026-12-09), a `MOVED` after a terminate went out among them: the title the player went on
from then ends as `bot`, so no walk-out arms for it. `halt()` calls the control's `stop()`
(`stopPlexControl`) and returns its promise, settled once the control's own has (a rejection only
logged), or at once with no control made; the module's `stop()` returns `halt()`'s ("Stop and
`!restart`" under "Lifecycle and health").

**What a player takes** (`capability`, `PLAYERS`). The Companion relay (pause, play, seek, stop) for
a session whose player is on the server's network (`Player.local`, or `Session.location` `lan`), has
a machineIdentifier and is in `PLAYERS`: `Plex HTPC`, `Plex for Roku`, a product starting
`Plex for Xbox`, or `Plex for LG` and `Plex for Samsung` with a version in the 5.94 line; and is not
distrusted. Terminate for every session. The table is what was reported to take a relayed command,
and no player has taken one from the bot yet.

**A trap** (`apply`). One effect per machineIdentifier: a trap for a player that has one answers
`busy`. It reads the session list first, and a session that is not playing (or buffering), or is
gone, answers `absent`, so the trap waits and a pause someone made stays theirs; a list that cannot
be read answers `busy`. Every read finds the session's stream on the session's player (`streamOf`)
by `Session.id`, else `sessionKey`, whatever title it plays now, and with neither by the same title
there, and takes it as the session's own row (`rowOf`) only while it plays the session's ratingKey,
since a Companion command reaches whatever the player plays now and Plex may keep a `Session.id` or
`sessionKey` on the next title. A pause sends `pause` and reads it back; done, it holds for 30 or
60 s from
the command (`PAUSES`), with the words "the Plex player pauses for 30 seconds" or "the Plex player
pauses for 60 seconds", an id from the module's own counter, starting at 1,000,000,000 so it never
meets the runner's, and a timer. At its end the session is read: gone or stopped ends it `gone`
("the Plex stream ended"), playing `early` ("someone resumed the Plex player early"), and still
paused gets `play` and its read-back, `done` ("the Plex player plays again") or `paused` ("the Plex
player did not take the resume, so it stays paused"). Rewind sends `seekTo` 5 minutes before the
estimated offset (`BACK_MS`, at least 0), the offset Plex reported plus the time since that read,
and Shuffle Mode to a random whole second at least `SHUFFLE_BACK_MIN_MS` (a minute) back, or 0 under
2 minutes in, never forward; a seek has landed once the offset read back is nearer its target than
the point it left. Its words are "the Plex player goes back 5 minutes", "the Plex player goes back
to the start" or "the Plex player jumps back to <h:mm:ss>". A command not read back done answers
`busy`, and so does a pause whose command a `stop()` overtook: `stop()` lifts it once PMS has
answered the pause, its read-back then counting as done with no second play and no miss, and a
pause answered after `stop()` lifts itself once read back. A seek read back landed is a hit whenever
`stop()` came, since a `busy` answer would keep the trap armed to move the player again after the
next start; one that did not land answers `busy` after a `stop()`, and else `absent` when its
session went away. The game keeps a `busy` trap armed, as it does when the runner stops mid-apply.

**Read-back and distrust.** PMS relays a Companion command, and its answer can come while the
command never reached the player, or time out while the player acted, so every command is read back
from the session list 3 s after it and again 5 s later (`CONFIRM_AFTER_MS`): done once the row shows
it, gone once the session is not listed, undone when the last read that answered showed it so. With
no read answering, a 2xx counts as done and anything else as unknown, and neither counts against the
player. Two undone commands in a row mark its machineIdentifier untrusted for 6 hours
(`DISTRUST_MS`), with one warning in the bot log, "Plex Media: the Plex player <title> (<product>)
did not act on 2 commands in a row, so the bot sends it none for 6 hours."; a command read back done
clears the count.

**A death's pause, and a stop.** `pauseNow(session)` needs the Companion relay (`NO_COMPANION`) and
reads the session list first, as a trap does: only the session's own row while it plays or buffers
is paused, and otherwise nothing is sent, the answer `GONE` for a session not listed, `NOT_PLAYING`
for one paused or stopped, or the read's own code (`UNREACHABLE`, `TIMEOUT`, `HTTP_<status>`). A
trap's pause in force reads paused, so the death leaves it to the trap, whose end plays the player
again; a trap's pause still on its way, read playing, is quietly settled so its end never lifts the
death's. Then it sends `pause` and reads it back: `{paused: true}`, or `GONE`, `UNCONFIRMED` or the
command's own code.
`stopStream(session, {reason})` tries terminate before the Companion stop, with the reason cut to
100 code points, and reads the session list before terminate (owner, 2026-12-09): the stream, found
by `streamOf` whatever title it plays now, answers `GONE` when it is not listed or reads `stopped`,
and `MOVED` when it plays another title, both with nothing sent, and a list that cannot be read lets
terminate go all the same. A session without `Session.id` skips that read and terminate
(`NO_SESSION_ID`), and so does every stop after a refusal (its code). Any answer to terminate but a
refusal or a request never sent is read back from the session list at +3 s and +8 s by `streamOf`:
stopped or gone counts as stopped (with no read answering, a 2xx counts), else its code stands,
`UNCONFIRMED` for a 2xx. A 401 or 403 turns terminate off for the process, with one warning in the
bot log: "Plex Media: Plex refused to stop a stream (HTTP_401), which needs Plex Pass on the server
owner's account. Until the bot restarts, a Plex stop goes to the player's remote control alone."
When terminate did not stop it, a stream its read-back last found on another title answers `MOVED`,
and a player that takes no Companion relay answers with terminate's code. Otherwise the Companion
stop goes only once a read of the session list finds the stream still on the session's own title,
terminate's read-back finding it so counting as that read, and so does the read before a terminate
refused or never sent, when that read answered: a list that cannot be read sends nothing and keeps
terminate's code, a stream gone or `stopped` answers `GONE` when no terminate went out and stopped
(`how: 'terminate'`) when one did, and a stream on another title answers `MOVED`; else `stop` and
its read-back by `streamOf` follow. The answer is
`{stopped, how: 'terminate' | 'companion' | null, code, sent}`, `code` saying why when nothing
stopped it, and `sent` whether a stop went out (owner, 2026-12-09): true once a terminate went out
that Plex did not refuse (any answer but a 401, a 403 or a request never sent, so a `TIMEOUT`, an
`UNREACHABLE` or a 5xx counts) or a Companion stop went out (any answer but one never sent), and so
whenever `stopped` is; false with `GONE`, which comes only before anything went out; and with
`MOVED` true only when terminate's read-back, or for a Companion player the read after read-backs
that never answered, found the other title. The game's stop line then reads "… could not be stopped
(`<code>`)", none for `GONE` or `MOVED`.

**The calls** (`apMediaPlex.js`). `companion(cmd, {target, type, params, timeoutMs = 3000})` sends
GET `/player/playback/<cmd>?type=<video|music>&commandID=<n>[&offset=<ms>]`, `type` `music` for a
track and `video` otherwise, with `X-Plex-Target-Client-Identifier: <machineIdentifier>`,
`X-Plex-Token` (`homeOwnerToken`), `X-Plex-Client-Identifier: plex-discord-bot-apmedia` and
`X-Plex-Product: Plex Discord Bot`; `commandID` is one counter for the process, and a call refused
before sending takes none. `terminate(sessionId, reason, {timeoutMs = 5000})` sends GET
`/status/sessions/terminate?sessionId=<Session.id>&reason=<text>`, the reason URL-encoded as one
query value, with the same headers but the target. Both go through `ownerSettings()`, cancel the
answer's body unread and never throw: `{ok, status, code}`, `code` being `NO_TARGET`,
`NO_SESSION_ID`, `NO_OWNER_TOKEN` or `NO_HOST` with nothing sent, `TIMEOUT`, `UNREACHABLE` or
`HTTP_<status>`, none of them carrying a token.

**Known, and left.** Which apps take the relayed commands, and the exact `Player.product` and
`version` they report, are not verified: Phase 22 of `BUGTESTING.md` settles them, and `control`'s
help names the table's players until then. The LG and Samsung apps take the relay only in their 5.94
line, so a newer app that takes it would need the version test widened. Someone who resumes during a
trap's pause and pauses again before its end is resumed at the end, since Plex shows no count of
pauses. A friend's remote stream is never paused or moved, only stopped, since the relay needs a
local player. When the read before terminate fails, terminate still goes out on the snapshot's
`Session.id`, so should Plex keep a `Session.id` on the next title (not seen), it would end that
one. A quit while a pause trap's command still waits for PMS's answer (3 s at most) leaves the
player paused: that pause lifts itself only once read back, 3 s or more after the answer, and the
quit waits only for the lifts it started. A death during a trap's Plex pause leaves that pause to
the trap, whose end plays the player again. A trap that hits in the bot's voice, or on another of
the slot's Plex players (the paused one takes none, `plexTarget`), while a trap's Plex pause is in
force takes that pause out of the game's view, since the game holds one trap in force per slot
(`startEffect`): `/apmedia status` stops showing it, its end posts no line, a Remote Control never
reaches it (it ends what else is on, or blocks the next trap), and turning `control` off no longer
ends it (`endPlexEffect`), while the Plex player still plays again at the pause's end (owner,
2026-12-09, left as built).

### Audiobook series order and stages (world 0.4.1)

World 0.4.1 added two audiobook options, both off by default: `book_series_order` gives the
numbered books of one series one unlock, opened in series order, and `book_progress` starts every
audiobook open and opens it in stages, one more with each Book Progress item. A list that sets
neither plans, names and numbers exactly as world 0.4.0 did ("The version bump" under "Lists from
the Options Creator"). The player's side is on the world's game page and in README's **Audiobook
series order** and **Audiobooks in stages**.

**The series key and unit** (`naming.py`, `plan.py`, `entries.py`; `contracts.seriesNorm`,
`seriesKey` and `unitKey`). A book entry may carry `se`, its series, read as any text, and `sq`,
its number: an int or a float from 0 to `SERIES_NUMBER_MAX` (9,999), never a bool, a null read as
absent, and refused without `se`. `series_key(au, se)` joins the author's and the series'
`series_norm`, the catalog's own norm (lower case, the apostrophes dropped, every other run outside
a-z and 0-9 one space), with a newline, which no cleaned text holds; a part with no such letter or
digit keys on its cleaned self, so two series named only in another script stay apart. JS
`toLowerCase` and Python `str.lower` agree on every character either turns into a-z or 0-9, and
the MirrorTest runs both keys over the same samples. With the option on, `unit_key` gives a book
holding both fields `book-series|<key>`, and every other book keeps its own unit. `_series` sorts a
unit's books by (`sq`, `t`, list index), the titles compared code point by code point (the twin's
`codePointCompare`, since `localeCompare` and a UTF-16 `<` order an astral or accented title apart
from Python), and makes each book's place its step, so a list edited out of order still opens its
lowest number first, and two narrations of one number that a hand edit lists are two steps. The
unit's kind stays `book` (the Books group), its name is `<series>: Next Book` from its first listed
entry, and a clash tags it with that entry's catalog id. A series unit has a step per book, so with
Book Progress off the copies, the start, the pool and the goal count are the same with the option
on and off; only the units, the steps and the opening order move. A book keeps its finish and
checkpoint keys, names and ids either way, so two lists of one book, one with the option and one
without, share its locations and keep separate units. `entries.py` drops a book's `sc`, the count a
later release's series Box Set reads, as it drops any field it does not know.

**Stages** (`plan.py`). With `book_progress` on, each unit of kind `book` (a book's own, or a
series') takes one starting copy outside `starting_unlocks`, and `_hand_out` deals
`starting_unlocks` among the other units only (`_wanted` over their copies), so a series' later
books always come from the multiworld. While the books hold those starts, `_pool` takes P, the
slot's Book Progress, from the room the useful items share and before them:
`P = max(0, min(book_progress_stages - 1, room))`, `room` the main locations less the copies in the
pool and the excluded ones, and `plan.stages`, N, is P + 1, or 0 while P is 0; the filler shrinks
by P. Stage k of N, in a book of d ms, runs from (k - 1) * d / N, exclusive, to k * d / N,
inclusive, so a checkpoint t ms in is in stage `(t * N + d - 1) // d` (`stage_of`), in integers,
which the twin's `stageOf` computes in BigInt; one on a seam is in the earlier stage, as the bot's
credit spans are `(from, to]`, and a book's finish is in the last stage whatever d is, so a book of
0 ms divides by nothing. `exclude_main` deals the pool again through `_deal`: a list's own excluded
watch, track or finish can lower P, and at P 0 the books give their own starts back, `_hand_out`
deals every unit as with the option off, and P stays 0, even where that deal frees room.
`make_room_for_exclusions` runs before any rule or slot_data is made. `summary()` gains `BP`,
`stages` and `S_books` after `T`, and `stages` on a book's row while there are stages; `S` still
counts every starting copy.

**Book Progress, the rules and the goal** (`constants.py`, `__init__.py`, `rules.py`,
`registry.py`). Book Progress is item 1,347,000,103, and 1,347,000,102 stays free for a later
release's Film Reel. `_fixed_classes` makes it `progression_skip_balancing`, so progression
balancing never moves one earlier for a slot that lags, and `create_items` puts every copy in the
pool, never precollected, so the fill spreads them through the multiworld. `create_regions` keeps
`stage_at`, a book location's address to its stage above 1, and `set_rules` caches one rule per
(unit, step, stage): stage 1 is `has(<unit>, step)` as before, a later one
`rules.has_steps([(<unit>, step), ('Book Progress', stage - 1)])`. The goal counter takes an
audiobook only once its finish is in logic: `rules.counter_change`, which `collect` and `remove`
call, adds a book unit's opened share only while the state holds all P Book Progress, so the copy
that brings the count to P adds every book unit's share at once, the removal below P takes them
out, and a copy past P (from `/send`) moves nothing. `book_units` holds the slot's book unit names
while P is above 0, set in `stage_generate_early` after the exclusions. `fixed_items(progress)`
holds Book Progress, after Remote Control and before Buffering, only with `progress`, and has no
default, so every caller decides; `Registry.count_progress` sets `has_progress` and `fixed` from
the plans, and `stage_generate_early` runs it again once every list's exclusions are dealt, which
can take a list's Book Progress to none. `static_item_table()` always holds it (20,018 items), so
the Options Creator's pickers offer it.

**The builder** (`helpers/apMediaYaml.js`, `commands/apmedia.js/yaml.js`). `bookEntry(work)` writes,
for a work of kind `book`, `se` (its series, cleaned) and `sq` (its number, when the catalog's is
finite, from 0 to 9,999, and 0 or at least 0.000001: a smaller one would reach the file in exponent
form, which Archipelago's PyYAML reads as text) on every list whatever `book_series_order` says, so
in a list it wrote a hand edit, a roll or a trigger that turns it on still plans the series; a list
built before 0.4.1 carries neither (Known, and left, below). `lib.series()` groups the catalog's
works of kind `book` by `contracts.seriesKey(author, series)`, the key the world makes from the
entry. `series:` in `titles` (`TITLE_PREFIX`) names one group by its series or `<author> <series>`,
through `pickTitle`'s matching, and the catalog's `findWorks` fallback stays with `book:` and names
without a prefix. A series brings one narration of each number, the one in progress when exactly one
is (`lib.startedWorks()`), else the first by work id, from the first unfinished number while
`unwatched` is on and without the finished ones after it, then its books with no number by title,
with no cap. A number counts as finished once any narration of it is, a narration of no running time
is passed over, and a number the list holds in any narration is not added again; a named series the
reader has finished whole is left out with a warning, and one that adds nothing says nothing. With
the option on, `pickBooks` draws one candidate per series beside one per book outside a numbered
chain, each series a run of up to `booksPerSeries`, and `have` counts the distinct series keys among
the listed books with `sq` plus the other listed books. `summary.series` holds a row per series unit
of the plan (`seriesRows`: the first listed book's `se`, the unit's steps, the step-1 book's `sq`,
and the list's books of that series with no number), and `summaryHead` writes them after the
playlist lines, the two sharing `PLAYLIST_LINES` (5) and one count line for the rest. For Book
Progress, `itemsText` names `<P> Book Progress` first, `startPart` writes the reply's start and the
file's line 2 ("2 open, and 3 audiobooks to stage 1 of 10", or "3 audiobooks open to stage 1 of 10"
when nothing else starts open), "Almost everything starts open" counts the Book Progress with the
unlocks left to find (`C - S + P < 2`), and the warnings read the twin's plan: the room warning
while P is below `book_progress_stages - 1` and the list holds an audiobook, the displaced warning
while `displaced` (how many fewer Wild Tickets, Fast Forwards and Remote Controls the list gets than
with Book Progress off) is above 0, and the own-places warning while `progressShort` is true. Only
the twin works that out (`freePlaces`, which `shortOfPlaces` reads; `plan.py` never asks, and
Generate's fill finds such a list out): for some j from 1 to P, fewer than j places that can hold a
Book Progress are free before the j-th one. The count starts at the places of need below j that the
starting copies open (the main locations, and under `checkpoint_items: anything` the checkpoints
too; an audiobook's place needs its stage less one, its finish all P). Each unit in the pool then
walks its next steps from the last it took while a place is free, each step's copy taking one and
the step adding the places it opens, and a walk whose best beats the count sets it, leaving the unit
at that step; the walks repeat until none does, since one unit's places can carry another past a
step that opens nothing. The places the earlier Book Progress take are left out, so a list the count
calls short cannot fill alone, and it can still miss a rare tight list, where an earlier Book
Progress takes a place a pool copy needs: the final review's exact search over 5,996 random lists
found 2 such misses, against 34 before the walk, both with no place to spare by the count, and its
verifier found two with a place to spare that stopped at Generate alone. "Cannot fill alone" holds
under `accessibility: items`, the default, or `full`; under `minimal`, Generate leaves out what it
cannot place once the goal can be met without it. A `book_progress` or `book_progress_stages` kept
random or set by a trigger is planned a second time at its worst (`progressAtWorst`: on when the
file, a roll or a trigger can turn it on, at the most stages any of them gives), and those three
warnings are judged on that plan alone, each ending with the roll sentence, while the start and the
items line keep the file's values. `yaml.js` takes
`book_series_order`, `books_per_series`, `book_progress` and `book_stages` through `more:` alone, so
`/apmedia` stays at 3,719 characters and 17 subcommands, and adds a warning for a
`book_series_order` or `book_progress` typed true for a list with no series or no audiobook (a
file's own value says nothing). `!apmedia ?` lists the four keys, the help embed at 3,606 of its
4,096 characters at a five-character prefix.

**The bot: the stage gate** (`helpers/apMediaCredit.js`, `helpers/apMediaGame.js`). `indexSlot`
reads `book_progress` into `index.bookProgress`: null without one, else
`{stages, item, known, why}`, `known` only for a stage count from 2 to 20 and an item id the seed
uses for nothing else (`STAGES_MIN` and `STAGES_MAX` are kept in the module, so it reads a block
before the contracts name the option), and `why` names the first part that fails, logged once per
seed and slot: "Plex Media: <slot>'s seed has Book Progress this bot cannot read (<why>), so it
keeps every audiobook check past the first stage banked." `buildDerived` keeps a cp row's third
value as the checkpoint's `stage`. `stageOf(index, entry, id)` is 1 without a block and for
anything but a book, a checkpoint's own stage, and the last stage for the finish or for a stage
missing or past the last; while the block is not known, a stage-1 checkpoint reads 1 and every
other book id `Infinity`. `openStage` is one more than the Book Progress received, up to the last
(1 while the block is not known), and `idOpen` is `isUnlocked` and `stageOf <= openStage`.
`creditIds` sends an open book's ids in an open stage as before and banks the rest under either
`locked_watches` setting, counting them as `staged` (in `banked` too, and in the `apmedia-credit`
record); a locked book follows `locked_watches` as any title does. `settleBank` sends an open
entry's banked ids once their stage opens, as an unlock does, so a Buffering lets them past and a
Rights Expired on the book holds them, and its line says "open to stage 3 of 10", or "open to the
end", where it says "unlocked". `onItems` posts one arrival line per Book Progress past the
binding's item cursor, before `settleBank`'s lines, so the first inventory a binding sees and a
reconnect's whole list post none, and `takeItems` passes over the item. `waitingOf` counts an
audiobook's location only while its stage is open, so the waiting-on marks and the polite exit's
third tier pass over another player's key item in a closed stage.

**The bot: lines and views.** The arrival reads "`ZackPlex` got Book Progress from `Watcher`: its
audiobooks are open to stage 2 of 10." ("... are open to the end." with the copy that opens the
last stage, "... were open to the end already." past it). `creditLine` takes `staged`: a credit
that finishes a book while its finish waits reads "`ZackPlex` finished **Emma by Jane Austen**, 6
checks waiting for Book Progress: its last stage opens with the 9th (1 so far)" under `completions`
and `all`, and any other line it posts for such a credit ends ", 6 waiting for Book Progress". A
standing (`readStanding`) of an open book in a known block gains `stages`
(`{open, of, openToMs, have, finishWaits}`, `finishWaits` true while the book's finish id is not in
`sets.earned`: not checked by the room, another player's collect included, and not pending, banked
or held), each checkpoint point its `stage`, and `waiting.staged` and `text.stage`; `openToMs` is
the last whole minute at or before `open * d / of`, since `formatDuration` rounds and would show a
stage that ends in the 30 s before a minute as that minute, whose checkpoint is in the next stage. A
locked book, such as a series' later one, shows its opener and no stage. `progress()` leaves out a
book whose finish is banked and every other location earned (`finishedEarly`), and `pickTier` gives
tier 6, ranked after every title that earns now, to a book whose next unearned checkpoint, or with
none left its unearned finish (`stages.finishWaits`), is in a closed stage, hinted or not. Both
copies of `waitsForStage`, the game's for `pickTier` and `progress.js`'s for `pickLine`, read the
flag, so a book whose finish another player's collect checked, with every checkpoint earned, takes
its usual tier and, under `played`, the `<length> to finish` pick. `list()` gives a ready book's row
`stage` while stages are closed, with `finished` once its finish waits among its banked ids;
`statusRow` gains `staged` and `bookProgress` (`{have, copies, open, stages}`, null without a known
block or a known inventory); `hintLine` names the stage of a banked id or of a checkpoint past the
open stage, and the last stage of the finish; the welcome adds the Book Progress line with the stage
open now, and `poolText` names `<P> Book Progress` first. `redeem` of an open book short of its last
stage spends nothing and says it is open already, to stage k of N, and a ticket on a locked book
opens it to the stage the others have reached; `fastForward` banks a checkpoint in a closed stage
and is spent, naming the lowest closed stage among what it banked; `creditManual` counts the staged
checks apart; and `leaveStatus` gains `openStaged`, which `leave.js` names in the question. Two Plex
Media slots of one seed, one with a block and one without, each read their own: the runtime and its
index are per binding, and the slot_data cache is keyed by seed and slot, so each slot's credit,
lines and views follow its own block, or none, and a Book Progress one slot receives opens no stage
of the other (`test/apMediaBookProgressSlots.test.js`).

**Series in the views.** `groupOf` gives a book carrying `se` and a finite `sq` (slot_data gives
them only to a series unit's books) the group `series|<u>`, named by its series, and `list()` sorts
a series group's rows by step, a stable sort that keeps list order for a tie, since a `book:` piece
named before a `series:` piece comes first in the list; `rowLine` writes `Book <number>: ` before
the title in such a group. `credit.isUnlocked` and `redeemKeys` needed no change: a series book
opens once its unit's count reaches its step, and a Wild Ticket opens that book alone, the copies
still counting from the first book.

**Known, and left.**
- No series Box Set and no `sc` until world 0.4.2 brings Box Sets; a list built before then carries
  no `sc`.
- A list built before 0.4.1 carries no `se` or `sq`, so `book_series_order` turned on in it by hand
  plans no series unit while slot_data says true, and nothing warns: the world reads it as a list
  with no series. Attached to `/apmedia yaml` again, the list gets both, and its titles are picked
  afresh.
- A bot older than world 0.4.1 on a seed with Book Progress counts the item as an unlock and sends
  every stage at once: the bot deploys before any 0.4.1 seed exists, and is not rolled back below
  0.4.1 once one holds a Book Progress.
- Exclusions only generation knows can lower P: the reply planned more stages than the seed holds,
  and slot_data, the welcome and `/apmedia status` give the seed's.
- A block this bot cannot read keeps every audiobook check past stage 1 banked and posts no arrival
  line; its finished line leaves the last stage out, a Fast Forward's part reads "waiting for Book
  Progress", the manual check's reply names no stage, and status, the welcome and the pool line
  leave Book Progress out.
- A list row names no narration, only `<title> by <author>`, so nothing a player sees says which
  narration of a number the list took, and a play of the other one matches nothing on the list and
  earns nothing. A `book:` piece after a `series:` piece keeps the dedup by entry key, so it can add
  the other narration of a number the series took.
- The `/apmedia yaml` titles option's description names no `series:`, which keeps `/apmedia` at
  3,719 characters.

### `/apmedia` and its buttons

`commands/apmedia.js/index.js` gates every subcommand on `apMediaEnabled`, read on each call (the
`?` sub-help shows anyway), and makes each permission check before calling the game. The owner
gates are strict, since they read Plex accounts, hand out the world file or act for somebody else:
with `ownerId` blank nobody passes. A self-link needs the slot's `!ap claim`
(`archipelagoMonitor.listClaims`): the caller's own, or a free one the link takes (`link.js`
`claimStep`). Claiming never takes a slot somebody else holds, and without the check anybody could
link a friend's slot to themselves and fill the friend's list with their own watching. Once the
watch is decided, a link for oneself, the owner's own included:
- with the caller's claim, links;
- with nobody's, in a room read already that has the slot in Plex Media and no binding of it for
  someone else (`resolveBinding('<watchId>::<slot>', {all: true})`), calls
  `claimSlot(watchId, <the room's spelling>, userId)` and then `game.link`. A link refused or
  thrown gives the claim back through `releaseSlot`, inside a try/catch with a warning, since an
  unwritable claims file throws; a `claimSlot` that throws links nothing and says the claims file
  is not writable;
- with someone else's: a player is refused, naming the holder and the `!ap unclaim` that frees it,
  and the owner links without a claim;
- in a room not read yet: a player is asked to claim it first, and the owner links;
- in a room read without that slot, or with it in another game: no claim, and `game.link`'s own
  refusal.

`claims.claim` replaces whoever held a slot, so the claims are read and the claim is made in one
tick. `claimSlot` also runs `syncGoalsAndRoles`, which records a goal the slot already reached as
the claimant's and grants the participant role, so the binding check keeps the likeliest refusal of
`game.link` from making a claim at all. The owner's link for someone else claims nothing. A fresh
claim starts with the default pings (progression on, hint pings off), and the reply's 📌 line,
after the 🔗 one, says so with the `!ap pings` and `!ap hintpings` commands (the watch id in them
only while more than one room is watched, or for a slot whose first word is a number) and, while
`archipelagoRolesEnabled` is on, the role. Without `watch:` the link takes the one watch where that
person holds a claim on the slot, unless another room read so far has a slot of that name too, or
else the only watch there is, or for a player with no claim the one read room with the slot while
no room is unread. Anything else is asked back, under the same no-guess rule as `!ap`:
- one claim and another read room with the slot: the reply names those rooms; a player gets the
  link command for each;
- several claims: the claimed watches;
- no claim: for the owner, the one room that has the slot when every room is read
  (`describeSlot`); for a player, that no watched room has a Plex Media slot of that name when
  every room is read and none has it, or the `!ap claim` command of the one room not read yet when
  no read room has it, since a link in a room not read yet asks a player for the claim first
  (`claimStep`), and a claim somebody holds there sends the link to that room, whose `claimStep`
  names them; otherwise every watch's id (`listWatches`).

A slot of that name that plays another game counts as no room for it, as `game.link` refuses it. A
command the reply suggests keeps the user it was for. A rehearsal room and the live room can both
hold a slot of one name.

The owner may name anybody's slot for `unlink`, `retry`, `status`, `list`, `progress`, `check` and
`leave` (`OTHERS` in `index.js`; `leave` is the owner's alone, "A polite exit"), never for `redeem`,
`ff`, `snackbar`, `announce` or `switch`, which spend or change a player's own items, lines and
opt-ins.

`unlink` asks `game.unlinkPreview(key, {by: ctx.userId})` first, so that the owner asking about a
friend's slot reads whose link the kept progress waits for, and unlinks at once when its `held` is
null ("Kept progress" under "Bindings, refusals and the goal"). Otherwise the slash reply is the
question with `buttons.unlinkRow({userId, key, slotUser, boundAt})`, the binding's player and
`boundAt` as the preview read them, and the prefix reply the question with the two commands to type.
On `!` the whole text is the slot when it names one (`common.namesSlot(ctx, text, {others: true})`);
otherwise a last word `keep` or `drop` is the answer when the words before it name a slot, since a
slot may be called `Zack keep` and the owner's `BenPlex keep`, read whole, names no slot. The answer
word alone gets `Which slot?`, as empty words before it would otherwise pick the caller's only slot.
A typed answer goes straight to `unlink(key, by, {keep: answer === 'keep'})`; the slash form has no
option for it, since the buttons give it.

`slash.ephemeral` is a function that keeps every reply private except `apworld`'s. One
`say()` sends every reply: it never rejects, clips at 2,000 characters by code point with code
fences kept balanced, and sends later slash replies as private follow-ups, where the adapter would
post them in the channel.

`yaml` fills `accountId` from the consented account of the person the list is for, never the
owner's for someone else, and refuses `accountId` or `discordUserId` typed in or written in an
attached file. The slash form has 23 options, `file` among them (see "Lists from the Options
Creator"); a subcommand takes at most 25, so `label`, `starting_unlocks`, `wild_tickets`, `strict`,
`locked_watches`, `checkpoint_items` and world 0.3.0's thirteen (`snack_variety`, `fast_forwards`,
`remote_controls`, `snack_bar_trades`, `snack_bar_price`, `trap_percentage`, `buffering_weight`,
`rights_expired_weight`, `commercial_break_weight`, `shuffle_mode_weight`, `rewind_weight`,
`intermission_weight`, `slow_motion_weight`), world 0.4.0's `songs_per_unlock` and world 0.4.1's
`book_series_order`, `books_per_series`, `book_progress` and `book_stages` arrive through one
`more` option in the prefix's key=value form, read without case, dashes or underscores
(`yaml.js` `KEYS`). The `playlist` option's description, "1-10 Plex playlists split by ; (songs
per unlock: more:songs_per_unlock=N, default 3 or the file's)", is 99 of Discord's 100 characters,
and `/apmedia` 3,719 of its 4,000, with 17 subcommands. Anyone may build, and one build reads
every movie, show and album listing and then the tracks or episodes of each pick (286 Plex
requests for a large list on a
library the owner's size), so `yaml` runs one build per caller and two at once in all, kept in
module memory, and answers the rest with a wait; the builder gives the event loop a turn before
each hand-pick and builds each query's bigrams once. `check`, `redeem` and `ff` take a title only
when it is named in full or by its code: the game's `findEntry` also matches any part of a title,
and "Alien" is a part of "Aliens (1986)". A playlist part is named in full by one of its songs
too. `findEntry` tries the list's labels exactly, then its titles, then a part's songs
(`songNamed`, an exact `normTitle` match of a track's title in a `mix` entry's `tr`), and only
then any part of a label; `common.namesInFull` takes a song through the same rule
(`apMediaGame.namesSong`), so the command never asks "Did you mean" about a song the game would
find, and "Long Way" names no part holding "The Long Way". A miss gets up to three suggestions
from an edit distance against every title on the list, on the main thread, so a text over 200
characters once normalised gets none, and a pair whose lengths differ by more than the closeness
allows is never scored. `check`'s prefix text is tried whole as a
title before it is split at its last `at` or `@`. `account` takes a Plex name in full (its letters
and digits in order, so case, spaces and punctuation do not count) or an id: a
link reads that account's whole history, so part of a name gets "Did you mean", sent by DM on the
prefix path, where it would name accounts in the channel. With the friend's DMs closed it posts
neither the button nor the account's name in the channel: it asks them there to open their DMs.
`account plex:none` (`!apmedia account none`) runs for anyone on their own link, before the owner
gate. `apworld` packs
the world in memory (`apworldBuild.buildApworld()`) and only reads
`<archipelagoInstallDir>/custom_worlds/plex_media.apworld` with `readApworldManifest`: missing,
another `world_version`, no manifest, or not a zip, which stops every Archipelago program on the PC
from starting while it sits there. A Plex failure shows only its `PmsError` code (`UNREACHABLE`,
`TIMEOUT`, `HTTP_401` and the rest); the message, which names the Plex host and port, goes to the
bot log.

**Send to the owner.** `yaml` puts the button under a reply when `ownerId` is set, the caller is not
the owner (only the owner builds a list for someone else, so the list is the caller's own) and
`apMediaSendToOwner` is not false.
`buttons.registerFile({userId, name, buffer, slot, lines, head, plando})` keeps the reply's file,
its summary lines (`summaryHead`), the 📄 line of a list built from a file as the owner reads it
(`fileLines().dmHead`: "the options they typed" where the reply has "the options you typed") and the
plando modules that file asks for (`plandoModules`: the known module names, lower-cased, with `none`
giving none), and the reply's next step says to press it. The buttons module holds each builder's
newest list, a new one dropping the older, for 30 minutes (`FILE_TTL_MS`), 10 lists and 32 MiB at
most in all, oldest out first, beside each builder's send times of the last 24 hours. A press needs
the builder, the list still held and not sent, `apMediaSendToOwner` still not false, an owner id,
and the builder inside both limits, one send per 10 minutes (`SEND_GAP_MS`) and 3 per 24 hours
(`SEND_DAY_MAX`); a refusal is private and leaves the button as it was. The send time is pushed
before the first await, so a second press while a send is in flight meets the gap line, and a failed
`deferUpdate` or DM takes it back. The DM goes through
`(client || interaction.client).users.fetch(ownerId)` with the file, the 📨 line, the 📄 and plando
lines and the summary, clipped to 2,000 characters with no mention parsed, and the button then turns
into a disabled `Sent to the owner`, which a later press only redraws. Closed DMs (Discord's code
50007) get a line of their own, and any other failure a warning in the bot log and a line asking to
try again in a minute. The counts live in module memory with the files, so a stop and start of the
bot clears both, and a `!restart` keeps them.

**`slot=` and the Snack Bar's words on `!`** (`common.slotTail`, `snackbar.js`). `takeKeys` ends
an unquoted value at the first space, so in `slot=Zack 2` the `2` would join the title or the
item. `ff`, `snackbar`, `redeem` and `check` refuse an unquoted `slot=` with other words after it,
before anything is spent or counted, when anything but the command's other key pairs stands
before it, when `slot=` is typed twice, or when the words after it are more than the command reads
(`snackbar` reads only a leading `buy` and the item's name):
"Is the slot `Zack 2`? Then put it in quotes: `slot="Zack 2"`. If it is `Zack`, put `slot=Zack` last. Nothing was spent."
(`check`'s ends "Nothing was counted."). A single-quoted `slot='Zack 2'` gets the same hint
without the `'` marks, and `slot=‘Zack 2’`, in the curly quotes a phone types, gets it without
the `‘` and `’`. A single-quoted `slot=` placed first gets it too when a later word closes the
quote: `!apmedia ff slot='Zack 2' The Matrix`. A value that already names a slot the command
would take opens nothing: `!apmedia ff slot='Tis Singin' in the Rain` spends on a slot called
`'Tis`. A quoted `slot=` works anywhere, an unquoted one
last, and an unquoted one first with the rest after it: `!apmedia ff slot=Zack The Matrix`,
`!apmedia snackbar slot=Zack buy rc`, `!apmedia redeem slot=Zack Toy Story` and
`!apmedia check slot=Zack Toy Story at 1h30m`. `snackbar` reads `remote control` and
`fast forward`, in any case and with or without `buy`, before a one-word name. Without `buy`, a
first word that names an item is the item only when `slot=` is given or the text names none of
the caller's own slots, so a slot called RC, FF or Remote shows its Snack Bar. With slots
`Control Freak` and `Freak`, `snackbar buy remote Control Freak` buys for `Control Freak`.

Autocomplete answers from memory: slots from the bindings, titles from the slot indexes (`redeem`
offers locked titles only), and playlists from the game's YAML builder (`apMediaGame.builder()`, one
per process). The game warms that playlist cache when it starts, and a cache 10 minutes old starts
one background refresh, never awaited. A playlist part is found by any song holding the typed text
too, and `game.titles()` and the `list()` rows carry its titled songs as `songs`; `index.js`
`partName` puts the first two after the title ("Road Trip Part 1 (Song A, Song B and 1 more)", the
list read by `common.named`), or the first alone when two would pass 100 characters;
`titleChoices` maps each check and ff choice to `name` and `value` alone before Discord sees it,
and `lockedChoices` builds redeem's the same way. The value stays the part's code, and `choice()`
never cuts between the halves of a surrogate pair. The `playlist:` choices come from the builder
(`cachedPlaylistChoices`, under **Several playlists** below), since their names come back to it as
text once a player types on after a pick.

**Playlist headings and rows.** `/apmedia list` groups its rows under `groupOf(entry, index)`: a
show, a playlist, or a kind. A playlist in several parts drops " Part <k>" from its heading, and
one in a single part keeps its whole title ("Summer Part 2" stays so), as the builder titles parts
and `naming.playlist_title` names the unit; the part counts per playlist are kept per index in a
`WeakMap`. The autoskip's line and event take their playlist names from the same heading.
`list.js` `rowLine` names a part's first three songs after its title (`songsText`: `SONGS_SHOWN` 3,
each cut at `SONG_MAX` 100 code points, so never through a surrogate pair, and escaped) and counts
the rest, so a 15-song part of an older seed reads "(S1, S2, S3 and 12 more)". Rows run longer for
it: a page of 15-song parts holds about 12 to 15 rows, where `paginate`'s cap is 22 rows in 1,850
characters.

| Custom id | Kept | Who |
| --------- | ---- | --- |
| `apmedia:page:<token>:<n>` | The pages of a long `list` or `status` reply, rendered when the command ran, in memory for 30 minutes after their last use, at most 50 lists, oldest out first. `!restart` keeps them; a stop and start of the bot drops them. | The asker only; anyone else gets a private refusal. |
| `apmedia:consent:<discordId>.<linkedAt in base 36>` | Nothing: the click is checked against the account store, so the button works after a restart. It expires 7 days after `linkedAt`, and a re-link restamps `linkedAt`, which makes an older button stale. | The named user only. The click is deferred before `grantConsent`, because the game answers from its queue and Discord gives a click 3 seconds. |
| `apmedia:decline:<discordId>.<linkedAt in base 36>` | Nothing, as Accept's token: the account store is read on the click. No expiry: a decline only takes away a link nobody has read through yet. | The named user only. A withdrawn or re-linked request closes with its line, and one accepted already with "`/apmedia account plex:none` takes it back"; otherwise the click is deferred before `unlinkAccount(userId, {linkedAt, onlyPending: true})`, which keeps a link granted by then. An `ok: false` answer reads the link again and closes with the line that fits it, the accepted one for an Accept that went through first, or answers privately while the request still stands. The owner gets no DM. |
| `apmedia:unlink:<token>:keep` or `:drop` | The question, in memory for 10 minutes (`UNLINK_TTL_MS`), at most 50, taken by the first answer. `!restart` keeps them; a stop and start of the bot drops them. | The asker only. The click reads the slot again (`unlinkPreview(key, {by: clicker})`): a binding whose player or `boundAt` changed since, as after an unlink and a new link of the same key, gets the expired line and nothing is unlinked. |
| `apmedia:send:<token>` | The list for Send to the owner: the builder's newest, in memory for 30 minutes (`FILE_TTL_MS`), 10 lists and 32 MiB at most, oldest out first. | The builder only, within the send limits ("Send to the owner" above). |
| `apmedia:leave:<token>:go` and `:cancel`, or `:stop` | The owner's question before giving up a slot (**Give it up**, Danger, and **Cancel**), or about stopping a leave (**Stop leaving**), in memory for 10 minutes (`LEAVE_TTL_MS`), at most 20, oldest out first, taken by the first answer. `!restart` keeps them; a stop and start of the bot drops them, and a press then gets "This question has expired: `/apmedia leave` asks again.", as does a word that is neither the question's mode nor `cancel`. | The asker only ("Only the person who asked can answer this."), while still the owner ("⛔ Only the bot owner can give up a slot."), each refused privately. Cancel answers "Nothing changed." Otherwise the click reads the slot again (`leaveStatus`) and gives nothing up, answering the expired line, unless its player (`userId`, compared with the question's `slotUser`, never with the asker, so the owner can give up a friend's slot), `boundAt` and `seedName` are those the question read: an unlink and a new link of the same key, or a retry onto another seed, changes them. Then `leave(key, {by: clicker, stop: mode === 'stop'})`, its message in place of the question. |

### Lists from the Options Creator

World 0.2.0 lets a player start their YAML in the visual Options Creator that Archipelago 0.6.8
ships (`ArchipelagoOptionsCreator.exe`, "Options Creator" in the Launcher), attach the exported file
to `/apmedia yaml`, and get it back with the titles filled in.

**What the Creator does.** Read from the 0.6.8 build (`OptionsCreator.py` in `lib/library.zip`,
and `data/optionscreator.kv`; `apworld/tests/test_generate.py` gives the line numbers):

- It lists the installed worlds that are not hidden, and shows a world's form only while
  `web.options_page` is True; a URL there opens a browser instead.
- It groups a world's options by `web.option_groups`. Options in no group land in "Game Options",
  which comes first, and Archipelago adds "Item & Location Options" last. It shows only options
  whose visibility includes `Visibility.simple_ui`.
- It has a widget for `NamedRange`, `Range`, `Toggle`, `TextChoice`, `Choice` and `FreeText`, asked
  in that order, and an Edit popup for `OptionSet`, `OptionList` and `OptionCounter`; any other
  option reads "This option isn't supported by the option creator." A `FreeText` cannot be
  randomized there, and neither can the Edit-popup kinds, whose classes do not support weighting;
  every other option has a Random? toggle, which writes `random`. Each option's name carries its
  docstring as a tooltip.
- Export Options needs a name of 1 to 16 characters and writes `name`, `description`, `game` and
  the game's mapping through `Utils.dump`, in panel order, holding only the options that got a
  widget: a Range as a number, a NamedRange as a number or its special's lowercased name, a
  Choice by name, a Toggle as a boolean, a FreeText as text. It writes no `requires`, and Python's
  text mode saves it with CRLF on Windows.

`entries` and `list_info` are `Visibility.none`, and a list runs to 2,000 JSON entries, so a
Creator file never holds the titles. Generation cannot pick them either: the world has no Plex
access, and the `!ap next` worker rebuilds a seed from its YAMLs, so the titles have to be in the
file. The Creator's file therefore carries what to pick, and the bot writes the titles.

**The list settings** (`apworld/plex_media/options.py`) are fourteen options in their own group,
"Your list (the bot picks the titles)". The twelve game options moved into two groups, "Unlocks
and goal" and "Timesanity", and world 0.3.0's thirteen item and trap options are a group of their
own, "Items and traps", so the Creator shows six panels: Game Options (`progression_balancing`
and `accessibility`), the list group, Unlocks and goal, Timesanity, Items and traps, and Item &
Location Options. World 0.4.0's Songs per Unlock sits in Unlocks and goal, after Episodes per
Unlock. World 0.4.1's Book Series Order, Book Progress and Book Progress Stages close Unlocks and
goal, after Wild Tickets, and List: Books per Series closes the list group, after List: Name.

| Key | Class | Values | Default | Builder param |
| --- | ----- | ------ | ------- | ------------- |
| `list_preset` | `Choice` | `movies`, `tv`, `music`, `books`, `mixed`, `none` | `movies` | `preset` |
| `list_movies` | `NamedRange` | 0–200, special `preset` = -1 | `preset` | `movies` |
| `list_shows` | `NamedRange` | 0–50, special `preset` = -1 | `preset` | `shows` |
| `list_albums` | `NamedRange` | 0–200, special `preset` = -1 | `preset` | `albums` |
| `list_books` | `NamedRange` | 0–50, special `preset` = -1 | `preset` | `books` |
| `list_titles` | `FreeText` | `Alien; Aliens` | empty | `titles` |
| `list_playlist` | `FreeText` | up to 10 Plex playlists by name or rating key, split by `;` | empty | `playlist` |
| `list_collection` | `FreeText` | a Plex collection's name | empty | `collection` |
| `list_genre` | `FreeText` | a genre | empty | `genre` |
| `list_years` | `FreeText` | `1999` or `1990-1999` | empty | `years` |
| `list_unwatched` | `DefaultOnToggle` | | on | `unwatched` |
| `list_max_episodes` | `Range` | 1–500 | 24 | `maxEpisodes` |
| `list_label` | `FreeText` | the list's name | empty, read as `<name>'s list` | `label` |
| `list_books_per_series` | `Range` | 1 to 50 | 3 | `booksPerSeries` |

**Generation reads none of them.** `option_values()` hands the plan `OPTIONS` alone, so ids, names,
the plan, the data package and slot_data are the same with or without the list settings.
`test_pure.py` shows it on the plan, the registry, the data package and slot_data even with the
settings handed to the plan, and scenario H generates one list twice, once with all fourteen
changed, and requires the same digest, data package, locations, starting items and slot_data.
`list_books_per_series` is read only while `book_series_order` is on, and only by the bot.

Each class's docstring is the Creator's tooltip. It opens with "The bot reads this when it fills
in your titles (/apmedia yaml):", names other options by their display names (List: Titles, TV
Unlock), since the Creator never shows a key, and keeps each display name on one source line,
since the Creator's `filter_tooltip` turns every newline into a line break. `list_preset`'s
tooltip is built from `PRESETS`, so it cannot quote a mix the bot no longer applies.

**A count's preset is -1, below its slider.** Each count is a `NamedRange` from 0 whose special
`preset` is -1, the class default, so no slider position means preset by accident. That was
checked against the frozen 0.6.8 before anything relied on it: Archipelago takes -1 outside
`range_start`..`range_end` as the class default and from `preset`, `Preset`, -1 and "-1", the
templates write `preset: 50 # equivalent to -1`, and the Creator puts the slider at 0, shows -1
beside it, labels the button Preset and exports `preset`. Moving the slider to 0 means none of
that kind; choosing Preset from the button sets -1 again. Under Preset the slider already sits at
0, and the Creator acts only when the slider's value changes (`create_named_range` binds
`set_to_custom` to it, `OptionsCreator.py` line 371), so a tap that lands on 0 leaves the count at
Preset: the slider has to move away and back before it reads 0 and Custom. `Range.from_text` also
reads `default` and `true` on a count as -1, and `false` and `low` as 0 (A1 pins these), and the
bot reads them the same way.

**The empty-list message** became the one a Creator file meets when it is generated before the
bot has filled it in: "Plex Media list of <player>: this YAML has no titles yet. Attach it to
/apmedia yaml in Discord, and the bot picks them from the Plex library." Every other `EntryError`
is unchanged.

**The template trap.** The Launcher's Generate Template Options writes `off: 50` for
`timesanity_albums`, whose default 0 is its special `off`. YAML 1.1 reads that `off` as false, and
`Range.from_text` takes false as 0 only when the default is not 0, so every unedited Plex Media
template failed with "Error generating option timesanity_albums in Plex Media". The four timers
now share `OffRange` (named `TimesanityTimer` until world 0.4.0's `SongsPerUnlock` joined them,
also off by default), whose `from_text` reads false as 0, and A1 rolls the whole template. The
Creator was never affected: it writes `'off'` quoted.

**Not done: moving `progression_balancing` and `accessibility` into a group**, so that the list
group would open the form. Every group is a collapsed panel, so the list group is already the
second header, and the move would reorder the Creator's export, which three fixtures pin byte for
byte. It can still be made, with those fixtures written again by `--update-golden`.

**Two mirrored tables.** `LIST_OPTIONS` in `constants.py` and in `helpers/apMediaContracts.js` hold
the same JSON per key (`type`, `min`, `max`, `special`, `default`, `values`), in the order the YAML
writes them after `OPTIONS`; `PRESETS` is mirrored the same way, and the world uses its copy only
for `list_preset`'s tooltip. Each side tests the other. `test_pure.py`'s `MirrorTest` reads the
contracts through node, checks the counts against `COUNT_RANGES` and `DEFAULT_PRESET`, and holds
`archipelago.json`'s `world_version` to `WORLD_VERSION`; `ListSettingsTest` holds the table to the
design and every special number outside its slider's range. `test/apMediaYaml.test.js` loads
`constants.py` alone in `py -3.13 -I -B` (it skips only when the `py` launcher is missing) and
compares both tables, key order included, and reads `options.py` as text to pin each choice's
`option_*` numbers to the table's order, since the bot turns a choice given by number into its
name. A0 holds the real classes to the table: types, ranges, defaults, choices, special names,
visibility and the tooltip's opening.

**Reading a player's file: `readPlayerYaml(text, overrides)`** (`helpers/apMediaYaml.js`) returns
`{name, label?, params, passthrough, random, entriesCount}`, or throws an Error whose message is
for the player.

- **Parsing.** The `yaml` package (eemeli/yaml) at exactly 2.9.1. Archipelago reads player files
  with PyYAML, which follows YAML 1.1, so the parse runs with `version: '1.1'` and PyYAML's own
  resolvers for booleans, integers, floats and timestamps put in through `customTags`. The
  package's 1.1 schema alone reads `y` and `n` as booleans, `1e5` as a float, `09` as 9 and
  `2026-1-5` as a date, where PyYAML keeps all four as text. With PyYAML's rules `on` and `off` are
  booleans, `010` is 8 and `1:30` is 90, so a value copied into the new file means to Archipelago
  what it meant in the old one. A float with a whole value (`50.0`, `1.5e+3`) is a `PyFloat`, since
  JavaScript would make it an int: Archipelago's ranges and choices refuse a float, and a copy
  writes it back with its decimal point (`floatText`). A file over 8 MB (`FILE_MAX_BYTES`, the most
  the command sends a finished list in) is refused before parsing.
- **Characters.** Archipelago's reader (LibYAML under `CSafeLoader`) ends a line at a lone CR
  too, which the package reads as part of the line, so a lone CR becomes a line break first: an
  old Mac file, or CR CR LF from a doubled conversion, reads as it does there, and a setting after
  a CR in a comment stays a setting. LibYAML also breaks lines at a raw NEL, U+2028 and U+2029,
  and refuses a raw C0 or C1 control, DEL, U+FFFE and U+FFFF; the package reads all of them as
  characters, so the file is refused, naming the line (`rawCharProblem`, which counts a lone CR as
  a break). Written as escapes they are the characters they name, on both sides.
- **Keys, aliases and tags** (`structureProblem`, which walks the parsed document before anything
  is resolved). More than 20 aliases in the whole file are refused, and so is an alias with no
  anchor above it. A key given twice is refused the way Archipelago's own loader
  (`Utils.UniqueKeyLoader`) finds one, in a Python dict (`keyId`): `true` is `1`, `false` is `0`
  and `0.0`, every null is one key, `1` and `"1"` stay apart, an int past 2**53 is compared by its
  exact digits, as a float of the same whole value is, and two equal dates are one key. PyYAML
  makes every `.nan` one shared float, which a dict finds by itself, so a second `.nan` repeats the
  first. Those keys are told apart by a symbol per text made for the file being read, never by
  `Symbol.for`, whose registry would keep every big number or date anyone sends for as long as the
  bot runs. An alias used as a key is the key its anchor holds, and its own line is the one named. The
  loader also refuses a key beside the same key with a leading `+`, in any mapping (`local_items`
  and `+local_items`), and so does the bot (`plusTwin`): the loader compares Python's `str()` of
  each key with the text keys before it, so `1` after `"+1"` clashes and `"+1"` after `1` does not,
  a null key is `None`, a float `1.0` (`pyFloatText`, Python's repr, so `1e+16` and `1e-05`) and a
  date `2001-01-31`. PyYAML resolves a plain `<<` to a merge and a plain `=` to a value tag,
  untagged or tagged with a bare `!` or `!!merge`, which the loader cannot build, so either is
  refused. Tagged `!!str` they are text to PyYAML; the package still merges at a key `<<` tagged
  so, which is refused for that. A value tagged with a bare `!` is typed as untagged by LibYAML
  (`! 1` is 1) and kept as text by the package, and `!!omap` or `!!pairs` is a list of pairs to
  PyYAML and a mapping or a list of mappings to the package: all three are refused. LibYAML and
  PyYAML refuse an anchor named twice, a list or a mapping used as a key, and an empty key without
  a `?` (`{: b}`; `implicitEmptyKey` looks back over any blanks for the `?`), all of which the
  package reads, so the bot refuses them too, in any part of the file. A parse error is reported
  with its line and a reason in words. An unclosed quote is named at the line it opens
  (`openedAt`), since the package notices it only at the end of the file, and so is a bracket left
  open inside the file's mappings, which the package notices (as `BAD_INDENT`, "Flow sequence in
  block collection must be sufficiently indented and end with a ]") at the next line not indented
  past the bracket's key. An explicit tag the package does not resolve (`!!float 16`) is "a !tag
  the bot does not read".
  Empty documents (a stray `---`, or `--- ~`) are skipped, as Archipelago skips them; a second
  real document is refused. A date is never copied: one in a setting the bot would copy is
  refused, and so is a date or binary data used as a key there.
- **Writing a copied value back.** A float is written as Python's `str()` writes it, with a
  decimal point PyYAML needs (`1.0e+16`), and `.nan`, `.inf` and `-.inf` as YAML spells them, so a
  float stays a float and a float key after `"+1"` stays `1.0`. A key longer than 1,000 characters
  as written (`KEY_MAX`, quotes and escapes included, an emoji counting as two in the package's
  units) is refused, since LibYAML reads a key without a `?` of at most 1,024, and the package
  refuses one longer in its own units when the list comes back.
- **The top level** may hold only `name`, `description`, `game`, `requires` and `Plex Media`: one
  player per file. `game` has to be `Plex Media`, and it is checked before the other keys, since
  another game's file always has that game's own settings at the top too. `triggers` at the top
  get their own refusal, which says to move them under `Plex Media`, and `linked_options` one that
  says to take them out. A weighted `game` or `name` is read as `get_choice` rolls it (`oneRoll`):
  one that can roll only one value is that value, and one that can roll more is refused. The `Plex
  Media` mapping has to be there, and the name passes `contracts.slotNameProblem` unless the command
  gives one. The new file writes its own `requires`, but keeps the file's `requires: plando`, text
  naming members of `PlandoOptions` (`none`, `items`, `connections`, `texts`, `bosses`), each part
  stripped as `from_option_string` strips it, with `str.strip()`'s spaces (`PY_STRIP`, U+001C to
  U+001F and U+0085 among them, U+FEFF not; `plandoParam`), so a host whose
  `plando_options` leave a module out still stops at it. A `requires` that Python reads as false
  (`0`, `''`, `[]`, `false`, `{}`) is skipped, as `roll_settings` skips it (`pyFalsy`).
- **Under `Plex Media:`**, `entries` are counted and dropped, `list_info` is dropped (its
  `discord` is kept as `listFor` while the slot keeps the name it was built under: its `slot`, or
  in a list from before it recorded one, the name in the file's first line, `# <label>: Plex Media
  list built <date> for <name>` (`BUILT_FOR`), else the file's name), and `account`,
  `accountId`, `discord` and `discordUserId`, in any case and with any `_` or `-`, are refused. A
  setting whose name starts with `+` or `-` is refused before anything else: `Generate.roll_settings`
  refuses such a key everywhere outside `triggers`, so one in the file, or the bot's copy of it,
  stops the whole seed (`triggerTagProblem`; `copiedSettings` refuses one too). Errors name a
  setting as the Options Creator shows it, then its key: "List: Episodes per Show
  (`list_max_episodes`)" (`settingName`, from `contracts.SETTING_NAMES`, which a test holds to
  `options.py`'s `display_name`s).
- **Weights** are read as Archipelago's `Generate.get_choice` rolls them (`rolls`): a mapping rolls
  the keys whose weight Python's `int()` makes above 0 (`"3"` is 3, `0.5` is 0, `" 2 "` is 2 but
  `"\ufeff2"` is refused), a list any of its items, and an empty mapping nothing, which reads as an
  empty value. `int()` of a text is `pyIntOfText`, used for ranges and timers too: the spaces
  `int()` takes around a number (`PY_INT_SPACE`: U+0085 among them, not U+001C to U+001F, which
  `str.strip()` takes and `int()` reads as characters, and not U+FEFF), `_` between digits, and
  decimal digits of any script, which Unicode keeps in runs of ten from 0 to 9 (`digitValue`). A
  mapping whose weights are all 0, an empty list and a weight `int()` cannot read are
  refused. A weight below 0 is refused too: `random.choices` rolls past one without a word. A
  mapping or list that can roll one choice only is that choice, so every block of a Launcher
  template is its one value.
- **Empty values** read as Archipelago reads the `None` it makes of them: a game option refuses
  one (and so does a weighted choice that can roll one), `list_preset` reads it as `none`, a text
  setting as no text, and a count, `list_max_episodes` or `list_unwatched` refuses it.
- **List settings** need one value: one that can roll more is refused with its fix ("List: Movies
  (`list_movies`) is random: set a number, the bot needs it to pick titles."), every such setting
  named in one reply, and so is `random` or a `random-…` text in any but the six text settings. A
  text setting is read as written, so a playlist named Random is that playlist: Archipelago never
  rolls a plain text option, the Options Creator gives one no Random?, and the command reads
  `playlist:Random` the same way. One written as a number is that number as Python's `str()` writes
  it (`pyFloatText`: `0.00001` is `1e-05`), and an int past 2^53 is refused for its quotes. Text
  settings go through the command's own checks.
- **Game options.** One with a plain value becomes its builder param, read the way its
  Archipelago class reads it: a Toggle's words in any case but untrimmed, and numbers through
  `int()` (`0.5` is off), a Choice by name or by number, a Range's `default`, `high`, `low` and
  booleans, where a timer or `songs_per_unlock` takes false (an unquoted `off`, `no` or `false`,
  or the text `false`) as 0 whatever its default, as the world's `OffRange` does (`OFF_OPTIONS`
  holds the five). A float is refused by a Range or a Choice. A value Archipelago would refuse is
  refused, naming the setting, and so is any choice a weighted or listed option can roll that
  Archipelago would refuse ("Goal Percent (`goal_percent`) can roll `150`: it must be a whole
  number from 1 to 100."). A random value the bot reads (`random`, `random-low`, `random-middle`,
  `random-high`, a `random-range-…` inside the option's own range, and for a Toggle only the exact
  lowercase `random`), or a mapping or list that can roll more than one value, is kept verbatim in
  `passthrough`, listed in `random`, and planned with the option's default; the finished file's
  header names it with the value the plan used. `songs_per_unlock` is the one game option refused
  instead, as a list setting is ("World 0.4.0: songs per unlock" below). Archipelago reads a few
  more `random-range-` spellings, which the bot refuses as ones it does not read. Every other key
  (`progression_balancing`, `accessibility`, `local_items`, `start_inventory`, `triggers` and the
  rest) goes into `passthrough` verbatim, in file order. The copied lines may take 32 KB in the new
  file (`COPY_MAX_BYTES`), counted while each value is written, so a few aliased lines cannot grow
  into a reply of megabytes.
- **Settings a trigger checks** (`triggerChecked`): `Generate.roll_triggers` compares the value a
  setting has in the file with the trigger's `option_result`, so a game option or list setting
  that a trigger under `Plex Media` with `option_category: Plex Media` names (any name a weighted
  `option_name` can roll: `random.choices` never lands on a weight of 0 or below) goes into
  `asWritten` with the file's own value. The plan and the picks still use the value the bot read,
  and `renderYaml` writes the file's value in that setting's place, as `copiedLine` writes a copied
  one, so `'off'` stays `"off"` where the bot would write 0. A trigger on a setting the file leaves
  out is refused, since Archipelago then reads `None` there. A typed option replaces the file's
  value, unless it reads the same (`typedReadsAsFile`), and then the file's spelling stays.
- **Triggers refused** (`triggerChecked`, by the trigger's number): what `roll_triggers` refuses on
  every roll, which is a `triggers` value it cannot iterate (an empty one passes), an item that is
  not a mapping, an `option_category` Python reads as true that names no mapping in the finished
  file (it holds `Plex Media` and `requires`), and an `option_name` that cannot roll (an empty
  list, a weight `int()` cannot read, or weights summing to 0 or less); a trigger without a
  category on `description` or `requires`, which the bot writes itself; a trigger whose options set
  a list setting, `songs_per_unlock`, `entries` or `list_info` under `Plex Media` (keys stripped
  of their `+` and `-` as `update_weights` strips them), which the picks would not follow; and a
  game option a trigger sets plainly to a value `fileOption` refuses. What Archipelago reads only
  when a trigger fires (`percentage`, `option_result`, a malformed `options`) is left to it.
- **A timer kept random** could roll as low as 1 minute, and a trigger may set one lower, so the
  build plans the list again at each random timer's lowest roll above 0 and at the lowest value a
  trigger's options set under `Plex Media` (`triggerTimers`, whatever the trigger compares and
  whether or not it fires; a `-` key only takes choices away), with `lowestRoll` over the weighted
  choices, the list or the range. Past 60,000 locations (the world's table, `MAX_CHECKS`) it is refused, naming the lowest
  `random-range-…` that fits, or the lowest value the trigger should set (`randomTimerProblem`).
  Two or more such timers are also tried at their lowest together.
- **A Trap Percentage kept random, or set by a trigger,** is planned at its default (0), and a
  trigger's value not at all, while Archipelago rolls it, and with no weight able to pick a trap
  the world's `OptionError` stops the whole multiworld. So `randomTrapProblem` refuses the file
  when no Trap Weight can roll above 0 (its plain value, its `highestRoll` when kept random, and
  any value a trigger sets) and a possible roll of `trap_percentage` makes a trap due among the
  list's `F` filler places (`floor(F * pct / 100) >= 1`): "Trap Percentage (`trap_percentage`) is
  random in your file while every Trap Weight is 0: a roll of 15 or more makes a trap due among
  the list's 7 filler items with no trap to pick, and that stops the whole multiworld from
  generating. Set a Trap Weight above 0, or Trap Percentage to 0.", or "A trigger in your file
  sets Trap Percentage (`trap_percentage`) while every Trap Weight is 0: at 20 a trap is due …".
  While every Trap Weight in the file is 0, `plannedOptions` plans each weight a trigger may set
  above 0 at the highest it can set, for the build, the file's header (`renderYaml`) and
  `randomTimerProblem`'s trial plans: the reply's "Items: …" line and the header count those
  traps, while the file keeps its own weights and the trigger. A fixed Trap Percentage is then
  judged by `randomTrapProblem`, as a random one is. A plain value above 0 with every weight 0 and
  no trigger that may set one above 0 is the plan's own error ("trap_percentage 50 makes 34 of the
  list's 69 filler items traps, but every trap weight is 0 (a trap weight above 0, or
  trap_percentage 0, would help)"). **Accepted gaps:** one weight that can roll above 0 passes the
  check, so a file whose random Trap Weights could all roll 0 together is taken, and so is a fixed
  `trap_percentage` above 0 with every weight random; such a seed stops generating only on a roll
  of 0 for every weight while a trap is due. A weight a trigger may set above 0 counts as one that
  can roll above 0 even when the trigger may not fire (its condition can roll otherwise), for a
  fixed Trap Percentage as for a random one: such a file is taken, and its seed stops the whole
  multiworld from generating only when the trigger does not fire while a trap is due.
- **Counts.** A count at `preset` (or -1) takes `PRESETS[list_preset][kind]`: 0 for a kind the
  preset leaves out, and 0 under `none`. All four are passed as numbers, so the command's no-preset
  default (15 movies) never applies to a file. A file whose counts are all 0 and that names no
  titles, playlist or collection is refused: "Your list settings pick nothing: choose a preset, set
  a count, or name titles, a playlist or a collection."
- **Overrides.** The command's options replace the file's, the name included. A typed `preset`
  re-resolves the counts the file left at preset, and a typed game option takes the file's random
  one out of `passthrough` and out of the warning. The name and pick-something checks run after the
  overrides, so a typed name rescues a file whose name the bot refuses.
- **Lists from before 0.2.0.** A file with `entries` or `list_info` and no `list_*` key came from
  the 0.1.0 bot, which saved no list settings, and the defaults would quietly turn it into 15
  movies. It is refused ("This list comes from an older version of the bot, which did not save
  what to pick: …") unless the command gives a preset, a count, titles, a playlist or a collection,
  and then the typed options decide, as without a file. Its `list_info` label carries over unless
  it is just `<name>'s list` for the name it was built under, or over 100 characters.
- **The entries are counted and cut before parsing.** After a two-space `entries:` line (a
  comment may follow it), the block is every line that is blank, a comment, an item (`- ` at one
  indent of 2 or more: four in the bot's own layout, two as other YAML tools write a sequence) or
  indented past the items, as an entry written out over several lines is (`withoutEntries`). The
  bot counts the items and parses the file without the block. Measured on a 337 KB file of 2,000
  entries: 300 to 410 ms of main thread, which voice playback shares, parsed whole, and 2.6 ms with
  the block cut, once the module was warm. A line at a setting's indent after the block is kept,
  and a reply names a line after the cut by its number in the file (`parsePlayerFile`'s `shift`).
  Any other layout is parsed whole, and so is a block past 2,000 items (`LIMITS.maxEntries`, more
  than any list holds) or 32,000 lines. Either way the text that is parsed may run to 64 K UTF-16
  units (`SETTINGS_MAX`; 64 K of small values holds the main thread for about a quarter of a
  second), and a longer one is refused before parsing. Before that cap, the whole file gets one
  regex pass for a refused character and one for the entries line, the lines after it are checked
  without splitting the file, and lone CRs are turned into line breaks only in what is parsed. An
  8 MB file of line breaks, which took 0.5 to 1.5 s of main thread when the file was split into
  lines first, and one of a million entry lines, which took 100 to 150 ms when every line was
  counted, are refused in about 10 ms, as fast as the fullest list the bot writes is read. The cut
  also takes a line `  entries:` inside a quoted text that runs over lines, which LibYAML reads on,
  and the file is then refused; neither the Options Creator nor the bot writes one.

**Writing it back.** `validateParams` records `p.list`, the list settings the titles were picked
with, and `renderYaml` writes them after the 29 game options in every file the bot builds,
with a file or without: `list_preset` by name, each count as a number or `preset`, the texts as
JSON strings, `list_unwatched` as true or false, `list_max_episodes`, and `list_label` empty unless
a label was given, so a copy under another name gets its own. A count equal to what the active
preset gives is written as `preset`, also when it was given as a number, so it follows a preset
given later. Built from options alone, counts, titles, a playlist or a collection given without
`preset:` record `list_preset: none`. The `passthrough` keys come next, each value as one line of
JSON flow, with a random game option in that option's own place among the 29. A key stays
plain when it is an identifier YAML 1.1 does not read as a boolean or null, and is quoted
otherwise. A setting in `asWritten` is written as its copied line in its own place, among the
game options or the list settings. `requires` gains `plando:` after `version:` when the file asked
for one. Then `list_info`, which also records the `slot` the list was built under, and `entries`,
as before. A passthrough key may never be `entries`, `list_info` or a `list_*` key, nor one also in
`asWritten`. `build()` and `apworld/tests/fill_creator.js` hand `renderYaml` the same fields
through `listDoc`. `flowValue` refuses what it cannot write back exactly (a date, a set, binary
data, an integer past 2^53, a lone surrogate, nesting past 32 levels, a list or a mapping used as
a key) and writes DEL, the C1 controls (NEL among them), U+2028, U+2029, U+FEFF, U+FFFE and U+FFFF
as escapes. **Attaching a file the bot wrote rebuilds a fresh list from its recorded settings**,
and the reply says how many titles it replaced.

**The command** (`commands/apmedia.js/yaml.js`). The slash form's `file` is an `ATTACHMENT` option
with `omitFromQuery`, read through `options.getAttachment`; the prefix form takes the message's
first attachment named `.yaml` or `.yml`, else its first `.txt` or text attachment
(`common.attachmentOf`), so a screenshot or a pasted note beside it is left alone. A player YAML
pasted into the message text itself, which Discord keeps as text under 2,000 characters
(`PASTED_YAML`: a line break and a `name:`, `game:`, `description:`, `requires:` or `Plex Media:`
line, in a code block or not), gets a reply asking for the file instead of a key=value error that
echoes it. `name` is no longer required in the slash spec, and the
command asks for one only when no file comes with it. `readAttachment` fetches only `https` URLs
on `cdn.discordapp.com` or `media.discordapp.net`, refuses an attachment over 8 MB
(`FILE_MAX_BYTES`, equal to `REPLY_FILE_MAX`, so any list the bot sent can be attached again) by
its stated size before fetching and again by `Content-Length` and a streamed cap, aborts after
15 s, refuses redirects, decodes strictly as UTF-8 and drops a byte order mark. The `for:` owner
gate runs before the download, and the download runs inside the one-build-per-person limit. The
account and the Discord id always come from the bot. A file whose `list_info` names another
Discord id, read under the slot it was built under (`listFor`), is refused before the build: a
fresh pick would read the caller's Plex history and stamp the caller's id on that person's slot.
The owner adds `for:` for them; anyone may give the list a new name, typed or in the file's
`name:` line. The owner's own list given to someone else with `for:` is refused with "This is
your own list.", and a new name builds it for them. The reply adds "📄 Settings from `<file>`",
with "the options you typed replace the file's" when any were typed, a ♻️ line with how many of
the file's titles a fresh pick replaced when it had any, and one ⚠️ line naming the game options
left random by their Creator names and keys, with their defaults: the first six (`RANDOM_SHOWN`),
then "; and N more", since a file can leave 28 of the 29 random, all but `songs_per_unlock`. The
summary's first lines (`summaryHead`) are the counts, how a music playlist went on when the list
has one (`playlistText`), the start and the goal, and "Items: …", the Fast Forwards, Remote
Controls, traps (by name) and snacks the plan deals (`itemsText`). A list built while the
person's account link waits for consent says that nothing they watched is known yet. The ⚠️ random
line, warnings and misses go between the summary and the two closing lines, and `fitLines` keeps
the whole reply within Discord's 2,000 characters by leaving out a line too long to fit and
counting the lines it leaves out ("… and 6 more lines not shown."), so the next step and the line
about the public tracker are never clipped. The "Nearest matches taken" warning names pairs up to
10 and about 900 characters (`LOOSE_CHARS`). A list the filters leave empty is refused with the
warnings that say which filter emptied it and the first ten titles not found (`MISSES_SHOWN`), and
the account fix says when a link waits for the player's consent, with the `unwatched` option
spelled as the path takes it. Text from a file or the library reaches a warning through
`common.esc`, which escapes Markdown and masked links and turns `@everyone`/`@here` and the `<` of
a mention, a channel (`<#`), a command (`</`), a timestamp (`<t:`) or a custom emoji (`<:`, `<a:`)
into text. A refusal goes out as written, so the library's playlist and collection names it lists
are code spans. A finished YAML over 8 MB (`REPLY_FILE_MAX`), with a file or without, is refused
instead of sent.

**The `yaml` dependency.** `package.json` pins `"yaml": "2.9.1"`, which has no dependencies and no
install scripts. `npm install --package-lock-only` re-resolved the stale `package-lock.json`, 617
lines added and 500 removed by `git diff --numstat` against the committed lock, so only yaml's own
three entries (20 lines) went into it. The package is loaded on first use, so the bot starts
without it; a file build then answers "The bot cannot read YAML files yet: the owner has to
install its yaml package (2.9.1).", and builds from the command's options keep working. The
message names no install command, since a full `npm install` re-resolves the stale lock
(BUGTESTING's "Environment landmines").

**The version bump.** `world_version` went from 0.1.0 to 0.2.0 in `archipelago.json`,
`constants.WORLD_VERSION` and `contracts.WORLD_VERSION`; `test/apworldBuild.test.js` holds the
built file's manifest to the contract. `BUILDER_VERSION` and the slot_data schema stay 1, since
nothing an id or a name is derived from changed, and the two goldens changed only their
`world_version` line. From then every YAML the bot wrote carried `Plex Media: 0.2.0` under
`requires: game:`, which a 0.1.0 install refuses. A seed generated under 0.1.0 rebuilds under
0.2.0 with the same ids and names; its rebuilt slot_data says 0.2.0, which no code compares.

World 0.3.0 (2026-11-13) went the same way: `world_version` 0.3.0 in `archipelago.json`,
`constants.WORLD_VERSION`, `contracts.WORLD_VERSION` and `test_generate.py`'s `WORLD_VERSION`,
with the bot's written `requires` pinned in `test/apMediaYaml.test.js`. Item ids were only
appended, so `BUILDER_VERSION` and the slot_data schema stay 1 and the slot_data keys are
additive. A YAML written for 0.2.0 has none of the thirteen new options and gets their defaults:
2 Fast Forwards and 1 Remote Control where the room allows, snacks for the other filler, no
traps. A seed generated under 0.2.0 rebuilds the same under 0.3.0, since the item options move no
id, name or location (`test_the_item_options_move_no_id_name_or_location`). From then every YAML
the bot wrote carried `Plex Media: 0.3.0`.

World 0.4.0 (2026-11-14) went the same way, `world_version` 0.4.0 in the same four places. Unit
keys were only added, so `BUILDER_VERSION` and the slot_data schema stay 1: a list without
`songs_per_unlock` keeps every key, id and name it had, and the two goldens changed only
`world_version` and the new key, at 0. From then every YAML the bot wrote carried
`Plex Media: 0.4.0`, so the generating PC needed 0.4.0 before any of them was generated, and the
`!ap next` worker rebuilt older seeds with it.

World 0.4.1 (2026-12-09) went the same way, `world_version` 0.4.1 in the same four places and in
`test_creator.py`, with the written `requires` pinned in `test/apMediaYaml.test.js`. Its first step
froze 0.4.0's plans before any world module changed: `apworld/tests/freeze_plans.py`, pure Python,
wrote `apworld/tests/fixtures/world_0_4_0_plans.json` from the untouched modules (nine seeds, two of
them with excluded mains dealt through `exclude_main` as `make_room_for_exclusions` deals them), and
`test_lists_without_the_0_5_0_options_plan_exactly_as_world_0_4_0_did` holds every list without the
0.4.1 options to it, once `strip_world5` has asserted and popped the new summary keys (`BP`,
`stages` and `S_books` at 0, no entry row with `stages`) and the new slot_data keys
(`book_series_order` false, `book_progress` null). The test, `strip_world5`, `OPTIONS_0_5`,
`J_WorldFive` and `slot_data_world5.json` keep the names wave 5's plan gave them and hold only the
releases so far. The script already holds the six seeds 0.4.2's first step freezes with 0.4.1's
modules (`seeds_0_4_1`: series order with Book Progress at 2 stages, Book Progress at 10 stages with
checkpoints open to anything and at 20, books short of room with excluded finishes, a series whose
excluded finish takes its Book Progress, and a saved-playlist entry at 3 songs per unlock), counts
Book Progress again after a seed's exclusions as `stage_generate_early` does, and refuses to write
`world_0_4_1_plans.json` until `RELEASES` names 0.4.1's deploy commit. Released fields keep their
places and new ones append in ship order: the four new fields come after `list_info` in
`PlexMediaOptions` and the new options after `songs_per_unlock` in `OPTIONS`, since Generate rolls
random options in field order and the `!ap next` worker generates an old seed again (A1 pins 0.4.0's
order and the four after it). **Every YAML the bot writes now carries `Plex Media: 0.4.1`**, so a PC
with 0.4.0 refuses it, and once a 0.4.1 seed holds a Book Progress the bot is not rolled back below
0.4.1: an older bot counts the item as an unlock and sends every stage at once. A world or
apworld-text fix after a deploy takes the next number, and each later release freezes the plans of
the one before it first.

**World 0.4.0: songs per unlock.** `songs_per_unlock` (`SongsPerUnlock`, 0 to 15, `off` being 0)
cuts each music playlist on the list into parts of that many songs, and every part of one playlist
shares one unit, keyed `mix-songs{N}|<pl>` (`plan.unit_key`, `contracts.unitKey`); at 0 each part
stays a unit of its own, keyed by its entry (`mix|pl:<pl>:<part>`). `plan.py` `_playlists`, and
its twin `apMediaPlan.js` `mixSteps`, sort a unit's parts by part number, make each part's place
its step, and give the unit as many steps as parts with the prefix `0..n`, so copy n opens part n.
A part holding more tracks than `songs_per_unlock` is a `PlanError` at the first such part in part
order, which generation turns into an `OptionError` naming the player, and the twin throws the
same text: "entry 1 (Road Trip Part 1) holds 3 tracks, more than songs_per_unlock 1 (the YAML
attached to /apmedia yaml again, which cuts the playlist at 1, or songs_per_unlock 0 would help)".
Only a hand edit makes one, since the bot cuts the parts at the number it writes, and a part
shorter than the number is never refused, as a playlist's last part often is. The unit is named
`<playlist>: Next N Songs`, or `Next Song` at 1 (`naming.unit_name`, which now takes the unit's
step count from the registry, read from the first list that names the unit). `playlist_title`
strips " Part <k>" from the first listed part's title only when the playlist has several parts,
so one that fits in a single part keeps a title of its own that ends that way ("Summer Part 1:
Next 3 Songs"). A clash tags the unit with the playlist's rating key alone, while its parts'
locations keep `<pl>:<part>`, so the bot's hint matching (`entryTags`) is unchanged. The four
timers' class, `TimesanityTimer`, became `OffRange`, which `SongsPerUnlock` shares, so an unquoted
`off`, read as false, is 0 there too. `MAX_COPIES`'s refusal names a list built again at a higher
`songs_per_unlock`.

**The default stays 0** in `constants.OPTIONS` and `contracts.OPTIONS`: a YAML without the key then
plans as world 0.3.0 did, and the `!ap next` worker rebuilds every seed made before 0.4.0 with this
apworld. `test_pure.py`'s `test_lists_without_songs_per_unlock_plan_exactly_as_world_0_3_0_did`
holds it to `apworld/tests/fixtures/world_0_3_0_plans.json`, written by the world modules of
986cd74 before any 0.4.0 edit: 5 seeds' plans, ids, names, data package and slot_data, kept as
sha256 digests (17 KB, where the plain JSON was 121 KB).

**The bot's side** (`helpers/apMediaYaml.js`). `readPlayerYaml` refuses a random or weighted
`songs_per_unlock` through the list settings' path (`RandomListSetting`), with words that hold with
or without a playlist: "Songs per Unlock (`songs_per_unlock`) is random: set a number or off, the
bot cuts a music playlist at it when it writes the list." Beside random list settings the one reply
ends "the bot needs a value in each to build the list"; list settings alone keep "to pick titles".
A trigger that sets it, with or without `+` or `-`, gets the list settings' refusal, and one that
only checks it is taken and keeps the file's spelling (`asWritten`). `copiedSettings` refuses it
too, which covers a direct `build()` or `renderYaml` caller. `OFF_OPTIONS` holds the five ranges
whose 0 is named off, the four timers and `songs_per_unlock`: `off` reads as 0, typed or in a
file, and so does false in a file. A file without the key reads as 0, so a 0.3.0 file keeps its
parts, while `validateParams` gives a list built from params alone `NEW_LIST_SONGS` (3), and a
typed number replaces a file's. The builder cuts each playlist at the number (at 15 while it is 0),
drops a part of only tracks under 30 s and numbers the parts after it on, and keeps a playlist's
first `MAX_MIX_TRACKS` (600) tracks, reading up to `MIX_READ_MAX` (1,200) of an audio playlist,
since book parts drop out only after the read (a part of only short tracks is dropped after the 600
are kept). `summaryHead(summary)` gives the reply's first lines, each playlist's (`playlistText`)
after the counts, and `yaml.js` shows them as they are; it adds "⚠️ Songs per Unlock
(`songs_per_unlock`) cuts a music playlist into parts, and this list has none." only for a typed
number, since every list the bot writes holds the key. With a playlist cut at 1 to 14 songs, the
"too big for one slot" refusal says "raise the episodes or songs per unlock".

**Several playlists** (2026-11-15, from the owner's "The bot isn't registering every playlist I put
in"). The command log held three refused builds: `Human Music; Lofi A.M.; Boardwalk Bumps;`, the
same names split by commas, and `Human Music (audio, 486 items)`, the label the autocomplete shows
for a suggestion whose value is the rating key, which reached the builder as text. `playlist` took
one playlist, `findByName` matched no label, and each refusal listed `all.slice(0, 10)`, Plex's
first ten playlists, mostly smart and video ones, none of them a name the owner had typed. Now:

- `playlistsParam` splits the text at `;` as `titlesParam` does: each piece trimmed, an empty one
  dropped, a piece written twice kept once. More than `MAX_PLAYLIST_PIECES` (20) pieces, or a
  piece past 200 characters, is refused, in `validateParams` and, by the setting's Creator name, in
  `fileListValue` for `list_playlist`. In a text with no `;` each piece between its commas is held
  to the 200 instead, and the refusal for one past it ends "Several playlists are separated with
  `;`." `p.playlist` keeps the cleaned text, `p.playlists` the pieces. The cap of `MAX_PLAYLISTS`
  (10) waits for Plex, since a playlist written two ways counts once.
- `build()` reads the playlists once (`loadPlaylists(true)`) and finds every piece
  (`resolvePlaylists`) before the hand-picks are matched, so a miss costs one Plex request; the
  near-match notes wait in `playlistLoose` and follow the titles' in the reply, in the list's
  order. `findPlaylist`, a module function the autocomplete shares, tries the rating key, the name
  as written in any case, the name as `norm()` reads it (never when that reads as nothing), the
  autocomplete's label (`PLAYLIST_LABEL`: `<name> (audio|video|photo[, N items])`), stripped only
  once the whole piece names no playlist, the playlist of that name with the label's type and
  count first, then its type alone, since a smart playlist's count moves; and last a piece cut
  short, ending in "…" as a cut choice does (`cutPlaylists`), which names the one playlist whose
  `playlistLabel` starts with the rest in any case. `nearestPlaylist` adds the fuzzy rules
  `findByName` uses, on the name without its label, and never for a cut piece: "Rec…" read as the
  nearest name took Plex's first "Recently", Recently Added in place of the Recently Played picked.
  The names each lookup compares are worked out once per playlist read (`playlistKeys`, a
  `WeakMap`), since the autocomplete runs them for every choice at every key.
- A whole text that, its outer `;` and spaces dropped, names a playlist whose own name holds `;`
  exactly is that playlist (`wholePlaylist`), as a list written before several were taken names
  one; a name without `;` of its own (`Rock / Jazz`) never joins the pieces of `Rock; Jazz`.
- A text with no `;` that names no playlist exactly is split at its commas outside parentheses
  (`commaPieces`; a `)` with no `(` before it opens nothing), and read as those playlists only when
  each piece names one by its rating key, its name, its label or its cut label. A name with commas
  of its own is found whole first.
- The playlists found are kept once each by rating key, and more than 10 then is refused: "The
  playlist text names 11 playlists, and a list takes at most 10.", naming no option, since the
  text may come from the command or a file. An account is asked for before any is read when one
  is a video playlist and `unwatched` is on. Each is read and cut as a lone playlist was
  (`addPlaylist(pl)`): a music one into parts and a unit of its own (`mix-songs{N}|<pl>`), a
  video one into movies and episodes, each with its own caps and warnings.
- A piece that names nothing throws `missingPlaylists`: every such piece, then up to
  `PLAYLISTS_SUGGESTED` (5) playlists for each by bigram closeness of the `norm()` names without a
  label, at `SUGGEST_MIN` (0.35) or above and a music one first on a tie, or for a cut piece the
  playlists whose label it starts, a music one first and then in Plex's order. A line of them that
  would take the message past `MISSING_CHARS` (1,500 characters of a 2,000-character reply) is
  passed over and a shorter one after it still goes in, and the message ends "Several playlists
  are separated with `;`."
- `summary.playlists` (once `summary.playlist`) holds a cut per music playlist, and `summaryHead`
  gives the first `PLAYLIST_LINES` (5) a line each and counts the rest: "And 2 more playlists."
- `playlistsText` writes `list_playlist` as the names found, joined by `; `, and writes the rating
  key for a name that holds `;`, is all digits, runs past 200 characters, or matches another
  playlist's name lowercased or as `norm()` reads it, and every one as its rating key when the
  names together would be read whole as a playlist holding `;` (Rock and Roll beside `Rock; Roll`
  write `7001; 7002`), so a file attached again finds the same playlists. A caller without Plex
  (`apworld/tests/fill_creator.js`) writes `validateParams`' pieces joined by `; `. A YAML list in
  `list_titles` or `list_playlist`, which Archipelago reads as a random pick of one, is refused
  with "write it as one text, several names split by `;`".
- The slash autocomplete is `cachedPlaylistChoices(typed)`, `playlistChoices` over the cache. A
  pick puts the choice's name in the box and Discord sends its value, unless the player types on
  and the box's text is sent; the review of the first version found its names, the earlier pieces
  as typed plus a label cut at 100 characters, coming back as pieces the builder refused or read
  as the wrong playlist, two choices sharing a name, and nothing offered past the fourth pick. Now
  every name reads back to the playlists its value names. An earlier piece that `findPlaylist`
  resolves goes in the value as its rating key (`5109; 5002; 5001`, 10 of them within 100
  characters) and in the name by its name, else its label, else its rating key, whichever
  `findPlaylist` reads back to it (`earlierForm`); one it does not resolve stays as typed in both.
  `choiceName` shows the new playlist by its label, else its name, each only where it reads back
  to that playlist, and while neither fits turns the earlier names into rating keys from the first,
  one at a time; last it cuts the label short where `cutPlaylists` finds that playlist alone, and
  otherwise the choice is left out. A playlist an earlier piece names is not offered again, a
  value past 100 characters is left out, and after a `;` at the end the first choice is the text
  as it is (`5109; 5002; 5001` sent), so a player who presses Enter there keeps it. A `;` in a name
  is shown as `,` (`playlistName`), which `norm()` reads the same, so the box's text is not split
  there.

`test/apMediaPlaylists.test.js` builds the three texts the log shows refused, on a library with the
owner's first ten playlists in their order, and holds each rule above, with ten autocomplete picks
in a row each built by its name and by its value; `test/apMediaCommand.test.js` holds both command
forms, a file attached again, the autocomplete through the command and the option, help and key
texts.

**Known, and left.** No committed test generates with the 0.3.0 apworld and rebuilds with 0.4.0's
worker. One scratch run did (`B_Mixed` with 2 playlist parts, the C lists and ChecksFinder: 4 of 4
slots verified, 161 placements), and in the suite the goldens and the frozen plans stand for it. A
finished YAML hand-edited to a higher number is taken: each copy still opens one part as cut, and
only the unit's name says the higher number. At 1 song per unlock a 60-song playlist alone leaves
room for 3 useful items (60 tracks, 57 copies in the pool), and an `exclude_locations` naming more
of the list's own tracks than that can leave an excluded track without a filler of its own, as
`episodes_per_unlock: 1` can. Location names number a part's songs inside the part
(`Road Trip Part 17 #01 …`), and `/apmedia redeem`'s 25 autocomplete choices fill with parts on a
long playlist. A `songs_per_unlock` added by hand to a YAML that still requires 0.3.0 is only a
warning on a 0.3.0 install, and that seed gets whole parts.

**Known limits.** The Creator's Item & Location Options pickers offer the class tables' names,
`Unlock 1` to `Unlock 20000`, `Check 1` to `Check 60000`, the eighteen fixed items (Popcorn,
Nachos, Large Soda, Candy Bar, Hot Dog, Soft Pretzel, Ice Cream Sandwich, Wild Ticket, Fast
Forward, Remote Control, Book Progress, Buffering, Rights Expired, Commercial Break, Shuffle Mode,
Rewind,
Intermission and Slow Motion), the groups Snacks, Useful, Traps and Everything, and Everywhere,
because the real names exist only per seed ("Ids, names and the data package").
Everything and Everywhere translate to the slot's own units and locations, and a numbered name
stands for the seed's unit or location with that number. Another slot's unlock is dropped with a
warning, and so is a `Check j` that is not one of the slot's own locations; an `Unlock i` past the
seed's unlock count stops generation with an `OptionError` naming the player, the option and the
name (`_real_items` in `__init__.py`; scenario C pins all three). A Launcher template weights every
option with one choice above 0, which the bot reads as that choice, and its `Player{number}` name
is refused unless the file or the command gives another. The tests copy the Creator's rules from
its 0.6.8 build, so a later Archipelago could change them unnoticed until they are copied again.

### Lifecycle and health

**Boot.** On `clientReady`, after `startArchipelagoMonitor` and `bot.books.start()`, each in its own
try/catch, `app/music.js` calls `apMediaGame.start({ discord: client, bot })`. It keeps the client
and the bot even while `apMediaEnabled` is off, and binds `configStore.onChange` once per process
(see "Plex Media settings"). Running, it subscribes to `onWatchChange`, starts the watcher (with the
walk-out's `onSession` and `onEnd`), attaches voice (with `onCut`), books and the trap listeners
(`will play` and the book engine's changes), builds a
client for every `active` or `refused` binding, runs the start sweep (holds that ran out while it
was down end with their checks, a Slow Motion speed goes back or is handed to the runner again,
and the armed traps are tried), runs again each removal of Plex playlists that Plex refused
(`plexLists.removing`), which also clears a mark with no list left, starts the minute tick (the trap
check, then each polite exit's step, then the goals of released slots), releases held lines, warms
the playlist cache, and logs `Plex Media started.`.

**Stop and `!restart`.** `app/utils.js` `stop()` calls `apMediaGame.stop()` after the monitor's
detach and before `restartHandoff.endAll`: the watcher, the voice and book listeners and every game
client stop, the trap timers and the Plex playlists' timers go, the trap runner's `stop()` lifts its
pauses (never one someone made under them) and takes its queued clips off without a line, the
walk-outs waiting out their grace, the notes of the bot's own Plex stops, the sessions whose end
came, the voice deaths and `linkSeen` go, the run generation moves on, so an end the halt overtook,
or a received death that came before it, waiting for Plex or on its person's chain, acts in no later
run, the Plex control's `stop()` lifts the pauses it made on Plex players, a pause whose command PMS
has answered among them while its read-back is still to come, and lines not yet posted are held.
`apMediaGame.stop()` returns a promise that settles once those lifting plays have answered
or met the 3 s Companion timeout each is sent with, at once with nothing to lift, and never rejects;
`stop()` hands it back, and the `SIGINT` and `SIGTERM` handler (Ctrl+C, or `scripts/stop-bot.ps1`,
which asks over the single-instance pipe and stops the process outright after 10 s) waits for it,
3 s at most (`QUIT_WAIT_MS`), then 500 ms more (`EXIT_DELAY_MS`), with nothing to lift too, before
`process.exit(0)`, so a quit exits within 3.5 s; `!restart` and the login retry leave it alone. An
exit straight after a lifting play's fetch aborted on Windows on the libuv assertion `loginFailed`'s
comment describes, with 0xC0000409 instead of 0, in 26 quits of 26 measured on 2026-12-09. A 100 ms
wait still let 2 quits of 438 abort, and 3 of 100 with six quitting at once; with 500 ms (owner,
2026-12-09) 595 quits of 595 exited with 0, 200 of them with six at once; the 520 timed exited
515 to 635 ms after the quit. The full suite's load is not measured at 500 ms. The received deaths'
windows and chains live in `deathsByPerson` and the TrapLink gaps in the runtimes, all of which a
`!restart` keeps.
Holds, armed traps, a Slow Motion speed and a polite exit live on the binding and come back with the
next start, and so do the Plex playlists' ids. Turning `apMediaEnabled` off halts the same way,
after `speedsBackForOff` has put the Slow Motion speeds still pending back. `bot.books.shutdown()`
runs first in `stop()`, and `apMediaBooks`' detach delivers the steps the engine closed during it,
so on a `!restart`, which keeps the process, listening up to the shutdown is still credited: banked
provisionally, since the game clients are gone by the time it lands, and announced at the slot's
first `items` after the restart. `!restart` then runs `start()` again in the same process. Bindings
live in the store, and the slot indexes, the watcher and the announcement buffers in module memory,
so all of that survives; each game client reconnects, its join and leave lines hidden by the tag.
Held lines go out through the next Discord client if it comes within 5 minutes (`HOLD_MS`), at most
200 per channel; older ones are dropped with a warning.

**Health** (`helpers/healthCheck.js` `checkApMedia()` → `apMediaGame.health()`, shown as
`ApMedia:` by `!diag` and the 15-minute check):

| Status | Detail |
| ------ | ------ |
| `disabled` | `apMediaEnabled is off (/config → AP Media)` |
| `missing` | `needs the Archipelago monitor (archipelagoEnabled is off): Plex Media slots connect through its watches` |
| `error` | one or more of `failed to start: …`, `2 slots refused (ZackPlex: InvalidGame, FriendPlex: InvalidSlot)`, `1 slot lost its watch (FriendPlex)` (`2 slots lost their watch (…)`) and `the Plex history read failed 3 times in a row (…)`, joined by `; `. At most 5 slots are named, then `and N more`, and each name and reason is cut to 60 characters with any backtick made a quote: slot names are the players' and reasons the room's, and `!diag` shows the detail to anyone inside one code block. |
| `ok` | `2 slots, 2 connected, Plex history read 4m ago`. The last part reads `no linked accounts` while the poll has no consented account to read, and earlier failures are then not counted, or `Plex history not read yet`; before the first start the detail is `2 slots, waiting to start` |

With `error`, `health()` also returns `problems: [{key, text}]`, which the health monitor logs and
DMs for each key the last check did not have, along with any status change. The keys are `start`
("Plex Media failed to start"), `refused:<binding key>:<reason>` ("`ZackPlex` refused by its room
(`InvalidGame`)"), `orphaned:<binding key>` ("`FriendPlex` lost watch #3") and `history` ("the Plex
history read keeps failing"). A key carries no count and no time: a slot refused for another reason
is a new problem, and a fourth failed read is not. Stale slots are counted in the detail
(`; 1 stale` after an error's problems, `, 1 stale` after `connected` in a running `ok` detail) and
have no key.

An `error` or `ok` detail also ends with `; <note>` when the install at `archipelagoInstallDir`
holds no `plex_media.apworld`, or one that is not the bot's build (`apworldDetail()`, through the
`apworld` dep, `helpers/apworldBuild.js` by default):
`the installed plex_media.apworld is world 0.4.1 with 2 files that differ from the bot's`,
`... is world 0.4.0, the bot's is 0.4.1`, `... has no world version, the bot's is 0.4.1`,
`no plex_media.apworld is installed in Archipelago` or
`the installed plex_media.apworld cannot be read (EACCES)`, each followed by `: /apmedia apworld`.
The note never changes the status, so the health monitor sends no DM for it. A blank
`archipelagoInstallDir` adds nothing and reads nothing. The version and the error code come from the
installed file and from fs, so each goes through `plain()`, as `!diag` shows the detail inside one
code block. The first read builds the bot's apworld in memory once per process (`checkInstalled`'s
`cachedBuild`), and later reads compare again only when the installed file's size or modification
time changed. `test/apMediaGameApworld.test.js` covers each note.

**Command log.** `apmedia-credit` (`{slot, source, title, sent, held, banked, staged}`, `source`
also `fastforward`, `staged` the banked checks of an open audiobook that wait for their stage) for
each credit that sent, held or banked something, `apmedia-refused`
(`{slot, watchId, reason}`), `apmedia-reconnected` (`{slot, watchId, from, sent}`, `from` the state
`/apmedia retry` found, or `refused`), `apmedia-stale` and `apmedia-orphaned` (`{slot, watchId}`),
`apmedia-goal` (`{slot, done, goal}`) the first time a slot's goal goes out, `apmedia-trap`
(`{slot, trap, from, outcome}`, `outcome` being `hit`, `armed`, `blocked`, `dodged` or
`fizzled`; a trap that waited is logged `armed`, then again as `hit`, `blocked` or `fizzled`),
`apmedia-fastforward` (`{slot, title, sent, held, banked}`), `apmedia-snackbar`
(`{slot, buy, price}`), `apmedia-gap` (`{slot, title, fromMs, toMs, held}`) for each gap a 🚧
line tells, `apmedia-locked-play` (`{slot, titles, count, songs}`, at most 5 titles) for each 🔒
line and the locked shows of an episodes line, `apmedia-intro` (`{slot, title, fromMs, toMs}`) for
each episode a Skip Intro jump counted as heard, `apmedia-switch` (`{slot, name, on, by}`) for
each switch set, `apmedia-restored` (`{slot, pending, banked, held, heard}`, `heard` counting
titles) for each slot that picked up what an unlink kept, `apmedia-leave`
(`{slot, step, title?, sent?, held?}`, `step` being `start`, `title`, `stop` or `done`, and a
`title` step carrying the title's name and its sent and held checks) for each step of a polite
exit, and `apmedia-lists` (`{slot, watch, listen, outcome, code}`, `outcome` being `synced`,
`failed`, `held` or `removed`) for each answer of a Plex playlists sync. DeathLink, TrapLink and
Plex control add `apmedia-walkout` (`{slot, title, reachMs, durationMs, playedMs, outcome}`:
`armed`, `sent`, `gap` or `offline`, or why none was armed or went: `off`, `locked`, `done`,
`unknown`, `twin`, `short`, `finished`, `still`, with `bot: true` after a pause the bot made,
`resumed`, `autoplay` or `bot`), `apmedia-voicecut` (`{slot, title, cut, heardMs, outcome}`, one per
candidate slot: `sent`, `twin`, `gap`, `offline`, `off`, `unknown`, `locked`, `done`, `paused`,
`finished` or `hitster`), `apmedia-death` (`{slot, direction, from, outcome, what}`: out, `sent`
with `what` `walkout`, `skip`, `stop` or `kick`; in, `applied` with `what` listing `plex-stop`,
`plex-pause`, `voice` and `book`, or `nothing`, `cooldown` (inside the person's window in that
room), `seen`, `own` or `off`, the last also for a death whose Plex part a stop or `!restart`
overtook, and for one that came before either and waited on its person's chain; `from` is the
sender, cut to 100),
`apmedia-traplink` (`{slot, direction, trap, name, from, outcome}`: out, `sent`, `linkgap` or
`offline`; in, `armed`, `held` or `blocked`, or the drop, `switch`, `uncredited`, `duplicate`,
`undecided`, `seen`, `off`, `gap`, `voice` or `full`) and `apmedia-plex`
(`{slot, action, product, outcome, code}`: a Plex trap's kind with `applied` or the control's
reason, `stop` with `stopped` or `failed`, `pause` with `paused` or `failed`). Its bot-log lines
start with `Plex Media`, and the waiting-on scout logs only its count there. The command log writes
`[waiting-on marks not logged]` in place of each reply line that shows a mark (a line holding 🔑 and
` key item`, in content and in embed titles and descriptions), since the day files keep a slash
command's first reply and every page turn with no end date and the scout is kept in memory only.
`app/bot.js` writes `track-locked` (`{count, songs, slots, playlists}`), one per stretch of locked
songs skipped in voice, beside one bot-log line holding the stretch's channel line, and
`voice-close` (`{reason, closeCode, runChannelId, botChannelId, cut}`) at a music player's Idle
whose connection reads Disconnected ("DeathLink and TrapLink").

### Files and stores

| File | Role |
| ---- | ---- |
| `data/apmedia_slots.json` | Bindings, with their `pending`, `banked` and `held` checks, a strict slot's `heard` ranges, the `told` marks of the 🚧 and 🔒 lines ("Gap lines and locked lines"), the slot's `switches`, the item cursor, holds, armed traps (a trap that came in through TrapLink keeps that mark and its name), Slow Motion restore and items spent and bought ("Items and traps"), the checks the slot earned itself (`own`, `ownNoted`, and `ownSeed` and `ownAt`, the seed and the last credit `own` is in step with: "Own checks and collected titles"), a polite exit under way (`leave`, with the seed it started on) and the ids of its Plex playlists (`plexLists`). Durable (fsync before the rename, an hourly `.bak`), since those checks exist nowhere else once their history row is marked seen. Compact JSON. Overridable with `PLEXBOT_APMEDIA_SLOTS_FILE`. |
| `data/apmedia_accounts.json` | Plex account links and consent, by Discord user id. Durable, with a `.bak`. Overridable with `PLEXBOT_APMEDIA_ACCOUNTS_FILE`. |
| `data/apmedia_marks.json` | Per Plex account: the newest `viewedAt` read, and the history keys already seen inside the 7-day window. Removed when the account's last link goes. Not durable: a lost mark only re-reads history from the seed's start, and the dedupe makes that free. Overridable with `PLEXBOT_APMEDIA_MARKS_FILE`. |
| `data/apmedia_archive.json` | The progress an unlink kept ("Kept progress"), one record per seed, slot and Discord user, for 30 days and 20 records at most, each with the whole binding as it stood, `lastTarget` cleared, `creditedToS`, the last second of Plex history the slot had been credited through (null when none had reached it), and `seenKeys`, the history keys the poll had read by then (at most 10,000; null past that, or for a slot that had stopped counting). Durable, with a `.bak`, since a record exists nowhere else; a damaged file is moved aside as jsonStore does, and an unlink without keep still works. Compact JSON. Overridable with `PLEXBOT_APMEDIA_ARCHIVE_FILE`. |
| `data/archipelago/apmedia/<seed>/<slot>.json` | Each bound slot's slot_data, written once through a `.tmp` and a rename. Every path segment is the name's letters, digits, `_` and `-` (at most 32) plus the first 12 hex digits of its SHA-256, so no seed or slot name reaches outside the folder or meets another. A seed's folder goes when its last binding does. Overridable with `PLEXBOT_APMEDIA_CACHE_DIR`. |
| `dist/plex_media.apworld` | `npm run build:apworld`'s output. |

All of them are gitignored: `/data/apmedia_*.json` with its `.bak`, `.tmp` and `.corrupt-*`
companions, the cache with the rest of `data/archipelago/`, and `/dist/`. `.dockerignore` leaves
`dist/` and `apworld/tests/` out of the image and keeps `apworld/plex_media/`, which `/apmedia
apworld` packs at run time. No record keeps a field named like a password, token or secret, at any
depth, `lastTarget` keeps only whether the room has a password, and a kept record has no
`lastTarget` at all. Under the test runner each store
is memory-only unless its env var is set, the jsonStore rule, and so is the cache.

### Testing it

**`npm run test:apworld`** runs `py -3.13 -O -s -S -B apworld/tests/run.py`, the flags the frozen
build and the `!ap next` worker run with: `-O` because the install was compiled with `optimize=1`,
`-s -S` so nothing installed into that Python shadows what `library.zip` ships, `-B` so nothing is
compiled into `apworld/plex_media`. `test_pure.py` always runs: entries, the plan, the registry,
naming, slot_data, the data package and the rules, with no Archipelago imports, plus checks that
`constants.py` still mirrors `apMediaContracts.js` (list settings and presets included), that the
list settings move no id, name or slot_data, that `plan_cases.json` has not drifted, and that
`run.py` loads and runs every test file that holds scenarios. When
`C:\ProgramData\Archipelago` exists, `run.py` builds `dist/plex_media.apworld` with node and
`test_generate.py` generates real seeds with it, one at a time, through `ap_harness.py`, which
bootstraps the frozen install the way the worker does into a temp root (its own `host.yaml`,
`user_path` and `AP_TEST_WORLDS`) that `run.py` removes afterwards, since outputs embed
`host.yaml`'s server options; `test_e2e.py` and `test_creator.py` run after it in the same root.
Nothing is written into the install. The scenarios, picked with `--only` by the part of the class
name before its first underscore across the three files (`--only A` runs the two `A_` classes, and
neither `A0` nor `A1`):

- `A0`: Archipelago loaded the built file, which passes the Launcher's Install APWorld check; its
  game options and list settings match the tables, each timer and `songs_per_unlock` read an
  unquoted `off` as off, and no tooltip names an option by its YAML key.
- `A1`: the Options Creator's rules, copied from `OptionsCreator.py` and `optionscreator.kv` of
  the 0.6.8 build: the groups and a widget for every game option and list setting, with `entries`
  and `list_info` hidden; what an untouched form exports; the counts taken by name and by number;
  and a Creator export and the Launcher's own template, rolled through `Generate.roll_settings`,
  stopping at the "no titles yet" message and rolling once entries are added.
- `A`: two solo lists, the committed builder-1 fixture YAML and a list `helpers/apMediaYaml.js`'s
  `renderYaml` wrote, through `node -e`.
- `B`: every kind with every timer; its slot_data is the JavaScript side's golden file.
- `C`: two Plex lists sharing titles beside a ChecksFinder slot, generated again in a child process
  under another `PYTHONHASHSEED`, and rebuilt by the real `!ap next` worker, which must verify every
  slot.
- `D`: season mode, with checkpoints open to any item.
- `E`: 600 unlock copies solo at spoiler level 3, inside 90 s, and `E_PlaylistChain`: one 600-song
  playlist at 1 song per unlock, a single unit of 600 steps, the longest chain `/apmedia yaml` can
  write, through the fill, the spoiler playthrough and the `!ap next` worker, inside 120 s (3 to
  5 s in the runs so far, generation and worker together).
- `F`: two Plex lists naming one item link, which must generate with the link left empty, and the
  worker's rebuild and its `select_players`, which must keep only the seed's own YAMLs.
- `G` (`test_e2e.py`): the bot's side end to end. One list as `renderYaml` writes it is generated
  beside a ChecksFinder slot and hosted by MultiServer inside the test process on a free loopback
  port, the way its `main()` hosts a seed, minus the console and the save file. Then
  `apworld/tests/e2e_bot.test.js`, under `node --test` with every `PLEXBOT_*` variable removed,
  plays it with the real `apMediaGame`, `ApMediaClient`, `apMediaWatch` and `archipelagoMonitor`, a
  memory store, a fake Plex server and fake Discord, and reads the room's own record back over
  loopback. A history row of the open title must put exactly its watch and checkpoints into the
  room, the locked title's checks must stay banked until its unlock arrives through the multiworld,
  the room must record the goal, the relay must never post the game client's own join or leave,
  and nothing may land in `data/`.
- `H`, the list settings and the Options Creator. `H_ListSettingsIgnored` (`test_generate.py`)
  generates one list twice, once with all fourteen list settings changed, and requires the same
  seed. `H_CreatorFiles` (`test_creator.py`) makes three files with Archipelago's own
  `Utils.dump`, the way the Creator would export them: an untouched form, one with eight changes,
  and one whose texts are long enough for `Utils.dump` to wrap in each of its quoting styles. They
  must equal `apworld/tests/fixtures/options_creator_*.yaml` byte for byte on LF. Unfilled, the
  first two stop generation at the "no titles yet" message. `apworld/tests/fill_creator.js` fills them
  through the real `readPlayerYaml`, `validateParams` and `renderYaml`, with
  `builder1_mixed.yaml`'s titles where the Plex picks go, and the filled pair generates together:
  each slot_data holds those titles, every Creator setting reads in Archipelago as it did in the
  Creator's file (the random one rolled by Archipelago), the seed passes the checks below,
  regenerates identically under another `PYTHONHASHSEED`, and the `!ap next` worker rebuilds and
  verifies it. `apworld/tests/fixtures/launcher_template.yaml` is the Launcher's template as
  `Options.generate_yaml_templates` writes it, held byte for byte the same way; renamed and saved
  with a byte order mark and CRLF, it fills into a file `Generate.roll_settings` reads with every
  option at its default. Four hand edits the bot keeps (a float key after its `+` twin, a `+` key
  inside `triggers`, one weighted choice, CR CR LF line ends) fill into files Archipelago's loader
  reads the way it reads the edits. A trigger on the albums timer's `'off'` fires in the filled
  file as in the player's own under `Generate.roll_settings`, and a file whose `requires` asks for
  `plando: items` stops both files on a host without item plando and rolls the same
  `plando_items` in both with it.
- `I` (`I_PlaylistSongs`): world 0.4.0's songs per unlock, one playlist at 3 songs per unlock on
  one list beside the same playlist in whole parts on another. The first list's 4 parts share
  `Road Trip: Next 3 Songs` (4 steps, 1 at the start) and need their place in part order whatever
  the YAML order; the second list holds the same songs as one part with an unlock of its own,
  `Road Trip (playlist)`; and the first 3 songs are one location on both lists. A part longer than
  `songs_per_unlock` stops generation naming the player, and the worker rebuilds and verifies
  every slot.
- `J` (`J_WorldFive`): world 0.4.1's audiobook series order and Book Progress. Five Fan lists a
  series of three numbered books, out of number order, and a fourth with no number under
  `book_series_order`, beside a movie, a season, a playlist, an album and The Hobbit, with Book
  Progress at 4 stages; Plain Fan lists the movie, the season and the series' second book with both
  off; and ChecksFinder. The numbered books are one unit, `The Long Road: Next Book`, in number
  order, while the numberless book and Plain Fan's second book have units of their own, the second
  book's finish has one id on both lists, and only Five Fan's numbered books carry `se` and `sq`.
  Each series book fails one copy short of its step and passes at it with every Book Progress held;
  Five Fan's 3 Book Progress are placed as progression that skips balancing, none at the start,
  every book unit starts with one copy, and The Hobbit's checkpoints sit in stages 1, 2, 3 and 3.
  The seed is generated again under another `PYTHONHASHSEED`, the worker verifies every slot, and
  Five Fan's slot_data is the bot's second golden file.
- `L` (`L_BookProgress`): audiobooks in stages on two lists beside ChecksFinder. Stage Fan holds two
  movies, three audiobooks and a series of two at 5 stages under `book_series_order` and
  `starting_unlocks: 2`, with room for 4 Book Progress; Stage Two holds two audiobooks alone at 10
  stages under `checkpoint_items: anything`, with room for 2, so 3 stages. Each list's Book Progress
  is placed and none is at the start, every book unit starts with one copy, the series' second
  book's finish needs both its copy and every Book Progress, Stage Fan's goal fails with one Book
  Progress short, the seed is generated again under another `PYTHONHASHSEED`, and the worker
  verifies every slot and, given one Book Progress as `/send` hands it out, takes Stage Two's second
  stage into logic. `L_BookProgressExcluded`: Drop Fan, two audiobooks under
  `checkpoint_items: anything` whose two excluded finishes take their Book Progress from 2 to none,
  beside ChecksFinder: the seed has no Book Progress in its fixed items, package or Books group, the
  block is null, and the starting unlock is dealt as with the option off.

Every seed of A to F and of H to L must ship a data package of real names that passes the copy of
archipelago.gg's upload check, holding Book Progress, in its Books and Everything groups too,
exactly while one of the seed's lists holds one; let MultiServer resolve a title by name; keep every
slot_data id among its own slot's locations or starting items; place exactly the plan's useful
items, traps, snacks and Book Progress, no Book Progress at the start, and say so in slot_data, the
`book_progress` block and a book's three-value cp rows included; show titles in its spoiler; keep
the excluded checkpoints to filler, and no Book Progress on an excluded location of any game; give
each location its own unit's rule, at its step and its stage, the stage read from slot_data as the
bot reads it; and keep the goal counter in step through `collect` and `remove`, an audiobook
counting once every Book Progress is held. `--pure` stops after `test_pure.py`, and
`--update-golden` rewrites the golden files instead of comparing them: `builder1_mixed.expect.json`,
scenario B's slot_data, from world 0.4.1 scenario J's
(`test/fixtures/apmedia/slot_data_world5.json`) and the three Options Creator exports.
`make_plan_cases.py` regenerates `test/fixtures/apmedia/plan_cases.json`, which
`test/apMediaPlan.test.js` checks the JavaScript plan against. **A change to slot_data fails
`test_pure.py` on the `--update-golden` run that writes it**:
`SongsPerUnlockTest.test_the_bots_songs_fixture_is_what_the_world_writes` compares
`test/fixtures/apmedia/songsSlotData.js`, built from scenario B's slot_data, with what the world
writes, and `run.py` runs the pure tests before the goldens are rewritten. The next run passes; the
failure's own text says to rerun `--update-golden` when `slot_data_mixed.json` is behind. The full
run of 2026-11-14 counted 68 tests in `test_pure.py`, 105 in `test_generate.py`, 6 in `test_e2e.py`
and 21 in `test_creator.py`, all passing, in 41 s.

**The Node side** (`test/apMedia*.test.js`, `test/apworldBuild.test.js`). The orchestrator tests run
the real `apMediaGame` and the real `ApMediaClient` against `test/helpers/apMediaServer.js`, a
stand-in room built for game clients (Connect checks, `Connected` with its first `ReceivedItems`,
`Sync`, `LocationChecks` answered by `RoomUpdate`, `StatusUpdate`, and the `ConnectionRefused`
kinds), with the real store in memory, the real watcher, voice and books modules over fakes, a fake
monitor and fake Discord, and timers fired by hand. `test/fixtures/apmediaPlex/` is an invented
library in Plex's JSON shapes, string rating keys and late history rows included, served through a
fake fetch. Every store env var points at a temp path, as in every other test.

A player's own file has three test files. `test/apMediaYaml.test.js` reads files shaped like the
Creator's export (`test/fixtures/apmedia/creatorYaml.js`, held to the keys and order of the
fixture Archipelago wrote) and like the bot's own, through every refusal, PyYAML's scalars, the
spellings Archipelago reads, the command's overrides, the lists from before 0.2.0 and the copied
settings written back, beside the mirror tests above. `test/apMediaCreatorFile.test.js` pins
`readPlayerYaml`'s exact result for the three Creator fixtures, read from LF, from CRLF and with a
byte order mark, checks that `fill_creator.js` writes the header, setting lines and `list_info`
that `build()` writes for the same file, and reads each filled file back to the settings it came
from. `test/apMediaCommand.test.js` covers the attachment: the slash and prefix forms, the owner
gate and the one-build-per-person limit around the download, and the download's limits on mock
timers. These, and scenario H, need the `yaml` package in `node_modules`.

The items and traps have two test files. `test/apMediaGame.test.js`, in its "traps and useful
items" section (46 tests), plays them through the real game, game client and store against the
stand-in room, the items arriving from another world as a `ReceivedItems`, with the trap timers
fired by hand (`trapTimers`) and a book change's follow-up run at once (`trapDefer`). Thirty-nine
hand the game a recording stand-in for the runner through `trapRunner(opts)`, which keeps the
`onEnd` it is given so a test can send the runner's end notice. Seven let the game build the real
runner on the fake bot, whose book engine has the director's control rules. Six of them check
what it does to the listener's own book: a Rewind, a Remote Control on an Intermission, an
Intermission ending with the runner's words and staying paused while its listener is out of
voice, a slowed book at its own speed again the moment `apMediaEnabled` goes off, one whose new
session is still starting then put back at the next start, and a Rewind that waits out a Hitster
game with the busy line. The seventh turns each trap switch off while Plex is still reading a
Commercial Break's clip playlist for the music: the trap fizzles with that switch named, and no
clip is queued. `test/apMediaTraps.test.js` (44 tests) holds the runner itself: the real
`app/bot.js` with `@discordjs/voice` swapped in `require.cache`, as in `test/pauseState.test.js`,
for a FakePlayer that pauses as the real AudioPlayer does (`pause()` refuses anything but Playing,
`unpause()` anything but Paused, an unforced stop of a paused player waits for `unpause()`),
driven through the real `!pause`, `!resume`, `!seek`, `!skip`, `!stop` and `!loop` commands, books
on a fake director with the real one's control rules, a speed put back through the real
`helpers/bookmarks.js` in memory, and three tests against a real director cut down from
`test/apMediaBooks.test.js`, to hold the fake to it. The clock moves only when a test moves it.
On the world's side `test_pure.py` holds the appended ids, the pool, the trap split, the snack deal
and the groups, and scenario C generates a list with half its filler traps beside one whose
excluded tracks take room from its useful items.

Songs per unlock has its own files on both sides. `test_pure.py`'s `SongsPerUnlockTest` (10 tests)
plans playlists at 1, 3 and 15 songs, parts out of order, off as world 0.3.0 planned it, the
part-too-long refusal, the goal and the pool, names and tags with the "Summer Part 1" pair, two
lists cutting one playlist at two sizes, and slot_data; it holds the lists without the key to
`world_0_3_0_plans.json`, and `test/fixtures/apmedia/songsSlotData.js` to the world's own output.
Scenarios E and I generate it (above). `test/apMediaSongsPerUnlock.test.js` (14 tests) holds the
builder and the reader: the command's 3 in playlist order, 1 and 15 and `off` typed, nothing
outside 0 to 15, a part of only short tracks, 600 parts from one playlist, the too-big refusal
that names songs per unlock, the reply's lines (one part, one short song, the playlist as code
after the size line), a file's own number in its four spellings, the random, weighted, trigger
and copied refusals, parts longer than the number refused in `plan.py`'s words, a list attached
again, and two tests that read the world's pages and `options.py` from disk and pin what they say
of hand edits, copies, tickets, the albums timer and the skipping of locked songs.
`test/apMediaSongsGame.test.js` (5 tests) plays a songs list through the real game, game client
and stand-in room on `songsSlotData.js` (Road Trip's 2 parts on one unit of 2 steps): the list
rows and "(the 2nd)", a song of part 2 banked until the second copy, a Wild Ticket that opens only
the part it names while the first copy still opens part 1, and the autoskip deciding by
copy count. `test/apMediaGame.test.js`'s own tests all run on `slot_data_mixed.json`, where each
part is a unit of its own, so they cannot tell a part's step; this file does.

The autoskip has four. `test/playbackAutoskip.test.js` (25 tests) runs the real `app/bot.js` over
the FakePlayer harness: a locked song never fetched, played or announced, a queue locked from its
first song never joining, one line and one `track-locked` event a stretch, one stretch object for
all its checks, commands landing inside a check (`during()` runs one there: a `!skip`, a `!skip 2`,
a `!stop`, a removal, a newer run), a join held open (`holdNextJoin`) and let go as it lands, the
`!seek`, `!loop` and clip exceptions, nobody listening, a check that throws, and 3,000 locked songs
in one loop. `test/playbackAutoskipJoin.test.js` (3 tests) runs the join release on
`test/voiceJoinRace.test.js`'s harness, the real `openConnection`, connection registry,
`joinVoiceChannel`, `entersState` and `VoiceConnection` with only Discord's adapter faked, on mock
timers: the join leaves as it lands, one that never lands times out without a word, and a `!play`
meanwhile joins afresh. `test/apMediaAutoskip.test.js` (6 tests) holds `skippable`, `lineFor` and
`eventFor`. `test/apMediaGame.test.js`'s autoskip section (14 tests) runs `lockedFor` through the
real game and three Plex Media slots on one stand-in room: the rule, a song also on an album, one
listener's open copy, every slot it cannot read (the items not read yet reached from inside a new
client's first `items` event), the switches and exceptions, the hook's attach and detach, the
bindings read once a stretch, a 600-song stretch through the real `Bot` with its join and download
stubbed to throw, the duplicate link, the one-part playlist's name, and a part found and named by
its songs. Every mutant run against these tests was killed: 100 for the autoskip over three rounds
(66, 10 and 24), 93 for songs per unlock (52, 11 and 30), and 38 for parts named by their songs
and the pages that tell players about the skipping (29 in code, 9 in the pages).

The own checks, waiting-on marks, polite exit and Plex playlists of 2026-11-26 have files of their
own. `test/apMediaCollected.test.js` (47 tests), `test/apMediaWaiting.test.js` (10),
`test/apMediaLeave.test.js` (41) and `test/apMediaPlexListsGame.test.js` (38) run the real game,
game client and store against the stand-in room, whose `LocationScouts` answers `LocationInfo` from
the seed's placements (an id outside the slot's world closes the socket and drops the rest of the
frame, as MultiServer does, and `scouts: 'close'` or `'ignore'` stand in for the other answers) and
whose `Say` reaches the room's text clients as chat and is kept in `said`; the harness's fake
monitor answers `slotFinished` and `doneSlots` from its `finished` and `done`. The playlists' game
tests hand the game a recording stand-in for the sync module, and ten of them run the game's own
`createPlexLists` over `createPms` with an injected `loadConfig` for the host `pms.test` and a
recording fetch that throws for any other host, so no test reads `config/plex.js` or reaches a real
Plex: the first of them asserts that no post, log line, event or status text holds the owner token,
and the others pin a list whose every key is skipped, a switch off and an unlink during a refill,
the same slot name on another watch refused through `/apmedia switch`, a playlist deleted in Plex
during a refill or during the sync that made or adopted it, and a 5xx on one key's own PUT with the
retry that puts that key in. `test/apMediaPlexLists.test.js` (46 tests) runs the sync module against
a stateful fake PMS on `pms.test` that answers ratingKeys as strings, as PMS does, and
`test/apMediaPlex.test.js` adds 12 tests of the writes to its 23 of the reads.
`test/apMediaCommandGame.test.js` runs five tests across all of it over the real game: the collected
renders, the waiting-on marks shown to a friend and not to the owner asking about that slot, and the
owner giving up the friend's slot through the real buttons, also under a Buffering that waits for
the next check and with one open title whose rights are out. Every mutant run against these was
killed but nine, each equivalent or out of every caller's reach: 117 in the game, credit, store,
client and fake server, 78 in the Plex writes and the sync module, and 98 in the commands, buttons,
monitor and command log, then 130 for the final review's fixes: 49 in the game and store (the four
other survivors among them), 27 in the sync module, 27 in the commands and 27 against the cross-lane
tests in the two real-game files, 76 for the second round, after the verifiers: 19 in the game (one
equivalent survivor), 40 in the sync module (three survivors: two that read a bare string in
`others` as a playlist id, where the game always passes an array, and `refused()` without its
`PmsError` test, which no error `createPms` throws can tell apart) and 17 in `leave.js`, and 51 for
the third, all killed: 24 in the game, 9 in the sync module and 18 in the commands.

DeathLink, TrapLink and Plex control of 2026-12-08 have files of their own.
`test/apMediaWalkout.test.js` (33 tests), `test/apMediaVoiceDeath.test.js` (13),
`test/apMediaDeathIn.test.js` (27), `test/apMediaTrapLink.test.js` (17) and
`test/apMediaPlexControlGame.test.js` (30) run the real game, store and watcher against the stand-in
room, with the harness's `LinkClient` (a `Client` subclass that records `updateTags`, `sendDeath`,
answering a time, and `sendTrapLink`, and emits `death` and `traplink`), a recording runner with
`death()` and a recording Plex control. Three tests of `apMediaPlexControlGame` run the game's own
factory over the real `helpers/apMediaPlexControl.js` (a halt during a Commercial Break's read-back
keeps the trap armed and lifts the pause; a Remote Control whose resume a deaf HTPC never takes
posts its line, and the retried resume its own once the HTPC plays; a second Remote Control during
that read-back stays on hand, and the retried resume still posts its line), and
`apMediaVoiceDeath`'s `deps.voice` spreads the real `helpers/apMediaVoice.js` with `attach` alone
replaced.
`test/apMediaLinksPure.test.js` (10) holds the name tables, Super Mario World's own six trap names
among them, and the causes. Three files run across the pieces: `test/apMediaDeathLinkE2E.test.js`
(5) plays the game with the real `ApMediaClient` against the stand-in room's `ConnectUpdate` and
`Bounce` (its `bounce()` and `tagsOf()`), `test/apMediaVoiceDeathE2E.test.js` (10) runs the real
`Bot` over its own copy of the FakePlayer harness with `commands/skip.js`, `commands/stop.js`, the
game's real voice attach and the real trap runner, its connections carrying the `joinConfig` a hand
move changes, and `test/apMediaW4FixesE2E.test.js` (20) tests the final review's fixes and the
owner's follow-ups where the pieces meet: the real game and client against the stand-in room's
`bounce()` (the broken and blank-sender bounces, senders of control characters alone among them, the
person's one window, a trap name holding newlines), the real Plex control over `createPms` for the
stand-in host (a death after the player moved to a title on no list, with Plex Pass and without,
which sends and posts nothing; a death whose stop finds the session gone, whose end then arms the
walk-out the real client sends; a death or a Rights Expired whose terminate went out, answered 200
or 504, before the HTPC moved to such a title, which keeps the bot's stop note, and for the death
the title left then ends as `bot` and nothing goes to the room; a Remote Control whose resume the
HTPC ignores, then the retried end's line; the game's `stop()` waiting for a lift) and the real
monitor relay (a muted slot's death shown once).
`test/apMediaTrackHeard.test.js` adds 15 tests of the voice cut on its FakePlayer harness, whose
player now pauses and resumes as the real AudioPlayer does and whose connection emits `stateChange`:
a kick, a kick while paused, a missing cache entry, a move, a dropped session, `EndpointRemoved`,
and each `voice-close` event read back. `test/apMediaVoice.test.js` adds 6 of `onCut`,
`test/apMediaClient.test.js` 14 of the link tags and bounces, the broken and blank-sender bounces it
drops among them and one that holds its drops to `plainText` for every C0 and C1 control character,
`test/apMediaTraps.test.js` 9 of the runner's `death()`,
`test/apMediaWatch.test.js` 13 of the sittings and `liveSessions`, `test/apMediaRelink.test.js` the
late row of a kept slot's history read and a rollback to the code before it,
`test/apMediaStore.test.js` the gap fields and the cut of an armed trap's sender and name,
`test/restartSignals.test.js` the quit's wait for the Plex lifts and the 500 ms after it,
`test/quitExit.test.js` (1) the real quit three times in a child process, over the real Plex control
and `createPms` against a loopback stand-in for PMS, each exiting with 0, and
`test/archipelagoDeathRelay.test.js` (5) the relay's skip, through the real game's `describeBound`
for a muted slot and an unmuted one; `test/apMediaSwitches.test.js` and
`test/apMediaSwitchGame.test.js` hold the four new switches. `test/apMediaPlexControl.test.js` (43)
drives the control against a fake PMS of scripted session rows whose players take, ignore, answer
late or time out on the commands sent to them, on hand timers with an injected clock and random, and
`test/apMediaPlex.test.js` adds 6 of `companion` and `terminate`, every request through a recording
fetch on the stand-in host. Of 356 mutants run against them at the build, 354 were killed and 2 are
equivalent: the cooldown tested only in the queue, which the chain's own test makes the same, and
the first kind of a batch alone sent out, which the one-minute gap makes the same. The final
review's fixes ran 172 more, 165 killed and 7 equivalent: a resume stamp equal to the end's time,
which only a frozen test clock gives; the walk-out's check after the markers read removed, which the
queued step's own check covers; the run generation moved by `begin()` alone or by `halt()` alone,
since a halt and a begin still move it; a received death's check that leaves out `running`, which
`halt()` always pairs with a move of the generation, or reads the generation a microtask late; and
the control's `stop()` lifting a pause without its `!effect.over` test, since `settle()` takes an
effect out of the map as it marks it over. One build mutant of the client, a `Bounced` with no data
read as `{}`, is now equivalent too, since an empty data has no time. The owner's five follow-ups of
2026-12-09 ran 53 more: 42 in the lanes, all killed (25 in the game, 12 in the Plex control and the
quit, 5 in the client), and 11 across them in `test/apMediaW4FixesE2E.test.js`, 10 killed there and
one, the death line's Plex clause for `GONE` or `MOVED` beside a voice part, left to
`test/apMediaDeathIn.test.js`. Their repairs after the verifiers ran 36 more, all killed: 24 in the
game (10 of them earlier ones run again on the changed code), 6 in the Plex control and 6 in the
client. The owner's next three changes ran 47 more, all killed: 10 in the game, 12 in the Plex
control, 11 in the client, 5 in the quit and 9 across them in `test/apMediaW4FixesE2E.test.js`
(three of those the lanes' code as it stood before), which now kills the death line's Plex clause
for `GONE` or `MOVED` too. Against the blank-sender tests, the client's repair and the checks after
it ran 18 more guards: 17 killed, and one equivalent that folds the control characters before it
trims, as `plainText` does.

**Known gaps**, each accepted or waiting on Phase 17: a `!seek` splits a voice listen and each part
is judged against the 85% alone for the track (the checkpoints each part played past count either
way); the seconds between a session's last poll and its stop, and before its first sight, cannot be
read back from `/status/sessions`; in strict mode a skip in a Plex app that fits inside one session
step (under 2.5 times the poll's wall time plus 20 s), or into the seam between two sessions (under
their two pads, about 50 s at a 15 s poll), still reads as watched, while a bot-played book or track
sees every skip of 30 s or more; a stopped music player whose late Idle comes after a
newer run started reports nothing; a room hosted with `ArchipelagoServer.exe`, banking, and a
friend's own checkpoints by movie and in voice are untried live (C2, E5 and F1 to F3 of the
2026-11-13 rehearsal, whose passes met the live session fields, an archipelago.gg upload, the
Options Creator's window with world 0.2.0, a DM button, and a YAML attached in Discord and sent
back filled in); and an ephemeral page turn has only met fakes. The items and traps add these,
waiting on Phase 18 or accepted:
- None of them has met a live room, the bot's voice playback, a Plex clip playlist or a book
  session.
- A YAML whose random Trap Weights could all roll 0 together passes the check, as does a fixed
  `trap_percentage` above 0 with every weight random, and one whose only weight above 0 comes from
  a trigger that may not fire (its condition can roll otherwise), for a fixed Trap Percentage as
  for a random one. Each is taken, and its seed stops the whole multiworld from generating only
  when every weight rolls 0, or the trigger does not fire, while a trap is due.
- A book started during Slow Motion's 10 minutes keeps 0.75x.
- `will play` plus 3 s stands in for a track-start event, so a trap waiting on a slow download
  waits for the minute tick.
- An unlink that drops a slot's progress, then a new link of the same slot on the same seed,
  starts the binding's counts over:
  the Wild Tickets, Fast Forwards and Remote Controls it used count as unused again, the snacks it
  spent come back and the Snack Bar's trades start over, while the items it bought are forgotten.
  The first inventory after the link only sets the item cursor, so the traps it received do not
  fire again. The Wild Ticket part predates 0.3.0. An unlink that keeps the progress hands it all
  to that link for 30 days ("Kept progress").
- The provisional-credit marker (`rt.notes`) lives in memory, so after a restart a running
  Buffering lets credit banked before the restart out with a 🔓 "unlocked" line.
- A pause someone makes under a trap's pause is noticed when the trap's timer fires, up to 60 s
  later. Until then `/apmedia status` shows the trap in force, and a Remote Control sent meanwhile
  finds it over: it blocks a trap still armed, or else goes back on hand with
  "📺 `ZackPlex` got a Remote Control from `Watcher`: Intermission was over already, so it blocks the next trap."
- A book whose Slow Motion restore `apMediaEnabled` off had to put off, its session still
  starting, plays at 0.75x until Plex Media is on again and the trap's 10 minutes are over.

World 0.4.0 adds its own, written where they arise: "Known, and left." under "World 0.4.0: songs
per unlock", and "Gaps." under "Locked playlist songs in voice". Neither feature has met a live
room, Plex server or voice channel; Phase 19 of `BUGTESTING.md` is their checklist. The own checks,
waiting-on marks, polite exit and Plex playlists of 2026-11-26 add theirs where they arise ("Known,
and left." under "Plex playlists", and the trap hint under "A polite exit"); none of them has met a
live room, Plex server or Discord, and Phase 20 of `BUGTESTING.md` is their checklist. DeathLink,
TrapLink and Plex control add theirs under "Known, and left." in their own sections; none of it has
met a live room, Plex player, voice channel or another DeathLink or TrapLink game, and Phase 22 of
`BUGTESTING.md` is their checklist. World 0.4.1's audiobook series order and stages add theirs under
"Known, and left." in "Audiobook series order and stages"; none of it has met a live room, and
Phase 23 of `BUGTESTING.md` is its checklist.

World 0.4.1's audiobook series order and stages have tests on both sides. `test_pure.py`'s
`BookSeriesTest` and `BookProgressTest` hold the series key, `_series`'s order, the starting copies,
the entries' fields and refusals, slot_data's fields, the stages and their seams, the room and its
order, the drop at P 0 through `exclude_main`, the goal counter's step, the package and the reserved
names, and its MirrorTest runs `seriesNorm`, `seriesKey`, `unitKey` and `stageOf` against the
world's own. `make_plan_cases.py` adds four series cases and six Book Progress cases (39 in all),
which `test/apMediaPlan.test.js` compares as every case, with a tie between an astral title and a
U+FFFD one, `stageOf` past 2^53 / 20, and `progressShort`, which only the twin computes, of its own:
the final review's lists that only a walk with a free place finds short (C2 and C3), a walk's best
kept over its last, the walks repeated in either list order, a unit's next walk started from its
best step, and two property tests over the plan cases and 300 seeded lists: the count is never above
the one before the fix, and for each j it equals a brute force over every order of the pool's
copies. On the frozen generator, scenarios J and L and every seed's checks (above) hold the series
units, the stage rules, Book Progress's placement and package, and the goal counter's book share.
The builder's tests are in `test/apMediaYaml.test.js`'s `world 0.4.1` block, over a series catalog
built in the file (the series picks and runs, the entries' `se` and `sq`, the reply's series lines,
every Book Progress warning, and a random or triggered Book Progress warned at its worst),
`test/apMediaCreatorFile.test.js` and `test/apMediaCommand.test.js` (the `more:` keys and both typed
warnings). On the bot's side, `test/apMediaCredit.test.js` holds the block, each `why`, a cp row's
stage, `openStage` and `idOpen`; `test/apMediaBookProgress.test.js` (29 tests) and
`test/apMediaBookSeries.test.js` (6) run the real game, client and store against the stand-in room
on `test/helpers/apMediaWorld5.js`'s slot_data (a series of three and a book of it with no number,
Pride and Prejudice and The Hobbit, Book Progress at 4 stages only when a test asks for it, since a
block stage-gates every book), and the series file pins the two world pages' sentences that
`book_series_order` can be changed by hand only in a list built for 0.4.1 or later;
`test/apMediaCommandWorld5.test.js` (6) holds the commands' renders and the help key list within its
4,096; `test/apMediaBookProgressSlots.test.js` (3) runs one seed with two of the owner's slots, one
with a block of 4 stages and one as world 0.4.0 wrote it, through credit, lines and every view;
`test/apMediaWaiting.test.js` and `test/apMediaLeave.test.js` hold the marks and the leave's tier in
a closed stage; and `test/apMediaWorldFiveGolden.test.js` reads `slot_data_world5.json` and fails
while it is missing. Every mutant run at the build was killed: 70 in the world, the contracts and
the twin, 18 on the frozen generator, 123 in the builder, `yaml.js` and the twin's `progressShort`,
and 85 in the bot's credit, game and commands. The final review's fixes ran 20 more: 7 in the twin's
count, 11 in the picks' `finishWaits` and 2 that leak one slot's block into another's views; 18 were
killed, and the other 2 are equivalent (a walk committed on an equal best, and `every` for `some`
over a book's one finish). After the verification, the twin's repair also killed the verifier's 9
mutants of the count, among them a unit left where its walk ran dry, which had passed every test.

---

## Playing a saved playlist

A `.playlist` file stores each track as `{artiste, titre, cle}`, where `cle` is a Plex part key of
the form `/library/parts/<partId>/<updatedAt>/file.flac`.

**That key is not durable.** It only means anything while the library row behind it does, and the
row changes whenever the file moves: a re-scan, a re-import, or a drive changing letter. A
playlist saved months ago is a list of paths into a library that has moved on.

**Plex answers a dead key with an HTML 404, and `fetch` does not throw on one.** So the 85-byte
error page became the audio resource, ended instantly, the player went Idle and the queue
advanced. A 47-track playlist drained in about ten seconds with nothing written to any log,
because as far as JavaScript was concerned nothing had failed. That is the shape of the bug this
section exists to prevent, and `Bot.openPlexStream()` is where it is caught:

1. Fetch the stored key. `response.ok` decides whether it is audio, not whether the request
   completed.
2. On a failure, look the track up again by title and artist through `helpers/plexResolve.js`,
   which are the durable half of a saved entry.
3. If that yields a **different** key, retry once. A lookup that returns the same key that just
   failed is not retried; that is what a library still pointing at a missing file does, and
   fetching it again would only waste a round trip.
4. Otherwise report the track and skip it.

A repair updates the queue entry, so a replay uses the working key, and is written back into the
playlist file it came from by `persistKey()` so the search is paid once rather than on every play.
Entries carry a `playlist` field for that, set when the queue is built. The write goes through a
sibling temp file and a rename, and never throws: playback has already succeeded by then, and
failing to record the repair is not worth interrupting it for.

**Matching refuses to guess.** `bestMatch()` requires the artist to agree, because a search for a
common title returns every cover in the library and queueing the first would quietly play the
wrong recording. With no artist recorded, exactly one title match is accepted and two are not.
Titles are compared with case, punctuation and apostrophes folded away, since a stored title and a
Plex title rarely agree byte for byte.

**Reporting is capped.** A wholly broken library means every track fails, and 47 individual
complaints would be worse than the silence they replaced. The first three are named, the rest are
counted, and one summary at the end says how many and that a re-scan is probably what is needed.

## Seeking within a track

`!seek` flags the playing entry with `isSeeking` and `seekOffset`, then force-stops the player.
Idle is also how a track ends normally, and until September 2026 nothing read either flag, so the
Idle handler shifted the queue and every seek advanced to the next track, like `!skip`.

`helpers/seek.js` holds the three decisions, covered by `test/seek.test.js`:

- `afterTrack(queue)` chooses between replaying the head, advancing and finishing. A pending seek
  replays the entry the way `!loop` does. It is keyed on `isSeeking`, so `!seek 0` restarts the
  track instead of skipping it.
- `takeSeek(track)` returns the offset once and clears both flags. `runPlayback` calls it on the
  entry it fetched, once the Plex fetch resolves, so a seek that lands while the next track is
  loading applies to that track instead of lingering on the entry until it ends and then replaying
  it.
- `seekArgs(ms)` builds the ffmpeg arguments.

`!seek` refuses an offset past `Number.MAX_SAFE_INTEGER` milliseconds. ffmpeg rejects a `-ss` that
large, and the player's error and Idle handlers then both advanced the queue, skipping a track
nobody asked to skip.

**The offset is applied by an ffmpeg the bot starts itself.** `createAudioResource` runs its own
ffmpeg for a plain stream and takes no extra arguments. `Bot.seekResource()` pipes the Plex download
into a prism-media `FFmpeg` that encodes Ogg/Opus with libopus, the route voice also takes for a
normal track with ffmpeg-static, and hands it over as `StreamType.OggOpus` so voice only demuxes
it. A track with no seek still goes through `createAudioResource(readstream)`, unchanged.

Measured with ffmpeg-static 4.4.1 on generated clips, served over HTTP and read the way the bot
reads Plex:

- **`-ss` goes after `-i -`.** The input is a pipe, which ffmpeg cannot seek. As an input option,
  `-ss` started Ogg Opus 0.5 s late at 10.5 s and 1 s late at 25 s, and Ogg Vorbis ignored a
  25-second seek and started 1 s in. As an output option ffmpeg decodes and discards up to the
  offset, and the start landed exactly in FLAC, MP3 (CBR and VBR), M4A (AAC and ALAC), WAV, Ogg
  Vorbis and Ogg Opus.
- **ffmpeg's `'finish'` says nothing about the audio.** It fires once the download has been written
  into it, 16 seconds before the end of a 19.5-second seeked clip in one run. Nothing ends a track on
  it (see "Quirks worth knowing").
- **The download is joined to ffmpeg with `stream.pipeline`.** On Idle the player destroys ffmpeg
  either way. The difference is a download that fails mid-track: with `pipeline` the error reaches
  the player at once, as it does for a normal track. With `.pipe` the player played out ffmpeg's
  buffer and then 5 s of silence before going Idle and advancing as if the track had finished.
- **ffmpeg is killed when voice closes the stream.** prism kills its ffmpeg only while stdin is
  open. A `!skip` after the whole download had gone in, but before the audio had played out, left
  ffmpeg blocked writing to a stdout nobody reads, still running 45 s later. A normal track leaks
  voice's own ffmpeg the same way; that path is untouched by this change.

A seek while paused resumes playback at the new position. **A plain `stop()` on a paused player does
not reach Idle until the player is unpaused**: it only arms the resource's trailing silence, and a
paused player reads no frames to play that out. `!seek` forces its stop. `Bot.stop()`, behind
`!skip`, `!stop`, Hitster and the playback buttons, unpauses a paused player and then stops it
unforced, so it goes Idle in its own time as a playing one does: 30 ms after `!skip` in a run
against the real player, with no audio sent in between, because the connection is already gone.
Both clear `isPaused`, since the next track gets a new player. Until October 2026 `Bot.stop()` did
neither, so a `!skip` or `!stop` after `!pause` waited for `!resume`: the queue stayed put, and
`isPlaying` stayed true, so a later `!play` only queued.

A forced stop in `Bot.stop()` was tried and dropped. It goes Idle inside the call, so the next
track has started before `Bot.stop()` returns. `!hitster stop` during a turn calls `Bot.stop()`
twice, once from `resolveTurn` through the collector's synchronous `'end'` and once itself, and the
second call skipped the music track the first had just started. The unpause emits `'playing'` again,
which `runPlayback`'s now-playing listener ignores after a player's first. Until October 2026 that
listener also re-posted the now-playing embed on every `!resume`. Covered by
`test/playbackPause.test.js`.

**A stopped player that is still Buffering goes Idle late, usually by way of Playing.** It ignores
the stop until ffmpeg's output turns readable, goes Playing, and goes Idle on the next 20 ms audio
cycle, because the stop destroyed the connection and the player's `noSubscriber` behaviour is Stop.
A download that fails first takes it straight from Buffering to Idle, after an `'error'`. Until
October 2026 its listeners acted on whatever was at the head by then. A `!skip` while buffering
posted the skip, then a now-playing embed with live controls for the skipped track, then the next
track's. After `!stop`, `isPlaying` stayed true until the late Idle, so a `!play` in between only
queued its track; the late Playing announced it and the late Idle ended it as if it had played, so
it was announced, never downloaded, and dropped. Both reproduced against the real player,
`createAudioResource` and ffmpeg-static, with the download held back to keep the player Buffering.
A stop now counts against the player that was current when it landed (`stopped()` in
`runPlayback`):

- Its now-playing listener announces nothing. `announced` stays false, so a loop or seek replay of
  that entry is still announced when it plays.
- Its `'error'` listener only logs. It used to post "Playback failed" for the head, which after
  `!stop` and `!play X` named X while X went on to play.
- **Its Idle ends the stopped entry only while that entry is still the head and no newer run has
  started.** A track queued after `!stop` is never its to end, whether the `!play` started a run of
  its own or could not: a requester outside voice gets "Join a voice channel first", and `!artist`
  queues album by album and starts playback after the last lookup.
- `Bot.stop()` sets `isPlaying` false when the stop leaves the queue empty, which only `!stop` does,
  so the next `!play` starts a run at once rather than queueing behind the stopped player.

A Hitster clip run that was loading when the stop landed handles it in `superseded()`.
`superseded()` used to hand that stop to the music player's Idle whenever the music had not reached
Idle yet. That Idle now leaves the queue to the newer run, so the clip run handles the stop itself,
**once its Plex request answers**. The music resumes that much later than before: with Plex
answering 50 ms after the stop, A was requested again 63 ms after it, where the old code took 3 ms.
Letting the stopped music player take the stop over instead, and cancel the clip run, could emit
`'finish'` twice or leave the bot in the voice channel when the queue ended there.

An older player that ends on its own while a newer run loads still runs its own `dispatcherFunc`,
as before. Covered by `test/playbackBufferingStop.test.js`, whose FakePlayer stays Buffering after
an unforced stop until the test makes its output readable or fails its download. The FakePlayers in
`test/playbackRace.test.js` and `test/playbackPause.test.js` go straight from Buffering to Idle.

**Still open:** a run that starts after a stop which left the queue non-empty does not act on that
stop. Hitster's next turn does this when the previous clip, stopped by a guess, is still Buffering
3 s later, and so does a turn starting right after a `!skip` of buffering music. The stopped entry
stays queued behind the new clip and plays after it. The old code was worse here: the late Idle
shifted the new clip, so the turn played the wrong song. The same leftover entry already came from
a stopped player that a newer run force-stops before it reaches Playing.

Known costs:

- **A seek downloads the file again from byte 0** and decodes up to the offset. Over loopback, a
  seek 540 seconds into a 10-minute FLAC started in 0.8 s. At about 2.3 MB/s the same seek took
  13.3 s.
- Until ffmpeg reaches the offset the player is Buffering, and the track after a `!skip` sent then
  waits for it. A `!play` after a `!stop` does not. A `!pause` sent then is refused, as it is for
  any track still buffering.
- Seeking past the end produces no audio, and the queue advances as if the track had finished.
- An M4A with its index at the end of the file plays neither normally nor seeked, because ffmpeg
  cannot reach the index through a pipe.

Handing ffmpeg the Plex URL (`-ss N -i <url>`) would seek with range requests, taking 0.2–0.34 s at
60, 300 and 540 s into the same FLAC, and would read a trailing M4A index. It was left out because
it bypasses `openPlexStream()`'s dead-key repair and puts the Plex token on ffmpeg's command line.
The audiobook player does hand ffmpeg a URL, and answers both objections in its own way: a
loopback proxy keeps the token off the command line, and a probe plus a key repair replaces
`openPlexStream()`'s (see "Audiobooks and podcasts").

## Audiobooks and podcasts

Off unless `audiobooksEnabled` is set. `/book` (alias `!books`) plays long-form audio that lives
in the Plex **music** library, with a saved place per listener per work, chapters, speed, a
sleep timer, a shelf and listening stats. Built and unit-tested offline: 398 tests in 24 files
belong to the suite (all 1,173 in `npm test` pass). The exclusion filters, the gate and the
engine's guards were mutation-checked, each removed in turn with its test failing; the one
survivor is `startAt()`'s entry check, a deliberate second line of defence behind the timer
clearing. A contract test runs the real ffmpeg-static through the real proxy. **It has not been
exercised against a live Discord voice channel and a live Plex server yet**; Phase 7 of
`BUGTESTING.md` is the checklist that does.

### The engine

Book parts could have ridden `songQueue` and `runPlayback`. That was rejected: it puts about 85
lines inside the most race-fixed code in the bot, gives books music's `NoSubscriberBehavior.Stop`
(a voice blip ends the part), a fresh voice join on every `!skip`, and a sleep timer that would
drop other people's queued music. Instead `helpers/bookEngine.js` runs **one session per guild,
with its own `AudioPlayer` and its own voice join**, and shares only the guild's voice with music.

The engine never reads or writes `bot.dispatcher`, `bot.conn`, `bot.isPlaying`, `bot.isPaused`,
`playRun`, `stopGeneration` or `stoppedEntry`. It calls `bot.musicBusy()`, `bot.openConnection(channel)`
and, after an explicit `/book stop` only, `bot.playSong()`, and reads `bot.songQueue.length` for
the card.

The session's player is `NoSubscriberBehavior.Pause` with `maxMissedFrames` 750 (15 s). Pause
means a voice blip auto-pauses and resumes on Ready, with the position frozen. The 15 s leaves
room for ffmpeg's `-reconnect` to resume a dropped Plex request through a Range request: in the
prototype a deliberately dropped request played 120.00 s of 120 with reconnect and 24.82 s without.

Three rules carry most of the weight:

- **Every seek, chapter jump and speed change is `player.play(newResource)`**, which emits no Idle
  and kills the old ffmpeg. So Idle only ever means "this part's stream ended" or "it failed".
- **Pause parks.** ffmpeg is killed and only the position is kept, so a paused stream holds no
  Plex socket and cannot die overnight and come back as an unasked-for retry. Resume builds a new
  resource in 0.2–1.6 s. The Idle handler acts only while the session is `playing`, and only for
  the resource it built.
- **`startAt()` moves the anchor and drops the resource before its first await.** A periodic save
  or a stop during a build writes the target, never "the next part plus the old offset". The
  newest call wins, so rapid ±30 s clicks compose and nothing stale spawns.

Sessions go `starting` → `playing` ⇄ `paused` → `ended`. The session exists, and claims the guild,
synchronously from the moment `/book play` passes its checks, before the voice join: the gate
refuses music from that tick on, a second `/book play` from the same person gets "Still joining
the voice channel, one moment.", and every control except stop gets the same answer, because the
player and connection do not exist yet. A stop during the join saves nothing (nothing was heard,
and the bookmark stays byte-identical), releases the claim in a `finally`, and the late connection
is destroyed only when nothing newer could be using it, since `joinVoiceChannel` hands an existing
Ready connection to the next caller. Switching books is a stop plus a fresh join (0.6 s median),
never a reused connection: an AutoPaused player on a destroyed connection hangs forever.

**How a part's end is read** (`bookModel.classifyPartEnd`, pure). `resource.ended` is never used:
silence padding makes it true after any unforced stop. Instead the engine reads whether the stream
reached end-of-stream (`playStream.readableEnded`) and how far it got:

| Verdict | When | Action |
| ------- | ---- | ------ |
| natural | end-of-stream within 5 s of the part's end, or the same short end-of-stream twice in a row from the same spot within `max(10 s, 1%)` of the end. Plex's duration can overstate the file: one part reported 31,730,164 bytes and served 31,656,436. | next part on the same player (no voice join); on the last part, finish the work |
| natural, with sleep "end of chapter" | every part end is a chapter end | stop with reason `sleep`, place saved at the next part's start |
| truncated | the same two short end-of-stream reads anywhere earlier in the part | park with "The file for Part N ends early at …". Never a skip, never a finish. |
| early | no end-of-stream (a stall through `maxMissedFrames`, a stream error, a dead key, the Buffering watchdog, a probe timeout), or end-of-stream with real time left | retry from the position after 1 s. Three early ends that produced under 10 s each within 2 minutes park the book with "Plex stopped sending audio 3 times in 2 minutes." |

`classifyPartEnd` returns the new failure list instead of mutating its input, and the engine keeps
it (`s.failures = verdict.failures`), or the three-in-two-minutes rule would never fire.

**Watchdogs.** An `AudioPlayer` in Buffering has no timeout of its own, and ffmpeg waits forever on
an upstream that accepted a request and never answers (a stall prototype was still Buffering after
60 s). Three layers bound it: the probe gives up after 5 s, the proxy answers 504 if Plex sends no
headers within 15 s, and a 20 s Buffering watchdog kills the resource and takes the early-end path.
The retry and watchdog timers live on the session and are cleared by park, stop and every
`startAt`, and `startAt` refuses a session that is no longer live, so a retry that fires after a
pause or stop builds nothing, saves nothing and spawns no ffmpeg.

**Voice and presence.**

- A blip (Signalling or Connecting): the player auto-pauses and resumes on Ready. If the stream
  died meanwhile, Idle and the early-end retry rebuild it once the connection is back.
- Disconnected: a 5 s grace for a move or a resumable drop, then park, save and end with reason
  `voice-lost`. Destroyed: the same at once. However the status flaps, 30 s away from Ready in
  all ends it the same way.
- The bot is moved to a channel the listener is not in: the listener has 5 s to follow, then the
  book parks with reason `listener-left`.
- Something else subscribes to the book's connection: the player's `'unsubscribe'` parks and
  saves with reason `unsubscribed` (the card: "Something else took over the voice connection.").
- The listener leaves the book's channel: park with reason `listener-left`. Rejoining does not
  resume; the card shows Resume.
- A parked book leaves voice after `audiobookIdleLeaveMinutes` (10) with reason `idle`.

Stop reasons: `explicit`, `generic`, `sleep`, `idle`, `voice-lost`, `finished`, `failed-file`,
`shutdown`, `switched`, `join-failed`, `forgotten`. Only `finished` marks a work finished.
`forgotten` saves nothing, and neither does a stop during the join; `finished` writes through
`markFinished` and then saves nothing smaller over it. `stop()` releases the session in a `finally` with an identity check, so
a throw in the final save cannot leave the guild blocked for music until a restart.

**Timers follow audible time.** The sleep timer and the end-of-chapter timer are stashed on park,
on AutoPaused and on every rebuild, and re-armed when the player reaches Playing, so neither runs
during a 0.2–1.6 s startup or a voice blip. The chapter timer is armed only when the chapter ends
more than 250 ms before its part does; a part end belongs to Idle, so the two never race. When it
fires early (a blip, a slow start) it re-arms for the remainder instead of acting.

**Permissions.**

| Who | May |
| --- | --- |
| The listener (who ran `/book play`) | everything |
| Others, while the listener is in the book's voice channel | what `audiobookControls` allows (below) |
| The bot owner (`config.ownerId`) | pause, stop, in every mode |
| Anyone in the book's voice channel while the listener is not in it | pause, stop, in every mode, and nothing more |
| Anyone | their own shelf, `/book library`, `/book stats`, `/book leaderboard` |

Bookmarks always follow the listener, never the person who clicked.

`bookEngine.canControl(s, member, action)` decides every card button and every gated command
(`!book pause/resume/stop`, the moving-around commands, and `!pause`, `!resume`, `!skip`, `!stop`
delegated to a playing book). It reads `audiobookControls` on every call through
`controlsMode`, which turns a blank or unknown value into `started`, so a `/config` change applies
to the next click:

| Mode | Besides the listener, may use every control |
| ---- | ------------------------------------------- |
| `started` (default) | Anyone in `s.startedWith` who is in the book's channel now |
| `voice` | Anyone in the book's channel now |
| `listener` | Nobody |
| `everyone` | Anyone |

`s.startedWith` is `voiceSnapshot(guild, channelId, userId)`, taken once as the session is made:
the listener plus every human whose cached voice state is in that channel, keyed by the cache's
own keys, with this bot and any `user.bot` left out. A later join is never added, and a member in
it who leaves is refused until they come back. "In the channel" is `channelIdOf`: the guild's
voice-state cache first, then the member's own `voice`.

**While the listener is out of the channel (`listenerAway`), everyone else is held to pause and
stop, whatever the mode.** The first version let the mode's rights run on: in `started` or
`voice` a starting member could toggle a `listener-left` park into a resume, and nothing parked it
again (only the listener's own moves park a book), so it played on the listener's bookmark, speed
and listened time and could mark the book finished for them. `listenerAway` is true only when the
guild has a voice-state cache that says so; with no cache it can't tell and takes no rights away.
`controlRule(s)` writes the refusal after "This is <listener>'s book.": the away case first ("…
has left 🔊 Room, so the book waits for them to come back. Until then anyone in it may pause or
stop."), then the mode's rule. `!book play` and `!book now` are not gated.

**The card.** One public message per session, sent with `textChannel.send` rather than as an
interaction reply, so it stays editable after the 15-minute interaction token expires. It is
edited on every state change and every 120 s while playing, at most once per 1.5 s with a
trailing edit. Row 1: previous chapter, back 30 s, Pause/Resume, forward 30 s, next chapter.
Row 2: speed (cycles 1, 1.1, 1.25, 1.5, 1.75, 2), sleep (cycles off, 15, 30, 60 min, end of
chapter), 📖 Text (`bookread:<sessionId>`, only when the read-along found an ebook; see "Read-along
(Calibre and sidecar ebooks)"), Stop. Every other live-card custom id is
`book:<action>:<sessionId>`; a click on one of those from an earlier session gets its buttons stripped and an ephemeral "That card is from an earlier
session." The ended card carries `book:resume:<workId>`, `book:shelf` and, when the listener
stopped within 120 s of the end, `book:finish:<workId>:<listenerUserId>` ("Mark finished",
listener only; the user id is in the custom id because an ended card has no live session to say
who the listener was). A 10008 or 50001 edit failure drops the card and the next event posts a
fresh one; `/book now` always re-posts and turns the old one into "This card moved ↓".

### Reading Plex: ffmpeg on a URL, through a loopback proxy

**The trap.** The music path downloads the file and pipes it into ffmpeg. A pipe cannot seek, so
every seek downloads the file again from byte 0 and decodes and discards everything before the
offset (see "Seeking within a track"), five hours of it to resume five hours into a book.
`Readable.from` in that path buffers the whole file in memory: 820 MB for one m4b. An m4b with its
index at the end plays 0 s through a pipe.

**The fix** (method B, `helpers/bookAudio.js`). ffmpeg reads the part from a URL, with the seek as
an input option:

```
-nostdin -loglevel 0 -reconnect 1 -reconnect_on_network_error 1 -reconnect_delay_max 5
[-ss <seconds>] -i <url> -analyzeduration 0 -vn [-af atempo=<speed>]
-acodec libopus -f opus -ar 48000 -ac 2 pipe:1
```

- `-ss` before `-i` seeks with range requests: exact to the sample on m4b and on CBR and VBR mp3,
  0.2–1.6 s to first audio at any depth. Under `atempo` the input seek is still in source time
  (0–6 ms error measured from 0.8x to 2x). The contract test checks `-ss 2` at 2x on a 20 s WAV
  decodes 9.0 s within 50 ms; with `-ss` after `-i` it decoded 7.998 s.
- Offset 0 uses the same path, so an m4b with a trailing index plays.
- Never `-usetoc`, never `-headers`, never a byte-range estimate.
- Speed is `atempo`, pitch-preserving, 14 values from 0.75x to 3x.
- Not changed, flagged: `-analyzeduration 0` sits after `-i`, so ffmpeg reads it as an output
  option and the input still runs its default 5 s stream analysis. Over Plex that is only bytes,
  but moving it before `-i` might cut resume latency. Measure live before changing it.

**The token.** A URL to Plex needs the token, and an ffmpeg command line travels further than a
file: Task Manager during a screen share, crash dumps, AV telemetry, diagnostic transcripts, and
`/proc/<pid>/cmdline` on Linux, which any user can read. `helpers/partProxy.js` is a loopback
proxy that adds the token itself, as an `X-Plex-Token` header:

- `http.createServer` on `127.0.0.1`, port 0, started lazily by the first probe and closed by
  `shutdown()`. If it cannot bind, the probe reports `error`, which counts as an early end, so the
  book parks after three tries with "Plex stopped sending audio"; the next probe tries the bind
  again. Music is unaffected.
- ffmpeg gets `http://127.0.0.1:<port>/<secret>/library/parts/<id>/<ts>/<file>`, where the secret
  is 128 random bits per boot. Only GET and HEAD on that shape are forwarded, only when the Host
  header is exactly `127.0.0.1:<port>` (a DNS-rebinding guard), and a last segment that decodes to
  `.`, `..` or a slash is refused. Everything else is 404. What could leak reads audio parts, from
  loopback, while this process runs.
- `Range` and `If-Range` go up; status, `Content-Range`, `Content-Length`, `Accept-Ranges` and
  `Content-Type` come down. Plex unreachable is 502. A client disconnect aborts the upstream.
- The 15 s timeout covers the wait for **headers** only, as a timer cleared on the response.
  `ClientRequest.setTimeout` would have been a socket idle timeout that keeps running after the
  headers arrive; once ffmpeg's output backs up (the player reads in real time) a healthy upstream
  can sit idle longer than 15 s, and it would have cut parts mid-body.
- `probe(partKey)` sends `Range: bytes=0-0` (3–8 ms; 206 live, 404 dead), with a 5 s timeout.
- `config/plex.js` is read per request, so a test never needs the real config.
- Measured cost: one loopback hop, 0–150 ms, inside the noise.

**ffmpeg is spawned directly** (`helpers/bookResource.js`), not through prism's `FFmpeg`, because
prism spawns with `{ windowsHide, shell }` only and cannot change the environment. ffmpeg-static
4.4.1 routes even `127.0.0.1` through `http_proxy`: with the proxy variables left in, the contract
test's ffmpeg hung past 10 s. `ffmpegEnv()` drops `http_proxy`, `https_proxy` and `all_proxy` in
any letter case (Windows env names are case-insensitive). stdout becomes an `AudioResource` with
`StreamType.OggOpus`, and ffmpeg is SIGKILLed when voice closes the stream, the same close rule as
`Bot.seekResource()`.

**Dead keys.** Part keys change whenever Plex re-scans. Before every build the engine probes the
key; a 404 goes to `bookLibrary.repairPartKey(work, part)`, which reads
`/library/metadata/<trackRatingKey>` and accepts `Media[0].Part[0].key` only when its file basename
matches. It never uses `/search`: a title search picks among duplicates, and the same artist and
title exist many times over across narrations and re-rips. If the ratingKey itself is gone, a
rebuild is scheduled and the session ends with "Plex can't find the file … Your place is saved."
Part keys are looked up by identity (`partKeyFor(workId, { trackRatingKey, file })`), never by
ordinal: a rebuild during a session can insert or reorder parts, and an ordinal lookup would play
a different file at the old offset.

### The catalog: folders first, never track length

On a hand-ripped library a Plex album is not a book. Several books share one album title, one
album holds the second half of one book and the whole of another, one book is spread over several
albums under several artist spellings, and numbered volumes are poured into one flat folder. What
does line up is the folder on disk, so `helpers/bookCatalog.js` groups tracks by folder first
(a trailing `Part 2`, `Disc 3`, `[01]` or `(1 of 6)` on a folder is folded into its parent, under
the guard below) and uses Plex albums second.

**Status of rules version 3** (the disc-folder guard, genres, the split, embedded tags, the
metadata layers, the online lookup, `!book edit` and the card's chapter labels). Built and
unit-tested offline: `npm test` passed 1,727 of 1,727 on 2026-10-16, 201 more than at `bad7656`,
and `npm run check:slash` is clean. Three scratch gates ran the real modules against a read-only
snapshot of the live library (17,570 tracks, 1,721 albums, 21 books and a podcast) with every
store on temp files, real ffmpeg reading the real files' tags, and the saved Audible answers
served through a stubbed `fetch`. It went live on 2026-10-19 (`cc991c7`): the first rebuild logged
22 works, 925 parts and 1 renamed, and the saved place in the old 'Music' work resolved to
`martha-wells/all-systems-red`. Phase 10 of `BUGTESTING.md` is the checklist for the Discord side.

**Status of rules version 5** (narrator and edition checks, author and title clean-up, series
readings, short works, the duplicate-id guard, tagged volume order, the mp3 split, plus the search
tiers, the Calibre index, sections and the library view further down). Built and unit-tested
offline in the worktree on 2026-10-27; nothing committed and nothing live yet. Each layer ran its
own test files; the last full run was 1,939 of 1,940, the one failure being
`readAlongIntegration`'s event-loop stall test, which is CPU-contention sensitive and passes
alone. The real-data check rebuilt the catalog offline from a saved read-only Plex listing and a
copy of the tag cache (339 more files read with the real `bookTags`, 28 s cold, 2 unreadable),
through the same two passes `bookLibrary` runs:

- 73 works became 81: Lysistrata, Medea, Theogony and Galatea (`median-short`), The Clouds and
  The Frogs out of the Aristophanes folder, and Antigone and an Anthony Quayle LP of The Story of
  Theseus (`sibling-books`). The Theseus LP was not one of the works anyone expected; it is a real
  spoken LP, shown with Plex's metadata (Quayle as author).
- 0 duplicate ids, 0 `untitled/` ids, 0 music albums pulled in, 0 returned to music.
- 19 ids moved, each kept as an alias (table below). All 14 bookmarks resolve, and
  `bookModel.resumeStart` gives the same file, offset and mode for 14 of 14 against the old and
  new catalogs. The one read-along link resolves through its alias, and the one override (an
  author entry) still applies.
- 45 old works changed a displayed field: narrator 22, id 19, title 14, edition 13, author 11,
  series 8, sequence 6.

**The disc-folder guard.** `folderKey` folds a leaf such as `Disc 2` into its parent.
`groupTracks(tracks, { roots })` keeps the fold only when the parent is a book's own folder: it
holds loose files and they include this track's Plex album, or it holds no loose files and is
neither a music section's folder nor a bare drive. Otherwise the group key is the track's own
folder. `roots` are the sections' `Location[].path` from `/library/sections`, stored as
`meta.roots` and compared case-insensitively with slashes normalised.

The trap it closes: a stray `Disc 2` of a rap album sat under a section's top folder, beside a
loose GraphicAudio `.m4b` of another album. The fold made the top folder the group key, and the
two came out as one 12-part work called "Music" by the rapper (`tyler-the-creator/music`), with a
live bookmark in it. Plex had filed them as separate albums all along. On the live library the
guard changes only that case among works; two "Untagged and Not working" music buckets lose their
disc subfolders (64 to 52 tracks, 411 to 396) and stay music. The sibling-folder merge (one album
spread over sibling folders nothing else uses) is unchanged.

**Genres.** `genreClass(genres)` is `'book'` when any genre matches `BOOK_GENRE_RE` (audiobook,
abook, podcast, audio drama, radio play, radio drama or radio theatre, full cast, narrat...), else `'music'`
when any is a music genre, else null. A genre is split on `/ ; , | >` and ` - `, and a segment is
music when the whole of it matches `MUSIC_SEGMENT_RE`: music words (about 60, from rock to
chiptune) and style modifiers ("Hard", "Progressive", "Death"), ending in a music word, with an
optional trailing "Music". A loose word match took "Space Opera", "Fairy Tales, Folk Tales &
Myths", "Classical Studies" and "Haunted House" for music and vetoed those books. On the live
snapshot the segment rule classes 566 of the 568 genre strings as before, and builds the same
catalog. A book
genre wins inside one tag ("Audiobook - Sci Fi - Dan Simmons"); "Fantasy", "Game", "Comedy" and
"Spoken Word" are neutral. An album's class combines its Plex `Genre[]` with the embedded `genre`
tag of its sampled file, cached per build, and `groupStats` adds `bookShare` and `musicShare`, the
share of a group's tracks on book and on music albums. On the live library 19 of 21 books carry an
audiobook genre.

A folder group becomes a work when the veto does not apply and one of these holds, checked in
this order. Every rule needs at least 2 h of audio except `median-short` and `sibling-books`:

| Kind | Rule (`detectedBy`) |
| ---- | ------------------- |
| music | **veto**: at least half its tracks on music albums and none on a book album. Decided before every rule below, so an hour-long mix stays music; a long one is rejected with the reason `music genre` |
| podcast | `episodes`: at least half its tracks carry an episode number, and the median track is 20 min or longer |
| book | `median`: the median track is 15 min or longer |
| book | `median-short` (version 5): under 2 h, at least 40 min in all, and the median track 15 min or longer; a single file with no genre at all and no name signal stays out, as likely a mix as a play |
| book | `genre`: at least half its tracks on book albums |
| book | `name-signal`: GraphicAudio, unabridged, audiobook, narrated or "read by" in a name, and at least 3 h |
| book | `mono-low-bitrate`: at least 80% mono at 96 kbps or less, 20 or more tracks, and at least 3 h |
| book | `sibling-books` (version 5, after every other rule): at least 40 min, median track 5 min or longer, no music genre, not a split piece, and its parent folder (never a section root) holds 3 or more works |

Only `median` and `episodes` give high confidence; `median-short` and `sibling-books` give medium.
The music words include `mix`, `dj mix`, `mixtape`, `new age`, `meditation`, `nature sounds`,
`drone` and `downtempo` (not `sleep`: sleep stories are spoken), and `!book rescan` lists every
`median-short` and `sibling-books` take as "Taken as short works", so a mix or an ambient album
taken by mistake is seen and excluded.

**Why Antigone was never even rejected.** Its median track is 10 min and its longest 11.6 min, so
`classify`'s 2 h floor dropped it before any rule ran, and `buildCatalog` recorded a rejected
group only when one track reached 15 min or the total 3 h. Version 5 adds the sibling rule, and
the rejected list now also keeps groups whose median is 10 min or more (`reportMedianMs`).
Raising `siblingMedianMs` from 5 to 8 min would leave the Theseus LP out and keep Antigone. T. H. White's omnibus moved from `name-signal`
to `genre`, still medium.

**The music split.** A group that classified as a book or podcast, and was not an album the owner
included by hand, has its music albums split off when at least one album in it is not music. Each
piece, and what is left, is classified again on its own, and the split runs once per group.
Splits are returned as `splits` (`{ folderKey, album, albumTitle, tracks, reason: 'music-genre' }`),
kept in the stored catalog, reported by `/book rescan`, and the book carries a `split` doubt. A
piece's key is `<folderKey>#album:<ratingKey>`. Groups that stay music are never split, so the
rejected list does not fill with pieces. Dropped from the prototype as a closed question: a split
of a "lone long file of its own album", which never fired on the live library once guarded and
broke "a podcast with one album per episode keeps episode order".

**Loose single-file books (rules version 4).** A classified group of 2 to 40 `.m4a`/`.m4b` files
of at least 15 min each has every file's tags read (same cache, reader and budget), and
`bookPieces` makes one `<folderKey>#book:<slug>` work per book when every file names a book (its
album tag, else a `#N Title` or `Author - #N Title (Publisher)` file name) and at least two names
differ once `bookIdentity` has stripped part markers (`(2 of 6)`, `[01]`, `Part One`, `Disc 2`,
`Book 2 of 3`), edition markers, a `Series N:` prefix, case and punctuation; files tagged Podcast
are never split, and the old id and its aliases go to the new work holding the old first part. The trap: Murderbot #2 to #5 dropped as loose `.m4b` files beside #1 in the section's
top folder, Plex filed four of them under #1's album title, and the catalog built one five-part
"All Systems Red" by "Various Artists", a name that `isVarious()` now keeps out of every author vote.

**The mp3 split (version 5).** `bookPieces` splits a non-mp4 group only when every file has an
album tag that its own file name repeats and some play holds 2 or more files. That splits the 潘PAN
"The Birds" folder into `aristophanes/the-birds` (1 file), `the-clouds` (3) and `the-frogs` (2),
and keeps lecture courses and podcasts, whose file names do not repeat the album, as one work.
Album keys within edit distance 2 (8 or more characters, the same digits) are merged first, so a
typo such as "Playes" in one file's tag does not make its own play (the BBC Theban Plays stay
one). Euripides (9 plays) and the Quayle Odyssey LP stay collections by choice.

**The split heir.** `matchAliases` sends an old id to the piece holding its first part whenever
the best candidate holds half the old work or less (`splitHeir`). Without it The Clouds, holding 3
of 6 files, would have taken `pan/the-birds`. Every piece, the heir too, lists the old ids in
`splitFrom`, and `bookmarks.get` moves a mark saved under one of them only to the piece holding
the track its hint names, so a place in The Clouds no longer lands at the end of The Birds.

Everything else is music, and the near misses are listed by `/book rescan` as "long groups not
taken as books": groups of 2 h or more, a track of 15 min, or (version 5) a median of 10 min. Ids
are slugs, `author/title`, with `~<edition>` added only when two works collide. **Any id still
duplicated after the edition suffix gives every holder a suffix from its own folder**: the slug of
its folder path below the folders all the holders share, or a 6-hex hash of the folder when that
is empty or still collides. Never a sort position or a counter, so a third copy or a renamed
sibling cannot hand one recording's id, and the bookmarks and overrides under it, to another. The
build note reads "2 works came out as <id>, so they are <id>, <id>"; no work is dropped. Part order is natural sort. Several numbered volumes poured into one folder are ordered
by the `(k of n)` or `[k]` album tag when every file has one (volume, then track tag or the file's
own leading number, then name; `orderMethod` `tagged-volumes`, medium confidence), else untangled
by chapter numbers and marked low confidence, and a `partOrder` override is the fix. The Way of
Kings' volume-1 intro moved from #20 to #1 and its volume-5 intro from #43 to #61.
Sample clips under 5 minutes are dropped from playback but stay in the index, so they never reach
music.

**What detection reads** (`describe`):

- **Author:** the Plex artist votes (with `feat.`, `ft.`, `featuring`, `with` and `x` stripped),
  then a tag `artist` or `album_artist` that is a person, then "Written by" or "By :" in
  `comment`, then a person's name in `copyright` (lines naming a company, "..., LLC", are
  rejected), then the author folder below `Music`. `publisherOf` knows 20 audiobook houses with
  corporate suffixes stripped, so "Graphic Audio LLC." matches, and a publisher is never the
  author. The source is kept as `authorSource`: `artist`, `tag-artist`, `comment`, `copyright`,
  `folder` or null. Version 5 runs every candidate through `cleanAuthor`: it splits on `/` and
  `;`, drops houses, a bare "BBC", copyright fragments ("©2012 by ...") and role credits, takes
  "by Person" out of a title-like artist, keeps the first of two people, and fixes all-capitals
  case (PINDAR becomes Pindar, same id). The Plex track artist stands in when the album artist is
  Various; a junk album artist gives way to the tag artist when the folder and file names back the
  tag; "by Person" in the folder leaf is tried before the author folder, which is skipped for a
  shelf folder holding 3 or more authors. With no author at all, the house name as spelled (corp
  suffix stripped, "BBC Radio 4") becomes the author, the `no-author` doubt stays and
  `sources.author` is the publisher's source. **`cleanAuthor` keeps only the first of "A, B" when
  both look like people**, so a real co-author credit written that way would lose its second
  author and move the id; the reference library has none.
- **Generic names** never become a title: Music, Media, Audio, Audiobooks, Books, Podcasts,
  Library, Downloads, Untagged..., Unknown..., Various..., Disc/CD/Part/Vol/Side followed by
  nothing, a number, or a space and one letter or a roman numeral, a bare drive and any section
  folder. The main album's title is used instead. "Partials", "Volition" and "Discworld" are
  titles.
- **Series and number:** `parseSeriesTitle` reads `Series N: Title`, `Series [NN] Title [k]`,
  `Series, Book N - Title` or `Series #N: Title`, a numberless `Series: Title`, and `Title (k of
  n)`. Album titles no other work shares come first, weighted by tracks (so the seven identically
  named Mistborn albums are ignored), then the last three folder names. A numberless `Series:
  Title` names a series only when another work names it with a number or a folder supplies one;
  otherwise the whole text stays the title ("Sapiens: A Brief History"). The Stormlight-code and
  `1.Title` rules of version 2 stay as fallbacks. Version 5 strips an `<author> - ` prefix from any
  series, reads `: Series, Book N`, `- X Series, Book N` and `: Book One of Series` (number words),
  and lets a `Series NN Title` folder join the series a same-author sibling names, so the seven
  Murderbot works now agree on The Murderbot Diaries #1–7.
- **Title tails (version 5):** "- A Novel", "A Short Story", series and book tails,
  ": Penguin Classics", "; ... LP", "read by ...", "(... transl)", "(yyyy)", a "BBC " prefix and
  " by <author>" are removed; a trailing "Vol N" or "Book N" is kept.
- **Entities:** `bookTags.parseProbe` decodes HTML entities, and the catalog decodes them again in
  cached tags and Plex strings (`decodeEntities`), because the cache already held undecoded
  values.
- **Title case:** `smartTitle` puts small words in lower case except first, last and after a
  colon or dash, leaves acronyms, roman numerals, mixed-case words and words with digits alone,
  capitalises an all-lower-case title and leaves an all-capitals one as it is.
  `restoreApostrophes` puts an apostrophe back only when a track or file name spells the word with
  it beside the same neighbouring word, so a chapter "The King's Road" cannot touch "The Way of
  Kings".
- **Narrator:** the folder or album bracket, unless the bracket is cut short (`...` or `…`) or
  names a publisher; with no bracket, a single-person `narrator` tag or "Narrated by" / "Read by"
  in `comment`. A comma, `&`, "and", an ellipsis, "cast", "various" or "ensemble" makes it a cast,
  which is no narrator (`CAST_RE`). Version 3 still showed the bracket as the edition (all seven
  Mistborn works showed edition "Terence Aselford", the first name of a cut-short GraphicAudio
  cast) and "Various" as Hyperion's narrator. **Version 5 checks a bracket before it becomes a
  narrator:** years, "Various", casts, translator text, publishers and title words (including the
  weak-series full title) are refused, and a leading "Abr", "Vinyl" or "LP" is stripped. When the
  bracket fails, the narrator falls through to the `narrator` tag, the comment, "read by X" in a
  folder or album name, the second name of an "Author/Narrator" or "Author, Narrator" artist
  string (tag or Plex; `sources.narrator` `plex-artist`), then a one-person composer that is not a
  publisher. Years and format words are dropped from the edition, and a cut-short cast is no
  longer an edition, so the Mistborn works show none (GraphicAudio is still missing as publisher
  on 5 of them). Hyperion keeps edition "Various" and no narrator; Edith Hamilton's "(1942)" now
  gives narrator Suzanne Toren from the tags and no edition.
- **Publisher:** a publisher artist, then tag `album_artist`, `artist`, `composer` or `publisher`,
  then a `graphicaudio.net` comment or a GraphicAudio file name. Kept apart from `edition`.

**Frozen id inputs.** Tag data must not move an existing id. The collision suffix keeps its
version 2 input exactly: the folder's or an album's bracket, else the old GraphicAudio test on the
artist and file names, else the folder key. A publisher learned from tags therefore never turns
`~bevine` into `~graphicaudio`, and the Mistborn edition above is one of these inputs.
`smartTitle` and `restoreApostrophes` change only case and apostrophes, which `norm` drops, so
the slug cannot change; a test pins it over a fixed list. Online, Calibre and `!book edit` values
never reach an id, a folder key, the grouping or the part order. **Version 5 is the one deliberate
exception, accepted by the owner on 2026-10-27:** the author and title clean-up moves 19 ids once,
in that single rebuild, each through an alias. The edition suffix input stays frozen.

| Old id | New id |
| ------ | ------ |
| `anthony-quayle/the-odyssey` | `homer/the-odyssey` |
| `bbc-sophocles-john-lynch-fiona-shaw-kenneth-cranham-michael-feast/bbc-the-theban-plays` | `sophocles/the-theban-plays` |
| `charlotte-higgins-chris-ofili-illustrator/greek-myths-a-new-retelling` | `charlotte-higgins/greek-myths-a-new-retelling` |
| `claire-north/ithaca-penelope-series-book` | `claire-north/ithaca` |
| `daniel-kraus/whalefall-a-novel` | `daniel-kraus/whalefall` |
| `homer/the-iliad-by-homer-robert-fitzgerald-transl-read-by-george-guidall` | `homer/the-iliad~robert-fitzgerald-transl` |
| `homer-richmond-lattimore-translator/the-iliad-richmond-lattimore-transl-read-by-charlton-griffin` | `homer/the-iliad~richmond-lattimore-transl` |
| `madeline-miller-frazer-douglas-169-2012-by-harpercollinspublishers/the-song-of-achilles-a-novel` | `madeline-miller/the-song-of-achilles` |
| `mythology/greek-mythology-explained-...-by-marios-christou-david-ramenah` | `marios-christou/greek-mythology-explained-a-deeper-look-at-classical-greek-lore-and-myth` |
| `mythology/myths-reimagined` | `bbc-radio-4/myths-reimagined` |
| `mythology/the-golden-fleece-by-robert-graves` | `robert-graves/the-golden-fleece` |
| `mythos-ii-heroes-the-greek-myths-reimagined-by-stephen-fry/heroes-the-greek-myths-reimagined` | `stephen-fry/heroes-the-greek-myths-reimagined` |
| `natalie-haynes/stone-blind-a-novel` | `natalie-haynes/stone-blind` |
| `ovid/metamorphoses-penguin-classics` | `ovid/metamorphoses` |
| `robert-jordan/the-eye-of-the-world-book-one-of-the-wheel-of-time` | `robert-jordan/the-eye-of-the-world` |
| `stephen-fry/odyssey-stephen-frys-greek-myths-book` | `stephen-fry/odyssey` |
| `thomas-bulfinch/the-age-of-fable-vol-1-1855-read-by-george-guidall` | `thomas-bulfinch/the-age-of-fable-vol-1` |
| `thomas-bulfinch/the-age-of-fable-vol-2-1855-read-by-george-guidall` | `thomas-bulfinch/the-age-of-fable-vol-2` |
| `pan/the-birds` | `aristophanes/the-birds` (the piece holding the first part) |

Everything keyed by work id follows the alias: bookmarks (re-keyed on read by `bookmarks.get`),
read-along links, works and marks (`bookTextStore`, by id then alias), overrides (the metadata
layer reads every alias; `carryOverrides` moves `exclude`, `partOrder` and `pinId`), and Calibre
pins (`bookMetadata.extrasFor` and `calibreIndex.matchFor`, by id then alias).

**What each work records** beyond version 2: `authorSource`; `doubts`, structured and never
holding a path (`{ code: 'mixed-artists', artists: [{ name, tracks }] }`, `music-genre` with album
titles, `generic-folder` with the leaf name, or null for a bare drive, and an album count,
`generic-title`, `no-author`, and `split` with album titles, null for an untitled album rather
than its ratingKey); `detected`, the title, author, narrator, edition, publisher, series and
sequence as detection found them before any override, with `sources` (`folder`, `album`, `tag`,
`plex-artist`); and `sources`, filled by the metadata layer below. Version 5 adds four doubts,
each holding names only: `title-credit` (a title that still reads like a credit), `author-credit`,
`author-shelf` (an author taken from a shelf folder) and `narrator-not-person`, a guard that no
real work triggers after the narrator checks. It also adds two display fields that never reach an
id: `genres` (Plex album genres, then embedded genres, entities decoded, de-duplicated case-blind
in first-seen order) and `root` (the `meta.roots` entry, as listed, holding the work's first
folder), both read by the sections.

**Chapters.** Only mp4, m4a and m4b parts, and parts over 2 h, are asked for chapters
(`/library/metadata/<rk>?includeChapters=1`), cached by `trackRatingKey:sizeBytes`. A list is kept
only with 2 or more entries whose end is after their start; the 5-minute "Marker N" point lists
seen on mp3s are dropped. A part without embedded chapters is one chapter; "Chapter labels on the
card" below covers what the card calls it.

**Refresh.** A full listing costs about 17 s and 25 MB, so it runs only when something says the
library changed: no catalog yet, the rules changed, the build is over a day old, or a music
section's `scannedAt`, `updatedAt` or track count moved. The cheap check behind that (one
`/library/sections` call and one zero-size count per music section) runs hourly while
`audiobooksEnabled` is on, so a book added while the bot runs for days stays out of music within
the hour; `/book play` runs it at most once an hour; `/book rescan` forces a rebuild. A rebuild
refuses while any music section is `refreshing`, even when forced, because a mid-scan listing can
miss folders and leak books into music, and an empty listing or a build with no works never
replaces a catalog that has some (an unmounted drive) unless forced. If a rebuild fails the last
catalog stays in use and `/book play` adds "(The library list may be stale: the last refresh
failed.)". `rebuild()` is single flight; `rebuild({ after: 'current' })` is for a caller that
changed something a running build read too early (the overrides, the tag cache): exactly one more
build follows the running one, and every such call made meanwhile shares it.

After a rebuild, `matchAliases` maps old ids to new ones by `trackRatingKey`, then basename plus
size, then basename, records them in `aliases`, and a bookmark found under an alias is re-keyed to
the new id when it is next read. A running session keeps its snapshot of the work and looks its
part keys up by identity in the new catalog. **The match needs half the old work, by parts or by
listening time, whichever share is larger** (`shareOf`). The bogus "Music" work's 12 parts were
11 short instrumentals and the one Murderbot file, which held 80% of its time; with a count-only
share the live bookmark 1:08:33 into it would have been orphaned. With it,
`tyler-the-creator/music` is an alias of `martha-wells/all-systems-red` and the bookmark resumes at
the same place. The tier order and the tie rule (two narrations sharing basenames match nothing)
are unchanged.

**`RULES_VERSION` is 5.** Version 2 added each work's `dirs` (the distinct folders of its part
files) and `publisher` for the read-along; version 3 added the guard, genres and the veto, the
split, tag metadata, the frozen id inputs and the duration-weighted share; version 4 the loose
single-file split; version 5 everything marked "version 5" in this section. The first start after
an update to a new version rebuilds the catalog once (`bookLibrary.doCheck` returns `why: 'rules
changed'`). The first version 5 build reads about 340 more files (28 s cold on the reference PC,
inside the 45 s tag budget; a slower read just triggers the usual follow-up rebuild). On the live
snapshot, the first version 3 build changed:

| Work | Change |
| ---- | ------ |
| `tyler-the-creator/music` | gone. Its id is an alias of the new `martha-wells/all-systems-red`: "All Systems Red", Martha Wells (from the copyright tag), The Murderbot Diaries #1, GraphicAudio, 1 part with 3 embedded chapters, `median`, high confidence. It is the build's one rename: live, the start-up build makes it (its log line ends "1 renamed"), so a `/book rescan` afterwards lists no rename. |
| its 11 instrumental tracks | back in music |
| the 7 Mistborn works | narrator "Terence Aselford" to none, edition kept; The Alloy of Law also gains publisher GraphicAudio |
| `brandon-sanderson/words-of-radiance` | title "Words Of Radiance" to "Words of Radiance" |
| `t-h-white/the-once-and-future-king` | title "The Once And Future King" to "The Once and Future King"; `detectedBy` `genre` |
| `worlds-beyond-number/the-childrens-adventure` | title "The Childrens Adventure" to "The Children's Adventure", same id |
| every work | new fields `authorSource`, `doubts`, `detected`, `sources` |
| the rejected list | 5 long music groups now give the reason `music genre`; 2 lose their disc subfolders |

The gates checked, through the real `createLibrary().rebuild()`: 21 of 21 ids with identical part
order, 0 tracks newly catalogued, exactly the 11 instrumentals removed, album and artist keys
otherwise identical, both live bookmarks resolving, and a second build renaming nothing. Without
tags the Murderbot work comes out as `untitled/all-systems-red` with a `no-author` doubt, and the
next tagged build renames it again through an alias; the 45 s tag wait exists to skip that step.

**Overrides** (`data/book_overrides.json`). Read with `readFileSync` and `JSON.parse` (a UTF-8 byte
order mark is stripped first) on each build and by every metadata refresh. A parse error is
logged, ignored by the build, kept in `meta.overridesError` and reported by `/book rescan`; while
it lasts, `refreshMetadata()` changes nothing and `editOverrides()` refuses to write, so a hand
edit with a typo is never overwritten. The one writer is `editOverrides(mutator)`, for
`!book edit`: it reads the file raw (never through `readOverrides`, whose widened include and
exclude keys must not be written back), hands it to the mutator, writes the previous text to
`<file>.bak` and the new one to `<file>.tmp` (both fsynced), renames the `.tmp` over the file, and
creates the file when it is missing. An edit that changes nothing leaves the file and its
formatting alone. Its errors are path-free, ready for a public reply.

```json
{
	"authors": { "<author-slug>": { "series": "Series Name", "order": { "first title": 1, "second-title": 2 }, "genre": "Fantasy" } },
	"works": {
		"<detected id>": {
			"title": "", "author": "", "series": "", "sequence": 2.5, "narrator": "", "edition": "", "publisher": "",
			"partOrder": ["01 file.mp3", "02 file.mp3"], "exclude": true, "folderKey": "<the work's folderKey>", "pinId": "stable/id",
			"genre": "Mythology", "calibreId": 42, "calibreUuid": "<record uuid>", "calibreLibrary": "<library id>"
		}
	},
	"include": ["<folderKey or albumRatingKey>"],
	"exclude": ["<folderKey or albumRatingKey>"],
	"podcastArtists": ["<artistRatingKey>"]
}
```

- `works` entries are keyed by the **detected** id, which is computed before overrides apply, so a
  `title` or `pinId` override cannot stop its own entry from matching on the next build. `pinId`
  gives the work a stable id and keeps the detected id as an alias. The metadata layer also finds
  an entry under each alias, and merges several field by field, current id first. Empty strings
  are ignored; `null` means none for every metadata field except `title` and `author`. A partial
  `partOrder` puts the listed files first and keeps the rest after them in their old order.
- **Ids that move.** A rule change, a late tag or a renamed folder can change the detected id, and
  `applyOverrides` reads `exclude`, `partOrder` and `pinId` by that id alone. So `doRebuild`
  builds once, matches the old catalog to it, and `carryOverrides` copies those three keys from
  any entry under an old id or alias of the same work onto the new detected id, in memory only;
  the second build uses the result. Each carry is a rebuild note ("overrides for X (pinId) now
  apply to Y"), and every note is logged at warn on every build, the automatic ones included. An
  exclude with a `folderKey` holds by folder whatever the id, and a folder excluded whole stays
  excluded when a rule change cuts it into pieces (`<folder>#book:<slug>`); a piece's own exclude
  names that piece alone. A hand-written exclude without a `folderKey`, under an id the old
  catalog does not know, cannot be carried and is reported as not detected. An id that passed to
  another recording (its parts no longer match) is not taken as the same work: `matchAliases`
  sends the old work to its real heir, and `carryOverrides` moves the three keys off the
  recording that took the id.
- `authors.<slug>` is keyed by the slug of the **detected** author, so an author changed by an
  edit keeps its entry. An entry written against an author or title detection gave before a rule
  change is found through the work's aliases (`<old author slug>/<old title slug>`), after the
  current author, by `bookMetadata.authorOverrideFor` and the order lookup; a key no work's
  author or alias matches, and an order title none of that author's works carries, is a rebuild
  note. `order` matches titles by slug, so `"the fall of x"` and `"the-fall-of-x"`
  both work. Without `order`, `series` fills only works that have none. The build's
  `applyOverrides` honours only the exact slug key; the display also accepts a hand-written key
  that slugs the same, and `!book edit` folds such a key into the slug key.
- `include` and `exclude` take a folder key exactly as `/book rescan`'s rejected list prints it, or a
  work's `folderKey` (slash direction and case ignored), or an album ratingKey. The rejected list
  prints a key from below its music section's folder (`meta.roots`; a catalog from before version 3
  falls back to below a folder named Music, or its last two folders), so the drive and the folders
  above it stay out of the channel; `bookCatalogStore.readOverrides` widens such a short key to
  the one full key from the last build that ends with it. A short key that fits two folders is
  left as typed (and logged), so it needs the full path. For a box set merged
  from sibling folders, the folder key is the parent folder. An album `include` carves that
  album's tracks out of their folder into a work named after the album.
- `genre`, `authors.<slug>.genre` and the three `calibre*` keys stay out of `bookMetadata.FIELDS`.
  `bookMetadata.extrasFor(work, overrides)` reads them by id first, then each alias, for the
  sections and the Calibre index; `calibreId: null` is a pin to none.
- `podcastArtists` is additive. The artists of every detected podcast are already excluded from
  music at artist level, so a new episode album stays out of music before any rebuild sees it; this
  only adds artists the detector missed.

### Embedded tags (`helpers/bookTags.js`)

A GraphicAudio file names its publisher as the artist and its author only in the copyright tag,
and genres tell a 3-hour mix from a book. Plex's listing carries neither, so a build reads the
tags of one file per long album.

- **Sampling.** `bookCatalog.tagSamples(tracks, { roots })` takes each Plex album's first
  non-sample track by disc and index, for albums inside a folder group, grouped exactly as the
  build groups, of 2 h or more or with a track of 15 min or more: 225 albums on the live library.
  Version 5 (`tagSamples(tracks, { roots, albums })`; pass `albums`) also lists a per-file job,
  with no `album` field, for every file of a long-file group (2 to 40 files, all 15 min or more,
  any container, not named as episodes) and of an interleaved group of 200 files or fewer whose
  album genre is not music. The tagged-volume order and the mp3 split read those.
- **Reading.** `execFile(ffmpeg-static, ['-hide_banner', '-nostdin', '-i', file])` with
  `windowsHide`, a 20 s timeout and a 4 MB buffer. ffmpeg exits non-zero because no output is
  named, so success is an `Input #0` block in stderr; its `Metadata:` lines are parsed with
  continuation lines joined, and chapter lines are counted. Each child is set to Below Normal
  right after spawn (a refusal is warned once and the child runs at Normal), because CPU
  contention is a measured cause of voice stutter. The event loop never waits on a read.
- **At most 2 children at once across every read**, so a rescan started while an earlier read's
  leftovers run cannot double them, and a file already being read is shared, not read twice.
- **Whitelist:** `album`, `album_artist`, `artist`, `composer`, `genre`, `copyright`, `comment`,
  `narrator`, `publisher`, `title`, `date`, `asin`, `audible_asin`, each value capped at 300
  characters. Descriptions, lyrics and synopses are never stored. Of `comment`, usually the
  publisher's summary in a ripped audiobook, only the lines the catalog reads survive (`written
  by`, `by :`, `narrated by`, `read by`, `graphicaudio.net`), each from where that phrase starts
  and cut to 120 characters; a comment with none of them is dropped. On the live snapshot that
  kept 11 of 567 comments and built the same catalog.
- **Cache** `data/book_tags.json` (`PLEXBOT_BOOK_TAGS_FILE`, memory-only under the test runner),
  keyed `<lower-cased path>|<size>|<rounded mtimeMs>` from `fs.promises.stat`. A hit refreshes its
  last-seen time at most once a day, so a warm build does not rewrite the file, and entries unseen
  for 30 days are pruned when it is written.
- **Failures.** A file ffmpeg ran on and could not open is cached as `{ failed: true }` for that
  size and mtime and tried again after 30 days or when the file changes. Two live files hit this:
  Japanese drama CD files whose paths are 284 characters, which ffmpeg-static 4.4.1 cannot open
  even with the `\\?\` prefix while `fs.stat` succeeds; before the negative entry, every build
  spent 2 spawns on them. A stat failure (an unmounted drive, a path that is not local to the
  bot), a timeout or a spawn error uses the newest good entry for that file at any size or mtime,
  and is retried next build. There is no fallback to reading over Plex in this round.
- **Budget.** `read()` resolves when every job is done or `budgetMs` has passed, whichever is
  first, and never throws. `bookLibrary` gives it 45 s (`TAG_BUDGET_MS`) on every build; warm
  builds read the cache in milliseconds, so only the first version 3 build, or one after many new
  albums, waits. Measured cold on the live library: 12.5 s for 225 albums, 223 read and 2 failed.
  Reads still running when the budget ends finish in the background; when they added entries,
  `scheduleTagRebuild()` runs one more build after any build already running (`after: 'current'`),
  at most one per 10 minutes (one inside that gap is deferred to its end rather than dropped,
  since nothing else would rebuild for a day), and none while audiobooks are off.

### Metadata layers (`helpers/bookMetadata.js`)

`resolve(work, layers)` decides every displayed `title`, `author`, `narrator`, `edition`,
`publisher`, `series` and `sequence`, starting from `work.detected` and recording where each came
from in `work.sources`. It never touches `id`, `aliases`, `folderKey`, `parts`, `kind` or
`confidence`. Per field, highest first:

| Rank | Source | `sources` | Rule |
| ---- | ------ | --------- | ---- |
| 1 | the work's override, `works[<id or alias>]` | `override` | Always wins. `null` means none, except for `title` and `author`. |
| 2 | the author's override with an `order`, `authors[slug(detected author)]` | `override` | Sets the series and number of each title its `order` names, matched by slug against the detected title. |
| 3 | detection: tags, then Plex, then the folder | `tag`, `plex`, `folder` | As described above; `album` and `plex-artist` are shown as `plex`. |
| 4 | the author's override without an `order` | `override` | A series for that author's books that have none. |
| 5 | Calibre (`calibreOf`): the owner's pin, then the index's current record for the read-along pointer's Calibre id, then the index's exact match, then the pointer's own `meta` (also used whenever the index is off) | `calibre` | **Fills blanks only**: title, author (several joined with " & "), series, and the series index only beside Calibre's own series name. Never the publisher. A pin to none gives no Calibre details. Likely matches never fill a field. |
| 6 | the online lookup's cache entry | `online` | **Fills blanks only**, through `bookLookup.compare()`: title, series, number, narrator, publisher. |

A field the owner set, even to none, is locked and never filled from below. **The one change
Calibre or online may make to an existing value is a guarded case fix of the title**, only when
the title's source is `tag`, `plex` or `folder` and `caseFix(local, candidate)` holds: the two are
equal by `bookLookup.caseKey` (case, accents, spacing and punctuation ignored), the candidate has a
lower-case letter, and `bookCatalog.smartTitle(candidate) === candidate`. The lower-case condition
is stricter than the plain `smartTitle` test, because `smartTitle` returns an all-capitals title
unchanged and "WORDS OF THE TIDE" would otherwise replace "Words of the Tide". Tests pin both
directions: "Words Of The Tide" becomes "Words of the Tide", and never the reverse.

Calibre ranks below detection because Calibre titles can be worse than the folder's: the live
record #350 is titled "The once and future king", and #299 was titled "Mistborn" while holding The
Final Empire (the owner has since renamed it). Either would have replaced a good title. On the
version 5 real-data check the Calibre layer changed no displayed field: nothing was blank, and the
case-fix guard held. A pointer counts whether it came from `!book link` or from the
automatic match, and a stale pointer under an old link is ignored (`pointerUsable`).

Online only fills because online and local disagree in ways that are not mistakes: Edgedancer is
#0.5 locally and 2.5 on Audible, and Audible spells "Murderbot Diaries" without "The".
`compare()` labels each proposed field `none`, `fill`, `same`, `case-fix`, `equivalent` or
`differs`, and `resolve` applies `fill` and the guarded `case-fix` only. A number fills only beside
its own series: next to another series it is `differs`, as with the owner's "Hyperion Cantos"
against Audible's "Hyperion". No online narrator is applied when Audible says "full cast" (more
than three names), or when the work's edition is a cut-short cast list (edition set, narrator
null, edition not a publisher), or an Audible answer could name one member of the Mistborn cast.

Where it runs:

- **Inside every build.** `bookLibrary` reads `store.metadataContext()` after the build's last
  await, right before `replace()`, and stores `resolveWith(work, ctx)` for every work, so a new
  catalog shows the owner's edits and the Calibre and online fills at once, and a
  `refreshMetadata()` straight after a build changes nothing. With the overrides file broken
  (`ctx.error`), the build keeps `applyOverrides`' result rather than resolving without the
  owner's edits.
- **`refreshMetadata()`** re-resolves the stored works with no Plex call, persists only when a
  field or a source changed, and refuses while the overrides file is broken. It runs after every
  `!book edit`, after a lookup batch that changed an entry, and after `!book edit <work> lookup`.
- `layersFor` asks the lookup with the work as it stands without the online layer, because the
  cache entry's query key comes from that title and author.
- A successful `!book link` calls `refreshMetadata()` too (commands/book.js/text.js `doLink`), so a
  new Calibre fill shows at once.

### Online lookup (`helpers/bookLookup.js`)

Off unless `audiobookOnlineLookup`. Only proposes: it never writes a catalog field. Measured with
the live library's saved Audible answers through a stubbed `fetch`, inside a real build: 21
requests in 20.7 s, 4 edition matches, 2 book matches, 15 not found, 1 skipped (the podcast), the
build itself returning in under 600 ms without waiting. Nothing was replaced; 4 blanks were filled
(publisher Audible Studios on two Hyperion recordings, and series "Once and Future King" and
publisher Naxos AudioBooks on T. H. White). The bot has never sent a live request.

**The request.**

```
GET https://api.audible.<tld>/1.0/catalog/products?title=<t>&author=<a>&num_results=10
    &products_sort_by=Relevance&response_groups=contributors,product_attrs,product_desc,product_extended_attrs,series
```

- TLD by `audiobookLookupRegion`: us `com`, ca `ca`, uk `co.uk`, au `com.au`, fr `fr`, de `de`, jp
  `co.jp`, it `it`, in `in`, es `es`. The region also sets the language a candidate must be in.
- Headers `User-Agent: Plex-Discord-Bot-BookCatalog/<package.json version>` and
  `Accept: application/json`; `redirect: 'error'`; `AbortSignal.timeout(10000)`; a body over 2 MB
  is refused.
- **Sent:** the title with bracketed edition markers and a leading local series name removed, and
  the author with initials spaced ("T.H. White" becomes "T. H. White", which the store finds more
  of). **Never sent:** paths, Plex ids, work ids, Discord ids, user names, the narrator.
- A 200 with `products: []` is "not found", not an error. 429 or 503: wait `Retry-After` (seconds
  or an HTTP date, capped at 60 s, 5 s when absent), retry once, then `rate-limited`.
- The endpoint is the unofficial one the Audible app, Audiobookshelf and the Plex Audnexus agent
  use: no account, no key and no published terms or limits (the only terms found are an archived
  2014 copy that restricts data mining). Hence opt-in, cached, title and author only, one request
  a second. Audnexus is not queried; a tag ASIN is kept in the cache entry as `tagAsin` for later.

**Eligibility,** checked before any request, the reason kept: `kind` is `book` (`not-a-book`, so
podcasts never), no open doubts (`doubtful`; `bookCatalog.openDoubts`, the same test the rescan's
doubt lines use, leaves out `split` and every doubt on a work whose title or author the owner set),
an author (`no-author`) that is not a publisher (`publisher-author`), a title
(`no-title`), not excluded (`excluded`), and not all of title, series and narrator set by the
owner (`locked`). Skipped works are counted but never written to the cache, so a work that is
ineligible for a while keeps a good cached answer.

**Matching** (`matchProducts`, pure):

1. **Candidates:** the region's language, not abridged, a `SinglePartBook` or `MultiPartBook`,
   released by today, an author matching by letters only (a "- translator" credit is ignored, and
   a comma does not split a name, so "Tyler, The Creator" stays one), and a title equal by
   `normTitle` (lower case, accents folded, `&` as "and", brackets and a matching series prefix
   dropped, punctuation and a leading "the" dropped), or at least 92% similar by Levenshtein when
   the local title is over 12 characters. A candidate with " & " or a trailing number ("Hyperion
   & Endymion 4") is rejected unless the local title has one too. More than 3 distinct titles
   left gives none (`too-many-works`).
2. **Edition:** runtime within `max(3%, 10 min)` of the local total, widened to 10% when a local
   narrator surname is among its narrators or the publisher matches. The closest wins; two within
   1% of each other with different narrators downgrade to a book match. Supplies title, series,
   position, narrators (up to 3 joined with ", ", more is "full cast"), publisher, ASIN and
   runtime.
3. **Book:** no edition passed, and every candidate agrees on series and position (the `series[]`
   entry named like `publication_name`, else the only one with a position; a universe entry with
   no position is skipped). Supplies title, series and position only.
4. **None** otherwise (`no-results`, `no-candidates`, `disagree`).

A position that is not one number (`1-5`) is an omnibus: the series fills with no number.

**Cache** `data/book_lookup.json` (`PLEXBOT_BOOK_LOOKUP_FILE`, memory-only under the runner), one
entry per work id: `{ queryKey, region, fetchedAt, outcome, reason, asin, fields }`, the fields
being only the picked factual ones. `queryKey` is a SHA-1 of the region, the normalised title and
the normalised authors, so a case-only title fix keeps it and a real change of title, author or
region forces a fresh lookup. The series prefix is deliberately left in the key, or a series
filled by a lower layer would change it every time.

| Outcome | Kept for |
| ------- | -------- |
| `edition`, `book` | 180 days |
| `none` | 30 days |
| `error` | 1 day. An error on a work that already holds a good answer for the same query keeps that answer and adds `failedAt` and `lastError`, with the same 1-day backoff. |

Entries are found by id, then by alias; `get()` copies one found under an old id to the new id.
`get()` returns nothing while the setting is off, so turning it off hides every online fill at
the next refresh or build without deleting the cache.

**Queue.** `refresh(works, { force })` makes one request at a time, at least 1 s apart, stops
after 3 failures in a row (the rest come back `deferred`, with `stopped: true`), and is single
flight: a call while a batch runs gets that batch's promise. `bookLibrary` queues a batch after
every build while the setting is on and never awaits it. One batch runs at a time and at most one
waits behind it, since a batch reads the whole stored catalog when it starts; a manual relookup
already running is waited out first. A batch that changed any entry calls `refreshMetadata()`.
`library.onlineBatch(report)` hands `!book rescan` the batch its own build queued, which it waits
on for up to 60 s. Every failure falls back to the lower layers, with a warn log naming only the
title and author.

**Known gap.** `refresh()` reads only `opts.force`, and the shared `instance()` is built with
`overrideOf = () => null`, so the `{ overrideOf }` `bookLibrary` passes is ignored and the
`locked` and `excluded` reasons never fire live. Excluded works are not in the catalog anyway; the
only effect is that a work whose title, series and narrator are all owner-set is still looked up,
where only a blank publisher could fill.

### Owner edits: `!book edit` (`commands/book.js/edit.js`)

`!book edit` and `/book edit` write `book_overrides.json` through `editOverrides(mutator)`, then
call `refreshMetadata()`, so a metadata edit shows in the reply with no rebuild. Owner only, and
unlike `/book rescan` there is no bootstrap: with `ownerId` blank it refuses.

| Form | Writes |
| ---- | ------ |
| `<work>` (no field) | nothing; shows each field with its source ("your edit", "your author-wide edit", "file tags", "Plex", "folder name", "Calibre", "online"), a "Section:" line with what decided it, a "Calibre:" line (the match and how, "none, by your edit", ambiguous candidates, or a pin that no longer holds), the doubts, and the other recordings of the title |
| `title`, `author`, `narrator`, `publisher <value>` | that key; `narrator none` and `publisher none` write `null` |
| `series <name> [n]` | `series`, and `sequence`: the number, `null` for a range such as `1-5`, or removed when no number is given so the detected one shows. `series none` writes both as `null`. |
| `author-series <name> [n]` | `authors[slug(detected author)] = { series, order: { <detected title>: n } }`, merged across calls; no number renames the series and keeps the order; a range is refused, since an order needs one number |
| `genre <section>` | `works[id].genre` on every recording of the title; at most `GENRE_MAX` characters, whitespace collapsed; `genre none` is refused (use `clear genre`) |
| `author-genre <section>` | `authors[slug(detected author)].genre`, beside any `series` and `order` (`writeAuthorGenre`) |
| `calibre <id\|none>` | one recording: `calibreId` (a number, or `null` for none) plus `calibreUuid` and `calibreLibrary` from the index's saved copy, then `calibreIndex.rematch()`. Saved even while the index is off or the copy lacks the id; the reply says so |
| `clear <title\|author\|narrator\|publisher\|series\|author-series\|genre\|author-genre\|calibre\|all>` | removes the key so the field falls back one layer; `all` removes the seven metadata keys and keeps `exclude`, `partOrder`, `pinId`, `genre` and the Calibre pin; `author-series` removes the author entry; `calibre` removes all three Calibre keys |
| `exclude` / `include` | `exclude: true` and `folderKey`, or removes both; then a forced rebuild queued behind any running one |
| `lookup` | nothing; `refresh(targets, { force: true, overrideOf })`, then a refresh |

- **Where an edit lands.** `works[<current id>]`, or the detected id a `pinId` sits on, since
  `applyOverrides` reads entries by the detected id. The same fields are removed from entries under
  the work's other ids, because `resolve` merges them and an older one would show through a
  cleared field.
- **Title and series reach every recording** with the same normalised title and author (both
  narrations of The Fall of Hyperion), and the reply names them. `author`, `narrator`,
  `publisher`, `exclude`, `include` and `clear all` need one recording; for a title with several
  and no exact id the reply lists the ids.
- **A whole series.** One `author-series` command per book builds the order. Checked on the live
  snapshot: four commands ("Hyperion ... 1" to "The Rise of Endymion ... 4") left only
  `authors["dan-simmons"] = { series: "Hyperion Cantos", order: { Hyperion: 1, "The Fall of
  Hyperion": 2, Endymion: 3, "The Rise of Endymion": 4 } }` in the file; all 7 Dan Simmons works
  showed Hyperion Cantos #1–4 at once with source `override`; no id and no other work changed;
  and a rebuild afterwards renamed nothing and kept the edit. A hand-written author key that slugs
  the same is folded into the slug key. A work's own `series` edit still wins, and the reply lists
  such works.
- **`exclude` and `include`** call `rebuild({ force: true, after: 'current' })`, so exactly one
  build follows any build already running. `exclude` writes the work's `folderKey` beside
  `exclude: true` (`applyOverrides` honours either), and `include` removes both. `include` also accepts the id of an excluded work, matched against the `works` keys
  with `exclude: true`, since the work is no longer in the catalog. The exclude reply counts the
  listeners in the current guild with a place saved (left out in a DM, because `bookmarks.js` has
  no "all marks of a work" lookup); the places are kept.
- **`lookup`** answers "the online lookup is off" without the setting, waits up to 60 s for a
  running batch (`waitForBatch`; every build starts one), passes each work's override as
  `overrideOf`, and otherwise names per recording what was filled, or why it was skipped
  (`SKIP_REASONS`).
- **Parsing.** Unquoted, the work is the text before the earliest field word whose arguments parse
  and whose leading text names a work, an exact title or id first and then any match, so "The
  Narrator Wars narrator X" edits that book rather than a book matching "The". A quoted first token
  is always the work. The slash form takes `value` whole and `position` apart, so
  `/book edit field:series value:Area 51` is a series called "Area 51". The doubt line's fix hint,
  `!book edit <id> exclude`, parses as written.
- Replies name works by title and id only, never a folder or the file's path, and
  `editOverrides`' errors are path-free.
- The show form's doubt line uses `admin.js`'s exported `doubtReason`, the rescan's path-free
  wording. Its series line names one source when the series and its number both come from the
  author-wide entry ("your author-wide edit").

### The rescan reply

`rescanText` (`commands/book.js/admin.js`) keeps its old lines and adds, after the part-order
line:

- `⚠️ Doubtful groups, catalogued anyway (N):`, then up to 5 lines of the form
  `• **Title** (`id`): <reasons>. Fix: `!book edit <id> exclude`, or a title or author edit.`, then
  "and N more". Wording per code: `mixed-artists` "tracks by A (11) and B (1)"; `music-genre`
  "music genre on <album titles>"; `generic-folder` "folder name "<leaf>" is generic and spans N
  albums", or "its folder is the top of a drive"; `generic-title` "the title "<t>" looks like a
  folder name"; `no-author` "no author found"; and, from version 5, `title-credit`,
  `author-credit`, `author-shelf` and `narrator-not-person`. A `split` doubt is left to the split line, and a
  code added later is skipped rather than printed raw. **A work whose title or author the owner
  set (`sources.title` or `sources.author` is `override`) is no longer listed**, since the fix
  hint offers exactly that edit and the warning would otherwise repeat on every rescan. An
  author-level series or a Calibre title does not silence it.
- `✂️ Music split off a book folder (N): <album> (N tracks) from **<book>** ... Plex tags it as
  music, so it stays in the music library.`, from `report.splits`. An album with no title is "an
  untitled album", never its ratingKey.
- `🌐 Online lookup: ...`: counts of edition matches, book matches, not found, already looked up,
  skipped and failed, plus "Stopped after failures in a row" when it stopped. Then
  `🌐 Filled in online (N): ...` for works in this batch's `changed` list whose `sources` say
  `online`, so a fill from an earlier rescan is not repeated. After the 60 s wait the batch
  reports `{ pending: true }`, printed as "Online lookups are still running". Nothing online is
  printed while the setting is off. There are no "replaced" lines, because nothing online
  replaces a value.
- The long-groups line passes each key through `shownKey(key, meta.roots)`, which strips the
  longest matching section folder, falls back to the version 2 rule (below a folder named Music)
  for a catalog without `meta.roots`, and drops split pieces, which the split line already names.
  From version 5 it lists groups of 2 h or more, or with a median of 10 min or more (a group under
  2 h reads "X (1.2 h, tracks of 10 min)"), sorted by a likelihood tier (music genre last, then
  upload buckets, generic folders and single files) and capped at 5, then "N more". On the real
  rejected list Bo Burnham's "what" comes first, then the soundtrack folders.
- Never printed: full folder keys, drive letters, Plex ids, the overrides file's path. A test
  checks every line for drive letters, backslashes and root paths.

The start message is "about 20 s, up to a minute the first time after an update", plus "Then it
looks books up online, up to a minute more." while the setting is on.

Known and unchanged from `bad7656`: the long-groups line lists keys relative to their section, so
two sections can both show as `Music/Music/music-uploads`. Build notes are logged as "Audiobook
catalog: ..." (they were "Audiobook overrides: ...").

### Finding a work: search tiers and typos (`helpers/bookSearch.js`, `bookEngine.pickWork`)

`/book play <text>` resolves through `resolveWork` and `pickWork` in `bookEngine.js`, over the
hits of `bookCatalogStore.findWorks`. `pickWork` takes the first tier that leaves anything:

1. The exact title, with a leading article dropped on both sides ("the mythos" gives Mythos; the
   old code started Heroes through its polluted author field). Every title whose bare form equals
   the bare query is in this tier, so "odyssey" asks between Fry's Odyssey and Homer's The Odyssey
   (v5 shortened Fry's title, and taking the letter-for-letter match hid Homer's). A match found
   only by dropping the title's article ("voyage" for The Voyage) asks together with the titles the
   query starts (Voyage: Retold Tales). A query that normalises to nothing ("???", "潘") answers
   not-found before `findWorks`, whose empty query is every work.
2. `<series> <n>`, `#n`, `book three`. A number the series lacks answers `ambiguous` with "<Series>
   has no #n in the library. It has #1, #6, #7. Pick one:".
3. `namedGroup`: a query naming a whole series (its full name or first words, without article or
   `<author> - ` prefix) or an author (full name or surname), applied only when every hit belongs to
   it. It resumes the asker's newest unfinished bookmark there, else the lowest unfinished whole
   number of a single series (a number counts as read once any edition of it is finished), else
   lists choices with "…and N more; `/book library X` lists them all". Queries under 3 characters
   name nothing, and a number only goes with a series.
4. Title prefix with articles ignored on both sides.
5. Word prefix.
6. Every hit.

Any tier left with several works picks the one the asker alone has in progress. `CHOICES_MAX`
caps the buttons.

**The typo fallback** (`suggest`) runs only when `findWorks` finds nothing. It matches per token by
Damerau-Levenshtein (1 edit for 4 to 7 letters, 2 for 8 or more, a swap counts as 1, a doubled
letter is forgiven), plus a spaces-removed compare over titles and series ("whale fall", "murder
bot"). A single typed word only matches an author's surname, whole, so "auto" no longer finds
Autumn Bardot. The engine answers the new code `suggest` (`ok: false`, choices shaped like
`ambiguous`), rendered by `play.js` `choiceRow` as play buttons. **A suggestion never starts a
book**, an owner decision of 2026-10-27. The same fallback feeds `titleChoices` autocomplete and
`index.js` `notFoundText`, the text-only answer of `finish`, `forget`, `link`, `marks` and
`unmark`, which lists ids to copy.

**Unknown subcommands** (`unknownCommand`). The whole line is tried as a title first, then the rest
of the line after the unknown word: each through `strictGuesses` (the exact title with articles
dropped, `<series> <n>`, a whole series or author in the order `/book play` would choose, then
titles whose words the line's words all start, so "read" does not match every "Read by ..." title),
then the typo fallback. The answer is 'Unknown book command "read". Did you mean `!book play
Artificial Condition`?' with up to 5 play buttons; nothing starts from here. "whale fall" offers
Whalefall, "murderbot 2" Artificial Condition, "mistborn" the asker's Mistborn book in progress,
"oath bringer" Oathbringer. A word within 1 edit of a handler name (4 or more letters) gets "Did
you mean `!book pause`?", unless the whole line is also a strict title match: "exit strategy"
gets "Did you mean `!book play Exit Strategy` or `!book edit strategy`?" with the book's button.

**`!book link` with no book.** `auto`, `off`, `id:N`, `isbn:N` or a path alone applies to the
guild's session, else the asker's newest bookmark, and the reply leads "📖 For **Title**, the book
playing here:" or "…, your most recent book:". A title that matches exactly still wins, so a book
titled "Off" is described.

**Short button keys.** Some real ids are over 100 characters, and Discord silently dropped their
buttons ("stephen fry" listed 4 books with 3 buttons). `choiceRow` uses `~<16 hex of sha1(id)>`
(`shortKey`) when `book:play:<id>` would pass 100 characters, and `ctx.workId` resolves it. The
ended card's Resume and Mark finished buttons and the shelf's Resume buttons do the same, and the
engine's `finish` resolves a short key too. `byShortKey` tries current ids first, then every
alias, so a button or library pick made before a rebuild moved the id still finds the work.
`suggest` and `namedGroup` clip a query to 120 characters (no title is longer than 106), so a
pasted wall of text cannot block the event loop.

**Typed text in the log.** Autocomplete calls `commandLog.noteTyped({ userId, command, sub,
text })`; the next slash invocation of that command and subcommand by that user carries
` [typed "…"]` in its logged args. Memory only, 2-minute TTL, used once, skipped when the args
already contain the text.

Real-data check on copies of the live catalog, bookmarks and overrides, through the real `!book`
entry point with fake voice: 24 queries behaved as above, including "play Rouge Protocol" (Did you
mean, nothing started), "mistborn" (resumes The Final Empire), "sanderson" (resumes the newest in
progress) and "auto" (no suggestion).

Known gaps: a partial first word of a series still goes to the title-prefix tier ("mistbor" starts
Mistborn - Collected Tales); there is no alias table ("wot"); a series or author query reads
bookmarks through `bookmarks.get()`, which can trigger the one-time alias re-key write; a loose
third suggestion can appear ("oddysey" also offers House of Odysseus).

### The Calibre index (`helpers/calibreIndex.js`, `calibreMatch.js`)

Off unless `audiobooksEnabled`, `audiobookCalibreSort` and `calibreUrl` are all set
(`enabled()`). The owner decided on 2026-10-27 to build it while it covers only 4 of 73 works,
and to curate Calibre later, format-less records included.

**Reading.** GET only, through `calibreClient` (the new `searchPage(query, { num, sort, order })`
returns `{ ids, total }`; `search()` wraps it). A full read is a token search, one book's details,
a search for every id, and one details request per 100 books (`BATCH`): 7 requests for 335
books, 2.8 s. The token is `<total>:<topId>:<last_modified>` from
`/ajax/search?sort=last_modified&sort_order=desc`, so an unchanged library costs 2 requests. An
edit and a deletion that cancel out in `total_num` are still caught by the top book's
`last_modified`; two edits to different books in the same second wait for the next change.

**When it runs.** After each catalog rebuild (`afterRebuild()`, never awaited), on a 15-minute
unref'd interval (`CHECK_INTERVAL_MS`), and on `!book calibre refresh`. `refresh({ force })` never
throws, is single flight, and returns `skipped: 'off'` or `'backoff'` without a request.

**Calibre closed.** The saved copy stays in use. Automatic retries back off 15, 30, 60 min, then
2 h at most (`BACKOFF_MAX_MS`), with one log line per outage; a forced refresh ignores the
backoff. The back-off is timed from when the failed check ended and the interval fires on its
own grid a moment earlier, so a tick within a minute of the end counts (`BACKOFF_SLACK_MS`): the
tries land at 15, 45, 105 and 225 min, where they used to land at 30, 75, 150. `!book calibre`
on a library never read says why the last try failed ("asked for a login") as it tries again.

**The setting changes.** The stored catalog holds what Calibre filled in, so the index remembers
whether it was on (`syncEnabled`). A flip, seen by a `configStore.onChange` listener at once or by
the next tick, refresh or rebuild, runs `refreshMetadata` (after a rematch on the way on): the
Calibre fills go when it is turned off and come back when it is turned on.

**Cache** `data/book_calibre.json` (wrapper key `calibre`): `{ libraryId, token, fetchedAt,
checkedAt, books: { id: slim }, matches: { workId: match } }`. A slim record is `{ uuid, title,
authors, series, index, tags, isbn, formats (lower case), last_modified }`. Every match carries
`libraryId` and `uuid`, and every reader (`metadataFor`, `genreOf`, `readAlongPick`) skips a match
whose record now has another uuid, which a reused id over a copy rematch could not run on would
otherwise attach. A read-along pointer counts only for the library it was made in, and only
while the record at its id has the uuid the pointer saved (`source.uuid`, kept outside the
fingerprint), so a switched or rebuilt library leaves the pointer's own copy standing.

**Matching** (`matchWork`, pure), first that holds:

| Method | Verdict |
| ------ | ------- |
| owner pin (`works[id].calibreId`), or a pin to none | exact, or `none` |
| `!book link` to a Calibre id | exact |
| the read-along pointer's Calibre book | exact |
| ISBN | exact |
| cleaned title plus the author's surname | exact |
| series, number and author | exact |
| one volume against the whole set, or title overlap of 0.6 or more, plus author | likely |

- **The series-name trap.** A main title that is only a series name is never compared on its own,
  so "Mistborn - Collected Tales" does not match a record titled "Mistborn".
- **Subtitles.** A main title alone counts only when one side has no subtitle, so "Heroes: X" and
  "Heroes: Y" stay two books.
- **Surnames.** The surname must be the last word of one of the record's authors (an author
  "Jordan" no longer finds Jordan Weisman).
- **Authors written surname first.** Calibre stores authors as "Weir, Andy" or "Snell, D.L.",
  whose last word is the given name, so until 2026-10-29 The Martian (record #351, "Weir, Andy")
  never matched the catalog's Andy Weir. Each Calibre author now goes through the same reading
  as a catalog author (`authorNames`, with `bookCatalog.unsortName` shared with `cleanAuthor`):
  one surname (a particle such as "Le" allowed) and up to 3 given words, with an initial among
  them when there are several, is one person written surname first. A "Jr." or a credential such
  as "LCSW" is dropped first, a role word makes the text a credit list, and "Homer, Robert
  Fagles" stays two people. `displayAuthors` shows and fills them given name first ("Andy
  Weir"). Known gap: "Homer, R. Fagles" with no role word reads as one person, "R. Fagles
  Homer", as `cleanAuthor` reads it too; no record in the owner's library has that form. Every
  refresh and rebuild rematches from the saved copy, so a change to this rule needs no cache
  version bump.
- **Translations.** A record naming the work's translator outranks the others; a record claimed by
  two translations stays with the one it names, or is ambiguous for both. Several narrations may
  share one record. Comments are not read, so a translator named only in a blurb is not seen.
- **Equal best scores are `ambiguous`** and never picked. Podcasts are skipped.

**Following the catalog.** `rematch()` recomputes every match from the saved copy after each
rebuild, pin and link, with no request. Works are found by id, then alias. A deleted record or a
library switch drops its matches. A pin whose uuid changed, whose record is gone, or that was set
in another library gets `problem` (`uuid-changed`, `missing`, `other-library`) and is never
replaced. After a pin to an id the copy lacks, the stored uuid stays empty until the owner pins
again.

**What reads it.** `metadataFor(work, pointerId)` for the metadata layer (exact or pinned only;
`undefined` means the index has no say), `genreOf(work)` for the sections, and
`readAlongPick(work)` for the read-along (an exact match with an EPUB, used only for a work with no
pointer). `bookLibrary` starts and stops it inside try blocks and hands it every rebuild;
`app/utils.js` stops it on shutdown; a successful `!book link` rematches.

**`!book calibre`** (`commands/book.js/calibre.js`, owner only with `ownerId` set, stricter than
`rescan`). Reads the saved copy only, so it never waits on Calibre. Header "📚 Calibre matches · 80 audiobooks: 4
exact, 0 pinned, 0 likely, 0 ambiguous, 76 with no match", the copy's size and read time, whether
Calibre answered at the last check (with the next automatic try), then pins to check, ambiguous
works with candidate ids and titles, the works with no match, and a tip. `all` adds the matched
works; `refresh` starts a read and replies at once. Cut into messages of at most 1,900 characters,
5 at most. Names books by title and id and records by id and title, never a path.

Real-data check against live Calibre (read-only, 300 ms between requests) and the 81-work
version 5 catalog: 4 exact (#299 The Final Empire and #1 The Way of Kings by title and author, #7
The Eye of the World through its `!book link` stored under the old id and found through the alias,
#350 The Once and Future King), 0 likely, 0 ambiguous, 76 none, 0 wrong. A what-if adding one
synthetic ebook per work to the real 335 records gave 55 of 72 correct, 12 ambiguous (all from
duplicate same-title records in the test data), 4 none and 1 arguable miss (the Oresteia
collection took the plain "The Oresteia" record).

### Library sections (`helpers/bookSections.js`)

The field is called genre and the grouping sections, because "shelf" already means a listener's
own `/book shelf`. Per work, the first source that names a section wins:

1. podcasts are always "Podcasts";
2. the owner's `works[id].genre` (by id or alias);
3. the owner's `authors[slug].genre`;
4. the owner's folder: the deepest folder between the work's root and the folder all its files
   share that holds works by 3 or more authors ("Mythology", "Myth Retellings"). Author folders,
   reversed author folders ("White T.H") and part folders never count;
5. the tags of the exact or pinned Calibre record;
6. `work.genres` (embedded or Plex);
7. the tags of a likely Calibre match;
8. the majority section of the work's series siblings that got one from 5 to 7, then the section
   all of the author's other placed works agree on;
9. "More books".

**The allowlist** maps whole tag segments, case aside. A tag is cut on `;`, `,`, `/` and ` - `,
never on `&` ("Fantasy & Magic" is one segment), and the first section in list order that any
segment names wins: Fantasy, Science Fiction, Mythology, Horror, Mystery & Thriller, Classics,
Nonfiction. "Drama" counts for Classics only from embedded genres. A segment naming no section
("Fiction", "General", "Audiobook", "Epic", "Literature", age bands, store tags) counts for
nothing, so a record tagged Poetry and Epic is Classics and never Fantasy.

`groupBySection` puts the biggest first, Podcasts then "More books" last, and merges names
case-insensitively. `sectionsNow()` reads the stored catalog, overrides, `meta.roots` and the
index.

On the 81-work real-data catalog: Mythology 42, Fantasy 14, Science Fiction 14, Myth Retellings 9,
Mystery & Thriller 1, Podcasts 1, More books 0. By source: folder 51, series 13, author 7, tags 6,
Calibre 3, podcast 1.

### The library view (`commands/book.js/library.js`, `helpers/bookLibraryButtons.js`)

`libraryReply(userId, text, { cmd })` returns `{ content, components }`.

- **Landing** (no filter): a header, one line per section (name, count, hours), Podcasts last, an
  "Open a section" select (25 options at most; with more sections the text still names all) and a
  "▶ Play a book in progress…" select of the asker's unfinished books, newest first.
- **A list** (a section or a filter): books outside a series sorted by title with articles
  ignored, then each series under `*Series* · Author`, series sorted by the name the heading shows.
  Pages hold `PAGE_WORKS` (25) works and 1,900 characters at most; a heading always stays with its
  first book, and a page opening inside a series repeats the heading with "(cont.)". Each page has
  a "▶ Play one of these…" select whose values are `bookSearch.shortKey(id)`, ◀ n/N ▶ and
  "📚 All sections". Lines keep the old `#n Title (narrator) · 19 h 45 m · 50%/✅` style.
- **Filters** (`parseFilter`): text that is exactly a section name is that section, even when it
  is also a keyword. Otherwise `author:x`, `series:x`, `section:x` or `genre:x` (a value runs to
  the next keyword, or quote it), `unread`, `listening`, `finished`, `short` (under 5 h), `long`
  (20 h or more), `podcasts`, and the remaining words, which are a section when they name one
  exactly or start or end with one ("fantasy sanderson"), else a `findWorks` search. If the edge
  reading finds nothing, the words are tried whole (`edgeOf`). Every part narrows. No match gives
  the search layer's "Did you mean" buttons, else the section names and the keywords.

**State.** `remember(view)` keeps the view `{ userId, cmd, query, page }` under an 8-hex token for
1 hour after its last use (`TTL_MS`, sliding), 500 views at most (`MAX_VIEWS`), in memory only.
custom ids:

| custom id | What |
| --------- | ---- |
| `book:lib:open:<token>` | select; the value is the section's index in the landing the clicker saw |
| `book:lib:play:<token>` | select; values are `~` plus 16 hex |
| `book:lib:page:<token>:<n>` | page button |
| `book:lib:home:<token>` | back to the landing |
| `book:lib:noop:<token>` | the disabled n/N label |

After the bot process restarts, or after the TTL, a click answers privately "This list has expired.
Run `!book library` again." (naming `/book library` for a slash list). `/restart` runs in the same
process, so the views survive it and old lists keep paging. **A play pick needs no view:** it resolves the
value against the catalog and plays through `bookButtons.playFromList`, which acknowledges with
`deferUpdate` and answers with a private `followUp`. The attempt that answered with `deferReply`
left Discord showing the picked option, so picking the same book again sent nothing; now the list
is redrawn with `editReply` while its view lives, which clears the pick and shows the new mark.
Slash replies stay ephemeral; a prefix list shows the asker's marks whoever turns its pages.

Real-data check on the 81-work catalog with copies of the bookmarks, overrides and Calibre index:
every message within 2,000 characters, 5 rows, 100-character custom ids and 1 to 25 select
options, with no heading cut from its first book. The landing was 539 characters (6 sections, 13
books in progress, 20 ms); the largest page 1,769 characters.

Known gaps: after the view expires a pick still plays but Discord keeps showing the picked option;
"Open a section" sends the section's position, which is turned back into the name shown when the
landing was drawn, so a section renamed or emptied by a rebuild in between opens as "Nothing here
any more."; `series:the long earth` reads "long" as the length
keyword unless quoted; a status filter that matches nothing gets the generic "Nothing in the
audiobook library matches" line; on a public prefix reply the landing's "N books of yours are in
progress" is worded for the asker while a pick plays for whoever clicks.

### Chapter labels on the card

`bookModel.chapters()` makes every part without embedded chapters one chapter, so the card used to
print a file index: "Chapter 240 of 319" on The Once and Future King, whose track says Book 4,
Chapter 7. `helpers/bookChapterLabel.js` `chapterLabel(work, ch, chs, { map, ms })` reads the track
or embedded chapter title with the read-along's own parsers (`readAlongModel.labelKey`, `partKey`,
`bookOfPart`) and returns `{ label, short, detail }`:

| Case | Label |
| ---- | ----- |
| embedded chapter with a recognisable name | "Chapter 21", "Prologue", "Interlude 3" |
| embedded chapter with a GraphicAudio code title | "Part 13 of 31 · Section 1 of 6" (Oathbringer), "Section 2 of 3" (All Systems Red) |
| podcast | "Episode 3 of 8" |
| a track naming a book | "Book 4 · Chapter 7 · The Candle in the Wind" |
| a track naming a chapter | "Chapter 21" (70 of the 83 tracks of The Way of Kings) |
| otherwise | "Part 7 of 19", with the track title after it when that adds anything |

The track title is dropped when it only repeats the label, the work title or series with the slot
number ("07.The Final Empire", "Fall of Hyperion 46: Epilogue"), or the words every track title of
the work shares (the podcast's "WBN WWW Childrens Adventure"). `short`, the label without its free
text, is what the one-line forms use: the ended card, the jump and goto replies, the resume text,
the shelf and the "can't find the file" message. The card bolds `short` and puts the detail after
it in plain text. `/book chapter` and its autocomplete keep the slot numbers and show
"240 · Book 4 · Chapter 7 · The Candle in the Wind", so the number to type stays visible.

When the read-along already holds a map for the work and the title names no chapter, the map's
section fills in ("Part 7 of 19 · Chapter 12"), by its key only, never the ebook's heading text,
because the card is public. `readAlong.cardInfo` hands the map over only when it is already in
memory: a card render never opens a text, and the engine strips the map from `view().text`.
`where()` (the jump and goto replies) never uses the map. A label that throws falls back to the
slot numbers and is logged once per work. Pure and cheap, since it runs on every card render on
the main thread.

### Bookmarks and what counts as finished

One flat record per `<discordUserId>::<workId>` in `data/book_bookmarks.json`: `absoluteMs` (ms
from the start of the work, the truth), a `hint` that pins it to a file (`ordinal`, `file`,
`sizeBytes`, `durationMs`, `trackRatingKey`, `partMs`), `speed`, `listenedMs` (real time),
`coveredMs` (book time, listened time times speed), `finished`, `finishedCount`, `finishedAt`, the
`guildId` of the last save, and timestamps. Part keys are never stored.

**Saves.** Every `audiobookSaveSeconds` (15) while playing, written only if the place or the
listening time moved by 1 s or more. Forced on start, every seek, pause, stop for any reason, part
advance, finish, sleep, voice loss, the listener leaving, an unsubscribe, a speed change, a switch
and `shutdown()`. Nothing relies on the `'exit'` event, which the `Stop-Process -Force` fallback of
`stop-bot.ps1` and `!restart` never fire, so a forced stop loses at most one save interval (a clean
stop through the pipe runs `shutdown()` and loses nothing), and the resume
rewind hides most of that. A `record()` with a non-finite position is refused and logged, so no
caller can write `NaN`. `setSpeed()` writes a bookmark's speed alone, at once: the Plex Media trap
runner puts a Slow Motion speed back through it on a book nobody is playing, and the place, the
hint and `updatedAt` stay, so that work keeps its turn in `lastInProgress` (the book a bare
`/book play` resumes) and `lastSpeed`.

**Durable writes.** A power cut or a BSOD can leave NTFS with a renamed file of zero length, which
`jsonStore` would quarantine and start empty, losing every listener's place. The bookmark store is
`durable`: the temp file is fsynced before the rename (1–3 ms on an SSD at a 15 s cadence), at most
once an hour the current file is copied to `.bak` first (only if it decodes, so a damaged file can
never replace a good backup), and a damaged main file is quarantined to `.corrupt-<ts>` and loaded
from `.bak` with `Restored Audiobook bookmarks from the hourly backup …`. A missing main file still
starts empty, so deleting it still resets. A failed write keeps the newer place in memory, retries
on the next save, sets `healthy()` false (the card shows a warning) and records `book-save-failed`
once per streak. Nothing is rolled back: rolling back would replay the same minutes on the next
resume for a disk fault.

**Resume** (`resolveBookmark`, first match wins): the hint's `trackRatingKey` and file basename;
then basename plus size; then a unique basename; then `absoluteMs` located in the current parts,
which survives an m4b re-ripped as mp3s. `hint.partMs` keeps the place inside the same file when an
override reorders parts. A place within 5 s of its part's end starts the next part at 0. A work
missing from the library stays on the shelf, marked. After a gap of more than 5 minutes the resume
rewinds `audiobookResumeRewindSeconds` (10), three times that after 24 h, and never at 0 or at the
start of new material, where it would replay the end of the old.

**Finished.** Only three things finish a work: the last part ending naturally, `/book finish`, and
the ended card's "Mark finished". No stop reason finishes anything. The rejected alternative was a
window near the end: on a 37 h 05 m book, `max(120 s, 0.5%)` is 667 s, so a sleep timer or a
`/book stop` 11 minutes before the end would have restarted the book next time. "Mark finished"
appears when the listener stops within 120 s of the end. Finishing is idempotent (a double click is
one finish), sets the place to the end and points the hint at the last part's end.

Where `/book play` starts (`resumeStart`):

| Case | Start |
| ---- | ----- |
| `from-start` | 0 |
| no bookmark | 0 |
| in progress | the resolved bookmark, with the rewind |
| finished, and the work has grown since (a podcast with new episodes, a re-rip with an added part) | the first new material, "▶ N new episodes since you caught up" |
| finished otherwise | 0, "You finished this on …, starting again."; `finishedCount` is kept |
| finished, then moved back with `goto` | the resolved bookmark, no restart |

Known limit: a finished work moved back by `goto` to within 5 s of the end of an earlier part reads
as new material. The start position is the same; only the reply wording differs.

**Stats** are read from the bookmarks, never kept in a second file. Hours listened is the sum of
`listenedMs` (pauses and blips add nothing), book hours the sum of `coveredMs`. In progress means
not finished and at least 60 s in. The leaderboard lists users with at least one bookmark saved in
this guild, because the bot has no GuildMembers intent and `members.cache` is not a member list;
rows with no listening and no finishes are dropped.

### Music and books sharing a guild

Music and a book never hold one guild's voice at once.

- **The runPlayback gate.** `runPlayback` asks `bot.books.blocksMusic(message)` after its member
  check and before `pickVoiceChannel`. While a session exists in the guild (`starting` included)
  the gate leaves the track queued, clears `isPlaying`, `waitForStart` and `waitForStartMessage`
  (left true, the first would make every later producer queue silently and the second would
  restart a run the gate just refused), records `music-gated-by-book`, and answers the message
  exactly once, because every producer leaves the acknowledgement to `playSong`. On the slash path
  that reply is what closes "thinking…". The short line, "📚 Queued behind <name>'s book (N
  waiting).", is always sent; the long explanation is added at most once per 30 s per channel.
- **`/book play` refuses while `bot.musicBusy()`** ("Music is playing here. Stop it with !stop,
  then /book play"). `musicBusy()` deliberately ignores `bot.dispatcher`: after `!stop` a
  stopped Buffering player stays non-Idle for 9–78 s, but `Bot.stop()` has already destroyed the
  connection, so counting it would refuse `/book play` right after the user stopped the music.
  `loadingRuns` covers a first track that is still joining, which `isPlaying` misses because it is
  set only once the stream opens.
- **Queued music after a book (decision D1).** Only an explicit `/book stop` or the card's Stop
  hands voice back to queued music, through a plain channel-shaped message on the real text
  channel, never an interaction adapter whose token may have expired. Sleep, idle-leave, voice
  loss, finishing and a delegated `!stop` never start music.
- **Generic commands (D2).** `!pause`, `!resume`, `!skip` and `!stop`, and the old music card's
  Pause/Resume, Skip and Stop, call `bot.books.routeGeneric(cmd, message)` first. With a book in
  the guild and a caller who may act, the book is acted on: `!skip` is one chapter forward and
  ignores a count; `!stop` ends the book (reason `generic`) and also clears the music queue. A
  caller who may not act gets a refusal naming the listener: `!pause`, `!resume` and `!skip`
  change nothing, and `!stop` leaves the book playing but still clears the music queue. Only with
  no book in the guild do the music commands run as before. The old card's toggle asks the book for its state,
  because `bot.isPaused` is always false during a book and a parked book could never be resumed
  from it.
- **Hitster.** `helpers/voiceClaims.js` keeps the two apart both ways: Hitster claims a guild only
  while a game is in state `playing`, the audiobook from `starting` on. Hitster refuses create and
  start with "📚 <name> is listening to a book in this server. Hitster can start after `/book
  stop`." The claim label is a plain display name, never a mention.
- **Backstop.** If anything still subscribes another player to the book's connection, the book's
  player goes AutoPaused, not Idle, and its `'unsubscribe'` listener parks and saves.

### Keeping books out of music

Membership in the catalog, never duration. A length rule drops hour-long music mixes and still
misses books cut into 6-minute chapters. `longForm.enabled()` is true when
`audiobooksExcludeFromMusic` is not `false` and the catalog index is non-empty. The catalog is
built only while `audiobooksEnabled` is on, so a default install sees no change; once a catalog
exists, turning audiobooks off does not let books back into music, and only
`audiobooksExcludeFromMusic: false` does. Podcast artists are excluded at artist level, so every
album by that artist, a soundtrack album included, is treated as long-form unless an override
says otherwise.

**Plex-side**, where counts and paging matter, a fragment `album.id!=<a,b,…>&artist.id!=<x,…>` is
appended to the URL: `!list` browse (client filtering would break its full-page offset rule) and
`plexTags.countTracks` / `sampleRandomTracks`, which share one private URL builder so the two can
never disagree (`/vibe` discovery, `/tags coverage`). The fragment names only fully catalogued
albums and catalogued artists, so a partly catalogued album still reaches those listings; every
site that queues music filters client-side as well. The syntax comes from probes against a live
server before the build (17,569 tracks became 16,643, with `totalSize` and windowing correct). It
was not re-checked after the build, because the build had no Plex access.

**Client-side**, before any random pick:

| Site | Change |
| ---- | ------ |
| `!random`, `!mood` | filtered before the pick. `!random` on a library with only books answers "That library has no music to pick from." (it used to throw a TypeError that was only logged) |
| Hitster | the pool filter drops dated book parts, which covers the deal and every turn |
| Plex playlists | **smart playlists only** ("📚 Skipped N audiobook tracks in this smart playlist."). A regular playlist plays what you put in it. |
| `!play` search, `!list` search | music hits are numbered and queued as before; book hits become one line, "📚 Also in your books: Title (Author), `/book play title`". A page of only books says "Those are audiobook chapters, not songs." |
| `!album`, `!artist` | the first non-book hit, plus the redirect line when books were skipped; book albums and book tracks inside a chosen artist are skipped |
| `!playlist add` | refuses a book track with the redirect |
| `/vibe` | tag, sidecar and artist hits and the discovery loop, so no chapter reaches the queue, `recentPicks` or tag inference; "No matches" can end with the redirect line |
| `/sonic` | the section listing and the hub results, before the synthetic `!play` |
| `/quotethebard` | both item lists; a playlist of only books is refused |
| `!releasesurvival` albums, `!curate`, `!groupwatch`, `!quest` | display filters, on music sections only |
| `!identify` vault mode | each book collapses to one suspect ("An audiobook by …"), so 300 chapters cannot trip its 400-row safety limit |

Never filtered: `helpers/plexResolve.js` (key repair), `!identify`'s global-mode ownership check,
and the book suite itself.

### Read-along (Calibre and sidecar ebooks)

`!book text on` sends the listener the book's text in a DM: one message, edited in place and
turned as the narration advances. The card's 📖 shows the same page privately to the listener, or to
anyone in the book's voice channel. There
is no speech recognition: the text follows the audio by chapter-named tracks and by reading pace,
and every page says it is approximate. Built and unit-tested offline: 250 tests were added for it
(228 in 11 new files, 22 in 8 existing ones), and `npm test` passed 1,462 of 1,462 in 93 files on
2026-10-10. Calibre is always a fake in the tests (a local `http.createServer` in the client's own
tests, an injected object elsewhere), and every ebook is generated. **It has not met a live Discord, a live Calibre or a real ebook through the bot yet**;
Phase 9 of `BUGTESTING.md` is that pass.

On the reference library 5 of 21 works have an ebook (179 of 473 hours), all dramatized editions:
two in Calibre and three as EPUBs beside their audio.

**Where the text comes from** (`helpers/bookTextSource.js`), first hit wins:

1. A link the owner set with `!book link`: a Calibre id (an ISBN is resolved to one), an EPUB
   path, or `off`.
2. The pointer left by the last successful open (`data/book_text/works.json`), re-checked against
   its own source.
3. Calibre's content server, when `calibreUrl` is set. GET only, five endpoints:
   `/ajax/library-info`, `/ajax/search/<lib>`, `/ajax/books/<lib>`, `/ajax/book/<id>/<lib>` and
   `/get/<FORMAT>/<id>/<lib>`. It searches by the author's surname and reads the hits in one batch. A
   book with an EPUB, or with a format `ebook-convert` reads (below), is accepted when its title
   scores 0.8 or more (Jaccard of the significant
   words), or when its series words and series index match the work's series and sequence and the
   author matches. The Final Empire reached Calibre #299, then titled "Mistborn", through the
   series rule, because the catalog files it as Mistborn #1. Two equal best scores are `ambiguous`,
   and nothing is linked. Since version 5, `calibreScore`'s title score is the best of the old
   Jaccard and `calibreMatch.titleScore` over the raw, cleaned and main titles, with number words
   read as digits. Before searching, a work with no pointer takes the Calibre index's exact match
   when that record has an EPUB or a convertible format (`deps.indexPick`, default
   `calibreIndex.instance().readAlongPick`); existing pointers are untouched.
4. EPUBs in the folders that hold the work's audio (`audiobookTextSidecars`), read
   non-recursively from `work.dirs`. Each file name is scored against the title with the series
   words, numbers and stop words removed; 0.6 or more, and unique, wins. Words of Radiance's folders
   hold the book (score 1.0) and a Pocket Companion to two books (about 0.3), and only the book is
   taken. The same file in two part folders counts once.

Calibre comes before the sidecars because the Calibre copy is the one the user curates.

**MOBI and AZW3: converting with Calibre's `ebook-convert`** (`helpers/ebookConvert.js`).
**The bug it fixed (2026-10-31): the owner added Hyperion (#352, MOBI) and Whalefall (#353, AZW3),
the two books they were listening to. The Calibre index matched both exactly, and the card still
never showed 📖**, because `readAlongPick` and the search both kept EPUB records only, so the
probe said `none`. Now:

- `pickFormat(formats)` takes `epub` when there is one, else the first of `azw3`, `kepub`, `mobi`,
  `azw`, `prc`, `fb2`, `fbz`, `docx`, `htmlz`, `odt`, `lit`, `pdb`. PDF, AZW4, comics, KFX, djvu,
  TXT and RTF never: their text comes out as page furniture, pictures, or with no headings to
  place by. `unreadableKind` names why for a message.
- A record to convert counts only while `audiobookTextConvert` is on and `findConverter` finds
  `ebook-convert`, unless its text is already cached (`convertBlock`). **The search drops a blocked
  record before ranking** (`matchCalibre`), so with converting off a lower-ranked EPUB record of
  the same book is read, as before conversion existed; the first block is kept, and the answer is
  `convert-off` or `convert-missing` (with the reason) only when nothing else is found. At equal
  rank an EPUB beats a record to convert. With converting on, a higher-ranked MOBI record is still
  preferred over an EPUB record; whether an EPUB should always win there is an open owner
  decision.
- The first open downloads the format into `<base>.convert/` in the cache, converts it to
  `book.epub` there and parses that like any other EPUB, then deletes the folder; Calibre's own
  temp folder is pointed inside it (`CALIBRE_TEMP_DIR=<base>.convert/tmp`), because Calibre
  removes its working copy (a full HTML copy of the book) only at a normal exit, and a killed
  conversion used to leave it in `%TEMP%` for good (measured: 6.2 MB after one timeout). The
  start-up sweep deletes any `<base>.convert/` a killed bot left.
- One conversion at a time for the whole bot (a shared queue, also across `!restart`), spawned
  with an argument array and no shell; the paths are the cache's own names, so no title reaches a
  command line. `ebook-convert` runs at Below Normal; its `calibre-parallel` worker is started by
  Calibre at Normal, measured at 0.2 s of CPU against 4.6 s for `ebook-convert` itself on a 2.7 MB
  AZW3, so it is left alone. Measured on this PC: 3.0 s for a 0.9 MB MOBI, 6.0 s for a 2.7 MB
  AZW3. The timeout is 5 minutes; a timeout or a shutdown kills the tree with `taskkill /T /F`
  first and the launcher after, since the launcher gone first leaves taskkill no tree to walk.
- A converted copy's fingerprint is
  `calibre:<lib>:<id>:<format>:<size>:<mtime>:cv<CONVERT_VERSION>`, from that format's own
  `format_metadata`, so a replaced MOBI converts again, a tag edit does not, and changing how the
  bot calls `ebook-convert` (`CONVERT_VERSION`) converts every such book again. An EPUB's
  fingerprint is unchanged, so no existing cache is read again.
- Failures: Calibre's DRM error is `drm` and a non-zero exit or empty output `convert-error`, both
  stable and written as `<base>.fail.json`, so a locked or damaged file is never converted twice. A
  timeout is `convert-timeout`, transient but remembered for 10 minutes so a background open does
  not start another 5-minute run every 30 s. `!book text` with that memo active reports it and
  opens nothing (`source.lastFailure`); `!book text on` and `now` retry at once. A failure also
  drops the probe's `available` record, so `!book text` never adds "converted the first time its
  text opens" under a failure (`pendingConversion` returns null while a failure is remembered).
- `!book calibre` notes each matched record without an EPUB: converted on first open, converted
  earlier (its pointer names that record, so it still opens with converting off), or no text and
  why. `!book link <title>` shows each candidate's format and whether the converter is there.

**The trap: `part.file` is a basename.** The catalog kept only file names, and `folderKey` is a
grouping key that need not exist on disk. Rhythm of War's EPUB sits in its `part 1/` and `part 3/`
folders, which no guess from the key reaches. The fix: `buildCatalog` records each work's
distinct part folders as `work.dirs`, and its `publisher` apart from `edition` (which holds the
narrator's name when there is one, and so hid GraphicAudio from the "dramatized" label).
`RULES_VERSION` went to 2 for it. Every source entry point re-reads `catalog().work(id)`, so a
session that started before the rebuild still sees the new fields.

**What is remembered, and for how long.**

- Stable failures (`no-ebook`, `ambiguous`, `drm`, `parse-error`, `convert-error`, `too-large`,
  `off`) are kept in memory until the catalog is rebuilt or `!book link` touches the work.
- Transient ones (Calibre unreachable, login refused, Calibre off, a bad URL, a timeout, a crashed
  parse, converting off, `ebook-convert` missing) are kept for 30 s, so turning the setting on or
  installing Calibre works without a rebuild; a conversion timeout for 10 minutes.
- Only background callers (the card's probe) honour that memo. Anything a person does
  (`!book text`, 📖, a page button) asks again, so "open Calibre and try again" works at once.
- With Calibre closed the answer is never "no ebook", only "Calibre isn't answering", and a text
  read earlier is served from its cache, marked stale.
- An open text handle is returned at once and re-checked in the background every 10 minutes; a
  changed ebook parses into new files and is swapped in afterwards (`onChange`). After a restart a
  valid cache pointer is served the same way, so the first page never waits on Calibre's 5 s
  metadata timeout.

**The content-addressed cache** (`data/book_text/cache/`). Files are named
`sha1(extractor version + '|' + fingerprint)`, cut to 16 hex characters; the work plays no part
in the name:

- `<base>.txt`: the text, sections in reading order.
- `<base>.json`: the index (each section's label, word count and byte range), written after the
  `.txt`, so it marks a complete pair.
- `<base>.fail.json`: a parse that failed because of the file (DRM, damaged, too large). A
  known-bad 115 MB file is then not re-read after every restart; `!book link` deletes it.
- `<base>.download.tmp`: a Calibre download in flight, deleted after its parse.
- `<base>.convert/`: a conversion in flight (the downloaded MOBI or AZW3, the EPUB made from it and
  Calibre's own `tmp/`), deleted when it ends, and by the start-up sweep after a killed bot.

A Calibre fingerprint is `calibre:<library>:<id>:<epub size>:<epub mtime>`, from the book's
`format_metadata.epub` (a converted copy's names its format too; see above); a file's is `file:<path>:<size>:<mtimeMs>`. **The trap: Calibre's
`last_modified` moves on every tag, rating or cover edit**, which would re-download and re-parse
an unchanged EPUB, and the downloaded size is no fingerprint either, because Calibre embeds its
metadata on the way out (3,801,114 bytes served for an EPUB stored at 3,801,014). The EPUB's own
size and mtime move only when the file does. What follows from content addressing, all intended:
a re-parse writes new files while a page opened earlier keeps reading its own; two narrations
linked to one ebook share one parse and one pair of files; which files a work uses is only a
pointer in `works.json`. A Calibre pointer also keeps the record's title, authors, series and
series index as `meta` (Calibre's "Unknown" placeholders dropped, each value capped at 300
characters), refreshed when a background re-check finds the metadata changed but not the EPUB; the
catalog's metadata layer uses it to fill blanks (see "Metadata layers"), and it never reaches an
id. Unreferenced files are deleted by a sweep that each source runs once,
before it queues its first parse, so it never deletes under a handle that source opened.
`!restart` builds a new source in the same process while the old one's download or parse may
still be running, so downloads and parses in flight are tracked per cache directory for the whole
process: the sweep skips any base with one, and the new source waits on it instead of starting a
second download to the same temp file. Fail records go after 30 days.

**Parsing in a Below Normal child** (`helpers/epubText.js`, `helpers/epubTextWorker.js`). The
EPUB reader is in-house, with no new package. It works from a file descriptor: the end record,
then the central directory, then only the entries it needs, so a 50 MB stored image is never read
(the recording-fs test reads under 64 KB of that book in total). DEFLATE output is capped at 64 MB
per entry and 128 MB for all the documents a parse reads together, and the extracted text at
32 MB, counted as each document is read. A book over any of these is refused as too large with a
fail record. Checking the text only once every section was in memory let a 5 MB EPUB of 30
highly compressible 36 MB chapters run the child out of memory after 20–28 s, which counted as
a crash and was retried on every open. Markup is stripped by `indexOf` scans, and the remaining
regexes only see text up to the last `>`: a lazy regex rescans to the end of the document from
every opener with no close, and a 3 KB EPUB of 300,000 unclosed `<!--` held the child at full CPU
until its 120 s timeout. It now parses in 237 ms. The table of contents comes from the
nav, else the NCX, else the spine; sections over 20,000 words are split at paragraphs. An EPUB
with `META-INF/rights.xml`, `sinf.xml`, or an `encryption.xml` naming anything other than font
obfuscation is refused as DRM; Oathbringer's font-only obfuscation passes.

The parse runs in `child_process.fork(helpers/epubTextWorker.js, ['--epub-text-child'])` with
`--max-old-space-size=768`, one at a time, and the bot sets the child to
`PRIORITY_BELOW_NORMAL` straight after the fork. The child writes the files and sends back
counts only, so the main thread never holds the book text during a parse. A parse that runs past
120 s is killed; `shutdown()` kills the running child, fails the queued jobs and leaves the queue
usable for `!restart`.

**The trap: a worker thread is the wrong kind of off-thread here.** Process Lasso's ProBalance
demotes whichever *process* is busy. A worker thread at full CPU makes the bot's own `node.exe`
the busy process and drags its 20 ms voice timer down with it. A child process is demoted on its
own, and the bot demotes it first.

Measured on a synthetic 114.5 MB EPUB (five 23 MB images, half stored and half deflated, and 120
chapters of 3,000 words), two runs each:

| Run | Wall | Max event-loop delay | Longest synchronous block |
| --- | ---- | -------------------- | ------------------------- |
| Idle baseline | 2,000 ms | 5.3 ms | 4.7 ms |
| `epubTextWorker.parseEpub` | 242–275 ms | 5.1–6.5 ms | 24.2–25.3 ms |
| `bookTextSource.open` of a sidecar, first time | 261–279 ms | 17.0–18.4 ms | 15.7–17.4 ms |
| Reading the largest section | 2–4 ms | | 0.5 ms |
| Open after a restart (cache hit) | 3–5 ms | | 0.5–1.0 ms |

The child parsed the book in 118–151 ms. The one block over 20 ms is `fork()` itself, which is
synchronous on Windows: 21.7 ms on the first call, 10.7–11.6 ms after. It happens once per first
parse of an ebook, never per page, and was accepted. In the pager, paginating a 20,000-word
section takes about 4.7 ms (a typical chapter under 1 ms) and building the anchor map 3–4.5 ms
cold for an 83-part work. `test/readAlongIntegration.test.js` keeps this true in `npm test`: it
runs a 50 MB EPUB through the production wiring, from `!book text on` to the first DM page, up to
three times as separate first parses, and fails when every attempt stalls the event loop for 50 ms
or more (contention from the other test files can cause a single spike). In one full-suite run, with every test file
competing for the CPU, the longest stall was 42.8 ms.

**Lining the text up with the audio** (`helpers/readAlongModel.js`, pure).

- Track titles give chapter keys: "Chapter 12", "18 Chatper 12" (keyword typos within an edit
  distance of 1, or 2 for "chapter"), "Chapter Twelve", "Chapter XII", "Interlude I-4",
  "Prologue", "Epilogue", "The Way of Kings (Grahpic Audio) - Chapter 44". A leading number is a
  track number, and "Part 01" or "Hour 3" is never a key. Table-of-contents labels give the same
  keys.
- Front and back matter (cover, contents, acknowledgements, a next-book preview with its own
  "Chapter One") lie outside the body. "Ars Arcanum", "Endnote", "Postscript" and "Afterword"
  join the body only when a track performs them.
- Anchors: each chapter-named track's start and end pin to its section's first and last word, and
  consecutive tracks with the same key ("Chapter 12", "Chapter 12 (cont.)") form one span. Intro,
  outro and credits tracks are flat: the text does not move. Between anchors the position is
  interpolated by word count. Anchors out of order are dropped (the longest chain that never goes
  back in the text is kept) and listed in `map.dropped`.
- A work whose every track is titled like credits is paced over its tracks longer than 10 minutes
  (`CREDITS_MAX_MS`): Plex titled The Martian's one 11-hour file "Opening Credits", its first
  chapter's name, and the book had no map. A long credits track beside narrated ones stays flat:
  the A.T. Murray Odyssey's 89-minute "Opening Credits" comes before Book 1, and counted as
  narration it put the Fitzgerald ebook's pages 92 minutes ahead when Book 1 began.
- A file's embedded chapter markers are tracks of their own when the file's title names no chapter
  and the work is no omnibus, cut the way `bookModel.embeddedChapters` cuts them for the card.
  Marker titles give keys like track titles. A bare leading number ("1 An Empty Road") counts only
  when the ebook's section with that key has the same title, since in "02 An Empty Road" the
  number can be the marker's place.
- A marker with no key continues the chapter before it: The Martian's "Chapter N" markers last
  1–5 s, and the chapter's text is in the "Log Entry: Sol N" markers after them. Credits markers
  are flat, except one over 10 minutes with a chapter marker after it: The Eye of the World's
  18-minute "Opening Credits" holds the prologue, and the chapter after it bounds what pace
  spreads over it.
- **Many "Chapter 0NN" markers follow the publisher's own numbering.** Dragon Keeper has 29 over a
  prologue and 17 chapters, and a stray 16-second "Chapter 011" puts every later marker of Fool's
  Errand one chapter off. A file stays split only when at least 3 chapters are pinned and 90% of
  them read within ×1.3 of their median pace (`CHAPTER_PACE_SPREAD`, `CHAPTER_PACE_SHARE`);
  otherwise the work maps as if its files had no markers. In the live library the 7 books whose
  markers match their ebook put 97–100% of their chapters in that band, and the 6
  publisher-numbered ones 7–69%.
- After the work's last chapter, unkeyed markers are either the chapter's own text after a marker
  that only announces it, or audio the ebook lacks. The chapter keeps the ones that bring its pace
  closest to the median. Those left are cut like credits when no ebook text follows (The Martian's
  26 minutes of bonus pieces), or paced over the text that does (a Robin Hobb marker titled after
  the book reads the epilogue). A first chapter marker where the text audio begins takes the body
  text before it when that brings its pace closer to the median: Royal Assassin's "Chapter 001"
  runs 1:30:06 over the prologue and chapter 1.
- Anchors from a split file carry `partIndex` (the file) and `chapter` (the marker's place in it),
  and `inNoText` pairs credits by both. Measured on 28 ebook and recording pairs from the live
  library: 7 maps change and 21 are byte-for-byte the same. At The Martian's 115 "Log Entry"
  headings found in its text, the page was 17.0 minutes off on average and 27.5 at worst, and is
  0.26 and 0.92. With every other chapter marker hidden, the 7 books are 0.4–1.1 minutes off on
  average at the hidden ones, against 2.6–16.1 for the pace map they had.
- Omnibus books restart their chapter numbers, so "Chapter 01" alone would match the first book's
  chapter 1 every time. When the track titles name at least two books ("Book 2 Title - Chapter
  01") and the TOC's chapter numbers restart under a new heading, recorded books pair with
  ebook books by number, a title match moving the pairing on (an ebook that lacks a book), and each
  chapter matches only inside its own book. A heading section that holds a chapter's worth of text
  before "2" is that book's chapter 1, and a recorded book the ebook lacks is cut out of the time
  axis like an intro. Only such maps carry `map.books`; every other work's map is unchanged.

So the map is chapter-level where tracks, or a file's chapter markers, are named after chapters,
and estimated from pace across hour-split stretches. Measured on The Way of Kings: 70 of its 83
tracks are named after chapters (78% of the running time), and inside such a track positioning by
proportion is off by about ±9%, about 3 minutes in a 30-minute chapter, because narration ran
140–197 words a minute from chapter to chapter (median 173). Across hour splits the whole-work
pace is off by 11.7 minutes on average
and 19.8 at worst. The page never prints a number it cannot back: the footer says "≈
Approximate" and "chapter-level" or "estimated from pace", and "dramatized edition" when the
publisher, edition or narrator names GraphicAudio, a dramatization or a full cast, because a
dramatized script does not match the book word for word.

**Following** (`helpers/readAlong.js`). A page is about 180 words (1,400 characters at most), about
a minute of narration at 1x.

- The engine reports `started`, `moved` (seek, chapter, speed, part advance, resume, a parked
  jump), `paused`, `audible` and `ended` through `bot.books.onChange`. Listeners only record: the
  engine notifies from inside `startAt` and `stop`, so the work happens later on each reader's own
  promise chain. Between events the pager costs one timer per reader.
- A timed turn fires when the narration should reach the word after the page on screen, and shows
  the next page in reading order, never the estimate itself. **Following never skips a page.**
  Turns are at least 12 s apart; a page lasts about 60 s at 1x and 20 s at 3x, so the gap only
  spaces out very short pages (a 20-word chapter tail), which then catch up one page per turn. A
  test plays two sections at 1x, 1.5x, 2x and 3x and sees every page once, in order.
- An engine move within two pages steps at most one page. Anything further is a deliberate jump,
  coalesced to one edit per 1.5 s, that goes straight to the estimate.
- ◀ and ▶ browse and stop following; 📍 Now follows again. ↪ Play from here sends the book to the
  page's first word with a `goto`, after a `resume` when paused (a parked `goto` only moves the
  place, and the `goto`'s own start supersedes the resume's rewind). It pins that page until the
  narration passes its end, so rounding never puts the previous page back up. The pin, the page
  and the follow flag are set before the engine call, because `startAt` notifies synchronously
  inside it. ✖ Off turns the preference off.
- Paused, the page says "⏸ paused" and no timer runs. The session ending edits the page into a
  stub with no text and no buttons.
- `!book text now` sends a fresh page at the bottom of the DM and turns the old one into "📖 This
  page moved ↓". A click on an older page turns only that message into the same stub, so two pages
  never fight over one reader.
- Button ids are `bookpage:<act>:<d|e>:<session id>:<tag>:<first word, base 36>`, where the tag is
  the first 4 hex characters of the cache base. A click whose tag no longer matches (the ebook was
  re-parsed or relinked since) re-renders at the narration with "The text was updated". The
  no-text page's ids end in `:n`, and their word is where the text picks up: ▶ there shows that
  page and ◀ the one before it, or the last page when the narrated text has ended.

**Sync marks** (📌, `bookpage:mark:d:…`). The listener's DM page has a second row with one button,
📌 Narrator is here. Pressed as the narrator reaches the page's first word, it stores
`{ id, ms, word, text, tag, rec, by, at }` in `data/book_text/marks.json` under the work id: the
audio time, the page's first global word, the cache base of the text it was made against, the
recording's fingerprint, who and when. No book text. The work id is the narrator edition, so a
mark serves every listener of that recording and none of another narration. **The work id alone
does not pin the recording**: a narration replaced in place keeps its folder's id, and so does the
edition left after the other is removed. `rec` (`readAlongModel.recordingOf`) is the part count
plus an FNV-1a hash of the part durations in whole seconds. A mark whose `rec` differs from the
playing work's is left in the file and ignored, like a mark of another text; a mark with no `rec`
counts as a match.

- `helpers/readAlongButtons.js` asks the pager for `capture(sid)` before its `deferUpdate`, so the
  position is the engine's at the moment the click arrived, not one round trip later. The pager
  takes `MARK_LAG_MS` (700 ms of wall-clock time, so 1.4 s of audio at 2x) off it for hearing the
  word, clicking and Discord's own delay.
- A mark is refused with a note while the captured position, before the allowance, is in a track
  with no ebook text (`readAlongModel.inNoText`: an intro, credits, or an omnibus book the ebook
  lacks). Without this, a listener in the closing credits could press ◀ to the last chapter and
  pin one of its pages: the estimate there is clamped to the last body word, so every page of that
  chapter passed the nearness test.
- A mark is refused with a note unless the book is playing and audible and the page is plausibly
  near (`nearNarration`). **While a chapter-named track, or a split file's chapter, plays at the
  click (`readAlongModel.spanAt`), the page's first word must lie inside that track's span.** The
  span is taken at the click before the allowance, so a pin on a chapter's first page 0.4 s into
  its track is taken although its ms falls in the chapter before. The 10-page escape does not
  apply there: the chapter start is exact, and on The Once and Future King a pin 300 words into
  the next chapter at 8.3 h dropped that boundary's track end and start and turned about 48
  minutes into 'marked' pace. Where no chapter-named track plays (hour splits, pace stretches),
  the page must be in the ebook section of the pace estimate or within 10 pages of the estimate.
  The model's mark-wins rule below is unchanged; it still matters for hour splits and for marks
  already stored.
- A new mark within 20 s of audio, or on the same word, of a mark of the same text and recording
  replaces it.
- In the model, a mark inside a no-text track is pinned to that track's end only when it lies
  within `NO_TEXT_MARK_SLACK_MS` (2.5 s) of it: the 700 ms allowance is 2.1 s of audio at 3x and
  can carry a mark at a chapter's first word back into the intro before it. A mark deeper in is
  dropped (listed in `map.dropped`, in neither `used` nor `overruled`). Pinned to the end of the
  credits, it beat the last chapter's own track end at that moment and turned the rest of the
  chapter from 'chapter' to 'pace'.
- `textFor` passes the work's marks of the current cache base to `buildMap` as `extraAnchors`, and
  rebuilds only the map when they change (the sections, the body and the cached pages stay). Marks
  of another base are left in the file and ignored, so they return if that text does.
- In the model, marks are resolved first: newest first, an older mark that disagrees with a kept
  one is overruled. Two marks agree when one is later in both ms and word, or they are the same
  point. **Then every automatic anchor that disagrees with a kept mark is dropped before the
  longest chain is picked**, so the chain always holds every kept mark. An automatic anchor
  agrees on the same terms, except that at the mark's own ms it may name a lower word: a jump
  over unperformed text, which the map already draws. The same word at another ms would leave a
  flat 'none' stretch beside the mark, a "no text" page a few seconds into a chapter whose first
  words were marked. Dropped anchors and overruled marks are listed in `map.dropped`, and a map
  built with marks carries `map.marks = { used, overruled }`.
- A segment with a mark at either end has level `'marked'` (footer "marked"). Every other segment
  is unchanged: on The Once and Future King's real map a synthetic mark in Book 1's chapter 7 split
  the one chapter segment it fell in, and the other 146 segments and 1,945 per-minute probes
  outside it were identical to the map without it.
- After a mark the marker's page renders the marked page, following, with "📌 Marked at h:mm:ss"
  in the footer for that render only. Every other open page of the recording that is following
  playback goes through `onMove`, as if the engine had reported a move: a page the new map puts
  behind the voice steps on, one the new map puts ahead of it jumps back, and the map's revision
  is part of the render key, so the footer shows the new sync level. Re-timing the turn alone was
  not enough, because a timed turn never goes back: a reader the mark left 8 pages ahead stayed
  there for about 8 minutes. `!book unmark` calls `readAlong.marksChanged(work)` for the same
  effect.
- `!book marks` (`commands/book.js/marks.js`) lists audio time, the audio's own chapter title
  (cut at 40 characters), who and when, and flags marks the map does not use (old ebook text,
  another recording, or overruled). The lines stop at 1,850 characters and the rest are counted
  in "…and N more", so Discord's 2,000-character cut never takes the instructions at the end.
  Anyone removes their own; the owner removes any one, and only the owner clears a book
  (`!book unmark all [title] confirm`; without `confirm` it says what it would clear). Before
  reading `all` or a number as the keyword, `unmark` checks whether the whole text is a book's
  title, so the owner's `!book unmark All Systems Red` removes their own latest mark instead of
  clearing the book. A number still means a listed mark when that book has that many.
- The 📖 page never offers 📌; a forged ephemeral one is refused for the listener and anyone in
  the voice channel. Someone else's click on the listener's DM page never reaches the mark code
  (the DM rules below). A 📌 click's only reply is a refusal note, and the page it edits carries
  the `bookpage:` row, so the command log keeps it as `[book text not logged]`.

**Opening a page.** `!book text on` stores the preference per user in
`data/book_text/readers.json`, across books, sessions and restarts, until `!book text off` or ✖.
With a book playing the page opens at once; otherwise the next book opens one. On each `started`
event a background probe (a Calibre search and a folder listing; no download, no parse) decides
the card's 📖: shown only for `ready` (a cached text) or `available` (a source found, not read
yet), so the 16 works with no ebook never show a button that leads nowhere. When the probe finds
one and the listener's preference is on, the DM page opens by itself. A text that is not cached
gets 1.5 s; after that the DM says "⏳ Preparing the text of `<title>` (first time only)…" and is
edited into the page when the parse finishes.

**Privacy.** Book text goes to the listener, and to whoever is in the book's voice channel and
presses 📖, and nowhere else.

- DMs and ephemeral replies only. The card carries the 📖 button and never any text.
- 📖 is for the listener anywhere and for anyone whose current voice channel is the book's
  (`s.voiceChannelId`, which follows the bot when it is moved). Anyone else gets an ephemeral
  "🔊 Join <#channel> to read along." with no ping and no text, and the text is never opened for
  them. `readAlong.readerAccess` decides it, from the guild's voice-state cache (what the gateway
  keeps current) with the interaction member's own `voice` as the fallback, since an uncached
  guild hands over a raw API member with none.
- The check runs again on every ◀ ▶ 📍 of an ephemeral page (`onEphemeralButton`), so a member who
  left the voice channel gets their page replaced by the same refusal and no new text.
- Someone other than the listener gets a page rendered with `isListener: false`: ◀ ▶ 📍 and no ↪
  or 📩. A forged ↪ or 📩 from them is refused by the pager (`onEphemeralButton`) before it
  reaches anything. ↪ stays the listener's whatever `audiobookControls` says, even though
  `canControl` may allow that member a goto: someone allowed to move the book does it with the
  card's buttons. DM follow-along (`!book text on`, automatic DM pages, `bookpage:*:d:*`) stays
  the listener's alone.
- DMs closed (Discord error 50007): `!book text on` answers with the reason and points at 📖. On an
  automatic open the bot posts one line in the card's channel instead, at most once per session,
  with no text and `allowedMentions: { parse: [] }`.
- **The trap: the command log records DMs.** The bot's own `messageCreate` recorder fires for DM
  sends too, and kept 400 characters of content and 200 of each embed description. The fix is
  central: `commandLog.summarise` records any payload carrying a `bookpage:` component as
  `[book text not logged]`, and the renderer guarantees that every payload with text carries that
  row (tested). `commandLog.payloadOfMessage` is the one function both `app/music.js` and the
  integration test call, so the test runs the code that records a real DM send, on real discord.js
  `Message` classes, with a positive control (the log is live and holds the placeholder) and a
  negative one (an ordinary reply is kept verbatim).
- Logger lines carry ids, codes, counts and timings only, for example `Read-along: read the ebook
  for cache 5d9348fd5c994bbe: 4 sections, 1928 words in 17 ms.`
- `!book link <book>` typed in a guild channel names Calibre ids and file basenames only, and
  sends the full paths to the owner by DM.
- Pictures from a scanned PDF are book content and follow the text's rule: the listener's DM page
  and the 📖 page, never a channel. Their log lines carry the 16-hex key and text base, codes,
  counts and ms, never a title, a page or a path. The PDF child gets paths and no title and sends
  back counts; `pages.json` holds hashes of the OCR words, never the words. The command log never
  sees a picture: it reads only `content`, `embeds` and `components`, and every page payload is
  redacted by its `bookpage:` row (tested with a picture page).

**Calibre and local files.**

- GET only. The bot never writes to the Calibre library and never reads its folder or
  `metadata.db`.
- **The trap: `fetch` echoes credentials in a URL into its error message** ("Request cannot be
  constructed from a URL that includes credentials: http://u:pw@…"). A `calibreUrl` with a login in
  it is refused by `/config` and again by the client before any request, and no error names more
  than `host:port`. The login goes in `calibreUsername` and `calibrePassword`. On a 401 the client
  answers Digest (MD5 or SHA-256, `qop=auth`), and Basic only over https. Calibre itself asks for
  Digest over plain HTTP and Basic only over https, so a Basic challenge over http is most likely
  another program on a free port 8080 asking for the password in clear text; the client refuses
  it without sending the login and says so. It refuses redirects, so credentials never follow one.
- Downloads stream to a temp file and stop at 300 MB (the declared length, then the streamed
  count) or 120 s; metadata calls time out after 5 s.
- `!book link` refuses a typed network path before any `stat`: `\\host\share`, `//host/share`,
  `\\?\` and `\\.\` paths, because touching a UNC path makes Windows open an SMB session to that
  host and send the bot account's NTLM hash. The check reads the string only, so a mapped drive
  letter or a link on a local drive that points at a share is followed like any local path;
  telling those apart needs a native `GetDriveType` call. `ownerId` must be set: unlike `/book rescan`
  there is no "anyone while it is blank" fallback, since the command reads files on this PC.

**Engine and card seams.** The engine knows nothing about text. It gained `onChange(fn)`,
`setTextInfo(fn)` (its result becomes `view().text`, which `bookCard` reads for 📖) and
`refreshCard(s)`. `bookread:<sessionId>` and `bookpage:*` are their own button namespaces, routed
after `book:*` and before tag inference in `app/music.js`, so `bookButtons` never claims them.

**Pictures from a scanned PDF** (`helpers/bookPictures.js`, `bookPicturesWorker.js`,
`bookPicturesScan.js`, `bookPicturesAlign.js`, `pdfTools.js`; off by default,
`audiobookTextPictures`). When the Calibre record a text comes from also holds a scanned PDF of the
printed edition, the PDF's illustrations show on the DM page and the 📖 page as the narration
reaches the start of the printed page they are on. Built, reviewed and fixed on 2026-11-05 and
polished on 2026-11-06, unit-tested offline with fake PDF tools and generated books (191 tests in
6 new files, and the read-along's existing test files updated), and run outside the bot on Calibre
#384, Harry Potter and the Sorcerer's Stone (the UK EPUB beside an Internet Archive scan of the
illustrated edition, 264 pages), through the real `bookPictures`, worker, Calibre client, poppler
25.11.0 and ffmpeg-static: once as built, and once after the review's fix pass. The polish after
that run (a forced re-read that is tried again, a known failure kept while Calibre is closed, the
time cap stretched for long books) is unit-tested only. **It has not met a live Discord yet**;
Phase 15 of `BUGTESTING.md` is that pass.

- **Which PDF.** Only the record the text comes from (`handle.source`, type `calibre`); a sidecar
  or linked EPUB gets none, and so does a podcast. `readAlong.textFor` calls `ensure(work,
  handle)` on every text open, never on a card render or the start probe, so nothing is downloaded
  until someone reads along. `ensure` reads the record (`/ajax/book`) at most every 10 minutes,
  and at once when the text's base or record changes. The record must be in the handle's library,
  carry the handle's uuid when both have one (Calibre reuses a deleted record's id), and still hold
  a text format. A set kept from an earlier run is served from disk before Calibre is asked, so the
  pictures show with Calibre closed. `forText`, called on every render, is a Map lookup (a test
  counts 0 disk, store and Calibre calls over 200 of them).
- **Calibre not answering.** A record check that fails (Calibre closed, a login asked for,
  `calibreUrl` blank) before anything has shown that the record holds a PDF leaves the book
  `unknown`: `!book text` prints no 🖼 line (most records have no PDF), and `!book link` says "not
  checked (Calibre isn't answering)". Once a PDF is known, from this run or a pointer, the same
  failure is a wait: a set already served keeps serving under its ready line, and a book with none
  shows the waiting line. A failure already known (a damaged PDF found this run, or a text that
  does not line up, found this run or kept on the pointer from an earlier one) stands with its own
  line, and the failed check only moves its next one. In each case the
  record is asked again on the first look after 2 minutes.
- **Key.** `sha1('<PICTURES_VERSION>|calibre:<lib>:<id>:pdf:<size>:<mtime>')` cut to 16 hex, from
  `format_metadata.pdf`, as the text's fingerprint is: `last_modified` moves on every tag edit, and
  Calibre rewrites the file it serves (29,205,115 bytes served for #384's 29,224,426 stored). The
  record's `format_metadata` also carries the library's local path, which nothing copies. The
  text's base names only the align file, so a re-parsed or replaced EPUB is lined up again in
  seconds, with no download and no rendering.
- **One analysis at a time.** Full analyses wait in a process-wide line and download their PDF into
  `<key>.work/book.pdf` only when their turn comes, then go to `bookPicturesWorker`'s child, forked
  at Below Normal with `--max-old-space-size=512`. Its tools run at Below Normal too (Windows passes
  it on, and `runTool` sets it as well): every `pdftotext`, `pdftoppm` and pictures `ffmpeg` a
  sample could read during the two real runs was Below Normal. The book's own audio `ffmpeg` stays
  at Normal.
  An align job skips the line and runs ahead of a waiting full one. There is one job per key, and
  per key and text base, across works and `!restart`. The parent puts `out/` in as `<key>/` and
  deletes `<key>.work/` only after the child has closed, since Windows will not delete a folder a
  process holds a file in. An existing `<key>/` (another work's, during a `pictures:redo`) is
  renamed to `<key>.old/` first and deleted once the new folder is in, or renamed back when the new
  one cannot go in, so the key is without a folder only for the moment between two renames; the
  works showing the old folder load the new one on their next look.
- **The child.** One `pdftotext -enc UTF-8 -bbox-layout -f 1 -l 1001`, to a file: on a pipe
  it ends lines with CRLF, and #384's is 11.9 MB. Never `-r`, which scales the word boxes but not
  the page. Then each page once: `pdftoppm -f n -l n -singlefile -scale-to-x -1 -scale-to-y 1200`
  with no output root, so the PPM comes on stdout (`-` as the root writes a file named `-.jpg`); a
  110 px box average of it is scored for art, the size the scorer was tuned on; and a picture is
  encoded by ffmpeg-static from that same PPM through stdin, cropped, whole, or as two frames
  through `tile=2x1` for a spread. A JPG over 2 MB is encoded again smaller, a PDF over 1,000 pages
  is refused (`too-large`), and at most 200 pictures are kept. Each tool call has its own timeout,
  60 s for `pdftotext`, 30 s for a page's render and 15 s for an encode, and three page timeouts in
  a row end the job. The worker kills a child that sends no progress for 2 minutes, or that runs
  30 minutes in all. Rendering measured 0.84 s a page on an idle PC and 1.38 s on a busy one, so
  1,000 pages take about 14 to 23 minutes: the first page count a render reports stretches the cap
  of a book over 500 pages to 5 minutes plus 3 s a page, counted from the fork (55 minutes at
  1,000). A later count moves nothing.
- **Lost pages and pictures.** Pages that will not render or score, and pictures ffmpeg fails to
  encode, are passed over, up to 3 of them together or 2% of the pages if that is more; a picture
  still over 2 MB after three tries is dropped without counting. One more fails the job as
  `crash`, a strike, rather than install a tool's partial read as the book's analysis, and so does
  a scan whose art pages gave no JPG at all. `index.json`'s summary keeps both counts (`skipped`,
  `encodeFailed`), and the install line ends `; pages skipped: N, pictures not encoded: N` when
  either is above 0.
- **The trap: Calibre's poppler exits 1 for a password-protected PDF, as for a damaged one**, and
  never 3, poppler's permissions code. On exit 1 the child looks for an `/Encrypt` entry in the
  PDF's first and last 64 KB, where the trailer is (a linearized file keeps its first trailer near
  the start): found, the PDF is `pdf-encrypted`, else `pdf-damaged`. The tool's stderr would say
  which, but it quotes the path, so it is never read.
- **Art**, ported from the design spike: OCR line boxes 5–18 pt tall with real words mask the
  text; the paper colour is the running median of the text pages' own samples; ink is an RGB
  distance over 45; a page carries a picture when its largest 8-connected patch of ink is 2.5% of
  the page or more. A picture page with fewer than 30 OCR tokens is a full page. Any other is
  cropped to the box around its patches of 1.5% or more, padded by 2%. **Patches that together
  reach within 1% of the left or right edge and are under 20% of the page wide are no picture**, on
  a full page as on a text page: a scanner's shadow, or the facing page's art bleeding over. On
  #384 that drops exactly two pages the first run showed, 220 (a text page's shaded edge, 182×1200
  in chapter 15) and 27 (a sliver of the facing page's art), and no other. Two facing full pages
  are one spread when both gutter columns carry ink in at least half of 60 sampled rows and the
  median colour distance across the gutter is at most 60, and, when the folio offset is known, the
  left one is an even printed page.
- **Printed page numbers.** Every number alone on its line in a page's head or foot band votes for
  the scan's folio offset, its page number minus the printed one, and the most common offset counts
  when it has 3 votes or more and a majority of them. #384's is 12. `index.json` carries it as
  `folioOffset`, and a picture's alt text names the printed page: "Picture from the printed book,
  page 10" for the PDF's page 22, "pages 50 and 51" for the spread on its pages 62 and 63. With no
  offset, or for a page before the numbering starts (#384's frontispiece, printed page 0), the alt
  text has no number, since the PDF's own would mislead; 113 of #384's 114 placed pictures carry
  one. **Folios set off by dashes (`- 12 -`) or sharing their line with a running head give no
  offset**, so such a book's alt text has no numbers and its spreads are found by their content
  alone.
- **The trap: pdftotext reads a two-column scan row by row, across both columns.** Fed that
  order, the alignment placed 8 of #384's 17 chapter openers. `readingOrder` re-reads the line
  boxes: running heads and folios dropped by position, a full-width line cutting the page into
  bands, the left column before the right, rows within 4 pt, line-end hyphens joined.
- **Lining up.** Every OCR trigram found once in the ebook votes for its page's offset; up to 5
  windows of offsets per page are its candidate places; a DP picks one place per page that never
  moves back more than 20 words. **The DP's forward step cannot bridge a jump in the offset** (a
  few printed pages missing from the scan, a passage the print lacks, or pages of more than about
  850 words in a dense or 2-up scan), so it leaves out strong pages beside the jump, and their
  pictures would move to its far side. A fill pass puts such a page back: one left out between two
  placed pages takes its own best place when that has 20 votes or more and its offset lies between
  the place before it and the next placed page's, within 20 words either way. On #384 it changes
  nothing; every page start is the design DP's. The chosen anchors are cut to a forward chain and
  widened one exact token at a time. A section that starts within 40 words before a page's first
  seen word starts that page, since a drop cap hides the first words; otherwise the unseen words
  are split with the page before. Under 60% of the text pages placed is `align-failed` for that
  text. Ebook words are numbered as the pager numbers them: `readAlongModel.WORD_RE` over each
  section's byte range of `<base>.txt`, from its `wordStart`.
- **Placement.** A picture's word is its own page's start when that page lined up, else the next
  lined-up text page's start (a full page or a spread shows with the text that follows it, as a
  reader sees it on turning the page), else the word after the previous text page's end. A picture
  placed off its own page also carries `fallback`, the last word of the nearest lined-up page
  before it (37 of #384's 114 do). It is that page's own last word because, past a book's last
  chapter, the word after it is the first one not narrated. Pictures before the first lined-up
  page are front matter and dropped. The pager places each set against the session's map once per
  set and map (`narratedPictures`, cached on the text): a picture whose word no narrated stretch of
  the map holds takes its fallback when that one is narrated. A map that narrates every body word
  moves nothing; one whose last chapter ends at its own last word keeps the book's last
  illustration in that chapter (below). The pager attaches the pictures whose word lies in the
  shown page's `[word, endWord)`, and shows body pages only.
- **Payloads. The trap: a Discord edit with no `files` keeps the message's old attachments**, so
  a page turned into a stub, or the refusal that replaces the 📖 page of someone who left the
  voice channel, would keep the picture on their screen. Every `readAlongCard` payload carries
  `files`, `[]` for anything but a page, built fresh each time because discord.js pushes the new
  files' ids into a passed `attachments` array. A page's first picture is the page embed's image
  and the rest are image-only embeds, at most 10 and 8 MB. The picture ids are part of the render
  key, and `onPicturesChange` redraws only an open DM page whose pictures changed; a 📖 page is a
  snapshot and shows the change on its next click. **A first DM page still on its way has no
  message to edit:** a book's first open in a run loads its kept set in the background, usually
  while that DM is sent, and the setting or `pictures:off` can flip meanwhile, so `openPage`
  compares the page's pictures again once the message exists and redraws it when they differ. A
  refused upload (40005, 413) or a JPG gone or locked (`ENOENT`, `EACCES`, `EPERM`, `EBUSY`) sends
  the page once more without its pictures, on every path including the first 📖 click.
- **Failures and the sweep** (rows in Failure modes and under Data & state): stable failures stay
  on disk until the PDF changes, `pictures:redo`, or 30 days, when the sweep removes the record. A
  timeout, a crash or a disk error after the PDF was read is a strike on disk, retried after 30
  minutes, and the third gives up. In memory only: Calibre errors and file errors that cost no
  reading (a download that could not be saved, a text an align job could not read) are retried
  after 2 minutes, a PDF the record lists but Calibre has no file for after 10 minutes, missing
  tools after 60 s. The sweep runs once per instance, before its first load or job, so only once a
  text opens with `audiobookTextPictures` on, and skips every key with a job in flight in the
  process. The 1 GB cap removes whole analyses, least recently used first, never one in flight or
  used in the last hour. A set held in memory shelters its analysis only while pages use it (drawn
  in the last hour), since memo entries live as long as the bot. The works of a removed analysis
  check their record again on their next look, and no page is redrawn for it: a paused book's open
  DM page would have the PDF read straight back for nobody, and it keeps the copies Discord already
  holds until it is drawn again.
- **`pictures:redo`, `off` and `on`.** `pictures:redo` opens the book's text and asks Calibre for
  its record first, and refuses with the reason when either fails. It then cancels the work's job
  and waits up to 20 s for it to let go, deletes the key's failure record and, unless another
  work's pointer names the key, its folder, drops the work's pointer and clears its open pages,
  and reads the PDF again. A work that shows the same analysis keeps it meanwhile: the PDF is read
  again in full all the same (`forceFull`), and the new folder replaces the kept one only when it
  is whole (the rename above). The key to read again is also on the redoing work's pointer, as
  `redo`, so the next run reads it after a `!restart`. **A forced read that fails for a reason
  that passes** (a wait in memory, a cancel or shutdown, a strike) **puts the kept analysis back
  on the redoing work's pages and is tried again** after that failure's own wait, a strike's taken
  from its record so it holds across a restart; until the read lands, neither `!book text` nor
  `!book link` calls the kept analysis `ready`. The read landing, a stable failure, the third
  strike or a new PDF on the record ends the redo and clears `redo`. **An off switch outlives a
  redo**: the pointer is read again after the wait, so a `pictures:off` sent during it is kept,
  nothing is started, and the reply says so; a forced read the redo still owes runs after
  `pictures:on`. `pictures:off` and `pictures:on` set the switch on the work's pointer and emit, so
  open DM pages drop or regain the pictures at once.
- **Tools.** `pdfTools.locate` looks beside `findConverter`'s `ebook-convert` (`app\bin`), then in
  `Program Files\Calibre2` or `Calibre`, then on PATH. **The trap: Git for Windows puts Xpdf
  4.00's `pdftotext` on PATH, and it has no `-bbox-layout`**, so a folder counts only when both
  tools answer `-v` as Poppler. An answer that prints a banner, Poppler's or a refusal such as
  Xpdf's, is kept per file for the life of the process. No answer at all (10 s without one, a
  failed start, nothing printed, as from a tool whose DLLs an install is replacing) is asked again
  by the next `warm()` once it is a minute old, so installing or updating Calibre needs no restart.
  A new size or mtime cannot be counted on to clear it: Calibre's installer keeps each poppler
  file's build mtime. `bookPictures` asks through `warm()`, which runs the probes with `execFile`:
  `locate`'s own are synchronous and cost the bot's thread 130–270 ms the first time.
- **Measured on #384** (2026-11-05, outside the bot, Calibre open), in the run after the fix pass,
  with other apps keeping the PC at 56–78% CPU and the live bot playing audio. The EPUB downloaded
  in 271 ms (19,799,567 bytes) and parsed into 26 sections, 78,276 words, in 375 ms; the PDF
  downloaded in 483 ms. The child took 371.1 s for the 264 pages: `pdftotext` 4.6 s, then about
  1.38 s a page, and the alignment about 240 ms. The run as built took 223.4 s, about 0.85 s a
  page, so a book this size takes about 4 to 6 minutes. It found 119 pictures (80 cropped from text
  pages, 33 full pages and 6 spreads: 62+63, 92+93, 126+127, 202+203, 216+217 and the back
  endpapers 262+263), 16.0 MB of JPGs from 17.5 KB to 633 KB, median 109 KB. 210 of 217 text pages
  lined up (96.8%), and all 17 chapter openers landed on their chapter's first word, which the live
  work's map times at 0:00 into each chapter's track. 114 pictures were placed (77 at their own
  page's start, 35 at the next text page's, 2 after the previous one's end) and 5 front-matter ones
  dropped. The folio offset came out 12, and no page was skipped and no picture failed to encode.
  The 269 IPC messages carried no book text and no path, the only log line was `Read-along
  pictures: read the PDF for pictures 9aa360b44c75c103: 264 pages, 119 pictures (6 spreads) in
  371075 ms.`, the node child was Below Normal in all 18 samples, and no `pdftoppm.exe`, `.work`
  folder or PDF was left. Opened again from the kept analysis, the set loaded in 163 ms with no PDF
  read.

**Known differences from the design**, all seen on #384:

- The troll-guide spread, pages 158 and 159, carries hand-lettered labels, so each page has 30 or
  more OCR tokens and is scored a text page: two cropped pictures at page 160's start rather than
  one spread.
- A crop is the box around the art's patches, and art that reaches around the text (a painted
  border, a shaded margin joined to the picture) is one patch as large as the page. 12 of the
  placed cropped pictures cover 90% or more of their page, text included: the chapter 1, 4, 10, 15
  and 16 openers, page 22's painting with text printed on it, and six more.
- `classifySections` counts the back matter after chapter 17 as body: "A Second Look" and
  "Pottermore" match no known label, so the body runs to word 78,144 and takes the acknowledgments
  and "About the Author" with it. Page 259's painting is placed at word 77,538, the
  acknowledgments' first word (the design used 77,445, the last of chapter 17), with 77,445 as its
  fallback. Without the end-matter fix the map narrates that back matter at the end of chapter
  17's 37:31 track, and the four pictures placed there show with its pages: page 259's painting
  and the frog on 260 at 33:49, on the acknowledgments' DM page `[77538, 77632)`, and the back
  endpapers (262+263) and the back cover (264) at 34:23, on About the Author's `[77632, 77827)`.
  The end-matter fix (b28486b, `ownEnd` in `readAlongModel.js`) is in the same build. With it a
  last chapter ends at its own last word and the narration stops at 77,445: page 259 falls back
  there and shows on chapter
  17's last DM page, `[77272, 77446)`, from 36:19 to the track's end at 37:31. The frog has no
  fallback (it is placed at its own page's start), and the endpapers' and back cover's fallback,
  77,631, is not narrated either, so those three are never reached while following (▶ past the
  chapter's last page still shows them), and following shows 111 of the 114 placed pictures.

**Known gaps**, found in the review and the checks after it, and not fixed:

- A `pictures:redo` swap drops the alignment of a work that shows the same analysis on another text
  base. The work keeps its old pictures and lines its text up again on its next look. After a
  restart that look asks Calibre for the record first, so with Calibre closed the work shows
  "Reading the PDF for pictures failed (Calibre isn't answering)" and no pictures until Calibre
  answers.
- After a `!restart` during a forced re-read's first try, with Calibre closed, the redoing work has
  no pictures and no 🖼 line until Calibre answers, while the work that shares the analysis keeps
  showing it.
- A forced re-read that lands while the bot shuts down keeps its `redo` field, so the next run
  reads the PDF once more.

**Not built (phase 1 stops here):** speech recognition or manual sync marks (the map already
accepts extra anchors), MOBI and AZW3, covers, a web reader, and a highlighted sentence that moves
with the voice. For the pictures: pictures from another Calibre record of the same book (only the
record the text comes from is looked at), and keeping an unchanged picture by its attachment id
instead of uploading it again with every edit of its page.

### Failure modes

| Scenario | Handling |
| -------- | -------- |
| Voice blip | AutoPaused, position frozen, resumes on Ready; a stream that died meanwhile is retried from the position |
| Kicked, Disconnected for more than 5 s, or 30 s away from Ready in all | park, save, end `voice-lost`, card "🔌 Lost the voice connection" with Resume |
| Bot moved to a channel the listener does not join within 5 s | park `listener-left`; the card shows Resume |
| Music requested during a book | queued; one short reply; plays after `/book stop` or a bare `!play` |
| `/book play` while music plays, loads, joins or holds a connection | refused, with a hint to `!stop` |
| Plex accepts and never answers | 15 s proxy header timeout, then the 20 s Buffering watchdog; three short failures in 2 minutes park with a warning |
| HTTP drop mid-part | ffmpeg `-reconnect` resumes through Range; if it still ends early, retry from the position |
| File cut or corrupt mid-part | park with "ends early at …"; never a skip or a finish |
| Part key dead | probe 404, repair by ratingKey with a basename check, retry; ratingKey gone: rebuild scheduled, session ends with the place saved |
| Parts re-keyed, re-ripped or reordered | `resolveBookmark` tiers; `hint.partMs` survives a reorder |
| Folder renamed (id changes) | aliases on rebuild, bookmark re-keyed on read; `pinId` as a fallback |
| Pause or stop during a retry gap | retry timer cleared; nothing builds, spawns or writes after the stop |
| Stop during the voice join | no save, claim released, late connection destroyed only if nothing newer owns it |
| ffmpeg fails to spawn | logged, `book-stream-error`, stream ends, early-end policy |
| `!restart`, SIGINT, SIGTERM | `bot.books.shutdown()` first: synchronous saves, ffmpeg killed, voice left, proxy closed |
| `stop-bot.ps1` clean stop through the pipe | same as SIGINT: nothing lost |
| `stop-bot.ps1` forced fallback | at most `audiobookSaveSeconds` lost |
| Power cut during a bookmark write | fsync before rename; a damaged file loads from the hourly `.bak` |
| Bookmark write fails | place kept in memory, retried, card warning, `book-save-failed` once per streak |
| Catalog rebuild fails or Plex down at boot | last catalog stays; exclusion keeps working; `/book play` says the list may be stale |
| Card deleted or uneditable | next event re-posts; `/book now` always re-posts |
| Old card clicked | buttons stripped, ephemeral note |
| Autocomplete before a catalog exists | one explanatory choice; never calls Plex |
| Two bot copies | the single-instance lock refuses the second; without it two engines would double-save |
| Read-along: Calibre closed, text cached | the cached copy; `!book text` adds "(a cached copy: the source isn't answering)" |
| Read-along: Calibre closed, nothing cached | "Calibre isn't answering. Open the Calibre app once…"; never "no ebook"; sidecars are still searched |
| Read-along: Calibre asks for a login | "Calibre asked for a login; set calibreUsername and calibrePassword with `!config` → Integrations" |
| Read-along: DRM, a damaged EPUB, over 300 MB | refused with the reason, a fail record, not re-read until the file changes or `!book link` |
| Read-along: parse child hangs or crashes | killed at 120 s; reported as transient, so a person's retry runs at once and a background one after 30 s |
| Read-along: DMs closed | the command says so and points at 📖; an automatic open posts one quiet line per session |
| Read-along: the DM page deleted (10008) | reader dropped for that session, preference kept |
| Read-along: an older DM page clicked | that message becomes "📖 This page moved ↓"; the current page is untouched |
| Read-along: ebook re-parsed or relinked while a page is open | new cache files, old ones untouched; the open page re-renders at the narration with "The text was updated", and so does a click on a button drawn from the old text |
| Read-along: `audiobookTextEnabled` turned off live | commands refuse, the next card edit drops 📖, open pages say so on their next event |
| Pictures: an encrypted or damaged PDF, one with no text layer, or one over 1,000 pages or 300 MB (the Calibre client's download cap) | `<key>.fail.json`; the 🖼 line names the reason; not read again until the PDF changes (a new key), `pictures:redo`, or 30 days, when the sweep removes the record. A password shows as encrypted by the PDF's `/Encrypt` entry, since poppler exits 1 for it as for damage |
| Pictures: the PDF does not line up with the text (under 60% of its text pages placed) | `align-<base>.fail.json` for that text; a new text base, a new `ALIGN_VERSION` or `pictures:redo` tries again; the analysis is kept |
| Pictures: a tool call hangs, or the child crashes | each call's own timeout kills it (60 s `pdftotext`, 30 s a page's render, 15 s an encode), and a render or encode that times out loses only its page or picture; a `pdftotext` timeout, three render timeouts in a row, 2 minutes without progress or 30 minutes in all (5 minutes plus 3 s a page for a book over 500 pages) end the job (`taskkill /T /F`, so no `pdftoppm.exe` is left) as a strike on disk, retried after 30 minutes; the third is `gave-up` |
| Pictures: pages that will not render, or pictures ffmpeg will not encode | passed over up to 3 together (or 2% of the pages, if more) and counted in `index.json` and the install line; one more, or art pages that gave no JPG at all, fail the job as `crash`, a strike |
| Pictures: Calibre closed during the record check | no PDF known yet: `unknown`, no 🖼 line in `!book text`, and `!book link` says "not checked (Calibre isn't answering)"; a PDF known: a wait, and a set read earlier keeps showing, from disk; a failure already known (this run's, or an alignment failure kept on the pointer) keeps its line. Each is asked again after 2 minutes |
| Pictures: Calibre closed during the download | `calibre-unreachable`, retried after 2 minutes |
| Pictures: Calibre lists a PDF whose file is gone from the library (the download answers 404) | `pdf-missing`, "Calibre lists a PDF but has no file for it", looked at again every 10 minutes; one warn line per PDF per run |
| Pictures: a disk error after the PDF was read (the child's writes, or putting the finished folder in place) | `disk-error`, "the bot couldn't read or write its picture files": a strike, since each retry costs a download and minutes of CPU. A download that could not be saved stays `io-error`, retried after 2 minutes |
| Pictures: Calibre's PDF tools not found, or only Git's Xpdf `pdftotext` | `tools-missing`, looked for again after 60 s, and tools that gave no answer at all are asked again then; the 🖼 line says to install Calibre |
| Pictures: `audiobookTextPictures` turned off live | the running analysis is cancelled and every open DM page is edited with `files: []` at once; a 📖 page keeps what it shows until its next click, which draws it without pictures; on again, kept analyses show with no new reading |
| Pictures: a JPG gone or locked, or Discord refuses the upload | the page goes out once more without its pictures (`ENOENT`, `EACCES`, `EPERM`, `EBUSY`, 40005, 413), on every send path including the first 📖 click |
| Pictures: `pictures:redo` on an analysis another work shows, and the re-read fails for a reason that passes (Calibre closed, the tools missing, a cancel, a strike) | the kept analysis serves the redoing work again without being reported `ready` (the 🖼 line shows the wait), and the re-read is tried again after that failure's wait, or on the next look after a cancel; the pointer's `redo` carries it across a restart. A stable failure or the third strike ends the redo |
| Pictures: `!restart` mid-analysis | `readAlong.shutdown` kills the child's tree; the new instance's sweep skips the key while the old job is in flight, the old job's own cleanup removes `<key>.work`, and the next open queues the job again |
| Pictures: the bot killed mid-analysis (a crash, a hard stop) | `<key>.work/`, PDF included, stays until the sweep, which runs at the first text open with `audiobookTextPictures` on |

**Not built (phase 2):** a "stop the music and start my book" takeover button, stashing and
restoring the music queue, a sleep fade-out, "next in series", book volume (an ffmpeg `volume=`
filter), per-episode podcast marks, auto-resume on rejoin, and a shared-bookmark book club.

## Voice health and process priority

Two small pieces from a stutter investigation on 2026-10-09, after listeners reported choppy voice
audio. Neither changes how audio is produced.

**What the investigation measured.** System CPU sat at 74–98% during the timing runs, mostly
other test suites, so absolute gap sizes are upper bounds for a quieter machine. Ranked by
evidence and by how often each can fire:

1. **Wi-Fi link interruptions on the host.** The PC was on Wi-Fi only. Over 48.8 days its
   Wi-Fi log held 154 security-renegotiation events of about 4.2 s each and 31 driver disconnects;
   15 fell during playback, 7 of them within 2.5 minutes. About one per 10 playback-hours, but they
   cluster. One disconnect lined up with the only voice join over 2 s (12.6 s).
2. **The bot stalling its own 20 ms send timer at the start of long tracks.** `Readable.from` in
   object mode (`app/bot.js:898`) pulls the whole file on the main thread. Against the real
   `AudioPlayer` on a 7 h file: 23–29 send gaps over 40 ms, packets up to 1.83 s behind schedule,
   about 885 MB RSS. `Readable.fromWeb` on the same file: 0–3 gaps, 81–131 MB. It persists at
   raised priority, so it is self-inflicted.
3. **Other programs starving the bot.** A pure scheduler loop at Normal priority had gaps up to
   359 ms (31 over 40 ms); at Above Normal, 34 ms (0 over 40 ms).
4. **Large synchronous parses** on the voice thread. The 54 MB D&D compendium silenced audio for
   3.3–8.8 s on first use; a library-wide JSON parse caused 211–432 ms gaps, an xml2js parse
   367–566 ms.
5. **Two bot copies with the same token** for about five hours, fighting over the voice session.
   The single-instance lock fixes it once the running copy restarts onto it.

Also measured, not acted on: the upload is about 126 kbps (96k VBR Opus, no in-band FEC);
`NoSubscriberBehavior.Stop` turns any music reconnect into a cut track; Windows' 15.6 ms timer
granularity adds about ±11 ms of send jitter and caps catch-up at about 1.28x, because the voice
library sends one packet per cycle (64–69 packets/s while catching up), not missed packets back to
back.

The user-side fix with the most evidence behind it is **Ethernet instead of Wi-Fi**. In code, two
things shipped. The others are still open: replacing `Readable.from` with `Readable.fromWeb` (WP0
in the audiobook plan, which has to keep a paused song from holding a stalled Plex socket), Opus
bitrate profiles, moving the big parses off the main thread, and Pause instead of Stop for music.

### Process priority (`helpers/processPriority.js`)

`os.setPriority(0, …)` to `PRIORITY_ABOVE_NORMAL` by default, or `PRIORITY_NORMAL` when
`processPriority` is `normal`. Applied in `start()` before the login, and again whenever `/config`
changes the setting; the effective priority is read back and logged as `Process priority: <name>`.

- Only this process is raised. Windows starts a child of an Above Normal parent at Normal (only
  Idle and Below Normal are inherited), so ffmpeg keeps competing on equal terms with everything
  else instead of with the voice timer.
- Linux and Docker refuse a raise without `CAP_SYS_NICE`. That answer cannot change while the
  process lives, so it warns once (`Could not set process priority to above_normal (…); the bot
  runs at the priority it was started with.`), including across `!restart` and later config
  changes, and never throws.
- Pick `normal` if a game running beside the bot suffers.

### The voice-health log (`helpers/voiceHealth.js`)

Off by default (`voiceHealthEnabled`). **While off, every hook returns on its first line: no
listeners, no timers, no writes.** While on it cost 0.063% of wall time in a smoke run, and a
10-run A/B against the real `AudioPlayer` could not tell it apart from contention noise. It applies
at once from `/config`; turned on mid-track, it adopts the connections and players already
playing.

What it hooks:

- `Bot.openConnection()` calls `watchConnection(conn)`. The sampler wraps that connection's
  `dispatchAudio` as an own property, so it sees every packet without touching the voice library's
  prototype or any other connection. It also follows the connection's and its networking's state
  changes, and the voice WebSocket's close codes.
- `runPlayback` calls `watchPlayer(player, { kind: 'music' })` after creating each music player,
  and the book engine `watchPlayer(player, { kind: 'book' })` for each session. The book engine
  also records `book-early-end` events.
- A one-second tick samples players and connections, and measures its own drift as a stall.

What it records, per minute that had any voice activity (idle minutes stay in memory for the
command and cost no disk):

| Field | Meaning |
| ----- | ------- |
| `pkts`, `gaps` (40/60/100/200/500 ms), `maxGap`, `burst` | packets sent and the gaps between them; `burst` counts the back-to-back catch-up sends |
| `underMs` | source starvation: the player's `playbackDuration` advanced and the resource's did not. Counted only while `silenceRemaining` is −1, so the five padding frames after a stream ends are not starvation. |
| `ping` | `conn.ping.ws`, one reading per heartbeat. `ping.udp` is never assigned in `@discordjs/voice` 0.19. |
| `drops` | a connection leaving Ready |
| `el`, `elu`, `stallMax` | event-loop delay p50/p99/max (10 ms resolution, the coarsest that still sees one missed 20 ms send), utilisation, and the worst tick drift |
| `cpu`, `sys`, `rssMB`, `heapMB`, `gc` | this process's CPU, the machine's, memory, and GC pauses |

Events: `gap` (≥ 40 ms), `stall` (≥ 100 ms), `gc` (≥ 50 ms), `underrun` (≥ 100 ms), `conn`, `net`,
`ws-close`, `player` (to and from AutoPaused), `track` (one line per music track or book part),
`mark` and `book-early-end`. At most 120 events per minute are kept; `mark`, `conn`, `net`,
`ws-close` and `book-early-end` are never dropped, because a complaint is read against them. Memory
holds the last 120 minutes and 500 events.

Written to `data/logs/voice-YYYY-MM-DD.jsonl` with one async append per minute, pruned by the same
`PLEXBOT_LOG_RETENTION_DAYS` rule as the other day-files. Under the test runner it writes only
when `PLEXBOT_LOG_DIR` is set, the same rule as the command log.

**Two things it must never do.** Enable the voice library's `debug` option: its WebSocket debug
lines carry the session token. And listen for `'error'` on a `VoiceConnection`: with no listener a
voice error reaches the global `uncaughtException` handler in `app/utils.js`, and adding one would
swallow it.

**`!voicehealth`** (`commands/voicehealth.js`, `helpers/voiceHealthFormat.js`):

- `!voicehealth [minutes]` (1–120, default 15) shows one row per active minute in the host's
  clock, then the last 10 events and a legend. Flags: `G` a gap of 100 ms or more, `U` the source
  starved for 100 ms or more, `N` voice dropped, `L` event-loop p99 of 50 ms or more, `C` machine
  CPU at 90% or more. The current minute is marked `*`. It fits one 2,000-character message by
  dropping the oldest minutes first, then the oldest events.
- `!voicehealth mark <what you heard>` stamps the timeline at that moment and replies with the
  last 2 minutes. Run it right after a stutter, so the minute can be read against send gaps, CPU
  and reconnects.
- While the log is off, both answer with how to turn it on.

## Testing

`npm test` runs Node's built-in test runner (`node --test test/*.test.js`) over 204 test files (counted 2026-12-09). They don't make network calls. Tests will fail if `config/keys.js` or `config/plex.js` are missing; copy them from the `.example.js` files first. `test/quitExit.test.js` quits three times in child processes and fails when an exit aborts. With the quit's 500 ms wait before the exit, all 25 runs of the file alone passed on 2026-12-09 and 595 quits of 595 measured exited with 0, 200 of them with six at once; at 100 ms, 2 quits of 438 aborted, and 3 of 100 with six at once. It has not run under the full suite at 500 ms yet (at 100 ms the suite's run of 2026-12-09 19:43Z failed it): run it alone before reading a failure there as a fault. With the wait gone, every quit aborts.

Every test that touches a store or a log points it at a pid-suffixed `os.tmpdir()` path through its env var (`PLEXBOT_LOG_DIR`, `PLEXBOT_BOOK_CATALOG_FILE` and the rest) before the first require, and never writes `data/`. `test/bookResourceFfmpeg.test.js` runs the real ffmpeg-static through the real proxy on a generated 20 s WAV (about 1 s); the engine tests run a real `AudioPlayer` on injected Opus-silence resources, so they inject timers rather than mocking the global ones, which would freeze the player's 20 ms cycle.

The read-along tests add `PLEXBOT_BOOK_TEXT_DIR` and its three `PLEXBOT_BOOK_TEXT_*_FILE` stores to that list. `test/epubTextWorker.test.js` and `test/readAlongIntegration.test.js` fork real parse children; every EPUB is generated by `test/helpers/epubFixture.js` from NATO-alphabet words, and Calibre is always a fake (a local `http.createServer` in `test/calibreClient.test.js`, an injected object elsewhere), never the real server. The Calibre index tests inject their own store, client and timers; without `PLEXBOT_BOOK_CALIBRE_FILE` the default index stays off under the runner and arms no timer.

The read-along pictures tests add `PLEXBOT_BOOK_PICTURES_FILE`. `test/helpers/fakePdfTools.js` stands in for Calibre's poppler tools and ffmpeg (`node fakePdfTools.js <pdftotext|pdftoppm|ffmpeg|xpdf> ...`): the "PDF" is a JSON spec written by `writeFakePdf(file, { mode, pages })`, with modes `ok`, `damaged`, `encrypted` (exit 1, as Calibre's poppler gives for a password, with an `/Encrypt` trailer entry in the file), `no-text`, `hang` and `hang-tree` and per-page `failPages` and `hangPages`; `fakeTools()` gives the `{ exe, args }` tools a job takes, and ffmpeg reads its spec from `--fake-spec`. `test/bookPicturesWorker.test.js` forks real children, one of them through the real scan and alignment on a 7-page fake PDF; its stretched time cap runs on a fake fork under `node:test` mock timers (`setTimeout` and `Date`), so 55 minutes pass in milliseconds. The scan and alignment tests typeset a generated book in two columns (`test/fixtures/bookPictures/synth.js`), so no real book text is used.

The Plex Media tests add `PLEXBOT_APMEDIA_SLOTS_FILE`, `PLEXBOT_APMEDIA_ACCOUNTS_FILE`, `PLEXBOT_APMEDIA_MARKS_FILE` and `PLEXBOT_APMEDIA_CACHE_DIR` where a test needs the store on disk; without them it is memory-only. The game client runs against `test/helpers/apMediaServer.js`, a stand-in room for game clients beside `apServer.js`'s observer one, and Plex is `test/fixtures/apmediaPlex/`'s invented library behind a fake fetch. The Plex playlists' tests build `createPms` with an injected `loadConfig` for the host `pms.test` and a recording fetch that throws for any other host, never `createPms()` alone, which would read `config/plex.js` and could reach a real server with a real token; so do the tests of Plex control's player commands, and the control's own tests drive a fake PMS of scripted session rows. The world itself is tested in Python by `npm run test:apworld`, which `npm test` does not run: it needs `py -3.13`, and its frozen-Archipelago half needs the install at `C:\ProgramData\Archipelago`. Its scenario G also runs `apworld/tests/e2e_bot.test.js`, the bot's side against a real MultiServer, and its scenario H runs `apworld/tests/fill_creator.js`; both sit outside `test/` and so outside `npm test`. The tests that read a player's own YAML, in `npm test` and in scenario H, need the `yaml` package in `node_modules`. See "Testing it" under "Plex Media world (Archipelago)".

---

## Quirks worth knowing

- **`commands/playlist.js/` is a directory** with `.js` in its name. The auto-loader's regex (`/\.js$/`) matches the directory name, and Node resolves the `require()` to `commands/playlist.js/index.js`. Clever but surprising; rename later if it becomes confusing. `commands/book.js/` does the same, and its `index.js` requires its five subcommand files by name, so a stray file dropped in that directory never becomes a command. `commands/apmedia.js/` is the third, with `common.js` and sixteen subcommand files, also required by name.
- **The `Bot` class instantiates its own `PlexAPI`** in `app/bot.js`, separate from `helpers/plexClient.js`'s shared instance. Two TCP connection pools to the same Plex server. Legacy from before the helper existed; could be unified later.
- **`iceName` was a typo** in the Bot class's PlexAPI options — fixed in this iteration to `deviceName`. The Bot now identifies itself correctly to Plex.
- **`!youtube` works in two modes**: a URL plays directly; anything else hits `@distube/ytsr` for search and plays the top video result.
- **A download's `'finish'` or `'end'` must not end a track.** Until October 2026 YouTube tracks were cut short: at the shipped `youtube_quality` of `lowestaudio`, a 60 s video was dropped before it played and a 3:30 one stopped after 47.7 s. `runPlayback` ended a track on its download's `'finish'` as well as on the player going Idle. ytdl's stream emits `'finish'` once the whole file has been written into it, with 0.9–1.15 MB of audio still buffered ahead of the player, about 2.5 minutes at `lowestaudio`. `'end'` is early too: on a real player with a 120 s track, `'finish'` came at 0.2 s, `'end'` at 89 s and Idle at 120 s. A Plex download never emits `'finish'`. Covered by `test/playbackDownloadEnd.test.js`.
- **YouTube playback can break upstream** when YouTube rotates its player. The cure is `npm install @distube/ytdl-core@latest` (the fork ships patches fast). When it fails, the cipher-parse warnings appear in the log.
- **`config.managedUser` in `plex.js` is reserved** for a planned user-switching feature that isn't wired up yet.

---

## Tag search and the inferred-tag sidecar

The subsystem behind `/vibe` and `/tags`. Four facts about Plex drive the whole design:

1. A section listing (`/library/sections/<k>/all?type=10`) returns **no Mood and no Style** on
   tracks, whatever the library holds. Only `/library/metadata/<key>` carries them.
2. Those tags *do* exist as **filters**: `/library/sections/<k>/mood?type=10` lists the vocabulary
   (258 moods on the reference library), and `?mood=<key>` returns just its tracks, in
   milliseconds.
3. Most tracks have no mood data at all — roughly 70% on the reference library.
4. The full library is large (14k tracks / 19 MB), so pulling it per command is both slow and,
   because of (1), useless for tag matching.

The pipeline:

1. **Vocabulary** (`helpers/plexTags.js`) — the section's real mood/genre/style tags, cached for
   an hour.
2. **Mapping** — Gemini turns the user's request into tags **chosen from that closed list**, as
   many as genuinely fit. Unconstrained it invents plausible tags that match nothing, which is
   what made the original filter fall back to title substring matching.
3. **Retrieval** — one query per chosen tag; results are unioned, each track carrying the tags it
   actually matched. Ground truth, so the curator LLM downstream reasons about real metadata.
   The candidate list is then ordered by a weighted shuffle (`helpers/selection.js`): a track
   matching six requested moods reaches the front far more often than one matching a single mood,
   without ever being guaranteed a slot, so the same request twice does not return the same queue.
4. **Sidecar** (`helpers/tagSidecar.js`) — approved inferred tags are searched alongside Plex, so
   tracks Plex never tagged become reachable. Plex wins per dimension, always.
5. **Rotation + discovery** (`helpers/recentPicks.js`) — recent picks take a score handicap, and a
   configurable share of each queue is given to random untagged tracks, which then feed step 6.
6. **Review** (`helpers/tagInference.js`) — tags are proposed for queued tracks Plex has nothing
   for, and approved **one track at a time**. Approve writes that track immediately; reject writes
   nothing; feedback regenerates that track's suggestion and is remembered for later runs.

Nothing here writes to Plex. The store is `data/inferred_tags.json` (atomic writes, pending
reviews persisted so a restart doesn't strand a card), with `PLEXBOT_TAGS_FILE` overriding the
path for tests or an externally managed sidecar.

## Discord sends through a connection drop (`helpers/discordRetry.js`)

The PC is on Wi-Fi only and regularly cannot open a connection to discord.com:443 for seconds to
minutes. undici then throws `ConnectTimeoutError` (`UND_ERR_CONNECT_TIMEOUT`, after its 10 s
connect timeout), and `@discordjs/rest` 2.6.1 retries only `AbortError` and `ECONNRESET`, so
every send in that window failed at once. The logs for 2026-10-24 to 10-29 show what was lost: 5
to 14 audiobook card updates a day, `!book` and `!ap` replies, interaction defers, AP relay posts,
and on 10-27 12 of about 24 music now-playing messages in one hour, each also an unhandled
rejection because that send had no catch. It has one now (`Now-playing message failed:`).

`app/utils.js` builds the Client with `rest: discordRetry.restOptions()`, a `makeRequest` that
wraps discord.js's own undici strategy:

- **Only a failure that proves nothing reached Discord is held** (`isConnectFailure`): a connect
  timeout, a refused connection, no route, a DNS failure. A socket error mid-request, a header or
  body timeout and any HTTP status go back to discord.js unchanged, because a second try of a POST
  that did arrive posts it twice. Interaction callbacks are never held (the token dies 3 s after
  the click), nor are stream bodies (the first try used them up).
- **Holding.** Tries repeat after 1, 2 and 4 s, then every 8 s, and the first success wakes every
  held request. Each attempt is a 30 s window (`REST_TIMEOUT_MS`, the REST `timeout`). When it
  closes on a held request the wrapper returns an `AbortError`, which discord.js answers with its
  next attempt. Its default 3 retries give 4 windows, about 2 minutes, which covers the outages in
  the logs. The retries were left alone: every `AbortError` retry of a POST whose answer was only
  slow can post it twice, and a longer window means fewer of them.
- **The start margin.** No held try starts in the last 15 s of a window (`START_MARGIN_MS`), except
  in a request's last attempt: discord.js never retries that one, so a try cut off there cannot be
  sent twice, and a connection that comes back late in it is still used. A try
  that connected and sent its POST just before the window closed got the `AbortError` too, and
  discord.js sent the message again; a review harness on 2026-10-29 got 2 POSTs from one send that
  way. undici's 10 s connect timeout covers DNS, TCP and the TLS handshake, so a try that starts at
  the margin may connect only after 10 s and then has at least 5 s for the answer. That is the
  cushion stock discord.js gives its own first try (its 15 s timeout minus the same 10 s
  connect), so a late held try is never more likely than stock to be cut off after its body went
  out. The cost: after the connection comes back, a held send can wait up to 15 s for its next
  window. The wait before a try is cut to end at the margin; a try that fails at or after it ends
  that window's tries, so a fast failure (refused, DNS, Wi-Fi off) does not retry back to back;
  and a request woken inside the margin by another request's success waits for the window to
  close instead. `test/discordRetryRest.test.js` covers these against a real `REST` instance.
- **429s.** discord.js re-runs a request after a 429 without counting a retry, so the wrapper
  does not count that call as an attempt either. Otherwise a request that met a rate limit before
  an outage would give up one window early.
- **Order.** `@discordjs/rest` runs one route bucket's requests one at a time, and a request's
  retries happen inside its turn, so a held message delays the ones behind it in that channel and
  is never overtaken.
- **Giving up.** On the last attempt, a window that closes while the request waits fails it with
  the connect error and logs `Discord send gave up after N s: <route> (<error>)`. A window that
  closes during a try may have cut off a request already sent, so that one fails with the
  `AbortError` and logs `Discord send timed out after N s and may have gone through: <route>`.
- **Log lines.** An outage logs `Discord is unreachable; holding sends and retrying` once, then
  `Discord reachable again after N s; K sends went through late` (with `, J gave up`) once the
  held requests have drained, or 15 s after the first success. Routes carry no ids or webhook
  tokens. Every Client shares one `makeRequest`, so a `!restart` during an outage logs it once.

Still lost: anything held past about 2 minutes, and an interaction defer sent during a drop. The
AP relay rebuilds missed keyed lines through its catch-up.

## Logging

Every log line goes through `helpers/logger.js`. Format:

```
[2026-05-16T10:44:27.633Z] INFO  Bot ready — logged in as ...
```

Levels: `debug`, `info`, `warn`, `error`. Set `LOG_LEVEL=debug` to surface the verbose Gemini debug output and other internal traces. Default is `info`.

Errors caught by the global `uncaughtException` / `unhandledRejection` handlers (`app/utils.js`) print at `ERROR` level but **do not exit the process**, because the bot is meant to survive transient async errors.

Two sinks, both under `data/logs/`, both kept indefinitely. A third, the voice-health log (`voice-<date>.jsonl`), is written only while `voiceHealthEnabled` is on; see "Voice health and process priority".

Set `PLEXBOT_LOG_RETENTION_DAYS` to a positive number to delete day-files older than that; unset, 0 or unparseable keeps everything, which is the default. One variable covers both sinks and the voice-health log.

Retention and the read window are separate. Readers default to the most recent 14 day-files (`commandLog.DEFAULT_READ_DAYS`), because reading every day since install would only get slower as the pile grows. `npm run logs -- --days=60` widens it, `--all` reads the lot, and a `--since` longer than the default widens it on its own.

Everything else that reads is windowed, so every reader **says so** whenever there are more day-files on disk than it read. `commandLog.windowInfo()` answers that without reading any of them, and shares `windowFor()` with `readInvocations` so the note cannot describe a window nobody used. This was `--stats`-only at first, and the gap was not cosmetic: a search whose match fell outside the window answered `No invocations logged yet.` with a year of files sitting in `data/logs/`.

**`helpers/logger.js`** mirrors console output to `bot-YYYY-MM-DD.log`. Console-only logging meant
any failure nobody was watching scrolled past unrecoverably. Each argument is made a string first,
a string as it is and anything else through `util.inspect` (depth 4, one line), which prints an
Error's stack, its `cause` and its own properties. Each string goes through `logSecrets.redact`,
and the file line and the console both get those strings, never the caller's objects, so a token
inside an Error, its cause or a request's headers reaches neither sink, and nothing is written to
the caller's objects.

**`helpers/commandLog.js`** records structured JSON Lines: `invoke` (path, command, args, user,
channel), `outcome` (ok, ms, error stack) and `output` (what the bot posted). One object per line,
so a process killed mid-append costs one event rather than the file.

The audiobook suite adds three event types to the command log: `music-gated-by-book` (a music
request queued behind a book, with the guild, work and queue length), `book-stream-error` (ffmpeg
failed to spawn or its stream errored) and `book-save-failed` (a bookmark write failed; recorded
once per failure streak, with `Audiobook bookmarks are being saved again.` in the bot log on
recovery).

The Plex Media world adds its `apmedia-*` events, each listed with its fields under **Command
log.** in its "Lifecycle and health" section, and keeps `[waiting-on marks not logged]` in place of
each reply line that shows a waiting-on mark. A `/apmedia` button click is logged with path
`button` and the command `apmedia:page`, `apmedia:consent`, `apmedia:decline`, `apmedia:unlink`,
`apmedia:send` or `apmedia:leave`. `app/bot.js` adds `voice-close` at a music player's Idle whose
voice connection reads Disconnected, the one record of the bot's own voice state ("DeathLink and
TrapLink").

The read-along keeps book text out of both sinks. `commandLog.summarise` records any payload
carrying a `bookpage:` component as `[book text not logged]`, which covers DM sends seen by the
`messageCreate` recorder, ephemeral replies and button reports alike, and `calibrePassword` joins
the redacted secrets. Its bot-log lines carry ids, codes, counts and timings only. See
"Read-along (Calibre and sidecar ebooks)".

Wiring lives in `app/music.js`. Invocations are logged in all three dispatch paths — prefix, slash
and button. Output is captured once, in a `messageCreate` listener filtered to the bot's own
messages, rather than at the couple of hundred call sites that produce it; each is correlated to
whatever command last ran in that channel within a two-minute window. Correlation is best-effort
by design: a Kometa broadcast or a game timer arrives with no invocation attached, which is
exactly what it is, and `npm run logs` reports those separately.

The secrets in `config/keys.js`, `config/plex.js` and `config/config.js` (below) are redacted
before any line is written. Both sinks swallow their own write errors — a logger that throws is
worse than a logger that loses a line — and both honour env kill switches
(`PLEXBOT_COMMAND_LOG=0`, `PLEXBOT_LOG_TO_FILE=0`) plus `PLEXBOT_LOG_DIR` for redirection.

`helpers/logSecrets.js` does the redacting for both logs: the bot token, the Gemini key, the Plex
`token` and `homeOwnerToken`, the Tautulli key and the Calibre password, each of 8 characters or
more. It requires the config files only inside `secrets()`, on the first line either log writes,
and holds those modules: each line reads the six values off them again and builds the list anew
only when one changed, so a key or password `/config` sets on the live config is redacted from the
next line on. It never logs, since `logger.js` redacts through it. `commandLog._reset()` calls
`logSecrets._reset()` too, which forgets the modules, the values and the list, so a test that puts
config modules of its own in place has them read.

`scripts/logs.js` (`npm run logs`) folds the events back into one record per invocation and prints
them as a transcript, with `--errors`, `--command=`, `--user=`, `--since=`, `--n=`, `--stats` and
`--raw`.

## Adding a new command

1. Drop a new file in `commands/<name>.js`.
2. Export `{ name, command: { usage, description, process } }` (and optionally `aliases: [...]`).
3. The boot loader picks it up automatically — no registration needed.
4. Inside `process`, call `bot.X()` methods, `bot.plex.query(...)`, `bot.songQueue.push(...)`, etc.
5. For AI commands: import `getModel` from `helpers/geminiAPI.js`. Don't construct your own `GoogleGenerativeAI`.
6. For error replies on AI commands: wrap your AI call in try/catch and pass to `helpers/aiErrorHandler.js`.
7. Add a `slash` block. **If the command needs an argument, declare it as a required option** — otherwise the slash form has no field to type into and can never work. Check the spec against what `process` actually reads, in both directions: an option nothing consumes is as broken as a missing one.
8. Run `npm run check:slash`.
9. Add the command to `commands/help.js`'s embed text so it shows up in `!help`.

---

## Where each major feature lives

| Feature                          | Entry point                          | Helper(s)                                                   |
| -------------------------------- | ------------------------------------ | ----------------------------------------------------------- |
| Audio playback (Plex + YouTube)  | `app/bot.js` `playSong()`            | `@discordjs/voice`, `@distube/ytdl-core`, `node-fetch`      |
| YouTube search                   | `commands/youtube.js`                | `@distube/ytsr`                                             |
| Plex library search / queue      | `app/bot.js`                         | `plex-api`                                                  |
| Custom playlists                 | `commands/playlist.js/`              | `app/bot.js#addToPlaylist`                                  |
| AI trivia / minigames            | `commands/{trivia,badplot,...}.js`   | `helpers/geminiAPI.js` + `aiErrorHandler.js`                |
| Group / curator recommendations  | `commands/{curator,groupwatch,quest,identify,vibe,sonic}.js` | `helpers/geminiAPI.js` |
| Plex requests board              | `commands/request.js`                | `data/plex_requests.json`                                   |
| D&D character sheets             | `commands/{buildcharacter,mysheet,profile}.js` | `aiCharacterMapper.js`, `compendiumProvider.js`, `characterStorage.js` |
| Playnite game launching          | `commands/{game,launch,backlog,pickgame,stats}.js` | `helpers/playniteAPI.js`, `aiGameRecommender.js`    |
| Stats / diagnostic               | `commands/{stats,test}.js`           | `tautulliAPI.js`, `playniteAPI.js`, `healthCheck.js`        |
| Broadcasts (Kometa + game launch) | `helpers/eventServer.js` (inbound)  | `helpers/broadcast.js`; `scripts/` (autostart + Playnite hook) |
| In-Discord config wizard         | `commands/config.js`                 | `helpers/configStore.js`; `config/config.js` overrides layer |
| Audiobooks and podcasts          | `commands/book.js/`, the card's `book:*` buttons | `helpers/bookEngine.js` (player), `bookModel.js`, `bookmarks.js`, `bookCard.js`, `bookButtons.js` |
| Audiobook catalog                | `helpers/bookLibrary.js` (Plex), `/book rescan` | `helpers/bookCatalog.js`, `bookTags.js` (ffmpeg children), `bookCatalogStore.js`; `data/book_overrides.json`, `data/book_tags.json` |
| Book metadata and owner edits    | `!book edit` (`commands/book.js/edit.js`), every build | `helpers/bookMetadata.js`, `bookLookup.js` (opt-in, Audible); `data/book_lookup.json` |
| Finding a book by name           | `!book play`, autocomplete, unknown subcommands (`commands/book.js/index.js`) | `helpers/bookSearch.js`, `bookEngine.js` `pickWork`, `bookCatalogStore.findWorks` |
| Library view and sections        | `!book library` (`commands/book.js/library.js`), the `book:lib:*` menus | `helpers/bookLibraryButtons.js`, `bookSections.js`, the select branch in `app/music.js` |
| Calibre index                    | every rebuild, the 15-minute check, `!book calibre` (`commands/book.js/calibre.js`) | `helpers/calibreIndex.js`, `calibreMatch.js`, `calibreClient.js`; `data/book_calibre.json` |
| Chapter words on the card        | `helpers/bookEngine.js` `view()`, `/book chapter` | `helpers/bookChapterLabel.js`, `readAlongModel.js` |
| Book audio from Plex             | `helpers/bookResource.js`            | `helpers/partProxy.js`, `bookAudio.js`, ffmpeg-static         |
| Read-along (book text in DMs)    | `commands/book.js/text.js` (`!book text`), the card's 📖 (`bookread:*`) | `helpers/readAlong.js` (pager), `readAlongModel.js`, `readAlongCard.js`, `readAlongButtons.js`; hooks in `bookEngine.js` |
| Ebook sources and the text cache | `!book link`, `helpers/bookTextSource.js` | `helpers/calibreClient.js`, `bookTextStore.js`, `epubTextWorker.js` (parse child), `epubText.js`; `data/book_text/` |
| Books kept out of music          | every music picker, search and Hitster | `helpers/longForm.js`; the Plex fragment in `plexTags.js` and `commands/list.js` |
| Music and books sharing voice    | `app/bot.js` `runPlayback` gate, `musicBusy()` | `helpers/voiceClaims.js`, `bookEngine.blocksMusic` / `routeGeneric` |
| Voice-health log                 | `commands/voicehealth.js`            | `helpers/voiceHealth.js`, `voiceHealthFormat.js`; hooks in `app/bot.js` and `bookEngine.js` |
| Process priority                 | `app/utils.js` `start()`             | `helpers/processPriority.js`                                |
| Sends through a connection drop  | `app/utils.js` `start()` (`rest`)    | `helpers/discordRetry.js`                                   |
| Plex Media world (the apworld)   | `apworld/plex_media/`, `npm run build:apworld`, `/apmedia apworld` | `helpers/apworldBuild.js`; `apworld/tests/` (`npm run test:apworld`) |
| Plex Media world (in the bot)    | `commands/apmedia.js/`, the `apmedia:*` buttons, `apMediaGame.start()` in `app/music.js` | `helpers/apMediaGame.js` (orchestrator), `apMediaClient.js`, `apMediaCredit.js`, `apMediaStore.js`, `apMediaButtons.js`; `apMediaContracts.js` |
| Plex Media credit sources        | Plex history and sessions, `track-heard` in `app/bot.js`, the book engine | `helpers/apMediaWatch.js` (with `apMediaPlex.js`), `apMediaVoice.js`, `apMediaBooks.js` |
| Locked playlist songs in voice   | `app/bot.js` `skipLocked`, asked in `runPlayback` before the join | `helpers/apMediaGame.js` `lockedFor` (as `bot.autoskip`), `helpers/apMediaAutoskip.js`; `apMediaAutoskip` in `config/config.js` |
| Plex Media lists                 | `/apmedia yaml` (`commands/apmedia.js/yaml.js`), with or without an Options Creator file | `helpers/apMediaYaml.js` (`readPlayerYaml` for a file, through the `yaml` package), `apMediaPlan.js`, `apMediaPlex.js` |
| Plex Media polite exit           | `/apmedia leave` (`commands/apmedia.js/leave.js`), the `apmedia:leave:` buttons, the minute's tick | `helpers/apMediaGame.js` (`leave`, `leaveStatus`, `stepLeaves`), `apMediaClient.js` (`say`, `scout`), `apMediaButtons.js` |
| Plex Media playlists             | `/apmedia switch playlists on`, then each change on the slot's list | `helpers/apMediaGame.js` (`listsPlan`, `runLists`, `listsDone`, `removeLists`), `helpers/apMediaPlexLists.js`, `apMediaPlex.js` (the owner calls) |
| DeathLink and TrapLink           | `/apmedia switch deathlink on` or `traplink on`, then a Plex session's end, a person's `!skip` or `!stop` (`bot.stop(cause)`), a disconnect, a trap that fires, a bounce from the room | `helpers/apMediaGame.js` (`sessionEnded`, `voiceCut`, `onDeath`, `applyDeath`, `sendTrapLinks`, `onTrapLink`), `apMediaLinks.js`, `apMediaClient.js` (tags and bounces), `apMediaWatch.js` (sittings), `apMediaVoice.js` (`onCut`), `apMediaTraps.js` (`death`), `archipelagoMonitor.js` (`sentByBoundSlot`) |
| Plex control                     | `/apmedia switch control on` or `stops on`, then an armed trap, a Rights Expired or a received death | `helpers/apMediaGame.js` (`plexTarget`, `plexStop`, `expiredStops`), `helpers/apMediaPlexControl.js`, `apMediaPlex.js` (`companion`, `terminate`); `apMediaPlexControl` and `apMediaPlexOwnPlayers` in `config/config.js` |
| Audiobook series and stages      | `book_series_order` and `book_progress` in a list, then a Book Progress from the room | `apworld/plex_media/` (`plan.py` `_series`, `_pool`, `stage_of`; `rules.py` `has_steps`, `counter_change`; `registry.py` `count_progress`), `helpers/apMediaYaml.js` (`bookEntry`, `lib.series()`), `apMediaPlan.js` (`seriesSteps`, `stageOf`, `progressShort`), `apMediaCredit.js` (`stageOf`, `openStage`, `idOpen`), `apMediaGame.js` (`creditIds`, `settleBank`, `arrivalLines`, `groupOf`) |
