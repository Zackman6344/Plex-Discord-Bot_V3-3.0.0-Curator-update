// helpers/apMediaClient.js: the Plex Media game client, against a stand-in Archipelago server.
//
// What it has to get right, each a thing the observer client it is built on does differently or
// not at all: a Connect the server accepts from a game client (the game, items_handling 7, no
// Tracker tag, slot_data only when it is not already held); the item list kept by index, with a
// Sync when a frame was missed; checks and the goal going out only on a live connection, and
// saying so; InvalidPacket surfaced instead of dropped; a refused connection stopping for good;
// the room read again before every connection attempt; no Connect at all to a room on another seed
// than the slot's, behind a room URL only after its page was read again four times; and a listener
// that throws, the base's 'status' listeners included, breaking nothing.
//
// Harness: the real client against test/helpers/apMediaServer.js on a loopback port, and, with no
// socket at all, frames fed through the client's own packet queue the way its socket feeds them
// (feed() below). A reconnect is stop() then start(), or the backoff timer's own callback run at
// once (backoffNow() below): nothing here waits out the 5 s backoff.

const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');

const { ApMediaClient } = require('../helpers/apMediaClient.js');
const { ArchipelagoClient, CLIENT_VERSION } = require('../helpers/archipelagoClient.js');
const dataCache = require('../helpers/archipelagoData.js');
const contracts = require('../helpers/apMediaContracts.js');
const links = require('../helpers/apMediaLinks.js');
const logger = require('../helpers/logger.js');
const { startApMediaServer, connectRaw } = require('./helpers/apMediaServer.js');
const { waitFor } = require('./helpers/apServer.js');

const PLEX = 1;
const SLOT = 'ZackPlex';
const loc = (j) => contracts.checkId(j);
const unlock = (i) => contracts.unlockId(i);
const item = (id, location = -2, player = 0, flags = 1) => ({ item: id, location, player, flags, class: 'NetworkItem' });

// Every event the client can raise, in the order it raised them.
function record(client) {
	const events = [];
	for (const name of ['connected', 'items', 'checked', 'invalid', 'fatal', 'orphaned', 'stale', 'scouted']) {
		client.on(name, (payload) => events.push({ name, payload }));
	}
	return events;
}

const named = (events, name) => events.filter(event => event.name === name).map(event => event.payload);

async function serve(t, options = {}) {
	const server = await startApMediaServer(options);
	t.after(() => server.close());
	return server;
}

function connect(t, server, options = {}) {
	const client = new ApMediaClient({ target: server.target, slot: SLOT, label: 'test', ...options });
	t.after(() => client.stop());
	const events = record(client);
	client.start();
	return { client, events };
}

// The socket's message handler queues a whole frame before any of it runs. This does the same, then
// waits until the queue stops growing, since a Connected adds its inventory settle to it.
async function feed(client, packets) {
	for (const packet of packets) {
		client.queue = client.queue.then(() => client._handlePacket(packet));
	}
	let tail;
	do {
		tail = client.queue;
		await tail;
	} while (tail !== client.queue);
}

// A client with no socket: what it sends is captured instead of dropped.
function offline(options = {}) {
	const client = new ApMediaClient({ target: { kind: 'direct', host: '127.0.0.1', port: 9 }, slot: SLOT, label: 'offline', ...options });
	const sent = [];
	client._send = (packet) => sent.push(packet);
	return { client, sent, events: record(client) };
}

// What the backoff timer does when it fires, done now instead of seconds from now.
function backoffNow(client) {
	clearTimeout(client.reconnectTimer);
	return client._open();
}

const connectedPacket = (extra = {}) => ({
	cmd: 'Connected', team: 0, slot: PLEX,
	players: [{ team: 0, slot: PLEX, name: SLOT, alias: SLOT }],
	slot_info: { [PLEX]: { name: SLOT, game: contracts.GAME, type: 1 } },
	missing_locations: [loc(1)], checked_locations: [], hint_points: 0,
	...extra,
});

// --- the connection ---------------------------------------------------------------------

test('connects as a Plex Media game client, not as an observer', async (t) => {
	const slotData = { schema: 1, game: contracts.GAME, entries: [] };
	const server = await serve(t, {
		slotData: { [PLEX]: slotData },
		locations: { [PLEX]: [loc(1), loc(2), loc(3)] },
		checked: { [PLEX]: [loc(1)] },
	});
	const asked = [];
	const { client, events } = connect(t, server, { hasSlotData: (seed, slot) => { asked.push([seed, slot]); return false; } });
	await waitFor(() => named(events, 'items').length === 1, 'the inventory');

	const hello = server.received.find(packet => packet.cmd === 'Connect');
	assert.strictEqual(hello.game, 'Plex Media');
	assert.strictEqual(hello.name, SLOT);
	assert.strictEqual(hello.items_handling, 7, 'own-world items and the start inventory need bits 1 and 2');
	assert.deepStrictEqual(hello.tags, ['AP', 'PlexMediaBot', 'NoText']);
	assert.ok(!hello.tags.includes('Tracker'), 'the server refuses checks from a Tracker');
	assert.strictEqual(hello.slot_data, true);
	assert.strictEqual(hello.password, null);
	assert.deepStrictEqual(hello.version, CLIENT_VERSION);
	assert.deepStrictEqual(asked, [['Seed_PLEX', SLOT]], 'asked about the seed RoomInfo named');

	// No data package and no room-wide goal and hint read: this client never shows a name.
	assert.deepStrictEqual(server.received.map(packet => packet.cmd), ['Connect']);

	assert.deepStrictEqual(events.map(event => event.name), ['connected', 'items']);
	const [hello2] = named(events, 'connected');
	assert.strictEqual(hello2.seedName, 'Seed_PLEX');
	assert.strictEqual(hello2.team, 0);
	assert.strictEqual(hello2.slot, SLOT);
	assert.strictEqual(hello2.slotId, PLEX);
	assert.deepStrictEqual(hello2.slotData, slotData);
	assert.deepStrictEqual(hello2.checked, new Set([loc(1)]));
	assert.deepStrictEqual(hello2.missing, new Set([loc(2), loc(3)]));
	assert.deepStrictEqual(named(events, 'items')[0], { items: [], added: [] }, 'an empty slot still says so');
	assert.strictEqual(client.isReady, true);
	assert.strictEqual(client.inventoryKnown, true);
});

test('slot_data already held for the seed is not asked for again', async (t) => {
	const server = await serve(t, { slotData: { [PLEX]: { schema: 1 } } });
	const { client, events } = connect(t, server, { hasSlotData: (seed, slot) => seed === 'Seed_PLEX' && slot === SLOT });
	await waitFor(() => named(events, 'connected').length === 1, 'the connection');

	assert.strictEqual(server.received.find(packet => packet.cmd === 'Connect').slot_data, false);
	assert.strictEqual(named(events, 'connected')[0].slotData, null);
	assert.strictEqual(client.slotData, null);
});

test('RoomInfo loads no data package and asks for none, while the observer still does', async (t) => {
	const loads = [];
	const realLoad = dataCache.load;
	dataCache.load = async (...args) => { loads.push(args); return null; };
	t.after(() => { dataCache.load = realLoad; });
	const roomInfo = {
		cmd: 'RoomInfo', games: ['Plex Media', 'ChecksFinder'],
		datapackage_checksums: { 'Plex Media': 'sum-a', ChecksFinder: 'sum-b' }, password: false, seed_name: 'Seed_DP',
	};

	const { client, sent } = offline({ hasSlotData: (seed) => seed === 'Seed_DP' });
	await feed(client, [roomInfo]);
	assert.deepStrictEqual(loads, []);
	assert.deepStrictEqual(sent.map(packet => packet.cmd), ['Connect']);
	assert.strictEqual(sent[0].slot_data, false, 'held for this seed');

	// No seed name, nothing to key a held copy on: ask.
	const unnamed = offline({ hasSlotData: () => true });
	await feed(unnamed.client, [{ ...roomInfo, seed_name: undefined }]);
	assert.strictEqual(unnamed.sent.at(-1).slot_data, true);

	const observer = new ArchipelagoClient({ target: { kind: 'direct', host: '127.0.0.1', port: 9 }, slot: 'Watcher' });
	const observerSent = [];
	observer._send = (packet) => observerSent.push(packet);
	await observer._handlePacket(roomInfo);
	assert.strictEqual(loads.length, 2);
	assert.deepStrictEqual(observerSent.map(packet => packet.cmd), ['GetDataPackage', 'Connect']);
	assert.deepStrictEqual(observerSent[1].tags, ['Tracker']);
});

// --- items --------------------------------------------------------------------------------

test('the start inventory shares the Connected frame, and later items append', async (t) => {
	const server = await serve(t, { startInventory: { [PLEX]: [{ item: unlock(1), flags: 1 }, { item: unlock(2), flags: 1 }] } });
	const { client, events } = connect(t, server);
	await waitFor(() => named(events, 'items').length === 1, 'the start inventory');

	const frame = server.frames.find(sent => sent.packets.some(packet => packet.cmd === 'Connected'));
	assert.deepStrictEqual(frame.packets.map(packet => packet.cmd), ['Connected', 'ReceivedItems']);
	assert.deepStrictEqual(events.map(event => event.name), ['connected', 'items'], 'one items event, not two');
	const [first] = named(events, 'items');
	assert.deepStrictEqual(first.items.map(got => [got.item, got.location, got.player]), [[unlock(1), -2, 0], [unlock(2), -2, 0]]);
	assert.deepStrictEqual(first.added, first.items);

	server.pushItems(PLEX, [{ item: unlock(3), location: 55, player: 2, flags: 1 }]);
	await waitFor(() => named(events, 'items').length === 2, 'the next item');
	assert.deepStrictEqual(named(events, 'items')[1].added.map(got => got.item), [unlock(3)]);
	assert.deepStrictEqual(client.items.map(got => got.item), [unlock(1), unlock(2), unlock(3)]);
});

test('a lost items frame is noticed at the next one and repaired with a Sync', async (t) => {
	const server = await serve(t, { startInventory: { [PLEX]: [{ item: unlock(1), flags: 1 }] } });
	const { client, events } = connect(t, server);
	await waitFor(() => client.inventoryKnown, 'the start inventory');

	server.loseItems(PLEX, [{ item: unlock(2), location: 70, player: 2, flags: 1 }]);
	server.pushItems(PLEX, [{ item: unlock(3), location: 71, player: 2, flags: 1 }]);
	await waitFor(() => client.items.length === 3, 'the repaired list');

	assert.strictEqual(server.received.filter(packet => packet.cmd === 'Sync').length, 1);
	assert.deepStrictEqual(client.items.map(got => got.item), [unlock(1), unlock(2), unlock(3)]);
	assert.strictEqual(named(events, 'items').length, 2, 'the out-of-step frame raised nothing');
	assert.deepStrictEqual(named(events, 'items')[1].added.map(got => got.item), [unlock(2), unlock(3)]);
});

test('one items event follows every Connected, whether or not items came with it', async () => {
	const { client, events } = offline();
	await feed(client, [connectedPacket()]);
	assert.deepStrictEqual(events.map(event => event.name), ['connected', 'items']);
	assert.deepStrictEqual(named(events, 'items')[0], { items: [], added: [] });

	// A reconnect: the list starts again from the frame's own index 0.
	const start = [item(unlock(1)), item(unlock(2))];
	await feed(client, [connectedPacket(), { cmd: 'ReceivedItems', index: 0, items: start }]);
	assert.deepStrictEqual(events.map(event => event.name), ['connected', 'items', 'connected', 'items']);
	assert.deepStrictEqual(named(events, 'items')[1], { items: start, added: start });
	assert.strictEqual(client.inventoryKnown, true);
});

test('a reconnect to a slot that now holds nothing empties the list, and says so', async () => {
	const { client, events } = offline();
	const atConnected = [];
	client.on('connected', () => atConnected.push({ known: client.inventoryKnown, held: client.items.length }));
	const a = item(unlock(1));
	await feed(client, [{ cmd: 'RoomInfo', games: [contracts.GAME], seed_name: 'Seed_OLD' }]);
	await feed(client, [connectedPacket(), { cmd: 'ReceivedItems', index: 0, items: [a] }]);
	assert.deepStrictEqual(client.items, [a]);

	// Say the watch was re-pointed at a new seed whose slot starts empty. The server sends that
	// slot no ReceivedItems at all, so only the reset at Connected keeps the old seed's items out.
	await feed(client, [{ cmd: 'RoomInfo', games: [contracts.GAME], seed_name: 'Seed_NEW' }]);
	await feed(client, [connectedPacket()]);
	assert.deepStrictEqual(events.map(event => event.name), ['connected', 'items', 'connected', 'items']);
	assert.strictEqual(named(events, 'connected')[1].seedName, 'Seed_NEW');
	assert.deepStrictEqual(named(events, 'items')[1], { items: [], added: [] });
	assert.deepStrictEqual(client.items, []);
	assert.strictEqual(client.inventoryKnown, true);
	assert.deepStrictEqual(atConnected, [{ known: false, held: 0 }, { known: false, held: 0 }],
		'unknown from each Connected until its frame has been handled');
});

test('items append by index; a gap asks for a Sync and changes nothing', async () => {
	const { client, sent, events } = offline();
	const a = item(unlock(1));
	const b = item(unlock(2), loc(5), 2);
	const c = item(unlock(3), loc(6), 2);
	await feed(client, [connectedPacket(), { cmd: 'ReceivedItems', index: 0, items: [a] }]);
	await feed(client, [{ cmd: 'ReceivedItems', index: 1, items: [b] }]);
	assert.deepStrictEqual(client.items, [a, b]);
	assert.deepStrictEqual(named(events, 'items').at(-1).added, [b]);

	const before = events.length;
	await feed(client, [{ cmd: 'ReceivedItems', index: 3, items: [c] }]);
	assert.deepStrictEqual(sent.map(packet => packet.cmd), ['Sync']);
	assert.strictEqual(events.length, before);
	assert.deepStrictEqual(client.items, [a, b]);

	// The server answers a Sync with everything at index 0; only what was missing is news.
	await feed(client, [{ cmd: 'ReceivedItems', index: 0, items: [a, b, c] }]);
	assert.deepStrictEqual(named(events, 'items').at(-1), { items: [a, b, c], added: [c] });
});

test('a listener that throws cannot stall the client', async () => {
	const { client, events } = offline();
	client.on('connected', () => { throw new Error('a listener bug'); });
	// The base emits 'status' inside its own Connected handling, before this class's runs.
	client.on('status', () => { throw new Error('a status listener bug'); });
	await feed(client, [connectedPacket(), { cmd: 'ReceivedItems', index: 0, items: [item(unlock(1))] }]);
	assert.deepStrictEqual(events.map(event => event.name), ['connected', 'items']);
	assert.strictEqual(client.connected, true);
	assert.strictEqual(client.inventoryKnown, true);
	assert.strictEqual(client.items.length, 1);
});

test('a status listener that throws cannot keep the client from connecting or reconnecting', async (t) => {
	const server = await serve(t);
	const client = new ApMediaClient({ target: server.target, slot: SLOT, label: 'test' });
	t.after(() => client.stop());
	const events = record(client);
	const statuses = [];
	client.on('status', (status) => {
		statuses.push(status.state);
		throw new Error('a status listener bug');
	});
	client.start();
	await waitFor(() => client.isReady && client.inventoryKnown, 'the connection');
	assert.deepStrictEqual(events.map(event => event.name), ['connected', 'items']);

	server.clientsOn(PLEX)[0].socket.terminate();
	await waitFor(() => client.reconnectTimer !== null, 'the backoff timer');
	await backoffNow(client);
	await waitFor(() => named(events, 'connected').length === 2, 'the reconnect');
	assert.deepStrictEqual(statuses, ['connecting', 'connected', 'disconnected', 'connecting', 'connected']);
});

test('a status listener that stops the client during Connected leaves no connection behind', async () => {
	const { client, events } = offline();
	client.on('status', (status) => { if (status.state === 'connected') client.stop(); });
	await feed(client, [connectedPacket(), { cmd: 'ReceivedItems', index: 0, items: [item(unlock(1))] }]);
	assert.deepStrictEqual(events, []);
	assert.strictEqual(client.connected, false);
	assert.strictEqual(client.inventoryKnown, false);
	assert.deepStrictEqual(client.items, []);
});

test('a status listener that restarts the client during Connected leaves it to the next connection', async (t) => {
	const server = await serve(t);
	const client = new ApMediaClient({ target: server.target, slot: SLOT, label: 'test' });
	t.after(() => client.stop());
	const events = record(client);
	let restarted = false;
	client.on('status', (status) => {
		if (status.state !== 'connected' || restarted) return;
		restarted = true;
		client.stop();
		client.start();
	});
	client.start();
	await waitFor(() => server.connectionsOpened === 2 && client.isReady && client.inventoryKnown, 'the second connection');
	assert.deepStrictEqual(events.map(event => event.name), ['connected', 'items'], 'nothing for the connection given up');
});

// --- checks and the goal ------------------------------------------------------------------

test('checks go out once, as whole numbers, and come back as checked', async (t) => {
	const server = await serve(t, {
		locations: { [PLEX]: [loc(1), loc(2), loc(3), loc(4)] },
		placements: { [loc(2)]: { item: unlock(9), player: PLEX, flags: 1 } },
	});
	const { client, events } = connect(t, server);
	await waitFor(() => client.isReady && client.inventoryKnown, 'the connection');

	assert.strictEqual(client.sendChecks([String(loc(2)), loc(2), loc(3), 'nonsense', null, loc(99)]), true);
	await waitFor(() => named(events, 'checked').length === 1, 'the RoomUpdate');

	assert.deepStrictEqual(server.received.filter(packet => packet.cmd === 'LocationChecks').map(packet => packet.locations), [[loc(2), loc(3), loc(99)]]);
	assert.deepStrictEqual(named(events, 'checked')[0].ids, [loc(2), loc(3)], 'only the slot\'s own register');
	assert.ok(client.checkedLocations.has(loc(2)) && client.checkedLocations.has(loc(3)));
	assert.ok(!client.missingLocations.has(loc(2)) && client.missingLocations.has(loc(4)));

	// loc(2) held the slot's own unlock, which the server sends before its RoomUpdate.
	const order = events.map(event => event.name);
	assert.ok(order.lastIndexOf('items') < order.indexOf('checked'));
	assert.deepStrictEqual(named(events, 'items').at(-1).added.map(got => [got.item, got.location, got.player]), [[unlock(9), loc(2), PLEX]]);
});

test('the goal goes out as StatusUpdate 30', async (t) => {
	const server = await serve(t);
	const { client } = connect(t, server);
	await waitFor(() => client.isReady, 'the connection');

	assert.strictEqual(client.sendGoal(), true);
	await waitFor(() => server.statuses.get(PLEX) === contracts.CLIENT_GOAL, 'the goal on the server');
	assert.deepStrictEqual(server.received.filter(packet => packet.cmd === 'StatusUpdate'), [{ cmd: 'StatusUpdate', status: 30 }]);
});

test('nothing goes out while not connected, and the caller is told', async (t) => {
	const server = await serve(t, { locations: { [PLEX]: [loc(1)] } });
	const client = new ApMediaClient({ target: server.target, slot: SLOT, label: 'test' });
	t.after(() => client.stop());
	assert.strictEqual(client.isReady, false);
	assert.strictEqual(client.sendChecks([loc(1)]), false);
	assert.strictEqual(client.sendGoal(), false);

	client.start();
	await waitFor(() => client.isReady, 'the connection');
	client.stop();
	assert.strictEqual(client.sendChecks([loc(1)]), false);
	assert.strictEqual(client.sendGoal(), false);
	await new Promise(resolve => setTimeout(resolve, 50));
	assert.deepStrictEqual(server.received.map(packet => packet.cmd), ['Connect']);
});

test('a socket that is already closing counts as down', () => {
	// `connected` stays true until the socket's 'close' event, and ws drops a frame sent on a
	// closing socket without throwing.
	const { client } = offline();
	const frames = [];
	client.connected = true;
	client.socket = { readyState: WebSocket.CLOSING, send: (data) => frames.push(JSON.parse(data)) };
	assert.strictEqual(client.isReady, false);
	assert.strictEqual(client.sendChecks([loc(1)]), false);
	assert.strictEqual(client.sendGoal(), false);
	assert.deepStrictEqual(frames, []);

	client.socket.readyState = WebSocket.OPEN;
	assert.strictEqual(client.isReady, true);
	assert.strictEqual(client.sendChecks([loc(1)]), true);
	assert.strictEqual(client.sendGoal(), true);
	assert.deepStrictEqual(frames, [[{ cmd: 'LocationChecks', locations: [loc(1)] }], [{ cmd: 'StatusUpdate', status: 30 }]]);
	client.socket = null;
});

test('checks sent from a connected listener go out on the new connection', async (t) => {
	const pending = [loc(1), loc(2), loc(3)];
	const server = await serve(t, { locations: { [PLEX]: pending } });
	const { client, events } = connect(t, server);
	await waitFor(() => client.isReady, 'the first connection');
	client.stop();
	await waitFor(() => server.clientsOn(PLEX).length === 0, 'the first socket to close');
	assert.strictEqual(client.sendChecks(pending), false, 'while down they stay the caller\'s to keep');

	const results = [];
	client.on('connected', () => results.push(client.sendChecks(pending)));
	client.start();
	await waitFor(() => named(events, 'checked').length === 1, 'the checks to register');

	assert.deepStrictEqual(results, [true], 'connected is already true when the event fires');
	assert.strictEqual(server.connectionsOpened, 2);
	assert.deepStrictEqual(server.received.filter(packet => packet.cmd === 'LocationChecks').map(packet => packet.locations), [pending]);
	assert.deepStrictEqual(named(events, 'checked')[0].ids, pending);
});

test('checks registered by the slot\'s other client are reported too', async (t) => {
	const server = await serve(t, { locations: { [PLEX]: [loc(1), loc(4)] } });
	const { client, events } = connect(t, server);
	await waitFor(() => client.isReady, 'the connection');

	server.checkFromElsewhere(PLEX, [loc(4)]);
	await waitFor(() => named(events, 'checked').length === 1, 'the RoomUpdate');
	assert.deepStrictEqual(named(events, 'checked')[0].ids, [loc(4)]);
	assert.ok(client.checkedLocations.has(loc(4)));
});

test('RoomUpdate: nothing checked raises nothing, and the base still reads the players', async () => {
	const { client, events } = offline();
	await feed(client, [connectedPacket({ missing_locations: [loc(1), loc(2)] })]);
	await feed(client, [{ cmd: 'RoomUpdate', checked_locations: [] }]);
	assert.deepStrictEqual(named(events, 'checked'), []);

	await feed(client, [{
		cmd: 'RoomUpdate', checked_locations: [loc(2), String(loc(2))],
		players: [{ team: 0, slot: PLEX, name: SLOT, alias: 'Zack (afk)' }],
	}]);
	assert.deepStrictEqual(named(events, 'checked'), [{ ids: [loc(2)] }]);
	assert.ok(client.checkedLocations.has(loc(2)) && !client.missingLocations.has(loc(2)));
	assert.strictEqual(client.lookupTables().playerName(PLEX), 'Zack (afk)');
});

// --- a scout and a room line (wave 3) ------------------------------------------------------

test('scout() sends one LocationScouts of the missing locations it is given, with create_as_hint 0, and LocationInfo comes back as scouted', async (t) => {
	const server = await serve(t, {
		locations: { [PLEX]: [loc(1), loc(2), loc(3)] },
		checked: { [PLEX]: [loc(1)] },
		placements: { [loc(2)]: { item: 77, player: 2, flags: 1 } },
	});
	const { client, events } = connect(t, server);
	await waitFor(() => client.isReady && client.inventoryKnown, 'the connection');
	assert.strictEqual(client.scout([loc(1), loc(2), String(loc(2)), loc(3), loc(99), 'x']), true);
	await waitFor(() => named(events, 'scouted').length === 1, 'the LocationInfo');
	assert.deepStrictEqual(server.received.filter((p) => p.cmd === 'LocationScouts'), [{ cmd: 'LocationScouts', locations: [loc(2), loc(3)], create_as_hint: 0 }]);
	assert.deepStrictEqual(named(events, 'scouted')[0].locations.map(({ item, location, player, flags }) => [item, location, player, flags]), [
		[77, loc(2), 2, 1],
		[0, loc(3), PLEX, 0],
	]);
	assert.strictEqual(client.scout([loc(1), loc(99)]), true, 'nothing missing to ask about, and nothing sent');
	assert.strictEqual(client.scout(new Set([loc(3)])), true);
	await waitFor(() => named(events, 'scouted').length === 2, 'the second LocationInfo');
	assert.deepStrictEqual(server.received.filter((p) => p.cmd === 'LocationScouts').map((p) => p.locations), [[loc(2), loc(3)], [loc(3)]]);
});

test('scout() sends nothing while not connected, and a LocationInfo without a list reads as an empty one', async () => {
	const { client, sent, events } = offline();
	assert.strictEqual(client.scout([loc(1)]), false);
	assert.deepStrictEqual(sent, []);
	await feed(client, [{ cmd: 'LocationInfo' }, { cmd: 'LocationInfo', locations: 'x' }]);
	assert.deepStrictEqual(named(events, 'scouted'), [{ locations: [] }, { locations: [] }]);
});

test('the stand-in room closes a socket that scouts a location outside its world, as MultiServer does, and handles nothing after it in the frame', async (t) => {
	const server = await serve(t, { locations: { [PLEX]: [loc(1), loc(2)] } });
	const { client } = connect(t, server);
	await waitFor(() => client.isReady, 'the connection');
	const watcher = await connectRaw(server.port, { name: 'Watcher', game: 'ChecksFinder' });
	t.after(() => watcher.close());
	client.socket.send(JSON.stringify([
		{ cmd: 'LocationScouts', locations: [loc(1), loc(55)], create_as_hint: 0 },
		{ cmd: 'LocationChecks', locations: [loc(2)] },
	]));
	await waitFor(() => watcher.packets.some((p) => p.type === 'Part'), 'the Part line');
	assert.ok(!server.checkedOf(PLEX).has(loc(2)), 'the checks behind the scout were dropped');
	assert.ok(!server.frames.some((f) => f.packets.some((p) => p.cmd === 'LocationInfo')));
});

test('say() sends one Say of printable ASCII cut to 400 characters, and refuses a text the server would run as a command', async (t) => {
	const server = await serve(t);
	const { client } = connect(t, server);
	assert.strictEqual(client.say('Too early.'), false, 'not connected yet');
	await waitFor(() => client.isReady, 'the connection');
	assert.strictEqual(client.say('Leaving this seed: the bot sends my open titles\' checks itself now.'), true);
	assert.strictEqual(client.say('x'.repeat(450)), true);
	const ch = (code) => String.fromCharCode(code);
	const refused = ['!hint', ' !hint', '"!hint"', '\'!release\'', `${ch(92)}!release`, `two${ch(10)}lines`, `a${ch(9)}b`, `bell${ch(7)}`, `caf${ch(0xe9)}`, '', '   ', null, 42];
	for (const text of refused) assert.strictEqual(client.say(text), false, JSON.stringify(text));
	await waitFor(() => server.said.length === 2, 'the two lines');
	assert.deepStrictEqual(server.received.filter((p) => p.cmd === 'Say').map((p) => p.text), [
		'Leaving this seed: the bot sends my open titles\' checks itself now.',
		'x'.repeat(400),
	]);
	assert.deepStrictEqual(server.said.map(({ slot, command }) => [slot, command]), [[PLEX, false], [PLEX, false]]);
});

test('the stand-in room broadcasts a Say as chat to every client but a NoText one, as MultiServer does', async (t) => {
	const server = await serve(t, { slots: [{ name: SLOT, game: contracts.GAME }, { name: 'Watcher', game: 'ChecksFinder', alias: 'Wat' }] });
	const { client } = connect(t, server);
	await waitFor(() => client.isReady, 'the connection');
	const watcher = await connectRaw(server.port, { name: 'Watcher', game: 'ChecksFinder' });
	t.after(() => watcher.close());
	watcher.socket.send(JSON.stringify([{ cmd: 'Say', text: 'hello room' }, { cmd: 'Say', text: '!hint Sword' }]));
	await waitFor(() => server.said.length === 2, 'the two lines');
	assert.deepStrictEqual(server.said, [{ slot: 2, text: 'hello room', command: false }, { slot: 2, text: '!hint Sword', command: true }]);
	await waitFor(() => watcher.packets.filter((p) => p.type === 'Chat').length === 2, 'the chat lines');
	assert.deepStrictEqual(watcher.packets.filter((p) => p.type === 'Chat').map((p) => [p.data[0].text, p.message, p.slot]), [
		['Wat (Watcher): hello room', 'hello room', 2],
		['Wat (Watcher): !hint Sword', '!hint Sword', 2],
	]);
	assert.ok(!server.frames.some((f) => f.to === server.clientsOn(PLEX)[0].id && f.packets.some((p) => p.type === 'Chat')), 'the game client carries NoText');
});

// --- what the server refuses --------------------------------------------------------------

test('a client the server takes for a tracker hears why its checks and goal were refused', async (t) => {
	class Misconfigured extends ApMediaClient {
		get tags() { return ['Tracker']; }
	}
	const server = await serve(t, { locations: { [PLEX]: [loc(1)] } });
	const client = new Misconfigured({ target: server.target, slot: SLOT, label: 'test' });
	t.after(() => client.stop());
	const events = record(client);
	client.start();
	await waitFor(() => client.isReady && client.inventoryKnown, 'the connection');

	assert.strictEqual(client.sendChecks([loc(1)]), true, 'the packet itself went out');
	assert.strictEqual(client.sendGoal(), true);
	await waitFor(() => named(events, 'invalid').length === 2, 'both refusals');

	const refusals = named(events, 'invalid').map(event => event.packet);
	assert.deepStrictEqual(refusals.map(packet => packet.original_cmd), ['LocationChecks', 'StatusUpdate']);
	assert.match(refusals[0].text, /Trackers can't register new Location Checks/);
	assert.match(refusals[1].text, /Trackers can't register Goal Complete/);
	assert.strictEqual(server.checkedOf(PLEX).size, 0);
	assert.strictEqual(server.statuses.get(PLEX), undefined);
});

test('an InvalidPacket is reported with the room password kept out of it', async () => {
	const { client, events } = offline({ password: 's3cret-pw' });
	await feed(client, [{ cmd: 'InvalidPacket', type: 'cmd', original_cmd: 'LocationChecks', text: 'echoed s3cret-pw back' }]);
	const [{ packet }] = named(events, 'invalid');
	assert.strictEqual(packet.original_cmd, 'LocationChecks');
	assert.strictEqual(packet.text, 'echoed *** back');
});

async function refusal(t, serverOptions, clientOptions = {}) {
	const server = await serve(t, serverOptions);
	const { client, events } = connect(t, server, clientOptions);
	await waitFor(() => named(events, 'fatal').length === 1, 'the refusal');
	// One more turn of the loop: anything that was going to retry at once would have by now.
	await new Promise(resolve => setTimeout(resolve, 100));
	assert.strictEqual(client.stopped, true);
	assert.strictEqual(client.reconnectTimer, null, 'no retry is scheduled');
	assert.strictEqual(server.connectionsOpened, 1);
	assert.strictEqual(client.isReady, false);
	assert.strictEqual(client.sendChecks([loc(1)]), false);
	assert.deepStrictEqual(named(events, 'connected'), []);
	return named(events, 'fatal')[0];
}

test('a mis-cased slot name is refused for good (InvalidSlot)', async (t) => {
	const fatal = await refusal(t, {}, { slot: 'zackplex' });
	assert.deepStrictEqual(fatal, { reason: 'InvalidSlot', errors: ['InvalidSlot'] });
});

test('a slot playing another game is refused for good (InvalidGame)', async (t) => {
	const fatal = await refusal(t, {}, { slot: 'Watcher' });
	assert.deepStrictEqual(fatal, { reason: 'InvalidGame', errors: ['InvalidGame'] });
});

test('a wrong room password is refused for good (InvalidPassword)', async (t) => {
	const fatal = await refusal(t, { password: 'room-pw' }, { password: 'old-pw' });
	assert.deepStrictEqual(fatal, { reason: 'InvalidPassword', errors: ['InvalidPassword'] });
});

// --- the target ---------------------------------------------------------------------------

test('the room and its password are read again before every connection attempt', async (t) => {
	const first = await serve(t, { seedName: 'Seed_A' });
	const second = await serve(t, { seedName: 'Seed_B', password: 'pw-b' });
	let watch = { target: first.target, password: null };
	const client = new ApMediaClient({ slot: SLOT, label: 'test', resolveWatch: () => watch });
	t.after(() => client.stop());
	const events = record(client);

	client.start();
	await waitFor(() => named(events, 'connected').length === 1, 'the first room');
	assert.strictEqual(named(events, 'connected')[0].seedName, 'Seed_A');

	watch = { target: second.target, password: 'pw-b' };
	client.stop();
	client.start();
	await waitFor(() => named(events, 'connected').length === 2, 'the second room');
	assert.strictEqual(named(events, 'connected')[1].seedName, 'Seed_B');
	assert.strictEqual(second.received.find(packet => packet.cmd === 'Connect').password, 'pw-b');
	assert.deepStrictEqual(client.target, second.target);
	assert.deepStrictEqual(named(events, 'fatal'), []);
});

test('a reconnect after a dropped connection reads the room again too', async (t) => {
	const first = await serve(t, { seedName: 'Seed_A' });
	const second = await serve(t, { seedName: 'Seed_B', password: 'pw-b' });
	let watch = { target: first.target, password: null };
	const client = new ApMediaClient({ slot: SLOT, label: 'test', resolveWatch: () => watch });
	t.after(() => client.stop());
	const events = record(client);
	client.start();
	await waitFor(() => named(events, 'connected').length === 1, 'the first room');

	watch = { target: second.target, password: 'pw-b' };
	first.clientsOn(PLEX)[0].socket.terminate();
	await waitFor(() => client.reconnectTimer !== null, 'the backoff timer');
	await backoffNow(client);
	await waitFor(() => named(events, 'connected').length === 2, 'the second room');
	assert.strictEqual(named(events, 'connected')[1].seedName, 'Seed_B');
	assert.strictEqual(second.received.find(packet => packet.cmd === 'Connect').password, 'pw-b');
	assert.strictEqual(first.connectionsOpened, 1, 'the old room is not dialled again');
	assert.deepStrictEqual(named(events, 'fatal'), []);
});

test('a watch removed while the client is down stops it at the next attempt', async (t) => {
	const server = await serve(t);
	let watch = { target: server.target, password: null };
	const client = new ApMediaClient({ slot: SLOT, label: 'test', resolveWatch: () => watch });
	t.after(() => client.stop());
	const events = record(client);
	const statuses = [];
	client.on('status', (status) => statuses.push(status.state));
	client.start();
	await waitFor(() => client.isReady, 'the connection');

	watch = null;
	server.clientsOn(PLEX)[0].socket.terminate();
	await waitFor(() => client.reconnectTimer !== null, 'the backoff timer');
	await backoffNow(client);
	assert.deepStrictEqual(named(events, 'orphaned'), [{ reason: 'orphaned' }]);
	assert.strictEqual(client.stopped, true);
	assert.strictEqual(client.socket, null);
	assert.strictEqual(client.reconnectTimer, null, 'and no retry is scheduled');
	assert.strictEqual(server.connectionsOpened, 1);
	assert.deepStrictEqual(statuses, ['connecting', 'connected', 'disconnected'], 'no attempt was made');
});

test('a watch that is gone stops the client before it dials anything', async (t) => {
	const client = new ApMediaClient({ slot: SLOT, label: 'test', resolveWatch: () => null });
	t.after(() => client.stop());
	const events = record(client);
	const statuses = [];
	client.on('status', (status) => statuses.push(status));

	client.start();
	await waitFor(() => named(events, 'orphaned').length === 1, 'the orphaned event');
	assert.deepStrictEqual(named(events, 'orphaned'), [{ reason: 'orphaned' }]);
	assert.strictEqual(client.stopped, true);
	assert.strictEqual(client.socket, null);
	assert.strictEqual(client.reconnectTimer, null);
	assert.deepStrictEqual(statuses, [], 'not even a connecting status');
});

// --- the seed -----------------------------------------------------------------------------

const roomInfo = (seed) => ({ cmd: 'RoomInfo', games: [contracts.GAME], datapackage_checksums: {}, password: false, seed_name: seed });

// The bug: a link from a removed room took a new room's reused watch id, sent its old slot name
// there and was refused InvalidSlot at every start, which reads as a refusal and not as a new seed.
test('a room on another seed than the slot\'s gets no Connect: the client stops and says which seed', async (t) => {
	const server = await serve(t, { seedName: 'Seed_NEW', slots: [{ name: 'OtherPlex', game: contracts.GAME }] });
	const { client, events } = connect(t, server, { expectedSeed: () => 'Seed_PLEX' });
	await waitFor(() => named(events, 'stale').length === 1, 'the stale event');
	assert.deepStrictEqual(named(events, 'stale'), [{ seedName: 'Seed_NEW', expected: 'Seed_PLEX' }]);
	assert.deepStrictEqual(events.map(event => event.name), ['stale']);
	assert.strictEqual(client.stopped, true);
	assert.strictEqual(client.socket, null);
	assert.strictEqual(client.reconnectTimer, null, 'and no retry is scheduled');
	assert.deepStrictEqual(server.received, [], 'not even a Connect');
});

test('the slot\'s own seed, or none yet, connects as before, and the seed is read again for every room', async () => {
	let expected = null;
	const { client, sent, events } = offline({ expectedSeed: () => expected });
	await feed(client, [roomInfo('Seed_PLEX')]);
	assert.deepStrictEqual(sent.map(packet => packet.cmd), ['Connect'], 'a slot with no seed yet');

	expected = 'Seed_PLEX';
	await feed(client, [roomInfo('Seed_PLEX')]);
	assert.deepStrictEqual(sent.map(packet => packet.cmd), ['Connect', 'Connect'], 'its own seed');

	await feed(client, [roomInfo('Seed_NEW')]);
	assert.strictEqual(sent.length, 2, 'another seed');
	assert.deepStrictEqual(named(events, 'stale'), [{ seedName: 'Seed_NEW', expected: 'Seed_PLEX' }]);
	assert.strictEqual(client.stopped, true);
});

// A room that names no seed is refused after Connected for that ('seed'), as before; calling it a new
// seed would post a notice about a seed nobody named.
test('a room that names no seed gets its Connect as before', async () => {
	const { client, sent, events } = offline({ expectedSeed: () => 'Seed_PLEX' });
	await feed(client, [roomInfo(undefined)]);
	assert.deepStrictEqual(sent.map(packet => packet.cmd), ['Connect']);
	assert.deepStrictEqual(named(events, 'stale'), []);
	assert.strictEqual(client.stopped, false);
});

// A room URL's client whose room page names, in turn, the servers listed, the last one from then on.
// With no resolveWatch it keeps its target, so only this read of the page moves.
function roomClient(t, servers, options = {}) {
	const client = new ApMediaClient({ target: { kind: 'room', roomUrl: 'https://archipelago.gg/room/WrongPortRoom1' }, slot: SLOT, label: 'test', ...options });
	const queue = [...servers];
	client._resolveAddress = async () => {
		const server = queue.length > 1 ? queue.shift() : queue[0];
		return { host: '127.0.0.1', port: server.port };
	};
	t.after(() => client.stop());
	return { client, events: record(client) };
}

// The backoff timer's own callback, run now; the timer is forgotten, so the next one can be waited for.
function nextTry(client) {
	clearTimeout(client.reconnectTimer);
	client.reconnectTimer = null;
	return client._open();
}

// The bug the deploy of 2026-11-17 showed: the bot started after the PC had been off, archipelago.gg
// had moved the sleeping room to a new port, and the first read of its page gave the old port, which
// another room held. The slot's own room is still on its seed, so that answer is not a new seed.
test('a room URL answered by another seed reads its page again, and connects once its own room answers', async (t) => {
	const warnings = [];
	t.mock.method(logger, 'warn', (...args) => { warnings.push(args.join(' ')); });
	const wrong = await serve(t, { seedName: 'Seed_NEW', slots: [{ name: 'OtherPlex', game: contracts.GAME }] });
	const right = await serve(t, { slotData: { [PLEX]: { schema: 1 } } });
	const { client, events } = roomClient(t, [wrong, right], { expectedSeed: () => 'Seed_PLEX' });
	client.start();
	await waitFor(() => client.reconnectTimer !== null, 'the reconnect after the other room');
	assert.deepStrictEqual(named(events, 'stale'), []);
	assert.strictEqual(client.stopped, false);
	assert.strictEqual(client.seedName, null, 'nothing of the other room is taken in, its seed name included');
	assert.deepStrictEqual(wrong.received, [], 'no Connect to the other room');
	assert.ok(warnings.some((line) => line.includes('answered as seed Seed_NEW, not Seed_PLEX')), warnings.join('\n'));

	await nextTry(client);
	await waitFor(() => named(events, 'connected').length === 1, 'its own room');
	assert.strictEqual(named(events, 'connected')[0].seedName, 'Seed_PLEX');
	assert.strictEqual(right.received.filter((packet) => packet.cmd === 'Connect').length, 1);
	assert.deepStrictEqual(named(events, 'stale'), []);
});

test('a room URL that answers with another seed five times running is the slot\'s room on another seed', async (t) => {
	t.mock.method(logger, 'warn', () => {});
	const wrong = await serve(t, { seedName: 'Seed_NEW', slots: [{ name: 'OtherPlex', game: contracts.GAME }] });
	const { client, events } = roomClient(t, [wrong], { expectedSeed: () => 'Seed_PLEX' });
	client.start();
	for (let n = 1; n <= 4; n++) {
		await waitFor(() => client.reconnectTimer !== null, `the reconnect after answer ${n}`);
		assert.deepStrictEqual(named(events, 'stale'), [], `still reading the page after answer ${n}`);
		await nextTry(client);
	}
	await waitFor(() => named(events, 'stale').length === 1, 'the stale event');
	assert.deepStrictEqual(named(events, 'stale'), [{ seedName: 'Seed_NEW', expected: 'Seed_PLEX' }]);
	assert.strictEqual(client.stopped, true);
	assert.strictEqual(client.reconnectTimer, null);
	assert.strictEqual(wrong.connectionsOpened, 5);
	assert.deepStrictEqual(wrong.received, [], 'not one Connect');
});

test('a seed reader that throws is logged, and the client connects as it did before', async (t) => {
	const warnings = [];
	t.mock.method(logger, 'warn', (...args) => { warnings.push(args.join(' ')); });
	const { client, sent, events } = offline({ expectedSeed: () => { throw new Error('store unreadable'); } });
	await feed(client, [roomInfo('Seed_NEW')]);
	assert.deepStrictEqual(sent.map(packet => packet.cmd), ['Connect']);
	assert.deepStrictEqual(named(events, 'stale'), []);
	assert.ok(warnings.some(line => line.includes('store unreadable')), warnings.join('\n'));
});

// --- DeathLink and TrapLink (wave 4) -------------------------------------------------------

const BOT_TAGS = ['AP', 'PlexMediaBot', 'NoText'];
const NOW = Date.UTC(2026, 11, 8, 20, 0, 0) + 123;

// A socket that is open and records what goes out, on a client that has connected.
function live(client) {
	const frames = [];
	client.connected = true;
	client.socket = { readyState: WebSocket.OPEN, send: (data) => frames.push(JSON.parse(data)) };
	return frames;
}

const bounced = (tags, data) => (data === undefined ? { cmd: 'Bounced', tags } : { cmd: 'Bounced', tags, data });

const WHOLE = {
	DeathLink: { time: 1765224000.5, source: 'Alice', cause: 'Alice fell in a pit' },
	TrapLink: { time: 1765224000.5, source: 'Alice', trap_name: 'Stun Trap' },
};
const without = (data, key) => Object.fromEntries(Object.entries(data).filter(([name]) => name !== key));
// Each breaks a whole link packet in one way. A null and a numeric string get past a check that
// converts with Number(), which reads null as the time 0. The white space outside ASCII gets past
// one that strips less than trim(): ASCII alone, or \p{White_Space}, which keeps U+FEFF. Control
// characters alone, which the game shows as nothing, get past trim(), and the mix of C0, DEL and
// C1 gets past a fold that misses any one of the three. Controls with white space between them get
// past a guard that trims first and then checks the rest for controls, or for controls and a
// narrower white space than trim() strips: Unicode separators (\p{Z}) leave out U+FEFF, and space
// separators (\p{Zs}) leave out U+2028 and U+2029 as well.
const BROKEN = [
	['no time', (data) => without(data, 'time')],
	['a time in words', (data) => ({ ...data, time: 'soon' })],
	['a time of null', (data) => ({ ...data, time: null })],
	['a time as a numeric string', (data) => ({ ...data, time: String(data.time) })],
	['an infinite time', (data) => ({ ...data, time: Infinity })],
	['no source', (data) => without(data, 'source')],
	['a source that is a number', (data) => ({ ...data, source: 7 })],
	['an empty source', (data) => ({ ...data, source: '' })],
	['a source of only whitespace', (data) => ({ ...data, source: ' \t\n ' })],
	['a source of white space outside ASCII', (data) => ({ ...data, source: String.fromCodePoint(0xa0, 0x3000, 0x2028, 0xfeff) })],
	['a source of control characters padded with spaces', (data) => ({ ...data, source: ' \x00\x01 ' })],
	['a source of a lone C1 control', (data) => ({ ...data, source: '\u0085' })],
	['a source of C0, DEL and C1 controls', (data) => ({ ...data, source: '\x1b\x7f\x9f' })],
	['a source of controls with white space between them', (data) => ({ ...data, source: String.fromCharCode(0x01, 0x20, 0x85, 0x3000, 0xfeff, 0x2028, 0x2029, 0x02) })],
];

test('the Connect carries the client\'s own tags and each link tag asked for once, and no other tag', async (t) => {
	const server = await serve(t);
	const { client } = connect(t, server, { linkTags: () => ['TrapLink', 'Tracker', 'DeathLink', 'TrapLink', 'NoText', 'deathlink', 7, null] });
	await waitFor(() => client.isReady, 'the connection');
	const both = [...BOT_TAGS, 'DeathLink', 'TrapLink'];
	assert.deepStrictEqual(server.received.find((packet) => packet.cmd === 'Connect').tags, both);
	assert.deepStrictEqual(client.tags, both);
	assert.deepStrictEqual(server.tagsOf(PLEX), [both], 'what the room holds for the slot\'s one client');

	const plain = offline();
	await feed(plain.client, [roomInfo('Seed_PLEX')]);
	assert.deepStrictEqual(plain.sent[0].tags, BOT_TAGS, 'no linkTags: the client\'s own tags');
	const odd = offline({ linkTags: () => 'DeathLink' });
	assert.deepStrictEqual(odd.client.tags, BOT_TAGS, 'only a list counts');
});

test('a link-tag reader that throws is logged once and reads as no link tags', async (t) => {
	const warnings = [];
	t.mock.method(logger, 'warn', (...args) => { warnings.push(args.join(' ')); });
	const { client, sent } = offline({ linkTags: () => { throw new Error('binding unreadable'); } });
	await feed(client, [roomInfo('Seed_PLEX'), roomInfo('Seed_PLEX')]);
	assert.deepStrictEqual(sent.map((packet) => packet.tags), [BOT_TAGS, BOT_TAGS]);
	assert.deepStrictEqual(client.tags, BOT_TAGS);
	assert.strictEqual(warnings.filter((line) => line.includes('binding unreadable')).length, 1, warnings.join('\n'));
});

test('updateTags sends one ConnectUpdate when the tags changed on a live connection, none otherwise, and the next Connect carries them', async (t) => {
	const server = await serve(t, { slots: [{ name: SLOT, game: contracts.GAME, alias: 'Zack' }, { name: 'Watcher', game: 'ChecksFinder' }] });
	let wanted = [];
	const { client } = connect(t, server, { linkTags: () => wanted });
	assert.strictEqual(client.updateTags(), false, 'not connected yet');
	await waitFor(() => client.isReady, 'the connection');
	const watcher = await connectRaw(server.port, { name: 'Watcher', game: 'ChecksFinder' });
	t.after(() => watcher.close());

	assert.strictEqual(client.updateTags(), false, 'nothing changed');
	wanted = ['DeathLink'];
	assert.strictEqual(client.updateTags(), true);
	assert.strictEqual(client.updateTags(), false, 'the room has them already');
	await waitFor(() => watcher.packets.some((packet) => packet.type === 'TagsChanged'), 'the TagsChanged print');
	const withDeath = [...BOT_TAGS, 'DeathLink'];
	assert.deepStrictEqual(server.received.filter((packet) => packet.cmd === 'ConnectUpdate'), [{ cmd: 'ConnectUpdate', tags: withDeath }]);
	assert.deepStrictEqual(server.tagsOf(PLEX), [withDeath]);
	const print = watcher.packets.find((packet) => packet.type === 'TagsChanged');
	assert.deepStrictEqual(print, {
		cmd: 'PrintJSON',
		data: [{ text: "Zack (ZackPlex) (Team #1) has changed tags from ['AP', 'PlexMediaBot', 'NoText'] to ['AP', 'PlexMediaBot', 'NoText', 'DeathLink']." }],
		type: 'TagsChanged', team: 0, slot: PLEX, tags: withDeath,
	});
	const own = server.clientsOn(PLEX)[0].id;
	assert.ok(!server.frames.some((frame) => frame.to === own && frame.packets.some((packet) => packet.cmd === 'PrintJSON')), 'nothing back to the NoText client');
	assert.strictEqual(new ArchipelagoClient({ target: server.target, slot: 'Watcher' }).isSelfDirected(print), true, 'a watch on the room takes it for the bot\'s own line');

	client.stop();
	wanted = ['TrapLink', 'DeathLink'];
	assert.strictEqual(client.updateTags(), false, 'not connected');
	await waitFor(() => watcher.packets.some((packet) => packet.type === 'Part'), 'the Part line');
	assert.match(watcher.packets.find((packet) => packet.type === 'Part').data[0].text, / \['AP', 'PlexMediaBot', 'NoText', 'DeathLink'\]\.$/, 'the room held the updated set at leave time');

	client.start();
	const connects = () => server.received.filter((packet) => packet.cmd === 'Connect' && packet.name === SLOT);
	await waitFor(() => client.isReady && connects().length === 2, 'the next connection');
	assert.deepStrictEqual(connects()[1].tags, [...BOT_TAGS, 'DeathLink', 'TrapLink']);
	assert.strictEqual(client.updateTags(), false, 'the Connect carried them');
	assert.strictEqual(server.received.filter((packet) => packet.cmd === 'ConnectUpdate').length, 1);
});

test('a DeathLink from another slot comes out as a death; the room\'s echo of the client\'s own, its slot\'s own and one without data do not, and none is a line', async (t) => {
	const server = await serve(t);
	const { client } = connect(t, server, { linkTags: () => ['DeathLink'], now: () => NOW });
	const deaths = [];
	const lines = [];
	client.on('death', (death) => deaths.push(death));
	client.on('line', (line) => lines.push(line));
	await waitFor(() => client.isReady, 'the connection');

	assert.strictEqual(server.bounce({ tags: ['DeathLink'], data: { time: 1765224000.25, source: 'Alice', cause: 'Alice fell in a pit' } }), 1);
	await waitFor(() => deaths.length === 1, 'the death');
	assert.deepStrictEqual(deaths, [{ time: 1765224000.25, source: 'Alice', cause: 'Alice fell in a pit' }]);

	const time = client.sendDeath('ZackPlex lost Hey Jude to a skip at 1:12.');
	assert.strictEqual(time, NOW / 1000);
	const own = server.clientsOn(PLEX)[0].id;
	await waitFor(() => server.frames.some((frame) => frame.to === own && frame.packets.some((packet) => packet.cmd === 'Bounced' && packet.data && packet.data.time === time && packet.data.source === SLOT)),
		'the room sending the client its own death back');
	server.bounce({ tags: ['DeathLink'], data: { time: 1765224100, source: SLOT, cause: 'the slot\'s other client' } });
	server.bounce({ tags: ['DeathLink'], data: { time, source: 'Mallory', cause: 'a time this client sent' } });
	server.bounce({ tags: ['DeathLink'] });
	server.bounce({ tags: ['DeathLink'], data: null });
	server.bounce({ slots: [PLEX] });
	server.bounce({ tags: ['DeathLink'], data: { time: 1765224200, source: 'Bob' } });
	await waitFor(() => deaths.some((death) => death.source === 'Bob'), 'the next death');
	assert.deepStrictEqual(deaths, [
		{ time: 1765224000.25, source: 'Alice', cause: 'Alice fell in a pit' },
		{ time: 1765224200, source: 'Bob', cause: '' },
	]);
	assert.deepStrictEqual(lines, [], 'a Bounced is never a relay line');
});

test('sendDeath sends DeathLink\'s Bounce as the slot and returns the time it sent; without the tag or a connection it sends nothing', async () => {
	let wanted = ['DeathLink'];
	const { client } = offline({ linkTags: () => wanted, now: () => NOW });
	assert.strictEqual(client.sendDeath('too early'), false, 'not connected');
	const frames = live(client);
	assert.strictEqual(client.sendDeath('ZackPlex walked out of The Matrix at 48:10.'), NOW / 1000);
	assert.deepStrictEqual(frames, [[{ cmd: 'Bounce', tags: ['DeathLink'], data: { time: NOW / 1000, source: SLOT, cause: 'ZackPlex walked out of The Matrix at 48:10.' } }]]);
	wanted = ['TrapLink'];
	assert.strictEqual(client.sendDeath('DeathLink off'), false);
	assert.strictEqual(frames.length, 1);
	client.socket = null;
});

test('the times of the last 20 deaths sent are known as the client\'s own, and no older one', async () => {
	let clock = NOW;
	const { client } = offline({ linkTags: () => ['DeathLink'], now: () => clock });
	live(client);
	const deaths = [];
	client.on('death', (death) => deaths.push(death));
	const times = [];
	for (let i = 0; i < 21; i++) {
		times.push(client.sendDeath(`death ${i}`));
		clock += 1000;
	}
	await feed(client, times.map((time) => bounced(['DeathLink'], { time, source: 'Mallory', cause: 'replayed' })));
	assert.deepStrictEqual(deaths.map((death) => death.time), [times[0]], 'only the first fell out of the 20');
	client.socket = null;
});

test('a TrapLink from another slot comes out as traplink while the client carries the tag; its own, one without a name, or either side without the tag does not', async () => {
	let wanted = ['TrapLink'];
	const { client } = offline({ linkTags: () => wanted });
	const traps = [];
	client.on('traplink', (trap) => traps.push(trap));
	await feed(client, [
		bounced(['TrapLink'], { time: 1765224000.5, source: 'Alice', trap_name: 'Stun Trap' }),
		bounced(['TrapLink'], { time: 1765224001, source: SLOT, trap_name: 'Freeze Trap' }),
		bounced(['TrapLink'], { time: 1765224002, source: 'Alice', trap_name: '' }),
		bounced(['TrapLink'], { time: 1765224003, source: 'Alice' }),
		bounced(['TrapLink']),
		bounced(['DeathLink'], { time: 1765224004, source: 'Alice', trap_name: 'Stun Trap' }),
		bounced(['TrapLink'], { time: 1765224005, source: 'Bob', trap_name: 'x'.repeat(80) }),
	]);
	assert.deepStrictEqual(traps, [
		{ time: 1765224000.5, source: 'Alice', trapName: 'Stun Trap' },
		{ time: 1765224005, source: 'Bob', trapName: 'x'.repeat(60) },
	]);
	wanted = ['DeathLink'];
	await feed(client, [bounced(['TrapLink'], { time: 1765224006, source: 'Alice', trap_name: 'Stun Trap' })]);
	assert.strictEqual(traps.length, 2, 'TrapLink is off for the slot');
});

test('a DeathLink or TrapLink whose time is not a finite number, or whose source is missing, not a string, empty, or only white space and control characters, comes out as nothing; the same packet whole comes out', async () => {
	const { client } = offline({ linkTags: () => ['DeathLink', 'TrapLink'] });
	const out = [];
	client.on('death', (death) => out.push(['death', death]));
	client.on('traplink', (trap) => out.push(['traplink', trap]));
	for (const [tag, data] of Object.entries(WHOLE)) {
		for (const [form, broken] of BROKEN) {
			await feed(client, [bounced([tag], broken(data))]);
			assert.deepStrictEqual(out, [], `a ${tag} with ${form}`);
		}
	}
	await feed(client, [bounced(['DeathLink'], WHOLE.DeathLink), bounced(['TrapLink'], WHOLE.TrapLink)]);
	assert.deepStrictEqual(out, [
		['death', { time: 1765224000.5, source: 'Alice', cause: 'Alice fell in a pit' }],
		['traplink', { time: 1765224000.5, source: 'Alice', trapName: 'Stun Trap' }],
	]);
});

test('a DeathLink or TrapLink whose source has spaces or control characters around its words comes out with the source as sent', async () => {
	const { client } = offline({ linkTags: () => ['DeathLink', 'TrapLink'] });
	const out = [];
	client.on('death', (death) => out.push(['death', death]));
	client.on('traplink', (trap) => out.push(['traplink', trap]));
	// The third's blank run is longer than the game's cut to 100 characters, which a guard that cuts
	// before it folds would read as nothing.
	const sources = ['  Alice \t B ', '\x07Alice\x00 B\u0085 ', `${' '.repeat(60)}${String.fromCharCode(0x00, 0x85).repeat(30)}Alice`];
	for (const source of sources) {
		await feed(client, [bounced(['DeathLink'], { ...WHOLE.DeathLink, source }), bounced(['TrapLink'], { ...WHOLE.TrapLink, source })]);
	}
	assert.deepStrictEqual(out, sources.flatMap((source) => [
		['death', { time: 1765224000.5, source, cause: 'Alice fell in a pit' }],
		['traplink', { time: 1765224000.5, source, trapName: 'Stun Trap' }],
	]));
});

// links.plainText(source, 100) is how the game shows a sender. A zero width space shows as itself,
// so a sender of only those acts (owner, 2026-12-09). Each white space character trim() strips
// goes between two controls, which catches the trim-first guards named above BROKEN.
test('a DeathLink or TrapLink comes out as nothing exactly when the game would show its source as nothing: every C0 and C1 control alone, doubled with or without white space between, or padded with white space, and no zero width space', async () => {
	const { client } = offline({ linkTags: () => ['DeathLink', 'TrapLink'] });
	const out = [];
	client.on('death', (death) => out.push(['death', death.source]));
	client.on('traplink', (trap) => out.push(['traplink', trap.source]));
	const controls = [];
	for (let n = 0; n <= 0x9f; n++) if (n <= 0x1f || n >= 0x7f) controls.push(String.fromCharCode(n));
	const zeroWidth = [String.fromCharCode(0x200b), String.fromCharCode(0x2060)];
	const spaces = [];
	for (let n = 0; n <= 0xffff; n++) if (/\s/.test(String.fromCharCode(n))) spaces.push(String.fromCharCode(n));
	const forms = (c) => [
		c, c + c, ` ${c} `, `\t${c}${String.fromCharCode(0x3000)}`,
		...spaces.map((w) => `${c}${w}${c}`),
	];
	const sources = [...controls, ...zeroWidth].flatMap(forms);
	const shownEmpty = (source) => links.plainText(source, 100) === '';
	const codes = (source) => [...source].map((c) => c.codePointAt(0).toString(16).padStart(4, '0')).join(' ');
	assert.deepStrictEqual(sources.filter(shownEmpty), controls.flatMap(forms), 'the game shows every control form as nothing, and no zero width one');
	const wrong = [];
	for (const source of sources) {
		out.length = 0;
		await feed(client, [bounced(['DeathLink'], { ...WHOLE.DeathLink, source }), bounced(['TrapLink'], { ...WHOLE.TrapLink, source })]);
		const expected = shownEmpty(source) ? [] : [['death', source], ['traplink', source]];
		if (JSON.stringify(out) !== JSON.stringify(expected)) wrong.push(codes(source));
	}
	assert.deepStrictEqual(wrong, [], 'the code points of each source the client and the game read differently');
});

test('a broken link packet the room routes to two of a person\'s slots comes out of neither, and a whole one after it comes out of both', async (t) => {
	const server = await serve(t, { slots: [{ name: SLOT, game: contracts.GAME }, { name: 'Watcher', game: 'ChecksFinder' }, { name: 'ZackTwo', game: contracts.GAME }] });
	const out = { [SLOT]: [], ZackTwo: [] };
	const clients = Object.keys(out).map((slot) => {
		const client = new ApMediaClient({ target: server.target, slot, label: slot, linkTags: () => ['DeathLink', 'TrapLink'] });
		t.after(() => client.stop());
		client.on('death', (death) => out[slot].push(['death', death]));
		client.on('traplink', (trap) => out[slot].push(['traplink', trap]));
		client.start();
		return client;
	});
	await waitFor(() => clients.every((client) => client.isReady), 'both connections');
	for (const [tag, data] of Object.entries(WHOLE)) {
		for (const [form, broken] of BROKEN) assert.strictEqual(server.bounce({ tags: [tag], data: broken(data) }), 2, `a ${tag} with ${form}`);
	}
	server.bounce({ tags: ['DeathLink'], data: { ...WHOLE.DeathLink, source: 'Bob', cause: 'Bob fell in a pit' } });
	server.bounce({ tags: ['TrapLink'], data: { ...WHOLE.TrapLink, source: 'Bob' } });
	const fromBob = (slot) => out[slot].filter(([, event]) => event.source === 'Bob').length;
	await waitFor(() => fromBob(SLOT) === 2 && fromBob('ZackTwo') === 2, 'the whole ones at both slots');
	for (const slot of Object.keys(out)) {
		assert.deepStrictEqual(out[slot], [
			['death', { time: 1765224000.5, source: 'Bob', cause: 'Bob fell in a pit' }],
			['traplink', { time: 1765224000.5, source: 'Bob', trapName: 'Stun Trap' }],
		], slot);
	}
});

test('sendTrapLink sends TrapLink\'s Bounce as the slot; without the tag or a connection it sends nothing', async () => {
	let wanted = ['TrapLink'];
	const { client } = offline({ linkTags: () => wanted, now: () => NOW });
	assert.strictEqual(client.sendTrapLink('Freeze Trap'), false, 'not connected');
	const frames = live(client);
	assert.strictEqual(client.sendTrapLink('Freeze Trap'), true);
	assert.deepStrictEqual(frames, [[{ cmd: 'Bounce', tags: ['TrapLink'], data: { time: NOW / 1000, source: SLOT, trap_name: 'Freeze Trap' } }]]);
	wanted = ['DeathLink'];
	assert.strictEqual(client.sendTrapLink('Paralyze Trap'), false);
	assert.strictEqual(frames.length, 1);
	client.socket = null;
});

test('the stand-in room routes a Bounce as MultiServer does: by team, then any of games, tags and slots, the sender and NoText clients included', async (t) => {
	const server = await serve(t, { slots: [{ name: SLOT, game: contracts.GAME }, { name: 'Watcher', game: 'ChecksFinder' }, { name: 'Linker', game: 'Super Mario World' }] });
	const { client } = connect(t, server, { linkTags: () => ['DeathLink'] });
	const deaths = [];
	client.on('death', (death) => deaths.push(death));
	await waitFor(() => client.isReady, 'the connection');
	const watcher = await connectRaw(server.port, { name: 'Watcher', game: 'ChecksFinder' });
	t.after(() => watcher.close());
	const linker = await connectRaw(server.port, { name: 'Linker', game: 'Super Mario World', tags: ['AP', 'DeathLink', 'TrapLink'] });
	t.after(() => linker.close());
	const got = (raw) => raw.packets.filter((packet) => packet.cmd === 'Bounced');

	const death = { time: 1765224000.75, source: 'Linker', cause: 'Linker fell in a pit', extra: { kept: [1, 'two'] } };
	linker.socket.send(JSON.stringify([{ cmd: 'Bounce', tags: ['DeathLink'], data: death }]));
	await waitFor(() => deaths.length === 1 && got(linker).length === 1, 'the bounce at both DeathLink clients');
	assert.deepStrictEqual(got(linker), [{ cmd: 'Bounced', tags: ['DeathLink'], data: death }], 'the sender too, its data as it came');
	assert.deepStrictEqual(deaths, [{ time: death.time, source: 'Linker', cause: 'Linker fell in a pit' }], 'the NoText game client too');

	assert.strictEqual(server.bounce({ tags: ['TrapLink'], data: { trap_name: 'Stun Trap' } }), 1, 'the one client carrying TrapLink');
	assert.strictEqual(server.bounce({ games: ['ChecksFinder'], data: { n: 2 } }), 1, 'the one client of that game');
	assert.strictEqual(server.bounce({ slots: [PLEX] }), 1, 'the one client of that slot, as a stock client\'s keep-alive');
	assert.strictEqual(server.bounce({ games: ['Nothing'], tags: ['DeathLink'], data: { n: 4 } }), 2, 'any condition met is enough');
	assert.strictEqual(server.bounce({ data: { n: 5 } }), 0, 'no condition: nobody');
	await waitFor(() => got(watcher).length === 1 && got(linker).length === 3, 'the bounces');
	assert.deepStrictEqual(got(watcher), [{ cmd: 'Bounced', games: ['ChecksFinder'], data: { n: 2 } }]);
	assert.deepStrictEqual(got(linker).slice(1).map((packet) => packet.data), [{ trap_name: 'Stun Trap' }, { n: 4 }]);
	const own = server.clientsOn(PLEX)[0].id;
	assert.deepStrictEqual(server.frames.filter((frame) => frame.to === own).flatMap((frame) => frame.packets).filter((packet) => packet.cmd === 'Bounced').map((packet) => packet.data || packet.slots),
		[death, [PLEX], { n: 4 }]);
});

test('the stand-in room\'s ConnectUpdate recomputes NoText and the tracker rule, and prints nothing for the same set', async (t) => {
	const server = await serve(t, { locations: { 2: [loc(7)] } });
	const raw = await connectRaw(server.port, { name: 'Watcher', game: 'ChecksFinder', tags: ['AP', 'NoText'] });
	t.after(() => raw.close());
	raw.socket.send(JSON.stringify([{ cmd: 'ConnectUpdate', tags: ['NoText', 'AP'] }]));
	raw.socket.send(JSON.stringify([{ cmd: 'ConnectUpdate', tags: ['AP', 'Tracker'] }]));
	raw.socket.send(JSON.stringify([{ cmd: 'ConnectUpdate', tags: ['Tracker', 'AP'] }]));
	raw.socket.send(JSON.stringify([{ cmd: 'LocationChecks', locations: [loc(7)] }]));
	await waitFor(() => raw.packets.some((packet) => packet.cmd === 'InvalidPacket'), 'the refusal');
	assert.deepStrictEqual(raw.packets.filter((packet) => packet.type === 'TagsChanged').map((packet) => packet.data[0].text),
		["Watcher (Team #1) has changed tags from ['NoText', 'AP'] to ['AP', 'Tracker']."], 'one print, for the change of set, which its NoText no longer kept from it');
	assert.strictEqual(raw.packets.find((packet) => packet.cmd === 'InvalidPacket').text, "Trackers can't register new Location Checks");
	assert.strictEqual(server.checkedOf(2).size, 0);
});
