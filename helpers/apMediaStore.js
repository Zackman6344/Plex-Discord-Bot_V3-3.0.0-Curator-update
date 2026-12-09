// helpers/apMediaStore.js
// The Plex Media world's saved state: slot bindings, Plex account links, history marks, the progress
// an unlink kept, and each slot's cached slot_data.
//
// Bindings are durable (fsync + hourly .bak): a binding's pending and banked checks exist nowhere
// else once the history row behind them is marked seen, so a torn write after a BSOD would lose that
// credit for good. Account links are durable too: they are written only on a link or a consent, and
// losing one silently stops a friend's history being read. So is kept progress, which exists nowhere
// else between an unlink and the slot's next link: a record is keyed by seed, slot and Discord user,
// lasts ARCHIVE_TTL_MS, and holds the binding without its room target. History marks are not: a lost
// mark only re-reads history from the seed's start, and the game's dedupe makes the repeats free.
//
// Every read hands back a copy. jsonStore's load() returns the very object persist() writes, so a
// caller editing a returned record would change what the next unrelated write puts on disk. A write
// whose record comes out identical is skipped, because the watcher writes each account's mark on
// every poll.
//
// Records keep fields this module does not know (as JSON), so the game can add one without a change
// here, but never a field named like a password, token or secret, at any depth, and a binding's
// lastTarget keeps only whether the room has a password: the password itself stays in the watch store.
//
// slot_data is cached as one file per seed and slot, outside jsonStore: it can be megabytes, it never
// changes for a seed so it is written once, and a damaged copy is simply deleted and fetched again
// with the next Connect. Seed and slot names come from the AP server, so each path segment is a
// sanitized prefix (only A-Z, a-z, 0-9, _ and -) plus a hash of the full name: no traversal, no drive
// or stream colon, never a dot after a device name (`CON.x`), never exactly a device name because of
// the hash, and two names that sanitize alike stay apart. Slot names fold case, as AP's do.
//
// Under the test runner, as with jsonStore, nothing touches disk unless the env var is set.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const contracts = require('./apMediaContracts.js');
const { createStore } = require('./jsonStore.js');
const logger = require('./logger.js');

const FEATURE = 'Plex Media';
const ROOT = path.join(__dirname, '..');
const PREFIX_MAX = 32;
const HASH_HEX = 12;
const SECRET_FIELD = /password|token|secret/i;
const DISCORD_ID = /^\d{1,32}$/;

const BINDING_FIELDS = new Set([
	'key', 'watchId', 'slot', 'userId', 'boundAt', 'boundBy', 'seedName', 'state', 'stateDetail',
	'pending', 'banked', 'redeemed', 'wildUsed', 'goalSent', 'announce', 'welcomed', 'lastCredit', 'lastTarget', 'heard',
	'itemsSeen', 'held', 'holdUntil', 'holdMs', 'expired', 'armed', 'speedRestore', 'ffUsed', 'rcUsed', 'snackSpent',
	'bought', 'trades', 'told', 'switches', 'own', 'ownNoted', 'ownSeed', 'ownAt', 'leave', 'plexLists',
]);
const SWITCH_NAME = /^[a-z]{1,16}$/;
const SWITCHES_MAX = 16;
const TOLD_MAX = 500;
const TOLD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// A voice or book trap waits for a listen at most 12 hours, and a burst arms at most two at once;
// the cap only keeps a hand-edited file small.
const ARMED_MAX = 20;
const SENDER_MAX = 100;
// The trap name another game gave a trap that came in through TrapLink (apMediaLinks.TRAP_NAME_MAX).
const LINK_NAME_MAX = 60;
const TRAP_KINDS = new Set(Object.keys(contracts.TRAPS));
// What a strict slot has heard of each title, as apMediaCredit.strictLocations keeps it. A key is
// `<kind>|<id>`, and an entry id may be 1,000 characters (apworld/plex_media/entries.py).
const HEARD_RANGES_MAX = 64;
const HEARD_TOTAL_MAX = 4096;
const HEARD_KEY_MAX = 1100;
const HEARD_PAD_MAX = 90000;
const ACCOUNT_FIELDS = new Set(['userId', 'accountId', 'name', 'linkedAt', 'linkedBy', 'consent', 'consentAt']);
const MARK_FIELDS = new Set(['accountId', 'newestViewedAt', 'seen']);
const ARCHIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ARCHIVE_MAX = 20;
// The history keys a record keeps of its account's 7-day window, for the restore's read to skip
// (wave 4, 7.6). A window past it keeps none, and the restore reads from the mark on, as before.
const ARCHIVE_SEEN_MAX = 10000;
const HISTORY_KEY_MAX = 200;
// apMediaCredit.packIds of the whole location band (60,000 ids, 7,500 bytes).
const OWN_MAX = 10000;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const PLAYLIST_ID = /^\d{1,20}$/;
const PLAYLIST_TITLE_MAX = 100;
const PLAYLIST_ERROR_MAX = 40;
const PLAYLIST_SKIP_MAX = 200;

function clone(value) {
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function own(obj, key) {
	return Object.prototype.hasOwnProperty.call(obj, key);
}

function items(value) {
	if (value instanceof Set || Array.isArray(value)) return [...value];
	return [];
}

function idList(value) {
	const out = [];
	const seen = new Set();
	for (const v of items(value)) {
		if (typeof v !== 'number' && typeof v !== 'string') continue;
		const n = Number(v);
		if (v === '' || !Number.isSafeInteger(n) || n <= 0 || seen.has(n)) continue;
		seen.add(n);
		out.push(n);
	}
	return out;
}

function stringList(value) {
	const out = [];
	const seen = new Set();
	for (const v of items(value)) {
		if (typeof v !== 'string' && typeof v !== 'number') continue;
		const s = String(v);
		if (!s || seen.has(s)) continue;
		seen.add(s);
		out.push(s);
	}
	return out;
}

function timeOf(value) {
	if (value === null || value === undefined || value === '') return null;
	const n = Number(value);
	return Number.isFinite(n) && n >= 0 ? n : null;
}

function textOrNull(value) {
	if (value === null || value === undefined) return null;
	const s = String(value);
	return s ? s : null;
}

/**
 * Entry key to [[lo, hi], ...] in ms (a third number, a Plex session's pad, kept when there is one),
 * finite and ascending; anything else is dropped. Titles are kept in stored order, each with at most
 * HEARD_RANGES_MAX ranges, and once HEARD_TOTAL_MAX ranges are held the titles after are dropped.
 */
function heardMap(value) {
	const out = {};
	if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
	let total = 0;
	for (const [key, raw] of Object.entries(value)) {
		if (total >= HEARD_TOTAL_MAX) break;
		if (!key || key.length > HEARD_KEY_MAX || !Array.isArray(raw)) continue;
		const ranges = [];
		for (const range of raw) {
			if (!Array.isArray(range)) continue;
			const lo = Number(range[0]);
			const hi = Number(range[1]);
			if (!(Number.isFinite(lo) && Number.isFinite(hi) && lo >= 0 && hi > lo)) continue;
			const pad = Number(range[2]);
			ranges.push(Number.isFinite(pad) && pad > 0 ? [lo, hi, Math.min(pad, HEARD_PAD_MAX)] : [lo, hi]);
		}
		if (!ranges.length) continue;
		ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
		out[key] = ranges.slice(0, Math.min(HEARD_RANGES_MAX, HEARD_TOTAL_MAX - total));
		total += out[key].length;
	}
	return out;
}

function countOf(value) {
	const n = Number(value);
	return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/** How much of the room's item list the game has acted on, or null before the first inventory. */
function cursorOf(value) {
	if (value === null || value === undefined || value === '') return null;
	const n = Number(value);
	return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** Entry key to the time (ms) its Rights Expired hold ends; at most one per list title. */
function expiredMap(value) {
	const out = {};
	if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
	let n = 0;
	for (const [key, raw] of Object.entries(value)) {
		if (n >= contracts.LIMITS.maxEntries) break;
		const until = Number(raw);
		if (!key || key.length > HEARD_KEY_MAX || !Number.isFinite(until) || until <= 0) continue;
		out[key] = until;
		n += 1;
	}
	return out;
}

/**
 * `untold` keeps a pair `[ms, 0, writtenAt]` while its ms is above 0: strict keeps how far a locked title was
 * played before any line told of it. A pair told or written more than TOLD_TTL_MS before `now` is dropped.
 */
function toldPair(value, now, untold = false) {
	if (!Array.isArray(value)) return null;
	const at = Number(value[0]);
	const toldAt = Number(value[1]);
	if (!Number.isFinite(at) || at < 0 || !Number.isFinite(toldAt) || toldAt < 0) return null;
	const endMs = Number(value[2]);
	if (toldAt > 0 && value.length > 2 && Number.isFinite(endMs) && endMs > at) return now - toldAt > TOLD_TTL_MS ? null : [at, toldAt, endMs];
	if (toldAt > 0) return now - toldAt > TOLD_TTL_MS ? null : [at, toldAt];
	const writtenAt = Number(value[2]);
	if (!untold || !(at > 0) || !(writtenAt > 0) || now - writtenAt > TOLD_TTL_MS) return null;
	return [at, 0, writtenAt];
}

/** The newest time a told title holds, told or written. */
function toldTime(title) {
	return Math.max(...[title.gap, title.locked].filter(Boolean).map((pair) => (pair[1] > 0 ? pair[1] : pair[2])));
}

/** What the slot's lines already told: {titles: {key: {gap?, locked?}}, songsAt, episodesAt}. */
function toldOf(value, now) {
	const out = { titles: {}, songsAt: null, episodesAt: null };
	if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
	const titles = value.titles && typeof value.titles === 'object' && !Array.isArray(value.titles) ? value.titles : {};
	let rows = [];
	for (const [key, raw] of Object.entries(titles)) {
		if (!key || key.length > HEARD_KEY_MAX || !raw || typeof raw !== 'object') continue;
		const title = {};
		const gap = toldPair(raw.gap, now);
		const locked = toldPair(raw.locked, now, true);
		if (gap) title.gap = gap;
		if (locked) title.locked = locked;
		if (!gap && !locked) continue;
		rows.push({ key, title, order: rows.length });
	}
	if (rows.length > TOLD_MAX) {
		rows = rows.sort((a, b) => toldTime(b.title) - toldTime(a.title) || a.order - b.order).slice(0, TOLD_MAX);
		rows.sort((a, b) => a.order - b.order);
	}
	for (const { key, title } of rows) out.titles[key] = title;
	const songsAt = timeOf(value.songsAt);
	out.songsAt = songsAt !== null && now - songsAt <= TOLD_TTL_MS ? songsAt : null;
	out.episodesAt = timeOf(value.episodesAt);
	return out;
}

/** The slot's switches as its player set them: {name: boolean}. */
function switchesOf(value) {
	const out = {};
	if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
	for (const [name, on] of Object.entries(value)) {
		if (Object.keys(out).length >= SWITCHES_MAX) break;
		if (SWITCH_NAME.test(name) && typeof on === 'boolean') out[name] = on;
	}
	return out;
}

/** Traps waiting for the slot's player to listen through the bot: [{kind, at, from, told}], oldest first. */
function armedList(value) {
	const out = [];
	for (const raw of items(value)) {
		if (out.length >= ARMED_MAX) break;
		if (!raw || typeof raw !== 'object' || !TRAP_KINDS.has(raw.kind)) continue;
		const at = Number(raw.at);
		if (!Number.isFinite(at) || at < 0) continue;
		const trap = { kind: raw.kind, at, from: charsOf(raw.from, SENDER_MAX), told: raw.told === true };
		// A trap that came in through TrapLink keeps its mark, or a restart would bounce it back out
		// when it hits, and its lines would lose the name the other game gave it.
		if (raw.linked === true) Object.assign(trap, { linked: true, link: charsOf(raw.link, LINK_NAME_MAX) });
		out.push(trap);
	}
	return out;
}

/** A book speed Slow Motion changed, to put back at `until`: {kind: 'speed', workId, previous, until}, or null. */
function speedRestoreOf(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const workId = value.workId === undefined || value.workId === null ? '' : String(value.workId);
	const previous = Number(value.previous);
	const until = Number(value.until);
	if (!workId || !Number.isFinite(previous) || previous <= 0 || !Number.isFinite(until) || until <= 0) return null;
	return { kind: 'speed', workId, previous, until };
}

/** The slot's own checks as apMediaCredit.packIds wrote them; '' is a known own with nothing in it, null unknown. */
function ownOf(value) {
	return typeof value === 'string' && value.length <= OWN_MAX && BASE64.test(value) ? value : null;
}

/** A polite exit in progress: {at, by, next, titles, checks, said, idle, seed}, or null; seed null is no tag. */
function leaveOf(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const at = Number(value.at);
	if (!Number.isFinite(at) || at <= 0) return null;
	return {
		at,
		by: textOrNull(value.by),
		next: timeOf(value.next) ?? at,
		titles: countOf(value.titles),
		checks: countOf(value.checks),
		said: value.said === true,
		idle: value.idle === true,
		seed: textOrNull(value.seed),
	};
}

function cut(value, max) {
	return typeof value === 'string' && value ? [...value].slice(0, max).join('') : null;
}

/** At most max characters of the text, '' for none, cut between code points so no emoji splits. */
function charsOf(value, max) {
	return [...String(value ?? '')].slice(0, max).join('');
}

/** One Plex playlist the bot keeps, or null for a list that holds no id, no triedAt and no ownCheck. */
function playlistOf(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const raw = typeof value.id === 'string' || typeof value.id === 'number' ? String(value.id) : '';
	const id = PLAYLIST_ID.test(raw) ? raw : null;
	const triedAt = timeOf(value.triedAt);
	const ownCheck = value.ownCheck === true;
	if (id === null && triedAt === null && !ownCheck) return null;
	return { id, count: countOf(value.count), title: cut(value.title, PLAYLIST_TITLE_MAX), triedAt, ownCheck };
}

/** The slot's Plex playlists (I18): {watch, listen, skip, at, error, failures, removing}, or null. */
function plexListsOf(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	return {
		watch: playlistOf(value.watch),
		listen: playlistOf(value.listen),
		skip: idList(value.skip).slice(0, PLAYLIST_SKIP_MAX),
		at: timeOf(value.at),
		error: cut(value.error, PLAYLIST_ERROR_MAX),
		failures: countOf(value.failures),
		removing: value.removing === true,
	};
}

function boughtOf(value) {
	const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
	return { fastForward: countOf(v.fastForward), remoteControl: countOf(v.remoteControl) };
}

// A snowflake is past 2^53: one that went through Number() has lost digits and names somebody else,
// so a number is taken only while it is exact, and one that is not throws rather than bind or read
// the wrong person.
function discordId(value) {
	if (typeof value === 'number' && !Number.isSafeInteger(value)) {
		throw new TypeError(`A Discord user id must be a string of digits; the number ${value} cannot hold one exactly.`);
	}
	if (typeof value !== 'string' && typeof value !== 'number') return null;
	const s = String(value).trim();
	return DISCORD_ID.test(s) ? s : null;
}

function stripSecrets(value) {
	if (Array.isArray(value)) return value.map(stripSecrets);
	if (!value || typeof value !== 'object') return value;
	const out = {};
	for (const [k, v] of Object.entries(value)) if (!SECRET_FIELD.test(k)) out[k] = stripSecrets(v);
	return out;
}

/** A JSON copy with every field named like a password, token or secret dropped, at any depth. */
function withoutSecrets(value) {
	return stripSecrets(clone(value));
}

/** Unknown fields, JSON-cloned so memory holds what a restart would read back, secrets left out. */
function extras(input, known) {
	const out = {};
	for (const [k, v] of Object.entries(input)) {
		if (known.has(k) || SECRET_FIELD.test(k) || v === undefined) continue;
		out[k] = withoutSecrets(v);
	}
	return out;
}

// An undefined field is one not given, as it is for unknown fields above. Spread in as it is, it
// would reach the shaper as "no value" and take the default: `{banked: next.banked}` with nothing
// new would empty the banked checks, hand back spent Wild Tickets or revoke a consent.
function given(fields) {
	if (fields === null || fields === undefined) return {};
	if (typeof fields !== 'object' || Array.isArray(fields)) throw new TypeError('A patch must be an object of fields.');
	return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
}

/**
 * The binding key: `<watchId>::<slot, trimmed and lower-cased>`. AP slot names are unique per seed
 * regardless of case, so two spellings of one slot share a binding.
 * @returns {string|null} null when the watch id or the slot is unusable
 */
function bindingKey(watchId, slot) {
	if (watchId === null || watchId === undefined || watchId === '') return null;
	const watch = Number(watchId);
	if (!Number.isSafeInteger(watch) || watch < 0) return null;
	const name = typeof slot === 'string' ? slot.trim() : '';
	return name ? `${watch}::${name.toLowerCase()}` : null;
}

/**
 * One cache path segment for a name from the AP server (see the header).
 * @returns {string|null} null for an empty name
 */
function safeSegment(name) {
	const raw = typeof name === 'string' || typeof name === 'number' ? String(name) : '';
	if (!raw) return null;
	const hash = crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, HASH_HEX);
	const prefix = raw
		.normalize('NFKC')
		.replace(/[^A-Za-z0-9_-]+/g, '_')
		.replace(/_+/g, '_')
		.replace(/^[_-]+|[_-]+$/g, '')
		.slice(0, PREFIX_MAX)
		.replace(/[_-]+$/, '');
	return `${prefix || 'x'}-${hash}`;
}

function shapeBinding(input, now) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError('A Plex Media binding must be an object.');
	}
	const key = bindingKey(input.watchId, input.slot);
	if (!key) throw new TypeError('A Plex Media binding needs a watch id (0 or more) and a slot name.');
	const userId = discordId(input.userId);
	if (!userId) throw new TypeError('A Plex Media binding needs the Discord user id it belongs to.');
	const state = input.state === undefined || input.state === null ? 'active' : input.state;
	if (!contracts.BINDING_STATES.includes(state)) {
		throw new TypeError(`A binding's state must be one of ${contracts.BINDING_STATES.join(', ')}, not ${JSON.stringify(state)}.`);
	}
	const wildUsed = Number(input.wildUsed);
	const credit = input.lastCredit && typeof input.lastCredit === 'object'
		? { at: timeOf(input.lastCredit.at), title: String(input.lastCredit.title ?? '') }
		: null;
	const target = input.lastTarget && typeof input.lastTarget === 'object'
		? { target: withoutSecrets(input.lastTarget.target) ?? null, hasPassword: !!input.lastTarget.hasPassword }
		: null;
	return {
		key,
		watchId: Number(input.watchId),
		slot: input.slot.trim(),
		userId,
		boundAt: timeOf(input.boundAt) ?? now(),
		boundBy: textOrNull(input.boundBy),
		seedName: textOrNull(input.seedName),
		state,
		stateDetail: input.stateDetail === undefined ? null : withoutSecrets(input.stateDetail),
		pending: idList(input.pending),
		banked: idList(input.banked),
		redeemed: stringList(input.redeemed),
		wildUsed: Number.isSafeInteger(wildUsed) && wildUsed > 0 ? wildUsed : 0,
		goalSent: input.goalSent === true,
		announce: input.announce !== false,
		welcomed: input.welcomed === true,
		lastCredit: credit,
		lastTarget: target,
		heard: heardMap(input.heard),
		itemsSeen: cursorOf(input.itemsSeen),
		held: idList(input.held),
		holdUntil: timeOf(input.holdUntil),
		holdMs: countOf(input.holdMs),
		expired: expiredMap(input.expired),
		armed: armedList(input.armed),
		speedRestore: speedRestoreOf(input.speedRestore),
		ffUsed: countOf(input.ffUsed),
		rcUsed: countOf(input.rcUsed),
		snackSpent: countOf(input.snackSpent),
		bought: boughtOf(input.bought),
		trades: countOf(input.trades),
		told: toldOf(input.told, now()),
		switches: switchesOf(input.switches),
		own: ownOf(input.own),
		ownNoted: idList(input.ownNoted),
		// The seed own was seeded on and the lastCredit.at it is in step with; null is no tag. Code
		// that keeps no own (a rollback) changes neither, so the game finds such an own out of date.
		ownSeed: textOrNull(input.ownSeed),
		ownAt: timeOf(input.ownAt),
		leave: leaveOf(input.leave),
		plexLists: plexListsOf(input.plexLists),
		...extras(input, BINDING_FIELDS),
	};
}

function shapeAccount(input, now) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError('A Plex account link must be an object.');
	}
	const accountId = Number(input.accountId);
	if (!Number.isSafeInteger(accountId) || accountId <= 0) {
		throw new TypeError('A Plex account link needs the Plex account id (a whole number, 1 for the owner).');
	}
	const consent = input.consent === undefined || input.consent === null ? 'pending' : input.consent;
	if (!contracts.CONSENT_STATES.includes(consent)) {
		throw new TypeError(`Consent must be one of ${contracts.CONSENT_STATES.join(', ')}, not ${JSON.stringify(consent)}.`);
	}
	return {
		accountId,
		name: contracts.sanitizeText(input.name),
		linkedAt: timeOf(input.linkedAt) ?? now(),
		linkedBy: textOrNull(input.linkedBy),
		consent,
		consentAt: consent === 'granted' ? (timeOf(input.consentAt) ?? now()) : null,
		...extras(input, ACCOUNT_FIELDS),
	};
}

function shapeMark(input) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError('A history mark must be an object.');
	}
	const newest = Number(input.newestViewedAt);
	return {
		newestViewedAt: Number.isFinite(newest) && newest > 0 ? newest : 0,
		seen: stringList(input.seen),
		...extras(input, MARK_FIELDS),
	};
}

function accountKey(accountId) {
	if (accountId === null || accountId === undefined || accountId === '') return null;
	const n = Number(accountId);
	return Number.isSafeInteger(n) && n > 0 ? String(n) : null;
}

/**
 * A kept record's key: `<seedName>::<slot, trimmed and lower-cased>::<Discord user id>`. The watch
 * is not part of it, so a relink through another watch of the same room finds the record.
 * @returns {string|null} null when a part is unusable
 */
function archiveKey(seedName, slot, userId) {
	const seed = typeof seedName === 'string' ? seedName : '';
	const name = typeof slot === 'string' ? slot.trim().toLowerCase() : '';
	const user = discordId(userId);
	return seed && name && user ? `${seed}::${name}::${user}` : null;
}

/**
 * The progress an unlink kept, for the slot's next link on the same seed. lastTarget goes: it
 * names the room, and the record outlives the link that knew it. creditedToS is the last second of
 * Plex history the binding had been credited through, or null when none had reached it.
 */
function shapeArchive(input, now) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError('A kept progress record must be an object.');
	}
	const key = archiveKey(input.seedName, input.slot, input.userId);
	if (!key) throw new TypeError('A kept progress record needs a seed name, a slot name and the Discord user id it belongs to.');
	const watchId = Number(input.watchId);
	if (input.watchId === null || input.watchId === undefined || input.watchId === '' || !Number.isSafeInteger(watchId) || watchId < 0) {
		throw new TypeError('A kept progress record needs the watch id (0 or more) it was linked on.');
	}
	if (!input.binding || typeof input.binding !== 'object' || Array.isArray(input.binding)) {
		throw new TypeError('A kept progress record needs the binding it kept.');
	}
	return {
		key,
		seedName: input.seedName,
		slot: input.slot.trim(),
		userId: discordId(input.userId),
		watchId,
		archivedAt: timeOf(input.archivedAt) ?? now(),
		creditedToS: timeOf(input.creditedToS),
		seenKeys: seenKeysOf(input.seenKeys),
		binding: shapeBinding({ ...input.binding, lastTarget: null }, now),
	};
}

/** A record's history keys: strings of at most HISTORY_KEY_MAX, deduped; null for none or past the cap. */
function seenKeysOf(value) {
	if (!Array.isArray(value) || value.length > ARCHIVE_SEEN_MAX) return null;
	return stringList(value).filter((key) => key.length <= HISTORY_KEY_MAX);
}

/** Repairs records on read and drops the ones nothing could use, so a hand edit cannot wedge a lookup. */
function migrator(shape, keyOf, label) {
	return (raw) => {
		const out = Object.create(null);
		for (const [k, rec] of Object.entries(raw)) {
			try {
				const shaped = shape(rec, k);
				out[keyOf(shaped, k)] = shaped;
			} catch (err) {
				logger.warn(`${FEATURE}: dropped an unusable ${label} record (${err.message}).`);
			}
		}
		return out;
	};
}

function createRecords(store) {
	function data() {
		return store.load();
	}

	function read(key) {
		const all = data();
		return key !== null && own(all, key) ? clone(all[key]) : null;
	}

	function write(key, record) {
		const all = data();
		if (!own(all, key) || JSON.stringify(all[key]) !== JSON.stringify(record)) {
			all[key] = record;
			store.persist();
		}
		return clone(record);
	}

	function drop(key) {
		const all = data();
		if (key === null || !own(all, key)) return null;
		const was = all[key];
		delete all[key];
		store.persist();
		return clone(was);
	}

	function values() {
		const all = data();
		return Object.keys(all).map((k) => clone(all[k]));
	}

	return { data, read, write, drop, values };
}

function createCache({ dir, memoryOnly }) {
	const memory = new Map();
	let failed = false;

	function locate(seed, slot) {
		const seedPart = safeSegment(seed);
		const slotPart = safeSegment(typeof slot === 'string' ? slot.trim().toLowerCase() : slot);
		if (!seedPart || !slotPart) return null;
		const seedDir = path.join(dir, seedPart);
		return { memKey: `${seedPart}/${slotPart}`, seedPart, seedDir, file: path.join(seedDir, `${slotPart}.json`) };
	}

	function usable(value) {
		return !!value && typeof value === 'object' && !Array.isArray(value)
			&& value.game === contracts.GAME && Array.isArray(value.entries);
	}

	// Parsed, not just found: a Connect that says the slot_data is held gets none on that connection,
	// so a damaged copy noticed only after Connected would leave the binding with no index until
	// something reconnected it. The parse is the one Connected would make, kept for the read after.
	function has(seed, slot) {
		const at = locate(seed, slot);
		if (!at) return false;
		if (memory.has(at.memKey)) return true;
		return !memoryOnly && read(seed, slot) !== null;
	}

	function read(seed, slot) {
		const at = locate(seed, slot);
		if (!at) return null;
		if (memory.has(at.memKey)) return memory.get(at.memKey);
		if (memoryOnly) return null;
		let text;
		try {
			text = fs.readFileSync(at.file, 'utf8');
		} catch (err) {
			if (err.code !== 'ENOENT') logger.warn(`${FEATURE}: could not read cached slot_data ${at.file}: ${err.message}`);
			return null;
		}
		let parsed = null;
		try {
			parsed = JSON.parse(text);
		} catch (_) {
			parsed = null;
		}
		if (!usable(parsed)) {
			logger.warn(`${FEATURE}: cached slot_data ${at.file} is unusable; removed so the next connect fetches it again.`);
			try {
				fs.rmSync(at.file, { force: true });
			} catch (_) {}
			return null;
		}
		memory.set(at.memKey, parsed);
		return parsed;
	}

	function write(seed, slot, slotData) {
		const at = locate(seed, slot);
		if (!at || !usable(slotData)) return false;
		memory.set(at.memKey, slotData);
		if (memoryOnly || fs.existsSync(at.file)) return true;
		const tmp = `${at.file}.tmp`;
		try {
			fs.mkdirSync(at.seedDir, { recursive: true });
			fs.writeFileSync(tmp, JSON.stringify(slotData));
			fs.renameSync(tmp, at.file);
			failed = false;
			return true;
		} catch (err) {
			failed = true;
			logger.warn(`${FEATURE}: could not cache slot_data in ${at.file}: ${err.message}`);
			try {
				fs.rmSync(tmp, { force: true });
			} catch (_) {}
			return false;
		}
	}

	function drop(seed, slot) {
		const at = locate(seed, slot);
		if (!at) return false;
		const held = memory.delete(at.memKey);
		if (memoryOnly) return held;
		const there = fs.existsSync(at.file);
		try {
			fs.rmSync(at.file, { force: true });
		} catch (err) {
			logger.warn(`${FEATURE}: could not remove cached slot_data ${at.file}: ${err.message}`);
		}
		return held || there;
	}

	function dropSeed(seed) {
		const seedPart = safeSegment(seed);
		if (!seedPart) return false;
		let held = false;
		for (const k of [...memory.keys()]) {
			if (k.startsWith(`${seedPart}/`)) {
				memory.delete(k);
				held = true;
			}
		}
		if (memoryOnly) return held;
		const seedDir = path.join(dir, seedPart);
		const there = fs.existsSync(seedDir);
		try {
			fs.rmSync(seedDir, { recursive: true, force: true });
		} catch (err) {
			logger.warn(`${FEATURE}: could not remove the slot_data cache ${seedDir}: ${err.message}`);
		}
		return held || there;
	}

	function reset() {
		memory.clear();
		failed = false;
	}

	return {
		dir,
		memoryOnly,
		has,
		read,
		write,
		drop,
		dropSeed,
		fileFor: (seed, slot) => (locate(seed, slot) || {}).file || null,
		healthy: () => !failed,
		reset,
	};
}

/**
 * A full set of Plex Media stores. Env vars are read now, so a test sets them before calling.
 * @param {{now?: () => number}} [options] clock for boundAt, linkedAt, consentAt and the `.bak` interval
 */
function createApMediaStore({ now = Date.now } = {}) {
	const slotsStore = createStore({
		envVar: contracts.STORES.slots.env,
		defaultPath: path.join(ROOT, contracts.STORES.slots.file),
		key: 'bindings',
		shape: 'object',
		label: 'slot binding',
		feature: FEATURE,
		nullPrototype: true,
		pretty: false,
		durable: true,
		now,
		migrate: migrator((rec) => shapeBinding(rec, now), (shaped) => shaped.key, 'slot binding'),
	});
	const accountsStore = createStore({
		envVar: contracts.STORES.accounts.env,
		defaultPath: path.join(ROOT, contracts.STORES.accounts.file),
		key: 'accounts',
		shape: 'object',
		label: 'account link',
		feature: FEATURE,
		nullPrototype: true,
		durable: true,
		now,
		migrate: migrator((rec, k) => {
			if (!discordId(k)) throw new TypeError(`${JSON.stringify(k)} is not a Discord user id`);
			return shapeAccount(rec, now);
		}, (shaped, k) => discordId(k), 'account link'),
	});
	const marksStore = createStore({
		envVar: contracts.STORES.marks.env,
		defaultPath: path.join(ROOT, contracts.STORES.marks.file),
		key: 'marks',
		shape: 'object',
		label: 'history mark',
		feature: FEATURE,
		nullPrototype: true,
		pretty: false,
		migrate: migrator((rec, k) => {
			if (!accountKey(k)) throw new TypeError(`${JSON.stringify(k)} is not a Plex account id`);
			return shapeMark(rec);
		}, (shaped, k) => accountKey(k), 'history mark'),
	});
	const archiveStore = createStore({
		envVar: contracts.STORES.archive.env,
		defaultPath: path.join(ROOT, contracts.STORES.archive.file),
		key: 'archive',
		shape: 'object',
		label: 'kept progress record',
		feature: FEATURE,
		nullPrototype: true,
		pretty: false,
		durable: true,
		now,
		migrate: migrator((rec) => shapeArchive(rec, now), (shaped) => shaped.key, 'kept progress'),
	});

	const cacheEnv = process.env[contracts.STORES.cache.env];
	const cache = createCache({
		dir: cacheEnv || path.join(ROOT, contracts.STORES.cache.dir),
		memoryOnly: !!process.env.NODE_TEST_CONTEXT && !cacheEnv,
	});

	const slotRecords = createRecords(slotsStore);
	const accountRecords = createRecords(accountsStore);
	const markRecords = createRecords(marksStore);
	const archiveRecords = createRecords(archiveStore);

	function releaseSeed(seedName) {
		if (!seedName) return;
		const all = slotRecords.data();
		for (const k of Object.keys(all)) if (all[k].seedName === seedName) return;
		cache.dropSeed(seedName);
	}

	const bindings = {
		list: () => slotRecords.values(),
		get: (key) => slotRecords.read(typeof key === 'string' ? key : null),
		find: (watchId, slot) => slotRecords.read(bindingKey(watchId, slot)),
		put(binding) {
			const shaped = shapeBinding(binding, now);
			const was = slotRecords.read(shaped.key);
			const out = slotRecords.write(shaped.key, shaped);
			if (was && was.seedName !== shaped.seedName) releaseSeed(was.seedName);
			return out;
		},
		patch(key, fields) {
			const changes = given(fields);
			const was = slotRecords.read(typeof key === 'string' ? key : null);
			if (!was) return null;
			const shaped = shapeBinding({ ...was, ...changes }, now);
			if (shaped.key !== was.key) throw new TypeError("A patch cannot move a binding to another watch or slot; remove it and put a new one.");
			const out = slotRecords.write(was.key, shaped);
			if (was.seedName !== shaped.seedName) releaseSeed(was.seedName);
			return out;
		},
		remove(key) {
			const was = slotRecords.drop(typeof key === 'string' ? key : null);
			if (was) releaseSeed(was.seedName);
			return was;
		},
		file: slotsStore.file,
		healthy: slotsStore.healthy,
	};

	const withUser = (userId, record) => (record ? { userId, ...record } : null);
	const accounts = {
		get(userId) {
			const key = discordId(userId);
			return withUser(key, accountRecords.read(key));
		},
		set(userId, record) {
			const key = discordId(userId);
			if (!key) throw new TypeError('A Plex account link is keyed by a Discord user id.');
			return withUser(key, accountRecords.write(key, shapeAccount(record, now)));
		},
		patch(userId, fields) {
			const changes = given(fields);
			const key = discordId(userId);
			const was = accountRecords.read(key);
			if (!was) return null;
			return withUser(key, accountRecords.write(key, shapeAccount({ ...was, ...changes }, now)));
		},
		remove(userId) {
			const key = discordId(userId);
			return withUser(key, accountRecords.drop(key));
		},
		list() {
			const all = accountRecords.data();
			return Object.keys(all).map((k) => withUser(k, clone(all[k])));
		},
		file: accountsStore.file,
		healthy: accountsStore.healthy,
	};

	const marks = {
		get: (accountId) => markRecords.read(accountKey(accountId)),
		set(accountId, mark) {
			const key = accountKey(accountId);
			if (!key) throw new TypeError('A history mark is keyed by a Plex account id (a whole number, 1 for the owner).');
			return markRecords.write(key, shapeMark(mark));
		},
		remove: (accountId) => markRecords.drop(accountKey(accountId)),
		list() {
			const all = markRecords.data();
			return Object.keys(all).map((k) => ({ accountId: Number(k), ...clone(all[k]) }));
		},
		file: marksStore.file,
		healthy: marksStore.healthy,
	};

	const expired = (record) => now() - record.archivedAt > ARCHIVE_TTL_MS;
	const archive = {
		get(seedName, slot, userId) {
			const record = archiveRecords.read(archiveKey(seedName, slot, userId));
			return record && !expired(record) ? record : null;
		},
		/**
		 * Keeps one record, replacing the same seed, slot and user's older one, after dropping the
		 * expired records and the oldest past ARCHIVE_MAX. A put that answers false leaves memory as it
		 * found it.
		 * @returns {boolean} whether it is now safe on disk (always true in the test runner's memory mode)
		 */
		put(record) {
			const shaped = shapeArchive(record, now);
			const all = archiveRecords.data();
			const before = Object.entries(all);
			for (const k of Object.keys(all)) if (k === shaped.key || expired(all[k])) delete all[k];
			const oldest = Object.keys(all).sort((a, b) => all[a].archivedAt - all[b].archivedAt);
			for (const k of oldest.slice(0, Math.max(0, oldest.length - ARCHIVE_MAX + 1))) delete all[k];
			all[shaped.key] = shaped;
			if (archiveStore.persist()) return true;
			// The next write that works saves the whole cache, and would save this put's pruning.
			for (const k of Object.keys(all)) delete all[k];
			for (const [k, rec] of before) all[k] = rec;
			return false;
		},
		remove: (seedName, slot, userId) => archiveRecords.drop(archiveKey(seedName, slot, userId)),
		list: () => archiveRecords.values().filter((record) => !expired(record)),
		ttlMs: ARCHIVE_TTL_MS,
		seenMax: ARCHIVE_SEEN_MAX,
		file: archiveStore.file,
		healthy: archiveStore.healthy,
	};

	function health() {
		return {
			bindings: slotsStore.healthy(),
			accounts: accountsStore.healthy(),
			marks: marksStore.healthy(),
			cache: cache.healthy(),
			archive: archiveStore.healthy(),
		};
	}

	/** Test seam: forget everything held in memory so the next read comes off disk. */
	function reset() {
		slotsStore.reset();
		accountsStore.reset();
		marksStore.reset();
		archiveStore.reset();
		cache.reset();
	}

	return {
		bindings,
		accounts,
		marks,
		archive,
		cache,
		health,
		healthy: () => Object.values(health()).every(Boolean),
		reset,
	};
}

const shared = createApMediaStore();

module.exports = {
	...shared,
	createApMediaStore,
	bindingKey,
	safeSegment,
	ARCHIVE_TTL_MS,
	ARCHIVE_MAX,
	ARCHIVE_SEEN_MAX,
};
