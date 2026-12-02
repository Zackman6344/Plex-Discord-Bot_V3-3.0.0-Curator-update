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
// This file holds the parts that need no socket: the key's name and value, the placements read off
// the seed's multidata, kept per seed (they are the seed's, whichever room runs it), and the record
// of the keys written into each room. The record is per room, the room's address and the seed found
// there (the monitor's trackerRoomId), rather than per watch: the key belongs to the room, and a
// watch that goes leaves it there for whichever watch of that room comes next to clear. Two rooms
// of one seed are two records. Each entry keeps the finished slots its key was last written with,
// so a later write can only add to them: a slot cannot un-finish, and a release the watch heard
// before its last rebuild may be known only here.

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
	// Keyed by room ids that carry a server-supplied seed name.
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

// Placements never change for a seed, so they are read once per seed and slot while the bot runs.
// Kept in memory only: they come off the multidata, which the bot keeps a copy of already.
const placements = new Map();
// Slots the multidata has no placements for, such as an item-link group's number: asking again
// would only hear the same.
const unreadables = new Map();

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

/** Why the multidata has no placements for a slot, or null. */
function unreadable(seed, slot) {
	return unreadables.get(placementKey(seed, slot)) || null;
}

function markUnreadable(seed, slot, why) {
	unreadables.set(placementKey(seed, slot), String(why || 'no placements'));
}

function entryKey(team, slot) {
	return `${Number(team)}:${Number(slot)}`;
}

// Slot 0 is the server itself, and Number() turns null, false and '' into it.
function slotNumber(value) {
	const n = typeof value === 'string' ? Number(value) : value;
	return Number.isInteger(n) && n > 0 ? n : null;
}

function teamNumber(value) {
	const n = typeof value === 'string' ? Number(value) : value;
	return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * The keys written into one room on one team and not yet seen cleared: slot -> the finished slots
 * each was last written with.
 * @param {string} room the room's id, its address and seed
 * @returns {Map<number, Set<number>>}
 */
function recorded(room, team) {
	const out = new Map();
	const entries = store.load()[String(room)];
	if (!entries || typeof entries !== 'object') return out;
	for (const [key, finished] of Object.entries(entries)) {
		const match = /^(\d+):(\d+)$/.exec(key);
		if (!match || Number(match[1]) !== Number(team)) continue;
		const slot = slotNumber(Number(match[2]));
		if (slot === null) continue;
		out.set(slot, new Set(Array.isArray(finished) ? finished.map(slotNumber).filter(n => n !== null) : []));
	}
	return out;
}

/**
 * Record that a key is about to be written with these finished slots, added to the ones it was
 * written with before. Called before the write, so a key is never in the room without a record
 * that can clear it.
 * @returns {boolean} false when the record could not be saved; the key must not be written then
 */
function noteWritten(room, team, slot, finished) {
	const s = slotNumber(slot);
	const t = teamNumber(team);
	if (s === null || t === null || !room) return false;
	const all = store.load();
	const roomKey = String(room);
	const entries = all[roomKey] && typeof all[roomKey] === 'object' ? all[roomKey] : null;
	const before = entries ? entries[entryKey(t, s)] : undefined;
	const merged = new Set(Array.isArray(before) ? before.map(slotNumber).filter(n => n !== null) : []);
	for (const n of finished || []) {
		const f = slotNumber(n);
		if (f !== null) merged.add(f);
	}
	const list = [...merged].sort((a, b) => a - b);
	if (Array.isArray(before) && before.length === list.length && before.every((n, i) => n === list[i])) return true;
	const target = entries || Object.create(null);
	if (!entries) all[roomKey] = target;
	target[entryKey(t, s)] = list;
	if (store.persist()) return true;
	if (before === undefined) delete target[entryKey(t, s)];
	else target[entryKey(t, s)] = before;
	if (!entries) delete all[roomKey];
	return false;
}

/**
 * Forget a key once the server has confirmed it cleared.
 * @returns {boolean} false when the record could not be saved; the next connect clears it again
 */
function noteCleared(room, team, slot) {
	const all = store.load();
	const roomKey = String(room);
	const entries = all[roomKey];
	const key = entryKey(team, slot);
	if (!entries || typeof entries !== 'object' || !(key in entries)) return true;
	const before = entries[key];
	delete entries[key];
	const emptied = Object.keys(entries).length === 0;
	if (emptied) delete all[roomKey];
	if (store.persist()) return true;
	if (emptied) all[roomKey] = entries;
	entries[key] = before;
	return false;
}

/** Test seam: drop the in-memory copies so the next read comes off disk and the multidata is read again. */
function reset() {
	store.reset();
	placements.clear();
	unreadables.clear();
}

module.exports = {
	keyFor,
	slotOfKey,
	readsKey,
	locationsFor,
	valueFor,
	heldReceivers,
	keepReceivers,
	unreadable,
	markUnreadable,
	recorded,
	noteWritten,
	noteCleared,
	reset,
	GAMES,
	VERSION,
	TRACKERHIDE_FILE
};
