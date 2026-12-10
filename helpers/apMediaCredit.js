// helpers/apMediaCredit.js
// Pure credit logic for Plex Media slots: what a play of something earns, what is unlocked, what is done.
//
// Every location id comes from slot_data; nothing here derives one (see apMediaContracts.js).
//
// locationsFor dispatches on the hit's role, never on the event's source. Voice, Plex history and
// manual credit all report one album track as a 'complete', and treating that as the album's
// completion credited every track and checkpoint after one song.
//
// Spans arrive relative to whatever was playing: a Plexamp session's viewOffset is inside one track
// or one book part. Track and part spans are moved onto the entry's timeline before checkpoints are
// compared, or a book's part 5 would earn the checkpoints of its first half hour.
//
// Every boundary is (from, to]: a checkpoint on the seam between two tracks belongs to the track
// that ends there, and a span that stops exactly on a checkpoint earns it.
//
// One ratingKey can sit in several entries (a playlist track that is also on a listed album), and an
// album position can have twin copies on other drives (`alt`), so lookups return arrays and one play
// credits every entry that holds it.
//
// World 0.4.1's Book Progress opens an audiobook in stages. Each checkpoint's stage is read from its
// slot_data row and never worked out from the book's length, so the bot opens exactly what the
// world's rules put in logic.

const contracts = require('./apMediaContracts.js');

const MS_PER_MINUTE = 60000;
const MS_PER_HOUR = 3600000;
// Where the location id sits in a slot_data track tuple: album [rk, index, title, d, partId, loc],
// mix [rk, index, title, d, partId, artist, loc].
const TRACK_LOC = Object.freeze({ album: 5, mix: 6 });
const SUB_ROLE = Object.freeze({ album: 'track', mix: 'track', book: 'part' });

const derivedByEntry = new WeakMap();

function list(value) {
	return Array.isArray(value) ? value : [];
}

/** A positive safe integer id, or null. Ids reach here as numbers, numeric strings or null. */
function idOf(value) {
	if (typeof value !== 'number' && typeof value !== 'string') return null;
	if (value === '') return null;
	const n = Number(value);
	return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function msOf(value) {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? n : 0;
}

function clamp(value, low, high) {
	return Math.min(Math.max(value, low), high);
}

function stepOf(entry) {
	const s = Number(entry && entry.s);
	return Number.isSafeInteger(s) && s >= 1 ? s : 1;
}

/**
 * The key byTitle uses for one side of "artist|track". The bot's queue carries raw Plex strings
 * while slot_data's went through sanitizeText, so that runs first and both converge. Punctuation,
 * symbols and invisible format characters are dropped rather than spaced, so `Don't` with either
 * apostrophe meets `Dont`.
 * @param {*} value
 * @returns {string}
 */
function normTitle(value) {
	return contracts.sanitizeText(value)
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[\p{P}\p{S}\p{Cf}]+/gu, '')
		.replace(/\s+/gu, ' ')
		.trim();
}

// normTitle keeps marks, so an emoji's variation selector (U+FE0F) outlives the emoji itself.
const MEANINGFUL = /[\p{L}\p{N}]/u;

/**
 * The byTitle key for a track, or null when either side keeps no letter or digit once normalised
 * (a title made only of punctuation or emoji would otherwise match every other one).
 * @returns {string|null}
 */
function titleKey(artist, title) {
	const a = normTitle(artist);
	const t = normTitle(title);
	return MEANINGFUL.test(a) && MEANINGFUL.test(t) ? `${a}|${t}` : null;
}

function buildDerived(entry) {
	const kind = entry.k;
	const spans = [];
	const main = [];
	let durationMs = 0;
	if (kind === 'album' || kind === 'mix') {
		for (const tuple of list(entry.tr)) {
			const t = Array.isArray(tuple) ? tuple : [];
			const d = msOf(t[3]);
			const loc = idOf(t[TRACK_LOC[kind]]);
			spans.push({
				startMs: durationMs,
				endMs: durationMs + d,
				loc,
				rk: idOf(t[0]),
				index: Number(t[1]),
				pid: idOf(t[4]),
				title: t[2],
				artist: kind === 'mix' ? t[5] : entry.ar,
			});
			if (loc !== null) main.push(loc);
			durationMs += d;
		}
	} else if (kind === 'book') {
		for (const tuple of list(entry.pa)) {
			const p = Array.isArray(tuple) ? tuple : [];
			const d = msOf(p[2]);
			spans.push({ startMs: durationMs, endMs: durationMs + d, loc: null, rk: idOf(p[0]), pid: idOf(p[1]) });
			durationMs += d;
		}
		const finish = idOf(entry.f);
		if (finish !== null) main.push(finish);
	} else if (kind === 'movie' || kind === 'episode') {
		durationMs = msOf(entry.d);
		// A book's `w` is its work id; only a movie's or an episode's is the watch location.
		const watch = idOf(entry.w);
		if (watch !== null) main.push(watch);
	}
	const checkpoints = [];
	for (const pair of list(entry.cp)) {
		if (!Array.isArray(pair)) continue;
		const minute = Number(pair[0]);
		const id = idOf(pair[1]);
		if (!Number.isFinite(minute) || minute <= 0 || id === null) continue;
		const cp = { minute, atMs: minute * MS_PER_MINUTE, id };
		if (Number.isSafeInteger(pair[2]) && pair[2] >= 1) cp.stage = pair[2];
		checkpoints.push(cp);
	}
	checkpoints.sort((a, b) => a.atMs - b.atMs);
	const role = SUB_ROLE[kind] || null;
	const whole = Object.freeze({ entry, role: 'whole', index: 0, startMs: 0, endMs: durationMs });
	const positions = role
		? spans.map((s, i) => Object.freeze({ entry, role, index: i + 1, startMs: s.startMs, endMs: s.endMs }))
		: [];
	return { kind, durationMs, spans, main, checkpoints, whole, positions };
}

function derive(entry) {
	let info = derivedByEntry.get(entry);
	if (!info) {
		info = buildDerived(entry);
		derivedByEntry.set(entry, info);
	}
	return info;
}

/**
 * The hit that stands for a whole entry: what a movie or episode play, a finished bookmark (by
 * work id) or a manual credit of a title resolves to.
 * @param {object} entry a slot_data entry
 * @returns {{entry: object, role: 'whole', index: 0, startMs: 0, endMs: number}|null}
 */
function wholeHit(entry) {
	return entry && typeof entry === 'object' ? derive(entry).whole : null;
}

/**
 * The slot's location ids for one entry: main (watch, finish, or every track location that is
 * not null, in play order) and checkpoints (ascending).
 * @returns {{main: number[], checkpoints: Array<{minute: number, atMs: number, id: number}>, durationMs: number}}
 */
function entryLocations(entry) {
	const info = derive(entry);
	return { main: info.main.slice(), checkpoints: info.checkpoints.map((cp) => ({ ...cp })), durationMs: info.durationMs };
}

/**
 * One hit per track of an album or playlist part (a book's per part), in tr order. hitsFor by a
 * track's ratingKey cannot stand in: it hands back the hits of every entry that holds the key.
 * @returns {object[]} a new array of the entry's frozen hits; empty for a movie or an episode
 */
function trackHits(entry) {
	return entry && typeof entry === 'object' ? derive(entry).positions.slice() : [];
}

function push(map, key, value) {
	const was = map.get(key);
	if (!was) map.set(key, [value]);
	else if (!was.includes(value)) was.push(value);
}

function choice(value, values, fallback) {
	if (Number.isInteger(value) && value >= 0 && value < values.length) return values[value];
	return values.includes(value) ? value : fallback;
}

// World 0.5.0's plex_control values, kept here so this reader works before the contracts list them.
const PLEX_CONTROL = Object.freeze(['off', 'pause_and_seek', 'also_stop']);
const GRACE_DEFAULT_MS = 10 * 60000;

function flag(value) {
	return value === true || value === 1;
}

function given(value) {
	return value !== undefined && value !== null;
}

/**
 * DeathLink, TrapLink and Plex control as the seed set them (world 0.5.0). An older seed has none of
 * the keys: present false, and the per-slot switches then read their default rather than the seed.
 */
function linksOf(slotData) {
	const grace = Number(slotData.death_link_grace);
	const minutes = given(slotData.death_link_grace) && Number.isFinite(grace) ? Math.min(60, Math.max(1, Math.round(grace))) : null;
	return {
		present: given(slotData.death_link) || given(slotData.trap_link) || given(slotData.plex_control),
		deathLink: flag(slotData.death_link),
		graceMs: minutes === null ? GRACE_DEFAULT_MS : minutes * 60000,
		trapLink: flag(slotData.trap_link),
		plexControl: choice(slotData.plex_control, PLEX_CONTROL, 'off'),
	};
}

function secondsToMs(value) {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? n * 1000 : 0;
}

function objectOf(value) {
	return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function wholeOf(value, min = 0) {
	const n = Number(value);
	return Number.isSafeInteger(n) && n >= min ? n : null;
}

/**
 * The slot's item ids: Popcorn and Wild Tickets (the contracts' ids when slot_data names none, as
 * every seed has them), and what world 0.3.0 added. A seed without snacks, useful or traps in its
 * items has none of those: their ids are never guessed, so a 0.2.0 seed keeps counting as it did.
 * @param {object} items slot_data's `items`, or an index's own
 * @returns {{popcorn: number, wildTicket: number, snacks: Set<number>, fastForward: number|null,
 *   remoteControl: number|null, traps: Map<number, string>}} snacks holds Popcorn too; traps maps an
 *   id to its contracts.TRAPS key
 */
function itemIds(items) {
	const raw = objectOf(items) || {};
	if (raw.snacks instanceof Set && raw.traps instanceof Map) return raw;
	const popcorn = idOf(raw.popcorn) ?? contracts.IDS.popcorn;
	const snacks = new Set([popcorn]);
	for (const id of Object.values(objectOf(raw.snacks) || {})) {
		const n = idOf(id);
		if (n !== null) snacks.add(n);
	}
	const useful = objectOf(raw.useful) || {};
	const traps = new Map();
	for (const [key, id] of Object.entries(objectOf(raw.traps) || {})) {
		const n = idOf(id);
		if (n !== null && Object.prototype.hasOwnProperty.call(contracts.TRAPS, key)) traps.set(n, key);
	}
	return {
		popcorn,
		wildTicket: idOf(raw.wild_ticket ?? raw.wildTicket) ?? contracts.IDS.wildTicket,
		snacks,
		fastForward: idOf(useful.fast_forward ?? useful.fastForward),
		remoteControl: idOf(useful.remote_control ?? useful.remoteControl),
		traps,
	};
}

/** slot_data's snack_bar as {trades, price}, or null for a seed without one. */
function snackBarOf(value) {
	const bar = objectOf(value);
	if (!bar) return null;
	const trades = wholeOf(bar.trades);
	const price = wholeOf(bar.price, 1);
	return trades === null || price === null ? null : { trades, price };
}

// book_progress_stages' range in world 0.4.1, kept here so this reader works before the contracts list it.
const STAGES_MIN = 2;
const STAGES_MAX = 20;

/**
 * slot_data's book_progress (world 0.4.1) as `{stages, item, known, why}`, or null for a seed without
 * one. known is true only for a stage count in the option's range and an item id the seed uses for
 * nothing else: a block read wrong would open stages the seed has not, so one that fails keeps every
 * audiobook check past the first stage banked, and why names the first part that failed.
 * @param {*} value slot_data's book_progress
 * @param {object} items itemIds()
 * @param {Set<number>} unitIds every unit id the seed names
 * @param {(value: *) => string} quote the value as a refusal quotes it
 */
function bookProgressOf(value, items, unitIds, quote) {
	if (value === undefined || value === null) return null;
	const block = objectOf(value) || {};
	const { stages, item } = block;
	const goodStages = Number.isSafeInteger(stages) && stages >= STAGES_MIN && stages <= STAGES_MAX;
	const otherId = (id) => id === items.wildTicket || items.snacks.has(id) || id === items.fastForward
		|| id === items.remoteControl || items.traps.has(id) || unitIds.has(id);
	const goodItem = Number.isSafeInteger(item) && item > 0 && !otherId(item);
	let why = null;
	if (!goodStages) why = `stages ${quote(stages)}`;
	else if (!goodItem) why = `item ${quote(item)}`;
	return {
		stages: Number.isSafeInteger(stages) ? stages : null,
		item: Number.isSafeInteger(item) && item > 0 ? item : null,
		known: why === null,
		why,
	};
}

/** slot_data's pool (what the slot's own items are), or null for a seed without one. */
function poolOf(value) {
	const pool = objectOf(value);
	if (!pool) return null;
	const traps = {};
	for (const key of Object.keys(contracts.TRAPS)) traps[key] = wholeOf((objectOf(pool.traps) || {})[key]) || 0;
	return {
		snacks: wholeOf(pool.snacks) || 0,
		traps,
		fastForwards: wholeOf(pool.fast_forwards) || 0,
		remoteControls: wholeOf(pool.remote_controls) || 0,
		wildTickets: wholeOf(pool.wild_tickets) || 0,
	};
}

/**
 * Lookups for one slot's slot_data (schema 1).
 * @param {object} slotData
 * @returns {object} see the module's apiNotes; Maps hold arrays of frozen Hit objects
 * @throws {TypeError} when slotData is not Plex Media slot_data of schema 1, or its generated_at
 *   is not a positive number of unix seconds
 */
function indexSlot(slotData) {
	if (!slotData || typeof slotData !== 'object' || Array.isArray(slotData)) {
		throw new TypeError('Plex Media slot_data must be an object.');
	}
	// Quoted short: the message reaches a refusal notice, and a room server can send any value here.
	const quote = (value) => (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean'
		? String(value)
		: JSON.stringify(String(value).slice(0, 40)));
	if (slotData.game !== undefined && slotData.game !== contracts.GAME) {
		throw new TypeError(`slot_data is for ${quote(slotData.game)}, not ${contracts.GAME}.`);
	}
	if (Number(slotData.schema) !== contracts.SLOT_DATA_SCHEMA) {
		throw new TypeError(`slot_data schema ${quote(slotData.schema)} is not the ${contracts.SLOT_DATA_SCHEMA} this bot reads.`);
	}
	if (!Array.isArray(slotData.entries)) throw new TypeError('slot_data has no entries list.');
	// Credit counts only from the seed's generation (SPEC 1, 4.9). Any older floor would credit
	// what was watched before the game existed: created_at, the YAML's build time, can be weeks early.
	const generatedAt = slotData.generated_at;
	if (typeof generatedAt !== 'number' || !Number.isFinite(generatedAt) || generatedAt <= 0) {
		throw new TypeError('slot_data has no generated_at.');
	}

	const kinds = new Set(contracts.KINDS);
	const entries = slotData.entries.filter((e) => e && typeof e === 'object' && kinds.has(e.k));
	const byKey = new Map();
	const byRk = new Map();
	const byPid = new Map();
	const byWorkId = new Map();
	const byTitle = new Map();
	const byLocation = new Map();
	const byUnit = new Map();

	for (const entry of entries) {
		byKey.set(contracts.entryKey(entry), entry);
		const unit = idOf(entry.u);
		if (unit !== null) push(byUnit, unit, entry);
		const info = derive(entry);
		for (const id of info.main) byLocation.set(id, entry);
		for (const cp of info.checkpoints) byLocation.set(cp.id, entry);

		if (entry.k === 'movie' || entry.k === 'episode') {
			const rk = idOf(entry.rk);
			if (rk !== null) push(byRk, rk, info.whole);
			continue;
		}
		info.spans.forEach((span, i) => {
			const hit = info.positions[i];
			if (span.rk !== null) push(byRk, span.rk, hit);
			if (span.pid !== null) push(byPid, span.pid, hit);
			if (entry.k !== 'book') {
				const key = titleKey(span.artist, span.title);
				if (key) push(byTitle, key, hit);
			}
		});
		if (entry.k === 'album') {
			for (const copy of list(entry.alt)) {
				if (!Array.isArray(copy)) continue;
				list(copy[1]).forEach((pair, i) => {
					const hit = info.positions[i];
					if (!hit || !Array.isArray(pair)) return;
					const rk = idOf(pair[0]);
					const pid = idOf(pair[1]);
					if (rk !== null) push(byRk, rk, hit);
					if (pid !== null) push(byPid, pid, hit);
				});
			}
		}
		if (entry.k === 'book' && entry.w !== undefined && entry.w !== null && String(entry.w)) {
			push(byWorkId, String(entry.w), info.whole);
		}
	}

	const units = new Map();
	for (const u of list(slotData.units)) {
		const id = idOf(u && u.id);
		if (id === null) continue;
		units.set(id, {
			id,
			name: String(u.name ?? ''),
			kind: String(u.kind ?? ''),
			steps: Number(u.steps) || 0,
			start: Number(u.start) || 0,
		});
	}

	const items = itemIds(slotData.items || {});
	const unitIds = new Set([...units.keys(), ...byUnit.keys()]);
	const timer = slotData.timesanity || {};
	const goalPercent = Number(slotData.goal_percent) || contracts.OPTIONS.goal_percent.default;
	const statedGoal = Number(slotData.goal_count);
	const goalCount = Number.isSafeInteger(statedGoal) && statedGoal >= 1
		? statedGoal
		: Math.max(1, Math.floor((entries.length * goalPercent) / 100));
	const statedCount = Number(slotData.entry_count);

	return {
		schema: contracts.SLOT_DATA_SCHEMA,
		worldVersion: String(slotData.world_version ?? ''),
		builder: Number(slotData.builder) || contracts.BUILDER_VERSION,
		entries,
		byKey,
		byRk,
		byPid,
		byWorkId,
		byTitle,
		byLocation,
		byUnit,
		units,
		items,
		snackBar: snackBarOf(slotData.snack_bar),
		pool: poolOf(slotData.pool),
		goalCount,
		goalPercent,
		entryCount: Number.isSafeInteger(statedCount) && statedCount >= 0 ? statedCount : entries.length,
		timesanity: {
			movie: Number(timer.movie) || 0,
			episode: Number(timer.episode) || 0,
			album: Number(timer.album) || 0,
			book: Number(timer.book) || 0,
		},
		lockedPolicy: choice(slotData.locked_watches, contracts.OPTIONS.locked_watches.values, contracts.OPTIONS.locked_watches.default),
		strict: slotData.timesanity_strict === true || slotData.timesanity_strict === 1,
		checkpointItems: choice(slotData.checkpoint_items, contracts.OPTIONS.checkpoint_items.values, contracts.OPTIONS.checkpoint_items.default),
		tvUnlock: choice(slotData.tv_unlock, contracts.OPTIONS.tv_unlock.values, contracts.OPTIONS.tv_unlock.default),
		episodesPerUnlock: Number(slotData.episodes_per_unlock) || contracts.OPTIONS.episodes_per_unlock.default,
		generatedAtMs: generatedAt * 1000,
		createdAtMs: secondsToMs(slotData.created_at),
		label: String(slotData.label ?? ''),
		links: linksOf(slotData),
		bookProgress: bookProgressOf(slotData.book_progress, items, unitIds, quote),
	};
}

/**
 * The hits for what a watcher saw, first match wins: ratingKey, then part id, then work id, then
 * the normalised "artist|title". A ratingKey that matches nothing falls through, so a voice entry
 * from an album copy the list does not know can still match by its part or its title.
 * @param {object} index indexSlot()
 * @param {{ratingKey?: *, partId?: *, workId?: *, artist?: *, title?: *}} what
 * @returns {object[]} hits, possibly empty
 */
function hitsFor(index, what) {
	if (!index || !what) return [];
	const rk = idOf(what.ratingKey);
	if (rk !== null && index.byRk.has(rk)) return index.byRk.get(rk).slice();
	const pid = idOf(what.partId);
	if (pid !== null && index.byPid.has(pid)) return index.byPid.get(pid).slice();
	if (what.workId !== undefined && what.workId !== null && index.byWorkId.has(String(what.workId))) {
		return index.byWorkId.get(String(what.workId)).slice();
	}
	const key = titleKey(what.artist, what.title);
	if (key && index.byTitle.has(key)) return index.byTitle.get(key).slice();
	return [];
}

function guidOf(value) {
	return typeof value === 'string' && value.includes('://') ? value : null;
}

function entryGuids(entry) {
	return [guidOf(entry.g), guidOf(entry.id)].filter(Boolean);
}

/**
 * The hits for a ratingKey the slot does not know, from that item's PMS metadata
 * (apMediaPlex.metadata): a movie by guid, an episode by its show (grandparentGuid, or
 * `rk:<grandparentRatingKey>` for an unmatched show) plus season and episode number, an album
 * track by the album's guid (parentGuid) plus its track number. Track numbers repeat on
 * multi-disc albums, so a number held by more than one position must also match the title.
 * @param {object} index indexSlot()
 * @param {object|null} meta one MediaContainer.Metadata item
 * @returns {object[]}
 */
function hitsForMetadata(index, meta) {
	if (!index || !meta || typeof meta !== 'object') return [];
	const out = [];
	if (meta.type === 'movie') {
		const guid = guidOf(meta.guid);
		if (!guid) return out;
		for (const entry of index.entries) {
			if (entry.k === 'movie' && entryGuids(entry).includes(guid)) out.push(derive(entry).whole);
		}
	} else if (meta.type === 'episode') {
		const shows = [guidOf(meta.grandparentGuid)];
		const showRk = idOf(meta.grandparentRatingKey);
		if (showRk !== null) shows.push(`rk:${showRk}`);
		const sn = Number(meta.parentIndex);
		const en = Number(meta.index);
		if (!Number.isInteger(sn) || !Number.isInteger(en)) return out;
		for (const entry of index.entries) {
			if (entry.k !== 'episode' || !shows.includes(entry.sid)) continue;
			if (Number(entry.sn) === sn && Number(entry.en) === en) out.push(derive(entry).whole);
		}
	} else if (meta.type === 'track') {
		const album = guidOf(meta.parentGuid);
		const number = Number(meta.index);
		if (!album || !Number.isInteger(number)) return out;
		const title = normTitle(meta.title);
		for (const entry of index.entries) {
			if (entry.k !== 'album' || !entryGuids(entry).includes(album)) continue;
			const info = derive(entry);
			let found = info.positions.filter((hit) => info.spans[hit.index - 1].index === number);
			if (found.length > 1) found = found.filter((hit) => normTitle(info.spans[hit.index - 1].title) === title);
			out.push(...found);
		}
	}
	return out;
}

/** The stretch of the entry's own timeline a hit stands for: all of it, or one track or part. */
function spanOf(hit, info) {
	if (hit.role === 'whole') return { startMs: 0, endMs: info.durationMs };
	if (hit.role !== SUB_ROLE[info.kind]) return null;
	const n = Number(hit.index);
	if (!Number.isInteger(n) || n < 1 || n > info.spans.length) return null;
	return info.spans[n - 1];
}

/** An event's fromMs..toMs moved onto the entry's timeline, or null when it holds no stretch. */
function rangeOf(span, event) {
	const from = Number(event.fromMs);
	const to = Number(event.toMs);
	if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
	const length = span.endMs - span.startMs;
	const lo = span.startMs + clamp(from, 0, length);
	const hi = span.startMs + clamp(to, 0, length);
	return hi > lo ? { lo, hi } : null;
}

/**
 * How far along its entry's own timeline one event was heard: the start of the hit's track or part
 * plus the event's toMs, held inside that track or part. Null when the event carries no stretch (a
 * Plex history row, a finished bookmark) or an empty one, or the hit's role does not fit its entry.
 * @param {{entry: object, role: 'whole'|'track'|'part', index: number}} hit
 * @param {{fromMs?: number, toMs?: number}} event
 * @returns {number|null}
 */
function playedTo(hit, event) {
	if (!hit || !hit.entry || typeof hit.entry !== 'object' || !event) return null;
	const span = spanOf(hit, derive(hit.entry));
	const range = span ? rangeOf(span, event) : null;
	return range ? range.hi : null;
}

/**
 * The location ids one hit earns from one event (spec 5.3). Deduped; main locations first in
 * play order, then checkpoints ascending. The span of a track or part is read from the entry, so
 * a hit's own startMs/endMs are informational.
 * @param {{entry: object, role: 'whole'|'track'|'part', index: number}} hit
 * @param {{type: 'complete'|'span', fromMs?: number, toMs?: number}} event
 * @param {boolean} strict the slot's timesanity_strict: a completion then earns no checkpoints
 *   beyond those inside a completed track's or part's own span
 * @returns {number[]}
 */
function locationsFor(hit, event, strict) {
	if (!hit || !hit.entry || typeof hit.entry !== 'object' || !event) return [];
	const info = derive(hit.entry);
	const span = spanOf(hit, info);
	if (!span) return [];

	let main = [];
	let earns;
	if (event.type === 'span') {
		const range = rangeOf(span, event);
		if (!range) return [];
		earns = (atMs) => atMs > range.lo && atMs <= range.hi;
	} else if (event.type === 'complete') {
		if (hit.role === 'whole') {
			main = info.main;
			earns = () => !strict;
		} else {
			const n = Number(hit.index);
			const last = n === info.spans.length;
			if (hit.role === 'track') main = span.loc === null ? [] : [span.loc];
			else if (last) main = info.main;
			const inside = (atMs) => (n === 1 ? atMs >= 0 : atMs > span.startMs) && atMs <= span.endMs;
			earns = hit.role === 'part' && last && !strict ? () => true : inside;
		}
	} else {
		return [];
	}
	const out = new Set(main);
	for (const cp of info.checkpoints) if (earns(cp.atMs)) out.add(cp.id);
	return [...out];
}

// Under timesanity_strict a checkpoint needs everything from the entry's start to it heard, over any
// number of sittings: a stretch played across the mark is not enough, as it is for locationsFor's
// spans. A gap shorter than HEARD_GAP_MS is forgiven, since a book loses the seconds before a jump;
// the book's 30 s skip button makes a gap that is not.
const HEARD_GAP_MS = 30000;
// A Plex session range carries a pad (a third number): the watcher looks only every
// apMediaSessionSeconds, so a session's first and last seconds are never seen, and a stop and
// resume, or every Plexamp track change, leaves a seam of up to two polls plus the client's lag. A
// gap between two ranges is forgiven below the larger of HEARD_GAP_MS and their pads added.
const HEARD_PAD_MAX_MS = 90000;
// Ranges past the first gap stay apart until it is heard; this keeps a title skipped all over small.
const HEARD_MAX_RANGES = 64;
// Per binding, so one slot cannot grow the bindings file without bound; apMediaStore keeps the same.
const HEARD_TOTAL_MAX = 4096;

function padOf(value) {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? Math.min(n, HEARD_PAD_MAX_MS) : 0;
}

/**
 * Sorted, disjoint, finite [lo, hi] or [lo, hi, pad] ranges from whatever was stored. Touching
 * ranges join and keep the larger pad; a range without one is written as a pair.
 */
function cleanRanges(value) {
	const all = [];
	for (const range of list(value)) {
		if (!Array.isArray(range)) continue;
		const lo = Number(range[0]);
		const hi = Number(range[1]);
		if (Number.isFinite(lo) && Number.isFinite(hi) && lo >= 0 && hi > lo) all.push([lo, hi, padOf(range[2])]);
	}
	all.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const out = [];
	for (const [lo, hi, pad] of all) {
		const last = out[out.length - 1];
		if (last && lo <= last[1]) {
			last[1] = Math.max(last[1], hi);
			last[2] = Math.max(last[2], pad);
		} else {
			out.push([lo, hi, pad]);
		}
	}
	return out.map(([lo, hi, pad]) => (pad ? [lo, hi, pad] : [lo, hi]));
}

// From the floor, through every range a forgiven gap away: how far it reaches, the pad of the range
// that took it there, and the index of the first range left out.
function walk(ranges, gapMs, floorMs) {
	let reach = Math.max(0, Number(floorMs) || 0);
	let pad = 0;
	let next = 0;
	for (; next < ranges.length; next++) {
		const [lo, hi, own = 0] = ranges[next];
		if (lo > reach && lo - reach >= Math.max(gapMs, pad + own)) break;
		if (hi > reach) {
			reach = hi;
			pad = own;
		}
	}
	return { reach, pad, next };
}

/**
 * How far from the entry's start everything has been heard, from floorMs on (an earned checkpoint's
 * mark), a gap forgiven below the larger of gapMs and the pads of the ranges on its two sides.
 */
function heardThrough(ranges, gapMs = HEARD_GAP_MS, floorMs = 0) {
	return walk(cleanRanges(ranges), gapMs, floorMs).reach;
}

/**
 * The first gap heardThrough stops at, from floorMs on: where the heard stretch ends, where the next
 * heard range starts, and the furthest point heard anywhere. Null when no gap is left.
 * @returns {{reachMs: number, gapEndMs: number, furthestMs: number} | null}
 */
function firstGap(ranges, { gapMs = HEARD_GAP_MS, floorMs = 0 } = {}) {
	const clean = cleanRanges(ranges);
	const { reach, next } = walk(clean, gapMs, floorMs);
	if (next >= clean.length) return null;
	let furthestMs = reach;
	for (const [, hi] of clean) furthestMs = Math.max(furthestMs, hi);
	return { reachMs: reach, gapEndMs: clean[next][0], furthestMs };
}

/**
 * Under timesanity_strict, what one event earns for one hit, and the entry's heard ranges after it.
 * Main locations are locationsFor's; a checkpoint comes once heardThrough reaches it. A span adds its
 * stretch (with the event's padMs), and so does a 'complete' that carries one (voice sends the audio
 * that went out); a Plex history row or a finished bookmark carries none, so it proves no listening.
 * @param {object} hit @param {object} event
 * @param {Array<number[]>} heard the entry's ranges so far, on its own timeline
 * @param {{floorMs?: number, gapMs?: number}} [opts] floorMs: the mark of the entry's furthest
 *   checkpoint already earned, which counts as everything before it heard
 * @returns {{ids: number[], heard: Array<number[]>}} heard empty once every checkpoint is reached
 */
function strictLocations(hit, event, heard, { floorMs = 0, gapMs = HEARD_GAP_MS } = {}) {
	let ranges = cleanRanges(heard);
	if (!hit || !hit.entry || typeof hit.entry !== 'object' || !event) return { ids: [], heard: ranges };
	const info = derive(hit.entry);
	const span = spanOf(hit, info);
	if (!span || (event.type !== 'span' && event.type !== 'complete')) return { ids: [], heard: ranges };
	const checkpointIds = new Set(info.checkpoints.map((cp) => cp.id));
	const out = new Set(event.type === 'complete' ? locationsFor(hit, event, true).filter((id) => !checkpointIds.has(id)) : []);
	const range = rangeOf(span, event);
	if (range) ranges = cleanRanges([...ranges, [range.lo, range.hi, padOf(event.padMs)]]);
	const reached = walk(ranges, gapMs, floorMs);
	const through = reached.reach;
	for (const cp of info.checkpoints) if (cp.atMs <= through) out.add(cp.id);
	const last = info.checkpoints[info.checkpoints.length - 1];
	if (!last || through >= last.atMs) return { ids: [...out], heard: [] };
	// What was reached is kept as one range: its forgiven gaps would be forgiven again.
	const head = through > 0 ? [reached.pad ? [0, through, reached.pad] : [0, through]] : [];
	return { ids: [...out], heard: [...head, ...ranges.slice(reached.next)].slice(0, HEARD_MAX_RANGES) };
}

/**
 * Received items counted by item id. Wild Tickets, snacks (Popcorn among them), the useful items and
 * the traps are not units: each is counted on its own, with its id read from slot_data's `items`, and
 * an id the seed does not name falls through to the units as before.
 * @param {Array<{item: number}|number>} items NetworkItem objects (start inventory included)
 * @param {object} [source] indexSlot() result or raw slot_data
 * @returns {{units: Map<number, number>, wild: number, popcorn: number, snacks: number,
 *   useful: {fastForward: number, remoteControl: number}, traps: Object<string, number>}}
 */
function unitCounts(items, source) {
	const ids = itemIds(source && source.items);
	const units = new Map();
	const useful = { fastForward: 0, remoteControl: 0 };
	const traps = Object.fromEntries(Object.keys(contracts.TRAPS).map((key) => [key, 0]));
	let wild = 0;
	let popcorn = 0;
	let snacks = 0;
	for (const it of list(items)) {
		const id = idOf(it && typeof it === 'object' ? it.item : it);
		if (id === null) continue;
		if (id === ids.wildTicket) {
			wild += 1;
		} else if (ids.snacks.has(id)) {
			snacks += 1;
			if (id === ids.popcorn) popcorn += 1;
		} else if (id === ids.fastForward) {
			useful.fastForward += 1;
		} else if (id === ids.remoteControl) {
			useful.remoteControl += 1;
		} else if (ids.traps.has(id)) {
			traps[ids.traps.get(id)] += 1;
		} else {
			units.set(id, (units.get(id) || 0) + 1);
		}
	}
	return { units, wild, popcorn, snacks, useful, traps };
}

function countsMap(counts) {
	if (counts instanceof Map) return counts;
	return counts && counts.units instanceof Map ? counts.units : null;
}

function isRedeemed(entry, redeemed) {
	if (!redeemed) return false;
	const key = contracts.entryKey(entry);
	if (redeemed instanceof Set) return redeemed.has(key);
	return Array.isArray(redeemed) && redeemed.includes(key);
}

/**
 * Whether an entry is open: its unit's received copies reach its step, or a Wild Ticket redeemed it.
 * @param {object} entry
 * @param {Map<number, number>|{units: Map<number, number>}} counts unitCounts() or its `units`
 * @param {Set<string>|string[]} [redeemed] entry keys (`<k>|<id>`)
 */
function isUnlocked(entry, counts, redeemed) {
	if (!entry || typeof entry !== 'object') return false;
	if (isRedeemed(entry, redeemed)) return true;
	const map = countsMap(counts);
	const unit = idOf(entry.u);
	const have = map && unit !== null ? Number(map.get(unit)) || 0 : 0;
	return have >= stepOf(entry);
}

/**
 * The entry keys one Wild Ticket spent on `entry` would add to `redeemed`: the entry itself, or for
 * an episode every locked episode of its show that shares its step (a show opens one step at a
 * time). Empty when it is already open.
 * @returns {string[]}
 */
function redeemKeys(index, entry, counts, redeemed) {
	if (!entry || typeof entry !== 'object' || isUnlocked(entry, counts, redeemed)) return [];
	if (entry.k !== 'episode') return [contracts.entryKey(entry)];
	const unit = idOf(entry.u);
	const peers = (index && unit !== null && index.byUnit.get(unit)) || [entry];
	const step = stepOf(entry);
	return peers
		.filter((e) => stepOf(e) === step && !isUnlocked(e, counts, redeemed))
		.map((e) => contracts.entryKey(e));
}

/**
 * The stage one location of an entry is in (world 0.4.1's Book Progress): 1 in a seed without a
 * block and for anything but a book; for a book its checkpoint's stage as slot_data gives it, and the
 * finish, or a checkpoint whose stage is missing or past the last, in the last. While the block is
 * not known only a checkpoint slot_data puts in stage 1 is in a stage this bot can open.
 * @param {object} index indexSlot()
 * @param {object} entry
 * @param {number|string} id one of the entry's location ids
 * @returns {number} a stage from 1, or Infinity
 */
function stageOf(index, entry, id) {
	const bp = index && index.bookProgress;
	if (!bp || !entry || typeof entry !== 'object' || entry.k !== 'book') return 1;
	const n = Number(id);
	const cp = derive(entry).checkpoints.find((c) => c.id === n);
	if (!bp.known) return cp && cp.stage === 1 ? 1 : Infinity;
	return cp && cp.stage <= bp.stages ? cp.stage : bp.stages;
}

/**
 * The last stage open now: one more than the Book Progress received, up to the last; 1 while the
 * block is not known, and in a seed without one.
 * @param {object} index indexSlot()
 * @param {Map<number, number>|{units: Map<number, number>}|null} counts unitCounts() or its `units`
 */
function openStage(index, counts) {
	const bp = index && index.bookProgress;
	if (!bp || !bp.known) return 1;
	const map = countsMap(counts);
	const have = map ? Number(map.get(bp.item)) || 0 : 0;
	return Math.min(bp.stages, 1 + have);
}

/** Whether one location of an entry can be sent now: the entry is open and the location's stage is too. */
function idOpen(index, entry, id, counts, redeemed) {
	return isUnlocked(entry, counts, redeemed) && stageOf(index, entry, id) <= openStage(index, counts);
}

function idSet(checked) {
	if (checked instanceof Set) return checked;
	const set = new Set();
	for (const v of list(checked)) {
		const id = idOf(v);
		if (id !== null) set.add(id);
	}
	return set;
}

// Buffer.from reads any text as base64 ('not base64!' gives 6 bytes), so a stored own is tested first.
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * The location ids of the band BASE_ID + 1..MAX_CHECKS as a base64 bitset: BASE_ID + j sets bit
 * (j - 1) mod 8, least significant first, of byte floor((j - 1) / 8), so 60,000 ids take 7,500 bytes,
 * 10,000 characters. Ids outside the band are left out and trailing zero bytes trimmed: the empty
 * set packs to ''.
 * @param {Iterable<number|string>} ids a Set or an array
 * @returns {string}
 */
function packIds(ids) {
	const bytes = Buffer.alloc(Math.ceil(contracts.MAX_CHECKS / 8));
	let used = 0;
	for (const value of ids instanceof Set || Array.isArray(ids) ? ids : []) {
		const id = idOf(value);
		const j = id === null ? 0 : id - contracts.BASE_ID;
		if (j < 1 || j > contracts.MAX_CHECKS) continue;
		const at = (j - 1) >> 3;
		bytes[at] |= 1 << ((j - 1) & 7);
		used = Math.max(used, at + 1);
	}
	return bytes.subarray(0, used).toString('base64');
}

/**
 * The ids packIds packed; anything that is not base64 reads as the empty set.
 * @param {*} text
 * @returns {Set<number>}
 */
function unpackIds(text) {
	const out = new Set();
	if (typeof text !== 'string' || !BASE64.test(text)) return out;
	const bytes = Buffer.from(text, 'base64');
	for (let at = 0; at < bytes.length; at++) {
		if (!bytes[at]) continue;
		for (let bit = 0; bit < 8; bit++) {
			const j = at * 8 + bit + 1;
			if (bytes[at] & (1 << bit) && j <= contracts.MAX_CHECKS) out.add(contracts.BASE_ID + j);
		}
	}
	return out;
}

function hasId(set, id) {
	return set.has(id) || set.has(String(id));
}

/**
 * Movie/episode: watched. Album/mix: every track location that is not null. Book: finished.
 * An entry with no main location is never done.
 * @param {object} entry
 * @param {Set<number>|number[]} checked location ids
 */
function entryDone(entry, checked) {
	if (!entry || typeof entry !== 'object') return false;
	const main = derive(entry).main;
	if (!main.length) return false;
	const set = idSet(checked);
	return main.every((id) => hasId(set, id));
}

/** @returns {{done: number, total: number, goalCount: number}} */
function progress(index, checked) {
	const set = idSet(checked);
	let done = 0;
	for (const entry of index.entries) if (entryDone(entry, set)) done += 1;
	return { done, total: index.entries.length, goalCount: index.goalCount };
}

/** @returns {'done'|'ready'|'locked'} */
function entryStatus(entry, counts, redeemed, checked) {
	if (entryDone(entry, checked)) return 'done';
	return isUnlocked(entry, counts, redeemed) ? 'ready' : 'locked';
}

const CLOCK_HMS = /^(\d+):([0-5]\d):([0-5]\d)$/;
// Two parts read as m:ss, the way media players show elapsed time; minutes may pass 59.
const CLOCK_MS = /^(\d+):([0-5]\d)$/;
const NUMBER = '(\\d+(?:\\.\\d+)?)';
const UNITS = new RegExp(
	`^(?:${NUMBER}\\s*h(?:ours?|rs?)?)?\\s*(?:${NUMBER}\\s*m(?:in(?:ute)?s?)?)?\\s*(?:${NUMBER}\\s*s(?:ec(?:ond)?s?)?)?$`,
	'i'
);
// `1h30`: what follows the hours with no unit is minutes.
const HOURS_MINUTES = new RegExp(`^${NUMBER}\\s*h(?:ours?|rs?)?\\s*(\\d+)$`, 'i');
const BARE = new RegExp(`^${NUMBER}$`);

/**
 * A position or a length typed by a person, in ms, or null when it does not parse. Accepts
 * `1h30m`, `1h 30m`, `1h30`, `90m`, `90 min`, `2h`, `45s`, `1.5h`, `1:30:00` (h:mm:ss) and
 * `45:00` (m:ss). A bare number is minutes, the unit every timer and checkpoint uses. A leading
 * `@` is ignored, so a checkpoint name's `@ 1h30m` pastes as is.
 * @param {*} text
 * @returns {number|null}
 */
function parseDuration(text) {
	if (typeof text !== 'string' && typeof text !== 'number') return null;
	const s = String(text).trim().replace(/^@\s*/, '');
	if (!s) return null;
	let ms = null;
	let m;
	if ((m = CLOCK_HMS.exec(s))) {
		ms = Number(m[1]) * MS_PER_HOUR + Number(m[2]) * MS_PER_MINUTE + Number(m[3]) * 1000;
	} else if ((m = CLOCK_MS.exec(s))) {
		ms = Number(m[1]) * MS_PER_MINUTE + Number(m[2]) * 1000;
	} else if ((m = BARE.exec(s))) {
		ms = Number(m[1]) * MS_PER_MINUTE;
	} else if ((m = HOURS_MINUTES.exec(s))) {
		ms = Number(m[1]) * MS_PER_HOUR + Number(m[2]) * MS_PER_MINUTE;
	} else if ((m = UNITS.exec(s)) && (m[1] !== undefined || m[2] !== undefined || m[3] !== undefined)) {
		ms = (Number(m[1]) || 0) * MS_PER_HOUR + (Number(m[2]) || 0) * MS_PER_MINUTE + (Number(m[3]) || 0) * 1000;
	}
	if (ms === null || !Number.isFinite(ms)) return null;
	const rounded = Math.round(ms);
	return Number.isSafeInteger(rounded) ? rounded : null;
}

module.exports = {
	normTitle,
	titleKey,
	indexSlot,
	wholeHit,
	entryLocations,
	trackHits,
	hitsFor,
	hitsForMetadata,
	locationsFor,
	playedTo,
	strictLocations,
	cleanRanges,
	heardThrough,
	firstGap,
	HEARD_GAP_MS,
	HEARD_PAD_MAX_MS,
	HEARD_MAX_RANGES,
	HEARD_TOTAL_MAX,
	itemIds,
	unitCounts,
	isUnlocked,
	redeemKeys,
	stageOf,
	openStage,
	idOpen,
	entryDone,
	progress,
	entryStatus,
	packIds,
	unpackIds,
	parseDuration,
	PLEX_CONTROL,
};
