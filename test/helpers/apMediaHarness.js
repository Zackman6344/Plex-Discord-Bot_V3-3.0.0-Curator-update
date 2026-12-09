// The Plex Media game-test harness, a module copy of test/apMediaGame.test.js's (that file keeps its
// own): the real orchestrator against test/helpers/apMediaServer.js, the real store in memory, fake
// PMS, bot, monitor and Discord, and timers fired by hand. See that file's header for the whole setup.

const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const contracts = require('../../helpers/apMediaContracts.js');
const { createGame, commandCode } = require('../../helpers/apMediaGame.js');
const { ApMediaClient } = require('../../helpers/apMediaClient.js');
const { createApMediaStore } = require('../../helpers/apMediaStore.js');
const voiceClaims = require('../../helpers/voiceClaims.js');
const { startApMediaServer } = require('./apMediaServer.js');
const { waitFor } = require('./apServer.js');
const FIXTURE = require('../fixtures/apmedia/slot_data_mixed.json');

const SLOT = 'ZackPlex';
const SEED = 'Seed_PLEX';
const OWNER = '100000000000000009';
const FRIEND = '100000000000000001';
const CHANNEL = '200000000000000001';
const AFTER = (FIXTURE.generated_at + 86400) * 1000;
const ALL_LOCATIONS = Array.from({ length: 86 }, (_, i) => contracts.checkId(i + 1));
const loc = (j) => contracts.checkId(j);
const unit = (i) => contracts.unlockId(i);
const WILD = contracts.IDS.wildTicket;
const MATRIX = { rk: 2001, ids: [47, 48, 49, 50, 51, 52, 53, 54, 55].map(loc) };
const HALLOWEEN = { key: 'movie|rk:2002', ids: [56, 57, 58, 59, 60, 61, 62].map(loc) };
const N1917 = { rk: 2004, unit: unit(10), ids: [70, 71, 72, 73, 74, 75, 76, 77].map(loc) };
const START = [unit(7), unit(8), unit(9)].map((item) => ({ item, flags: 1 }));
const ROOM = { known: true, slots: { [SLOT]: 'Plex Media', Watcher: 'ChecksFinder' } };

function slotData(changes = {}) {
	return { ...JSON.parse(JSON.stringify(FIXTURE)), ...changes };
}

function quietLogger() {
	const lines = [];
	const at = (level) => (...args) => lines.push({ level, text: args.map(String).join(' ') });
	return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

// Timers that run only when a test fires them.
function handTimers() {
	let next = 1;
	const pending = new Map();
	const add = (fn, ms, every) => {
		const id = next++;
		pending.set(id, { fn, ms, every });
		return { id, unref() {} };
	};
	return {
		pending,
		setTimeout: (fn, ms) => add(fn, ms, false),
		setInterval: (fn, ms) => add(fn, ms, true),
		clearTimeout: (h) => { if (h) pending.delete(h.id); },
		clearInterval: (h) => { if (h) pending.delete(h.id); },
		delays: () => [...pending.values()].map((p) => p.ms),
		fire(ms) {
			for (const [id, p] of [...pending]) {
				if (ms !== undefined && p.ms !== ms) continue;
				if (!p.every) pending.delete(id);
				p.fn();
			}
		},
	};
}

function fakeMonitor(watches, room) {
	const map = new Map();
	const listeners = new Set();
	let hints = [];
	const mon = {
		room,
		// [{watchId, slot, userId}], as archipelagoMonitor's listClaims hands them out.
		claims: [],
		// watch id -> the seed its room is on, for listWatches().
		seeds: {},
		// slot name -> {goaled, released}, the answer slotFinished gives in place of its default.
		finished: {},
		// The slot ids doneSlots() names: goaled or released.
		done: new Set(),
		getWatch: (id) => map.get(Number(id)) || null,
		// As archipelagoMonitor answers: an object for every slot the watch's room names, null for an
		// unknown watch or slot.
		slotFinished(watchId, slot) {
			if (!map.has(Number(watchId))) return null;
			const name = String(slot ?? '');
			const set = Object.keys(mon.finished).find((n) => n.toLowerCase() === name.toLowerCase());
			if (set !== undefined) return mon.finished[set];
			const names = mon.room && mon.room.slots ? Object.keys(mon.room.slots) : [];
			return names.some((n) => n.toLowerCase() === name.toLowerCase()) ? { goaled: false, released: false } : null;
		},
		doneSlots: (watchId) => (map.has(Number(watchId)) ? new Set(mon.done) : null),
		describeSlot(watchId, name) {
			if (!map.has(Number(watchId))) return null;
			if (!mon.room || !mon.room.known) return { known: false, canonical: null, slotId: null, game: null };
			const names = Object.keys(mon.room.slots);
			const canonical = names.find((n) => n.toLowerCase() === String(name).trim().toLowerCase()) || null;
			return { known: true, canonical, slotId: canonical ? names.indexOf(canonical) + 1 : null, game: canonical ? mon.room.slots[canonical] : null };
		},
		onWatchChange(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		listHints: (id) => (map.has(Number(id)) ? hints : null),
		listClaims: (id) => (map.has(Number(id)) ? mon.claims.filter((c) => Number(c.watchId) === Number(id)).map((c) => ({ ...c })) : null),
		listWatches: () => [...map.values()].map((watch) => ({ watch, seedName: mon.seeds[watch.id] ?? null })),
		setHints(list) { hints = list; },
		describers: [],
		setGameDescriber(game, describer) {
			const entry = { game, describer };
			mon.describers.push(entry);
			return () => { mon.describers = mon.describers.filter((e) => e !== entry); };
		},
		set(id, watch) { map.set(id, { id, channelId: CHANNEL, password: null, ...watch }); },
		put(id, watch, change) {
			mon.set(id, watch);
			emit(id, change);
		},
		drop(id, change = 'removed') {
			map.delete(id);
			emit(id, change);
		},
		listenerCount: () => listeners.size,
	};
	function emit(id, change) {
		for (const fn of [...listeners]) fn({ watchId: id, change, watch: map.get(id) || null });
	}
	for (const [id, watch] of Object.entries(watches)) mon.set(Number(id), watch);
	return mon;
}

function fakeConfigStore() {
	const listeners = new Set();
	return {
		onChange(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		fire(key, value) { for (const fn of [...listeners]) fn(key, value); },
		count: () => listeners.size,
	};
}

function fakeDiscord() {
	const posts = [];
	return {
		posts,
		channels: { fetch: async (id) => ({ id, send: async (payload) => { posts.push({ channelId: id, ...payload }); return {}; } }) },
	};
}

function fakePms() {
	const pms = {
		rows: [],
		meta: {},
		markerRows: {},
		sessionRows: [],
		fail: null,
		metadataCalls: [],
		playlistReads: 0,
		async playlists() {
			pms.playlistReads += 1;
			if (pms.fail) throw new Error(pms.fail);
			return [{ ratingKey: '501', title: 'Road Trip', playlistType: 'audio', leafCount: 30 }];
		},
		async history({ accountId, since, start = 0, size = 300 }) {
			if (pms.fail) throw new Error(pms.fail);
			const all = pms.rows.filter((r) => Number(r.accountID) === Number(accountId) && Number(r.viewedAt) >= Number(since));
			return { rows: all.slice(start, start + size), total: all.length };
		},
		async sessions() { return pms.sessionRows; },
		async accounts() { return [{ id: 1, name: 'Owner' }, { id: 7, name: 'Friend' }]; },
		async markers(rk) { return pms.markerRows[rk] ?? []; },
		async metadata(rk) {
			pms.metadataCalls.push(Number(rk));
			return pms.meta[rk] ?? null;
		},
	};
	return pms;
}

function fakeBot() {
	const bot = new EventEmitter();
	bot.inVoice = new Set();
	bot.client = { guilds: { cache: new Map([['g1', { id: 'g1' }]]) } };
	bot.voiceListeners = () => [...bot.inVoice];
	const engine = {
		listeners: new Set(),
		list: [],
		positions: new Map(),
		sessions: () => engine.list,
		position: (s) => engine.positions.get(s.id) ?? 0,
		onChange(fn) {
			engine.listeners.add(fn);
			return () => engine.listeners.delete(fn);
		},
	};
	bot.books = engine;
	return bot;
}

function baseConfig(changes = {}) {
	return {
		apMediaEnabled: true,
		archipelagoEnabled: true,
		apMediaChannelId: '',
		apMediaAnnounce: 'completions',
		apMediaHistorySeconds: 120,
		apMediaSessionSeconds: 15,
		apMediaVoiceCredit: true,
		archipelagoBatchSeconds: 5,
		ownerId: OWNER,
		commandPrefix: '!',
		...changes,
	};
}

async function setup(t, options = {}) {
	const {
		sd = slotData(),
		start = START,
		server: serverOptions = {},
		config: configChanges = {},
		watch = {},
		room = ROOM,
		startGame = true,
		game: gameOptions = {},
	} = options;
	const server = await startApMediaServer({
		slotData: { 1: sd },
		locations: { 1: ALL_LOCATIONS },
		startInventory: { 1: start },
		...serverOptions,
	});
	t.after(() => server.close());
	const h = {
		server,
		config: baseConfig(configChanges),
		monitor: fakeMonitor({ 0: { target: server.target, ...watch } }, room),
		store: createApMediaStore({ now: () => h.clock }),
		discord: fakeDiscord(),
		timers: handTimers(),
		watcherTimers: handTimers(),
		booksTimers: handTimers(),
		configStore: fakeConfigStore(),
		pms: fakePms(),
		logger: quietLogger(),
		bot: fakeBot(),
		bookmarks: null,
		catalog: { works: {}, work: (id) => h.catalog.works[id] || null },
		events: [],
		clock: AFTER + 3600000,
		start: AFTER + 3600000,
	};
	h.bookmarks = { marks: new Map(), forUser: (id) => h.bookmarks.marks.get(String(id)) || [] };
	h.make = (more = {}) => createGame({
		store: h.store,
		monitor: h.monitor,
		config: h.config,
		configStore: h.configStore,
		pms: h.pms,
		timers: h.timers,
		watcherTimers: h.watcherTimers,
		booksTimers: h.booksTimers,
		logger: h.logger,
		bookmarks: h.bookmarks,
		catalogStore: h.catalog,
		commandLog: { recordEvent: (kind, detail) => h.events.push({ kind, ...detail }) },
		voiceDefer: (fn) => fn(),
		now: () => h.clock,
		...gameOptions,
		...more,
	});
	h.game = h.make();
	t.after(() => h.game.stop());
	if (startGame) h.game.start({ discord: h.discord, bot: h.bot });
	return h;
}

const runtime = (h, key) => h.game._internal.runtime(key);
const row = (h, key) => h.game.status(key).bindings[0];
const sentChecks = (h) => h.server.received.filter((p) => p.cmd === 'LocationChecks');

async function linkSlot(h, { user = OWNER, slot = SLOT } = {}) {
	const res = await h.game.link({ watchId: 0, slot, userId: user, by: OWNER });
	assert.ok(res.ok, res.message);
	const key = res.binding.key;
	await waitFor(() => row(h, key).inventoryKnown, 'the slot inventory');
	await h.game._internal.idle();
	return key;
}

async function posts(h) {
	await h.game._internal.idle();
	await h.game._internal.flushAll();
	return h.discord.posts.map((p) => p.content);
}

async function settledPosts(h) {
	const all = await posts(h);
	h.discord.posts.length = 0;
	return all;
}

async function receive(h, key, item) {
	h.server.pushItems(1, [{ item, location: 999, player: 2, flags: 1 }]);
	await waitFor(() => {
		const counts = runtime(h, key) && runtime(h, key).counts;
		return counts && (item === WILD ? counts.wild > 0 : counts.units.get(item) > 0);
	}, `item ${item}`);
	await h.game._internal.idle();
}

const historyEvent = (rk, extra = {}) => ({ type: 'complete', source: 'history', accountId: 1, ratingKey: rk, at: AFTER, ...extra });

// --- DeathLink, TrapLink and Plex control (wave 4) ------------------------------------------

// The game client with the wave 4 link methods recorded rather than sent (W4-B builds the real
// ones): updateTags() records what linkTags() gives, sendDeath() returns the time it would send, and
// a test emits 'death' and 'traplink' as the real client does for a Bounced packet.
class LinkClient extends ApMediaClient {
	constructor(options = {}) {
		super(options);
		this.linkTagsOf = typeof options.linkTags === 'function' ? options.linkTags : () => [];
		this.clockOf = typeof options.now === 'function' ? options.now : Date.now;
		this.tagUpdates = [];
		this.deathsSent = [];
		this.trapLinksSent = [];
	}

	updateTags() {
		this.tagUpdates.push(this.linkTagsOf());
		return true;
	}

	sendDeath(cause) {
		if (!this.isReady || !this.linkTagsOf().includes('DeathLink')) return false;
		const time = this.clockOf() / 1000;
		this.deathsSent.push({ cause, time });
		return time;
	}

	sendTrapLink(trapName) {
		if (!this.isReady || !this.linkTagsOf().includes('TrapLink')) return false;
		this.trapLinksSent.push(trapName);
		return true;
	}
}

// A trap runner that records: listening() answers from `where` (userId -> {where, guildId}), apply()
// from `answer`, and death() from `deathAnswer`.
function fakeRunner() {
	const r = {
		where: new Map(),
		applied: [],
		deaths: [],
		ended: [],
		answer: { applied: true, line: 'the music pauses for 60 seconds, or until someone resumes it', until: null },
		deathAnswer: { applied: true, where: 'music', line: 'the bot left voice, its queue cleared' },
		listening: (userId) => r.where.get(String(userId)) || null,
		async apply(kind, { userId, slot }) {
			r.applied.push({ kind, userId, slot });
			return typeof r.answer === 'function' ? r.answer(kind) : r.answer;
		},
		async end(userId) {
			r.ended.push(String(userId));
			return false;
		},
		async restore() {},
		stop() {},
		async death(userId) {
			r.deaths.push(String(userId));
			return typeof r.deathAnswer === 'function' ? r.deathAnswer(userId) : r.deathAnswer;
		},
	};
	return r;
}

// The Plex control as the game calls it (W4-C builds the real one): a Companion-capable session is a
// local Plex HTPC; every call is recorded.
function fakePlexControl() {
	const c = {
		calls: [],
		stopAnswer: { stopped: true, how: 'terminate', code: null },
		pauseAnswer: { paused: true, code: null },
		applyAnswer: null,
		endAnswer: true,
		canApply: (kind, s) => ['commercial_break', 'intermission', 'rewind', 'shuffle_mode'].includes(kind)
			&& !!s && !!s.player && s.player.local === true && s.player.product === 'Plex HTPC',
		async apply(kind, { session, userId, slot }) {
			c.calls.push({ call: 'apply', kind, sessionId: session.sessionId, userId, slot });
			if (c.applyAnswer) return typeof c.applyAnswer === 'function' ? c.applyAnswer(kind) : c.applyAnswer;
			const words = { commercial_break: 'the Plex player pauses for 30 seconds', intermission: 'the Plex player pauses for 60 seconds', rewind: 'the Plex player goes back 5 minutes', shuffle_mode: 'the Plex player goes back to the start' };
			const pause = { commercial_break: 30000, intermission: 60000 }[kind];
			return { applied: true, line: words[kind], until: pause ? c.now() + pause : undefined, id: pause ? 1000000001 : undefined };
		},
		async pauseNow(session) {
			c.calls.push({ call: 'pauseNow', sessionId: session.sessionId });
			return c.pauseAnswer;
		},
		async stopStream(session, { reason } = {}) {
			c.calls.push({ call: 'stopStream', sessionId: session.sessionId, terminateId: session.terminateId, reason });
			return typeof c.stopAnswer === 'function' ? c.stopAnswer(session) : c.stopAnswer;
		},
		async end(userId) {
			c.calls.push({ call: 'end', userId: String(userId) });
			return c.endAnswer;
		},
		stop() {
			c.calls.push({ call: 'stop' });
		},
		now: () => Date.now(),
	};
	return c;
}

// One /status/sessions row as Plex sends it; account 1's User by default.
function plexRow({ rk = MATRIX.rk, offset = 0, duration = 8160000, state = 'playing', type = 'movie', user = { id: '1', title: 'Owner' }, id = 'sess-1', key = '12', machine = 'htpc-1', product = 'Plex HTPC', local = true, show = null } = {}) {
	const row = {
		ratingKey: String(rk), viewOffset: offset, duration, type, User: user, sessionKey: key,
		Player: { state, machineIdentifier: machine, product, platform: 'Windows', platformVersion: '10', version: '1.66.1', title: 'Living Room', local },
		Session: { id, location: local ? 'lan' : 'wan' },
	};
	if (show !== null) row.grandparentRatingKey = String(show);
	return row;
}

// One sessions poll at `ms` after the harness clock's start with these rows, then the queue.
async function pollAt(h, ms, rows) {
	h.clock = h.start + ms;
	h.pms.sessionRows = rows;
	await h.game._internal.watcher().pollSessions();
	await h.game._internal.idle();
}

function hasAll(set, ids) {
	return ids.every((id) => set.has(id));
}

// The backoff timer's own callback, run now rather than seconds from now.
function reconnectNow(client) {
	clearTimeout(client.reconnectTimer);
	return client._open();
}

// --- the credit pipeline ----------------------------------------------------------------

const MIN_MS = 60000;
// Race-free: a credited id sits in pending from creditIds until the room has registered it.
const earned = (h, key, id, server = h.server) => {
	const b = h.store.bindings.get(key);
	return b.pending.includes(id) || b.banked.includes(id) || server.checkedOf(1).has(id);
};
const sessionSpan = (rk, fromMs, toMs, at = AFTER) => ({ type: 'span', source: 'session', accountId: 1, ratingKey: rk, fromMs, toMs, at });

module.exports = {
	contracts, createGame, commandCode, ApMediaClient, createApMediaStore, voiceClaims, startApMediaServer, waitFor, FIXTURE,
	SLOT, SEED, OWNER, FRIEND, CHANNEL, AFTER, ALL_LOCATIONS, loc, unit, WILD, MATRIX, HALLOWEEN, N1917, START, ROOM,
	slotData, quietLogger, handTimers, fakeMonitor, fakeConfigStore, fakeDiscord, fakePms, fakeBot, baseConfig, setup,
	runtime, row, sentChecks, linkSlot, posts, settledPosts, receive, historyEvent, hasAll, reconnectNow,
	sessionSpan, MIN_MS, earned,
	LinkClient, fakeRunner, fakePlexControl, plexRow, pollAt,
};
