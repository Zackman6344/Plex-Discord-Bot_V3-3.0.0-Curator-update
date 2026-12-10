// /apmedia status: per slot, how far the list got, the goal, the connection, the useful items and
// snacks on hand, the traps on the slot, the Plex account and how far the last Plex session reached.
// Anyone sees their own slots; the owner anyone's, and every slot when they name none.
//
// The counts line says how many done titles another player's collect checked, and the goal as the
// game counts it. A slot the owner is giving up shows how far that got; with the waiting switch on,
// the slot's own player's slash status (a private reply) adds up what other players wait on in its
// open titles, which the game gives only for the asker it is handed; and a slot with Plex playlists
// says how they stand. A seed with Book Progress (world 0.4.1) has a line for it among the items, and
// the checks banked for a stage are counted apart from those banked for an unlock.

const common = require('./common.js');
const { waitingText } = require('./list.js');

const ICON = Object.freeze({
	connected: '\u{1F7E2}',
	connecting: '\u{1F7E1}',
	waiting: '\u{1F7E1}',
	disconnected: '\u{1F7E0}',
	error: '\u{1F7E0}',
	refused: '\u{1F534}',
	stale: '\u{1F7E1}',
	orphaned: '\u26A0\uFE0F',
	off: '\u26AA',
	stopped: '\u26AA',
});
const STATE_WORD = Object.freeze({ refused: 'Refused', stale: 'Another seed', orphaned: 'Watch gone' });
const LIST_WORDS = Object.freeze({
	watch: { name: 'Watch', open: 'open title', none: 'no movie or episode is open' },
	listen: { name: 'Listen', open: 'open song', none: 'no music is open' },
});

function readInput(ctx) {
	if (common.isSlash(ctx)) {
		const user = common.optUser(ctx, 'user');
		return { slot: String(common.opt(ctx, 'slot') ?? '').trim(), userId: user ? String(user.id) : null };
	}
	const { ids, rest } = common.takeMentions(ctx.rest);
	return { slot: rest, userId: ids[0] || null };
}

function accountText(account) {
	if (!account) return 'none, so only Discord listening counts (the owner links one with `/apmedia account`)';
	if (account.implicit) return 'the server owner (account 1)';
	const name = account.name ? `${common.slot(account.name)} ` : '';
	return account.consent === 'granted'
		? `${name}(account ${account.accountId})`
		: `${name}(account ${account.accountId}), waiting for their consent, so only Discord listening counts for now`;
}

function stamp(ms, style = 't') {
	return `<t:${Math.floor(Number(ms) / 1000)}:${style}>`;
}

// A row from before these fields reads as it did: no goalDone, goalOwn or collectedDone.
function goalText(row) {
	if (row.goalReached) return `goal of ${row.goalCount} reached`;
	if (row.goalOwn) return `goal: finish ${row.goalCount} without collected titles`;
	if (row.goalDone > row.done) return `goal: finish ${row.goalCount} (${row.goalDone} so far)`;
	return `goal: finish ${row.goalCount}`;
}

function countsLine(row) {
	const collect = row.collectedDone > 0 ? `, ${row.collectedDone} of them by another player's collect` : '';
	const start = row.inventoryKnown ? '' : ' (as at the start: the room has not reported its items yet)';
	return `> ${row.done} of ${row.total} done${collect}, ${goalText(row)}. ${row.ready} ready, ${row.locked} locked${start}.`;
}

/** The slot's Plex playlists line, the first case that holds, or null without plexLists. */
function playlistsLine(row) {
	const p = row.plexLists;
	if (!p) return null;
	const head = '> Plex playlists:';
	if (!p.on) {
		return p.held === 'ownerToken'
			? `${head} off, with the ones the bot made still in Plex. Deleting them needs \`homeOwnerToken\` in config/plex.js and a stop and start of the bot.`
			: `${head} off, with the ones the bot made still in Plex. The bot tries to delete them again at its next start, and at once on \`/apmedia switch playlists off\`.`;
	}
	if (p.held === 'ownerAccount') return `${head} on hold, since they are only for the bot owner's own slot on the server owner's Plex account (account 1).`;
	if (p.held === 'ownerToken') return `${head} on hold, since they need \`homeOwnerToken\` in config/plex.js.`;
	if (p.ownCheck) return `${head} Plex did not show the new playlist as the bot's (OWN_CHECK), so the bot makes no other: \`/apmedia switch playlists off\`, then on, tries again.`;
	// The game arms the 3-minute sync again after a failure, until its 3-failures notice posts.
	if (p.error) return `${head} the last update failed (${p.error}); ${p.retrying ? 'the bot tries again within 3 minutes' : 'the next change tries again'}.`;
	const unmade = (list) => !!list && (list.title === null || list.title === undefined);
	if (!p.at || unmade(p.watch) || unmade(p.listen)) return `${head} on, and not made yet: they come with the next update.`;
	const refused = (list) => (p.refused && p.refused[list] > 0 ? p.refused[list] : 0);
	if (!p.watch && !p.listen && !refused('watch') && !refused('listen')) return `${head} nothing is open, so there are none right now.`;
	const watch = p.watch ? `${common.slot(p.watch.title)} (${common.plural(p.watch.count, 'title')})` : null;
	const listen = p.listen ? `${common.slot(p.listen.title)} (${common.plural(p.listen.count, 'song')})` : null;
	const updated = `updated ${stamp(p.at, 'R')}`;
	if (watch && listen) return `${head} ${watch} and ${listen}, ${updated}.`;
	const absent = (list) => {
		const words = LIST_WORDS[list];
		const n = refused(list);
		let why = words.none;
		if (n === 1) why = `Plex does not hold the ${common.plural(n, words.open)}`;
		else if (n > 1) why = `Plex holds none of the ${common.plural(n, words.open)}`;
		return `${why}, so there is no ${common.slot(`${row.slot} ${words.name}`)} right now.`;
	};
	const upper = (text) => text.charAt(0).toUpperCase() + text.slice(1);
	if (watch) return `${head} ${watch}, ${updated}. ${upper(absent('listen'))}`;
	if (listen) return `${head} ${listen}, ${updated}. ${upper(absent('watch'))}`;
	return `${head} ${absent('watch')} ${upper(absent('listen'))}`;
}

/** The useful items on hand, the snacks and the Snack Bar's terms, and every trap on the slot now. */
function itemLines(row) {
	const lines = [];
	const bp = row.bookProgress;
	if (bp) {
		// A Book Progress past the last (from /send) opens nothing; its arrival line said so.
		const where = bp.open >= bp.stages ? 'audiobooks open to the end' : `audiobooks open to stage ${bp.open} of ${bp.stages}`;
		lines.push(`> \u{1F4D6} Book Progress: ${Math.min(bp.have, bp.copies)} of ${bp.copies} received; ${where}.`);
	}
	const ff = row.fastForwards || {};
	const rc = row.remoteControls || {};
	if (ff.available) lines.push(`> Fast Forwards: ${ff.available} to spend with \`/apmedia ff\`.`);
	if (rc.available) lines.push(`> Remote Controls: ${rc.available} on hand, each one blocking the next trap or ending the one on you.`);
	// A seed made with snack_bar_trades 0 has a Snack Bar that sells nothing.
	if (row.snackBar && row.snackBar.trades > 0 && row.snacks) {
		const bar = row.snackBar;
		lines.push(`> Snacks: ${row.snacks.held}. The Snack Bar takes ${common.plural(bar.price, 'snack')} a trade, ${common.plural(bar.tradesLeft, 'trade')} left (\`/apmedia snackbar\`).`);
	}
	const holds = row.holds || {};
	if (holds.buffering) lines.push(`> \u23F3 Buffering: ${common.plural(holds.buffering.held, 'check')} held until ${stamp(holds.buffering.until)}.`);
	else if (holds.bufferingNextMs) lines.push(`> \u23F3 Buffering starts with the slot's next check and holds its checks for ${Math.round(holds.bufferingNextMs / 60000)} minutes.`);
	for (const x of holds.expired || []) {
		lines.push(`> \u26D4 Rights expired until ${stamp(x.until)}: ${common.bold(x.title)}${x.held ? `, ${common.plural(x.held, 'check')} held` : ''}.`);
	}
	if (row.effect) lines.push(`> \u{1F3AC} ${row.effect.name} until ${row.effect.until === null ? 'its commercial has played' : stamp(row.effect.until)}.`);
	if (row.slowMotion) lines.push(`> \u{1F422} Slow Motion until ${stamp(row.slowMotion.until)}.`);
	if (row.armed && row.armed.length) {
		const byTrap = row.armedListeningByTrap || row.armed.map(() => !!row.armedListening);
		const now = [];
		const later = [];
		row.armed.forEach((trap, i) => (byTrap[i] ? now : later).push(`${trap.name} from ${common.slot(trap.from)}`));
		// The words of each trap's own waiting line: a trap that can reach its player now waits for the bot, not for a listen.
		if (now.length) lines.push(`> \u{1F3AC} Waiting to hit as soon as the bot can: ${now.join(', ')}.`);
		if (later.length) lines.push(`> \u{1F3AC} Waiting for a listen through the bot: ${later.join(', ')}.`);
	}
	return lines;
}

function block(row, { showUser }) {
	const icon = ICON[row.connection] || '\u26AA';
	const who = showUser ? ` for <@${row.userId}>` : '';
	const title = `${icon} ${common.slot(row.slot)} on watch #${row.watchId}${who}: ${row.connection}`;
	const lines = [];
	if (row.state !== 'active' && row.stateDetail && row.stateDetail.fix) {
		lines.push(`> ${STATE_WORD[row.state] || row.state}: ${row.stateDetail.fix}`);
	}
	if (row.total === null || row.total === undefined) {
		lines.push('> Its list is not known yet: it has not connected to the room.');
	} else {
		lines.push(countsLine(row));
	}
	if (row.leave) {
		const l = row.leave;
		lines.push(`> \u{1F6AA} Started leaving ${stamp(l.since, 'R')}: ${common.plural(l.titles, 'title')} (${common.plural(l.checks, 'check')}) sent by the bot.`);
	}
	if (row.waiting && row.waiting.items > 0) {
		lines.push(`> \u{1F511} Other players wait on ${row.waiting.titles} of your open titles: ${waitingText(row.waiting)}.`);
	}
	if (row.heldBack > 0) {
		const one = row.heldBack === 1;
		lines.push(`> \u{1F6A7} ${one ? '1 title has' : `${row.heldBack} titles have`} checkpoints held back by a gap: \`/apmedia progress\` lists ${one ? 'it' : 'them'}.`);
	}
	if (row.pending || row.banked) {
		const parts = [];
		const staged = Number(row.staged) || 0;
		const unlock = row.banked - staged;
		if (row.pending) parts.push(`${common.plural(row.pending, 'check')} waiting to send`);
		if (unlock > 0) parts.push(`${common.plural(unlock, 'check')} banked until their titles unlock`);
		if (staged > 0) parts.push(`${unlock > 0 ? staged : common.plural(staged, 'check')} waiting for Book Progress`);
		lines.push(`> ${parts.join(', ')}.`);
	}
	const tickets = row.wildTickets || {};
	if (tickets.available) lines.push(`> Wild Tickets: ${tickets.available} to spend with \`/apmedia redeem\`.`);
	lines.push(...itemLines(row));
	lines.push(`> Plex account: ${accountText(row.account)}.`);
	const lists = playlistsLine(row);
	if (lists) lines.push(lists);
	if (row.lastSession) {
		const s = row.lastSession;
		const what = s.title ? common.bold(s.title) : 'a title that is not on the list';
		lines.push(`> Last Plex session: ${what}, ${s.note ? `reached ${s.note}` : `reached ${s.percent}%`}.`);
	}
	if (row.lastCredit && row.lastCredit.title) {
		const at = Number(row.lastCredit.at);
		lines.push(`> Last credit: ${common.bold(row.lastCredit.title)}${Number.isFinite(at) && at > 0 ? ` <t:${Math.floor(at / 1000)}:R>` : ''}.`);
	}
	const switchesOn = Array.isArray(row.switches) ? row.switches.filter((s) => s.on) : [];
	if (switchesOn.length) lines.push(`> Switches on: ${switchesOn.map((s) => `${s.label}${s.from === 'seed' ? ' (from the YAML)' : ''}`).join(', ')}.`);
	if (row.announce === false) lines.push('> Announcements: off.');
	return { title, rows: lines };
}

async function run(ctx) {
	const input = readInput(ctx);
	const owner = common.isOwner(ctx.userId);
	let target = owner ? undefined : ctx.userId;
	if (input.userId && input.userId !== ctx.userId) {
		const gate = common.ownerOnly(ctx, 'see someone else\'s slots');
		if (gate) return ctx.say(gate);
		target = input.userId;
	} else if (input.userId) {
		target = ctx.userId;
	}
	if (input.slot) {
		const r = common.slotFor(ctx, input.slot, { others: true });
		if (!r.ok) return ctx.say(r.message);
		target = r.key;
	}
	const res = ctx.game.status(target, { waitingFor: common.isSlash(ctx) ? ctx.userId : null });
	const head = [res.message];
	if (!res.bindings.length) {
		head.push('Once a seed with your list is up, `/apmedia link <slot>` links your slot and claims it for you.');
		return ctx.say(head.join('\n'));
	}
	const blocks = res.bindings.map((row) => block(row, { showUser: owner && row.userId !== ctx.userId }));
	return common.sendPages(ctx, common.paginate(head, blocks));
}

module.exports = { names: ['status'], run, block, itemLines };
