// I18 (spec 6.4), the game's half: the `playlists` switch, on only for the bot owner's own slot on
// Plex account 1 with homeOwnerToken set, keeps two Plex playlists, `<slot> Watch` (the open movies
// and episodes, as the list classifies them) and `<slot> Listen` (every track that still earns, as
// /playlist play -e keeps it), each ratingKey once. A change syncs 3 minutes later (the switch itself
// 10 seconds later), one run at a time per slot, and a failed sync tries again 3 minutes on until the
// third failure in a row posts its notice; the switch off, an unlink, or a sync that finds the
// switch off or the slot gone deletes what the bot made, and a removal that fails stays marked and is
// tried again at the next start and at an `already off` answer. While a slot of the same name on
// another watch has playlists on or still holds some, an on is refused and a relink's kept on stays off.
//
// Across the lanes, with the owner's slash commands: the same slot name on another watch is refused
// the switch and costs Plex nothing; once Plex keeps none of a list's open titles, its playlist goes
// with no request after it and status counts those titles as refused; a refill cut short by the
// switch off or by a delete in Plex goes neither item by item nor key by key, and the next refill
// clears in one request; a playlist deleted in Plex during the sync that made or adopted it is made
// again 10 seconds on; a 5xx on one key's own PUT skips nothing, and the retry puts it in.
//
// Harness: test/helpers/apMediaHarness.js with the trap timers fired by hand (the sync timers are
// 10000 and 180000 ms), a stand-in for helpers/apMediaPlexLists.js that records each sync and remove
// and answers what the test sets, and plexConfig given as an object the game reads per call, never
// the checkout's config/plex.js. The merge gate's test and the ones after it run the real
// createPlexLists over createPms with an injected config for pms.test and a recording fetch that
// throws for any other host, and the cross-lane ones send the owner's slash commands through the
// real commands/apmedia.js.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
	setup, linkSlot, settledPosts, runtime, row, receive, waitFor, slotData, historyEvent, handTimers, quietLogger,
	startApMediaServer, loc, unit, MATRIX, HALLOWEEN, ALL_LOCATIONS, START, SLOT, SEED, OWNER, FRIEND, CHANNEL, MIN_MS,
} = require('./helpers/apMediaHarness.js');
const config = require('../config/config.js');
const slashRegistry = require('../helpers/slashRegistry.js');
const { adaptInteraction } = require('../helpers/interactionAdapter.js');
const apmedia = require('../commands/apmedia.js');

const OWNER_TOKEN = 'OWNER-TOKEN-test-0001';
const ON = 'Plex playlists are on for `ZackPlex`: `ZackPlex Watch` and `ZackPlex Listen` follow its open titles in your Plex account, each once it has something in it.';
const OFF = 'Plex playlists are off for `ZackPlex`: the bot deletes the ones it made that still carry their names.';
const OFF_NO_TOKEN = 'Plex playlists are off for `ZackPlex`. The ones the bot made stay in Plex until `homeOwnerToken` is set in config/plex.js and the bot is started again.';
const GATE_ACCOUNT = 'Plex playlists are only for the bot owner\'s own slot on the server owner\'s Plex account (account 1).';
const GATE_TOKEN = 'Plex playlists need `homeOwnerToken` in config/plex.js.';
const WARN = String.fromCharCode(0x26a0, 0xfe0f);
const NONE = Object.freeze({ id: null, count: 0, title: null, triedAt: null, ownCheck: false, error: null, writes: 0 });
const NOTHING_REFUSED = Object.freeze({ watch: 0, listen: 0 });
const MATRIX_KEY = 'movie|plex://movie/5d7768b2';
const SAME_NAME = '`ZackPlex` on watch #0 has Plex playlists on already, under the same names: turn them off there first.';
const SAME_NAME_DELETING = '`ZackPlex` on watch #0 still has Plex playlists the bot made under the same names, waiting to be deleted: `/apmedia switch playlists off` there tries again.';
const RECYCLE = String.fromCharCode(0x267b, 0xfe0f);
const GREEN = String.fromCodePoint(0x1f7e2);
// A second Plex Media slot, ZackTwo (slot 3), in the harness's room.
const TWO_ROOM = { known: true, slots: { [SLOT]: 'Plex Media', Watcher: 'ChecksFinder', ZackTwo: 'Plex Media' } };
const TWO_SLOTS = {
	slots: [{ name: SLOT, game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }, { name: 'ZackTwo', game: 'Plex Media' }],
	slotData: { 1: slotData(), 3: slotData() },
	locations: { 1: ALL_LOCATIONS, 3: ALL_LOCATIONS },
	startInventory: { 1: START, 3: START },
};

/** helpers/apMediaPlexLists.js as the game uses it, recording calls; a sync or remove can be held. */
function standIn() {
	let nextId = 9001;
	const s = {
		syncs: [],
		removes: [],
		held: [],
		heldRemoves: [],
		holdSyncs: false,
		holdRemoves: false,
		answer: null,
		removeAnswer: null,
		titles: (slot) => ({ watch: `${slot} Watch`, listen: `${slot} Listen` }),
		sync(req) {
			s.syncs.push(JSON.parse(JSON.stringify(req)));
			const result = s.answer ? s.answer(req) : made(req);
			if (!s.holdSyncs) return Promise.resolve(result);
			return new Promise((resolve) => s.held.push(() => resolve(result)));
		},
		remove(req) {
			s.removes.push(JSON.parse(JSON.stringify(req)));
			const answer = s.removeAnswer ? s.removeAnswer(req)
				: { watch: req.have.watch ? 'deleted' : null, listen: req.have.listen ? 'deleted' : null, error: null };
			if (!s.holdRemoves) return Promise.resolve(answer);
			return new Promise((resolve) => s.heldRemoves.push((given) => resolve(given || answer)));
		},
	};
	function made(req) {
		const one = (list) => {
			if (!req[list].length) return { ...NONE };
			const have = req.have[list];
			return { ...NONE, id: (have && have.id) || String(nextId++), count: req[list].length, title: s.titles(req.slot)[list], writes: 1 };
		};
		return { watch: one('watch'), listen: one('listen'), skip: req.skip };
	}
	return s;
}

async function listsSetup(t, { sd = slotData(), user = OWNER, token = OWNER_TOKEN, room, server } = {}) {
	const trapTimers = handTimers();
	const lists = standIn();
	const plexConfig = { homeOwnerToken: token };
	const h = await setup(t, { sd, room, server, game: { trapTimers, plexLists: lists, plexConfig } });
	Object.assign(h, { trapTimers, lists, plexConfig });
	const key = await linkSlot(h, { user });
	await settledPosts(h);
	return { h, key };
}

async function turnOn(h, key) {
	const res = await h.game.setSwitch(key, 'playlists', 'on');
	assert.strictEqual(res.message, ON);
}

async function fire(h, ms) {
	h.trapTimers.fire(ms);
	await h.game._internal.listsIdle();
}

const syncSoon = (h) => fire(h, 10000);
const syncLater = (h) => fire(h, 180000);
const listsTimers = (h) => h.trapTimers.delays().filter((ms) => ms === 10000 || ms === 180000);
const lastSync = (h) => h.lists.syncs[h.lists.syncs.length - 1];
const listsEvents = (h) => h.events.filter((e) => e.kind === 'apmedia-lists').map(({ kind, ...rest }) => rest);

async function elsewhere(h, key, ids) {
	h.server.checkFromElsewhere(1, ids);
	await waitFor(() => ids.every((id) => runtime(h, key).checked.has(id)), 'the room\'s checks');
	await h.game._internal.idle();
}

function restart(h) {
	h.game.stop();
	h.game = h.make();
	h.game.start({ discord: h.discord, bot: h.bot });
}

// --- the switch and its needs --------------------------------------------------------------------

test('the switch goes on only for the bot owner\'s own slot on account 1 with homeOwnerToken set, the account checked first', async (t) => {
	{
		const { h, key } = await listsSetup(t, { user: FRIEND });
		assert.deepStrictEqual(await h.game.setSwitch(key, 'playlists', 'on'), { ok: false, message: GATE_ACCOUNT });
		h.store.accounts.set(FRIEND, { accountId: 1, name: 'Owner', consent: 'granted' });
		assert.deepStrictEqual(await h.game.setSwitch(key, 'playlists', 'on'), { ok: false, message: GATE_ACCOUNT }, 'a friend linked to account 1 as shared');
		h.plexConfig.homeOwnerToken = '';
		assert.deepStrictEqual(await h.game.setSwitch(key, 'playlists', 'on'), { ok: false, message: GATE_ACCOUNT }, 'the account\'s text when both fail');
		assert.deepStrictEqual(h.store.bindings.get(key).switches, {});
		assert.deepStrictEqual(await h.game.setSwitch(key, 'playlists', 'off'), { ok: true, message: '`playlists` is already off for `ZackPlex`.', name: 'playlists', on: false });
	}
	{
		const { h, key } = await listsSetup(t);
		h.store.accounts.set(OWNER, { accountId: 7, name: 'Friend', consent: 'granted' });
		assert.deepStrictEqual(await h.game.setSwitch(key, 'playlists', 'on'), { ok: false, message: GATE_ACCOUNT }, 'the owner on another account');
		h.store.accounts.remove(OWNER);
		for (const token of ['', '   ', false]) {
			h.plexConfig.homeOwnerToken = token;
			assert.deepStrictEqual(await h.game.setSwitch(key, 'playlists', 'on'), { ok: false, message: GATE_TOKEN }, JSON.stringify(token));
		}
		h.plexConfig.homeOwnerToken = OWNER_TOKEN;
		await turnOn(h, key);
		assert.deepStrictEqual(listsTimers(h), [10000]);
	}
});

test('a stored switch whose need fails syncs nothing and still turns off, and with no token the off keeps the playlists marked', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	assert.strictEqual(h.store.bindings.get(key).plexLists.watch.id, '9001');
	h.store.accounts.set(OWNER, { accountId: 7, name: 'Friend', consent: 'granted' });
	await h.game.creditManual(key, HALLOWEEN.key);
	await syncLater(h);
	assert.strictEqual(h.lists.syncs.length, 1, 'held: no sync');
	assert.strictEqual(row(h, key).plexLists.held, 'ownerAccount');
	assert.strictEqual((await h.game.setSwitch(key, 'playlists', 'off')).message, OFF);
	await h.game._internal.listsIdle();
	assert.deepStrictEqual(h.lists.removes.map((r) => [r.slot, r.have.watch.id]), [[SLOT, '9001']]);
	assert.strictEqual(h.store.bindings.get(key).plexLists, null);
	assert.strictEqual(row(h, key).plexLists, null);

	h.store.accounts.remove(OWNER);
	await turnOn(h, key);
	await syncSoon(h);
	h.plexConfig.homeOwnerToken = '   ';
	assert.strictEqual((await h.game.setSwitch(key, 'playlists', 'off')).message, OFF_NO_TOKEN);
	await h.game._internal.listsIdle();
	assert.strictEqual(h.lists.removes.length, 1, 'no remove without the token');
	const kept = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([kept.removing, kept.watch.id], [true, '9002']);
	assert.deepStrictEqual(row(h, key).plexLists, { on: false, held: 'ownerToken', watch: { title: 'ZackPlex Watch', count: 2 }, listen: null, at: kept.at, error: null, ownCheck: false, removing: true, refused: NOTHING_REFUSED, retrying: false }, 'Halloween is done');
});

test('nothing syncs with the switch off', async (t) => {
	const { h, key } = await listsSetup(t);
	await h.game.creditManual(key, HALLOWEEN.key);
	await elsewhere(h, key, MATRIX.ids);
	assert.deepStrictEqual(listsTimers(h), []);
	await syncLater(h);
	assert.deepStrictEqual(h.lists.syncs, []);
});

// --- the plan --------------------------------------------------------------------------------------

test('the plan: Watch holds the open movies and episodes in list order, and Listen every track that still earns', async (t) => {
	{
		const { h, key } = await listsSetup(t);
		await turnOn(h, key);
		await syncSoon(h);
		assert.deepStrictEqual(h.lists.syncs.map((s) => [s.slot, s.watch, s.listen, s.skip]), [[SLOT, [2001, 2002, 2003], [], []]]);
		assert.deepStrictEqual(lastSync(h).have, { watch: { id: null, count: 0, title: null, triedAt: h.clock, ownCheck: false }, listen: null }, 'triedAt stored before the create');
	}
	{
		const { h, key } = await listsSetup(t);
		await receive(h, key, unit(1));
		await elsewhere(h, key, [loc(1), loc(2), loc(3), loc(4)]);
		await turnOn(h, key);
		await syncSoon(h);
		assert.deepStrictEqual(lastSync(h).listen, [23004], 'only the track whose span holds the unearned 10-minute checkpoint');
	}
	{
		const sd = slotData();
		sd.entries.find((e) => e.k === 'mix' && e.part === 2).tr[0][0] = 23004;
		const { h, key } = await listsSetup(t, { sd });
		await receive(h, key, unit(1));
		await receive(h, key, unit(6));
		await turnOn(h, key);
		await syncSoon(h);
		assert.deepStrictEqual(lastSync(h).listen, [23001, 23002, 23004], 'a track on an album and a playlist part goes once');
	}
	{
		const { h, key } = await listsSetup(t, { sd: slotData({ locked_watches: 'ignore' }) });
		await elsewhere(h, key, [loc(1), loc(2), loc(3)]);
		await turnOn(h, key);
		await syncSoon(h);
		assert.deepStrictEqual(lastSync(h).listen, [], 'a collected title that reads locked keeps no track');
	}
});

test('under played Listen keeps a collected track whose replay counts, never on a released slot; Watch keeps a collected title with checkpoints left', async (t) => {
	for (const released of [false, true]) {
		const { h, key } = await listsSetup(t);
		await receive(h, key, unit(1));
		await h.game.setSwitch(key, 'played', 'on');
		await elsewhere(h, key, [loc(2)]);
		if (released) h.monitor.finished[SLOT] = { goaled: false, released: true };
		await turnOn(h, key);
		await syncSoon(h);
		assert.strictEqual(lastSync(h).listen.includes(23002), !released, `released ${released}`);
	}
	const { h, key } = await listsSetup(t);
	await elsewhere(h, key, [loc(47)]);
	await turnOn(h, key);
	await syncSoon(h);
	assert.deepStrictEqual(lastSync(h).watch, [2001, 2002, 2003]);
	await elsewhere(h, key, MATRIX.ids);
	await syncLater(h);
	assert.deepStrictEqual(lastSync(h).watch, [2002, 2003]);
});

test('under strict the plan\'s floor is the slot\'s own checks: a collected checkpoint lifts no track to heard', async (t) => {
	const sd = slotData({ timesanity_strict: true });
	sd.entries.find((e) => e.k === 'album' && e.rk === 2300).cp = [[9, loc(4)], [10, loc(5)]];
	const { h, key } = await listsSetup(t, { sd });
	await receive(h, key, unit(1));
	await elsewhere(h, key, [loc(1), loc(2), loc(4)]);
	await turnOn(h, key);
	await syncSoon(h);
	const listen = lastSync(h).listen;
	assert.ok(listen.includes(23001) && listen.includes(23002), JSON.stringify(listen));
});

// --- when it syncs ---------------------------------------------------------------------------------

test('a change syncs 3 minutes later, one sync for the changes inside that time', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	await h.game._internal.handleEvent(historyEvent(2002));
	await h.game._internal.idle();
	assert.deepStrictEqual(listsTimers(h), [180000]);
	const due = h.clock + 3 * MIN_MS;
	h.clock += 2 * MIN_MS;
	await h.game._internal.handleEvent(historyEvent(2003));
	await h.game._internal.idle();
	assert.deepStrictEqual(listsTimers(h), [180000]);
	assert.strictEqual(runtime(h, key).listsTimer.at, due, 'a change never moves a timer that waits');
	h.clock += MIN_MS;
	await syncLater(h);
	assert.strictEqual(h.lists.syncs.length, 2);
	h.clock += MIN_MS;
	await h.game.creditManual(key, 'movie|plex://movie/5d7768b2', { atMs: '16m' });
	assert.deepStrictEqual(listsTimers(h), [180000]);
	h.clock += 3 * MIN_MS;
	await syncLater(h);
	assert.strictEqual(h.lists.syncs.length, 3);
});

test('checks from elsewhere, a hold\'s end, played and a credit that records only replayed ids each start a sync; none runs while the items are unknown', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	await elsewhere(h, key, MATRIX.ids);
	assert.deepStrictEqual(listsTimers(h), [180000], 'checks from elsewhere');
	await syncLater(h);
	assert.deepStrictEqual(lastSync(h).watch, [2002, 2003]);

	await h.game.setSwitch(key, 'played', 'on');
	assert.deepStrictEqual(listsTimers(h), [180000], 'played on');
	await syncLater(h);
	assert.deepStrictEqual(lastSync(h).watch, [2001, 2002, 2003], 'a fully collected title under played');
	await h.game.creditManual(key, 'movie|plex://movie/5d7768b2');
	assert.deepStrictEqual(listsTimers(h), [180000], 'a manual check that records only replayed ids');
	await syncLater(h);
	assert.deepStrictEqual(lastSync(h).watch, [2002, 2003]);

	h.store.bindings.patch(key, { holdMs: 15 * MIN_MS });
	await h.game._internal.handleEvent(historyEvent(2002));
	await h.game._internal.idle();
	await syncLater(h);
	assert.deepStrictEqual(lastSync(h).watch, [2002, 2003], 'held checks do not finish a title');
	h.clock += 16 * MIN_MS;
	h.trapTimers.fire(60000);
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(listsTimers(h), [180000], 'the hold\'s end');
	await syncLater(h);
	assert.deepStrictEqual(lastSync(h).watch, [2003]);

	const syncs = h.lists.syncs.length;
	h.monitor.put(0, { target: { kind: 'direct', host: '127.0.0.1', port: 9 } }, 'repointed');
	await h.game._internal.idle();
	await h.game.creditManual(key, 'movie|rk:2003');
	await syncLater(h);
	assert.strictEqual(h.lists.syncs.length, syncs, 'no sync while the items are unknown');
});

test('a list whose id the sync forgot is made again 10 seconds on, with triedAt stored first', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	h.lists.answer = () => ({ watch: { ...NONE }, listen: { ...NONE }, skip: [] });
	await h.game.creditManual(key, HALLOWEEN.key);
	await syncLater(h);
	assert.deepStrictEqual(listsTimers(h), [10000]);
	h.lists.answer = null;
	h.clock += 10000;
	await syncSoon(h);
	assert.deepStrictEqual(lastSync(h).have.watch, { id: null, count: 0, title: null, triedAt: h.clock, ownCheck: false });
});

test('a forgotten id moves a waiting 3-minute sync up to 10 seconds, and a sync already running is never doubled', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	h.lists.holdSyncs = true;
	h.lists.answer = () => ({ watch: { ...NONE }, listen: { ...NONE }, skip: [] });
	await h.game.creditManual(key, HALLOWEEN.key);
	h.trapTimers.fire(180000);
	await h.game._internal.idle();
	assert.strictEqual(h.lists.syncs.length, 2);
	await h.game.creditManual(key, 'movie|rk:2003');
	assert.deepStrictEqual(listsTimers(h), [180000]);
	h.trapTimers.fire(180000);
	await h.game._internal.idle();
	assert.strictEqual(h.lists.syncs.length, 2, 'one run at a time');
	assert.deepStrictEqual(listsTimers(h), [180000], 'the timer armed again');
	h.lists.held.shift()();
	await h.game._internal.listsIdle();
	assert.deepStrictEqual(listsTimers(h), [10000], 'moved up, never doubled');
});

test('the result is saved and shown, one record per sync; three failures in a row post one notice, and an OWN_CHECK list is no failure', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	const at = h.clock;
	assert.deepStrictEqual(h.store.bindings.get(key).plexLists, {
		watch: { id: '9001', count: 3, title: 'ZackPlex Watch', triedAt: null, ownCheck: false }, listen: null, skip: [], at, error: null, failures: 0, removing: false,
	});
	assert.deepStrictEqual(row(h, key).plexLists, { on: true, held: null, watch: { title: 'ZackPlex Watch', count: 3 }, listen: null, at, error: null, ownCheck: false, removing: false, refused: NOTHING_REFUSED, retrying: false });
	assert.deepStrictEqual(listsEvents(h), [{ slot: SLOT, watch: 3, listen: null, outcome: 'synced', code: null }]);

	// Each credit brings a checkpoint of its own, so each one is a change.
	const credits = [[HALLOWEEN.key, '16m'], ['movie|rk:2003', '16m'], [HALLOWEEN.key, '31m'], ['movie|rk:2003', '31m'],
		[HALLOWEEN.key, '46m'], ['movie|rk:2003', '46m'], [HALLOWEEN.key, '61m'], ['movie|rk:2003', '61m'], [HALLOWEEN.key, '76m']];
	const change = async () => {
		const [title, atMs] = credits.shift();
		h.clock += MIN_MS;
		assert.strictEqual((await h.game.creditManual(key, title, { atMs })).sent, 1);
		await syncLater(h);
	};
	h.lists.answer = (req) => ({ watch: { ...NONE, id: req.have.watch.id, count: 3, title: 'ZackPlex Watch', error: 'HTTP_503' }, listen: { ...NONE }, skip: [] });
	for (let i = 0; i < 4; i++) await change();
	const notices = (await settledPosts(h)).filter((p) => p.includes('could not be updated'));
	assert.deepStrictEqual(notices, [`${WARN} \`ZackPlex\`: the Plex playlists could not be updated 3 times in a row (HTTP_503). \`/apmedia switch playlists off\` deletes them.`]);
	let stored = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([stored.failures, stored.error, stored.at], [4, 'HTTP_503', at]);
	assert.deepStrictEqual(listsEvents(h).at(-1), { slot: SLOT, watch: 3, listen: null, outcome: 'failed', code: 'HTTP_503' });
	h.lists.answer = null;
	await change();
	stored = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([stored.failures, stored.error, stored.at], [0, null, h.clock]);

	h.lists.answer = () => ({ watch: { ...NONE, ownCheck: true }, listen: { ...NONE }, skip: [] });
	for (let i = 0; i < 4; i++) await change();
	assert.deepStrictEqual((await settledPosts(h)).filter((p) => p.includes('could not be updated')), []);
	assert.strictEqual(row(h, key).plexLists.ownCheck, true);
	assert.strictEqual(h.store.bindings.get(key).plexLists.failures, 0);
	assert.deepStrictEqual(listsTimers(h), [], 'an OWN_CHECK list is not made again');
});

/** A sync answer whose Watch list fails with `code`, its stored playlist kept. */
const failing = (code) => (req) => ({ watch: { ...NONE, id: req.have.watch && req.have.watch.id, count: 3, title: 'ZackPlex Watch', error: code }, listen: { ...NONE }, skip: [] });
const noticeLines = async (h) => (await settledPosts(h)).flatMap((p) => p.split('\n')).filter((line) => line.includes('could not be updated'));

// The bug (the owner's ruling): a failed sync waited for the slot's next change, so one 5xx left the
// playlists behind the list until the slot's next check or item.
test('a failed sync tries again 3 minutes on until its third failure in a row, whose notice arms nothing; a change after it syncs again, and a sync that works starts the count over', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	const retrying = () => row(h, key).plexLists.retrying;
	h.lists.answer = failing('HTTP_503');
	await h.game.creditManual(key, HALLOWEEN.key);
	await syncLater(h);
	assert.deepStrictEqual([h.lists.syncs.length, listsTimers(h), runtime(h, key).listsTimer.at, retrying()], [2, [180000], h.clock + 3 * MIN_MS, true], 'one retry, 3 minutes on');
	h.lists.answer = null;
	h.clock += 3 * MIN_MS;
	await syncLater(h);
	let stored = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([h.lists.syncs.length, stored.error, stored.failures, listsTimers(h), retrying()], [3, null, 0, [], false], 'the retry worked');

	h.lists.answer = failing('HTTP_503');
	await h.game.creditManual(key, 'movie|rk:2003');
	assert.deepStrictEqual([listsTimers(h), retrying()], [[180000], false], 'a change\'s sync with no failure stored');
	await syncLater(h);
	for (const code of ['TIMEOUT', 'UNREACHABLE']) {
		assert.deepStrictEqual([listsTimers(h), retrying()], [[180000], true], `before the ${code} retry`);
		h.lists.answer = failing(code);
		h.clock += 3 * MIN_MS;
		await syncLater(h);
	}
	stored = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([h.lists.syncs.length, stored.failures, stored.error, listsTimers(h), retrying()], [6, 3, 'UNREACHABLE', [], false], 'the third failure in a row arms nothing');
	assert.deepStrictEqual(await noticeLines(h), [`${WARN} \`ZackPlex\`: the Plex playlists could not be updated 3 times in a row (UNREACHABLE). \`/apmedia switch playlists off\` deletes them.`], 'the count started over at the working retry');
	await syncLater(h);
	assert.strictEqual(h.lists.syncs.length, 6, 'nothing waits');

	await elsewhere(h, key, [loc(47)]);
	assert.deepStrictEqual([listsTimers(h), retrying()], [[180000], false], 'a change after the notice');
	h.clock += 3 * MIN_MS;
	await syncLater(h);
	stored = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([h.lists.syncs.length, stored.failures, listsTimers(h)], [7, 4, []], 'it syncs, fails again, and arms nothing');
	assert.deepStrictEqual(await noticeLines(h), [], 'one notice');
});

// The bug: the retry's timer is gone once it fires, so while the retry's own sync ran status said
// the next change tries again.
test('while a failed sync\'s retry runs status still reads the retry, and none once the switch goes off during it', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	const retrying = () => row(h, key).plexLists.retrying;
	h.lists.answer = failing('HTTP_503');
	await h.game.creditManual(key, HALLOWEEN.key);
	await syncLater(h);
	h.lists.holdSyncs = true;
	h.clock += 3 * MIN_MS;
	h.trapTimers.fire(180000);
	await h.game._internal.idle();
	assert.deepStrictEqual([h.lists.syncs.length, listsTimers(h), retrying()], [3, [], true], 'the retry runs');
	h.lists.held.shift()();
	await h.game._internal.listsIdle();
	assert.deepStrictEqual([h.store.bindings.get(key).plexLists.failures, listsTimers(h), retrying()], [2, [180000], true], 'it failed too');
	h.clock += 3 * MIN_MS;
	h.trapTimers.fire(180000);
	await h.game._internal.idle();
	assert.deepStrictEqual([h.lists.syncs.length, retrying()], [4, true], 'the next retry runs');
	assert.strictEqual((await h.game.setSwitch(key, 'playlists', 'off')).message, OFF);
	assert.deepStrictEqual([row(h, key).plexLists.on, row(h, key).plexLists.error, retrying()], [false, 'HTTP_503', false], 'off while it runs');
	h.lists.held.shift()();
	await h.game._internal.listsIdle();
	assert.deepStrictEqual(listsTimers(h), [], 'no retry after the off');
});

test('a retry that finds the room away syncs nothing, so status reads the next change tries again until the room\'s items are back and arm a sync', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	const retrying = () => row(h, key).plexLists.retrying;
	h.lists.answer = failing('HTTP_503');
	await h.game.creditManual(key, HALLOWEEN.key);
	await syncLater(h);
	assert.deepStrictEqual([listsTimers(h), retrying()], [[180000], true]);
	h.monitor.put(0, { target: { kind: 'direct', host: '127.0.0.1', port: 9 } }, 'repointed');
	await h.game._internal.idle();
	h.clock += 3 * MIN_MS;
	await syncLater(h);
	assert.deepStrictEqual([h.lists.syncs.length, listsTimers(h), retrying()], [2, [], false], 'nothing armed while the room is away');
	h.lists.answer = null;
	h.monitor.put(0, { target: h.server.target }, 'repointed');
	await waitFor(() => row(h, key).inventoryKnown, 'the room back');
	await h.game._internal.idle();
	assert.deepStrictEqual([listsTimers(h), retrying()], [[180000], true], 'the room\'s items arm a sync');
	await syncLater(h);
	assert.deepStrictEqual([h.lists.syncs.length, h.store.bindings.get(key).plexLists.error, retrying()], [3, null, false], 'it works');
});

test('a change\'s timer armed while a failed sync ran, and the 10-second one of a list that sync forgot, are its retry: status reads them so, and the switch off drops them', async (t) => {
	{
		const { h, key } = await listsSetup(t);
		await turnOn(h, key);
		await syncSoon(h);
		h.lists.answer = failing('HTTP_503');
		h.lists.holdSyncs = true;
		await h.game.creditManual(key, HALLOWEEN.key);
		h.trapTimers.fire(180000);
		await h.game._internal.idle();
		h.clock += MIN_MS;
		await h.game.creditManual(key, 'movie|rk:2003');
		const at = h.clock + 3 * MIN_MS;
		h.clock += MIN_MS;
		h.lists.held.shift()();
		await h.game._internal.listsIdle();
		assert.deepStrictEqual([listsTimers(h), runtime(h, key).listsTimer.at, row(h, key).plexLists.retrying], [[180000], at, true], 'the change\'s timer, at its own time');
		assert.strictEqual((await h.game.setSwitch(key, 'playlists', 'off')).message, OFF);
		assert.deepStrictEqual(listsTimers(h), [], 'the change\'s timer goes with the switch');
	}
	{
		const { h, key } = await listsSetup(t);
		await turnOn(h, key);
		await syncSoon(h);
		h.lists.answer = () => ({ watch: { ...NONE }, listen: { ...NONE, error: 'HTTP_503' }, skip: [] });
		await h.game.creditManual(key, HALLOWEEN.key);
		await syncLater(h);
		const stored = h.store.bindings.get(key).plexLists;
		assert.deepStrictEqual([stored.watch, stored.error, listsTimers(h), row(h, key).plexLists.retrying], [null, 'HTTP_503', [10000], true], 'Watch forgotten, Listen failed');
		assert.strictEqual((await h.game.setSwitch(key, 'playlists', 'off')).message, OFF);
		assert.deepStrictEqual(listsTimers(h), [], 'the 10-second sync goes with the switch');
	}
});

test('no retry is armed while the switch is off, after an unlink, or while a removal runs for the slot', async (t) => {
	for (const end of ['off', 'unlink']) {
		// A retry armed, then the end.
		{
			const { h, key } = await listsSetup(t);
			await turnOn(h, key);
			await syncSoon(h);
			h.lists.answer = failing('HTTP_503');
			await h.game.creditManual(key, HALLOWEEN.key);
			await syncLater(h);
			assert.deepStrictEqual(listsTimers(h), [180000], end);
			if (end === 'off') assert.strictEqual((await h.game.setSwitch(key, 'playlists', 'off')).message, OFF);
			else assert.ok((await h.game.unlink(key, OWNER)).ok);
			await h.game._internal.listsIdle();
			assert.deepStrictEqual(listsTimers(h), [], `${end}: the retry goes`);
		}
		// A failing sync that answers after the end.
		{
			const { h, key } = await listsSetup(t);
			await turnOn(h, key);
			await syncSoon(h);
			h.lists.answer = failing('HTTP_503');
			h.lists.holdSyncs = true;
			await h.game.creditManual(key, HALLOWEEN.key);
			h.trapTimers.fire(180000);
			await h.game._internal.idle();
			if (end === 'off') await h.game.setSwitch(key, 'playlists', 'off');
			else await h.game.unlink(key, OWNER);
			h.lists.held.shift()();
			await h.game._internal.listsIdle();
			assert.deepStrictEqual(listsTimers(h), [], `${end}: no retry for its answer`);
		}
	}
	// The switch back on while the off's removal waits for a sync that fails.
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	h.lists.answer = failing('HTTP_503');
	h.lists.holdSyncs = true;
	await h.game.creditManual(key, HALLOWEEN.key);
	h.trapTimers.fire(180000);
	await h.game._internal.idle();
	assert.strictEqual((await h.game.setSwitch(key, 'playlists', 'off')).message, OFF);
	await turnOn(h, key);
	h.lists.held.shift()();
	await h.game._internal.listsIdle();
	const stored = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([stored.error, stored.failures, listsTimers(h), row(h, key).plexLists.retrying], ['HTTP_503', 1, [10000], true], 'only the on\'s sync, which status reads as trying again');
});

// --- removal ---------------------------------------------------------------------------------------

test('an unlink deletes the playlists and says so; with no token it says they stay', async (t) => {
	for (const token of [OWNER_TOKEN, '']) {
		const { h, key } = await listsSetup(t);
		await turnOn(h, key);
		await syncSoon(h);
		h.plexConfig.homeOwnerToken = token;
		const res = await h.game.unlink(key, OWNER);
		await h.game._internal.listsIdle();
		assert.strictEqual(res.message, token
			? 'Unlinked `ZackPlex`. Its Plex playlists go with it.'
			: 'Unlinked `ZackPlex`. Its Plex playlists stay in Plex, since deleting them needs `homeOwnerToken` in config/plex.js.');
		assert.deepStrictEqual(h.lists.removes.map((r) => r.have.watch.id), token ? ['9001'] : []);
		assert.deepStrictEqual(listsTimers(h), []);
	}
});

test('a switch off during a sync deletes what that sync made, and a delete Plex refused stays marked', async (t) => {
	for (const kept of [false, true]) {
		const { h, key } = await listsSetup(t);
		await turnOn(h, key);
		h.lists.holdSyncs = true;
		h.trapTimers.fire(10000);
		await h.game._internal.idle();
		if (kept) h.lists.removeAnswer = (req) => ({ watch: req.have.watch && req.have.watch.id ? 'kept' : 'forgotten', listen: null, error: 'HTTP_503' });
		assert.strictEqual((await h.game.setSwitch(key, 'playlists', 'off')).message, OFF);
		h.lists.held.shift()();
		await h.game._internal.listsIdle();
		assert.ok(h.lists.removes.some((r) => r.have.watch && r.have.watch.id === '9001'), 'the id that sync made');
		const stored = h.store.bindings.get(key).plexLists;
		if (!kept) {
			assert.strictEqual(stored, null);
		} else {
			assert.deepStrictEqual([stored.removing, stored.watch.id], [true, '9001']);
		}
		assert.deepStrictEqual(listsEvents(h).at(-1), { slot: SLOT, watch: 3, listen: null, outcome: 'removed', code: null });
	}
});

test('an unlink while a sync runs deletes what that sync made, and a new link of the slot keeps nothing of it', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	h.lists.holdSyncs = true;
	h.trapTimers.fire(10000);
	await h.game._internal.idle();
	await h.game.unlink(key, OWNER);
	h.clock += MIN_MS;
	await h.game.link({ watchId: 0, slot: SLOT, userId: OWNER, by: OWNER });
	await waitFor(() => row(h, key).inventoryKnown, 'the new link');
	h.lists.removeAnswer = (req) => ({ watch: req.have.watch && req.have.watch.id ? 'kept' : 'forgotten', listen: null, error: 'HTTP_503' });
	h.lists.held.shift()();
	await h.game._internal.listsIdle();
	assert.ok(h.lists.removes.some((r) => r.have.watch && r.have.watch.id === '9001'), JSON.stringify(h.lists.removes));
	assert.strictEqual(h.store.bindings.get(key).plexLists, null, 'the new binding holds none of it, a delete Plex refused included');
	assert.ok(h.logger.lines.some((l) => l.level === 'warn' && l.text === `Plex Media: ZackPlex Watch of ${SLOT} could not be deleted; it stays in Plex.`));
	assert.deepStrictEqual(listsEvents(h).at(-1).outcome, 'removed');
});

test('the switch turned on again clears a stored OWN_CHECK, so the next sync may make that playlist again', async (t) => {
	const { h, key } = await listsSetup(t);
	h.store.bindings.patch(key, {
		switches: { playlists: false },
		plexLists: { watch: { id: null, count: 0, title: null, triedAt: null, ownCheck: true }, listen: null, skip: [], at: null, error: null, failures: 0, removing: false },
	});
	await turnOn(h, key);
	await syncSoon(h);
	assert.deepStrictEqual(lastSync(h).have.watch, { id: null, count: 0, title: null, triedAt: h.clock, ownCheck: false });
});

test('a list the removal forgot (renamed, or an OWN_CHECK one) is dropped, and the next start removes nothing', async (t) => {
	for (const watch of [{ id: '9001', count: 3, title: 'ZackPlex Watch', triedAt: null, ownCheck: false }, { id: null, count: 0, title: null, triedAt: null, ownCheck: true }]) {
		const { h, key } = await listsSetup(t);
		await turnOn(h, key);
		h.store.bindings.patch(key, { plexLists: { watch, listen: null, skip: [], at: h.clock, error: null, failures: 0, removing: false } });
		h.lists.removeAnswer = () => ({ watch: 'forgotten', listen: null, error: null });
		await h.game.setSwitch(key, 'playlists', 'off');
		await h.game._internal.listsIdle();
		assert.strictEqual(h.lists.removes.length, 1);
		assert.strictEqual(h.store.bindings.get(key).plexLists, null, JSON.stringify(watch));
		restart(h);
		await waitFor(() => row(h, key).inventoryKnown, 'the new game');
		await h.game._internal.listsIdle();
		assert.strictEqual(h.lists.removes.length, 1, 'nothing to remove at the start');
	}
});

test('a removal that fails stays marked and runs again at an already off answer and at the next start, a stale slot\'s too, never at another switch', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	h.lists.removeAnswer = () => ({ watch: 'kept', listen: null, error: 'TIMEOUT' });
	await h.game.setSwitch(key, 'playlists', 'off');
	await h.game._internal.listsIdle();
	assert.strictEqual(h.store.bindings.get(key).plexLists.removing, true);
	assert.strictEqual((await h.game.setSwitch(key, 'playlists', 'off')).message, '`playlists` is already off for `ZackPlex`.');
	await h.game._internal.listsIdle();
	assert.strictEqual(h.lists.removes.length, 2, 'again at the already off answer');
	await h.game.setSwitch(key, 'intro', 'on');
	await h.game._internal.listsIdle();
	assert.strictEqual(h.lists.removes.length, 2, 'not at another switch');
	h.store.bindings.patch(key, { state: 'stale', stateDetail: { reason: 'stale', errors: [], at: h.clock, fix: 'Retry.' } });
	h.lists.removeAnswer = null;
	restart(h);
	await waitFor(() => h.lists.removes.length === 3, 'again at the start');
	await h.game._internal.listsIdle();
	assert.strictEqual(h.store.bindings.get(key).plexLists, null);
});

test('no sync starts while a removal runs, and the removal answering after the switch came back on drops its list for the next sync to make again', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	h.lists.holdRemoves = true;
	await h.game.setSwitch(key, 'playlists', 'off');
	await h.game._internal.idle();
	assert.strictEqual(h.lists.removes.length, 1);
	h.lists.holdRemoves = false;
	await turnOn(h, key);
	assert.strictEqual(h.store.bindings.get(key).plexLists.removing, false);
	h.trapTimers.fire(10000);
	await h.game._internal.idle();
	assert.strictEqual(h.lists.syncs.length, 1, 'no sync while the removal runs');
	assert.deepStrictEqual(listsTimers(h), [180000], 'it waits its turn');
	h.lists.heldRemoves.shift()({ watch: 'deleted', listen: 'deleted', error: null });
	await h.game._internal.listsIdle();
	const dropped = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([dropped.watch, dropped.removing], [null, false]);
	h.lists.answer = () => ({ watch: { ...NONE, id: '9002', count: 3, title: 'ZackPlex Watch', writes: 1 }, listen: { ...NONE }, skip: [] });
	await syncLater(h);
	const stored = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([stored.watch.id, stored.removing], ['9002', false]);
});

test('a removal waiting for a sync deletes nothing once the switch came back on meanwhile', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	h.lists.holdSyncs = true;
	await h.game.creditManual(key, HALLOWEEN.key);
	h.trapTimers.fire(180000);
	await h.game._internal.idle();
	assert.strictEqual((await h.game.setSwitch(key, 'playlists', 'off')).message, OFF);
	await turnOn(h, key);
	h.lists.held.shift()();
	await h.game._internal.listsIdle();
	assert.deepStrictEqual(h.lists.removes, []);
	const stored = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([stored.watch.id, stored.removing], ['9001', false]);
});

test('a switch off while a sync that drops every list runs leaves no removal mark behind', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	h.lists.holdSyncs = true;
	h.lists.answer = () => ({ watch: { ...NONE }, listen: { ...NONE }, skip: [] });
	await h.game.creditManual(key, HALLOWEEN.key);
	h.trapTimers.fire(180000);
	await h.game._internal.idle();
	assert.strictEqual(h.lists.syncs.length, 2);
	assert.strictEqual((await h.game.setSwitch(key, 'playlists', 'off')).message, OFF);
	await h.game._internal.idle();
	h.lists.held.shift()();
	await h.game._internal.listsIdle();
	assert.strictEqual(h.store.bindings.get(key).plexLists, null);
	assert.strictEqual(row(h, key).plexLists, null);
});

test('a removal mark that holds no list is cleared at the next start and at an already off answer', async (t) => {
	const mark = { watch: null, listen: null, skip: [], at: null, error: null, failures: 0, removing: true };
	{
		const { h, key } = await listsSetup(t);
		h.store.bindings.patch(key, { plexLists: mark });
		assert.strictEqual(row(h, key).plexLists.removing, true);
		restart(h);
		await waitFor(() => row(h, key).inventoryKnown, 'the new game');
		await h.game._internal.listsIdle();
		assert.strictEqual(h.store.bindings.get(key).plexLists, null);
		assert.strictEqual(row(h, key).plexLists, null);
	}
	{
		const { h, key } = await listsSetup(t);
		h.store.bindings.patch(key, { plexLists: mark });
		assert.strictEqual((await h.game.setSwitch(key, 'playlists', 'off')).message, '`playlists` is already off for `ZackPlex`.');
		assert.strictEqual(h.store.bindings.get(key).plexLists, null);
		assert.deepStrictEqual(h.lists.removes, []);
	}
});

test('a slot of the same name in any case on another watch cannot turn its playlists on, and every sync and removal hands the module the ids the other slots store', async (t) => {
	const { h, key } = await listsSetup(t, { room: TWO_ROOM, server: TWO_SLOTS });
	await turnOn(h, key);
	await syncSoon(h);
	const two = await linkSlot(h, { slot: 'ZackTwo' });
	assert.ok((await h.game.setSwitch(two, 'playlists', 'on')).ok);
	await syncSoon(h);
	assert.deepStrictEqual([lastSync(h).slot, lastSync(h).others], ['ZackTwo', ['9001']]);
	await h.game.creditManual(key, HALLOWEEN.key);
	await syncLater(h);
	assert.deepStrictEqual([lastSync(h).slot, lastSync(h).others], [SLOT, ['9002']]);

	// Watch #1's room, on another seed, spells the slot in lower case; linked before the room is read.
	const second = await startApMediaServer({
		seedName: 'Seed_TWO', slots: [{ name: 'zackplex', game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }],
		slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START },
	});
	t.after(() => second.close());
	h.monitor.set(1, { target: second.target });
	const room = h.monitor.room;
	h.monitor.room = { known: false };
	const linked = await h.game.link({ watchId: 1, slot: 'zackplex', userId: OWNER, by: OWNER });
	await waitFor(() => row(h, linked.binding.key).inventoryKnown, 'zackplex on watch #1');
	h.monitor.room = room;
	const syncs = h.lists.syncs.length;
	assert.deepStrictEqual(await h.game.setSwitch(linked.binding.key, 'playlists', 'on'), { ok: false, message: SAME_NAME });
	assert.deepStrictEqual(h.store.bindings.get(linked.binding.key).switches, {});
	assert.deepStrictEqual(listsTimers(h), []);
	await syncSoon(h);
	assert.strictEqual(h.lists.syncs.length, syncs, 'nothing requested');

	await h.game.setSwitch(two, 'playlists', 'off');
	await h.game._internal.listsIdle();
	assert.deepStrictEqual([h.lists.removes.at(-1).slot, h.lists.removes.at(-1).others], ['ZackTwo', ['9001']]);
	h.lists.removeAnswer = () => ({ watch: 'kept', listen: null, error: 'TIMEOUT' });
	await h.game.setSwitch(key, 'playlists', 'off');
	await h.game._internal.listsIdle();
	assert.deepStrictEqual(await h.game.setSwitch(linked.binding.key, 'playlists', 'on'), { ok: false, message: SAME_NAME_DELETING }, 'switched off, its playlist still in Plex');
	h.lists.removeAnswer = null;
	assert.strictEqual((await h.game.setSwitch(key, 'playlists', 'off')).message, '`playlists` is already off for `ZackPlex`.');
	await h.game._internal.listsIdle();
	assert.strictEqual(h.store.bindings.get(key).plexLists, null, 'the off there tried again');
	assert.strictEqual((await h.game.setSwitch(linked.binding.key, 'playlists', 'on')).ok, true, 'once the first holds none');
});

test('a relink whose kept record has the playlists switch on keeps it off while a slot of the same name on another watch has them, and its restored line says so', async (t) => {
	const twinOn = '`ZackPlex` on watch #0 has Plex playlists on already, under the same names';
	const twinDeleting = '`ZackPlex` on watch #0 still has Plex playlists the bot made under the same names, waiting to be deleted';
	// other: what the slot of the same name on watch #0 has at the relink; never: the kept record's switch was never on.
	for (const other of ['off', 'on', 'deleting', 'never']) {
		const { h, key } = await listsSetup(t);
		// Watch #1's room, on another seed, has a Plex Media slot of the same name.
		const second = await startApMediaServer({
			seedName: 'Seed_TWO', slots: [{ name: SLOT, game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }],
			slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START },
		});
		t.after(() => second.close());
		h.monitor.set(1, { target: second.target });
		const linkTwin = async () => {
			const linked = await h.game.link({ watchId: 1, slot: SLOT, userId: OWNER, by: OWNER });
			assert.ok(linked.ok, linked.message);
			await waitFor(() => row(h, linked.binding.key).inventoryKnown, 'ZackPlex on watch #1');
			await h.game._internal.listsIdle();
			return linked.binding.key;
		};
		const twin = await linkTwin();
		if (other !== 'never') {
			await turnOn(h, twin);
			await syncSoon(h);
		}
		// Something to keep, so the unlink keeps the record, switches and all.
		h.store.bindings.patch(twin, { holdMs: 15 * MIN_MS });
		assert.ok((await h.game.unlink(twin, OWNER, { keep: true })).ok);
		await h.game._internal.listsIdle();
		if (other !== 'off') {
			await turnOn(h, key);
			await syncSoon(h);
		}
		if (other === 'deleting') {
			h.lists.removeAnswer = () => ({ watch: 'kept', listen: null, error: 'TIMEOUT' });
			await h.game.setSwitch(key, 'playlists', 'off');
			await h.game._internal.listsIdle();
		}
		await settledPosts(h);
		await linkTwin();
		const why = { off: '', on: ` Its Plex playlists stay off: ${twinOn}.`, deleting: ` Its Plex playlists stay off: ${twinDeleting}.`, never: '' }[other];
		assert.deepStrictEqual(await settledPosts(h), [`${RECYCLE} \`${SLOT}\` picked up its progress from before its unlink.${why}`], other);
		assert.strictEqual(h.store.bindings.get(twin).switches.playlists, { off: true, on: false, deleting: false, never: undefined }[other], other);
		await syncSoon(h);
		await syncLater(h);
		assert.strictEqual(!!h.store.bindings.get(twin).plexLists, other === 'off', `${other}: a sync for the relink`);
	}
});

test('a stale slot whose retry adopts a seed with such a record says on its green line that its playlists stay off', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	h.store.bindings.patch(key, { holdMs: 15 * MIN_MS });
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	await h.game._internal.listsIdle();
	// The slot is linked again on the room's other seed, while a slot of the same name on watch #1 turns its playlists on.
	const other = await startApMediaServer({ seedName: 'Seed_OTHER', slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START } });
	t.after(() => other.close());
	const home = h.monitor.getWatch(0).target;
	h.monitor.put(0, { target: other.target }, 'repointed');
	assert.ok((await h.game.link({ watchId: 0, slot: SLOT, userId: OWNER, by: OWNER })).ok);
	await waitFor(() => row(h, key).seedName === 'Seed_OTHER' && row(h, key).inventoryKnown, 'the link on Seed_OTHER');
	const second = await startApMediaServer({
		seedName: 'Seed_TWO', slots: [{ name: SLOT, game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }],
		slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START },
	});
	t.after(() => second.close());
	h.monitor.set(1, { target: second.target });
	const linked = await h.game.link({ watchId: 1, slot: SLOT, userId: OWNER, by: OWNER });
	await waitFor(() => row(h, linked.binding.key).inventoryKnown, 'ZackPlex on watch #1');
	await turnOn(h, linked.binding.key);
	await syncSoon(h);
	h.monitor.put(0, { target: home }, 'repointed');
	await waitFor(() => row(h, key).state === 'stale', 'the stale state');
	await settledPosts(h);
	assert.ok((await h.game.retry(key)).ok);
	await waitFor(() => row(h, key).seedName === SEED && row(h, key).inventoryKnown, 'the adopting retry');
	await h.game._internal.listsIdle();
	assert.deepStrictEqual(await settledPosts(h), [`${GREEN} \`${SLOT}\` is connected again, on the room's new seed: the old seed's progress does not carry over, and what was kept from an unlink on this seed came back. Its Plex playlists stay off: \`${SLOT}\` on watch #1 has Plex playlists on already, under the same names.`]);
	assert.strictEqual(h.store.bindings.get(key).switches.playlists, false);
});

test('a sync cut off by a stop of the bot hands the next game\'s sync the list\'s triedAt', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	h.lists.holdSyncs = true;
	h.trapTimers.fire(10000);
	await h.game._internal.idle();
	const triedAt = h.store.bindings.get(key).plexLists.watch.triedAt;
	assert.strictEqual(triedAt, h.clock);
	h.lists.holdSyncs = false;
	restart(h);
	await waitFor(() => row(h, key).inventoryKnown, 'the new game');
	await h.game.creditManual(key, HALLOWEEN.key);
	h.clock += 3 * MIN_MS;
	await syncLater(h);
	assert.strictEqual(lastSync(h).have.watch.triedAt, triedAt);
});

test('the full RoomUpdate a real collect sends after its new ids starts no sync', async (t) => {
	const { h, key } = await listsSetup(t);
	await turnOn(h, key);
	await syncSoon(h);
	await elsewhere(h, key, [loc(47)]);
	await syncLater(h);
	assert.deepStrictEqual(listsTimers(h), []);
	h.server.sendPacket({ cmd: 'RoomUpdate', checked_locations: [...h.server.checkedOf(1)] }, { slot: 1 });
	await new Promise((resolve) => setTimeout(resolve, 40));
	await h.game._internal.idle();
	assert.deepStrictEqual(listsTimers(h), []);
});

// --- the merge gate: the default factory over the real sync module -------------------------------

const REAL = path.join(__dirname, '..', 'helpers', 'apMediaPlexLists.js');

test('the game\'s default factory writes the Watch playlist through the real sync module with homeOwnerToken alone', { skip: !fs.existsSync(REAL) && 'helpers/apMediaPlexLists.js is W3-B\'s and not here yet' }, async (t) => {
	const { createPms } = require('../helpers/apMediaPlex.js');
	const calls = [];
	const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
	const fetchImpl = async (url, init = {}) => {
		const u = new URL(url);
		if (u.hostname !== 'pms.test') throw new Error(`no network: ${u.hostname}`);
		const method = (init.method || 'GET').toUpperCase();
		calls.push({ method, url: String(url), headers: { ...(init.headers || {}) } });
		if (method === 'GET' && u.pathname === '/identity') return json({ MediaContainer: { machineIdentifier: 'machine-test' } });
		if (method === 'POST' && u.pathname === '/playlists') return json({ MediaContainer: { Metadata: [{ ratingKey: '9001' }] } });
		if (method === 'PUT' && u.pathname === '/playlists/9001/items') return json({});
		if (method === 'GET' && u.pathname === '/playlists/9001') {
			return json({ MediaContainer: { Metadata: [{ ratingKey: '9001', title: 'ZackPlex Watch', playlistType: 'video', smart: false }] } });
		}
		if (method === 'GET' && u.pathname === '/playlists/9001/items') {
			return json({ MediaContainer: { size: 3, totalSize: 3, Metadata: [2001, 2002, 2003].map((rk, i) => ({ ratingKey: String(rk), playlistItemID: i + 1 })) } });
		}
		return json({ MediaContainer: {} });
	};
	const pms = createPms({ loadConfig: () => ({ hostname: 'pms.test', port: 32400, token: 'BOT-TOKEN-test-0001', homeOwnerToken: OWNER_TOKEN }), fetchImpl });
	const trapTimers = handTimers();
	const logger = quietLogger();
	const h = await setup(t, { game: { pms, plexConfig: { homeOwnerToken: OWNER_TOKEN }, trapTimers, logger } });
	const key = await linkSlot(h);
	await turnOn(h, key);
	trapTimers.fire(10000);
	await h.game._internal.listsIdle();
	const posts = calls.filter((c) => c.method === 'POST' && new URL(c.url).pathname === '/playlists');
	assert.strictEqual(posts.length, 1, JSON.stringify(calls.map((c) => `${c.method} ${c.url}`)));
	const query = new URL(posts[0].url).searchParams;
	assert.strictEqual(query.get('type'), 'video');
	assert.strictEqual(query.get('smart'), '0');
	assert.ok(query.get('uri').startsWith('server://machine-test/'), query.get('uri'));
	assert.strictEqual(posts[0].headers['X-Plex-Token'], OWNER_TOKEN);
	const stored = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([stored.watch.id, stored.error, stored.skip], ['9001', null, []]);
	for (const c of calls) {
		assert.strictEqual(new URL(c.url).hostname, 'pms.test');
		assert.ok(!JSON.stringify(c.headers).includes('BOT-TOKEN-'), `${c.method} ${c.url}`);
	}
	await h.game._internal.flushAll();
	const seen = JSON.stringify([h.discord.posts, logger.lines, h.events, h.game.status(key)]);
	assert.ok(!seen.includes('OWNER-TOKEN-'));
});

/**
 * A Plex server in memory on pms.test that records each request as `<method> <path>` with the
 * ratingKeys of its uri. A playlist holds only the ratingKeys in `known` (PMS drops a missing title
 * from a create or a PUT without an error), and `hold(method, path, answer, call)` may answer a
 * request itself. A playlist's addedAt is the time `clock` (set by realLists) gives at its create.
 */
function fakePlex({ known = null, hold = null } = {}) {
	const calls = [];
	const lists = new Map();
	let nextId = 9001;
	let nextItem = 1;
	const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
	const empty = (status) => new Response(null, { status });
	const page = (rows) => json({ MediaContainer: { size: rows.length, totalSize: rows.length, Metadata: rows } });
	const uriKeys = (uri) => {
		const m = /\/library\/metadata\/([\d,]+)$/.exec(String(uri || ''));
		return m ? m[1].split(',').map(Number) : [];
	};
	const keysOf = (uri) => uriKeys(uri).filter((rk) => !known || known.has(rk));
	const row = (id, pl) => ({ ratingKey: id, title: pl.title, playlistType: pl.type, smart: false, addedAt: pl.addedAt, leafCount: pl.items.length });
	function answer(method, u) {
		const p = u.pathname;
		const q = u.searchParams;
		let m;
		if (p === '/identity') return json({ MediaContainer: { machineIdentifier: 'machine-test' } });
		if (p === '/playlists' && method === 'GET') return page([...lists].filter(([, pl]) => pl.type === q.get('playlistType')).map(([id, pl]) => row(id, pl)));
		if (p === '/playlists' && method === 'POST') {
			const id = String(nextId++);
			const addedAt = fake.clock ? Math.floor(fake.clock() / 1000) : 0;
			lists.set(id, { title: q.get('title'), type: q.get('type'), addedAt, items: keysOf(q.get('uri')).map((rk) => ({ rk, item: nextItem++ })) });
			return json({ MediaContainer: { size: 1, Metadata: [{ ratingKey: id }] } });
		}
		if ((m = /^\/playlists\/(\d+)$/.exec(p))) {
			if (!lists.has(m[1])) return empty(404);
			if (method === 'DELETE') {
				lists.delete(m[1]);
				return empty(200);
			}
			return json({ MediaContainer: { size: 1, Metadata: [row(m[1], lists.get(m[1]))] } });
		}
		if ((m = /^\/playlists\/(\d+)\/items$/.exec(p))) {
			const pl = lists.get(m[1]);
			if (!pl) return empty(404);
			if (method === 'GET') return page(pl.items.map((x) => ({ ratingKey: String(x.rk), playlistItemID: x.item })));
			if (method === 'DELETE') pl.items = [];
			if (method === 'PUT') for (const rk of keysOf(q.get('uri'))) pl.items.push({ rk, item: nextItem++ });
			return json({ MediaContainer: { size: 0 } });
		}
		if ((m = /^\/playlists\/(\d+)\/items\/(\d+)$/.exec(p)) && method === 'DELETE') {
			const pl = lists.get(m[1]);
			const at = pl ? pl.items.findIndex((x) => x.item === Number(m[2])) : -1;
			if (at < 0) return empty(404);
			pl.items.splice(at, 1);
			return empty(200);
		}
		return method === 'GET' ? json({ MediaContainer: {} }) : empty(404);
	}
	async function fetchImpl(url, init = {}) {
		const u = new URL(url);
		if (u.hostname !== 'pms.test') throw new Error(`no network: ${u.hostname}`);
		const method = (init.method || 'GET').toUpperCase();
		const call = { method, path: u.pathname, keys: uriKeys(u.searchParams.get('uri')), status: null };
		calls.push(call);
		const r = (hold && (await hold(method, u.pathname, () => answer(method, u), call))) || answer(method, u);
		call.status = r.status;
		return r;
	}
	const fake = { calls, lists, fetchImpl, clock: null, shown: (from = 0) => calls.slice(from).map((c) => `${c.method} ${c.path} ${c.status}`) };
	return fake;
}

/** h over the real sync module and `plex`, the owner's slot linked; with `on`, its playlists on and synced once. */
async function realLists(t, plex, { sd, server, on = true } = {}) {
	const { createPms } = require('../helpers/apMediaPlex.js');
	const pms = createPms({ loadConfig: () => ({ hostname: 'pms.test', port: 32400, token: 'BOT-TOKEN-test-0001', homeOwnerToken: OWNER_TOKEN }), fetchImpl: plex.fetchImpl });
	const trapTimers = handTimers();
	const h = await setup(t, { sd, server, game: { pms, plexConfig: { homeOwnerToken: OWNER_TOKEN }, trapTimers, logger: quietLogger() } });
	h.trapTimers = trapTimers;
	plex.clock = () => h.clock;
	const key = await linkSlot(h);
	if (on) {
		await turnOn(h, key);
		await syncSoon(h);
	}
	return { h, key };
}

test('a list whose open titles Plex holds none of stores no triedAt and makes no 10-second sync, and status counts its titles as refused', { skip: !fs.existsSync(REAL) && 'helpers/apMediaPlexLists.js is W3-B\'s and not here yet' }, async (t) => {
	const plex = fakePlex({ known: new Set([2001]) });
	const { h, key } = await realLists(t, plex);
	const made = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([made.watch.id, made.watch.count, made.skip], ['9001', 1, [2002, 2003]]);
	await h.game.creditManual(key, MATRIX_KEY);
	assert.deepStrictEqual(row(h, key).plexLists.refused, { watch: 0, listen: 0 }, 'its playlist still stored until the sync');
	let from = plex.calls.length;
	await syncLater(h);
	assert.deepStrictEqual(plex.shown(from), ['GET /playlists/9001 200', 'DELETE /playlists/9001 200'], 'the playlist goes with its last held title');
	assert.deepStrictEqual(listsTimers(h), [], 'no 10-second sync');
	const patches = [];
	const patch = h.store.bindings.patch;
	h.store.bindings.patch = (k, fields) => {
		if (fields && 'plexLists' in fields) patches.push(fields.plexLists && fields.plexLists.watch);
		return patch.call(h.store.bindings, k, fields);
	};
	t.after(() => { h.store.bindings.patch = patch; });
	await h.game.creditManual(key, HALLOWEEN.key, { atMs: '16m' });
	from = plex.calls.length;
	await syncLater(h);
	assert.deepStrictEqual(plex.shown(from), [], 'no listing to adopt from');
	assert.ok(patches.every((watch) => !watch || !watch.triedAt), JSON.stringify(patches));
	const r = row(h, key).plexLists;
	assert.deepStrictEqual([r.watch, r.refused], [null, { watch: 2, listen: 0 }]);
	await receive(h, key, unit(10));
	assert.deepStrictEqual(row(h, key).plexLists.refused, { watch: 0, listen: 0 }, 'an open title Plex may hold: the next sync makes the playlist');
});

test('a switch off while a sync refills the playlist waits for that sync, so nothing asks for the playlist after its delete', { skip: !fs.existsSync(REAL) && 'helpers/apMediaPlexLists.js is W3-B\'s and not here yet' }, async (t) => {
	let raced = false;
	let off = null;
	const plex = fakePlex({
		async hold(method, p, answer) {
			if (raced || method !== 'GET' || p !== '/playlists/9001/items' || !off) return null;
			raced = true;
			const diff = answer();
			off.message = (await off.turn()).message;
			// A removal that does not wait deletes the playlist here, before the refill's writes.
			for (let i = 0; i < 20 && plex.lists.has('9001'); i++) await new Promise((resolve) => setTimeout(resolve, 10));
			return diff;
		},
	});
	const { h, key } = await realLists(t, plex);
	await receive(h, key, unit(10));
	off = { turn: () => h.game.setSwitch(key, 'playlists', 'off'), message: null };
	const from = plex.calls.length;
	await syncLater(h);
	await h.game._internal.listsIdle();
	assert.strictEqual(off.message, OFF);
	const calls = plex.shown(from);
	const deleted = calls.indexOf('DELETE /playlists/9001 200');
	assert.ok(deleted > 0, calls.join(' | '));
	assert.deepStrictEqual(calls.slice(deleted + 1).filter((c) => c.includes('/playlists/9001')), [], calls.join(' | '));
	assert.ok(!calls.some((c) => c.endsWith(' 404')), calls.join(' | '));
	assert.deepStrictEqual([h.store.bindings.get(key).plexLists, [...plex.lists.keys()]], [null, []]);
});

test('an unlink while a sync refills the playlist waits for that sync too, so its writes all land before the delete', { skip: !fs.existsSync(REAL) && 'helpers/apMediaPlexLists.js is W3-B\'s and not here yet' }, async (t) => {
	let unlinking = null;
	const plex = fakePlex({
		async hold(method, p, answer) {
			if (!unlinking || method !== 'GET' || p !== '/playlists/9001/items') return null;
			const go = unlinking;
			unlinking = null;
			const diff = answer();
			await go();
			for (let i = 0; i < 20 && plex.lists.has('9001'); i++) await new Promise((resolve) => setTimeout(resolve, 10));
			return diff;
		},
	});
	const { h, key } = await realLists(t, plex);
	await receive(h, key, unit(10));
	unlinking = () => h.game.unlink(key, OWNER);
	const from = plex.calls.length;
	await syncLater(h);
	await h.game._internal.listsIdle();
	const calls = plex.shown(from);
	const deleted = calls.indexOf('DELETE /playlists/9001 200');
	assert.ok(deleted > 0, calls.join(' | '));
	assert.ok(calls.slice(0, deleted).includes('DELETE /playlists/9001/items 200'), calls.join(' | '));
	assert.ok(!calls.slice(0, deleted).some((c) => c.endsWith(' 404')), calls.join(' | '));
	assert.deepStrictEqual([h.store.bindings.get(key), [...plex.lists.keys()]], [null, []]);
});

// --- across the lanes: the owner's slash commands, the game and the real sync module ----------------

const withReal = { skip: !fs.existsSync(REAL) && 'helpers/apMediaPlexLists.js is W3-B\'s and not here yet' };
const GUILD = '300000000000000001';

/**
 * The owner's slash /apmedia through the real commands/apmedia.js over h's game, with the gates of
 * config/config.js set for the test and put back after it; answers the reply's text.
 */
function ownerSlash(t, h) {
	const saved = { apMediaEnabled: config.apMediaEnabled, archipelagoEnabled: config.archipelagoEnabled, ownerId: config.ownerId };
	Object.assign(config, { apMediaEnabled: true, archipelagoEnabled: true, ownerId: OWNER });
	const restore = apmedia._internal.use({ game: h.game, monitor: h.monitor });
	t.after(() => {
		restore();
		Object.assign(config, saved);
	});
	const user = { id: OWNER, username: 'Owner' };
	return async (sub, values = {}) => {
		const replies = [];
		const sent = (p) => {
			replies.push(p.content);
			return { payload: p, async edit() { return this; } };
		};
		const interaction = {
			commandName: 'apmedia',
			user,
			member: { id: OWNER, user },
			guild: { id: GUILD },
			guildId: GUILD,
			client: {},
			channel: { id: CHANNEL, name: 'media', async send(p) { return sent(p); } },
			options: {
				data: [],
				getSubcommand: () => sub,
				get: (name) => (values[name] === undefined ? null : { name, value: values[name] }),
				getUser: () => null,
				getAttachment: () => null,
			},
			async editReply(p) { return sent(p); },
			async followUp(p) { return sent(p); },
		};
		const query = slashRegistry.buildQueryString(interaction, apmedia.command.slash);
		await apmedia.command.process({ config: { commandPrefix: '!' } }, null, adaptInteraction(interaction, query), query);
		assert.ok(replies.length, `a reply to ${sub}`);
		return replies.join('\n');
	};
}

const playlistsLine = (text) => text.split('\n').find((line) => line.startsWith('> Plex playlists:')) || null;
const itemsOf = (plex, id) => plex.lists.get(id).items.map((x) => x.rk);

// The bug: two bindings of one slot name on two watches could both turn their playlists on, and a
// sync of one adopted, rewrote or deleted the other's playlists, which carry the same names.
test('the same slot name on another watch is refused playlists on through /apmedia switch, and Plex gets no request for it', withReal, async (t) => {
	const plex = fakePlex();
	const { h } = await realLists(t, plex);
	const slash = ownerSlash(t, h);
	// Watch #1's room, on another seed, has a Plex Media slot of the same name.
	const second = await startApMediaServer({
		seedName: 'Seed_TWO', slots: [{ name: SLOT, game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }],
		slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START },
	});
	t.after(() => second.close());
	h.monitor.set(1, { target: second.target });
	const linked = await h.game.link({ watchId: 1, slot: SLOT, userId: OWNER, by: OWNER });
	assert.ok(linked.ok, linked.message);
	const twin = linked.binding.key;
	await waitFor(() => row(h, twin).inventoryKnown, 'ZackPlex on watch #1');
	await h.game._internal.idle();
	const from = plex.calls.length;
	assert.strictEqual(await slash('switch', { name: 'playlists', on: true, slot: twin }), SAME_NAME);
	assert.deepStrictEqual(h.store.bindings.get(twin).switches, {});
	await h.game.creditManual(twin, HALLOWEEN.key);
	await syncSoon(h);
	await syncLater(h);
	assert.deepStrictEqual(plex.shown(from), [], 'nothing asked of Plex for it');
	assert.deepStrictEqual([...plex.lists.keys()], ['9001']);
	assert.deepStrictEqual(itemsOf(plex, '9001'), [2001, 2002, 2003], 'the first binding\'s playlist as its sync left it');
	assert.strictEqual(playlistsLine(await slash('status', { slot: twin })), null);
});

// The bug: once Plex held none of a list's open titles, the playlist's delete armed a 10-second sync,
// every later change wrote a triedAt and listed the owner's playlists, and /apmedia status said
// nothing was open while three titles were.
test('a Plex that keeps none of the open titles: after the drop no 10-second sync, no triedAt and no listing at later changes, and /apmedia status counts them as refused', withReal, async (t) => {
	const plex = fakePlex({ known: new Set() });
	const { h, key } = await realLists(t, plex);
	const slash = ownerSlash(t, h);
	const made = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([made.watch.id, made.watch.count, made.skip], ['9001', 0, [2001, 2002, 2003]]);
	assert.strictEqual(playlistsLine(await slash('status')), `> Plex playlists: \`ZackPlex Watch\` (0 titles), updated <t:${Math.floor(made.at / 1000)}:R>. No music is open, so there is no \`ZackPlex Listen\` right now.`);
	await h.game.creditManual(key, MATRIX_KEY, { atMs: '16m' });
	let from = plex.calls.length;
	await syncLater(h);
	assert.deepStrictEqual(plex.shown(from), ['GET /playlists/9001 200', 'DELETE /playlists/9001 200'], 'the empty playlist goes');
	assert.deepStrictEqual(listsTimers(h), [], 'no 10-second sync');
	const tried = [];
	const patch = h.store.bindings.patch;
	h.store.bindings.patch = (k, fields) => {
		if (fields && fields.plexLists) tried.push(...['watch', 'listen'].filter((list) => fields.plexLists[list] && fields.plexLists[list].triedAt));
		return patch.call(h.store.bindings, k, fields);
	};
	t.after(() => { h.store.bindings.patch = patch; });
	for (const title of [HALLOWEEN.key, 'movie|rk:2003']) {
		await h.game.creditManual(key, title, { atMs: '16m' });
		from = plex.calls.length;
		await syncLater(h);
		assert.deepStrictEqual(plex.shown(from), [], `no listing to adopt from after ${title}`);
	}
	assert.deepStrictEqual(tried, [], 'no triedAt written');
	assert.strictEqual(playlistsLine(await slash('status')), '> Plex playlists: Plex holds none of the 3 open titles, so there is no `ZackPlex Watch` right now. No music is open, so there is no `ZackPlex Listen` right now.');
});

// The bug: a switch off during a refill deleted the playlist between the refill's read and its clear;
// the clear's 404 turned the one-by-one path on for the life of the process, the refill sent its
// item DELETEs and PUTs to a playlist that was gone, and every later refill went item by item.
test('/apmedia switch playlists off while a sync refills the playlist: the delete waits for the refill, and the refill after the switch comes back on still clears in one request', withReal, async (t) => {
	let slash = null;
	let off = null;
	const plex = fakePlex({
		async hold(method, p, answer) {
			if (!off || method !== 'GET' || p !== '/playlists/9001/items') return null;
			const asked = off;
			off = null;
			const diff = answer();
			asked.reply = await slash('switch', { name: 'playlists', on: false });
			// A delete that does not wait for the refill lands here, before the clear.
			for (let i = 0; i < 20 && plex.lists.has('9001'); i++) await new Promise((resolve) => setTimeout(resolve, 10));
			return diff;
		},
	});
	const { h, key } = await realLists(t, plex);
	slash = ownerSlash(t, h);
	await receive(h, key, unit(10));
	const asked = { reply: null };
	off = asked;
	let from = plex.calls.length;
	await syncLater(h);
	assert.strictEqual(asked.reply, OFF);
	assert.deepStrictEqual(plex.shown(from), [
		'GET /playlists/9001 200', 'GET /playlists/9001/items 200', 'DELETE /playlists/9001/items 200', 'PUT /playlists/9001/items 200',
		'GET /playlists/9001/items 200', 'GET /playlists/9001 200', 'DELETE /playlists/9001 200',
	]);
	assert.deepStrictEqual([h.store.bindings.get(key).plexLists, [...plex.lists.keys()]], [null, []]);

	assert.strictEqual(await slash('switch', { name: 'playlists', on: true }), ON);
	await syncSoon(h);
	assert.deepStrictEqual(itemsOf(plex, '9002'), [2001, 2002, 2003, 2004]);
	// Reordered in Plex, so the next sync refills it.
	plex.lists.get('9002').items.reverse();
	await elsewhere(h, key, [loc(48)]);
	from = plex.calls.length;
	await syncLater(h);
	assert.deepStrictEqual(plex.shown(from), [
		'GET /playlists/9002 200', 'GET /playlists/9002/items 200', 'DELETE /playlists/9002/items 200', 'PUT /playlists/9002/items 200', 'GET /playlists/9002/items 200',
	], 'one clear, and no DELETE per item');
	assert.deepStrictEqual(itemsOf(plex, '9002'), [2001, 2002, 2003, 2004]);
});

// The bug: a 404 on the clear read as a server without the clear for the life of the process, and a
// 404 on a PUT sent each key of its chunk again alone, so a playlist deleted in Plex during a refill
// cost one request per item and per key, and every later refill went item by item.
test('the playlist deleted in Plex while a sync refills it: a 404 on the clear or on a PUT reads it once, the list is made again 10 seconds on, and the next refill still clears in one request', withReal, async (t) => {
	let gone = null;
	const plex = fakePlex({
		async hold(method, p, answer) {
			if (!gone || method !== gone.method || p !== gone.path) return null;
			const { id, after } = gone;
			gone = null;
			const r = after ? answer() : null;
			plex.lists.delete(id);
			return r;
		},
	});
	const { h, key } = await realLists(t, plex);
	const forgotten = () => {
		const lists = h.store.bindings.get(key).plexLists;
		return [lists.watch, lists.error, listsTimers(h)];
	};
	await receive(h, key, unit(10));
	gone = { method: 'GET', path: '/playlists/9001/items', id: '9001', after: true };
	let from = plex.calls.length;
	await syncLater(h);
	assert.deepStrictEqual(plex.shown(from), ['GET /playlists/9001 200', 'GET /playlists/9001/items 200', 'DELETE /playlists/9001/items 404', 'GET /playlists/9001 404'], 'gone at the clear');
	assert.deepStrictEqual(forgotten(), [null, null, [10000]]);
	await syncSoon(h);
	assert.deepStrictEqual(itemsOf(plex, '9002'), [2001, 2002, 2003, 2004], 'made again');

	plex.lists.get('9002').items.reverse();
	gone = { method: 'PUT', path: '/playlists/9002/items', id: '9002', after: false };
	await elsewhere(h, key, [loc(48)]);
	from = plex.calls.length;
	await syncLater(h);
	assert.deepStrictEqual(plex.shown(from), ['GET /playlists/9002 200', 'GET /playlists/9002/items 200', 'DELETE /playlists/9002/items 200', 'PUT /playlists/9002/items 404', 'GET /playlists/9002 404'], 'one clear, then gone at the PUT');
	assert.deepStrictEqual(forgotten(), [null, null, [10000]]);
	await syncSoon(h);
	plex.lists.get('9003').items.reverse();
	await elsewhere(h, key, [loc(49)]);
	from = plex.calls.length;
	await syncLater(h);
	assert.deepStrictEqual(plex.shown(from), ['GET /playlists/9003 200', 'GET /playlists/9003/items 200', 'DELETE /playlists/9003/items 200', 'PUT /playlists/9003/items 200', 'GET /playlists/9003/items 200']);
	assert.deepStrictEqual(itemsOf(plex, '9003'), [2001, 2002, 2003, 2004]);
});

// The bug: a list that held only triedAt and lost its playlist during its sync was not made again,
// so until the slot's next change /apmedia status said nothing was open while titles were.
test('a list holding only triedAt whose playlist was deleted in Plex during its sync, adopted from a lost create or made with more than 100 titles, is made again 10 seconds on, and /apmedia status shows its open titles', withReal, async (t) => {
	const watchLine = (count, at) => `> Plex playlists: \`ZackPlex Watch\` (${count} titles), updated <t:${Math.floor(at / 1000)}:R>. No music is open, so there is no \`ZackPlex Listen\` right now.`;
	{
		let lose = true;
		let dropAtClear = false;
		const plex = fakePlex({
			async hold(method, p, answer) {
				if (lose && method === 'POST' && p === '/playlists') {
					lose = false;
					answer();
					throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
				}
				if (!dropAtClear || method !== 'DELETE' || p !== '/playlists/9001/items') return null;
				dropAtClear = false;
				plex.lists.delete('9001');
				return new Response(null, { status: 404 });
			},
		});
		const { h, key } = await realLists(t, plex);
		const slash = ownerSlash(t, h);
		const lost = h.store.bindings.get(key).plexLists;
		assert.deepStrictEqual([lost.watch.id, lost.watch.triedAt, lost.error, listsTimers(h)], [null, h.clock, 'TIMEOUT', [180000]], 'a failed create keeps its triedAt, and only the retry waits');
		assert.deepStrictEqual(itemsOf(plex, '9001'), [2001, 2002, 2003], 'the lost create reached Plex');
		await receive(h, key, unit(10));
		dropAtClear = true;
		h.clock += 3 * MIN_MS;
		const from = plex.calls.length;
		await syncLater(h);
		assert.deepStrictEqual(plex.shown(from), ['GET /playlists 200', 'GET /playlists/9001 200', 'GET /playlists/9001/items 200', 'DELETE /playlists/9001/items 404', 'GET /playlists/9001 404'], 'adopted, then gone at the clear');
		const forgot = h.store.bindings.get(key).plexLists;
		assert.deepStrictEqual([forgot.watch, forgot.error, listsTimers(h)], [null, null, [10000]]);
		h.clock += 10000;
		await syncSoon(h);
		assert.deepStrictEqual(itemsOf(plex, '9002'), [2001, 2002, 2003, 2004], 'made again');
		assert.strictEqual(playlistsLine(await slash('status')), watchLine(4, h.clock));
	}
	{
		const extra = Array.from({ length: 100 }, (_, i) => ({ rk: 3001 + i, w: loc(87 + i) }));
		const sd = slotData();
		// Opened with the Matrix, after the list's own titles: Watch holds 103.
		sd.entries.push(...extra.map((x, i) => ({ k: 'movie', id: `rk:${x.rk}`, rk: x.rk, t: `Extra ${i + 1}`, y: null, d: 600000, u: unit(7), s: 1, w: x.w, cp: [] })));
		let dropAtPut = true;
		const plex = fakePlex({
			async hold(method, p) {
				if (!dropAtPut || method !== 'PUT' || p !== '/playlists/9001/items') return null;
				dropAtPut = false;
				plex.lists.delete('9001');
				return new Response(null, { status: 404 });
			},
		});
		const { h, key } = await realLists(t, plex, { sd, server: { locations: { 1: [...ALL_LOCATIONS, ...extra.map((x) => x.w)] } }, on: false });
		const slash = ownerSlash(t, h);
		const from = plex.calls.length;
		await turnOn(h, key);
		await syncSoon(h);
		assert.deepStrictEqual(plex.shown(from), ['GET /playlists 200', 'GET /identity 200', 'POST /playlists 200', 'GET /playlists/9001 200', 'PUT /playlists/9001/items 404', 'GET /playlists/9001 404'], 'made, then gone at its first PUT');
		assert.deepStrictEqual(plex.calls.slice(from).map((c) => c.keys.length), [0, 0, 100, 0, 3, 0]);
		const forgot = h.store.bindings.get(key).plexLists;
		assert.deepStrictEqual([forgot.watch, forgot.error, listsTimers(h)], [null, null, [10000]]);
		h.clock += 10000;
		await syncSoon(h);
		assert.strictEqual(itemsOf(plex, '9002').length, 103, 'made again');
		assert.strictEqual(playlistsLine(await slash('status')), watchLine(103, h.clock));
	}
});

// The bug (the owner's ruling): any HTTP error on one key's own PUT put that key in skip, so a 5xx
// kept it out of the playlist for good.
test('a 5xx on one key\'s own PUT ends the sync with its code and skips nothing, and the retry 3 minutes on puts that key in', withReal, async (t) => {
	let refusing = false;
	const plex = fakePlex({
		async hold(method, p, answer, call) {
			if (!refusing || method !== 'PUT' || p !== '/playlists/9001/items') return null;
			// Plex refuses the chunk, then fails on one of its keys sent alone.
			if (call.keys.length > 1) return new Response(null, { status: 400 });
			if (call.keys[0] !== 2002) return null;
			refusing = false;
			return new Response(null, { status: 503 });
		},
	});
	const { h, key } = await realLists(t, plex);
	const slash = ownerSlash(t, h);
	const puts = (from) => plex.calls.slice(from).filter((c) => c.method === 'PUT').map((c) => c.keys);
	await receive(h, key, unit(10));
	refusing = true;
	let from = plex.calls.length;
	await syncLater(h);
	assert.deepStrictEqual(plex.shown(from), [
		'GET /playlists/9001 200', 'GET /playlists/9001/items 200', 'DELETE /playlists/9001/items 200',
		'PUT /playlists/9001/items 400', 'PUT /playlists/9001/items 200', 'PUT /playlists/9001/items 503',
	]);
	assert.deepStrictEqual(puts(from), [[2001, 2002, 2003, 2004], [2001], [2002]]);
	let stored = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([stored.watch.id, stored.error, stored.failures, stored.skip], ['9001', 'HTTP_503', 1, []]);
	assert.deepStrictEqual([listsTimers(h), row(h, key).plexLists.retrying], [[180000], true]);
	assert.strictEqual(playlistsLine(await slash('status')), '> Plex playlists: the last update failed (HTTP_503); the bot tries again within 3 minutes.');

	h.clock += 3 * MIN_MS;
	from = plex.calls.length;
	await syncLater(h);
	assert.deepStrictEqual(puts(from), [[2001, 2002, 2003, 2004]], 'the key goes again');
	assert.deepStrictEqual(itemsOf(plex, '9001'), [2001, 2002, 2003, 2004]);
	stored = h.store.bindings.get(key).plexLists;
	assert.deepStrictEqual([stored.error, stored.failures, stored.skip, stored.watch.count], [null, 0, [], 4]);
});
