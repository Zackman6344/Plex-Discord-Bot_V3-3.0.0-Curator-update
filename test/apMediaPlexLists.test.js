// helpers/apMediaPlexLists.js: the two Plex playlists of a Plex Media slot, synced and removed
// through the real helpers/apMediaPlex.js client: the diff (nothing, removals one by one, clear and
// refill), the 100-key chunks and the 1,000 cap, the ownership check and the self-check, the
// triedAt adoption of a lost create, the per-item path after a refused clear, a playlist deleted
// in the middle of a sync, the PUT answers that end a list's sync, skipped keys, the playlists
// another binding stores, removal outcomes, and the owner token rule.
//
// Harness: createPms with an injected loadConfig for pms.test and a stateful fake PMS whose fetch
// records every request and throws for any other host. Like PMS, the fake answers every
// ratingKey as a string. Every result, log line and request is checked for the owner token, and
// every request for the bot token, which no request here may carry.

const test = require('node:test');
const assert = require('node:assert');
const { createPms } = require('../helpers/apMediaPlex.js');
const { createPlexLists, LISTS_MAX, ADOPT_SLACK_MS } = require('../helpers/apMediaPlexLists.js');

const OWNER = 'OWNER-TOKEN-test-0001';
const BOT = 'BOT-TOKEN-test-0001';
const SLOT = 'ZackPlex';
const WATCH = 'ZackPlex Watch';
const LISTEN = 'ZackPlex Listen';
const MACHINE = 'machine-test';
const NOW_S = 1764000000;
const TRIED = NOW_S * 1000 - 2000;
const EMPTY = Object.freeze({ id: null, count: 0, title: null, triedAt: null, ownCheck: false, error: null, writes: 0 });

function json(body, status = 200) {
	return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function range(from, n) {
	return Array.from({ length: n }, (_, i) => from + i);
}

function uriKeys(uri) {
	const m = /^server:\/\/([^/]+)\/com\.plexapp\.plugins\.library\/library\/metadata\/(\d+(?:,\d+)*)$/.exec(uri || '');
	return m && m[1] === MACHINE ? m[2].split(',').map(Number) : null;
}

function page(rows, q) {
	const start = Number(q.get('X-Plex-Container-Start') || 0);
	const size = q.has('X-Plex-Container-Size') ? Number(q.get('X-Plex-Container-Size')) : rows.length;
	const slice = rows.slice(start, start + size);
	return json({ MediaContainer: { size: slice.length, totalSize: rows.length, Metadata: slice } });
}

const ok = () => new Response(null, { status: 200 });
const status = (n) => new Response(null, { status: n });

/**
 * A PMS on pms.test that keeps playlists and their items. `stale` keys are taken with a 200 and
 * never added, as the owner's PMS took a title it does not have on a create and on a PUT when
 * probed on 2026-11-26; `clearStatus` answers DELETE /playlists/{id}/items;
 * `smartOnRead` makes GET /playlists/{id} show every playlist as smart; `ignoreTypeFilter` lists
 * every playlist whatever playlistType asks; `hook` answers first when it returns a Response.
 */
function fakePlex({ stale = [], clearStatus = null, smartOnRead = false, ignoreTypeFilter = false, hook = null } = {}) {
	const calls = [];
	const lists = new Map();
	const staleKeys = new Set(stale);
	let nextId = 9001;
	let nextItem = 1;

	function add(pl, keys) {
		for (const key of keys) if (!staleKeys.has(key)) pl.items.push({ ratingKey: key, playlistItemID: nextItem++ });
	}

	function make({ title, playlistType = 'video', smart = false, addedAt = NOW_S, keys = [] } = {}) {
		const pl = { id: String(nextId++), title, playlistType, smart, addedAt, items: [] };
		add(pl, keys);
		lists.set(pl.id, pl);
		return pl;
	}

	function row(pl, over = {}) {
		return { ratingKey: pl.id, key: `/playlists/${pl.id}/items`, type: 'playlist', title: pl.title, playlistType: pl.playlistType, smart: pl.smart, addedAt: pl.addedAt, leafCount: pl.items.length, ...over };
	}

	function answer(method, u) {
		const q = u.searchParams;
		const path = u.pathname;
		let m;
		if (method === 'GET' && path === '/identity') return json({ MediaContainer: { machineIdentifier: MACHINE, version: '1.43.0' } });
		if (path === '/playlists') {
			if (method === 'GET') {
				const type = q.get('playlistType');
				return page([...lists.values()].filter((pl) => ignoreTypeFilter || !type || pl.playlistType === type).map((pl) => row(pl)), q);
			}
			if (method === 'POST') {
				const keys = uriKeys(q.get('uri'));
				if (!keys) return status(400);
				const pl = make({ title: q.get('title'), playlistType: q.get('type'), smart: q.get('smart') !== '0', keys });
				return json({ MediaContainer: { size: 1, Metadata: [row(pl)] } });
			}
		}
		if ((m = /^\/playlists\/(\d+)$/.exec(path))) {
			const pl = lists.get(m[1]);
			if (!pl) return status(404);
			if (method === 'GET') return json({ MediaContainer: { size: 1, Metadata: [row(pl, smartOnRead ? { smart: true } : {})] } });
			if (method === 'DELETE') {
				lists.delete(m[1]);
				return ok();
			}
		}
		if ((m = /^\/playlists\/(\d+)\/items$/.exec(path))) {
			const pl = lists.get(m[1]);
			if (!pl) return status(404);
			if (method === 'GET') return page(pl.items.map((i) => ({ ratingKey: String(i.ratingKey), playlistItemID: i.playlistItemID, type: 'movie' })), q);
			if (method === 'PUT') {
				const keys = uriKeys(q.get('uri'));
				if (!keys) return status(400);
				add(pl, keys);
				return json({ MediaContainer: { size: 0, leafCountAdded: keys.length } });
			}
			if (method === 'DELETE') {
				if (clearStatus) return status(clearStatus);
				pl.items = [];
				return ok();
			}
		}
		if ((m = /^\/playlists\/(\d+)\/items\/(\d+)$/.exec(path)) && method === 'DELETE') {
			const pl = lists.get(m[1]);
			const at = pl ? pl.items.findIndex((i) => i.playlistItemID === Number(m[2])) : -1;
			if (at < 0) return status(404);
			pl.items.splice(at, 1);
			return ok();
		}
		return method === 'GET' ? json({ MediaContainer: {} }) : status(404);
	}

	async function fetch(url, init = {}) {
		const u = new URL(String(url));
		const method = init.method || 'GET';
		calls.push({ method, url: String(url), path: u.pathname, query: u.searchParams, headers: { ...(init.headers || {}) } });
		if (u.hostname !== 'pms.test') throw new Error(`no network in tests: ${u.hostname}`);
		if (hook) {
			const r = await hook({ method, path: u.pathname, query: u.searchParams, answer: () => answer(method, u) });
			if (r) return r;
		}
		return answer(method, u);
	}

	const contents = (id) => (lists.has(String(id)) ? lists.get(String(id)).items.map((i) => i.ratingKey) : null);
	return { fetch, calls, lists, make, contents };
}

function recordingLogger() {
	const calls = [];
	const text = (a) => (a instanceof Error ? `${a.name}: ${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a));
	const at = (level) => (...args) => calls.push({ level, text: args.map(text).join(' ') });
	return { calls, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error'), warns: () => calls.filter((c) => c.level === 'warn').map((c) => c.text) };
}

function setup(opts = {}, config = {}) {
	const plex = fakePlex(opts);
	const loadConfig = () => ({ hostname: 'pms.test', port: 32400, token: BOT, homeOwnerToken: OWNER, ...config });
	const pms = createPms({ loadConfig, fetchImpl: plex.fetch });
	const logger = recordingLogger();
	const lists = createPlexLists({ pms, logger });
	const clean = (result) => {
		const shown = JSON.stringify(result);
		assert.ok(!shown.includes('OWNER-TOKEN-'), `a result holds the owner token: ${shown}`);
		for (const c of logger.calls) assert.ok(!c.text.includes('OWNER-TOKEN-'), `a log line holds the owner token: ${c.text}`);
		for (const c of plex.calls) {
			assert.strictEqual(new URL(c.url).hostname, 'pms.test');
			assert.ok(!c.url.includes('TOKEN'), `a token in a URL: ${c.url}`);
			for (const v of Object.values(c.headers)) assert.ok(!String(v).includes('BOT-TOKEN-'), `the bot token went out to ${c.path}`);
		}
		return result;
	};
	return {
		plex,
		pms,
		logger,
		lists,
		sync: async (args) => clean(await lists.sync({ slot: SLOT, watch: [], listen: [], have: { watch: null, listen: null }, skip: [], ...args })),
		remove: async (args) => clean(await lists.remove({ slot: SLOT, have: { watch: null, listen: null }, ...args })),
		requests: () => plex.calls.map((c) => `${c.method} ${c.path}`),
		writes: () => plex.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`),
		sent: () => plex.calls.filter((c) => c.method === 'POST' || c.method === 'PUT').map((c) => [c.method, uriKeys(c.query.get('uri'))]),
	};
}

function stored(pl, over = {}) {
	return { id: pl.id, count: pl.items.length, title: pl.title, triedAt: null, ownCheck: false, ...over };
}

function tried(over = {}) {
	return { id: null, count: 0, title: null, triedAt: TRIED, ownCheck: false, ...over };
}

function keep(result) {
	return { id: result.id, count: result.count, title: result.title, triedAt: result.triedAt, ownCheck: result.ownCheck };
}

test('createPlexLists makes no request until sync or remove, and names the playlists after the slot as stored', () => {
	const t = setup();
	assert.deepStrictEqual(t.lists.titles(SLOT), { watch: WATCH, listen: LISTEN });
	assert.deepStrictEqual(t.lists.titles('A `b` <c>'), { watch: 'A `b` <c> Watch', listen: 'A `b` <c> Listen' });
	assert.deepStrictEqual(t.requests(), []);
});

test('a stored playlist that holds the desired keys in order gets no PUT and no DELETE across 3 syncs', async () => {
	const t = setup();
	const pl = t.plex.make({ title: WATCH, keys: [2001, 2002, 2003] });
	for (let i = 0; i < 3; i++) {
		const r = await t.sync({ watch: [2001, 2002, 2003], have: { watch: stored(pl), listen: null } });
		assert.deepStrictEqual(r, { watch: { id: pl.id, count: 3, title: WATCH, triedAt: null, ownCheck: false, error: null, writes: 0 }, listen: EMPTY, skip: [] });
	}
	assert.deepStrictEqual(t.requests(), Array(3).fill([`GET /playlists/${pl.id}`, `GET /playlists/${pl.id}/items`]).flat());
});

test('a create posts type, title, smart=0 and one uri value, with homeOwnerToken alone in X-Plex-Token', async () => {
	const t = setup();
	const r = await t.sync({ watch: [2001, 2002] });
	assert.deepStrictEqual(r, { watch: { id: '9001', count: 2, title: WATCH, triedAt: null, ownCheck: false, error: null, writes: 1 }, listen: EMPTY, skip: [] });
	assert.deepStrictEqual(t.requests(), ['GET /identity', 'POST /playlists', 'GET /playlists/9001', 'GET /playlists/9001/items']);
	const post = t.plex.calls[1];
	assert.deepStrictEqual([...post.query.entries()], [['type', 'video'], ['title', WATCH], ['smart', '0'], ['uri', `server://${MACHINE}/com.plexapp.plugins.library/library/metadata/2001,2002`]]);
	assert.strictEqual(post.url.split('uri=').length, 2, 'one uri value');
	assert.ok(post.url.endsWith('metadata%2F2001%2C2002'), post.url);
	for (const c of t.plex.calls) assert.strictEqual(c.headers['X-Plex-Token'], OWNER);
	assert.deepStrictEqual(t.plex.contents('9001'), [2001, 2002]);
});

test('a Listen create posts type audio under the Listen name', async () => {
	const t = setup();
	const r = await t.sync({ listen: [5001, 5002] });
	assert.deepStrictEqual(r.listen, { id: '9001', count: 2, title: LISTEN, triedAt: null, ownCheck: false, error: null, writes: 1 });
	assert.deepStrictEqual(r.watch, EMPTY);
	const post = t.plex.calls.find((c) => c.method === 'POST');
	assert.deepStrictEqual([post.query.get('type'), post.query.get('title'), post.query.get('smart')], ['audio', LISTEN, '0']);
});

test('230 keys go as one POST of 100 and PUTs of 100 and 30, in order', async () => {
	const t = setup();
	const keys = range(3001, 230);
	const r = await t.sync({ watch: keys });
	assert.deepStrictEqual(t.sent().map(([method, sent]) => [method, sent.length]), [['POST', 100], ['PUT', 100], ['PUT', 30]]);
	assert.deepStrictEqual(t.sent().flatMap(([, sent]) => sent), keys);
	assert.deepStrictEqual([r.watch.count, r.watch.writes, r.watch.error], [230, 3, null]);
	assert.deepStrictEqual(t.plex.contents('9001'), keys);
});

test('1,005 keys give one POST of 100 and nine PUTs of 100, and keys 1,001 to 1,005 are in no request', async () => {
	const t = setup();
	const keys = range(100001, 1005);
	const r = await t.sync({ watch: keys });
	assert.strictEqual(LISTS_MAX, 1000);
	assert.deepStrictEqual(t.sent().map(([method, sent]) => [method, sent.length]), [['POST', 100], ...Array(9).fill(['PUT', 100])]);
	const sent = t.sent().flatMap(([, s]) => s);
	assert.deepStrictEqual(sent, keys.slice(0, 1000));
	for (const key of keys.slice(1000)) assert.ok(!t.plex.calls.some((c) => c.url.includes(String(key))), `${key} went out`);
	assert.deepStrictEqual([r.watch.count, r.watch.error, r.skip], [1000, null, []]);
});

test('a repeated key goes once, at its first place', async () => {
	const t = setup();
	const r = await t.sync({ watch: [2001, 2002, 2001, 2003, 2002, '2003'] });
	assert.deepStrictEqual(t.sent(), [['POST', [2001, 2002, 2003]]]);
	assert.strictEqual(r.watch.count, 3);
});

test('3 and 25 removals are 3 and 25 DELETEs; 26 removals, an addition or a move clear and refill', async () => {
	const all = range(4001, 60);
	const without = (n) => {
		const drop = new Set(all.filter((_, i) => i % 2 === 1).slice(0, n));
		return all.filter((key) => !drop.has(key));
	};
	for (const n of [3, 25]) {
		const t = setup();
		const pl = t.plex.make({ title: WATCH, keys: all });
		const r = await t.sync({ watch: without(n), have: { watch: stored(pl), listen: null } });
		assert.strictEqual(t.writes().length, n);
		assert.ok(t.writes().every((w) => new RegExp(`^DELETE /playlists/${pl.id}/items/\\d+$`).test(w)), t.writes().join());
		assert.deepStrictEqual(t.plex.contents(pl.id), without(n));
		assert.deepStrictEqual([r.watch.count, r.watch.writes, r.watch.error], [60 - n, n, null]);
	}
	const moved = [...all.slice(0, 10), all[11], all[10], ...all.slice(12)];
	for (const desired of [without(26), [...all, 4999], moved]) {
		const t = setup();
		const pl = t.plex.make({ title: WATCH, keys: all });
		const r = await t.sync({ watch: desired, have: { watch: stored(pl), listen: null } });
		assert.deepStrictEqual(t.writes(), [`DELETE /playlists/${pl.id}/items`, `PUT /playlists/${pl.id}/items`]);
		assert.deepStrictEqual(t.sent(), [['PUT', desired]]);
		assert.deepStrictEqual(t.plex.contents(pl.id), desired);
		assert.deepStrictEqual([r.watch.count, r.watch.writes, r.watch.error, r.skip], [desired.length, 2, null, []]);
	}
});

test('an empty list deletes the playlist the bot made and forgets it, as does one whose every key is skipped', async () => {
	const t = setup();
	const w = t.plex.make({ title: WATCH, keys: [2001] });
	const l = t.plex.make({ title: LISTEN, playlistType: 'audio', keys: [5001, 5002] });
	const r = await t.sync({ have: { watch: stored(w), listen: stored(l) } });
	assert.deepStrictEqual(r, { watch: { ...EMPTY, writes: 1 }, listen: { ...EMPTY, writes: 1 }, skip: [] });
	assert.deepStrictEqual(t.requests(), [`GET /playlists/${w.id}`, `DELETE /playlists/${w.id}`, `GET /playlists/${l.id}`, `DELETE /playlists/${l.id}`]);
	assert.strictEqual(t.plex.lists.size, 0);

	const u = setup();
	const s = u.plex.make({ title: WATCH, keys: [2001] });
	const again = await u.sync({ watch: [2999], have: { watch: stored(s), listen: null }, skip: [2999] });
	assert.deepStrictEqual(again, { watch: { ...EMPTY, writes: 1 }, listen: EMPTY, skip: [2999] });
	assert.strictEqual(u.plex.lists.size, 0);
});

test('a renamed, smart or other-type playlist is never written to or deleted: the bot forgets it', async () => {
	for (const over of [{ title: 'Movie Night' }, { smart: true }, { smart: 1 }, { playlistType: 'audio' }]) {
		const t = setup();
		const pl = t.plex.make({ title: WATCH, keys: [2001], ...over });
		const have = { watch: stored(pl, { title: WATCH }), listen: null };
		assert.deepStrictEqual((await t.sync({ watch: [2001, 2002], have })).watch, EMPTY, JSON.stringify(over));
		assert.deepStrictEqual((await t.sync({ watch: [], have })).watch, EMPTY);
		assert.deepStrictEqual(await t.remove({ have }), { watch: 'forgotten', listen: null, error: null });
		assert.deepStrictEqual(t.writes(), []);
		assert.deepStrictEqual(t.requests(), Array(3).fill(`GET /playlists/${pl.id}`));
		assert.deepStrictEqual(t.plex.contents(pl.id), [2001]);
	}
});

test('a playlist Plex shows as the bot\'s keeps one playlist across 5 syncs with one POST', async () => {
	const t = setup();
	let have = { watch: tried(), listen: null };
	for (let i = 0; i < 5; i++) {
		const r = await t.sync({ watch: [2001, 2002, 2003], have });
		assert.deepStrictEqual(r.watch, { id: '9001', count: 3, title: WATCH, triedAt: null, ownCheck: false, error: null, writes: i === 0 ? 1 : 0 });
		have = { watch: keep(r.watch), listen: null };
	}
	assert.strictEqual(t.plex.calls.filter((c) => c.method === 'POST').length, 1);
	assert.deepStrictEqual([...t.plex.lists.keys()], ['9001']);
});

test('a new playlist Plex shows as smart is deleted once, and the list then makes no request while ownCheck is stored', async () => {
	const t = setup({ smartOnRead: true });
	const r = await t.sync({ watch: [2001], have: { watch: tried(), listen: null } });
	assert.deepStrictEqual(r.watch, { id: null, count: 0, title: null, triedAt: null, ownCheck: true, error: 'OWN_CHECK', writes: 2 });
	assert.deepStrictEqual(t.requests(), ['GET /playlists', 'GET /identity', 'POST /playlists', 'GET /playlists/9001', 'DELETE /playlists/9001']);
	assert.strictEqual(t.plex.lists.size, 0);
	const have = { watch: keep(r.watch), listen: null };
	for (let i = 0; i < 4; i++) {
		const again = await t.sync({ watch: [2001], have });
		assert.deepStrictEqual(again.watch, { id: null, count: 0, title: null, triedAt: null, ownCheck: true, error: null, writes: 0 });
		assert.deepStrictEqual((await t.sync({ watch: [], have })).watch, again.watch);
	}
	assert.strictEqual(t.plex.calls.length, 5);
});

test('an adopted playlist that fails the self-check is deleted and answers OWN_CHECK', async () => {
	const t = setup({ smartOnRead: true });
	const lost = t.plex.make({ title: WATCH, keys: [2001] });
	const r = await t.sync({ watch: [2001], have: { watch: tried(), listen: null } });
	assert.deepStrictEqual(r.watch, { id: null, count: 0, title: null, triedAt: null, ownCheck: true, error: 'OWN_CHECK', writes: 1 });
	assert.deepStrictEqual(t.requests(), ['GET /playlists', `GET /playlists/${lost.id}`, `DELETE /playlists/${lost.id}`]);
});

test('a self-check that fails keeps the new id and writes nothing more in that sync', async () => {
	let reads = 0;
	const t = setup({ hook: ({ method, path }) => (method === 'GET' && path === '/playlists/9001' && ++reads === 1 ? status(503) : null) });
	const r = await t.sync({ watch: range(2001, 130), have: { watch: tried(), listen: null } });
	assert.deepStrictEqual(r.watch, { id: '9001', count: 100, title: WATCH, triedAt: null, ownCheck: false, error: 'HTTP_503', writes: 1 });
	assert.deepStrictEqual(t.writes(), ['POST /playlists']);
	const next = await t.sync({ watch: range(2001, 130), have: { watch: keep(r.watch), listen: null } });
	assert.deepStrictEqual([next.watch.id, next.watch.count, next.watch.error], ['9001', 130, null]);
	assert.deepStrictEqual(t.plex.contents('9001'), range(2001, 130));
});

test('remove() answers forgotten with no request for a list with neither an id nor a triedAt', async () => {
	const t = setup();
	const r = await t.remove({ have: { watch: { id: null, count: 0, title: null, triedAt: null, ownCheck: true }, listen: null } });
	assert.deepStrictEqual(r, { watch: 'forgotten', listen: null, error: null });
	assert.deepStrictEqual(await t.remove({ have: null }), { watch: null, listen: null, error: null });
	assert.deepStrictEqual(t.requests(), []);
});

test('a stored id Plex no longer has is forgotten with no POST in that sync', async () => {
	const t = setup();
	const r = await t.sync({ watch: [2001], have: { watch: { id: '777', count: 4, title: WATCH, triedAt: null, ownCheck: false }, listen: null } });
	assert.deepStrictEqual(r.watch, EMPTY);
	assert.deepStrictEqual(t.requests(), ['GET /playlists/777']);
});

test('skipped keys make no request but the two GETs next time, and stay out of every request while a list holds them', async () => {
	const t = setup({ stale: [2999] });
	const first = await t.sync({ watch: [2001, 2999, 2002] });
	assert.deepStrictEqual([first.watch.id, first.watch.count, first.watch.error, first.skip], ['9001', 2, null, [2999]]);
	t.plex.calls.length = 0;
	const second = await t.sync({ watch: [2001, 2999, 2002], have: { watch: keep(first.watch), listen: null }, skip: first.skip });
	assert.deepStrictEqual(t.requests(), ['GET /playlists/9001', 'GET /playlists/9001/items']);
	assert.deepStrictEqual([second.watch.count, second.watch.writes, second.skip], [2, 0, [2999]]);
	let prev = second;
	for (const desired of [[2001, 2999, 2002, 2003], [2003, 2999, 2001]]) {
		const r = await t.sync({ watch: desired, have: { watch: keep(prev.watch), listen: null }, skip: prev.skip });
		assert.deepStrictEqual([r.watch.error, r.skip], [null, [2999]]);
		assert.deepStrictEqual(t.plex.contents('9001'), desired.filter((k) => k !== 2999));
		prev = r;
	}
	assert.ok(t.writes().length > 0);
	assert.ok(!t.plex.calls.some((c) => c.url.includes('2999')), 'a skipped key went out');
	const listen = await t.sync({ watch: [2001], listen: [2999], have: { watch: keep(prev.watch), listen: null }, skip: prev.skip });
	assert.deepStrictEqual([listen.skip, listen.listen], [[2999], EMPTY]);
	const last = await t.sync({ watch: [2001, 2003], have: { watch: keep(listen.watch), listen: null }, skip: listen.skip });
	assert.deepStrictEqual(last.skip, []);
	assert.ok(!t.plex.calls.some((c) => c.url.includes('2999')), 'a skipped key went out');

	const u = setup();
	const pl = u.plex.make({ title: WATCH, keys: [2001, 2999, 2002] });
	const held = await u.sync({ watch: [2001, 2999, 2002], have: { watch: stored(pl), listen: null }, skip: [2999] });
	assert.deepStrictEqual([held.watch.count, held.watch.writes, held.skip], [3, 0, [2999]]);
	assert.deepStrictEqual(u.writes(), [], 'a skipped key Plex holds is left alone');
});

test('a PUT that times out ends the list with TIMEOUT, retries no key on its own and skips nothing', async () => {
	const t = setup({ hook: ({ method }) => {
		if (method === 'PUT') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
		return null;
	} });
	const pl = t.plex.make({ title: WATCH, keys: [2001] });
	const r = await t.sync({ watch: [2001, 2002, 2003], have: { watch: stored(pl), listen: null } });
	assert.deepStrictEqual([r.watch.id, r.watch.error, r.watch.writes, r.skip], [pl.id, 'TIMEOUT', 2, []]);
	assert.deepStrictEqual(t.writes(), [`DELETE /playlists/${pl.id}/items`, `PUT /playlists/${pl.id}/items`]);
});

test('the machine id is read once per instance, and only a non-empty answer is kept', async () => {
	let identities = 0;
	const t = setup({ hook: ({ method, path }) => (method === 'GET' && path === '/identity' && ++identities === 1 ? json({ MediaContainer: { machineIdentifier: '' } }) : null) });
	const first = await t.sync({ watch: [2001] });
	assert.deepStrictEqual(first.watch, { ...EMPTY, error: 'NO_MACHINE_ID' });
	assert.deepStrictEqual(t.writes(), []);
	const second = await t.sync({ watch: [2001], listen: [5001] });
	assert.deepStrictEqual([second.watch.error, second.listen.error, second.watch.id, second.listen.id], [null, null, '9001', '9002']);
	const third = await t.sync({ watch: [2001, 2002], listen: [5001], have: { watch: keep(second.watch), listen: keep(second.listen) } });
	assert.deepStrictEqual([third.watch.error, third.watch.count], [null, 2]);
	assert.strictEqual(t.requests().filter((r) => r === 'GET /identity').length, 2);
	assert.deepStrictEqual(t.sent()[0], ['POST', [2001]]);
	assert.ok(t.plex.calls.filter((c) => c.method !== 'GET').every((c) => c.method === 'DELETE' || uriKeys(c.query.get('uri')) !== null), 'every uri names the machine');
});

test('an item DELETE answered 404 counts as gone', async () => {
	const t = setup({ hook: ({ method, path }) => (method === 'DELETE' && path === '/playlists/9001/items/2' ? status(404) : null) });
	const pl = t.plex.make({ title: WATCH, keys: [2001, 2002, 2003, 2004] });
	const r = await t.sync({ watch: [2001, 2004], have: { watch: stored(pl), listen: null } });
	assert.deepStrictEqual([r.watch.count, r.watch.writes, r.watch.error], [2, 2, null]);
	assert.deepStrictEqual(t.writes(), ['DELETE /playlists/9001/items/2', 'DELETE /playlists/9001/items/3']);
});

test('a Listen failure keeps the Watch result, and a Watch failure leaves Listen its playlist', async () => {
	const failAudio = ({ method, path, query }) => (method === 'POST' && path === '/playlists' && query.get('type') === 'audio' ? status(500) : null);
	const t = setup({ hook: failAudio });
	const r = await t.sync({ watch: [2001], listen: [5001], have: { watch: null, listen: tried() } });
	assert.deepStrictEqual(r.watch, { id: '9001', count: 1, title: WATCH, triedAt: null, ownCheck: false, error: null, writes: 1 });
	assert.deepStrictEqual(r.listen, { ...EMPTY, triedAt: TRIED, error: 'HTTP_500', writes: 1 });

	const failVideo = ({ method, path, query }) => (method === 'POST' && path === '/playlists' && query.get('type') === 'video' ? status(503) : null);
	const u = setup({ hook: failVideo });
	const s = await u.sync({ watch: [2001], listen: [5001], have: { watch: tried(), listen: null } });
	assert.deepStrictEqual(s.watch, { ...EMPTY, triedAt: TRIED, error: 'HTTP_503', writes: 1 });
	assert.deepStrictEqual(s.listen, { id: '9001', count: 1, title: LISTEN, triedAt: null, ownCheck: false, error: null, writes: 1 });
});

test('without homeOwnerToken every list answers NO_OWNER_TOKEN and no request goes out, though token is set', async () => {
	for (const homeOwnerToken of ['', '   ', false]) {
		const t = setup({}, { homeOwnerToken });
		const fresh = await t.sync({ watch: [2001] });
		assert.deepStrictEqual(fresh.watch, { ...EMPTY, error: 'NO_OWNER_TOKEN' }, JSON.stringify(homeOwnerToken));
		const triedOne = await t.sync({ watch: [2001], have: { watch: tried(), listen: null } });
		assert.deepStrictEqual(triedOne.watch, { ...EMPTY, triedAt: TRIED, error: 'NO_OWNER_TOKEN' });
		const have = { watch: { id: '9001', count: 1, title: WATCH, triedAt: null, ownCheck: false }, listen: null };
		const kept = await t.sync({ watch: [2001], have });
		assert.deepStrictEqual(kept.watch, { id: '9001', count: 1, title: WATCH, triedAt: null, ownCheck: false, error: 'NO_OWNER_TOKEN', writes: 0 });
		assert.deepStrictEqual(await t.remove({ have }), { watch: 'kept', listen: null, error: 'NO_OWNER_TOKEN' });
		assert.deepStrictEqual(t.requests(), []);
		assert.deepStrictEqual(t.logger.calls, []);
	}
});

test('remove() deletes only a playlist that passes the ownership check; a renamed one is forgotten, a DELETE answered 503 is kept', async () => {
	const t = setup();
	const w = t.plex.make({ title: WATCH, keys: [2001] });
	const l = t.plex.make({ title: 'Road Trip Mix', playlistType: 'audio', keys: [5001] });
	const r = await t.remove({ have: { watch: stored(w), listen: stored(l, { title: LISTEN }) } });
	assert.deepStrictEqual(r, { watch: 'deleted', listen: 'forgotten', error: null });
	assert.deepStrictEqual(t.writes(), [`DELETE /playlists/${w.id}`]);
	assert.deepStrictEqual([...t.plex.lists.keys()], [l.id]);

	const u = setup({ hook: ({ method, path }) => (method === 'DELETE' && path === '/playlists/9001' ? status(503) : null) });
	const k = u.plex.make({ title: WATCH, keys: [2001] });
	const gone = await u.remove({ have: { watch: stored(k), listen: { id: '404404', count: 1, title: LISTEN, triedAt: null, ownCheck: false } } });
	assert.deepStrictEqual(gone, { watch: 'kept', listen: 'forgotten', error: 'HTTP_503' });
	assert.deepStrictEqual(u.plex.contents(k.id), [2001]);

	const answers = { '/playlists/9001': 404, '/playlists/9002': 500, '/playlists/9003': 503 };
	const v = setup({ hook: ({ method, path }) => (method === 'DELETE' && answers[path] ? status(answers[path]) : null) });
	const a = v.plex.make({ title: WATCH, keys: [2001] });
	const b = v.plex.make({ title: LISTEN, playlistType: 'audio', keys: [5001] });
	const c = v.plex.make({ title: WATCH, keys: [2002] });
	assert.deepStrictEqual(await v.remove({ have: { watch: stored(a), listen: stored(b) } }), { watch: 'forgotten', listen: 'kept', error: 'HTTP_500' });
	assert.deepStrictEqual(await v.remove({ have: { watch: stored(c), listen: stored(b) } }), { watch: 'kept', listen: 'kept', error: 'HTTP_503' });
});

test('a clear answered 405 ends with per-item DELETEs and the PUTs, and only that instance keeps the per-item path', async () => {
	const t = setup({ clearStatus: 405 });
	const pl = t.plex.make({ title: WATCH, keys: [2001, 2002, 2003] });
	const r = await t.sync({ watch: [2003, 2001, 2002], have: { watch: stored(pl), listen: null } });
	assert.deepStrictEqual([r.watch.id, r.watch.count, r.watch.error], [pl.id, 3, null]);
	assert.deepStrictEqual(t.writes(), [
		`DELETE /playlists/${pl.id}/items`,
		`DELETE /playlists/${pl.id}/items/1`, `DELETE /playlists/${pl.id}/items/2`, `DELETE /playlists/${pl.id}/items/3`,
		`PUT /playlists/${pl.id}/items`,
	]);
	assert.deepStrictEqual(t.plex.contents(pl.id), [2003, 2001, 2002]);

	t.plex.calls.length = 0;
	const again = await t.sync({ watch: [2002, 2003, 2001], have: { watch: keep(r.watch), listen: null } });
	assert.strictEqual(again.watch.error, null);
	assert.deepStrictEqual(t.writes(), [
		`DELETE /playlists/${pl.id}/items/4`, `DELETE /playlists/${pl.id}/items/5`, `DELETE /playlists/${pl.id}/items/6`,
		`PUT /playlists/${pl.id}/items`,
	]);
	assert.deepStrictEqual(t.plex.contents(pl.id), [2002, 2003, 2001]);

	t.plex.calls.length = 0;
	const other = createPlexLists({ pms: t.pms, logger: t.logger });
	const fresh = await other.sync({ slot: SLOT, watch: [2001, 2002, 2003], listen: [], have: { watch: keep(again.watch), listen: null }, skip: [] });
	assert.strictEqual(fresh.watch.error, null);
	assert.strictEqual(t.writes()[0], `DELETE /playlists/${pl.id}/items`);
	assert.deepStrictEqual(t.plex.contents(pl.id), [2001, 2002, 2003]);
});

test('a clear answered 404 for a playlist deleted since its items were read forgets it: no item DELETE, no PUT, and the next refill still clears', async () => {
	let armed = true;
	const t = setup({ hook: ({ method, path }) => {
		if (armed && method === 'DELETE' && path === '/playlists/9001/items') {
			armed = false;
			t.plex.lists.delete('9001');
		}
		return null;
	} });
	const pl = t.plex.make({ title: WATCH, keys: range(2001, 30) });
	const r = await t.sync({ watch: range(2001, 30).reverse(), have: { watch: stored(pl), listen: null } });
	assert.deepStrictEqual(r, { watch: { ...EMPTY, writes: 1 }, listen: EMPTY, skip: [] });
	assert.deepStrictEqual(t.requests(), [`GET /playlists/${pl.id}`, `GET /playlists/${pl.id}/items`, 'GET /identity', `DELETE /playlists/${pl.id}/items`, `GET /playlists/${pl.id}`]);

	t.plex.calls.length = 0;
	const next = t.plex.make({ title: WATCH, keys: [2001, 2002, 2003] });
	const again = await t.sync({ watch: [2003, 2001, 2002], have: { watch: stored(next), listen: null } });
	assert.deepStrictEqual([again.watch.id, again.watch.count, again.watch.error], [next.id, 3, null]);
	assert.deepStrictEqual(t.writes(), [`DELETE /playlists/${next.id}/items`, `PUT /playlists/${next.id}/items`]);
	assert.deepStrictEqual(t.plex.contents(next.id), [2003, 2001, 2002]);
});

test('a lost create adopted and then deleted in Plex at the clear forgets its triedAt too, as does a 230-key create deleted in Plex at its first PUT', async () => {
	const t = setup({ hook: ({ method, path }) => {
		if (method === 'DELETE' && path === '/playlists/9001/items') t.plex.lists.delete('9001');
		return null;
	} });
	t.plex.make({ title: WATCH, keys: [2001, 2002, 2003] });
	const r = await t.sync({ watch: [2003, 2001, 2002], have: { watch: tried(), listen: null } });
	assert.deepStrictEqual(r, { watch: { ...EMPTY, writes: 1 }, listen: EMPTY, skip: [] });
	assert.deepStrictEqual(t.requests(), ['GET /playlists', 'GET /playlists/9001', 'GET /playlists/9001/items', 'GET /identity', 'DELETE /playlists/9001/items', 'GET /playlists/9001']);

	const u = setup({ hook: ({ method, path }) => {
		if (method === 'PUT' && path === '/playlists/9001/items') u.plex.lists.delete('9001');
		return null;
	} });
	const s = await u.sync({ watch: range(3001, 230), have: { watch: tried(), listen: null } });
	assert.deepStrictEqual(s, { watch: { ...EMPTY, writes: 2 }, listen: EMPTY, skip: [] });
	assert.deepStrictEqual(u.requests(), ['GET /playlists', 'GET /identity', 'POST /playlists', 'GET /playlists/9001', 'PUT /playlists/9001/items', 'GET /playlists/9001']);
});

test('a clear answered 404 while Plex still has the playlist takes the per-item path after one read; one answered 400 takes it with no read', async () => {
	for (const clearStatus of [404, 400]) {
		const t = setup({ clearStatus });
		const pl = t.plex.make({ title: WATCH, keys: [2001, 2002, 2003] });
		const r = await t.sync({ watch: [2003, 2001, 2002], have: { watch: stored(pl), listen: null } });
		assert.deepStrictEqual([r.watch.id, r.watch.count, r.watch.error], [pl.id, 3, null], `clear answered ${clearStatus}`);
		assert.deepStrictEqual(t.requests(), [
			`GET /playlists/${pl.id}`, `GET /playlists/${pl.id}/items`, 'GET /identity', `DELETE /playlists/${pl.id}/items`,
			...(clearStatus === 404 ? [`GET /playlists/${pl.id}`] : []),
			`DELETE /playlists/${pl.id}/items/1`, `DELETE /playlists/${pl.id}/items/2`, `DELETE /playlists/${pl.id}/items/3`,
			`PUT /playlists/${pl.id}/items`, `GET /playlists/${pl.id}/items`,
		], `clear answered ${clearStatus}`);
		assert.deepStrictEqual(t.plex.contents(pl.id), [2003, 2001, 2002]);
		t.plex.calls.length = 0;
		await t.sync({ watch: [2002, 2003, 2001], have: { watch: keep(r.watch), listen: null } });
		assert.strictEqual(t.writes()[0], `DELETE /playlists/${pl.id}/items/4`, `clear answered ${clearStatus}`);
	}
});

test('a playlist deleted during a refill on a server that refuses the clear costs one item DELETE and one read, then nothing for that list', async () => {
	let deleteAfter = null;
	const t = setup({ clearStatus: 405, hook: ({ method, path, answer }) => {
		if (method !== 'DELETE' || path !== deleteAfter) return null;
		deleteAfter = null;
		const answered = answer();
		t.plex.lists.clear();
		return answered;
	} });
	const pl = t.plex.make({ title: WATCH, keys: range(2001, 30) });
	deleteAfter = `/playlists/${pl.id}/items`;
	const r = await t.sync({ watch: range(2001, 30).reverse(), have: { watch: stored(pl), listen: null } });
	assert.deepStrictEqual(r, { watch: { ...EMPTY, writes: 2 }, listen: EMPTY, skip: [] });
	assert.deepStrictEqual(t.requests(), [
		`GET /playlists/${pl.id}`, `GET /playlists/${pl.id}/items`, 'GET /identity', `DELETE /playlists/${pl.id}/items`,
		`DELETE /playlists/${pl.id}/items/1`, `GET /playlists/${pl.id}`,
	]);

	t.plex.calls.length = 0;
	const next = t.plex.make({ title: WATCH, keys: range(2001, 30) });
	const items = next.items.map((i) => i.playlistItemID);
	deleteAfter = `/playlists/${next.id}/items/${items[2]}`;
	const again = await t.sync({ watch: range(2001, 30).reverse(), have: { watch: stored(next), listen: null } });
	assert.deepStrictEqual(again, { watch: { ...EMPTY, writes: 4 }, listen: EMPTY, skip: [] });
	assert.deepStrictEqual(t.requests(), [
		`GET /playlists/${next.id}`, `GET /playlists/${next.id}/items`,
		...items.slice(0, 4).map((item) => `DELETE /playlists/${next.id}/items/${item}`), `GET /playlists/${next.id}`,
	]);
});

test('on the per-item path only the first item DELETE answered 404 reads the playlist: still there, the refill goes on; a read that fails ends the list with its code', async () => {
	const t = setup({ clearStatus: 405, hook: ({ method, path }) => {
		if (method === 'DELETE' && path === '/playlists/9001/items/1') {
			const pl = t.plex.lists.get('9001');
			pl.items = pl.items.filter((i) => i.playlistItemID !== 2 && i.playlistItemID !== 3);
		}
		return null;
	} });
	const pl = t.plex.make({ title: WATCH, keys: [2001, 2002, 2003, 2004] });
	const r = await t.sync({ watch: [2004, 2003, 2002, 2001], have: { watch: stored(pl), listen: null } });
	assert.deepStrictEqual([r.watch.id, r.watch.count, r.watch.error, r.watch.writes, r.skip], [pl.id, 4, null, 6, []]);
	assert.deepStrictEqual(t.requests(), [
		`GET /playlists/${pl.id}`, `GET /playlists/${pl.id}/items`, 'GET /identity', `DELETE /playlists/${pl.id}/items`,
		`DELETE /playlists/${pl.id}/items/1`, `DELETE /playlists/${pl.id}/items/2`, `GET /playlists/${pl.id}`,
		`DELETE /playlists/${pl.id}/items/3`, `DELETE /playlists/${pl.id}/items/4`,
		`PUT /playlists/${pl.id}/items`, `GET /playlists/${pl.id}/items`,
	]);
	assert.deepStrictEqual(t.plex.contents(pl.id), [2004, 2003, 2002, 2001]);

	let reads = 0;
	const u = setup({ clearStatus: 405, hook: ({ method, path }) => {
		if (method === 'DELETE' && path === '/playlists/9001/items/1') return status(404);
		return method === 'GET' && path === '/playlists/9001' && ++reads === 2 ? status(503) : null;
	} });
	const failing = u.plex.make({ title: WATCH, keys: [2001, 2002, 2003, 2004] });
	const s = await u.sync({ watch: [2004, 2003, 2002, 2001], have: { watch: stored(failing), listen: null } });
	assert.deepStrictEqual([s.watch.id, s.watch.error, s.watch.writes, s.skip], [failing.id, 'HTTP_503', 2, []]);
	assert.deepStrictEqual(u.requests().slice(-3), [`DELETE /playlists/${failing.id}/items`, `DELETE /playlists/${failing.id}/items/1`, `GET /playlists/${failing.id}`]);
});

test('a key the read-back lacks after a 200 goes to skip; a chunk answered 400 is retried key by key and only the failing key is skipped', async () => {
	const t = setup({ stale: [2105] });
	const keys = range(2001, 110);
	const r = await t.sync({ watch: keys });
	assert.deepStrictEqual(t.sent().map(([method, sent]) => [method, sent.length]), [['POST', 100], ['PUT', 10]]);
	assert.deepStrictEqual([r.watch.count, r.watch.error, r.skip], [109, null, [2105]]);

	const bad = ({ method, path, query }) => (method === 'PUT' && path === '/playlists/9001/items' && uriKeys(query.get('uri')).includes(2998) ? status(400) : null);
	const u = setup({ hook: bad });
	const pl = u.plex.make({ title: WATCH, keys: [2001] });
	const s = await u.sync({ watch: [2001, 2002, 2998, 2003], have: { watch: stored(pl), listen: null }, skip: [7777] });
	assert.deepStrictEqual(u.sent(), [['PUT', [2001, 2002, 2998, 2003]], ['PUT', [2001]], ['PUT', [2002]], ['PUT', [2998]], ['PUT', [2003]]]);
	assert.deepStrictEqual(u.plex.contents(pl.id), [2001, 2002, 2003]);
	assert.deepStrictEqual([s.watch.count, s.watch.writes, s.watch.error, s.skip], [3, 6, null, [2998]]);
});

test('a PUT chunk answered 409, 413 or 422 sends its keys one at a time', async () => {
	for (const code of [409, 413, 422]) {
		const t = setup({ hook: ({ method, query }) => (method === 'PUT' && uriKeys(query.get('uri')).length > 1 ? status(code) : null) });
		const pl = t.plex.make({ title: WATCH, keys: [2001] });
		const r = await t.sync({ watch: [2002, 2001, 2003], have: { watch: stored(pl), listen: null } });
		assert.deepStrictEqual(t.sent(), [['PUT', [2002, 2001, 2003]], ['PUT', [2002]], ['PUT', [2001]], ['PUT', [2003]]], String(code));
		assert.deepStrictEqual([r.watch.count, r.watch.error, r.skip], [3, null, []], String(code));
		assert.deepStrictEqual(t.plex.contents(pl.id), [2002, 2001, 2003], String(code));
	}
});

test('a PUT chunk answered 401 or 403 ends the list with that code: no key goes alone and nothing is read back', async () => {
	for (const code of [401, 403]) {
		const t = setup({ hook: ({ method }) => (method === 'PUT' ? status(code) : null) });
		const pl = t.plex.make({ title: WATCH, keys: [2001] });
		const r = await t.sync({ watch: [2002, 2001, 2003], have: { watch: stored(pl), listen: null } });
		assert.deepStrictEqual([r.watch.id, r.watch.count, r.watch.error, r.watch.writes, r.skip], [pl.id, 0, `HTTP_${code}`, 2, []], String(code));
		assert.deepStrictEqual(t.requests().slice(-2), [`DELETE /playlists/${pl.id}/items`, `PUT /playlists/${pl.id}/items`], String(code));
	}
});

test('a PUT chunk answered 5xx, unreachable or timed out ends the list with its code, sends no key alone and skips nothing; the next sync tries again', async () => {
	const unreachable = () => { throw new TypeError('fetch failed'); };
	const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
	const bodyTimeout = () => new Response(new ReadableStream({ start(controller) { controller.error(timeout); } }), { status: 200 });
	for (const [code, answerPut] of [['HTTP_500', () => status(500)], ['HTTP_503', () => status(503)], ['UNREACHABLE', unreachable], ['TIMEOUT', bodyTimeout]]) {
		let fail = true;
		const t = setup({ hook: ({ method }) => (method === 'PUT' && fail ? answerPut() : null) });
		const pl = t.plex.make({ title: WATCH, keys: [2001] });
		const r = await t.sync({ watch: [2002, 2001, 2003], have: { watch: stored(pl), listen: null } });
		assert.deepStrictEqual([r.watch.id, r.watch.error, r.watch.writes, r.skip], [pl.id, code, 2, []], code);
		assert.deepStrictEqual(t.requests().slice(-2), [`DELETE /playlists/${pl.id}/items`, `PUT /playlists/${pl.id}/items`], code);
		fail = false;
		const next = await t.sync({ watch: [2002, 2001, 2003], have: { watch: keep(r.watch), listen: null }, skip: r.skip });
		assert.deepStrictEqual([next.watch.error, next.skip], [null, []], code);
		assert.deepStrictEqual(t.plex.contents(pl.id), [2002, 2001, 2003], code);
	}
});

test('a PUT chunk answered 404 reads the playlist once: gone, the list forgets it; still there, the list ends with HTTP_404', async () => {
	const t = setup({ hook: ({ method }) => {
		if (method === 'PUT') t.plex.lists.clear();
		return null;
	} });
	const pl = t.plex.make({ title: WATCH, keys: [2001] });
	const r = await t.sync({ watch: [2002, 2001, 2003], have: { watch: stored(pl), listen: null } });
	assert.deepStrictEqual(r, { watch: { ...EMPTY, writes: 2 }, listen: EMPTY, skip: [] });
	assert.deepStrictEqual(t.requests().slice(-3), [`DELETE /playlists/${pl.id}/items`, `PUT /playlists/${pl.id}/items`, `GET /playlists/${pl.id}`]);

	const u = setup({ hook: ({ method }) => (method === 'PUT' ? status(404) : null) });
	const kept = u.plex.make({ title: WATCH, keys: [2001] });
	const s = await u.sync({ watch: [2002, 2001, 2003], have: { watch: stored(kept), listen: null } });
	assert.deepStrictEqual([s.watch.id, s.watch.count, s.watch.error, s.watch.writes, s.skip], [kept.id, 0, 'HTTP_404', 2, []]);
	assert.deepStrictEqual(u.requests().slice(-3), [`DELETE /playlists/${kept.id}/items`, `PUT /playlists/${kept.id}/items`, `GET /playlists/${kept.id}`]);
});

test('a removal landing in the PUTs of a 1,000-key create or refill costs one PUT and one read once the playlist is gone', async () => {
	let removal = null;
	const t = setup({ hook: async ({ method }) => {
		if (method === 'PUT' && !removal) removal = await t.lists.remove({ slot: SLOT, have: { watch: tried(), listen: null } });
		return null;
	} });
	const r = await t.sync({ watch: range(1, 1000), have: { watch: tried(), listen: null } });
	assert.deepStrictEqual(removal, { watch: 'deleted', listen: null, error: null });
	assert.deepStrictEqual(r, { watch: { ...EMPTY, writes: 2 }, listen: EMPTY, skip: [] });
	assert.deepStrictEqual(t.requests(), ['GET /playlists', 'GET /identity', 'POST /playlists', 'GET /playlists/9001', 'PUT /playlists/9001/items', 'GET /playlists', 'DELETE /playlists/9001', 'GET /playlists/9001']);
	assert.strictEqual(t.plex.lists.size, 0);

	let fired = false;
	const u = setup({ hook: async ({ method }) => {
		if (method === 'PUT' && !fired) {
			fired = true;
			await u.lists.remove({ slot: SLOT, have: { watch: stored(big), listen: null } });
		}
		return null;
	} });
	const big = u.plex.make({ title: WATCH, keys: range(1, 1000) });
	const s = await u.sync({ watch: [5000, ...range(1, 999)], have: { watch: stored(big), listen: null } });
	assert.deepStrictEqual(s, { watch: { ...EMPTY, writes: 2 }, listen: EMPTY, skip: [] });
	const requests = u.requests();
	assert.deepStrictEqual(requests.slice(requests.indexOf(`DELETE /playlists/${big.id}/items`)), [
		`DELETE /playlists/${big.id}/items`, `PUT /playlists/${big.id}/items`, `GET /playlists/${big.id}`, `DELETE /playlists/${big.id}`, `GET /playlists/${big.id}`,
	]);
});

test('a key whose own PUT gets a 4xx goes to skip; a 5xx or a timeout there ends the list with its code, sends no later key and skips nothing', async () => {
	const timedOut = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
	const timeout = () => { throw timedOut(); };
	const bodyTimeout = () => new Response(new ReadableStream({ start(controller) { controller.error(timedOut()); } }), { status: 200 });
	const run = async (single) => {
		const t = setup({ hook: ({ method, query }) => {
			if (method !== 'PUT') return null;
			const keys = uriKeys(query.get('uri'));
			if (keys.length > 1) return status(400);
			return keys[0] === 2998 ? single() : null;
		} });
		const pl = t.plex.make({ title: WATCH, keys: [2001] });
		const r = await t.sync({ watch: [2001, 2002, 2998, 2003], have: { watch: stored(pl), listen: null } });
		return { t, pl, r };
	};
	for (const code of [403, 404, 422]) {
		const { t, pl, r } = await run(() => status(code));
		assert.deepStrictEqual(t.sent(), [['PUT', [2001, 2002, 2998, 2003]], ['PUT', [2001]], ['PUT', [2002]], ['PUT', [2998]], ['PUT', [2003]]], String(code));
		assert.deepStrictEqual([r.watch.count, r.watch.error, r.skip], [3, null, [2998]], String(code));
		assert.deepStrictEqual(t.plex.contents(pl.id), [2001, 2002, 2003], String(code));
	}
	for (const [code, single] of [['HTTP_500', () => status(500)], ['HTTP_503', () => status(503)], ['TIMEOUT', timeout], ['TIMEOUT', bodyTimeout]]) {
		const { t, pl, r } = await run(single);
		assert.deepStrictEqual(t.sent(), [['PUT', [2001, 2002, 2998, 2003]], ['PUT', [2001]], ['PUT', [2002]], ['PUT', [2998]]], code);
		assert.deepStrictEqual([r.watch.id, r.watch.count, r.watch.error, r.skip], [pl.id, 2, code, []], code);
		assert.strictEqual(t.requests().slice(-1)[0], `PUT /playlists/${pl.id}/items`, code);
	}
});

test('the first 5 keys of a chunk all refused alone end the list with that code and skip none; fewer keys, or one taken among the first 5, skip the refused', async () => {
	const refused = ({ method }) => (method === 'PUT' ? status(400) : null);
	const t = setup({ hook: refused });
	const pl = t.plex.make({ title: WATCH, keys: [2001] });
	const desired = range(3001, 8);
	const r = await t.sync({ watch: desired, have: { watch: stored(pl), listen: null } });
	assert.deepStrictEqual(t.sent(), [['PUT', desired], ...desired.slice(0, 5).map((key) => ['PUT', [key]])]);
	assert.deepStrictEqual([r.watch.id, r.watch.error, r.watch.writes, r.skip], [pl.id, 'HTTP_400', 7, []]);
	assert.strictEqual(t.requests().slice(-1)[0], `PUT /playlists/${pl.id}/items`);

	const u = setup({ hook: refused });
	const few = u.plex.make({ title: WATCH, keys: [2001] });
	const s = await u.sync({ watch: [3001, 3002, 3003, 3004], have: { watch: stored(few), listen: null } });
	assert.strictEqual(u.sent().length, 5);
	assert.deepStrictEqual([s.watch.error, s.watch.count, s.skip], [null, 0, [3001, 3002, 3003, 3004]]);

	const v = setup({ hook: ({ method, query }) => {
		if (method !== 'PUT') return null;
		const keys = uriKeys(query.get('uri'));
		return keys.length > 1 || keys[0] !== 3001 ? status(400) : null;
	} });
	const one = v.plex.make({ title: WATCH, keys: [2001] });
	const mixed = await v.sync({ watch: range(3001, 7), have: { watch: stored(one), listen: null } });
	assert.strictEqual(v.sent().length, 8);
	assert.deepStrictEqual([mixed.watch.error, mixed.watch.count, mixed.skip], [null, 1, range(3002, 6)]);
});

test('a create lost to a timeout keeps triedAt, and the next sync adopts what Plex made with one listing read and no POST', async () => {
	for (const lose of ['timeout', 'empty 200']) {
		let first = true;
		const hook = async ({ method, path, answer }) => {
			if (method !== 'POST' || path !== '/playlists' || !first) return null;
			first = false;
			await answer();
			if (lose === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
			return ok();
		};
		const t = setup({ hook });
		const r = await t.sync({ watch: [2001, 2002], have: { watch: tried(), listen: null } });
		assert.deepStrictEqual(r.watch, { ...EMPTY, triedAt: TRIED, error: lose === 'timeout' ? 'TIMEOUT' : 'NO_ID', writes: 1 });
		assert.deepStrictEqual([...t.plex.lists.keys()], ['9001']);
		t.plex.calls.length = 0;
		const next = await t.sync({ watch: [2001, 2002], have: { watch: keep(r.watch), listen: null } });
		assert.deepStrictEqual(next.watch, { id: '9001', count: 2, title: WATCH, triedAt: null, ownCheck: false, error: null, writes: 0 });
		assert.deepStrictEqual(t.requests(), ['GET /playlists', 'GET /playlists/9001', 'GET /playlists/9001/items']);
		assert.deepStrictEqual(Object.fromEntries(t.plex.calls[0].query), { playlistType: 'video', 'X-Plex-Container-Start': '0', 'X-Plex-Container-Size': '300' });
	}
});

test('the adoption window opens ADOPT_SLACK_MS before triedAt: Plex keeps addedAt in whole seconds, on its own clock', async () => {
	assert.strictEqual(ADOPT_SLACK_MS, 5000);
	for (const [late, adopted] of [[999, true], [5000, true], [5001, false]]) {
		const t = setup();
		const lost = t.plex.make({ title: WATCH, keys: [2001] });
		const r = await t.sync({ watch: [2001], have: { watch: tried({ triedAt: NOW_S * 1000 + late }), listen: null } });
		assert.strictEqual(r.watch.id, adopted ? lost.id : '9002', `addedAt ${late} ms before triedAt`);
		assert.strictEqual(t.plex.calls.filter((c) => c.method === 'POST').length, adopted ? 0 : 1);
	}
});

test('two playlists that pass the adoption filter give ADOPT_SEVERAL and no POST; a failed listing read gives no POST', async () => {
	const t = setup();
	t.plex.make({ title: WATCH, keys: [2001] });
	t.plex.make({ title: WATCH, keys: [2002] });
	const r = await t.sync({ watch: [2001], have: { watch: tried(), listen: null } });
	assert.deepStrictEqual(r.watch, { ...EMPTY, triedAt: TRIED, error: 'ADOPT_SEVERAL' });
	assert.deepStrictEqual(t.requests(), ['GET /playlists']);

	const u = setup({ hook: ({ method, path }) => (method === 'GET' && path === '/playlists' ? status(500) : null) });
	const s = await u.sync({ watch: [2001], have: { watch: tried(), listen: null } });
	assert.deepStrictEqual(s.watch, { ...EMPTY, triedAt: TRIED, error: 'HTTP_500' });
	assert.deepStrictEqual(u.writes(), []);
});

test('remove() of a list with only triedAt deletes every playlist that passes the adoption filter, and so does an empty plan', async () => {
	const t = setup();
	const a = t.plex.make({ title: WATCH, keys: [2001] });
	const b = t.plex.make({ title: WATCH, keys: [2002] });
	const old = t.plex.make({ title: WATCH, keys: [2003], addedAt: NOW_S - 3600 });
	const mine = t.plex.make({ title: 'Other Watch', keys: [2004] });
	const r = await t.remove({ have: { watch: tried(), listen: null } });
	assert.deepStrictEqual(r, { watch: 'deleted', listen: null, error: null });
	assert.deepStrictEqual(t.writes(), [`DELETE /playlists/${a.id}`, `DELETE /playlists/${b.id}`]);
	assert.deepStrictEqual([...t.plex.lists.keys()], [old.id, mine.id]);
	assert.deepStrictEqual(await t.remove({ have: { watch: tried(), listen: null } }), { watch: 'forgotten', listen: null, error: null });

	const u = setup();
	u.plex.make({ title: WATCH, keys: [2001] });
	u.plex.make({ title: WATCH, keys: [2002] });
	const s = await u.sync({ watch: [], have: { watch: tried(), listen: null } });
	assert.deepStrictEqual(s.watch, { ...EMPTY, writes: 2 });
	assert.strictEqual(u.plex.lists.size, 0);

	const v = setup({ hook: ({ method, path }) => (method === 'DELETE' && path === '/playlists/9001' ? status(503) : null) });
	v.plex.make({ title: WATCH, keys: [2001] });
	v.plex.make({ title: WATCH, keys: [2002] });
	assert.deepStrictEqual(await v.remove({ have: { watch: tried(), listen: null } }), { watch: 'kept', listen: null, error: 'HTTP_503' });
	assert.deepStrictEqual(v.writes(), ['DELETE /playlists/9001', 'DELETE /playlists/9002']);
	assert.deepStrictEqual([...v.plex.lists.keys()], ['9001']);
});

test('with triedAt set, an older, a smart or an audio same-titled playlist is not adopted: the sync makes its own', async () => {
	const cases = [
		{ name: 'added an hour before triedAt', make: { addedAt: NOW_S - 3600 } },
		{ name: 'smart', make: { smart: true } },
		{ name: 'audio, listed for video', make: { playlistType: 'audio' }, opts: { ignoreTypeFilter: true } },
	];
	for (const c of cases) {
		const t = setup(c.opts);
		const old = t.plex.make({ title: WATCH, keys: [2001], ...c.make });
		const r = await t.sync({ watch: [2001, 2002], have: { watch: tried(), listen: null } });
		assert.deepStrictEqual(r.watch, { id: '9002', count: 2, title: WATCH, triedAt: null, ownCheck: false, error: null, writes: 1 }, c.name);
		assert.deepStrictEqual(t.requests(), ['GET /playlists', 'GET /identity', 'POST /playlists', 'GET /playlists/9002', 'GET /playlists/9002/items'], c.name);
		assert.deepStrictEqual(t.plex.contents(old.id), [2001]);
	}
});

test('a playlist id another binding stores, as a string or a number, is never adopted, nor deleted by a removal or an empty plan with only triedAt', async () => {
	const t = setup();
	const theirs = t.plex.make({ title: WATCH, keys: [2001, 2002, 2003] });
	const r = await t.sync({ watch: [2001, 2003], have: { watch: tried(), listen: null }, others: [theirs.id] });
	assert.deepStrictEqual(r.watch, { id: '9002', count: 2, title: WATCH, triedAt: null, ownCheck: false, error: null, writes: 1 });
	assert.deepStrictEqual(t.plex.contents(theirs.id), [2001, 2002, 2003]);

	const u = setup();
	const lost = u.plex.make({ title: WATCH, keys: [2001] });
	const other = u.plex.make({ title: WATCH, keys: [2002] });
	const adopted = await u.sync({ watch: [2001], have: { watch: tried(), listen: null }, others: new Set([other.id]) });
	assert.deepStrictEqual([adopted.watch.id, adopted.watch.error], [lost.id, null]);
	assert.deepStrictEqual(u.writes(), []);
	assert.deepStrictEqual(u.plex.contents(other.id), [2002]);

	const v = setup();
	const mine = v.plex.make({ title: WATCH, keys: [2001] });
	const kept = v.plex.make({ title: WATCH, keys: [2002] });
	assert.deepStrictEqual(await v.remove({ have: { watch: tried(), listen: null }, others: [kept.id] }), { watch: 'deleted', listen: null, error: null });
	assert.deepStrictEqual(await v.remove({ have: { watch: tried(), listen: null }, others: [kept.id] }), { watch: 'forgotten', listen: null, error: null });
	assert.deepStrictEqual((await v.sync({ watch: [], have: { watch: tried(), listen: null }, others: [kept.id] })).watch, EMPTY);
	assert.deepStrictEqual(v.writes(), [`DELETE /playlists/${mine.id}`]);
	assert.deepStrictEqual(v.plex.contents(kept.id), [2002]);

	const w = setup();
	const plain = w.plex.make({ title: WATCH, keys: [2001] });
	const none = await w.sync({ watch: [2001], have: { watch: tried(), listen: null }, others: null });
	assert.strictEqual(none.watch.id, plain.id);

	const x = setup();
	const numbered = x.plex.make({ title: WATCH, keys: [2001] });
	const byNumber = await x.sync({ watch: [2001, 2002], have: { watch: tried(), listen: null }, others: [Number(numbered.id), 'x', null, -1] });
	assert.deepStrictEqual([byNumber.watch.id, x.plex.contents(numbered.id)], ['9002', [2001]]);
});

test('a throw that is not a PmsError gives ERROR and one warning per call', async () => {
	const plex = fakePlex();
	const pms = createPms({ loadConfig: () => { throw new TypeError('config/plex.js could not be read'); }, fetchImpl: plex.fetch });
	const logger = recordingLogger();
	const lists = createPlexLists({ pms, logger });
	const have = { watch: tried(), listen: { id: '9001', count: 1, title: LISTEN, triedAt: null, ownCheck: false } };
	const r = await lists.sync({ slot: SLOT, watch: [2001], listen: [5001], have, skip: [] });
	assert.deepStrictEqual(r.watch, { ...EMPTY, triedAt: TRIED, error: 'ERROR' });
	assert.deepStrictEqual(r.listen, { id: '9001', count: 1, title: LISTEN, triedAt: null, ownCheck: false, error: 'ERROR', writes: 0 });
	assert.strictEqual(logger.warns().length, 1);
	assert.match(logger.warns()[0], /^Plex Media: updating the Plex playlists of ZackPlex failed: TypeError: config\/plex\.js could not be read/);
	assert.deepStrictEqual(await lists.remove({ slot: SLOT, have }), { watch: 'kept', listen: 'kept', error: 'ERROR' });
	assert.strictEqual(logger.warns().length, 2);
	assert.match(logger.warns()[1], /^Plex Media: deleting the Plex playlists of ZackPlex failed: TypeError/);
	assert.deepStrictEqual(plex.calls, []);
});

test('the merge gate\'s recording PMS (9.3) gets one POST of the Watch list and gives the id 9001', async () => {
	const calls = [];
	const fetchImpl = async (url, init = {}) => {
		const u = new URL(String(url));
		const method = init.method || 'GET';
		calls.push({ method, url: String(url), path: u.pathname, query: u.searchParams, headers: { ...(init.headers || {}) } });
		if (u.hostname !== 'pms.test') throw new Error(`no network in tests: ${u.hostname}`);
		const route = `${method} ${u.pathname}`;
		if (route === 'GET /identity') return json({ MediaContainer: { machineIdentifier: MACHINE } });
		if (route === 'POST /playlists') return json({ MediaContainer: { Metadata: [{ ratingKey: '9001' }] } });
		if (route === 'PUT /playlists/9001/items') return json({});
		if (route === 'GET /playlists/9001') return json({ MediaContainer: { Metadata: [{ ratingKey: '9001', title: WATCH, playlistType: 'video', smart: false }] } });
		if (route === 'GET /playlists/9001/items') return json({ MediaContainer: { Metadata: [2001, 2002, 2003].map((k, i) => ({ ratingKey: String(k), playlistItemID: i + 1 })) } });
		if (method === 'GET') return json({ MediaContainer: {} });
		throw new Error(`no route for ${route}`);
	};
	const pms = createPms({ loadConfig: () => ({ hostname: 'pms.test', port: 32400, token: BOT, homeOwnerToken: OWNER }), fetchImpl });
	const logger = recordingLogger();
	const r = await createPlexLists({ pms, logger }).sync({ slot: SLOT, watch: [2001, 2002, 2003], listen: [], have: { watch: tried(), listen: null }, skip: [] });
	assert.deepStrictEqual(r, { watch: { id: '9001', count: 3, title: WATCH, triedAt: null, ownCheck: false, error: null, writes: 1 }, listen: EMPTY, skip: [] });
	const posts = calls.filter((c) => c.method === 'POST' && c.path === '/playlists');
	assert.strictEqual(posts.length, 1);
	assert.deepStrictEqual([posts[0].query.get('type'), posts[0].query.get('smart'), posts[0].headers['X-Plex-Token']], ['video', '0', OWNER]);
	assert.ok(posts[0].query.get('uri').startsWith(`server://${MACHINE}/`));
	assert.ok(calls.every((c) => new URL(c.url).hostname === 'pms.test'));
	assert.ok(calls.every((c) => Object.values(c.headers).every((v) => !String(v).includes('BOT-TOKEN-'))));
	assert.ok(!JSON.stringify(r).includes('OWNER-TOKEN-') && logger.calls.length === 0);
});

test('a failure whose own text carries the owner token reaches neither a result nor the log', async () => {
	const leak = () => { throw Object.assign(new Error(`socket hang up after X-Plex-Token: ${OWNER}`), { cause: { code: 'ECONNRESET', message: OWNER } }); };
	const t = setup({ hook: ({ method }) => (method === 'POST' ? leak() : null) });
	const r = await t.sync({ watch: [2001], listen: [5001] });
	assert.deepStrictEqual([r.watch.error, r.listen.error], ['UNREACHABLE', 'UNREACHABLE']);
	assert.deepStrictEqual(t.logger.calls, []);
});
