# Plex Media

## What the game is

Plex Media turns a list of titles from a Plex server into an Archipelago slot. The list can hold
movies, TV episodes, music albums, parts of audio playlists (up to 15 songs each) and
audiobooks. Every title starts locked except a few opening ones, and the multiworld sends the
unlocks. Watching or listening sends checks.

The Plex Discord Bot builds the list, follows the playback and sends the checks. A slot is played
through that bot and the server owner's Plex server, so this world is only useful on a server that
runs it.

## Items

| Item | What it does |
|---|---|
| A title's unlock, named after the title (`The Matrix (1999)`, `Daft Punk - Discovery`, `Pride and Prejudice by Jane Austen`) | Unlocks that movie, album, playlist part or book |
| `<Show>: Next 3 Episodes` (or `Next Episode`, `Next Season`) | Unlocks the next episodes of a show, in season and episode order; a show has as many copies as it has steps |
| `<Playlist>: Next 3 Songs` (or `Next Song`), with `songs_per_unlock` above 0 | Unlocks one part of a playlist, up to that many songs: the first copy part 1, the second part 2, in the playlist's order; a playlist has as many copies as it has parts |
| `<Series>: Next Book`, with `book_series_order` on | Unlocks the next book of an audiobook series on the list, in series order (a 2.5 between 2 and 3); a series has as many copies as it has numbered books on the list, and a book of it with no number has an unlock of its own |
| Book Progress | With `book_progress` on: opens the next stage of every audiobook on the list; the list holds `book_progress_stages` less one of them, fewer when it is short of room |
| Wild Ticket | Unlocks any locked title of your choice (one step of a show, one part of a playlist) through `/apmedia redeem` |
| Fast Forward | `/apmedia ff` spends one on a title: it earns the title's next checkpoint without playing it (with `timesanity_strict` on, the 10 minutes after where you got to count as heard instead, and the checkpoints they complete are earned). Never a watch, track or finish, so the goal still needs playing. On a locked title it banks, as a watch does, or is refused under `locked_watches: ignore` |
| Remote Control | Ends the trap at work on your list when it arrives; otherwise it is kept and blocks the next trap |
| Popcorn, Nachos, Large Soda, Candy Bar, Hot Dog, Soft Pretzel, Ice Cream Sandwich | Filler: the snacks. The Snack Bar trades them for a Fast Forward or a Remote Control |
| Buffering | Trap: from your next check, the checks you earn for 15 minutes are held, then sent together. Another one adds 15 minutes, up to an hour |
| Rights Expired | Trap: for 45 minutes, what the title you are playing earns (or else the first title on your list you can play) is held, then sent |
| Commercial Break | Trap: the bot's music plays a commercial after the current track, or pauses for 30 seconds; an audiobook pauses for 30 seconds |
| Shuffle Mode | Trap: the bot's music queue is shuffled after the current track; in an audiobook it is a Rewind |
| Rewind | Trap: the bot's music starts the current track over; an audiobook jumps back 5 minutes |
| Intermission | Trap: the bot's music or your audiobook pauses for 60 seconds, then plays on |
| Slow Motion | Trap: your audiobook plays at 0.75x for 10 minutes; the bot's music pauses for 30 seconds instead |

No trap takes away an item or a check: what Buffering and Rights Expired hold is sent when they end.
Commercial Break, Shuffle Mode, Rewind, Intermission and Slow Motion need you listening through the
bot, in its voice channel while it plays music or in an audiobook of your own; until you are, the
trap waits, for up to 12 hours. The bot's owner can turn traps off, and a trap then only says so.

Through the bot, in its voice channel, a song of a playlist part still locked for someone listening
is skipped, as Locations says.

The Snack Bar (`/apmedia snackbar`) trades `snack_bar_price` snacks you have received for a Fast
Forward or a Remote Control, `snack_bar_trades` times a slot. Every snack counts the same, Popcorn
included.

## Locations

| Location | Sent when |
|---|---|
| `Watch <title>` | A movie or episode is watched to the end (Plex counts a watch at 90%) |
| `<artist> - <album> #03 <track>` | That track is played through. Tracks under 30 seconds have no location |
| `<playlist> Part 2 #01 <artist> - <song>` | That song of a playlist part is played through; the number is its place in the part |
| `Finish <book>` | The audiobook is finished |
| `<title> @ 1h30m` | Playback passes that point of the title (timesanity) |

Checkpoints stop before the last 10% of a title. By default, finishing a title also sends all of
its checkpoints, so a watch the bot could not follow live still pays out; `timesanity_strict: true`
turns that off. Under it, a checkpoint needs everything before it heard: gaps under 30 seconds are
forgiven, and in Plex, which the bot checks every 15 seconds by default, gaps up to about 50
seconds. By default checkpoints hold only filler or traps (`checkpoint_items: filler_only`), so no
one waits on another player reaching the middle of a film for a key item.

A title watched before its unlock arrives keeps its checks banked, and they are sent when the unlock
comes (`locked_watches: bank`). With `ignore`, the watch counts for nothing.

Through the bot, in its voice channel, a song of a playlist part still locked for someone listening
is skipped before it plays, unless someone there has it open on their own list, so it banks
nothing. Played in Plexamp or another Plex app, it counts as above. An album never locks a song: a
song in no locked part plays and counts as any title does.

## Goal

Finish `goal_percent` of the list (default 80%, rounded down, at least one title). The bot sends the
goal once that many titles are done. Each part of a playlist is a title, so a 60-song playlist
counts as 4 titles in parts of 15 and as 20 at 3 songs per unlock.

## Names everyone sees

Hints, the spoiler and the room show the real titles on the list. Every title on a list is visible
to the whole multiworld and to the public tracker. The slot data the bot reads, which any client
joined as your slot can fetch and archipelago.gg's tracker API serves, holds the list and its
options and names no Discord or Plex account.

Two slots that list the same title share its locations, and its unlock name when both lists open it
the same way: a show's unlock depends on `tv_unlock` and `episodes_per_unlock`, a playlist's on
`songs_per_unlock`, an audiobook's on `book_series_order`. A name that would clash with another
title, a fixed name or a group name gets a tag in brackets, such as `Halloween (2018) [2003]`. The
tag is the Plex rating key of the movie, episode or album. A show's unlock uses the show's rating
key. A playlist part uses its playlist's rating key and part number (`[2500:2]`), and an unlock that
opens a playlist part by part (`Road Trip: Next 3 Songs`) uses the playlist's rating key (`[2500]`).
An audiobook uses the bot's catalog id (`[jane-austen/emma]`), and an audiobook series' unlock uses
its first listed book's (`The Expanse: Next Book [james-s-a-corey/leviathan-wakes]`). An all-number
title such as `1917` gets `(movie)`.

World 0.3.0 added the snacks, Fast Forward, Remote Control, the traps and the item groups Snacks,
Useful and Traps to the fixed names. Of a list's names only a movie without a year can be spelled
like one, so in a seed made with 0.3.0 or later a yearless movie called Rewind is
`Rewind [<rating key>]`. Only its name changes, never its ids, and a seed made before keeps the
names it had.

World 0.4.1 added Book Progress to the fixed names and set aside six more for later versions: Film
Reel, Plex Media Unlocked Time and the location groups Easter Eggs, Reviews, Box Sets and Listening.
In a seed made with 0.4.1 or later a yearless movie called Book Progress is
`Book Progress [<rating key>]`, and one with a name set aside takes its tag the same way. A seed's
item list holds Book Progress only when one of the seed's lists holds a Book Progress.

## Options

The Archipelago Options Creator shows Plex Media's options in four groups of their own, after
Archipelago's Game Options and before its Item & Location Options. The setup guide walks through
making a YAML there.

### Your list (the bot picks the titles)

The bot reads these when `/apmedia yaml` fills in a YAML's titles. Generation ignores them: a seed
comes out the same with or without them.

| Option | In the Options Creator | Default | Values |
|---|---|---|---|
| `list_preset` | List: Preset | `movies` | `movies` (15 movies), `tv` (3 shows), `music` (10 albums), `books` (3 audiobooks), `mixed` (6 movies, 1 show, 4 albums and 1 audiobook), `none` |
| `list_movies` | List: Movies | `preset` | 0–200 |
| `list_shows` | List: Shows | `preset` | 0–50 |
| `list_albums` | List: Albums | `preset` | 0–200 |
| `list_books` | List: Audiobooks | `preset` | 0–50 |
| `list_titles` | List: Titles | empty | Titles split by `;`, at most 50 |
| `list_playlist` | List: Playlist | empty | Plex playlists by name, split by `;`, at most 10 |
| `list_collection` | List: Collection | empty | A Plex movie or TV collection, by name |
| `list_genre` | List: Genre | empty | A genre, such as `Horror` or `Jazz` |
| `list_years` | List: Years | empty | `1999` or `1990-1999` |
| `list_unwatched` | List: Unwatched Only | `true` | `true` or `false` |
| `list_max_episodes` | List: Episodes per Show | 24 | 1–500 |
| `list_label` | List: Name | empty | The list's name, up to 100 characters |
| `list_books_per_series` | List: Books per Series | 3 | 1–50 |

The four counts are totals for each kind, the titles you name included, and the bot picks the rest
at random. With `book_series_order` on, `list_books` counts the numbered books of one series as one
and every other audiobook as one: a random pick from a series brings up to `list_books_per_series`
of its books, and a series you name brings all of them. A count left at `preset` takes its number
from `list_preset`, and a kind the preset leaves out gets 0. `none` gives 0 of each, so the list
holds only what you count or name. A list that counts nothing and names nothing is refused.

In `list_titles`, `movie:`, `show:`, `album:` or `book:` in front of a title says what it is, a year
picks one film (`Halloween (2018)`), and a show takes a range of seasons (`show: Lost S1-2`).
`series: The Expanse` puts the audiobooks of that series on the list in series order, one narration
of each number, and then its books with no number. A title without `series:` never names a series,
and one whose own name starts with `series:` or another of these prefixes needs its kind in front of
it. `list_playlist` names up to 10 playlists split by `;`, as in `Road Trip; Lofi`, each by its name
or its rating key, and each goes on the list in its own order, a music playlist in parts of
`songs_per_unlock` songs, or of up to 15 while that is off. `list_genre` and `list_years` narrow
only the random picks, and audiobooks ignore `list_years`. `list_unwatched` leaves the movies and
episodes you have watched and the audiobooks you finished out of the random picks, a collection, a
video playlist, the shows you name without seasons and the series you name, and starts each show at
your first unwatched episode and each series at your first unfinished book; a show you named and
have watched to the end, or a series you named and have finished, is left out. The movies,
audiobooks and seasons you name in `list_titles` stay on the list whole. Leaving out what you
watched needs your Plex account, linked by the server owner with your consent; finished audiobooks
come from the bot's own bookmarks. `list_max_episodes` is the most episodes the bot takes from one
show, for random shows, the shows of a collection and shows named without seasons.
`list_books_per_series` is the most books one random audiobook pick takes from a series while
`book_series_order` is on; a series you name is never cut. An empty `list_label` names the list
"<your name>'s list".

These settings cannot be random, and a trigger cannot set them. A weighted setting with one choice
above 0, as every one in a file from the Launcher's Generate Template Options, is that choice.

### Unlocks and goal

| Option | Default | Range |
|---|---|---|
| `starting_unlocks` | 3 | 1–50 unlock copies to start with; a long list starts with at least one per 50 copies |
| `goal_percent` | 80 | 1–100 |
| `tv_unlock` | `episodes` | `episodes` or `season` |
| `episodes_per_unlock` | 3 | 1–12 |
| `songs_per_unlock` | `off` | 1–15: how many songs of each music playlist on the list one unlock opens, in its order; `off` (0): parts of up to 15 songs, each its own unlock |
| `locked_watches` | `bank` | `bank` or `ignore` |
| `wild_tickets` | 2 | 0–20, fewer when the list is short |
| `book_series_order` | `false` | `true`: the numbered audiobooks of one series on the list share one unlock and open in series order |
| `book_progress` | `false` | `true`: every audiobook starts open (with Book Series Order on, each series' first book) and opens in stages, one more per Book Progress found in the multiworld |
| `book_progress_stages` | `10` | 2–20 stages per audiobook, each an equal share of its running time |

The bot cuts each music playlist into parts of `songs_per_unlock` songs when it writes the list, 3 for a
list built from `/apmedia yaml`'s options alone, so a change needs the YAML attached to
`/apmedia yaml` again. It cannot be random, and a trigger cannot set it. Edited by hand in a
finished list, a lower number leaves parts longer than `songs_per_unlock`, which stops generation,
naming the player; `off` gives each part an unlock of its own, opened in any order, and a higher
number only renames the unlock.

The first copy of the unlock opens part 1, the second part 2, and so on. A Wild Ticket opens the
one part you name and leaves the copies counting from part 1, so a ticket spent on the next locked
part saves only the wait for the next copy. Through the bot, in its voice channel, the songs of a
part still locked for someone listening are skipped, as Locations says. `timesanity_albums` counts
its checkpoints inside each part, so a 10-minute part of 3 songs gets 1 checkpoint at a 5-minute
timer and none at 10. Rights Expired holds the checks of one part. A part of only songs under 30
seconds leaves the list, and the parts after it are numbered on.

A YAML without `songs_per_unlock`, such as one written for world 0.3.0, keeps its playlist in parts
of up to 15 songs, each its own unlock, and plans as it did before.

With `book_series_order` on, a series' unlock opens its numbered books one per copy, the lowest
number first; a Wild Ticket opens the one book you name and leaves the copies counting from the
first book. The bot reads each book's series and number from its audiobook catalog and writes them
on every list it builds for world 0.4.1 or later, so the option can be changed by hand in such a
list. A list built for an earlier version holds no series, so there the option changes nothing until
the list is attached to `/apmedia yaml` again, which picks its titles afresh. A book the catalog
gives no series, or a series and no number, keeps an unlock of its own.

With `book_progress` on, every audiobook on the list starts open (with `book_series_order`, the
first book of each series) and opens in `book_progress_stages` stages of equal running time. Stage 1
is open from the start, and each Book Progress, wherever in the multiworld it is found, opens the
next stage of every audiobook; a book that opens later, by its series' Next Book or a Wild Ticket,
opens to the stage the others have reached. A checkpoint sits in the stage its time falls in, one on
a seam in the earlier stage, and a book's finish needs the last stage. A checkpoint played in a
stage that is not open yet is banked and sent once its stage opens, under either `locked_watches`
setting. A Wild Ticket opens a locked audiobook, never a stage. A book finished before its last
stage opens counts toward the goal once that stage opens. Book Progress takes its room before Wild
Tickets, Fast Forwards and Remote Controls, so on a short list it takes the place of some of those,
and the bot's reply to `/apmedia yaml` says how many.

### Timesanity

| Option | Default | Range |
|---|---|---|
| `checkpoint_items` | `filler_only` | `filler_only` or `anything` |
| `timesanity_strict` | `false` | |
| `timesanity_movies` | 15 | 0–240 minutes, `off` = 0 |
| `timesanity_episodes` | 10 | 0–240 minutes |
| `timesanity_albums` | 0 | 0–240 minutes, covers each playlist part too |
| `timesanity_books` | 30 | 0–1440 minutes |

### Items and traps

| Option | Default | Range |
|---|---|---|
| `snack_variety` | `true` | `true`: filler comes as the seven snacks in turn; `false`: Popcorn only |
| `fast_forwards` | 2 | 0–10, fewer when the list is short |
| `remote_controls` | 1 | 0–10, fewer when the list is short |
| `snack_bar_trades` | 3 | 0–10 trades at the Snack Bar |
| `snack_bar_price` | 10 | 5–50 snacks a trade |
| `trap_percentage` | 0 | 0–100 percent of the filler |
| `buffering_weight` | 2 | 0–10 |
| `rights_expired_weight` | 2 | 0–10 |
| `commercial_break_weight` | 1 | 0–10 |
| `shuffle_mode_weight` | 1 | 0–10 |
| `rewind_weight` | 1 | 0–10 |
| `intermission_weight` | 1 | 0–10 |
| `slow_motion_weight` | 1 | 0–10 |

The pool holds one item for each of the list's locations, and nothing in it is left to chance.
Unlocks, Book Progress and useful items fit in the titles' own locations (the watches, tracks and
finishes), so every checkpoint keeps a snack or a trap: with `book_progress` on, Book Progress takes
that room first, then Wild Tickets, then Fast Forwards, then Remote Controls, and a short list gets
fewer than it asks for. Excluding a title's watch, finish or track gives up useful items first: an
excluded location holds only a snack or a trap, so each of your own that `exclude_locations` names
takes a place from that room, and the items that no longer fit go, Remote Controls first, then Fast
Forwards, then Wild Tickets, then Book Progress down to none; with the last Book Progress go the
audiobooks' own starting copies, and they then open whole as they unlock. The rest is filler.
`trap_percentage` of it, rounded down, becomes traps, shared among the seven by their weights (by
largest remainder, a tie going to the trap listed first), and the other slots are snacks, dealt in
turn in the order of the Items table. A list due a trap while every weight is 0 stops generation,
naming the player. These options move no id, name or location.

A YAML without these options, such as one written for world 0.2.0, gets their defaults: 2 Fast
Forwards and 1 Remote Control where the list has room for them, in places that held Popcorn before,
the other filler as the seven snacks, and no traps.

### Written by the bot

`entries` and `list_info` hold the list itself. The bot writes them; they are not meant to be edited
by hand, and the Options Creator does not show them. A YAML exported from the Options Creator has
none, and generated before the bot has filled it in, it stops with "Plex Media list of <name>: this
YAML has no titles yet. Attach it to /apmedia yaml in Discord, and the bot picks them from the Plex
library."

A list holds at most 2,000 titles, 2,000 unlock copies, 60,000 locations (shared by every Plex Media
slot of the seed) and 16 MiB of data, an id
runs to at most 1,000 characters, and longer text is cut at 1,000.

### Archipelago's own options

Plex Media ignores `start_inventory` and `item_links`, and generation logs a warning for each:
`starting_unlocks` opens the first titles, and a link stays empty.

`local_items`, `non_local_items`, `start_hints`, `exclude_locations`, `priority_locations` and
`start_location_hints` can only name `Unlock 1` to `Unlock 20000`, `Check 1` to `Check 60000`, the
other items in the Items table, the groups Snacks, Useful, Traps and Everything, and Everywhere,
which is all the Options Creator offers for them: a title gets its item and its locations only when
the seed is generated. Everything and Everywhere mean your own list's unlocks and locations. A
numbered name means the seed's unlock or location with that number, counted across every Plex
Media list in the seed: one that is not on your list is left out with a warning, and an `Unlock`
number past the seed's last unlock stops generation. Excluding a watch, finish or track of your own
list gives up useful items first, as Items and traps says.

`plando_items` reads none of those names: there, a numbered location finds nothing, which stops
generation when the block has `force: true`, and a numbered unlock is an extra copy. It takes the
names a seed gives your titles, such as `Watch Alien (1979)` for a movie's location.
