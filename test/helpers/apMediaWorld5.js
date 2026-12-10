// slot_data of a seed made with world 0.4.1, for the readers' tests: slot_data_mixed.json (the list
// test/helpers/apMediaHarness.js serves) with what 0.4.1 adds. `book_series_order` is on, and an
// audiobook series of three numbered books shares one unit, their entries carrying `se` and `sq`; a
// fourth book of the series has no number, so it keeps a unit of its own and, as slot_data writes
// it, no series fields (8.15). world5({bookProgress: n}) adds a `book_progress` block of n stages:
// every book's cp rows carry their stage and every book unit starts with one copy (8.16). The block
// is opt-in, since it stage-gates every book of the list: only the Book Progress tests ask for it.
//
// The stages are worked out here as the world works them out (plan.py's stage_of: a checkpoint on
// a seam is in the earlier stage); the bot reads them from the rows and never computes one. At 4
// stages The Hobbit (160 m) has its checkpoints in stages 1, 2, 3 and 3 (120 m is a seam) and Pride
// and Prejudice (110 m) in 2, 3 and 4; every finish is in stage 4.

const contracts = require('../../helpers/apMediaContracts.js');
const FIXTURE = require('../fixtures/apmedia/slot_data_mixed.json');

const MIN_MS = 60000;
const loc = (j) => contracts.checkId(j);
const unit = (i) => contracts.unlockId(i);
const BOOK_PROGRESS = contracts.BASE_ID + 103;
const SERIES = 'The Long Road';
const AUTHOR = 'Ann Writer';
const SERIES_UNIT = unit(15);
const SIDE_UNIT = unit(16);
const SERIES_UNIT_NAME = `${SERIES}: Next Book`;
const SIDE_UNIT_NAME = `Side Story by ${AUTHOR}`;
const PRIDE = { key: 'book|book:jane-austen/pride-and-prejudice', workId: 'jane-austen/pride-and-prejudice', unit: unit(4), finish: loc(12), cps: [13, 14, 15].map(loc), title: 'Pride and Prejudice by Jane Austen' };
const HOBBIT = { key: 'book|book:j-r-r-tolkien/the-hobbit', workId: 'j-r-r-tolkien/the-hobbit', unit: unit(3), finish: loc(7), cps: [8, 9, 10, 11].map(loc), title: 'The Hobbit by J. R. R. Tolkien' };

function seriesBook(slug, title, sq, minutes, finish, cps, part) {
	const workId = `ann-writer/${slug}`;
	return {
		slug,
		id: `book:${workId}`,
		key: `book|book:${workId}`,
		workId,
		t: title,
		title: `${title} by ${AUTHOR}`,
		sq,
		minutes,
		finish: loc(finish),
		cps: cps.map(([minute, j]) => [minute, loc(j)]),
		part,
	};
}

const FIRST = seriesBook('first-light', 'First Light', 1, 60, 87, [[30, 88]], 28001);
const SECOND = seriesBook('second-wind', 'Second Wind', 2, 90, 89, [[30, 90], [60, 91]], 28002);
const THIRD = seriesBook('third-act', 'Third Act', 3, 45, 92, [[30, 93]], 28003);
const SIDE = seriesBook('side-story', 'Side Story', null, 30, 94, [], 28004);
const SERIES_BOOKS = Object.freeze([FIRST, SECOND, THIRD]);
const LOCATIONS5 = Object.freeze(Array.from({ length: 94 }, (_, i) => loc(i + 1)));

/** The stage a moment of a book falls in: the least k with k * d >= t * stages, a seam in the earlier one. */
function stageOf(atMs, durationMs, stages) {
	if (!(durationMs > 0)) return stages;
	return Math.floor((atMs * stages + durationMs - 1) / durationMs);
}

function bookEntry(book, u, s) {
	const entry = { k: 'book', id: book.id, w: book.workId, t: book.t, au: AUTHOR };
	if (book.sq !== null) Object.assign(entry, { se: SERIES, sq: book.sq });
	const d = book.minutes * MIN_MS;
	return Object.assign(entry, { d, pa: [[book.part, book.part * 10, d]], u, s, f: book.finish, cp: book.cps.map((row) => row.slice()) });
}

/**
 * A fresh copy of the 0.4.1 slot_data.
 * @param {{bookProgress?: number|null}} [opts] bookProgress: the block's stages, null for none
 */
function world5({ bookProgress = null } = {}) {
	const sd = JSON.parse(JSON.stringify(FIXTURE));
	sd.world_version = '0.4.1';
	sd.entries.push(
		bookEntry(FIRST, SERIES_UNIT, 1),
		bookEntry(SECOND, SERIES_UNIT, 2),
		bookEntry(THIRD, SERIES_UNIT, 3),
		bookEntry(SIDE, SIDE_UNIT, 1),
	);
	sd.units.push(
		{ id: SERIES_UNIT, name: SERIES_UNIT_NAME, kind: 'book', steps: 3, start: 0 },
		{ id: SIDE_UNIT, name: SIDE_UNIT_NAME, kind: 'book', steps: 1, start: 0 },
	);
	sd.entry_count = sd.entries.length;
	sd.goal_count = Math.max(1, Math.floor((sd.entries.length * sd.goal_percent) / 100));
	sd.book_series_order = true;
	sd.book_progress = null;
	if (bookProgress) {
		sd.book_progress = { stages: bookProgress, item: BOOK_PROGRESS };
		for (const entry of sd.entries) {
			if (entry.k !== 'book') continue;
			entry.cp = entry.cp.map(([minute, id]) => [minute, id, stageOf(minute * MIN_MS, entry.d, bookProgress)]);
		}
		for (const row of sd.units) if (row.kind === 'book') row.start = 1;
	}
	return sd;
}

/** The start inventory the room hands the slot: the harness's three movies, and with Book Progress every book unit's own copy. */
function start5({ bookProgress = null } = {}) {
	const ids = [unit(7), unit(8), unit(9)];
	if (bookProgress) ids.push(HOBBIT.unit, PRIDE.unit, SERIES_UNIT, SIDE_UNIT);
	return ids.map((item) => ({ item, flags: 1 }));
}

module.exports = {
	world5, start5, stageOf, BOOK_PROGRESS, SERIES, AUTHOR, SERIES_UNIT, SIDE_UNIT, SERIES_UNIT_NAME, SIDE_UNIT_NAME,
	FIRST, SECOND, THIRD, SIDE, SERIES_BOOKS, PRIDE, HOBBIT, LOCATIONS5,
};
