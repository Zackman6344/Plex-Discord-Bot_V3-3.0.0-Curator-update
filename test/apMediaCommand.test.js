// commands/apmedia.js: /apmedia and !apmedia, from what is typed to the game call and the reply.
//
// What has to hold: nothing runs while apMediaEnabled is off; the owner-only subcommands, and
// acting for somebody else, need a configured ownerId; every reply but the apworld's is private on
// slash, a second reply included (the adapter would post it publicly), and no reply pings or runs
// past 2,000 characters; the YAML options parse the same from `key="a value"` text and from slash
// options, the bot alone fills in the Plex account and Discord id, and nobody's list is filtered by
// somebody else's history; a YAML attached to yaml is fetched from Discord's file server only, up to
// 8 MB and within 15 s, its settings reach the builder with the typed options on top, a list from
// before the bot saved its list settings waits for the command to say what to pick, and one build
// per person covers the download; what a file names that the library lacks comes back escaped or as code, and
// a finished YAML over 8 MB is refused rather than sent; a check's time reads as 1h30m, @1h30m or 1:30:00, and a whole list title
// is never split at its "at"; a check, a Wild Ticket or a Fast Forward goes only to a title named in
// full, and one of a playlist part's songs names the part in full by the game's own rule; a part's
// list row names its first three songs and its title choice its first one or two, inside Discord's
// limits; words after an unquoted slot= that the command does not read spend and count nothing, in ff,
// snackbar, redeem and check alike, and a lone slot= may come first (a single quote it opens, curly
// too, gives the slot the words up to the one that closes it, unless the value already names a
// slot the command would take); the Snack Bar sells what its
// menu names, by the items' own two-word names too, a slot named like an item is that slot, and
// "remote" before one of your slot names is the item alone; an empty list view keeps
// the Buffering line; status shows no Snack Bar for a seed that allows no trades; a file left all
// random still fits its reply; the reply says how each music playlist opens, several split by ;
// build from both forms and from their file attached again, the playlist autocomplete completes the
// piece after the last ; inside Discord's limits, and a songs_per_unlock
// typed for a list with none says so; a self-link needs the !ap claim, takes a free one in a read
// room that has the slot and gives it back when the game refuses the link, and never passes
// somebody else's; a player whose slot no read room has is told so, or told who holds its claim in
// the one room not read yet; an unlink of a slot holding progress asks keep or drop first, telling
// the game who asks; the ready and locked views open
// with the Hinted block; a player's own YAML reply carries Send to the owner, unless no owner is set
// or apMediaSendToOwner is false, and the DM says the builder typed the options; the owner may name
// anybody's slot only where the spec lets them, and nobody may while ownerId is blank; the account
// list stays private; the Accept and Decline buttons reach the friend by DM, or the channel asks
// them, without a ping, to open their DMs; a failure shows Plex's error code, never its
// host or the bot's folders; the installed apworld is read from the install dir's custom_worlds;
// autocomplete answers from memory and never waits on Plex; the help says that a song of a locked
// playlist part is skipped in voice. Wave 3: a list row and a Hinted row say a collect checked the
// title and how many checkpoints are left; list and status hand the game the asker on slash only,
// and the key marks, the waiting note and status's waiting-on line read what it gives; the counts
// line names collected done titles and the goal as the game counts it; status shows a polite exit
// and the Plex playlists line, which names a list whose open titles or songs Plex holds none of and
// after a failed update says whether the bot tries again within 3 minutes or at the next change;
// leave is the owner's, asks first with buttons kept for them, says when Buffering or the rights let
// the first title out, whichever is later, in the singular while one title is open, and shows how
// far a leave got; /apmedia stays within 3,719 characters and 17 subcommands.
//
// Harness: the real command module driven through slashRegistry.buildQueryString and
// interactionAdapter.adaptInteraction as app/music.js does (the slash()/prefix() fakes of
// test/bookCommand.test.js), with a recording stand-in for helpers/apMediaGame.js (its findEntry
// keeps the real one's order: a code, the whole title, a movie's title alone, then any part), the
// YAML builder, the apworld builder and the file download's fetch swapped in through the command's
// _internal.use (a fetch stand-in answers with a Response, so nothing leaves the machine); the real
// helpers/apMediaButtons.js; the real config module, its fields saved and restored; one test writes
// a real apworld under os.tmpdir() and removes it. The reply to a file naming what the library lacks,
// and the replies about a playlist's songs per unlock, run the real YAML builder over the fake Plex of
// test/fixtures/apmediaPlex, as test/apMediaYaml.test.js does.

const test = require('node:test');
const assert = require('node:assert');
const { Collection, ApplicationCommandOptionType } = require('discord.js');

const config = require('../config/config.js');
const contracts = require('../helpers/apMediaContracts.js');
const slashRegistry = require('../helpers/slashRegistry.js');
const { adaptInteraction } = require('../helpers/interactionAdapter.js');
const buttons = require('../helpers/apMediaButtons.js');
const yamlModule = require('../helpers/apMediaYaml.js');
const { PmsError, createPms } = require('../helpers/apMediaPlex.js');
const { buildLibrary, fakeLongForm, fakeCatalog, fakeBookmarks } = require('./fixtures/apmediaPlex/library.js');
const { createFakePlex } = require('./fixtures/apmediaPlex/fakePms.js');
const apmedia = require('../commands/apmedia.js');
const common = require('../commands/apmedia.js/common.js');
const yamlCommand = require('../commands/apmedia.js/yaml.js');
const { creatorYaml } = require('./fixtures/apmedia/creatorYaml.js');

const OWNER = '100000000000000009';
const ANA = '100000000000000001';
const BEN = '100000000000000002';
const G = '200000000000000001';
const CH = '400000000000000001';
const EPHEMERAL = 64;
const NO_PINGS = { parse: [] };
const SUBS = apmedia._internal.SUBCOMMANDS.map((s) => s.name);

const saved = {
	apMediaEnabled: config.apMediaEnabled, archipelagoEnabled: config.archipelagoEnabled, ownerId: config.ownerId,
	apMediaSendToOwner: config.apMediaSendToOwner, archipelagoRolesEnabled: config.archipelagoRolesEnabled, archipelagoRoleName: config.archipelagoRoleName
};
let restore = null;

function clearButtons() {
	buttons._lists.clear();
	buttons._questions.clear();
	buttons._files.clear();
	buttons._sends.clear();
	buttons._leaves.clear();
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
	if (restore) restore();
	restore = null;
	clearButtons();
});

// ---- fakes ------------------------------------------------------------------------------------

function person(id, name, { dm = true } = {}) {
	const sent = [];
	return {
		id,
		username: name,
		sent,
		async send(p) {
			if (!dm) throw new Error('Cannot send messages to this user');
			sent.push(p);
			return {};
		}
	};
}
const owner = () => person(OWNER, 'Owner');
const ana = (opts) => person(ANA, 'Ana', opts);
const ben = () => person(BEN, 'Ben');

function reply(p) {
	return { payload: p, async edit() { return this; } };
}

function prefixMessage(who, query, { mentions = [], attachments = [] } = {}) {
	const calls = [];
	return {
		calls,
		author: who,
		member: { id: who.id, user: who },
		guild: { id: G },
		content: `!apmedia ${query}`,
		mentions: { users: { first: () => mentions[0], get: (id) => mentions.find((u) => u.id === id) } },
		attachments: new Collection(attachments.map((a) => [a.id, a])),
		channel: { id: CH, name: 'media', async send(p) { calls.push(['send', p]); return reply(p); }, async sendTyping() { calls.push(['typing']); } },
		async reply(p) { calls.push(['reply', p]); return reply(p); }
	};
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

const BOT = { config: { commandPrefix: '!' } };

async function runPrefix(who, query, opts) {
	const m = prefixMessage(who, query, opts);
	await apmedia.command.process(BOT, null, m, query);
	return m.calls;
}

async function runSlash(who, sub, values) {
	const s = slashCall(who, sub, values);
	await apmedia.command.process(BOT, null, s.message, s.query);
	return s.interaction.calls;
}

function first(calls) {
	const hit = calls.find((c) => c[0] === 'reply' || c[0] === 'editReply');
	assert.ok(hit, `a reply: ${JSON.stringify(calls)}`);
	return typeof hit[1] === 'string' ? { content: hit[1] } : hit[1];
}

const label = (e) => `${e.t} (${e.y})`;

function stubGame(over = {}) {
	const calls = [];
	const game = {
		calls,
		accounts: new Map(),
		bindings: [],
		entries: [{ t: 'The Matrix', y: 1999 }, { t: 'Alien', y: 1979 }, { t: 'Breakfast at Tiffany\'s', y: 1961 }],
		lists: {},
		accountOf(userId) {
			calls.push(['accountOf', userId]);
			return game.accounts.get(String(userId)) || null;
		},
		resolveBinding(text, opts) {
			calls.push(['resolveBinding', text, opts]);
			const pool = game.bindings.filter((b) => opts.all === true || b.userId === String(opts.userId));
			const hits = pool.filter((b) => !text || b.key === text || b.slot.toLowerCase() === String(text).toLowerCase());
			if (hits.length === 1) return { ok: true, key: hits[0].key, binding: hits[0] };
			if (hits.length > 1) return { ok: false, message: 'Several slots match.', candidates: hits };
			return { ok: false, message: text ? `No linked Plex Media slot is called \`${text}\`.` : 'No Plex Media slot is linked to you.' };
		},
		// The real game's tiers: an entry key, the whole label, a movie's title alone, then any part of a label.
		findEntry(key, text) {
			calls.push(['findEntry', key, text]);
			const want = String(text).trim().toLowerCase();
			const found = (e) => ({ ok: true, entry: { k: 'movie', t: e.t, y: e.y }, entryKey: `movie|${label(e)}`, title: label(e) });
			const tiers = [(e) => `movie|${label(e)}` === String(text).trim(), (e) => label(e).toLowerCase() === want, (e) => e.t.toLowerCase() === want, (e) => label(e).toLowerCase().includes(want)];
			for (const tier of tiers) {
				const hits = game.entries.filter(tier);
				if (hits.length === 1) return found(hits[0]);
				if (hits.length > 1) return { ok: false, message: 'Several titles match.', candidates: hits.map(label) };
			}
			return { ok: false, message: `Nothing on the list matches **${text}**.` };
		},
		list(key, which, opts) {
			calls.push(['list', key, which, opts]);
			if (game.lists[which]) return game.lists[which];
			const rows = which === 'ready' ? game.entries.map((e) => ({ title: label(e), kind: 'movie', runtime: '2h', hinted: false, hintedFor: [] })) : [];
			return { ok: true, message: '`ZackPlex`: 3 ready.', which, groups: rows.length ? [{ name: 'Movies', kind: 'movie', done: 0, total: 3, rows }] : [] };
		},
		status(target, opts) {
			calls.push(['status', target, opts]);
			return { ok: true, message: 'No Plex Media slot is linked.', reason: null, bindings: [] };
		},
		async creditManual(key, ref, opts) { calls.push(['creditManual', key, ref, opts]); return { ok: true, message: `credited ${ref}` }; },
		async redeem(key, ref) { calls.push(['redeem', key, ref]); return { ok: true, message: `redeemed ${ref}` }; },
		async fastForward(key, ref) { calls.push(['fastForward', key, ref]); return { ok: true, message: `forwarded ${ref}` }; },
		async snackBar(key, opts) { calls.push(['snackBar', key, opts]); return { ok: true, message: `snack bar ${opts.buy}` }; },
		async setAnnounce(key, on) { calls.push(['setAnnounce', key, on]); return { ok: true, message: `announce ${on}` }; },
		async link(args) { calls.push(['link', args]); return { ok: true, message: `Linked \`${args.slot}\` on watch #${args.watchId}.`, warnings: ['No Plex account is linked for them.'], notes: game.notes }; },
		notes: [],
		previews: {},
		// As the real one answers a slot holding nothing an unlink would drop: held null, so the unlink goes ahead.
		async unlinkPreview(key, opts) {
			calls.push(opts === undefined ? ['unlinkPreview', key] : ['unlinkPreview', key, opts]);
			if (game.previews[key]) return game.previews[key];
			const b = game.bindings.find((x) => x.key === key);
			return { ok: true, slot: b ? b.slot : key, userId: b ? b.userId : null, boundAt: 1791400000000, held: null, message: '' };
		},
		async unlink(key, by, opts) {
			calls.push(opts === undefined ? ['unlink', key, by] : ['unlink', key, by, opts]);
			return { ok: true, message: opts && opts.keep ? `Unlinked ${key}, kept.` : `Unlinked ${key}.` };
		},
		async retry(key) { calls.push(['retry', key]); return { ok: true, message: `Reconnecting ${key}.` }; },
		async plexAccounts() { calls.push(['plexAccounts']); return [{ id: 1, name: 'Owner' }, { id: 7, name: 'Friend' }, { id: 8, name: 'Friendly' }]; },
		async linkAccount(userId, args) {
			calls.push(['linkAccount', userId, args]);
			const self = userId === OWNER;
			const account = { accountId: args.accountId, name: args.name, consent: self ? 'granted' : 'pending', implicit: false, linkedAt: 1791500000000, linkedBy: args.by };
			game.accounts.set(userId, account);
			return { ok: true, message: self ? 'Linked.' : 'Linked, waiting for their consent.', account, needsConsent: !self };
		},
		async unlinkAccount(userId) { calls.push(['unlinkAccount', userId]); return { ok: true, message: 'Unlinked their Plex account.' }; },
		slotNames(prefix, userId) { calls.push(['slotNames', prefix, userId]); return [{ name: 'ZackPlex', value: '0::zackplex' }]; },
		titles(key, prefix) { calls.push(['titles', key, prefix]); return Array.from({ length: 30 }, (_, i) => ({ name: `Title ${i}`, value: `movie|rk:${i}` })); }
	};
	return Object.assign(game, over);
}

function stubBuilder(over = {}) {
	const calls = [];
	return Object.assign({
		calls,
		summary: {
			counts: { movie: 2, episode: 0, album: 0, mix: 0, book: 0 }, shows: 0, entries: 2, locations: 20, copies: 2,
			startCopies: 1, wildTickets: 1, startOpen: 1, goalCount: 1, hours: 4, hoursToGoal: 2, fastForwards: 1, remoteControls: 0,
			traps: { buffering: 1, rights_expired: 0, commercial_break: 0, shuffle_mode: 0, rewind: 1, intermission: 0, slow_motion: 0 }, snacks: 15,
			warnings: ['Night *Shift* starts at its first episode'], misses: [{ query: 'Alein_', didYouMean: ['Alien'] }]
		},
		async build(params) {
			calls.push(['build', params]);
			return { yaml: 'name: "Zack"\nPlex Media:\n  goal_percent: 80\n', fileName: 'Zack.yaml', summary: this.summary };
		},
		cachedPlaylistChoices(typed) {
			calls.push(['cachedPlaylistChoices', typed]);
			const lists = [{ rk: 501, title: 'Road Trip', type: 'audio', smart: false, items: 30 }, { rk: 502, title: 'x'.repeat(120), type: 'video', smart: true, items: 0 }];
			return yamlModule._internal.playlistChoices(lists, typed);
		},
		async playlists() { throw new Error('autocomplete must not read Plex'); }
	}, over);
}

function use(over) {
	const parts = { game: stubGame(), builder: stubBuilder(), fetch: async () => { throw new Error('a test fetched without a stand-in'); }, ...over };
	restore = apmedia._internal.use(parts);
	return parts;
}

// ---- gates ------------------------------------------------------------------------------------

test('with apMediaEnabled off every subcommand says so and touches nothing', async () => {
	const { game, builder } = use();
	config.apMediaEnabled = false;
	for (const sub of Object.keys(apmedia._internal.HANDLERS)) {
		const r = first(await runPrefix(owner(), `${sub} x`));
		assert.match(r.content, /Plex Media is turned off.*apMediaEnabled/, sub);
		assert.deepStrictEqual(r.allowedMentions, NO_PINGS);
	}
	assert.deepStrictEqual(game.calls, []);
	assert.deepStrictEqual(builder.calls, []);
});

test('account and apworld need a configured owner, and only the owner passes', async () => {
	const { game } = use({ apworld: { buildApworld() { throw new Error('must not build'); } } });
	config.ownerId = '';
	for (const sub of ['account', 'apworld']) {
		assert.match(first(await runPrefix(owner(), sub)).content, /no owner is set yet: set ownerId first/, sub);
	}
	config.ownerId = OWNER;
	assert.match(first(await runPrefix(ana(), 'account')).content, /^\u26D4 Only the bot owner can see and link Plex accounts\.$/);
	assert.match(first(await runPrefix(ana(), 'apworld')).content, /^\u26D4 Only the bot owner can hand out the apworld\.$/);
	assert.match(first(await runSlash(ana(), 'account', { user: ben(), plex: 'Friend' })).content, /Only the bot owner/);
	assert.deepStrictEqual(game.calls, []);
});

test('acting for somebody else needs the owner: a YAML for someone, a link for someone', async () => {
	const { game, builder } = use();
	assert.match(first(await runSlash(ana(), 'yaml', { name: 'Zack', for: ben() })).content, /Only the bot owner can build a list for someone else/);
	assert.match(first(await runPrefix(ana(), `yaml name=Zack for=<@${BEN}>`)).content, /Only the bot owner can build a list for someone else/);
	assert.match(first(await runSlash(ana(), 'link', { slot: 'BenPlex', user: ben() })).content, /Only the bot owner can link a slot for someone else/);
	assert.match(first(await runPrefix(ana(), `link BenPlex <@${BEN}>`)).content, /Only the bot owner can link a slot for someone else/);
	assert.deepStrictEqual(builder.calls, []);
	assert.ok(!game.calls.some((c) => c[0] === 'link'));
	config.ownerId = '';
	assert.match(first(await runSlash(owner(), 'yaml', { name: 'Zack', for: ben() })).content, /no owner is set yet/, 'strict: a blank ownerId lets nobody act for someone');
	assert.deepStrictEqual(builder.calls, []);
});

test('the owner may name anybody\'s slot for unlink, retry, status, list and check, never for redeem, ff, snackbar or announce', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::benplex', slot: 'BenPlex', userId: BEN, watchId: 0 });
	const allFor = (sub) => game.calls.filter((c) => c[0] === 'resolveBinding').map((c) => c[2].all);
	const cases = [
		['unlink', { slot: 'BenPlex' }],
		['retry', { slot: 'BenPlex' }],
		['status', { slot: 'BenPlex' }],
		['list', { slot: 'BenPlex' }],
		['check', { title: 'The Matrix', slot: 'BenPlex' }],
		['redeem', { title: 'The Matrix', slot: 'BenPlex' }],
		['ff', { title: 'The Matrix', slot: 'BenPlex' }],
		['snackbar', { buy: 'remote-control', slot: 'BenPlex' }],
		['announce', { mode: 'off', slot: 'BenPlex' }]
	];
	for (const [sub, values] of cases) {
		game.calls.length = 0;
		await runSlash(owner(), sub, values);
		assert.deepStrictEqual(allFor(sub), [!['redeem', 'ff', 'snackbar', 'announce'].includes(sub)], `${sub} by the owner`);
		game.calls.length = 0;
		const r = first(await runSlash(ana(), sub, values));
		assert.deepStrictEqual(allFor(sub), [false], `${sub} by a player`);
		assert.match(r.content, /No linked Plex Media slot is called `BenPlex`/, sub);
	}
	game.calls.length = 0;
	await runSlash(owner(), 'list', {});
	assert.deepStrictEqual(allFor('list'), [false], 'with no slot named, even the owner gets their own only one');
});

test('with ownerId blank nobody acts for somebody else: no other slot by name, no other user, no other slot offered', async () => {
	const { game } = use({ monitor: claimsMonitor([]) });
	game.bindings.push({ key: '0::benplex', slot: 'BenPlex', userId: BEN, watchId: 0 }, { key: '0::mine', slot: 'Mine', userId: OWNER, watchId: 0 });
	config.ownerId = '';
	const acted = () => game.calls.filter((c) => ['unlink', 'retry', 'status', 'list', 'creditManual', 'link'].includes(c[0]));
	for (const [sub, values] of [
		['unlink', { slot: 'BenPlex' }],
		['retry', { slot: 'BenPlex' }],
		['status', { slot: 'BenPlex' }],
		['list', { slot: 'BenPlex' }],
		['check', { title: 'The Matrix', slot: 'BenPlex' }]
	]) {
		game.calls.length = 0;
		const r = first(await runSlash(owner(), sub, values));
		assert.match(r.content, /No linked Plex Media slot is called `BenPlex`/, sub);
		assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'resolveBinding').map((c) => c[2].all), [false], sub);
		assert.deepStrictEqual(acted(), [], sub);
	}
	game.calls.length = 0;
	assert.match(first(await runSlash(ana(), 'status', { user: ben() })).content, /Only the bot owner can see someone else's slots, and no owner is set yet/);
	assert.match(first(await runSlash(owner(), 'link', { slot: 'BenPlex', user: ben() })).content, /Only the bot owner can link a slot for someone else, and no owner is set yet/);
	assert.match(first(await runPrefix(owner(), `link BenPlex <@${BEN}>`)).content, /no owner is set yet/);
	assert.deepStrictEqual(acted(), []);
	await runSlash(owner(), 'status', {});
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'status'), [['status', OWNER, { waitingFor: OWNER }]], 'their own slots, not everybody\'s');
	game.calls.length = 0;
	await apmedia.command.slash.autocomplete(focus(owner(), 'list', 'slot', ''));
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'slotNames'), ['slotNames', '', OWNER], 'their own slots offered');
	const t = focus(owner(), 'check', 'title', 'mat', { slot: '0::benplex' });
	await apmedia.command.slash.autocomplete(t);
	assert.deepStrictEqual(t.responded, [[]], 'no titles of somebody else\'s slot');
	assert.ok(!game.calls.some((c) => c[0] === 'titles'));
});

// ---- replies ----------------------------------------------------------------------------------

test('every subcommand but apworld is private on slash', () => {
	const eph = apmedia.command.slash.ephemeral;
	for (const sub of SUBS) {
		assert.strictEqual(eph({ options: { getSubcommand: () => sub } }), sub !== 'apworld', sub);
	}
});

test('say: the first reply answers the defer, a second stays private on slash, nothing pings or runs long, nothing rejects', async () => {
	const s = slashCall(owner(), 'list', {});
	const say = apmedia._internal.makeSay(s.message, { ephemeral: true });
	await say('one');
	await say({ content: `two <@${ANA}> ${'x'.repeat(2100)}` });
	const calls = s.interaction.calls;
	assert.deepStrictEqual(calls.map((c) => c[0]), ['editReply', 'followUp']);
	assert.deepStrictEqual(calls[1][1].flags, EPHEMERAL);
	assert.deepStrictEqual(calls[1][1].allowedMentions, NO_PINGS);
	assert.ok(calls[1][1].content.length <= 2000);
	const pub = slashCall(owner(), 'apworld', {});
	const sayPublic = apmedia._internal.makeSay(pub.message, { ephemeral: false });
	await sayPublic('one');
	await sayPublic('two');
	assert.strictEqual(pub.interaction.calls[1][1].flags, undefined);
	const broken = apmedia._internal.makeSay({ async reply() { throw new Error('gone'); } });
	assert.strictEqual(await broken('x'), null);
	const m = prefixMessage(ana(), 'list');
	const sayPrefix = apmedia._internal.makeSay(m, { ephemeral: true });
	await sayPrefix('one');
	await sayPrefix('two');
	assert.deepStrictEqual(m.calls.map((c) => c[0]), ['reply', 'send']);
});

test('the bare command and ? show the sub-help, which fits an embed; an unknown word suggests the near one', async () => {
	use();
	for (const q of ['', '?', 'help']) {
		const m = prefixMessage(ana(), q);
		await apmedia.command.process(BOT, null, m, q);
		const embed = m.calls[0][1].embeds[0].data;
		assert.ok(embed.description.length <= 4096);
		assert.match(embed.description, /apmedia yaml name=You/);
	}
	assert.match(first(await runPrefix(ana(), 'staus')).content, /Unknown \/apmedia command "staus"\. Did you mean `!apmedia status`\?/);
	assert.match(first(await runPrefix(ana(), 'constructor')).content, /Unknown \/apmedia command/);
});

test('the help embed fits 4,096 characters at a five-character prefix and names /apmedia help', () => {
	const help = apmedia._internal.helpEmbed({ config: { commandPrefix: '!!!!!' } }).data.description;
	assert.ok(help.length <= 4096, `${help.length} characters`);
	assert.ok(help.includes('Everything works as `/apmedia ...` too, and `/apmedia help` shows this to you alone.'), help);
	const spec = apmedia._internal.SUBCOMMANDS[apmedia._internal.SUBCOMMANDS.length - 1];
	assert.deepStrictEqual(spec, { name: 'help', description: 'Every /apmedia command, shown only to you' });
	assert.match(apmedia.command.usage, /\|help>$/);
});

test('slot names reach a reply in a code span, titles escaped, and the reply never pings', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	game.lists.ready = {
		ok: true, message: '`Za\'ck`: 1 ready.', which: 'ready',
		groups: [{ name: 'Movies *x*', kind: 'movie', done: 0, total: 1, rows: [{ title: '_Hidden_ <@&123>', kind: 'movie', runtime: '1h', hinted: true, hintedFor: ['Bo`b'] }] }]
	};
	const r = first(await runSlash(ana(), 'list', {}));
	assert.match(r.content, /\*\*Movies \\\*x\\\*\*\*/);
	assert.match(r.content, /\\_Hidden\\_/);
	assert.match(r.content, /hinted for `Bo'b`/);
	assert.deepStrictEqual(r.allowedMentions, NO_PINGS);
});

// ---- yaml -------------------------------------------------------------------------------------

test('yaml from prefix text: key=value pairs, double or curly quotes, a bare name, the bot filling in account and id', async () => {
	const { builder, game } = use();
	game.accounts.set(ANA, { accountId: 7, name: 'Friend', consent: 'granted', implicit: false });
	await runPrefix(ana(), 'yaml name=Zack movies=10 titles="Alien; Aliens" unwatched=false time_movies=off goal-percent=70');
	assert.deepStrictEqual(builder.calls[0][1], {
		name: 'Zack', movies: '10', titles: 'Alien; Aliens', unwatched: 'false', timeMovies: 'off', goalPercent: '70', accountId: 7, discordUserId: ANA
	});
	await runPrefix(ana(), 'yaml Zack titles=\u201CBreakfast at Tiffany\'s; Heat\u201D');
	assert.deepStrictEqual(builder.calls[1][1], { name: 'Zack', titles: 'Breakfast at Tiffany\'s; Heat', accountId: 7, discordUserId: ANA });
	assert.strictEqual(typeof builder.calls[1][1].discordUserId, 'string');
});

test('yaml refuses what it cannot read before the builder runs', async () => {
	const { builder } = use();
	const said = async (q) => first(await runPrefix(ana(), q)).content;
	assert.match(await said('yaml name=Zack moovies=3'), /I do not know the option moovies\. The options are: name, preset/);
	assert.match(await said('yaml name=Zack accountId=1'), /accountId is filled in by the bot from the linked Plex account; leave it out\./);
	assert.match(await said('yaml name=Zack account=1'), /^account is filled in by the bot from the linked Plex account; leave it out\./);
	assert.match(await said('yaml name=Zack discord=1'), /discord is filled in by the bot with the Discord id of the person the list is for; leave it out\./);
	assert.match(await said('yaml name=Zack Discord_User_Id=1'), /^Discord\\_User\\_Id is filled in by the bot with/, 'the key is shown as typed, its Markdown escaped');
	assert.match(await said('yaml name=Zack movies=3 movies=4'), /movies is given twice/);
	assert.match(await said('yaml Zack Plex movies=3'), /Write each option as key=value/);
	assert.match(await said('yaml movies=3'), /Give the list a slot name/);
	assert.match(await said('yaml name=Zack for=Ben'), /for= takes a mention/);
	assert.deepStrictEqual(builder.calls, []);
});

test('yaml from slash options: kebab-case names, numbers and booleans as Discord sends them, and more= for the rest', async () => {
	const { builder } = use();
	await runSlash(ana(), 'yaml', {
		name: 'Zack', preset: 'mixed', movies: 4, unwatched: false, 'max-episodes': 12, 'time-books': 0, 'tv-unlock': 'season',
		'episodes-per-unlock': 2, playlist: '501', more: 'label="Horror month" starting_unlocks=5 strict=true'
	});
	assert.deepStrictEqual(builder.calls[0][1], {
		name: 'Zack', preset: 'mixed', movies: 4, unwatched: false, maxEpisodes: 12, timeBooks: 0, tvUnlock: 'season', episodesPerUnlock: 2,
		playlist: '501', label: 'Horror month', startingUnlocks: '5', strict: 'true', accountId: null, discordUserId: ANA
	});
	assert.match(first(await runSlash(ana(), 'yaml', { name: 'Zack', more: 'name=Other' })).content, /do not know the option name/);
	assert.match(first(await runSlash(ana(), 'yaml', { name: 'Zack', movies: 3, more: 'movies=4' })).content, /movies is given twice/);
	assert.match(first(await runSlash(ana(), 'yaml', { name: 'Zack', more: `for=<@${BEN}>` })).content, /do not know the option for/);
	assert.strictEqual(builder.calls.length, 1);
	await runSlash(ana(), 'yaml', { name: 'Zack', more: 'checkpoint_items=anything locked_watches=ignore wild_tickets=0' });
	assert.deepStrictEqual(builder.calls[1][1], { name: 'Zack', checkpointItems: 'anything', lockedWatches: 'ignore', wildTickets: '0', accountId: null, discordUserId: ANA });
	await runSlash(ana(), 'yaml', { name: 'Zack', more: 'trap_percentage=20 snack_variety=false fast_forwards=3 remote-controls=0 snack_bar_trades=1 snack_bar_price=5 rewind_weight=4 slow_motion_weight=0' });
	assert.deepStrictEqual(builder.calls[2][1], {
		name: 'Zack', trapPercentage: '20', snackVariety: 'false', fastForwards: '3', remoteControls: '0', snackBarTrades: '1', snackBarPrice: '5',
		rewindWeight: '4', slowMotionWeight: '0', accountId: null, discordUserId: ANA
	}, 'the item and trap options arrive as the other game options do');
	const more = apmedia._internal.SUBCOMMANDS.find((s) => s.name === 'yaml').options.find((o) => o.name === 'more');
	assert.match(more.description, /key=value/);
	assert.strictEqual(more.autocomplete, true);
	assert.match(first(await runSlash(ana(), 'yaml', { name: 'Zack', more: 'traps=5' })).content, /The options are: .*, trap_percentage, buffering_weight, .*, slow_motion_weight, for\./, 'a wrong key lists every key');
	assert.ok(more.description.length <= 100);
});

test('more: completion offers the keys not given yet, then the values of the key being typed', () => {
	const yamlCommand = require('../commands/apmedia.js/yaml.js');
	const offered = (typed) => yamlCommand.moreChoices(typed).map((c) => c.value);
	assert.deepStrictEqual(offered(''), yamlCommand.MORE_KEYS.map((key) => `${key}=`));
	assert.strictEqual(yamlCommand.MORE_KEYS.length, 24);
	assert.deepStrictEqual(offered('trap_percentage=20 snack'),
		['trap_percentage=20 snack_variety=', 'trap_percentage=20 snack_bar_trades=', 'trap_percentage=20 snack_bar_price=']);
	assert.deepStrictEqual(offered('strict='), ['strict=true', 'strict=false']);
	assert.deepStrictEqual(offered('locked_watches=i'), ['locked_watches=ignore']);
	assert.deepStrictEqual(offered('trap_percentage=1'), ['trap_percentage=1', 'trap_percentage=100']);
	assert.deepStrictEqual(offered('label="My '), []);
	assert.deepStrictEqual(offered('x'.repeat(101)), []);
	assert.ok(!offered('timesanity_strict=true ').some((v) => /strict=$/.test(v)), 'a given key is not offered again');
	assert.ok(!offered('wild_tickets=3 ').includes('wild_tickets=3 wild_tickets='));
	for (const typed of ['', 'strict=', 'trap_percentage=1', 'locked_watches=', 'snack_variety=', 'label=x ']) {
		for (const choice of yamlCommand.moreChoices(typed)) {
			assert.strictEqual(choice.name, choice.value);
			assert.ok(choice.value.length >= 1 && choice.value.length <= 100);
			if (!choice.value.endsWith('=')) assert.strictEqual(yamlCommand.parsePairs(choice.value, { allowName: false, allowFor: false }).error, undefined, choice.value);
		}
	}
});

test('MORE_KEYS holds every world option that has no slash option of its own, and only KEYS keys', () => {
	const yamlCommand = require('../commands/apmedia.js/yaml.js');
	const slashed = new Set(apmedia._internal.SUBCOMMANDS.find((s) => s.name === 'yaml').options.map((o) => yamlCommand.KEYS[common.normKey(o.name)]).filter(Boolean));
	const more = new Set(yamlCommand.MORE_KEYS.map((key) => yamlCommand.KEYS[common.normKey(key)]));
	for (const key of yamlCommand.MORE_KEYS) assert.ok(yamlCommand.KEYS[common.normKey(key)], `${key} is a KEYS key`);
	for (const key of Object.keys(contracts.OPTIONS)) {
		const canonical = yamlCommand.KEYS[common.normKey(key)];
		if (!slashed.has(canonical)) assert.ok(more.has(canonical), `${key} is offered through more`);
	}
});

test('the autocomplete handler answers the more field', async () => {
	use();
	const i = focus(ana(), 'yaml', 'more', 'strict=');
	await apmedia.command.slash.autocomplete(i);
	assert.deepStrictEqual(i.responded, [[{ name: 'strict=true', value: 'strict=true' }, { name: 'strict=false', value: 'strict=false' }]]);
});

// The bug: a backtick in a slot name became a quote inside the suggested command, which then
// named another slot.
test('a command a reply suggests keeps a slot name or a typed name exact, backticks and all', async () => {
	use({ monitor: claimsMonitor([]) });
	const made = first(await runSlash(ana(), 'yaml', { name: 'Za`ck' }));
	assert.match(made.content, /Once the seed is up, ``\/apmedia link Za`ck`` links the slot and claims it for you\./);
	const refused = first(await runSlash(ana(), 'link', { slot: 'Za`ck' }));
	assert.match(refused.content, /Claim the slot first: ``!ap claim Za`ck`` shows it is yours/);
	assert.strictEqual(first(await runPrefix(owner(), 'account Fr`iend')).content, 'Name who to link it to: ``!apmedia account @someone Fr`iend``.');
});

test('yaml reads only the account of the person the list is for, and only with their consent', async () => {
	const { builder, game } = use();
	const params = () => builder.calls[builder.calls.length - 1][1];
	await runSlash(ana(), 'yaml', { name: 'Zack' });
	assert.deepStrictEqual([params().accountId, params().discordUserId], [null, ANA], 'no account: none, so the builder asks for unwatched=false');
	game.accounts.set(ANA, { accountId: 7, consent: 'pending', implicit: false });
	await runSlash(ana(), 'yaml', { name: 'Zack' });
	assert.strictEqual(params().accountId, null, 'a link waiting for consent is not read');
	game.accounts.set(ANA, { accountId: 7, consent: 'granted', implicit: false });
	await runSlash(ana(), 'yaml', { name: 'Zack' });
	assert.strictEqual(params().accountId, 7);
	game.accounts.set(OWNER, { accountId: 1, consent: 'granted', implicit: true });
	await runSlash(owner(), 'yaml', { name: 'Boss' });
	assert.deepStrictEqual([params().accountId, params().discordUserId], [1, OWNER], 'the owner is the server owner\'s account');
	await runSlash(owner(), 'yaml', { name: 'Bennie', for: ben() });
	assert.deepStrictEqual([params().accountId, params().discordUserId], [null, BEN], 'never the owner\'s history for someone else');
	assert.ok(game.calls.some((c) => c[0] === 'accountOf' && c[1] === BEN));
});

test('yaml attaches the file and answers with the summary, escaped, and the next steps', async () => {
	const { builder } = use();
	const r = first(await runSlash(ana(), 'yaml', { name: 'Zack' }));
	assert.deepStrictEqual(r.files.map((f) => f.name), ['Zack.yaml']);
	assert.strictEqual(r.files[0].attachment.toString('utf8'), 'name: "Zack"\nPlex Media:\n  goal_percent: 80\n');
	assert.match(r.content, /^\u{1F4DD} `Zack`: your list, attached as `Zack\.yaml`\./u);
	assert.match(r.content, /2 entries \(2 movies\), 20 locations, about 4 h\./);
	assert.match(r.content, /goal: finish 1 of 2 \(about 2 h\)\.\nItems: 1 Fast Forward, 2 traps \(1 Buffering, 1 Rewind\), 15 snacks\.\n/, 'what the list holds, after the start and the goal');
	assert.match(r.content, /Night \\\*Shift\\\* starts/);
	assert.match(r.content, /Not found: Alein\\_ \(did you mean \*\*Alien\*\*\?\)/);
	assert.match(r.content, /\nNext: press Send to the owner, or send them this file yourself\. Once the seed is up, `\/apmedia link Zack` links the slot and claims it for you\.\n/);
	assert.match(r.content, /visible to the whole room and on the public tracker/);
	assert.deepStrictEqual(r.allowedMentions, NO_PINGS);
	const mine = first(await runSlash(owner(), 'yaml', { name: 'Bennie', for: ben() }));
	assert.match(mine.content, /a list for <@100000000000000002>/);
	assert.match(mine.content, /Players folder/);
	builder.build = async () => { throw new Error(yamlModule.ACCOUNT_FIX); };
	assert.strictEqual(first(await runSlash(ana(), 'yaml', { name: 'Zack' })).content, `\u274C ${yamlModule.ACCOUNT_FIX.replace('unwatched=false.', '`unwatched:false`.')}`,
		'the option as the slash command spells it');
	assert.match(first(await runSlash(owner(), 'yaml', { name: 'Bennie', for: ben() })).content, /<@100000000000000002> has no Plex account linked with their consent/);
});

const sendToken = (r) => /^apmedia:send:(.+)$/.exec(r.components[0].toJSON().components[0].custom_id)[1];

test('a player\'s own YAML reply carries Send to the owner, holding the file, the summary and, for a file, its head and plando lines', async () => {
	const { builder } = use();
	const r = first(await runSlash(ana(), 'yaml', { name: 'Zack' }));
	assert.deepStrictEqual(r.components.map((row) => row.toJSON().components.map((b) => b.label)), [['Send to the owner']]);
	const held = buttons._files.get(sendToken(r));
	assert.deepStrictEqual({ ...held, buffer: held.buffer.toString('utf8'), at: 0 }, {
		userId: ANA, name: 'Zack.yaml', buffer: 'name: "Zack"\nPlex Media:\n  goal_percent: 80\n', slot: 'Zack',
		lines: yamlModule.summaryHead(builder.summary), head: null, plando: null, at: 0, sent: false
	});
	const again = first(await runPrefix(ana(), 'yaml name=Zack2'));
	assert.strictEqual(buttons._files.size, 1, 'the newest list of a builder replaces the one before');
	assert.strictEqual(buttons._files.get(sendToken(again)).slot, 'Zack2');

	const asked = creatorYaml({ plando_items: '[{items: {Wild Ticket: 1}, locations: [Check 1]}]' }, { top: ['requires:', '  version: 0.6.8', '  plando: Items, none,  bosses'] });
	restore();
	use({ fetch: fileFetch(asked) });
	const fromFile = first(await runSlash(ana(), 'yaml', { file: attachment('Zack.yaml', asked) }));
	const kept = buttons._files.get(sendToken(fromFile));
	assert.deepStrictEqual([kept.head, kept.plando], ['\u{1F4C4} Settings from `Zack.yaml`.', 'items, bosses']);
	const none = creatorYaml({}, { top: ['requires:', '  version: 0.6.8', '  plando: none'] });
	restore();
	use({ fetch: fileFetch(none) });
	assert.strictEqual(buttons._files.get(sendToken(first(await runSlash(ana(), 'yaml', { file: attachment('Zack.yaml', none) })))).plando, null, 'plando: none asks for no module');
});

// The review's bug: the owner's DM repeated the builder's own line, "the options you typed".
test('Send to the owner holds the file line as the owner reads it: the options they typed', async () => {
	use({ fetch: fileFetch(CREATOR) });
	const typedLine = '\u{1F4C4} Settings from `Zack.yaml`; the options they typed replace the file\'s.';
	const r = first(await runSlash(ana(), 'yaml', { file: attachment('Zack.yaml', CREATOR), movies: 10 }));
	assert.match(r.content, /\n\u{1F4C4} Settings from `Zack\.yaml`; the options you typed replace the file's\.\n/u, 'the reply speaks to its builder');
	assert.strictEqual(buttons._files.get(sendToken(r)).head, typedLine);
	const dms = [];
	const client = { users: { async fetch(id) { return { id, async send(p) { dms.push([id, p.content]); return {}; } }; } } };
	const press = { customId: `apmedia:send:${sendToken(r)}`, user: { id: ANA }, async deferUpdate() {}, async editReply() {}, async reply() {}, async update() {}, async followUp() {} };
	assert.strictEqual(await buttons.handle(press, null, client, {}), true);
	assert.deepStrictEqual(dms.map(([id, content]) => [id, content.split('\n')[1]]), [[OWNER, typedLine]]);
	const typed = first(await runPrefix(ana(), 'yaml movies=10', { attachments: [attachment('Zack.yaml', CREATOR)] }));
	assert.match(typed.content, /; the options you typed replace the file's\./);
	assert.strictEqual(buttons._files.get(sendToken(typed)).head, typedLine, 'the prefix form too');
});

test('no Send to the owner on the owner\'s own list, a list for someone, with no owner set or with the button turned off; the next step says what to do', async () => {
	use();
	const next = (r) => r.content.split('\n').find((line) => line.startsWith('Next: '));
	const own = first(await runSlash(owner(), 'yaml', { name: 'Boss' }));
	assert.strictEqual(own.components, undefined);
	assert.strictEqual(next(own), 'Next: put the file in Archipelago\'s Players folder before you generate. Once the seed is up, `/apmedia link Boss` links the slot and claims it for you.');
	const theirs = first(await runSlash(owner(), 'yaml', { name: 'Bennie', for: ben() }));
	assert.strictEqual(theirs.components, undefined);
	assert.strictEqual(next(theirs), `Next: put the file in Archipelago's Players folder before you generate. Once the seed is up, <@${BEN}> links the slot with \`/apmedia link Bennie\`, which claims it for them (or you link it for them).`);
	const plain = 'Next: send this file to the bot owner. Once the seed is up, `/apmedia link Zack` links the slot and claims it for you.';
	config.apMediaSendToOwner = false;
	const off = first(await runSlash(ana(), 'yaml', { name: 'Zack' }));
	assert.deepStrictEqual([off.components, next(off)], [undefined, plain]);
	config.apMediaSendToOwner = true;
	config.ownerId = '';
	const nobody = first(await runSlash(ana(), 'yaml', { name: 'Zack' }));
	assert.deepStrictEqual([nobody.components, next(nobody)], [undefined, plain]);
	assert.strictEqual(buttons._files.size, 0, 'nothing is held without a button');
});

// Discord refuses an upload over the server's limit (10 MiB without boosts), and say() only logs a
// refused reply, so the player would hear nothing back.
test('a finished YAML over 8 MB is answered with a refusal instead of an upload Discord would refuse', async () => {
	const { builder } = use();
	const { REPLY_FILE_MAX } = yamlCommand;
	assert.strictEqual(REPLY_FILE_MAX, 8 * 1024 * 1024);
	const made = (bytes) => async () => ({ yaml: 'x'.repeat(bytes), fileName: 'Zack.yaml', summary: builder.summary });
	builder.build = made(REPLY_FILE_MAX + 1);
	const over = first(await runSlash(ana(), 'yaml', { name: 'Zack' }));
	assert.strictEqual(over.content, '\u274C The finished YAML would be 8.1 MB, over the 8 MB the bot sends through Discord: build a shorter list.');
	assert.strictEqual(over.files, undefined);
	builder.build = made(Math.round(9.5 * 1024 * 1024));
	assert.match(first(await runSlash(ana(), 'yaml', { name: 'Zack' })).content, /would be 9\.5 MB, over the 8 MB/);
	builder.build = made(REPLY_FILE_MAX);
	assert.strictEqual(first(await runSlash(ana(), 'yaml', { name: 'Zack' })).files[0].attachment.length, REPLY_FILE_MAX, '8 MB itself is sent');
});

// The bug: anyone could start any number of builds at once, and each reads every listing of the
// library and the tracks or episodes of every pick: three at once made 857 Plex requests.
test('yaml builds one list per person at a time, and two at most at once', async () => {
	const { builder } = use();
	const gates = [];
	builder.build = (params) => new Promise((resolve, reject) => gates.push({ params, resolve, reject }));
	const done = (i) => gates[i].resolve({ yaml: 'name: "x"\n', fileName: 'x.yaml', summary: builder.summary });
	const anaFirst = runSlash(ana(), 'yaml', { name: 'Ana' });
	await waitTurns(() => gates.length === 1);
	const anaSecond = runSlash(ana(), 'yaml', { name: 'Ana2' });
	await turns(10);
	assert.strictEqual(gates.length, 1, 'a second build of one person never reaches the builder');
	assert.strictEqual(first(await anaSecond).content, '\u23F3 Your last list is still being built: wait for it, then ask again.');
	const benFirst = runSlash(ben(), 'yaml', { name: 'Ben' });
	await waitTurns(() => gates.length === 2);
	const third = runSlash(owner(), 'yaml', { name: 'Boss' });
	await turns(10);
	assert.strictEqual(gates.length, 2, 'nor a third build while two run');
	assert.strictEqual(first(await third).content, '\u23F3 2 lists are being built right now: try again in a minute.');

	done(0);
	assert.match(first(await anaFirst).content, /`Ana`: your list, attached/);
	gates[1].reject(new Error('years must look like 1990 or 1990-1999.'));
	assert.match(first(await benFirst).content, /years must look like/);
	const again = runSlash(ana(), 'yaml', { name: 'Ana' });
	await waitTurns(() => gates.length === 3);
	done(2);
	assert.match(first(await again).content, /attached/, 'a finished or failed build frees its place');
});

async function turns(n) {
	for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function waitTurns(cond) {
	for (let i = 0; i < 50 && !cond(); i++) await turns(1);
	assert.ok(cond(), 'timed out');
}

// ---- yaml with a file -------------------------------------------------------------------------

const CREATOR = creatorYaml();

function attachment(name, text, over = {}) {
	return {
		id: '300000000000000001',
		name,
		url: `https://cdn.discordapp.com/attachments/${CH}/300000000000000001/${encodeURIComponent(name)}?ex=1&is=2&hm=3`,
		size: Buffer.byteLength(text, 'utf8'),
		contentType: 'application/x-yaml; charset=utf-8',
		...over
	};
}

/** A fetch that answers with the text and records what it was asked. */
function fileFetch(text, { status = 200 } = {}) {
	const calls = [];
	const fetch = async (url, init) => {
		calls.push({ url, init });
		return new Response(text, { status });
	};
	fetch.calls = calls;
	return fetch;
}

test('yaml with a file: its settings reach the builder, the bot fills in the account, and the reply says where they came from', async () => {
	const fetch = fileFetch(CREATOR);
	const { builder, game } = use({ fetch });
	game.accounts.set(ANA, { accountId: 7, name: 'Friend', consent: 'granted', implicit: false });
	const r = first(await runSlash(ana(), 'yaml', { file: attachment('Zack.yaml', CREATOR) }));
	assert.strictEqual(fetch.calls.length, 1);
	assert.strictEqual(fetch.calls[0].url, attachment('Zack.yaml', CREATOR).url);
	const params = builder.calls[0][1];
	assert.deepStrictEqual([params.name, params.preset, params.movies, params.shows, params.albums, params.books, params.titles], ['Zack', 'mixed', 6, 2, 4, 1, 'Alien; Aliens']);
	assert.deepStrictEqual(params.passthrough.map(([key]) => key), ['progression_balancing', 'accessibility', 'goal_percent', 'local_items', 'non_local_items',
		'start_inventory', 'start_hints', 'start_location_hints', 'exclude_locations', 'priority_locations']);
	assert.deepStrictEqual([params.accountId, params.discordUserId], [7, ANA]);
	assert.deepStrictEqual(r.files.map((f) => f.name), ['Zack.yaml']);
	assert.match(r.content, /^\u{1F4DD} `Zack`: your list, attached as `Zack\.yaml`\./u);
	assert.match(r.content, /\n\u{1F4C4} Settings from `Zack\.yaml`\.\n/u);
	assert.match(r.content, /\n\u26A0\uFE0F Left random in your file for Archipelago to roll: Goal Percent \(`goal_percent`\), default 80\. The numbers above use the default\.\n/);
	assert.doesNotMatch(r.content, /replaced by a fresh pick|options you typed/);
	assert.match(r.content, /Once the seed is up, `\/apmedia link Zack` links the slot and claims it for you\./);
	assert.deepStrictEqual(r.allowedMentions, NO_PINGS);
});

test('yaml with a file on the prefix path takes the message\'s attachment, with nothing typed', async () => {
	const { builder } = use({ fetch: fileFetch(CREATOR) });
	const calls = await runPrefix(ana(), 'yaml', { attachments: [attachment('Zack.yaml', CREATOR)] });
	assert.deepStrictEqual([builder.calls[0][1].name, builder.calls[0][1].movies, builder.calls[0][1].discordUserId], ['Zack', 6, ANA]);
	assert.match(first(calls).content, /Settings from `Zack\.yaml`\./);
});

test('options typed with a file replace the file\'s, and the reply says so', async () => {
	const { builder } = use({ fetch: fileFetch(CREATOR) });
	const r = first(await runSlash(ana(), 'yaml', {
		file: attachment('Zack.yaml', CREATOR), name: 'Kim', preset: 'tv', 'goal-percent': 70, more: 'label="Kim\'s picks" wild_tickets=5'
	}));
	const params = builder.calls[0][1];
	assert.deepStrictEqual([params.name, params.preset, params.movies, params.shows, params.albums, params.books], ['Kim', 'tv', 0, 2, 0, 0],
		'the counts the file left at preset follow the typed preset; its number stays');
	assert.deepStrictEqual([params.goalPercent, params.label, params.wildTickets], [70, 'Kim\'s picks', '5']);
	assert.ok(!params.passthrough.some(([key]) => key === 'goal_percent'), 'the typed goal replaces the random one');
	assert.match(r.content, /^\u{1F4DD} `Kim`: your list/u);
	assert.match(r.content, /Settings from `Zack\.yaml`; the options you typed replace the file's\./);
	assert.doesNotMatch(r.content, /Left random in your file/);
	assert.match(r.content, /`\/apmedia link Kim`/);
});

test('a list the bot wrote, attached again, gets fresh titles and the reply says how many it replaced', async () => {
	const movie = (rk) => ({ k: 'movie', id: `rk:${rk}`, rk, t: `Film ${rk}`, y: 2000, d: 6000000 });
	let text = '';
	const { builder } = use({ fetch: async () => new Response(text) });
	text = yamlModule.renderYaml({ name: 'Zack', createdAt: 1794398400, list: { list_preset: 'music' }, entries: [movie(1), movie(2), movie(3)] });
	const r = first(await runSlash(ana(), 'yaml', { file: attachment('Zack.yaml', text) }));
	assert.deepStrictEqual([builder.calls[0][1].preset, builder.calls[0][1].albums, builder.calls[0][1].movies], ['music', 10, 0]);
	assert.match(r.content, /\n\u267B\uFE0F The file's 3 titles were replaced by a fresh pick from Plex\.\n/);
	text = yamlModule.renderYaml({ name: 'Zack', createdAt: 1794398400, entries: [movie(1)] });
	assert.match(first(await runSlash(ana(), 'yaml', { file: attachment('Zack.yaml', text) })).content, /\n\u267B\uFE0F The file's 1 title was replaced by a fresh pick from Plex\.\n/);

	// A list from before the bot saved its list settings says nothing about what to pick.
	text = yamlModule.renderYaml({ name: 'Zack', label: 'Album club', createdAt: 1794398400, entries: [movie(1), movie(2)] }).replace(/^ {2}list_(?!info).*\n/gm, '');
	builder.calls.length = 0;
	assert.match(first(await runSlash(ana(), 'yaml', { file: attachment('Zack.yaml', text) })).content, /^\u274C This list comes from an older version of the bot, which did not save what to pick: /);
	assert.deepStrictEqual(builder.calls, []);
	const typed = first(await runSlash(ana(), 'yaml', { file: attachment('Zack.yaml', text), preset: 'music' })).content;
	assert.deepStrictEqual([builder.calls[0][1].preset, builder.calls[0][1].label, builder.calls[0][1].albums], ['music', 'Album club', undefined], 'the typed preset decides, as without a file');
	assert.match(typed, /Settings from `Zack\.yaml`; the options you typed replace the file's\.\n\u267B\uFE0F The file's 2 titles were replaced/);
});

test('the reply cuts a long file name to 60 characters inside its code span', async () => {
	use({ fetch: fileFetch(CREATOR) });
	const ellipsis = String.fromCharCode(0x2026);
	const name = `${'A'.repeat(70)}.yaml`;
	const r = first(await runSlash(ana(), 'yaml', { file: attachment(name, CREATOR) }));
	assert.ok(r.content.includes(`Settings from \`${'A'.repeat(59)}${ellipsis}\`.`), r.content);
	const shortName = `${'B'.repeat(55)}.yaml`;
	assert.ok(first(await runSlash(ana(), 'yaml', { file: attachment(shortName, CREATOR) })).content.includes(`Settings from \`${shortName}\`.`), 'a name of 60 is shown whole');
});

test('a file the bot cannot use is refused before the builder runs; its text reaches the reply only in a code span', async () => {
	let serve = fileFetch('');
	const { builder } = use({ fetch: (...args) => serve(...args) });
	const said = async (values) => first(await runSlash(ana(), 'yaml', values)).content;
	const other = creatorYaml().replace('game: Plex Media', 'game: "*Clique* <@&123> `x`"');
	serve = fileFetch(other);
	assert.strictEqual(await said({ file: attachment('other.yaml', other) }), '\u274C The file\'s game is `*Clique* <@&123> \'x\'`, and the bot fills in Plex Media lists only.');
	const nameless = creatorYaml().replace('name: Zack\n', '');
	serve = fileFetch(nameless);
	assert.strictEqual(await said({ file: attachment('x.yaml', nameless) }), '\u274C The file has no name: give the slot one with the name option.');
	serve = fileFetch(nameless);
	assert.match(await said({ file: attachment('x.yaml', nameless), name: 'Kim' }), /`Kim`: your list/, 'a typed name stands in for a missing one');
	builder.calls.length = 0;
	serve = fileFetch('gone', { status: 404 });
	assert.strictEqual(await said({ file: attachment('x.yaml', CREATOR) }), '\u274C Discord did not hand over the file (HTTP 404): attach it again.');
	serve = fileFetch(CREATOR);
	assert.strictEqual(await said({ file: attachment('big.yaml', CREATOR, { size: 9 * 1024 * 1024 }) }), '\u274C That file is 9 MB, and the bot reads files up to 8 MB.');
	assert.strictEqual(serve.calls.length, 0, 'a file too big by its own size is never fetched');
	assert.deepStrictEqual(builder.calls, []);
	assert.match(await said({}), /^Give the list a slot name: `!apmedia yaml name=You movies=10`, or attach a YAML from the Archipelago Options Creator\./);
	assert.match(await said({ file: attachment('Zack.yaml', CREATOR), for: ben() }), /Only the bot owner can build a list for someone else/);
	assert.strictEqual(serve.calls.length, 0, 'the owner gate comes before the download');
});

test('a list the bot wrote for someone else is refused under their slot name: the owner adds for, anyone may give it a new name', async () => {
	const movie = (rk) => ({ k: 'movie', id: `rk:${rk}`, rk, t: `Film ${rk}`, y: 2000, d: 6000000 });
	const anas = yamlModule.renderYaml({ name: 'Ana', createdAt: 1794398400, listInfo: { account: 5, discord: ANA }, entries: [movie(1)] });
	let served = anas;
	const { builder, game } = use({ fetch: async () => new Response(served) });
	game.accounts.set(ANA, { accountId: 5, name: 'Ana', consent: 'granted', implicit: false });
	const said = async (who, values = {}) => {
		served = anas;
		return first(await runSlash(who, 'yaml', { file: attachment('Ana.yaml', anas), ...values })).content;
	};
	assert.strictEqual(await said(owner()), `\u274C This list was built for <@${ANA}>. To pick it again for them, add \`for:@them\`. To make it a list of your own, give it a new name with \`name:Name\`.`);
	assert.strictEqual(await said(ben()), `\u274C This list was built for <@${ANA}>. To make it a list of your own, give it a new name with \`name:Name\`.`);
	assert.deepStrictEqual(builder.calls, [], 'nothing is built under the wrong person');
	assert.match(await said(owner(), { for: ana() }), /^\u{1F4DD} `Ana`: a list for <@100000000000000001>, attached/u);
	assert.deepStrictEqual([builder.calls[0][1].discordUserId, builder.calls[0][1].accountId], [ANA, 5]);
	assert.match(await said(ana()), /`Ana`: your list, attached/, 'the person it was built for picks it again');
	assert.match(await said(ben(), { name: 'Ben' }), /`Ben`: your list, attached/, 'under a new name it is a new slot');
	assert.strictEqual(builder.calls[2][1].discordUserId, BEN);
	assert.match(first(await runPrefix(owner(), 'yaml', { attachments: [attachment('Ana.yaml', anas)] })).content, /add `for=@them`\. To make it a list of your own, give it a new name with `name=Name`\.$/);

	// Renamed by hand, it is a new slot; under Ana's slot name it stays hers.
	const renamed = anas.replace('name: "Ana"', 'name: "Ben"');
	const asBen = async (values = {}) => {
		served = renamed;
		return first(await runSlash(ben(), 'yaml', { file: attachment('Ben.yaml', renamed), ...values })).content;
	};
	builder.calls.length = 0;
	assert.match(await asBen(), /^\u{1F4DD} `Ben`: your list, attached/u);
	assert.match(await asBen({ name: 'Ben' }), /^\u{1F4DD} `Ben`: your list, attached/u, 'the name the refusal advises');
	assert.deepStrictEqual(builder.calls.map(([, p]) => p.discordUserId), [BEN, BEN]);
	assert.strictEqual(await asBen({ name: 'Ana' }), `\u274C This list was built for <@${ANA}>. To make it a list of your own, give it a new name with \`name:Name\`.`);
	assert.strictEqual(await said(owner(), { name: 'Ana' }), `\u274C This list was built for <@${ANA}>. To pick it again for them, add \`for:@them\`. To make it a list of your own, `
		+ 'give it a new name with `name:Name`.', 'the owner typing her slot name still needs for:');
	assert.strictEqual(builder.calls.length, 2);

	// A list from before list_info named the slot names it in its first line, so a rename there works too.
	const older = anas.replace('"slot":"Ana",', '');
	const olderAs = async (who, text, values = {}) => {
		served = text;
		return first(await runSlash(who, 'yaml', { file: attachment('list.yaml', text), ...values })).content;
	};
	const olderRenamed = older.replace('name: "Ana"', 'name: "Ben"');
	builder.calls.length = 0;
	assert.match(await olderAs(ben(), olderRenamed), /^\u{1F4DD} `Ben`: your list, attached/u);
	assert.match(await olderAs(ben(), olderRenamed, { name: 'Ben' }), /^\u{1F4DD} `Ben`: your list, attached/u, 'the name the refusal advises');
	assert.deepStrictEqual(builder.calls.map(([, p]) => p.discordUserId), [BEN, BEN]);
	assert.strictEqual(await olderAs(ben(), olderRenamed, { name: 'Ana' }), `\u274C This list was built for <@${ANA}>. To make it a list of your own, give it a new name with \`name:Name\`.`);
	assert.match(await olderAs(owner(), older, { name: 'Ana' }), /^\u274C This list was built for <@100000000000000001>\. To pick it again for them, add `for:@them`\./);
	assert.strictEqual(builder.calls.length, 2);
});

test('the owner\'s own list given to someone else with for: is refused with a fix that fits: a new name', async () => {
	const movie = (rk) => ({ k: 'movie', id: `rk:${rk}`, rk, t: `Film ${rk}`, y: 2000, d: 6000000 });
	const mine = yamlModule.renderYaml({ name: 'Zack', createdAt: 1794398400, listInfo: { account: 1, discord: OWNER }, entries: [movie(1)] });
	const { builder, game } = use({ fetch: async () => new Response(mine) });
	game.accounts.set(ANA, { accountId: 5, name: 'Ana', consent: 'granted', implicit: false });
	const r = first(await runSlash(owner(), 'yaml', { file: attachment('Zack.yaml', mine), for: ana() }));
	assert.strictEqual(r.content, `\u274C This is your own list. To build a new list for <@${ANA}> from it, give it a new name with \`name:Name\`.`);
	assert.match(first(await runSlash(owner(), 'yaml', { file: attachment('Zack.yaml', mine), for: ana(), name: 'Ana' })).content, /^\u{1F4DD} `Ana`: a list for <@100000000000000001>/u);
	assert.deepStrictEqual(builder.calls.map(([, p]) => p.discordUserId), [ANA]);
});

test('a Plex account link that waits for consent says to accept it, not to link the account again', async () => {
	const failing = stubBuilder({ async build() { throw new Error(yamlModule.ACCOUNT_FIX); } });
	const { game } = use({ builder: failing, fetch: fileFetch(CREATOR) });
	game.accounts.set(ANA, { accountId: 7, name: 'Friend', consent: 'pending', implicit: false });
	assert.strictEqual(first(await runSlash(ana(), 'yaml', { name: 'Ana' })).content, '\u274C Leaving out what you have already watched needs your Plex account, and its link '
		+ 'waits for you to accept it in the bot\'s DM (or ask the owner to link it again). Or build the list with `unwatched:false`.');
	const offInFile = '`unwatched:false` (or List: Unwatched Only (`list_unwatched`) set to false in the file).';
	assert.ok(first(await runSlash(ana(), 'yaml', { file: attachment('Zack.yaml', CREATOR) })).content.endsWith(`Or build the list with ${offInFile}`));
	assert.match(first(await runSlash(owner(), 'yaml', { name: 'Ana', for: ana() })).content, /^<@100000000000000001> has not accepted the link to their Plex account yet, so what they watched cannot be left out: they accept it in the bot's DM, or build with `unwatched:false`\.$/);
	game.accounts.delete(ANA);
	assert.strictEqual(first(await runSlash(ana(), 'yaml', { file: attachment('Zack.yaml', CREATOR) })).content, `\u274C ${yamlModule.ACCOUNT_FIX.replace('unwatched=false.', offInFile)}`);
	assert.strictEqual(first(await runPrefix(ana(), 'yaml name=Ana')).content, `\u274C ${yamlModule.ACCOUNT_FIX.replace('unwatched=false.', '`unwatched=false`.')}`,
		'without a file or a pending link, the option as the prefix command spells it');
});

test('a list built while the Plex account link waits for consent says so: nothing watched is known until it is accepted', async () => {
	const { builder, game } = use();
	game.accounts.set(ANA, { accountId: 7, name: 'Friend', consent: 'pending', implicit: false });
	const own = first(await runSlash(ana(), 'yaml', { name: 'Ana' })).content;
	assert.match(own, /\n\u26A0\uFE0F Your Plex account link waits for you to accept it in the bot's DM: until you do, the bot knows nothing you watched\.\n/);
	const theirs = first(await runSlash(owner(), 'yaml', { name: 'Ana', for: ana() })).content;
	assert.match(theirs, /\n\u26A0\uFE0F <@100000000000000001> has not accepted the link to their Plex account yet: until they do, the bot knows nothing they watched\.\n/);
	assert.deepStrictEqual(builder.calls.map(([, p]) => p.accountId), [null, null], 'the waiting account is never read');
	game.accounts.set(ANA, { accountId: 7, name: 'Friend', consent: 'granted', implicit: false });
	assert.doesNotMatch(first(await runSlash(ana(), 'yaml', { name: 'Ana' })).content, /waits for you|not accepted/);
});

test('on the prefix path a screenshot beside the command is left alone: the file is the first text attachment', async () => {
	const shot = { id: '300000000000000009', name: 'screen.png', url: 'https://cdn.discordapp.com/attachments/1/2/screen.png', size: 5000, contentType: 'image/png' };
	const fetch = fileFetch(CREATOR);
	const { builder } = use({ fetch });
	assert.match(first(await runPrefix(ana(), 'yaml name=Ana movies=3', { attachments: [shot] })).content, /^\u{1F4DD} `Ana`: your list/u);
	assert.deepStrictEqual([fetch.calls.length, builder.calls[0][1].movies], [0, '3'], 'a typed build, nothing fetched');
	assert.match(first(await runPrefix(ana(), 'yaml', { attachments: [shot, attachment('Zack.yaml', CREATOR)] })).content, /Settings from `Zack\.yaml`\./);
	assert.match(first(await runPrefix(ana(), 'yaml', { attachments: [attachment('message.txt', CREATOR, { contentType: 'text/plain; charset=utf-8' })] })).content, /Settings from `message\.txt`\./,
		'a long message Discord turned into a text file');
	assert.strictEqual(fetch.calls.length, 2);
	// A pasted note before the YAML, or a .csv, does not stand in for it.
	const note = attachment('message.txt', 'remember the snacks', { id: '300000000000000002', contentType: 'text/plain; charset=utf-8' });
	const csv = attachment('list.csv', 'a,b', { id: '300000000000000003', contentType: 'text/csv' });
	assert.match(first(await runPrefix(ana(), 'yaml', { attachments: [note, csv, attachment('Zack.yaml', CREATOR)] })).content, /Settings from `Zack\.yaml`\./);
	assert.strictEqual(fetch.calls[2].url, attachment('Zack.yaml', CREATOR).url);

	// A short YAML pasted into the message stays message text, and the reply asks for the file.
	const asked = builder.calls.length;
	const pasted = '\u274C The bot reads a YAML only as a file: drag the file into Discord with `!apmedia yaml` as its message, or use `/apmedia yaml file:`.';
	assert.strictEqual(first(await runPrefix(ana(), `yaml\n${CREATOR}`)).content, pasted);
	assert.strictEqual(first(await runPrefix(ana(), `yaml \`\`\`yaml\n${CREATOR}\`\`\``)).content, pasted, 'in a code block too');
	assert.strictEqual(builder.calls.length, asked);
});

test('a reply with many warnings keeps its head, the next step and the tracker line, and counts the lines it left out', async () => {
	const { fitLines, CONTENT_MAX } = yamlCommand;
	assert.strictEqual(CONTENT_MAX, 2000);
	const tail = ['Next: send this file to the bot owner.', 'Every title on the list is visible to the whole room and on the public tracker.'];
	assert.deepStrictEqual(fitLines(['head'], ['a', 'b'], tail), ['head', 'a', 'b', ...tail], 'what fits is sent whole');
	assert.deepStrictEqual(fitLines(['x'.repeat(2100)], [], []), ['x'.repeat(2100)], 'with no line to leave out, nothing is counted');
	const middle = Array.from({ length: 40 }, (_, i) => `${i} ${'w'.repeat(100)}`);
	const fit = fitLines(['head'], middle, tail);
	assert.ok(fit.join('\n').length <= CONTENT_MAX, String(fit.join('\n').length));
	assert.deepStrictEqual(fit.slice(-2), tail);
	const shown = fit.length - 4;
	assert.deepStrictEqual(fit.slice(1, 1 + shown), middle.slice(0, shown), 'the first lines, in order');
	assert.strictEqual(fit[fit.length - 3], `\u2026 and ${40 - shown} more lines not shown.`);
	assert.ok(fitLines(['head'], [...middle.slice(0, shown), 'x'.repeat(5000)], tail).includes('\u2026 and 1 more line not shown.'), 'one line too long to fit is counted');
	assert.deepStrictEqual(fitLines(['head'], ['x'.repeat(2500), 'a', 'b'], tail), ['head', 'a', 'b', '\u2026 and 1 more line not shown.', ...tail],
		'a line too long to fit does not hide the short ones after it');
	const skipped = fitLines(['head'], ['x'.repeat(1900), ...middle], tail);
	assert.ok(skipped.join('\n').length <= CONTENT_MAX && skipped[1] === middle[0], 'the lines after it fill the room');
	assert.strictEqual(skipped[skipped.length - 3], `\u2026 and ${41 - (skipped.length - 4)} more lines not shown.`, 'the count takes in the line left out');

	const loud = stubBuilder();
	loud.summary = { ...loud.summary, warnings: Array.from({ length: 30 }, (_, i) => `Warning ${i}: ${'x'.repeat(80)}`) };
	use({ builder: loud });
	const r = first(await runSlash(ana(), 'yaml', { name: 'Ana' }));
	assert.ok(r.content.length <= CONTENT_MAX && !r.content.endsWith('\u2026'), 'never clipped by say()');
	assert.match(r.content, /more lines not shown\.\nNext: press Send to the owner, or send them this file yourself\. .*\nEvery title on the list is visible to the whole room and on the public tracker\.$/);
});

// An earlier check measured it: a Creator file with Random ticked on all 25 game options, from a
// player whose Plex link waits for consent, made a reply whose head and tail alone passed 2,000
// characters, and say() clipped the line about the public tracker.
test('a file with every game option random names six of them and counts the rest, in a line the reply may leave out', async () => {
	const { RANDOM_SHOWN, CONTENT_MAX } = yamlCommand;
	const warn = String.fromCharCode(0x26a0, 0xfe0f);
	// Songs per Unlock is the one game option a file cannot leave random: the bot cuts the playlist by it.
	const random = Object.fromEntries(Object.keys(contracts.OPTIONS).filter((key) => key !== 'songs_per_unlock').map((key) => [key, 'random']));
	assert.strictEqual(Object.keys(random).length, 28);
	const text = creatorYaml(random, { name: 'ABCDEFGHIJKLMNOP' });
	const file = attachment(`${'a-long-file-name-'.repeat(5)}.yaml`, text);
	const { game, builder } = use({ fetch: fileFetch(text) });
	game.accounts.set(ANA, { accountId: 7, name: 'Friend', consent: 'pending', implicit: false });
	const r = first(await runSlash(ana(), 'yaml', { file }));
	const shown = ['starting_unlocks', 'goal_percent', 'tv_unlock', 'episodes_per_unlock', 'locked_watches', 'wild_tickets'];
	assert.strictEqual(shown.length, RANDOM_SHOWN);
	const line = `${warn} Left random in your file for Archipelago to roll: `
		+ `${shown.map((key) => `${contracts.SETTING_NAMES[key]} (\`${key}\`), default ${contracts.OPTIONS[key].default}`).join('; ')}; and 22 more. `
		+ 'The numbers above use the defaults.';
	assert.ok(r.content.split('\n').includes(line), r.content);
	assert.ok(r.content.length <= CONTENT_MAX);

	builder.summary = { ...builder.summary, warnings: Array.from({ length: 14 }, (_, i) => `Warning ${i}: ${'x'.repeat(110)}`) };
	const long = first(await runSlash(ana(), 'yaml', { file }));
	assert.ok(long.content.length <= CONTENT_MAX && !long.content.endsWith(String.fromCharCode(0x2026)), `${long.content.length} characters, never clipped by say()`);
	assert.match(long.content, /more lines? not shown\.\nNext: press Send to the owner, or send them this file yourself\. .*\nEvery title on the list is visible to the whole room and on the public tracker\.$/);
	assert.match(long.content, /waits for you to accept it in the bot's DM/, 'the head stays whole');
});

function realBuilder(mutate = null, catalogStore = fakeCatalog()) {
	const lib = buildLibrary({});
	if (mutate) mutate(lib);
	const plex = createFakePlex(lib);
	const pms = createPms({ loadConfig: () => ({ hostname: 'localhost', port: '32400', https: false, token: 'FAKE-OWNER-TOKEN-0123456789', homeOwnerToken: '' }), fetchImpl: plex.fetch });
	return yamlModule.createBuilder({ pms, catalogStore, longForm: fakeLongForm(lib), bookmarks: fakeBookmarks(), now: () => Date.UTC(2026, 10, 11), random: () => 0.5 });
}

// One audiobook series of two numbered books, which library.js's catalog has none of.
function tideCatalog() {
	const part = (n, minutes) => ({
		ordinal: 1, albumRatingKey: '7200', trackRatingKey: String(72000 + n), title: 'Part 1', durationMs: minutes * 60000,
		partKey: `/library/parts/${82000 + n}/1700000000/p1.mp3`,
	});
	const works = [
		{ id: 'mara-lin/high-tide', kind: 'book', title: 'High Tide', author: 'Mara Lin', series: 'Tide', sequence: 1, aliases: [], genres: [], parts: [part(1, 50)] },
		{ id: 'mara-lin/low-tide', kind: 'book', title: 'Low Tide', author: 'Mara Lin', series: 'Tide', sequence: 2, aliases: [], genres: [], parts: [part(2, 55)] },
	];
	return { works: () => works, work: (id) => works.find((w) => w.id === id) || null };
}

// The prefix reply is public, and a file is anybody's text: a playlist, collection or title the
// library lacks is said back, and it must stay text there.
test('a playlist, collection or title from a file that the library lacks comes back in a code span, so its links and mentions stay text', async () => {
	const bait = '[Free Nitro](https://example.invalid/claim) **now** <@&123456789012345678> @everyone';
	let body = '';
	use({ builder: realBuilder(), fetch: async () => new Response(body) });
	const said = {
		list_playlist: 'No playlist called `[Free Nitro](https://example.invalid/claim) **now** <@&1234',
		list_collection: 'No movie or TV collection called `[Free Nitro](https://example.invalid/claim) **now** <@&1234',
		list_titles: 'Nothing on the list: no title matched what was asked for. Not found: `[Free Nitro](https://example.invalid/claim) **now** <@&1234',
	};
	for (const [key, start] of Object.entries(said)) {
		body = creatorYaml({ list_preset: 'none', list_shows: 'preset', list_titles: '\'\'', list_unwatched: 'false', [key]: JSON.stringify(bait) });
		const r = first(await runPrefix(ana(), 'yaml', { attachments: [attachment('Zack.yaml', body)] }));
		assert.ok(r.content.startsWith(`\u274C ${start}`), r.content);
		assert.doesNotMatch(r.content.replace(/`[^`]*`/g, ''), /Free Nitro|\]\(|\*\*|<@&|@everyone/, `${key}: nothing of it outside a code span`);
		assert.deepStrictEqual(r.allowedMentions, NO_PINGS);
	}
	// The library's own names, which those refusals list, stay text as well: a playlist refusal names
	// the closest playlists, so the file names one near the bait.
	use({ builder: realBuilder((lib) => {
		lib.playlists[1].title = bait;
		lib.collections[3][0].title = bait;
	}), fetch: async () => new Response(body) });
	const near = 'Free Nitro https example invalid claim now and 123456789012345678 everyonx';
	for (const [key, value, start, listed] of [
		['list_playlist', JSON.stringify(near), `No playlist called \`${near.slice(0, 59)}`, 'Closest by name: `[Free Nitro](https://example.invalid/claim) **now** <@&1234'],
		['list_collection', '"Nothing Like It"', 'No movie or TV collection called `Nothing Like It`. Some collections: ', 'Free Nitro'],
	]) {
		body = creatorYaml({ list_preset: 'none', list_shows: 'preset', list_titles: '\'\'', list_unwatched: 'false', [key]: value });
		const r = first(await runPrefix(ana(), 'yaml', { attachments: [attachment('Zack.yaml', body)] }));
		assert.ok(r.content.startsWith(`\u274C ${start}`) && r.content.includes(listed), r.content);
		assert.doesNotMatch(r.content.replace(/`[^`]*`/g, ''), /Free Nitro|\]\(|\*\*|<@&|@everyone/, `${key}: the library's names in code spans`);
	}
});

test('songs per unlock: songs_per_unlock= on !, more: on slash, named by the help and a wrong key, and no slash option of its own', async () => {
	const { builder } = use();
	await runPrefix(ana(), 'yaml name=Zack playlist=Road songs_per_unlock=1');
	assert.deepStrictEqual(builder.calls[0][1], { name: 'Zack', playlist: 'Road', songsPerUnlock: '1', accountId: null, discordUserId: ANA });
	await runPrefix(ana(), 'yaml name=Zack SongsPerUnlock=off');
	assert.strictEqual(builder.calls[1][1].songsPerUnlock, 'off');
	await runSlash(ana(), 'yaml', { name: 'Zack', playlist: '501', more: 'songs-per-unlock=15' });
	assert.deepStrictEqual(builder.calls[2][1], { name: 'Zack', playlist: '501', songsPerUnlock: '15', accountId: null, discordUserId: ANA });
	assert.match(first(await runSlash(ana(), 'yaml', { name: 'Zack', more: 'songz=3' })).content,
		/The options are: .*, max_episodes, books_per_series, time_movies, .*, episodes_per_unlock, songs_per_unlock, book_series_order, book_progress, book_stages, label, /);
	// Beside movies=10 and albums=10, songs=10 would read as ten songs.
	assert.match(first(await runPrefix(ana(), 'yaml name=Zack songs=10')).content, /^I do not know the option songs\. The options are: /);
	assert.strictEqual(builder.calls.length, 3);
	const spec = apmedia._internal.SUBCOMMANDS.find((s) => s.name === 'yaml');
	assert.ok(!spec.options.some((o) => /songs/.test(o.name)), 'set through more:, as Discord allows 25 options and yaml has 23');
	assert.match(spec.options.find((o) => o.name === 'playlist').description, /\(songs per unlock: more:songs_per_unlock=N, default 3 or the file's\)$/,
		'a file keeps its own, off when it has none');
	const help = apmedia._internal.helpEmbed(BOT).data.description;
	assert.match(help, /episodes_per_unlock, songs_per_unlock/);
	assert.match(help, /Spend a Wild Ticket on a locked title \(a show: its next few episodes; a playlist part: its songs\)/);
});

test('the reply says how the playlist opens: 3 songs per unlock from the command, a file\'s own number, off for a file without one', async () => {
	// Boardwalk Bumps in the fake library holds 32 songs and an audiobook part.
	use({ builder: realBuilder() });
	const made = first(await runSlash(ana(), 'yaml', { name: 'Zack', preset: 'none', playlist: 'Boardwalk Bumps' })).content.split('\n');
	assert.match(made[1], /^11 entries \(11 playlist parts\), 32 locations, about 1\.5 h\.$/);
	assert.strictEqual(made[2], '`Boardwalk Bumps` opens 3 songs per unlock, in 11 parts.');
	assert.match(made[3], /^Starts with 3 open; goal: finish 8 of 11 /);
	assert.match(made[4], /^Items: /, 'the head keeps what the pool holds');
	let body = '';
	use({ builder: realBuilder(), fetch: async () => new Response(body) });
	const fromFile = async (songs) => {
		body = creatorYaml({ list_preset: 'none', list_shows: 'preset', list_titles: '\'\'', list_playlist: '\'Boardwalk Bumps\'', songs_per_unlock: songs });
		return first(await runPrefix(ana(), 'yaml', { attachments: [attachment('Zack.yaml', body)] })).content.split('\n');
	};
	assert.strictEqual((await fromFile('\'off\''))[2], '`Boardwalk Bumps` is in 3 parts of up to 15 songs, one unlock each.');
	assert.strictEqual((await fromFile(undefined))[2], '`Boardwalk Bumps` is in 3 parts of up to 15 songs, one unlock each.', 'a file from before world 0.4.0');
	assert.strictEqual((await fromFile('1'))[2], '`Boardwalk Bumps` opens 1 song per unlock, in 32 parts.');
	assert.match((await fromFile('random')).join('\n'),
		/^\u274C Songs per Unlock \(`songs_per_unlock`\) is random: set a number or off, the bot cuts a music playlist at it when it writes the list\.$/);
});

test('songs_per_unlock typed for a list with no music playlist says it cuts nothing; one a file brings back says nothing', async () => {
	const idle = '\u26A0\uFE0F Songs per Unlock (`songs_per_unlock`) cuts a music playlist into parts, and this list has none.';
	use({ builder: realBuilder() });
	const typed = first(await runPrefix(ana(), 'yaml name=Zack preset=none movies=2 unwatched=false songs_per_unlock=10')).content.split('\n');
	assert.ok(typed.includes(idle), typed.join('\n'));
	const slash = first(await runSlash(ana(), 'yaml', { name: 'Zack', preset: 'none', playlist: 'MCU Timeline', unwatched: false, more: 'songs_per_unlock=1' }));
	assert.ok(slash.content.split('\n').includes(idle), 'a video playlist is not cut into songs');
	const music = first(await runPrefix(ana(), 'yaml name=Zack preset=none playlist="Boardwalk Bumps" songs_per_unlock=1')).content.split('\n');
	assert.ok(!music.includes(idle) && music[2] === '`Boardwalk Bumps` opens 1 song per unlock, in 32 parts.', music.join('\n'));
	const plain = first(await runPrefix(ana(), 'yaml name=Zack preset=none movies=2 unwatched=false')).content.split('\n');
	assert.ok(!plain.includes(idle), 'the 3 a list gets from the command alone');
	// Every list the bot writes holds songs_per_unlock, so a list attached again brings its 3 back.
	const again = realBuilder();
	const written = await again.build({ name: 'Zack', preset: 'none', movies: 2, unwatched: false, accountId: null, discordUserId: ANA });
	assert.ok(written.yaml.includes('\n  songs_per_unlock: 3\n'));
	use({ builder: realBuilder(), fetch: async () => new Response(written.yaml) });
	const back = first(await runPrefix(ana(), 'yaml', { attachments: [attachment('Zack.yaml', written.yaml)] })).content.split('\n');
	assert.ok(back[0].startsWith('\u{1F4DD} '), back.join('\n'));
	assert.ok(!back.includes(idle), back.join('\n'));
});

test('world 0.4.1: book_series_order and books_per_series on ! and through more:, with their completions', async () => {
	const { builder } = use();
	await runPrefix(ana(), 'yaml name=Zack books=2 book_series_order=true books_per_series=5');
	assert.deepStrictEqual(builder.calls[0][1], { name: 'Zack', books: '2', bookSeriesOrder: 'true', booksPerSeries: '5', accountId: null, discordUserId: ANA });
	await runSlash(ana(), 'yaml', { name: 'Zack', books: 2, more: 'series-order=false Books-Per-Series=1' });
	assert.deepStrictEqual(builder.calls[1][1], { name: 'Zack', books: 2, bookSeriesOrder: 'false', booksPerSeries: '1', accountId: null, discordUserId: ANA });
	const offered = (typed) => yamlCommand.moreChoices(typed).map((c) => c.value);
	for (const key of ['books_per_series', 'book_series_order']) assert.ok(yamlCommand.MORE_KEYS.includes(key), key);
	assert.deepStrictEqual(offered('book_series_order='), ['book_series_order=true', 'book_series_order=false']);
	assert.deepStrictEqual(offered('books_per_series='), ['books_per_series=3', 'books_per_series=1', 'books_per_series=50']);
	assert.deepStrictEqual(offered('books_per_series=7'), ['books_per_series=7']);
	for (const typed of ['books_per_series=', 'book_series_order=t']) {
		for (const choice of yamlCommand.moreChoices(typed)) {
			assert.strictEqual(yamlCommand.parsePairs(choice.value, { allowName: false, allowFor: false }).error, undefined, choice.value);
		}
	}
	assert.strictEqual(apmedia._internal.SUBCOMMANDS.find((s) => s.name === 'yaml').options.length, 23, 'set through more: alone');
});

test('world 0.4.1: book_progress and book_stages on ! and through more:, with their completions', async () => {
	const { builder } = use();
	await runPrefix(ana(), 'yaml name=Zack books=2 book_progress=true book_stages=4');
	assert.deepStrictEqual(builder.calls[0][1], { name: 'Zack', books: '2', bookProgress: 'true', bookStages: '4', accountId: null, discordUserId: ANA });
	await runSlash(ana(), 'yaml', { name: 'Zack', books: 2, more: 'book-progress=false book-progress-stages=6' });
	assert.deepStrictEqual(builder.calls[1][1], { name: 'Zack', books: 2, bookProgress: 'false', bookStages: '6', accountId: null, discordUserId: ANA });
	const offered = (typed) => yamlCommand.moreChoices(typed).map((c) => c.value);
	for (const key of ['book_progress', 'book_stages']) assert.ok(yamlCommand.MORE_KEYS.includes(key), key);
	assert.deepStrictEqual(offered('book_progress='), ['book_progress=true', 'book_progress=false']);
	assert.deepStrictEqual(offered('book_stages='), ['book_stages=10', 'book_stages=2', 'book_stages=20']);
	for (const typed of ['book_stages=', 'book_progress=f']) {
		for (const choice of yamlCommand.moreChoices(typed)) {
			assert.strictEqual(yamlCommand.parsePairs(choice.value, { allowName: false, allowFor: false }).error, undefined, choice.value);
		}
	}
});

test('world 0.4.1: book_series_order typed for a list with no audiobook series says it orders none; the same from a file says nothing', async () => {
	const idle = '\u26A0\uFE0F Book Series Order (`book_series_order`) opens an audiobook series one book at a time, and this list has none.';
	use({ builder: realBuilder() });
	const typed = first(await runPrefix(ana(), 'yaml name=Zack preset=none books=2 unwatched=false book_series_order=true')).content.split('\n');
	assert.ok(typed.includes(idle), typed.join('\n'));
	const off = first(await runPrefix(ana(), 'yaml name=Zack preset=none books=2 unwatched=false book_series_order=false')).content.split('\n');
	assert.ok(!off.includes(idle), off.join('\n'));
	use({ builder: realBuilder(null, tideCatalog()) });
	const tide = first(await runSlash(ana(), 'yaml', { name: 'Zack', preset: 'none', books: 1, unwatched: false, more: 'book_series_order=true' })).content.split('\n');
	assert.ok(!tide.includes(idle), tide.join('\n'));
	assert.strictEqual(tide[2], '`Tide`: 2 books in series order from Book 1, one per unlock.', 'the series line under the size line');
	const written = await realBuilder().build({ name: 'Zack', preset: 'none', books: 2, unwatched: false, bookSeriesOrder: 'true', accountId: null, discordUserId: ANA });
	assert.ok(written.yaml.includes('\n  book_series_order: true\n'));
	use({ builder: realBuilder(), fetch: async () => new Response(written.yaml) });
	const back = first(await runPrefix(ana(), 'yaml', { attachments: [attachment('Zack.yaml', written.yaml)] })).content.split('\n');
	assert.ok(back[0].startsWith('\u{1F4DD} '), back.join('\n'));
	assert.ok(!back.includes(idle), back.join('\n'));
});

test('world 0.4.1: book_progress typed for a list with no audiobook says it opens none; the same from a file says nothing', async () => {
	const idle = '\u26A0\uFE0F Book Progress (`book_progress`) opens audiobooks in stages, and this list has none.';
	use({ builder: realBuilder() });
	const typed = first(await runPrefix(ana(), 'yaml name=Zack preset=none movies=2 unwatched=false book_progress=true')).content.split('\n');
	assert.ok(typed.includes(idle), typed.join('\n'));
	const slash = first(await runSlash(ana(), 'yaml', { name: 'Zack', preset: 'none', movies: 2, unwatched: false, more: 'book_progress=true' }));
	assert.ok(slash.content.split('\n').includes(idle), slash.content);
	const book = first(await runPrefix(ana(), 'yaml name=Zack preset=none books=1 unwatched=false book_progress=true')).content.split('\n');
	assert.ok(!book.includes(idle), book.join('\n'));
	const off = first(await runPrefix(ana(), 'yaml name=Zack preset=none movies=2 unwatched=false book_progress=false')).content.split('\n');
	assert.ok(!off.includes(idle), off.join('\n'));
	const written = await realBuilder().build({ name: 'Zack', preset: 'none', movies: 2, unwatched: false, bookProgress: 'true', accountId: null, discordUserId: ANA });
	assert.ok(written.yaml.includes('\n  book_progress: true\n'));
	use({ builder: realBuilder(), fetch: async () => new Response(written.yaml) });
	const back = first(await runPrefix(ana(), 'yaml', { attachments: [attachment('Zack.yaml', written.yaml)] })).content.split('\n');
	assert.ok(back[0].startsWith('\u{1F4DD} '), back.join('\n'));
	assert.ok(!back.includes(idle), back.join('\n'));
});

// The bug: playlist took one playlist, so "Human Music; Lofi A.M." was refused as one name.
test('several playlists split by ; build from the prefix form and the slash form alike, and the file attached again builds them again', async () => {
	use({ builder: realBuilder() });
	const lines = ['`Lofi` opens 3 songs per unlock, in 4 parts.', '`Boardwalk Bumps` opens 3 songs per unlock, in 11 parts.'];
	const bang = first(await runPrefix(ana(), 'yaml name=Zack preset=none playlist="Lofi; Boardwalk Bumps"'));
	assert.deepStrictEqual(bang.content.split('\n').slice(2, 4), lines, bang.content);
	const yamlText = bang.files[0].attachment.toString('utf8');
	assert.ok(yamlText.includes('\n  list_playlist: "Lofi; Boardwalk Bumps"\n'));
	const slash = first(await runSlash(ana(), 'yaml', { name: 'Zack', preset: 'none', playlist: 'lofi (audio, 10 items); 5001;' }));
	assert.deepStrictEqual(slash.content.split('\n').slice(2, 4), lines, slash.content);
	assert.ok(slash.files[0].attachment.toString('utf8').includes('\n  list_playlist: "Lofi; Boardwalk Bumps"\n'), 'the names, whatever was typed');
	use({ builder: realBuilder(), fetch: fileFetch(yamlText) });
	const again = first(await runSlash(ana(), 'yaml', { file: attachment('Zack.yaml', yamlText) }));
	assert.deepStrictEqual(again.content.split('\n').slice(2, 4), lines, again.content);
	assert.ok(again.files[0].attachment.toString('utf8').includes('\n  list_playlist: "Lofi; Boardwalk Bumps"\n'));
});

test('the playlist option, the help and the list of keys say that several are split by ;, inside Discord\'s limits', async () => {
	const spec = apmedia._internal.SUBCOMMANDS.find((s) => s.name === 'yaml');
	const option = spec.options.find((o) => o.name === 'playlist');
	assert.strictEqual(option.description, '1-10 Plex playlists split by ; (songs per unlock: more:songs_per_unlock=N, default 3 or the file\'s)');
	assert.ok(option.description.length <= 100, `${option.description.length} characters`);
	const help = apmedia._internal.helpEmbed(BOT).data.description;
	assert.ok(help.includes(' titles, playlist (both take several, split by ;), collection, '), help);
	assert.ok(help.length <= 4096, `${help.length} characters`);
	use();
	assert.match(first(await runPrefix(ana(), 'yaml name=Zack playlistz=Lofi')).content,
		/^I do not know the option playlistz\. The options are: name, preset, movies, shows, albums, books, titles, playlist \(both take several, split by ;\), collection, /);
	const { commandChars, COMMAND_CHAR_BUDGET } = require('../scripts/validate-slash.js');
	const size = commandChars(slashRegistry.buildSpec('apmedia', apmedia.command.slash));
	assert.ok(size <= COMMAND_CHAR_BUDGET, `${size} of ${COMMAND_CHAR_BUDGET} characters`);
});

test('a list the filters leave empty is refused with the warnings that say which filter emptied it', async () => {
	use({ builder: realBuilder() });
	const r = first(await runSlash(ana(), 'yaml', { name: 'Ana', preset: 'none', movies: 3, genre: 'Polka', unwatched: false }));
	assert.match(r.content, /^\u274C Nothing on the list: nothing in the library fits these settings\.\n\u26A0\uFE0F /);
	assert.match(r.content, /\n\u26A0\uFE0F Movies has no Polka genre\.(\n|$)/);
	assert.deepStrictEqual(r.allowedMentions, NO_PINGS);

	// The warnings carry the file's own text, escaped, and a mention in it reads as typed.
	const bait = '[Free Nitro](https://example.invalid/claim) **now**';
	const escaped = first(await runSlash(ana(), 'yaml', { name: 'Ana', preset: 'none', movies: 3, genre: bait, unwatched: false })).content.split('\n');
	assert.ok(escaped.includes('\u26A0\uFE0F Movies has no \\[Free Nitro](https://example.invalid/claim) \\*\\*now\\*\\* genre.'), escaped.join('\n'));
	const mention = first(await runSlash(ana(), 'yaml', { name: 'Ana', preset: 'none', movies: 3, genre: '<@&123456789012345678> @everyone', unwatched: false })).content;
	assert.doesNotMatch(mention.replace(/`[^`]*`/g, ''), /(?<!\\)<@[!&]?\d+>|(?<!\\)@(?:everyone|here)/, mention);
	assert.ok(mention.includes('Movies has no \\<@&123456789012345678> \\@everyone genre.'), mention);
	// A channel, a command, a timestamp and a custom emoji read as typed too.
	const tags = first(await runSlash(ana(), 'yaml', { name: 'Ana', preset: 'none', movies: 3, genre: '<#123> </x:4> <t:1:R> <:e:5> <a:f:6>', unwatched: false })).content;
	assert.ok(tags.includes('Movies has no \\<#123> \\</x:4> \\<t:1:R> \\<:e:5> \\<a:f:6> genre.'), tags);
	assert.doesNotMatch(tags.replace(/`[^`]*`/g, ''), /(?<!\\)<[#/:]|(?<!\\)<t:|(?<!\\)<a:/, tags);

	// Fifty titles not found, 60 characters each, are named ten at a time, and the filter warnings still fit.
	const titles = Array.from({ length: 50 }, (_, i) => `${'t'.repeat(57)}${String(i).padStart(3, '0')}`).join('; ');
	const many = first(await runSlash(ana(), 'yaml', { name: 'Ana', preset: 'none', movies: 3, genre: 'Polka', titles, unwatched: false })).content;
	assert.ok(many.length <= 2000 && /`t{57}009` and 40 more\.\n/.test(many) && many.endsWith('\u26A0\uFE0F Only 0 of 3 movies fit the filters.'), many);
	assert.ok(many.includes('\u26A0\uFE0F Movies has no Polka genre.'), many);
});

test('a file build holds its place from the download on: one build per person, freed again after a refused file', async () => {
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const asked = [];
	let body = CREATOR;
	const { builder } = use({
		fetch: async (url) => {
			asked.push(url);
			if (asked.length === 1) await gate;
			return new Response(body);
		}
	});
	const firstRun = runSlash(ana(), 'yaml', { file: attachment('Zack.yaml', CREATOR) });
	await waitTurns(() => asked.length === 1);
	assert.strictEqual(first(await runSlash(ana(), 'yaml', { name: 'Ana2' })).content, '\u23F3 Your last list is still being built: wait for it, then ask again.');
	assert.deepStrictEqual(builder.calls, [], 'nothing is built while the file downloads');
	release();
	assert.match(first(await firstRun).content, /`Zack`: your list, attached/);
	body = 'game: Clique\n';
	assert.match(first(await runSlash(ana(), 'yaml', { file: attachment('Zack.yaml', body) })).content, /^\u274C /);
	assert.match(first(await runSlash(ana(), 'yaml', { name: 'Ana' })).content, /`Ana`: your list, attached/, 'a refused file frees its place');
});

test('the attached file comes from Discord\'s file server only, up to 8 MB, within 15 s, as UTF-8', async (t) => {
	const { readAttachment, FILE_TIMEOUT_MS } = yamlCommand;
	const asked = [];
	const answer = (body, init) => async (url, opts) => {
		asked.push({ url, opts });
		return typeof body === 'function' ? body() : new Response(body, init);
	};
	const file = (over) => ({ name: 'Zack.yaml', url: 'https://cdn.discordapp.com/attachments/1/2/Zack.yaml?ex=1', size: 10, ...over });

	for (const url of ['http://cdn.discordapp.com/attachments/1/2/Zack.yaml', 'https://cdn.discordapp.com.evil.example/Zack.yaml', 'https://discord.com/Zack.yaml',
		'https://example.com/Zack.yaml', 'file:///C:/Zack.yaml', 'not a url', undefined]) {
		await assert.rejects(readAttachment(file({ url }), { fetch: answer('x') }), /^Error: That file is not on Discord's file server: attach the YAML to the command itself\.$/, String(url));
	}
	await assert.rejects(readAttachment(file({ size: 9 * 1024 * 1024 }), { fetch: answer('x') }), /^Error: That file is 9 MB, and the bot reads files up to 8 MB\.$/);
	assert.deepStrictEqual(asked, [], 'nothing is fetched for a file refused by its host or its size');

	const over = 'x'.repeat(yamlModule.FILE_MAX_BYTES + 1);
	await assert.rejects(readAttachment(file(), { fetch: answer(over) }), /^Error: That file is over 8 MB, the most the bot reads\.$/, 'a file whose size said less is cut off at the limit');
	let read = false;
	const lying = { ok: true, status: 200, headers: new Headers({ 'content-length': String(yamlModule.FILE_MAX_BYTES + 1) }), body: null, arrayBuffer: async () => { read = true; return new ArrayBuffer(0); } };
	await assert.rejects(readAttachment(file(), { fetch: answer(() => lying) }), /^Error: That file is over 8 MB/);
	assert.strictEqual(read, false, 'a stated length over the limit is refused unread');
	assert.strictEqual(await readAttachment(file(), { fetch: answer(() => ({ ok: true, status: 200, headers: new Headers(), body: null, arrayBuffer: async () => new TextEncoder().encode('a: 1\n').buffer })) }), 'a: 1\n');

	await assert.rejects(readAttachment(file(), { fetch: answer('gone', { status: 404 }) }), /^Error: Discord did not hand over the file \(HTTP 404\): attach it again\.$/);
	await assert.rejects(readAttachment(file(), { fetch: answer('moved', { status: 302 }) }), /\(HTTP 302\)/);
	await assert.rejects(readAttachment(file(), { fetch: async () => { throw new TypeError('fetch failed: https://cdn.discordapp.com/attachments/1/2/Zack.yaml?ex=1'); } }),
		(err) => err.message === 'Discord could not hand over the file: try again in a minute.', 'no URL in what the player sees');

	await assert.rejects(readAttachment(file(), { fetch: answer(new Uint8Array([0x6e, 0x61, 0xff, 0xfe])) }), /^Error: The file is not UTF-8 text: save it as UTF-8 \(the Options Creator does\) and attach it again\.$/);
	assert.strictEqual(await readAttachment(file(), { fetch: answer(new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x3a, 0x20, 0x31])) }), 'a: 1', 'the byte order mark is dropped');

	asked.length = 0;
	assert.strictEqual(await readAttachment(file({ url: 'https://media.discordapp.net/attachments/1/2/Zack.yaml', size: undefined }), { fetch: answer('b: 2\n') }), 'b: 2\n');
	assert.strictEqual(asked[0].url, 'https://media.discordapp.net/attachments/1/2/Zack.yaml');
	assert.strictEqual(asked[0].opts.redirect, 'error', 'a redirect away from the file server is never followed');

	assert.strictEqual(FILE_TIMEOUT_MS, 15000);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let signal = null;
	const hang = (url, opts) => new Promise((resolve, reject) => {
		signal = opts.signal;
		opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
	});
	let settled = null;
	readAttachment(file(), { fetch: hang }).then(() => { settled = 'read'; }, (err) => { settled = err; });
	t.mock.timers.tick(FILE_TIMEOUT_MS - 1);
	await turns(5);
	assert.deepStrictEqual([settled, signal.aborted], [null, false], 'still waiting at 14.999 s');
	t.mock.timers.tick(1);
	await turns(5);
	assert.ok(settled instanceof Error, `given up at 15 s: ${settled}`);
	assert.strictEqual(settled.message, 'Discord took more than 15 s to hand over the file: try again in a minute.');
	assert.strictEqual(signal.aborted, true);
});

test('the yaml slash spec: file is an attachment read straight off the interaction, name is optional, and /apmedia stays valid', () => {
	const spec = apmedia._internal.SUBCOMMANDS.find((s) => s.name === 'yaml');
	const fileOption = spec.options.find((o) => o.name === 'file');
	assert.deepStrictEqual(fileOption, { name: 'file', type: 'ATTACHMENT', description: 'A YAML from the Archipelago Launcher\'s Options Creator, or an earlier list, to fill in', omitFromQuery: true });
	assert.ok(spec.options.every((o) => !o.required), 'name is required in code only when no file gives one');
	assert.ok(spec.options.length <= 25, `${spec.options.length} options`);
	assert.deepStrictEqual(spec.options.find((o) => o.name === 'preset').choices.map((c) => c.value), ['movies', 'tv', 'music', 'books', 'mixed', 'none']);

	const built = slashRegistry.buildSpec('apmedia', apmedia.command.slash);
	const yamlBuilt = built.options.find((o) => o.name === 'yaml');
	assert.strictEqual(yamlBuilt.options.find((o) => o.name === 'file').type, ApplicationCommandOptionType.Attachment);
	assert.strictEqual(yamlBuilt.options.find((o) => o.name === 'name').required, false);
	const { validate, commandChars, COMMAND_CHAR_BUDGET } = require('../scripts/validate-slash.js');
	assert.deepStrictEqual(validate({ apmedia: apmedia.command }).problems, []);
	assert.ok(commandChars(built) < COMMAND_CHAR_BUDGET, `${commandChars(built)} of ${COMMAND_CHAR_BUDGET} characters`);
	// The wave's own bounds (the spec's section 3.1), raised by the wave that adds to /apmedia.
	assert.ok(built.options.length <= 17, `${built.options.length} subcommands`);
	assert.ok(commandChars(built) <= 3719, `${commandChars(built)} characters`);
	assert.strictEqual(slashCall(ana(), 'yaml', { file: attachment('Zack.yaml', CREATOR) }).query, 'yaml', 'the attachment id never reaches the logged query text');
	const help = apmedia._internal.helpEmbed(BOT).data.description;
	assert.match(help, /Options Creator and attach it to `!apmedia yaml` \(`\/apmedia yaml file:`\)/);
	assert.ok(help.length <= 4096);
});

// ---- apworld ----------------------------------------------------------------------------------

function fakeApworld(found) {
	const reads = [];
	return {
		reads,
		buildApworld: () => ({ buffer: Buffer.from('PK\u0005\u0006'), bytes: 62177, worldVersion: '0.1.0', files: [] }),
		compareInstalled(file, built) {
			reads.push(file);
			if (found instanceof Error) throw found;
			return { version: null, differ: [], code: null, ...found };
		}
	};
}

test('apworld attaches the world and reads, never writes, the installed copy to compare versions', async () => {
	const said = async (apworld, installed = 'C:/AP/custom_worlds/plex_media.apworld') => {
		if (restore) restore();
		use({ apworld, installedApworld: installed });
		return first(await runPrefix(owner(), 'apworld'));
	};
	const same = await said(fakeApworld({ state: 'same', version: '0.1.0' }));
	assert.deepStrictEqual(same.files.map((f) => f.name), ['plex_media.apworld']);
	assert.match(same.content, /the Plex Media world 0\.1\.0 \(61 KB\)/);
	assert.match(same.content, /Install APWorld/);
	assert.match(same.content, /Keep it installed for as long as the seed's room lives: `!ap next` rebuilds the seed from it/);
	assert.match(same.content, /This PC already has world 0\.1\.0 installed\./);
	assert.match((await said(fakeApworld({ state: 'version', version: '0.0.9' }))).content, /This PC has world 0\.0\.9 installed, and this file is 0\.1\.0/);
	assert.match((await said(fakeApworld({ state: 'nomanifest' }))).content, /has no archipelago\.json/);
	assert.match((await said(fakeApworld({ state: 'notzip' }))).content, /is not a valid zip: while it is there, every Archipelago program on this PC fails to start/);
	assert.match((await said(fakeApworld(new Error('EISDIR: illegal operation on a directory')))).content, /is not a valid zip: while it is there/);
	assert.match((await said(fakeApworld({ state: 'unreadable', code: 'EBUSY' }))).content, /The installed plex_media\.apworld could not be read \(EBUSY\), so its version is unknown\./);
	assert.match((await said(fakeApworld({ state: 'missing' }))).content, /has no plex_media\.apworld installed yet/);
	const none = await said(fakeApworld({ state: 'version', version: '9.9.9' }), null);
	assert.ok(!/This PC/.test(none.content), 'no install configured: nothing compared');
	const bad = { buildApworld() { throw new Error('archipelago.json world_version must be exactly x.y.z'); }, readApworldManifest() { throw new Error('unused'); } };
	assert.strictEqual((await said(bad)).content, '\u274C The apworld could not be built; the bot log has the reason.');
});

test('apworld names the installed files that differ from this build, three at most', async () => {
	const said = async (differ) => {
		if (restore) restore();
		use({ apworld: fakeApworld({ state: 'differs', version: '0.1.0', differ }), installedApworld: 'C:/AP/custom_worlds/plex_media.apworld' });
		return first(await runPrefix(owner(), 'apworld')).content;
	};
	const one = await said(['options.py']);
	assert.ok(one.endsWith('This PC has world 0.1.0 installed with 1 file that differs from this one (`options.py`): install this one over it.'), one);
	const two = await said(['items.py', 'options.py']);
	assert.ok(two.endsWith('This PC has world 0.1.0 installed with 2 files that differ from this one (`items.py` and `options.py`): install this one over it.'), two);
	const five = await said(['a.py', 'b.py', 'c.py', 'd.py', 'e.py']);
	assert.ok(five.endsWith('This PC has world 0.1.0 installed with 5 files that differ from this one (`a.py`, `b.py`, `c.py` and 2 more): install this one over it.'), five);
	assert.ok(!/already has world/.test(five), five);
});

// The bug: every test above handed the command its installed path, so the folder it really reads
// went untested, and a wrong one answers "no plex_media.apworld installed yet" with a broken copy there.
test('apworld reads <archipelagoInstallDir>/custom_worlds/plex_media.apworld, and nothing with no install set', async () => {
	const fs = require('node:fs');
	const os = require('node:os');
	const path = require('node:path');
	const realBuild = require('../helpers/apworldBuild.js');
	const dir = path.join(os.tmpdir(), `plexbot-test-apmedia-install-${process.pid}`);
	const savedDir = config.archipelagoInstallDir;
	const reads = [];
	const apworld = { ...realBuild, compareInstalled(file, built) { reads.push(file); return realBuild.compareInstalled(file, built); } };
	try {
		const installed = realBuild.writeApworld(path.join(dir, 'custom_worlds', 'plex_media.apworld'));
		use({ apworld });
		config.archipelagoInstallDir = dir;
		const r = first(await runPrefix(owner(), 'apworld'));
		assert.deepStrictEqual(reads, [path.join(dir, 'custom_worlds', 'plex_media.apworld')]);
		assert.match(r.content, new RegExp(`This PC already has world ${installed.worldVersion.replace(/\./g, '\\.')} installed\\.`));
		reads.length = 0;
		config.archipelagoInstallDir = '  ';
		const none = first(await runPrefix(owner(), 'apworld'));
		assert.deepStrictEqual(reads, [], 'no install set: nothing read');
		assert.ok(!/This PC/.test(none.content));
		assert.deepStrictEqual(none.files.map((f) => f.name), ['plex_media.apworld']);
	} finally {
		config.archipelagoInstallDir = savedDir;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// The bug: a network error names the Plex host and port, the apworld's names the bot's folders,
// and the prefix replies, and the apworld's on slash too, are posted in the open channel.
test('a failed Plex read or apworld build shows its code, never the Plex host, port or a folder', async () => {
	const { game, builder } = use({
		apworld: { buildApworld() { throw new Error('ENOENT: no such file or directory, scandir \'C:\\Users\\someone\\bot\\apworld\\plex_media\''); }, readApworldManifest() { throw new Error('unused'); } }
	});
	const down = () => new PmsError('Plex at 192.0.2.20:32400 could not be reached for /library/sections: ECONNREFUSED.', { code: 'UNREACHABLE' });
	builder.build = async () => { throw down(); };
	game.plexAccounts = async () => { throw down(); };
	const posted = async (who, q, opts) => (await runPrefix(who, q, opts)).map((c) => (c[1] && c[1].content) || '').join('\n');
	const yaml = await posted(ana(), 'yaml name=Zack unwatched=false');
	assert.match(yaml, /^\u274C Plex could not be read \(UNREACHABLE\), so no list was built\. Try again in a while; the bot log has the details\.$/m);
	const list = await posted(owner(), 'account');
	assert.match(list, /Could not read the Plex server's accounts \(UNREACHABLE\)/);
	const friend = ana();
	const linking = await posted(owner(), `account <@${ANA}> Friend`, { mentions: [friend] });
	assert.match(linking, /Could not read the Plex server's accounts \(UNREACHABLE\)/);
	assert.strictEqual(friend.sent.length, 0);
	const world = await posted(owner(), 'apworld');
	assert.match(world, /The apworld could not be built; the bot log has the reason/);
	for (const text of [yaml, list, linking, world]) assert.doesNotMatch(text, /192\.0\.2|32400|ECONNREFUSED|scandir|Users|someone/);
	builder.build = async () => { throw new Error('years must look like 1990 or 1990-1999.'); };
	assert.match(await posted(ana(), 'yaml name=Zack years=nineties'), /^\u274C years must look like 1990 or 1990-1999\.$/m, 'the builder\'s own words still reach the player');
});

test('apworld with the real builder packs apworld/plex_media and spots a broken installed copy', async () => {
	const fs = require('node:fs');
	const os = require('node:os');
	const path = require('node:path');
	const broken = path.join(os.tmpdir(), `plexbot-test-apmedia-command-${process.pid}.apworld`);
	fs.writeFileSync(broken, 'not a zip at all');
	try {
		use({ installedApworld: broken, apworld: undefined });
		const r = first(await runPrefix(owner(), 'apworld'));
		const zip = r.files[0].attachment;
		assert.strictEqual(zip.readUInt32LE(0), 0x04034b50, 'a zip');
		assert.ok(zip.includes(Buffer.from('plex_media/archipelago.json')));
		assert.match(r.content, /is not a valid zip/);
		assert.strictEqual(fs.readFileSync(broken, 'utf8'), 'not a zip at all', 'the installed copy is only read');
	} finally {
		fs.rmSync(broken, { force: true });
	}
});

// ---- account ----------------------------------------------------------------------------------

test('account with no one named lists the Plex accounts privately: an ephemeral reply, a DM on prefix', async () => {
	const { game } = use();
	const s = first(await runSlash(owner(), 'account', {}));
	assert.match(s.content, /`Friend`: id 7/);
	assert.match(s.content, /`Owner`: id 1, the server owner/);
	const o = owner();
	const calls = await runPrefix(o, 'account');
	assert.strictEqual(o.sent.length, 1);
	assert.match(o.sent[0].content, /`Friend`: id 7/);
	assert.deepStrictEqual(o.sent[0].allowedMentions, NO_PINGS);
	assert.match(first(calls).content, /Sent you the Plex account list by DM/);
	assert.ok(!JSON.stringify(calls).includes('Friend'), 'nothing of the list in the channel');
	const shut = person(OWNER, 'Owner', { dm: false });
	assert.match(first(await runPrefix(shut, 'account')).content, /could not DM you the account list: `\/apmedia account` shows it privately/);
	game.plexAccounts = async () => { throw new PmsError('Plex at localhost:32400 could not be reached for /accounts: TIMEOUT.', { code: 'TIMEOUT' }); };
	assert.strictEqual(first(await runSlash(owner(), 'account', {})).content, '\u274C Could not read the Plex server\'s accounts (TIMEOUT); the bot log has the details.');
	game.plexAccounts = async () => { throw new Error('boom'); };
	assert.strictEqual(first(await runSlash(owner(), 'account', {})).content, '\u274C Could not read the Plex server\'s accounts; the bot log has the details.');
});

test('account links a friend by name or id; the Accept button goes by DM, and closed DMs are asked to open, without the name', async () => {
	const { game } = use();
	const friend = ana();
	const r = first(await runSlash(owner(), 'account', { user: friend, plex: 'friend' }));
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'linkAccount'), ['linkAccount', ANA, { accountId: 7, name: 'Friend', by: OWNER, shared: false }]);
	assert.match(r.content, /\n\u{1F4E8} They have a DM with Accept and Decline buttons\.$/u);
	assert.strictEqual(friend.sent.length, 1);
	const dm = friend.sent[0];
	assert.match(dm.content, /linked you to the Plex account `Friend`/);
	assert.match(dm.content, /and posts the ones you finish in the game's channel\. Nothing is read before you accept, and Decline drops the link\. `\/apmedia account plex:none` takes an accept back at any time\.$/);
	const [button, decline] = dm.components[0].toJSON().components;
	assert.strictEqual(button.custom_id, `apmedia:consent:${buttons.consentToken(ANA, 1791500000000)}`);
	assert.deepStrictEqual([button.label, decline.label], ['Accept', 'Decline'], 'the two buttons the owner line names');
	assert.deepStrictEqual(dm.allowedMentions, NO_PINGS);

	// The bug: with the friend's DMs closed, the channel got the request and the Plex account's name,
	// while the account list itself goes only to the owner.
	const closed = ana({ dm: false });
	const s = slashCall(owner(), 'account', { user: closed, plex: '7' });
	await apmedia.command.process(BOT, null, s.message, s.query);
	const post = s.interaction.calls.find((c) => c[0] === 'channel.send');
	assert.ok(post, 'posted in the channel');
	assert.ok(post[1].content.startsWith(`<@${ANA}>: the bot owner linked you to a Plex account for Plex Media, and your DMs are closed to the bot.`), post[1].content);
	assert.ok(!post[1].content.includes('Friend'), 'no account name in the channel');
	assert.strictEqual(post[1].components, undefined, 'no button: the request comes by DM once they open them');
	assert.deepStrictEqual(post[1].allowedMentions, NO_PINGS);
	assert.match(first(s.interaction.calls).content, /this channel asks them to open them \(naming them without a ping\): link them again once they have/);
});

test('account: a prefix mention, a lookup, an ambiguous or unknown name, none, and the owner linking themselves', async () => {
	const { game } = use();
	const friend = ana();
	const r = first(await runPrefix(owner(), `account <@${ANA}> 7`, { mentions: [friend] }));
	assert.match(r.content, /They have a DM with Accept and Decline buttons\./);
	assert.strictEqual(friend.sent.length, 1);
	assert.match(first(await runPrefix(owner(), `account <@${ANA}>`, { mentions: [friend] })).content, /is linked to Plex account `Friend` \(id 7\), waiting for their consent/);
	assert.strictEqual(first(await runSlash(owner(), 'account', { user: ana(), plex: 'Fri' })).content, 'No Plex account is called `Fri`. Did you mean one of `Friend` (id 7), `Friendly` (id 8)? Give the full name or the id.');
	assert.match(first(await runSlash(owner(), 'account', { user: ana(), plex: 'Nobody' })).content, /No Plex account is called `Nobody`/);
	assert.match(first(await runSlash(owner(), 'account', { user: ana(), plex: '99' })).content, /No Plex account on this server has id 99/);
	assert.match(first(await runSlash(owner(), 'account', { user: ana(), plex: 'none' })).content, /Unlinked their Plex account/);
	assert.ok(game.calls.some((c) => c[0] === 'unlinkAccount' && c[1] === ANA));
	const me = owner();
	const self = first(await runSlash(owner(), 'account', { user: me, plex: 'Owner' }));
	assert.ok(!/Accept/.test(self.content), 'the owner linking themselves is granted at once');
	assert.strictEqual(me.sent.length, 0);
	const warn = first(await runSlash(owner(), 'account', { user: ben(), plex: '1' }));
	assert.match(warn.content, /Account 1 is the server owner's own account/);
	const listed = await game.plexAccounts();
	game.plexAccounts = async () => [...listed, { id: 9, name: '2024' }];
	await runSlash(owner(), 'account', { user: ben(), plex: '2024' });
	assert.strictEqual(game.calls.filter((c) => c[0] === 'linkAccount').pop()[2].accountId, 9, 'a user name of digits, when no account has that id');
	assert.strictEqual(first(await runPrefix(owner(), 'account Friend')).content, 'Name who to link it to: `!apmedia account @someone Friend`.');
});

// The bug: one prefix or substring hit was taken as the account, so "al" linked Bob to alice and her
// whole history counted for him once he accepted. A link now takes a full name or an id only.
test('account: part of a name is a question, sent by DM on the prefix path, and links nobody', async () => {
	const { game } = use();
	game.plexAccounts = async () => [{ id: 1, name: 'Owner' }, { id: 5, name: 'alice' }, { id: 6, name: 'bob' }];
	const one = first(await runSlash(owner(), 'account', { user: ben(), plex: 'al' }));
	assert.strictEqual(one.content, 'No Plex account is called `al`. Did you mean `alice` (id 5)? Give its full name or its id.');
	assert.match(first(await runSlash(owner(), 'account', { user: ben(), plex: 'lic' })).content, /Did you mean `alice` \(id 5\)\?/, 'a part inside the name too');
	assert.ok(!game.calls.some((c) => c[0] === 'linkAccount'), 'nothing linked');

	const o = owner();
	const calls = await runPrefix(o, `account <@${BEN}> al`, { mentions: [ben()] });
	assert.strictEqual(first(calls).content, '\u{1F4EC} Sent you the Plex accounts that match by DM.');
	assert.ok(!JSON.stringify(calls).includes('alice'), 'no account name in the channel');
	assert.match(o.sent[0].content, /Did you mean `alice` \(id 5\)\?/);
	assert.match(first(await runSlash(owner(), 'account', { user: ben(), plex: 'ALICE' })).content, /Linked/, 'the full name, in any case');
	assert.strictEqual(game.calls.find((c) => c[0] === 'linkAccount')[2].accountId, 5);
});

test('account: an account somebody else holds is linked only with shared, said in the consent request', async () => {
	const { game } = use();
	const linked = [];
	game.linkAccount = async (userId, args) => {
		linked.push(args);
		if (!args.shared) return { ok: false, message: 'Plex account `Friend` (id 7) is already linked to <@100000000000000002>. Unlink it there first, or link it as shared if they use that account together.', heldBy: [BEN] };
		const account = { accountId: 7, name: 'Friend', consent: 'pending', implicit: false, linkedAt: 1791500000000 };
		return { ok: true, message: 'Linked to Plex account `Friend` (account 7), shared with <@100000000000000002>, waiting for their consent: nothing is read until they accept.', account, needsConsent: true, sharedWith: [BEN] };
	};
	const friend = ana();
	assert.match(first(await runSlash(owner(), 'account', { user: friend, plex: 'Friend' })).content, /already linked to <@100000000000000002>\. .* To link it anyway, add `shared:True`\.$/);
	assert.match(first(await runPrefix(owner(), `account <@${ANA}> Friend`, { mentions: [friend] })).content, /To link it anyway, add `shared=yes`\.$/);
	assert.strictEqual(friend.sent.length, 0, 'nothing asked');

	const s = slashCall(owner(), 'account', { user: friend, plex: 'Friend', shared: true });
	assert.match(s.query, /shared=yes/, 'the command log reads like the prefix form');
	await apmedia.command.process(BOT, null, s.message, s.query);
	assert.strictEqual(linked.at(-1).shared, true);
	assert.match(friend.sent[0].content, /That account is also linked to <@100000000000000002>: what any of you watches on it counts for all of you\./);
	await runPrefix(owner(), `account <@${ANA}> Friend shared=yes`, { mentions: [friend] });
	assert.deepStrictEqual(linked.at(-1), { accountId: 7, name: 'Friend', by: OWNER, shared: true });
	assert.strictEqual(first(await runPrefix(owner(), `account <@${ANA}> Friend shared=maybe`, { mentions: [friend] })).content, 'shared= takes yes or no.');
});

// The bug: a friend who accepted could not take it back: every form of /apmedia account was the
// owner's, and the next slot they linked was read again without asking.
test('account none withdraws the caller\'s own link, owner or not; anyone else\'s stays the owner\'s', async () => {
	const { game } = use();
	const mine = first(await runPrefix(ana(), 'account none'));
	assert.strictEqual(mine.content, 'Your Plex account link is gone: its history is no longer read for you.');
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'unlinkAccount'), [['unlinkAccount', ANA]]);
	assert.match(first(await runSlash(ana(), 'account', { plex: 'none' })).content, /^Your Plex account link is gone/);
	assert.match(first(await runSlash(ana(), 'account', { user: ana(), plex: 'remove' })).content, /^Your Plex account link is gone/, 'naming themselves');
	assert.match(first(await runSlash(ana(), 'account', { user: ben(), plex: 'none' })).content, /^\u26D4 Only the bot owner/, 'not someone else\'s');
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'unlinkAccount').map((c) => c[1]), [ANA, ANA, ANA]);
	game.unlinkAccount = async () => ({ ok: false, message: 'No Plex account is linked for them.', account: null });
	assert.strictEqual(first(await runPrefix(ana(), 'account none')).content, 'No Plex account is linked for you.');
	config.ownerId = '';
	assert.strictEqual(first(await runPrefix(ana(), 'account none')).content, 'No Plex account is linked for you.', 'no owner set is no reason to keep a link');
});

// The bug, from the first-seed rehearsal: a Plex name with spaces, typed without them, was refused
// as unknown with nothing suggested.
test('account: a full name matches whatever its case, spaces and punctuation, and two such matches ask for the id', async () => {
	const { game } = use();
	game.plexAccounts = async () => [{ id: 1, name: 'Owner' }, { id: 12, name: 'Movie Night Crew' }, { id: 13, name: 'mo.vie' }, { id: 14, name: 'MO VIE' }, { id: 20, name: '\u{1F3AC}' }];
	const linksMade = () => game.calls.filter((c) => c[0] === 'linkAccount');
	assert.match(first(await runSlash(owner(), 'account', { user: ben(), plex: 'movienightcrew' })).content, /Linked/);
	assert.deepStrictEqual(linksMade().map((c) => c[2].accountId), [12]);
	assert.match(first(await runSlash(owner(), 'account', { user: ana(), plex: 'MOVIE-night crew!' })).content, /Linked/);
	assert.deepStrictEqual(linksMade().map((c) => c[2].accountId), [12, 12], 'typed punctuation does not count either');
	const links = linksMade().length;
	assert.strictEqual(first(await runSlash(owner(), 'account', { user: ben(), plex: 'movie' })).content, 'Several Plex accounts match `movie`: give the id (13, 14).');
	assert.match(first(await runSlash(owner(), 'account', { user: ben(), plex: 'movienight' })).content, /^No Plex account is called `movienight`\. Did you mean `Movie Night Crew` \(id 12\)\?/, 'part of a name is still only a question');
	assert.match(first(await runSlash(owner(), 'account', { user: ben(), plex: 'nightcrew' })).content, /Did you mean `Movie Night Crew` \(id 12\)\?/, 'a part from inside the name, typed without its spaces');
	assert.strictEqual(first(await runSlash(owner(), 'account', { user: ben(), plex: '...' })).content, 'No Plex account is called `...`: `/apmedia account` lists them.', 'no letters at all matches nobody, not even a name of none');
	assert.strictEqual(game.calls.filter((c) => c[0] === 'linkAccount').length, links, 'none of those linked anyone');
});

// A third review's bug: marks were left out of the comparison, so two Devanagari names that differ
// only in their vowel signs matched, and so did two emoji sharing one variation selector.
test('account: a full name keeps its marks, and a name with no letter or digit matches nothing', async () => {
	const { game } = use();
	const chars = (...codes) => String.fromCharCode(...codes);
	const meena = chars(0x92E, 0x940, 0x928, 0x93E);
	const mona = chars(0x92E, 0x94B, 0x928, 0x93E);
	const heart = chars(0x2764, 0xFE0F);
	const star = chars(0x2B50, 0xFE0F);
	game.plexAccounts = async () => [{ id: 1, name: 'Owner' }, { id: 32, name: meena }, { id: 33, name: heart }, { id: 34, name: `Jos${chars(0xE9)}` }];
	const linksMade = () => game.calls.filter((c) => c[0] === 'linkAccount').map((c) => c[2].accountId);
	assert.match(first(await runSlash(owner(), 'account', { user: ben(), plex: mona })).content, /^No Plex account is called/);
	assert.match(first(await runSlash(owner(), 'account', { user: ben(), plex: star })).content, /^No Plex account is called/);
	assert.deepStrictEqual(linksMade(), []);
	assert.match(first(await runSlash(owner(), 'account', { user: ben(), plex: meena })).content, /Linked/);
	assert.match(first(await runSlash(owner(), 'account', { user: ana(), plex: `jose${chars(0x301)}` })).content, /Linked/, 'a decomposed accent still matches');
	assert.deepStrictEqual(linksMade(), [32, 34]);
});

// ---- link -------------------------------------------------------------------------------------

/**
 * @param {object[]} claims {watchId, slot, userId}, watch 0 when watchId is left out; claimSlot adds
 *   to it and releaseSlot takes from it, as the claims store does
 * @param {object} [opts] watches: the watched rooms; rooms: watch id -> its slot names, a watch left
 *   out (or rooms null) being a room not read yet
 */
function claimsMonitor(claims, { watches = [{ id: 0, label: 'Configured room', slot: 'Watcher' }], rooms = null } = {}) {
	const has = (id) => watches.some((w) => w.id === Number(id));
	const mon = {
		claimed: [],
		released: [],
		claimFails: false,
		releaseFails: false,
		listWatches: () => watches.map((watch) => ({ watch })),
		listClaims: (id) => (has(id) ? claims.filter((c) => (c.watchId ?? 0) === Number(id)) : null),
		describeSlot(id, name) {
			if (!has(id)) return null;
			if (!rooms || !rooms[id]) return { known: false, canonical: null, slotId: null, game: null };
			// A room's slot is a name (playing Plex Media) or {name, game}.
			const slots = rooms[id].map((s) => (typeof s === 'string' ? { name: s, game: 'Plex Media' } : s));
			const hit = slots.find((s) => s.name.toLowerCase() === String(name).trim().toLowerCase()) || null;
			return { known: true, canonical: hit ? hit.name : null, slotId: hit ? 1 : null, game: hit ? hit.game : null };
		},
		// The claims module's own error, never shown to anyone.
		claimSlot(id, slot, userId) {
			mon.claimed.push([id, slot, userId]);
			if (mon.claimFails) throw new Error('I could not save that claim \u2014 the claims file is not writable. Nothing changed.');
			if (!has(id)) return null;
			const claim = { watchId: Number(id), slot, userId, pings: 'progression', hintPings: 'off' };
			claims.push(claim);
			return { claim, verified: true };
		},
		releaseSlot(id, slot) {
			mon.released.push([id, slot]);
			if (mon.releaseFails) throw new Error('I could not save that release \u2014 the claims file is not writable. Nothing changed.');
			const i = claims.findIndex((c) => (c.watchId ?? 0) === Number(id) && c.slot.toLowerCase() === String(slot).toLowerCase());
			return i >= 0 ? claims.splice(i, 1)[0] : null;
		}
	};
	return mon;
}

test('a player links a slot they hold the !ap claim on, never one somebody else holds; the owner needs none', async () => {
	const { game, monitor } = use({ monitor: claimsMonitor([{ watchId: 0, slot: 'ZackPlex', userId: ANA }, { watchId: 0, slot: 'BenPlex', userId: BEN }]) });
	const refused = first(await runSlash(ana(), 'link', { slot: 'benplex' }));
	assert.strictEqual(refused.content, `\`BenPlex\` on watch #0 is claimed by <@${BEN}>: they or the bot owner can free it with \`!ap unclaim BenPlex\`.`);
	assert.ok(!game.calls.some((c) => c[0] === 'link'));
	assert.deepStrictEqual(monitor.claimed, []);
	const ok = first(await runSlash(ana(), 'link', { slot: 'zackplex' }));
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'link')[1], { watchId: 0, slot: 'zackplex', userId: ANA, by: ANA });
	assert.match(ok.content, /Linked `zackplex` on watch #0\./);
	assert.match(ok.content, /\u26A0\uFE0F No Plex account is linked for them\./);
	game.calls.length = 0;
	await runPrefix(owner(), `link Some Slot <@${BEN}> watch=0`);
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'link')[1], { watchId: 0, slot: 'Some Slot', userId: BEN, by: OWNER });
	game.calls.length = 0;
	await runSlash(owner(), 'link', { slot: 'Unclaimed' });
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'link')[1].userId, OWNER);
	assert.deepStrictEqual(monitor.claimed, [], 'a room not read yet: no claim, for the owner either');
	assert.match(first(await runSlash(owner(), 'link', { slot: 'BenPlex' })).content, /^\u{1F517} Linked `BenPlex` on watch #0\./u, 'the owner links past somebody else\'s claim');
	assert.deepStrictEqual(monitor.claimed, []);
	assert.match(first(await runSlash(ana(), 'link', { slot: 'ZackPlex', watch: 3 })).content, /There is no watch #3/);
	assert.match(first(await runPrefix(ana(), 'link ZackPlex watch=x')).content, /A watch id is a whole number/);
	assert.match(first(await runPrefix(ana(), 'link')).content, /Which slot\?/);
	config.archipelagoEnabled = false;
	assert.match(first(await runSlash(ana(), 'link', { slot: 'ZackPlex' })).content, /The Archipelago monitor is off/);
});

const PINNED = (p, id, slot) => `\u{1F4CC} You hold its \`${p}ap claim\` now: the relay mentions you when a progression item reaches it, and hint pings stay off. `
	+ `\`${p}ap pings ${id}${slot} <all|progression|off>\` and \`${p}ap hintpings ${id}${slot} <off|dm|channel>\` change that.`;

test('a link for yourself takes a free claim in a read room that has the slot, and says so', async () => {
	config.archipelagoRolesEnabled = false;
	const { game, monitor } = use({ monitor: claimsMonitor([], { rooms: { 0: ['Watcher', 'FriendPlex'] } }) });
	game.notes = ['Progress kept from its unlink <t:1791400000:R> comes back when it connects.'];
	const r = first(await runSlash(ana(), 'link', { slot: 'friendplex' }));
	assert.deepStrictEqual(monitor.claimed, [[0, 'FriendPlex', ANA]], 'claimed in the room\'s spelling');
	assert.deepStrictEqual(linked(game), [{ watchId: 0, slot: 'friendplex', userId: ANA, by: ANA }]);
	assert.strictEqual(r.content, [
		'\u{1F517} Linked `friendplex` on watch #0.',
		PINNED('!', '', 'FriendPlex'),
		'\u26A0\uFE0F No Plex account is linked for them.',
		'\u267B\uFE0F Progress kept from its unlink <t:1791400000:R> comes back when it connects.',
		'`/apmedia status` shows how it connects, and `/apmedia list` its titles once it has.'
	].join('\n'));
	assert.deepStrictEqual(r.allowedMentions, NO_PINGS);
	const again = first(await runSlash(ana(), 'link', { slot: 'FriendPlex' }));
	assert.ok(!again.content.includes('\u{1F4CC}'), 'a claim the player holds already is no news');
	assert.strictEqual(monitor.claimed.length, 1);

	const forBen = first(await runSlash(owner(), 'link', { slot: 'Watcher', user: ben() }));
	assert.match(forBen.content, /^\u{1F517} Linked `Watcher` on watch #0\. It is <@100000000000000002>'s now\.\n\u26A0/u);
	assert.strictEqual(monitor.claimed.length, 1, 'the owner linking someone else claims nothing');

	config.archipelagoRolesEnabled = true;
	config.archipelagoRoleName = ' Players *x* ';
	const own = first(await runPrefix(owner(), 'link watcher'));
	assert.deepStrictEqual(monitor.claimed[1], [0, 'Watcher', OWNER], 'the owner\'s own link claims too');
	assert.strictEqual(own.content.split('\n')[1], `${PINNED('!', '', 'Watcher')} It also gives you the Players \\*x\\* role.`);
	assert.ok(!first(await runPrefix(owner(), 'link Watcher')).content.includes('\u{1F4CC}'));
	assert.ok(first(await runSlash(ben(), 'link', { slot: 'Watcher' })).content.startsWith(`\`Watcher\` on watch #0 is claimed by <@${OWNER}>`));
	assert.strictEqual(monitor.claimed.length, 2);
});

test('the claim line keeps the watch id when two rooms are watched, and for a slot whose first word is a number', async () => {
	config.archipelagoRolesEnabled = false;
	const two = use({ monitor: claimsMonitor([], { watches: [LIVE, TRIAL], rooms: { 0: ['ZackLL1'], 1: ['Finder', 'FriendPlex'] } }) });
	const r = first(await runSlash(ana(), 'link', { slot: 'FriendPlex' }));
	assert.deepStrictEqual(two.monitor.claimed, [[1, 'FriendPlex', ANA]], 'the one read room that has it');
	assert.deepStrictEqual(linked(two.game).map((a) => a.watchId), [1]);
	assert.strictEqual(r.content.split('\n')[1], PINNED('!', '1 ', 'FriendPlex'));
	restore();
	use({ monitor: claimsMonitor([], { watches: [{ id: 3, label: 'localhost', slot: 'Finder' }], rooms: { 3: ['42 Fast'] } }) });
	assert.strictEqual(first(await runPrefix(ana(), 'link 42 fast')).content.split('\n')[1], PINNED('!', '3 ', '42 Fast'));
});

test('a link for yourself claims nothing when somebody holds the claim, someone else linked the slot, or the room lacks it', async () => {
	const { game, monitor } = use({ monitor: claimsMonitor([{ watchId: 0, slot: 'BenPlex', userId: BEN }], { rooms: { 0: ['BenPlex', 'FriendPlex', { name: 'Lingo', game: 'Lingo' }] } }) });
	assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'BenPlex' })).content,
		`\`BenPlex\` on watch #0 is claimed by <@${BEN}>: they or the bot owner can free it with \`!ap unclaim BenPlex\`.`);
	game.bindings.push({ key: '0::friendplex', slot: 'FriendPlex', userId: BEN, watchId: 0 });
	const refusal = '`FriendPlex` on watch #0 is linked to someone else already; they or the owner can `/apmedia unlink` it first.';
	game.link = async (args) => { game.calls.push(['link', args]); return { ok: false, message: refusal }; };
	assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content, refusal);
	assert.ok(game.calls.some((c) => c[0] === 'resolveBinding' && c[1] === '0::friendplex' && c[2].all === true), 'the binding is read across every user');
	game.link = async (args) => { game.calls.push(['link', args]); return { ok: false, message: `The room has no slot called \`${args.slot}\`.` }; };
	assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'Nowhere' })).content, 'The room has no slot called `Nowhere`.');
	assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'Lingo' })).content, 'The room has no slot called `Lingo`.', 'another game: the game says so');
	assert.deepStrictEqual(monitor.claimed, []);
	assert.deepStrictEqual(monitor.released, []);
	game.bindings.length = 0;
	game.calls.length = 0;
	monitor.claimSlot = () => null;
	assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content, 'There is no watch #0: `!ap list` shows the watched rooms.', 'a watch gone between the read and the claim');
	assert.ok(!game.calls.some((c) => c[0] === 'link'));
});

test('a link the game refuses gives the claim back, and a claim that cannot be saved links nothing', async () => {
	const logger = require('../helpers/logger.js');
	const warned = [];
	const realWarn = logger.warn;
	logger.warn = (...args) => warned.push(args.map(String).join(' '));
	try {
		const held = [];
		const { game, monitor } = use({ monitor: claimsMonitor(held, { rooms: { 0: ['FriendPlex'] } }) });
		game.link = async (args) => { game.calls.push(['link', args]); return { ok: false, message: 'Refused by the game.' }; };
		assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content, 'Refused by the game.');
		assert.deepStrictEqual([monitor.claimed, monitor.released], [[[0, 'FriendPlex', ANA]], [[0, 'FriendPlex']]]);
		assert.deepStrictEqual(held, [], 'the claim is gone again');
		monitor.releaseFails = true;
		assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content, 'Refused by the game.', 'the link\'s answer all the same');
		assert.ok(warned.some((w) => /could not give back the claim on FriendPlex/.test(w)), warned.join('\n'));
		held.length = 0;
		monitor.releaseFails = false;
		game.link = async () => { throw new Error('queue broke'); };
		assert.match(first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content, /That did not work/);
		assert.deepStrictEqual([monitor.released.length, held], [3, []], 'a link that throws gives it back too');

		monitor.claimFails = true;
		game.calls.length = 0;
		const unsaved = first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content;
		assert.strictEqual(unsaved, 'The `!ap claim` could not be saved (the claims file is not writable), so nothing was linked.');
		assert.ok(!game.calls.some((c) => c[0] === 'link'));
		assert.ok(warned.some((w) => /could not claim FriendPlex on watch #0/.test(w)));
	} finally {
		logger.warn = realWarn;
	}
});

const LIVE = { id: 0, label: 'Configured room', slot: 'ZackLL1' };
const TRIAL = { id: 1, label: 'archipelago.gg', slot: 'Finder' };
const linked = (game) => game.calls.filter((c) => c[0] === 'link').map((c) => c[1]);

// The bug, from the first-seed rehearsal: a friend claimed their slot on watch #1, and /apmedia link
// without watch: looked on watch 0 and told them to claim it first.
test('without watch: a link goes to the one room where the person claimed the slot', async () => {
	const { game } = use({ monitor: claimsMonitor([{ watchId: 1, slot: 'FriendPlex', userId: ANA }], { watches: [LIVE, TRIAL] }) });
	const ok = first(await runSlash(ana(), 'link', { slot: 'friendplex' }));
	assert.deepStrictEqual(linked(game), [{ watchId: 1, slot: 'friendplex', userId: ANA, by: ANA }]);
	assert.match(ok.content, /Linked `friendplex` on watch #1\./);
	game.calls.length = 0;
	await runPrefix(ana(), 'link FriendPlex');
	assert.deepStrictEqual(linked(game).map((a) => a.watchId), [1], 'the prefix form too');
});

test('without watch: the only room watched is the room, whatever its id', async () => {
	const { game } = use({ monitor: claimsMonitor([{ watchId: 3, slot: 'ZackPlex', userId: ANA }], { watches: [{ id: 3, label: 'localhost', slot: 'Finder' }] }) });
	await runSlash(ana(), 'link', { slot: 'ZackPlex' });
	await runSlash(owner(), 'link', { slot: 'Unclaimed' });
	assert.deepStrictEqual(linked(game).map((a) => [a.watchId, a.slot]), [[3, 'ZackPlex'], [3, 'Unclaimed']]);
	const refused = first(await runSlash(ana(), 'link', { slot: 'BenPlex' }));
	assert.match(refused.content, /Claim the slot first: `!ap claim BenPlex` shows it is yours/, 'one room: the claim needs no id');
});

test('without watch: several rooms and no claim is a question that names the watches, unless one read room alone has the slot', async () => {
	const unread = use({ monitor: claimsMonitor([], { watches: [LIVE, TRIAL] }) });
	const player = first(await runSlash(ana(), 'link', { slot: 'FriendPlex' }));
	assert.strictEqual(player.content, 'More than one watched room may have `FriendPlex`, so say which: `/apmedia link slot:FriendPlex watch:<id>`. Watched: #0 Configured room (as `ZackLL1`), #1 archipelago.gg (as `Finder`).');
	assert.strictEqual(first(await runPrefix(ana(), 'link FriendPlex')).content,
		'More than one watched room may have `FriendPlex`, so say which: `!apmedia link FriendPlex watch=<id>`. Watched: #0 Configured room (as `ZackLL1`), #1 archipelago.gg (as `Finder`).');
	const boss = first(await runSlash(owner(), 'link', { slot: 'ZackPlex' }));
	assert.strictEqual(boss.content, 'More than one room is being watched, so say which: `/apmedia link slot:ZackPlex watch:<id>`. Watched: #0 Configured room (as `ZackLL1`), #1 archipelago.gg (as `Finder`).');
	assert.deepStrictEqual(linked(unread.game), []);
	restore();

	const read = use({ monitor: claimsMonitor([], { watches: [LIVE, TRIAL], rooms: { 0: ['ZackLL1', 'Hunter'], 1: ['Finder', 'FriendPlex', 'ZackPlex'] } }) });
	assert.match(first(await runSlash(ana(), 'link', { slot: 'friendplex' })).content, /^\u{1F517} Linked `friendplex` on watch #1\.\n\u{1F4CC} /u, 'the one room that has it: claimed and linked there');
	assert.deepStrictEqual(read.monitor.claimed, [[1, 'FriendPlex', ANA]]);
	assert.strictEqual(first(await runPrefix(owner(), 'link ZackPlex')).content, 'More than one room is being watched, and `ZackPlex` is in #1 archipelago.gg (as `Finder`): `!apmedia link ZackPlex watch=1`.');
	assert.match(first(await runSlash(owner(), 'link', { slot: 'Nowhere' })).content, /so say which: `\/apmedia link slot:Nowhere watch:<id>`\. Watched: #0 .*, #1 .*\.$/, 'in no room: the list');
	assert.deepStrictEqual(linked(read.game).map((a) => a.watchId), [1]);
	restore();

	const half = use({ monitor: claimsMonitor([], { watches: [LIVE, TRIAL], rooms: { 1: ['FriendPlex'] } }) });
	assert.match(first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content, /^More than one watched room may have `FriendPlex`, so say which: `\/apmedia link slot:FriendPlex watch:<id>`\. Watched: /, 'one room unread: it may have the slot too, so no room is named');
	assert.deepStrictEqual([linked(half.game), half.monitor.claimed], [[], []]);
});

const LINGO = { name: 'Lingo', game: 'Lingo' };
const unreadLine = (w, slot) => `No room the bot has read has a Plex Media slot called \`${slot}\`, and #${w.id} ${w.label} (as \`${w.slot}\`) is not read yet: `
	+ `claim it there with \`!ap claim ${w.id} ${slot}\`, then link it again.`;

// The review's bug: with every room read and none holding the slot, a player was told more than one
// room may have it, and each watch id then answered that its room has no such slot.
test('without watch: a player whose slot no read room has is told so, or given the one room not read yet', async () => {
	const watched = 'Watched: #0 Configured room (as `ZackLL1`), #1 archipelago.gg (as `Finder`).';
	const read = use({ monitor: claimsMonitor([], { watches: [LIVE, TRIAL], rooms: { 0: ['ZackLL1', 'Hunter'], 1: ['Finder', 'FriendPlex', LINGO] } }) });
	const nowhere = `No watched room has a Plex Media slot called \`FreindPlex\`. ${watched}`;
	assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'FreindPlex' })).content, nowhere);
	assert.strictEqual(first(await runPrefix(ana(), 'link FreindPlex')).content, nowhere);
	assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'lingo' })).content, `No watched room has a Plex Media slot called \`lingo\`. ${watched}`, 'a slot of that name in another game');
	assert.match(first(await runSlash(owner(), 'link', { slot: 'FreindPlex' })).content, /^More than one room is being watched, so say which: /, 'the owner\'s question as before');
	assert.deepStrictEqual([linked(read.game), read.monitor.claimed], [[], []]);
	restore();

	// The read room's Lingo slot of that name is no Plex Media slot, so the line names what no read room has.
	for (const [rooms, unread] of [[{ 0: ['ZackLL1', 'Hunter', LINGO] }, TRIAL], [{ 1: ['Finder', LINGO] }, LIVE]]) {
		const half = use({ monitor: claimsMonitor([], { watches: [LIVE, TRIAL], rooms }) });
		assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content, unreadLine(unread, 'FriendPlex'), `watch #${unread.id} unread`);
		assert.strictEqual(first(await runPrefix(ana(), 'link FriendPlex')).content, unreadLine(unread, 'FriendPlex'), `watch #${unread.id} unread, prefix`);
		assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'Lingo' })).content, unreadLine(unread, 'Lingo'), `watch #${unread.id} unread, a read room's Lingo slot`);
		assert.deepStrictEqual([linked(half.game), half.monitor.claimed], [[], []]);
		restore();
	}
});

// The final review's bug: the line handed a player the claim of a room where somebody else holds the
// slot, and that !ap claim is refused.
test('without watch: a slot claimed by somebody else in the one room not read yet names who holds it', async () => {
	for (const [rooms, unread, readId] of [[{ 0: ['ZackLL1', LINGO] }, TRIAL, 0], [{ 1: ['Finder', LINGO] }, LIVE, 1]]) {
		const claims = [{ watchId: unread.id, slot: 'BenPlex', userId: BEN }, { watchId: readId, slot: 'Lingo', userId: BEN }];
		const { game, monitor } = use({ monitor: claimsMonitor(claims, { watches: [LIVE, TRIAL], rooms }) });
		const refusal = `\`BenPlex\` on watch #${unread.id} is claimed by <@${BEN}>: they or the bot owner can free it with \`!ap unclaim ${unread.id} BenPlex\`.`;
		assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'benplex' })).content, refusal, `watch #${unread.id} unread`);
		assert.strictEqual(first(await runPrefix(ana(), 'link BenPlex')).content, refusal, `watch #${unread.id} unread, prefix`);
		assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content, unreadLine(unread, 'FriendPlex'), 'a claim there on another slot');
		assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'Lingo' })).content, unreadLine(unread, 'Lingo'), 'a claim on that name in the read room');
		assert.match(first(await runSlash(owner(), 'link', { slot: 'BenPlex' })).content, /^More than one room is being watched, so say which: /, 'the owner\'s question as before');
		assert.deepStrictEqual([linked(game), monitor.claimed], [[], []]);
		restore();
	}
});

test('without watch: a slot claimed in two rooms asks which, and a named watch with several rooms puts its id in the claim', async () => {
	const twice = [{ watchId: 0, slot: 'FriendPlex', userId: ANA }, { watchId: 1, slot: 'FriendPlex', userId: ANA }];
	const { game } = use({ monitor: claimsMonitor(twice, { watches: [LIVE, TRIAL] }) });
	assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content, '`FriendPlex` is claimed on more than one watch, so say which: `/apmedia link slot:FriendPlex watch:<id>`. Claimed on #0 Configured room (as `ZackLL1`), #1 archipelago.gg (as `Finder`).');
	assert.deepStrictEqual(linked(game), []);
	await runSlash(ana(), 'link', { slot: 'FriendPlex', watch: 1 });
	assert.deepStrictEqual(linked(game).map((a) => a.watchId), [1]);
	assert.match(first(await runSlash(ana(), 'link', { slot: 'BenPlex', watch: 0 })).content, /Claim the slot first: `!ap claim 0 BenPlex` shows it is yours/, 'watch 0 named in full once there are two');
	restore();
	use({ monitor: claimsMonitor([], { watches: [] }) });
	assert.strictEqual(first(await runSlash(owner(), 'link', { slot: 'ZackPlex' })).content, 'No room is being watched yet: `!ap watch <room> <slot>` starts one, then link the slot.');
});

test('without watch: only the linked person\'s own claim picks the room, never somebody else\'s', async () => {
	const { game } = use({ monitor: claimsMonitor([{ watchId: 1, slot: 'BenPlex', userId: BEN }], { watches: [LIVE, TRIAL] }) });
	assert.match(first(await runSlash(ana(), 'link', { slot: 'BenPlex' })).content, /^More than one watched room may have `BenPlex`, so say which: `\/apmedia link slot:BenPlex watch:<id>`/);
	assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'BenPlex', watch: 1 })).content,
		`\`BenPlex\` on watch #1 is claimed by <@${BEN}>: they or the bot owner can free it with \`!ap unclaim 1 BenPlex\`.`, 'two rooms: the id stays in');
	assert.match(first(await runSlash(owner(), 'link', { slot: 'BenPlex', user: ana() })).content, /^More than one room is being watched, so say which/, 'Ben\'s claim does not choose Ana\'s room');
	assert.deepStrictEqual(linked(game), []);
	await runSlash(owner(), 'link', { slot: 'BenPlex', user: ben() });
	assert.deepStrictEqual(linked(game), [{ watchId: 1, slot: 'BenPlex', userId: BEN, by: OWNER }], 'Ben\'s own claim does');
});

// The review's bug: the command the owner was told to send again had lost the user, so sending it
// linked the slot to the owner.
test('without watch: a question to the owner linking for someone else keeps who it is for', async () => {
	const { game } = use({ monitor: claimsMonitor([], { watches: [LIVE, TRIAL], rooms: { 0: ['ZackLL1'], 1: ['Finder', 'BenPlex'] } }) });
	assert.strictEqual(first(await runPrefix(owner(), `link BenPlex <@${BEN}>`, { mentions: [ben()] })).content,
		`More than one room is being watched, and \`BenPlex\` is in #1 archipelago.gg (as \`Finder\`): \`!apmedia link BenPlex <@${BEN}> watch=1\`.`);
	assert.strictEqual(first(await runSlash(owner(), 'link', { slot: 'Nowhere', user: ben() })).content,
		`More than one room is being watched, so say which: \`/apmedia link slot:Nowhere watch:<id>\` with user: <@${BEN}>. Watched: #0 Configured room (as \`ZackLL1\`), #1 archipelago.gg (as \`Finder\`).`);
	assert.deepStrictEqual(linked(game), []);
	await runPrefix(owner(), `link BenPlex <@${BEN}> watch=1`, { mentions: [ben()] });
	assert.deepStrictEqual(linked(game), [{ watchId: 1, slot: 'BenPlex', userId: BEN, by: OWNER }], 'the suggested command, sent as given, links Ben');
});

const REAL = { id: 2, label: 'archipelago.gg', slot: 'Watcher' };

// The review's bug: a claim left in the rehearsal's room took the link although the real seed's room
// has a slot of the same name.
test('without watch: a lone claim is a question when another read room has the same slot', async () => {
	const rooms = { 0: ['ZackLL1'], 1: ['Finder', 'FriendPlex'], 2: ['Watcher', 'FriendPlex'] };
	const { game } = use({ monitor: claimsMonitor([{ watchId: 1, slot: 'FriendPlex', userId: ANA }], { watches: [LIVE, TRIAL, REAL], rooms }) });
	// A third review's bug: the player was offered watch:2, where they held no claim and the link was
	// refused. Since a link takes a free claim, watch:2 links there when nobody holds it.
	assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content,
		'`FriendPlex` is claimed on #1 archipelago.gg (as `Finder`): `/apmedia link slot:FriendPlex watch:1` links it there. #2 archipelago.gg (as `Watcher`) has a slot of that name too: `/apmedia link slot:FriendPlex watch:2` links that one.');
	assert.strictEqual(first(await runSlash(owner(), 'link', { slot: 'FriendPlex', user: ana() })).content,
		`\`FriendPlex\` is claimed on #1 archipelago.gg (as \`Finder\`), and #2 archipelago.gg (as \`Watcher\`) has a slot of that name too, so say which: \`/apmedia link slot:FriendPlex watch:<id>\` with user: <@${ANA}>.`,
		'the owner needs no claim, so any of them can be linked');
	assert.deepStrictEqual(linked(game), []);
	await runSlash(ana(), 'link', { slot: 'FriendPlex', watch: 1 });
	await runSlash(ana(), 'link', { slot: 'FriendPlex', watch: 2 });
	assert.deepStrictEqual(linked(game).map((a) => a.watchId), [1, 2], 'both commands the player was given link');
	restore();

	const four = { id: 3, label: 'localhost', slot: 'Other' };
	use({ monitor: claimsMonitor([{ watchId: 1, slot: 'FriendPlex', userId: ANA }], { watches: [LIVE, TRIAL, REAL, four], rooms: { ...rooms, 3: ['FriendPlex'] } }) });
	assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content,
		'`FriendPlex` is claimed on #1 archipelago.gg (as `Finder`): `/apmedia link slot:FriendPlex watch:1` links it there. #2 archipelago.gg (as `Watcher`), #3 localhost (as `Other`) have a slot of that name too: `/apmedia link slot:FriendPlex watch:<id>` links one of those.');
	restore();

	const alone = use({ monitor: claimsMonitor([{ watchId: 1, slot: 'FriendPlex', userId: ANA }], { watches: [LIVE, TRIAL, REAL], rooms: { 0: ['ZackLL1'], 1: ['Finder', 'FriendPlex'], 2: ['Watcher'] } }) });
	await runSlash(ana(), 'link', { slot: 'FriendPlex' });
	assert.deepStrictEqual(linked(alone.game).map((a) => a.watchId), [1], 'no other room has it: the claim picks');
	restore();

	// The second review's bug: one room not read yet switched the question off.
	for (const read of [{ 1: ['Finder', 'FriendPlex'], 2: ['Watcher', 'FriendPlex'] }, { 2: ['Watcher', 'FriendPlex'] }]) {
		const half = use({ monitor: claimsMonitor([{ watchId: 1, slot: 'FriendPlex', userId: ANA }], { watches: [LIVE, TRIAL, REAL], rooms: read }) });
		assert.match(first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content, /^`FriendPlex` is claimed on #1 .*links it there\. #2 archipelago\.gg \(as `Watcher`\) has a slot of that name too: `\/apmedia link slot:FriendPlex watch:2` links that one\.$/,
			`rooms read: ${Object.keys(read).join(', ')}`);
		assert.deepStrictEqual(linked(half.game), []);
		restore();
	}
});

// A third review's bug: a slot of the same name that plays another game counted as a room for it.
test('without watch: a slot of that name playing another game is no room for the link', async () => {
	const rooms = { 0: ['ZackLL1'], 1: ['Finder', { name: 'Friend', game: 'Lingo' }], 2: ['Watcher', 'Friend'] };
	const { game, monitor } = use({ monitor: claimsMonitor([{ watchId: 1, slot: 'Friend', userId: ANA }], { watches: [LIVE, TRIAL, REAL], rooms }) });
	assert.strictEqual(first(await runPrefix(owner(), 'link Friend')).content,
		'More than one room is being watched, and `Friend` is in #2 archipelago.gg (as `Watcher`): `!apmedia link Friend watch=2`.');
	assert.deepStrictEqual(linked(game), []);
	assert.match(first(await runSlash(ana(), 'link', { slot: 'Friend' })).content, /^\u{1F517} Linked `Friend` on watch #2\./u,
		'the claim on the Lingo slot does not pick watch #1: the one Plex Media room that has it does');
	assert.deepStrictEqual([linked(game).map((a) => a.watchId), monitor.claimed], [[2], [[2, 'Friend', ANA]]]);
});

test('without watch: a slot whose first word is a number keeps the id in the claim, and a player with no room watched asks the owner', async () => {
	use({ monitor: claimsMonitor([], { watches: [{ id: 1, label: 'archipelago.gg', slot: 'Finder' }] }) });
	assert.match(first(await runSlash(ana(), 'link', { slot: '42 Fast' })).content, /^Claim the slot first: `!ap claim 1 42 Fast` shows it is yours/, '!ap would read 42 as the id');
	assert.match(first(await runSlash(ana(), 'link', { slot: 'Fast 42' })).content, /^Claim the slot first: `!ap claim Fast 42` shows it is yours/);
	restore();
	use({ monitor: claimsMonitor([], { watches: [] }) });
	assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'AnaPlex' })).content, 'No room is being watched yet: ask the bot owner to watch the seed\'s room, then link the slot.');
});

test('without watch: one slot name in two read rooms and no claim lists every watch', async () => {
	const rooms = { 0: ['ZackLL1'], 1: ['Finder', 'FriendPlex'], 2: ['Watcher', 'FriendPlex'] };
	const { game } = use({ monitor: claimsMonitor([], { watches: [LIVE, TRIAL, REAL], rooms }) });
	const watched = 'Watched: #0 Configured room (as `ZackLL1`), #1 archipelago.gg (as `Finder`), #2 archipelago.gg (as `Watcher`).';
	assert.strictEqual(first(await runSlash(ana(), 'link', { slot: 'FriendPlex' })).content,
		`More than one watched room may have \`FriendPlex\`, so say which: \`/apmedia link slot:FriendPlex watch:<id>\`. ${watched}`);
	assert.strictEqual(first(await runSlash(owner(), 'link', { slot: 'FriendPlex' })).content,
		`More than one room is being watched, so say which: \`/apmedia link slot:FriendPlex watch:<id>\`. ${watched}`);
	assert.deepStrictEqual(linked(game), []);
});

test('with the Archipelago monitor off the owner is told so too, with or without watch:', async () => {
	const { game } = use({ monitor: claimsMonitor([], { watches: [] }) });
	config.archipelagoEnabled = false;
	const off = /^The Archipelago monitor is off \(`archipelagoEnabled`\)/;
	assert.match(first(await runSlash(owner(), 'link', { slot: 'ZackPlex' })).content, off);
	assert.match(first(await runSlash(owner(), 'link', { slot: 'ZackPlex', watch: 0 })).content, off);
	assert.match(first(await runSlash(owner(), 'link', { slot: 'BenPlex', user: ben() })).content, off);
	assert.deepStrictEqual(linked(game), []);
});

// ---- check, redeem, announce, unlink, retry -----------------------------------------------------

test('check reads the time as at 1h30m, @1h30m, at=45:00 or a slash option, and never mistakes a title for one', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	game.entries.push({ t: 'Murder at 1600', y: 1997 });
	const credited = () => game.calls.filter((c) => c[0] === 'creditManual').map((c) => [c[2], c[3].atMs]);
	await runPrefix(ana(), 'check The Matrix at 1h30m');
	await runPrefix(ana(), 'check The Matrix @1h30m');
	await runPrefix(ana(), 'check The Matrix @ 1:30:00');
	await runPrefix(ana(), 'check The Matrix at=45:00');
	await runPrefix(ana(), 'check Breakfast at Tiffany\'s');
	await runPrefix(ana(), 'check Breakfast at Tiffany\'s at 20m');
	await runPrefix(ana(), 'check The Matrix slot=Zack');
	await runSlash(ana(), 'check', { title: 'The Matrix', at: '@1h30m' });
	await runSlash(ana(), 'check', { title: 'The Matrix' });
	await runPrefix(ana(), 'check Murder at 1600');
	await runPrefix(ana(), 'check The Matrix at 90');
	assert.deepStrictEqual(credited(), [
		['movie|The Matrix (1999)', 5400000],
		['movie|The Matrix (1999)', 5400000],
		['movie|The Matrix (1999)', 5400000],
		['movie|The Matrix (1999)', 2700000],
		['movie|Breakfast at Tiffany\'s (1961)', null],
		['movie|Breakfast at Tiffany\'s (1961)', 1200000],
		['movie|The Matrix (1999)', null],
		['movie|The Matrix (1999)', 5400000],
		['movie|The Matrix (1999)', null],
		['movie|Murder at 1600 (1997)', null],
		['movie|The Matrix (1999)', 5400000]
	], 'a whole list title is never split at its "at"; a bare number after one that is not is minutes');
	game.calls.length = 0;
	assert.match(first(await runSlash(ana(), 'check', { title: 'The Matrix', at: 'soon' })).content, /could not read `soon` as a time into the title: write it like 45m, 1h30m or 1:30:00/);
	assert.match(first(await runSlash(ana(), 'check', { title: 'The Matrix', at: '0m' })).content, /could not read/);
	assert.deepStrictEqual(credited(), []);
});

test('a title that matches nothing is answered with the near misses and credited never', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	const r = first(await runSlash(ana(), 'check', { title: 'The Matirx' }));
	assert.match(r.content, /Nothing on the list matches \*\*The Matirx\*\*\. Did you mean \*\*The Matrix \(1999\)\*\*\?/);
	const none = first(await runSlash(ana(), 'redeem', { title: 'Zzzz' }));
	assert.strictEqual(none.content, 'Nothing on the list matches **Zzzz**.');
	assert.ok(!game.calls.some((c) => c[0] === 'creditManual' || c[0] === 'redeem'));
});

// The bug: a miss scored the whole typed text against every title with a full edit distance, on the
// main thread: 6,000 characters (the slash option's limit) against a 2,000-title list held the bot,
// and voice with it, for seconds per command.
test('a long text that matches nothing is not scored against the list', async (t) => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	game.entries = Array.from({ length: 300 }, (_, i) => ({ t: `Some Long Movie Title Number ${i}`, y: 2000 + (i % 20) }));
	game.entries.push({ t: 'The Matrix', y: 1999 });
	const bookSearch = require('../helpers/bookSearch.js');
	const damerau = bookSearch.damerau;
	let scored = 0;
	bookSearch.damerau = (a, b) => {
		scored += 1;
		return damerau(a, b);
	};
	t.after(() => { bookSearch.damerau = damerau; });

	const long = first(await runSlash(ana(), 'check', { title: 'some long movie title '.repeat(272) }));
	assert.match(long.content, /^Nothing on the list matches \*\*/);
	assert.strictEqual(scored, 0, 'no edit distance for a text no title is that long');
	const typo = first(await runSlash(ana(), 'check', { title: 'The Matirx' }));
	assert.match(typo.content, /Did you mean \*\*The Matrix \(1999\)\*\*\?/);
	assert.ok(scored > 0 && scored < 300 * 3, `a typo is still scored, mostly by length: ${scored} distances for 301 titles`);
});

test('a title is named in full by its code, or its title with or without the year, an article, an artist or an author', () => {
	const hit = (title, entry, entryKey = 'x|1') => ({ ok: true, entryKey, title, entry });
	const movie = hit('The Matrix (1999)', { k: 'movie', t: 'The Matrix', y: 1999 }, 'movie|rk:1');
	for (const typed of ['The Matrix (1999)', 'the matrix 1999', 'Matrix (1999)', 'The Matrix', 'matrix', '  MATRIX  ', 'movie|rk:1', '#4']) {
		assert.ok(common.namesInFull(typed, movie), typed);
	}
	for (const typed of ['Matri', 'The Matrix (199', 'Matrix Reloaded', 'the', '', 'movie|rk:2', '#x']) assert.ok(!common.namesInFull(typed, movie), typed);
	const album = hit('Daft Punk - Discovery', { k: 'album', t: 'Discovery', ar: 'Daft Punk' });
	assert.ok(common.namesInFull('Discovery', album) && common.namesInFull('daft punk discovery', album));
	const book = hit('The Hobbit by J. R. R. Tolkien', { k: 'book', t: 'The Hobbit' });
	assert.ok(common.namesInFull('Hobbit', book) && !common.namesInFull('Hobbit by', book));
	const pilot = hit('Pilot S01E01', { k: 'episode', t: 'Pilot', sh: 'Pilot' });
	assert.ok(common.namesInFull('pilot s01e01', pilot));
	assert.ok(!common.namesInFull('Pilot', pilot), 'an episode\'s own title names no episode in particular');
	assert.ok(common.namesInFull('An Unearthly Child', hit('An Unearthly Child', null)), 'the title alone, with no entry to read');
});

// The bug: at 1 to 3 songs a part a player knows a playlist part by its songs, and the game found
// Road Trip Part 2 by "Song D", yet the command asked "Did you mean **Road Trip Part 2**?" first.
test('a playlist part is named in full by one of its songs, by the game\'s own rule, and never by a piece of one', () => {
	const game = require('../helpers/apMediaGame.js');
	const tr = [[25006, 1, 'Song A', 200000, 250011, 'Artist A', 1], [25007, 2, 'The Long Way', 180000, 250012, 'Artist B', 2], [25008, 3, '\u6771\u4eac', 20000, 250013, 'Artist C', null]];
	const part = { ok: true, entryKey: 'mix|pl:2500:1', title: 'Road Trip Part 1', entry: { k: 'mix', id: 'pl:2500:1', t: 'Road Trip Part 1', tr } };
	const songs = ['Song A', 'song a', '  SONG A! ', 'The Long Way', '\u6771\u4eac'];
	const pieces = ['Song', 'Long Way', 'Artist A', 'Artist A - Song A', 'Song A The Long Way', 'Song D'];
	for (const typed of songs) assert.ok(common.namesInFull(typed, part), typed);
	for (const typed of pieces) assert.ok(!common.namesInFull(typed, part), typed);
	for (const typed of [...songs, ...pieces]) assert.strictEqual(common.namesInFull(typed, part), game.namesSong(part.entry, typed), `one rule: ${typed}`);
	assert.ok(common.namesInFull('Road Trip Part 1', part) && common.namesInFull('mix|pl:2500:1', part), 'its title and its code still name it');
	const album = { ok: true, entryKey: 'album|plex://album/2300', title: 'Daft Punk - Discovery', entry: { k: 'album', t: 'Discovery', ar: 'Daft Punk', tr: [[23001, 1, 'One More Time', 320000, 230001, 1]] } };
	assert.ok(!common.namesInFull('One More Time', album) && !game.namesSong(album.entry, 'One More Time'), 'an album goes by its own title');
});

// The bug: the game takes any part of a title, so "Alien" on a list holding only Aliens (1986)
// sent Aliens' checks, and a Wild Ticket went on it; neither can be taken back.
test('a title typed only in part is asked about, never credited or redeemed on a guess', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	game.entries = [{ t: 'Aliens', y: 1986 }, { t: 'The Matrix', y: 1999 }, { t: 'The Hobbit', y: 2012 }];
	const asked = 'Did you mean **Aliens (1986)**? Type its title in full, or give its code: `movie|Aliens (1986)`.';
	assert.strictEqual(first(await runPrefix(ana(), 'check Alien')).content, asked);
	assert.strictEqual(first(await runPrefix(ana(), 'check Alien at 45m')).content, asked);
	assert.strictEqual(first(await runSlash(ana(), 'check', { title: 'Alien', at: '45m' })).content, asked);
	assert.strictEqual(first(await runSlash(ana(), 'redeem', { title: 'Alien' })).content, asked);
	assert.strictEqual(first(await runPrefix(ana(), 'redeem Hob')).content, 'Did you mean **The Hobbit (2012)**? Type its title in full, or give its code: `movie|The Hobbit (2012)`.');
	assert.ok(!game.calls.some((c) => c[0] === 'creditManual' || c[0] === 'redeem'));
	for (const typed of ['Aliens', 'aliens (1986)', 'movie|Aliens (1986)', 'Matrix', 'the matrix', 'Hobbit (2012)']) {
		game.calls.length = 0;
		await runPrefix(ana(), `check ${typed}`);
		assert.strictEqual(game.calls.filter((c) => c[0] === 'creditManual').length, 1, `${typed} names a title in full`);
	}
});

test('redeem, announce, unlink and retry pass the slot the caller means and show the game\'s answer', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 }, { key: '1::zack', slot: 'Zack 2', userId: ANA, watchId: 1 });
	assert.strictEqual(first(await runPrefix(ana(), 'redeem Alien slot="Zack 2"')).content, 'redeemed movie|Alien (1979)');
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'redeem'), ['redeem', '1::zack', 'movie|Alien (1979)']);
	assert.strictEqual(first(await runPrefix(ana(), 'announce off Zack')).content, 'announce off');
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'setAnnounce'), ['setAnnounce', '0::zack', 'off']);
	assert.strictEqual(first(await runSlash(ana(), 'unlink', { slot: '1::zack' })).content, 'Unlinked 1::zack.');
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'unlink'), ['unlink', '1::zack', ANA]);
	assert.match(first(await runPrefix(ana(), 'retry Zack')).content, /Reconnecting 0::zack\./);
	assert.match(first(await runPrefix(ana(), 'retry')).content, /Several slots match/);
	assert.match(first(await runPrefix(ana(), 'unlink')).content, /Which slot\?/);
	assert.match(first(await runPrefix(ana(), 'announce')).content, /On or off\?/);
	assert.strictEqual(first(await runPrefix(ben(), 'retry')).content, 'No Plex Media slot is linked to you. Once a seed with your list is up, `/apmedia link <slot>` links your slot and claims it for you.');
	assert.strictEqual(first(await runSlash(ben(), 'status', {})).content, 'No Plex Media slot is linked.\nOnce a seed with your list is up, `/apmedia link <slot>` links your slot and claims it for you.');
});

test('link\'s description and help say a link takes a free claim', () => {
	const spec = apmedia._internal.SUBCOMMANDS.find((s) => s.name === 'link');
	assert.strictEqual(spec.description, 'Tie a Plex Media slot of a watched room to you, claiming it if free');
	assert.strictEqual(spec.description.length, 67);
	const help = apmedia._internal.helpEmbed({ config: { commandPrefix: '?' } }).data.description;
	assert.ok(help.includes('> `?apmedia link <slot> [watch=n]`: Once the seed is up, tie your slot to you, and take its `?ap claim` if nobody holds it.\n\n**'), help);
	assert.ok(!help.includes('ap claim <slot>'), 'no separate claim step');
});

const HELD = (over = {}) => ({ ok: true, slot: 'Zack', userId: ANA, boundAt: 1791300000000, held: { pending: 0, banked: 1 }, message: '`Zack` holds progress an unlink would drop: 1 check banked. An unlink can keep that progress 30 days, for a new link of this slot on the same seed, or drop it.', ...over });
const unlinks = (game) => game.calls.filter((c) => c[0] === 'unlink');

test('unlink of a slot holding progress asks first: buttons on slash, the typed forms on prefix, and nothing is unlinked', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	game.previews['0::zack'] = HELD();
	const asked = first(await runSlash(ana(), 'unlink', { slot: 'Zack' }));
	assert.strictEqual(asked.content, HELD().message);
	const [keep, drop] = asked.components[0].toJSON().components;
	const token = /^apmedia:unlink:([^:]+):keep$/.exec(keep.custom_id)[1];
	assert.deepStrictEqual([keep.label, drop.custom_id, drop.label], ['Unlink, keep 30 days', `apmedia:unlink:${token}:drop`, 'Unlink and drop']);
	assert.deepStrictEqual(buttons._questions.get(token), { userId: ANA, key: '0::zack', slotUser: ANA, boundAt: 1791300000000, at: buttons._questions.get(token).at });
	assert.deepStrictEqual(asked.allowedMentions, NO_PINGS);
	const typed = first(await runPrefix(ana(), 'unlink zack'));
	assert.strictEqual(typed.content, `${HELD().message}\nType \`!apmedia unlink zack keep\` or \`!apmedia unlink zack drop\`.`);
	assert.strictEqual(typed.components, undefined);
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'unlinkPreview'), [['unlinkPreview', '0::zack', { by: ANA }], ['unlinkPreview', '0::zack', { by: ANA }]],
		'the asker goes with the question, which names the slot\'s player when they differ');
	assert.deepStrictEqual(unlinks(game), []);
	game.previews['0::zack'] = { ok: false, message: 'There is no such Plex Media slot.' };
	assert.strictEqual(first(await runPrefix(ana(), 'unlink Zack')).content, 'There is no such Plex Media slot.');
	game.bindings.push({ key: '0::benplex', slot: 'BenPlex', userId: BEN, watchId: 0 });
	game.previews['0::benplex'] = HELD({ slot: 'BenPlex', userId: BEN, boundAt: 1791200000000 });
	const boss = first(await runSlash(owner(), 'unlink', { slot: 'BenPlex' }));
	const bossToken = /^apmedia:unlink:([^:]+):keep$/.exec(boss.components[0].toJSON().components[0].custom_id)[1];
	const kept = buttons._questions.get(bossToken);
	assert.deepStrictEqual([kept.userId, kept.key, kept.slotUser, kept.boundAt], [OWNER, '0::benplex', BEN, 1791200000000], 'the asker answers; the slot is Ben\'s');
	await runPrefix(owner(), 'unlink BenPlex');
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'unlinkPreview' && c[1] === '0::benplex'), [['unlinkPreview', '0::benplex', { by: OWNER }], ['unlinkPreview', '0::benplex', { by: OWNER }]]);
	assert.deepStrictEqual(unlinks(game), []);
});

test('unlink <slot> keep or drop answers the question as typed; the answer word alone asks which slot', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	game.previews['0::zack'] = HELD();
	assert.strictEqual(first(await runPrefix(ana(), 'unlink Zack keep')).content, 'Unlinked 0::zack, kept.');
	assert.strictEqual(first(await runPrefix(ana(), 'unlink  zack   DROP')).content, 'Unlinked 0::zack.');
	assert.deepStrictEqual(unlinks(game), [['unlink', '0::zack', ANA, { keep: true }], ['unlink', '0::zack', ANA, { keep: false }]]);
	assert.ok(!game.calls.some((c) => c[0] === 'unlinkPreview'), 'an answer needs no question');
	game.calls.length = 0;
	for (const [who, word] of [[ana(), 'drop'], [ana(), 'keep'], [ben(), 'drop']]) {
		assert.strictEqual(first(await runPrefix(who, `unlink ${word}`)).content, 'Which slot? `!apmedia unlink <slot>`; `/apmedia status` lists yours.', `${who.username}: ${word}`);
	}
	assert.match(first(await runPrefix(ana(), 'unlink Nobody keep')).content, /^No linked Plex Media slot is called `Nobody keep`\./, 'any other text is the slot, whole');
	assert.deepStrictEqual(unlinks(game), []);
});

test('a slot named with a last word keep is that slot, and the owner\'s keep or drop reaches a friend\'s slot', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 }, { key: '0::zack keep', slot: 'Zack keep', userId: ANA, watchId: 0 },
		{ key: '0::benplex', slot: 'BenPlex', userId: BEN, watchId: 0 });
	game.previews['0::zack keep'] = HELD({ slot: 'Zack keep' });
	const asked = first(await runPrefix(ana(), 'unlink Zack keep'));
	assert.ok(asked.content.endsWith('Type `!apmedia unlink Zack keep keep` or `!apmedia unlink Zack keep drop`.'), asked.content);
	assert.deepStrictEqual(unlinks(game), []);
	await runPrefix(ana(), 'unlink Zack keep keep');
	assert.deepStrictEqual(unlinks(game), [['unlink', '0::zack keep', ANA, { keep: true }]]);
	game.calls.length = 0;
	assert.strictEqual(first(await runPrefix(owner(), 'unlink BenPlex keep')).content, 'Unlinked 0::benplex, kept.');
	assert.deepStrictEqual(unlinks(game), [['unlink', '0::benplex', OWNER, { keep: true }]]);
	assert.match(first(await runPrefix(ana(), 'unlink BenPlex drop')).content, /^No linked Plex Media slot is called `BenPlex drop`\./, 'a player reaches no one else\'s slot');
	assert.strictEqual(unlinks(game).length, 1);
});

test('unlink\'s description and help say it asks first and can keep the progress 30 days', () => {
	assert.strictEqual(apmedia._internal.SUBCOMMANDS.find((s) => s.name === 'unlink').description, 'Drop a slot link (asks first if it holds progress)');
	const help = apmedia._internal.helpEmbed(BOT).data.description;
	assert.ok(help.includes('> `!apmedia retry [slot]` / `!apmedia unlink <slot> [keep|drop]`: Reconnect a refused or stale slot, or drop it; with progress, unlink asks first and can keep it 30 days.\n'), help);
});

test('ff spends a Fast Forward on a title named in full, from slash or prefix text, and never on a guess', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 }, { key: '1::zack', slot: 'Zack 2', userId: ANA, watchId: 1 });
	const spent = () => game.calls.filter((c) => c[0] === 'fastForward');
	assert.strictEqual(first(await runSlash(ana(), 'ff', { title: 'The Matrix', slot: 'Zack' })).content, 'forwarded movie|The Matrix (1999)');
	assert.strictEqual(first(await runPrefix(ana(), 'ff Alien slot="Zack 2"')).content, 'forwarded movie|Alien (1979)');
	assert.deepStrictEqual(spent(), [['fastForward', '0::zack', 'movie|The Matrix (1999)'], ['fastForward', '1::zack', 'movie|Alien (1979)']]);
	assert.strictEqual(first(await runPrefix(ana(), 'ff')).content,
		'Which title? `!apmedia ff <title>` earns its next checkpoint (with Timesanity Strict on, 10 minutes of it count as heard).');
	assert.match(first(await runPrefix(ana(), 'ff Matr slot=Zack')).content, /^Did you mean \*\*The Matrix \(1999\)\*\*\?/);
	assert.strictEqual(spent().length, 2, 'a title named in part spends nothing');
	assert.match(first(await runPrefix(ben(), 'ff Alien')).content, /No Plex Media slot is linked to you/);
});

test('snackbar shows the terms or buys one item, from a slash choice or the words people type', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 }, { key: '1::zack', slot: 'Zack 2', userId: ANA, watchId: 1 });
	const asked = () => game.calls.filter((c) => c[0] === 'snackBar').map((c) => [c[1], c[2].buy]);
	assert.strictEqual(first(await runSlash(ana(), 'snackbar', { slot: 'Zack' })).content, 'snack bar null');
	assert.strictEqual(first(await runSlash(ana(), 'snackbar', { buy: 'fast-forward', slot: 'Zack' })).content, 'snack bar fastForward');
	await runPrefix(ana(), 'snackbar buy rc slot=Zack');
	await runPrefix(ana(), 'snackbar remote-control Zack 2');
	await runPrefix(ana(), 'snackbar buy=ff Zack');
	await runPrefix(ana(), 'snackbar Zack 2');
	assert.deepStrictEqual(asked(), [
		['0::zack', null], ['0::zack', 'fastForward'], ['0::zack', 'remoteControl'], ['1::zack', 'remoteControl'], ['0::zack', 'fastForward'], ['1::zack', null],
	]);
	assert.strictEqual(first(await runPrefix(ana(), 'snackbar buy popcorn slot=Zack')).content,
		'`popcorn` is not on the menu. The Snack Bar sells `fast-forward` and `remote-control`: `!apmedia snackbar buy fast-forward`.');
	assert.strictEqual(asked().length, 6, 'nothing bought');
	assert.deepStrictEqual(['Fast Forward', 'fast_forward', 'FF', 'Remote Control', 'remote', 'snack'].map(require('../commands/apmedia.js/snackbar.js').itemOf),
		['fastForward', 'fastForward', 'fastForward', 'remoteControl', 'remoteControl', null]);
	const spec = apmedia._internal.SUBCOMMANDS.find((s) => s.name === 'snackbar');
	assert.deepStrictEqual(spec.options.find((o) => o.name === 'buy').choices.map((c) => c.value), ['fast-forward', 'remote-control']);
	const help = apmedia._internal.helpEmbed(BOT).data.description;
	assert.match(help, /`!apmedia ff <title> \[slot=x\]`/);
	assert.match(help, /`!apmedia snackbar \[buy fast-forward\|remote-control\] \[slot=x\]`/);
	assert.ok(help.length <= 4096, `${help.length} characters`);
});

// The bug: the help and the slash description said a Fast Forward skips 10 minutes, and the world's
// default timers put movie and audiobook checkpoints 15 and 30 minutes apart. Without strict it now
// earns the next checkpoint wherever it is.
test('ff\'s description and help say what a Fast Forward earns, with strict and without', () => {
	const spec = apmedia._internal.SUBCOMMANDS.find((s) => s.name === 'ff');
	assert.strictEqual(spec.description, 'Spend a Fast Forward on a title');
	assert.ok(spec.description.length <= 100, `${spec.description.length} characters`);
	const help = apmedia._internal.helpEmbed(BOT).data.description;
	assert.ok(help.includes('`!apmedia ff <title> [slot=x]`: Spend a Fast Forward: earn a title\'s next checkpoint without playing it '
		+ '(with Timesanity Strict on, the 10 minutes from where everything before is heard count as heard instead).\n'), help);
	// The autoskip's line says "skipped" of locked songs in voice, which is no Fast Forward.
	const forward = help.split('\n').filter((line) => /fast[ -]forward|apmedia ff /i.test(line));
	assert.strictEqual(forward.length, 2, 'the ff line and the Snack Bar\'s');
	assert.ok(!/skip|within 10 minutes/i.test(`${spec.description}\n${forward.join('\n')}`), 'nothing says it skips, or reaches only 10 minutes');
});

// The bug: no player text said that the bot skips the songs of a locked playlist part in voice.
test('the help says in one line, under PLAYING, that a locked playlist song is skipped in voice, and still fits an embed', () => {
	const help = apmedia._internal.helpEmbed(BOT).data.description;
	// An album's song in a locked part is skipped too (lockedFor), so the line promises no album a play.
	const line = '> In the bot\'s voice channel, a song of a playlist part still locked for someone listening is skipped, unless someone there has it open; an album never locks a song.';
	const lines = help.split('\n');
	assert.strictEqual(lines.filter((l) => /skip/i.test(l) && !l.includes('apmedia switch')).length, 1);
	assert.ok(!/always play/i.test(help), help);
	const at = lines.indexOf(line);
	assert.ok(at > lines.indexOf('**\u{1F37F} PLAYING**') && at < lines.indexOf('**\u{1F527} OWNER**'), help);
	assert.ok(help.length <= 4096, `${help.length} characters`);
});

// The bug: slot= takes one word, so `slot=Zack 2` named the slot `Zack` and handed the `2` to the rest
// of the command: a trade went to the other slot, and `ff Toy Story slot=Zack 2` spent that slot's
// Fast Forward on Toy Story 2, with no word of either.
test('stray words after an unquoted slot= are refused with how to write it, and nothing is spent', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 }, { key: '1::zack', slot: 'Zack 2', userId: ANA, watchId: 1 });
	game.entries = [{ t: 'Toy Story', y: 1995 }, { t: 'Toy Story 2', y: 1999 }, { t: 'The Matrix', y: 1999 }];
	const spent = () => game.calls.filter((c) => c[0] === 'snackBar' || c[0] === 'fastForward').map((c) => [c[0], c[1], c[0] === 'snackBar' ? c[2].buy : c[2]]);
	const asked = 'Is the slot `Zack 2`? Then put it in quotes: `slot="Zack 2"`. If it is `Zack`, put `slot=Zack` last. Nothing was spent.';
	for (const typed of ['snackbar buy rc slot=Zack 2', 'snackbar rc slot=Zack 2', 'snackbar slot=Zack 2', 'ff Toy Story slot=Zack 2', 'ff The Matrix slot=Zack 2']) {
		assert.strictEqual(first(await runPrefix(ana(), typed)).content, asked, typed);
	}
	for (const typed of ['snackbar buy rc Slot=Zack 2', 'ff Toy Story SLOT=Zack 2', 'ff Toy Story s_lot=Zack 2']) {
		assert.strictEqual(first(await runPrefix(ana(), typed)).content, asked, `${typed}: the key is read as takeKeys reads it`);
	}
	for (const typed of [
		"snackbar buy rc slot='Zack 2'", "ff Toy Story slot='Zack 2'", "snackbar slot='Zack 2' buy rc",
		'snackbar buy rc slot=\u2018Zack 2\u2019', 'ff Toy Story slot=\u2019Zack 2\u2019',
		'ff Toy Story slot=\u2019Zack 2 \u2018',
	]) {
		assert.strictEqual(first(await runPrefix(ana(), typed)).content, asked, `${typed}: single quotes, curly as a phone types them too, are no quotes to slot=, and the hint leaves them out`);
	}
	for (const typed of ['ff Toy Story slot=Zack 2 slot=Zack', 'ff Toy Story slot=Zack slot=Zack 2', 'snackbar slot=Zack 2 buy=rc slot=Zack']) {
		assert.strictEqual(first(await runPrefix(ana(), typed)).content, asked, `${typed}: a slot= typed twice, either one cut short`);
	}
	assert.strictEqual(first(await runPrefix(ana(), 'ff slot=Zack The Matrix slot=Zack')).content,
		'Is the slot `Zack The Matrix`? Then put it in quotes: `slot="Zack The Matrix"`. If it is `Zack`, put `slot=Zack` last. Nothing was spent.',
		'typed twice, slot= leads no longer: every word after the first is the slot\'s');
	assert.strictEqual(first(await runPrefix(ana(), 'ff Alien slot= Zack 2')).content, 'Is the slot `Zack 2`? Then put it in quotes: `slot="Zack 2"`. Nothing was spent.');
	assert.strictEqual(first(await runPrefix(ana(), "ff Alien slot= 'Zack 2'")).content, 'Is the slot `Zack 2`? Then put it in quotes: `slot="Zack 2"`. Nothing was spent.');
	assert.strictEqual(first(await runPrefix(ana(), "ff Alien slot=Zack '")).content, 'Is the slot `Zack`? Then put it in quotes: `slot="Zack"`. Nothing was spent.',
		'a stray quote alone: no second guess that names the same slot');
	assert.strictEqual(first(await runPrefix(ana(), "ff Alien slot= '")).content, 'Is the slot `\'`? Then put it in quotes: `slot="\'"`. Nothing was spent.', 'never an empty name');
	assert.deepStrictEqual(spent(), []);
	await runPrefix(ana(), 'snackbar buy rc slot="Zack 2"');
	await runPrefix(ana(), 'snackbar buy rc slot=Zack');
	await runPrefix(ana(), 'snackbar slot=Zack buy=ff');
	await runPrefix(ana(), 'ff Toy Story slot="Zack 2"');
	await runPrefix(ana(), 'ff Toy Story 2 slot=Zack');
	await runPrefix(ana(), 'ff slot="Zack 2" The Matrix');
	await runPrefix(ana(), 'snackbar slot="Zack 2" buy ff');
	assert.deepStrictEqual(spent(), [
		['snackBar', '1::zack', 'remoteControl'],
		['snackBar', '0::zack', 'remoteControl'],
		['snackBar', '0::zack', 'fastForward'],
		['fastForward', '1::zack', 'movie|Toy Story (1995)'],
		['fastForward', '0::zack', 'movie|Toy Story 2 (1999)'],
		['fastForward', '1::zack', 'movie|The Matrix (1999)'],
		['snackBar', '1::zack', 'fastForward'],
	], 'quoted (words after it too), or last, or followed only by another key, it is read as typed');
});

// The bug: the refusal above took every word after an unquoted slot= for the slot's, so
// `ff slot=Zack The Matrix` and `snackbar slot=Zack buy rc`, which had worked, were refused.
test('a lone slot= may come first: the words the command reads after it are its own, and only the rest is refused', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 }, { key: '1::zack', slot: 'Zack 2', userId: ANA, watchId: 1 });
	game.entries = [{ t: 'Toy Story', y: 1995 }, { t: 'Toy Story 2', y: 1999 }, { t: 'The Matrix', y: 1999 }];
	const spent = () => game.calls.filter((c) => ['snackBar', 'fastForward', 'creditManual'].includes(c[0]))
		.map((c) => [c[0], c[1], c[0] === 'snackBar' ? c[2].buy : c[2], ...(c[0] === 'creditManual' ? [c[3].atMs] : [])]);
	for (const typed of [
		'ff slot=Zack The Matrix', 'snackbar slot=Zack buy rc', 'snackbar slot=Zack BUY RC', 'snackbar slot=Zack Buy rc',
		'snackbar slot=Zack rc', 'snackbar slot=Zack remote control', 'snackbar slot=Zack buy fast forward', 'snackbar slot=Zack',
		'check at=45m slot=Zack Toy Story 2',
	]) {
		await runPrefix(ana(), typed);
	}
	assert.deepStrictEqual(spent(), [
		['fastForward', '0::zack', 'movie|The Matrix (1999)'],
		['snackBar', '0::zack', 'remoteControl'],
		['snackBar', '0::zack', 'remoteControl'],
		['snackBar', '0::zack', 'remoteControl'],
		['snackBar', '0::zack', 'remoteControl'],
		['snackBar', '0::zack', 'remoteControl'],
		['snackBar', '0::zack', 'fastForward'],
		['snackBar', '0::zack', null],
		['creditManual', '0::zack', 'movie|Toy Story 2 (1999)', 2700000],
	], 'with nothing before it but the command\'s other pairs, and buy in any case');
	assert.strictEqual(first(await runPrefix(ana(), 'snackbar slot=Zack buy popcorn')).content,
		'`popcorn` is not on the menu. The Snack Bar sells `fast-forward` and `remote-control`: `!apmedia snackbar buy fast-forward`.',
		'the word after buy is read as the item, on the menu or not');
	game.calls.length = 0;
	for (const typed of ['snackbar slot=Zack buy', 'snackbar slot=Zack BUY']) {
		assert.strictEqual(first(await runPrefix(ana(), typed)).content, 'The Snack Bar sells `fast-forward` and `remote-control`: `!apmedia snackbar buy fast-forward`.',
			`${typed}: buy alone is the command's own word, not the rest of the slot's name`);
	}
	const asked = 'Is the slot `Zack 2`? Then put it in quotes: `slot="Zack 2"`. If it is `Zack`, put `slot=Zack` last. Nothing was spent.';
	for (const typed of ['snackbar slot=Zack 2', 'snackbar slot=Zack 2 buy rc', 'snackbar slot=Zack 2 remote control', 'snackbar slot=Zack buy rc 2', 'snackbar buy=ff slot=Zack 2']) {
		assert.strictEqual(first(await runPrefix(ana(), typed)).content, asked, `${typed}: the words the command does not read are the slot's`);
	}
	assert.strictEqual(first(await runPrefix(ana(), 'snackbar buy=ff slot=Zack rc')).content,
		'Is the slot `Zack rc`? Then put it in quotes: `slot="Zack rc"`. If it is `Zack`, put `slot=Zack` last. Nothing was spent.',
		'after buy= the command reads no word');
	assert.deepStrictEqual(spent(), []);
});

// The bug: redeem and check read slot= as one word while ff and snackbar refused the words after it:
// `redeem Toy Story slot=Zack 2` spent Zack's Wild Ticket on Toy Story 2, and check counted it.
test('redeem and check refuse stray words after an unquoted slot= as ff does, and check counts nothing', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 }, { key: '1::zack', slot: 'Zack 2', userId: ANA, watchId: 1 });
	game.entries = [{ t: 'Toy Story', y: 1995 }, { t: 'Toy Story 2', y: 1999 }, { t: 'The Matrix', y: 1999 }];
	const spent = () => game.calls.filter((c) => c[0] === 'redeem' || c[0] === 'creditManual').map((c) => [c[0], c[1], c[2], ...(c[3] ? [c[3].atMs] : [])]);
	const asked = (nothing) => `Is the slot \`Zack 2\`? Then put it in quotes: \`slot="Zack 2"\`. If it is \`Zack\`, put \`slot=Zack\` last. ${nothing}`;
	assert.strictEqual(first(await runPrefix(ana(), 'redeem Toy Story slot=Zack 2')).content, asked('Nothing was spent.'));
	assert.strictEqual(first(await runPrefix(ana(), 'redeem Toy Story slot=Zack slot=Zack 2')).content, asked('Nothing was spent.'));
	for (const typed of ['check Toy Story slot=Zack 2 at=1h', 'check Toy Story slot=Zack 2', 'check Toy Story slot=Zack 2 at 1h', 'check Toy Story SLOT=Zack 2 @1h']) {
		assert.strictEqual(first(await runPrefix(ana(), typed)).content, asked('Nothing was counted.'), typed);
	}
	assert.deepStrictEqual(spent(), []);
	await runPrefix(ana(), 'redeem slot=Zack Toy Story');
	await runPrefix(ana(), 'redeem Toy Story 2 slot=Zack');
	await runPrefix(ana(), 'check slot=Zack Toy Story at 1h30m');
	await runPrefix(ana(), 'check The Matrix slot=Zack at 1h30m');
	await runPrefix(ana(), 'check Toy Story slot=Zack @45m');
	await runPrefix(ana(), 'check Toy Story slot="Zack 2" at 45m');
	assert.deepStrictEqual(spent(), [
		['redeem', '0::zack', 'movie|Toy Story (1995)'],
		['redeem', '0::zack', 'movie|Toy Story 2 (1999)'],
		['creditManual', '0::zack', 'movie|Toy Story (1995)', 5400000],
		['creditManual', '0::zack', 'movie|The Matrix (1999)', 5400000],
		['creditManual', '0::zack', 'movie|Toy Story (1995)', 2700000],
		['creditManual', '1::zack', 'movie|Toy Story (1995)', 2700000],
	], 'first, last, or last before check\'s time, it is read as typed');
});

// The bug: a single quote is no quote to slot=, so `ff slot='Zack 2' The Matrix` read the slot `'Zack`
// and the title `2' The Matrix`, and answered that no slot is called `'Zack` instead of how to write it.
test('a single quote a leading slot= opens gives the slot the words up to the one that closes it, curly ones too', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 }, { key: '1::zack', slot: 'Zack 2', userId: ANA, watchId: 1 });
	game.entries = [{ t: 'Toy Story', y: 1995 }, { t: 'Toy Story 2', y: 1999 }, { t: 'The Matrix', y: 1999 }, { t: 'Singin\' in the Rain', y: 1952 }];
	const spent = () => game.calls.filter((c) => ['snackBar', 'fastForward', 'redeem', 'creditManual'].includes(c[0]));
	const asked = (nothing) => `Is the slot \`Zack 2\`? Then put it in quotes: \`slot="Zack 2"\`. If it is \`Zack\`, put \`slot=Zack\` last. ${nothing}`;
	for (const typed of [
		"ff slot='Zack 2' The Matrix", 'ff slot=\u2018Zack 2\u2019 The Matrix', 'ff slot=\u2019Zack 2\u2019 The Matrix', "ff slot='Zack 2'",
		"redeem slot='Zack 2' Toy Story", 'redeem slot=\u2018Zack 2\u2019 Toy Story', 'redeem slot=\u2019Zack 2\u2019 Toy Story',
		"snackbar slot='Zack 2' buy rc", 'snackbar slot=\u2018Zack 2\u2019 buy rc',
		'ff slot=\u2019Zack 2 \u2018 The Matrix',
	]) {
		assert.strictEqual(first(await runPrefix(ana(), typed)).content, asked('Nothing was spent.'), typed);
	}
	for (const typed of ["check slot='Zack 2' Toy Story at 1h", 'check slot=\u2018Zack 2\u2019 Toy Story', 'check at=45m slot=\u2019Zack 2\u2019 Toy Story']) {
		assert.strictEqual(first(await runPrefix(ana(), typed)).content, asked('Nothing was counted.'), typed);
	}
	assert.strictEqual(first(await runPrefix(ana(), "ff slot=' Zack 2' The Matrix")).content, 'Is the slot `Zack 2`? Then put it in quotes: `slot="Zack 2"`. Nothing was spent.',
		'a quote alone opens too');
	assert.strictEqual(first(await runPrefix(ana(), "ff slot='Zack 2' Singin' in the Rain")).content, asked('Nothing was spent.'),
		'the first word that closes it ends the slot\'s name, not an apostrophe in the title after it');
	assert.strictEqual(first(await runPrefix(ana(), "snackbar slot='Zack 2' buy rc 3")).content,
		'Is the slot `Zack 2\' 3`? Then put it in quotes: `slot="Zack 2\' 3"`. If it is `Zack`, put `slot=Zack` last. Nothing was spent.',
		'after the closing word the command reads its own words as before, and a word left over is the slot\'s too');
	assert.strictEqual(first(await runPrefix(ana(), "ff slot='Zack The Matrix")).content, 'No linked Plex Media slot is called `\'Zack`.', 'a quote no later word closes gives the slot no word');
	assert.strictEqual(first(await runPrefix(ana(), "ff slot='Zack Ocean's Eleven")).content, 'No linked Plex Media slot is called `\'Zack`.', 'an apostrophe inside a word closes nothing');
	assert.strictEqual(first(await runPrefix(ana(), "ff slot='Zack' Singin' in the Rain")).content, 'No linked Plex Media slot is called `\'Zack\'`.',
		'a quote the value closes itself gives the slot no word');
	assert.strictEqual(first(await runPrefix(ana(), 'ff slot=\u2018Zack\u2019 Singin\u2019 in the Rain')).content, 'No linked Plex Media slot is called `\u2018Zack\u2019`.',
		'a curly one too');
	assert.deepStrictEqual(spent(), []);
	await runPrefix(ana(), "ff slot=Zack Singin' in the Rain");
	assert.deepStrictEqual(spent(), [['fastForward', '0::zack', 'movie|Singin\' in the Rain (1952)']], 'a value that opens no quote leaves a title its apostrophes');
});

// The bug: a slot whose name starts with a quote mark gave the title's first word to it, so
// `ff slot='Tis Singin' in the Rain` asked whether the slot was `Tis Singin` instead of spending.
test('a leading slot= value that names a slot as typed opens no quote', async () => {
	const { game } = use();
	game.bindings.push(
		{ key: '0::tis', slot: '\'Tis', userId: ANA, watchId: 0 },
		{ key: '1::til', slot: '\u2019Til', userId: ANA, watchId: 1 },
		{ key: '2::twas', slot: '\'Twas', userId: BEN, watchId: 2 },
	);
	game.entries = [{ t: 'Singin\' in the Rain', y: 1952 }];
	const spent = () => game.calls.filter((c) => ['fastForward', 'redeem', 'creditManual'].includes(c[0]));
	const rain = 'movie|Singin\' in the Rain (1952)';
	for (const typed of ["ff slot='Tis Singin' in the Rain", "redeem slot='Tis Singin' in the Rain", "check slot='Tis Singin' in the Rain at 1h", "ff slot=\u2019Til Singin' in the Rain"]) {
		await runPrefix(ana(), typed);
	}
	await runPrefix(owner(), "check slot='Twas Singin' in the Rain at 1h");
	assert.deepStrictEqual(spent(), [
		['fastForward', '0::tis', rain],
		['redeem', '0::tis', rain],
		['creditManual', '0::tis', rain, { atMs: 3600000, by: ANA }],
		['fastForward', '1::til', rain],
		['creditManual', '2::twas', rain, { atMs: 3600000, by: OWNER }],
	], 'the owner checks any slot, so Ben\'s counts for them too');
});

// The bug: the item was one word, so the names the bot itself uses ("remote control", "fast forward")
// were read as an item and a slot, or as a slot alone; and a slot named RC bought a Remote Control
// when its player asked to see its Snack Bar.
test('snackbar reads the items\' own two-word names, and a slot named like an item shows its Snack Bar', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 }, { key: '1::zack', slot: 'Zack 2', userId: ANA, watchId: 1 });
	const asked = () => game.calls.filter((c) => c[0] === 'snackBar').map((c) => [c[1], c[2].buy]);
	for (const typed of ['snackbar buy remote control Zack', 'snackbar remote control Zack', 'snackbar fast forward Zack 2', 'snackbar buy Fast Forward slot=Zack', 'snackbar REMOTE CONTROL slot="Zack 2"']) {
		await runPrefix(ana(), typed);
	}
	assert.deepStrictEqual(asked(), [['0::zack', 'remoteControl'], ['0::zack', 'remoteControl'], ['1::zack', 'fastForward'], ['0::zack', 'fastForward'], ['1::zack', 'remoteControl']]);
	assert.strictEqual(first(await runPrefix(ana(), 'snackbar buy fast slot=Zack')).content,
		'`fast` is not on the menu. The Snack Bar sells `fast-forward` and `remote-control`: `!apmedia snackbar buy fast-forward`.');

	game.calls.length = 0;
	game.bindings = [{ key: '0::rc', slot: 'RC', userId: ANA, watchId: 0 }, { key: '0::ff', slot: 'ff', userId: ANA, watchId: 0 }];
	for (const typed of ['snackbar RC', 'snackbar FF', 'snackbar rc RC', 'snackbar buy rc ff', 'snackbar rc slot=RC']) await runPrefix(ana(), typed);
	assert.deepStrictEqual(asked(), [['0::rc', null], ['0::ff', null], ['0::rc', 'remoteControl'], ['0::ff', 'remoteControl'], ['0::rc', 'remoteControl']]);
	assert.strictEqual(first(await runPrefix(ana(), 'snackbar buy RC')).content, 'Several slots match.', 'after buy the word is the item, and the slot is still to name');
	game.calls.length = 0;
	game.bindings = [{ key: '0::rc', slot: 'RC', userId: BEN, watchId: 0 }];
	assert.match(first(await runPrefix(ana(), 'snackbar RC')).content, /^No Plex Media slot is linked to you\./, 'only the caller\'s own slots are slots here');
	assert.deepStrictEqual(asked(), []);
});

// The bug: the two-word name was read before a slot's, so with slots `Control Freak` and `Freak`,
// "remote Control Freak" was the item "remote Control" and bought a Remote Control for `Freak`.
test('remote before the name of one of your slots is the item alone, and the slot is that one', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::cf', slot: 'Control Freak', userId: ANA, watchId: 0 }, { key: '0::freak', slot: 'Freak', userId: ANA, watchId: 0 });
	const asked = () => game.calls.filter((c) => c[0] === 'snackBar').map((c) => [c[1], c[2].buy]);
	for (const typed of ['snackbar buy remote Control Freak', 'snackbar remote Control Freak', 'snackbar buy rc Freak', 'snackbar buy remote control slot=Freak', 'snackbar slot=Freak remote control']) {
		await runPrefix(ana(), typed);
	}
	assert.deepStrictEqual(asked(), [['0::cf', 'remoteControl'], ['0::cf', 'remoteControl'], ['0::freak', 'remoteControl'], ['0::freak', 'remoteControl'], ['0::freak', 'remoteControl']]);
	game.calls.length = 0;
	game.bindings = [{ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 }, { key: '0::control', slot: 'Control', userId: ANA, watchId: 0 }];
	await runPrefix(ana(), 'snackbar slot=Zack remote control');
	await runPrefix(ana(), 'snackbar slot=Zack buy remote control');
	assert.deepStrictEqual(asked(), [['0::zack', 'remoteControl'], ['0::zack', 'remoteControl']], 'with slot= no word after the item is a slot, so the item keeps both words');
	game.calls.length = 0;
	game.bindings = [{ key: '0::fl', slot: 'Forward Line', userId: ANA, watchId: 0 }, { key: '0::line', slot: 'Line', userId: ANA, watchId: 0 }];
	await runPrefix(ana(), 'snackbar fast forward Line');
	await runPrefix(ana(), 'snackbar buy fast forward Line');
	assert.deepStrictEqual(asked(), [['0::line', 'fastForward'], ['0::line', 'fastForward']], 'fast alone is no item, so the two-word name stays whole');
	game.calls.length = 0;
	game.bindings = [{ key: '0::zp', slot: 'ZackPlex', userId: OWNER, watchId: 0 }, { key: '0::control', slot: 'Control', userId: BEN, watchId: 0 }];
	await runPrefix(owner(), 'snackbar remote control');
	await runPrefix(owner(), 'snackbar buy remote control');
	assert.deepStrictEqual(asked(), [['0::zp', 'remoteControl'], ['0::zp', 'remoteControl']], 'the owner\'s own slots only: Ben\'s `Control` is no slot of theirs');
});

// ---- list and status pages --------------------------------------------------------------------

test('a long list is paged behind buttons only the asker can turn', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	const rows = Array.from({ length: 60 }, (_, i) => ({ title: `Show S01E${String(i + 1).padStart(2, '0')}`, kind: 'episode', runtime: '45m', hinted: false, hintedFor: [], unit: 'Show: Next 3 Episodes', step: Math.ceil((i + 1) / 3) }));
	game.lists.locked = { ok: true, message: '`Zack`: 0 ready, 60 locked, 0 done of 60.', which: 'locked', groups: [{ name: 'Show', kind: 'show', done: 0, total: 60, rows }] };
	const r = first(await runSlash(ana(), 'list', { show: 'locked' }));
	const [prev, next] = r.components[0].toJSON().components;
	assert.ok(prev.disabled && !next.disabled);
	const token = /^apmedia:page:([^:]+):1$/.exec(next.custom_id)[1];
	const kept = buttons._lists.get(token);
	assert.strictEqual(kept.userId, ANA);
	assert.ok(kept.pages.length >= 3);
	assert.ok(kept.pages.every((p) => p.length <= 2000 && p.startsWith('`Zack`: 0 ready, 60 locked')));
	assert.ok(kept.pages.every((p) => (p.match(/^\u2022 /gm) || []).length <= 22), 'at most 22 titles a page, to stay readable');
	assert.match(kept.pages[0], /\u2022 S01E01 \u00B7 45m \u00B7 opened by Show: Next 3 Episodes\n/);
	assert.match(kept.pages[0], /S01E04 \u00B7 45m \u00B7 opened by Show: Next 3 Episodes \(the 2nd\)/);
	assert.match(kept.pages[1], /\*\*Show\*\* \(0 of 60 done\) \(continued\)/);
	assert.match(kept.pages[kept.pages.length - 1], new RegExp(`Page ${kept.pages.length} of ${kept.pages.length}$`));
	const all = kept.pages.join('\n');
	for (let i = 1; i <= 60; i++) assert.strictEqual(all.split(`S01E${String(i).padStart(2, '0')} `).length - 1, 1, `episode ${i} once`);
	const short = first(await runPrefix(ana(), 'list'));
	assert.strictEqual(short.components, undefined, 'one page has no buttons');
	assert.match(first(await runPrefix(ana(), 'list sideways')).content, /No linked Plex Media slot is called `sideways`/, 'a word that is no view is the slot');
	game.lists.done = { ok: true, message: '`Zack`: nothing done.', which: 'done', groups: [] };
	assert.match(first(await runPrefix(ana(), 'list done')).content, /Nothing is done yet\./);
});

// The bug: an empty view kept the slot's line alone, so a Buffering holding the slot's first checks
// went unsaid on the one page that showed nothing else.
test('an empty view keeps the Buffering line under the slot\'s line', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	const buffering = { held: 3, until: 1800000000000 };
	game.lists.done = { ok: true, message: '`Zack`: 0 done.', which: 'done', groups: [], buffering };
	assert.strictEqual(first(await runPrefix(ana(), 'list done')).content,
		'`Zack`: 0 done.\n\u23F3 Buffering: 3 checks held until <t:1800000000:t>.\nNothing is done yet.');
	game.lists.locked = { ok: true, message: '`Zack`: 0 locked.', which: 'locked', groups: [] };
	assert.strictEqual(first(await runSlash(ana(), 'list', { show: 'locked' })).content, '`Zack`: 0 locked.\nNothing is locked.');
});

const HINTED = [
	{ entryKey: 'movie|rk:1', ref: '#1', title: 'The *Matrix* (1999)', kind: 'movie', status: 'ready', unit: null, step: 1, collected: false,
		hints: [{ receiver: 'Bo`b', item: 'Key [x](https://e.x)', priority: true }], tag: 'gap 0:40\u20131:55, heard to 10:30' },
	{ entryKey: 'episode|rk:2', ref: '#2', title: 'Show S01E04', kind: 'episode', status: 'locked', unit: 'Show: Next *3* Episodes', step: 2, collected: false,
		hints: ['A', 'B', 'C', 'D'].map((receiver, i) => ({ receiver, item: `I${i + 1}`, priority: false })), tag: null },
	{ entryKey: 'book|dune', ref: '#3', title: 'Dune', kind: 'book', status: 'done', unit: 'Dune (book)', step: 1, collected: false,
		hints: [{ receiver: 'E', item: 'I5', priority: false }, { receiver: '', item: null, priority: false }], tag: null }
];

test('a Hinted row names the title\'s state, what opens a locked one, three hints and a strict gap, everything escaped', () => {
	const list = require('../commands/apmedia.js/list.js');
	const MARK = String.fromCodePoint(0x1F6A7);
	assert.strictEqual(list.hintRow(HINTED[0]), `\u2022 The \\*Matrix\\* (1999) \u00B7 open \u00B7 **Key \\[x](https://e.x)** for \`Bo'b\` (priority) \u00B7 ${MARK} gap 0:40\u20131:55, heard to 10:30`);
	assert.strictEqual(list.hintRow(HINTED[1]), '\u2022 Show S01E04 \u00B7 locked \u00B7 opened by Show: Next \\*3\\* Episodes (the 2nd) \u00B7 **I1** for `A`, **I2** for `B`, **I3** for `C` and 1 more');
	assert.strictEqual(list.hintRow(HINTED[2]), '\u2022 Dune \u00B7 done \u00B7 **I5** for `E` and an item', 'a done title names no opener; a row without an item or a receiver still counts');
	assert.strictEqual(list.hintRow({ ...HINTED[1], step: 1, hints: HINTED[1].hints.slice(0, 3) }), '\u2022 Show S01E04 \u00B7 locked \u00B7 opened by Show: Next \\*3\\* Episodes \u00B7 **I1** for `A`, **I2** for `B` and **I3** for `C`');
	assert.ok(list.hintRow({ ...HINTED[0], tag: 'gap *1* <@&2>' }).endsWith(`${MARK} gap \\*1\\* \\<@&2>`), 'the tag is plain text');
});

test('the Hinted block heads the ready and locked views, before the groups, and never the done view', async () => {
	const list = require('../commands/apmedia.js/list.js');
	const HEAD = `**${String.fromCodePoint(0x1F4A1)} Hinted** (3)`;
	const movies = [{ name: 'Movies', kind: 'movie', done: 0, total: 1, rows: [{ title: 'Heat (1995)', kind: 'movie', runtime: '2h' }] }];
	const res = (which, groups, extra = {}) => ({ ok: true, message: '`Zack`: 1 ready.', which, groups, hinted: HINTED, ...extra });
	assert.deepStrictEqual(list.listPages(res('ready', movies)),
		[['`Zack`: 1 ready.', '**Ready to watch or hear now:**', HEAD, ...HINTED.map(list.hintRow), '**Movies** (0 of 1 done)', '\u2022 Heat (1995) \u00B7 2h'].join('\n')]);
	assert.deepStrictEqual(list.listPages(res('locked', [], { message: '`Zack`: 0 locked.', buffering: { held: 2, until: 1800000000000 } })),
		[['`Zack`: 0 locked.', '\u23F3 Buffering: 2 checks held until <t:1800000000:t>.', HEAD, ...HINTED.map(list.hintRow), 'Nothing is locked.'].join('\n')],
		'a view with nothing of its own keeps the block, then says it is empty');
	for (const quiet of [res('done', movies), res('ready', movies, { hinted: undefined }), res('ready', movies, { hinted: [] }), res('locked', [], { hinted: null })]) {
		assert.ok(!list.listPages(quiet).join('\n').includes('Hinted'), `${quiet.which} with ${JSON.stringify(quiet.hinted)}`);
	}
	const many = list.listPages(res('ready', movies, { hinted: Array.from({ length: 60 }, (_, i) => ({ ...HINTED[0], title: `Film ${i}`, tag: null })) }));
	assert.ok(many.length > 1 && many.every((p) => p.length <= 2000));
	assert.match(many[1], /\*\*\u{1F4A1} Hinted\*\* \(60\) \(continued\)/u);

	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	game.lists.ready = res('ready', movies);
	const shown = first(await runSlash(ana(), 'list', {})).content;
	assert.ok(shown.startsWith(['`Zack`: 1 ready.', '**Ready to watch or hear now:**', HEAD].join('\n')), shown);
});

// The bug: a long heading repeated as "(continued)" over a long row, plus the page footer, made a
// page Discord refuses (2,075 characters at worst in a fuzz of the old code).
test('no page runs past 2,000 characters or loses its footer, however long a heading or a row', () => {
	const head = [`\`Slot\`: ${'h'.repeat(140)}`, '**Ready to watch or hear now:**'];
	const rows = Array.from({ length: 40 }, (_, i) => `\u2022 R${i}# ${'y'.repeat(i % 7 === 0 ? 2500 : 120)}`);
	const pages = common.paginate(head, [{ title: `**${'T'.repeat(220)}** (0 of 40 done)`, rows }]);
	assert.ok(pages.length > 1);
	for (const [i, page] of pages.entries()) {
		assert.ok(page.length <= 2000, `page ${i + 1} is ${page.length} characters`);
		assert.ok(page.endsWith(`\nPage ${i + 1} of ${pages.length}`), `page ${i + 1} keeps its footer`);
		assert.ok(page.startsWith(head.join('\n')));
		assert.match(page, /^\u2022 R\d+# /m, `page ${i + 1} holds a title, not a heading alone`);
	}
	const all = pages.join('\n');
	for (let i = 0; i < 40; i++) assert.strictEqual(all.split(`R${i}# `).length - 1, 1, `row ${i} once`);
	const single = common.paginate([`\`Slot\`: ${'x'.repeat(2100)}`], []);
	assert.deepStrictEqual(single.map((p) => p.length), [2000]);
	const emoji = common.paginate([`${'x'.repeat(1998)}\u{1F37F}${'y'.repeat(50)}`], []);
	assert.deepStrictEqual(emoji, [`${'x'.repeat(1998)}\u2026`], 'never half an emoji');
	const longRow = common.paginate(['h'], [{ title: null, rows: [`${'x'.repeat(1807)}\u{1F37F}${'y'.repeat(100)}`] }]);
	assert.deepStrictEqual(longRow, [`h\n${'x'.repeat(1807)}\u2026`], 'a long row is cut before an emoji, not through it');
});

// The bug: at 1 to 3 songs a part, a playlist part was only "Road Trip Part 2" everywhere a player
// looked, so nobody could tell which songs a copy or a Wild Ticket would open.
test('a playlist part\'s row names its first three songs after its title, escaped and cut, and counts the rest', () => {
	const list = require('../commands/apmedia.js/list.js');
	const group = { name: 'Road Trip', kind: 'mix' };
	const part = (songs, extra = {}) => ({ title: 'Road Trip Part 2', kind: 'mix', runtime: '4m', songs, ...extra });
	const line = (songs, extra, which = 'ready') => list.rowLine(part(songs, extra), group, which);
	assert.strictEqual(line(['Song D']), '\u2022 Road Trip Part 2 (Song D) \u00B7 4m');
	assert.strictEqual(line(['A', 'B']), '\u2022 Road Trip Part 2 (A and B) \u00B7 4m');
	assert.strictEqual(line(['A', 'B', 'C']), '\u2022 Road Trip Part 2 (A, B and C) \u00B7 4m');
	assert.strictEqual(line(Array.from({ length: 15 }, (_, i) => `S${i + 1}`)), '\u2022 Road Trip Part 2 (S1, S2, S3 and 12 more) \u00B7 4m');
	assert.strictEqual(line(['Song D'], { unit: 'Road Trip: Next 3 Songs', step: 2, tracks: { done: 1, total: 1 } }, 'locked'),
		'\u2022 Road Trip Part 2 (Song D) \u00B7 4m \u00B7 1 of 1 tracks \u00B7 opened by Road Trip: Next 3 Songs (the 2nd)');
	assert.strictEqual(line(['*Hit* <@&123> [x](https://e.x) @everyone']), '\u2022 Road Trip Part 2 (\\*Hit\\* \\<@&123> \\[x](https://e.x) \\@everyone) \u00B7 4m',
		'a song reads as typed: no Markdown, masked link, mention or ping');
	assert.strictEqual(line([`${'x'.repeat(98)}yz`, `${'x'.repeat(99)}yz`]), `\u2022 Road Trip Part 2 (${'x'.repeat(98)}yz and ${'x'.repeat(99)}\u2026) \u00B7 4m`, 'a song is cut at 100 characters');
	assert.strictEqual(line(['\u{1F37F}'.repeat(101)]), `\u2022 Road Trip Part 2 (${'\u{1F37F}'.repeat(99)}\u2026) \u00B7 4m`, 'between emoji, never through one');
	assert.strictEqual(line([]), '\u2022 Road Trip Part 2 \u00B7 4m');
	assert.strictEqual(list.rowLine({ title: 'Heat (1995)', kind: 'movie', runtime: '2h' }, { name: 'Movies', kind: 'movie' }, 'ready'), '\u2022 Heat (1995) \u00B7 2h');

	// Three songs of 100 characters on each of 40 locked parts: every row whole, every page inside 2,000.
	const rows = Array.from({ length: 40 }, (_, i) => part(['a', 'b', 'c'].map((c) => `${c}${i} ${'y'.repeat(120)}`), { title: `Road Trip Part ${i + 1}`, unit: 'Road Trip: Next 3 Songs', step: i + 1 }));
	const pages = list.listPages({ message: '`Zack`: 0 ready, 40 locked, 0 done of 40.', which: 'locked', groups: [{ name: 'Road Trip', kind: 'mix', done: 0, total: 40, rows }] });
	assert.ok(pages.length > 1 && pages.every((p) => p.length <= 2000), pages.map((p) => p.length).join(', '));
	const all = pages.join('\n');
	for (const row of rows) assert.ok(all.includes(`${list.rowLine(row, group, 'locked')}\n`), row.title);
	assert.match(all, /\u2022 Road Trip Part 40 \(a39 y+\u2026, b39 y+\u2026 and c39 y+\u2026\) \u00B7 4m \u00B7 opened by Road Trip: Next 3 Songs \(the 40th\)\n/);
});

const KEY = String.fromCodePoint(0x1F511);
const EMPTY_READY = 'Nothing is ready: everything open is done, or nothing has been unlocked yet.';
const MOVIES = { name: 'Movies', kind: 'movie' };
const matrixRow = (over = {}) => ({ title: 'The Matrix (1999)', kind: 'movie', runtime: '2h16m', hinted: false, hintedFor: [], ...over });

test('a title another player\'s collect checked ends its row with collected and the checkpoints it has left, on any view and in the Hinted block', () => {
	const list = require('../commands/apmedia.js/list.js');
	const MARK = String.fromCodePoint(0x1F6A7);
	const plainRow = '\u2022 The Matrix (1999) \u00B7 2h16m';
	assert.strictEqual(list.rowLine(matrixRow({ collected: true, left: 3 }), MOVIES, 'ready'), `${plainRow} \u00B7 collected, 3 checkpoints left`);
	assert.strictEqual(list.rowLine(matrixRow({ collected: true, left: 1 }), MOVIES, 'locked'), `${plainRow} \u00B7 collected, 1 checkpoint left`);
	assert.strictEqual(list.rowLine(matrixRow({ collected: true, left: 0 }), MOVIES, 'ready'), `${plainRow} \u00B7 collected`, 'a ready row with nothing left: played is on');
	assert.strictEqual(list.rowLine(matrixRow({ collected: true, left: 0 }), MOVIES, 'done'), `${plainRow} \u00B7 collected`);
	assert.strictEqual(list.rowLine(matrixRow({ collected: false, left: 3 }), MOVIES, 'ready'), plainRow, 'a title of the slot\'s own');
	const album = { title: 'Discovery (2001)', kind: 'album', runtime: '14m', tracks: { done: 3, total: 4 }, collected: true, left: 1, unit: 'Discovery (album)', step: 1, hinted: true, hintedFor: ['Link'], expiredUntil: 1800000000000 };
	assert.strictEqual(list.rowLine(album, { name: 'Albums', kind: 'album' }, 'locked'),
		'\u2022 Discovery (2001) \u00B7 14m \u00B7 3 of 4 tracks \u00B7 collected, 1 checkpoint left \u00B7 opened by Discovery (album) \u00B7 \u{1F4A1} hinted for `Link` \u00B7 \u26D4 Rights expired until <t:1800000000:t>',
		'after the tracks, before the opener');
	assert.strictEqual(list.hintRow({ ...HINTED[0], collected: true, left: 8 }),
		`\u2022 The \\*Matrix\\* (1999) \u00B7 open \u00B7 collected, 8 checkpoints left \u00B7 **Key \\[x](https://e.x)** for \`Bo'b\` (priority) \u00B7 ${MARK} gap 0:40\u20131:55, heard to 10:30`);
	assert.strictEqual(list.hintRow({ ...HINTED[1], collected: true, left: 1 }),
		'\u2022 Show S01E04 \u00B7 locked \u00B7 collected, 1 checkpoint left \u00B7 opened by Show: Next \\*3\\* Episodes (the 2nd) \u00B7 **I1** for `A`, **I2** for `B`, **I3** for `C` and 1 more');
	assert.strictEqual(list.hintRow({ ...HINTED[2], collected: true, left: 0 }), '\u2022 Dune \u00B7 done \u00B7 collected \u00B7 **I5** for `E` and an item');
});

test('a ready row other players wait on ends with the key: how many key items and for whom, three named at most', () => {
	const list = require('../commands/apmedia.js/list.js');
	const line = (waiting, over) => list.rowLine(matrixRow({ ...(waiting ? { waiting } : {}), ...over }), MOVIES, 'ready');
	assert.strictEqual(line({ items: 2, players: ['Link', 'Zelda'] }), `\u2022 The Matrix (1999) \u00B7 2h16m \u00B7 ${KEY} 2 key items for \`Link\` and \`Zelda\``);
	assert.strictEqual(line({ items: 1, players: ['Link'] }), `\u2022 The Matrix (1999) \u00B7 2h16m \u00B7 ${KEY} 1 key item for \`Link\``);
	assert.strictEqual(line({ items: 6, players: ['Link', 'Zelda', 'Ana', 'Bo', 'Cy'] }), `\u2022 The Matrix (1999) \u00B7 2h16m \u00B7 ${KEY} 6 key items for \`Link\`, \`Zelda\`, \`Ana\` and 2 more`);
	assert.ok(line({ items: 1, players: ['Li`nk *x*'] }).endsWith(`${KEY} 1 key item for \`Li'nk *x*\``), 'each name in a code span');
	assert.strictEqual(line(null), '\u2022 The Matrix (1999) \u00B7 2h16m', 'no key on a row without waiting');
	assert.strictEqual(line({ items: 1, players: ['Link'] }, { hinted: true, hintedFor: ['Link'], expiredUntil: 1800000000000, collected: true, left: 2 }),
		`\u2022 The Matrix (1999) \u00B7 2h16m \u00B7 collected, 2 checkpoints left \u00B7 \u{1F4A1} hinted for \`Link\` \u00B7 \u26D4 Rights expired until <t:1800000000:t> \u00B7 ${KEY} 1 key item for \`Link\``,
		'the key comes last');
});

test('the ready view\'s waiting note sits right after the list message', () => {
	const list = require('../commands/apmedia.js/list.js');
	const movies = [{ name: 'Movies', kind: 'movie', done: 0, total: 1, rows: [{ title: 'Heat (1995)', kind: 'movie', runtime: '2h' }] }];
	const res = (extra) => ({ ok: true, message: '`Zack`: 1 ready.', slot: 'Zack', which: 'ready', groups: movies, ...extra });
	assert.deepStrictEqual(list.listPages(res({ waitingNote: 'pending', buffering: { held: 2, until: 1800000000000 } })), [[
		'`Zack`: 1 ready.',
		`${KEY} What other players wait on in your titles shows once the room answers: ask again in a moment.`,
		'\u23F3 Buffering: 2 checks held until <t:1800000000:t>.',
		'**Ready to watch or hear now:**',
		'**Movies** (0 of 1 done)',
		'\u2022 Heat (1995) \u00B7 2h'
	].join('\n')]);
	assert.deepStrictEqual(list.listPages(res({ waitingNote: 'offline', slot: 'Za`ck' }))[0].split('\n').slice(0, 3),
		['`Zack`: 1 ready.', `${KEY} What other players wait on shows once \`Za'ck\` is connected.`, '**Ready to watch or hear now:**']);
	assert.deepStrictEqual(list.listPages(res({ waitingNote: 'pending', groups: [] })), [['`Zack`: 1 ready.', `${KEY} What other players wait on in your titles shows once the room answers: ask again in a moment.`, EMPTY_READY].join('\n')]);
	for (const quiet of [null, undefined]) assert.ok(!list.listPages(res({ waitingNote: quiet })).join('\n').includes(KEY), String(quiet));
});

test('list and status name the asker to the game as waitingFor on slash, and nobody on the prefix path, whose replies are public', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	await runSlash(ana(), 'list', {});
	await runPrefix(ana(), 'list');
	await runSlash(ana(), 'list', { show: 'locked' });
	await runPrefix(ana(), 'list done Zack');
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'list'), [
		['list', '0::zack', 'ready', { waitingFor: ANA }],
		['list', '0::zack', 'ready', { waitingFor: null }],
		['list', '0::zack', 'locked', { waitingFor: ANA }],
		['list', '0::zack', 'done', { waitingFor: null }]
	]);
	await runSlash(owner(), 'list', { slot: 'Zack' });
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'list').at(-1), ['list', '0::zack', 'ready', { waitingFor: OWNER }], 'the owner over a friend\'s slot is named too: the game marks only the slot\'s own player');
	game.calls.length = 0;
	await runSlash(ana(), 'status', {});
	await runPrefix(ana(), 'status');
	await runSlash(owner(), 'status', { slot: 'Zack' });
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'status'), [['status', ANA, { waitingFor: ANA }], ['status', ANA, { waitingFor: null }], ['status', '0::zack', { waitingFor: OWNER }]]);
});

test('status: a player sees their own slots, the owner anyone\'s, all of them with nothing named', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	const row = {
		key: '0::zack', watchId: 0, slot: 'Za`ck', userId: ANA, state: 'refused', connection: 'refused',
		stateDetail: { reason: 'InvalidPassword', fix: 'The room\'s password changed: set it with `!ap password 0 <password>`, then `/apmedia retry`.' },
		indexKnown: true, inventoryKnown: false, done: 3, total: 19, goalCount: 15, goalReached: false, ready: 3, locked: 13, pending: 2, banked: 4,
		wildTickets: { received: 2, used: 1, available: 1 }, account: { accountId: 7, name: 'Friend', consent: 'pending', implicit: false },
		lastSession: { title: 'The *Matrix* (1999)', percent: 87, note: '87%: Plex counts a watch at 90%' }, lastCredit: { at: 1731400000000, title: 'Alien' }, announce: false
	};
	game.status = (target) => {
		game.calls.push(['status', target]);
		return { ok: true, message: '1 Plex Media slot', reason: null, bindings: [row] };
	};
	const mine = first(await runSlash(ana(), 'status', {}));
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'status'), [['status', ANA]]);
	assert.match(mine.content, /\u{1F534} `Za'ck` on watch #0: refused/u);
	assert.ok(!mine.content.includes(`<@${ANA}>`), 'their own slot does not name them');
	assert.match(mine.content, /> Refused: The room's password changed/);
	assert.match(mine.content, /> 3 of 19 done, goal: finish 15\. 3 ready, 13 locked \(as at the start/);
	assert.match(mine.content, /> 2 checks waiting to send, 4 checks banked until their titles unlock\./);
	assert.match(mine.content, /> Wild Tickets: 1 to spend/);
	assert.match(mine.content, /> Plex account: `Friend` \(account 7\), waiting for their consent/);
	assert.match(mine.content, /> Last Plex session: \*\*The \\\*Matrix\\\* \(1999\)\*\*, reached 87%: Plex counts a watch at 90%\./);
	assert.match(mine.content, /> Last credit: \*\*Alien\*\* <t:1731400000:R>\./);
	assert.match(mine.content, /> Announcements: off\./);
	game.calls.length = 0;
	const theirs = first(await runSlash(owner(), 'status', {}));
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'status'), [['status', undefined]]);
	assert.match(theirs.content, /`Za'ck` on watch #0 for <@100000000000000001>: refused/);
	game.calls.length = 0;
	await runSlash(owner(), 'status', { user: ana() });
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'status'), [['status', ANA]]);
	assert.match(first(await runSlash(ben(), 'status', { user: ana() })).content, /Only the bot owner can see someone else's slots/);
	game.calls.length = 0;
	await runPrefix(ana(), 'status Zack');
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'status'), [['status', '0::zack']]);
});

// The bug: a seed made with snack_bar_trades 0 showed "0 trades left" for a Snack Bar that never had one.
test('status leaves the Snack Bar out of a seed that allows no trades, and keeps it once the trades are used', () => {
	const status = require('../commands/apmedia.js/status.js');
	// As statusRow fills them in once the room reported the slot's items.
	const row = (snackBar) => ({ snacks: { received: 12, spent: 0, held: 12 }, snackBar, fastForwards: null, remoteControls: null, holds: null, armed: [] });
	assert.deepStrictEqual(status.itemLines(row({ price: 10, trades: 0, tradesLeft: 0 })), []);
	assert.deepStrictEqual(status.itemLines(row({ price: 10, trades: 3, tradesLeft: 0 })),
		['> Snacks: 12. The Snack Bar takes 10 snacks a trade, 0 trades left (`/apmedia snackbar`).']);
	assert.deepStrictEqual(status.itemLines(row(null)), [], 'a seed from before 0.3.0 has no Snack Bar');
});

test('status counts the titles held back by a gap after the counts line, and says nothing at none', () => {
	const status = require('../commands/apmedia.js/status.js');
	const MARK = String.fromCodePoint(0x1F6A7);
	const row = (heldBack) => ({
		slot: 'Zack', watchId: 1, userId: 'u1', connection: 'connected', state: 'active', total: 4, done: 1,
		goalCount: 3, goalReached: false, inventoryKnown: true, ready: 2, locked: 1, heldBack, account: null
	});
	const rows = (heldBack) => status.block(row(heldBack), { showUser: false }).rows;
	assert.strictEqual(rows(2)[1], `> ${MARK} 2 titles have checkpoints held back by a gap: \`/apmedia progress\` lists them.`);
	assert.strictEqual(rows(1)[1], `> ${MARK} 1 title has checkpoints held back by a gap: \`/apmedia progress\` lists it.`);
	assert.match(rows(1)[0], /^> 1 of 4 done/);
	for (const none of [0, undefined]) assert.ok(!rows(none).some((line) => line.includes(MARK)));
});

const STATUS_BASE = {
	slot: 'Zack', watchId: 1, userId: 'u1', connection: 'connected', state: 'active', total: 19, done: 5,
	goalCount: 15, goalReached: false, inventoryKnown: true, ready: 3, locked: 11, account: null
};
const statusRows = (over) => require('../commands/apmedia.js/status.js').block({ ...STATUS_BASE, ...over }, { showUser: false }).rows;

test('the counts line names the done titles another player\'s collect checked, and the goal as the game counts it', () => {
	const counts = (over) => statusRows(over)[0];
	assert.strictEqual(counts({}), '> 5 of 19 done, goal: finish 15. 3 ready, 11 locked.', 'a row without the new fields reads as before');
	assert.strictEqual(counts({ collected: 3, collectedDone: 2, doneOwn: 3, goalDone: 5, goalOwn: false }), '> 5 of 19 done, 2 of them by another player\'s collect, goal: finish 15. 3 ready, 11 locked.');
	assert.strictEqual(counts({ collectedDone: 0, goalDone: 6, goalOwn: false }), '> 5 of 19 done, goal: finish 15 (6 so far). 3 ready, 11 locked.');
	assert.strictEqual(counts({ goalDone: 5 }), '> 5 of 19 done, goal: finish 15. 3 ready, 11 locked.', 'so far only while the goal counts more than done');
	assert.strictEqual(counts({ goalDone: null, goalOwn: false }), '> 5 of 19 done, goal: finish 15. 3 ready, 11 locked.');
	assert.strictEqual(counts({ goalOwn: true, goalDone: 5 }), '> 5 of 19 done, goal: finish 15 without collected titles. 3 ready, 11 locked.');
	assert.strictEqual(counts({ goalOwn: true, goalDone: 9 }), '> 5 of 19 done, goal: finish 15 without collected titles. 3 ready, 11 locked.', 'the own goal ahead of so far');
	assert.strictEqual(counts({ goalOwn: true, goalDone: null, inventoryKnown: false }), '> 5 of 19 done, goal: finish 15 without collected titles. 3 ready, 11 locked (as at the start: the room has not reported its items yet).');
	assert.strictEqual(counts({ done: 15, goalReached: true, goalOwn: true, goalDone: 15 }), '> 15 of 19 done, goal of 15 reached. 3 ready, 11 locked.', 'reached ahead of the own goal');
	assert.strictEqual(counts({ done: 15, goalReached: true, collectedDone: 1, goalDone: 15 }), '> 15 of 19 done, 1 of them by another player\'s collect, goal of 15 reached. 3 ready, 11 locked.');
	assert.strictEqual(counts({ done: 0, goalDone: 1, ready: 3, locked: 16 }), '> 0 of 19 done, goal: finish 15 (1 so far). 3 ready, 16 locked.');
});

test('status puts a polite exit, the waiting-on summary and the held-back count after the counts line, in that order', () => {
	const LEAVE = '\u{1F6AA}';
	const rows = statusRows({ heldBack: 1, leave: { since: 1790000000000, titles: 1, checks: 8, next: 1790000900000 }, waiting: { titles: 3, items: 5, players: ['Link', 'Zelda'] } });
	assert.deepStrictEqual(rows.slice(0, 4), [
		'> 5 of 19 done, goal: finish 15. 3 ready, 11 locked.',
		`> ${LEAVE} Started leaving <t:1790000000:R>: 1 title (8 checks) sent by the bot.`,
		`> ${KEY} Other players wait on 3 of your open titles: 5 key items for \`Link\` and \`Zelda\`.`,
		'> \u{1F6A7} 1 title has checkpoints held back by a gap: `/apmedia progress` lists it.'
	]);
	assert.strictEqual(statusRows({ leave: { since: 1790000000000, titles: 3, checks: 21, next: 1 } })[1], `> ${LEAVE} Started leaving <t:1790000000:R>: 3 titles (21 checks) sent by the bot.`);
	assert.strictEqual(statusRows({ total: null, leave: { since: 1790000000000, titles: 0, checks: 0, next: 1 } })[1], `> ${LEAVE} Started leaving <t:1790000000:R>: 0 titles (0 checks) sent by the bot.`);
	assert.ok(!statusRows({ leave: null }).some((l) => l.includes(LEAVE)));
	assert.strictEqual(statusRows({ waiting: { titles: 1, items: 1, players: ['Link'] } })[1], `> ${KEY} Other players wait on 1 of your open titles: 1 key item for \`Link\`.`);
	assert.ok(statusRows({ waiting: { titles: 2, items: 4, players: ['Link', 'Zelda', 'Ana', 'Bo'] } })[1].endsWith('`Link`, `Zelda`, `Ana` and 1 more.'), 'three named at most');
	for (const waiting of [null, undefined, { titles: 0, items: 0, players: [] }]) {
		assert.ok(!statusRows({ waiting }).some((l) => l.includes(KEY)), JSON.stringify(waiting));
	}
});

test('status shows the Plex playlists after the Plex account line: the first of off, on hold, own check, failed, not made yet, nothing open and the lists', () => {
	const at = 1790000000000;
	const lists = (plexLists, slot = 'ZackPlex') => statusRows({ slot, plexLists }).filter((l) => l.startsWith('> Plex playlists:'));
	const on = { on: true, held: null, watch: { title: 'ZackPlex Watch', count: 3 }, listen: { title: 'ZackPlex Listen', count: 12 }, at, error: null, ownCheck: false, removing: false };
	const NOT_MADE = '> Plex playlists: on, and not made yet: they come with the next update.';
	const OWN_CHECK = '> Plex playlists: Plex did not show the new playlist as the bot\'s (OWN_CHECK), so the bot makes no other: `/apmedia switch playlists off`, then on, tries again.';
	assert.deepStrictEqual(lists(on), ['> Plex playlists: `ZackPlex Watch` (3 titles) and `ZackPlex Listen` (12 songs), updated <t:1790000000:R>.']);
	assert.deepStrictEqual(lists({ ...on, watch: { title: 'ZackPlex Watch', count: 1 }, listen: { title: 'ZackPlex Listen', count: 1 } }), ['> Plex playlists: `ZackPlex Watch` (1 title) and `ZackPlex Listen` (1 song), updated <t:1790000000:R>.']);
	assert.deepStrictEqual(lists({ ...on, listen: null }), ['> Plex playlists: `ZackPlex Watch` (3 titles), updated <t:1790000000:R>. No music is open, so there is no `ZackPlex Listen` right now.']);
	assert.deepStrictEqual(lists({ ...on, watch: null }), ['> Plex playlists: `ZackPlex Listen` (12 songs), updated <t:1790000000:R>. No movie or episode is open, so there is no `ZackPlex Watch` right now.']);
	assert.deepStrictEqual(lists({ ...on, watch: { title: 'Za`ck Watch', count: 2 }, listen: null }, 'Za`ck'), ['> Plex playlists: `Za\'ck Watch` (2 titles), updated <t:1790000000:R>. No music is open, so there is no `Za\'ck Listen` right now.']);
	assert.deepStrictEqual(lists({ ...on, watch: null, listen: null }), ['> Plex playlists: nothing is open, so there are none right now.']);
	assert.deepStrictEqual(lists({ ...on, at: null }), [NOT_MADE]);
	assert.deepStrictEqual(lists({ ...on, listen: { title: null, count: 0 } }), [NOT_MADE], 'a create in flight, or one a stop of the bot cut short');
	assert.deepStrictEqual(lists({ ...on, watch: { title: null, count: 0 }, listen: null }), [NOT_MADE]);
	assert.deepStrictEqual(lists({ ...on, at: null, watch: null, listen: null }), [NOT_MADE]);
	assert.deepStrictEqual(lists({ ...on, error: 'HTTP_503' }), ['> Plex playlists: the last update failed (HTTP_503); the next change tries again.']);
	assert.deepStrictEqual(lists({ ...on, at: null, error: 'TIMEOUT' }), ['> Plex playlists: the last update failed (TIMEOUT); the next change tries again.']);
	assert.deepStrictEqual(lists({ ...on, ownCheck: true, error: 'OWN_CHECK' }), [OWN_CHECK], 'never the failed line');
	assert.deepStrictEqual(lists({ ...on, ownCheck: true, error: null }), [OWN_CHECK]);
	assert.deepStrictEqual(lists({ ...on, held: 'ownerAccount', ownCheck: true, error: 'HTTP_503' }), ['> Plex playlists: on hold, since they are only for the bot owner\'s own slot on the server owner\'s Plex account (account 1).']);
	assert.deepStrictEqual(lists({ ...on, held: 'ownerToken' }), ['> Plex playlists: on hold, since they need `homeOwnerToken` in config/plex.js.']);
	assert.deepStrictEqual(lists({ ...on, on: false, removing: true }), ['> Plex playlists: off, with the ones the bot made still in Plex. The bot tries to delete them again at its next start, and at once on `/apmedia switch playlists off`.']);
	assert.deepStrictEqual(lists({ ...on, on: false, removing: true, held: 'ownerToken', error: 'HTTP_503' }), ['> Plex playlists: off, with the ones the bot made still in Plex. Deleting them needs `homeOwnerToken` in config/plex.js and a stop and start of the bot.']);
	for (const none of [null, undefined]) assert.deepStrictEqual(lists(none), []);
	const rows = statusRows({ slot: 'ZackPlex', plexLists: on, lastCredit: { title: 'Alien', at } });
	assert.strictEqual(rows[rows.findIndex((l) => l.startsWith('> Plex account:')) + 1], lists(on)[0]);
});

test('the playlists line says a list has no playlist while Plex holds none of its open titles or songs, and nothing is open only while neither has any', () => {
	const at = 1790000000000;
	const lists = (plexLists) => statusRows({ slot: 'ZackPlex', plexLists }).filter((l) => l.startsWith('> Plex playlists:'));
	const on = { on: true, held: null, watch: { title: 'ZackPlex Watch', count: 3 }, listen: { title: 'ZackPlex Listen', count: 12 }, at, error: null, ownCheck: false, removing: false, refused: { watch: 0, listen: 0 } };
	const WATCH = '`ZackPlex Watch` (3 titles), updated <t:1790000000:R>.';
	const LISTEN = '`ZackPlex Listen` (12 songs), updated <t:1790000000:R>.';
	const NO_WATCH = 'so there is no `ZackPlex Watch` right now.';
	const NO_LISTEN = 'so there is no `ZackPlex Listen` right now.';
	assert.deepStrictEqual(lists({ ...on, listen: null, refused: { watch: 0, listen: 3 } }), [`> Plex playlists: ${WATCH} Plex holds none of the 3 open songs, ${NO_LISTEN}`]);
	assert.deepStrictEqual(lists({ ...on, listen: null, refused: { watch: 0, listen: 1 } }), [`> Plex playlists: ${WATCH} Plex does not hold the 1 open song, ${NO_LISTEN}`]);
	assert.deepStrictEqual(lists({ ...on, watch: null, refused: { watch: 2, listen: 0 } }), [`> Plex playlists: ${LISTEN} Plex holds none of the 2 open titles, ${NO_WATCH}`]);
	assert.deepStrictEqual(lists({ ...on, watch: null, refused: { watch: 1, listen: 0 } }), [`> Plex playlists: ${LISTEN} Plex does not hold the 1 open title, ${NO_WATCH}`]);
	assert.deepStrictEqual(lists({ ...on, watch: null, listen: null, refused: { watch: 2, listen: 0 } }), [`> Plex playlists: Plex holds none of the 2 open titles, ${NO_WATCH} No music is open, ${NO_LISTEN}`]);
	assert.deepStrictEqual(lists({ ...on, watch: null, listen: null, refused: { watch: 0, listen: 3 } }), [`> Plex playlists: no movie or episode is open, ${NO_WATCH} Plex holds none of the 3 open songs, ${NO_LISTEN}`]);
	assert.deepStrictEqual(lists({ ...on, watch: null, listen: null, refused: { watch: 2, listen: 1 } }), [`> Plex playlists: Plex holds none of the 2 open titles, ${NO_WATCH} Plex does not hold the 1 open song, ${NO_LISTEN}`]);
	for (const refused of [{ watch: 0, listen: 0 }, null, undefined]) {
		assert.deepStrictEqual(lists({ ...on, watch: null, listen: null, refused }), ['> Plex playlists: nothing is open, so there are none right now.'], JSON.stringify(refused));
		assert.deepStrictEqual(lists({ ...on, listen: null, refused }), [`> Plex playlists: ${WATCH} No music is open, ${NO_LISTEN}`], JSON.stringify(refused));
		assert.deepStrictEqual(lists({ ...on, watch: null, refused }), [`> Plex playlists: ${LISTEN} No movie or episode is open, ${NO_WATCH}`], JSON.stringify(refused));
	}
	assert.deepStrictEqual(lists({ ...on, refused: { watch: 2, listen: 3 } }), ['> Plex playlists: `ZackPlex Watch` (3 titles) and `ZackPlex Listen` (12 songs), updated <t:1790000000:R>.'], 'a list with a playlist');
	const refusedBoth = { ...on, watch: null, listen: null, refused: { watch: 2, listen: 3 } };
	assert.deepStrictEqual(lists({ ...refusedBoth, error: 'HTTP_503' }), ['> Plex playlists: the last update failed (HTTP_503); the next change tries again.']);
	assert.deepStrictEqual(lists({ ...refusedBoth, at: null }), ['> Plex playlists: on, and not made yet: they come with the next update.']);
});

test('the failed playlists line says the bot tries again within 3 minutes while a retry is armed, and leaves it to the next change once none is', () => {
	const lists = (plexLists) => statusRows({ slot: 'ZackPlex', plexLists }).filter((l) => l.startsWith('> Plex playlists:'));
	const failed = { on: true, held: null, watch: { title: 'ZackPlex Watch', count: 3 }, listen: null, at: 1790000000000, error: 'HTTP_503', ownCheck: false, removing: false, refused: { watch: 0, listen: 0 } };
	const SOON = '> Plex playlists: the last update failed (HTTP_503); the bot tries again within 3 minutes.';
	const NEXT = '> Plex playlists: the last update failed (HTTP_503); the next change tries again.';
	assert.deepStrictEqual(lists({ ...failed, retrying: true }), [SOON]);
	assert.deepStrictEqual(lists({ ...failed, at: null, error: 'TIMEOUT', retrying: true }), ['> Plex playlists: the last update failed (TIMEOUT); the bot tries again within 3 minutes.']);
	assert.deepStrictEqual(lists({ ...failed, watch: null, refused: { watch: 2, listen: 0 }, retrying: true }), [SOON]);
	for (const retrying of [false, null, undefined]) {
		assert.deepStrictEqual(lists({ ...failed, retrying }), [NEXT], `after the 3-failures notice, or a row without the field: ${retrying}`);
		assert.deepStrictEqual(lists({ ...failed, error: 'UNREACHABLE', retrying }), ['> Plex playlists: the last update failed (UNREACHABLE); the next change tries again.']);
	}
	assert.deepStrictEqual(lists({ ...failed, error: null, retrying: true }), ['> Plex playlists: `ZackPlex Watch` (3 titles), updated <t:1790000000:R>. No music is open, so there is no `ZackPlex Listen` right now.'], 'no failure line without an error');
	assert.deepStrictEqual(lists({ ...failed, ownCheck: true, error: 'OWN_CHECK', retrying: true }), ['> Plex playlists: Plex did not show the new playlist as the bot\'s (OWN_CHECK), so the bot makes no other: `/apmedia switch playlists off`, then on, tries again.']);
	assert.deepStrictEqual(lists({ ...failed, held: 'ownerToken', retrying: true }), ['> Plex playlists: on hold, since they need `homeOwnerToken` in config/plex.js.']);
});

// ---- leave ------------------------------------------------------------------------------------

const LEAVE_ICON = '\u{1F6AA}';
const QUESTION = `${LEAVE_ICON} Give up \`ZackPlex\`? The bot then sends its open titles' checks itself, one title every 15 minutes: titles somebody hinted first, then the ones other players are waiting on, then the rest. It goes on as items open more titles, until nothing on its list is left to check, \`/apmedia unlink\`, or Stop leaving under \`/apmedia leave\`. Buffering pauses it until its hold ends, and a title whose rights are out waits until they are back. Checks it sends stay sent.`;
const GOAL_SENTENCE = 'While it leaves, its goal counts every finished title, collected ones too.';
const CHANNEL_SENTENCE = `<#${CH}> gets a line when it starts, once every open title is sent, and when it ends; the room gets one chat line.`;

/** leaveStatus() as the game answers it for Ben's slot ZackPlex, not leaving, three titles open. */
function leaveAnswer(over = {}) {
	return {
		ok: true, slot: 'ZackPlex', userId: BEN, boundAt: 1791400000000, seedName: 'Seed_PLEX', state: 'active', leaving: false,
		connected: true, known: true, open: 3, openChecks: 23, allChecked: false, since: null, titles: 0, checks: 0, next: null,
		pausedUntil: null, rightsUntil: null, holdMs: 0, goalSent: false, played: false, channelId: CH, ...over
	};
}

function leaveGame(answer) {
	const { game } = use();
	game.bindings.push({ key: '0::zackplex', slot: 'ZackPlex', userId: BEN, watchId: 0 });
	game.leaveStatus = (key) => {
		game.calls.push(['leaveStatus', key]);
		return game.answer;
	};
	game.answer = answer;
	game.leave = async (...args) => {
		game.calls.push(['leave', ...args]);
		return { ok: true, message: 'given up' };
	};
	return game;
}

const noButtons = (r) => !r.components || r.components.length === 0;

test('leave is the owner\'s alone and private on slash, asks which slot, and a refusal carries no buttons', async () => {
	const game = leaveGame(leaveAnswer());
	assert.strictEqual(apmedia.command.slash.ephemeral({ options: { getSubcommand: () => 'leave' } }), true);
	for (const r of [first(await runSlash(ben(), 'leave', { slot: 'ZackPlex' })), first(await runPrefix(ben(), 'leave ZackPlex'))]) {
		assert.strictEqual(r.content, '\u26D4 Only the bot owner can give up a slot.');
		assert.ok(noButtons(r));
	}
	config.ownerId = '';
	assert.match(first(await runSlash(owner(), 'leave', { slot: 'ZackPlex' })).content, /^\u26D4 Only the bot owner can give up a slot, and no owner is set yet/);
	config.ownerId = OWNER;
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'resolveBinding' || c[0] === 'leaveStatus'), [], 'nothing is read for anybody but the owner');
	assert.strictEqual(first(await runPrefix(owner(), 'leave')).content, 'Which slot? `!apmedia leave <slot>`.');
	assert.match(first(await runPrefix(owner(), 'leave NoSuch')).content, /^No linked Plex Media slot is called `NoSuch`\./);
	const stale = '`ZackPlex` is stale, so the bot can send nothing for it. Its room is on another seed now.';
	game.answer = { ok: false, message: stale };
	const refused = first(await runSlash(owner(), 'leave', { slot: 'ZackPlex' }));
	assert.strictEqual(refused.content, stale);
	assert.ok(noButtons(refused));
	assert.strictEqual(buttons._leaves.size, 0, 'no question is kept');
	assert.ok(!game.calls.some((c) => c[0] === 'leave'), 'the command itself gives nothing up');
});

test('the owner\'s leave of a friend\'s slot asks first, with Give it up and Cancel on a question kept for them', async () => {
	const game = leaveGame(leaveAnswer());
	const r = first(await runSlash(owner(), 'leave', { slot: 'ZackPlex' }));
	assert.strictEqual(r.content, `${QUESTION} ${CHANNEL_SENTENCE} Open now: 3 titles (23 checks), about 30 minutes at this pace.`);
	const row = r.components[0].toJSON().components;
	assert.deepStrictEqual(row.map((b) => b.label), ['Give it up', 'Cancel']);
	const token = /^apmedia:leave:([^:]+):go$/.exec(row[0].custom_id)[1];
	const held = buttons._leaves.get(token);
	assert.deepStrictEqual(held, { userId: OWNER, key: '0::zackplex', slotUser: BEN, boundAt: 1791400000000, seedName: 'Seed_PLEX', mode: 'go', at: held.at });
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'resolveBinding').map((c) => c[2].all), [true], 'the owner names anybody\'s slot');
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'leaveStatus'), [['leaveStatus', '0::zackplex']]);
	assert.ok(!game.calls.some((c) => c[0] === 'leave'), 'asking gives nothing up');
	const typed = first(await runPrefix(owner(), 'leave ZackPlex'));
	assert.strictEqual(typed.content, r.content, 'the prefix form asks the same');
	assert.deepStrictEqual(typed.components[0].toJSON().components.map((b) => b.label), ['Give it up', 'Cancel']);
	game.answer = leaveAnswer({ holdMs: 45 * 60000 });
	assert.strictEqual(first(await runSlash(owner(), 'leave', { slot: 'ZackPlex' })).content, `${QUESTION} ${CHANNEL_SENTENCE} Open now: 3 titles (23 checks). Buffering holds the first title's checks for 45 minutes, and the rest take about 30 minutes after that.`);
	game.answer = leaveAnswer({ open: 1, openChecks: 9, holdMs: 45 * 60000 });
	assert.strictEqual(first(await runPrefix(owner(), 'leave ZackPlex')).content, `${QUESTION} ${CHANNEL_SENTENCE} Open now: 1 title (9 checks). Buffering holds its checks for 45 minutes.`);
});

test('the question says how long the open titles take, or why they wait, and the goal sentence only while played is on and the goal not sent', () => {
	const leave = require('../commands/apmedia.js/leave.js');
	const last = (over) => leave.questionText(leaveAnswer(over)).slice(QUESTION.length + 1);
	const pace = (over) => last(over).slice(CHANNEL_SENTENCE.length + 1);
	assert.ok(leave.questionText(leaveAnswer()).startsWith(`${QUESTION} `));
	assert.strictEqual(pace({ open: 1, openChecks: 9 }), 'Open now: 1 title (9 checks), which goes out within a minute of Give it up.');
	assert.strictEqual(pace({ open: 2, openChecks: 1 }), 'Open now: 2 titles (1 check), about 15 minutes at this pace.');
	assert.strictEqual(pace({ open: 3, openChecks: 23 }), 'Open now: 3 titles (23 checks), about 30 minutes at this pace.');
	assert.strictEqual(pace({ open: 4, openChecks: 30 }), 'Open now: 4 titles (30 checks), about 45 minutes at this pace.');
	assert.strictEqual(pace({ open: 5, openChecks: 40 }), 'Open now: 5 titles (40 checks), about 1 hour at this pace.');
	assert.strictEqual(pace({ open: 6, openChecks: 48 }), 'Open now: 6 titles (48 checks), about 1 hour at this pace.', 'rounded to the nearest hour');
	assert.strictEqual(pace({ open: 7, openChecks: 56 }), 'Open now: 7 titles (56 checks), about 2 hours at this pace.');
	assert.strictEqual(pace({ open: 0, openChecks: 0 }), 'None of its titles is open now.');
	assert.strictEqual(pace({ known: false, open: null, openChecks: null, allChecked: null }), 'How many of its titles are open shows once it is connected.');
	const AT = 1790000000000;
	assert.strictEqual(pace({ open: 1, openChecks: 9, pausedUntil: AT }), 'Open now: 1 title (9 checks), going out 15 minutes after Buffering ends at <t:1790000000:t>.');
	assert.strictEqual(pace({ open: 3, openChecks: 23, pausedUntil: AT }), 'Open now: 3 titles (23 checks), the first going out 15 minutes after Buffering ends at <t:1790000000:t>.');
	assert.strictEqual(pace({ open: 0, openChecks: 0, pausedUntil: AT }), 'None of its titles is open now.');
	assert.strictEqual(last({ channelId: null }), 'The room gets one chat line. Open now: 3 titles (23 checks), about 30 minutes at this pace.');
	assert.strictEqual(last({ played: true }), `${GOAL_SENTENCE} ${CHANNEL_SENTENCE} Open now: 3 titles (23 checks), about 30 minutes at this pace.`);
	for (const over of [{ played: true, goalSent: true }, { played: false }, { played: false, goalSent: true }]) {
		assert.ok(!leave.questionText(leaveAnswer(over)).includes(GOAL_SENTENCE), JSON.stringify(over));
	}
});

test('the question\'s rights form is singular for one open title, and plural for two or more', () => {
	const leave = require('../commands/apmedia.js/leave.js');
	const pace = (over) => leave.questionText(leaveAnswer(over)).slice(QUESTION.length + CHANNEL_SENTENCE.length + 2);
	const back = 1790000060000;
	assert.strictEqual(pace({ open: 1, openChecks: 9, rightsUntil: back }), 'Open now: 1 title (9 checks), waiting for its rights, back <t:1790000060:R>.');
	for (const [open, checks, counted] of [[2, 14, '2 titles (14 checks)'], [3, 23, '3 titles (23 checks)']]) {
		assert.strictEqual(pace({ open, openChecks: checks, rightsUntil: back }), `Open now: ${counted}, each waiting for its rights, the first back <t:1790000060:R>.`);
	}
});

test('the question\'s Buffering forms are singular for one open title, and plural for two or more', () => {
	const leave = require('../commands/apmedia.js/leave.js');
	const pace = (over) => leave.questionText(leaveAnswer(over)).slice(QUESTION.length + CHANNEL_SENTENCE.length + 2);
	const MIN = 60000;
	const AT = 1790000000000;
	const ONE = { open: 1, openChecks: 9 };
	const IN_FORCE = 'Open now: 1 title (9 checks), going out 15 minutes after Buffering ends at <t:1790000000:t>.';
	const AT_END = 'Open now: 1 title (9 checks), going out when Buffering ends at <t:1790000000:t>.';
	for (const pausedReleases of [true, null, undefined]) {
		assert.strictEqual(pace({ ...ONE, pausedUntil: AT, pausedReleases }), IN_FORCE, String(pausedReleases));
		assert.strictEqual(pace({ ...ONE, pausedUntil: AT, pausedReleases, rightsUntil: AT + 15 * MIN }), IN_FORCE, `the rights back by the time it names: ${pausedReleases}`);
		assert.strictEqual(pace({ open: 3, openChecks: 23, pausedUntil: AT, pausedReleases }), 'Open now: 3 titles (23 checks), the first going out 15 minutes after Buffering ends at <t:1790000000:t>.', String(pausedReleases));
	}
	assert.strictEqual(pace({ ...ONE, pausedUntil: AT, pausedReleases: false }), AT_END);
	assert.strictEqual(pace({ ...ONE, pausedUntil: AT, pausedReleases: false, rightsUntil: AT }), AT_END, 'the rights back by the hold\'s end');
	assert.strictEqual(pace({ ...ONE, pausedUntil: AT, pausedReleases: false, rightsUntil: AT + MIN }), 'Open now: 1 title (9 checks), waiting for its rights, back <t:1790000060:R>.', 'the rights back after it');
	assert.strictEqual(pace({ open: 3, openChecks: 23, pausedUntil: AT, pausedReleases: false }), 'Open now: 3 titles (23 checks), waiting for Buffering to end at <t:1790000000:t>.');
	assert.strictEqual(pace({ ...ONE, holdMs: 45 * MIN }), 'Open now: 1 title (9 checks). Buffering holds its checks for 45 minutes.');
	assert.strictEqual(pace({ ...ONE, holdMs: MIN }), 'Open now: 1 title (9 checks). Buffering holds its checks for 1 minute.');
	assert.strictEqual(pace({ ...ONE, holdMs: 45 * MIN, pausedUntil: AT }), IN_FORCE, 'a hold in force first');
	assert.strictEqual(pace({ open: 3, openChecks: 23, holdMs: 45 * MIN }), 'Open now: 3 titles (23 checks). Buffering holds the first title\'s checks for 45 minutes, and the rest take about 30 minutes after that.');
	assert.strictEqual(pace({ open: 2, openChecks: 14, pausedUntil: AT }), 'Open now: 2 titles (14 checks), the first going out 15 minutes after Buffering ends at <t:1790000000:t>.');
	assert.strictEqual(pace({ open: 2, openChecks: 14, pausedUntil: AT, pausedReleases: false }), 'Open now: 2 titles (14 checks), waiting for Buffering to end at <t:1790000000:t>.');
});

test('the question says how long a Buffering waiting for the next check holds the first title, and how long the rest take after it', () => {
	const leave = require('../commands/apmedia.js/leave.js');
	const pace = (over) => leave.questionText(leaveAnswer(over)).slice(QUESTION.length + CHANNEL_SENTENCE.length + 2);
	const HOLD = 45 * 60000;
	assert.strictEqual(pace({ open: 1, openChecks: 9, holdMs: HOLD }), 'Open now: 1 title (9 checks). Buffering holds its checks for 45 minutes.');
	assert.strictEqual(pace({ open: 2, openChecks: 14, holdMs: HOLD }), 'Open now: 2 titles (14 checks). Buffering holds the first title\'s checks for 45 minutes, and the rest take about 15 minutes after that.');
	assert.strictEqual(pace({ open: 3, openChecks: 23, holdMs: HOLD }), 'Open now: 3 titles (23 checks). Buffering holds the first title\'s checks for 45 minutes, and the rest take about 30 minutes after that.');
	assert.strictEqual(pace({ open: 5, openChecks: 40, holdMs: 15 * 60000 }), 'Open now: 5 titles (40 checks). Buffering holds the first title\'s checks for 15 minutes, and the rest take about 1 hour after that.');
	for (const holdMs of [0, null, undefined]) {
		assert.strictEqual(pace({ holdMs }), 'Open now: 3 titles (23 checks), about 30 minutes at this pace.', String(holdMs));
		assert.strictEqual(pace({ open: 1, openChecks: 9, holdMs }), 'Open now: 1 title (9 checks), which goes out within a minute of Give it up.', String(holdMs));
	}
	const AT = 1790000000000;
	assert.strictEqual(pace({ holdMs: HOLD, pausedUntil: AT }), 'Open now: 3 titles (23 checks), the first going out 15 minutes after Buffering ends at <t:1790000000:t>.', 'a hold in force first');
	assert.strictEqual(pace({ holdMs: HOLD, rightsUntil: AT + 60000 }), 'Open now: 3 titles (23 checks), each waiting for its rights, the first back <t:1790000060:R>.', 'then the rights');
	assert.strictEqual(pace({ pausedUntil: AT, rightsUntil: AT + 15 * 60000 }), 'Open now: 3 titles (23 checks), the first going out 15 minutes after Buffering ends at <t:1790000000:t>.', 'the rights back by the time the hold lets the first title out');
	assert.strictEqual(pace({ pausedUntil: AT, rightsUntil: AT + 25 * 60000 }), 'Open now: 3 titles (23 checks), each waiting for its rights, the first back <t:1790001500:R>.', 'the rights back after that');
	assert.strictEqual(pace({ open: 1, openChecks: 9, pausedUntil: AT, rightsUntil: AT + 25 * 60000 }), 'Open now: 1 title (9 checks), waiting for its rights, back <t:1790001500:R>.');
	assert.strictEqual(pace({ open: 0, openChecks: 0, holdMs: HOLD }), 'None of its titles is open now.');
	assert.strictEqual(pace({ known: false, open: null, openChecks: null, allChecked: null, holdMs: HOLD }), 'How many of its titles are open shows once it is connected.');
});

test('while the slot leaves, leave shows how far it got with Stop leaving: the first form that holds', async () => {
	const leave = require('../commands/apmedia.js/leave.js');
	const SINCE = 1790000000000;
	const NOW = SINCE + 20 * 60000;
	const leaving = (over) => leaveAnswer({ leaving: true, since: SINCE, titles: 1, checks: 9, next: SINCE + 30 * 60000, open: 2, openChecks: 14, ...over });
	const line = (over) => leave.statusText(leaving(over), NOW);
	const HEAD = `${LEAVE_ICON} \`ZackPlex\` started leaving <t:1790000000:R>: 1 title (9 checks) sent`;
	assert.strictEqual(line({}), `${HEAD}, 2 open titles to go, the next <t:1790001800:R>.`);
	assert.strictEqual(line({ next: SINCE }), `${HEAD}, 2 open titles to go, the next <t:1790001200:R>.`, 'a next already past reads as now');
	assert.strictEqual(line({ open: 1, titles: 3, checks: 21 }), `${LEAVE_ICON} \`ZackPlex\` started leaving <t:1790000000:R>: 3 titles (21 checks) sent, 1 open title to go, the next <t:1790001800:R>.`);
	const PAUSED = `${HEAD}, 2 open titles to go; Buffering pauses it until <t:1790002700:t>, and the next title goes 15 minutes after that.`;
	assert.strictEqual(line({ pausedUntil: SINCE + 45 * 60000 }), PAUSED);
	assert.strictEqual(line({ rightsUntil: SINCE + 50 * 60000 }), `${HEAD}, 2 open titles to go, each waiting for its rights, the first back <t:1790003000:R>.`);
	assert.strictEqual(line({ open: 1, openChecks: 9, rightsUntil: SINCE + 50 * 60000 }), `${HEAD}, 1 open title to go, waiting for its rights, back <t:1790003000:R>.`);
	assert.strictEqual(line({ open: 3, openChecks: 23, rightsUntil: SINCE + 50 * 60000 }), `${HEAD}, 3 open titles to go, each waiting for its rights, the first back <t:1790003000:R>.`);
	const WAITING = 45 * 60000;
	assert.strictEqual(line({ holdMs: WAITING }), `${HEAD}, 2 open titles to go, the next <t:1790001800:R>, and Buffering holds its checks for 45 minutes.`);
	assert.strictEqual(line({ holdMs: 30 * 60000, next: SINCE }), `${HEAD}, 2 open titles to go, the next <t:1790001200:R>, and Buffering holds its checks for 30 minutes.`, 'a next already past reads as now');
	assert.strictEqual(line({ holdMs: WAITING, pausedUntil: SINCE + 45 * 60000 }), PAUSED, 'a hold in force first');
	assert.strictEqual(line({ holdMs: WAITING, rightsUntil: SINCE + 50 * 60000 }), `${HEAD}, 2 open titles to go, each waiting for its rights, the first back <t:1790003000:R>.`, 'then the rights');
	assert.strictEqual(line({ pausedUntil: SINCE + 45 * 60000, rightsUntil: SINCE + 60 * 60000 }), PAUSED, 'the rights back by the time the hold lets the next title out');
	assert.strictEqual(line({ pausedUntil: SINCE + 45 * 60000, rightsUntil: SINCE + 61 * 60000 }), `${HEAD}, 2 open titles to go, each waiting for its rights, the first back <t:1790003660:R>.`, 'the rights back after that');
	assert.strictEqual(line({ holdMs: WAITING, goalSent: true }), `${HEAD}, 2 open titles to go, the next <t:1790001800:R>, and Buffering holds its checks for 45 minutes. Its goal has gone out.`);
	for (const holdMs of [0, null, undefined]) assert.strictEqual(line({ holdMs }), `${HEAD}, 2 open titles to go, the next <t:1790001800:R>.`, String(holdMs));
	assert.strictEqual(line({ holdMs: WAITING, open: 0, openChecks: 0 }), `${HEAD}; no open title is left to send, and the rest go as items open them.`);
	assert.strictEqual(line({ open: 0, openChecks: 0 }), `${HEAD}; no open title is left to send, and the rest go as items open them.`);
	assert.strictEqual(line({ open: 0, openChecks: 0, allChecked: true }), `${HEAD}; every title on its list is checked, so it leaves the seed within a minute.`, 'every title checked, ahead of nothing open');
	assert.strictEqual(line({ connected: false }), `${HEAD}; it waits for the room, since \`ZackPlex\` is not connected now.`);
	assert.strictEqual(line({ known: false, open: null, openChecks: null, allChecked: null }), `${HEAD}; it waits for the room, since \`ZackPlex\` is not connected now.`);
	for (const state of ['stale', 'orphaned']) {
		assert.strictEqual(line({ state, connected: false, known: false, open: null, openChecks: null, allChecked: null }), `${HEAD}; nothing goes out while \`ZackPlex\` is ${state}.`, state);
	}
	assert.strictEqual(line({ goalSent: true }), `${HEAD}, 2 open titles to go, the next <t:1790001800:R>. Its goal has gone out.`);
	assert.strictEqual(line({ goalSent: true, state: 'stale', connected: false, known: false }), `${HEAD}; nothing goes out while \`ZackPlex\` is stale. Its goal has gone out.`);
	assert.ok(!line({ goalSent: false, allChecked: true, open: 0 }).includes('goal'));

	const next = Date.now() + 10 * 60000;
	const game = leaveGame(leaving({ next }));
	const r = first(await runSlash(owner(), 'leave', { slot: 'ZackPlex' }));
	assert.strictEqual(r.content, `${HEAD}, 2 open titles to go, the next <t:${Math.floor(next / 1000)}:R>.`);
	const row = r.components[0].toJSON().components;
	assert.deepStrictEqual(row.map((b) => b.label), ['Stop leaving']);
	assert.strictEqual(buttons._leaves.get(/^apmedia:leave:([^:]+):stop$/.exec(row[0].custom_id)[1]).mode, 'stop');
	game.answer = leaving({ next, holdMs: WAITING });
	assert.strictEqual(first(await runSlash(owner(), 'leave', { slot: 'ZackPlex' })).content, `${HEAD}, 2 open titles to go, the next <t:${Math.floor(next / 1000)}:R>, and Buffering holds its checks for 45 minutes.`);
});

// The bug: with Buffering in force both texts put the first title 15 minutes after the hold's end,
// while a hold whose end lets no held check go (another player's collect checked them, or a longer
// Rights Expired keeps them) sends it at that end.
test('a Buffering whose end lets no held check go pauses the leave until that end alone, and rights back later name their own time', () => {
	const leave = require('../commands/apmedia.js/leave.js');
	const MIN = 60000;
	const AT = 1790000000000;
	const pace = (over) => leave.questionText(leaveAnswer(over)).slice(QUESTION.length + CHANNEL_SENTENCE.length + 2);
	const ALONE = 'Open now: 3 titles (23 checks), waiting for Buffering to end at <t:1790000000:t>.';
	assert.strictEqual(pace({ pausedUntil: AT, pausedReleases: false }), ALONE);
	assert.strictEqual(pace({ open: 1, openChecks: 9, pausedUntil: AT, pausedReleases: false }), 'Open now: 1 title (9 checks), going out when Buffering ends at <t:1790000000:t>.');
	assert.strictEqual(pace({ pausedUntil: AT, pausedReleases: false, rightsUntil: AT }), ALONE, 'the rights back by the hold\'s end');
	assert.strictEqual(pace({ pausedUntil: AT, pausedReleases: false, rightsUntil: AT + 10 * MIN }), 'Open now: 3 titles (23 checks), each waiting for its rights, the first back <t:1790000600:R>.', 'the rights back after it');
	for (const pausedReleases of [true, null, undefined]) {
		assert.strictEqual(pace({ pausedUntil: AT, pausedReleases }), 'Open now: 3 titles (23 checks), the first going out 15 minutes after Buffering ends at <t:1790000000:t>.', String(pausedReleases));
		assert.strictEqual(pace({ pausedUntil: AT, pausedReleases, rightsUntil: AT + 10 * MIN }), 'Open now: 3 titles (23 checks), the first going out 15 minutes after Buffering ends at <t:1790000000:t>.', String(pausedReleases));
	}

	const SINCE = AT;
	const UNTIL = SINCE + 45 * MIN;
	const line = (over) => leave.statusText(leaveAnswer({ leaving: true, since: SINCE, titles: 1, checks: 9, next: SINCE + 30 * MIN, open: 2, openChecks: 14, pausedUntil: UNTIL, ...over }), SINCE + 20 * MIN);
	const LEFT = `${LEAVE_ICON} \`ZackPlex\` started leaving <t:1790000000:R>: 1 title (9 checks) sent, 2 open titles to go`;
	assert.strictEqual(line({ pausedReleases: false }), `${LEFT}; Buffering pauses it until <t:1790002700:t>.`);
	assert.strictEqual(line({ pausedReleases: false, rightsUntil: UNTIL }), `${LEFT}; Buffering pauses it until <t:1790002700:t>.`, 'the rights back by the hold\'s end');
	assert.strictEqual(line({ pausedReleases: false, rightsUntil: UNTIL + MIN }), `${LEFT}, each waiting for its rights, the first back <t:1790002760:R>.`, 'the rights back after it');
	assert.strictEqual(line({ pausedReleases: false, goalSent: true }), `${LEFT}; Buffering pauses it until <t:1790002700:t>. Its goal has gone out.`);
	for (const pausedReleases of [true, null, undefined]) {
		assert.strictEqual(line({ pausedReleases }), `${LEFT}; Buffering pauses it until <t:1790002700:t>, and the next title goes 15 minutes after that.`, String(pausedReleases));
	}
});

test('leave sits after switch in the slash spec, help stays last, and the usage names it', () => {
	const names = apmedia._internal.SUBCOMMANDS.map((s) => s.name);
	assert.strictEqual(names[names.indexOf('switch') + 1], 'leave');
	assert.strictEqual(names[names.length - 1], 'help');
	assert.deepStrictEqual(apmedia._internal.SUBCOMMANDS.find((s) => s.name === 'leave'), {
		name: 'leave', description: 'Owner: give up a slot, its open titles sent 4 an hour',
		options: [{ name: 'slot', type: 'STRING', description: 'The slot to give up', required: true, autocomplete: true }]
	});
	assert.ok(apmedia.command.usage.includes('|switch|leave|help>'), apmedia.command.usage);
	assert.strictEqual(apmedia._internal.HANDLERS.leave, require('../commands/apmedia.js/leave.js'));
	assert.ok(!apmedia._internal.PUBLIC.has('leave'));
});

test('the help names leave in the OWNER block right after the apworld line, within an embed at any prefix', () => {
	for (const p of ['!', '!!!!!']) {
		const help = apmedia._internal.helpEmbed({ config: { commandPrefix: p } }).data.description;
		const lines = help.split('\n');
		const at = lines.indexOf(`> \`${p}apmedia apworld\`: The world file to install in Archipelago.`);
		assert.ok(at > lines.indexOf('**\u{1F527} OWNER**') && lines.indexOf('**\u{1F527} OWNER**') > 0, p);
		assert.strictEqual(lines[at + 1], `> \`${p}apmedia leave <slot>\`: Give up a slot: the bot sends its open titles itself, 4 an hour, hinted ones first.`, p);
		assert.ok(help.length <= 4096, `${help.length} characters at ${p}`);
	}
});

test('the owner\'s slot choices for leave are every slot, and a player\'s their own', async () => {
	const { game } = use();
	await apmedia.command.slash.autocomplete(focus(owner(), 'leave', 'slot', ''));
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'slotNames'), ['slotNames', '', null]);
	game.calls.length = 0;
	await apmedia.command.slash.autocomplete(focus(ana(), 'leave', 'slot', 'za'));
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'slotNames'), ['slotNames', 'za', ANA]);
});

// ---- autocomplete -----------------------------------------------------------------------------

function focus(who, sub, name, value, others = {}) {
	const responded = [];
	return {
		responded,
		commandName: 'apmedia',
		user: who,
		options: {
			getFocused: () => ({ name, value }),
			getSubcommand: () => sub,
			get: (n) => (others[n] === undefined ? null : { name: n, value: others[n] })
		},
		async respond(choices) { responded.push(choices); }
	};
}

test('autocomplete answers from memory: slots from the bindings, titles from the slot, playlists from the cache', async () => {
	const { game, builder } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	const auto = apmedia.command.slash.autocomplete;
	const a = focus(ana(), 'list', 'slot', 'za');
	await auto(a);
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'slotNames'), ['slotNames', 'za', ANA]);
	assert.deepStrictEqual(a.responded[0], [{ name: 'ZackPlex', value: '0::zackplex' }]);
	game.calls.length = 0;
	await auto(focus(owner(), 'list', 'slot', ''));
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'slotNames'), ['slotNames', '', null], 'the owner sees every slot where they may name one');
	game.calls.length = 0;
	await auto(focus(owner(), 'redeem', 'slot', ''));
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'slotNames'), ['slotNames', '', OWNER], 'redeem is the player\'s own');
	const t = focus(ana(), 'check', 'title', 'mat', { slot: '0::zack' });
	await auto(t);
	assert.deepStrictEqual(game.calls.find((c) => c[0] === 'titles'), ['titles', '0::zack', 'mat']);
	assert.strictEqual(t.responded[0].length, 25, 'at most 25 choices');
	game.lists.locked = {
		ok: true, message: '', which: 'locked',
		groups: [{ name: 'Movies', kind: 'movie', done: 0, total: 2, rows: [
			{ title: 'Heat (1995)', ref: 'movie|rk:7', kind: 'movie' },
			{ title: 'Alien (1979)', ref: 'movie|rk:8', kind: 'movie' }
		] }]
	};
	const locked = focus(ana(), 'redeem', 'title', 'ali');
	await auto(locked);
	assert.deepStrictEqual(locked.responded[0], [{ name: 'Alien (1979)', value: 'movie|rk:8' }], 'redeem offers the locked titles only');
	const p = focus(ana(), 'yaml', 'playlist', 'road');
	await auto(p);
	assert.deepStrictEqual(builder.calls, [['cachedPlaylistChoices', 'road']]);
	assert.deepStrictEqual(p.responded[0], [{ name: 'Road Trip (audio, 30 items)', value: '501' }]);
	const every = focus(ana(), 'yaml', 'playlist', '');
	await auto(every);
	assert.deepStrictEqual(every.responded[0].map((c) => c.value), ['501', '502']);
	assert.ok(every.responded[0].every((c) => c.name.length <= 100 && c.value.length <= 100));
	config.apMediaEnabled = false;
	game.calls.length = 0;
	const off = focus(ana(), 'list', 'slot', 'za');
	await auto(off);
	assert.deepStrictEqual(off.responded, [[]]);
	assert.deepStrictEqual(game.calls, []);
});

// The bug: redeem, check and ff offered "Road Trip Part 1", "Road Trip Part 2" and so on, and a song
// typed into the title found nothing.
test('a playlist part\'s choice shows its first song or two after its title, inside 100 characters, and a song typed finds it', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	const ask = async (sub, typed) => {
		const f = focus(ana(), sub, 'title', typed);
		await apmedia.command.slash.autocomplete(f);
		return f.responded[0];
	};
	game.lists.locked = {
		ok: true, message: '', which: 'locked',
		groups: [
			{ name: 'Road Trip', kind: 'mix', done: 0, total: 2, rows: [
				{ title: 'Road Trip Part 1', ref: 'mix|pl:2500:1', kind: 'mix', songs: ['Song A', '\u6771\u4eac', 'Short One'] },
				{ title: 'Road Trip Part 2', ref: 'mix|pl:2500:2', kind: 'mix', songs: ['Song D'] }
			] },
			{ name: 'Movies', kind: 'movie', done: 0, total: 1, rows: [{ title: 'Heat (1995)', ref: 'movie|rk:7', kind: 'movie' }] }
		]
	};
	assert.deepStrictEqual(await ask('redeem', ''), [
		{ name: 'Road Trip Part 1 (Song A, \u6771\u4eac and 1 more)', value: 'mix|pl:2500:1' },
		{ name: 'Road Trip Part 2 (Song D)', value: 'mix|pl:2500:2' },
		{ name: 'Heat (1995)', value: 'movie|rk:7' }
	]);
	assert.deepStrictEqual(await ask('redeem', 'song d'), [{ name: 'Road Trip Part 2 (Song D)', value: 'mix|pl:2500:2' }], 'a song typed finds its part');
	assert.deepStrictEqual((await ask('redeem', '\u6771')).map((c) => c.value), ['mix|pl:2500:1']);
	assert.deepStrictEqual((await ask('redeem', 'part')).map((c) => c.value), ['mix|pl:2500:1', 'mix|pl:2500:2'], 'and its title still does');

	game.titles = (key, prefix) => {
		game.calls.push(['titles', key, prefix]);
		return [{ name: 'Road Trip Part 2', value: 'mix|pl:2500:2', songs: ['Song D', 'Song E'] }, { name: 'Heat (1995)', value: 'movie|rk:7' }];
	};
	for (const sub of ['check', 'ff']) {
		assert.deepStrictEqual(await ask(sub, 'e'), [{ name: 'Road Trip Part 2 (Song D and Song E)', value: 'mix|pl:2500:2' }, { name: 'Heat (1995)', value: 'movie|rk:7' }],
			`${sub}: the songs in the name, and only a name and a value to Discord`);
	}

	const sixty = 'L'.repeat(60);
	game.titles = () => [
		{ name: 'Road Trip Part 1', value: 'a', songs: [sixty, sixty, 'x'] },
		{ name: 'Road Trip Part 2', value: 'b', songs: ['M'.repeat(120)] },
		{ name: 'Road Trip Part 3', value: 'c', songs: ['\u{1F37F}'.repeat(60)] },
		{ name: 'R'.repeat(100), value: 'd', songs: ['Song'] }
	];
	const cut = await ask('check', 'road');
	assert.deepStrictEqual(cut.slice(0, 2), [
		{ name: `Road Trip Part 1 (${sixty} and 2 more)`, value: 'a' },
		{ name: `Road Trip Part 2 (${'M'.repeat(81)}\u2026`, value: 'b' }
	], 'one song where two do not fit, cut where one does not');
	assert.strictEqual(cut[2].name, `Road Trip Part 3 (${'\u{1F37F}'.repeat(40)}\u2026`, 'never half an emoji');
	assert.strictEqual(cut[3].name, `${'R'.repeat(99)}\u2026`);
	assert.ok(cut.every((c) => c.name.length <= 100 && Object.keys(c).join() === 'name,value'));
});

test('the playlist autocomplete reads the game\'s builder, the one whose cache the game warms', async () => {
	const shared = stubBuilder();
	use({ game: stubGame({ builder: () => shared }), builder: null });
	const p = focus(ana(), 'yaml', 'playlist', 'road');
	await apmedia.command.slash.autocomplete(p);
	assert.deepStrictEqual(shared.calls, [['cachedPlaylistChoices', 'road']]);
	assert.deepStrictEqual(p.responded[0][0], { name: 'Road Trip (audio, 30 items)', value: '501' });
});

// A pick puts the choice's name in the box, and Discord sends its value unless the player types on,
// so the value carries the pieces before the last ";". What each name reads back to is held in
// test/apMediaPlaylists.test.js, where the builder makes these choices.
test('the playlist autocomplete completes the piece after the last ";", shows the ones before it by name and sends them as ratingKeys, inside Discord\'s limits', async () => {
	const popcorn = `${String.fromCodePoint(0x1f37f).repeat(10)} Popcorn`;
	const real = realBuilder((lib) => {
		lib.playlists.push({ ratingKey: '5990', key: '/playlists/5990/items', type: 'playlist', title: popcorn, playlistType: 'audio', smart: false, leafCount: 3 });
		for (let n = 1; n <= 25; n++) lib.playlists.push({ ratingKey: String(6100 + n), key: `/playlists/${6100 + n}/items`, type: 'playlist', title: `Mix ${n}`, playlistType: 'audio', smart: false, leafCount: 3 });
	});
	await real.playlists('');
	use({ builder: real });
	const ask = async (typed) => {
		const f = focus(ana(), 'yaml', 'playlist', typed);
		await apmedia.command.slash.autocomplete(f);
		return f.responded[0];
	};
	const bumps = 'Boardwalk Bumps (audio, 33 items)';
	assert.deepStrictEqual(await ask('bo'), [{ name: bumps, value: '5001' }], 'one piece: the ratingKey, as before');
	assert.deepStrictEqual(await ask('; bo'), [{ name: bumps, value: '5001' }], 'nothing before the ";"');
	assert.deepStrictEqual(await ask('Lofi (audio, 10 items); bo'), [{ name: `Lofi; ${bumps}`, value: '5002; 5001' }], 'an earlier pick by its name, sent as its ratingKey');
	assert.deepStrictEqual((await ask(' Lofi ;; Interludes (audio, 18 items);')).slice(0, 3), [
		{ name: 'Lofi; Interludes', value: '5002; 5006' },
		{ name: `Lofi; Interludes; ${bumps}`, value: '5002; 5006; 5001' },
		{ name: 'Lofi; Interludes; MCU Timeline (video, 4 items)', value: '5002; 5006; 5003' },
	], 'after a ";" at the end: the text as it is first, the empty pieces dropped, then every playlist not named yet');
	// A piece that names no playlist stays as typed; a name with no room left is cut where only its
	// own label starts that way, never between the halves of an emoji, and a value too long dropped.
	const ninety = 'x'.repeat(90);
	assert.deepStrictEqual(await ask(`${ninety}; bo`), [{ name: `${ninety}; Boardwa${String.fromCharCode(0x2026)}`, value: `${ninety}; 5001` }]);
	assert.deepStrictEqual(await ask(`${'x'.repeat(95)}; bo`), [], 'a value past 100 characters would lose a piece');
	const popped = await ask(`${'x'.repeat(88)}; pop`);
	assert.deepStrictEqual(popped, [{ name: `${'x'.repeat(88)}; ${String.fromCodePoint(0x1f37f).repeat(4)}${String.fromCharCode(0x2026)}`, value: `${'x'.repeat(88)}; 5990` }]);
	for (const typed of ['', 'Lofi; ', 'mix']) {
		const choices = await ask(typed);
		assert.strictEqual(choices.length, 25, JSON.stringify(typed));
		assert.ok(choices.every((c) => c.name.length <= 100 && c.value.length <= 100 && Object.keys(c).join() === 'name,value'), JSON.stringify(typed));
	}
});

test('an autocomplete that throws still answers, with nothing', async () => {
	const { game } = use();
	game.slotNames = () => { throw new Error('boom'); };
	const a = focus(ana(), 'list', 'slot', 'za');
	await apmedia.command.slash.autocomplete(a);
	assert.deepStrictEqual(a.responded, [[]]);
});

test('a subcommand that throws is answered, not left thinking', async () => {
	const { game } = use();
	game.bindings.push({ key: '0::zack', slot: 'Zack', userId: ANA, watchId: 0 });
	game.list = () => { throw new Error('boom'); };
	const r = first(await runSlash(ana(), 'list', {}));
	assert.match(r.content, /That did not work; the bot log has the error/);
});
