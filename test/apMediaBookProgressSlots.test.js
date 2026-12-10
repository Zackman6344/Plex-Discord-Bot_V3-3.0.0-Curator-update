// 8.16's edge case (world 0.4.1): one seed with two Plex Media slots that list the same audiobooks,
// one generated with Book Progress on (a `book_progress` block in its slot_data) and one without.
// A location has one id in both, each slot has its own rule and stages, and the bot gates each slot
// by its own slot_data: the block slot banks a check whose stage is not open yet, the other sends
// every check at once as a 0.4.0 seed does, and an item one slot receives never opens a stage of the
// other.
// Each slot's list, status, progress, hint lines and waiting marks read its own block, or none.
//
// Harness: test/helpers/apMediaHarness.js with three slots in the stand-in room: ZackPlex (slot 1)
// on test/helpers/apMediaWorld5.js's slot_data with a block of 4 stages, Watcher (slot 2, which
// sends every item), and ZackTwo (slot 3) on the harness's list as world 0.4.0 wrote it: no
// book_progress or book_series_order key, and cp rows without a stage. One test reads ZackTwo's list
// as world 0.4.1 writes a slot without Book Progress too (book_progress null). Both slots are the
// owner's and hold The Hobbit and Pride and Prejudice open, so one book event credits both. At 4
// stages The Hobbit's checkpoints at 30, 60, 90 and 120 minutes are in stages 1, 2, 3 and 3, Pride
// and Prejudice's at 30, 60 and 90 in 2, 3 and 4, and every finish in stage 4. Emoji are built from
// char codes so the file stays ASCII.

const test = require('node:test');
const assert = require('node:assert');
const {
	setup, linkSlot, settledPosts, runtime, waitFor, slotData,
	SLOT, SEED, OWNER, START, ALL_LOCATIONS, MIN_MS,
} = require('./helpers/apMediaHarness.js');
const W = require('./helpers/apMediaWorld5.js');
const { listPages } = require('../commands/apmedia.js/list.js');
const { progressText, picksText } = require('../commands/apmedia.js/progress.js');
const statusCommand = require('../commands/apmedia.js/status.js');

const TWO = 'ZackTwo';
const { HOBBIT, PRIDE } = W;
const BOOK = String.fromCodePoint(0x1f4d6);
const UNLOCKED = String.fromCodePoint(0x1f513);
const DONE = String.fromCharCode(0x2705);
const OPEN = `${String.fromCharCode(0x25b6)}${String.fromCharCode(0xfe0f)}`;
const BULLET = String.fromCharCode(0x2022);
const DOT = String.fromCharCode(0x00b7);
const keyItem = (item) => ({ item, player: 2, flags: 1 });

/**
 * ZackTwo's slot_data: the harness's list without a block, as world 0.4.0 wrote it (neither key) or
 * as 0.4.1 writes a slot with Book Progress off (book_progress null, book_series_order false).
 */
function plain(shape) {
	const sd = slotData();
	if (shape === '0.4.0') {
		delete sd.book_progress;
		delete sd.book_series_order;
		sd.world_version = '0.4.0';
	}
	assert.ok(sd.entries.filter((e) => e.k === 'book').every((e) => e.cp.every((row) => row.length === 2)), 'cp rows without a stage');
	return sd;
}

async function twoSlots(t, { shape = '0.4.0', placements = {} } = {}) {
	const h = await setup(t, {
		room: { known: true, slots: { [SLOT]: 'Plex Media', Watcher: 'ChecksFinder', [TWO]: 'Plex Media' } },
		server: {
			slots: [{ name: SLOT, game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }, { name: TWO, game: 'Plex Media' }],
			slotData: { 1: W.world5({ bookProgress: 4 }), 3: plain(shape) },
			locations: { 1: W.LOCATIONS5, 3: ALL_LOCATIONS },
			startInventory: { 1: W.start5({ bookProgress: 4 }), 3: [...START, { item: HOBBIT.unit, flags: 1 }, { item: PRIDE.unit, flags: 1 }] },
			placements,
		},
	});
	const blockKey = await linkSlot(h);
	const blockLines = await lines(h);
	const plainKey = await linkSlot(h, { slot: TWO });
	const plainLines = await lines(h);
	return { h, blockKey, plainKey, blockLines, plainLines };
}

async function settle(h) {
	await h.game._internal.idle();
	await new Promise((resolve) => setTimeout(resolve, 40));
	await h.game._internal.idle();
}

async function lines(h) {
	return (await settledPosts(h)).flatMap((post) => post.split('\n'));
}

/** n Book Progress pushed by the room to one slot (1 or 3), and that slot's count reaching them. */
async function progressItems(h, key, slot, n = 1) {
	const have = () => (runtime(h, key).counts ? runtime(h, key).counts.units.get(W.BOOK_PROGRESS) || 0 : 0);
	const want = have() + n;
	h.server.pushItems(slot, Array.from({ length: n }, () => ({ item: W.BOOK_PROGRESS, location: 999, player: 2, flags: 1 })));
	await waitFor(() => have() >= want, 'the Book Progress');
	await settle(h);
}

async function bookEvent(h, book, more) {
	await h.game._internal.handleEvent({ source: 'book', userIds: [OWNER], workId: book.workId, at: h.clock, ...more });
	await settle(h);
}

/** Every check either slot sent has reached the room. */
async function counted(h, keys) {
	await waitFor(() => keys.every((key) => binding(h, key).pending.length === 0), 'the room\'s count');
	await settle(h);
}

const sorted = (ids) => [...ids].sort((x, y) => x - y);
const binding = (h, key) => h.store.bindings.get(key);
const statusRow = (h, key, waitingFor = null) => h.game.status(key, { waitingFor }).bindings[0];
const listRow = (res, book) => res.groups.flatMap((g) => g.rows).find((r) => r.entryKey === book.key);
const pageLines = (res) => listPages(res).join('\n').split('\n');
const pickOf = (picks, book) => picksText(picks, '!').split('\n').find((line) => line.startsWith(`${BULLET} **${book.title}**`));
const hintOf = (h, slot, location) => h.game._internal.describeHint({ watchId: 0, seedName: SEED, slot, location });
const HOBBIT_IDS = [...HOBBIT.cps, HOBBIT.finish];

test('two slots of one seed listing one audiobook, one with a Book Progress block and one without, each gate it by their own slot_data', async (t) => {
	for (const shape of ['0.4.0', '0.4.1']) {
		const { h, blockKey, plainKey, blockLines, plainLines } = await twoSlots(t, { shape });
		assert.ok(blockLines.includes(`${BOOK} Book Progress: its audiobooks open in 4 stages, open to stage 1 now; each Book Progress from the multiworld opens the next stage of every one, 3 in all.`), blockLines.join('\n'));
		assert.ok(!plainLines.some((line) => line.includes('Book Progress')), plainLines.join('\n'));
		await bookEvent(h, HOBBIT, { type: 'complete' });
		await counted(h, [blockKey, plainKey]);
		assert.deepStrictEqual(HOBBIT_IDS.filter((id) => h.server.checkedOf(1).has(id)), [HOBBIT.cps[0]], shape);
		assert.deepStrictEqual(sorted(binding(h, blockKey).banked), sorted(HOBBIT_IDS.slice(1)), shape);
		assert.deepStrictEqual(HOBBIT_IDS.filter((id) => h.server.checkedOf(3).has(id)), HOBBIT_IDS, `${shape}: every check at once`);
		assert.deepStrictEqual(binding(h, plainKey).banked, [], shape);
		const credits = h.events.filter((e) => e.kind === 'apmedia-credit').map((c) => [c.slot, c.sent, c.banked, c.staged]);
		assert.deepStrictEqual(credits, [[SLOT, 1, 4, 4], [TWO, 5, 0, 0]], shape);
		assert.deepStrictEqual(await lines(h), [
			`${BOOK} \`${SLOT}\` finished **${HOBBIT.title}**, 1 check sent and 4 waiting for Book Progress: its last stage opens with the 3rd`,
			`${DONE} \`${TWO}\` finished **${HOBBIT.title}**, 5 checks sent`,
		], shape);
	}
});

test('a Book Progress one slot receives opens no stage of the other', async (t) => {
	const { h, blockKey, plainKey } = await twoSlots(t);
	await bookEvent(h, HOBBIT, { type: 'span', fromMs: 0, toMs: 100 * MIN_MS });
	await counted(h, [blockKey, plainKey]);
	assert.deepStrictEqual(sorted(binding(h, blockKey).banked), sorted([HOBBIT.cps[1], HOBBIT.cps[2]]));
	await lines(h);

	await progressItems(h, plainKey, 3, 2);
	assert.deepStrictEqual(sorted(binding(h, blockKey).banked), sorted([HOBBIT.cps[1], HOBBIT.cps[2]]), 'still banked for their stages');
	assert.deepStrictEqual(statusRow(h, blockKey).bookProgress, { have: 0, copies: 3, open: 1, stages: 4 });
	assert.strictEqual(listRow(h.game.list(blockKey, 'ready'), HOBBIT).stage.open, 1);
	assert.deepStrictEqual([statusRow(h, plainKey).bookProgress, statusRow(h, plainKey).staged], [null, 0]);
	assert.deepStrictEqual(await lines(h), [], 'no arrival on a slot without a block, and nothing released');

	await progressItems(h, blockKey, 1, 1);
	assert.deepStrictEqual(await lines(h), [
		`${BOOK} \`${SLOT}\` got Book Progress from \`Watcher\`: its audiobooks are open to stage 2 of 4.`,
		`${UNLOCKED} \`${SLOT}\` **${HOBBIT.title}** open to stage 2 of 4, 1 check sent`,
	]);
	await waitFor(() => h.server.checkedOf(1).has(HOBBIT.cps[1]), 'the released checkpoint');
	assert.deepStrictEqual(binding(h, blockKey).banked, [HOBBIT.cps[2]]);
	assert.deepStrictEqual(statusRow(h, blockKey).bookProgress, { have: 1, copies: 3, open: 2, stages: 4 });
	assert.deepStrictEqual([statusRow(h, plainKey).bookProgress, statusRow(h, plainKey).staged], [null, 0]);
	assert.ok(!('stage' in listRow(h.game.list(plainKey, 'ready'), HOBBIT)));
	assert.strictEqual((await h.game.progress(plainKey, HOBBIT.key)).standing.stages, null);
});

test('each slot\'s list, status, progress, hint lines and waiting marks read its own block, or none', async (t) => {
	const placements = { [HOBBIT.cps[0]]: keyItem(77), [PRIDE.cps[1]]: keyItem(78) };
	const { h, blockKey, plainKey } = await twoSlots(t, { placements });
	for (const key of [blockKey, plainKey]) {
		await h.game.setSwitch(key, 'waiting', 'on');
		await waitFor(() => runtime(h, key).scout, 'the room\'s answer');
	}
	await settle(h);
	const marks = (key) => h.game.list(key, 'ready', { waitingFor: OWNER }).groups.flatMap((g) => g.rows).filter((r) => 'waiting' in r).map((r) => [r.entryKey, r.waiting.items]);
	assert.deepStrictEqual(marks(blockKey), [[HOBBIT.key, 1]], 'Pride and Prejudice\'s key item is in stage 3, not open');
	assert.deepStrictEqual(marks(plainKey), [[PRIDE.key, 1], [HOBBIT.key, 1]]);
	assert.deepStrictEqual(statusRow(h, blockKey, OWNER).waiting, { titles: 1, items: 1, players: ['Watcher'] });
	assert.deepStrictEqual(statusRow(h, plainKey, OWNER).waiting, { titles: 2, items: 2, players: ['Watcher'] });

	await bookEvent(h, HOBBIT, { type: 'span', fromMs: 0, toMs: 100 * MIN_MS });
	await counted(h, [blockKey, plainKey]);
	await lines(h);

	const blockList = h.game.list(blockKey, 'ready');
	const plainList = h.game.list(plainKey, 'ready');
	assert.deepStrictEqual(listRow(blockList, HOBBIT).stage, { open: 1, of: 4, openToMs: 40 * MIN_MS, finished: null });
	assert.ok(pageLines(blockList).includes(`${BULLET} ${HOBBIT.title} ${DOT} 2h40m ${DOT} open to 40m (stage 1 of 4)`), pageLines(blockList).join('\n'));
	assert.ok(!('stage' in listRow(plainList, HOBBIT)));
	assert.ok(pageLines(plainList).includes(`${BULLET} ${HOBBIT.title} ${DOT} 2h40m`), pageLines(plainList).join('\n'));

	const blockRow = statusRow(h, blockKey);
	const plainRow = statusRow(h, plainKey);
	assert.deepStrictEqual([blockRow.banked, blockRow.staged, blockRow.bookProgress], [2, 2, { have: 0, copies: 3, open: 1, stages: 4 }]);
	assert.deepStrictEqual([plainRow.banked, plainRow.staged, plainRow.bookProgress], [0, 0, null]);
	const blockRows = statusCommand.block(blockRow, { showUser: false }).rows;
	assert.ok(blockRows.includes(`> ${BOOK} Book Progress: 0 of 3 received; audiobooks open to stage 1 of 4.`), blockRows.join('\n'));
	assert.ok(blockRows.includes('> 2 checks waiting for Book Progress.'), blockRows.join('\n'));
	const plainRows = statusCommand.block(plainRow, { showUser: false }).rows;
	assert.ok(!plainRows.some((line) => line.includes('Book Progress')), plainRows.join('\n'));

	const blockOne = await h.game.progress(blockKey, HOBBIT.key);
	const plainOne = await h.game.progress(plainKey, HOBBIT.key);
	assert.deepStrictEqual(blockOne.standing.stages, { open: 1, of: 4, openToMs: 40 * MIN_MS, have: 0, finishWaits: true });
	assert.deepStrictEqual(blockOne.standing.waiting, { pending: 0, banked: 2, held: 0, staged: 2 });
	assert.deepStrictEqual(blockOne.standing.checkpoints.next, { minute: 120, atMs: 120 * MIN_MS, id: HOBBIT.cps[3], stage: 3 });
	const blockText = progressText(blockOne).split('\n');
	assert.ok(blockText.includes(`> ${BOOK} Open to 40m of 2h40m (stage 1 of 4); stage 2 opens with the 1st Book Progress.`), blockText.join('\n'));
	assert.ok(blockText.includes('> Waiting: 2 waiting for Book Progress.'), blockText.join('\n'));
	assert.strictEqual(plainOne.standing.stages, null);
	assert.deepStrictEqual(plainOne.standing.waiting, { pending: 0, banked: 0, held: 0 });
	assert.deepStrictEqual(plainOne.standing.checkpoints.next, { minute: 120, atMs: 120 * MIN_MS, id: HOBBIT.cps[3] });
	assert.ok(!('stage' in plainOne.standing.text));
	assert.ok(!progressText(plainOne).includes('Book Progress'), progressText(plainOne));

	const blockPicks = await h.game.progress(blockKey);
	const plainPicks = await h.game.progress(plainKey);
	assert.strictEqual(pickOf(blockPicks, HOBBIT), `${BULLET} **${HOBBIT.title}** ${DOT} 2h40m ${DOT} next check at 2h, banked until stage 3 opens`);
	assert.strictEqual(pickOf(blockPicks, PRIDE), `${BULLET} **${PRIDE.title}** ${DOT} 1h50m ${DOT} next check at 30m, banked until stage 2 opens`);
	assert.strictEqual(pickOf(plainPicks, HOBBIT), `${BULLET} **${HOBBIT.title}** ${DOT} 2h40m ${DOT} next check at 2h, 30m away`);
	assert.strictEqual(pickOf(plainPicks, PRIDE), `${BULLET} **${PRIDE.title}** ${DOT} 1h50m ${DOT} first check at 30m`);
	assert.strictEqual(plainPicks.picks[0].entryKey, HOBBIT.key, 'checkpoints earned and none waiting: tier 4, first');

	assert.strictEqual(hintOf(h, SLOT, HOBBIT.finish), `${OPEN} Open to 40m of 2h40m (stage 1 of 4): this check comes when it is finished, and its last stage opens with the 3rd Book Progress.`);
	assert.strictEqual(hintOf(h, TWO, HOBBIT.finish), `${OPEN} Open (2h40m): this check comes when it is finished.`);

	assert.deepStrictEqual(statusRow(h, blockKey, OWNER).waiting, null, 'Hobbit\'s key item was earned and sent');
	assert.deepStrictEqual(statusRow(h, plainKey, OWNER).waiting, { titles: 1, items: 1, players: ['Watcher'] });
});
