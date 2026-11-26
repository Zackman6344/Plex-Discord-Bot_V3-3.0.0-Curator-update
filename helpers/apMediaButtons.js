// helpers/apMediaButtons.js
// The buttons /apmedia puts on its replies: the page buttons of a long list or status, the Accept
// and Decline buttons a friend answers before the bot reads their Plex history, the keep-or-drop
// question of an unlink that holds progress, Send to the owner under a player's own YAML reply, and
// the owner's question before giving up a slot (Give it up and Cancel, or Stop leaving).
//
// Pages are rendered when the command runs and kept here under a token the buttons carry, as
// archipelagoNextButtons keeps !ap next's: a list is kept for half an hour after its last use, and
// only the person who asked turns its pages (the reply is about their slot, and somebody else's
// click would move it under them).
//
// An Accept or Decline button keeps nothing here. Both carry the Discord user they ask and the
// moment the owner made the link, and the game's account store is read when one is pressed: the
// buttons still work after the bot restarted, and a newer link (the owner picked another account)
// turns an older button stale, so nobody accepts an account they were not shown.
//
// An unlink question is kept in memory for ten minutes and answered once, by its asker only. The
// slot is read again on the click: an unlink and a new link inside those minutes keep the binding
// key, and the game's unlink trusts its caller.
//
// A list for the owner is kept in memory too: the builder's newest one, for half an hour. A send
// counts from the press that starts it, so two quick presses send one DM, and the counts live
// beside the files, so a restart of the process starts them over.
//
// A leave question is kept in memory for ten minutes, at most twenty, and answered once, by its
// asker while they are still the owner. As with an unlink, the slot is read again on the click: an
// unlink and a new link, or a stale slot's retry onto another seed, keep the binding key, so a press
// after either would give up a binding or a seed the owner never saw. `!restart` keeps the
// questions; a stop and start of the bot answers them with the expired line.

const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const config = require('../config/config.js');
const logger = require('./logger.js');

const PAGE = 'apmedia:page:';
const CONSENT = 'apmedia:consent:';
const DECLINE = 'apmedia:decline:';
const UNLINK = 'apmedia:unlink:';
const SEND = 'apmedia:send:';
const LEAVE = 'apmedia:leave:';
const TTL_MS = 30 * 60 * 1000;
// Long enough for a friend who reads their DMs a few days late, short enough that an old request
// cannot be accepted after it was forgotten.
const CONSENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const UNLINK_TTL_MS = 10 * 60 * 1000;
const LEAVE_TTL_MS = 10 * 60 * 1000;
const LEAVES_KEPT = 20;
const FILE_TTL_MS = 30 * 60 * 1000;
const FILES_KEPT = 10;
const FILES_MAX_BYTES = 32 * 1024 * 1024;
const SEND_GAP_MS = 10 * 60 * 1000;
const SEND_DAY_MAX = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const KEPT = 50;
const EPHEMERAL = 64;
const NO_PINGS = { parse: [] };
const CONTENT_MAX = 2000;
const CONSENT_TOKEN = /^(\d{1,25})\.([0-9a-z]{1,12})$/;
// Discord's code for a user whose DMs are closed to the bot.
const DMS_CLOSED = 50007;

const EXPIRED_QUESTION = 'This question has expired. Ask for the unlink again.';
const NOT_HELD = 'This list is no longer held (the bot keeps your newest list for 30 minutes): send the file to the owner yourself, or build it again.';
const EXPIRED_LEAVE = 'This question has expired: `/apmedia leave` asks again.';

const lists = new Map();
const questions = new Map();
const files = new Map();
const sends = new Map();
const leaves = new Map();
let issued = 0;
const deps = { game: null, now: null, ownerId: null };

function now() {
	return typeof deps.now === 'function' ? deps.now() : Date.now();
}

function game() {
	return deps.game || require('./apMediaGame.js');
}

function ownerId() {
	return String(deps.ownerId !== null && deps.ownerId !== undefined ? deps.ownerId : (config.ownerId || '')).trim();
}

function token() {
	issued += 1;
	return `${now().toString(36)}${issued.toString(36)}`;
}

function stamp(ms, style) {
	return `<t:${Math.floor(Number(ms) / 1000)}:${style}>`;
}

// Discord refuses the whole message over the limit, and a click then reads "This interaction
// failed". A cut between the halves of a surrogate pair would leave half an emoji.
function clip(text) {
	const s = String(text ?? '');
	if (s.length <= CONTENT_MAX) return s;
	let out = s.slice(0, CONTENT_MAX - 1);
	const last = out.charCodeAt(out.length - 1);
	if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
	return `${out}\u2026`;
}

function prune(at = now()) {
	for (const [key, entry] of lists) {
		if (at - entry.at > TTL_MS) lists.delete(key);
	}
	// Oldest first, which is Map order, since a page turn re-inserts the list it turned.
	while (lists.size > KEPT) lists.delete(lists.keys().next().value);
}

/**
 * Keep a reply's pages for its buttons.
 * @param {{userId: string, pages: string[]}} list each page is a whole message
 * @returns {string} the token the buttons carry
 */
function register({ userId, pages }) {
	const key = token();
	lists.set(key, { userId: String(userId || ''), pages: [...pages], at: now() });
	prune();
	return key;
}

/** The previous and next buttons for a page, each carrying the page it turns to. */
function row(key, page, total) {
	return new ActionRowBuilder().addComponents(
		new ButtonBuilder()
			.setCustomId(`${PAGE}${key}:${page - 1}`)
			.setLabel('\u25C0')
			.setStyle(ButtonStyle.Secondary)
			.setDisabled(page <= 0),
		new ButtonBuilder()
			.setCustomId(`${PAGE}${key}:${page + 1}`)
			.setLabel('\u25B6')
			.setStyle(ButtonStyle.Secondary)
			.setDisabled(page >= total - 1)
	);
}

/**
 * The first page as a reply payload: with its buttons when there is more than one, the pages
 * then kept for the asker.
 * @returns {{content: string, components: object[]}}
 */
function firstPage({ userId, pages }) {
	if (pages.length <= 1) return { content: pages[0] || '', components: [] };
	const key = register({ userId, pages });
	return { content: pages[0], components: [row(key, 0, pages.length)] };
}

function consentToken(userId, linkedAt) {
	return `${String(userId)}.${Math.max(0, Math.trunc(Number(linkedAt) || 0)).toString(36)}`;
}

/** The Accept and Decline buttons of the account link made at linkedAt for this Discord user. */
function consentRow(userId, linkedAt) {
	const key = consentToken(userId, linkedAt);
	return new ActionRowBuilder().addComponents(
		new ButtonBuilder()
			.setCustomId(`${CONSENT}${key}`)
			.setLabel('Accept')
			.setStyle(ButtonStyle.Success),
		new ButtonBuilder()
			.setCustomId(`${DECLINE}${key}`)
			.setLabel('Decline')
			.setStyle(ButtonStyle.Secondary)
	);
}

function pruneQuestions(at = now()) {
	for (const [key, entry] of questions) {
		if (at - entry.at > UNLINK_TTL_MS) questions.delete(key);
	}
	while (questions.size > KEPT) questions.delete(questions.keys().next().value);
}

/**
 * The keep-or-drop question of an unlink, kept for its asker.
 * @param {{userId: string, key: string, slotUser: string, boundAt: number}} ask slotUser and
 *   boundAt are the binding's as the preview read them, so a click after an unlink and a new link
 *   of the slot unlinks nothing
 */
function unlinkRow({ userId, key, slotUser, boundAt }) {
	const id = token();
	questions.set(id, { userId: String(userId || ''), key: String(key), slotUser, boundAt, at: now() });
	pruneQuestions();
	return new ActionRowBuilder().addComponents(
		new ButtonBuilder()
			.setCustomId(`${UNLINK}${id}:keep`)
			.setLabel('Unlink, keep 30 days')
			.setStyle(ButtonStyle.Primary),
		new ButtonBuilder()
			.setCustomId(`${UNLINK}${id}:drop`)
			.setLabel('Unlink and drop')
			.setStyle(ButtonStyle.Danger)
	);
}

function pruneLeaves(at = now()) {
	for (const [key, entry] of leaves) {
		if (at - entry.at > LEAVE_TTL_MS) leaves.delete(key);
	}
	while (leaves.size > LEAVES_KEPT) leaves.delete(leaves.keys().next().value);
}

/**
 * Keep the owner's question about giving up a slot, or stopping a leave, for its asker.
 * @param {{userId: string, key: string, slotUser: string, boundAt: number, seedName: string|null, mode: 'go'|'stop'}} ask
 *   userId is the asker; slotUser, boundAt and seedName are the binding's as leaveStatus read them,
 *   so a click after an unlink and a new link of the slot, or a retry onto another seed, gives
 *   nothing up
 * @returns {string} the token its buttons carry
 */
function registerLeave({ userId, key, slotUser, boundAt, seedName, mode }) {
	const id = token();
	leaves.set(id, { userId: String(userId || ''), key: String(key), slotUser, boundAt, seedName, mode, at: now() });
	pruneLeaves();
	return id;
}

/** Give it up and Cancel for a question, or Stop leaving while the slot is leaving. */
function leaveRow(key, mode) {
	if (mode === 'stop') {
		return new ActionRowBuilder().addComponents(
			new ButtonBuilder()
				.setCustomId(`${LEAVE}${key}:stop`)
				.setLabel('Stop leaving')
				.setStyle(ButtonStyle.Secondary)
		);
	}
	return new ActionRowBuilder().addComponents(
		new ButtonBuilder()
			.setCustomId(`${LEAVE}${key}:go`)
			.setLabel('Give it up')
			.setStyle(ButtonStyle.Danger),
		new ButtonBuilder()
			.setCustomId(`${LEAVE}${key}:cancel`)
			.setLabel('Cancel')
			.setStyle(ButtonStyle.Secondary)
	);
}

function pruneFiles(at = now()) {
	for (const [key, entry] of files) {
		if (at - entry.at > FILE_TTL_MS) files.delete(key);
	}
	let bytes = 0;
	for (const entry of files.values()) bytes += entry.buffer.length;
	while (files.size > FILES_KEPT || bytes > FILES_MAX_BYTES) {
		const [key, entry] = files.entries().next().value;
		files.delete(key);
		bytes -= entry.buffer.length;
	}
	for (const [userId, times] of sends) {
		const kept = times.filter((t) => at - t < DAY_MS);
		if (kept.length) sends.set(userId, kept);
		else sends.delete(userId);
	}
}

/**
 * Keep a built list for its Send to the owner button, replacing the builder's older one.
 * @param {{userId: string, name: string, buffer: Buffer, slot: string, lines: string[], head?: string|null, plando?: string|null}} list
 *   name the file's, lines the reply's summary, head its line about the attached file as the owner
 *   reads it (null for a typed list), plando the modules the file asks for
 * @returns {string} the token the button carries
 */
function registerFile({ userId, name, buffer, slot, lines = [], head = null, plando = null }) {
	const user = String(userId || '');
	for (const [key, entry] of files) {
		if (entry.userId === user) files.delete(key);
	}
	const id = token();
	files.set(id, { userId: user, name: String(name), buffer, slot: String(slot ?? ''), lines: [...lines], head, plando, at: now(), sent: false });
	pruneFiles();
	return id;
}

/** The Send to the owner button, or once the list went, the same button disabled. */
function sendRow(key, { sent = false } = {}) {
	return new ActionRowBuilder().addComponents(
		new ButtonBuilder()
			.setCustomId(`${SEND}${key}`)
			.setLabel(sent ? 'Sent to the owner' : 'Send to the owner')
			.setStyle(sent ? ButtonStyle.Secondary : ButtonStyle.Primary)
			.setDisabled(sent)
	);
}

function owns(customId) {
	return typeof customId === 'string' && [PAGE, CONSENT, DECLINE, UNLINK, SEND, LEAVE].some((prefix) => customId.startsWith(prefix));
}

function report(opts, payload) {
	if (typeof opts.onInteractionResponse !== 'function') return;
	try { opts.onInteractionResponse(payload); } catch (_) { /* only an observer */ }
}

async function refuse(interaction, opts, content) {
	const payload = { content, flags: EPHEMERAL, allowedMentions: NO_PINGS };
	report(opts, payload);
	try {
		await interaction.reply(payload);
	} catch (err) {
		logger.warn('/apmedia button could not answer:', (err && (err.code || err.message)) || err);
	}
}

async function turnPage(interaction, rest, opts) {
	const [key, rawPage] = rest.split(':');
	// Checked here as well as on register: on a quiet server nobody registers another list, and an
	// hours-old page would otherwise keep turning as if it were the list now.
	prune();
	const entry = lists.get(key);
	if (!entry) {
		await refuse(interaction, opts, 'This list has expired. Ask for it again to see it as it is now.');
		return;
	}
	const clicker = interaction.user && String(interaction.user.id);
	if (entry.userId && clicker !== entry.userId) {
		await refuse(interaction, opts, 'Only the person who asked can turn these pages.');
		return;
	}
	const page = Math.max(0, Math.min(entry.pages.length - 1, Math.trunc(Number(rawPage)) || 0));
	entry.at = now();
	lists.delete(key);
	lists.set(key, entry);
	const payload = { content: clip(entry.pages[page]), components: [row(key, page, entry.pages.length)], allowedMentions: NO_PINGS };
	report(opts, payload);
	try {
		await interaction.update(payload);
	} catch (err) {
		logger.warn('/apmedia page could not turn:', (err && (err.code || err.message)) || err);
	}
}

// Ends a request for good: the button goes, the message says why.
async function close(interaction, opts, content) {
	const payload = { content: clip(content), components: [], allowedMentions: NO_PINGS };
	report(opts, payload);
	try {
		await interaction.update(payload);
	} catch (err) {
		logger.warn('/apmedia consent could not answer:', (err && (err.code || err.message)) || err);
	}
}

// The same, once the click was acknowledged with deferUpdate.
async function closeDeferred(interaction, opts, content, what) {
	const payload = { content: clip(content), components: [], allowedMentions: NO_PINGS };
	report(opts, payload);
	try {
		await interaction.editReply(payload);
	} catch (err) {
		logger.warn(`/apmedia ${what} could not update its message:`, (err && (err.code || err.message)) || err);
	}
}

async function privately(interaction, opts, content) {
	const payload = { content, flags: EPHEMERAL, allowedMentions: NO_PINGS };
	report(opts, payload);
	try { await interaction.followUp(payload); } catch (_) {}
}

async function acknowledged(interaction, what) {
	try {
		await interaction.deferUpdate();
		return true;
	} catch (err) {
		logger.warn(`/apmedia ${what} could not acknowledge the click:`, (err && (err.code || err.message)) || err);
		return false;
	}
}

/** The account link a consent or decline button asks about, or null after answering the click. */
async function consentRequest(interaction, rest, opts, verb) {
	const m = CONSENT_TOKEN.exec(rest);
	if (!m) {
		await refuse(interaction, opts, 'This button is not one the bot can read. Ask the owner to link your Plex account again.');
		return null;
	}
	const userId = m[1];
	const linkedAt = parseInt(m[2], 36);
	const clicker = interaction.user && String(interaction.user.id);
	if (clicker !== userId) {
		await refuse(interaction, opts, `Only <@${userId}> can ${verb} this.`);
		return null;
	}
	try {
		return { userId, linkedAt, account: game().accountOf(userId) };
	} catch (err) {
		logger.warn('/apmedia consent could not read the account link:', (err && err.message) || err);
		await refuse(interaction, opts, 'The bot could not read your account link just now. Try again in a moment.');
		return null;
	}
}

/** Why a request no longer stands, from the account link as read now, or null while it does. */
function staleLine(account, linkedAt) {
	if (!account || account.implicit) return 'This request was withdrawn: no Plex account is linked for you now.';
	if (Number(account.linkedAt) !== linkedAt) return 'The owner has linked your Plex account again since this request: answer the newer one.';
	return null;
}

async function consent(interaction, rest, opts) {
	const request = await consentRequest(interaction, rest, opts, 'accept');
	if (!request) return;
	const { userId, linkedAt, account } = request;
	const stale = staleLine(account, linkedAt);
	if (stale) {
		await close(interaction, opts, stale);
		return;
	}
	if (account.consent === 'granted') {
		await close(interaction, opts, '\u2705 You accepted this already.');
		return;
	}
	if (now() - linkedAt > CONSENT_TTL_MS) {
		await close(interaction, opts, 'This request has expired. Ask the owner to link your Plex account again.');
		return;
	}
	// The game answers from its own queue, which can sit behind a credit for a moment, and Discord
	// gives a click only three seconds before it fails.
	if (!(await acknowledged(interaction, 'consent'))) return;
	const result = await game().grantConsent(userId, { linkedAt });
	if (!result || !result.ok) {
		await privately(interaction, opts, (result && result.message) || 'That did not work; the bot log says why.');
		return;
	}
	const before = interaction.message && typeof interaction.message.content === 'string' ? `${interaction.message.content}\n\n` : '';
	await closeDeferred(interaction, opts, `${before}\u2705 ${result.message}`, 'consent');
}

// The seven days do not apply: a decline only takes away a link nobody has read through yet.
async function decline(interaction, rest, opts) {
	const request = await consentRequest(interaction, rest, opts, 'answer');
	if (!request) return;
	const { userId, linkedAt, account } = request;
	const accepted = '\u2705 You accepted this already: `/apmedia account plex:none` takes it back.';
	const stale = staleLine(account, linkedAt);
	if (stale || account.consent === 'granted') {
		await close(interaction, opts, stale || accepted);
		return;
	}
	if (!(await acknowledged(interaction, 'decline'))) return;
	// An Accept pressed just before can be granted after the check above, so the game checks again
	// in its queue and keeps a link granted by then.
	const result = await game().unlinkAccount(userId, { linkedAt, onlyPending: true });
	if (!result || !result.ok) {
		let current = null;
		try {
			current = game().accountOf(userId);
		} catch (err) {
			logger.warn('/apmedia decline could not read the account link:', (err && err.message) || err);
		}
		const line = staleLine(current, linkedAt) || (current && current.consent === 'granted' ? accepted : null);
		if (line) await closeDeferred(interaction, opts, line, 'decline');
		else await privately(interaction, opts, (result && result.message) || 'That did not work; the bot log says why.');
		return;
	}
	const before = interaction.message && typeof interaction.message.content === 'string' ? `${interaction.message.content}\n\n` : '';
	await closeDeferred(interaction, opts, `${before}\u274E You declined: the link is gone, and nothing of your Plex history was read.`, 'decline');
}

async function answerUnlink(interaction, rest, opts) {
	const [key, answer] = rest.split(':');
	pruneQuestions();
	const ask = questions.get(key);
	if (!ask || (answer !== 'keep' && answer !== 'drop')) {
		await refuse(interaction, opts, EXPIRED_QUESTION);
		return;
	}
	const clicker = interaction.user && String(interaction.user.id);
	if (clicker !== ask.userId) {
		await refuse(interaction, opts, 'Only the person who asked can answer this.');
		return;
	}
	questions.delete(key);
	if (!(await acknowledged(interaction, 'unlink'))) return;
	let fresh = null;
	try {
		fresh = await game().unlinkPreview(ask.key, { by: clicker });
	} catch (err) {
		logger.warn('/apmedia unlink could not read the slot again:', (err && err.message) || err);
	}
	if (!fresh || !fresh.ok || fresh.userId !== ask.slotUser || fresh.boundAt !== ask.boundAt) {
		await closeDeferred(interaction, opts, EXPIRED_QUESTION, 'unlink');
		return;
	}
	let out = null;
	try {
		out = await game().unlink(ask.key, clicker, { keep: answer === 'keep' });
	} catch (err) {
		logger.warn('/apmedia unlink failed:', (err && err.message) || err);
	}
	await closeDeferred(interaction, opts, (out && out.message) || '\u274C That did not work; the bot log has the error.', 'unlink');
}

// The question's asker is the owner and leaveStatus' userId the slot's player, so the slot is
// compared with slotUser, as answerUnlink does: the asker would refuse every friend's slot.
async function answerLeave(interaction, rest, opts) {
	const [key, word] = rest.split(':');
	pruneLeaves();
	const ask = leaves.get(key);
	if (!ask || (word !== ask.mode && word !== 'cancel')) {
		await refuse(interaction, opts, EXPIRED_LEAVE);
		return;
	}
	const clicker = interaction.user && String(interaction.user.id);
	if (clicker !== ask.userId) {
		await refuse(interaction, opts, 'Only the person who asked can answer this.');
		return;
	}
	if (clicker !== ownerId()) {
		await refuse(interaction, opts, '\u26D4 Only the bot owner can give up a slot.');
		return;
	}
	leaves.delete(key);
	if (!(await acknowledged(interaction, 'leave'))) return;
	if (word === 'cancel') {
		await closeDeferred(interaction, opts, 'Nothing changed.', 'leave');
		return;
	}
	let fresh = null;
	try {
		fresh = await game().leaveStatus(ask.key);
	} catch (err) {
		logger.warn('/apmedia leave could not read the slot again:', (err && err.message) || err);
	}
	if (!fresh || !fresh.ok || fresh.userId !== ask.slotUser || fresh.boundAt !== ask.boundAt || fresh.seedName !== ask.seedName) {
		await closeDeferred(interaction, opts, EXPIRED_LEAVE, 'leave');
		return;
	}
	let out = null;
	try {
		out = await game().leave(ask.key, { by: clicker, stop: ask.mode === 'stop' });
	} catch (err) {
		logger.warn('/apmedia leave failed:', (err && err.message) || err);
	}
	await closeDeferred(interaction, opts, (out && out.message) || '\u274C That did not work; the bot log has the error.', 'leave');
}

/** The builder's place in the limits now, as the line that refuses a send, or null to send. */
function limitLine(userId, at) {
	const times = sends.get(userId) || [];
	if (!times.length) return null;
	const last = times[times.length - 1];
	const gapUntil = last + SEND_GAP_MS;
	const capUntil = times.length >= SEND_DAY_MAX ? times[times.length - SEND_DAY_MAX] + DAY_MS : 0;
	if (at >= gapUntil && at >= capUntil) return null;
	if (capUntil > gapUntil) return `You sent the owner ${SEND_DAY_MAX} lists in the last 24 hours: send this one yourself, or wait until ${stamp(capUntil, 't')}.`;
	return `You sent the owner a list ${stamp(last, 'R')}: send this one yourself, or wait until ${stamp(gapUntil, 't')}.`;
}

function dmText(entry) {
	const lines = [`\u{1F4E8} <@${entry.userId}> built a Plex Media list for the next seed: \`${entry.slot.replace(/`/g, "'")}\`, attached as \`${entry.name}\`.`];
	if (entry.head) lines.push(entry.head);
	if (entry.plando) lines.push(`The file asks for plando: ${entry.plando}.`);
	lines.push(...entry.lines);
	return clip(lines.join('\n'));
}

function dropSend(userId, at) {
	const times = sends.get(userId) || [];
	const i = times.lastIndexOf(at);
	if (i >= 0) times.splice(i, 1);
	if (!times.length) sends.delete(userId);
}

async function sendFile(interaction, key, client, opts) {
	pruneFiles();
	const entry = files.get(key);
	if (!entry) {
		await refuse(interaction, opts, NOT_HELD);
		return;
	}
	const clicker = interaction.user && String(interaction.user.id);
	if (clicker !== entry.userId) {
		await refuse(interaction, opts, 'Only the person who built this list can send it.');
		return;
	}
	if (entry.sent) {
		const payload = { components: [sendRow(key, { sent: true })] };
		report(opts, payload);
		try { await interaction.update(payload); } catch (_) {}
		return;
	}
	if (config.apMediaSendToOwner === false) {
		await refuse(interaction, opts, 'Send to the owner is turned off, so nothing was sent: send the file to the owner yourself.');
		return;
	}
	const owner = ownerId();
	if (!owner) {
		await refuse(interaction, opts, 'No bot owner is set, so there is nobody to send it to.');
		return;
	}
	const at = now();
	const limit = limitLine(entry.userId, at);
	if (limit) {
		await refuse(interaction, opts, limit);
		return;
	}
	// Counted before the first await, so a press while this send is in flight meets the gap.
	sends.set(entry.userId, [...(sends.get(entry.userId) || []), at]);
	if (!(await acknowledged(interaction, 'send'))) {
		dropSend(entry.userId, at);
		return;
	}
	try {
		const discord = client || interaction.client;
		const user = await discord.users.fetch(owner);
		await user.send({ content: dmText(entry), files: [{ attachment: entry.buffer, name: entry.name }], allowedMentions: NO_PINGS });
	} catch (err) {
		dropSend(entry.userId, at);
		const closed = err && (err.code === DMS_CLOSED || /Cannot send messages to this user/i.test(String(err.message || '')));
		if (!closed) logger.warn('/apmedia could not send a list to the owner:', (err && (err.code || err.message)) || err);
		await privately(interaction, opts, closed
			? 'The owner\'s DMs are closed to the bot, so nothing was sent: send them the file yourself.'
			: 'The DM to the owner failed, so nothing was sent: send them the file yourself, or try again in a minute.');
		return;
	}
	entry.sent = true;
	const payload = { components: [sendRow(key, { sent: true })] };
	report(opts, payload);
	try {
		await interaction.editReply(payload);
	} catch (err) {
		logger.warn('/apmedia send could not update its button:', (err && (err.code || err.message)) || err);
	}
}

/**
 * Answer a click on one of these buttons.
 * @param {object} [client] the Discord client, for the owner a list is sent to; the click's own otherwise
 * @returns {Promise<boolean>} false when the button is not one of these
 */
async function handle(interaction, bot, client, opts = {}) {
	const id = interaction && interaction.customId;
	if (!owns(id)) return false;
	if (id.startsWith(PAGE)) await turnPage(interaction, id.slice(PAGE.length), opts);
	else if (id.startsWith(CONSENT)) await consent(interaction, id.slice(CONSENT.length), opts);
	else if (id.startsWith(DECLINE)) await decline(interaction, id.slice(DECLINE.length), opts);
	else if (id.startsWith(UNLINK)) await answerUnlink(interaction, id.slice(UNLINK.length), opts);
	else if (id.startsWith(LEAVE)) await answerLeave(interaction, id.slice(LEAVE.length), opts);
	else await sendFile(interaction, id.slice(SEND.length), client, opts);
	return true;
}

/** Tests: swap the game, the clock or the owner id; returns a function that puts them back. */
function _use(overrides = {}) {
	const before = { ...deps };
	Object.assign(deps, overrides);
	return () => Object.assign(deps, before);
}

module.exports = {
	register,
	row,
	firstPage,
	consentRow,
	consentToken,
	unlinkRow,
	registerFile,
	sendRow,
	registerLeave,
	leaveRow,
	owns,
	handle,
	TTL_MS,
	CONSENT_TTL_MS,
	UNLINK_TTL_MS,
	LEAVE_TTL_MS,
	FILE_TTL_MS,
	SEND_GAP_MS,
	SEND_DAY_MAX,
	// For the tests.
	_lists: lists,
	_questions: questions,
	_files: files,
	_sends: sends,
	_leaves: leaves,
	_use,
};
