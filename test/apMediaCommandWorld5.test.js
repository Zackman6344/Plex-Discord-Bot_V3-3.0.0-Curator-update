// commands/apmedia.js for world 0.4.1: the help embed names the YAML keys of audiobook series order
// and Book Progress (8.15, 8.16) within 4,096 characters at any prefix, and the list, progress,
// status and leave replies show a series book's number and an audiobook's stages: how far they are
// open, what waits for them, and the Book Progress the slot has received.
//
// Harness: pure. The help embed is built for a prefix with no bot, and the renderers run over rows
// and standings shaped as the game gives them. The list's bullet and dot and the emoji are built from
// char codes so the file stays ASCII.

const test = require('node:test');
const assert = require('node:assert');
const apmedia = require('../commands/apmedia.js');

const help = (p) => apmedia._internal.helpEmbed({ config: { commandPrefix: p } }).data.description;

test('the help names books_per_series after max_episodes and the series and Book Progress keys after songs_per_unlock, within an embed', () => {
	for (const p of ['!', '!!!!!']) {
		const text = help(p);
		assert.match(text, /, max_episodes, books_per_series, time_movies, /, p);
		assert.match(text, /, episodes_per_unlock, songs_per_unlock, book_series_order, book_progress, book_stages, label, /, p);
		assert.ok(text.length <= 4096, `${text.length} characters at ${p}`);
	}
	assert.deepStrictEqual([help('!').length, help('!!!!!').length], [3522, 3606], 'wave 3\'s 3,457 and 3,541 with 37 and 28 more (03-budgets 3.2)');
});

// --- the renderers of world 0.4.1's views, over rows and standings as the game gives them ----------

const { rowLine } = require('../commands/apmedia.js/list.js');
const { progressText, picksText } = require('../commands/apmedia.js/progress.js');
const status = require('../commands/apmedia.js/status.js');
const { questionText } = require('../commands/apmedia.js/leave.js');

const BULLET = String.fromCharCode(0x2022);
const DOT = String.fromCharCode(0x00b7);
const BOOK = String.fromCodePoint(0x1f4d6);
const HINT = String.fromCodePoint(0x1f4a1);

test('a list row says how far a ready audiobook is open, or that it is finished and how many checks wait, and a series row its number', () => {
	const row = { title: 'The Hobbit by J. R. R. Tolkien', kind: 'book', runtime: '2h40m', status: 'ready', hinted: false, hintedFor: [] };
	const books = { kind: 'book', name: 'Books' };
	assert.strictEqual(rowLine({ ...row, stage: { open: 2, of: 4, openToMs: 80 * 60000, finished: null } }, books, 'ready'),
		`${BULLET} The Hobbit by J. R. R. Tolkien ${DOT} 2h40m ${DOT} open to 1h20m (stage 2 of 4)`);
	assert.strictEqual(rowLine({ ...row, stage: { open: 2, of: 4, openToMs: 80 * 60000, finished: 1 } }, books, 'ready'),
		`${BULLET} The Hobbit by J. R. R. Tolkien ${DOT} 2h40m ${DOT} finished, 1 check waiting for Book Progress`);
	assert.strictEqual(rowLine(row, books, 'ready'), `${BULLET} The Hobbit by J. R. R. Tolkien ${DOT} 2h40m`);
	const series = { kind: 'series', name: 'The Long Road' };
	assert.strictEqual(rowLine({ ...row, title: 'Interlude by Ann Writer', number: 0.5, unit: 'The Long Road: Next Book', step: 1 }, series, 'locked'),
		`${BULLET} Book 0.5: Interlude by Ann Writer ${DOT} 2h40m ${DOT} opened by The Long Road: Next Book`);
	assert.strictEqual(rowLine({ ...row, number: 4 }, books, 'ready'), `${BULLET} The Hobbit by J. R. R. Tolkien ${DOT} 2h40m`, 'a number only under a series heading');
});

function standing(more = {}) {
	return {
		title: 'Pride and Prejudice by Jane Austen', status: 'ready', runtimeMs: 110 * 60000, kind: 'book',
		checkpoints: { total: 3, earned: 2, next: { minute: 90, atMs: 90 * 60000, id: 1, stage: 4 } },
		stages: { open: 2, of: 4, openToMs: 55 * 60000, have: 1, finishWaits: true },
		waiting: { pending: 1, banked: 3, held: 1, staged: 2 },
		text: { gap: null, gapAlone: null, fix: null, opener: null, tag: null, stage: 'Open to 55m of 1h50m (stage 2 of 4); stage 3 opens with the 2nd Book Progress (1 so far).' },
		hints: [], distanceMs: 30 * 60000, heard: null, collected: false,
		...more,
	};
}

test('one title in full puts the stage line right after its checkpoints, and its waiting line counts what waits for Book Progress apart', () => {
	const lines = progressText({ slot: 'ZackPlex', standing: standing() }).split('\n');
	assert.deepStrictEqual(lines.slice(1), [
		'> Checkpoints: 2 of 3 earned; the next is at 1h30m.',
		`> ${BOOK} Open to 55m of 1h50m (stage 2 of 4); stage 3 opens with the 2nd Book Progress (1 so far).`,
		'> Waiting: 1 check to send, 1 banked until it unlocks, 2 waiting for Book Progress and 1 held by a trap.',
	]);
	const alone = progressText({ slot: 'ZackPlex', standing: standing({ waiting: { pending: 0, banked: 2, held: 0, staged: 2 }, text: { stage: null } }) }).split('\n');
	assert.deepStrictEqual(alone.slice(1), ['> Checkpoints: 2 of 3 earned; the next is at 1h30m.', '> Waiting: 2 waiting for Book Progress.']);
});

test('a pick waiting for a stage says which, or that its finish waits for the last, with a hint named last; a finish a collect checked waits for none, while a checkpoint left in a closed stage still does', () => {
	const pick = (s) => picksText({ slot: 'ZackPlex', open: 1, picks: [s] }, '!').split('\n')[1];
	assert.strictEqual(pick(standing()), `${BULLET} **Pride and Prejudice by Jane Austen** ${DOT} 1h50m ${DOT} next check at 1h30m, banked until stage 4 opens`);
	const hints = [{ receiver: 'Ana', item: 'Map', priority: false }, { receiver: 'Watcher', item: 'Key', priority: true }];
	assert.strictEqual(pick(standing({ hints, checkpoints: { total: 3, earned: 3, next: null } })),
		`${BULLET} **Pride and Prejudice by Jane Austen** ${DOT} 1h50m ${DOT} 30m to finish, its finish banked until the last stage opens ${DOT} ${HINT} hinted for \`Watcher\` (priority)`);
	const collected = standing({ checkpoints: { total: 3, earned: 3, next: null }, stages: { ...standing().stages, finishWaits: false }, collected: true });
	assert.strictEqual(pick(collected), `${BULLET} **Pride and Prejudice by Jane Austen** ${DOT} 1h50m ${DOT} 30m to finish`, 'a finish another player\'s collect checked waits for no stage');
	const finishOnly = standing({ stages: { ...standing().stages, finishWaits: false }, collected: true });
	assert.strictEqual(pick(finishOnly), `${BULLET} **Pride and Prejudice by Jane Austen** ${DOT} 1h50m ${DOT} next check at 1h30m, banked until stage 4 opens`, 'a checkpoint left in a closed stage still decides');
	assert.strictEqual(pick(standing({ checkpoints: { total: 3, earned: 1, next: { minute: 60, atMs: 3600000, id: 1, stage: 2 } }, distanceMs: 5 * 60000 })),
		`${BULLET} **Pride and Prejudice by Jane Austen** ${DOT} 1h50m ${DOT} next check at 1h, 5m away`, 'an open stage: today\'s line');
});

test('status has the Book Progress line among the items and counts what waits for a stage apart from what waits for an unlock', () => {
	const row = (more) => ({
		slot: 'ZackPlex', watchId: 0, userId: '1', connection: 'connected', state: 'active', total: 23, done: 0, goalCount: 18,
		ready: 7, locked: 16, inventoryKnown: true, pending: 0, banked: 0, staged: 0, bookProgress: null, account: null, ...more,
	});
	assert.deepStrictEqual(status.itemLines(row({ bookProgress: { have: 1, copies: 3, open: 2, stages: 4 } })), [`> ${BOOK} Book Progress: 1 of 3 received; audiobooks open to stage 2 of 4.`]);
	assert.deepStrictEqual(status.itemLines(row({ bookProgress: { have: 4, copies: 3, open: 4, stages: 4 } })), [`> ${BOOK} Book Progress: 3 of 3 received; audiobooks open to the end.`]);
	const lines = (more) => status.block(row(more), { showUser: false }).rows;
	assert.ok(lines({ banked: 5, staged: 2 }).includes('> 3 checks banked until their titles unlock, 2 waiting for Book Progress.'));
	assert.ok(lines({ banked: 1, staged: 1 }).includes('> 1 check waiting for Book Progress.'));
	assert.ok(lines({ pending: 2, banked: 3, staged: 3 }).includes('> 2 checks waiting to send, 3 checks waiting for Book Progress.'));
	assert.ok(lines({ banked: 2 }).includes('> 2 checks banked until their titles unlock.'), 'a seed without Book Progress, as before');
});

test('the leave question counts the open titles\' checks that wait for Book Progress', () => {
	const s = { slot: 'ZackPlex', known: true, open: 2, openChecks: 9, openStaged: 4, holdMs: 0, played: false, goalSent: false, channelId: null };
	assert.ok(questionText(s).endsWith('Open now: 2 titles (9 checks, 4 of them waiting for Book Progress), about 15 minutes at this pace.'), questionText(s));
	assert.ok(questionText({ ...s, openStaged: 0 }).endsWith('Open now: 2 titles (9 checks), about 15 minutes at this pace.'));
});
