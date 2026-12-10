// helpers/apMediaContracts.js
// Names, ids, limits and data shapes shared by the Plex Media Archipelago world's modules.
//
// apworld/plex_media/constants.py mirrors the ids, names, limits, option tables and presets below, and
// apworld/plex_media/naming.py mirrors sanitizeText character for character. Ids, keys and names
// are frozen per builder version: a seed keeps crediting for as long as its room lives, so a change
// to anything an id, a key or a name is derived from ships as a new BUILDER_VERSION, never an edit.
//
// Location keys (`movie|<id>|w`, `ep|<id>|@<m>`, ...) exist only in Python. The bot never derives
// a location id: it reads every id it sends from the slot's slot_data.

const GAME = 'Plex Media';
const APWORLD_NAME = 'plex_media';
const WORLD_VERSION = '0.4.1';
const MIN_AP_VERSION = '0.6.8';
const BUILDER_VERSION = 1;
const SLOT_DATA_SCHEMA = 1;

// Item ids and location ids are separate namespaces in AP, so Popcorn and "Check 1" share BASE_ID + 1.
const BASE_ID = 1347000000;
const UNLOCK_OFFSET = 1000;
const MAX_UNLOCKS = 20000;
const MAX_CHECKS = 60000;
const IDS = Object.freeze({
	popcorn: BASE_ID + 1,
	wildTicket: BASE_ID + 2,
	fastForward: BASE_ID + 100,
	remoteControl: BASE_ID + 101,
	// World 0.4.1; BASE_ID + 102 stays free for a later release's Film Reel.
	bookProgress: BASE_ID + 103,
});

function unlockId(i) { return BASE_ID + UNLOCK_OFFSET + i; }
function checkId(j) { return BASE_ID + j; }
function unlockName(i) { return `Unlock ${i}`; }
function checkName(j) { return `Check ${j}`; }

const NAMES = Object.freeze({
	popcorn: 'Popcorn',
	wildTicket: 'Wild Ticket',
	fastForward: 'Fast Forward',
	remoteControl: 'Remote Control',
	bookProgress: 'Book Progress',
	victory: 'Victory',
	goalLocation: 'Plex Media Goal',
	// A state counter for the goal rule, never an item in the pool.
	counter: 'Plex Media Unlocked Entries',
});
// The filler in the order the pool deals it out (Popcorn alone while snack_variety is off), name to id.
const SNACKS = Object.freeze({
	Popcorn: BASE_ID + 1,
	Nachos: BASE_ID + 3,
	'Large Soda': BASE_ID + 4,
	'Candy Bar': BASE_ID + 5,
	'Hot Dog': BASE_ID + 6,
	'Soft Pretzel': BASE_ID + 7,
	'Ice Cream Sandwich': BASE_ID + 8,
});
// Keyed as slot_data's items.traps. A trap's weight is the option <key>_weight, and a tie in the trap
// split goes to the trap listed first.
const TRAPS = Object.freeze({
	buffering: Object.freeze({ name: 'Buffering', id: BASE_ID + 200 }),
	rights_expired: Object.freeze({ name: 'Rights Expired', id: BASE_ID + 201 }),
	commercial_break: Object.freeze({ name: 'Commercial Break', id: BASE_ID + 202 }),
	shuffle_mode: Object.freeze({ name: 'Shuffle Mode', id: BASE_ID + 203 }),
	rewind: Object.freeze({ name: 'Rewind', id: BASE_ID + 204 }),
	intermission: Object.freeze({ name: 'Intermission', id: BASE_ID + 205 }),
	slow_motion: Object.freeze({ name: 'Slow Motion', id: BASE_ID + 206 }),
});
const ITEM_GROUPS = Object.freeze(['Movies', 'Shows', 'Albums', 'Playlists', 'Books', 'Snacks', 'Useful', 'Traps', 'Everything']);
const LOCATION_GROUPS = Object.freeze(['Movies', 'Episodes', 'Albums', 'Playlists', 'Books', 'Checkpoints', 'Everywhere']);

// The server refuses checks and the goal from Tracker, TextOnly and HintGame clients, so the game
// client carries none of those tags. The bot tag lets the observer on the same room recognise the
// bot's own Join and Part lines and keep them out of the relay.
const BOT_GAME_TAG = 'PlexMediaBot';
const CLIENT_TAGS = Object.freeze(['AP', BOT_GAME_TAG, 'NoText']);
const ITEMS_HANDLING = 7;
const CLIENT_GOAL = 30;

const KINDS = Object.freeze(['movie', 'episode', 'album', 'mix', 'book']);
// The albums timer covers mixes too.
const TIMER_KIND = Object.freeze({ movie: 'movie', episode: 'episode', album: 'album', mix: 'album', book: 'book' });

const LIMITS = Object.freeze({
	maxEntries: 2000,
	maxCopies: 2000,
	// The world's fixed location table (MAX_CHECKS): one slot may fill it, and a seed's Plex slots share it.
	maxLocations: 60000,
	// Shorter tracks get no location: a skit or an interlude is over before anyone can count it.
	minTrackMs: 30000,
	// A checkpoint at or past 90% of the runtime would land in the credits.
	checkpointCut: 0.9,
	// Starting copies are at least ceil(copies / 50), so a long list never opens with one title.
	copiesPerStart: 50,
	mixTracks: 15,
	slotNameMax: 16,
	titleMax: 100,
	warnCopies: 600,
	warnLocations: 1500,
	warnHoursToGoal: 50,
	// A book's number in its series (sq): whole or a fraction such as 2.5, from 0 to this.
	seriesNumberMax: 9999,
});

// The YAML option table, in the order the YAML writes it. OptionList and OptionDict values
// (entries, list_info) are written after these. songs_per_unlock (world 0.4.0) must default to 0:
// a YAML without it then plans as world 0.3.0 did. Each later release appends its options in ship
// order (world 0.4.1: book_series_order, book_progress and book_progress_stages), each defaulting to
// what plans as the release before.
const OPTIONS = Object.freeze({
	starting_unlocks: Object.freeze({ type: 'range', min: 1, max: 50, default: 3 }),
	goal_percent: Object.freeze({ type: 'range', min: 1, max: 100, default: 80 }),
	tv_unlock: Object.freeze({ type: 'choice', values: Object.freeze(['episodes', 'season']), default: 'episodes' }),
	episodes_per_unlock: Object.freeze({ type: 'range', min: 1, max: 12, default: 3 }),
	locked_watches: Object.freeze({ type: 'choice', values: Object.freeze(['bank', 'ignore']), default: 'bank' }),
	checkpoint_items: Object.freeze({ type: 'choice', values: Object.freeze(['filler_only', 'anything']), default: 'filler_only' }),
	timesanity_strict: Object.freeze({ type: 'toggle', default: false }),
	timesanity_movies: Object.freeze({ type: 'range', min: 0, max: 240, default: 15 }),
	timesanity_episodes: Object.freeze({ type: 'range', min: 0, max: 240, default: 10 }),
	timesanity_albums: Object.freeze({ type: 'range', min: 0, max: 240, default: 0 }),
	timesanity_books: Object.freeze({ type: 'range', min: 0, max: 1440, default: 30 }),
	wild_tickets: Object.freeze({ type: 'range', min: 0, max: 20, default: 2 }),
	snack_variety: Object.freeze({ type: 'toggle', default: true }),
	fast_forwards: Object.freeze({ type: 'range', min: 0, max: 10, default: 2 }),
	remote_controls: Object.freeze({ type: 'range', min: 0, max: 10, default: 1 }),
	snack_bar_trades: Object.freeze({ type: 'range', min: 0, max: 10, default: 3 }),
	snack_bar_price: Object.freeze({ type: 'range', min: 5, max: 50, default: 10 }),
	trap_percentage: Object.freeze({ type: 'range', min: 0, max: 100, default: 0 }),
	buffering_weight: Object.freeze({ type: 'range', min: 0, max: 10, default: 2 }),
	rights_expired_weight: Object.freeze({ type: 'range', min: 0, max: 10, default: 2 }),
	commercial_break_weight: Object.freeze({ type: 'range', min: 0, max: 10, default: 1 }),
	shuffle_mode_weight: Object.freeze({ type: 'range', min: 0, max: 10, default: 1 }),
	rewind_weight: Object.freeze({ type: 'range', min: 0, max: 10, default: 1 }),
	intermission_weight: Object.freeze({ type: 'range', min: 0, max: 10, default: 1 }),
	slow_motion_weight: Object.freeze({ type: 'range', min: 0, max: 10, default: 1 }),
	songs_per_unlock: Object.freeze({ type: 'range', min: 0, max: LIMITS.mixTracks, default: 0 }),
	book_series_order: Object.freeze({ type: 'toggle', default: false }),
	book_progress: Object.freeze({ type: 'toggle', default: false }),
	book_progress_stages: Object.freeze({ type: 'range', min: 2, max: 20, default: 10 }),
});

// The list settings, written after OPTIONS: what /apmedia yaml picks from the Plex library when it
// fills in a YAML's titles, so a player can start the YAML in the Archipelago Options Creator.
// Generation never reads them. A count at its special value preset (-1) takes its number from
// PRESETS[list_preset], and list_preset none makes those counts 0.
const LIST_OPTIONS = Object.freeze({
	list_preset: Object.freeze({ type: 'choice', values: Object.freeze(['movies', 'tv', 'music', 'books', 'mixed', 'none']), default: 'movies' }),
	list_movies: Object.freeze({ type: 'named_range', min: 0, max: 200, special: Object.freeze({ preset: -1 }), default: 'preset' }),
	list_shows: Object.freeze({ type: 'named_range', min: 0, max: 50, special: Object.freeze({ preset: -1 }), default: 'preset' }),
	list_albums: Object.freeze({ type: 'named_range', min: 0, max: 200, special: Object.freeze({ preset: -1 }), default: 'preset' }),
	list_books: Object.freeze({ type: 'named_range', min: 0, max: 50, special: Object.freeze({ preset: -1 }), default: 'preset' }),
	list_titles: Object.freeze({ type: 'text', default: '' }),
	list_playlist: Object.freeze({ type: 'text', default: '' }),
	list_collection: Object.freeze({ type: 'text', default: '' }),
	list_genre: Object.freeze({ type: 'text', default: '' }),
	list_years: Object.freeze({ type: 'text', default: '' }),
	list_unwatched: Object.freeze({ type: 'toggle', default: true }),
	list_max_episodes: Object.freeze({ type: 'range', min: 1, max: 500, default: 24 }),
	list_label: Object.freeze({ type: 'text', default: '' }),
	list_books_per_series: Object.freeze({ type: 'range', min: 1, max: 50, default: 3 }),
});

// Each option's display_name in apworld/plex_media/options.py: the name the Options Creator shows.
const SETTING_NAMES = Object.freeze({
	starting_unlocks: 'Starting Unlocks',
	goal_percent: 'Goal Percent',
	tv_unlock: 'TV Unlock',
	episodes_per_unlock: 'Episodes per Unlock',
	songs_per_unlock: 'Songs per Unlock',
	locked_watches: 'Locked Watches',
	checkpoint_items: 'Checkpoint Items',
	timesanity_strict: 'Timesanity Strict',
	timesanity_movies: 'Timesanity: Movies',
	timesanity_episodes: 'Timesanity: Episodes',
	timesanity_albums: 'Timesanity: Albums',
	timesanity_books: 'Timesanity: Books',
	wild_tickets: 'Wild Tickets',
	snack_variety: 'Snack Variety',
	fast_forwards: 'Fast Forwards',
	remote_controls: 'Remote Controls',
	snack_bar_trades: 'Snack Bar Trades',
	snack_bar_price: 'Snack Bar Price',
	trap_percentage: 'Trap Percentage',
	buffering_weight: 'Trap Weight: Buffering',
	rights_expired_weight: 'Trap Weight: Rights Expired',
	commercial_break_weight: 'Trap Weight: Commercial Break',
	shuffle_mode_weight: 'Trap Weight: Shuffle Mode',
	rewind_weight: 'Trap Weight: Rewind',
	intermission_weight: 'Trap Weight: Intermission',
	slow_motion_weight: 'Trap Weight: Slow Motion',
	list_preset: 'List: Preset',
	list_movies: 'List: Movies',
	list_shows: 'List: Shows',
	list_albums: 'List: Albums',
	list_books: 'List: Audiobooks',
	list_titles: 'List: Titles',
	list_playlist: 'List: Playlist',
	list_collection: 'List: Collection',
	list_genre: 'List: Genre',
	list_years: 'List: Years',
	list_unwatched: 'List: Unwatched Only',
	list_max_episodes: 'List: Episodes per Show',
	list_label: 'List: Name',
	book_series_order: 'Book Series Order',
	list_books_per_series: 'List: Books per Series',
	book_progress: 'Book Progress',
	book_progress_stages: 'Book Progress Stages',
});

const PRESETS = Object.freeze({
	movies: Object.freeze({ movies: 15 }),
	tv: Object.freeze({ shows: 3 }),
	music: Object.freeze({ albums: 10 }),
	books: Object.freeze({ books: 3 }),
	mixed: Object.freeze({ movies: 6, shows: 1, albums: 4, books: 1 }),
});
const DEFAULT_PRESET = 'movies';
const COUNT_RANGES = Object.freeze({
	movies: Object.freeze({ min: 0, max: 200 }),
	shows: Object.freeze({ min: 0, max: 50 }),
	albums: Object.freeze({ min: 0, max: 200 }),
	books: Object.freeze({ min: 0, max: 50 }),
	maxEpisodes: Object.freeze({ min: 1, max: 500, default: 24 }),
	booksPerSeries: Object.freeze({ min: 1, max: 50, default: 3 }),
});

// Never an archipelago* key: archipelagoMonitor re-applies its config on every one of those.
const SETTINGS = Object.freeze({
	apMediaEnabled: Object.freeze({ default: false }),
	apMediaChannelId: Object.freeze({ default: '' }),
	apMediaHistorySeconds: Object.freeze({ default: 120, min: 30 }),
	apMediaSessionSeconds: Object.freeze({ default: 15, min: 5 }),
	apMediaVoiceCredit: Object.freeze({ default: true }),
	apMediaAnnounce: Object.freeze({ default: 'completions', values: Object.freeze(['completions', 'all', 'off']) }),
	apMediaTraps: Object.freeze({ default: true }),
	apMediaVoiceTraps: Object.freeze({ default: true }),
	apMediaTrapClips: Object.freeze({ default: '' }),
});

const STORES = Object.freeze({
	slots: Object.freeze({ file: 'data/apmedia_slots.json', env: 'PLEXBOT_APMEDIA_SLOTS_FILE' }),
	accounts: Object.freeze({ file: 'data/apmedia_accounts.json', env: 'PLEXBOT_APMEDIA_ACCOUNTS_FILE' }),
	marks: Object.freeze({ file: 'data/apmedia_marks.json', env: 'PLEXBOT_APMEDIA_MARKS_FILE' }),
	cache: Object.freeze({ dir: 'data/archipelago/apmedia', env: 'PLEXBOT_APMEDIA_CACHE_DIR' }),
	archive: Object.freeze({ file: 'data/apmedia_archive.json', env: 'PLEXBOT_APMEDIA_ARCHIVE_FILE' }),
});
const BINDING_STATES = Object.freeze(['active', 'stale', 'refused', 'orphaned']);
const CONSENT_STATES = Object.freeze(['pending', 'granted']);

const EVENT_TYPES = Object.freeze(['complete', 'span']);
const EVENT_SOURCES = Object.freeze(['history', 'session', 'voice', 'book', 'manual', 'intro']);
const HIT_ROLES = Object.freeze(['whole', 'track', 'part']);

const VOICE = Object.freeze({ heardFraction: 0.85, naturalMinMs: 30000 });

function entryKey(entry) {
	return `${entry.k}|${entry.id}`;
}

function unitKey(entry, {
	tvUnlock = OPTIONS.tv_unlock.default,
	episodesPerUnlock = OPTIONS.episodes_per_unlock.default,
	songsPerUnlock = OPTIONS.songs_per_unlock.default,
	bookSeriesOrder = OPTIONS.book_series_order.default,
} = {}) {
	if (entry.k === 'mix' && songsPerUnlock > 0) return `mix-songs${songsPerUnlock}|${entry.pl}`;
	if (entry.k === 'book' && bookSeriesOrder && typeof entry.se === 'string' && entry.se !== '' && Number.isFinite(entry.sq)) {
		return `book-series|${seriesKey(entry.au, entry.se)}`;
	}
	if (entry.k !== 'episode') return `${entry.k}|${entry.id}`;
	return tvUnlock === 'season' ? `show-season|${entry.sid}` : `show-ep${episodesPerUnlock}|${entry.sid}`;
}

// PyYAML refuses raw C0/C1 controls, surrogates and U+FFFE/U+FFFF anywhere in the file, quoted or
// not, and AP shows names in one-line chat. The whitespace class is spelled out because JS \s and
// Python's isspace() disagree (U+FEFF, U+001C-U+001F), and both sides must produce the same names.
const BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]/g;
const DROPPED = /[\u0000-\u001f\u007f-\u009f\ud800-\udfff\ufeff\ufffe\uffff]/gu;
const SPACES = /[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+/g;

function sanitizeText(value) {
	return String(value ?? '')
		.replace(BREAKS, ' ')
		.replace(DROPPED, '')
		.replace(SPACES, ' ')
		.replace(/^ +| +$/g, '');
}

/**
 * The audiobook catalog's norm (helpers/bookCatalog.js), by which it groups series and authors:
 * lower case, the apostrophes dropped, every other run outside a-z and 0-9 one space.
 */
function seriesNorm(text) {
	return String(text || '').toLowerCase().replace(/[\u2018\u2019']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * The key of an audiobook series, naming.series_key's: the author's and the series' norms joined by a
 * newline, which neither cleaned part can hold. A part with no letter or digit of a-z or 0-9 keys on
 * its cleaned self, so two series named only in another script stay apart.
 */
function seriesKey(author, series) {
	const part = (text) => {
		const clean = sanitizeText(text);
		return seriesNorm(clean) || clean;
	};
	return `${part(author)}\n${part(series)}`;
}

/** Why AP would refuse or mangle this slot name, or null when it is fine. */
function slotNameProblem(name) {
	if (typeof name !== 'string' || name.length === 0) return 'Give the slot a name of 1 to 16 characters.';
	if (/^\s|\s$/.test(name)) return 'The name cannot start or end with a space.';
	if ([...name].length > LIMITS.slotNameMax) return 'The name can be at most 16 characters: Archipelago cuts longer names.';
	// Generate substitutes %player%, {player}, %number% and {number}, and a lone brace breaks it.
	if (/[{}%]/.test(name)) return 'The name cannot contain {, } or %.';
	if (name.toLowerCase() === 'archipelago') return '"Archipelago" is reserved by the server.';
	if (sanitizeText(name) !== name) return 'The name has a line break, a control character or a doubled space.';
	return null;
}

/**
 * One list entry, as the YAML carries it and as slot_data repeats it (slot_data adds the fields
 * marked "slot_data").
 * @typedef {object} Entry
 * @property {'movie'|'episode'|'album'|'mix'|'book'} k
 * @property {string} id   movie/episode/album: a plex:// (album: or mbid://) guid, else `rk:<rk>`;
 *                         mix: `pl:<playlist rk>:<part>`; book: `book:<work id>`
 * @property {string} t
 * @property {number} d    duration in ms; album/mix/book: the sum of the tracks or parts
 * @property {string} [g]
 * @property {number} [rk]                                   movie, episode, album
 * @property {number|null} [y]                               movie, album
 * @property {string} [sh] @property {string} [sid] @property {number} [srk]
 * @property {number} [sn] @property {number} [en]          episode (sn 0 = specials)
 * @property {string} [ar]                                   album
 * @property {Array} [tr]   album: [rk, index, title, d, partId] (+ location id or null in slot_data);
 *                          mix: [rk, index, title, d, partId, artist] (+ location id or null)
 * @property {Array} [alt]  album twins: [[albumRk, [[trackRk, partId], ...]], ...], same positions as tr
 * @property {number} [pl] @property {number} [part]         mix
 * @property {string} [au]                                  book
 * @property {string} [se]  book: its series (YAML; slot_data only on the books of a series unit)
 * @property {number} [sq]  book: its number in the series, from 0 to LIMITS.seriesNumberMax, 2.5 allowed;
 *                          only beside se (YAML; slot_data only on the books of a series unit)
 * @property {string|number} [w]  book: the catalog work id (a string);
 *                                slot_data movie/episode: the watch location id (a number)
 * @property {Array} [pa]   book: [[trackRk, partId, d], ...] in play order
 * @property {number} [u]   slot_data: the unit's item id
 * @property {number} [s]   slot_data: the copies of that unit this entry needs
 * @property {number} [f]   slot_data, book: the finish location id
 * @property {Array<[number, number]|[number, number, number]>} [cp]  slot_data: [minute, location id],
 *                          ascending; a book's rows [minute, location id, stage] while the slot's
 *                          book_progress is not null (its finish is in the last stage)
 */

/**
 * slot_data, schema 1.
 * @typedef {object} SlotData
 * @property {1} schema @property {'Plex Media'} game @property {string} world_version
 * @property {number} builder
 * @property {number} generated_at  unix seconds; credit counts only from here
 * @property {number} created_at    unix seconds the YAML was built
 * @property {string} label  (no account or Discord id: anyone joined as the slot, or reading
 *   archipelago.gg's tracker API, gets slot_data; those stay in the YAML's list_info)
 * @property {number} goal_percent @property {number} goal_count @property {number} entry_count
 * @property {'episodes'|'season'} tv_unlock @property {number} episodes_per_unlock
 * @property {number} [songs_per_unlock]  world 0.4.0: songs one unlock opens of the list's playlist,
 *   whose parts then share one unit, each part's s its place in the playlist; 0 or missing: every
 *   part is its own unit
 * @property {boolean} [book_series_order]  world 0.4.1: the numbered audiobooks of one series share one
 *   unit, `book-series|<seriesKey>`, its books' s their places in number order; missing: off
 * @property {{stages: number, item: number}|null} [book_progress]  world 0.4.1: every audiobook opens in
 *   `stages` stages, one more per copy of item (IDS.bookProgress) received, stage 1 open from the
 *   start; null or missing: no Book Progress, every stage open
 * @property {'bank'|'ignore'} locked_watches @property {'filler_only'|'anything'} checkpoint_items
 * @property {boolean} timesanity_strict
 * @property {{movie: number, episode: number, album: number, book: number}} timesanity  minutes, 0 = off
 * @property {{popcorn: number, wild_ticket: number, snacks?: Object<string, number>,
 *   useful?: {fast_forward: number, remote_control: number}, traps?: Object<string, number>}} items
 *   ids; snacks by name (Popcorn included), traps by TRAPS key. World 0.3.0 added snacks, useful,
 *   traps, snack_bar and pool: a seed without them is a 0.2.0 seed, which has none of these items
 * @property {{trades: number, price: number}} [snack_bar]
 * @property {{snacks: number, traps: Object<string, number>, fast_forwards: number, remote_controls: number,
 *   wild_tickets: number}} [pool]  what the slot's pool holds, after exclude_locations took its share
 * @property {Array<{id: number, name: string, kind: 'movie'|'show'|'album'|'mix'|'book', steps: number, start: number}>} units
 * @property {Entry[]} entries  in YAML order; album tr tuples carry the track's location id at
 *                              index 5 and mix tr tuples at index 6 (null for a track under 30 s)
 */

/**
 * What the watchers hand to the game. `at` is ms since the epoch; an event before the slot's
 * generated_at counts for nothing.
 * @typedef {object} CreditEvent
 * @property {'complete'|'span'} type
 * @property {'history'|'session'|'voice'|'book'|'manual'|'intro'} source
 * @property {number} at
 * @property {number} [accountId]   history, session, intro: the Plex account (owner = 1)
 * @property {string[]} [userIds]   voice, book, manual: Discord user ids
 * @property {number} [ratingKey]   history, session, voice
 * @property {string} [librarySectionID]   history
 * @property {number} [partId] @property {string} [artist] @property {string} [title]   voice
 * @property {string} [workId]      book
 * @property {string[]} [workIds]   book events: the current catalog work id first, then its old ids,
 *                                  then the raw id
 * @property {number} [fromMs] @property {number} [toMs]   span: playback position, ms
 */

/**
 * Where an event's media sits inside one entry.
 * @typedef {object} Hit
 * @property {Entry} entry
 * @property {'whole'|'track'|'part'} role
 * @property {number} index    track/part position, 1-based; 0 for whole
 * @property {number} startMs  where the track/part starts inside the entry's timeline
 * @property {number} endMs
 */

module.exports = {
	GAME,
	APWORLD_NAME,
	WORLD_VERSION,
	MIN_AP_VERSION,
	BUILDER_VERSION,
	SLOT_DATA_SCHEMA,
	BASE_ID,
	UNLOCK_OFFSET,
	MAX_UNLOCKS,
	MAX_CHECKS,
	IDS,
	NAMES,
	SNACKS,
	TRAPS,
	ITEM_GROUPS,
	LOCATION_GROUPS,
	BOT_GAME_TAG,
	CLIENT_TAGS,
	ITEMS_HANDLING,
	CLIENT_GOAL,
	KINDS,
	TIMER_KIND,
	LIMITS,
	OPTIONS,
	LIST_OPTIONS,
	SETTING_NAMES,
	PRESETS,
	DEFAULT_PRESET,
	COUNT_RANGES,
	SETTINGS,
	STORES,
	BINDING_STATES,
	CONSENT_STATES,
	EVENT_TYPES,
	EVENT_SOURCES,
	HIT_ROLES,
	VOICE,
	unlockId,
	checkId,
	unlockName,
	checkName,
	entryKey,
	unitKey,
	sanitizeText,
	seriesNorm,
	seriesKey,
	slotNameProblem,
};
