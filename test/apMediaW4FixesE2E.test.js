// Wave 4's final review fixes across the lanes (.claude/plex-media-v3/review/w4-final-confirmed.json
// C7, C10, C11, C12, C15, C17 and C18; owner answer 2 in build-notes/W4-owner-answers.md) and its
// round 2 and round 3 follow-ups (F1-F4, G2 and G3 there). Each case runs the real modules on both
// sides of a seam that one lane fixed alone:
//  - a DeathLink or TrapLink packet whose time is not a number, or whose source is not text or would
//    show as empty (blank, or white space and control characters alone), sent through the room,
//    reaches no record and no line, and a whole one still acts;
//  - one person's two slots in one room decide a received death once, in either order the room sends
//    it, and a slot that finds nothing to act on leaves the death to the other;
//  - a TrapLink name holding newlines, with an emoji as its 60th character, comes in whole and on one
//    line;
//  - with `stops` on and terminate refused, or a session with no Session id, a death whose player has
//    moved to a title on no list since the last poll sends no Companion stop;
//  - with Plex Pass, a death or a Rights Expired whose stream ended or went on to another title since
//    the last poll sends nothing to Plex and posts nothing, and the death starts no window, so the
//    person's other slot can still take it;
//  - a death's Plex stop that finds the session gone leaves that session's end to the person, so its
//    walk-out arms and sends;
//  - with Plex Pass, a death or a Rights Expired whose terminate went out (answered 200 or 504), after
//    which the HTPC plays another title in the same session, keeps the bot's note: the Rights Expired
//    posts no stop line, and the death's line has no Plex clause, the title the HTPC left then ends
//    as the bot's stop, so no walk-out arms and nothing goes to the room after the grace;
//  - a Remote Control whose resume the Plex player ignores ends the trap at once, and the pause's
//    retried end then says whether the player plays again;
//  - the game's stop() settles only once the play that lifts a trap's Plex pause has answered;
//  - a death a muted slot sent shows once, through the monitor's relay.
//
// Harness: test/helpers/apMediaHarness.js with the real helpers/apMediaClient.js against the fake
// room's bounce() (test/helpers/apMediaServer.js), the recording fakeRunner and hand trap timers. The
// Plex cases leave deps.plexControl out, so the game's default factory makes the real
// helpers/apMediaPlexControl.js, over helpers/apMediaPlex.js createPms with an injected config for
// pms.test and a recording fetch that throws for any other host (09-waves.md 9.3); the G2 cases pass a
// factory that makes the same control from the same options and keeps its stop answers. The relay
// cases run the real helpers/archipelagoMonitor.js watch of test/helpers/catchupRelay.js. Emoji and
// control characters are built from code points, so the file stays ASCII.

const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// The monitor's log lines go through helpers/logSecrets.js, which reads config/keys.js and
// config/plex.js: these stand-ins keep the checkout's tokens out of this process.
for (const [name, values] of [['keys.js', { botToken: '', geminiApiKey: '' }], ['plex.js', { hostname: 'pms.test', port: 32400, token: '', homeOwnerToken: '' }]]) {
	let file;
	try {
		file = require.resolve(`../config/${name}`);
	} catch (_) {
		continue;
	}
	const stand = new Module(file, module);
	stand.filename = file;
	stand.loaded = true;
	stand.exports = values;
	require.cache[file] = stand;
}

const ap = require('./helpers/apServer.js');
const stores = ap.useTempStores('w4fixes');
const relay = require('./helpers/catchupRelay.js');
const H = require('./helpers/apMediaHarness.js');
const { createPms } = require('../helpers/apMediaPlex.js');
const plexControl = require('../helpers/apMediaPlexControl.js');
const { escapeText: md } = require('../helpers/apMediaGame.js');

test.after(() => stores.cleanup());

const { contracts, setup, linkSlot, settledPosts, slotData, runtime, unit, handTimers, quietLogger, waitFor, fakeRunner, fakePlexControl, plexRow, pollAt, reconnectNow, SLOT, SEED, OWNER, ALL_LOCATIONS, START, MIN_MS } = H;

const E = { death: String.fromCodePoint(0x1f480), trap: String.fromCodePoint(0x1f3ac), expired: String.fromCharCode(0x26d4), remote: String.fromCodePoint(0x1f4fa) };
const ICE = String.fromCodePoint(0x1f9ca);
const TWO = 'ZackTwo';
const TAGS = { death_link: 'DeathLink', trap_link: 'TrapLink' };
const OWNER_TOKEN = 'OWNER-TOKEN-test-0001';
const BOT_TOKEN = 'BOT-TOKEN-test-0001';

const deathsIn = (h) => h.events.filter((e) => e.kind === 'apmedia-death' && e.direction === 'in');
const trapsIn = (h) => h.events.filter((e) => e.kind === 'apmedia-traplink' && e.direction === 'in');
const outcomes = (records) => records.map((e) => [e.slot, e.from, e.outcome]);
const binding = (h, key) => h.store.bindings.get(key);
const tagged = (h, slot, tag) => (h.server.tagsOf(slot)[0] || []).includes(tag);
const deathLine = (slot, from, cause, effects) => `${E.death} \`${slot}\` got a DeathLink from \`${from}\` (${cause}): ${effects}.`;

async function settle(h, ...keys) {
	await h.game._internal.idle();
	for (const key of keys) await runtime(h, key).deathChain;
	await h.game._internal.trapsIdle();
}

async function lines(h) {
	await h.game._internal.trapsIdle();
	return (await settledPosts(h)).flatMap((p) => p.split('\n'));
}

/** The game with the real client, its slot's link switches on from the seed and in the room's tags. */
async function oneSlot(t, links, { start = START, config = {}, game = {} } = {}) {
	const runner = fakeRunner();
	const h = await setup(t, { sd: slotData(links), start, config, game: { trapRunner: runner, trapTimers: handTimers(), plexConfig: {}, ...game } });
	h.runner = runner;
	const key = await linkSlot(h);
	await waitFor(() => Object.keys(links).every((name) => tagged(h, 1, TAGS[name])), 'the link tags in the room');
	await settledPosts(h);
	return { h, key };
}

/** Two of the owner's slots in one room, ZackPlex connected first, both with these link switches on. */
async function twoSlots(t, links, { config = {}, game = {} } = {}) {
	const runner = fakeRunner();
	const sd = slotData(links);
	const slots = [{ name: SLOT, game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }, { name: TWO, game: 'Plex Media' }];
	const h = await setup(t, {
		sd,
		config,
		room: { known: true, slots: Object.fromEntries(slots.map((s) => [s.name, s.game])) },
		server: { slots, slotData: { 1: sd, 3: sd }, locations: { 1: ALL_LOCATIONS, 3: ALL_LOCATIONS }, startInventory: { 1: START, 3: START } },
		game: { trapRunner: runner, trapTimers: handTimers(), plexConfig: {}, ...game },
	});
	h.runner = runner;
	const one = await linkSlot(h);
	const two = await linkSlot(h, { slot: TWO });
	await waitFor(() => Object.keys(links).every((name) => tagged(h, 1, TAGS[name]) && tagged(h, 3, TAGS[name])), 'the link tags of both slots in the room');
	await settledPosts(h);
	return { h, one, two };
}

/** The slots the room sent a Bounced to since frame `from`, in its sending order. */
function sentOrder(h, from) {
	const names = new Map([[h.server.clientsOn(1)[0].id, SLOT], [h.server.clientsOn(3)[0].id, TWO]]);
	return h.server.frames.slice(from).filter((f) => f.packets.some((p) => p.cmd === 'Bounced')).map((f) => names.get(f.to));
}

/** ZackPlex's client drops and comes back, so the room now sends to it after ZackTwo. */
async function reconnectFirst(h, key) {
	const client = runtime(h, key).client;
	client.socket.terminate();
	await waitFor(() => !client.isReady, 'the drop');
	await reconnectNow(client);
	await waitFor(() => client.isReady && tagged(h, 1, 'DeathLink'), 'the reconnect');
	await h.game._internal.idle();
}

/** A death from another game through the room, then everything each copy of it started. */
async function roomDeath(h, data, keys) {
	const before = deathsIn(h).length;
	const from = h.server.frames.length;
	assert.strictEqual(h.server.bounce({ tags: ['DeathLink'], data }), keys.length);
	await waitFor(() => deathsIn(h).length === before + keys.length, `${data.source}'s death on every slot`);
	await settle(h, ...keys);
	return sentOrder(h, from);
}

// --- a link packet broken in its time or its source (owner answer 2, C10; F4; G3) -------------

const WHOLE = {
	DeathLink: { time: 1765224000.5, source: 'Alice', cause: 'Alice fell in a pit' },
	TrapLink: { time: 1765224000.5, source: 'Alice', trap_name: 'Stun Trap' },
};
const without = (data, key) => Object.fromEntries(Object.entries(data).filter(([name]) => name !== key));
// As each reaches the client over the room's JSON; a null and a numeric string get past a check that
// converts with Number(), white space outside ASCII gets past one that strips less than trim(),
// control characters (C0, DEL and C1, alone or among spaces) get past trim() while the game's
// links.plainText shows them as nothing, and controls with white space between them get past a
// guard that trims first.
const BROKEN = [
	['no time', (data) => without(data, 'time')],
	['a time in words', (data) => ({ ...data, time: 'soon' })],
	['a time of null', (data) => ({ ...data, time: null })],
	['a time as a numeric string', (data) => ({ ...data, time: String(data.time) })],
	['no source', (data) => without(data, 'source')],
	['a source that is a number', (data) => ({ ...data, source: 7 })],
	['an empty source', (data) => ({ ...data, source: '' })],
	['a source of only whitespace', (data) => ({ ...data, source: ' \t\n ' })],
	['a source of white space outside ASCII', (data) => ({ ...data, source: String.fromCodePoint(0xa0, 0x3000, 0x2028, 0xfeff) })],
	['a source of control characters padded with spaces', (data) => ({ ...data, source: String.fromCharCode(0x20, 0x00, 0x01, 0x20) })],
	['a source of a lone C1 control', (data) => ({ ...data, source: String.fromCharCode(0x85) })],
	['a source of C0, DEL and C1 controls', (data) => ({ ...data, source: String.fromCharCode(0x1b, 0x7f, 0x9f) })],
	['a source of controls with white space between them', (data) => ({ ...data, source: String.fromCharCode(0x01, 0x20, 0x85, 0x3000, 0xfeff, 0x2028, 0x2029, 0x02) })],
];

test('a DeathLink or TrapLink with no numeric time, or a source that is not text or would show as empty, sent through the room, reaches no record and no line; whole ones after them still act', async (t) => {
	const { h, key } = await oneSlot(t, { death_link: true, trap_link: true });
	for (const [tag, data] of Object.entries(WHOLE)) {
		for (const [form, broken] of BROKEN) assert.strictEqual(h.server.bounce({ tags: [tag], data: broken(data) }), 1, `a ${tag} with ${form}`);
	}
	// Two times: a death and a linked playback trap share linkSeen (07-wave4.md 7.1).
	h.server.bounce({ tags: ['DeathLink'], data: { time: 1765224001, source: 'Bob', cause: 'Bob drowned' } });
	h.server.bounce({ tags: ['TrapLink'], data: { time: 1765224002, source: 'Bob', trap_name: 'Stun Trap' } });
	await waitFor(() => deathsIn(h).length > 0 && trapsIn(h).length > 0, 'Bob\'s death and trap');
	await settle(h, key);
	assert.deepStrictEqual(h.runner.deaths, [OWNER]);
	assert.deepStrictEqual([...outcomes(deathsIn(h)), ...outcomes(trapsIn(h))], [[SLOT, 'Bob', 'applied'], [SLOT, 'Bob', 'armed']]);
	assert.deepStrictEqual(binding(h, key).armed.map(({ kind, from, linked, link }) => ({ kind, from, linked, link })), [{ kind: 'intermission', from: 'Bob', linked: true, link: 'Stun Trap' }]);
	assert.deepStrictEqual((await lines(h)).sort(), [
		deathLine(SLOT, 'Bob', 'Bob drowned', 'the bot left voice, its queue cleared'),
		`${E.trap} \`${SLOT}\` got Intermission from \`Bob\` through TrapLink (Stun Trap): it hits during their next listen through the bot, within 12 hours.`,
	].sort());
});

test('a TrapLink with no numeric time, or a source that is not text or would show as empty, reaching two of a person\'s slots arms on neither; a whole one after it arms once, its other copy read seen', async (t) => {
	const { h, one, two } = await twoSlots(t, { trap_link: true });
	for (const [form, broken] of BROKEN) assert.strictEqual(h.server.bounce({ tags: ['TrapLink'], data: broken(WHOLE.TrapLink) }), 2, form);
	h.server.bounce({ tags: ['TrapLink'], data: { time: 1765224001, source: 'Bob', trap_name: 'Stun Trap' } });
	await waitFor(() => trapsIn(h).length >= 2, 'Bob\'s trap on both slots');
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(outcomes(trapsIn(h)), [[SLOT, 'Bob', 'armed'], [TWO, 'Bob', 'seen']]);
	assert.deepStrictEqual([binding(h, one).armed.length, binding(h, two).armed.length], [1, 0]);
	assert.strictEqual((await lines(h)).length, 1);
});

// --- one person, two slots, one room (C7) ------------------------------------------------------

test('a second and a third death inside the person\'s 10 minutes act in neither order the room sends them, the order flipped by a reconnect', async (t) => {
	const { h, one, two } = await twoSlots(t, { death_link: true });
	const first = h.clock;
	const sent = [];
	sent.push(await roomDeath(h, { time: 1765224000, source: 'Alice', cause: 'Alice fell in a pit' }, [one, two]));
	h.clock += MIN_MS;
	sent.push(await roomDeath(h, { time: 1765224060, source: 'Bob', cause: 'Bob drowned' }, [one, two]));
	await reconnectFirst(h, one);
	h.clock += MIN_MS;
	sent.push(await roomDeath(h, { time: 1765224120, source: 'Carol', cause: 'Carol froze' }, [one, two]));
	assert.deepStrictEqual(sent, [[SLOT, TWO], [SLOT, TWO], [TWO, SLOT]], 'the room\'s order, flipped by the reconnect');
	assert.deepStrictEqual(h.runner.deaths, [OWNER]);
	assert.deepStrictEqual(outcomes(deathsIn(h)), [
		[SLOT, 'Alice', 'applied'], [TWO, 'Alice', 'seen'],
		[SLOT, 'Bob', 'cooldown'], [TWO, 'Bob', 'seen'],
		[TWO, 'Carol', 'cooldown'], [SLOT, 'Carol', 'seen'],
	]);
	assert.deepStrictEqual([runtime(h, one).deathUntil, runtime(h, two).deathUntil], [first + 10 * MIN_MS, first + 10 * MIN_MS]);
	assert.deepStrictEqual(await lines(h), [deathLine(SLOT, 'Alice', 'Alice fell in a pit', 'the bot left voice, its queue cleared')]);
});

test('a slot that finds nothing to act on leaves the death to the person\'s other slot, whose movie stops, in either order the room sends it', async (t) => {
	const plex = fakePlexControl();
	const { h, one, two } = await twoSlots(t, { death_link: true }, {
		config: { apMediaPlexOwnPlayers: ['htpc-1'] },
		game: { plexControl: plex, plexConfig: { homeOwnerToken: 'x' } },
	});
	plex.now = () => h.clock;
	h.runner.deathAnswer = { applied: false, reason: 'absent' };
	assert.strictEqual((await h.game.setSwitch(two, 'stops', 'on')).ok, true);
	await settledPosts(h);
	const sent = [];
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	sent.push(await roomDeath(h, { time: 1765224000, source: 'Alice', cause: 'Alice fell in a pit' }, [one, two]));
	await reconnectFirst(h, one);
	await pollAt(h, 11 * MIN_MS, [plexRow({ offset: 1260000 })]);
	sent.push(await roomDeath(h, { time: 1765224660, source: 'Bob', cause: 'Bob drowned' }, [one, two]));
	assert.deepStrictEqual(sent, [[SLOT, TWO], [TWO, SLOT]]);
	assert.deepStrictEqual(outcomes(deathsIn(h)), [[SLOT, 'Alice', 'nothing'], [TWO, 'Alice', 'applied'], [TWO, 'Bob', 'applied'], [SLOT, 'Bob', 'seen']]);
	assert.deepStrictEqual(plex.calls.filter((c) => c.call === 'stopStream').map((c) => c.reason), ['DeathLink from Alice: Alice fell in a pit', 'DeathLink from Bob: Bob drowned']);
	assert.deepStrictEqual(await lines(h), [
		deathLine(TWO, 'Alice', 'Alice fell in a pit', 'the Plex stream of **The Matrix (1999)** stopped'),
		deathLine(TWO, 'Bob', 'Bob drowned', 'the Plex stream of **The Matrix (1999)** stopped'),
	]);
});

// --- a TrapLink name from another game (C11, C18) ---------------------------------------------

test('a TrapLink name holding newlines, its 60th character an emoji, comes in whole and on one line: the record, the stored trap and the waiting line', async (t) => {
	const { h, key } = await oneSlot(t, { trap_link: true });
	const head = 'Stun\n# 1\n> ';
	const digits = '2'.repeat(59 - head.length);
	assert.strictEqual(h.server.bounce({ tags: ['TrapLink'], data: { time: 1765224000.5, source: 'Alice', trap_name: `${head}${digits}${ICE} Trap` } }), 1);
	await waitFor(() => trapsIn(h).length === 1, 'the trap in');
	const flat = `Stun # 1 > ${digits}${ICE}`;
	assert.deepStrictEqual([[...flat].length, flat.length], [60, 61], 'the emoji is the 60th character, across the 60th UTF-16 unit');
	const [rec] = trapsIn(h);
	const [armed] = binding(h, key).armed;
	const posted = await lines(h);
	assert.deepStrictEqual([rec.trap, rec.outcome, rec.name, armed.kind, armed.link], ['intermission', 'armed', flat, 'intermission', flat]);
	assert.deepStrictEqual(posted, [`${E.trap} \`${SLOT}\` got Intermission from \`Alice\` through TrapLink (${md(flat)}): it hits during their next listen through the bot, within 12 hours.`]);
	const copy = H.createApMediaStore({ now: () => h.clock });
	copy.bindings.put(binding(h, key));
	const kept = copy.bindings.get(key).armed[0].link;
	assert.strictEqual(kept, flat, 'kept whole through the store');
	for (const text of [rec.name, armed.link, kept, ...posted]) assert.ok(text.isWellFormed(), JSON.stringify(text));
});

// --- the Plex control over createPms (C12, C15) ----------------------------------------------

/**
 * A PMS on pms.test that throws for any other host. /status/sessions answers state.rows; a Companion
 * command acts on whatever the target player now plays of its type, as a player does, unless
 * state.deaf names it (PMS answers 200 for it all the same); a command state.hold names waits until
 * the test lets it go. A terminate answers state.terminateStatus and on a 200 ends its stream, or,
 * with state.onTerminate set, answers the status that returns once it has changed state.rows.
 */
function recordingPms(state) {
	const calls = [];
	const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
	const fetchImpl = async (url, init = {}) => {
		const u = new URL(url);
		if (u.hostname !== 'pms.test') throw new Error(`a request for ${u.hostname}`);
		const headers = { ...(init.headers || {}) };
		const call = { path: u.pathname, query: Object.fromEntries(u.searchParams), target: headers['X-Plex-Target-Client-Identifier'] || null, token: headers['X-Plex-Token'] };
		calls.push(call);
		if (u.pathname === '/status/sessions') return json({ MediaContainer: { size: state.rows.length, Metadata: JSON.parse(JSON.stringify(state.rows)) } });
		if (u.pathname === '/accounts') return json({ MediaContainer: { Account: [{ id: 1, name: 'Owner' }, { id: 7, name: 'Friend' }] } });
		if (u.pathname === '/status/sessions/history/all') return json({ MediaContainer: { size: 0, totalSize: 0, Metadata: [] } });
		if (u.pathname.startsWith('/player/playback/')) {
			if (state.hold && state.hold(call)) await new Promise((resolve) => state.held.push(resolve));
			if (state.deaf && state.deaf(call)) return new Response('', { status: 200 });
			const cmd = u.pathname.split('/').pop();
			for (const r of [...state.rows]) {
				if (r.Player.machineIdentifier !== call.target || (r.type === 'track' ? 'music' : 'video') !== call.query.type) continue;
				if (cmd === 'pause') r.Player.state = 'paused';
				if (cmd === 'play') r.Player.state = 'playing';
				if (cmd === 'stop') state.rows = state.rows.filter((x) => x !== r);
			}
			return new Response('', { status: 200 });
		}
		if (u.pathname === '/status/sessions/terminate') {
			if (state.onTerminate) return new Response('', { status: state.onTerminate(call) });
			if (state.terminateStatus !== 200) return new Response('', { status: state.terminateStatus });
			const id = call.query.sessionId;
			const listed = state.rows.some((x) => x.Session && x.Session.id === id);
			state.rows = state.rows.filter((x) => !(x.Session && x.Session.id === id));
			return new Response('', { status: listed ? 200 : 404 });
		}
		return json({ MediaContainer: {} });
	};
	const pms = createPms({ loadConfig: () => ({ hostname: 'pms.test', port: 32400, token: BOT_TOKEN, homeOwnerToken: OWNER_TOKEN }), fetchImpl });
	return { pms, calls };
}

/** That PMS with Plex Pass and no session yet; a command it still holds is let go when the test ends. */
function plexServer(t) {
	const state = { rows: [], terminateStatus: 200, onTerminate: null, hold: null, held: [], deaf: null };
	t.after(() => {
		for (const release of state.held.splice(0)) release();
	});
	return { state, ...recordingPms(state) };
}

/**
 * The game over that PMS; with no deps.plexControl in `game`, its default factory makes the real Plex
 * control.
 */
async function plexSetup(t, { links = {}, switches, game = {} }) {
	const { state, ...rec } = plexServer(t);
	const runner = fakeRunner();
	runner.deathAnswer = { applied: false, reason: 'absent' };
	const trapTimers = handTimers();
	const h = await setup(t, {
		sd: slotData(links),
		config: { apMediaPlexOwnPlayers: ['htpc-1'] },
		game: { trapRunner: runner, trapTimers, pms: rec.pms, plexConfig: { homeOwnerToken: OWNER_TOKEN }, ...game },
	});
	h.runner = runner;
	h.trapTimers = trapTimers;
	const key = await linkSlot(h);
	for (const name of switches) assert.strictEqual((await h.game.setSwitch(key, name, 'on')).ok, true, name);
	await waitFor(() => Object.keys(links).every((name) => tagged(h, 1, TAGS[name])), 'the link tags in the room');
	await settledPosts(h);
	return { h, key, state, calls: rec.calls };
}

async function poll(h, state, ms, rows) {
	h.clock = h.start + ms;
	state.rows = rows;
	await h.game._internal.watcher().pollSessions();
	await h.game._internal.idle();
}

/** Fires the Plex control's read-backs (+3 s, then 5 s on) as they come, until done() holds (15 s at most). */
async function drive(h, done, what) {
	const by = Date.now() + 15000;
	while (!done() && Date.now() < by) {
		await new Promise((resolve) => setImmediate(resolve));
		h.trapTimers.fire(3000);
		h.trapTimers.fire(5000);
	}
	assert.ok(done(), what);
}

/** Whether a promise has settled after the microtasks and one turn of the event loop. */
async function settledYet(promise) {
	let settled = false;
	promise.then(() => { settled = true; }, () => { settled = true; });
	await new Promise((resolve) => setImmediate(resolve));
	return settled;
}

const playerCalls = (calls) => calls.filter((c) => c.path.startsWith('/player/'));

/**
 * PMS refuses a terminate (no Plex Pass on the owner's account), which the Plex control keeps for the
 * process: a stop after it goes to the Companion stop alone. Played out on a Plex Web player, which
 * takes no Companion command, so nothing else goes out.
 */
async function refuseTerminate(t) {
	const { state, pms, calls } = plexServer(t);
	state.terminateStatus = 401;
	state.rows = [plexRow({ id: 'sess-0', key: '11', machine: 'web-1', product: 'Plex Web' })];
	const session = { terminateId: 'sess-0', sessionKey: '11', ratingKey: 2001, type: 'movie', player: { machineIdentifier: 'web-1', product: 'Plex Web', local: true } };
	const answer = await plexControl.createPlexControl({ pms, logger: quietLogger() }).stopStream(session, { reason: 'Your rights to The Matrix (1999) expired.' });
	assert.deepStrictEqual([answer, calls.filter((c) => c.path === '/status/sessions/terminate').length], [{ stopped: false, how: null, code: 'HTTP_401', sent: false }, 1]);
}

for (const [form, terminate, shape] of [
	['terminate refused', 401, (row) => row],
	['a session with no Session id', 200, (row) => {
		delete row.Session;
		return row;
	}],
]) {
	test(`with stops on (${form}), a death after the player moved to a title on no list since the last poll sends no Companion stop, and that title plays on`, async (t) => {
		plexControl._internal.reset();
		t.after(() => plexControl._internal.reset());
		const { h, key, state, calls } = await plexSetup(t, { links: { death_link: true }, switches: ['stops'] });
		state.terminateStatus = terminate;
		if (terminate === 401) await refuseTerminate(t);
		await poll(h, state, 0, [shape(plexRow({ offset: 600000 }))]);
		await poll(h, state, 15000, [shape(plexRow({ offset: 615000 }))]);
		assert.strictEqual(h.game.plexSessions(key)[0].title, 'The Matrix (1999)');
		state.rows = [shape(plexRow({ rk: 999999, offset: 1000, id: 'sess-2', key: '13' }))];
		h.clock = h.start + 20000;
		assert.strictEqual(h.server.bounce({ tags: ['DeathLink'], data: { time: 1765224000.5, source: 'Alice', cause: 'Alice fell in a pit' } }), 1);
		await drive(h, () => deathsIn(h).length === 1, 'the death decided');
		await settle(h, key);
		assert.deepStrictEqual(playerCalls(calls), [], 'no Companion command');
		assert.deepStrictEqual(calls.filter((c) => c.path === '/status/sessions/terminate'), [], 'refused earlier, or no Session id to send it to');
		assert.deepStrictEqual(state.rows.map((r) => [r.ratingKey, r.Player.state]), [['999999', 'playing']]);
		assert.ok(calls.every((c) => c.token === OWNER_TOKEN), 'every request carries the owner token, none the bot\'s');
	});
}

test('the game\'s stop() settles only once the play that lifts a trap\'s Plex pause has answered, over the real Plex control', async (t) => {
	const { h, key, state, calls } = await plexSetup(t, { switches: ['control'] });
	const before = binding(h, key).itemsSeen;
	h.server.pushItems(1, [{ item: contracts.TRAPS.commercial_break.id, location: 999, player: 2, flags: 0 }]);
	await waitFor(() => binding(h, key).itemsSeen === before + 1, 'the trap');
	await h.game._internal.idle();
	await poll(h, state, 0, [plexRow({ offset: 600000 })]);
	await poll(h, state, 15000, [plexRow({ offset: 615000 })]);
	await drive(h, () => !!(runtime(h, key).effect && runtime(h, key).effect.plex), 'the Plex pause in force');
	assert.deepStrictEqual([playerCalls(calls).map((c) => c.path), state.rows[0].Player.state], [['/player/playback/pause'], 'paused']);
	state.hold = (call) => call.path === '/player/playback/play';
	const done = h.game.stop();
	assert.deepStrictEqual(playerCalls(calls).map((c) => c.path), ['/player/playback/pause', '/player/playback/play'], 'the play that lifts the pause went out');
	assert.strictEqual(await settledYet(done), false, 'stop() waits for the play');
	for (const release of state.held.splice(0)) release();
	assert.strictEqual(await done, undefined);
	assert.strictEqual(state.rows[0].Player.state, 'playing');
});

// --- round 2 over the real Plex control: a stop that finds nothing (F1, F3), a resume retried (F2) ---

const plexRecords = (h) => h.events.filter((e) => e.kind === 'apmedia-plex').map((e) => [e.slot, e.action, e.outcome, e.code]);
const walkOutcomes = (h) => h.events.filter((e) => e.kind === 'apmedia-walkout').map((e) => e.outcome);

/** twoSlots over that PMS with Plex Pass: ZackPlex's `stops` on, the person out of voice. */
async function twoOnPlex(t) {
	plexControl._internal.reset();
	t.after(() => plexControl._internal.reset());
	const { state, pms, calls } = plexServer(t);
	const trapTimers = handTimers();
	const { h, one, two } = await twoSlots(t, { death_link: true }, {
		config: { apMediaPlexOwnPlayers: ['htpc-1'] },
		game: { pms, plexConfig: { homeOwnerToken: OWNER_TOKEN }, trapTimers },
	});
	h.trapTimers = trapTimers;
	h.runner.deathAnswer = { applied: false, reason: 'absent' };
	assert.strictEqual((await h.game.setSwitch(one, 'stops', 'on')).ok, true);
	await settledPosts(h);
	return { h, one, two, state, calls };
}

for (const [form, code, moved] of [
	['the old Session.id gone', 'GONE', () => plexRow({ rk: 999999, offset: 1000, id: 'sess-2', key: '13' })],
	['Plex keeping the Session.id on it', 'MOVED', () => plexRow({ rk: 999999, offset: 1000 })],
]) {
	test(`with Plex Pass, a death after the HTPC went on to a title on no list (${form}) sends nothing to Plex, posts nothing and starts no window, so the person's other slot can take it; a Rights Expired then posts nothing`, async (t) => {
		const { h, one, two, state, calls } = await twoOnPlex(t);
		await poll(h, state, 0, [plexRow({ offset: 600000 })]);
		await poll(h, state, 15000, [plexRow({ offset: 615000 })]);
		state.rows = [moved()];
		h.clock = h.start + 20000;
		const from = calls.length;
		// Out of voice for ZackPlex's copy, the person is there for ZackTwo's, whose leave waits for the test.
		let leave;
		h.runner.deathAnswer = () => (h.runner.deaths.length === 1 ? { applied: false, reason: 'absent' } : new Promise((resolve) => { leave = resolve; }));
		assert.strictEqual(h.server.bounce({ tags: ['DeathLink'], data: { time: 1765224000.5, source: 'Alice', cause: 'Alice fell in a pit' } }), 2);
		await drive(h, () => h.runner.deaths.length === 2 || deathsIn(h).length === 2, 'ZackPlex\'s copy decided');
		assert.deepStrictEqual(outcomes(deathsIn(h)), [[SLOT, 'Alice', 'nothing']]);
		assert.deepStrictEqual([await settledPosts(h), runtime(h, one).deathUntil, h.game._internal.linkSeen(`${OWNER}|${SEED}`)], [[], 0, []], 'no line, no window, no pair');
		leave({ applied: true, where: 'music', line: 'the bot left voice, its queue cleared' });
		await waitFor(() => deathsIn(h).length === 2, 'ZackTwo\'s copy');
		await settle(h, one, two);
		assert.deepStrictEqual(outcomes(deathsIn(h)), [[SLOT, 'Alice', 'nothing'], [TWO, 'Alice', 'applied']]);
		assert.deepStrictEqual(await lines(h), [deathLine(TWO, 'Alice', 'Alice fell in a pit', 'the bot left voice, its queue cleared')]);
		assert.deepStrictEqual([runtime(h, one).deathUntil, plexRecords(h)], [h.clock + 10 * MIN_MS, [[SLOT, 'stop', 'failed', code]]], 'the window ZackTwo\'s death started; the Plex stop\'s record');
		assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }), false, 'the bot-stop note taken back');

		const seen = binding(h, one).itemsSeen;
		h.server.pushItems(1, [{ item: contracts.TRAPS.rights_expired.id, location: 999, player: 2, flags: 0 }]);
		await waitFor(() => binding(h, one).itemsSeen === seen + 1, 'the Rights Expired');
		await drive(h, () => plexRecords(h).length === 2, 'its Plex stop answered');
		const said = await lines(h);
		assert.strictEqual(said.length, 1, said.join(' | '));
		assert.ok(said[0].startsWith(`${E.expired} \`${SLOT}\` got Rights Expired from \`Watcher\`: the checks of **The Matrix (1999)** wait until`), said[0]);
		assert.deepStrictEqual(plexRecords(h).slice(1), [[SLOT, 'stop', 'failed', code]]);
		assert.deepStrictEqual(calls.slice(from).map((c) => c.path), ['/status/sessions', '/status/sessions'], 'a read for each stop, and nothing sent');
		assert.deepStrictEqual(state.rows.map((r) => [r.ratingKey, r.Player.state]), [['999999', 'playing']]);
	});
}

test('a death whose Plex stop finds the HTPC\'s session gone leaves no bot note: that session\'s own end arms its walk-out, which the real client sends after the grace', async (t) => {
	plexControl._internal.reset();
	t.after(() => plexControl._internal.reset());
	const { h, key, state, calls } = await plexSetup(t, { links: { death_link: true }, switches: ['stops'] });
	const reach = 0.4 * plexRow().duration;
	let ms = 0;
	for (let i = 0; i <= 20; i++, ms += 30000) await poll(h, state, ms, [plexRow({ offset: reach - 10 * MIN_MS + i * 30000 })]);
	await settledPosts(h);
	// The person stopped The Matrix after the last poll, and the death comes before the next one.
	state.rows = [];
	h.clock = h.start + ms - 15000;
	const from = calls.length;
	assert.strictEqual(h.server.bounce({ tags: ['DeathLink'], data: { time: 1765224000.5, source: 'Alice', cause: 'Alice fell in a pit' } }), 1);
	await drive(h, () => deathsIn(h).length === 1, 'the death decided');
	await settle(h, key);
	assert.deepStrictEqual([outcomes(deathsIn(h)), plexRecords(h), calls.slice(from).map((c) => c.path)], [[[SLOT, 'Alice', 'nothing']], [[SLOT, 'stop', 'failed', 'GONE']], ['/status/sessions']]);
	assert.deepStrictEqual(await settledPosts(h), []);
	await poll(h, state, ms, []);
	assert.deepStrictEqual(walkOutcomes(h), ['armed'], 'the person\'s end, not the bot\'s');
	h.clock = h.start + ms + 10 * MIN_MS;
	h.trapTimers.fire(10 * MIN_MS);
	await h.game._internal.idle();
	const bounced = () => h.server.received.filter((p) => p.cmd === 'Bounce' && Array.isArray(p.tags) && p.tags.includes('DeathLink'));
	await waitFor(() => bounced().length === 1, 'the walk-out\'s death in the room');
	assert.deepStrictEqual([bounced()[0].data.source, bounced()[0].data.cause], [SLOT, 'ZackPlex walked out of The Matrix (1999) at 54:24.']);
	assert.deepStrictEqual(walkOutcomes(h), ['armed', 'sent']);
	assert.deepStrictEqual(await settledPosts(h), [`${E.death} \`${SLOT}\` walked out of **The Matrix (1999)** and sent a DeathLink.`]);
});

for (const [what, deaf, end] of [
	['ignores the retried play too', true, 'the Plex player did not take the resume, so it stays paused'],
	['takes the retried play', false, 'the Plex player plays again'],
]) {
	test(`a Remote Control on a Commercial Break's Plex pause whose play the HTPC ignores ends the trap at once; the retried end says how it went when the HTPC ${what}`, async (t) => {
		const { h, key, state, calls } = await plexSetup(t, { switches: ['control'] });
		const items = binding(h, key).itemsSeen;
		h.server.pushItems(1, [{ item: contracts.TRAPS.commercial_break.id, location: 999, player: 2, flags: 0 }]);
		await waitFor(() => binding(h, key).itemsSeen === items + 1, 'the trap');
		await h.game._internal.idle();
		await poll(h, state, 0, [plexRow({ offset: 600000 })]);
		await poll(h, state, 15000, [plexRow({ offset: 615000 })]);
		await drive(h, () => !!(runtime(h, key).effect && runtime(h, key).effect.plex), 'the Plex pause in force');
		const { until } = runtime(h, key).effect;
		await settledPosts(h);
		state.deaf = (call) => call.path === '/player/playback/play';
		h.server.pushItems(1, [{ item: contracts.IDS.remoteControl, location: 998, player: 2, flags: 0 }]);
		await waitFor(() => binding(h, key).itemsSeen === items + 2, 'the Remote Control');
		await drive(h, () => runtime(h, key).effect === null, 'the Remote Control\'s step');
		assert.deepStrictEqual(await lines(h), [`${E.remote} \`${SLOT}\`: Remote Control ended Commercial Break.`]);
		assert.deepStrictEqual([H.row(h, key).effect, binding(h, key).rcUsed, state.rows[0].Player.state], [null, 1, 'paused'], 'the trap reads as ended and its Remote Control spent, the HTPC still paused');
		if (!deaf) state.deaf = null;
		h.trapTimers.fire(until - h.clock);
		await drive(h, () => playerCalls(calls).length === 3 && runtime(h, key).resumeRetry === null, 'the retried end');
		assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\`: Commercial Break is over, ${end}.`]);
		assert.deepStrictEqual([playerCalls(calls).map((c) => c.path), state.rows[0].Player.state], [['/player/playback/pause', '/player/playback/play', '/player/playback/play'], deaf ? 'paused' : 'playing']);
	});
}

// --- round 3 over the real Plex control: a terminate sent, then the stream on another title (G2) ---

/**
 * deps.plexControl as a factory: the real Plex control, made from the options the game gives it,
 * each stop's answer kept.
 */
function keptStops(answers) {
	return (options) => {
		const control = plexControl.createPlexControl(options);
		return {
			...control,
			async stopStream(...args) {
				const answer = await control.stopStream(...args);
				answers.push(answer);
				return answer;
			},
		};
	};
}

/** PMS answers a terminate with `status` once the HTPC plays a title on no list in the same session. */
const nextTitle = (state, status) => (call) => {
	state.rows = state.rows.map((r) => (r.Session && r.Session.id === call.query.sessionId ? plexRow({ rk: 999999, offset: 1000 }) : r));
	return status;
};

/** The requests since `from`, a terminate with its query. */
const requests = (calls, from) => calls.slice(from).map((c) => (c.path === '/status/sessions/terminate' ? [c.path, c.query] : c.path));
const deathsOut = (h) => h.events.filter((e) => e.kind === 'apmedia-death' && e.direction === 'out');
const roomDeaths = (h) => h.server.received.filter((p) => p.cmd === 'Bounce' && Array.isArray(p.tags) && p.tags.includes('DeathLink'));

/** Every packet the slot's client sent so far has reached the room: a probe sent after them has. */
async function roomHasAll(h, key) {
	const probe = `probe-${h.server.received.length}`;
	runtime(h, key).client.socket.send(JSON.stringify([{ cmd: 'Get', keys: [probe] }]));
	await waitFor(() => h.server.received.some((p) => p.cmd === 'Get' && Array.isArray(p.keys) && p.keys[0] === probe), 'the probe in the room');
}

for (const status of [200, 504]) {
	test(`with Plex Pass, a death whose terminate went out (answered ${status}) and whose read-back finds the HTPC on another title in the same session keeps the bot's note: its line has no Plex clause, the title the HTPC left ends as the bot's stop, and nothing goes to the room after the grace`, async (t) => {
		plexControl._internal.reset();
		t.after(() => plexControl._internal.reset());
		const answers = [];
		const { h, key, state, calls } = await plexSetup(t, { links: { death_link: true }, switches: ['stops'], game: { plexControl: keptStops(answers) } });
		// In voice as well, so the death posts a line whose Plex clause can be read.
		h.runner.deathAnswer = { applied: true, where: 'music', line: 'the bot left voice, its queue cleared' };
		const reach = 0.4 * plexRow().duration;
		let ms = 0;
		for (let i = 0; i <= 20; i++, ms += 30000) await poll(h, state, ms, [plexRow({ offset: reach - 10 * MIN_MS + i * 30000 })]);
		await settledPosts(h);
		state.onTerminate = nextTitle(state, status);
		h.clock = h.start + ms - 15000;
		const from = calls.length;
		assert.strictEqual(h.server.bounce({ tags: ['DeathLink'], data: { time: 1765224000.5, source: 'Alice', cause: 'Alice fell in a pit' } }), 1);
		await drive(h, () => deathsIn(h).length === 1, 'the death decided');
		await settle(h, key);
		assert.deepStrictEqual(answers, [{ stopped: false, how: null, code: 'MOVED', sent: true }]);
		assert.deepStrictEqual(requests(calls, from), [
			'/status/sessions',
			['/status/sessions/terminate', { sessionId: 'sess-1', reason: 'DeathLink from Alice: Alice fell in a pit' }],
			'/status/sessions',
			'/status/sessions',
		], 'a read finding The Matrix, the terminate and its two read-backs');
		assert.deepStrictEqual([outcomes(deathsIn(h)), plexRecords(h)], [[[SLOT, 'Alice', 'applied']], [[SLOT, 'stop', 'failed', 'MOVED']]]);
		assert.deepStrictEqual(await lines(h), [deathLine(SLOT, 'Alice', 'Alice fell in a pit', 'the bot left voice, its queue cleared')]);
		assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }), true, 'the bot-stop note kept');
		await poll(h, state, ms, state.rows);
		assert.deepStrictEqual(walkOutcomes(h), ['bot'], 'The Matrix\'s end is the bot\'s stop');
		h.clock = h.start + ms + 10 * MIN_MS;
		h.trapTimers.fire(10 * MIN_MS);
		await h.game._internal.idle();
		await roomHasAll(h, key);
		assert.deepStrictEqual([walkOutcomes(h), deathsOut(h), roomDeaths(h), await settledPosts(h)], [['bot'], [], [], []]);
		assert.deepStrictEqual(state.rows.map((r) => [r.ratingKey, r.Player.state]), [['999999', 'playing']]);
	});
}

for (const status of [200, 504]) {
	test(`with Plex Pass, a Rights Expired whose terminate went out (answered ${status}) and whose read-back finds the HTPC on another title in the same session posts no stop line and keeps the bot's note`, async (t) => {
		plexControl._internal.reset();
		t.after(() => plexControl._internal.reset());
		const answers = [];
		const { h, key, state, calls } = await plexSetup(t, { switches: ['stops'], game: { plexControl: keptStops(answers) } });
		await poll(h, state, 0, [plexRow({ offset: 600000 })]);
		await poll(h, state, 15000, [plexRow({ offset: 615000 })]);
		state.onTerminate = nextTitle(state, status);
		const from = calls.length;
		const seen = binding(h, key).itemsSeen;
		h.server.pushItems(1, [{ item: contracts.TRAPS.rights_expired.id, location: 999, player: 2, flags: 0 }]);
		await waitFor(() => binding(h, key).itemsSeen === seen + 1, 'the Rights Expired');
		await drive(h, () => plexRecords(h).length === 1, 'its Plex stop answered');
		assert.deepStrictEqual(answers, [{ stopped: false, how: null, code: 'MOVED', sent: true }]);
		assert.deepStrictEqual(requests(calls, from), [
			'/status/sessions',
			['/status/sessions/terminate', { sessionId: 'sess-1', reason: 'Your rights to The Matrix (1999) expired.' }],
			'/status/sessions',
			'/status/sessions',
		], 'a read finding The Matrix, the terminate and its two read-backs');
		const said = await lines(h);
		assert.strictEqual(said.length, 1, said.join(' | '));
		assert.ok(said[0].startsWith(`${E.expired} \`${SLOT}\` got Rights Expired from \`Watcher\`: the checks of **The Matrix (1999)** wait until`), said[0]);
		assert.deepStrictEqual(plexRecords(h), [[SLOT, 'stop', 'failed', 'MOVED']]);
		assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }), true, 'the bot-stop note kept');
		assert.deepStrictEqual(state.rows.map((r) => [r.ratingKey, r.Player.state]), [['999999', 'playing']]);
	});
}

// --- the relay's DeathLink lines (C17) ----------------------------------------------------------

const SLOT_INFO = {
	1: { name: SLOT, game: 'Plex Media', type: 1, group_members: [] },
	2: { name: 'Watcher', game: 'Clique', type: 1, group_members: [] },
	3: { name: 'Alice', game: 'Super Mario World', type: 1, group_members: [] },
};

for (const mute of ['slot', 'server', null]) {
	const how = mute === 'slot' ? 'a slot muted by /apmedia announce' : (mute === 'server' ? 'a slot on a server with apMediaAnnounce off' : 'an unmuted slot');
	test(`a death ${how} sent through the room shows once: ${mute ? 'through the monitor\'s relay' : 'in the game\'s own line'}`, async (t) => {
		const { h, key } = await oneSlot(t, { death_link: true }, {
			start: [...START, { item: unit(5), flags: 1 }],
			config: mute === 'server' ? { apMediaAnnounce: 'off' } : {},
		});
		if (mute === 'slot') assert.strictEqual((await h.game.setAnnounce(key, false)).ok, true);
		await settledPosts(h);
		h.game._internal.voiceCut({ cut: 'skip', paused: false, whole: false, userIds: [OWNER], ratingKey: 25006, partId: 250011, artist: 'Artist A', title: 'Song A', fromMs: 0, toMs: 72000, heardMs: 72000, guildId: 'g1', channelId: 'c1', at: h.clock });
		const bounced = () => h.server.received.filter((p) => p.cmd === 'Bounce' && Array.isArray(p.tags) && p.tags.includes('DeathLink'));
		await waitFor(() => bounced().length === 1, 'the death in the room');
		const [sent] = bounced();
		assert.deepStrictEqual([sent.data.source, sent.data.cause], [SLOT, 'ZackPlex lost Song A to a skip at 1:12.']);
		const own = (await settledPosts(h)).filter((p) => p.includes('lost **Song A**')).length;

		const ctx = await relay.setup(t, { slots: [SLOT, 'Watcher', 'Alice'], slotInfo: SLOT_INFO });
		const watched = relay.monitor.setFilter(ctx.watch.id, 'deaths', true);
		await relay.waitFor(() => ctx.entry().status === 'connected' && watched.client.slotGames.size === 3, 'the watch back with its deaths on');
		const { describer } = h.monitor.describers.find((d) => d.game === 'Plex Media');
		// The harness binding sits on watch 0 of seed Seed_PLEX: the real watch is mapped onto it.
		t.after(relay.monitor.setGameDescriber('Plex Media', {
			next: () => new Map(),
			bound: (q) => describer.bound({ ...q, watchId: q.watchId === ctx.watch.id ? 0 : -1, seedName: SEED }),
		}));
		ctx.server.sendPacket({ cmd: 'Bounced', tags: sent.tags, data: sent.data });
		ctx.server.sendPacket({ cmd: 'Bounced', tags: ['DeathLink'], data: { time: 1765224000.5, source: 'Alice', cause: 'Alice fell in a pit' } });
		await relay.waitFor(() => ctx.posted.some((p) => relay.text(p).includes('Alice fell in a pit')), 'Alice\'s death relayed');
		await relay.sleep(300);
		const relays = ctx.posted.filter((p) => relay.text(p).includes('ZackPlex lost Song A')).length;
		assert.deepStrictEqual({ relays, own }, mute ? { relays: 1, own: 0 } : { relays: 0, own: 1 });
	});
}
