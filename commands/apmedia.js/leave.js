// /apmedia leave: the owner gives up a slot in its seed, and the game then sends the slot's open
// titles' checks itself, one title every 15 minutes. Asked about a slot that is not leaving, the
// reply is the question with Give it up and Cancel; about one that is leaving, how far it got, with
// Stop leaving. The buttons read the slot again at the click (helpers/apMediaButtons.js), so nothing
// is given up here.
//
//   !apmedia leave <slot>   the question, or how far the leave got

const common = require('./common.js');

const ICON = '\u{1F6AA}';
// Titles go one every 15 minutes, the first within a minute: four take 45 minutes.
const MINUTES_UP_TO = 4;
const EVERY_MS = 15 * 60000;

function stamp(ms, style) {
	return `<t:${Math.floor(Number(ms) / 1000)}:${style}>`;
}

function pace(open) {
	if (open <= MINUTES_UP_TO) return common.plural(15 * (open - 1), 'minute');
	return common.plural(Math.round((open - 1) / 4), 'hour');
}

function minutes(ms) {
	return common.plural(Math.round(Number(ms) / 60000), 'minute');
}

function rightsClause(s) {
	return s.open === 1
		? `waiting for its rights, back ${stamp(s.rightsUntil, 'R')}`
		: `each waiting for its rights, the first back ${stamp(s.rightsUntil, 'R')}`;
}

/**
 * When the next title can go once Buffering ends: 15 minutes on when the hold's end lets held checks
 * go (releaseHolds moves it), and at the end itself when it lets none go.
 */
function afterBuffering(s) {
	return Number(s.pausedUntil) + (s.pausedReleases === false ? 0 : EVERY_MS);
}

/** Buffering in force names the time, unless every open title's rights come back after it. */
function bufferingFirst(s) {
	return !!s.pausedUntil && !(Number(s.rightsUntil) > afterBuffering(s));
}

function openSentence(s) {
	if (!s.known || !Number.isFinite(s.open)) return 'How many of its titles are open shows once it is connected.';
	if (s.open === 0) return 'None of its titles is open now.';
	const waits = s.openStaged > 0 ? `, ${s.openStaged} of them waiting for Book Progress` : '';
	const counts = `${common.plural(s.open, 'title')} (${common.plural(s.openChecks, 'check')}${waits})`;
	const one = s.open === 1;
	if (bufferingFirst(s)) {
		const end = stamp(s.pausedUntil, 't');
		if (s.pausedReleases === false) {
			return one
				? `Open now: ${counts}, going out when Buffering ends at ${end}.`
				: `Open now: ${counts}, waiting for Buffering to end at ${end}.`;
		}
		return one
			? `Open now: ${counts}, going out 15 minutes after Buffering ends at ${end}.`
			: `Open now: ${counts}, the first going out 15 minutes after Buffering ends at ${end}.`;
	}
	if (s.rightsUntil) return `Open now: ${counts}, ${rightsClause(s)}.`;
	if (s.holdMs > 0) {
		return one
			? `Open now: ${counts}. Buffering holds its checks for ${minutes(s.holdMs)}.`
			: `Open now: ${counts}. Buffering holds the first title's checks for ${minutes(s.holdMs)}, and the rest take about ${pace(s.open)} after that.`;
	}
	if (one) return `Open now: ${counts}, which goes out within a minute of Give it up.`;
	return `Open now: ${counts}, about ${pace(s.open)} at this pace.`;
}

/** The question asked before a slot is given up, from leaveStatus(). */
function questionText(s) {
	const parts = [
		`${ICON} Give up ${common.slot(s.slot)}? The bot then sends its open titles' checks itself, one title every 15 minutes: titles somebody hinted first, then the ones other players are waiting on, then the rest.`,
		'It goes on as items open more titles, until nothing on its list is left to check, `/apmedia unlink`, or Stop leaving under `/apmedia leave`.',
		'Buffering pauses it until its hold ends, and a title whose rights are out waits until they are back.',
		'Checks it sends stay sent.',
	];
	// With played on the goal would count only the slot's own titles; while it leaves it counts all.
	if (s.played && !s.goalSent) parts.push('While it leaves, its goal counts every finished title, collected ones too.');
	parts.push(s.channelId
		? `<#${s.channelId}> gets a line when it starts, once every open title is sent, and when it ends; the room gets one chat line.`
		: 'The room gets one chat line.');
	parts.push(openSentence(s));
	return parts.join(' ');
}

/** How far a running leave got, from leaveStatus(); at is now, for a next title already due. */
function statusText(s, at) {
	const slot = common.slot(s.slot);
	const head = `${ICON} ${slot} started leaving ${stamp(s.since, 'R')}: ${common.plural(s.titles, 'title')} (${common.plural(s.checks, 'check')}) sent`;
	let line;
	if (s.state === 'stale' || s.state === 'orphaned') line = `${head}; nothing goes out while ${slot} is ${s.state}.`;
	else if (!s.connected || !s.known) line = `${head}; it waits for the room, since ${slot} is not connected now.`;
	else if (s.allChecked) line = `${head}; every title on its list is checked, so it leaves the seed within a minute.`;
	else if (!s.open) {
		line = s.pausedUntil && s.pausedReleases !== false
			? `${head}; no open title is left to send, Buffering holds its checks until ${stamp(s.pausedUntil, 't')}, and the rest go as items open them.`
			: `${head}; no open title is left to send, and the rest go as items open them.`;
	}
	else {
		const left = `${head}, ${common.plural(s.open, 'open title')} to go`;
		const next = `${left}, the next ${stamp(Math.max(Number(s.next) || 0, at), 'R')}`;
		if (bufferingFirst(s)) {
			const paused = `${left}; Buffering pauses it until ${stamp(s.pausedUntil, 't')}`;
			line = s.pausedReleases === false ? `${paused}.` : `${paused}, and the next title goes 15 minutes after that.`;
		} else if (s.rightsUntil) line = `${left}, ${rightsClause(s)}.`;
		else if (s.holdMs > 0) line = `${next}, and Buffering holds its checks for ${minutes(s.holdMs)}.`;
		else line = `${next}.`;
	}
	return s.goalSent ? `${line} Its goal has gone out.` : line;
}

async function run(ctx) {
	const gate = common.ownerOnly(ctx, 'give up a slot');
	if (gate) return ctx.say(gate);
	const text = common.isSlash(ctx) ? String(common.opt(ctx, 'slot') ?? '').trim() : String(ctx.rest ?? '').trim();
	if (!text) return ctx.say(`Which slot? ${common.commandCode(`${ctx.p}apmedia leave <slot>`)}.`);
	const r = common.slotFor(ctx, text, { others: true });
	if (!r.ok) return ctx.say(r.message);
	const s = await ctx.game.leaveStatus(r.key);
	if (!s.ok) return ctx.say(s.message);
	const mode = s.leaving ? 'stop' : 'go';
	const token = ctx.buttons.registerLeave({ userId: ctx.userId, key: r.key, slotUser: s.userId, boundAt: s.boundAt, seedName: s.seedName, mode });
	const content = s.leaving ? statusText(s, Date.now()) : questionText(s);
	return ctx.say({ content, components: [ctx.buttons.leaveRow(token, mode)] });
}

module.exports = { names: ['leave'], run, questionText, statusText };
