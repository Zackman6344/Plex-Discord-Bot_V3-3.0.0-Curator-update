// 8.16 (world 0.4.1): audiobooks in stages, opened by Book Progress. In a seed whose slot_data has
// a `book_progress` block every audiobook starts open, and each checkpoint sits in the stage its
// slot_data row names, the finish in the last. A check of an open book in a stage not open yet banks
// whatever locked_watches says, and goes out once enough Book Progress arrive (one more stage each);
// a locked book's checks follow locked_watches as before. The lines, the replies and the views say
// how many wait for Book Progress, and which stage opens next.
//
// Harness: test/helpers/apMediaHarness.js serving test/helpers/apMediaWorld5.js's slot_data with a
// block of 4 stages: The Hobbit's checkpoints at 30, 60, 90 and 120 minutes are in stages 1, 2, 3
// and 3, Pride and Prejudice's at 30, 60 and 90 in 2, 3 and 4, every finish in stage 4. Both books,
// the series' first book and its book with no number start open; the series' later books wait for
// its Next Book copies. A Book Progress comes from Watcher, the room's second slot, unless a test
// says otherwise. Emoji are built from char codes so the file stays ASCII.

const test = require('node:test');
const assert = require('node:assert');
const {
	contracts, setup, linkSlot, settledPosts, runtime, row, receive, waitFor, reconnectNow,
	SLOT, OWNER, WILD, MIN_MS,
} = require('./helpers/apMediaHarness.js');
const credit = require('../helpers/apMediaCredit.js');
const W = require('./helpers/apMediaWorld5.js');

const BOOK = String.fromCodePoint(0x1f4d6);
const UNLOCKED = String.fromCodePoint(0x1f513);
const DONE = String.fromCharCode(0x2705);
const PROGRESS = `${String.fromCharCode(0x23f1)}${String.fromCharCode(0xfe0f)}`;
const BUFFERING = String.fromCharCode(0x23f3);
const FORWARD = String.fromCharCode(0x23e9);
const TICKET = `${String.fromCodePoint(0x1f39f)}${String.fromCharCode(0xfe0f)}`;
const FAST_FORWARD = contracts.IDS.fastForward;
const POPCORN = contracts.IDS.popcorn;
const HOBBIT = W.HOBBIT;
const PRIDE = W.PRIDE;
const t3 = (ms) => `<t:${Math.floor(ms / 1000)}:t>`;

async function bpSetup(t, { stages = 4, policy = 'bank', strict = false, sd = null, config = {}, server = {}, game = {} } = {}) {
	const data = sd || W.world5({ bookProgress: stages });
	data.locked_watches = policy;
	data.timesanity_strict = strict;
	const h = await setup(t, {
		sd: data,
		start: W.start5({ bookProgress: stages }),
		config,
		game,
		server: { locations: { 1: W.LOCATIONS5 }, ...server },
	});
	const key = await linkSlot(h);
	const linkLines = await lines(h);
	return { h, key, linkLines };
}

async function settle(h) {
	await h.game._internal.idle();
	await new Promise((resolve) => setTimeout(resolve, 40));
	await h.game._internal.idle();
}

async function lines(h) {
	return (await settledPosts(h)).flatMap((post) => post.split('\n'));
}

/** n Book Progress pushed by the room, and the slot's count reaching them. */
async function progressItems(h, key, n = 1, { player = 2 } = {}) {
	const have = () => (runtime(h, key).counts ? runtime(h, key).counts.units.get(W.BOOK_PROGRESS) || 0 : 0);
	const want = have() + n;
	h.server.pushItems(1, Array.from({ length: n }, () => ({ item: W.BOOK_PROGRESS, location: 999, player, flags: 1 })));
	await waitFor(() => have() >= want, 'the Book Progress');
	await settle(h);
}

async function pushItem(h, key, item, ready) {
	h.server.pushItems(1, [{ item, location: 998, player: 2, flags: 0 }]);
	await waitFor(() => runtime(h, key).counts && ready(runtime(h, key).counts), `item ${item}`);
	await settle(h);
}

function bookEvent(h, book, more) {
	return h.game._internal.handleEvent({ source: 'book', userIds: [OWNER], workId: book.workId, at: h.clock, ...more });
}

async function bookSpan(h, book, fromMs, toMs) {
	await bookEvent(h, book, { type: 'span', fromMs, toMs });
	await settle(h);
}

async function bookDone(h, book) {
	await bookEvent(h, book, { type: 'complete' });
	await settle(h);
}

async function dropAndReconnect(h, key) {
	const client = runtime(h, key).client;
	for (const socket of h.server.clientsOn(1)) socket.socket.terminate();
	await waitFor(() => !client.connected, 'the drop');
	reconnectNow(client);
	await waitFor(() => client.connected && client.inventoryKnown, 'the reconnect');
	await settle(h);
}

/** Another player's collect checking these ids in the room. */
async function fromElsewhere(h, key, ids) {
	h.server.checkFromElsewhere(1, ids);
	await waitFor(() => ids.every((id) => runtime(h, key).checked.has(id)), 'the collect');
	await settle(h);
}

const sorted = (ids) => [...ids].sort((x, y) => x - y);
const binding = (h, key) => h.store.bindings.get(key);
const lastCredit = (h) => h.events.filter((e) => e.kind === 'apmedia-credit').pop();
const sentOrChecked = (h, key, id) => binding(h, key).pending.includes(id) || h.server.checkedOf(1).has(id);

// --- the gate ---------------------------------------------------------------------------------

test('a span across stages 1 to 3 with stage 1 open sends stage 1\'s checkpoint and banks the rest for their stage, under bank and under ignore alike', async (t) => {
	for (const policy of ['bank', 'ignore']) {
		const { h, key } = await bpSetup(t, { policy });
		await bookSpan(h, HOBBIT, 0, 100 * MIN_MS);
		assert.ok(sentOrChecked(h, key, HOBBIT.cps[0]), policy);
		assert.deepStrictEqual(sorted(binding(h, key).banked), [HOBBIT.cps[1], HOBBIT.cps[2]], policy);
		const c = lastCredit(h);
		assert.deepStrictEqual([c.sent, c.banked, c.staged], [1, 2, 2], policy);
	}
});

test('a finished bookmark sends the open checkpoints, banks the finish and the rest, and its line says what waits for Book Progress', async (t) => {
	const { h, key } = await bpSetup(t);
	await progressItems(h, key, 1);
	await lines(h);
	await bookDone(h, HOBBIT);
	assert.deepStrictEqual(sorted(binding(h, key).banked), sorted([HOBBIT.cps[2], HOBBIT.cps[3], HOBBIT.finish]));
	assert.deepStrictEqual(await lines(h), [`${BOOK} \`${SLOT}\` finished **${HOBBIT.title}**, 2 checks sent and 3 waiting for Book Progress: its last stage opens with the 3rd (1 so far)`]);
	await bookDone(h, PRIDE);
	assert.deepStrictEqual(await lines(h), [`${BOOK} \`${SLOT}\` finished **${PRIDE.title}**, 1 check sent and 3 waiting for Book Progress: its last stage opens with the 3rd (1 so far)`]);
});

test('with nothing open to send a finished book waits whole, and have 0 leaves the parenthesis out', async (t) => {
	const { h } = await bpSetup(t);
	await bookDone(h, PRIDE);
	assert.deepStrictEqual(await lines(h), [`${BOOK} \`${SLOT}\` finished **${PRIDE.title}**, 4 checks waiting for Book Progress: its last stage opens with the 3rd`]);
});

test('announcing all, a credit that finishes nothing says what waits for Book Progress, and completions says nothing of it', async (t) => {
	const { h } = await bpSetup(t, { config: { apMediaAnnounce: 'all' } });
	await bookSpan(h, HOBBIT, 0, 70 * MIN_MS);
	await bookSpan(h, PRIDE, 0, 65 * MIN_MS);
	assert.deepStrictEqual(await lines(h), [
		`${PROGRESS} \`${SLOT}\` **${HOBBIT.title}**: 1 check sent, 1 waiting for Book Progress`,
		`${BOOK} \`${SLOT}\` **${PRIDE.title}**: 2 checks waiting for Book Progress`,
	]);
	h.config.apMediaAnnounce = 'completions';
	await bookSpan(h, HOBBIT, 0, 100 * MIN_MS);
	assert.deepStrictEqual(await lines(h), []);
});

test('a Book Progress posts its arrival, then each open book\'s release open to the next stage; a reconnect posts no arrival again', async (t) => {
	const { h, key } = await bpSetup(t);
	await bookSpan(h, HOBBIT, 0, 100 * MIN_MS);
	await lines(h);
	await progressItems(h, key, 1);
	assert.deepStrictEqual(await lines(h), [
		`${BOOK} \`${SLOT}\` got Book Progress from \`Watcher\`: its audiobooks are open to stage 2 of 4.`,
		`${UNLOCKED} \`${SLOT}\` **${HOBBIT.title}** open to stage 2 of 4, 1 check sent`,
	]);
	await waitFor(() => h.server.checkedOf(1).has(HOBBIT.cps[1]), 'the released checkpoint');
	assert.deepStrictEqual(binding(h, key).banked, [HOBBIT.cps[2]]);
	await dropAndReconnect(h, key);
	assert.deepStrictEqual(await lines(h), [], 'the room sends every item again at a reconnect');
});

test('a slot linked after Book Progress arrived posts no arrival for them', async (t) => {
	const received = [1, 2].map(() => ({ item: W.BOOK_PROGRESS, location: 5, player: 2, flags: 1 }));
	const { linkLines } = await bpSetup(t, { server: { received: { 1: received } } });
	assert.ok(linkLines.length > 0, 'the welcome posts');
	assert.ok(!linkLines.some((line) => line.includes('got Book Progress')), linkLines.join('\n'));
});

test('the copies past the first open one stage each, the last one the finish, which then counts as done, and one past it says so', async (t) => {
	const { h, key } = await bpSetup(t);
	await bookDone(h, HOBBIT);
	await progressItems(h, key, 2);
	assert.deepStrictEqual(binding(h, key).banked, [HOBBIT.finish]);
	await lines(h);
	const before = row(h, key);
	await progressItems(h, key, 1);
	assert.deepStrictEqual(await lines(h), [
		`${BOOK} \`${SLOT}\` got Book Progress from \`Watcher\`: its audiobooks are open to the end.`,
		`${UNLOCKED} \`${SLOT}\` **${HOBBIT.title}** open to the end, 1 check sent`,
	]);
	await waitFor(() => h.server.checkedOf(1).has(HOBBIT.finish), 'the finish');
	assert.deepStrictEqual([row(h, key).done, row(h, key).goalDone], [before.done + 1, before.goalDone + 1]);
	await progressItems(h, key, 1, { player: 0 });
	assert.deepStrictEqual(await lines(h), [`${BOOK} \`${SLOT}\` got Book Progress from \`Archipelago\`: its audiobooks were open to the end already.`]);
});

test('a Buffering in force holds none of what Book Progress releases, and Rights Expired on the book holds it all', async (t) => {
	for (const trap of ['buffering', 'rights']) {
		const { h, key } = await bpSetup(t);
		await bookSpan(h, HOBBIT, 0, 100 * MIN_MS);
		const until = h.clock + 30 * MIN_MS;
		h.store.bindings.patch(key, trap === 'buffering' ? { holdUntil: until } : { expired: { [HOBBIT.key]: until } });
		await progressItems(h, key, 1);
		const b = binding(h, key);
		if (trap === 'buffering') {
			assert.ok(sentOrChecked(h, key, HOBBIT.cps[1]), 'a release waited for its stage: no new credit');
			assert.deepStrictEqual(b.held, []);
		} else {
			assert.deepStrictEqual(b.held, [HOBBIT.cps[1]]);
		}
		assert.deepStrictEqual(b.banked, [HOBBIT.cps[2]], trap);
	}
});

test('credit from before the inventory was known settles at the first items: an open stage\'s ids go out, held by a Buffering as new credit, and a closed stage\'s stay, under ignore too', async (t) => {
	const { h, key } = await bpSetup(t, { policy: 'ignore' });
	runtime(h, key).counts = null;
	await bookDone(h, HOBBIT);
	assert.strictEqual(binding(h, key).banked.length, 5, 'banked until the items are known');
	const until = h.clock + 30 * MIN_MS;
	h.store.bindings.patch(key, { holdUntil: until });
	await lines(h);
	await pushItem(h, key, POPCORN, (c) => c.popcorn > 0);
	const b = binding(h, key);
	assert.deepStrictEqual(b.held, [HOBBIT.cps[0]]);
	assert.deepStrictEqual(sorted(b.banked), sorted([HOBBIT.cps[1], HOBBIT.cps[2], HOBBIT.cps[3], HOBBIT.finish]));
	assert.deepStrictEqual(await lines(h), [`${BOOK} \`${SLOT}\` finished **${HOBBIT.title}**, 1 check held until ${t3(until)} and 4 waiting for Book Progress: its last stage opens with the 3rd`]);
});

test('under strict a checkpoint heard past the open stage earns and banks, and stands as the heard floor', async (t) => {
	const { h, key } = await bpSetup(t, { strict: true });
	await bookSpan(h, HOBBIT, 0, 65 * MIN_MS);
	assert.ok(sentOrChecked(h, key, HOBBIT.cps[0]));
	assert.deepStrictEqual(binding(h, key).banked, [HOBBIT.cps[1]]);
	h.store.bindings.patch(key, { heard: {} });
	runtime(h, key).heard = null;
	const s = h.game._internal.standing(key, HOBBIT.key);
	assert.strictEqual(s.heard.throughMs, 60 * MIN_MS, 'the banked checkpoint\'s mark');
});

test('a series\' locked later book follows locked_watches: under ignore its checks are dropped', async (t) => {
	const { h, key } = await bpSetup(t, { policy: 'ignore' });
	await bookSpan(h, W.SECOND, 0, 40 * MIN_MS);
	assert.deepStrictEqual([binding(h, key).banked, binding(h, key).pending], [[], []]);
	assert.strictEqual(lastCredit(h), undefined);
});

test('a banked stage id stays in own through the next items, and a collected checkpoint of a closed stage played again joins own', async (t) => {
	const { h, key } = await bpSetup(t);
	await bookSpan(h, HOBBIT, 0, 65 * MIN_MS);
	await pushItem(h, key, POPCORN, (c) => c.popcorn > 0);
	const own = () => credit.unpackIds(binding(h, key).own);
	assert.ok(own().has(HOBBIT.cps[1]));
	h.server.checkFromElsewhere(1, [HOBBIT.cps[2]]);
	await waitFor(() => runtime(h, key).checked.has(HOBBIT.cps[2]), 'the collect');
	assert.ok(!own().has(HOBBIT.cps[2]));
	await bookSpan(h, HOBBIT, 0, 100 * MIN_MS);
	assert.ok(own().has(HOBBIT.cps[2]), 'the book is open');
});

test('a block this bot cannot read sends a stage-1 checkpoint and banks every other, logs once per seed, and posts no arrival', async (t) => {
	const sd = W.world5({ bookProgress: 4 });
	sd.book_progress.stages = 25;
	const { h, key } = await bpSetup(t, { sd });
	const LOG = `Plex Media: ${SLOT}'s seed has Book Progress this bot cannot read (stages 25), so it keeps every audiobook check past the first stage banked.`;
	const logged = () => h.logger.lines.filter((l) => l.text === LOG);
	assert.strictEqual(logged().length, 1);
	assert.strictEqual(logged()[0].level, 'info');
	await bookDone(h, HOBBIT);
	assert.ok(sentOrChecked(h, key, HOBBIT.cps[0]));
	assert.deepStrictEqual(sorted(binding(h, key).banked), sorted([HOBBIT.cps[1], HOBBIT.cps[2], HOBBIT.cps[3], HOBBIT.finish]));
	await lines(h);
	await progressItems(h, key, 3);
	assert.strictEqual(binding(h, key).banked.length, 4, 'no stage opens');
	assert.deepStrictEqual(await lines(h), []);
	await dropAndReconnect(h, key);
	assert.strictEqual(logged().length, 1);
});

// --- Wild Tickets, Fast Forwards and checks by hand ----------------------------------------------

test('a Wild Ticket opens no stage: an open book gets the open-already reply with its stage, and a locked series book opens to the stage reached', async (t) => {
	const { h, key } = await bpSetup(t);
	await receive(h, key, WILD);
	const open = await h.game.redeem(key, HOBBIT.key);
	assert.deepStrictEqual([open.ok, open.message], [false, `**${HOBBIT.title}** is open already, to stage 1 of 4: Book Progress opens its next stage, and a Wild Ticket opens no stage.`]);
	assert.strictEqual(binding(h, key).wildUsed, 0);
	await bookDone(h, W.SECOND);
	assert.strictEqual(binding(h, key).banked.length, 3, 'locked: banked under bank');
	await progressItems(h, key, 1);
	const res = await h.game.redeem(key, W.SECOND.key);
	assert.strictEqual(res.message, `${TICKET} Spent a Wild Ticket on **${W.SECOND.title}**. 1 banked check went out. 0 tickets left.`);
	assert.ok(sentOrChecked(h, key, W.SECOND.cps[0][1]));
	assert.deepStrictEqual(sorted(binding(h, key).banked), sorted([W.SECOND.cps[1][1], W.SECOND.finish]));
	await progressItems(h, key, 2);
	assert.strictEqual((await h.game.redeem(key, HOBBIT.key)).message, `**${HOBBIT.title}** is open already.`, 'at the last stage');
});

test('a Fast Forward whose next checkpoint is in a closed stage banks it and is spent, its reply naming the stage', async (t) => {
	const { h, key } = await bpSetup(t);
	await pushItem(h, key, FAST_FORWARD, (c) => c.useful.fastForward >= 1);
	const res = await h.game.fastForward(key, PRIDE.key);
	assert.ok(res.ok, res.message);
	assert.strictEqual(res.message, `${FORWARD} \`${SLOT}\` spent a Fast Forward on **${PRIDE.title}**: 1 check banked until stage 2 opens with the 1st Book Progress. 0 Fast Forwards left.`);
	assert.deepStrictEqual([res.banked, res.staged], [1, 1]);
	assert.deepStrictEqual(binding(h, key).banked, [PRIDE.cps[0]]);
	await progressItems(h, key, 1);
	await pushItem(h, key, FAST_FORWARD, (c) => c.useful.fastForward >= 2);
	const next = await h.game.fastForward(key, PRIDE.key);
	assert.strictEqual(next.message, `${FORWARD} \`${SLOT}\` spent a Fast Forward on **${PRIDE.title}**: 1 check banked until stage 3 opens with the 2nd Book Progress (1 so far). 0 Fast Forwards left.`);
});

test('under strict a Fast Forward across a seam sends or holds the open stage\'s checkpoint and banks the next', async (t) => {
	for (const hold of [false, true]) {
		const sd = W.world5({ bookProgress: 4 });
		const hobbit = sd.entries.find((e) => e.w === HOBBIT.workId);
		hobbit.cp = [[5, HOBBIT.cps[0], 1], [8, HOBBIT.cps[1], 2], [90, HOBBIT.cps[2], 3], [120, HOBBIT.cps[3], 3]];
		const { h, key } = await bpSetup(t, { sd, strict: true });
		await pushItem(h, key, FAST_FORWARD, (c) => c.useful.fastForward >= 1);
		const until = h.clock + 30 * MIN_MS;
		if (hold) h.store.bindings.patch(key, { holdUntil: until });
		const res = await h.game.fastForward(key, HOBBIT.key);
		const part = hold ? `1 check held by a trap until ${t3(until)}` : '1 check sent';
		assert.strictEqual(res.message, `${FORWARD} \`${SLOT}\` spent a Fast Forward on **${HOBBIT.title}**: The first 10m count as heard. ${part}, 1 banked until stage 2 opens with the 1st Book Progress. 0 Fast Forwards left.`);
	}
});

test('a check by hand counts what went out and what waits for Book Progress apart', async (t) => {
	const { h, key } = await bpSetup(t);
	const sent = await h.game.creditManual(key, HOBBIT.key, { atMs: '70m' });
	assert.strictEqual(sent.message, `${DONE} **${HOBBIT.title}**: 1 check sent. 1 more waits for Book Progress.`);
	assert.deepStrictEqual([sent.sent, sent.banked, sent.staged], [1, 1, 1]);
	const waiting = await h.game.creditManual(key, PRIDE.key, { atMs: '65m' });
	assert.strictEqual(waiting.message, `${BOOK} **${PRIDE.title}**: 2 checks waiting for Book Progress; stage 2 of 4 opens with the 1st.`);
	await progressItems(h, key, 1);
	const until = h.clock + 30 * MIN_MS;
	h.store.bindings.patch(key, { holdUntil: until });
	const held = await h.game.creditManual(key, W.FIRST.key);
	assert.strictEqual(held.message, `${BUFFERING} **${W.FIRST.title}**: 1 check held by a trap until ${t3(until)}. 1 more waits for Book Progress.`);
	h.store.bindings.patch(key, { holdUntil: 0 });
	const more = await h.game.creditManual(key, PRIDE.key);
	assert.strictEqual(more.message, `${BOOK} **${PRIDE.title}**: 2 checks waiting for Book Progress; stage 3 of 4 opens with the 2nd (1 so far).`);
});

// --- the views ----------------------------------------------------------------------------------

const { listPages } = require('../commands/apmedia.js/list.js');
const { progressText, picksText } = require('../commands/apmedia.js/progress.js');
const statusCommand = require('../commands/apmedia.js/status.js');

const BULLET = String.fromCharCode(0x2022);
const DOT = String.fromCharCode(0x00b7);
const OPEN = `${String.fromCharCode(0x25b6)}${String.fromCharCode(0xfe0f)}`;
const LOCKED = String.fromCodePoint(0x1f512);
const HINT = String.fromCodePoint(0x1f4a1);
const pageLines = (res) => listPages(res).join('\n').split('\n');
const listRow = (res, book) => res.groups.flatMap((g) => g.rows).find((r) => r.entryKey === book.key);
const hintOf = (h, location) => h.game._internal.describeHint({ watchId: 0, seedName: 'Seed_PLEX', slot: SLOT, location });

test('the ready view marks an audiobook with how far it is open, until its last stage', async (t) => {
	const { h, key } = await bpSetup(t);
	let res = h.game.list(key, 'ready');
	assert.deepStrictEqual(listRow(res, HOBBIT).stage, { open: 1, of: 4, openToMs: 40 * MIN_MS, finished: null });
	assert.ok(pageLines(res).includes(`${BULLET} ${HOBBIT.title} ${DOT} 2h40m ${DOT} open to 40m (stage 1 of 4)`));
	assert.ok(pageLines(res).includes(`${BULLET} ${PRIDE.title} ${DOT} 1h50m ${DOT} open to 27m (stage 1 of 4)`));
	await progressItems(h, key, 3);
	res = h.game.list(key, 'ready');
	assert.ok(!('stage' in listRow(res, HOBBIT)), 'open to the end');
	assert.ok(pageLines(res).includes(`${BULLET} ${HOBBIT.title} ${DOT} 2h40m`));
});

test('a book finished before its last stage opened leaves the picks and their count, and its row says it is finished', async (t) => {
	const { h, key } = await bpSetup(t);
	await progressItems(h, key, 1);
	await bookDone(h, HOBBIT);
	const res = h.game.list(key, 'ready');
	assert.deepStrictEqual(listRow(res, HOBBIT).stage, { open: 2, of: 4, openToMs: 80 * MIN_MS, finished: 3 });
	assert.ok(pageLines(res).includes(`${BULLET} ${HOBBIT.title} ${DOT} 2h40m ${DOT} finished, 3 checks waiting for Book Progress`));
	const out = await h.game.progress(key);
	assert.ok(!out.picks.some((s) => s.entryKey === HOBBIT.key));
	assert.strictEqual(out.open, res.totals.ready - 1, 'it still reads ready in the list');

	const strict = await bpSetup(t, { strict: true });
	await bookDone(strict.h, HOBBIT);
	assert.deepStrictEqual(binding(strict.h, strict.key).banked, [HOBBIT.finish], 'a finished bookmark proves no listening under strict');
	const picks = await strict.h.game.progress(strict.key);
	assert.ok(picks.picks.some((p) => p.entryKey === HOBBIT.key), 'checkpoints left to earn: still a pick');
	assert.strictEqual((await strict.h.game.progress(strict.key, HOBBIT.key)).standing.stages.finishWaits, false, 'a banked finish is earned');
});

test('one title in full has the stage line after its checkpoints and the waiting part, and a pick waiting for a stage comes after every title that earns now', async (t) => {
	const { h, key } = await bpSetup(t);
	await bookSpan(h, PRIDE, 0, 65 * MIN_MS);
	const one = await h.game.progress(key, PRIDE.key);
	assert.deepStrictEqual(one.standing.stages, { open: 1, of: 4, openToMs: 27 * MIN_MS, have: 0, finishWaits: true });
	assert.deepStrictEqual(one.standing.checkpoints.next, { minute: 90, atMs: 90 * MIN_MS, id: PRIDE.cps[2], stage: 4 });
	assert.strictEqual(one.standing.waiting.staged, 2);
	const text = progressText(one).split('\n');
	const at = text.indexOf('> Checkpoints: 2 of 3 earned; the next is at 1h30m.');
	assert.deepStrictEqual(text.slice(at, at + 2), ['> Checkpoints: 2 of 3 earned; the next is at 1h30m.', `> ${BOOK} Open to 27m of 1h50m (stage 1 of 4); stage 2 opens with the 1st Book Progress.`]);
	assert.ok(text.includes('> Waiting: 2 waiting for Book Progress.'), text.join('\n'));
	const picks = await h.game.progress(key);
	assert.deepStrictEqual(picks.picks.map((s) => s.title), ['The Matrix (1999)', 'Halloween (2018)', 'Halloween (2018)', HOBBIT.title, PRIDE.title]);
	assert.ok(picksText(picks, '!').split('\n').includes(`${BULLET} **${PRIDE.title}**${' '}${DOT} 1h50m ${DOT} next check at 1h30m, banked until stage 4 opens`));
	await progressItems(h, key, 1);
	const later = (await h.game.progress(key, PRIDE.key)).standing;
	assert.strictEqual(later.text.stage, 'Open to 55m of 1h50m (stage 2 of 4); stage 3 opens with the 2nd Book Progress (1 so far).');
});

test('a hinted book waiting for a stage ranks after an open movie with no hint, its pick naming the hint last, and one with nothing left but its finish says so', async (t) => {
	const { h, key } = await bpSetup(t);
	for (const k of ['movie|rk:2002', 'movie|rk:2003', W.SIDE.key]) await h.game.creditManual(key, k);
	h.monitor.setHints([{ finder: SLOT, receiver: 'Watcher', item: 'Key', location: W.FIRST.cps[0][1], priority: true }]);
	const picks = await h.game.progress(key);
	assert.deepStrictEqual(picks.picks.map((s) => s.title), ['The Matrix (1999)', HOBBIT.title, PRIDE.title, W.FIRST.title]);
	const lines = picksText(picks, '!').split('\n');
	assert.ok(lines.includes(`${BULLET} **${W.FIRST.title}** ${DOT} 1h ${DOT} next check at 30m, banked until stage 2 opens ${DOT} ${HINT} hinted for \`Watcher\` (priority)`), lines.join('\n'));
	await bookSpan(h, W.FIRST, 0, 40 * MIN_MS);
	const only = (await h.game.progress(key)).picks.find((s) => s.entryKey === W.FIRST.key);
	assert.ok(picksText({ ...picks, picks: [only] }, '!').split('\n').includes(`${BULLET} **${W.FIRST.title}** ${DOT} 1h ${DOT} 30m to finish, its finish banked until the last stage opens ${DOT} ${HINT} hinted for \`Watcher\` (priority)`));
});

/** A slot with played on whose two Halloweens and Side Story a check by hand finished: its four open titles all fit in the five picks. */
async function fourOpen(t) {
	const { h, key } = await bpSetup(t);
	for (const k of ['movie|rk:2002', 'movie|rk:2003', W.SIDE.key]) await h.game.creditManual(key, k);
	await h.game.setSwitch(key, 'played', 'on');
	await lines(h);
	return { h, key };
}

const pickOf = (picks, book) => picksText(picks, '!').split('\n').find((line) => line.startsWith(`${BULLET} **${book.title}**`));

test('with played on, a book another player\'s collect checked whole reads its length to finish at its normal tier', async (t) => {
	const { h, key } = await fourOpen(t);
	await fromElsewhere(h, key, [PRIDE.finish, ...PRIDE.cps]);
	const picks = await h.game.progress(key);
	assert.strictEqual(pickOf(picks, PRIDE), `${BULLET} **${PRIDE.title}** ${DOT} 1h50m ${DOT} 1h50m to finish`);
	assert.deepStrictEqual(picks.picks.map((p) => p.title), [PRIDE.title, 'The Matrix (1999)', HOBBIT.title, W.FIRST.title], 'tier 4, with 3 checkpoints earned');
	const s = (await h.game.progress(key, PRIDE.key)).standing;
	assert.deepStrictEqual([s.status, s.collected, s.checkpoints.next, s.stages.open, s.stages.finishWaits], ['ready', true, null, 1, false]);
});

test('a book whose checkpoints a collect checked and whose finish is unearned still waits for its last stage, after every title that earns now', async (t) => {
	const { h, key } = await fourOpen(t);
	await fromElsewhere(h, key, PRIDE.cps);
	const picks = await h.game.progress(key);
	assert.strictEqual(pickOf(picks, PRIDE), `${BULLET} **${PRIDE.title}** ${DOT} 1h50m ${DOT} 1h50m to finish, its finish banked until the last stage opens`);
	assert.deepStrictEqual(picks.picks.map((p) => p.title), ['The Matrix (1999)', HOBBIT.title, W.FIRST.title, PRIDE.title]);
	const s = (await h.game.progress(key, PRIDE.key)).standing;
	assert.deepStrictEqual([s.status, s.collected, s.checkpoints.next, s.stages.open, s.stages.finishWaits], ['ready', false, null, 1, true]);
});

test('with played on, a book whose finish alone a collect checked still waits for its next checkpoint\'s stage, and takes its usual tier once that stage opens', async (t) => {
	const { h, key } = await fourOpen(t);
	await fromElsewhere(h, key, [PRIDE.finish]);
	let picks = await h.game.progress(key);
	assert.strictEqual(pickOf(picks, PRIDE), `${BULLET} **${PRIDE.title}** ${DOT} 1h50m ${DOT} next check at 30m, banked until stage 2 opens`);
	assert.deepStrictEqual(picks.picks.map((p) => p.title), ['The Matrix (1999)', HOBBIT.title, PRIDE.title, W.FIRST.title], 'tier 6: after The Hobbit, which comes later in the list');
	const s = (await h.game.progress(key, PRIDE.key)).standing;
	assert.deepStrictEqual([s.status, s.collected, s.collectedLeft, s.checkpoints.next.stage, s.stages.open, s.stages.finishWaits], ['ready', true, 3, 2, 1, false]);
	await progressItems(h, key, 1);
	picks = await h.game.progress(key);
	assert.strictEqual(pickOf(picks, PRIDE), `${BULLET} **${PRIDE.title}** ${DOT} 1h50m ${DOT} first check at 30m`);
	assert.deepStrictEqual(picks.picks.map((p) => p.title), ['The Matrix (1999)', PRIDE.title, HOBBIT.title, W.FIRST.title], 'stage 2 open: tier 5, before The Hobbit in list order');
});

test('a series\' locked book has no stage line and counts what it banked as banked until it unlocks', async (t) => {
	const { h, key } = await bpSetup(t);
	await bookDone(h, W.SECOND);
	const s = (await h.game.progress(key, W.SECOND.key)).standing;
	assert.deepStrictEqual([s.status, s.stages, s.waiting], ['locked', null, { pending: 0, banked: 3, held: 0 }]);
	assert.ok(!('stage' in s.text));
	const text = progressText({ slot: SLOT, standing: s });
	assert.ok(text.includes('> Waiting: 3 banked until it unlocks.'), text);
	assert.ok(!text.includes('Book Progress'), text);
});

test('the open stage reads in whole minutes: a stage that ends in the 30 s before a minute shows the minute before', async (t) => {
	const sd = W.world5({ bookProgress: 10 });
	const pride = sd.entries.find((e) => e.w === PRIDE.workId);
	Object.assign(pride, { d: 5994000, pa: [[26001, 260001, 5994000]], cp: [[10, PRIDE.cps[0], 2]] });
	const { h, key } = await bpSetup(t, { sd, stages: 10 });
	const s = (await h.game.progress(key, PRIDE.key)).standing;
	assert.strictEqual(s.stages.openToMs, 9 * MIN_MS);
	assert.strictEqual(s.text.stage, 'Open to 9m of 1h40m (stage 1 of 10); stage 2 opens with the 1st Book Progress.');
	assert.ok(pageLines(h.game.list(key, 'ready')).includes(`${BULLET} ${PRIDE.title} ${DOT} 1h40m ${DOT} open to 9m (stage 1 of 10)`));
});

test('status gives the Book Progress line among the items and splits what is banked', async (t) => {
	const { h, key } = await bpSetup(t);
	await bookSpan(h, PRIDE, 0, 65 * MIN_MS);
	let r = row(h, key);
	assert.deepStrictEqual([r.banked, r.staged, r.bookProgress], [2, 2, { have: 0, copies: 3, open: 1, stages: 4 }]);
	let block = statusCommand.block(r, { showUser: false }).rows;
	assert.ok(block.includes('> 2 checks waiting for Book Progress.'), block.join('\n'));
	assert.ok(block.includes(`> ${BOOK} Book Progress: 0 of 3 received; audiobooks open to stage 1 of 4.`), block.join('\n'));
	await bookDone(h, W.SECOND);
	r = row(h, key);
	block = statusCommand.block(r, { showUser: false }).rows;
	assert.ok(block.includes('> 3 checks banked until their titles unlock, 2 waiting for Book Progress.'), block.join('\n'));
	await progressItems(h, key, 4);
	r = row(h, key);
	assert.deepStrictEqual(r.bookProgress, { have: 4, copies: 3, open: 4, stages: 4 });
	block = statusCommand.block(r, { showUser: false }).rows;
	assert.ok(block.includes(`> ${BOOK} Book Progress: 3 of 3 received; audiobooks open to the end.`), block.join('\n'));
	assert.strictEqual(row(h, key).staged, 0);
});

test('the hint lines name the stage a checkpoint or the finish waits for, and keep today\'s lines once it is open', async (t) => {
	const { h, key } = await bpSetup(t);
	await bookSpan(h, PRIDE, 0, 65 * MIN_MS);
	await progressItems(h, key, 1);
	assert.strictEqual(hintOf(h, HOBBIT.cps[0]), `${OPEN} Open and not started: this check is at 30m.`, 'stage 1, open');
	assert.strictEqual(hintOf(h, HOBBIT.cps[2]), `${OPEN} Open to 1h20m (stage 2 of 4): this check at 1h30m is in stage 3, which opens with the 2nd Book Progress (1 so far).`);
	assert.strictEqual(hintOf(h, HOBBIT.finish), `${OPEN} Open to 1h20m of 2h40m (stage 2 of 4): this check comes when it is finished, and its last stage opens with the 3rd Book Progress (1 so far).`);
	assert.strictEqual(hintOf(h, PRIDE.cps[1]), `${LOCKED} Earned already, waiting for Book Progress: stage 3 opens with the 2nd (1 so far).`);
	await progressItems(h, key, 2);
	assert.strictEqual(hintOf(h, HOBBIT.finish), `${OPEN} Open (2h40m): this check comes when it is finished.`, 'the last stage open');
	assert.strictEqual(hintOf(h, HOBBIT.cps[2]), `${OPEN} Open and not started: this check is at 1h30m.`);
	assert.strictEqual((await h.game.progress(key, HOBBIT.key)).standing.text.stage, null, 'no stage line at the last stage');
});

test('the welcome names the stages and how far they are open, and the pool its Book Progress first', async (t) => {
	const { linkLines } = await bpSetup(t);
	assert.ok(linkLines.includes('In its pool: 3 Book Progress, 2 Wild Tickets, 2 Fast Forwards, 1 Remote Control, 69 snacks and no traps. The Snack Bar trades 10 snacks for a Fast Forward or a Remote Control, 3 times (`/apmedia snackbar`).'), linkLines.join('\n'));
	assert.strictEqual(linkLines[linkLines.length - 1], `${BOOK} Book Progress: its audiobooks open in 4 stages, open to stage 1 now; each Book Progress from the multiworld opens the next stage of every one, 3 in all.`);
	const received = [1, 2].map(() => ({ item: W.BOOK_PROGRESS, location: 5, player: 2, flags: 1 }));
	const late = await bpSetup(t, { server: { received: { 1: received } } });
	assert.ok(late.linkLines.includes(`${BOOK} Book Progress: its audiobooks open in 4 stages, open to stage 3 now; each Book Progress from the multiworld opens the next stage of every one, 3 in all.`), late.linkLines.join('\n'));
	const end = await bpSetup(t, { server: { received: { 1: [...received, ...received] } } });
	assert.ok(end.linkLines.includes(`${BOOK} Book Progress: its audiobooks open in 4 stages, open to the end now; each Book Progress from the multiworld opens the next stage of every one, 3 in all.`));
	const plain = await bpSetup(t, { sd: W.world5() });
	assert.ok(!plain.linkLines.some((line) => line.includes('Book Progress')), 'a seed without the block');
});
