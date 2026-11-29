// helpers/archipelagoTrackerHide.js
//
// The data storage key `!ap trackerhide` keeps for a slot's tracker: which of the slot's locations
// hold an item that only goes to slots that have goaled or released.
//
// The Divinity Original Sin 2 PopTracker pack reads `plexbot_finished_<team>_<slot>` for its own
// slot and hides the checks it lists. The pack's docs/BOT-RELAY.md is the contract for the name and
// the value. Every client in the room can read any key, and the list says which locations hold an
// item for a finished slot, so the monitor writes it only for a claimed slot whose player turned it
// on, and clears it when they turn it off.
//
// This file holds the parts that need no socket: the key's name and value, the placements the logic
// worker hands over, kept per seed, and the record of which keys each watch has written. The record
// is what lets a key be cleared when the setting went off while the watch was disconnected, or
// before a restart.

const path = require('path');
const { createStore } = require('./jsonStore.js');

// The games whose tracker reads the key. A key nobody reads would only tell the room something.
const GAMES = new Set(['Divinity Original Sin 2']);
const VERSION = 1;

const store = createStore({
	envVar: 'PLEXBOT_AP_TRACKERHIDE_FILE',
	defaultPath: path.join(__dirname, '..', 'data', 'archipelago_trackerhide.json'),
	key: 'written',
	shape: 'object',
	label: 'tracker key record',
	// Keys carry a server-supplied seed name.
	nullPrototype: true,
	// A lost record leaves a key in the room that nothing will ever clear.
	durable: true
});
const TRACKERHIDE_FILE = store.file;

/** The key a slot's tracker reads, from the slot's own team and slot numbers. */
function keyFor(team, slot) {
	return `plexbot_finished_${Number(team)}_${Number(slot)}`;
}

/** The slot a key names on this team, or null for any other key. */
function slotOfKey(key, team) {
	const match = /^plexbot_finished_(\d+)_(\d+)$/.exec(String(key));
	if (!match || Number(match[1]) !== Number(team)) return null;
	return Number(match[2]);
}

/** Whether a game's tracker reads the key at all. */
function readsKey(game) {
	return GAMES.has(game);
}

/**
 * The locations whose item goes to a receiver `isDone` accepts, ascending.
 * @param {Iterable<[number, number]>} receivers [location, receiving slot] pairs
 * @param {(receiver: number) => boolean} isDone
 * @returns {number[]}
 */
function locationsFor(receivers, isDone) {
	const out = [];
	for (const [location, receiver] of receivers || []) {
		if (isDone(Number(receiver))) out.push(Number(location));
	}
	return out.sort((a, b) => a - b);
}

/**
 * The value the pack reads. `finished` is the slots that have goaled or released, and `locations`
 * what locationsFor found.
 */
function valueFor({ seed, finished, locations, now = Date.now() }) {
	return {
		version: VERSION,
		seed: String(seed),
		updated: Math.floor(now / 1000),
		finished_slots: [...finished].map(Number).sort((a, b) => a - b),
		for_finished: [...locations]
	};
}

// Placements never change for a seed, so the worker is asked once per seed and slot while the bot
// runs. Kept in memory only: they come off the multidata, which the bot keeps a copy of already.
const placements = new Map();

function placementKey(seed, slot) {
	return `${String(seed)}|${Number(slot)}`;
}

/** @returns {Array<[number, number]>|null} the [location, receiver] pairs kept for a slot, if any */
function heldReceivers(seed, slot) {
	return placements.get(placementKey(seed, slot)) || null;
}

function keepReceivers(seed, slot, receivers) {
	placements.set(placementKey(seed, slot), receivers);
}

function recordKey(watchId, seed) {
	return `${Number(watchId)}::${String(seed)}`;
}

// Slot 0 is the server itself, and Number() turns null, false and '' into it.
function slotNumber(value) {
	const n = typeof value === 'string' ? Number(value) : value;
	return Number.isInteger(n) && n > 0 ? n : null;
}

/** The slots this watch has written a key for on this seed, and not cleared since. */
function written(watchId, seed) {
	const list = store.load()[recordKey(watchId, seed)];
	return new Set(Array.isArray(list) ? list.map(slotNumber).filter(n => n !== null) : []);
}

function saveList(watchId, seed, slots) {
	const all = store.load();
	const key = recordKey(watchId, seed);
	const previous = all[key];
	if (slots.size === 0) delete all[key];
	else all[key] = [...slots].sort((a, b) => a - b);
	if (store.persist()) return true;
	if (previous === undefined) delete all[key];
	else all[key] = previous;
	return false;
}

/**
 * Record that this watch is about to write a slot's key. Called before the write, so a key is never
 * in the room without a record that can clear it.
 * @returns {boolean} false when the record could not be saved; the key must not be written then
 */
function noteWritten(watchId, seed, slot) {
	const n = slotNumber(slot);
	if (n === null) return false;
	const slots = written(watchId, seed);
	if (slots.has(n)) return true;
	slots.add(n);
	return saveList(watchId, seed, slots);
}

/**
 * Forget a slot's key once the server has confirmed it cleared.
 * @returns {boolean} false when the record could not be saved; the next connect clears it again
 */
function noteCleared(watchId, seed, slot) {
	const n = slotNumber(slot);
	const slots = written(watchId, seed);
	if (n === null || !slots.has(n)) return true;
	slots.delete(n);
	return saveList(watchId, seed, slots);
}

/**
 * Drop every seed's record for a watch, for when the watch itself goes. Its id can name another
 * room later.
 * @returns {number} how many records went
 */
function forgetWatch(watchId) {
	const all = store.load();
	const prefix = `${Number(watchId)}::`;
	const gone = Object.keys(all).filter(key => key.startsWith(prefix));
	if (gone.length === 0) return 0;
	const saved = gone.map(key => [key, all[key]]);
	for (const key of gone) delete all[key];
	if (store.persist()) return gone.length;
	for (const [key, list] of saved) all[key] = list;
	return 0;
}

/** Test seam: drop the in-memory copies so the next read comes off disk and the worker is asked again. */
function reset() {
	store.reset();
	placements.clear();
}

module.exports = {
	keyFor,
	slotOfKey,
	readsKey,
	locationsFor,
	valueFor,
	heldReceivers,
	keepReceivers,
	written,
	noteWritten,
	noteCleared,
	forgetWatch,
	reset,
	GAMES,
	VERSION,
	TRACKERHIDE_FILE
};
