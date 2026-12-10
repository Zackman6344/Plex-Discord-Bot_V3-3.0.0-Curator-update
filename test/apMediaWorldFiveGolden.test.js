// The readers over the slot_data world 0.4.1 really writes: J_WorldFive's golden (Five Fan, with
// book_series_order on, an audiobook series of three numbered books and a fourth of it with no
// number, and Book Progress at 4 stages), which `run.py --update-golden` writes to
// test/fixtures/apmedia/slot_data_world5.json (08-wave5.md 8.1, 8.19). The index reads it; the
// series' books are the only entries with `se` and `sq`, one unit's steps in number order; the
// Book Progress block reads as known; every book's checkpoint carries its stage and every finish is
// in the last; and the gate opens each stage with one more Book Progress.
//
// Harness: pure.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const credit = require('../helpers/apMediaCredit.js');
const contracts = require('../helpers/apMediaContracts.js');

const GOLDEN = path.join(__dirname, 'fixtures', 'apmedia', 'slot_data_world5.json');
const BOOK_PROGRESS = contracts.BASE_ID + 103;

function golden() {
	return JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
}

test('the index reads the golden, and its series\' books alone carry se and sq, one unit\'s steps in number order', () => {
	const sd = golden();
	const index = credit.indexSlot(sd);
	assert.strictEqual(index.worldVersion, contracts.WORLD_VERSION);
	assert.strictEqual(sd.book_series_order, true);
	const series = index.entries.filter((e) => e.se !== undefined || e.sq !== undefined);
	assert.ok(series.length >= 3, `${series.length} series entries`);
	assert.ok(series.every((e) => e.k === 'book' && typeof e.se === 'string' && e.se && Number.isFinite(e.sq)), 'books with both fields');
	const byUnit = new Map();
	for (const e of series) byUnit.set(e.u, [...(byUnit.get(e.u) || []), e]);
	for (const [u, books] of byUnit) {
		const unit = index.units.get(u);
		assert.ok(unit, `unit ${u}`);
		assert.strictEqual(unit.kind, 'book');
		assert.strictEqual(unit.steps, books.length);
		const bySteps = [...books].sort((x, y) => x.s - y.s);
		assert.deepStrictEqual(bySteps.map((e) => e.s), books.map((_, i) => i + 1));
		assert.deepStrictEqual(bySteps.map((e) => e.sq), [...books.map((e) => e.sq)].sort((x, y) => x - y), 'steps follow the numbers');
		const copies = (n) => credit.unitCounts(Array.from({ length: n }, () => ({ item: u })), index);
		assert.deepStrictEqual(bySteps.map((e) => credit.isUnlocked(e, copies(1), [])), bySteps.map((_, i) => i === 0));
		assert.ok(bySteps.every((e) => credit.isUnlocked(e, copies(books.length), [])));
	}
	assert.ok([...byUnit.values()].some((books) => books.length === 3), 'Five Fan\'s series of three');
});

test('the golden\'s Book Progress block reads as known, every book checkpoint carries its stage, and each finish is in the last', () => {
	const sd = golden();
	const index = credit.indexSlot(sd);
	assert.deepStrictEqual(index.bookProgress, { stages: 4, item: BOOK_PROGRESS, known: true, why: null });
	const books = index.entries.filter((e) => e.k === 'book');
	assert.ok(books.length >= 4);
	for (const entry of books) {
		const where = credit.entryLocations(entry);
		const rows = entry.cp;
		assert.ok(rows.every((row) => row.length === 3 && Number.isSafeInteger(row[2]) && row[2] >= 1 && row[2] <= 4), entry.t);
		assert.deepStrictEqual(where.checkpoints.map((cp) => cp.stage), [...rows].sort((x, y) => x[0] - y[0]).map((row) => row[2]), entry.t);
		const stages = where.checkpoints.map((cp) => credit.stageOf(index, entry, cp.id));
		assert.deepStrictEqual(stages, [...stages].sort((x, y) => x - y), `${entry.t}: a later checkpoint is never in an earlier stage`);
		assert.deepStrictEqual(where.main.map((id) => credit.stageOf(index, entry, id)), where.main.map(() => 4), `${entry.t}: the finish`);
		assert.strictEqual(index.units.get(entry.u).start, 1, `${entry.t}: every book unit starts with one copy`);
	}
	const open = books.find((e) => credit.entryLocations(e).checkpoints.length && e.s === 1);
	assert.ok(open, 'a book with checkpoints');
	const held = (n) => credit.unitCounts([{ item: open.u }, ...Array.from({ length: n }, () => ({ item: BOOK_PROGRESS }))], index);
	const where = credit.entryLocations(open);
	for (let n = 0; n <= 3; n++) {
		assert.deepStrictEqual(where.checkpoints.map((cp) => credit.idOpen(index, open, cp.id, held(n), [])), where.checkpoints.map((cp) => cp.stage <= 1 + n), `${n} Book Progress`);
		assert.strictEqual(credit.idOpen(index, open, where.main[0], held(n), []), n === 3, `the finish at ${n}`);
	}
});
