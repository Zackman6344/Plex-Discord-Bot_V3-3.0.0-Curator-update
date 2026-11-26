// helpers/apMediaPlexLists.js
// The two Plex playlists of a Plex Media slot, `<slot> Watch` (video) and `<slot> Listen` (audio),
// in the server owner's account. helpers/apMediaGame.js decides when they sync and what they hold,
// and stores what this module answers; nothing here reads or writes the game's store. Every request
// goes through the owner calls of helpers/apMediaPlex.js, so each one carries homeOwnerToken alone.
//
// A playlist is the bot's only while Plex shows it under the name the bot gave it, of the list's
// type and not smart. One that fails that check (renamed, made smart, another type) became the
// owner's: the bot forgets it and never writes to it or deletes it.
//
// A new or adopted playlist is read back once at once. One that fails the check there is deleted
// and its list answers ownCheck, then makes no request until the game clears ownCheck (the switch
// turned off and on), so a server that shows the bot's playlists in a way the check misreads cannot
// fill the account with copies.
//
// A create can reach Plex while its answer never reaches the bot (a timeout, a 5xx, a 2xx without
// an id). The game stores triedAt before the create, and while a list has triedAt and no id the
// next sync lists the type's playlists and adopts the one that passes the check and was added since
// triedAt (less ADOPT_SLACK_MS for the two clocks). With several it adopts none (ADOPT_SEVERAL),
// and a removal deletes them all. The same slot name on two watches gives two bindings the same
// titles, so an id another binding stores (`others`) is never adopted or deleted this way.
//
// PMS takes a ratingKey it does not have with a 200, on a create and on a PUT alike, and leaves it
// out (probed on the owner's server 2026-11-26), so the read-back after the writes finds it missing
// and it goes to skip. Of a PUT chunk's errors only a 4xx other than 401 and 403 (the token) and 404
// (the playlist) can concern its titles, so only such a chunk goes again key by key: a key whose own
// PUT then gets a 4xx stays out and goes to skip, and any other error ends the list's sync with its
// code for the next sync to try again. A 404 on the clear or on a PUT means a deleted playlist only
// once a read of it says so; the list then forgets it, as a 404 on its stored id does. A refill that
// deletes item by item reads the playlist the same way at its first item DELETE answered 404; while
// the playlist is there, that 404 and every later one mean an item gone already.
//
// Item ratingKeys come from playlistItemsOf as numbers, so every comparison here is between
// numbers. sync() and remove() never throw: a PmsError becomes that list's code, anything else
// ERROR, with one warning per call.

const { PmsError } = require('./apMediaPlex.js');

const LISTS_MAX = 1000;
const CHUNK = 100;
const REMOVE_ONE_BY_ONE = 25;
const SKIP_MAX = 200;
const ADOPT_SLACK_MS = 5000;
const LISTS = Object.freeze(['watch', 'listen']);
const TYPES = Object.freeze({ watch: 'video', listen: 'audio' });
// DELETE /playlists/{id}/items is unverified on this server; these answers read as "no such call",
// a 404 only while a read shows the playlist still there (it can be deleted in Plex during the sync).
const CLEAR_REFUSED = Object.freeze([400, 404, 405]);
// This many first keys of a chunk, all refused one by one, point at the request: the list's sync
// ends with that code and none of them goes to skip.
const FIRST_KEYS_REFUSED = 5;

/**
 * @typedef {object} Result
 * @property {string|null} id the playlist's ratingKey
 * @property {number} count its items in Plex after the sync, 0 without a playlist
 * @property {string|null} title the name the bot gave it, null without a playlist
 * @property {number|null} triedAt kept while a create may have reached Plex unanswered
 * @property {boolean} ownCheck the list's own new playlist failed the ownership check
 * @property {string|null} error the code of what went wrong
 * @property {number} writes the write requests this sync sent for the list
 */

function titlesOf(slot) {
	return { watch: `${slot} Watch`, listen: `${slot} Listen` };
}

// The rule of helpers/apMediaYaml.js normPlaylist and app/bot.js. PMS sends a playlist's flag as a
// boolean and a collection's as '0' or '1', so `smart === 0` would find the bot's own playlist smart.
function isSmart(value) {
	return value === true || value === 1 || value === '1';
}

/** True while Plex shows p under the name the bot gave it, of the list's type, and not smart. */
function owns(p, title, type) {
	return !!p && typeof p === 'object' && String(p.title) === title && String(p.playlistType) === type && !isSmart(p.smart);
}

function idOf(value) {
	if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
	return typeof value === 'string' && /^\d{1,20}$/.test(value) ? value : null;
}

/** The playlist ids of an array or a Set as idOf reads them; anything else reads as none. */
function idsOf(value) {
	const out = new Set();
	if (!value || typeof value !== 'object' || typeof value[Symbol.iterator] !== 'function') return out;
	for (const v of value) {
		const id = idOf(v);
		if (id !== null) out.add(id);
	}
	return out;
}

/** Positive safe-integer ratingKeys, each once, in order. */
function keysOf(value) {
	const out = [];
	const seen = new Set();
	for (const v of Array.isArray(value) ? value : []) {
		const n = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN;
		if (!Number.isSafeInteger(n) || n <= 0 || seen.has(n)) continue;
		seen.add(n);
		out.push(n);
	}
	return out;
}

function listOf(value) {
	if (!value || typeof value !== 'object') return null;
	const count = Number(value.count);
	return {
		id: idOf(value.id),
		count: Number.isSafeInteger(count) && count > 0 ? count : 0,
		triedAt: typeof value.triedAt === 'number' && Number.isFinite(value.triedAt) ? value.triedAt : null,
		ownCheck: value.ownCheck === true,
	};
}

/**
 * The positions of `have` to delete when `desired` is `have` with at most REMOVE_ONE_BY_ONE keys
 * taken out; null when it takes more, or when a key is added or moved.
 */
function removalsOf(have, desired) {
	const out = [];
	let next = 0;
	for (let i = 0; i < have.length; i++) {
		if (next < desired.length && have[i] === desired[next]) {
			next += 1;
			continue;
		}
		out.push(i);
		if (out.length > REMOVE_ONE_BY_ONE) return null;
	}
	return next === desired.length ? out : null;
}

function gone(err) {
	return err instanceof PmsError && err.status === 404;
}

// Every answer of Plex carries its status, a 2xx whose body timed out (code TIMEOUT) included;
// UNREACHABLE and a thrown TIMEOUT carry none.
function refused(err) {
	return err instanceof PmsError && err.status >= 400 && err.status <= 499;
}

function titlesRefused(err) {
	return refused(err) && err.status !== 401 && err.status !== 403 && err.status !== 404;
}

function stateOf(h) {
	return { id: h ? h.id : null, count: h && h.id ? h.count : 0, triedAt: h ? h.triedAt : null, ownCheck: false, error: null, writes: 0, missing: [] };
}

function forget(st) {
	st.id = null;
	st.triedAt = null;
	st.count = 0;
}

/** @returns {Result} */
function resultOf(st, title) {
	return { id: st.id, count: st.id ? st.count : 0, title: st.id ? title : null, triedAt: st.triedAt, ownCheck: st.ownCheck, error: st.error, writes: st.writes };
}

/**
 * @param {object} deps
 * @param {object} deps.pms helpers/apMediaPlex.js createPms(): its owner-token calls
 * @param {object} [deps.logger] helpers/logger.js, or anything with warn
 */
function createPlexLists({ pms, logger } = {}) {
	let machine = null;
	// Set once the server refuses DELETE /playlists/{id}/items. It belongs to this instance, so a
	// new one (the next start of the bot) asks the server again.
	let oneByOne = false;
	const log = () => (logger && typeof logger.warn === 'function' ? logger : require('./logger.js'));

	function codeOf(err, call) {
		if (err instanceof PmsError && typeof err.code === 'string' && err.code) return err.code;
		if (!call.warned) {
			call.warned = true;
			log().warn(`Plex Media: ${call.doing} the Plex playlists of ${call.slot} failed:`, err);
		}
		return 'ERROR';
	}

	async function machineOf() {
		if (machine) return machine;
		const mc = await pms.ownerGet('/identity');
		const id = String((mc && mc.machineIdentifier) || '').trim();
		if (!id) throw new PmsError('Plex answered /identity without a machineIdentifier.', { code: 'NO_MACHINE_ID' });
		machine = id;
		return id;
	}

	/**
	 * The ids of the type's playlists that pass the ownership check and were added since triedAt,
	 * none of them in `others`.
	 */
	async function adoptable(title, type, triedAt, others) {
		const ids = [];
		for (const p of await pms.ownerPages('/playlists', { playlistType: type })) {
			if (!owns(p, title, type) || !(Number(p.addedAt) * 1000 >= triedAt - ADOPT_SLACK_MS)) continue;
			const id = idOf(p.ratingKey);
			if (id !== null && !others.has(id) && !ids.includes(id)) ids.push(id);
		}
		return ids;
	}

	/** True when Plex no longer has st's playlist, which st then forgets. */
	async function vanished(st) {
		if ((await pms.playlistOf(st.id)) !== null) return false;
		forget(st);
		return true;
	}

	/** True when Plex deleted the playlist, false when it was gone already. */
	async function deleteOne(st, id) {
		st.writes += 1;
		try {
			await pms.deletePlaylist(id);
			return true;
		} catch (err) {
			if (gone(err)) return false;
			throw err;
		}
	}

	/** True when Plex deleted the item, false for a 404 (the item gone already, or the playlist). */
	async function deleteItem(st, item) {
		st.writes += 1;
		let deleted = true;
		try {
			await pms.removePlaylistItem(st.id, item.playlistItemID);
		} catch (err) {
			if (!gone(err)) throw err;
			deleted = false;
		}
		st.count = Math.max(0, st.count - 1);
		return deleted;
	}

	/** The per-item path: false when the playlist turned out gone and st forgot it. */
	async function deleteEach(st, items) {
		let read = false;
		for (const item of items.slice(0, LISTS_MAX)) {
			if ((await deleteItem(st, item)) || read) continue;
			read = true;
			if (await vanished(st)) return false;
		}
		return true;
	}

	/** One list's removal: 'deleted' or 'forgotten'. Throws while a playlist the bot made may stay. */
	async function drop(st, h, title, type, others) {
		if (h.id) {
			if (!owns(await pms.playlistOf(h.id), title, type)) return 'forgotten';
			return (await deleteOne(st, h.id)) ? 'deleted' : 'forgotten';
		}
		if (h.triedAt === null) return 'forgotten';
		let deleted = false;
		let failure = null;
		for (const id of await adoptable(title, type, h.triedAt, others)) {
			try {
				if (await deleteOne(st, id)) deleted = true;
			} catch (err) {
				failure = failure || err;
			}
		}
		if (failure) throw failure;
		return deleted ? 'deleted' : 'forgotten';
	}

	async function put(st, keys, machineId) {
		st.writes += 1;
		await pms.addPlaylistItems(st.id, keys, machineId);
		st.count += keys.length;
	}

	/** False when the playlist turned out gone and st forgot it; throws what ends the list's sync. */
	async function putAll(st, keys, machineId) {
		for (let i = 0; i < keys.length; i += CHUNK) {
			const chunk = keys.slice(i, i + CHUNK);
			try {
				await put(st, chunk, machineId);
				continue;
			} catch (err) {
				if (gone(err) && (await vanished(st))) return false;
				if (!titlesRefused(err)) throw err;
			}
			await putEach(st, chunk, machineId);
		}
		return true;
	}

	/** A key refused alone stays out of the playlist; the read-back finds it missing for skip. */
	async function putEach(st, chunk, machineId) {
		let firstRefused = 0;
		for (let k = 0; k < chunk.length; k++) {
			try {
				await put(st, [chunk[k]], machineId);
			} catch (err) {
				if (!refused(err)) throw err;
				if (k < FIRST_KEYS_REFUSED && ++firstRefused === FIRST_KEYS_REFUSED) throw err;
			}
		}
	}

	async function readBack(st, desired) {
		const items = await pms.playlistItemsOf(st.id);
		st.count = items.length;
		const present = new Set(items.map((item) => item.ratingKey));
		st.missing = desired.filter((key) => !present.has(key));
	}

	async function refill(st, items, desired) {
		const machineId = await machineOf();
		let cleared = false;
		if (!oneByOne) {
			st.writes += 1;
			try {
				await pms.clearPlaylist(st.id);
				cleared = true;
				st.count = 0;
			} catch (err) {
				if (!(err instanceof PmsError && CLEAR_REFUSED.includes(err.status))) throw err;
				if (gone(err) && (await vanished(st))) return;
				oneByOne = true;
			}
		}
		if (!cleared && !(await deleteEach(st, items))) return;
		if (await putAll(st, desired, machineId)) await readBack(st, desired);
	}

	async function create(st, title, type, desired) {
		const machineId = await machineOf();
		st.writes += 1;
		const id = idOf(await pms.createPlaylist({ type, title, ratingKeys: desired.slice(0, CHUNK), machineId }));
		if (!id) {
			st.error = 'NO_ID';
			return false;
		}
		st.id = id;
		st.triedAt = null;
		st.count = Math.min(CHUNK, desired.length);
		return true;
	}

	async function syncList(st, h, title, type, desired, skipped, others) {
		if (h && h.ownCheck) {
			st.ownCheck = true;
			return;
		}
		if (!desired.length) {
			if (h) await drop(st, h, title, type, others);
			forget(st);
			return;
		}
		if (st.id) {
			if (!owns(await pms.playlistOf(st.id), title, type)) {
				forget(st);
				return;
			}
		} else {
			if (st.triedAt !== null) {
				const found = await adoptable(title, type, st.triedAt, others);
				if (found.length > 1) {
					st.error = 'ADOPT_SEVERAL';
					return;
				}
				if (found.length === 1) {
					st.id = found[0];
					st.triedAt = null;
				}
			}
			const made = !st.id;
			if (made && !(await create(st, title, type, desired))) return;
			const p = await pms.playlistOf(st.id);
			if (!owns(p, title, type)) {
				if (p) {
					try {
						await deleteOne(st, st.id);
					} catch (_) {
						// OWN_CHECK whatever the delete answers: no check tells this playlist from the owner's now.
					}
				}
				forget(st);
				st.ownCheck = true;
				st.error = 'OWN_CHECK';
				return;
			}
			if (made) {
				if (await putAll(st, desired.slice(CHUNK), await machineOf())) await readBack(st, desired);
				return;
			}
		}
		const items = await pms.playlistItemsOf(st.id);
		st.count = items.length;
		const kept = items.filter((item) => !skipped.has(item.ratingKey));
		const removals = removalsOf(kept.map((item) => item.ratingKey), desired);
		if (removals === null) {
			await refill(st, items, desired);
			return;
		}
		for (const i of removals) await deleteItem(st, kept[i]);
	}

	/**
	 * Makes each list's playlist hold its desired keys, each once and in order, the skipped ones left
	 * out, at most LISTS_MAX; an empty list has none. `have` is what the game stored for each list,
	 * `skip` the stored skip list, `others` the playlist ids other bindings store.
	 * @param {{slot: string, watch: number[], listen: number[], have: {watch: object|null, listen: object|null}, skip: number[], others?: string[]|Set<string>}} args
	 * @returns {Promise<{watch: Result, listen: Result, skip: number[]}>}
	 */
	async function sync({ slot, watch, listen, have, skip, others } = {}) {
		const call = { doing: 'updating', slot, warned: false };
		const names = titlesOf(slot);
		const excluded = idsOf(others);
		const wanted = { watch: keysOf(watch), listen: keysOf(listen) };
		const held = new Set([...wanted.watch, ...wanted.listen]);
		const kept = keysOf(skip).filter((key) => held.has(key));
		const skipped = new Set(kept);
		const stored = have && typeof have === 'object' ? have : {};
		const out = {};
		const missing = [];
		for (const list of LISTS) {
			const h = listOf(stored[list]);
			const st = stateOf(h);
			const desired = wanted[list].filter((key) => !skipped.has(key)).slice(0, LISTS_MAX);
			try {
				await syncList(st, h, names[list], TYPES[list], desired, skipped, excluded);
			} catch (err) {
				st.error = codeOf(err, call);
			}
			out[list] = resultOf(st, names[list]);
			missing.push(...st.missing);
		}
		return { watch: out.watch, listen: out.listen, skip: keysOf([...kept, ...missing]).slice(0, SKIP_MAX) };
	}

	/**
	 * Deletes each list's playlist after the ownership check; a list with only triedAt, every
	 * playlist that passes the adoption filter, none of `others` (the playlist ids other bindings
	 * store). Each outcome is 'deleted', 'forgotten' (nothing of the bot's is left), 'kept' (a
	 * playlist the bot made may stay) or null (no list); `error` is the first kept list's code.
	 * @param {{slot: string, have: {watch: object|null, listen: object|null}, others?: string[]|Set<string>}} args
	 */
	async function remove({ slot, have, others } = {}) {
		const call = { doing: 'deleting', slot, warned: false };
		const names = titlesOf(slot);
		const excluded = idsOf(others);
		const stored = have && typeof have === 'object' ? have : {};
		const out = { watch: null, listen: null, error: null };
		for (const list of LISTS) {
			const h = listOf(stored[list]);
			if (!h) continue;
			try {
				out[list] = await drop(stateOf(h), h, names[list], TYPES[list], excluded);
			} catch (err) {
				out[list] = 'kept';
				const code = codeOf(err, call);
				if (out.error === null) out.error = code;
			}
		}
		return out;
	}

	return { titles: titlesOf, sync, remove };
}

module.exports = {
	createPlexLists,
	LISTS_MAX,
	CHUNK,
	REMOVE_ONE_BY_ONE,
	SKIP_MAX,
	ADOPT_SLACK_MS,
	_internal: { owns, isSmart, keysOf, listOf, removalsOf },
};
