// app/bot.js: the 'track-heard' event, one per music player from its Idle, which
// helpers/apMediaVoice.js turns into Plex Media credit, and the ratingKey and duration trackToMusic
// now puts on queue entries.
//
// What a listen was has to be read at the top of the Idle listener. By its end dispatcherFunc has
// shifted the queue, so songQueue[0] is the next track, and after the last track playbackCompletion
// has nulled voiceChannel: read there, a queue's final track (and every single-track !play) would
// credit nobody, or the wrong title. The emit comes after the queue has moved on, and a listener
// that throws must not reach voice's audio cycle or stop the next track.
//
// Harness: test/playbackRace.test.js's FakePlayer, swapped into require.cache before app/bot.js
// destructures @discordjs/voice, except that its states carry the resource as the real player's
// do, and the stub resource has the two fields the Idle listener reads (playbackDuration and
// playStream.readableEnded), which a test sets with hear() before moving the player on. It pauses
// like the real one (test/apMediaTraps.test.js's model): pause() refuses anything but Playing,
// unpause() anything but Paused, and an unforced stop of a paused player waits for unpause().
// Downloads wait for arrive(); the guild's voice cache is a Map of fake VoiceStates. A connection is
// an EventEmitter whose state setter emits 'stateChange' with the old and new state, as
// @discordjs/voice's does, so a test can close it the way Discord does.
//
// The voice cut (wave 4): the Idle also says why the track ended early, `cut` 'skip' or 'stop' for
// a person's !skip or !stop (the latest stop decides), 'kick' for the bot disconnected from the
// channel (close code 4014 with the bot's cached voice state naming no channel), else null, and
// `paused` for a stop that found the player paused or a close that came while it was.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('node:os');
const pathMod = require('node:path');
const EventEmitter = require('events');

process.env.PLEXBOT_LOG_DIR = pathMod.join(os.tmpdir(), 'plexbot-test-track-heard-' + process.pid);

const voicePath = require.resolve('@discordjs/voice');
const voice = require(voicePath);
const { AudioPlayerStatus, VoiceConnectionStatus, VoiceConnectionDisconnectReason } = voice;

const players = [];
const connections = [];

const resourceOf = (input) => ({ input, playbackDuration: 0, playStream: { readableEnded: false } });

class FakePlayer extends EventEmitter {
	constructor() {
		super();
		this.state = { status: AudioPlayerStatus.Idle };
		this.stopping = false;
		players.push(this);
	}

	play(resource) {
		this.resource = resource;
		this.go(AudioPlayerStatus.Buffering);
	}

	// What the real resource has counted by the time the player moves on: playbackDuration grows by
	// 20 ms per Opus packet sent, and readableEnded turns true once the stream gave its last packet.
	hear(ms, { ended = false } = {}) {
		this.resource.playbackDuration = ms;
		this.resource.playStream.readableEnded = ended;
	}

	pause() {
		if (this.state.status !== AudioPlayerStatus.Playing) return false;
		this.go(AudioPlayerStatus.Paused);
		return true;
	}

	unpause() {
		if (this.state.status !== AudioPlayerStatus.Paused) return false;
		this.go(AudioPlayerStatus.Playing);
		if (this.stopping) this.playOutSilence();
		return true;
	}

	// Unforced, the real player plays out a few frames of silence before it goes Idle, and a paused
	// one does not move until it is unpaused.
	stop(force) {
		if (this.state.status === AudioPlayerStatus.Idle) return false;
		if (force) {
			this.go(AudioPlayerStatus.Idle);
			return true;
		}
		this.stopping = true;
		if (this.state.status !== AudioPlayerStatus.Paused) this.playOutSilence();
		return true;
	}

	playOutSilence() {
		setImmediate(() => {
			if (this.state.status !== AudioPlayerStatus.Paused) this.go(AudioPlayerStatus.Idle);
		});
	}

	go(status) {
		const old = this.state;
		if (old.status === status) return;
		this.state = status === AudioPlayerStatus.Idle ? { status } : { status, resource: this.resource };
		this.emit(status, old, this.state);
	}
}

class FakeConnection extends EventEmitter {
	constructor() {
		super();
		this._state = { status: VoiceConnectionStatus.Ready };
		this.subscribed = null;
		connections.push(this);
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

require.cache[voicePath].exports = Object.assign({}, voice, {
	createAudioPlayer: () => new FakePlayer(),
	createAudioResource: resourceOf
});

const Bot = require('../app/bot.js');
const apMediaVoice = require('../helpers/apMediaVoice.js');
const commandLog = require('../helpers/commandLog.js');
const logger = require('../helpers/logger.js');
const playbackButtons = require('../helpers/playbackButtons.js');
const skip = require('../commands/skip.js');
const stopCmd = require('../commands/stop.js');
const pauseCmd = require('../commands/pause.js');
const resumeCmd = require('../commands/resume.js');
const seekCmd = require('../commands/seek.js');
const loop = require('../commands/loop.js');

test.beforeEach(() => {
	players.length = 0;
	connections.length = 0;
});
test.afterEach(() => {
	try { fs.rmSync(commandLog._dir, { recursive: true, force: true }); } catch (_) {}
	commandLog._reset();
});

const plex = (title) => ({ title, artist: 'Engelwood', key: `/library/parts/${title}/1/file.flac` });

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };

async function until(cond, what) {
	for (let i = 0; i < 100 && !cond(); i++) await new Promise(r => setImmediate(r));
	assert.ok(cond(), `timed out waiting for ${what}`);
}

function connection() {
	return new FakeConnection();
}

/**
 * A Bot with `queue` loaded in guild g1, channel c1, whose voice cache holds `voiceStates`, and
 * whose Plex downloads each wait for the test to call `arrive()`. Every 'track-heard' is recorded
 * with the queue as it stood when the event fired.
 */
function setup(queue, { voiceStates = [['u1', { channelId: 'c1' }]], botId = 'bot' } = {}) {
	const client = { user: { id: botId }, guilds: { cache: new Map() } };
	const bot = new Bot(client);
	bot.songQueue.push(...queue);
	bot.seekResource = (readstream) => resourceOf(readstream);

	const fetches = [];
	bot.openPlexStream = (track) => new Promise((resolve) => {
		const fetch = { track, cancelled: false };
		const body = new ReadableStream({ cancel() { fetch.cancelled = true; } });
		fetch.arrive = () => resolve({ ok: true, status: 200, body });
		fetches.push(fetch);
	});
	bot.openConnection = async () => (bot.conn && bot.conn.state.status === VoiceConnectionStatus.Ready
		? bot.conn
		: connection());

	const sent = [];
	const cache = new Map(voiceStates);
	const guild = { id: 'g1', voiceAdapterCreator: () => ({}), voiceStates: { cache } };
	client.guilds.cache.set(guild.id, guild);
	const voiceChannel = { id: 'c1', name: 'Music', guild };
	const message = {
		member: { voice: { channel: voiceChannel } },
		channel: { async send(x) { sent.push(x); return {}; } },
		async reply(x) { sent.push(x); return {}; }
	};
	const finished = [];
	bot.on('finish', () => finished.push(true));
	const heard = [];
	bot.on('track-heard', (h) => heard.push({ ...h, queueThen: bot.songQueue.map(t => t.title) }));
	return { bot, message, sent, fetches, finished, heard, cache };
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

test('the last track of a queue reports its own entry, guild and channel', async () => {
	const a = plex('A');
	const b = plex('B');
	const ctx = setup([a, b]);
	const { bot, heard, finished } = ctx;

	const first = await playNext(ctx);
	first.hear(200000, { ended: true });
	first.go(AudioPlayerStatus.Idle);
	const last = await playNext(ctx);
	last.hear(180000, { ended: true });
	last.go(AudioPlayerStatus.Idle);
	await settle();

	assert.strictEqual(finished.length, 1, 'the queue ran out');
	assert.strictEqual(bot.voiceChannel, null, 'playbackCompletion cleared the channel before the event fired');
	assert.strictEqual(heard.length, 2);
	assert.strictEqual(heard[0].entry, a);
	assert.strictEqual(heard[1].entry, b, 'the queue entry that played, not whatever is at the head now');
	assert.deepStrictEqual(heard.map(h => h.queueThen), [['B'], []], 'each event fires after the queue moved on');
	const { entry, queueThen, ...rest } = heard[1];
	assert.deepStrictEqual(rest, { heardMs: 180000, startMs: 0, natural: true, guildId: 'g1', channelId: 'c1', startListeners: ['u1'], cut: null, paused: false });
});

test('a skipped track reports natural false and the audio heard before the skip', async () => {
	const a = plex('A');
	const ctx = setup([a, plex('B')]);
	const { bot, message, fetches, heard } = ctx;

	const player = await playNext(ctx);
	player.hear(42000);
	skip.command.process(bot, null, message, '');
	await until(() => fetches.length === 2, 'the download of B');
	await settle();

	assert.strictEqual(heard.length, 1);
	assert.strictEqual(heard[0].entry, a);
	assert.strictEqual(heard[0].heardMs, 42000);
	assert.strictEqual(heard[0].natural, false);
	assert.strictEqual(fetches[1].track.title, 'B', 'the skip still moves on, once');
	assert.deepStrictEqual(bot.songQueue.map(t => t.title), ['B']);
});

test('the listeners are the humans in the channel when the track first played', async () => {
	const ctx = setup([plex('A')], {
		voiceStates: [
			['u1', { channelId: 'c1', member: { user: { bot: false } } }],
			['deaf', { channelId: 'c1', selfDeaf: true }],
			['muted', { channelId: 'c1', serverDeaf: false, selfDeaf: false, selfMute: true }],
			['server-deaf', { channelId: 'c1', deaf: true, serverDeaf: true }],
			['elsewhere', { channelId: 'c2' }],
			['other-bot', { channelId: 'c1', member: { user: { bot: true } } }],
			['bot', { channelId: 'c1' }],
			['u2', { channelId: 'c1' }]
		]
	});
	const { heard, cache } = ctx;

	const player = await playNext(ctx);
	// Joining later, leaving later and an unpause (Playing again) leave the start snapshot alone;
	// the end of the track is apMediaVoice's own snapshot.
	cache.set('late', { channelId: 'c1' });
	cache.delete('u2');
	player.go(AudioPlayerStatus.Paused);
	player.go(AudioPlayerStatus.Playing);
	player.hear(100000, { ended: true });
	player.go(AudioPlayerStatus.Idle);
	await settle();

	assert.deepStrictEqual(heard[0].startListeners, ['u1', 'muted', 'u2']);
});

test('voiceListeners reads the guild voice cache: humans in that channel, not deafened', () => {
	const bot = new Bot({ user: { id: 'bot' } });
	const cache = new Map([
		['u1', { channelId: 'c1' }],
		['bot', { channelId: 'c1' }],
		['b', { channelId: 'c1', member: { user: { bot: true } } }],
		['d', { channelId: 'c1', deaf: true }],
		['x', { channelId: 'c2' }]
	]);
	assert.deepStrictEqual(bot.voiceListeners({ voiceStates: { cache } }, 'c1'), ['u1']);
	assert.deepStrictEqual(bot.voiceListeners({ voiceStates: { cache } }, 'c2'), ['x']);
	assert.deepStrictEqual(bot.voiceListeners({}, 'c1'), [], 'a guild without a voice cache has nobody to name');
	assert.deepStrictEqual(bot.voiceListeners(null, 'c1'), []);
});

test('a track that never reached Playing reports no listeners', async () => {
	const ctx = setup([plex('A'), plex('B')]);
	const { bot, fetches, heard } = ctx;
	bot.playSong(ctx.message);
	await until(() => fetches.length === 1, 'the download of A');
	fetches[0].arrive();
	await until(() => players.length === 1, 'a player for A');
	players[0].emit('error', new Error('read ECONNRESET'));
	players[0].go(AudioPlayerStatus.Idle);
	await until(() => fetches.length === 2, 'the download of B');

	assert.strictEqual(heard.length, 1);
	assert.deepStrictEqual(heard[0].startListeners, []);
	assert.strictEqual(heard[0].heardMs, 0);
});

test('a stream error reports once, from the Idle that follows it, and the queue moves on once', async () => {
	const a = plex('A');
	const ctx = setup([a, plex('B'), plex('C')]);
	const { fetches, heard } = ctx;

	const player = await playNext(ctx);
	player.hear(5000);
	player.emit('error', new Error('read ECONNRESET'));
	player.go(AudioPlayerStatus.Idle);
	await until(() => fetches.length === 2, 'the download of B');
	await settle();

	assert.strictEqual(heard.length, 1);
	assert.strictEqual(heard[0].entry, a);
	assert.strictEqual(heard[0].natural, false);
	assert.strictEqual(heard[0].heardMs, 5000);
	assert.strictEqual(fetches.length, 2, 'C is not skipped as well');
	assert.strictEqual(fetches[1].track.title, 'B');
});

test('a track-heard listener that throws changes nothing about what plays next', async () => {
	const ctx = setup([plex('A'), plex('B')]);
	const { bot, fetches, finished } = ctx;
	bot.on('track-heard', () => { throw new Error('listener bug'); });

	const first = await playNext(ctx);
	first.hear(1000, { ended: true });
	assert.doesNotThrow(() => first.go(AudioPlayerStatus.Idle));
	const second = await playNext(ctx);
	assert.strictEqual(fetches[1].track.title, 'B');
	second.hear(1000, { ended: true });
	assert.doesNotThrow(() => second.go(AudioPlayerStatus.Idle));
	await settle();

	assert.strictEqual(finished.length, 1);
	assert.strictEqual(bot.isPlaying, false);
	assert.strictEqual(bot.conn, null);
});

// The bug: the event said how much audio went out but not where in the track it began, so a part
// cut short could not be placed: a replay after a !seek starts at the seek, not at 0.
test('a seek reports the audio before it, then the replay reports the rest from the seek point, both for the same entry', async () => {
	const a = plex('A');
	const ctx = setup([a]);
	const { bot, message, heard } = ctx;

	const first = await playNext(ctx);
	first.hear(30000);
	await seekCmd.command.process(bot, null, message, '1:00');
	const replay = await playNext(ctx);
	replay.hear(150000, { ended: true });
	replay.go(AudioPlayerStatus.Idle);
	await settle();

	assert.deepStrictEqual(heard.map(h => [h.entry === a, h.startMs, h.heardMs, h.natural]), [[true, 0, 30000, false], [true, 60000, 150000, true]]);
});

test('a looped track reports every time it plays out', async () => {
	const a = plex('A');
	const ctx = setup([a]);
	const { bot, message, heard } = ctx;
	loop.command.process(bot, null, message, '');

	const first = await playNext(ctx);
	first.hear(90000, { ended: true });
	first.go(AudioPlayerStatus.Idle);
	const second = await playNext(ctx);
	second.hear(90000, { ended: true });
	second.go(AudioPlayerStatus.Idle);
	await until(() => ctx.fetches.length === 3, 'the third play of A');

	assert.deepStrictEqual(heard.map(h => [h.entry === a, h.natural]), [[true, true], [true, true]]);
});

test('apMediaVoice credits the last track of a queue to the people who heard all of it', async () => {
	const last = { title: 'Midnight City', artist: 'M83', key: '/library/parts/5901/1600000000/file.flac', ratingKey: 901, duration: 240000 };
	const ctx = setup([plex('A'), last], { voiceStates: [['u1', { channelId: 'c1' }], ['u2', { channelId: 'c1' }]] });
	const events = [];
	const detach = apMediaVoice.attach({
		bot: ctx.bot,
		resolve: (entry, ident) => (ident.ratingKey === 901 ? { durationMs: 240000 } : null),
		onEvent: (e) => { events.push(e); },
		getConfig: () => ({ apMediaVoiceCredit: true }),
		now: () => 1234
	});

	const first = await playNext(ctx);
	first.hear(200000, { ended: true });
	first.go(AudioPlayerStatus.Idle);
	const second = await playNext(ctx);
	ctx.cache.delete('u2');
	second.hear(240000, { ended: true });
	second.go(AudioPlayerStatus.Idle);
	await settle();
	detach();

	assert.strictEqual(ctx.bot.voiceChannel, null);
	assert.deepStrictEqual(events, [{
		type: 'complete', source: 'voice', userIds: ['u1'], ratingKey: 901, partId: 5901, artist: 'M83', title: 'Midnight City',
		fromMs: 0, toMs: 240000, at: 1234
	}], 'A is on no list, and u2 left before the end; the stretch that went out rides along for timesanity_strict');
});

test('trackToMusic puts the ratingKey as a number and the duration in ms on the queue entry', () => {
	const bot = new Bot({});
	const track = (extra) => ({
		title: 'One More Time', grandparentTitle: 'Daft Punk', parentTitle: 'Discovery',
		Media: [{ Part: [{ key: '/library/parts/9876/1600000000/file.flac' }] }],
		...extra
	});

	assert.deepStrictEqual(bot.trackToMusic(track({ ratingKey: '346', duration: 320000 })), {
		artist: 'Daft Punk', title: 'One More Time', key: '/library/parts/9876/1600000000/file.flac', album: 'Discovery',
		ratingKey: 346, duration: 320000
	});
	const bare = bot.trackToMusic(track({}));
	assert.strictEqual(bare.ratingKey, null);
	assert.strictEqual(bare.duration, null);
	assert.strictEqual(bot.trackToMusic(track({ ratingKey: 'abc', duration: -5 })).ratingKey, null);
	assert.strictEqual(bot.trackToMusic(track({ originalTitle: 'Guest' })).artist, 'Guest', 'the artist rule is unchanged');
});

// ---- the cut (wave 4) ---------------------------------------------------------------------------

const cutOf = (h) => [h.cut, h.paused];
const cuts = (ctx) => ctx.heard.map((h) => [h.entry.title, h.cut, h.paused]);

/** `queue` in c1, its first track playing with 30 s heard, the bot's own voice state cached as `botState`. */
async function playingA({ queue = [plex('A'), plex('B')], botState = { channelId: 'c1' } } = {}) {
	const voiceStates = [['u1', { channelId: 'c1' }]];
	if (botState) voiceStates.push(['bot', botState]);
	const ctx = setup(queue, { voiceStates });
	const player = await playNext(ctx);
	player.hear(30000);
	return { ...ctx, player };
}

/** Discord closing the run's voice connection, as @discordjs/voice reports it; closeCode null leaves it out. */
function disconnect(conn, { reason = VoiceConnectionDisconnectReason.WebSocketClose, closeCode = 4014 } = {}) {
	const next = { ...conn.state, status: VoiceConnectionStatus.Disconnected, reason };
	if (closeCode !== null) next.closeCode = closeCode;
	conn.state = next;
}

/** A click on the now-playing card, through the real button dispatcher and interaction adapter. */
function press(ctx, action) {
	return playbackButtons.handle({
		customId: `playback:${action}`,
		member: ctx.message.member,
		channel: ctx.message.channel,
		channelId: 't1',
		user: { id: 'u1', username: 'listener' },
		async deferReply() {},
		async editReply(x) { ctx.sent.push(x); return {}; },
		async followUp(x) { ctx.sent.push(x); return {}; },
		async reply(x) { ctx.sent.push(x); return {}; }
	}, ctx.bot, null, { skip: skip.command, stop: stopCmd.command });
}

const voiceCloses = () => commandLog.readEventLog({ kind: 'voice-close' })
	.map(({ reason, closeCode, runChannelId, botChannelId, cut }) => ({ reason, closeCode, runChannelId, botChannelId, cut }));

test('a Bot starts with no stop cause, no paused stop and no close listener', () => {
	const bot = new Bot({});
	assert.deepStrictEqual([bot.stopCause, bot.stopPaused, bot.closeWatch], [null, false, null]);
});

test('a !skip reports cut skip and a !stop cut stop with the queue empty; a natural end, or a !skip after the stream ended, reports none', async () => {
	const ctx = await playingA({ queue: ['A', 'B', 'C'].map(plex) });
	skip.command.process(ctx.bot, null, ctx.message, '');
	await until(() => ctx.heard.length === 1, 'A\'s Idle');
	const b = await playNext(ctx);
	b.hear(60000, { ended: true });
	skip.command.process(ctx.bot, null, ctx.message, '');
	await until(() => ctx.heard.length === 2, 'B\'s Idle');
	const c = await playNext(ctx);
	c.hear(10000);
	stopCmd.command.process(ctx.bot, null, ctx.message);
	await until(() => ctx.heard.length === 3, 'C\'s Idle');
	assert.deepStrictEqual(ctx.heard.map((h) => [h.entry.title, h.cut, h.paused, h.natural]), [['A', 'skip', false, false], ['B', null, false, true], ['C', 'stop', false, false]]);
	assert.deepStrictEqual(ctx.heard[2].queueThen, [], '!stop emptied the queue');
});

test('the now-playing card\'s Skip and Stop report skip and stop, through the same commands', async () => {
	const ctx = await playingA();
	assert.strictEqual(await press(ctx, 'skip'), true);
	await until(() => ctx.heard.length === 1, 'A\'s Idle');
	const b = await playNext(ctx);
	b.hear(10000);
	assert.strictEqual(await press(ctx, 'stop'), true);
	await until(() => ctx.heard.length === 2, 'B\'s Idle');
	assert.deepStrictEqual(cuts(ctx), [['A', 'skip', false], ['B', 'stop', false]]);
	assert.deepStrictEqual(ctx.bot.songQueue, []);
});

test('a !skip 3 reports skip for the track that played', async () => {
	const ctx = await playingA({ queue: ['A', 'B', 'C', 'D'].map(plex) });
	skip.command.process(ctx.bot, null, ctx.message, '3');
	await until(() => ctx.fetches.length === 2, 'the next download');
	assert.deepStrictEqual(cuts(ctx), [['A', 'skip', false]]);
	assert.strictEqual(ctx.fetches[1].track.title, 'D');
});

test('a replay reports no cut: a !seek, a !skip of a !loop entry, and a forced stop of a seeking head as Rewind makes', async () => {
	const ctx = await playingA();
	await seekCmd.command.process(ctx.bot, null, ctx.message, '1:00');
	const second = await playNext(ctx);
	second.hear(20000);
	loop.command.process(ctx.bot, null, ctx.message, '');
	skip.command.process(ctx.bot, null, ctx.message, '');
	const third = await playNext(ctx);
	loop.command.process(ctx.bot, null, ctx.message, '');
	third.hear(15000);
	const head = ctx.bot.songQueue[0];
	head.isSeeking = true;
	head.seekOffset = 0;
	ctx.bot.dispatcher.stop(true);
	await playNext(ctx);
	assert.deepStrictEqual(cuts(ctx), [['A', null, false], ['A', null, false], ['A', null, false]]);
});

test('a stop with no cause, as Hitster and the trap runner make, reports none, and so does a !skip it follows before the Idle', async () => {
	const ctx = await playingA({ queue: ['A', 'B', 'C'].map(plex) });
	ctx.bot.stop();
	await until(() => ctx.heard.length === 1, 'A\'s Idle');
	const b = await playNext(ctx);
	b.hear(10000);
	skip.command.process(ctx.bot, null, ctx.message, '');
	ctx.bot.stop();
	await until(() => ctx.heard.length === 2, 'B\'s Idle');
	assert.deepStrictEqual(cuts(ctx), [['A', null, false], ['B', null, false]]);
});

test('a stream that fails reports no cut, and a !skip made before the error keeps its cause', async () => {
	const ctx = await playingA({ queue: ['A', 'B', 'C'].map(plex) });
	ctx.player.emit('error', new Error('read ECONNRESET'));
	ctx.player.go(AudioPlayerStatus.Idle);
	await until(() => ctx.heard.length === 1, 'A\'s Idle');
	const b = await playNext(ctx);
	b.hear(10000);
	skip.command.process(ctx.bot, null, ctx.message, '');
	b.emit('error', new Error('read ECONNRESET'));
	b.go(AudioPlayerStatus.Idle);
	await until(() => ctx.heard.length === 2, 'B\'s Idle');
	assert.deepStrictEqual(cuts(ctx), [['A', null, false], ['B', 'skip', false]]);
});

test('a !skip of a player a trap paused, and a !stop of one !pause paused, report paused', async () => {
	const ctx = await playingA({ queue: ['A', 'B', 'C'].map(plex) });
	ctx.player.pause();
	ctx.bot.isPaused = true;
	skip.command.process(ctx.bot, null, ctx.message, '');
	await until(() => ctx.heard.length === 1, 'A\'s Idle');
	const b = await playNext(ctx);
	b.hear(10000);
	pauseCmd.command.process(ctx.bot, null, ctx.message);
	assert.strictEqual(b.state.status, AudioPlayerStatus.Paused);
	stopCmd.command.process(ctx.bot, null, ctx.message);
	await until(() => ctx.heard.length === 2, 'B\'s Idle');
	assert.deepStrictEqual(cuts(ctx), [['A', 'skip', true], ['B', 'stop', true]]);
	assert.strictEqual(ctx.bot.isPaused, false);
});

test('the bot disconnected from the channel reports kick, and the next track joins again as before', async () => {
	const ctx = await playingA();
	const conn = ctx.bot.conn;
	disconnect(conn);
	ctx.cache.set('bot', { channelId: null });
	ctx.player.go(AudioPlayerStatus.Idle);
	await until(() => ctx.fetches.length === 2, 'B\'s download');
	assert.deepStrictEqual(ctx.heard.map((h) => [h.entry.title, h.cut, h.paused, h.natural]), [['A', 'kick', false, false]]);
	assert.strictEqual(ctx.fetches[1].track.title, 'B');
	assert.notStrictEqual(ctx.bot.conn, conn, 'on a connection of its own');
	assert.deepStrictEqual(voiceCloses(), [{ reason: 'WebSocketClose', closeCode: 4014, runChannelId: 'c1', botChannelId: 'left', cut: 'kick' }]);
});

test('a close while the player was paused reports kick with paused, as read when the connection closed', async () => {
	const ctx = await playingA();
	pauseCmd.command.process(ctx.bot, null, ctx.message);
	disconnect(ctx.bot.conn);
	ctx.cache.set('bot', { channelId: null });
	resumeCmd.command.process(ctx.bot, null, ctx.message);
	assert.strictEqual(ctx.bot.isPaused, false);
	// A voice server update without an endpoint, after the close: still Disconnected, no new close.
	disconnect(ctx.bot.conn, { reason: VoiceConnectionDisconnectReason.EndpointRemoved, closeCode: null });
	ctx.player.go(AudioPlayerStatus.Idle);
	await settle();
	assert.deepStrictEqual(cutOf(ctx.heard[0]), ['kick', true], '!pause, the close, then !resume');

	players.length = 0;
	const trap = await playingA();
	trap.player.pause();
	trap.bot.isPaused = true;
	disconnect(trap.bot.conn);
	trap.cache.set('bot', { channelId: null });
	trap.bot.isPaused = false;
	trap.player.unpause();
	trap.player.go(AudioPlayerStatus.Idle);
	await settle();
	assert.deepStrictEqual(cutOf(trap.heard[0]), ['kick', true], 'a trap\'s pause, the close, then the trap lifting it');
});

test('a close on a later track, after a !skip while one was still downloading, still reads the pause at the close', async () => {
	const ctx = await playingA({ queue: ['A', 'B', 'C'].map(plex) });
	ctx.player.hear(200000, { ended: true });
	ctx.player.go(AudioPlayerStatus.Idle);
	await until(() => ctx.fetches.length === 2, 'B\'s download');
	skip.command.process(ctx.bot, null, ctx.message, '');
	ctx.fetches[1].arrive();
	await until(() => ctx.fetches.length === 3, 'C\'s download');
	ctx.fetches[2].arrive();
	await until(() => players.length === 2, 'C\'s player');
	const c = players[1];
	c.go(AudioPlayerStatus.Playing);
	c.hear(40000);
	pauseCmd.command.process(ctx.bot, null, ctx.message);
	disconnect(ctx.bot.conn);
	ctx.cache.set('bot', { channelId: null });
	resumeCmd.command.process(ctx.bot, null, ctx.message);
	c.go(AudioPlayerStatus.Idle);
	await settle();
	assert.deepStrictEqual(cuts(ctx), [['A', null, false], ['C', 'kick', true]]);
});

test('a connection without events, as the other Bot tests hand in, plays as before and a !skip still reports skip', async (t) => {
	const warnings = [];
	t.mock.method(logger, 'warn', (...args) => { warnings.push(args.join(' ')); });
	const ctx = setup([plex('A'), plex('B')]);
	ctx.bot.openConnection = async () => ({
		state: { status: VoiceConnectionStatus.Ready },
		subscribe() {},
		destroy() { this.state = { status: VoiceConnectionStatus.Destroyed }; }
	});
	const player = await playNext(ctx);
	player.hear(20000);
	assert.strictEqual(ctx.bot.closeWatch, null);
	skip.command.process(ctx.bot, null, ctx.message, '');
	await until(() => ctx.fetches.length === 2, 'B\'s download');
	assert.deepStrictEqual(cuts(ctx), [['A', 'skip', false]]);
	assert.deepStrictEqual(warnings, []);
});

test('a close that is no kick reports none: no cached voice state, the bot still in its channel or in another, no close code, a close Discord rejoins, a destroyed connection', async () => {
	const cases = [
		['no cache entry for the bot', null, (conn) => disconnect(conn)],
		['a dropped gateway session', { channelId: 'c1' }, (conn) => disconnect(conn)],
		['a move', { channelId: 'c1' }, (conn, cache) => { disconnect(conn); cache.set('bot', { channelId: 'c9' }); }],
		['an endpoint removed', { channelId: 'c1' }, (conn, cache) => { disconnect(conn, { reason: VoiceConnectionDisconnectReason.EndpointRemoved, closeCode: null }); cache.set('bot', { channelId: null }); }],
		['another close code', { channelId: 'c1' }, (conn, cache) => { conn.state = { ...conn.state, status: VoiceConnectionStatus.Signalling }; cache.set('bot', { channelId: null }); }],
		['destroyed', { channelId: 'c1' }, (conn, cache) => { conn.destroy(); cache.set('bot', { channelId: null }); }],
	];
	for (const [name, botState, close] of cases) {
		players.length = 0;
		const ctx = await playingA({ botState });
		close(ctx.bot.conn, ctx.cache);
		ctx.player.go(AudioPlayerStatus.Idle);
		await settle();
		assert.deepStrictEqual(cutOf(ctx.heard[0]), [null, false], name);
	}
});

test('an Idle whose connection reads Disconnected logs one voice-close event, whatever its cut; a close Discord rejoins or a destroyed connection logs none', async () => {
	const run = async (botState, close) => {
		players.length = 0;
		const ctx = await playingA({ botState });
		close(ctx.bot.conn, ctx.cache);
		ctx.player.go(AudioPlayerStatus.Idle);
		await settle();
	};
	await run({ channelId: 'c1' }, (conn, cache) => { disconnect(conn); cache.set('bot', { channelId: null }); });
	await run({ channelId: 'c1' }, (conn) => disconnect(conn));
	await run(null, (conn) => disconnect(conn));
	await run({ channelId: 'c1' }, (conn, cache) => { disconnect(conn, { reason: VoiceConnectionDisconnectReason.EndpointRemoved, closeCode: null }); cache.set('bot', { channelId: null }); });
	await run({ channelId: 'c1' }, (conn) => { conn.state = { ...conn.state, status: VoiceConnectionStatus.Signalling }; });
	await run({ channelId: 'c1' }, (conn) => conn.destroy());
	assert.deepStrictEqual(voiceCloses(), [
		{ reason: 'WebSocketClose', closeCode: 4014, runChannelId: 'c1', botChannelId: 'left', cut: 'kick' },
		{ reason: 'WebSocketClose', closeCode: 4014, runChannelId: 'c1', botChannelId: 'c1', cut: 'none' },
		{ reason: 'WebSocketClose', closeCode: 4014, runChannelId: 'c1', botChannelId: 'none', cut: 'none' },
		{ reason: 'EndpointRemoved', closeCode: 'none', runChannelId: 'c1', botChannelId: 'left', cut: 'none' },
	]);
});

test('each track\'s close listener goes at its Idle, or at the teardown of the run that replaces its player, so a shared connection holds one', async () => {
	const ctx = await playingA({ queue: ['A', 'B', 'C'].map(plex) });
	const conn = ctx.bot.conn;
	assert.strictEqual(conn.listenerCount('stateChange'), 1);
	assert.strictEqual(ctx.bot.closeWatch.connection, conn);
	ctx.player.hear(1000, { ended: true });
	ctx.player.go(AudioPlayerStatus.Idle);
	assert.strictEqual(conn.listenerCount('stateChange'), 0, 'A\'s Idle took its own');
	assert.strictEqual(ctx.bot.closeWatch, null);
	await playNext(ctx);
	assert.strictEqual(ctx.bot.conn, conn, 'B plays on the same connection');
	assert.strictEqual(conn.listenerCount('stateChange'), 1);
	const bWatch = ctx.bot.closeWatch;

	// What a Hitster turn does over music: unshift its clip and start it. B's Idle never runs.
	ctx.bot.songQueue.unshift(plex('Clip'));
	ctx.bot.playSong(ctx.message);
	await until(() => ctx.fetches.length === 3, 'the clip\'s download');
	ctx.fetches[2].arrive();
	await until(() => players.length === 3, 'the clip\'s player');
	assert.strictEqual(conn.listenerCount('stateChange'), 1, 'B\'s went with its player');
	assert.notStrictEqual(ctx.bot.closeWatch, bWatch);
	assert.strictEqual(ctx.bot.closeWatch.connection, conn);
});

