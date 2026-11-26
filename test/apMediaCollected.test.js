// I24 (spec 6.1): a collect is not a watch. The binding keeps `own`, the location ids the slot earned
// itself, seeded whole at its first Connected and grown by every credit; a title the room checked
// whole while own lacks one of its main ids is collected. A collected title with checkpoints left, or
// any collected title under the `played` switch, reads open or locked again; the goal under `played`
// counts own's titles only, except while a polite exit runs or once the room released the slot; under
// timesanity strict only the slot's own checks stand for heard time (D22).
//
// Harness: test/helpers/apMediaHarness.js on slot_data_mixed.json (goal 15 of 19 titles; the Matrix,
// Halloween and Halloween [2003] open at the start, 1917 locked). Another player's collect is the
// stand-in room's checkFromElsewhere, made after the first Connected so that own does not hold it.
// The room goes away by re-pointing the watch at a closed port, and a process restart is a new game
// over the same store. Emoji are built from char codes, so the file stays ASCII.

const test = require('node:test');
const assert = require('node:assert');
const credit = require('../helpers/apMediaCredit.js');
const {
	contracts, setup, linkSlot, settledPosts, runtime, row, receive, waitFor, slotData, historyEvent, sessionSpan,
	reconnectNow, handTimers, startApMediaServer, loc, unit, WILD, MATRIX, HALLOWEEN, N1917, ALL_LOCATIONS, START, FIXTURE,
	SLOT, SEED, OWNER, MIN_MS,
} = require('./helpers/apMediaHarness.js');

const MATRIX_KEY = 'movie|plex://movie/5d7768b2';
const N1917_KEY = 'movie|rk:2004';
const OPEN = String.fromCodePoint(0x25b6, 0xfe0f);
const statusUpdates = (h) => h.server.received.filter((p) => p.cmd === 'StatusUpdate').length;
const locationChecks = (h) => h.server.received.filter((p) => p.cmd === 'LocationChecks').map((p) => p.locations);
const ownOf = (h, key) => credit.unpackIds(h.store.bindings.get(key).own);
const standingOf = (h, key, entryKey) => h.game._internal.standing(key, entryKey);
const song = (partId) => ({ artist: '', title: '', key: `/library/parts/${partId}/1/file.mp3` });
// The main location ids of the first n titles in list order (Discovery's three tracks count as one title).
const mains = (n) => FIXTURE.entries.slice(0, n).flatMap((e) => credit.entryLocations(e).main);

/** Another player's collect: the room checks the ids, and the slot's client hears it. */
async function elsewhere(h, key, ids) {
	h.server.checkFromElsewhere(1, ids);
	await waitFor(() => ids.every((id) => runtime(h, key).checked.has(id)), 'the room\'s checks');
	await h.game._internal.idle();
}

/** The queue settled and a moment for what it sent to reach the stand-in room. */
async function settle(h) {
	await h.game._internal.idle();
	await new Promise((resolve) => setTimeout(resolve, 40));
}

async function roomAway(h, key) {
	h.monitor.put(0, { target: { kind: 'direct', host: '127.0.0.1', port: 9 } }, 'repointed');
	await h.game._internal.idle();
	assert.strictEqual(row(h, key).inventoryKnown, false);
}

async function roomBack(h, key) {
	h.monitor.put(0, { target: h.server.target }, 'repointed');
	await waitFor(() => row(h, key).inventoryKnown, 'the room back');
	await h.game._internal.idle();
}

async function dropAndReconnect(h, key) {
	const client = runtime(h, key).client;
	for (const socket of h.server.clientsOn(1)) socket.socket.terminate();
	await waitFor(() => !client.connected, 'the drop');
	reconnectNow(client);
	await waitFor(() => client.connected && client.inventoryKnown, 'the reconnect');
	await h.game._internal.idle();
}

/** A process restart: a new game over the same store. */
function restart(h) {
	h.game.stop();
	h.game = h.make();
	h.game.start({ discord: h.discord, bot: h.bot });
}

async function relink(h) {
	const res = await h.game.link({ watchId: 0, slot: SLOT, userId: OWNER, by: OWNER });
	assert.ok(res.ok, res.message);
	await waitFor(() => row(h, res.binding.key).inventoryKnown, 'the relink');
	await h.game._internal.idle();
	return res.binding.key;
}

// --- the record ------------------------------------------------------------------------------

test('own is seeded at the first Connected from what the room had checked, and a credit adds what it sends', async (t) => {
	const h = await setup(t, { server: { checked: { 1: [loc(50)] } } });
	const key = await linkSlot(h);
	assert.strictEqual(h.store.bindings.get(key).own, credit.packIds([loc(50)]));
	await h.game._internal.handleEvent(historyEvent(2002));
	await h.game._internal.idle();
	assert.deepStrictEqual([...ownOf(h, key)].sort(), [loc(50), ...HALLOWEEN.ids].sort());
	assert.deepStrictEqual(h.store.bindings.get(key).ownNoted, []);
});

test('a binding stored before wave 3 credits with own null, and its next Connected seeds own whole, so nothing reads collected', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await h.game._internal.handleEvent(historyEvent(2002));
	await waitFor(() => HALLOWEEN.ids.every((id) => h.server.checkedOf(1).has(id)), 'Halloween checked');
	await h.game._internal.idle();
	h.store.bindings.patch(key, { own: null });
	await roomAway(h, key);
	await h.game._internal.handleEvent(historyEvent(MATRIX.rk));
	await h.game._internal.idle();
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.own, b.ownNoted, b.banked], [null, [], MATRIX.ids]);
	await roomBack(h, key);
	assert.strictEqual(h.store.bindings.get(key).own, credit.packIds([...HALLOWEEN.ids, ...MATRIX.ids]));
	for (const which of ['ready', 'locked', 'done']) assert.strictEqual(h.game.list(key, which).totals.collected, 0, which);
});

// A rollback to code that keeps no own (d07b1ee) credits and moves lastCredit on with own untouched;
// its checks reach the room while this game is stopped, and the room never says who checked.
test('after credit made by code that keeps no own, the next Connected seeds own again, notes and all, so what was finished meanwhile is the slot\'s own', async (t) => {
	for (const moved of [true, false]) {
		const h = await setup(t);
		const key = await linkSlot(h);
		h.game.stop();
		h.server.checkFromElsewhere(1, [...MATRIX.ids, loc(70)]);
		// A note from before the rollback, which the items would settle against the new own.
		h.store.bindings.patch(key, { ownNoted: [loc(70)] });
		if (moved) h.store.bindings.patch(key, { lastCredit: { at: h.clock, title: 'The Matrix (1999)' } });
		h.game = h.make();
		h.game.start({ discord: h.discord, bot: h.bot });
		await waitFor(() => row(h, key).inventoryKnown, 'the next Connected');
		await h.game._internal.idle();
		assert.strictEqual(standingOf(h, key, MATRIX_KEY).collected, !moved, `credit moved on: ${moved}`);
		assert.strictEqual(standingOf(h, key, N1917_KEY).collected, !moved, `1917, credit moved on: ${moved}`);
		assert.strictEqual(h.game.list(key, 'done').totals.collected, moved ? 0 : 2);
		const b = h.store.bindings.get(key);
		assert.deepStrictEqual([b.ownSeed, b.ownAt, b.ownNoted], [SEED, moved ? h.clock : 0, []]);
	}
});

// lastCredit.at is the credited play's own time, so a history row that code's poll read late moves
// lastCredit back.
test('credit made by code that keeps no own, dated before this game\'s last credit, still has the next Connected seed own again', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	h.clock += 60 * MIN_MS;
	await h.game._internal.handleEvent(historyEvent(2002, { at: h.clock }));
	await h.game._internal.idle();
	assert.strictEqual(h.store.bindings.get(key).ownAt, h.clock);
	h.game.stop();
	h.server.checkFromElsewhere(1, MATRIX.ids);
	h.store.bindings.patch(key, { lastCredit: { at: h.clock - 30 * MIN_MS, title: 'The Matrix (1999)' } });
	h.game = h.make();
	h.game.start({ discord: h.discord, bot: h.bot });
	await waitFor(() => row(h, key).inventoryKnown, 'the next Connected');
	await h.game._internal.idle();
	assert.strictEqual(standingOf(h, key, MATRIX_KEY).collected, false, 'the Matrix finished under that code is the slot\'s own');
	assert.strictEqual(h.game.list(key, 'done').totals.collected, 0);
	assert.strictEqual(h.store.bindings.get(key).ownAt, h.clock - 30 * MIN_MS);
});

test('an own stored with no tags reads as before: the next Connected keeps it, so a collect stays a collect', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await h.game._internal.handleEvent(historyEvent(2002));
	await h.game._internal.idle();
	h.store.bindings.patch(key, { ownSeed: null, ownAt: null });
	await elsewhere(h, key, MATRIX.ids);
	await dropAndReconnect(h, key);
	assert.strictEqual(standingOf(h, key, MATRIX_KEY).collected, true);
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.ownSeed, b.ownAt], [null, null]);
});

test('a credit before the first Connected after such a rollback leaves own out of date for that Connected', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	h.game.stop();
	h.server.checkFromElsewhere(1, MATRIX.ids);
	h.store.bindings.patch(key, { lastCredit: { at: h.clock, title: 'The Matrix (1999)' } });
	h.monitor.set(0, { target: { kind: 'direct', host: '127.0.0.1', port: 9 } });
	h.game = h.make();
	h.game.start({ discord: h.discord, bot: h.bot });
	h.clock += MIN_MS;
	await h.game._internal.handleEvent(historyEvent(2002, { at: h.clock }));
	await h.game._internal.idle();
	assert.deepStrictEqual(h.store.bindings.get(key).banked, HALLOWEEN.ids, 'banked before the first Connected');
	await roomBack(h, key);
	assert.strictEqual(standingOf(h, key, MATRIX_KEY).collected, false);
	assert.ok(HALLOWEEN.ids.every((id) => ownOf(h, key).has(id)));
	assert.strictEqual(h.store.bindings.get(key).ownAt, h.clock);
});

test('a credit keeps ownAt in step with lastCredit, so a reconnect seeds nothing again and a collect stays a collect', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await h.game._internal.handleEvent(historyEvent(2002));
	await h.game._internal.idle();
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.ownAt, b.ownSeed], [b.lastCredit.at, SEED]);
	await elsewhere(h, key, MATRIX.ids);
	await dropAndReconnect(h, key);
	assert.strictEqual(standingOf(h, key, MATRIX_KEY).collected, true);
});

// --- collected marks -------------------------------------------------------------------------

test('a collect of the Matrix\'s watch id marks it collected with 8 checkpoints left, open in the list, the status, progress and the Hinted block', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	h.monitor.setHints([{ finder: SLOT, receiver: 'Watcher', item: 'Sword', location: loc(48), priority: false }]);
	await elsewhere(h, key, [loc(47)]);
	const ready = h.game.list(key, 'ready');
	const rows = ready.groups[0].rows;
	const matrix = rows.find((r) => r.entryKey === MATRIX_KEY);
	assert.deepStrictEqual([matrix.status, matrix.collected, matrix.left], ['ready', true, 8]);
	const halloween = rows.find((r) => r.entryKey === HALLOWEEN.key);
	assert.ok(!('collected' in halloween) && !('left' in halloween), 'a row that is not collected keeps its keys');
	assert.deepStrictEqual(ready.totals, { ready: 3, locked: 16, done: 0, total: 19, collected: 1 });
	assert.strictEqual(ready.message, '`ZackPlex`: 3 ready, 16 locked, 0 done of 19; 1 checked by another player\'s collect.');
	const r = row(h, key);
	assert.deepStrictEqual(
		{ collected: r.collected, collectedDone: r.collectedDone, doneOwn: r.doneOwn, done: r.done, goalDone: r.goalDone, goalOwn: r.goalOwn, goalReached: r.goalReached, ready: r.ready, locked: r.locked },
		{ collected: 1, collectedDone: 0, doneOwn: 0, done: 0, goalDone: 1, goalOwn: false, goalReached: false, ready: 3, locked: 16 },
	);
	const progress = h.game.progress(key);
	assert.strictEqual(progress.open, ready.totals.ready);
	assert.ok(progress.picks.some((s) => s.entryKey === MATRIX_KEY));
	const hinted = ready.hinted.find((x) => x.entryKey === MATRIX_KEY);
	assert.deepStrictEqual([hinted.status, hinted.collected, hinted.left], ['ready', true, 8]);
	const s = standingOf(h, key, MATRIX_KEY);
	assert.deepStrictEqual([s.status, s.collected, s.collectedLeft], ['ready', true, 8]);
	assert.deepStrictEqual(h.game.list(key, 'done').totals.collected, 1, 'totals count it in every view');
});

test('a title whose every location another player\'s collect checked stays done, and its count outlasts the room going away', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await elsewhere(h, key, MATRIX.ids);
	const s = standingOf(h, key, MATRIX_KEY);
	assert.deepStrictEqual([s.status, s.collected, s.collectedLeft], ['done', true, 0]);
	let r = row(h, key);
	assert.deepStrictEqual([r.collected, r.collectedDone, r.doneOwn, r.done, r.goalReached], [1, 1, 0, 1, false]);
	h.store.bindings.patch(key, { goalSent: true });
	assert.strictEqual(row(h, key).goalReached, true);
	await roomAway(h, key);
	r = row(h, key);
	assert.deepStrictEqual([r.inventoryKnown, r.collectedDone, r.done], [false, 1, 1]);
	await roomBack(h, key);
	await elsewhere(h, key, ALL_LOCATIONS);
	assert.strictEqual(row(h, key).ready, 0, 'the trap test\'s premise: nothing left open');
});

test('a collected locked title with checkpoints left keeps its opener and takes a Wild Ticket; a fully collected one is done already', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await receive(h, key, WILD);
	await elsewhere(h, key, [loc(70), loc(78)]);
	const s = standingOf(h, key, N1917_KEY);
	assert.deepStrictEqual([s.status, s.collected, s.collectedLeft], ['locked', true, 7]);
	assert.ok(s.text.opener && s.text.opener.startsWith('It opens when **1917 (movie)** arrives. A Wild Ticket opens it:'), s.text.opener);
	const popcorn = await h.game.redeem(key, 'movie|rk:2005');
	assert.deepStrictEqual([popcorn.ok, popcorn.message], [false, '**Popcorn** is done already.']);
	assert.strictEqual(h.store.bindings.get(key).wildUsed, 0, 'nothing spent');
	const spent = await h.game.redeem(key, N1917_KEY);
	assert.ok(spent.ok, spent.message);
	assert.strictEqual(h.store.bindings.get(key).wildUsed, 1);
});

test('under strict a collected 1917 that reads locked is left out of the held-back titles, in status and progress alike', async (t) => {
	const h = await setup(t, { sd: slotData({ timesanity_strict: true }) });
	const key = await linkSlot(h);
	await h.game._internal.handleEvent(sessionSpan(N1917.rk, 0, 16 * MIN_MS));
	await h.game._internal.handleEvent(sessionSpan(N1917.rk, 20 * MIN_MS, 31 * MIN_MS));
	await h.game._internal.idle();
	assert.deepStrictEqual(h.store.bindings.get(key).banked, [loc(71)]);
	await elsewhere(h, key, [loc(70)]);
	assert.strictEqual(standingOf(h, key, N1917_KEY).status, 'locked');
	assert.strictEqual(row(h, key).heldBack, h.game.progress(key).held.length);
	assert.strictEqual(row(h, key).heldBack, 0);
});

// --- growth ----------------------------------------------------------------------------------

test('a play of a title another player\'s collect checked adds those ids to own as replayed, sending only what is new', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	const collected = MATRIX.ids.slice(0, 8);
	await elsewhere(h, key, collected);
	assert.strictEqual(standingOf(h, key, MATRIX_KEY).collected, true);
	const before = locationChecks(h).length;
	await h.game._internal.handleEvent(historyEvent(MATRIX.rk));
	await waitFor(() => h.server.checkedOf(1).has(loc(55)), 'the 120-minute checkpoint');
	await h.game._internal.idle();
	assert.deepStrictEqual(locationChecks(h).slice(before), [[loc(55)]]);
	assert.ok(collected.every((id) => ownOf(h, key).has(id)));
	assert.strictEqual(standingOf(h, key, MATRIX_KEY).collected, false);
});

test('a check by hand of a title another player\'s collect checked whole says it counts as the slot\'s own now', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await elsewhere(h, key, MATRIX.ids);
	const res = await h.game.creditManual(key, MATRIX_KEY);
	assert.strictEqual(res.message, '**The Matrix (1999)** counts as this slot\'s own now: another player\'s collect had checked it.');
	assert.ok(MATRIX.ids.every((id) => ownOf(h, key).has(id)));
	const again = await h.game.creditManual(key, MATRIX_KEY);
	assert.strictEqual(again.message, 'Nothing new: **The Matrix (1999)**\'s checks up to there were counted already.');
});

test('a credit whose fresh ids are all dropped still records its replayed ids, with no check and no line', async (t) => {
	const sd = slotData({ locked_watches: 'ignore' });
	sd.entries.find((e) => e.k === 'mix' && e.part === 2).tr[0][0] = 23004;
	const h = await setup(t, { sd });
	const key = await linkSlot(h);
	await receive(h, key, unit(6));
	await elsewhere(h, key, [loc(46)]);
	await settledPosts(h);
	const before = locationChecks(h).length;
	await h.game._internal.handleEvent(historyEvent(23004));
	await settle(h);
	assert.strictEqual(locationChecks(h).length, before);
	const own = ownOf(h, key);
	assert.ok(own.has(loc(46)) && !own.has(loc(3)) && !own.has(loc(5)));
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.pending, b.banked], [[], []]);
	const lines = (await settledPosts(h)).join('\n').split('\n');
	assert.ok(!lines.some((line) => line.startsWith(String.fromCharCode(0x2705))), lines.join('\n'));
	assert.strictEqual(h.events.filter((e) => e.kind === 'apmedia-credit').length, 0);
});

// --- the goal --------------------------------------------------------------------------------

test('with played off the goal counts collected titles, and with it on only the slot\'s own', async (t) => {
	for (const on of [false, true]) {
		const h = await setup(t);
		const key = await linkSlot(h);
		if (on) await h.game.setSwitch(key, 'played', 'on');
		await elsewhere(h, key, mains(15));
		await settle(h);
		const r = row(h, key);
		assert.strictEqual(statusUpdates(h), on ? 0 : 1, `played ${on}`);
		assert.deepStrictEqual([r.goalReached, r.goalOwn], on ? [false, true] : [true, false], `played ${on}`);
	}
});

test('under played, playing the collected title the goal needs sends it with no LocationChecks', async (t) => {
	const own = mains(15).filter((id) => id !== loc(47));
	const h = await setup(t, { server: { checked: { 1: own } } });
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'played', 'on');
	await elsewhere(h, key, MATRIX.ids);
	await settle(h);
	assert.strictEqual(statusUpdates(h), 0, 'fourteen of its own');
	const before = locationChecks(h).length;
	await h.game._internal.handleEvent(historyEvent(MATRIX.rk));
	await waitFor(() => statusUpdates(h) === 1, 'the goal');
	assert.strictEqual(locationChecks(h).length, before);
});

test('played turned off sends the goal the collected titles complete, and a goal sent goes again at every Connected', async (t) => {
	const own = mains(15).filter((id) => id !== loc(47));
	const h = await setup(t, { server: { checked: { 1: own } } });
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'played', 'on');
	await elsewhere(h, key, MATRIX.ids);
	await settle(h);
	assert.strictEqual(statusUpdates(h), 0);
	await h.game.setSwitch(key, 'played', 'off');
	await waitFor(() => statusUpdates(h) === 1, 'the goal at once');
	await h.game.setSwitch(key, 'played', 'on');
	await dropAndReconnect(h, key);
	await waitFor(() => statusUpdates(h) === 2, 'the goal again at the Connected');
});

test('a slot linked while its room is away has no index, and its goal reads not reached', async (t) => {
	const h = await setup(t);
	h.monitor.put(0, { target: { kind: 'direct', host: '127.0.0.1', port: 9 } }, 'repointed');
	await h.game._internal.idle();
	const res = await h.game.link({ watchId: 0, slot: SLOT, userId: OWNER, by: OWNER });
	assert.ok(res.ok, res.message);
	const r = row(h, res.binding.key);
	assert.deepStrictEqual([r.indexKnown, r.goalReached, r.goalDone, r.goalOwn], [false, false, null, false]);
});

test('under played the goal counts nothing while the inventory is unknown, and goes once the items come', async (t) => {
	const h = await setup(t, { sd: slotData({ goal_count: 1 }) });
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'played', 'on');
	await elsewhere(h, key, MATRIX.ids);
	await roomAway(h, key);
	await h.game._internal.handleEvent(historyEvent(MATRIX.rk));
	await h.game._internal.idle();
	assert.ok(MATRIX.ids.every((id) => ownOf(h, key).has(id)), 'replayed at once');
	let r = row(h, key);
	assert.deepStrictEqual([r.goalOwn, r.goalDone, r.goalReached], [true, null, false]);
	assert.strictEqual(statusUpdates(h), 0);
	await roomBack(h, key);
	await waitFor(() => statusUpdates(h) === 1, 'the goal after the items');
	r = row(h, key);
	assert.strictEqual(r.goalReached, true);
});

test('a released slot\'s goal counts every finished title and goes at its next Connected', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'played', 'on');
	await h.game._internal.handleEvent(historyEvent(2002));
	await h.game._internal.idle();
	await elsewhere(h, key, ALL_LOCATIONS);
	await settle(h);
	assert.strictEqual(statusUpdates(h), 0);
	assert.strictEqual(row(h, key).goalOwn, true);
	h.monitor.finished[SLOT] = { goaled: false, released: true };
	await dropAndReconnect(h, key);
	await waitFor(() => statusUpdates(h) === 1, 'the goal');
	const r = row(h, key);
	assert.deepStrictEqual([r.goalOwn, r.collected, r.goalReached], [false, 0, true]);
});

test('the minute tick sends a released slot\'s goal with no reconnect', async (t) => {
	const trapTimers = handTimers();
	const h = await setup(t, { game: { trapTimers } });
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'played', 'on');
	await elsewhere(h, key, ALL_LOCATIONS);
	await settle(h);
	assert.strictEqual(statusUpdates(h), 0);
	h.monitor.finished[SLOT] = { goaled: false, released: true };
	trapTimers.fire(60000);
	await h.game._internal.idle();
	await waitFor(() => statusUpdates(h) === 1, 'the goal');
});

test('played turned on for a released slot says the goal still counts every finished title', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	h.monitor.finished[SLOT] = { goaled: false, released: true };
	const on = await h.game.setSwitch(key, 'played', 'on');
	assert.strictEqual(on.message, 'The goal of `ZackPlex` now counts only titles it earned itself. The room released it, so the goal still counts every finished title.');
	const off = await h.game.setSwitch(key, 'played', 'off');
	assert.strictEqual(off.message, 'The goal of `ZackPlex` counts every finished title again, collected ones too.');
	delete h.monitor.finished[SLOT];
	assert.strictEqual((await h.game.setSwitch(key, 'played', 'on')).message, 'The goal of `ZackPlex` now counts only titles it earned itself.');
});

// --- the earning filter ----------------------------------------------------------------------

test('under played the earning filter keeps a collected track whose replay counts, never on a released slot, and drops it once replayed', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await receive(h, key, unit(1));
	await h.game.setSwitch(key, 'played', 'on');
	await elsewhere(h, key, [loc(2)]);
	const earns = () => h.game.earningFilter(OWNER).earns(song(230002));
	assert.strictEqual(earns(), true);
	h.monitor.finished[SLOT] = { goaled: false, released: true };
	assert.strictEqual(earns(), false, 'released');
	delete h.monitor.finished[SLOT];
	assert.strictEqual(earns(), true);
	await h.game.setSwitch(key, 'played', 'off');
	assert.strictEqual(earns(), false, 'only under played');
	await h.game.setSwitch(key, 'played', 'on');
	await h.game._internal.handleEvent(historyEvent(23002));
	await h.game._internal.idle();
	assert.ok(ownOf(h, key).has(loc(2)));
	assert.strictEqual(earns(), false, 'replayed');
});

test('a collected title that reads locked keeps no track in the earning filter', async (t) => {
	const h = await setup(t, { sd: slotData({ locked_watches: 'ignore' }) });
	const key = await linkSlot(h);
	await elsewhere(h, key, [loc(1), loc(2), loc(3)]);
	assert.strictEqual(h.game.earningFilter(OWNER).earns(song(230004)), false);
});

// --- own through the items, a restart and an unlink ------------------------------------------

test('under ignore a play while the inventory is unknown banks into own, and the items that find it locked take it out again', async (t) => {
	const h = await setup(t, { sd: slotData({ locked_watches: 'ignore' }) });
	const key = await linkSlot(h);
	await roomAway(h, key);
	await h.game._internal.handleEvent(historyEvent(N1917.rk));
	await h.game._internal.idle();
	let b = h.store.bindings.get(key);
	assert.deepStrictEqual(b.banked, N1917.ids);
	assert.ok(N1917.ids.every((id) => ownOf(h, key).has(id)));
	assert.deepStrictEqual([...b.ownNoted].sort(), [...N1917.ids].sort());
	await roomBack(h, key);
	b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.banked, b.ownNoted], [[], []]);
	assert.ok(N1917.ids.every((id) => !ownOf(h, key).has(id)));
	await elsewhere(h, key, [loc(70)]);
	assert.strictEqual(standingOf(h, key, N1917_KEY).collected, true);
});

test('the items take a locked title\'s dropped ids out of own whether the Connected seeded them or a credit noted them before a restart', async (t) => {
	await t.test('own null at the credit', async (t2) => {
		const h = await setup(t2, { sd: slotData({ locked_watches: 'ignore' }) });
		const key = await linkSlot(h);
		h.store.bindings.patch(key, { own: null });
		await roomAway(h, key);
		await h.game._internal.handleEvent(historyEvent(N1917.rk));
		await h.game._internal.idle();
		assert.deepStrictEqual([h.store.bindings.get(key).own, h.store.bindings.get(key).banked], [null, N1917.ids]);
		await roomBack(h, key);
		assert.ok(N1917.ids.every((id) => !ownOf(h, key).has(id)));
		await elsewhere(h, key, [loc(70)]);
		assert.strictEqual(standingOf(h, key, N1917_KEY).collected, true);
	});
	await t.test('own known, and a restart before the room is back', async (t2) => {
		const h = await setup(t2, { sd: slotData({ locked_watches: 'ignore' }) });
		const key = await linkSlot(h);
		await roomAway(h, key);
		await h.game._internal.handleEvent(historyEvent(N1917.rk));
		await h.game._internal.idle();
		restart(h);
		await roomBack(h, key);
		assert.ok(N1917.ids.every((id) => !ownOf(h, key).has(id)));
		await elsewhere(h, key, [loc(70)]);
		assert.strictEqual(standingOf(h, key, N1917_KEY).collected, true);
	});
});

test('a replayed id noted while the inventory is unknown outlives a restart, and the items take it out of own for a locked title', async (t) => {
	const h = await setup(t, { sd: slotData({ locked_watches: 'ignore' }) });
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'played', 'on');
	await elsewhere(h, key, [loc(70)]);
	await roomAway(h, key);
	await h.game._internal.handleEvent(historyEvent(N1917.rk));
	await h.game._internal.idle();
	let b = h.store.bindings.get(key);
	assert.deepStrictEqual(b.banked, N1917.ids.slice(1));
	assert.ok(N1917.ids.every((id) => ownOf(h, key).has(id)));
	assert.deepStrictEqual([...b.ownNoted].sort(), [...N1917.ids].sort());
	restart(h);
	await roomBack(h, key);
	b = h.store.bindings.get(key);
	assert.ok(N1917.ids.every((id) => !ownOf(h, key).has(id)));
	assert.deepStrictEqual(b.ownNoted, []);
	const s = standingOf(h, key, N1917_KEY);
	assert.deepStrictEqual([s.status, s.collected, s.collectedLeft], ['locked', true, 7]);
	assert.strictEqual(row(h, key).goalDone, 0);
});

test('with the inventory known a play of a collected locked title takes no replayed id', async (t) => {
	for (const policy of ['ignore', 'bank']) {
		const h = await setup(t, { sd: slotData({ locked_watches: policy }) });
		const key = await linkSlot(h);
		await h.game.setSwitch(key, 'played', 'on');
		await elsewhere(h, key, [loc(70)]);
		await h.game._internal.handleEvent(historyEvent(N1917.rk));
		await h.game._internal.idle();
		const own = ownOf(h, key);
		assert.ok(!own.has(loc(70)), policy);
		const b = h.store.bindings.get(key);
		if (policy === 'ignore') {
			assert.deepStrictEqual(b.banked, []);
			assert.ok(N1917.ids.slice(1).every((id) => !own.has(id)));
			const s = standingOf(h, key, N1917_KEY);
			assert.deepStrictEqual([s.status, s.collected, s.collectedLeft], ['locked', true, 7]);
			assert.strictEqual(row(h, key).goalDone, 0);
		} else {
			assert.deepStrictEqual(b.banked, N1917.ids.slice(1));
			assert.ok(N1917.ids.slice(1).every((id) => own.has(id)));
		}
	}
});

test('a credit while the inventory is unknown counts its replayed ids at once, and the next items settle them', async (t) => {
	await t.test('an open title keeps them', async (t2) => {
		const h = await setup(t2);
		const key = await linkSlot(h);
		await elsewhere(h, key, [loc(47)]);
		await roomAway(h, key);
		await h.game._internal.handleEvent(historyEvent(MATRIX.rk));
		await h.game._internal.idle();
		await roomBack(h, key);
		assert.ok(ownOf(h, key).has(loc(47)));
		assert.strictEqual(standingOf(h, key, MATRIX_KEY).collected, false);
	});
	// A new game whose first Connected has not come yet holds no room checks: the play banks every id.
	const afterRestart = async (t2, { sd = slotData({ locked_watches: 'ignore' }), collected = [loc(70)], before = null } = {}) => {
		const h = await setup(t2, { sd });
		const key = await linkSlot(h);
		if (before) await before(h, key);
		await elsewhere(h, key, collected);
		await roomAway(h, key);
		restart(h);
		await h.game._internal.handleEvent(historyEvent(N1917.rk));
		await h.game._internal.idle();
		return { h, key };
	};
	await t.test('under ignore, the watch id the room had checked leaves own', async (t2) => {
		const { h, key } = await afterRestart(t2);
		await roomBack(h, key);
		assert.ok(!ownOf(h, key).has(loc(70)));
		assert.strictEqual(standingOf(h, key, N1917_KEY).collected, true);
	});
	await t.test('under ignore, every id the room had checked leaves own, with nothing left banked', async (t2) => {
		const { h, key } = await afterRestart(t2, { collected: N1917.ids });
		await roomBack(h, key);
		assert.deepStrictEqual(h.store.bindings.get(key).banked, []);
		assert.ok(N1917.ids.every((id) => !ownOf(h, key).has(id)));
	});
	await t.test('under bank, the banked ids stay own and the checked watch id leaves', async (t2) => {
		const { h, key } = await afterRestart(t2, { sd: slotData() });
		await roomBack(h, key);
		assert.deepStrictEqual(h.store.bindings.get(key).banked, N1917.ids.slice(1));
		assert.ok(N1917.ids.slice(1).every((id) => ownOf(h, key).has(id)));
		assert.ok(!ownOf(h, key).has(loc(70)));
	});
	await t.test('under played, no goal at the new Connected or after its items', async (t2) => {
		const { h, key } = await afterRestart(t2, {
			sd: slotData({ goal_count: 2, locked_watches: 'ignore' }),
			before: async (hh, k) => {
				await hh.game.setSwitch(k, 'played', 'on');
				await hh.game._internal.handleEvent(historyEvent(2002));
				await waitFor(() => HALLOWEEN.ids.every((id) => hh.server.checkedOf(1).has(id)), 'Halloween checked');
				await hh.game._internal.idle();
			},
		});
		await roomBack(h, key);
		await settle(h);
		assert.strictEqual(statusUpdates(h), 0);
	});
});

test('an unlink with keep keeps own, and the relink restores it rather than seeding it; a retry onto a new seed seeds it afresh', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await h.game.creditManual(key, '1917');
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8);
	const own = h.store.bindings.get(key).own;
	assert.deepStrictEqual([...credit.unpackIds(own)].sort(), [...N1917.ids].sort());
	await h.game.unlink(key, OWNER, { keep: true });
	assert.strictEqual(h.store.archive.get(SEED, SLOT, OWNER).binding.own, own);
	h.server.checkFromElsewhere(1, [loc(47)]);
	await relink(h);
	assert.strictEqual(h.store.bindings.get(key).own, own, 'restored, not seeded');
	assert.strictEqual(standingOf(h, key, MATRIX_KEY).collected, true);

	const fresh = await startApMediaServer({
		seedName: 'Seed_NEW', slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START }, checked: { 1: [loc(56)] },
	});
	t.after(() => fresh.close());
	h.monitor.put(0, { target: fresh.target }, 'repointed');
	await waitFor(() => row(h, key).state === 'stale', 'the stale state');
	assert.ok((await h.game.retry(key)).ok);
	await waitFor(() => row(h, key).seedName === 'Seed_NEW' && row(h, key).inventoryKnown, 'the new seed');
	assert.strictEqual(h.store.bindings.get(key).own, credit.packIds([loc(56)]));
});

test('a slot whose only record is a collected title keeps nothing at an unlink, and its relink counts that title as its own', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await elsewhere(h, key, [loc(47)]);
	assert.strictEqual(standingOf(h, key, MATRIX_KEY).collected, true);
	const preview = await h.game.unlinkPreview(key);
	assert.strictEqual(preview.held, null);
	await h.game.unlink(key, OWNER, { keep: true });
	assert.deepStrictEqual(h.store.archive.list(), []);
	await relink(h);
	assert.ok(ownOf(h, key).has(loc(47)));
	assert.strictEqual(standingOf(h, key, MATRIX_KEY).collected, false);
	await h.game.setSwitch(key, 'played', 'on');
	assert.strictEqual(row(h, key).goalDone, 1);
});

test('a slot the room released shows no collected marks; one that only goaled keeps them, as does a monitor without slotFinished', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await elsewhere(h, key, [loc(47)]);
	const marks = () => h.game.list(key, 'ready').totals.collected;
	assert.strictEqual(marks(), 1);
	h.monitor.finished[SLOT] = { goaled: false, released: true };
	assert.strictEqual(marks(), 0);
	assert.strictEqual(standingOf(h, key, MATRIX_KEY).status, 'done');
	h.monitor.finished[SLOT] = { goaled: true, released: false };
	assert.strictEqual(marks(), 1);
	delete h.monitor.finished[SLOT];
	const slotFinished = h.monitor.slotFinished;
	delete h.monitor.slotFinished;
	assert.strictEqual(marks(), 1, 'a monitor without the accessor');
	h.monitor.slotFinished = () => { throw new Error('down'); };
	assert.strictEqual(marks(), 1, 'an accessor that throws');
	h.monitor.slotFinished = slotFinished;
	h.store.bindings.patch(key, { own: null });
	assert.strictEqual(marks(), 0, 'no own, no marks');
	await dropAndReconnect(h, key);
	assert.strictEqual(marks(), 0, 'own seeded whole');
	await elsewhere(h, key, [loc(56)]);
	assert.strictEqual(marks(), 1);
});

// --- the heard floor (D22) -------------------------------------------------------------------

for (const on of [false, true]) {
	test(`under strict a checkpoint another player's collect checked stands for no heard time (played ${on ? 'on' : 'off'})`, async (t) => {
		const h = await setup(t, { sd: slotData({ timesanity_strict: true }) });
		const key = await linkSlot(h);
		if (on) await h.game.setSwitch(key, 'played', 'on');
		await elsewhere(h, key, [loc(50)]);
		const s = h.game.progress(key, MATRIX_KEY).standing;
		assert.deepStrictEqual([s.heard.throughMs, s.distanceMs], [0, 900000]);
		const before = locationChecks(h).length;
		await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 0, MIN_MS));
		await settle(h);
		assert.strictEqual(locationChecks(h).length, before);
		await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 0, 15 * MIN_MS));
		await waitFor(() => h.server.checkedOf(1).has(loc(48)), 'the 15-minute checkpoint');
		await h.game._internal.idle();
		assert.deepStrictEqual(locationChecks(h).slice(before), [[loc(48)]]);
	});
}

test('under strict a Fast Forward starts where the slot\'s own checks reach, not at a checkpoint another player\'s collect checked', async (t) => {
	const h = await setup(t, { sd: slotData({ timesanity_strict: true }) });
	const key = await linkSlot(h);
	await elsewhere(h, key, [loc(50)]);
	h.server.pushItems(1, [{ item: contracts.IDS.fastForward, location: 999, player: 2, flags: 1 }]);
	await waitFor(() => runtime(h, key).counts && runtime(h, key).counts.useful.fastForward > 0, 'the Fast Forward');
	await h.game._internal.idle();
	const before = locationChecks(h).length;
	const res = await h.game.fastForward(key, MATRIX_KEY);
	assert.ok(res.message.includes(': The first 10m count as heard. That reaches no checkpoint yet.'), res.message);
	await settle(h);
	assert.strictEqual(locationChecks(h).length, before);
});

test('on a slot that is not strict a collected checkpoint is no floor for the hint line or the distance', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await elsewhere(h, key, [loc(50)]);
	assert.strictEqual(h.game._internal.describeHint({ watchId: 0, seedName: SEED, slot: SLOT, location: loc(48) }), `${OPEN} Open and not started: this check is at 15m.`);
	assert.strictEqual(h.game.progress(key, MATRIX_KEY).standing.distanceMs, 900000);
	h.store.bindings.patch(key, { own: null });
	assert.strictEqual(h.game._internal.describeHint({ watchId: 0, seedName: SEED, slot: SLOT, location: loc(48) }),
		`${OPEN} Open: checkpoints earned through 45m; this check is at 15m.`, 'own null keeps the earned floor');
});

test('under strict a collected checkpoint lifts no track to heard in the earning filter', async (t) => {
	const sd = slotData({ timesanity_strict: true });
	sd.entries.find((e) => e.k === 'album' && e.rk === 2300).cp = [[9, loc(4)], [10, loc(5)]];
	const h = await setup(t, { sd });
	const key = await linkSlot(h);
	await receive(h, key, unit(1));
	await elsewhere(h, key, [loc(1), loc(2), loc(4)]);
	const filter = h.game.earningFilter(OWNER);
	assert.deepStrictEqual([song(230001), song(230002)].map(filter.earns), [true, true]);
});

test('under strict a binding with own null keeps the earned floor, and the next Connected seeds own with that checkpoint', async (t) => {
	const h = await setup(t, { sd: slotData({ timesanity_strict: true }) });
	const key = await linkSlot(h);
	await elsewhere(h, key, [loc(50)]);
	h.store.bindings.patch(key, { own: null });
	assert.strictEqual(standingOf(h, key, MATRIX_KEY).heard.throughMs, 2700000);
	await dropAndReconnect(h, key);
	assert.ok(ownOf(h, key).has(loc(50)));
	assert.strictEqual(standingOf(h, key, MATRIX_KEY).heard.throughMs, 2700000);
});

test('under strict a check by hand is the slot\'s own, and its checkpoints keep a floor after the heard ranges are lost', async (t) => {
	const h = await setup(t, { sd: slotData({ timesanity_strict: true }) });
	const key = await linkSlot(h);
	await elsewhere(h, key, [loc(50)]);
	const res = await h.game.creditManual(key, MATRIX_KEY, { atMs: '30m' });
	assert.strictEqual(res.sent, 2, res.message);
	assert.ok(ownOf(h, key).has(loc(48)) && ownOf(h, key).has(loc(49)));
	await waitFor(() => h.server.checkedOf(1).has(loc(49)), 'the 30-minute checkpoint');
	h.game.stop();
	h.store.bindings.patch(key, { heard: {} });
	h.game = h.make();
	h.game.start({ discord: h.discord, bot: h.bot });
	await waitFor(() => row(h, key).inventoryKnown, 'the new game');
	await h.game._internal.idle();
	assert.strictEqual(standingOf(h, key, MATRIX_KEY).heard.throughMs, 1800000);
});

// A real collect or release follows its new ids with a RoomUpdate of every checked id of the world
// (W3-check C16), which holds nothing new for the slot.
test('the full RoomUpdate a real collect sends after its new ids changes nothing more', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await elsewhere(h, key, [loc(47)]);
	await settledPosts(h);
	const credits = h.events.filter((e) => e.kind === 'apmedia-credit').length;
	const before = { own: h.store.bindings.get(key).own, list: h.game.list(key, 'ready').totals };
	h.server.sendPacket({ cmd: 'RoomUpdate', checked_locations: [...h.server.checkedOf(1)] }, { slot: 1 });
	await settle(h);
	assert.strictEqual(h.events.filter((e) => e.kind === 'apmedia-credit').length, credits);
	assert.deepStrictEqual(await settledPosts(h), []);
	assert.strictEqual(statusUpdates(h), 0);
	assert.deepStrictEqual({ own: h.store.bindings.get(key).own, list: h.game.list(key, 'ready').totals }, before);
});
