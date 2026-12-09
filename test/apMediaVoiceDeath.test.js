// DeathLink out from voice: a list song cut short in the bot's voice channel (spec 07-wave4.md 7.1
// steps 14-16, decision D46).
//
// apMediaVoice hands the game each cut (a person's skip or stop, or the bot disconnected) through
// attach's onCut. Each slot with DeathLink on whose player heard the song start and end there, and
// whose list holds it in an album or playlist part that is open and not finished, may send a death:
// one per room, one per slot every 5 minutes with the walk-out's, no minimum time played.
//
// Harness: test/helpers/apMediaHarness.js with the LinkClient stand-in; deps.voice is the real
// helpers/apMediaVoice.js with attach alone replaced, which keeps the options the game hands it, and
// deps.voiceClaims stands in for Hitster's hold on the voice. Emoji are built from code points.

const test = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/apMediaHarness.js');

const { setup, linkSlot, settledPosts, slotData, runtime, unit, handTimers, waitFor, row, startApMediaServer, LinkClient, SLOT, OWNER, FRIEND, ALL_LOCATIONS, START, FIXTURE, MATRIX } = H;

const MIN = 60000;
const DEATH = String.fromCodePoint(0x1f480);
const PART_1 = unit(5);
const PART_1_IDS = (() => {
	const credit = require('../helpers/apMediaCredit.js');
	const entry = FIXTURE.entries.find((e) => e.id === 'pl:2500:1');
	const at = credit.entryLocations(entry);
	return [...at.main, ...at.checkpoints.map((cp) => cp.id)];
})();
const SONG_A = { ratingKey: 25006, partId: 250011, artist: 'Artist A', title: 'Song A' };
const SONG_D = { ratingKey: 25011, partId: 250021, artist: 'Artist D', title: 'Song D' };
const MATRIX_AS_SONG = { ratingKey: MATRIX.rk, partId: null, artist: '', title: 'The Matrix' };
const LINKED = { death_link: true };
const cuts = (h) => h.events.filter((e) => e.kind === 'apmedia-voicecut');
const outcomes = (h) => cuts(h).map((e) => [e.slot, e.outcome]);
const sent = (h, key) => runtime(h, key).client.deathsSent;
// The channel's lines, one message per batch split back into its lines.
const lines = async (h) => (await settledPosts(h)).flatMap((post) => post.split('\n'));

function voiceStandIn() {
	const stand = { kept: null };
	stand.module = { ...require('../helpers/apMediaVoice.js'), attach(opts) { stand.kept = opts; return () => {}; } };
	return stand;
}

function claimsStandIn() {
	const c = { hitster: false, asked: [] };
	c.module = {
		holder(guildId, { ignore = [] } = {}) {
			c.asked.push({ guildId, ignore });
			return c.hitster && !ignore.includes('hitster') ? { owner: 'hitster', label: 'Hitster' } : null;
		},
	};
	return c;
}

async function voiceSetup(t, { sd = slotData(LINKED), start = [...START, { item: PART_1, flags: 1 }], options = {} } = {}) {
	const voice = voiceStandIn();
	const claims = claimsStandIn();
	const h = await setup(t, { sd, start, ...options, game: { Client: LinkClient, voice: voice.module, voiceClaims: claims.module, trapTimers: handTimers(), ...(options.game || {}) } });
	h.voice = voice;
	h.claims = claims;
	const key = await linkSlot(h);
	await settledPosts(h);
	return { h, key };
}

function cutOf(h, over = {}) {
	return { cut: 'skip', paused: false, whole: false, userIds: [OWNER], ...SONG_A, fromMs: 0, toMs: 72000, heardMs: 72000, guildId: 'g1', channelId: 'c1', at: h.clock, ...over };
}

async function cut(h, over = {}) {
	h.voice.kept.onCut(cutOf(h, over));
	await h.game._internal.idle();
}

test('a skip of an open list song sends one death with its cause and line, and records both events', async (t) => {
	const { h, key } = await voiceSetup(t);
	assert.strictEqual(typeof h.voice.kept.onCut, 'function', 'attachPlayers hands apMediaVoice its onCut');
	await cut(h);
	assert.deepStrictEqual(sent(h, key).map((d) => d.cause), ['ZackPlex lost Song A to a skip at 1:12.']);
	assert.deepStrictEqual(await settledPosts(h), [`${DEATH} \`${SLOT}\` lost **Song A** to a skip in voice and sent a DeathLink.`]);
	assert.deepStrictEqual(cuts(h).map(({ slot, title, cut: c, heardMs, outcome }) => ({ slot, title, cut: c, heardMs, outcome })), [{ slot: SLOT, title: 'Song A', cut: 'skip', heardMs: 72000, outcome: 'sent' }]);
	assert.deepStrictEqual(h.events.filter((e) => e.kind === 'apmedia-death').map(({ slot, direction, from, outcome, what }) => ({ slot, direction, from, outcome, what })), [{ slot: SLOT, direction: 'out', from: null, outcome: 'sent', what: 'skip' }]);
	assert.deepStrictEqual(h.game._internal.voiceDeaths(), [{ source: SLOT, time: sent(h, key)[0].time }]);
});

test('a stop and a disconnect give their own causes and lines; a title with Markdown reaches the line escaped; 2 s in sends', async (t) => {
	const { h, key } = await voiceSetup(t);
	await cut(h, { cut: 'stop', toMs: 30000 });
	h.clock += 5 * MIN;
	await cut(h, { cut: 'kick', toMs: 3723000, at: h.clock });
	h.clock += 5 * MIN;
	await cut(h, { title: 'Song *A*', toMs: 2000, heardMs: 2000, at: h.clock });
	assert.deepStrictEqual(sent(h, key).map((d) => d.cause), [
		'ZackPlex lost Song A to a stop at 0:30.',
		'ZackPlex lost Song A at 1:02:03 when the bot was disconnected.',
		'ZackPlex lost Song *A* to a skip at 0:02.',
	]);
	assert.deepStrictEqual(await lines(h), [
		`${DEATH} \`${SLOT}\` lost **Song A** to a stop in voice and sent a DeathLink.`,
		`${DEATH} \`${SLOT}\` lost **Song A** when the bot was disconnected from voice, and sent a DeathLink.`,
		`${DEATH} \`${SLOT}\` lost **Song \\*A\\*** to a skip in voice and sent a DeathLink.`,
	]);
});

test('a paused song, one 85% heard and one cut while Hitster holds the voice record why and send nothing', async (t) => {
	const { h, key } = await voiceSetup(t);
	await cut(h, { paused: true, whole: true });
	await cut(h, { whole: true });
	h.claims.hitster = true;
	await cut(h);
	assert.deepStrictEqual(outcomes(h), [[SLOT, 'paused'], [SLOT, 'finished'], [SLOT, 'hitster']]);
	assert.deepStrictEqual(h.claims.asked, [{ guildId: 'g1', ignore: ['audiobook'] }]);
	assert.deepStrictEqual([sent(h, key), await settledPosts(h)], [[], []]);
});

test('a locked song, a done one and an unknown inventory record locked, done and unknown, and send nothing', async (t) => {
	const { h, key } = await voiceSetup(t);
	await cut(h, SONG_D);
	h.server.checkFromElsewhere(1, PART_1_IDS);
	await waitFor(() => PART_1_IDS.every((id) => runtime(h, key).checked.has(id)), 'the room\'s checks');
	await h.game._internal.idle();
	await cut(h);
	h.monitor.put(0, { target: { kind: 'direct', host: '127.0.0.1', port: 9 } }, 'repointed');
	await h.game._internal.idle();
	assert.strictEqual(row(h, key).inventoryKnown, false);
	await cut(h);
	assert.deepStrictEqual(outcomes(h), [[SLOT, 'locked'], [SLOT, 'done'], [SLOT, 'unknown']]);
	assert.deepStrictEqual(sent(h, key), []);
});

test('DeathLink turned off, or the slot gone stale, between the cut and its check records off', async (t) => {
	const { h, key } = await voiceSetup(t);
	const off = h.game.setSwitch(key, 'deathlink', 'off');
	h.voice.kept.onCut(cutOf(h));
	await off;
	await h.game._internal.idle();
	await h.game.setSwitch(key, 'deathlink', 'on');
	h.voice.kept.onCut(cutOf(h));
	h.store.bindings.patch(key, { state: 'stale' });
	await h.game._internal.idle();
	assert.deepStrictEqual(outcomes(h), [[SLOT, 'off'], [SLOT, 'off']]);
	assert.deepStrictEqual(sent(h, key), []);
});

test('DeathLink off before the cut, a cut before the seed, a listener who was not there and a song on no list record nothing', async (t) => {
	const { h, key } = await voiceSetup(t, { sd: slotData() });
	await cut(h);
	await h.game.setSwitch(key, 'deathlink', 'on');
	await cut(h, { at: FIXTURE.generated_at * 1000 - 1 });
	await cut(h, { userIds: [FRIEND] });
	await cut(h, { ratingKey: 999999, partId: 999999, artist: 'Nobody', title: 'Nothing' });
	await cut(h, { ...MATRIX_AS_SONG });
	assert.deepStrictEqual([cuts(h), sent(h, key)], [[], []]);
	await cut(h);
	assert.deepStrictEqual(outcomes(h), [[SLOT, 'sent']]);
});

test('a duplicate link sends nothing', async (t) => {
	const { h, key } = await voiceSetup(t);
	h.store.bindings.patch(key, { state: 'refused', stateDetail: { reason: 'duplicate', errors: ['watch #1'], at: h.clock } });
	await cut(h);
	assert.deepStrictEqual([cuts(h), sent(h, key)], [[], []]);
});

async function twoSlots(t, { twoWatches = false, gapFirst = false } = {}) {
	const voice = voiceStandIn();
	const claims = claimsStandIn();
	const start = [...START, { item: PART_1, flags: 1 }];
	const h = await setup(t, {
		sd: slotData(LINKED),
		start,
		room: { known: true, slots: { [SLOT]: 'Plex Media', ZackTwo: 'Plex Media', Watcher: 'ChecksFinder' } },
		server: {
			slots: [{ name: SLOT, game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }, { name: 'ZackTwo', game: 'Plex Media' }],
			slotData: { 1: slotData(LINKED), 3: slotData(LINKED) },
			locations: { 1: ALL_LOCATIONS, 3: ALL_LOCATIONS },
			startInventory: { 1: start, 3: start },
		},
		game: { Client: LinkClient, voice: voice.module, voiceClaims: claims.module, trapTimers: handTimers() },
	});
	h.voice = voice;
	const one = await linkSlot(h);
	if (twoWatches) h.monitor.set(1, { target: h.server.target });
	const res = await h.game.link({ watchId: twoWatches ? 1 : 0, slot: 'ZackTwo', userId: OWNER, by: OWNER });
	assert.ok(res.ok, res.message);
	const two = res.binding.key;
	await waitFor(() => h.game.status(two).bindings[0].inventoryKnown, 'ZackTwo\'s inventory');
	await h.game._internal.idle();
	if (gapFirst) runtime(h, one).deathSentAt = h.clock - MIN;
	return { h, one, two };
}

test('two of the owner\'s slots listing the song in one room send one death and one twin, on one watch or two', async (t) => {
	for (const twoWatches of [false, true]) {
		const { h, one, two } = await twoSlots(t, { twoWatches });
		await cut(h);
		assert.deepStrictEqual(outcomes(h), [[SLOT, 'sent'], ['ZackTwo', 'twin']], `two watches: ${twoWatches}`);
		assert.deepStrictEqual([sent(h, one).length, sent(h, two).length], [1, 0]);
		h.game.stop();
	}
});

test('two ready slots in one room whose first is inside its 5-minute gap: the second sends, the first records gap', async (t) => {
	const { h, one, two } = await twoSlots(t, { gapFirst: true });
	await cut(h);
	assert.deepStrictEqual(outcomes(h), [[SLOT, 'gap'], ['ZackTwo', 'sent']]);
	assert.deepStrictEqual([sent(h, one).length, sent(h, two).length], [0, 1]);
	assert.deepStrictEqual(h.game._internal.voiceDeaths().map((d) => d.source), ['ZackTwo']);
});

test('the owner\'s slots in two rooms send one death each', async (t) => {
	const { h, key } = await voiceSetup(t);
	const other = await startApMediaServer({ seedName: 'Seed_TWO', slotData: { 1: slotData(LINKED) }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: [...START, { item: PART_1, flags: 1 }] } });
	t.after(() => other.close());
	h.monitor.set(1, { target: other.target });
	const res = await h.game.link({ watchId: 1, slot: SLOT, userId: OWNER, by: OWNER });
	assert.ok(res.ok, res.message);
	const second = res.binding.key;
	await waitFor(() => h.game.status(second).bindings[0].inventoryKnown, 'the second room\'s inventory');
	await h.game._internal.idle();
	await cut(h);
	assert.deepStrictEqual(outcomes(h), [[SLOT, 'sent'], [SLOT, 'sent']]);
	assert.deepStrictEqual([sent(h, key).length, sent(h, second).length], [1, 1]);
});

test('a second cut within 5 minutes, or one within 5 minutes of a walk-out\'s death, is gap; a client not ready is offline', async (t) => {
	const { h, key } = await voiceSetup(t);
	await cut(h);
	h.clock += 4 * MIN;
	await cut(h, { at: h.clock });
	assert.deepStrictEqual(outcomes(h), [[SLOT, 'sent'], [SLOT, 'gap']]);
	h.clock += 2 * MIN;
	runtime(h, key).deathSentAt = h.clock - MIN;
	await cut(h, { at: h.clock });
	assert.deepStrictEqual(outcomes(h).slice(-1), [[SLOT, 'gap']], 'the walk-out\'s death shares the 5 minutes');
	h.clock += 10 * MIN;
	await settledPosts(h);
	const client = runtime(h, key).client;
	for (const socket of h.server.wss.clients) socket.terminate();
	await waitFor(() => !client.isReady, 'the dropped socket');
	await cut(h, { at: h.clock });
	assert.deepStrictEqual(outcomes(h).slice(-1), [[SLOT, 'offline']]);
	assert.deepStrictEqual([sent(h, key).length, await settledPosts(h)], [1, []]);
});

test('a part another player\'s collect checked whole: with played on a cut sends, with played off it is done', async (t) => {
	for (const played of [true, false]) {
		const { h, key } = await voiceSetup(t);
		if (played) await h.game.setSwitch(key, 'played', 'on');
		h.server.checkFromElsewhere(1, PART_1_IDS);
		await waitFor(() => PART_1_IDS.every((id) => runtime(h, key).checked.has(id)), 'the room\'s checks');
		await h.game._internal.idle();
		await cut(h);
		assert.deepStrictEqual(outcomes(h), [[SLOT, played ? 'sent' : 'done']], `played ${played}`);
		h.game.stop();
	}
});

test('the death a cut sent stays in voiceDeaths for 10 minutes, and halt() clears it', async (t) => {
	const { h } = await voiceSetup(t);
	await cut(h);
	assert.strictEqual(h.game._internal.voiceDeaths().length, 1);
	h.game.stop();
	assert.deepStrictEqual(h.game._internal.voiceDeaths(), []);
});
