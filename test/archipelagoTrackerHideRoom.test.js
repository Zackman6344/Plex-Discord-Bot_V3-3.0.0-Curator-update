// `!ap trackerhide` against a real room watch: a real client on the stand-in server, the room page
// and tracker stubbed as in the catch-up tests, and the logic worker faked at acquire().
//
// What is pinned is what reaches the server: the `Set` the observer sends, its key and value, when
// it is sent again, and the clears. archipelagoTrackerHide.test.js covers the pieces, and
// archipelagoLogicHide.test.js the worker's side of the placements.
//
// The room: SlotA (1) plays Divinity Original Sin 2, Watcher (2) is the slot the bot watches as,
// Third (3) has goaled, and Link (9) is an item link of Watcher and Third. SlotA's world holds
// Third's item at 1001, Watcher's at 1002, its own at 1003 and the link's at 1004.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const ap = require('./helpers/apServer.js');
const stores = ap.useTempStores('trackerhideroom');
const { config, claims, monitor, setup, waitFor, USER, sleep } = require('./helpers/catchupRelay.js');
const logic = require('../helpers/archipelagoLogic.js');
const releases = require('../helpers/archipelagoReleases.js');
const trackerHide = require('../helpers/archipelagoTrackerHide.js');
const ap_command = require('../commands/archipelago.js');

test.after(() => stores.cleanup());

const DOS2 = 'Divinity Original Sin 2';
const KEY = 'plexbot_finished_0_1';
const OTHER = '444444444444444444';
const OWNER = '999999999999999999';
const SLOT_INFO = {
	1: { name: 'SlotA', game: DOS2, type: 1, group_members: [] },
	2: { name: 'Watcher', game: 'Other Game', type: 1, group_members: [] },
	3: { name: 'Third', game: 'Other Game', type: 1, group_members: [] },
	9: { name: 'Link', game: 'Other Game', type: 2, group_members: [2, 3] }
};
const RECEIVERS = [[1001, 3], [1002, 2], [1003, 1], [1004, 9]];

/** A worker that knows SlotA's placements, and a record of what was asked of it. */
function fakeWorker(t, { acquireResult = null } = {}) {
	const asked = [];
	const acquired = [];
	const worker = {
		receivers: async (slots) => {
			asked.push(slots);
			return slots.map(slot => (slot === 1 ? { slot, receivers: RECEIVERS } : { slot, error: 'not a slot in this multiworld' }));
		}
	};
	t.mock.method(logic, 'acquire', async (seed) => {
		acquired.push(seed);
		return acquireResult || { ok: true, worker };
	});
	return { asked, acquired };
}

async function room(t, options = {}) {
	trackerHide.reset();
	const statuses = options.statuses || { 3: 30 };
	const ctx = await setup(t, { slots: ['SlotA', 'Watcher', 'Third'], slotInfo: SLOT_INFO, ...options, statuses });
	const goals = Object.values(statuses).filter(status => status === 30).length;
	if (options.answerGet !== false && goals > 0) await waitFor(() => ctx.entry().finished >= goals, 'the room\'s goals');
	return ctx;
}

const sets = (ctx, key = KEY) => ctx.server.received.filter(p => p.cmd === 'Set' && p.key === key);
const valueOf = (packet) => packet.operations[0].value;
const lastValue = (ctx) => valueOf(sets(ctx)[sets(ctx).length - 1]);
const allSets = (ctx) => ctx.server.received.filter(p => p.cmd === 'Set');
const written = (ctx) => [...trackerHide.written(ctx.watch.id, ctx.seed)];

const release = (slot) => ({
	cmd: 'PrintJSON', type: 'Release', team: 0, slot,
	data: [{ text: `Player ${slot} (Team #1) has released all remaining items from their world.` }]
});

async function turnedOn(ctx, slot = 'SlotA') {
	claims.claim({ watchId: ctx.watch.id, slot, userId: USER });
	const before = sets(ctx).length;
	monitor.setTrackerHide(ctx.watch.id, slot, true);
	if (slot === 'SlotA') await waitFor(() => sets(ctx).length > before, 'the key');
}

async function released(ctx, slot) {
	ctx.server.sendPacket(release(slot));
	await waitFor(() => releases.heard(ctx.watch.id, ctx.seed).has(slot), `slot ${slot}'s release`);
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

test('turned on, a Divinity slot gets its key: the checks whose items only go to finished slots', async (t) => {
	const ctx = await room(t);
	const { asked } = fakeWorker(t);
	await turnedOn(ctx);

	const [set] = sets(ctx);
	assert.deepStrictEqual({ ...set, operations: undefined },
		{ cmd: 'Set', key: KEY, default: null, want_reply: false, operations: undefined });
	assert.deepStrictEqual(set.operations.map(o => o.operation), ['replace']);
	const value = valueOf(set);
	assert.strictEqual(value.version, 1);
	assert.strictEqual(value.seed, ctx.seed);
	assert.ok(Number.isInteger(value.updated) && Math.abs(value.updated - Date.now() / 1000) < 60, String(value.updated));
	assert.deepStrictEqual(value.finished_slots, [3]);
	assert.deepStrictEqual(value.for_finished, [1001], 'Watcher is still playing, so neither its item nor the link\'s is listed');
	assert.deepStrictEqual(ctx.server.stored[KEY], value);
	assert.deepStrictEqual(asked, [[1]]);
	assert.deepStrictEqual(written(ctx), [1]);
});

test('a release adds what goes to the released slot, and an item link once every member is done', async (t) => {
	const ctx = await room(t);
	const { asked } = fakeWorker(t);
	await turnedOn(ctx);

	await released(ctx, 2);
	await waitFor(() => sets(ctx).length === 2, 'the key after the release');
	assert.deepStrictEqual(lastValue(ctx).finished_slots, [2, 3]);
	assert.deepStrictEqual(lastValue(ctx).for_finished, [1001, 1002, 1004]);
	assert.deepStrictEqual(asked, [[1]], 'placements are asked for once per seed and slot');
});

test('a goal heard live adds its slot too', async (t) => {
	const ctx = await room(t, { statuses: {} });
	fakeWorker(t);
	await turnedOn(ctx);
	assert.deepStrictEqual(lastValue(ctx).for_finished, []);

	ctx.server.sendGoal(3);
	await waitFor(() => sets(ctx).length === 2, 'the key after the goal');
	assert.deepStrictEqual(lastValue(ctx).finished_slots, [3]);
	assert.deepStrictEqual(lastValue(ctx).for_finished, [1001]);
});

test('nothing is written for a slot whose player has not turned it on, or whose game reads no key', async (t) => {
	const ctx = await room(t);
	const { asked } = fakeWorker(t);
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	await turnedOn(ctx, 'Third');

	await released(ctx, 2);
	await sleep(300);
	assert.deepStrictEqual(allSets(ctx), []);
	assert.deepStrictEqual(asked, []);
	assert.deepStrictEqual(written(ctx), []);
});

test('nothing is written until this connection has read the room\'s goals', async (t) => {
	const ctx = await room(t, { answerGet: false });
	const { asked } = fakeWorker(t);
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	monitor.setTrackerHide(ctx.watch.id, 'SlotA', true);
	await sleep(400);
	assert.deepStrictEqual(allSets(ctx), []);
	assert.deepStrictEqual(asked, [], 'the worker is not even asked');
});

test('every connect writes the key again, with the releases heard before a restart', async (t) => {
	const ctx = await room(t);
	const { asked } = fakeWorker(t);
	await turnedOn(ctx);
	await released(ctx, 2);
	await waitFor(() => sets(ctx).length === 2, 'the key after the release');

	await freshBoot(ctx);
	await waitFor(() => sets(ctx).length === 3, 'the key after the restart');
	assert.deepStrictEqual(lastValue(ctx).finished_slots, [2, 3], 'the release came back from the store');
	assert.deepStrictEqual(lastValue(ctx).for_finished, [1001, 1002, 1004]);
	assert.strictEqual(asked.length, 2, 'a fresh boot reads the placements again');
});

test('a socket that drops and comes back writes the key again, with nothing changed', async (t) => {
	// The restarts above build a new state; this is the same client dialling again after a drop,
	// as it does every time a hosted room cycles.
	const ctx = await room(t);
	fakeWorker(t);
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
	fakeWorker(t);
	await turnedOn(ctx);

	monitor.setTrackerHide(ctx.watch.id, 'SlotA', false);
	await waitFor(() => sets(ctx).length === 2, 'the clear');
	const clear = sets(ctx)[1];
	assert.strictEqual(valueOf(clear), null);
	assert.strictEqual(clear.want_reply, true);
	await waitFor(() => written(ctx).length === 0, 'the record to go');
	assert.strictEqual(ctx.server.stored[KEY], null);

	await released(ctx, 2);
	await sleep(300);
	assert.strictEqual(sets(ctx).length, 2, 'nothing more is written for it');
});

test('a clear the server never confirms keeps its record, and is sent again on the next connect', async (t) => {
	const ctx = await room(t);
	fakeWorker(t);
	await turnedOn(ctx);

	ctx.server.answerSets(false);
	monitor.setTrackerHide(ctx.watch.id, 'SlotA', false);
	await waitFor(() => sets(ctx).length === 2, 'the clear');
	await sleep(300);
	assert.deepStrictEqual(written(ctx), [1]);
	await released(ctx, 2);
	await sleep(300);
	assert.strictEqual(sets(ctx).length, 2, 'sent once per connection, however often the room changes');

	ctx.server.answerSets(true);
	await freshBoot(ctx);
	await waitFor(() => sets(ctx).length === 3, 'the clear sent again');
	assert.strictEqual(valueOf(sets(ctx)[2]), null);
	await waitFor(() => written(ctx).length === 0, 'the record to go');
});

test('turned off while the watch is between connections, the key is cleared once it is back', async (t) => {
	const ctx = await room(t);
	fakeWorker(t);
	await turnedOn(ctx);

	const state = monitor.restartWatch(ctx.watch.id);
	monitor.setTrackerHide(ctx.watch.id, 'SlotA', false);
	assert.notStrictEqual(state.status, 'connected');
	await waitFor(() => sets(ctx).length === 2, 'the clear after the reconnect');
	assert.strictEqual(valueOf(sets(ctx)[1]), null);
	await waitFor(() => written(ctx).length === 0, 'the record to go');
});

test('unclaiming the slot clears its key, and so does the slot changing hands', async (t) => {
	const ctx = await room(t);
	fakeWorker(t);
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

test('removing the watch clears its keys and forgets the record', async (t) => {
	const ctx = await room(t);
	fakeWorker(t);
	await turnedOn(ctx);
	monitor.removeWatch(ctx.watch.id);
	await waitFor(() => sets(ctx).length === 2, 'the clear as the watch went');
	assert.strictEqual(valueOf(sets(ctx)[1]), null);
	assert.deepStrictEqual(written(ctx), []);
});

test('a key whose record cannot be saved is never sent, so none is in the room that nothing could clear', async (t) => {
	const ctx = await room(t);
	fakeWorker(t);
	const blocker = `${trackerHide.TRACKERHIDE_FILE}.tmp`;
	fs.mkdirSync(blocker, { recursive: true });
	t.after(() => fs.rmSync(blocker, { recursive: true, force: true }));

	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	monitor.setTrackerHide(ctx.watch.id, 'SlotA', true);
	await waitFor(() => monitor.trackerHideStatus(ctx.watch.id, 'SlotA').problem, 'the attempt');
	assert.strictEqual(monitor.trackerHideStatus(ctx.watch.id, 'SlotA').problem, 'unrecorded');
	assert.deepStrictEqual(allSets(ctx), []);
});

test('with no placements to be had, nothing is written, the status says why, and it tries again', async (t) => {
	const ctx = await room(t);
	const saved = monitor.trackerTiming.retryMs;
	monitor.trackerTiming.retryMs = 100;
	t.after(() => { monitor.trackerTiming.retryMs = saved; });
	const { acquired } = fakeWorker(t, { acquireResult: { ok: false, reason: 'not-generated-here', detail: 'no output zip' } });

	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	monitor.setTrackerHide(ctx.watch.id, 'SlotA', true);
	await waitFor(() => acquired.length >= 2, 'a second try');
	assert.deepStrictEqual(allSets(ctx), []);
	assert.deepStrictEqual(written(ctx), [], 'nothing recorded that was never written');
	assert.deepStrictEqual(monitor.trackerHideStatus(ctx.watch.id, 'SlotA'),
		{ connected: true, written: null, problem: 'not-generated-here' });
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
	await ap_command.command.process(msg, ...words);
	return msg;
}

async function slash(author, options) {
	const msg = fakeMessage(author);
	msg.interaction = { options: { get: (name) => (options[name] !== undefined ? { value: options[name] } : null) } };
	await ap_command.command.process(msg, 'trackerhide', ...Object.values(options).map(String));
	return msg;
}

test('!ap trackerhide starts off, turns on and off, and says where the list stands', async (t) => {
	const ctx = await room(t);
	commandsOn(t);
	fakeWorker(t);
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	const id = ctx.watch.id;

	assert.strictEqual(said(await as(USER, 'trackerhide', 'SlotA')),
		`🗺️ \`SlotA\`: the bot keeps no list for your tracker. \`!ap trackerhide ${id} SlotA on\` starts one.`);

	const on = await as(USER, 'trackerhide', 'slota', 'on');
	assert.strictEqual(said(on),
		'✅ `SlotA`: the bot now keeps a list in the room of your checks whose items only go to slots that have goaled ' +
		'or released, and your DOS2 tracker hides them. Anyone connected to the room can read that list.');
	assert.deepStrictEqual(on.sent[0].allowedMentions, { parse: [] });
	await waitFor(() => sets(ctx).length === 1, 'the key');

	assert.match(said(await as(USER, 'trackerhide', 'SlotA')), new RegExp(
		`^🗺️ \`SlotA\`: the bot keeps the list for your tracker \\(1 of its 4 checks, for 1 finished slot, written <t:\\d+:t>\\)\\. ` +
		`\`!ap trackerhide ${id} SlotA off\` stops it\\.$`));

	assert.strictEqual(said(await as(USER, 'trackerhide', String(id), 'SlotA', 'off')),
		'✅ `SlotA`: the bot no longer keeps that list, and clears it from the room. Your tracker shows every check again.');
	await waitFor(() => sets(ctx).length === 2, 'the clear');
	assert.strictEqual(claims.hidesInTracker(claims.find(id, 'SlotA')), false);
});

test('/ap trackerhide takes its enabled option, false included, and with none says where it stands', async (t) => {
	const ctx = await room(t);
	commandsOn(t);
	fakeWorker(t);
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });

	await slash(USER, { slot: 'SlotA', enabled: true });
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'SlotA')), true);
	await slash(USER, { slot: 'SlotA', enabled: false });
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'SlotA')), false, 'a false option is an answer');
	const asked = await slash(USER, { slot: 'SlotA' });
	assert.match(said(asked), /^🗺️ `SlotA`: the bot keeps no list for your tracker\./);
});

test('!ap trackerhide refuses another game\'s slot, somebody else\'s, and one nobody holds', async (t) => {
	const ctx = await room(t);
	commandsOn(t, OWNER);
	fakeWorker(t);
	claims.claim({ watchId: ctx.watch.id, slot: 'Third', userId: USER });
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: OTHER });

	assert.strictEqual(said(await as(USER, 'trackerhide', 'Third', 'on')),
		'`Third` plays Other Game. Only the Divinity Original Sin 2 tracker pack reads this list.');
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'Third')), false);

	assert.strictEqual(said(await as(USER, 'trackerhide', 'SlotA', 'on')),
		`🔒 \`SlotA\` is claimed by <@${OTHER}> — only they or the bot owner can change it.`);
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'SlotA')), false);

	assert.match(said(await as(USER, 'trackerhide', 'Watcher', 'on')), /^Nobody has claimed `Watcher` on watch #\d+\./);
	assert.match(said(await as(USER, 'trackerhide')), /^Usage: `!ap trackerhide \[id\] <slot name> <on\|off>`$/);
	await sleep(200);
	assert.deepStrictEqual(allSets(ctx), []);
});

test('a player who is not the owner can switch it for their own slot, and the owner for anybody\'s', async (t) => {
	const ctx = await room(t);
	commandsOn(t, OWNER);
	fakeWorker(t);
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });

	const mine = await as(USER, 'trackerhide', 'SlotA', 'on');
	assert.ok(!/Only the bot owner/.test(said(mine)), said(mine));
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'SlotA')), true);
	await as(OWNER, 'trackerhide', 'SlotA', 'off');
	assert.strictEqual(claims.hidesInTracker(claims.find(ctx.watch.id, 'SlotA')), false);
});

test('the status says why there is no list yet when the placements cannot be had', async (t) => {
	const ctx = await room(t);
	commandsOn(t);
	fakeWorker(t, { acquireResult: { ok: false, reason: 'not-generated-here', detail: 'no output zip' } });
	claims.claim({ watchId: ctx.watch.id, slot: 'SlotA', userId: USER });
	await as(USER, 'trackerhide', 'SlotA', 'on');
	await waitFor(() => monitor.trackerHideStatus(ctx.watch.id, 'SlotA').problem, 'the attempt');
	assert.strictEqual(said(await as(USER, 'trackerhide', 'SlotA')),
		'🗺️ `SlotA`: on, but the bot could not write the list yet (this seed was not generated here). It tries again by itself. ' +
		`\`!ap trackerhide ${ctx.watch.id} SlotA off\` stops it.`);
});

test('!ap help lists trackerhide after hintpings', async (t) => {
	const enabled = config.archipelagoEnabled;
	t.after(() => { config.archipelagoEnabled = enabled; });
	commandsOn(t);
	const msg = await as(USER, 'help');
	assert.match(said(msg), /`!ap hintpings [^\n]*\n`!ap trackerhide \[id\] <slot name> <on\|off>` — for a Divinity Original Sin 2 slot you have claimed, keep a list in the room of its checks whose items only go to slots that have goaled or released, so the DOS2 PopTracker pack hides them\. Anyone in the room can read the list\. Off until you turn it on\./);
});
