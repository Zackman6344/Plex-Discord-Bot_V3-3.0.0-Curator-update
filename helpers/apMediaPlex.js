// helpers/apMediaPlex.js
// Plex server access for the Plex Media world: history, sessions, accounts, sections, listings and
// item metadata (an item's metadata carries its markers: intro, credits), the writes of the Plex
// Media playlists (helpers/apMediaPlexLists.js) and the player commands of Plex control
// (helpers/apMediaPlexControl.js), both made with homeOwnerToken only.
//
// The owner token (config/plex.js homeOwnerToken) is preferred over `token` for reads: only the
// server owner can read every account's history and sessions, and the example config recommends a
// managed user for `token`. A write, a player command, and every read the playlists module makes
// (ownerGet, ownerPages), never falls back to `token`, so no playlist lands in the managed user's
// account: without homeOwnerToken each one fails NO_OWNER_TOKEN before any request. A token counts
// only as a string with something besides spaces in it. The token travels only in the X-Plex-Token
// header. It never goes into a URL, and no error built here carries it, because these errors reach
// logs and Discord replies.
//
// The player commands (companion, terminate) never throw: each answers {ok, status, code}, with the
// reply's body cancelled unread. PMS relays a Companion command to the player, and the command can
// take effect while its answer never arrives, so the caller confirms each one through the session
// list whatever it answered.
//
// Listings are read in pages (X-Plex-Container-Start/Size). One JSON parse of a whole section on
// the main thread stalls voice playback for 200-400 ms; the episode listing alone is 21.9 MB.
//
// Plex filters put the operator in the query key: `viewedAt>=1700000000` is the key `viewedAt>`
// with the value 1700000000, so params are keyed the way Plex spells them.
//
// config/plex.js is read per request through loadConfig, never at require time.

const contracts = require('./apMediaContracts.js');

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_PAGE_SIZE = 300;
const MAX_PAGE_SIZE = 1000;
// A server that answers full pages forever would otherwise never let a read finish.
const MAX_PAGES = 1000;
const METADATA_CACHE_MAX = 2000;
// Plex adds an intro marker when its analysis reaches an episode, after the item may be cached.
const MARKER_RECHECK_MS = 60 * 60000;
const MARKER_CHECKS_MAX = 2000;
const OWNER_TOKEN_HINT = "it needs the server owner's token (config/plex.js homeOwnerToken)";
const CLIENT_ID = 'plex-discord-bot-apmedia';
const PRODUCT = 'Plex Discord Bot';
const COMPANION_TIMEOUT_MS = 3000;
const TERMINATE_TIMEOUT_MS = 5000;

// commandID rises with each command a controller sends, and every command goes out under the one
// CLIENT_ID, so one counter serves the whole process.
let commandCount = 0;

class PmsError extends Error {
	constructor(message, { status = null, code = null } = {}) {
		super(message);
		this.name = 'PmsError';
		this.status = status;
		this.code = code;
	}
}

function defaultLoadConfig() {
	return require('../config/plex.js');
}

// `false` or `0` in config/plex.js is a hand edit meaning none; String() would send 'false'.
function tokenOf(value) {
	return typeof value === 'string' ? value.trim() : '';
}

function placeOf(c) {
	const host = String(c.hostname || '').trim();
	if (!host) throw new PmsError('Plex is not set up: config/plex.js has no hostname.', { code: 'NO_HOST' });
	const port = String(c.port === undefined || c.port === null || c.port === '' ? 32400 : c.port).trim();
	const https = c.https === true || /^true$/i.test(String(c.https)) || ((c.https === undefined || c.https === null) && port === '443');
	const where = `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
	return { where, base: `${https ? 'https' : 'http'}://${where}` };
}

function pathOnly(path) {
	return String(path).split('?')[0];
}

function segment(value) {
	return encodeURIComponent(String(value));
}

/** The uri Plex takes for library items: one query value naming every ratingKey. */
function libraryUri(machineId, ratingKeys) {
	const keys = Array.isArray(ratingKeys) ? ratingKeys : [];
	return `server://${machineId}/com.plexapp.plugins.library/library/metadata/${keys.join(',')}`;
}

function release(res) {
	try { if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {}); } catch (_) { /* nothing to free */ }
}

// The operator characters stay readable in the key; fetch percent-encodes `<` and `>` on the wire
// anyway, and Plex decodes them (the history filters were verified that way).
function encodeKey(key) {
	return encodeURIComponent(key).replace(/%3E/gi, '>').replace(/%3C/gi, '<').replace(/%21/g, '!');
}

function queryOf(params) {
	if (!params || typeof params !== 'object') return '';
	const parts = [];
	for (const [key, value] of Object.entries(params)) {
		if (value === undefined || value === null) continue;
		parts.push(`${encodeKey(key)}=${encodeURIComponent(String(value))}`);
	}
	return parts.join('&');
}

function withQuery(path, params) {
	const query = queryOf(params);
	if (!query) return String(path);
	return `${path}${String(path).includes('?') ? '&' : '?'}${query}`;
}

function rowsOf(mc) {
	for (const key of ['Metadata', 'Directory', 'Account']) {
		if (Array.isArray(mc && mc[key])) return mc[key];
	}
	return [];
}

function reasonOf(err, timeoutMs) {
	if (err && err.name === 'TimeoutError') return `no answer within ${Math.round(timeoutMs / 1000)} s`;
	if (err && err.name === 'AbortError') return 'the request was cancelled';
	const code = (err && err.cause && err.cause.code) || (err && err.code);
	return typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code) ? code : 'a network error';
}

function offsetOf(value) {
	if (typeof value === 'number') return value;
	if (typeof value === 'string' && value.trim() !== '') return Number(value);
	return NaN;
}

// A Companion command acts on the player's timeline of that type only.
function playerType(type) {
	const t = String(type ?? '');
	return t === 'track' || t === 'music' ? 'music' : 'video';
}

function textOf(value) {
	return value === undefined || value === null ? '' : String(value).trim();
}

function waitOf(ms, fallback) {
	const n = Math.floor(Number(ms));
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** An item's Marker rows as [{type, startMs, endMs, final}] sorted by start; [] for none. */
function markersOf(item) {
	const out = [];
	for (const m of item && Array.isArray(item.Marker) ? item.Marker : []) {
		if (!m || typeof m !== 'object') continue;
		const startMs = offsetOf(m.startTimeOffset);
		const endMs = offsetOf(m.endTimeOffset);
		if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !(endMs > startMs)) continue;
		out.push({ type: String(m.type), startMs, endMs, final: m.final === true });
	}
	return out.sort((a, b) => a.startMs - b.startMs);
}

/**
 * @param {object} [deps]
 * @param {() => object} [deps.loadConfig] returns config/plex.js's shape: hostname, port, https,
 *   token, homeOwnerToken
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {number} [deps.timeoutMs] per request, body included
 * @param {() => number} [deps.now] the clock of the hourly marker re-read
 */
function createPms({ loadConfig = defaultLoadConfig, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, now = Date.now } = {}) {
	const metadataCache = new Map();
	const markerChecks = new Map();

	function settings() {
		const c = loadConfig() || {};
		const token = tokenOf(c.homeOwnerToken) || tokenOf(c.token);
		if (!token) throw new PmsError('Plex is not set up: config/plex.js has no token.', { code: 'NO_TOKEN' });
		return { token, ...placeOf(c) };
	}

	function ownerSettings() {
		const c = loadConfig() || {};
		const token = tokenOf(c.homeOwnerToken);
		if (!token) throw new PmsError('Plex playlists and Plex control need homeOwnerToken in config/plex.js.', { code: 'NO_OWNER_TOKEN' });
		return { token, ...placeOf(c) };
	}

	// The message is cleaned before the error exists: V8 copies it into err.stack at construction.
	function failure(message, token, meta) {
		const text = token && token.length >= 4 ? String(message).split(token).join('[token]') : String(message);
		return new PmsError(text, meta);
	}

	/** One GET; resolves to the reply's MediaContainer. */
	async function get(path, params) {
		return read(settings(), path, params);
	}

	/** get() with homeOwnerToken alone. */
	async function ownerGet(path, params) {
		return read(ownerSettings(), path, params);
	}

	async function read(s, path, params) {
		const target = s.base + withQuery(path, params);
		const where = pathOnly(path);
		let res;
		try {
			res = await fetchImpl(target, {
				method: 'GET',
				headers: { Accept: 'application/json', 'X-Plex-Token': s.token },
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (err) {
			const code = err && err.name === 'TimeoutError' ? 'TIMEOUT' : 'UNREACHABLE';
			throw failure(`Plex at ${s.where} could not be reached for ${where}: ${reasonOf(err, timeoutMs)}.`, s.token, { code });
		}
		if (!res.ok) {
			release(res);
			const message = res.status === 401 || res.status === 403
				? `Plex refused ${where} (HTTP ${res.status}): ${OWNER_TOKEN_HINT}.`
				: `Plex answered HTTP ${res.status} for ${where}.`;
			throw failure(message, s.token, { status: res.status, code: `HTTP_${res.status}` });
		}
		let body;
		try {
			body = await res.json();
		} catch (err) {
			const code = err && err.name === 'TimeoutError' ? 'TIMEOUT' : 'BAD_REPLY';
			const why = code === 'TIMEOUT' ? reasonOf(err, timeoutMs) : 'the reply is not JSON';
			throw failure(`Plex at ${s.where} sent an unusable reply for ${where}: ${why}.`, s.token, { status: res.status, code });
		}
		return (body && typeof body === 'object' && body.MediaContainer) || {};
	}

	/**
	 * Every row of a listing, read page by page.
	 * @param {string} path may already carry a query (longForm.withExclusion adds one)
	 * @param {object} [params]
	 * @param {number} [pageSize]
	 * @param {{limit?: number}} [opts] stop once this many rows are in
	 * @returns {Promise<object[]>}
	 */
	async function pages(path, params, pageSize, opts) {
		return pagesWith(get, path, params, pageSize, opts);
	}

	/** pages() with homeOwnerToken alone. */
	async function ownerPages(path, params, pageSize, opts) {
		return pagesWith(ownerGet, path, params, pageSize, opts);
	}

	async function pagesWith(reader, path, params = {}, pageSize = DEFAULT_PAGE_SIZE, { limit = Infinity } = {}) {
		const size = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(Number(pageSize)) || DEFAULT_PAGE_SIZE));
		const rows = [];
		let start = 0;
		for (let page = 0; page < MAX_PAGES; page++) {
			const mc = await reader(path, { ...params, 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': size });
			const got = rowsOf(mc);
			rows.push(...got);
			start += got.length;
			if (!got.length || rows.length >= limit) break;
			const total = Number(mc.totalSize);
			if (Number.isFinite(total) ? start >= total : got.length < size) break;
		}
		return rows.length > limit ? rows.slice(0, limit) : rows;
	}

	/**
	 * One page of /status/sessions/history/all, oldest first. Rows come back as Plex sends them:
	 * ratingKey and librarySectionID are strings, viewedAt (unix s) and accountID numbers.
	 * @returns {Promise<{rows: object[], total: number}>}
	 */
	async function history({ accountId, since, sectionId, start = 0, size = DEFAULT_PAGE_SIZE } = {}) {
		const params = { sort: 'viewedAt:asc' };
		if (accountId !== undefined && accountId !== null) params.accountID = Number(accountId);
		if (sectionId !== undefined && sectionId !== null) params.librarySectionID = Number(sectionId);
		if (since !== undefined && since !== null) params['viewedAt>'] = Math.floor(Number(since));
		params['X-Plex-Container-Start'] = Math.max(0, Math.floor(Number(start)) || 0);
		params['X-Plex-Container-Size'] = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(Number(size)) || DEFAULT_PAGE_SIZE));
		const mc = await get('/status/sessions/history/all', params);
		const rows = Array.isArray(mc.Metadata) ? mc.Metadata : [];
		const total = Number(mc.totalSize);
		return { rows, total: Number.isFinite(total) ? total : params['X-Plex-Container-Start'] + rows.length };
	}

	/** What is playing right now, on every account (raw rows: User, Player, Session, viewOffset). */
	async function sessions() {
		const mc = await get('/status/sessions');
		return Array.isArray(mc.Metadata) ? mc.Metadata : [];
	}

	/** The server's accounts without the nameless id 0, as {id: number, name: string}. */
	async function accounts() {
		const mc = await get('/accounts');
		const out = [];
		for (const a of Array.isArray(mc.Account) ? mc.Account : []) {
			const id = Number(a && a.id);
			if (!Number.isInteger(id) || id <= 0) continue;
			out.push({ id, name: contracts.sanitizeText(a.name) });
		}
		return out;
	}

	/** Library sections as {key: number, type: 'movie'|'show'|'artist'|..., title}. */
	async function sections() {
		const mc = await get('/library/sections');
		const out = [];
		for (const d of Array.isArray(mc.Directory) ? mc.Directory : []) {
			const key = Number(d && d.key);
			if (!Number.isInteger(key) || key < 0) continue;
			out.push({ key, type: String(d.type || ''), title: contracts.sanitizeText(d.title) });
		}
		return out;
	}

	/**
	 * One item's metadata, or null when Plex no longer has it. Kept in memory: the game asks once per
	 * unknown ratingKey and ratingKeys do not change meaning.
	 */
	function metadata(ratingKey) {
		const rk = Number(ratingKey);
		if (!Number.isInteger(rk) || rk <= 0) return Promise.resolve(null);
		if (metadataCache.has(rk)) {
			const hit = metadataCache.get(rk);
			metadataCache.delete(rk);
			metadataCache.set(rk, hit);
			return hit;
		}
		const pending = get(`/library/metadata/${rk}`, { includeMarkers: 1 }).then(
			(mc) => {
				checkedMarkers(rk);
				return (Array.isArray(mc.Metadata) && mc.Metadata[0]) || null;
			},
			(err) => {
				if (err && err.status === 404) return null;
				if (metadataCache.get(rk) === pending) metadataCache.delete(rk);
				throw err;
			}
		);
		metadataCache.set(rk, pending);
		while (metadataCache.size > METADATA_CACHE_MAX) metadataCache.delete(metadataCache.keys().next().value);
		return pending;
	}

	function checkedMarkers(rk) {
		markerChecks.delete(rk);
		markerChecks.set(rk, now());
		while (markerChecks.size > MARKER_CHECKS_MAX) markerChecks.delete(markerChecks.keys().next().value);
	}

	/**
	 * An item's markers, sorted by start: [{type, startMs, endMs, final}]. An item cached without a
	 * Marker array is read again past the cache at most once per MARKER_RECHECK_MS, and the cache
	 * entry is replaced when that read succeeds; a failed re-read leaves the cached item.
	 */
	async function markers(ratingKey) {
		const rk = Number(ratingKey);
		const item = await metadata(rk);
		if (!item || Array.isArray(item.Marker)) return markersOf(item);
		const checked = markerChecks.get(rk);
		if (checked !== undefined && now() - checked < MARKER_RECHECK_MS) return [];
		checkedMarkers(rk);
		let fresh;
		try {
			const mc = await get(`/library/metadata/${rk}`, { includeMarkers: 1 });
			fresh = (Array.isArray(mc.Metadata) && mc.Metadata[0]) || null;
		} catch {
			return [];
		}
		if (metadataCache.has(rk)) metadataCache.delete(rk);
		metadataCache.set(rk, Promise.resolve(fresh));
		while (metadataCache.size > METADATA_CACHE_MAX) metadataCache.delete(metadataCache.keys().next().value);
		return markersOf(fresh);
	}

	function clearMetadata() {
		metadataCache.clear();
		markerChecks.clear();
	}

	/** The server's machineIdentifier and version. */
	async function identity() {
		const mc = await get('/identity');
		return { machineIdentifier: String(mc.machineIdentifier || ''), version: String(mc.version || '') };
	}

	/** An album's tracks, in album order. */
	function children(ratingKey) {
		return pages(`/library/metadata/${Number(ratingKey)}/children`);
	}

	/** Every episode of a show, specials included. */
	function leaves(ratingKey) {
		return pages(`/library/metadata/${Number(ratingKey)}/allLeaves`);
	}

	/** A section's genres as {key, title} (Plex filters by the key). */
	async function genres(sectionKey, type) {
		const mc = await get(`/library/sections/${Number(sectionKey)}/genre`, type ? { type } : undefined);
		const out = [];
		for (const d of Array.isArray(mc.Directory) ? mc.Directory : []) {
			if (d && d.key !== undefined && d.key !== null) out.push({ key: String(d.key), title: contracts.sanitizeText(d.title) });
		}
		return out;
	}

	/** The token's playlists as Plex lists them (playlistType, smart, leafCount, ratingKey, title). */
	async function playlists() {
		const mc = await get('/playlists');
		return Array.isArray(mc.Metadata) ? mc.Metadata : [];
	}

	/**
	 * A playlist's items in playlist order. A smart playlist can be the whole library (All Music:
	 * 14,174 tracks here), so a caller that keeps only the start passes `limit`.
	 * @param {{limit?: number}} [opts]
	 */
	function playlistItems(ratingKey, { limit } = {}) {
		return pages(`/playlists/${Number(ratingKey)}/items`, {}, DEFAULT_PAGE_SIZE, { limit });
	}

	function collections(sectionKey) {
		return pages(`/library/sections/${Number(sectionKey)}/collections`);
	}

	/** @param {{limit?: number}} [opts] as playlistItems */
	function collectionItems(ratingKey, { limit } = {}) {
		return pages(`/library/collections/${Number(ratingKey)}/children`, {}, DEFAULT_PAGE_SIZE, { limit });
	}

	/**
	 * One write with homeOwnerToken alone. Resolves to the reply's JSON object, or {} for an empty,
	 * non-JSON or broken-off 2xx body (PMS answers some writes with no body); a 2xx body still on
	 * its way when the timeout ends fails TIMEOUT, as a reply that never came does.
	 * @param {string} method POST, PUT or DELETE
	 */
	async function write(method, path, params) {
		const s = ownerSettings();
		const target = s.base + withQuery(path, params);
		const where = pathOnly(path);
		let res;
		try {
			res = await fetchImpl(target, {
				method,
				headers: { Accept: 'application/json', 'X-Plex-Token': s.token, 'X-Plex-Client-Identifier': CLIENT_ID, 'X-Plex-Product': PRODUCT },
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (err) {
			const code = err && err.name === 'TimeoutError' ? 'TIMEOUT' : 'UNREACHABLE';
			throw failure(`Plex at ${s.where} could not be reached for ${where}: ${reasonOf(err, timeoutMs)}.`, s.token, { code });
		}
		if (!res.ok) {
			release(res);
			throw failure(`Plex answered HTTP ${res.status} for ${where}.`, s.token, { status: res.status, code: `HTTP_${res.status}` });
		}
		let text;
		try {
			text = await res.text();
		} catch (err) {
			if (err && err.name === 'TimeoutError') {
				throw failure(`Plex at ${s.where} sent an unusable reply for ${where}: ${reasonOf(err, timeoutMs)}.`, s.token, { status: res.status, code: 'TIMEOUT' });
			}
			return {};
		}
		try {
			const body = JSON.parse(text);
			return body !== null && typeof body === 'object' ? body : {};
		} catch (_) {
			return {};
		}
	}

	/**
	 * A new playlist (never smart) holding these items. Resolves to its ratingKey as a string, or
	 * null when the 2xx reply names none.
	 * @param {{type: 'video'|'audio', title: string, ratingKeys: number[], machineId: string}} spec
	 */
	async function createPlaylist({ type, title, ratingKeys, machineId } = {}) {
		const body = await write('POST', '/playlists', { type, title, smart: 0, uri: libraryUri(machineId, ratingKeys) });
		const mc = body.MediaContainer;
		const row = mc && Array.isArray(mc.Metadata) ? mc.Metadata[0] : null;
		const rk = row ? row.ratingKey : null;
		if (typeof rk === 'number' && Number.isFinite(rk)) return String(rk);
		return typeof rk === 'string' && rk !== '' ? rk : null;
	}

	/** Appends these items to a playlist, in order. */
	async function addPlaylistItems(id, ratingKeys, machineId) {
		return write('PUT', `/playlists/${segment(id)}/items`, { uri: libraryUri(machineId, ratingKeys) });
	}

	/** One playlist's row as Plex sends it (title, playlistType, smart, addedAt), or null for none. */
	async function playlistOf(id) {
		let mc;
		try {
			mc = await ownerGet(`/playlists/${segment(id)}`);
		} catch (err) {
			if (err && err.status === 404) return null;
			throw err;
		}
		return (Array.isArray(mc.Metadata) && mc.Metadata[0]) || null;
	}

	/**
	 * A playlist's items in playlist order as [{ratingKey, playlistItemID}], both numbers (PMS sends
	 * a ratingKey as a string). A row without a positive safe-integer ratingKey is left out.
	 */
	async function playlistItemsOf(id) {
		const out = [];
		for (const row of await ownerPages(`/playlists/${segment(id)}/items`)) {
			const raw = row ? row.ratingKey : null;
			const ratingKey = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : NaN;
			if (!Number.isSafeInteger(ratingKey) || ratingKey <= 0) continue;
			out.push({ ratingKey, playlistItemID: Number(row.playlistItemID) });
		}
		return out;
	}

	async function removePlaylistItem(id, playlistItemID) {
		return write('DELETE', `/playlists/${segment(id)}/items/${segment(playlistItemID)}`);
	}

	async function clearPlaylist(id) {
		return write('DELETE', `/playlists/${segment(id)}/items`);
	}

	async function deletePlaylist(id) {
		return write('DELETE', `/playlists/${segment(id)}`);
	}

	/**
	 * One owner-token GET whose answer is its status alone. The query is built only once the request
	 * can go out, so a command refused here takes no commandID.
	 * @param {object|(() => object)} params
	 * @returns {Promise<{ok: boolean, status: number|null, code: string|null}>}
	 */
	async function command(path, params, headers, waitMs) {
		let s;
		try {
			s = ownerSettings();
		} catch (err) {
			return { ok: false, status: null, code: (err && err.code) || 'ERROR' };
		}
		try {
			const res = await fetchImpl(s.base + withQuery(path, typeof params === 'function' ? params() : params), {
				method: 'GET',
				headers: { 'X-Plex-Token': s.token, 'X-Plex-Client-Identifier': CLIENT_ID, 'X-Plex-Product': PRODUCT, ...headers },
				signal: AbortSignal.timeout(waitMs),
			});
			release(res);
			return res.ok ? { ok: true, status: res.status, code: null } : { ok: false, status: res.status, code: `HTTP_${res.status}` };
		} catch (err) {
			return { ok: false, status: null, code: err && err.name === 'TimeoutError' ? 'TIMEOUT' : 'UNREACHABLE' };
		}
	}

	/**
	 * A Plex Companion command that PMS relays to one player. ok means PMS answered 2xx, which does not
	 * show that the player acted, and a TIMEOUT may still have acted.
	 * @param {string} cmd pause, play, stop or seekTo
	 * @param {object} opts
	 * @param {string} opts.target the player's machineIdentifier
	 * @param {string} [opts.type] the session's type: track goes as music, anything else as video
	 * @param {object} [opts.params] more query values, such as seekTo's offset in ms
	 * @param {number} [opts.timeoutMs]
	 * @returns {Promise<{ok: boolean, status: number|null, code: string|null}>} code: NO_TARGET,
	 *   NO_OWNER_TOKEN or NO_HOST (nothing sent), TIMEOUT, UNREACHABLE or HTTP_<status>
	 */
	async function companion(cmd, { target, type, params, timeoutMs = COMPANION_TIMEOUT_MS } = {}) {
		const to = textOf(target);
		if (!to) return { ok: false, status: null, code: 'NO_TARGET' };
		const query = () => ({ type: playerType(type), commandID: ++commandCount, ...(params && typeof params === 'object' ? params : {}) });
		return command(`/player/playback/${segment(cmd)}`, query, { 'X-Plex-Target-Client-Identifier': to }, waitOf(timeoutMs, COMPANION_TIMEOUT_MS));
	}

	/**
	 * Ends one stream on the server, on any player; the player shows `reason`. PMS refuses it (401 or
	 * 403) without Plex Pass on the server owner's account.
	 * @param {string} sessionId the session's Session.id, never its sessionKey
	 * @param {string} [reason]
	 * @param {{timeoutMs?: number}} [opts]
	 * @returns {Promise<{ok: boolean, status: number|null, code: string|null}>} code: NO_SESSION_ID,
	 *   NO_OWNER_TOKEN or NO_HOST (nothing sent), TIMEOUT, UNREACHABLE or HTTP_<status>
	 */
	async function terminate(sessionId, reason, { timeoutMs = TERMINATE_TIMEOUT_MS } = {}) {
		const id = textOf(sessionId);
		if (!id) return { ok: false, status: null, code: 'NO_SESSION_ID' };
		const text = reason === undefined || reason === null ? '' : String(reason);
		return command('/status/sessions/terminate', { sessionId: id, reason: text || undefined }, {}, waitOf(timeoutMs, TERMINATE_TIMEOUT_MS));
	}

	return {
		get,
		ownerGet,
		pages,
		ownerPages,
		history,
		sessions,
		accounts,
		sections,
		metadata,
		markers,
		clearMetadata,
		identity,
		children,
		leaves,
		genres,
		playlists,
		playlistItems,
		collections,
		collectionItems,
		write,
		libraryUri,
		createPlaylist,
		addPlaylistItems,
		playlistOf,
		playlistItemsOf,
		removePlaylistItem,
		clearPlaylist,
		deletePlaylist,
		companion,
		terminate,
	};
}

module.exports = {
	createPms,
	PmsError,
	DEFAULT_PAGE_SIZE,
	MARKER_RECHECK_MS,
	_internal: { queryOf, withQuery, rowsOf, markersOf },
};
