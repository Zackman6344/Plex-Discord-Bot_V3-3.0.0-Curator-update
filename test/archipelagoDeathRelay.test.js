// The relay's DeathLink lines (spec 07-wave4.md 7.4): a death whose source is a slot bound to a Plex
// Media binding on the watch is skipped while the game posts its own line for it; a death from
// another game, or from a slot whose lines are muted, still relays, so each shows once.
//
// Harness: test/helpers/catchupRelay.js (a real watch against the observer's stand-in server, its
// deaths filter on). The Plex Media game is a describer stand-in that answers `bound`, as
// helpers/apMediaGame.js registers describeBound; the last two cases hand the relay the real game's
// describeBound, from a test/helpers/apMediaHarness.js game whose voice cut sends the death.

const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// The monitor's log lines go through helpers/logSecrets.js, which reads config/keys.js and
// config/plex.js: these stand-ins keep the checkout's tokens out of this process.
const STAND_INS = new Map();
for (const [name, values] of [['keys.js', { botToken: '', geminiApiKey: '' }], ['plex.js', { hostname: 'pms.test', port: 32400, token: '', homeOwnerToken: '' }]]) {
	let file;
	try {
		file = require.resolve(`../config/${name}`);
	} catch (_) {
		continue;
	}
	const stand = new Module(file, module);
	stand.filename = file;
	stand.loaded = true;
	stand.exports = values;
	require.cache[file] = stand;
	STAND_INS.set(file, values);
}

const ap = require('./helpers/apServer.js');
const stores = ap.useTempStores('deathrelay');

const { monitor, waitFor, setup, text, sleep } = require('./helpers/catchupRelay.js');
const H = require('./helpers/apMediaHarness.js');

test.after(() => stores.cleanup());

const SLOT_INFO = {
	1: { name: 'ZackPlex', game: 'Plex Media', type: 1, group_members: [] },
	2: { name: 'Watcher', game: 'Clique', type: 1, group_members: [] },
	3: { name: 'Alice', game: 'Super Mario World', type: 1, group_members: [] },
};

async function deathWatch(t, bound) {
	const ctx = await setup(t, { slots: ['ZackPlex', 'Watcher', 'Alice'], slotInfo: SLOT_INFO });
	const state = monitor.setFilter(ctx.watch.id, 'deaths', true);
	await waitFor(() => ctx.entry().status === 'connected' && state.client.slotGames.size === 3, 'the watch back with its deaths on');
	const asked = [];
	const off = monitor.setGameDescriber('Plex Media', {
		next: () => new Map(),
		bound: (q) => {
			asked.push(q);
			return bound(q, ctx);
		},
	});
	t.after(off);
	return { ...ctx, asked };
}

function death(ctx, source, cause) {
	ctx.server.sendPacket({ cmd: 'Bounced', tags: ['DeathLink'], data: { time: Date.now() / 1000, source, cause } });
}

const relayed = (ctx, cause) => ctx.posted.some((p) => text(p).includes(cause));

test('a death a Plex Media slot bound on this watch sent relays nothing; one from Alice still relays', async (t) => {
	const ctx = await deathWatch(t, (q, c) => q.watchId === c.watch.id && q.slot === 'ZackPlex');
	death(ctx, 'zackplex', 'ZackPlex lost Song A to a skip at 1:12.');
	death(ctx, 'Alice', 'Alice fell in a pit');
	await waitFor(() => relayed(ctx, 'Alice fell in a pit'), 'Alice\'s death');
	await sleep(300);
	assert.strictEqual(relayed(ctx, 'ZackPlex lost Song A'), false);
	assert.deepStrictEqual(ctx.asked, [{ watchId: ctx.watch.id, seedName: ctx.seed, slot: 'ZackPlex', slotId: 1 }], 'asked in the room\'s spelling, and only for the Plex Media slot');
});

test('a death from a Plex Media slot no binding of this watch holds still relays, and so does one whose source names no slot', async (t) => {
	const ctx = await deathWatch(t, () => false);
	death(ctx, 'ZackPlex', 'ZackPlex walked out of The Matrix (1999) at 54:24.');
	death(ctx, 'Alice (Alicia)', 'an aliased source');
	await waitFor(() => relayed(ctx, 'ZackPlex walked out') && relayed(ctx, 'an aliased source'), 'both deaths');
	assert.strictEqual(ctx.asked.length, 1);
});

/** A harness game whose slot has DeathLink on, a skip of its list song in voice, and what it sent and posted. */
async function skipInVoice(t, { mute }) {
	const h = await H.setup(t, {
		sd: H.slotData({ death_link: true }),
		start: [...H.START, { item: H.unit(5), flags: 1 }],
		game: { Client: H.LinkClient, trapRunner: H.fakeRunner(), trapTimers: H.handTimers(), plexConfig: {} },
	});
	const key = await H.linkSlot(h);
	if (mute) assert.strictEqual((await h.game.setAnnounce(key, false)).ok, true);
	await H.settledPosts(h);
	h.game._internal.voiceCut({ cut: 'skip', paused: false, whole: false, userIds: [H.OWNER], ratingKey: 25006, partId: 250011, artist: 'Artist A', title: 'Song A', fromMs: 0, toMs: 72000, heardMs: 72000, guildId: 'g1', channelId: 'c1', at: h.clock });
	await h.game._internal.idle();
	const sent = H.runtime(h, key).client.deathsSent.map((d) => d.cause);
	assert.deepStrictEqual(sent, ['ZackPlex lost Song A to a skip at 1:12.']);
	const { describer } = h.monitor.describers.find((d) => d.game === 'Plex Media');
	return { cause: sent[0], posted: await H.settledPosts(h), describer };
}

for (const mute of [true, false]) {
	test(`a death a${mute ? ' muted' : 'n unmuted'} Plex Media slot sent shows once: ${mute ? 'through the relay' : 'in the game\'s own line'} (the real game's answer)`, async (t) => {
		const g = await skipInVoice(t, { mute });
		// The harness binding sits on watch 0 of seed Seed_PLEX: the real watch is mapped onto it.
		const ctx = await deathWatch(t, (q, c) => g.describer.bound({ ...q, watchId: q.watchId === c.watch.id ? 0 : -1, seedName: H.SEED }));
		death(ctx, 'ZackPlex', g.cause);
		death(ctx, 'Alice', 'Alice fell in a pit');
		await waitFor(() => relayed(ctx, 'Alice fell in a pit'), 'Alice\'s death');
		await sleep(300);
		const relays = ctx.posted.filter((p) => text(p).includes('ZackPlex lost Song A')).length;
		const own = g.posted.filter((p) => p.includes('lost **Song A**')).length;
		assert.deepStrictEqual({ relays, own }, mute ? { relays: 1, own: 0 } : { relays: 0, own: 1 });
	});
}

// Runs last, so it covers every case above.
test('every case read the stand-ins: the checkout\'s config/keys.js and config/plex.js stayed unread', () => {
	for (const [file, values] of STAND_INS) assert.strictEqual(require.cache[file] && require.cache[file].exports, values, file);
});
