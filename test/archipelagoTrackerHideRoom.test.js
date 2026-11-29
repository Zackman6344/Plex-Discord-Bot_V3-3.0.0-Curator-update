// `!ap trackerhide` against a real room watch: a real client on the stand-in server, the room page
// and tracker stubbed as in the catch-up tests, and the multidata read faked at
// logic.readReceivers.
//
// What is pinned is what reaches the server: the `Set` the observer sends, its key and value, when
// it is sent again, and the clears, with one watch of a room and with two. archipelagoTrackerHide.
// test.js covers the pieces, and archipelagoLogicHide.test.js the read itself on the real worker.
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
const recordedSlots = (ctx) => [...trackerHide.recorded(ctx.seed, 0).keys()];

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
	assert.deepStrictEqual(Object.fromEntries([...trackerHide.recorded(ctx.seed, 0)].map(([s, f]) => [s, [...f]])), { 1: [3] });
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

test('two watches of one room: the key goes only once neither wants it', async (t) => {
	const ctx = await room(t);
	fakeReader(t);
	await turnedOn(ctx);
	const other = await secondWatch(t, ctx);
	// The first watch's claim already wants the key, so the second writes it as soon as it connects.
	await waitFor(() => sets(ctx).length >= 2, 'the second watch\'s write');
	assert.deepStrictEqual(lastValue(ctx).for_finished, [1001], 'both write the same list');
	claims.claim({ watchId: other.id, slot: 'SlotA', userId: USER });
	await monitor.setTrackerHide(other.id, 'SlotA', true);

	const before = sets(ctx).length;
	await monitor.setTrackerHide(ctx.watch.id, 'SlotA', false);
	await sleep(400);
	assert.ok(sets(ctx).slice(before).every(p => valueOf(p) !== null), 'one watch turning it off clears nothing');
	assert.deepStrictEqual(recordedSlots(ctx), [1]);

	await monitor.setTrackerHide(other.id, 'SlotA', false);
	await waitFor(() => recordedSlots(ctx).length === 0, 'the clear once neither wants it');
	assert.strictEqual(lastValue(ctx), null);
	monitor.removeWatch(other.id);
});

test('two watches of one room: a release only one heard stays in the key after that watch goes', async (t) => {
	const ctx = await room(t);
	fakeReader(t);
	await turnedOn(ctx);
	const other = await secondWatch(t, ctx);
	claims.claim({ watchId: other.id, slot: 'SlotA', userId: USER });

	// The stand-in server sends to the newest socket, so only the second watch hears this.
	await released(ctx, 2, other.id);
	await waitFor(() => sets(ctx).some(p => valueOf(p) && valueOf(p).finished_slots.includes(2)), 'a key with the release');
	assert.ok(!releases.heard(ctx.watch.id, ctx.seed).has(2), 'the first watch never heard it');

	const before = sets(ctx).length;
	monitor.removeWatch(other.id);
	await sleep(400);
	assert.ok(sets(ctx).slice(before).every(p => valueOf(p) !== null), 'the watch that went clears nothing the other still wants');
	assert.deepStrictEqual(lastValue(ctx).finished_slots, [2, 3], 'the list never shrinks');

	// The first watch's next connect writes from what it knows, which no longer includes slot 2
	// but for the record of what the key held.
	const written = sets(ctx).length;
	const state = monitor.restartWatch(ctx.watch.id);
	await waitFor(() => ctx.entry().status === 'connected' && state.client.roomStateReadAt, 'the reconnect');
	await waitFor(() => sets(ctx).length > written, 'the rewrite on connect');
	assert.deepStrictEqual(lastValue(ctx).finished_slots, [2, 3], 'not even then');
	assert.deepStrictEqual(lastValue(ctx).for_finished, [1001, 1002, 1004]);
});

test('somebody else holding the slot on another watch, with it off, keeps the list unpublished', async (t) => {
	const ctx = await room(t);
	fakeReader(t);
	await turnedOn(ctx);
	const other = await secondWatch(t, ctx);
	monitor.claimSlot(other.id, 'SlotA', OTHER);
	await waitFor(() => lastValue(ctx) === null, 'the clear');
	assert.strictEqual(monitor.trackerHideStatus(ctx.watch.id, 'SlotA').problem, 'disputed');

	await monitor.setTrackerHide(other.id, 'SlotA', true);
	await waitFor(() => lastValue(ctx) !== null, 'the key, now both want it');
	assert.deepStrictEqual(lastValue(ctx).for_finished, [1001]);
	assert.strictEqual(monitor.trackerHideStatus(ctx.watch.id, 'SlotA').problem, null);
	monitor.removeWatch(other.id);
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
		{ connected: true, written: null, problem: 'not-generated-here' });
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

test('a failed read is said to be tried again', async (t) => {
	const ctx = await room(t);
	commandsOn(t);
	fakeReader(t, { result: { ok: false, reason: 'failed', detail: 'exited with code 1' } });
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	assert.match(said(await as(USER, 'trackerhide', 'SlotA', 'on')),
		/^⚠️ `SlotA`: on, but the bot cannot write the list \(the seed's placements could not be read; the bot log says why\)\. It tries again by itself\. /);
});

test('the claimant who has it on is told when somebody else on another watch has it off', async (t) => {
	const ctx = await room(t);
	commandsOn(t);
	fakeReader(t);
	await turnedOn(ctx);
	const other = await secondWatch(t, ctx);
	monitor.claimSlot(other.id, 'SlotA', OTHER);
	await waitFor(() => lastValue(ctx) === null, 'the clear');
	assert.match(said(await as(USER, 'trackerhide', String(ctx.watch.id), 'SlotA')),
		/^🗺️ `SlotA`: on, but the bot cannot write the list \(somebody else holds this slot on another watch of the room and has it off\)\. `!ap/);
	monitor.removeWatch(other.id);
});

test('a watch that has not read its room says so, and writes the list once it is connected', async (t) => {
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

test('!ap help lists trackerhide after hintpings', async (t) => {
	const enabled = config.archipelagoEnabled;
	t.after(() => { config.archipelagoEnabled = enabled; });
	commandsOn(t);
	const msg = await as(USER, 'help');
	assert.match(said(msg), /`!ap hintpings [^\n]*\n`!ap trackerhide \[id\] <slot name> \[on\|off\]` — for a Divinity Original Sin 2 slot you have claimed, keep a list in the room of its checks whose items only go to slots that have goaled or released, so the DOS2 PopTracker pack hides them\. Anyone in the room can read the list\. Off until you turn it on; with neither word, it says what the slot has\./);
});
