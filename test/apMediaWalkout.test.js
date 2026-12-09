// DeathLink out from Plex: a walk-out (spec 07-wave4.md 7.1 steps 1-10).
//
// A list movie or episode, open and unfinished on a slot with DeathLink on, whose Plex session ends
// before the title does after 5 minutes of play, and is not picked up again within the seed's grace,
// sends one death. Plex's autoplay, a pause, a stop the bot made and a title finished meanwhile send
// none, and one walk-out arms one death per room. So do the final review's cases: an account link
// that changes in the grace, another copy of the title played in it, a restart while an end's
// markers are read, and a bot stop or pause noted for one session and met by another's end. A
// death's Plex stop that found nothing to act on before any stop went out, or a pause that found
// nothing, takes its note back, so that session's own end is the person's; a stop that went out
// keeps it.
//
// Harness: test/helpers/apMediaHarness.js with the LinkClient stand-in (sendDeath recorded, the time
// it would send returned) and hand trap timers for the grace. The first case and most of the final
// review's run the real watcher over the fake PMS's session rows; the rest hand the game the
// watcher's end info, as onEnd does. Emoji are built from code points, so the file stays ASCII.

const test = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/apMediaHarness.js');

const { setup, linkSlot, settledPosts, slotData, runtime, receive, unit, handTimers, waitFor, row, historyEvent, LinkClient, fakeRunner, fakePlexControl, plexRow, pollAt, MATRIX, SLOT, OWNER, FRIEND, ALL_LOCATIONS, START } = H;

const MIN = 60000;
const GRACE = 10 * MIN;
const MATRIX_MS = 8160000;
const MATRIX_KEY = 'movie|plex://movie/5d7768b2';
const DEATH = String.fromCodePoint(0x1f480);
const SENT = `${DEATH} \`${SLOT}\` walked out of **The Matrix (1999)** and sent a DeathLink.`;
const LINKED = { death_link: true };
const walkEvents = (h) => h.events.filter((e) => e.kind === 'apmedia-walkout');
const outcomes = (h) => walkEvents(h).map((e) => e.outcome);
const deathsOut = (h) => h.events.filter((e) => e.kind === 'apmedia-death' && e.direction === 'out');
const sent = (h, key) => runtime(h, key).client.deathsSent;

async function walkSetup(t, { sd = slotData(LINKED), options = {} } = {}) {
	const trapTimers = handTimers();
	const h = await setup(t, { sd, ...options, game: { Client: LinkClient, trapTimers, plexConfig: {}, ...(options.game || {}) } });
	h.trapTimers = trapTimers;
	const key = await linkSlot(h);
	await settledPosts(h);
	return { h, key };
}

// The end the watcher hands the game for one sitting.
function ended(h, over = {}) {
	const info = {
		accountId: 1, ratingKey: MATRIX.rk, type: 'movie', durationMs: MATRIX_MS, clientId: 'htpc-1', showKey: null, sessionId: 'sess-1',
		reachMs: 0.4 * MATRIX_MS, playedMs: 10 * MIN, state: 'playing', stillSince: null, stillMs: 0, stillLive: false, ...over,
	};
	return { ...info, firstAt: h.clock - info.playedMs, seen: h.clock - 15000, offsetMs: info.reachMs, endedAt: h.clock };
}

async function end(h, over = {}) {
	await h.game._internal.sessionEnded(ended(h, over));
	await h.game._internal.idle();
}

function started(h, over = {}) {
	h.game._internal.sessionStarted({ accountId: 1, ratingKey: MATRIX.rk, type: 'movie', clientId: 'htpc-1', showKey: null, sessionId: 'sess-2', offsetMs: 0, at: h.clock, ...over });
}

async function grace(h) {
	h.clock += GRACE;
	h.trapTimers.fire(GRACE);
	await h.game._internal.idle();
}

test('The Matrix stopped at 40% after 10 minutes of play and not picked up sends one death at the grace\'s end, nothing before', async (t) => {
	const { h, key } = await walkSetup(t);
	const reach = 0.4 * MATRIX_MS;
	for (let i = 0; i <= 20; i++) await pollAt(h, i * 30000, [plexRow({ offset: reach - 10 * MIN + i * 30000 })]);
	await settledPosts(h);
	await pollAt(h, 21 * 30000, []);
	assert.deepStrictEqual(walkEvents(h).map(({ slot, title, reachMs, durationMs, playedMs, outcome }) => ({ slot, title, reachMs, durationMs, playedMs, outcome })), [
		{ slot: SLOT, title: 'The Matrix (1999)', reachMs: reach, durationMs: MATRIX_MS, playedMs: 10 * MIN, outcome: 'armed' },
	]);
	assert.deepStrictEqual(h.trapTimers.delays().filter((ms) => ms === GRACE), [GRACE], 'the seed\'s grace, 10 minutes');
	assert.strictEqual(runtime(h, key).seen.get(MATRIX_KEY), h.start + 20 * 30000, 'its own last poll hit the entry, before the end');
	h.clock += GRACE - 1;
	await h.game._internal.idle();
	assert.deepStrictEqual(sent(h, key), []);
	assert.deepStrictEqual(await settledPosts(h), []);
	h.clock += 1;
	h.trapTimers.fire(GRACE);
	await h.game._internal.idle();
	assert.deepStrictEqual(sent(h, key).map((d) => d.cause), ['ZackPlex walked out of The Matrix (1999) at 54:24.']);
	assert.strictEqual(sent(h, key)[0].time, h.clock / 1000);
	assert.deepStrictEqual(await settledPosts(h), [SENT]);
	assert.deepStrictEqual(outcomes(h), ['armed', 'sent']);
	assert.deepStrictEqual(deathsOut(h).map(({ slot, from, outcome, what }) => ({ slot, from, outcome, what })), [{ slot: SLOT, from: null, outcome: 'sent', what: 'walkout' }]);
	assert.deepStrictEqual(h.game._internal.walkouts(), []);
});

test('a grace the YAML set is the timer\'s; picked up again on another player within it, nothing is sent', async (t) => {
	const { h, key } = await walkSetup(t, { sd: slotData({ death_link: true, death_link_grace: 3 }) });
	await end(h);
	assert.deepStrictEqual(h.trapTimers.delays().filter((ms) => ms === 3 * MIN), [3 * MIN]);
	h.clock += MIN;
	started(h, { clientId: 'tv-2' });
	assert.deepStrictEqual(h.game._internal.walkouts(), []);
	h.trapTimers.fire(3 * MIN);
	await h.game._internal.idle();
	assert.deepStrictEqual(sent(h, key), []);
	assert.deepStrictEqual(outcomes(h), ['armed', 'resumed']);
});

test('no walk-out at 90%, past an earlier credits marker, after 4 minutes of play, or paused when it vanished', async (t) => {
	const { h, key } = await walkSetup(t);
	await end(h, { reachMs: 0.9 * MATRIX_MS });
	h.pms.markerRows[MATRIX.rk] = [{ type: 'intro', startMs: 0, endMs: 60000, final: false }, { type: 'credits', startMs: 3200000, endMs: MATRIX_MS, final: true }];
	await end(h, { reachMs: 3200000 - 15000 });
	h.pms.markerRows[MATRIX.rk] = [];
	await end(h, { playedMs: 4 * MIN });
	await end(h, { state: 'paused', stillSince: h.clock - 10 * MIN - 15000, stillMs: 10 * MIN });
	await end(h, { state: 'paused', stillSince: h.clock - 15000, stillMs: 0 });
	assert.deepStrictEqual(outcomes(h), ['finished', 'finished', 'short', 'still', 'still'], 'a pause of one poll is still a pause');
	await grace(h);
	assert.deepStrictEqual(sent(h, key), []);
	await end(h, { reachMs: 0.89 * MATRIX_MS });
	assert.deepStrictEqual(outcomes(h).slice(-1), ['armed'], '89% plus a poll is short of 90%');
});

test('a stop the bot made ends nothing for 2 minutes; a stream the bot paused and the person stopped records the pause', async (t) => {
	const { h, key } = await walkSetup(t);
	h.game._internal.noteBotStop({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-1', clientId: 'htpc-1' });
	assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-1' }), true);
	await end(h);
	assert.deepStrictEqual(outcomes(h), ['bot']);
	assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-1' }), false, 'taken by the end it matched');
	h.game._internal.noteBotStop({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'other', clientId: 'tv-9' });
	await end(h, { sessionId: 'other', clientId: 'tv-9', stillLive: true });
	await end(h, { sessionId: 'sess-3' });
	assert.deepStrictEqual(outcomes(h), ['bot', 'bot'], 'the same account and title, once the stopped session has ended');
	h.game._internal.noteBotStop({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-4', clientId: 'htpc-1' });
	h.clock += 2 * MIN + 1;
	await end(h, { sessionId: 'sess-4' });
	assert.deepStrictEqual(outcomes(h), ['bot', 'bot', 'armed'], 'a stop older than 2 minutes is not this end');
	h.game._internal.noteBotPause({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-5', clientId: 'htpc-1' });
	h.clock += 3 * MIN;
	await end(h, { sessionId: 'sess-5', state: 'paused', stillSince: h.clock - 3 * MIN, stillMs: 3 * MIN - 15000 });
	assert.deepStrictEqual(walkEvents(h).slice(-1).map(({ outcome, bot }) => ({ outcome, bot })), [{ outcome: 'still', bot: true }], 'a death pause, then the person\'s stop');
	assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-5' }, 'pause'), false, 'its end took the pause');
	await grace(h);
	assert.deepStrictEqual(sent(h, key).length, 1, 'only the walk-out armed above');
});

test('a trap pause, a resume, 5 minutes of play and a stop is a walk-out', async (t) => {
	const { h, key } = await walkSetup(t);
	h.game._internal.noteBotPause({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-1', clientId: 'htpc-1' });
	h.clock += 6 * MIN;
	await end(h, { playedMs: 5 * MIN });
	await grace(h);
	assert.strictEqual(sent(h, key).length, 1);
	assert.deepStrictEqual(outcomes(h), ['armed', 'sent']);
});

test('a title finished by a history row in the grace, a locked one, a done one and one on no list send nothing', async (t) => {
	const { h, key } = await walkSetup(t);
	await end(h);
	await h.game._internal.handleEvent(historyEvent(MATRIX.rk, { at: h.clock }));
	await grace(h);
	assert.deepStrictEqual(outcomes(h), ['armed', 'done']);
	await end(h);
	assert.deepStrictEqual(outcomes(h).slice(-1), ['done']);
	await end(h, { ratingKey: 2004, durationMs: 7140000 });
	assert.deepStrictEqual(outcomes(h).slice(-1), ['locked'], '1917 waits for its unlock');
	await end(h, { ratingKey: 999999 });
	assert.strictEqual(walkEvents(h).length, 4, 'a title on no list records nothing');
	assert.deepStrictEqual(sent(h, key), []);
});

test('with DeathLink off nothing is armed and the markers are never read', async (t) => {
	const { h, key } = await walkSetup(t, { sd: slotData() });
	let reads = 0;
	const markers = h.pms.markers;
	h.pms.markers = async (rk) => { reads += 1; return markers(rk); };
	await end(h);
	assert.deepStrictEqual([walkEvents(h), reads], [[], 0]);
	assert.strictEqual(row(h, key).switches.find((s) => s.name === 'deathlink').on, false);
	await h.game.setSwitch(key, 'deathlink', 'on');
	await end(h);
	assert.deepStrictEqual([outcomes(h), reads], [['armed'], 1]);
});

test('autoplay: an episode stopped at 80% with the next one on the same player soon after sends nothing; another player, or 50%, does', async (t) => {
	const { h, key } = await walkSetup(t);
	await receive(h, key, unit(13));
	await settledPosts(h);
	const ep = (over) => ({ ratingKey: 2101, type: 'episode', durationMs: 2700000, showKey: 900, reachMs: 0.8 * 2700000, ...over });
	await end(h, ep());
	h.clock += 20000;
	started(h, { ratingKey: 2102, type: 'episode', showKey: 900 });
	assert.deepStrictEqual(outcomes(h), ['armed', 'autoplay']);
	h.clock += 10 * MIN;
	await end(h, ep({ sessionId: 'a' }));
	h.clock += 20000;
	started(h, { ratingKey: 2102, type: 'episode', showKey: 900, clientId: 'tv-2' });
	await grace(h);
	assert.deepStrictEqual(outcomes(h).slice(2), ['armed', 'sent'], 'on another player');
	h.clock += 10 * MIN;
	await end(h, ep({ sessionId: 'b', reachMs: 0.5 * 2700000 }));
	h.clock += 20000;
	started(h, { ratingKey: 2102, type: 'episode', showKey: 900 });
	await grace(h);
	assert.deepStrictEqual(outcomes(h).slice(4), ['armed', 'sent'], 'stopped at 50%');
	assert.strictEqual(sent(h, key).length, 2);
});

test('autoplay and a resume read in either order: the next episode in the same poll, and a start before a slow markers read', async (t) => {
	const { h, key } = await walkSetup(t);
	await receive(h, key, unit(13));
	h.clock += 10 * MIN;
	started(h, { ratingKey: 2102, type: 'episode', showKey: 900 });
	await end(h, { ratingKey: 2101, type: 'episode', durationMs: 2700000, showKey: 900, reachMs: 0.8 * 2700000 });
	assert.deepStrictEqual(outcomes(h), ['autoplay'], 'S01E02 live in the poll S01E01 was gone from');
	let release;
	h.pms.markers = () => new Promise((resolve) => { release = resolve; });
	h.clock += 10 * MIN;
	const pending = h.game._internal.sessionEnded(ended(h));
	await new Promise((resolve) => setImmediate(resolve));
	h.clock += 15000;
	started(h, { clientId: 'tv-2' });
	release([]);
	await pending;
	await h.game._internal.idle();
	assert.deepStrictEqual(outcomes(h), ['autoplay', 'resumed']);
	await grace(h);
	assert.deepStrictEqual(sent(h, key), []);
});

test('two of the owner\'s slots listing The Matrix in one room send one death, on one watch or on two watches of it', async (t) => {
	for (const twoWatches of [false, true]) {
		const trapTimers = handTimers();
		const h = await setup(t, {
			sd: slotData(LINKED),
			room: { known: true, slots: { [SLOT]: 'Plex Media', ZackTwo: 'Plex Media', Watcher: 'ChecksFinder' } },
			server: {
				slots: [{ name: SLOT, game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }, { name: 'ZackTwo', game: 'Plex Media' }],
				slotData: { 1: slotData(LINKED), 3: slotData(LINKED) },
				locations: { 1: ALL_LOCATIONS, 3: ALL_LOCATIONS },
				startInventory: { 1: START, 3: START },
			},
			game: { Client: LinkClient, trapTimers },
		});
		h.trapTimers = trapTimers;
		const one = await linkSlot(h);
		if (twoWatches) h.monitor.set(1, { target: h.server.target });
		const res = await h.game.link({ watchId: twoWatches ? 1 : 0, slot: 'ZackTwo', userId: OWNER, by: OWNER });
		assert.ok(res.ok, res.message);
		const two = res.binding.key;
		await waitFor(() => row(h, two) && h.game.status(two).bindings[0].inventoryKnown, 'ZackTwo\'s inventory');
		await h.game._internal.idle();
		await end(h);
		assert.deepStrictEqual(walkEvents(h).map((e) => [e.slot, e.outcome]), [[SLOT, 'armed'], ['ZackTwo', 'twin']], `two watches: ${twoWatches}`);
		await grace(h);
		assert.strictEqual(sent(h, one).length + sent(h, two).length, 1);
		h.game._internal.noteBotStop({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-9', clientId: 'htpc-1' });
		h.game._internal.noteBotPause({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-8', clientId: 'htpc-1' });
		await end(h, { sessionId: 'sess-9' });
		await end(h, { sessionId: 'sess-8', state: 'paused', stillSince: h.clock - MIN, stillMs: MIN - 15000 });
		assert.deepStrictEqual(walkEvents(h).slice(-4).map((e) => [e.slot, e.outcome, e.bot === true]), [[SLOT, 'bot', false], ['ZackTwo', 'bot', false], [SLOT, 'still', true], ['ZackTwo', 'still', true]], 'one note serves every slot of its end');
		h.game.stop();
	}
});

test('game.stop() and an unlink in the grace send nothing and leave no timer', async (t) => {
	const { h, key } = await walkSetup(t);
	await end(h);
	h.game.stop();
	assert.deepStrictEqual([h.game._internal.walkouts(), h.trapTimers.delays().filter((ms) => ms === GRACE)], [[], []]);
	h.trapTimers.fire(GRACE);
	await h.game._internal.idle();
	assert.deepStrictEqual(outcomes(h), ['armed']);
	const again = await walkSetup(t);
	await end(again.h);
	await again.h.game.unlink(again.key, OWNER);
	assert.deepStrictEqual([again.h.game._internal.walkouts(), again.h.trapTimers.delays().filter((ms) => ms === GRACE)], [[], []]);
	again.h.trapTimers.fire(GRACE);
	await again.h.game._internal.idle();
	assert.deepStrictEqual(outcomes(again.h), ['armed']);
});

test('a second walk-out within 5 minutes of a death is gap; a client not ready is offline, with no line', async (t) => {
	const { h, key } = await walkSetup(t);
	await end(h);
	h.clock += MIN;
	await end(h, { ratingKey: 2002, durationMs: 6360000, reachMs: 1000000, sessionId: 'h' });
	h.clock += GRACE;
	h.trapTimers.fire(GRACE);
	await h.game._internal.idle();
	assert.deepStrictEqual(outcomes(h), ['armed', 'armed', 'sent', 'gap']);
	assert.deepStrictEqual(await settledPosts(h), [SENT]);
	const off = await walkSetup(t);
	await end(off.h);
	const client = runtime(off.h, off.key).client;
	for (const socket of off.h.server.wss.clients) socket.terminate();
	await waitFor(() => !client.isReady, 'the dropped socket');
	await grace(off.h);
	assert.deepStrictEqual(outcomes(off.h), ['armed', 'offline']);
	assert.deepStrictEqual([client.deathsSent, await settledPosts(off.h)], [[], []]);
});

test('The Matrix checked whole by another player\'s collect: with played on it sends; with played off it is done', async (t) => {
	for (const played of [true, false]) {
		const { h, key } = await walkSetup(t);
		if (played) await h.game.setSwitch(key, 'played', 'on');
		h.server.checkFromElsewhere(1, MATRIX.ids);
		await waitFor(() => MATRIX.ids.every((id) => runtime(h, key).checked.has(id)), 'the room\'s checks');
		await h.game._internal.idle();
		await end(h);
		await grace(h);
		assert.deepStrictEqual(outcomes(h), played ? ['armed', 'sent'] : ['done'], `played ${played}`);
	}
});

test('a title whose last checks a Buffering holds reads done, as its credit finished it', async (t) => {
	const { h, key } = await walkSetup(t);
	h.store.bindings.patch(key, { holdUntil: h.clock + 30 * MIN });
	await h.game._internal.handleEvent(historyEvent(MATRIX.rk, { at: h.clock }));
	assert.ok(MATRIX.ids.every((id) => h.store.bindings.get(key).held.includes(id)), 'held, not sent');
	await end(h);
	assert.deepStrictEqual(outcomes(h), ['done']);
});

test('DeathLink turned off between the end and its check, and at the grace\'s end, records off and sends nothing', async (t) => {
	const { h, key } = await walkSetup(t);
	const off = h.game.setSwitch(key, 'deathlink', 'off');
	const pending = h.game._internal.sessionEnded(ended(h));
	await off;
	await pending;
	await h.game._internal.idle();
	assert.deepStrictEqual(outcomes(h), ['off']);
	await h.game.setSwitch(key, 'deathlink', 'on');
	await end(h);
	await h.game.setSwitch(key, 'deathlink', 'off');
	await grace(h);
	assert.deepStrictEqual([outcomes(h), sent(h, key)], [['off', 'armed', 'off'], []]);
});

// --- the final review's fixes (C1-C5) ------------------------------------------------------------

const FRIEND_SLOT = 'FriendPlex';
const friendRow = (offset, over = {}) => plexRow({ user: { id: '7', title: 'Friend' }, offset, machine: 'friend-tv', product: 'Roku', local: false, id: 'fs-1', key: '77', ...over });

/** ZackPlex and a friend's FriendPlex (Plex account 7, consented) in one room, both with DeathLink on. */
async function friendSetup(t) {
	const trapTimers = handTimers();
	const slots = [{ name: SLOT, game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }, { name: FRIEND_SLOT, game: 'Plex Media' }];
	const sd = slotData(LINKED);
	const h = await setup(t, {
		sd,
		room: { known: true, slots: Object.fromEntries(slots.map((s) => [s.name, s.game])) },
		server: { slots, slotData: { 1: sd, 3: sd }, locations: { 1: ALL_LOCATIONS, 3: ALL_LOCATIONS }, startInventory: { 1: START, 3: START } },
		game: { Client: LinkClient, trapTimers, plexConfig: {} },
	});
	h.trapTimers = trapTimers;
	assert.ok((await h.game.linkAccount(FRIEND, { accountId: 7, name: 'Friend', by: OWNER })).ok);
	assert.ok((await h.game.grantConsent(FRIEND)).ok);
	const res = await h.game.link({ watchId: 0, slot: FRIEND_SLOT, userId: FRIEND, by: OWNER });
	assert.ok(res.ok, res.message);
	await waitFor(() => row(h, res.binding.key).inventoryKnown, 'the friend\'s inventory');
	await h.game._internal.idle();
	await settledPosts(h);
	return { h, key: res.binding.key };
}

/** 10 minutes of play to 40% through the real watcher, a poll every 30 s, then a poll without it; returns that poll's ms. */
async function playThenStop(h, rowOf = (offset) => plexRow({ offset })) {
	const reach = 0.4 * MATRIX_MS;
	let ms = 0;
	for (let i = 0; i <= 20; i++, ms += 30000) await pollAt(h, ms, [rowOf(reach - 10 * MIN + i * 30000)]);
	await pollAt(h, ms, []);
	return ms;
}

/** The grace's end of a walk-out whose session ended at endMs on the harness clock. */
async function graceFrom(h, endMs) {
	h.clock = h.start + endMs + GRACE;
	h.trapTimers.fire(GRACE);
	await h.game._internal.idle();
}

// The bug (C1): a walk-out stayed armed when its account stopped being the person's, so a friend who
// took consent back, or was linked to another account, still sent a death, even after picking the
// title up again, which the poll no longer read.
test('a friend\'s Plex account unlinked in the grace drops the walk-out at once as off: nothing is sent, picked up again or not', async (t) => {
	for (const resume of [false, true]) {
		const { h, key } = await friendSetup(t);
		const endMs = await playThenStop(h, friendRow);
		assert.deepStrictEqual(outcomes(h), ['armed']);
		h.clock = h.start + endMs + MIN;
		assert.ok((await h.game.unlinkAccount(FRIEND)).ok);
		assert.deepStrictEqual([outcomes(h), h.game._internal.walkouts()], [['armed', 'off'], []], `resumed: ${resume}`);
		if (resume) for (let i = 0; i < 4; i++) await pollAt(h, endMs + 2 * MIN + i * 30000, [friendRow(0.4 * MATRIX_MS + i * 30000, { id: 'fs-2', key: '78' })]);
		await graceFrom(h, endMs);
		assert.deepStrictEqual([outcomes(h), sent(h, key), deathsOut(h)], [['armed', 'off'], [], []], `resumed: ${resume}`);
		h.game.stop();
	}
});

test('a relink to another Plex account in the grace drops the walk-out at once as off, the owner\'s own relink too', async (t) => {
	const { h, key } = await friendSetup(t);
	const endMs = await playThenStop(h, friendRow);
	h.clock = h.start + endMs + MIN;
	const res = await h.game.linkAccount(FRIEND, { accountId: 8, name: 'Other', by: OWNER });
	assert.ok(res.ok && res.needsConsent, res.message);
	assert.deepStrictEqual([outcomes(h), h.game._internal.walkouts()], [['armed', 'off'], []]);
	await graceFrom(h, endMs);
	assert.deepStrictEqual([outcomes(h), sent(h, key)], [['armed', 'off'], []]);

	const own = await walkSetup(t);
	const ownEndMs = await playThenStop(own.h);
	own.h.clock = own.h.start + ownEndMs + MIN;
	const self = await own.h.game.linkAccount(OWNER, { accountId: 5, by: OWNER });
	assert.ok(self.ok && !self.needsConsent, self.message);
	assert.deepStrictEqual([outcomes(own.h), own.h.game._internal.walkouts()], [['armed', 'off'], []], 'account 1 is no longer theirs');
	await graceFrom(own.h, ownEndMs);
	assert.deepStrictEqual(sent(own.h, own.key), []);
});

test('a walk-out whose account is no longer the person\'s consented one at the grace\'s end records off, however the link changed', async (t) => {
	const { h, key } = await friendSetup(t);
	const endMs = await playThenStop(h, friendRow);
	h.store.accounts.patch(FRIEND, { consent: 'pending' });
	assert.strictEqual(h.game._internal.walkouts().length, 1);
	await graceFrom(h, endMs);
	assert.deepStrictEqual([outcomes(h), sent(h, key)], [['armed', 'off'], []]);
});

test('the owner\'s walk-out on account 1 still sends when their own link falls back to account 1 and a friend sharing it unlinks', async (t) => {
	const { h, key } = await walkSetup(t);
	assert.ok((await h.game.linkAccount(OWNER, { accountId: 1, by: OWNER })).ok);
	assert.ok((await h.game.linkAccount(FRIEND, { accountId: 1, name: 'Friend', by: OWNER, shared: true })).ok);
	assert.ok((await h.game.grantConsent(FRIEND)).ok);
	const endMs = await playThenStop(h);
	assert.deepStrictEqual(outcomes(h), ['armed']);
	h.clock = h.start + endMs + MIN;
	assert.ok((await h.game.unlinkAccount(FRIEND)).ok);
	assert.ok((await h.game.unlinkAccount(OWNER)).ok);
	assert.strictEqual(h.game.accountOf(OWNER).implicit, true, 'read as the server owner again');
	assert.strictEqual(h.game._internal.walkouts().length, 1);
	await graceFrom(h, endMs);
	assert.deepStrictEqual([outcomes(h), sent(h, key).length], [['armed', 'sent'], 1]);
});

// The bug (C2): a start counted as picked up again only for the same ratingKey, while the credit
// follows the title's guid onto another copy of it (a 4K library's, say).
test('picked up again in the grace on another copy of The Matrix (another ratingKey with its guid) on another player, nothing is sent', async (t) => {
	const { h, key } = await walkSetup(t);
	const TWIN = 9001;
	h.pms.meta[TWIN] = { ratingKey: String(TWIN), type: 'movie', guid: 'plex://movie/5d7768b2', title: 'The Matrix' };
	const endMs = await playThenStop(h);
	assert.deepStrictEqual(outcomes(h), ['armed']);
	const reach = 0.4 * MATRIX_MS;
	for (let i = 0; i <= 4; i++) await pollAt(h, endMs + 2 * MIN + i * 30000, [plexRow({ rk: TWIN, id: 'sess-9', key: '40', machine: 'phone-1', product: 'Plex for Android (Mobile)', local: false, offset: reach + i * 30000 })]);
	assert.strictEqual(h.game._internal.walkouts().length, 1, 'a start of another ratingKey drops nothing');
	await graceFrom(h, endMs);
	assert.deepStrictEqual([outcomes(h), sent(h, key)], [['armed', 'resumed'], []]);
});

test('the walked-out session\'s own last span, credited after its last poll and before its end, is no pick-up', async (t) => {
	const { h, key } = await walkSetup(t);
	const endAt = h.clock;
	h.clock = endAt - 10000;
	await h.game._internal.handleEvent(H.sessionSpan(MATRIX.rk, 0.4 * MATRIX_MS - 30000, 0.4 * MATRIX_MS, h.clock));
	h.clock = endAt;
	await end(h);
	assert.ok(runtime(h, key).seen.get(MATRIX_KEY) > ended(h).seen, 'stamped after the last poll the end names');
	await grace(h);
	assert.deepStrictEqual([outcomes(h), sent(h, key).length], [['armed', 'sent'], 1]);
});

// The bug (C3): an end whose markers read was out across a halt and a begin armed in the new run.
test('a stop and start of the game while an end\'s markers read is out arms nothing and sends nothing, by /restart or apMediaEnabled off and on', async (t) => {
	for (const via of ['restart', 'config']) {
		const { h, key } = await walkSetup(t);
		let release;
		h.pms.markers = () => new Promise((resolve) => { release = resolve; });
		const pending = h.game._internal.sessionEnded(ended(h));
		await new Promise((resolve) => setImmediate(resolve));
		assert.strictEqual(typeof release, 'function', 'the read is out');
		if (via === 'restart') {
			h.game.stop();
			h.game.start({ discord: h.discord, bot: h.bot });
		} else {
			h.config.apMediaEnabled = false;
			h.configStore.fire('apMediaEnabled', false);
			h.config.apMediaEnabled = true;
			h.configStore.fire('apMediaEnabled', true);
		}
		await waitFor(() => row(h, key).inventoryKnown, 'the inventory after the restart');
		await h.game._internal.idle();
		release([]);
		await pending;
		await h.game._internal.idle();
		assert.deepStrictEqual([outcomes(h), h.game._internal.walkouts()], [[], []], via);
		await grace(h);
		assert.deepStrictEqual([outcomes(h), sent(h, key)], [[], []], via);
		h.game.stop();
	}
});

test('a restart between the markers read\'s answer and the end\'s queued step records nothing for that end', async (t) => {
	const { h, key } = await walkSetup(t);
	let release;
	h.pms.markers = () => new Promise((resolve) => { release = resolve; });
	const pending = h.game._internal.sessionEnded(ended(h));
	await new Promise((resolve) => setImmediate(resolve));
	release([]);
	// This job runs after the end resumes from the read and queues its step, and before that step.
	Promise.resolve().then(() => {
		h.game.stop();
		h.game.start({ discord: h.discord, bot: h.bot });
	});
	await pending;
	await waitFor(() => row(h, key).inventoryKnown, 'the inventory after the restart');
	await h.game._internal.idle();
	await grace(h);
	assert.deepStrictEqual([outcomes(h), sent(h, key)], [[], []]);
});

// The bug (C4): the note of the bot's own Plex stop went to whichever end of that title came first,
// a paused or short one included, so the bot's own stop then armed a walk-out.
const tvRow = (offset, state = 'playing') => plexRow({ offset, state, id: 'sess-tv', key: '20', machine: 'living-room-tv', product: 'Plex for LG' });
const htpcRow = (offset) => plexRow({ offset, id: 'sess-htpc', key: '21' });

/** ZackPlex with `stops` (or `control`) on, the HTPC its own player, and a received death's Plex stop or pause recorded. */
async function stopsSetup(t, name = 'stops') {
	const runner = fakeRunner();
	runner.deathAnswer = { applied: false, reason: 'absent' };
	const plex = fakePlexControl();
	const { h, key } = await walkSetup(t, { options: { config: { apMediaPlexOwnPlayers: ['htpc-1'] }, game: { trapRunner: runner, plexControl: plex, plexConfig: { homeOwnerToken: 'fake-owner-token' } } } });
	plex.now = () => h.clock;
	assert.ok((await h.game.setSwitch(key, name, 'on')).ok);
	await settledPosts(h);
	return { h, key, plex };
}

/** The TV opens The Matrix a poll before the HTPC, then both play it on account 1; returns the end poll's ms. */
async function playBoth(h, { tvPausedFrom = Infinity } = {}) {
	const reach = 0.4 * MATRIX_MS;
	let tvAt = reach - 11 * MIN;
	await pollAt(h, 0, [tvRow(tvAt)]);
	let ms = 30000;
	for (let i = 0; i <= 20; i++, ms += 30000) {
		const paused = i >= tvPausedFrom;
		if (!paused) tvAt += 30000;
		await pollAt(h, ms, [tvRow(tvAt, paused ? 'paused' : 'playing'), htpcRow(reach - 10 * MIN + i * 30000)]);
	}
	return ms;
}

/** A death from Alice: with `stops` on, the bot stops the slot's newest Plex stream, the HTPC's. */
async function deathIn(h, key, plex) {
	runtime(h, key).client.emit('death', { time: h.clock / 1000, source: 'Alice', cause: 'Alice fell in a pit' });
	await h.game._internal.idle();
	await runtime(h, key).deathChain;
	await h.game._internal.trapsIdle();
	await h.game._internal.idle();
	assert.deepStrictEqual(plex.calls.filter((c) => c.call === 'stopStream').map((c) => c.sessionId), ['sess-htpc']);
}

test('the TV\'s end of The Matrix before the HTPC\'s, in the poll after the bot stopped the HTPC, arms as a walk-out, and the bot\'s own stop is no walk-out', async (t) => {
	const { h, key, plex } = await stopsSetup(t);
	const endMs = await playBoth(h);
	await deathIn(h, key, plex);
	await pollAt(h, endMs, []);
	const tvReach = 0.4 * MATRIX_MS - 30000;
	assert.deepStrictEqual(walkEvents(h).map((e) => [e.reachMs, e.outcome]), [[tvReach, 'armed'], [0.4 * MATRIX_MS, 'bot']]);
	await graceFrom(h, endMs);
	assert.deepStrictEqual(sent(h, key).map((d) => d.cause), ['ZackPlex walked out of The Matrix (1999) at 53:54.']);
});

test('the TV paused at its end leaves the bot\'s stop to the HTPC\'s end: still, then bot, and no death', async (t) => {
	const { h, key, plex } = await stopsSetup(t);
	const endMs = await playBoth(h, { tvPausedFrom: 18 });
	await deathIn(h, key, plex);
	await pollAt(h, endMs, []);
	assert.deepStrictEqual(outcomes(h), ['still', 'bot']);
	await graceFrom(h, endMs);
	assert.deepStrictEqual([outcomes(h), sent(h, key)], [['still', 'bot'], []]);
});

test('a bot stop\'s title rule waits for the stopped session\'s own end; an end takes its own session\'s stop before one it matches by title only', async (t) => {
	const { h, key } = await walkSetup(t);
	h.game._internal.noteBotStop({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-a', clientId: 'htpc-1' });
	await end(h, { sessionId: 'sess-b', clientId: 'tv-2', playedMs: 2 * MIN });
	await end(h, { sessionId: 'sess-c', clientId: 'tv-3' });
	assert.deepStrictEqual(outcomes(h), ['short', 'armed'], 'a short end takes no note, and sess-a has not ended');
	await end(h, { sessionId: 'sess-a' });
	assert.deepStrictEqual(outcomes(h).slice(-1), ['bot'], 'its own end takes it');

	h.clock += 10 * MIN;
	h.game._internal.noteBotStop({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-x', clientId: 'tv-4' });
	h.clock += MIN;
	h.game._internal.noteBotStop({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-y', clientId: 'tv-5' });
	await end(h, { sessionId: 'sess-y', clientId: 'tv-5', stillLive: true });
	h.clock += 30000;
	await end(h, { sessionId: 'sess-x', clientId: 'tv-4' });
	h.clock += 40000;
	await end(h, { sessionId: 'sess-z', clientId: 'tv-6' });
	assert.deepStrictEqual(outcomes(h).slice(-2), ['bot', 'bot'], 'sess-x took its own stop, so sess-z, past sess-x\'s 2 minutes, still finds sess-y\'s');

	h.clock += 10 * MIN;
	h.game._internal.noteBotStop({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-p', clientId: 'tv-7' });
	await end(h, { sessionId: 'sess-p', clientId: 'tv-7', state: 'paused', stillSince: h.clock - MIN, stillMs: MIN - 15000 });
	await end(h, { sessionId: 'sess-q', clientId: 'tv-8' });
	assert.deepStrictEqual(outcomes(h).slice(-2), ['still', 'bot'], 'an end that would not arm takes no stop, its own session\'s neither; the next one of the title that would arm does');
	await grace(h);
	assert.strictEqual(sent(h, key).length, 1, 'only sess-c\'s walk-out');
});

test('a bot stop counts within 2 minutes of the end itself, however long that end\'s markers read takes', async (t) => {
	const { h } = await walkSetup(t);
	h.game._internal.noteBotStop({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'sess-1', clientId: 'htpc-1' });
	h.clock += MIN;
	let release;
	h.pms.markers = () => new Promise((resolve) => { release = resolve; });
	const pending = h.game._internal.sessionEnded(ended(h));
	await new Promise((resolve) => setImmediate(resolve));
	h.clock += 2 * MIN;
	release([]);
	await pending;
	await h.game._internal.idle();
	assert.deepStrictEqual(outcomes(h), ['bot']);
});

// The bug (C5): a pause note never aged and matched any later end of the title on the account.
test('a trap pause marks only the session it paused: hours later a paused stop of a new session of the title records no bot flag', async (t) => {
	const { h, key } = await walkSetup(t);
	h.game._internal.noteBotPause({ accountId: 1, ratingKey: MATRIX.rk, sessionId: 'old-sess', clientId: 'htpc-1' });
	const reach = 0.4 * MATRIX_MS;
	let ms = 6 * 60 * MIN;
	for (let i = 0; i <= 22; i++, ms += 30000) await pollAt(h, ms, [plexRow({ offset: reach - 10 * MIN + Math.min(i, 20) * 30000, state: i >= 21 ? 'paused' : 'playing', id: 'new-sess' })]);
	await pollAt(h, ms, []);
	assert.deepStrictEqual(walkEvents(h).map(({ outcome, bot }) => [outcome, bot === true]), [['still', false]]);
	await graceFrom(h, ms);
	assert.deepStrictEqual(sent(h, key), []);
});

// The bug (follow-up F1): a death's Plex stop or pause that found nothing to act on left its note
// behind, so the session's own end read as the bot's.

/** 10 minutes of The Matrix to 40% on the HTPC through the real watcher, a poll every 30 s; returns the next poll's ms. */
async function playTo40(h) {
	const reach = 0.4 * MATRIX_MS;
	let ms = 0;
	for (let i = 0; i <= 20; i++, ms += 30000) await pollAt(h, ms, [plexRow({ offset: reach - 10 * MIN + i * 30000 })]);
	return ms;
}

/** A death from Alice reaching the slot's Plex player, then everything it started. */
async function deathOnPlex(h, key) {
	runtime(h, key).client.emit('death', { time: h.clock / 1000, source: 'Alice', cause: 'Alice fell in a pit' });
	await h.game._internal.idle();
	await runtime(h, key).deathChain;
	await h.game._internal.trapsIdle();
	await h.game._internal.idle();
}

test('a death\'s Plex stop that finds the stream gone takes its note back: the session\'s own end arms a walk-out, which sends after the grace', async (t) => {
	const { h, key, plex } = await stopsSetup(t);
	plex.stopAnswer = { stopped: false, how: null, code: 'GONE' };
	const ms = await playTo40(h);
	await deathOnPlex(h, key);
	assert.deepStrictEqual(plex.calls.filter((c) => c.call === 'stopStream').map((c) => c.sessionId), ['sess-1']);
	assert.deepStrictEqual(await settledPosts(h), [], 'the death acted on nothing');
	await pollAt(h, ms, []);
	assert.deepStrictEqual(outcomes(h), ['armed'], 'the person\'s end, not the bot\'s');
	await graceFrom(h, ms);
	assert.deepStrictEqual([outcomes(h), sent(h, key).map((d) => d.cause)], [['armed', 'sent'], ['ZackPlex walked out of The Matrix (1999) at 54:24.']]);
	assert.deepStrictEqual(await settledPosts(h), [SENT]);
});

test('a death\'s Plex pause that finds the stream gone or not playing takes its note back, so the session\'s paused end carries no bot flag; one the player may have taken keeps it', async (t) => {
	for (const code of ['GONE', 'NOT_PLAYING', 'UNCONFIRMED']) {
		const { h, key, plex } = await stopsSetup(t, 'control');
		plex.pauseAnswer = { paused: false, code };
		const ms = await playTo40(h);
		await deathOnPlex(h, key);
		assert.deepStrictEqual(plex.calls.filter((c) => c.call !== 'stop').map((c) => [c.call, c.sessionId]), [['pauseNow', 'sess-1']], code);
		await pollAt(h, ms, [plexRow({ offset: 0.4 * MATRIX_MS, state: 'paused' })]);
		await pollAt(h, ms + 30000, []);
		assert.deepStrictEqual(walkEvents(h).map(({ outcome, bot }) => [outcome, bot === true]), [['still', code === 'UNCONFIRMED']], code);
		h.game.stop();
	}
});

test('a stop answered gone only after its session\'s end took its note takes nothing back: that end stays the bot\'s, and another stop\'s note stays', async (t) => {
	const { h, key, plex } = await stopsSetup(t);
	let release;
	plex.stopAnswer = () => new Promise((resolve) => { release = resolve; });
	const ms = await playTo40(h);
	runtime(h, key).client.emit('death', { time: h.clock / 1000, source: 'Alice', cause: 'Alice fell in a pit' });
	await h.game._internal.idle();
	await waitFor(() => typeof release === 'function', 'the stop to reach Plex');
	await pollAt(h, ms, []);
	assert.deepStrictEqual(outcomes(h), ['bot'], 'the end came before the answer');
	h.game._internal.noteBotStop({ accountId: 1, ratingKey: 2002, sessionId: 'sess-9', clientId: 'tv-9' });
	release({ stopped: false, how: null, code: 'GONE' });
	await runtime(h, key).deathChain;
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(plex.calls.filter((c) => c.call === 'stopStream').length, 1);
	assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: 2002, sessionId: 'sess-9' }), true, 'another stop\'s note');
	await graceFrom(h, ms);
	assert.deepStrictEqual(sent(h, key), []);
});

// The bug (follow-up G2): a death's Plex stop answered MOVED after its terminate went out took its
// note back, so the title the person left armed as their walk-out and sent a death back.

/** The HTPC's stream that played The Matrix, on Halloween now. */
const movedRow = () => plexRow({ rk: 2002, offset: 1000, duration: 6360000 });

test('a death\'s Plex stop answered on another title after its terminate went out keeps its note: the session\'s end 30 s later is the bot\'s, and nothing is sent after the grace', async (t) => {
	const { h, key, plex } = await stopsSetup(t);
	plex.stopAnswer = { stopped: false, how: null, code: 'MOVED', sent: true };
	const ms = await playTo40(h);
	await deathOnPlex(h, key);
	assert.deepStrictEqual(plex.calls.filter((c) => c.call === 'stopStream').map((c) => c.sessionId), ['sess-1']);
	assert.deepStrictEqual(await settledPosts(h), [], 'the death acted on nothing');
	await pollAt(h, ms, [movedRow()]);
	assert.deepStrictEqual(outcomes(h), ['bot']);
	await graceFrom(h, ms);
	assert.deepStrictEqual([outcomes(h), sent(h, key), deathsOut(h)], [['bot'], [], []]);
	assert.deepStrictEqual(await settledPosts(h), []);
});

test('a death\'s Plex stop answered gone or on another title with nothing sent, or with no word of it, takes its note back: the session\'s end arms and sends after the grace', async (t) => {
	for (const answer of [{ code: 'MOVED', sent: false }, { code: 'MOVED' }, { code: 'GONE', sent: false }]) {
		const what = JSON.stringify(answer);
		const { h, key, plex } = await stopsSetup(t);
		plex.stopAnswer = { stopped: false, how: null, ...answer };
		const ms = await playTo40(h);
		await deathOnPlex(h, key);
		await pollAt(h, ms, answer.code === 'MOVED' ? [movedRow()] : []);
		assert.deepStrictEqual(outcomes(h), ['armed'], what);
		await graceFrom(h, ms);
		assert.deepStrictEqual([outcomes(h), sent(h, key).length], [['armed', 'sent'], 1], what);
		h.game.stop();
	}
});
