// helpers/apMediaButtons.js: the page buttons on a long /apmedia list or status, the Accept and
// Decline buttons a friend answers before the bot reads their Plex history, the keep-or-drop
// question of an unlink, and Send to the owner under a player's own YAML reply.
//
// What has to hold: a click on any other button is left for the next handler; a page turns only
// for the person who asked, never sends more than 2,000 characters, and a list left alone for half an hour has expired (answered privately,
// never "This interaction failed"); at most 50 lists are kept; only the person an Accept button
// names can press it; a request older than seven days, replaced by a newer link, withdrawn or
// answered already grants nothing; the grant happens once, after the click is acknowledged, and the
// button is gone afterwards; nothing pings anyone. Decline answers with the same token and checks,
// seven days or not, and unlinks through the game with the link's own time, never a link an Accept
// granted first. An unlink question answers only its asker, for ten minutes, once, and unlinks
// nothing when the slot was unlinked and linked again meanwhile. A held list goes to the owner only
// for its builder, once, with the file and without pings, at most once in 10 minutes and 3 times in
// 24 hours, never while apMediaSendToOwner is false, and a closed DM keeps the button and the
// builder's place. A leave question answers only its asker while they are still the owner, for ten
// minutes, once, twenty at most, and gives nothing up when the slot was unlinked and linked again
// or retried onto another seed meanwhile; the owner's question about a friend's slot goes through.
//
// Harness: the helper on its own with recording fake interactions, a stand-in for the game's
// accountOf, grantConsent, unlinkAccount (which keeps a granted link when asked for a pending one
// only), unlinkPreview, unlink, leaveStatus and leave, a fake Discord client whose owner's DMs can
// be closed, the real config module (apMediaSendToOwner saved and restored), and a hand-set clock
// and owner id through _use.

const test = require('node:test');
const assert = require('node:assert');
const { ButtonStyle } = require('discord.js');

const config = require('../config/config.js');
const buttons = require('../helpers/apMediaButtons.js');

const T0 = 1791500000000;
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const ASKER = '100000000000000001';
const OTHER = '100000000000000002';
const EPHEMERAL = 64;
const NO_PINGS = { parse: [] };

const BOSS = '100000000000000009';
const savedSwitch = config.apMediaSendToOwner;

let clock = T0;
let restore = null;

function clearAll() {
	buttons._lists.clear();
	buttons._questions.clear();
	buttons._files.clear();
	buttons._sends.clear();
	buttons._leaves.clear();
}

test.beforeEach(() => {
	clock = T0;
	clearAll();
	config.apMediaSendToOwner = true;
	restore = buttons._use({ now: () => clock, game: null, ownerId: BOSS });
});
test.afterEach(() => {
	if (restore) restore();
	restore = null;
	config.apMediaSendToOwner = savedSwitch;
	clearAll();
});

function click(customId, userId = ASKER, extra = {}) {
	const calls = [];
	return Object.assign({
		customId,
		user: { id: userId },
		calls,
		async update(p) { calls.push(['update', p]); },
		async reply(p) { calls.push(['reply', p]); },
		async deferUpdate() { calls.push(['deferUpdate']); },
		async editReply(p) { calls.push(['editReply', p]); },
		async followUp(p) { calls.push(['followUp', p]); }
	}, extra);
}

async function press(customId, userId = ASKER, opts, extra, client = null) {
	const i = click(customId, userId, extra);
	assert.strictEqual(await buttons.handle(i, null, client, opts), true, `${customId} was not claimed`);
	return i;
}

function ids(components) {
	return components
		.map((r) => (typeof r.toJSON === 'function' ? r.toJSON() : r))
		.flatMap((r) => r.components)
		.map((b) => ({ id: b.custom_id, label: b.label, disabled: Boolean(b.disabled) }));
}

function styles(components) {
	return components.map((r) => r.toJSON()).flatMap((r) => r.components).map((b) => b.style);
}

function pagesOf(n) {
	return Array.from({ length: n }, (_, i) => `Page ${i + 1} of ${n} for <@${OTHER}> @everyone`);
}

const KEPT_LINE = 'Unlinked `BenPlex`. Its progress is kept until <t:1794092000:D>: a new link of this slot on the same seed picks it up.';
const DROPPED_LINE = 'Unlinked `BenPlex`. Its 1 unsent check went with it.';

function fakeGame(account) {
	const calls = [];
	const game = {
		calls,
		account,
		accountOf(userId) {
			calls.push(['accountOf', userId]);
			return game.account;
		},
		async grantConsent(userId, opts) {
			calls.push(['grantConsent', userId, opts]);
			game.account = { ...game.account, consent: 'granted' };
			return { ok: true, message: 'Accepted: the Plex history of `Friend` (account 7) counts for your Plex Media slots.' };
		},
		// As the real one: with onlyPending, a link granted by the time the queue reaches the call stays.
		async unlinkAccount(userId, opts) {
			calls.push(['unlinkAccount', userId, opts]);
			if (!game.account || Number(game.account.linkedAt) !== opts.linkedAt) return { ok: false, message: 'Nothing was unlinked.' };
			if (opts.onlyPending && game.account.consent === 'granted') {
				return { ok: false, message: 'You accepted this already: `/apmedia account plex:none` takes it back.', account: game.account };
			}
			game.account = null;
			return { ok: true, message: 'Your Plex account link is gone: its history is no longer read for you.' };
		},
		preview: { ok: true, slot: 'BenPlex', userId: OTHER, boundAt: T0 - DAY, held: { banked: 1 }, message: 'held' },
		async unlinkPreview(key, opts) {
			calls.push(opts === undefined ? ['unlinkPreview', key] : ['unlinkPreview', key, opts]);
			return game.preview;
		},
		async unlink(key, by, opts) {
			calls.push(['unlink', key, by, opts]);
			return { ok: true, message: opts.keep ? KEPT_LINE : DROPPED_LINE };
		}
	};
	return game;
}

const pending = (over = {}) => ({ accountId: 7, name: 'Friend', consent: 'pending', implicit: false, linkedAt: T0, linkedBy: '100000000000000009', ...over });

test('clicks meant for other buttons are left for the next handler', async () => {
	for (const id of ['apnext:abc:1', 'book:toggle:abc', 'playback:pause', 'apmedia:other:x', 'apmedia', '', undefined]) {
		const i = click(id);
		assert.strictEqual(await buttons.handle(i, null, null, {}), false, String(id));
		assert.deepStrictEqual(i.calls, []);
	}
	assert.ok(buttons.owns('apmedia:page:x:1') && buttons.owns('apmedia:consent:1.a'));
	assert.ok(buttons.owns('apmedia:unlink:x:keep') && buttons.owns('apmedia:send:x') && buttons.owns('apmedia:decline:1.a'));
	assert.ok(buttons.owns('apmedia:leave:x:go'));
	assert.ok(!buttons.owns('apmedia:pages:x') && !buttons.owns(null) && !buttons.owns('apmedia:sender:x') && !buttons.owns('apmedia:leaver:x:go'));
});

test('one page needs no buttons; more get previous and next, carrying the page each turns to', () => {
	const single = buttons.firstPage({ userId: ASKER, pages: ['only'] });
	assert.deepStrictEqual(single, { content: 'only', components: [] });
	assert.strictEqual(buttons._lists.size, 0, 'nothing is kept for a single page');
	const many = buttons.firstPage({ userId: ASKER, pages: pagesOf(3) });
	assert.strictEqual(many.content, pagesOf(3)[0]);
	const [prev, next] = ids(many.components);
	const token = /^apmedia:page:([^:]+):-1$/.exec(prev.id)[1];
	assert.deepStrictEqual([prev, next], [
		{ id: `apmedia:page:${token}:-1`, label: '\u25C0', disabled: true },
		{ id: `apmedia:page:${token}:1`, label: '\u25B6', disabled: false }
	]);
	assert.deepStrictEqual(buttons._lists.get(token).userId, ASKER);
	assert.ok(`apmedia:page:${token}:1`.length <= 100);
	const other = buttons.register({ userId: ASKER, pages: pagesOf(2) });
	assert.notStrictEqual(other, token, 'two lists in one millisecond get their own tokens');
});

test('the asker walks the pages forward and back, each click replacing the message without pings', async () => {
	const token = buttons.register({ userId: ASKER, pages: pagesOf(3) });
	const seen = [];
	for (const page of [1, 2, 1, 0]) {
		const payload = (await press(`apmedia:page:${token}:${page}`)).calls[0][1];
		seen.push(payload.content);
		assert.deepStrictEqual(payload.allowedMentions, NO_PINGS);
		const [prev, next] = ids(payload.components);
		assert.strictEqual(prev.disabled, page === 0);
		assert.strictEqual(next.disabled, page === 2);
	}
	assert.deepStrictEqual(seen, [pagesOf(3)[1], pagesOf(3)[2], pagesOf(3)[1], pagesOf(3)[0]]);
	const off = await press(`apmedia:page:${token}:99`);
	assert.strictEqual(off.calls[0][1].content, pagesOf(3)[2], 'a page past the end shows the last');
	const junk = await press(`apmedia:page:${token}:x`);
	assert.strictEqual(junk.calls[0][1].content, pagesOf(3)[0]);
});

// The bug: the first page went out clipped through the command's say(), a turned page as stored, and
// Discord refuses a message over 2,000 characters ("This interaction failed").
test('a turned page is never longer than Discord takes, and never ends in half an emoji', async () => {
	const long = `${'x'.repeat(1998)}\u{1F37F}${'y'.repeat(50)}`;
	const token = buttons.register({ userId: ASKER, pages: ['short', long] });
	const payload = (await press(`apmedia:page:${token}:1`)).calls[0][1];
	assert.strictEqual(payload.content, `${'x'.repeat(1998)}\u2026`);
	const back = (await press(`apmedia:page:${token}:0`)).calls[0][1];
	assert.strictEqual(back.content, 'short');
});

test('somebody other than the asker is refused privately, and the pages do not move', async () => {
	const token = buttons.register({ userId: ASKER, pages: pagesOf(2) });
	const i = await press(`apmedia:page:${token}:1`, OTHER);
	assert.deepStrictEqual(i.calls.map((c) => c[0]), ['reply']);
	assert.deepStrictEqual(i.calls[0][1], { content: 'Only the person who asked can turn these pages.', flags: EPHEMERAL, allowedMentions: NO_PINGS });
	const mine = await press(`apmedia:page:${token}:1`, ASKER);
	assert.strictEqual(mine.calls[0][0], 'update');
});

test('a list is kept for half an hour after its last use, then answers privately that it has expired', async () => {
	const token = buttons.register({ userId: ASKER, pages: pagesOf(2) });
	clock = T0 + 29 * MIN;
	assert.strictEqual((await press(`apmedia:page:${token}:1`)).calls[0][0], 'update');
	clock = T0 + 58 * MIN;
	assert.strictEqual((await press(`apmedia:page:${token}:0`)).calls[0][0], 'update', 'the turn at 29 minutes renewed it');
	clock = T0 + 89 * MIN;
	const late = await press(`apmedia:page:${token}:1`);
	assert.deepStrictEqual(late.calls, [['reply', { content: 'This list has expired. Ask for it again to see it as it is now.', flags: EPHEMERAL, allowedMentions: NO_PINGS }]]);
	assert.ok(!buttons._lists.has(token));
});

test('no more than 50 lists are kept, the ones used longest ago going first', () => {
	const tokens = [];
	for (let n = 0; n < 51; n++) tokens.push(buttons.register({ userId: ASKER, pages: pagesOf(2) }));
	assert.strictEqual(buttons._lists.size, 50);
	assert.ok(!buttons._lists.has(tokens[0]));
	assert.ok(buttons._lists.has(tokens[50]));
});

test('the command log sees every answer, and an observer that throws changes nothing', async () => {
	const token = buttons.register({ userId: ASKER, pages: pagesOf(2) });
	const seen = [];
	await press(`apmedia:page:${token}:1`, ASKER, { onInteractionResponse: (p) => seen.push(p.content) });
	await press(`apmedia:page:${token}:0`, OTHER, { onInteractionResponse: (p) => seen.push(p.content) });
	assert.deepStrictEqual(seen, [pagesOf(2)[1], 'Only the person who asked can turn these pages.']);
	const i = await press(`apmedia:page:${token}:1`, ASKER, { onInteractionResponse: () => { throw new Error('observer'); } });
	assert.strictEqual(i.calls[0][0], 'update');
});

test('an Accept button names its user and the moment of the link, and fits a custom id', () => {
	const [button] = ids([buttons.consentRow(ASKER, T0)]);
	assert.strictEqual(button.id, `apmedia:consent:${ASKER}.${T0.toString(36)}`);
	assert.strictEqual(button.label, 'Accept');
	assert.ok(button.id.length <= 100);
	assert.strictEqual(buttons.consentToken(ASKER, T0), `${ASKER}.${T0.toString(36)}`);
});

test('only the person an Accept button names can press it', async () => {
	const game = fakeGame(pending());
	buttons._use({ game });
	const id = `apmedia:consent:${buttons.consentToken(ASKER, T0)}`;
	const i = await press(id, OTHER);
	assert.deepStrictEqual(i.calls, [['reply', { content: `Only <@${ASKER}> can accept this.`, flags: EPHEMERAL, allowedMentions: NO_PINGS }]]);
	assert.deepStrictEqual(game.calls, [], 'the game is not even asked');
	assert.strictEqual(game.account.consent, 'pending');
});

test('pressing Accept acknowledges the click, grants once and takes the button away', async () => {
	const game = fakeGame(pending());
	buttons._use({ game });
	clock = T0 + 6 * DAY;
	const seen = [];
	const original = { content: 'The bot owner linked you to the Plex account `Friend`.' };
	const i = await press(`apmedia:consent:${buttons.consentToken(ASKER, T0)}`, ASKER, { onInteractionResponse: (p) => seen.push(p) }, { message: original });
	assert.deepStrictEqual(i.calls.map((c) => c[0]), ['deferUpdate', 'editReply']);
	const payload = i.calls[1][1];
	assert.deepStrictEqual(payload.components, []);
	assert.deepStrictEqual(payload.allowedMentions, NO_PINGS);
	assert.ok(payload.content.startsWith(original.content), 'what they accepted stays on the message');
	assert.match(payload.content, /\u2705 Accepted: the Plex history of `Friend`/);
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'grantConsent'), [['grantConsent', ASKER, { linkedAt: T0 }]]);
	assert.deepStrictEqual(seen, [payload]);
	const again = await press(`apmedia:consent:${buttons.consentToken(ASKER, T0)}`, ASKER);
	assert.deepStrictEqual(again.calls.map((c) => c[0]), ['update']);
	assert.match(again.calls[0][1].content, /accepted this already/);
	assert.strictEqual(game.calls.filter((c) => c[0] === 'grantConsent').length, 1);
});

test('a request older than seven days grants nothing and says so', async () => {
	const game = fakeGame(pending());
	buttons._use({ game });
	clock = T0 + 7 * DAY + 1;
	const i = await press(`apmedia:consent:${buttons.consentToken(ASKER, T0)}`, ASKER);
	assert.deepStrictEqual(i.calls.map((c) => c[0]), ['update']);
	assert.deepStrictEqual(i.calls[0][1], { content: 'This request has expired. Ask the owner to link your Plex account again.', components: [], allowedMentions: NO_PINGS });
	assert.ok(!game.calls.some((c) => c[0] === 'grantConsent'));
	clock = T0 + 7 * DAY;
	const edge = await press(`apmedia:consent:${buttons.consentToken(ASKER, T0)}`, ASKER);
	assert.deepStrictEqual(edge.calls.map((c) => c[0]), ['deferUpdate', 'editReply'], 'exactly seven days is still in time');
});

test('a button from an older link, a withdrawn link or a broken id grants nothing', async () => {
	const game = fakeGame(pending({ linkedAt: T0 + MIN, accountId: 8, name: 'Other' }));
	buttons._use({ game });
	const old = await press(`apmedia:consent:${buttons.consentToken(ASKER, T0)}`, ASKER);
	assert.deepStrictEqual(old.calls.map((c) => c[0]), ['update']);
	assert.match(old.calls[0][1].content, /linked your Plex account again since this request: answer the newer one/);
	game.account = null;
	const gone = await press(`apmedia:consent:${buttons.consentToken(ASKER, T0 + MIN)}`, ASKER);
	assert.match(gone.calls[0][1].content, /withdrawn/);
	game.account = { accountId: 1, name: null, consent: 'granted', implicit: true, linkedAt: null };
	const owner = await press(`apmedia:consent:${buttons.consentToken(ASKER, T0 + MIN)}`, ASKER);
	assert.match(owner.calls[0][1].content, /withdrawn/, 'the owner\'s implicit account is no request to accept');
	const broken = await press('apmedia:consent:not-a-token', ASKER);
	assert.deepStrictEqual(broken.calls.map((c) => c[0]), ['reply']);
	assert.strictEqual(broken.calls[0][1].flags, EPHEMERAL);
	assert.ok(!game.calls.some((c) => c[0] === 'grantConsent'));
});

test('a grant the game refuses is answered privately and leaves the button', async () => {
	const game = fakeGame(pending());
	game.grantConsent = async (userId) => {
		game.calls.push(['grantConsent', userId]);
		return { ok: false, message: 'There is no Plex account link waiting for you.' };
	};
	buttons._use({ game });
	const i = await press(`apmedia:consent:${buttons.consentToken(ASKER, T0)}`, ASKER);
	assert.deepStrictEqual(i.calls.map((c) => c[0]), ['deferUpdate', 'followUp']);
	assert.deepStrictEqual(i.calls[1][1], { content: 'There is no Plex account link waiting for you.', flags: EPHEMERAL, allowedMentions: NO_PINGS });
});

test('a click Discord will not take an answer for is still claimed', async () => {
	const token = buttons.register({ userId: ASKER, pages: pagesOf(2) });
	const i = click(`apmedia:page:${token}:1`, ASKER, { async update() { throw Object.assign(new Error('Unknown interaction'), { code: 10062 }); } });
	assert.strictEqual(await buttons.handle(i, null, null, {}), true);
	const game = fakeGame(pending());
	buttons._use({ game });
	const c = click(`apmedia:consent:${buttons.consentToken(ASKER, T0)}`, ASKER, { async deferUpdate() { throw new Error('Unknown interaction'); } });
	assert.strictEqual(await buttons.handle(c, null, null, {}), true);
	assert.ok(!game.calls.some((x) => x[0] === 'grantConsent'), 'no grant on a click that could not be acknowledged');
});

// ---- Decline ----------------------------------------------------------------------------------

const DECLINED = '\u274E You declined: the link is gone, and nothing of your Plex history was read.';
const WITHDRAWN = 'This request was withdrawn: no Plex account is linked for you now.';
const RELINKED = 'The owner has linked your Plex account again since this request: answer the newer one.';

test('the consent DM has Decline beside Accept, on the same token', () => {
	const row = buttons.consentRow(ASKER, T0);
	assert.deepStrictEqual(ids([row]), [
		{ id: `apmedia:consent:${ASKER}.${T0.toString(36)}`, label: 'Accept', disabled: false },
		{ id: `apmedia:decline:${ASKER}.${T0.toString(36)}`, label: 'Decline', disabled: false }
	]);
	assert.deepStrictEqual(styles([row]), [ButtonStyle.Success, ButtonStyle.Secondary]);
});

test('Decline unlinks through the game with the link\'s own time and closes the request, seven days or not', async () => {
	const game = fakeGame(pending());
	buttons._use({ game });
	const id = `apmedia:decline:${buttons.consentToken(ASKER, T0)}`;
	const other = await press(id, OTHER);
	assert.deepStrictEqual(other.calls, [['reply', { content: `Only <@${ASKER}> can answer this.`, flags: EPHEMERAL, allowedMentions: NO_PINGS }]]);
	assert.deepStrictEqual(game.calls, [], 'the game is not even asked');
	clock = T0 + 8 * DAY;
	const original = { content: 'The bot owner linked you to the Plex account `Friend`.' };
	const seen = [];
	const i = await press(id, ASKER, { onInteractionResponse: (p) => seen.push(p) }, { message: original });
	assert.deepStrictEqual(i.calls.map((c) => c[0]), ['deferUpdate', 'editReply']);
	assert.deepStrictEqual(i.calls[1][1], { content: `${original.content}\n\n${DECLINED}`, components: [], allowedMentions: NO_PINGS });
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'unlinkAccount'), [['unlinkAccount', ASKER, { linkedAt: T0, onlyPending: true }]]);
	assert.deepStrictEqual(seen, [i.calls[1][1]]);
	assert.ok(!game.calls.some((c) => c[0] === 'grantConsent'));
	assert.strictEqual(game.account, null);
});

test('Decline on a newer link, an accepted one, a withdrawn one or a broken id unlinks nothing', async () => {
	const game = fakeGame(pending({ linkedAt: T0 + MIN }));
	buttons._use({ game });
	const id = `apmedia:decline:${buttons.consentToken(ASKER, T0)}`;
	const closed = (content) => [['update', { content, components: [], allowedMentions: NO_PINGS }]];
	assert.deepStrictEqual((await press(id)).calls, closed(RELINKED));
	game.account = pending({ consent: 'granted' });
	assert.deepStrictEqual((await press(id)).calls, closed('\u2705 You accepted this already: `/apmedia account plex:none` takes it back.'));
	game.account = { accountId: 1, name: null, consent: 'granted', implicit: true, linkedAt: null };
	assert.deepStrictEqual((await press(id)).calls, closed(WITHDRAWN));
	game.account = null;
	assert.deepStrictEqual((await press(id)).calls, closed(WITHDRAWN));
	const broken = await press('apmedia:decline:not-a-token');
	assert.deepStrictEqual(broken.calls.map((c) => [c[0], c[1].flags]), [['reply', EPHEMERAL]]);
	assert.ok(!game.calls.some((c) => c[0] === 'unlinkAccount'));
});

test('a decline the game refuses closes the request with the line the link gives when read again', async () => {
	const game = fakeGame(pending());
	buttons._use({ game });
	const id = `apmedia:decline:${buttons.consentToken(ASKER, T0)}`;
	const refusing = (after) => async (userId, opts) => {
		game.calls.push(['unlinkAccount', userId, opts]);
		game.account = after;
		return { ok: false, message: 'refused' };
	};
	game.unlinkAccount = refusing(null);
	const gone = await press(id, ASKER, {}, { message: { content: 'old' } });
	assert.deepStrictEqual(gone.calls, [['deferUpdate'], ['editReply', { content: WITHDRAWN, components: [], allowedMentions: NO_PINGS }]]);
	game.account = pending();
	game.unlinkAccount = refusing(pending({ linkedAt: T0 + MIN }));
	const relinked = await press(id, ASKER, {}, { message: { content: 'old' } });
	assert.deepStrictEqual(relinked.calls, [['deferUpdate'], ['editReply', { content: RELINKED, components: [], allowedMentions: NO_PINGS }]]);
	assert.strictEqual(game.calls.filter((c) => c[0] === 'unlinkAccount').length, 2);
});

// The review's bug: Accept, then Decline before Accept's grant ran. Decline read the link as pending,
// the grant landed (and could read Plex history), and the queued unlink still removed the link.
test('an Accept granted between Decline\'s check and its unlink keeps the link, and the DM says it was accepted', async () => {
	const game = fakeGame(pending());
	buttons._use({ game });
	const id = `apmedia:decline:${buttons.consentToken(ASKER, T0)}`;
	const acceptLands = { async deferUpdate() { this.calls.push(['deferUpdate']); game.account = { ...game.account, consent: 'granted' }; } };
	const i = await press(id, ASKER, {}, { message: { content: 'The bot owner linked you to the Plex account `Friend`.' }, ...acceptLands });
	assert.deepStrictEqual(game.calls.filter((c) => c[0] === 'unlinkAccount'), [['unlinkAccount', ASKER, { linkedAt: T0, onlyPending: true }]]);
	assert.deepStrictEqual(i.calls, [['deferUpdate'], ['editReply', { content: '\u2705 You accepted this already: `/apmedia account plex:none` takes it back.', components: [], allowedMentions: NO_PINGS }]]);
	assert.deepStrictEqual(game.account, pending({ consent: 'granted' }), 'the accepted link stays');
});

// ---- unlink -----------------------------------------------------------------------------------

const ASK = { userId: ASKER, key: '0::benplex', slotUser: OTHER, boundAt: T0 - DAY };
const EXPIRED_QUESTION = 'This question has expired. Ask for the unlink again.';

function question(row) {
	const [keep, drop] = ids([row]);
	return { keep, drop, token: /^apmedia:unlink:([^:]+):keep$/.exec(keep.id)[1] };
}

test('an unlink question is two buttons on one token, kept ten minutes, fifty at most', () => {
	const row = buttons.unlinkRow(ASK);
	const { keep, drop, token } = question(row);
	assert.deepStrictEqual([keep, drop], [
		{ id: `apmedia:unlink:${token}:keep`, label: 'Unlink, keep 30 days', disabled: false },
		{ id: `apmedia:unlink:${token}:drop`, label: 'Unlink and drop', disabled: false }
	]);
	assert.deepStrictEqual(styles([row]), [ButtonStyle.Primary, ButtonStyle.Danger]);
	assert.ok(keep.id.length <= 100 && drop.id.length <= 100);
	assert.deepStrictEqual(buttons._questions.get(token), { ...ASK, at: T0 });
	const tokens = Array.from({ length: 50 }, () => question(buttons.unlinkRow(ASK)).token);
	assert.strictEqual(buttons._questions.size, 50);
	assert.ok(!buttons._questions.has(token) && buttons._questions.has(tokens[49]), 'the oldest goes first');
	assert.strictEqual(buttons.UNLINK_TTL_MS, 10 * MIN);
});

test('another clicker, or a click past ten minutes, is answered privately and unlinks nothing', async () => {
	const game = fakeGame(pending());
	buttons._use({ game });
	const { token } = question(buttons.unlinkRow(ASK));
	const other = await press(`apmedia:unlink:${token}:keep`, OTHER);
	assert.deepStrictEqual(other.calls, [['reply', { content: 'Only the person who asked can answer this.', flags: EPHEMERAL, allowedMentions: NO_PINGS }]]);
	clock = T0 + 10 * MIN + 1;
	const late = await press(`apmedia:unlink:${token}:drop`, ASKER);
	assert.deepStrictEqual(late.calls, [['reply', { content: EXPIRED_QUESTION, flags: EPHEMERAL, allowedMentions: NO_PINGS }]]);
	const forged = await press(`apmedia:unlink:${question(buttons.unlinkRow(ASK)).token}:maybe`, ASKER);
	assert.deepStrictEqual(forged.calls.map((c) => c[0]), ['reply']);
	assert.deepStrictEqual(game.calls, []);
});

test('keep and drop unlink through the game as the clicker and take the buttons away, once', async () => {
	for (const [answer, line] of [['keep', KEPT_LINE], ['drop', DROPPED_LINE]]) {
		const game = fakeGame(pending());
		buttons._use({ game });
		clock = T0;
		const { token } = question(buttons.unlinkRow(ASK));
		clock = T0 + 10 * MIN;
		const seen = [];
		const i = await press(`apmedia:unlink:${token}:${answer}`, ASKER, { onInteractionResponse: (p) => seen.push(p) });
		assert.deepStrictEqual(i.calls, [['deferUpdate'], ['editReply', { content: line, components: [], allowedMentions: NO_PINGS }]], answer);
		assert.deepStrictEqual(game.calls, [['unlinkPreview', ASK.key, { by: ASKER }], ['unlink', ASK.key, ASKER, { keep: answer === 'keep' }]], answer);
		assert.deepStrictEqual(seen, [i.calls[1][1]]);
		const again = await press(`apmedia:unlink:${token}:${answer}`, ASKER);
		assert.deepStrictEqual(again.calls, [['reply', { content: EXPIRED_QUESTION, flags: EPHEMERAL, allowedMentions: NO_PINGS }]], 'a question is answered once');
		assert.strictEqual(game.calls.length, 2);
	}
});

test('a slot unlinked and linked again before the click, to another player or the same one later, is not unlinked', async () => {
	for (const [what, fresh] of [
		['another player', { ok: true, slot: 'BenPlex', userId: ASKER, boundAt: T0 - DAY, held: null, message: 'x' }],
		['the same player, linked again later', { ok: true, slot: 'BenPlex', userId: OTHER, boundAt: T0, held: null, message: 'x' }],
		['gone', { ok: false, message: 'There is no such Plex Media slot.' }]
	]) {
		const game = fakeGame(pending());
		game.preview = fresh;
		buttons._use({ game });
		const { token } = question(buttons.unlinkRow(ASK));
		const i = await press(`apmedia:unlink:${token}:keep`, ASKER);
		assert.deepStrictEqual(i.calls, [['deferUpdate'], ['editReply', { content: EXPIRED_QUESTION, components: [], allowedMentions: NO_PINGS }]], what);
		assert.deepStrictEqual(game.calls.map((c) => c[0]), ['unlinkPreview'], what);
	}
});

// ---- leave ------------------------------------------------------------------------------------

// The owner's question about a friend's slot: the asker is the owner, the slot's player someone else.
const LEAVE_ASK = { userId: BOSS, key: '0::benplex', slotUser: OTHER, boundAt: T0 - DAY, seedName: 'Seed_PLEX', mode: 'go' };
const EXPIRED_LEAVE = 'This question has expired: `/apmedia leave` asks again.';
const NOT_OWNER = '\u26D4 Only the bot owner can give up a slot.';
const LEAVING = '\u{1F6AA} `BenPlex` is leaving: the first title goes out within a minute.';
const STAYING = '\u{1F6AA} `BenPlex` is staying: the bot stops sending its titles itself.';
const expiredLeave = [['reply', { content: EXPIRED_LEAVE, flags: EPHEMERAL, allowedMentions: NO_PINGS }]];

/** A stand-in for the game's leaveStatus and leave; leaveStatus answers the slot's player, OTHER. */
function leaveGame(over = {}) {
	const calls = [];
	const game = {
		calls,
		fresh: { ok: true, slot: 'BenPlex', userId: OTHER, boundAt: T0 - DAY, seedName: 'Seed_PLEX', leaving: false, ...over },
		leaveStatus(key) {
			calls.push(['leaveStatus', key]);
			return game.fresh;
		},
		async leave(key, opts) {
			calls.push(['leave', key, opts]);
			return { ok: true, message: opts.stop ? STAYING : LEAVING };
		}
	};
	return game;
}

function leaveQuestion(ask = LEAVE_ASK) {
	return buttons.registerLeave(ask);
}

test('a leave question is Give it up and Cancel, or Stop leaving, on one token kept ten minutes', () => {
	const token = leaveQuestion();
	const go = buttons.leaveRow(token, 'go');
	assert.deepStrictEqual(ids([go]), [
		{ id: `apmedia:leave:${token}:go`, label: 'Give it up', disabled: false },
		{ id: `apmedia:leave:${token}:cancel`, label: 'Cancel', disabled: false }
	]);
	assert.deepStrictEqual(styles([go]), [ButtonStyle.Danger, ButtonStyle.Secondary]);
	const stop = buttons.leaveRow(token, 'stop');
	assert.deepStrictEqual(ids([stop]), [{ id: `apmedia:leave:${token}:stop`, label: 'Stop leaving', disabled: false }]);
	assert.deepStrictEqual(styles([stop]), [ButtonStyle.Secondary]);
	assert.ok(ids([go, stop]).every((b) => b.id.length <= 100));
	assert.deepStrictEqual(buttons._leaves.get(token), { ...LEAVE_ASK, at: T0 });
	assert.strictEqual(buttons.LEAVE_TTL_MS, 10 * MIN);
});

test('Give it up on the owner\'s question about a friend\'s slot gives it up through the game, as the clicker, once', async () => {
	const game = leaveGame();
	buttons._use({ game });
	const token = leaveQuestion();
	const seen = [];
	const i = await press(`apmedia:leave:${token}:go`, BOSS, { onInteractionResponse: (p) => seen.push(p) });
	assert.deepStrictEqual(i.calls, [['deferUpdate'], ['editReply', { content: LEAVING, components: [], allowedMentions: NO_PINGS }]]);
	assert.deepStrictEqual(game.calls, [['leaveStatus', LEAVE_ASK.key], ['leave', LEAVE_ASK.key, { by: BOSS, stop: false }]]);
	assert.deepStrictEqual(seen, [i.calls[1][1]]);
	assert.deepStrictEqual((await press(`apmedia:leave:${token}:go`, BOSS)).calls, expiredLeave, 'a question is answered once');
	assert.strictEqual(game.calls.filter((c) => c[0] === 'leave').length, 1);
});

test('Stop leaving on such a question stops through the game; Cancel changes nothing and asks the game nothing', async () => {
	const game = leaveGame({ leaving: true });
	buttons._use({ game });
	const stop = leaveQuestion({ ...LEAVE_ASK, mode: 'stop' });
	const i = await press(`apmedia:leave:${stop}:stop`, BOSS);
	assert.deepStrictEqual(i.calls, [['deferUpdate'], ['editReply', { content: STAYING, components: [], allowedMentions: NO_PINGS }]]);
	assert.deepStrictEqual(game.calls, [['leaveStatus', LEAVE_ASK.key], ['leave', LEAVE_ASK.key, { by: BOSS, stop: true }]]);
	game.calls.length = 0;
	const token = leaveQuestion();
	const cancel = await press(`apmedia:leave:${token}:cancel`, BOSS);
	assert.deepStrictEqual(cancel.calls, [['deferUpdate'], ['editReply', { content: 'Nothing changed.', components: [], allowedMentions: NO_PINGS }]]);
	assert.deepStrictEqual(game.calls, []);
	assert.deepStrictEqual((await press(`apmedia:leave:${token}:go`, BOSS)).calls, expiredLeave, 'Cancel answered the question');
});

test('only the owner who asked answers a leave question, and not once they are no longer the owner', async () => {
	const game = leaveGame();
	buttons._use({ game });
	const token = leaveQuestion();
	const other = await press(`apmedia:leave:${token}:go`, OTHER);
	assert.deepStrictEqual(other.calls, [['reply', { content: 'Only the person who asked can answer this.', flags: EPHEMERAL, allowedMentions: NO_PINGS }]]);
	for (const owner of [OTHER, '']) {
		buttons._use({ ownerId: owner });
		const demoted = await press(`apmedia:leave:${token}:go`, BOSS);
		assert.deepStrictEqual(demoted.calls, [['reply', { content: NOT_OWNER, flags: EPHEMERAL, allowedMentions: NO_PINGS }]], `owner ${owner || 'unset'}`);
	}
	assert.deepStrictEqual(game.calls, [], 'the game is not even asked');
	buttons._use({ ownerId: BOSS });
	assert.deepStrictEqual((await press(`apmedia:leave:${token}:go`, BOSS)).calls.map((c) => c[0]), ['deferUpdate', 'editReply'], 'a refused click leaves the question');
});

test('a leave question expires after ten minutes and at a restart, and a forged answer is the expired line', async () => {
	const game = leaveGame();
	buttons._use({ game });
	const late = leaveQuestion();
	clock = T0 + 10 * MIN + 1;
	assert.deepStrictEqual((await press(`apmedia:leave:${late}:go`, BOSS)).calls, expiredLeave);
	clock = T0;
	const edge = leaveQuestion();
	const restarted = leaveQuestion();
	clock = T0 + 10 * MIN;
	assert.deepStrictEqual((await press(`apmedia:leave:${edge}:go`, BOSS)).calls.map((c) => c[0]), ['deferUpdate', 'editReply'], 'exactly ten minutes is still in time');
	buttons._leaves.clear();
	assert.deepStrictEqual((await press(`apmedia:leave:${restarted}:go`, BOSS)).calls, expiredLeave, 'a stop and start of the bot forgets them');
	game.calls.length = 0;
	const fresh = leaveQuestion();
	for (const word of ['stop', 'maybe', '']) {
		assert.deepStrictEqual((await press(`apmedia:leave:${fresh}:${word}`, BOSS)).calls, expiredLeave, `:${word} on a Give it up question`);
	}
	const stopping = leaveQuestion({ ...LEAVE_ASK, mode: 'stop' });
	assert.deepStrictEqual((await press(`apmedia:leave:${stopping}:go`, BOSS)).calls, expiredLeave, ':go on a Stop leaving question');
	assert.deepStrictEqual(game.calls, []);
});

test('a 21st leave question drops the oldest, whose button then answers the expired line', async () => {
	const game = leaveGame();
	buttons._use({ game });
	const tokens = Array.from({ length: 21 }, () => leaveQuestion());
	assert.strictEqual(buttons._leaves.size, 20);
	assert.deepStrictEqual((await press(`apmedia:leave:${tokens[0]}:go`, BOSS)).calls, expiredLeave);
	assert.ok(buttons._leaves.has(tokens[1]) && buttons._leaves.has(tokens[20]));
	assert.deepStrictEqual(game.calls, []);
});

test('a slot unlinked and linked again, or a stale slot retried onto another seed, before the click is not given up', async () => {
	for (const [what, fresh] of [
		['linked again to another player', { userId: ASKER }],
		['linked again later', { boundAt: T0 }],
		['retried onto another seed', { seedName: 'Seed_C' }],
		['gone', { ok: false, message: 'There is no such Plex Media slot.' }],
		['stale now, so a start is refused', { ok: false, message: '`BenPlex` is stale, so the bot can send nothing for it.' }]
	]) {
		const game = leaveGame(fresh);
		buttons._use({ game });
		const i = await press(`apmedia:leave:${leaveQuestion()}:go`, BOSS);
		assert.deepStrictEqual(i.calls, [['deferUpdate'], ['editReply', { content: EXPIRED_LEAVE, components: [], allowedMentions: NO_PINGS }]], what);
		assert.deepStrictEqual(game.calls.map((c) => c[0]), ['leaveStatus'], what);
	}
});

test('two presses at once give a slot up once', async () => {
	const game = leaveGame();
	buttons._use({ game });
	const token = leaveQuestion();
	const a = click(`apmedia:leave:${token}:go`, BOSS);
	const b = click(`apmedia:leave:${token}:go`, BOSS);
	await Promise.all([buttons.handle(a, null, null, {}), buttons.handle(b, null, null, {})]);
	assert.strictEqual(game.calls.filter((c) => c[0] === 'leave').length, 1);
	assert.deepStrictEqual(b.calls, expiredLeave);
});

test('a leave click Discord will not take, or a game that throws, gives nothing up and says so', async () => {
	const game = leaveGame();
	buttons._use({ game });
	const unacknowledged = click(`apmedia:leave:${leaveQuestion()}:go`, BOSS, { async deferUpdate() { throw new Error('Unknown interaction'); } });
	assert.strictEqual(await buttons.handle(unacknowledged, null, null, {}), true);
	assert.deepStrictEqual(game.calls, []);
	game.leaveStatus = () => { throw new Error('boom'); };
	assert.strictEqual((await press(`apmedia:leave:${leaveQuestion()}:go`, BOSS)).calls[1][1].content, EXPIRED_LEAVE);
	game.leaveStatus = () => game.fresh;
	game.leave = async () => { throw new Error('boom'); };
	assert.strictEqual((await press(`apmedia:leave:${leaveQuestion()}:go`, BOSS)).calls[1][1].content, '\u274C That did not work; the bot log has the error.');
});

// ---- Send to the owner ------------------------------------------------------------------------

const NO_LONGER = 'This list is no longer held (the bot keeps your newest list for 30 minutes): send the file to the owner yourself, or build it again.';
const CLOSED_DMS = 'The owner\'s DMs are closed to the bot, so nothing was sent: send them the file yourself.';

/** A Discord client whose owner gets DMs; with `fail` the send throws it. */
function ownerClient({ fail = null } = {}) {
	const dms = [];
	const fetched = [];
	return {
		dms,
		fetched,
		users: {
			async fetch(id) {
				fetched.push(id);
				return {
					id,
					async send(p) {
						if (fail) throw fail;
						dms.push(p);
						return {};
					}
				};
			}
		}
	};
}
const closedDms = () => ownerClient({ fail: Object.assign(new Error('Cannot send messages to this user'), { code: 50007 }) });

const LINES = ['2 entries (2 movies), 20 locations, about 4 h.', 'Items: 15 snacks.'];
const FILE = (over = {}) => ({ userId: ASKER, name: 'Ana.yaml', buffer: Buffer.from('name: "Ana"\n'), slot: 'Ana', lines: LINES, head: null, plando: null, ...over });
const sentRow = (token) => [{ id: `apmedia:send:${token}`, label: 'Sent to the owner', disabled: true }];
const privately = (content) => [['reply', { content, flags: EPHEMERAL, allowedMentions: NO_PINGS }]];

test('Send to the owner: only the builder presses it, and it sends the file once, without pings, then reads Sent', async () => {
	const token = buttons.registerFile(FILE());
	assert.deepStrictEqual(ids([buttons.sendRow(token)]), [{ id: `apmedia:send:${token}`, label: 'Send to the owner', disabled: false }]);
	assert.deepStrictEqual(ids([buttons.sendRow(token, { sent: true })]), sentRow(token));
	assert.ok(`apmedia:send:${token}`.length <= 100);
	const client = ownerClient();
	const stranger = await press(`apmedia:send:${token}`, OTHER, {}, {}, client);
	assert.deepStrictEqual(stranger.calls, privately('Only the person who built this list can send it.'));
	const seen = [];
	const i = await press(`apmedia:send:${token}`, ASKER, { onInteractionResponse: (p) => seen.push(p) }, {}, client);
	assert.deepStrictEqual(client.fetched, [BOSS]);
	assert.strictEqual(client.dms.length, 1);
	const dm = client.dms[0];
	assert.strictEqual(dm.content, [`\u{1F4E8} <@${ASKER}> built a Plex Media list for the next seed: \`Ana\`, attached as \`Ana.yaml\`.`, ...LINES].join('\n'));
	assert.deepStrictEqual(dm.allowedMentions, NO_PINGS);
	assert.deepStrictEqual(dm.files.map((f) => [f.name, f.attachment.toString('utf8')]), [['Ana.yaml', 'name: "Ana"\n']]);
	assert.deepStrictEqual(i.calls.map((c) => c[0]), ['deferUpdate', 'editReply']);
	assert.deepStrictEqual(ids(i.calls[1][1].components), sentRow(token));
	assert.strictEqual(i.calls[1][1].content, undefined, 'the reply keeps its text');
	assert.deepStrictEqual(seen, [i.calls[1][1]]);
	const again = await press(`apmedia:send:${token}`, ASKER, {}, {}, client);
	assert.strictEqual(client.dms.length, 1, 'a list goes once');
	assert.deepStrictEqual(again.calls.map((c) => c[0]), ['update']);
	assert.deepStrictEqual(ids(again.calls[0][1].components), sentRow(token));
});

test('a list built from a file sends its head line, and the plando line when it asks for plando; the client comes off the click too', async () => {
	const client = ownerClient();
	const head = '\u{1F4C4} Settings from `Ana.yaml`; the options they typed replace the file\'s.';
	const token = buttons.registerFile(FILE({ head, plando: 'items, bosses', slot: 'An`a' }));
	await press(`apmedia:send:${token}`, ASKER, {}, { client });
	assert.strictEqual(client.dms[0].content, [
		`\u{1F4E8} <@${ASKER}> built a Plex Media list for the next seed: \`An'a\`, attached as \`Ana.yaml\`.`,
		head,
		'The file asks for plando: items, bosses.',
		...LINES
	].join('\n'));
});

test('a list is held 30 minutes, one per builder, and at most 10 files and 32 MiB, oldest first', async () => {
	const client = ownerClient();
	const first = buttons.registerFile(FILE());
	clock = T0 + 30 * MIN + 1;
	assert.deepStrictEqual((await press(`apmedia:send:${first}`, ASKER, {}, {}, client)).calls, privately(NO_LONGER));
	clock = T0;
	const older = buttons.registerFile(FILE());
	const newer = buttons.registerFile(FILE({ name: 'Ana2.yaml' }));
	assert.deepStrictEqual((await press(`apmedia:send:${older}`, ASKER, {}, {}, client)).calls, privately(NO_LONGER), 'a newer list replaces it');
	clock = T0 + 30 * MIN;
	await press(`apmedia:send:${newer}`, ASKER, {}, {}, client);
	assert.deepStrictEqual(client.dms.map((d) => d.files[0].name), ['Ana2.yaml'], 'thirty minutes is still in time');
	buttons._files.clear();
	const ten = Array.from({ length: 11 }, (_, n) => buttons.registerFile(FILE({ userId: `2000000000000000${String(n).padStart(2, '0')}` })));
	assert.strictEqual(buttons._files.size, 10);
	assert.ok(!buttons._files.has(ten[0]) && buttons._files.has(ten[10]));
	buttons._files.clear();
	const big = Array.from({ length: 5 }, (_, n) => buttons.registerFile(FILE({ userId: `3000000000000000${n}`, buffer: Buffer.alloc(8 * 1024 * 1024) })));
	assert.deepStrictEqual(big.map((t) => buttons._files.has(t)), [false, true, true, true, true], '32 MiB at most');
});

test('a builder sends once in 10 minutes and 3 times in 24 hours, a new list counting on, and a press in flight waits', async () => {
	const client = ownerClient();
	const sendAt = async (at) => {
		clock = at;
		return press(`apmedia:send:${buttons.registerFile(FILE())}`, ASKER, {}, {}, client);
	};
	await sendAt(T0);
	const soon = await sendAt(T0 + 5 * MIN);
	assert.deepStrictEqual(soon.calls, privately(`You sent the owner a list <t:${T0 / 1000}:R>: send this one yourself, or wait until <t:${(T0 + 10 * MIN) / 1000}:t>.`));
	assert.strictEqual(client.dms.length, 1);
	await sendAt(T0 + 10 * MIN);
	await sendAt(T0 + 20 * MIN);
	assert.strictEqual(client.dms.length, 3);
	const capped = await sendAt(T0 + 40 * MIN);
	assert.deepStrictEqual(capped.calls, privately(`You sent the owner 3 lists in the last 24 hours: send this one yourself, or wait until <t:${(T0 + DAY) / 1000}:t>.`));
	assert.strictEqual(client.dms.length, 3);
	await sendAt(T0 + DAY);
	assert.strictEqual(client.dms.length, 4, 'the first send has left the 24 hours');

	clock = T0 + 3 * DAY;
	const token = buttons.registerFile(FILE());
	const a = click(`apmedia:send:${token}`, ASKER);
	const b = click(`apmedia:send:${token}`, ASKER);
	await Promise.all([buttons.handle(a, null, client, {}), buttons.handle(b, null, client, {})]);
	assert.strictEqual(client.dms.length, 5, 'two presses with no await between them send one DM');
	assert.deepStrictEqual(b.calls, privately(`You sent the owner a list <t:${(T0 + 3 * DAY) / 1000}:R>: send this one yourself, or wait until <t:${(T0 + 3 * DAY + 10 * MIN) / 1000}:t>.`));
});

test('closed DMs, another DM failure or a failed acknowledgement keep the button and the builder\'s place', async () => {
	const token = buttons.registerFile(FILE());
	const counted = () => (buttons._sends.get(ASKER) || []).length;
	const closed = await press(`apmedia:send:${token}`, ASKER, {}, {}, closedDms());
	assert.deepStrictEqual(closed.calls, [['deferUpdate'], ['followUp', { content: CLOSED_DMS, flags: EPHEMERAL, allowedMentions: NO_PINGS }]]);
	assert.strictEqual(counted(), 0, 'a send that failed is not counted');
	const failed = await press(`apmedia:send:${token}`, ASKER, {}, {}, ownerClient({ fail: Object.assign(new Error('Service Unavailable'), { code: 503 }) }));
	assert.deepStrictEqual(failed.calls, [['deferUpdate'], ['followUp', { content: 'The DM to the owner failed, so nothing was sent: send them the file yourself, or try again in a minute.', flags: EPHEMERAL, allowedMentions: NO_PINGS }]]);
	assert.strictEqual(counted(), 0);
	const client = ownerClient();
	const unacknowledged = click(`apmedia:send:${token}`, ASKER, { async deferUpdate() { throw new Error('Unknown interaction'); } });
	assert.strictEqual(await buttons.handle(unacknowledged, null, client, {}), true);
	assert.deepStrictEqual([client.dms.length, counted()], [0, 0]);
	const sent = await press(`apmedia:send:${token}`, ASKER, {}, {}, client);
	assert.deepStrictEqual(sent.calls.map((c) => c[0]), ['deferUpdate', 'editReply']);
	assert.deepStrictEqual([client.dms.length, counted()], [1, 1]);
});

test('with apMediaSendToOwner off, or no owner set, a held list sends nothing', async () => {
	const client = ownerClient();
	const token = buttons.registerFile(FILE());
	config.apMediaSendToOwner = false;
	assert.deepStrictEqual((await press(`apmedia:send:${token}`, ASKER, {}, {}, client)).calls, privately('Send to the owner is turned off, so nothing was sent: send the file to the owner yourself.'));
	config.apMediaSendToOwner = true;
	buttons._use({ ownerId: '' });
	assert.deepStrictEqual((await press(`apmedia:send:${token}`, ASKER, {}, {}, client)).calls, privately('No bot owner is set, so there is nobody to send it to.'));
	assert.deepStrictEqual([client.dms.length, client.fetched.length, buttons._sends.size], [0, 0, 0]);
});
