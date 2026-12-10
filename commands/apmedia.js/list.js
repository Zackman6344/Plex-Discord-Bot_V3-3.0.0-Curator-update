// /apmedia list: one slot's titles that are ready, locked or done, grouped by show, album,
// playlist and kind, with the titles somebody hinted marked, and those whose rights a trap took. A
// playlist part's row names its first three songs and counts the rest. The ready and locked views
// open with a Hinted block: every title somebody waits on, whatever its state, with what they
// wait for and a strict gap that holds it. Long lists are paged behind buttons only the asker can
// turn.
//
// An audiobook series (world 0.4.1's book_series_order) has a heading of its own, its rows in series
// order, each starting with the book's number. A ready audiobook of a seed with Book Progress says how
// far its stages are open, or, finished before its last stage opened, how many checks wait.
//
// A title another player's collect checked says so, with the checkpoints it still has to earn. With
// the waiting switch on, the slot's own player's slash list (a private reply) marks each open title
// that holds other players' key items: how many and for whom, never which item. The game decides
// who sees marks from the asker handed to it; a prefix reply is public, so it hands none.

const common = require('./common.js');

const WHICH = Object.freeze(['ready', 'locked', 'done']);
const HINTED_VIEWS = new Set(['ready', 'locked']);
const STATE = Object.freeze({ ready: 'open', locked: 'locked', done: 'done' });
const HINTS_SHOWN = 3;
const PLAYERS_SHOWN = 3;
const KEY = '\u{1F511}';
const WAITING_NOTES = Object.freeze({
	pending: () => `${KEY} What other players wait on in your titles shows once the room answers: ask again in a moment.`,
	offline: (res) => `${KEY} What other players wait on shows once ${common.slot(res.slot)} is connected.`,
});
const VIEW = Object.freeze({
	ready: 'Ready to watch or hear now:',
	locked: 'Locked until an item from the multiworld opens them:',
	done: 'Done:',
});
const EMPTY = Object.freeze({
	ready: 'Nothing is ready: everything open is done, or nothing has been unlocked yet.',
	locked: 'Nothing is locked.',
	done: 'Nothing is done yet.',
});
const SONGS_SHOWN = 3;
// The world lets a title run to 1,000 characters, and three of those would push the row's unlock off
// the page when paginate cuts it.
const SONG_MAX = 100;

function readInput(ctx) {
	if (common.isSlash(ctx)) {
		return { which: common.opt(ctx, 'show') || 'ready', slot: String(common.opt(ctx, 'slot') ?? '').trim() };
	}
	const { values, rest } = common.takeKeys(ctx.rest, ['slot']);
	const words = rest.split(/\s+/).filter(Boolean);
	let which = 'ready';
	if (words.length && WHICH.includes(words[0].toLowerCase())) which = words.shift().toLowerCase();
	return { which, slot: values.slot !== undefined ? values.slot : words.join(' ') };
}

function clip(text, max) {
	const chars = [...String(text ?? '')];
	return chars.length > max ? `${chars.slice(0, max - 1).join('')}\u2026` : chars.join('');
}

// A playlist part is titled for its playlist alone, and at a few songs per unlock a player knows it
// by its songs.
function songsText(songs) {
	if (!Array.isArray(songs) || !songs.length) return '';
	const shown = songs.slice(0, SONGS_SHOWN).map((song) => common.esc(clip(song, SONG_MAX)));
	return ` (${common.named(shown, songs.length)})`;
}

function opener(row) {
	return ` \u00B7 opened by ${common.esc(row.unit)}${row.step > 1 ? ` (the ${common.ordinal(row.step)})` : ''}`;
}

/** A ready audiobook's stages while they are not all open: finished and waiting, or how far it is open. */
function stageText(stage) {
	if (Number.isFinite(stage.finished)) return ` \u00B7 finished, ${common.plural(stage.finished, 'check')} waiting for Book Progress`;
	const to = require('../../helpers/apMediaGame.js').formatDuration(stage.openToMs);
	return ` \u00B7 open to ${to} (stage ${stage.open} of ${stage.of})`;
}

function collected(row) {
	const left = Number(row.left) || 0;
	return left > 0 ? ` \u00B7 collected, ${common.plural(left, 'checkpoint')} left` : ' \u00B7 collected';
}

/** How many key items, and for whom, three named at most: a ready row's mark and the end of status's summary line. */
function waitingText(waiting) {
	const players = Array.isArray(waiting.players) ? waiting.players : [];
	return `${common.plural(waiting.items, 'key item')} for ${common.named(players.slice(0, PLAYERS_SHOWN).map(common.slot), players.length)}`;
}

function rowLine(row, group, which) {
	let label = row.title;
	// The heading names the show already.
	if (row.kind === 'episode' && group.kind === 'show' && label.startsWith(`${group.name} `)) label = label.slice(group.name.length + 1);
	const number = group.kind === 'series' && Number.isFinite(row.number) ? `Book ${row.number}: ` : '';
	let line = `\u2022 ${number}${common.esc(label)}${songsText(row.songs)} \u00B7 ${row.runtime}`;
	if (row.tracks && row.tracks.done > 0) line += ` \u00B7 ${row.tracks.done} of ${row.tracks.total} tracks`;
	if (row.stage) line += stageText(row.stage);
	if (row.collected) line += collected(row);
	if (which === 'locked' && row.unit) line += opener(row);
	if (row.hinted) {
		const who = (row.hintedFor || []).map(common.slot);
		line += ` \u00B7 \u{1F4A1} ${who.length ? `hinted for ${who.join(', ')}` : 'hinted'}`;
	}
	if (row.expiredUntil) line += ` \u00B7 \u26D4 Rights expired until ${stamp(row.expiredUntil)}`;
	if (row.waiting) line += ` \u00B7 ${KEY} ${waitingText(row.waiting)}`;
	return line;
}

function stamp(ms) {
	return `<t:${Math.floor(Number(ms) / 1000)}:t>`;
}

// A hint the room has no item or receiver for still counts: someone hinted the title.
function hintText(h) {
	return `${h.item ? common.bold(h.item) : 'an item'}${h.receiver ? ` for ${common.slot(h.receiver)}` : ''}${h.priority ? ' (priority)' : ''}`;
}

/** One title of the Hinted block, from list()'s `hinted` row. */
function hintRow(row) {
	let line = `\u2022 ${common.esc(row.title)} \u00B7 ${STATE[row.status] || row.status}`;
	if (row.collected) line += collected(row);
	if (row.status === 'locked' && row.unit) line += opener(row);
	const hints = Array.isArray(row.hints) ? row.hints : [];
	if (hints.length) line += ` \u00B7 ${common.named(hints.slice(0, HINTS_SHOWN).map(hintText), hints.length)}`;
	if (row.tag) line += ` \u00B7 \u{1F6A7} ${common.esc(row.tag)}`;
	return line;
}

/** The pages of one list() result. */
function listPages(res) {
	const head = [res.message, `**${VIEW[res.which] || VIEW.ready}**`];
	// Buffering holds whatever any title earns, so it heads every page.
	if (res.buffering) head.splice(1, 0, `\u23F3 Buffering: ${common.plural(res.buffering.held, 'check')} held until ${stamp(res.buffering.until)}.`);
	const note = WAITING_NOTES[res.waitingNote];
	if (note) head.splice(1, 0, note(res));
	const hinted = HINTED_VIEWS.has(res.which) && Array.isArray(res.hinted) && res.hinted.length
		? [{ title: `**\u{1F4A1} Hinted** (${res.hinted.length})`, rows: res.hinted.map(hintRow) }]
		: [];
	if (!res.groups.length) {
		const empty = EMPTY[res.which] || EMPTY.ready;
		if (!hinted.length) return [[...head.slice(0, -1), empty].join('\n')];
		return common.paginate(head.slice(0, -1), [...hinted, { title: null, rows: [empty] }]);
	}
	const blocks = res.groups.map((g) => ({
		title: `**${common.esc(g.name)}** (${g.done} of ${g.total} done)`,
		rows: g.rows.map((row) => rowLine(row, g, res.which)),
	}));
	return common.paginate(head, [...hinted, ...blocks]);
}

async function run(ctx) {
	const input = readInput(ctx);
	const which = String(input.which || 'ready').toLowerCase();
	if (!WHICH.includes(which)) return ctx.say(`Show which titles? ${WHICH.map((w) => `\`${w}\``).join(', ')}.`);
	const r = common.slotFor(ctx, input.slot, { others: true });
	if (!r.ok) return ctx.say(r.message);
	const res = ctx.game.list(r.key, which, { waitingFor: common.isSlash(ctx) ? ctx.userId : null });
	if (!res.ok) return ctx.say(res.message);
	return common.sendPages(ctx, listPages(res));
}

module.exports = { names: ['list'], run, listPages, rowLine, hintRow, waitingText };
