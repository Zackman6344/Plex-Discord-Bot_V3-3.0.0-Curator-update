// `!ap trackerhide` against a real room watch: a real client on the stand-in server, the room page
// and tracker stubbed as in the catch-up tests, and the multidata read faked at
// logic.readReceivers.
//
// What is pinned is what reaches the server: the `Set` the observer sends, its key and value, when
// it is sent again, and the clears. One watch keeps each list: with two watches of one room, or two
// rooms of one seed, the other watch neither writes nor clears it. archipelagoTrackerHide.test.js
// covers the pieces, and archipelagoLogicHide.test.js the read itself on the real worker.
//
// The room: SlotA (1) plays Divinity Original Sin 2, Watcher (2) is the slot the bot watches as,
// Third (3) has goaled, and Link (4) is an item link of Watcher and Third, which the server reports
// as goaled from the start, as a real one does. SlotA's world holds Third's item at 1001, Watcher's
// at 1002, its own at 1003 and the link's at 1004.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const ap = require('./helpers/apServer.js');
const stores = ap.useTempStores('trackerhideroom');
const { config, claims, monitor, setup, waitFor, USER, sleep } = require('./helpers/catchupRelay.js');
const logic = require('../helpers/archipelagoLogic.js');
const releases = require('../helpers/archipelagoReleases.js');
const trackerHide = require('../helpers/archipelagoTrackerHide.js');
const apCommand = require('../commands/archipelago.js');

test.after(() => stores.cleanup());

const DOS2 = 'Divinity Original Sin 2';
const KEY = 'plexbot_finished_0_1';
const OTHER = '444444444444444444';
const OWNER = '999999999999999999';
const SLOT_INFO = {
	1: { name: 'SlotA', game: DOS2, type: 1, group_members: [] },
	2: { name: 'Watcher', game: 'Other Game', type: 1, group_members: [] },
	3: { name: 'Third', game: 'Other Game', type: 1, group_members: [] },
	4: { name: 'Link', game: 'Other Game', type: 2, group_members: [2, 3] }
};
const RECEIVERS = [[1001, 3], [1002, 2], [1003, 1], [1004, 4]];

/**
 * The multidata read, answering SlotA's placements, and a record of every read and of any use of
 * the logic worker `!ap next` serves, which the tracker must never touch.
 */
function fakeReader(t, { result = null } = {}) {
	const reads = [];
	let acquired = 0;
	t.mock.method(logic, 'readReceivers', async (seed, slots) => {
		reads.push([...slots]);
		if (result) return result;
		return {
			ok: true,
			results: slots.map(slot => (slot === 1 ? { slot, receivers: RECEIVERS } : { slot, error: 'not a slot in this multiworld' }))
		};
	});
	t.mock.method(logic, 'acquire', async () => {
		acquired += 1;
		return { ok: false, reason: 'disabled', detail: 'not for the tracker' };
	});
	return { reads, acquired: () => acquired };
}

async function room(t, options = {}) {
	trackerHide.reset();
	const statuses = options.statuses || { 3: 30, 4: 30 };
	const ctx = await setup(t, {
		slots: options.slots || ['SlotA', 'Watcher', 'Third', 'Link'],
		slotInfo: options.slotInfo || SLOT_INFO,
		...options,
		statuses
	});
	ctx.goals = Object.values(statuses).filter(status => status === 30).length;
	if (options.answerGet !== false && ctx.goals > 0) await waitFor(() => ctx.entry().finished >= ctx.goals, 'the room\'s goals');
	return ctx;
}

/** A second watch of the same room, from another channel, connected and with the goals read. */
async function secondWatch(t, ctx, channelId = 'chan-2') {
	const { watch, outcome } = await monitor.addWatch({ target: ctx.watch.target.roomUrl, slot: 'Watcher', channelId }, 15000);
	assert.strictEqual(outcome, 'connected');
	t.after(() => monitor.removeWatch(watch.id));
	const entry = () => monitor.listWatches().find(e => e.watch.id === watch.id);
	await waitFor(() => entry() && entry().finished >= ctx.goals, 'the second watch\'s goals');
	return watch;
}

const sets = (ctx, key = KEY) => ctx.server.received.filter(p => p.cmd === 'Set' && p.key === key);
const valueOf = (packet) => packet.operations[0].value;
const lastValue = (ctx) => valueOf(sets(ctx)[sets(ctx).length - 1]);
const allSets = (ctx) => ctx.server.received.filter(p => p.cmd === 'Set');
// The record is the room's: its address and the seed found there.
const roomId = (ctx) => `${monitor.roomKey(ctx.watch.target)}|${ctx.seed}`;
const recordedSlots = (ctx) => [...trackerHide.recorded(roomId(ctx), 0).keys()];

const release = (slot) => ({
	cmd: 'PrintJSON', type: 'Release', team: 0, slot,
	data: [{ text: `Player ${slot} (Team #1) has released all remaining items from their world.` }]
});

async function turnedOn(ctx, slot = 'SlotA', { watchId = ctx.watch.id, userId = USER } = {}) {
	claims.claim({ watchId, slot, userId });
	const before = sets(ctx).length;
	await monitor.setTrackerHide(watchId, slot, true);
	if (slot === 'SlotA') await waitFor(() => sets(ctx).length > before, 'the key');
}

async function released(ctx, slot, watchId = ctx.watch.id) {
	ctx.server.sendPacket(release(slot));
	await waitFor(() => releases.heard(watchId, ctx.seed).has(slot), `slot ${slot}'s release`);
}

/** A restart as a fresh boot sees it: nothing in memory, and no release until the store puts it back. */
async function freshBoot(ctx) {
	releases.reset();
	trackerHide.reset();
	claims.reset();
	const state = monitor.restartWatch(ctx.watch.id);
	state.client.released.clear();
	await waitFor(() => ctx.entry().status === 'connected' && state.client.roomStateReadAt, 'the reconnect');
	return state;
}

const statusChange = (ctx, slot, value) => ctx.server.sendPacket({
	cmd: 'SetReply', key: `_read_client_status_0_${slot}`, value, original_value: 0
});

test('turned on, a Divinity slot gets its key: the checks whose items only go to finished slots', async (t) => {
	const ctx = await room(t);
	const reader = fakeReader(t);
	await turnedOn(ctx);

	const [set] = sets(ctx);
	assert.deepStrictEqual({ ...set, operations: undefined },
		{ cmd: 'Set', key: KEY, default: null, want_reply: false, operations: undefined });
	assert.deepStrictEqual(set.operations.map(o => o.operation), ['replace']);
	const value = valueOf(set);
	assert.strictEqual(value.version, 1);
	assert.strictEqual(value.seed, ctx.seed);
	assert.ok(Number.isInteger(value.updated) && Math.abs(value.updated - Date.now() / 1000) < 60, String(value.updated));
	assert.deepStrictEqual(value.finished_slots, [3], 'the item link reads as goaled and is no player');
	assert.deepStrictEqual(value.for_finished, [1001], 'Watcher is still playing, so neither its item nor the link\'s is listed');
	assert.deepStrictEqual(ctx.server.stored[KEY], value);
	assert.deepStrictEqual(reader.reads, [[1]]);
	assert.strictEqual(reader.acquired(), 0, 'the logic worker that serves !ap next is never asked');
	assert.deepStrictEqual(Object.fromEntries([...trackerHide.recorded(roomId(ctx), 0)].map(([s, f]) => [s, [...f]])), { 1: [3] });
});

test('a release adds what goes to the released slot, and an item link once every member is done', async (t) => {
	const ctx = await room(t);
	const reader = fakeReader(t);
	await turnedOn(ctx);

	await released(ctx, 2);
	await waitFor(() => sets(ctx).length === 2, 'the key after the release');
	assert.deepStrictEqual(lastValue(ctx).finished_slots, [2, 3]);
	assert.deepStrictEqual(lastValue(ctx).for_finished, [1001, 1002, 1004]);
	assert.deepStrictEqual(reader.reads, [[1]], 'placements are read once per seed and slot');
});

test('a goal heard live adds its slot too', async (t) => {
	const ctx = await room(t, { statuses: {} });
	fakeReader(t);
	await turnedOn(ctx);
	assert.deepStrictEqual(lastValue(ctx).for_finished, []);

	ctx.server.sendGoal(3);
	await waitFor(() => sets(ctx).length === 2, 'the key after the goal');
	assert.deepStrictEqual(lastValue(ctx).finished_slots, [3]);
	assert.deepStrictEqual(lastValue(ctx).for_finished, [1001]);
});

test('a 30 Set under the writable status spelling is no goal, and changes nothing in the key', async (t) => {
	// Any client in the room can Set `client_status_0_3`; only `_read_client_status_0_3` is the server's.
	const ctx = await room(t, { statuses: {} });
	fakeReader(t);
	await turnedOn(ctx);
	ctx.server.sendPacket({ cmd: 'SetReply', key: 'client_status_0_3', value: 30, original_value: 0 });
	await sleep(300);
	assert.strictEqual(sets(ctx).length, 1);
	assert.deepStrictEqual(lastValue(ctx).finished_slots, []);
});

test('nothing is written for a slot whose player has not turned it on, or whose game reads no key', async (t) => {
	const ctx = await room(t);
	const reader = fakeReader(t);
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	await turnedOn(ctx, 'Third');

	await released(ctx, 2);
	await sleep(300);
	assert.deepStrictEqual(allSets(ctx), []);
	assert.deepStrictEqual(reader.reads, []);
	assert.deepStrictEqual(recordedSlots(ctx), []);
});

test('an item link is never given a key, even one that plays Divinity Original Sin 2', async (t) => {
	const ctx = await room(t, { slotInfo: { ...SLOT_INFO, 4: { ...SLOT_INFO[4], game: DOS2 } } });
	const reader = fakeReader(t);
	await turnedOn(ctx, 'Link');
	await sleep(300);
	assert.deepStrictEqual(allSets(ctx), []);
	assert.deepStrictEqual(reader.reads, []);
});

test('nothing is written until this connection has read the room\'s goals', async (t) => {
	const ctx = await room(t, { answerGet: false });
	const reader = fakeReader(t);
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', true);
	await sleep(400);
	assert.deepStrictEqual(allSets(ctx), []);
	assert.deepStrictEqual(reader.reads, [], 'the multidata is not even read');
});

test('every connect writes the key again, with the releases heard before a restart', async (t) => {
	const ctx = await room(t);
	const reader = fakeReader(t);
	await turnedOn(ctx);
	await released(ctx, 2);
	await waitFor(() => sets(ctx).length === 2, 'the key after the release');

	await freshBoot(ctx);
	await waitFor(() => sets(ctx).length === 3, 'the key after the restart');
	assert.deepStrictEqual(lastValue(ctx).finished_slots, [2, 3], 'the release came back from the store');
	assert.deepStrictEqual(lastValue(ctx).for_finished, [1001, 1002, 1004]);
	assert.strictEqual(reader.reads.length, 2, 'a fresh boot reads the placements again');
});

test('a release the watch no longer remembers stays in the list, from the record', async (t) => {
	// A key's finished slots only grow: the record keeps what each key was written with, so a release
	// store that lost one, as a re-pointed watch's does, takes no check back off the tracker.
	const ctx = await room(t);
	fakeReader(t);
	await turnedOn(ctx);
	await released(ctx, 2);
	await waitFor(() => sets(ctx).length === 2, 'the key after the release');

	releases.forgetWatch(ctx.watch.id);
	await freshBoot(ctx);
	await waitFor(() => sets(ctx).length === 3, 'the key after the restart');
	assert.deepStrictEqual(releases.heard(ctx.watch.id, ctx.seed), new Set(), 'the watch has no release to go on');
	assert.deepStrictEqual(lastValue(ctx).finished_slots, [2, 3]);
	assert.deepStrictEqual(lastValue(ctx).for_finished, [1001, 1002, 1004]);
});

test('a socket that drops and comes back writes the key again, with nothing changed', async (t) => {
	// The restarts above build a new state; this is the same client dialling again after a drop,
	// as it does every time a hosted room cycles.
	const ctx = await room(t);
	fakeReader(t);
	const state = monitor.restartWatch(ctx.watch.id);
	await waitFor(() => ctx.entry().status === 'connected' && state.client.roomStateReadAt, 'the restart');
	await turnedOn(ctx);
	const before = sets(ctx).length;

	for (const socket of ctx.server.wss.clients) socket.terminate();
	await waitFor(() => state.client.reconnectTimer, 'the backoff timer');
	clearTimeout(state.client.reconnectTimer);
	state.client._open();
	await waitFor(() => sets(ctx).length === before + 1, 'the key written again');
	assert.deepStrictEqual(lastValue(ctx).for_finished, [1001]);
});

test('turning it off clears the key, and the record goes once the server confirms', async (t) => {
	const ctx = await room(t);
	fakeReader(t);
	await turnedOn(ctx);

	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', false);
	await waitFor(() => sets(ctx).length === 2, 'the clear');
	const clear = sets(ctx)[1];
	assert.strictEqual(valueOf(clear), null);
	assert.strictEqual(clear.want_reply, true);
	await waitFor(() => recordedSlots(ctx).length === 0, 'the record to go');
	assert.strictEqual(ctx.server.stored[KEY], null);

	await released(ctx, 2);
	await sleep(300);
	assert.strictEqual(sets(ctx).length, 2, 'nothing more is written for it');
});

test('a clear the server never confirms keeps its record, and is sent again on the next connect', async (t) => {
	const ctx = await room(t);
	fakeReader(t);
	await turnedOn(ctx);

	ctx.server.answerSets(false);
	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', false);
	await waitFor(() => sets(ctx).length === 2, 'the clear');
	await sleep(300);
	assert.deepStrictEqual(recordedSlots(ctx), [1]);
	await released(ctx, 2);
	await sleep(300);
	assert.strictEqual(sets(ctx).length, 2, 'sent once per connection, however often the room changes');

	ctx.server.answerSets(true);
	await freshBoot(ctx);
	await waitFor(() => sets(ctx).length === 3, 'the clear sent again');
	assert.strictEqual(valueOf(sets(ctx)[2]), null);
	await waitFor(() => recordedSlots(ctx).length === 0, 'the record to go');
});

test('a clear confirmed late, once the list is on again, leaves the record the key needs', async (t) => {
	// The confirmation of a clear can land after the list was turned back on, here or on another
	// watch of the room, and the key then in the room still needs its record.
	const ctx = await room(t);
	fakeReader(t);
	await turnedOn(ctx);
	ctx.server.answerSets(false);
	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', false);
	await waitFor(() => sets(ctx).length === 2, 'the clear');
	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', true);
	await waitFor(() => sets(ctx).length === 3, 'the key again');
	const confirmed = { cmd: 'SetReply', key: KEY, value: null, original_value: null, slot: 2 };
	ctx.server.sendPacket(confirmed);
	await sleep(200);
	assert.deepStrictEqual(recordedSlots(ctx), [1], 'this watch keeps it again');

	// The stand-in answers the newest socket, which is now the second watch's.
	await secondWatch(t, ctx);
	ctx.server.sendPacket(confirmed);
	await sleep(200);
	assert.deepStrictEqual(recordedSlots(ctx), [1], 'another watch keeps it');
});

test('turned off while the watch is between connections, the key is cleared once it is back', async (t) => {
	const ctx = await room(t);
	fakeReader(t);
	await turnedOn(ctx);

	const state = monitor.restartWatch(ctx.watch.id);
	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', false);
	assert.notStrictEqual(state.status, 'connected');
	await waitFor(() => sets(ctx).length === 2, 'the clear after the reconnect');
	assert.strictEqual(valueOf(sets(ctx)[1]), null);
	await waitFor(() => recordedSlots(ctx).length === 0, 'the record to go');
});

test('unclaiming the slot clears its key, and so does the slot changing hands', async (t) => {
	const ctx = await room(t);
	fakeReader(t);
	await turnedOn(ctx);
	monitor.releaseSlot(ctx.watch.id, 'SlotA');
	await waitFor(() => sets(ctx).length === 2, 'the clear after the unclaim');
	assert.strictEqual(valueOf(sets(ctx)[1]), null);

	await turnedOn(ctx);
	assert.notStrictEqual(lastValue(ctx), null);
	monitor.claimSlot(ctx.watch.id, 'SlotA', OTHER);
	await waitFor(() => sets(ctx).length === 4, 'the clear after the claim moved');
	assert.strictEqual(lastValue(ctx), null);
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'SlotA')), false);
});

test('removing the watch clears its key, and the next watch of the room confirms the clear', async (t) => {
	// The record belongs to the multiworld, so an unwatch that missed the clear leaves it for
	// whichever watch of the room comes next.
	const ctx = await room(t);
	fakeReader(t);
	await turnedOn(ctx);
	monitor.removeWatch(ctx.watch.id);
	await waitFor(() => sets(ctx).length === 2, 'the clear as the watch went');
	assert.strictEqual(valueOf(sets(ctx)[1]), null);
	assert.strictEqual(sets(ctx)[1].want_reply, false, 'the socket closes straight after');
	assert.deepStrictEqual(recordedSlots(ctx), [1]);

	const next = await secondWatch(t, ctx);
	await waitFor(() => recordedSlots(ctx).length === 0, 'the next watch\'s confirmed clear');
	assert.strictEqual(sets(ctx)[2].want_reply, true);
	monitor.removeWatch(next.id);
});

test('unwatching the watch that keeps the list lets another watch of the room confirm its clear', async (t) => {
	const ctx = await room(t);
	fakeReader(t);
	await turnedOn(ctx);
	await secondWatch(t, ctx);
	monitor.removeWatch(ctx.watch.id);
	await waitFor(() => recordedSlots(ctx).length === 0, 'the other watch\'s confirmed clear');
	assert.strictEqual(lastValue(ctx), null);
	assert.strictEqual(sets(ctx)[sets(ctx).length - 1].want_reply, true);
});

test('another watch of the room never writes or clears a list it does not keep, connected or not', async (t) => {
	// One watch keeps each list. The other watch's claims, and whether it has read the room yet, decide
	// nothing about it: the review found a watch acting on a part of the room's claims at start-up.
	const ctx = await room(t);
	fakeReader(t);
	await turnedOn(ctx);
	const other = await secondWatch(t, ctx);
	await sleep(300);
	assert.strictEqual(sets(ctx).length, 1, 'the second watch wrote nothing when it connected');

	// The keeping watch is refused at its next connect, so it is paused, and it has read nothing of
	// the room this run, as after a boot with its room unreachable. A refused connection has had its
	// RoomInfo, so the seed goes once the refusal is in.
	ctx.server.setRefuse(true);
	const state = monitor.restartWatch(ctx.watch.id);
	await waitFor(() => state.client.stopped, 'the refusal');
	state.client.seedName = null;
	state.client.slotNames = new Map();
	ctx.server.setRefuse(false);
	// To every socket still open, which is the other watch's: the stand-in sends to its newest.
	const broadcast = (packet) => {
		for (const socket of ctx.server.wss.clients) {
			if (socket.readyState === 1) socket.send(JSON.stringify([packet]));
		}
	};
	const before = sets(ctx).length;
	for (const value of [5, 10, 20]) broadcast({ cmd: 'SetReply', key: '_read_client_status_0_2', value, original_value: 0 });
	broadcast(release(2));
	await waitFor(() => releases.heard(other.id, ctx.seed).has(2), 'the other watch hearing the release');
	await sleep(300);
	assert.strictEqual(sets(ctx).length, before, 'the other watch cleared nothing and wrote nothing');
	assert.deepStrictEqual(recordedSlots(ctx), [1]);

	monitor.removeWatch(other.id);
	await sleep(200);
	assert.strictEqual(sets(ctx).length, before, 'nor did it as it went');
});

test('a second watch of the room cannot turn it on while the first keeps it', async (t) => {
	const ctx = await room(t);
	fakeReader(t);
	await turnedOn(ctx);
	const other = await secondWatch(t, ctx);
	claims.claim({ watchId: other.id, slot: 'SlotA', userId: USER });
	await assert.rejects(monitor.setTrackerHide(other.id, 'SlotA', true),
		new RegExp(`^Error: Watch #${ctx.watch.id} of this room keeps the list for \`SlotA\` already\\.$`));
	assert.strictEqual(claims.hidesInTracker(claims.find(other.id, 'SlotA')), false);
	assert.strictEqual(monitor.trackerHideStatus(other.id, 'SlotA').keptBy, ctx.watch.id);
	assert.strictEqual(monitor.trackerHideStatus(ctx.watch.id, 'SlotA').keptBy, null);
});

test('somebody else holding the slot on another watch of the room keeps it from being turned on', async (t) => {
	// Round 1's veto, from the saved claims: the bot cannot tell which of two people plays a slot,
	// and the list is its player's to publish.
	const ctx = await room(t);
	commandsOn(t);
	fakeReader(t);
	const other = await secondWatch(t, ctx);
	claims.claim({ watchId: other.id, slot: 'SlotA', userId: OTHER });
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	const id = String(ctx.watch.id);

	assert.strictEqual(said(await as(USER, 'trackerhide', id, 'SlotA', 'on')),
		`🔒 \`SlotA\` is also claimed by <@${OTHER}> on watch #${other.id} of this room, ` +
		'so the bot cannot tell whose list it is to publish. It keeps none until one of those claims goes.');
	await assert.rejects(monitor.setTrackerHide(ctx.watch.id, 'SlotA', true),
		new RegExp(`^Error: \`SlotA\` is also claimed by somebody else on watch #${other.id} of this room\\.$`));
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'SlotA')), false);
	assert.deepStrictEqual(monitor.trackerHideStatus(ctx.watch.id, 'SlotA').rival, { watchId: other.id, userId: OTHER });
	await sleep(200);
	assert.deepStrictEqual(allSets(ctx), []);

	// The same person holding it on both watches is no dispute.
	claims.claim({ watchId: other.id, slot: 'SlotA', userId: USER });
	assert.match(said(await as(USER, 'trackerhide', id, 'SlotA', 'on')), /^✅ `SlotA`: the bot now keeps a list/);
	await waitFor(() => sets(ctx).length === 1, 'the key');

	// Somebody else claiming it there afterwards takes nothing back, and on again stays on.
	claims.claim({ watchId: other.id, slot: 'SlotA', userId: OTHER });
	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', true);
	assert.match(said(await as(USER, 'trackerhide', id, 'SlotA', 'on')), /^✅ `SlotA`: the bot now keeps a list/);
	await sleep(200);
	assert.strictEqual(sets(ctx).length, 1);
	assert.notStrictEqual(lastValue(ctx), null);
});

test('two rooms of one seed keep their own lists, from their own finished slots', async (t) => {
	// A second room made from the seed page, or the seed hosted again for a test: one seed name, two
	// servers, each with its own goals and its own data storage.
	const ctx = await room(t);
	fakeReader(t);
	const other = await ap.startFakeServer({
		slots: ['SlotA', 'Watcher', 'Third', 'Link'], watchSlot: 2, seedName: ctx.seed,
		answerGet: true, statuses: { 2: 30, 4: 30 }, slotInfo: SLOT_INFO
	});
	t.after(() => ap.closeServer(other.wss));
	const { watch, outcome } = await monitor.addWatch({ target: `127.0.0.1:${other.port}`, slot: 'Watcher', channelId: 'chan-b' }, 15000);
	assert.strictEqual(outcome, 'connected');
	t.after(() => monitor.removeWatch(watch.id));
	await waitFor(() => monitor.listWatches().find(e => e.watch.id === watch.id).finished >= 2, 'the second room\'s goals');

	claims.claim({ watchId: watch.id, slot: 'SlotA', userId: USER });
	await monitor.setTrackerHide(watch.id, 'SlotA', true);
	const inB = () => other.received.filter(p => p.cmd === 'Set' && p.key === KEY);
	await waitFor(() => inB().length === 1, 'the second room\'s key');
	assert.deepStrictEqual(valueOf(inB()[0]).finished_slots, [2], 'its own goal, not the first room\'s');
	assert.deepStrictEqual(valueOf(inB()[0]).for_finished, [1002]);
	assert.deepStrictEqual(allSets(ctx), [], 'nothing went into the first room');

	// The same seed elsewhere may be this room under another address, so a second one is refused.
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	await assert.rejects(monitor.setTrackerHide(ctx.watch.id, 'SlotA', true), /keeps the list for `SlotA` already/);
	assert.strictEqual(monitor.trackerHideStatus(ctx.watch.id, 'SlotA').keptBy, watch.id);

	// Turned off there with the clear never confirmed, that room's record stays. The first room's
	// list, turned on now, owes nothing to it.
	other.answerSets(false);
	await monitor.setTrackerHide(watch.id, 'SlotA', false);
	await waitFor(() => inB().length === 2, 'the clear in the second room');
	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', true);
	await waitFor(() => sets(ctx).length === 1, 'the first room\'s key');
	assert.deepStrictEqual(lastValue(ctx).finished_slots, [3], 'its own goal, not the other room\'s');
	assert.deepStrictEqual(lastValue(ctx).for_finished, [1001]);
	assert.deepStrictEqual(recordedSlots(ctx), [1]);

	// The second room's key, its clear unconfirmed, is still that room's to clear: the list the first
	// room keeps is another room's.
	other.answerSets(true);
	monitor.restartWatch(watch.id);
	await waitFor(() => trackerHide.recorded(`${monitor.roomKey(watch.target)}|${ctx.seed}`, 0).size === 0, 'the second room\'s confirmed clear');
	assert.strictEqual(valueOf(inB()[inB().length - 1]), null);

	// Somebody else holding the slot in the other room counts too, for the same reason.
	claims.claim({ watchId: watch.id, slot: 'SlotA', userId: OTHER });
	assert.deepStrictEqual(monitor.trackerHideStatus(ctx.watch.id, 'SlotA').rival, { watchId: watch.id, userId: OTHER });
	monitor.removeWatch(watch.id);
});

test('a key whose record cannot be saved is never sent, and is not tried again on every status change', async (t) => {
	const ctx = await room(t);
	fakeReader(t);
	const saved = monitor.trackerTiming.retryMs;
	monitor.trackerTiming.retryMs = 60000;
	t.after(() => { monitor.trackerTiming.retryMs = saved; });
	const blocker = `${trackerHide.TRACKERHIDE_FILE}.tmp`;
	fs.mkdirSync(blocker, { recursive: true });
	t.after(() => fs.rmSync(blocker, { recursive: true, force: true }));
	const noted = t.mock.method(trackerHide, 'noteWritten');

	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', true);
	await waitFor(() => monitor.trackerHideStatus(ctx.watch.id, 'SlotA').problem, 'the attempt');
	assert.strictEqual(monitor.trackerHideStatus(ctx.watch.id, 'SlotA').problem, 'unrecorded');
	for (const value of [5, 10, 20]) statusChange(ctx, 2, value);
	await sleep(400);
	assert.strictEqual(noted.mock.callCount(), 1);
	assert.deepStrictEqual(allSets(ctx), []);
});

test('with no placements to be had, nothing is written, the status says why, and it backs off', async (t) => {
	const ctx = await room(t);
	const saved = monitor.trackerTiming.retryMs;
	monitor.trackerTiming.retryMs = 500;
	t.after(() => { monitor.trackerTiming.retryMs = saved; });
	const reader = fakeReader(t, { result: { ok: false, reason: 'not-generated-here', detail: 'no output zip' } });

	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', true);
	await waitFor(() => reader.reads.length === 1, 'the first read');
	for (const value of [5, 10, 20]) statusChange(ctx, 2, value);
	await sleep(200);
	assert.strictEqual(reader.reads.length, 1, 'status changes inside the back-off read nothing');
	await waitFor(() => reader.reads.length >= 2, 'the try after the back-off');
	assert.deepStrictEqual(allSets(ctx), []);
	assert.deepStrictEqual(recordedSlots(ctx), [], 'nothing recorded that was never written');
	assert.deepStrictEqual(monitor.trackerHideStatus(ctx.watch.id, 'SlotA'),
		{ connected: true, written: null, problem: 'not-generated-here', keptBy: null, rival: null });
	assert.strictEqual(reader.acquired(), 0);
});

test('a slot the multidata has no placements for is not read again', async (t) => {
	const ctx = await room(t);
	const reader = fakeReader(t, { result: { ok: true, results: [{ slot: 1, error: 'not a slot in this multiworld' }] } });
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', true);
	await waitFor(() => monitor.trackerHideStatus(ctx.watch.id, 'SlotA').problem, 'the attempt');
	assert.strictEqual(monitor.trackerHideStatus(ctx.watch.id, 'SlotA').problem, 'no-placements');
	await released(ctx, 2);
	await sleep(300);
	assert.strictEqual(reader.reads.length, 1);
});

test('one read of a seed runs at a time, whichever watches ask', async (t) => {
	const ctx = await room(t, {
		slots: ['SlotA', 'Watcher', 'Third', 'Link', 'SlotE', 'SlotF'],
		slotInfo: {
			...SLOT_INFO,
			5: { name: 'SlotE', game: DOS2, type: 1, group_members: [] },
			6: { name: 'SlotF', game: DOS2, type: 1, group_members: [] }
		}
	});
	const reads = [];
	let running = 0;
	let most = 0;
	let release;
	const held = new Promise(resolve => { release = resolve; });
	t.after(() => release());
	t.mock.method(logic, 'readReceivers', async (seed, slots) => {
		reads.push(slots.join(','));
		running += 1;
		most = Math.max(most, running);
		if (reads.length === 1) await held;
		else await sleep(50);
		running -= 1;
		return { ok: true, results: slots.map(slot => ({ slot, receivers: [[1000 + slot, 3]] })) };
	});
	const second = await secondWatch(t, ctx);
	const third = await secondWatch(t, ctx, 'chan-3');
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	claims.claim({ watchId: second.id, slot: 'SlotE', userId: USER });
	claims.claim({ watchId: third.id, slot: 'SlotF', userId: USER });

	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', true);
	await waitFor(() => reads.length === 1, 'the first read');
	await monitor.setTrackerHide(second.id, 'SlotE', true);
	await monitor.setTrackerHide(third.id, 'SlotF', true);
	await sleep(100);
	assert.deepStrictEqual(reads, ['1'], 'the other two wait for it');
	release();
	await waitFor(() => ['plexbot_finished_0_5', 'plexbot_finished_0_6'].every(key => sets(ctx, key).length === 1), 'every key');
	assert.strictEqual(most, 1, 'never two reads of the seed at once');
	assert.deepStrictEqual([...reads].sort(), ['1', '5', '6']);
});

test('a fix to the install or its Python lifts the read\'s back-off at once', async (t) => {
	// A /config save reaches logic.configChanged() through applyConfig, and a changed Python or
	// install tells the monitor through logic.onSettingsChanged.
	const ctx = await room(t);
	const saved = monitor.trackerTiming.retryMs;
	monitor.trackerTiming.retryMs = 60000;
	const python = config.archipelagoPython;
	logic.configChanged();
	t.after(() => {
		monitor.trackerTiming.retryMs = saved;
		config.archipelagoPython = python;
		logic.configChanged();
	});
	let fixed = false;
	const reads = [];
	t.mock.method(logic, 'readReceivers', async (seed, slots) => {
		reads.push([...slots]);
		return fixed
			? { ok: true, results: [{ slot: 1, receivers: RECEIVERS }] }
			: { ok: false, reason: 'no-python', detail: 'Python 3.13 is needed' };
	});
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', true);
	await waitFor(() => monitor.trackerHideStatus(ctx.watch.id, 'SlotA').problem === 'no-python', 'the failed read');
	statusChange(ctx, 2, 20);
	await sleep(200);
	assert.strictEqual(reads.length, 1, 'backed off');

	fixed = true;
	logic.configChanged();
	await sleep(200);
	assert.strictEqual(reads.length, 1, 'a save that changed neither is no fix');
	config.archipelagoPython = 'C:\\Python313\\python.exe';
	assert.strictEqual(logic.configChanged(), true);
	await waitFor(() => sets(ctx).length === 1, 'the key, without the ten minutes');
	assert.strictEqual(reads.length, 2);
	assert.strictEqual(monitor.trackerHideStatus(ctx.watch.id, 'SlotA').problem, null);
});

// --- the command -------------------------------------------------------------------------------

function fakeMessage(author) {
	const sent = [];
	return {
		sent,
		author: { id: author },
		guild: null,
		channel: { id: 'chan-cu', send: async (payload) => { sent.push(payload); return { edit: async () => {} }; } },
		mentions: { users: { first: () => null } },
		interaction: null,
		deletable: false
	};
}

const said = (msg) => msg.sent.map(p => (typeof p === 'string' ? p : p.content || '')).join('\n');

// After room(): setup() turns archipelagoEnabled off so no configured room starts, and puts it back
// itself, but the command answers nothing while it is off.
function commandsOn(t, ownerId = '') {
	const saved = { owner: config.ownerId, roles: config.archipelagoRolesEnabled };
	config.archipelagoEnabled = true;
	config.ownerId = ownerId;
	config.archipelagoRolesEnabled = false;
	t.after(() => {
		config.ownerId = saved.owner;
		config.archipelagoRolesEnabled = saved.roles;
	});
}

async function as(author, ...words) {
	const msg = fakeMessage(author);
	await apCommand.command.process(msg, ...words);
	return msg;
}

async function slash(author, options) {
	const msg = fakeMessage(author);
	msg.interaction = { options: { get: (name) => (options[name] !== undefined ? { value: options[name] } : null) } };
	await apCommand.command.process(msg, 'trackerhide', ...Object.values(options).map(String));
	return msg;
}

test('!ap trackerhide starts off, turns on and off, and says where the list stands', async (t) => {
	const ctx = await room(t);
	commandsOn(t);
	fakeReader(t);
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	const id = ctx.watch.id;

	assert.strictEqual(said(await as(USER, 'trackerhide', 'SlotA')),
		`🗺️ \`SlotA\`: the bot keeps no list for your tracker. \`!ap trackerhide ${id} SlotA on\` starts one.`);

	const on = await as(USER, 'trackerhide', 'slota', 'ON');
	assert.strictEqual(said(on),
		'✅ `SlotA`: the bot now keeps a list in the room of your checks whose items only go to slots that have goaled ' +
		'or released, and your DOS2 tracker hides them. Anyone connected to the room can read that list. ' +
		'It lists 1 of its 4 checks, for 1 finished slot so far.');
	assert.deepStrictEqual(on.sent[0].allowedMentions, { parse: [] });
	await waitFor(() => sets(ctx).length === 1, 'the key the reply counted');

	assert.match(said(await as(USER, 'trackerhide', 'SlotA')), new RegExp(
		'^🗺️ `SlotA`: the bot keeps the list for your tracker \\(1 of its 4 checks, for 1 finished slot, written <t:\\d+:t>\\)\\. ' +
		`\`!ap trackerhide ${id} SlotA off\` stops it\\.$`));

	assert.strictEqual(said(await as(USER, 'trackerhide', String(id), 'SlotA', 'off')),
		'✅ `SlotA`: the bot no longer keeps that list, and clears it from the room. Your tracker shows every check again.');
	await waitFor(() => sets(ctx).length === 2, 'the clear');
	assert.strictEqual(claims.hidesInTracker(claims.find(id, 'SlotA')), false);
});

test('/ap trackerhide takes its enabled option, false included, and with none says where it stands', async (t) => {
	const ctx = await room(t);
	commandsOn(t);
	fakeReader(t);
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });

	await slash(USER, { slot: 'SlotA', enabled: true });
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'SlotA')), true);
	await slash(USER, { slot: 'SlotA', enabled: false });
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'SlotA')), false, 'a false option is an answer');
	const asked = await slash(USER, { slot: 'SlotA' });
	assert.match(said(asked), /^🗺️ `SlotA`: the bot keeps no list for your tracker\./);
});

test('only on and off switch it, so a name that ends in a number or a word is asked about, not switched', async (t) => {
	const ctx = await room(t, {
		slots: ['Zack', 'Watcher', 'Zack 1', 'Zack on'],
		slotInfo: {
			1: { name: 'Zack', game: DOS2, type: 1 }, 2: SLOT_INFO[2],
			3: { name: 'Zack 1', game: DOS2, type: 1 }, 4: { name: 'Zack on', game: DOS2, type: 1 }
		},
		statuses: {}
	});
	commandsOn(t);
	fakeReader(t);
	for (const slot of ['Zack', 'Zack 1', 'Zack on']) claims.claim({ watchId: ctx.watch.id, slot, userId: USER });
	assert.match(said(await slash(USER, { slot: 'Zack on' })), /^🗺️ `Zack on`: the bot keeps no list/, 'a slash option is never split');
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'Zack on')), false);

	assert.match(said(await as(USER, 'trackerhide', 'Zack', '1')), /^🗺️ `Zack 1`: the bot keeps no list for your tracker\./);
	for (const word of ['yes', 'y', 'true', 'enable']) {
		assert.match(said(await as(USER, 'trackerhide', 'Zack', word)), new RegExp(`^Nobody has claimed \`Zack ${word}\``));
	}
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'Zack')), false, 'nothing was switched on');
	assert.match(said(await as(USER, 'trackerhide', 'on')), /^Nobody has claimed `on` on watch #\d+\./, 'a line of one word is all slot name');
	assert.match(said(await slash(USER, { slot: 'Zack 1' })), /^🗺️ `Zack 1`: the bot keeps no list/);
	assert.match(said(await as(USER, 'trackerhide')), /^Usage: `!ap trackerhide \[id\] <slot name> \[on\|off\]`\. With neither, it says what the slot has\.$/);
	await sleep(200);
	assert.deepStrictEqual(allSets(ctx), []);
});

test('!ap trackerhide refuses another game\'s slot, an item link, a name the room lacks, and one nobody holds', async (t) => {
	const ctx = await room(t, { slotInfo: { ...SLOT_INFO, 4: { ...SLOT_INFO[4], game: DOS2 } } });
	commandsOn(t);
	fakeReader(t);
	for (const slot of ['Third', 'Link', 'Gone']) claims.claim({ watchId: ctx.watch.id, slot, userId: USER });

	assert.strictEqual(said(await as(USER, 'trackerhide', 'Third', 'on')),
		'`Third` plays Other Game. Only the Divinity Original Sin 2 tracker pack reads this list.');
	assert.strictEqual(said(await as(USER, 'trackerhide', 'Link', 'on')),
		'`Link` is an item link, which has no tracker of its own to keep a list for.');
	assert.strictEqual(said(await as(USER, 'trackerhide', 'Gone', 'on')),
		'`Gone` is not a slot in this multiworld, so there is no list to keep for it.');
	for (const slot of ['Third', 'Link', 'Gone']) assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, slot)), false);

	// A list kept for a slot the room names as something else, or no longer names, can still go.
	claims.setTrackerHide(ctx.watch.id, 'Third', true);
	assert.match(said(await as(USER, 'trackerhide', 'Third', 'off')), /^✅ `Third`: the bot no longer keeps that list/);
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'Third')), false);

	assert.match(said(await as(USER, 'trackerhide', 'Watcher', 'on')), /^Nobody has claimed `Watcher` on watch #\d+\./);
	assert.strictEqual(said(await as(USER, 'trackerhide', '999', 'SlotA', 'on')), 'No watch with ID 999.');
	await sleep(200);
	assert.deepStrictEqual(allSets(ctx), []);
});

test('only the slot\'s player turns it on; the owner can turn it off and ask, and nobody else can do either', async (t) => {
	const ctx = await room(t);
	commandsOn(t, OWNER);
	fakeReader(t);
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });

	assert.strictEqual(said(await as(OWNER, 'trackerhide', 'SlotA', 'on')),
		`🔒 \`SlotA\` is claimed by <@${USER}>, and only they can turn this on: the list is theirs to publish.`);
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'SlotA')), false);
	assert.strictEqual(said(await as(OTHER, 'trackerhide', 'SlotA', 'on')),
		`🔒 \`SlotA\` is claimed by <@${USER}> — only they or the bot owner can change it.`);
	assert.match(said(await as(OTHER, 'trackerhide', 'SlotA')), /^🔒 /);

	const mine = await as(USER, 'trackerhide', 'SlotA', 'on');
	assert.ok(!/Only the bot owner/.test(said(mine)), said(mine));
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'SlotA')), true);
	assert.match(said(await as(OWNER, 'trackerhide', 'SlotA')), /^🗺️ `SlotA`: the bot keeps the list/);
	await as(OWNER, 'trackerhide', 'SlotA', 'off');
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'SlotA')), false);
});

test('the reply says when the list cannot be written, and promises a retry only where one can help', async (t) => {
	const ctx = await room(t);
	commandsOn(t);
	const id = ctx.watch.id;
	fakeReader(t, { result: { ok: false, reason: 'not-generated-here', detail: 'no output zip' } });
	claims.claim({ watchId: id, slot: 'SlotA', userId: USER });

	assert.strictEqual(said(await as(USER, 'trackerhide', 'SlotA', 'on')),
		`⚠️ \`SlotA\`: on, but the bot cannot write the list (this seed was not generated here). \`!ap trackerhide ${id} SlotA off\` stops it.`);
	assert.strictEqual(said(await as(USER, 'trackerhide', 'SlotA')),
		`🗺️ \`SlotA\`: on, but the bot cannot write the list (this seed was not generated here). \`!ap trackerhide ${id} SlotA off\` stops it.`);
});

test('a slot the multidata has no placements for is told so, with no retry promised', async (t) => {
	const ctx = await room(t);
	commandsOn(t);
	fakeReader(t, { result: { ok: true, results: [{ slot: 1, error: 'not a slot in this multiworld' }] } });
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	assert.strictEqual(said(await as(USER, 'trackerhide', 'SlotA', 'on')),
		'⚠️ `SlotA`: on, but the bot cannot write the list (the seed has no placements for this slot). ' +
		`\`!ap trackerhide ${ctx.watch.id} SlotA off\` stops it.`);
});

test('a failed read is said to be tried again', async (t) => {
	const ctx = await room(t);
	commandsOn(t);
	fakeReader(t, { result: { ok: false, reason: 'failed', detail: 'exited with code 1' } });
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	assert.match(said(await as(USER, 'trackerhide', 'SlotA', 'on')),
		/^⚠️ `SlotA`: on, but the bot cannot write the list \(the seed's placements could not be read; the bot log says why\)\. It tries again by itself\. /);
});

test('a watch that has not read its room says so, and that the list waits for the room', async (t) => {
	commandsOn(t);
	fakeReader(t);
	const saved = config.archipelagoEnabled;
	t.after(() => { config.archipelagoEnabled = saved; });
	const { watch } = await monitor.addWatch({ target: '127.0.0.1:1', slot: 'Watcher', channelId: 'chan-cu' }, 300);
	t.after(() => monitor.removeWatch(watch.id));
	claims.claim({ watchId: watch.id, slot: 'SlotA', userId: USER });

	assert.strictEqual(said(await as(USER, 'trackerhide', String(watch.id), 'SlotA', 'on')),
		'✅ `SlotA`: the bot now keeps a list in the room of your checks whose items only go to slots that have goaled ' +
		'or released, and your DOS2 tracker hides them. Anyone connected to the room can read that list. ' +
		'The bot writes it once it is connected to the room.\n' +
		'⚠️ I haven\'t read the room yet, so I couldn\'t check that this slot plays Divinity Original Sin 2.');
	assert.strictEqual(said(await as(USER, 'trackerhide', String(watch.id), 'SlotA')),
		`🗺️ \`SlotA\`: on. The bot writes the list once it is connected to the room. \`!ap trackerhide ${watch.id} SlotA off\` stops it.`);
	assert.strictEqual(said(await as(USER, 'trackerhide', String(watch.id), 'SlotA', 'off')),
		'✅ `SlotA`: the bot no longer keeps that list, and clears it from the room once it is connected again. Your tracker shows every check again.');
});

test('a slot turned on while its seed\'s read is backed off is told why at once', async (t) => {
	const ctx = await room(t, {
		slots: ['SlotA', 'Watcher', 'Third', 'Link', 'SlotE'],
		slotInfo: { ...SLOT_INFO, 5: { name: 'SlotE', game: DOS2, type: 1, group_members: [] } }
	});
	commandsOn(t);
	const reader = fakeReader(t, { result: { ok: false, reason: 'not-generated-here', detail: 'no output zip' } });
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotE', userId: OTHER });

	assert.match(said(await as(USER, 'trackerhide', 'SlotA', 'on')), /^⚠️ `SlotA`: on, but the bot cannot write the list \(this seed was not generated here\)\. `/);
	assert.match(said(await as(OTHER, 'trackerhide', 'SlotE', 'on')), /^⚠️ `SlotE`: on, but the bot cannot write the list \(this seed was not generated here\)\. `/);
	assert.match(said(await as(OTHER, 'trackerhide', 'SlotE')), /^🗺️ `SlotE`: on, but the bot cannot write the list \(this seed was not generated here\)\. `/);
	assert.strictEqual(reader.reads.length, 1, 'the second slot waited out the back-off');
});

test('the reply to on waits only so long for a read that is slow', { timeout: 10000 }, async (t) => {
	const ctx = await room(t);
	commandsOn(t);
	const saved = monitor.trackerTiming.replyWaitMs;
	monitor.trackerTiming.replyWaitMs = 300;
	t.after(() => { monitor.trackerTiming.replyWaitMs = saved; });
	let finish;
	const held = new Promise(resolve => { finish = resolve; });
	t.mock.method(logic, 'readReceivers', async () => {
		await held;
		return { ok: true, results: [{ slot: 1, receivers: RECEIVERS }] };
	});
	t.after(() => finish());
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });

	const started = Date.now();
	const reply = said(await as(USER, 'trackerhide', 'SlotA', 'on'));
	assert.ok(Date.now() - started < 3000, `answered after ${Date.now() - started} ms`);
	assert.match(reply, /Anyone connected to the room can read that list\. The bot writes it as soon as the seed's placements have been read\.$/);
	finish();
	await waitFor(() => sets(ctx).length === 1, 'the key once the read lands');
});

test('another watch of the room says which watch keeps the list, and neither turns it on nor clears it', async (t) => {
	const ctx = await room(t);
	commandsOn(t);
	fakeReader(t);
	await turnedOn(ctx);
	const other = await secondWatch(t, ctx);
	claims.claim({ watchId: other.id, slot: 'SlotA', userId: USER });
	const a = ctx.watch.id;
	const b = String(other.id);
	const kept = `Watch #${a} keeps the list for \`SlotA\`, not this one. `;

	assert.strictEqual(said(await as(USER, 'trackerhide', b, 'SlotA')),
		`🗺️ ${kept}\`!ap trackerhide ${a} SlotA\` says how it stands, and \`!ap trackerhide ${a} SlotA off\` stops it.`);
	assert.strictEqual(said(await as(USER, 'trackerhide', b, 'SlotA', 'off')),
		`🗺️ ${kept}\`!ap trackerhide ${a} SlotA\` says how it stands, and \`!ap trackerhide ${a} SlotA off\` stops it.`);
	assert.strictEqual(said(await as(USER, 'trackerhide', b, 'SlotA', 'on')),
		`🔒 ${kept}\`!ap trackerhide ${a} SlotA off\` there first, then turn it on here.`);
	await sleep(300);
	assert.strictEqual(sets(ctx).length, 1, 'the key stayed as the keeping watch wrote it');
	assert.notStrictEqual(lastValue(ctx), null);

	// A claim that has it on here as well, as a claims file from before the refusal can: off says
	// the other watch still keeps the list, and clears nothing of it.
	claims.setTrackerHide(other.id, 'SlotA', true);
	assert.strictEqual(said(await as(USER, 'trackerhide', b, 'SlotA', 'off')),
		`✅ \`SlotA\`: this watch no longer keeps a list for it, but watch #${a} still does. \`!ap trackerhide ${a} SlotA off\` stops it there.`);
	await sleep(300);
	assert.strictEqual(sets(ctx).length, 1);
	monitor.removeWatch(other.id);
});

test('unwatching a watch that is not connected says the list it kept stays in the room', async (t) => {
	const ctx = await room(t);
	commandsOn(t);
	fakeReader(t);
	await turnedOn(ctx);
	ctx.server.setRefuse(true);
	const state = monitor.restartWatch(ctx.watch.id);
	await waitFor(() => state.client.stopped, 'the refusal');

	const reply = said(await as(USER, 'unwatch', String(ctx.watch.id)));
	assert.match(reply, /\n⚠️ It was not connected, so the tracker list it kept stays in the room until a watch of this room connects and clears it\.$/);
	await sleep(200);
	assert.strictEqual(sets(ctx).length, 1, 'no clear could be sent');
	assert.deepStrictEqual(recordedSlots(ctx), [1], 'and the record waits for the next watch of the room');
});

test('!ap help lists trackerhide after hintpings', async (t) => {
	const enabled = config.archipelagoEnabled;
	t.after(() => { config.archipelagoEnabled = enabled; });
	commandsOn(t);
	const msg = await as(USER, 'help');
	assert.match(said(msg), /`!ap hintpings [^\n]*\n`!ap trackerhide \[id\] <slot name> \[on\|off\]` — for a Divinity Original Sin 2 slot you have claimed, keep a list in the room of its checks whose items only go to slots that have goaled or released, so the DOS2 PopTracker pack hides them\. Anyone in the room can read the list\. Off until you turn it on; with neither word, it says what the slot has\./);
});
