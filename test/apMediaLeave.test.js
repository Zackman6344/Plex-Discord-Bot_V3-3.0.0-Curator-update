// I31 (spec 6.3): the polite exit. leave() gives a slot up: one chat line in the room, and the
// minute's tick sends its open titles' checks itself, one whole title every 15 minutes (priority
// hints, other hints, other players' key items, then list order), quietly, until every location of
// the list is checked; Buffering pauses it, a title whose rights are out waits, and a held check
// keeps it running. While it runs the goal counts every finished title, collected ones too (D26).
// With Buffering in force the start reply, the question and the status line (the last two from
// commands/apmedia.js/leave.js) name the time the first title goes: the hold's end when that end
// lets no held check go, 15 minutes after it when it does, and the rights' return when every open
// title's comes later than that.
//
// Harness: test/helpers/apMediaHarness.js with the trap timers fired by hand (the minute's tick is
// fire(60000) after h.clock moves) on slot_data_mixed.json, where the Matrix, Halloween and
// Halloween [2003] are open at the start, in that list order. Another player's collect is the
// stand-in room's checkFromElsewhere, made after linkSlot returns. Emoji are built from char codes.

const test = require('node:test');
const assert = require('node:assert');
const {
	contracts, ApMediaClient, setup, linkSlot, settledPosts, runtime, row, receive, waitFor, slotData, historyEvent, sessionSpan,
	reconnectNow, handTimers, startApMediaServer, loc, unit, WILD, MATRIX, HALLOWEEN, N1917, ALL_LOCATIONS, START,
	SLOT, SEED, OWNER, FRIEND, MIN_MS,
} = require('./helpers/apMediaHarness.js');
const { questionText, statusText } = require('../commands/apmedia.js/leave.js');

const DOOR = String.fromCodePoint(0x1f6aa);
const CHECK = String.fromCharCode(0x2705);
const GREEN = String.fromCodePoint(0x1f7e2);
const MATRIX_KEY = 'movie|plex://movie/5d7768b2';
const H2003 = { key: 'movie|rk:2003', ids: [63, 64, 65, 66, 67, 68, 69].map(loc) };
const SAY = 'Leaving this seed: the bot sends my open titles\' checks itself now, one title every 15 minutes, hinted ones first.';
const START_LINE = `${DOOR} \`${SLOT}\` is leaving the seed: the bot sends its open titles' checks, one title every 15 minutes, hinted ones first, until nothing on its list is left to check.`;
const IDLE_LINE = `${DOOR} \`${SLOT}\` has sent every open title; the rest go out as items open them.`;
const doneLine = (n) => `${DOOR} \`${SLOT}\` has left the seed: every title on its list is checked (the bot sent ${n}).`;
const stopLine = (titles, checks) => `${DOOR} \`${SLOT}\` stopped leaving after ${titles} (${checks}).`;
const POLITE = ' Its polite exit stops with it.';
const OLD_SEED = ' Its polite exit ended with the old seed.';
const AWAY = { kind: 'direct', host: '127.0.0.1', port: 9 };
const statusUpdates = (h) => h.server.received.filter((p) => p.cmd === 'StatusUpdate').length;
const locationChecks = (h) => h.server.received.filter((p) => p.cmd === 'LocationChecks').map((p) => p.locations);
const leaveEvents = (h) => h.events.filter((e) => e.kind === 'apmedia-leave').map(({ kind, ...rest }) => rest);
const lines = async (h) => (await settledPosts(h)).flatMap((post) => post.split('\n'));

async function leaveSetup(t, { sd = slotData(), game = {}, server = {}, user = OWNER, watch = {} } = {}) {
	const trapTimers = handTimers();
	const h = await setup(t, { sd, server, watch, game: { trapTimers, ...game } });
	h.trapTimers = trapTimers;
	const key = await linkSlot(h, { user });
	await settledPosts(h);
	return { h, key };
}

/** The clock moved on, the minute's tick fired, and what it sent has reached the stand-in room. */
async function tick(h, minutes = 1) {
	h.clock += minutes * MIN_MS;
	h.trapTimers.fire(60000);
	await h.game._internal.trapsIdle();
	await new Promise((resolve) => setTimeout(resolve, 40));
	await h.game._internal.idle();
}

async function settle(h) {
	await h.game._internal.idle();
	await new Promise((resolve) => setTimeout(resolve, 40));
	await h.game._internal.idle();
}

async function elsewhere(h, key, ids) {
	h.server.checkFromElsewhere(1, ids);
	await waitFor(() => ids.every((id) => runtime(h, key).checked.has(id)), 'the room\'s checks');
	await h.game._internal.idle();
}

async function dropAndReconnect(h, key) {
	const client = runtime(h, key).client;
	for (const socket of h.server.clientsOn(1)) socket.socket.terminate();
	await waitFor(() => !client.connected, 'the drop');
	reconnectNow(client);
	await waitFor(() => client.connected && client.inventoryKnown, 'the reconnect');
	await settle(h);
}

function restart(h, more = {}) {
	h.game.stop();
	h.game = h.make(more);
	h.game.start({ discord: h.discord, bot: h.bot });
}

// --- the start and the steps -------------------------------------------------------------------

test('a leave stores its state, says one room line, sends nothing before the first tick, then one whole title a tick every 15 minutes, quietly', async (t) => {
	const { h, key } = await leaveSetup(t);
	await h.game.creditManual(key, MATRIX_KEY, { atMs: '16m' });
	await settle(h);
	await settledPosts(h);
	const lastCredit = h.store.bindings.get(key).lastCredit;
	h.monitor.setHints([
		{ finder: SLOT, receiver: 'Watcher', item: 'Key', location: loc(64), priority: true },
		{ finder: SLOT, receiver: 'Watcher', item: 'Map', location: loc(58), priority: false },
		{ finder: SLOT, receiver: 'Watcher', item: 'Trap', location: loc(49), status: 20, avoid: true },
		{ finder: SLOT, receiver: 'Ann', item: 'Map', location: loc(50), done: true },
	]);
	const sent = locationChecks(h).length;
	const res = await h.game.leave(key, { by: OWNER });
	assert.deepStrictEqual(res, { ok: true, message: `${DOOR} \`${SLOT}\` is leaving: the first title goes out within a minute.` });
	assert.deepStrictEqual(h.store.bindings.get(key).leave, { at: h.clock, by: OWNER, next: h.clock, titles: 0, checks: 0, said: true, idle: false, seed: SEED });
	await settle(h);
	assert.deepStrictEqual(h.server.said.map((s) => s.text), [SAY]);
	assert.deepStrictEqual(await lines(h), [START_LINE]);
	assert.strictEqual(locationChecks(h).length, sent, 'nothing before the first tick');

	await tick(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [H2003.ids], 'the priority-hinted title, whole');
	assert.deepStrictEqual(await lines(h), [], 'no line per title');
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual(b.lastCredit, lastCredit, 'lastCredit stays the player\'s own');
	assert.strictEqual(b.ownAt, lastCredit.at, 'and ownAt stays in step with it');
	assert.deepStrictEqual([b.leave.titles, b.leave.checks, b.leave.next], [1, 7, h.clock + 15 * MIN_MS]);
	await tick(h, 14);
	assert.strictEqual(locationChecks(h).length, sent + 1, '14 minutes on, nothing more');
	await tick(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent + 1), [HALLOWEEN.ids], 'then the other hinted title');
	await tick(h, 15);
	assert.deepStrictEqual(locationChecks(h).slice(sent + 2), [MATRIX.ids.filter((id) => id !== loc(48))], 'avoid and done hints are passed over');
	assert.deepStrictEqual(leaveEvents(h).map((e) => [e.step, e.title || null, e.sent ?? null]), [
		['start', null, null], ['title', 'Halloween (2018)', 7], ['title', 'Halloween (2018)', 7], ['title', 'The Matrix (1999)', 8],
	]);
});

test('a connected slot with waiting off scouts once at the start, and a title holding another player\'s key item goes before an unhinted one earlier in the list', async (t) => {
	const placements = { [loc(63)]: { item: 77, player: 2, flags: 1 } };
	for (const done of [false, true]) {
		const { h, key } = await leaveSetup(t, { server: { placements } });
		if (done) h.monitor.done.add(2);
		await h.game.leave(key, { by: OWNER });
		await waitFor(() => runtime(h, key).scout, 'the room\'s answer');
		const scouts = h.server.received.filter((p) => p.cmd === 'LocationScouts');
		assert.strictEqual(scouts.length, 1);
		assert.deepStrictEqual(scouts[0].locations, ALL_LOCATIONS);
		const sent = locationChecks(h).length;
		await tick(h);
		assert.deepStrictEqual(locationChecks(h).slice(sent), [done ? MATRIX.ids : H2003.ids], `receiver done: ${done}`);
	}
});

test('locked titles never go; the idle line posts once, and titles items open later go at the next ticks with no second one', async (t) => {
	const { h, key } = await leaveSetup(t);
	await h.game.leave(key, { by: OWNER });
	await settledPosts(h);
	for (let i = 0; i < 3; i++) await tick(h, i === 0 ? 1 : 15);
	assert.strictEqual(h.store.bindings.get(key).leave.titles, 3);
	await tick(h, 15);
	assert.deepStrictEqual(await lines(h), [IDLE_LINE]);
	assert.strictEqual(h.store.bindings.get(key).leave.idle, true);
	await receive(h, key, unit(10));
	await receive(h, key, unit(11));
	const sent = locationChecks(h).length;
	await tick(h);
	await tick(h, 15);
	await tick(h, 15);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [N1917.ids, [loc(78)]]);
	assert.deepStrictEqual(await lines(h), [], 'no second idle line');
	assert.ok(!locationChecks(h).flat().includes(loc(79)), 'a locked title never goes');
});

test('under bank a locked title holding banked checks keeps the leave idle, with no done line', async (t) => {
	const { h, key } = await leaveSetup(t);
	await h.game.creditManual(key, '1917');
	await settledPosts(h);
	await h.game.leave(key, { by: OWNER });
	await settledPosts(h);
	await tick(h);
	await tick(h, 15);
	await tick(h, 15);
	await tick(h, 15);
	await tick(h, 15);
	assert.deepStrictEqual(await lines(h), [IDLE_LINE]);
	assert.ok(h.store.bindings.get(key).leave, 'still leaving');
});

test('under strict a leave sends every checkpoint of a title and drops its heard ranges, and a goal reached while leaving goes out', async (t) => {
	const { h, key } = await leaveSetup(t, { sd: slotData({ timesanity_strict: true, goal_count: 1 }) });
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 0, 16 * MIN_MS));
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 20 * MIN_MS, 31 * MIN_MS));
	await settle(h);
	assert.ok(h.game._internal.standing(key, MATRIX_KEY).heard.gap, 'a gap holds checkpoints back');
	await h.game.leave(key, { by: OWNER });
	const sent = locationChecks(h).length;
	await tick(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [MATRIX.ids.filter((id) => id !== loc(48))]);
	h.game.stop();
	assert.strictEqual(h.store.bindings.get(key).heard[MATRIX_KEY], undefined);
	assert.strictEqual(statusUpdates(h), 1);
});

// --- holds and rights ----------------------------------------------------------------------------

test('Buffering at the first step holds that title, nothing more goes until it ends, and the next comes 15 minutes after its end', async (t) => {
	const { h, key } = await leaveSetup(t);
	h.store.bindings.patch(key, { holdMs: 30 * MIN_MS });
	await h.game.leave(key, { by: OWNER });
	const sent = locationChecks(h).length;
	await tick(h);
	assert.deepStrictEqual(h.store.bindings.get(key).held, MATRIX.ids);
	await tick(h, 15);
	await tick(h, 14);
	assert.strictEqual(locationChecks(h).length, sent, 'nothing while Buffering runs');
	await tick(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [MATRIX.ids], 'the hold ended in the tick\'s trap check, and nothing more');
	assert.strictEqual(h.store.bindings.get(key).leave.next, h.clock + 15 * MIN_MS);
	await tick(h, 14);
	assert.strictEqual(locationChecks(h).length, sent + 1);
	await tick(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent + 1), [HALLOWEEN.ids]);
});

test('a Remote Control that ends the hold early sends the held title, and the next comes 15 minutes later', async (t) => {
	const { h, key } = await leaveSetup(t);
	h.store.bindings.patch(key, { holdMs: 30 * MIN_MS });
	await h.game.leave(key, { by: OWNER });
	const sent = locationChecks(h).length;
	await tick(h);
	h.clock += 5 * MIN_MS;
	h.server.pushItems(1, [{ item: contracts.IDS.remoteControl, location: 999, player: 2, flags: 1 }]);
	await waitFor(() => h.store.bindings.get(key).held.length === 0, 'the Remote Control');
	await settle(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [MATRIX.ids]);
	assert.strictEqual(h.store.bindings.get(key).leave.next, h.clock + 15 * MIN_MS);
	await tick(h, 14);
	assert.strictEqual(locationChecks(h).length, sent + 1);
	await tick(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent + 1), [HALLOWEEN.ids]);
});

test('a start while Buffering is in force says so, and a title whose rights are out waits until they are back', async (t) => {
	const { h, key } = await leaveSetup(t);
	h.store.bindings.patch(key, { holdUntil: h.clock + 20 * MIN_MS });
	const res = await h.game.leave(key, { by: OWNER });
	assert.strictEqual(res.message, `${DOOR} \`${SLOT}\` is leaving: Buffering pauses it until <t:${Math.floor((h.clock + 20 * MIN_MS) / 1000)}:t>, and its first title goes out then.`, 'nothing held');
	assert.deepStrictEqual([h.game.leaveStatus(key).pausedUntil, h.game.leaveStatus(key).pausedReleases], [h.clock + 20 * MIN_MS, false]);
	h.store.bindings.patch(key, { holdMs: 15 * MIN_MS });
	assert.strictEqual(h.game.leaveStatus(key).holdMs, 0, 'a Buffering waiting under one in force');
	await h.game.leave(key, { by: OWNER, stop: true });
	h.store.bindings.patch(key, { holdUntil: null, holdMs: 0, expired: { [MATRIX_KEY]: h.clock + 45 * MIN_MS } });
	await h.game.leave(key, { by: OWNER });
	const sent = locationChecks(h).length;
	await tick(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [HALLOWEEN.ids], 'the Matrix waits for its rights');
});

test('with every open title\'s rights out the start says so, no idle line posts, and the first title goes once its rights are back', async (t) => {
	const { h, key } = await leaveSetup(t);
	const until = h.clock + 45 * MIN_MS;
	h.store.bindings.patch(key, { expired: { [MATRIX_KEY]: until + 10 * MIN_MS, [HALLOWEEN.key]: until, [H2003.key]: until + 5 * MIN_MS } });
	const res = await h.game.leave(key, { by: OWNER });
	assert.strictEqual(res.message, `${DOOR} \`${SLOT}\` is leaving: every title open now waits for its rights, the first back <t:${Math.floor(until / 1000)}:R>.`);
	const s = h.game.leaveStatus(key);
	assert.deepStrictEqual([s.open, s.rightsUntil], [3, until]);
	await settledPosts(h);
	const sent = locationChecks(h).length;
	await tick(h);
	await tick(h, 15);
	await tick(h, 15);
	assert.strictEqual(locationChecks(h).length, sent);
	assert.deepStrictEqual(await lines(h), [], 'no idle line');
	await tick(h, 15);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [HALLOWEEN.ids]);
});

test('with the rights of its one open title out the start says so in the singular', async (t) => {
	const { h, key } = await leaveSetup(t);
	for (const rk of [2002, 2003]) await h.game._internal.handleEvent(historyEvent(rk));
	await settle(h);
	const until = h.clock + 45 * MIN_MS;
	h.store.bindings.patch(key, { expired: { [MATRIX_KEY]: until } });
	const res = await h.game.leave(key, { by: OWNER });
	assert.strictEqual(res.message, `${DOOR} \`${SLOT}\` is leaving: its one open title waits for its rights, back <t:${Math.floor(until / 1000)}:R>.`);
	const s = h.game.leaveStatus(key);
	assert.deepStrictEqual([s.open, s.rightsUntil], [1, until]);
});

test('with one open title the Buffering start replies read in the singular, and the status line names a hold over its last checks', async (t) => {
	{
		const { h, key } = await leaveSetup(t);
		for (const rk of [2002, 2003]) await h.game._internal.handleEvent(historyEvent(rk));
		await settle(h);
		h.store.bindings.patch(key, { holdMs: 45 * MIN_MS });
		const start = h.clock;
		const end = `<t:${Math.floor((start + 46 * MIN_MS) / 1000)}:t>`;
		const question = questionText(h.game.leaveStatus(key));
		assert.ok(question.endsWith(' Open now: 1 title (9 checks). Buffering holds its checks for 45 minutes.'), question);
		const res = await h.game.leave(key, { by: OWNER });
		assert.strictEqual(res.message, `${DOOR} \`${SLOT}\` is leaving: Buffering holds its one open title's checks for 45 minutes, so they reach the room about ${end}.`);
		await settledPosts(h);
		await tick(h);
		await tick(h, 4);
		assert.strictEqual(statusText(h.game.leaveStatus(key), h.clock), `${DOOR} \`${SLOT}\` started leaving <t:${Math.floor(start / 1000)}:R>: 1 title (9 checks) sent; no open title is left to send, Buffering holds its checks until ${end}, and the rest go as items open them.`);
	}
	{
		const { h, key } = await leaveSetup(t);
		for (const rk of [2002, 2003]) await h.game._internal.handleEvent(historyEvent(rk));
		await settle(h);
		h.store.bindings.patch(key, { holdUntil: h.clock + 20 * MIN_MS });
		const res = await h.game.leave(key, { by: OWNER });
		assert.strictEqual(res.message, `${DOOR} \`${SLOT}\` is leaving: Buffering pauses it until <t:${Math.floor((h.clock + 20 * MIN_MS) / 1000)}:t>, and its one open title goes out then.`);
	}
	{
		const { h, key } = await leaveSetup(t);
		await h.game._internal.handleEvent(historyEvent(2003));
		await settle(h);
		h.store.bindings.patch(key, { holdMs: 20 * MIN_MS });
		await h.game.creditManual(key, MATRIX_KEY);
		await settle(h);
		const start = h.clock;
		assert.deepStrictEqual([h.game.leaveStatus(key).open, h.game.leaveStatus(key).pausedReleases], [1, true]);
		const res = await h.game.leave(key, { by: OWNER });
		assert.strictEqual(res.message, `${DOOR} \`${SLOT}\` is leaving: Buffering holds its checks until <t:${Math.floor((start + 20 * MIN_MS) / 1000)}:t>, and its one open title goes out 15 minutes after that.`);
	}
	const base = { slot: SLOT, since: START, titles: 1, checks: 9, state: 'active', connected: true, known: true, allChecked: false, open: 0, goalSent: false };
	const plain = `${DOOR} \`${SLOT}\` started leaving <t:${Math.floor(START / 1000)}:R>: 1 title (9 checks) sent; no open title is left to send, and the rest go as items open them.`;
	assert.strictEqual(statusText({ ...base, pausedUntil: START + 10 * MIN_MS, pausedReleases: false }, START), plain, 'a hold whose end lets nothing go');
	assert.strictEqual(statusText({ ...base, pausedUntil: null, pausedReleases: false }, START), plain, 'no hold');
});

test('a Buffering that waits for the next credit holds the first title, and the start and leaveStatus say how long', async (t) => {
	const { h, key } = await leaveSetup(t);
	h.store.bindings.patch(key, { holdMs: 45 * MIN_MS });
	assert.strictEqual(h.game.leaveStatus(key).holdMs, 45 * MIN_MS);
	const res = await h.game.leave(key, { by: OWNER });
	assert.strictEqual(res.message, `${DOOR} \`${SLOT}\` is leaving: Buffering holds the first title's checks for 45 minutes, so they reach the room about <t:${Math.floor((h.clock + 46 * MIN_MS) / 1000)}:t>.`);
	assert.deepStrictEqual([h.game.leaveStatus(key).holdMs, h.game.leaveStatus(key).pausedUntil], [45 * MIN_MS, null]);
	const sent = locationChecks(h).length;
	await tick(h);
	assert.strictEqual(locationChecks(h).length, sent, 'held');
	assert.deepStrictEqual([h.game.leaveStatus(key).holdMs, h.game.leaveStatus(key).pausedUntil], [0, h.clock + 45 * MIN_MS]);
	await tick(h, 45);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [MATRIX.ids], 'at the time the start named');
});

/**
 * The question asked before the start, the start's reply, the status line 5 minutes in, and when
 * the leave sends its first title (with what it sent and held), ticking up to `minutes`.
 */
async function threeTexts(h, key, minutes) {
	const question = questionText(h.game.leaveStatus(key));
	const reply = (await h.game.leave(key, { by: OWNER })).message;
	await settledPosts(h);
	let status = null;
	let first = null;
	for (let minute = 1; minute <= minutes && !first; minute++) {
		await tick(h);
		if (minute === 5) status = statusText(h.game.leaveStatus(key), h.clock);
		const title = leaveEvents(h).find((e) => e.step === 'title');
		if (title) first = { at: h.clock, sent: title.sent, held: title.held };
	}
	return { question, reply, status, first };
}

// The bug: the start reply said the first title goes 15 minutes after the hold's end, while a hold
// whose end lets no held check go sends it at that end.
test('a Buffering in force whose end lets no held check go, its held checks checked by another player or under longer rights: the reply, the question and the status line name that end, when the first title goes', async (t) => {
	for (const how of ['checked elsewhere', 'longer rights']) {
		const { h, key } = await leaveSetup(t);
		const holdMs = (how === 'checked elsewhere' ? 20 : 15) * MIN_MS;
		h.store.bindings.patch(key, how === 'checked elsewhere' ? { holdMs } : { holdMs, expired: { [MATRIX_KEY]: h.clock + 45 * MIN_MS } });
		await h.game.creditManual(key, MATRIX_KEY);
		await settle(h);
		const start = h.clock;
		assert.deepStrictEqual([h.store.bindings.get(key).held, h.store.bindings.get(key).holdUntil], [MATRIX.ids, start + holdMs], how);
		if (how === 'checked elsewhere') {
			h.server.checkFromElsewhere(1, MATRIX.ids);
			await waitFor(() => h.store.bindings.get(key).held.length === 0, 'the held checks dropped');
			await settle(h);
		}
		assert.strictEqual(h.game.leaveStatus(key).pausedReleases, false, how);
		const texts = await threeTexts(h, key, 30);
		assert.deepStrictEqual(texts.first, { at: start + holdMs, sent: 7, held: 0 }, `${how}: Halloween at the hold's end`);
		const end = `<t:${Math.floor((start + holdMs) / 1000)}:t>`;
		assert.strictEqual(texts.reply, `${DOOR} \`${SLOT}\` is leaving: Buffering pauses it until ${end}, and its first title goes out then.`, how);
		assert.ok(texts.question.endsWith(` Open now: 2 titles (14 checks), waiting for Buffering to end at ${end}.`), texts.question);
		assert.strictEqual(texts.status, `${DOOR} \`${SLOT}\` started leaving <t:${Math.floor(start / 1000)}:R>: 0 titles (0 checks) sent, 2 open titles to go; Buffering pauses it until ${end}.`, how);
	}
});

test('leaveStatus reads no release with no Buffering in force, a stale slot\'s overdue one included', async (t) => {
	const { h, key } = await leaveSetup(t);
	h.store.bindings.patch(key, { holdUntil: h.clock - MIN_MS, held: H2003.ids });
	assert.deepStrictEqual([h.game.leaveStatus(key).pausedUntil, h.game.leaveStatus(key).pausedReleases], [null, false]);
});

test('a Buffering in force with nothing held, every open title\'s rights back 10 minutes after its end: the three texts name the rights\' return', async (t) => {
	const { h, key } = await leaveSetup(t);
	const start = h.clock;
	const back = start + 25 * MIN_MS;
	h.store.bindings.patch(key, { holdUntil: start + 15 * MIN_MS, expired: { [MATRIX_KEY]: back, [HALLOWEEN.key]: back, [H2003.key]: back } });
	assert.strictEqual(h.game.leaveStatus(key).pausedReleases, false);
	const texts = await threeTexts(h, key, 30);
	assert.deepStrictEqual(texts.first, { at: back, sent: 9, held: 0 }, 'the Matrix once its rights are back');
	const rights = `the first back <t:${Math.floor(back / 1000)}:R>`;
	assert.strictEqual(texts.reply, `${DOOR} \`${SLOT}\` is leaving: every title open now waits for its rights, ${rights}.`);
	assert.ok(texts.question.endsWith(` Open now: 3 titles (23 checks), each waiting for its rights, ${rights}.`), texts.question);
	assert.strictEqual(texts.status, `${DOOR} \`${SLOT}\` started leaving <t:${Math.floor(start / 1000)}:R>: 0 titles (0 checks) sent, 3 open titles to go, each waiting for its rights, ${rights}.`);
});

// The bug: with every open title's rights back after the time the hold's form names, the start
// reply still gave that time.
test('a Buffering in force whose end lets held checks go: the three texts name 15 minutes after that end, or the rights\' return when every open title\'s comes later', async (t) => {
	// Rights back exactly 15 minutes after the hold's end keep the hold's form, as the question does.
	// The held title's own rights back inside the hold, or at its very end, let its checks go then.
	for (const [rightsBack, heldBack] of [[null, null], [35 * MIN_MS, null], [null, 10 * MIN_MS], [null, 20 * MIN_MS]]) {
		const { h, key } = await leaveSetup(t);
		h.store.bindings.patch(key, heldBack ? { holdMs: 20 * MIN_MS, expired: { [MATRIX_KEY]: h.clock + heldBack } } : { holdMs: 20 * MIN_MS });
		await h.game.creditManual(key, MATRIX_KEY);
		await settle(h);
		const start = h.clock;
		if (rightsBack) h.store.bindings.patch(key, { expired: { [HALLOWEEN.key]: start + rightsBack, [H2003.key]: start + rightsBack } });
		const how = heldBack ? `the Matrix's rights back ${heldBack / MIN_MS} minutes in` : (rightsBack ? 'the open titles\' rights back then' : 'no rights out');
		assert.deepStrictEqual([h.store.bindings.get(key).held, h.store.bindings.get(key).holdUntil], [MATRIX.ids, start + 20 * MIN_MS], how);
		assert.strictEqual(h.game.leaveStatus(key).pausedReleases, true, `${how}: the player's own credit held`);
		const texts = await threeTexts(h, key, 40);
		assert.deepStrictEqual(texts.first, { at: start + 35 * MIN_MS, sent: 7, held: 0 }, `${how}: Halloween 15 minutes after the hold's end`);
		const end = `<t:${Math.floor((start + 20 * MIN_MS) / 1000)}:t>`;
		assert.strictEqual(texts.reply, `${DOOR} \`${SLOT}\` is leaving: Buffering holds its checks until ${end}, and its first title goes out 15 minutes after that.`, how);
		assert.ok(texts.question.endsWith(` Open now: 2 titles (14 checks), the first going out 15 minutes after Buffering ends at ${end}.`), texts.question);
		assert.strictEqual(texts.status, `${DOOR} \`${SLOT}\` started leaving <t:${Math.floor(start / 1000)}:R>: 0 titles (0 checks) sent, 2 open titles to go; Buffering pauses it until ${end}, and the next title goes 15 minutes after that.`, how);
	}
	{
		const { h, key } = await leaveSetup(t);
		h.store.bindings.patch(key, { holdMs: 15 * MIN_MS });
		await h.game.creditManual(key, HALLOWEEN.key);
		await settle(h);
		const start = h.clock;
		const back = start + 40 * MIN_MS;
		h.store.bindings.patch(key, { expired: { [MATRIX_KEY]: back, [H2003.key]: back } });
		assert.strictEqual(h.game.leaveStatus(key).pausedReleases, true, 'Halloween held');
		const texts = await threeTexts(h, key, 45);
		assert.deepStrictEqual(texts.first, { at: back, sent: 9, held: 0 }, 'the Matrix once its rights are back, not 15 minutes after the hold\'s end');
		const rights = `the first back <t:${Math.floor(back / 1000)}:R>`;
		assert.strictEqual(texts.reply, `${DOOR} \`${SLOT}\` is leaving: every title open now waits for its rights, ${rights}.`);
		assert.ok(texts.question.endsWith(` Open now: 2 titles (16 checks), each waiting for its rights, ${rights}.`), texts.question);
		assert.strictEqual(texts.status, `${DOOR} \`${SLOT}\` started leaving <t:${Math.floor(start / 1000)}:R>: 0 titles (0 checks) sent, 2 open titles to go, each waiting for its rights, ${rights}.`);
	}
});

test('a send that throws leaves the next title waiting its full 15 minutes', async (t) => {
	let throwNext = false;
	class Throwing extends ApMediaClient {
		sendChecks(ids) {
			if (throwNext) {
				throwNext = false;
				throw new Error('the socket broke');
			}
			return super.sendChecks(ids);
		}
	}
	const { h, key } = await leaveSetup(t, { game: { Client: Throwing } });
	await h.game.leave(key, { by: OWNER });
	const sent = locationChecks(h).length;
	throwNext = true;
	await tick(h);
	assert.strictEqual(locationChecks(h).length, sent);
	assert.deepStrictEqual(h.store.bindings.get(key).pending, MATRIX.ids, 'its checks wait for the next Connected');
	await tick(h);
	await tick(h, 13);
	assert.strictEqual(locationChecks(h).length, sent, 'none at +1 and +14 minutes');
	await tick(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [HALLOWEEN.ids]);
});

test('a start while the room is away says the room line at the next Connected, once', async (t) => {
	const { h, key } = await leaveSetup(t);
	h.monitor.put(0, { target: { kind: 'direct', host: '127.0.0.1', port: 9 } }, 'repointed');
	await h.game._internal.idle();
	const res = await h.game.leave(key, { by: OWNER });
	assert.strictEqual(res.message, `${DOOR} \`${SLOT}\` is leaving: the first title goes out once it is connected again.`);
	assert.strictEqual(h.store.bindings.get(key).leave.said, false);
	h.monitor.put(0, { target: h.server.target }, 'repointed');
	await waitFor(() => row(h, key).inventoryKnown, 'the room back');
	await settle(h);
	assert.deepStrictEqual(h.server.said.map((s) => s.text), [SAY]);
	assert.strictEqual(h.store.bindings.get(key).leave.said, true);
	await dropAndReconnect(h, key);
	assert.strictEqual(h.server.said.length, 1);
});

test('a held title the Connected that says the room line lets go keeps the next title 15 minutes off', async (t) => {
	const { h, key } = await leaveSetup(t);
	h.store.bindings.patch(key, { holdMs: 30 * MIN_MS });
	await h.game.creditManual(key, MATRIX_KEY);
	await settle(h);
	assert.deepStrictEqual(h.store.bindings.get(key).held, MATRIX.ids);
	h.monitor.put(0, { target: AWAY }, 'repointed');
	await h.game._internal.idle();
	assert.strictEqual((await h.game.leave(key, { by: OWNER })).message, `${DOOR} \`${SLOT}\` is leaving: the first title goes out once it is connected again.`);
	// The room on another seed through the hold's end: a stale slot's holds wait for its next Connected.
	const other = await startApMediaServer({ seedName: 'Seed_OTHER', slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START } });
	t.after(() => other.close());
	h.monitor.put(0, { target: other.target }, 'repointed');
	await waitFor(() => row(h, key).state === 'stale', 'the stale state');
	await settle(h);
	for (let i = 0; i < 31; i++) await tick(h);
	assert.ok(h.store.bindings.get(key).holdUntil <= h.clock, 'the hold is overdue');
	h.monitor.put(0, { target: h.server.target }, 'repointed');
	await settle(h);
	const sent = locationChecks(h).length;
	assert.ok((await h.game.retry(key)).ok);
	await waitFor(() => row(h, key).state === 'active' && row(h, key).inventoryKnown, 'back on its own seed');
	await settle(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [MATRIX.ids], 'the held title at the Connected');
	const leave = h.store.bindings.get(key).leave;
	assert.deepStrictEqual([leave.said, leave.next], [true, h.clock + 15 * MIN_MS]);
	await tick(h);
	assert.strictEqual(locationChecks(h).length, sent + 1, 'nothing at the next minute');
	assert.strictEqual(h.server.said.length, 1);
});

test('a restart resumes the leave at its saved time with no second room line', async (t) => {
	const { h, key } = await leaveSetup(t);
	await h.game.leave(key, { by: OWNER });
	await tick(h);
	restart(h, { trapTimers: h.trapTimers });
	await waitFor(() => row(h, key).inventoryKnown, 'the new game');
	await settle(h);
	const sent = locationChecks(h).length;
	await tick(h, 14);
	assert.strictEqual(locationChecks(h).length, sent);
	await tick(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [HALLOWEEN.ids]);
	assert.strictEqual(h.server.said.length, 1);
});

// --- stop, done and refusals --------------------------------------------------------------------

test('Stop answers the staying line with the stop notice; a stop while not leaving and a start while leaving answer theirs; every location earned ends it', async (t) => {
	const { h, key } = await leaveSetup(t);
	assert.deepStrictEqual(await h.game.leave(key, { by: OWNER, stop: true }), { ok: true, message: `\`${SLOT}\` is not leaving, so nothing changed.` });
	await h.game.leave(key, { by: OWNER });
	assert.deepStrictEqual(await h.game.leave(key, { by: OWNER }), { ok: true, message: `${DOOR} \`${SLOT}\` is leaving already: \`/apmedia leave\` shows how far it got.` });
	await tick(h);
	await settledPosts(h);
	assert.deepStrictEqual(await h.game.leave(key, { by: OWNER, stop: true }), { ok: true, message: `${DOOR} \`${SLOT}\` is staying: the bot stops sending its titles itself.` });
	assert.deepStrictEqual(await lines(h), [stopLine('1 title', '9 checks')]);
	assert.strictEqual(h.store.bindings.get(key).leave, null);
	assert.deepStrictEqual(leaveEvents(h).map((e) => e.step), ['start', 'title', 'stop']);
});

test('a release a minute after the first title posts the done line at the next tick, with the next title still 14 minutes off', async (t) => {
	const { h, key } = await leaveSetup(t);
	await h.game.leave(key, { by: OWNER });
	await tick(h);
	await settledPosts(h);
	assert.strictEqual(h.store.bindings.get(key).leave.next, h.clock + 15 * MIN_MS);
	await elsewhere(h, key, ALL_LOCATIONS);
	await tick(h);
	assert.deepStrictEqual(await lines(h), [doneLine('1 title')]);
	assert.strictEqual(h.store.bindings.get(key).leave, null);
	assert.strictEqual(leaveEvents(h).at(-1).step, 'done');
});

test('a stale, orphaned, duplicate or seedless slot cannot start a leave, and leaveStatus says the same', async (t) => {
	const { h, key } = await leaveSetup(t);
	const fix = 'Do the thing, then `/apmedia retry`.';
	const cases = [
		[{ state: 'stale', stateDetail: { reason: 'stale', errors: [], at: 1, fix } }, `\`${SLOT}\` is stale, so the bot can send nothing for it. ${fix}`],
		[{ state: 'orphaned', stateDetail: { reason: 'orphaned', errors: [], at: 1, fix } }, `\`${SLOT}\` is orphaned, so the bot can send nothing for it. ${fix}`],
		[{ state: 'refused', stateDetail: { reason: 'duplicate', errors: [], at: 1, fix } }, `\`${SLOT}\` is refused (\`duplicate\`), so the bot can send nothing for it. ${fix}`],
	];
	for (const [fields, message] of cases) {
		h.store.bindings.patch(key, fields);
		assert.deepStrictEqual(await h.game.leave(key, { by: OWNER }), { ok: false, message });
		assert.deepStrictEqual(h.game.leaveStatus(key), { ok: false, message });
	}
	assert.strictEqual(h.store.bindings.get(key).leave, null);
	h.store.bindings.patch(key, { state: 'active', stateDetail: null });
	await h.game.leave(key, { by: OWNER });
	h.store.bindings.patch(key, { state: 'stale', stateDetail: { reason: 'stale', errors: [], at: 1, fix } });
	const s = h.game.leaveStatus(key);
	assert.deepStrictEqual([s.ok, s.state, s.leaving], [true, 'stale', true]);
	assert.strictEqual((await h.game.leave(key, { by: OWNER, stop: true })).ok, true);
	assert.strictEqual(h.store.bindings.get(key).leave, null);

	const other = await setup(t);
	other.monitor.put(0, { target: { kind: 'direct', host: '127.0.0.1', port: 9 } }, 'repointed');
	await other.game._internal.idle();
	const linked = await other.game.link({ watchId: 0, slot: SLOT, userId: OWNER, by: OWNER });
	const seedless = `\`${SLOT}\` has not connected yet, so its list is not known.`;
	assert.deepStrictEqual(await other.game.leave(linked.binding.key, { by: OWNER }), { ok: false, message: seedless });
	assert.deepStrictEqual(other.game.leaveStatus(linked.binding.key), { ok: false, message: seedless });
	assert.deepStrictEqual(other.game.leaveStatus('nobody::nothing'), { ok: false, message: 'There is no such Plex Media slot.' });
});

test('leaveStatus writes nothing, reads the counts only with the inventory known, and has no channel when none is set', async (t) => {
	const { h, key } = await leaveSetup(t, { watch: { channelId: null } });
	let patches = 0;
	const patch = h.store.bindings.patch;
	h.store.bindings.patch = (...args) => {
		patches += 1;
		return patch.apply(h.store.bindings, args);
	};
	const s = h.game.leaveStatus(key);
	h.store.bindings.patch = patch;
	assert.strictEqual(patches, 0);
	assert.deepStrictEqual(
		{ ok: s.ok, slot: s.slot, userId: s.userId, leaving: s.leaving, connected: s.connected, known: s.known, open: s.open, openChecks: s.openChecks, allChecked: s.allChecked, channelId: s.channelId, played: s.played, goalSent: s.goalSent },
		{ ok: true, slot: SLOT, userId: OWNER, leaving: false, connected: true, known: true, open: 3, openChecks: 23, allChecked: false, channelId: null, played: false, goalSent: false },
	);
	assert.strictEqual(s.boundAt, h.store.bindings.get(key).boundAt);
	assert.strictEqual(s.seedName, 'Seed_PLEX');
	runtime(h, key).counts = null;
	const unknown = h.game.leaveStatus(key);
	assert.deepStrictEqual([unknown.known, unknown.open, unknown.openChecks, unknown.allChecked], [false, null, null, null]);
});

// --- unlink and a new seed -----------------------------------------------------------------------

test('the friend\'s own unlink of a slot the owner gave up ends the leave, keep or drop, and a keep\'s relink never resumes it', async (t) => {
	for (const keep of [false, true]) {
		const { h, key } = await leaveSetup(t, { user: FRIEND });
		await h.game.setSwitch(key, 'played', 'on');
		await h.game.creditManual(key, '1917');
		await h.game.leave(key, { by: OWNER });
		await tick(h);
		await settledPosts(h);
		const res = await h.game.unlink(key, FRIEND, { keep });
		const until = Math.floor((h.clock + 30 * 24 * 60 * MIN_MS) / 1000);
		assert.strictEqual(res.message, keep
			? `Unlinked \`${SLOT}\`. Its progress is kept until <t:${until}:D>: a new link of this slot on the same seed picks it up.${POLITE}`
			: `Unlinked \`${SLOT}\`. Its 8 unsent checks went with it.${POLITE}`);
		assert.deepStrictEqual(await lines(h), [stopLine('1 title', '9 checks')]);
		assert.strictEqual(leaveEvents(h).at(-1).step, 'stop');
		if (!keep) continue;
		const back = await h.game.link({ watchId: 0, slot: SLOT, userId: FRIEND, by: OWNER });
		await waitFor(() => row(h, back.binding.key).inventoryKnown, 'the relink');
		await settle(h);
		assert.strictEqual(h.store.bindings.get(key).leave, null);
		assert.strictEqual(row(h, key).goalOwn, true);
		const sent = locationChecks(h).length;
		await tick(h);
		await tick(h, 15);
		assert.strictEqual(locationChecks(h).length, sent, 'no title goes after the relink');
	}
});

test('an adopting retry onto a new seed ends the leave on its green line, with no stop line', async (t) => {
	const { h, key } = await leaveSetup(t);
	await h.game.leave(key, { by: OWNER });
	await settledPosts(h);
	const fresh = await startApMediaServer({ seedName: 'Seed_NEW', slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START } });
	t.after(() => fresh.close());
	h.monitor.put(0, { target: fresh.target }, 'repointed');
	await waitFor(() => row(h, key).state === 'stale', 'the stale state');
	await settledPosts(h);
	assert.ok((await h.game.retry(key)).ok);
	await waitFor(() => row(h, key).seedName === 'Seed_NEW' && row(h, key).inventoryKnown, 'the new seed');
	await settle(h);
	assert.strictEqual(h.store.bindings.get(key).leave, null);
	const posted = await lines(h);
	assert.ok(posted.includes(`${GREEN} \`${SLOT}\` is connected again, on the room's new seed: the old seed's progress does not carry over. Its polite exit ended with the old seed.`), posted.join('\n'));
	assert.ok(!posted.some((line) => line.startsWith(DOOR)), posted.join('\n'));
	assert.strictEqual(leaveEvents(h).at(-1).step, 'stop');
});

// d07b1ee's adopting retry (its startOver, then its Connected and items on the new seed), which knows
// nothing of own, ownNoted or leave and so leaves them as they were.
const OLD_ADOPT = {
	seedName: 'Seed_B', pending: [], banked: [], redeemed: [], wildUsed: 0,
	goalSent: false, welcomed: true, lastCredit: null, backfillSeed: null, gapFromS: null, heard: {},
	itemsSeen: null, held: [], holdUntil: null, holdMs: 0, expired: {}, armed: [], speedRestore: null,
	ffUsed: 0, rcUsed: 0, snackSpent: 0, bought: { fastForward: 0, remoteControl: 0 }, trades: 0,
	told: { titles: {}, songsAt: null, episodesAt: null }, state: 'active', stateDetail: null,
};

test('after a rollback carried an old seed\'s leave and own onto a new seed, the first Connected ends the leave and seeds own on the new seed', async (t) => {
	const sd = slotData({ timesanity_strict: true });
	const { h, key } = await leaveSetup(t, { sd, server: { seedName: 'Seed_A' } });
	await h.game.creditManual(key, MATRIX_KEY, { atMs: '45m' });
	await h.game.leave(key, { by: OWNER });
	await settle(h);
	h.game.stop();
	const serverB = await startApMediaServer({ seedName: 'Seed_B', slotData: { 1: sd }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START } });
	t.after(() => serverB.close());
	const toB = () => serverB.received.filter((p) => p.cmd === 'LocationChecks').map((p) => p.locations);
	h.monitor.set(0, { target: serverB.target });
	h.store.bindings.patch(key, OLD_ADOPT);
	await settledPosts(h);
	restart(h, { trapTimers: h.trapTimers });
	await waitFor(() => { const rt = runtime(h, key); return !!(rt && rt.counts && rt.indexSeed === 'Seed_B'); }, 'Seed_B\'s items');
	await settle(h);
	const b = h.store.bindings.get(key);
	assert.strictEqual(b.leave, null, 'the old seed\'s leave ended');
	assert.deepStrictEqual((await lines(h)).filter((line) => line.startsWith(DOOR)), [`${stopLine('0 titles', '0 checks')}${OLD_SEED}`]);
	assert.strictEqual(leaveEvents(h).at(-1).step, 'stop');
	await tick(h);
	assert.deepStrictEqual(toB(), [], 'no title of the new seed goes out');
	assert.deepStrictEqual(serverB.said, []);
	assert.strictEqual(h.game.progress(key, MATRIX_KEY).standing.heard.throughMs, 0, 'the old seed\'s own lifts no floor');
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 0, MIN_MS));
	await settle(h);
	assert.deepStrictEqual(toB(), [], 'a minute of the Matrix sends nothing');
	assert.deepStrictEqual([b.own, b.ownSeed], ['', 'Seed_B'], 'own seeded on the new seed');
});

// The slot credits through the cached slot_data while its room is away, so a play can come before
// the first Connected that seeds own again.
test('after such a rollback a strict play before the first Connected reads no floor from the old seed\'s own, and nothing unheard reaches the new seed', async (t) => {
	const sd = slotData({ timesanity_strict: true });
	const { h, key } = await leaveSetup(t, { sd, server: { seedName: 'Seed_A' } });
	await h.game.creditManual(key, MATRIX_KEY, { atMs: '45m' });
	assert.ok((await h.game.setSwitch(key, 'played', 'on')).ok);
	await settle(h);
	h.game.stop();
	const serverB = await startApMediaServer({ seedName: 'Seed_B', slotData: { 1: sd }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START } });
	t.after(() => serverB.close());
	const toB = () => serverB.received.filter((p) => p.cmd === 'LocationChecks').map((p) => p.locations);
	// d07b1ee's Connected on Seed_B cached Seed_B's slot_data.
	h.store.bindings.patch(key, OLD_ADOPT);
	h.store.cache.write('Seed_B', SLOT, sd);
	h.monitor.set(0, { target: AWAY });
	restart(h, { trapTimers: h.trapTimers });
	await settle(h);
	assert.strictEqual(h.game.progress(key, MATRIX_KEY).standing.heard.throughMs, 0, 'the old seed\'s own lifts no floor');
	assert.strictEqual(row(h, key).goalOwn, false, 'nor counts as own for the goal');
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 0, MIN_MS));
	await settle(h);
	assert.deepStrictEqual(h.store.bindings.get(key).banked, [], 'a minute of the Matrix earns nothing');
	h.monitor.put(0, { target: serverB.target }, 'repointed');
	await waitFor(() => { const rt = runtime(h, key); return !!(rt && rt.counts && rt.indexSeed === 'Seed_B'); }, 'Seed_B\'s items');
	await settle(h);
	assert.deepStrictEqual(toB(), [], 'nothing reaches Seed_B');
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.own, b.ownSeed], ['', 'Seed_B'], 'own seeded on the new seed');
	assert.strictEqual(row(h, key).goalOwn, true);
});

test('a leave stored with another seed than its binding\'s reads as not leaving, and a start replaces it; one with no seed reads as before', async (t) => {
	const { h, key } = await leaveSetup(t);
	await h.game.leave(key, { by: OWNER });
	const was = h.store.bindings.get(key).leave;
	h.store.bindings.patch(key, { leave: { ...was, seed: 'Seed_OLD' } });
	const sent = locationChecks(h).length;
	await tick(h);
	assert.strictEqual(locationChecks(h).length, sent, 'nothing sent');
	const s = h.game.leaveStatus(key);
	assert.deepStrictEqual([s.ok, s.leaving, s.since], [true, false, null]);
	assert.strictEqual((await h.game.leave(key, { by: OWNER })).message, `${DOOR} \`${SLOT}\` is leaving: the first title goes out within a minute.`);
	assert.strictEqual(h.store.bindings.get(key).leave.seed, SEED);
	h.store.bindings.patch(key, { leave: { ...h.store.bindings.get(key).leave, seed: null } });
	assert.strictEqual(h.game.leaveStatus(key).leaving, true);
	await tick(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [MATRIX.ids], 'an untagged leave goes on');
});

test('the status row carries the leave, and played turned on while it runs says the goal still counts every finished title', async (t) => {
	const { h, key } = await leaveSetup(t);
	assert.strictEqual(row(h, key).leave, null);
	const at = h.clock;
	await h.game.leave(key, { by: OWNER });
	await tick(h);
	assert.deepStrictEqual(row(h, key).leave, { since: at, titles: 1, checks: 9, next: h.clock + 15 * MIN_MS });
	assert.strictEqual((await h.game.setSwitch(key, 'played', 'on')).message,
		'The goal of `ZackPlex` now counts only titles it earned itself. While its polite exit runs, the goal still counts every finished title.');
	h.monitor.finished[SLOT] = { goaled: false, released: true };
	await h.game.setSwitch(key, 'played', 'off');
	assert.strictEqual((await h.game.setSwitch(key, 'played', 'on')).message,
		'The goal of `ZackPlex` now counts only titles it earned itself. While its polite exit runs, the goal still counts every finished title.', 'the leave sentence alone');
	delete h.monitor.finished[SLOT];
	await h.game.leave(key, { by: OWNER, stop: true });
	assert.strictEqual((await h.game.setSwitch(key, 'played', 'off')).message, 'The goal of `ZackPlex` counts every finished title again, collected ones too.');
	assert.strictEqual((await h.game.setSwitch(key, 'played', 'on')).message, 'The goal of `ZackPlex` now counts only titles it earned itself.');
});

// --- the goal while leaving (D26) -----------------------------------------------------------------

async function d26(t, { played = true, goal = 3, game = {} } = {}) {
	const { h, key } = await leaveSetup(t, { sd: slotData({ goal_count: goal }), game });
	if (played) await h.game.setSwitch(key, 'played', 'on');
	await elsewhere(h, key, [loc(47)]);
	await settledPosts(h);
	return { h, key };
}

test('while leaving the goal counts every finished title and goes out in the step that completes it; once sent it goes again at every Connected', async (t) => {
	for (const played of [true, false]) {
		const { h, key } = await d26(t, { played });
		if (played) assert.deepStrictEqual([row(h, key).goalOwn, row(h, key).goalDone], [true, 0]);
		await h.game.leave(key, { by: OWNER });
		assert.deepStrictEqual([row(h, key).goalOwn, row(h, key).goalDone], [false, 1]);
		const sent = locationChecks(h).length;
		await tick(h);
		await tick(h, 15);
		assert.deepStrictEqual(locationChecks(h).slice(sent), [MATRIX.ids.slice(1), HALLOWEEN.ids]);
		assert.strictEqual(statusUpdates(h), 0);
		await tick(h, 15);
		assert.deepStrictEqual(locationChecks(h).slice(sent + 2), [H2003.ids]);
		assert.strictEqual(statusUpdates(h), 1, `played ${played}: the goal in the same step`);
		assert.strictEqual(h.store.bindings.get(key).goalSent, true);
		if (!played) continue;
		await h.game.leave(key, { by: OWNER, stop: true });
		assert.strictEqual(row(h, key).goalOwn, true);
		await dropAndReconnect(h, key);
		await waitFor(() => statusUpdates(h) === 2, 'the goal again at the Connected');
		assert.strictEqual(row(h, key).goalReached, true);
	}
});

test('a leave with nothing left to send sends a goal the finished titles complete before it answers', async (t) => {
	const { h, key } = await d26(t);
	for (const rk of [2002, 2003]) await h.game._internal.handleEvent(historyEvent(rk));
	await elsewhere(h, key, MATRIX.ids);
	await settle(h);
	assert.deepStrictEqual([row(h, key).goalDone, statusUpdates(h)], [2, 0]);
	const res = await h.game.leave(key, { by: OWNER });
	assert.strictEqual(res.message, `${DOOR} \`${SLOT}\` is leaving: none of its titles is open now, so the first goes out once an item opens one. Its goal has gone out.`);
	await settle(h);
	assert.strictEqual(statusUpdates(h), 1);
	await settledPosts(h);
	await tick(h);
	assert.deepStrictEqual(await lines(h), [IDLE_LINE], '16 locked titles left');
});

test('a leave on a slot whose every location is checked sends the goal at once and ends at the first tick', async (t) => {
	const { h, key } = await leaveSetup(t);
	await h.game.setSwitch(key, 'played', 'on');
	await receive(h, key, WILD);
	await elsewhere(h, key, ALL_LOCATIONS);
	await settle(h);
	assert.strictEqual(statusUpdates(h), 0);
	const res = await h.game.leave(key, { by: OWNER });
	assert.strictEqual(res.message, `${DOOR} \`${SLOT}\` is leaving: every title on its list is checked already, so it leaves the seed within a minute. Its goal has gone out.`);
	const s = h.game.leaveStatus(key);
	assert.deepStrictEqual([s.allChecked, s.goalSent], [true, true]);
	const r = row(h, key);
	assert.deepStrictEqual([r.collected, r.done, r.ready, r.locked], [19, 0, 3, 16]);
	assert.ok((await h.game.redeem(key, '1917')).ok, 'a collected locked title still takes a ticket');
	await settledPosts(h);
	await tick(h);
	assert.deepStrictEqual(await lines(h), [doneLine('0 titles')]);
});

test('while leaving the earning filter keeps a collected track whose replay counts', async (t) => {
	const { h, key } = await leaveSetup(t);
	await receive(h, key, unit(1));
	await h.game.setSwitch(key, 'played', 'on');
	await elsewhere(h, key, [loc(2)]);
	await h.game.leave(key, { by: OWNER });
	const aerodynamic = { artist: '', title: '', key: '/library/parts/230002/1/file.mp3' };
	assert.strictEqual(h.game.earningFilter(OWNER).earns(aerodynamic), true);
});

test('a leave that ends early puts the played rule back and sends no goal; a goal already sent stays sent', async (t) => {
	{
		const { h, key } = await d26(t);
		await h.game.leave(key, { by: OWNER });
		await tick(h);
		await h.game.leave(key, { by: OWNER, stop: true });
		for (const rk of [2002, 2003]) await h.game._internal.handleEvent(historyEvent(rk));
		await settle(h);
		assert.strictEqual(statusUpdates(h), 0);
		const r = row(h, key);
		assert.deepStrictEqual([r.goalOwn, r.goalDone, r.goalReached], [true, 2, false]);
	}
	{
		const { h, key } = await d26(t);
		await h.game.leave(key, { by: OWNER });
		await tick(h);
		await tick(h, 15);
		await tick(h, 15);
		assert.strictEqual(statusUpdates(h), 1);
		await h.game.leave(key, { by: OWNER, stop: true });
		await settle(h);
		assert.strictEqual(statusUpdates(h), 1);
		assert.strictEqual(row(h, key).goalReached, true);
	}
});

// The hold case's room: every location but Halloween's and Halloween [2003]'s checked elsewhere, so the
// leave sends those two, and the goal of 19 is reached with the second.
async function lastTitles(t, { game = {}, goal = 19 } = {}) {
	const { h, key } = await leaveSetup(t, { sd: slotData({ goal_count: goal }), game });
	await h.game.setSwitch(key, 'played', 'on');
	const rest = ALL_LOCATIONS.filter((id) => !HALLOWEEN.ids.includes(id) && !H2003.ids.includes(id));
	await elsewhere(h, key, rest);
	await settledPosts(h);
	return { h, key };
}

test('a hold over the last title keeps the leave running, and its end sends the checks, the goal and then the done line', async (t) => {
	const { h, key } = await lastTitles(t);
	assert.deepStrictEqual([row(h, key).goalOwn, row(h, key).goalDone], [true, 0]);
	await h.game.leave(key, { by: OWNER });
	await settledPosts(h);
	assert.strictEqual(row(h, key).goalDone, 17);
	await tick(h);
	assert.strictEqual(row(h, key).goalDone, 18);
	assert.strictEqual(statusUpdates(h), 0);
	h.store.bindings.patch(key, { holdMs: 30 * MIN_MS });
	await tick(h, 15);
	assert.deepStrictEqual(h.store.bindings.get(key).held, H2003.ids);
	await tick(h);
	await tick(h, 15);
	assert.deepStrictEqual(await lines(h), [], 'no done line while a check is held');
	assert.ok(h.store.bindings.get(key).leave);
	await tick(h, 14);
	assert.strictEqual(statusUpdates(h), 1, 'the hold\'s end sent the goal');
	await tick(h);
	assert.deepStrictEqual((await lines(h)).filter((line) => line.startsWith(DOOR)), [doneLine('2 titles')]);
});

test('a title whose rights are out over the last checks posts no idle line, and their return sends them, the goal and then the done line', async (t) => {
	const { h, key } = await lastTitles(t);
	h.store.bindings.patch(key, { expired: { [H2003.key]: h.clock + 45 * MIN_MS } });
	await h.game._internal.handleEvent(historyEvent(2003));
	await settle(h);
	assert.deepStrictEqual(h.store.bindings.get(key).held, H2003.ids);
	await h.game.leave(key, { by: OWNER });
	await settledPosts(h);
	await tick(h);
	await tick(h, 15);
	assert.deepStrictEqual(await lines(h), [], 'no idle line while a check is held');
	await tick(h, 15);
	await tick(h, 15);
	assert.strictEqual(statusUpdates(h), 1);
	assert.deepStrictEqual((await lines(h)).filter((line) => line.startsWith(DOOR)), [doneLine('1 title')]);
});

test('the done check sends a goal whose send failed, before its done line, and only then clears the leave', async (t) => {
	let fails = 2;
	class Flaky extends ApMediaClient {
		sendGoal() {
			if (fails > 0) {
				fails -= 1;
				return false;
			}
			return super.sendGoal();
		}
	}
	const { h, key } = await lastTitles(t, { game: { Client: Flaky } });
	await h.game.leave(key, { by: OWNER });
	await settledPosts(h);
	await tick(h);
	await tick(h, 15);
	assert.deepStrictEqual([statusUpdates(h), h.store.bindings.get(key).goalSent], [0, false]);
	assert.deepStrictEqual((await lines(h)).filter((line) => line.startsWith(DOOR)), []);
	await tick(h);
	assert.strictEqual(statusUpdates(h), 1);
	assert.deepStrictEqual((await lines(h)).filter((line) => line.startsWith(DOOR)), [doneLine('2 titles')]);
	assert.strictEqual(h.store.bindings.get(key).leave, null);
});

test('a goal the leave rule reached whose send failed goes at the next game\'s first Connected, under the stored leave', async (t) => {
	let fails = 2;
	class Flaky extends ApMediaClient {
		sendGoal() {
			if (fails > 0) {
				fails -= 1;
				return false;
			}
			return super.sendGoal();
		}
	}
	const { h, key } = await lastTitles(t, { game: { Client: Flaky } });
	await h.game.leave(key, { by: OWNER });
	await tick(h);
	await tick(h, 15);
	assert.strictEqual(statusUpdates(h), 0);
	restart(h, { Client: ApMediaClient, trapTimers: h.trapTimers });
	await waitFor(() => statusUpdates(h) === 1, 'the goal at the new game\'s Connected');
});

test('Stop leaving before a failed goal is sent again sends none, and the played rule counts what the leave sent', async (t) => {
	let fails = 2;
	class Flaky extends ApMediaClient {
		sendGoal() {
			if (fails > 0) {
				fails -= 1;
				return false;
			}
			return super.sendGoal();
		}
	}
	const { h, key } = await lastTitles(t, { game: { Client: Flaky } });
	await h.game.leave(key, { by: OWNER });
	await tick(h);
	await tick(h, 15);
	await h.game.leave(key, { by: OWNER, stop: true });
	await tick(h);
	assert.deepStrictEqual([statusUpdates(h), h.store.bindings.get(key).goalSent], [0, false]);
	const r = row(h, key);
	assert.deepStrictEqual([r.goalOwn, r.goalDone], [true, 2]);
});

test('a goal send that fails at the done check too keeps the leave and its done line until a later tick\'s send goes through', async (t) => {
	let fails = 3;
	class Flaky extends ApMediaClient {
		sendGoal() {
			if (fails > 0) {
				fails -= 1;
				return false;
			}
			return super.sendGoal();
		}
	}
	const { h, key } = await lastTitles(t, { game: { Client: Flaky } });
	await h.game.leave(key, { by: OWNER });
	await settledPosts(h);
	await tick(h);
	await tick(h, 15);
	await tick(h);
	assert.deepStrictEqual((await lines(h)).filter((line) => line.startsWith(DOOR)), []);
	assert.ok(h.store.bindings.get(key).leave);
	await tick(h);
	assert.strictEqual(statusUpdates(h), 1);
	assert.deepStrictEqual((await lines(h)).filter((line) => line.startsWith(DOOR)), [doneLine('2 titles')]);
});

test('a goal above the list\'s titles cannot be reached, and the done check ends the leave without one', async (t) => {
	const { h, key } = await leaveSetup(t, { sd: slotData({ goal_count: 25 }) });
	await elsewhere(h, key, ALL_LOCATIONS);
	await h.game.leave(key, { by: OWNER });
	await settledPosts(h);
	await tick(h);
	assert.deepStrictEqual(await lines(h), [doneLine('0 titles')]);
	assert.deepStrictEqual([statusUpdates(h), h.store.bindings.get(key).leave], [0, null]);
});

// --- world 0.4.1: audiobooks in stages (8.16) -----------------------------------------------------

const W = require('./helpers/apMediaWorld5.js');

/** A leave on test/helpers/apMediaWorld5.js's list with a Book Progress block of 4 stages, every book open. */
function stagedSetup(t, { first = null, placements = {} } = {}) {
	const sd = W.world5({ bookProgress: 4 });
	if (first) sd.entries.unshift(...sd.entries.splice(sd.entries.findIndex((e) => contracts.entryKey(e) === first), 1));
	return leaveSetup(t, { sd, server: { locations: { 1: W.LOCATIONS5 }, startInventory: { 1: W.start5({ bookProgress: 4 }) }, placements } });
}

test('a book whose key items for another player all sit in closed stages ranks after a movie holding one', async (t) => {
	const placements = {
		[W.HOBBIT.cps[2]]: { item: 77, player: 2, flags: 1 },
		[W.HOBBIT.cps[3]]: { item: 78, player: 2, flags: 1 },
		[HALLOWEEN.ids[1]]: { item: 79, player: 2, flags: 1 },
	};
	const { h, key } = await stagedSetup(t, { first: W.HOBBIT.key, placements });
	await h.game.leave(key, { by: OWNER });
	await waitFor(() => runtime(h, key).scout, 'the room\'s answer');
	const sent = locationChecks(h).length;
	await tick(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [HALLOWEEN.ids], 'the movie first; the book listed before it has no key item in an open stage');
});

test('a leave banks a book\'s checks in closed stages at its step and posts the idle line; its done line waits until Book Progress releases them', async (t) => {
	const { h, key } = await stagedSetup(t);
	const hobbit = [W.HOBBIT.finish, ...W.HOBBIT.cps];
	await elsewhere(h, key, W.LOCATIONS5.filter((id) => !hobbit.includes(id)));
	await settledPosts(h);
	const s = h.game.leaveStatus(key);
	assert.deepStrictEqual([s.open, s.openChecks, s.openStaged], [1, 5, 4]);
	assert.ok(questionText(s).includes('Open now: 1 title (5 checks, 4 of them waiting for Book Progress), which goes out within a minute of Give it up.'), questionText(s));
	await h.game.leave(key, { by: OWNER });
	await settledPosts(h);
	const sent = locationChecks(h).length;
	await tick(h);
	assert.deepStrictEqual(locationChecks(h).slice(sent), [[W.HOBBIT.cps[0]]], 'stage 1 alone goes out');
	assert.deepStrictEqual([...h.store.bindings.get(key).banked].sort(), [W.HOBBIT.finish, ...W.HOBBIT.cps.slice(1)].sort());
	await tick(h, 15);
	assert.deepStrictEqual(await lines(h), [IDLE_LINE]);
	await tick(h, 15);
	assert.deepStrictEqual(await lines(h), [], 'no done line while its checks wait for Book Progress');
	assert.ok(h.store.bindings.get(key).leave);
	h.server.pushItems(1, [1, 2, 3].map(() => ({ item: W.BOOK_PROGRESS, location: 999, player: 2, flags: 1 })));
	await waitFor(() => hobbit.every((id) => h.server.checkedOf(1).has(id)), 'the released checks');
	await settle(h);
	await settledPosts(h);
	await tick(h);
	assert.deepStrictEqual(await lines(h), [doneLine('1 title')]);
});
