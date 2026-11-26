// commands/apmedia.js in front of the real helpers/apMediaGame.js, which trusts its caller: every
// permission check is the command's, so this file proves them against the game's own data.
//
// What has to hold: a self-link needs the !ap claim, never past one somebody else holds, and lands
// in the room's spelling; a player reaches no slot but their own, typed by name or by key, while the
// owner reaches anyone's where the spec lets them, and unlinks a slot holding nothing at once;
// snackbar, ff, redeem and check reach a slot named in two words only when
// slot= quotes it, a lone slot= may come first, a slot named like a Snack Bar item is that slot,
// and "remote" before one of your slot names buys for that slot; the list reads the real slot index
// (groups, the item that opens a locked title, the hint marker and the Hinted block, a part's
// songs) and pages it; a
// manual check finds titles exactly, asks on a tie, suggests on a typo, asks about a title named
// only in part, reads a whole title ending "at 1600" as that title, and banks while the inventory
// is unknown; one of a playlist part's songs names the part in full in check, ff and redeem exactly
// where the game finds the part by it, and the title choices show a part's songs and find it by
// them; the Accept button grants exactly the account the owner linked, to that friend only, and a
// newer link or seven days turns an old button stale; the YAML reads the account of the person the
// list is for, and a friend's list sent to the owner says the options they typed. With the slot in
// a room: Accept and Decline pressed back to back end on whichever answer the game reached first,
// and the friend's Plex history is read only after an Accept that stands; the owner's unlink of a
// friend's slot names the friend whose next link picks the kept progress up, and the friend's own
// keeps its texts; a refusal no retry can fix gets no retry in the unlink question; and a relink
// after a keep counts the Plex history another slot read meanwhile. Wave 3 (the merge gate): a title
// another player's collect checked reads collected in the slash list and status; with waiting on,
// only the slot's own player sees its marks; and the owner gives up a friend's slot through the real
// buttons, one title a tick, until Stop leaving, while the friend is refused. A Buffering that waits
// for the slot's next check is named in the question, in Give it up's reply and in the status line,
// and the first title reaches the room at the time the reply gives; one open title waiting for its
// rights reads in the singular in all three.
//
// Harness: the real command module through the slash()/prefix() fakes of test/bookCommand.test.js;
// the real game (createGame), never started, over the real apMediaStore in memory
// (createApMediaStore under the test runner with no env var) with
// test/fixtures/apmedia/slot_data_mixed.json, or a copy with The Matrix renamed, in its slot_data
// cache; a fake monitor with the archipelagoMonitor accessors the command and the game read; a fake
// PMS account list; a recording YAML builder; the real helpers/apMediaButtons.js pointed at the same
// game and a hand-set clock. The tests with the slot in a room use test/helpers/apMediaHarness.js
// instead: its game started, the real client in its stand-in room, its fake PMS and monitor (given
// the monitor's claimSlot and releaseSlot here), behind the same command and buttons.

const test = require('node:test');
const assert = require('node:assert');

const config = require('../config/config.js');
const slashRegistry = require('../helpers/slashRegistry.js');
const { adaptInteraction } = require('../helpers/interactionAdapter.js');
const { createGame } = require('../helpers/apMediaGame.js');
const { createApMediaStore } = require('../helpers/apMediaStore.js');
const buttons = require('../helpers/apMediaButtons.js');
const apmedia = require('../commands/apmedia.js');
const H = require('./helpers/apMediaHarness.js');
const { creatorYaml } = require('./fixtures/apmedia/creatorYaml.js');
const FIXTURE = require('./fixtures/apmedia/slot_data_mixed.json');

const OWNER = '100000000000000009';
const ANA = '100000000000000001';
const BEN = '100000000000000002';
const G = '200000000000000001';
const CH = '400000000000000001';
const SEED = 'Seed_PLEX';
const T0 = 1791500000000;
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const EPHEMERAL = 64;
const MATRIX_WATCH = FIXTURE.entries.find((e) => e.t === 'The Matrix').w;

const saved = { apMediaEnabled: config.apMediaEnabled, archipelagoEnabled: config.archipelagoEnabled, ownerId: config.ownerId, apMediaSendToOwner: config.apMediaSendToOwner };
const restores = [];

function clearButtons() {
	for (const held of [buttons._lists, buttons._questions, buttons._files, buttons._sends, buttons._leaves]) held.clear();
}

test.beforeEach(() => {
	config.apMediaEnabled = true;
	config.archipelagoEnabled = true;
	config.ownerId = OWNER;
	config.apMediaSendToOwner = true;
	clearButtons();
});
test.afterEach(() => {
	Object.assign(config, saved);
	while (restores.length) restores.pop()();
	clearButtons();
});

function person(id, name) {
	const sent = [];
	return { id, username: name, sent, async send(p) { sent.push(p); return {}; } };
}

function reply(p) {
	return { payload: p, async edit() { return this; } };
}

function slashCall(who, sub, values = {}) {
	const calls = [];
	const interaction = {
		calls,
		commandName: 'apmedia',
		user: who,
		member: { id: who.id, user: who },
		guild: { id: G },
		guildId: G,
		client: {},
		channel: { id: CH, name: 'media', async send(p) { calls.push(['channel.send', p]); return reply(p); } },
		options: {
			data: [],
			getSubcommand: () => sub,
			get: (name) => (values[name] === undefined || (values[name] && values[name].id) ? null : { name, value: values[name] }),
			getUser: (name) => (values[name] && values[name].id && !values[name].url ? values[name] : null),
			getAttachment: (name) => (values[name] && values[name].url ? values[name] : null)
		},
		async editReply(p) { calls.push(['editReply', p]); return reply(p); },
		async followUp(p) { calls.push(['followUp', p]); return reply(p); }
	};
	const query = slashRegistry.buildQueryString(interaction, apmedia.command.slash);
	return { interaction, query, message: adaptInteraction(interaction, query) };
}

async function slash(who, sub, values) {
	const s = slashCall(who, sub, values);
	await apmedia.command.process({ config: { commandPrefix: '!' } }, null, s.message, s.query);
	const hit = s.interaction.calls.find((c) => c[0] === 'editReply');
	assert.ok(hit, `a reply to ${sub}`);
	return hit[1];
}

async function prefix(who, query) {
	const calls = [];
	const message = {
		author: who,
		member: { id: who.id, user: who },
		guild: { id: G },
		content: `!apmedia ${query}`,
		mentions: { users: { first: () => undefined, get: () => undefined } },
		channel: { id: CH, name: 'media', async send(p) { calls.push(['send', p]); return reply(p); }, async sendTyping() {} },
		async reply(p) { calls.push(['reply', p]); return reply(p); }
	};
	await apmedia.command.process({ config: { commandPrefix: '!' } }, null, message, query);
	return calls[0][1];
}

/**
 * A click on one of the bot's buttons. With held, its deferUpdate waits for release(), as a click
 * waits on Discord's answer, and `deferred` settles once the click has got that far. `edits` collects
 * the edits of a message two clicks share, in order.
 */
function press(customId, userId, { content = '', held = false, edits = null } = {}) {
	const calls = [];
	let open = () => {};
	let reached = () => {};
	const gate = held ? new Promise((resolve) => { open = resolve; }) : null;
	const deferred = new Promise((resolve) => { reached = resolve; });
	return {
		calls,
		customId,
		user: { id: userId },
		message: { content },
		deferred,
		release: () => open(),
		async reply(p) { calls.push(['reply', p]); },
		async update(p) {
			calls.push(['update', p]);
			if (edits) edits.push(p.content);
		},
		async deferUpdate() {
			calls.push(['deferUpdate']);
			reached();
			if (gate) await gate;
		},
		async editReply(p) {
			calls.push(['editReply', p]);
			if (edits) edits.push(p.content);
		},
		async followUp(p) { calls.push(['followUp', p]); }
	};
}

/** A file attached to a command, as Discord hands it over. */
function attachment(name, text) {
	return {
		id: '300000000000000001',
		name,
		url: `https://cdn.discordapp.com/attachments/${CH}/300000000000000001/${encodeURIComponent(name)}?ex=1&is=2&hm=3`,
		size: Buffer.byteLength(text, 'utf8'),
		contentType: 'application/x-yaml; charset=utf-8'
	};
}

function quietLogger() {
	const lines = [];
	const at = (level) => (...args) => lines.push({ level, text: args.map(String).join(' ') });
	return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

function fakeMonitor() {
	const mon = {
		claims: [],
		hints: [],
		room: { ZackPlex: 'Plex Media', BenPlex: 'Plex Media', Watcher: 'ChecksFinder' },
		getWatch: (id) => (Number(id) === 0 ? { id: 0, channelId: CH, password: null, target: { host: 'localhost', port: 38281 } } : null),
		listWatches: () => [{ watch: { id: 0, label: 'localhost', slot: 'Watcher', channelId: CH } }],
		describeSlot(watchId, name) {
			if (Number(watchId) !== 0) return null;
			const names = Object.keys(mon.room);
			const canonical = names.find((n) => n.toLowerCase() === String(name).trim().toLowerCase()) || null;
			return { known: true, canonical, slotId: canonical ? names.indexOf(canonical) + 1 : null, game: canonical ? mon.room[canonical] : null };
		},
		onWatchChange: () => () => {},
		listHints: (id) => (Number(id) === 0 ? mon.hints : null),
		listClaims: (id) => (Number(id) === 0 ? mon.claims.map((c) => ({ watchId: 0, pings: 'progression', ...c })) : null)
	};
	return mon;
}

function recordingBuilder() {
	const calls = [];
	return {
		calls,
		async build(params) {
			calls.push(params);
			return { yaml: 'name: "x"\n', fileName: 'x.yaml', summary: { counts: { movie: 1 }, entries: 1, locations: 2, hours: 2, startOpen: 1, goalCount: 1, hoursToGoal: 2, warnings: [], misses: [] } };
		},
		cachedPlaylists: () => [],
		async playlists() { return []; }
	};
}

function setup() {
	const h = { clock: T0, monitor: fakeMonitor(), logger: quietLogger(), builder: recordingBuilder() };
	h.store = createApMediaStore({ now: () => h.clock });
	h.pms = { async accounts() { return [{ id: 1, name: 'Owner' }, { id: 7, name: 'Friend' }, { id: 8, name: 'Other' }]; } };
	h.game = createGame({ store: h.store, monitor: h.monitor, config, pms: h.pms, logger: h.logger, commandLog: { recordEvent() {} }, now: () => h.clock });
	restores.push(apmedia._internal.use({ game: h.game, monitor: h.monitor, builder: h.builder }));
	restores.push(buttons._use({ game: h.game, now: () => h.clock }));
	return h;
}

/** A binding as the game makes it, with the fixture's list (or another) in its slot_data cache. */
function bind(h, slot, userId, { seed = true, slotData = FIXTURE } = {}) {
	const b = h.store.bindings.put({ watchId: 0, slot, userId, boundBy: OWNER });
	if (seed) {
		h.store.cache.write(SEED, slot, JSON.parse(JSON.stringify(slotData)));
		h.store.bindings.patch(b.key, { seedName: SEED });
	}
	return b.key;
}

test('a player links the slot they claimed, in the room\'s spelling; a slot claimed by nobody, or by someone else, stays put', async () => {
	const h = setup();
	h.monitor.claims.push({ slot: 'ZackPlex', userId: ANA }, { slot: 'BenPlex', userId: BEN }, { slot: 'Watcher', userId: BEN });
	const ok = await slash(person(ANA, 'Ana'), 'link', { slot: 'zackplex' });
	assert.match(ok.content, /^\u{1F517} Linked `ZackPlex` on watch #0\./u);
	assert.match(ok.content, /\u26A0\uFE0F No Plex account is linked for them, so only Discord listening counts/);
	const stored = h.store.bindings.list();
	assert.deepStrictEqual(stored.map((b) => [b.slot, b.userId, b.boundBy]), [['ZackPlex', ANA, ANA]]);
	const theirs = await slash(person(ANA, 'Ana'), 'link', { slot: 'BenPlex' });
	assert.strictEqual(theirs.content, `\`BenPlex\` on watch #0 is claimed by <@${BEN}>: they or the bot owner can free it with \`!ap unclaim BenPlex\`.`);
	const game = await slash(person(BEN, 'Ben'), 'link', { slot: 'watcher' });
	assert.match(game.content, /`Watcher` plays ChecksFinder in that room, not Plex Media\./);
	const taken = await slash(person(OWNER, 'Owner'), 'link', { slot: 'ZackPlex', user: person(BEN, 'Ben') });
	assert.match(taken.content, /is linked to someone else already/);
	assert.strictEqual(h.store.bindings.list().length, 1);
});

test('a player reaches no slot but their own, by name or by key; the owner reaches anyone\'s', async () => {
	const h = setup();
	const zack = bind(h, 'ZackPlex', ANA);
	bind(h, 'BenPlex', BEN, { seed: false });
	const ben = person(BEN, 'Ben');
	for (const [sub, values] of [
		['list', { slot: 'ZackPlex' }], ['list', { slot: zack }], ['status', { slot: zack }], ['retry', { slot: zack }],
		['unlink', { slot: zack }], ['check', { title: 'The Matrix', slot: zack }], ['redeem', { title: '1917', slot: zack }],
		['announce', { mode: 'off', slot: zack }]
	]) {
		const r = await slash(ben, sub, values);
		assert.match(r.content, /No linked Plex Media slot is called/, `${sub} ${JSON.stringify(values)}`);
	}
	assert.strictEqual(h.store.bindings.get(zack).announce, true);
	assert.deepStrictEqual(h.store.bindings.get(zack).banked, []);
	assert.ok(h.store.bindings.get(zack), 'still linked');
	const boss = person(OWNER, 'Owner');
	assert.match((await slash(boss, 'list', { slot: zack })).content, /^`ZackPlex`: 3 ready, 16 locked, 0 done of 19/);
	assert.match((await slash(boss, 'announce', { mode: 'off', slot: zack })).content, /No linked Plex Media slot is called/, 'announce is the player\'s own');
	assert.match((await prefix(boss, 'unlink BenPlex')).content, /^Unlinked `BenPlex`\./);
	assert.strictEqual(h.store.bindings.list().length, 1);
});

test('list reads the slot index: groups, what opens a locked title, the hint marker, all of it on pages that fit', async () => {
	const h = setup();
	bind(h, 'ZackPlex', ANA);
	h.monitor.hints.push({ finder: 'ZackPlex', receiver: 'Watcher', item: 'Key', where: 'Watch The Matrix (1999)', location: MATRIX_WATCH });
	const ana = person(ANA, 'Ana');
	const ready = await slash(ana, 'list', {});
	assert.match(ready.content, /\*\*Ready to watch or hear now:\*\*\n\*\*\u{1F4A1} Hinted\*\* \(1\)\n\u2022 The Matrix \(1999\) \u00B7 open \u00B7 \*\*Key\*\* for `Watcher`\n/u, 'the Hinted block, from the game\'s list().hinted');
	assert.match(ready.content, /\*\*Movies\*\* \(0 of 6 done\)\n\u2022 The Matrix \(1999\) \u00B7 2h16m \u00B7 \u{1F4A1} hinted for `Watcher`\n/u);
	assert.strictEqual(ready.content.split('Halloween (2018) \u00B7').length - 1, 2);
	const s = slashCall(ana, 'list', { show: 'locked' });
	await apmedia.command.process({ config: { commandPrefix: '!' } }, null, s.message, s.query);
	const first = s.interaction.calls.find((c) => c[0] === 'editReply')[1];
	let pages = [first.content];
	if (first.components && first.components.length) {
		const next = first.components[0].toJSON().components[1].custom_id;
		pages = buttons._lists.get(/^apmedia:page:([^:]+):/.exec(next)[1]).pages;
	}
	const all = pages.join('\n');
	assert.ok(pages.every((p) => p.length <= 2000));
	for (const heading of ['Movies', 'Breaking Point', 'Tiny Show', 'Albums', 'Road Trip', 'Books']) assert.ok(all.includes(`**${heading}**`), heading);
	assert.match(all, /\u2022 S01E03 \u00B7 45m \u00B7 opened by Breaking Point: Next 3 Episodes \(the 2nd\)/);
	assert.match(all, /\u2022 S01E01 \u00B7 45m \u00B7 opened by Breaking Point: Next 3 Episodes\n/);
	assert.match(all, /\u2022 1917 \u00B7 1h59m \u00B7 opened by 1917 \(movie\)/);
	assert.match(all, /\u2022 Road Trip Part 1 \(Song A, \u6771\u4EAC and Short One\) \u00B7 7m \u00B7 opened by Road Trip Part 1 \(playlist\)\n/, 'a part names its songs');
	assert.match(all, /\u2022 Road Trip Part 2 \(Song D\) \u00B7 4m \u00B7 opened by Road Trip Part 2 \(playlist\)/);
	assert.ok(all.includes('**\u{1F4A1} Hinted** (1)\n\u2022 The Matrix (1999) \u00B7 open \u00B7 **Key** for `Watcher`\n'), 'the Hinted block heads the locked view too');
	assert.strictEqual(all.split('The Matrix').length - 1, 1, 'a ready title is in no group of the locked view');
});

function focus(who, sub, value, slot = null) {
	const responded = [];
	return {
		responded,
		commandName: 'apmedia',
		user: who,
		options: {
			getFocused: () => ({ name: 'title', value }),
			getSubcommand: () => sub,
			get: (n) => (n === 'slot' && slot !== null ? { name: n, value: slot } : null)
		},
		async respond(choices) { responded.push(choices); }
	};
}

// The bug: the game found a playlist part by one of its songs, and the command still asked "Did you
// mean **Road Trip Part 2**?", so at 1 to 3 songs a part every check and Wild Ticket took two steps.
test('one of a playlist part\'s songs names the part in full, exactly where the game finds the part by it, and the choices show the songs', async () => {
	const h = setup();
	const key = bind(h, 'ZackPlex', ANA);
	const ana = person(ANA, 'Ana');
	const common = require('../commands/apmedia.js/common.js');
	const takes = (text) => {
		const found = h.game.findEntry(key, text);
		return found.ok && common.namesInFull(text, found) ? found.entryKey : null;
	};
	const parts = FIXTURE.entries.filter((e) => e.k === 'mix');
	assert.strictEqual(parts.length, 2);
	for (const part of parts) {
		for (const song of part.tr.map((t) => t[2])) {
			assert.strictEqual(takes(song), `mix|${part.id}`, song);
			assert.strictEqual(takes(song.toUpperCase()), `mix|${part.id}`, `${song}, in capitals`);
			const piece = [...song].slice(0, -1).join('');
			assert.strictEqual(takes(piece), null, `${piece}: a piece of ${song}`);
			assert.ok(!h.game.findEntry(key, piece).ok, `${piece}: the game finds nothing by it either`);
		}
	}
	for (const track of FIXTURE.entries.filter((e) => e.k === 'album').flatMap((e) => e.tr.map((t) => t[2]))) {
		assert.strictEqual(takes(track), null, `${track}: an album goes by its own title`);
	}

	const choices = async (sub, typed) => {
		const f = focus(ana, sub, typed);
		await apmedia.command.slash.autocomplete(f);
		return f.responded[0];
	};
	assert.deepStrictEqual(await choices('check', 'song d'), [{ name: 'Road Trip Part 2 (Song D)', value: 'mix|pl:2500:2' }]);
	assert.deepStrictEqual(await choices('ff', 'road trip'), [
		{ name: 'Road Trip Part 1 (Song A, \u6771\u4EAC and 1 more)', value: 'mix|pl:2500:1' },
		{ name: 'Road Trip Part 2 (Song D)', value: 'mix|pl:2500:2' }
	]);
	assert.deepStrictEqual(await choices('redeem', 'short'), [{ name: 'Road Trip Part 1 (Song A, \u6771\u4EAC and 1 more)', value: 'mix|pl:2500:1' }], 'a locked part, by its third song');
	assert.deepStrictEqual(await choices('check', 'one more time'), [], 'an album\'s track finds no album');

	assert.strictEqual((await prefix(ana, 'check Song D')).content, '\u{1F512} **Road Trip Part 2**: 1 check held until the room reports `ZackPlex`\'s items.');
	assert.strictEqual((await slash(ana, 'check', { title: 'song a' })).content, '\u{1F512} **Road Trip Part 1**: 3 checks held until the room reports `ZackPlex`\'s items.');
	assert.strictEqual((await prefix(ana, 'ff Song D')).content, '`ZackPlex` has not reported its items yet, so its Fast Forwards are not known: try again once it is connected.');
	assert.strictEqual((await slash(ana, 'redeem', { title: '\u6771\u4EAC' })).content, '`ZackPlex` has not reported its items yet, so its Wild Tickets are not known: try again once it is connected.');
	assert.strictEqual((await prefix(ana, 'check Song')).content, 'Nothing on `ZackPlex`\'s list matches **Song**.', 'a piece of a song counts nothing');
	assert.strictEqual(h.store.bindings.get(key).banked.length, 4);
});

test('check finds the title exactly, asks on a tie, suggests on a typo, and banks while the items are unknown', async () => {
	const h = setup();
	const key = bind(h, 'ZackPlex', ANA);
	const ana = person(ANA, 'Ana');
	const timed = await prefix(ana, 'check The Matrix at 45m');
	assert.strictEqual(timed.content, '\u{1F512} **The Matrix (1999)**: 3 checks held until the room reports `ZackPlex`\'s items.');
	assert.strictEqual(h.store.bindings.get(key).banked.length, 3);
	const tie = await slash(ana, 'check', { title: 'Halloween' });
	assert.strictEqual(tie.content, 'Several titles match: **Halloween (2018)** `movie|rk:2002`, **Halloween (2018)** `movie|rk:2003`. Give the one you mean by the code after it.');
	const picked = await prefix(ana, 'check movie|rk:2003');
	assert.match(picked.content, /\*\*Halloween \(2018\)\*\*: \d+ checks held/, 'the code names one copy');
	const bankedAfterTie = h.store.bindings.get(key).banked.length;
	assert.ok(bankedAfterTie > 3);
	const typo = await slash(ana, 'check', { title: 'the matirx' });
	assert.strictEqual(typo.content, 'Nothing on `ZackPlex`\'s list matches **the matirx**. Did you mean **The Matrix (1999)**?');
	const whole = await slash(ana, 'check', { title: 'The Matrix' });
	assert.match(whole.content, /6 checks held until the room reports/, 'the rest of the title, once');
	assert.strictEqual(h.store.bindings.get(key).banked.length, bankedAfterTie + 6);
	assert.strictEqual(h.store.bindings.get(key).pending.length, 0);
});

/** The fixture with The Matrix renamed, so a title can be set up that the fixture lacks. */
function renamed(t, y) {
	const slotData = JSON.parse(JSON.stringify(FIXTURE));
	const entry = slotData.entries.find((e) => e.t === 'The Matrix');
	Object.assign(entry, { t, y });
	return { slotData, entry };
}

// The bug: the game takes any part of a title, so "Alien" sent the checks of Aliens (1986), "Pop"
// those of Popcorn, and "Prid" spent a Wild Ticket on Pride and Prejudice; none can be taken back.
test('a title named in part is asked about and nothing counts; named in full, or without its article or year, it does', async () => {
	const h = setup();
	const { slotData } = renamed('Aliens', 1986);
	const key = bind(h, 'ZackPlex', ANA, { slotData });
	const ana = person(ANA, 'Ana');
	const banked = () => h.store.bindings.get(key).banked.length;
	assert.strictEqual((await prefix(ana, 'check Alien')).content, 'Did you mean **Aliens (1986)**? Type its title in full, or give its code: `movie|plex://movie/5d7768b2`.');
	assert.strictEqual((await prefix(ana, 'check Pop at 10m')).content, 'Did you mean **Popcorn**? Type its title in full, or give its code: `movie|rk:2005`.');
	assert.strictEqual((await slash(ana, 'redeem', { title: 'Prid' })).content, 'Did you mean **Pride and Prejudice by Jane Austen**? Type its title in full, or give its code: `book|book:jane-austen/pride-and-prejudice`.');
	assert.strictEqual(banked(), 0, 'nothing counted on a guess');
	assert.strictEqual(h.store.bindings.get(key).wildUsed, 0);
	assert.match((await prefix(ana, 'check aliens 1986')).content, /^\u{1F512} \*\*Aliens \(1986\)\*\*: 9 checks held until the room reports/u);
	const afterAliens = banked();
	assert.match((await slash(ana, 'check', { title: 'hobbit' })).content, /^\u{1F512} \*\*The Hobbit by J\. R\. R\. Tolkien\*\*: \d+ checks? held/u);
	assert.ok(banked() > afterAliens, 'a book named without its article or author counts');
	assert.match((await prefix(ana, 'check movie|plex://movie/5d7768b2')).content, /Nothing new/, 'its code names it too');
});

// The bug: "check Murder at 1600" was read as "Murder", 1,600 minutes in, and credited the
// checkpoints of a span instead of the film.
test('a list title that ends in "at" and a number is that title, not a time into another', async () => {
	const h = setup();
	const { slotData, entry } = renamed('Murder at 1600', 1997);
	const key = bind(h, 'ZackPlex', ANA, { slotData });
	const reply = await prefix(person(ANA, 'Ana'), 'check Murder at 1600');
	assert.strictEqual(reply.content, `\u{1F512} **Murder at 1600 (1997)**: ${entry.cp.length + 1} checks held until the room reports \`ZackPlex\`'s items.`);
	const banked = new Set(h.store.bindings.get(key).banked);
	assert.ok(banked.has(entry.w), 'its watch location: the whole film');
	assert.ok(entry.cp.every(([, id]) => banked.has(id)));
	const timed = await prefix(person(ANA, 'Ana'), 'check Murder at 1600 at 20m');
	assert.match(timed.content, /Nothing new/, 'a time after the title still reads as one');
});

test('status, redeem and announce speak for the player\'s own slot', async () => {
	const h = setup();
	const key = bind(h, 'ZackPlex', ANA);
	const ana = person(ANA, 'Ana');
	const status = await slash(ana, 'status', {});
	assert.match(status.content, /^1 Plex Media slot\. Plex Media is not running yet/);
	assert.match(status.content, /`ZackPlex` on watch #0: off/);
	assert.match(status.content, /> 0 of 19 done, goal: finish 15\. 3 ready, 16 locked \(as at the start/);
	assert.match(status.content, /> Plex account: none, so only Discord listening counts/);
	assert.match((await slash(ana, 'redeem', { title: '1917' })).content, /has not reported its items yet, so its Wild Tickets are not known/);
	assert.strictEqual((await slash(ana, 'announce', { mode: 'off' })).content, 'Announcements for `ZackPlex` are off.');
	assert.strictEqual(h.store.bindings.get(key).announce, false);
	assert.strictEqual((await prefix(ana, 'announce maybe')).content, 'Say `on` or `off`.');
	assert.strictEqual(h.store.bindings.get(key).announce, false);
});

test('ff and snackbar speak for the player\'s own slot, wait for its items, and a seed without a Snack Bar says so', async () => {
	const h = setup();
	bind(h, 'ZackPlex', ANA);
	const ana = person(ANA, 'Ana');
	const unknown = (what) => `\`ZackPlex\` has not reported its items yet, so its ${what} are not known: try again once it is connected.`;
	assert.strictEqual((await slash(ana, 'ff', { title: 'The Matrix' })).content, unknown('Fast Forwards'));
	assert.strictEqual((await prefix(ana, 'ff Matr')).content, 'Did you mean **The Matrix (1999)**? Type its title in full, or give its code: `movie|plex://movie/5d7768b2`.');
	assert.strictEqual((await prefix(ana, 'snackbar')).content, unknown('snacks'));
	assert.strictEqual((await slash(ana, 'snackbar', { buy: 'remote-control' })).content, unknown('snacks'));
	const ben = person(BEN, 'Ben');
	assert.match((await slash(ben, 'ff', { title: 'The Matrix', slot: 'ZackPlex' })).content, /No linked Plex Media slot is called `ZackPlex`/);
	assert.match((await slash(person(OWNER, 'Owner'), 'snackbar', { slot: 'ZackPlex' })).content, /No linked Plex Media slot is called `ZackPlex`/, 'the player\'s own, even for the owner');

	const old = JSON.parse(JSON.stringify(FIXTURE));
	delete old.snack_bar;
	bind(h, 'BenPlex', BEN, { slotData: old });
	assert.strictEqual((await prefix(ben, 'snackbar')).content, '`BenPlex`\'s seed has no Snack Bar: it was made with a Plex Media world before 0.3.0.');
	const s = h.game.status(h.store.bindings.find(0, 'BenPlex').key).bindings[0];
	assert.deepStrictEqual([s.snacks, s.snackBar, s.fastForwards, s.remoteControls, s.armed], [null, null, null, null, []], 'nothing known before the items');
});

// Against the game's own slot names: `slot=Zack 2` once reached `Zack`, and `snackbar RC` bought for,
// or asked which slot about, the slot named RC instead of showing its Snack Bar.
test('snackbar and ff reach a slot of two words only quoted, and a slot named like an item is that slot', async () => {
	const h = setup();
	for (const slot of ['Zack', 'Zack 2', 'RC']) bind(h, slot, ANA);
	const ana = person(ANA, 'Ana');
	const unknown = (slot, what) => `\`${slot}\` has not reported its items yet, so its ${what} are not known: try again once it is connected.`;
	assert.strictEqual((await prefix(ana, 'snackbar buy rc slot=Zack 2')).content,
		'Is the slot `Zack 2`? Then put it in quotes: `slot="Zack 2"`. If it is `Zack`, put `slot=Zack` last. Nothing was spent.');
	assert.match((await prefix(ana, 'ff The Matrix slot=Zack 2')).content, /^Is the slot `Zack 2`\? Then put it in quotes/);
	assert.strictEqual((await prefix(ana, 'snackbar buy rc slot="Zack 2"')).content, unknown('Zack 2', 'snacks'));
	assert.strictEqual((await prefix(ana, 'ff The Matrix slot="Zack 2"')).content, unknown('Zack 2', 'Fast Forwards'));
	assert.strictEqual((await prefix(ana, 'snackbar RC')).content, unknown('RC', 'snacks'));
	assert.strictEqual((await prefix(ana, 'snackbar remote control slot=RC')).content, unknown('RC', 'snacks'));
	assert.match((await prefix(ana, 'snackbar buy RC')).content, /^Several slots match: `Zack` on watch #0, `Zack 2` on watch #0, `RC` on watch #0\./);
	h.store.bindings.put({ watchId: 1, slot: 'RC', userId: ANA, boundBy: OWNER });
	assert.strictEqual((await prefix(ana, 'snackbar RC')).content, 'Several slots match: `RC` on watch #0, `RC` on watch #1. Name one.',
		'a name two of your slots share is still a slot to ask about, not an item');
});

// Against the game's own slot names: `ff slot=Zack The Matrix` was refused as a slot named
// `Zack The Matrix`, `redeem` and `check` took `slot=Zack 2` for `Zack`, and with slots
// `Control Freak` and `Freak`, "remote Control Freak" bought for `Freak`.
test('a lone slot= may come first, redeem and check refuse it cut short, and remote before your slot buys for that slot', async () => {
	const h = setup();
	const keys = {};
	for (const slot of ['Zack', 'Zack 2', 'Control Freak', 'Freak']) keys[slot] = bind(h, slot, ANA);
	const ana = person(ANA, 'Ana');
	const unknown = (slot, what) => `\`${slot}\` has not reported its items yet, so its ${what} are not known: try again once it is connected.`;
	const asked = (nothing) => `Is the slot \`Zack 2\`? Then put it in quotes: \`slot="Zack 2"\`. If it is \`Zack\`, put \`slot=Zack\` last. ${nothing}`;
	assert.strictEqual((await prefix(ana, 'snackbar slot=Zack buy rc')).content, unknown('Zack', 'snacks'));
	assert.strictEqual((await prefix(ana, 'ff slot=Zack The Matrix')).content, unknown('Zack', 'Fast Forwards'));
	assert.strictEqual((await prefix(ana, 'redeem slot=Zack 1917')).content, unknown('Zack', 'Wild Tickets'));
	assert.strictEqual((await prefix(ana, 'snackbar slot=Zack 2 buy rc')).content, asked('Nothing was spent.'));
	assert.strictEqual((await prefix(ana, 'redeem 1917 slot=Zack 2')).content, asked('Nothing was spent.'));
	assert.strictEqual((await prefix(ana, 'check The Matrix slot=Zack 2 at 45m')).content, asked('Nothing was counted.'));
	assert.deepStrictEqual([h.store.bindings.get(keys.Zack).banked, h.store.bindings.get(keys['Zack 2']).banked], [[], []]);
	assert.strictEqual((await prefix(ana, 'check slot=Zack The Matrix at 45m')).content, '\u{1F512} **The Matrix (1999)**: 3 checks held until the room reports `Zack`\'s items.');
	assert.strictEqual(h.store.bindings.get(keys.Zack).banked.length, 3);
	assert.strictEqual((await prefix(ana, 'snackbar buy remote Control Freak')).content, unknown('Control Freak', 'snacks'));
	assert.strictEqual((await prefix(ana, 'snackbar remote Control Freak')).content, unknown('Control Freak', 'snacks'));
	assert.strictEqual((await prefix(ana, 'snackbar buy remote control slot=Freak')).content, unknown('Freak', 'snacks'));
});

test('the Accept button grants the account the owner linked, to that friend only, until a newer link or seven days', async () => {
	const h = setup();
	const owner = person(OWNER, 'Owner');
	const ana = person(ANA, 'Ana');
	const r = await slash(owner, 'account', { user: ana, plex: 'Friend' });
	assert.match(r.content, /<@100000000000000001>: Linked to Plex account `Friend` \(account 7\), waiting for their consent/);
	assert.match(r.content, /They have a DM with Accept and Decline buttons\./);
	assert.strictEqual(h.game.accountOf(ANA).consent, 'pending');
	const customId = ana.sent[0].components[0].toJSON().components[0].custom_id;
	assert.strictEqual(customId, `apmedia:consent:${ANA}.${T0.toString(36)}`);

	const click = (userId, id = customId) => {
		const calls = [];
		return {
			calls,
			customId: id,
			user: { id: userId },
			message: { content: ana.sent[0].content },
			async reply(p) { calls.push(['reply', p]); },
			async update(p) { calls.push(['update', p]); },
			async deferUpdate() { calls.push(['deferUpdate']); },
			async editReply(p) { calls.push(['editReply', p]); },
			async followUp(p) { calls.push(['followUp', p]); }
		};
	};
	const intruder = click(BEN);
	assert.strictEqual(await buttons.handle(intruder, null, null, {}), true);
	assert.deepStrictEqual(intruder.calls.map((c) => [c[0], c[1].flags]), [['reply', EPHEMERAL]]);
	assert.strictEqual(h.game.accountOf(ANA).consent, 'pending');

	h.clock = T0 + 2 * DAY;
	const yes = click(ANA);
	await buttons.handle(yes, null, null, {});
	assert.deepStrictEqual(yes.calls.map((c) => c[0]), ['deferUpdate', 'editReply']);
	assert.match(yes.calls[1][1].content, /\u2705 Accepted: the Plex history of `Friend` \(account 7\) counts for your Plex Media slots\./);
	assert.deepStrictEqual(yes.calls[1][1].components, []);
	assert.strictEqual(h.game.accountOf(ANA).consent, 'granted');

	h.clock = T0 + 3 * DAY;
	await slash(owner, 'account', { user: ana, plex: '8' });
	assert.strictEqual(h.game.accountOf(ANA).consent, 'pending', 'another account asks again');
	const stale = click(ANA);
	await buttons.handle(stale, null, null, {});
	assert.match(stale.calls[0][1].content, /linked your Plex account again since this request/);
	assert.strictEqual(h.game.accountOf(ANA).consent, 'pending');
	const fresh = ana.sent[1].components[0].toJSON().components[0].custom_id;
	h.clock = T0 + 3 * DAY + 7 * DAY + 1;
	const late = click(ANA, fresh);
	await buttons.handle(late, null, null, {});
	assert.match(late.calls[0][1].content, /This request has expired/);
	assert.strictEqual(h.game.accountOf(ANA).consent, 'pending');
	assert.strictEqual(h.game.accountOf(ANA).accountId, 8);
});

// The bug: Bob could be linked to the Plex account Ana had accepted, and once he accepted, her
// watching counted, was announced and filtered his lists as his; and Ana could not take her consent
// back herself.
test('a Plex account linked to one friend goes to another only as shared, and a friend can withdraw their own link', async () => {
	const h = setup();
	const owner = person(OWNER, 'Owner');
	const ana = person(ANA, 'Ana');
	const ben = person(BEN, 'Ben');
	await slash(owner, 'account', { user: ana, plex: 'Friend' });
	await h.game.grantConsent(ANA);
	const refused = await slash(owner, 'account', { user: ben, plex: 'friend' });
	assert.strictEqual(refused.content, 'Plex account `Friend` (id 7) is already linked to <@100000000000000001>. Unlink it there first, or link it as shared if they use that account together. To link it anyway, add `shared:True`.');
	assert.strictEqual(h.game.accountOf(BEN), null);
	assert.strictEqual(ben.sent.length, 0, 'nobody asked');
	const shared = await slash(owner, 'account', { user: ben, plex: 'Friend', shared: true });
	assert.match(shared.content, /shared with <@100000000000000001>, waiting for their consent/);
	assert.match(ben.sent[0].content, /That account is also linked to <@100000000000000001>/);

	const withdrawn = await prefix(ana, 'account none');
	assert.strictEqual(withdrawn.content, 'Your Plex account link is gone: its history is no longer read for you.');
	assert.strictEqual(h.game.accountOf(ANA), null);
	assert.strictEqual(h.game.accountOf(BEN).accountId, 7, 'Ben\'s own link stays');
	assert.strictEqual((await slash(ana, 'account', { plex: 'none' })).content, 'No Plex account is linked for you.');
});

// Linked elsewhere, the owner left account 1 free to link to a friend without `shared`; the reply to
// the owner taking their own link back is where they learn they now read an account a friend holds.
test('the owner taking their own link back is told who else holds account 1', async () => {
	const h = setup();
	const owner = person(OWNER, 'Owner');
	const ana = person(ANA, 'Ana');
	await slash(owner, 'account', { user: owner, plex: 'Friend' });
	await slash(owner, 'account', { user: ana, plex: 'Owner' });
	await h.game.grantConsent(ANA);

	const told = 'Your Plex account link is gone: its history is no longer read for you. You are read as the server owner (account 1) again, which is also linked to <@100000000000000001>.';
	assert.strictEqual((await prefix(owner, 'account none')).content, told);
	await slash(owner, 'account', { user: owner, plex: 'Friend' });
	const viaSlash = await slash(owner, 'account', { plex: 'none' });
	assert.strictEqual(viaSlash.content, told);
	assert.deepStrictEqual(viaSlash.allowedMentions, { parse: [] }, 'naming Ana pings nobody');
});

test('the YAML reads the account of the person it is for, and only once they accepted', async () => {
	const h = setup();
	const owner = person(OWNER, 'Owner');
	const ana = person(ANA, 'Ana');
	const last = () => h.builder.calls[h.builder.calls.length - 1];
	await slash(owner, 'yaml', { name: 'Boss' });
	assert.deepStrictEqual([last().accountId, last().discordUserId], [1, OWNER], 'the owner, as the server owner');
	await slash(ana, 'yaml', { name: 'Ana' });
	assert.strictEqual(last().accountId, null);
	await slash(owner, 'account', { user: ana, plex: 'Friend' });
	await slash(ana, 'yaml', { name: 'Ana' });
	assert.strictEqual(last().accountId, null, 'linked, not yet accepted');
	await h.game.grantConsent(ANA);
	await slash(ana, 'yaml', { name: 'Ana' });
	assert.strictEqual(last().accountId, 7);
	await slash(owner, 'yaml', { name: 'Ana', for: ana });
	assert.deepStrictEqual([last().accountId, last().discordUserId], [7, ANA], 'for someone: their account, not the owner\'s');
	await slash(owner, 'yaml', { name: 'Ben', for: person(BEN, 'Ben') });
	assert.deepStrictEqual([last().accountId, last().discordUserId], [null, BEN]);
});

// The bug: the owner's DM repeated the builder's own line, "the options you typed".
test('a friend\'s list from a file with a typed option, sent to the owner: the DM says the options they typed', async () => {
	const h = setup();
	const ana = person(ANA, 'Ana');
	await slash(person(OWNER, 'Owner'), 'account', { user: ana, plex: 'Friend' });
	await h.game.grantConsent(ANA);
	const text = creatorYaml({}, { name: 'Ana' });
	restores.push(apmedia._internal.use({ fetch: async () => new Response(text, { status: 200 }) }));
	const r = await slash(ana, 'yaml', { file: attachment('Ana.yaml', text), movies: 10 });
	assert.match(r.content, /\n\u{1F4C4} Settings from `Ana\.yaml`; the options you typed replace the file's\.\n/u, 'the reply speaks to its builder');
	assert.deepStrictEqual([h.builder.calls[0].accountId, h.builder.calls[0].discordUserId], [7, ANA], 'the account she accepted');
	const token = /^apmedia:send:(.+)$/.exec(r.components[0].toJSON().components[0].custom_id)[1];
	const dms = [];
	const client = { users: { async fetch(id) { return { async send(p) { dms.push([id, p.content]); return {}; } }; } } };
	const send = press(`apmedia:send:${token}`, ANA);
	assert.strictEqual(await buttons.handle(send, null, client, {}), true);
	assert.deepStrictEqual(send.calls.map((c) => c[0]), ['deferUpdate', 'editReply']);
	assert.deepStrictEqual(dms.map(([id, content]) => [id, content.split('\n').slice(0, 2)]), [[OWNER, [
		`\u{1F4E8} <@${ANA}> built a Plex Media list for the next seed: \`Ana\`, attached as \`x.yaml\`.`,
		'\u{1F4C4} Settings from `Ana.yaml`; the options they typed replace the file\'s.'
	]]]);
	assert.ok(!dms[0][1].includes('you typed'));
});

// --- with the slot in a room: the harness's game, started -------------------------------------

/**
 * The game of test/helpers/apMediaHarness.js, started, behind the real command and buttons. Its
 * monitor gets archipelagoMonitor's claimSlot and releaseSlot, which a link for oneself calls, and
 * reports the room on the harness seed.
 */
async function running(t, options) {
	const h = await H.setup(t, options);
	const at = (watchId, slot) => h.monitor.claims.findIndex((c) => Number(c.watchId) === Number(watchId) && String(c.slot).toLowerCase() === String(slot).trim().toLowerCase());
	h.monitor.claimSlot = (watchId, slot, userId) => {
		if (!h.monitor.getWatch(watchId)) return null;
		const claim = { watchId: Number(watchId), slot, userId: String(userId), pings: 'progression', hintPings: 'off' };
		const i = at(watchId, slot);
		if (i >= 0) h.monitor.claims.splice(i, 1, claim);
		else h.monitor.claims.push(claim);
		return { claim, verified: true };
	};
	h.monitor.releaseSlot = (watchId, slot) => {
		const i = at(watchId, slot);
		return i >= 0 ? h.monitor.claims.splice(i, 1)[0] : null;
	};
	h.monitor.seeds[0] = SEED;
	restores.push(apmedia._internal.use({ game: h.game, monitor: h.monitor, builder: recordingBuilder() }));
	restores.push(buttons._use({ game: h.game, now: () => h.clock }));
	return h;
}

/** A slash link through the real command, once the slot's client has its items. */
async function linked(h, who, values) {
	const r = await slash(who, 'link', values);
	assert.match(r.content, /^\u{1F517} Linked /u, r.content);
	const key = `0::${values.slot.toLowerCase()}`;
	await H.waitFor(() => H.row(h, key) && H.row(h, key).inventoryKnown, `the link of ${values.slot}`);
	await h.game._internal.idle();
	return { key, content: r.content };
}

const RECYCLE = '\u267B\uFE0F';
const KEEP_TAIL = 'An unlink can keep that progress 30 days, for a new link of this slot on the same seed, or drop it.';
const TYPED_TAIL = '\nType `!apmedia unlink ZackPlex keep` or `!apmedia unlink ZackPlex drop`.';
const keptUntil = (ms) => `<t:${Math.floor((ms + 30 * DAY) / 1000)}:D>`;
const keepButton = (asked) => asked.components[0].toJSON().components[0].custom_id;

let historyRows = 0;
/** A finished play in a Plex account's history (account 1 is the owner's); returns its history key. */
function play(h, rk, viewedAtS, accountId = 1) {
	const historyKey = `/status/sessions/history/${historyRows += 1}`;
	h.pms.rows.push({ historyKey, ratingKey: String(rk), viewedAt: viewedAtS, accountID: accountId });
	return historyKey;
}

const matrixEarned = (h, key, slotNo) => {
	const b = h.store.bindings.get(key);
	const checked = h.server.checkedOf(slotNo);
	return H.MATRIX.ids.filter((id) => checked.has(id) || b.pending.includes(id) || b.banked.includes(id) || b.held.includes(id)).length;
};

async function poll(h) {
	await h.game._internal.watcher().pollHistory();
	await h.game._internal.idle();
}

/** Ana's slot linked in the room, then the owner links her to account 7: her DM and its buttons. */
async function consentDm(h) {
	const owner = person(OWNER, 'Owner');
	const ana = person(ANA, 'Ana');
	const { key } = await linked(h, owner, { slot: 'ZackPlex', user: ana });
	await slash(owner, 'account', { user: ana, plex: 'Friend' });
	const [accept, decline] = ana.sent[0].components[0].toJSON().components.map((b) => b.custom_id);
	return { key, content: ana.sent[0].content, accept, decline };
}

// The bug: Decline checked for an accepted link only before it queued its unlink, so an Accept
// granted in between was unlinked, and the DM told the friend nothing of their history was read.
test('Accept, then Decline while the grant is on its way: the grant lands first, the link stays and the DM ends accepted', async (t) => {
	const h = await running(t);
	const dm = await consentDm(h);
	const edits = [];
	const yes = press(dm.accept, ANA, { content: dm.content, held: true, edits });
	const no = press(dm.decline, ANA, { content: dm.content, held: true, edits });
	const accepting = buttons.handle(yes, null, null, {});
	await yes.deferred;
	const declining = buttons.handle(no, null, null, {});
	await no.deferred;
	assert.strictEqual(h.game.accountOf(ANA).consent, 'pending', 'both clicks found the link waiting');
	yes.release();
	await accepting;
	assert.strictEqual(h.game.accountOf(ANA).consent, 'granted');
	no.release();
	await declining;
	const kept = h.game.accountOf(ANA);
	assert.ok(kept, 'the accepted link stays');
	assert.deepStrictEqual([kept.consent, kept.accountId], ['granted', 7]);
	assert.deepStrictEqual(no.calls.map((c) => c[0]), ['deferUpdate', 'editReply']);
	assert.deepStrictEqual(no.calls[1][1].components, []);
	assert.deepStrictEqual(edits, [
		`${dm.content}\n\n\u2705 Accepted: the Plex history of \`Friend\` (account 7) counts for your Plex Media slots.`,
		'\u2705 You accepted this already: `/apmedia account plex:none` takes it back.'
	]);
	play(h, H.MATRIX.rk, H.AFTER / 1000, 7);
	await poll(h);
	assert.strictEqual(matrixEarned(h, dm.key, 1), H.MATRIX.ids.length, 'her Plex history counts for her slot');
});

test('Decline, then Accept while the unlink is on its way: the link is gone, and Accept is told nothing waits', async (t) => {
	const h = await running(t);
	const dm = await consentDm(h);
	const read = [];
	const history = h.pms.history;
	h.pms.history = (opts) => {
		read.push(Number(opts.accountId));
		return history(opts);
	};
	const edits = [];
	const no = press(dm.decline, ANA, { content: dm.content, held: true, edits });
	const yes = press(dm.accept, ANA, { content: dm.content, held: true, edits });
	const declining = buttons.handle(no, null, null, {});
	await no.deferred;
	const accepting = buttons.handle(yes, null, null, {});
	await yes.deferred;
	no.release();
	await declining;
	assert.strictEqual(h.game.accountOf(ANA), null);
	yes.release();
	await accepting;
	assert.strictEqual(h.game.accountOf(ANA), null, 'nothing was granted');
	assert.deepStrictEqual(edits, [`${dm.content}\n\n\u274E You declined: the link is gone, and nothing of your Plex history was read.`]);
	assert.deepStrictEqual(yes.calls, [['deferUpdate'], ['followUp', { content: 'There is no Plex account link waiting for you.', flags: EPHEMERAL, allowedMentions: { parse: [] } }]]);
	play(h, H.MATRIX.rk, H.AFTER / 1000, 7);
	await poll(h);
	assert.deepStrictEqual(read.filter((id) => id === 7), [], 'nothing of her Plex history is read');
	assert.strictEqual(matrixEarned(h, dm.key, 1), 0);
});

// The bug: the owner's unlink of a friend's slot said a new link of the slot picks the kept progress
// up, and the owner's own link did not: only a link to the slot's player does.
test('the owner\'s unlink of a friend\'s slot names the friend whose next link picks the progress up; the friend\'s own keeps its texts', async (t) => {
	const h = await running(t);
	const owner = person(OWNER, 'Owner');
	const ana = person(ANA, 'Ana');
	const { key } = await linked(h, owner, { slot: 'ZackPlex', user: ana });
	await slash(ana, 'check', { title: '1917' });
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8, '1917 is locked, so its checks bank');

	const own = `\`ZackPlex\` holds progress an unlink would drop: 8 checks banked. ${KEEP_TAIL}`;
	assert.strictEqual((await prefix(ana, 'unlink ZackPlex')).content, `${own}${TYPED_TAIL}`);
	assert.strictEqual((await prefix(ana, 'unlink ZackPlex keep')).content, `Unlinked \`ZackPlex\`. Its progress is kept until ${keptUntil(h.clock)}: a new link of this slot on the same seed picks it up.`);
	await linked(h, ana, { slot: 'ZackPlex' });
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8, 'her own link picked it up');

	const asked = await slash(owner, 'unlink', { slot: 'ZackPlex' });
	assert.strictEqual(asked.content, `\`ZackPlex\` holds progress an unlink would drop: 8 checks banked. An unlink can keep that progress 30 days, for <@${ANA}>'s next link of this slot on the same seed, or drop it.`);
	assert.deepStrictEqual(asked.allowedMentions, { parse: [] }, 'naming her pings nobody');
	const keep = press(keepButton(asked), OWNER);
	assert.strictEqual(await buttons.handle(keep, null, null, {}), true);
	assert.deepStrictEqual(keep.calls.map((c) => c[0]), ['deferUpdate', 'editReply']);
	assert.strictEqual(keep.calls[1][1].content, `Unlinked \`ZackPlex\`. Its progress is kept until ${keptUntil(h.clock)}: <@${ANA}>'s next link of this slot on the same seed picks it up.`);
	assert.deepStrictEqual(h.store.archive.list().map((r) => r.userId), [ANA]);

	const back = await linked(h, owner, { slot: 'ZackPlex', user: ana });
	assert.ok(back.content.split('\n').includes(`${RECYCLE} Progress kept from its unlink <t:${Math.floor(h.clock / 1000)}:R> comes back when it connects.`), back.content);
	assert.deepStrictEqual([h.store.bindings.get(key).userId, h.store.bindings.get(key).banked.length], [ANA, 8], 'the link for her picked it up');
	assert.deepStrictEqual(h.store.archive.list(), []);
});

// The bug: the question offered `/apmedia retry` to every refused slot, also one whose adopting
// retry met a seed where it plays another game: its notice says to unlink it, and a retry only
// takes it back to stale.
test('a stale slot retried onto a seed where it plays another game: the unlink question offers no retry', async (t) => {
	const h = await running(t);
	const owner = person(OWNER, 'Owner');
	const { key } = await linked(h, owner, { slot: 'ZackPlex' });
	await h.game._internal.handleEvent(H.historyEvent(H.N1917.rk));
	await h.game._internal.idle();
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8);
	const seedC = await H.startApMediaServer({
		seedName: 'Seed_C',
		slots: [{ name: 'OtherPlex', game: 'Plex Media' }, { name: 'ZackPlex', game: 'ChecksFinder' }],
		slotData: { 1: H.slotData() }, locations: { 1: H.ALL_LOCATIONS }, startInventory: { 1: H.START }
	});
	t.after(() => seedC.close());
	h.monitor.room = { known: true, slots: { OtherPlex: 'Plex Media', ZackPlex: 'ChecksFinder' } };
	h.monitor.seeds[0] = 'Seed_C';
	h.monitor.put(0, { target: seedC.target }, 'repointed');
	await H.waitFor(() => H.row(h, key) && H.row(h, key).state === 'stale', 'the stale slot');
	await H.settledPosts(h);

	assert.match((await slash(owner, 'retry', { slot: 'ZackPlex' })).content, /^\u{1F504} Reconnecting `ZackPlex`\. If the room is still on another seed with this slot, it takes that seed on/u);
	await H.waitFor(() => H.row(h, key) && H.row(h, key).state === 'refused', 'the refusal');
	const notices = await H.settledPosts(h);
	assert.deepStrictEqual(notices, ['\u{1F534} `ZackPlex`: the room refused its Plex Media client (`InvalidGame`). That slot plays another game in this room, not Plex Media: `/apmedia unlink` it and link the room\'s Plex Media slot.']);
	const b = h.store.bindings.get(key);
	assert.deepStrictEqual([b.seedName, b.banked.length], [SEED, 8], 'the old seed\'s progress, held');

	const question = `\`ZackPlex\` holds progress an unlink would drop: 8 checks banked. ${KEEP_TAIL}`;
	const asked = await slash(owner, 'unlink', { slot: 'ZackPlex' });
	assert.strictEqual(asked.content, question);
	assert.deepStrictEqual(asked.components[0].toJSON().components.map((c) => c.label), ['Unlink, keep 30 days', 'Unlink and drop']);
	assert.strictEqual((await prefix(owner, 'unlink ZackPlex')).content, `${question}${TYPED_TAIL}`);
	assert.ok(h.store.bindings.get(key), 'asking unlinks nothing');
});

const TWO_ROOM = { known: true, slots: { ZackPlex: 'Plex Media', Watcher: 'ChecksFinder', ZackTwo: 'Plex Media' } };
const TWO_SLOTS = {
	slots: [{ name: 'ZackPlex', game: 'Plex Media' }, { name: 'Watcher', game: 'ChecksFinder' }, { name: 'ZackTwo', game: 'Plex Media' }],
	slotData: { 1: H.slotData(), 3: H.slotData() },
	locations: { 1: H.ALL_LOCATIONS, 3: H.ALL_LOCATIONS },
	startInventory: { 1: H.START, 3: H.START }
};

/** Every Plex history read the game starts from now on, and the promise of its end. */
function backfills(h) {
	const watcher = h.game._internal.watcher();
	const real = watcher.backfill;
	const reads = [];
	watcher.backfill = (opts) => {
		const done = real(opts);
		reads.push(done);
		return done;
	};
	return reads;
}

// The bug: a keep restored backfillSeed, so the relink read no Plex history, and the poll had marked
// seen what it read meanwhile for the owner's other slot on account 1.
test('a play made while a slot was unlinked with keep, and read meanwhile for another slot on the account, counts at its relink', async (t) => {
	const h = await running(t, { room: TWO_ROOM, server: TWO_SLOTS });
	const owner = person(OWNER, 'Owner');
	const { key } = await linked(h, owner, { slot: 'ZackPlex' });
	const two = await linked(h, owner, { slot: 'ZackTwo' });
	const afterS = H.AFTER / 1000;
	play(h, H.N1917.rk, afterS);
	await poll(h);
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8);

	const asked = await slash(owner, 'unlink', { slot: 'ZackPlex' });
	assert.strictEqual(asked.content, `\`ZackPlex\` holds progress an unlink would drop: 8 checks banked. ${KEEP_TAIL}`);
	const keep = press(keepButton(asked), OWNER);
	await buttons.handle(keep, null, null, {});
	assert.strictEqual(keep.calls[1][1].content, `Unlinked \`ZackPlex\`. Its progress is kept until ${keptUntil(h.clock)}: a new link of this slot on the same seed picks it up.`);
	const keptAt = h.clock;

	h.clock += 2 * 60 * MIN;
	const matrixRow = play(h, H.MATRIX.rk, afterS + 3600);
	await poll(h);
	assert.strictEqual(matrixEarned(h, two.key, 3), H.MATRIX.ids.length, 'ZackTwo counted it');
	assert.ok(h.store.marks.get(1).seen.includes(matrixRow), 'and the poll marked it seen');

	const reads = backfills(h);
	const back = await linked(h, owner, { slot: 'ZackPlex' });
	assert.ok(back.content.split('\n').includes(`${RECYCLE} Progress kept from its unlink <t:${Math.floor(keptAt / 1000)}:R> comes back when it connects.`), back.content);
	await Promise.all(reads);
	await h.game._internal.idle();
	assert.strictEqual(matrixEarned(h, key, 1), H.MATRIX.ids.length, 'the Matrix counts for the restored ZackPlex');
	assert.strictEqual(reads.length, 1, 'one read of the history it missed');
	assert.strictEqual(h.store.bindings.get(key).banked.length, 8, 'and 1917 came back banked');
});

// --- wave 3 at the merge gate: the real game behind the renders, the leave and its buttons -------

const KEY = String.fromCodePoint(0x1F511);
const LEAVE_ICON = String.fromCodePoint(0x1F6AA);
const lineOf = (content, line) => content.split('\n').includes(line);

test('a title another player\'s collect checked reads collected in the owner\'s slash list and status', async (t) => {
	const h = await running(t);
	const owner = person(OWNER, 'Owner');
	const { key } = await linked(h, owner, { slot: 'ZackPlex' });
	h.server.checkFromElsewhere(1, [H.loc(47)]);
	await H.waitFor(() => {
		const rt = H.runtime(h, key);
		return rt && rt.checked && rt.checked.has(H.loc(47));
	}, 'the check from elsewhere');
	await h.game._internal.idle();
	const list = await slash(owner, 'list', {});
	assert.ok(lineOf(list.content, '\u2022 The Matrix (1999) \u00B7 2h16m \u00B7 collected, 8 checkpoints left'), list.content);
	const status = await slash(owner, 'status', {});
	assert.ok(lineOf(status.content, '> 0 of 19 done, goal: finish 15 (1 so far). 3 ready, 16 locked.'), status.content);
});

test('with waiting on, the slot\'s own player sees its marks in their slash list and status, and the owner over their slot sees none', async (t) => {
	const h = await running(t, { server: { placements: { [H.loc(48)]: { item: 77, player: 2, flags: 1 } } } });
	const owner = person(OWNER, 'Owner');
	const ana = person(ANA, 'Ana');
	const { key } = await linked(h, owner, { slot: 'ZackPlex', user: ana });
	assert.match((await slash(ana, 'switch', { name: 'waiting', on: true })).content, /^Waiting-on marks are on for `ZackPlex`/);
	await H.waitFor(() => {
		const r = h.game.list(key, 'ready', { waitingFor: ANA });
		return r.ok && r.groups.some((g) => g.rows.some((row) => row.waiting));
	}, 'the scout');
	for (const r of [await slash(owner, 'list', { slot: 'ZackPlex' }), await slash(owner, 'status', { slot: 'ZackPlex' })]) {
		assert.ok(!r.content.includes(KEY), r.content);
	}
	const hers = await slash(ana, 'list', {});
	assert.ok(lineOf(hers.content, `\u2022 The Matrix (1999) \u00B7 2h16m \u00B7 ${KEY} 1 key item for \`Watcher\``), hers.content);
	const herStatus = await slash(ana, 'status', {});
	assert.ok(lineOf(herStatus.content, `> ${KEY} Other players wait on 1 of your open titles: 1 key item for \`Watcher\`.`), herStatus.content);
});

test('the owner gives up a friend\'s slot through the real command and buttons: a title a tick, Stop leaving, and the friend refused', async (t) => {
	const trapTimers = H.handTimers();
	const h = await running(t, { game: { trapTimers } });
	const owner = person(OWNER, 'Owner');
	const ana = person(ANA, 'Ana');
	await linked(h, owner, { slot: 'ZackPlex', user: ana });
	await H.settledPosts(h);

	const asked = await slash(owner, 'leave', { slot: 'ZackPlex' });
	assert.match(asked.content, /^\u{1F6AA} Give up `ZackPlex`\? /u);
	assert.ok(asked.content.endsWith(' Open now: 3 titles (23 checks), about 30 minutes at this pace.'), asked.content);
	const [go, cancel] = asked.components[0].toJSON().components;
	assert.deepStrictEqual([go.label, cancel.label], ['Give it up', 'Cancel']);
	const give = press(go.custom_id, OWNER);
	assert.strictEqual(await buttons.handle(give, null, null, {}), true);
	assert.deepStrictEqual(give.calls.map((c) => c[0]), ['deferUpdate', 'editReply']);
	assert.strictEqual(give.calls[1][1].content, `${LEAVE_ICON} \`ZackPlex\` is leaving: the first title goes out within a minute.`);
	await h.game._internal.idle();

	const before = H.sentChecks(h).length;
	h.clock += MIN;
	trapTimers.fire(60000);
	await H.waitFor(() => H.sentChecks(h).length > before, 'the first title');
	await h.game._internal.idle();
	const sent = H.sentChecks(h).slice(before);
	assert.strictEqual(sent.length, 1, 'one LocationChecks');
	assert.deepStrictEqual([...sent[0].locations].sort((a, b) => a - b), H.MATRIX.ids, 'the first title in list order, whole');
	const posted = await H.settledPosts(h);
	assert.ok(!posted.some((p) => String(p).includes('\u2705')), posted.join('\n'));

	const again = await slash(owner, 'leave', { slot: 'ZackPlex' });
	assert.match(again.content, /^\u{1F6AA} `ZackPlex` started leaving <t:\d+:R>: 1 title \(9 checks\) sent, 2 open titles to go, the next <t:\d+:R>\.$/u);
	const [stop] = again.components[0].toJSON().components;
	assert.strictEqual(stop.label, 'Stop leaving');
	const staying = press(stop.custom_id, OWNER);
	await buttons.handle(staying, null, null, {});
	assert.strictEqual(staying.calls[1][1].content, `${LEAVE_ICON} \`ZackPlex\` is staying: the bot stops sending its titles itself.`);
	await h.game._internal.idle();

	const after = H.sentChecks(h).length;
	h.clock += 15 * MIN;
	trapTimers.fire(60000);
	await h.game._internal.idle();
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.strictEqual(H.sentChecks(h).length, after, 'nothing goes after Stop leaving');

	const refused = await slash(ana, 'leave', { slot: 'ZackPlex' });
	assert.strictEqual(refused.content, '\u26D4 Only the bot owner can give up a slot.');
	assert.ok(!refused.components || refused.components.length === 0);
});

const MATRIX_KEY = 'movie|plex://movie/5d7768b2';
const H2003_IDS = [63, 64, 65, 66, 67, 68, 69].map(H.loc);

/** The minute's tick with the clock at `at`, once the stand-in room has had time to take what it sent. */
async function tickAt(h, trapTimers, at) {
	h.clock = at;
	trapTimers.fire(60000);
	await h.game._internal.trapsIdle();
	await new Promise((resolve) => setTimeout(resolve, 40));
	await h.game._internal.idle();
}

const sentSince = (h, from) => H.sentChecks(h).slice(from).map((p) => [...p.locations].sort((a, b) => a - b));

// The bug: with a Buffering waiting for the slot's next check, the question said "about 30 minutes
// at this pace" and Give it up "the first title goes out within a minute", while the first title's
// checks reached the room 46 minutes on.
test('the owner gives up a friend\'s slot whose Buffering waits for its next check: the question and Give it up name the hold, and the first title reaches the room once it ends', async (t) => {
	const trapTimers = H.handTimers();
	const h = await running(t, { game: { trapTimers } });
	const owner = person(OWNER, 'Owner');
	const { key } = await linked(h, owner, { slot: 'ZackPlex', user: person(ANA, 'Ana') });
	await H.settledPosts(h);
	h.store.bindings.patch(key, { holdMs: 45 * MIN });

	const asked = await slash(owner, 'leave', { slot: 'ZackPlex' });
	assert.ok(asked.content.endsWith(' Open now: 3 titles (23 checks). Buffering holds the first title\'s checks for 45 minutes, and the rest take about 30 minutes after that.'), asked.content);
	const give = press(asked.components[0].toJSON().components[0].custom_id, OWNER);
	await buttons.handle(give, null, null, {});
	const start = h.clock;
	const due = start + 46 * MIN;
	assert.strictEqual(give.calls[1][1].content, `${LEAVE_ICON} \`ZackPlex\` is leaving: Buffering holds the first title's checks for 45 minutes, so they reach the room about <t:${Math.floor(due / 1000)}:t>.`);
	await h.game._internal.idle();
	const head = `${LEAVE_ICON} \`ZackPlex\` started leaving <t:${Math.floor(start / 1000)}:R>:`;
	const waiting = (await slash(owner, 'leave', { slot: 'ZackPlex' })).content;
	assert.ok(waiting.startsWith(`${head} 0 titles (0 checks) sent, 3 open titles to go, the next <t:`) && waiting.endsWith(':R>, and Buffering holds its checks for 45 minutes.'), waiting);

	const before = H.sentChecks(h).length;
	await tickAt(h, trapTimers, start + MIN);
	assert.deepStrictEqual(h.store.bindings.get(key).held, H.MATRIX.ids, 'the first title, held whole');
	assert.strictEqual((await slash(owner, 'leave', { slot: 'ZackPlex' })).content,
		`${head} 1 title (9 checks) sent, 2 open titles to go; Buffering pauses it until <t:${Math.floor(due / 1000)}:t>, and the next title goes 15 minutes after that.`);
	await tickAt(h, trapTimers, due - MIN);
	assert.strictEqual(H.sentChecks(h).length, before, 'nothing reaches the room before the time Give it up named');
	await tickAt(h, trapTimers, due);
	await H.waitFor(() => H.sentChecks(h).length > before, 'the held title');
	assert.deepStrictEqual(sentSince(h, before), [H.MATRIX.ids], 'the first title, whole, once the hold ends');
	await tickAt(h, trapTimers, due + 15 * MIN);
	await tickAt(h, trapTimers, due + 30 * MIN);
	await H.waitFor(() => H.sentChecks(h).length >= before + 3, 'the rest');
	assert.deepStrictEqual(sentSince(h, before + 1), [H.HALLOWEEN.ids, H2003_IDS], 'the rest within the 30 minutes the question gave');
});

// The bug: with one open title whose rights were out, the question and the status line read "1 title
// (9 checks), each waiting for its rights, the first back".
test('the owner gives up a friend\'s slot whose one open title waits for its rights: the question, Give it up and the status line read the singular', async (t) => {
	const trapTimers = H.handTimers();
	const h = await running(t, { game: { trapTimers } });
	const owner = person(OWNER, 'Owner');
	const { key } = await linked(h, owner, { slot: 'ZackPlex', user: person(ANA, 'Ana') });
	for (const title of [H.HALLOWEEN.key, 'movie|rk:2003']) await h.game.creditManual(key, title);
	await H.waitFor(() => [...H.HALLOWEEN.ids, ...H2003_IDS].every((id) => h.server.checkedOf(1).has(id)), 'both Halloweens in the room');
	await h.game._internal.idle();
	await H.settledPosts(h);
	const back = h.clock + 45 * MIN;
	h.store.bindings.patch(key, { expired: { [MATRIX_KEY]: back } });
	const rights = `waiting for its rights, back <t:${Math.floor(back / 1000)}:R>`;

	const asked = await slash(owner, 'leave', { slot: 'ZackPlex' });
	assert.ok(asked.content.endsWith(` Open now: 1 title (9 checks), ${rights}.`), asked.content);
	const give = press(asked.components[0].toJSON().components[0].custom_id, OWNER);
	await buttons.handle(give, null, null, {});
	const start = h.clock;
	assert.strictEqual(give.calls[1][1].content, `${LEAVE_ICON} \`ZackPlex\` is leaving: its one open title waits for its rights, back <t:${Math.floor(back / 1000)}:R>.`);
	await h.game._internal.idle();

	const before = H.sentChecks(h).length;
	await tickAt(h, trapTimers, start + MIN);
	assert.strictEqual((await slash(owner, 'leave', { slot: 'ZackPlex' })).content,
		`${LEAVE_ICON} \`ZackPlex\` started leaving <t:${Math.floor(start / 1000)}:R>: 0 titles (0 checks) sent, 1 open title to go, ${rights}.`);
	await tickAt(h, trapTimers, back - MIN);
	assert.strictEqual(H.sentChecks(h).length, before, 'nothing while its rights are out');
	await tickAt(h, trapTimers, back);
	await H.waitFor(() => H.sentChecks(h).length > before, 'the title');
	assert.deepStrictEqual(sentSince(h, before), [H.MATRIX.ids], 'it goes once its rights are back');
});
