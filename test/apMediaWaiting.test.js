// I26 (spec 6.2): waiting-on marks. With the slot's `waiting` switch on, the game asks the room once
// a seed and process, with one LocationScouts of exactly the client's missing locations and
// create_as_hint 0, what each location holds, and keeps the answer in memory only. The ready view of
// the slot's own player's private list marks the open titles whose unearned locations hold another
// player's key item (flags & 1) for a receiver who has not goaled or released, and their status sums
// those marks; nobody else's reply, no post and no log line carries a receiver's name.
//
// Harness: test/helpers/apMediaHarness.js with placements in the stand-in room: the Matrix's 15-minute
// checkpoint holds a key item for Watcher, Halloween's first checkpoint a filler for Watcher,
// Halloween [2003]'s watch id the slot's own item (an id no title opens with), and 1917's watch id (a
// locked title) a key item for Watcher. The room goes away by re-pointing the watch at a closed port.

const test = require('node:test');
const assert = require('node:assert');
const {
	contracts, setup, linkSlot, runtime, waitFor, slotData, reconnectNow, startApMediaServer,
	loc, ALL_LOCATIONS, START, SLOT, OWNER, FRIEND,
} = require('./helpers/apMediaHarness.js');

const MATRIX_KEY = 'movie|plex://movie/5d7768b2';
const HALLOWEEN_KEY = 'movie|rk:2002';
const PLACEMENTS = Object.freeze({
	[loc(48)]: { item: 77, player: 2, flags: 1 },
	[loc(57)]: { item: 88, player: 2, flags: 0 },
	[loc(63)]: { item: contracts.BASE_ID + 999, player: 1, flags: 1 },
	[loc(70)]: { item: 78, player: 2, flags: 1 },
});
const ON = 'Waiting-on marks are on for `ZackPlex`: they show in your private list and status once the room answers.';
const scouts = (h, server = h.server) => server.received.filter((p) => p.cmd === 'LocationScouts');
const rowsOf = (view) => view.groups.flatMap((g) => g.rows);
const marked = (view) => rowsOf(view).filter((r) => 'waiting' in r).map((r) => [r.entryKey, r.waiting]);
const waitingRow = (h, key, waitingFor = OWNER) => h.game.status(key, { waitingFor }).bindings[0].waiting;

async function settle(h) {
	await h.game._internal.idle();
	await new Promise((resolve) => setTimeout(resolve, 40));
}

async function dropAndReconnect(h, key) {
	const client = runtime(h, key).client;
	for (const socket of h.server.clientsOn(1)) socket.socket.terminate();
	await waitFor(() => !client.connected, 'the drop');
	reconnectNow(client);
	await waitFor(() => client.connected && client.inventoryKnown, 'the reconnect');
	await h.game._internal.idle();
}

async function scouted(h, key) {
	await waitFor(() => runtime(h, key).scout, 'the room\'s answer');
	await h.game._internal.idle();
}

test('with the switch on, one scout of exactly the missing locations goes out at a Connected, and none at a reconnect on the same seed', async (t) => {
	const h = await setup(t, { server: { placements: PLACEMENTS, checked: { 1: [loc(1)] } } });
	const key = await linkSlot(h);
	assert.deepStrictEqual(scouts(h), [], 'the switch is off');
	h.store.bindings.patch(key, { switches: { waiting: true } });
	await dropAndReconnect(h, key);
	await scouted(h, key);
	assert.deepStrictEqual(scouts(h), [{ cmd: 'LocationScouts', locations: ALL_LOCATIONS.filter((id) => id !== loc(1)), create_as_hint: 0 }]);
	assert.ok(h.logger.lines.some((l) => l.level === 'info' && l.text === `Plex Media: scouted 85 locations of ${SLOT} (kept in memory only).`));
	await dropAndReconnect(h, key);
	await settle(h);
	assert.strictEqual(scouts(h).length, 1);
});

test('a scout the room closes the socket on goes out once more after the reconnect, and no more', async (t) => {
	const h = await setup(t, { server: { placements: PLACEMENTS, scouts: 'close' } });
	const key = await linkSlot(h);
	const client = runtime(h, key).client;
	assert.strictEqual((await h.game.setSwitch(key, 'waiting', 'on')).message, ON);
	await waitFor(() => scouts(h).length === 1 && !client.connected, 'the closed socket');
	reconnectNow(client);
	await waitFor(() => scouts(h).length === 2, 'one new scout');
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.strictEqual(scouts(h).length, 2);
	assert.strictEqual(runtime(h, key).scout, null);
});

test('a process restart scouts again, a !restart does not, and a new seed drops the scout', async (t) => {
	const h = await setup(t, { server: { placements: PLACEMENTS } });
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'waiting', 'on');
	await scouted(h, key);
	h.game.stop();
	h.game.start({ discord: h.discord, bot: h.bot });
	await waitFor(() => h.game.status(key).bindings[0].inventoryKnown, 'the !restart');
	await settle(h);
	assert.strictEqual(scouts(h).length, 1, 'a !restart keeps the scout in memory');
	h.game.stop();
	h.game = h.make();
	h.game.start({ discord: h.discord, bot: h.bot });
	await waitFor(() => scouts(h).length === 2, 'the new process asks again');
	await scouted(h, key);

	const fresh = await startApMediaServer({
		seedName: 'Seed_NEW', slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START }, placements: PLACEMENTS,
	});
	t.after(() => fresh.close());
	h.monitor.put(0, { target: fresh.target }, 'repointed');
	await waitFor(() => h.game.status(key).bindings[0].state === 'stale', 'the stale state');
	assert.ok((await h.game.retry(key)).ok);
	await waitFor(() => scouts(h, fresh).length === 1, 'the new seed\'s scout');
	await waitFor(() => runtime(h, key).scout && runtime(h, key).scout.seed === 'Seed_NEW', 'its answer');
});

test('turning the switch on while connected sends the scout before it answers; until the room answers the note is pending, offline while down', async (t) => {
	const h = await setup(t, { server: { placements: PLACEMENTS, scouts: 'ignore' } });
	const key = await linkSlot(h);
	assert.strictEqual((await h.game.setSwitch(key, 'waiting', 'on')).message, ON);
	assert.ok(runtime(h, key).scouting, 'in flight before setSwitch answered');
	await waitFor(() => scouts(h).length === 1, 'the scout');
	const ready = h.game.list(key, 'ready', { waitingFor: OWNER });
	assert.strictEqual(ready.waitingNote, 'pending');
	assert.deepStrictEqual(marked(ready), []);
	await settle(h);
	assert.strictEqual(scouts(h).length, 1, 'one in flight is not asked again');
	h.monitor.put(0, { target: { kind: 'direct', host: '127.0.0.1', port: 9 } }, 'repointed');
	await h.game._internal.idle();
	assert.strictEqual(h.game.list(key, 'ready', { waitingFor: OWNER }).waitingNote, 'offline');
});

test('a slot with no missing location holds an empty scout and sends no LocationScouts', async (t) => {
	const h = await setup(t, { server: { checked: { 1: ALL_LOCATIONS } } });
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'waiting', 'on');
	const scout = runtime(h, key).scout;
	assert.ok(scout && scout.items.size === 0 && scout.seed === 'Seed_PLEX');
	assert.strictEqual(h.game.list(key, 'ready', { waitingFor: OWNER }).waitingNote, null);
	await settle(h);
	assert.deepStrictEqual(scouts(h), []);
});

test('the ready view marks the open title holding another player\'s key item, and nothing else', async (t) => {
	const h = await setup(t, { server: { placements: PLACEMENTS } });
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'waiting', 'on');
	await scouted(h, key);
	const ready = h.game.list(key, 'ready', { waitingFor: OWNER });
	assert.strictEqual(ready.waitingNote, null);
	assert.deepStrictEqual(marked(ready), [[MATRIX_KEY, { items: 1, players: ['Watcher'] }]], 'filler, the slot\'s own item and a locked title left out');
	assert.deepStrictEqual(waitingRow(h, key), { titles: 1, items: 1, players: ['Watcher'] }, '1917\'s key item adds nothing');
	for (const which of ['locked', 'done']) {
		const view = h.game.list(key, which, { waitingFor: OWNER });
		assert.ok(!('waitingNote' in view), which);
		assert.deepStrictEqual(marked(view), [], which);
	}

	h.monitor.done.add(2);
	assert.deepStrictEqual(marked(h.game.list(key, 'ready', { waitingFor: OWNER })), [], 'a receiver who goaled or released');
	assert.strictEqual(waitingRow(h, key), null);
	const doneSlots = h.monitor.doneSlots;
	delete h.monitor.doneSlots;
	assert.deepStrictEqual(marked(h.game.list(key, 'ready', { waitingFor: OWNER })), [[MATRIX_KEY, { items: 1, players: ['Watcher'] }]], 'a monitor without doneSlots');
	h.monitor.doneSlots = () => { throw new Error('down'); };
	assert.strictEqual(marked(h.game.list(key, 'ready', { waitingFor: OWNER })).length, 1, 'one that throws');
	h.monitor.doneSlots = doneSlots;
	h.monitor.done.clear();

	const res = await h.game.creditManual(key, MATRIX_KEY, { atMs: '16m' });
	assert.strictEqual(res.sent, 1, res.message);
	assert.deepStrictEqual(marked(h.game.list(key, 'ready', { waitingFor: OWNER })), [], 'an earned location');
	assert.strictEqual(waitingRow(h, key), null);
});

test('neither the locked nor the done view asks for a scout, and the ready view asks while connected', async (t) => {
	const h = await setup(t, { server: { placements: PLACEMENTS } });
	const key = await linkSlot(h);
	h.store.bindings.patch(key, { switches: { waiting: true } });
	for (const which of ['locked', 'done']) h.game.list(key, which, { waitingFor: OWNER });
	await settle(h);
	assert.deepStrictEqual(scouts(h), []);
	assert.strictEqual(h.game.list(key, 'ready', { waitingFor: OWNER }).waitingNote, 'pending');
	await waitFor(() => scouts(h).length === 1, 'the scout the ready view asked for');
});

test('the status names the receivers most key items first, then in slot order', async (t) => {
	const h = await setup(t, {
		server: {
			slots: [{ name: SLOT, game: contracts.GAME }, { name: 'Watcher', game: 'ChecksFinder' }, { name: 'Ana', game: 'ChecksFinder' }],
			placements: {
				[loc(48)]: { item: 77, player: 3, flags: 1 },
				[loc(56)]: { item: 79, player: 3, flags: 3 },
				[loc(57)]: { item: 80, player: 2, flags: 1 },
			},
		},
	});
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'waiting', 'on');
	await scouted(h, key);
	assert.deepStrictEqual(marked(h.game.list(key, 'ready', { waitingFor: OWNER })), [
		[MATRIX_KEY, { items: 1, players: ['Ana'] }],
		[HALLOWEEN_KEY, { items: 2, players: ['Watcher', 'Ana'] }],
	]);
	assert.deepStrictEqual(waitingRow(h, key), { titles: 2, items: 3, players: ['Ana', 'Watcher'] });
});

test('a receiver\'s name reaches no post, no log line and nobody else\'s reply', async (t) => {
	const h = await setup(t, { server: { placements: PLACEMENTS } });
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'waiting', 'on');
	await scouted(h, key);
	for (const waitingFor of [undefined, FRIEND]) {
		const ready = h.game.list(key, 'ready', waitingFor === undefined ? undefined : { waitingFor });
		assert.ok(!('waitingNote' in ready), String(waitingFor));
		assert.deepStrictEqual(marked(ready), [], String(waitingFor));
		assert.strictEqual(h.game.status(key, waitingFor === undefined ? undefined : { waitingFor }).bindings[0].waiting, null, String(waitingFor));
	}
	await h.game._internal.flushAll();
	assert.ok(!h.discord.posts.some((p) => p.content.includes('Watcher')));
	assert.ok(!h.logger.lines.some((l) => l.text.includes('Watcher')));
	assert.ok(h.events.every((e) => !JSON.stringify(e).includes('Watcher')));

	assert.strictEqual((await h.game.setSwitch(key, 'waiting', 'off')).message, 'Waiting-on marks are off for `ZackPlex`.');
	const off = h.game.list(key, 'ready', { waitingFor: OWNER });
	assert.ok(!('waitingNote' in off));
	assert.deepStrictEqual(marked(off), []);
	assert.strictEqual(waitingRow(h, key), null);
});

test('with the switch off no scout goes out at a Connected', async (t) => {
	const h = await setup(t, { server: { placements: PLACEMENTS } });
	const key = await linkSlot(h);
	await dropAndReconnect(h, key);
	await settle(h);
	assert.deepStrictEqual(scouts(h), []);
	assert.strictEqual(runtime(h, key).scout, null);
});

// World 0.4.1's Book Progress (8.19, Defaults for 0.4.1): a key item in a stage Book Progress has not
// opened marks nothing until that stage opens, as its check would only bank (test/helpers/apMediaWorld5.js:
// The Hobbit's 30-minute checkpoint is in stage 1, its 90-minute one in stage 3, its finish in stage 4).
test('with Book Progress a key item marks its book only once its stage is open', async (t) => {
	const W = require('./helpers/apMediaWorld5.js');
	const placements = {
		[W.HOBBIT.cps[0]]: { item: 77, player: 2, flags: 1 },
		[W.HOBBIT.cps[2]]: { item: 78, player: 2, flags: 1 },
		[W.HOBBIT.finish]: { item: 79, player: 2, flags: 1 },
	};
	const h = await setup(t, {
		sd: W.world5({ bookProgress: 4 }),
		start: W.start5({ bookProgress: 4 }),
		server: { locations: { 1: W.LOCATIONS5 }, placements },
	});
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'waiting', 'on');
	await scouted(h, key);
	const hobbit = () => marked(h.game.list(key, 'ready', { waitingFor: OWNER })).filter(([entryKey]) => entryKey === W.HOBBIT.key);
	const progress = async (n) => {
		h.server.pushItems(1, Array.from({ length: n }, () => ({ item: W.BOOK_PROGRESS, location: 999, player: 2, flags: 1 })));
		const want = (runtime(h, key).counts.units.get(W.BOOK_PROGRESS) || 0) + n;
		await waitFor(() => (runtime(h, key).counts.units.get(W.BOOK_PROGRESS) || 0) >= want, 'the Book Progress');
		await settle(h);
	};
	assert.deepStrictEqual(hobbit(), [[W.HOBBIT.key, { items: 1, players: ['Watcher'] }]], 'stage 1 open');
	assert.deepStrictEqual(waitingRow(h, key), { titles: 1, items: 1, players: ['Watcher'] });
	await progress(2);
	assert.deepStrictEqual(hobbit(), [[W.HOBBIT.key, { items: 2, players: ['Watcher'] }]], 'stage 3 open');
	assert.deepStrictEqual(waitingRow(h, key), { titles: 1, items: 2, players: ['Watcher'] });
	await progress(1);
	assert.deepStrictEqual(hobbit(), [[W.HOBBIT.key, { items: 3, players: ['Watcher'] }]], 'stage 4, the finish\'s');
	assert.deepStrictEqual(waitingRow(h, key), { titles: 1, items: 3, players: ['Watcher'] });
});
