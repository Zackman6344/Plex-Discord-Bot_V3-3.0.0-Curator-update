// DeathLink in: a death from the room (spec 07-wave4.md 7.1, Receiving a death; decisions D24, D28).
//
// A slot with DeathLink on, crediting and no duplicate, takes the room's deaths: the bot leaves the
// voice channel its player listens in (the runner's death()), and with `stops` its own Plex stream of
// a list title stops (with only `control`, a playing one pauses); a stream gone already, or on
// another title, adds no words to the line. A person's slots in one room take their deaths one at a
// time on one queue, and one that acted starts the person's 10-minute window there, whichever slot
// the room reached first; a slot that found nothing leaves the death to the person's other slot. A
// death a voice cut of this game sent never acts on its other slots. A halt while Plex answers ends
// the death and every death queued behind it. The room's source is shown, kept and recorded cut to
// 100 characters on one line.
//
// Harness: test/helpers/apMediaHarness.js with the LinkClient stand-in (a test emits 'death' on it as
// the client does for a Bounced), the recording fakeRunner, the fakePlexControl stand-in and
// plexConfig {homeOwnerToken: 'x'}; the Plex sessions come from the real watcher over the fake PMS's
// rows. The halt cases run the real trap runner over the harness bot. Emoji are built from code
// points, so the file stays ASCII.

const test = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/apMediaHarness.js');
const links = require('../helpers/apMediaLinks.js');
const { createTrapRunner } = require('../helpers/apMediaTraps.js');

const { setup, linkSlot, settledPosts, slotData, runtime, unit, handTimers, waitFor, LinkClient, fakeRunner, fakePlexControl, fakeBot, plexRow, pollAt, SLOT, SEED, OWNER, FRIEND, ALL_LOCATIONS, START } = H;

const MIN = 60000;
const DEATH = String.fromCodePoint(0x1f480);
const LINKED = { death_link: true };
const ALICE = { source: 'Alice', cause: 'Alice fell in a pit' };
const deathsIn = (h) => h.events.filter((e) => e.kind === 'apmedia-death' && e.direction === 'in');
const outcomes = (h) => deathsIn(h).map((e) => [e.slot, e.outcome]);
const stops = (plex) => plex.calls.filter((c) => c.call === 'stopStream');

async function deathSetup(t, { sd = slotData(LINKED), config = {}, switches = [], start = START, more = {} } = {}) {
	const runner = fakeRunner();
	const plex = fakePlexControl();
	const h = await setup(t, {
		sd,
		start,
		config: { apMediaPlexOwnPlayers: ['htpc-1'], ...config },
		...more,
		game: { Client: LinkClient, trapRunner: runner, plexControl: plex, plexConfig: { homeOwnerToken: 'x' }, trapTimers: handTimers() },
	});
	plex.now = () => h.clock;
	const key = await linkSlot(h);
	for (const name of switches) await h.game.setSwitch(key, name, 'on');
	await settledPosts(h);
	return { h, key, runner, plex };
}

/** A Bounced death on this slot's client, then everything it started. */
async function die(h, key, death) {
	runtime(h, key).client.emit('death', { time: h.clock / 1000, ...death });
	await settle(h, key);
}

async function settle(h, ...keys) {
	await h.game._internal.idle();
	for (const key of keys) await runtime(h, key).deathChain;
	await h.game._internal.trapsIdle();
}

test('a death from Alice stops the slot\'s own fresh Plex stream with its reason and makes the bot leave voice, in one exact line', async (t) => {
	const { h, key, runner, plex } = await deathSetup(t, { switches: ['stops'] });
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await die(h, key, ALICE);
	assert.deepStrictEqual(runner.deaths, [OWNER]);
	assert.deepStrictEqual(stops(plex).map((c) => c.reason), ['DeathLink from Alice: Alice fell in a pit']);
	assert.deepStrictEqual(await settledPosts(h), [`${DEATH} \`${SLOT}\` got a DeathLink from \`Alice\` (Alice fell in a pit): the Plex stream of **The Matrix (1999)** stopped and the bot left voice, its queue cleared.`]);
	assert.deepStrictEqual(deathsIn(h).map(({ slot, from, outcome, what }) => ({ slot, from, outcome, what })), [{ slot: SLOT, from: 'Alice', outcome: 'applied', what: ['plex-stop', 'voice'] }]);
	assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }), true, 'its end is the bot\'s, never a walk-out');
	assert.deepStrictEqual(h.events.filter((e) => e.kind === 'apmedia-plex').map(({ action, product, outcome }) => ({ action, product, outcome })), [{ action: 'stop', product: 'Plex HTPC', outcome: 'stopped' }]);
});

test('a second death within 10 minutes does nothing; one after does', async (t) => {
	const { h, key, runner } = await deathSetup(t);
	await die(h, key, ALICE);
	h.clock += 10 * MIN - 1;
	await die(h, key, { source: 'Bob' });
	assert.deepStrictEqual(runner.deaths, [OWNER]);
	h.clock += 1;
	await die(h, key, { source: 'Bob' });
	assert.deepStrictEqual(runner.deaths, [OWNER, OWNER]);
	assert.deepStrictEqual(outcomes(h), [[SLOT, 'applied'], [SLOT, 'cooldown'], [SLOT, 'applied']]);
	const posts = (await settledPosts(h)).flatMap((p) => p.split('\n'));
	assert.deepStrictEqual(posts, [
		`${DEATH} \`${SLOT}\` got a DeathLink from \`Alice\` (Alice fell in a pit): the bot left voice, its queue cleared.`,
		`${DEATH} \`${SLOT}\` got a DeathLink from \`Bob\`: the bot left voice, its queue cleared.`,
	]);
});

test('deaths from Alice and Bob 1 s apart while the first stop waits for Plex: one stop, one line, Bob\'s recorded cooldown', async (t) => {
	const { h, key, runner, plex } = await deathSetup(t, { switches: ['stops'] });
	runner.deathAnswer = { applied: false, reason: 'absent' };
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	let release;
	let asked = 0;
	plex.stopAnswer = () => {
		asked += 1;
		return asked === 1 ? new Promise((resolve) => { release = resolve; }) : { stopped: true, how: 'terminate', code: null };
	};
	runtime(h, key).client.emit('death', { time: h.clock / 1000, ...ALICE });
	await h.game._internal.idle();
	await waitFor(() => typeof release === 'function', 'the first stop to reach Plex');
	h.clock += 1000;
	runtime(h, key).client.emit('death', { time: h.clock / 1000, source: 'Bob', cause: 'Bob drowned' });
	await h.game._internal.idle();
	release({ stopped: true, how: 'terminate', code: null });
	await settle(h, key);
	assert.strictEqual(stops(plex).length, 1);
	assert.strictEqual((await settledPosts(h)).length, 1);
	assert.deepStrictEqual(outcomes(h), [[SLOT, 'applied'], [SLOT, 'cooldown']]);
});

test('a death while nothing plays posts nothing and starts no cooldown', async (t) => {
	const { h, key, runner } = await deathSetup(t, { switches: ['stops'] });
	runner.deathAnswer = { applied: false, reason: 'absent' };
	await die(h, key, ALICE);
	assert.deepStrictEqual([outcomes(h), await settledPosts(h), runtime(h, key).deathUntil], [[[SLOT, 'nothing']], [], 0]);
	runner.deathAnswer = { applied: true, where: 'book', line: 'the audiobook stopped, its place kept, and the bot left voice' };
	await die(h, key, { source: 'Bob' });
	assert.deepStrictEqual(await settledPosts(h), [`${DEATH} \`${SLOT}\` got a DeathLink from \`Bob\`: the audiobook stopped, its place kept, and the bot left voice.`]);
	assert.deepStrictEqual(deathsIn(h).slice(-1)[0].what, ['book']);
});

test('only control on: a Companion player playing the title pauses and stays paused; a remote one is left alone', async (t) => {
	const { h, key, runner, plex } = await deathSetup(t, { switches: ['control'] });
	runner.deathAnswer = { applied: false, reason: 'absent' };
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await die(h, key, ALICE);
	assert.deepStrictEqual(plex.calls.map((c) => c.call), ['pauseNow']);
	assert.deepStrictEqual(await settledPosts(h), [`${DEATH} \`${SLOT}\` got a DeathLink from \`Alice\` (Alice fell in a pit): the Plex player paused **The Matrix (1999)**.`]);
	assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }, 'pause'), true);
	h.clock += 10 * MIN;
	await pollAt(h, 10 * MIN, [plexRow({ offset: 600000, product: 'Plex Web', local: false })]);
	await die(h, key, { source: 'Bob' });
	assert.deepStrictEqual(plex.calls.map((c) => c.call), ['pauseNow'], 'Plex Web takes no pause');
	assert.deepStrictEqual(outcomes(h).slice(-1), [[SLOT, 'nothing']]);
});

test('with two list sessions a death stops only the one started most recently; a cause from another game is escaped and cut', async (t) => {
	const { h, key, runner, plex } = await deathSetup(t, { switches: ['stops'], config: { apMediaPlexOwnPlayers: ['htpc-1', 'htpc-2'] } });
	runner.deathAnswer = { applied: false, reason: 'absent' };
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await pollAt(h, 15000, [plexRow({ offset: 615000 }), plexRow({ rk: 2002, offset: 1000, id: 'sess-2', key: '13', machine: 'htpc-2', duration: 6360000 })]);
	await die(h, key, { source: 'Alice', cause: `*bold* ${'x'.repeat(200)}` });
	assert.deepStrictEqual(stops(plex).map((c) => c.sessionId), ['sess-2']);
	const [line] = await settledPosts(h);
	assert.ok(line.startsWith(`${DEATH} \`${SLOT}\` got a DeathLink from \`Alice\` (\\*bold\\* xxx`), line);
	assert.ok(line.includes(`${String.fromCodePoint(0x2026)}): the Plex stream of **Halloween (2018)** stopped.`), line);
});

test('only the slot\'s own Plex sessions: never a player on account 1 that apMediaPlexOwnPlayers leaves out, a title on no list or a stale sample', async (t) => {
	const { h, key, runner, plex } = await deathSetup(t, { switches: ['stops'] });
	runner.deathAnswer = { applied: false, reason: 'absent' };
	await pollAt(h, 0, [plexRow({ offset: 600000, machine: 'lounge-tv' }), plexRow({ rk: 999999, offset: 1000, id: 'sess-2', key: '13' })]);
	await die(h, key, ALICE);
	await pollAt(h, 11 * 60000, [plexRow({ offset: 600000 })]);
	h.clock += 36000;
	await die(h, key, { source: 'Bob' });
	assert.deepStrictEqual(stops(plex), []);
	assert.deepStrictEqual(outcomes(h), [[SLOT, 'nothing'], [SLOT, 'nothing']], 'the sample is two polls and 5 s old');
	h.clock -= 2000;
	await die(h, key, { source: 'Carol' });
	assert.deepStrictEqual(stops(plex).map((c) => c.sessionId), ['sess-1']);
});

test('a Plex stream that could not be stopped acts on nothing: said beside the bot leaving voice, alone no line and no cooldown', async (t) => {
	const { h, key, runner, plex } = await deathSetup(t, { switches: ['stops'] });
	runner.deathAnswer = { applied: false, reason: 'absent' };
	plex.stopAnswer = { stopped: false, how: null, code: 'HTTP_401' };
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await die(h, key, ALICE);
	assert.deepStrictEqual([await settledPosts(h), runtime(h, key).deathUntil, outcomes(h)], [[], 0, [[SLOT, 'nothing']]]);
	assert.deepStrictEqual(h.events.filter((e) => e.kind === 'apmedia-plex').map(({ action, outcome, code }) => [action, outcome, code]), [['stop', 'failed', 'HTTP_401']]);
	runner.deathAnswer = { applied: true, where: 'music', line: 'the bot left voice, its queue cleared' };
	await die(h, key, { source: 'Bob' });
	assert.deepStrictEqual(await settledPosts(h), [`${DEATH} \`${SLOT}\` got a DeathLink from \`Bob\`: the Plex stream of **The Matrix (1999)** could not be stopped (HTTP_401) and the bot left voice, its queue cleared.`]);
	assert.deepStrictEqual(deathsIn(h).slice(-1)[0].what, ['voice']);
	assert.strictEqual(runtime(h, key).deathUntil, h.clock + 10 * MIN);
	assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }), true, 'a stop Plex refused keeps its bot-stop note');
});

test('a Plex stop that finds the stream gone, or on another title, adds no words: beside the bot leaving voice no Plex clause, alone no line, no window and no pair', async (t) => {
	const plexEvents = (h) => h.events.filter((e) => e.kind === 'apmedia-plex').map((e) => [e.action, e.outcome, e.code]);
	for (const code of ['GONE', 'MOVED']) {
		const voice = await deathSetup(t, { switches: ['stops'] });
		voice.plex.stopAnswer = { stopped: false, how: null, code };
		await pollAt(voice.h, 0, [plexRow({ offset: 600000 })]);
		await die(voice.h, voice.key, ALICE);
		assert.deepStrictEqual([stops(voice.plex).length, voice.runner.deaths], [1, [OWNER]], code);
		assert.deepStrictEqual(await settledPosts(voice.h), [`${DEATH} \`${SLOT}\` got a DeathLink from \`Alice\` (Alice fell in a pit): the bot left voice, its queue cleared.`], code);
		assert.deepStrictEqual(deathsIn(voice.h).map((e) => [e.outcome, e.what]), [['applied', ['voice']]], code);
		assert.deepStrictEqual(plexEvents(voice.h), [['stop', 'failed', code]], code);
		assert.strictEqual(voice.h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }), false, `${code}: no bot stop`);
		voice.h.game.stop();

		const alone = await deathSetup(t, { switches: ['stops'] });
		alone.runner.deathAnswer = { applied: false, reason: 'absent' };
		alone.plex.stopAnswer = { stopped: false, how: null, code };
		await pollAt(alone.h, 0, [plexRow({ offset: 600000 })]);
		await die(alone.h, alone.key, ALICE);
		assert.deepStrictEqual([await settledPosts(alone.h), outcomes(alone.h), runtime(alone.h, alone.key).deathUntil, alone.h.game._internal.linkSeen(`${OWNER}|${SEED}`)], [[], [[SLOT, 'nothing']], 0, []], code);
		assert.deepStrictEqual(plexEvents(alone.h), [['stop', 'failed', code]], code);
		alone.h.game.stop();
	}
});

// The bug (follow-up G2): a stop answered MOVED after its terminate went out took its bot-stop note
// back, so the title the person left read as their walk-out.
test('a Plex stop answered gone or on another title adds no words and acts on nothing, sent or not; one that went out keeps its bot-stop note, one that sent nothing takes it back', async (t) => {
	for (const answer of [{ code: 'MOVED', sent: true }, { code: 'GONE', sent: true }, { code: 'MOVED', sent: false }, { code: 'GONE', sent: false }]) {
		const what = JSON.stringify(answer);
		const voice = await deathSetup(t, { switches: ['stops'] });
		voice.plex.stopAnswer = { stopped: false, how: null, ...answer };
		await pollAt(voice.h, 0, [plexRow({ offset: 600000 })]);
		await die(voice.h, voice.key, ALICE);
		assert.deepStrictEqual(await settledPosts(voice.h), [`${DEATH} \`${SLOT}\` got a DeathLink from \`Alice\` (Alice fell in a pit): the bot left voice, its queue cleared.`], what);
		assert.deepStrictEqual(deathsIn(voice.h).map((e) => [e.outcome, e.what]), [['applied', ['voice']]], what);
		assert.deepStrictEqual(voice.h.events.filter((e) => e.kind === 'apmedia-plex'), [{ kind: 'apmedia-plex', slot: SLOT, action: 'stop', product: 'Plex HTPC', outcome: 'failed', code: answer.code }], what);
		assert.strictEqual(voice.h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }), answer.sent, `${what}: the bot-stop note`);
		voice.h.game.stop();

		const alone = await deathSetup(t, { switches: ['stops'] });
		alone.runner.deathAnswer = { applied: false, reason: 'absent' };
		alone.plex.stopAnswer = { stopped: false, how: null, ...answer };
		await pollAt(alone.h, 0, [plexRow({ offset: 600000 })]);
		await die(alone.h, alone.key, ALICE);
		assert.deepStrictEqual([await settledPosts(alone.h), outcomes(alone.h), runtime(alone.h, alone.key).deathUntil], [[], [[SLOT, 'nothing']], 0], what);
		assert.strictEqual(alone.h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }), answer.sent, `${what}: the bot-stop note`);
		alone.h.game.stop();
	}
});

test('DeathLink switched off over the seed\'s death_link, traps off, and a stale or duplicate slot ignore a death; voice traps off skip the voice', async (t) => {
	const off = await deathSetup(t);
	await off.h.game.setSwitch(off.key, 'deathlink', 'off');
	await die(off.h, off.key, ALICE);
	assert.deepStrictEqual([off.runner.deaths, deathsIn(off.h)], [[], []]);
	const traps = await deathSetup(t, { config: { apMediaTraps: false } });
	await die(traps.h, traps.key, ALICE);
	assert.deepStrictEqual([traps.runner.deaths, outcomes(traps.h)], [[], [[SLOT, 'off']]]);
	const voice = await deathSetup(t, { config: { apMediaVoiceTraps: false }, switches: ['stops'] });
	await pollAt(voice.h, 0, [plexRow({ offset: 600000 })]);
	await die(voice.h, voice.key, ALICE);
	assert.deepStrictEqual([voice.runner.deaths, stops(voice.plex).length], [[], 1]);
	const stale = await deathSetup(t);
	stale.h.store.bindings.patch(stale.key, { state: 'stale', stateDetail: { reason: 'seed', at: stale.h.clock } });
	await die(stale.h, stale.key, ALICE);
	const dup = await deathSetup(t);
	dup.h.store.bindings.patch(dup.key, { state: 'refused', stateDetail: { reason: 'duplicate', errors: ['watch #1'], at: dup.h.clock } });
	await die(dup.h, dup.key, ALICE);
	assert.deepStrictEqual([stale.runner.deaths, deathsIn(stale.h), dup.runner.deaths, deathsIn(dup.h)], [[], [], [], []]);
});

async function twoSlots(t, { twoWatches = false, friend = false, config = {}, name = SLOT } = {}) {
	const runner = fakeRunner();
	const plex = fakePlexControl();
	const slots = [{ name, game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }, { name: 'ZackTwo', game: 'Plex Media' }];
	if (friend) slots.push({ name: 'FriendPlex', game: 'Plex Media' });
	const start = [...START, { item: unit(5), flags: 1 }];
	const h = await setup(t, {
		sd: slotData(LINKED),
		start,
		config: { apMediaPlexOwnPlayers: ['htpc-1'], ...config },
		room: { known: true, slots: Object.fromEntries(slots.map((s) => [s.name, s.game])) },
		server: {
			slots,
			slotData: { 1: slotData(LINKED), 3: slotData(LINKED), 4: slotData(LINKED) },
			locations: { 1: ALL_LOCATIONS, 3: ALL_LOCATIONS, 4: ALL_LOCATIONS },
			startInventory: { 1: start, 3: start, 4: start },
		},
		game: { Client: LinkClient, trapRunner: runner, plexControl: plex, plexConfig: { homeOwnerToken: 'x' }, trapTimers: handTimers() },
	});
	plex.now = () => h.clock;
	const one = await linkSlot(h, { slot: name });
	if (twoWatches) h.monitor.set(1, { target: h.server.target });
	const link = async (watchId, slot, userId) => {
		const res = await h.game.link({ watchId, slot, userId, by: OWNER });
		assert.ok(res.ok, res.message);
		await waitFor(() => h.game.status(res.binding.key).bindings[0].inventoryKnown, `${slot}'s inventory`);
		await h.game._internal.idle();
		return res.binding.key;
	};
	const two = await link(twoWatches ? 1 : 0, 'ZackTwo', OWNER);
	const out = { h, one, two, runner, plex };
	if (friend) out.friend = await link(0, 'FriendPlex', FRIEND);
	await settledPosts(h);
	return out;
}

/** One bounce reaching every listed slot's client, as the room routes one. */
async function bounce(h, keys, death) {
	for (const key of keys) runtime(h, key).client.emit('death', death);
	await settle(h, ...keys);
}

test('one death reaching two of the owner\'s slots in one room makes the bot leave voice once, on one watch or two', async (t) => {
	for (const twoWatches of [false, true]) {
		const { h, one, two, runner } = await twoSlots(t, { twoWatches });
		await bounce(h, [one, two], { time: h.clock / 1000, ...ALICE });
		assert.deepStrictEqual(runner.deaths, [OWNER], `two watches: ${twoWatches}`);
		assert.deepStrictEqual(outcomes(h), [[SLOT, 'applied'], ['ZackTwo', 'seen']], 'the second copy waits for the first one\'s outcome');
		const posts = await settledPosts(h);
		assert.strictEqual(posts.length, 1);
		assert.ok(posts[0].endsWith('the bot left voice, its queue cleared.'), posts[0]);
		h.game.stop();
	}
});

test('a death inside the person\'s window is taken by the slot the room reached first, and their other slot reads it seen', async (t) => {
	for (const twoWatches of [false, true]) {
		const { h, one, two, runner } = await twoSlots(t, { twoWatches });
		await bounce(h, [one, two], { time: h.clock / 1000, ...ALICE });
		h.clock += 5 * MIN;
		await bounce(h, [one, two], { time: h.clock / 1000, source: 'Bob', cause: 'Bob drowned' });
		assert.deepStrictEqual([runner.deaths, outcomes(h).slice(2)], [[OWNER], [[SLOT, 'cooldown'], ['ZackTwo', 'seen']]], `two watches: ${twoWatches}`);
		assert.deepStrictEqual(h.game._internal.linkSeen(`${OWNER}|${SEED}`), [{ source: 'Alice', time: (h.clock - 5 * MIN) / 1000 }, { source: 'Bob', time: h.clock / 1000 }]);
		h.game.stop();
	}
});

test('a second death a minute after the first acts in neither order the room sends it in: one window for the person in the room', async (t) => {
	for (const order of ['same', 'flipped']) {
		const { h, one, two, runner } = await twoSlots(t);
		const first = h.clock;
		await bounce(h, [one, two], { time: h.clock / 1000, ...ALICE });
		h.clock += MIN;
		await bounce(h, order === 'same' ? [one, two] : [two, one], { time: h.clock / 1000, source: 'Bob', cause: 'Bob drowned' });
		assert.deepStrictEqual(runner.deaths, [OWNER], order);
		const second = order === 'same' ? [[SLOT, 'cooldown'], ['ZackTwo', 'seen']] : [['ZackTwo', 'cooldown'], [SLOT, 'seen']];
		assert.deepStrictEqual(outcomes(h), [[SLOT, 'applied'], ['ZackTwo', 'seen'], ...second], order);
		assert.deepStrictEqual([runtime(h, one).deathUntil, runtime(h, two).deathUntil], [first + 10 * MIN, first + 10 * MIN], 'read through either slot');
		assert.strictEqual((await settledPosts(h)).length, 1);
		h.game.stop();
	}
});

test('a slot that finds nothing to act on leaves the death to the person\'s other slot, whose movie stops in either order', async (t) => {
	for (const order of ['one-first', 'two-first']) {
		const { h, one, two, runner, plex } = await twoSlots(t);
		runner.deathAnswer = { applied: false, reason: 'absent' };
		assert.strictEqual((await h.game.setSwitch(two, 'stops', 'on')).ok, true);
		await settledPosts(h);
		await pollAt(h, 0, [plexRow({ offset: 600000 })]);
		await bounce(h, order === 'one-first' ? [one, two] : [two, one], { time: h.clock / 1000, ...ALICE });
		assert.strictEqual(stops(plex).length, 1, order);
		assert.deepStrictEqual(outcomes(h), order === 'one-first' ? [[SLOT, 'nothing'], ['ZackTwo', 'applied']] : [['ZackTwo', 'applied'], [SLOT, 'seen']], order);
		assert.deepStrictEqual(await settledPosts(h), [`${DEATH} \`ZackTwo\` got a DeathLink from \`Alice\` (Alice fell in a pit): the Plex stream of **The Matrix (1999)** stopped.`], order);
		h.game.stop();
	}
});

test('the person\'s copies wait on one queue: Bob\'s death reaching the other slot first waits for Alice\'s stop, then reads cooldown', async (t) => {
	const { h, one, two, runner, plex } = await twoSlots(t);
	for (const key of [one, two]) assert.strictEqual((await h.game.setSwitch(key, 'stops', 'on')).ok, true);
	await settledPosts(h);
	runner.deathAnswer = { applied: false, reason: 'absent' };
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	const held = [];
	plex.stopAnswer = () => new Promise((resolve) => held.push(resolve));
	const alice = { time: h.clock / 1000, ...ALICE };
	runtime(h, one).client.emit('death', alice);
	runtime(h, two).client.emit('death', alice);
	await h.game._internal.idle();
	await waitFor(() => held.length > 0, 'the first stop to reach Plex');
	h.clock += 1000;
	const bob = { time: h.clock / 1000, source: 'Bob', cause: 'Bob drowned' };
	runtime(h, two).client.emit('death', bob);
	runtime(h, one).client.emit('death', bob);
	await h.game._internal.idle();
	await new Promise((resolve) => setImmediate(resolve));
	assert.strictEqual(stops(plex).length, 1, 'nothing else acts while the first waits');
	for (const release of held) release({ stopped: true, how: 'terminate', code: null });
	await settle(h, one, two);
	assert.strictEqual(stops(plex).length, 1);
	assert.deepStrictEqual(outcomes(h), [[SLOT, 'applied'], ['ZackTwo', 'seen'], ['ZackTwo', 'cooldown'], [SLOT, 'seen']]);
	assert.strictEqual((await settledPosts(h)).length, 1);
});

test('traps off drop a death on each of the person\'s slots and leave its pair untaken', async (t) => {
	const { h, one, two, runner } = await twoSlots(t, { config: { apMediaTraps: false } });
	await bounce(h, [one, two], { time: h.clock / 1000, ...ALICE });
	assert.deepStrictEqual([runner.deaths, outcomes(h), h.game._internal.linkSeen(`${OWNER}|${SEED}`)], [[], [[SLOT, 'off'], ['ZackTwo', 'off']], []]);
});

test('a voice cut\'s death coming back to the game\'s other slots is its own: no runner, no Plex stop, no line, no cooldown', async (t) => {
	const { h, one, two, friend, runner, plex } = await twoSlots(t, { friend: true });
	await h.game.linkAccount(FRIEND, { accountId: 7, name: 'Friend', by: OWNER });
	await h.game.grantConsent(FRIEND);
	assert.strictEqual((await h.game.setSwitch(friend, 'stops', 'on')).ok, true);
	await pollAt(h, 0, [plexRow({ user: { id: '7', title: 'Friend' }, offset: 600000, machine: 'friend-tv', product: 'Roku', local: false })]);
	assert.strictEqual(h.game.plexSessions(friend)[0].entryKey, 'movie|plex://movie/5d7768b2');
	h.game._internal.voiceCut({ cut: 'skip', paused: false, whole: false, userIds: [OWNER], ratingKey: 25006, partId: 250011, artist: 'Artist A', title: 'Song A', fromMs: 0, toMs: 72000, heardMs: 72000, guildId: 'g1', channelId: 'c1', at: h.clock });
	await h.game._internal.idle();
	const [mine] = runtime(h, one).client.deathsSent;
	assert.ok(mine, 'the first slot sent the voice cut\'s death');
	await settledPosts(h);
	const own = { time: mine.time, source: SLOT, cause: mine.cause };
	await bounce(h, [two, friend], own);
	assert.deepStrictEqual([runner.deaths, stops(plex), await settledPosts(h)], [[], [], []]);
	assert.deepStrictEqual(outcomes(h), [['ZackTwo', 'own'], ['FriendPlex', 'own']]);
	assert.deepStrictEqual([runtime(h, two).deathUntil, runtime(h, friend).deathUntil], [0, 0]);
	await bounce(h, [two], { time: mine.time + 1, source: SLOT, cause: 'ZackPlex walked out of The Matrix (1999) at 54:24.' });
	assert.deepStrictEqual(runner.deaths, [OWNER], 'a walk-out\'s death from the first slot still acts on the second');
});

test('a voice cut\'s death from a slot whose name holds two spaces in a row still reads own when it comes back', async (t) => {
	const name = 'Zack  Plex';
	const { h, one, two, runner } = await twoSlots(t, { name });
	h.game._internal.voiceCut({ cut: 'skip', paused: false, whole: false, userIds: [OWNER], ratingKey: 25006, partId: 250011, artist: 'Artist A', title: 'Song A', fromMs: 0, toMs: 72000, heardMs: 72000, guildId: 'g1', channelId: 'c1', at: h.clock });
	await h.game._internal.idle();
	const [mine] = runtime(h, one).client.deathsSent;
	assert.ok(mine, 'the first slot sent the voice cut\'s death');
	await bounce(h, [two], { time: mine.time, source: name, cause: mine.cause });
	assert.deepStrictEqual([runner.deaths, deathsIn(h).map((e) => [e.slot, e.from, e.outcome])], [[], [['ZackTwo', 'Zack Plex', 'own']]]);
});

test('turning DeathLink on while connected tells the room once; a first Connected with death_link in its slot_data does too', async (t) => {
	const plain = await deathSetup(t, { sd: slotData() });
	const client = runtime(plain.h, plain.key).client;
	assert.deepStrictEqual(client.tagUpdates, [[]], 'the Connected that took the seed');
	await plain.h.game.setSwitch(plain.key, 'deathlink', 'on');
	assert.deepStrictEqual(client.tagUpdates, [[], ['DeathLink']]);
	await plain.h.game.setSwitch(plain.key, 'traplink', 'on');
	assert.deepStrictEqual(client.tagUpdates.slice(-1), [['DeathLink', 'TrapLink']]);
	const seeded = await deathSetup(t);
	assert.deepStrictEqual(runtime(seeded.h, seeded.key).client.tagUpdates, [['DeathLink']]);
});

test('the game tells the relay which deaths are its own: a slot bound on that watch, on the room\'s seed, whose lines post (7.4)', async (t) => {
	const { h, key } = await deathSetup(t);
	const { describer } = h.monitor.describers.find((d) => d.game === 'Plex Media');
	assert.strictEqual(typeof describer.bound, 'function');
	assert.strictEqual(describer.bound({ watchId: 0, seedName: 'Seed_PLEX', slot: 'zackplex', slotId: 1 }), true);
	assert.strictEqual(describer.bound({ watchId: 1, seedName: 'Seed_PLEX', slot: SLOT, slotId: 1 }), false, 'another watch of the room');
	assert.strictEqual(describer.bound({ watchId: 0, seedName: 'Seed_OTHER', slot: SLOT, slotId: 1 }), false, 'the slot\'s name on another seed');
	assert.strictEqual(describer.bound({ watchId: 0, seedName: 'Seed_PLEX', slot: 'Watcher', slotId: 2 }), false);
	assert.strictEqual(describer.bound({ watchId: 0, seedName: null, slot: SLOT }), true);
	assert.strictEqual(describer.bound(null), false);
	h.config.apMediaAnnounce = 'off';
	assert.strictEqual(describer.bound({ watchId: 0, seedName: 'Seed_PLEX', slot: SLOT, slotId: 1 }), false, 'the server\'s announcements off: the relay shows it');
	h.config.apMediaAnnounce = 'all';
	assert.strictEqual((await h.game.setAnnounce(key, false)).ok, true);
	assert.strictEqual(describer.bound({ watchId: 0, seedName: 'Seed_PLEX', slot: SLOT, slotId: 1 }), false, 'the slot muted: the relay shows it');
});

// --- a halt while a death waits for Plex ---------------------------------------------------

/** The harness bot playing two songs in voice with the owner listening; stop() is recorded. */
function playMusic(bot) {
	bot.voiceChannel = { id: 'c1', guild: { id: 'g1' } };
	bot.isPlaying = true;
	bot.songQueue = [{ title: 'Song A' }, { title: 'Song B' }];
	bot.stops = [];
	bot.stop = (...args) => { bot.stops.push(args); };
	bot.inVoice.add(OWNER);
	return bot;
}

/** The real trap runner, counted as the game makes it, over the harness bot playing music. */
async function haltSetup(t, switches) {
	const made = [];
	const plex = fakePlexControl();
	const h = await setup(t, {
		sd: slotData(LINKED),
		config: { apMediaPlexOwnPlayers: ['htpc-1'] },
		game: {
			Client: LinkClient,
			trapRunner: (opts) => {
				const r = createTrapRunner(opts);
				made.push(r);
				return r;
			},
			plexControl: plex,
			plexConfig: { homeOwnerToken: 'x' },
			trapTimers: handTimers(),
		},
	});
	plex.now = () => h.clock;
	const key = await linkSlot(h);
	for (const name of switches) assert.strictEqual((await h.game.setSwitch(key, name, 'on')).ok, true);
	await settledPosts(h);
	playMusic(h.bot);
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	return { h, key, plex, made };
}

test('apMediaEnabled turned off while a death\'s Plex stop or pause waits: no runner, no leave, no window and no line', async (t) => {
	for (const [name, switches] of [['stop', ['stops']], ['pause', ['control']]]) {
		const { h, key, plex, made } = await haltSetup(t, switches);
		const held = [];
		plex.stopAnswer = () => new Promise((resolve) => held.push(resolve));
		plex.pauseNow = async (session) => {
			plex.calls.push({ call: 'pauseNow', sessionId: session.sessionId });
			return new Promise((resolve) => held.push(resolve));
		};
		runtime(h, key).client.emit('death', { time: h.clock / 1000, ...ALICE });
		await h.game._internal.idle();
		await waitFor(() => held.length === 1, `the ${name} to reach Plex`);
		h.config.apMediaEnabled = false;
		h.configStore.fire('apMediaEnabled', false);
		const runners = made.length;
		held[0](name === 'stop' ? { stopped: true, how: 'terminate', code: null } : { paused: true, code: null });
		await settle(h, key);
		assert.deepStrictEqual([made.length - runners, h.bot.stops.length, h.bot.songQueue.length, runtime(h, key).deathUntil], [0, 0, 2, 0], name);
		assert.deepStrictEqual(deathsIn(h).map((e) => e.outcome), ['off'], name);
		h.config.apMediaEnabled = true;
		h.configStore.fire('apMediaEnabled', true);
		assert.deepStrictEqual((await settledPosts(h)).filter((p) => p.includes('DeathLink')), [], `${name}: no line held for the next start`);
		h.game.stop();
	}
});

test('a /restart while a death\'s Plex stop waits: the new run takes no part of it, though the person listens to the new bot', async (t) => {
	const { h, key, plex } = await haltSetup(t, ['stops']);
	let release;
	plex.stopAnswer = () => new Promise((resolve) => { release = resolve; });
	runtime(h, key).client.emit('death', { time: h.clock / 1000, ...ALICE });
	await h.game._internal.idle();
	await waitFor(() => typeof release === 'function', 'the stop to reach Plex');
	h.game.stop();
	const bot = playMusic(fakeBot());
	h.game.start({ discord: h.discord, bot });
	await h.game._internal.idle();
	release({ stopped: true, how: 'terminate', code: null });
	await settle(h, key);
	assert.deepStrictEqual([bot.stops.length, bot.songQueue.length, runtime(h, key).deathUntil], [0, 2, 0]);
	assert.deepStrictEqual(deathsIn(h).map((e) => e.outcome), ['off']);
	assert.deepStrictEqual((await settledPosts(h)).filter((p) => p.includes('DeathLink')), []);
});

test('the copy of a halted death queued on the person\'s other slot acts in no later run: after a /restart or apMediaEnabled off and on, nothing reaches voice', async (t) => {
	for (const via of ['restart', 'config']) {
		const { h, one, two, runner, plex } = await twoSlots(t);
		assert.strictEqual((await h.game.setSwitch(one, 'stops', 'on')).ok, true);
		await settledPosts(h);
		await pollAt(h, 0, [plexRow({ offset: 600000 })]);
		let release;
		plex.stopAnswer = () => new Promise((resolve) => { release = resolve; });
		const alice = { time: h.clock / 1000, ...ALICE };
		runtime(h, one).client.emit('death', alice);
		runtime(h, two).client.emit('death', alice);
		await h.game._internal.idle();
		await waitFor(() => typeof release === 'function', `${via}: the stop to reach Plex`);
		assert.deepStrictEqual(runner.deaths, [], via);
		if (via === 'restart') {
			h.game.stop();
			h.game.start({ discord: h.discord, bot: fakeBot() });
		} else {
			h.config.apMediaEnabled = false;
			h.configStore.fire('apMediaEnabled', false);
			h.config.apMediaEnabled = true;
			h.configStore.fire('apMediaEnabled', true);
		}
		await h.game._internal.idle();
		release({ stopped: true, how: 'terminate', code: null });
		await settle(h, one, two);
		assert.deepStrictEqual([runner.deaths, stops(plex).length, outcomes(h)], [[], 1, [[SLOT, 'off'], ['ZackTwo', 'off']]], via);
		assert.deepStrictEqual([runtime(h, two).deathUntil, h.game._internal.linkSeen(`${OWNER}|${SEED}`)], [0, []], via);
		assert.deepStrictEqual((await settledPosts(h)).filter((p) => p.includes('DeathLink')), [], via);
		h.game.stop();
	}
});

test('a second death the slot received before a /restart, queued behind the halted one, acts in no later run and reads off, DeathLink turned off since or not', async (t) => {
	for (const deathlinkOff of [false, true]) {
		const { h, key, runner, plex } = await deathSetup(t, { switches: ['stops'] });
		await pollAt(h, 0, [plexRow({ offset: 600000 })]);
		let release;
		let asked = 0;
		plex.stopAnswer = () => {
			asked += 1;
			return asked === 1 ? new Promise((resolve) => { release = resolve; }) : { stopped: true, how: 'terminate', code: null };
		};
		runtime(h, key).client.emit('death', { time: h.clock / 1000, ...ALICE });
		await h.game._internal.idle();
		await waitFor(() => typeof release === 'function', 'the stop to reach Plex');
		h.clock += 1000;
		runtime(h, key).client.emit('death', { time: h.clock / 1000, source: 'Bob', cause: 'Bob drowned' });
		await h.game._internal.idle();
		h.game.stop();
		h.game.start({ discord: h.discord, bot: fakeBot() });
		await h.game._internal.idle();
		if (deathlinkOff) assert.strictEqual((await h.game.setSwitch(key, 'deathlink', 'off')).ok, true);
		release({ stopped: true, how: 'terminate', code: null });
		await settle(h, key);
		assert.deepStrictEqual([runner.deaths, stops(plex).length, deathsIn(h).map((e) => [e.from, e.outcome])], [[], 1, [['Alice', 'off'], ['Bob', 'off']]], `DeathLink off: ${deathlinkOff}`);
		assert.deepStrictEqual([runtime(h, key).deathUntil, (await settledPosts(h)).filter((p) => p.includes('DeathLink'))], [0, []], `DeathLink off: ${deathlinkOff}`);
		h.game.stop();
	}
});

// --- the room's text ---------------------------------------------------------------------

test('a 2,000-character source holding backticks and a newline posts one line whose code span closes, and the record and linkSeen keep the same cut text', async (t) => {
	const { h, key, runner } = await deathSetup(t);
	const source = `\`[open me](https://example.com/x)\` **loud**\n# Big ${'A'.repeat(2000)}`;
	await die(h, key, { source, cause: 'c' });
	assert.deepStrictEqual(runner.deaths, [OWNER]);
	const shown = links.plainText(source, 100);
	assert.deepStrictEqual([[...shown].length, shown.includes('\n')], [100, false]);
	const posts = await settledPosts(h);
	assert.strictEqual(posts.length, 1);
	const [line] = posts;
	assert.ok(!line.includes('\n'), line);
	assert.strictEqual((line.match(/`/g) || []).length, 4, line);
	assert.strictEqual(line, `${DEATH} \`${SLOT}\` got a DeathLink from \`${shown.replace(/`/g, '\'')}\` (c): the bot left voice, its queue cleared.`);
	assert.deepStrictEqual(deathsIn(h).map((e) => [e.from, e.outcome]), [[shown, 'applied']]);
	assert.deepStrictEqual(h.game._internal.linkSeen(`${OWNER}|${SEED}`).map((p) => p.source), [shown]);
});

test('a halt clears linkSeen, and unlinking a person\'s last slot on a seed drops their pairs and window there', async (t) => {
	const { h, one, two, runner } = await twoSlots(t);
	await bounce(h, [one, two], { time: h.clock / 1000, ...ALICE });
	const person = `${OWNER}|${SEED}`;
	assert.strictEqual(h.game._internal.linkSeen(person).length, 1);
	h.game.stop();
	assert.deepStrictEqual(h.game._internal.linkSeen(person), [], 'the halt');
	h.game.start({ discord: h.discord, bot: h.bot });
	await h.game._internal.idle();
	await waitFor(() => runtime(h, one).client && runtime(h, one).client.isReady && runtime(h, two).client && runtime(h, two).client.isReady, 'both slots back');
	h.clock += MIN;
	await bounce(h, [one, two], { time: h.clock / 1000, source: 'Bob', cause: 'Bob drowned' });
	assert.deepStrictEqual([runner.deaths.length, h.game._internal.linkSeen(person).map((p) => p.source)], [1, ['Bob']], 'the window outlives the halt');
	assert.strictEqual((await h.game.unlink(one, OWNER)).ok, true);
	assert.deepStrictEqual([h.game._internal.linkSeen(person).map((p) => p.source), runtime(h, two).deathUntil > h.clock], [['Bob'], true], 'ZackTwo still holds the seed');
	assert.strictEqual((await h.game.unlink(two, OWNER)).ok, true);
	assert.deepStrictEqual(h.game._internal.linkSeen(person), [], 'the last slot');
	const again = await linkSlot(h);
	h.clock += MIN;
	await bounce(h, [again], { time: h.clock / 1000, source: 'Carol', cause: 'Carol fell' });
	assert.strictEqual(runner.deaths.length, 2, 'a slot linked again has no window from before');
});
