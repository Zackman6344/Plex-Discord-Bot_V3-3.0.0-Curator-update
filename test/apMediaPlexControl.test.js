// helpers/apMediaPlexControl.js: Plex control of the Plex Media traps and DeathLink deaths on a
// slot's own Plex player (spec 07-wave4.md 7.3; decisions D25, D32).
//
// What has to hold: Companion only for the listed apps on the server's network, terminate for every
// session; every command confirmed through the session list at +3 s and +8 s, whatever its answer;
// a pause trap leaves a session that is not playing alone and resumes only a pause still the bot's;
// a Companion command reaches only the session's own title, read from the session list, since the
// game's snapshot can be a poll old; two unconfirmed commands in a row leave a player alone for 6
// hours; Rewind and Shuffle Mode only go back; a stop reads the session list before terminate and
// sends nothing to a stream gone or moved on, tries terminate first and the Companion stop after it,
// follows the stream by its Session.id, answers no stop when it reached nothing, and says whether a
// terminate Plex did not refuse or a Companion stop went out; a terminate refused 401 or 403 is off
// for the process with one warning; one effect at a time per player; a Remote Control's resume left
// unconfirmed answers retry; stop() lifts every pause PMS has answered and answers once its lifting
// plays have.
//
// Harness: a fake pms whose /status/sessions rows are scripted and whose players take the commands
// sent to them unless told otherwise; hand timers on an injected clock, so the +3 s and +8 s reads
// and a pause's end run only when a test moves the clock; an injected random. Sessions are built in
// the shape helpers/apMediaWatch.js sessionSnapshot gives (02-interfaces.md 2.11). The tests of the
// read before terminate and of whether a stop went out run the control over helpers/apMediaPlex.js
// createPms instead, with an injected config for pms.test and a recording fetch that throws for any
// other host (09-waves.md 9.3). Nothing touches the network.

const test = require('node:test');
const assert = require('node:assert');
const {
	createPlexControl, capability, PLAYERS, PLEX_TRAPS, PAUSES, BACK_MS, SHUFFLE_BACK_MIN_MS, CONFIRM_AFTER_MS, DISTRUST_MS, REASON_MAX, RESUME_RETRY_MS, _internal,
} = require('../helpers/apMediaPlexControl.js');
const { createPms } = require('../helpers/apMediaPlex.js');

const START = 1800000000000;
const OWNER = '100000000000000001';
const FRIEND = '100000000000000002';

async function flush() {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

function hand(start = START) {
	const s = { now: start, seq: 0, pending: [] };
	const timers = {
		setTimeout(fn, ms) {
			const h = { id: ++s.seq, due: s.now + Math.max(0, Number(ms) || 0), fn, unrefd: false };
			h.unref = () => {
				h.unrefd = true;
				return h;
			};
			s.pending.push(h);
			return h;
		},
		clearTimeout(h) {
			s.pending = s.pending.filter((x) => x !== h);
		},
	};
	return {
		timers,
		now: () => s.now,
		bump(ms) {
			s.now += ms;
		},
		waits: () => s.pending.map((h) => h.due - s.now).sort((a, b) => a - b),
		allUnref: () => s.pending.every((h) => h.unrefd),
		async advance(ms) {
			const end = s.now + ms;
			for (;;) {
				await flush();
				const next = s.pending.filter((h) => h.due <= end).sort((a, b) => a.due - b.due || a.id - b.id)[0];
				if (!next) break;
				s.pending = s.pending.filter((h) => h !== next);
				s.now = Math.max(s.now, next.due);
				next.fn();
			}
			s.now = Math.max(s.now, end);
			await flush();
		},
	};
}

// One /status/sessions row as Plex sends it.
function row({ machine = 'htpc-1', product = 'Plex HTPC', version = '1.71.1', title = 'Living Room', local = true, state = 'playing', offset = 600000, rk = 2001, type = 'movie', key = '12', id = 'sess-1', session = true } = {}) {
	const r = {
		ratingKey: String(rk), type, viewOffset: offset, duration: 8160000, sessionKey: key,
		User: { id: '1', title: 'Owner' },
		Player: { machineIdentifier: machine, product, platform: 'Windows', platformVersion: '10', version, title, state, local },
	};
	if (session) r.Session = { id, location: local ? 'lan' : 'wan' };
	return r;
}

// sessionSnapshot's shape, with the entryKey and title the game's plexRows add.
function snap(r, at = START) {
	const p = r.Player || null;
	const text = (v) => (v === undefined || v === null || v === '' ? null : String(v));
	return {
		sessionId: String((r.Session && r.Session.id) || r.sessionKey || ''),
		sessionKey: text(r.sessionKey),
		accountId: 1,
		ratingKey: Number(r.ratingKey),
		type: String(r.type),
		state: String((p && p.state) || ''),
		viewOffset: r.viewOffset,
		duration: r.duration,
		at,
		terminateId: r.Session && r.Session.id ? String(r.Session.id) : null,
		showKey: null,
		player: {
			machineIdentifier: p ? text(p.machineIdentifier) : null,
			product: p ? text(p.product) : null,
			platform: p ? text(p.platform) : null,
			platformVersion: p ? text(p.platformVersion) : null,
			version: p ? text(p.version) : null,
			title: p ? text(p.title) : null,
			local: !!(p && p.local === true) || !!(r.Session && r.Session.location === 'lan'),
		},
		entryKey: 'movie|2001',
		title: 'The Matrix',
	};
}

// A PMS whose players take every command sent to them unless `deaf` names them; `answer` and
// `terminateAnswer` replace the 200 a command gets. A command with `lands: false` in its answer does
// nothing. After startPlayback() a playing row's offset moves on with the clock.
function fakePlex(clock) {
	const since = new Map();
	const p = {
		rows: [],
		calls: [],
		deaf: new Set(),
		lateMs: 0,
		answer: null,
		terminateAnswer: null,
		readsLeft: Infinity,
		nextReadMs: 0,
		playback: false,
		startPlayback() {
			p.playback = true;
			for (const r of p.rows) since.set(r, clock.now());
		},
		async sessions() {
			p.calls.push(['sessions']);
			if (p.nextReadMs) {
				clock.bump(p.nextReadMs);
				p.nextReadMs = 0;
			}
			if (p.readsLeft <= 0) throw Object.assign(new Error('Plex at pms.test:32400 could not be reached for /status/sessions: ECONNREFUSED.'), { code: 'UNREACHABLE' });
			p.readsLeft -= 1;
			return p.rows.map((r) => ({ ...JSON.parse(JSON.stringify(r)), viewOffset: offsetNow(r) }));
		},
		async companion(cmd, { target, type, params } = {}) {
			p.calls.push(['companion', cmd, target, type, params ? { ...params } : null]);
			const given = typeof p.answer === 'function' ? p.answer(cmd, target) : null;
			const answer = given || { ok: true, status: 200, code: null };
			if (!p.deaf.has(target) && answer.lands !== false) land(() => take(cmd, target, params));
			return { ok: answer.ok, status: answer.status, code: answer.code };
		},
		async terminate(sessionId, reason) {
			p.calls.push(['terminate', sessionId, reason]);
			const given = typeof p.terminateAnswer === 'function' ? p.terminateAnswer(sessionId) : null;
			if (given) return given;
			land(() => {
				p.rows = p.rows.filter((r) => !(r.Session && r.Session.id === sessionId));
			});
			return { ok: true, status: 200, code: null };
		},
	};
	function offsetNow(r) {
		if (!p.playback || r.Player.state !== 'playing' || !since.has(r)) return r.viewOffset;
		return r.viewOffset + (clock.now() - since.get(r));
	}
	function land(fn) {
		if (p.lateMs) clock.timers.setTimeout(fn, p.lateMs);
		else fn();
	}
	function take(cmd, target, params) {
		if (cmd === 'stop') {
			p.rows = p.rows.filter((r) => r.Player.machineIdentifier !== target);
			return;
		}
		for (const r of p.rows.filter((x) => x.Player.machineIdentifier === target)) {
			r.viewOffset = offsetNow(r);
			if (since.has(r)) since.set(r, clock.now());
			if (cmd === 'pause') r.Player.state = 'paused';
			if (cmd === 'play') r.Player.state = 'playing';
			if (cmd === 'seekTo') r.viewOffset = params.offset;
		}
	}
	return p;
}

function setup({ random = () => 0.5, onEnd = null } = {}) {
	_internal.reset();
	const clock = hand();
	const pms = fakePlex(clock);
	const ends = [];
	const warns = [];
	const logger = { warn: (...args) => warns.push(args.join(' ')), info: () => {} };
	const ctl = createPlexControl({ pms, now: clock.now, timers: clock.timers, logger, onEnd: onEnd || ((info) => ends.push(info)), random });
	return { clock, pms, ends, warns, ctl, logger };
}

function track(promise) {
	const t = { done: false, value: undefined };
	promise.then((value) => {
		t.done = true;
		t.value = value;
	});
	return t;
}

// For a call that must answer without waiting on a timer: a regression that waits fails here
// instead of hanging the file.
async function answered(promise) {
	const t = track(promise);
	await flush();
	assert.ok(t.done, 'answered without waiting for a timer');
	return t.value;
}

const commands = (pms) => pms.calls.filter((c) => c[0] === 'companion').map((c) => c.slice(1));
const names = (pms) => commands(pms).map((c) => c[0]);
const reads = (pms) => pms.calls.filter((c) => c[0] === 'sessions').length;
const terminates = (pms) => pms.calls.filter((c) => c[0] === 'terminate');
const who = { userId: OWNER, slot: 'Zack' };

async function pauseInForce(h, kind = 'commercial_break', r = row()) {
	h.pms.rows.push(r);
	const out = track(h.ctl.apply(kind, { session: snap(r), ...who }));
	await h.clock.advance(CONFIRM_AFTER_MS[0]);
	assert.strictEqual(out.value && out.value.applied, true, 'the pause is in force');
	return out.value;
}

test('capability: Companion for Plex HTPC, Roku, Xbox and the LG and Samsung apps of 5.94 on the server\'s network; terminate for every session', () => {
	const cases = [
		[{ product: 'Plex HTPC', version: '1.71.1' }, true],
		[{ product: 'plex htpc', version: '1.71.1' }, true],
		[{ product: 'Plex for Roku', version: '8.4.1.4000' }, true],
		[{ product: 'Plex for Xbox', version: '5.10.0' }, true],
		[{ product: 'Plex for Xbox One', version: '5.10.0' }, true],
		[{ product: 'Plex for LG', version: '5.94.1' }, true],
		[{ product: 'Plex for Samsung', version: '5.94.0-2201' }, true],
		[{ product: 'Plex for LG', version: '6.2.0' }, false],
		[{ product: 'Plex for LG', version: '5.9.4' }, false],
		[{ product: 'Plex for Samsung', version: '5.940' }, false],
		[{ product: 'Plex Web', version: '4.145.1' }, false],
		[{ product: 'Plexamp', version: '4.12.4' }, false],
		[{ product: 'Plex for Android (TV)', version: '10.30.0' }, false],
		[{ product: 'Plex HTPC Beta', version: '1.71.1' }, false],
		[{ product: 'Plex HTPC', version: '1.71.1', local: false }, false],
		[{ product: 'Plex HTPC', version: '1.71.1', machine: '' }, false],
	];
	for (const [player, companion] of cases) {
		assert.deepStrictEqual(capability(snap(row(player))), { companion, terminate: true }, JSON.stringify(player));
	}
	const noPlayer = snap({ ratingKey: '2001', type: 'movie', sessionKey: '12' });
	for (const s of [noPlayer, null, undefined, {}]) assert.deepStrictEqual(capability(s), { companion: false, terminate: true });
	const lan = snap(row({ local: false }));
	lan.player.local = true;
	assert.deepStrictEqual(capability(lan), { companion: true, terminate: true }, 'local as the snapshot reads it');
	assert.deepStrictEqual(capability(snap(row()), { untrusted: (m) => m === 'htpc-1' }), { companion: false, terminate: true });
	assert.deepStrictEqual(capability(snap(row()), { untrusted: (m) => m === 'roku-7' }), { companion: true, terminate: true });
	assert.deepStrictEqual(PLEX_TRAPS, ['commercial_break', 'intermission', 'rewind', 'shuffle_mode']);
	assert.ok(Object.isFrozen(PLEX_TRAPS) && Object.isFrozen(PLAYERS) && PLAYERS.every((p) => Object.isFrozen(p)));
	assert.strictEqual(PLAYERS.length, 4);
	assert.deepStrictEqual([PAUSES, BACK_MS, SHUFFLE_BACK_MIN_MS, CONFIRM_AFTER_MS, DISTRUST_MS, REASON_MAX, RESUME_RETRY_MS], [{ commercial_break: 30000, intermission: 60000 }, 300000, 60000, [3000, 5000], 21600000, 100, 5000]);
});

test('canApply takes the four Plex traps only, on a session whose player takes Companion', () => {
	const { ctl } = setup();
	const htpc = snap(row());
	for (const kind of PLEX_TRAPS) assert.strictEqual(ctl.canApply(kind, htpc), true, kind);
	for (const kind of ['slow_motion', 'buffering', 'rights_expired', 'remote_control', '', undefined]) assert.strictEqual(ctl.canApply(kind, htpc), false, String(kind));
	assert.strictEqual(ctl.canApply('commercial_break', snap(row({ product: 'Plex Web', local: false }))), false);
	assert.strictEqual(ctl.canApply('commercial_break', null), false);
});

test('Commercial Break pauses the player, confirmed paused at +3 s, and at 30 s resumes it, confirmed playing, with onEnd done', async () => {
	const { clock, pms, ends, ctl } = setup();
	pms.rows = [row()];
	const out = track(ctl.apply('commercial_break', { session: snap(pms.rows[0]), ...who }));
	await clock.advance(2999);
	assert.strictEqual(out.done, false, 'no answer before the +3 s read');
	assert.deepStrictEqual(commands(pms), [['pause', 'htpc-1', 'movie', null]]);
	assert.strictEqual(reads(pms), 1, 'the session list is read once before the pause');
	await clock.advance(1);
	assert.deepStrictEqual(out.value, { applied: true, line: 'the Plex player pauses for 30 seconds', until: START + 30000, id: out.value.id });
	assert.ok(Number.isSafeInteger(out.value.id) && out.value.id >= 1000000000, `id ${out.value.id}`);
	assert.strictEqual(reads(pms), 2);
	assert.deepStrictEqual(clock.waits(), [27000], 'the pause ends 30 s after the command');
	assert.ok(clock.allUnref(), 'every timer is unref\'d');
	await clock.advance(26999);
	assert.deepStrictEqual(names(pms), ['pause']);
	await clock.advance(1);
	assert.deepStrictEqual(names(pms), ['pause', 'play']);
	assert.deepStrictEqual(commands(pms)[1], ['play', 'htpc-1', 'movie', null]);
	assert.deepStrictEqual(ends, [], 'not before the resume is confirmed');
	await clock.advance(3000);
	assert.deepStrictEqual(ends, [{ id: out.value.id, userId: OWNER, slot: 'Zack', kind: 'commercial_break', where: 'plex', line: 'the Plex player plays again', how: 'done' }]);
	assert.strictEqual(pms.rows[0].Player.state, 'playing');
	assert.deepStrictEqual(clock.waits(), []);
});

test('Intermission pauses 60 s; two pauses on two players get ids one apart', async () => {
	const h = setup();
	const a = await pauseInForce(h, 'intermission');
	assert.deepStrictEqual(a, { applied: true, line: 'the Plex player pauses for 60 seconds', until: START + 60000, id: a.id });
	const b = await pauseInForce(h, 'commercial_break', row({ machine: 'htpc-2', id: 'sess-2', key: '13' }));
	assert.strictEqual(b.id, a.id + 1);
	assert.strictEqual(b.until, START + 3000 + 30000);
	await h.clock.advance(60000 - 6000);
	await h.clock.advance(3000);
	assert.deepStrictEqual(h.ends.map((e) => [e.kind, e.how, e.id]), [['commercial_break', 'done', b.id], ['intermission', 'done', a.id]]);
});

test('a pause confirmed only at +8 s still ends 30 s after its command', async () => {
	const { clock, pms, ctl } = setup();
	pms.rows = [row()];
	pms.lateMs = 4000;
	const out = track(ctl.apply('commercial_break', { session: snap(pms.rows[0]), ...who }));
	await clock.advance(3000);
	assert.strictEqual(out.done, false, 'still playing at +3 s');
	await clock.advance(5000);
	assert.deepStrictEqual(out.value, { applied: true, line: 'the Plex player pauses for 30 seconds', until: START + 30000, id: out.value.id });
	assert.deepStrictEqual(clock.waits(), [22000]);
});

test('someone resuming during the pause ends it early: no play is sent', async () => {
	const h = setup();
	const out = await pauseInForce(h);
	h.pms.rows[0].Player.state = 'playing';
	await h.clock.advance(27000);
	assert.deepStrictEqual(h.ends, [{ id: out.id, userId: OWNER, slot: 'Zack', kind: 'commercial_break', where: 'plex', line: 'someone resumed the Plex player early', how: 'early' }]);
	assert.deepStrictEqual(names(h.pms), ['pause']);
});

test('a stream gone by the pause\'s end ends it with gone; a stream gone at the +3 s read, not playing, or not listed is absent', async () => {
	const h = setup();
	const out = await pauseInForce(h);
	h.pms.rows = [];
	await h.clock.advance(27000);
	assert.deepStrictEqual(h.ends, [{ id: out.id, userId: OWNER, slot: 'Zack', kind: 'commercial_break', where: 'plex', line: 'the Plex stream ended', how: 'gone' }]);
	assert.deepStrictEqual(names(h.pms), ['pause']);

	// Plex may keep the Session.id on the next title: that title is not the paused one, and gets no play.
	const next = setup();
	const was = await pauseInForce(next);
	next.pms.rows = [row({ rk: 999999, key: '13', state: 'paused' })];
	await next.clock.advance(27000);
	assert.deepStrictEqual(next.ends.map((e) => [e.id, e.how]), [[was.id, 'gone']]);
	assert.deepStrictEqual(names(next.pms), ['pause']);

	const g = setup();
	g.pms.rows = [row()];
	g.pms.answer = (cmd) => {
		if (cmd === 'pause') g.pms.rows = [];
		return null;
	};
	const gone = track(g.ctl.apply('intermission', { session: snap(row()), ...who }));
	await g.clock.advance(3000);
	assert.deepStrictEqual(gone.value, { applied: false, reason: 'absent' });
	assert.deepStrictEqual(g.clock.waits(), []);

	for (const rows of [[row({ state: 'paused' })], [], [row({ id: 'sess-9', key: '99' })], [row({ id: 'sess-9' })], [row({ rk: 999999 })]]) {
		const p = setup();
		p.pms.rows = rows;
		assert.deepStrictEqual(await answered(p.ctl.apply('commercial_break', { session: snap(row()), ...who })), { applied: false, reason: 'absent' }, JSON.stringify(rows.map((r) => [r.Session.id, r.ratingKey])));
		assert.deepStrictEqual(commands(p.pms), [], 'nothing sent: the trap waits');
	}
	for (const kind of ['rewind', 'shuffle_mode']) {
		const p = setup();
		p.pms.rows = [row({ state: 'paused' })];
		assert.deepStrictEqual(await answered(p.ctl.apply(kind, { session: snap(row()), ...who })), { applied: false, reason: 'absent' }, kind);
		assert.deepStrictEqual(commands(p.pms), [], `${kind} waits for a play too`);
	}
});

test('a session list that cannot be read before the command answers busy and sends nothing', async () => {
	const { pms, ctl } = setup();
	pms.rows = [row()];
	pms.readsLeft = 0;
	assert.deepStrictEqual(await answered(ctl.apply('commercial_break', { session: snap(row()), ...who })), { applied: false, reason: 'busy' });
	assert.deepStrictEqual(commands(pms), []);
});

test('a pause whose end finds the session list unreadable resumes anyway, and the play\'s answer decides', async () => {
	const h = setup();
	const out = await pauseInForce(h);
	h.pms.readsLeft = 0;
	await h.clock.advance(27000);
	assert.deepStrictEqual(names(h.pms), ['pause', 'play']);
	await h.clock.advance(8000);
	assert.deepStrictEqual(h.ends.map((e) => [e.id, e.how]), [[out.id, 'done']]);
});

test('a player that does not take the resume stays paused, with its own end word, after the +8 s read', async () => {
	const h = setup();
	const out = await pauseInForce(h);
	h.pms.deaf.add('htpc-1');
	await h.clock.advance(27000 + 3000);
	assert.deepStrictEqual(h.ends, []);
	await h.clock.advance(5000);
	assert.deepStrictEqual(h.ends, [{ id: out.id, userId: OWNER, slot: 'Zack', kind: 'commercial_break', where: 'plex', line: 'the Plex player did not take the resume, so it stays paused', how: 'paused' }]);
	assert.strictEqual(h.pms.rows[0].Player.state, 'paused');
});

test('two unconfirmed commands in a row answer busy and leave the player alone for 6 hours', async () => {
	const { clock, pms, warns, ctl } = setup();
	pms.rows = [row()];
	pms.deaf.add('htpc-1');
	const s = snap(row());
	const first = track(ctl.apply('commercial_break', { session: s, ...who }));
	await clock.advance(3000);
	assert.strictEqual(first.done, false, 'the +8 s read still to come');
	await clock.advance(5000);
	assert.deepStrictEqual(first.value, { applied: false, reason: 'busy' });
	assert.strictEqual(ctl.canApply('intermission', s), true, 'one miss is not enough');
	assert.deepStrictEqual(warns, []);
	const second = track(ctl.apply('intermission', { session: s, ...who }));
	await clock.advance(8000);
	assert.deepStrictEqual(second.value, { applied: false, reason: 'busy' });
	assert.strictEqual(ctl.canApply('commercial_break', s), false);
	assert.strictEqual(warns.length, 1);
	assert.match(warns[0], /Living Room/);
	assert.match(warns[0], /6 hours/);
	assert.deepStrictEqual(await answered(ctl.apply('rewind', { session: s, ...who })), { applied: false, reason: 'absent' });
	assert.deepStrictEqual(names(pms), ['pause', 'pause'], 'nothing more goes to an untrusted player');
	assert.deepStrictEqual(clock.waits(), []);
	await clock.advance(DISTRUST_MS - 1);
	assert.strictEqual(ctl.canApply('commercial_break', s), false);
	await clock.advance(1);
	assert.strictEqual(ctl.canApply('commercial_break', s), true, 'trusted again after 6 hours');
	assert.strictEqual(ctl.canApply('commercial_break', snap(row({ machine: 'htpc-2' }))), true, 'other players never were untrusted');
});

test('a confirmed command clears the misses before it, so only two in a row mark a player', async () => {
	const { clock, pms, ctl } = setup();
	pms.rows = [row()];
	const s = snap(row());
	pms.deaf.add('htpc-1');
	const miss = track(ctl.apply('rewind', { session: s, ...who }));
	await clock.advance(8000);
	assert.deepStrictEqual(miss.value, { applied: false, reason: 'busy' });
	pms.deaf.delete('htpc-1');
	const hit = track(ctl.apply('rewind', { session: s, ...who }));
	await clock.advance(3000);
	assert.strictEqual(hit.value.applied, true);
	pms.deaf.add('htpc-1');
	const again = track(ctl.apply('shuffle_mode', { session: s, ...who }));
	await clock.advance(8000);
	assert.deepStrictEqual(again.value, { applied: false, reason: 'busy' });
	assert.strictEqual(ctl.canApply('rewind', s), true);
});

test('Rewind goes back 5 minutes from the offset read just before it, played on while that read took, or to the start', async () => {
	const { clock, pms, ctl } = setup();
	pms.rows = [row({ offset: 600000 })];
	pms.nextReadMs = 2000;
	const stale = snap(row({ offset: 0 }), START - 30000);
	const out = track(ctl.apply('rewind', { session: stale, ...who }));
	await clock.advance(3000);
	assert.deepStrictEqual(out.value, { applied: true, line: 'the Plex player goes back 5 minutes' });
	assert.deepStrictEqual(commands(pms), [['seekTo', 'htpc-1', 'movie', { offset: 302000 }]]);
	assert.deepStrictEqual(clock.waits(), [], 'a seek leaves no effect in force');

	pms.rows = [row({ offset: 240000, type: 'track' })];
	const start = track(ctl.apply('rewind', { session: snap(pms.rows[0]), ...who }));
	await clock.advance(3000);
	assert.deepStrictEqual(start.value, { applied: true, line: 'the Plex player goes back to the start' });
	assert.deepStrictEqual(commands(pms)[1], ['seekTo', 'htpc-1', 'track', { offset: 0 }]);
});

test('with the stream playing on, a seek counts once its offset reads nearer the target than the point it left', async () => {
	const { clock, pms, ctl } = setup();
	pms.rows = [row({ offset: 1200000 })];
	pms.startPlayback();
	await clock.advance(10000);
	const out = track(ctl.apply('rewind', { session: snap(pms.rows[0]), ...who }));
	await clock.advance(3000);
	assert.deepStrictEqual(out.value, { applied: true, line: 'the Plex player goes back 5 minutes' });
	assert.deepStrictEqual(commands(pms), [['seekTo', 'htpc-1', 'movie', { offset: 910000 }]]);
	pms.deaf.add('htpc-1');
	const lost = track(ctl.apply('rewind', { session: snap(pms.rows[0]), ...who }));
	await clock.advance(8000);
	assert.deepStrictEqual(lost.value, { applied: false, reason: 'busy' }, 'the offset read on from where it was');
	assert.deepStrictEqual(commands(pms)[1], ['seekTo', 'htpc-1', 'movie', { offset: 613000 }]);
});

test('Shuffle Mode jumps back to a random point at least a minute back, to the start under 2 minutes in, never forward', async () => {
	const cases = [
		[600000, 0.5, 270000, 'the Plex player jumps back to 4:30'],
		[5400000, 0.9, 4806000, 'the Plex player jumps back to 1:20:06'],
		[600000, 0, 0, 'the Plex player goes back to the start'],
		[120000, 1, 60000, 'the Plex player jumps back to 1:00'],
		[119999, 0.5, 0, 'the Plex player goes back to the start'],
		[600000, 7, 540000, 'the Plex player jumps back to 9:00'],
		[600000, -3, 0, 'the Plex player goes back to the start'],
	];
	for (const [offset, r, target, line] of cases) {
		const { clock, pms, ctl } = setup({ random: () => r });
		pms.rows = [row({ offset })];
		const out = track(ctl.apply('shuffle_mode', { session: snap(pms.rows[0]), ...who }));
		await clock.advance(3000);
		assert.deepStrictEqual(out.value, { applied: true, line }, `${offset} ${r}`);
		assert.deepStrictEqual(commands(pms), [['seekTo', 'htpc-1', 'movie', { offset: target }]], `${offset} ${r}`);
		assert.ok(target <= Math.max(0, offset - SHUFFLE_BACK_MIN_MS) || target === 0, 'never forward');
	}
});

test('a seek whose answer times out but lands counts, read back from the session list; one that never lands is busy', async () => {
	const { clock, pms, ctl } = setup();
	pms.rows = [row({ offset: 900000 })];
	pms.answer = () => ({ ok: false, status: null, code: 'TIMEOUT' });
	const landed = track(ctl.apply('rewind', { session: snap(pms.rows[0]), ...who }));
	await clock.advance(3000);
	assert.deepStrictEqual(landed.value, { applied: true, line: 'the Plex player goes back 5 minutes' });
	pms.rows = [row({ offset: 900000 })];
	pms.answer = () => ({ ok: false, status: null, code: 'TIMEOUT', lands: false });
	const lost = track(ctl.apply('rewind', { session: snap(pms.rows[0]), ...who }));
	await clock.advance(8000);
	assert.deepStrictEqual(lost.value, { applied: false, reason: 'busy' });
	assert.strictEqual(pms.rows[0].viewOffset, 900000);
});

test('with the session list unreadable after a command, the command\'s own answer decides, and no miss is counted', async () => {
	const { clock, pms, ctl } = setup();
	pms.rows = [row()];
	pms.readsLeft = 1;
	const taken = track(ctl.apply('commercial_break', { session: snap(row()), ...who }));
	await clock.advance(8000);
	assert.strictEqual(taken.value.applied, true, 'a 200 with nothing to read it back by');
	const s2 = snap(row({ machine: 'htpc-2', id: 'sess-2', key: '13' }));
	pms.rows.push(row({ machine: 'htpc-2', id: 'sess-2', key: '13' }));
	for (let i = 0; i < 2; i++) {
		pms.readsLeft = 1;
		pms.answer = () => ({ ok: false, status: null, code: 'TIMEOUT', lands: false });
		const lost = track(ctl.apply('rewind', { session: s2, ...who }));
		await clock.advance(8000);
		assert.deepStrictEqual(lost.value, { applied: false, reason: 'busy' });
	}
	assert.strictEqual(ctl.canApply('rewind', s2), true, 'an unread outcome is no miss');
});

test('one effect at a time per player: a second trap on it is busy while the first is pending or in force', async () => {
	const h = setup();
	h.pms.rows = [row(), row({ machine: 'htpc-2', id: 'sess-2', key: '13' })];
	const s = snap(h.pms.rows[0]);
	const first = track(h.ctl.apply('commercial_break', { session: s, ...who }));
	await flush();
	assert.deepStrictEqual(await answered(h.ctl.apply('rewind', { session: s, ...who })), { applied: false, reason: 'busy' }, 'pending');
	await h.clock.advance(3000);
	assert.strictEqual(first.value.applied, true);
	const callsBefore = h.pms.calls.length;
	assert.deepStrictEqual(await answered(h.ctl.apply('shuffle_mode', { session: s, ...who })), { applied: false, reason: 'busy' }, 'in force');
	assert.strictEqual(h.pms.calls.length, callsBefore, 'a busy player gets no read and no command');
	const other = track(h.ctl.apply('rewind', { session: snap(h.pms.rows[1]), userId: FRIEND, slot: 'Pal' }));
	await h.clock.advance(3000);
	assert.strictEqual(other.value.applied, true, 'another player is free');
	await h.clock.advance(24000 + 3000);
	assert.deepStrictEqual(h.ends.map((e) => e.how), ['done']);
	const after = track(h.ctl.apply('rewind', { session: s, ...who }));
	await h.clock.advance(3000);
	assert.strictEqual(after.value.applied, true, 'free again once the pause ended');
});

test('a trap kind with no Plex effect throws, and a session that takes no Companion is absent with nothing sent', async () => {
	const { pms, ctl } = setup();
	pms.rows = [row({ product: 'Plex Web', local: false })];
	for (const kind of ['slow_motion', 'buffering', 'rights_expired']) {
		assert.ok((await answered(ctl.apply(kind, { session: snap(row()), ...who }).then(() => null, (err) => err))) instanceof TypeError, kind);
	}
	assert.deepStrictEqual(await answered(ctl.apply('commercial_break', { session: snap(pms.rows[0]), ...who })), { applied: false, reason: 'absent' });
	assert.deepStrictEqual(pms.calls, []);
});

test('stopStream ends the stream with terminate, confirmed gone at +3 s, the reason clipped to 100', async () => {
	const { clock, pms, ctl } = setup();
	pms.rows = [row()];
	const reason = `Your rights to ${'The Matrix Reloaded '.repeat(8)}expired.`;
	const out = track(ctl.stopStream(snap(pms.rows[0]), { reason }));
	await clock.advance(2999);
	assert.strictEqual(out.done, false);
	await clock.advance(1);
	assert.deepStrictEqual(out.value, { stopped: true, how: 'terminate', code: null, sent: true });
	assert.deepStrictEqual(terminates(pms), [['terminate', 'sess-1', reason.slice(0, 100)]]);
	assert.strictEqual(terminates(pms)[0][2].length, REASON_MAX);
	assert.deepStrictEqual(commands(pms), []);

	const unread = setup();
	unread.pms.rows = [row()];
	unread.pms.readsLeft = 0;
	const blind = track(unread.ctl.stopStream(snap(row()), { reason: 'x' }));
	await unread.clock.advance(8000);
	assert.deepStrictEqual(blind.value, { stopped: true, how: 'terminate', code: null, sent: true }, 'with nothing to read it back by, the 200 counts');
	assert.deepStrictEqual(commands(unread.pms), []);
});

test('stopStream falls back to the Companion stop when terminate does not end the stream, and otherwise reports why', async () => {
	const fallback = setup();
	fallback.pms.rows = [row()];
	fallback.pms.terminateAnswer = () => ({ ok: false, status: 500, code: 'HTTP_500' });
	const out = track(fallback.ctl.stopStream(snap(row()), { reason: 'DeathLink from Alice.' }));
	await fallback.clock.advance(8000);
	assert.strictEqual(out.done, false, 'still listed at +3 s and +8 s: then the Companion stop');
	assert.deepStrictEqual(commands(fallback.pms), [['stop', 'htpc-1', 'movie', null]]);
	assert.strictEqual(reads(fallback.pms), 3, 'the read before terminate, then its read-back, which just found it listed: no read before the stop');
	await fallback.clock.advance(3000);
	assert.deepStrictEqual(out.value, { stopped: true, how: 'companion', code: null, sent: true });

	const neither = setup();
	neither.pms.rows = [row({ product: 'Plex Web', local: false })];
	neither.pms.terminateAnswer = () => ({ ok: false, status: 500, code: 'HTTP_500' });
	const no = track(neither.ctl.stopStream(snap(neither.pms.rows[0]), { reason: 'x' }));
	await neither.clock.advance(8000);
	assert.deepStrictEqual(no.value, { stopped: false, how: null, code: 'HTTP_500', sent: true }, 'a 500 went out');
	assert.deepStrictEqual(commands(neither.pms), []);

	const ignored = setup();
	ignored.pms.rows = [row({ product: 'Plexamp', local: true, type: 'track' })];
	ignored.pms.terminateAnswer = () => ({ ok: true, status: 200, code: null });
	const still = track(ignored.ctl.stopStream(snap(ignored.pms.rows[0]), { reason: 'x' }));
	await ignored.clock.advance(8000);
	assert.deepStrictEqual(still.value, { stopped: false, how: null, code: 'UNCONFIRMED', sent: true });

	const deaf = setup();
	deaf.pms.rows = [row()];
	deaf.pms.terminateAnswer = () => ({ ok: false, status: 500, code: 'HTTP_500' });
	deaf.pms.deaf.add('htpc-1');
	const stuck = track(deaf.ctl.stopStream(snap(row()), { reason: 'x' }));
	await deaf.clock.advance(16000);
	assert.deepStrictEqual(stuck.value, { stopped: false, how: null, code: 'HTTP_500', sent: true });
});

test('a row without Session skips terminate (NO_SESSION_ID) and takes the Companion stop', async () => {
	const h = setup();
	h.pms.rows = [row({ session: false })];
	const s = snap(h.pms.rows[0]);
	assert.strictEqual(s.terminateId, null);
	const out = track(h.ctl.stopStream(s, { reason: 'x' }));
	await h.clock.advance(3000);
	assert.deepStrictEqual(out.value, { stopped: true, how: 'companion', code: null, sent: true });
	assert.deepStrictEqual(terminates(h.pms), []);

	const web = setup();
	web.pms.rows = [row({ session: false, product: 'Plex Web', local: false })];
	assert.deepStrictEqual(await answered(web.ctl.stopStream(snap(web.pms.rows[0]), { reason: 'x' })), { stopped: false, how: null, code: 'NO_SESSION_ID', sent: false });
	assert.deepStrictEqual(web.pms.calls, []);
});

test('the Companion stop follows a read of the session list: a player that moved on is not stopped, and the answer says the stream had ended (GONE) or plays another title (MOVED)', async () => {
	// After a refused or skipped terminate the stop would reach whatever the player plays now, and the
	// game's snapshot can be a poll old. No stop reached the stream, so the game must not read a stop.
	// A refused terminate for a Plex Web session (no Companion stop) turns terminate off first, so the
	// read before the Companion stop is the one that decides.
	const web = row({ machine: 'web-1', id: 'sess-8', key: '18', product: 'Plex Web', local: false });
	const moved = [
		['terminate refused, another session', row(), [row({ rk: 999999, id: 'sess-2', key: '13' })], 401, 'GONE'],
		['terminate refused, the same Session.id on another title', row(), [row({ rk: 999999, key: '13' })], 403, 'MOVED'],
		['no Session.id, the same sessionKey on another title', row({ session: false }), [row({ session: false, rk: 999999 })], null, 'MOVED'],
		['terminate refused, nothing listed', row(), [], 401, 'GONE'],
	];
	for (const [what, was, rows, status, code] of moved) {
		const h = setup();
		if (status) {
			h.pms.rows = [web];
			h.pms.terminateAnswer = () => ({ ok: false, status, code: `HTTP_${status}` });
			assert.deepStrictEqual(await answered(h.ctl.stopStream(snap(web), { reason: 'x' })), { stopped: false, how: null, code: `HTTP_${status}`, sent: false }, `${what}: the refusal`);
		}
		h.pms.rows = rows;
		assert.deepStrictEqual(await answered(h.ctl.stopStream(snap(was), { reason: 'x' })), { stopped: false, how: null, code, sent: false }, what);
		assert.deepStrictEqual(commands(h.pms), [], `${what}: no Companion stop`);
		assert.ok(h.pms.rows.every((r) => r.Player.state === 'playing'), `${what}: the other title plays on`);
		assert.strictEqual(terminates(h.pms).length, status ? 1 : 0, what);
	}

	const ending = setup();
	ending.pms.rows = [row({ state: 'stopped' })];
	ending.pms.terminateAnswer = () => ({ ok: false, status: 401, code: 'HTTP_401' });
	assert.deepStrictEqual(await answered(ending.ctl.stopStream(snap(row()), { reason: 'x' })), { stopped: false, how: null, code: 'GONE', sent: false }, 'a stream already stopping');
	assert.deepStrictEqual(commands(ending.pms), []);

	const off = setup();
	off.pms.rows = [row({ rk: 999999, id: 'sess-2', key: '13' }), row({ machine: 'htpc-2', id: 'sess-3', key: '14' })];
	off.pms.terminateAnswer = () => ({ ok: false, status: 401, code: 'HTTP_401' });
	assert.deepStrictEqual(await answered(off.ctl.stopStream(snap(row()), { reason: 'x' })), { stopped: false, how: null, code: 'GONE', sent: false });
	const listed = track(off.ctl.stopStream(snap(off.pms.rows[1]), { reason: 'x' }));
	await off.clock.advance(3000);
	assert.deepStrictEqual(listed.value, { stopped: true, how: 'companion', code: null, sent: true }, 'terminate refused: a listed session still gets the stop');
	assert.deepStrictEqual(commands(off.pms), [['stop', 'htpc-2', 'movie', null]]);
	assert.deepStrictEqual(terminates(off.pms).map((c) => c[1]), ['sess-3'], 'none for the stream gone before it');

	const blind = setup();
	blind.pms.rows = [row({ session: false })];
	blind.pms.readsLeft = 0;
	assert.deepStrictEqual(await answered(blind.ctl.stopStream(snap(row({ session: false })), { reason: 'x' })), { stopped: false, how: null, code: 'NO_SESSION_ID', sent: false });
	assert.deepStrictEqual(commands(blind.pms), [], 'a list that cannot be read sends no stop');

	// terminate answered TIMEOUT and no read answered, the one before it included: the read before the
	// stop finds it gone.
	const late = setup();
	late.pms.rows = [row()];
	const read = late.pms.sessions;
	let n = 0;
	late.pms.sessions = async () => {
		n += 1;
		if (n <= 3) throw Object.assign(new Error('Plex did not answer'), { code: 'TIMEOUT' });
		return read();
	};
	late.pms.terminateAnswer = () => {
		late.pms.rows = [];
		return { ok: false, status: null, code: 'TIMEOUT' };
	};
	const out = track(late.ctl.stopStream(snap(row()), { reason: 'x' }));
	await late.clock.advance(8000);
	assert.deepStrictEqual(out.value, { stopped: true, how: 'terminate', code: null, sent: true });
	assert.deepStrictEqual(commands(late.pms), []);

	// The same, with the stream's Session.id on another title at that read: the terminate went out and
	// did not end it.
	const onward = setup();
	onward.pms.rows = [row()];
	const first = onward.pms.sessions;
	let m = 0;
	onward.pms.sessions = async () => {
		m += 1;
		if (m <= 3) throw Object.assign(new Error('Plex did not answer'), { code: 'TIMEOUT' });
		return first();
	};
	onward.pms.terminateAnswer = () => {
		onward.pms.rows = [row({ rk: 999999, key: '13' })];
		return { ok: false, status: null, code: 'TIMEOUT' };
	};
	const still = track(onward.ctl.stopStream(snap(row()), { reason: 'x' }));
	await onward.clock.advance(8000);
	assert.deepStrictEqual(still.value, { stopped: false, how: null, code: 'MOVED', sent: true });
	assert.deepStrictEqual(commands(onward.pms), []);
	assert.strictEqual(onward.pms.rows[0].Player.state, 'playing');
	_internal.reset();
});

test('terminate\'s read-back follows the stream by its Session.id: one PMS did not end that went on to its next title still runs, and gets no Companion stop (MOVED)', async () => {
	// Plexamp and the Android apps may not act on a terminate PMS answers 200, and Plex may keep the
	// Session.id on a play queue's next track; the stream is then neither stopped nor the list title.
	const song = (rk, product, machine) => row({ machine, product, type: 'track', rk, id: 'sess-9', key: '40' });
	for (const [product, machine] of [['Plexamp', 'amp-1'], ['Plex HTPC', 'htpc-1']]) {
		const h = setup();
		h.pms.rows = [song(5001, product, machine)];
		h.pms.terminateAnswer = () => {
			h.pms.rows = [song(5002, product, machine)];
			return { ok: true, status: 200, code: null };
		};
		const out = track(h.ctl.stopStream(snap(song(5001, product, machine)), { reason: 'x' }));
		await h.clock.advance(3000);
		assert.strictEqual(out.done, false, `${product}: still running at +3 s, read again at +8 s`);
		await h.clock.advance(5000);
		assert.deepStrictEqual(out.value, { stopped: false, how: null, code: 'MOVED', sent: true }, product);
		assert.deepStrictEqual(commands(h.pms), [], `${product}: no Companion stop`);
		assert.strictEqual(reads(h.pms), 3, `${product}: the read before terminate, and none after terminate's read-back`);
		assert.deepStrictEqual(h.pms.rows.map((r) => [r.ratingKey, r.Player.state]), [['5002', 'playing']]);
	}

	// Still on its own title: the Companion stop goes, terminate's read-back being its read.
	const own = setup();
	own.pms.rows = [row()];
	own.pms.terminateAnswer = () => ({ ok: true, status: 200, code: null });
	const kept = track(own.ctl.stopStream(snap(row()), { reason: 'x' }));
	await own.clock.advance(8000 + 3000);
	assert.deepStrictEqual(kept.value, { stopped: true, how: 'companion', code: null, sent: true });
	assert.deepStrictEqual(commands(own.pms), [['stop', 'htpc-1', 'movie', null]]);
	assert.strictEqual(reads(own.pms), 4);

	// The last read decides: its own title at +3 s, the next one at +8 s.
	const late = setup();
	late.pms.rows = [row()];
	late.pms.terminateAnswer = () => ({ ok: true, status: 200, code: null });
	const read = late.pms.sessions;
	let n = 0;
	late.pms.sessions = async () => {
		n += 1;
		if (n === 3) late.pms.rows = [row({ rk: 999999, key: '13' })];
		return read();
	};
	const next = track(late.ctl.stopStream(snap(row()), { reason: 'x' }));
	await late.clock.advance(8000);
	assert.deepStrictEqual(next.value, { stopped: false, how: null, code: 'MOVED', sent: true });
	assert.deepStrictEqual(commands(late.pms), []);

	// A Companion stop the player answers by going on to its next title under the same Session.id: the
	// stream still runs, so nothing stopped it, though a stop went out.
	const onward = setup();
	onward.pms.rows = [row()];
	onward.pms.terminateAnswer = () => ({ ok: false, status: 401, code: 'HTTP_401' });
	onward.pms.answer = (cmd) => {
		if (cmd !== 'stop') return null;
		onward.pms.rows = [row({ rk: 999999, key: '13' })];
		return { ok: true, status: 200, code: null, lands: false };
	};
	const stopped = track(onward.ctl.stopStream(snap(row()), { reason: 'x' }));
	await onward.clock.advance(8000);
	assert.deepStrictEqual(stopped.value, { stopped: false, how: null, code: 'HTTP_401', sent: true });
	assert.deepStrictEqual(names(onward.pms), ['stop']);

	// A stream its terminate stopped on whatever title it reached counts as stopped.
	const ended = setup();
	ended.pms.rows = [row()];
	ended.pms.terminateAnswer = () => {
		ended.pms.rows = [row({ rk: 999999, key: '13', state: 'stopped' })];
		return { ok: true, status: 200, code: null };
	};
	const out = track(ended.ctl.stopStream(snap(row()), { reason: 'x' }));
	await ended.clock.advance(3000);
	assert.deepStrictEqual(out.value, { stopped: true, how: 'terminate', code: null, sent: true });
	_internal.reset();
});

test('an untrusted player gets no Companion stop', async () => {
	const { clock, pms, ctl } = setup();
	pms.rows = [row()];
	pms.deaf.add('htpc-1');
	const s = snap(row());
	for (let i = 0; i < 2; i++) {
		const out = track(ctl.apply('rewind', { session: s, ...who }));
		await clock.advance(8000);
		assert.strictEqual(out.value.applied, false);
	}
	pms.terminateAnswer = () => ({ ok: false, status: 500, code: 'HTTP_500' });
	const stop = track(ctl.stopStream(s, { reason: 'x' }));
	await clock.advance(8000);
	assert.deepStrictEqual(stop.value, { stopped: false, how: null, code: 'HTTP_500', sent: true });
	assert.deepStrictEqual(names(pms), ['seekTo', 'seekTo']);
});

test('a terminate answered 401 or 403 turns terminate off for the process with one warning; stops go to the Companion stop', async () => {
	for (const status of [401, 403]) {
		const h = setup();
		const htpc = row();
		const second = row({ machine: 'htpc-2', id: 'sess-2', key: '13' });
		const web = row({ machine: 'web-1', id: 'sess-3', key: '14', product: 'Plex Web', local: false });
		const third = row({ machine: 'htpc-3', id: 'sess-4', key: '15' });
		h.pms.rows = [htpc, second, web, third];
		h.pms.terminateAnswer = () => ({ ok: false, status, code: `HTTP_${status}` });
		const first = track(h.ctl.stopStream(snap(htpc), { reason: 'x' }));
		await h.clock.advance(3000);
		assert.deepStrictEqual(first.value, { stopped: true, how: 'companion', code: null, sent: true }, 'no read-back of a refused terminate: the session list once, then the Companion stop');
		assert.strictEqual(h.warns.length, 1);
		assert.match(h.warns[0], new RegExp(`HTTP_${status}`));
		assert.match(h.warns[0], /Plex Pass/);
		const next = track(h.ctl.stopStream(snap(second), { reason: 'x' }));
		await h.clock.advance(3000);
		assert.deepStrictEqual(next.value, { stopped: true, how: 'companion', code: null, sent: true });
		assert.deepStrictEqual(await answered(h.ctl.stopStream(snap(web), { reason: 'x' })), { stopped: false, how: null, code: `HTTP_${status}`, sent: false });
		assert.strictEqual(terminates(h.pms).length, 1, 'terminate is asked once');
		const later = createPlexControl({ pms: h.pms, now: h.clock.now, timers: h.clock.timers, logger: h.logger });
		const fresh = track(later.stopStream(snap(third), { reason: 'x' }));
		await h.clock.advance(3000);
		assert.deepStrictEqual(fresh.value, { stopped: true, how: 'companion', code: null, sent: true });
		assert.strictEqual(terminates(h.pms).length, 1, 'for the process, not one instance');
		assert.strictEqual(h.warns.length, 1, 'one warning');
		assert.deepStrictEqual(h.pms.rows, [web]);
	}
	_internal.reset();
});

test('two stops refused at once give one warning', async () => {
	const h = setup();
	const a = row();
	const b = row({ machine: 'htpc-2', id: 'sess-2', key: '13' });
	h.pms.rows = [a, b];
	h.pms.terminateAnswer = () => ({ ok: false, status: 401, code: 'HTTP_401' });
	const both = [track(h.ctl.stopStream(snap(a), { reason: 'x' })), track(h.ctl.stopStream(snap(b), { reason: 'x' }))];
	await h.clock.advance(3000);
	assert.deepStrictEqual(both.map((x) => x.value), [{ stopped: true, how: 'companion', code: null, sent: true }, { stopped: true, how: 'companion', code: null, sent: true }]);
	assert.strictEqual(terminates(h.pms).length, 2);
	assert.strictEqual(h.warns.length, 1);
	_internal.reset();
});

// --- the read before terminate, over createPms (owner follow-up F3, 2026-12-09) ------------------

const OWNER_TOKEN = 'OWNER-TOKEN-test-0001';
const BOT_TOKEN = 'BOT-TOKEN-test-0001';

/**
 * createPms over a recording fetch for pms.test alone. /status/sessions answers state.rows, the first
 * state.failReads of them HTTP 500; terminate answers state.terminateStatus, and at 200 ends the
 * stream its Session.id names (404 for one not listed); a Companion stop ends what its target plays.
 * state.atTerminate(call) and state.atStop(call), when set, answer in their place with the status
 * they return, changing nothing else, or throw as a request that got no answer does.
 */
function overPms(given = {}, { ownerToken = OWNER_TOKEN, hostname = 'pms.test' } = {}) {
	_internal.reset();
	const clock = hand();
	const state = { rows: [], failReads: 0, terminateStatus: 200, ...given };
	const calls = [];
	const fetchImpl = async (url, init = {}) => {
		const u = new URL(url);
		if (u.hostname !== 'pms.test') throw new Error(`a request for ${u.hostname}`);
		const headers = init.headers || {};
		const call = { path: u.pathname, query: Object.fromEntries(u.searchParams), target: headers['X-Plex-Target-Client-Identifier'] || null, token: headers['X-Plex-Token'] };
		calls.push(call);
		if (u.pathname === '/status/sessions') {
			if (state.failReads > 0) {
				state.failReads -= 1;
				return new Response('', { status: 500 });
			}
			return new Response(JSON.stringify({ MediaContainer: { size: state.rows.length, Metadata: state.rows } }), { status: 200, headers: { 'content-type': 'application/json' } });
		}
		if (u.pathname === '/status/sessions/terminate') {
			if (state.atTerminate) return new Response('', { status: state.atTerminate(call) });
			if (state.terminateStatus !== 200) return new Response('', { status: state.terminateStatus });
			const listed = state.rows.some((r) => r.Session && r.Session.id === call.query.sessionId);
			state.rows = state.rows.filter((r) => !(r.Session && r.Session.id === call.query.sessionId));
			return new Response('', { status: listed ? 200 : 404 });
		}
		if (u.pathname === '/player/playback/stop') {
			if (state.atStop) return new Response('', { status: state.atStop(call) });
			state.rows = state.rows.filter((r) => r.Player.machineIdentifier !== call.target);
			return new Response('', { status: 200 });
		}
		return new Response('', { status: 404 });
	};
	const pms = createPms({ loadConfig: () => ({ hostname, port: 32400, token: BOT_TOKEN, homeOwnerToken: ownerToken }), fetchImpl });
	const warns = [];
	const ctl = createPlexControl({ pms, now: clock.now, timers: clock.timers, logger: { warn: (...args) => warns.push(args.join(' ')), info: () => {} } });
	return { clock, state, calls, warns, ctl };
}

const ROUTES = { '/status/sessions': 'read', '/status/sessions/terminate': 'terminate', '/player/playback/stop': 'stop' };
const asked = (calls) => calls.map((c) => ROUTES[c.path] || c.path);
const amp = (rk) => row({ machine: 'amp-1', product: 'Plexamp', type: 'track', rk, id: 'sess-9', key: '40' });

// What fetch rejects with when AbortSignal.timeout ends a request (createPms answers TIMEOUT), and
// when it cannot reach the server or loses the connection (UNREACHABLE).
const timeout = () => {
	throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
};
const unreachable = () => {
	throw new TypeError('fetch failed');
};

test('with terminate allowed, a stop reads the session list first: a stream gone or gone on to another title since the snapshot gets no terminate and no Companion stop', async () => {
	// The snapshot is up to a poll old, and terminate ends whatever its stream plays now.
	const cases = [
		['the person switched that player to another title, the old Session.id no longer listed', row(), [row({ rk: 999999, id: 'sess-2', key: '13' })], 'GONE'],
		['nothing listed', row(), [], 'GONE'],
		['the stream already stopping', row(), [row({ state: 'stopped' })], 'GONE'],
		['Plex kept the Session.id on another title (a Plexamp next track)', amp(5001), [amp(5002)], 'MOVED'],
		['the same Session.id on another title on the HTPC', row(), [row({ rk: 999999, key: '13' })], 'MOVED'],
	];
	for (const [what, was, rows, code] of cases) {
		const h = overPms({ rows });
		const before = JSON.stringify(rows);
		assert.deepStrictEqual(await answered(h.ctl.stopStream(snap(was), { reason: 'x' })), { stopped: false, how: null, code, sent: false }, what);
		assert.deepStrictEqual(asked(h.calls), ['read'], `${what}: the one read, nothing sent`);
		assert.strictEqual(JSON.stringify(h.state.rows), before, `${what}: whatever plays there plays on`);
		assert.ok(h.calls.every((c) => c.token === OWNER_TOKEN), `${what}: the owner token`);
	}
	_internal.reset();
});

test('with terminate allowed, a stream still on its own title, playing, paused or buffering, gets terminate after the one read, then terminate\'s read-back; a read that fails sends terminate as before', async () => {
	// Rights Expired stops a paused stream of its title too, and a death can pick one.
	const reason = 'DeathLink from Alice.';
	for (const state of ['playing', 'paused', 'buffering']) {
		const h = overPms({ rows: [row({ state })] });
		const out = track(h.ctl.stopStream(snap(row({ state })), { reason }));
		await flush();
		assert.deepStrictEqual(asked(h.calls), ['read', 'terminate'], state);
		assert.deepStrictEqual(h.calls[1].query, { sessionId: 'sess-1', reason }, state);
		await h.clock.advance(3000);
		assert.deepStrictEqual(out.value, { stopped: true, how: 'terminate', code: null, sent: true }, state);
		assert.deepStrictEqual(asked(h.calls), ['read', 'terminate', 'read'], `${state}: terminate's read-back at +3 s found it gone`);
	}

	const blind = overPms({ rows: [row()], failReads: 1 });
	const sent = track(blind.ctl.stopStream(snap(row()), { reason }));
	await flush();
	assert.deepStrictEqual(asked(blind.calls), ['read', 'terminate'], 'the read answered HTTP 500');
	await blind.clock.advance(3000);
	assert.deepStrictEqual(sent.value, { stopped: true, how: 'terminate', code: null, sent: true });
	assert.deepStrictEqual(asked(blind.calls), ['read', 'terminate', 'read']);
	assert.deepStrictEqual(blind.state.rows, []);
	_internal.reset();
});

test('with terminate allowed, a terminate refused after the read sends the Companion stop to the own row on that read, and one never sent sends nothing more', async () => {
	const h = overPms({ rows: [row()], terminateStatus: 401 });
	const out = track(h.ctl.stopStream(snap(row()), { reason: 'x' }));
	await flush();
	assert.deepStrictEqual(asked(h.calls), ['read', 'terminate', 'stop'], 'one read before the stop');
	assert.deepStrictEqual([h.calls[2].target, h.calls[2].query.type], ['htpc-1', 'video']);
	await h.clock.advance(3000);
	assert.deepStrictEqual(out.value, { stopped: true, how: 'companion', code: null, sent: true });
	assert.deepStrictEqual(asked(h.calls), ['read', 'terminate', 'stop', 'read'], 'then the stop\'s own read-back');
	assert.strictEqual(h.warns.length, 1);
	assert.match(h.warns[0], /HTTP_401/);

	// A read that failed found nothing to stop on, so the Companion stop reads again.
	const blind = overPms({ rows: [row()], terminateStatus: 403, failReads: 1 });
	const again = track(blind.ctl.stopStream(snap(row()), { reason: 'x' }));
	await flush();
	assert.deepStrictEqual(asked(blind.calls), ['read', 'terminate', 'read', 'stop']);
	await blind.clock.advance(3000);
	assert.deepStrictEqual(again.value, { stopped: true, how: 'companion', code: null, sent: true });

	// No owner token: neither terminate nor the Companion stop can go out, and the read is not repeated.
	const bare = overPms({ rows: [row()] }, { ownerToken: '' });
	assert.deepStrictEqual(await answered(bare.ctl.stopStream(snap(row()), { reason: 'x' })), { stopped: false, how: null, code: 'NO_OWNER_TOKEN', sent: false });
	assert.deepStrictEqual(asked(bare.calls), ['read']);
	_internal.reset();
});

test('with terminate allowed, after a terminate that went out and was never read back the Companion stop reads the session list again, never taking the read from before terminate', async () => {
	// That read is 8 s old by then, and the Companion stop reaches whatever the player plays now. A
	// 200 never read back would count as the stop, so terminate answers 504 here, times out, or does
	// not reach PMS, and each of those counts as sent.
	const cases = [
		['moved on to another title under the same Session.id', [row({ rk: 999999, key: '13' })], { stopped: false, how: null, code: 'MOVED', sent: true }, ['read', 'terminate', 'read', 'read', 'read'], [['999999', 'playing']]],
		['still on its own title', [row()], { stopped: true, how: 'companion', code: null, sent: true }, ['read', 'terminate', 'read', 'read', 'read', 'stop', 'read'], []],
	];
	for (const [form, given] of [['504', { terminateStatus: 504 }], ['TIMEOUT', { atTerminate: timeout }], ['UNREACHABLE', { atTerminate: unreachable }]]) {
		for (const [what, rows, answer, calls, after] of cases) {
			const h = overPms({ rows: [row()], ...given });
			const out = track(h.ctl.stopStream(snap(row()), { reason: 'x' }));
			await flush();
			assert.deepStrictEqual(asked(h.calls), ['read', 'terminate'], `${form}, ${what}: the read found the stream on its own title`);
			h.state.rows = rows;
			h.state.failReads = 2;
			await h.clock.advance(8000 + 3000);
			assert.deepStrictEqual(out.value, answer, `${form}, ${what}`);
			assert.deepStrictEqual(asked(h.calls), calls, `${form}, ${what}`);
			assert.deepStrictEqual(h.state.rows.map((r) => [r.ratingKey, r.Player.state]), after, `${form}, ${what}`);
		}
	}
	_internal.reset();
});

test('with terminate refused earlier in the process, a stop reads once before the Companion stop as before, and sends nothing to a stream gone or gone on to another title', async () => {
	const h = overPms({ rows: [row({ machine: 'htpc-9', id: 'sess-0', key: '10' })], terminateStatus: 401 });
	const first = track(h.ctl.stopStream(snap(h.state.rows[0]), { reason: 'x' }));
	await h.clock.advance(3000);
	assert.deepStrictEqual(first.value, { stopped: true, how: 'companion', code: null, sent: true }, 'the refusal that turns terminate off');
	const cases = [
		['still on its own title', [row()], { stopped: true, how: 'companion', code: null, sent: true }, ['read', 'stop', 'read']],
		['the old Session.id no longer listed', [row({ rk: 999999, id: 'sess-2', key: '13' })], { stopped: false, how: null, code: 'GONE', sent: false }, ['read']],
		['the same Session.id on another title', [row({ rk: 999999, key: '13' })], { stopped: false, how: null, code: 'MOVED', sent: false }, ['read']],
		['the stream stopped on its own title', [row({ state: 'stopped' })], { stopped: false, how: null, code: 'GONE', sent: false }, ['read']],
	];
	for (const [what, rows, answer, calls] of cases) {
		h.state.rows = rows;
		const from = h.calls.length;
		const out = track(h.ctl.stopStream(snap(row()), { reason: 'x' }));
		await h.clock.advance(3000);
		assert.deepStrictEqual(out.value, answer, what);
		assert.deepStrictEqual(asked(h.calls.slice(from)), calls, what);
	}
	assert.strictEqual(asked(h.calls).filter((c) => c === 'terminate').length, 1, 'terminate asked once');
	_internal.reset();
});

// --- whether a stop went out, over createPms (owner follow-up G2, 2026-12-09) -------------------

test('a terminate PMS answered 200 whose read-back finds the stream on its next title answers MOVED, sent, with no Companion stop', async () => {
	for (const [what, was, next] of [['Plexamp', amp(5001), amp(5002)], ['Plex HTPC', row(), row({ rk: 999999, key: '13' })]]) {
		const h = overPms({ rows: [was] });
		h.state.atTerminate = () => {
			h.state.rows = [next];
			return 200;
		};
		const out = track(h.ctl.stopStream(snap(was), { reason: 'x' }));
		await h.clock.advance(3000);
		assert.strictEqual(out.done, false, `${what}: read again at +8 s`);
		await h.clock.advance(5000);
		assert.deepStrictEqual(out.value, { stopped: false, how: null, code: 'MOVED', sent: true }, what);
		assert.deepStrictEqual(asked(h.calls), ['read', 'terminate', 'read', 'read'], what);
		assert.deepStrictEqual(h.state.rows, [next], `${what}: the next title plays on`);
	}
	_internal.reset();
});

test('a GONE or MOVED from the Companion path\'s read after a terminate refused, never sent or never tried is not sent, and with no host nothing goes out', async () => {
	// The read before terminate fails (HTTP 500) wherever there is one, so the Companion path reads
	// again. A blank Session.id passes the control and createPms answers it NO_SESSION_ID unsent.
	const forms = [
		['terminate refused 401', (o) => row(o), { terminateStatus: 401, failReads: 1 }, {}, ['read', 'terminate', 'read']],
		['terminate refused 403', (o) => row(o), { terminateStatus: 403, failReads: 1 }, {}, ['read', 'terminate', 'read']],
		['no owner token (NO_OWNER_TOKEN, terminate never sent)', (o) => row(o), { failReads: 1 }, { ownerToken: '' }, ['read', 'read']],
		['a blank Session.id (NO_SESSION_ID, terminate never sent)', (o) => row({ id: ' ', ...o }), { failReads: 1 }, {}, ['read', 'read']],
		['no Session.id (terminate never tried)', (o) => row({ session: false, ...o }), {}, {}, ['read']],
	];
	const found = [
		['nothing listed', () => [], 'GONE'],
		['the stream stopped', (make) => [make({ state: 'stopped' })], 'GONE'],
		['the stream on another title', (make) => [make({ rk: 999999 })], 'MOVED'],
	];
	for (const [form, make, given, opts, calls] of forms) {
		for (const [what, rowsOf, code] of found) {
			const h = overPms({ ...given, rows: rowsOf(make) }, opts);
			const before = JSON.stringify(h.state.rows);
			assert.deepStrictEqual(await answered(h.ctl.stopStream(snap(make()), { reason: 'x' })), { stopped: false, how: null, code, sent: false }, `${form}, ${what}`);
			assert.deepStrictEqual(asked(h.calls), calls, `${form}, ${what}`);
			assert.strictEqual(JSON.stringify(h.state.rows), before, `${form}, ${what}: nothing stopped`);
		}
	}

	const nowhere = overPms({ rows: [row()] }, { hostname: '' });
	assert.deepStrictEqual(await answered(nowhere.ctl.stopStream(snap(row()), { reason: 'x' })), { stopped: false, how: null, code: 'NO_HOST', sent: false });
	assert.deepStrictEqual(nowhere.calls, [], 'no read, no terminate, no stop');
	_internal.reset();
});

test('a Companion stop that went out is sent, whether it stopped the stream or not; one never sent is not', async () => {
	const cases = [
		['no Session.id, stopped', row({ session: false }), {}, { stopped: true, how: 'companion', code: null, sent: true }, ['read', 'stop', 'read']],
		['no Session.id, the player did nothing', row({ session: false }), { atStop: () => 200 }, { stopped: false, how: null, code: 'NO_SESSION_ID', sent: true }, ['read', 'stop', 'read', 'read']],
		['no Session.id, the stop timed out', row({ session: false }), { atStop: timeout }, { stopped: false, how: null, code: 'NO_SESSION_ID', sent: true }, ['read', 'stop', 'read', 'read']],
		['terminate refused 401, the stop answered 500', row(), { terminateStatus: 401, atStop: () => 500 }, { stopped: false, how: null, code: 'HTTP_401', sent: true }, ['read', 'terminate', 'stop', 'read', 'read']],
	];
	for (const [what, was, given, answer, calls] of cases) {
		const h = overPms({ rows: [was], ...given });
		const out = track(h.ctl.stopStream(snap(was), { reason: 'x' }));
		await h.clock.advance(8000);
		assert.deepStrictEqual(out.value, answer, what);
		assert.deepStrictEqual(asked(h.calls), calls, what);
	}

	// No owner token: the read before the stop answers with the bot's token, and the stop cannot go out.
	const bare = overPms({ rows: [row({ session: false })] }, { ownerToken: '' });
	assert.deepStrictEqual(await answered(bare.ctl.stopStream(snap(row({ session: false })), { reason: 'x' })), { stopped: false, how: null, code: 'NO_SESSION_ID', sent: false });
	assert.deepStrictEqual(asked(bare.calls), ['read']);
	_internal.reset();
});

test('end() resumes a pause in force once, quietly, and answers whether anything was in force', async () => {
	const h = setup();
	await pauseInForce(h);
	const ended = track(h.ctl.end(OWNER));
	await h.clock.advance(3000);
	assert.strictEqual(ended.value, true);
	assert.deepStrictEqual(names(h.pms), ['pause', 'play']);
	assert.deepStrictEqual(h.ends, []);
	assert.deepStrictEqual(h.clock.waits(), [], 'the pause\'s own end is gone');
	assert.strictEqual(await answered(h.ctl.end(OWNER)), false);
	await h.clock.advance(60000);
	assert.deepStrictEqual(names(h.pms), ['pause', 'play'], 'resumed once');
	assert.deepStrictEqual(h.ends, []);

	const other = setup();
	await pauseInForce(other);
	assert.strictEqual(await answered(other.ctl.end(FRIEND)), false, 'only the effect of that person');
	assert.deepStrictEqual(names(other.pms), ['pause']);

	const early = setup();
	const out = await pauseInForce(early);
	early.pms.rows[0].Player.state = 'playing';
	assert.strictEqual(await answered(early.ctl.end(OWNER)), false);
	assert.deepStrictEqual(names(early.pms), ['pause']);
	await flush();
	assert.deepStrictEqual(early.ends.map((e) => [e.id, e.how]), [[out.id, 'early']]);
});

test('a Remote Control whose resume the player does not confirm answers retry, and the pause\'s own end tries the play again', async () => {
	// The bot's pause may still hold the player, so end() never answers as if nothing were in force
	// (the game's "was over already"), something is left to lift it, and the game can tell this from a
	// resume read back done.
	const h = setup();
	const out = await pauseInForce(h);
	h.pms.deaf.add('htpc-1');
	const tried = track(h.ctl.end(OWNER));
	await h.clock.advance(3000);
	assert.strictEqual(tried.done, false, 'read back at +3 s and +8 s first');
	await h.clock.advance(5000);
	assert.strictEqual(tried.value, 'retry');
	assert.deepStrictEqual(h.ends, []);
	assert.deepStrictEqual(h.clock.waits(), [out.until - h.clock.now()], 'the pause\'s own end, armed again');
	assert.deepStrictEqual(await answered(h.ctl.apply('rewind', { session: snap(row()), ...who })), { applied: false, reason: 'busy' }, 'the pause still holds the player');
	h.pms.deaf.delete('htpc-1');
	await h.clock.advance(out.until - h.clock.now());
	assert.deepStrictEqual(names(h.pms), ['pause', 'play', 'play']);
	await h.clock.advance(3000);
	assert.deepStrictEqual(h.ends, [{ id: out.id, userId: OWNER, slot: 'Zack', kind: 'commercial_break', where: 'plex', line: 'the Plex player plays again', how: 'done' }]);
	assert.strictEqual(h.pms.rows[0].Player.state, 'playing');
	assert.deepStrictEqual(h.clock.waits(), []);

	// Still deaf at the pause's end: it stays paused, with that end word.
	const deaf = setup();
	const kept = await pauseInForce(deaf);
	deaf.pms.deaf.add('htpc-1');
	const again = track(deaf.ctl.end(OWNER));
	await deaf.clock.advance(8000);
	assert.strictEqual(again.value, 'retry');
	await deaf.clock.advance(kept.until - deaf.clock.now() + 8000);
	assert.deepStrictEqual(names(deaf.pms), ['pause', 'play', 'play']);
	assert.deepStrictEqual(deaf.ends.map((e) => [e.id, e.how, e.line]), [[kept.id, 'paused', 'the Plex player did not take the resume, so it stays paused']]);

	// The pause's time is up by the time the resume is read back: the play is tried again shortly.
	const late = setup();
	const short = await pauseInForce(late);
	await late.clock.advance(22000);
	late.pms.deaf.add('htpc-1');
	const lateTry = track(late.ctl.end(OWNER));
	await late.clock.advance(8000);
	assert.strictEqual(lateTry.value, 'retry');
	assert.ok(late.clock.now() > short.until);
	assert.deepStrictEqual(late.clock.waits(), [RESUME_RETRY_MS]);
	late.pms.deaf.delete('htpc-1');
	await late.clock.advance(RESUME_RETRY_MS + 3000);
	assert.deepStrictEqual(late.ends.map((e) => [e.id, e.how]), [[short.id, 'done']]);

	// stop() during the read-back lifts the pause itself: nothing is left to try again.
	const during = setup();
	await pauseInForce(during);
	during.pms.deaf.add('htpc-1');
	const cut = track(during.ctl.end(OWNER));
	await during.clock.advance(3000);
	during.ctl.stop();
	await during.clock.advance(5000);
	assert.strictEqual(cut.value, false);
	assert.deepStrictEqual(names(during.pms), ['pause', 'play', 'play']);
	assert.deepStrictEqual(during.clock.waits(), []);
	assert.deepStrictEqual(during.ends, []);

	// stop() while the play waits to be tried again lifts the pause.
	const halted = setup();
	await pauseInForce(halted);
	halted.pms.deaf.add('htpc-1');
	const before = track(halted.ctl.end(OWNER));
	await halted.clock.advance(8000);
	assert.strictEqual(before.value, 'retry');
	halted.pms.deaf.delete('htpc-1');
	await answered(halted.ctl.stop());
	assert.deepStrictEqual(names(halted.pms), ['pause', 'play', 'play']);
	assert.strictEqual(halted.pms.rows[0].Player.state, 'playing');
	assert.deepStrictEqual(halted.clock.waits(), []);
	assert.deepStrictEqual(halted.ends, []);

	// The stream gone once the play is read back: the gone end, and nothing the Remote Control ended.
	const gone = setup();
	const ended = await pauseInForce(gone);
	gone.pms.answer = (cmd) => {
		if (cmd === 'play') gone.pms.rows = [];
		return null;
	};
	const left = track(gone.ctl.end(OWNER));
	await gone.clock.advance(3000);
	assert.strictEqual(left.value, false);
	assert.deepStrictEqual(gone.ends.map((e) => [e.id, e.how]), [[ended.id, 'gone']]);
	assert.deepStrictEqual(gone.clock.waits(), []);

	// Two pauses of one person on two players, the second deaf: a resume read back done answers true.
	const two = setup();
	await pauseInForce(two);
	const b = await pauseInForce(two, 'intermission', row({ machine: 'htpc-2', id: 'sess-2', key: '13' }));
	two.pms.deaf.add('htpc-2');
	const both = track(two.ctl.end(OWNER));
	await two.clock.advance(3000 + 8000);
	assert.strictEqual(both.value, true);
	assert.deepStrictEqual(two.pms.rows.map((r) => r.Player.state), ['playing', 'paused']);
	assert.deepStrictEqual(two.clock.waits(), [b.until - two.clock.now()], 'the deaf player\'s pause tries again at its end');
});

test('stop() resumes the pauses in force quietly and drops every timer; a pause it overtakes is lifted and answers busy, as the trap runner does, and a seek that landed is a hit', async () => {
	const h = setup();
	await pauseInForce(h);
	await answered(h.ctl.stop());
	assert.deepStrictEqual(names(h.pms), ['pause', 'play']);
	assert.deepStrictEqual(h.clock.waits(), []);
	await h.clock.advance(60000);
	assert.deepStrictEqual(names(h.pms), ['pause', 'play']);
	assert.deepStrictEqual(h.ends, []);

	// The game keeps a busy trap armed for the next play; an off would fizzle it as voice traps
	// turned off (helpers/apMediaGame.js afterApply), and stop() is only the game halting.
	const p = setup();
	p.pms.rows = [row()];
	const pending = track(p.ctl.apply('commercial_break', { session: snap(row()), ...who }));
	await flush();
	p.ctl.stop();
	await p.clock.advance(3000);
	assert.deepStrictEqual(pending.value, { applied: false, reason: 'busy' });
	assert.deepStrictEqual(names(p.pms), ['pause', 'play']);
	assert.strictEqual(p.pms.rows[0].Player.state, 'playing');
	assert.deepStrictEqual(p.clock.waits(), []);
	assert.deepStrictEqual(p.ends, []);

	// A seek cannot be lifted: kept armed as busy, the trap would move the player again after the next
	// start. One that did not land is busy.
	for (const [kind, line] of [['rewind', 'the Plex player goes back 5 minutes'], ['shuffle_mode', 'the Plex player jumps back to 4:30']]) {
		const s = setup();
		s.pms.rows = [row()];
		const seeking = track(s.ctl.apply(kind, { session: snap(row()), ...who }));
		await flush();
		s.ctl.stop();
		await s.clock.advance(3000);
		assert.deepStrictEqual(seeking.value, { applied: true, line }, kind);
		assert.deepStrictEqual(names(s.pms), ['seekTo']);
	}
	const lost = setup();
	lost.pms.rows = [row()];
	lost.pms.answer = () => {
		lost.pms.rows = [];
		return { ok: true, status: 200, code: null, lands: false };
	};
	const gone = track(lost.ctl.apply('rewind', { session: snap(row()), ...who }));
	await flush();
	lost.ctl.stop();
	await lost.clock.advance(3000);
	assert.deepStrictEqual(gone.value, { applied: false, reason: 'busy' }, 'a seek read back gone after stop()');

	for (const kind of ['intermission', 'shuffle_mode']) {
		const r = setup();
		r.pms.rows = [row()];
		const read = r.pms.sessions;
		r.pms.sessions = async () => {
			const rows = await read();
			r.ctl.stop();
			return rows;
		};
		assert.deepStrictEqual(await answered(r.ctl.apply(kind, { session: snap(row()), ...who })), { applied: false, reason: 'busy' }, kind);
		assert.deepStrictEqual(names(r.pms), [], `${kind}: a stop() between the read and the command sends nothing`);
	}
});

test('stop() answers a promise that settles once each lifting play has answered, and never rejects', async () => {
	// app/utils.js's quitter waits on it, 3 s at most, before process.exit.
	const h = setup();
	await pauseInForce(h);
	await pauseInForce(h, 'intermission', row({ machine: 'htpc-2', id: 'sess-2', key: '13' }));
	const held = [];
	const companion = h.pms.companion;
	h.pms.companion = (cmd, opts) => new Promise((resolve) => held.push(() => resolve(companion(cmd, opts))));
	const stopping = track(h.ctl.stop());
	await flush();
	assert.strictEqual(held.length, 2, 'both plays went out at once');
	assert.strictEqual(stopping.done, false, 'not before they answer');
	held[0]();
	await flush();
	assert.strictEqual(stopping.done, false, 'nor before the last one does');
	held[1]();
	await flush();
	assert.strictEqual(stopping.done, true);
	assert.strictEqual(stopping.value, undefined);
	assert.deepStrictEqual(h.pms.rows.map((r) => r.Player.state), ['playing', 'playing']);

	const failed = setup();
	await pauseInForce(failed);
	failed.pms.companion = async () => {
		throw new Error('socket hang up');
	};
	assert.strictEqual(await answered(failed.ctl.stop()), undefined, 'a play that fails settles it too');
	assert.deepStrictEqual(failed.warns, ['Plex Media: a Plex player the bot paused could not be resumed (ERROR).']);

	const idle = setup();
	assert.strictEqual(await answered(idle.ctl.stop()), undefined, 'nothing in force: settled at once');

	const loud = setup();
	const broken = createPlexControl({ pms: loud.pms, now: loud.clock.now, timers: loud.clock.timers, logger: { warn: () => { throw new Error('no log'); } } });
	loud.pms.rows = [row()];
	const out = track(broken.apply('commercial_break', { session: snap(row()), ...who }));
	await loud.clock.advance(3000);
	assert.strictEqual(out.value.applied, true);
	loud.pms.companion = async () => ({ ok: false, status: 500, code: 'HTTP_500' });
	assert.strictEqual(await answered(broken.stop().then(() => 'settled', () => 'rejected')), 'settled', 'a warning that throws');
});

test('stop() during a pause trap\'s read-back lifts it at once when PMS has answered the pause, and waits for that play; a pause whose answer is still to come lifts itself once it lands', async () => {
	// A quit waits only for the plays stop() sends, so a pause left to its read-back at +3 s or +8 s
	// would outlive the process.
	const h = setup();
	h.pms.rows = [row()];
	const pending = track(h.ctl.apply('commercial_break', { session: snap(row()), ...who }));
	await h.clock.advance(1000);
	assert.deepStrictEqual(names(h.pms), ['pause']);
	assert.strictEqual(h.pms.rows[0].Player.state, 'paused');
	const held = [];
	const companion = h.pms.companion;
	h.pms.companion = (cmd, opts) => new Promise((resolve) => held.push(() => resolve(companion(cmd, opts))));
	const stopping = track(h.ctl.stop());
	await flush();
	assert.strictEqual(held.length, 1, 'the play goes out at stop(), before the read-back');
	assert.strictEqual(stopping.done, false, 'and stop() waits for its answer');
	h.pms.companion = companion;
	held[0]();
	await flush();
	assert.strictEqual(stopping.done, true);
	assert.deepStrictEqual(names(h.pms), ['pause', 'play']);
	assert.strictEqual(h.pms.rows[0].Player.state, 'playing');
	await h.clock.advance(2000);
	assert.deepStrictEqual(pending.value, { applied: false, reason: 'busy' }, 'at its +3 s read, as before');
	assert.deepStrictEqual(names(h.pms), ['pause', 'play'], 'no second play');
	assert.deepStrictEqual(h.clock.waits(), []);
	assert.deepStrictEqual(h.ends, []);

	const w = setup();
	w.pms.rows = [row()];
	const answers = [];
	const send = w.pms.companion;
	w.pms.companion = (cmd, opts) => new Promise((resolve) => answers.push(() => resolve(send(cmd, opts))));
	const onWay = track(w.ctl.apply('commercial_break', { session: snap(row()), ...who }));
	await flush();
	assert.strictEqual(answers.length, 1, 'the pause sent, its answer held');
	assert.strictEqual(await answered(w.ctl.stop()), undefined, 'nothing PMS has answered to lift: settled at once');
	assert.strictEqual(answers.length, 1, 'no play yet');
	w.pms.companion = send;
	answers[0]();
	await w.clock.advance(3000);
	assert.deepStrictEqual(onWay.value, { applied: false, reason: 'busy' });
	assert.deepStrictEqual(names(w.pms), ['pause', 'play']);
	assert.strictEqual(w.pms.rows[0].Player.state, 'playing');
	assert.deepStrictEqual(w.ends, []);
});

test('pauseNow pauses a playing session and leaves it paused, ending a trap\'s pause on its way without a word', async () => {
	const h = setup();
	h.pms.rows = [row()];
	const out = track(h.ctl.pauseNow(snap(row())));
	await h.clock.advance(3000);
	assert.deepStrictEqual(out.value, { paused: true, code: null });
	assert.strictEqual(reads(h.pms), 2, 'a read before the pause, as a trap has, then the read-back');
	await h.clock.advance(10 * 60000);
	assert.deepStrictEqual(names(h.pms), ['pause']);

	// A trap's pause in force reads paused, so the death leaves it to the trap, whose end resumes it.
	const trap = setup();
	const held = await pauseInForce(trap);
	assert.deepStrictEqual(await answered(trap.ctl.pauseNow(snap(row()))), { paused: false, code: 'NOT_PLAYING' });
	assert.deepStrictEqual(names(trap.pms), ['pause']);
	await trap.clock.advance(27000 + 3000);
	assert.deepStrictEqual(trap.ends.map((e) => [e.id, e.how]), [[held.id, 'done']]);

	const web = setup();
	assert.deepStrictEqual(await answered(web.ctl.pauseNow(snap(row({ product: 'Plex Web', local: false })))), { paused: false, code: 'NO_COMPANION' });
	assert.deepStrictEqual(web.pms.calls, []);

	const deaf = setup();
	deaf.pms.rows = [row()];
	deaf.pms.deaf.add('htpc-1');
	const ignored = track(deaf.ctl.pauseNow(snap(row())));
	await deaf.clock.advance(8000);
	assert.deepStrictEqual(ignored.value, { paused: false, code: 'UNCONFIRMED' });

	const gone = setup();
	gone.pms.rows = [row()];
	gone.pms.answer = () => {
		gone.pms.rows = [];
		return { ok: false, status: 404, code: 'HTTP_404', lands: false };
	};
	const vanished = track(gone.ctl.pauseNow(snap(row())));
	await gone.clock.advance(3000);
	assert.deepStrictEqual(vanished.value, { paused: false, code: 'GONE' });

	const bare = setup();
	bare.pms.rows = [row({ session: false, key: null })];
	const found = track(bare.ctl.pauseNow(snap(bare.pms.rows[0])));
	await bare.clock.advance(3000);
	assert.deepStrictEqual(found.value, { paused: true, code: null }, 'a session with neither id is found by its player and title');
	bare.pms.rows = [row({ session: false, key: null, rk: 3003 })];
	assert.deepStrictEqual(await answered(bare.ctl.pauseNow(snap(row({ session: false, key: null })))), { paused: false, code: 'GONE' }, 'another title on that player is another session');
	assert.deepStrictEqual(names(bare.pms), ['pause'], 'and gets no pause');

	// The trap's pause lands late, so the death's read still finds the session playing.
	const pending = setup();
	pending.pms.rows = [row()];
	pending.pms.lateMs = 1000;
	const trapOut = track(pending.ctl.apply('commercial_break', { session: snap(row()), ...who }));
	await flush();
	const deathOut = track(pending.ctl.pauseNow(snap(row())));
	await pending.clock.advance(3000);
	assert.deepStrictEqual([trapOut.value, deathOut.value], [{ applied: false, reason: 'busy' }, { paused: true, code: null }], 'the death takes the player from a trap still on its way');
	await pending.clock.advance(60000);
	assert.deepStrictEqual(names(pending.pms), ['pause', 'pause'], 'nothing lifts the death\'s pause');
	assert.deepStrictEqual(pending.ends, []);
});

test('pauseNow sends nothing when the player moved on to another title since the game\'s snapshot, or the session is not playing', async () => {
	// The snapshot is the last poll's, up to 35 s old, and the pause reaches whatever the player plays now.
	const moved = [
		['another session', row(), [row({ rk: 999999, id: 'sess-2', key: '13' })]],
		['the same Session.id on another title', row(), [row({ rk: 999999, key: '13' })]],
		['the same sessionKey on another title, no Session', row({ session: false }), [row({ session: false, rk: 999999 })]],
		['the same sessionKey on another player', row({ session: false }), [row({ session: false, machine: 'htpc-2' })]],
		['nothing listed', row(), []],
	];
	for (const [what, was, rows] of moved) {
		const h = setup();
		h.pms.rows = rows;
		assert.deepStrictEqual(await answered(h.ctl.pauseNow(snap(was))), { paused: false, code: 'GONE' }, what);
		assert.deepStrictEqual(commands(h.pms), [], `${what}: nothing sent`);
		assert.ok(h.pms.rows.every((r) => r.Player.state === 'playing'), `${what}: the other title plays on`);
	}
	const paused = setup();
	paused.pms.rows = [row({ state: 'paused' })];
	assert.deepStrictEqual(await answered(paused.ctl.pauseNow(snap(row()))), { paused: false, code: 'NOT_PLAYING' });
	const blind = setup();
	blind.pms.rows = [row()];
	blind.pms.readsLeft = 0;
	assert.deepStrictEqual(await answered(blind.ctl.pauseNow(snap(row()))), { paused: false, code: 'UNREACHABLE' });
	assert.deepStrictEqual([...commands(paused.pms), ...commands(blind.pms)], []);
});

test('an onEnd that throws is logged and changes nothing', async () => {
	const h = setup({ onEnd: () => { throw new Error('the game is gone'); } });
	await pauseInForce(h);
	await h.clock.advance(27000 + 3000);
	assert.strictEqual(h.warns.length, 1);
	assert.match(h.warns[0], /^Plex Media: a Plex trap end line failed: the game is gone$/);
	assert.deepStrictEqual(names(h.pms), ['pause', 'play']);
});
