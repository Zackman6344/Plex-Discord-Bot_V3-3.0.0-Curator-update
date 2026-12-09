// helpers/apMediaPlexControl.js
// Plex control for Plex Media: the traps that reach a slot's own Plex player (Commercial Break and
// Intermission pause it, Rewind and Shuffle Mode move it back), the pause of a DeathLink death, and
// the stream stops of Rights Expired and of a death. helpers/apMediaGame.js picks the session (the
// slot's own, of a title on its list) and owns the switches, the lines and the records; this module
// acts on the session it is handed and answers how that went. It reads neither the game's store nor
// the config.
//
// Pause, play and seek reach the player through PMS's Companion relay (helpers/apMediaPlex.js
// companion), which a player takes only on the server's network and only in the apps PLAYERS lists.
// A stop goes through terminate first, which ends a stream on any player, then through the Companion
// stop while the stream is still listed on its own title; a stream gone already, or gone on to
// another title, answers that nothing stopped it, and every answer says whether a stop went out. A
// relayed command can act while its answer is lost, and a 200 does not show that the player acted,
// so every command is read back from the session list at +3 s and again at +8 s. A player that
// leaves two commands in a row undone gets no command for 6 hours, and the game's traps go to the
// bot's voice meanwhile.
//
// One effect at a time per player. A Companion command goes to the player and terminate to the
// stream, and each acts on whatever that plays now, while the game hands a session from its last
// poll; so a trap, a death's pause and a stop first read the session list and act only on the
// session's own title, terminate also when that read fails. A trap or a death's pause leaves a
// session that is not playing alone, so the trap waits and a pause someone made stays theirs. At a
// pause's end the bot resumes the session only while it is still paused; one that someone resumed,
// or whose stream went away, ends the effect with that word. A death's pause is never lifted.

const PLEX_TRAPS = Object.freeze(['commercial_break', 'intermission', 'rewind', 'shuffle_mode']);

// The apps reported to take a Companion command that PMS relays: not Plex Web, the desktop apps,
// Plexamp or the new-experience apps, and the LG and Samsung apps only in their 5.94 line. The live
// test (spec 07-wave4.md 7.4) settles which really do.
const PLAYERS = Object.freeze([
	Object.freeze({ name: 'Plex HTPC', product: /^Plex HTPC$/i, version: null }),
	Object.freeze({ name: 'Plex for Roku', product: /^Plex for Roku$/i, version: null }),
	Object.freeze({ name: 'Plex for Xbox', product: /^Plex for Xbox/i, version: null }),
	Object.freeze({ name: 'Plex for LG or Samsung 5.94', product: /^Plex for (LG|Samsung)$/i, version: /^5\.94\b/ }),
]);

const PAUSES = Object.freeze({ commercial_break: 30000, intermission: 60000 });
const BACK_MS = 300000;
const SHUFFLE_BACK_MIN_MS = 60000;
// The reads of the session list after a command: 3 s after it, then 5 s after that.
const CONFIRM_AFTER_MS = Object.freeze([3000, 5000]);
// A Remote Control's resume the player did not confirm is tried again at the pause's end, or this
// long after its read-back once that time has passed.
const RESUME_RETRY_MS = 5000;
const DISTRUST_MS = 21600000;
const DISTRUST_AFTER = 2;
const REASON_MAX = 100;
const FIRST_EFFECT_ID = 1000000000;

const LINE = Object.freeze({
	commercial_break: 'the Plex player pauses for 30 seconds',
	intermission: 'the Plex player pauses for 60 seconds',
	back: 'the Plex player goes back 5 minutes',
	start: 'the Plex player goes back to the start',
	jump: 'the Plex player jumps back to',
});

const END_LINE = Object.freeze({
	done: 'the Plex player plays again',
	early: 'someone resumed the Plex player early',
	gone: 'the Plex stream ended',
	paused: 'the Plex player did not take the resume, so it stays paused',
});

// What helpers/apMediaPlex.js answers for a command it never sent.
const UNSENT = new Set(['NO_TARGET', 'NO_SESSION_ID', 'NO_OWNER_TOKEN', 'NO_HOST']);

const DEFAULT_TIMERS = {
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (h) => clearTimeout(h),
};

// Shared by every instance in the process, as the trap runner's ids are, and far above them, so a
// late end notice never carries the id of another effect.
let lastEffectId = FIRST_EFFECT_ID - 1;

// Set for the whole process by the first terminate answered 401 or 403, which is PMS refusing it
// without Plex Pass on the owner's account: that answer's code. Every stop after it is the
// Companion stop alone.
let terminateRefused = null;

function why(err) {
	return (err && err.message) || err;
}

function refused(reason) {
	return { applied: false, reason };
}

function textOf(value) {
	return value === undefined || value === null ? '' : String(value);
}

function keyOf(value) {
	return value === undefined || value === null || value === '' ? null : String(value);
}

function pad2(n) {
	return String(n).padStart(2, '0');
}

/** A position as the game's lines write one (apMediaGame.js clock): `4:30`, `1:20:06`. */
function clock(ms) {
	const total = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	return h ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
}

function playerOf(session) {
	const p = session && typeof session === 'object' ? session.player : null;
	return p && typeof p === 'object' ? p : null;
}

function machineOf(session) {
	const p = playerOf(session);
	return p ? textOf(p.machineIdentifier) : '';
}

/**
 * What a live session's player takes: Companion (pause, play, seek, stop) for an app PLAYERS lists
 * on the server's network, terminate for every session.
 * @param {object} session a live session in helpers/apMediaWatch.js sessionSnapshot's shape
 * @param {{untrusted?: (machineIdentifier: string) => boolean}} [opts] a player it names takes no
 *   Companion
 * @returns {{companion: boolean, terminate: true}}
 */
function capability(session, { untrusted = null } = {}) {
	const p = playerOf(session);
	const machine = machineOf(session);
	const product = textOf(p && p.product);
	const version = textOf(p && p.version);
	const listed = !!p && p.local === true && machine !== ''
		&& PLAYERS.some((x) => x.product.test(product) && (!x.version || x.version.test(version)));
	return { companion: listed && !(typeof untrusted === 'function' && untrusted(machine)), terminate: true };
}

function sameTitle(row, session) {
	return Number(row.ratingKey) === Number(session.ratingKey);
}

/**
 * This session's stream in the session list, on the session's player: by Session.id, else by
 * sessionKey, whatever title it plays now, since Plex may keep either on the next title; with
 * neither, the same title on that player. A stop asks of it whether the stream ended.
 */
function streamOf(rows, session) {
	const id = keyOf(session.terminateId);
	const key = keyOf(session.sessionKey);
	const machine = machineOf(session);
	for (const row of Array.isArray(rows) ? rows : []) {
		if (!row || typeof row !== 'object') continue;
		const p = row.Player && typeof row.Player === 'object' ? row.Player : null;
		if (textOf(p && p.machineIdentifier) !== machine) continue;
		const rowId = keyOf(row.Session && row.Session.id);
		if (id && rowId) {
			if (rowId === id) return row;
			continue;
		}
		const rowKey = keyOf(row.sessionKey);
		if (key && rowKey) {
			if (rowKey === key) return row;
			continue;
		}
		if (machine && sameTitle(row, session)) return row;
	}
	return null;
}

/**
 * This session's own row: its stream while it still plays the session's title, since a Companion
 * command reaches whatever the player plays now.
 */
function rowOf(rows, session) {
	const row = streamOf(rows, session);
	return row && sameTitle(row, session) ? row : null;
}

function stateOf(row) {
	return textOf(row && row.Player && row.Player.state);
}

// A row may come without viewOffset (sessionSnapshot allows it); it reads as the start.
function offsetIn(row) {
	const n = Number(row && row.viewOffset);
	return Number.isFinite(n) && n >= 0 ? n : 0;
}

const isPaused = (row) => stateOf(row) === 'paused';
const isMoving = (row) => stateOf(row) === 'playing' || stateOf(row) === 'buffering';
const isStopped = (row) => stateOf(row) === 'stopped';

/**
 * @param {object} opts
 * @param {object|(() => object)} opts.pms helpers/apMediaPlex.js createPms(): sessions, companion,
 *   terminate
 * @param {() => number} [opts.now]
 * @param {{setTimeout: Function, clearTimeout: Function}|(() => object)} [opts.timers]
 * @param {object|(() => object)} [opts.logger]
 * @param {(info: {id: number, userId: string, slot: *, kind: string, where: 'plex', line: string,
 *   how: 'done'|'early'|'gone'|'paused'}) => void} [opts.onEnd] told when a pause trap ends by
 *   itself: its time ran out (the player plays again, or did not take the resume), someone resumed
 *   it early, or its stream went away. Never for a pause end() resumed, stop() lifted or pauseNow()
 *   took, whose caller knows. `id` is the one apply() returned.
 * @param {() => number} [opts.random] picks Shuffle Mode's point
 */
function createPlexControl({ pms = null, now = Date.now, timers = null, logger = null, onEnd = null, random = Math.random } = {}) {
	// By machineIdentifier: each player's one effect, from the read before its command to its end.
	const effects = new Map();
	const misses = new Map();
	const distrust = new Map();
	let generation = 0;

	const time = () => (typeof now === 'function' ? now() : Date.now());
	const rand = typeof random === 'function' ? random : Math.random;
	const plex = () => (typeof pms === 'function' && typeof pms.sessions !== 'function' ? pms() : pms);
	const log = () => {
		const l = typeof logger === 'function' && typeof logger.warn !== 'function' ? logger() : logger;
		return l && typeof l.warn === 'function' ? l : require('./logger.js');
	};
	const tm = () => {
		const t = typeof timers === 'function' && typeof timers.setTimeout !== 'function' ? timers() : timers;
		return t && typeof t.setTimeout === 'function' ? t : DEFAULT_TIMERS;
	};

	function later(ms, fn) {
		const handle = tm().setTimeout(() => {
			try {
				fn();
			} catch (err) {
				log().warn('Plex Media: a Plex control timer failed:', why(err));
			}
		}, Math.max(0, ms));
		if (handle && typeof handle.unref === 'function') handle.unref();
		return handle;
	}

	function clear(handle) {
		if (!handle) return;
		try {
			tm().clearTimeout(handle);
		} catch (_) {}
	}

	function wait(ms) {
		return new Promise((resolve) => {
			later(ms, resolve);
		});
	}

	function untrusted(machine) {
		const until = distrust.get(machine);
		if (until === undefined) return false;
		if (time() < until) return true;
		distrust.delete(machine);
		return false;
	}

	function takesCompanion(session) {
		return capability(session, { untrusted }).companion;
	}

	function missed(session) {
		const machine = machineOf(session);
		if (!machine) return;
		const n = (misses.get(machine) || 0) + 1;
		if (n < DISTRUST_AFTER) {
			misses.set(machine, n);
			return;
		}
		misses.delete(machine);
		distrust.set(machine, time() + DISTRUST_MS);
		const p = playerOf(session) || {};
		log().warn(`Plex Media: the Plex player ${textOf(p.title) || machine} (${textOf(p.product) || 'an unknown app'}) did not act on ${DISTRUST_AFTER} commands in a row, so the bot sends it none for 6 hours.`);
	}

	function tell(info) {
		if (typeof onEnd !== 'function') return;
		Promise.resolve()
			.then(() => onEnd(info))
			.catch((err) => log().warn('Plex Media: a Plex trap end line failed:', why(err)));
	}

	/** The effect is over and its player free. A paused one tells onEnd how, unless `quiet`. */
	function settle(effect, how) {
		if (effect.over) return;
		effect.over = true;
		clear(effect.timer);
		effect.timer = null;
		if (effects.get(effect.machine) === effect) effects.delete(effect.machine);
		if (how === 'quiet' || effect.mode !== 'pause') return;
		tell({ id: effect.id, userId: effect.userId, slot: effect.slot, kind: effect.kind, where: 'plex', line: END_LINE[how], how });
	}

	async function look(session, match = rowOf) {
		try {
			return { row: match(await plex().sessions(), session), error: null };
		} catch (err) {
			return { row: null, error: textOf(err && err.code) || 'ERROR' };
		}
	}

	function answerOf(answer) {
		if (!answer || typeof answer !== 'object') return { ok: false, status: null, code: 'ERROR' };
		const ok = answer.ok === true;
		return { ok, status: Number.isInteger(answer.status) ? answer.status : null, code: ok ? null : textOf(answer.code) || 'ERROR' };
	}

	async function send(cmd, session, params) {
		let answer = null;
		try {
			answer = await plex().companion(cmd, { target: machineOf(session), type: session.type, params });
		} catch (_) {
			answer = null;
		}
		return answerOf(answer);
	}

	/**
	 * A play with no read-back: stop() lifts the pauses it finds this way, and so does a pause stop()
	 * overtook before PMS answered it. Settles once it has answered, and never rejects.
	 */
	function quietly(cmd, session) {
		return send(cmd, session).then((answer) => {
			if (!answer.ok) log().warn(`Plex Media: a Plex player the bot paused could not be resumed (${answer.code}).`);
		}).catch(() => {});
	}

	/**
	 * The session list at +3 s, then at +8 s, its row found by `match`: 'yes' once done(row) holds,
	 * 'gone' once no row is listed, 'no' when the last read that answered showed it undone (with that
	 * read's row), 'unread' when none answered.
	 * @returns {Promise<{outcome: 'yes'|'gone'|'no'|'unread', row: object|null}>}
	 */
	async function readBack(session, done, match = rowOf) {
		let outcome = 'unread';
		let last = null;
		for (const ms of CONFIRM_AFTER_MS) {
			await wait(ms);
			const seen = await look(session, match);
			if (seen.error) continue;
			if (!seen.row) return { outcome: 'gone', row: null };
			if (done(seen.row)) return { outcome: 'yes', row: seen.row };
			outcome = 'no';
			last = seen.row;
		}
		return { outcome, row: last };
	}

	/**
	 * A Companion command and its read-back: 'yes', 'gone', 'no' (a miss against the player),
	 * 'unknown' or 'unsent'. With no read answering, a 2xx counts as done and a failure as unknown,
	 * since nothing then shows what the player did. `sent` runs once PMS has answered the command.
	 */
	async function command(cmd, session, done, { params, match, sent } = {}) {
		const answer = await send(cmd, session, params);
		if (UNSENT.has(answer.code)) return { outcome: 'unsent', answer };
		if (typeof sent === 'function') sent();
		let { outcome } = await readBack(session, done, match);
		if (outcome === 'unread') outcome = answer.ok ? 'yes' : 'unknown';
		else if (outcome === 'yes') misses.delete(machineOf(session));
		else if (outcome === 'no') missed(session);
		return { outcome, answer };
	}

	/** Whether a Plex trap of this kind can reach this session's player now. */
	function canApply(kind, session) {
		return PLEX_TRAPS.includes(kind) && takesCompanion(session);
	}

	/**
	 * Runs a Plex trap on this session's player now.
	 * @param {string} kind one of PLEX_TRAPS
	 * @param {{session: object, userId: string, slot?: *}} who session: the slot's own, as the game
	 *   picks it
	 * @returns {Promise<{applied: true, line: string, until?: number, id?: number}|{applied: false,
	 *   reason: 'absent'|'busy'}>} A pause carries `until` and `id`, and onEnd tells its end; a seek is
	 *   over once it lands, whenever stop() came. absent: the player takes no Companion, or the session
	 *   is not playing or went away, so the trap waits. busy: the player has an effect, the command was
	 *   not read back done, or stop() came first, as the trap runner answers once it is stopped: the
	 *   game keeps a busy trap armed, while it fizzles one answered off as voice traps turned off.
	 */
	async function apply(kind, { session, userId, slot } = {}) {
		if (!PLEX_TRAPS.includes(kind)) throw new TypeError(`Not a Plex trap: ${kind}`);
		if (!takesCompanion(session)) return refused('absent');
		const machine = machineOf(session);
		if (effects.has(machine)) return refused('busy');
		const effect = { id: null, kind, userId: textOf(userId), slot: slot ?? null, machine, session, mode: 'pending', until: null, timer: null, over: false, ending: false, pauseSent: false, lifted: false, gen: generation };
		effects.set(machine, effect);
		try {
			return PAUSES[kind] ? await pauseFor(effect) : await seekBack(effect);
		} finally {
			if (effect.mode !== 'pause') settle(effect, 'quiet');
		}
	}

	async function pauseFor(effect) {
		const s = effect.session;
		const before = await look(s);
		if (before.error) return refused('busy');
		if (!before.row || !isMoving(before.row)) return refused('absent');
		if (effect.gen !== generation) return refused('busy');
		const sentAt = time();
		// Once stop() has lifted the pause, its read-back has nothing left to decide.
		const { outcome } = await command('pause', s, (row) => effect.lifted || isPaused(row), {
			sent: () => {
				effect.pauseSent = true;
			},
		});
		if (effect.gen !== generation) {
			if (outcome === 'yes' && !effect.lifted) quietly('play', s);
			return refused('busy');
		}
		// pauseNow took the player meanwhile: its pause stays, and the trap waits for the next play.
		if (effect.over) return refused('busy');
		if (outcome === 'gone') return refused('absent');
		if (outcome !== 'yes') return refused('busy');
		effect.mode = 'pause';
		effect.id = ++lastEffectId;
		effect.until = sentAt + PAUSES[effect.kind];
		endAt(effect, effect.until);
		return { applied: true, line: LINE[effect.kind], until: effect.until, id: effect.id };
	}

	/** Arms a pause's end, resume(), for the time `at`. */
	function endAt(effect, at) {
		effect.timer = later(at - time(), () => {
			effect.timer = null;
			resume(effect).catch((err) => log().warn('Plex Media: a Plex pause could not end:', why(err)));
		});
	}

	/** Shuffle Mode's point: at random and in whole seconds, at least SHUFFLE_BACK_MIN_MS back; the start under twice that. */
	function shuffleTo(est) {
		if (est < 2 * SHUFFLE_BACK_MIN_MS) return 0;
		const seconds = Math.floor((est - SHUFFLE_BACK_MIN_MS) / 1000);
		const r = Math.min(1, Math.max(0, Number(rand()) || 0));
		return Math.floor(r * seconds) * 1000;
	}

	async function seekBack(effect) {
		const s = effect.session;
		const readAt = time();
		const before = await look(s);
		if (before.error) return refused('busy');
		if (!before.row || !isMoving(before.row)) return refused('absent');
		if (effect.gen !== generation) return refused('busy');
		const sentAt = time();
		// The offset Plex reported, played on since it was asked for.
		const est = offsetIn(before.row) + Math.max(0, sentAt - readAt);
		const target = effect.kind === 'rewind' ? Math.max(0, Math.floor(est - BACK_MS)) : shuffleTo(est);
		// Landed once the offset reads nearer the target than the point it left, both moved on by the
		// time since; every seek but a short one to the start goes back a minute or more.
		const landed = (row) => offsetIn(row) <= (est + target) / 2 + (time() - sentAt);
		const { outcome } = await command('seekTo', s, landed, { params: { offset: target } });
		// A seek that landed is a hit even when stop() came meanwhile: answered busy, the trap would
		// stay armed and move the player again after the next start.
		if (outcome === 'yes') {
			if (target === 0) return { applied: true, line: LINE.start };
			return { applied: true, line: effect.kind === 'rewind' ? LINE.back : `${LINE.jump} ${clock(target)}` };
		}
		if (effect.gen !== generation) return refused('busy');
		if (outcome === 'gone') return refused('absent');
		return refused('busy');
	}

	/** A pause's end: the session is resumed only while it is still paused. */
	async function resume(effect) {
		if (effect.over || effect.ending) return;
		effect.ending = true;
		const s = effect.session;
		const seen = await look(s);
		if (effect.over) return;
		if (!seen.error && (!seen.row || isStopped(seen.row))) {
			settle(effect, 'gone');
			return;
		}
		if (!seen.error && isMoving(seen.row)) {
			settle(effect, 'early');
			return;
		}
		const { outcome } = await command('play', s, isMoving);
		if (effect.over) return;
		settle(effect, outcome === 'yes' ? 'done' : (outcome === 'gone' ? 'gone' : 'paused'));
	}

	/**
	 * A received death's pause: the session's player pauses and stays paused. The session list is read
	 * first, as for a trap, and only the session's own title still playing is paused. A trap's pause
	 * on that player ends here without a word, so its end never lifts the death's.
	 * @returns {Promise<{paused: boolean, code: string|null}>} code: NO_COMPANION, GONE (the session is
	 *   not listed), NOT_PLAYING, the read's own when the list cannot be read, UNCONFIRMED, or the
	 *   command's own
	 */
	async function pauseNow(session) {
		if (!takesCompanion(session)) return { paused: false, code: 'NO_COMPANION' };
		const seen = await look(session);
		if (seen.error) return { paused: false, code: seen.error };
		if (!seen.row) return { paused: false, code: 'GONE' };
		if (!isMoving(seen.row)) return { paused: false, code: 'NOT_PLAYING' };
		const held = effects.get(machineOf(session));
		if (held) settle(held, 'quiet');
		const { outcome, answer } = await command('pause', session, isPaused);
		if (outcome === 'yes') return { paused: true, code: null };
		if (outcome === 'gone') return { paused: false, code: 'GONE' };
		return { paused: false, code: answer.ok ? 'UNCONFIRMED' : answer.code };
	}

	function refuseTerminate(code) {
		if (terminateRefused) return;
		terminateRefused = code;
		log().warn(`Plex Media: Plex refused to stop a stream (${code}), which needs Plex Pass on the server owner's account. Until the bot restarts, a Plex stop goes to the player's remote control alone.`);
	}

	/**
	 * Stops the session's stream: terminate first, the player showing `reason`, then the Companion stop
	 * while the stream is still listed and its player takes Companion. Whether the stream ended is read
	 * from its row by Session.id (or sessionKey) on that player, whatever title it plays now. Terminate
	 * goes only once a read of the session list finds the stream still on the session's own title, or
	 * when that read fails. The Companion stop reaches whatever the player plays now, so it goes only
	 * once a read finds the stream still on its own title; terminate's read-back finding that counts as
	 * the read, and so does the read before a terminate refused or never sent.
	 * @param {object} session
	 * @param {{reason?: string}} [opts]
	 * @returns {Promise<{stopped: boolean, how: 'terminate'|'companion'|null, code: string|null, sent:
	 *   boolean}>} code when nothing stopped it: GONE (the stream had ended before any stop reached it),
	 *   MOVED (it plays another title now, and no stop goes to it), terminate's own (NO_SESSION_ID for a
	 *   session without a Session.id, HTTP_<status>, TIMEOUT, ...), or UNCONFIRMED for a terminate
	 *   answered 2xx whose stream stayed. sent: a terminate went out that Plex did not refuse (any
	 *   answer but a 401, a 403 or one never sent, since a TIMEOUT or a 5xx may still have acted), or a
	 *   Companion stop went out; true whenever stopped is, false with GONE
	 */
	async function stopStream(session, { reason } = {}) {
		const text = [...textOf(reason)].slice(0, REASON_MAX).join('');
		const id = keyOf(session && session.terminateId);
		let code;
		let sent = false;
		let seen = null;
		const stoppedBy = (how) => ({ stopped: true, how, code: null, sent: true });
		const notStopped = (why) => ({ stopped: false, how: null, code: why, sent });
		if (!id) code = 'NO_SESSION_ID';
		else if (terminateRefused) code = terminateRefused;
		else {
			// The game's session can be a poll old: terminate ends whatever its stream plays now, and its
			// read-back cannot tell its own stop from a stream that had ended before it.
			const first = await look(session, streamOf);
			if (!first.error) {
				if (!first.row || isStopped(first.row)) return notStopped('GONE');
				if (!sameTitle(first.row, session)) return notStopped('MOVED');
			}
			let answer;
			try {
				answer = answerOf(await plex().terminate(id, text));
			} catch (_) {
				answer = answerOf(null);
			}
			if (answer.status === 401 || answer.status === 403) {
				code = answer.code;
				refuseTerminate(code);
				seen = first.row;
			} else if (UNSENT.has(answer.code)) {
				code = answer.code;
				seen = first.row;
			} else {
				sent = true;
				const back = await readBack(session, isStopped, streamOf);
				if (back.outcome === 'yes' || back.outcome === 'gone' || (back.outcome === 'unread' && answer.ok)) return stoppedBy('terminate');
				code = answer.ok ? 'UNCONFIRMED' : answer.code;
				seen = back.row;
			}
		}
		if (seen && !sameTitle(seen, session)) return notStopped('MOVED');
		if (!takesCompanion(session)) return notStopped(code);
		if (!seen) {
			const read = await look(session, streamOf);
			if (read.error) return notStopped(code);
			// Gone after a terminate went out counts as its stop, as its own read-back would have.
			if (!read.row || isStopped(read.row)) return sent ? stoppedBy('terminate') : notStopped('GONE');
			if (!sameTitle(read.row, session)) return notStopped('MOVED');
		}
		const { outcome } = await command('stop', session, isStopped, { match: streamOf });
		if (outcome !== 'unsent') sent = true;
		if (outcome === 'yes' || outcome === 'gone') return stoppedBy('companion');
		return notStopped(code);
	}

	/**
	 * Ends this person's pause in force at once (a Remote Control) and resumes the player. A session
	 * someone resumed already, or whose stream went away, ends with onEnd's word instead. A resume the
	 * player does not confirm leaves the pause in place with its own end armed again, at its time or
	 * RESUME_RETRY_MS on once that has passed, which tries the play again and tells onEnd how it went.
	 * @returns {Promise<boolean|'retry'>} true when a pause in force ended and its player plays again;
	 *   'retry' when the player has not confirmed the resume and the pause's own end tries it again;
	 *   false when the Remote Control ended nothing. With several pauses, true wins over 'retry'.
	 */
	async function end(userId) {
		const uid = textOf(userId);
		let ended = false;
		for (const effect of [...effects.values()]) {
			if (effect.userId !== uid || effect.over || effect.mode !== 'pause' || effect.ending) continue;
			effect.ending = true;
			clear(effect.timer);
			effect.timer = null;
			const s = effect.session;
			const seen = await look(s);
			if (effect.over) continue;
			if (!seen.error && (!seen.row || isStopped(seen.row))) {
				settle(effect, 'gone');
				continue;
			}
			if (!seen.error && isMoving(seen.row)) {
				settle(effect, 'early');
				continue;
			}
			const { outcome } = await command('play', s, isMoving);
			if (effect.over) {
				if (outcome === 'yes') ended = true;
			} else if (outcome === 'yes') {
				settle(effect, 'quiet');
				ended = true;
			} else if (outcome === 'gone') {
				settle(effect, 'gone');
			} else {
				// The bot's pause may still hold the player, so the pause's own end lifts it.
				const t = time();
				effect.ending = false;
				endAt(effect, t < effect.until ? effect.until : t + RESUME_RETRY_MS);
				if (ended === false) ended = 'retry';
			}
		}
		return ended;
	}

	/**
	 * Lifts every pause the bot holds without a word and drops every timer: each pause in force, and
	 * each still being read back once PMS has answered its command, since the player may hold it
	 * already. A pause whose answer is still to come lifts itself once it lands.
	 * @returns {Promise<void>} settles once each lifting play has answered, or met the Companion
	 *   timeout it is sent with; never rejects. app/utils.js's quit waits on it, 3 s at most.
	 */
	function stop() {
		generation += 1;
		const lifts = [];
		for (const effect of [...effects.values()]) {
			const lift = !effect.over && (effect.mode === 'pause' || effect.pauseSent);
			settle(effect, 'quiet');
			if (!lift) continue;
			effect.lifted = true;
			lifts.push(quietly('play', effect.session));
		}
		effects.clear();
		return Promise.all(lifts).then(() => undefined);
	}

	return { canApply, apply, pauseNow, stopStream, end, stop };
}

module.exports = {
	createPlexControl,
	capability,
	PLAYERS,
	PLEX_TRAPS,
	PAUSES,
	BACK_MS,
	SHUFFLE_BACK_MIN_MS,
	CONFIRM_AFTER_MS,
	RESUME_RETRY_MS,
	DISTRUST_MS,
	REASON_MAX,
	_internal: {
		rowOf,
		clock,
		// The terminate refusal lasts for the process; a test that sets it clears it here.
		reset() {
			terminateRefused = null;
		},
	},
};
