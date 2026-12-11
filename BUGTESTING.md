# Bug-testing checklist

Practical pass for this bot. Phase 0 is the `/play` symptom specifically; Phases 1–6 are the
repeatable sweep to run after any change that touches dispatch, commands, or deps. Phases 7, 8
and 9 are the first live pass of the audiobook suite, of the voice-health log and process
priority, and of the audiobook read-along, none of which has met a real voice channel yet.
Phase 10 is the first live pass of the catalog's rules version 3: embedded tags, book metadata,
`!book edit`, the optional online lookup and the card's chapter words. Phase 11 is the first live
pass of rules version 5 and what came with it: the one-time id move, short works, typo and series
plays, the sectioned library, the Calibre index and `!book calibre`. Phase 12 checks that sends
made while the PC has lost Discord arrive late, and once. Phase 13 is the first live pass of the
read-along's MOBI and AZW3 conversion and of `audiobookControls`, who may use a book card. Phase 14
is the first live pass of chapter markers inside single-file books, Phase 15 of the read-along's
pictures from a scanned PDF, Phase 16 of `!ap next` loading when its room connects, from the
bot's own copy of the seed, with pages and ⭐ hints, and Phase 17 of the Plex Media world: an
Archipelago game made from the Plex library, with its accounts and consent, lists made in the
Archipelago Options Creator, every way a play is counted, and an upload to archipelago.gg. Phase
18 is the first live pass of that world's items and traps (world 0.3.0): snacks and the Snack
Bar, Fast Forward, Remote Control, the holds, and the traps that act on the bot's music and
audiobooks. Phase 19 is the first live pass of world 0.4.0's songs per unlock, a playlist opened 1
to 15 songs at a time, and of the bot skipping a locked playlist part's songs in voice. Phase 20 is
the first live pass of the bot's collected marks and its `played` switch, the waiting-on marks, the
owner's polite exit (`/apmedia leave`) and the Plex playlists, the bot's first writes to Plex.
Phase 21 is the first live pass of `!ap trackerhide`, the list the bot keeps in an Archipelago room
for the Divinity Original Sin 2 PopTracker pack, and the bot's first writes to a room. Phase 22 is
the first live pass of the Plex Media world's DeathLink (a walk-out on Plex, a song lost in the
bot's voice channel, a death from the room), TrapLink both ways, and Plex control, the bot's first
commands to Plex players, whose steps come first in it. Phase 23 is the first live pass of world
0.4.1, audiobook series order and audiobooks in stages opened by Book Progress, on a throwaway
seed, after its install beside a running seed of world 0.4.0.

The bot now persists its own logs to `data/logs/`, so a failure you didn't happen to be watching
is still there afterwards:

```bash
npm run logs -- --errors
```

That prints each failed command with its arguments, who ran it, and the stack. `npm run logs`
alone shows recent commands paired with what the bot replied.

---

## Phase 0 — Triage: a slash command fails but its `!` version works

The two paths share `plexCommands` and the same `process()` function
([app/music.js:37](app/music.js#L37) prefix, [app/music.js:72](app/music.js#L72) slash), so a
symptom that hits *only* the slash side is almost always registration or authorization, not the
command. Answer Q1 first — it splits the tree.

**Q1. Does `/play` appear in Discord's command picker when you type `/`?**

### It does NOT appear → registration/authorization

- [ ] **Restart the bot and read the boot lines.** Registration only runs on `clientReady`
      ([app/music.js:16](app/music.js#L16)). You want to see
      `Registered 57 slash commands in guild 396106436326981642 (instant).`
      Anything starting `Failed to register slash commands` is the answer — the error text names
      the cause (403 Missing Access, 401, invalid form body).
- [ ] **Confirm the bot was invited with the `applications.commands` scope.** This is the #1
      suspect for a bot that started life prefix-only: an invite with just the `bot` scope logs in
      fine, receives messages fine, and gets **403 Missing Access** on
      `guild.commands.set()`. Fix = re-invite with both scopes (no kick needed, it re-authorizes in
      place):
      `https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot%20applications.commands&permissions=<perms>`
- [ ] **Confirm you're testing in the right server.** In the copy you actually run (the
      `experimental` checkout in the project root) `testGuildId` is `396106436326981642`, so
      commands register in **that guild only**. They will not appear in any other server, and
      guild-scoped commands never appear in DMs. Prefix commands work everywhere — which
      reproduces this exact symptom. Note this branch's [config/config.js](config/config.js) has
      `testGuildId` blank, i.e. global registration with up-to-an-hour propagation.
- [ ] **Ask Discord what it actually has registered** (read-only, uses the local token):

```bash
node -e "const k=require('./config/keys.js'),c=require('./config/config.js');const h={Authorization:'Bot '+k.botToken};fetch('https://discord.com/api/v10/applications/@me',{headers:h}).then(r=>r.json()).then(async a=>{for(const u of [['guild',`/applications/${a.id}/guilds/${c.testGuildId}/commands`],['global',`/applications/${a.id}/commands`]]){const r=await fetch('https://discord.com/api/v10'+u[1],{headers:h});const j=await r.json();console.log(u[0],r.status,Array.isArray(j)?j.map(x=>x.name).join(' '):JSON.stringify(j));}})"
```

- [ ] **Restart your Discord client** (Ctrl+R). The picker caches; a freshly registered command
      sometimes needs a reload to show up.
- [ ] If you booted a checkout with `testGuildId` blank, registration is **global** — up to an
      hour to propagate, and it does not remove commands previously registered guild-scoped.

### It DOES appear but errors → runtime

- [ ] `"This interaction failed"` immediately → the defer failed. Look for
      `Failed to defer interaction for /play` in the log.
- [ ] `"❌ Command failed — check the bot log"` → `process()` threw; the stack is in the log
      ([app/music.js:126](app/music.js#L126)).
- [ ] Stuck on *"Bot is thinking…"* forever → the command never produced output. Every code path
      must reach a `reply()`/`channel.send()`; the first one becomes `editReply`
      ([helpers/interactionAdapter.js:25](helpers/interactionAdapter.js#L25)).
- [ ] `/play` with no `song:` value and an empty queue is *expected* to answer `PLAY_FAIL` — make
      sure you're not reading correct behavior as a failure.
- [ ] Not in a voice channel → `playSong` needs `message.member.voice.channel`
      ([app/bot.js:414](app/bot.js#L414)).

---

## Phase 1 — Boot

- [ ] `Process priority: above_normal` (or `normal`, if that is what `/config` → Voice says). On
      Linux or Docker without `CAP_SYS_NICE` there is one `Could not set process priority` warning
      instead, and the bot carries on.
- [ ] `Loaded 57 commands (4 aliases)`: any `Failed to load N command file(s)` line means a
      command file is broken and **silently unavailable on both paths**.
- [ ] `Registered N slash commands …`: N should equal the number of slash-declaring commands
      (57 on 2026-11-12, with `/apmedia`; the aliases `?`, `plextest`, `archipelago` and `books`
      are correctly excluded).
- [ ] Health monitor / event server / presence / theater lines appear as expected for the
      toggles in config, and `Plex Media started.` when `apMediaEnabled` is on.
- [ ] No `Uncaught exception` / `Unhandled promise rejection` in the first 30s.
- [ ] Run **Stop Plex Bot** mid-book, start the bot, resume; then the same mid-strict-title on a
      linked Plex Media slot. The console prints `Shut down cleanly.`, the log shows
      `Asked to shut down through the single-instance pipe (stop-bot.ps1).` and then
      `Bot shutdown`, the book resumes at the exact place, and `/apmedia progress` shows the title's
      heard ranges up to the stop.

## Phase 2 — Slash registration integrity

`client.application.commands.set()` / `guild.commands.set()` is **all-or-nothing**: one malformed
spec anywhere means *zero* commands register and every `/x` disappears at once. Validate offline
before booting whenever you add or edit a `slash:` block:

```bash
npm run check:slash
```

It checks the rules Discord rejects on: lowercase names matching `^[\w-]{1,32}$`, 1–100 char
descriptions, ≤25 options/choices, no subcommands mixed with top-level options, and
**required options declared before optional ones**. It also warns when a command bails out
without an argument but declares no option to supply one, the bug that shipped twice. Since the
audiobook suite it also checks that every choice value matches its option's type (a number on a
STRING option takes down the whole registration), choice names of 1–100 characters, choices and
autocomplete only on STRING, INTEGER or NUMBER, and Discord's 4,000-character budget per command.
All 57 specs passed on 2026-11-12, 35,367 bytes of registration payload: the largest is
`/apmedia` at 2,958 characters (11 subcommands), then `/book` at 2,917 (24) and `/ap` at 2,783
(22).

- [ ] New/edited `slash:` block → re-run the validator.
- [ ] Renamed or deleted a command → confirm the stale one disappeared from the picker (the `set()`
      call replaces the whole list, so it should).

## Fixed — regression checks

These all shipped broken and are now fixed. They are worth re-running after any change to the
slash plumbing, because each one was invisible from the prefix side.

**Arguments reaching the command.** The adapter used to set `content` to the bare argument
string, but several commands parse args as `content.split(' ').slice(1)` — so the first
argument was eaten. `content` is now prefix-shaped (`!name args`).

- [ ] `/game title:<x>` returns metadata (used to answer "please provide a game to search for")
- [ ] `/launch title:<x>` finds the game
- [ ] `/profile mode:regen` actually regenerates (used to silently ignore the mode)

**Spec matching the parser.** A slash spec has to line up with what `process` reads, in both
directions — a declared option nothing consumes is as broken as required input never declared.

- [ ] `/song` takes no argument and shows the current track (once demanded a `query` it ignored)
- [ ] `/vibe vibe:<x>` runs (once had no field to type into at all)
- [ ] `/sonic target:<x>` runs (same bug)
- [ ] `/survive start difficulty:nightmare` starts a game (once could only print the menu)
- [ ] `/releasesurvival start category:movies` starts a run (`game` never matched its parser)

`npm run check:slash` catches this class before boot — run it after editing any `slash` block.

**Error reporting that told the truth.** `game`/`launch` used to answer "Search timed out" for
any failure, logging nothing, so a real error was indistinguishable from a timeout.

- [ ] A genuine timeout still says timed out; a real failure names itself and hits the log

**`/vibe` crash.** `rawInputLower` was used in the scoring pass and never defined, so every run
that got that far threw. Both `!vibe` and `/vibe` were affected.

- [ ] `/vibe vibe:"1 hour of cyberpunk nightclub"` completes and queues music

## Tag review and rotation

- [ ] After a `/vibe` run, the review card appears for tracks Plex has no metadata for
- [ ] **Approve** writes only that track — check `/tags list`
- [ ] **Reject** writes nothing and moves on
- [ ] **Tell it why & retry** opens the box, and the suggestion changes to match what you said
- [ ] A restart mid-review keeps both the approved tracks and the remaining card
- [ ] Clicking as a different user is refused
- [ ] `/tags coverage` reports plausible percentages against the library size
- [ ] `/tags export` writes a file with track file paths in it
- [ ] `/tags discovery percent:0` stops wildcards appearing; a non-zero value keeps queue size
      the same (wildcards replace curated picks rather than adding to them)

## Phase 3 — Prefix ↔ slash parity

For each command you touch, run it **both ways** and compare. The slash path flattens options into
the same space-separated `query` string the prefix parser produces
([helpers/slashRegistry.js:142](helpers/slashRegistry.js#L142)), so mismatches show up as wrong
args rather than crashes.

- [ ] `!play beatles` vs `/play song:beatles`
- [ ] `!playlist play mix -r` vs `/playlist play name:mix shuffle:True` — the boolean emits the
      literal `-r` token via `flag`; if a new boolean option forgets `flag:`, the parser receives
      the string `"true"`.
- [ ] `!volume 50` vs `/volume level:50`, `!playsong 3` vs `/playsong number:3` — INTEGER options
      stringify.
- [ ] `!mysheet @user` vs `/mysheet user:@user` — mentions come from the USER option via the
      adapter's `mentions.users.first()` shim
      ([helpers/interactionAdapter.js:52](helpers/interactionAdapter.js#L52)), not from message text.
- [ ] Subcommand commands (`/playlist`, `/library`, `/list`, `/request`, all the game ones):
      the subcommand name is prepended to `query`, so `!request complete 4` ≡
      `/request complete id:4`.
- [ ] Autocomplete-backed options (`/playlist print|remove|add|delete|play`) populate; an
      undeclared handler silently returns an empty list ([app/music.js:75](app/music.js#L75)).

## Phase 4 — Interaction-lifecycle traps (slash only)

- [ ] **First output ≠ later output.** The first `reply()`/`channel.send()` becomes `editReply`,
      everything after is a normal channel message. Commands that edit their own status message
      later should be checked once via slash.
- [ ] **15-minute token.** If a command's *first* output comes more than ~15 min after invocation,
      `editReply` fails. Relevant to the long game flows (`/trivia`, `/hitster`, `/groupwatch`,
      `/survive`, `/quotethebard`).
- [ ] **Collector flows.** Games collect on `interaction.channel` — verify the collector still sees
      replies when the game was started with `/` instead of `!`.
- [ ] **DM flows.** `/request add`, `/playlist plex-list`, `/playlist plex-copy` open a DM and await
      messages there. Test with DMs closed too — `createDM()` rejects and should surface an error,
      not a silent hang.
- [ ] **Ephemeral commands** (`/config`) answer privately and stay private. `/book` is private
      for every subcommand except `/book leaderboard`, including its second and later replies (a
      "Which one?" list, a chapter list), which go out as private follow-ups rather than channel
      posts.

## Phase 5 — Playback (the part that breaks quietly)

- [ ] Queue one track, let it finish → bot advances, then disconnects.
- [ ] Queue several, `!skip` mid-track, `!pause`/`!resume`, `!stop` while idle (`stop()` touches
      `this.conn`/`this.dispatcher` with no null guard — [app/bot.js:405](app/bot.js#L405)).
- [ ] `!pause`, `!resume`, then click the now-playing card's Pause/Resume button: it pauses, and a
      second click resumes. The next track's card reads Pause. A second `!resume` replies "Nothing
      to be resume."
- [ ] Start playback from two different channels/users back to back (`workingTask` semaphore).
- [ ] A track that 404s on Plex → `⚠️ Playback failed … Skipping.` and the queue advances.
- [ ] `!youtube` a URL (ytdl path) as well as `!play` a Plex track. Queue two videos with
      `!youtube` and let the first play to its last second: the second is announced only then.

## Phase 6 — Integrations

- [ ] `/diag` — one call covers Plex, Gemini, Tautulli, Playnite connectivity.
- [ ] Plex Home account switching (`/playlist plex-list account:…`).
- [ ] Tautulli-backed `/stats`, Playnite-backed `/launch`, `/pickgame`.

## Phase 7: Audiobooks and podcasts (live)

Built and unit-tested offline (398 tests in 24 files, the filters and guards mutation-checked),
never yet run against a live voice channel and a live Plex. Everything below is what the tests
cannot reach. Watch `npm run logs -- --raw` for `music-gated-by-book`, `book-stream-error` and
`book-save-failed` while you go.

**Turning it on**

- [ ] Before enabling: `/book play` and every other subcommand answer "📚 Audiobooks are turned
      off…", the help embed has no AUDIOBOOKS line, and nothing about music has changed.
- [ ] `/config` → Audiobooks → enable. No restart. The first `/book play` says "Reading the
      library (about 20 s)"; a minute later `/book library` lists the sections. The help
      embed now has the AUDIOBOOKS line.
- [ ] `/book rescan` as the owner reports works, parts, hours, any low-confidence part orders and
      the long folders left as music. As anyone else it is refused. During a Plex library scan it
      says Plex is scanning.
- [ ] Put a deliberate JSON typo in `data/book_overrides.json`, `/book rescan`: the reply names the
      error and the catalog is unchanged. Fix it, rescan: the override applies.

**Playing**

- [ ] Resume 5 h into a single-file m4b that has embedded chapters: audio within about 2 s.
- [ ] Note the time to first audio at the start, an hour in and five hours in. `-analyzeduration
      0` sits after `-i`, so ffmpeg still runs its default 5 s input analysis; if resumes feel slow,
      this is the number to bring back.
- [ ] ±30 s across a part boundary lands in the previous or next file at the right spot.
- [ ] `/book chapter` autocomplete is centred on the current chapter; jump to chapter 4 of 6 inside
      that m4b.
- [ ] `/book goto 1:23:45`, `+5m`, `-90` all land; `/book goto 1:75` is refused.
- [ ] 1.5x, then back to 1x: pitch is normal at both, and `/book shelf` shows the right %.
- [ ] `/book sleep` 5 min: stops after 5 minutes of listening, not counting a pause in between.
- [ ] `/book sleep` end of chapter, including the **last** chapter of a chaptered m4b: it stops
      there and does not run on into the next file.
- [ ] A work with 300 or more part files plays from one file into the next with only card edits:
      no voice rejoin, no new message.
- [ ] The card still edits after 15+ minutes (it is a channel message, not an interaction reply).
- [ ] Rapid ±30 s clicks: one stream, ending where the clicks add up to.

**Voice and presence**

- [ ] Leave voice: the card says you left and shows Resume; rejoining does not resume on its own.
      After `audiobookIdleLeaveMinutes` (10) the bot leaves.
- [ ] Disconnect the bot from voice: the card ends with "🔌 Lost the voice connection", and
      `/book play` resumes from the saved place.
- [ ] Move the bot to another channel: it either carries on there or ends the same way with the
      place saved. Note which. Silence with a live card is the failure.
- [ ] `/book stop` while the bot is still joining, then `/book play` again: it starts, and the
      bookmark did not move.
- [ ] `/book play` from phone and desktop at once: one session; the second gets "Still joining the
      voice channel, one moment."

**Music and books in one server**

- [ ] `!play <song>` during a book: one short reply each time ("📚 Queued behind …'s book (N
      waiting)."), the long explanation at most once per 30 s. `/book stop` then starts the queued
      music.
- [ ] `/play song:<x>` during a book: the "thinking…" closes with the queued line.
- [ ] Sleep timer, leaving voice, or the book finishing with music queued: the music does **not**
      start on its own.
- [ ] `!stop` on music, then `/book play` straight away: accepted.
- [ ] `/book play` while music is playing: "Music is playing here. Stop it with !stop, then /book
      play."
- [ ] `!hitster` create and start during a book: refused, naming the listener. `/book play`
      during a Hitster game: refused.
- [ ] `!pause`, `!resume`, `!skip 3` (moves **one** chapter) and `!stop` during a book act on the
      book. `!stop` also clears the music queue and does not start it. Someone not allowed to
      control the book is told whose book it is, and the book plays on.
- [ ] The old now-playing card's Pause/Resume on a parked book resumes it.
- [ ] Someone the `audiobookControls` setting leaves out, clicking the card's controls, gets the
      private "This is …'s book" refusal; the owner, and someone in the channel after the listener
      left, can pause and stop. Phase 13 goes through each mode.
- [ ] Clicking a card from an earlier session strips its buttons and says so privately.

**Bookmarks and finishing**

- [ ] `!restart` mid-book: the place is saved. `scripts/stop-bot.ps1` mid-book, start, resume:
      nothing lost on a clean stop (`Shut down cleanly.`), at most 15 s on the forced fallback.
- [ ] Resume the next day: it rewinds 30 s (10 s after more than 5 minutes away).
- [ ] Re-scan the library in Plex, then resume: it plays (the part key is repaired), from the right
      place.
- [ ] Stop within the last 2 minutes of a book: not finished; the ended card offers ✅ Mark
      finished. Only the listener can press it; pressing it marks it finished once.
- [ ] Catch up on a podcast, add an episode in Plex, wait for the hourly check or `/book rescan`,
      `/book play`: it starts on the new episode ("▶ 1 new episode since you caught up").
- [ ] `/book play` on a finished book: "You finished this on …, starting again."
- [ ] `/book forget` asks first (a button on `/`, `!book forget <id> confirm` on `!`).
- [ ] `data/book_bookmarks.json` exists after a play, and `data/book_bookmarks.json.bak` appears
      within the hour.
- [ ] `/book leaderboard` is public; `/book stats`, `/book shelf` and the rest are private.

**Books kept out of music**

- [ ] The Plex-side filter syntax (`album.id!=…&artist.id!=…`) was taken from probes before the
      build and has not been re-checked since. `!list` browse shows no chapters, and the Hitster
      pool shrinks by the number of dated book parts. If either is wrong, every Plex-side count
      and sample is wrong too.
- [ ] `/vibe`, `/sonic` and `!random` never return a chapter over several runs.
- [ ] `/vibe <a book author>`: nothing queued, a "📚 Also in your books" line.
- [ ] `/sonic songs like <a book title>`: the redirect line, no anchor track.
- [ ] `!quotethebard start easy playlist <a playlist of only books>`: refused.
- [ ] `!play <a book title>`: music hits as before plus the redirect line; a page of only books
      says "Those are audiobook chapters, not songs." `!album` and `!artist` for a book behave the
      same.
- [ ] `!playlist add` of a book chapter is refused with the redirect.
- [ ] A smart Plex playlist that contains books: "📚 Skipped N audiobook tracks in this smart
      playlist." A regular playlist with a book in it still plays it.
- [ ] `/curate` asking for audiobooks or a book author in Music: no chapter files recommended.
- [ ] `!groupwatch` with target Music, and `!quest` in the Music realm: no chapters.
- [ ] `!identify`, answer Yes (vault), describe a long book you own: one suspect for the book, no
      "Whoa there … possible suspects". (It still says "Grab the popcorn", which reads oddly for a
      book; that wording is unchanged.)
- [ ] `!identify`, answer No (global), naming an audiobook author: still "Good news! … in the
      vault".
- [ ] `!releasesurvival start albums` over several rounds: no audiobook or podcast albums.
- [ ] `/tags coverage`: the track total drops by about the number of catalogued book tracks.
- [ ] Turn `audiobooksEnabled` off: books stay out of music. Turn `audiobooksExcludeFromMusic`
      off: they come back. Turn both back on.

## Phase 8: Voice health and process priority (live)

- [ ] During a track, Task Manager → Details shows `node.exe` at Above normal and its `ffmpeg.exe`
      at Normal.
- [ ] `/config` → Voice → Bot process priority → Normal: the log says `Process priority: normal`
      at once, no restart, and Task Manager agrees. Set it back.
- [ ] `!voicehealth` while the log is off: it explains how to turn it on.
- [ ] `/config` → Voice → Voice health log → on: the log says `Voice health log on`, no restart.
      Turned on mid-track, rows appear within a minute (it adopts the playing connection).
- [ ] `!voicehealth` during music: one row per minute with packets near 3,000, idle minutes
      hidden and counted in the title.
- [ ] `!voicehealth mark choppy for 2 s`: replies "**Marked.**" with the last 2 minutes, and the
      `mark` event is in the list.
- [ ] `!voicehealth 999` gives the usage line; `/voicehealth show minutes:5` and
      `/voicehealth mark` work.
- [ ] During a book: `track` events per part, and `book-early-end` events if Plex stalls.
- [ ] `data/logs/voice-<today>.jsonl` gains one `min` line per active minute and nothing while
      idle.
- [ ] `!voicehealth 120` after a long session still fits one message (oldest minutes dropped).
- [ ] Pull the network for a few seconds mid-track: the minute shows `N` and the events show
      `conn` or `net` changes.
- [ ] Turn the log off: `Voice health log off`, and the file stops growing.

## Phase 9: Read-along (live)

Built and unit-tested offline: 250 tests added, 1,462 of 1,462 passing on 2026-10-10. In those
tests Calibre is always a fake and every ebook is generated, so nothing below has been seen yet:
a real Calibre, a real EPUB, a DM page in a real client. Needs Phase 7's audiobooks on. Keep
`npm run logs -- --raw` and the bot log open while you go; neither may ever show a sentence of a
book.

**Before you start**

- [ ] The first start after this change rebuilds the book catalog once (the rules version went to
      2). `/book library` afterwards lists the same books as before.
- [ ] Calibre is open with its content server started: `http://127.0.0.1:8080` lists the library
      in a browser.
- [ ] `ownerId` is set (needed for `!book link`).

**The DM page**

- [ ] `!book play The Way of Kings`, then `!book text on`: "📩 Sent to your DMs." (or "Preparing
      the text in your DMs" the first time), and a DM page arrives. The first time, the bot log has
      `Read-along: read the ebook for cache <16 hex>: N sections, N words in N ms.`
- [ ] The page is in the chapter being narrated, and its footer reads "≈ Approximate ·
      dramatized edition · chapter-level · page N of M · following the narration".
- [ ] Let it play: the same message edits itself to the next page about once a minute at 1x.
      Note how far the page is from the voice, in words, at a few points.
- [ ] On a track not named after a chapter, the footer says "estimated from pace". Note how far
      off it is there.
- [ ] At 2x every page still appears, in order, about every 30 s. None is skipped.
- [ ] ±30 s: the page stays or steps one page. `/book chapter` to a far chapter: the page jumps
      there within about 2 s.
- [ ] ◀ and ▶ in the DM move the page, the footer says "browsing: 📍 Now follows again", and it
      stops turning. 📍 Now jumps back to the narration and follows again. (The DM click has no
      guild and no member; this is the path the tests could only fake.)
- [ ] ↪ Play from here on a page a few pages ahead: the audio jumps to that page's first words,
      and the page stays put until the narration passes it.
- [ ] Pause, then ↪ on another page: the book resumes from that page with no rewind.
- [ ] Pause: the footer says "⏸ paused" and nothing turns. Resume: it follows again.
- [ ] `!book text now`: a new page at the bottom of the DM; the old one says "📖 This page moved
      ↓". Clicking a button on the old one changes only that message.
- [ ] ✖ Off: the page says "📕 Read-along is off…", and `!book text` reports it off.
- [ ] `/book stop`: the page becomes "📕 `<title>`: the book stopped, so this page did too." with
      no buttons.
- [ ] The preference is remembered: `!book text on`, `/book stop`, `!restart`, then play another
      book that has an ebook. A new DM page opens by itself. After `!book text off`, it does not.
- [ ] Delete the DM page while the book plays: the log does not fill with errors, and the next
      `/book play` opens a new page.

**📖 on the card**

- [ ] A book with an ebook shows 📖 Text in the card's second row within a few seconds of
      starting. A book with none (a Dan Simmons) and a podcast never show it.
- [ ] As the listener, 📖: a private page, footer "only you can see this; 📍 Now shows the
      latest", with ◀ ▶ 📍 ↪ and 📩 Follow in DMs. On a book never read before, "⏳ Preparing the
      text" comes first, then the page.
- [ ] 📩 Follow in DMs turns the read-along on and opens the DM page.
- [ ] A second account in the book's voice channel clicks 📖: a private page at the same place
      as the listener's, with ◀ ▶ 📍 only (no ↪, no 📩). ◀ ▶ 📍 work for them, and the listener's
      book and DM page do not move.
- [ ] A second account in another voice channel, or in none, clicks 📖: a private "🔊 Join
      `<voice channel>` to read along." with no ping and no text.
- [ ] With that page open, the second account leaves the voice channel and presses ▶: the page
      turns into "🔊 Join `<voice channel>` to read along." with no buttons. Rejoin and press 📖
      on the card: a page again.
- [ ] The second account runs `!book text on`: "📖 Read-along is on. The next book you play opens
      a page in your DMs.", and no DM page of the listener's book opens for them. `!book text now`
      from them says they are not listening to a book. `!book text off` afterwards.
- [ ] 📖 on a card whose book has stopped: "That book is no longer playing."

**DMs closed**

- [ ] Turn off "Direct Messages" from server members for this server (Privacy Settings), then
      `!book text on`: "I can't DM you (your DMs are closed to this server). Use the 📖 button on
      the book card instead…". 📖 still works.
- [ ] With the read-along on and DMs still closed, start a book: exactly one line in the card's
      channel, "📖 `<name>`: I can't DM you the book's text. Open your DMs for this server, or use
      the 📖 button on the card.", with no ping and no book text. Pausing and resuming in the same
      session posts nothing more.

**Calibre closed**

- [ ] Close Calibre after The Way of Kings has been read once: the page keeps turning, and
      `!book text` says "(a cached copy: the source isn't answering)". After `!restart` and a new
      `/book play`, the page still opens.
- [ ] With Calibre closed, `!book text on` on a Calibre book never read before: "Calibre isn't
      answering. Open the Calibre app once…". Open Calibre and run `!book text on` again straight
      away: it works, with no 30 s wait.
- [ ] With Calibre closed, Words of Radiance's text still works (its EPUB is next to the audio).

**Sources and `!book link`**

- [ ] The Final Empire, with no link set: `!book text` works, and `!book link The Final Empire`
      shows Calibre #299 "Mistborn" ✅ (matched by series and book number).
- [ ] Words of Radiance: `!book text` says "text from EPUB next to the audio".
      `!book link Words of Radiance` lists the book's EPUB ✅ and the Pocket Companion with a low
      score and no ✅.
- [ ] `!book link "The Final Empire" 299`, then `id:299`, `isbn:9780765350381` and
      `isbn:0765350386`: each answers "🔗 Linked The Final Empire to Calibre #299 “Mistborn”
      (EPUB)."
- [ ] `!book link <a book> D:\…\file.epub` (a real local EPUB): the echo names the file name only.
      `!book link <a book> \\server\share\x.epub`: "Only a file on this PC's own drives can be
      linked."
- [ ] `!book link The Final Empire off`: `!book text` says it is switched off, and the next card
      has no 📖. `!book link The Final Empire auto` brings it back.
- [ ] `!book link The Final Empire` typed in a server channel: the public reply has no `D:\` or
      other full path and says the full details went to your DMs; the DM has them. The same
      command in a DM shows the full paths there.
- [ ] Someone who is not the owner: "⛔ Only the bot owner can link ebooks."

**Sync marks (📌)**

Built and unit-tested offline on 2026-10-11 (model, store, pager and command tests on synthetic
books), and checked on The Once and Future King's real map with one synthetic mark. No real click
has set one yet.

- [ ] The DM page has a second row with 📌 Narrator is here. The 📖 page has no 📌, for the
      listener or anyone else.
- [ ] On a page that is behind or ahead of the voice, page to the words being read and press 📌 as
      the narrator reaches the page's first words: the page shows that page, its footer says
      "marked · … · 📌 Marked at `<h:mm:ss>` · following the narration", and the time is about a
      second before your click. The next page turns in step with the voice.
- [ ] The confirmation shows once: pause, and the footer drops "📌 Marked at".
- [ ] On a book in hour splits, browse ▶ to a page several chapters ahead and press 📌: "📌 That
      page is too far from where the narrator is…", nothing stored, the page unchanged. Paused, 📌
      says marks need the book playing. A page in the next chapter is refused while a
      chapter-named track plays: near the end of a chapter track, ▶ to the next chapter's first
      page and press 📌: "📌 That page is outside the chapter now playing…", nothing stored.
- [ ] Press 📌 twice on the same page a few seconds apart: `!book marks` lists one mark.
- [ ] `!book marks`: each line has an audio time, the audio's chapter title, you, and the date, and
      no words of the book. `!book marks <title>` from someone not playing it shows the same list.
- [ ] `!book unmark` removes your latest; `!book unmark 2` removes the second if it is yours, and
      answers "⛔ Mark 2 is `<someone>`'s…" if it is not. `/book unmark which:1` works the same way.
- [ ] A non-owner's `!book unmark all` is refused. The owner's `!book unmark all <title>` answers
      "📌 This clears all N marks of `<title>`, set by K listeners…" and clears nothing.
      `!book unmark all <title> confirm` answers "📌 Cleared all N marks of `<title>`", and
      `!book marks` then says there are none.
- [ ] During the closing credits (or an intro), press ◀ to the last chapter's page and press 📌:
      "📌 The narrator is not reading the ebook here…", and nothing is stored.
- [ ] Shared: a second account plays the same recording (another server, or after the first
      stops) with `!book text on`. After the first account marks, the second account's page shows
      "marked" in its footer within a couple of seconds, and `!book text` for either says "📌 N sync
      marks on this recording". Another narration of the same book shows no marks.
- [ ] Text changed: relink the book to another copy of its ebook (`!book link <title> id:N`, or
      edit the EPUB in Calibre). `!book marks` flags the old marks "not used (old ebook text)", and
      pages no longer say "marked". Linking back brings them back.
- [ ] `npm run logs -- --raw` after a 📌: the click and the page edit show no book text, and the bot
      log has `Read-along: mark <8 hex> at N ms, word N.` with no words.

**Nothing in the logs**

- [ ] `npm run logs -- --raw`: every DM page and private page shows as `[book text not logged]`,
      while ordinary replies are logged as written.
- [ ] Search `data/logs/` for a distinctive sentence from a page you read: no hit in
      `commands-*.jsonl` or `bot-*.log`.

**Priority and stutter**

- [ ] The first read of a large ebook while a book plays (Rhythm of War, if it has not been read
      yet): listen for a stutter while "Preparing" shows. With `voiceHealthEnabled` on, run
      `!voicehealth mark first read` and check that minute.
- [ ] Task Manager → Details during that first read: a second, short-lived `node.exe` whose
      command line ends `helpers\epubTextWorker.js --epub-text-child`, at Below normal, while the
      bot's own `node.exe` stays Above normal. It exits within seconds.
- [ ] With Process Lasso running, that child shows up there too for those seconds; this is
      expected. ProBalance was seen on 2026-10-09 lowering a busy node process to Below normal
      with no call from the process itself, which overrides the bot's Above normal exactly when
      it is busy, and an ffmpeg spawned meanwhile inherits Below normal. Exclude `node.exe` and
      `ffmpeg.exe` from ProBalance. The parse child needs nothing more: the bot already runs it at
      Below normal.

## Phase 10: Catalog accuracy and book metadata (live)

Built and unit-tested offline (`npm test` 1,727 of 1,727 on 2026-10-16), and checked by scratch
gates against a read-only snapshot of this library with every store on temp files. None of it has
run in the live bot. The first start after the update rebuilds the catalog once (rules version 3).
**After rules version 5 some expectations here read differently:** a bare `!book library` opens
the section landing (use `!book library series:mistborn` and the like for the series lists below),
the Mistborn works show no edition rather than "(Terence Aselford)", and Hyperion shows edition
"Various" with no narrator. Phase 11 covers those changes.
Run everything as the owner with prefix commands, and keep the bot log open for "Audiobook tag
reads still running" and "Online book lookup ... failed".

**The first rebuild**

- [ ] Before updating, `!book shelf` as the listener with a place in the old "Music" work (1:08:33
      into All Systems Red) shows it there. Note the time.
- [ ] Start the bot. The start-up check rebuilds the catalog, and that build makes the one rename:
      its log line reads "Audiobook catalog rebuilt: 22 works (21 books, 1 podcasts), N parts, 1
      renamed". If the tag reads ran past 45 s the log also says "Audiobook tag reads still running
      after 45 s (N left)", and one more rebuild follows with its own "1 renamed" (the work passes
      through `untitled/all-systems-red` first). During the reads Task Manager → Details shows at
      most two `ffmpeg.exe` children, at Below normal. `data/book_tags.json` exists afterwards.
- [ ] `!book rescan`: the start message says "up to a minute the first time after an update". The
      reply has 22 works (21 books, 1 podcast), no "↪ Renamed" line (the start-up build already
      made the rename), no "Doubtful groups" line and no "Music split off" line, and no drive
      letter anywhere. A second `!book rescan` renames nothing either and takes about 20 s (the
      tags come from the cache).
- [ ] `!book library`: "The Murderbot Diaries · Martha Wells" with "#1 All Systems Red
      (GraphicAudio)"; no work called "Music"; Mistborn #1–7, each "(Terence Aselford)", which is
      now the edition only; The Stormlight Archive from "#0.5 Edgedancer"; "Words of Radiance",
      "The Once and Future King" and "The Children's Adventure" spelled that way; no line starting
      "#null".
- [ ] **Your bookmark followed the book:** `!book shelf` lists All Systems Red, not "Music", at the
      noted place, and `!book play all systems red` resumes there (less the usual rewind).
- [ ] **The Tyler album is music again:** `!album wolf` plays it with no "📚 Also in your books"
      line, and `!random` or `/vibe` can pick its instrumentals again. `!book library` never lists
      them.
- [ ] `git status` in the bot folder lists nothing under `data/`: `data/book_tags.json` (and later
      `data/book_lookup.json` and `data/book_overrides.json.bak`) are gitignored.

**The card's chapter words**

- [ ] The Once and Future King, `!book goto 30:00:00`: the card reads "**Book N · Chapter N** ·
      <that book's title>", never "Chapter 240 of 319".
- [ ] `!book chapter` there lists lines like "240 · Book 4 · Chapter 7 · The Candle in the Wind
      (N min)", and
      `!book chapter 240` jumps to that slot. The `/book chapter` autocomplete shows the same words.
- [ ] Other books: The Way of Kings shows "Chapter 21" or "Prologue"; All Systems Red "Section 1 of
      3"; Oathbringer's 13th part "Part 13 of 31 · Section 1 of 6"; the podcast "Episode 3 of 8";
      The Final Empire "Part 7 of 19" with no repeated track title.
- [ ] `!book stop` mid-chapter: the ended card says "Saved at … (Book 4 · Chapter 7) of …", and
      `!book shelf` uses the same words.

**`!book edit`**

- [ ] As anyone but the owner: "⛔ Only the bot owner can edit book details."
- [ ] `!book edit Hyperion`: one line per detail with its source, such as "Title: Hyperion · Plex",
      "Narrator: Various · folder name" and "Series: -".
- [ ] The Dan Simmons series, one command per book:

      ```
      !book edit Hyperion author-series Hyperion Cantos 1
      !book edit The Fall of Hyperion author-series Hyperion Cantos 2
      !book edit Endymion author-series Hyperion Cantos 3
      !book edit The Rise of Endymion author-series Hyperion Cantos 4
      ```

      Each reply lists the series so far; the fourth reads "✏️ Hyperion Cantos, for every Dan
      Simmons book: Hyperion #1, The Fall of Hyperion #2 (2 recordings), Endymion #3 (2
      recordings), The Rise of Endymion #4 (2 recordings) (your edit wins over every other
      source)." At once,
      with no rescan, `!book library` shows "Hyperion Cantos · Dan Simmons" with all seven
      recordings numbered 1–4. `data/book_overrides.json` holds only `authors` → `dan-simmons`,
      and `book_overrides.json.bak` appears from the second command on.
- [ ] `!book edit Hyperion` now says "Series: Hyperion Cantos #1 · your author-wide edit", with no
      "number from" part. `!book rescan` renames nothing and the series stays.
- [ ] `!book edit dan-simmons/hyperion narrator none`: no narrator on the card or in the library.
      `!book edit dan-simmons/hyperion clear narrator` brings "Various" back.
- [ ] `!book edit The Fall of Hyperion narrator Somebody`: refused with both recordings' ids, since
      a narrator belongs to one recording.
- [ ] `!book edit The Fall of Hyperion series Test 9`: the reply names both recordings. Then
      `!book edit The Fall of Hyperion clear series`: both are back to Hyperion Cantos #2.
- [ ] Break `data/book_overrides.json` (delete one brace), then `!book edit Hyperion title X`:
      "⚠️ book_overrides.json: the file is not valid JSON (line N column M), so nothing was
      changed.", with no path, and the file is exactly as you left it. `!book rescan` reports the
      error too. Fix the file.
- [ ] Exclude and include on a book you can spare for a minute: `!book edit <id> exclude` says
      "Rebuilding the catalog, about 20 s", then "✅ … is out of the catalog"; its tracks turn up in
      music searches, and its entry in `data/book_overrides.json` holds `"exclude": true` and the
      book's `folderKey`. `!book edit <id> include` brings it back under the same id, removes both
      keys, and a place saved in it resumes.
- [ ] If you can reach the test guild where slash commands register: `/book edit title:Hyperion`
      shows the details, and `/book edit title:<a book> field:series value:Area 51` sets a series
      named "Area 51" with no number. Clear it afterwards.

**The online lookup**

- [ ] Off, the default: `!book edit Hyperion lookup` says the online lookup is off, `!book rescan`
      has no 🌐 line, and no `data/book_lookup.json` appears.
- [ ] `/config` → Audiobooks → "Look up series and narrators online" shows a warning that it sends
      each book's title and author. Turn it on.
- [ ] `!book rescan`: the start message adds "Then it looks books up online, up to a minute more."
      The reply ends with "🌐 Online lookup: …" counts (1 skipped, the podcast) and a "🌐 Filled in
      online" line. With the answers saved on 2026-10-16 that was publisher Audible Studios on
      Hyperion and on The Fall of Hyperion (Bevine), and series "Once and Future King" with
      publisher Naxos AudioBooks on The Once and Future King; today's answers may differ. If the
      minute ran out, the reply says the lookups are still running, and `!book library` shows the
      fills a little later.
- [ ] **Nothing was replaced:** Edgedancer is still #0.5, "The Murderbot Diaries" keeps its "The",
      Mistborn has no narrator, the Hyperion Cantos numbers beat Audible's "Hyperion", and "Words
      of Radiance" keeps its capitals.
- [ ] The bot log shows no lookup warning, or one naming only a title and an author. The batch
      took about 20 s for 21 books, one request a second.
- [ ] A second `!book rescan` straight away: the counts say "21 already looked up, 1 skipped",
      and no new requests go out.
- [ ] `!book edit Hyperion lookup`: "found this recording" or "found the book", then either what
      it filled or "nothing was blank, and online details only fill blanks".
- [ ] `!book rescan`, and while it is still looking books up, `!book edit Hyperion lookup`: the
      first reply adds "after the batch of lookups running now", and the answer follows once that
      batch ends (within a minute), with no "try again".
- [ ] Turn the setting off, `!book rescan`: no 🌐 line, and the online fills (those publishers,
      the T. H. White series) are gone from `!book library` and `!book edit`. The cache file stays.

---

## Phase 11: Rules version 5, search, the sectioned library and the Calibre index (live)

Built and unit-tested offline on 2026-10-27 (the last full run 1,939 of 1,940; the one failure is
the contention-sensitive read-along stall test, which passes alone). Checked against a rebuilt
copy of this library and, for the Calibre index, against the live Calibre server read-only. None
of it has run in the live bot. The first start after the update rebuilds the catalog once and
moves about 19 ids. Run as the owner with prefix commands unless a step says otherwise, and keep
`npm run logs -- --raw` and the bot log open.

**Before updating**

- [ ] `!book shelf` as each listener with a place saved (14 places on 2026-10-27). Note each
      book's title and time, in particular Whalefall, The Eye of the World and The Way of Kings
      (in Prologue, about 38:43).
- [ ] Copy `data/book_bookmarks.json`, `data/book_overrides.json` and `data/book_text/links.json`
      somewhere outside the bot folder, so a bad move can be undone.

**The first rebuild**

- [ ] Start the bot. The start-up check rebuilds with "rules changed". The log line reads
      "Audiobook catalog rebuilt: 81 works (80 books, 1 podcasts), N parts, N renamed", with about
      19 renamed. If the tag reads pass 45 s (about 340 new files) the log says so and one more
      rebuild follows. At most two `ffmpeg.exe` children run at once, at Below normal.
- [ ] The bot log has no "Audiobook catalog: two works came out as ..." line. If one appears,
      note both ids: one of them now carries its folder's name.
- [ ] `!book rescan`: 81 works, no "↪ Renamed" line (the start-up build made them), no drive
      letter anywhere. The doubtful line names 3 books: Myths Reimagined (no author found), The
      Odyssey (tracks by Homer and Anthony Quayle) and Matt Bates' The Greek Myths (title reads
      like a credit).
- [ ] The rescan's "🗂 Long groups not taken as books" line shows 5 entries and "N more", with
      shorter groups written like "X (1.2 h, tracks of 10 min)", Bo Burnham's "what" first, and
      music-genre folders last.
- [ ] A second `!book rescan` renames nothing and takes about 20 s.
- [ ] `git status` in the bot folder lists nothing under `data/` (`book_calibre.json` included).

**Short works and the split**

- [ ] `!book library section:myth` (or the Mythology section) lists Lysistrata, Medea,
      Theogony, Galatea and Antigone, and The Birds, The Clouds and The Frogs by Aristophanes as
      three books. `!book play the clouds` starts at its first file.
- [ ] `!album lysistrata` (or any of those plays) shows no music hit and the "📚 Also in your
      books" line instead; `!random` never picks their tracks.
- [ ] The Story of Theseus LP is in the catalog, shown as by Anthony Quayle. Decide whether to
      keep it: `!book edit <its id> author Nathaniel Hawthorne` and a title edit, or `exclude`.
- [ ] Euripides stays one book (titled "Alcestis [438 B.C.]") and the Quayle Odyssey LP one book.

**Bookmarks after the id move**

- [ ] Every listener's `!book shelf` lists the same books at the noted times, under the new
      titles (Whalefall, not "Whalefall - A Novel"; The Eye of the World, not "... Book One of the
      Wheel of Time").
- [ ] `!book play whalefall` resumes at the noted place, less the usual rewind. Same for The Eye
      of the World.
- [ ] The Way of Kings: `!book play the way of kings` resumes in the Prologue at the noted time.
      `!book chapter` now lists the volume-1 intro first and Prelude second.
- [ ] `data/book_bookmarks.json` now keys those places by the new ids (the re-key happens on the
      first read of each).
- [ ] The Eye of the World read-along: with it playing, `!book text` names its Calibre book (#7) though the link in
      `links.json` is still under the old id.
- [ ] `!book edit Hyperion` still shows the Dan Simmons author-wide series from your overrides.

**Typo plays**

- [ ] `!book play Rouge Protocol`: "Nothing in the audiobook library matches "Rouge Protocol".
      Did you mean **Rogue Protocol**?" with one ▶ button, and nothing starts. Press the button:
      the book starts for you.
- [ ] `!book play artifical condition` and `!book start Artifical Conditioon`: Did you mean
      Artificial Condition, nothing starts.
- [ ] `!book play oddysey`: up to 3 suggestions, each with a button. `!book play auto`: plain
      "Nothing in the audiobook library matches", no suggestion.
- [ ] `!book pasue`: "Did you mean `!book pause`?". `!book read Artifical
      Condition`: 'Unknown book command "read". Did you mean `!book play Artificial Condition`?'
      with a button.
- [ ] `!book finish rouge protocol`: text only, with the id to copy, no button.
- [ ] On `/` in the test guild: `/book play title:rouge prot` autocomplete offers Rogue Protocol.
      Then `npm run logs -- --command=book` shows that invocation with `[typed "rouge prot"]`.

**Series and author plays**

- [ ] `!book play murderbot` resumes your newest Murderbot book in progress; with none in progress
      it starts the lowest unfinished number. `!book play murderbot 2` starts Artificial
      Condition, and `!book play murderbot #9` says the series has no #9 and lists the numbers it
      has, with buttons.
- [ ] `!book play mistborn` resumes The Final Empire (or your Mistborn book in progress).
      `!book play mistborn 3` starts The Hero of Ages.
- [ ] `!book play sanderson`: resumes your newest Sanderson book in progress.
- [ ] `!book play stephen fry`: "Which one?" with all 4 of his books and 4 buttons (one button
      used to be missing for an id over 100 characters).
- [ ] `!book play odyssey` asks between Fry's Odyssey and Homer's The Odyssey. `!book play the
      mythos` starts Mythos, not Heroes.
- [ ] With nothing typed but a title: `!book whale fall` offers Whalefall, `!book murderbot 2`
      Artificial Condition, `!book oath bringer` Oathbringer, `!book mistborn` your Mistborn book,
      each with a play button and nothing started. `!book exit strategy` offers the book and
      `!book edit strategy`.
- [ ] `!book play ???` and `!book finish ?` with one book in progress: "Nothing in the audiobook
      library matches"; nothing starts and the book stays unfinished.
- [ ] Finish one narration of The Fall of Hyperion and Hyperion: `!book play hyperion cantos`
      offers Endymion (#3), not the other Fall of Hyperion.
- [ ] `!book link auto` with your book playing: "📖 For **<Title>**, the book playing here:" and
      then the link reply. With nothing playing it names "your most recent book".

**The library landing, sections, pager and play menu**

- [ ] `!book library`: one line per section, about Mythology 42, Fantasy 14, Science Fiction 14,
      Myth Retellings 9, Mystery & Thriller 1, Podcasts 1 (last), no "More books". Below it an
      "Open a section" menu and "▶ Play a book in progress…" listing your unfinished books, newest
      first.
- [ ] Open Mythology from the menu: page 1 of 2, 25 books, "◀ 1/2 ▶" and "📚 All sections". ▶
      shows page 2; a series that runs over the page break repeats its heading with "(cont.)".
      "📚 All sections" goes back to the landing.
- [ ] Fantasy lists books outside a series first, then "*Mistborn* · Brandon Sanderson" and
      "*The Stormlight Archive* · Brandon Sanderson" (under S) in series order, with your marks.
- [ ] Pick a book from "▶ Play one of these…": it starts for you, a private reply says so, and the
      list redraws with the pick cleared. Pick the same book again: it answers again.
- [ ] Someone else picks from your prefix list: the book plays for them, and the list keeps
      showing your marks.
- [ ] `/book library` in the test guild: the reply is private. `/restart`, then click ▶: the page
      turns (the list lives in the same process).
- [ ] Stop and start the bot process, then click one of that list's buttons: "This list has
      expired. Run `/book library` again." privately.
- [ ] Leave a list alone for over an hour, click ▶: the same expired line (with `!book library`
      for a prefix list).

**Library filters**

- [ ] `!book library author:sanderson` (12), `author:wells` (7), `series:murderbot` (7),
      `unread`, `listening`, `finished`, `short`, `long`, `podcasts` (1): each list matches its
      name.
- [ ] Combined: `!book library fantasy unread`, `!book library short unread`, `!book library
      author:sanderson listening`, `!book library fantasy sanderson` and `!book library sanderson
      fantasy` (both 12).
- [ ] `!book library oddysey`: Did you mean, with buttons. `!book library zzqq`: the section names
      and the filter keywords, no buttons.
- [ ] `!book library series:"the long earth"` quoted reads the whole name; unquoted, "long" is
      taken as the length keyword (a known gap).

**`!book calibre` with Calibre open**

- [ ] With `audiobookCalibreSort` off: `!book calibre` says the Calibre index is off and how to
      turn it on, and `data/book_calibre.json` does not exist.
- [ ] `/config` → Audiobooks → "Sort and fill details from Calibre" on. Within a few seconds of
      the next rebuild (or `!book calibre refresh`, which replies at once) the file appears.
- [ ] `!book calibre`: "📚 Calibre matches · 80 audiobooks: 4 exact, 0 pinned, 0 likely, 0 ambiguous, 76 with no
      match" on 2026-10-27, the number of Calibre books and when they were read, "Calibre
      answered at the last check", then the list of books with no match, in up to 3 messages, each
      under 2,000 characters, with no path. Today's counts may differ if Calibre was edited.
- [ ] `!book calibre all` adds the 4 matched books: The Final Empire (#299), The Way of Kings
      (#1), The Eye of the World (#7, by link) and The Once and Future King (#350).
- [ ] The Calibre access log, or a second `!book calibre refresh` a minute later, shows an
      unchanged library costs 2 requests and no full read.
- [ ] As a non-owner, `!book calibre` is refused.
- [ ] The Martian (Calibre #351, author "Weir, Andy") is an exact match after
      `!book calibre refresh`, and `!book edit The Martian` shows "Calibre: #351".

**`!book calibre` with Calibre closed**

- [ ] Close the Calibre app. `!book calibre refresh`: the reply comes at once; a later
      `!book calibre` says Calibre did not answer at the last check, that the saved copy is used,
      and when the next automatic try is. The counts are unchanged.
- [ ] The bot log has one line for the outage, not one per 15-minute check.
- [ ] `!book library` and `!book edit The Way of Kings` still show its section and Calibre line
      from the saved copy.
- [ ] Open Calibre again. Within 15 to 30 minutes, or at once with `!book calibre refresh`, the
      report says Calibre answered.

**`!book edit genre` and `calibre`**

- [ ] `!book edit Hyperion genre Space Opera`: the reply names every recording of the title.
      `!book library` shows a new "Space Opera" section holding them; `!book edit Hyperion` shows
      "Section: Space Opera" and that your edit decided it. `!book edit Hyperion clear genre`
      puts them back in Science Fiction.
- [ ] `!book edit Hyperion author-genre Horror`: every Dan Simmons book without its own genre
      moves to Horror. `!book edit Hyperion clear author-genre` undoes it.
- [ ] `!book edit Hyperion genre none` is refused and names `clear genre`.
- [ ] `!book edit "The Fall of Hyperion" calibre 42`: refused with both recordings' ids. Then
      `!book edit <one id> calibre <a real Calibre id>`: the reply names the record;
      `!book edit <that id>` shows "Calibre: #N … · your pin"; `!book calibre` counts 1 pinned.
- [ ] `!book edit <that id> calibre none`: "Calibre: none, by your edit", and `!book calibre`
      counts it as set to none. `!book edit <that id> clear calibre` returns it to no match.
- [ ] Pin a book to an id the saved copy lacks (`calibre 999999`): the reply says the saved copy
      has no such book and that `!book calibre` will show whether the pin holds; the report lists
      it under pins to check.
- [ ] With `audiobookCalibreSort` off, `!book edit <book> calibre 1` still saves and says it
      applies once the index is on.
- [ ] `!book edit <book> clear all` keeps the genre and the Calibre pin.
- [ ] `data/book_overrides.json` holds `genre`, `calibreId`, `calibreUuid` and `calibreLibrary`
      under the work ids, and `genre` under `authors` for the author-wide one. Clean up the test
      edits afterwards.

## Phase 12: Sends through a connection drop (live)

Before 2026-10-29 every send made while the PC could not reach discord.com failed at once:
now-playing messages, book card updates, command replies and AP relay posts. They are now held
for up to about 2 minutes. To drop the connection, turn Wi-Fi off (or pull the cable) for about
30 seconds; the voice audio stops too, which is expected.

- [ ] Start a book. Type `!book rescan` and drop the network the moment it is sent, so the bot
      has the command and its reply goes out during the drop (a command typed during the drop
      only reaches the bot after it). Restore the network after about 30 s.
- [ ] The bot log shows `Discord is unreachable; holding sends and retrying` once, and after the
      network is back `Discord reachable again after N s; K sends went through late` with K of 1
      or more and no `gave up`.
- [ ] The `!book rescan` reply arrives once, late. Scroll up: no second copy.
- [ ] The book card catches up to the current chapter and position within about 15 s of the
      network coming back (a held send can wait up to 15 s for its next try), and there is no
      `Audiobook card update failed` line.
- [ ] Repeat with music: a track that starts during the drop gets its `**Playing :**` message
      once, late, and the log has no `Unhandled promise rejection`.
- [ ] Drop the network for over 2 minutes: the log has `Discord send gave up after N s` lines
      (or `may have gone through`) and the reachable line ends with `, J gave up`. The bot stays
      up.

## Phase 13: MOBI and AZW3 read-along, and who may use a book card (live)

Built and unit-tested offline on 2026-10-31 with a fake `ebook-convert` (a Node script that
writes a synthetic EPUB, or hangs, fails or prints Calibre's DRM error) and synthetic books.
The real `ebook-convert` ran only in measurements: 3.0 s for a 0.9 MB MOBI and 6.0 s for a
2.7 MB AZW3 at Below Normal. Watch the bot log (`data/logs/bot-<date>.log`; Plex Bot Status shows
its tail) for `Read-along:` lines while you go; `npm run logs -- --raw` reads only the command log.

**📖 on Hyperion and Whalefall** (Calibre #352, MOBI, and #353, AZW3; Calibre open, its
content server started)

- [ ] `!book calibre all` lists Hyperion "MOBI only, converted to EPUB the first time its text
      opens" and Whalefall the same with AZW3. Neither is under "Matched, but Calibre gives the
      read-along no text".
- [ ] Start Whalefall. The card shows 📖. `!book text` says an ebook was found and adds "🔄 Calibre
      has this book as AZW3; it is converted to EPUB the first time its text opens…". Nothing has
      been converted yet: no `converted the AZW3` line in the log.
- [ ] Press 📖. A private page arrives within about 10 s. The log has exactly one
      `Read-along: converted the AZW3 of Calibre #353 (cache <16 hex>) to EPUB in N ms, N bytes.`
      and then `Read-along: read the ebook for cache <16 hex>: N sections, N words in N ms.`
      Task Manager shows `ebook-convert.exe` at Below normal while it runs, and no
      `ebook-convert.exe` afterwards.
- [ ] `!book text` now says "text from Calibre #353 (AZW3, converted to EPUB)". Press 📖 again,
      `!restart`, start the book again and press 📖: no second `converted` line.
- [ ] `data/book_text/cache/` holds the `.txt` and `.json` pair and no `.convert` folder; `%TEMP%`
      has no new `calibre-*` folder from the conversion.
- [ ] In Calibre, Whalefall (#353) still has only its AZW3: no EPUB was added to the record.
- [ ] Repeat with Hyperion (#352, MOBI): 📖 shows, the first open converts once, the text is
      English.
- [ ] `/config` → Audiobooks → turn "Convert MOBI/AZW3 ebooks for read-along" off. Whalefall and
      Hyperion still open from the cache. `!book calibre all` says "converted earlier, so its text
      still opens; new conversions are off". Turn it back on.

**Who may use a book card** (`/config` → Audiobooks → "Who can use a book card's buttons").
Needs a second account (B) in the voice channel before the book starts and a third (C) that joins
after it starts.

- [ ] Default `started`: A starts a book with B already in the channel. B's ⏩, chapter, speed and
      Pause work. C joins, presses ⏩: a private "This is A's book. Only people who were in 🔊 …
      when this book started, and are still in it, can use its buttons. …". The book help embed
      says the same at the end of MOVING AROUND.
- [ ] B leaves the channel and presses ⏩: refused with the same text. B rejoins: ⏩ works again.
- [ ] A leaves the channel: the book parks. B (and C) press ⏯, ⏩ and speed: each is refused
      with "A has left 🔊 …, so the book waits for them to come back. Until then anyone in it may
      pause or stop." A rejoins: B's ⏯ now resumes it. Last, with A away again, B's Stop ends it.
- [ ] `voice`: C, who joined late, may seek; someone in another channel may not.
- [ ] `listener`: B and C are refused everything but, once A has left, pause and stop.
- [ ] `everyone`: someone in no voice channel at all may seek while A is in the channel.
- [ ] Each change applies to the next click, with no restart and no new card.
- [ ] In every mode B's 📖 page has no ↪ or 📩, and the owner (not in voice) may pause and stop.

## Phase 14: Chapter markers in single-file books (live)

Built and unit-tested offline on 2026-11-05 with synthetic books, and measured on the live catalog
and Calibre's EPUBs read in memory: 7 maps change (The Martian, The Eye of the World, Assassin's
Apprentice, Royal Assassin, Assassin's Quest, Fool's Quest, Fool's Fate) and every other book's
map stays the same. No catalog rebuild is needed. `/book goto 4:35:00` (or `!book goto`) reaches
the times below.

- [ ] The Martian (Calibre #351) at 4:35:00, inside chapter 14's audio log: 📖 shows chapter 14,
      and the footer says "chapter-level". `!book text` says "chapter-level for 96% of the audio".
- [ ] The Martian at 0:00:10 (opening credits) and at 10:35:00 ("Diary of an AssCan", bonus audio
      the ebook lacks): "No text for this part of the audio". 📌 there is refused with the
      no-text note.
- [ ] The Martian, near the end of a chapter: ▶ to the next chapter's first page and press 📌:
      "📌 That page is outside the chapter now playing…", nothing stored.
- [ ] Royal Assassin (#371) at 0:05:00: the page is in the Prologue ("Dreams and Awakenings"), and
      the footer says "chapter-level".
- [ ] The Eye of the World (#7) at 0:10:00: the page is in the Prologue, "estimated from pace". At
      0:20:00 it is in chapter 1, "An Empty Road", "chapter-level".
- [ ] Dragon Keeper (#356), whose markers follow the publisher's numbering: every page still says
      "estimated from pace", and `!book text` says "estimated from pace (no track is named after a
      chapter)".

## Phase 15: Read-along pictures from a scanned PDF (live)

Built and unit-tested offline on 2026-11-05 and 2026-11-06 with fake PDF tools and generated
books, then run outside the bot on Calibre #384 with the real tools and the real Calibre, once as
built and once after the review's fix pass. The second run: 264 pages in 371 s at Below Normal
while other apps kept the PC busy (the first took 223 s), 119 pictures (114 placed), and all 17
chapter openers on their chapter's first word. No step covers `pictures:redo` on an analysis two
narrations of one book share, or the longer time cap of a PDF over 500 pages; both are unit-tested
only. Calibre open, #384 holding its EPUB and PDF. Page numbers below are the PDF's own (the
printed page number is 12 less). Watch the bot log (`data/logs/bot-<date>.log`; Plex Bot Status
shows its tail) for `Read-along pictures:` lines; `npm run logs -- --raw` reads only the command
log, for the redaction step below.

- [ ] `/config` → Audiobooks shows "Read-along pictures from a Calibre PDF" off. Turn it on; no
      restart.
- [ ] Start Harry Potter and the Sorcerer's Stone with `!book text on`. `!book text` names Calibre
      #384 and adds "🖼 Reading Calibre #384's PDF for pictures: page N of 264 (a few minutes,
      once)." (without the page for its first few seconds). Task Manager → Details, with the Base
      priority and Command line columns added, shows the node child (`--book-pictures-child` in
      its command line) and `pdftoppm.exe` at Below normal, and any `ffmpeg.exe` whose command
      line has `-f ppm_pipe -i pipe:0` at Below normal too (each lasts under a second, so one may
      not show). The book's own `ffmpeg.exe` stays at Normal. The voice does not stutter while it
      runs.
- [ ] When it ends, about 4 to 6 minutes later, the bot log has exactly one `Read-along pictures:
      read the PDF for pictures 9aa360b44c75c103: 264 pages, 119 pictures (6 spreads) in N ms.`,
      with nothing between `ms` and the full stop (a `; pages skipped:` tail means pages or
      pictures were lost), and no title or path in any line. `!book text` now says "🖼 114
      pictures from Calibre #384's PDF show on your page as the narration reaches them."
- [ ] `data/book_text/pictures/9aa360b44c75c103/` holds `index.json`, `pages.json`, one
      `align-<16 hex>.json` and 119 JPGs; there is no `.work` or `.old` folder and no PDF anywhere
      under `data/`. In Calibre, #384 still has exactly its EPUB and PDF.
- [ ] At chapter 1's first page the DM page shows two pictures: the frontispiece (page 12) in the
      page's own card and the chapter opener (13) under it. The next turn (about a minute in)
      shows page 14's picture alone in their place, and the turn after it (about 2 minutes 20
      seconds in) leaves the message with no attachment.
- [ ] The pictures' alt text (Discord's ALT label on an image, or a screen reader) gives the
      printed page: the chapter opener's reads "Picture from the printed book, page 1", and the
      frontispiece's has no page number.
- [ ] Pages 62 and 63 (the hut on the rock) show as one wide picture with chapter 5's opener; its
      alt text reads "Picture from the printed book, pages 50 and 51".
- [ ] ◀ onto a picture page and ▶ off it: the picture comes and goes. 📍 Now follows again.
- [ ] Pause on a picture page: "⏸ paused" with the picture still there.
- [ ] 📖 on the card, as the listener and as a second account in the voice channel: the same
      picture, privately. The second account leaves the channel and presses ▶: the join line, and
      no picture left on screen.
- [ ] `!book text now` on a picture page: the old message says "This page moved ↓" with no picture.
- [ ] Turn the setting off on a picture page: the picture leaves the DM page within a second (an
      open 📖 page keeps its picture until its next click). On again: it returns, and the bot log
      has no new `read the PDF` line.
- [ ] `!book link "Harry Potter and the Sorcerer's Stone"` has a line "🖼 Pictures: 114 from
      Calibre #384's PDF (27.9 MB, 264 pages, <date>), lined up with this text (97% of its pages
      placed)."
- [ ] `!book link "Harry Potter and the Sorcerer's Stone" pictures:off`, then `pictures:on`, then
      `pictures:redo`: the first hides the pictures from the open page at once, the second brings
      them back with no new `read the PDF` line in the bot log, and the last clears them from the
      open page and starts a new analysis, with a reply that starts "🖼 Reading Calibre #384's
      PDF for pictures again".
- [ ] While that analysis runs (`!book text` shows "page N of 264"), turn the setting off: within
      seconds Task Manager has no `pdftoppm.exe` and no Below normal `ffmpeg.exe`, and
      `data/book_text/pictures/` has no `.work` folder. Turn it back on: `!book text` shows the
      PDF being read again from its first pages.
- [ ] `!restart` during that analysis: no `pdftoppm.exe` left in Task Manager, no `.work` folder
      after the restart, and the analysis starts again on the next open.
- [ ] Once the analysis that started again has logged `read the PDF for pictures` in the bot log,
      take the book to the start of a chapter (the card's Next chapter), let it play about 20
      seconds and pause it. Close Calibre, `!restart` and play the book: the first DM page shows
      the chapter's opener, from the cache, with the page or a moment after it.
- [ ] `npm run logs -- --raw`: picture pages are `[book text not logged]`; no `.jpg` name.
- [ ] Stop the book on a picture page: the stub has no picture.
- [ ] With Calibre still closed, play Whalefall (Calibre #353, no PDF; Phase 13 converted and
      cached its text) and let a page open: `!book text` has no 🖼 line, and `!book link
      Whalefall` says "🖼 Pictures: not checked (Calibre isn't answering)." Open Calibre again.
- [ ] Back on Harry Potter, replace #384's PDF in Calibre with a copy of the same file (Add books
      → Add files to selected book records), so its date changes. Within about 10 minutes of
      reading along, or at once after `!restart`, a new analysis starts, and 4 to 6 minutes later
      the bot log has `read the PDF for pictures <another 16 hex>`; until then the old pictures
      keep showing. After the next `!restart` and a page, `data/book_text/pictures/` holds only
      the new key's folder.
- [ ] Replace #384's EPUB the same way. Within about 10 minutes the open page says "The text was
      updated", then within seconds the bot log has `Read-along pictures: lined up <16 hex> with
      text <another 16 hex> in N ms.` and no new `read the PDF` line, and the pictures are back.
      The book's 📌 marks belong to the old copy of the text and stop applying.
- [ ] Look at, and decide on, what the offline runs showed: the chapter 1, 4, 10, 15 and 16
      openers come out as whole printed pages, text included; the troll guide's spread (158, 159)
      comes out as two pictures; and at the end of chapter 17, page 259's painting shows on the
      chapter's last page from about 36:19 into the 37:31 track, while the frog on 260, the back
      endpapers (262, 263) and the back cover (264) never show while following (▶ past the
      chapter's last page still reaches them). A build without the end-matter fix (b28486b)
      shows all four at 33:49–34:23 instead, beside the back matter's own text pages.
- [ ] With `audiobookCalibreSort` on, a test record with only a PDF for an audiobook that has no
      other Calibre record (or pinned to it with `!book edit <book> calibre <id>`): `!book link
      <book>` lists it "(PDF only: no text, so no pictures either)", and `!book calibre` adds "add
      an EPUB, MOBI or AZW3 to the record and its PDF's pictures can show too".

## Phase 16: `!ap next` from a kept copy of the seed, with pages and hints (live)

Built on 2026-11-10 and unit-tested offline, then run outside the bot against the live 35-slot
room (seed 22585070207533418417, generated here on 2026-11-09 with Archipelago 0.6.8): the real
logic worker on the real install, the room's real tracker and hints, and the real command's
replies, with Discord faked. The worker copied the seed's 35 yamls and multidata, was ready 28 s
after it started with 35 of 35 slots verified, and answered the 24 claimed slots in 184 ms. The
build before this change verified 27 of 35 the evening the seed was made, and could not rebuild it
at all once the `Players` folder changed the next morning. With no copy to roll, the worker picked
the seed's 35 yamls out of the 40 in `Players` by player name, was ready in 24 s and verified 35 of
35 (run outside the bot; its bot log line is the same `35/35 slots verified`). Nothing here has run
in the bot or in Discord yet, and none of the 31 hinted locations in those 24 slots was in logic
then, so a starred name has only been seen in the unit tests. Leave the five `ZackMafia*.yaml` in
`C:\ProgramData\Archipelago\Players`; one step depends on them. Watch the bot log
(`data/logs/bot-<date>.log`; Plex Bot Status shows its tail) for `[AP:Configured room]` lines.

**Loading when the room connects**

- [ ] Stop the bot and start it again (`!restart` keeps the room's connection and the running
      worker, so it shows none of this). Type nothing. Within about a minute of `[AP:Configured
      room] connected to`, the bot log has, in this order: `kept a copy of seed
      22585070207533418417's 35 yaml(s) and multidata in ...` (this start only), `[AP:Configured
      room] starting the logic worker for seed 22585070207533418417`, and about 30 s later
      `[AP:Configured room] logic worker ready in N s: 35/35 slots verified against the
      multidata`, with no `answers sphere 1 only` line after it.
- [ ] `data/archipelago/seeds/22585070207533418417/` in the bot's folder holds `players/` with 35
      yamls and no `ZackMafia*.yaml`, `AP_22585070207533418417.zip` (2.2 MB, the size of the one
      in `C:\ProgramData\Archipelago\output`), and `seed.json`, which names seed
      16496140521916006544 and the 35 files. There is no `22585070207533418417.partial` folder
      beside it.
- [ ] Task Manager → Details, with the Command line column added: the `python.exe` running
      `ap-logic-worker.py` has `--players-dir` pointing at that `players` folder.
- [ ] Stop and start the bot again, and type `/ap next` within 10 seconds of the `starting the
      logic worker` line: the reply says the seed's logic is loading, then answers when the
      `ready` line lands. There is no second `starting the logic worker` line, and no `kept a
      copy` line this time.

**Answers and hints**

- [ ] Once the ready line is in, `/ap next`: the answer replaces "🧭 Working out what is open
      across your 24 slot(s)…" within a few seconds, with no "Loading this seed's logic" step.
      Its footer starts "In logic with the items each slot has received" and has no "Sphere 1
      only where the seed's own logic is unavailable".
- [ ] In that reply, a slot whose world holds hinted locations not yet in logic ends its line
      ` · ⭐ N hinted locked`. The footer has "⭐ marks a location somebody has hinted." only when
      a ⭐ shows above it. On 2026-11-10 none of the ten blocks that fit had one, since the 31 were
      in slots the reply cut or named at the end, and the build tested then had the note anyway.
- [ ] `/ap next slot: ZackLL1Warhammer` shows its line (`sphere 1: N in logic` after the name), 15
      names, the italic closing line (`Also in logic: sphere 2 (N) · N still locked`, then
      ` · ⭐ N hinted still locked` while it has one), `Page 1 of N`, the footer, and ◀ ▶ under
      it with ◀ greyed out. On 2026-11-10 it was 228 in sphere 1 and 21 in sphere 2, 17 pages,
      one hinted location locked.
- [ ] When a hinted location in one of your worlds is in logic (none was on 2026-11-10; a `!hint`
      for an item sitting in one of your worlds makes one), `/ap next slot: <that slot>` lists it
      first, as `⭐ <name>`, and no page lists it a second time. Every location `!ap hints <that
      slot>` names in that slot's world is either starred or counted in `⭐ N hinted still
      locked`. `!ap hints` stars only priority hints, so it shows fewer stars.
- [ ] The player waiting on one of those hints marks it Avoid in their Archipelago client's hint
      list: the next `/ap next` neither stars it nor counts it.

**Pages**

- [ ] Press ▶ on the Warhammer reply: the same message turns to page 2, with no new message and
      nobody pinged, and ◀ comes alive. Walk on to where sphere 2 starts: an italic `Sphere 2`
      line comes before its first name, and a page that starts inside sphere 2 opens with that
      line too. Every page keeps the slot's line and the closing line. On the last page ▶ is
      greyed out, and ◀ walks back.
- [ ] `!ap next ZackLL1Warhammer` gets the same pages and buttons as the slash form.
- [ ] A second account presses ▶ on that reply: a private "Only the person who asked can turn
      these pages.", and the page stays where it was. The asker's ▶ still turns it.
- [ ] Leave a paged reply untouched for over 30 minutes, then press ▶: a private "This list has
      expired. Ask for it again to see what is in logic now." A reply turned within the last 30
      minutes still turns, since each turn starts the 30 minutes again.
- [ ] Turn a page, `!restart`, and turn it again: it turns, since the lists live in the process.
      Stop and start the bot, and the same reply's ▶ answers that the list has expired.

**A `Players` folder that has moved on**

- [ ] With the five `ZackMafia*.yaml` still in `Players` (40 yamls in all), stop and start the
      bot: no `kept a copy` line, `35/35 slots verified` again, and no `no longer match` line.
      The build before this change failed exactly here, at 2026-11-10 23:20 UTC: `the Players
      folder no longer matches seed 22585070207533418417 (5 slot(s) differ, first slot 36)`.
- [ ] The fallback when the copy itself is wrong: stop the bot, move one yaml out of the copy's
      `players/` folder to the desktop, and start the bot. The log has one `logic worker ready in
      N s, answering sphere 1 only until the cause is fixed (it tries again after 10 minutes):
      could not rebuild seed 22585070207533418417: RuntimeError('the yamls no longer match ...`
      line and no line per slot. `/ap next` answers every slot `sphere 1 only: N open · N further
      in`, its footer says sphere 1 only is "where the seed's own logic is unavailable (the seed
      could not be rebuilt; the bot log says why)", and it asks for no script.
- [ ] Put the yaml back without stopping the bot. A `/ap next` within ten minutes of the ready
      line still answers sphere 1 only, with no new `starting the logic worker` line. The first
      one after ten minutes logs `starting the logic worker` again, says the seed's logic is
      loading, and answers from the logic, with `35/35 slots verified` in the log.

**When the worker cannot run at all**

- [ ] In `/config` → Archipelago, blank the install (the worker stops), set the Python to
      `C:\nothing\python.exe`, then put the install back. `/ap next`: the reply says the seed's
      logic "could not be loaded; the bot log says why" and gives one command,
      `python scripts\extract-spheres.py "C:\ProgramData\Archipelago\output\AP_22585070207533418417.zip"`.
- [ ] Paste that command as it is into PowerShell in the bot's folder: it writes
      `data\archipelago\spheres\22585070207533418417.json`, and the next `/ap next` answers every
      slot sphere 1 only. Clear the Python setting: the next `/ap next` says the seed's logic is
      loading, and about 30 s later answers from the logic again. Delete that `.json` afterwards.

**Leaving out what goes to finished slots (`!ap nexthide`)**

Built on 2026-11-17. Unit-tested offline; the real `ap-logic-worker.py` was run against a
stand-in install and a small hand-made multidata, and a real room watch on the test server carried
a release through a simulated restart. None of it has met a real seed, the bot or Discord yet.

**A goaled slot shows nothing here.** This seed carries `collect_mode: auto`, so a goal checks
every location holding that slot's items at once: ZackLL1Crab goaled on 2026-11-18 and left nothing
to leave out. The steps after the first two need a slot released without a goal, which only the
host can do in this room, with `/release <slot>` in the room page's command box while the bot is
running. **A release cannot be undone**: it hands out every item still in that slot's world. Use a
slot nobody will play again, or a throwaway seed generated here. This seed has no item-link
groups, so the group rule is covered by the tests alone.

- [ ] `/ap nexthide` with nothing given: "🧭 Your `!ap next` lists every check, whoever its item is
      for. `!ap nexthide on` leaves out checks whose items go to slots that have goaled or
      released." `!ap nexthide 1` gives the same reply and changes nothing.
- [ ] `/ap nexthide enabled: True`: "✅ Your `!ap next` now leaves out ...", and `/ap nexthide`
      now says yours leaves them out. `data\archipelago_next.json` in the bot's folder holds your
      Discord user id with `"hideFinished": true`, and nobody else's.
- [ ] Release a slot that has not goaled, as above. The channel gets its "has released all
      remaining items from their world" line, unless goal lines are filtered out there.
- [ ] `/ap next slot: <one of your slots holding the released slot's items>` with it off, then
      on. With it on, the footer has "N left out because their items go to slots that have goaled
      or released.", and the slot's counts (in logic, each later sphere, still locked) add up to N
      fewer than with it off. A slot holding none of its items says nothing about leaving out.
- [ ] Every location the on-answer drops holds an item for the released slot: spot-check two in
      `AP_<seed>_Spoiler.txt` inside the output zip.
- [ ] Stop and start the bot. `data\archipelago_releases.json` in the bot's folder has
      `"0::<seed>": [<the released slot's number>]`, and the next `/ap next` with it on leaves out
      the same N.
- [ ] A second account with claimed slots runs `/ap next` while yours is on: its footer has no
      "left out", and its counts match what it showed before.
- [ ] A hint in one of your worlds for an item the released slot was waiting on: with it off, the
      location is starred or counted in `⭐ N hinted still locked`; with it on, it is neither.
- [ ] In the "When the worker cannot run at all" setup above, with it on: the footer says
      "Nothing was left out for slots that have finished: that needs this seed loaded from the
      Archipelago install."
- [ ] `!ap nexthide off`: "✅ Your `!ap next` lists every check again, whoever its item is for.",
      and the next `/ap next` matches the off-answer from before.

## Phase 17: Plex Media world (live)

**Phase 17A, the first-seed rehearsal, comes first.** It is the interactive checklist in
`docs/artifact/plex-media-rehearsal.html`, published from that file as a private artifact, where
each check records PASS, FAIL or N/A with a note. Its 27 checks take one evening with one friend,
in risk order:
- installing the world, then a stop and start of the bot to confirm the live room's `!ap next`
  still verifies every slot (`!restart` keeps the old worker, which never loaded the world);
- a list from the Options Creator, and a friend's list that shares one movie with it;
- a throwaway seed generated and hosted on this PC from `C:\Users\zackm\Desktop\PlexRehearsal`;
- linking, with a track the friend played after generation but before linking counted once;
- the owner's Plex session, an episode through history, music in voice, an audiobook and a banked
  unlock;
- the friend's own Plex session, the shared movie credited to each slot apart, and the friend alone
  in voice;
- archipelago.gg (optional, since its room is public) and cleanup.

The friend checks are new: the steps below cover only the owner's own Plex session. The rest of
this phase is the full regression list.

**First run, 2026-11-13 (owner and one friend, hosted on archipelago.gg): 21 pass, 1 fail, 5 not
run.** Marked FAIL: A2, with no note. Not run: C2 (hosted on archipelago.gg instead), F1, F2, F3 and
H1. The bot log, the command log and Archipelago's own logs agree with every pass they can see but
E5's, which they show never ran; the page's revision 2 carries each of those as a "from log"
verdict.
- **A2 is open.** Its expected lines all came: the file installed at 12:21 local, the reopened
  Launcher loaded every world but fridaynightfunkin (which failed the same way on 11-11) with no
  Plex Media error, and `/apmedia apworld` answered "This PC already has world 0.2.0 installed."
  three times. Its condition did not hold: the file was dragged onto a Launcher open since 11-11
  while the TWW3 client was still connected, and both closed at 12:23. What failed was not written
  down.
- **Found and fixed (live since 474bca3, 2026-11-14):**
  `/apmedia link` without `watch:` meant watch 0, so the
  friend's claim on watch #1 met "Claim the slot first". It now takes the room of the claim
  (`commands/apmedia.js/link.js`), and asks instead when another read room has a slot of the same
  name. A command it suggests to the owner keeps the user it was for, and the owner too hears that
  the monitor is off. "More than one room is being watched" named no ids, and the
  friend guessed 2 for #1; it now lists every watch with the slot it watches as
  (`commands/archipelago.js`). `/apmedia account plex:` refused a Plex name typed without its spaces;
  names now match on their letters and digits (`commands/apmedia.js/account.js`). The friend's
  `/apmedia yaml` reply said "about 27 h" and their file "about 26 h": the reply rounded the list's
  26.4996 h to a tenth and then again to a whole hour. Both lines now come from one `sizeText`
  with the unrounded hours (`helpers/apMediaYaml.js`).
- **Tripped the steps, fixed in the page:** the Options Creator's unfilled `ZackPlex.yaml` went into
  Players, and two generates stopped on the world's own "this YAML has no titles yet" before the
  bot's file replaced it. The server was started with `AP_seed.zip` typed as written; C2 now finds
  the zip itself.
- **Decided after the run, built, live since 474bca3 (2026-11-14):**
  under `timesanity_strict`, E4's book checkpoint
  came after 16 skip-forward presses from about 21:29 to 29:54 and 10 s heard across 30:00. The
  owner wants all of it heard: a strict checkpoint now needs everything from the title's start to it
  played where the bot saw it (`strictLocations` in `helpers/apMediaCredit.js`, kept per binding as
  `heard`, written with the next credit or within a minute). Gaps under 30 s are forgiven, and Plex
  session seams up to about 50 s, and a checkpoint already earned counts as everything before it
  heard. A Plex session's step bound (2.5 times the wall time plus 20 s, `helpers/apMediaWatch.js`)
  can still hide a skip inside one 15 s poll.
- **Not exercised yet:** banking (E5, marked PASS, but the log has no `/apmedia check` and no 🔓
  line, and the file had `locked_watches: ignore`), the friend's own checkpoints by movie and in
  voice (F1, F2, F3), and cleanup (H1). The friend's sessions were matched by `User.id`
  (21:12:37Z), and their album counted through Plex history for their slot alone.
- **Before a second run, undo what is left of the first.** Its watch #1 was unwatched on
  2026-11-14, which dropped the friend's claim, and #1 now names the room watched on 2026-11-17:
  leave that watch alone. `/apmedia unlink slot:ZackPlex` (the rehearsal's link, on seed
  68102935821108366332) asks first, naming the check it holds banked: "`ZackPlex` holds progress
  an unlink would drop: 1 check banked. An unlink can keep that progress 30 days, for a new link
  of this slot on the same seed, or drop it." No `/apmedia retry` sentence comes for a stale slot.
  **Unlink and drop** answers "Unlinked `ZackPlex`. Its 1 unsent check went with it." and keeps
  no record (`data\apmedia_archive.json` in the bot's folder holds none for it). The friend
  unlinks FriendPlex if `/apmedia status` still lists it, with **Unlink and drop** if it asks.
  Then delete `PlexRehearsal\output` and every file in `PlexRehearsal\Players` but `Finder.yaml`.

Built on 2026-11-11 and 2026-11-12 and tested offline only. `npm run test:apworld` generated real
seeds with the frozen Archipelago 0.6.8 (solo lists, every kind with every timer, two Plex lists
sharing titles beside ChecksFinder, season mode, 600 unlock copies, an item link): each passed a
copy of archipelago.gg's upload check, MultiServer resolved a title by name, and the `!ap next`
worker rebuilt the seeds it was given and verified every slot. In its scenario G a real
MultiServer hosted one more seed on a loopback port, and the bot's real game, game client and room
monitor played it: a Plex history row sent its title's checks, a locked title's checks waited in
the bank until its unlock arrived through the multiworld, the room recorded the goal, and the relay
never posted the game client's own join or leave. The other bot-side tests ran against a stand-in
room server modelled on MultiServer 0.6.8. Plex and Discord were fakes throughout. The 2026-11-13
rehearsal above was the first contact with real ones: a seed hosted on archipelago.gg, live Plex
sessions of two accounts (both matched by `User.id`), Plex history, voice and an audiobook, all
through Discord. The steps below have not been run against those yet. Watch the bot log
(`data/logs/bot-<date>.log`; Plex Bot Status shows its tail) for `Plex Media` lines, and
`npm run logs -- --raw` for `apmedia-*` events.

World 0.2.0 (2026-11-12) added the list settings that let a player start a YAML in the Archipelago
Options Creator and attach it to `/apmedia yaml`. Its tests copy the Creator's rules from the
0.6.8 build (`OptionsCreator.py` and `data/optionscreator.kv`), make the files it would export with
Archipelago's own code, fill them in through the bot's real reader, and generate them with the
frozen Archipelago. The 2026-11-13 rehearsal opened the Creator's window with world 0.2.0
installed and attached its file to the bot in Discord (the rehearsal page's B2 and B3).

You need `ownerId` set, a second Discord account (Friend) with a Plex account of its own on this
server (a shared or a managed user), and a third (Other) with none. The Options Creator steps need
Archipelago 0.6.8's Options Creator on this PC and the `yaml` package in the bot's `node_modules`.
The steps build three test seeds on this PC from folders of their own, so the real `Players`
folder stays as it is, and host them one at a time on port 38281 with `ArchipelagoServer.exe`
from `C:\ProgramData\Archipelago`, whose window takes server commands (`/send`, `/option`). They
run on a watch of their own, added with `!ap watch` (its id is N below), so the room `/config`
names keeps relaying your real game.

**Turning it on, and the apworld**

- [ ] Before enabling: `/apmedia status` answers "🎬 Plex Media is turned off. The bot owner can
      turn it on with `!config`, under AP Media (`apMediaEnabled`).", `!help` has no `!apmedia ?`
      line, and `!diag` shows `− ApMedia: apMediaEnabled is off (/config → AP Media)`.
- [ ] `/config` → AP Media lists nine settings. Turn on "Plex Media world (/apmedia)": no restart,
      the bot log has `Plex Media started.`, `!diag` shows `✓ ApMedia: 0 slots, 0 connected, no
      linked accounts` (with a note after it, such as
      `; no plex_media.apworld is installed in Archipelago: /apmedia apworld`, while this PC's
      `plex_media.apworld` is missing or is not the bot's build; the steps below install it),
      `!help`'s 🧩 ARCHIPELAGO section ends with the `!apmedia ?` line ("Plex
      Media: your to-watch list as an Archipelago game."), and `!apmedia ?` shows the sub-help.
- [ ] Optional, because turning `archipelagoEnabled` off stops every watch, the live room's relay
      included, and the chat, joins and parts of that pause are never caught up: turn it off, and
      `!diag` shows `⚠ ApMedia: needs the Archipelago monitor (archipelagoEnabled is off): …`. Turn
      it back on: `!diag` is ✓ again.
- [ ] Other runs `/apmedia apworld`: "⛔ Only the bot owner can hand out the apworld.", in public,
      as every `apworld` reply is. You run it: `plex_media.apworld` attached, "the Plex Media world
      0.4.1 (N KB), for Archipelago 0.6.8 or later.", the install steps, and "This PC has no
      plex_media.apworld installed yet (Archipelago's custom_worlds folder)." Where an earlier
      version is installed (the 2026-11-13 rehearsal installed 0.2.0), the last line names it
      instead, as in "⚠️ This PC has world 0.4.0 installed, and this file is 0.4.1: install it to
      bring the PC up to date."
- [ ] Install it (Archipelago Launcher → **Install APWorld**, then restart the Launcher).
      `/apmedia apworld` again: "This PC already has world 0.4.1 installed.", and `!diag`'s
      `ApMedia:` line has no note after `no linked accounts`.
- [ ] An older version: close every Archipelago program, then from the bot's folder run
      `node -e "require('./helpers/apworldBuild.js').writeApworld('C:/ProgramData/Archipelago/custom_worlds/plex_media.apworld', { worldVersion: '0.3.0' })"`.
      `/apmedia apworld`: "⚠️ This PC has world 0.3.0 installed, and this file is 0.4.1: install
      it to bring the PC up to date." `!diag` stays ✓ for ApMedia, its line ending
      `; the installed plex_media.apworld is world 0.3.0, the bot's is 0.4.1: /apmedia apworld`,
      and no health DM comes of it. `/apmedia yaml name:VersionCheck`, and generate a folder
      holding only `VersionCheck.yaml`. Generation stops, and its error holds
      `Settings reports required version of world "Plex Media" is at least 0.4.1`. Install the
      attached apworld over it: the next `/apmedia apworld` says 0.4.1 again, `!diag`'s note is
      gone, and the same folder generates.

**Accounts and consent**

- [ ] Other runs `/apmedia account`: "⛔ Only the bot owner can see and link Plex accounts." You:
      a private list headed "Plex accounts on this server", your own marked `id 1, the server
      owner`. `!apmedia account` in a channel answers "📬 Sent you the Plex account list by DM.",
      and the list is in your DMs, not the channel.
- [ ] `/apmedia account user:@Friend plex:<the first three letters of their Plex name>`: "No Plex
      account is called `<abc>`. Did you mean `<name>` (id N)? Give its full name or its id.", and
      nothing is linked. `!apmedia account @Friend <abc>` in a channel answers "📬 Sent you the Plex
      accounts that match by DM.", and the question is in your DMs, not the channel.
- [ ] If their Plex name has a space in it, type it without the spaces and in capitals:
      `/apmedia account user:@Friend plex:<NAMEWITHOUTSPACES>` links the same account as the next
      step does. (Found 2026-11-13: a name typed without its spaces used to be refused.)
- [ ] `/apmedia account user:@Friend plex:<their Plex name>`: "<@Friend>: Linked to Plex account
      `<name>` (account N), waiting for their consent: nothing is read until they accept." and
      "📨 They have a DM with Accept and Decline buttons." Friend's DM says what would be read, that
      nothing is read before they accept and Decline drops the link, and that
      `/apmedia account plex:none` takes an accept back, and has Accept and Decline buttons. Leave
      them unpressed.
- [ ] Friend turns off direct messages from server members (the server's Privacy Settings). Link
      them again the same way: "Their DMs are closed to the bot, so this channel asks them to open
      them (naming them without a ping): link them again once they have." The channel message
      starts "<@Friend>: the bot owner linked you to a Plex account for Plex Media, and your DMs are
      closed to the bot.", has no button and no account name, and Friend gets no mention
      notification. Friend turns their DMs back on, and you link them a third time: a new DM.
- [ ] Friend presses the first Accept, in their DMs: the message becomes "The owner has linked
      your Plex account again since this request: answer the newer one." and loses its buttons.
- [ ] Friend presses the newest Accept: the message gains "✅ Accepted: the Plex history of
      `<name>` (account N) counts for your Plex Media slots." and loses its buttons.
      `/apmedia account user:@Friend` now ends "accepted".
- [ ] `/apmedia account user:@Other plex:<Friend's Plex name>`: "Plex account `<name>` (id N) is
      already linked to <@Friend>. Unlink it there first, or link it as shared if they use that
      account together. To link it anyway, add `shared:True`." `plex:1` gets the same answer, naming
      you "(as the server owner)". With `shared:True`, Other is linked, waiting, and their
      DM says the account is also linked to <@Friend>. `/apmedia account user:@Other plex:none`.

**Lists from the Options Creator**

- [ ] In the bot's folder, `node -p "require('yaml/package.json').version"` prints `2.9.1`.
      Without the package, every attached file gets "❌ The bot cannot read YAML files yet: the
      owner has to install its yaml package (2.9.1).", and lists built from the command's options
      still work.
- [ ] `/apmedia yaml` with no option at all: "Give the list a slot name: `!apmedia yaml name=You
      movies=10`, or attach a YAML from the Archipelago Options Creator. Options: …"
- [ ] Archipelago Launcher → **Options Creator**. Plex Media is in its game list. Pick it: the
      label above Export Options reads "Game: Plex Media", and the form has six groups, in this
      order: Game Options, Your list (the bot picks the titles), Unlocks and goal, Timesanity,
      Items and traps, and Item & Location Options.
- [ ] Open the four Plex Media groups. Every option in them has a control, and none reads "This
      option isn't supported by the option creator." Your list holds List: Preset, List: Movies,
      List: Shows, List: Albums, List: Audiobooks, List: Titles, List: Playlist, List: Collection,
      List: Genre, List: Years, List: Unwatched Only, List: Episodes per Show and List: Name, in
      that order, and Entries and List Info are in no group. Each list setting's tooltip starts
      "The bot reads this when it fills in your titles (/apmedia yaml):", and List: Preset's gives
      each of the six presets a line of its own.
- [ ] The four counts each show -1 beside a slider at its left end, and a button reading Preset.
      Drag List: Movies' slider right: the number follows it and the button reads Custom. Drag it
      back to the left end: 0 and Custom. Choose Preset from the button: -1 and Preset again.
- [ ] Item & Location Options → Local Items → Edit: searching finds `Unlock 1`, `Wild Ticket` and
      `Everything`, and never a title.
- [ ] Player Name `CreatorFan`, nothing else touched: **Export Options**, saved as
      `CreatorFan.yaml`, gives "File saved successfully." The file has no `requires` and no
      `entries`, and line endings aside it equals
      `apworld/tests/fixtures/options_creator_default.yaml` apart from its `name:` line.
- [ ] Put `CreatorFan.yaml` alone in a folder of its own and generate it
      (`ArchipelagoGenerate.exe --player_files_path <folder>`). Generation stops, and its error
      holds "Plex Media list of CreatorFan: this YAML has no titles yet. Attach it to /apmedia yaml
      in Discord, and the bot picks them from the Plex library."
- [ ] `/apmedia yaml file:CreatorFan.yaml`: a private reply, "📝 `CreatorFan`: your list, attached
      as `CreatorFan.yaml`.", 15 movies, "📄 Settings from `CreatorFan.yaml`.", and no line about a
      random option. In the returned file, `requires` names `Plex Media: 0.4.1`, the 14 list
      settings follow the 29 game options (`list_preset: movies`, each count `preset`), then come
      `progression_balancing: "normal"`, `accessibility: "items"` and the empty item and location
      options, then `list_info` and 15 entries. Generated alone in a folder of its own, it gives no
      Plex Media error. The reply's "N entries (…), N locations, about N h" is word for word the
      file's second line. (Found 2026-11-13: a 26.4996 h list read 27 h in the reply and 26 h in
      the file.)
- [ ] In a channel, `!apmedia yaml` with `CreatorFan.yaml` attached to the message: a public reply
      with a list built the same way.
- [ ] A custom file. In the Creator: Player Name `CreatorMix`, List: Preset `mixed`, List: Movies
      4, two movie titles from the library in List: Titles split by `;`, List: Unwatched Only off,
      List: Name `Movie night`, Random? on for Goal Percent, Timesanity: Movies set to Off from its
      button, and Progression Balancing at 30. Export `CreatorMix.yaml` and attach it to
      `/apmedia yaml`. The reply counts 4 movies, both named ones among them, 4 albums and 1 book
      beside one show's episodes, and has "⚠️ Left random in your file for Archipelago to roll: Goal
      Percent (`goal_percent`), default 80. The numbers above use the default." The returned file has
      `goal_percent: "random"`, `timesanity_movies: 0`, `list_preset: mixed`, `list_movies: 4`,
      `list_shows: preset`, `list_unwatched: false`, `list_label: "Movie night"`, and after the list
      settings `progression_balancing: 30`. Its first line starts
      `# Movie night: Plex Media list built`, and its third reads "# goal_percent stays random until
      Archipelago rolls it: the line above plans it at 80".
- [ ] `/apmedia yaml file:CreatorMix.yaml name:CreatorTwo movies:2 goal-percent:50`: "📄 Settings
      from `CreatorMix.yaml`; the options you typed replace the file's.", attached as
      `CreatorTwo.yaml`, whose only movies are the two named ones, with no line about a random
      option and `goal_percent: 50` in the file.
- [ ] Attach the returned `CreatorMix.yaml`, the bot's file, to `/apmedia yaml`: "♻️ The file's N
      titles were replaced by a fresh pick from Plex.", N being its entry count, and every line from
      `Plex Media:` down to `list_info` equals the attached file's.
- [ ] Refusals, each file attached to `/apmedia yaml`. A Creator file with Random? on for List:
      Movies: "❌ List: Movies (`list_movies`) is random: set a number, the bot needs it to pick
      titles." One with Random? on for List: Movies and List: Shows names both in one reply. One
      with List: Preset `none`, every count at Preset and nothing named: "❌ Your list settings pick
      nothing: choose a preset, set a count, or name titles, a playlist or a collection." A
      ChecksFinder YAML from the Creator, with its `ChecksFinder:` settings: "❌ The file's game is
      `ChecksFinder`, and the bot fills in Plex Media lists only."
- [ ] A Creator file with Random? on for Timesanity: Episodes, and List: Titles naming a show with
      all its seasons (`show: <name> S1-<last>`) of 1,100 or more hour-long episodes, the size that
      passes 60,000 locations (most libraries have no such show; test/apMediaYaml.test.js covers it
      offline): "❌ Timesanity: Episodes (`timesanity_episodes`) is random in
      your file, and a roll of 1 would make N locations (at most 60000): set a number, or use
      random-range-K-240." The same file with `time-episodes:10` typed is accepted. Named without
      its seasons, the show stops at List: Episodes per Show (24) and the file is accepted as it is.
- [ ] A Creator file with List: Playlist set to `Random`, on a server with no playlist called
      exactly Random: "❌ No playlist called `Random`." and the server's playlists, even when one
      is called Random Hits.
- [ ] A Creator file naming the start of a title in List: Titles, such as `Alie` for Alien: the
      list has the film, and the reply says "Nearest matches taken: "Alie" as Alien (1979)."
- [ ] Launcher → **Generate Template Options**, then attach `Plex Media.yaml` from
      `Players\Templates`, the folder it opens: "❌ The name cannot contain {, } or %. That is the
      name in the file: give the slot another with the name option." With `name:TemplateFan`
      typed: 15 movies, as from an untouched Creator form, with no line about a random option, and
      the returned file has `goal_percent: 80` and `list_preset: movies` as plain values.
- [ ] Owner: attach a list the bot built for a friend (their returned file) with nothing typed:
      "❌ This list was built for @Friend. To pick it again for them, add `for:@them`. To make it
      a list of your own, give it a new name with `name:Name`." With `for:@Friend` it builds for
      them. The friend attaching it themselves gets a fresh pick. Another player who changes the
      file's `name:` line to their own name and attaches it gets their own list.
- [ ] Owner: attach your own returned list with `for:@Friend`: "❌ This is your own list. To build
      a new list for @Friend from it, give it a new name with `name:Name`."
- [ ] A friend whose Plex account link waits for their consent: `/apmedia yaml name:Friend`
      replies "❌ Leaving out what you have already watched needs your Plex account, and its link
      waits for you to accept it in the bot's DM (or ask the owner to link it again). Or build the
      list with `unwatched:false`." `/apmedia yaml name:Friend titles:<a show>` builds, with "⚠️
      Your Plex account link waits for you to accept it in the bot's DM: until you do, the bot
      knows nothing you watched." and "⚠️ <show> starts at its first episode: the bot knows nothing
      you have watched."
- [ ] `!apmedia yaml name=Shot movies=2` with a screenshot attached: a list of 2 movies, the
      screenshot left alone. `!apmedia yaml` with a short note pasted as `message.txt` and a
      Creator file attached after it: the reply says "Settings from" the Creator file.
- [ ] Paste a Creator file's text into a `!apmedia yaml` message instead of attaching it: "❌ The
      bot reads a YAML only as a file: drag the file into Discord with `!apmedia yaml` as its
      message, or use `/apmedia yaml file:`."
- [ ] `/apmedia yaml name:Seen titles:show: <a show you have watched to the end>`: "❌ Nothing on
      the list: nothing in the library fits these settings." and "⚠️ <show>: every episode has been
      watched, so it was left out. To keep it, name its seasons (show: <show> S1-<last>) or turn
      unwatched off."
- [ ] Triggers, each in a Creator file under `Plex Media:` and attached to `/apmedia yaml`. One that
      sets `timesanity_episodes: 1` beside a List: Titles of a show of 1,100 or more hour-long
      episodes (`show: <name> S1-<last>`): "❌ A trigger in your file sets Timesanity: Episodes
      (`timesanity_episodes`), and at 1 the list makes N locations (at most 60000): have the
      trigger set it to K or more." One that sets `list_preset: tv`: "❌ Trigger 1 in your file sets
      List: Preset (`list_preset`), which the bot does not follow: set it in the file itself." One
      with `option_category: plex media`: "❌ Trigger 1 in your file has the option_category `plex
      media`, which Archipelago cannot find in the file: use Plex Media."
- [ ] A list over 64 KB the bot wrote (a show of 400 episodes named with its seasons), with
      `  item_links: []` added as its last line: attached again, it gets a fresh pick and keeps
      `item_links`.
- [ ] With a YAML the bot wrote before this update at hand (from an earlier pass of this phase),
      attach it: "❌ This list comes from an older version of the bot, which did not save what to
      pick: give a preset, a count, or titles, a playlist or a collection with the command." With
      `preset:movies` added: 15 movies, under the old file's own label when it had one. Another
      player who changes that file's `name:` line to their own name and attaches it with
      `preset:movies` gets a list of their own, under their own name's label.

**Lists, and the three seeds**

- [ ] `/apmedia yaml name:ZackPlex preset:mixed time-books:5 time-albums:5`: a private reply with
      `ZackPlex.yaml` attached, a line of counts (entries by kind, locations, hours), "Starts with N
      open; goal: finish K of M", "Items: 2 Fast Forwards, 1 Remote Control, N snacks.", "Next:
      put the file in Archipelago's Players folder before you generate. …", and "Every title on
      the list is visible to the whole room and on the public tracker." Ask for it again before
      the first answer comes: "⏳ Your last list is still being built: wait for it, then ask
      again."
- [ ] Friend: `/apmedia yaml name:FriendPlex preset:movies`. Check two of its titles against
      Friend's Plex history: neither has been watched on Friend's account. The reply's next step
      reads "Next: press Send to the owner, or send them this file yourself. Once the seed is up,
      `/apmedia link FriendPlex` links the slot and claims it for you.", with a Send to the owner
      button under it.
- [ ] Other: `/apmedia yaml name:OtherPlex`: "Leaving out what you have already watched needs your
      Plex account: ask the owner: `/apmedia account @you <plex name>`. Or build the list with
      `unwatched:false`." Then `/apmedia yaml name:Zoë unwatched:False`: attached as `Zoë.yaml`.
      Download it and note the name Discord kept: a rewritten `ë` would let two players' files meet
      in one folder. With `unwatched:False` again, `name:Zack M.` gives `Zack_M-cd58afdb.yaml`, and
      `name:Bad{1}` answers "The name cannot contain {, } or %."
- [ ] `!apmedia yaml name=Picks movies=2 titles="<a movie title>; <a misspelt album title>"`, in a
      channel: the reply is public, the movie is in the YAML, and the album is listed under "❓ Not
      found" with a "did you mean". Friend's `/apmedia yaml name:X for:@Other`: "⛔ Only the bot
      owner can build a list for someone else."
- [ ] In `ZackPlex.yaml`, put `[Free](https://example.com) ` in front of the `"t"` value of its
      last movie, one `FriendPlex.yaml` does not list, as a hand-edited YAML could. The list's
      first titles start open, and a title on both lists is named from Friend's file.
- [ ] Put `ZackPlex.yaml`, `FriendPlex.yaml` and a ChecksFinder YAML named `Finder` in a folder of
      their own and generate it twice (`ArchipelagoGenerate.exe --player_files_path <folder>`):
      seeds A and B, two seeds with the same slot names. Generate seed C from a folder of two
      ChecksFinder YAMLs named `Finder` and `ZackPlex`. No generation logs a Plex Media error.
      Host A: `ArchipelagoServer.exe --port 38281 <A's AP_*.zip>`.

**Linking, and the welcome**

- [ ] In a test channel, `!ap watch localhost:38281 Finder`. The reply names the watch's id (N),
      and the watch connects, with joins and parts shown (on by default for a new watch).
- [ ] Friend, with no `!ap claim` run first: `/apmedia link slot:FriendPlex watch:N` takes the
      free claim and links: "🔗 Linked `FriendPlex` on watch #N.", with no warning, then "📌 You
      hold its `!ap claim` now: the relay mentions you when a progression item reaches it, and
      hint pings stay off. `!ap pings N FriendPlex <all|progression|off>` and
      `!ap hintpings N FriendPlex <off|dm|channel>` change that.", ending "It also gives you the
      Archipelago role." while `archipelagoRolesEnabled` is on. `!ap claims N` names Friend on
      FriendPlex.
- [ ] You: `/apmedia link slot:zackplex watch:N`, in lower case: "🔗 Linked `ZackPlex` on watch
      #N.", in the room's spelling, and the same 📌 line for `ZackPlex`: your own link takes a
      free claim too.
- [ ] Within seconds the test channel has one welcome per slot: "🎬 `ZackPlex` is in the game with N
      of M titles open: <up to 8 titles, each with its runtime>. Goal: finish K.", then "Plex
      account: the server owner (account 1).", then "`/apmedia list` shows the list. To hear when
      someone needs a title of yours: `!ap hintpings N ZackPlex dm`.", with no `!ap claim` command,
      since each slot's player holds its claim, then "In its pool: 2 Wild Tickets, 2 Fast Forwards,
      1 Remote Control, N snacks and no traps. The Snack Bar trades 10 snacks for a Fast Forward or
      a Remote Control, 3 times (`/apmedia snackbar`)." FriendPlex's says "Plex account: linked."
      and names no account, and its pool line has 1 Fast Forward and no Remote Control: 15 movies
      leave room for 3 useful items. No join or leave line naming `PlexMediaBot` posts.
- [ ] `!diag`: `✓ ApMedia: 2 slots, 2 connected, Plex history read Nm ago` once the first read is
      in. Your `/apmedia status` shows both slots, FriendPlex's block naming Friend; Friend's shows
      only FriendPlex. Other's: "No Plex Media slot is linked." and "Once a seed with your list
      is up, `/apmedia link <slot>` links your slot and claims it for you."
- [ ] With the configured room and watch N both watched, Friend runs `!ap claims` with no id: "More
      than one room is being watched, so I need the ID: #0 … (as `<its slot>`), #N … (as
      `Finder`). It goes right after `claims`: `!ap claims <id> …`." (Found 2026-11-13: the reply
      named no ids, and a friend guessed one that did not exist.)
- [ ] After `/apmedia unlink slot:FriendPlex`, which answers "Unlinked `FriendPlex`." at once while
      nothing has counted for it yet, Friend links again with no watch:
      `/apmedia link slot:FriendPlex`. It links on watch #N, the room of their claim, which the
      unlink left in place, so no 📌 line comes this time, and a second FriendPlex welcome posts, as
      for any new link. You run `/apmedia link slot:Nobody`: "More than one room is being watched,
      so say which: `/apmedia link slot:Nobody watch:<id>`. Watched: #0 …, #N …". (Found 2026-11-13:
      a link without watch: always meant watch 0.)
- [ ] With both rooms connected, Friend runs `/apmedia link slot:Nobody`: "No watched room has a
      Plex Media slot called `Nobody`. Watched: #0 …, #N …". `!ap watch localhost:38299 Finder`, a
      port nothing listens on, saves a watch with no connection yet (its id is U). Friend's
      `/apmedia link slot:Nobody` again: "No room the bot has read has a Plex Media slot called
      `Nobody`, and #U … (as `Finder`) is not read yet: claim it there with `!ap claim U Nobody`,
      then link it again." Neither reply claims or links anything. `!ap unwatch U`.
- [ ] `!restart`: no join or leave line naming `PlexMediaBot`, before or after, and no refusal in
      the bot log. Connect Archipelago's Text Client to `FriendPlex` and close it again: both its
      join and its leave lines post.
- [ ] The movie edited to carry a link: `/apmedia list show:locked` shows
      `[Free](https://example.com) <title>` as typed, brackets and all, so its words do not stand
      in for a link (Discord still makes the address itself one). In the ArchipelagoServer window,
      give its full name: `/hint ZackPlex [Free](https://example.com) <title> (<year>)`.
      `!ap hints N` lists the hint with the movie's name shown the same way.

**Watching in Plex**

- [ ] Set "Announcements" to "Every check". As the owner, play an open movie from ZackPlex's list
      (`/apmedia list` shows them) in a Plex app. Within about 15 s the bot log has `Plex Media:
      Plex sessions of account 1 are matched by User.id.` or `by User.title.`; note which.
- [ ] At 15:00 into the movie, within about 20 s plus the batch window: "⏱️ `ZackPlex` **<Title
      (Year)>**: 1 check sent", and seed A's window logs the location as found. `/apmedia status`:
      "Last Plex session: **<Title (Year)>**, reached N%: Plex counts a watch at 90%."
- [ ] Pause 5 to 10 s after passing 30:00 and wait: the 30:00 line still posts, within about 20 s
      plus the batch window. While paused, drag the playhead 5 minutes on, wait 30 s, then resume:
      nothing for the minutes dragged over.
- [ ] Seek 30 minutes forward: nothing for the minutes skipped; the checkpoints after the new
      place count again as they play.
- [ ] Play on past 90%, or to the end: within 2 minutes (`apMediaHistorySeconds`) "✅ `ZackPlex`
      watched **<Title (Year)>**, N checks sent", N covering the watch and every checkpoint not
      sent yet, and `npm run logs -- --raw` has an `apmedia-credit` event with `source` `history`.
- [ ] An episode of the show on the list, the same way: a checkpoint every 10 minutes, and the
      episode's watch at its end.
- [ ] On a slot whose YAML has `timesanity_strict: true` (decided 2026-11-13): play an open movie
      from 0:00 to 10:00, seek to 14:50 and play past 15:00. No check is sent, and a 🚧 line says
      nothing was heard from 10:00 to 14:50, so its checkpoints from 15m on wait, then gives the
      rewind, an `!apmedia check` command and a Fast Forward if the slot holds one. Playing on in
      the same sitting posts no second line. Seek back to 10:00 and play to 14:50: within about
      20 s "⏱️ … 1 check sent" for 15:00. Then finish the movie with a skip in the middle: a second
      🚧 line names that gap, the watch is sent, and no checkpoint after the skip. A pause costs
      nothing. A bot restart while the film plays leaves the restart's length unseen: up to about
      50 s it is forgiven, as a seam between two Plex sessions, and a longer one has to be played
      again. A Plexamp album listened through earns its checkpoints despite the seam at each track.
- [ ] Strict, filling a gap in steps: play another open movie from 0:00 to 10:00, seek to 14:50
      and play past 15:00 (one 🚧 line for 10:00 to 14:50). Seek back to 10:00, play to 12:00,
      stop, then play from 12:00 to 13:30: no second 🚧 line posts, and `/apmedia progress` names
      the gap as 13:30 to 14:50. Play on past 14:50 (the check for 15:00 is sent, as in the step
      above) to 20:00, then seek to 25:00 and play past 30:00: a new 🚧 line for 20:00 to 25:00
      posts in the same sitting.
- [ ] Strict, with a gap left open in one title: `!ap next ZackPlex` marks each checkpoint the gap
      holds back with `🚧 gap <from>–<to>, heard to <furthest>`, and the footer explains the mark.
      `/apmedia status` shows the held-back line, and `/apmedia progress` with no title lists every
      title a gap holds back, this one included, then up to five titles to watch next.
- [ ] Strict, Skip Intro with the switch off (the default): `/apmedia switch` lists
      "`ZackPlex`'s switches:" with "`intro`: off." In a Plex app, play an open episode of a show
      whose intros Plex has marked (its Skip Intro button shows) from 0:00, and press Skip Intro no
      sooner than 45 s in, so the bot has heard some of it first (an episode with a cold open before
      its intro makes this easy). Play on past 10:00: no check is sent for 10:00, and a 🚧 line
      names the stretch the skip jumped and ends "Plex's Skip Intro made that gap:
      `!apmedia switch intro on` counts a skipped intro as heard." (it waits when the slot posted
      an episodes line in the last 30 minutes; wait for it, since a line that goes out after the
      next step turns the switch on has no such sentence). `/apmedia progress` on the episode ends
      its gap line with the same sentence.
- [ ] Strict, Skip Intro with the switch on: `/apmedia switch name:intro on:True` answers "Skip
      Intro now counts as heard for `ZackPlex`.", the same again "`intro` is already on for
      `ZackPlex`.", and `/apmedia status` has "Switches on: Skip Intro as heard." Another open
      episode of that show, the same way: no 🚧 line, "⏱️ … 1 check sent" for 10:00 as it plays,
      and `npm run logs -- --raw` has an `apmedia-intro` event for the episode. In a third episode,
      seek from the intro to 6:00 instead: the gap stays, and a 🚧 line posts once playback passes
      10:00, but no sooner than 30 minutes after the slot's last episodes line, the first episode's.
- [ ] Strict, Plex's automatic skip, with the switch still on and the Plex app set to skip intros
      automatically: an episode whose intro follows a cold open counts as above, the bot having
      seen the cold open play. One whose intro starts at 0:00 is usually skipped before the bot's
      first look: its gap from 0:00 stays, switch on or off, and a 🚧 line posts once playback
      passes 10:00 (again no sooner than 30 minutes after the last episodes line).
      `!apmedia switch intro off` answers "Skip Intro no longer counts as heard for
      `ZackPlex`: an intro jumped over leaves a gap again."

**Locked titles, unlocks and Wild Tickets**

- [ ] Watch a title from `/apmedia list show:locked` (or `/apmedia check` it): "🔒 `ZackPlex`
      watched **<Title>**, N checks waiting for its unlock". `/apmedia status` counts them as
      banked, and seed A's window logs nothing for them.
- [ ] In seed A's window, `/send ZackPlex <its unlock>`, named as `/apmedia list show:locked` says
      opens it (a movie's unlock is its title and year, such as `The Matrix (1999)`). Within
      seconds: "🔓 `ZackPlex` **<Title>** unlocked, N checks sent", and status counts none banked.
- [ ] `/send ZackPlex Wild Ticket`, then `/apmedia redeem title:<a locked title>`: "🎟️ Spent a
      Wild Ticket on **<Title>**. 0 tickets left.", and the title moves to ready. The same title
      again: "**<Title>** is open already." Another locked title, with every ticket spent:
      "`ZackPlex` has no Wild Ticket to spend (N received, N used)."
- [ ] Friend's `/apmedia redeem title:<any title> slot:ZackPlex` and `/apmedia check
      title:<any title> slot:ZackPlex`: "No linked Plex Media slot is called `ZackPlex`." Your
      `/apmedia check` on `slot:FriendPlex` works.
- [ ] On a slot whose YAML has `locked_watches: ignore` (`more:locked_watches=ignore` in
      `/apmedia yaml`), play a movie from `/apmedia list show:locked` in a Plex app for a minute:
      one line posts, "🔒 `<slot>`: **<Title (Year)>** is locked, and this slot counts nothing
      played while a title is locked." and what opens it, and `npm run logs -- --raw` has an
      `apmedia-locked-play` event. Stop and play it again: no second line. Stop and start the bot
      (a `!restart` keeps the game's memory), then play it once more within 3 hours: still none.
      In the same way, a strict title whose 🚧 line has posted posts no second one when it is
      played on after a stop and start.

**Six 🚧 and 🔒 lines an hour**

- [ ] Last of the line checks, because it fills the slot's hour: on the strict slot, play a minute
      of one open movie after another, seeking each to 14:50 and playing past 15:00. Once the slot
      has posted six 🚧 or 🔒 lines within the hour, counting those of the steps above since the
      bot last started (the count lives in memory, so the stop and start above emptied it and a
      `!restart` keeps it), the next movie's line does not post while the hour is full, and the
      bot log has `Plex Media: held back a line for <slot> (6 an hour):` followed by that line.

**Listening through the bot.** Do not `!seek` in a track that should count: a seek splits the
listen, and each part has to reach 85% alone for the track itself.

- [ ] In a voice channel, `!album <an open album from ZackPlex's list>`. After the first track
      ends: "⏱️ `ZackPlex` **<Artist - Album>**: N checks sent", the track and any 5-minute album
      checkpoint inside it. `!skip` the second a little after the album passes its next 5-minute
      mark (`/apmedia status` and the track lengths tell where): "⏱️ … 1 check sent" for that
      checkpoint, and nothing for the track. Play every track through, the skipped one again
      included: when the last one counts, "✅ `ZackPlex` listened to **<Artist - Album>**, N checks
      sent".
- [ ] Have Friend start a track while you are out of the channel and join halfway: that track
      earns you nothing, and the next one, heard from start to end, counts.
- [ ] `/config` → AP Media → "Count music heard in voice" off: the next track earns nothing. Turn
      it back on.
- [ ] `/book play <the audiobook on ZackPlex's list>` and listen past 5:00 (the list's 5-minute
      timer): "⏱️ `ZackPlex` **<Title by Author>**: 1 check sent" within about 15 s.
- [ ] `/book pause` a second or two after passing 10:00: the 10:00 line still posts, within about
      10 s of the pause. `/book resume`.
- [ ] Without pausing again, `!restart` within 5 s of passing 15:00 (`/book goto 14:50` gets there
      sooner). The bot log has `Audiobook session … ended (shutdown)`, and the 15:00 line posts
      after the restart, once `ZackPlex` has reconnected. Its `apmedia-credit` event
      (`npm run logs -- --raw`) has `banked` 1 when the shutdown closed the last stretch of
      listening, and `sent` 1 when a 10-second poll caught it first: then `/book play` and try
      again at 20:00.
- [ ] `/book play`, with no title, resumes the book. `/book goto` past the next checkpoint: nothing
      for the stretch jumped. Then `/book goto` to a minute before the end and let it play out (or
      `/book finish`): within about a minute, "✅ `ZackPlex` finished **<Title by Author>**, N
      checks sent".

**Plex history arriving late**

- [ ] In Plexamp on a phone, download an open album from ZackPlex's list, switch to airplane mode
      and play two of its tracks through. Some hours later (Plexamp has been seen syncing up to 54
      h late, and each history read covers 7 days), go back online: within a few minutes of the
      sync, `npm run logs -- --raw` has an `apmedia-credit` event with `source` `history` for each
      track, and the channel has their ⏱️ lines.

**By hand, and naming titles**

- [ ] `/apmedia check title:<an open movie not watched yet> at:45m`: "✅ **<Title (Year)>**: 3 checks
      sent." (15m, 30m and 45m). The same again: "Nothing new: **<Title (Year)>**'s checks up to
      there were counted already."
- [ ] `!apmedia check <part of a longer title, found in no other list title>`: "Did you mean
      **<Title (Year)>**? Type its title in full, or give its code: `<code>`.", and `/apmedia
      status` shows nothing new. Pick a part such as `Wars` for Star Wars (1977): `Matrix` names The
      Matrix (1999) in full, less its year and article. `!apmedia check <the same title in lower
      case, without its year>` counts it.
- [ ] `!apmedia check <another open movie> at 20`: its 15m checkpoint only, a bare number being
      minutes. If the list holds a title with "at" and a number in it (Murder at 1600), checking
      that title counts the film itself.
- [ ] `/apmedia check title:<about 300 characters of words from list titles>`: "Nothing on
      `ZackPlex`'s list matches …" at once, with no "Did you mean", and voice playing at the time
      does not stutter.

**Pages and hints**

- [ ] `!apmedia list locked` in a channel (public, unlike `/apmedia list`) with more than 22 locked
      titles: "Page 1 of N" and ◀ ▶. Friend presses ▶: a private "Only the person who asked can
      turn these pages." You press ▶: the same message turns to page 2, and no new message posts.
- [ ] Leave it untouched for over 30 minutes and press ▶: "This list has expired. Ask for it again
      to see it as it is now." `/apmedia list show:locked` gives the same pages privately, and its
      buttons turn for you.
- [ ] In seed A's window `/option hint_cost 0`, then from the Text Client connected as `ZackPlex`,
      `!hint_location Watch <an open movie's title and year>`: `/apmedia list` opens with a
      "💡 Hinted (1)" block, "• <Title (Year)> · open · **<item>** for `<the slot it is for>`",
      and the movie's own row still marks it "💡 hinted for <the slot it is for>".

**Across a restart**

- [ ] Set "Log batch (seconds)" (`archipelagoBatchSeconds`) to 60, earn a line with
      `/apmedia check`, and `!restart` within the minute: the line posts once, after the restart.
      Set it back.
- [ ] Turn "Plex Media world (/apmedia)" off: `/apmedia` answers that it is off, `!diag` says
      disabled, and seed A's window shows both game clients leave. On again: `Plex Media
      started.`, both reconnect, and no welcome posts again.

**Refusals, a new seed and a lost watch**

- [ ] Close seed A's server window and host seed C on the same port. Once the watch and the game
      clients have reconnected, each slot posts "🟡 `ZackPlex`: the room is on another seed now, so
      this list from the old seed no longer counts. If the new seed has a Plex Media slot by this
      name, `/apmedia retry` takes that seed on (the old seed's progress does not carry over); if
      not, `/apmedia unlink` it. Should the room go back to the old seed, `/apmedia retry` picks
      that seed up again.", C's window shows no Connect from either, and `!diag` shows no refused
      slot and counts both as stale: `✓ ApMedia: 2 slots, 0 connected, 2 stale, …`.
- [ ] `/apmedia retry` for each slot (Friend may run their own): "🔄 Reconnecting `ZackPlex`. If
      the room is still on another seed with this slot, it takes that seed on: the old seed's
      progress does not carry over. #<channel> gets a line once it is back in the room.", then
      "🔴 `ZackPlex`: the room refused its Plex Media client (`InvalidGame`). That slot plays
      another game in this room, not Plex Media: `/apmedia unlink` it and link the room's Plex
      Media slot." and "🔴 `FriendPlex`: … (`InvalidSlot`). The room has no slot …". `!diag`:
      `✗ ApMedia: 2 slots refused (ZackPlex: InvalidGame, FriendPlex: InvalidSlot)`. Within 15
      minutes the owner gets one DM, Health change detected, with apMedia to `error` and each
      refusal as new ("`ZackPlex` refused by its room (`InvalidGame`)"); no second DM follows.
- [ ] Close C and host A again. The refused slots stay down until `/apmedia retry`, run for each
      slot: "🔄 Reconnecting `ZackPlex`. #<channel> gets a line once it is back in the room.", then
      both connect with no new welcome, since nothing of seed A was cleared, and each posts
      "🟢 `ZackPlex` is connected again." (with "; N checks earned meanwhile were sent" when some
      waited). `!diag` is ✓ again, and the command log has two `apmedia-reconnected` lines with
      `from` `refused`.
- [ ] A second watch of the same room: `!ap watch localhost:38281 Finder` again in the test channel
      answers "🧩 Watch #N already relays this room here (as `Finder`), so a second one would post
      every line twice." and adds no watch. In another channel the same command adds one (its id
      is M), which connects. Then `/apmedia link slot:ZackPlex watch:M user:@Other`. Within
      seconds that channel has "🔴 `ZackPlex`: the room refused its Plex Media client
      (`duplicate`). This seed's `ZackPlex` is linked on watch #N already, and only that link
      counts: `/apmedia unlink` this one." Your ZackPlex on watch N stays connected.
      `/apmedia unlink`, picking `ZackPlex (watch #M)` from the slot list, then `!ap unwatch M`.
- [ ] In seed A's window `/option password secret`, then `!restart`: the watch keeps its
      connection and the game clients reconnect, to "🔴 `ZackPlex`: … (`InvalidPassword`). The
      room's password changed: set it with `!ap password N <password>`, then `/apmedia retry`."
      `/option password none`, then `/apmedia retry` for each slot: "🔄 Reconnecting `ZackPlex`.
      #<channel> gets a line once it is back in the room.", then both connect and each posts
      "🟢 `ZackPlex` is connected again."
- [ ] `/option compatibility 0`, then `!restart`: "🔴 `ZackPlex`: … (`IncompatibleVersion`). The
      room was hosted with an exact-version compatibility setting, and the bot's client reports
      0.6.1: host it with the default compatibility, then `/apmedia retry`." `/option compatibility
      2`, then `!restart` again, with no `/apmedia retry`: both connect, each posts "🟢 `ZackPlex`
      is connected again.", and the bot log has `Plex Media: ZackPlex connected after its
      refusal.` and the same line for `FriendPlex`.
- [ ] Close A and host seed B on the same port: "🟡 `ZackPlex`: the room is on another seed now, …"
      for both slots, and nothing counts for them. `/apmedia retry` for each slot (Friend may run
      their own): "🔄 Reconnecting `ZackPlex`. If the room is still on another seed with this slot,
      it takes that seed on: the old seed's progress does not carry over. #<channel> gets a line
      once it is back in the room.", then each slot posts "🟢 `ZackPlex` is connected again, on the
      room's new seed: the old seed's progress does not carry over." with its new welcome after it,
      and the command log has two `apmedia-reconnected` lines with `from` `stale`.
- [ ] `!ap unwatch N`: each slot posts "⚠️ `ZackPlex`: watch #N is gone, so its Plex Media client
      stopped and nothing more counts for it. Watch #N will not come back, so once the room is
      watched again: `/apmedia unlink` the slot and `/apmedia link` it on its new watch.", and
      `!diag` shows `✗ ApMedia: 2 slots lost their watch (ZackPlex, FriendPlex)`. `/apmedia retry`:
      "Watch #N is gone: watch the room again, then `/apmedia unlink` and `/apmedia link` the slot
      on its new watch."
- [ ] `!ap watch` the same room again: its id is above M, the second watch's (never N or M), and
      neither slot reconnects or posts anything. `!ap unwatch` that watch, then stop and start the
      bot (a `!restart` keeps the count in memory and reads no file), and `!ap watch` the room once
      more: its id is above the one just removed.
- [ ] Friend's `/apmedia unlink slot:FriendPlex`: "Unlinked `FriendPlex`." at once while it holds
      nothing on seed B. A slot that holds progress there (checks waiting, items spent) asks
      first, with no `/apmedia retry` sentence, the slot being orphaned: **Unlink and drop**
      answers "Unlinked `FriendPlex`.", plus "Its N unsent checks went with it." when any were
      waiting. Unlink ZackPlex too, the same way.
- [ ] Friend's `!apmedia account none`: "Your Plex account link is gone: its history is no longer
      read for you.", and `/apmedia account user:@Friend` (yours) says they have none. Again: "No
      Plex account is linked for you."

**The archipelago.gg upload (owner, manual)**

- [ ] Upload seed A's `AP_*.zip` at archipelago.gg and open a room. The upload is accepted, with no
      data package or checksum error, and the room page lists ZackPlex and FriendPlex playing Plex
      Media. Its tracker names ZackPlex's locations by title.
- [ ] Open `https://archipelago.gg/api/slot_data_tracker/<tracker>`, where `<tracker>` is the id
      at the end of the room page's tracker link. Each Plex Media slot's entry holds its titles and
      options, with no `account` or `discord` key, and neither your Discord user id nor Friend's
      appears anywhere on the page.
- [ ] `!ap watch <the room's URL> Finder`, then `/apmedia link slot:ZackPlex watch:<its id>`: the
      slot connects and posts its welcome. The relay names Plex Media items and locations by title,
      such as `The Matrix (1999)` and `Watch The Matrix (1999)`, never `Unlock 12` or `Check 40`.
- [ ] From a text client connected as `ZackPlex`, `!hint <the unlock of a locked title, as
      /apmedia list show:locked names it>`: the room answers with where that unlock is, or, while
      ZackPlex has too few hint points, "You can't afford the hint. You have N points and need at
      least M." Either reply shows the room knew the title by name; "Didn't find something that
      closely matches" would mean it did not. `!ap unwatch` the room when done.

---

## Phase 18: Plex Media items and traps (live)

World 0.3.0 (2026-11-13) gives each list snacks and a Snack Bar, Fast Forwards, Remote Controls
and seven traps. It is tested offline only. `test/apMediaGame.test.js` plays every item and trap
through the real game, game client and store against the stand-in room, in the 46 tests of its
traps section: 39 with a recording stand-in for the trap runner and 7 with the real runner on a
fake bot and book engine. `test/apMediaTraps.test.js` (44 tests) runs the real runner on the real
`app/bot.js` over a FakePlayer that pauses as the real AudioPlayer does, and on a fake and a real
book director. `npm run test:apworld` generates seeds holding traps, Fast Forwards, Remote Controls
and snacks with the frozen Archipelago 0.6.8. **Nothing below has met a live room, Discord voice, a
Plex clip playlist or a book session yet.**

**Phase 18 is written for a room hosted on this PC**, whose `ArchipelagoServer.exe` window takes
the server commands (`/send`, `/send_multiple`, `/release` and `/collect`) and shows the room's
log. On archipelago.gg the room's creator types server commands in the room page's command box
instead. There `/send` worked once, on 2026-11-13: the rehearsal sent E4's book with it
("Cheat console: sending …" in the relay at 21:47:16Z). `/send_multiple`, `/release` and
`/collect` were not tried there.

Accepted, and no bug when seen: a book started during Slow Motion's 10 minutes starts at 0.75x and
stays there; a trap waiting for a listen tries again 3 s after a track's `will play`, and at the
next minute's check when the track was still loading then; a pause someone makes during a trap's
pause is seen when the trap's time is up (60 s at most), so until then status still has the trap,
and a Remote Control sent meanwhile blocks a trap still waiting, or else goes back on hand with
"<Trap> was over already, so it blocks the next trap"; a book whose session was still starting
when Plex Media was turned off keeps Slow Motion's 0.75x until Plex Media is on again and the
trap's 10 minutes are over, and then goes back with "🐢 `<slot>`: Slow Motion is over."; a YAML
whose random Trap Weights could all roll 0 together is taken, and so is one whose only Trap Weight
above 0 comes from a trigger that may not fire.

**Sending an item.** `ArchipelagoServer.exe`'s window takes `/send <slot> <item>` and
`/send_multiple <count> <slot> <item>` (MultiServer 0.6.8's server commands, read from the frozen
build). The item comes from the server itself, player 0, so the bot names its sender
`Archipelago`, and one `/send_multiple` arrives as one batch. `/release <slot>` checks every
location left in that slot's world and sends everything there to its owners in one batch, and
`/collect <slot>` sends that slot everything of its own still out, one batch per world it lies in.
The watch's relay posts the room's own lines for each send; the lines below are the Plex Media
ones.

Run Phase 17 first, to its end: world 0.4.1 installed on this PC (`/apmedia apworld`: "This PC
already has world 0.4.1 installed."), and none of its links and no watch N left. You need Friend
(the second Discord account, with no Plex account linked after Phase 17's last step), a voice
channel, `audiobooksEnabled` on with an audiobook in the catalog, and for the clip steps a Plex
playlist of your own. Steps marked **Friend** need the second account, and **Book** an audiobook
playing through the bot. "Announcements" stays at "Completions and unlocks" unless a step says
otherwise. A check you earn sends the item at its location, and a Remote Control from one of your
own tracks or watches would block the next trap a step expects to hit: `/apmedia status` lists
the Remote Controls on hand. In the trap steps "…" stands for the start of the bot's line, as in
"🎬 `TrapPlex` got Intermission from `Archipelago`" or, before "Intermission is over",
"🎬 `TrapPlex`".

**The lists and the seed**

- [ ] `/apmedia yaml name:TrapPlex preset:mixed time-books:5 time-albums:5 more:fast_forwards=3 remote_controls=2 snack_bar_price=5`.
      The reply's third line is "Items: 3 Fast Forwards, 2 Remote Controls, N snacks.", with no
      trap, since `trap_percentage` is 0 unless asked. In the file the game options end
      `snack_variety: true`, `fast_forwards: 3`, `remote_controls: 2`, `snack_bar_trades: 3`,
      `snack_bar_price: 5`, `trap_percentage: 0`, the seven `*_weight` options at 2, 2, 1, 1, 1, 1
      and 1, world 0.4.0's `songs_per_unlock: 3`, and world 0.4.1's `book_series_order: false`,
      `book_progress: false` and `book_progress_stages: 10`, before the 14 list settings.
- [ ] **Friend.** `/apmedia yaml name:FriendTraps preset:movies unwatched:False more:strict=true trap_percentage=50 commercial_break_weight=4 slow_motion_weight=0`.
      Its third line is "Items: 1 Fast Forward, N traps (…), N snacks.": 15 movies leave room for
      3 useful items, two Wild Tickets and one Fast Forward. The traps in brackets give Commercial
      Break the most, and name no Slow Motion.
- [ ] `/apmedia yaml name:RC preset:movies unwatched:False`: a second list of your own, whose slot
      is named like a Snack Bar item, for one Snack Bar step below.
- [ ] `/apmedia yaml name:NoTraps preset:movies more:trap_percentage=50 buffering_weight=0 rights_expired_weight=0 commercial_break_weight=0 shuffle_mode_weight=0 rewind_weight=0 intermission_weight=0 slow_motion_weight=0`:
      "❌ trap_percentage 50 makes N of the list's F filler items traps, but every trap weight is
      0 (a trap weight above 0, or trap_percentage 0, would help)", and no file.
- [ ] Options Creator, Plex Media: the Items and traps group holds Snack Variety, Fast Forwards,
      Remote Controls, Snack Bar Trades, Snack Bar Price, Trap Percentage, then Trap Weight:
      Buffering, Rights Expired, Commercial Break, Shuffle Mode, Rewind, Intermission and Slow
      Motion, in that order, each with a control and a tooltip. Item & Location Options → Local
      Items → Edit: searching finds `Fast Forward`, `Rewind` and `Traps`.
- [ ] In the Creator, Player Name `TrapCheck`, Random? on for Trap Percentage and all seven Trap
      Weights at 0. Export it and attach it to `/apmedia yaml`: "❌ Trap Percentage
      (`trap_percentage`) is random in your file while every Trap Weight is 0: a roll of K or more
      makes a trap due among the list's F filler items with no trap to pick, and that stops the
      whole multiworld from generating. Set a Trap Weight above 0, or Trap Percentage to 0." With
      Trap Weight: Rewind at 1 instead, the file is taken, with "⚠️ Left random in your file for
      Archipelago to roll: Trap Percentage (`trap_percentage`), default 0. The numbers above use
      the default." and no trap in its Items line.
- [ ] Put `TrapPlex.yaml`, `FriendTraps.yaml`, `RC.yaml` and a ChecksFinder YAML named `Finder` in
      a folder of their own and generate it
      (`ArchipelagoGenerate.exe --player_files_path <folder>`): no Plex Media error. In the
      spoiler log (`AP_*_Spoiler.txt` in the output zip), no Wild Ticket, Fast Forward or Remote
      Control sits on a checkpoint (a location named `<title> @ <time>`). Host it:
      `ArchipelagoServer.exe --port 38281 <its AP_*.zip>`. A room on archipelago.gg may be used
      instead, watched by its own address, with its room page in place of the server window
      wherever a step names that window.

**Linking, and the item cursor**

- [ ] `!ap watch localhost:38281 Finder`, or `!ap watch <the room's URL> Finder` for a room on
      archipelago.gg; its id is T below. `!ap claim T TrapPlex`, then
      `/apmedia link slot:TrapPlex`: "🔗 Linked `TrapPlex` on watch #T." The welcome's last line
      reads "In its pool: 2 Wild Tickets, 3 Fast Forwards, 2 Remote Controls, N snacks and no
      traps. The Snack Bar trades 5 snacks for a Fast Forward or a Remote Control, 3 times
      (`/apmedia snackbar`)."
- [ ] **Friend.** Before Friend links, type `/send FriendTraps Rewind` and
      `/send FriendTraps Remote Control` in the server window. Friend runs
      `!ap claim T FriendTraps` and `/apmedia link slot:FriendTraps`: the welcome posts, its pool
      line naming its traps by kind, and nothing about the Rewind or the Remote Control, since
      the first items a slot reports are only counted. Friend's `/apmedia status` has "Remote
      Controls: 1 on hand, each one blocking the next trap or ending the one on you." and no
      waiting trap.
- [ ] `!restart`: no item or trap line posts again, though each game client reconnects and is sent
      every item again.
- [ ] Stop the bot, `/send TrapPlex Remote Control` in the server window, and start the bot. Once
      TrapPlex has reconnected: "📺 `TrapPlex` got a Remote Control from `Archipelago`: it blocks
      the next trap.", once.

**The Snack Bar**

- [ ] `/apmedia snackbar`: "🍿 `TrapPlex` has 0 snacks. The Snack Bar: 5 snacks a trade, 3 trades
      left; one trade buys a Fast Forward or a Remote Control." With `buy:Fast Forward`: "A trade
      costs 5 snacks, and `TrapPlex` has 0 snacks."
- [ ] `/send_multiple 12 TrapPlex Popcorn` (snacks post no line), then `/apmedia snackbar` with
      `buy:Fast Forward`: "🍿 `TrapPlex` bought a Fast Forward for 5 snacks: 7 snacks and 2 trades
      left. `/apmedia ff <title>` spends it." `/apmedia status` has "Fast Forwards: 1 to spend with
      `/apmedia ff`." and "Snacks: 7. The Snack Bar takes 5 snacks a trade, 2 trades left
      (`/apmedia snackbar`)."
- [ ] `/send_multiple 3 TrapPlex Nachos`, then in a channel `!apmedia snackbar Fast Forward`, the
      item's two words with no `buy`, answered in public: "🍿 `TrapPlex` bought a Fast Forward for
      5 snacks: 5 snacks and 1 trade left. `/apmedia ff <title>` spends it."
      `!apmedia snackbar buy popcorn`: "`popcorn` is not on the menu. The Snack Bar sells
      `fast-forward` and `remote-control`: `!apmedia snackbar buy fast-forward`."
- [ ] A slot named like an item: `!ap claim T RC`, then `/apmedia link slot:RC`, and RC's welcome
      posts. In a channel, `!apmedia snackbar rc` shows that slot's bar and buys nothing: "🍿 `RC`
      has 0 snacks. The Snack Bar: 10 snacks a trade, 3 trades left; one trade buys a Fast
      Forward or a Remote Control." With `slot=` the word is the item again:
      `!apmedia snackbar rc slot=RC` answers "A trade costs 10 snacks, and `RC` has 0 snacks."
      Then `/apmedia unlink slot:RC`: "Unlinked `RC`."
- [ ] `/apmedia snackbar slot:FriendTraps`: "No linked Plex Media slot is called `FriendTraps`.":
      only a slot's own player trades, and the owner is no exception. The last trade comes under
      Buffering.

**Remote Controls, and two traps a batch**

- [ ] Out of voice and with no book playing, `/send TrapPlex Rewind`: "📺 `TrapPlex`: Remote
      Control blocked Rewind from `Archipelago`." `/apmedia status` has no Remote Controls line
      now, and `npm run logs -- --raw` has an `apmedia-trap` event with `outcome` `blocked`.
- [ ] `/send TrapPlex Rewind` again: "🎬 `TrapPlex` got Rewind from `Archipelago`: it hits during
      their next listen through the bot, within 12 hours." Status: "🎬 Waiting for a listen
      through the bot: Rewind from `Archipelago`.", and the event's `outcome` is `armed`.
- [ ] `/send TrapPlex Remote Control`: "📺 `TrapPlex`: Remote Control blocked Rewind from
      `Archipelago`.", and the waiting line leaves the status.
- [ ] `/send TrapPlex Remote Control` with nothing on: "📺 `TrapPlex` got a Remote Control from
      `Archipelago`: it blocks the next trap."
- [ ] `/send_multiple 3 TrapPlex Buffering`, one batch: "📺 `TrapPlex`: Remote Control blocked
      Buffering from `Archipelago`.", "⏳ `TrapPlex` got Buffering from `Archipelago`: the checks
      of its next credit wait 15 minutes." and "🍀 `TrapPlex` dodged Buffering from
      `Archipelago`: at most 2 traps hit at once." Status: "⏳ Buffering starts with the slot's
      next check and holds its checks for 15 minutes."
- [ ] `/send TrapPlex Remote Control`: "📺 `TrapPlex`: Remote Control ended Buffering.", with no
      check to send, and the status line goes.

**Buffering and Rights Expired**

- [ ] `/send TrapPlex Buffering`, then `/apmedia check title:<an open movie> at:15m`: "⏳
      **<Title (Year)>**: 1 check held by a trap until HH:MM.", 15 minutes on, and the server
      window logs nothing. Status: "⏳ Buffering: 1 check held until HH:MM." `/apmedia list` has
      the same line under its counts, on every page.
- [ ] `/apmedia check title:<another open movie> at:15m`: held too, until the same time. Then
      `/send TrapPlex Buffering`: "⏳ `TrapPlex` got Buffering from `Archipelago`: its checks
      wait until HH:MM.", 15 minutes later than before.
- [ ] `!restart`: status shows the same end time. At it: "⏳ `TrapPlex`: Buffering is over, 2
      checks sent.", and the server window logs both checkpoints found.
- [ ] `/send TrapPlex Buffering`, hold one check the same way, then in a channel, with `slot=`
      first and the item's two words, `!apmedia snackbar slot=TrapPlex buy remote control`:
      "🍿 `TrapPlex` bought a Remote Control for 5 snacks: N snacks and 0 trades left. It went
      straight to the trap on this slot.", and in the channel "📺 `TrapPlex`: Remote Control
      ended Buffering, 1 check sent." `/apmedia snackbar` with `buy:Fast Forward` now:
      "`TrapPlex`'s Snack Bar has no trades left (3 trades in all)."
- [ ] Optional, about 20 minutes: `/send TrapPlex Buffering`, hold one check, stop the bot, and
      start it after the end time status showed. Right after the start: "⏳ `TrapPlex`: Buffering
      is over, 1 check sent.", and the window logs the check once TrapPlex has reconnected.
- [ ] With nothing of yours playing anywhere, `/send TrapPlex Rights Expired`: "⛔ `TrapPlex` got
      Rights Expired from `Archipelago`: the checks of **<an open title>** wait until HH:MM.", 45
      minutes on. `/apmedia list` ends that title's row with "⛔ Rights expired until HH:MM", and
      status has "⛔ Rights expired until HH:MM: **<Title>**."
- [ ] `/apmedia check` that title up to its first checkpoint not sent yet (`at:15m` on a movie,
      `at:30m` on one the Buffering steps sent at 15m, `10m` on an episode, `5m` on an album or the
      book): "⏳ **<Title>**: 1 check held by a trap until HH:MM." Another title the same way:
      "✅ **<Other>**: 1 check sent." Status: "⛔ Rights expired until HH:MM: **<Title>**, 1 check
      held."
- [ ] `/send TrapPlex Remote Control`: "📺 `TrapPlex`: Remote Control ended Rights Expired on
      **<Title>**, 1 check sent."
- [ ] Play an open movie of TrapPlex's list in a Plex app, and while it plays send another Rights
      Expired: it names that movie. Stop it and wait a minute (a session counts as playing for two
      session reads after its last), then `!album <an open album of the list>` in voice, and send
      one more: it names the album. `!stop` once the line has posted, before a track can count.
      **Book.** `/book play <the list's audiobook>`, and send one more: it names the book.
- [ ] `!restart` while they run: status keeps all three. At each one's time: "⛔ `TrapPlex`: the
      rights to **<Title>** are back.", with ", N checks sent" before the full stop when it held
      any. Status has no ⛔ line once the last one is back.

**Fast Forward**

Without `timesanity_strict` a Fast Forward earns the title's first checkpoint not earned yet,
however far in it lies.

- [ ] `/apmedia ff title:<an open movie>`: "⏩ `TrapPlex` spent a Fast Forward on
      **<Title (Year)>**: 1 check sent. 1 Fast Forward left." The window logs its first
      checkpoint not sent yet (15 minutes in, on a movie no step above has checked), and status
      has "Fast Forwards: 1 to spend with `/apmedia ff`."
- [ ] `/apmedia ff title:<an open episode of the list's show>`: "⏩ `TrapPlex` spent a Fast Forward
      on **<Show SxxEyy>**: 1 check sent. 0 Fast Forwards left." The window logs its 10-minute
      checkpoint, the episode stays ready in `/apmedia list`, and `npm run logs -- --raw` has an
      `apmedia-fastforward` event and an `apmedia-credit` with `source` `fastforward`. The same
      episode again: "`TrapPlex` has no Fast Forward to spend (0 received, 2 bought, 2 used)."
- [ ] `/send_multiple 2 TrapPlex Fast Forward`: two lines "⏩ `TrapPlex` got a Fast Forward from
      `Archipelago`: `/apmedia ff` earns a title's next checkpoint." `/apmedia check` the episode
      above with `at:2h`, which earns the rest of its checkpoints and not its watch, then
      `/apmedia ff` on it: "**<Show SxxEyy>** has no checkpoint left to skip to.", and status
      still has "Fast Forwards: 2 to spend with `/apmedia ff`."
- [ ] In a channel, with `slot=` first: `!apmedia ff slot=TrapPlex <an open album>` (5-minute
      timer): "⏩ `TrapPlex` spent a Fast Forward on **<Artist - Album>**: 1 check sent. 1 Fast
      Forward left.", its 5-minute checkpoint and no track. On a locked episode
      (`/apmedia list show:locked`): "⏩ `TrapPlex` spent a Fast Forward on **<Show SxxEyy>**: 1
      check banked until it unlocks. 0 Fast Forwards left.", and status counts it banked.
- [ ] `/apmedia ff title:<any open title>`: "`TrapPlex` has no Fast Forward to spend (2 received,
      2 bought, 4 used)." `!apmedia ff` alone: "Which title? `!apmedia ff <title>` earns its next
      checkpoint (with Timesanity Strict on, 10 minutes of it count as heard)."
      `!apmedia ff <part of a title>`: "Did you mean **<Title>**? Type its title in full, or give
      its code: `<code>`.", and nothing spent.
- [ ] **Friend.** `/send_multiple 2 FriendTraps Fast Forward`: FriendTraps is `timesanity_strict`,
      and its two lines read "⏩ `FriendTraps` got a Fast Forward from `Archipelago`: `/apmedia ff`
      counts 10 minutes of a title as heard." Friend's `/apmedia ff title:<an open movie>`:
      "⏩ `FriendTraps` spent a Fast Forward on **<Title (Year)>**: The first 10m count as heard.
      That reaches no checkpoint yet. 1 Fast Forward left." Again: "⏩ `FriendTraps` spent a Fast
      Forward on **<Title (Year)>**: From 10m to 20m counts as heard. 1 check sent. 0 Fast
      Forwards left.", and the window logs the 15-minute checkpoint. When the item there is one
      of FriendTraps's own traps, the Remote Control Friend got before linking blocks it:
      "📺 `FriendTraps`: Remote Control blocked <trap> from `FriendTraps`."

**`slot=` in prefix commands**

- [ ] In a channel, with `slot=` first:
      `!apmedia check slot=TrapPlex <the movie of the first Fast Forward step> at 2h`:
      "✅ **<Title (Year)>**: N checks sent." `/send TrapPlex Wild Ticket`, then
      `!apmedia redeem slot=TrapPlex <a locked movie>`: "🎟️ Spent a Wild Ticket on
      **<Title (Year)>**. 0 tickets left."
- [ ] An unquoted `slot=` after the rest of the command, with a second word after it, is refused,
      and status shows nothing new. `!apmedia snackbar buy rc slot=TrapPlex 2`,
      `!apmedia ff <an open title> slot=TrapPlex 2` and
      `!apmedia redeem <a locked title> slot=TrapPlex 2` each answer "Is the slot `TrapPlex 2`?
      Then put it in quotes: `slot="TrapPlex 2"`. If it is `TrapPlex`, put `slot=TrapPlex` last.
      Nothing was spent." `!apmedia check <an open title> slot=TrapPlex 2` answers the same,
      ending "Nothing was counted." Each of the four with `slot='TrapPlex 2'`, in single quotes,
      gets the same answer, and so does each with `slot=‘TrapPlex 2’`, in the curly quotes a phone
      types. So does each with `slot='TrapPlex 2'` placed first, as in
      `!apmedia ff slot='TrapPlex 2' <an open title>`.

**Traps on the bot's music**

Join a voice channel and `!album <an album on neither list>`, so no check comes in between, with
three or more tracks after the current one. You are listening, so each `/send` hits within seconds.

- [ ] "Trap clips playlist" blank: `/send TrapPlex Commercial Break`: "🎬 `TrapPlex` got
      Commercial Break from `Archipelago`: 📺 Commercial break, the music pauses for 30 seconds".
      The music pauses, and status has "🎬 Commercial Break until HH:MM." 30 s on it plays again:
      "🎬 `TrapPlex`: Commercial Break is over, the music plays again."
- [ ] Read `!viewqueue`, then `/send TrapPlex Shuffle Mode`: "…: the queue is shuffled". The
      current track plays on, `!viewqueue` lists the same tracks after it in another order, and
      no line says it is over. With fewer than two tracks after the current one: "…: too few
      tracks to shuffle, so this track starts over".
- [ ] `/send TrapPlex Rewind`: "…: this track starts over". The track plays again from 0:00, with
      no second now-playing message.
- [ ] `/send TrapPlex Intermission`: "…: the music pauses for 60 seconds, or until someone resumes
      it", and 60 s on "…: Intermission is over, the music plays again." Again, with `!resume`
      after 10 s: "…: Intermission is over, someone resumed the music early." Again, with `!skip`
      during the pause: "…: Intermission is over, the paused track was stopped.", and the next
      track plays.
- [ ] `/send TrapPlex Intermission`, then `!pause` during the pause. Status keeps
      "🎬 Intermission until HH:MM.", and at that time "…: Intermission is over, someone paused the
      music, so it stays paused." The music stays paused until `!resume`, which plays it. Again,
      with `!seek 1:30` during the pause: "⏩ Seeking to **1:30**...", then "…: Intermission is
      over, someone resumed the music early.", and the track plays on from 1:30.
- [ ] `/send TrapPlex Slow Motion`: "…: music never slows down, so it pauses for 30 seconds",
      then "…: Slow Motion is over, the music plays again." The track's speed never changes.
- [ ] `/send TrapPlex Intermission`, then `/send TrapPlex Remote Control` while it holds: the
      music plays at once, "📺 `TrapPlex`: Remote Control ended Intermission.", and no "is over"
      line follows.
- [ ] `/send TrapPlex Intermission`, then `/send TrapPlex Rewind` during the pause: the Rewind
      waits ("…: it hits during their next listen through the bot, within 12 hours."), status has
      "🎬 Waiting for a listen through the bot: Rewind from `Archipelago`.", and it hits at the
      first minute's check after the music plays again.
- [ ] **Friend.** With Friend in the channel too, `/send TrapPlex Intermission`: the music pauses
      for both of you, and Friend's `!resume` ends the trap: "…: Intermission is over, someone
      resumed the music early."
- [ ] Deafen yourself, then `/send TrapPlex Rewind`: "…: it hits during their next listen through
      the bot, within 12 hours." Undeafen: at the next minute's check, "…: this track starts over".
- [ ] Optional: during a `!hitster` round, `/send TrapPlex Rewind` waits until music plays for you
      again.

**Commercial Break with clips**

- [ ] In Plex, make an audio playlist `Trap Clips` of two or three tracks of 3 minutes or less and
      one song longer than that. `/config` → AP Media → "Trap clips playlist": `Trap Clips`.
- [ ] Music playing with a track after the current one: `/send TrapPlex Commercial Break`: "…: a
      commercial plays after this track". `!viewqueue` has "Commercial Break" right after the
      current track, never the long song, and status "🎬 Commercial Break until its commercial
      has played." The current track plays to its end, then the clip, with a now-playing message
      whose card reads Title "Commercial Break", Artist "Plex Media" and no Album, then the next
      track. No ⏱️ line and no `apmedia-credit` event for the clip. Within about 15 s of the
      clip's end, plus the batch window: "🎬 `TrapPlex`: Commercial Break is over."
- [ ] Another Commercial Break, then `/send TrapPlex Remote Control` before the clip starts:
      "📺 `TrapPlex`: Remote Control ended Commercial Break.", and `!viewqueue` no longer lists it.
      Again, with the Remote Control sent while the clip plays: the clip stops, as with `!skip`,
      and the next track plays.
- [ ] While a clip plays, `/send TrapPlex Rewind`: "…: it hits as soon as the bot can, within 12
      hours.", and status has "🎬 Waiting to hit as soon as the bot can: Rewind from `Archipelago`."
      It starts the track after the clip over once that plays.
- [ ] The playlist's ratingKey (the number in its Plex Web address) in the setting instead of its
      name: the same. A name no playlist has (`No Such Clips`): the 30-second pause line, and the
      bot log has, once, `Plex Media: no Plex playlist is named "No Such Clips" (apMediaTrapClips), so Commercial Break pauses the music instead.`
      A playlist of long songs only: the pause, and once
      `Plex Media: the trap clip playlist <ratingKey> has no audio tracks of 3 minutes or less, so Commercial Break pauses the music instead.`
      Set the setting blank again.

**Traps on your audiobook** (**Book**: `/book play <a book on neither list>`, played past 6:00)

- [ ] `/send TrapPlex Commercial Break`: "…: the book pauses for 30 seconds", the book card shows
      it paused, and 30 s on it plays again: "…: Commercial Break is over, the book plays again."
- [ ] `/send TrapPlex Shuffle Mode`: "…: a book has nothing to shuffle, so it goes back 5
      minutes", and the card's place is 5:00 earlier. `/send TrapPlex Rewind`: "…: back 5
      minutes". Inside the book's first 5 minutes (`/book goto time:2:00`): "…: back to the
      start".
- [ ] `/send TrapPlex Intermission`: "…: the book pauses for 60 seconds", then "…: Intermission is
      over, the book plays again." Again with `/book resume` after 10 s: "…: Intermission is over,
      the book was resumed early." Again, leaving the voice channel during the pause: "…:
      Intermission is over, the book stays paused until its listener is back in voice.", and it
      stays paused. Again with `/book stop` during the pause: "…: Intermission is over, the book
      was stopped."
- [ ] `/book play`, `/send TrapPlex Intermission`, then `/book pause` during the pause:
      "Already paused." 60 s on: "…: Intermission is over, someone paused the book, so it stays
      paused.", and the book stays paused until `/book resume`.
- [ ] Note the book's speed, then `/send TrapPlex Slow Motion`: "…: 0.75x for 10 minutes", the
      card shows 0.75x, and status "🐢 Slow Motion until HH:MM." At that time: "🐢 `TrapPlex`:
      Slow Motion is over.", and the book is back at its speed. Again, with `/book speed rate:1.25`
      inside the 10 minutes: the same line at the same time, and the book stays at 1.25x. Again at
      0.75x already (`/book speed rate:0.75` first): "…: already at 0.75x, so the book pauses for
      30 seconds", then "…: Slow Motion is over, the book plays again."
- [ ] Slow Motion, then `!restart` 4 minutes in: status still has "🐢 Slow Motion until HH:MM",
      at that time "🐢 `TrapPlex`: Slow Motion is over.", and `/book play` resumes at the old
      speed. (Accepted: another book started inside the 10 minutes starts at 0.75x and stays
      there.)
- [ ] Intermission, then `/send TrapPlex Remote Control`: the book plays at once, "📺 `TrapPlex`:
      Remote Control ended Intermission.", and no "is over" line follows. Slow Motion, then a
      Remote Control: "📺 `TrapPlex`: Remote Control ended Slow Motion.", and the old speed is
      back at once.
- [ ] Slow Motion, then turn "Plex Media world (/apmedia)" off inside its 10 minutes: the card
      shows the book's old speed at once, and no line posts. Turn it on again: no Slow Motion line
      then or when the 10 minutes would have ended, and status has no 🐢 line.

**Waiting for a listen**

- [ ] Out of voice, no book playing: `/send TrapPlex Intermission`: "🎬 `TrapPlex` got
      Intermission from `Archipelago`: it hits during their next listen through the bot, within
      12 hours." Status: "🎬 Waiting for a listen through the bot: Intermission from
      `Archipelago`." `npm run logs -- --raw`: `apmedia-trap`, `outcome` `armed`.
- [ ] Join voice and `!album <…>`: about 3 s after the first track starts, or at the next minute's
      check when it was still loading: "…: the music pauses for 60 seconds, or until someone
      resumes it", and `outcome` `hit`.
- [ ] **Book.** One more armed the same way, then `/book play`: it hits the book within seconds
      ("…: the book pauses for 60 seconds").
- [ ] One more armed, then `!restart`, then a listen: it hits at the first listen after the
      restart.
- [ ] Optional: out of voice and with no book playing, `/send TrapPlex Rewind` 21 times, one
      `/send` at a time. Twenty wait, each with its "…: it hits during their next listen through
      the bot, within 12 hours.", and the 21st fizzles: "🎬 `TrapPlex`: Rewind from `Archipelago`
      fizzled: 20 traps already wait to hit.", `outcome` `fizzled`. Turn "Traps" off and on again
      to clear them: "🎬 `TrapPlex`: Rewind from `Archipelago`, Rewind from `Archipelago`, Rewind
      from `Archipelago`, Rewind from `Archipelago`, Rewind from `Archipelago` and 15 more
      fizzled: traps are off on this server."
- [ ] Optional, 12 hours: leave one armed overnight with no listen through the bot. At the first
      minute's check after its 12 hours: "🎬 `TrapPlex`: Intermission from `Archipelago`
      fizzled: no listen through the bot in 12 hours.", `outcome` `fizzled`. The line is pinned
      by `test/apMediaGame.test.js`, so the wait can be skipped.

**The three switches**

- [ ] `/config` → AP Media: the last three settings are "Traps", "Voice and book traps" and "Trap
      clips playlist". Saving "Voice and book traps" answers "✅ **Voice and book traps**
      updated." and "⚠️ They pause, rewind or shuffle what everyone in the bot's voice channel
      hears."
- [ ] Out of voice and with no book playing, `/send TrapPlex Rewind` (it waits), then turn "Voice
      and book traps" off: at once "🎬 `TrapPlex`: Rewind from `Archipelago` fizzled: voice traps
      are off on this server." `/send TrapPlex Remote Control` ("📺 `TrapPlex` got a Remote
      Control from `Archipelago`: it blocks the next trap."), then
      `/send_multiple 3 TrapPlex Intermission`, one batch: one line, "🎬 `TrapPlex`: Intermission
      from `Archipelago`, Intermission from `Archipelago` and Intermission from `Archipelago`
      fizzled: voice traps are off on this server.", no 🍀 line, and status still has "Remote
      Controls: 1 on hand, each one blocking the next trap or ending the one on you." The hold
      traps still act: `/send TrapPlex Buffering` meets that Remote Control ("📺 `TrapPlex`:
      Remote Control blocked Buffering from `Archipelago`."), and the next
      `/send TrapPlex Buffering` holds: "⏳ `TrapPlex` got Buffering from `Archipelago`: the
      checks of its next credit wait 15 minutes."
- [ ] **Book.** Turn "Voice and book traps" on, `/book play`, `/send TrapPlex Slow Motion`, and
      turn it off: "🐢 `TrapPlex`: Slow Motion ended: voice traps are off on this server.", and
      the speed is back. Turn it on again.
- [ ] `/book stop`. `/apmedia check title:<an open movie not checked yet> at:15m` (the one the
      Wild Ticket opened will do; that Buffering holds it) and, out of voice,
      `/send TrapPlex Rewind` (it waits). Turn "Traps" off:
      "⏳ `TrapPlex`: traps are off on this server, so its holds ended, 1 check sent." and
      "🎬 `TrapPlex`: Rewind from `Archipelago` fizzled: traps are off on this server."
      `/send TrapPlex Buffering`:
      "🎬 `TrapPlex`: Buffering from `Archipelago` fizzled: traps are off on this server.", and
      the next `/apmedia check` is sent at once. `/send TrapPlex Remote Control`: "📺 `TrapPlex`
      got a Remote Control from `Archipelago`: it blocks the next trap." Turn "Traps" on, and
      `/send TrapPlex Rewind`: "📺 `TrapPlex`: Remote Control blocked Rewind from `Archipelago`."
- [ ] **Book.** `/book play`, `/send TrapPlex Slow Motion`, and turn "Traps" off: "🐢 `TrapPlex`:
      Slow Motion ended: traps are off on this server.", and the speed is back. Turn it on again,
      and `/book stop`.

**A release and a collect** (**Friend**; last, since they bring FriendTraps all its items)

- [ ] In the spoiler log, count FriendTraps's traps placed in Finder's world. In the server window
      `/release Finder`: everything left in Finder's world goes out in one batch. With three or
      more FriendTraps traps among it, two act (a Remote Control still on hand blocks the first;
      a voice trap waits while Friend is not listening) and the rest are in one line,
      "🍀 `FriendTraps` dodged <trap> from `Finder`, …: at most 2 traps hit at once."
- [ ] `/collect FriendTraps`: the rest of its items come, one batch per world they lie in. From
      each batch at most two traps act, the rest in a 🍀 line naming five and then "and N more",
      and `npm run logs -- --raw` has an `apmedia-trap` event with `outcome` `dodged` for each.
- [ ] `/release FriendTraps`: the room checks every location left on its list, so none of its
      titles is open any more. Turn "Traps" off and on again: any hold or waiting trap still on
      FriendTraps ends with its "traps are off on this server" line. Then
      `/send FriendTraps Remote Control`: "📺 `FriendTraps` got a Remote Control from
      `Archipelago`: it blocks the next trap." `/send_multiple 3 FriendTraps Rights Expired`:
      three lines "⛔ `FriendTraps` got Rights Expired from `Archipelago`, but none of its titles
      is open to lose.", no 🍀 line, an `apmedia-trap` event with `outcome` `fizzled` for each,
      and `/apmedia status slot:FriendTraps` still has "Remote Controls: 1 on hand, each one
      blocking the next trap or ending the one on you."

**Cleanup**

- [ ] `/apmedia unlink slot:TrapPlex` asks first, naming what the slot holds, such as the Fast
      Forwards and Remote Controls used, the snacks spent and the Snack Bar's trades, with the
      buttons **Unlink, keep 30 days** and **Unlink and drop**. **Unlink and drop**: "Unlinked
      `TrapPlex`.", plus "Its N unsent checks went with it." when any were held or waiting. Friend
      unlinks FriendTraps the same way. `!ap unwatch T`. In `/config` → AP Media, "Trap clips
      playlist" blank and "Traps" and "Voice and book traps" on. Close the server window and delete
      the seed's folder.

---

## Phase 19: Plex Media songs per unlock and locked songs in voice (live)

World 0.4.0 (2026-11-14) cuts a list's music playlist into parts of `songs_per_unlock` songs, 3
for a list built from the command's options alone, and one unlock opens the parts in turn: its
first copy part 1, its second part 2. In the bot's voice channel, a song of a part still locked
for someone listening is skipped before it plays, unless someone there has it open. It is tested
offline only. `npm run test:apworld` generates a playlist at 3 songs per unlock beside the same
playlist in one whole part, and one 600-song playlist at 1 song per unlock, and the `!ap next`
worker rebuilds and verifies both. `test/apMediaSongsPerUnlock.test.js` (14 tests) holds the
builder and the reader, and `test/apMediaSongsGame.test.js` (5 tests) plays a songs list through
the real game and a stand-in room. The skipping runs over the real `app/bot.js` and a FakePlayer
in `test/playbackAutoskip.test.js` (25 tests), over the real voice library's connection code in
`test/playbackAutoskipJoin.test.js` (3 tests), and through the real game and three slots in the
14 tests of `test/apMediaGame.test.js`'s autoskip section. **Both are live (on 2026-11-15 and 16
the command log holds 51 voice credits and 103 `track-locked` stretches, 2,010 songs); the steps
below have not been run.**

Like Phase 18, this phase is written for a room hosted on this PC, whose `ArchipelagoServer.exe`
window takes `/send`; on archipelago.gg the room page's command box takes it instead.

Accepted, and no bug when seen: `!viewqueue` still lists locked songs, and each is skipped only
when it reaches the head of the queue; another recording with a locked song's artist and title is
skipped as that song; a song in a locked part that is also on a locked album is skipped with its
part; when locked songs end playback while an earlier song's voice join is still under way, the
bot joins and leaves at once; a finished YAML edited by hand to a higher `songs_per_unlock` is
taken, each copy still opening one part as cut, and only the unlock's name says the higher number;
and location names number a part's songs inside the part, so every part has a `#01`.

You need world 0.4.1 installed on this PC (Phase 17's "Turning it on, and the apworld" steps:
`/apmedia apworld` answers "This PC already has world 0.4.1 installed."), and no link or watch
left from Phases 17 and 18. You need Friend (the second Discord account), a voice channel,
Plexamp signed in to your Plex account, a ChecksFinder YAML named `Finder`, and `<Mix>`: a Plex
music playlist of exactly 12 songs of 30 s or more, none of them on an album these lists hold,
which makes 4 parts at 3 songs per unlock, as the counts below need. S1 to S12 below are its songs
in the playlist's order. Steps marked **Friend** need the second account. Set "Announcements" to
"Every check" for this phase, so a banked song gets a line of its own.

**An older seed (only while one is in use)**

- [ ] Only while a watched room's seed was made with world 0.2.0 or 0.3.0 and holds a Plex Media
      slot: after installing 0.4.0, stop and start the bot (`!restart` keeps the logic worker,
      which loaded the world it started with). The bot log's `logic worker ready in N s: M/M slots
      verified against the multidata` line for that room has no `answers sphere 1 only` line after
      it, and `/ap next slot:<its Plex Media slot>` answers from the seed's logic.

**Lists from the command**

- [ ] `/apmedia yaml name:SongsPlex preset:none playlist:<Mix> more:starting_unlocks=1 wild_tickets=0`.
      The line after the counts reads "`<Mix>` opens 3 songs per unlock, in 4 parts." In the file
      `songs_per_unlock` is 3, `wild_tickets` is 0, and the entries are
      `<Mix> Part 1` to `<Mix> Part 4`, each holding 3 of the playlist's songs in its order. Keep
      this file.
- [ ] `/apmedia yaml name:SongsOne preset:none playlist:<Mix> more:songs_per_unlock=1`: "`<Mix>`
      opens 1 song per unlock, in 12 parts." With `more:songs_per_unlock=off` instead: "`<Mix>` is
      in 1 part of 12 songs, with one unlock." With `more:songs_per_unlock=16`: "❌ songsPerUnlock
      must be a whole number from 0 to 15 or off.", and no file. Throw the files away.
- [ ] `/apmedia yaml name:SongsNone more:songs_per_unlock=1`: 15 movies, and "⚠️ Songs per Unlock
      (`songs_per_unlock`) cuts a music playlist into parts, and this list has none." In a channel,
      `!apmedia yaml name=SongsBang preset=none playlist="<Mix>" songs=3`: "I do not know the
      option songs. The options are: …", with `songs_per_unlock` among them. Throw the file away.
- [ ] `/apmedia yaml name:SongsTwo preset:none`, and in `playlist:` pick `<Mix>` from the
      suggestions, type `; ` after it, and pick `<Other>`, any other music playlist of yours, from
      the suggestions that come up then, each starting `<Mix>; ` with no "(audio, …)" after
      `<Mix>`. Type `; ` once more: the first suggestion is `<Mix>; <Other>` alone, and neither
      playlist is offered again. Press Enter there, then send the command. The reply has "`<Mix>`
      opens 3 songs per unlock, in 4 parts." and a line for `<Other>` under it, and the file's
      `list_playlist` is `"<Mix>; <Other>"`. In a channel,
      `!apmedia yaml name=SongsTwo preset=none playlist="<Mix>, <Other>"` gives the same two lines.
      Throw the files away.
- [ ] `/apmedia yaml name:SongsTen preset:none unwatched:False`, and in `playlist:` pick ten
      playlists, typing `; ` and the start of the next name before each pick. Every step offers the
      playlist typed; once the names no longer fit in 100 characters the earliest show as numbers
      (their rating keys), and a long last name may end in "…". Type `; ` and an eleventh name by
      hand and send: "❌ The playlist text names 11 playlists, and a list takes at most 10." Send
      it again without the eleventh: the reply has a line for each music playlist, five at most and
      then "And N more playlists.", and the file's `list_playlist` names all ten. Throw the file
      away.
- [ ] `!apmedia ?` lists `songs_per_unlock` among the yaml keys, and its PLAYING section has "In
      the bot's voice channel, a song of a playlist part still locked for someone listening is
      skipped, unless someone there has it open; an album never locks a song."

**From the Options Creator**

- [ ] Options Creator, Plex Media: Unlocks and goal has Songs per Unlock right after Episodes per
      Unlock, at Off, and its tooltip starts "How many songs of each music playlist in List:
      Playlist one unlock opens". Locked Watches' tooltip ends "played in Plexamp or another Plex
      app it is banked or ignored as above, and an album never locks a song."
- [ ] Player Name `SongsFile`, List: Preset `none`, List: Playlist `<Mix>`, Songs per Unlock left
      at Off. Export it and attach it to `/apmedia yaml`: "`<Mix>` is in 1 part of 12 songs, with
      one unlock." Set Songs per Unlock to 1, export and attach again: "`<Mix>` opens 1 song per
      unlock, in 12 parts."
- [ ] Random? on for Songs per Unlock: "❌ Songs per Unlock (`songs_per_unlock`) is random: set a
      number or off, the bot cuts a music playlist at it when it writes the list." With Random? on
      for List: Movies too: "❌ List: Movies (`list_movies`) and Songs per Unlock
      (`songs_per_unlock`) are random: the bot needs a value in each to build the list."
- [ ] A Creator file with a trigger under `Plex Media:` that sets `songs_per_unlock: 1`: "❌
      Trigger 1 in your file sets Songs per Unlock (`songs_per_unlock`), which the bot does not
      follow: set it in the file itself."

**A file attached again, and a hand edit**

- [ ] Attach `SongsPlex.yaml` to `/apmedia yaml` with nothing typed: "`<Mix>` opens 3 songs per
      unlock, in 4 parts." again. With `more:songs_per_unlock=1` typed: "`<Mix>` opens 1 song per
      unlock, in 12 parts." Keep the first `SongsPlex.yaml`, at 3.
- [ ] In a copy of `SongsPlex.yaml`, change `songs_per_unlock: 3` to `songs_per_unlock: 1`, and
      generate the copy with `Finder.yaml` in a folder of their own. Generation stops, and its
      error holds "Plex Media list of SongsPlex: entry 1 (<Mix> Part 1) holds 3 tracks, more than
      songs_per_unlock 1 (the YAML attached to /apmedia yaml again, which cuts the playlist at 1,
      or songs_per_unlock 0 would help)". Delete the copy.

**The seed**

- [ ] **Friend.** `/apmedia yaml name:FriendSongs preset:none playlist:<Mix> movies:2 unwatched:False more:songs_per_unlock=off`:
      "`<Mix>` is in 1 part of 12 songs, with one unlock."
- [ ] Put `SongsPlex.yaml`, `FriendSongs.yaml` and `Finder.yaml` in a folder of their own and
      generate it: no Plex Media error. A check you earn sends the item at its location, and the
      counts below hold only while SongsPlex's copies of `<Mix>: Next 3 Songs` past its starting
      one, and its one Wild Ticket, come from `/send`. In the spoiler log (`AP_*_Spoiler.txt` in
      the output zip), no SongsPlex location of `<Mix> Part 1` or `<Mix> Part 2`, whose songs this
      phase sends before its last `/send`, holds `<Mix>: Next 3 Songs (SongsPlex)`. Generate again
      until none does. Host it: `ArchipelagoServer.exe --port 38281 <its AP_*.zip>`.
- [ ] `!ap watch localhost:38281 Finder` (its id is W below), `!ap claim W SongsPlex`, then
      `/apmedia link slot:SongsPlex`. The welcome has "1 of 4 titles open: <Mix> Part 1". Friend
      runs `!ap claim W FriendSongs` and `/apmedia link slot:FriendSongs`.
- [ ] `/apmedia list` has "• <Mix> Part 1 (S1, S2 and S3) · Nm". `/apmedia list show:locked` has
      "• <Mix> Part 2 (S4, S5 and S6) · Nm · opened by <Mix>: Next 3 Songs (the 2nd)", then part
      3 "(the 3rd)" and part 4 "(the 4th)".
- [ ] **Friend.** Friend's `/apmedia list show:locked`: when it lists `<Mix>`, `/send FriendSongs
      <the unlock it names>` (`<Mix> (playlist)`) in the server window, and it moves to ready.

**Locked songs in voice.** Join a voice channel; Friend stays out of it unless a step says so.

- [ ] `!playlist plex-play <Mix>`: "The playlist "<Mix>" has been loaded." S1 to S3 play (`!skip`
      moves on sooner). Before anything more plays: "⏭️ Skipped 9 songs still locked in <Mix> on
      `SongsPlex`'s list: **S4**, **S5**, **S6** and 6 more.", and playback ends as after a last
      track. `npm run logs -- --raw` has one `track-locked` event, `count` 9, `songs` naming the
      nine as `Artist - Title`, `slots` `SongsPlex` and `playlists` `<Mix>`, and no `apmedia-credit`
      event for them.
- [ ] With the bot out of the channel, `!play <S7's title>` (choose S7 if a list comes): the bot
      never joins, and the line is "⏭️ Skipped 1 song still locked in <Mix> on `SongsPlex`'s
      list: **S7**."
- [ ] Deafen yourself, then `!play <S4's title>`: S4 plays, since nobody in the channel can hear
      it, and nothing counts for SongsPlex. `!stop`, and undeafen.
- [ ] **Friend.** Friend joins the channel. `!play <S4's title>`: S4 plays with no skip line,
      since FriendSongs has `<Mix>` open. `!loop` while it plays, and Friend leaves the channel:
      S4 plays to its end and starts again, never skipped, and "🔒 `SongsPlex` **<Mix> Part 2**: 1
      check waiting for its unlock" posts for your listen. `!seek 0:30`: it plays on from 0:30.
      `!loop` again, then `!stop`.
- [ ] Leave the voice channel and `!play <S7's title>`: the bot asks you to join a voice channel
      and keeps S7 in the queue. `!loop`, then join the channel and `!play` with nothing after it:
      S7 is skipped with its line all the same.
- [ ] Optional: `!youtube <a video of S7>` plays: a YouTube entry is never checked.
- [ ] Close the server window. Once `/apmedia status` no longer shows SongsPlex connected,
      `!play <S6's title>`: S6 plays, since the bot cannot read SongsPlex's items. `!stop` while
      it plays, then host the seed again with the same command: both slots reconnect.
- [ ] Stop the bot, add `"apMediaAutoskip": false` to `data/config.overrides.json`, and start it.
      `!play <S6's title>`: S6 plays, with no skip line. `!stop` while it plays. Stop the bot,
      take the key out, and start it again. A `!restart` instead of the stop and start keeps the
      value the process read when it started.
- [ ] Optional, and hard to hit by hand, since the window is under a second on a healthy
      connection: `!play <S1's title>`, and while the bot is still joining, `!removesong 1` and
      `!play <S7's title>`. The bot leaves the channel as its join lands, and `/book play` works at
      once.

**Copies, a Wild Ticket, and parts named by their songs**

- [ ] In Plexamp, play S5 to its end, locked as it is. Within about 2 minutes: "🔒 `SongsPlex`
      **<Mix> Part 2**: 1 check waiting for its unlock", and `/apmedia status` counts 2 banked,
      S4's and S5's.
- [ ] `/send SongsPlex <Mix>: Next 3 Songs`: "🔓 `SongsPlex` **<Mix> Part 2** unlocked, 2 checks
      sent". `/apmedia list` has part 2 ready, and `show:locked` has part 3 "(the 3rd)".
- [ ] In voice, `!playlist plex-play <Mix>`: S1 to S6 play (`!skip` moves on), then "⏭️ Skipped 6
      songs still locked in <Mix> on `SongsPlex`'s list: **S7**, **S8**, **S9** and 3 more."
- [ ] `/send SongsPlex Wild Ticket`. In `/apmedia redeem`, type a few letters of S10's title into
      `title:`: the choice reads "<Mix> Part 4 (S10, S11 and 1 more)". Pick it: "🎟️ Spent a Wild
      Ticket on **<Mix> Part 4**. 0 tickets left." `/apmedia list show:locked` now lists part 3
      of `<Mix>` alone.
- [ ] `/send SongsPlex <Mix>: Next 3 Songs`: part 3 opens, and nothing of `<Mix>` is locked. A
      fourth copy would open nothing new, part 4 being open already.
- [ ] `!apmedia check <S7's title in lower case>`: "✅ **<Mix> Part 3**: 3 checks sent.", in one
      step, with no "Did you mean". `!apmedia check <S8's title less its last letter>` counts
      nothing.
- [ ] `!playlist create human_music`, then `!playlist add human_music <title>` (with
      `!playlist choice <n>` when a list comes) for S5, S8 and S11, in that order. In voice,
      `/playlist play name:human_music earning:True` queues S11 alone, since S5's check went out
      with the unlock and S8's with the check above, and replies "▶️ Queued 1 of 3 songs from
      `human_music`: the ones that still earn on `SongsPlex`'s list."
      `!playlist play human_music -e -r` does the same. `!stop`.

**Cleanup**

- [ ] `/apmedia unlink slot:SongsPlex`, which asks first, since the slot holds a used Wild Ticket
      among others: **Unlink and drop**. Friend unlinks FriendSongs, with **Unlink and drop** if it
      asks. `/playlist play name:human_music earning:True` now answers "No Plex Media slot is linked
      to you, so nothing in `human_music` earns for you: play it without `-e` (`earning`)." and
      queues nothing; `!playlist remove human_music`. `!ap unwatch W`. Close the server window,
      delete the seed's folder, and set "Announcements" back to "Completions and unlocks".

---

## Phase 20: Plex Media collects, waiting-on marks, the polite exit and Plex playlists (live)

The bot of 2026-11-26 keeps a record of the checks each slot earned itself and marks a title another
player's collect checked as collected, with the `played` switch for the goal; with the `waiting`
switch on it asks the room once a seed what the slot's locations hold, and marks the open titles
other players wait on in the slot's own player's private replies; the owner can give up a slot
(`/apmedia leave`), and the bot then sends its open titles' checks itself, one title every 15
minutes; and the `playlists` switch keeps two Plex playlists of the owner's slot in the owner's Plex
account, the bot's first writes to Plex. It is tested offline only. `test/apMediaCollected.test.js`
(47 tests), `test/apMediaWaiting.test.js` (10), `test/apMediaLeave.test.js` (41) and
`test/apMediaPlexListsGame.test.js` (38) run the real game, game client and store against the
stand-in room; `test/apMediaPlexLists.test.js` (46) and 12 tests of `test/apMediaPlex.test.js` run
the Plex writes against a fake Plex server on a stand-in host; and 5 tests of
`test/apMediaCommandGame.test.js` run the commands and buttons over the real game. The full suite
passed 3,705 tests in 189 files before the final review's fixes, whose 54 new tests pass file by
file. What MultiServer 0.6.8 does with a scout, a `Say` from the game client, a collect and a
release was read from the frozen install's own code, and the steps below lean on it. **Nothing below
has met a live room, Plex server or Discord yet.**

Like Phase 18, this phase is written for a room hosted on this PC, whose `ArchipelagoServer.exe`
window takes `/collect`, `/send` and `/hint` (as Phase 17 types it) and shows the room's log. This
PC's `host.yaml` sets `release_mode: "auto"` and `collect_mode: "auto"`, so a slot's goal there is
followed by the room's own collect and release of that slot.

Known, and no bug when seen: the server gives a hint on a trap item the avoid status, and the polite
exit passes avoid hints over, so a title hinted only through a trap goes in list order; and every
Give it up starts a new leave, which says the room's chat line again.

You need world 0.4.1 installed on this PC (Phase 17's apworld steps), no link or watch left from
Phases 17 to 19, Friend (the second Discord account) and a ChecksFinder YAML named `Finder`. Every
ChecksFinder item is progression, so each location of LeavePlex holding one of Finder's items is a
key item's place for the waiting-on marks. **Do not play Finder, or let it reach its goal, before
leave step 9**: under `release_mode: "auto"` a Finder goal releases Finder's world, which hands
LeavePlex U1's and U2's unlocks (below) early. The Plex playlists steps need `homeOwnerToken` set in
`config/plex.js`, Plex HTPC, and Plexamp signed in to your Plex account.

**The list and the seed**

- [ ] `/apmedia yaml name:LeavePlex preset:none movies:6 unwatched:False goal-percent:100 more:strict=true checkpoint_items=anything`.
      In the file the game options hold `goal_percent: 100`, `timesanity_strict: true` and
      `checkpoint_items: anything`, so the goal can go out only once every title is checked, and a
      checkpoint can hold an item of Finder's. Put `LeavePlex.yaml` and `Finder.yaml` alone in a
      folder of their own and generate it (`ArchipelagoGenerate.exe --player_files_path <folder>`).
      In the spoiler log (`AP_*_Spoiler.txt` in the output zip), find two LeavePlex movies that
      start locked, U1 and U2 below, whose unlocks (each named by the movie's title and year) sit in
      Finder's world and whose watch locations (`Watch <title>`) hold an item of LeavePlex's: no
      check the leave sends opens them, and `/collect Finder` checks neither watch location. Find
      also D, a LeavePlex movie whose only location holding an item of Finder's is a checkpoint
      (`<title> @ <time>`) other than its first. Generate again until there are U1, U2 and D. Note
      which LeavePlex locations hold Finder's items. Host it:
      `ArchipelagoServer.exe --port 38281 <its AP_*.zip>`.
- [ ] `!ap watch localhost:38281 Finder` (its id is L below), then `/apmedia link slot:LeavePlex`:
      "🔗 Linked `LeavePlex` on watch #L." with the 📌 line, and the welcome posts.

**Waiting-on marks** (while every item of Finder's is still out)

- [ ] `/apmedia switch name:waiting on:True slot:LeavePlex`: "Waiting-on marks are on for
      `LeavePlex`: they show in your private list and status once the room answers." The bot log
      gets one `Plex Media: scouted <n> locations of LeavePlex (kept in memory only).` line, and the
      server window shows nothing of it.
- [ ] `/apmedia list slot:LeavePlex` puts " · 🔑 1 key item for `Finder`" (or "N key items") on
      exactly the open titles that the spoiler log shows holding an item of Finder's at a location
      not earned yet, and on no other row; `/apmedia list show:locked slot:LeavePlex` shows none.
      `/apmedia status slot:LeavePlex` adds "> 🔑 Other players wait on <k> of your open titles: <n>
      key items for `Finder`." In a channel, `!apmedia list LeavePlex` shows no mark.
- [ ] The day's `data/logs/commands-<date>.jsonl` (or `npm run logs -- --raw`) holds
      `[waiting-on marks not logged]` where those two slash replies showed a mark, and no line that
      shows one.
- [ ] `!restart`: no second `scouted` line. Stop and start the bot: one more, once LeavePlex has
      reconnected.

**Collects**

- [ ] In the server window, `/collect Finder`: it checks exactly the LeavePlex locations the
      spoiler log shows holding an item of Finder's. `/apmedia list slot:LeavePlex` shows
      " · collected, <n> checkpoints left" on an open title whose watch location held one, its
      first line ends "; <k> checked by another player's collect", and the 🔑 marks are gone, since
      nothing of Finder's is left in LeavePlex's world. When the spoiler log has a title every
      location of which held an item of Finder's, `/apmedia list show:done slot:LeavePlex` shows it
      with " · collected" alone.
- [ ] `/apmedia status slot:LeavePlex`: the counts line has "goal: finish 6 (<n> so far)" while a
      collected title still has checkpoints left, and has "<n> of them by another player's collect"
      after the done count while one has none.
      `/apmedia progress title:<a collected title> slot:LeavePlex` has " · collected" on its first
      line and "> Another player's collect checked it; <n> checkpoints are left to earn."
- [ ] `/apmedia progress title:<D> slot:LeavePlex` reads "> Nothing heard yet.", never "Heard
      through …": D's checkpoint that another player's collect checked stands for nothing heard.
- [ ] `/apmedia switch name:played on:True slot:LeavePlex`: "The goal of `LeavePlex` now counts only
      titles it earned itself." A title the collect checked whole, if the seed has one, moves out of
      done, and status's counts line reads "goal: finish 6 without collected titles". Turn it off
      again (`/apmedia switch name:played on:False slot:LeavePlex`) before the leave.

**The polite exit**

- [ ] **1.** **Friend.** `/apmedia leave slot:LeavePlex`: "⛔ Only the bot owner can give up a
      slot.", with no buttons.
- [ ] **2.** `/apmedia leave slot:LeavePlex`: "🚪 Give up `LeavePlex`? The bot then sends its open
      titles' checks itself, one title every 15 minutes: …", ending with the open count, as in "Open
      now: 3 titles (24 checks), about 30 minutes at this pace.", over **Give it up** and
      **Cancel**. **Cancel**: "Nothing changed.", and nothing reaches the server window.
- [ ] **3.** In the spoiler log, pick an item of LeavePlex's own that its world still holds at a
      location of a title `/apmedia list slot:LeavePlex` shows as ready: one with a single placement
      and no trap, such as a title's unlock or the Fast Forward (the collect has checked every
      location that held an item of Finder's). In the server window `/hint LeavePlex <that item>`.
      Then `/apmedia leave slot:LeavePlex` and **Give it up**: "🚪 `LeavePlex` is leaving: the first
      title goes out within a minute.", the channel's "🚪 `LeavePlex` is leaving the seed: …", and in
      the server window `Notice (all): LeavePlex: Leaving this seed: …`, the room's one chat line
      (with the relay's chat filter on, the line reaches Discord once). Within a minute every check
      of the hinted title goes out, with no ✅ line.
- [ ] **4.** `/apmedia leave slot:LeavePlex` again: "🚪 `LeavePlex` started leaving <when>: 1 title
      (<m> checks) sent, <k> open titles to go, the next <about 15 minutes on>.", over **Stop
      leaving**. That title comes then, and `/apmedia status slot:LeavePlex` has "> 🚪 Started
      leaving <when>: 2 titles (<m> checks) sent by the bot."
- [ ] **5.** Stop and start the bot: the server window shows no second chat line, the next title
      comes on time, and the **Stop leaving** button from before the stop answers "This question has
      expired: `/apmedia leave` asks again."
- [ ] **6.** `/apmedia leave slot:LeavePlex`, then **Stop leaving**: "🚪 `LeavePlex` is staying: the
      bot stops sending its titles itself.", the channel's "🚪 `LeavePlex` stopped leaving after <n>
      titles (<m> checks).", and nothing goes for 15 minutes.
- [ ] **7.** **Give it up** again (a new leave, with its own chat line) and let it run until the
      channel has "🚪 `LeavePlex` has sent every open title; the rest go out as items open them." In
      the server window `/send LeavePlex <U1's unlock>`: U1 opens, and its checks go at the next
      minute, with no line.
- [ ] **8.** `/apmedia unlink slot:LeavePlex` while it leaves (**Unlink and drop** if it asks): the
      reply ends "Its polite exit stops with it.", and the channel's stop line posts.
- [ ] **9.** `/apmedia link slot:LeavePlex` again. `/apmedia list show:locked slot:LeavePlex` still
      lists U2 (with none, every title was finished before this step and the goal went out with
      `played` off: generate again). `/apmedia switch name:played on:True slot:LeavePlex`, then
      `/apmedia leave slot:LeavePlex` and **Give it up**. In the server window `/collect LeavePlex`,
      never `/release`, which would send the goal by the released rule instead: the window shows
      `Notice (all): LeavePlex (Team #1) has completed their goal.`, then a Collect and a Release
      line for LeavePlex from the room's own auto modes, and at the next minute the channel has "🚪
      `LeavePlex` has left the seed: every title on its list is checked (the bot sent <n> titles)."
- [ ] **10.** The room released LeavePlex (step 9's Release line), and its watch heard it:
      `/apmedia list show:done slot:LeavePlex` lists U2 with no " · collected", no row has one, and
      its first line has no "checked by another player's collect".
      `/apmedia switch name:played on:False slot:LeavePlex`: "The goal of `LeavePlex` counts every
      finished title again, collected ones too." Then
      `/apmedia switch name:played on:True slot:LeavePlex`: "The goal of `LeavePlex` now counts only
      titles it earned itself. The room released it, so the goal still counts every finished title."
- [ ] `/apmedia unlink slot:LeavePlex` (**Unlink and drop** if it asks), `!ap unwatch L`, and close
      the server window.

**Plex playlists**

Any slot of yours on Plex account 1 will do, in any seed, with an open movie or episode and an open
album or playlist part. The steps finish three titles and spend a Wild Ticket, so a throwaway list
keeps a live seed as it was: `/apmedia yaml name:ListsPlex preset:mixed unwatched:False`, generated
beside `Finder` in a folder of its own and hosted as above (its watch is P below), and linked to
you, with `/send ListsPlex Wild Ticket` in its server window for the ticket. <slot> below is that
slot.

- [ ] Count your Plex playlists in Plex HTPC. `/apmedia switch name:playlists on:True slot:<slot>`:
      "Plex playlists are on for `<slot>`: `<slot> Watch` and `<slot> Listen` follow its open titles
      in your Plex account, each once it has something in it." The bot syncs 10 s later: within
      about a minute Plex HTPC shows both and Plexamp shows `<slot> Listen` (Plexamp lists music
      playlists only, and `<slot> Watch` is a video one). `<slot> Watch` holds the open movies and
      episodes in list order, and `<slot> Listen` the tracks of the open albums and parts that still
      earn. `/apmedia status slot:<slot>` has "> Plex playlists: `<slot> Watch` (<n> titles) and
      `<slot> Listen` (<m> songs), updated <when>." and no failed or OWN_CHECK line: the POST's JSON
      body carried the new rating key, and GET `/playlists/{id}` gave a `smart`, `playlistType` and
      `title` the self-check takes. `npm run logs -- --raw` has an `apmedia-lists` event with
      `outcome` `synced`.
- [ ] Finish an open movie (`/apmedia check title:<it>`): within 3 to 4 minutes it leaves
      `<slot> Watch`.
- [ ] `/apmedia redeem title:<a locked movie>`: within 3 to 4 minutes it joins `<slot> Watch` at its
      place in list order, and every title there is in list order, each once. An addition clears the
      playlist and fills it again, so the DELETE `/playlists/{id}/items` clear, or the deletes item
      by item after Plex refused it, worked.
- [ ] In Plex, rename `<slot> Watch`, then finish another open title: within 3 to 4 minutes a new
      `<slot> Watch` is made, and the renamed one is left as it was.
- [ ] In Plex, delete `<slot> Listen`, then finish another open title: within 3 to 4 minutes
      `<slot> Listen` is made again.
- [ ] `/apmedia switch name:playlists on:False slot:<slot>`: "Plex playlists are off for `<slot>`:
      the bot deletes the ones it made that still carry their names." Exactly `<slot> Watch` and
      `<slot> Listen` go, and the renamed one stays. `/apmedia status slot:<slot>` then has no Plex
      playlists line, and the bot log no `could not delete` or `could not be deleted` line.
- [ ] Switch it on again, and once both are back, `/apmedia unlink slot:<slot>` (**Unlink and drop**
      if it asks): the reply ends "Its Plex playlists go with it.", and both go from Plex. Delete
      the renamed playlist by hand.
- [ ] What Plex answers to a playlist create or update holding the rating key of a title it does not
      have was probed on the owner's server on 2026-11-26: a 200, with that title left out of the
      playlist, which the bot's read-back then puts in its skip list. The bot's handling of such a
      title, and the `addedAt` of a playlist whose create the bot lost, stay offline only (README's
      "Tested offline only" bullet): one needs a title deleted from the library, the other a lost
      create.

**Cleanup**

- [ ] `!ap unwatch P`, close the server window, and delete both seeds' folders.

---

## Phase 21: `!ap trackerhide` and the Divinity tracker (live)

Built on 2026-11-29 and reworked the same day after review (the first build took the `!ap next`
worker, wrote the key from each watch of a room separately, and counted a forgeable status key as a
goal), then again on 2026-12-01, when one watch came to keep each list. Tested offline: 59 checks in
`archipelagoTrackerHide.test.js`, `archipelagoTrackerHideRoom.test.js` and
`archipelagoTrackerHideConfig.test.js`, the one-shot read on the real worker in
`archipelagoLogicHide.test.js`, and 92 of 92 mutants caught. Then run outside the bot against a
local Archipelago 0.6.8 server on the pack's two-slot test seed. The bot's monitor wrote
`plexbot_finished_0_1` 0.9 s after connecting, with 0 of 5,647 locations listed and no logic worker
started. A real `/release TestOther` rewrote it with 153, which the pack's `tools/relay-client.mjs`
listed too, entry for entry. After `/release TestDOS2` as well it listed all 5,647, and the
reference writer took the logged `1, 2` pasted as it stands. A fresh start rewrote it from the
stored releases, and turning it off cleared it, confirmed by the server. The same run on 2026-12-01,
against the build where one watch keeps each list, gave the same 153 and 5,647 lists, identical to
the reference writer's and to the first run's, the rewrite after a restart and the confirmed clear.
Nothing here has run in the bot, in Discord, on archipelago.gg, or with PopTracker reading a value
the bot wrote. The room is the 35-slot one (seed 22585070207533418417), the configured room, watch
#0, and the slot ZackLL1Divinity, which has to be claimed there by the account you test with. The
bot runs other watches too, so every step names watch 0. Watch the bot log
(`data/logs/bot-<date>.log`) for `[AP:Configured room]` lines. The room is watched once, by its
room URL, which keeps clear of the known limits ARCHITECTURE.md lists under "A tracker's list of
checks for finished slots".

**Turning it on**

- [ ] `/ap trackerhide slot: ZackLL1Divinity id: 0`: "🗺️ `ZackLL1Divinity`: the bot keeps no list
      for your tracker." and the command that starts one.
- [ ] `/ap trackerhide slot: ZackLL1Divinity enabled: True id: 0`: within about 10 seconds the
      reply ends
      "Anyone connected to the room can read that list. It lists N of its 5,647 checks, for K
      finished slots so far." The bot log has `tracker key for ZackLL1Divinity: N of 5647 locations
      hold items only for the K finished slot(s): <numbers>`, and no new `starting the logic
      worker` line. Note N and the numbers.
- [ ] Run `/ap next id: 0` straight after: it answers as before, with no "Loading this seed's logic"
      step if the worker was ready, since the list is read without it.
- [ ] `/ap trackerhide slot: ZackLL1Divinity id: 0` again: "(N of its 5,647 checks, for K
      finished slots, written <time>)", with the same N and K, and the time in your own clock.
- [ ] From the pack's folder, `node tools/relay-client.mjs --server archipelago.gg:<port from the
      room page> --slot ZackLL1Divinity --finished <the numbers, pasted as the log has them>
      --dry-run` prints `N of 5647 locations hold items only for finished slots`, the bot's N.
- [ ] PopTracker with the DOS2 pack 0.1.0, debug on, connected to the room as ZackLL1Divinity: its
      `log.txt` has `[dos2] relay: N checks listed for finished slots; H unchecked hidden, U
      unchecked still useful`, with the bot's N, and the two counters under "Bot relay and map
      filters" are lit with H and U.

**Kept current**

- [ ] Stop and start the bot. Within about a minute of `connected to`, the `tracker key for
      ZackLL1Divinity` line again with the same N, and PopTracker, left open, logs the same N.
- [ ] `data/archipelago_watches.json` now has a `"configRoom"` line naming the room
      (`room:archipelago.gg/room/...`), and the start's `configured room watching` line in the
      bot log says nothing of "another room than when it last ran".
- [ ] When a slot of the room is released, a new `tracker key` line with one more finished slot,
      and PopTracker's hidden counter moves without a reconnect. A goal adds a slot too, though in
      this seed its items are collected the moment it goals, so H barely moves.

**Who can, and turning it off**

- [ ] A second account runs `/ap trackerhide slot: ZackLL1Divinity enabled: True id: 0`: a 🔒
      reply naming you as the slot's claimant, and the bot log has no new line.
- [ ] `/ap trackerhide slot: <a slot of yours in another game> enabled: True id: 0`: "`<slot>`
      plays <game>. Only the Divinity Original Sin 2 tracker pack reads this list."
- [ ] `!ap trackerhide 0 ZackLL1Divinity yes`: "Nobody has claimed `ZackLL1Divinity yes` on
      watch #0", and nothing changes; only `on` and `off` switch it.
- [ ] `/ap trackerhide slot: ZackLL1Divinity enabled: False id: 0`: "...clears it from the room. Your
      tracker shows every check again." The bot log has `clearing the tracker key for slot <n>`,
      PopTracker logs `[dos2] relay: ignored (no value)` and greys out both counters, and
      `data/archipelago_trackerhide.json` no longer lists the slot.

---

## Phase 22: Plex Media DeathLink, TrapLink and Plex control (live)

The bot of 2026-12-08 makes a Plex Media slot one of the room's DeathLink games, with its
`deathlink` switch: it sends a death when its player walks out of a list movie or episode on Plex,
or loses a list song in the bot's voice channel to a person's skip or stop or to a disconnect, and a
death from the room makes the bot leave the voice channel where the slot's player listens. The
`traplink` switch sends the slot's traps to the room's TrapLink games and brings theirs in, a freeze
trap as Buffering. The `control` and `stops` switches let traps and deaths reach the slot's own Plex
player, the bot's first commands to Plex players. It is tested offline only: the game's own files
(`test/apMediaWalkout.test.js`, `test/apMediaVoiceDeath.test.js`, `test/apMediaDeathIn.test.js`,
`test/apMediaTrapLink.test.js`, `test/apMediaPlexControlGame.test.js`, 120 tests), the real
`app/bot.js` over a FakePlayer whose connection closes as `@discordjs/voice`'s does (15 tests in
`test/apMediaTrackHeard.test.js`), the real game client against a stand-in room that routes `Bounce`
as MultiServer 0.6.8 does, three end-to-end files across them (35 tests,
`test/apMediaW4FixesE2E.test.js` among them, which tests the final review's fixes and the follow-ups
where the pieces meet), the Plex control module against a fake Plex server whose players take or
ignore its commands (43 tests), and the bot's quit in a process of its own against a stand-in Plex
on this PC (`test/quitExit.test.js`, which checks that it exits with 0 three times; with the quit's
500 ms wait it passed 25 runs of 25 alone on 2026-12-09, after 2 quits of 438 had aborted at 100 ms,
and it has not yet run under the full suite at 500 ms). The full suite passed 4,089 of 4,089 tests
in 203 files once the final review's fixes were in, and the 27 tests the owner's five follow-ups
added on 2026-12-09, and the 12 his next three changes added that day, pass file by file.
What MultiServer 0.6.8 and its stock clients do with a tag change, a bounce, a death and a trap name
was read from the frozen install's own code. **Nothing below has met a live room, Plex player, voice
channel or another DeathLink or TrapLink game yet.**

**The Plex control steps come first**, before any step relies on a Plex stop or pause: which apps
take the bot's commands, and the names Plex reports for them, are what this phase settles. Note each
app's answers as you go; `control`'s own help names the apps the bot sends commands to, and the
owner narrows it to the ones that took them.

Known, and no bug when seen: a title paused when its Plex session ends sends no death, however short
the pause, until the pause drop below is measured; the LG and Samsung apps get the bot's commands
only while their version reads 5.94, and the Android TV app, Plex Web and Plexamp never do, so their
traps go to the bot's voice instead; someone who resumes during a trap's Plex pause and pauses again
before its end is resumed at the end; a received death's voice part waits for Plex's answer to its
stop or pause, up to about 24 seconds; Super Mario World drops Rewind's and Slow Motion's TrapLink
names (Teleport Trap, Slow Trap) without a word.

You need world 0.4.1 installed on this PC (Phase 17's apworld steps), `homeOwnerToken` set in
`config/plex.js`, Plex Pass on your Plex account (Plex refuses a stream stop without it), a voice
channel, `audiobooksEnabled` on with an audiobook in the catalog, and these Plex apps signed in to
your own account (account 1): Plex HTPC on this PC, Plex Web in a browser, Plexamp, the LG TV's app
and the Android TV's app. The room needs one more game whose client runs DeathLink and TrapLink,
played by you or a friend: the stock Text Client cannot (it connects TextOnly, with no command that
adds DeathLink), and ChecksFinder 0.6.8 has no DeathLink. Super Mario World through SNIClient takes
both, with DeathLink and TrapLink turned on for its slot. `<Other>` below is that game's slot. Use a
room of its own: every death the slot sends reaches every DeathLink game in the room.

**Reading Plex's session list.** The steps compare what the bot does with what Plex reports. From
the bot's folder, in PowerShell, this prints one line per stream Plex is playing, with the player's
app, version and machineIdentifier, read with the token in `config/plex.js` and never printing it:

```
node -e "require('./helpers/apMediaPlex.js').createPms().sessions().then((rows) => { for (const r of rows) { const p = r.Player || {}; console.log([r.type, r.title, p.title, p.product, p.version, p.machineIdentifier, p.state, p.local, r.Session ? 'Session' : 'no Session'].join(' | ')); } })"
```

**The list and the room**

- [ ] `/apmedia yaml name:LinkPlex preset:none movies:4 playlist:<a music playlist of 10 songs or more> unwatched:False`.
      Put `LinkPlex.yaml` and `<Other>`'s YAML in a folder of their own, generate it
      (`ArchipelagoGenerate.exe --player_files_path <folder>`) and host it on this PC
      (`ArchipelagoServer.exe --port 38281 <its AP_*.zip>`), or upload it to archipelago.gg, where
      the room page's command box stands in for the server window in every step below.
- [ ] `!ap watch localhost:38281 <Other>` (or the room's URL; its id is W below), then
      `/apmedia link slot:LinkPlex`: the welcome posts. `/apmedia list slot:LinkPlex` shows what is
      open; spend the Wild Tickets (`/apmedia redeem`) so that at least two movies of 30 minutes or
      more and one playlist part are open, leaving another part locked.
- [ ] `/apmedia switch slot:LinkPlex`: the list ends with `deathlink`, `traplink`, `control` and
      `stops`, all off (no seed of world 0.4.1 or older sets them).
      `/apmedia switch name:control slot:LinkPlex` shows Plex control's help, with a warning only
      while `apMediaPlexControl` is false or `apMediaVoiceTraps` is off (neither should hold here).

**Plex control: who is touched**

- [ ] Play each app once (a movie on the HTPC, Plex Web, the LG and the Android TV, a song in
      Plexamp) and run the session list: note each line's app (`Player.product`), its version, its
      machineIdentifier, and whether it reads `true` for local. The bot sends commands to
      `Plex HTPC`, `Plex for Roku`, `Plex for Xbox*` and `Plex for LG` or `Plex for Samsung` at
      version 5.94, and only to a local player: note any app whose name or version differs from
      those.
- [ ] `/apmedia switch name:control on:True slot:LinkPlex`: "Plex control is on for `LinkPlex`."
      Then `name:stops`: "Plex stops are on for `LinkPlex`." (With `homeOwnerToken` blank either
      answers "Plex control needs `homeOwnerToken` in config/plex.js." and changes nothing.)
- [ ] With `apMediaPlexOwnPlayers` still empty, play the open movie on the HTPC, stay out of voice,
      and in the server window `/send LinkPlex Commercial Break`: "🎬 `LinkPlex` got Commercial Break
      from `Archipelago`: it hits during their next listen through the bot or their next Plex play,
      within 12 hours.", and the HTPC plays on: **nothing on account 1 is touched while the list is
      empty**, and `data/logs/commands-<date>.jsonl` holds no `apmedia-plex` row.
- [ ] Stop the bot, add
      `"apMediaPlexOwnPlayers": ["<HTPC's id>", "<Plex Web's id>", "<Plexamp's id>", "<LG's id>"]`
      to `data/config.overrides.json` (the Android TV left out for now), and start the bot. With the
      movie playing on the HTPC, the waiting Commercial Break hits within a minute: "🎬 `LinkPlex`
      got Commercial Break from `Archipelago`: the Plex player pauses for 30 seconds", the HTPC
      pauses, and 30 seconds later it plays again with "🎬 `LinkPlex`: Commercial Break is over, the
      Plex player plays again." The command log has an `apmedia-plex` row with `action`
      `commercial_break`, `product` `Plex HTPC` and `outcome` `applied`. If it reads `busy` or the
      HTPC never paused, the HTPC did not take the command: note it.

**Plex control: traps and stops on the HTPC**

- [ ] With the movie past its 15th minute, `/send LinkPlex Intermission`: "…: the Plex player pauses
      for 60 seconds". Within those 60 seconds, `/send LinkPlex Remote Control`: "📺 `LinkPlex`:
      Remote Control ended Intermission.", and the HTPC plays at once.
- [ ] `/send LinkPlex Intermission` again, then within its 60 seconds
      `/send LinkPlex Remote Control`, and the moment the HTPC plays, pause it by hand, so that the
      bot reads its resume as not taken. About 8 seconds after the Remote Control, "📺 `LinkPlex`:
      Remote Control ended Intermission." posts all the same. Leave the HTPC alone from then on: at
      the Intermission's own end, 60 seconds after it hit (or 5 seconds after that line, once that
      end has passed), the HTPC plays again, and "🎬 `LinkPlex`: Intermission is over, the Plex
      player plays again." follows. The Remote Control's line about 3 seconds after it means Plex
      saw the HTPC playing before your pause: send another Intermission and Remote Control, and
      pause sooner.
- [ ] `/send LinkPlex Commercial Break`, and resume the HTPC by hand within the 30 seconds: at its
      end "🎬 `LinkPlex`: Commercial Break is over, someone resumed the Plex player early."
- [ ] Pause the HTPC by hand, then `/send LinkPlex Rewind`: it waits with the "…or their next Plex
      play, within 12 hours." line, and goes back 5 minutes within a minute of your resume.
- [ ] `/send LinkPlex Rewind`: "…: the Plex player goes back 5 minutes", and the HTPC's position
      goes back 5 minutes. Then `/send LinkPlex Shuffle Mode`: "…: the Plex player jumps back to
      <m:ss>", a point at least a minute earlier, never later. A Rewind under 5 minutes in, or a
      Shuffle Mode under 2, posts "…: the Plex player goes back to the start" instead.
- [ ] With the movie playing, `/send LinkPlex Rights Expired`: the ⛔ hold line, then within a few
      seconds the HTPC's stream ends, its screen showing "Your rights to <movie> expired.", and "⛔
      `LinkPlex`: the Plex stream of **<movie>** stopped: its rights expired." The `apmedia-plex`
      row reads `action` `stop`, `outcome` `stopped`. "… could not be stopped (HTTP_401)." with a
      bot-log warning naming Plex Pass means Plex refused the stop: the bot then stops through the
      player's remote control alone until it restarts.
- [ ] Play the other open movie on the HTPC for a minute, then type `/send LinkPlex Rights Expired`
      in the server window without sending it, switch the HTPC to a movie that is not on the list,
      and send it at once, within 10 seconds of the switch: the ⛔ hold line comes, the new movie
      plays on, and no line about a Plex stream follows. The new `apmedia-plex` row reads `action`
      `stop`, `outcome` `failed` and `code` `MOVED` (or `GONE` when Plex gave the new movie a
      session of its own): the bot read Plex's session list before its stop and sent nothing. No new
      `apmedia-plex` row means the bot read Plex after the switch (it reads every 15 seconds), so
      the Rights Expired found no stream to stop: play the list movie for a minute again and repeat
      it quicker. Stop the HTPC afterwards.

**Plex control: the other apps**

- [ ] **Plex Web.** Play the movie in Plex Web and `/send LinkPlex Commercial Break`: Plex Web is
      never sent a command, so the trap waits with the Plex play line; join the voice channel and
      play a song through the bot, and it acts on the bot's music instead (a clip, or a 30-second
      pause). `/send LinkPlex Rights Expired` with Plex Web playing: the stream still stops, through
      Plex's own stop, with the stopped line.
- [ ] **Plexamp.** Play a song of the open playlist part in Plexamp and
      `/send LinkPlex Rights Expired`: note whether Plexamp's stream stops (the line says stopped or
      "could not be stopped (`<code>`)"); a stop is reported not to reach Plexamp. No line at all,
      with an `apmedia-plex` row reading `GONE` or `MOVED`, means the song had ended or Plexamp had
      gone on to the next one before the stop: send it again early in a song. `MOVED` while Plexamp
      jumped to the next song as you sent it means Plex's stop went out and Plexamp went on with the
      next song, which the bot still counts as its own stop: note that.
- [ ] **The LG.** Note the app's version from the session list. Play the movie on the LG and `/send`
      a Commercial Break, a Rewind and, with the movie playing, a Rights Expired. At version 5.94
      the pause and the seek reach the TV; at any other version they wait for the bot's voice, as on
      Plex Web, and the stop still comes through Plex. Note what the TV did, with its version.
- [ ] **The Android TV.** Play the movie there and `/send LinkPlex Rights Expired`: the TV is not in
      `apMediaPlexOwnPlayers`, so it plays on and no `apmedia-plex` row is added. Add its
      machineIdentifier, stop and start the bot, and send it again: note whether the stream stops (a
      stop is reported not to reach the Android apps). A Commercial Break there waits for the bot's
      voice.
- [ ] `npm run logs -- --raw` (or the day's `data/logs/commands-<date>.jsonl`): each step above has
      its `apmedia-plex` row, `product` the app's name as Plex gave it. Note which apps answered
      `applied`, `stopped` or `paused`.
- [ ] Clear the traps the LG and the Android TV left waiting, which would otherwise hit the HTPC's
      movie in the steps below. `/apmedia status slot:LinkPlex` lists them after "🎬 Waiting for a
      listen through the bot:", and each title a Rights Expired of the steps above still holds (for
      45 minutes) on a "⛔ Rights expired until …" line. `/send LinkPlex Remote Control` once for
      each ⛔ line and once for each trap: the first ones end the holds, "📺 `LinkPlex`: Remote
      Control ended Rights Expired on **<title>**." (", <n> checks sent" before the full stop when
      the hold held some), and the rest block the traps, "📺 `LinkPlex`: Remote Control blocked
      <trap> from `Archipelago`." Check that the status then lists neither, and no Remote Controls
      on hand. If one is left on hand (a hold ran out in between), spend it:
      `/send LinkPlex Commercial Break` answers "📺 `LinkPlex`: Remote Control blocked Commercial
      Break from `Archipelago`."

**How soon Plex drops a paused session**

- [ ] On each household player in turn (the HTPC, the LG, the Android TV and Plex Web), start a
      movie, pause it, and run the session list every minute or so for 20 minutes: note when its
      line leaves the list, or that it stayed. The shortest of those times decides whether a title
      paused for a moment before its session ended may one day send a walk-out's death; until then
      it never does.

**DeathLink: a walk-out**

- [ ] `/apmedia switch name:deathlink on:True slot:LinkPlex`: "DeathLink is on for `LinkPlex`." In
      the server window, `/status DeathLink` counts LinkPlex's connection among those tagged
      DeathLink, and the other game's client shows LinkPlex changing its tags; the watch's relay
      shows nothing of it. `!ap filter W deaths on`: the watch reconnects with the DeathLink tag.
- [ ] Play an open movie on the HTPC for at least 8 minutes, then stop it with its stop button while
      it plays, before 90% and before its credits. Ten minutes later: "💀 `LinkPlex` walked out of
      **<movie>** and sent a DeathLink.", and `<Other>`'s player dies (its client logs "DeathLink:
      LinkPlex walked out of <movie> at <time>."). The watch's relay posts no 💀 line for it, since
      LinkPlex is linked on that watch and its lines are on. The command log has `apmedia-walkout`
      `armed`, then `sent`, and `apmedia-death` with `direction` `out` and `what` `walkout`. A
      walk-out row reading `still` means the HTPC reported the stream paused at the bot's last look
      before it ended: note it with the pause drop above.
- [ ] Play it again for 8 minutes, stop it, and play it again within 10 minutes: no line; the
      walk-out row reads `resumed`.

**DeathLink: a song lost in voice**

- [ ] At least 5 minutes after the walk-out's death (a slot sends one every 5 minutes at most): join
      the voice channel, queue a song of the open playlist part and then a song on no list, and
      `!skip` the first after about 30 seconds: "💀 `LinkPlex` lost **<song>** to a skip in voice and
      sent a DeathLink.", `<Other>`'s player dies (its client logs "DeathLink: LinkPlex lost <song>
      to a skip at 0:30."), and the next song plays. The command log has `apmedia-voicecut` `sent`
      and `apmedia-death` `out` with `what` `skip`.
- [ ] 5 minutes later, with a list song playing again, the now-playing card's Stop: "💀 `LinkPlex`
      lost **<song>** to a stop in voice and sent a DeathLink."
- [ ] 5 minutes after that, with a list song playing and another queued behind it, disconnect the
      bot from the channel by hand (right-click it in the voice channel, Disconnect): "💀 `LinkPlex`
      lost **<song>** when the bot was disconnected from voice, and sent a DeathLink.", and the bot
      rejoins your channel for the next song. Turn `voiceHealthEnabled` on in `/config` before this
      step if the voice socket's own connection line is wanted too. In the command log, the
      `voice-close` row reads `reason` `WebSocketClose`, `closeCode` `4014` and `cut` `kick`. Its
      `botChannelId` says which of Discord's two reports came first: `left` means Discord reported
      the bot's channel before the connection closed, as the bot expects. The run's channel id
      there, with `cut` `none` and no 💀 line, means the close came first, and a hand disconnect then
      sends nothing; so does one logged with a `reason` other than `WebSocketClose`. Note either:
      each has a fix that waits on this step.
- [ ] At least 5 minutes after that death, with list songs playing, each of these posts no 💀 line: a
      move of the bot to another channel by hand; `!pause` on a list song, a drag of the bot to
      another channel while you stay in yours, `!resume` from the text channel and, once the bot's
      speaking ring shows in that channel, a `!skip`; a `!seek`; `!pause` and then `!stop`;
      `!pause`, a hand disconnect, then `!resume`; a song of the locked part, which the bot skips
      itself with its ⏭️ line; the queue playing to its end; and `!restart`. A move while a song
      plays can end that song, and the next song then brings the bot back to your channel, where a
      `!skip` is an ordinary skip and sends its death. The command log then has no new
      `apmedia-voicecut` row but two, each with `outcome` `paused`: the `!stop` made while paused
      and the disconnect made while paused.
- [ ] `/apmedia announce mode:off slot:LinkPlex`, then, with list songs playing, `!skip` one about
      30 seconds in: no 💀 line from the game, and the watch's relay posts the death as "💀 LinkPlex
      lost <song> to a skip at 0:30." Then `/apmedia announce mode:on slot:LinkPlex`.

**DeathLink: a death from the room**

- [ ] With the bot playing music in your channel, have `<Other>`'s player die: "💀 `LinkPlex` got a
      DeathLink from `<Other>`: the bot left voice, its queue cleared." The bot leaves, and
      `!viewqueue` is empty. The watch's relay posts the death as "💀 <Other> died", since the deaths
      filter is on and `<Other>` is no Plex Media slot of the watch. Super Mario World's deaths
      carry no cause; a game whose deaths carry one adds it in brackets after its slot ("… from
      `<Other>` (<its cause>): …"), the relay posts it as "💀 <its cause>" and the Plex screen of the
      step below shows it after a colon ("DeathLink from <Other>: <its cause>").
- [ ] Within 10 minutes of that one, another death: nothing happens, and its `apmedia-death` row
      reads `cooldown`.
- [ ] At least 10 minutes later, with your audiobook playing through the bot (`/book play`): another
      death stops it, "…: the audiobook stopped, its place kept, and the bot left voice."
      `/book play` picks it up at the saved place.
- [ ] At least 10 minutes later, with `stops` on and the open movie playing on the HTPC: a death
      stops the stream, its screen showing "DeathLink from <Other>.", and the line reads
      "…: the Plex stream of **<movie>** stopped." Turn `stops` off (`name:stops on:False`) and, 10
      minutes on, with the movie playing again: a death pauses it, "…: the Plex player paused
      **<movie>**.", and it stays paused.
- [ ] At least 10 minutes on, with nothing playing anywhere, a death: no line, and its row reads
      `nothing`.

**TrapLink**

- [ ] `/apmedia switch name:control on:False slot:LinkPlex`, so that the lines below read as
      written, then `/apmedia switch name:traplink on:True slot:LinkPlex`: "TrapLink is on for
      `LinkPlex`."
- [ ] A freeze trap from `<Other>`, by its own name: from Super Mario World an Ice Trap ("⏳
      `LinkPlex` got Buffering from `<Other>` through TrapLink (Ice Trap): the checks of its next
      credit wait 15 minutes."), from Final Fantasy VII a Frozen Trap, or from another Plex Media
      slot of the bot a Freeze Trap. Then
      `/apmedia check title:<an open movie you have not played> at:15m`: the check is held for 15
      minutes, and goes out with "⏳ `LinkPlex`: Buffering is over, 1 check sent."
- [ ] More than 5 minutes after it, a stun trap from `<Other>` (Super Mario World's Stun Trap) while
      you are out of voice and nothing of the list plays in Plex: "🎬 `LinkPlex` got Intermission
      from `<Other>` through TrapLink (Stun Trap): it hits during their next listen through the
      bot…", and it hits once you listen. Another linked trap within 5 minutes of it posts nothing,
      and its `apmedia-traplink` row reads `gap`.
- [ ] `/send LinkPlex Buffering` from the server window: LinkPlex's own Buffering takes hold, and
      `<Other>` gets it as a Freeze Trap (Super Mario World's Stun Trap); the command log has
      `apmedia-traplink` `out` with `name` `Freeze Trap` and `outcome` `sent`. A
      `/send LinkPlex Rewind` that hits while you listen goes out as Teleport Trap, which Super
      Mario World drops without a word.
- [ ] `/send LinkPlex Remote Control` until one is kept: one that finds the Buffering above still at
      work ends it ("📺 `LinkPlex`: Remote Control ended Buffering."), and the next answers "📺
      `LinkPlex` got a Remote Control from `Archipelago`: it blocks the next trap." Then, more than
      5 minutes after the last linked trap, a trap from `<Other>`: "📺 `LinkPlex`: Remote Control
      blocked <trap> from `<Other>` (TrapLink)."

**Cleanup**

- [ ] Turn the four switches off (`/apmedia switch name:<switch> on:False slot:LinkPlex`),
      `/apmedia unlink slot:LinkPlex` (**Unlink and drop** if it asks), `!ap filter W deaths off`,
      `!ap unwatch W`, and close the server window. Set `apMediaPlexOwnPlayers` to the players that
      are yours alone, such as the HTPC, and stop and start the bot.

---

## Phase 23: Plex Media world 0.4.1 on a throwaway seed (live)

World 0.4.1 (2026-12-09), the first world release of wave 5, adds two audiobook options, both off
by default. `book_series_order` gives the numbered books of one audiobook series one unlock,
`<Series>: Next Book`, whose copies open them in series order, and `book_progress` starts the
audiobooks open and opens them in stages, one more with each Book Progress item from the
multiworld. It is tested offline only: `test_pure.py` holds every list without the new options to
the plans world 0.4.0 made, the frozen Archipelago 0.6.8 generates both (scenarios J and L of
`npm run test:apworld`), `test/apMediaYaml.test.js` holds the builder, and
`test/apMediaBookSeries.test.js` and `test/apMediaBookProgress.test.js` play both through the real
game against the stand-in room. Scenarios J and L also run the `!ap next` worker on one seed each,
and it verifies every slot. On L's seed, with no Book Progress, a list of two audiobooks in 3
stages has only their stage 1 checkpoints in logic, and after one, their stage 2 checkpoints as
well. **Nothing below has met a live room yet.** Real book lists wait until this phase passes. Its
install, lists and seed steps test the world's side; a finding in the later steps that touches only
the bot may ride a later deploy.

Like Phases 18 to 20, this phase is written for a room hosted on this PC, whose
`ArchipelagoServer.exe` window takes `/send`; on archipelago.gg the room page's command box takes
it instead, and an upload there is the owner's call. On a room hosted on this PC, `!ap next`
answers that it needs a watch made from a room URL, so the seed step's copies into
`C:\ProgramData\Archipelago\Players` and the Book Progress steps' `!ap next` checks are for a room
on archipelago.gg. Keep "Announcements" at its default, "Completions and unlocks".

Known, and no bug when seen: Books2's reply warns that a seed of its list alone fails to generate,
since its book's finish waits for the last stage and its film's watch is the list's only other
place for a key item, and here Finder and Books1 hold its Book Progress, unless one sits on that
watch, which no step checks; a list row names no narration, only `<title> by <author>`; and a Book
Progress the room finds before the Book Progress steps posts its arrival line then, and Books2
starts those steps a stage further on.

Below, `<Series>` is the series the first steps pick, `<book 2>` and `<book 3>` its second and
third books as the bot names them (`<title> by <author>`), `<book>` the audiobook of 45 to 75
minutes as the bot names it and d its length, `<film A>` and `<film B>` the two short films, and W
the watch's id.

**The install, beside the running 0.4.0 seeds**

- [ ] With the 0.4.1 bot deployed, and before anything is generated with 0.4.1: copy
      `C:\ProgramData\Archipelago\custom_worlds\plex_media.apworld` (world 0.4.0) aside. For each
      watched room whose seed holds a Plex Media slot, note the bot log's line for the logic worker
      after `starting the logic worker for seed <name>`. A seed the worker can rebuild, such as your
      own 6-slot one, reads `logic worker ready in N s: M/M slots verified against the multidata`.
      The 599-slot async reads `logic worker unavailable: not ready after 300 s`: the worker gave up
      on it after its 5 minutes at every start from 2026-12-07 to 2026-12-09, under world 0.4.0. The
      worker holds one seed at a time, so a seed whose room connected while another seed's worker
      was starting has no line yet: `/ap next id:<its watch id> slot:<its Plex Media slot>`, the id
      from `!ap list`, starts its worker.
- [ ] `/apmedia apworld`: "This PC has world 0.4.0 installed, and this file is 0.4.1: install it
      to bring the PC up to date." In the Archipelago Launcher choose **Install APWorld**, pick the
      attached file, and restart the Launcher. `/apmedia apworld` again: "This PC already has
      world 0.4.1 installed."
- [ ] Stop the bot (`scripts/stop-bot.ps1`) and start it again through explorer.exe: a `!restart`
      keeps the logic worker, which loaded world 0.4.0 at the deploy's boot, as Phase 19's
      older-seed step says for 0.4.0. Note each seed's line again. A seed that read ready before the
      install reads the same M/M, with no `answers sphere 1 only` line after it, and
      `/ap next id:<its watch id> slot:<its Plex Media slot>` answers from the seed's logic, its
      footer starting "In logic with the items each slot has received". **If a slot of such a seed
      falls to sphere 1**, put the 0.4.0 file back, restart the bot the same way and stop here: the
      cause is a world bug, fixed as the next number, and that undo is safe only while no 0.4.1 seed
      exists.
- [ ] The 599-slot async reads `not ready after 300 s` again, and
      `/ap next id:<its watch id> slot:<an async Plex Media slot>` answers as it did before the
      install, without the seed's logic: "I cannot use this seed's own logic (it could not be
      loaded; the bot log says why), and I have no sphere data for it either." with an
      `extract-spheres.py` command, or each slot's `sphere 1 only` line once the bot holds sphere
      data for the seed. Asked more than 10 minutes after the last `not ready` line, it first says
      the seed's logic is loading and answers 5 minutes later, when the worker gives up again. That
      is no reason to put 0.4.0 back: the async's Plex Media list was compared before the release,
      and world 0.4.1 gives it the same plan, unit and location names, ids, groups and slot_data
      (less 0.4.1's two new keys), and the same placements on the frozen generator.
- [ ] Pick the titles: an audiobook series of 3 or 4 numbered books, none of them without a number
      and none finished by you (`!book library series:<name>` lists a series' books in series
      order with your progress); an audiobook of 45 to 75 minutes you have not finished; and two
      short films. You also need a ChecksFinder YAML named `Finder`.

**The two lists**

- [ ] `/apmedia yaml name:Books1 preset:none titles:<film A>; series: <Series> time-books:0 more:book_series_order=true starting_unlocks=2`.
      The film and the series take one starting copy each. The reply has "`<Series>`: <n> books in
      series order from Book <first>, one per unlock." after the counts (<n> the series' books,
      <first> its lowest number) and "Starts with 2 open; goal: ...". In the file, each of the
      series' entries carries `se` and `sq` and none carries `sc`, and `requires:` holds
      `Plex Media: 0.4.1`.
- [ ] `/apmedia yaml name:Books2 preset:none titles:<film B>; book: <book> time-books:10 goal-percent:100 more:book_progress=true book_stages=3`.
      Its goal then needs film B as well, which no step watches, so no Book Progress step reaches
      its goal. The reply has "Starts with 1 open, and 1 audiobook to stage 1 of 3; goal: finish 2
      of 2 (about <h> h).", "Items: 2 Book Progress, <c> snacks." (c the checkpoints of both titles:
      the book's every 10 minutes before 90% of it, the film's every 15), and two warnings: "Book
      Progress takes the place of 1 of the Wild Tickets, Fast Forwards and Remote Controls the file
      asks for." and "This list cannot hold its own 2 Book Progress before they open its audiobooks:
      Generate places them in other games' worlds, and a seed of this list alone fails to generate."
      No room warning and no "Almost everything starts open". The file's second line ends "starts
      with 1 open, and 1 audiobook to stage 1 of 3; goal: finish 2 of 2".

**The seed**

- [ ] Put `Books1.yaml`, `Books2.yaml` and `Finder.yaml` in a folder of their own. For a room on
      archipelago.gg, also put a copy of each in `C:\ProgramData\Archipelago\Players` before the
      run: the bot copies a seed's YAMLs from that folder (host.yaml's `player_files_path`) the
      first time it looks the seed up, and the `!ap next` worker rebuilds the seed from that copy,
      which needs files older than the run, as a copy keeps its write time; without them, the
      Book Progress steps' `!ap next` answers from sphere 1 only. Generate it
      (`ArchipelagoGenerate.exe --player_files_path <folder>`): no Plex Media error. The spoiler
      (`AP_*_Spoiler.txt` in the output zip) holds `<Series>: Next Book (Books1)` for each book
      past the first, Books2's two `Book Progress`, and no Box Set. Note where Books2's two Book
      Progress sit. Host it: `ArchipelagoServer.exe --port 38281 <its AP_*.zip>`, or, for a room
      on archipelago.gg, upload that zip there and open a room.
- [ ] `!ap watch localhost:38281 Finder`, or `!ap watch <the room's URL> Finder` for a room on
      archipelago.gg; its id is W below. `!ap claim W Books1` and `!ap claim W Books2`, then
      `/apmedia link slot:Books1` and `/apmedia link slot:Books2`. Books2's welcome ends "Book
      Progress: its audiobooks open in 3 stages, open to stage 1 now; each Book Progress from the
      multiworld opens the next stage of every one, 2 in all.", and its pool line starts "In its
      pool: 2 Book Progress".

**The series on Books1** (before any of Books1's checks has gone out)

- [ ] `/apmedia list show:locked slot:Books1` shows **<Series>** as a heading of its own and its
      second book as "Book 2: <book 2>" (the book's own number after Book), its row ending
      "opened by <Series>: Next Book (the 2nd)".
- [ ] `/apmedia progress title:<book 2> slot:Books1`: "It opens with the 2nd **<Series>: Next
      Book** (1 so far).", with a Wild Ticket sentence after it while Books1 holds one.
- [ ] `/send Books1 <Series>: Next Book` in the server window: `/apmedia list slot:Books1` has
      book 2 ready, and `show:locked` still has book 3.
- [ ] `/send Books1 Wild Ticket`, then `/apmedia redeem title:<book 3> slot:Books1`: "Spent a Wild
      Ticket on **<book 3>**.", the tickets left one fewer. It opens book 3 alone: with a fourth
      book, that one stays locked, and two more `/send Books1 <Series>: Next Book` open it, the
      third copy reaching book 3, open already.

**Book Progress on Books2** (before Books1's books, below)

- [ ] Read in the spoiler where Books2's two Book Progress sit, and what sits on `Watch <film B>`.
      One in a location checked already has reached Books2, its arrival line posted then, and each
      such copy starts Books2 one stage further on: the lines below shift with it. One on the finish
      of a book of Books1's series reaches Books2 only in Books1's books, below, and one on
      `Watch <film B>` never does. An item of Books1's on `Watch <film B>` makes Books2 reach its
      goal at the end of Books1's books. A checkpoint the room has checked already is never sent,
      and the counts below leave it out.
- [ ] `/apmedia status slot:Books2`: "Book Progress: 0 of 2 received; audiobooks open to stage 1 of
      3.", and no Buffering. `/apmedia list slot:Books2` shows the book's row ending
      "open to <d/3> (stage 1 of 3)", d/3 rounded down to the minute. `!ap next W Books2` answers
      "🧭 This reads the room's tracker, so it only works for a watch made from a room URL." For a
      room on archipelago.gg, it answers from the seed's logic: Books2's line has "sphere 1: <N> in
      logic", and the footer starts "In logic with the items each slot has received". It lists the
      book's checkpoints up to d/3 and none after, nor `Finish <its title>`. If the reply says to
      ask again, ask a few minutes later.
- [ ] `/apmedia check title:<book> slot:Books2 at:<the first 10-minute mark past d/3>` (20m for a
      book under an hour, else 30m): "**<book>**: 1 check sent. 1 more waits for Book Progress."
      ("2 checks sent" for a book of an hour or more), and only the checkpoints up to d/3 in the
      room log. `/apmedia progress title:<book> slot:Books2` shows "Waiting: 1 waiting for Book
      Progress." and "Open to <d/3> of <d> (stage 1 of 3); stage 2 opens with the 1st Book
      Progress."
- [ ] From the server window, `/send Books2 Book Progress`: "`Books2` got Book Progress from
      `Archipelago`: its audiobooks are open to stage 2 of 3.", then "`Books2` **<book>** open to
      stage 2 of 3, 1 check sent", and that checkpoint in the room log. For a room on
      archipelago.gg, two minutes or more after the arrival line (the room's tracker can lag the
      room by two minutes), `!ap next W Books2` lists the book's stage 2 checkpoints past the one
      just sent, and none past 2d/3, nor `Finish <its title>`.
- [ ] `/apmedia check title:<book> slot:Books2`: stage 2's other checkpoints go out, and stage 3's
      wait with the finish: "`Books2` finished **<book>**, <s> checks sent and <m> waiting for
      Book Progress: its last stage opens with the 2nd (1 so far)". The book still reads ready in
      `/apmedia list slot:Books2`, its row ending "finished, <m> checks waiting for Book
      Progress", and `/apmedia progress slot:Books2` leaves it out of its picks.
- [ ] `/send Books2 Book Progress` again: "... its audiobooks are open to the end.", then
      "`Books2` **<book>** open to the end, <m> checks sent", `Finish <its title>` in the room log,
      and the book under `/apmedia list show:done slot:Books2`. For a room on archipelago.gg, two
      minutes or more after the last of those checks, `!ap next W Books2` lists none of its
      locations. Books2 is one title short of its goal, so no goal goes out.

**Books1's books** (after Book Progress on Books2)

- [ ] `/apmedia check title:<each book of the series> slot:Books1`, in any order: each one's
      finish in the room log, with "`Books1` finished **<that book>**, 1 check sent". A finish that
      holds one of Books2's Book Progress (the spoiler read above) also posts "`Books2` got Book
      Progress from `Books1`: its audiobooks were open to the end already." The last of them reaches
      Books1's goal, and the room records it. They come after the Book Progress steps because this
      PC's host.yaml collects on a goal (`collect_mode: "auto"`), which marks as checked each
      checkpoint of Books2's audiobook that holds one of Books1's items, and would change those
      steps' counts. That collect also checks `Watch <film B>` when it holds one of Books1's items,
      which completes Books2's 2 of 2: Books2's goal goes out too, the room records it and collects
      for Books2, and each of Books2's Book Progress still in an unchecked location posts "`Books2`
      got Book Progress from `Finder`: its audiobooks were open to the end already." (`Books1` for
      one on `Watch <film A>`).

**Cleanup**

- [ ] `/apmedia unlink slot:Books1` and `/apmedia unlink slot:Books2` (**Unlink and drop** if
      either asks), `!ap unwatch W`, and close the server window. For a room on archipelago.gg,
      take the seed step's three copies out of `C:\ProgramData\Archipelago\Players`. World 0.4.1
      stays installed.

---

## Environment landmines found while reading

- **`package-lock.json` is badly stale and would break a fresh install.** It pins
  `discord.js@13.12.0` while `package.json` asks for `^14.16.0` and `14.26.4` is what's installed.
  `npm ci`, a Docker build, or a fresh clone would install v13 — where the `clientReady` event
  doesn't exist, so slash registration would never run at all, plus v13/v14 API breaks throughout.
  Worth regenerating (`rm package-lock.json && npm install`) — but see the next item first.
- **`xml2js` installed is 0.4.16 while `package.json` says `^0.6.2`.** The Plex code depends on the
  0.4.x callback API, so regenerating the lockfile will bump it and can break Plex parsing. Pin
  `"xml2js": "0.4.16"` in `package.json` before regenerating, and re-test `/diag` after.
- **`yaml` 2.9.1 went into `package-lock.json` on its own.** `npm install --package-lock-only
  --save-exact yaml@2.9.1` re-resolved the stale lockfile (`git diff --numstat` against the
  committed lock: 617 lines added, 500 removed), so only yaml's own three entries (20 lines) were
  kept and the rest of the lock is as stale as before: a full `npm install` in this checkout still
  re-resolves the whole tree, xml2js included. yaml has no dependencies, so it can go into
  `node_modules` alone: `npm pack yaml@2.9.1`, then `mkdir node_modules/yaml` and
  `tar -xzf yaml-2.9.1.tgz -C node_modules/yaml --strip-components=1`.
  Until it is there, an attached YAML gets "The bot cannot read YAML files yet: the owner has to
  install its yaml package (2.9.1).", and the tests that read a player's file fail, scenario H of
  `npm run test:apworld` among them; the rest of the bot runs without it.
- ~~Logs are console-only.~~ Fixed: `data/logs/` now holds both a console mirror and a structured
  command log, kept indefinitely. Read it with `npm run logs`.
- **2 of 122 unit tests fail on your machine** (`test/plexHome.test.js`) — they assert on a missing
  `homeOwnerToken` but read your real `config/plex.js`, where it's set. It's a test-isolation bug,
  not a bot bug, but it means `npm test` isn't currently a clean signal.
