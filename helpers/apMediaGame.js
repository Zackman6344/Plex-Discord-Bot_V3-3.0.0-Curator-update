// helpers/apMediaGame.js
// The Plex Media world's orchestrator: one game client per bound slot, every source of credit
// turned into location checks, the useful items and traps a seed sends, the announcements, and the
// data /apmedia shows.
//
// Everything that changes a binding runs on one queue (a promise chain): credit from Plex history
// and sessions, from the bot's voice and audiobooks and from /apmedia check, a slot's connection,
// inventory and checks, and every command. apMediaBooks delivers its finishes and its spans from
// separate timers, so without the queue two credits could read the same pending list and the
// second write would drop the first one's checks. Plex lookups run before a credit joins the
// queue, so a slow metadata read holds up nothing else.
//
// Locked or unlocked is decided only once the slot's client has reported its inventory. Until then
// (at boot, while a room is unreachable, between a Connected and its items) a credit is banked and
// saved, and the next 'items' sorts it out: a wrong "locked" under locked_watches 'ignore' would
// drop that credit for good.
//
// A repeat is free: apMediaBooks re-sends every finished bookmark each minute and a span every 10 s
// while a book plays, and apMediaVoice sends one event per !loop pass. A credit with nothing new
// left writes nothing and says nothing.
//
// !restart runs stop() then start() in one process. Bindings live in the store, and the slot
// indexes, the watcher and the announcement buffers in this module, so all of that survives. The
// game clients do not: each one reconnects, and its join and leave lines are kept out of the relay
// by the PlexMediaBot tag. Lines still waiting to post are held for the next Discord client for up
// to HOLD_MS, as the Archipelago relay holds its own.
//
// Accounts: the owner (config.ownerId) is read as Plex account 1, the server owner, with consent
// given, unless they linked another account. Nobody else's history is read before the owner linked
// their account and they accepted.

const crypto = require('crypto');
const { escapeMarkdown } = require('discord.js');
const contracts = require('./apMediaContracts.js');
const credit = require('./apMediaCredit.js');
const autoskip = require('./apMediaAutoskip.js');
const switchRegistry = require('./apMediaSwitches.js');
const links = require('./apMediaLinks.js');

const HOLD_MS = 5 * 60 * 1000;
// 1900 keeps a chunk inside Discord's 2000-character message limit, as the relay does.
const MAX_CHUNK = 1900;
const MAX_HELD_LINES = 200;
const MAX_NOTES = 1000;
const MAX_UNMATCHED = 20000;
const WELCOME_TITLES = 8;
// !diag posts the health detail in one message, and a room can refuse with any text it likes.
const HEALTH_NAMES = 5;
const HEALTH_TEXT = 60;
const ROOM_TEXT = 100;
const OWNER_ACCOUNT = 1;
const LIST_STATES = Object.freeze(['ready', 'locked', 'done']);
// A refused slot keeps earning: a changed room password refuses the game client, and a retry with
// the new one sends what was earned meanwhile. An orphaned or stale slot has no room left to send to.
const CREDITED = new Set(['active', 'refused']);
// The same slot of a seed linked again through a second watch of its room: refused while another
// link of it holds the seed, and only that link counts.
function isDuplicate(b) {
	return b.state === 'refused' && !!b.stateDetail && b.stateDetail.reason === 'duplicate';
}
// Under timesanity_strict what a slot has heard waits in memory this long at most, unless a credit
// writes it sooner: a durable write on every 10 to 15 s step, beside voice playback, is the
// synchronous disk work that makes this PC's voice stutter.
const HEARD_FLUSH_MS = 60000;
// hitsForMetadata can place a movie, an episode or an album track; a list without those has
// nothing a metadata read could find.
const META_KINDS = new Set(['movie', 'episode', 'album']);
const VERB = Object.freeze({ movie: 'watched', episode: 'watched', album: 'listened to', mix: 'listened to', book: 'finished' });
// The registry's collision tag, and the 4.8 duration format, for reading a hinted location's name.
const TAG_TAIL = / \[([^\]]+)\]$/;
const DURATION_NAME = /^\d+h(?:\d+m)?$|^\d+m$/;
const ICON = Object.freeze({
	done: '\u2705',
	locked: '\u{1F512}',
	unlocked: '\u{1F513}',
	progress: '\u23F1\uFE0F',
	refused: '\u{1F534}',
	stale: '\u{1F7E1}',
	orphaned: '\u26A0\uFE0F',
	welcome: '\u{1F3AC}',
	ticket: '\u{1F39F}\uFE0F',
	buffering: '\u23F3',
	expired: '\u26D4',
	trap: '\u{1F3AC}',
	remote: '\u{1F4FA}',
	forward: '\u23E9',
	snack: '\u{1F37F}',
	dodged: '\u{1F340}',
	slow: '\u{1F422}',
	gap: '\u{1F6A7}',
	connected: '\u{1F7E2}',
	restored: '\u267B\uFE0F',
	open: '\u25B6\uFE0F',
	key: '\u{1F511}',
	leave: '\u{1F6AA}',
	death: '\u{1F480}',
	book: '\u{1F4D6}',
});
const ELLIPSIS = '\u2026';
// What an unlink with keep hands to the slot's next link on the same seed. speedRestore is left
// out: the unlink put the speed back. So are a polite exit and the Plex playlists: a relink makes
// new playlists, and never resumes a leave.
const KEPT_FIELDS = Object.freeze([
	'pending', 'banked', 'held', 'redeemed', 'wildUsed', 'goalSent', 'welcomed', 'lastCredit', 'backfillSeed', 'heard',
	'itemsSeen', 'holdUntil', 'holdMs', 'expired', 'armed', 'ffUsed', 'rcUsed', 'snackSpent', 'bought', 'trades', 'told',
	'announce', 'switches', 'own', 'ownNoted', 'ownSeed', 'ownAt',
]);
// AP's HintStatus, as helpers/archipelagoMonitor.js names it: the receiver does not want the item
// (avoid), or wants it first (priority).
const HINT_AVOID = 20;
const HINT_PRIORITY = 30;

// --- traps and useful items (world 0.3.0) ---
const TRAP_NAMES = Object.freeze(Object.fromEntries(Object.entries(contracts.TRAPS).map(([key, trap]) => [key, trap.name])));
// The traps that hold checks; every other one acts on what the bot plays.
const HOLD_TRAPS = new Set(['buffering', 'rights_expired']);
const MINUTE_MS = 60000;
const BUFFERING_MS = 15 * MINUTE_MS;
const BUFFERING_MAX_MS = 60 * MINUTE_MS;
const EXPIRED_MS = 45 * MINUTE_MS;
const ARMED_MAX_MS = 12 * 60 * MINUTE_MS;
// apMediaStore keeps as many.
const ARMED_MAX = 20;
// A !collect or a release can deliver a slot's whole share of traps in one batch.
const BURST = 2;
const FAST_FORWARD_MS = 10 * MINUTE_MS;
// A locked watch that stopped this close before a gap's end still made the gap.
const LOCKED_SLACK_MS = MINUTE_MS;
const INTRO_SLACK_MS = 1000;
const INTRO_SEEN_MAX = 100;
// A title with no hit for this long starts a new sitting, and its lines may be told again.
const SITTING_GAP_MS = 3 * 60 * MINUTE_MS;
const LINES_PER_HOUR = 6;
const EPISODES_PENDING_MAX = 20;
const SONGS_PENDING_MAX = 20;
// One songs line and one episodes line per slot this often; the rest wait for the next.
const SONGS_LINE_MS = 30 * MINUTE_MS;
// An older play of a locked title is history by now, and its locked line would only be noise.
const LOCKED_RECENT_MS = 3 * 60 * MINUTE_MS;
// A history row or a finished bookmark adds no range, so it has no gap to tell.
const TELL_SOURCES = new Set(['session', 'voice', 'book', 'intro']);
const LOCKED_SOURCES = new Set(['session', 'history', 'voice', 'book', 'intro']);
const PICKS_MAX = 5;
const TICK_MS = MINUTE_MS;
// 'will play' comes before the player is Playing, when a listen through the bot is not visible yet.
const TRACK_START_MS = 3000;
const SENDERS_SHOWN = 5;
const BUY = Object.freeze({ fastForward: 'Fast Forward', remoteControl: 'Remote Control' });
// DeathLink (wave 4). A walk-out: a list movie or episode whose Plex session ends before the title
// does, after this much play in the sitting, and is not picked up again within the seed's grace.
const WALKOUT_MIN_MS = 5 * MINUTE_MS;
// An episode stopped this far in, with the show's next one starting on the same client soon after,
// is Plex's autoplay moving on, never a walk-out.
const AUTOPLAY_FROM = 0.75;
const AUTOPLAY_MS = 60000;
// A sitting paused at its last poll is no walk-out however short the pause, until the live
// measurement of how soon Plex drops a paused session says otherwise (07-wave4.md 7.4).
const STILL_MAX_MS = 0;
// A session end this soon after a stop the bot made is that stop.
const BOT_STOP_MS = 2 * MINUTE_MS;
const BOT_STOPS_MAX = 50;
// After a received death acted, the next ones pass the person's slots in that room by for this long.
const DEATH_GAP_MS = 10 * MINUTE_MS;
// One death sent per slot this often, a walk-out's or a voice cut's.
const DEATH_SEND_GAP_MS = 5 * MINUTE_MS;
const VOICE_DEATHS_MAX = 20;
// The (source, time) pairs a person's slots in one room took last, deaths and linked playback traps.
const LINK_SEEN_MAX = 50;
// A DeathLink or TrapLink source is room text any client writes: it is cut to the store's cap on a
// trap's sender, on one line, as it comes in.
const SENDER_MAX = 100;
// TrapLink (wave 4): one linked trap in per slot this often, of any kind; one out per minute; at most
// LINKED_MAX linked playback traps waiting at once.
const TRAPLINK_GAP_MS = 5 * MINUTE_MS;
const TRAPLINK_OUT_GAP_MS = MINUTE_MS;
const LINKED_MAX = 3;
// The traps that reach a Plex player with `control` on (W4-C's PLEX_TRAPS).
const PLEX_TRAPS = new Set(['commercial_break', 'intermission', 'rewind', 'shuffle_mode']);
const PLEX_PAUSES = new Set(['commercial_break', 'intermission']);
// The Plex control's codes for a stop or a death's pause that found nothing left to act on: a stream
// gone before any stop reached it, or playing another title, also after a terminate went out (the
// stop's answer then carries sent: true); a session not listed, not playing, or gone during the
// pause's read-back.
const PLEX_STOP_NOTHING = new Set(['GONE', 'MOVED']);
const PLEX_PAUSE_NOTHING = new Set(['GONE', 'NOT_PLAYING']);
// apMediaVoice's CUTS: a person's skip or stop, or the bot disconnected from the channel.
const VOICE_CUTS = new Set(['skip', 'stop', 'kick']);
// A polite exit (I31) sends one whole title this often, whatever the slot's list holds (D26).
const LEAVE_EVERY_MS = 15 * MINUTE_MS;
// The room's one chat line for it. ApMediaClient.say refuses a line MultiServer would run as a command.
const LEAVE_SAY = 'Leaving this seed: the bot sends my open titles\' checks itself now, one title every 15 minutes, hinted ones first.';
// The Plex playlists (I18) follow a change this long after the first one, and the switch turned on,
// or a playlist found gone, this soon.
const LISTS_WAIT_MS = 3 * MINUTE_MS;
const LISTS_SOON_MS = 10000;
const LISTS_FAILURES_NOTICE = 3;

function errText(err) {
	return (err && err.message) || String(err);
}

function plural(n, word) {
	return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** ` (<have> so far)` of a Book Progress count, and nothing before the first. */
function soFar(have) {
	return have > 0 ? ` (${have} so far)` : '';
}

/** At most max characters, cut between code points. */
function clip(text, max) {
	const chars = [...String(text ?? '')];
	return chars.length > max ? `${chars.slice(0, max - 1).join('')}${ELLIPSIS}` : chars.join('');
}

/** A slot name in inline code, the way /ap shows one: a backtick inside would end the span. */
function code(name) {
	return `\`${String(name ?? '').replace(/`/g, "'")}\``;
}

/**
 * Text nobody here wrote (a title, a typed name) as Markdown that shows it as typed. A list title
 * can come from a hand-edited YAML, and escapeMarkdown leaves a masked link [text](url) working:
 * its maskedLink option escapes only the first of several in one string, so every [ is escaped.
 */
function md(text) {
	return escapeMarkdown(String(text ?? '')).replace(/\[/g, '\\[');
}

/** A slot name or a room's words inside !diag's code block, which a backtick would end. */
function plain(text, max = HEALTH_TEXT) {
	return clip(String(text ?? '').replace(/`/g, "'"), max);
}

function firstFew(items, show) {
	const shown = items.slice(0, HEALTH_NAMES).map(show);
	return items.length > shown.length ? `${shown.join(', ')} and ${items.length - shown.length} more` : shown.join(', ');
}

/** "a", "a and b", "a, b and c". */
function andList(items) {
	return items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items.join('');
}

/**
 * A command in inline code, kept exact: code() turns a slot name's backtick into a quote, and the
 * command would then name another slot. A space next to a backtick at either end keeps it apart
 * from the fence; Discord drops that space.
 */
function commandCode(text) {
	const s = String(text ?? '');
	const longest = Math.max(0, ...(s.match(/`+/g) || []).map((run) => run.length));
	const fence = '`'.repeat(longest + 1);
	return `${fence}${s.startsWith('`') ? ' ' : ''}${s}${s.endsWith('`') ? ' ' : ''}${fence}`;
}

const SWITCH_WORDS = new Map([
	['on', true], ['true', true], ['yes', true], ['1', true],
	['off', false], ['false', false], ['no', false], ['0', false],
]);

// A prefix command or a string option hands over the word, and !!'off' is true.
function switchOf(value) {
	if (typeof value === 'boolean') return value;
	if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : null;
	if (typeof value !== 'string') return null;
	const on = SWITCH_WORDS.get(value.trim().toLowerCase());
	return on === undefined ? null : on;
}

function bold(text) {
	return `**${md(text)}**`;
}

/** A Discord timestamp: `t` shows the time of day in the reader's own zone, `R` how long from now. */
function stamp(ms, style = 't') {
	return `<t:${Math.floor(Number(ms) / 1000)}:${style}>`;
}

/** "Rewind from `Bob`, Buffering from `Ann` and 2 more", for a batch of traps. */
function trapList(traps) {
	const shown = traps.slice(0, SENDERS_SHOWN).map((x) => `${TRAP_NAMES[x.kind]} from ${code(x.from)}`);
	const more = traps.length - shown.length;
	if (more) return `${shown.join(', ')} and ${more} more`;
	return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : shown.join('');
}

function pad2(n) {
	return String(Number(n) || 0).padStart(2, '0');
}

/** `2h16m`, `45m`, `1h`, or `<1m`. */
function formatDuration(ms) {
	const minutes = Math.round(Math.max(0, Number(ms) || 0) / 60000);
	if (minutes < 1) return '<1m';
	const h = Math.floor(minutes / 60);
	const m = minutes % 60;
	if (!h) return `${m}m`;
	return m ? `${h}h${m}m` : `${h}h`;
}

/** A position read off a player: `0:00`, `18:47`, `1:02:05`. */
function clock(ms) {
	const total = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	return h ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
}

/** `1st`, `2nd`, `3rd`, `4th`, `11th`, `21st`. */
function ordinal(n) {
	const v = Math.floor(Number(n) || 0);
	const teen = v % 100 >= 11 && v % 100 <= 13;
	const suffix = teen ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[v % 10] || 'th');
	return `${v}${suffix}`;
}

function openerText(o, ref, p, commands) {
	let line;
	if (!o.unit) line = 'It opens with an item from the multiworld.';
	else if (o.step <= 1) line = `It opens when ${bold(o.unit)} arrives.`;
	else line = `It opens with the ${ordinal(o.step)} ${bold(o.unit)}${o.have > 0 ? ` (${o.have} so far)` : ''}.`;
	if (o.tickets > 0) line += ` A Wild Ticket opens it${commands ? `: ${commandCode(`${p}apmedia redeem ${ref}`)}` : ''} (${o.tickets} on hand).`;
	return line;
}

/**
 * The sentences every Plex Media line shares about one title's standing. Without commands they say
 * the same with each command left out, for a reply about another player's slot: the commands act
 * only on the slots of whoever types them.
 */
function standingText(s, p, introOn, commands = true) {
	const text = { gap: null, gapAlone: null, fix: null, opener: s.opener ? openerText(s.opener, s.ref, p, commands) : null, tag: null };
	const st = s.stages;
	if (st) {
		text.stage = s.status !== 'done' && st.open < st.of
			? `Open to ${formatDuration(st.openToMs)} of ${formatDuration(s.runtimeMs)} (stage ${st.open} of ${st.of}); stage ${st.open + 1} opens with the ${ordinal(st.open)} Book Progress${soFar(st.have)}.`
			: null;
	}
	const heard = s.heard;
	if (!heard || !heard.gap || !heard.heldBack.length) return text;
	const first = formatDuration(heard.heldBack[0].atMs);
	if (heard.byLock) {
		const played = `was played to ${clock(heard.playedLockedToMs)} while it was locked, and this slot counts nothing played then, so its checkpoints from ${first} on wait`;
		text.gap = played;
		text.gapAlone = `It ${played}.`;
		text.tag = `played while locked to ${clock(heard.playedLockedToMs)}`;
	} else {
		const span = `${clock(heard.gap.fromMs)} to ${clock(heard.gap.toMs)}`;
		text.gap = `has nothing heard from ${span}, so its checkpoints from ${first} on wait`;
		text.gapAlone = `Nothing heard from ${span}, so its checkpoints from ${first} on wait.`;
		text.tag = `gap ${clock(heard.gap.fromMs)}\u2013${clock(heard.gap.toMs)}, heard to ${clock(heard.furthestMs)}`;
	}
	if (s.fix) {
		const rewind = s.fix.rewindMs ? clock(s.fix.rewindMs) : 'the start';
		const run = (command, after = '') => (commands ? `: ${commandCode(`${p}apmedia ${command}`)}${after}` : '');
		let line = heard.byLock || !commands
			? `Rewind to ${rewind}.`
			: `Rewind to ${rewind}, or if you watched it${run(`check ${s.ref} at ${clock(s.fix.checkAtMs)}`)}.`;
		const ff = s.fix.ff;
		if (ff && ff.have) line += ` One Fast Forward covers the gap${run(`ff ${s.ref}`)} (${ff.have} on hand).`;
		else if (ff && ff.price) line += ` One Fast Forward covers the gap, and the Snack Bar trades one for ${plural(ff.price, 'snack')}${run('snackbar buy fast-forward')}.`;
		if (heard.intro && !introOn) line += ` Plex's Skip Intro made that gap${run('switch intro on', ' counts a skipped intro as heard')}.`;
		text.fix = line;
	}
	return text;
}

/** How a list title reads to a person: `The Matrix (1999)`, `Show S01E02`, `Artist - Album`. */
function entryLabel(entry) {
	if (!entry || typeof entry !== 'object') return '';
	switch (entry.k) {
		case 'movie': return entry.y ? `${entry.t} (${entry.y})` : String(entry.t ?? '');
		case 'episode': return `${entry.sh} S${pad2(entry.sn)}E${pad2(entry.en)}`;
		case 'album': return `${entry.ar} - ${entry.t}`;
		case 'book': return entry.au ? `${entry.t} by ${entry.au}` : String(entry.t ?? '');
		default: return String(entry.t ?? '');
	}
}

// The normalised titles of an album's or a playlist part's tracks (slot_data `tr`: title third).
function songTitles(entry) {
	return (Array.isArray(entry.tr) ? entry.tr : []).map((t) => (Array.isArray(t) ? credit.normTitle(t[2]) : ''));
}

function songsOf(entry) {
	return (Array.isArray(entry.tr) ? entry.tr : []).map((t) => (Array.isArray(t) ? String(t[2] ?? '') : '')).filter(Boolean);
}

// A playlist part is titled for its playlist alone, and at a few songs per unlock a player knows it
// by its songs, so one of them named in full names the part. findEntry finds a part this way, and the
// /apmedia commands (commands/apmedia.js/common.js namesInFull) take it as the part named in full:
// one rule for both, or a song the game finds would be asked about as a guess.
function songNamed(entry, wanted) {
	return !!wanted && !!entry && entry.k === 'mix' && songTitles(entry).includes(wanted);
}

/** Whether text, as typed, names one of a playlist part's songs in full. */
function namesSong(entry, text) {
	return songNamed(entry, credit.normTitle(text));
}

function discordIdOf(value) {
	if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
	if (typeof value !== 'string' && typeof value !== 'number') return null;
	const s = String(value).trim();
	return /^\d{1,32}$/.test(s) ? s : null;
}

function union(...sets) {
	const out = new Set();
	for (const set of sets) for (const v of set || []) out.add(Number(v));
	return out;
}

function chunkLines(lines, max = MAX_CHUNK) {
	const out = [];
	let current = '';
	for (const raw of lines) {
		const line = raw.length > max ? `${raw.slice(0, max - 1)}${ELLIPSIS}` : raw;
		if (current && current.length + 1 + line.length > max) {
			out.push(current);
			current = line;
		} else {
			current = current ? `${current}\n${line}` : line;
		}
	}
	if (current) out.push(current);
	return out;
}

function clientVersion() {
	const v = require('./archipelagoClient.js').CLIENT_VERSION || {};
	return [v.major, v.minor, v.build].map((part) => part ?? 0).join('.');
}

// The room and password a client was built for, so a re-pointed or re-passworded watch is noticed.
// Hashed: the password stays in the watch store, not in a second copy here.
function signature(watch) {
	return crypto.createHash('sha256').update(JSON.stringify([watch.target || null, watch.password || null])).digest('hex');
}

// Playlist ratingKey -> how many parts of it a slot index holds, per index.
const mixParts = new WeakMap();

function partsOf(index, pl) {
	let counts = mixParts.get(index);
	if (!counts) {
		counts = new Map();
		for (const e of index.entries) if (e.k === 'mix') counts.set(e.pl, (counts.get(e.pl) || 0) + 1);
		mixParts.set(index, counts);
	}
	return counts.get(pl) || 0;
}

// A playlist cut into several parts titles each '<playlist> Part <k>', and one that fits in a single
// part keeps its own title (helpers/apMediaYaml.js), which can end in ' Part 2' as well.
function playlistName(entry, index) {
	const t = String(entry.t ?? '');
	return index && partsOf(index, entry.pl) === 1 ? t : t.replace(/ Part \d+$/, '');
}

/**
 * A book of an audiobook series unit (world 0.4.1's book_series_order): slot_data gives `se` and
 * `sq` to those books alone.
 */
function inSeries(entry) {
	return entry.k === 'book' && typeof entry.se === 'string' && entry.se !== '' && typeof entry.sq === 'number' && Number.isFinite(entry.sq);
}

/**
 * The heading a list title goes under: its show, its playlist, its audiobook series, or its kind.
 * @param {object} entry a slot_data entry
 * @param {object} [index] the slot index holding it, which tells a playlist in one part from one in
 *   several
 */
function groupOf(entry, index = null) {
	switch (entry.k) {
		case 'episode': return { key: `show|${entry.sid}`, name: String(entry.sh ?? ''), kind: 'show' };
		case 'album': return { key: 'albums', name: 'Albums', kind: 'album' };
		case 'mix': return { key: `mix|${entry.pl}`, name: playlistName(entry, index), kind: 'mix' };
		case 'book': return inSeries(entry) ? { key: `series|${entry.u}`, name: entry.se, kind: 'series' } : { key: 'books', name: 'Books', kind: 'book' };
		default: return { key: 'movies', name: 'Movies', kind: 'movie' };
	}
}

// Location names (SPEC 4.8), for hints whose rows carry only the name. The name is rebuilt from
// the same sanitised slot_data fields the registry named it from; a component clipped at 100
// characters does not match, which only costs a hint marker.
function locationBase(entry) {
	switch (entry.k) {
		case 'movie': return entry.y ? `${entry.t} (${entry.y})` : String(entry.t ?? '');
		case 'episode': return `${entry.sh} S${pad2(entry.sn)}E${pad2(entry.en)}`;
		case 'album': return `${entry.ar} - ${entry.t}`;
		default: return String(entry.t ?? '');
	}
}

function entryTags(entry) {
	if (entry.k === 'mix') return [`${entry.pl}:${entry.part}`];
	if (entry.k === 'book') return [String(entry.w)];
	return [String(entry.rk)];
}

function baseNames(entry, name) {
	const base = locationBase(entry);
	if (!base) return false;
	if ((entry.k === 'movie' || entry.k === 'episode') && name === `Watch ${base}`) return true;
	if (entry.k === 'book' && name === `Finish ${base}`) return true;
	if ((entry.k === 'album' || entry.k === 'mix') && name.startsWith(`${base} #`)) return true;
	return name.startsWith(`${base} @ `) && DURATION_NAME.test(name.slice(base.length + 3));
}

// A track title may end in brackets of its own ("[Remastered]"), so the whole name is tried
// before any tail is read as a collision tag.
function namesLocation(entry, name) {
	if (baseNames(entry, name)) return true;
	let rest = name;
	const tags = [];
	let m;
	while ((m = TAG_TAIL.exec(rest))) {
		tags.unshift(m[1]);
		rest = rest.slice(0, m.index);
		if (baseNames(entry, rest)) {
			const own = entryTags(entry);
			return tags.every((tag) => own.includes(tag));
		}
	}
	return false;
}

/**
 * The Plex Media orchestrator. The module exports one shared instance; tests build their own.
 * Every dependency is optional and defaults to the real module, required on first use.
 * @param {object} [options]
 * @param {object} [options.store] helpers/apMediaStore.js (an instance)
 * @param {object} [options.monitor] helpers/archipelagoMonitor.js: getWatch, describeSlot,
 *   onWatchChange, listHints, listClaims
 * @param {object} [options.config] config/config.js
 * @param {object} [options.configStore] helpers/configStore.js: onChange
 * @param {object} [options.pms] helpers/apMediaPlex.js createPms()
 * @param {Function} [options.createWatcher] helpers/apMediaWatch.js createWatcher
 * @param {object} [options.watcherTimers] passed to createWatcher
 * @param {Function} [options.Client] helpers/apMediaClient.js ApMediaClient
 * @param {object} [options.voice] helpers/apMediaVoice.js
 * @param {object} [options.books] helpers/apMediaBooks.js
 * @param {object} [options.booksTimers] passed to apMediaBooks.attach
 * @param {Function} [options.voiceDefer] passed to apMediaVoice.attach
 * @param {object} [options.bookmarks] helpers/bookmarks.js
 * @param {object} [options.catalogStore] helpers/bookCatalogStore.js
 * @param {object} [options.apworld] helpers/apworldBuild.js: installedApworldPath, checkInstalled
 * @param {object} [options.plexLists] helpers/apMediaPlexLists.js createPlexLists(): titles, sync,
 *   remove; made over the game's PMS reader on first use otherwise
 * @param {object} [options.plexConfig] config/plex.js, read per call for homeOwnerToken
 * @param {{setTimeout: Function, clearTimeout: Function}} [options.timers] announcement batching
 * @param {object|Function} [options.trapRunner] helpers/apMediaTraps.js createTrapRunner(): listening,
 *   apply, end, restore, stop; or a function that makes one from createTrapRunner's options, onEnd
 *   included; built on first use otherwise
 * @param {{setTimeout: Function, clearTimeout: Function}} [options.trapTimers] the trap tick, the
 *   ends of holds and Slow Motion's restore
 * @param {(fn: Function) => void} [options.trapDefer] runs a book engine change's follow-up after
 *   the engine's own call has returned
 * @param {object|Function} [options.plexControl] helpers/apMediaPlexControl.js createPlexControl():
 *   canApply, apply, pauseNow, stopStream, end, stop; or a function that makes one from
 *   createPlexControl's options; built on first use otherwise
 * @param {object} [options.voiceClaims] helpers/voiceClaims.js: holder, for Hitster's hold on voice
 * @param {() => number} [options.now]
 * @param {object} [options.logger]
 * @param {object} [options.commandLog] recordEvent(kind, detail)
 */
function createGame(options = {}) {
	const deps = { ...options };
	const made = new Map();
	function dep(name, make) {
		if (deps[name] !== undefined && deps[name] !== null) return deps[name];
		if (!made.has(name)) made.set(name, make());
		return made.get(name);
	}
	const cfg = () => dep('config', () => require('../config/config.js'));
	const store = () => dep('store', () => require('./apMediaStore.js'));
	const monitor = () => dep('monitor', () => require('./archipelagoMonitor.js'));
	const configStore = () => dep('configStore', () => require('./configStore.js'));
	const log = () => dep('logger', () => require('./logger.js'));
	const commandLog = () => dep('commandLog', () => require('./commandLog.js'));
	const pms = () => dep('pms', () => require('./apMediaPlex.js').createPms());
	const Client = () => dep('Client', () => require('./apMediaClient.js').ApMediaClient);
	const voiceModule = () => dep('voice', () => require('./apMediaVoice.js'));
	const booksModule = () => dep('books', () => require('./apMediaBooks.js'));
	const bookmarks = () => dep('bookmarks', () => require('./bookmarks.js'));
	const catalogStore = () => dep('catalogStore', () => require('./bookCatalogStore.js'));
	const apworld = () => dep('apworld', () => require('./apworldBuild.js'));
	// One per process: the sync module keeps per-instance state (the machine id, the per-item path).
	const plexLists = () => dep('plexLists', () => require('./apMediaPlexLists.js').createPlexLists({ pms: pms(), logger: log() }));
	const timers = () => dep('timers', () => ({ setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) }));
	const trapTimers = () => dep('trapTimers', () => ({
		setTimeout: (fn, ms) => setTimeout(fn, ms),
		clearTimeout: (h) => clearTimeout(h),
		setInterval: (fn, ms) => setInterval(fn, ms),
		clearInterval: (h) => clearInterval(h),
	}));
	const trapDefer = (fn) => (typeof deps.trapDefer === 'function' ? deps.trapDefer(fn) : setImmediate(fn));
	const now = () => (typeof deps.now === 'function' ? deps.now() : Date.now());
	const voiceClaims = () => dep('voiceClaims', () => require('./voiceClaims.js'));
	// One per process, shared with /apmedia: its playlist cache is what the autocomplete reads.
	const yamlBuilder = () => dep('builder', () => require('./apMediaYaml.js').createBuilder({
		pms: pms(),
		catalogStore: catalogStore(),
		bookmarks: bookmarks(),
		now,
	}));

	const kept = { discord: null, bot: null };
	let running = false;
	// Bumped by begin() and halt(), so a step that awaited across a /restart or an apMediaEnabled off
	// and on finds `running` true again and still knows its run ended.
	let runGeneration = 0;
	let configBound = false;
	let startError = null;
	let watchOff = null;
	let describerOff = null;
	let watcher = null;
	let attachedBot = null;
	let voiceDetach = null;
	let booksDetach = null;
	let trapsDetach = null;
	let chain = Promise.resolve();
	const runtimes = new Map();
	const channels = new Map();
	const unmatched = new WeakMap();
	const loggedMisses = new Set();
	// `[seed, slot]` of each Book Progress block noteUnreadProgress has logged.
	const unreadProgress = new Set();
	const backfilling = new Set();
	let runnerMade = null;
	let runnerFailed = false;
	let autoskipWarned = false;
	let earningWarned = false;
	let tickTimer = null;
	const trackTimers = new Set();
	// Binding key -> the armed-trap pass running for it, so two passes never apply one trap twice.
	const trying = new Map();
	// Binding key -> the armed trap that pass has handed to the runner. It stays on the binding until
	// the runner answers, so a busy or absent answer, which can come every few seconds while a book
	// plays, writes nothing.
	const flying = new Map();
	// Effects started outside the queue (a Remote Control ending a pause, a speed put back).
	const trapWork = new Set();
	// Every Plex playlists run (plan, sync, its answer) and removal in flight; awaited by _internal.listsIdle.
	const listsWork = new Set();
	// Binding key -> the speed record apMediaEnabled off handed to the runner, until the runner says
	// that speed is back. A restore it had to put off (the book's session still starting) dies with
	// its stop() unsaid, and that record waits for the next start.
	const offSpeeds = new Map();
	// DeathLink (wave 4). `<binding key>|<entry key>` -> a walk-out waiting out its grace.
	const walkouts = new Map();
	// The stops and pauses the bot made on Plex players, so their session ends are never walk-outs.
	let botStops = [];
	// The sessions whose end the watcher handed over, newest last: a bot stop's title rule waits for the
	// stopped session's own end, which matches its stop exactly.
	let sessionEnds = [];
	// Movie and episode starts of the last AUTOPLAY_MS and a poll: a walk-out picked up again, or
	// Plex's autoplay of the next episode, in whatever order the poll and a markers read deliver them.
	let recentStarts = [];
	// `<userId>|<seedName>` -> the (source, time) pairs that person's slots in that room took.
	const linkSeen = new Map();
	// `<userId>|<seedName>` -> that person's received deaths in that room, whichever of their slots the
	// room reached: {until: the end of the 10-minute window, chain: the queue that takes them one at a
	// time}. It outlives a halt, as a slot's runtime does, and goes with their last slot there.
	const deathsByPerson = new Map();
	// The deaths a voice cut sent, so the bounce coming back to the game's other slots is dropped.
	let voiceDeaths = [];
	let plexControlMade = null;
	let plexControlFailed = false;

	function record(kind, detail) {
		try {
			commandLog().recordEvent(kind, detail);
		} catch (_) {}
	}

	// --- the queue -------------------------------------------------------------------------

	function serial(task) {
		const run = chain.then(() => task());
		chain = run.catch(() => {});
		return run;
	}

	function queue(task, what) {
		serial(task).catch((err) => log().error(`Plex Media: ${what} failed:`, errText(err)));
	}

	function api(what, task) {
		return serial(task).catch((err) => {
			log().error(`Plex Media: ${what} failed:`, errText(err));
			return { ok: false, message: `That did not work: ${errText(err)}` };
		});
	}

	async function idle() {
		let tail;
		do {
			tail = chain;
			await tail;
		} while (tail !== chain);
	}

	/** Tests: until the queue, every armed-trap pass and every trap effect started outside it are done. */
	async function trapsIdle() {
		for (let round = 0; round < 100; round++) {
			await idle();
			const busy = [...trying.values(), ...trapWork];
			if (!busy.length) return;
			await Promise.all(busy);
		}
	}

	/** Tests: until the queue and every Plex playlists run and removal started outside it are done. */
	async function listsIdle() {
		for (let round = 0; round < 100; round++) {
			await idle();
			const busy = [...listsWork];
			if (!busy.length) return;
			await Promise.all(busy);
		}
	}

	// --- accounts --------------------------------------------------------------------------

	function accountOf(userId) {
		const id = discordIdOf(userId);
		if (!id) return null;
		const rec = store().accounts.get(id);
		if (rec) {
			return { accountId: rec.accountId, name: rec.name || null, consent: rec.consent, implicit: false, linkedAt: rec.linkedAt, linkedBy: rec.linkedBy };
		}
		const owner = discordIdOf(cfg().ownerId);
		if (owner && owner === id) {
			return { accountId: OWNER_ACCOUNT, name: null, consent: 'granted', implicit: true, linkedAt: null, linkedBy: null };
		}
		return null;
	}

	function consentedAccount(userId) {
		const account = accountOf(userId);
		return account && account.consent === 'granted' ? account.accountId : null;
	}

	/** The history mark of the user's consented Plex account: how far the poll has read it. */
	function markOf(userId) {
		const accountId = consentedAccount(userId);
		return accountId ? store().marks.get(accountId) : null;
	}

	function accountText(account) {
		if (!account) return 'none';
		if (account.implicit) return 'the server owner (account 1)';
		return account.name ? `${code(account.name)} (account ${account.accountId})` : `account ${account.accountId}`;
	}

	/** The Discord users a Plex account is read for, other than `except`: the owner holds account 1 unlinked. */
	function holdersOf(accountId, except = null) {
		const id = Number(accountId);
		const out = [];
		for (const rec of store().accounts.list()) {
			if (rec.userId !== except && Number(rec.accountId) === id) out.push({ userId: rec.userId, implicit: false });
		}
		const owner = discordIdOf(cfg().ownerId);
		if (id === OWNER_ACCOUNT && owner && owner !== except && !store().accounts.get(owner)) out.push({ userId: owner, implicit: true });
		return out;
	}

	// What was read for an account nobody holds any more goes with its last link: the history mark
	// and the watcher's last session sample.
	function forgetAccount(accountId) {
		const id = Number(accountId);
		if (!Number.isSafeInteger(id) || id <= 0 || holdersOf(id).length) return;
		try {
			store().marks.remove(id);
		} catch (err) {
			log().warn(`Plex Media: could not drop the history mark of Plex account ${id}:`, errText(err));
		}
		if (watcher && typeof watcher.forget === 'function') watcher.forget(id);
	}

	// --- bindings and their runtime --------------------------------------------------------

	function bindings() {
		return store().bindings.list();
	}

	function bindingByKey(key) {
		return typeof key === 'string' && key ? store().bindings.get(key) : null;
	}

	function summary(b) {
		return { key: b.key, watchId: b.watchId, slot: b.slot, userId: b.userId, state: b.state, seedName: b.seedName, announce: b.announce };
	}

	function runtimeOf(key) {
		let rt = runtimes.get(key);
		if (!rt) {
			rt = {
				key,
				client: null,
				connection: 'stopped',
				detail: null,
				index: null,
				indexSeed: null,
				badSeed: null,
				checked: new Set(),
				checkedSeed: null,
				counts: null,
				notes: [],
				targetSig: null,
				channelId: null,
				refetched: false,
				// Set by /apmedia retry of a stale slot: its next Connected takes the room's seed on even
				// when it is not the slot's own, and only then clears the old seed's progress, so a room
				// back on the slot's own seed costs it nothing. A refusal or a lost watch ends it: the
				// retry was for the seed the room was on then, and a later one needs a retry of its own.
				adopt: false,
				// Set by /apmedia retry, so its next Connected posts a line as a refused slot's does; a
				// refusal, a lost watch or a new seed clears it.
				rejoin: null,
				heard: null,
				heardDirty: false,
				told: null,
				toldDirty: false,
				gapsToTell: new Map(),
				seen: new Map(),
				lineTimes: [],
				songsPending: new Map(),
				songsNamed: new Map(),
				songsTimer: null,
				episodesPending: new Map(),
				episodesTimer: null,
				heldBackKeys: new Set(),
				introSeen: new Map(),
				heardTimer: null,
				holdTimer: null,
				speedTimer: null,
				// b.own decoded, and the text it was decoded from (I24).
				own: null,
				ownText: null,
				// The seed's one LocationScouts answer, and the scout in flight (I26): memory only.
				scout: null,
				scouting: null,
				// The Plex playlists' throttled sync {handle, at, retry: a failed sync's retry}, the run in
				// flight and the last removal (I18).
				listsTimer: null,
				listsBusy: null,
				listsRemoving: null,
				// The trap the runner is playing for this slot's player, until it says the trap ended: a
				// pause {kind, until, id}, or a commercial clip {kind, until: null, clip: true, id}; id is
				// the runner's for the effect, null when it gave none. A pause on the Plex player carries
				// plex: true, and an effect a Remote Control is ending remoteEnding: true until that Remote
				// Control's step.
				effect: null,
				// {kind, id} of a Plex pause a Remote Control ended whose resume the player had not
				// confirmed: the trap reads as ended, and the Plex control's retried end still gets its
				// line. Dropped once that line posts, when a new effect starts, and by forgetTraps.
				resumeRetry: null,
				// DeathLink and TrapLink (wave 4): the end of the receive window and the chain that takes
				// received deaths one at a time, both the person's in the slot's room (deathsByPerson);
				// the last death sent; the end of the incoming TrapLink gap; the last TrapLink sent.
				get deathUntil() {
					const p = personDeathsOf(key);
					return p ? p.until : 0;
				},
				get deathChain() {
					const p = personDeathsOf(key);
					return p ? p.chain : Promise.resolve();
				},
				deathSentAt: 0,
				trapLinkUntil: 0,
				trapLinkSentAt: 0,
			};
			runtimes.set(key, rt);
		}
		return rt;
	}

	// The slot index for the binding's seed, from memory or the slot_data cache, so a slot credits
	// while its room is unreachable.
	function indexFor(b) {
		if (!b || !b.seedName) return null;
		const rt = runtimeOf(b.key);
		if (rt.index && rt.indexSeed === b.seedName) return rt.index;
		if (rt.badSeed === b.seedName) return null;
		let slotData = null;
		try {
			slotData = store().cache.read(b.seedName, b.slot);
		} catch (err) {
			log().warn(`Plex Media: could not read the cached slot_data of ${b.slot}:`, errText(err));
		}
		if (!slotData) return null;
		try {
			rt.index = credit.indexSlot(slotData);
			rt.indexSeed = b.seedName;
			return rt.index;
		} catch (err) {
			rt.badSeed = b.seedName;
			// Dropped, as apMediaStore drops a copy it cannot parse: the next Connect then asks the room
			// for slot_data instead of being told the cache holds it.
			store().cache.drop(b.seedName, b.slot);
			log().warn(`Plex Media: the cached slot_data of ${b.slot} is unusable, so the next connect fetches it again: ${errText(err)}`);
			return null;
		}
	}

	function forgetSeed(rt) {
		rt.index = null;
		rt.indexSeed = null;
		rt.badSeed = null;
		rt.checked = new Set();
		rt.checkedSeed = null;
		rt.counts = null;
		rt.notes = [];
		rt.scout = null;
		rt.scouting = null;
		forgetHeard(rt);
	}

	function activeIndexes() {
		const out = [];
		for (const b of bindings()) {
			if (!CREDITED.has(b.state)) continue;
			const index = indexFor(b);
			if (index) out.push(index);
		}
		return out;
	}

	function boundUsers() {
		return [...new Set(bindings().filter((b) => CREDITED.has(b.state)).map((b) => b.userId))];
	}

	// The watcher's accounts: consented ones with a crediting binding whose list is known, each from
	// the earliest generated_at among its bindings.
	function targets() {
		const floors = new Map();
		for (const b of bindings()) {
			if (!CREDITED.has(b.state)) continue;
			const accountId = consentedAccount(b.userId);
			if (!accountId) continue;
			const index = indexFor(b);
			if (!index || !(index.generatedAtMs > 0)) continue;
			const floorS = Math.floor(index.generatedAtMs / 1000);
			floors.set(accountId, Math.min(floors.get(accountId) ?? floorS, floorS));
		}
		return [...floors].map(([accountId, floorS]) => ({ accountId, floorS }));
	}

	function countsFor(rt, index) {
		if (rt && rt.counts) return { counts: rt.counts, known: true };
		const units = new Map();
		if (index) for (const unit of index.units.values()) if (unit.start > 0) units.set(unit.id, unit.start);
		const traps = Object.fromEntries(Object.keys(contracts.TRAPS).map((key) => [key, 0]));
		return { counts: { units, wild: 0, popcorn: 0, snacks: 0, useful: { fastForward: 0, remoteControl: 0 }, traps }, known: false };
	}

	function byEntry(index, ids) {
		const groups = new Map();
		for (const raw of ids) {
			const id = Number(raw);
			const entry = index.byLocation.get(id);
			if (!entry) continue;
			if (!groups.has(entry)) groups.set(entry, []);
			groups.get(entry).push(id);
		}
		return groups;
	}

	// --- credit ----------------------------------------------------------------------------

	function eventBindings(event, only) {
		let list = bindings().filter((b) => CREDITED.has(b.state));
		if (only) list = list.filter((b) => b.key === only);
		if (event.source === 'history' || event.source === 'session' || event.source === 'intro') {
			const accountId = Number(event.accountId);
			if (!Number.isSafeInteger(accountId) || accountId <= 0) return [];
			list = list.filter((b) => consentedAccount(b.userId) === accountId);
			if (event.source !== 'intro') return list;
			return list.filter((b) => {
				const index = indexFor(b);
				return !!index && index.strict && switchOn(b, 'intro', index);
			});
		}
		const users = new Set((Array.isArray(event.userIds) ? event.userIds : []).map(String));
		return list.filter((b) => users.has(b.userId));
	}

	async function eventHits(b, index, event) {
		if (event.source === 'book') {
			// slot_data keeps the work id from when the list was built; a catalog rebuild can since have
			// made it an alias, which apMediaBooks lists after the current id.
			const ids = Array.isArray(event.workIds) && event.workIds.length ? event.workIds : [event.workId];
			for (const workId of ids) {
				if (workId === undefined || workId === null || workId === '') continue;
				const hits = credit.hitsFor(index, { workId });
				if (hits.length) return hits;
			}
			return [];
		}
		if (event.source === 'voice') {
			return credit.hitsFor(index, { ratingKey: event.ratingKey, partId: event.partId, artist: event.artist, title: event.title });
		}
		const hits = credit.hitsFor(index, { ratingKey: event.ratingKey });
		return hits.length ? hits : metadataHits(b, index, event.ratingKey);
	}

	// A twin copy of a listed album, or a title Plex re-keyed after a rescan, plays under a ratingKey
	// the list does not hold; its metadata names the guid the list was built from.
	async function metadataHits(b, index, ratingKey) {
		const rk = Number(ratingKey);
		if (!Number.isSafeInteger(rk) || rk <= 0) return [];
		if (!index.entries.some((e) => META_KINDS.has(e.k))) return [];
		let misses = unmatched.get(index);
		if (!misses) {
			misses = new Set();
			unmatched.set(index, misses);
		}
		if (misses.has(rk)) return [];
		const meta = await pms().metadata(rk);
		const hits = credit.hitsForMetadata(index, meta);
		if (hits.length) return hits;
		if (misses.size >= MAX_UNMATCHED) misses.clear();
		misses.add(rk);
		noteMiss(rk, meta);
		return [];
	}

	function noteMiss(rk, meta) {
		if (loggedMisses.has(rk)) return;
		if (loggedMisses.size >= MAX_UNMATCHED) loggedMisses.clear();
		loggedMisses.add(rk);
		const type = meta && meta.type ? String(meta.type) : 'no longer in Plex';
		const line = `Plex Media: ratingKey ${rk} (${type}) matches no title on a bound list.`;
		// Most of what a music listener plays is on no list; a movie or an episode that matches
		// nothing is more likely a list title Plex re-keyed, so that one is worth reading.
		if (type === 'movie' || type === 'episode') log().info(line);
		else log().debug(line);
	}

	/**
	 * One credit event from any watcher. The returned promise settles once the credit is applied;
	 * it rejects only when a Plex read failed, so the history poll tries that row again.
	 * @param {object} event a CreditEvent (apMediaContracts)
	 * @param {string|null} [only] a binding key: credit that binding alone (a backfill)
	 */
	async function handleEvent(event, only = null) {
		if (!event || typeof event !== 'object' || !contracts.EVENT_TYPES.includes(event.type)) return;
		const at = Number(event.at);
		if (!Number.isFinite(at)) return;
		// Someone heard the bot just now: a trap waiting for their listen can try again.
		if ((event.source === 'voice' || event.source === 'book') && Array.isArray(event.userIds)) {
			const users = new Set(event.userIds.map(String));
			nudgeArmed((b) => users.has(b.userId));
		}
		// Someone plays on Plex: a trap waiting for a slot whose Plex player it can reach can try again.
		if (event.source === 'session') {
			const accountId = Number(event.accountId);
			nudgeArmed((b) => consentedAccount(b.userId) === accountId && plexOn(b, 'control'));
		}
		const plans = [];
		let failure = null;
		for (const b of eventBindings(event, only)) {
			const index = indexFor(b);
			if (!index || at < index.generatedAtMs) continue;
			try {
				const hits = await eventHits(b, index, event);
				if (hits.length) plans.push({ key: b.key, index, hits, backfill: !!only });
			} catch (err) {
				failure = failure || err;
			}
		}
		if (plans.length) await serial(() => applyEvent(event, plans));
		if (failure) throw failure;
	}

	function applyEvent(event, plans) {
		for (const { key, index, hits, backfill } of plans) {
			const b = store().bindings.get(key);
			if (!b || !CREDITED.has(b.state) || indexFor(b) !== index) continue;
			const rt = runtimeOf(key);
			const ids = [];
			// Hits are frozen, so a strict hit carries its entry's last hit before this event in a copy.
			const prevSeen = hits.map((hit) => rt.seen.get(contracts.entryKey(hit.entry)));
			for (const hit of hits) rt.seen.set(contracts.entryKey(hit.entry), now());
			hits.forEach((hit, i) => {
				if (!backfill) noteLocked(b, rt, index, hit, event, prevSeen[i]);
				if (index.strict) ids.push(...strictIds(b, rt, index, { ...hit, prevSeen: prevSeen[i] }, event, { tell: true }));
				else ids.push(...credit.locationsFor(hit, event, false));
			});
			creditIds(b, index, ids, Number(event.at), event.source);
			tellGaps(b, rt, index);
			if (rt.heardDirty || rt.toldDirty) armHeardFlush(rt);
		}
	}

	// --- strict: what a slot has heard of each title -----------------------------------------

	function heardOf(b, rt) {
		if (!rt.heard) rt.heard = { ...(b.heard || {}) };
		return rt.heard;
	}

	function heardCount(heard) {
		let n = 0;
		for (const ranges of Object.values(heard)) n += Array.isArray(ranges) ? ranges.length : 0;
		return n;
	}

	/**
	 * Under timesanity_strict: one hit's ids, its entry's heard ranges updated in the runtime.
	 * @param {{tell?: boolean}} options tell: a gap holding checkpoints back waits in rt.gapsToTell
	 */
	function strictIds(b, rt, index, hit, event, { tell = true } = {}) {
		const heard = heardOf(b, rt);
		const entryKey = contracts.entryKey(hit.entry);
		const before = heard[entryKey];
		const counted = recordsHeard(b, rt, index, hit.entry) ? event : { ...event, fromMs: undefined, toMs: undefined };
		const floorMs = earnedFloor(b, rt, hit.entry);
		const r = credit.strictLocations(hit, counted, before, { floorMs });
		// Once the slot holds HEARD_TOTAL_MAX ranges, a title not started yet is judged on each stretch
		// alone and keeps nothing.
		const room = !!before || heardCount(heard) < credit.HEARD_TOTAL_MAX;
		if (room && JSON.stringify(before || []) !== JSON.stringify(r.heard)) {
			if (r.heard.length) heard[entryKey] = r.heard;
			else delete heard[entryKey];
			rt.heardDirty = true;
		}
		if (room && tell && TELL_SOURCES.has(event.source)) {
			const gap = credit.firstGap(r.heard, { floorMs });
			// A checkpoint past the slot's own floor can be checked already (another player's collect):
			// tellGaps' standing leaves those out of its held-back list.
			const heldBack = gap ? credit.entryLocations(hit.entry).checkpoints.filter((cp) => cp.atMs > gap.reachMs && cp.atMs <= gap.furthestMs) : [];
			if (heldBack.length) rt.gapsToTell.set(entryKey, { entry: hit.entry, gap, prevSeen: hit.prevSeen });
		}
		return r.ids;
	}

	// Under 'ignore' a locked title's watch counts for nothing, then or after its unlock, and with the
	// inventory not known yet any title may be locked.
	function recordsHeard(b, rt, index, entry) {
		if (index.lockedPolicy !== 'ignore') return true;
		return !!rt.counts && credit.isUnlocked(entry, rt.counts, b.redeemed);
	}

	// A checkpoint the slot earned itself stands for everything before it heard, so progress from
	// before this rule, ranges lost with a crash, and a time credited by hand all carry on from its
	// mark. One another player's collect checked stands for nothing heard.
	function earnedFloor(b, rt, entry, floor = floorIds(b, rt)) {
		let reach = 0;
		for (const cp of credit.entryLocations(entry).checkpoints) {
			if (cp.atMs > reach && floor.has(cp.id)) reach = cp.atMs;
		}
		return reach;
	}

	/**
	 * Every location the slot has earned: checked by the room, another player's collect included,
	 * waiting to send, banked or held by a trap. floorIds holds the slot's own.
	 */
	function earnedIds(b, rt) {
		return union(rt && rt.checked, b.pending, b.banked, b.held);
	}

	/** A credit's time as the store keeps it in lastCredit.at, 0 for none. */
	function creditTime(at) {
		const n = at === null || at === undefined || at === '' ? NaN : Number(at);
		return Number.isFinite(n) && n >= 0 ? n : 0;
	}

	function lastCreditAt(b) {
		return creditTime(b && b.lastCredit ? b.lastCredit.at : null);
	}

	/**
	 * Own that the next Connected seeds again: own from another seed than `seed`, or one whose ownAt no
	 * longer matches lastCredit.at, which only code that keeps no own (a rollback to an older version)
	 * leaves behind. An own with no tag reads as before.
	 */
	function ownBehind(b, seed = b.seedName) {
		if (typeof b.own !== 'string') return false;
		if (b.ownSeed && seed && b.ownSeed !== seed) return true;
		// Not only a later time: a history row that code's poll read late carries an older one.
		return typeof b.ownAt === 'number' && lastCreditAt(b) !== b.ownAt;
	}

	/**
	 * The tags a patch that writes own writes beside it: own's seed, and the lastCredit.at the patch
	 * leaves. An own behind keeps the ones it has, so the next Connected still finds it out of date.
	 */
	function ownTags(b, at) {
		return ownBehind(b) ? {} : { ownSeed: b.seedName, ownAt: at };
	}

	/**
	 * Whether own is known (I24): a stored text, unless it is tagged with another seed than the
	 * binding's. A rollback can carry the old seed's own onto a new one, and the slot credits through
	 * the cached slot_data before the Connected that seeds own again.
	 */
	function ownKnown(b) {
		return typeof b.own === 'string' && !(b.ownSeed && b.seedName && b.ownSeed !== b.seedName);
	}

	/** The location ids the slot earned itself (I24), decoded once per stored text; null while own is unknown. */
	function ownSet(b, rt) {
		if (!ownKnown(b)) return null;
		if (rt && rt.own && rt.ownText === b.own) return rt.own;
		const own = credit.unpackIds(b.own);
		if (rt) {
			rt.own = own;
			rt.ownText = b.own;
		}
		return own;
	}

	/**
	 * The slot's own checks with what waits to send, is banked or held; while own is unknown every
	 * earned id, as before own was recorded.
	 */
	function floorIds(b, rt) {
		const own = ownSet(b, rt);
		return own ? union(own, b.pending, b.banked, b.held) : earnedIds(b, rt);
	}

	/**
	 * Whether the room released the slot, as its watch heard it. A missing accessor, a throw or no
	 * answer reads false, and so does a slot that only goaled: a release the bot did not see stays
	 * unknown.
	 */
	function releasedOf(b) {
		try {
			const mon = monitor();
			const f = typeof mon.slotFinished === 'function' ? mon.slotFinished(b.watchId, b.slot) : null;
			return !!f && f.released === true;
		} catch (_) {
			return false;
		}
	}

	// Each set copies every id the room checked, and a seed late in its run holds thousands: a caller
	// that reads many titles' standing builds them once and hands them to each. floor reads no checked
	// id while own is known, so building them walks rt.checked twice either way.
	function slotSets(b, rt) {
		const earned = earnedIds(b, rt);
		const own = ownSet(b, rt);
		return { checked: union(rt && rt.checked, b.pending), earned, own, floor: own ? floorIds(b, rt) : earned, released: releasedOf(b) };
	}

	/**
	 * A title another player's collect checked: every main location checked by the room while the
	 * slot's own record lacks one of them. Never while own is unknown or once the room released the
	 * slot, whose checks then all read as its own.
	 */
	function isCollected(b, entry, sets) {
		if (!sets || !(sets.own instanceof Set) || sets.released) return false;
		const main = credit.entryLocations(entry).main;
		return main.length > 0 && main.every((id) => sets.checked.has(id)) && main.some((id) => !sets.own.has(id));
	}

	function collectedLeft(entry, sets) {
		return credit.entryLocations(entry).checkpoints.filter((cp) => !sets.earned.has(cp.id)).length;
	}

	/**
	 * One title's status as every reader of it shows it (I24): a collected title credit.entryStatus
	 * reads done is open or locked again while it has checkpoints left to earn, or with `played` on.
	 * @returns {{status: 'ready'|'locked'|'done', collected: boolean, left: number}}
	 */
	function classify(b, entry, counts, sets, index = indexFor(b)) {
		const raw = credit.entryStatus(entry, counts, b.redeemed, sets.checked);
		if (raw !== 'done' || !isCollected(b, entry, sets)) return { status: raw, collected: false, left: 0 };
		const left = collectedLeft(entry, sets);
		if (left === 0 && !switchOn(b, 'played', index)) return { status: 'done', collected: true, left };
		return { status: credit.isUnlocked(entry, counts, b.redeemed) ? 'ready' : 'locked', collected: true, left };
	}

	// --- lines for a title that is not earning ---------------------------------------------------

	function toldOf(b, rt) {
		if (!rt.told) {
			const told = b.told || {};
			rt.told = { titles: { ...(told.titles || {}) }, songsAt: told.songsAt ?? null, episodesAt: told.episodesAt ?? null };
		}
		return rt.told;
	}

	// After a restart the stored told time stands in for the hits before it, so a restart inside a
	// sitting repeats nothing.
	function sameSitting(toldAt, prevSeen) {
		const last = Math.max(Number(toldAt) || 0, Number(prevSeen) || 0);
		return last > 0 && now() - last < SITTING_GAP_MS;
	}

	/** LINES_PER_HOUR per binding: a line over it is logged once per key and window, and not told. */
	function allowLine(b, rt, key, line) {
		const t = now();
		rt.lineTimes = rt.lineTimes.filter((at) => t - at < 60 * MINUTE_MS);
		if (rt.lineTimes.length < LINES_PER_HOUR) {
			rt.heldBackKeys.clear();
			rt.lineTimes.push(t);
			return true;
		}
		if (!rt.heldBackKeys.has(key)) {
			rt.heldBackKeys.add(key);
			log().info(`Plex Media: held back a line for ${b.slot} (${LINES_PER_HOUR} an hour): ${line}`);
		}
		return false;
	}

	// Decision D1: these lines post whatever the announce settings say; this is the one place to change that.
	function tell(b, line) {
		notice(b, line);
	}

	/** The gap lines strictIds queued in rt.gapsToTell, each once a sitting and reach; episodes wait to be grouped. */
	function tellGaps(b, rt, index) {
		if (!rt.gapsToTell.size) return;
		const queued = [...rt.gapsToTell.values()];
		rt.gapsToTell.clear();
		const told = toldOf(b, rt);
		let changed = false;
		let episodes = false;
		for (const { entry, gap, prevSeen } of queued) {
			const s = standing(b, entry);
			if (!s || !s.heard || !s.heard.heldBack.length) continue;
			const key = contracts.entryKey(entry);
			const pair = told.titles[key] && told.titles[key].gap;
			if (pair && sameGap(pair, gap.reachMs) && sameSitting(pair[1], prevSeen)) continue;
			if (entry.k === 'episode') {
				if (rt.episodesPending.has(key) || rt.episodesPending.size < EPISODES_PENDING_MAX) {
					rt.episodesPending.set(key, { kind: 'gap', entry, gap });
					episodes = true;
				}
				continue;
			}
			const line = gapLine(b, s);
			if (!allowLine(b, rt, key, line)) continue;
			tell(b, line);
			told.titles[key] = { ...told.titles[key], gap: [gap.reachMs, now(), gap.gapEndMs] };
			changed = true;
			record('apmedia-gap', { slot: b.slot, title: s.title, fromMs: gap.reachMs, toMs: gap.gapEndMs, held: s.heard.heldBack.length });
		}
		if (changed && store().bindings.get(b.key)) {
			store().bindings.patch(b.key, { told });
			rt.toldDirty = false;
		}
		if (episodes) sendEpisodes(b, rt);
	}

	/** A told gap pair `[reachMs, toldAt, endMs?]` still names the gap that reaches from `reachMs`: filling it forward moves the reach but keeps its end. */
	function sameGap(pair, reachMs) {
		if (pair.length > 2) return reachMs >= pair[0] && reachMs < pair[2];
		return pair[0] === reachMs;
	}

	function gapLine(b, s) {
		return `${ICON.gap} ${code(b.slot)}: ${bold(s.title)} ${s.text.gap}. ${s.text.fix}`;
	}

	/**
	 * Under 'ignore', a recent play of a locked title: a movie or book gets its locked line once a
	 * sitting; an episode waits under its show's key for the episodes line.
	 */
	function noteLocked(b, rt, index, hit, event, prevSeen) {
		if (index.lockedPolicy !== 'ignore' || !rt.counts || credit.isUnlocked(hit.entry, rt.counts, b.redeemed)) return;
		if (!LOCKED_SOURCES.has(event.source) || !(Number(event.at) >= now() - LOCKED_RECENT_MS)) return;
		if (index.strict) keepLockedReach(b, rt, hit, event);
		if (hit.entry.k === 'episode') {
			lockedEpisode(b, rt, hit.entry, prevSeen);
			return;
		}
		if (hit.entry.k === 'album' || hit.entry.k === 'mix') {
			lockedSong(b, rt, hit.entry, prevSeen);
			return;
		}
		if (hit.entry.k !== 'movie' && hit.entry.k !== 'book') return;
		const key = contracts.entryKey(hit.entry);
		const told = toldOf(b, rt);
		const pair = told.titles[key] && told.titles[key].locked;
		// An untold reach (toldAt 0, from keepLockedReach) is no line told.
		if (pair && pair[1] > 0 && sameSitting(pair[1], prevSeen)) return;
		const s = standing(b, hit.entry);
		// A title another player's collect checked reads done only while it has no checkpoint left to
		// earn and `played` is off, and redeem refuses only that one.
		if (!s || s.status !== 'locked' || !s.text.opener) return;
		const line = lockedLine(b, s);
		if (!allowLine(b, rt, key, line)) return;
		tell(b, line);
		told.titles[key] = { ...told.titles[key], locked: [pair ? pair[0] : 0, now()] };
		record('apmedia-locked-play', { slot: b.slot, titles: [s.title], count: 1, songs: false });
		if (store().bindings.get(b.key)) {
			store().bindings.patch(b.key, { told });
			rt.toldDirty = false;
		}
	}

	/**
	 * Under strict, how far a locked title was played, which standing reads as a gap the lock made.
	 * It goes out with the next heard write. A track or part counts from its place on its title. A
	 * history row keeps nothing: it carries no stretch, and its whole runtime would blame every later
	 * gap on the lock.
	 */
	function keepLockedReach(b, rt, hit, event) {
		const toMs = credit.playedTo(hit, event);
		if (!(toMs > 0)) return;
		const key = contracts.entryKey(hit.entry);
		const told = toldOf(b, rt);
		const pair = told.titles[key] && told.titles[key].locked;
		if (pair && pair[0] >= toMs) return;
		told.titles[key] = { ...told.titles[key], locked: pair && pair[1] > 0 ? [toMs, pair[1]] : [toMs, 0, now()] };
		rt.toldDirty = true;
		armHeardFlush(rt);
	}

	function lockedLine(b, s) {
		return `${ICON.locked} ${code(b.slot)}: ${bold(s.title)} is locked, and this slot counts nothing played while a title is locked. ${s.text.opener}`;
	}

	// The show's key, so the line names the show once and every locked episode of it reads one told time.
	function lockedEpisode(b, rt, entry, prevSeen) {
		const key = groupOf(entry).key;
		const told = toldOf(b, rt);
		const pair = told.titles[key] && told.titles[key].locked;
		if (pair && sameSitting(pair[1], prevSeen)) return;
		if (!rt.episodesPending.has(key) && rt.episodesPending.size >= EPISODES_PENDING_MAX) return;
		rt.episodesPending.set(key, { kind: 'locked', entry });
		sendEpisodes(b, rt);
	}

	// A title named or waiting to be is not named again in its sitting. The time it was queued counts,
	// not its last hit: a hit noteLocked passed over (a backfill, a play before the items, an old
	// history row) named nothing.
	function lockedSong(b, rt, entry, prevSeen) {
		const key = contracts.entryKey(entry);
		const named = rt.songsNamed.get(key);
		if (named && sameSitting(named, prevSeen)) return;
		if (rt.songsPending.has(key) || rt.songsPending.size < SONGS_PENDING_MAX) {
			rt.songsPending.set(key, { entry });
			rt.songsNamed.set(key, now());
		}
		if (rt.songsTimer) return;
		const at = toldOf(b, rt).songsAt;
		const waitMs = at ? at + SONGS_LINE_MS - now() : 0;
		if (waitMs > 0) armSongs(b, rt, waitMs);
		else flushSongs(b.key, rt, b.seedName);
	}

	function armSongs(b, rt, waitMs) {
		const { key, seedName } = b;
		const handle = trapTimers().setTimeout(() => {
			if (rt.songsTimer !== handle) return;
			rt.songsTimer = null;
			queue(() => flushSongs(key, rt, seedName), 'the songs line');
		}, waitMs);
		if (handle && typeof handle.unref === 'function') handle.unref();
		rt.songsTimer = handle;
	}

	/**
	 * The songs rt.songsPending holds, as one line. A title that opened meanwhile, or that the room
	 * checked, drops out; a line over the cap stays pending until the cap frees a slot.
	 */
	function flushSongs(key, rt, seedName) {
		const b = store().bindings.get(key);
		if (!b || !CREDITED.has(b.state) || b.seedName !== seedName || runtimes.get(key) !== rt) return;
		const read = { hints: new Map(), sets: slotSets(b, rt) };
		const items = [];
		for (const [pendingKey, item] of [...rt.songsPending]) {
			const s = item ? standing(b, item.entry, read) : null;
			if (s && s.status === 'locked') items.push({ label: s.title, ref: s.ref });
			else rt.songsPending.delete(pendingKey);
		}
		if (!items.length) return;
		const line = songsLine(b, rt, items);
		if (!allowLine(b, rt, 'songs', line)) {
			const freeMs = rt.lineTimes.length ? rt.lineTimes[0] + 60 * MINUTE_MS - now() : 0;
			if (!rt.songsTimer) armSongs(b, rt, Math.max(freeMs, 1000));
			return;
		}
		tell(b, line);
		record('apmedia-locked-play', { slot: b.slot, titles: items.slice(0, 5).map((item) => item.label), count: items.length, songs: true });
		const told = toldOf(b, rt);
		told.songsAt = now();
		rt.songsPending.clear();
		store().bindings.patch(key, { told });
		rt.toldDirty = false;
	}

	function songsLine(b, rt, items) {
		const p = cfg().commandPrefix || '!';
		const shown = items.slice(0, 2).map((item) => bold(item.label));
		const more = items.length - shown.length;
		const names = more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(' and ');
		const tickets = rt.counts ? Math.max(0, rt.counts.wild - (Number(b.wildUsed) || 0)) : 0;
		const tail = tickets > 0
			? `A Wild Ticket opens one: ${commandCode(`${p}apmedia redeem ${items[0].ref}`)} (${tickets} on hand).`
			: 'They open as their items arrive.';
		return `${ICON.locked} ${code(b.slot)}: songs from locked titles count for nothing on this slot: ${names}. ${tail}`;
	}

	/** One episodes line per SONGS_LINE_MS: now when the last one is that old, else when it will be. */
	function sendEpisodes(b, rt) {
		if (!rt.episodesPending.size || rt.episodesTimer) return;
		const at = toldOf(b, rt).episodesAt;
		const waitMs = at ? at + SONGS_LINE_MS - now() : 0;
		if (waitMs > 0) armEpisodes(b, rt, waitMs);
		else flushEpisodes(b.key, rt, b.seedName);
	}

	function armEpisodes(b, rt, waitMs) {
		const { key, seedName } = b;
		const handle = trapTimers().setTimeout(() => {
			if (rt.episodesTimer !== handle) return;
			rt.episodesTimer = null;
			queue(() => flushEpisodes(key, rt, seedName), 'the episodes line');
		}, waitMs);
		if (handle && typeof handle.unref === 'function') handle.unref();
		rt.episodesTimer = handle;
	}

	/**
	 * The episodes rt.episodesPending holds, as one line (one title left: its own line). A gap that
	 * closed meanwhile drops out; a line over the cap stays pending until the cap frees a slot.
	 */
	function flushEpisodes(key, rt, seedName) {
		const b = store().bindings.get(key);
		if (!b || !CREDITED.has(b.state) || b.seedName !== seedName || runtimes.get(key) !== rt) return;
		const index = indexFor(b);
		if (!index) return;
		const positions = positionsOf(index);
		const read = { hints: new Map(), sets: slotSets(b, rt) };
		const items = [];
		for (const [pendingKey, item] of [...rt.episodesPending]) {
			const s = standing(b, item.entry, read);
			const open = !!s && (item.kind === 'gap' ? !!s.heard && s.heard.heldBack.length > 0 : s.status === 'locked' && !!s.text.opener);
			if (open) items.push({ ...item, key: pendingKey, s });
			else rt.episodesPending.delete(pendingKey);
		}
		if (!items.length) return;
		items.sort((x, y) => (positions.get(x.entry) || 0) - (positions.get(y.entry) || 0));
		const line = items.length === 1 ? episodeAlone(b, items[0]) : episodesLine(b, items);
		if (!allowLine(b, rt, 'episodes', line)) {
			const freeMs = rt.lineTimes.length ? rt.lineTimes[0] + 60 * MINUTE_MS - now() : 0;
			if (!rt.episodesTimer) armEpisodes(b, rt, Math.max(freeMs, 1000));
			return;
		}
		tell(b, line);
		const told = toldOf(b, rt);
		for (const { kind, key: itemKey, s } of items) {
			if (kind === 'gap') {
				told.titles[itemKey] = { ...told.titles[itemKey], gap: [s.heard.gap.fromMs, now(), s.heard.gap.toMs] };
				record('apmedia-gap', { slot: b.slot, title: s.title, fromMs: s.heard.gap.fromMs, toMs: s.heard.gap.toMs, held: s.heard.heldBack.length });
			} else {
				told.titles[itemKey] = { ...told.titles[itemKey], locked: [0, now()] };
			}
		}
		const shows = items.filter((item) => item.kind !== 'gap');
		if (shows.length) record('apmedia-locked-play', { slot: b.slot, titles: shows.slice(0, 5).map((item) => String(item.entry.sh ?? '')), count: shows.length, songs: false });
		told.episodesAt = now();
		rt.episodesPending.clear();
		store().bindings.patch(key, { told });
		rt.toldDirty = false;
	}

	function episodeAlone(b, item) {
		if (item.kind === 'gap') return gapLine(b, item.s);
		return `${ICON.locked} ${code(b.slot)}: ${bold(item.entry.sh)} is locked, and this slot counts nothing played while a title is locked. ${item.s.text.opener}`;
	}

	function episodesLine(b, items) {
		const p = cfg().commandPrefix || '!';
		const shown = items.slice(0, 5);
		const lines = [`${ICON.gap} ${code(b.slot)}: ${items.length} episodes earn nothing yet.`];
		for (const { kind, entry, s } of shown) {
			if (kind !== 'gap') {
				lines.push(`\u2022 ${bold(entry.sh)} is locked. ${s.text.opener}`);
			} else if (s.heard.byLock) {
				lines.push(`\u2022 ${bold(s.title)} ${s.text.gap}. Rewind to ${s.fix.rewindMs ? clock(s.fix.rewindMs) : 'the start'}.`);
			} else {
				const from = clock(s.heard.gap.fromMs);
				lines.push(`\u2022 ${bold(s.title)}: nothing heard from ${from} to ${clock(s.heard.gap.toMs)}. Rewind to ${from}, or ${commandCode(`${p}apmedia check ${s.ref} at ${clock(s.fix.checkAtMs)}`)}.`);
			}
		}
		if (items.length > shown.length) lines.push(`And ${items.length - shown.length} more: ${commandCode(`${p}apmedia progress`)} lists them.`);
		if (!switchOn(b, 'intro') && shown.some(({ kind, s }) => kind === 'gap' && s.heard.intro)) {
			lines.push(`Plex's Skip Intro made a gap above: ${commandCode(`${p}apmedia switch intro on`)} counts a skipped intro as heard.`);
		}
		return lines.join('\n');
	}

	// refOf names a long key by its list position; one map per index serves every call.
	const positionsCache = new WeakMap();
	function positionsOf(index) {
		let positions = positionsCache.get(index);
		if (!positions) {
			positions = new Map(index.entries.map((e, i) => [e, i + 1]));
			positionsCache.set(index, positions);
		}
		return positions;
	}

	/**
	 * Where a slot stands with one title, read without a Plex call, a patch or a runtime heard copy.
	 * @param {Map|null} hints hintedEntries(b, index), read once by a caller that asks for many titles
	 * @param {object|null} sets slotSets(b, rt), the same way: never one built by hand, since the
	 *   status reads its own and released, and the heard floor its floor
	 * @param {boolean} commands false: s.text leaves its commands out (standingText)
	 * @returns {object|null} null without an index or for an entry outside it
	 */
	function standing(b, entry, { hints = null, sets = null, commands = true } = {}) {
		try {
			return readStanding(b, entry, hints, sets, commands);
		} catch (_) {
			return null;
		}
	}

	function readStanding(b, entry, hints, sets, commands) {
		const index = indexFor(b);
		if (!index || !entry) return null;
		const positions = positionsOf(index);
		if (!positions.has(entry)) return null;
		const rt = runtimes.get(b.key) || null;
		const { counts, known } = countsFor(rt, index);
		const read = sets || slotSets(b, rt);
		const { checked, earned } = read;
		const entryKey = contracts.entryKey(entry);
		const ref = refOf(entry, positions);
		const where = credit.entryLocations(entry);
		const cps = where.checkpoints;
		const { status, collected, left } = classify(b, entry, counts, read, index);
		const bp = knownProgress(index);
		let stages = null;
		// Only an open book reads in stages: a locked one (a series' later book) shows its opener, and
		// what it banked waits for its unlock.
		if (bp && entry.k === 'book' && credit.isUnlocked(entry, counts, b.redeemed)) {
			const open = credit.openStage(index, counts);
			const finishWaits = where.main.some((id) => !earned.has(id));
			stages = { open, of: bp.stages, openToMs: openToMs(open, where.durationMs, bp.stages), have: progressHave(index, counts), finishWaits };
		}
		const point = (cp) => (stages
			? { minute: cp.minute, atMs: cp.atMs, id: cp.id, stage: credit.stageOf(index, entry, cp.id) }
			: { minute: cp.minute, atMs: cp.atMs, id: cp.id });
		const nextCp = cps.find((cp) => !earned.has(cp.id)) || null;
		let opener = null;
		if (status === 'locked') {
			const unit = index.units.get(Number(entry.u));
			opener = {
				unit: unit ? unit.name : null,
				step: Number(entry.s) || 1,
				have: unit ? counts.units.get(unit.id) || 0 : 0,
				tickets: known ? Math.max(0, counts.wild - b.wildUsed) : null,
			};
		}
		let tracks = null;
		if (entry.k === 'album' || entry.k === 'mix') tracks = { done: where.main.filter((id) => checked.has(id)).length, total: where.main.length };
		const floorMs = earnedFloor(b, rt, entry, read.floor);
		let heard = null;
		let fix = null;
		if (index.strict) {
			const ranges = ((rt && rt.heard) || b.heard || {})[entryKey] || [];
			const throughMs = credit.heardThrough(ranges, credit.HEARD_GAP_MS, floorMs);
			const furthestMs = Math.max(throughMs, ...credit.cleanRanges(ranges).map((r) => r[1]));
			const found = credit.firstGap(ranges, { floorMs });
			const gap = found ? { fromMs: found.reachMs, toMs: found.gapEndMs } : null;
			const heldBack = gap ? cps.filter((cp) => !earned.has(cp.id) && cp.atMs > gap.fromMs && cp.atMs <= furthestMs).map(point) : [];
			const told = (rt && rt.told) || b.told || null;
			const toldTitle = told && told.titles ? told.titles[entryKey] : null;
			const lockedTo = toldTitle && Array.isArray(toldTitle.locked) ? Number(toldTitle.locked[0]) : null;
			const byLock = !!gap && index.lockedPolicy === 'ignore' && Number.isFinite(lockedTo)
				&& lockedTo > gap.fromMs && lockedTo >= gap.toMs - LOCKED_SLACK_MS;
			const seen = gap && rt && rt.introSeen ? rt.introSeen.get(entryKey) : null;
			const intro = seen && gap.fromMs >= seen.fromMs - INTRO_SLACK_MS && gap.toMs <= seen.toMs + INTRO_SLACK_MS
				? { fromMs: seen.fromMs, toMs: seen.toMs } : null;
			heard = { throughMs, furthestMs, gap, heldBack, byLock, playedLockedToMs: byLock ? lockedTo : null, intro };
			if (heldBack.length) {
				let ff = null;
				if (gap.toMs - gap.fromMs <= FAST_FORWARD_MS && index.items.fastForward !== null && known) {
					const have = usefulOf(b, counts).fastForward.available;
					const bar = index.snackBar;
					if (have > 0) ff = { have };
					else if (bar && bar.trades - b.trades > 0 && counts.snacks - b.snackSpent >= bar.price) ff = { price: bar.price };
				}
				fix = { rewindMs: gap.fromMs, checkAtMs: byLock ? null : Math.floor(furthestMs / 1000) * 1000, ff };
			}
		}
		const own = new Set([...where.main, ...cps.map((cp) => cp.id)]);
		const mine = (ids) => (Array.isArray(ids) ? ids.filter((id) => own.has(Number(id))).length : 0);
		const waiting = { pending: mine(b.pending), banked: mine(b.banked), held: mine(b.held) };
		if (stages) waiting.staged = b.banked.filter((id) => own.has(Number(id)) && !credit.idOpen(index, entry, Number(id), counts, b.redeemed)).length;
		const until = (b.expired || {})[entryKey];
		const hinted = (hints || hintedEntries(b, index)).get(entryKey) || [];
		const s = {
			entryKey,
			ref,
			title: entryLabel(entry),
			kind: entry.k,
			runtimeMs: where.durationMs,
			status,
			known,
			collected,
			collectedLeft: collected ? left : null,
			opener,
			checkpoints: { total: cps.length, earned: cps.filter((cp) => earned.has(cp.id)).length, next: nextCp ? point(nextCp) : null },
			stages,
			tracks,
			heard,
			fix,
			waiting,
			expiredUntil: until > now() ? until : null,
			hints: hinted.map((h) => (h && typeof h === 'object' ? h : { receiver: String(h), item: null, priority: false })),
			distanceMs: Math.max(0, (nextCp ? nextCp.atMs : where.durationMs) - (heard ? heard.throughMs : floorMs)),
		};
		s.text = standingText(s, cfg().commandPrefix || '!', switchOn(b, 'intro', index), commands);
		return s;
	}

	function armHeardFlush(rt) {
		if (rt.heardTimer) return;
		const handle = timers().setTimeout(() => {
			rt.heardTimer = null;
			writeHeard(rt);
		}, HEARD_FLUSH_MS);
		if (handle && typeof handle.unref === 'function') handle.unref();
		rt.heardTimer = handle;
	}

	function disarmHeardFlush(rt) {
		if (rt.heardTimer) timers().clearTimeout(rt.heardTimer);
		rt.heardTimer = null;
	}

	function writeHeard(rt) {
		disarmHeardFlush(rt);
		const fields = {};
		if (rt.heardDirty) fields.heard = rt.heard || {};
		if (rt.toldDirty && rt.told) fields.told = rt.told;
		rt.heardDirty = false;
		rt.toldDirty = false;
		if (Object.keys(fields).length && store().bindings.get(rt.key)) store().bindings.patch(rt.key, fields);
	}

	function forgetHeard(rt) {
		disarmHeardFlush(rt);
		rt.heard = null;
		rt.heardDirty = false;
		rt.told = null;
		rt.toldDirty = false;
		if (rt.songsTimer) trapTimers().clearTimeout(rt.songsTimer);
		if (rt.episodesTimer) trapTimers().clearTimeout(rt.episodesTimer);
		rt.songsTimer = null;
		rt.episodesTimer = null;
		rt.songsPending.clear();
		rt.songsNamed.clear();
		rt.episodesPending.clear();
		rt.gapsToTell.clear();
		rt.heldBackKeys.clear();
		rt.introSeen.clear();
		rt.seen.clear();
		rt.lineTimes = [];
	}

	// --- Book Progress (world 0.4.1): an open audiobook's checks go out stage by stage -----------
	//
	// A seed whose slot_data has a book_progress block opens every audiobook in stages, the first
	// open from the start and one more per Book Progress received; the block names each checkpoint's
	// stage, and the finish is in the last. A block this bot cannot read opens nothing past the first
	// stage, and its lines and replies name no stage.

	/** The seed's Book Progress block when this bot reads it, else null. */
	function knownProgress(index) {
		const bp = index && index.bookProgress;
		return bp && bp.known ? bp : null;
	}

	/** The Book Progress the slot has received, 0 while its inventory is not known. */
	function progressHave(index, counts) {
		const bp = knownProgress(index);
		const units = counts && counts.units instanceof Map ? counts.units : null;
		return bp && units ? Number(units.get(bp.item)) || 0 : 0;
	}

	/** `: its last stage opens with the <ordinal(P)> (<have> so far)`, or nothing for a block this bot cannot read. */
	function lastStageOpens(b) {
		const index = indexFor(b);
		const bp = knownProgress(index);
		if (!bp) return '';
		const rt = runtimes.get(b.key) || null;
		return `: its last stage opens with the ${ordinal(bp.stages - 1)}${soFar(progressHave(index, rt && rt.counts))}`;
	}

	/**
	 * How far stages 1 to open of a book are open, as the last whole minute: formatDuration rounds,
	 * and would show a stage that ends in the 30 s before a minute as that minute, whose checkpoint is
	 * in the next stage.
	 */
	function openToMs(open, durationMs, stages) {
		return Math.floor((open * durationMs) / (stages * MINUTE_MS)) * MINUTE_MS;
	}

	/**
	 * A ready audiobook's stages for its list row while they are not all open: how far, and once its
	 * finish waits among its banked ids, how many of them wait for Book Progress.
	 * @returns {{open: number, of: number, openToMs: number, finished: number|null}|null}
	 */
	function rowStage(b, index, entry, counts) {
		const bp = knownProgress(index);
		if (!bp || entry.k !== 'book' || !credit.isUnlocked(entry, counts, b.redeemed)) return null;
		const open = credit.openStage(index, counts);
		if (open >= bp.stages) return null;
		const where = credit.entryLocations(entry);
		const ids = new Set([...where.main, ...where.checkpoints.map((cp) => cp.id)]);
		const waiting = b.banked.filter((id) => ids.has(id) && !credit.idOpen(index, entry, id, counts, b.redeemed));
		const finished = where.main.length > 0 && where.main.every((id) => waiting.includes(id)) ? waiting.length : null;
		return { open, of: bp.stages, openToMs: openToMs(open, where.durationMs, bp.stages), finished };
	}

	/** The slot's banked ids that wait for a stage of an open book, not for an unlock. */
	function stagedIds(b, index, counts) {
		if (!index.bookProgress) return [];
		return b.banked.filter((id) => {
			const entry = index.byLocation.get(id);
			return !!entry && credit.isUnlocked(entry, counts, b.redeemed) && !credit.idOpen(index, entry, id, counts, b.redeemed);
		});
	}

	/** What a release says a title became: unlocked, or for an audiobook how far its stages are open. */
	function openedWords(index, entry, counts) {
		const bp = knownProgress(index);
		if (!bp || entry.k !== 'book') return 'unlocked';
		const k = credit.openStage(index, counts);
		return k >= bp.stages ? 'open to the end' : `open to stage ${k} of ${bp.stages}`;
	}

	/**
	 * One line per Book Progress past the binding's item cursor, as takeItems reads it: the first
	 * inventory a binding sees, and the whole list a reconnect hands over again, tell nothing.
	 */
	function arrivalLines(b, index, client, items) {
		const bp = knownProgress(index);
		if (!bp || b.itemsSeen === null || b.itemsSeen > items.length) return [];
		const isProgress = (item) => Number(item && item.item) === bp.item;
		let have = items.slice(0, b.itemsSeen).filter(isProgress).length;
		const out = [];
		for (const item of items.slice(b.itemsSeen)) {
			if (!isProgress(item)) continue;
			have += 1;
			const k = 1 + have;
			let where = 'were open to the end already';
			if (k < bp.stages) where = `are open to stage ${k} of ${bp.stages}`;
			else if (k === bp.stages) where = 'are open to the end';
			out.push(`${ICON.book} ${code(b.slot)} got Book Progress from ${code(senderOf(client, item))}: its audiobooks ${where}.`);
		}
		return out;
	}

	/** Logged once a seed and slot: a block this bot cannot read keeps every audiobook check past stage 1 banked. */
	function noteUnreadProgress(b, index, seed) {
		const bp = index.bookProgress;
		if (!bp || bp.known) return;
		const key = JSON.stringify([seed, b.slot]);
		if (unreadProgress.has(key)) return;
		unreadProgress.add(key);
		log().info(`Plex Media: ${b.slot}'s seed has Book Progress this bot cannot read (${bp.why}), so it keeps every audiobook check past the first stage banked.`);
	}

	/**
	 * Location ids earned by one binding: new ones go out (unlocked), wait for a trap's hold to end
	 * (Buffering, or the title's Rights Expired), wait in the bank (locked, or the inventory is not
	 * known yet) or are dropped (locked under 'ignore'). What it sends, holds and banks joins the
	 * slot's own record (I24), and so do replayed ids: ones the room had checked already (another
	 * player's collect) that own lacks, with the inventory known only those of an open title. While
	 * the inventory is unknown, what it adds to own is noted in ownNoted for the next items to settle.
	 * @param {{quiet?: boolean}} [opts] quiet: no line per title, and lastCredit stays the player's own
	 *   (a polite exit)
	 * @returns {{sent: number, held: number, banked: number, staged: number, dropped: number, replayed: number,
	 *   provisional: boolean, entries: string[], until: number|null}} until: when the last of the held
	 *   ones goes out; replayed: the ids recorded in own that the room had checked; staged: the banked
	 *   ids of an open book that wait for their stage (counted in banked too)
	 */
	function creditIds(b, index, ids, at, source, { quiet = false } = {}) {
		const rt = runtimeOf(b.key);
		const pending = new Set(b.pending);
		const banked = new Set(b.banked);
		const held = new Set(b.held);
		const known = !!rt.counts;
		const own = ownSet(b, rt);
		const fresh = [];
		const replayed = [];
		for (const raw of ids) {
			const id = Number(raw);
			if (!Number.isSafeInteger(id) || id <= 0) continue;
			if (rt.checked.has(id)) {
				if (own && !own.has(id) && !replayed.includes(id) && (!known || openAt(b, rt, index, id))) replayed.push(id);
				continue;
			}
			if (pending.has(id) || banked.has(id) || held.has(id) || fresh.includes(id)) continue;
			fresh.push(id);
		}
		const out = { sent: 0, held: 0, banked: 0, staged: 0, dropped: 0, replayed: replayed.length, provisional: !known, entries: [], until: null };
		if (!fresh.length) {
			if (replayed.length) keepReplayed(b, rt, index, own, replayed);
			return out;
		}
		const t = now();
		const groups = byEntry(index, fresh);
		const sendable = [];
		const bank = [];
		const staged = new Set();
		let dropped = 0;
		for (const [entry, list] of groups) {
			out.entries.push(entryLabel(entry));
			if (!known) bank.push(...list);
			else if (credit.isUnlocked(entry, rt.counts, b.redeemed)) {
				// An open book's check in a stage Book Progress has not opened waits for it whatever
				// locked_watches says: the book is open, and only its stage is not (8.16).
				const closed = list.filter((id) => !credit.idOpen(index, entry, id, rt.counts, b.redeemed));
				const open = closed.length ? list.filter((id) => !closed.includes(id)) : list;
				if (open.length) sendable.push([entry, open]);
				bank.push(...closed);
				for (const id of closed) staged.add(id);
			} else if (index.lockedPolicy === 'bank') bank.push(...list);
			else dropped += list.length;
		}
		const { fields, send, hold, untilOf, until } = holdsFor(b, sendable, t);
		out.until = until;
		out.sent = send.length;
		out.held = hold.length;
		out.banked = bank.length;
		out.staged = staged.size;
		out.dropped = dropped;
		if (!send.length && !bank.length && !hold.length) {
			if (replayed.length) keepReplayed(b, rt, index, own, replayed);
			return out;
		}
		const title = out.entries[0];
		Object.assign(fields, { pending: [...b.pending, ...send], banked: [...b.banked, ...bank] });
		if (!quiet) fields.lastCredit = { at, title };
		if (hold.length) fields.held = [...b.held, ...hold];
		if (own) {
			const added = [...send, ...hold, ...bank, ...replayed].filter((id) => !own.has(id));
			if (added.length) fields.own = credit.packIds(union(own, added));
			if (added.length && !known) fields.ownNoted = [...b.ownNoted, ...added];
			// Every patch of lastCredit here moves ownAt too, so only code that keeps no own leaves it behind.
			Object.assign(fields, ownTags(b, fields.lastCredit ? creditTime(at) : lastCreditAt(b)));
		}
		if (rt.heardDirty) {
			fields.heard = rt.heard || {};
			rt.heardDirty = false;
		}
		if (rt.toldDirty && rt.told) {
			fields.told = rt.told;
			rt.toldDirty = false;
		}
		if ((fields.heard || fields.told) && !rt.toldDirty) disarmHeardFlush(rt);
		const next = store().bindings.patch(b.key, fields);
		listsChanged(b.key, { binding: next });
		if (send.length && rt.client) rt.client.sendChecks(send);
		record('apmedia-credit', { slot: b.slot, source, title, sent: send.length, held: hold.length, banked: bank.length, staged: staged.size });
		if (!known) {
			for (const [entry, list] of groups) rt.notes.push({ seed: rt.indexSeed, entryKey: contracts.entryKey(entry), ids: list });
			if (rt.notes.length > MAX_NOTES) rt.notes.splice(0, rt.notes.length - MAX_NOTES);
		} else if (!quiet) {
			const sentSet = new Set(send);
			const bankSet = new Set(bank);
			const holdSet = new Set(hold);
			for (const [entry, list] of groups) {
				announce(next, creditLine(next, entry, list.filter((id) => sentSet.has(id)), list.filter((id) => bankSet.has(id) && !staged.has(id)), rt.checked, pending, banked, {
					paused: list.filter((id) => holdSet.has(id)),
					until: untilOf.get(entry) || null,
					pausedBefore: held,
					staged: list.filter((id) => staged.has(id)),
				}));
			}
		}
		if (send.length || (replayed.length && goalPlayed(next, index))) maybeGoal(next, rt, index, false);
		if (hold.length) armHolds(next);
		return out;
	}

	function openAt(b, rt, index, id) {
		const entry = index.byLocation.get(id);
		return !!entry && credit.isUnlocked(entry, rt.counts, b.redeemed);
	}

	/**
	 * A credit that brought nothing new to send, hold or bank still records the ids another player's
	 * collect had checked, which the slot has now played itself.
	 */
	function keepReplayed(b, rt, index, own, replayed) {
		const fields = { own: credit.packIds(union(own, replayed)), ...ownTags(b, lastCreditAt(b)) };
		if (!rt.counts) fields.ownNoted = [...b.ownNoted, ...replayed];
		const next = store().bindings.patch(b.key, fields);
		// A title that stops reading collected can leave Watch.
		listsChanged(b.key, { binding: next });
		if (goalPlayed(next, index)) maybeGoal(next, rt, index, false);
	}

	/**
	 * Which checks of unlocked titles go out now and which a trap holds, while the traps are on: a
	 * title whose rights are out holds every check of its own, and Buffering holds new credit,
	 * starting on the first that would go out when it waits for one. A check that waited in the bank
	 * for a real unlock is not new credit.
	 * @param {Array<[object, number[]]>} groups unlocked titles with their ids
	 * @param {(id: number) => boolean} [isNew]
	 * @returns {{fields: object, send: number[], hold: number[], untilOf: Map<object, number>, until: number|null}}
	 *   fields: the Buffering it starts; until: when the last of the held ones goes out
	 */
	function holdsFor(b, groups, t, isNew = () => true) {
		const out = { fields: {}, send: [], hold: [], untilOf: new Map(), until: null };
		const holding = trapsOn();
		// Buffering waits for the slot's next credit that would go out, so it always holds something.
		if (holding && !(b.holdUntil > t) && b.holdMs > 0 && groups.some(([, list]) => list.some(isNew))) {
			out.fields.holdUntil = t + b.holdMs;
			out.fields.holdMs = 0;
		}
		const buffering = out.fields.holdUntil !== undefined ? out.fields.holdUntil : (b.holdUntil > t ? b.holdUntil : null);
		for (const [entry, list] of groups) {
			const k = contracts.entryKey(entry);
			const expiry = b.expired[k] > t ? b.expired[k] : null;
			let held = 0;
			for (const id of list) {
				if (holding && (expiry !== null || (buffering !== null && isNew(id)))) {
					out.hold.push(id);
					held += 1;
				} else {
					out.send.push(id);
				}
			}
			if (!held) continue;
			const until = Math.max(buffering || 0, expiry || 0);
			out.untilOf.set(entry, until);
			out.until = Math.max(out.until || 0, until);
		}
		return out;
	}

	/**
	 * The line one credit posts for one title.
	 * @param {{paused?: number[], until?: number|null, pausedBefore?: number[], staged?: number[]}} [opts]
	 *   staged: the credit's banked ids of an open book that wait for their stage (held: those waiting
	 *   for the title's unlock)
	 */
	function creditLine(b, entry, sent, held, checked, pendingBefore, bankedBefore, { paused = [], until = null, pausedBefore = [], staged = [] } = {}) {
		const mode = announceMode();
		const label = bold(entryLabel(entry));
		const verb = VERB[entry.k] || 'finished';
		const when = until ? ` until ${stamp(until)}` : '';
		if (staged.length) {
			const base = union(checked, pendingBefore, bankedBefore, pausedBefore);
			// Finished by this credit, its finish among what waits: the book is done once its last stage opens.
			if (!credit.entryDone(entry, base) && credit.entryDone(entry, union(base, sent, paused, staged))) {
				let what = `${plural(staged.length, 'check')} waiting for Book Progress`;
				if (sent.length) what = `${plural(sent.length, 'check')} sent and ${staged.length} waiting for Book Progress`;
				else if (paused.length) what = `${plural(paused.length, 'check')} held${when} and ${staged.length} waiting for Book Progress`;
				return `${ICON.book} ${code(b.slot)} finished ${label}, ${what}${lastStageOpens(b)}`;
			}
		}
		const waits = staged.length ? `, ${staged.length} waiting for Book Progress` : '';
		if (sent.length) {
			const base = union(checked, pendingBefore);
			if (!credit.entryDone(entry, base) && credit.entryDone(entry, union(base, sent))) {
				return `${ICON.done} ${code(b.slot)} ${verb} ${label}, ${plural(sent.length, 'check')} sent${waits}`;
			}
			return mode === 'all' ? `${ICON.progress} ${code(b.slot)} ${label}: ${plural(sent.length, 'check')} sent${waits}` : null;
		}
		if (paused.length) {
			const base = union(checked, pendingBefore, bankedBefore, pausedBefore);
			if (!credit.entryDone(entry, base) && credit.entryDone(entry, union(base, paused))) {
				return `${ICON.buffering} ${code(b.slot)} ${verb} ${label}, ${plural(paused.length, 'check')} held${when}${waits}`;
			}
			return mode === 'all' ? `${ICON.buffering} ${code(b.slot)} ${label}: ${plural(paused.length, 'check')} held${when}${waits}` : null;
		}
		if (held.length) {
			const base = union(checked, pendingBefore, bankedBefore);
			if (!credit.entryDone(entry, base) && credit.entryDone(entry, union(base, held))) {
				return `${ICON.locked} ${code(b.slot)} ${verb} ${label}, ${plural(held.length, 'check')} waiting for its unlock`;
			}
			return mode === 'all' ? `${ICON.locked} ${code(b.slot)} ${label}: ${plural(held.length, 'check')} waiting for its unlock` : null;
		}
		if (staged.length) return mode === 'all' ? `${ICON.book} ${code(b.slot)} ${label}: ${plural(staged.length, 'check')} waiting for Book Progress` : null;
		return null;
	}

	// Once sent, a goal goes again at every Connected before any count (the server keeps a goal, so a
	// repeat is harmless and one lost to a dropped socket is sent again), so goalIds decides only the
	// first send. Never announced: the relay posts the room's own Goal line.
	function maybeGoal(b, rt, index, always) {
		const client = rt.client;
		if (!b || !index || !client || !client.isReady) return;
		if (b.goalSent) {
			if (always) client.sendGoal();
			return;
		}
		const ids = goalIds(b, rt, index);
		if (!ids) return;
		const { done, goalCount } = credit.progress(index, ids);
		if (done < goalCount) return;
		if (!client.sendGoal()) return;
		store().bindings.patch(b.key, { goalSent: true });
		log().info(`Plex Media: ${b.slot} reached its goal (${done} of ${index.entries.length} finished, ${goalCount} needed).`);
		record('apmedia-goal', { slot: b.slot, done, goal: goalCount });
	}

	/**
	 * The ids the goal counts, which maybeGoal, statusRow and a polite exit's done check all take
	 * credit.progress over: every checked id, or under goalPlayed only those the slot's own record
	 * holds, and then none at all (null) while the inventory is unknown, since the next items can take
	 * ids back out of own.
	 */
	function goalIds(b, rt, index, checked = union(rt && rt.checked, b.pending), played = goalPlayed(b, index)) {
		if (!played) return checked;
		if (!rt || !rt.counts) return null;
		const own = ownSet(b, rt);
		const out = new Set();
		for (const id of checked) if (own.has(id)) out.add(id);
		return out;
	}

	// --- the game clients ------------------------------------------------------------------

	// The server matches a slot name exactly. A name linked before the watch had read the room is
	// put in the room's spelling once the watch knows it, rather than after an InvalidSlot refusal.
	function canonicalize(b) {
		let d = null;
		try {
			d = monitor().describeSlot(b.watchId, b.slot);
		} catch (_) {}
		if (!d || !d.known || !d.canonical || d.canonical === b.slot) return b;
		return store().bindings.patch(b.key, { slot: d.canonical }) || b;
	}

	function buildClient(binding, watch) {
		const rt = runtimeOf(binding.key);
		dropClient(rt);
		if (!running) return null;
		const b = canonicalize(binding);
		const Ctor = Client();
		const watchId = b.watchId;
		const client = new Ctor({
			label: `apmedia:${b.slot}`,
			slot: b.slot,
			resolveWatch: () => {
				const w = monitor().getWatch(watchId);
				return w ? { target: w.target, password: w.password || null } : null;
			},
			hasSlotData: (seed, slot) => store().cache.has(seed, slot),
			// Read from the store at each RoomInfo, not taken now: a binding linked before its first
			// Connected takes its seed then, and a host:port room can come back on another seed
			// under the same client.
			expectedSeed: () => {
				if (rt.adopt) return null;
				const current = store().bindings.get(b.key);
				return current ? current.seedName : null;
			},
			// Read at each Connect and updateTags: the switches, and the seed's own values, can change.
			linkTags: () => linkTagsFor(store().bindings.get(b.key)),
			now,
		});
		rt.client = client;
		rt.counts = null;
		rt.connection = 'connecting';
		rt.detail = null;
		rt.targetSig = signature(watch);
		if (watch.channelId) rt.channelId = String(watch.channelId);
		client.on('status', (s) => {
			if (rt.client !== client || !s) return;
			rt.connection = s.state;
			rt.detail = s.detail || null;
		});
		client.on('connected', (info) => queue(() => onConnected(rt, client, info), `${b.slot}'s connection`));
		client.on('items', (info) => queue(() => onItems(rt, client, info), `${b.slot}'s items`));
		client.on('checked', (info) => queue(() => onChecked(rt, client, info), `${b.slot}'s checks`));
		client.on('scouted', (info) => queue(() => onScouted(rt, client, info), `${b.slot}'s scout`));
		client.on('fatal', (info) => queue(() => onFatal(rt, client, info), `${b.slot}'s refusal`));
		client.on('orphaned', () => queue(() => onOrphaned(rt, client), `${b.slot}'s lost watch`));
		client.on('stale', (info) => queue(() => onAnotherSeed(rt, client, info), `${b.slot}'s new seed`));
		client.on('death', (info) => queue(() => onDeath(rt, client, info), `${b.slot}'s DeathLink`));
		client.on('traplink', (info) => queue(() => onTrapLink(rt, client, info), `${b.slot}'s TrapLink`));
		store().bindings.patch(b.key, {
			lastTarget: { target: watch.target || null, hasPassword: !!watch.password },
			watchChannelId: watch.channelId ? String(watch.channelId) : null,
		});
		client.start();
		return client;
	}

	// Never stop() then start() one client: packets still queued from its old socket would run.
	function dropClient(rt) {
		const client = rt.client;
		rt.client = null;
		rt.counts = null;
		rt.connection = 'stopped';
		if (!client) return;
		try {
			client.stop();
		} catch (_) {}
		client.removeAllListeners();
	}

	function onConnected(rt, client, info) {
		if (rt.client !== client) return;
		let b = store().bindings.get(rt.key);
		if (!b || !CREDITED.has(b.state)) {
			dropClient(rt);
			return;
		}
		const seed = info && info.seedName ? String(info.seedName) : null;
		if (!seed) {
			refuse(b, rt, 'seed', ['the room did not say which seed it runs']);
			return;
		}
		let adopting = false;
		if (b.seedName && seed !== b.seedName) {
			if (!rt.adopt) {
				goStale(b, rt, seed);
				return;
			}
			adopting = true;
		}
		// A binding is unique per watch, and two watches can point at one room: the same slot bound
		// twice would credit one list with two people's watching and spend its Wild Tickets twice.
		// The binding that holds the seed first keeps it.
		const twin = bindings().find((o) => o.key !== b.key && o.seedName === seed && CREDITED.has(o.state)
			&& o.slot.toLowerCase() === b.slot.toLowerCase() && !isDuplicate(o));
		if (twin) {
			refuse(b, rt, 'duplicate', [`watch #${twin.watchId}`]);
			return;
		}
		const sent = info.slotData || null;
		let index = rt.index && rt.indexSeed === seed ? rt.index : null;
		if (!index) {
			const slotData = sent || store().cache.read(seed, b.slot);
			if (!slotData) {
				// The cache said it held the copy, so this Connect asked for none; a fresh client asks.
				if (!rt.refetched) {
					rt.refetched = true;
					log().warn(`Plex Media: the cached slot_data of ${b.slot} went missing; reconnecting to fetch it.`);
					const watch = monitor().getWatch(b.watchId);
					if (watch) buildClient(b, watch);
					else orphan(b, rt);
					return;
				}
				refuse(b, rt, 'slot_data', ['the server sent no slot_data']);
				return;
			}
			try {
				index = credit.indexSlot(slotData);
			} catch (err) {
				// Not kept: with a copy in the cache the next Connect asks the room for none, so a retry
				// would read this one again; and a binding that never stored the seed leaves its copy
				// behind at unlink, since seed folders are released through the bindings' seedName.
				store().cache.drop(seed, b.slot);
				refuse(b, rt, 'slot_data', [errText(err)]);
				return;
			}
		}
		// Not before: a seed the slot cannot take (a duplicate, slot_data it cannot read) is refused
		// above, and the old seed's progress stays whole for a room that goes back to it.
		const wasRefused = b.state === 'refused';
		const back = rt.rejoin;
		const leaveEnded = adopting && !!b.leave;
		if (adopting) b = startOver(b, rt);
		rt.adopt = false;
		// startOver leaves seedName null too, so an adopting retry picks up what an unlink kept on the
		// seed it takes on. The rest of this Connected then runs on the kept lists.
		let restored = false;
		let keptTwin = null;
		if (!b.seedName) {
			const kept = restoreKept(b, rt, seed);
			if (kept) {
				b = kept.binding;
				keptTwin = kept.listsTwin;
				restored = true;
			}
		}
		// Written even with an index in hand: the server sends slot_data only when the cache said it
		// held none, so a copy that failed to save is saved now.
		if (sent) store().cache.write(seed, b.slot, sent);
		rt.refetched = false;
		rt.index = index;
		rt.indexSeed = seed;
		rt.badSeed = null;
		noteUnreadProgress(b, index, seed);
		rt.checked = new Set([...((info && info.checked) || [])].map(Number));
		rt.checkedSeed = seed;
		rt.counts = null;
		const pending = b.pending.filter((id) => !rt.checked.has(id));
		const banked = b.banked.filter((id) => !rt.checked.has(id));
		const held = b.held.filter((id) => !rt.checked.has(id));
		const fields = {};
		if (b.seedName !== seed) {
			// Nothing heard before a seed counts for it.
			fields.seedName = seed;
			fields.heard = {};
			forgetHeard(rt);
		}
		// The room never says who checked a location, so what it had checked by the first Connected
		// that records own (a binding from before own, a new seed, a relink that kept nothing) counts
		// as the slot's own. A credit while own was null left its ids in the lists this reads. An own a
		// rollback left behind (another seed's, or out of step with lastCredit) is unknown, and seeded the same way.
		if (typeof b.own !== 'string' || ownBehind(b, seed)) {
			Object.assign(fields, { own: credit.packIds(union(rt.checked, b.pending, b.banked, b.held)), ownSeed: seed, ownAt: lastCreditAt(b) });
			if (b.ownNoted.length) fields.ownNoted = [];
		}
		// A leave a rollback carried onto this seed was the old seed's.
		const leaveGone = !!b.leave && !!b.leave.seed && b.leave.seed !== seed;
		if (leaveGone) fields.leave = null;
		if (b.state !== 'active') {
			fields.state = 'active';
			fields.stateDetail = null;
			log().info(`Plex Media: ${b.slot} connected after its refusal.`);
		}
		if (pending.length !== b.pending.length) fields.pending = pending;
		if (banked.length !== b.banked.length) fields.banked = banked;
		if (held.length !== b.held.length) fields.held = held;
		const next = Object.keys(fields).length ? store().bindings.patch(b.key, fields) : b;
		// The first Connected of a seed learns its death_link and trap_link only from this slot_data,
		// after the Connect went out with the tags of no seed.
		if (typeof client.updateTags === 'function') client.updateTags();
		const sentNow = pending.length && client.sendChecks(pending) ? pending.length : 0;
		let toldRestore = false;
		if (wasRefused || back) {
			rt.rejoin = null;
			const seedNote = back && back.from === 'stale' ? (adopting ? 'new' : 'own') : null;
			toldRestore = restored && seedNote === 'new';
			notice(next, backLine(next, { sent: sentNow, seed: seedNote, restored: toldRestore, leaveEnded, listsTwin: keptTwin }));
			record('apmedia-reconnected', { slot: next.slot, watchId: next.watchId, from: back ? back.from : 'refused', sent: sentNow });
		}
		if (leaveEnded) record('apmedia-leave', { slot: next.slot, step: 'stop' });
		if (leaveGone) endLeave(next, b.leave, ' Its polite exit ended with the old seed.');
		if (restored) {
			if (!toldRestore) announce(next, restoredLine(next, keptTwin));
			record('apmedia-restored', { slot: next.slot, pending: next.pending.length, banked: next.banked.length, held: next.held.length, heard: Object.keys(next.heard).length });
		}
		maybeGoal(next, rt, index, true);
		maybeBackfill(next);
		holdsDue(next.key);
		// A scout sent on an earlier connection gets no answer on this one.
		if (rt.scouting && !scoutInFlight(rt)) rt.scouting = null;
		maybeScout(next, rt);
		sayLeaving(next, rt);
	}

	function onItems(rt, client, info) {
		if (rt.client !== client) return;
		const b = store().bindings.get(rt.key);
		const index = rt.index;
		if (!b || !CREDITED.has(b.state) || !index) return;
		const items = (info && Array.isArray(info.items)) ? info.items : [];
		rt.counts = credit.unitCounts(items, index);
		for (const line of arrivalLines(b, index, client, items)) announce(b, line);
		const settled = settleBank(b, rt, index);
		const next = settled.next;
		resolveNotes(next, rt, index);
		for (const line of settled.lines) announce(next, line);
		if (!next.welcomed) welcome(next, rt, index);
		maybeGoal(next, rt, index, false);
		listsChanged(next.key);
		takeItems(next.key, rt, index, client, items);
	}

	// Under 'ignore' the bank holds only credit from before the inventory was known; a title that
	// turned out locked earns nothing under that policy, so its share goes rather than waiting.
	// Credit banked only because the inventory was not known is new credit, so a trap's hold takes
	// it as it would have when it came.
	function settleBank(b, rt, index) {
		const provisional = new Set();
		for (const note of rt.notes) if (note.seed === rt.indexSeed) for (const id of note.ids) provisional.add(id);
		const unlocked = [];
		const keep = [];
		const dropped = [];
		for (const [entry, ids] of byEntry(index, b.banked)) {
			if (credit.isUnlocked(entry, rt.counts, b.redeemed)) {
				// An open book's ids in a stage still closed wait for it under either policy (8.16).
				const open = ids.filter((id) => credit.idOpen(index, entry, id, rt.counts, b.redeemed));
				if (open.length) unlocked.push([entry, open]);
				if (open.length < ids.length) keep.push(...ids.filter((id) => !open.includes(id)));
			} else if (index.lockedPolicy !== 'ignore') keep.push(...ids);
			else dropped.push(...ids);
		}
		const ownFields = settleOwn(b, rt, index, keep, dropped);
		if (!unlocked.length && keep.length === b.banked.length) {
			return { next: ownFields ? store().bindings.patch(b.key, ownFields) : b, lines: [] };
		}
		const split = holdsFor(b, unlocked, now(), (id) => provisional.has(id));
		const sent = new Set(split.send);
		const onHold = new Set(split.hold);
		const lines = [];
		for (const [entry, ids] of unlocked) {
			// A credit banked only because the inventory was not known yet is announced as what
			// it was (resolveNotes); the rest were waiting for this unlock. After a restart nothing
			// tells the two apart, and a title whose rights are out holds the rest too, so that hold
			// is announced here.
			const waited = ids.filter((id) => !provisional.has(id) && sent.has(id)).length;
			if (waited) lines.push(`${ICON.unlocked} ${code(b.slot)} ${bold(entryLabel(entry))} ${openedWords(index, entry, rt.counts)}, ${plural(waited, 'check')} sent`);
			const paused = ids.filter((id) => !provisional.has(id) && onHold.has(id));
			if (paused.length) {
				lines.push(creditLine(b, entry, [], [], rt.checked, b.pending, keep, { paused, until: split.untilOf.get(entry) || null, pausedBefore: b.held }));
			}
		}
		const fields = { ...split.fields, ...ownFields, pending: [...b.pending, ...split.send], banked: keep };
		if (split.hold.length) fields.held = [...b.held, ...split.hold];
		const next = store().bindings.patch(b.key, fields);
		if (split.send.length && rt.client) rt.client.sendChecks(split.send);
		if (split.hold.length) armHolds(next);
		return { next, lines };
	}

	/**
	 * What the items take out of own (I24): the banked ids they drop, and every id a credit noted while
	 * the inventory was unknown (ownNoted) whose title they find locked and that the bank does not
	 * keep, which a known inventory would never have given own. ownNoted empties in the same patch,
	 * so a restart in between loses none of them. Null when neither changes.
	 */
	function settleOwn(b, rt, index, keep, dropped) {
		const own = ownSet(b, rt);
		const fields = {};
		if (own) {
			const kept = new Set(keep);
			const out = new Set(dropped);
			for (const id of b.ownNoted) {
				const entry = index.byLocation.get(id);
				if (!kept.has(id) && !(entry && credit.isUnlocked(entry, rt.counts, b.redeemed))) out.add(id);
			}
			if ([...out].some((id) => own.has(id))) Object.assign(fields, { own: credit.packIds([...own].filter((id) => !out.has(id))), ...ownTags(b, lastCreditAt(b)) });
		}
		if (b.ownNoted.length) fields.ownNoted = [];
		return Object.keys(fields).length ? fields : null;
	}

	// Credit that came while the inventory was unknown: announced now, against what the room
	// reported, so a title already done before is not announced again. Ids the room had checked
	// already left pending and the bank on Connected, so they count as neither sent nor held.
	function resolveNotes(b, rt, index) {
		const notes = rt.notes.filter((note) => note.seed === rt.indexSeed);
		rt.notes = [];
		if (!notes.length) return;
		const merged = new Map();
		for (const note of notes) {
			const ids = merged.get(note.entryKey) || [];
			for (const id of note.ids) if (!ids.includes(id)) ids.push(id);
			merged.set(note.entryKey, ids);
		}
		const pending = new Set(b.pending);
		const banked = new Set(b.banked);
		const onHold = new Set(b.held);
		const t = now();
		for (const [entryKey, ids] of merged) {
			const entry = index.byKey.get(entryKey);
			if (!entry) continue;
			const sent = ids.filter((id) => pending.has(id));
			const waiting = ids.filter((id) => banked.has(id));
			const open = credit.isUnlocked(entry, rt.counts, b.redeemed);
			const staged = open ? waiting.filter((id) => !credit.idOpen(index, entry, id, rt.counts, b.redeemed)) : [];
			const held = waiting.filter((id) => !staged.includes(id));
			const paused = ids.filter((id) => onHold.has(id));
			const pendingBefore = [...pending].filter((id) => !sent.includes(id));
			const bankedBefore = [...banked].filter((id) => !waiting.includes(id));
			const pausedBefore = [...onHold].filter((id) => !paused.includes(id));
			const until = Math.max(b.holdUntil > t ? b.holdUntil : 0, b.expired[entryKey] > t ? b.expired[entryKey] : 0) || null;
			announce(b, creditLine(b, entry, sent, held, rt.checked, pendingBefore, bankedBefore, { paused, until, pausedBefore, staged }));
		}
	}

	function onChecked(rt, client, info) {
		if (rt.client !== client) return;
		// Taken before they are added: a real collect or release follows its new ids with a RoomUpdate
		// of every checked id of the world, which holds nothing new.
		const fresh = [];
		for (const raw of (info && info.ids) || []) {
			const id = Number(raw);
			if (!rt.checked.has(id)) fresh.push(id);
			rt.checked.add(id);
		}
		const b = store().bindings.get(rt.key);
		if (!b || !CREDITED.has(b.state)) return;
		const pending = b.pending.filter((id) => !rt.checked.has(id));
		const banked = b.banked.filter((id) => !rt.checked.has(id));
		const held = b.held.filter((id) => !rt.checked.has(id));
		const next = pending.length !== b.pending.length || banked.length !== b.banked.length || held.length !== b.held.length
			? store().bindings.patch(b.key, { pending, banked, held })
			: b;
		maybeGoal(next, rt, rt.index, false);
		// Another player's collect, the room's auto-collect or a release: ids the slot never sent.
		if (fresh.some((id) => !b.pending.includes(id))) listsChanged(next.key, { binding: next });
	}

	// --- waiting-on marks: what the slot's locations hold (I26) ----------------------------------
	//
	// One LocationScouts with create_as_hint 0 per seed per process, of exactly the locations the
	// client's last Connected named missing: the room keeps nothing of it, and MultiServer ends the
	// connection on an id outside the slot's world. The answer stays in memory, is never posted, logged
	// beyond its count or handed to the monitor or a describer, and only the slot's own player's private
	// list and status show what it says, as counts and receivers' names.

	/** One asked for on a connection that still lasts. */
	function scoutInFlight(rt) {
		const s = rt.scouting;
		return !!s && s.client === rt.client && s.connection === s.client.connection && !!s.client.connected;
	}

	/** The seed's scout, for the `waiting` switch or a polite exit, when none is held or in flight. */
	function maybeScout(b, rt) {
		if (!b || !rt || !b.seedName || !(switchOn(b, 'waiting') || b.leave)) return;
		const client = rt.client;
		if (!client || !client.isReady || typeof client.scout !== 'function') return;
		if ((rt.scout && rt.scout.seed === b.seedName) || scoutInFlight(rt)) return;
		const missing = [...client.missingLocations];
		if (!missing.length) {
			rt.scout = { seed: b.seedName, slotId: client.slotId, team: client.team, items: new Map(), names: new Map(), at: now() };
			rt.scouting = null;
			return;
		}
		if (client.scout(missing)) rt.scouting = { client, connection: client.connection, seed: b.seedName, at: now() };
	}

	function onScouted(rt, client, info) {
		if (rt.client !== client) return;
		const b = store().bindings.get(rt.key);
		if (!b) return;
		const tables = typeof client.lookupTables === 'function' ? client.lookupTables() : null;
		const items = new Map();
		const names = new Map();
		for (const found of (info && Array.isArray(info.locations)) ? info.locations : []) {
			const id = Number(found && found.location);
			const player = Number(found && found.player);
			if (!Number.isSafeInteger(id) || !Number.isSafeInteger(player)) continue;
			items.set(id, { player, flags: Number(found.flags) || 0 });
			if (!names.has(player)) names.set(player, (tables && tables.playerName(player)) || `Player ${player}`);
		}
		const seed = rt.scouting && rt.scouting.client === client ? rt.scouting.seed : b.seedName;
		rt.scout = { seed, slotId: client.slotId, team: client.team, items, names, at: now() };
		rt.scouting = null;
		log().info(`Plex Media: scouted ${items.size} locations of ${b.slot} (kept in memory only).`);
	}

	/**
	 * Per title handed in, its unearned locations whose item the seed's scout shows as a key item
	 * (flags & 1) of another player who has not goaled or released. An audiobook's location counts
	 * only while its stage is open (world 0.4.1's Book Progress): one in a later stage would only bank
	 * if it were played now.
	 * @param {Set<number>} earned earnedIds(b, rt), which every caller holds already
	 * @returns {Map<object, Map<number, number>>} entry -> receiver's slot id -> key items; marked titles only
	 */
	function waitingOf(b, rt, index, entries, earned) {
		const out = new Map();
		const scout = rt && rt.scout && rt.scout.seed === b.seedName ? rt.scout : null;
		if (!scout) return out;
		const { counts } = countsFor(rt, index);
		let done = null;
		try {
			const mon = monitor();
			done = typeof mon.doneSlots === 'function' ? mon.doneSlots(b.watchId) : null;
		} catch (_) {
			done = null;
		}
		const finished = new Set(done instanceof Set || Array.isArray(done) ? [...done].map(Number) : []);
		for (const entry of entries) {
			const where = credit.entryLocations(entry);
			let by = null;
			for (const id of [...where.main, ...where.checkpoints.map((cp) => cp.id)]) {
				const item = earned.has(id) || !credit.idOpen(index, entry, id, counts, b.redeemed) ? null : scout.items.get(id);
				if (!item || !(item.flags & 1) || item.player === scout.slotId || finished.has(item.player)) continue;
				if (!by) by = new Map();
				by.set(item.player, (by.get(item.player) || 0) + 1);
			}
			if (by) out.set(entry, by);
		}
		return out;
	}

	/** The receivers' names, most key items first, then in slot order. */
	function waitingNames(rt, by) {
		return [...by].sort((x, y) => y[1] - x[1] || x[0] - y[0]).map(([player]) => rt.scout.names.get(player) || `Player ${player}`);
	}

	function keyItems(by) {
		let n = 0;
		for (const count of by.values()) n += count;
		return n;
	}

	/** The marks go only to the slot's own player, with the switch on. */
	function marksFor(b, waitingFor, index) {
		return waitingFor !== null && waitingFor !== undefined && discordIdOf(b.userId) === discordIdOf(waitingFor) && switchOn(b, 'waiting', index);
	}

	function onFatal(rt, client, info) {
		if (rt.client !== client) return;
		const b = store().bindings.get(rt.key);
		if (!b) {
			dropClient(rt);
			return;
		}
		// The room's own words: kept short, since they are saved with the binding and shown in posts.
		const errors = Array.isArray(info && info.errors) ? info.errors.slice(0, 10).map((e) => clip(e, ROOM_TEXT)) : [];
		refuse(b, rt, clip((info && info.reason) || errors.join(', ') || 'refused', ROOM_TEXT), errors);
	}

	function onOrphaned(rt, client) {
		if (rt.client !== client) return;
		const b = store().bindings.get(rt.key);
		if (b) orphan(b, rt);
		else dropClient(rt);
	}

	function onAnotherSeed(rt, client, info) {
		if (rt.client !== client) return;
		const b = store().bindings.get(rt.key);
		if (!b || !CREDITED.has(b.state)) {
			dropClient(rt);
			return;
		}
		goStale(b, rt, info.seedName);
	}

	function fixFor(b, reason, errors) {
		const has = (name) => reason === name || errors.includes(name);
		if (has('InvalidSlot')) {
			let d = null;
			try {
				d = monitor().describeSlot(b.watchId, b.slot);
			} catch (_) {}
			if (d && d.known && d.canonical && d.canonical !== b.slot) {
				return `The room spells it ${code(d.canonical)}: \`/apmedia retry\` connects with that spelling.`;
			}
			if (d && d.known && !d.canonical) {
				return 'The room has no slot by that name, so it is probably on a new seed: link that seed\'s slot with `/apmedia link`.';
			}
			return `The room has no slot spelled exactly ${code(b.slot)}: check its case, then \`/apmedia retry\`, or link a new seed's slot with \`/apmedia link\`.`;
		}
		if (has('InvalidGame')) {
			return 'That slot plays another game in this room, not Plex Media: `/apmedia unlink` it and link the room\'s Plex Media slot.';
		}
		if (has('InvalidPassword')) {
			let managed = false;
			try {
				managed = !!(monitor().getWatch(b.watchId) || {}).managed;
			} catch (_) {}
			return managed
				? 'The room\'s password changed: set it in `/config` (Archipelago, Room password), then `/apmedia retry`.'
				: `The room's password changed: set it with \`${cfg().commandPrefix || '!'}ap password ${b.watchId} <password>\`, then \`/apmedia retry\`.`;
		}
		if (has('IncompatibleVersion')) {
			return `The room was hosted with an exact-version compatibility setting, and the bot's client reports ${clientVersion()}: host it with the default compatibility, then \`/apmedia retry\`.`;
		}
		if (reason === 'slot_data') {
			// The error can quote the room's own slot_data, and a room server can send any text.
			return `Its slot_data is not Plex Media data this bot can read (${code(clip(errors[0] || 'unknown', ROOM_TEXT))}): the seed may come from another version of the apworld.`;
		}
		if (reason === 'duplicate') {
			return `This seed's ${code(b.slot)} is linked on ${errors[0] || 'another watch'} already, and only that link counts: \`/apmedia unlink\` this one.`;
		}
		return 'Fix that, then `/apmedia retry`.';
	}

	function refuse(b, rt, reason, errors) {
		// A refusal met by a retry that was taking a new seed on: a plain retry expects the old seed
		// again, so the unlink question offers none for it.
		const adopting = rt.adopt === true;
		dropClient(rt);
		rt.adopt = false;
		rt.rejoin = null;
		const repeat = b.state === 'refused' && !!b.stateDetail && b.stateDetail.reason === reason;
		const fix = fixFor(b, reason, errors);
		const stateDetail = { reason, errors, at: now(), fix };
		if (adopting) stateDetail.adopting = true;
		store().bindings.patch(b.key, { state: 'refused', stateDetail });
		log().warn(`Plex Media: the room refused ${b.slot} (${reason}).`);
		record('apmedia-refused', { slot: b.slot, watchId: b.watchId, reason });
		// A start() retries every refused slot; the same refusal again needs no second notice.
		if (!repeat) notice(b, `${ICON.refused} ${code(b.slot)}: the room refused its Plex Media client (${code(reason)}). ${fix}`);
	}

	function orphan(b, rt) {
		dropClient(rt);
		rt.adopt = false;
		rt.rejoin = null;
		if (b.state === 'orphaned') return;
		// A watch number is never handed out twice, so only the /config room comes back as itself.
		const fix = b.watchId === 0
			? 'Once the Archipelago settings in `/config` are complete again: `/apmedia retry`.'
			: `Watch #${b.watchId} will not come back, so once the room is watched again: \`/apmedia unlink\` the slot and \`/apmedia link\` it on its new watch.`;
		store().bindings.patch(b.key, { state: 'orphaned', stateDetail: { reason: 'orphaned', errors: [], at: now(), fix } });
		log().warn(`Plex Media: watch #${b.watchId} of ${b.slot} is gone.`);
		record('apmedia-orphaned', { slot: b.slot, watchId: b.watchId });
		notice(b, `${ICON.orphaned} ${code(b.slot)}: watch #${b.watchId} is gone, so its Plex Media client stopped and nothing more counts for it. ${fix}`);
	}

	// A retried stale slot connected to a seed that is not its own: nothing of the old seed counts there.
	function startOver(b, rt) {
		speedBackNow(b);
		forgetTraps(rt);
		forgetSeed(rt);
		flying.delete(b.key);
		const next = store().bindings.patch(b.key, {
			seedName: null, pending: [], banked: [], redeemed: [], wildUsed: 0,
			goalSent: false, welcomed: false, lastCredit: null, backfillSeed: null, gapFromS: null, gapWindowS: null, gapSkip: null, heard: {},
			itemsSeen: null, held: [], holdUntil: null, holdMs: 0, expired: {}, armed: [], speedRestore: null,
			ffUsed: 0, rcUsed: 0, snackSpent: 0, bought: { fastForward: 0, remoteControl: 0 }, trades: 0,
			told: { titles: {}, songsAt: null, episodesAt: null }, own: null, ownNoted: [], ownSeed: null, ownAt: null, leave: null,
			// The playlists' ids stay, so the next sync refills them with the new seed's titles.
			plexLists: b.plexLists ? { ...b.plexLists, skip: [] } : null,
		});
		listsChanged(b.key, { binding: next });
		return next;
	}

	function goStale(b, rt, seed) {
		dropClient(rt);
		rt.rejoin = null;
		const fix = 'If the new seed has a Plex Media slot by this name, `/apmedia retry` takes that seed on (the old seed\'s progress does not carry over); if not, `/apmedia unlink` it. Should the room go back to the old seed, `/apmedia retry` picks that seed up again.';
		store().bindings.patch(b.key, {
			state: 'stale',
			stateDetail: { reason: 'stale', errors: [], at: now(), oldSeed: b.seedName, newSeed: seed, fix },
		});
		log().warn(`Plex Media: the room of ${b.slot} moved to another seed.`);
		record('apmedia-stale', { slot: b.slot, watchId: b.watchId });
		notice(b, `${ICON.stale} ${code(b.slot)}: the room is on another seed now, so this list from the old seed no longer counts. ${fix}`);
	}

	/**
	 * A binding with no seed yet (a new link, or a stale slot that adopted a new seed) takes what an
	 * unlink kept of this seed's slot for the same person, then drops the record.
	 *
	 * While it was unlinked the history poll may have read the player's account for another binding,
	 * and the poll marks every row it reads seen. A record whose history had been credited through
	 * some second sets gapFromS to the next one, and with the keys the poll had read by then also
	 * gapWindowS and gapSkip (7.6), which maybeBackfill reads from, once the account is consented and
	 * marked, until a read of it ends (a binding whose whole-seed read never ran gets that read
	 * instead), and a record no history had reached clears backfillSeed, so maybeBackfill reads the
	 * seed's whole history as for a new link. Credited history is never read twice: under
	 * locked_watches ignore that would credit plays that earned nothing when they were made.
	 * @returns {{binding: object, listsTwin: object|null}|null} the binding as patched, and the binding
	 *   whose Plex playlists kept the restored playlists switch off; null when nothing was kept for it
	 */
	function restoreKept(b, rt, seed) {
		let rec = null;
		try {
			rec = store().archive.get(seed, b.slot, b.userId);
		} catch (err) {
			log().warn(`Plex Media: could not read the progress kept for ${b.slot}:`, errText(err));
		}
		if (!rec || !rec.binding) return null;
		const fields = { seedName: seed };
		for (const name of KEPT_FIELDS) if (rec.binding[name] !== undefined) fields[name] = rec.binding[name];
		// What the player set on this link before its first Connected, or on the other seed before an
		// adopting retry, is the newer choice. setSwitch stores a switch set with no seed yet even when
		// it is the default, and setAnnounce marks an announce it set, since an on reads as the default.
		fields.switches = { ...rec.binding.switches, ...b.switches };
		// A kept record is no binding, so setSwitch let a slot of the same name on another watch turn
		// its playlists on meanwhile.
		const listsTwinOf = fields.switches.playlists === true ? listsTwin(b) : null;
		if (listsTwinOf) fields.switches = { ...fields.switches, playlists: false };
		if (b.announce === false || b.announceChosen === true) fields.announce = b.announce;
		if (typeof rec.creditedToS !== 'number') fields.backfillSeed = null;
		else if (fields.backfillSeed === seed) {
			fields.gapFromS = rec.creditedToS + 1;
			if (Array.isArray(rec.seenKeys)) {
				// A row that reached Plex late with an older viewedAt (an offline Plexamp play), and that
				// the poll read meanwhile for another binding, lies before creditedToS: the read starts a
				// window back and skips what the poll had read by the unlink (7.6). The window's start has
				// a field of its own, since code from before 7.6 (a rollback) reads gapFromS with no skip.
				fields.gapWindowS = Math.max(1, rec.creditedToS - require('./apMediaWatch.js').WINDOW_S);
				fields.gapSkip = rec.seenKeys;
			}
		}
		const next = store().bindings.patch(b.key, fields);
		// A copy loaded before this Connected holds none of the kept ranges, and its flush would
		// write over them.
		forgetHeard(rt);
		try {
			store().archive.remove(seed, b.slot, b.userId);
		} catch (err) {
			log().warn(`Plex Media: could not drop the progress kept for ${b.slot}:`, errText(err));
		}
		log().info(`Plex Media: ${next.slot} picked up the progress kept from its unlink.`);
		return { binding: next, listsTwin: listsTwinOf };
	}

	/** The sentence a restore that kept the playlists switch off ends with, '' without a twin. */
	function keptListsOff(twin) {
		return twin ? ` Its Plex playlists stay off: ${twinClause(twin)}.` : '';
	}

	function restoredLine(b, listsTwinOf = null) {
		const parts = [];
		const waiting = b.pending.length + b.banked.length + b.held.length;
		const titles = Object.keys(b.heard).length;
		if (waiting) parts.push(`${plural(waiting, 'check')} waiting`);
		if (titles) parts.push(`what was heard of ${plural(titles, 'title')}`);
		if (b.wildUsed) parts.push(`${plural(b.wildUsed, 'Wild Ticket')} used`);
		return `${ICON.restored} ${code(b.slot)} picked up its progress from before its unlink${parts.length ? `: ${parts.join(', ')}` : ''}.${keptListsOff(listsTwinOf)}`;
	}

	/**
	 * The line of a slot back in its room after a refusal or a retry.
	 * @param {{leaveEnded?: boolean, listsTwin?: object|null}} [opts] leaveEnded: a polite exit ended
	 *   with the old seed, which this line says instead of the stop line; listsTwin: the binding whose
	 *   Plex playlists kept a restored playlists switch off
	 */
	function backLine(b, { sent = 0, seed = null, restored = false, leaveEnded = false, listsTwin: listsTwinOf = null } = {}) {
		const earned = sent ? `; ${sent} ${sent === 1 ? 'check' : 'checks'} earned meanwhile ${sent === 1 ? 'was' : 'were'} sent` : '';
		if (seed === 'new') {
			const kept = restored ? ', and what was kept from an unlink on this seed came back' : '';
			const leaving = leaveEnded ? ' Its polite exit ended with the old seed.' : '';
			return `${ICON.connected} ${code(b.slot)} is connected again, on the room's new seed: the old seed's progress does not carry over${kept}.${leaving}${keptListsOff(listsTwinOf)}`;
		}
		if (seed === 'own') return `${ICON.connected} ${code(b.slot)} is connected again, back on its own seed with nothing lost${earned}.`;
		return `${ICON.connected} ${code(b.slot)} is connected again${earned}.`;
	}

	/** Whether the binding's player holds the slot's `!ap claim`, which /apmedia link takes when it is free. */
	function holdsClaim(b) {
		let claims = null;
		try {
			const mon = monitor();
			claims = typeof mon.listClaims === 'function' ? mon.listClaims(b.watchId) : null;
		} catch (_) {}
		if (!Array.isArray(claims)) return false;
		const slot = b.slot.trim().toLowerCase();
		return claims.some((c) => !!c && String(c.userId) === b.userId && String(c.slot || '').trim().toLowerCase() === slot);
	}

	function welcome(b, rt, index) {
		const next = store().bindings.patch(b.key, { welcomed: true });
		const checked = union(rt.checked, b.pending);
		const open = index.entries.filter((e) => credit.entryStatus(e, rt.counts, b.redeemed, checked) === 'ready');
		const shown = open.slice(0, WELCOME_TITLES).map((e) => `${md(entryLabel(e))} (${formatDuration(e.d)})`);
		const more = open.length > shown.length ? `, and ${open.length - shown.length} more` : '';
		const titles = shown.length ? `: ${shown.join(', ')}${more}` : '';
		const account = accountOf(b.userId);
		const videos = index.entries.filter((e) => e.k === 'movie' || e.k === 'episode').length;
		let plex;
		if (account && account.consent === 'granted') {
			// The channel is public, and the Plex account names are the owner's to hand out (the
			// account list goes only to them): /apmedia status names it to the player.
			plex = account.implicit ? `Plex account: ${accountText(account)}.` : 'Plex account: linked.';
		} else {
			const why = account ? 'waiting for its consent' : 'none';
			plex = `Plex account: ${why}, so only Discord listening counts for now${videos ? `, and its ${plural(videos, 'video title')} need one` : ''} (the owner links one with \`/apmedia account\`).`;
		}
		const prefix = cfg().commandPrefix || '!';
		const id = b.watchId === 0 ? '' : `${b.watchId} `;
		const hintPings = commandCode(`${prefix}ap hintpings ${id}${b.slot} dm`);
		const lines = [
			`${ICON.welcome} ${code(b.slot)} is in the game with ${open.length} of ${plural(index.entries.length, 'title')} open${titles}. Goal: finish ${index.goalCount}.`,
			plex,
			holdsClaim(b)
				? `\`/apmedia list\` shows the list. To hear when someone needs a title of yours: ${hintPings}.`
				: `\`/apmedia list\` shows the list. To hear when someone needs a title of yours: ${commandCode(`${prefix}ap claim ${id}${b.slot}`)}, then ${hintPings}.`,
		];
		const pool = poolText(index);
		if (pool) lines.push(pool);
		const bp = knownProgress(index);
		if (bp) {
			// Book Progress that came before the link posted no arrival, so the line says where the stages are.
			const k = credit.openStage(index, rt.counts);
			const where = k >= bp.stages ? 'open to the end now' : `open to stage ${k} now`;
			lines.push(`${ICON.book} Book Progress: its audiobooks open in ${bp.stages} stages, ${where}; each Book Progress from the multiworld opens the next stage of every one, ${bp.stages - 1} in all.`);
		}
		announce(next, lines.join('\n'));
	}

	/**
	 * What the slot's own pool holds, as slot_data's pool says (world 0.3.0): its useful items, its
	 * snacks and its traps, and the Snack Bar's terms. Null for an older seed, which has none of them.
	 */
	function poolText(index) {
		const pool = index.pool;
		if (!pool) return null;
		const parts = [];
		const bp = knownProgress(index);
		// The item's name stays as it is in a count: 3 Book Progress.
		if (bp) parts.push(`${bp.stages - 1} Book Progress`);
		if (pool.wildTickets) parts.push(plural(pool.wildTickets, 'Wild Ticket'));
		if (pool.fastForwards) parts.push(plural(pool.fastForwards, 'Fast Forward'));
		if (pool.remoteControls) parts.push(plural(pool.remoteControls, 'Remote Control'));
		if (pool.snacks) parts.push(plural(pool.snacks, 'snack'));
		const traps = Object.entries(pool.traps).filter(([, n]) => n > 0);
		const count = traps.reduce((sum, [, n]) => sum + n, 0);
		parts.push(count ? `${plural(count, 'trap')} (${traps.map(([key, n]) => `${n} ${TRAP_NAMES[key]}`).join(', ')})` : 'no traps');
		const listed = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
		const bar = index.snackBar && index.snackBar.trades > 0
			? ` The Snack Bar trades ${plural(index.snackBar.price, 'snack')} for a Fast Forward or a Remote Control, ${plural(index.snackBar.trades, 'time')} (\`/apmedia snackbar\`).`
			: '';
		return `In its pool: ${listed}.${bar}`;
	}

	// --- traps and useful items --------------------------------------------------------------
	//
	// An item acts once: itemsSeen counts how much of the room's item list the binding has acted on,
	// since every reconnect sends the whole list again. Holds and armed traps live on the binding, so
	// they outlast a restart. Checks are only ever held, never dropped: a hold ends by its timer, at
	// the next start when it is overdue, or by a Remote Control. What the bot plays is changed only
	// through the trap runner (helpers/apMediaTraps.js), and outside the queue.

	function trapsOn() {
		return cfg().apMediaTraps !== false;
	}

	function voiceTrapsOn() {
		return cfg().apMediaVoiceTraps !== false;
	}

	/** The switch a line names when one being off ends a voice or book trap: apMediaTraps off covers every trap. */
	function offWords() {
		return trapsOn() ? 'voice traps are off on this server' : 'traps are off on this server';
	}

	function givenRunner() {
		return deps.trapRunner && typeof deps.trapRunner === 'object' ? deps.trapRunner : null;
	}

	/** The trap runner, made on first use; null while helpers/apMediaTraps.js cannot load. */
	function runner() {
		const given = givenRunner();
		if (given) return given;
		if (runnerMade) return runnerMade;
		if (runnerFailed) return null;
		try {
			const make = typeof deps.trapRunner === 'function' ? deps.trapRunner : require('./apMediaTraps.js').createTrapRunner;
			runnerMade = make({
				getBot: () => kept.bot,
				getBooks: () => (kept.bot && kept.bot.books) || null,
				pms: pms(),
				settings: cfg,
				logger: log(),
				timers: trapTimers(),
				now,
				onEnd: effectEnded,
			});
		} catch (err) {
			runnerFailed = true;
			log().warn('Plex Media: the voice and audiobook traps are not available:', errText(err));
			return null;
		}
		return runnerMade;
	}

	function stopRunner() {
		const r = givenRunner() || runnerMade;
		runnerMade = null;
		runnerFailed = false;
		if (!r || typeof r.stop !== 'function') return;
		try {
			r.stop();
		} catch (err) {
			log().warn('Plex Media: the trap runner did not stop cleanly:', errText(err));
		}
	}

	function listeningOf(r, userId) {
		if (!r || typeof r.listening !== 'function') return null;
		try {
			return r.listening(userId) || null;
		} catch (err) {
			log().warn('Plex Media: the trap runner could not tell who is listening:', errText(err));
			return null;
		}
	}

	/** Work a trap starts outside the queue; awaited by _internal.trapsIdle. */
	function background(task) {
		const work = Promise.resolve()
			.then(task)
			.catch((err) => log().warn('Plex Media: a trap effect failed:', errText(err)));
		trapWork.add(work);
		work.then(() => trapWork.delete(work));
		return work;
	}

	/** Who sent an item, as the room names them; player 0 is the server (a start inventory). */
	function senderOf(client, item) {
		const player = Number(item && item.player);
		if (player === 0) return 'Archipelago';
		const team = client && Number.isInteger(client.team) ? client.team : 0;
		const name = client && client.players instanceof Map ? client.players.get(`${team}:${player}`) : null;
		return name ? String(name) : `player ${Number.isFinite(player) ? player : '?'}`;
	}

	/** Fast Forwards and Remote Controls: received, bought at the Snack Bar, used, and available. */
	function usefulOf(b, counts) {
		const received = (counts && counts.useful) || { fastForward: 0, remoteControl: 0 };
		const one = (kind, used) => {
			const got = Number(received[kind]) || 0;
			const bought = b.bought[kind];
			return { received: got, bought, used, available: Math.max(0, got + bought - used) };
		};
		return { fastForward: one('fastForward', b.ffUsed), remoteControl: one('remoteControl', b.rcUsed) };
	}

	/**
	 * The room's item list after the binding's cursor: each trap, Remote Control and Fast Forward in
	 * it acts here once. The first inventory a binding sees only sets the cursor, so a late link, or a
	 * binding from before the cursor existed, fires no backlog.
	 */
	function takeItems(key, rt, index, client, items) {
		const b = store().bindings.get(key);
		if (!b || !CREDITED.has(b.state)) return;
		const total = items.length;
		if (b.itemsSeen === null || b.itemsSeen > total) {
			store().bindings.patch(key, { itemsSeen: total });
			return;
		}
		if (b.itemsSeen === total) return;
		const ids = index.items;
		const t = now();
		const w = trapState(b);
		let remotes = b.bought.remoteControl - b.rcUsed;
		for (const item of items.slice(0, b.itemsSeen)) {
			if (ids.remoteControl !== null && Number(item && item.item) === ids.remoteControl) remotes += 1;
		}
		const said = [];
		const uses = [];
		const dodged = [];
		const fizzled = [];
		const voiceOff = [];
		const full = [];
		// The holds that took hold, for TrapLink, and the titles a Rights Expired took, for Plex stops.
		const fired = [];
		const expiredTitles = [];
		let live = 0;
		let armedNew = false;
		for (const item of items.slice(b.itemsSeen)) {
			const id = Number(item && item.item);
			const from = senderOf(client, item);
			if (ids.remoteControl !== null && id === ids.remoteControl) {
				remotes += 1;
				const use = remoteOn(b, rt, w, t);
				if (use) {
					use.from = from;
					remotes -= 1;
					w.rcUsed += 1;
					uses.push(use);
					said.push(use);
				} else {
					said.push(`${ICON.remote} ${code(b.slot)} got a Remote Control from ${code(from)}: it blocks the next trap.`);
				}
				continue;
			}
			if (ids.fastForward !== null && id === ids.fastForward) {
				const how = index.strict ? 'counts 10 minutes of a title as heard' : 'earns a title\'s next checkpoint';
				said.push(`${ICON.forward} ${code(b.slot)} got a Fast Forward from ${code(from)}: \`/apmedia ff\` ${how}.`);
				continue;
			}
			const kind = ids.traps.get(id);
			if (!kind) continue;
			// A trap that can do nothing takes no burst place and no Remote Control.
			if (!trapsOn()) {
				fizzled.push({ kind, from });
				continue;
			}
			if (!HOLD_TRAPS.has(kind) && !voiceTrapsOn()) {
				voiceOff.push({ kind, from });
				continue;
			}
			if (!HOLD_TRAPS.has(kind) && w.armed.length >= ARMED_MAX) {
				full.push({ kind, from });
				continue;
			}
			const entry = kind === 'rights_expired' ? expiryPick(b, rt, index, w.expired, t) : null;
			if (kind === 'rights_expired' && !entry) {
				said.push(`${ICON.expired} ${code(b.slot)} got ${TRAP_NAMES[kind]} from ${code(from)}, but none of its titles is open to lose.`);
				record('apmedia-trap', { slot: b.slot, trap: kind, from, outcome: 'fizzled' });
				continue;
			}
			if (live >= BURST) {
				dodged.push({ kind, from });
				continue;
			}
			live += 1;
			if (remotes > 0) {
				remotes -= 1;
				w.rcUsed += 1;
				said.push(`${ICON.remote} ${code(b.slot)}: Remote Control blocked ${TRAP_NAMES[kind]} from ${code(from)}.`);
				record('apmedia-trap', { slot: b.slot, trap: kind, from, outcome: 'blocked' });
				continue;
			}
			const hit = trapHits(b, w, kind, from, t, entry);
			if (hit.armed) armedNew = true;
			if (hit.line) {
				said.push(hit.line);
				fired.push(kind);
				if (kind === 'rights_expired') expiredTitles.push(entry);
			}
			record('apmedia-trap', { slot: b.slot, trap: kind, from, outcome: hit.armed ? 'armed' : 'hit' });
		}
		for (const x of [...fizzled, ...voiceOff, ...full]) record('apmedia-trap', { slot: b.slot, trap: x.kind, from: x.from, outcome: 'fizzled' });
		for (const x of dodged) record('apmedia-trap', { slot: b.slot, trap: x.kind, from: x.from, outcome: 'dodged' });
		const next = writeTrapState(b, w, { itemsSeen: total });
		sendTrapLinks(next, rt, fired);
		if (expiredTitles.length && plexOn(next, 'stops')) expiredStops(next, expiredTitles);
		const done = finishRemotes(next, rt, index, uses);
		for (const x of said) {
			const line = typeof x === 'string' ? x : done.lines.get(x);
			if (line) announce(done.next, line);
		}
		if (fizzled.length) announce(done.next, `${ICON.trap} ${code(done.next.slot)}: ${trapList(fizzled)} fizzled: traps are off on this server.`);
		if (voiceOff.length) announce(done.next, `${ICON.trap} ${code(done.next.slot)}: ${trapList(voiceOff)} fizzled: voice traps are off on this server.`);
		if (full.length) announce(done.next, `${ICON.trap} ${code(done.next.slot)}: ${trapList(full)} fizzled: ${ARMED_MAX} traps already wait to hit.`);
		if (dodged.length) announce(done.next, `${ICON.dodged} ${code(done.next.slot)} dodged ${trapList(dodged)}: at most ${BURST} traps hit at once.`);
		armHolds(done.next);
		if (armedNew) tryArmed(key);
	}

	/** The binding's trap state as a copy to change: holds, armed traps, Remote Controls used. */
	function trapState(b) {
		return { holdUntil: b.holdUntil, holdMs: b.holdMs, expired: { ...b.expired }, armed: b.armed.slice(), rcUsed: b.rcUsed, ending: false };
	}

	function writeTrapState(b, w, extra = {}) {
		const fields = { ...extra };
		if (w.holdUntil !== b.holdUntil) fields.holdUntil = w.holdUntil;
		if (w.holdMs !== b.holdMs) fields.holdMs = w.holdMs;
		if (JSON.stringify(w.expired) !== JSON.stringify(b.expired)) fields.expired = w.expired;
		if (JSON.stringify(w.armed) !== JSON.stringify(b.armed)) fields.armed = w.armed;
		if (w.rcUsed !== b.rcUsed) fields.rcUsed = w.rcUsed;
		return Object.keys(fields).length ? store().bindings.patch(b.key, fields) : b;
	}

	/**
	 * What one Remote Control ends, on the working copy w: Buffering (running, or waiting for its
	 * first check), else the Rights Expired that ends last, else the effect playing for the slot's
	 * player that no other Remote Control is ending, else the oldest trap waiting for a listen that the
	 * runner is not playing right now. Null when no trap is on: it is kept.
	 */
	function remoteOn(b, rt, w, t) {
		if (w.holdUntil > t || w.holdMs > 0) {
			w.holdUntil = null;
			w.holdMs = 0;
			return { hold: 'buffering' };
		}
		const titles = Object.entries(w.expired).filter(([, until]) => until > t).sort((x, y) => y[1] - x[1]);
		if (titles.length) {
			delete w.expired[titles[0][0]];
			return { hold: 'title', key: titles[0][0] };
		}
		if (!w.ending && (b.speedRestore || (effectOn(rt, t) && !rt.effect.remoteEnding))) {
			w.ending = true;
			return { effect: true };
		}
		const i = blockable(b.key, w.armed);
		if (i >= 0) return { blocked: w.armed.splice(i, 1)[0] };
		return null;
	}

	/**
	 * After the write: the checks a Remote Control freed go out, and each use gets its line. A running
	 * effect is ended outside the queue, and its line comes once it has.
	 * @returns {{next: object, lines: Map<object, string>}}
	 */
	function finishRemotes(b, rt, index, uses) {
		const lines = new Map();
		let next = b;
		let released = null;
		if (uses.some((use) => use.hold)) {
			released = releaseHolds(b, rt, index);
			next = released.next;
		}
		const titleKeys = uses.filter((use) => use.hold === 'title').map((use) => use.key);
		const head = `${ICON.remote} ${code(next.slot)}: Remote Control`;
		for (const use of uses) {
			if (use.blocked) {
				lines.set(use, `${head} blocked ${TRAP_NAMES[use.blocked.kind]} from ${code(use.blocked.from)}${use.blocked.linked ? ' (TrapLink)' : ''}.`);
				record('apmedia-trap', { slot: next.slot, trap: use.blocked.kind, from: use.blocked.from, outcome: 'blocked' });
			} else if (use.hold === 'buffering') {
				let n = released ? released.sent : 0;
				for (const k of titleKeys) n -= (released && released.byTitle.get(k)) || 0;
				lines.set(use, `${head} ended Buffering${n > 0 ? `, ${plural(n, 'check')} sent` : ''}.`);
			} else if (use.hold === 'title') {
				const entry = index.byKey.get(use.key);
				const n = (released && released.byTitle.get(use.key)) || 0;
				lines.set(use, `${head} ended Rights Expired on ${bold(entry ? entryLabel(entry) : use.key)}${n ? `, ${plural(n, 'check')} sent` : ''}.`);
			} else if (use.effect) {
				endEffect(next.key, use.from || null);
			}
		}
		return { next, lines };
	}

	/**
	 * One trap that hits, on the working copy w. Buffering and Rights Expired hold checks (entry: the
	 * title Rights Expired takes); the voice and book traps are armed and tried at once, outside the
	 * queue, and takeItems has fizzled one with no room left to arm it.
	 * @param {string} [via] what the line adds after the sender: a linked Buffering's TrapLink clause
	 * @returns {{line?: string, armed?: boolean}}
	 */
	function trapHits(b, w, kind, from, t, entry, via = '') {
		const got = `${code(b.slot)} got ${TRAP_NAMES[kind]} from ${code(from)}${via}`;
		if (kind === 'buffering') {
			if (w.holdUntil > t) {
				w.holdUntil = Math.min(w.holdUntil + BUFFERING_MS, t + BUFFERING_MAX_MS);
				return { line: `${ICON.buffering} ${got}: its checks wait until ${stamp(w.holdUntil)}.` };
			}
			w.holdMs = Math.min(w.holdMs + BUFFERING_MS, BUFFERING_MAX_MS);
			return { line: `${ICON.buffering} ${got}: the checks of its next credit wait ${Math.round(w.holdMs / MINUTE_MS)} minutes.` };
		}
		if (kind === 'rights_expired') {
			const k = contracts.entryKey(entry);
			w.expired[k] = Math.max(w.expired[k] || 0, t + EXPIRED_MS);
			return { line: `${ICON.expired} ${got}: the checks of ${bold(entryLabel(entry))} wait until ${stamp(w.expired[k])}.` };
		}
		w.armed.push({ kind, at: t, from, told: false });
		return { armed: true };
	}

	/**
	 * The title Rights Expired takes: the one the slot's player has playing now (a Plex session of the
	 * consented account, their book session, or a list track the bot plays in voice for them), else
	 * the first ready title in list order not under a hold already. Only a ready title, or an open one
	 * another player's collect checked that still has checkpoints to earn, has credit to hold; one
	 * checked whole has none, whatever `played` says.
	 */
	function expiryPick(b, rt, index, expired, t) {
		const checked = union(rt.checked, b.pending, b.held);
		const sets = slotSets(b, rt);
		const ready = (entry) => {
			if (!entry) return false;
			const status = credit.entryStatus(entry, rt.counts, b.redeemed, checked);
			return status === 'ready' || (status === 'done' && isCollected(b, entry, sets) && collectedLeft(entry, sets) > 0
				&& credit.isUnlocked(entry, rt.counts, b.redeemed));
		};
		const playing = playingNow(b, index).find(ready);
		if (playing) return playing;
		const open = index.entries.filter(ready);
		return open.find((entry) => !(expired[contracts.entryKey(entry)] > t)) || open[0] || null;
	}

	function playingNow(b, index) {
		const out = [];
		const account = accountOf(b.userId);
		if (watcher && account && account.consent === 'granted') {
			const last = watcher.lastSession(account.accountId);
			if (last && now() - Number(last.at) <= sessionFreshMs()) {
				out.push(...credit.hitsFor(index, { ratingKey: last.ratingKey }).map((hit) => hit.entry));
			}
		}
		const books = kept.bot && kept.bot.books;
		if (books && typeof books.sessions === 'function') {
			let sessions = [];
			try {
				sessions = books.sessions() || [];
			} catch (_) {}
			for (const s of sessions) {
				if (!s || String(s.userId) !== b.userId || s.state === 'ended') continue;
				for (const workId of bookWorkIds(s.workId)) {
					const hits = credit.hitsFor(index, { workId });
					if (!hits.length) continue;
					out.push(...hits.map((hit) => hit.entry));
					break;
				}
			}
		}
		const where = listeningOf(runner(), b.userId);
		const queue0 = where && where.where === 'music' && kept.bot && Array.isArray(kept.bot.songQueue) ? kept.bot.songQueue[0] : null;
		if (queue0 && !queue0.secret) out.push(...credit.hitsFor(index, voiceModule().identify(queue0)).map((hit) => hit.entry));
		return out;
	}

	// A session sample is live for two polls of apMediaSessionSeconds, with a little slack.
	function sessionFreshMs() {
		const seconds = Number(cfg().apMediaSessionSeconds);
		return 2 * (Number.isFinite(seconds) && seconds > 0 ? seconds : contracts.SETTINGS.apMediaSessionSeconds.default) * 1000 + 5000;
	}

	/** A book session's work id with the catalog's current id and old ids, as apMediaBooks sends them. */
	function bookWorkIds(raw) {
		const id = raw === undefined || raw === null ? '' : String(raw);
		const out = [];
		let work = null;
		try {
			work = id ? catalogStore().work(id) : null;
		} catch (_) {}
		const add = (x) => {
			if (x !== undefined && x !== null && String(x) && !out.includes(String(x))) out.push(String(x));
		};
		if (work) {
			add(work.id);
			for (const alias of Array.isArray(work.aliases) ? work.aliases : []) add(alias);
		}
		add(id);
		return out;
	}

	/**
	 * Held checks whose hold is over go out: none while Buffering runs, and none of a title whose
	 * rights are still out. Holds whose time has come are cleared on the way.
	 * @param {{all?: boolean}} [opts] all: every hold ends now (the traps were turned off)
	 * @returns {{next: object, sent: number, byTitle: Map<string, number>, bufferingOver: boolean, titlesOver: string[]}}
	 */
	function releaseHolds(b, rt, index, { all = false } = {}) {
		const t = now();
		const fields = {};
		const titlesOver = [];
		const expired = {};
		for (const [k, until] of Object.entries(b.expired)) {
			if (all || until <= t) titlesOver.push(k);
			else expired[k] = until;
		}
		if (titlesOver.length) fields.expired = expired;
		let bufferingOver = false;
		if (b.holdUntil !== null && (all || b.holdUntil <= t)) {
			fields.holdUntil = null;
			bufferingOver = true;
		}
		if (all && b.holdMs) fields.holdMs = 0;
		const buffering = fields.holdUntil === undefined && b.holdUntil > t;
		const go = [];
		const stay = [];
		const byTitle = new Map();
		for (const id of b.held) {
			const entry = index.byLocation.get(id);
			const k = entry ? contracts.entryKey(entry) : null;
			if (!all && (buffering || (k !== null && expired[k] > t))) {
				stay.push(id);
				continue;
			}
			go.push(id);
			if (k !== null) byTitle.set(k, (byTitle.get(k) || 0) + 1);
		}
		if (go.length) {
			fields.held = stay;
			fields.pending = [...b.pending, ...go];
			// A polite exit's held title and its next never go out together, whatever the hold's length.
			if (b.leave) fields.leave = { ...b.leave, next: t + LEAVE_EVERY_MS };
		}
		if (!Object.keys(fields).length) return { next: b, sent: 0, byTitle, bufferingOver, titlesOver };
		const next = store().bindings.patch(b.key, fields);
		if (go.length && rt.client) rt.client.sendChecks(go);
		if (go.length) maybeGoal(next, rt, index, false);
		// Held ids count as earned but not as checked: a title finished under a hold turns done only now.
		if (go.length) listsChanged(next.key, { binding: next });
		return { next, sent: go.length, byTitle, bufferingOver, titlesOver };
	}

	// A retried stale slot's holds and armed traps belong to a seed that its next Connected may still
	// clear, so they wait for it.
	function undecided(key) {
		const rt = runtimes.get(key);
		return !!(rt && rt.adopt);
	}

	/** In the queue: the binding's holds that are due end, with a line each, and its hold timer is set again. */
	function holdsDue(key, { all = false } = {}) {
		const b = store().bindings.get(key);
		if (!b) return;
		const index = indexFor(b);
		const any = b.held.length || b.holdUntil !== null || b.holdMs > 0 || Object.keys(b.expired).length;
		if (!index || !CREDITED.has(b.state) || !any || undecided(key)) {
			armHolds(b);
			return;
		}
		const r = releaseHolds(b, runtimeOf(key), index, { all });
		const head = code(r.next.slot);
		if (all) {
			if (r.bufferingOver || r.titlesOver.length || b.holdMs > 0) {
				announce(r.next, `${ICON.buffering} ${head}: traps are off on this server, so its holds ended${r.sent ? `, ${plural(r.sent, 'check')} sent` : ''}.`);
			}
		} else {
			let rest = r.sent;
			const titleLines = [];
			for (const k of r.titlesOver) {
				const n = r.byTitle.get(k) || 0;
				rest -= n;
				const entry = index.byKey.get(k);
				titleLines.push(`${ICON.expired} ${head}: the rights to ${bold(entry ? entryLabel(entry) : k)} are back${n ? `, ${plural(n, 'check')} sent` : ''}.`);
			}
			if (r.bufferingOver) announce(r.next, `${ICON.buffering} ${head}: Buffering is over${rest > 0 ? `, ${plural(rest, 'check')} sent` : ''}.`);
			for (const line of titleLines) announce(r.next, line);
		}
		armHolds(r.next);
	}

	/**
	 * The timer for the binding's next hold to end. Only an end still to come gets one: an overdue hold
	 * that could not end (no index, or a stale slot) waits for the start, the Connected or the minute
	 * check that can end it, rather than a timer firing again at once.
	 */
	function armHolds(b) {
		if (!b) return;
		const rt = runtimeOf(b.key);
		if (rt.holdTimer) trapTimers().clearTimeout(rt.holdTimer);
		rt.holdTimer = null;
		if (!running) return;
		const t = now();
		const times = Object.values(b.expired).filter((until) => until > t);
		if (b.holdUntil !== null && b.holdUntil > t) times.push(b.holdUntil);
		if (!times.length) return;
		const key = b.key;
		const handle = trapTimers().setTimeout(() => {
			if (rt.holdTimer !== handle) return;
			rt.holdTimer = null;
			queue(() => holdsDue(key), `${b.slot}'s holds`);
		}, Math.min(...times) - t);
		if (handle && typeof handle.unref === 'function') handle.unref();
		rt.holdTimer = handle;
	}

	/** Try the armed traps of the bindings `filter` picks; a binding with a pass running is skipped. */
	function nudgeArmed(filter = null) {
		if (!running) return;
		let list;
		try {
			list = bindings();
		} catch (_) {
			return;
		}
		for (const b of list) {
			if (!CREDITED.has(b.state) || !b.armed.length) continue;
			if (filter && !filter(b)) continue;
			tryArmed(b.key);
		}
	}

	function tryArmed(key) {
		if (trying.has(key)) return trying.get(key);
		const pass = armedPass(key).catch((err) => log().warn('Plex Media: a trap waiting for a listen failed:', errText(err)));
		trying.set(key, pass);
		pass.then(() => {
			if (trying.get(key) === pass) trying.delete(key);
		});
		return pass;
	}

	// One effect at a time per guild is the runner's rule: after one hits, the next is tried and the
	// runner calls it busy until the first is over.
	async function armedPass(key) {
		for (let n = 0; n < ARMED_MAX; n++) {
			const taken = await serial(() => takeArmed(key));
			if (!taken) return;
			try {
				let result;
				try {
					if (taken.where.where === 'plex') {
						const ctl = plexControl();
						const session = taken.where.session;
						if (PLEX_PAUSES.has(taken.trap.kind)) noteBotPause(sessionMatch(session));
						result = ctl ? await ctl.apply(taken.trap.kind, { session, userId: taken.userId, slot: taken.slot }) : { applied: false, reason: 'busy' };
						const r = result && typeof result === 'object' ? result : {};
						record('apmedia-plex', { slot: taken.slot, action: taken.trap.kind, product: session.player ? session.player.product : null, outcome: r.applied ? 'applied' : String(r.reason || 'refused'), code: r.code || null });
					} else {
						result = await taken.runner.apply(taken.trap.kind, { userId: taken.userId, slot: taken.slot });
					}
				} catch (err) {
					log().warn(`Plex Media: ${TRAP_NAMES[taken.trap.kind]} on ${taken.slot} failed:`, errText(err));
					result = { applied: false, reason: 'busy' };
				}
				if (!(await serial(() => afterApply(key, taken, result)))) return;
			} finally {
				if (flying.get(key) === taken.trap) flying.delete(key);
			}
		}
	}

	// Fields and not identity: every read of the store is a copy.
	function sameTrap(a, b) {
		return !!a && !!b && a.kind === b.kind && a.at === b.at && a.from === b.from;
	}

	/** Where the trap in flight for this binding sits in its armed list, or -1. */
	function flyingAt(key, armed) {
		const trap = flying.get(key);
		return trap ? armed.findIndex((x) => sameTrap(x, trap)) : -1;
	}

	/** The oldest armed trap a Remote Control can block: one the runner is not playing right now, or -1. */
	function blockable(key, armed) {
		const skip = flyingAt(key, armed);
		return armed.findIndex((_, i) => i !== skip);
	}

	/**
	 * In the queue: the oldest armed trap when its player is listening now, marked in flight; when
	 * that one has nowhere to hit, the oldest Plex trap a Plex play can take. It stays on the
	 * binding, and afterApply takes it off once the runner has played it or called it off.
	 */
	function takeArmed(key) {
		if (!running) return null;
		let b = store().bindings.get(key);
		if (!b || !CREDITED.has(b.state) || !b.armed.length || undecided(key)) return null;
		b = fizzleArmed(b);
		if (!b.armed.length) return null;
		const r = runner();
		let trap = b.armed[0];
		// With `control` on, the slot's own Plex player goes first when both it and voice play (D32).
		let where = plexTarget(b, trap.kind) || listeningOf(r, b.userId);
		// The oldest has nowhere to hit: a Plex trap behind it goes to the Plex play its line promised.
		for (let i = 1; !where && i < b.armed.length; i++) {
			where = plexTarget(b, b.armed[i].kind);
			if (where) trap = b.armed[i];
		}
		if (!where) {
			tellArmed(b);
			return null;
		}
		flying.set(key, trap);
		return { runner: r, trap, where, userId: b.userId, slot: b.slot, binding: b };
	}

	/**
	 * Armed traps 12 hours old, or with their switch off, fizzle with a line. The one in flight is
	 * left to the runner's answer, which plays it, calls it off, or leaves it to the next pass.
	 */
	function fizzleArmed(b) {
		const t = now();
		const why = !trapsOn() ? 'traps are off on this server' : (!voiceTrapsOn() ? 'voice traps are off on this server' : null);
		const skip = flyingAt(b.key, b.armed);
		const keep = [];
		const gone = [];
		b.armed.forEach((trap, i) => {
			if (i !== skip && (why || t - trap.at >= ARMED_MAX_MS)) gone.push(trap);
			else keep.push(trap);
		});
		if (!gone.length) return b;
		const next = store().bindings.patch(b.key, { armed: keep });
		const plex = gone.some((trap) => PLEX_TRAPS.has(trap.kind)) && plexOn(next, 'control');
		announce(next, `${ICON.trap} ${code(next.slot)}: ${trapList(gone)} fizzled: ${why || `no listen through the bot${plex ? ' or Plex play' : ''} in 12 hours`}.`);
		for (const trap of gone) record('apmedia-trap', { slot: next.slot, trap: trap.kind, from: trap.from, outcome: 'fizzled' });
		return next;
	}

	/** The line for each trap that has started waiting for a listen, once. */
	function tellArmed(b) {
		const untold = b.armed.filter((trap) => !trap.told);
		if (!untold.length) return b;
		const next = store().bindings.patch(b.key, { armed: b.armed.map((trap) => ({ ...trap, told: true })) });
		for (const trap of untold) announce(next, waitLine(next, trap));
		return next;
	}

	/**
	 * @param {boolean} [busy] the runner answered busy: the player is listening, but it cannot act
	 *   now. Its causes are many (another trap at work in the guild, Hitster holding the voice, a track
	 *   that loops or seeks, a book control refused, an error) and the answer names none, so neither
	 *   does the line.
	 */
	function waitLine(b, trap, busy = false) {
		const plex = PLEX_TRAPS.has(trap.kind) && plexOn(b, 'control');
		const when = busy ? 'it hits as soon as the bot can' : `it hits during their next listen through the bot${plex ? ' or their next Plex play' : ''}`;
		return `${ICON.trap} ${code(b.slot)} got ${TRAP_NAMES[trap.kind]} from ${code(trap.from)}${linkVia(trap)}: ${when}, within 12 hours.`;
	}

	/**
	 * In the queue, after the runner's answer: a hit is announced and a trap called off fizzles, and
	 * either leaves the binding; a busy or absent one stays armed, with its waiting line said once.
	 * A hit is announced even when a new seed or an unlink took the trap off meanwhile: it played, and
	 * it comes off the record an unlink with keep made.
	 */
	function afterApply(key, taken, result) {
		if (flying.get(key) === taken.trap) flying.delete(key);
		const b = store().bindings.get(key);
		const r = result && typeof result === 'object' ? result : {};
		const name = TRAP_NAMES[taken.trap.kind];
		const at = b ? b.armed.findIndex((x) => sameTrap(x, taken.trap)) : -1;
		if (r.applied) {
			const what = typeof r.line === 'string' && r.line.trim() ? `: ${md(r.line.trim())}` : '';
			const hit = (x) => `${ICON.trap} ${code(x.slot)} got ${name} from ${code(taken.trap.from)}${linkVia(taken.trap)}${what}`;
			if (at < 0) dropKeptTrap(taken);
			if (!b) {
				announce(taken.binding, hit(taken.binding));
				record('apmedia-trap', { slot: taken.slot, trap: taken.trap.kind, from: taken.trap.from, outcome: 'hit' });
				return false;
			}
			const fields = {};
			if (at >= 0) fields.armed = b.armed.filter((_, i) => i !== at);
			const restore = r.restore && typeof r.restore === 'object' ? r.restore : null;
			if (restore) {
				// The binding keeps one speed to put back: one still pending for another book goes back
				// now, or a restart would leave that book at 0.75x.
				if (b.speedRestore && b.speedRestore.workId !== String(restore.workId)) speedBackNow(b);
				fields.speedRestore = restore;
			}
			const next = Object.keys(fields).length ? store().bindings.patch(key, fields) : b;
			if (restore) armSpeed(next);
			announce(next, hit(next));
			startEffect(next, taken, r);
			record('apmedia-trap', { slot: next.slot, trap: taken.trap.kind, from: taken.trap.from, outcome: 'hit' });
			// A linked trap never goes back out: two TrapLink games would bounce it between them.
			if (!taken.trap.linked) sendTrapLinks(next, runtimeOf(key), [taken.trap.kind]);
			return true;
		}
		if (!b) return false;
		if (r.reason === 'off') {
			if (at < 0) return true;
			const next = store().bindings.patch(key, { armed: b.armed.filter((_, i) => i !== at) });
			announce(next, `${ICON.trap} ${code(next.slot)}: ${name} from ${code(taken.trap.from)} fizzled: ${offWords()}.`);
			record('apmedia-trap', { slot: next.slot, trap: taken.trap.kind, from: taken.trap.from, outcome: 'fizzled' });
			return true;
		}
		if (at < 0 || b.armed[at].told) return false;
		const armed = b.armed.map((x, i) => (i === at ? { ...x, told: true } : x));
		const next = store().bindings.patch(key, { armed });
		announce(next, waitLine(next, armed[at], r.reason === 'busy'));
		return false;
	}

	/**
	 * An unlink with keep while the runner played this trap archived it with the rest of the binding:
	 * it has played, so it comes off that record, or the relink would play it again. A busy answer
	 * leaves it there to hit after the relink.
	 */
	function dropKeptTrap(taken) {
		const was = taken.binding;
		if (!was || !was.seedName) return;
		try {
			const rec = store().archive.get(was.seedName, was.slot, was.userId);
			if (!rec || !rec.binding.armed.some((x) => sameTrap(x, taken.trap))) return;
			const armed = rec.binding.armed.filter((x) => !sameTrap(x, taken.trap));
			if (!store().archive.put({ ...rec, binding: { ...rec.binding, armed } })) {
				log().warn(`Plex Media: could not take the ${TRAP_NAMES[taken.trap.kind]} that hit off the progress kept for ${was.slot}.`);
			}
		} catch (err) {
			log().warn(`Plex Media: could not take the ${TRAP_NAMES[taken.trap.kind]} that hit off the progress kept for ${was.slot}:`, errText(err));
		}
	}

	/**
	 * The trap now in force for the slot's player, for the status and for a Remote Control: a pause
	 * until the runner's `until`, or a commercial clip (a Commercial Break on music with no `until`)
	 * until it has played. The runner says when either ends, in effectEnded, with the effect's id when
	 * it gave one. Rewind and Shuffle Mode are over when they hit, and a book's Slow Motion is the
	 * binding's speedRestore. A trap that starts no effect leaves one a Remote Control is ending to
	 * that Remote Control's step; a new effect takes its place and drops what a retried Plex resume
	 * kept (rt.resumeRetry).
	 */
	function startEffect(b, taken, result) {
		const rt = runtimeOf(b.key);
		if (!rt.effect || !rt.effect.remoteEnding) clearEffect(rt);
		if (result.restore) return;
		const kind = taken.trap.kind;
		const until = Number(result.until);
		const id = typeof result.id === 'number' ? result.id : null;
		let effect = null;
		if (taken.where && taken.where.where === 'plex') {
			if (Number.isFinite(until) && until > now()) effect = { kind, until, id, plex: true };
		} else if (Number.isFinite(until)) {
			if (until > now()) effect = { kind, until, id };
		} else if (kind === 'commercial_break' && taken.where && taken.where.where === 'music') {
			effect = { kind, until: null, clip: true, id };
		}
		if (!effect) return;
		rt.effect = effect;
		rt.resumeRetry = null;
	}

	function clearEffect(rt) {
		rt.effect = null;
	}

	function effectOn(rt, t) {
		return !!rt && !!rt.effect && (rt.effect.until === null || rt.effect.until > t);
	}

	/** Whether an end notice is this effect's: the same kind, and the same id when both carry one. */
	function sameEffect(effect, info) {
		return !!effect && effect.kind === info.kind && !(typeof effect.id === 'number' && typeof info.id === 'number' && effect.id !== info.id);
	}

	/**
	 * The runner's word that a trap ended by itself: its time ran out, someone resumed early, the
	 * track or book went away, or the commercial played. Only a trap the game still holds as in force
	 * gets a line, so a speed Slow Motion changed (`speed`: putSpeedBack has its line, and a speed
	 * handed over at apMediaEnabled off goes to offSpeedBack) and a trap a Remote Control ended get
	 * none here, except a Plex pause whose resume the player had not confirmed: the Plex control's
	 * retried end of it gets its line once (rt.resumeRetry). A notice and an effect that both carry
	 * the runner's id must match by it: a Slow Motion pause and a speed put back are the same kind.
	 * @param {{userId: string, slot: *, kind: string, line?: string, id?: number, speed?: boolean}} info
	 */
	function effectEnded(info) {
		if (!info || typeof info !== 'object') return;
		if (info.speed === true) {
			offSpeedBack(info);
			return;
		}
		if (!running) return;
		const userId = String(info.userId ?? '');
		const slot = info.slot === undefined || info.slot === null ? null : String(info.slot);
		queue(() => {
			for (const b of bindings()) {
				if (b.userId !== userId || (slot !== null && b.slot !== slot)) continue;
				const rt = runtimes.get(b.key);
				if (!rt) continue;
				const held = [rt.effect, rt.resumeRetry].find((effect) => sameEffect(effect, info));
				if (!held) continue;
				if (held === rt.effect) clearEffect(rt);
				else rt.resumeRetry = null;
				const line = typeof info.line === 'string' ? info.line.trim() : '';
				announce(b, `${ICON.trap} ${code(b.slot)}: ${TRAP_NAMES[info.kind]} is over${line && !held.clip ? `, ${md(line)}` : ''}.`);
				return;
			}
		}, 'a trap end');
	}

	/**
	 * A Remote Control on the effect playing for the slot's player: a speed goes back at once, a pause
	 * ends, a commercial clip leaves the queue (or is skipped while it plays). A Plex pause whose resume
	 * the player has not confirmed ends here too, while the Plex control tries the play again: that
	 * retried end posts its own line (effectEnded). Until this step the effect stays in force, marked
	 * remoteEnding (remoteOn, startEffect). When the runner finds the effect over already (its end
	 * notice is still on the way) the Remote Control goes where remoteOn would have sent it: to the
	 * oldest trap waiting for a listen that the runner is not playing, else back on hand, with a line
	 * either way.
	 * @param {string|null} from its sender; null for one bought at the Snack Bar
	 */
	function endEffect(key, from = null) {
		return background(async () => {
			const b = store().bindings.get(key);
			if (!b) return;
			if (b.speedRestore) {
				await putSpeedBack(key, { early: true, by: 'remote' });
				return;
			}
			const was = runtimeOf(key).effect;
			// Before the awaits: a Remote Control that comes meanwhile goes past this effect, so this step
			// still finds it in force and can keep what a retried Plex resume needs.
			if (was) was.remoteEnding = true;
			const kind = was ? was.kind : null;
			const r = runner();
			let ended = false;
			let retry = false;
			try {
				ended = !!(r && typeof r.end === 'function' && await r.end(b.userId));
				if (!ended && was && was.plex) {
					const ctl = plexControl();
					const answer = ctl && typeof ctl.end === 'function' ? await ctl.end(b.userId) : false;
					retry = answer === 'retry';
					ended = !!answer;
				}
			} catch (err) {
				log().warn(`Plex Media: a Remote Control could not end the trap on ${b.slot}:`, errText(err));
			}
			await serial(() => {
				const cur = store().bindings.get(key);
				if (!cur) return;
				const rt = runtimeOf(key);
				if (rt.effect === was) {
					clearEffect(rt);
					if (retry) rt.resumeRetry = { kind: was.kind, id: was.id };
				}
				const head = `${ICON.remote} ${code(cur.slot)}`;
				if (ended) {
					announce(cur, `${head}: Remote Control ended ${kind ? TRAP_NAMES[kind] : 'the trap'}.`);
					return;
				}
				const i = blockable(key, cur.armed);
				if (i >= 0) {
					const waiting = cur.armed[i];
					const next = store().bindings.patch(key, { armed: cur.armed.filter((_, j) => j !== i) });
					announce(next, `${head}: Remote Control blocked ${TRAP_NAMES[waiting.kind]} from ${code(waiting.from)}${waiting.linked ? ' (TrapLink)' : ''}.`);
					record('apmedia-trap', { slot: next.slot, trap: waiting.kind, from: waiting.from, outcome: 'blocked' });
					return;
				}
				const next = store().bindings.patch(key, { rcUsed: Math.max(0, cur.rcUsed - 1) });
				const over = `${kind ? TRAP_NAMES[kind] : 'the trap'} was over already`;
				announce(next, from === null
					? `${head}: ${over}, so the Remote Control blocks the next trap.`
					: `${head} got a Remote Control from ${code(from)}: ${over}, so it blocks the next trap.`);
			});
		});
	}

	/** The timer that puts back the speed Slow Motion changed. */
	function armSpeed(b) {
		if (!b) return;
		const rt = runtimeOf(b.key);
		if (rt.speedTimer) trapTimers().clearTimeout(rt.speedTimer);
		rt.speedTimer = null;
		if (!running || !b.speedRestore) return;
		const key = b.key;
		const handle = trapTimers().setTimeout(() => {
			if (rt.speedTimer !== handle) return;
			rt.speedTimer = null;
			background(() => putSpeedBack(key));
		}, Math.max(0, b.speedRestore.until - now()));
		if (handle && typeof handle.unref === 'function') handle.unref();
		rt.speedTimer = handle;
	}

	/**
	 * Outside the queue: the runner puts back the speed Slow Motion changed, once due (at once with
	 * `early`), and the binding forgets it with a line. Without a runner the record stays for the
	 * next start.
	 * @param {{early?: boolean, by?: 'remote'|'off'|null, why?: string|null}} [opts] why: with by
	 *   'off', the words for the switch that was off when the sweep ran
	 */
	async function putSpeedBack(key, { early = false, by = null, why = null } = {}) {
		const b = store().bindings.get(key);
		if (!b || !b.speedRestore) return;
		const record = b.speedRestore;
		if (!early && record.until > now()) {
			armSpeed(b);
			return;
		}
		const r = runner();
		if (!r || typeof r.restore !== 'function') return;
		try {
			await r.restore({ ...record, until: Math.min(record.until, now()), userId: b.userId, slot: b.slot });
		} catch (err) {
			log().warn(`Plex Media: the speed Slow Motion changed for ${b.slot} could not be put back:`, errText(err));
		}
		await serial(() => {
			const cur = store().bindings.get(key);
			if (!cur || !cur.speedRestore || cur.speedRestore.until !== record.until || cur.speedRestore.workId !== record.workId) return;
			const next = store().bindings.patch(key, { speedRestore: null });
			const rt = runtimeOf(key);
			if (rt.speedTimer) trapTimers().clearTimeout(rt.speedTimer);
			rt.speedTimer = null;
			let line = `${ICON.slow} ${code(next.slot)}: Slow Motion is over.`;
			if (by === 'remote') line = `${ICON.remote} ${code(next.slot)}: Remote Control ended Slow Motion.`;
			else if (by === 'off') line = `${ICON.slow} ${code(next.slot)}: Slow Motion ended: ${why || offWords()}.`;
			announce(next, line);
		});
	}

	/**
	 * An unlink or a new seed takes the binding's trap state, and a Slow Motion on another book its
	 * speed record: a speed Slow Motion changed goes back first.
	 */
	function speedBackNow(b) {
		if (!b || !b.speedRestore) return;
		const record = b.speedRestore;
		const userId = b.userId;
		const slot = b.slot;
		background(async () => {
			const r = runner();
			if (r && typeof r.restore === 'function') await r.restore({ ...record, until: Math.min(record.until, now()), userId, slot });
		});
	}

	/**
	 * apMediaEnabled off: the runner's stop() drops its restores and no start hands the records back
	 * while the feature is off, so every speed Slow Motion changed goes back now, before halt(). The
	 * runner does that work within restore() for a record that is due, and its end notice clears the
	 * record (offSpeedBack). A restore it puts off sends none, so that record stays for the next
	 * start. No line: halt() holds every line still to post, and a held line goes out only if Plex
	 * Media is on again within HOLD_MS.
	 */
	function speedsBackForOff() {
		if (!running) return;
		const slowed = bindings().filter((b) => b.speedRestore);
		const r = slowed.length ? runner() : null;
		if (!r || typeof r.restore !== 'function') return;
		for (const b of slowed) {
			const record = b.speedRestore;
			offSpeeds.set(b.key, { record, userId: b.userId, slot: b.slot });
			try {
				Promise.resolve(r.restore({ ...record, until: Math.min(record.until, now()), userId: b.userId, slot: b.slot }))
					.catch((err) => log().warn(`Plex Media: the speed Slow Motion changed for ${b.slot} could not be put back:`, errText(err)));
			} catch (err) {
				log().warn(`Plex Media: the speed Slow Motion changed for ${b.slot} could not be put back:`, errText(err));
			}
		}
	}

	/**
	 * The runner's word, after apMediaEnabled off, that a speed it was handed is back or had nothing
	 * left to put back: that binding forgets the record. It comes after halt(), so it has no line.
	 */
	function offSpeedBack(info) {
		const userId = String(info.userId ?? '');
		const slot = info.slot === undefined || info.slot === null ? null : String(info.slot);
		for (const [key, handed] of offSpeeds) {
			if (handed.userId !== userId || (slot !== null && handed.slot !== slot)) continue;
			offSpeeds.delete(key);
			queue(() => {
				const cur = store().bindings.get(key);
				const r = cur && cur.speedRestore;
				if (r && r.until === handed.record.until && r.workId === handed.record.workId) store().bindings.patch(key, { speedRestore: null });
			}, 'a speed put back');
			return;
		}
	}

	function forgetTraps(rt) {
		for (const name of ['holdTimer', 'speedTimer']) {
			if (rt[name]) trapTimers().clearTimeout(rt[name]);
			rt[name] = null;
		}
		clearEffect(rt);
		rt.resumeRetry = null;
	}

	function armTick() {
		if (tickTimer || !running) return;
		const handle = trapTimers().setTimeout(() => {
			if (tickTimer !== handle) return;
			tickTimer = null;
			queue(() => sweepTraps(), 'the trap check');
			// After the trap check, so a hold that is due has ended before a leave reads it.
			queue(() => stepLeaves(), 'the polite exits');
			queue(() => releasedGoals(), 'the goals of released slots');
			armTick();
		}, TICK_MS);
		if (handle && typeof handle.unref === 'function') handle.unref();
		tickTimer = handle;
	}

	/**
	 * Every minute, at a start, and when a trap switch changes: holds that are due end (all of them
	 * with the traps off), armed traps that waited 12 hours or lost their switch fizzle, a speed Slow
	 * Motion changed goes back when due (and is handed to the runner again at a start), and the armed
	 * traps left try their player again.
	 */
	function sweepTraps({ start = false } = {}) {
		if (!running) return;
		const off = !trapsOn();
		const speedOff = off || !voiceTrapsOn() ? offWords() : null;
		for (const b of bindings()) {
			const r = b.speedRestore ? runner() : null;
			if (r) {
				if (speedOff) {
					background(() => putSpeedBack(b.key, { early: true, by: 'off', why: speedOff }));
				} else if (b.speedRestore.until <= now()) {
					background(() => putSpeedBack(b.key));
				} else if (start) {
					const record = { ...b.speedRestore, userId: b.userId, slot: b.slot };
					if (typeof r.restore === 'function') background(() => r.restore(record));
					armSpeed(b);
				}
			}
			if (!CREDITED.has(b.state)) continue;
			if (b.held.length || b.holdUntil !== null || b.holdMs > 0 || Object.keys(b.expired).length) holdsDue(b.key, { all: off });
			const cur = store().bindings.get(b.key);
			if (cur && cur.armed.length) fizzleArmed(cur);
		}
		nudgeArmed();
	}

	/**
	 * A slot the room released counts every finished title toward its goal. The release's checks can
	 * reach onChecked before the monitor has heard the release, and a released slot has every location
	 * checked, so no check and no item may come after it: the minute's tick sends that goal.
	 */
	function releasedGoals() {
		if (!running) return;
		for (const b of bindings()) {
			if (!CREDITED.has(b.state) || b.goalSent) continue;
			const rt = runtimes.get(b.key);
			if (!rt || !rt.client || !rt.client.isReady || !rt.counts || !releasedOf(b)) continue;
			maybeGoal(b, rt, indexFor(b), false);
		}
	}

	// A track starting in voice, or a book session changing, is a listen an armed trap can try.
	function watchListens(bot) {
		const offs = [];
		if (typeof bot.on === 'function') {
			const onTrack = () => {
				if (!running || !bindings().some((b) => b.armed.length)) return;
				const handle = trapTimers().setTimeout(() => {
					trackTimers.delete(handle);
					nudgeArmed();
				}, TRACK_START_MS);
				if (handle && typeof handle.unref === 'function') handle.unref();
				trackTimers.add(handle);
			};
			bot.on('will play', onTrack);
			offs.push(() => bot.removeListener('will play', onTrack));
		}
		const books = bot.books;
		if (books && typeof books.onChange === 'function') {
			// The engine calls this inside its own calls, so the work waits until they have returned.
			const off = books.onChange((s) => {
				const user = s && s.userId !== undefined && s.userId !== null ? String(s.userId) : null;
				if (user) trapDefer(() => nudgeArmed((b) => b.userId === user));
			});
			if (typeof off === 'function') offs.push(off);
		}
		return () => {
			for (const off of offs) {
				try {
					off();
				} catch (_) {}
			}
		};
	}

	// --- DeathLink, TrapLink and Plex control (wave 4) --------------------------------------------
	//
	// A slot with DeathLink on sends a death when its player walks out of a list movie or episode on
	// Plex, or when a list song is cut short in the bot's voice channel (a person's skip or stop, or
	// the bot disconnected), and takes the room's deaths: the bot leaves the voice channel the player
	// listens in, and with Plex control the player's own Plex stream stops or pauses. TrapLink sends
	// the slot's traps out by their common names and brings the room's in as Plex Media traps. The game
	// client carries the tags and the Bounce packets (helpers/apMediaClient.js); this side decides.

	/** The link tags a binding's client offers the room: DeathLink and TrapLink while their switches are on. */
	function linkTagsFor(b) {
		if (!b) return [];
		const index = indexFor(b);
		const out = [];
		if (switchOn(b, 'deathlink', index)) out.push(links.DEATH_LINK_TAG);
		if (switchOn(b, 'traplink', index)) out.push(links.TRAP_LINK_TAG);
		return out;
	}

	/** The sessions poll in ms, as the watcher reads apMediaSessionSeconds. */
	function sessionPollMs() {
		const seconds = Number(cfg().apMediaSessionSeconds);
		return (Number.isFinite(seconds) && seconds > 0 ? seconds : contracts.SETTINGS.apMediaSessionSeconds.default) * 1000;
	}

	/** A person in a room: the key of linkSeen and deathsByPerson. */
	function personKey(b) {
		return `${b.userId}|${b.seedName}`;
	}

	/** Whether one of this person's slots in this room took the (source, time) pair already. */
	function linkSeenHas(b, source, time) {
		return (linkSeen.get(personKey(b)) || []).some((p) => p.source === source && p.time === time);
	}

	function noteLinkSeen(b, source, time) {
		const key = personKey(b);
		const list = linkSeen.get(key) || [];
		list.push({ source, time });
		while (list.length > LINK_SEEN_MAX) list.shift();
		linkSeen.set(key, list);
	}

	/**
	 * Whether one of this person's slots in this room took the (source, time) pair already; adds it
	 * when not. One bounce reaching two of a person's slots, through one watch or two, acts once.
	 */
	function seenBefore(b, source, time) {
		if (linkSeenHas(b, source, time)) return true;
		noteLinkSeen(b, source, time);
		return false;
	}

	/** The person's received deaths in the binding's room, made on first use. */
	function personDeaths(b) {
		const key = personKey(b);
		let p = deathsByPerson.get(key);
		if (!p) {
			p = { until: 0, chain: Promise.resolve() };
			deathsByPerson.set(key, p);
		}
		return p;
	}

	/** A runtime's read of its person's received deaths: null before the first one, or with its binding gone. */
	function personDeathsOf(bindingKey) {
		const b = store().bindings.get(bindingKey);
		return b ? deathsByPerson.get(personKey(b)) || null : null;
	}

	/** Unlinked: a person's last slot on a seed takes their pairs and their death window there with it. */
	function forgetPerson(b) {
		if (bindings().some((x) => x.userId === b.userId && x.seedName === b.seedName)) return;
		linkSeen.delete(personKey(b));
		deathsByPerson.delete(personKey(b));
	}

	function botNote(kind, info) {
		const s = info && typeof info === 'object' ? info : {};
		const note = {
			kind,
			accountId: Number(s.accountId) || null,
			ratingKey: Number(s.ratingKey) || null,
			sessionId: s.sessionId ? String(s.sessionId) : null,
			clientId: s.clientId ? String(s.clientId) : null,
			at: now(),
		};
		botStops.push(note);
		if (botStops.length > BOT_STOPS_MAX) botStops = botStops.slice(-BOT_STOPS_MAX);
		return note;
	}

	/**
	 * Just before every Plex stop the bot makes: that session's end is the bot's, never a walk-out.
	 * @returns {object} the note, for takeBackNote
	 */
	function noteBotStop(info) {
		return botNote('stop', info);
	}

	/**
	 * Just before every Plex pause the bot makes: a stream it paused and the person then stopped ends paused.
	 * @returns {object} the note, for takeBackNote
	 */
	function noteBotPause(info) {
		return botNote('pause', info);
	}

	/**
	 * A Plex pause, or a stop that sent nothing, that found nothing to act on: its own note goes,
	 * unless an end took it already.
	 */
	function takeBackNote(note) {
		const i = botStops.indexOf(note);
		if (i >= 0) botStops.splice(i, 1);
	}

	/**
	 * The bot's note a session end matches. A stop, within BOT_STOP_MS of `at`: the same account and
	 * session, else the same player and title, else the same account and title once the stopped
	 * session's own end came (a note naming no session waits for none), newest first within each. A
	 * pause: the same account and session only.
	 * @param {number} [at] the end's time
	 * @returns {{index: number, note: object}|null}
	 */
	function botStopped(match, kind = 'stop', at = now()) {
		const m = match && typeof match === 'object' ? match : {};
		const info = {
			accountId: Number(m.accountId) || null,
			ratingKey: Number(m.ratingKey) || null,
			sessionId: m.sessionId ? String(m.sessionId) : null,
			clientId: m.clientId ? String(m.clientId) : null,
		};
		const same = (note, k) => note[k] !== null && note[k] === info[k];
		const rules = [(note) => same(note, 'accountId') && same(note, 'sessionId')];
		if (kind === 'stop') {
			rules.push(
				(note) => same(note, 'clientId') && same(note, 'ratingKey'),
				(note) => same(note, 'accountId') && same(note, 'ratingKey') && (note.sessionId === null || sessionEnds.includes(note.sessionId)),
			);
		}
		for (const rule of rules) {
			for (let i = botStops.length - 1; i >= 0; i--) {
				const note = botStops[i];
				if (note.kind !== kind || (kind === 'stop' && at - note.at > BOT_STOP_MS)) continue;
				if (rule(note)) return { index: i, note };
			}
		}
		return null;
	}

	/** The bot's note a session end matches (botStopped), taken out of the list; null for none. */
	function takeBotNote(info, kind, at) {
		const hit = botStopped(info, kind, at);
		if (!hit) return null;
		botStops.splice(hit.index, 1);
		return hit.note;
	}

	/** A live session as a bot stop or pause is noted. */
	function sessionMatch(s) {
		return { accountId: s.accountId, ratingKey: s.ratingKey, sessionId: s.sessionId, clientId: s.player ? s.player.machineIdentifier : null };
	}

	/**
	 * A list title's status as /apmedia list shows it (I24's classify), with the checks a trap holds
	 * counted as checked: 'ready', 'locked' or 'done', or 'unknown' while the inventory is not known.
	 */
	function statusFor(b, rt, entry, index) {
		if (!rt || !rt.counts) return 'unknown';
		const sets = slotSets(b, rt);
		return classify(b, entry, rt.counts, { ...sets, checked: union(sets.checked, b.held) }, index).status;
	}

	/**
	 * One death out for the slot: its client must be ready, and the slot sends at most one every
	 * DEATH_SEND_GAP_MS. A sent one posts its line and records apmedia-death.
	 * @returns {{outcome: 'sent'|'offline'|'gap', time?: number}} time: what sendDeath sent
	 */
	function deathOut(b, { cause, line, what }) {
		const rt = runtimeOf(b.key);
		const client = rt.client;
		if (!client || !client.isReady || typeof client.sendDeath !== 'function') return { outcome: 'offline' };
		const t = now();
		if (t - rt.deathSentAt < DEATH_SEND_GAP_MS) return { outcome: 'gap' };
		const time = client.sendDeath(cause);
		if (typeof time !== 'number') return { outcome: 'offline' };
		rt.deathSentAt = t;
		announce(b, line);
		record('apmedia-death', { slot: b.slot, direction: 'out', from: null, outcome: 'sent', what });
		return { outcome: 'sent', time };
	}

	// --- a walk-out on Plex (DeathLink out) ---

	function walkoutRecord(b, entry, info, outcome, extra = {}) {
		record('apmedia-walkout', {
			slot: b.slot,
			title: entryLabel(entry),
			reachMs: Number(info.reachMs) || 0,
			durationMs: Number(info.durationMs) || 0,
			playedMs: Number(info.playedMs) || 0,
			outcome,
			...extra,
		});
	}

	/**
	 * Whether a movie or episode start ends a walk-out: `resumed` (the same title again), or `autoplay`
	 * (the show's next episode on the same player, soon after an episode stopped near its end).
	 * @param {{atOrAfterEnd?: boolean}} [opts] for starts the poll delivered before the end
	 */
	function startEnds(w, start, { atOrAfterEnd = false } = {}) {
		const info = w.info;
		if (start.accountId === Number(info.accountId) && start.ratingKey === Number(info.ratingKey)) {
			return !atOrAfterEnd || start.at >= info.endedAt ? 'resumed' : null;
		}
		if (info.type === 'episode' && start.clientId && start.clientId === info.clientId && start.showKey !== null && start.showKey === info.showKey
			&& w.durationMs > 0 && info.reachMs >= AUTOPLAY_FROM * w.durationMs && Math.abs(start.at - info.endedAt) <= AUTOPLAY_MS) return 'autoplay';
		return null;
	}

	/** The watcher's onSession: a movie or episode session began. */
	function sessionStarted(info) {
		if (!info || typeof info !== 'object') return;
		const start = {
			accountId: Number(info.accountId),
			ratingKey: Number(info.ratingKey),
			clientId: String(info.clientId ?? ''),
			showKey: info.showKey === undefined || info.showKey === null ? null : Number(info.showKey),
			at: Number(info.at),
		};
		const t = now();
		recentStarts = recentStarts.filter((s) => t - s.at <= AUTOPLAY_MS + sessionPollMs());
		recentStarts.push(start);
		for (const [key, w] of [...walkouts]) {
			const why = startEnds(w, start);
			if (why) dropWalkout(key, why);
		}
	}

	/**
	 * The watcher's onEnd: a movie or episode session is gone. Each slot with DeathLink on whose list
	 * holds the title, open and not finished, may arm a walk-out for the seed's grace, one per room.
	 */
	async function sessionEnded(info) {
		if (!running || !info || typeof info !== 'object') return;
		const gen = runGeneration;
		if (info.sessionId) {
			sessionEnds.push(String(info.sessionId));
			if (sessionEnds.length > BOT_STOPS_MAX) sessionEnds = sessionEnds.slice(-BOT_STOPS_MAX);
		}
		if ((info.type !== 'movie' && info.type !== 'episode') || info.stillLive) return;
		const candidates = [];
		for (const b of eventBindings({ source: 'session', accountId: info.accountId })) {
			if (isDuplicate(b)) continue;
			const index = indexFor(b);
			if (!index || !switchOn(b, 'deathlink', index)) continue;
			const hit = credit.hitsFor(index, { ratingKey: info.ratingKey }).find((h) => h.entry.k === 'movie' || h.entry.k === 'episode');
			if (hit) candidates.push({ key: b.key, entry: hit.entry });
		}
		if (!candidates.length) return;
		let creditsStartMs = null;
		const plex = pms();
		if (plex && typeof plex.markers === 'function') {
			try {
				const markers = await plex.markers(info.ratingKey);
				const credits = (Array.isArray(markers) ? markers : []).find((m) => m && m.type === 'credits');
				if (credits && Number.isFinite(Number(credits.startMs))) creditsStartMs = Number(credits.startMs);
			} catch (err) {
				log().debug('Plex Media could not read the markers of', String(info.ratingKey), errText(err));
			}
		}
		if (gen !== runGeneration) return;
		await serial(() => armWalkouts(info, candidates, creditsStartMs, gen));
	}

	/**
	 * In the queue: each candidate's checks in order, and one walk-out armed per room, for an end of
	 * this run only. The bot's stop is taken by an end that would arm, so a paused or short end of the
	 * same title leaves it to the stopped session's own end; a paused end takes the bot's pause of its
	 * own session for the record.
	 */
	function armWalkouts(info, candidates, creditsStartMs, gen) {
		if (!running || gen !== runGeneration) return;
		const armedIn = new Set();
		const endAt = Number.isFinite(Number(info.endedAt)) ? Number(info.endedAt) : now();
		let stop;
		let pause;
		for (const c of candidates) {
			const b = store().bindings.get(c.key);
			if (!b) continue;
			const index = indexFor(b);
			if (!CREDITED.has(b.state) || isDuplicate(b) || !index || !switchOn(b, 'deathlink', index)) {
				walkoutRecord(b, c.entry, info, 'off');
				continue;
			}
			const status = statusFor(b, runtimes.get(b.key), c.entry, index);
			const durationMs = Number(info.durationMs) || Number(c.entry.d) || 0;
			const endMs = Math.min(contracts.LIMITS.checkpointCut * durationMs, creditsStartMs ?? Infinity);
			let outcome = status === 'ready' ? null : status;
			if (!outcome && armedIn.has(b.seedName)) outcome = 'twin';
			if (!outcome && !(Number(info.playedMs) >= WALKOUT_MIN_MS)) outcome = 'short';
			if (!outcome && Number(info.reachMs) + sessionPollMs() >= endMs) outcome = 'finished';
			if (!outcome && info.stillSince !== null && info.stillSince !== undefined && Number(info.stillMs) >= STILL_MAX_MS) outcome = 'still';
			if (!outcome) outcome = recentStarts.map((s) => startEnds({ info, durationMs }, s, { atOrAfterEnd: true })).find(Boolean) || null;
			if (!outcome) {
				if (stop === undefined) stop = takeBotNote(info, 'stop', endAt);
				if (stop) outcome = 'bot';
			}
			if (outcome) {
				if (outcome === 'still' && pause === undefined) pause = takeBotNote(info, 'pause', endAt);
				walkoutRecord(b, c.entry, info, outcome, outcome === 'still' && pause ? { bot: true } : {});
				continue;
			}
			armWalkout(b, c.entry, info, durationMs, index);
			armedIn.add(b.seedName);
		}
	}

	function armWalkout(b, entry, info, durationMs, index) {
		const key = `${b.key}|${contracts.entryKey(entry)}`;
		dropWalkout(key, null);
		const w = { key, bindingKey: b.key, seedName: b.seedName, entry, info, durationMs, timer: null };
		const graceMs = index.links && index.links.graceMs > 0 ? index.links.graceMs : DEATH_GAP_MS;
		const handle = trapTimers().setTimeout(() => {
			if (walkouts.get(key) !== w) return;
			queue(() => fireWalkout(key, w), `${b.slot}'s walk-out`);
		}, graceMs);
		if (handle && typeof handle.unref === 'function') handle.unref();
		w.timer = handle;
		walkouts.set(key, w);
		walkoutRecord(b, entry, info, 'armed');
	}

	/** A walk-out that will not fire: picked up again, the game stopping, the slot unlinked, the account no longer the person's. */
	function dropWalkout(key, why) {
		const w = walkouts.get(key);
		if (!w) return;
		walkouts.delete(key);
		if (w.timer) trapTimers().clearTimeout(w.timer);
		if (!why) return;
		const b = store().bindings.get(w.bindingKey);
		if (b) walkoutRecord(b, w.entry, w.info, why);
	}

	/** A person's account link changed: their walk-outs of an account that is no longer theirs send nothing. */
	function dropAccountWalkouts(userId) {
		const user = discordIdOf(userId);
		if (!user) return;
		const accountId = consentedAccount(user);
		for (const [key, w] of [...walkouts]) {
			const b = store().bindings.get(w.bindingKey);
			if (b && b.userId === user && Number(w.info.accountId) !== accountId) dropWalkout(key, 'off');
		}
	}

	/** In the queue, at the grace's end: the death goes out if the title is still open, unfinished and not picked up again. */
	function fireWalkout(key, w) {
		if (walkouts.get(key) !== w) return;
		walkouts.delete(key);
		const b = store().bindings.get(w.bindingKey);
		if (!b) return;
		const index = indexFor(b);
		if (!CREDITED.has(b.state) || isDuplicate(b) || b.seedName !== w.seedName || !index || !switchOn(b, 'deathlink', index)
			|| consentedAccount(b.userId) !== Number(w.info.accountId)) {
			walkoutRecord(b, w.entry, w.info, 'off');
			return;
		}
		const status = statusFor(b, runtimes.get(b.key), w.entry, index);
		if (status !== 'ready') {
			walkoutRecord(b, w.entry, w.info, status);
			return;
		}
		// Another copy of the title (another ratingKey with its guid) hits the entry with no start of
		// this ratingKey; the walked-out session's own last poll came before its end.
		const rt = runtimes.get(b.key);
		if (rt && rt.seen.get(contracts.entryKey(w.entry)) > Number(w.info.endedAt)) {
			walkoutRecord(b, w.entry, w.info, 'resumed');
			return;
		}
		const title = entryLabel(w.entry);
		const out = deathOut(b, {
			cause: links.walkoutCause(b.slot, title, w.info.reachMs),
			line: `${ICON.death} ${code(b.slot)} walked out of ${bold(title)} and sent a DeathLink.`,
			what: 'walkout',
		});
		walkoutRecord(b, w.entry, w.info, out.outcome);
	}

	// --- a song cut short in voice (DeathLink out, D46) ---

	function cutRecord(slot, cut, outcome) {
		record('apmedia-voicecut', { slot, title: String(cut.title ?? ''), cut: cut.cut, heardMs: Number(cut.heardMs) || 0, outcome });
	}

	function cutLine(b, cut) {
		const title = bold(cut.title);
		if (cut.cut === 'skip') return `${ICON.death} ${code(b.slot)} lost ${title} to a skip in voice and sent a DeathLink.`;
		if (cut.cut === 'stop') return `${ICON.death} ${code(b.slot)} lost ${title} to a stop in voice and sent a DeathLink.`;
		return `${ICON.death} ${code(b.slot)} lost ${title} when the bot was disconnected from voice, and sent a DeathLink.`;
	}

	function hitsterHolds(guildId) {
		try {
			const claims = voiceClaims();
			return !!(claims && typeof claims.holder === 'function' && claims.holder(guildId, { ignore: ['audiobook'] }));
		} catch (_) {
			return false;
		}
	}

	/**
	 * apMediaVoice's onCut: a list song cut short in the bot's voice channel by a person's skip or
	 * stop, or by the bot being disconnected. Each slot with DeathLink on whose player was there when
	 * it started and when it was cut, and whose list holds it in an album or playlist part that is open
	 * and not finished, may send a death, one per room. A paused song, one 85% heard and one cut while
	 * Hitster holds the voice send none. Outside the queue; the checks that read a binding run in it.
	 */
	function voiceCut(cut) {
		if (!running || !cut || typeof cut !== 'object' || !VOICE_CUTS.has(cut.cut)) return;
		const at = Number(cut.at);
		const what = { ratingKey: cut.ratingKey, partId: cut.partId, artist: cut.artist, title: cut.title };
		const candidates = [];
		for (const b of eventBindings({ source: 'voice', userIds: cut.userIds })) {
			if (isDuplicate(b)) continue;
			const index = indexFor(b);
			if (!index || !(at >= index.generatedAtMs) || !switchOn(b, 'deathlink', index)) continue;
			const hits = credit.hitsFor(index, what).filter((hit) => hit.entry.k === 'album' || hit.entry.k === 'mix');
			if (hits.length) candidates.push({ key: b.key, slot: b.slot, hits });
		}
		if (!candidates.length) return;
		const skip = cut.paused ? 'paused' : (cut.whole ? 'finished' : (hitsterHolds(cut.guildId) ? 'hitster' : null));
		if (skip) {
			for (const c of candidates) cutRecord(c.slot, cut, skip);
			return;
		}
		queue(() => voiceCutQueued(cut, candidates), 'a cut in voice');
	}

	function voiceCutQueued(cut, candidates) {
		const sent = new Set();
		for (const c of candidates) {
			const b = store().bindings.get(c.key);
			const index = b ? indexFor(b) : null;
			if (!b || !CREDITED.has(b.state) || isDuplicate(b) || !index || !switchOn(b, 'deathlink', index)) {
				cutRecord(b ? b.slot : c.slot, cut, 'off');
				continue;
			}
			const rt = runtimes.get(b.key);
			const statuses = c.hits.map((hit) => statusFor(b, rt, hit.entry, index));
			const status = statuses.includes('ready') ? 'ready' : (statuses.includes('unknown') ? 'unknown' : (statuses.includes('locked') ? 'locked' : 'done'));
			if (status !== 'ready') {
				cutRecord(b.slot, cut, status);
				continue;
			}
			if (sent.has(b.seedName)) {
				cutRecord(b.slot, cut, 'twin');
				continue;
			}
			const out = deathOut(b, { cause: links.voiceCause(b.slot, cut.title, cut.cut, cut.toMs), line: cutLine(b, cut), what: cut.cut });
			if (out.outcome === 'sent') {
				sent.add(b.seedName);
				const client = runtimeOf(b.key).client;
				noteVoiceDeath((client && client.slot) || b.slot, out.time);
			}
			cutRecord(b.slot, cut, out.outcome);
		}
	}

	function noteVoiceDeath(source, time) {
		const t = now();
		voiceDeaths = voiceDeaths.filter((d) => t - d.at < DEATH_GAP_MS);
		voiceDeaths.push({ source: String(source), time: Number(time), at: t });
		if (voiceDeaths.length > VOICE_DEATHS_MAX) voiceDeaths = voiceDeaths.slice(-VOICE_DEATHS_MAX);
	}

	/** A death a voice cut of this game sent: back through the room, it never acts on the game's own slots. */
	function isVoiceDeath(source, time) {
		const t = now();
		return voiceDeaths.some((d) => t - d.at < DEATH_GAP_MS && d.source === source && d.time === time);
	}

	// --- a death from the room (DeathLink in) ---

	/**
	 * In the queue: a death from the room reached this slot's client. It acts only with DeathLink on,
	 * on a crediting binding that is no duplicate, and a death a voice cut of this game sent never
	 * acts. Each copy of a bounce reaching the person's slots in the room waits on their one chain
	 * (takeDeath), so a death that arrives while another waits for Plex waits for that one's outcome.
	 * The death keeps the run it arrived in: one still queued when that run ends never acts.
	 */
	function onDeath(rt, client, info) {
		if (rt.client !== client || !info || typeof info !== 'object') return;
		const b = store().bindings.get(rt.key);
		if (!b || !CREDITED.has(b.state) || isDuplicate(b)) return;
		const index = indexFor(b);
		if (!index || !switchOn(b, 'deathlink', index)) return;
		const sent = String(info.source ?? '');
		const source = links.plainText(sent, SENDER_MAX);
		const time = Number(info.time);
		const cause = typeof info.cause === 'string' ? info.cause : '';
		// Matched as sent, since plainText folds runs of spaces a slot name may hold.
		if (isVoiceDeath(sent, time)) return dropDeath(b, source, 'own');
		const key = b.key;
		const person = personDeaths(b);
		const death = { source, time, cause, gen: runGeneration };
		const step = person.chain.then(() => takeDeath(key, death));
		person.chain = step.catch(() => {});
	}

	function dropDeath(b, source, outcome) {
		record('apmedia-death', { slot: b.slot, direction: 'in', from: source, outcome });
	}

	/**
	 * On the person's chain, one slot's copy of a received death: one that arrived before a /restart
	 * or an apMediaEnabled off and on reads off; a pair one of their slots in the room took already
	 * reads seen; DeathLink or traps off drop it and leave the pair to their other slot; inside their
	 * window it is taken and dropped; else it acts. Only a death that acted takes the pair, so a slot
	 * that found nothing to act on leaves the death to the person's other slot.
	 */
	function takeDeath(key, death) {
		const b = running ? store().bindings.get(key) : null;
		if (!b) return null;
		if (death.gen !== runGeneration) return dropDeath(b, death.source, 'off');
		if (linkSeenHas(b, death.source, death.time)) return dropDeath(b, death.source, 'seen');
		const index = indexFor(b);
		if (!index || !switchOn(b, 'deathlink', index)) return null;
		if (!trapsOn()) return dropDeath(b, death.source, 'off');
		if (now() < personDeaths(b).until) {
			noteLinkSeen(b, death.source, death.time);
			return dropDeath(b, death.source, 'cooldown');
		}
		return background(() => applyDeath(key, death));
	}

	/**
	 * Outside the queue: a received death on the slot's own Plex stream (with `stops` or `control`)
	 * and on the bot's voice where its player listens, then, in the queue, the line, the person's
	 * window and the pair. A received death never touches strict heard progress (D24). gen is the run
	 * the death arrived in: a halt while Plex answers ends it.
	 */
	async function applyDeath(key, { source, time, cause, gen }) {
		const b = running ? store().bindings.get(key) : null;
		if (!b) return;
		const effects = [];
		const what = [];
		let acted = false;
		const session = deathSession(b);
		if (session && plexOn(b, 'stops')) {
			const r = (await plexStop(b, session, links.deathReason(source, cause))) || { stopped: false, code: 'ERROR' };
			if (r.stopped) {
				effects.push(`the Plex stream of ${bold(session.title)} stopped`);
				what.push('plex-stop');
				acted = true;
			} else if (!PLEX_STOP_NOTHING.has(r.code)) {
				effects.push(`the Plex stream of ${bold(session.title)} could not be stopped (${r.code || 'ERROR'})`);
			}
		} else if (session && session.state === 'playing' && plexOn(b, 'control') && plexCanPause(session)) {
			const r = await plexPause(b, session);
			if (r.paused) {
				effects.push(`the Plex player paused ${bold(session.title)}`);
				what.push('plex-pause');
				acted = true;
			}
		}
		// A /restart or apMediaEnabled off while Plex answered ends the death here; the apmedia-plex
		// record keeps what Plex did.
		if (!running || gen !== runGeneration) return dropDeath(b, source, 'off');
		if (voiceTrapsOn()) {
			const r = runner();
			let res = null;
			if (r && typeof r.death === 'function') {
				try {
					res = await r.death(b.userId);
				} catch (err) {
					log().warn(`Plex Media: a DeathLink death could not reach the voice of ${b.slot}:`, errText(err));
				}
			}
			if (res && res.applied) {
				const book = res.where === 'book';
				const line = typeof res.line === 'string' && res.line.trim() ? res.line.trim() : (book ? 'the audiobook stopped, its place kept, and the bot left voice' : 'the bot left voice, its queue cleared');
				effects.push(md(line));
				what.push(book ? 'book' : 'voice');
				acted = true;
			}
		}
		await serial(() => {
			const cur = store().bindings.get(key) || b;
			// A stop Plex refused acts on nothing: its words ride only on a line something else gave (a
			// stream that had ended or moved on has none), and the apmedia-plex record keeps it.
			if (!acted) {
				dropDeath(cur, source, 'nothing');
				return;
			}
			personDeaths(cur).until = now() + DEATH_GAP_MS;
			noteLinkSeen(cur, source, time);
			const why = links.plainText(cause, 150);
			announce(cur, `${ICON.death} ${code(cur.slot)} got a DeathLink from ${code(source)}${why ? ` (${md(why)})` : ''}: ${andList(effects)}.`);
			record('apmedia-death', { slot: cur.slot, direction: 'in', from: source, outcome: 'applied', what });
		});
	}

	/** The slot's own Plex session a received death reaches: the one started most recently. */
	function deathSession(b) {
		const own = ownSessions(b);
		if (!own.length) return null;
		const keyOf = (s) => Number(s.sessionKey) || 0;
		return own.reduce((best, s) => ((s.firstAt || 0) > (best.firstAt || 0) || ((s.firstAt || 0) === (best.firstAt || 0) && keyOf(s) > keyOf(best)) ? s : best));
	}

	// --- TrapLink ---

	/** The clause a linked trap's lines add after its sender. */
	function linkVia(trap) {
		return trap && trap.linked ? ` through TrapLink (${md(trap.link)})` : '';
	}

	/**
	 * The slot's own traps that fired go out to the room's TrapLink games: at most one per slot every
	 * TRAPLINK_OUT_GAP_MS and the first of each call, the rest recorded as linkgap, so a reconnect over
	 * many items bounces once. A linked trap never goes back out.
	 */
	function sendTrapLinks(b, rt, kinds) {
		if (!kinds.length || !b || !rt || !switchOn(b, 'traplink')) return;
		const client = rt.client;
		const t = now();
		kinds.forEach((kind, i) => {
			const name = links.TRAP_LINK_OUT[kind];
			let outcome = 'linkgap';
			if (i === 0 && t - rt.trapLinkSentAt >= TRAPLINK_OUT_GAP_MS) {
				const sent = !!(client && client.isReady && typeof client.sendTrapLink === 'function' && client.sendTrapLink(name));
				if (sent) rt.trapLinkSentAt = t;
				outcome = sent ? 'sent' : 'offline';
			}
			record('apmedia-traplink', { slot: b.slot, direction: 'out', trap: kind, name, from: null, outcome });
		});
	}

	/**
	 * In the queue: a trap from the room's TrapLink games. Buffering takes hold at arrival as an item
	 * Buffering does; the playback traps are armed as item traps are, three linked ones waiting at
	 * most. One comes in per slot every TRAPLINK_GAP_MS, counted from one armed, held or blocked, and a
	 * Remote Control on hand blocks one that would arm or take hold. Dropped ones post nothing. The
	 * source and the name are another game's text: each is cut once, between characters and on one
	 * line, for the lines, linkSeen, the records and the armed trap alike.
	 */
	function onTrapLink(rt, client, info) {
		if (rt.client !== client || !info || typeof info !== 'object') return;
		const b = store().bindings.get(rt.key);
		if (!b) return;
		const source = links.plainText(info.source, SENDER_MAX);
		const time = Number(info.time);
		const name = links.plainText(info.trapName, links.TRAP_NAME_MAX);
		const { kind } = links.trapLinkKind(name);
		const drop = (outcome) => record('apmedia-traplink', { slot: b.slot, direction: 'in', trap: kind, name, from: source, outcome });
		if (!switchOn(b, 'traplink')) return drop('switch');
		if (!CREDITED.has(b.state)) return drop('uncredited');
		if (isDuplicate(b)) return drop('duplicate');
		if (undecided(b.key)) return drop('undecided');
		const buffering = kind === 'buffering';
		// Not for Buffering: each of a person's slots in the room takes its own hold.
		if (!buffering && seenBefore(b, source, time)) return drop('seen');
		if (!trapsOn()) return drop('off');
		const t = now();
		if (t < rt.trapLinkUntil) return drop('gap');
		if (!buffering) {
			if (!voiceTrapsOn()) return drop('voice');
			if (b.armed.filter((x) => x.linked).length >= LINKED_MAX || b.armed.length >= ARMED_MAX) return drop('full');
		}
		rt.trapLinkUntil = t + TRAPLINK_GAP_MS;
		if (usefulOf(b, rt.counts).remoteControl.available > 0) {
			const next = store().bindings.patch(b.key, { rcUsed: b.rcUsed + 1 });
			announce(next, `${ICON.remote} ${code(next.slot)}: Remote Control blocked ${TRAP_NAMES[kind]} from ${code(source)} (TrapLink).`);
			return drop('blocked');
		}
		if (buffering) {
			const w = trapState(b);
			const hit = trapHits(b, w, 'buffering', source, t, null, linkVia({ linked: true, link: name }));
			const next = writeTrapState(b, w);
			armHolds(next);
			announce(next, hit.line);
			return drop('held');
		}
		store().bindings.patch(b.key, { armed: [...b.armed, { kind, at: t, from: source, told: false, linked: true, link: name }] });
		drop('armed');
		tryArmed(b.key);
		return undefined;
	}

	// --- Plex control (PX) ---

	/** The Plex control (helpers/apMediaPlexControl.js), made on first use; null while it cannot load. */
	function plexControl() {
		const given = deps.plexControl && typeof deps.plexControl === 'object' ? deps.plexControl : null;
		if (given) return given;
		if (plexControlMade) return plexControlMade;
		if (plexControlFailed) return null;
		try {
			const make = typeof deps.plexControl === 'function' ? deps.plexControl : require('./apMediaPlexControl.js').createPlexControl;
			plexControlMade = make({ pms: pms(), now, timers: trapTimers(), logger: log(), onEnd: effectEnded, random: Math.random });
		} catch (err) {
			plexControlFailed = true;
			log().warn('Plex Media: Plex control is not available:', errText(err));
			return null;
		}
		return plexControlMade;
	}

	/**
	 * halt(): the Plex control lets go, resuming any player the bot paused.
	 * @returns {Promise<void>} settles once the control's stop has (the plays that lift its pauses), at
	 *   once with no control made; never rejects
	 */
	function stopPlexControl() {
		const given = deps.plexControl && typeof deps.plexControl === 'object' ? deps.plexControl : null;
		const c = given || plexControlMade;
		plexControlMade = null;
		plexControlFailed = false;
		if (!c || typeof c.stop !== 'function') return Promise.resolve();
		const failed = (err) => {
			log().warn('Plex Media: the Plex control did not stop cleanly:', errText(err));
		};
		try {
			return Promise.resolve(c.stop()).then(() => undefined, failed);
		} catch (err) {
			failed(err);
			return Promise.resolve();
		}
	}

	/** Whether a Plex switch acts now: traps on, the owner's kill switch not off, homeOwnerToken set, and the switch on. */
	function plexOn(b, need) {
		return trapsOn() && cfg().apMediaPlexControl !== false && ownerTokenSet() && switchOn(b, need);
	}

	function ownPlayers() {
		const list = cfg().apMediaPlexOwnPlayers;
		return new Set((Array.isArray(list) ? list : []).map((id) => String(id)));
	}

	/** The binding's account's live Plex sessions, a title on its list carrying entryKey and title. */
	function plexRows(b) {
		const accountId = consentedAccount(b.userId);
		if (!accountId || !watcher || typeof watcher.liveSessions !== 'function') return [];
		const index = indexFor(b);
		let rows = [];
		try {
			rows = watcher.liveSessions(accountId) || [];
		} catch (_) {
			return [];
		}
		return rows.map((s) => {
			const hit = index && s.ratingKey ? credit.hitsFor(index, { ratingKey: s.ratingKey })[0] : null;
			return hit ? { ...s, entryKey: contracts.entryKey(hit.entry), title: entryLabel(hit.entry) } : { ...s, entryKey: null, title: null };
		});
	}

	/** Game API: the live Plex sessions of the slot's account, a title on its list with entryKey and title (7.3). */
	function plexSessions(key) {
		const b = bindingByKey(key);
		return b ? plexRows(b) : [];
	}

	/**
	 * The live sessions that are the slot's own (7.3): of its consented account, fresh, of a title on
	 * its list, and on account 1 only on the players apMediaPlexOwnPlayers names, since the household's
	 * TVs share that account.
	 */
	function ownSessions(b) {
		const accountId = consentedAccount(b.userId);
		if (!accountId) return [];
		const t = now();
		const fresh = sessionFreshMs();
		const players = accountId === OWNER_ACCOUNT ? ownPlayers() : null;
		return plexRows(b).filter((s) => s.entryKey && t - Number(s.at) <= fresh
			&& (!players || (!!s.player && !!s.player.machineIdentifier && players.has(s.player.machineIdentifier))));
	}

	function plexCanApply(kind, s) {
		const ctl = plexControl();
		if (!ctl || typeof ctl.canApply !== 'function') return false;
		try {
			return !!ctl.canApply(kind, s);
		} catch (_) {
			return false;
		}
	}

	/** Companion-capable, as a pause trap needs it. */
	function plexCanPause(s) {
		return plexCanApply('intermission', s);
	}

	/**
	 * Where an armed trap hits on Plex: the slot's own playing session that takes the trap (a movie or
	 * episode first, then a track), with `control` on; null for any other trap or none.
	 * @returns {{where: 'plex', guildId: string, session: object}|null}
	 */
	function plexTarget(b, kind) {
		if (!PLEX_TRAPS.has(kind) || !plexOn(b, 'control')) return null;
		const playing = ownSessions(b).filter((s) => s.state === 'playing');
		const ordered = [...playing.filter((s) => s.type === 'movie' || s.type === 'episode'), ...playing.filter((s) => s.type === 'track')];
		const s = ordered.find((x) => plexCanApply(kind, x));
		return s ? { where: 'plex', guildId: `plex:${s.player.machineIdentifier}`, session: s } : null;
	}

	/**
	 * Outside the queue: one of the slot's own Plex streams stopped, noted first as the bot's. A stream
	 * the control found gone, or on another title, with no terminate or Companion stop sent (`sent`
	 * not true) takes that note back, so its end is the person's; once one went out, the note stays.
	 * @returns {Promise<{stopped: boolean, how: string|null, code: string|null, sent?: boolean}>} the
	 *   control's answer
	 */
	function plexStop(b, session, reason) {
		const note = noteBotStop(sessionMatch(session));
		return background(async () => {
			const ctl = plexControl();
			let r = null;
			if (ctl && typeof ctl.stopStream === 'function') {
				try {
					r = await ctl.stopStream(session, { reason });
				} catch (err) {
					log().warn(`Plex Media: a Plex stream of ${b.slot} could not be stopped:`, errText(err));
				}
			}
			const out = r && typeof r === 'object' ? r : { stopped: false, how: null, code: 'ERROR' };
			record('apmedia-plex', { slot: b.slot, action: 'stop', product: session.player ? session.player.product : null, outcome: out.stopped ? 'stopped' : 'failed', code: out.code || null });
			if (!out.stopped && PLEX_STOP_NOTHING.has(out.code) && out.sent !== true) takeBackNote(note);
			return out;
		});
	}

	/**
	 * A received death's pause of the slot's Plex player, noted first as the bot's; it stays paused. A
	 * session the control found not listed, not playing, or gone during the pause's read-back takes
	 * that note back.
	 */
	async function plexPause(b, session) {
		const note = noteBotPause(sessionMatch(session));
		const ctl = plexControl();
		let r = null;
		if (ctl && typeof ctl.pauseNow === 'function') {
			try {
				r = await ctl.pauseNow(session);
			} catch (err) {
				log().warn(`Plex Media: the Plex player of ${b.slot} could not be paused:`, errText(err));
			}
		}
		const out = r && typeof r === 'object' ? r : { paused: false, code: 'ERROR' };
		record('apmedia-plex', { slot: b.slot, action: 'pause', product: session.player ? session.player.product : null, outcome: out.paused ? 'paused' : 'failed', code: out.code || null });
		if (!out.paused && PLEX_PAUSE_NOTHING.has(out.code)) takeBackNote(note);
		return out;
	}

	/** `control` turned off: a Plex pause in force ends, quietly. */
	function endPlexEffect(key) {
		const rt = runtimes.get(key);
		if (!rt || !rt.effect || !rt.effect.plex) return;
		const b = store().bindings.get(key);
		clearEffect(rt);
		if (!b) return;
		const userId = b.userId;
		background(async () => {
			const ctl = plexControl();
			if (ctl && typeof ctl.end === 'function') await ctl.end(userId);
		});
	}

	/**
	 * Rights Expired with `stops` on: each of the slot's own Plex streams of the title it took stops,
	 * with a line once Plex answers; a stream that had ended, or gone on to another title, gets none.
	 */
	function expiredStops(b, entries) {
		for (const entry of entries) {
			const k = contracts.entryKey(entry);
			const label = entryLabel(entry);
			for (const s of ownSessions(b).filter((x) => x.entryKey === k && (x.state === 'playing' || x.state === 'paused'))) {
				plexStop(b, s, `Your rights to ${label} expired.`).then((r) => {
					if (r && !r.stopped && PLEX_STOP_NOTHING.has(r.code)) return;
					queue(() => {
						const cur = store().bindings.get(b.key) || b;
						announce(cur, r && r.stopped
							? `${ICON.expired} ${code(cur.slot)}: the Plex stream of ${bold(label)} stopped: its rights expired.`
							: `${ICON.expired} ${code(cur.slot)}: the Plex stream of ${bold(label)} could not be stopped (${(r && r.code) || 'ERROR'}).`);
					}, 'a Plex stop');
				});
			}
		}
	}

	// --- watches ---------------------------------------------------------------------------

	function reconcile({ retry = false } = {}) {
		if (!running) return;
		const archipelago = !!cfg().archipelagoEnabled;
		const keys = new Set();
		for (const b of bindings()) {
			keys.add(b.key);
			const rt = runtimeOf(b.key);
			indexFor(b);
			if (!CREDITED.has(b.state) || !archipelago) {
				dropClient(rt);
				continue;
			}
			const watch = monitor().getWatch(b.watchId);
			if (!watch) {
				orphan(b, rt);
				continue;
			}
			const sig = signature(watch);
			if (rt.client && rt.targetSig === sig) continue;
			// A refused slot is tried again by start(), /apmedia retry and a change of its room;
			// rebuilding it for any other archipelago* setting would only be refused again.
			if (!rt.client && b.state === 'refused' && !retry && rt.targetSig === sig) continue;
			buildClient(b, watch);
		}
		for (const [key, rt] of runtimes) {
			if (keys.has(key)) continue;
			dropClient(rt);
			forgetHeard(rt);
			forgetTraps(rt);
			forgetLists(rt);
			runtimes.delete(key);
		}
		for (const b of bindings()) maybeBackfill(b);
	}

	function applyWatchChange(watchId, change) {
		if (!running) return;
		const id = Number(watchId);
		for (const b of bindings()) {
			if (b.watchId !== id) continue;
			const rt = runtimeOf(b.key);
			if (change === 'removed') {
				if (CREDITED.has(b.state)) orphan(b, rt);
				else dropClient(rt);
			} else if (change === 'disabled') {
				dropClient(rt);
			} else if (CREDITED.has(b.state) && cfg().archipelagoEnabled) {
				const watch = monitor().getWatch(id);
				if (watch) buildClient(b, watch);
				else orphan(b, rt);
			}
		}
	}

	// A binding that joins an account the history poll already follows misses the rows that poll
	// has marked seen, and those older than its 7-day window: one read from the seed's start covers
	// both, for this binding alone. An account never polled is read from the floor anyway. A binding
	// restored from an unlink reads from its gapWindowS, or its gapFromS without one, instead
	// (restoreKept), since the poll may have marked that stretch seen for another binding. Only a
	// read's end is stored, so one that failed, or was still out when the process stopped, runs again
	// at the next Connected, start or consent.
	function maybeBackfill(b) {
		if (!running || !watcher || !b || !CREDITED.has(b.state)) return;
		const seed = b.seedName;
		const accountId = consentedAccount(b.userId);
		const index = indexFor(b);
		if (!seed || !accountId || !index || backfilling.has(b.key)) return;
		const whole = b.backfillSeed !== seed;
		const gapFromS = Number.isFinite(b.gapFromS) && b.gapFromS > 0 ? b.gapFromS : null;
		if (!whole && gapFromS === null) return;
		if (!store().marks.get(accountId)) {
			store().bindings.patch(b.key, whole ? { backfillSeed: seed } : { gapFromS: null, gapWindowS: null, gapSkip: null });
			return;
		}
		backfilling.add(b.key);
		const key = b.key;
		const seedFloorS = Math.floor(index.generatedAtMs / 1000);
		// The rows the poll had read by the unlink, credited then: a restore's read starts before them.
		const skip = !whole && Array.isArray(b.gapSkip) ? new Set(b.gapSkip.map(String)) : null;
		const windowS = !whole && Number.isFinite(b.gapWindowS) && b.gapWindowS > 0 ? b.gapWindowS : null;
		// A row whose Plex read fails holds back none of the rows after it; the whole read runs again.
		let failed = null;
		const deliver = (event) => handleEvent(event, key).catch((err) => {
			failed = failed || err;
		});
		watcher.backfill({ accountId, floorS: whole ? seedFloorS : Math.max(seedFloorS, windowS ?? gapFromS), deliver, skip })
			.then(() => {
				if (failed) throw failed;
				// Released on the queue, where every caller of this runs, so none starts the read again
				// between its end and the patch that records it.
				queue(() => {
					backfilling.delete(key);
					const current = store().bindings.get(key);
					if (!current || current.seedName !== seed) return;
					if (whole) store().bindings.patch(key, { backfillSeed: seed });
					else if (current.gapFromS === gapFromS) store().bindings.patch(key, { gapFromS: null, gapWindowS: null, gapSkip: null });
				}, 'a backfill');
			})
			.catch((err) => {
				backfilling.delete(key);
				log().warn(`Plex Media: could not read the Plex history of ${b.slot} ${whole ? 'from its seed\'s start' : 'from its unlink on'}:`, errText(err));
			});
	}

	// --- announcements ---------------------------------------------------------------------

	function announceMode() {
		const mode = cfg().apMediaAnnounce;
		const spec = contracts.SETTINGS.apMediaAnnounce;
		return spec.values.includes(mode) ? mode : spec.default;
	}

	function batchMs() {
		const seconds = Number(cfg().archipelagoBatchSeconds);
		return Math.max(1000, (Number.isFinite(seconds) && seconds > 0 ? seconds : 5) * 1000);
	}

	function channelFor(b) {
		const configured = String(cfg().apMediaChannelId || '').trim();
		if (configured) return configured;
		let watch = null;
		try {
			watch = monitor().getWatch(b.watchId);
		} catch (_) {}
		if (watch && watch.channelId) return String(watch.channelId);
		// The watch may be gone (that is what an orphan notice says), so its channel is kept too.
		const rt = runtimes.get(b.key);
		return (rt && rt.channelId) || (b.watchChannelId ? String(b.watchChannelId) : null);
	}

	/** A credit line: off with apMediaAnnounce 'off' or the binding's own announce flag. */
	function announce(b, line) {
		if (!line || !b || b.announce === false || announceMode() === 'off') return;
		post(channelFor(b), line);
	}

	/** A refusal, a lost watch or a new seed: posted whatever the announce settings, it needs a fix. */
	function notice(b, line) {
		post(channelFor(b), line);
	}

	function bufferOf(channelId) {
		let buf = channels.get(channelId);
		if (!buf) {
			buf = { lines: [], timer: null, heldAt: null, dropped: 0, sending: Promise.resolve() };
			channels.set(channelId, buf);
		}
		return buf;
	}

	// Only lines with no Discord client to post them are capped: a running batch empties itself every
	// archipelagoBatchSeconds, and a backfill can bring hundreds of lines into one batch.
	function capHeld(buf) {
		const over = buf.lines.length - MAX_HELD_LINES;
		if (over <= 0) return;
		buf.lines.splice(0, over);
		buf.dropped += over;
	}

	function reportDropped(channelId, buf) {
		if (!buf.dropped) return;
		log().warn(`Plex Media: dropped the oldest ${plural(buf.dropped, 'line')} for channel ${channelId}: at most ${MAX_HELD_LINES} wait while no Discord client can post them.`);
		buf.dropped = 0;
	}

	function post(channelId, line) {
		if (!channelId) {
			log().info(`Plex Media: no channel to post in (set apMediaChannelId): ${line}`);
			return;
		}
		const buf = bufferOf(channelId);
		buf.lines.push(line);
		if (running && kept.discord) {
			arm(channelId, buf);
			return;
		}
		if (buf.heldAt === null) buf.heldAt = now();
		capHeld(buf);
	}

	// One message per channel per archipelagoBatchSeconds, read when the batch starts, so a /config
	// change applies to the next one.
	function arm(channelId, buf) {
		if (buf.timer) return;
		const handle = timers().setTimeout(() => {
			buf.timer = null;
			flush(channelId);
		}, batchMs());
		if (handle && typeof handle.unref === 'function') handle.unref();
		buf.timer = handle;
	}

	function flush(channelId) {
		const buf = channels.get(channelId);
		if (!buf) return Promise.resolve();
		if (buf.timer) {
			timers().clearTimeout(buf.timer);
			buf.timer = null;
		}
		const discord = kept.discord;
		if (!buf.lines.length || !discord) return buf.sending;
		const lines = buf.lines.splice(0);
		buf.heldAt = null;
		reportDropped(channelId, buf);
		buf.sending = buf.sending
			.then(() => sendLines(discord, channelId, buf, lines))
			.catch((err) => log().warn(`Plex Media: posting to channel ${channelId} failed:`, errText(err)));
		return buf.sending;
	}

	// A send through a client !restart destroyed meanwhile goes back in the buffer for the next one,
	// a line at a time, so the held cap and the dropped count stay in lines.
	function requeue(channelId, buf, chunks) {
		buf.lines.unshift(...chunks.flatMap((chunk) => chunk.split('\n')));
		if (buf.heldAt === null) buf.heldAt = now();
		if (running && kept.discord) arm(channelId, buf);
		else capHeld(buf);
	}

	async function sendLines(discord, channelId, buf, lines) {
		const chunks = chunkLines(lines);
		let channel = null;
		try {
			channel = await discord.channels.fetch(channelId);
		} catch (err) {
			if (kept.discord !== discord) return requeue(channelId, buf, chunks);
			log().warn(`Plex Media: channel ${channelId} is unavailable:`, errText(err));
			return;
		}
		if (!channel || typeof channel.send !== 'function') {
			log().warn(`Plex Media: channel ${channelId} cannot take messages.`);
			return;
		}
		for (let i = 0; i < chunks.length; i++) {
			try {
				await channel.send({ content: chunks[i], allowedMentions: { parse: [] } });
			} catch (err) {
				if (kept.discord !== discord) return requeue(channelId, buf, chunks.slice(i));
				log().warn(`Plex Media: a post to channel ${channelId} failed:`, errText(err));
			}
		}
	}

	function holdLines() {
		for (const buf of channels.values()) {
			if (buf.timer) {
				timers().clearTimeout(buf.timer);
				buf.timer = null;
			}
			if (buf.lines.length && buf.heldAt === null) buf.heldAt = now();
			capHeld(buf);
		}
	}

	function releaseHeld() {
		if (!running || !kept.discord) return;
		for (const [channelId, buf] of channels) {
			if (!buf.lines.length) continue;
			if (buf.heldAt !== null && now() - buf.heldAt > HOLD_MS) {
				log().warn(`Plex Media: dropped ${plural(buf.lines.length + buf.dropped, 'line')} for channel ${channelId}, held longer than ${HOLD_MS / 60000} min.`);
				buf.lines.length = 0;
				buf.heldAt = null;
				buf.dropped = 0;
				continue;
			}
			arm(channelId, buf);
		}
	}

	async function flushAll() {
		await Promise.all([...channels.keys()].map((id) => flush(id)));
	}

	// --- the autoskip: locked playlist songs in voice ------------------------------------------

	// Bot.skipLocked's stretch object -> the bindings read for it. The store copies every binding on
	// each read, heard maps and all, and a stretch of skips is one synchronous loop that writes no
	// binding. Read once a song, the copies alone held the bot up for 3 s over 600 songs and 400 KB of
	// bindings.
	const stretchReads = new WeakMap();

	// The bindings whose slots count toward a lock: earning, and not a duplicate link.
	function countingBindings(stretch) {
		const token = stretch !== null && typeof stretch === 'object' ? stretch : null;
		let list = token ? stretchReads.get(token) : undefined;
		if (!list) {
			list = bindings().filter((b) => CREDITED.has(b.state) && !isDuplicate(b));
			if (token) stretchReads.set(token, list);
		}
		return list;
	}

	/**
	 * bot.autoskip while the game runs (attachPlayers): whether the song the bot is about to play in
	 * voice sits in a playlist part locked on the list of someone listening, while nobody listening
	 * has it open on any entry. A song's entries are found the way voice credit finds them. Only a
	 * slot whose client is connected and has reported its inventory can lock a song. A slot that
	 * earns but cannot be read that far (items not known yet, reconnecting, refused) keeps the song
	 * playing, since its credit may still count once the items come; a stale or orphaned one earns
	 * nothing and plays no part, and neither does a duplicate link, which never connects while the
	 * link that counts holds the seed. Synchronous, and never throws: on an error the song plays.
	 * @param {object} entry a Bot queue entry
	 * @param {string[]} userIds who would hear it (Bot.voiceListeners)
	 * @param {object} [stretch] the object Bot.skipLocked hands every check of one stretch of skips:
	 *   the bindings are read once for it
	 * @returns {{slots: string[], playlists: string[]}|null} the slots it is locked on and the names
	 *   of those playlists, or null: play it
	 */
	function lockedFor(entry, userIds, stretch = null) {
		try {
			if (!cfg().apMediaEnabled || cfg().apMediaAutoskip === false) return null;
			if (!autoskip.skippable(entry)) return null;
			const users = new Set(userIds.map(String));
			const ident = voiceModule().identify(entry);
			const slots = [];
			const playlists = [];
			for (const b of countingBindings(stretch)) {
				if (!users.has(b.userId)) continue;
				const index = indexFor(b);
				const hits = credit.hitsFor(index, ident);
				if (!hits.length) continue;
				const rt = runtimeOf(b.key);
				const counts = rt.client && rt.client.isReady ? rt.counts : null;
				if (!counts || hits.some((hit) => credit.isUnlocked(hit.entry, counts, b.redeemed))) return null;
				const parts = hits.filter((hit) => hit.entry.k === 'mix');
				if (!parts.length) continue;
				slots.push(b.slot);
				for (const hit of parts) {
					const name = groupOf(hit.entry, index).name;
					if (!playlists.includes(name)) playlists.push(name);
				}
			}
			return slots.length ? { slots, playlists } : null;
		} catch (err) {
			if (!autoskipWarned) {
				autoskipWarned = true;
				log().warn('Plex Media: could not tell whether a song is locked, so it plays:', errText(err));
			}
			return null;
		}
	}

	// --- lifecycle -------------------------------------------------------------------------

	function ensureWatcher() {
		if (!watcher) {
			const create = deps.createWatcher || require('./apMediaWatch.js').createWatcher;
			watcher = create({
				pms: pms(),
				targets,
				onEvent: (event) => handleEvent(event),
				onJump: (jump) => introJump(jump),
				onSession: (start) => sessionStarted(start),
				onEnd: (end) => sessionEnded(end),
				marks: store().marks,
				config: cfg,
				timers: deps.watcherTimers,
				now: deps.now,
				logger: log(),
			});
		}
		return watcher;
	}

	/**
	 * M1: a forward jump the watcher saw in an episode. When it skipped the episode's intro, a strict
	 * slot with the `intro` switch on hears the skipped stretch; one with the switch off keeps it in
	 * rt.introSeen for the gap line's intro tail.
	 * @param {{accountId: number, ratingKey: string|number, fromMs: number, toMs: number,
	 *   wallMs: number, padMs: number, at: number}} jump
	 */
	async function introJump(jump) {
		if (!jump || typeof jump !== 'object') return;
		const accountId = Number(jump.accountId);
		const strict = eventBindings({ source: 'session', accountId }).filter((b) => {
			const index = indexFor(b);
			return !!index && index.strict;
		});
		if (!strict.length) return;
		const plex = pms();
		if (!plex || typeof plex.markers !== 'function') return;
		let intro;
		try {
			intro = (await plex.markers(jump.ratingKey)).find((m) => m && m.type === 'intro');
		} catch (err) {
			log().debug('Plex Media could not read the markers of', String(jump.ratingKey), errText(err));
			return;
		}
		if (!intro || !require('./apMediaWatch.js').introStep(jump, intro)) return;
		const event = {
			type: 'span', source: 'intro', accountId, ratingKey: jump.ratingKey,
			fromMs: jump.fromMs, toMs: jump.toMs, padMs: jump.padMs, at: jump.at,
		};
		for (const b of strict) {
			const index = indexFor(b);
			const rt = runtimeOf(b.key);
			const hits = (await eventHits(b, index, event)).filter((hit) => hit.entry.k === 'episode' && recordsHeard(b, rt, index, hit.entry));
			if (switchOn(b, 'intro', index)) {
				await handleEvent(event, b.key);
				for (const hit of hits) record('apmedia-intro', { slot: b.slot, title: entryLabel(hit.entry), fromMs: event.fromMs, toMs: event.toMs });
				continue;
			}
			for (const hit of hits) {
				const entryKey = contracts.entryKey(hit.entry);
				rt.introSeen.delete(entryKey);
				rt.introSeen.set(entryKey, { fromMs: event.fromMs, toMs: event.toMs, at: event.at });
				while (rt.introSeen.size > INTRO_SEEN_MAX) rt.introSeen.delete(rt.introSeen.keys().next().value);
			}
		}
	}

	function attachPlayers() {
		const bot = kept.bot;
		if (bot === attachedBot) return;
		detachPlayers();
		if (!bot) return;
		attachedBot = bot;
		bot.autoskip = lockedFor;
		try {
			const voice = voiceModule();
			voiceDetach = voice.attach({
				bot,
				resolve: voice.createResolver(activeIndexes),
				onEvent: (event) => handleEvent(event),
				onCut: (cut) => voiceCut(cut),
				getConfig: cfg,
				defer: deps.voiceDefer,
				now: deps.now,
			});
		} catch (err) {
			log().warn('Plex Media: voice credit could not start:', errText(err));
		}
		try {
			trapsDetach = watchListens(bot);
		} catch (err) {
			log().warn('Plex Media: armed traps cannot watch for a listen:', errText(err));
		}
		if (!bot.books) return;
		try {
			booksDetach = booksModule().attach({
				books: bot.books,
				bookmarks: bookmarks(),
				catalogStore: catalogStore(),
				users: boundUsers,
				onEvent: (event) => handleEvent(event),
				timers: deps.booksTimers,
				now: deps.now,
			});
		} catch (err) {
			log().warn('Plex Media: audiobook credit could not start:', errText(err));
		}
	}

	function detachPlayers() {
		// Only its own: another game attached to the same bot since then keeps its check.
		if (attachedBot && attachedBot.autoskip === lockedFor) attachedBot.autoskip = null;
		for (const off of [voiceDetach, booksDetach, trapsDetach]) {
			if (!off) continue;
			try {
				off();
			} catch (_) {}
		}
		voiceDetach = null;
		booksDetach = null;
		trapsDetach = null;
		attachedBot = null;
	}

	function begin() {
		if (running) {
			attachPlayers();
			releaseHeld();
			return { running: true, reason: null };
		}
		running = true;
		runGeneration += 1;
		startError = null;
		// A record the last off handed over and never heard back about is the start's sweep to put
		// back, and a stale entry here would take the sweep's own notice and clear it before its line.
		offSpeeds.clear();
		try {
			watchOff = monitor().onWatchChange((e) => queue(() => applyWatchChange(e && e.watchId, e && e.change), 'a watch change'));
			ensureWatcher().start();
			if (typeof monitor().setGameDescriber === 'function') describerOff = monitor().setGameDescriber(contracts.GAME, { next: describeNext, hint: describeHint, bound: describeBound });
			attachPlayers();
		} catch (err) {
			startError = errText(err);
			log().error('Plex Media failed to start:', startError);
			halt();
			return { running: false, reason: startError };
		}
		queue(() => reconcile({ retry: true }), 'start');
		// Holds that ran out while the bot was down end now, and the rest get their timers back.
		queue(() => sweepTraps({ start: true }), 'the traps after a start');
		// A removal of Plex playlists that failed runs again, whatever the binding's state: it needs no room.
		queue(() => {
			for (const b of bindings()) if (b.plexLists && b.plexLists.removing) removeLists(b);
		}, 'the Plex playlists after a start');
		armTick();
		releaseHeld();
		warmPlaylists();
		log().info('Plex Media started.');
		return { running: true, reason: null };
	}

	// Autocomplete never waits on Plex, so without this the first playlist keystroke after a boot
	// would find the cache empty.
	function warmPlaylists() {
		try {
			Promise.resolve(yamlBuilder().playlists('')).catch((err) => {
				log().debug('Plex Media could not read the Plex playlists yet:', errText(err));
			});
		} catch (err) {
			log().debug('Plex Media could not read the Plex playlists yet:', errText(err));
		}
	}

	/** @returns {Promise<void>} stopPlexControl's promise; a settled one when the game was not running */
	function halt() {
		if (!running) return Promise.resolve();
		running = false;
		runGeneration += 1;
		if (watchOff) {
			try {
				watchOff();
			} catch (_) {}
			watchOff = null;
		}
		if (describerOff) {
			try {
				describerOff();
			} catch (_) {}
			describerOff = null;
		}
		if (watcher) {
			try {
				watcher.stop();
			} catch (_) {}
		}
		detachPlayers();
		if (tickTimer) trapTimers().clearTimeout(tickTimer);
		tickTimer = null;
		for (const handle of trackTimers) trapTimers().clearTimeout(handle);
		trackTimers.clear();
		for (const rt of runtimes.values()) {
			writeHeard(rt);
			dropClient(rt);
			forgetTraps(rt);
			forgetLists(rt);
			for (const name of ['songsTimer', 'episodesTimer']) {
				if (rt[name]) trapTimers().clearTimeout(rt[name]);
				rt[name] = null;
			}
		}
		// A restart never sends a death for a stop before it.
		for (const key of [...walkouts.keys()]) dropWalkout(key, null);
		botStops = [];
		sessionEnds = [];
		voiceDeaths = [];
		linkSeen.clear();
		stopRunner();
		const lifted = stopPlexControl();
		holdLines();
		return lifted;
	}

	// Once per process, so turning the feature on in /config can start it after a boot that found
	// it off; and once only, or each !restart would add another listener.
	function bindConfig() {
		if (configBound) return;
		configBound = true;
		configStore().onChange((key, value) => {
			if (typeof key !== 'string') return;
			try {
				if (key === 'apMediaEnabled') {
					const on = typeof value === 'boolean' ? value : !!cfg().apMediaEnabled;
					if (on) {
						begin();
					} else {
						// Not in halt(): a !restart's stop() is followed at once by a start that hands the records back.
						speedsBackForOff();
						halt();
					}
				} else if (key === 'apMediaHistorySeconds' || key === 'apMediaSessionSeconds') {
					if (watcher) watcher.rearm();
				} else if ((key === 'apMediaTraps' || key === 'apMediaVoiceTraps') && running) {
					queue(() => sweepTraps(), 'a trap setting change');
				} else if (key.startsWith('archipelago') && running) {
					queue(() => reconcile(), 'an Archipelago setting change');
				}
			} catch (err) {
				log().error('Plex Media could not apply a config change:', errText(err));
			}
		});
	}

	/**
	 * Start, or keep the Discord client and bot for a later start when apMediaEnabled is off.
	 * Call after startArchipelagoMonitor and bot.books.start(). Safe to repeat.
	 * @param {{discord?: object, bot?: object}} [opts]
	 * @returns {{running: boolean, reason: string|null}}
	 */
	function start({ discord, bot } = {}) {
		if (discord !== undefined) kept.discord = discord || null;
		if (bot !== undefined) kept.bot = bot || null;
		bindConfig();
		if (!cfg().apMediaEnabled) return { running: false, reason: 'apMediaEnabled is off' };
		return begin();
	}

	/**
	 * Stop everything and let go of the Discord client and bot (app/utils.js stop). Safe to repeat.
	 * @returns {Promise<void>} settles once the plays lifting the bot's Plex pauses have, for a quit to
	 *   wait on; at once when the game was not running or made no Plex control; never rejects
	 */
	function stop() {
		const lifted = halt();
		kept.discord = null;
		kept.bot = null;
		return lifted;
	}

	// --- reading -----------------------------------------------------------------------------

	function connectionOf(b, rt) {
		if (!running) return 'off';
		if (b.state === 'stale' || b.state === 'orphaned') return b.state;
		if (!cfg().archipelagoEnabled) return 'waiting';
		const client = rt && rt.client;
		if (!client) return b.state === 'refused' ? 'refused' : 'stopped';
		if (client.isReady) return 'connected';
		return rt.connection === 'connected' ? 'connecting' : rt.connection;
	}

	function sessionReach(account, index) {
		if (!watcher || !account || account.consent !== 'granted') return null;
		const last = watcher.lastSession(account.accountId);
		if (!last) return null;
		const hit = index ? credit.hitsFor(index, { ratingKey: last.ratingKey })[0] || null : null;
		const seen = watcher.lastSeen(account.accountId, last.ratingKey);
		const fraction = typeof seen === 'number' ? seen : last.fraction;
		// Floored, since Plex counts a watch only from 90% and 89.6% must not read as 90%; the
		// epsilon keeps 0.29 * 100, which is 28.999... in floating point, at 29.
		const percent = Math.floor(fraction * 100 + 1e-9);
		const video = !!hit && (hit.entry.k === 'movie' || hit.entry.k === 'episode');
		return {
			ratingKey: last.ratingKey,
			entryKey: hit ? contracts.entryKey(hit.entry) : null,
			title: hit ? entryLabel(hit.entry) : null,
			fraction,
			percent,
			at: last.at,
			note: video && fraction < 0.9 ? `${percent}%: Plex counts a watch at 90%` : null,
		};
	}

	/**
	 * Per armed trap of the slot, whether it has somewhere to hit now, by takeArmed's own check: its
	 * player listening through the bot, or a Plex play the trap can take. Such a trap waits for the
	 * bot, as its line said, not for a listen.
	 * @returns {boolean[]} in armed order
	 */
	function listeningByTrap(b) {
		if (!running || !b.armed.length) return b.armed.map(() => false);
		const voice = !!listeningOf(runner(), b.userId);
		return b.armed.map((trap) => voice || !!plexTarget(b, trap.kind));
	}

	/**
	 * One binding's row for /apmedia status. done, ready and locked follow I24's reclassification and
	 * add up to total; goalDone is the count maybeGoal compares (null while it counts nothing); staged
	 * counts the banked ids that wait for a stage (in banked too), and bookProgress is null without a
	 * Book Progress block this bot reads or while the items are not known.
	 * @param {{waitingFor?: string|null}} [opts] waitingFor: the asker's Discord id; the waiting-on
	 *   summary (I26) goes only to the slot's own player
	 */
	function statusRow(b, { waitingFor = null } = {}) {
		const rt = runtimes.get(b.key) || null;
		const index = indexFor(b);
		const sets = slotSets(b, rt);
		const { counts, known } = countsFor(rt, index);
		const tally = index ? { total: index.entries.length, ready: 0, locked: 0, collected: 0, collectedDone: 0, doneOwn: 0 } : null;
		const open = [];
		if (index) {
			for (const entry of index.entries) {
				const c = classify(b, entry, counts, sets, index);
				if (c.collected) tally.collected += 1;
				if (c.status === 'ready') {
					tally.ready += 1;
					open.push(entry);
				} else if (c.status === 'locked') tally.locked += 1;
				else if (c.collected) tally.collectedDone += 1;
				else tally.doneOwn += 1;
			}
		}
		let waiting = null;
		if (index && marksFor(b, waitingFor, index)) {
			const marks = waitingOf(b, rt, index, open, sets.earned);
			const by = new Map();
			for (const per of marks.values()) for (const [player, n] of per) by.set(player, (by.get(player) || 0) + n);
			if (marks.size) waiting = { titles: marks.size, items: keyItems(by), players: waitingNames(rt, by) };
		}
		const goalOwn = goalPlayed(b, index, sets.released);
		const counted = index ? goalIds(b, rt, index, sets.checked, goalOwn) : null;
		const goalDone = counted ? credit.progress(index, counted).done : null;
		const goalCount = index ? index.goalCount : null;
		const heldBack = index && index.strict ? heldTitles(b, index, sets).length : 0;
		const account = accountOf(b.userId);
		const received = known ? counts.wild : null;
		const detail = b.stateDetail && typeof b.stateDetail === 'object' ? { ...b.stateDetail } : null;
		const useful = known ? usefulOf(b, counts) : null;
		const listening = listeningByTrap(b);
		const bp = knownProgress(index);
		return {
			key: b.key,
			watchId: b.watchId,
			slot: b.slot,
			userId: b.userId,
			state: b.state,
			stateDetail: detail,
			seedName: b.seedName,
			label: index ? index.label : null,
			connection: connectionOf(b, rt),
			indexKnown: !!index,
			inventoryKnown: known,
			heldBack,
			switches: switchRows(b, index),
			done: tally ? tally.doneOwn + tally.collectedDone : null,
			total: tally ? tally.total : null,
			goalCount,
			goalPercent: index ? index.goalPercent : null,
			// With an index the goal count is at least 1, so a goalDone that counts nothing leaves goalSent to decide.
			goalReached: !!index && (b.goalSent || goalDone >= goalCount),
			goalSent: b.goalSent,
			goalDone,
			goalOwn,
			ready: tally ? tally.ready : null,
			locked: tally ? tally.locked : null,
			collected: tally ? tally.collected : null,
			collectedDone: tally ? tally.collectedDone : null,
			doneOwn: tally ? tally.doneOwn : null,
			waiting,
			leave: b.leave ? { since: b.leave.at, titles: b.leave.titles, checks: b.leave.checks, next: b.leave.next } : null,
			plexLists: listsRow(b, rt, index, sets),
			pending: b.pending.length,
			banked: b.banked.length,
			staged: index ? stagedIds(b, index, counts).length : 0,
			bookProgress: bp && known
				? { have: progressHave(index, counts), copies: bp.stages - 1, open: credit.openStage(index, counts), stages: bp.stages }
				: null,
			wildTickets: { received, used: b.wildUsed, available: received === null ? null : Math.max(0, received - b.wildUsed) },
			snacks: known ? { received: counts.snacks, spent: b.snackSpent, held: Math.max(0, counts.snacks - b.snackSpent) } : null,
			snackBar: index && index.snackBar
				? { price: index.snackBar.price, trades: index.snackBar.trades, tradesLeft: Math.max(0, index.snackBar.trades - b.trades) }
				: null,
			fastForwards: useful ? useful.fastForward : null,
			remoteControls: useful ? useful.remoteControl : null,
			holds: holdsOf(b, index),
			armed: b.armed.map((trap) => ({ kind: trap.kind, name: TRAP_NAMES[trap.kind], from: trap.from, at: trap.at, until: trap.at + ARMED_MAX_MS })),
			armedListening: listening.includes(true),
			armedListeningByTrap: listening,
			effect: effectOn(rt, now()) ? { kind: rt.effect.kind, name: TRAP_NAMES[rt.effect.kind], until: rt.effect.until } : null,
			slowMotion: b.speedRestore ? { until: b.speedRestore.until } : null,
			account: account ? { accountId: account.accountId, name: account.name, consent: account.consent, implicit: account.implicit } : null,
			lastSession: sessionReach(account, index),
			lastCredit: b.lastCredit,
			announce: b.announce,
		};
	}

	/**
	 * The binding's holds as status shows them: Buffering's end (or its length while it waits for
	 * the slot's next credit) with the checks it holds, and each title whose rights are out.
	 */
	function holdsOf(b, index) {
		const t = now();
		const titles = Object.entries(b.expired).filter(([, until]) => until > t);
		const perTitle = new Map();
		let other = 0;
		for (const id of b.held) {
			const entry = index ? index.byLocation.get(id) : null;
			const k = entry ? contracts.entryKey(entry) : null;
			if (k !== null && titles.some(([key]) => key === k)) perTitle.set(k, (perTitle.get(k) || 0) + 1);
			else other += 1;
		}
		return {
			held: b.held.length,
			buffering: b.holdUntil > t ? { until: b.holdUntil, held: other } : null,
			bufferingNextMs: b.holdMs,
			expired: titles.map(([key, until]) => {
				const entry = index ? index.byKey.get(key) : null;
				return { entryKey: key, title: entry ? entryLabel(entry) : key, until, held: perTitle.get(key) || 0 };
			}),
		};
	}

	// Kept in step with connectionOf: its 'off' comes from the first two causes, 'waiting' from the third.
	function stoppedReason() {
		const c = cfg();
		if (!c.apMediaEnabled) return 'Plex Media is off (`apMediaEnabled`), so no slot connects and nothing counts.';
		if (!running) {
			return startError
				? `Plex Media failed to start: ${startError.replace(/\.$/, '')}.`
				: 'Plex Media is not running yet: it starts once the bot is connected to Discord.';
		}
		if (!c.archipelagoEnabled) return 'The Archipelago monitor is off (`archipelagoEnabled`), and Plex Media slots connect through its watches.';
		return null;
	}

	/**
	 * Per-binding status. target: a binding key, a Discord user id (their bindings), or nothing (all).
	 * @param {{waitingFor?: string|null}} [opts] waitingFor: the asker's Discord id, for the waiting-on
	 *   summary of their own slots
	 * @returns {{ok: true, message: string, reason: string|null, bindings: object[]}} reason says why
	 *   no slot can connect (rows with connection 'off' or 'waiting') and ends message too; else null
	 */
	function status(target, { waitingFor = null } = {}) {
		let list = bindings();
		if (typeof target === 'string' && target.includes('::')) {
			list = list.filter((b) => b.key === target);
		} else if (target !== undefined && target !== null && target !== '') {
			const user = discordIdOf(target);
			list = list.filter((b) => b.userId === user);
		}
		const rows = list.map((b) => statusRow(b, { waitingFor }));
		const reason = stoppedReason();
		let message = rows.length ? plural(rows.length, 'Plex Media slot') : 'No Plex Media slot is linked.';
		if (reason) message = `${message.replace(/\.$/, '')}. ${reason}`;
		return { ok: true, message, reason, bindings: rows };
	}

	function hintedEntries(b, index) {
		const out = new Map();
		let rows = null;
		try {
			rows = monitor().listHints(b.watchId);
		} catch (_) {}
		if (!Array.isArray(rows)) return out;
		const slot = b.slot.toLowerCase();
		for (const row of rows) {
			if (!row || String(row.finder || '').toLowerCase() !== slot) continue;
			// Nobody can use these: the receiver turned the item down, or has goaled or released. A row
			// from a monitor without the fields is kept.
			if (row.avoid === true || row.status === HINT_AVOID || row.done === true) continue;
			const location = Number(row.location ?? row.locationId);
			let entries;
			if (Number.isSafeInteger(location) && location > 0) {
				const entry = index.byLocation.get(location);
				entries = entry ? [entry] : [];
			} else {
				const name = typeof row.where === 'string' ? row.where : '';
				entries = name ? index.entries.filter((e) => namesLocation(e, name)) : [];
			}
			for (const entry of entries) {
				const key = contracts.entryKey(entry);
				if (!out.has(key)) out.set(key, []);
				out.get(key).push({
					receiver: row.receiver ? String(row.receiver) : '',
					item: row.item ? String(row.item) : null,
					priority: row.priority === true || row.status === HINT_PRIORITY,
					locationId: Number.isSafeInteger(location) && location > 0 ? location : null,
				});
			}
		}
		for (const hints of out.values()) hints.sort((x, y) => Number(y.priority) - Number(x.priority));
		return out;
	}

	function receiversOf(hints) {
		return [...new Set((hints || []).map((h) => h.receiver).filter(Boolean))];
	}

	/** One title's standing, from what a person typed (findEntry's rules), or null. */
	function standingOf(key, entryRef) {
		const found = findEntry(key, entryRef);
		return found.ok ? standing(bindingByKey(key), found.entry) : null;
	}

	/**
	 * The titles of a strict slot whose checkpoints a gap holds back, in list order: status counts
	 * them and progress lists them, so the two always agree. A locked title is left out, as its
	 * checkpoints wait for its unlock first, a collected one that reads locked included.
	 * @param {object} sets slotSets(b, rt), the object both callers build
	 * @returns {object[]} their standings
	 */
	function heldTitles(b, index, sets) {
		const rt = runtimes.get(b.key) || null;
		const positions = positionsOf(index);
		const read = { hints: new Map(), sets };
		const held = [];
		for (const entryKey of Object.keys((rt && rt.heard) || b.heard || {})) {
			const entry = index.byKey.get(entryKey);
			const s = entry ? standing(b, entry, read) : null;
			if (s && s.status !== 'locked' && s.heard && s.heard.heldBack.length) held.push({ s, position: positions.get(entry) });
		}
		return held.sort((x, y) => x.position - y.position).map((x) => x.s);
	}

	/**
	 * Where one title stands, or with no title the open titles to watch next (at most 5) and every
	 * title a gap holds back (held, as heldTitles). Read only.
	 * @returns {{ok: false, message: string}|{ok: true, key: string, slot: string, standing: object}|
	 *   {ok: true, key: string, slot: string, open: number, picks: object[], held: Array<{entryKey:
	 *   string, title: string, ref: string, gap: {fromMs: number, toMs: number}, furthestMs: number}>}}
	 */
	function progress(key, entryRef = null) {
		const b = bindingByKey(key);
		if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
		const index = indexFor(b);
		if (!index) return { ok: false, message: `${code(b.slot)} has not connected yet, so its list is not known.` };
		if (entryRef !== null && entryRef !== undefined && entryRef !== '') {
			const found = findEntry(key, entryRef);
			if (!found.ok) return found;
			const s = standing(b, found.entry);
			if (!s) return { ok: false, message: `${bold(found.title)} could not be read just now.` };
			return { ok: true, key: b.key, slot: b.slot, standing: s };
		}
		const rt = runtimes.get(b.key) || null;
		const ranges = (rt && rt.heard) || b.heard || {};
		const read = { hints: hintedEntries(b, index), sets: slotSets(b, rt) };
		const { counts } = countsFor(rt, index);
		const open = [];
		index.entries.forEach((entry, position) => {
			const raw = credit.entryStatus(entry, counts, b.redeemed, read.sets.checked);
			if (raw !== 'ready' && !(raw === 'done' && isCollected(b, entry, read.sets))) return;
			if (finishedEarly(b, index, entry, read.sets)) return;
			const s = standing(b, entry, read);
			if (s && s.status === 'ready') open.push({ s, position, tier: pickTier(s, ranges) });
		});
		open.sort((x, y) => x.tier - y.tier
			|| (x.tier >= 4 ? x.s.distanceMs - y.s.distanceMs : 0)
			|| x.position - y.position);
		const held = index.strict ? heldTitles(b, index, read.sets).map((s) => ({
			entryKey: s.entryKey,
			title: s.title,
			ref: s.ref,
			gap: { fromMs: s.heard.gap.fromMs, toMs: s.heard.gap.toMs },
			furthestMs: s.heard.furthestMs,
		})) : [];
		return { ok: true, key: b.key, slot: b.slot, open: open.length, picks: open.slice(0, PICKS_MAX).map((o) => o.s), held };
	}

	/**
	 * An audiobook finished before its last stage opened (world 0.4.1's Book Progress): its finish
	 * banked and every other location of it earned, so nothing is left to earn by playing it.
	 */
	function finishedEarly(b, index, entry, sets) {
		if (!knownProgress(index) || entry.k !== 'book') return false;
		const where = credit.entryLocations(entry);
		return where.main.length > 0 && where.main.every((id) => b.banked.includes(id)) && where.checkpoints.every((cp) => sets.earned.has(cp.id));
	}

	/**
	 * A book whose next check, or with none left its unearned finish, waits for a stage Book Progress
	 * has not opened. A finish another player's collect checked waits for none: the book is open, so
	 * playing it to the end records that finish as the slot's own at once (creditIds' replayed ids).
	 */
	function waitsForStage(s) {
		const st = s.stages;
		if (!st) return false;
		const next = s.checkpoints && s.checkpoints.next;
		return next ? next.stage > st.open : st.open < st.of && st.finishWaits;
	}

	function pickTier(s, ranges) {
		// Before the hint tiers: playing such a book earns nothing now, hinted or not.
		if (waitsForStage(s)) return 6;
		if (s.hints.some((h) => h.priority)) return 1;
		if (s.hints.length) return 2;
		if (s.heard && s.heard.heldBack.length) return 3;
		const heard = ranges[s.entryKey];
		return s.checkpoints.earned > 0 || (Array.isArray(heard) && heard.length) ? 4 : 5;
	}

	/** The credited binding a watch's `!ap next` asks about: the one on that watch first, else the first. */
	function describedBinding(watchId, seedName, slot) {
		if (typeof seedName !== 'string' || !seedName) return null;
		const name = String(slot ?? '').toLowerCase();
		const found = bindings().filter((b) => CREDITED.has(b.state) && !isDuplicate(b)
			&& b.seedName === seedName && String(b.slot).toLowerCase() === name);
		return found.find((b) => b.watchId === Number(watchId)) || found[0] || null;
	}

	/**
	 * The `next` describer: a gap tag for each checkpoint id a strict slot's gap holds back. Reads
	 * no scout and no placement, and never throws.
	 * @param {{watchId: number, seedName: string, slot: string, ids: number[]}} q
	 * @returns {Map<number, string>}
	 */
	function describeNext(q) {
		const out = new Map();
		try {
			const b = q && typeof q === 'object' ? describedBinding(q.watchId, q.seedName, q.slot) : null;
			const index = b ? indexFor(b) : null;
			if (!index || !index.strict || !Array.isArray(q.ids)) return out;
			const sets = slotSets(b, runtimes.get(b.key) || null);
			const options = { hints: new Map(), sets };
			const read = new Map();
			for (const raw of q.ids) {
				const id = Number(raw);
				const entry = index.byLocation.get(id);
				if (!entry) continue;
				const cp = credit.entryLocations(entry).checkpoints.find((c) => c.id === id);
				if (!cp) continue;
				if (!read.has(entry)) read.set(entry, standing(b, entry, options));
				const s = read.get(entry);
				if (s && s.text.tag && s.heard && s.heard.gap && cp.atMs > s.heard.gap.fromMs && !sets.earned.has(cp.id)) out.set(id, s.text.tag);
			}
		} catch (err) {
			log().debug('Plex Media could not describe the next checks:', errText(err));
		}
		return out;
	}

	/**
	 * The `hint` describer: one line for a hint ping on where the slot stands with the hinted
	 * location. Reads no scout and no placement, and never throws.
	 * @param {{watchId: number, seedName: string, slot: string, location: number}} q
	 * @returns {string|null} null without a crediting binding, a known inventory, or a location of
	 *   its list the room has not counted
	 */
	/**
	 * The monitor's question for a relayed DeathLink (7.4): whether a binding on that watch holds the
	 * slot that sent it, on the room's seed, and posts its own death line: its announcements and the
	 * server's are on. A muted slot's death is left to the relay.
	 * @param {{watchId: number, seedName: string|null, slot: string}} q
	 */
	function describeBound(q) {
		if (!q || typeof q !== 'object' || announceMode() === 'off') return false;
		const watchId = Number(q.watchId);
		const slot = String(q.slot ?? '').toLowerCase();
		return !!slot && bindings().some((b) => b.watchId === watchId && b.slot.toLowerCase() === slot
			&& (!q.seedName || !b.seedName || b.seedName === q.seedName) && b.announce !== false);
	}

	function describeHint(q) {
		try {
			const b = q && typeof q === 'object' ? describedBinding(q.watchId, q.seedName, q.slot) : null;
			const index = b ? indexFor(b) : null;
			const rt = b ? runtimes.get(b.key) || null : null;
			if (!index || !rt || !rt.counts) return null;
			const id = Number(q.location);
			const entry = Number.isSafeInteger(id) ? index.byLocation.get(id) : null;
			if (!entry || rt.checked.has(id)) return null;
			const s = standing(b, entry, { hints: new Map() });
			return s ? hintLine(b, rt, entry, id, s) : null;
		} catch (err) {
			log().debug('Plex Media could not describe a hint:', errText(err));
			return null;
		}
	}

	function hintLine(b, rt, entry, id, s) {
		const opens = (o) => (o && o.unit
			? `${bold(clip(o.unit, 80))} opens it${o.step > 1 ? ` (${o.have} of ${o.step} received)` : ''}.`
			: 'an item from the multiworld opens it.');
		if (b.pending.includes(id)) {
			return rt.client && rt.client.isReady
				? `${ICON.buffering} Earned already and sent: the room has not counted it yet.`
				: `${ICON.buffering} Earned already: it goes out once ${code(b.slot)} is connected again.`;
		}
		if (b.held.includes(id)) {
			const t = now();
			const expiry = b.expired[s.entryKey];
			const until = Math.max(b.holdUntil > t ? b.holdUntil : 0, expiry > t ? expiry : 0);
			return until ? `${ICON.buffering} Earned already: a trap holds it until ${stamp(until)}.` : `${ICON.buffering} Earned already: a trap holds it.`;
		}
		const st = s.stages;
		const j = st ? credit.stageOf(indexFor(b), entry, id) : 1;
		const closed = !!st && j > st.open;
		if (b.banked.includes(id)) {
			if (closed) return `${ICON.locked} Earned already, waiting for Book Progress: stage ${j} opens with the ${ordinal(j - 1)}${soFar(st.have)}.`;
			return `${ICON.locked} Earned already, waiting for its unlock: ${opens(s.opener)}`;
		}
		if (s.status === 'locked') {
			const ticket = s.opener && s.opener.tickets > 0
				? ` A Wild Ticket opens it now: ${commandCode(`${cfg().commandPrefix || '!'}apmedia redeem ${s.ref}`)}.`
				: '';
			return `${ICON.locked} Locked: ${opens(s.opener)}${ticket}`;
		}
		const cp = credit.entryLocations(entry).checkpoints.find((c) => c.id === id);
		if (cp && closed) {
			return `${ICON.open} Open to ${formatDuration(st.openToMs)} (stage ${st.open} of ${st.of}): this check at ${formatDuration(cp.atMs)} is in stage ${j}, which opens with the ${ordinal(j - 1)} Book Progress${soFar(st.have)}.`;
		}
		if (cp) {
			const at = formatDuration(cp.atMs);
			const gap = s.heard && s.heard.gap && cp.atMs > s.heard.gap.fromMs ? s.heard.gap : null;
			const held = gap ? `heard through ${clock(gap.fromMs)}, then from ${clock(gap.toMs)}; this check at ${at} waits for that stretch.` : null;
			if (s.status === 'done') {
				const verb = VERB[entry.k] || 'finished';
				return held ? `${ICON.done} Already ${verb}, but held by a gap: ${held}` : `${ICON.done} Already ${verb}; this check at ${at} was not earned.`;
			}
			if (held) return `${ICON.open} Open, but held by a gap: ${held}`;
			const notStarted = `${ICON.open} Open and not started: this check is at ${at}.`;
			if (s.heard) return s.heard.throughMs > 0 ? `${ICON.open} Open: heard through ${clock(s.heard.throughMs)}; this check is at ${at}.` : notStarted;
			const floor = earnedFloor(b, rt, entry);
			return floor > 0 ? `${ICON.open} Open: checkpoints earned through ${formatDuration(floor)}; this check is at ${at}.` : notStarted;
		}
		if (entry.k === 'movie' || entry.k === 'episode') return `${ICON.open} Open (${formatDuration(s.runtimeMs)}): this check comes when it is watched.`;
		if (entry.k === 'book' && closed) {
			return `${ICON.open} Open to ${formatDuration(st.openToMs)} of ${formatDuration(s.runtimeMs)} (stage ${st.open} of ${st.of}): this check comes when it is finished, and its last stage opens with the ${ordinal(st.of - 1)} Book Progress${soFar(st.have)}.`;
		}
		if (entry.k === 'book') return `${ICON.open} Open (${formatDuration(s.runtimeMs)}): this check comes when it is finished.`;
		const tracks = Array.isArray(entry.tr) ? entry.tr : [];
		const n = tracks.findIndex((tr) => Array.isArray(tr) && Number(tr[entry.k === 'mix' ? 6 : 5]) === id) + 1;
		if (!n) return null;
		const done = s.tracks ? s.tracks.done : 0;
		return `${ICON.open} Open: this check is track ${n} of ${tracks.length}, and ${done} of its tracks ${done === 1 ? 'is' : 'are'} done.`;
	}

	// Discord caps a choice value at 100 characters; a long work id makes a longer entry key.
	function refOf(entry, positions) {
		const key = contracts.entryKey(entry);
		return key.length <= 100 ? key : `#${positions.get(entry)}`;
	}

	/**
	 * One slot's list, grouped (movies, each show, albums, each playlist, books).
	 * @param {{waitingFor?: string|null}} [opts] waitingFor: the asker's Discord id; the ready view
	 *   carries waiting-on marks (I26) only for the slot's own player
	 * @returns {object} see apiNotes
	 */
	function list(key, which = 'ready', { waitingFor = null } = {}) {
		const b = bindingByKey(key);
		if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
		const state = String(which || 'ready').toLowerCase();
		if (!LIST_STATES.includes(state)) return { ok: false, message: `Pick one of ${LIST_STATES.join(', ')}.` };
		const index = indexFor(b);
		if (!index) return { ok: false, message: `${code(b.slot)} has not connected yet, so its list is not known.` };
		const rt = runtimes.get(b.key) || null;
		const sets = slotSets(b, rt);
		const checked = sets.checked;
		const { counts, known } = countsFor(rt, index);
		const hinted = hintedEntries(b, index);
		const positions = positionsOf(index);
		const groups = new Map();
		const totals = { ready: 0, locked: 0, done: 0, total: index.entries.length, collected: 0 };
		const hintedFound = state === 'done' ? null : [];
		const readyRows = [];
		const t = now();
		for (const entry of index.entries) {
			const { status, collected, left } = classify(b, entry, counts, sets, index);
			totals[status] += 1;
			if (collected) totals.collected += 1;
			const g = groupOf(entry, index);
			let group = groups.get(g.key);
			if (!group) {
				group = { key: g.key, name: g.name, kind: g.kind, total: 0, ready: 0, locked: 0, done: 0, next: null, rows: [] };
				groups.set(g.key, group);
			}
			group.total += 1;
			group[status] += 1;
			if (status === 'ready' && group.next === null) group.next = entryLabel(entry);
			const entryKey = contracts.entryKey(entry);
			if (hintedFound && hinted.has(entryKey)) hintedFound.push({ entry, entryKey, status, collected, left });
			if (status !== state) continue;
			const unit = index.units.get(Number(entry.u));
			const row = {
				entryKey,
				ref: refOf(entry, positions),
				kind: entry.k,
				title: entryLabel(entry),
				runtimeMs: Number(entry.d) || 0,
				runtime: formatDuration(entry.d),
				status,
				hinted: hinted.has(entryKey),
				hintedFor: receiversOf(hinted.get(entryKey)),
				unit: unit ? unit.name : null,
				step: Number(entry.s) || 1,
			};
			if (collected) {
				row.collected = true;
				row.left = left;
			}
			if (b.expired[entryKey] > t) row.expiredUntil = b.expired[entryKey];
			if (entry.k === 'album' || entry.k === 'mix') {
				const main = credit.entryLocations(entry).main;
				row.tracks = { done: main.filter((id) => checked.has(id)).length, total: main.length };
			}
			if (entry.k === 'mix') row.songs = songsOf(entry);
			if (g.kind === 'series') row.number = entry.sq;
			const stage = status === 'ready' ? rowStage(b, index, entry, counts) : null;
			if (stage) row.stage = stage;
			group.rows.push(row);
			if (status === 'ready') readyRows.push({ entry, row });
		}
		// A series opens in step order, which a list whose `book:` piece named a later book first does
		// not follow; the sort is stable, so a tie keeps list order.
		for (const group of groups.values()) if (group.kind === 'series') group.rows.sort((x, y) => x.step - y.step);
		const shown = [...groups.values()].filter((g) => g.rows.length);
		const note = known ? '' : ' (its items are not reported yet, so this shows what was open at the start)';
		const holds = holdsOf(b, index);
		const collectedTail = totals.collected ? `; ${totals.collected} checked by another player's collect` : '';
		const out = {
			ok: true,
			message: `${code(b.slot)}: ${totals.ready} ready, ${totals.locked} locked, ${totals.done} done of ${totals.total}${collectedTail}${note}.`,
			key: b.key,
			slot: b.slot,
			which: state,
			inventoryKnown: known,
			totals,
			groups: shown,
			buffering: holds.buffering,
		};
		if (hintedFound) out.hinted = hintedBlock(b, rt, hinted, hintedFound, positions, sets);
		if (state === 'ready' && marksFor(b, waitingFor, index)) {
			const ready = !!(rt && rt.client && rt.client.isReady);
			if (ready) maybeScout(b, rt);
			if (rt && rt.scout && rt.scout.seed === b.seedName) {
				const marks = waitingOf(b, rt, index, readyRows.map((r) => r.entry), sets.earned);
				for (const { entry, row } of readyRows) {
					const by = marks.get(entry);
					if (by) row.waiting = { items: keyItems(by), players: waitingNames(rt, by) };
				}
				out.waitingNote = null;
			} else {
				out.waitingNote = ready ? 'pending' : 'offline';
			}
		}
		return out;
	}

	/**
	 * list()'s Hinted block: every hinted title whatever its status, priority first, then in list
	 * order. It reads the sets list() built: list() answers every autocomplete keystroke.
	 */
	function hintedBlock(b, rt, hinted, found, positions, sets) {
		if (!found.length) return [];
		const index = indexFor(b);
		const read = { hints: hinted, sets };
		const rows = found.map(({ entry, entryKey, status, collected, left }) => {
			const unit = index.units.get(Number(entry.u));
			const s = standing(b, entry, read);
			return {
				entryKey,
				ref: refOf(entry, positions),
				title: entryLabel(entry),
				kind: entry.k,
				status,
				unit: unit ? unit.name : null,
				step: Number(entry.s) || 1,
				collected,
				...(collected ? { left } : {}),
				hints: (hinted.get(entryKey) || []).map(({ receiver, item, priority }) => ({ receiver, item, priority })),
				tag: s ? s.text.tag : null,
			};
		});
		const first = (row) => Number(row.hints.some((h) => h.priority));
		return rows.sort((x, y) => first(y) - first(x));
	}

	/**
	 * A list title from what a person typed: `#n` (list position), an entry key, or a title.
	 * @returns {{ok: true, entry: object, entryKey: string, title: string}|{ok: false, message: string, candidates?: string[]}}
	 */
	function findEntry(key, text) {
		const b = bindingByKey(key);
		if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
		const index = indexFor(b);
		if (!index) return { ok: false, message: `${code(b.slot)} has not connected yet, so its list is not known.` };
		const raw = typeof text === 'string' ? text.trim() : '';
		if (!raw) return { ok: false, message: 'Name a title from the list.' };
		const found = (entry) => ({ ok: true, entry, entryKey: contracts.entryKey(entry), title: entryLabel(entry) });
		const position = /^#(\d+)$/.exec(raw);
		if (position) {
			const entry = index.entries[Number(position[1]) - 1];
			return entry ? found(entry) : { ok: false, message: `The list has no title #${position[1]}.` };
		}
		if (index.byKey.has(raw)) return found(index.byKey.get(raw));
		const wanted = credit.normTitle(raw);
		if (!wanted) return { ok: false, message: 'Name a title from the list.' };
		const pick = (test) => index.entries.filter(test);
		let matches = pick((e) => credit.normTitle(entryLabel(e)) === wanted);
		if (!matches.length) matches = pick((e) => e.k !== 'episode' && credit.normTitle(e.t) === wanted);
		if (!matches.length) matches = pick((e) => songNamed(e, wanted));
		if (!matches.length) matches = pick((e) => credit.normTitle(entryLabel(e)).includes(wanted));
		if (matches.length === 1) return found(matches[0]);
		if (!matches.length) return { ok: false, message: `Nothing on ${code(b.slot)}'s list matches ${bold(raw)}.` };
		const candidates = matches.slice(0, 5).map(entryLabel);
		return { ok: false, message: `Several titles match: ${candidates.map(bold).join(', ')}${matches.length > 5 ? ', ...' : ''}.`, candidates };
	}

	/**
	 * The binding a command means: a binding key or a slot name, among the user's own bindings, or
	 * every binding when `all` is true. Empty text picks the user's only binding.
	 * @returns {{ok: true, key: string, binding: object}|{ok: false, message: string, candidates?: object[]}}
	 */
	function resolveBinding(text, { userId = null, all = false } = {}) {
		const raw = typeof text === 'string' ? text.trim() : '';
		const user = discordIdOf(userId);
		const reachable = (b) => all === true || b.userId === user;
		// A key is scoped like a name: autocomplete offers keys, and Discord takes any text typed
		// instead, so someone else's key would otherwise reach their slot.
		if (raw.includes('::')) {
			const b = bindingByKey(raw);
			if (b && reachable(b)) return { ok: true, key: b.key, binding: summary(b) };
		}
		let pool = bindings().filter(reachable);
		if (raw) pool = pool.filter((b) => b.slot.toLowerCase() === raw.toLowerCase());
		if (pool.length === 1) return { ok: true, key: pool[0].key, binding: summary(pool[0]) };
		if (!pool.length) {
			return { ok: false, message: raw ? `No linked Plex Media slot is called ${code(raw)}.` : 'No Plex Media slot is linked to you.' };
		}
		return {
			ok: false,
			message: `Several slots match: ${pool.map((b) => `${code(b.slot)} on watch #${b.watchId}`).join(', ')}. Name one.`,
			candidates: pool.map(summary),
		};
	}

	/** Bindings of one Discord user, from memory (autocomplete). */
	function bindingsFor(userId) {
		const user = discordIdOf(userId);
		return user ? bindings().filter((b) => b.userId === user).map(summary) : [];
	}

	/** Autocomplete choices for bound slots: [{name, value: binding key}], at most 25; one user's with userId. */
	function slotNames(prefix = '', userId = null) {
		const wanted = String(prefix || '').trim().toLowerCase();
		const anyone = userId === null || userId === undefined;
		const user = anyone ? null : discordIdOf(userId);
		if (!anyone && !user) return [];
		const pool = bindings().filter((b) => (anyone || b.userId === user) && b.slot.toLowerCase().includes(wanted));
		const watches = new Set(pool.map((b) => b.watchId));
		return pool.slice(0, 25).map((b) => ({
			name: (watches.size > 1 || b.watchId !== 0 ? `${b.slot} (watch #${b.watchId})` : b.slot).slice(0, 100),
			value: b.key.slice(0, 100),
		}));
	}

	/**
	 * Autocomplete choices for one slot's titles: [{name, value}] (value: entry key or `#n`), at most
	 * 25. A playlist part is also found by its songs, and carries them as `songs` for the command to
	 * show after its title.
	 */
	function titles(key, prefix = '') {
		const b = bindingByKey(key);
		const index = b ? indexFor(b) : null;
		if (!index) return [];
		const wanted = credit.normTitle(prefix || '');
		const positions = positionsOf(index);
		const out = [];
		for (const entry of index.entries) {
			const label = entryLabel(entry);
			const part = entry.k === 'mix';
			if (wanted && !credit.normTitle(label).includes(wanted) && !(part && songTitles(entry).some((song) => song.includes(wanted)))) continue;
			const choice = { name: label.length > 100 ? `${label.slice(0, 99)}${ELLIPSIS}` : label, value: refOf(entry, positions) };
			if (part) choice.songs = songsOf(entry);
			out.push(choice);
			if (out.length >= 25) break;
		}
		return out;
	}

	/**
	 * /playlist play's `-e`: which songs still earn on one Discord user's Plex Media slots. Only a
	 * slot connected with its items counts. Synchronous, and never throws: on an error it answers
	 * as if Plex Media were off, and earns() answers false.
	 * @param {string} userId
	 * @returns {{ok: true, slots: string[], earns: (entry: object) => boolean}
	 *   |{ok: false, reason: 'off'|'none'|'unknown', slots: string[]}}
	 */
	function earningFilter(userId) {
		try {
			if (!cfg().apMediaEnabled || !running) return { ok: false, reason: 'off', slots: [] };
			const user = String(userId ?? '');
			const mine = bindings().filter((b) => b.userId === user && CREDITED.has(b.state) && !isDuplicate(b));
			if (!mine.length) return { ok: false, reason: 'none', slots: [] };
			const ready = [];
			for (const b of mine) {
				const rt = runtimes.get(b.key);
				const index = rt && rt.client && rt.client.isReady && rt.counts ? indexFor(b) : null;
				if (index) {
					ready.push({ b, rt, index, earned: earnedIds(b, rt), checked: union(rt.checked, b.pending), floor: floorIds(b, rt), released: releasedOf(b) });
				}
			}
			if (!ready.length) return { ok: false, reason: 'unknown', slots: mine.map((b) => b.slot) };
			const earns = (entry) => {
				try {
					const ident = voiceModule().identify(entry);
					return ready.some(({ b, rt, index, earned, checked, floor, released }) => credit.hitsFor(index, ident)
						.some((hit) => songEarns(b, rt, index, hit, earned, checked, floor, released)));
				} catch (err) {
					warnEarning(err);
					return false;
				}
			};
			return { ok: true, slots: ready.map(({ b }) => b.slot), earns };
		} catch (err) {
			warnEarning(err);
			return { ok: false, reason: 'off', slots: [] };
		}
	}

	function warnEarning(err) {
		if (earningWarned) return;
		earningWarned = true;
		log().warn('Plex Media: could not tell which songs still earn:', errText(err));
	}

	// A track of an open album or playlist part earns while playing it again can earn: its own
	// location, a checkpoint inside its own span (as credit.locationsFor counts a completion), or under
	// strict, a checkpoint at or after it while the track is not heard yet. 'done' counts only the
	// tracks' own locations, so a done entry can still hold such a checkpoint. A title another
	// player's collect checked is open only as credit.isUnlocked says, and under `played` its track
	// whose own location that collect checked earns again, since its replay counts, unless the room
	// released the slot.
	function songEarns(b, rt, index, hit, earned, checked, floor = earned, released = false) {
		if (hit.role !== 'track' || (hit.entry.k !== 'album' && hit.entry.k !== 'mix')) return false;
		if (!credit.isUnlocked(hit.entry, rt.counts, b.redeemed)) return false;
		const track = trackLocation(hit);
		if (track !== null && !earned.has(track)) return true;
		if (track !== null && !released && checked.has(track) && switchOn(b, 'played', index)) {
			const own = ownSet(b, rt);
			if (own && !own.has(track)) return true;
		}
		const checkpoints = credit.entryLocations(hit.entry).checkpoints;
		const waiting = checkpoints.filter((cp) => !earned.has(cp.id));
		const inside = (atMs) => (hit.index === 1 ? atMs >= 0 : atMs > hit.startMs) && atMs <= hit.endMs;
		if (waiting.some((cp) => inside(cp.atMs))) return true;
		if (!index.strict || !waiting.some((cp) => cp.atMs > hit.startMs)) return false;
		return !trackHeard(b, rt, hit, checkpoints, floor);
	}

	// floor: the slot's own checks (floorIds), since a checkpoint another player's collect checked
	// stands for nothing heard.
	function trackHeard(b, rt, hit, checkpoints, floor) {
		const ranges = ((rt && rt.heard) || b.heard || {})[contracts.entryKey(hit.entry)] || [];
		let floorMs = 0;
		for (const cp of checkpoints) if (floor.has(cp.id)) floorMs = Math.max(floorMs, cp.atMs);
		if (Math.max(floorMs, credit.heardThrough(ranges, credit.HEARD_GAP_MS, floorMs)) >= hit.endMs) return true;
		return credit.cleanRanges(ranges).some(([lo, hi]) => lo <= hit.startMs && hi >= hit.endMs);
	}

	// A track's own location (null for a track too short to have one).
	function trackLocation(hit) {
		const tuple = Array.isArray(hit.entry.tr) ? hit.entry.tr[hit.index - 1] : null;
		const id = Array.isArray(tuple) ? Number(tuple[hit.entry.k === 'mix' ? 6 : 5]) : NaN;
		return Number.isSafeInteger(id) && id > 0 ? id : null;
	}

	function health() {
		const c = cfg();
		if (!c.apMediaEnabled) return { status: 'disabled', detail: 'apMediaEnabled is off (/config \u2192 AP Media)' };
		if (!c.archipelagoEnabled) {
			return { status: 'missing', detail: 'needs the Archipelago monitor (archipelagoEnabled is off): Plex Media slots connect through its watches' };
		}
		const list = bindings();
		const problems = [];
		// The health monitor DMs a key it has not seen while the status stays red, so a key names
		// the problem alone, never a count or a time.
		const found = [];
		// Slot names are the players' and refusal reasons the room's, and !diag shows this detail to
		// anyone inside one code block: a backtick in either would end the block early.
		if (!running && startError) {
			problems.push(`failed to start: ${plain(startError, 200)}`);
			found.push({ key: 'start', text: 'Plex Media failed to start' });
		}
		const refused = list.filter((b) => b.state === 'refused');
		const orphaned = list.filter((b) => b.state === 'orphaned');
		const reasonOf = (b) => (b.stateDetail && b.stateDetail.reason) || 'refused';
		if (refused.length) {
			const why = firstFew(refused, (b) => `${plain(b.slot)}: ${plain(reasonOf(b))}`);
			problems.push(`${plural(refused.length, 'slot')} refused (${why})`);
			for (const b of refused) {
				found.push({ key: `refused:${b.key}:${reasonOf(b)}`, text: `${code(plain(b.slot))} refused by its room (${code(plain(reasonOf(b)))})` });
			}
		}
		if (orphaned.length) {
			problems.push(`${plural(orphaned.length, 'slot')} lost ${orphaned.length === 1 ? 'its' : 'their'} watch (${firstFew(orphaned, (b) => plain(b.slot))})`);
			for (const b of orphaned) found.push({ key: `orphaned:${b.key}`, text: `${code(plain(b.slot))} lost watch #${b.watchId}` });
		}
		const wh = watcher ? watcher.health() : null;
		// A pass with no linked account asks Plex nothing, so the failures are an earlier pass's.
		if (wh && wh.accounts !== 0 && wh.historyFailures >= 3) {
			problems.push(`the Plex history read failed ${wh.historyFailures} times in a row (${plain(wh.lastHistoryError || 'no detail', 200)})`);
			found.push({ key: 'history', text: 'the Plex history read keeps failing' });
		}
		const stale = list.filter((b) => b.state === 'stale').length;
		const installed = apworldDetail();
		const tail = installed ? `; ${installed}` : '';
		if (problems.length) return { status: 'error', detail: `${problems.join('; ')}${stale ? `; ${stale} stale` : ''}${tail}`, problems: found };
		if (!running) return { status: 'ok', detail: `${plural(list.length, 'slot')}, waiting to start${tail}` };
		const connected = list.filter((b) => {
			const rt = runtimes.get(b.key);
			return !!(rt && rt.client && rt.client.isReady);
		}).length;
		return { status: 'ok', detail: `${plural(list.length, 'slot')}, ${connected} connected${stale ? `, ${stale} stale` : ''}, ${historyText(wh)}${tail}` };
	}

	/**
	 * A note on the Archipelago install's plex_media.apworld when it is not the bot's own build, or null.
	 * A note, never a status: a mismatch is the owner's to fix with /apmedia apworld, and a red health
	 * would DM them on every new problem key. Plain text, since !diag shows the detail in a code block:
	 * the version and the error code come from the installed file and from fs.
	 */
	function apworldDetail() {
		try {
			const dir = String(cfg().archipelagoInstallDir || '').trim();
			if (!apworld().installedApworldPath(dir)) return null;
			const found = apworld().checkInstalled(dir);
			const file = `${contracts.APWORLD_NAME}.apworld`;
			const fix = ': /apmedia apworld';
			switch (found.state) {
				case 'same':
					return null;
				case 'differs': {
					const n = found.differ.length;
					return `the installed ${file} is world ${plain(found.version)} with ${plural(n, 'file')} that ${n === 1 ? 'differs' : 'differ'} from the bot's${fix}`;
				}
				case 'version':
					return found.version
						? `the installed ${file} is world ${plain(found.version)}, the bot's is ${contracts.WORLD_VERSION}${fix}`
						: `the installed ${file} has no world version, the bot's is ${contracts.WORLD_VERSION}${fix}`;
				case 'missing':
					return `no ${file} is installed in Archipelago${fix}`;
				default:
					return `the installed ${file} cannot be read${found.code ? ` (${plain(found.code)})` : ''}${fix}`;
			}
		} catch (err) {
			log().debug('Plex Media could not check the installed apworld:', errText(err));
			return null;
		}
	}

	function historyText(wh) {
		const accounts = wh && typeof wh.accounts === 'number' ? wh.accounts : targets().length;
		if (accounts === 0) return 'no linked accounts';
		if (!wh || !wh.lastHistoryOkAt) return 'Plex history not read yet';
		const minutes = Math.max(0, Math.round((now() - wh.lastHistoryOkAt) / 60000));
		return `Plex history read ${minutes < 120 ? `${minutes}m` : `${Math.round(minutes / 60)}h`} ago`;
	}

	// --- changing ---------------------------------------------------------------------------

	/**
	 * What a new link's first Connected will pick up from an unlink, by the seed the watch's room is
	 * on: a record of that seed, or with the seed not known the newest record, which counts only if
	 * the room is still on its seed.
	 */
	function keptNotes(watchId, slot, userId) {
		let records = [];
		try {
			const name = slot.trim().toLowerCase();
			records = store().archive.list().filter((r) => r.userId === userId && r.slot.trim().toLowerCase() === name);
		} catch (err) {
			log().warn(`Plex Media: could not read the progress kept for ${slot}:`, errText(err));
		}
		if (!records.length) return [];
		let rows = [];
		try {
			const mon = monitor();
			rows = typeof mon.listWatches === 'function' ? mon.listWatches() : [];
		} catch (_) {}
		const row = (Array.isArray(rows) ? rows : []).find((e) => e && e.watch && e.watch.id === watchId);
		const seed = row && row.seedName ? String(row.seedName) : null;
		if (seed) {
			const rec = records.find((r) => r.seedName === seed);
			return rec ? [`Progress kept from its unlink ${stamp(rec.archivedAt, 'R')} comes back when it connects.`] : [];
		}
		const newest = records.reduce((a, r) => (r.archivedAt > a.archivedAt ? r : a));
		return [`Progress kept from its unlink ${stamp(newest.archivedAt, 'R')} comes back when it connects, if the room is still on that seed.`];
	}

	// The fix stored with the state, which the notice and /apmedia status give as well: a retry alone
	// leaves a duplicate, another game or unreadable slot_data refused, and a changed password refuses
	// it again until the new one is set.
	function stateHint(b) {
		if (b.state === 'active') return '';
		const detail = b.stateDetail || {};
		const reason = b.state === 'refused' && detail.reason ? ` (${code(detail.reason)})` : '';
		const fix = typeof detail.fix === 'string' && detail.fix ? ` ${detail.fix}` : '';
		return ` It is ${b.state}${reason}.${fix}`;
	}

	/**
	 * Bind a slot of a watched room to a Discord user.
	 * @returns {Promise<{ok: boolean, message: string, binding?: object, warnings?: string[], notes?: string[]}>}
	 *   notes: what keptNotes says the first Connected picks up, each without its icon
	 */
	function link({ watchId = 0, slot, userId, by = null } = {}) {
		return api('link', () => {
			const id = Number(watchId);
			if (!Number.isSafeInteger(id) || id < 0) return { ok: false, message: 'A watch id is a whole number (0 is the room /config names).' };
			const name = typeof slot === 'string' ? slot.trim() : '';
			if (!name) return { ok: false, message: 'Name the slot to link.' };
			const user = discordIdOf(userId);
			if (!user) return { ok: false, message: 'That is not a Discord user.' };
			if (!cfg().archipelagoEnabled) {
				return { ok: false, message: 'The Archipelago monitor is off (`archipelagoEnabled`), and Plex Media slots connect through its watches.' };
			}
			const mon = monitor();
			const watch = mon.getWatch(id);
			if (!watch) return { ok: false, message: `There is no watch #${id}. \`/ap list\` shows the watched rooms.` };
			const d = mon.describeSlot(id, name);
			if (d && d.known && d.canonical === null) return { ok: false, message: `The room has no slot called ${code(name)}.` };
			if (d && d.known && d.game !== null && d.game !== contracts.GAME) {
				return { ok: false, message: `${code(d.canonical)} plays ${d.game} in that room, not ${contracts.GAME}.` };
			}
			const canonical = d && d.known && d.canonical ? d.canonical : name;
			const existing = store().bindings.find(id, canonical);
			if (existing) {
				if (existing.userId !== user) {
					return { ok: false, message: `${code(existing.slot)} on watch #${id} is linked to someone else already; they or the owner can \`/apmedia unlink\` it first.` };
				}
				return { ok: true, message: `${code(existing.slot)} is linked already.${stateHint(existing)}`, binding: summary(existing), warnings: [], notes: [] };
			}
			const notes = keptNotes(id, canonical, user);
			const b = store().bindings.put({ watchId: id, slot: canonical, userId: user, boundBy: discordIdOf(by) });
			const warnings = [];
			if (!d || !d.known) {
				warnings.push(`The room has not been read yet, so ${code(canonical)} is taken as typed: the server only takes the exact spelling.`);
			} else if (d.game === null) {
				warnings.push('The slot\'s game is not known yet; a slot of another game is refused when it connects.');
			}
			if (!consentedAccount(user)) {
				const account = accountOf(user);
				warnings.push(account
					? 'Their Plex account link waits for their consent, so only Discord listening counts until they accept.'
					: 'No Plex account is linked for them, so only Discord listening counts until the owner links one (`/apmedia account`).');
			}
			if (running && cfg().archipelagoEnabled) buildClient(b, watch);
			log().info(`Plex Media: linked ${canonical} on watch #${id}.`);
			return { ok: true, message: `Linked ${code(canonical)} on watch #${id}.`, binding: summary(b), warnings, notes };
		});
	}

	/**
	 * What an unlink would drop, by kind, or null when it would drop nothing worth asking about: a slot
	 * with no seed yet, or one holding only switches or an announce flag. Heard comes from the runtime
	 * copy when there is one, since it may hold a stretch not flushed yet.
	 */
	function heldProgress(b, rt) {
		if (!b.seedName) return null;
		const t = now();
		const held = {
			pending: b.pending.length,
			banked: b.banked.length,
			held: b.held.length,
			heardTitles: Object.keys((rt && rt.heard) || b.heard || {}).length,
			wildUsed: b.wildUsed,
			ffUsed: b.ffUsed,
			rcUsed: b.rcUsed,
			snackSpent: b.snackSpent,
			trades: b.trades,
			armed: b.armed.length,
			holds: (b.holdUntil > t || b.holdMs > 0 ? 1 : 0) + Object.values(b.expired).filter((until) => until > t).length,
		};
		return Object.values(held).some((n) => n > 0) ? held : null;
	}

	function keepDays() {
		return Math.round(store().archive.ttlMs / (24 * 60 * MINUTE_MS));
	}

	/**
	 * The last second of Plex history the binding had been credited through, for its restore to read
	 * on from: the account's history mark, or for a binding that stopped counting (stale or orphaned)
	 * the second before it stopped, when that is earlier. Null with no consented account or no mark.
	 */
	function creditedThrough(b) {
		const mark = markOf(b.userId);
		if (!mark) return null;
		let s = Number(mark.newestViewedAt) || 0;
		const stopped = b.stateDetail ? Number(b.stateDetail.at) : NaN;
		if (!CREDITED.has(b.state) && Number.isFinite(stopped)) s = Math.min(s, Math.floor(stopped / 1000) - 1);
		return Math.max(0, s);
	}

	/**
	 * The history rows the poll had read by an unlink with keep, for the restore's read to skip (7.6):
	 * the account's history mark's seen keys, its 7-day window. Null for a slot outside CREDITED,
	 * whose rows read since it stopped counting were never credited to it, and for a window over the
	 * archive's cap: the restore then reads from the mark on, as before.
	 */
	function keptSeen(b) {
		if (!CREDITED.has(b.state)) return null;
		const mark = markOf(b.userId);
		const seen = mark && Array.isArray(mark.seen) ? mark.seen : null;
		return seen && seen.length <= store().archive.seenMax ? seen.slice() : null;
	}

	/**
	 * Who picks kept progress up: a record is the slot's player's, so an asker who is someone else
	 * (the owner unlinking a friend's slot) is told whose next link it is.
	 */
	function keptFor(b, by) {
		const asker = discordIdOf(by);
		return asker && asker !== b.userId ? `<@${b.userId}>'s next link of this slot on the same seed` : 'a new link of this slot on the same seed';
	}

	function keepQuestion(b, held, by) {
		const parts = [];
		const add = (n, text) => {
			if (n > 0) parts.push(text(n));
		};
		add(held.pending, (n) => `${plural(n, 'check')} not sent yet`);
		add(held.banked, (n) => `${plural(n, 'check')} banked`);
		add(held.held, (n) => `${plural(n, 'check')} held by a trap`);
		add(held.heardTitles, (n) => `what was heard of ${plural(n, 'title')}`);
		add(held.wildUsed, (n) => `${plural(n, 'Wild Ticket')} used`);
		add(held.ffUsed, (n) => `${plural(n, 'Fast Forward')} used`);
		add(held.rcUsed, (n) => `${plural(n, 'Remote Control')} used`);
		add(held.snackSpent, (n) => `${plural(n, 'snack')} spent`);
		add(held.trades, (n) => plural(n, 'trade'));
		add(held.armed, (n) => `${plural(n, 'trap')} waiting to hit`);
		add(held.holds, (n) => `${plural(n, 'trap hold')} not over yet`);
		// Only a refusal whose own fix is a retry, on the slot's own seed: a duplicate, another game or a
		// slot the room does not have is told to unlink. A retry of a stale slot takes it onto the room's
		// new seed without its old progress, and an orphaned one has no room to reconnect to.
		const detail = b.stateDetail || {};
		const fixable = b.state === 'refused' && detail.adopting !== true && typeof detail.fix === 'string' && detail.fix.includes('`/apmedia retry`');
		const retry = fixable ? ' `/apmedia retry` reconnects it with nothing lost.' : '';
		return `${code(b.slot)} holds progress an unlink would drop: ${andList(parts)}.${retry} An unlink can keep that progress ${keepDays()} days, for ${keptFor(b, by)}, or drop it.`;
	}

	/**
	 * What an unlink of the slot would drop, read and written nowhere, for the question before it.
	 * @param {string} key
	 * @param {{by?: string|null}} [opts] by: the Discord id of whoever asks; someone other than the
	 *   slot's player is told whose next link picks kept progress up
	 * @returns {Promise<{ok: false, message: string}|{ok: true, slot: string, userId: string, boundAt: number,
	 *   held: object|null, message: string}>} held: the counts heldProgress gives, null when there is
	 *   nothing to ask about
	 */
	function unlinkPreview(key, { by = null } = {}) {
		return api('unlink preview', () => {
			const b = bindingByKey(key);
			if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
			const held = heldProgress(b, runtimes.get(b.key) || null);
			return {
				ok: true,
				slot: b.slot,
				userId: b.userId,
				boundAt: b.boundAt,
				held,
				message: held ? keepQuestion(b, held, by) : `${code(b.slot)} holds nothing an unlink would drop.`,
			};
		});
	}

	/**
	 * Unlink a slot. With keep, and progress to keep, the binding goes to the archive first, for a new
	 * link of the same seed's slot by the same person; a record that cannot be written unlinks nothing.
	 * @param {string|null} by the Discord id of whoever asked; the record is always the slot's player's,
	 *   and an asker who is someone else is told whose next link picks it up
	 * @returns {Promise<{ok: boolean, message: string, binding?: object}>}
	 */
	function unlink(key, by = null, { keep = false } = {}) {
		return api('unlink', () => {
			const b = bindingByKey(key);
			if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
			const rt = runtimes.get(b.key);
			if (rt) writeHeard(rt);
			const cur = store().bindings.get(b.key) || b;
			let keptUntil = null;
			if (keep === true && heldProgress(cur, rt)) {
				const at = now();
				let saved = false;
				let failure = null;
				try {
					saved = store().archive.put({
						seedName: cur.seedName, slot: cur.slot, userId: cur.userId, watchId: cur.watchId, archivedAt: at, creditedToS: creditedThrough(cur), binding: cur,
						seenKeys: keptSeen(cur),
					});
				} catch (err) {
					failure = err;
				}
				if (!saved) {
					if (failure) log().warn(`Plex Media: the progress of ${cur.slot} could not be kept, so it stays linked:`, errText(failure));
					else log().warn(`Plex Media: the progress of ${cur.slot} could not be kept, so it stays linked.`);
					return { ok: false, message: `The progress of ${code(cur.slot)} could not be saved, so nothing was unlinked: the bot log has the reason.` };
				}
				keptUntil = at + store().archive.ttlMs;
			} else if (cur.seedName) {
				// A record of this seed's slot can outlive its restore when that removal never reached the
				// disk, and the next link would bring back what this unlink drops.
				try {
					store().archive.remove(cur.seedName, cur.slot, cur.userId);
				} catch (err) {
					log().warn(`Plex Media: could not drop the progress kept for ${cur.slot}:`, errText(err));
				}
			}
			if (rt) {
				dropClient(rt);
				forgetHeard(rt);
				forgetTraps(rt);
				forgetLists(rt);
				runtimes.delete(b.key);
			}
			flying.delete(b.key);
			for (const [k, w] of [...walkouts]) if (w.bindingKey === b.key) dropWalkout(k, null);
			speedBackNow(cur);
			store().bindings.remove(b.key);
			forgetPerson(cur);
			const lists = cur.plexLists;
			removeLists({ key: cur.key, slot: cur.slot, boundAt: cur.boundAt, plexLists: lists }, rt || null);
			const unsent = cur.pending.length + cur.banked.length + cur.held.length;
			log().info(`Plex Media: unlinked ${cur.slot} on watch #${cur.watchId}${by ? ` (by ${discordIdOf(by) || 'someone'})` : ''}${keptUntil ? ', its progress kept for its next link' : ''}.`);
			let message = `Unlinked ${code(cur.slot)}.${unsent ? ` Its ${plural(unsent, 'unsent check')} went with it.` : ''}`;
			if (keptUntil) message = `Unlinked ${code(cur.slot)}. Its progress is kept until ${stamp(keptUntil, 'D')}: ${keptFor(cur, by)} picks it up.`;
			// The slot's own player may unlink it, and the channel line tells the owner who started the leave.
			if (cur.leave) {
				message += ' Its polite exit stops with it.';
				endLeave(cur, cur.leave);
			}
			if (lists && [lists.watch, lists.listen].some((l) => !!l && !!l.id)) {
				message += ownerTokenSet()
					? ' Its Plex playlists go with it.'
					: ' Its Plex playlists stay in Plex, since deleting them needs `homeOwnerToken` in config/plex.js.';
			}
			return { ok: true, message, binding: summary(cur) };
		});
	}

	/**
	 * Reconnect a binding. A stale one takes on whatever seed the room is on at its next Connected,
	 * and starts over only when that seed is not its own.
	 * @returns {Promise<{ok: boolean, message: string, binding?: object}>}
	 */
	function retry(key) {
		return api('retry', () => {
			const b = bindingByKey(key);
			if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
			if (!cfg().archipelagoEnabled) {
				return { ok: false, message: 'The Archipelago monitor is off (`archipelagoEnabled`), and Plex Media slots connect through its watches.' };
			}
			const watch = monitor().getWatch(b.watchId);
			if (!watch && b.watchId === 0) {
				return { ok: false, message: 'Watch #0 is the room `/config` sets up, and its Archipelago settings are not complete now: complete them in `/config`, then `/apmedia retry`.' };
			}
			if (!watch) return { ok: false, message: `Watch #${b.watchId} is gone: watch the room again, then \`/apmedia unlink\` and \`/apmedia link\` the slot on its new watch.` };
			const fields = { state: 'active', stateDetail: null };
			let note = '';
			const rt = runtimeOf(b.key);
			rt.rejoin = { from: b.state };
			if (b.state === 'stale') {
				rt.adopt = true;
				note = ' If the room is still on another seed with this slot, it takes that seed on: the old seed\'s progress does not carry over.';
			}
			const next = canonicalize(store().bindings.patch(b.key, fields));
			if (running) buildClient(next, watch);
			const where = channelFor(next);
			return {
				ok: true,
				message: `Reconnecting ${code(next.slot)}${running ? '' : ' once Plex Media is running'}.${note}${where ? ` <#${where}> gets a line once it is back in the room.` : ''}`,
				binding: summary(next),
			};
		});
	}

	/** The Plex server's accounts for /apmedia account, through the game's own PMS reader. */
	function plexAccounts() {
		return pms().accounts();
	}

	/**
	 * Credit a title by hand. With atMs (ms, or text such as `1h30m` for parseDuration): the
	 * checkpoints up to that point (a span 0..atMs of the title); without: the title finished. by is
	 * the Discord id of whoever asked: when it is not the slot's own player, the reply leaves out the
	 * commands its strict tail suggests, which would act on the asker's own slot.
	 * @returns {Promise<{ok: boolean, message: string, title?: string, sent?: number, held?: number, banked?: number, staged?: number, dropped?: number, provisional?: boolean}>}
	 */
	function creditManual(key, entryRef, { atMs = null, by = null } = {}) {
		return api('manual credit', () => {
			const b = bindingByKey(key);
			if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
			if (!CREDITED.has(b.state)) return { ok: false, message: `${code(b.slot)} is ${b.state}, so nothing counts for it: \`/apmedia retry\` first.` };
			const found = findEntry(key, entryRef);
			if (!found.ok) return found;
			const index = indexFor(b);
			const entry = found.entry;
			let event;
			if (atMs !== null && atMs !== undefined && atMs !== '') {
				const ms = typeof atMs === 'string' ? credit.parseDuration(atMs) : Number(atMs);
				if (!Number.isFinite(ms) || ms <= 0) return { ok: false, message: 'Give a time into the title, such as `45m` or `1h30m`.' };
				event = { type: 'span', source: 'manual', fromMs: 0, toMs: ms, at: now() };
			} else {
				event = { type: 'complete', source: 'manual', at: now() };
			}
			// By hand the time is taken as said; under strict it is also heard, for what plays after it.
			const rt = runtimeOf(b.key);
			const ids = index.strict
				? strictIds(b, rt, index, credit.wholeHit(entry), event, { tell: false })
				: credit.locationsFor(credit.wholeHit(entry), event, false);
			const out = creditIds(b, index, ids, event.at, 'manual');
			if (rt.heardDirty) armHeardFlush(rt);
			const title = bold(found.title);
			const more = out.staged ? ` ${out.staged} more ${out.staged === 1 ? 'waits' : 'wait'} for Book Progress.` : '';
			let message;
			if (out.sent) message = `${ICON.done} ${title}: ${plural(out.sent, 'check')} sent.${more}`;
			else if (out.held) message = `${ICON.buffering} ${title}: ${plural(out.held, 'check')} held by a trap until ${stamp(out.until)}.${more}`;
			else if (out.banked && out.provisional) message = `${ICON.locked} ${title}: ${plural(out.banked, 'check')} held until the room reports ${code(b.slot)}'s items.`;
			else if (out.staged) {
				const bp = knownProgress(index);
				const k = credit.openStage(index, rt.counts);
				const next = bp && k < bp.stages ? `; stage ${k + 1} of ${bp.stages} opens with the ${ordinal(k)}${soFar(progressHave(index, rt.counts))}` : '';
				message = `${ICON.book} ${title}: ${plural(out.staged, 'check')} waiting for Book Progress${next}.`;
			} else if (out.banked) message = `${ICON.locked} ${title} is locked: ${plural(out.banked, 'check')} waiting for its unlock.`;
			else if (out.dropped) message = `${title} is locked, and this slot ignores locked titles, so nothing counted.`;
			else if (!ids.length) message = `${title} has no check ${event.type === 'span' ? 'up to that point' : 'left'} to earn.`;
			else if (out.replayed) message = `${title} counts as this slot's own now: another player's collect had checked it.`;
			else message = `Nothing new: ${title}'s checks up to there were counted already.`;
			const own = by === null || by === undefined || discordIdOf(by) === b.userId;
			if (index.strict) message += manualTail(b, rt, entry, event, out, own);
			return { ok: true, message, title: found.title, sent: out.sent, held: out.held, banked: out.banked, staged: out.staged, dropped: out.dropped, provisional: out.provisional };
		});
	}

	/**
	 * Under strict, what a check by hand still leaves waiting; a gap it names is marked told so the
	 * channel does not repeat it. Not own: a reply to someone other than the slot's player, without commands.
	 */
	function manualTail(b, rt, entry, event, out, own) {
		const s = standing(b, entry, { commands: own });
		if (!s || !s.heard) return '';
		if (s.heard.heldBack.length) {
			const told = toldOf(b, rt);
			told.titles[s.entryKey] = { ...told.titles[s.entryKey], gap: [s.heard.gap.fromMs, now(), s.heard.gap.toMs] };
			store().bindings.patch(b.key, { told });
			rt.toldDirty = false;
			return ` ${s.text.gapAlone} ${s.text.fix}`;
		}
		const left = s.checkpoints.total - s.checkpoints.earned;
		if (event.type !== 'complete' || out.dropped || out.provisional || left <= 0) return '';
		const wait = `${left} of its checkpoints still ${left === 1 ? 'waits' : 'wait'}`;
		if (!own) return ` ${wait}.`;
		const p = cfg().commandPrefix || '!';
		return ` ${wait}: ${commandCode(`${p}apmedia check ${s.ref} at ${clock(s.runtimeMs)}`)} counts all of it as heard.`;
	}

	/**
	 * Spend a Fast Forward on a title. It earns the title's next checkpoint (the first in time order
	 * not earned yet), however far along it is. Under timesanity_strict the 10 minutes from where
	 * everything before is heard (heardThrough, from the furthest checkpoint this slot earned itself,
	 * floorIds) count as heard
	 * instead, and the checkpoints that completes are earned; it is spent even when that completes none. It never earns
	 * a main location, so finishing a title still takes watching it. A locked title banks under
	 * locked_watches bank and is refused under ignore. A refusal spends nothing: a title with no
	 * checkpoint left, or a seed made before world 0.3.0, which has no Fast Forwards.
	 * @returns {Promise<{ok: boolean, message: string, title?: string, sent?: number, held?: number, banked?: number, staged?: number, left?: number}>}
	 */
	function fastForward(key, entryRef) {
		return api('fast forward', () => {
			const b = bindingByKey(key);
			if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
			if (!CREDITED.has(b.state)) return { ok: false, message: `${code(b.slot)} is ${b.state}: \`/apmedia retry\` first.` };
			const rt = runtimes.get(b.key);
			const index = indexFor(b);
			if (index && index.items.fastForward === null) {
				return { ok: false, message: `${code(b.slot)}'s seed has no Fast Forwards: it was made with a Plex Media world before 0.3.0.` };
			}
			if (!rt || !rt.counts || !index) {
				return { ok: false, message: `${code(b.slot)} has not reported its items yet, so its Fast Forwards are not known: try again once it is connected.` };
			}
			const found = findEntry(key, entryRef);
			if (!found.ok) return found;
			const entry = found.entry;
			const title = bold(found.title);
			const ff = usefulOf(b, rt.counts).fastForward;
			if (ff.available <= 0) {
				return { ok: false, message: `${code(b.slot)} has no Fast Forward to spend (${ff.received} received, ${ff.bought} bought, ${ff.used} used).` };
			}
			if (index.lockedPolicy === 'ignore' && !credit.isUnlocked(entry, rt.counts, b.redeemed)) {
				return { ok: false, message: `${title} is locked, and this slot ignores locked titles, so a Fast Forward on it would count for nothing.` };
			}
			const checkpoints = credit.entryLocations(entry).checkpoints;
			const earned = earnedIds(b, rt);
			if (!checkpoints.some((cp) => !earned.has(cp.id))) return { ok: false, message: `${title} has no checkpoint left to skip to.` };
			const at = now();
			let ids;
			let span = '';
			if (index.strict) {
				const heard = heardOf(b, rt)[contracts.entryKey(entry)] || [];
				const reach = credit.heardThrough(heard, credit.HEARD_GAP_MS, earnedFloor(b, rt, entry));
				ids = strictIds(b, rt, index, credit.wholeHit(entry), { type: 'span', source: 'fastforward', fromMs: reach, toMs: reach + FAST_FORWARD_MS, at }, { tell: false });
				span = reach > 0
					? ` From ${formatDuration(reach)} to ${formatDuration(reach + FAST_FORWARD_MS)} counts as heard.`
					: ` The first ${formatDuration(FAST_FORWARD_MS)} count as heard.`;
			} else {
				ids = [checkpoints.find((cp) => !earned.has(cp.id)).id];
			}
			const out = creditIds(b, index, ids, at, 'fastforward');
			const fields = { ffUsed: b.ffUsed + 1 };
			if (rt.heardDirty) {
				fields.heard = rt.heard || {};
				rt.heardDirty = false;
			}
			// A locked reach waits in told for the flush this write disarms.
			if (rt.toldDirty && rt.told) {
				fields.told = rt.told;
				rt.toldDirty = false;
			}
			if (fields.heard || fields.told) disarmHeardFlush(rt);
			let gapTail = '';
			const s = index.strict ? standing({ ...b, ffUsed: fields.ffUsed }, entry) : null;
			if (s && s.heard && s.heard.heldBack.length) {
				const told = toldOf(b, rt);
				told.titles[s.entryKey] = { ...told.titles[s.entryKey], gap: [s.heard.gap.fromMs, now(), s.heard.gap.toMs] };
				fields.told = told;
				rt.toldDirty = false;
				gapTail = ` ${s.text.gapAlone} ${s.text.fix}`;
			}
			store().bindings.patch(b.key, fields);
			record('apmedia-fastforward', { slot: b.slot, title: found.title, sent: out.sent, held: out.held, banked: out.banked });
			const left = ff.available - 1;
			// The checks it banked for their stage, named by the lowest stage among them (8.16).
			let waits = null;
			if (out.staged) {
				const bp = knownProgress(index);
				const closed = ids.filter((id) => !earned.has(Number(id)) && !credit.idOpen(index, entry, id, rt.counts, b.redeemed));
				const j = Math.min(...closed.map((id) => credit.stageOf(index, entry, id)));
				const until = bp && Number.isFinite(j)
					? ` banked until stage ${j} opens with the ${ordinal(j - 1)} Book Progress${soFar(progressHave(index, rt.counts))}`
					: ' waiting for Book Progress';
				waits = { count: out.staged, until };
			}
			const tail = waits ? `, ${waits.count}${waits.until}` : '';
			let what;
			if (out.sent) what = `${plural(out.sent, 'check')} sent${tail}.`;
			else if (out.held) what = `${plural(out.held, 'check')} held by a trap until ${stamp(out.until)}${tail}.`;
			else if (waits) what = `${plural(waits.count, 'check')}${waits.until}.`;
			else if (out.banked) what = `${plural(out.banked, 'check')} banked until it unlocks.`;
			else what = 'That reaches no checkpoint yet.';
			return {
				ok: true,
				message: `${ICON.forward} ${code(b.slot)} spent a Fast Forward on ${title}:${span} ${what} ${plural(left, 'Fast Forward')} left.${gapTail}`,
				title: found.title,
				sent: out.sent,
				held: out.held,
				banked: out.banked,
				staged: out.staged,
				left,
			};
		});
	}

	/**
	 * The slot's Snack Bar: the snacks held, the price of a trade and the trades left; or one trade,
	 * for a Fast Forward or a Remote Control. A Remote Control bought while a trap is on is used on it
	 * at once, as one received would be. A seed without snack_bar in its slot_data has no Snack Bar.
	 * @param {{buy?: 'fastForward'|'remoteControl'|null}} [opts]
	 * @returns {Promise<{ok: boolean, message: string, snacks?: number, price?: number, tradesLeft?: number}>}
	 */
	function snackBar(key, { buy = null } = {}) {
		return api('snack bar', () => {
			const b = bindingByKey(key);
			if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
			const index = indexFor(b);
			if (!index) return { ok: false, message: `${code(b.slot)} has not connected yet, so its seed is not known.` };
			if (!index.snackBar) return { ok: false, message: `${code(b.slot)}'s seed has no Snack Bar: it was made with a Plex Media world before 0.3.0.` };
			if (buy !== null && buy !== undefined && !Object.prototype.hasOwnProperty.call(BUY, buy)) return { ok: false, message: 'Buy a Fast Forward or a Remote Control.' };
			if (buy && !CREDITED.has(b.state)) return { ok: false, message: `${code(b.slot)} is ${b.state}: \`/apmedia retry\` first.` };
			const rt = runtimes.get(b.key);
			if (!rt || !rt.counts) {
				return { ok: false, message: `${code(b.slot)} has not reported its items yet, so its snacks are not known: try again once it is connected.` };
			}
			const { price, trades } = index.snackBar;
			const snacks = Math.max(0, rt.counts.snacks - b.snackSpent);
			const tradesLeft = Math.max(0, trades - b.trades);
			const terms = `${plural(price, 'snack')} a trade, ${plural(tradesLeft, 'trade')} left`;
			if (!buy) {
				return {
					ok: true,
					message: `${ICON.snack} ${code(b.slot)} has ${plural(snacks, 'snack')}. The Snack Bar: ${terms}; one trade buys a Fast Forward or a Remote Control.`,
					snacks,
					price,
					tradesLeft,
				};
			}
			if (!tradesLeft) return { ok: false, message: `${code(b.slot)}'s Snack Bar has no trades left (${plural(trades, 'trade')} in all).` };
			if (snacks < price) return { ok: false, message: `A trade costs ${plural(price, 'snack')}, and ${code(b.slot)} has ${plural(snacks, 'snack')}.` };
			let next = store().bindings.patch(b.key, {
				snackSpent: b.snackSpent + price,
				trades: b.trades + 1,
				bought: { ...b.bought, [buy]: b.bought[buy] + 1 },
			});
			record('apmedia-snackbar', { slot: b.slot, buy, price });
			let used = '';
			if (buy === 'remoteControl' && trapsOn()) {
				const w = trapState(next);
				const use = remoteOn(next, rt, w, now());
				if (use) {
					w.rcUsed += 1;
					next = writeTrapState(next, w);
					const done = finishRemotes(next, rt, index, [use]);
					next = done.next;
					const line = done.lines.get(use);
					if (line) announce(next, line);
					armHolds(next);
					used = use.effect ? ' It went straight to the trap playing now.' : ' It went straight to the trap on this slot.';
				}
			}
			const nowSnacks = snacks - price;
			const afterTerms = `${plural(nowSnacks, 'snack')} and ${plural(tradesLeft - 1, 'trade')} left`;
			const how = buy === 'fastForward' ? ' `/apmedia ff <title>` spends it.' : '';
			return {
				ok: true,
				message: `${ICON.snack} ${code(b.slot)} bought a ${BUY[buy]} for ${plural(price, 'snack')}: ${afterTerms}.${used}${how}`,
				snacks: nowSnacks,
				price,
				tradesLeft: tradesLeft - 1,
			};
		});
	}

	/**
	 * Spend a Wild Ticket on a locked title (a show: every locked episode of that step).
	 * @returns {Promise<{ok: boolean, message: string, opened?: string[], released?: number, ticketsLeft?: number}>}
	 */
	/** A switch's value for the slot: its own setting, else the seed's value, else off. */
	function switchOn(b, name, index = indexFor(b)) {
		const sw = switchRegistry.switchNamed(name);
		return !!sw && switchRegistry.effective(sw, b && b.switches, index, switchBinding(b)).on;
	}

	/**
	 * The binding as the switch registry reads a seed's value: `owner` is true for the bot owner's
	 * own, the only binding a seed's Plex control reaches (2.10).
	 */
	function switchBinding(b) {
		if (!b) return null;
		const owner = discordIdOf(cfg().ownerId);
		return { ...b, owner: !!owner && discordIdOf(b.userId) === owner };
	}

	/**
	 * Whether the goal counts only the titles the slot earned itself (D26): `played` on with own known,
	 * while no polite exit runs and the room has not released the slot. The goal reads `played` only
	 * through this; every other reader of it calls switchOn.
	 */
	function goalPlayed(b, index = indexFor(b), released = releasedOf(b)) {
		return switchOn(b, 'played', index) && ownKnown(b) && !b.leave && !released;
	}

	function switchRows(b, index) {
		const ctx = switchBinding(b);
		return switchRegistry.SWITCHES.map((sw) => {
			const { on, from } = switchRegistry.effective(sw, b.switches, index, ctx);
			return { name: sw.name, label: sw.label, short: sw.short, help: viewHelp(sw, b, index, ctx, from), on, from };
		});
	}

	/**
	 * The help the one-switch view prints as it is (commands/apmedia.js/switch.js). A switch a seed can
	 * set (the link switches) adds its warnings there, and a Plex switch the seed asks for on a
	 * friend's slot, which only the friend can turn on, says so; the other switches keep their help.
	 */
	function viewHelp(sw, b, index, ctx, from) {
		if (typeof sw.seed !== 'function') return sw.help;
		const extra = [];
		const warn = typeof sw.warn === 'function' ? sw.warn(index, cfg(), b.slot) : null;
		if (warn) extra.push(warn);
		if (from === 'default' && index && sw.seed(index, { ...ctx, owner: true }) === true) extra.push('The seed asks for it; turn it on with /apmedia switch.');
		return extra.length ? `${sw.help} ${extra.join(' ')}` : sw.help;
	}

	function switches(key) {
		const b = bindingByKey(key);
		if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
		return { ok: true, slot: b.slot, rows: switchRows(b, indexFor(b)) };
	}

	/** The canonical name of a typed switch name or alias, or null. */
	function switchName(text) {
		const sw = switchRegistry.switchNamed(text);
		return sw ? sw.name : null;
	}

	/** The one place a switch's side effect starts; `intro` has none. */
	function afterSwitch(next, name, on) {
		const rt = runtimes.get(next.key) || null;
		if (name === 'played') {
			const index = indexFor(next);
			// Off: a goal the collected titles complete goes out at once.
			if (!on && index && rt && rt.client && rt.client.isReady && rt.counts) maybeGoal(next, rt, index, false);
			// Fully collected titles move into or out of ready, and collected tracks into or out of Listen.
			listsChanged(next.key, { binding: next });
		} else if (name === 'waiting' && on) {
			maybeScout(next, rt);
		} else if (name === 'playlists' && on) {
			const lists = next.plexLists;
			const clear = (l) => (l ? { ...l, ownCheck: false } : null);
			const cleared = lists ? store().bindings.patch(next.key, { plexLists: { ...lists, removing: false, watch: clear(lists.watch), listen: clear(lists.listen) } }) : next;
			listsChanged(next.key, { soonMs: LISTS_SOON_MS, binding: cleared });
		} else if (name === 'playlists') {
			// No sync runs with the switch off, so a failed sync's retry goes with it.
			if (rt && rt.listsTimer && rt.listsTimer.retry) forgetLists(rt);
			if (holdsList(next.plexLists)) removeLists(store().bindings.patch(next.key, { plexLists: { ...next.plexLists, removing: true } }));
			else if (next.plexLists) store().bindings.patch(next.key, { plexLists: null });
		} else if (name === 'deathlink' || name === 'traplink') {
			// The room routes a bounce by the tags the client last told it.
			if (rt && rt.client && typeof rt.client.updateTags === 'function') rt.client.updateTags();
		} else if (name === 'control' && !on) {
			endPlexEffect(next.key);
		}
	}

	function setSwitch(key, word, on, { by = null } = {}) {
		return api('switch', () => {
			const b = bindingByKey(key);
			if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
			const sw = switchRegistry.switchNamed(word);
			if (!sw) return { ok: false, message: `There is no switch called ${code(word)}. The switches: ${switchRegistry.names().join(', ')}.` };
			const value = switchOf(on);
			if (value === null) return { ok: false, message: `Say \`on\` or \`off\`: \`${cfg().commandPrefix || '!'}apmedia switch ${sw.name} on|off [slot]\`.` };
			// An on only: a stored switch whose need fails later can still be turned off.
			if (value && sw.needs) {
				for (const need of ['ownerAccount', 'ownerToken']) {
					if (sw.needs[need] && !needMet(b, need)) return { ok: false, message: sw.gate[need] };
				}
			}
			if (value && sw.name === 'playlists') {
				const twin = listsTwin(b);
				// The already-off answer there tries a delete Plex refused again.
				if (twin) return { ok: false, message: `${twinClause(twin)}: ${switchOn(twin, 'playlists') ? 'turn them off there first' : '`/apmedia switch playlists off` there tries again'}.` };
			}
			const index = indexFor(b);
			if (switchRegistry.effective(sw, b.switches, index, switchBinding(b)).on === value) {
				// A link with no seed yet has no index to judge the default by, and the record of an
				// unlink that its first Connected may pick up keeps the switch unless this one is stored.
				if (!b.seedName && b.switches[sw.name] !== value) store().bindings.patch(b.key, { switches: { ...b.switches, [sw.name]: value } });
				// One of the two retries of a removal Plex refused; the other is begin().
				if (sw.name === 'playlists' && !value && b.plexLists && b.plexLists.removing) removeLists(b);
				return { ok: true, message: `${code(sw.name)} is already ${value ? 'on' : 'off'} for ${code(b.slot)}.`, name: sw.name, on: value };
			}
			const madeLists = !!b.plexLists && [b.plexLists.watch, b.plexLists.listen].some((l) => !!l && (!!l.id || !!l.triedAt));
			const next = store().bindings.patch(b.key, { switches: { ...b.switches, [sw.name]: value } }) || b;
			afterSwitch(next, sw.name, value);
			record('apmedia-switch', { slot: b.slot, name: sw.name, on: value, by });
			let text = value ? sw.onText(b.slot) : sw.offText(b.slot);
			// onText sees only the slot, and the goal's rule while a leave runs or after a release does not
			// follow the switch (goalPlayed).
			if (sw.name === 'played' && value && next.leave) text += ' While its polite exit runs, the goal still counts every finished title.';
			else if (sw.name === 'played' && value && releasedOf(next)) text += ' The room released it, so the goal still counts every finished title.';
			// removeLists deletes nothing without the token, so the off text would promise a delete.
			if (sw.name === 'playlists' && !value && madeLists && !ownerTokenSet()) {
				text = `Plex playlists are off for ${code(b.slot)}. The ones the bot made stay in Plex until \`homeOwnerToken\` is set in config/plex.js and the bot is started again.`;
			}
			const warn = typeof sw.warn === 'function' ? sw.warn(index, cfg(), b.slot) : null;
			return { ok: true, message: warn ? `${text} ${warn}` : text, name: sw.name, on: value };
		});
	}

	function redeem(key, entryRef) {
		return api('redeem', () => {
			const b = bindingByKey(key);
			if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
			if (!CREDITED.has(b.state)) return { ok: false, message: `${code(b.slot)} is ${b.state}: \`/apmedia retry\` first.` };
			const rt = runtimes.get(b.key);
			const index = indexFor(b);
			if (!rt || !rt.counts || !index) {
				return { ok: false, message: `${code(b.slot)} has not reported its items yet, so its Wild Tickets are not known: try again once it is connected.` };
			}
			const found = findEntry(key, entryRef);
			if (!found.ok) return found;
			const entry = found.entry;
			const sets = slotSets(b, rt);
			// A collected title listed as open or locked (I24) takes a ticket; one listed as done does not.
			const reopened = isCollected(b, entry, sets) && (collectedLeft(entry, sets) > 0 || switchOn(b, 'played', index));
			if (credit.entryDone(entry, sets.checked) && !reopened) return { ok: false, message: `${bold(found.title)} is done already.` };
			const keys = credit.redeemKeys(index, entry, rt.counts, b.redeemed);
			if (!keys.length) {
				const bp = knownProgress(index);
				const k = credit.openStage(index, rt.counts);
				if (bp && entry.k === 'book' && k < bp.stages) {
					return { ok: false, message: `${bold(found.title)} is open already, to stage ${k} of ${bp.stages}: Book Progress opens its next stage, and a Wild Ticket opens no stage.` };
				}
				return { ok: false, message: `${bold(found.title)} is open already.` };
			}
			const available = rt.counts.wild - b.wildUsed;
			if (available <= 0) {
				return { ok: false, message: `${code(b.slot)} has no Wild Ticket to spend (${rt.counts.wild} received, ${b.wildUsed} used).` };
			}
			const next = store().bindings.patch(b.key, { redeemed: [...b.redeemed, ...keys], wildUsed: b.wildUsed + 1 });
			const settled = settleBank(next, rt, index);
			for (const line of settled.lines) announce(settled.next, line);
			maybeGoal(settled.next, rt, index, false);
			listsChanged(settled.next.key, { binding: settled.next });
			const opened = keys.map((k) => entryLabel(index.byKey.get(k)));
			const released = settled.next.pending.length - next.pending.length;
			const others = opened.length > 1 ? ` (with ${plural(opened.length - 1, 'more episode')} of that step)` : '';
			const sent = released ? ` ${plural(released, 'banked check')} went out.` : '';
			return {
				ok: true,
				message: `${ICON.ticket} Spent a Wild Ticket on ${bold(found.title)}${others}.${sent} ${plural(available - 1, 'ticket')} left.`,
				opened,
				released,
				ticketsLeft: available - 1,
			};
		});
	}

	// --- a polite exit (I31) ------------------------------------------------------------------
	//
	// The owner gives a slot up: the minute's tick sends its open titles' checks itself, one whole
	// title every LEAVE_EVERY_MS, strict bypassed, quietly, until every location of its list is checked
	// or sent. A Buffering in force pauses it, a title whose rights are out waits, and a held check keeps
	// it running until it goes. While it runs the goal counts every finished title (goalPlayed).

	/** Why a start is refused: a slot that sends nothing (stale, orphaned, a duplicate), with its stored fix. */
	function leaveRefusal(b) {
		if (CREDITED.has(b.state) && !isDuplicate(b)) return null;
		const fix = b.stateDetail && typeof b.stateDetail.fix === 'string' && b.stateDetail.fix ? ` ${b.stateDetail.fix}` : '';
		return `${code(b.slot)} is ${b.state}${isDuplicate(b) ? ` (${code('duplicate')})` : ''}, so the bot can send nothing for it.${fix}`;
	}

	/** The done check's test, which leaveStatus shares: every location of the list checked or sent. */
	function everyLocationSent(b, rt, index) {
		const pending = new Set(b.pending);
		for (const id of index.byLocation.keys()) if (!rt.checked.has(id) && !pending.has(id)) return false;
		return true;
	}

	/**
	 * Each open title holding an unearned id, done ones with checkpoints left included: {entry, ids,
	 * until}, until the end of its Rights Expired, 0 while its rights are in.
	 */
	function leaveTitles(b, rt, index, t = now()) {
		const earned = earnedIds(b, rt);
		const out = [];
		for (const entry of index.entries) {
			if (!credit.isUnlocked(entry, rt.counts, b.redeemed)) continue;
			const where = credit.entryLocations(entry);
			const ids = [...where.main, ...where.checkpoints.map((cp) => cp.id)].filter((id) => !earned.has(id));
			if (!ids.length) continue;
			const until = b.expired[contracts.entryKey(entry)];
			out.push({ entry, ids, until: until > t ? until : 0 });
		}
		return out;
	}

	/**
	 * The titles a polite exit sends now, in its order: a priority hint, any other hint (hintedEntries'
	 * rows: avoid and done ones left out), another player's key item by the scout (most first), then the
	 * rest; each tier in list order. A title whose rights are out waits.
	 */
	function leaveOrder(b, rt, index) {
		const titles = leaveTitles(b, rt, index).filter((x) => !x.until);
		const hinted = hintedEntries(b, index);
		const marks = waitingOf(b, rt, index, titles.map((x) => x.entry), earnedIds(b, rt));
		const ranked = titles.map((x, position) => {
			const rows = hinted.get(contracts.entryKey(x.entry)) || [];
			const items = marks.has(x.entry) ? keyItems(marks.get(x.entry)) : 0;
			let tier = 4;
			if (rows.some((row) => row.priority)) tier = 1;
			else if (rows.length) tier = 2;
			else if (items > 0) tier = 3;
			return { ...x, position, tier, items };
		});
		return ranked.sort((x, y) => x.tier - y.tier || (x.tier === 3 ? y.items - x.items : 0) || x.position - y.position);
	}

	/** The room's one chat line: now when connected, else at the next Connected. */
	function sayLeaving(b, rt) {
		// Read again: the caller's copy can predate a held release that moved leave.next in the same Connected.
		const cur = b ? store().bindings.get(b.key) : null;
		if (!cur || !cur.leave || cur.leave.said) return cur || b;
		const client = rt && rt.client;
		if (!client || !client.isReady || typeof client.say !== 'function' || !client.say(LEAVE_SAY)) return cur;
		return store().bindings.patch(cur.key, { leave: { ...cur.leave, said: true } }) || cur;
	}

	function endLeave(b, was, tail = '') {
		notice(b, `${ICON.leave} ${code(b.slot)} stopped leaving after ${plural(was.titles, 'title')} (${plural(was.checks, 'check')}).${tail}`);
		record('apmedia-leave', { slot: b.slot, step: 'stop' });
	}

	/** The binding's polite exit, or null: a leave a rollback carried over from another seed is none. */
	function leaveOn(b) {
		return b.leave && (!b.leave.seed || b.leave.seed === b.seedName) ? b.leave : null;
	}

	/** A Buffering that waits for the slot's next credit, as it holds a leave's first title: 0 while one is in force. */
	function waitingHold(b, t) {
		return b.holdMs > 0 && !(b.holdUntil > t) ? b.holdMs : 0;
	}

	/**
	 * Whether the end of the Buffering in force lets a held check go, as releaseHolds reads it then: a
	 * check whose title's Rights Expired outlasts the hold stays held. False with no hold in force.
	 */
	function holdReleases(b, index, t = now()) {
		if (!(b.holdUntil > t)) return false;
		return b.held.some((id) => {
			const entry = index ? index.byLocation.get(id) : null;
			return !(entry && b.expired[contracts.entryKey(entry)] > b.holdUntil);
		});
	}

	/** The start reply's state, first that holds, as the status line words it in commands/apmedia.js/leave.js. */
	function leaveStartLine(b, rt, index) {
		const head = `${ICON.leave} ${code(b.slot)} is leaving:`;
		const t = now();
		if (!rt || !rt.client || !rt.client.isReady || !rt.counts) return `${head} the first title goes out once it is connected again.`;
		if (everyLocationSent(b, rt, index)) return `${head} every title on its list is checked already, so it leaves the seed within a minute.`;
		const titles = leaveTitles(b, rt, index, t);
		if (!titles.length) return `${head} none of its titles is open now, so the first goes out once an item opens one.`;
		const rightsUntil = titles.every((x) => x.until) ? Math.min(...titles.map((x) => x.until)) : null;
		if (b.holdUntil > t) {
			// releaseHolds moves the next title 15 minutes past a hold whose end lets held checks go, so a
			// held title and the next never go together; rights back later than that name their own time.
			const releases = holdReleases(b, index, t);
			if (!(rightsUntil > b.holdUntil + (releases ? LEAVE_EVERY_MS : 0))) {
				const which = titles.length === 1 ? 'its one open title' : 'its first title';
				return releases
					? `${head} Buffering holds its checks until ${stamp(b.holdUntil)}, and ${which} goes out 15 minutes after that.`
					: `${head} Buffering pauses it until ${stamp(b.holdUntil)}, and ${which} goes out then.`;
			}
		}
		if (rightsUntil) {
			const back = stamp(rightsUntil, 'R');
			return titles.length === 1 ? `${head} its one open title waits for its rights, back ${back}.` : `${head} every title open now waits for its rights, the first back ${back}.`;
		}
		const holdMs = waitingHold(b, t);
		if (holdMs) return `${head} Buffering holds ${titles.length === 1 ? 'its one open title\'s' : 'the first title\'s'} checks for ${plural(Math.round(holdMs / MINUTE_MS), 'minute')}, so they reach the room about ${stamp(t + MINUTE_MS + holdMs)}.`;
		return `${head} the first title goes out within a minute.`;
	}

	/**
	 * Start or stop a polite exit (the owner's /apmedia leave and its buttons). A start says the room
	 * line, scouts once (the order's third tier), and sends a goal the finished titles complete already.
	 * @param {{by?: string|null, stop?: boolean}} [opts] by: the owner's Discord id
	 * @returns {Promise<{ok: boolean, message: string}>}
	 */
	function leave(key, { by = null, stop = false } = {}) {
		return api('leave', () => {
			const b = bindingByKey(key);
			if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
			// leaveOn, as leaveStatus reads it: the question it shows and this answer agree.
			if (stop) {
				if (!leaveOn(b)) return { ok: true, message: `${code(b.slot)} is not leaving, so nothing changed.` };
				const next = store().bindings.patch(b.key, { leave: null }) || b;
				endLeave(next, b.leave);
				return { ok: true, message: `${ICON.leave} ${code(b.slot)} is staying: the bot stops sending its titles itself.` };
			}
			if (leaveOn(b)) return { ok: true, message: `${ICON.leave} ${code(b.slot)} is leaving already: \`/apmedia leave\` shows how far it got.` };
			const refused = leaveRefusal(b);
			if (refused) return { ok: false, message: refused };
			const index = indexFor(b);
			if (!index) return { ok: false, message: `${code(b.slot)} has not connected yet, so its list is not known.` };
			const t = now();
			const rt = runtimeOf(b.key);
			let next = store().bindings.patch(b.key, { leave: { at: t, by: discordIdOf(by), next: t, titles: 0, checks: 0, said: false, idle: false, seed: b.seedName } });
			next = sayLeaving(next, rt);
			notice(next, `${ICON.leave} ${code(next.slot)} is leaving the seed: the bot sends its open titles' checks, one title every 15 minutes, hinted ones first, until nothing on its list is left to check.`);
			record('apmedia-leave', { slot: next.slot, step: 'start' });
			maybeScout(next, rt);
			maybeGoal(next, rt, index, false);
			const cur = store().bindings.get(b.key) || next;
			return { ok: true, message: `${leaveStartLine(cur, rt, index)}${cur.goalSent ? ' Its goal has gone out.' : ''}` };
		});
	}

	/**
	 * What /apmedia leave shows, read and written nowhere: ok false for no binding, and for one a start
	 * would refuse while it is not leaving; a leaving binding answers in any state, so Stop leaving
	 * stays within reach. userId, boundAt and seedName are the stored binding's, for the buttons.
	 * pausedReleases: the end of the Buffering in force (pausedUntil) lets a held check go, and so
	 * moves the next title 15 minutes past it. openStaged: how many of openChecks sit in a stage Book
	 * Progress has not opened, which the exit banks.
	 */
	function leaveStatus(key) {
		const b = bindingByKey(key);
		if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
		const index = indexFor(b);
		const was = leaveOn(b);
		if (!was) {
			const refused = leaveRefusal(b);
			if (refused) return { ok: false, message: refused };
			if (!index) return { ok: false, message: `${code(b.slot)} has not connected yet, so its list is not known.` };
		}
		const rt = runtimes.get(b.key) || null;
		const known = !!(rt && rt.counts && index);
		const t = now();
		let open = null;
		let openChecks = null;
		let openStaged = null;
		let allChecked = null;
		let rightsUntil = null;
		if (known) {
			const titles = leaveTitles(b, rt, index, t);
			open = titles.length;
			openChecks = titles.reduce((n, x) => n + x.ids.length, 0);
			openStaged = titles.reduce((n, x) => n + x.ids.filter((id) => !credit.idOpen(index, x.entry, id, rt.counts, b.redeemed)).length, 0);
			allChecked = everyLocationSent(b, rt, index);
			if (titles.length && titles.every((x) => x.until)) rightsUntil = Math.min(...titles.map((x) => x.until));
		}
		return {
			ok: true,
			slot: b.slot,
			userId: b.userId,
			boundAt: b.boundAt,
			seedName: b.seedName,
			state: b.state,
			leaving: !!was,
			connected: !!(rt && rt.client && rt.client.isReady),
			known,
			open,
			openChecks,
			openStaged,
			allChecked,
			since: was ? was.at : null,
			titles: was ? was.titles : 0,
			checks: was ? was.checks : 0,
			next: was ? was.next : null,
			pausedUntil: b.holdUntil > t ? b.holdUntil : null,
			pausedReleases: holdReleases(b, index, t),
			holdMs: waitingHold(b, t),
			rightsUntil,
			goalSent: b.goalSent,
			played: switchOn(b, 'played', index),
			channelId: channelFor(b),
		};
	}

	/** The minute's tick: each leaving binding with a ready client and a known inventory takes its step. */
	function stepLeaves() {
		if (!running) return;
		for (const b of bindings()) {
			if (!leaveOn(b) || !CREDITED.has(b.state) || isDuplicate(b)) continue;
			const rt = runtimes.get(b.key);
			const index = indexFor(b);
			if (!rt || !index || !rt.client || !rt.client.isReady || !rt.counts) continue;
			stepLeave(b, rt, index);
		}
	}

	function stepLeave(b, rt, index) {
		const t = now();
		// At every tick, whatever leave.next reads: a release or a collect can check the rest at once.
		if (everyLocationSent(b, rt, index)) {
			maybeGoal(b, rt, index, false);
			const cur = store().bindings.get(b.key);
			const ids = goalIds(cur, rt, index);
			// A goal whose send failed goes again at the next tick, so no goal the leave rule reached
			// waits for a count under `played`.
			if (!cur.goalSent && !(ids && credit.progress(index, ids).done < index.goalCount)) return;
			const next = store().bindings.patch(b.key, { leave: null });
			notice(next, `${ICON.leave} ${code(next.slot)} has left the seed: every title on its list is checked (the bot sent ${plural(cur.leave.titles, 'title')}).`);
			record('apmedia-leave', { slot: next.slot, step: 'done' });
			return;
		}
		if (b.leave.next > t || b.holdUntil > t) return;
		const [title] = leaveOrder(b, rt, index);
		if (title) {
			sendLeaveTitle(b, rt, index, title, t);
			return;
		}
		// Every open title sent: a held check or a title waiting for its rights is not, and a banked
		// one waits for an unlock the leave cannot make.
		if (!b.leave.idle && !b.held.length && !leaveTitles(b, rt, index, t).length) {
			const next = store().bindings.patch(b.key, { leave: { ...b.leave, idle: true } });
			notice(next, `${ICON.leave} ${code(next.slot)} has sent every open title; the rest go out as items open them.`);
		}
	}

	// leave.next moves first: creditIds patches and sends before its goal and holds, and a throw after
	// its patch, which queue() only logs, must not let a title a minute through.
	function sendLeaveTitle(b, rt, index, title, t) {
		const moved = store().bindings.patch(b.key, { leave: { ...b.leave, next: t + LEAVE_EVERY_MS } });
		const heard = heardOf(moved, rt);
		const entryKey = contracts.entryKey(title.entry);
		if (heard[entryKey]) {
			delete heard[entryKey];
			rt.heardDirty = true;
		}
		const out = creditIds(moved, index, title.ids, t, 'leave', { quiet: true });
		if (rt.heardDirty) armHeardFlush(rt);
		const cur = store().bindings.get(b.key);
		if (cur && cur.leave) {
			store().bindings.patch(b.key, { leave: { ...cur.leave, titles: cur.leave.titles + 1, checks: cur.leave.checks + out.sent + out.held } });
		}
		record('apmedia-leave', { slot: b.slot, step: 'title', title: entryLabel(title.entry), sent: out.sent, held: out.held });
	}

	// --- the Plex playlists (I18) --------------------------------------------------------------
	//
	// `<slot> Watch` and `<slot> Listen` in the owner's Plex account, written with homeOwnerToken alone
	// through helpers/apMediaPlexLists.js, follow the list a while after it changes. A sync is planned
	// and its answer applied in the queue, and runs outside it, one at a time per slot; a removal is
	// applied against the binding's boundAt, so an unlink and a new link of the same key, or a switch
	// turned on again meanwhile, keep what the later one made.

	/** The one reading of homeOwnerToken: blank, spaces, or anything but a string (false, 0) is none. */
	function ownerTokenSet() {
		let token;
		try {
			const plex = deps.plexConfig && typeof deps.plexConfig === 'object' ? deps.plexConfig : require('../config/plex.js');
			token = plex ? plex.homeOwnerToken : undefined;
		} catch (_) {
			return false;
		}
		return (typeof token === 'string' ? token.trim() : '') !== '';
	}

	/** The bot owner's own binding, on the server owner's Plex account: a friend linked to account 1 as shared never is. */
	function ownerAccountOf(b) {
		const owner = discordIdOf(cfg().ownerId);
		return !!owner && discordIdOf(b.userId) === owner && consentedAccount(b.userId) === OWNER_ACCOUNT;
	}

	function needMet(b, need) {
		if (need === 'ownerAccount') return ownerAccountOf(b);
		if (need === 'ownerToken') return ownerTokenSet();
		return true;
	}

	function listsAllowed(b) {
		return ownerAccountOf(b) && ownerTokenSet();
	}

	function holdsList(lists) {
		return !!lists && [lists.watch, lists.listen].some((l) => !!l);
	}

	/**
	 * A binding on another watch whose slot has b's name in any case and has the playlists on or still
	 * holds some, or null. The playlists carry the slot's name alone, so the two would share them.
	 */
	function listsTwin(b) {
		const name = b.slot.toLowerCase();
		return bindings().find((o) => o.key !== b.key && o.slot.toLowerCase() === name && (switchOn(o, 'playlists') || !!o.plexLists)) || null;
	}

	/** What the twin has, for the refusal of an on and for a restore that keeps the switch off. */
	function twinClause(twin) {
		const where = `${code(twin.slot)} on watch #${twin.watchId}`;
		return switchOn(twin, 'playlists')
			? `${where} has Plex playlists on already, under the same names`
			: `${where} still has Plex playlists the bot made under the same names, waiting to be deleted`;
	}

	/**
	 * What the two playlists hold, each ratingKey once at its first place in list order: Watch the
	 * movies and episodes the list shows open (classify), Listen every track of an album or a playlist
	 * part that songEarns keeps, as /playlist play -e does.
	 * @param {object} [sets] slotSets(b, rt), from a caller that holds them already
	 */
	function listsPlan(b, rt, index, sets = slotSets(b, rt)) {
		const out = { watch: [], listen: [] };
		const seen = { watch: new Set(), listen: new Set() };
		const add = (list, raw) => {
			const rk = Number(raw);
			if (!Number.isSafeInteger(rk) || rk <= 0 || seen[list].has(rk)) return;
			seen[list].add(rk);
			out[list].push(rk);
		};
		for (const entry of index.entries) {
			if (entry.k === 'movie' || entry.k === 'episode') {
				if (classify(b, entry, rt.counts, sets, index).status === 'ready') add('watch', entry.rk);
			} else if (entry.k === 'album' || entry.k === 'mix') {
				for (const hit of credit.trackHits(entry)) {
					if (songEarns(b, rt, index, hit, sets.earned, sets.checked, sets.floor, sets.released)) add('listen', entry.tr[hit.index - 1][0]);
				}
			}
		}
		return out;
	}

	/**
	 * A change the playlists follow: they sync LISTS_WAIT_MS after the first one, steady credit
	 * included, and soonMs moves a waiting sync earlier, never later.
	 * @param {{soonMs?: number|null, binding?: object|null}} [opts] binding: the caller's fresh copy
	 */
	function listsChanged(key, { soonMs = null, binding = null } = {}) {
		const b = binding || store().bindings.get(key);
		if (!b || !switchOn(b, 'playlists')) return;
		const rt = runtimeOf(key);
		const delay = soonMs === null ? LISTS_WAIT_MS : soonMs;
		if (rt.listsTimer) {
			if (soonMs === null || rt.listsTimer.at <= now() + delay) return;
			trapTimers().clearTimeout(rt.listsTimer.handle);
			rt.listsTimer = null;
		}
		armLists(key, rt, delay);
	}

	function armLists(key, rt, delay) {
		const timer = { at: now() + delay, handle: null, retry: false };
		timer.handle = trapTimers().setTimeout(() => {
			if (rt.listsTimer !== timer) return;
			rt.listsTimer = null;
			runLists(key);
		}, delay);
		if (timer.handle && typeof timer.handle.unref === 'function') timer.handle.unref();
		rt.listsTimer = timer;
	}

	/**
	 * A failed sync's retry: the change timer armed again, or the one a change armed meanwhile, marked
	 * so that the switch off drops it. None while a removal runs for the slot, which no sync runs beside.
	 */
	function retryLists(key, b) {
		const rt = runtimes.get(key);
		if (!rt || rt.listsRemoving) return;
		listsChanged(key, { binding: b });
		if (rt.listsTimer) rt.listsTimer.retry = true;
	}

	function forgetLists(rt) {
		if (rt.listsTimer) trapTimers().clearTimeout(rt.listsTimer.handle);
		rt.listsTimer = null;
	}

	/** One run: the plan in the queue, the sync outside it, its answer in the queue. One at a time per slot, never beside a removal. */
	function runLists(key) {
		const rt = runtimes.get(key);
		if (!rt) return;
		if (rt.listsBusy || rt.listsRemoving) {
			if (!rt.listsTimer) armLists(key, rt, LISTS_WAIT_MS);
			return;
		}
		const run = (async () => {
			const planned = await serial(() => planLists(key, rt));
			if (!planned) return;
			let result = null;
			let failure = null;
			try {
				result = await plexLists().sync(planned.request);
			} catch (err) {
				failure = err;
			}
			await serial(() => listsDone(key, planned, result, failure, rt));
		})().catch((err) => log().warn(`Plex Media: a Plex playlists update of ${key} failed:`, errText(err)));
		rt.listsBusy = run;
		listsWork.add(run);
		run.then(() => {
			listsWork.delete(run);
			if (rt.listsBusy === run) rt.listsBusy = null;
		});
	}

	/**
	 * In the queue: what the sync is handed, or null to skip it (never a delete). A list with nothing
	 * stored that will be made gets its triedAt first, so a create lost before its answer is adopted
	 * by the next sync rather than made twice.
	 */
	function planLists(key, rt) {
		const b = store().bindings.get(key);
		if (!running || !b || isDuplicate(b) || !rt.counts || b.state === 'stale' || b.state === 'orphaned') return null;
		if (!switchOn(b, 'playlists') || !listsAllowed(b)) return null;
		const index = indexFor(b);
		if (!index) return null;
		const plan = listsPlan(b, rt, index);
		const stored = b.plexLists || { watch: null, listen: null, skip: [], at: null, error: null, failures: 0, removing: false };
		const lists = { watch: stored.watch, listen: stored.listen };
		// The sync leaves the skipped keys out, so a list with only those makes nothing.
		const skipped = new Set(stored.skip || []);
		let tried = false;
		for (const list of ['watch', 'listen']) {
			if (plan[list].some((rk) => !skipped.has(rk)) && !lists[list]) {
				lists[list] = { id: null, count: 0, title: null, triedAt: now(), ownCheck: false };
				tried = true;
			}
		}
		const next = tried ? store().bindings.patch(key, { plexLists: { ...stored, ...lists } }) : b;
		const handed = next.plexLists || stored;
		return {
			boundAt: b.boundAt,
			slot: b.slot,
			request: {
				slot: b.slot,
				watch: plan.watch,
				listen: plan.listen,
				have: { watch: handed.watch, listen: handed.listen },
				skip: handed.skip || [],
				others: otherLists(key, b.boundAt),
			},
		};
	}

	/** The playlist ids every other binding stores: a sync or a removal never adopts or deletes one of them by its name. */
	function otherLists(key, boundAt) {
		const out = [];
		for (const o of bindings()) {
			if (o.key === key && o.boundAt === boundAt) continue;
			for (const l of o.plexLists ? [o.plexLists.watch, o.plexLists.listen] : []) if (l && l.id && !out.includes(l.id)) out.push(l.id);
		}
		return out;
	}

	/** One list's sync result as the binding keeps it: triedAt cleared once an id is stored. */
	function storedList(r) {
		if (!r || !(r.id || r.triedAt || r.ownCheck)) return null;
		return { id: r.id || null, count: r.id ? r.count : 0, title: r.id ? r.title : null, triedAt: r.id ? null : r.triedAt, ownCheck: r.ownCheck === true };
	}

	function listsAnswer(planned, result, failure) {
		const one = (list) => {
			const have = planned.request.have[list];
			const r = !failure && result && typeof result === 'object' ? result[list] : null;
			if (!r || typeof r !== 'object') {
				return { id: have ? have.id : null, count: have ? have.count : 0, title: have ? have.title : null, triedAt: have ? have.triedAt : null, ownCheck: !!(have && have.ownCheck), error: 'ERROR' };
			}
			return {
				id: r.id === null || r.id === undefined || r.id === '' ? null : String(r.id),
				count: Number(r.count) || 0,
				title: typeof r.title === 'string' ? r.title : null,
				triedAt: Number.isFinite(r.triedAt) ? r.triedAt : null,
				ownCheck: r.ownCheck === true,
				error: r.error ? String(r.error) : null,
			};
		};
		const skip = !failure && result && Array.isArray(result.skip) ? result.skip : planned.request.skip;
		return { watch: one('watch'), listen: one('listen'), skip };
	}

	/**
	 * In the queue: a sync's answer, against what the binding is now.
	 * @param {object|null} [rt] the runtime that ran it, whose removals a removal from here waits for
	 */
	function listsDone(key, planned, result, failure, rt = null) {
		if (failure) log().warn(`Plex Media: the Plex playlists of ${planned.slot} could not be updated:`, errText(failure));
		const answer = listsAnswer(planned, result, failure);
		const lists = { watch: storedList(answer.watch), listen: storedList(answer.listen) };
		const error = answer.watch.error || answer.listen.error || null;
		const b = store().bindings.get(key);
		let outcome;
		if (!b || b.boundAt !== planned.boundAt) {
			// Unlinked while it ran, or linked again under the same key: what it made goes.
			removeLists({ key, slot: planned.slot, boundAt: planned.boundAt, plexLists: { ...lists, removing: true } }, rt);
			outcome = 'removed';
		} else if (!switchOn(b, 'playlists')) {
			const merged = { ...(b.plexLists || {}), ...lists };
			// With nothing left to delete, a removal mark would have status say playlists stay in Plex.
			if (!holdsList(merged)) store().bindings.patch(key, { plexLists: null });
			else removeLists(store().bindings.patch(key, { plexLists: { ...merged, removing: true } }), rt);
			outcome = 'removed';
		} else if (!listsAllowed(b)) {
			store().bindings.patch(key, { plexLists: { ...(b.plexLists || {}), ...lists, skip: answer.skip, error } });
			outcome = 'held';
		} else {
			const was = b.plexLists || {};
			const failures = error ? (Number(was.failures) || 0) + 1 : 0;
			const next = store().bindings.patch(key, {
				plexLists: { ...was, ...lists, skip: answer.skip, at: error ? (was.at ?? null) : now(), error, failures },
			});
			if (failures === LISTS_FAILURES_NOTICE) {
				notice(next, `${ICON.orphaned} ${code(next.slot)}: the Plex playlists could not be updated ${LISTS_FAILURES_NOTICE} times in a row (${error}). \`/apmedia switch playlists off\` deletes them.`);
			}
			// Made again soon, its triedAt stored first: a stored id that is gone (a 404) or the owner's
			// now, and a playlist deleted in Plex during the sync that made or adopted it (a create that
			// failed keeps its triedAt). The sync deletes a list whose keys are all skipped, and would make
			// nothing for it.
			const skipped = new Set(answer.skip);
			const forgot = ['watch', 'listen'].some((list) => {
				const had = planned.request.have[list];
				const got = answer[list];
				return !!(had && (had.id || had.triedAt)) && !got.id && !got.triedAt && !got.ownCheck && planned.request[list].some((rk) => !skipped.has(rk));
			});
			if (forgot) listsChanged(key, { soonMs: LISTS_SOON_MS, binding: next });
			// Until the notice has posted; after it the slot's next change syncs again.
			if (error && failures < LISTS_FAILURES_NOTICE) retryLists(key, next);
			outcome = error ? 'failed' : 'synced';
		}
		record('apmedia-lists', {
			slot: planned.slot,
			watch: answer.watch.id ? answer.watch.count : null,
			listen: answer.listen.id ? answer.listen.count : null,
			outcome,
			code: error,
		});
	}

	/**
	 * Delete what the bot made for a binding, or for one an unlink has just removed, outside the queue,
	 * once the binding's sync in flight and its removal before this one are done, so a removal and a
	 * sync never overlap. A binding still linked is read again then: its lists as they are now go, and
	 * none once the switch came back on. Nothing while homeOwnerToken is not set: the lists stay marked,
	 * for the next start. A mark that holds no list is cleared.
	 * @param {{key: string, slot: string, boundAt: number, plexLists: object|null}} b
	 * @param {object|null} [rt] the binding's runtime; an unlink hands the one it took out
	 */
	function removeLists(b, rt = b ? runtimes.get(b.key) || null : null) {
		if (!b) return;
		if (!holdsList(b.plexLists)) {
			const cur = store().bindings.get(b.key);
			if (cur && cur.boundAt === b.boundAt && cur.plexLists && cur.plexLists.removing && !holdsList(cur.plexLists)) store().bindings.patch(b.key, { plexLists: null });
			return;
		}
		if (!ownerTokenSet()) return;
		const { key, slot, boundAt } = b;
		const handed = b.plexLists;
		const before = rt ? [rt.listsBusy, rt.listsRemoving].filter(Boolean) : [];
		const work = (async () => {
			await Promise.all(before);
			const cur = store().bindings.get(key);
			const linked = !!cur && cur.boundAt === boundAt;
			const lists = linked ? cur.plexLists : handed;
			if (!holdsList(lists) || (linked && !lists.removing)) return;
			const have = { watch: lists.watch ? { ...lists.watch } : null, listen: lists.listen ? { ...lists.listen } : null };
			const answer = await plexLists().remove({ slot, have, others: otherLists(key, boundAt) });
			await serial(() => removalDone(key, slot, boundAt, have, answer));
		})().catch((err) => log().warn(`Plex Media: could not delete the Plex playlists of ${slot} (${(err && err.code) || 'ERROR'}).`));
		if (rt) rt.listsRemoving = work;
		listsWork.add(work);
		work.then(() => {
			listsWork.delete(work);
			if (rt && rt.listsRemoving === work) rt.listsRemoving = null;
		});
	}

	// The stored list still holds what the removal was handed: that id, with none that triedAt, with
	// neither an OWN_CHECK list that still holds neither. A list a later sync made is left alone.
	function sameList(stored, handed) {
		if (!stored || !handed) return false;
		if (handed.id) return stored.id === handed.id;
		if (handed.triedAt) return !stored.id && stored.triedAt === handed.triedAt;
		return !stored.id && !stored.triedAt;
	}

	function removalDone(key, slot, boundAt, have, answer) {
		const a = answer && typeof answer === 'object' ? answer : {};
		const cur = store().bindings.get(key);
		if (!cur || cur.boundAt !== boundAt) {
			for (const list of ['watch', 'listen']) {
				if (!have[list] || a[list] !== 'kept') continue;
				const title = have[list].title || `${slot} ${list === 'watch' ? 'Watch' : 'Listen'}`;
				log().warn(`Plex Media: ${title} of ${slot} could not be deleted; it stays in Plex.`);
			}
			return;
		}
		const stored = cur.plexLists;
		if (!stored) return;
		const lists = { watch: stored.watch, listen: stored.listen };
		for (const list of ['watch', 'listen']) {
			if ((a[list] === 'deleted' || a[list] === 'forgotten') && sameList(stored[list], have[list])) lists[list] = null;
		}
		// With the switch on again, only the drops: neither the next sync nor a start acts on a late answer.
		const off = !switchOn(cur, 'playlists');
		if (off && !lists.watch && !lists.listen) {
			store().bindings.patch(key, { plexLists: null });
			return;
		}
		if (lists.watch !== stored.watch || lists.listen !== stored.listen) {
			store().bindings.patch(key, { plexLists: { ...stored, ...lists, removing: off ? true : stored.removing } });
		}
	}

	/**
	 * status: the playlists while the switch is on or the lists are marked for removal, else null.
	 * refused: per list, its open titles (Watch) or songs (Listen) while Plex holds none of them (every
	 * key in skip, so the sync deleted the playlist and makes none), else 0. retrying: the last sync
	 * failed, fewer than 3 times in a row, and a sync is armed or running for the slot (the retry, or a
	 * change's or the switch's sync), so the bot tries again with no change; false once a sync works and
	 * after the third failure's notice.
	 */
	function listsRow(b, rt = runtimes.get(b.key) || null, index = indexFor(b), sets = null) {
		const on = switchOn(b, 'playlists');
		const lists = b.plexLists;
		if (!on && !(lists && lists.removing)) return null;
		let held = null;
		if (on) held = !ownerAccountOf(b) ? 'ownerAccount' : (!ownerTokenSet() ? 'ownerToken' : null);
		else if (!ownerTokenSet()) held = 'ownerToken';
		const show = (l) => (l ? (l.id ? { title: l.title, count: l.count } : { title: null, count: 0 }) : null);
		const refused = { watch: 0, listen: 0 };
		if (on && lists && lists.skip.length && rt && rt.counts && index) {
			const skip = new Set(lists.skip);
			let plan = null;
			for (const list of ['watch', 'listen']) {
				if (lists[list] && lists[list].id) continue;
				plan = plan || listsPlan(b, rt, index, sets || slotSets(b, rt));
				if (plan[list].length && plan[list].every((rk) => skip.has(rk))) refused[list] = plan[list].length;
			}
		}
		return {
			on,
			held,
			watch: show(lists && lists.watch),
			listen: show(lists && lists.listen),
			at: lists ? lists.at : null,
			error: lists ? lists.error : null,
			ownCheck: !!lists && [lists.watch, lists.listen].some((l) => !!l && l.ownCheck),
			removing: !!(lists && lists.removing),
			refused,
			retrying: !!(on && lists && lists.error && (Number(lists.failures) || 0) < LISTS_FAILURES_NOTICE && rt && (rt.listsTimer || rt.listsBusy)),
		};
	}

	/**
	 * Turn a binding's credit lines on or off. on: a boolean, 1 or 0, or one of on/off, true/false,
	 * yes/no, 1/0 in any case; anything else is refused with nothing changed.
	 * @returns {Promise<{ok: boolean, message: string, binding?: object}>}
	 */
	function setAnnounce(key, on) {
		return api('announce', () => {
			const b = bindingByKey(key);
			if (!b) return { ok: false, message: 'There is no such Plex Media slot.' };
			const want = switchOf(on);
			if (want === null) return { ok: false, message: 'Say `on` or `off`.' };
			// An on reads the same as the default, and the restore of an unlink's record keeps the
			// binding's own announce only when it is off or marked as chosen (restoreKept).
			const next = store().bindings.patch(b.key, { announce: want, announceChosen: true });
			return { ok: true, message: `Announcements for ${code(next.slot)} are ${next.announce ? 'on' : 'off'}.`, binding: summary(next) };
		});
	}

	/**
	 * Link a Discord user to a Plex account on the server. The owner linking themselves is granted
	 * at once; anyone else's link waits for their consent (grantConsent). An account already linked
	 * to somebody else is refused unless `shared` says both of them use it.
	 * @returns {Promise<{ok: boolean, message: string, account?: object, needsConsent?: boolean, sharedWith?: string[], heldBy?: string[]}>}
	 */
	function linkAccount(userId, { accountId, name = '', by = null, shared = false } = {}) {
		return api('account link', () => {
			const user = discordIdOf(userId);
			if (!user) return { ok: false, message: 'That is not a Discord user.' };
			const id = Number(accountId);
			if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, message: 'A Plex account id is a whole number (1 is the server owner).' };
			// Consent is asked of the person linked, never of whoever else that history belongs to:
			// a second link would credit, announce and filter by somebody else's watching.
			const holders = holdersOf(id, user);
			const label = name ? `${code(name)} (id ${id})` : `${id}`;
			const who = holders.map((h) => (h.implicit ? `<@${h.userId}> (as the server owner)` : `<@${h.userId}>`)).join(', ');
			if (holders.length && shared !== true) {
				return {
					ok: false,
					message: `Plex account ${label} is already linked to ${who}. Unlink it there first, or link it as shared if they use that account together.`,
					heldBy: holders.map((h) => h.userId),
				};
			}
			const owner = discordIdOf(cfg().ownerId);
			const self = !!owner && user === owner && discordIdOf(by) === owner;
			const before = accountOf(user);
			const prev = store().accounts.get(user);
			const same = !!prev && prev.accountId === id && prev.consent === 'granted';
			const consent = self || same ? 'granted' : 'pending';
			store().accounts.set(user, {
				accountId: id,
				name: name ?? '',
				linkedBy: discordIdOf(by),
				consent,
				consentAt: same ? prev.consentAt : undefined,
			});
			if (before && Number(before.accountId) !== id) forgetAccount(before.accountId);
			dropAccountWalkouts(user);
			if (consent === 'granted') for (const b of bindings()) if (b.userId === user) maybeBackfill(b);
			const account = accountOf(user);
			const also = holders.length ? `, shared with ${who}` : '';
			return {
				ok: true,
				message: consent === 'granted'
					? `Linked to Plex account ${accountText(account)}${also}: its Plex history counts for their slots.`
					: `Linked to Plex account ${accountText(account)}${also}, waiting for their consent: nothing is read until they accept.`,
				account,
				needsConsent: consent === 'pending',
				sharedWith: holders.map((h) => h.userId),
			};
		});
	}

	/**
	 * @param {string} userId
	 * @param {{linkedAt?: number}} [opts] the link the user was shown: a re-link since then is not granted
	 * @returns {Promise<{ok: boolean, message: string, account?: object}>}
	 */
	function grantConsent(userId, { linkedAt } = {}) {
		return api('consent', () => {
			const user = discordIdOf(userId);
			const rec = user ? store().accounts.get(user) : null;
			if (!rec) return { ok: false, message: 'There is no Plex account link waiting for you.' };
			// The button checked linkedAt before this task was queued, and the owner may re-link in between.
			if (linkedAt !== undefined && Number(rec.linkedAt) !== Number(linkedAt)) {
				return { ok: false, message: 'The owner has linked your Plex account again since this request: answer the newer one.' };
			}
			if (rec.consent !== 'granted') {
				store().accounts.patch(user, { consent: 'granted' });
				for (const b of bindings()) if (b.userId === user) maybeBackfill(b);
			}
			const account = accountOf(user);
			return { ok: true, message: `Accepted: the Plex history of ${accountText(account)} counts for your Plex Media slots.`, account };
		});
	}

	/**
	 * @param {{linkedAt?: number, onlyPending?: boolean}} [opts] linkedAt: the link a consent request
	 *   was sent for: a re-link since then stays, as grantConsent leaves it ungranted. onlyPending: a
	 *   Decline, which leaves a link accepted meanwhile and answers ok false with the accepted line
	 * @returns {Promise<{ok: boolean, message: string, account?: object|null, sharedWith?: string[]}>}
	 *   sharedWith: who else holds account 1 when the owner is read as it again
	 */
	function unlinkAccount(userId, { linkedAt, onlyPending = false } = {}) {
		return api('account unlink', () => {
			const user = discordIdOf(userId);
			if (!user) return { ok: false, message: 'That is not a Discord user.' };
			const rec = linkedAt !== undefined || onlyPending === true ? store().accounts.get(user) : null;
			if (rec && linkedAt !== undefined && Number(rec.linkedAt) !== Number(linkedAt)) {
				return { ok: false, message: 'The owner has linked your Plex account again since this request: answer the newer one.' };
			}
			// An Accept pressed just before can be granted between the button's check and this task.
			if (rec && onlyPending === true && rec.consent === 'granted') {
				return { ok: false, message: 'You accepted this already: `/apmedia account plex:none` takes it back.', account: accountOf(user) };
			}
			const was = store().accounts.remove(user);
			const account = accountOf(user);
			if (!was) {
				return account && account.implicit
					? { ok: false, message: 'The owner has no linked account to remove: they are read as the server owner (account 1).', account }
					: { ok: false, message: 'No Plex account is linked for them.', account };
			}
			forgetAccount(was.accountId);
			dropAccountWalkouts(user);
			// Linked elsewhere, the owner left account 1 free to link to somebody without `shared`.
			const sharedWith = account && account.implicit ? holdersOf(OWNER_ACCOUNT, user).map((h) => h.userId) : [];
			let after = '';
			if (account && account.implicit) {
				const also = sharedWith.length ? `, which is also linked to ${sharedWith.map((id) => `<@${id}>`).join(', ')}` : '';
				after = ` The owner is read as the server owner (account 1) again${also}.`;
			}
			return { ok: true, message: `Unlinked their Plex account: its history is no longer read.${after}`, account, sharedWith };
		});
	}

	return {
		start,
		stop,
		health,
		builder: yamlBuilder,
		status,
		list,
		findEntry,
		progress,
		standingOf,
		resolveBinding,
		bindingsFor,
		slotNames,
		titles,
		earningFilter,
		switches,
		setSwitch,
		switchName,
		accountOf,
		plexAccounts,
		link,
		unlinkPreview,
		unlink,
		retry,
		creditManual,
		redeem,
		fastForward,
		snackBar,
		leave,
		leaveStatus,
		setAnnounce,
		linkAccount,
		grantConsent,
		unlinkAccount,
		plexSessions,
		_internal: {
			handleEvent,
			introJump,
			sessionStarted,
			sessionEnded,
			walkouts: () => [...walkouts.values()].map((w) => ({ key: w.key, bindingKey: w.bindingKey, entryKey: contracts.entryKey(w.entry), info: { ...w.info } })),
			botStopped: (match, kind = 'stop') => !!botStopped(match, kind),
			noteBotStop,
			noteBotPause,
			voiceCut,
			voiceDeaths: () => voiceDeaths.map(({ source, time }) => ({ source, time })),
			linkSeen: (key) => (linkSeen.get(key) || []).map((p) => ({ ...p })),
			plexTarget: (key, kind) => {
				const b = bindingByKey(key);
				return b ? plexTarget(b, kind) : null;
			},
			standing: (key, entryKey, options) => {
				const b = bindingByKey(key);
				const index = b ? indexFor(b) : null;
				const entry = index ? index.entries.find((e) => contracts.entryKey(e) === entryKey) : null;
				return entry ? standing(b, entry, options) : null;
			},
			describeNext,
			describeHint,
			refuse,
			idle,
			flushAll,
			trapsIdle,
			listsIdle,
			sweepTraps: () => serial(() => sweepTraps()),
			runtime: (key) => runtimes.get(key) || null,
			watcher: () => watcher,
			targets,
			get running() { return running; },
			get kept() { return { ...kept }; },
		},
	};
}

const shared = createGame();

module.exports = {
	...shared,
	createGame,
	entryLabel,
	formatDuration,
	commandCode,
	clock,
	ordinal,
	escapeText: md,
	namesSong,
	HOLD_MS,
};
