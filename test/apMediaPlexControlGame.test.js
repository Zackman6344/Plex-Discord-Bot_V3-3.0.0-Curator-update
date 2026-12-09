// Plex control of traps and deaths, the game's half (spec 07-wave4.md 7.3; decisions D25, D32).
//
// With `control` on, Commercial Break, Intermission, Rewind and Shuffle Mode hit the slot's own Plex
// player when a Companion-capable session of a list title plays there, before the bot's voice; an
// older trap waiting only for the bot (Slow Motion) holds none of them back, and the status row
// tells each armed trap's wait apart. With `stops` on, Rights Expired stops the slot's own Plex
// stream of the title it takes; a stream gone already, or on another title, gets no line. Only the
// slot's own sessions: its consented account's, of a title on its list, and on account 1 only on
// the players apMediaPlexOwnPlayers names. Every bot-made stop is a bot stop for 2 minutes. A
// Remote Control whose resume the Plex player has not confirmed ends the trap as any other does,
// and the Plex control's retried end posts its own line once, also after a second Remote Control
// during the first one's read-back or a trap that starts no effect. The game's stop() waits for the
// plays that lift the Plex control's pauses.
//
// Harness: test/helpers/apMediaHarness.js; the real watcher reads the fake PMS's session rows (Plex
// HTPC rows for account 1); deps.plexControl is the recording fakePlexControl, made through the
// factory form so the game hands it onEnd; deps.plexConfig {homeOwnerToken: 'x'}. Three tests leave
// deps.plexControl out, so the game's default factory makes the real
// helpers/apMediaPlexControl.js, whose Companion commands land on the fake PMS's rows. Emoji are
// built from code points, so the file stays ASCII.

const test = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/apMediaHarness.js');

const { contracts, setup, linkSlot, settledPosts, slotData, runtime, row, handTimers, waitFor, LinkClient, fakeRunner, fakePlexControl, plexRow, pollAt, SLOT, OWNER, FRIEND, ALL_LOCATIONS, START, MIN_MS } = H;

const TRAP = (key) => contracts.TRAPS[key].id;
const RC = contracts.IDS.remoteControl;
const E = { trap: String.fromCodePoint(0x1f3ac), expired: String.fromCharCode(0x26d4), remote: String.fromCodePoint(0x1f4fa) };
const MUSIC = Object.freeze({ where: 'music', guildId: 'g1', channelId: 'c1' });
const binding = (h, key) => h.store.bindings.get(key);
const applies = (plex) => plex.calls.filter((c) => c.call === 'apply').map((c) => c.kind);
const stops = (plex) => plex.calls.filter((c) => c.call === 'stopStream');

async function plexSetup(t, { config = {}, switches = ['control'], sd = slotData(), plexConfig = { homeOwnerToken: 'x' }, more = {}, link = true } = {}) {
	const runner = fakeRunner();
	const plex = fakePlexControl();
	const trapTimers = handTimers();
	const h = await setup(t, {
		sd,
		config: { apMediaPlexOwnPlayers: ['htpc-1', 'htpc-2'], ...config },
		...more,
		game: {
			Client: LinkClient,
			trapRunner: runner,
			plexControl: (opts) => { plex.onEnd = opts.onEnd; return plex; },
			plexConfig,
			trapTimers,
		},
	});
	plex.now = () => h.clock;
	h.runner = runner;
	h.plex = plex;
	h.trapTimers = trapTimers;
	if (!link) return { h };
	const key = await linkSlot(h);
	for (const name of switches) await h.game.setSwitch(key, name, 'on');
	await settledPosts(h);
	return { h, key, runner, plex };
}

async function sendItems(h, key, ids) {
	const before = binding(h, key).itemsSeen;
	h.server.pushItems(1, ids.map((item) => ({ item, location: 999, player: 2, flags: 0 })));
	await waitFor(() => binding(h, key).itemsSeen === before + ids.length, `${ids.length} items`);
	await h.game._internal.trapsIdle();
}

async function lines(h) {
	await h.game._internal.trapsIdle();
	return (await settledPosts(h)).flatMap((p) => p.split('\n'));
}

/** Two polls of the Matrix playing, the second a span the trap's nudge rides on. */
async function playing(h, rows = (offset) => [plexRow({ offset })]) {
	await pollAt(h, 0, rows(600000));
	await pollAt(h, 15000, rows(615000));
	await h.game._internal.trapsIdle();
}

test('with control on, an armed Commercial Break waits for a Plex play too, then hits the Plex player once a poll sees the movie', async (t) => {
	const { h, key, runner, plex } = await plexSetup(t);
	await sendItems(h, key, [TRAP('commercial_break')]);
	assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\` got Commercial Break from \`Watcher\`: it hits during their next listen through the bot or their next Plex play, within 12 hours.`]);
	await playing(h);
	assert.deepStrictEqual([applies(plex), runner.applied], [['commercial_break'], []]);
	assert.deepStrictEqual(plex.calls[0], { call: 'apply', kind: 'commercial_break', sessionId: 'sess-1', userId: OWNER, slot: SLOT });
	assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\` got Commercial Break from \`Watcher\`: the Plex player pauses for 30 seconds`]);
	assert.deepStrictEqual(runtime(h, key).effect, { kind: 'commercial_break', until: h.clock + 30000, id: 1000000001, plex: true });
	assert.deepStrictEqual(h.events.filter((e) => e.kind === 'apmedia-plex').map(({ slot, action, product, outcome }) => ({ slot, action, product, outcome })), [{ slot: SLOT, action: 'commercial_break', product: 'Plex HTPC', outcome: 'applied' }]);
	assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }, 'pause'), true, 'a pause the bot made');
	await plex.onEnd({ userId: OWNER, slot: SLOT, kind: 'commercial_break', line: 'the Plex player plays again', id: 1000000001 });
	assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\`: Commercial Break is over, the Plex player plays again.`]);
	assert.strictEqual(runtime(h, key).effect, null);
	assert.deepStrictEqual(binding(h, key).armed, []);
});

test('the Plex player goes first when voice plays too; Slow Motion still goes to the runner', async (t) => {
	const { h, key, runner, plex } = await plexSetup(t);
	runner.where.set(OWNER, MUSIC);
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await sendItems(h, key, [TRAP('intermission')]);
	assert.deepStrictEqual([applies(plex), runner.applied.map((a) => a.kind)], [['intermission'], []]);
	h.clock += 2 * MIN_MS;
	await pollAt(h, 2 * MIN_MS, [plexRow({ offset: 700000 })]);
	await sendItems(h, key, [TRAP('slow_motion')]);
	assert.deepStrictEqual([applies(plex), runner.applied.map((a) => a.kind)], [['intermission'], ['slow_motion']]);
});

test('a Slow Motion waiting for the bot holds no Plex trap back: the Plex traps behind it hit the Plex player at the next poll, oldest first', async (t) => {
	const { h, key, runner, plex } = await plexSetup(t);
	await sendItems(h, key, [TRAP('slow_motion'), TRAP('commercial_break')]);
	await sendItems(h, key, [TRAP('rewind')]);
	assert.deepStrictEqual(await lines(h), [
		`${E.trap} \`${SLOT}\` got Slow Motion from \`Watcher\`: it hits during their next listen through the bot, within 12 hours.`,
		`${E.trap} \`${SLOT}\` got Commercial Break from \`Watcher\`: it hits during their next listen through the bot or their next Plex play, within 12 hours.`,
		`${E.trap} \`${SLOT}\` got Rewind from \`Watcher\`: it hits during their next listen through the bot or their next Plex play, within 12 hours.`,
	]);
	await playing(h);
	assert.deepStrictEqual([applies(plex), runner.applied, binding(h, key).armed.map((x) => x.kind)], [['commercial_break', 'rewind'], [], ['slow_motion']]);
	assert.deepStrictEqual(await lines(h), [
		`${E.trap} \`${SLOT}\` got Commercial Break from \`Watcher\`: the Plex player pauses for 30 seconds`,
		`${E.trap} \`${SLOT}\` got Rewind from \`Watcher\`: the Plex player goes back 5 minutes`,
	]);
	assert.strictEqual(row(h, key).armedListening, false, 'the Slow Motion still waits for the bot');
	h.clock = binding(h, key).armed[0].at + 12 * 60 * MIN_MS;
	await h.game._internal.sweepTraps();
	const fizzled = await lines(h);
	assert.ok(fizzled.includes(`${E.trap} \`${SLOT}\`: Slow Motion from \`Watcher\` fizzled: no listen through the bot in 12 hours.`), fizzled.join(' | '));
});

test('status reads a Plex trap behind a Slow Motion as hitting as soon as it can while the Plex player answers busy', async (t) => {
	const { h, key, plex } = await plexSetup(t);
	plex.applyAnswer = { applied: false, reason: 'busy' };
	await sendItems(h, key, [TRAP('slow_motion'), TRAP('commercial_break')]);
	await lines(h);
	assert.strictEqual(row(h, key).armedListening, false, 'nothing plays');
	await playing(h);
	assert.ok(applies(plex).length > 0 && applies(plex).every((kind) => kind === 'commercial_break'), JSON.stringify(applies(plex)));
	assert.deepStrictEqual([binding(h, key).armed.map((x) => x.kind), row(h, key).armedListening], [['slow_motion', 'commercial_break'], true]);
});

test('status tells each armed trap apart: the Plex trap a busy Plex player holds can hit now, the Slow Motion ahead of it waits for a listen through the bot', async (t) => {
	const { h, key, runner, plex } = await plexSetup(t);
	plex.applyAnswer = { applied: false, reason: 'busy' };
	runner.answer = { applied: false, reason: 'busy' };
	await sendItems(h, key, [TRAP('slow_motion'), TRAP('commercial_break')]);
	await lines(h);
	const waits = () => {
		const r = row(h, key);
		return r.armed.map((x, i) => [x.kind, r.armedListeningByTrap[i]]);
	};
	const status = require('../commands/apmedia.js/status.js');
	const said = (r = row(h, key)) => status.itemLines(r).filter((line) => line.startsWith(`> ${E.trap} Waiting`));
	const LATER = `> ${E.trap} Waiting for a listen through the bot:`;
	const NOW = `> ${E.trap} Waiting to hit as soon as the bot can:`;
	assert.deepStrictEqual(waits(), [['slow_motion', false], ['commercial_break', false]], 'nothing plays');
	assert.deepStrictEqual(said(), [`${LATER} Slow Motion from \`Watcher\`, Commercial Break from \`Watcher\`.`]);
	await playing(h);
	assert.deepStrictEqual(waits(), [['slow_motion', false], ['commercial_break', true]], 'the movie plays on the HTPC');
	assert.deepStrictEqual(said(), [`${NOW} Commercial Break from \`Watcher\`.`, `${LATER} Slow Motion from \`Watcher\`.`]);
	runner.where.set(OWNER, MUSIC);
	assert.deepStrictEqual(waits(), [['slow_motion', true], ['commercial_break', true]], 'the owner listens through the bot too');
	assert.deepStrictEqual(said(), [`${NOW} Slow Motion from \`Watcher\`, Commercial Break from \`Watcher\`.`]);
	h.game.stop();
	assert.deepStrictEqual(waits(), [['slow_motion', false], ['commercial_break', false]], 'the game stopped');
	assert.deepStrictEqual(said(), [`${LATER} Slow Motion from \`Watcher\`, Commercial Break from \`Watcher\`.`]);
	assert.deepStrictEqual(said({ ...row(h, key), armedListeningByTrap: undefined, armedListening: true }), [`${NOW} Slow Motion from \`Watcher\`, Commercial Break from \`Watcher\`.`], 'a row without the per-trap flags reads as before');
});

test('a playing movie goes before a playing list track, and a paused session makes the trap wait', async (t) => {
	const { h, key, plex } = await plexSetup(t);
	await pollAt(h, 0, [plexRow({ rk: 23001, type: 'track', offset: 1000, id: 'sess-t', key: '20', duration: 320000 }), plexRow({ offset: 600000 })]);
	await sendItems(h, key, [TRAP('rewind')]);
	assert.deepStrictEqual(plex.calls.map((c) => [c.kind, c.sessionId]), [['rewind', 'sess-1']]);
	const paused = await plexSetup(t);
	await pollAt(paused.h, 0, [plexRow({ offset: 600000, state: 'paused' })]);
	await sendItems(paused.h, paused.key, [TRAP('commercial_break')]);
	assert.deepStrictEqual([paused.plex.calls, binding(paused.h, paused.key).armed.map((x) => x.kind)], [[], ['commercial_break']]);
});

test('control off, the kill switch off, no owner token or a Plex Web session: the trap takes the runner path', async (t) => {
	const cases = [
		['control off', { switches: [] }],
		['kill switch', { config: { apMediaPlexControl: false } }],
		['no owner token', { plexConfig: { homeOwnerToken: '' }, switches: [] }],
	];
	for (const [name, options] of cases) {
		const { h, key, runner, plex } = await plexSetup(t, options);
		if (name === 'no owner token') h.store.bindings.patch(key, { switches: { control: true } });
		runner.where.set(OWNER, MUSIC);
		await pollAt(h, 0, [plexRow({ offset: 600000 })]);
		await sendItems(h, key, [TRAP('rewind')]);
		assert.deepStrictEqual([applies(plex), runner.applied.map((a) => a.kind)], [[], ['rewind']], name);
	}
	const web = await plexSetup(t);
	web.runner.where.set(OWNER, MUSIC);
	await pollAt(web.h, 0, [plexRow({ offset: 600000, product: 'Plex Web', local: false })]);
	await sendItems(web.h, web.key, [TRAP('rewind')]);
	assert.deepStrictEqual([applies(web.plex), web.runner.applied.map((a) => a.kind)], [[], ['rewind']], 'Plex Web takes no remote control');
});

test('traps off: nothing reaches Plex', async (t) => {
	const { h, key, plex } = await plexSetup(t, { config: { apMediaTraps: false } });
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await sendItems(h, key, [TRAP('commercial_break'), TRAP('rights_expired')]);
	assert.deepStrictEqual(plex.calls, []);
});

test('with stops on, a Rights Expired whose title plays stops that stream with the follow-up line, and no other title', async (t) => {
	const { h, key, plex } = await plexSetup(t, { switches: ['stops'] });
	// Rights Expired takes the title the account's latest session sample plays: the Matrix, read last.
	await pollAt(h, 0, [plexRow({ rk: 2002, offset: 1000, id: 'sess-2', key: '13', machine: 'htpc-2', duration: 6360000 }), plexRow({ offset: 600000 })]);
	await sendItems(h, key, [TRAP('rights_expired')]);
	assert.deepStrictEqual(stops(plex).map(({ sessionId, reason }) => ({ sessionId, reason })), [{ sessionId: 'sess-1', reason: 'Your rights to The Matrix (1999) expired.' }]);
	const posted = await lines(h);
	assert.strictEqual(posted[1], `${E.expired} \`${SLOT}\`: the Plex stream of **The Matrix (1999)** stopped: its rights expired.`);
	assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }), true);
	h.clock += 2 * MIN_MS + 1;
	assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }), false, 'a bot stop for 2 minutes');
	assert.deepStrictEqual(h.events.filter((e) => e.kind === 'apmedia-plex').map(({ slot, action, outcome }) => [slot, action, outcome]), [[SLOT, 'stop', 'stopped']]);
});

test('a Rights Expired stop Plex refused says so; a row without a Session id reaches the Companion stop', async (t) => {
	const { h, key, plex } = await plexSetup(t, { switches: ['stops'] });
	plex.stopAnswer = { stopped: false, how: null, code: 'TIMEOUT' };
	const row = plexRow({ offset: 600000 });
	delete row.Session;
	await pollAt(h, 0, [row]);
	await sendItems(h, key, [TRAP('rights_expired')]);
	assert.deepStrictEqual(stops(plex).map(({ sessionId, terminateId }) => [sessionId, terminateId]), [['12', null]]);
	assert.strictEqual((await lines(h))[1], `${E.expired} \`${SLOT}\`: the Plex stream of **The Matrix (1999)** could not be stopped (TIMEOUT).`);
});

test('a Rights Expired stop that finds the stream gone, or on another title, posts nothing and takes its bot-stop note back; a stop Plex refused still says so and keeps it', async (t) => {
	for (const code of ['GONE', 'MOVED', 'HTTP_401']) {
		const { h, key, plex } = await plexSetup(t, { switches: ['stops'] });
		plex.stopAnswer = { stopped: false, how: null, code };
		await pollAt(h, 0, [plexRow({ offset: 600000 })]);
		await sendItems(h, key, [TRAP('rights_expired')]);
		assert.deepStrictEqual(stops(plex).map((c) => c.sessionId), ['sess-1'], code);
		const posted = await lines(h);
		assert.ok(posted[0].startsWith(`${E.expired} \`${SLOT}\` got Rights Expired from \`Watcher\`: the checks of **The Matrix (1999)** wait until`), posted[0]);
		const said = code === 'HTTP_401' ? [`${E.expired} \`${SLOT}\`: the Plex stream of **The Matrix (1999)** could not be stopped (HTTP_401).`] : [];
		assert.deepStrictEqual(posted.slice(1), said, code);
		assert.deepStrictEqual(h.events.filter((e) => e.kind === 'apmedia-plex').map((e) => [e.slot, e.action, e.outcome, e.code]), [[SLOT, 'stop', 'failed', code]], code);
		assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }), code === 'HTTP_401', `${code}: the bot-stop note`);
		h.game.stop();
	}
});

// The bug (follow-up G2): a stop answered MOVED after its terminate went out took its bot-stop note
// back, so the title the person left read as their walk-out.
test('a Rights Expired stop answered gone or on another title posts nothing, sent or not; one that went out keeps its bot-stop note, one that sent nothing takes it back, and a refused one says so and keeps it', async (t) => {
	const refused = `${E.expired} \`${SLOT}\`: the Plex stream of **The Matrix (1999)** could not be stopped (HTTP_401).`;
	for (const [answer, said, kept] of [
		[{ code: 'MOVED', sent: true }, [], true],
		[{ code: 'GONE', sent: true }, [], true],
		[{ code: 'MOVED', sent: false }, [], false],
		[{ code: 'GONE', sent: false }, [], false],
		[{ code: 'HTTP_401', sent: false }, [refused], true],
	]) {
		const what = JSON.stringify(answer);
		const { h, key, plex } = await plexSetup(t, { switches: ['stops'] });
		plex.stopAnswer = { stopped: false, how: null, ...answer };
		await pollAt(h, 0, [plexRow({ offset: 600000 })]);
		await sendItems(h, key, [TRAP('rights_expired')]);
		assert.deepStrictEqual(stops(plex).map((c) => c.sessionId), ['sess-1'], what);
		const posted = await lines(h);
		assert.ok(posted[0].startsWith(`${E.expired} \`${SLOT}\` got Rights Expired from \`Watcher\`: the checks of **The Matrix (1999)** wait until`), posted[0]);
		assert.deepStrictEqual(posted.slice(1), said, what);
		assert.deepStrictEqual(h.events.filter((e) => e.kind === 'apmedia-plex'), [{ kind: 'apmedia-plex', slot: SLOT, action: 'stop', product: 'Plex HTPC', outcome: 'failed', code: answer.code }], what);
		assert.strictEqual(h.game._internal.botStopped({ accountId: 1, ratingKey: 2001, sessionId: 'sess-1' }), kept, `${what}: the bot-stop note`);
		h.game.stop();
	}
});

test('a Remote Control during a Plex pause ends it through the Plex control', async (t) => {
	const { h, key, plex } = await plexSetup(t);
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await sendItems(h, key, [TRAP('intermission')]);
	await lines(h);
	await sendItems(h, key, [RC]);
	assert.deepStrictEqual(plex.calls.filter((c) => c.call === 'end'), [{ call: 'end', userId: OWNER }]);
	assert.deepStrictEqual(await lines(h), [`${E.remote} \`${SLOT}\`: Remote Control ended Intermission.`]);
	assert.strictEqual(runtime(h, key).effect, null);
	await plex.onEnd({ id: 1000000001, userId: OWNER, slot: SLOT, kind: 'intermission', where: 'plex', line: 'the Plex player plays again', how: 'done' });
	assert.deepStrictEqual(await lines(h), [], 'a resume the player confirmed keeps nothing for a later notice');
});

/** The Plex control's end notice of the Commercial Break the fake control applied (id 1000000001), as its onEnd gives one. */
const breakEnd = (h, how, line, id = 1000000001) => h.plex.onEnd({ id, userId: OWNER, slot: SLOT, kind: 'commercial_break', where: 'plex', line, how });
const PLAYS = 'the Plex player plays again';
const STAYS = 'the Plex player did not take the resume, so it stays paused';

/** A Commercial Break on the HTPC, then a Remote Control whose resume the player has not confirmed (end() answers 'retry'). */
async function retriedRemote(t, { behind = [] } = {}) {
	const { h, key, runner, plex } = await plexSetup(t);
	plex.endAnswer = 'retry';
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await sendItems(h, key, [TRAP('commercial_break')]);
	assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\` got Commercial Break from \`Watcher\`: the Plex player pauses for 30 seconds`]);
	if (behind.length) {
		plex.applyAnswer = { applied: false, reason: 'busy' };
		await sendItems(h, key, behind);
		await lines(h);
	}
	await sendItems(h, key, [RC]);
	assert.deepStrictEqual(plex.calls.filter((c) => c.call === 'end'), [{ call: 'end', userId: OWNER }]);
	assert.deepStrictEqual(await lines(h), [`${E.remote} \`${SLOT}\`: Remote Control ended Commercial Break.`]);
	return { h, key, runner, plex };
}

test('a Remote Control whose Plex resume is retried ends the trap as today; the retried end posts its own line once, another effect\'s end nothing', async (t) => {
	const { h, key, plex } = await retriedRemote(t);
	assert.deepStrictEqual([runtime(h, key).effect, row(h, key).effect, binding(h, key).rcUsed], [null, null, 1], 'ended, its Remote Control spent');
	await sendItems(h, key, [RC]);
	assert.deepStrictEqual(await lines(h), [`${E.remote} \`${SLOT}\` got a Remote Control from \`Watcher\`: it blocks the next trap.`], 'the next one goes back on hand');
	assert.deepStrictEqual([plex.calls.filter((c) => c.call === 'end').length, binding(h, key).rcUsed], [1, 1]);
	await breakEnd(h, 'done', PLAYS, 1000000002);
	assert.deepStrictEqual(await lines(h), [], 'another effect\'s end');
	await plex.onEnd({ id: 1000000001, userId: OWNER, slot: SLOT, kind: 'intermission', where: 'plex', line: PLAYS, how: 'done' });
	assert.deepStrictEqual(await lines(h), [], 'another kind\'s end');
	await breakEnd(h, 'done', PLAYS);
	assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\`: Commercial Break is over, the Plex player plays again.`]);
	await breakEnd(h, 'done', PLAYS);
	assert.deepStrictEqual(await lines(h), [], 'once');
});

test('after a Remote Control whose Plex resume is retried, the next one blocks the trap waiting behind it; a retry the player does not take says it stays paused', async (t) => {
	const { h, key } = await retriedRemote(t, { behind: [TRAP('rewind')] });
	assert.deepStrictEqual(binding(h, key).armed.map((x) => x.kind), ['rewind']);
	await sendItems(h, key, [RC]);
	assert.deepStrictEqual([await lines(h), binding(h, key).armed, binding(h, key).rcUsed], [[`${E.remote} \`${SLOT}\`: Remote Control blocked Rewind from \`Watcher\`.`], [], 2]);
	await breakEnd(h, 'paused', STAYS);
	assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\`: Commercial Break is over, the Plex player did not take the resume, so it stays paused.`]);
});

test('what the game keeps for a retried resume goes at a halt, an unlink and a new trap starting for the slot, in voice or on Plex: the retried end then posts nothing', async (t) => {
	for (const what of ['halt', 'unlink', 'new trap', 'new Plex pause']) {
		const { h, key, runner, plex } = await retriedRemote(t);
		if (what === 'halt') {
			h.game.stop();
			h.game.start({ discord: h.discord, bot: h.bot });
			await waitFor(() => row(h, key).inventoryKnown, 'the slot after the restart');
		} else if (what === 'unlink') {
			assert.strictEqual((await h.game.unlink(key, OWNER)).ok, true);
			assert.strictEqual(await linkSlot(h), key, 'linked again under its key');
		} else if (what === 'new Plex pause') {
			// The person now watches on the second HTPC; the Plex control gives each pause its own id.
			await pollAt(h, 15000, [plexRow({ offset: 615000, state: 'paused' }), plexRow({ offset: 615000, id: 'sess-2', key: '13', machine: 'htpc-2' })]);
			plex.applyAnswer = { applied: true, line: 'the Plex player pauses for 60 seconds', until: h.clock + 60000, id: 1000000002 };
			await sendItems(h, key, [TRAP('intermission')]);
			assert.deepStrictEqual([runtime(h, key).effect.kind, runtime(h, key).effect.plex], ['intermission', true], 'the new Plex pause is in force');
		} else {
			runner.where.set(OWNER, MUSIC);
			runner.answer = { applied: true, line: 'the music plays at 0.75x speed for 3 minutes', until: h.clock + 180000, id: 7 };
			await sendItems(h, key, [TRAP('slow_motion')]);
			assert.strictEqual(runtime(h, key).effect.kind, 'slow_motion', 'the runner\'s trap is in force');
		}
		await lines(h);
		await breakEnd(h, 'done', PLAYS);
		assert.deepStrictEqual(await lines(h), [], what);
		h.game.stop();
	}
});

test('a trap that starts for the slot while the Plex control reads the resume back leaves nothing kept for the retried end', async (t) => {
	const { h, key, runner, plex } = await plexSetup(t);
	let release;
	plex.end = async (userId) => {
		plex.calls.push({ call: 'end', userId: String(userId) });
		return new Promise((resolve) => { release = resolve; });
	};
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await sendItems(h, key, [TRAP('commercial_break')]);
	await lines(h);
	// Pushed by hand: sendItems waits for every trap effect, the Remote Control's held one too.
	h.server.pushItems(1, [{ item: RC, location: 998, player: 2, flags: 0 }]);
	await waitFor(() => typeof release === 'function', 'the resume');
	runner.where.set(OWNER, MUSIC);
	runner.answer = { applied: true, line: 'the music plays at 0.75x speed for 3 minutes', until: h.clock + 180000, id: 7 };
	h.server.pushItems(1, [{ item: TRAP('slow_motion'), location: 997, player: 2, flags: 0 }]);
	await waitFor(() => runtime(h, key).effect && runtime(h, key).effect.kind === 'slow_motion', 'the Slow Motion in force');
	release('retry');
	const said = await lines(h);
	assert.ok(said.includes(`${E.remote} \`${SLOT}\`: Remote Control ended Commercial Break.`), said.join(' | '));
	assert.strictEqual(runtime(h, key).effect.kind, 'slow_motion', 'the trap in force stays');
	await breakEnd(h, 'done', PLAYS);
	assert.deepStrictEqual(await lines(h), []);
});

/** A Commercial Break on the HTPC, then a Remote Control whose Plex end() waits for release(answer); a later end() answers false at once. */
async function heldRemote(t) {
	const { h, key, runner, plex } = await plexSetup(t);
	let release;
	plex.end = async (userId) => {
		plex.calls.push({ call: 'end', userId: String(userId) });
		// As the real control answers for a pause another end() is ending already: nothing ended.
		if (release) return false;
		return new Promise((resolve) => { release = resolve; });
	};
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await sendItems(h, key, [TRAP('commercial_break')]);
	await lines(h);
	const { id } = runtime(h, key).effect;
	// Pushed by hand: sendItems waits for every trap effect, the Remote Control's held one too.
	h.server.pushItems(1, [{ item: RC, location: 998, player: 2, flags: 0 }]);
	await waitFor(() => typeof release === 'function', 'the resume');
	return { h, key, runner, plex, id, release: (answer) => release(answer) };
}

/** One item pushed by hand (a trap effect may be held), then the queue. */
async function pushOne(h, key, item, location) {
	const seen = binding(h, key).itemsSeen;
	h.server.pushItems(1, [{ item, location, player: 2, flags: 0 }]);
	await waitFor(() => binding(h, key).itemsSeen === seen + 1, `item ${item}`);
	await h.game._internal.idle();
}

test('a second Remote Control while the first one\'s Plex resume is read back goes past that pause and stays on hand; the first one\'s retried end still posts its line', async (t) => {
	const { h, key, plex, id, release } = await heldRemote(t);
	await pushOne(h, key, RC, 997);
	assert.deepStrictEqual(await settledPosts(h), [`${E.remote} \`${SLOT}\` got a Remote Control from \`Watcher\`: it blocks the next trap.`], 'the second one on hand');
	assert.deepStrictEqual([plex.calls.filter((c) => c.call === 'end').length, binding(h, key).rcUsed, row(h, key).effect.kind], [1, 1, 'commercial_break'], 'one end() asked; the pause in force until the first one\'s step');
	release('retry');
	assert.deepStrictEqual(await lines(h), [`${E.remote} \`${SLOT}\`: Remote Control ended Commercial Break.`]);
	assert.deepStrictEqual([runtime(h, key).resumeRetry, row(h, key).effect], [{ kind: 'commercial_break', id }, null]);
	await breakEnd(h, 'done', PLAYS);
	assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\`: Commercial Break is over, the Plex player plays again.`]);
});

test('a trap that starts no effect after a Remote Control whose Plex resume is retried (a Rewind in voice or on the second HTPC, a book\'s Slow Motion) keeps what the game holds for the retried end, which posts its line', async (t) => {
	const BOOK = Object.freeze({ where: 'book', guildId: 'g1', channelId: 'c1' });
	for (const [where, name, words] of [
		['voice', 'Rewind', 'the music goes back 5 minutes'],
		['the second HTPC', 'Rewind', 'the Plex player goes back 5 minutes'],
		['a book', 'Slow Motion', 'the book plays at 0.75x speed for 10 minutes'],
	]) {
		const { h, key, runner, plex } = await retriedRemote(t);
		const { id } = runtime(h, key).resumeRetry;
		const paused = plexRow({ offset: 615000, state: 'paused' });
		if (where === 'the second HTPC') {
			await pollAt(h, 15000, [paused, plexRow({ offset: 615000, id: 'sess-2', key: '13', machine: 'htpc-2' })]);
		} else {
			await pollAt(h, 15000, [paused]);
			runner.where.set(OWNER, where === 'voice' ? MUSIC : BOOK);
			runner.answer = { applied: true, line: words };
			if (where === 'a book') runner.answer.restore = { kind: 'speed', workId: 'jane-austen/pride-and-prejudice', previous: 1.25, until: h.clock + 10 * MIN_MS };
		}
		await sendItems(h, key, [TRAP(name === 'Rewind' ? 'rewind' : 'slow_motion')]);
		assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\` got ${name} from \`Watcher\`: ${words}`], where);
		assert.deepStrictEqual([runner.applied.length, applies(plex)], where === 'the second HTPC' ? [0, ['commercial_break', 'rewind']] : [1, ['commercial_break']], where);
		assert.deepStrictEqual([runtime(h, key).effect, runtime(h, key).resumeRetry], [null, { kind: 'commercial_break', id }], where);
		await breakEnd(h, 'done', PLAYS);
		assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\`: Commercial Break is over, the Plex player plays again.`], where);
		h.game.stop();
	}
});

test('a Rewind in voice while the Plex control reads the resume back leaves the pause to the Remote Control\'s step, so the retried end still posts its line', async (t) => {
	const { h, key, runner, id, release } = await heldRemote(t);
	// The bot's pause holds the HTPC, and the person listens in voice too.
	await pollAt(h, 15000, [plexRow({ offset: 615000, state: 'paused' })]);
	runner.where.set(OWNER, MUSIC);
	runner.answer = { applied: true, line: 'the music goes back 5 minutes' };
	await pushOne(h, key, TRAP('rewind'), 997);
	await waitFor(() => runner.applied.length === 1 && binding(h, key).armed.length === 0, 'the Rewind\'s hit in voice');
	await h.game._internal.idle();
	assert.deepStrictEqual(await settledPosts(h), [`${E.trap} \`${SLOT}\` got Rewind from \`Watcher\`: the music goes back 5 minutes`]);
	assert.strictEqual(row(h, key).effect.kind, 'commercial_break', 'in force until the Remote Control\'s step');
	release('retry');
	assert.deepStrictEqual(await lines(h), [`${E.remote} \`${SLOT}\`: Remote Control ended Commercial Break.`]);
	assert.deepStrictEqual([runtime(h, key).effect, runtime(h, key).resumeRetry], [null, { kind: 'commercial_break', id }]);
	await breakEnd(h, 'done', PLAYS);
	assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\`: Commercial Break is over, the Plex player plays again.`]);
});

test('with no Remote Control ending it, a trap that starts no effect ends the trap in force, as before: a Rewind in voice after a pause in voice or on the HTPC', async (t) => {
	for (const where of ['voice', 'the HTPC']) {
		const { h, key, runner } = await plexSetup(t);
		runner.where.set(OWNER, MUSIC);
		if (where === 'voice') {
			runner.answer = { applied: true, line: 'the music pauses for 60 seconds', until: h.clock + 60000, id: 5 };
			await sendItems(h, key, [TRAP('intermission')]);
		} else {
			await pollAt(h, 0, [plexRow({ offset: 600000 })]);
			await sendItems(h, key, [TRAP('commercial_break')]);
			await pollAt(h, 15000, [plexRow({ offset: 615000, state: 'paused' })]);
		}
		await lines(h);
		assert.strictEqual(row(h, key).effect.kind, where === 'voice' ? 'intermission' : 'commercial_break', where);
		runner.answer = { applied: true, line: 'the music goes back 5 minutes' };
		await sendItems(h, key, [TRAP('rewind')]);
		assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\` got Rewind from \`Watcher\`: the music goes back 5 minutes`], where);
		assert.deepStrictEqual([runtime(h, key).effect, row(h, key).effect], [null, null], where);
		h.game.stop();
	}
});

/**
 * The real Plex control behind the default factory, a Commercial Break's pause in force on the HTPC.
 * Its Companion commands land on the fake PMS's rows; with state.deaf the HTPC ignores a play.
 */
async function realPause(t) {
	const trapTimers = handTimers();
	const h = await setup(t, {
		config: { apMediaPlexOwnPlayers: ['htpc-1'] },
		game: { Client: LinkClient, trapRunner: fakeRunner(), plexConfig: { homeOwnerToken: 'x' }, trapTimers },
	});
	const sent = [];
	const state = { deaf: false };
	h.pms.companion = async (cmd, { target } = {}) => {
		sent.push(cmd);
		for (const r of h.pms.sessionRows) {
			if (r.Player.machineIdentifier !== target) continue;
			if (cmd === 'pause') r.Player.state = 'paused';
			if (cmd === 'play' && !state.deaf) r.Player.state = 'playing';
		}
		return { ok: true, status: 200, code: null };
	};
	/** Fires the control's next timer of `ms` once it is armed (its reads come between). */
	const fireWhenArmed = async (ms, what) => {
		await waitFor(() => trapTimers.delays().includes(ms), what);
		trapTimers.fire(ms);
	};
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'control', 'on');
	await sendItems(h, key, [TRAP('commercial_break')]);
	await settledPosts(h);
	// Not playing() or sendItems from here: trapsIdle would wait on read-backs whose timers only the test fires.
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await pollAt(h, 15000, [plexRow({ offset: 615000 })]);
	await waitFor(() => sent.length === 1, 'the pause');
	await fireWhenArmed(3000, 'the pause\'s read-back');
	await waitFor(() => runtime(h, key).effect !== null, 'the pause in force');
	assert.deepStrictEqual(await settledPosts(h), [`${E.trap} \`${SLOT}\` got Commercial Break from \`Watcher\`: the Plex player pauses for 30 seconds`]);
	return { h, key, sent, state, fireWhenArmed };
}

test('the real Plex control behind the default factory: a Remote Control whose resume the HTPC does not take, then the retried resume\'s own line once it plays', async (t) => {
	const { h, key, sent, state, fireWhenArmed } = await realPause(t);
	const { id } = runtime(h, key).effect;
	state.deaf = true;
	h.server.pushItems(1, [{ item: RC, location: 998, player: 2, flags: 0 }]);
	await waitFor(() => sent.length === 2, 'the resume');
	await fireWhenArmed(3000, 'the resume\'s first read-back');
	await fireWhenArmed(5000, 'the resume\'s second read-back');
	await waitFor(() => runtime(h, key).effect === null, 'the Remote Control\'s step');
	assert.deepStrictEqual(await settledPosts(h), [`${E.remote} \`${SLOT}\`: Remote Control ended Commercial Break.`]);
	assert.deepStrictEqual([row(h, key).effect, h.pms.sessionRows[0].Player.state], [null, 'paused'], 'the trap reads as ended while the player stays paused');
	assert.deepStrictEqual(runtime(h, key).resumeRetry, { kind: 'commercial_break', id }, 'kept for the retried end');
	state.deaf = false;
	await fireWhenArmed(30000, 'the pause\'s own end, armed again');
	await waitFor(() => sent.length === 3, 'the retried resume');
	await fireWhenArmed(3000, 'the retried resume\'s read-back');
	await waitFor(() => runtime(h, key).resumeRetry === null, 'the retried end\'s notice');
	assert.deepStrictEqual(await settledPosts(h), [`${E.trap} \`${SLOT}\`: Commercial Break is over, the Plex player plays again.`]);
	assert.deepStrictEqual([sent, h.pms.sessionRows[0].Player.state], [['pause', 'play', 'play'], 'playing']);
});

test('the real Plex control behind the default factory: a second Remote Control during the first one\'s read-back stays on hand, and the retried resume still gets its line', async (t) => {
	const { h, key, sent, state, fireWhenArmed } = await realPause(t);
	const { id } = runtime(h, key).effect;
	state.deaf = true;
	h.server.pushItems(1, [{ item: RC, location: 998, player: 2, flags: 0 }]);
	await waitFor(() => sent.length === 2, 'the first one\'s resume');
	await pushOne(h, key, RC, 997);
	assert.deepStrictEqual(await settledPosts(h), [`${E.remote} \`${SLOT}\` got a Remote Control from \`Watcher\`: it blocks the next trap.`], 'the second one on hand');
	await fireWhenArmed(3000, 'the resume\'s first read-back');
	await fireWhenArmed(5000, 'the resume\'s second read-back');
	await waitFor(() => runtime(h, key).effect === null, 'the first one\'s step');
	assert.deepStrictEqual(await settledPosts(h), [`${E.remote} \`${SLOT}\`: Remote Control ended Commercial Break.`]);
	assert.deepStrictEqual([runtime(h, key).resumeRetry, binding(h, key).rcUsed], [{ kind: 'commercial_break', id }, 1], 'kept for the retried end; one Remote Control spent');
	state.deaf = false;
	await fireWhenArmed(30000, 'the pause\'s own end, armed again');
	await waitFor(() => sent.length === 3, 'the retried resume');
	await fireWhenArmed(3000, 'the retried resume\'s read-back');
	await waitFor(() => runtime(h, key).resumeRetry === null, 'the retried end\'s notice');
	assert.deepStrictEqual(await settledPosts(h), [`${E.trap} \`${SLOT}\`: Commercial Break is over, the Plex player plays again.`]);
	assert.deepStrictEqual(sent, ['pause', 'play', 'play']);
});

test('control turned off ends a Plex pause in force; halt stops the Plex control', async (t) => {
	const { h, key, plex } = await plexSetup(t);
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await sendItems(h, key, [TRAP('commercial_break')]);
	await h.game.setSwitch(key, 'control', 'off');
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual([plex.calls.filter((c) => c.call === 'end').length, runtime(h, key).effect], [1, null]);
	h.game.stop();
	assert.deepStrictEqual(plex.calls.slice(-1), [{ call: 'stop' }]);
});

test('the waiting line names the Plex play only with control on, and only for a trap Plex can take', async (t) => {
	const off = await plexSetup(t, { switches: [] });
	await sendItems(off.h, off.key, [TRAP('rewind')]);
	assert.deepStrictEqual(await lines(off.h), [`${E.trap} \`${SLOT}\` got Rewind from \`Watcher\`: it hits during their next listen through the bot, within 12 hours.`]);
	const on = await plexSetup(t);
	await sendItems(on.h, on.key, [TRAP('slow_motion')]);
	assert.deepStrictEqual(await lines(on.h), [`${E.trap} \`${SLOT}\` got Slow Motion from \`Watcher\`: it hits during their next listen through the bot, within 12 hours.`]);
});

test('a trap and a death leave a title on no list alone, and a list title on an account-1 player apMediaPlexOwnPlayers leaves out', async (t) => {
	const { h, key, runner, plex } = await plexSetup(t, { switches: ['control', 'stops'], sd: slotData({ death_link: true }) });
	runner.deathAnswer = { applied: false, reason: 'absent' };
	await pollAt(h, 0, [plexRow({ rk: 999999, offset: 600000 }), plexRow({ offset: 600000, id: 'sess-9', key: '19', machine: 'lounge-tv' })]);
	await pollAt(h, 15000, [plexRow({ rk: 999999, offset: 615000 }), plexRow({ offset: 615000, id: 'sess-9', key: '19', machine: 'lounge-tv' })]);
	await sendItems(h, key, [TRAP('intermission')]);
	runtime(h, key).client.emit('death', { time: h.clock / 1000, source: 'Alice', cause: '' });
	await h.game._internal.idle();
	await runtime(h, key).deathChain;
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(plex.calls.filter((c) => c.call !== 'stop'), []);
	assert.deepStrictEqual(h.game.plexSessions(key).map((s) => [s.ratingKey, s.entryKey, s.title]), [[999999, null, null], [2001, 'movie|plex://movie/5d7768b2', 'The Matrix (1999)']]);
});

test('a friend\'s binding on a seed with plex_control also_stop and no switch set never reaches the Plex control', async (t) => {
	const sd = slotData({ plex_control: 'also_stop', death_link: true });
	const { h } = await plexSetup(t, {
		sd,
		link: false,
		more: {
			room: { known: true, slots: { FriendPlex: 'Plex Media', Watcher: 'ChecksFinder' } },
			server: { slots: [{ name: 'FriendPlex', game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }], slotData: { 1: sd }, locations: { 1: ALL_LOCATIONS }, startInventory: { 1: START } },
		},
	});
	await h.game.linkAccount(FRIEND, { accountId: 7, name: 'Friend', by: OWNER });
	await h.game.grantConsent(FRIEND);
	const key = await linkSlot(h, { user: FRIEND, slot: 'FriendPlex' });
	assert.deepStrictEqual(h.game.switches(key).rows.filter((r) => r.name === 'control' || r.name === 'stops').map(({ on, from }) => [on, from]), [[false, 'default'], [false, 'default']]);
	const friendRows = (offset) => [plexRow({ user: { id: '7', title: 'Friend' }, offset, machine: 'friend-htpc' })];
	await playing(h, friendRows);
	await sendItems(h, key, [TRAP('commercial_break'), TRAP('rights_expired')]);
	runtime(h, key).client.emit('death', { time: h.clock / 1000, source: 'Alice', cause: '' });
	await h.game._internal.idle();
	await runtime(h, key).deathChain;
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(h.plex.calls, []);
	assert.strictEqual(h.game.plexSessions(key)[0].entryKey, 'movie|plex://movie/5d7768b2', 'the friend\'s session is theirs, on their list');
});

test('voice traps off with control on: no trap reaches the Plex control, and the switch view says why', async (t) => {
	const { h, key, plex } = await plexSetup(t, { config: { apMediaVoiceTraps: false } });
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await sendItems(h, key, [TRAP('commercial_break'), TRAP('rewind')]);
	assert.deepStrictEqual(plex.calls, []);
	const control = h.game.switches(key).rows.find((r) => r.name === 'control');
	assert.ok(control.help.endsWith('Voice traps are off on this server, so no trap reaches your Plex player for now.'), control.help);
	assert.strictEqual(control.on, true);
});

test('the real Plex control behind the default factory: a halt while a pause is read back lifts it and keeps the trap armed', async (t) => {
	const trapTimers = handTimers();
	const h = await setup(t, {
		config: { apMediaPlexOwnPlayers: ['htpc-1'] },
		game: { Client: LinkClient, trapRunner: fakeRunner(), plexConfig: { homeOwnerToken: 'x' }, trapTimers },
	});
	const sent = [];
	h.pms.companion = async (cmd, { target } = {}) => {
		sent.push(cmd);
		for (const r of h.pms.sessionRows) {
			if (r.Player.machineIdentifier !== target) continue;
			if (cmd === 'pause') r.Player.state = 'paused';
			if (cmd === 'play') r.Player.state = 'playing';
		}
		return { ok: true, status: 200, code: null };
	};
	const key = await linkSlot(h);
	await h.game.setSwitch(key, 'control', 'on');
	await settledPosts(h);
	await sendItems(h, key, [TRAP('commercial_break')]);
	// Not playing(): trapsIdle would wait on the read-back, whose timer only the test fires.
	await pollAt(h, 0, [plexRow({ offset: 600000 })]);
	await pollAt(h, 15000, [plexRow({ offset: 615000 })]);
	await waitFor(() => sent.length === 1, 'the pause');
	h.game.stop();
	trapTimers.fire(3000);
	await waitFor(() => sent.length === 2, 'the play that lifts it');
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(sent, ['pause', 'play']);
	assert.deepStrictEqual(binding(h, key).armed.map((x) => x.kind), ['commercial_break'], 'it hits at the next play after the restart');
	assert.deepStrictEqual(h.events.filter((e) => e.kind === 'apmedia-trap' && e.outcome !== 'armed'), [], 'nothing fizzled');
	assert.deepStrictEqual(h.events.filter((e) => e.kind === 'apmedia-plex').map((e) => [e.action, e.outcome]), [['commercial_break', 'busy']]);
});

/** Whether a promise has settled after the microtasks and one turn of the event loop. */
async function settledYet(promise) {
	let settled = false;
	promise.then(() => { settled = true; }, () => { settled = true; });
	await new Promise((resolve) => setImmediate(resolve));
	return settled;
}

test('stop() settles once the Plex control\'s own stop has, at once with no control made, and never rejects', async (t) => {
	const slow = fakePlexControl();
	let release;
	slow.stop = () => {
		slow.calls.push({ call: 'stop' });
		return new Promise((resolve) => { release = resolve; });
	};
	const a = await setup(t, { game: { Client: LinkClient, trapRunner: fakeRunner(), plexControl: slow, plexConfig: { homeOwnerToken: 'x' }, trapTimers: handTimers() } });
	const done = a.game.stop();
	assert.ok(done instanceof Promise);
	assert.deepStrictEqual([slow.calls, await settledYet(done)], [[{ call: 'stop' }], false]);
	release();
	assert.strictEqual(await done, undefined);
	assert.strictEqual(await settledYet(a.game.stop()), true, 'stopped already');

	let made = 0;
	const b = await setup(t, { game: { Client: LinkClient, trapRunner: fakeRunner(), plexControl: () => { made += 1; return slow; }, plexConfig: { homeOwnerToken: 'x' }, trapTimers: handTimers() } });
	assert.deepStrictEqual([await settledYet(b.game.stop()), made], [true, 0], 'no control made');

	const broken = fakePlexControl();
	broken.stop = () => Promise.reject(new Error('the play failed'));
	const c = await setup(t, { game: { Client: LinkClient, trapRunner: fakeRunner(), plexControl: broken, plexConfig: { homeOwnerToken: 'x' }, trapTimers: handTimers() } });
	assert.strictEqual(await c.game.stop(), undefined);
	assert.ok(c.logger.lines.some((l) => l.level === 'warn' && l.text.includes('did not stop cleanly')), 'the bot log says so');
});
