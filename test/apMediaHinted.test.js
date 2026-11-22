// I27's game side (spec 5.4): hintedEntries leaves out avoid and done rows and reads priority from
// the hint's status, list() carries a Hinted block on its ready and locked views, and the `hint`
// describer gives the hint ping one line on where the slot stands with the hinted location.

const test = require('node:test');
const assert = require('node:assert');
const {
	contracts, setup, linkSlot, settledPosts, runtime, receive, waitFor, slotData, MATRIX, N1917, WILD, MIN_MS,
	sessionSpan, historyEvent, SLOT, SEED, unit, loc,
} = require('./helpers/apMediaHarness.js');

const MATRIX_KEY = 'movie|plex://movie/5d7768b2';
const BUFFERING = contracts.TRAPS.buffering.id;
const DASH = '\u2013';
const LOCKED = '\u{1F512}';
const WAIT = '\u23F3';
const OPEN = '\u25B6\uFE0F';
const DONE = '\u2705';

const hint = (location, receiver, item, extra = {}) => ({ finder: SLOT, receiver, item, location, where: `Location#${location}`, priority: false, status: 0, avoid: false, done: false, ...extra });
const ask = (h, location, extra = {}) => h.game._internal.describeHint({ watchId: 0, seedName: SEED, team: 0, slot: SLOT, slotId: 1, location, status: 0, ...extra });

async function slot(t, sd = slotData(), options = {}) {
	const h = await setup(t, { sd, ...options });
	const key = await linkSlot(h);
	await settledPosts(h);
	return { h, key };
}

async function pushItems(h, key, items, done) {
	h.server.pushItems(1, items.map((item) => ({ item, location: 999, player: 2, flags: 0 })));
	await waitFor(() => {
		const counts = runtime(h, key) && runtime(h, key).counts;
		return counts && done(counts);
	}, 'the pushed items');
	await h.game._internal.idle();
}

// --- the rows and the Hinted block --------------------------------------------------------------

test('an avoid row and a done row mark nothing, priority comes from the status, and the Hinted block lists every hinted title on the ready and locked views', async (t) => {
	const { h, key } = await slot(t);
	h.monitor.setHints([
		hint(MATRIX.ids[2], 'Ann', 'Key'),
		hint(loc(63), 'Bob', 'Shield', { status: 30 }),
		hint(loc(56), 'Cat', 'Map', { status: 20, avoid: true }),
		hint(N1917.ids[0], 'Dan', 'Sword', { done: true }),
		hint(N1917.ids[1], 'Eve', 'Lamp'),
	]);
	const ready = h.game.list(key, 'ready');
	const rows = Object.fromEntries(ready.groups[0].rows.map((r) => [r.entryKey, r]));
	assert.deepStrictEqual([rows[MATRIX_KEY].hinted, rows[MATRIX_KEY].hintedFor], [true, ['Ann']]);
	assert.deepStrictEqual([rows['movie|rk:2002'].hinted, rows['movie|rk:2002'].hintedFor], [false, []], 'the avoid row');
	assert.deepStrictEqual([rows['movie|rk:2003'].hinted, rows['movie|rk:2003'].hintedFor], [true, ['Bob']]);
	const expected = [
		{ entryKey: 'movie|rk:2003', ref: 'movie|rk:2003', title: 'Halloween (2018)', kind: 'movie', status: 'ready', unit: 'Halloween (2018) [2003]', step: 1, collected: false, hints: [{ receiver: 'Bob', item: 'Shield', priority: true }], tag: null },
		{ entryKey: MATRIX_KEY, ref: MATRIX_KEY, title: 'The Matrix (1999)', kind: 'movie', status: 'ready', unit: 'The Matrix (1999)', step: 1, collected: false, hints: [{ receiver: 'Ann', item: 'Key', priority: false }], tag: null },
		{ entryKey: 'movie|rk:2004', ref: 'movie|rk:2004', title: '1917', kind: 'movie', status: 'locked', unit: '1917 (movie)', step: 1, collected: false, hints: [{ receiver: 'Eve', item: 'Lamp', priority: false }], tag: null },
	];
	assert.deepStrictEqual(ready.hinted, expected, 'priority first, then list order, whatever the status');
	const locked = h.game.list(key, 'locked');
	assert.deepStrictEqual(locked.hinted, expected);
	assert.deepStrictEqual(locked.groups.find((g) => g.name === 'Movies').rows.find((r) => r.title === '1917').hintedFor, ['Eve'], 'the done row marks nothing');
	const done = h.game.list(key, 'done');
	assert.ok(done.ok);
	assert.strictEqual('hinted' in done, false);
	h.monitor.setHints([]);
	assert.deepStrictEqual(h.game.list(key, 'ready').hinted, []);
});

test('rows from a monitor without status, avoid or done are kept, with priority from the row', async (t) => {
	const { h, key } = await slot(t);
	h.monitor.setHints([
		{ finder: SLOT, receiver: 'Ann', item: 'Key', location: MATRIX.ids[0] },
		{ finder: SLOT, receiver: 'Bob', item: 'Shield', location: loc(56), priority: true },
	]);
	assert.deepStrictEqual(h.game.list(key, 'ready').hinted.map((r) => [r.entryKey, r.hints]), [
		['movie|rk:2002', [{ receiver: 'Bob', item: 'Shield', priority: true }]],
		[MATRIX_KEY, [{ receiver: 'Ann', item: 'Key', priority: false }]],
	]);
});

test('a hinted checkpoint a strict gap holds back carries the gap\'s tag', async (t) => {
	const { h, key } = await slot(t, slotData({ timesanity_strict: true }));
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 0, 16 * MIN_MS));
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 20 * MIN_MS, 31 * MIN_MS));
	await h.game._internal.idle();
	h.monitor.setHints([hint(MATRIX.ids[2], 'Ann', 'Key')]);
	assert.strictEqual(h.game.list(key, 'ready').hinted[0].tag, `gap 16:00${DASH}20:00, heard to 31:00`);
});

// --- the describer ------------------------------------------------------------------------------

test('the game registers its hint describer beside next', async (t) => {
	const { h } = await slot(t);
	assert.strictEqual(h.monitor.describers.length, 1);
	assert.strictEqual(h.monitor.describers[0].describer.hint, h.game._internal.describeHint);
	assert.strictEqual(h.monitor.describers[0].describer.next, h.game._internal.describeNext);
});

test('a locked title names what opens it: its unit, the step and how many arrived, and a Wild Ticket on hand', async (t) => {
	const sd = slotData();
	sd.units.find((u) => u.id === unit(13)).steps = 6;
	sd.entries.find((e) => e.rk === 2103).s = 3;
	const { h, key } = await slot(t, sd);
	assert.strictEqual(ask(h, N1917.ids[0]), `${LOCKED} Locked: **1917 (movie)** opens it.`);
	assert.strictEqual(ask(h, loc(26)), `${LOCKED} Locked: **Breaking Point: Next 3 Episodes** opens it (0 of 3 received).`);
	await receive(h, key, unit(13));
	await receive(h, key, WILD);
	assert.strictEqual(ask(h, loc(27)), `${LOCKED} Locked: **Breaking Point: Next 3 Episodes** opens it (1 of 3 received). A Wild Ticket opens it now: \`!apmedia redeem episode|rk:2103\`.`);
	assert.strictEqual(ask(h, N1917.ids[0]), `${LOCKED} Locked: **1917 (movie)** opens it. A Wild Ticket opens it now: \`!apmedia redeem movie|rk:2004\`.`);
});

test('a hinted location already earned says where its check waits: the bank, a trap, or the room', async (t) => {
	const { h, key } = await slot(t);
	await h.game._internal.handleEvent(historyEvent(N1917.rk));
	await h.game._internal.idle();
	assert.strictEqual(ask(h, N1917.ids[3]), `${LOCKED} Earned already, waiting for its unlock: **1917 (movie)** opens it.`);

	await pushItems(h, key, [BUFFERING], (c) => c.traps.buffering >= 1);
	await h.game._internal.handleEvent(historyEvent(MATRIX.rk));
	await h.game._internal.idle();
	const until = h.store.bindings.get(key).holdUntil;
	assert.strictEqual(ask(h, MATRIX.ids[0]), `${WAIT} Earned already: a trap holds it until <t:${Math.floor(until / 1000)}:t>.`);

	h.store.bindings.patch(key, { pending: [loc(57)] });
	assert.strictEqual(ask(h, loc(57)), `${WAIT} Earned already and sent: the room has not counted it yet.`);
	const client = runtime(h, key).client;
	for (const socket of h.server.clientsOn(1)) socket.socket.terminate();
	await waitFor(() => !client.connected, 'the drop');
	assert.strictEqual(ask(h, loc(57)), `${WAIT} Earned already: it goes out once \`${SLOT}\` is connected again.`);
});

test('an open checkpoint on a slot without strict says how far its checkpoints are earned', async (t) => {
	const { h, key } = await slot(t);
	assert.strictEqual(ask(h, MATRIX.ids[3]), `${OPEN} Open and not started: this check is at 45m.`);
	assert.ok((await h.game.creditManual(key, 'The Matrix', { atMs: '31m' })).ok);
	assert.strictEqual(ask(h, MATRIX.ids[3]), `${OPEN} Open: checkpoints earned through 30m; this check is at 45m.`);
	assert.strictEqual(ask(h, MATRIX.ids[0]), `${OPEN} Open (2h16m): this check comes when it is watched.`);
});

test('an open checkpoint under strict says what was heard, and a gap before it holds it', async (t) => {
	const { h } = await slot(t, slotData({ timesanity_strict: true }));
	assert.strictEqual(ask(h, loc(57)), `${OPEN} Open and not started: this check is at 15m.`);
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 0, 10 * MIN_MS));
	await h.game._internal.idle();
	assert.strictEqual(ask(h, MATRIX.ids[1]), `${OPEN} Open: heard through 10:00; this check is at 15m.`);
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 10 * MIN_MS, 16 * MIN_MS));
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 20 * MIN_MS, 31 * MIN_MS));
	await h.game._internal.idle();
	assert.strictEqual(ask(h, MATRIX.ids[2]), `${OPEN} Open, but held by a gap: heard through 16:00, then from 20:00; this check at 30m waits for that stretch.`);
	assert.strictEqual(ask(h, MATRIX.ids[4]), `${OPEN} Open, but held by a gap: heard through 16:00, then from 20:00; this check at 1h waits for that stretch.`);
});

test('only a gap before a checkpoint holds it', async (t) => {
	const { h, key } = await slot(t, slotData({ timesanity_strict: true }));
	h.store.bindings.patch(key, { heard: { 'movie|rk:2002': [[0, 16 * MIN_MS], [20 * MIN_MS, 31 * MIN_MS]] } });
	assert.strictEqual(ask(h, loc(57)), `${OPEN} Open: heard through 16:00; this check is at 15m.`);
	assert.strictEqual(ask(h, loc(58)), `${OPEN} Open, but held by a gap: heard through 16:00, then from 20:00; this check at 30m waits for that stretch.`);
});

test('a done title\'s checkpoint says it was not earned, or which gap holds it', async (t) => {
	const { h } = await slot(t, slotData({ timesanity_strict: true }));
	await h.game._internal.handleEvent(historyEvent(2002));
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 0, 16 * MIN_MS));
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 20 * MIN_MS, 31 * MIN_MS));
	await h.game._internal.handleEvent(historyEvent(MATRIX.rk));
	await h.game._internal.idle();
	assert.strictEqual(ask(h, loc(57)), `${DONE} Already watched; this check at 15m was not earned.`);
	assert.strictEqual(ask(h, MATRIX.ids[2]), `${DONE} Already watched, but held by a gap: heard through 16:00, then from 20:00; this check at 30m waits for that stretch.`);
});

test('a track says where it sits on its album, and a book when it counts', async (t) => {
	const { h, key } = await slot(t);
	await receive(h, key, unit(1));
	await receive(h, key, unit(4));
	assert.strictEqual(ask(h, loc(2)), `${OPEN} Open: this check is track 2 of 4, and 0 of its tracks are done.`);
	h.server.checkFromElsewhere(1, [loc(1)]);
	await waitFor(() => runtime(h, key).checked.has(loc(1)), 'the room counting track 1');
	assert.strictEqual(ask(h, loc(3)), `${OPEN} Open: this check is track 4 of 4, and 1 of its tracks is done.`);
	assert.strictEqual(ask(h, loc(12)), `${OPEN} Open (1h50m): this check comes when it is finished.`);
});

test('the describer says nothing without a known inventory, a known location, the seed, the slot or a crediting binding', async (t) => {
	const { h, key } = await slot(t);
	assert.ok(ask(h, MATRIX.ids[0]));
	assert.strictEqual(ask(h, 999999), null, 'a location outside the list');
	assert.strictEqual(ask(h, MATRIX.ids[0], { seedName: 'Seed_OTHER' }), null);
	assert.strictEqual(ask(h, MATRIX.ids[0], { slot: 'Watcher' }), null);
	assert.strictEqual(ask(h, MATRIX.ids[0], { seedName: null }), null);
	assert.strictEqual(h.game._internal.describeHint(null), null);
	assert.strictEqual(ask(h, MATRIX.ids[0], { slot: SLOT.toUpperCase() }) !== null, true, 'the slot in any case');
	h.server.checkFromElsewhere(1, [MATRIX.ids[0]]);
	await waitFor(() => runtime(h, key).checked.has(MATRIX.ids[0]), 'the room counting the watch');
	assert.strictEqual(ask(h, MATRIX.ids[0]), null, 'a location the room counted');
	const counts = runtime(h, key).counts;
	runtime(h, key).counts = null;
	assert.strictEqual(ask(h, MATRIX.ids[1]), null, 'the inventory not known');
	runtime(h, key).counts = counts;
	h.store.bindings.patch(key, { state: 'stale' });
	assert.strictEqual(ask(h, MATRIX.ids[1]), null, 'a stale binding');
});
