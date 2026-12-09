// I22 (spec 5.3): progress kept through an unlink and a relink. unlinkPreview counts what an unlink
// would drop and changes nothing; unlink's keep writes the archive record before the teardown, and
// a put that fails leaves the slot linked; the relink's first Connected (or a stale slot's adopting
// retry) restores the kept fields of the same seed, slot and user, after which the checks the room
// counted meanwhile leave the lists and the items after the kept cursor act once; link() names a
// record its first Connected will pick up, and the state and stored fix of a slot linked already.
// The restore reads the Plex history the slot missed from where its credit stopped, until a read of
// it ends, keeps the settings made on the new link, and a trap the runner played meanwhile comes off
// the record; an unlink that keeps nothing takes a record left behind with it.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

// config/plex.js is this stand-in, which counts its reads; the last case expects none.
let plexConfigReads = 0;
let plexConfigFile = null;
try {
	plexConfigFile = require.resolve('../config/plex.js');
} catch (_) {}
if (plexConfigFile) {
	const stand = new Module(plexConfigFile, module);
	stand.filename = plexConfigFile;
	stand.loaded = true;
	stand.exports = new Proxy({}, { get: () => { plexConfigReads += 1; return undefined; } });
	require.cache[plexConfigFile] = stand;
}

const credit = require('../helpers/apMediaCredit.js');
const logger = require('../helpers/logger.js');
const {
	contracts, setup, linkSlot, settledPosts, posts, runtime, receive, waitFor, slotData, row, reconnectNow, handTimers,
	startApMediaServer, ALL_LOCATIONS, START, MATRIX, HALLOWEEN, N1917, WILD, MIN_MS, sessionSpan, historyEvent,
	SLOT, SEED, OWNER, FRIEND, ROOM, AFTER, FIXTURE, unit,
} = require('./helpers/apMediaHarness.js');

const STRICT = () => slotData({ timesanity_strict: true });
const MATRIX_KEY = 'movie|plex://movie/5d7768b2';
const N1917_KEY = `movie|rk:${N1917.rk}`;
const N1917_MS = 7140000;
const DAY = 24 * 60 * MIN_MS;
const BUFFERING = contracts.TRAPS.buffering.id;
const POPCORN = contracts.IDS.popcorn;
const RECYCLE = '\u267B\uFE0F';
const GREEN = '\u{1F7E2}';
const HOURGLASS = '\u23F3';
const KEPT_LINE = (until) => `Unlinked \`${SLOT}\`. Its progress is kept until <t:${Math.floor(until / 1000)}:D>: a new link of this slot on the same seed picks it up.`;
const NOT_SAVED = `The progress of \`${SLOT}\` could not be saved, so nothing was unlinked: the bot log has the reason.`;
const ASK_TAIL = 'An unlink can keep that progress 30 days, for a new link of this slot on the same seed, or drop it.';
const RETRY = ' `/apmedia retry` reconnects it with nothing lost.';
// A watch target that holds a client in its reconnect backoff: a room that cannot be reached.
const NOWHERE = Object.freeze({ kind: 'nowhere' });

const kept = (h) => h.store.archive.list();
const restoredEvents = (h) => h.events.filter((e) => e.kind === 'apmedia-restored').map(({ kind, ...rest }) => rest);
const trapEvents = (h) => h.events.filter((e) => e.kind === 'apmedia-trap');

/**
 * The harness with its archive on a real file in a folder of its own, so a write can fail as a locked
 * file makes it fail: a directory where the write's .tmp goes. The store's own error line is muted.
 */
async function setupOnDisk(t, options) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `plexbot-test-relink-${process.pid}-`));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	t.mock.method(logger, 'error', () => {});
	const file = path.join(dir, 'apmedia_archive.json');
	const was = process.env.PLEXBOT_APMEDIA_ARCHIVE_FILE;
	process.env.PLEXBOT_APMEDIA_ARCHIVE_FILE = file;
	try {
		const h = await setup(t, options);
		assert.strictEqual(h.store.archive.file, file);
		h.archiveFile = file;
		return h;
	} finally {
		if (was === undefined) delete process.env.PLEXBOT_APMEDIA_ARCHIVE_FILE;
		else process.env.PLEXBOT_APMEDIA_ARCHIVE_FILE = was;
	}
}

function countPatches(h) {
	const was = h.store.bindings.patch;
	const calls = [];
	h.store.bindings.patch = (...args) => {
		calls.push(args);
		return was.apply(h.store.bindings, args);
	};
	return calls;
}

async function relink(h, { user = OWNER, by = OWNER } = {}) {
	const res = await h.game.link({ watchId: 0, slot: SLOT, userId: user, by });
	assert.ok(res.ok, res.message);
	await waitFor(() => row(h, res.binding.key).inventoryKnown, 'the relink');
	await h.game._internal.idle();
	return res;
}

async function pushItems(h, key, items, done) {
	h.server.pushItems(1, items.map((item) => ({ item, location: 999, player: 2, flags: 0 })));
	await waitFor(() => {
		const counts = runtime(h, key) && runtime(h, key).counts;
		return counts && done(counts);
	}, 'the pushed items');
	await h.game._internal.idle();
}

/** 1917 is locked from the start, so a watch of it banks all eight of its checks. */
async function bank1917(h, key) {
	await h.game._internal.handleEvent(historyEvent(N1917.rk));
	await h.game._internal.idle();
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8);
}

// --- a trap the runner is playing ---

const COMMERCIAL = contracts.TRAPS.commercial_break.id;
const REWIND = contracts.TRAPS.rewind.id;
const MUSIC = Object.freeze({ where: 'music', guildId: 'g1', channelId: 'c1' });
const keptRecord = (h) => h.store.archive.get(SEED, SLOT, OWNER);
const keptArmed = (h) => keptRecord(h).binding.armed.map((x) => x.kind);
const hitLines = (posted) => posted.join('\n').split('\n').filter((l) => l.includes(' got Commercial Break from ') && !l.includes('it hits'));

/** A trap runner for the owner listening to music, whose apply answers when the test says. */
function heldRunner() {
	const r = {
		applies: [],
		answer: null,
		listening: (userId) => (String(userId) === OWNER ? MUSIC : null),
		apply(kind) {
			r.applies.push(kind);
			return new Promise((resolve) => { r.answer = resolve; });
		},
		answerAtOnce() {
			r.apply = async (kind) => {
				r.applies.push(kind);
				return { applied: true, line: 'it played' };
			};
		},
		end: async () => true,
		restore: async () => {},
		stop() {},
	};
	return r;
}

async function trapSetup(t) {
	const runner = heldRunner();
	const trapTimers = handTimers();
	const h = await setup(t, { game: { trapRunner: () => runner, trapTimers, trapDefer: (fn) => fn(), plexConfig: {} } });
	h.runner = runner;
	h.trapTimers = trapTimers;
	return h;
}

/** A Commercial Break the runner is playing now: it stays on the binding until the runner answers. */
async function inFlight(h, key, behind = []) {
	await settledPosts(h);
	h.server.pushItems(1, [COMMERCIAL, ...behind].map((item) => ({ item, location: 999, player: 2, flags: 4 })));
	await waitFor(() => h.runner.applies.length === 1, 'the Commercial Break in flight');
	await h.game._internal.idle();
	assert.strictEqual(h.store.bindings.get(key).armed[0].kind, 'commercial_break');
}

// --- the question -----------------------------------------------------------------------------------

test('unlinkPreview counts what an unlink would drop, heard still waiting for its flush included, and changes nothing', async (t) => {
	const h = await setup(t, { sd: STRICT() });
	const key = await linkSlot(h);
	await h.game._internal.handleEvent(sessionSpan(N1917.rk, 0, N1917_MS));
	await h.game._internal.handleEvent(historyEvent(N1917.rk));
	await h.game._internal.idle();
	await receive(h, key, WILD);
	assert.ok((await h.game.redeem(key, 'Popcorn')).ok);
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 0, 10 * MIN_MS));
	await h.game._internal.idle();
	h.timers.fire(60000);
	await h.game._internal.handleEvent(sessionSpan(2002, 0, 5 * MIN_MS));
	await h.game._internal.idle();
	const b = h.store.bindings.get(key);
	assert.strictEqual(b.banked.length, 8);
	assert.deepStrictEqual(Object.keys(b.heard), [MATRIX_KEY], 'Halloween waits for its flush, and 1917 is heard through its last checkpoint');
	assert.strictEqual(runtime(h, key).heardDirty, true);
	await settledPosts(h);

	const patches = countPatches(h);
	const preview = await h.game.unlinkPreview(key);
	assert.deepStrictEqual(preview, {
		ok: true,
		slot: SLOT,
		userId: OWNER,
		boundAt: b.boundAt,
		held: { pending: 0, banked: 8, held: 0, heardTitles: 2, wildUsed: 1, ffUsed: 0, rcUsed: 0, snackSpent: 0, trades: 0, armed: 0, holds: 0 },
		message: `\`${SLOT}\` holds progress an unlink would drop: 8 checks banked, what was heard of 2 titles and 1 Wild Ticket used. ${ASK_TAIL}`,
	});
	assert.strictEqual(patches.length, 0, 'no binding patch');
	assert.strictEqual(runtime(h, key).heardDirty, true, 'nothing flushed');
	assert.deepStrictEqual(Object.keys(h.store.bindings.get(key).heard), [MATRIX_KEY]);
	assert.deepStrictEqual(kept(h), []);
	assert.deepStrictEqual(await h.game.unlinkPreview('0::nobody'), { ok: false, message: 'There is no such Plex Media slot.' });
});

test('a slot with no runtime is counted from its stored binding', async (t) => {
	const h = await setup(t, { startGame: false });
	const key = h.store.bindings.put({
		watchId: 0, slot: SLOT, userId: FRIEND, seedName: SEED, pending: [1347000047], held: [1347000048, 1347000049],
		heard: { [MATRIX_KEY]: [[0, 600000]] }, ffUsed: 1, rcUsed: 2, snackSpent: 10, trades: 1,
		armed: [{ kind: 'rewind', at: h.clock, from: 'Bob' }],
	}).key;
	const preview = await h.game.unlinkPreview(key);
	assert.strictEqual(runtime(h, key), null, 'no runtime made');
	assert.deepStrictEqual(preview.held, { pending: 1, banked: 0, held: 2, heardTitles: 1, wildUsed: 0, ffUsed: 1, rcUsed: 2, snackSpent: 10, trades: 1, armed: 1, holds: 0 });
	assert.strictEqual(preview.message, `\`${SLOT}\` holds progress an unlink would drop: 1 check not sent yet, 2 checks held by a trap, what was heard of 1 title, `
		+ `1 Fast Forward used, 2 Remote Controls used, 10 snacks spent, 1 trade and 1 trap waiting to hit. ${ASK_TAIL}`);
	assert.strictEqual(preview.userId, FRIEND);
});

test('only a refused slot whose own fix names a retry, and not one a retry onto a new seed met, is offered the retry', async (t) => {
	const h = await setup(t, { startGame: false });
	const make = (slot, state, stateDetail) => h.store.bindings.put({ watchId: 0, slot, userId: OWNER, seedName: SEED, banked: [1347000070], state, stateDetail }).key;
	const ask = (slot) => `\`${slot}\` holds progress an unlink would drop: 1 check banked.`;
	const password = 'The room\'s password changed: set it with `!ap password 0 <password>`, then `/apmedia retry`.';
	const refused = await h.game.unlinkPreview(make('Refused', 'refused', { reason: 'InvalidPassword', errors: ['InvalidPassword'], fix: password }));
	assert.strictEqual(refused.message, `${ask('Refused')}${RETRY} ${ASK_TAIL}`);
	for (const [slot, state, detail] of [
		['Stale', 'stale', { reason: 'stale' }],
		['Twin', 'refused', { reason: 'duplicate', errors: ['watch #1'], fix: 'This seed\'s `Twin` is linked on watch #1 already, and only that link counts: `/apmedia unlink` this one.' }],
		['Gone', 'orphaned', { reason: 'orphaned' }],
		['Live', 'active', null],
		['Other', 'refused', { reason: 'InvalidGame', errors: ['InvalidGame'], fix: 'That slot plays another game in this room, not Plex Media: `/apmedia unlink` it and link the room\'s Plex Media slot.' }],
		['Adopted', 'refused', { reason: 'InvalidPassword', errors: ['InvalidPassword'], fix: password, adopting: true }],
		['Fixless', 'refused', { reason: 'InvalidPassword', errors: [] }],
	]) {
		assert.strictEqual((await h.game.unlinkPreview(make(slot, state, detail))).message, `${ask(slot)} ${ASK_TAIL}`, slot);
	}
});

// The bug: a stale slot's retry that the new seed's room refused kept the old seed's progress, and
// the question offered a retry, which expects that old seed again and only goes stale.
test('a refusal met by a retry onto a new seed is offered no retry, and one on the slot\'s own seed is while its fix names one', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await bank1917(h, key);
	await settledPosts(h);
	const home = h.monitor.getWatch(0).target;
	const question = async () => (await h.game.unlinkPreview(key)).message;
	const adoptRefused = async (seedName, options, room) => {
		const server = await startApMediaServer({ seedName, slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START }, ...options });
		t.after(() => server.close());
		h.monitor.room = room;
		h.monitor.put(0, { target: server.target }, 'repointed');
		await waitFor(() => row(h, key).state === 'stale', `the stale state on ${seedName}`);
		assert.ok((await h.game.retry(key)).ok);
		await waitFor(() => row(h, key).state === 'refused', `the refusal on ${seedName}`);
		await h.game._internal.idle();
		const b = h.store.bindings.get(key);
		assert.deepStrictEqual([b.seedName, b.banked.length, b.stateDetail.adopting], [SEED, 8, true], seedName);
		return b.stateDetail;
	};
	const game = await adoptRefused('Seed_GAME', { slots: [{ name: SLOT, game: 'ChecksFinder' }, { name: 'Watcher', game: 'ChecksFinder' }] },
		{ known: true, slots: { [SLOT]: 'ChecksFinder', Watcher: 'ChecksFinder' } });
	assert.strictEqual(game.reason, 'InvalidGame');
	assert.ok(!(await question()).includes(RETRY), 'InvalidGame');
	const slot = await adoptRefused('Seed_SLOT', { slots: [{ name: 'Other', game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }] },
		{ known: true, slots: { Other: 'Plex Media', Watcher: 'ChecksFinder' } });
	assert.match(slot.fix, /no slot by that name/);
	assert.ok(!(await question()).includes(RETRY), 'no such slot');
	const locked = await adoptRefused('Seed_LOCKED', { password: 'room-test-only' }, ROOM);
	assert.deepStrictEqual([locked.reason, /`\/apmedia retry`/.test(locked.fix)], ['InvalidPassword', true]);
	assert.ok(!(await question()).includes(RETRY), 'InvalidPassword on the new seed');

	h.server.setPassword('room-test-only');
	h.monitor.room = ROOM;
	h.monitor.put(0, { target: home }, 'repointed');
	await waitFor(() => row(h, key).stateDetail && row(h, key).stateDetail.adopting === undefined, 'the refusal on its own seed');
	assert.strictEqual(row(h, key).stateDetail.reason, 'InvalidPassword');
	assert.ok((await question()).includes(RETRY), 'InvalidPassword on its own seed');
});

test('a slot whose only progress is a trap hold is asked, and one holding only switches or a seedless one is not', async (t) => {
	const h = await setup(t, { startGame: false });
	const make = (slot, fields) => h.store.bindings.put({ watchId: 0, slot, userId: OWNER, seedName: SEED, ...fields }).key;
	const waiting = await h.game.unlinkPreview(make('Waiting', { holdMs: 15 * MIN_MS }));
	assert.strictEqual(waiting.held.holds, 1);
	assert.strictEqual(waiting.message, `\`Waiting\` holds progress an unlink would drop: 1 trap hold not over yet. ${ASK_TAIL}`);
	const both = await h.game.unlinkPreview(make('Both', { holdUntil: h.clock + MIN_MS, expired: { [MATRIX_KEY]: h.clock + MIN_MS, [N1917_KEY]: h.clock - 1 } }));
	assert.strictEqual(both.held.holds, 2, 'a Buffering in force and the one title whose rights are still out');
	for (const [slot, fields] of [['Switches', { switches: { intro: true }, announce: false }], ['Over', { holdUntil: h.clock - 1, expired: { [MATRIX_KEY]: h.clock } }], ['Seedless', { seedName: null, banked: [1347000070] }]]) {
		const preview = await h.game.unlinkPreview(make(slot, fields));
		assert.strictEqual(preview.held, null, slot);
		assert.strictEqual(preview.ok, true);
	}
});

// --- keep or drop -----------------------------------------------------------------------------------

test('an unlink without keep is today\'s, and writes no record', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await bank1917(h, key);
	const gone = await h.game.unlink(key, OWNER);
	assert.deepStrictEqual([gone.ok, gone.message], [true, `Unlinked \`${SLOT}\`. Its 8 unsent checks went with it.`]);
	assert.strictEqual(h.store.bindings.get(key), null);
	assert.deepStrictEqual(kept(h), []);
	assert.strictEqual((await h.game.unlink(key, OWNER, { keep: true })).message, 'There is no such Plex Media slot.');
});

test('an unlink with keep whose record cannot be written leaves the slot linked with its client, and the archive as it was', async (t) => {
	const h = await setupOnDisk(t);
	const key = await linkSlot(h);
	await bank1917(h, key);
	const client = runtime(h, key).client;
	const older = {
		seedName: SEED, slot: SLOT, userId: OWNER, watchId: 0, archivedAt: h.clock - DAY,
		binding: { watchId: 0, slot: SLOT, userId: OWNER, seedName: SEED, banked: [N1917.ids[0]] },
	};
	assert.ok(h.store.archive.put(older), 'an older record of its own, as a restore whose removal failed leaves');
	fs.mkdirSync(`${h.archiveFile}.tmp`);
	const res = await h.game.unlink(key, OWNER, { keep: true });
	assert.deepStrictEqual([res.ok, res.message], [false, NOT_SAVED]);
	assert.ok(h.store.bindings.get(key), 'still linked');
	assert.strictEqual(runtime(h, key).client, client);
	assert.strictEqual(client.isReady, true);
	assert.deepStrictEqual(kept(h).map((r) => [r.archivedAt, r.binding.banked]), [[older.archivedAt, [N1917.ids[0]]]], 'the older record stays as it was');
	assert.ok(h.logger.lines.some((l) => l.level === 'warn' && l.text.includes(`the progress of ${SLOT} could not be kept`)), JSON.stringify(h.logger.lines));

	h.store.archive.put = () => { throw new Error('the disk is full'); };
	assert.strictEqual((await h.game.unlink(key, OWNER, { keep: true })).message, NOT_SAVED);
	assert.ok(h.logger.lines.some((l) => l.level === 'warn' && l.text.includes('the disk is full')));
	assert.ok(h.store.bindings.get(key));
	assert.strictEqual(kept(h).length, 1);
});

// The bug: the failed put had already pruned the archive in memory, so a keep that kept nothing still
// cost the oldest record its place.
test('a keep that cannot be written prunes nothing: another player\'s oldest record still comes back at their relink', async (t) => {
	const h = await setupOnDisk(t);
	const record = (seedName, userId, ageMs) => ({
		seedName, slot: SLOT, userId, watchId: 0, archivedAt: h.clock - ageMs,
		binding: { watchId: 0, slot: SLOT, userId, seedName, banked: [N1917.ids[0]] },
	});
	assert.ok(h.store.archive.put(record(SEED, FRIEND, 20 * 60 * MIN_MS)), 'the oldest of 20');
	for (let i = 0; i < 19; i += 1) assert.ok(h.store.archive.put(record(`Seed_OLD${i}`, OWNER, (19 - i) * 60 * MIN_MS)));
	const key = await linkSlot(h);
	await bank1917(h, key);
	fs.mkdirSync(`${h.archiveFile}.tmp`);
	assert.strictEqual((await h.game.unlink(key, OWNER, { keep: true })).message, NOT_SAVED);
	fs.rmdirSync(`${h.archiveFile}.tmp`);
	assert.strictEqual(kept(h).length, 20);
	assert.ok((await h.game.unlink(key, OWNER)).ok, 'then a drop');

	h.monitor.seeds[0] = SEED;
	const back = await relink(h, { user: FRIEND, by: OWNER });
	assert.strictEqual(back.notes.length, 1);
	assert.deepStrictEqual(h.store.bindings.get(key).banked, [N1917.ids[0]]);
	assert.strictEqual(kept(h).length, 19);
});

test('a slot unlinked with keep picks its progress up at the relink\'s first Connected, once, with no second welcome', async (t) => {
	const h = await setup(t, { sd: STRICT() });
	const key = await linkSlot(h);
	await h.game._internal.handleEvent(sessionSpan(N1917.rk, 0, N1917_MS));
	await h.game._internal.handleEvent(historyEvent(N1917.rk));
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 0, 16 * MIN_MS));
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 20 * MIN_MS, 31 * MIN_MS, h.clock));
	await receive(h, key, WILD);
	assert.ok((await h.game.redeem(key, 'Popcorn')).ok);
	await pushItems(h, key, Array(10).fill(POPCORN), (c) => c.snacks >= 10);
	assert.ok((await h.game.snackBar(key, { buy: 'fastForward' })).ok);
	assert.ok((await h.game.fastForward(key, 'movie|rk:2002')).ok);
	await waitFor(() => h.store.bindings.get(key).pending.length === 0, 'the sent checks counted');
	const before = h.store.bindings.get(key);
	assert.ok(before.told.titles[MATRIX_KEY] && before.told.titles[MATRIX_KEY].gap, 'the gap line was told');
	assert.deepStrictEqual([before.banked.length, before.wildUsed, before.ffUsed, before.snackSpent, before.trades, before.itemsSeen], [8, 1, 1, 10, 1, 14]);
	await settledPosts(h);

	const gone = await h.game.unlink(key, OWNER, { keep: true });
	assert.deepStrictEqual([gone.ok, gone.message], [true, KEPT_LINE(h.clock + 30 * DAY)]);
	assert.strictEqual(h.store.bindings.get(key), null);
	const record = h.store.archive.get(SEED, SLOT, OWNER);
	assert.deepStrictEqual([record.seedName, record.slot, record.userId, record.watchId, record.archivedAt], [SEED, SLOT, OWNER, 0, h.clock]);

	h.clock += 60 * MIN_MS;
	h.monitor.seeds[0] = SEED;
	const back = await relink(h);
	assert.deepStrictEqual(back.notes, [`Progress kept from its unlink <t:${Math.floor(record.archivedAt / 1000)}:R> comes back when it connects.`]);
	const after = h.store.bindings.get(key);
	for (const field of ['banked', 'redeemed', 'wildUsed', 'heard', 'itemsSeen', 'ffUsed', 'snackSpent', 'trades', 'bought', 'told', 'goalSent', 'welcomed', 'lastCredit', 'announce', 'switches', 'own', 'ownNoted', 'ownSeed', 'ownAt']) {
		assert.deepStrictEqual(after[field], record.binding[field], field);
	}
	assert.deepStrictEqual([after.ownSeed, after.ownAt], [SEED, after.lastCredit.at], 'own restored in step, not seeded again');
	assert.strictEqual(after.boundAt, h.clock, 'a binding of its own');
	assert.deepStrictEqual(await settledPosts(h), [`${RECYCLE} \`${SLOT}\` picked up its progress from before its unlink: 8 checks waiting, what was heard of 2 titles, 1 Wild Ticket used.`]);
	assert.deepStrictEqual(kept(h), [], 'the record is used up');
	assert.deepStrictEqual(restoredEvents(h), [{ slot: SLOT, pending: 0, banked: 8, held: 0, heard: 2 }]);
	assert.ok(h.logger.lines.some((l) => l.level === 'info' && l.text === `Plex Media: ${SLOT} picked up the progress kept from its unlink.`));
	assert.strictEqual(h.game._internal.standing(key, MATRIX_KEY).heard.gap.fromMs, 16 * MIN_MS, 'the kept heard ranges read as before');

	const client = runtime(h, key).client;
	for (const socket of h.server.clientsOn(1)) socket.socket.terminate();
	await waitFor(() => !client.connected, 'the drop');
	reconnectNow(client);
	await waitFor(() => client.connected && client.inventoryKnown, 'the reconnect');
	await h.game._internal.idle();
	assert.deepStrictEqual(await posts(h), [], 'nothing more at a reconnect');
	assert.strictEqual(restoredEvents(h).length, 1);
});

test('a trap pushed while the slot was unlinked with keep acts once after the relink, and not again after a reconnect', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await bank1917(h, key);
	await h.game.unlink(key, OWNER, { keep: true });
	h.server.pushItems(1, [{ item: BUFFERING, location: 999, player: 2, flags: 4 }]);
	await relink(h);
	assert.strictEqual(trapEvents(h).length, 1);
	assert.strictEqual(h.store.bindings.get(key).holdMs, 15 * MIN_MS);
	const lines = (await settledPosts(h)).join('\n').split('\n');
	assert.ok(lines.includes(`${HOURGLASS} \`${SLOT}\` got Buffering from \`Watcher\`: the checks of its next credit wait 15 minutes.`), lines.join('\n'));

	const client = runtime(h, key).client;
	for (const socket of h.server.clientsOn(1)) socket.socket.terminate();
	await waitFor(() => !client.connected, 'the drop');
	reconnectNow(client);
	await waitFor(() => client.connected && client.inventoryKnown, 'the reconnect');
	await h.game._internal.idle();
	assert.strictEqual(trapEvents(h).length, 1);
	assert.strictEqual(h.store.bindings.get(key).holdMs, 15 * MIN_MS);
});

// The bug: an unlink with keep archived the trap the runner was playing, and when the runner said it
// played, nothing took it off the record, so the relink played it again.
test('a trap in flight at an unlink with keep that the runner plays hits once in all, the relink included, and the one behind it once', async (t) => {
	const h = await trapSetup(t);
	const key = await linkSlot(h);
	await inFlight(h, key, [REWIND]);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	assert.deepStrictEqual(keptArmed(h), ['commercial_break', 'rewind']);
	h.runner.answer({ applied: true, line: 'the music pauses for 30 seconds', until: h.clock + 30000 });
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(keptArmed(h), ['rewind'], 'the one that played');
	assert.strictEqual(keptRecord(h).archivedAt, h.clock, 'the record keeps its own time');

	h.runner.answerAtOnce();
	h.clock += 60 * MIN_MS;
	await relink(h);
	h.trapTimers.fire(MIN_MS);
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(h.runner.applies, ['commercial_break', 'rewind']);
	assert.deepStrictEqual(trapEvents(h).filter((e) => e.outcome === 'hit').map((e) => e.trap), ['commercial_break', 'rewind']);
	assert.deepStrictEqual(hitLines(await settledPosts(h)), [`\u{1F3AC} \`${SLOT}\` got Commercial Break from \`Watcher\`: the music pauses for 30 seconds`]);
});

test('a trap in flight at an unlink with keep that the runner plays after the relink, before its first Connected, hits once', async (t) => {
	const h = await trapSetup(t);
	const key = await linkSlot(h);
	await inFlight(h, key);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	const target = h.monitor.getWatch(0).target;
	h.monitor.set(0, { target: NOWHERE });
	assert.ok((await h.game.link({ watchId: 0, slot: SLOT, userId: OWNER, by: OWNER })).ok);
	h.runner.answer({ applied: true, line: 'the music pauses for 30 seconds', until: h.clock + 30000 });
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(keptArmed(h), []);

	h.runner.answerAtOnce();
	h.monitor.set(0, { target });
	reconnectNow(runtime(h, key).client);
	await waitFor(() => row(h, key).inventoryKnown, 'the first Connected');
	h.trapTimers.fire(MIN_MS);
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(h.runner.applies, ['commercial_break']);
	assert.strictEqual(trapEvents(h).filter((e) => e.outcome === 'hit').length, 1);
});

test('a trap in flight at an unlink with keep that the runner calls busy stays kept and hits once after the relink', async (t) => {
	const h = await trapSetup(t);
	const key = await linkSlot(h);
	await inFlight(h, key);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	h.runner.answer({ applied: false, reason: 'busy' });
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(keptArmed(h), ['commercial_break'], 'still to hit');
	assert.deepStrictEqual(hitLines(await settledPosts(h)), []);

	h.runner.answerAtOnce();
	h.clock += 60 * MIN_MS;
	await relink(h);
	h.trapTimers.fire(MIN_MS);
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(h.runner.applies, ['commercial_break', 'commercial_break']);
	assert.strictEqual(trapEvents(h).filter((e) => e.outcome === 'hit').length, 1);
	assert.deepStrictEqual(hitLines(await settledPosts(h)), [`\u{1F3AC} \`${SLOT}\` got Commercial Break from \`Watcher\`: it played`]);
});

test('a slot unlinked with drop starts fresh at its relink and fires no backlog', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await bank1917(h, key);
	await h.game.unlink(key, OWNER, { keep: false });
	h.server.pushItems(1, [{ item: BUFFERING, location: 999, player: 2, flags: 4 }]);
	await relink(h);
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.banked, b.holdMs, b.itemsSeen], [[], 0, 4]);
	assert.strictEqual(trapEvents(h).length, 0);
	assert.ok((await settledPosts(h)).some((p) => p.startsWith('\u{1F3AC}')), 'a welcome of its own');
	assert.deepStrictEqual(restoredEvents(h), []);
});

test('heard credited inside the flush window comes back at the relink', async (t) => {
	const h = await setup(t, { sd: STRICT() });
	const key = await linkSlot(h);
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 0, 10 * MIN_MS));
	await h.game._internal.idle();
	assert.deepStrictEqual(h.store.bindings.get(key).heard, {}, 'not written yet');
	assert.ok((await h.game.unlinkPreview(key)).held, 'heard alone is progress');
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	await relink(h);
	assert.strictEqual(credit.heardThrough(h.store.bindings.get(key).heard[MATRIX_KEY], credit.HEARD_GAP_MS, 0), 10 * MIN_MS);
});

test('heard loaded on the new link before its first Connected gives way to the restore, so a play and a flush keep the kept ranges', async (t) => {
	const h = await setup(t, { sd: STRICT() });
	const key = await linkSlot(h);
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 0, 10 * MIN_MS));
	await h.game._internal.idle();
	await h.game.unlink(key, OWNER, { keep: true });
	const get = h.store.archive.get;
	h.store.archive.get = (...args) => {
		const rt = runtime(h, key);
		if (rt) rt.heard = {};
		return get.apply(h.store.archive, args);
	};
	await relink(h);
	h.store.archive.get = get;
	await h.game._internal.handleEvent(sessionSpan(MATRIX.rk, 10 * MIN_MS, 12 * MIN_MS));
	await h.game._internal.idle();
	h.timers.fire(60000);
	const ranges = h.store.bindings.get(key).heard[MATRIX_KEY];
	assert.strictEqual(credit.heardThrough(ranges, credit.HEARD_GAP_MS, 0), 12 * MIN_MS, JSON.stringify(ranges));
});

test('the checks the room counted while the slot was unlinked leave the kept lists, and the line and the event count without them', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await bank1917(h, key);
	await h.game.unlink(key, OWNER, { keep: true });
	h.server.checkFromElsewhere(1, N1917.ids.slice(0, 2));
	await settledPosts(h);
	await relink(h);
	assert.deepStrictEqual(h.store.bindings.get(key).banked, N1917.ids.slice(2));
	assert.deepStrictEqual(await settledPosts(h), [`${RECYCLE} \`${SLOT}\` picked up its progress from before its unlink: 6 checks waiting.`]);
	assert.deepStrictEqual(restoredEvents(h), [{ slot: SLOT, pending: 0, banked: 6, held: 0, heard: 0 }]);
});

test('a Buffering that ran out while the slot was unlinked ends at the restore and sends what it held', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await pushItems(h, key, [BUFFERING], (c) => c.traps.buffering >= 1);
	await h.game._internal.handleEvent(historyEvent(MATRIX.rk));
	await h.game._internal.idle();
	assert.deepStrictEqual([h.store.bindings.get(key).held.length, h.store.bindings.get(key).holdUntil], [9, h.clock + 15 * MIN_MS]);
	assert.strictEqual((await h.game.unlinkPreview(key)).held.holds, 1);
	await h.game.unlink(key, OWNER, { keep: true });
	await settledPosts(h);
	h.clock += 20 * MIN_MS;
	await relink(h);
	await waitFor(() => MATRIX.ids.every((id) => h.server.checkedOf(1).has(id)), 'the held checks sent');
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.held, b.holdUntil], [[], null]);
	assert.deepStrictEqual((await settledPosts(h)).join('\n').split('\n'), [
		`${RECYCLE} \`${SLOT}\` picked up its progress from before its unlink: 9 checks waiting.`,
		`${HOURGLASS} \`${SLOT}\`: Buffering is over, 9 checks sent.`,
	]);
});

// The bug: the restore wrote the record's announce flag and switches over the ones the player set on
// the new link while its room could not be reached yet.
test('an announce off and switches set on the new link before its first Connected stay, and the rest comes back', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await bank1917(h, key);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	await settledPosts(h);
	const target = h.monitor.getWatch(0).target;
	h.monitor.set(0, { target: NOWHERE });
	h.monitor.seeds[0] = SEED;
	const res = await h.game.link({ watchId: 0, slot: SLOT, userId: OWNER, by: OWNER });
	assert.ok(res.ok, res.message);
	assert.strictEqual(res.notes.length, 1);
	assert.ok((await h.game.setAnnounce(key, 'off')).ok);
	assert.ok((await h.game.setSwitch(key, 'intro', 'on', { by: OWNER })).ok);
	assert.strictEqual(h.store.bindings.get(key).seedName, null, 'not connected yet');

	h.monitor.set(0, { target });
	reconnectNow(runtime(h, key).client);
	await waitFor(() => row(h, key).inventoryKnown, 'the first Connected');
	await h.game._internal.idle();
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.announce, b.switches, b.banked.length], [false, { intro: true }, 8]);
	assert.strictEqual(restoredEvents(h).length, 1);
	assert.deepStrictEqual(await settledPosts(h), [], 'announcements are off');
});

test('the kept announce off and switches come back to a new link with its defaults, and a setting the new link made either way wins', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	assert.ok((await h.game.setAnnounce(key, 'off')).ok);
	assert.ok((await h.game.setSwitch(key, 'intro', 'on', { by: OWNER })).ok);
	await bank1917(h, key);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	await relink(h);
	assert.deepStrictEqual([h.store.bindings.get(key).announce, h.store.bindings.get(key).switches], [false, { intro: true }], 'as the record');

	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	const target = h.monitor.getWatch(0).target;
	h.monitor.set(0, { target: NOWHERE });
	assert.ok((await h.game.link({ watchId: 0, slot: SLOT, userId: OWNER, by: OWNER })).ok);
	assert.ok((await h.game.setSwitch(key, 'intro', 'on', { by: OWNER })).ok);
	assert.ok((await h.game.setSwitch(key, 'intro', 'off', { by: OWNER })).ok);
	assert.deepStrictEqual(h.store.bindings.get(key).switches, { intro: false }, 'an off of its own');
	assert.ok((await h.game.setAnnounce(key, 'on')).ok);
	h.monitor.set(0, { target });
	reconnectNow(runtime(h, key).client);
	await waitFor(() => row(h, key).inventoryKnown, 'the first Connected');
	await h.game._internal.idle();
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.announce, b.switches, b.banked.length], [true, { intro: false }, 8], 'an announce turned on there');
});

// The bug: on a link with no seed yet, `announce on` read the same as the default, and a switch set
// to what it already was stored nothing, so the restore put the record's settings back over both.
test('an announce turned on and a switch turned off on the new link before its first Connected stay, though each is the default', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	assert.ok((await h.game.setAnnounce(key, 'off')).ok);
	assert.ok((await h.game.setSwitch(key, 'intro', 'on', { by: OWNER })).ok);
	await bank1917(h, key);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	await settledPosts(h);
	const target = h.monitor.getWatch(0).target;
	h.monitor.set(0, { target: NOWHERE });
	assert.ok((await h.game.link({ watchId: 0, slot: SLOT, userId: OWNER, by: OWNER })).ok);
	assert.strictEqual((await h.game.setAnnounce(key, 'on')).message, `Announcements for \`${SLOT}\` are on.`);
	assert.strictEqual((await h.game.setSwitch(key, 'intro', 'off', { by: OWNER })).message, `\`intro\` is already off for \`${SLOT}\`.`);
	assert.deepStrictEqual(h.store.bindings.get(key).switches, { intro: false }, 'the off is stored');
	assert.deepStrictEqual(h.events.filter((e) => e.kind === 'apmedia-switch').map((e) => e.on), [true], 'and no switch event for it');

	h.monitor.set(0, { target });
	reconnectNow(runtime(h, key).client);
	await waitFor(() => row(h, key).inventoryKnown, 'the first Connected');
	await h.game._internal.idle();
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.announce, b.switches, b.banked.length], [true, { intro: false }, 8]);
	assert.ok((await settledPosts(h)).some((p) => p.includes(RECYCLE)), 'the restored line is announced');
});

test('a switch set to what it is on a slot that has its seed stores nothing, as before', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	assert.strictEqual((await h.game.setSwitch(key, 'intro', 'off', { by: OWNER })).message, `\`intro\` is already off for \`${SLOT}\`.`);
	assert.deepStrictEqual(h.store.bindings.get(key).switches, {});
});

test('a stale slot whose retry adopts a seed with a record keeps the settings it made on the other seed', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await bank1917(h, key);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	const other = await startApMediaServer({ seedName: 'Seed_OTHER', slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START } });
	t.after(() => other.close());
	const home = h.monitor.getWatch(0).target;
	h.monitor.put(0, { target: other.target }, 'repointed');
	await relink(h);
	assert.strictEqual(h.store.bindings.get(key).seedName, 'Seed_OTHER');
	assert.ok((await h.game.setAnnounce(key, 'off')).ok);
	assert.ok((await h.game.setSwitch(key, 'intro', 'on', { by: OWNER })).ok);

	h.monitor.put(0, { target: home }, 'repointed');
	await waitFor(() => row(h, key).state === 'stale', 'the stale state');
	assert.ok((await h.game.retry(key)).ok);
	await waitFor(() => row(h, key).seedName === SEED && row(h, key).inventoryKnown, 'the adopting retry');
	await h.game._internal.idle();
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.announce, b.switches, b.banked.length], [false, { intro: true }, 8]);
	assert.strictEqual(restoredEvents(h).length, 1);
});

test('a stale slot whose retry adopts a seed with a record keeps an announce it turned on on the other seed', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	assert.ok((await h.game.setAnnounce(key, 'off')).ok);
	await bank1917(h, key);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	const other = await startApMediaServer({ seedName: 'Seed_OTHER', slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START } });
	t.after(() => other.close());
	const home = h.monitor.getWatch(0).target;
	h.monitor.put(0, { target: other.target }, 'repointed');
	await relink(h);
	assert.ok((await h.game.setAnnounce(key, 'on')).ok);

	h.monitor.put(0, { target: home }, 'repointed');
	await waitFor(() => row(h, key).state === 'stale', 'the stale state');
	assert.ok((await h.game.retry(key)).ok);
	await waitFor(() => row(h, key).seedName === SEED && row(h, key).inventoryKnown, 'the adopting retry');
	await h.game._internal.idle();
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.announce, b.banked.length], [true, 8]);
	assert.strictEqual(restoredEvents(h).length, 1);
});

// --- Plex history played while the slot was unlinked -----------------------------------------------
//
// The bug: a keep restored backfillSeed, so the relink read no history, and the poll had marked seen
// what it read meanwhile for another slot on the same Plex account; a drop read the whole seed.

const AFTER_S = AFTER / 1000;
// A keep made while the slot counted reads from a window before its mark and skips what the poll had
// read by the unlink (7.6): gapFromS stays the second after the mark, as wave 2 wrote it, gapWindowS
// is a window back, and the read starts at the seed's start here, which the window reaches past.
const GAP_S = AFTER_S - require('../helpers/apMediaWatch.js').WINDOW_S;
const SEED_S = FIXTURE.generated_at;
// The read a keep with its mark at AFTER_S owes: [gapFromS, gapWindowS].
const OWED = [AFTER_S + 1, GAP_S];
const owedOf = (h, key) => {
	const b = h.store.bindings.get(key);
	return [b.gapFromS, b.gapWindowS];
};
const TWO_ROOM = { known: true, slots: { [SLOT]: 'Plex Media', Watcher: 'ChecksFinder', ZackTwo: 'Plex Media' } };
const TWO_SLOTS = {
	slots: [{ name: SLOT, game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }, { name: 'ZackTwo', game: 'Plex Media' }],
	slotData: { 1: slotData(), 3: slotData() },
	locations: { 1: ALL_LOCATIONS, 3: ALL_LOCATIONS },
	startInventory: { 1: START, 3: START },
};
let historyRows = 0;
const play = (h, rk, viewedAtS, accountId = 1) => h.pms.rows.push({ historyKey: `/status/sessions/history/${historyRows += 1}`, ratingKey: String(rk), viewedAt: viewedAtS, accountID: accountId });
const earnedOf = (h, key, ids) => {
	const b = h.store.bindings.get(key);
	const checked = h.server.checkedOf(1);
	return ids.filter((id) => checked.has(id) || b.pending.includes(id) || b.banked.includes(id) || b.held.includes(id)).length;
};
const matrixEarned = (h, key) => earnedOf(h, key, MATRIX.ids);

async function poll(h) {
	await h.game._internal.watcher().pollHistory();
	await h.game._internal.idle();
}

/** Every backfill the game starts from now on, with its floor and the promise of its end. */
function backfills(h) {
	const watcher = h.game._internal.watcher();
	const real = watcher.backfill;
	const reads = [];
	watcher.backfill = (opts) => {
		const done = real(opts);
		reads.push({ floorS: opts.floorS, done });
		return done;
	};
	return reads;
}

async function readsDone(h, reads) {
	await Promise.all(reads.map((r) => r.done.catch(() => {})));
	await h.game._internal.idle();
}

for (const keep of [true, false]) {
	test(`a play made while the slot was unlinked with ${keep ? 'keep' : 'drop'}, and read meanwhile for another slot on the account, counts at the relink`, async (t) => {
		const h = await setup(t, { room: TWO_ROOM, server: TWO_SLOTS });
		const key = await linkSlot(h);
		await linkSlot(h, { slot: 'ZackTwo' });
		play(h, N1917.rk, AFTER_S);
		await poll(h);
		assert.strictEqual(h.store.bindings.get(key).banked.length, 8);
		assert.ok((await h.game.unlink(key, OWNER, { keep })).ok);
		if (keep) assert.strictEqual(keptRecord(h).creditedToS, AFTER_S, 'the mark the poll had reached');

		h.clock += 2 * 60 * MIN_MS;
		play(h, MATRIX.rk, AFTER_S + 3600);
		await poll(h);
		assert.ok(h.store.marks.get(1).seen.length >= 2, 'the poll read it for ZackTwo and marked it seen');
		const reads = backfills(h);
		await relink(h);
		await readsDone(h, reads);
		assert.deepStrictEqual(reads.map((r) => r.floorS), [SEED_S], 'a keep reads a window back from its mark, here from the start of the seed');
		assert.strictEqual(matrixEarned(h, key), MATRIX.ids.length);
		assert.strictEqual(h.store.bindings.get(key).backfillSeed, SEED);
		await poll(h);
		assert.strictEqual(matrixEarned(h, key), MATRIX.ids.length);
	});
}

test('with no other slot on the account, a play both the relink\'s read and the next poll deliver is credited once', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	play(h, N1917.rk, AFTER_S);
	await poll(h);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	h.clock += 2 * 60 * MIN_MS;
	play(h, MATRIX.rk, AFTER_S + 3600);
	await poll(h);
	const reads = backfills(h);
	await relink(h);
	await readsDone(h, reads);
	assert.deepStrictEqual(reads.map((r) => r.floorS), [SEED_S]);
	await poll(h);
	assert.strictEqual(matrixEarned(h, key), MATRIX.ids.length);
	const credits = h.events.filter((e) => e.kind === 'apmedia-credit' && e.source === 'history' && /Matrix/.test(e.title));
	assert.strictEqual(credits.length, 1, JSON.stringify(credits));
	const sent = h.server.received.filter((p) => p.cmd === 'LocationChecks').flatMap((p) => p.locations).filter((id) => MATRIX.ids.includes(id));
	assert.strictEqual(sent.length, MATRIX.ids.length, 'each check sent once');
});

test('under locked_watches ignore, a play the slot saw while its title was locked is not credited by the relink\'s read', async (t) => {
	const h = await setup(t, { sd: slotData({ locked_watches: 'ignore' }) });
	const key = await linkSlot(h);
	play(h, N1917.rk, AFTER_S);
	await poll(h);
	await receive(h, key, WILD);
	assert.ok((await h.game.redeem(key, 'Popcorn')).ok);
	const earned1917 = () => {
		const b = h.store.bindings.get(key);
		return N1917.ids.filter((id) => h.server.checkedOf(1).has(id) || b.pending.includes(id) || b.banked.includes(id) || b.held.includes(id)).length;
	};
	assert.strictEqual(earned1917(), 0, 'locked when it was played');
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	assert.strictEqual(keptRecord(h).creditedToS, AFTER_S);
	h.server.pushItems(1, [{ item: N1917.unit, location: 999, player: 2, flags: 1 }]);

	const reads = backfills(h);
	await relink(h);
	await readsDone(h, reads);
	assert.ok(runtime(h, key).counts.units.get(N1917.unit) > 0, 'open now');
	assert.deepStrictEqual(reads.map((r) => r.floorS), [SEED_S]);
	await poll(h);
	assert.strictEqual(earned1917(), 0);
});

// The bug (final review C16): the restore wrote the window's start into gapFromS, which 505c69c reads
// as wave 2's floor with no skip, so after a rollback an owed read took the whole window again and
// credited a play that had earned nothing when it was made.
test('an owed 7.6 read keeps wave 2\'s gapFromS, so a rollback\'s read starts at the mark and credits nothing locked; this code\'s read still skips what the unlink had read', async (t) => {
	const h = await setup(t, { sd: slotData({ locked_watches: 'ignore' }) });
	const key = await linkSlot(h);
	play(h, N1917.rk, AFTER_S);
	await poll(h);
	await receive(h, key, WILD);
	assert.ok((await h.game.redeem(key, 'Popcorn')).ok);
	assert.strictEqual(earnedOf(h, key, N1917.ids), 0, 'locked when it was played');
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	const seenKeys = keptRecord(h).seenKeys;
	assert.strictEqual(seenKeys.length, 1);
	h.server.pushItems(1, [{ item: N1917.unit, location: 999, player: 2, flags: 1 }]);
	const reads = backfills(h);
	h.pms.fail = 'Plex is restarting';
	await relink(h);
	await readsDone(h, reads);
	h.pms.fail = null;
	assert.ok(runtime(h, key).counts.units.get(N1917.unit) > 0, 'open now');
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.gapFromS, b.gapWindowS, b.gapSkip], [...OWED, seenKeys], 'the read is owed');

	// 505c69c's read of this binding: from max(the seed's start, gapFromS), with no skip.
	const delivered = [];
	await h.game._internal.watcher().backfill({
		accountId: 1,
		floorS: Math.max(SEED_S, b.gapFromS),
		deliver: (event) => {
			delivered.push(event.ratingKey);
			return h.game._internal.handleEvent(event, key);
		},
	});
	await h.game._internal.idle();
	assert.deepStrictEqual([delivered, earnedOf(h, key, N1917.ids)], [[], 0]);

	h.game.stop();
	h.game.start({ discord: h.discord, bot: h.bot });
	await waitFor(() => reads.length === 3, 'this code\'s read at the start');
	await readsDone(h, reads);
	await waitFor(() => row(h, key).inventoryKnown, 'back after the restart');
	await h.game._internal.idle();
	assert.deepStrictEqual(reads.map((r) => r.floorS), [SEED_S, AFTER_S + 1, SEED_S], 'the relink\'s, 505c69c\'s, then this code\'s from the window');
	assert.strictEqual(earnedOf(h, key, N1917.ids), 0, 'the play the unlink had read is skipped');
	assert.deepStrictEqual([...owedOf(h, key), h.store.bindings.get(key).gapSkip], [null, null, null], 'the read ended');
});

test('a slot stale at its unlink with keep has the stretch since it stopped counting read at the relink', async (t) => {
	const h = await setup(t, { room: TWO_ROOM });
	const second = await startApMediaServer({
		seedName: 'Seed_OTHER', slots: [{ name: 'ZackTwo', game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }],
		slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START },
	});
	t.after(() => second.close());
	h.monitor.set(1, { target: second.target });
	const key = await linkSlot(h);
	const two = await h.game.link({ watchId: 1, slot: 'ZackTwo', userId: OWNER, by: OWNER });
	await waitFor(() => row(h, two.binding.key).inventoryKnown, 'the second room');
	play(h, N1917.rk, AFTER_S);
	await poll(h);
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8);

	const moved = await startApMediaServer({ seedName: 'Seed_NEW', slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START } });
	t.after(() => moved.close());
	const home = h.monitor.getWatch(0).target;
	h.clock += 60 * MIN_MS;
	h.monitor.put(0, { target: moved.target }, 'repointed');
	await waitFor(() => row(h, key).state === 'stale', 'the stale state');
	const staleS = Math.floor(h.store.bindings.get(key).stateDetail.at / 1000);
	h.clock += 60 * MIN_MS;
	play(h, MATRIX.rk, staleS + 1800);
	await poll(h);
	assert.ok(h.store.marks.get(1).newestViewedAt >= staleS + 1800, 'read for the other room');
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	assert.strictEqual(keptRecord(h).creditedToS, staleS - 1);
	assert.strictEqual(keptRecord(h).seenKeys, null, 'a slot that had stopped counting keeps no keys, so wave 2\'s read stays (7.6)');

	h.monitor.put(0, { target: home }, 'repointed');
	const reads = backfills(h);
	await relink(h);
	await readsDone(h, reads);
	assert.deepStrictEqual(reads.map((r) => r.floorS), [staleS]);
	assert.strictEqual(matrixEarned(h, key), MATRIX.ids.length);
});

// The bug (wave 2's final verify, game issue 2): a row that reached Plex late with an older viewedAt
// (an offline Plexamp play), dated before the unlink's mark and read by the poll meanwhile for
// another slot of the account, was never credited to the restored slot.
test('a row that reaches Plex late, dated before the unlink\'s mark and read meanwhile for another slot, counts once at the relink (7.6)', async (t) => {
	const h = await setup(t, { room: TWO_ROOM, server: TWO_SLOTS });
	const key = await linkSlot(h);
	await linkSlot(h, { slot: 'ZackTwo' });
	play(h, N1917.rk, AFTER_S);
	await poll(h);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	assert.deepStrictEqual(keptRecord(h).seenKeys, h.store.marks.get(1).seen, 'the window the poll had read');
	h.clock += 2 * 60 * MIN_MS;
	play(h, MATRIX.rk, AFTER_S - 3600);
	await poll(h);
	assert.strictEqual(h.store.marks.get(1).seen.length, 2, 'read for ZackTwo and marked seen');
	const reads = backfills(h);
	await relink(h);
	await readsDone(h, reads);
	assert.strictEqual(matrixEarned(h, key), MATRIX.ids.length);
	assert.deepStrictEqual([...owedOf(h, key), h.store.bindings.get(key).gapSkip], [null, null, null], 'the read ended');
	await poll(h);
	const credits = h.events.filter((e) => e.kind === 'apmedia-credit' && e.slot === SLOT && e.source === 'history');
	assert.deepStrictEqual(credits.map((e) => e.title), ['1917', 'The Matrix (1999)'], 'each row once: 1917 before the unlink, the late row at the relink');
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8);
});

test('a window past the archive\'s cap keeps no keys, and the restore reads from the mark on (7.6)', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	play(h, N1917.rk, AFTER_S);
	await poll(h);
	const mark = h.store.marks.get(1);
	h.store.marks.set(1, { ...mark, seen: [...mark.seen, ...Array.from({ length: h.store.archive.seenMax }, (_, i) => `/status/sessions/history/x${i}`)] });
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	assert.strictEqual(keptRecord(h).seenKeys, null);
	const reads = backfills(h);
	await relink(h);
	await readsDone(h, reads);
	assert.deepStrictEqual(reads.map((r) => r.floorS), [AFTER_S + 1]);
});

test('a record no Plex history had reached reads the whole seed at the relink once the account has a mark', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	assert.strictEqual(h.store.marks.get(1), null, 'no poll yet');
	assert.strictEqual(h.store.bindings.get(key).backfillSeed, SEED, 'the poll was to read it from the floor');
	await bank1917(h, key);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	assert.strictEqual(keptRecord(h).creditedToS, null);

	play(h, MATRIX.rk, AFTER_S + 3600);
	h.store.marks.set(1, { newestViewedAt: AFTER_S + 3600, seen: [`/status/sessions/history/${historyRows}`] });
	const reads = backfills(h);
	await relink(h);
	await readsDone(h, reads);
	assert.deepStrictEqual(reads.map((r) => r.floorS), [FIXTURE.generated_at]);
	assert.strictEqual(matrixEarned(h, key), MATRIX.ids.length);
	assert.strictEqual(h.store.bindings.get(key).backfillSeed, SEED);
});

test('a relink of a slot whose player has no consented Plex account reads no history', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h, { user: FRIEND });
	assert.ok((await h.game.creditManual(key, '1917')).ok);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	assert.strictEqual(h.store.archive.get(SEED, SLOT, FRIEND).creditedToS, null);
	h.store.marks.set(1, { newestViewedAt: AFTER_S, seen: [] });
	const reads = backfills(h);
	await relink(h, { user: FRIEND, by: OWNER });
	await h.game._internal.idle();
	assert.deepStrictEqual(reads, []);
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8, 'the rest came back');
});

// The bug: that read ran once, from memory: one that failed, or was still out when the bot stopped,
// lost those plays for good, while a drop's read of the whole seed is tried again until it ends.

const OFF_LIST = 9999;

/** ZackPlex with 1917 banked, unlinked with keep; The Matrix played meanwhile, and read for ZackTwo. */
async function gapSetup(t, { offList = false } = {}) {
	const h = await setup(t, { room: TWO_ROOM, server: TWO_SLOTS });
	const key = await linkSlot(h);
	await linkSlot(h, { slot: 'ZackTwo' });
	play(h, N1917.rk, AFTER_S);
	await poll(h);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	h.clock += 2 * 60 * MIN_MS;
	if (offList) play(h, OFF_LIST, AFTER_S + 1800);
	play(h, MATRIX.rk, AFTER_S + 3600);
	await poll(h);
	return { h, key };
}

async function restartGame(h, reads) {
	h.game.stop();
	h.game.start({ discord: h.discord, bot: h.bot });
	await waitFor(() => reads.length === 2, 'the read at the start');
	await readsDone(h, reads);
	await waitFor(() => h.game.status().bindings.every((r) => r.inventoryKnown), 'both back after the restart');
	await h.game._internal.idle();
}

test('a keep\'s read of the history the slot missed that fails is read again at the next start', async (t) => {
	const { h, key } = await gapSetup(t);
	const reads = backfills(h);
	h.pms.fail = 'Plex is restarting';
	await relink(h);
	await readsDone(h, reads);
	h.pms.fail = null;
	assert.strictEqual(matrixEarned(h, key), 0);
	assert.deepStrictEqual(owedOf(h, key), OWED, 'kept for the next try');
	assert.ok(h.logger.lines.some((l) => l.level === 'warn' && l.text.includes(`could not read the Plex history of ${SLOT}`)), JSON.stringify(h.logger.lines));

	await restartGame(h, reads);
	assert.deepStrictEqual(reads.map((r) => r.floorS), [SEED_S, SEED_S]);
	assert.strictEqual(matrixEarned(h, key), MATRIX.ids.length);
	assert.strictEqual(h.store.bindings.get(key).gapFromS, null, 'read');
});

test('a keep\'s read still out when the bot process stops is read by the next process', async (t) => {
	const { h, key } = await gapSetup(t);
	h.game._internal.watcher().backfill = () => new Promise(() => {});
	await relink(h);
	assert.deepStrictEqual(owedOf(h, key), OWED);
	h.game.stop();
	h.game = h.make();
	h.game.start({ discord: h.discord, bot: h.bot });
	const reads = backfills(h);
	await waitFor(() => reads.length === 1, 'the read of the next process');
	await readsDone(h, reads);
	assert.deepStrictEqual(reads.map((r) => r.floorS), [SEED_S]);
	assert.strictEqual(matrixEarned(h, key), MATRIX.ids.length);
	assert.strictEqual(h.store.bindings.get(key).gapFromS, null);
	await waitFor(() => h.game.status().bindings.every((r) => r.inventoryKnown), 'both connected');
	await h.game._internal.idle();
});

test('a Plex read that fails for one row of that history holds back none of the rows after it, and the read is tried again', async (t) => {
	const { h, key } = await gapSetup(t, { offList: true });
	const real = h.pms.metadata;
	let failures = 0;
	h.pms.metadata = async (rk) => {
		if (Number(rk) === OFF_LIST && failures === 0) {
			failures += 1;
			throw new Error('Plex answered 500');
		}
		return real(rk);
	};
	const reads = backfills(h);
	await relink(h);
	await readsDone(h, reads);
	assert.strictEqual(failures, 1);
	assert.strictEqual(matrixEarned(h, key), MATRIX.ids.length, 'the row after it counted');
	assert.deepStrictEqual(owedOf(h, key), OWED, 'tried again later');

	await restartGame(h, reads);
	assert.strictEqual(h.store.bindings.get(key).gapFromS, null);
	assert.strictEqual(matrixEarned(h, key), MATRIX.ids.length);
});

test('a second keep of the slot reads its own stretch at its relink', async (t) => {
	const { h, key } = await gapSetup(t);
	const reads = backfills(h);
	await relink(h);
	await readsDone(h, reads);
	assert.strictEqual(matrixEarned(h, key), MATRIX.ids.length);
	assert.ok((await h.game.unlink(key, OWNER, { keep: true })).ok);
	assert.strictEqual(keptRecord(h).creditedToS, AFTER_S + 3600);
	h.clock += 2 * 60 * MIN_MS;
	play(h, 2002, AFTER_S + 7200);
	await poll(h);
	await relink(h);
	await readsDone(h, reads);
	assert.deepStrictEqual(reads.map((r) => r.floorS), [SEED_S, SEED_S]);
	assert.strictEqual(earnedOf(h, key, HALLOWEEN.ids), HALLOWEEN.ids.length);
});

test('a relink made while the player\'s consent is not in force reads the stretch once they accept', async (t) => {
	const h = await setup(t, { room: TWO_ROOM, server: TWO_SLOTS });
	assert.ok((await h.game.linkAccount(FRIEND, { accountId: 7, name: 'Friend', by: OWNER })).ok);
	assert.ok((await h.game.grantConsent(FRIEND)).ok);
	const key = await linkSlot(h, { user: FRIEND });
	await linkSlot(h, { user: FRIEND, slot: 'ZackTwo' });
	play(h, N1917.rk, AFTER_S, 7);
	await poll(h);
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8);
	assert.ok((await h.game.unlink(key, FRIEND, { keep: true })).ok);
	h.clock += 2 * 60 * MIN_MS;
	play(h, MATRIX.rk, AFTER_S + 3600, 7);
	await poll(h);
	h.store.accounts.patch(FRIEND, { consent: 'pending' });

	const reads = backfills(h);
	await relink(h, { user: FRIEND, by: OWNER });
	assert.deepStrictEqual(reads, [], 'nothing read without consent');
	assert.deepStrictEqual(owedOf(h, key), OWED);
	assert.ok((await h.game.grantConsent(FRIEND)).ok);
	await waitFor(() => reads.length === 1, 'the read at the consent');
	await readsDone(h, reads);
	assert.strictEqual(reads[0].floorS, SEED_S);
	assert.strictEqual(matrixEarned(h, key), MATRIX.ids.length);
});

test('a read still owed when the account has no history mark any more is left to the poll, which reads from the floor', async (t) => {
	const { h, key } = await gapSetup(t);
	const reads = backfills(h);
	h.pms.fail = 'Plex is restarting';
	await relink(h);
	await readsDone(h, reads);
	h.pms.fail = null;
	assert.deepStrictEqual(owedOf(h, key), OWED);
	h.store.marks.remove(1);
	h.game.stop();
	h.game.start({ discord: h.discord, bot: h.bot });
	await waitFor(() => h.game.status().bindings.every((r) => r.inventoryKnown), 'both back after the restart');
	await h.game._internal.idle();
	assert.strictEqual(reads.length, 1, 'no second read');
	assert.deepStrictEqual([...owedOf(h, key), h.store.bindings.get(key).gapSkip], [null, null, null]);
	await poll(h);
	assert.strictEqual(matrixEarned(h, key), MATRIX.ids.length);
});

test('a slot that takes a new seed on drops the read it still owed its old one', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	h.store.bindings.patch(key, { gapFromS: AFTER_S + 1, gapWindowS: GAP_S, gapSkip: ['/status/sessions/history/1'] });
	const fresh = await startApMediaServer({ seedName: 'Seed_NEW', slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START } });
	t.after(() => fresh.close());
	h.monitor.put(0, { target: fresh.target }, 'repointed');
	await waitFor(() => row(h, key).state === 'stale', 'the stale state');
	assert.strictEqual(h.store.bindings.get(key).gapFromS, AFTER_S + 1);
	assert.ok((await h.game.retry(key)).ok);
	await waitFor(() => row(h, key).seedName === 'Seed_NEW' && row(h, key).inventoryKnown, 'the new seed');
	await h.game._internal.idle();
	assert.deepStrictEqual([...owedOf(h, key), h.store.bindings.get(key).gapSkip], [null, null, null]);
});

// --- whose progress comes back ----------------------------------------------------------------------

test('the owner unlinking a friend\'s slot keeps it for the friend: the owner\'s own link does not pick it up, the friend\'s does', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h, { user: FRIEND });
	assert.ok((await h.game.creditManual(key, '1917')).ok);
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8);
	const ask = `\`${SLOT}\` holds progress an unlink would drop: 8 checks banked.`;
	assert.strictEqual((await h.game.unlinkPreview(key, { by: OWNER })).message,
		`${ask} An unlink can keep that progress 30 days, for <@${FRIEND}>'s next link of this slot on the same seed, or drop it.`);
	for (const by of [FRIEND, null, undefined]) assert.strictEqual((await h.game.unlinkPreview(key, { by })).message, `${ask} ${ASK_TAIL}`, String(by));
	assert.strictEqual((await h.game.unlinkPreview(key)).message, `${ask} ${ASK_TAIL}`);
	const gone = await h.game.unlink(key, OWNER, { keep: true });
	assert.strictEqual(gone.message, `Unlinked \`${SLOT}\`. Its progress is kept until <t:${Math.floor((h.clock + 30 * DAY) / 1000)}:D>: <@${FRIEND}>'s next link of this slot on the same seed picks it up.`);
	assert.deepStrictEqual(kept(h).map((r) => r.userId), [FRIEND], 'the slot\'s player, never whoever unlinked it');

	await relink(h, { user: OWNER });
	assert.deepStrictEqual(h.store.bindings.get(key).banked, []);
	assert.strictEqual(kept(h).length, 1, 'still the friend\'s');
	await h.game.unlink(key, OWNER);

	await relink(h, { user: FRIEND, by: OWNER });
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8, 'the owner relinking it for the friend');
	assert.deepStrictEqual(kept(h), []);
	await h.game.unlink(key, OWNER, { keep: true });

	await relink(h, { user: FRIEND, by: FRIEND });
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8, 'the friend\'s own relink');
	assert.strictEqual(restoredEvents(h).length, 2);
	assert.strictEqual((await h.game.unlink(key, FRIEND, { keep: true })).message, KEPT_LINE(h.clock + 30 * DAY), 'the player\'s own unlink');
	await relink(h, { user: FRIEND, by: FRIEND });
	assert.strictEqual((await h.game.unlink(key, null, { keep: true })).message, KEPT_LINE(h.clock + 30 * DAY), 'no asker given');
});

test('a record of another user, of another seed, or 31 days old is not picked up', async (t) => {
	const h = await setup(t);
	const record = (over, banked) => ({
		seedName: SEED, slot: SLOT, userId: OWNER, watchId: 0, archivedAt: h.clock,
		binding: { watchId: 0, slot: SLOT, userId: over.userId || OWNER, seedName: over.seedName || SEED, banked },
		...over,
	});
	assert.ok(h.store.archive.put(record({ userId: FRIEND }, [N1917.ids[0]])));
	assert.ok(h.store.archive.put(record({ seedName: 'Seed_OTHER' }, [N1917.ids[1]])));
	assert.ok(h.store.archive.put(record({ archivedAt: h.clock - 31 * DAY }, [N1917.ids[2]])));
	const key = await linkSlot(h);
	assert.deepStrictEqual(h.store.bindings.get(key).banked, []);
	assert.ok((await settledPosts(h)).every((p) => !p.includes(RECYCLE)));
	assert.deepStrictEqual(kept(h).map((r) => [r.userId, r.seedName]), [[FRIEND, SEED], [OWNER, 'Seed_OTHER']]);
	assert.deepStrictEqual(restoredEvents(h), []);
});

test('a slot already on its seed takes no record over its own progress at a reconnect', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await bank1917(h, key);
	assert.ok(h.store.archive.put({
		seedName: SEED, slot: SLOT, userId: OWNER, watchId: 0, archivedAt: h.clock,
		binding: { watchId: 0, slot: SLOT, userId: OWNER, seedName: SEED, banked: [N1917.ids[0]], wildUsed: 2 },
	}), 'a record left behind, as one whose removal failed would be');
	await settledPosts(h);
	const client = runtime(h, key).client;
	for (const socket of h.server.clientsOn(1)) socket.socket.terminate();
	await waitFor(() => !client.connected, 'the drop');
	reconnectNow(client);
	await waitFor(() => client.connected && client.inventoryKnown, 'the reconnect');
	await h.game._internal.idle();
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.banked.length, b.wildUsed], [8, 0]);
	assert.strictEqual(kept(h).length, 1);
	assert.deepStrictEqual(await posts(h), []);
});

// The bug: a drop left such a record alone, and the next link restored the progress just dropped,
// with its older item cursor, so items after it acted again.
test('an unlink that keeps nothing takes a record of the slot left behind with it, and another user\'s record stays', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await bank1917(h, key);
	const leftover = (userId) => h.store.archive.put({
		seedName: SEED, slot: SLOT, userId, watchId: 0, archivedAt: h.clock,
		binding: { watchId: 0, slot: SLOT, userId, seedName: SEED, banked: [N1917.ids[0]], wildUsed: 2, welcomed: true, itemsSeen: 1 },
	});
	assert.ok(leftover(OWNER), 'a record left behind, as one whose removal failed would be');
	assert.ok(leftover(FRIEND));
	await settledPosts(h);
	const gone = await h.game.unlink(key, OWNER, { keep: false });
	assert.deepStrictEqual([gone.ok, gone.message], [true, `Unlinked \`${SLOT}\`. Its 8 unsent checks went with it.`]);
	assert.deepStrictEqual(kept(h).map((r) => r.userId), [FRIEND]);

	h.monitor.seeds[0] = SEED;
	const back = await relink(h);
	assert.deepStrictEqual(back.notes, []);
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.banked, b.wildUsed], [[], 0]);
	assert.deepStrictEqual(restoredEvents(h), []);
	const said = await settledPosts(h);
	assert.ok(said.some((p) => p.startsWith('\u{1F3AC}')), 'a welcome of its own');
	assert.ok(said.every((p) => !p.includes(RECYCLE)), said.join('\n'));

	assert.strictEqual((await h.game.unlinkPreview(key)).held, null);
	assert.ok(leftover(OWNER));
	assert.strictEqual((await h.game.unlink(key, OWNER, { keep: true })).message, `Unlinked \`${SLOT}\`.`, 'a keep with nothing to keep');
	assert.deepStrictEqual(kept(h).map((r) => r.userId), [FRIEND]);
});

test('a stale slot whose retry adopts a seed it kept progress on picks that progress up, and its green line says so', async (t) => {
	const h = await setup(t);
	const key = await linkSlot(h);
	await bank1917(h, key);
	assert.ok(h.store.archive.put({
		seedName: 'Seed_NEW', slot: SLOT, userId: OWNER, watchId: 0, archivedAt: h.clock,
		binding: { watchId: 0, slot: SLOT, userId: OWNER, seedName: 'Seed_NEW', banked: [N1917.ids[0]], wildUsed: 1, welcomed: true, itemsSeen: 3 },
	}));
	const fresh = await startApMediaServer({ seedName: 'Seed_NEW', slotData: { 1: slotData() }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START } });
	t.after(() => fresh.close());
	h.monitor.put(0, { target: fresh.target }, 'repointed');
	await waitFor(() => row(h, key).state === 'stale', 'the stale state');
	await settledPosts(h);
	assert.ok((await h.game.retry(key)).ok);
	await waitFor(() => row(h, key).seedName === 'Seed_NEW' && row(h, key).inventoryKnown, 'the new seed');
	await h.game._internal.idle();
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.banked, b.wildUsed, b.welcomed], [[N1917.ids[0]], 1, true]);
	assert.deepStrictEqual(await settledPosts(h), [`${GREEN} \`${SLOT}\` is connected again, on the room's new seed: the old seed's progress does not carry over, and what was kept from an unlink on this seed came back.`]);
	assert.deepStrictEqual(kept(h), []);
	assert.deepStrictEqual(restoredEvents(h), [{ slot: SLOT, pending: 0, banked: 1, held: 0, heard: 0 }]);
});

// --- link()'s notes ---------------------------------------------------------------------------------

test('link names a kept record of the watch\'s seed, says when the seed is not known, and says nothing for another seed', async (t) => {
	const h = await setup(t, { startGame: false });
	const at = h.clock - 2 * 60 * MIN_MS;
	const put = (seedName, userId = OWNER) => h.store.archive.put({
		seedName, slot: SLOT, userId, watchId: 0, archivedAt: at, binding: { watchId: 0, slot: SLOT, userId, seedName, banked: [N1917.ids[0]] },
	});
	const notesOf = async () => {
		const res = await h.game.link({ watchId: 0, slot: 'zackplex', userId: OWNER, by: OWNER });
		assert.ok(res.ok, res.message);
		await h.game.unlink(res.binding.key, OWNER);
		return res.notes;
	};
	const since = `<t:${Math.floor(at / 1000)}:R>`;
	assert.deepStrictEqual(await notesOf(), [], 'nothing kept');
	put(SEED);
	put('Seed_OLDER');
	put(SEED, FRIEND);
	h.monitor.seeds[0] = SEED;
	assert.deepStrictEqual(await notesOf(), [`Progress kept from its unlink ${since} comes back when it connects.`]);
	h.monitor.seeds[0] = null;
	const unknown = [`Progress kept from its unlink ${since} comes back when it connects, if the room is still on that seed.`];
	assert.deepStrictEqual(await notesOf(), unknown);
	const listWatches = h.monitor.listWatches;
	h.monitor.listWatches = () => [];
	assert.deepStrictEqual(await notesOf(), unknown, 'no row for the watch');
	delete h.monitor.listWatches;
	assert.deepStrictEqual(await notesOf(), unknown, 'an older monitor');
	h.monitor.listWatches = listWatches;
	h.monitor.seeds[0] = 'Seed_THIRD';
	assert.deepStrictEqual(await notesOf(), [], 'only records of other seeds');
	assert.strictEqual(kept(h).length, 3, 'a link without a Connected uses nothing up');
	const existing = await h.game.link({ watchId: 0, slot: SLOT, userId: OWNER, by: OWNER });
	assert.deepStrictEqual((await h.game.link({ watchId: 0, slot: SLOT, userId: OWNER, by: OWNER })).notes, []);
	assert.ok(existing.ok);
});

// The bug: a link of a slot linked already that was not active always answered that `/apmedia retry`
// reconnects it, which leaves a duplicate, another game or unreadable slot_data refused, and a slot an
// adopting retry left refused stale again.
test('a link of a slot linked already that is not active names its state and the fix stored with it', async (t) => {
	const h = await setup(t, { startGame: false });
	const again = async (state, stateDetail) => {
		h.store.bindings.put({ watchId: 0, slot: SLOT, userId: OWNER, seedName: SEED, banked: [1347000070], state, stateDetail });
		const res = await h.game.link({ watchId: 0, slot: SLOT, userId: OWNER, by: OWNER });
		assert.deepStrictEqual([res.ok, res.notes], [true, []]);
		return res.message;
	};
	const linked = `\`${SLOT}\` is linked already.`;
	const game = 'That slot plays another game in this room, not Plex Media: `/apmedia unlink` it and link the room\'s Plex Media slot.';
	const twin = `This seed's \`${SLOT}\` is linked on watch #1 already, and only that link counts: \`/apmedia unlink\` this one.`;
	const data = 'Its slot_data is not Plex Media data this bot can read (`bad index`): the seed may come from another version of the apworld.';
	const password = 'The room\'s password changed: set it with `!ap password 0 <password>`, then `/apmedia retry`.';
	const stale = 'If the new seed has a Plex Media slot by this name, `/apmedia retry` takes that seed on (the old seed\'s progress does not carry over); if not, `/apmedia unlink` it. Should the room go back to the old seed, `/apmedia retry` picks that seed up again.';
	const gone = 'Once the Archipelago settings in `/config` are complete again: `/apmedia retry`.';
	assert.strictEqual(await again('refused', { reason: 'InvalidGame', errors: ['InvalidGame'], fix: game, adopting: true }), `${linked} It is refused (\`InvalidGame\`). ${game}`);
	assert.strictEqual(await again('refused', { reason: 'duplicate', errors: ['watch #1'], fix: twin }), `${linked} It is refused (\`duplicate\`). ${twin}`);
	assert.strictEqual(await again('refused', { reason: 'slot_data', errors: ['bad index'], fix: data }), `${linked} It is refused (\`slot_data\`). ${data}`);
	assert.strictEqual(await again('refused', { reason: 'InvalidPassword', errors: ['InvalidPassword'], fix: password }), `${linked} It is refused (\`InvalidPassword\`). ${password}`);
	assert.strictEqual(await again('stale', { reason: 'stale', errors: [], oldSeed: SEED, newSeed: 'Seed_NEW', fix: stale }), `${linked} It is stale. ${stale}`);
	assert.strictEqual(await again('orphaned', { reason: 'orphaned', errors: [], fix: gone }), `${linked} It is orphaned. ${gone}`);
	assert.strictEqual(await again('refused', { reason: 'InvalidSlot', errors: [] }), `${linked} It is refused (\`InvalidSlot\`).`, 'a hand edit with no fix');
	assert.strictEqual(await again('active', null), linked);
});

// Runs last, so it covers every case above.
test('no case reads the checkout\'s config/plex.js', () => {
	assert.strictEqual(plexConfigReads, 0);
});
