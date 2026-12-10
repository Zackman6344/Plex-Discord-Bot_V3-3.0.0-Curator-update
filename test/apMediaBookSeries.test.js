// 8.15 (world 0.4.1): audiobook series order, as the readers show it. A seed made with
// book_series_order on gives a series' numbered books one unit, each book a step in number order, and
// only those books carry `se` and `sq` in slot_data. /apmedia list shows each series under a heading
// of its own, where its first book comes in list order, its rows by step and then list order, each
// starting `Book <number>: `; every other book stays under Books. The locked line, the progress
// opener and the hint line name the series' Next Book and the step, as they do for a show, and a
// Wild Ticket opens the one book it names.
//
// Harness: test/helpers/apMediaHarness.js serving test/helpers/apMediaWorld5.js's slot_data without
// Book Progress: The Long Road's three numbered books share one unit (steps 1 to 3), its book with no
// number has a unit of its own, and the slot starts with one copy of the series' unit beside the
// harness's three movies, so the first book is open and the other two locked. Emoji and the list's
// bullet and dot are built from char codes so the file stays ASCII.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
	setup, linkSlot, settledPosts, runtime, receive, waitFor, slotData, START,
	SLOT, SEED, OWNER, WILD,
} = require('./helpers/apMediaHarness.js');
const { listPages } = require('../commands/apmedia.js/list.js');
const { progressText } = require('../commands/apmedia.js/progress.js');
const W = require('./helpers/apMediaWorld5.js');

const LOCKED = String.fromCodePoint(0x1f512);
const BULLET = String.fromCharCode(0x2022);
const DOT = String.fromCharCode(0x00b7);
const { FIRST, SECOND, THIRD, SIDE } = W;
const NEXT_BOOK = 'The Long Road: Next Book';

async function seriesSetup(t, { sd = W.world5(), copies = 1, policy = 'bank' } = {}) {
	sd.locked_watches = policy;
	const start = [...START, ...Array.from({ length: copies }, () => ({ item: W.SERIES_UNIT, flags: 1 }))];
	const h = await setup(t, { sd, start, server: { locations: { 1: W.LOCATIONS5 } } });
	const key = await linkSlot(h);
	await settledPosts(h);
	return { h, key };
}

const status = (h, key, book) => h.game._internal.standing(key, book.key).status;
const pageLines = (res) => listPages(res).join('\n').split('\n');

test('the locked view puts the series under its own heading, each row with its number and opener, and the book with no number under Books', async (t) => {
	const { h, key } = await seriesSetup(t);
	const res = h.game.list(key, 'locked');
	const series = res.groups.find((g) => g.name === 'The Long Road');
	assert.deepStrictEqual([series.key, series.kind, series.total, series.ready, series.locked], [`series|${W.SERIES_UNIT}`, 'series', 3, 1, 2]);
	assert.deepStrictEqual(series.rows.map((r) => [r.title, r.number, r.unit, r.step]), [[SECOND.title, 2, NEXT_BOOK, 2], [THIRD.title, 3, NEXT_BOOK, 3]]);
	const books = res.groups.find((g) => g.key === 'books');
	assert.deepStrictEqual(books.rows.map((r) => [r.title, 'number' in r]), [
		['Pride and Prejudice by Jane Austen', false], ['The Hobbit by J. R. R. Tolkien', false], [SIDE.title, false],
	]);
	assert.ok(res.groups.indexOf(books) < res.groups.indexOf(series), 'each heading where its first title comes in list order');
	const lines = pageLines(res);
	const head = lines.indexOf('**The Long Road** (0 of 3 done)');
	assert.ok(head > 0, lines.join('\n'));
	assert.deepStrictEqual(lines.slice(head + 1, head + 3), [
		`${BULLET} Book 2: ${SECOND.title} ${DOT} 1h30m ${DOT} opened by ${NEXT_BOOK} (the 2nd)`,
		`${BULLET} Book 3: ${THIRD.title} ${DOT} 45m ${DOT} opened by ${NEXT_BOOK} (the 3rd)`,
	]);
	assert.ok(lines.includes(`${BULLET} ${SIDE.title} ${DOT} 30m ${DOT} opened by Side Story by Ann Writer`), 'the book with no number keeps its own unlock, under Books');
	assert.ok(pageLines(h.game.list(key, 'ready')).includes(`${BULLET} Book 1: ${FIRST.title} ${DOT} 1h`));
});

test('a series group\'s rows go by step and then list order, and a fraction reads as the builder writes it', async (t) => {
	const sd = W.world5();
	const at = (book) => sd.entries.findIndex((e) => e.id === book.id);
	const [second] = sd.entries.splice(at(SECOND), 1);
	sd.entries.splice(at(FIRST), 0, second);
	sd.entries.find((e) => e.id === THIRD.id).sq = 2.5;
	const { h, key } = await seriesSetup(t, { sd, copies: 3 });
	const res = h.game.list(key, 'ready');
	const series = res.groups.find((g) => g.kind === 'series');
	assert.deepStrictEqual(series.rows.map((r) => r.title), [FIRST.title, SECOND.title, THIRD.title], 'a book: piece that named book 2 first');
	const lines = pageLines(res);
	const head = lines.indexOf('**The Long Road** (0 of 3 done)');
	assert.deepStrictEqual(lines.slice(head + 1, head + 4), [
		`${BULLET} Book 1: ${FIRST.title} ${DOT} 1h`,
		`${BULLET} Book 2: ${SECOND.title} ${DOT} 1h30m`,
		`${BULLET} Book 2.5: ${THIRD.title} ${DOT} 45m`,
	]);
});

test('a book that carries no number, or only a series, stays under Books, and so do an older seed\'s books', async (t) => {
	const sd = W.world5();
	const side = sd.entries.find((e) => e.id === SIDE.id);
	side.se = 'The Long Road';
	sd.entries.find((e) => e.id === THIRD.id).sq = '3';
	const { h, key } = await seriesSetup(t, { sd });
	const groups = h.game.list(key, 'locked').groups;
	assert.deepStrictEqual(groups.find((g) => g.key === 'books').rows.map((r) => r.title).slice(-2), [THIRD.title, SIDE.title]);
	assert.deepStrictEqual(groups.find((g) => g.kind === 'series').rows.map((r) => r.title), [SECOND.title]);

	const old = await setup(t, { sd: slotData() });
	const oldKey = await linkSlot(old);
	const oldGroups = old.game.list(oldKey, 'locked').groups;
	assert.ok(!oldGroups.some((g) => g.kind === 'series'));
	assert.deepStrictEqual(oldGroups.find((g) => g.key === 'books').rows.map((r) => r.title), ['Pride and Prejudice by Jane Austen', 'The Hobbit by J. R. R. Tolkien']);
});

test('the progress opener and the hint line name the Next Book and the step, and a play under ignore gets the locked line', async (t) => {
	const { h, key } = await seriesSetup(t, { policy: 'ignore' });
	const out = await h.game.progress(key, SECOND.key);
	assert.strictEqual(out.standing.text.opener, `It opens with the 2nd **${NEXT_BOOK}** (1 so far).`);
	assert.ok(progressText(out).split('\n').includes(`> It opens with the 2nd **${NEXT_BOOK}** (1 so far).`));
	const hint = h.game._internal.describeHint({ watchId: 0, seedName: SEED, slot: SLOT, location: SECOND.finish });
	assert.strictEqual(hint, `${LOCKED} Locked: **${NEXT_BOOK}** opens it (1 of 2 received).`);
	await h.game._internal.handleEvent({ type: 'span', source: 'book', userIds: [OWNER], workId: SECOND.workId, fromMs: 0, toMs: 40 * 60000, at: h.clock });
	await h.game._internal.idle();
	assert.deepStrictEqual(await settledPosts(h), [
		`${LOCKED} \`${SLOT}\`: **${SECOND.title}** is locked, and this slot counts nothing played while a title is locked. It opens with the 2nd **${NEXT_BOOK}** (1 so far).`,
	]);
	assert.deepStrictEqual(h.store.bindings.get(key).banked, []);
});

test('a Wild Ticket on the third book opens it alone and spends one, and the next copy opens the second', async (t) => {
	const { h, key } = await seriesSetup(t);
	await receive(h, key, WILD);
	const res = await h.game.redeem(key, THIRD.key);
	assert.ok(res.ok, res.message);
	assert.deepStrictEqual(res.opened, [THIRD.title]);
	assert.deepStrictEqual([status(h, key, SECOND), status(h, key, THIRD), h.store.bindings.get(key).wildUsed], ['locked', 'ready', 1]);
	await receive(h, key, W.SERIES_UNIT);
	await waitFor(() => runtime(h, key).counts.units.get(W.SERIES_UNIT) === 2, 'the second copy');
	assert.deepStrictEqual([status(h, key, FIRST), status(h, key, SECOND), status(h, key, THIRD)], ['ready', 'ready', 'ready']);
	assert.deepStrictEqual(h.store.bindings.get(key).redeemed, [THIRD.key]);
});

test('the world\'s pages promise the hand edit of book_series_order only in a list built for world 0.4.1 or later', () => {
	// Read as one line each, so a rewrap of the page does not matter.
	const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'apworld', 'plex_media', 'docs', file), 'utf8').replace(/\s+/g, ' ');
	const setup = read('setup_en.md');
	const game = read('en_Plex Media.md');
	// Only the 0.4.1 builder writes `se` and `sq` (its book row), and plan.unit_key makes a series unit
	// only from both, so in a list built before 0.4.1 the option turned on by hand plans no series.
	assert.ok(setup.includes('`book_series_order` may be changed by hand in a list built for world 0.4.1 or later; in an older list it changes '
		+ 'nothing until the file is attached again, which picks its titles afresh.'), 'setup_en.md');
	assert.ok(game.includes('The bot reads each book\'s series and number from its audiobook catalog and writes them on every list it builds for '
		+ 'world 0.4.1 or later, so the option can be changed by hand in such a list.'), 'en_Plex Media.md, the hand edit');
	assert.ok(game.includes('A list built for an earlier version holds no series, so there the option changes nothing until the list is attached '
		+ 'to `/apmedia yaml` again, which picks its titles afresh.'), 'en_Plex Media.md, an older list');
	assert.ok(!/can be changed by hand in a finished list/.test(game), 'the game page\'s old claim');
	assert.ok(!/every list the bot writes carries each audiobook's series and number/.test(setup), 'the setup page\'s old claim');
});
