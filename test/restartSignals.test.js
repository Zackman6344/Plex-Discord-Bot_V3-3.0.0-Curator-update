// app/utils.js: the SIGINT/SIGTERM quitter after !restart, and how long a quit waits.
//
// The bug: every start() added its own quitter, closed over its own bot. After !restart the old
// bot's quitter ran first and its process.exit(0) ended the process before the new bot's quitter
// ran, so the live book session was never saved or ended.
//
// A quit (stop-bot.ps1 through the single-instance pipe, or Ctrl+C) also waits, 3 s at most, for
// the plays that lift the Plex Media game's Plex pauses: an exit straight after stop() never sent
// them, and the player stayed paused. Then every quit waits 500 ms more before process.exit
// (test/quitExit.test.js runs the abort it avoids in a real process).
//
// Harness: start() runs with every module it requires swapped in require.cache (no discord.js
// login, no keys, no real bot, and a stand-in game whose stop() answers what each test gives it),
// and process.on/process.exit mocked so nothing is registered on the test process. The recorded
// listeners are then called the way an emit would, stopping at the first process.exit as the real
// one does. The quit's 3 s cap and its 500 ms run on hand timers, except in the first test.

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const bots = [];

class FakeBot {
	constructor(client) {
		this.client = client;
		this.calls = [];
		this.songQueue = ['queued'];
		this.books = { shutdown: () => this.calls.push('books.shutdown') };
		bots.push(this);
	}
	stop() { this.calls.push(`stop:${this.songQueue.length}`); }
	destroy() { this.calls.push('destroy'); }
}

class FakeClient {
	constructor() { this.destroyed = false; }
	login() { return Promise.resolve(); }
	destroy() { this.destroyed = true; }
}

function stub(rel, exports) {
	const file = require.resolve(path.join(ROOT, rel));
	require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

require.cache[require.resolve('discord.js')] = {
	id: 'discord.js', filename: 'discord.js', loaded: true,
	exports: { Client: FakeClient, GatewayIntentBits: {}, Partials: {} }
};
stub('app/bot.js', FakeBot);
stub('app/music.js', () => {});
const logger = { info() {}, warn() {}, error() {} };
stub('helpers/logger.js', logger);
stub('helpers/commandLog.js', { recordEvent() {} });
stub('helpers/processPriority.js', { bindToConfig() {} });
stub('helpers/voiceHealth.js', { bindToConfig() {} });
stub('helpers/eventServer.js', { stopEventServer() {} });
stub('helpers/healthMonitor.js', { stopHealthMonitor() {} });
stub('helpers/kometaTheater.js', { stopKometaTheater() {} });
stub('helpers/archipelagoMonitor.js', { detachArchipelagoMonitor() {} });
stub('helpers/restartHandoff.js', { endAll() {} });
stub('helpers/calibreIndex.js', { instance: () => ({ stop() {} }) });
stub('config/config.js', {});
stub('config/keys.js', { botToken: 'not-a-token' });

// helpers/apMediaGame.js's stop(): a promise that settles once the Plex control's lifting plays
// have, or nothing.
const game = { stop: () => undefined };
stub('helpers/apMediaGame.js', game);

const utils = require('../app/utils.js');

// The quitter app/utils.js binds to SIGINT, kept by the first test, which binds it.
let quit = null;

async function flush() {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

// setTimeout and clearTimeout by hand: each timer recorded, and fired only by the test.
function handTimers(t) {
	const made = [];
	t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
		const h = { ms, unrefd: false, cleared: false, fired: false };
		h.unref = () => {
			h.unrefd = true;
			return h;
		};
		h.fire = () => {
			h.fired = true;
			fn();
		};
		made.push(h);
		return h;
	});
	t.mock.method(globalThis, 'clearTimeout', (h) => {
		if (made.includes(h)) h.cleared = true;
	});
	return made;
}

function exitsOf(t) {
	const exits = [];
	t.mock.method(process, 'exit', (code) => {
		exits.push(code);
	});
	return exits;
}

test('a signal after !restart shuts down the bot that is running now', async (t) => {
	const listeners = {};
	t.mock.method(process, 'on', (event, fn) => {
		(listeners[event] = listeners[event] || []).push(fn);
		return process;
	});
	let exits = 0;
	t.mock.method(process, 'exit', () => { exits++; });

	utils.start();
	const old = bots[0];
	utils.stop(old, old.client);
	utils.start();
	const current = bots[1];
	old.calls.length = 0;

	for (const fn of listeners.SIGINT || []) {
		await fn('SIGINT');
		if (exits) break;
	}

	assert.strictEqual(exits, 1);
	assert.deepStrictEqual(current.calls, ['books.shutdown', 'stop:0', 'destroy'], 'book first, then the emptied queue, then the rest');
	assert.strictEqual(current.client.destroyed, true);
	assert.deepStrictEqual(old.calls, [], 'the old bot was already stopped by !restart');
	assert.strictEqual((listeners.SIGINT || []).length, 1);
	assert.strictEqual((listeners.SIGTERM || []).length, 1);
	assert.strictEqual(listeners.uncaughtException.length, 1, 'bound once, like the quitter');
	assert.strictEqual(listeners.SIGTERM[0], listeners.SIGINT[0]);
	quit = listeners.SIGINT[0];
});

test('a quit waits for the plays lifting the game\'s Plex pauses, then exits', async (t) => {
	const timers = handTimers(t);
	const exits = exitsOf(t);
	let lifted = null;
	game.stop = () => new Promise((resolve) => {
		lifted = resolve;
	});
	utils.start();
	const bot = bots[bots.length - 1];
	const quitting = quit('SIGINT');
	await flush();
	assert.deepStrictEqual(exits, [], 'not while a lifting play is on its way');
	assert.deepStrictEqual(bot.calls, ['books.shutdown', 'stop:0', 'destroy'], 'the rest of the shutdown ran first');
	assert.strictEqual(bot.client.destroyed, true);
	assert.deepStrictEqual(timers.map((h) => [h.ms, h.unrefd]), [[3000, true]], 'a 3 s cap that never holds the process open by itself');
	lifted();
	await flush();
	assert.deepStrictEqual([timers[0].cleared, timers[0].fired], [true, false], 'the cap goes once the lift has settled');
	assert.deepStrictEqual(timers.slice(1).map((h) => [h.ms, h.unrefd]), [[500, false]], '500 ms more, held open until the exit');
	assert.deepStrictEqual(exits, []);
	timers[1].fire();
	await quitting;
	assert.deepStrictEqual(exits, [0]);
});

test('a lift that never settles holds the quit 3 s at most, and one that fails is logged without waiting for the cap', async (t) => {
	const timers = handTimers(t);
	const exits = exitsOf(t);
	game.stop = () => new Promise(() => {});
	utils.start();
	const quitting = quit('SIGINT');
	await flush();
	assert.deepStrictEqual(exits, []);
	assert.deepStrictEqual(timers.map((h) => h.ms), [3000]);
	timers[0].fire();
	await flush();
	assert.deepStrictEqual(exits, [], 'the 500 ms come after the cap too');
	assert.deepStrictEqual(timers.map((h) => h.ms), [3000, 500]);
	timers[1].fire();
	await quitting;
	assert.deepStrictEqual(exits, [0]);

	const errors = [];
	t.mock.method(logger, 'error', (...args) => errors.push(args.map(String).join(' ')));
	game.stop = () => Promise.reject(new Error('the control could not stop'));
	utils.start();
	const failing = quit('SIGINT');
	await flush();
	assert.deepStrictEqual([timers[2].ms, timers[2].cleared, timers[2].fired], [3000, true, false]);
	assert.deepStrictEqual(timers.slice(3).map((h) => h.ms), [500]);
	timers[3].fire();
	await failing;
	assert.deepStrictEqual(exits, [0, 0]);
	assert.deepStrictEqual(errors, ['Error during shutdown: Error: the control could not stop']);
});

test('a game whose stop() answers nothing exits after the 500 ms alone', async (t) => {
	const timers = handTimers(t);
	const exits = exitsOf(t);
	game.stop = () => undefined;
	utils.start();
	const quitting = quit('SIGINT');
	assert.deepStrictEqual(exits, []);
	assert.deepStrictEqual(timers.map((h) => h.ms), [500]);
	timers[0].fire();
	await quitting;
	assert.deepStrictEqual(exits, [0]);
});

test('stop() answers the game\'s own promise, which !restart and a login retry leave alone', () => {
	const lifting = Promise.resolve();
	game.stop = () => lifting;
	const bot = new FakeBot(new FakeClient());
	assert.strictEqual(utils.stop(bot, bot.client), lifting);
	assert.deepStrictEqual(bot.calls, ['books.shutdown', 'stop:0', 'destroy']);
	game.stop = () => {
		throw new Error('boom');
	};
	assert.strictEqual(utils.stop(bot, bot.client), undefined);
});
