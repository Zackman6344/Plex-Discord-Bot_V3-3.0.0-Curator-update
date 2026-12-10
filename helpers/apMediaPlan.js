// helpers/apMediaPlan.js
// What one Plex Media slot adds up to: unlock units and their steps, starting copies, locations,
// checkpoint minutes, the goal count, and the pool's Wild Tickets, Fast Forwards, Remote Controls,
// traps and snacks.
//
// The JS twin of apworld/plex_media/plan.py (spec 4.5). The YAML builder runs it to tell a player
// what a list will be before anything generates, and test/apMediaPlan.test.js checks it against
// test/fixtures/apmedia/plan_cases.json, which plan.py writes. Every rule here is the Python one,
// arithmetic included: the 0.9 cut is decided in integers (minute m counts while
// m * 60000 * 10 < 9 * duration), so a checkpoint right at the cut falls the same way on both sides,
// and the trap split and the snack deal divide as Python's // and % do.
//
// Episodes of one show that share a (season, episode) pair keep their list order, as plan.py's
// sort by (season, episode, list index) does. Any other tie rule moves steps between the two sides.
// A playlist's parts sort by part the same way, though entries.py never lets two of them share one,
// and a series' books (book_series_order) by (number, title, list index), the titles compared code
// point by code point as Python compares strings.
//
// The pool counts, Book Progress and its stages among them, are the ones before exclude_locations:
// the world takes the room Book Progress and the useful items share for a list's own excluded
// watches, tracks and finishes only at generation (plan.exclude_main), once the seed's registry names
// its locations, and writes what it dealt to slot_data's pool and book_progress.

const contracts = require('./apMediaContracts.js');

const KINDS = new Set(contracts.KINDS);
const MS_PER_MINUTE = 60000;
const MS_PER_HOUR = 3600000;
// contracts.LIMITS.checkpointCut (0.9) as an exact fraction.
const CUT_NUMERATOR = 9;
const CUT_DENOMINATOR = 10;

function sum(values) {
	let total = 0;
	for (const v of values) total += Number(v) || 0;
	return total;
}

// Python's Choice and Toggle options also arrive as their integer values, so a fixture written from
// the Python side reads the same here.
function optionValue(key, spec, raw) {
	if (spec.type === 'range') {
		if (!Number.isInteger(raw) || raw < spec.min || raw > spec.max) {
			throw new RangeError(`${key} must be a whole number from ${spec.min} to ${spec.max}.`);
		}
		return raw;
	}
	if (spec.type === 'choice') {
		if (Number.isInteger(raw) && raw >= 0 && raw < spec.values.length) return spec.values[raw];
		if (!spec.values.includes(raw)) throw new RangeError(`${key} must be one of ${spec.values.join(', ')}.`);
		return raw;
	}
	if (spec.type === 'toggle') {
		if (raw === 0 || raw === 1) return raw === 1;
		if (typeof raw !== 'boolean') throw new TypeError(`${key} must be true or false.`);
		return raw;
	}
	return raw;
}

/** The slot's options with every missing key at its default, keyed as the YAML spells them. */
function resolveOptions(options = {}) {
	const out = {};
	for (const [key, spec] of Object.entries(contracts.OPTIONS)) {
		const raw = options ? options[key] : undefined;
		out[key] = raw === undefined || raw === null ? spec.default : optionValue(key, spec, raw);
	}
	return out;
}

function isIndex(v) {
	return Number.isInteger(v) && v >= 0;
}

function checkEntry(entry, index) {
	const where = `Entry ${index}`;
	if (!entry || typeof entry !== 'object') throw new TypeError(`${where} is not an object.`);
	if (!KINDS.has(entry.k)) throw new TypeError(`${where} has an unknown kind ${JSON.stringify(entry.k)}.`);
	if (typeof entry.id !== 'string' || !entry.id) throw new TypeError(`${where} has no id.`);
	if (entry.k === 'episode') {
		if (typeof entry.sid !== 'string' || !entry.sid) throw new TypeError(`${where} has no show id (sid).`);
		if (!isIndex(entry.sn) || !isIndex(entry.en)) throw new TypeError(`${where} needs whole season and episode numbers.`);
	}
	if ((entry.k === 'album' || entry.k === 'mix') && (!Array.isArray(entry.tr) || !entry.tr.length || !entry.tr.every(Array.isArray))) {
		throw new TypeError(`${where} needs at least one track.`);
	}
	if (entry.k === 'book' && (!Array.isArray(entry.pa) || !entry.pa.length || !entry.pa.every(Array.isArray))) {
		throw new TypeError(`${where} needs at least one part.`);
	}
}

/** The entry's timeline length: its own duration, or the tracks or parts end to end. */
function durationOf(entry) {
	if (entry.k === 'album' || entry.k === 'mix') return sum(entry.tr.map((t) => t[3]));
	if (entry.k === 'book') return sum(entry.pa.map((p) => p[2]));
	return Number(entry.d) || 0;
}

function mainCount(entry) {
	if (entry.k === 'album' || entry.k === 'mix') {
		return entry.tr.filter((t) => (Number(t[3]) || 0) >= contracts.LIMITS.minTrackMs).length;
	}
	return 1;
}

/** Checkpoint minutes I, 2I, ... while the minute is before 90% of the duration; none when I is 0. */
function checkpointMinutes(durationMs, interval) {
	const out = [];
	if (!(interval > 0)) return out;
	for (let m = interval; m * MS_PER_MINUTE * CUT_DENOMINATOR < CUT_NUMERATOR * durationMs; m += interval) out.push(m);
	return out;
}

/**
 * The stage a checkpoint atMs into a book of durationMs falls in when every audiobook opens in `stages`
 * equal shares of its time: plan.py's stage_of, the least k with k * durationMs >= atMs * stages, so one
 * on a seam is in the earlier stage. In BigInt, since the product can pass 2^53 where a double rounds.
 * A book's finish is in stage `stages` whatever its length, and never comes here.
 */
function stageOf(atMs, durationMs, stages) {
	return Number((BigInt(atMs) * BigInt(stages) + BigInt(durationMs) - 1n) / BigInt(durationMs));
}

function clamp(value, lo, hi) {
	return Math.max(lo, Math.min(value, hi));
}

function floorDiv(a, b) {
	return Math.floor(a / b);
}

function floorMod(a, b) {
	return ((a % b) + b) % b;
}

/**
 * total shared out in proportion to weights by largest remainder, a tie going to the earlier weight:
 * plan.py's split_by_weight. Some weight must be above 0 whenever total is.
 */
function splitByWeight(total, weights) {
	if (total <= 0) return weights.map(() => 0);
	const whole = sum(weights);
	const counts = weights.map((w) => floorDiv(total * w, whole));
	const ranked = weights.map((_, i) => i).sort((a, b) => floorMod(total * weights[b], whole) - floorMod(total * weights[a], whole) || a - b);
	for (const i of ranked.slice(0, total - sum(counts))) counts[i] += 1;
	return counts;
}

/**
 * The pool beside the unlock copies, as plan.py's _pool deals it: Book Progress, while the audiobooks
 * hold starts of their own, then Wild Tickets, then Fast Forwards, then Remote Controls take the room the
 * unlocks leave in the main locations, the rest is filler, trap_percentage of it traps by weight and the
 * other slots snacks in turn.
 */
function poolOf(o, N_main, N_checkpoints, C, S, bookStarts) {
	const room = N_main - (C - S);
	const BP = bookStarts > 0 ? clamp(o.book_progress_stages - 1, 0, room) : 0;
	const W = clamp(o.wild_tickets, 0, room - BP);
	const FF = clamp(o.fast_forwards, 0, room - BP - W);
	const RC = clamp(o.remote_controls, 0, room - BP - W - FF);
	const F = N_main + N_checkpoints - (C - S) - BP - W - FF - RC;
	const T = floorDiv(F * o.trap_percentage, 100);
	const trapKeys = Object.keys(contracts.TRAPS);
	const weights = trapKeys.map((key) => o[`${key}_weight`]);
	if (T !== 0 && weights.every((w) => w === 0)) {
		throw new Error(`trap_percentage ${o.trap_percentage} makes ${T} of the list's ${F} filler items traps, but every trap weight is 0 `
			+ '(a trap weight above 0, or trap_percentage 0, would help)');
	}
	const split = splitByWeight(T, weights);
	const traps = Object.fromEntries(trapKeys.map((key, i) => [key, split[i]]));
	const names = Object.keys(contracts.SNACKS);
	const dealt = o.snack_variety ? names : [contracts.NAMES.popcorn];
	const left = F - T;
	const snacks = Object.fromEntries(names.map((name) => [name, 0]));
	dealt.forEach((name, i) => { snacks[name] = floorDiv(left, dealt.length) + (i < floorMod(left, dealt.length) ? 1 : 0); });
	return { BP, W, FF, RC, F, T, traps, snacks };
}

/** Starting copies dealt one per unit per pass, in list order, never past a unit's steps: how many went. */
function handOut(units, wanted) {
	let given = 0;
	while (given < wanted) {
		let moved = false;
		for (const u of units) {
			if (given >= wanted) break;
			if (u.start < u.steps) {
				u.start += 1;
				given += 1;
				moved = true;
			}
		}
		if (!moved) break;
	}
	return given;
}

/**
 * The free places for each j from 1 to BP (index j - 1): the places that can hold a Book Progress and
 * need fewer than j of them, less the pool copies that open them. Those are the main locations, and
 * under checkpoint_items anything the checkpoints too; an audiobook's place needs its stage less one (a
 * finish all BP), any other none. A copy in the pool sits in a place already free before its step
 * opens, so a unit walks its next steps only while one is and keeps its best count, and the walks
 * repeat until none adds a place, since another unit's places can carry a unit past a step that opens
 * nothing. The places the earlier Book Progress take are left out, which keeps the count generous: a
 * list it calls short cannot hold its own Book Progress.
 */
function freePlaces(rows, units, BP, anything) {
	const needs = rows.map((r) => {
		const book = Array.isArray(r.stages);
		const out = new Array(r.main).fill(book ? BP : 0);
		if (anything) out.push(...(book ? r.stages.map((k) => k - 1) : r.checkpoints.map(() => 0)));
		return out;
	});
	const byKey = new Map(units.map((u) => [u.key, u]));
	const counts = [];
	for (let j = 1; j <= BP; j++) {
		let free = 0;
		const later = new Map();
		rows.forEach((r, i) => {
			const u = byKey.get(r.unit);
			const places = needs[i].filter((need) => need < j).length;
			if (r.step <= u.start) {
				free += places;
				return;
			}
			if (!later.has(u)) later.set(u, new Array(u.steps + 1).fill(0));
			later.get(u)[r.step] += places;
		});
		const at = new Map([...later.keys()].map((u) => [u, u.start]));
		let moved = true;
		while (moved) {
			moved = false;
			for (const [u, byStep] of later) {
				let balance = free;
				let best = -Infinity;
				let bestAt = at.get(u);
				for (let t = at.get(u) + 1; t <= u.steps && balance >= 1; t++) {
					balance += byStep[t] - 1;
					if (balance > best) {
						best = balance;
						bestAt = t;
					}
				}
				if (best > free) {
					free = best;
					at.set(u, bestAt);
					moved = true;
				}
			}
		}
		counts.push(free);
	}
	return counts;
}

/**
 * Whether the list cannot hold its own BP Book Progress before they open its audiobooks: for some j
 * from 1 to BP, fewer than j free places (freePlaces). The twin's alone: plan.py never asks, and
 * Generate's fill finds out.
 */
function shortOfPlaces(rows, units, BP, anything) {
	return freePlaces(rows, units, BP, anything).some((free, i) => free < i + 1);
}

/** plan.py's _wanted: starting_unlocks, at least one per 50 copies, and at most all but one. */
function wantedOf(copies, o) {
	return clamp(Math.max(o.starting_unlocks, Math.ceil(copies / contracts.LIMITS.copiesPerStart)), 1, Math.max(1, copies - 1));
}

function showSteps(members, entries, rows, tvUnlock, perUnlock) {
	const eps = members
		.map((i) => ({ i, sn: entries[i].sn, en: entries[i].en }))
		.sort((a, b) => a.sn - b.sn || a.en - b.en);
	if (tvUnlock === 'season') {
		const seasons = [...new Set(eps.map((e) => e.sn))];
		const prefix = [0];
		for (const s of seasons) prefix.push(prefix[prefix.length - 1] + eps.filter((e) => e.sn === s).length);
		for (const e of eps) rows[e.i].step = seasons.indexOf(e.sn) + 1;
		return { steps: seasons.length, prefix };
	}
	const n = eps.length;
	const steps = Math.ceil(n / perUnlock);
	const prefix = [];
	for (let c = 0; c <= steps; c++) prefix.push(Math.min(c * perUnlock, n));
	eps.forEach((e, pos) => { rows[e.i].step = Math.ceil((pos + 1) / perUnlock); });
	return { steps, prefix };
}

/**
 * Python's string order, code point by code point: < compares UTF-16 units, which puts an astral
 * character before U+FFFD, and localeCompare puts an accented letter beside its plain one.
 */
function codePointCompare(a, b) {
	const x = [...a];
	const y = [...b];
	for (let i = 0; i < x.length && i < y.length; i++) {
		const d = x[i].codePointAt(0) - y[i].codePointAt(0);
		if (d !== 0) return d;
	}
	return x.length - y.length;
}

// The titles as entries.py cleans them before plan.py compares them.
function seriesSteps(members, entries, rows) {
	const books = members
		.map((i) => ({ i, sq: entries[i].sq, t: contracts.sanitizeText(entries[i].t) }))
		.sort((a, b) => a.sq - b.sq || codePointCompare(a.t, b.t) || a.i - b.i);
	books.forEach(({ i }, pos) => { rows[i].step = pos + 1; });
	return { steps: books.length, prefix: books.map((_, pos) => pos).concat(books.length) };
}

function mixSteps(members, entries, rows, songs) {
	const parts = members.map((i) => ({ i, part: entries[i].part })).sort((a, b) => a.part - b.part);
	parts.forEach(({ i }, pos) => {
		const count = entries[i].tr.length;
		if (count > songs) {
			throw new Error(`entry ${i + 1} (${entries[i].t}) holds ${count} tracks, more than songs_per_unlock ${songs} `
				+ `(the YAML attached to /apmedia yaml again, which cuts the playlist at ${songs}, or songs_per_unlock 0 would help)`);
		}
		rows[i].step = pos + 1;
	});
	return { steps: parts.length, prefix: parts.map((_, pos) => pos).concat(parts.length) };
}

/**
 * Plans one slot exactly as plan.py does.
 * @param {object[]} entries the list, in YAML order (contracts Entry shape)
 * @param {object} [options] YAML option keys (contracts.OPTIONS); missing keys take their defaults
 * @returns {{
 *   C: number, S: number, W: number, N_main: number, N_checkpoints: number, goal_count: number,
 *   FF: number, RC: number, F: number, T: number, BP: number, stages: number, S_books: number,
 *   traps: Object<string, number>, snacks: Object<string, number>,
 *   units: Array<{key: string, steps: number, start: number, prefix: number[]}>,
 *   entries: Array<{key: string, unit: string, step: number, main: number, checkpoints: number[], stages?: number[]}>,
 *   displaced: number, progressShort: boolean, startBooks: number,
 *   options: object, entryCount: number, counts: object, shows: number, locations: number,
 *   durationMs: number, hours: number, startOpen: number, startOpenMs: number, hoursToGoal: number,
 *   byKind: object
 * }}
 *   BP the Book Progress in the pool, stages the stages every audiobook opens in (BP + 1, or 0), S_books the
 *   starting copies the audiobooks took (S counts them too), a book row's stages the stage of each
 *   checkpoint while stages is above 0; startBooks the audiobooks open to stage 1 at the start, which
 *   startOpen and startOpenMs then leave out; displaced how many fewer Wild Tickets, Fast Forwards and
 *   Remote Controls the list gets than with book_progress off (below 0 where the books' own starts free
 *   more room than Book Progress takes), 0 with it off; progressShort whether the list's own places
 *   cannot hold its Book Progress before they open its audiobooks (shortOfPlaces).
 */
function planSlot(entries, options = {}) {
	if (!Array.isArray(entries)) throw new TypeError('entries must be an array.');
	const o = resolveOptions(options);
	const tvUnlock = o.tv_unlock;
	const perUnlock = o.episodes_per_unlock;
	const songs = o.songs_per_unlock;
	const bookSeriesOrder = o.book_series_order;
	const timers = {
		movie: o.timesanity_movies,
		episode: o.timesanity_episodes,
		album: o.timesanity_albums,
		book: o.timesanity_books,
	};

	const keys = new Set();
	const units = new Map();
	const rows = entries.map((entry, index) => {
		checkEntry(entry, index);
		const key = contracts.entryKey(entry);
		if (keys.has(key)) throw new Error(`Entry ${index}: ${key} is on the list twice.`);
		keys.add(key);
		const unit = contracts.unitKey(entry, { tvUnlock, episodesPerUnlock: perUnlock, songsPerUnlock: songs, bookSeriesOrder });
		if (!units.has(unit)) units.set(unit, { key: unit, kind: entry.k, members: [] });
		units.get(unit).members.push(index);
		const durationMs = durationOf(entry);
		return {
			key,
			unit,
			step: 1,
			main: mainCount(entry),
			checkpoints: checkpointMinutes(durationMs, timers[contracts.TIMER_KIND[entry.k]]),
			kind: entry.k,
			durationMs,
		};
	});

	const unitList = [...units.values()].map((u) => {
		let shape = { steps: 1, prefix: [0, 1] };
		if (u.kind === 'episode') shape = showSteps(u.members, entries, rows, tvUnlock, perUnlock);
		else if (u.kind === 'mix' && songs > 0) shape = mixSteps(u.members, entries, rows, songs);
		else if (u.key.startsWith('book-series|')) shape = seriesSteps(u.members, entries, rows);
		return { key: u.key, kind: u.kind, steps: shape.steps, start: 0, prefix: shape.prefix };
	});

	const C = sum(unitList.map((u) => u.steps));
	const N_main = sum(rows.map((r) => r.main));
	const N_checkpoints = sum(rows.map((r) => r.checkpoints.length));
	// With book_progress on, every audiobook's unit starts with a copy of its own and starting_unlocks deal
	// among the other units. S is what was handed out, as in plan.py: an empty list wants 1 copy and gets 0.
	const books = o.book_progress ? unitList.filter((u) => u.kind === 'book') : [];
	const others = books.length ? unitList.filter((u) => u.kind !== 'book') : unitList;
	for (const u of books) u.start = 1;
	let bookStarts = books.length;
	let S = bookStarts + handOut(others, wantedOf(sum(others.map((u) => u.steps)), o));
	let pool = poolOf(o, N_main, N_checkpoints, C, S, bookStarts);
	if (bookStarts > 0 && pool.BP === 0) {
		// plan.py's _deal at no room for a Book Progress: the books give their starts back. Without the
		// exclusions only generation knows, a list the builder writes never gets here.
		for (const u of unitList) u.start = 0;
		bookStarts = 0;
		S = handOut(unitList, wantedOf(C, o));
		pool = poolOf(o, N_main, N_checkpoints, C, S, bookStarts);
	}
	const { BP, W, FF, RC, F, T, traps, snacks } = pool;
	const stages = BP > 0 ? BP + 1 : 0;
	const goal_count = Math.max(1, Math.floor((entries.length * o.goal_percent) / 100));
	for (const r of rows) {
		r.stages = stages > 0 && r.kind === 'book' ? r.checkpoints.map((m) => stageOf(m * MS_PER_MINUTE, r.durationMs, stages)) : null;
	}
	let displaced = 0;
	if (o.book_progress) {
		const off = planSlot(entries, { ...o, book_progress: false });
		displaced = (off.W + off.FF + off.RC) - (W + FF + RC);
	}
	const progressShort = BP > 0 && shortOfPlaces(rows, unitList, BP, o.checkpoint_items === 'anything');

	const startByUnit = new Map(unitList.map((u) => [u.key, u.start]));
	const counts = Object.fromEntries(contracts.KINDS.map((k) => [k, 0]));
	const byKind = Object.fromEntries(contracts.KINDS.map((k) => [k, { entries: 0, main: 0, checkpoints: 0, ms: 0 }]));
	let durationMs = 0;
	let startOpen = 0;
	let startOpenMs = 0;
	let startBooks = 0;
	for (const r of rows) {
		counts[r.kind] += 1;
		const b = byKind[r.kind];
		b.entries += 1;
		b.main += r.main;
		b.checkpoints += r.checkpoints.length;
		b.ms += r.durationMs;
		durationMs += r.durationMs;
		if (r.step <= startByUnit.get(r.unit)) {
			// While the books open in stages, they open to stage 1 only, so they are told apart.
			if (r.stages) {
				startBooks += 1;
			} else {
				startOpen += 1;
				startOpenMs += r.durationMs;
			}
		}
	}
	const hours = durationMs / MS_PER_HOUR;

	return {
		C,
		S,
		W,
		N_main,
		N_checkpoints,
		goal_count,
		FF,
		RC,
		F,
		T,
		BP,
		stages,
		S_books: bookStarts,
		traps,
		snacks,
		units: unitList.map((u) => ({ key: u.key, steps: u.steps, start: u.start, prefix: u.prefix })),
		entries: rows.map((r) => ({
			key: r.key, unit: r.unit, step: r.step, main: r.main, checkpoints: r.checkpoints, ...(r.stages ? { stages: r.stages } : {}),
		})),
		displaced,
		progressShort,
		startBooks,
		options: o,
		entryCount: entries.length,
		counts,
		shows: unitList.filter((u) => u.kind === 'episode').length,
		locations: N_main + N_checkpoints,
		durationMs,
		hours,
		startOpen,
		startOpenMs,
		hoursToGoal: entries.length ? (hours * goal_count) / entries.length : 0,
		byKind,
	};
}

module.exports = {
	planSlot,
	resolveOptions,
	durationOf,
	checkpointMinutes,
	stageOf,
	_internal: { freePlaces },
};
