// helpers/archipelagoTrackerHide.js, and the claim setting behind `!ap trackerhide`.
//
// The key's name and value are a contract with another project, the Divinity Original Sin 2
// PopTracker pack (its docs/BOT-RELAY.md), so both are pinned field by field. The record of written
// keys is the only thing that lets a key be cleared after a restart, so it is pinned on disk.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const stores = require('./helpers/apServer.js').useTempStores('trackerhide');
const trackerHide = require('../helpers/archipelagoTrackerHide.js');
const claims = require('../helpers/archipelagoClaims.js');

test.after(() => stores.cleanup());

function fresh(t) {
	const clear = () => {
		for (const file of [trackerHide.TRACKERHIDE_FILE, claims.CLAIM_FILE]) {
			for (const f of [file, `${file}.bak`, `${file}.tmp`]) fs.rmSync(f, { recursive: true, force: true });
		}
		trackerHide.reset();
		claims.reset();
	};
	clear();
	t.after(clear);
}

const onDisk = () => JSON.parse(fs.readFileSync(trackerHide.TRACKERHIDE_FILE, 'utf8')).written;
const asObject = (map) => Object.fromEntries([...map].map(([slot, finished]) => [slot, [...finished].sort((a, b) => a - b)]));

test('the key is named for the slot\'s own team and slot, and read back for that team only', () => {
	assert.strictEqual(trackerHide.keyFor(0, 1), 'plexbot_finished_0_1');
	assert.strictEqual(trackerHide.keyFor('2', '17'), 'plexbot_finished_2_17');
	assert.strictEqual(trackerHide.slotOfKey('plexbot_finished_0_12', 0), 12);
	assert.strictEqual(trackerHide.slotOfKey('plexbot_finished_1_12', 0), null, 'another team\'s');
	assert.strictEqual(trackerHide.slotOfKey('_read_client_status_0_12', 0), null);
	assert.strictEqual(trackerHide.slotOfKey('plexbot_finished_0_12_extra', 0), null);
});

test('only the Divinity Original Sin 2 tracker reads it, by the game\'s exact name', () => {
	assert.strictEqual(trackerHide.readsKey('Divinity Original Sin 2'), true);
	for (const game of ['Plex Media', 'divinity original sin 2', 'Divinity Original Sin 2 ', '', null, undefined]) {
		assert.strictEqual(trackerHide.readsKey(game), false, String(game));
	}
});

test('the value is the pack\'s version 1: the seed, whole seconds, sorted slots, ascending locations', () => {
	const locations = trackerHide.locationsFor([[2017, 3], [2003, 7], [4120, 3], [1500, 2], ['1600', '7']], r => r === 3 || r === 7);
	assert.deepStrictEqual(locations, [1600, 2003, 2017, 4120], 'ids from JSON as strings are numbers here');
	const value = trackerHide.valueFor({ seed: '22585070207533418417', finished: new Set([7, 3]), locations, now: 1795928708999 });
	assert.deepStrictEqual(value, {
		version: 1,
		seed: '22585070207533418417',
		updated: 1795928708,
		finished_slots: [3, 7],
		for_finished: [1600, 2003, 2017, 4120]
	});
});

test('a location is listed only when its receiver is done', () => {
	assert.deepStrictEqual(trackerHide.locationsFor([[1, 2], [3, 4]], () => false), []);
	assert.deepStrictEqual(trackerHide.locationsFor([], () => true), []);
	assert.deepStrictEqual(trackerHide.locationsFor(null, () => true), []);
});

test('placements are kept per seed and slot until reset, and so is a slot with none', () => {
	trackerHide.reset();
	assert.strictEqual(trackerHide.heldReceivers('SeedA', 1), null);
	trackerHide.keepReceivers('SeedA', 1, [[1001, 2]]);
	assert.deepStrictEqual(trackerHide.heldReceivers('SeedA', 1), [[1001, 2]]);
	assert.strictEqual(trackerHide.heldReceivers('SeedA', 2), null);
	assert.strictEqual(trackerHide.heldReceivers('SeedB', 1), null);
	trackerHide.markUnreadable('SeedA', 9, 'not a slot in this multiworld');
	assert.strictEqual(trackerHide.unreadable('SeedA', 9), 'not a slot in this multiworld');
	assert.strictEqual(trackerHide.unreadable('SeedA', 1), null);
	trackerHide.reset();
	assert.strictEqual(trackerHide.heldReceivers('SeedA', 1), null);
	assert.strictEqual(trackerHide.unreadable('SeedA', 9), null);
});

test('the record is per multiworld and team, on disk, with the finished slots each key was written with', (t) => {
	fresh(t);
	assert.strictEqual(trackerHide.noteWritten('SeedA', 0, 3, [7]), true);
	assert.strictEqual(trackerHide.noteWritten('SeedA', 0, 1, []), true);
	assert.strictEqual(trackerHide.noteWritten('SeedA', 1, 3, [2]), true);
	assert.strictEqual(trackerHide.noteWritten('SeedB', 0, 5, [4, 2]), true);
	assert.deepStrictEqual(onDisk(), {
		SeedA: { '0:3': [7], '0:1': [], '1:3': [2] },
		SeedB: { '0:5': [2, 4] }
	});

	trackerHide.reset();
	assert.deepStrictEqual(asObject(trackerHide.recorded('SeedA', 0)), { 1: [], 3: [7] }, 'read back off disk, this team only');
	assert.deepStrictEqual(asObject(trackerHide.recorded('SeedA', 1)), { 3: [2] });
	assert.deepStrictEqual(asObject(trackerHide.recorded('SeedC', 0)), {});
});

test('a key\'s finished slots only ever grow, whatever a later write is given', (t) => {
	fresh(t);
	trackerHide.noteWritten('SeedA', 0, 3, [7, 2]);
	assert.strictEqual(trackerHide.noteWritten('SeedA', 0, 3, [5]), true);
	assert.deepStrictEqual(onDisk().SeedA['0:3'], [2, 5, 7], 'a watch that never heard 2 or 7 cannot take them off');
	const before = fs.statSync(trackerHide.TRACKERHIDE_FILE).mtimeMs;
	assert.strictEqual(trackerHide.noteWritten('SeedA', 0, 3, [2]), true);
	assert.strictEqual(fs.statSync(trackerHide.TRACKERHIDE_FILE).mtimeMs, before, 'nothing new is no write');
});

test('a clear leaves the record, and the seed with it once its last key goes', (t) => {
	fresh(t);
	trackerHide.noteWritten('SeedA', 0, 3, [7]);
	trackerHide.noteWritten('SeedA', 0, 1, []);
	assert.strictEqual(trackerHide.noteCleared('SeedA', 0, 3), true);
	assert.deepStrictEqual(onDisk(), { SeedA: { '0:1': [] } });
	assert.strictEqual(trackerHide.noteCleared('SeedA', 0, 1), true);
	assert.deepStrictEqual(onDisk(), {}, 'an emptied seed leaves nothing behind');
	assert.strictEqual(trackerHide.noteCleared('SeedA', 0, 1), true, 'clearing what is not there is fine');
});

test('slot 0, a bad team and anything that is not a slot number are never recorded', (t) => {
	fresh(t);
	for (const slot of [0, -1, 1.5, 'x', null, undefined]) {
		assert.strictEqual(trackerHide.noteWritten('SeedA', 0, slot, []), false, String(slot));
	}
	assert.strictEqual(trackerHide.noteWritten('SeedA', -1, 3, []), false);
	assert.strictEqual(trackerHide.noteWritten('', 0, 3, []), false);
	assert.strictEqual(trackerHide.recorded('SeedA', 0).size, 0);
});

test('a record that cannot be saved says so and changes nothing, so the key is not written', (t) => {
	fresh(t);
	fs.mkdirSync(`${trackerHide.TRACKERHIDE_FILE}.tmp`, { recursive: true });
	assert.strictEqual(trackerHide.noteWritten('SeedA', 0, 3, [7]), false);
	assert.strictEqual(trackerHide.recorded('SeedA', 0).size, 0);
});

test('trackerhide starts off, a re-claim keeps it, and a new holder of the slot starts without it', (t) => {
	fresh(t);
	claims.claim({ watchId: 1, slot: 'ZackLL1Divinity', userId: 'A' });
	assert.strictEqual(claims.hidesInTracker(claims.find(1, 'ZackLL1Divinity')), false);
	assert.ok(!('trackerHide' in claims.find(1, 'ZackLL1Divinity')), 'a claim says nothing until it is set');

	assert.strictEqual(claims.setTrackerHide(1, 'zackll1divinity', true).trackerHide, true);
	claims.claim({ watchId: 1, slot: 'ZackLL1Divinity', userId: 'A' });
	assert.strictEqual(claims.hidesInTracker(claims.find(1, 'ZackLL1Divinity')), true);

	claims.claim({ watchId: 1, slot: 'ZackLL1Divinity', userId: 'B' });
	assert.strictEqual(claims.hidesInTracker(claims.find(1, 'ZackLL1Divinity')), false);

	assert.strictEqual(claims.setTrackerHide(1, 'Nobody', true), null);
	assert.strictEqual(claims.hidesInTracker({ slot: 'Old' }), false, 'a claim from before the setting');
	assert.strictEqual(claims.hidesInTracker({ trackerHide: 'yes' }), false);
	assert.strictEqual(claims.hidesInTracker(null), false);
});

test('a trackerhide setting that cannot be saved throws, and the claim is as it was', (t) => {
	fresh(t);
	claims.claim({ watchId: 1, slot: 'ZackLL1Divinity', userId: 'A' });
	fs.mkdirSync(`${claims.CLAIM_FILE}.tmp`, { recursive: true });
	assert.throws(() => claims.setTrackerHide(1, 'ZackLL1Divinity', true),
		/^Error: I could not save that setting: the claims file is not writable\. Nothing changed\.$/);
	assert.ok(!('trackerHide' in claims.find(1, 'ZackLL1Divinity')));
});
