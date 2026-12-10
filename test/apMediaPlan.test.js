// helpers/apMediaPlan.js: the JS twin of apworld/plex_media/plan.py. Units, steps and prefix
// tables, starting copies, locations, checkpoint minutes, goal_count, and the pool's Wild Tickets,
// Fast Forwards, Remote Controls, traps and snacks (spec 4.5).
//
// The YAML builder shows players these numbers before any seed exists. A rule that drifts from the
// Python side tells a player their list opens with titles it does not, so each rule is pinned here
// on the worked examples of spec 4.10 and on its edges, and every case plan.py wrote to
// test/fixtures/apmedia/plan_cases.json must plan identically.
//
// Harness: pure. Entries are built inline in the contracts Entry shape; the golden cases are read
// from the file apworld/tests/make_plan_cases.py writes (skipped while it does not exist).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { planSlot, resolveOptions, checkpointMinutes, stageOf, _internal } = require('../helpers/apMediaPlan.js');
const contracts = require('../helpers/apMediaContracts.js');

const MIN = 60000;

function movie(id, d = 100 * MIN) {
	return { k: 'movie', id, rk: 1, t: `Movie ${id}`, y: 2000, d };
}

function episode(sid, sn, en, d = 24 * MIN, id = `rk:${sid}-${sn}-${en}`) {
	return { k: 'episode', id, rk: 1, sh: `Show ${sid}`, sid, srk: 1, sn, en, t: `E${en}`, d };
}

function show(sid, count, sn = 1) {
	return Array.from({ length: count }, (_, i) => episode(sid, sn, i + 1));
}

function album(id, durations) {
	return {
		k: 'album', id, rk: 1, ar: 'Artist', t: `Album ${id}`, y: 2001,
		d: durations.reduce((a, b) => a + b, 0),
		tr: durations.map((d, i) => [100 + i, i + 1, `Track ${i + 1}`, d, 900 + i]),
	};
}

function mix(id, durations) {
	return {
		k: 'mix', id, pl: 5, part: 1, t: `Mix ${id}`,
		d: durations.reduce((a, b) => a + b, 0),
		tr: durations.map((d, i) => [200 + i, i + 1, `Song ${i + 1}`, d, 800 + i, 'Someone']),
	};
}

function book(w, parts) {
	return {
		k: 'book', id: `book:${w}`, w, t: `Book ${w}`, au: 'Author',
		d: parts.reduce((a, b) => a + b, 0),
		pa: parts.map((d, i) => [300 + i, 700 + i, d]),
	};
}

test('a 102-minute movie on a 15-minute timer gets checkpoints at 15m to 1h30m and one watch location', () => {
	const plan = planSlot([movie('m1', 102 * MIN)], { timesanity_movies: 15 });
	assert.deepStrictEqual(plan.entries, [{ key: 'movie|m1', unit: 'movie|m1', step: 1, main: 1, checkpoints: [15, 30, 45, 60, 75, 90] }]);
	assert.deepStrictEqual(plan.units, [{ key: 'movie|m1', steps: 1, start: 1, prefix: [0, 1] }]);
	assert.strictEqual(plan.N_main, 1);
	assert.strictEqual(plan.N_checkpoints, 6);
});

test('a checkpoint exactly at 90% of the runtime is cut', () => {
	assert.deepStrictEqual(checkpointMinutes(100 * MIN, 15), [15, 30, 45, 60, 75]);
	assert.deepStrictEqual(checkpointMinutes(100 * MIN + 1, 15), [15, 30, 45, 60, 75, 90]);
	assert.deepStrictEqual(checkpointMinutes(10 * MIN, 9), []);
	assert.deepStrictEqual(checkpointMinutes(0, 15), []);
});

test('a timer of 0 means no checkpoints for that kind', () => {
	const plan = planSlot([movie('m1'), book('b1', [3 * 3600000])], { timesanity_movies: 0, timesanity_books: 30 });
	assert.deepStrictEqual(plan.entries[0].checkpoints, []);
	assert.deepStrictEqual(plan.entries[1].checkpoints, [30, 60, 90, 120, 150]);
});

test('albums and mixes: tracks of 30 s or more are locations, the albums timer covers both, the timeline is the tracks end to end', () => {
	const tracks = [20000, 30000, 200000, 400000];
	const plan = planSlot([album('a1', tracks), mix('pl:5:1', tracks)], { timesanity_albums: 5 });
	for (const e of plan.entries) {
		assert.strictEqual(e.main, 3, 'the 20 s track gets no location; 30 s exactly does');
		assert.deepStrictEqual(e.checkpoints, [5], '650 s total: 5m is before the 9.75 min cut, 10m is not');
	}
	assert.strictEqual(plan.N_main, 6);
});

test('the d field of an album does not move its checkpoints; the track sum does', () => {
	const a = album('a1', [600000, 600000]);
	a.d = 1;
	const plan = planSlot([a], { timesanity_albums: 5 });
	assert.deepStrictEqual(plan.entries[0].checkpoints, [5, 10, 15]);
});

test('a book has one finish location and checkpoints over its parts end to end', () => {
	const plan = planSlot([book('b1', [3600000, 3600000, 1800000])], { timesanity_books: 30 });
	assert.deepStrictEqual(plan.entries[0], { key: 'book|book:b1', unit: 'book|book:b1', step: 1, main: 1, checkpoints: [30, 60, 90, 120] });
});

test('episodes mode: steps are ceil(n/k), prefix[c] = min(c*k, n), and each episode steps by its (season, episode) place', () => {
	const eps = [episode('s', 2, 1), episode('s', 1, 3), episode('s', 1, 1), episode('s', 1, 2), episode('s', 2, 3), episode('s', 2, 2), episode('s', 3, 1)];
	const plan = planSlot(eps, { episodes_per_unlock: 3 });
	assert.deepStrictEqual(plan.units.map((u) => [u.key, u.steps, u.prefix]), [['show-ep3|s', 3, [0, 3, 6, 7]]]);
	const stepOf = Object.fromEntries(plan.entries.map((e, i) => [`${eps[i].sn}x${eps[i].en}`, e.step]));
	assert.deepStrictEqual(stepOf, { '1x1': 1, '1x2': 1, '1x3': 1, '2x1': 2, '2x2': 2, '2x3': 2, '3x1': 3 });
});

test('episodes mode with k = 1 and k = 12', () => {
	const one = planSlot(show('s', 5), { episodes_per_unlock: 1 });
	assert.deepStrictEqual(one.units[0], { key: 'show-ep1|s', steps: 5, start: 3, prefix: [0, 1, 2, 3, 4, 5] });
	assert.deepStrictEqual(one.entries.map((e) => e.step), [1, 2, 3, 4, 5]);
	const twelve = planSlot(show('s', 25), { episodes_per_unlock: 12 });
	assert.deepStrictEqual(twelve.units[0].prefix, [0, 12, 24, 25]);
	assert.strictEqual(twelve.units[0].steps, 3);
});

test('season mode: one step per season in the slot, prefix is the running episode count, specials are a season', () => {
	const eps = [...show('s', 2, 0), ...show('s', 3, 1), ...show('s', 2, 2), ...show('s', 1, 4)];
	const plan = planSlot(eps, { tv_unlock: 'season', starting_unlocks: 1 });
	assert.deepStrictEqual(plan.units, [{ key: 'show-season|s', steps: 4, start: 1, prefix: [0, 2, 5, 7, 8] }]);
	assert.deepStrictEqual(plan.entries.map((e) => e.step), [1, 1, 2, 2, 2, 3, 3, 4], 'season 4 is the fourth season present');
});

test('two shows are two units; the unit key follows contracts.unitKey', () => {
	const eps = [...show('a', 4), ...show('b', 2)];
	const plan = planSlot(eps, { episodes_per_unlock: 2 });
	assert.deepStrictEqual(plan.units.map((u) => u.key), ['show-ep2|a', 'show-ep2|b']);
	for (let i = 0; i < eps.length; i++) {
		assert.strictEqual(plan.entries[i].unit, contracts.unitKey(eps[i], { tvUnlock: 'episodes', episodesPerUnlock: 2 }));
	}
});

// A playlist cut into parts of `size` songs, as /apmedia yaml cuts it, listed in the order of `order`.
function playlistParts(pl, count, size, order = null) {
	const parts = [];
	for (let n = 1, part = 1; n <= count; n += size, part++) {
		const tr = Array.from({ length: Math.min(size, count - n + 1) }, (_, i) => [pl * 1000 + n + i, n + i, `Song ${n + i}`, 180000, pl * 2000 + n + i, 'Band']);
		parts.push({ k: 'mix', id: `pl:${pl}:${part}`, pl, part, t: `Mix ${pl} Part ${part}`, d: tr.length * 180000, tr });
	}
	return order ? order.map((part) => parts[part - 1]) : parts;
}

test('songs per unlock: a playlist\'s parts share one unit, each copy opens the next part by number, prefix[c] = c', () => {
	const parts = playlistParts(5, 12, 3, [3, 1, 4, 2]);
	const plan = planSlot([...parts, movie('m1')], { songs_per_unlock: 3, starting_unlocks: 2 });
	assert.deepStrictEqual(plan.units, [
		{ key: 'mix-songs3|5', steps: 4, start: 1, prefix: [0, 1, 2, 3, 4] },
		{ key: 'movie|m1', steps: 1, start: 1, prefix: [0, 1] },
	]);
	assert.deepStrictEqual(plan.entries.map((e) => e.step), [3, 1, 4, 2, 1], 'the part number, not the YAML order');
	assert.deepStrictEqual([plan.C, plan.S, plan.startOpen, plan.goal_count], [5, 2, 2, 4], 'each part is a title');
	for (let i = 0; i < parts.length; i++) {
		assert.strictEqual(plan.entries[i].unit, contracts.unitKey(parts[i], { songsPerUnlock: 3 }));
	}
});

test('songs per unlock 1 and 15; two playlists are two units; off keeps each part a unit of its own', () => {
	const one = planSlot(playlistParts(5, 4, 1), { songs_per_unlock: 1 });
	assert.deepStrictEqual(one.units[0], { key: 'mix-songs1|5', steps: 4, start: 3, prefix: [0, 1, 2, 3, 4] });
	const two = planSlot([...playlistParts(5, 30, 15), ...playlistParts(6, 15, 15)], { songs_per_unlock: 15, starting_unlocks: 1 });
	assert.deepStrictEqual(two.units.map((u) => [u.key, u.steps, u.start]), [['mix-songs15|5', 2, 1], ['mix-songs15|6', 1, 0]]);
	const off = planSlot(playlistParts(5, 30, 15));
	assert.deepStrictEqual(off.units.map((u) => [u.key, u.steps, u.prefix]), [['mix|pl:5:1', 1, [0, 1]], ['mix|pl:5:2', 1, [0, 1]]]);
	assert.deepStrictEqual(off.units.map((u) => u.key), playlistParts(5, 30, 15).map((e) => contracts.unitKey(e)), 'the unit key at the default');
});

test('a part longer than songs per unlock is refused in plan.py\'s words, and the option takes 0 to 15', () => {
	assert.throws(() => planSlot([movie('m1'), ...playlistParts(5, 15, 15)], { songs_per_unlock: 3 }),
		/^Error: entry 2 \(Mix 5 Part 1\) holds 15 tracks, more than songs_per_unlock 3 \(the YAML attached to \/apmedia yaml again, which cuts the playlist at 3, or songs_per_unlock 0 would help\)$/);
	assert.throws(() => planSlot(playlistParts(5, 6, 3, [2, 1]), { songs_per_unlock: 2 }), /^Error: entry 2 \(Mix 5 Part 1\) holds 3 tracks/, 'the first part by number');
	assert.strictEqual(planSlot(playlistParts(5, 7, 3), { songs_per_unlock: 3 }).C, 3, 'a shorter last part is fine');
	assert.strictEqual(resolveOptions({}).songs_per_unlock, 0);
	for (const bad of [-1, 16, 2.5, '3']) assert.throws(() => resolveOptions({ songs_per_unlock: bad }), /^RangeError: songs_per_unlock must be a whole number from 0 to 15\.$/, String(bad));
});

test('worked example: 3 books with starting_unlocks 1 open 1 and leave 2 locked', () => {
	const plan = planSlot([book('a', [3600000]), book('b', [3600000]), book('c', [3600000])], { starting_unlocks: 1 });
	assert.strictEqual(plan.C, 3);
	assert.strictEqual(plan.S, 1);
	assert.deepStrictEqual(plan.units.map((u) => u.start), [1, 0, 0]);
	assert.strictEqual(plan.startOpen, 1);
});

test('3 books at the default starting_unlocks (3) still leave one locked: S is at most C - 1', () => {
	const plan = planSlot([book('a', [3600000]), book('b', [3600000]), book('c', [3600000])]);
	assert.strictEqual(plan.S, 2);
	assert.deepStrictEqual(plan.units.map((u) => u.start), [1, 1, 0]);
});

test('worked example: 1 show of 24 episodes, k = 3, S = 3 opens E01 to E09', () => {
	const plan = planSlot(show('s', 24), { episodes_per_unlock: 3, starting_unlocks: 3 });
	assert.strictEqual(plan.C, 8);
	assert.strictEqual(plan.S, 3);
	assert.deepStrictEqual(plan.units[0].prefix[plan.units[0].start], 9);
	const open = plan.entries.filter((e) => e.step <= plan.units[0].start).length;
	assert.strictEqual(open, 9);
	assert.strictEqual(plan.startOpen, 9);
});

test('a single title opens: S never drops below 1', () => {
	const plan = planSlot([movie('m1')], { starting_unlocks: 1 });
	assert.strictEqual(plan.C, 1);
	assert.strictEqual(plan.S, 1);
	assert.strictEqual(plan.units[0].start, 1);
});

test('S is at least ceil(C / 50) so a long list never opens with one title', () => {
	const many = Array.from({ length: 120 }, (_, i) => movie(`m${i}`));
	const plan = planSlot(many, { starting_unlocks: 1 });
	assert.strictEqual(plan.S, 3);
});

test('starting copies go round robin over units in order of first appearance, never past the steps of a unit', () => {
	const entries = [...show('a', 9), movie('m1'), movie('m2')];
	const four = planSlot(entries, { episodes_per_unlock: 3, starting_unlocks: 4 });
	assert.deepStrictEqual(four.units.map((u) => [u.key, u.start]), [['show-ep3|a', 2], ['movie|m1', 1], ['movie|m2', 1]]);

	const capped = planSlot([...show('a', 9), movie('m1')], { episodes_per_unlock: 3, starting_unlocks: 3 });
	assert.deepStrictEqual(capped.units.map((u) => u.start), [2, 1]);

	const order = planSlot([movie('m2'), ...show('a', 3), movie('m1')], { episodes_per_unlock: 3, starting_unlocks: 1 });
	assert.deepStrictEqual(order.units.map((u) => [u.key, u.start]), [['movie|m2', 1], ['show-ep3|a', 0], ['movie|m1', 0]]);
});

test('Wild Tickets are clamped so Popcorn always covers the checkpoints', () => {
	const books = planSlot([book('a', [3600000]), book('b', [3600000]), book('c', [3600000])], { starting_unlocks: 1, wild_tickets: 5 });
	assert.strictEqual(books.N_main - (books.C - books.S), 1);
	assert.strictEqual(books.W, 1);

	const roomy = planSlot([album('a1', [60000, 60000, 60000, 60000]), movie('m1'), movie('m2')], { starting_unlocks: 1, wild_tickets: 2 });
	assert.strictEqual(roomy.W, 2);

	const short = planSlot([mix('pl:1:1', [10000, 10000]), mix('pl:1:2', [10000])], { starting_unlocks: 1, wild_tickets: 2 });
	assert.strictEqual(short.N_main, 0);
	assert.strictEqual(short.W, 0, 'a negative cap clamps to 0');
});

test('goal_count = max(1, floor(entries * goal_percent / 100))', () => {
	assert.strictEqual(planSlot([movie('m1')], { goal_percent: 1 }).goal_count, 1);
	const fifty = Array.from({ length: 50 }, (_, i) => movie(`m${i}`));
	assert.strictEqual(planSlot(fifty, { goal_percent: 80 }).goal_count, 40);
	assert.strictEqual(planSlot([movie('a'), movie('b'), movie('c')], { goal_percent: 80 }).goal_count, 2);
	assert.strictEqual(planSlot([movie('a'), movie('b'), movie('c')], { goal_percent: 100 }).goal_count, 3);
});

test('episodes sharing a (season, episode) pair keep their list order, like Python sorted()', () => {
	const eps = [episode('s', 1, 2, 24 * MIN, 'second-listed'), episode('s', 1, 1, 24 * MIN, 'tie-a'), episode('s', 1, 1, 24 * MIN, 'tie-b')];
	const plan = planSlot(eps, { episodes_per_unlock: 1 });
	assert.deepStrictEqual(plan.entries.map((e) => [e.key, e.step]), [['episode|second-listed', 3], ['episode|tie-a', 1], ['episode|tie-b', 2]]);
});

test('options also take Python integer choice and toggle values, and refuse anything out of range', () => {
	assert.strictEqual(resolveOptions({ tv_unlock: 1 }).tv_unlock, 'season');
	assert.strictEqual(resolveOptions({ checkpoint_items: 1 }).checkpoint_items, 'anything');
	assert.strictEqual(resolveOptions({ timesanity_strict: 1 }).timesanity_strict, true);
	assert.deepStrictEqual(resolveOptions({}), Object.fromEntries(Object.entries(contracts.OPTIONS).map(([k, s]) => [k, s.default])));
	assert.throws(() => resolveOptions({ starting_unlocks: 0 }), /starting_unlocks/);
	assert.throws(() => resolveOptions({ timesanity_books: 1441 }), /timesanity_books/);
	assert.throws(() => resolveOptions({ tv_unlock: 'weekly' }), /tv_unlock/);
	assert.throws(() => resolveOptions({ episodes_per_unlock: 2.5 }), /episodes_per_unlock/);
});

test('a title listed twice, an unknown kind, or an episode with no show id is refused', () => {
	assert.throws(() => planSlot([movie('m1'), movie('m1')]), /movie\|m1 is on the list twice/);
	assert.throws(() => planSlot([{ k: 'track', id: 'x' }]), /unknown kind/);
	assert.throws(() => planSlot([{ ...episode('s', 1, 1), sid: '' }]), /show id/);
	assert.throws(() => planSlot([{ ...album('a', [60000]), tr: [] }]), /at least one track/);
	assert.throws(() => planSlot([{ ...book('b', [60000]), pa: [] }]), /at least one part/);
});

test('the summary numbers: counts, locations, hours, start and the goal estimate', () => {
	const entries = [movie('m1', 120 * MIN), movie('m2', 60 * MIN), ...show('s', 6, 1).map((e) => ({ ...e, d: 30 * MIN })), book('b1', [4 * 3600000])];
	const plan = planSlot(entries, { starting_unlocks: 2, episodes_per_unlock: 3, timesanity_movies: 0, timesanity_episodes: 0, timesanity_books: 60 });
	assert.deepStrictEqual(plan.counts, { movie: 2, episode: 6, album: 0, mix: 0, book: 1 });
	assert.strictEqual(plan.shows, 1);
	assert.strictEqual(plan.entryCount, 9);
	assert.strictEqual(plan.locations, 9 + 3, 'one main each, book checkpoints at 60, 120, 180 (240 is past the cut)');
	assert.strictEqual(plan.hours, 2 + 1 + 3 + 4);
	assert.strictEqual(plan.S, 2);
	assert.strictEqual(plan.startOpen, 2, 'the two movies take the two starting copies');
	assert.strictEqual(plan.goal_count, 7);
	assert.strictEqual(plan.hoursToGoal, 10 * 7 / 9);
	assert.deepStrictEqual(plan.byKind.book, { entries: 1, main: 1, checkpoints: 3, ms: 4 * 3600000 });
});

test('the pool: useful items take the room the unlocks leave, trap_percentage of the filler is traps by weight, the rest snacks in turn', () => {
	const films = Array.from({ length: 6 }, (_, i) => movie(`m${i}`));
	const plan = planSlot(films, { trap_percentage: 40 });
	assert.deepStrictEqual([plan.W, plan.FF, plan.RC, plan.F, plan.T], [2, 1, 0, 30, 12], '6 watches, 3 unlocks in the pool: a room of 3');
	assert.deepStrictEqual(Object.values(plan.traps), [3, 3, 2, 1, 1, 1, 1]);
	assert.deepStrictEqual(Object.values(plan.snacks), [3, 3, 3, 3, 2, 2, 2]);
	const off = planSlot(films, { trap_percentage: 40, snack_variety: false });
	assert.deepStrictEqual(Object.values(off.snacks), [18, 0, 0, 0, 0, 0, 0]);
	assert.strictEqual(planSlot(films).T, 0, 'no traps by default');
	const zero = Object.fromEntries(Object.keys(contracts.TRAPS).map((key) => [`${key}_weight`, 0]));
	assert.throws(() => planSlot(films, { trap_percentage: 40, ...zero }),
		/^Error: trap_percentage 40 makes 12 of the list's 30 filler items traps, but every trap weight is 0 \(a trap weight above 0, or trap_percentage 0, would help\)$/);
	assert.strictEqual(planSlot(films, { trap_percentage: 3, ...zero }).T, 0, 'no trap due: the weights do not matter');
});

// A book of a series as /apmedia yaml writes one: se and sq after au; sq null for one with no number.
function seriesBook(w, sq, t = `Ember ${sq}`, au = 'Mara Holt', se = 'The Ember Saga') {
	const entry = { k: 'book', id: `book:${w}`, w, t, au, se };
	if (sq !== null) entry.sq = sq;
	return { ...entry, d: 60 * MIN, pa: [[300, 700, 60 * MIN]] };
}

const EMBER = 'book-series|mara holt\nthe ember saga';

test('book series order: the numbered books of a series share one unit and open in number order, one without a number keeps its own', () => {
	const listed = [seriesBook('s/3', 3), seriesBook('s/1', 1), seriesBook('s/2.5', 2.5), seriesBook('s/2', 2), seriesBook('s/x', null), book('o1', [60 * MIN])];
	const plan = planSlot(listed, { book_series_order: true });
	assert.deepStrictEqual(plan.units.map((u) => [u.key, u.steps, u.prefix]), [[EMBER, 4, [0, 1, 2, 3, 4]], ['book|book:s/x', 1, [0, 1]], ['book|book:o1', 1, [0, 1]]]);
	assert.deepStrictEqual(plan.entries.map((e) => e.step), [4, 1, 3, 2, 1, 1]);
	for (let i = 0; i < listed.length; i++) assert.strictEqual(plan.entries[i].unit, contracts.unitKey(listed[i], { bookSeriesOrder: true }));
	const off = planSlot(listed);
	assert.deepStrictEqual(off.units.map((u) => u.key), listed.map((e) => `book|${e.id}`));
	assert.deepStrictEqual([off.C, off.S, off.W, off.F, off.N_main], [plan.C, plan.S, plan.W, plan.F, plan.N_main], 'the option moves no count');
	assert.deepStrictEqual(planSlot([seriesBook('a/1', 1), seriesBook('a/2', 2), seriesBook('a/3', 3), seriesBook('a/4', 4)], { book_series_order: true, starting_unlocks: 3 }).units[0].start, 3, 'one copy per pass');
});

test('book series order: a tie on a number goes to the earlier title by code point, as Python compares strings, then to the earlier entry', () => {
	const astral = '\u{1F3AC} Cut';
	const replacement = '\uFFFD Cut';
	const listed = [seriesBook('t/b', 2, 'B'), seriesBook('t/1', 1), seriesBook('t/a', 2, 'A'), seriesBook('t/same2', 3, 'Same'), seriesBook('t/same1', 3, 'Same'),
		seriesBook('t/astral', 4, astral), seriesBook('t/fffd', 4, replacement), seriesBook('t/e', 5, '\u00C9clair'), seriesBook('t/z', 5, 'Zebra')];
	const plan = planSlot(listed, { book_series_order: true });
	assert.deepStrictEqual(Object.fromEntries(listed.map((e, i) => [e.w, plan.entries[i].step])),
		{ 't/1': 1, 't/a': 2, 't/b': 3, 't/same2': 4, 't/same1': 5, 't/fffd': 6, 't/astral': 7, 't/z': 8, 't/e': 9 },
		'U+FFFD before the astral title, Z before the accented E, as plan.py sorts them');
});

test('book progress: stageOf is plan.py\'s stage_of, a seam in the earlier stage, exact past 2^53 / 20 as well', () => {
	assert.deepStrictEqual([30, 60, 90, 120].map((m) => stageOf(m * MIN, 160 * MIN, 10)), [2, 4, 6, 8]);
	assert.deepStrictEqual([10, 20, 80].map((m) => stageOf(m * MIN, 100 * MIN, 10)), [1, 2, 8]);
	// Python's (450000000000000 * 20 + 10 ** 15 - 1) // 10 ** 15 is 9, and 10 for 5e14; in doubles the first sum rounds up to 10 ** 16.
	assert.deepStrictEqual([stageOf(450000000000000, 1e15, 20), stageOf(500000000000000, 1e15, 20)], [9, 10]);
});

test('book progress: every audiobook starts with a copy of its own, Book Progress takes the room before the useful items, and the books open at the start are counted apart', () => {
	const listed = [movie('m1', 100 * MIN), movie('m2', 100 * MIN), book('pride', [110 * MIN]), book('hobbit', [160 * MIN]), book('atlas', [878 * MIN])];
	const plan = planSlot(listed, { book_progress: true });
	assert.deepStrictEqual([plan.BP, plan.stages, plan.S, plan.S_books, plan.W, plan.FF, plan.RC, plan.displaced], [4, 5, 4, 3, 0, 0, 0, 3]);
	assert.deepStrictEqual(plan.units.map((u) => u.start), [1, 0, 1, 1, 1]);
	assert.deepStrictEqual([plan.startOpen, plan.startOpenMs, plan.startBooks], [1, 100 * MIN, 3], 'the books open to stage 1 apart from the titles open whole');
	assert.deepStrictEqual(plan.entries[2].stages, [2, 3, 5]);
	assert.ok(!('stages' in plan.entries[0]), 'a movie row has none');
	const off = planSlot(listed);
	assert.deepStrictEqual([off.BP, off.stages, off.S, off.S_books, off.startBooks, off.displaced, off.startOpen], [0, 0, 3, 0, 0, 0, 3]);
	assert.ok(!('stages' in off.entries[2]));
	assert.strictEqual(planSlot([movie('m1'), movie('m2')], { book_progress: true }).displaced, 0, 'no audiobook, nothing displaced');
});

test('book progress: a list left no room for one gives the books\' starts back, as plan.py deals it (only a hand-made list reaches it here)', () => {
	// Mixes with no track of 30 s, which entries.py refuses and the builder never writes, leave the book no room.
	const skit = (part) => ({ k: 'mix', id: `pl:9:${part}`, pl: 9, part, t: 'Skit', d: 20000, tr: [[90 + part, 1, 'Skit', 20000, 80 + part, 'Band']] });
	const plan = planSlot([book('b', [60 * MIN]), skit(1), skit(2)], { book_progress: true });
	assert.deepStrictEqual([plan.BP, plan.stages, plan.S_books, plan.S, plan.units.map((u) => u.start), plan.startBooks, plan.startOpen], [0, 0, 0, 2, [1, 1, 0], 0, 2]);
});

// Twin only: plan.py has no progressShort, which the builder's own-places warning reads (08-wave5.md 8.16).
test('book progress: progressShort when the list\'s own places cannot hold its Book Progress before they open its audiobooks', () => {
	const books = [book('pride', [110 * MIN]), book('hobbit', [160 * MIN]), book('atlas', [878 * MIN])];
	const alone = planSlot(books, { book_progress: true });
	assert.deepStrictEqual([alone.BP, alone.progressShort], [3, true], 'filler_only: the finishes need every Book Progress, and nothing else can hold one');
	const anything = planSlot(books, { book_progress: true, checkpoint_items: 'anything' });
	assert.deepStrictEqual([anything.BP, anything.progressShort], [3, false], 'checkpoints hold one each, by their stage less one');
	const watch = planSlot([movie('m1'), ...books], { book_progress: true, checkpoint_items: 'anything', timesanity_books: 0 });
	assert.deepStrictEqual([watch.BP, watch.progressShort], [4, false], 'a started movie\'s watch and five checkpoints for 4');
	const nine = [album('a9', Array(9).fill(60000)), ...books];
	const series = planSlot([...nine, seriesBook('s/1', 1), seriesBook('s/2', 2)], { book_progress: true, book_series_order: true });
	assert.deepStrictEqual([series.BP, series.progressShort], [9, false], 'a series\' later book holds none, and its copy costs the list nothing past it');
	const timed = (w, sq, minutes) => ({ ...seriesBook(w, sq), d: minutes * MIN, pa: [[300, 700, minutes * MIN]] });
	const steps = planSlot([timed('t/1', 1, 20), timed('t/2', 2, 130), timed('t/3', 3, 20)], { book_progress: true, book_series_order: true, checkpoint_items: 'anything' });
	assert.deepStrictEqual([steps.BP, steps.progressShort], [1, true],
		'the first book holds no stage-1 place, so the second book\'s copy has nowhere to sit before its two stage-1 checkpoints open');
	assert.strictEqual(planSlot(books).progressShort, false, 'with book_progress off');
	const films = planSlot([...Array.from({ length: 15 }, (_, i) => movie(`m${i}`)), book('b', [60 * MIN])], { book_progress: true });
	assert.deepStrictEqual([films.S, films.BP, films.progressShort], [4, 4, true], 'three started watches; a movie in the pool opens one watch for the one copy it costs');
	const tracks = planSlot([album('a1', Array(12).fill(60000)), ...books], { book_progress: true });
	assert.deepStrictEqual([tracks.BP, tracks.progressShort], [9, false], '12 tracks for 9');
	const episodes = planSlot([...show('s9', 9), ...books], { book_progress: true, episodes_per_unlock: 3 });
	assert.deepStrictEqual([episodes.units[0].start, episodes.BP, episodes.progressShort], [2, 9, true], 'six started watches, and the last step\'s three less the copy that opens them: 8 for 9');
	assert.strictEqual(planSlot([...show('s9', 9), ...books], { book_progress: true, episodes_per_unlock: 3, book_progress_stages: 9 }).progressShort, false, '8 for 8');
});

// The final review's C2 and C3 lists, each a seed that stops at Generate's fill alone: no place is open for the
// copy or the Book Progress that has to come first. The last three keep a walk's best count, walk a unit again
// once a unit listed after it opens the places it needs, and start a unit's next walk from its best step.
test('book progress: a copy in the pool needs a place free before its step opens, so a series whose started books hold no stage-1 place is short', () => {
	const anything = { book_progress: true, book_series_order: true, checkpoint_items: 'anything' };
	const timed = (w, sq, minutes, t, se) => ({ ...seriesBook(w, sq, t, 'Ann Writer', se), d: minutes * MIN, pa: [[300, 700, minutes * MIN]] });
	const coast = planSlot([timed('g/0.5', 0.5, 50, 'Prequel Novella', 'The Glass Coast'), timed('g/1', 1, 600, 'First Tide', 'The Glass Coast'),
		timed('g/2', 2, 600, 'Second Tide', 'The Glass Coast')], anything);
	assert.deepStrictEqual([coast.BP, coast.stages, coast.progressShort], [1, 2, true], 'the novella\'s one checkpoint is in stage 2, so First Tide\'s copy has nowhere to sit');
	const road = planSlot([...['a', 'b', 'c', 'd'].map((w) => book(w, [170 * MIN])), timed('r/1', 1, 120, 'Long Road One', 'Long Road'),
		timed('r/2', 2, 480, 'Long Road Two', 'Long Road'), timed('r/3', 3, 480, 'Long Road Three', 'Long Road')], anything);
	assert.deepStrictEqual([road.BP, road.stages, road.progressShort], [5, 6, true], 'each started book\'s first checkpoint is in stage 2, so no place holds the copy that opens Long Road Two');
	const dip = planSlot([movie('up', 96 * MIN), timed('d/1', 1, 20, 'Dip One', 'Dip Series'), timed('d/2', 2, 20, 'Dip Two', 'Dip Series'),
		timed('d/3', 3, 300, 'Dip Three', 'Dip Series')], { ...anything, timesanity_movies: 0 });
	assert.deepStrictEqual([dip.BP, dip.stages, dip.progressShort], [2, 3, true], 'the started watch holds the second book\'s copy, which opens nothing, so the third book\'s copy has nowhere to go');
	const peak = planSlot([movie('m1'), timed('p/1', 1, 20), timed('p/2', 2, 100), timed('p/3', 3, 20)], { ...anything, timesanity_movies: 0 });
	assert.deepStrictEqual([peak.BP, peak.progressShort], [2, false],
		'the watch holds the second book\'s copy, whose checkpoints in stages 1 and 2 give 2 for 2; the third book\'s copy, which opens nothing, would leave 1');
	const order = { ...anything, starting_unlocks: 1, timesanity_movies: 0, timesanity_episodes: 0, episodes_per_unlock: 2 };
	const saga = [timed('o/1', 1, 20), timed('o/2', 2, 20), timed('o/3', 3, 600)];
	for (const listed of [[movie('m1'), ...saga, ...show('g', 2)], [movie('m1'), ...show('g', 2), ...saga]]) {
		const plan = planSlot(listed, order);
		assert.deepStrictEqual([plan.BP, plan.units.find((u) => u.key === 'show-ep2|g').start, plan.progressShort], [3, 0, false],
			'the series\' second book opens nothing, so its copies need two free places; the show\'s copy makes the second, listed before or after the series');
	}
	const dry = planSlot([movie('m1'), timed('w/1', 1, 20), timed('w/2', 2, 100), timed('w/3', 3, 20), timed('w/4', 4, 20), timed('w/5', 5, 20), timed('w/6', 6, 600),
		...show('g', 2), book('x', [20 * MIN])], { ...order, book_progress_stages: 5 });
	assert.deepStrictEqual([dry.BP, dry.progressShort], [4, true],
		'the series\' first walk runs dry at its fourth book and the next starts from its best, the second: the watch, the show and the second book leave 3 free places for the copies of the third to sixth books, 3 for 4');
});

test('an empty list plans to nothing without throwing, and hands out no copies', () => {
	const plan = planSlot([]);
	assert.strictEqual(plan.C, 0);
	assert.strictEqual(plan.S, 0);
	assert.strictEqual(plan.N_main, 0);
	assert.deepStrictEqual(plan.units, []);
	assert.strictEqual(plan.startOpen, 0);
});

const CASES = path.join(__dirname, 'fixtures', 'apmedia', 'plan_cases.json');

test('every case plan.py wrote to plan_cases.json plans the same here', { skip: fs.existsSync(CASES) ? false : 'plan_cases.json is not written yet' }, () => {
	const cases = JSON.parse(fs.readFileSync(CASES, 'utf8'));
	assert.ok(Array.isArray(cases) && cases.length > 0);
	for (const c of cases) {
		const plan = planSlot(c.entries, c.options);
		const got = {
			C: plan.C, S: plan.S, W: plan.W, N_main: plan.N_main, N_checkpoints: plan.N_checkpoints, goal_count: plan.goal_count,
			FF: plan.FF, RC: plan.RC, F: plan.F, T: plan.T, BP: plan.BP, stages: plan.stages, S_books: plan.S_books,
			...('displaced' in c.expect ? { displaced: plan.displaced } : {}),
			traps: plan.traps, snacks: plan.snacks, units: plan.units, entries: plan.entries,
		};
		assert.deepStrictEqual(got, c.expect, c.name);
		assert.deepStrictEqual(Object.keys(plan.traps), Object.keys(contracts.TRAPS), `${c.name}: traps in table order`);
		assert.deepStrictEqual(Object.keys(plan.snacks), Object.keys(contracts.SNACKS), `${c.name}: snacks in table order`);
	}
});

// The count as first built for 8.16, before the final review's C2: a unit in the pool added the most its next
// steps give less the copies they cost, asking no free place of a copy. Free places for j = 1 to BP.
function freePlacesBefore(rows, units, BP, anything) {
	const needs = rows.map((r) => {
		const isBook = Array.isArray(r.stages);
		const out = new Array(r.main).fill(isBook ? BP : 0);
		if (anything) out.push(...(isBook ? r.stages.map((k) => k - 1) : r.checkpoints.map(() => 0)));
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
		for (const [u, byStep] of later) {
			let opened = 0;
			let best = 0;
			for (let t = u.start + 1; t <= u.steps; t++) {
				opened += byStep[t];
				best = Math.max(best, opened - (t - u.start));
			}
			free += best;
		}
		counts.push(free);
	}
	return counts;
}

// A fixed LCG, so every run draws the same lists.
function lcg(seed) {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 4294967296;
	};
}

// Book Progress on, films, a show, an album, audiobooks and one or two series in a shuffled order, many of the
// books too short for a checkpoint before stage 2.
function randomList(rand, n) {
	const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
	const pick = (values) => values[Math.floor(rand() * values.length)];
	const minutes = () => pick([20, 20, 25, 45, 130, 170, 300, 600]);
	const entries = [];
	for (let i = int(0, 2); i > 0; i--) entries.push(movie(`r${n}m${i}`, int(20, 150) * MIN));
	if (rand() < 0.5) for (let e = int(1, 7); e > 0; e--) entries.push(episode(`r${n}`, 1, e, int(10, 50) * MIN));
	if (rand() < 0.2) entries.push(album(`r${n}a`, Array(int(1, 6)).fill(200000)));
	for (let i = int(0, 3); i > 0; i--) entries.push(book(`r${n}b${i}`, [minutes() * MIN]));
	for (let s = int(1, 2); s > 0; s--) {
		for (let q = int(1, 4); q > 0; q--) {
			const m = minutes();
			entries.push({ ...seriesBook(`r${n}s${s}/${q}`, q, `Saga ${s} Book ${q}`, `Writer ${s}`, `Saga ${s}`), d: m * MIN, pa: [[300, 700, m * MIN]] });
		}
	}
	for (let i = entries.length - 1; i > 0; i--) {
		const k = Math.floor(rand() * (i + 1));
		[entries[i], entries[k]] = [entries[k], entries[i]];
	}
	return [entries, {
		book_progress: true,
		book_series_order: rand() < 0.85,
		checkpoint_items: rand() < 0.75 ? 'anything' : 'filler_only',
		book_progress_stages: int(2, 12),
		starting_unlocks: int(1, 4),
		episodes_per_unlock: int(1, 3),
		timesanity_movies: pick([0, 15, 30]),
		timesanity_episodes: pick([0, 10]),
		timesanity_books: pick([0, 10, 30, 60]),
	}];
}

function propertyLists() {
	const lists = fs.existsSync(CASES) ? JSON.parse(fs.readFileSync(CASES, 'utf8')).map((c) => [c.name, c.entries, c.options]) : [];
	const rand = lcg(20261210);
	for (let n = 0; n < 300; n++) lists.push([`random list ${n}`, ...randomList(rand, n)]);
	return lists;
}

test('book progress: asking a free place of each copy only lowers the count for each j, so a list short before stays short', () => {
	let counted = 0;
	let lowered = 0;
	for (const [name, entries, options] of propertyLists()) {
		const plan = planSlot(entries, options);
		if (plan.BP === 0) continue;
		counted += 1;
		const anything = plan.options.checkpoint_items === 'anything';
		const before = freePlacesBefore(plan.entries, plan.units, plan.BP, anything);
		const now = _internal.freePlaces(plan.entries, plan.units, plan.BP, anything);
		assert.strictEqual(now.length, plan.BP, name);
		for (let j = 1; j <= plan.BP; j++) assert.ok(now[j - 1] <= before[j - 1], `${name}: ${now[j - 1]} free places for j ${j}, ${before[j - 1]} before`);
		assert.strictEqual(plan.progressShort, now.some((free, i) => free < i + 1), `${name}: progressShort reads the count`);
		if (before.some((free, i) => free < i + 1)) assert.ok(plan.progressShort, `${name}: short before, so short now`);
		if (now.some((free, i) => free < before[i])) lowered += 1;
	}
	assert.ok(counted > 250 && lowered > 0, `${counted} lists with Book Progress, ${lowered} of them counted lower`);
});

// What freePlaces counts, by brute force: from the places the started rows open, every order of the pool units'
// steps in which each step's copy takes a place already free, and the most free places of need below j that any
// of them leaves. null when the units' positions are too many to try.
function mostFreePlaces(rows, units, BP, anything) {
	const byKey = new Map(units.map((u) => [u.key, u]));
	const counts = [];
	for (let j = 1; j <= BP; j++) {
		let started = 0;
		const gains = new Map();
		for (const r of rows) {
			const u = byKey.get(r.unit);
			const isBook = Array.isArray(r.stages);
			const needs = new Array(r.main).fill(isBook ? BP : 0);
			if (anything) needs.push(...(isBook ? r.stages.map((k) => k - 1) : r.checkpoints.map(() => 0)));
			const places = needs.filter((need) => need < j).length;
			if (r.step <= u.start) {
				started += places;
				continue;
			}
			// Each step starts at -1, the place its own copy takes.
			if (!gains.has(u)) gains.set(u, new Array(u.steps - u.start).fill(-1));
			gains.get(u)[r.step - u.start - 1] += places;
		}
		const chains = [...gains.values()];
		if (chains.reduce((size, chain) => size * (chain.length + 1), 1) > 100000) return null;
		const seen = new Set();
		let most = started;
		const stack = [[chains.map(() => 0), started]];
		while (stack.length > 0) {
			const [at, free] = stack.pop();
			const key = at.join();
			if (seen.has(key)) continue;
			seen.add(key);
			most = Math.max(most, free);
			if (free < 1) continue;
			chains.forEach((chain, i) => {
				if (at[i] < chain.length) stack.push([at.map((n, k) => (k === i ? n + 1 : n)), free + chain[at[i]]]);
			});
		}
		counts.push(most);
	}
	return counts;
}

test('book progress: the free places for each j are the most that any order of the pool\'s copies leaves, each copy taking a place already free', () => {
	let compared = 0;
	for (const [name, entries, options] of propertyLists()) {
		const plan = planSlot(entries, options);
		if (plan.BP === 0) continue;
		const anything = plan.options.checkpoint_items === 'anything';
		const most = mostFreePlaces(plan.entries, plan.units, plan.BP, anything);
		if (most === null) continue;
		compared += 1;
		assert.deepStrictEqual(_internal.freePlaces(plan.entries, plan.units, plan.BP, anything), most, name);
	}
	assert.ok(compared > 250, `${compared} lists compared`);
});
