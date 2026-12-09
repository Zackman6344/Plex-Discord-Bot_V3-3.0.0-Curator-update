// DeathLink and TrapLink end to end (spec 07-wave4.md 7.1, 7.2; the merge gate of 09-waves.md 9.4):
// the game with the real game client against the fake server's routing of Bounce packets. A death or
// a trap goes out as the stock clients send one, comes back to every client of the room carrying its
// tag, the sender's own included, and the room learns a slot's tags at its Connect and from each
// ConnectUpdate.
//
// Skipped while test/helpers/apMediaServer.js has no bounce() (W4-B), so it runs once the lanes are
// merged. Harness: test/helpers/apMediaHarness.js with the recording fakeRunner, hand trap timers and
// plexConfig {}, so no config/plex.js is read.
// Emoji are built from code points, so the file stays ASCII.

const test = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/apMediaHarness.js');

const { contracts, setup, linkSlot, settledPosts, slotData, runtime, handTimers, waitFor, fakeRunner, SLOT, OWNER, ALL_LOCATIONS, START, MATRIX, MIN_MS } = H;

const DEATH = String.fromCodePoint(0x1f480);
const LINKED = { death_link: true, trap_link: true };
const bounces = (h, tag) => h.server.received.filter((p) => p.cmd === 'Bounce' && Array.isArray(p.tags) && p.tags.includes(tag));

async function e2eSetup(t, { sd = slotData(LINKED), server = {}, room } = {}) {
	const runner = fakeRunner();
	const trapTimers = handTimers();
	const h = await setup(t, { sd, server, ...(room ? { room } : {}), game: { trapRunner: runner, trapTimers, plexConfig: {} } });
	if (typeof h.server.bounce !== 'function') {
		t.skip('the fake server has no bounce() yet (W4-B): this runs once the lanes are merged');
		return null;
	}
	h.runner = runner;
	h.trapTimers = trapTimers;
	return h;
}

async function linked(h, slot = SLOT, watchId = 0) {
	const res = await h.game.link({ watchId, slot, userId: OWNER, by: OWNER });
	assert.ok(res.ok, res.message);
	await waitFor(() => h.game.status(res.binding.key).bindings[0].inventoryKnown, `${slot}'s inventory`);
	await h.game._internal.idle();
	return res.binding.key;
}

/** A walk-out of the Matrix at 40% after 10 minutes of play, sent at the grace's end. */
async function walkOut(h) {
	const t = h.clock;
	await h.game._internal.sessionEnded({
		accountId: 1, ratingKey: MATRIX.rk, type: 'movie', durationMs: 8160000, clientId: 'htpc-1', showKey: null, sessionId: 's1',
		firstAt: t - 10 * MIN_MS, seen: t - 15000, offsetMs: 3264000, reachMs: 3264000, playedMs: 10 * MIN_MS, state: 'playing', stillSince: null,
		endedAt: t, stillMs: 0, stillLive: false,
	});
	await h.game._internal.idle();
	h.clock += 10 * MIN_MS;
	h.trapTimers.fire(10 * MIN_MS);
	await h.game._internal.idle();
}

test('the room learns DeathLink from the first Connected\'s slot_data; a death from Alice makes the bot leave voice', async (t) => {
	const h = await e2eSetup(t);
	if (!h) return;
	await linkSlot(h);
	await waitFor(() => (h.server.tagsOf(1)[0] || []).includes('DeathLink'), 'the ConnectUpdate with DeathLink');
	assert.ok(h.server.tagsOf(1)[0].includes('TrapLink'));
	assert.ok(h.server.tagsOf(1)[0].includes('PlexMediaBot'), 'the game client\'s own tags stay');
	await settledPosts(h);
	assert.strictEqual(h.server.bounce({ tags: ['DeathLink'], data: { time: Date.now() / 1000, source: 'Alice', cause: 'Alice fell in a pit' } }), 1);
	await waitFor(() => h.runner.deaths.length === 1, 'the death');
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(h.runner.deaths, [OWNER]);
	assert.deepStrictEqual(await settledPosts(h), [`${DEATH} \`${SLOT}\` got a DeathLink from \`Alice\` (Alice fell in a pit): the bot left voice, its queue cleared.`]);
});

test('a walk-out\'s death goes out with the slot as its source, and the room\'s echo of it acts on nothing', async (t) => {
	const h = await e2eSetup(t);
	if (!h) return;
	const key = await linkSlot(h);
	await waitFor(() => (h.server.tagsOf(1)[0] || []).includes('DeathLink'), 'the ConnectUpdate');
	await walkOut(h);
	await waitFor(() => bounces(h, 'DeathLink').length === 1, 'the Bounce');
	const [sent] = bounces(h, 'DeathLink');
	assert.deepStrictEqual({ ...sent.data, time: typeof sent.data.time }, { time: 'number', source: SLOT, cause: 'ZackPlex walked out of The Matrix (1999) at 54:24.' });
	h.server.bounce({ tags: ['DeathLink'], data: { time: Date.now() / 1000, source: 'Alice', cause: 'after the echo' } });
	await waitFor(() => h.runner.deaths.length === 1, 'Alice\'s death, behind the echo');
	assert.deepStrictEqual(h.events.filter((e) => e.kind === 'apmedia-death' && e.direction === 'in').map((e) => e.from), ['Alice'], 'the echo never reached the game');
	assert.ok(runtime(h, key).deathSentAt > 0);
});

test('TrapLink: a Freeze Trap from Alice holds the next credit; an item Rights Expired goes out as a Paralyze Trap', async (t) => {
	const h = await e2eSetup(t);
	if (!h) return;
	const key = await linkSlot(h);
	await waitFor(() => (h.server.tagsOf(1)[0] || []).includes('TrapLink'), 'the ConnectUpdate');
	assert.strictEqual(h.server.bounce({ tags: ['TrapLink'], data: { time: Date.now() / 1000, source: 'Alice', trap_name: 'Freeze Trap' } }), 1);
	await waitFor(() => h.store.bindings.get(key).holdMs === 15 * MIN_MS, 'the hold');
	const before = h.store.bindings.get(key).itemsSeen;
	h.server.pushItems(1, [{ item: contracts.TRAPS.rights_expired.id, location: 999, player: 2, flags: 0 }]);
	await waitFor(() => h.store.bindings.get(key).itemsSeen === before + 1, 'the item');
	await waitFor(() => bounces(h, 'TrapLink').length === 1, 'the TrapLink out');
	assert.strictEqual(bounces(h, 'TrapLink')[0].data.trap_name, 'Paralyze Trap');
	assert.strictEqual(bounces(h, 'TrapLink')[0].data.source, SLOT);
});

test('DeathLink switched off tells the room, and a death routed after it reaches no client of the slot', async (t) => {
	const h = await e2eSetup(t);
	if (!h) return;
	const key = await linkSlot(h);
	await waitFor(() => (h.server.tagsOf(1)[0] || []).includes('DeathLink'), 'the ConnectUpdate');
	await h.game.setSwitch(key, 'deathlink', 'off');
	await waitFor(() => !(h.server.tagsOf(1)[0] || []).includes('DeathLink'), 'the ConnectUpdate without DeathLink');
	assert.strictEqual(h.server.bounce({ tags: ['DeathLink'], data: { time: Date.now() / 1000, source: 'Alice', cause: '' } }), 0);
});

test('two of the owner\'s slots in one room: a walk-out\'s death acts on the other slot, a voice cut\'s does not', async (t) => {
	const start = [...START, { item: contracts.unlockId(5), flags: 1 }];
	const h = await e2eSetup(t, {
		room: { known: true, slots: { [SLOT]: 'Plex Media', ZackTwo: 'Plex Media', Watcher: 'ChecksFinder' } },
		server: {
			slots: [{ name: SLOT, game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }, { name: 'ZackTwo', game: 'Plex Media' }],
			slotData: { 1: slotData({ death_link: true }), 3: slotData({ death_link: true }) },
			locations: { 1: ALL_LOCATIONS, 3: ALL_LOCATIONS },
			startInventory: { 1: start, 3: start },
		},
	});
	if (!h) return;
	await linked(h);
	await linked(h, 'ZackTwo');
	await waitFor(() => (h.server.tagsOf(1)[0] || []).includes('DeathLink') && (h.server.tagsOf(3)[0] || []).includes('DeathLink'), 'both tagged');
	h.game._internal.voiceCut({ cut: 'skip', paused: false, whole: false, userIds: [OWNER], ratingKey: 25006, partId: 250011, artist: 'Artist A', title: 'Song A', fromMs: 0, toMs: 30000, heardMs: 30000, guildId: 'g1', channelId: 'c1', at: h.clock });
	await waitFor(() => h.events.some((e) => e.kind === 'apmedia-death' && e.direction === 'in' && e.outcome === 'own'), 'the voice cut\'s death back on ZackTwo');
	assert.deepStrictEqual(h.runner.deaths, [], 'a skip never also disconnects the bot');
	h.clock += 6 * MIN_MS;
	await walkOut(h);
	await waitFor(() => h.runner.deaths.length === 1, 'the walk-out\'s death on ZackTwo');
	assert.deepStrictEqual(h.events.filter((e) => e.kind === 'apmedia-death' && e.direction === 'in').map((e) => [e.slot, e.outcome]), [['ZackTwo', 'own'], ['ZackTwo', 'applied']]);
});
