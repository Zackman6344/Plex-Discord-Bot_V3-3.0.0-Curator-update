// `!ap trackerhide` on the configured room, watch #0, which keeps its id when /config points it at
// another room. The list it kept is cleared in the old room before the socket moves, its claims and
// the releases heard there stay with the old room, and the old room's record waits for a watch of
// that address to confirm the clear. archipelagoTrackerHideRoom.test.js covers added watches.
//
// Both rooms run one seed, as a seed hosted again does: SlotA (1) plays Divinity Original Sin 2,
// Watcher (2) is the slot the bot watches as, Third (3) has goaled, and Link (4) is an item link of
// Watcher and Third.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const ap = require('./helpers/apServer.js');
const stores = ap.useTempStores('trackerhideconfig');
const { config, claims, monitor, waitFor, USER, sleep, testDiscord } = require('./helpers/catchupRelay.js');
const logic = require('../helpers/archipelagoLogic.js');
const releases = require('../helpers/archipelagoReleases.js');
const trackerHide = require('../helpers/archipelagoTrackerHide.js');

test.after(() => stores.cleanup());

const DOS2 = 'Divinity Original Sin 2';
const KEY = 'plexbot_finished_0_1';
const SEED = 'Seed_TH_CONFIG';
const SLOTS = ['SlotA', 'Watcher', 'Third', 'Link'];
const SLOT_INFO = {
	1: { name: 'SlotA', game: DOS2, type: 1, group_members: [] },
	2: { name: 'Watcher', game: 'Other Game', type: 1, group_members: [] },
	3: { name: 'Third', game: 'Other Game', type: 1, group_members: [] },
	4: { name: 'Link', game: 'Other Game', type: 2, group_members: [2, 3] }
};
const RECEIVERS = [[1001, 3], [1002, 2], [1003, 1], [1004, 4]];
const SETTINGS = ['archipelagoEnabled', 'archipelagoRoomUrl', 'archipelagoHost', 'archipelagoPort',
	'archipelagoSlot', 'archipelagoChannelId', 'archipelagoPassword'];

const sets = (server) => server.received.filter(p => p.cmd === 'Set' && p.key === KEY);
const valueOf = (packet) => packet.operations[0].value;
const lastSet = (server) => sets(server)[sets(server).length - 1];
const recordedSlots = (server) => [...trackerHide.recorded(`direct:127.0.0.1:${server.port}|${SEED}`, 0).keys()];
const entryOf = (id) => monitor.listWatches().find(e => e.watch.id === id);

const release = (slot) => ({
	cmd: 'PrintJSON', type: 'Release', team: 0, slot,
	data: [{ text: `Player ${slot} (Team #1) has released all remaining items from their world.` }]
});

/** Two rooms of the seed, the placements read faked, and the configured room on the first. */
async function configured(t) {
	const rooms = [];
	for (let i = 0; i < 2; i++) {
		rooms.push(await ap.startFakeServer({
			slots: SLOTS, watchSlot: 2, seedName: SEED, answerGet: true, statuses: { 3: 30, 4: 30 }, slotInfo: SLOT_INFO
		}));
	}
	t.mock.method(logic, 'readReceivers', async (seed, slots) => ({
		ok: true,
		results: slots.map(slot => (slot === 1 ? { slot, receivers: RECEIVERS } : { slot, error: 'not a slot in this multiworld' }))
	}));
	const saved = Object.fromEntries(SETTINGS.map(name => [name, config[name]]));
	t.after(async () => {
		// Incomplete settings retire the configured room, as a cleared /config does.
		config.archipelagoSlot = '';
		monitor.applyConfig();
		Object.assign(config, saved);
		trackerHide.reset();
		claims.reset();
		for (const room of rooms) await ap.closeServer(room.wss);
	});
	Object.assign(config, {
		archipelagoEnabled: true, archipelagoRoomUrl: '', archipelagoHost: '127.0.0.1', archipelagoPort: rooms[0].port,
		archipelagoSlot: 'Watcher', archipelagoChannelId: 'chan-cfg', archipelagoPassword: ''
	});
	monitor.startArchipelagoMonitor(testDiscord().client);
	await on(rooms[0]);
	return rooms;
}

/** Wait for the configured room to be connected to this room, with its goals read. */
function on(room) {
	return waitFor(() => {
		const entry = entryOf(monitor.CONFIG_WATCH_ID);
		return entry && entry.status === 'connected' && entry.address === `127.0.0.1:${room.port}` && entry.finished >= 2;
	}, `the configured room on 127.0.0.1:${room.port}`);
}

async function turnedOn(room) {
	const before = sets(room).length;
	claims.claim({ watchId: monitor.CONFIG_WATCH_ID, slot: 'SlotA', userId: USER });
	await monitor.setTrackerHide(monitor.CONFIG_WATCH_ID, 'SlotA', true);
	await waitFor(() => sets(room).length > before, 'the key');
	return lastSet(room);
}

function repoint(room) {
	config.archipelagoPort = room.port;
	monitor.applyConfig();
}

const watchFile = () => JSON.parse(fs.readFileSync(process.env.PLEXBOT_AP_WATCHES_FILE, 'utf8'));

/** The key turned on in the first room, and slot 2 released there. */
async function releasedInFirst(first) {
	await turnedOn(first);
	first.sendPacket(release(2));
	await waitFor(() => sets(first).length === 2, 'the key after the release');
	assert.deepStrictEqual(releases.heard(monitor.CONFIG_WATCH_ID, SEED), new Set([2]));
}

/** The monitor switched off, as archipelagoEnabled off in /config does. */
function monitorOff() {
	config.archipelagoEnabled = false;
	monitor.applyConfig();
	assert.strictEqual(entryOf(monitor.CONFIG_WATCH_ID), undefined);
}

/** A start with nothing in memory, as after the bot was stopped: everything comes off disk. */
function freshStart() {
	claims.reset();
	releases.reset();
	trackerHide.reset();
	config.archipelagoEnabled = true;
	monitor.startArchipelagoMonitor(testDiscord().client);
}

test('pointed at another room, the configured room clears its list and takes nothing of the old room along', async (t) => {
	const [first, second] = await configured(t);
	const id = monitor.CONFIG_WATCH_ID;
	await turnedOn(first);
	first.sendPacket(release(2));
	await waitFor(() => sets(first).length === 2, 'the key after the release');
	assert.deepStrictEqual(valueOf(lastSet(first)).finished_slots, [2, 3]);

	repoint(second);
	await waitFor(() => sets(first).length === 3, 'the clear in the old room');
	assert.strictEqual(valueOf(lastSet(first)), null);
	assert.strictEqual(lastSet(first).want_reply, false, 'the socket closes straight after');
	assert.ok(!claims.find(id, 'SlotA'), 'the claim stayed with the old room');
	assert.deepStrictEqual(releases.heard(id, SEED), new Set(), 'and so did the release heard there');
	assert.deepStrictEqual(recordedSlots(first), [1], 'the old room\'s record waits for a confirmed clear');
	assert.strictEqual(watchFile().configRoom, `direct:127.0.0.1:${second.port}`, 'the next start compares with the new room');

	await on(second);
	await sleep(200);
	assert.deepStrictEqual(sets(second), [], 'nothing in the new room without a claim there');
	const key = await turnedOn(second);
	assert.deepStrictEqual(valueOf(key).finished_slots, [3], 'the old room\'s release is no release here');
	assert.deepStrictEqual(valueOf(key).for_finished, [1001]);

	// Back at the first room, where nothing is on now: the record's key is cleared, and confirmed.
	repoint(first);
	await waitFor(() => recordedSlots(first).length === 0, 'the old room\'s record, once the clear is confirmed');
	assert.strictEqual(valueOf(lastSet(first)), null);
	assert.strictEqual(lastSet(first).want_reply, true);
	assert.strictEqual(valueOf(lastSet(second)), null, 'and the list it kept in the second room went as it left');
});

test('pointed at another room while the monitor was off, it still takes nothing of the old room along', async (t) => {
	// No state for #0 to compare with when the monitor comes back on: the room it last followed is
	// what tells the move apart from a plain start.
	const [first, second] = await configured(t);
	const id = monitor.CONFIG_WATCH_ID;
	await releasedInFirst(first);

	monitorOff();
	config.archipelagoPort = second.port;
	monitor.applyConfig();
	config.archipelagoEnabled = true;
	monitor.applyConfig();
	await on(second);
	assert.deepStrictEqual(releases.heard(id, SEED), new Set(), 'the release heard in the old room is forgotten');
	assert.ok(!claims.find(id, 'SlotA'), 'and the claim stayed with the old room');
	await sleep(200);
	assert.deepStrictEqual(sets(second), []);

	const key = await turnedOn(second);
	assert.deepStrictEqual(valueOf(key).finished_slots, [3], 'slot 2 was released in the other room only');
	assert.deepStrictEqual(valueOf(key).for_finished, [1001]);
});

test('pointed at another room while the bot was stopped, it still takes nothing of the old room along', async (t) => {
	const [first, second] = await configured(t);
	const id = monitor.CONFIG_WATCH_ID;
	await releasedInFirst(first);

	// Stopped; its settings edited by hand; started again with nothing in memory.
	monitorOff();
	assert.strictEqual(watchFile().configRoom, `direct:127.0.0.1:${first.port}`, 'the room it followed is on disk');
	config.archipelagoPort = second.port;
	freshStart();
	await on(second);
	assert.deepStrictEqual(releases.heard(id, SEED), new Set());
	assert.ok(!claims.find(id, 'SlotA'));
	assert.strictEqual(watchFile().configRoom, `direct:127.0.0.1:${second.port}`);

	const key = await turnedOn(second);
	assert.deepStrictEqual(valueOf(key).finished_slots, [3]);
	assert.deepStrictEqual(valueOf(key).for_finished, [1001]);
});

test('started again on the same room, it keeps the releases heard and the claims made there', async (t) => {
	const [first] = await configured(t);
	const id = monitor.CONFIG_WATCH_ID;
	await releasedInFirst(first);

	monitorOff();
	freshStart();
	await on(first);
	await waitFor(() => sets(first).length === 3, 'the key written again on connect');
	assert.deepStrictEqual(releases.heard(id, SEED), new Set([2]));
	assert.ok(claims.hidesInTracker(claims.find(id, 'SlotA')));
	assert.deepStrictEqual(valueOf(lastSet(first)).finished_slots, [2, 3]);
});

test('the first start on a watch file that names no room keeps what the configured room had', async (t) => {
	// Builds before this one wrote no configRoom, so the bot's first start after the update must not
	// take a room it cannot compare with for a move.
	const [first] = await configured(t);
	const id = monitor.CONFIG_WATCH_ID;
	await releasedInFirst(first);

	monitorOff();
	const { configRoom, ...older } = watchFile();
	assert.ok(configRoom);
	fs.writeFileSync(process.env.PLEXBOT_AP_WATCHES_FILE, JSON.stringify(older));
	freshStart();
	await on(first);
	assert.deepStrictEqual(releases.heard(id, SEED), new Set([2]));
	assert.ok(claims.hidesInTracker(claims.find(id, 'SlotA')));
	assert.strictEqual(watchFile().configRoom, configRoom, 'and notes the room for next time');
});

test('a watch of the old room\'s address confirms the clear the configured room sent as it moved', async (t) => {
	const [first, second] = await configured(t);
	await turnedOn(first);
	const { watch, outcome } = await monitor.addWatch({ target: `127.0.0.1:${first.port}`, slot: 'Watcher', channelId: 'chan-w' }, 15000);
	assert.strictEqual(outcome, 'connected');
	t.after(() => monitor.removeWatch(watch.id));
	await waitFor(() => entryOf(watch.id).finished >= 2, 'the other watch\'s goals');
	await sleep(200);
	assert.strictEqual(sets(first).length, 1, 'the configured room keeps the list, so the other watch leaves it be');

	repoint(second);
	await waitFor(() => recordedSlots(first).length === 0, 'the record, once the other watch\'s clear is confirmed');
	assert.strictEqual(valueOf(lastSet(first)), null);
	assert.strictEqual(lastSet(first).want_reply, true);
});

test('settings cleared in /config clear the list the configured room kept, and the room\'s other watch confirms it', async (t) => {
	const [first] = await configured(t);
	await turnedOn(first);
	const { watch, outcome } = await monitor.addWatch({ target: `127.0.0.1:${first.port}`, slot: 'Watcher', channelId: 'chan-w' }, 15000);
	assert.strictEqual(outcome, 'connected');
	t.after(() => monitor.removeWatch(watch.id));
	await waitFor(() => entryOf(watch.id).finished >= 2, 'the other watch\'s goals');

	config.archipelagoSlot = '';
	monitor.applyConfig();
	assert.strictEqual(entryOf(monitor.CONFIG_WATCH_ID), undefined);
	await waitFor(() => recordedSlots(first).length === 0, 'the record, once the other watch\'s clear is confirmed');
	const [, own, confirmed] = sets(first);
	assert.deepStrictEqual([valueOf(own), own.want_reply], [null, false], 'the configured room\'s own, as it went');
	assert.deepStrictEqual([valueOf(confirmed), confirmed.want_reply], [null, true]);
});
