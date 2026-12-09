// helpers/apMediaPlex.js: Plex access for the Plex Media world: URL and header building, the owner
// token, paging, history and the other reads, metadata caching, error text, the owner-token writes
// of the Plex Media playlists, and the owner-token player commands (Companion and terminate).
//
// The token this module sends is the server owner's. A token in a URL, a log line or an error
// message reaches log files and Discord replies, so every failure path here is checked for the
// token string, including a fetch whose own error message carries it.
//
// Harness: createPms with an injected loadConfig and a recording fake fetch answering with real
// Response objects. Nothing touches the network. The owner-token tests point createPms at
// pms.test, and their fetch throws for any other host.

const test = require('node:test');
const assert = require('node:assert');
const { createPms, PmsError, MARKER_RECHECK_MS, _internal } = require('../helpers/apMediaPlex.js');

const OWNER = 'OWNER-TOKEN-abcdef123456';
const BOT = 'BOT-TOKEN-zyxwvu987654';

function config(over = {}) {
	return () => ({ hostname: 'localhost', port: '32400', https: false, token: BOT, homeOwnerToken: OWNER, ...over });
}

function json(body, status = 200) {
	return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function fakeFetch(handler) {
	const calls = [];
	const fn = async (url, init) => {
		calls.push({ url: String(url), init });
		return handler(new URL(String(url)), init, calls.length);
	};
	fn.calls = calls;
	return fn;
}

function noToken(err) {
	for (const text of [err.message, String(err.stack), JSON.stringify(err)]) {
		assert.ok(!text.includes(OWNER) && !text.includes(BOT), `a token leaked into: ${text}`);
	}
}

test('get builds the URL from config, sends the owner token only as a header and asks for JSON', async () => {
	const fetch = fakeFetch(() => json({ MediaContainer: { size: 0, friendlyName: 'pms' } }));
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch });
	const mc = await pms.get('/library/sections', { type: 1 });
	assert.deepStrictEqual(mc, { size: 0, friendlyName: 'pms' });
	const { url, init } = fetch.calls[0];
	assert.strictEqual(url, 'http://localhost:32400/library/sections?type=1');
	assert.ok(!url.includes(OWNER) && !url.includes('X-Plex-Token'));
	assert.strictEqual(init.method, 'GET');
	assert.strictEqual(init.headers['X-Plex-Token'], OWNER);
	assert.strictEqual(init.headers.Accept, 'application/json');
	assert.ok(init.signal instanceof AbortSignal);
});

test('without homeOwnerToken the plain token is used; https and the port come from config', async () => {
	const fetch = fakeFetch(() => json({ MediaContainer: {} }));
	const pms = createPms({ loadConfig: config({ homeOwnerToken: '', https: true, port: 443, hostname: 'plex.lan' }), fetchImpl: fetch });
	await pms.get('/identity');
	assert.strictEqual(fetch.calls[0].url, 'https://plex.lan:443/identity');
	assert.strictEqual(fetch.calls[0].init.headers['X-Plex-Token'], BOT);
});

test('config is read on every request, never at require time', async () => {
	let reads = 0;
	const fetch = fakeFetch(() => json({ MediaContainer: {} }));
	const pms = createPms({ loadConfig: () => { reads += 1; return config()(); }, fetchImpl: fetch });
	assert.strictEqual(reads, 0);
	await pms.get('/identity');
	await pms.get('/identity');
	assert.strictEqual(reads, 2);
});

test('no token in config fails before any request, without a token in the text', async () => {
	const fetch = fakeFetch(() => json({}));
	const pms = createPms({ loadConfig: config({ token: '', homeOwnerToken: '' }), fetchImpl: fetch });
	await assert.rejects(pms.get('/identity'), (err) => err instanceof PmsError && err.code === 'NO_TOKEN' && /config\/plex\.js/.test(err.message));
	assert.strictEqual(fetch.calls.length, 0);
});

test('401 and 403 say the owner token is needed and never carry the token', async () => {
	for (const status of [401, 403]) {
		const pms = createPms({ loadConfig: config(), fetchImpl: fakeFetch(() => new Response('denied', { status })) });
		const err = await pms.get('/status/sessions/history/all', { accountID: 5 }).then(() => null, (e) => e);
		assert.ok(err instanceof PmsError);
		assert.strictEqual(err.status, status);
		assert.match(err.message, /homeOwnerToken/);
		assert.match(err.message, /\/status\/sessions\/history\/all/);
		assert.ok(!err.message.includes('accountID'), 'the query is left out of the message');
		noToken(err);
	}
});

test('other statuses name the status and path only', async () => {
	const pms = createPms({ loadConfig: config(), fetchImpl: fakeFetch(() => new Response('boom', { status: 500 })) });
	const err = await pms.get('/library/sections').then(() => null, (e) => e);
	assert.strictEqual(err.status, 500);
	assert.strictEqual(err.message, 'Plex answered HTTP 500 for /library/sections.');
	noToken(err);
});

test('a failing fetch whose own message carries the token never leaks it', async () => {
	const fetch = fakeFetch(() => {
		const err = new Error(`connect ECONNREFUSED 127.0.0.1:32400 while sending X-Plex-Token: ${OWNER}`);
		err.cause = { code: 'ECONNREFUSED', message: OWNER };
		throw err;
	});
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch });
	const err = await pms.sessions().then(() => null, (e) => e);
	assert.ok(err instanceof PmsError);
	assert.strictEqual(err.code, 'UNREACHABLE');
	assert.match(err.message, /ECONNREFUSED/);
	assert.match(err.message, /localhost:32400/);
	noToken(err);
	assert.strictEqual(err.cause, undefined, 'the raw error is not attached');
});

test('a server that never answers times out with a clear message', async () => {
	const fetch = fakeFetch((url, init) => new Promise((resolve, reject) => {
		init.signal.addEventListener('abort', () => reject(init.signal.reason));
	}));
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch, timeoutMs: 40 });
	const err = await pms.get('/status/sessions').then(() => null, (e) => e);
	assert.strictEqual(err.code, 'TIMEOUT');
	assert.match(err.message, /no answer within/);
	noToken(err);
});

test('a reply that is not JSON is an error, not a silent empty result', async () => {
	const fetch = fakeFetch(() => new Response('<MediaContainer/>', { status: 200, headers: { 'content-type': 'text/xml' } }));
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch });
	await assert.rejects(pms.get('/library/sections'), /not JSON/);
});

test('pages reads X-Plex-Container-Start/Size windows until totalSize, keeping a query already on the path', async () => {
	const rows = Array.from({ length: 7 }, (_, i) => ({ ratingKey: String(100 + i) }));
	const fetch = fakeFetch((url) => {
		const start = Number(url.searchParams.get('X-Plex-Container-Start'));
		const size = Number(url.searchParams.get('X-Plex-Container-Size'));
		return json({ MediaContainer: { totalSize: rows.length, Metadata: rows.slice(start, start + size) } });
	});
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch });
	const got = await pms.pages('/library/sections/1/all?type=9&album.id!=5,6', { genre: 'x' }, 3);
	assert.deepStrictEqual(got.map((r) => r.ratingKey), rows.map((r) => r.ratingKey));
	assert.strictEqual(fetch.calls.length, 3);
	const first = new URL(fetch.calls[0].url);
	assert.strictEqual(first.searchParams.get('type'), '9');
	assert.strictEqual(first.searchParams.get('album.id!'), '5,6');
	assert.strictEqual(first.searchParams.get('genre'), 'x');
	assert.deepStrictEqual(fetch.calls.map((c) => new URL(c.url).searchParams.get('X-Plex-Container-Start')), ['0', '3', '6']);

	const limited = await pms.pages('/library/sections/1/all', {}, 3, { limit: 4 });
	assert.strictEqual(limited.length, 4);
});

test('pages without totalSize stops at a short page, and on an empty one', async () => {
	let n = 0;
	const fetch = fakeFetch(() => {
		n += 1;
		return json({ MediaContainer: { Directory: n === 1 ? [{ key: 'a' }, { key: 'b' }] : [{ key: 'c' }] } });
	});
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch });
	assert.deepStrictEqual((await pms.pages('/x', {}, 2)).map((r) => r.key), ['a', 'b', 'c']);
	const empty = createPms({ loadConfig: config(), fetchImpl: fakeFetch(() => json({ MediaContainer: { totalSize: 10 } })) });
	assert.deepStrictEqual(await empty.pages('/x'), []);
});

test('history asks oldest first with the Plex filter keys and returns the raw rows with the total', async () => {
	const row = { historyKey: '/status/sessions/history/9', ratingKey: '1234', viewedAt: 1762000000, accountID: 5, librarySectionID: '3' };
	const fetch = fakeFetch(() => json({ MediaContainer: { totalSize: 41, Metadata: [row] } }));
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch });
	const out = await pms.history({ accountId: '5', since: 1761000000.7, start: 40, size: 20 });
	assert.deepStrictEqual(out, { rows: [row], total: 41 });
	const url = fetch.calls[0].url;
	assert.match(url, /^http:\/\/localhost:32400\/status\/sessions\/history\/all\?/);
	assert.match(url, /viewedAt>=1761000000(&|$)/, 'the operator stays in the key');
	const q = new URL(url).searchParams;
	assert.strictEqual(q.get('sort'), 'viewedAt:asc');
	assert.strictEqual(q.get('accountID'), '5');
	assert.strictEqual(q.get('viewedAt>'), '1761000000');
	assert.strictEqual(q.get('X-Plex-Container-Start'), '40');
	assert.strictEqual(q.get('X-Plex-Container-Size'), '20');
});

test('accounts drops the nameless id 0 and returns numbers; sections key by number', async () => {
	const fetch = fakeFetch((url) => {
		if (url.pathname === '/accounts') {
			return json({ MediaContainer: { Account: [{ id: 0, name: '' }, { id: 1, name: 'Owner\u0007Name' }, { id: '775071947', name: 'Friend' }] } });
		}
		return json({ MediaContainer: { Directory: [{ key: '3', type: 'movie', title: 'Movies' }, { key: '1', type: 'artist', title: 'Music' }] } });
	});
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch });
	assert.deepStrictEqual(await pms.accounts(), [{ id: 1, name: 'OwnerName' }, { id: 775071947, name: 'Friend' }]);
	assert.deepStrictEqual(await pms.sections(), [{ key: 3, type: 'movie', title: 'Movies' }, { key: 1, type: 'artist', title: 'Music' }]);
});

test('sessions and identity read their containers', async () => {
	const fetch = fakeFetch((url) => (url.pathname === '/identity'
		? json({ MediaContainer: { machineIdentifier: 'abc', version: '1.43.5' } })
		: json({ MediaContainer: { size: 1, Metadata: [{ ratingKey: '9', viewOffset: 1000 }] } })));
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch });
	assert.deepStrictEqual(await pms.sessions(), [{ ratingKey: '9', viewOffset: 1000 }]);
	assert.deepStrictEqual(await pms.identity(), { machineIdentifier: 'abc', version: '1.43.5' });
});

test('metadata is cached per ratingKey, shared while in flight, and a 404 is a cached null', async () => {
	const fetch = fakeFetch((url) => {
		if (url.pathname === '/library/metadata/404') return new Response('', { status: 404 });
		if (url.pathname === '/library/metadata/500') return new Response('', { status: 500 });
		return json({ MediaContainer: { Metadata: [{ ratingKey: url.pathname.split('/').pop(), guid: 'plex://movie/x' }] } });
	});
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch });
	const [a, b] = await Promise.all([pms.metadata('123'), pms.metadata(123)]);
	assert.strictEqual(a, b);
	assert.strictEqual(a.guid, 'plex://movie/x');
	await pms.metadata(123);
	assert.strictEqual(fetch.calls.length, 1);

	assert.strictEqual(await pms.metadata(404), null);
	assert.strictEqual(await pms.metadata(404), null);
	assert.strictEqual(fetch.calls.length, 2);

	await assert.rejects(pms.metadata(500), /HTTP 500/);
	await assert.rejects(pms.metadata(500), /HTTP 500/);
	assert.strictEqual(fetch.calls.length, 4, 'a failure is not cached');

	assert.strictEqual(await pms.metadata('abc'), null);
	assert.strictEqual(fetch.calls.length, 4);
	pms.clearMetadata();
	await pms.metadata(123);
	assert.strictEqual(fetch.calls.length, 5);
});

test('the listing helpers hit the documented paths', async () => {
	const fetch = fakeFetch((url) => json({ MediaContainer: { totalSize: 1, Metadata: [{ path: url.pathname }], Directory: [{ key: 7, title: 'Horror' }] } }));
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch });
	assert.strictEqual((await pms.children('11'))[0].path, '/library/metadata/11/children');
	assert.strictEqual((await pms.leaves(12))[0].path, '/library/metadata/12/allLeaves');
	assert.strictEqual((await pms.playlistItems(13))[0].path, '/playlists/13/items');
	assert.strictEqual((await pms.collections(3))[0].path, '/library/sections/3/collections');
	assert.strictEqual((await pms.collectionItems(14))[0].path, '/library/collections/14/children');
	assert.strictEqual((await pms.playlists())[0].path, '/playlists');
	assert.deepStrictEqual(await pms.genres(3), [{ key: '7', title: 'Horror' }]);
});

test('playlistItems and collectionItems stop reading at a limit', async () => {
	const rows = Array.from({ length: 1000 }, (_, i) => ({ ratingKey: String(i + 1) }));
	const fetch = fakeFetch((url) => {
		const start = Number(url.searchParams.get('X-Plex-Container-Start'));
		const size = Number(url.searchParams.get('X-Plex-Container-Size'));
		return json({ MediaContainer: { totalSize: rows.length, Metadata: rows.slice(start, start + size) } });
	});
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch });
	const some = await pms.playlistItems(13, { limit: 450 });
	assert.deepStrictEqual([some.length, some[449].ratingKey, fetch.calls.length], [450, '450', 2]);
	assert.strictEqual((await pms.collectionItems(14, { limit: 10 })).length, 10);
	assert.strictEqual(fetch.calls.length, 3);
	assert.strictEqual((await pms.playlistItems(13)).length, 1000, 'no limit reads it all');
	assert.strictEqual(fetch.calls.length, 7);
});

test('query keys keep Plex operators readable and values are encoded', () => {
	assert.strictEqual(_internal.queryOf({ 'viewedAt>': 5, 'album.id!': '1,2', title: 'a b&c', skip: undefined }), 'viewedAt>=5&album.id!=1%2C2&title=a%20b%26c');
	assert.strictEqual(_internal.withQuery('/a?x=1', { y: 2 }), '/a?x=1&y=2');
	assert.strictEqual(_internal.withQuery('/a', {}), '/a');
});

test('metadata asks for markers, once per ratingKey', async () => {
	const fetch = fakeFetch(() => json({ MediaContainer: { Metadata: [{ ratingKey: '123' }] } }));
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch });
	await pms.metadata(123);
	await pms.metadata('123');
	assert.strictEqual(fetch.calls.length, 1);
	const url = new URL(fetch.calls[0].url);
	assert.strictEqual(url.pathname + url.search, '/library/metadata/123?includeMarkers=1');
});

test('markersOf maps and sorts the Marker rows and drops a bad one', () => {
	const { markersOf } = _internal;
	const item = { Marker: [
		{ type: 'credits', startTimeOffset: 1200000, endTimeOffset: 1260000, final: true },
		{ type: 'intro', startTimeOffset: '15000', endTimeOffset: '105000' },
		{ type: 'intro', startTimeOffset: 50, endTimeOffset: 50 },
		{ type: 'intro', startTimeOffset: null, endTimeOffset: 9000 },
		{ type: 'intro', startTimeOffset: 'x', endTimeOffset: 9000 },
		null,
	] };
	assert.deepStrictEqual(markersOf(item), [
		{ type: 'intro', startMs: 15000, endMs: 105000, final: false },
		{ type: 'credits', startMs: 1200000, endMs: 1260000, final: true },
	]);
	assert.deepStrictEqual(markersOf(null), []);
	assert.deepStrictEqual(markersOf({}), []);
	assert.deepStrictEqual(markersOf({ Marker: 'intro' }), []);
});

test('markers reads the cached item: metadata then markers is one fetch, and a 404 is []', async () => {
	const fetch = fakeFetch((url) => {
		if (url.pathname === '/library/metadata/404') return new Response('', { status: 404 });
		return json({ MediaContainer: { Metadata: [{ ratingKey: '123', Marker: [{ type: 'intro', startTimeOffset: 15000, endTimeOffset: 105000 }] }] } });
	});
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch });
	await pms.metadata(123);
	assert.deepStrictEqual(await pms.markers(123), [{ type: 'intro', startMs: 15000, endMs: 105000, final: false }]);
	assert.strictEqual(fetch.calls.length, 1);
	assert.deepStrictEqual(await pms.markers(404), []);
	assert.deepStrictEqual(await pms.markers(404), []);
	assert.strictEqual(fetch.calls.length, 2);
});

test('an item cached without Marker is read again by markers() after an hour and not before', async () => {
	let clock = 1000000;
	let marked = false;
	const fetch = fakeFetch(() => json({ MediaContainer: { Metadata: [marked
		? { ratingKey: '7', Marker: [{ type: 'intro', startTimeOffset: 15000, endTimeOffset: 105000 }] }
		: { ratingKey: '7' }] } }));
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch, now: () => clock });
	assert.deepStrictEqual(await pms.markers(7), []);
	assert.strictEqual(fetch.calls.length, 1);
	marked = true;
	clock += MARKER_RECHECK_MS - 1;
	assert.deepStrictEqual(await pms.markers(7), []);
	assert.strictEqual(fetch.calls.length, 1, 'not before an hour');
	clock += 1;
	assert.deepStrictEqual(await pms.markers(7), [{ type: 'intro', startMs: 15000, endMs: 105000, final: false }]);
	assert.strictEqual(fetch.calls.length, 2);
	assert.strictEqual((await pms.metadata(7)).Marker.length, 1, 'the cache entry is replaced');
	await pms.markers(7);
	assert.strictEqual(fetch.calls.length, 2);
});

test('a failed marker re-read leaves the cached item and waits the hour', async () => {
	let clock = 0;
	let fail = false;
	const fetch = fakeFetch(() => (fail ? new Response('', { status: 500 }) : json({ MediaContainer: { Metadata: [{ ratingKey: '8' }] } })));
	const pms = createPms({ loadConfig: config(), fetchImpl: fetch, now: () => clock });
	await pms.markers(8);
	fail = true;
	clock += MARKER_RECHECK_MS;
	assert.deepStrictEqual(await pms.markers(8), []);
	assert.strictEqual(fetch.calls.length, 2);
	assert.deepStrictEqual(await pms.metadata(8), { ratingKey: '8' });
	assert.deepStrictEqual(await pms.markers(8), []);
	assert.strictEqual(fetch.calls.length, 2);
});

const OWNER_TEST = 'OWNER-TOKEN-test-0001';
const BOT_TEST = 'BOT-TOKEN-test-0001';

function ownerConfig(over = {}) {
	return () => ({ hostname: 'pms.test', port: 32400, token: BOT_TEST, homeOwnerToken: OWNER_TEST, ...over });
}

// Every request is recorded, and any host but pms.test throws, so nothing reaches a network. A GET
// without a route answers an empty MediaContainer, any other method an empty 200.
function recordingFetch(route = () => null) {
	const calls = [];
	const fn = async (url, init = {}) => {
		const u = new URL(String(url));
		const method = init.method || 'GET';
		calls.push({ method, url: String(url), path: u.pathname, query: u.searchParams, headers: { ...(init.headers || {}) }, signal: init.signal });
		if (u.hostname !== 'pms.test') throw new Error(`no network in tests: ${u.hostname}`);
		const answer = await route(u, init, calls.length);
		if (answer) return answer;
		return method === 'GET' ? json({ MediaContainer: {} }) : new Response(null, { status: 200 });
	};
	fn.calls = calls;
	return fn;
}

function noTestToken(err) {
	for (const text of [err.message, String(err.stack), JSON.stringify(err)]) {
		assert.ok(!text.includes(OWNER_TEST) && !text.includes(BOT_TEST), `a token leaked into: ${text}`);
	}
}

test('a write sends homeOwnerToken alone with the client headers, and no token in the URL', async () => {
	const fetch = recordingFetch(() => json({ MediaContainer: { size: 1, Metadata: [{ ratingKey: '9001' }] } }));
	const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: fetch });
	assert.deepStrictEqual(await pms.write('POST', '/playlists', { type: 'video', title: 'ZackPlex Watch' }), { MediaContainer: { size: 1, Metadata: [{ ratingKey: '9001' }] } });
	assert.strictEqual(fetch.calls.length, 1);
	const [call] = fetch.calls;
	assert.strictEqual(call.method, 'POST');
	assert.strictEqual(call.url, 'http://pms.test:32400/playlists?type=video&title=ZackPlex%20Watch');
	assert.deepStrictEqual(call.headers, {
		Accept: 'application/json',
		'X-Plex-Token': OWNER_TEST,
		'X-Plex-Client-Identifier': 'plex-discord-bot-apmedia',
		'X-Plex-Product': 'Plex Discord Bot',
	});
	assert.ok(call.signal instanceof AbortSignal);
});

test('a write maps a thrown fetch to TIMEOUT or UNREACHABLE and an error status to HTTP_<status>, with no token in the text', async () => {
	const cases = [
		{
			answer: () => { throw Object.assign(new Error(`timed out while sending ${OWNER_TEST}`), { name: 'TimeoutError' }); },
			code: 'TIMEOUT',
			status: null,
			message: 'Plex at pms.test:32400 could not be reached for /playlists/9001: no answer within 10 s.',
		},
		{
			answer: () => { throw Object.assign(new Error(`connect ECONNREFUSED with X-Plex-Token ${OWNER_TEST}`), { cause: { code: 'ECONNREFUSED', message: OWNER_TEST } }); },
			code: 'UNREACHABLE',
			status: null,
			message: 'Plex at pms.test:32400 could not be reached for /playlists/9001: ECONNREFUSED.',
		},
		{ answer: () => new Response(`boom ${OWNER_TEST}`, { status: 500 }), code: 'HTTP_500', status: 500, message: 'Plex answered HTTP 500 for /playlists/9001.' },
		{ answer: () => new Response(null, { status: 401 }), code: 'HTTP_401', status: 401, message: 'Plex answered HTTP 401 for /playlists/9001.' },
	];
	for (const c of cases) {
		const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: recordingFetch(c.answer) });
		const err = await pms.write('DELETE', '/playlists/9001').then(() => null, (e) => e);
		assert.ok(err instanceof PmsError, c.code);
		assert.deepStrictEqual([err.code, err.status, err.message], [c.code, c.status, c.message]);
		noTestToken(err);
	}
});

test('a write reads an empty, a non-JSON or a non-object 2xx body as {}', async () => {
	const answers = [
		() => new Response(null, { status: 200 }),
		() => new Response(null, { status: 204 }),
		() => new Response('OK', { status: 200, headers: { 'content-type': 'text/plain' } }),
		() => json(null),
		() => json(5),
	];
	for (const answer of answers) {
		const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: recordingFetch(answer) });
		assert.deepStrictEqual(await pms.write('PUT', '/playlists/9001/items', { uri: 'server://machine-test/x' }), {});
	}
});

test('a 2xx whose body stalls past the timeout fails TIMEOUT, and one that breaks off otherwise reads as {}', async () => {
	const stalled = recordingFetch((u, init) => new Response(new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('{"MediaContainer":'));
			init.signal.addEventListener('abort', () => controller.error(init.signal.reason));
		},
	}), { status: 200 }));
	const slow = createPms({ loadConfig: ownerConfig(), fetchImpl: stalled, timeoutMs: 40 });
	const err = await slow.write('POST', '/playlists', { type: 'video' }).then(() => null, (e) => e);
	assert.ok(err instanceof PmsError);
	assert.deepStrictEqual([err.code, err.status], ['TIMEOUT', 200]);
	assert.match(err.message, /^Plex at pms\.test:32400 sent an unusable reply for \/playlists: no answer within/);
	noTestToken(err);

	const broken = recordingFetch(() => new Response(new ReadableStream({
		start(controller) {
			controller.error(new TypeError('terminated'));
		},
	}), { status: 200 }));
	const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: broken });
	assert.deepStrictEqual(await pms.write('DELETE', '/playlists/9001'), {});
});

test('without homeOwnerToken every owner call fails NO_OWNER_TOKEN before any request, with token set', async () => {
	for (const homeOwnerToken of ['', '   ', false, 0, null, undefined]) {
		const fetch = recordingFetch();
		const pms = createPms({ loadConfig: ownerConfig({ homeOwnerToken }), fetchImpl: fetch });
		const calls = [
			() => pms.write('DELETE', '/playlists/9001'),
			() => pms.ownerGet('/identity'),
			() => pms.ownerPages('/playlists', { playlistType: 'video' }),
			() => pms.createPlaylist({ type: 'video', title: 'ZackPlex Watch', ratingKeys: [2001], machineId: 'machine-test' }),
			() => pms.addPlaylistItems('9001', [2001], 'machine-test'),
			() => pms.playlistOf('9001'),
			() => pms.playlistItemsOf('9001'),
			() => pms.removePlaylistItem('9001', 1),
			() => pms.clearPlaylist('9001'),
			() => pms.deletePlaylist('9001'),
		];
		for (const call of calls) {
			const err = await call().then(() => null, (e) => e);
			assert.ok(err instanceof PmsError, `${JSON.stringify(homeOwnerToken)}: ${call}`);
			assert.deepStrictEqual([err.code, err.message], ['NO_OWNER_TOKEN', 'Plex playlists and Plex control need homeOwnerToken in config/plex.js.']);
		}
		assert.strictEqual(fetch.calls.length, 0, `requests went out with homeOwnerToken ${JSON.stringify(homeOwnerToken)}`);
	}
});

test('a homeOwnerToken of spaces, false or 0 leaves the reads on token', async () => {
	for (const homeOwnerToken of ['   ', false, 0]) {
		const fetch = recordingFetch();
		const pms = createPms({ loadConfig: ownerConfig({ homeOwnerToken }), fetchImpl: fetch });
		await pms.get('/identity');
		await pms.sessions();
		assert.deepStrictEqual(fetch.calls.map((c) => c.headers['X-Plex-Token']), [BOT_TEST, BOT_TEST], JSON.stringify(homeOwnerToken));
	}
});

test('ownerGet and ownerPages read with homeOwnerToken, paging as pages does', async () => {
	const fetch = recordingFetch((u) => (u.pathname === '/identity'
		? json({ MediaContainer: { machineIdentifier: 'machine-test' } })
		: json({ MediaContainer: { totalSize: 2, Metadata: [{ ratingKey: '1' }, { ratingKey: '2' }] } })));
	const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: fetch });
	assert.strictEqual((await pms.ownerGet('/identity')).machineIdentifier, 'machine-test');
	assert.deepStrictEqual((await pms.ownerPages('/playlists', { playlistType: 'audio' })).map((r) => r.ratingKey), ['1', '2']);
	assert.deepStrictEqual(fetch.calls.map((c) => [c.method, c.path, c.headers['X-Plex-Token']]), [['GET', '/identity', OWNER_TEST], ['GET', '/playlists', OWNER_TEST]]);
	assert.deepStrictEqual(Object.fromEntries(fetch.calls[1].query), { playlistType: 'audio', 'X-Plex-Container-Start': '0', 'X-Plex-Container-Size': '300' });
});

test('createPlaylist posts type, title, smart=0 and the library uri as one query value, and answers the new ratingKey as a string', async () => {
	const answers = [
		json({ MediaContainer: { size: 1, Metadata: [{ ratingKey: '9001', title: 'ZackPlex Watch' }] } }),
		json({ MediaContainer: { size: 1, Metadata: [{ ratingKey: 9002 }] } }),
		json({ MediaContainer: { size: 0 } }),
		json({ MediaContainer: { size: 1, Metadata: [{ ratingKey: '' }] } }),
		new Response(null, { status: 200 }),
	];
	const fetch = recordingFetch((u, init, n) => answers[n - 1]);
	const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: fetch });
	const uri = 'server://machine-test/com.plexapp.plugins.library/library/metadata/2001,2002';
	assert.strictEqual(pms.libraryUri('machine-test', [2001, 2002]), uri);
	const args = { type: 'video', title: 'ZackPlex Watch', ratingKeys: [2001, 2002], machineId: 'machine-test' };
	const ids = [];
	for (let i = 0; i < answers.length; i++) ids.push(await pms.createPlaylist(args));
	assert.deepStrictEqual(ids, ['9001', '9002', null, null, null]);
	const [call] = fetch.calls;
	assert.deepStrictEqual([call.method, call.path, call.headers['X-Plex-Token']], ['POST', '/playlists', OWNER_TEST]);
	assert.deepStrictEqual([...call.query.entries()], [['type', 'video'], ['title', 'ZackPlex Watch'], ['smart', '0'], ['uri', uri]]);
	assert.ok(call.url.endsWith('&uri=server%3A%2F%2Fmachine-test%2Fcom.plexapp.plugins.library%2Flibrary%2Fmetadata%2F2001%2C2002'), call.url);
});

test('addPlaylistItems puts the library uri to the playlist items', async () => {
	const fetch = recordingFetch();
	const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: fetch });
	assert.deepStrictEqual(await pms.addPlaylistItems('9001', [2003, 2004], 'machine-test'), {});
	const [call] = fetch.calls;
	assert.deepStrictEqual([call.method, call.path, call.headers['X-Plex-Token']], ['PUT', '/playlists/9001/items', OWNER_TEST]);
	assert.deepStrictEqual([...call.query.entries()], [['uri', 'server://machine-test/com.plexapp.plugins.library/library/metadata/2003,2004']]);
});

test('playlistOf reads one playlist with homeOwnerToken, null on a 404, and passes any other failure on', async () => {
	const row = { ratingKey: '9001', title: 'ZackPlex Watch', playlistType: 'video', smart: false, addedAt: 1764000000 };
	const fetch = recordingFetch((u) => {
		if (u.pathname === '/playlists/9001') return json({ MediaContainer: { size: 1, Metadata: [row] } });
		if (u.pathname === '/playlists/404') return new Response(null, { status: 404 });
		if (u.pathname === '/playlists/500') return new Response(null, { status: 500 });
		return null;
	});
	const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: fetch });
	assert.deepStrictEqual(await pms.playlistOf('9001'), row);
	assert.strictEqual(await pms.playlistOf('404'), null);
	assert.strictEqual(await pms.playlistOf('7'), null, 'an answer without Metadata is no playlist');
	await assert.rejects(pms.playlistOf('500'), (err) => err instanceof PmsError && err.code === 'HTTP_500');
	assert.deepStrictEqual(fetch.calls.map((c) => [c.method, c.path, c.headers['X-Plex-Token']]), [
		['GET', '/playlists/9001', OWNER_TEST], ['GET', '/playlists/404', OWNER_TEST], ['GET', '/playlists/7', OWNER_TEST], ['GET', '/playlists/500', OWNER_TEST],
	]);
});

test('playlistItemsOf pages the items with homeOwnerToken and answers numbers, leaving out a row without a positive safe ratingKey', async () => {
	const rows = [
		{ ratingKey: '2001', playlistItemID: 11 },
		{ ratingKey: '', playlistItemID: 12 },
		{ ratingKey: '2002', playlistItemID: '13' },
		{ ratingKey: '-4', playlistItemID: 14 },
		{ ratingKey: 'abc', playlistItemID: 15 },
		{ ratingKey: '2.5', playlistItemID: 16 },
		{ playlistItemID: 17 },
		{ ratingKey: '9007199254740993', playlistItemID: 18 },
		{ ratingKey: '2003', playlistItemID: 19 },
	];
	const fetch = recordingFetch((u) => {
		const start = Number(u.searchParams.get('X-Plex-Container-Start'));
		const size = Number(u.searchParams.get('X-Plex-Container-Size'));
		return json({ MediaContainer: { totalSize: rows.length, Metadata: rows.slice(start, start + Math.min(size, 4)) } });
	});
	const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: fetch });
	assert.deepStrictEqual(await pms.playlistItemsOf('9001'), [
		{ ratingKey: 2001, playlistItemID: 11 },
		{ ratingKey: 2002, playlistItemID: 13 },
		{ ratingKey: 2003, playlistItemID: 19 },
	]);
	assert.deepStrictEqual(fetch.calls.map((c) => [c.path, c.query.get('X-Plex-Container-Start'), c.headers['X-Plex-Token']]), [
		['/playlists/9001/items', '0', OWNER_TEST], ['/playlists/9001/items', '4', OWNER_TEST], ['/playlists/9001/items', '8', OWNER_TEST],
	]);
});

test('removePlaylistItem, clearPlaylist and deletePlaylist send DELETE to their paths with homeOwnerToken', async () => {
	const fetch = recordingFetch();
	const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: fetch });
	await pms.removePlaylistItem('9001', 17);
	await pms.clearPlaylist('9001');
	await pms.deletePlaylist('9001');
	assert.deepStrictEqual(fetch.calls.map((c) => [c.method, c.url, c.headers['X-Plex-Token']]), [
		['DELETE', 'http://pms.test:32400/playlists/9001/items/17', OWNER_TEST],
		['DELETE', 'http://pms.test:32400/playlists/9001/items', OWNER_TEST],
		['DELETE', 'http://pms.test:32400/playlists/9001', OWNER_TEST],
	]);
});

const PLAYER_HEADERS = { 'X-Plex-Client-Identifier': 'plex-discord-bot-apmedia', 'X-Plex-Product': 'Plex Discord Bot' };

function noTestTokenIn(value) {
	const text = JSON.stringify(value);
	assert.ok(!text.includes(OWNER_TEST) && !text.includes(BOT_TEST), `a token leaked into: ${text}`);
}

test('companion sends one GET to /player/playback/<cmd> with the media type, a commandID counting up, and the target and owner token as headers only', async () => {
	const fetch = recordingFetch();
	const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: fetch });
	assert.deepStrictEqual(await pms.companion('pause', { target: 'htpc-1', type: 'movie' }), { ok: true, status: 200, code: null });
	assert.deepStrictEqual(await pms.companion('seekTo', { target: 'htpc-1', type: 'episode', params: { offset: 300000 } }), { ok: true, status: 200, code: null });
	assert.deepStrictEqual(await pms.companion('play', { target: 'roku-7', type: 'track' }), { ok: true, status: 200, code: null });
	const first = Number(fetch.calls[0].query.get('commandID'));
	assert.ok(Number.isSafeInteger(first) && first > 0, `commandID ${first}`);
	assert.deepStrictEqual(fetch.calls.map((c) => [c.method, c.path, [...c.query.entries()]]), [
		['GET', '/player/playback/pause', [['type', 'video'], ['commandID', String(first)]]],
		['GET', '/player/playback/seekTo', [['type', 'video'], ['commandID', String(first + 1)], ['offset', '300000']]],
		['GET', '/player/playback/play', [['type', 'music'], ['commandID', String(first + 2)]]],
	]);
	assert.strictEqual(fetch.calls[0].url, `http://pms.test:32400/player/playback/pause?type=video&commandID=${first}`);
	assert.deepStrictEqual(fetch.calls[0].headers, { 'X-Plex-Target-Client-Identifier': 'htpc-1', 'X-Plex-Token': OWNER_TEST, ...PLAYER_HEADERS });
	assert.strictEqual(fetch.calls[2].headers['X-Plex-Target-Client-Identifier'], 'roku-7');
	for (const call of fetch.calls) {
		assert.ok(!call.url.includes(OWNER_TEST) && !call.url.includes(BOT_TEST) && !call.url.includes('X-Plex-Token'), call.url);
		assert.ok(call.signal instanceof AbortSignal);
	}

	const tokenless = createPms({ loadConfig: ownerConfig({ homeOwnerToken: '' }), fetchImpl: fetch });
	await tokenless.companion('pause', { target: 'htpc-1', type: 'movie' });
	await pms.companion('pause', { type: 'movie' });
	const other = createPms({ loadConfig: ownerConfig(), fetchImpl: fetch });
	await other.companion('play', { target: 'htpc-1', type: 'movie' });
	assert.strictEqual(fetch.calls.length, 4);
	assert.strictEqual(fetch.calls[3].query.get('commandID'), String(first + 3), 'one counter for the process; a command refused before sending takes none');
});

test('companion answers TIMEOUT, HTTP_404 and UNREACHABLE without throwing, and no answer carries a token', async () => {
	const never = recordingFetch((u, init) => new Promise((resolve, reject) => {
		init.signal.addEventListener('abort', () => reject(init.signal.reason));
	}));
	const slow = createPms({ loadConfig: ownerConfig(), fetchImpl: never });
	const timedOut = await slow.companion('pause', { target: 'htpc-1', type: 'movie', timeoutMs: 40 });
	assert.deepStrictEqual(timedOut, { ok: false, status: null, code: 'TIMEOUT' });
	const missing = createPms({ loadConfig: ownerConfig(), fetchImpl: recordingFetch(() => new Response(`no client for ${OWNER_TEST}`, { status: 404 })) });
	const notFound = await missing.companion('pause', { target: 'htpc-1', type: 'movie' });
	assert.deepStrictEqual(notFound, { ok: false, status: 404, code: 'HTTP_404' });
	const down = createPms({ loadConfig: ownerConfig(), fetchImpl: recordingFetch(() => {
		throw Object.assign(new Error(`connect ECONNREFUSED while sending ${OWNER_TEST}`), { cause: { code: 'ECONNREFUSED', message: OWNER_TEST } });
	}) });
	const refused = await down.companion('stop', { target: 'htpc-1', type: 'movie' });
	assert.deepStrictEqual(refused, { ok: false, status: null, code: 'UNREACHABLE' });
	for (const answer of [timedOut, notFound, refused]) noTestTokenIn(answer);
});

test('terminate sends the Session.id and the reason as encoded query values with homeOwnerToken alone, and answers as companion does', async () => {
	const fetch = recordingFetch((u) => (u.searchParams.get('sessionId') === 'refused' ? new Response(null, { status: 401 }) : null));
	const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: fetch });
	const reason = 'DeathLink from Alice: fell in a pit & lost 100%?';
	assert.deepStrictEqual(await pms.terminate('8x2kq0abc', reason), { ok: true, status: 200, code: null });
	const [call] = fetch.calls;
	assert.strictEqual(call.method, 'GET');
	assert.strictEqual(call.url, 'http://pms.test:32400/status/sessions/terminate?sessionId=8x2kq0abc&reason=DeathLink%20from%20Alice%3A%20fell%20in%20a%20pit%20%26%20lost%20100%25%3F');
	assert.deepStrictEqual([...call.query.entries()], [['sessionId', '8x2kq0abc'], ['reason', reason]]);
	assert.deepStrictEqual(call.headers, { 'X-Plex-Token': OWNER_TEST, ...PLAYER_HEADERS });
	assert.ok(call.signal instanceof AbortSignal);
	const no = await pms.terminate('refused', `Your rights to ${OWNER_TEST} expired.`);
	assert.deepStrictEqual(no, { ok: false, status: 401, code: 'HTTP_401' });
	noTestTokenIn(no);
	assert.ok(!fetch.calls[1].url.includes('X-Plex-Token'));
});

test('companion waits 3 s and terminate 5 s by default, whatever the reads wait', async () => {
	const waits = [];
	const timeout = AbortSignal.timeout;
	AbortSignal.timeout = (ms) => {
		waits.push(ms);
		return timeout.call(AbortSignal, ms);
	};
	try {
		const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: recordingFetch(), timeoutMs: 10000 });
		await pms.companion('play', { target: 'htpc-1', type: 'movie' });
		await pms.terminate('8x2kq0abc', 'x');
		await pms.companion('play', { target: 'htpc-1', type: 'movie', timeoutMs: 1500 });
		await pms.terminate('8x2kq0abc', 'x', { timeoutMs: 2500 });
	} finally {
		AbortSignal.timeout = timeout;
	}
	assert.deepStrictEqual(waits, [3000, 5000, 1500, 2500]);
});

test('companion and terminate cancel the reply body unread, an error reply too', async () => {
	let cancelled = 0;
	const body = () => new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('<Response code="200" status="OK"/>'));
		},
		cancel() {
			cancelled += 1;
		},
	});
	const fetch = recordingFetch((u) => new Response(body(), { status: u.pathname.endsWith('/stop') ? 500 : 200 }));
	const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: fetch });
	await pms.companion('play', { target: 'htpc-1', type: 'movie' });
	assert.deepStrictEqual(await pms.companion('stop', { target: 'htpc-1', type: 'movie' }), { ok: false, status: 500, code: 'HTTP_500' });
	await pms.terminate('8x2kq0abc', 'x');
	await new Promise((resolve) => setImmediate(resolve));
	assert.strictEqual(cancelled, 3);
});

test('without homeOwnerToken, a host, a target or a session id, companion and terminate answer a code and send nothing', async () => {
	for (const homeOwnerToken of ['', '   ', false, 0, null, undefined]) {
		const fetch = recordingFetch();
		const pms = createPms({ loadConfig: ownerConfig({ homeOwnerToken }), fetchImpl: fetch });
		const answers = [await pms.companion('pause', { target: 'htpc-1', type: 'movie' }), await pms.terminate('8x2kq0abc', 'x')];
		assert.deepStrictEqual(answers, [{ ok: false, status: null, code: 'NO_OWNER_TOKEN' }, { ok: false, status: null, code: 'NO_OWNER_TOKEN' }], JSON.stringify(homeOwnerToken));
		assert.strictEqual(fetch.calls.length, 0, `requests went out with homeOwnerToken ${JSON.stringify(homeOwnerToken)}`);
	}
	const fetch = recordingFetch();
	const pms = createPms({ loadConfig: ownerConfig(), fetchImpl: fetch });
	const hostless = createPms({ loadConfig: ownerConfig({ hostname: '' }), fetchImpl: fetch });
	assert.deepStrictEqual(await hostless.companion('pause', { target: 'htpc-1', type: 'movie' }), { ok: false, status: null, code: 'NO_HOST' });
	assert.deepStrictEqual(await hostless.terminate('8x2kq0abc', 'x'), { ok: false, status: null, code: 'NO_HOST' });
	for (const target of [undefined, null, '', '   ']) {
		assert.deepStrictEqual(await pms.companion('pause', { target, type: 'movie' }), { ok: false, status: null, code: 'NO_TARGET' }, JSON.stringify(target));
	}
	for (const sessionId of [undefined, null, '', '  ']) {
		assert.deepStrictEqual(await pms.terminate(sessionId, 'x'), { ok: false, status: null, code: 'NO_SESSION_ID' }, JSON.stringify(sessionId));
	}
	assert.strictEqual(fetch.calls.length, 0);
});
