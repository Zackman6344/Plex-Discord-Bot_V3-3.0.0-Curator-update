// helpers/apMediaSwitches.js
// The per-slot switches a Plex Media player turns on or off with `apmedia switch`, in list order.
// Data only: the game keeps each slot's setting, checks a switch's needs before an on and starts its
// side effect, and the command reads the names here. A typed name is compared through switchWord,
// so `skip-intro` names `intro`.
//
// The four link switches (wave 4) take a seed's own value from world 0.5.0's YAML options, through
// index.links; an older seed has none, so they read their default until the player sets them. The
// seed counts for Plex control and Plex stops only on the bot owner's own binding: the host builds
// the seed, and a YAML must never reach a friend's Plex player.

const ON_OFF = new Map([
	['on', true], ['true', true], ['yes', true], ['1', true],
	['off', false], ['false', false], ['no', false], ['0', false],
]);

/** The on/off words onOffOf reads, on words first. */
const ON_OFF_WORDS = Object.freeze([...ON_OFF.keys()]);

function code(name) {
	return `\`${String(name ?? '').replace(/`/g, "'")}\``;
}

/** A typed switch name as the registry compares it: lower case, letters a-z only. */
function switchWord(text) {
	return String(text ?? '').toLowerCase().replace(/[^a-z]/g, '');
}

/** An on/off word, a boolean, or 1/0 as true or false; null for anything else. */
function onOffOf(value) {
	if (typeof value === 'boolean') return value;
	if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : null;
	if (typeof value !== 'string') return null;
	const on = ON_OFF.get(value.trim().toLowerCase());
	return on === undefined ? null : on;
}

/** index.links when the seed set any link option, else null (an older seed, or no index). */
function seedLinks(index) {
	return index && typeof index === 'object' && index.links && index.links.present === true ? index.links : null;
}

function sentences(list) {
	const out = list.filter(Boolean);
	return out.length ? out.join(' ') : null;
}

function spec(fields) {
	const out = { ...fields, aliases: Object.freeze([...(fields.aliases || [])]) };
	if (fields.needs) out.needs = Object.freeze({ ...fields.needs });
	if (fields.gate) out.gate = Object.freeze({ ...fields.gate });
	return Object.freeze(out);
}

const SWITCHES = Object.freeze([
	spec({
		name: 'intro',
		aliases: ['skipintro'],
		label: 'Skip Intro as heard',
		short: 'A jump over an episode\'s intro counts as heard (Timesanity Strict).',
		help: 'With this on, a jump over a TV episode\'s intro marker, by Plex\'s Skip Intro button or its automatic skip, counts as heard on a slot with Timesanity Strict. Plex marks intros with Plex Pass intro detection; an episode without a marker still needs its intro played.',
		onText: (slot) => `Skip Intro now counts as heard for ${code(slot)}.`,
		offText: (slot) => `Skip Intro no longer counts as heard for ${code(slot)}: an intro jumped over leaves a gap again.`,
		warn: (index, cfg, slot) => (index && typeof index === 'object' && !index.strict
			? `${code(slot)} does not use Timesanity Strict, so this changes nothing for it.`
			: null),
	}),
	spec({
		name: 'played',
		aliases: ['playedonly'],
		label: 'Goal counts played titles',
		short: 'Only titles this slot earned itself count toward its goal.',
		help: 'With this on, a title counts toward the slot\'s goal only once this slot earned it by playing, a manual check or a polite exit; a title another player\'s collect checked counts once it is played, while a polite exit runs, or once the slot is released. What the room had checked by the time the bot began recording this slot\'s own checks, or by its first connection after a relink that kept nothing, counts as its own. A goal already sent stays sent.',
		onText: (slot) => `The goal of ${code(slot)} now counts only titles it earned itself.`,
		offText: (slot) => `The goal of ${code(slot)} counts every finished title again, collected ones too.`,
	}),
	spec({
		name: 'waiting',
		aliases: ['waitingfor'],
		label: 'Waiting-on marks',
		short: 'Marks your open titles that hold other players\' key items, in private replies only.',
		help: 'With this on, the bot asks the room which of this slot\'s locations hold another player\'s key item, once a seed and again each time the bot is started, and keeps the answer in memory only. Your private `/apmedia list` marks the open titles holding them, and your private `/apmedia status` adds them up in one line: how many key items and for whom, never which item. `!ap next` never uses it.',
		onText: (slot) => `Waiting-on marks are on for ${code(slot)}: they show in your private list and status once the room answers.`,
		offText: (slot) => `Waiting-on marks are off for ${code(slot)}.`,
	}),
	spec({
		name: 'playlists',
		aliases: ['playlist', 'plexplaylists'],
		label: 'Plex playlists',
		short: 'Plex playlists of your open titles, kept up to date (the bot owner\'s own slot only).',
		help: 'Two playlists in your Plex account, named after this slot with Watch and Listen at the end, that hold the titles open on your list and catch up with it 3 minutes after it changes. Only for the bot owner\'s own slot on the server owner\'s Plex account.',
		onText: (slot) => `Plex playlists are on for ${code(slot)}: ${code(`${slot} Watch`)} and ${code(`${slot} Listen`)} follow its open titles in your Plex account, each once it has something in it.`,
		offText: (slot) => `Plex playlists are off for ${code(slot)}: the bot deletes the ones it made that still carry their names.`,
		// The game checks them in this order, for an on only: an off is never refused for a need.
		needs: { ownerAccount: true, ownerToken: true },
		gate: {
			ownerAccount: 'Plex playlists are only for the bot owner\'s own slot on the server owner\'s Plex account (account 1).',
			ownerToken: 'Plex playlists need `homeOwnerToken` in config/plex.js.',
		},
	}),
	spec({
		name: 'deathlink',
		aliases: ['death', 'dl'],
		label: 'DeathLink',
		short: 'Stopping a movie, episode or song of your list early sends a death; a death from the room makes the bot leave voice and stops what you play.',
		help: 'Stopping a movie or episode before its end, and not picking it up again within the grace (10 minutes unless the YAML set another), sends a death to the room\'s DeathLink games. So does a song of an album or playlist part you have open and not finished that someone skips or stops in the bot\'s voice channel while you listen there, or the bot being disconnected from that channel, unless the song was paused at the time or 85% of it had played. The bot\'s own skips, a song that fails, the end of the queue and audiobooks never send one, nor does a title paused when it ends, and you send at most one every 5 minutes. A death from the room makes the bot leave the voice channel you listen in, its queue cleared (an audiobook there stops with its place kept), and reaches your Plex stream of a title on your list: with `stops` on it stops, with only `control` on it pauses and stays paused. After one does, the deaths of the next 10 minutes pass you by.',
		onText: (slot) => `DeathLink is on for ${code(slot)}.`,
		offText: (slot) => `DeathLink is off for ${code(slot)}.`,
		warn: (index, cfg) => {
			const c = cfg || {};
			return sentences([
				c.apMediaTraps === false ? 'Traps are off on this server, so a death from the room stops nothing for now.' : null,
				c.apMediaTraps !== false && c.apMediaVoiceTraps === false ? 'Voice traps are off on this server, so a death from the room leaves the bot\'s voice alone for now.' : null,
				c.apMediaVoiceCredit === false ? 'The bot\'s voice counts for nothing on this server, so a song skipped there sends no death.' : null,
			]);
		},
		seed: (index) => {
			const links = seedLinks(index);
			return links ? links.deathLink === true : undefined;
		},
	}),
	spec({
		name: 'traplink',
		aliases: ['tl'],
		label: 'TrapLink',
		short: 'Your traps go out to TrapLink games, and theirs come in as Plex Media traps.',
		help: 'Your traps also go out to the room\'s TrapLink games, and theirs come in as Plex Media traps, at most one every 5 minutes: a freeze trap comes in as Buffering, which holds the checks of your next credit for 15 minutes (up to an hour as more arrive), and the others as traps that act on what you play, three waiting at once. Rights Expired never comes in.',
		onText: (slot) => `TrapLink is on for ${code(slot)}.`,
		offText: (slot) => `TrapLink is off for ${code(slot)}.`,
		warn: (index, cfg) => {
			const c = cfg || {};
			if (c.apMediaTraps === false) return 'Traps are off on this server, so no trap goes out or comes in for now.';
			if (c.apMediaVoiceTraps === false) return 'Voice traps are off on this server, so only Buffering and Rights Expired go out, and only a freeze trap comes in, as Buffering, for now.';
			return null;
		},
		seed: (index) => {
			const links = seedLinks(index);
			return links ? links.trapLink === true : undefined;
		},
	}),
	spec({
		name: 'control',
		aliases: ['plexcontrol'],
		label: 'Plex control',
		short: 'Traps may pause your Plex player or move it back.',
		help: 'On Plex HTPC, Plex for Roku, Plex for Xbox and the LG and Samsung TV apps on the server\'s network, Commercial Break and Intermission pause your Plex player while it plays a title on your list, Rewind goes back 5 minutes and Shuffle Mode jumps back to a random earlier point. Other Plex apps take no remote control, so those traps act on the bot\'s voice and audiobooks instead. A title on your list playing on your Plex account counts as yours.',
		onText: (slot) => `Plex control is on for ${code(slot)}.`,
		offText: (slot) => `Plex control is off for ${code(slot)}.`,
		warn: (index, cfg) => {
			const c = cfg || {};
			return sentences([
				c.apMediaPlexControl === false ? 'The owner has it off for this server (`apMediaPlexControl`), so nothing reaches your Plex player for now.' : null,
				c.apMediaVoiceTraps === false ? 'Voice traps are off on this server, so no trap reaches your Plex player for now.' : null,
			]);
		},
		seed: (index, binding) => {
			const links = seedLinks(index);
			return links && binding && binding.owner === true ? links.plexControl !== 'off' : undefined;
		},
		needs: { ownerToken: true },
		gate: { ownerToken: 'Plex control needs `homeOwnerToken` in config/plex.js.' },
	}),
	spec({
		name: 'stops',
		aliases: ['plexstops'],
		label: 'Plex stops',
		short: 'Rights Expired and DeathLink deaths may stop your Plex stream.',
		help: 'Rights Expired stops your Plex stream of the title it takes, and a DeathLink death stops your Plex stream of a title on your list, on most Plex apps (Plexamp and the Android apps may not take it); the reason shows on the screen. A title on your list playing on your Plex account counts as yours.',
		onText: (slot) => `Plex stops are on for ${code(slot)}.`,
		offText: (slot) => `Plex stops are off for ${code(slot)}.`,
		seed: (index, binding) => {
			const links = seedLinks(index);
			return links && binding && binding.owner === true ? links.plexControl === 'also_stop' : undefined;
		},
		needs: { ownerToken: true },
		gate: { ownerToken: 'Plex control needs `homeOwnerToken` in config/plex.js.' },
	}),
]);

/** The switch a typed name or alias names, or null. */
function switchNamed(text) {
	const word = switchWord(text);
	if (!word) return null;
	return SWITCHES.find((s) => s.name === word || s.aliases.includes(word)) || null;
}

/** Every switch's name, in list order. */
function names() {
	return SWITCHES.map((s) => s.name);
}

/**
 * A switch's value for one slot. stored is the slot's switches ({name: boolean}) or the stored
 * boolean itself: an explicit setting wins, then the seed's own value when the index is known and
 * gives one, then off.
 * @param {object} [binding] the slot's binding as the game hands it, with `owner` true for the bot
 *   owner's own: Plex control and Plex stops take the seed's value only then
 */
function effective(spec, stored, index, binding = null) {
	const set = typeof stored === 'boolean' ? stored
		: stored && typeof stored === 'object' ? stored[spec.name] : undefined;
	if (typeof set === 'boolean') return { on: set, from: 'switch' };
	if (index && typeof index === 'object' && typeof spec.seed === 'function') {
		const seeded = spec.seed(index, binding);
		if (typeof seeded === 'boolean') return { on: seeded, from: 'seed' };
	}
	return { on: false, from: 'default' };
}

module.exports = { SWITCHES, ON_OFF_WORDS, switchWord, switchNamed, onOffOf, names, effective };
