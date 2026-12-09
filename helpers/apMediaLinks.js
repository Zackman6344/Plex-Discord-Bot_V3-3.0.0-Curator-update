// helpers/apMediaLinks.js
// What Plex Media shares with the room's DeathLink and TrapLink games: the tags its game client adds,
// the plain-text causes and reasons a death carries, and the trap names on either side. No state and
// no I/O: helpers/apMediaGame.js decides when anything goes out or comes in.
//
// TrapLink has no fixed list of names: each world bounces the names of its own traps, and a receiver
// maps the words it knows. TRAP_LINK_OUT gives other worlds the common aliases of this world's traps.
// TRAP_LINK_IN reads theirs through linkWord, so case, spaces and a trailing "Trap" never matter, and
// a name nothing maps becomes a Commercial Break. This world's own Freeze Trap reads as Buffering, and
// Rights Expired's alias reads as Intermission, so Rights Expired never comes in.

const DEATH_LINK_TAG = 'DeathLink';
const TRAP_LINK_TAG = 'TrapLink';
const TITLE_MAX = 80;
const REASON_MAX = 100;
const TRAP_NAME_MAX = 60;
const ELLIPSIS = '\u2026';

const TRAP_LINK_OUT = Object.freeze({
	buffering: 'Freeze Trap',
	rights_expired: 'Paralyze Trap',
	commercial_break: 'Cutscene Trap',
	shuffle_mode: 'Confusion Trap',
	rewind: 'Teleport Trap',
	intermission: 'Stun Trap',
	slow_motion: 'Slow Trap',
});

const TRAP_LINK_DEFAULT = 'commercial_break';

// Chaos Control and Time Stop name a stop of a few seconds, as stop and pause do, which Intermission's
// pause matches and Buffering's held checks do not (SA2B's and SMW's own tables agree, D31).
const IN_WORDS = [
	['buffering', ['freeze', 'frozen', 'ice', 'iceland', 'buffering']],
	['intermission', ['stun', 'paralyze', 'paralysis', 'chaoscontrol', 'timestop', 'stop', 'pause', 'intermission']],
	['slow_motion', ['slow', 'slowness', 'slowdown', 'slowmotion', 'honey', 'sticky', 'slime', 'slimed', 'gooey', 'heavy', 'heavygravity', 'molasses']],
	['shuffle_mode', ['confusion', 'confuse', 'confound', 'reverse', 'reversal', 'reversecontrols', 'screenflip', 'fuzzy', 'shuffle', 'shufflemode', 'nauseated', 'drunk', 'atbash']],
	['commercial_break', ['cutscene', 'exposition', 'literature', 'tutorial', 'commercial', 'commercialbreak', 'ad', 'advertisement', 'rightsexpired']],
	['rewind', ['teleport', 'randomteleport', 'rewind', 'bonk', 'knockback', 'nudge', 'spring', 'banana', 'pushback', 'warp']],
];

// No prototype: a word such as "constructor" must find nothing.
const TRAP_LINK_IN = Object.freeze(IN_WORDS.reduce((map, [kind, words]) => {
	for (const word of words) map[word] = kind;
	return map;
}, Object.create(null)));

/** At most max characters, cut between code points. */
function clip(text, max) {
	const chars = [...String(text ?? '')];
	return chars.length > max ? `${chars.slice(0, max - 1).join('')}${ELLIPSIS}` : chars.join('');
}

/** One line of text for another game or a player's screen: control characters and runs of space as one space. */
function plainText(text, max) {
	const flat = String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
	return clip(flat, max);
}

function pad2(n) {
	return String(n).padStart(2, '0');
}

/** A position read off a player, as the game's lines write it: `0:00`, `18:47`, `1:02:05`. */
function clock(ms) {
	const total = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	return h ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
}

/** A TrapLink name as TRAP_LINK_IN reads it: lower case, letters only, a trailing `trap` dropped. */
function linkWord(name) {
	return String(name ?? '').toLowerCase().replace(/[^a-z]/g, '').replace(/trap$/, '');
}

/**
 * The Plex Media trap another game's TrapLink name comes in as.
 * @returns {{kind: string, known: boolean}} known false: no word matched, and the default applies
 */
function trapLinkKind(name) {
	const word = linkWord(name);
	if (word && Object.prototype.hasOwnProperty.call(TRAP_LINK_IN, word)) return { kind: TRAP_LINK_IN[word], known: true };
	return { kind: TRAP_LINK_DEFAULT, known: false };
}

/** A walk-out's DeathLink cause: `<slot> walked out of <title> at <clock>.` */
function walkoutCause(slot, title, ms) {
	return `${plainText(slot, TITLE_MAX)} walked out of ${plainText(title, TITLE_MAX)} at ${clock(ms)}.`;
}

/**
 * A voice cut's DeathLink cause, by the cut: a skip, a stop, or the bot disconnected (kick). It names
 * the slot that lost the song, never who cut it. Null for any other cut.
 */
function voiceCause(slot, title, cut, ms) {
	const who = plainText(slot, TITLE_MAX);
	const what = plainText(title, TITLE_MAX);
	if (cut === 'skip') return `${who} lost ${what} to a skip at ${clock(ms)}.`;
	if (cut === 'stop') return `${who} lost ${what} to a stop at ${clock(ms)}.`;
	if (cut === 'kick') return `${who} lost ${what} at ${clock(ms)} when the bot was disconnected.`;
	return null;
}

/** The reason a received death's Plex stop shows on the player's screen. */
function deathReason(source, cause) {
	const from = plainText(source, TITLE_MAX);
	const why = plainText(cause, REASON_MAX);
	return plainText(why ? `DeathLink from ${from}: ${why}` : `DeathLink from ${from}.`, REASON_MAX);
}

module.exports = {
	DEATH_LINK_TAG,
	TRAP_LINK_TAG,
	TRAP_LINK_OUT,
	TRAP_LINK_IN,
	TRAP_LINK_DEFAULT,
	TRAP_NAME_MAX,
	TITLE_MAX,
	REASON_MAX,
	clock,
	linkWord,
	trapLinkKind,
	plainText,
	walkoutCause,
	voiceCause,
	deathReason,
};
