// TrapLink both ways (spec 07-wave4.md 7.2, decision D31).
//
// Out: one of the slot's own traps that fires (a hold taking hold at arrival, a playback trap the
// runner or the Plex player applied) goes out under its common name, one per slot a minute and one
// per batch. In: another game's trap comes in as Buffering (held at arrival, as an item Buffering) or
// as a playback trap (armed as an item trap is, three linked ones at most), one per slot every 5
// minutes; a Remote Control on hand blocks one that would arm or take hold. A linked trap never goes
// back out. The room's source and trap name are cut between characters (100 and 60) and put on one
// line as they come in, and the store keeps them so.
//
// Harness: test/helpers/apMediaHarness.js with the LinkClient stand-in (sendTrapLink recorded; a test
// emits 'traplink' on it as the client does for a Bounced), the recording fakeRunner and hand trap
// timers; one case runs the real client against the fake room's bounce(). Emoji are built from code
// points and the surrogate pattern from escapes made at run time, so the file stays ASCII.

const test = require('node:test');
const assert = require('node:assert');
const H = require('./helpers/apMediaHarness.js');
const links = require('../helpers/apMediaLinks.js');

const { contracts, setup, linkSlot, settledPosts, slotData, runtime, handTimers, waitFor, historyEvent, LinkClient, fakeRunner, SLOT, OWNER, ALL_LOCATIONS, START, HALLOWEEN, MIN_MS } = H;

const TRAP = (key) => contracts.TRAPS[key].id;
const RC = contracts.IDS.remoteControl;
const E = { trap: String.fromCodePoint(0x1f3ac), buffering: String.fromCharCode(0x23f3), remote: String.fromCodePoint(0x1f4fa) };
const ICE = String.fromCodePoint(0x1f9ca);
const U = (hex) => `${String.fromCharCode(92)}u${hex}`;
// Half of a surrogate pair with no other half beside it.
const LONE = new RegExp(`[${U('d800')}-${U('dbff')}](?![${U('dc00')}-${U('dfff')}])|(?<![${U('d800')}-${U('dbff')}])[${U('dc00')}-${U('dfff')}]`);
const LINKED = { trap_link: true };
const HALLOWEEN_RK = 2002;
const MUSIC = Object.freeze({ where: 'music', guildId: 'g1', channelId: 'c1' });
const linkEvents = (h) => h.events.filter((e) => e.kind === 'apmedia-traplink');
const ins = (h) => linkEvents(h).filter((e) => e.direction === 'in').map((e) => [e.trap, e.outcome]);
const outs = (h) => linkEvents(h).filter((e) => e.direction === 'out').map((e) => [e.trap, e.name, e.outcome]);
const binding = (h, key) => h.store.bindings.get(key);
const bounced = (h, key) => runtime(h, key).client.trapLinksSent;
const stampOf = (ms) => `<t:${Math.floor(ms / 1000)}:t>`;

async function linkSetup(t, { sd = slotData(LINKED), config = {}, start = START } = {}) {
	const runner = fakeRunner();
	const trapTimers = handTimers();
	const h = await setup(t, { sd, start, config, game: { Client: LinkClient, trapRunner: runner, trapTimers, plexConfig: {} } });
	h.runner = runner;
	h.trapTimers = trapTimers;
	const key = await linkSlot(h);
	await settledPosts(h);
	return { h, key };
}

/** A Bounced TrapLink on this slot's client, then everything it started. */
async function linked(h, key, trapName, source = 'Alice') {
	runtime(h, key).client.emit('traplink', { time: h.clock / 1000, source, trapName });
	await h.game._internal.trapsIdle();
}

async function lines(h) {
	await h.game._internal.trapsIdle();
	return (await settledPosts(h)).flatMap((p) => p.split('\n'));
}

async function sendItems(h, key, ids) {
	const before = binding(h, key).itemsSeen;
	h.server.pushItems(1, ids.map((item) => ({ item, location: 999, player: 2, flags: 0 })));
	await waitFor(() => binding(h, key).itemsSeen === before + ids.length, `${ids.length} items`);
	await h.game._internal.trapsIdle();
}

test('a linked Stun Trap arms an Intermission that keeps linked and link through the store, and its waiting line names both', async (t) => {
	const { h, key } = await linkSetup(t);
	await linked(h, key, 'Stun Trap');
	assert.deepStrictEqual(binding(h, key).armed.map(({ kind, from, linked: l, link }) => ({ kind, from, linked: l, link })), [{ kind: 'intermission', from: 'Alice', linked: true, link: 'Stun Trap' }]);
	assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\` got Intermission from \`Alice\` through TrapLink (Stun Trap): it hits during their next listen through the bot, within 12 hours.`]);
	assert.deepStrictEqual(ins(h), [['intermission', 'armed']]);
	const copy = H.createApMediaStore({ now: () => h.clock });
	copy.bindings.put(binding(h, key));
	assert.deepStrictEqual(copy.bindings.get(key).armed.map(({ linked: l, link }) => [l, link]), [[true, 'Stun Trap']]);
});

test('a second linked trap within 5 minutes is dropped with no line, and a fourth while three wait', async (t) => {
	const { h, key } = await linkSetup(t);
	await linked(h, key, 'Stun Trap');
	h.clock += 5 * MIN_MS - 1;
	await linked(h, key, 'Slow Trap', 'Bob');
	await lines(h);
	assert.deepStrictEqual(ins(h), [['intermission', 'armed'], ['slow_motion', 'gap']]);
	for (const name of ['Slow Trap', 'Teleport Trap']) {
		h.clock += 5 * MIN_MS;
		await linked(h, key, name, 'Bob');
	}
	assert.strictEqual(binding(h, key).armed.length, 3);
	await lines(h);
	h.clock += 5 * MIN_MS;
	await linked(h, key, 'Confusion Trap', 'Carol');
	assert.deepStrictEqual([binding(h, key).armed.length, ins(h).slice(-1), await lines(h)], [3, [['shuffle_mode', 'full']], []]);
});

test('a Remote Control blocks a linked trap, and one within 5 minutes of the block is dropped', async (t) => {
	const { h, key } = await linkSetup(t);
	await sendItems(h, key, [RC]);
	await lines(h);
	await linked(h, key, 'Stun Trap');
	assert.deepStrictEqual(await lines(h), [`${E.remote} \`${SLOT}\`: Remote Control blocked Intermission from \`Alice\` (TrapLink).`]);
	assert.deepStrictEqual([binding(h, key).rcUsed, binding(h, key).armed], [1, []]);
	h.clock += MIN_MS;
	await linked(h, key, 'Slow Trap', 'Bob');
	assert.deepStrictEqual(ins(h), [['intermission', 'blocked'], ['slow_motion', 'gap']]);
});

test('voice traps off drop a linked playback trap before a Remote Control is spent, and the gap does not start', async (t) => {
	const { h, key } = await linkSetup(t, { config: { apMediaVoiceTraps: false } });
	await sendItems(h, key, [RC]);
	await lines(h);
	await linked(h, key, 'Stun Trap');
	assert.deepStrictEqual([binding(h, key).rcUsed, binding(h, key).armed, await lines(h)], [0, [], []]);
	h.clock += MIN_MS;
	await linked(h, key, 'Freeze Trap', 'Bob');
	assert.deepStrictEqual(ins(h), [['intermission', 'voice'], ['buffering', 'blocked']], 'a minute later the gap refuses nothing');
});

test('a linked trap that hits is never bounced out; an item Rewind bounces Teleport Trap only once applied', async (t) => {
	const { h, key } = await linkSetup(t);
	h.runner.where.set(OWNER, MUSIC);
	await linked(h, key, 'Stun Trap');
	assert.deepStrictEqual([h.runner.applied.map((a) => a.kind), bounced(h, key)], [['intermission'], []]);
	assert.deepStrictEqual(await lines(h), [`${E.trap} \`${SLOT}\` got Intermission from \`Alice\` through TrapLink (Stun Trap): the music pauses for 60 seconds, or until someone resumes it`]);
	h.runner.answer = { applied: false, reason: 'busy' };
	await sendItems(h, key, [TRAP('rewind')]);
	assert.deepStrictEqual(bounced(h, key), []);
	h.runner.answer = { applied: true, line: 'this track starts over' };
	h.clock += 2 * MIN_MS;
	h.trapTimers.fire(60000);
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(bounced(h, key), ['Teleport Trap']);
	assert.deepStrictEqual(outs(h), [['rewind', 'Teleport Trap', 'sent']]);
});

test('an item Rights Expired that takes hold bounces Paralyze Trap once; three Buffering in one batch bounce one Freeze Trap', async (t) => {
	const { h, key } = await linkSetup(t);
	await sendItems(h, key, [TRAP('rights_expired')]);
	assert.deepStrictEqual(bounced(h, key), ['Paralyze Trap']);
	h.clock += MIN_MS;
	await sendItems(h, key, [TRAP('buffering'), TRAP('buffering'), TRAP('buffering')]);
	assert.deepStrictEqual(bounced(h, key), ['Paralyze Trap', 'Freeze Trap']);
	assert.deepStrictEqual(outs(h), [['rights_expired', 'Paralyze Trap', 'sent'], ['buffering', 'Freeze Trap', 'sent'], ['buffering', 'Freeze Trap', 'linkgap']]);
	await sendItems(h, key, [TRAP('rights_expired')]);
	assert.deepStrictEqual(outs(h).slice(-1), [['rights_expired', 'Paralyze Trap', 'linkgap']], 'one a minute');
});

test('nothing bounces with TrapLink off, and nothing comes in', async (t) => {
	const { h, key } = await linkSetup(t, { sd: slotData() });
	await sendItems(h, key, [TRAP('rights_expired'), TRAP('buffering')]);
	await linked(h, key, 'Stun Trap');
	assert.deepStrictEqual([bounced(h, key), outs(h), ins(h), binding(h, key).armed], [[], [], [['intermission', 'switch']], []]);
});

test('a linked Freeze Trap holds the next credit 15 minutes, with its line, until Buffering is over', async (t) => {
	const { h, key } = await linkSetup(t);
	await linked(h, key, 'Freeze Trap');
	const b = binding(h, key);
	assert.deepStrictEqual([b.armed, b.holdMs, b.holdUntil], [[], 15 * MIN_MS, null]);
	assert.deepStrictEqual(await lines(h), [`${E.buffering} \`${SLOT}\` got Buffering from \`Alice\` through TrapLink (Freeze Trap): the checks of its next credit wait 15 minutes.`]);
	assert.deepStrictEqual(ins(h), [['buffering', 'held']]);
	assert.deepStrictEqual(bounced(h, key), [], 'a linked Buffering is never bounced back out');
	const copy = H.createApMediaStore({ now: () => h.clock });
	copy.bindings.put(binding(h, key));
	assert.strictEqual(copy.bindings.get(key).holdMs, 15 * MIN_MS);
	await h.game._internal.handleEvent(historyEvent(HALLOWEEN_RK, { at: h.clock }));
	assert.strictEqual(binding(h, key).holdUntil, h.clock + 15 * MIN_MS);
	assert.ok(HALLOWEEN.ids.every((id) => binding(h, key).held.includes(id)));
	await lines(h);
	h.clock += 15 * MIN_MS;
	h.trapTimers.fire(15 * MIN_MS);
	await h.game._internal.trapsIdle();
	assert.deepStrictEqual(await lines(h), [`${E.buffering} \`${SLOT}\`: Buffering is over, ${HALLOWEEN.ids.length} checks sent.`]);
});

test('a linked Freeze Trap while a hold is in force moves it 15 minutes on, up to an hour from now', async (t) => {
	const { h, key } = await linkSetup(t);
	h.store.bindings.patch(key, { holdUntil: h.clock + 50 * MIN_MS });
	await linked(h, key, 'Freeze Trap');
	assert.strictEqual(binding(h, key).holdUntil, h.clock + 60 * MIN_MS);
	assert.deepStrictEqual(await lines(h), [`${E.buffering} \`${SLOT}\` got Buffering from \`Alice\` through TrapLink (Freeze Trap): its checks wait until ${stampOf(h.clock + 60 * MIN_MS)}.`]);
});

test('a linked Buffering takes hold with voice traps off, with three linked traps waiting and with 20 traps armed', async (t) => {
	const voice = await linkSetup(t, { config: { apMediaVoiceTraps: false } });
	await linked(voice.h, voice.key, 'Freeze Trap');
	assert.strictEqual(binding(voice.h, voice.key).holdMs, 15 * MIN_MS);
	const three = await linkSetup(t);
	const armed = (n, l) => Array.from({ length: n }, (_, i) => ({ kind: 'rewind', at: three.h.clock - i, from: 'Bob', told: true, ...(l ? { linked: true, link: 'Teleport Trap' } : {}) }));
	three.h.store.bindings.patch(three.key, { armed: armed(3, true) });
	await linked(three.h, three.key, 'Frozen Trap');
	assert.strictEqual(binding(three.h, three.key).holdMs, 15 * MIN_MS);
	const full = await linkSetup(t);
	full.h.store.bindings.patch(full.key, { armed: Array.from({ length: 20 }, (_, i) => ({ kind: 'rewind', at: full.h.clock - i, from: 'Bob', told: true })) });
	await linked(full.h, full.key, 'Ice Trap');
	assert.strictEqual(binding(full.h, full.key).holdMs, 15 * MIN_MS);
});

test('a linked Buffering is dropped with no line with traps off, TrapLink off, an undecided slot, a duplicate link or a stale slot', async (t) => {
	const cases = [
		['traps off', { config: { apMediaTraps: false } }, null, 'off'],
		['TrapLink off', { sd: slotData() }, null, 'switch'],
		['undecided', {}, (h, key) => { runtime(h, key).adopt = true; }, 'undecided'],
		['duplicate', {}, (h, key) => h.store.bindings.patch(key, { state: 'refused', stateDetail: { reason: 'duplicate', errors: ['watch #1'], at: h.clock } }), 'duplicate'],
		['stale', {}, (h, key) => h.store.bindings.patch(key, { state: 'stale', stateDetail: { reason: 'seed', at: h.clock } }), 'uncredited'],
	];
	for (const [name, options, before, outcome] of cases) {
		const { h, key } = await linkSetup(t, options);
		if (before) before(h, key);
		await linked(h, key, 'Freeze Trap');
		assert.deepStrictEqual([binding(h, key).holdMs, await lines(h), ins(h)], [0, [], [['buffering', outcome]]], name);
	}
});

test('the 5-minute gap holds between a linked Buffering and a linked playback trap either way', async (t) => {
	const { h, key } = await linkSetup(t);
	await linked(h, key, 'Freeze Trap');
	h.clock += 4 * MIN_MS;
	await linked(h, key, 'Stun Trap', 'Bob');
	h.clock += 2 * MIN_MS;
	await linked(h, key, 'Stun Trap', 'Carol');
	h.clock += 4 * MIN_MS;
	await linked(h, key, 'Freeze Trap', 'Dan');
	assert.deepStrictEqual(ins(h), [['buffering', 'held'], ['intermission', 'gap'], ['intermission', 'armed'], ['buffering', 'gap']]);
	assert.strictEqual(binding(h, key).holdMs, 15 * MIN_MS);
});

test('a Remote Control on hand blocks a linked Buffering, marked TrapLink, and spends one', async (t) => {
	const { h, key } = await linkSetup(t);
	await sendItems(h, key, [RC]);
	await lines(h);
	await linked(h, key, 'Freeze Trap');
	assert.deepStrictEqual([binding(h, key).holdMs, binding(h, key).rcUsed], [0, 1]);
	assert.deepStrictEqual(await lines(h), [`${E.remote} \`${SLOT}\`: Remote Control blocked Buffering from \`Alice\` (TrapLink).`]);
});

test('two of the owner\'s slots in one room: one Stun Trap arms once and the other records seen; one Freeze Trap holds both', async (t) => {
	const runner = fakeRunner();
	const h = await setup(t, {
		sd: slotData(LINKED),
		room: { known: true, slots: { [SLOT]: 'Plex Media', ZackTwo: 'Plex Media', Watcher: 'ChecksFinder' } },
		server: {
			slots: [{ name: SLOT, game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }, { name: 'ZackTwo', game: 'Plex Media' }],
			slotData: { 1: slotData(LINKED), 3: slotData(LINKED) },
			locations: { 1: ALL_LOCATIONS, 3: ALL_LOCATIONS },
			startInventory: { 1: START, 3: START },
		},
		game: { Client: LinkClient, trapRunner: runner, trapTimers: handTimers(), plexConfig: {} },
	});
	const one = await linkSlot(h);
	const res = await h.game.link({ watchId: 0, slot: 'ZackTwo', userId: OWNER, by: OWNER });
	assert.ok(res.ok, res.message);
	const two = res.binding.key;
	await waitFor(() => h.game.status(two).bindings[0].inventoryKnown, 'ZackTwo\'s inventory');
	await h.game._internal.idle();
	const both = async (trapName) => {
		const packet = { time: h.clock / 1000, source: 'Alice', trapName };
		for (const key of [one, two]) runtime(h, key).client.emit('traplink', packet);
		await h.game._internal.trapsIdle();
	};
	await both('Stun Trap');
	assert.deepStrictEqual([binding(h, one).armed.length, binding(h, two).armed.length], [1, 0]);
	assert.deepStrictEqual(linkEvents(h).map((e) => [e.slot, e.outcome]), [[SLOT, 'armed'], ['ZackTwo', 'seen']]);
	h.clock += 5 * MIN_MS;
	await both('Freeze Trap');
	assert.deepStrictEqual([binding(h, one).holdMs, binding(h, two).holdMs], [15 * MIN_MS, 15 * MIN_MS]);
});

// --- the room's text ---------------------------------------------------------------------

test('a name whose 60th character is an emoji keeps it whole in the stored link, the record and the line (the real client and room)', async (t) => {
	const runner = fakeRunner();
	const h = await setup(t, { sd: slotData(LINKED), game: { trapRunner: runner, trapTimers: handTimers(), plexConfig: {} } });
	const key = await linkSlot(h);
	await waitFor(() => (h.server.tagsOf(1)[0] || []).includes('TrapLink'), 'TrapLink in the room\'s tags for the slot');
	await settledPosts(h);
	const kept = `${'a'.repeat(59)}${ICE}`;
	assert.strictEqual(h.server.bounce({ tags: ['TrapLink'], data: { time: Date.now() / 1000, source: 'Alice', trap_name: `${kept} Trap` } }), 1);
	await waitFor(() => linkEvents(h).length === 1, 'the trap in');
	const [rec] = linkEvents(h);
	const posted = await lines(h);
	const [armed] = binding(h, key).armed;
	assert.deepStrictEqual([armed.link, rec.name, rec.trap, rec.outcome], [kept, kept, 'commercial_break', 'armed']);
	assert.deepStrictEqual(posted, [`${E.trap} \`${SLOT}\` got Commercial Break from \`Alice\` through TrapLink (${kept}): it hits during their next listen through the bot, within 12 hours.`]);
	for (const text of [armed.link, rec.name, ...posted]) assert.doesNotMatch(text, LONE);
});

test('a name holding a newline and "# " posts on one line, and the stored link and the record keep that line', async (t) => {
	const { h, key } = await linkSetup(t);
	await linked(h, key, 'Stun\n# EVERYONE LOOK\n> ');
	const flat = 'Stun # EVERYONE LOOK >';
	assert.deepStrictEqual([binding(h, key).armed[0].link, linkEvents(h)[0].name], [flat, flat]);
	assert.deepStrictEqual(await settledPosts(h), [`${E.trap} \`${SLOT}\` got Commercial Break from \`Alice\` through TrapLink (${flat}): it hits during their next listen through the bot, within 12 hours.`]);
});

test('a long source holding a backtick and a newline is cut to 100 characters on one line in the lines, the records and the stored trap', async (t) => {
	const { h, key } = await linkSetup(t);
	const source = `Al\`ice\n# loud ${'B'.repeat(300)}`;
	const shown = links.plainText(source, 100);
	await linked(h, key, 'Stun Trap', source);
	h.clock += 5 * MIN_MS;
	await linked(h, key, 'Freeze Trap', source);
	const from = shown.replace(/`/g, '\'');
	assert.deepStrictEqual(await lines(h), [
		`${E.trap} \`${SLOT}\` got Intermission from \`${from}\` through TrapLink (Stun Trap): it hits during their next listen through the bot, within 12 hours.`,
		`${E.buffering} \`${SLOT}\` got Buffering from \`${from}\` through TrapLink (Freeze Trap): the checks of its next credit wait 15 minutes.`,
	]);
	assert.deepStrictEqual([binding(h, key).armed[0].from, ...linkEvents(h).map((e) => e.from)], [shown, shown, shown]);
	const copy = H.createApMediaStore({ now: () => h.clock });
	copy.bindings.put(binding(h, key));
	assert.strictEqual(copy.bindings.get(key).armed[0].from, shown, 'kept whole through the store');
});
