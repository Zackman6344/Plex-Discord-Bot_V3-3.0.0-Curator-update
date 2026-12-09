// DeathLink out from voice, end to end (spec 07-wave4.md 7.1, Voice cut tests; the merge gate of
// 09-waves.md 9.4): the real Bot, its !skip and !stop, the game's real helpers/apMediaVoice.js attach
// and the game's voiceCut. A person's skip or stop of an open list song sends a death; the bot's own
// skip of a locked song, a !seek and a natural end send none; a death from the room makes the real
// trap runner clear the queue and stop the player, and that stop sends nothing. Once a person has
// moved the bot to another channel, a skip, a stop or a kick there sends none for the listener left
// behind (final review C6).
//
// Skipped while helpers/apMediaVoice.js exports no CUTS (W4-B), so it runs once the lanes are merged.
// Harness: its own copy of test/apMediaTrackHeard.test.js's FakePlayer, swapped into require.cache
// before app/bot.js destructures @discordjs/voice; test/helpers/apMediaHarness.js for the game, the
// fake room and the LinkClient stand-in that records sendDeath. The move tests hand the Bot a
// FakeConnection with @discordjs/voice's events and joinConfig, the others plain connections. Emoji
// are built from code points.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('node:os');
const pathMod = require('node:path');
const EventEmitter = require('events');

process.env.PLEXBOT_LOG_DIR = pathMod.join(os.tmpdir(), `plexbot-test-voice-death-${process.pid}`);

const voicePath = require.resolve('@discordjs/voice');
const voice = require(voicePath);
const { AudioPlayerStatus, VoiceConnectionStatus, VoiceConnectionDisconnectReason } = voice;

const players = [];
const resourceOf = (input) => ({ input, playbackDuration: 0, playStream: { readableEnded: false } });

class FakePlayer extends EventEmitter {
	constructor() {
		super();
		this.state = { status: AudioPlayerStatus.Idle };
		players.push(this);
	}

	play(resource) {
		this.resource = resource;
		this.go(AudioPlayerStatus.Buffering);
	}

	hear(ms, { ended = false } = {}) {
		this.resource.playbackDuration = ms;
		this.resource.playStream.readableEnded = ended;
	}

	pause() {
		this.go(AudioPlayerStatus.Paused);
		return true;
	}

	unpause() {
		this.go(AudioPlayerStatus.Playing);
		return true;
	}

	stop(force) {
		if (this.state.status === AudioPlayerStatus.Idle) return false;
		if (force) this.go(AudioPlayerStatus.Idle);
		else setImmediate(() => this.go(AudioPlayerStatus.Idle));
		return true;
	}

	go(status) {
		const old = this.state;
		if (old.status === status) return;
		this.state = status === AudioPlayerStatus.Idle ? { status } : { status, resource: this.resource };
		this.emit(status, old, this.state);
	}
}

require.cache[voicePath].exports = Object.assign({}, voice, {
	createAudioPlayer: () => new FakePlayer(),
	createAudioResource: resourceOf,
});

const Bot = require('../app/bot.js');
const commandLog = require('../helpers/commandLog.js');
const skip = require('../commands/skip.js');
const stop = require('../commands/stop.js');
const seekCmd = require('../commands/seek.js');
const pauseCmd = require('../commands/pause.js');
const resumeCmd = require('../commands/resume.js');
const apMediaVoice = require('../helpers/apMediaVoice.js');
const H = require('./helpers/apMediaHarness.js');

const { setup: gameSetup, settledPosts, slotData, runtime, handTimers, waitFor, LinkClient, SLOT, OWNER, START, MIN_MS } = H;

const READY = Array.isArray(apMediaVoice.CUTS);
const PART_1 = H.unit(5);
const SONG_A = { title: 'Song A', artist: 'Artist A', key: '/library/parts/250011/1/file.mp3', ratingKey: 25006, duration: 200000 };
const SONG_B = { title: 'Short One', artist: 'Artist C', key: '/library/parts/250013/1/file.mp3', ratingKey: 25008, duration: 20000 };
const SONG_D = { title: 'Song D', artist: 'Artist D', key: '/library/parts/250021/1/file.mp3', ratingKey: 25011, duration: 240000 };
const OFF_LIST = { title: 'Elsewhere', artist: 'Nobody', key: '/library/parts/999999/1/file.mp3', ratingKey: 999999, duration: 180000 };
const DEATH = String.fromCodePoint(0x1f480);

test.beforeEach(() => { players.length = 0; });
test.afterEach(() => {
	try { fs.rmSync(commandLog._dir, { recursive: true, force: true }); } catch (_) {}
	commandLog._reset();
});

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

async function until(cond, what) {
	for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setImmediate(r));
	assert.ok(cond(), `timed out waiting for ${what}`);
}

function connection() {
	return {
		state: { status: VoiceConnectionStatus.Ready },
		subscribed: null,
		subscribe(player) { this.subscribed = player; },
		destroy() { this.state = { status: VoiceConnectionStatus.Destroyed }; },
	};
}

/**
 * A connection with @discordjs/voice's events and joinConfig: its state setter emits stateChange with
 * the old and new state, and joinConfig.channelId names the channel the gateway last put the bot in.
 */
class FakeConnection extends EventEmitter {
	constructor(channelId) {
		super();
		this._state = { status: VoiceConnectionStatus.Ready };
		this.joinConfig = { guildId: 'g1', channelId };
		this.subscribed = null;
	}

	get state() { return this._state; }

	set state(next) {
		const old = this._state;
		this._state = next;
		this.emit('stateChange', old, next);
	}

	subscribe(player) { this.subscribed = player; }

	destroy() { this.state = { status: VoiceConnectionStatus.Destroyed }; }
}

/**
 * The real Bot in guild g1, channel c1 with the owner listening and u9 in c9, its Plex downloads
 * waiting for arrive(). `other` is a message from u9; `evented` joins with FakeConnections.
 */
function botSetup({ evented = false } = {}) {
	const client = { user: { id: 'bot' }, guilds: { cache: new Map() } };
	const bot = new Bot(client);
	bot.seekResource = (readstream) => resourceOf(readstream);
	const fetches = [];
	bot.openPlexStream = (track) => new Promise((resolve) => {
		const fetch = { track };
		const body = new ReadableStream({});
		fetch.arrive = () => resolve({ ok: true, status: 200, body });
		fetches.push(fetch);
	});
	bot.openConnection = async (channel = bot.voiceChannel) => {
		if (bot.conn && bot.conn.state.status === VoiceConnectionStatus.Ready) return bot.conn;
		return evented ? new FakeConnection(channel.id) : connection();
	};
	const cache = new Map([[OWNER, { channelId: 'c1' }], ['bot', { channelId: 'c1' }], ['u9', { channelId: 'c9' }]]);
	const guild = { id: 'g1', voiceAdapterCreator: () => ({}), voiceStates: { cache } };
	client.guilds.cache.set(guild.id, guild);
	const voiceChannel = { id: 'c1', name: 'Music', guild };
	const message = {
		author: { id: OWNER },
		member: { id: OWNER, voice: { channel: voiceChannel } },
		guild,
		channel: { async send() { return {}; } },
		async reply() { return {}; },
	};
	const other = { ...message, author: { id: 'u9' }, member: { id: 'u9', voice: { channel: { id: 'c9', name: 'Other', guild } } } };
	return { bot, message, other, fetches, guild, cache };
}

async function e2e(t, queue, { evented = false } = {}) {
	if (!READY) {
		t.skip('helpers/apMediaVoice.js exports no CUTS yet (W4-B): this runs once the lanes are merged');
		return null;
	}
	const h = await gameSetup(t, {
		sd: slotData({ death_link: true }),
		start: [...START, { item: PART_1, flags: 1 }],
		startGame: false,
		game: { Client: LinkClient, trapTimers: handTimers() },
	});
	const ctx = botSetup({ evented });
	h.game.start({ discord: h.discord, bot: ctx.bot });
	const key = await H.linkSlot(h);
	await settledPosts(h);
	// Fresh entries: a !seek marks the entry it seeks.
	ctx.bot.songQueue.push(...queue.map((entry) => ({ ...entry })));
	return { h, key, ...ctx };
}

/** Play the head of the queue as far as Playing. */
async function playNext(ctx) {
	const n = players.length;
	if (n === 0) ctx.bot.playSong(ctx.message);
	await until(() => ctx.fetches.length === n + 1, `download ${n + 1}`);
	ctx.fetches[n].arrive();
	await until(() => players.length === n + 1, `player ${n + 1}`);
	players[n].go(AudioPlayerStatus.Playing);
	return players[n];
}

async function quiet(ctx) {
	await settle();
	await ctx.h.game._internal.idle();
	await ctx.h.game._internal.trapsIdle();
}

const deaths = (ctx) => runtime(ctx.h, ctx.key).client.deathsSent.map((d) => d.cause);

test('a !skip of an open list song 30 s in sends one death with the skip cause and its line', async (t) => {
	const ctx = await e2e(t, [SONG_A, OFF_LIST]);
	if (!ctx) return;
	const player = await playNext(ctx);
	player.hear(30000);
	skip.command.process(ctx.bot, null, ctx.message, '');
	await until(() => ctx.fetches.length === 2, 'the next download');
	await quiet(ctx);
	assert.deepStrictEqual(deaths(ctx), ['ZackPlex lost Song A to a skip at 0:30.']);
	assert.deepStrictEqual(await settledPosts(ctx.h), [`${DEATH} \`${SLOT}\` lost **Song A** to a skip in voice and sent a DeathLink.`]);
});

test('the bot\'s own skip of a locked song, a !seek and a natural end send no death', async (t) => {
	const ctx = await e2e(t, [SONG_D, SONG_A, SONG_B]);
	if (!ctx) return;
	const player = await playNext(ctx);
	assert.strictEqual(ctx.fetches[0].track.title, 'Song A', 'Song D, locked, was taken off before any player');
	player.hear(60000);
	await seekCmd.command.process(ctx.bot, null, ctx.message, '1:00');
	await quiet(ctx);
	const again = players[players.length - 1];
	again.hear(200000, { ended: true });
	again.go(AudioPlayerStatus.Idle);
	await quiet(ctx);
	assert.deepStrictEqual(deaths(ctx), []);
	assert.deepStrictEqual(ctx.h.events.filter((e) => e.kind === 'apmedia-voicecut'), []);
});

test('a !stop sends one stop death once the 5-minute gap after a skip\'s has passed', async (t) => {
	const ctx = await e2e(t, [SONG_A, SONG_B, SONG_A]);
	if (!ctx) return;
	const first = await playNext(ctx);
	first.hear(30000);
	skip.command.process(ctx.bot, null, ctx.message, '');
	await quiet(ctx);
	const second = await playNext(ctx);
	second.hear(5000);
	ctx.h.clock += 5 * MIN_MS;
	stop.command.process(ctx.bot, null, ctx.message, '');
	await quiet(ctx);
	assert.deepStrictEqual(deaths(ctx), ['ZackPlex lost Song A to a skip at 0:30.', 'ZackPlex lost Short One to a stop at 0:05.']);
	assert.deepStrictEqual(ctx.bot.songQueue, [], '!stop empties the queue');
});

test('a death from the room makes the real runner clear the queue and stop the player, and that stop sends nothing', async (t) => {
	const ctx = await e2e(t, [SONG_A, SONG_B]);
	if (!ctx) return;
	const player = await playNext(ctx);
	player.hear(40000);
	runtime(ctx.h, ctx.key).client.emit('death', { time: Date.now() / 1000, source: 'Alice', cause: 'Alice fell in a pit' });
	await ctx.h.game._internal.idle();
	await runtime(ctx.h, ctx.key).deathChain;
	await quiet(ctx);
	assert.deepStrictEqual(ctx.bot.songQueue, []);
	assert.strictEqual(player.state.status, AudioPlayerStatus.Idle);
	assert.deepStrictEqual(deaths(ctx), []);
	const posted = await settledPosts(ctx.h);
	assert.deepStrictEqual(posted, [`${DEATH} \`${SLOT}\` got a DeathLink from \`Alice\` (Alice fell in a pit): the bot left voice, its queue cleared.`]);
});

/**
 * The voice socket closes with 4014 and the same connection comes back Ready in `channelId`, its
 * subscription kept, as @discordjs/voice 0.19.0's configureNetworking takes it there after a person
 * moves the bot (dist/index.js:2367-2398). The gateway's voice state for the bot names the channel:
 * discord.js's cache, and addStatePacket's joinConfig.channelId (:2328-2333).
 */
function rejoin(ctx, channelId) {
	const conn = ctx.bot.conn;
	ctx.cache.set('bot', { channelId });
	conn.joinConfig.channelId = channelId;
	conn.state = { ...conn.state, status: VoiceConnectionStatus.Disconnected, reason: VoiceConnectionDisconnectReason.WebSocketClose, closeCode: 4014 };
	conn.state = { ...conn.state, status: VoiceConnectionStatus.Connecting };
	conn.state = { ...conn.state, status: VoiceConnectionStatus.Ready };
}

/** Song A paused 30 s in by the owner, the connection back Ready in `channelId`, then resumed by `by` and played to 0:50. */
async function pausedThenRejoined(ctx, channelId, by) {
	const player = await playNext(ctx);
	player.hear(30000);
	pauseCmd.command.process(ctx.bot, null, ctx.message);
	assert.strictEqual(player.state.status, AudioPlayerStatus.Paused);
	rejoin(ctx, channelId);
	resumeCmd.command.process(ctx.bot, null, by);
	assert.strictEqual(player.state.status, AudioPlayerStatus.Playing);
	player.hear(50000);
	return player;
}

/**
 * A !skip or !stop from `by`, or a kick: the gateway names no channel for the bot (joinConfig keeps the
 * last one), the socket closes with 4014, and the playing player stops for want of a Ready subscriber.
 */
function cutSong(ctx, how, by, player) {
	if (how === 'skip') {
		skip.command.process(ctx.bot, null, by, '');
	} else if (how === 'stop') {
		stop.command.process(ctx.bot, null, by, '');
	} else {
		const conn = ctx.bot.conn;
		ctx.cache.set('bot', { channelId: null });
		conn.state = { ...conn.state, status: VoiceConnectionStatus.Disconnected, reason: VoiceConnectionDisconnectReason.WebSocketClose, closeCode: 4014 };
		player.go(AudioPlayerStatus.Idle);
	}
}

/** Each 'track-heard' the Bot emits from here on, as [cut, paused]. */
function heardCuts(ctx) {
	const seen = [];
	ctx.bot.on('track-heard', (heard) => seen.push([heard.cut, heard.paused]));
	return seen;
}

const CUT_BY = { skip: 'a !skip', stop: 'a !stop', kick: 'a kick' };

for (const how of ['skip', 'stop', 'kick']) {
	test(`a song paused, the bot moved by hand to c9 and the song resumed there: ${CUT_BY[how]} in c9 sends no death for the owner left in c1`, async (t) => {
		const ctx = await e2e(t, [SONG_A, SONG_B], { evented: true });
		if (!ctx) return;
		const heard = heardCuts(ctx);
		const player = await pausedThenRejoined(ctx, 'c9', ctx.other);
		cutSong(ctx, how, ctx.other, player);
		await until(() => heard.length === 1, 'the Idle');
		await quiet(ctx);
		assert.deepStrictEqual(heard, [[null, false]]);
		assert.deepStrictEqual(deaths(ctx), []);
		assert.deepStrictEqual(ctx.h.events.filter((e) => e.kind === 'apmedia-voicecut'), []);
		assert.deepStrictEqual(await settledPosts(ctx.h), []);
	});
}

const NEVER_MOVED = {
	skip: ['ZackPlex lost Song A to a skip at 0:50.', `${DEATH} \`${SLOT}\` lost **Song A** to a skip in voice and sent a DeathLink.`],
	stop: ['ZackPlex lost Song A to a stop at 0:50.', `${DEATH} \`${SLOT}\` lost **Song A** to a stop in voice and sent a DeathLink.`],
	kick: ['ZackPlex lost Song A at 0:50 when the bot was disconnected.', `${DEATH} \`${SLOT}\` lost **Song A** when the bot was disconnected from voice, and sent a DeathLink.`],
};

for (const how of ['skip', 'stop', 'kick']) {
	test(`the same pause with the connection back in c1, where the bot always was: ${CUT_BY[how]} sends its death`, async (t) => {
		const ctx = await e2e(t, [SONG_A, SONG_B], { evented: true });
		if (!ctx) return;
		const heard = heardCuts(ctx);
		const player = await pausedThenRejoined(ctx, 'c1', ctx.message);
		cutSong(ctx, how, ctx.message, player);
		await until(() => heard.length === 1, 'the Idle');
		await quiet(ctx);
		assert.deepStrictEqual(heard, [[how, false]]);
		assert.deepStrictEqual(deaths(ctx), [NEVER_MOVED[how][0]]);
		assert.deepStrictEqual(await settledPosts(ctx.h), [NEVER_MOVED[how][1]]);
	});
}
