// commands/archipelago.js
//
// Front end for the Archipelago room monitor. The bot joins a multiworld as a read-only
// tracker client and relays the server log into the channel the watch was created in.

const fs = require('fs');
const path = require('path');
const { EmbedBuilder, escapeMarkdown } = require('discord.js');

const config = require('../config/config.js');
const logger = require('../helpers/logger.js');
const monitor = require('../helpers/archipelagoMonitor.js');
const claims = require('../helpers/archipelagoClaims.js');
const goals = require('../helpers/archipelagoGoals.js');
const leaderboard = require('../helpers/leaderboard.js');
const nextPages = require('../helpers/archipelagoNextButtons.js');
const nextPrefs = require('../helpers/archipelagoNextPrefs.js');
const apLogic = require('../helpers/archipelagoLogic.js');
const apTrackerHide = require('../helpers/archipelagoTrackerHide.js');

const BOT_ROOT = path.join(__dirname, '..');

const WATCH_ID_HELP = 'Watch ID — leave empty if there is only one room';

// Owned by archipelagoClaims, so the modes, their descriptions and the slash choices below are
// all one list.
const PING_HELP = claims.PING_HELP;

// Why a slot's `!ap next` fell back to sphere 1, in words for the channel. The detail behind each
// (paths on the host, the worker's own error) goes to the bot log instead of a public reply.
const LOGIC_UNAVAILABLE = {
    disabled: 'it is switched off',
    'no-seed': 'the room has not said which seed it is yet',
    'no-install': 'there is no Archipelago install here',
    'not-generated-here': 'this seed was not generated here',
    'no-python': 'the Python it needs is not installed',
    failed: 'it could not be loaded; the bot log says why',
    'rebuild-failed': 'the seed could not be rebuilt; the bot log says why',
    stopped: 'it was stopped while loading; ask again',
    unverified: 'the rebuild did not match this slot'
};

// Why `!ap trackerhide` has no list written. The placements come off the seed's multidata through
// the same install and Python as the logic worker, so the reasons are mostly the ones above, said
// about the seed rather than about a question asked.
const TRACKER_UNAVAILABLE = {
    ...LOGIC_UNAVAILABLE,
    disabled: 'no Archipelago install is set in /config',
    failed: 'the seed\'s placements could not be read; the bot log says why',
    unrecorded: 'the bot could not save its record of the list',
    'no-placements': 'the seed has no placements for this slot'
};
// The ones trying again cannot fix.
const TRACKER_FINAL = new Set(['not-generated-here', 'no-placements']);

// Slot names come from players' own YAML, so they reach a reply as text nobody here wrote.
//
// Wrapping them in an inline code span is the containment: Discord applies no markdown inside
// one, so nothing needs escaping. Running escapeMarkdown first was actively wrong, because the
// backslashes it inserts are not escapes inside a span, they are literal characters — a slot
// named `Zack_Word` rendered as `Zack\_Word`, and underscores are everywhere in slot names. The
// only character that matters is the backtick, which would close the span early.
const slotLabel = (name) => `\`${String(name || '').replace(/`/g, "'")}\``;

function duplicateText(twin, prefix) {
    const head = `\uD83E\uDDE9 Watch #${twin.id}`;
    const as = `(as ${slotLabel(twin.slot)})`;
    const twice = 'A second watch would post every line twice.';
    if (twin.status === 'connected') {
        return `${head} already relays this room here ${as}, so a second one would post every line twice.`;
    }
    if (twin.status === 'paused') {
        const why = twin.detail ? ` (\`${twin.detail}\`)` : '';
        const other = twin.managed
            ? '`/config` \u2192 Archipelago changes the slot it watches as.'
            : `\`${prefix}ap unwatch ${twin.id}\` comes first to watch it as another slot.`;
        return `${head} follows this room here ${as}, paused since the server refused it${why}: \`${prefix}ap retry ${twin.id}\` reconnects it once that is fixed, and ${other} ${twice}`;
    }
    return `${head} follows this room here ${as} and is reconnecting by itself: \`${prefix}ap retry ${twin.id}\` tries again now. ${twice}`;
}

// Item and location names are shown as text instead. escapeMarkdown alone leaves a masked link
// [text](url) working, and the Plex Media world names its own after titles a player can write
// into their YAML.
const escapeName = (name) => monitor.escapeText(name);
const NOTE = '\u{1F6A7}';
const noteOf = (r, name) => (r && r.notes && r.notes[name] ? ` ${NOTE} ${escapeName(r.notes[name])}` : '');

const CATEGORY_HELP = {
    items: 'item sends (and cheated items)',
    hints: 'hints',
    chat: 'player and server chat',
    joins: 'joins, parts and tag changes',
    goals: 'goals, releases and collects',
    deaths: 'DeathLink deaths (reconnects to add the tag)',
    misc: 'countdowns, tutorials, command output'
};

function truthy(word) {
    return ['on', 'true', 'yes', 'y', '1', 'enable', 'enabled'].includes(String(word || '').toLowerCase());
}

function falsy(word) {
    return ['off', 'false', 'no', 'n', '0', 'disable', 'disabled'].includes(String(word || '').toLowerCase());
}

function statusIcon(status) {
    if (status === 'connected') return '🟢';
    if (status === 'paused' || status === 'stopped') return '🔴';
    if (status === 'connecting') return '🟡';
    return '🟠';
}

function isOwner(msg) {
    if (!config.ownerId) return true;
    return msg.author && msg.author.id === config.ownerId;
}

const epochSeconds = (value) => {
    const ms = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

const hiddenNote = (hidden, joiner) => (hidden ? `${joiner} ${hidden} hidden by this watch's filters` : '');

/**
 * The `**Catch-up:**` line of `!ap list` / `!ap status`.
 * @param {Object} catchup listWatches()'s `catchup` entry
 * @returns {string}
 */
function describeCatchupStatus(catchup) {
    if (!catchup || !catchup.available) return 'not available (host:port has no tracker)';
    const off = config.archipelagoCatchup === false ? ' · automatic runs record without posting' : '';
    if (catchup.failingSince) {
        // Server and network error text, which can run to a whole HTML page, inside an embed
        // field that is capped at 1,024 characters for all eight lines together.
        const error = String(catchup.lastError || 'unknown error').slice(0, 100);
        return `failing since <t:${epochSeconds(catchup.failingSince)}:R> (${escapeMarkdown(error)})${off}`;
    }
    if (catchup.lastRunAt) {
        return `last run <t:${epochSeconds(catchup.lastRunAt)}:R>, ${catchup.lastPosted || 0} posted${off}`;
    }
    return `waiting for its first run${off}`;
}

/**
 * The reply to `!ap catchup` once monitor.catchUp has settled.
 * @param {Object} result what monitor.catchUp resolved with
 * @param {number} id the watch id asked about
 * @returns {string}
 */
function describeCatchupResult(result, id) {
    const prefix = config.commandPrefix;
    if (!result) return '❌ The catch-up stopped without an answer; the bot log has the error.';

    if (result.ok) {
        if (result.baseline) {
            return '📜 First look at this room: recorded where it stands. Anything missed from now on will be posted.';
        }
        if (result.silent) {
            return `📜 Automatic catch-up is switched off (\`archipelagoCatchup\`), so ${result.missed} missed line(s) ` +
                'were recorded without being posted.';
        }
        // Read inside the settle window after a reconnect, so the answer may not be complete yet.
        const settling = result.settlingUntil
            ? ` The tracker can run about two minutes behind the room; another check runs at <t:${Math.ceil(result.settlingUntil / 1000)}:T>.`
            : '';
        const skipped = result.skipped
            ? ` ${result.skipped} line(s) Discord refused three times were skipped; the bot log lists them.`
            : '';
        if (!result.missed) {
            const since = epochSeconds(result.gapSince);
            return `✅ Nothing missed${since !== null && result.gapSince ? ` since <t:${since}:f>` : ''}` +
                `${hiddenNote(result.hidden, ';')}.${skipped}${settling}`;
        }
        if (result.posted >= result.missed) {
            return `📜 Posted ${result.posted} missed line(s) to <#${result.channelId}>${hiddenNote(result.hidden, ',')}.` +
                `${skipped}${settling}`;
        }
        return `📜 Posted ${result.posted} of ${result.missed} missed line(s) to <#${result.channelId}>` +
            `${hiddenNote(result.hidden, ',')}. The rest did not go through, and an automatic catch-up retries them, ` +
            `first in ${Math.round(monitor.catchupTiming.retryMs / 1000)} seconds and less often while the channel ` +
            `keeps refusing.${skipped}${settling}`;
    }

    switch (result.reason) {
        case 'no-watch':
            return `No watch with ID ${id}.`;
        case 'not-a-room':
            return '📜 Catch-up reads the room\'s web tracker, which only a watch made from a room URL has; ' +
                'a host:port watch cannot catch up.';
        case 'not-connected':
            return `📜 Watch #${id} is not connected; a catch-up runs by itself about two minutes after it reconnects ` +
                `(\`${prefix}ap retry ${id}\` reconnects a paused one).`;
        case 'no-seed':
            return '📜 The room has not sent its seed name yet, so there is no record to compare with. Try again in a few seconds.';
        case 'loading':
            return '📜 The room is still sending its goals and hints after connecting. Try again in a few seconds.';
        case 'settling':
            return `⏳ This watch connected moments ago; its first catch-up waits until <t:${Math.ceil(result.at / 1000)}:T> ` +
                'so the tracker has caught up.';
        case 'restarted':
            return monitor.getWatch(id)
                ? `🔄 Watch #${id} restarted partway through, after ${result.posted || 0} line(s) posted. ` +
                  'The catch-up that follows its reconnect posts the rest.'
                : `🗑️ Watch #${id} was removed partway through, after ${result.posted || 0} line(s) posted.`;
        case 'failed':
            return `❌ The catch-up could not finish: ` +
                `${escapeMarkdown(String(result.detail || 'unknown error').replace(/[.\s]+$/, ''))}.`;
        default:
            return `❌ The catch-up could not finish (${escapeMarkdown(String(result.reason))}).`;
    }
}

function buildListEmbed(entries) {
    const embed = new EmbedBuilder()
        .setColor('#2F3136')
        .setTitle('🧩 Archipelago room watches');

    if (entries.length === 0) {
        const gaps = monitor.configGaps();
        return embed.setDescription(
            `No rooms are being watched.\n\n` +
            (config.archipelagoEnabled && gaps.length > 0
                ? `\`/config\` → **Archipelago** still needs ${gaps.join(', ')}.\n`
                : '') +
            `Or add a room here with \`${config.commandPrefix}ap watch <room url> <slot name>\`.`
        );
    }

    for (const entry of entries) {
        const { watch } = entry;
        const filters = Object.entries(watch.filters || {})
            .filter(([, on]) => on)
            .map(([group]) => group)
            .join(', ') || 'none';

        embed.addFields({
            name: `${statusIcon(entry.status)} #${watch.id} — ${watch.label}${watch.managed ? ' (from /config)' : ''}`,
            value: [
                `**Slot:** ${slotLabel(watch.slot)}${watch.password ? ' (password set)' : ''}`,
                `**Room:** ${monitor.describeTarget(watch.target)}`,
                `**Address:** ${entry.address || '—'}`,
                `**Channel:** <#${watch.channelId}>`,
                `**State:** ${entry.status}${entry.detail ? ` (${entry.detail})` : ''}`,
                `**Relayed:** ${entry.lineCount} line(s)`,
                `**Catch-up:** ${describeCatchupStatus(entry.catchup)}`,
                `**Showing:** ${filters}${watch.progressionOnly ? ' · progression items only' : ''}`,
                `**Extras:** ${watch.color !== false ? 'colour' : 'no colour'} · ${watch.markers !== false ? 'markers' : 'no markers'} · ` +
                    (watch.skipGoaled !== false
                        ? `hiding items to ${entry.finished || 0} finished slot(s)`
                        : 'showing items to finished slots')
            ].join('\n')
        });
    }

    return embed;
}

module.exports = {
    name: 'ap',
    aliases: ['archipelago'],
    command: {
        usage: '!ap [watch/list/status/unwatch/filter/progression/password/retry/catchup]',
        description: 'Watch an Archipelago multiworld and relay its log into this channel.',
        // The command log records every invocation's arguments before dispatch, and commandLog's
        // own redaction only knows the static secrets in config/. A room password is typed at
        // runtime, so without this it landed in data/logs/commands-*.jsonl in clear text — and
        // day-files are now kept forever, which turned a 14-day exposure into a permanent one.
        // `!ap password` deletes the Discord message carrying the secret; this is the same care
        // applied to the copy that goes to disk.
        //
        // Token order differs between the two forms: prefix gives `password <id> <secret>`, the
        // slash builder gives `password <secret> <id>`. Keeping the subcommand and any bare
        // integer covers both without depending on which is which, and `clear` is not a secret.
        redactArgs(args) {
            const words = String(args || '').trim().split(/\s+/);
            // Lowercased to match how the dispatcher reads it (`action` at the top of process()).
            // Comparing case-sensitively meant `!ap PASSWORD 3 hunter2` ran as the password
            // command and was logged in full, which is the whole thing this exists to prevent.
            if ((words[0] || '').toLowerCase() !== 'password') return args;
            return words
                .map((word, i) => {
                    if (i === 0 || /^\d+$/.test(word) || word.toLowerCase() === 'clear') return word;
                    return '[redacted]';
                })
                .join(' ');
        },
        slash: {
            description: 'Watch an Archipelago room and relay its log here',
            subcommands: [
                { name: 'watch', description: 'Start relaying a multiworld log into this channel', options: [
                    { name: 'room', type: 'STRING', required: true, description: 'Room URL, or host:port of the server' },
                    { name: 'slot', type: 'STRING', required: true, description: 'An existing slot name to observe from' },
                    { name: 'label', type: 'STRING', required: false, description: 'Name to show in status output' },
                    { name: 'password', type: 'STRING', required: false, sensitive: true, description: 'Room password — visible in channel; prefer !ap password' }
                ] },
                // `id` is optional throughout and trails the required options, because Discord
                // rejects a payload where a required option follows an optional one. Leaving it
                // out picks the only watch there is, which is the normal case.
                { name: 'list', description: 'Show every room being watched', options: [] },
                { name: 'status', description: 'Show detail for one watch', options: [
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'unwatch', description: 'Stop watching a room', options: [
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'filter', description: 'Turn one category of log line on or off', options: [
                    { name: 'category', type: 'STRING', required: true, description: 'Which lines to toggle', choices: [
                        { name: 'items', value: 'items' },
                        { name: 'hints', value: 'hints' },
                        { name: 'chat', value: 'chat' },
                        { name: 'joins', value: 'joins' },
                        { name: 'goals', value: 'goals' },
                        { name: 'deaths', value: 'deaths' },
                        { name: 'misc', value: 'misc' }
                    ] },
                    { name: 'enabled', type: 'BOOLEAN', required: true, description: 'Show these lines?' },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'progression', description: 'Relay only progression item sends', options: [
                    { name: 'enabled', type: 'BOOLEAN', required: true, description: 'Progression items only?' },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'skipgoaled', description: 'Hide items sent to slots that already finished', options: [
                    { name: 'enabled', type: 'BOOLEAN', required: true, description: 'Hide them?' },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'infer', description: 'Also treat a 100%-checked slot as finished', options: [
                    { name: 'enabled', type: 'BOOLEAN', required: true, description: 'Read the room tracker for completion?' },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'color', description: 'Colour item names by class (desktop and web only)', options: [
                    { name: 'enabled', type: 'BOOLEAN', required: true, description: 'Use colour?' },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'markers', description: 'Mark item names by class (works on mobile)', options: [
                    { name: 'enabled', type: 'BOOLEAN', required: true, description: 'Use markers?' },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'claim', description: 'Get pinged when a slot receives something', options: [
                    { name: 'slot', type: 'STRING', required: true, description: 'The slot name you play' },
                    { name: 'user', type: 'USER', required: false, description: 'Claim on someone else\'s behalf (owner only)' },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'unclaim', description: 'Stop being pinged for a slot', options: [
                    { name: 'slot', type: 'STRING', required: true, description: 'The slot name to release' },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'claims', description: 'Show who has claimed which slots', options: [
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'next', description: 'Unchecked locations in logic for your claimed slots', options: [
                    { name: 'slot', type: 'STRING', required: false, description: 'One of your claimed slots (defaults to all of them)' },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'nexthide', description: 'Have your /ap next leave out checks whose items go to slots that goaled or released', options: [
                    { name: 'enabled', type: 'BOOLEAN', required: false, description: 'Leave them out? Empty shows what yours is set to' }
                ] },
                { name: 'hints', description: 'Outstanding hints nobody has collected yet', options: [
                    { name: 'slot', type: 'STRING', required: false, description: 'Only hints involving this slot' },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'hintpings', description: 'Be told when someone wants an item out of your world', options: [
                    { name: 'slot', type: 'STRING', required: true, description: 'A slot you have claimed' },
                    { name: 'mode', type: 'STRING', required: true, description: 'How to be told, if at all',
                        choices: claims.HINT_PING_MODES.map(mode => ({ name: mode, value: mode })) },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'trackerhide', description: 'Have your Divinity tracker hide checks whose items only go to finished slots', options: [
                    { name: 'slot', type: 'STRING', required: true, description: 'A Divinity Original Sin 2 slot you have claimed' },
                    { name: 'enabled', type: 'BOOLEAN', required: false, description: 'Keep the list? Empty shows what the slot has' },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'pings', description: 'Choose how much a claimed slot pings you', options: [
                    { name: 'slot', type: 'STRING', required: true, description: 'A slot you have claimed' },
                    { name: 'mode', type: 'STRING', required: true, description: 'How much to ping',
                        choices: claims.PING_MODES.map(mode => ({ name: mode, value: mode })) },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'goals', description: 'How many multiworlds someone has goaled', options: [
                    { name: 'user', type: 'USER', required: false, description: 'Whose tally (defaults to yours)' }
                ] },
                { name: 'leaderboard', description: 'Who has goaled the most', options: [] },
                { name: 'password', description: 'Set or clear a room password', options: [
                    { name: 'password', type: 'STRING', required: false, sensitive: true, description: 'Leave empty to clear' },
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'retry', description: 'Reconnect a paused watch', options: [
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] },
                { name: 'catchup', description: 'Post what the room log missed while the bot was down, from the room tracker', options: [
                    { name: 'id', type: 'INTEGER', required: false, description: WATCH_ID_HELP }
                ] }
            ]
        },
        process: async function(...args) {
            let msg = null;
            const commandArgs = [];
            for (const arg of args) {
                if (arg && typeof arg === 'object' && (arg.channel || arg.author)) msg = arg;
                else if (typeof arg === 'string') commandArgs.push(arg);
            }
            if (!msg) return logger.error('Critical Error: Could not locate the Discord message object!');

            const prefix = config.commandPrefix;
            const raw = commandArgs.join(' ').trim();
            const words = raw.split(/\s+/).filter(Boolean);
            const action = (words[0] || '').toLowerCase();
            const rest = raw.slice(words[0] ? words[0].length : 0).trim();

            // Slash invocations carry typed options; reading them directly avoids trying to
            // re-split a slot name that legitimately contains spaces out of a flat string.
            const interaction = msg.interaction || null;
            const opt = (name) => {
                if (!interaction || !interaction.options) return null;
                const found = interaction.options.get(name);
                return found && found.value !== undefined && found.value !== null ? found.value : null;
            };

            // Nothing this command says should ping anybody, so every reply goes through here
            // rather than each site remembering. Replies quote slot names, player names and
            // server error text, all written by somebody else: `!ap unclaim <@&role>` had the bot
            // echo that role mention live, and the participant role it creates is mentionable, so
            // any user could make the bot ping every Archipelago player at will.
            //
            // It also never rejects. Handlers `return say(...)` without awaiting, so a rejected
            // send would escape the try/catch below rather than being reported: a reply over
            // Discord's 2000-character limit produced no message and no error at all.
            const say = async (payload) => {
                try {
                    return await msg.channel.send(
                        typeof payload === 'string'
                            ? { content: payload, allowedMentions: { parse: [] } }
                            : { ...payload, allowedMentions: { parse: [] } }
                    );
                } catch (err) {
                    logger.warn(`!ap could not reply in ${msg.channel.id}:`, err.message || err);
                    return null;
                }
            };
            // Same rule for the connect flow, which edits its own status message with the room
            // address and whatever error text the server sent back.
            //
            // `message` is whatever say() returned, which is null when the first send failed, so
            // this falls back to saying it fresh rather than dereferencing that. It swallows on
            // the same terms as say() too: handlers `return editQuietly(...)` without awaiting, so
            // a rejection here would escape the try/catch below exactly as one from send did.
            const editQuietly = async (message, content) => {
                if (!message) return say(content);
                try {
                    return await message.edit({ content, allowedMentions: { parse: [] } });
                } catch (err) {
                    logger.warn(`!ap could not edit its status message in ${msg.channel.id}:`, err.message || err);
                    return say(content);
                }
            };

            if (!config.archipelagoEnabled) {
                return say(
                    '🧩 The Archipelago monitor is switched off.\n' +
                    'Set `archipelagoEnabled: true` in `config/config.js` and restart the bot to use it.'
                );
            }

            if (!action || action === 'help' || action === 'menu' || action === '?') {
                const helpLines = [
                    '🧩 **Archipelago room monitor**',
                    '*Relays a multiworld\'s server log into the channel you set it up in.*',
                    '',
                    `\`[id]\` is optional while only one room is being watched. \`${prefix}ap list\` shows the IDs when there are more.`,
                    '',
                    `\`${prefix}ap watch <room url|host:port> <slot name>\` — start watching. The slot name is any real slot in the multiworld; the bot attaches as a read-only tracker and never receives items.`,
                    `\`${prefix}ap list\` — every watch and its state.`,
                    `\`${prefix}ap status <id>\` — detail for one watch.`,
                    `\`${prefix}ap unwatch <id>\` — stop and forget a watch.`,
                    `\`${prefix}ap filter <id> <${Object.keys(CATEGORY_HELP).join('|')}> <on|off>\` — pick which lines get relayed.`,
                    `\`${prefix}ap progression <id> <on|off>\` — item sends only when they're progression.`,
                    `\`${prefix}ap skipgoaled <id> <on|off>\` — hide items sent to slots that already finished.`,
                    `\`${prefix}ap infer <id> <on|off>\` — also treat a 100%-checked slot as finished (reads the room tracker).`,
                    `\`${prefix}ap color <id> <on|off>\` — colour item names (desktop and web only).`,
                    `\`${prefix}ap markers <id> <on|off>\` — mark items 🟪 progression, 🟦 useful, 🟥 trap. Works everywhere, mobile included.`,
                    `\`${prefix}ap claim [id] <slot name>\` — tell the bot that slot is yours; it pings you when progression reaches it. Anyone can claim their own.`,
                    `\`${prefix}ap unclaim [id] <slot name>\` — give the slot back.`,
                    `\`${prefix}ap claims [id]\` — who has claimed what.`,
                    `\`${prefix}ap pings [id] <slot name> <${claims.PING_MODES.join('|')}>\` — how much a claimed slot pings you.`,
                    `\`${prefix}ap next [id] [slot]\` — the unchecked locations in logic for your claimed slots, all of them unless you name one.`,
                    `\`${prefix}ap nexthide [on|off]\` — have your own \`${prefix}ap next\` leave out checks whose items go to slots that have goaled or released. Off until you turn it on.`,
                    `\`${prefix}ap hints [id] [slot]\` — hints nobody has collected yet, priority ones first.`,
                    `\`${prefix}ap hintpings [id] <slot name> <${claims.HINT_PING_MODES.join('|')}>\` — be told when someone wants an item out of your world. Starts off.`,
                    `\`${prefix}ap trackerhide [id] <slot name> [on|off]\` — for a Divinity Original Sin 2 slot you have claimed, keep a list in the room of its checks whose items only go to slots that have goaled or released, so the DOS2 PopTracker pack hides them. Anyone in the room can read the list. Off until you turn it on; with neither word, it says what the slot has.`,
                    `\`${prefix}ap goals [@user]\` — multiworlds goaled. Releases don't count.`,
                    `\`${prefix}ap leaderboard\` — who has goaled the most.`,
                    `\`${prefix}ap password <id> [password]\` — set or clear the room password (the command message is deleted).`,
                    `\`${prefix}ap retry <id>\` — reconnect a watch the server refused.`,
                    `\`${prefix}ap catchup [id]\` — post the item sends, goals and hints missed while the bot was down, rebuilt from the room tracker. Chat, joins and deaths cannot be rebuilt. Runs by itself after every reconnect; room URL watches only.`
                ];
                // The list reached 1,927 characters before catchup joined it, and a send over
                // Discord's 2,000 is rejected outright, so the reply is split on line boundaries.
                const helpChunks = [];
                for (const line of helpLines) {
                    const last = helpChunks[helpChunks.length - 1];
                    if (last !== undefined && last.length + 1 + line.length <= 1900) {
                        helpChunks[helpChunks.length - 1] = `${last}\n${line}`;
                    } else {
                        helpChunks.push(line);
                    }
                }
                let sentHelp = null;
                for (const chunk of helpChunks) sentHelp = await say(chunk);
                return sentHelp;
            }

            // `next` answers only for the caller's own claims, so opening it shows nobody anything
            // about a world that is not theirs.
            const readOnly = ['list', 'status', 'claims', 'goals', 'leaderboard', 'next', 'hints'].includes(action);
            // Claims and their ping settings are what players manage for themselves. Gating them
            // behind the owner would mean the owner hand-registering everyone in a 29-slot async.
            // Acting on someone else's claim is still owner-only, checked per action below.
            const selfService = ['claim', 'unclaim', 'pings', 'hintpings', 'nexthide', 'trackerhide'].includes(action);
            if (!readOnly && !selfService && !isOwner(msg)) {
                return say('🔒 Only the bot owner can change Archipelago watches.');
            }

            // A watch id is noise when there is only one room, so it can be left out and the one
            // watch is assumed. In the prefix form that makes the first word ambiguous:
            // `!ap claim 0 ZackWord` gives an id and `!ap claim ZackWord` does not.
            //
            // A leading integer is ALWAYS taken as the id, whether or not a watch currently holds
            // it. Deciding that on whether the id exists looks friendlier and is not: a stale id
            // then reads as the next argument instead, which silently retargets the only watch.
            // `!ap unwatch 999` deleted the one live room, `!ap password 7 hunter2` stored the
            // password "7 hunter2", and `!ap progression 0 on` read the 0 as "off" and inverted
            // the setting. Answering "no watch with ID 7" is recoverable; none of those were.
            //
            // The cost is that a slot literally named "12345" needs the explicit form,
            // `!ap claim <id> 12345`, which is a trade worth making in this direction.
            const watchIds = () => monitor.listWatches().map(entry => entry.watch.id);
            const idToken = interaction || !/^\d+$/.test(String(words[1] || '')) ? null : words[1];
            const hasExplicitId = interaction ? opt('id') !== null : idToken !== null;
            // Where the arguments after the id start, so the rest of the parsing does not have to
            // care whether one was given.
            const argBase = hasExplicitId ? 2 : 1;
            const idFrom = () => {
                if (hasExplicitId) {
                    const value = opt('id');
                    return Number(value !== null ? value : idToken);
                }
                const ids = watchIds();
                return ids.length === 1 ? ids[0] : null;
            };
            // Every watch is named with the slot it watches as, so the reply alone is enough to
            // choose: a player who has never seen `!ap list` guesses an id otherwise.
            const badId = () => {
                const entries = monitor.listWatches();
                if (entries.length === 0) {
                    return say(`No rooms are being watched yet. \`${prefix}ap watch <room url> <slot name>\` starts one.`);
                }
                const how = interaction
                    ? 'Give it as the `id` option.'
                    : `It goes right after \`${action}\`: \`${prefix}ap ${action} <id> …\`.`;
                const head = 'More than one room is being watched, so I need the ID: ';
                // Discord refuses a send over 2,000 characters, and a label can be long.
                const shown = [];
                let size = head.length + how.length + 80;
                for (const { watch } of entries) {
                    const choice = `#${watch.id} ${escapeName(String(watch.label || ''))} (as ${slotLabel(watch.slot)})`;
                    if (size + choice.length + 2 > 1900) break;
                    shown.push(choice);
                    size += choice.length + 2;
                }
                const more = entries.length - shown.length;
                const tail = more ? `, and ${more} more (\`${prefix}ap list\` shows every watch)` : '';
                return say(`${head}${shown.join(', ')}${tail}. ${how}`);
            };

            try {
                if (action === 'watch') {
                    const target = opt('room') || (rest.split(/\s+/)[0] || '');
                    const slot = opt('slot') || rest.slice(target.length).trim();
                    const label = opt('label') || null;
                    const password = opt('password') || null;

                    if (!target || !slot) {
                        return say(`Usage: \`${prefix}ap watch <room url|host:port> <slot name>\``);
                    }

                    const twin = monitor.findWatchFor(target, msg.channel.id);
                    if (twin) return say(duplicateText(twin, prefix));

                    const status = await say(`🧩 Connecting to \`${target}\` as ${slotLabel(slot)}…`);
                    let watch, outcome, detail;
                    try {
                        ({ watch, outcome, detail } = await monitor.addWatch({
                            target,
                            slot,
                            label,
                            password,
                            channelId: msg.channel.id,
                            guildId: msg.guild ? msg.guild.id : null,
                            addedBy: msg.author ? msg.author.id : null
                        }));
                    } catch (err) {
                        return editQuietly(status, `❌ ${err.message}`);
                    }

                    if (outcome === 'connected') {
                        const watches = monitor.listWatches();
                        const mine = watches.find(entry => entry.watch.id === watch.id);
                        const seed = mine && mine.seedName;
                        const same = seed && watches.find(entry => entry.watch.id !== watch.id
                            && String(entry.watch.channelId) === String(msg.channel.id) && entry.seedName === seed);
                        const warning = same
                            ? `\n\u26A0\uFE0F Watch #${same.watch.id} in this channel follows the same multiworld, so every line now posts twice: \`${prefix}ap unwatch ${watch.id}\` removes this new one.`
                            : '';
                        return editQuietly(status, 
                            `🟢 **Watch #${watch.id}** — connected to \`${detail}\` as ${slotLabel(watch.slot)}.\n` +
                            `The room log will appear here. \`${prefix}ap filter ${watch.id} items off\` if it gets noisy.` + warning
                        );
                    }
                    if (outcome === 'refused') {
                        const hint = /InvalidSlot/i.test(detail)
                            ? `\nThat slot name isn't in this multiworld — it has to match a real player slot exactly.`
                            : /InvalidPassword/i.test(detail)
                                ? `\nThe room wants a password: \`${prefix}ap password ${watch.id} <password>\`.`
                                : '';
                        return editQuietly(status, `🔴 **Watch #${watch.id}** — the server refused the connection (\`${detail}\`).${hint}`);
                    }
                    return editQuietly(status, 
                        `🟡 **Watch #${watch.id}** — saved, but no connection yet${detail ? ` (${detail})` : ''}.\n` +
                        `I'll keep retrying in the background; \`${prefix}ap status ${watch.id}\` to check.`
                    );
                }

                if (action === 'list') {
                    return say({ embeds: [buildListEmbed(monitor.listWatches())] });
                }

                if (action === 'status') {
                    const id = idFrom();
                    if (id === null) return badId();
                    const entries = monitor.listWatches().filter(e => e.watch.id === id);
                    if (entries.length === 0) return say(`No watch with ID ${id}.`);
                    return say({ embeds: [buildListEmbed(entries)] });
                }

                if (action === 'unwatch') {
                    const id = idFrom();
                    if (id === null) return badId();
                    const removed = monitor.removeWatch(id);
                    if (!removed) return say(`No watch with ID ${id}.`);
                    const alsoDropped = removed.releasedClaims
                        ? ` ${removed.releasedClaims} slot claim(s) dropped with it.`
                        : '';
                    // The watch was not connected, so its `!ap trackerhide` lists could not be cleared.
                    const listsLeft = removed.trackerKeysLeft
                        ? `\n⚠️ It was not connected, so the ${removed.trackerKeysLeft === 1 ? 'tracker list it kept stays' : `${removed.trackerKeysLeft} tracker lists it kept stay`} ` +
                          'in the room until a watch of this room connects and clears it.'
                        : '';
                    return say(`🗑️ Stopped watching **${removed.label}** (#${removed.id}).${alsoDropped}${listsLeft}`);
                }

                if (action === 'retry') {
                    const id = idFrom();
                    if (id === null) return badId();
                    const state = monitor.restartWatch(id);
                    if (!state) return say(`No watch with ID ${id}.`);
                    return say(`🔄 Reconnecting **${state.watch.label}** (#${id})…`);
                }

                if (action === 'catchup') {
                    const id = idFrom();
                    if (id === null) return badId();
                    const watch = monitor.getWatch(id);
                    if (!watch) return say(`No watch with ID ${id}.`);

                    let status = await say('📜 Checking the room tracker…');
                    // A 1,000-location release is about 50 messages and a minute of sending, so
                    // the reply says what is coming as soon as the diff is known rather than
                    // sitting on "Checking" until the last chunk lands.
                    let planEdit = null;
                    const result = await monitor.catchUp(id, {
                        manual: true,
                        onPlan: ({ missed, hidden }) => {
                            if (!missed) return;
                            planEdit = editQuietly(status,
                                `📜 Posting ${missed} missed line(s) to <#${watch.channelId}>${hiddenNote(hidden, ',')}.`);
                        }
                    });
                    // Awaited before the final edit so the two cannot land out of order. When the
                    // first reply failed, editQuietly sent a fresh message, and that becomes the
                    // one to edit rather than sending a third.
                    if (planEdit) {
                        const edited = await planEdit;
                        if (!status && edited) status = edited;
                    }
                    return editQuietly(status, describeCatchupResult(result, id));
                }

                if (action === 'filter') {
                    const id = idFrom();
                    if (id === null) return badId();
                    const group = String(opt('category') || words[argBase] || '').toLowerCase();
                    const rawToggle = opt('enabled');
                    const toggle = rawToggle !== null ? !!rawToggle
                        : truthy(words[argBase + 1]) ? true
                        : falsy(words[argBase + 1]) ? false
                        : null;

                    if (!monitor.FILTER_GROUPS.includes(group) || toggle === null) {
                        return say(
                            `Usage: \`${prefix}ap filter <id> <${monitor.FILTER_GROUPS.join('|')}> <on|off>\`\n` +
                            Object.entries(CATEGORY_HELP).map(([k, v]) => `• \`${k}\` — ${v}`).join('\n')
                        );
                    }

                    const state = monitor.setFilter(id, group, toggle);
                    if (!state) return say(`No watch with ID ${id}.`);
                    const note = group === 'deaths' ? ' Reconnecting so the DeathLink tag takes effect.' : '';
                    return say(`✅ **${state.watch.label}** (#${id}) — \`${group}\` ${toggle ? 'on' : 'off'}.${note}`);
                }

                // progression / skipgoaled / color all read "<id> <on|off>" the same way.
                const TOGGLES = {
                    progression: {
                        apply: monitor.setProgressionOnly,
                        on: 'only progression item sends will be relayed',
                        off: 'all item sends will be relayed'
                    },
                    skipgoaled: {
                        apply: monitor.setSkipGoaled,
                        on: 'items sent to slots that already finished are hidden',
                        off: 'items sent to finished slots are shown again'
                    },
                    infer: {
                        apply: monitor.setInferFinished,
                        on: 'slots with every location checked also count as finished (read from the room tracker)',
                        off: 'only goaled and released slots count as finished'
                    },
                    color: {
                        apply: monitor.setColor,
                        on: 'items are coloured by class (desktop and web only)',
                        off: 'the log is posted without colour'
                    },
                    markers: {
                        apply: monitor.setMarkers,
                        on: 'progression, useful and trap items are marked with a coloured square (works on mobile)',
                        off: 'items are posted without markers'
                    }
                };

                if (TOGGLES[action]) {
                    const id = idFrom();
                    if (id === null) return badId();
                    const rawToggle = opt('enabled');
                    const toggle = rawToggle !== null ? !!rawToggle
                        : truthy(words[argBase]) ? true
                        : falsy(words[argBase]) ? false
                        : null;
                    if (toggle === null) return say(`Usage: \`${prefix}ap ${action} [id] <on|off>\``);

                    const state = TOGGLES[action].apply(id, toggle);
                    if (!state) return say(`No watch with ID ${id}.`);
                    return say(
                        `✅ **${state.watch.label}** (#${id}) — ${toggle ? TOGGLES[action].on : TOGGLES[action].off}.`
                    );
                }

                // --- slot claims -------------------------------------------------------

                const callerId = msg.author ? msg.author.id : null;
                // Slot names legitimately contain spaces, so the prefix form takes everything
                // after the id as the name — minus any mention, which is a separate argument.
                const slotArg = (from, to) => {
                    const fromSlash = opt('slot');
                    if (fromSlash) return String(fromSlash).trim();
                    return words.slice(from, to).join(' ').replace(/<@!?\d+>/g, ' ').replace(/\s+/g, ' ').trim();
                };
                const mentionedUser = () => {
                    const fromSlash = opt('user');
                    if (fromSlash) return String(fromSlash);
                    // `mentions.users` is built from the API's mentions array, which includes the
                    // author of a replied-to message whenever the reply ping is left on — its
                    // default. So `!ap claim <slot>` sent as a reply to somebody claimed the slot
                    // for THEM, with no `<@id>` anywhere in the text. `parsedUsers` is the set
                    // discord.js parses out of the message content, which is the question being
                    // asked here. The fallback covers the slash adapter's mentions proxy and the
                    // test fakes, neither of which has the getter.
                    const mentions = msg.mentions;
                    const users = (mentions && mentions.parsedUsers) || (mentions && mentions.users);
                    const first = users && typeof users.first === 'function' ? users.first() : null;
                    return first ? first.id : null;
                };
                // Any reply naming a user echoes an <@id>; none of them should actually ping.

                if (action === 'claim') {
                    const id = idFrom();
                    if (id === null) return badId();
                    const slot = slotArg(argBase);
                    if (!slot) return say(`Usage: \`${prefix}ap claim [id] <slot name>\``);

                    const onBehalf = mentionedUser();
                    if (onBehalf && onBehalf !== callerId && !isOwner(msg)) {
                        return say('🔒 Only the bot owner can claim a slot for someone else.');
                    }
                    const userId = onBehalf || callerId;
                    if (!userId) return say('I could not work out who to claim that for.');

                    // Claiming is open to everyone, so it needs the ownership check that unclaim
                    // and pings carry: without it any player could take a slot somebody else was
                    // already on, silently stopping their pings and inheriting its goals.
                    const existing = monitor.listClaims(id);
                    if (existing === null) return say(`No watch with ID ${id}.`);
                    const heldBy = existing.find(c => claims.sameSlot(c.slot, slot));
                    if (heldBy && heldBy.userId !== userId && !isOwner(msg)) {
                        return say(
                            `🔒 ${slotLabel(heldBy.slot)} is already claimed by <@${heldBy.userId}>. ` +
                            `They can release it with \`${prefix}ap unclaim ${id} ${heldBy.slot}\`, or the bot owner can reassign it.`
                        );
                    }

                    const result = monitor.claimSlot(id, slot, userId);
                    if (!result) return say(`No watch with ID ${id}.`);

                    const { claim, verified } = result;
                    return say(
                        `✅ ${userId === callerId ? 'You are' : `<@${userId}> is`} now on ${slotLabel(claim.slot)} — ` +
                        `pinging for ${PING_HELP[claim.pings]}.` +
                        (verified ? '' : `\n⚠️ I haven't read the room yet, so I couldn't check that name against it.`) +
                        `\nChange that with \`${prefix}ap pings ${id} ${claim.slot} <${claims.PING_MODES.join('|')}>\`.`
                    );
                }

                if (action === 'unclaim' || action === 'pings') {
                    const id = idFrom();
                    if (id === null) return badId();

                    // The ping mode is a closed vocabulary, so it comes off the end of the line
                    // and whatever is left in front of it is the slot name.
                    const slashMode = opt('mode');
                    const tail = String(words[words.length - 1] || '').toLowerCase();
                    const mode = action !== 'pings' ? null
                        : slashMode ? String(slashMode)
                        : claims.PING_MODES.includes(tail) ? tail
                        : null;
                    const slot = action === 'pings' && !slashMode ? slotArg(argBase, -1) : slotArg(argBase);

                    if (!slot || (action === 'pings' && !mode)) {
                        return say(action === 'pings'
                            ? `Usage: \`${prefix}ap pings [id] <slot name> <${claims.PING_MODES.join('|')}>\`\n` +
                              Object.entries(PING_HELP).map(([k, v]) => `• \`${k}\` — ${v}`).join('\n')
                            : `Usage: \`${prefix}ap unclaim [id] <slot name>\``);
                    }

                    const list = monitor.listClaims(id);
                    if (list === null) return say(`No watch with ID ${id}.`);
                    const held = list.find(c => claims.sameSlot(c.slot, slot));
                    if (!held) return say(`Nobody has claimed ${slotLabel(slot)} on watch #${id}.`);
                    if (held.userId !== callerId && !isOwner(msg)) {
                        return say(`🔒 ${slotLabel(held.slot)} is claimed by <@${held.userId}> — only they or the bot owner can change it.`);
                    }

                    if (action === 'unclaim') {
                        const removed = monitor.releaseSlot(id, slot);
                        return say(`🗑️ ${slotLabel(removed.slot)} released — no more pings for it.`);
                    }
                    const updated = monitor.setClaimPings(id, slot, mode);
                    return say(`✅ ${slotLabel(updated.slot)} — pinging for ${PING_HELP[updated.pings]}.`);
                }

                if (action === 'next') {
                    const id = idFrom();
                    if (id === null) return badId();

                    // Answered only for slots the caller holds. A suggestion is a nudge about
                    // what is in somebody's world, so it goes to the person playing it and to
                    // nobody else, the bot owner included.
                    const mine = (monitor.listClaims(id) || []).filter(c => c.userId === callerId);
                    if (mine.length === 0) {
                        return say(
                            `You have not claimed a slot on watch #${id}. ` +
                            `\`${prefix}ap claim ${id} <slot name>\` takes one, and \`${prefix}ap next\` answers for slots you hold.`
                        );
                    }

                    // No slot named means all of them. Holding several is the normal case in a
                    // big async, and asking which one every time made the command a chore.
                    const named = slotArg(argBase);
                    if (named && !mine.some(c => claims.sameSlot(c.slot, named))) {
                        return say(`${slotLabel(named)} is not yours. \`${prefix}ap next\` only answers for slots you have claimed.`);
                    }
                    const wanted = named ? [named] : mine.map(c => c.slot);

                    const status = await say(named
                        ? `🧭 Working out what is open for ${slotLabel(named)}…`
                        : `🧭 Working out what is open across your ${wanted.length} slot(s)…`);
                    // The first `!ap next` for a seed starts the logic worker, which takes about
                    // half a minute; saying so beats a status line that looks stuck.
                    const onWait = () => (status && status.edit
                        ? status.edit('🧭 Loading this seed\'s logic from the Archipelago install. About half a minute…').catch(() => {})
                        : null);
                    const hideFinished = nextPrefs.hidesFinished(callerId);
                    const outcome = await monitor.suggestNextAll(id, wanted, { onWait, hideFinished });
                    // Text, or a payload with the page buttons. Mentions are off either way, as for say().
                    const reply = (payload) => {
                        const body = typeof payload === 'string'
                            ? { content: payload, allowedMentions: { parse: [] } }
                            : { ...payload, allowedMentions: { parse: [] } };
                        return status && status.edit ? status.edit(body).catch(() => say(body)) : say(body);
                    };

                    if (!outcome.ok) {
                        const noLogic = outcome.logic && LOGIC_UNAVAILABLE[outcome.logic.reason]
                            ? `I cannot use this seed's own logic (${LOGIC_UNAVAILABLE[outcome.logic.reason]}), and I have no sphere data for it either.\n`
                            : 'I have no sphere data for this multiworld.\n';
                        // The command to run, with the real paths in and quoted, so it pastes into
                        // PowerShell as it stands; `<placeholders>` there are a syntax error. Only
                        // for a seed generated here, since only then is there a multidata to read.
                        const seedName = outcome.want ? path.basename(outcome.want, '.json') : '';
                        const apDir = String(config.archipelagoInstallDir || '').trim();
                        // The zip named is one that is there: the install's output, else the bot's
                        // own copy of it.
                        const zip = seedName && apDir && !(outcome.logic && ['not-generated-here', 'no-seed', 'disabled', 'no-install'].includes(outcome.logic.reason))
                            ? [path.join(apDir, 'output', `AP_${seedName}.zip`), apLogic.keptMultidata(seedName)]
                                .find(candidate => fs.existsSync(candidate))
                            : null;
                        const spoiler = outcome.fallback ? path.relative(BOT_ROOT, outcome.fallback) : path.join('data', 'archipelago', 'spoilers', '<seed>.txt');
                        const why = {
                            'no-watch': `No watch with ID ${id}.`,
                            'not-a-room': 'This reads the room\'s tracker, so it only works for a watch made from a room URL.',
                            'no-tracker': 'That room does not link a tracker, so there is nothing to read checks from.',
                            'need-spheres': noLogic + (zip
                                ? 'Sphere 1, which needs nothing, can still be listed. From the bot\'s folder, run:\n'
                                    + `\`python scripts\\extract-spheres.py "${zip}"\``
                                : `Sphere 1, which needs nothing, can still be listed from the seed's spoiler log, saved as \`${spoiler}\` `
                                    + 'in the bot\'s folder. It only covers the placements the seed\'s completion depends on, about a tenth of them.')
                        }[outcome.reason] || `I could not work that out${outcome.detail ? ` (${outcome.detail})` : ''}.`;
                        return reply(`🧭 ${why}`);
                    }

                    // Finished slots are counted off in one line rather than given a block
                    // each. Anyone deep into a big async has more done than running, and a reply
                    // that is mostly "nothing left to check" buries the slots they can act on.
                    const isDone = (r) => !r.ok && r.reason === 'finished';
                    const done = outcome.results.filter(isDone);
                    const live = outcome.results.filter(r => !isDone(r));

                    const describeDone = (r) => (r.how === 'goaled' ? 'goaled'
                        : r.how === 'released' ? 'released'
                        : 'finished');

                    if (live.length === 0) {
                        // Naming one slot and being told it is done is the whole answer; being
                        // told every slot is done is worth saying plainly rather than as a
                        // heading over nothing.
                        return reply(done.length === 1
                            ? `🧭 ${slotLabel(done[0].slot)} has already ${describeDone(done[0])} — nothing left to suggest.`
                            : `🧭 All ${done.length} of your slots are finished — nothing left to suggest.`);
                    }

                    // One slot gets the whole list, a page at a time. Several get a line each with a
                    // few names, so a player holding twenty still gets an answer inside one message.
                    // Earliest sphere first, so the ones the message limit cuts are the furthest along.
                    const many = live.length > 1;
                    const perSlot = many ? 3 : 15;
                    const count = (n) => Number(n).toLocaleString('en-US');
                    const sphereName = (s) => (s === null || s === undefined ? 'sphere unknown' : `sphere ${s}`);
                    // Somebody hinted these and is waiting on what they hold, so they lead, marked.
                    // A hinted location in a later sphere says which.
                    const hintLine = (r, h, soonest) => `⭐ ${escapeName(h.name)}`
                        + (h.sphere !== soonest ? ` · ${sphereName(h.sphere)}` : '')
                        + noteOf(r, h.name);
                    const heading = (s) => `_${sphereName(s).replace(/^s/, 'S')}_`;

                    // Asked about several, a slot with nothing to do is named in the footer rather
                    // than given a block; asked about one, its line is the whole answer.
                    const idle = many ? live.filter(r => r.ok && r.total === 0) : [];
                    const exhausted = many ? live.filter(r => !r.ok && r.reason === 'nothing-left') : [];
                    const listedSlots = live.filter(r => !idle.includes(r) && !exhausted.includes(r));

                    const names = (r, cap) => {
                        const hinted = r.hinted || [];
                        const hintedNames = new Set(hinted.map(h => h.name));
                        const entries = [
                            ...hinted.map(h => hintLine(r, h, r.sphere)),
                            ...r.locations.filter(name => !hintedNames.has(name)).map(name => `• ${escapeName(name)}${noteOf(r, name)}`)
                        ];
                        // "…1 more" takes the line the one name would, so that name is shown.
                        const shown = entries.length === cap + 1 ? cap + 1 : cap;
                        const lines = entries.slice(0, shown);
                        if (entries.length > lines.length) lines.push(`• …${count(entries.length - lines.length)} more`);
                        return lines.length > 0 ? `\n${lines.join('\n')}` : '';
                    };

                    const blockFor = (r, cap) => {
                        const head = `**${r.slot}**`;
                        if (!r.ok) {
                            if (r.reason === 'nothing-left') return `${head} — nothing left to check.`;
                            if (r.reason === 'unknown-slot') return `${head} — not a slot in this multiworld.`;
                            return `${head} — could not work that out.`;
                        }
                        // A spoiler-sourced answer has no `open`: the spoiler knows only the
                        // placements the seed needs, so its count would be the wrong number and a
                        // hint besides.
                        const rest = Number.isFinite(r.open) ? r.open - r.total : 0;
                        if (r.mode === 'sphere1') {
                            if (r.total === 0) {
                                return Number.isFinite(r.open)
                                    ? `${head} — nothing open in sphere 1; ${count(r.open)} further in.`
                                    : `${head} — nothing open in sphere 1 that the spoiler lists.`;
                            }
                            return `${head} — sphere 1 only: ${count(r.total)} open${rest ? ` · ${count(rest)} further in` : ''}${names(r, cap)}`;
                        }
                        if (r.total === 0) return `${head} — nothing in logic yet; ${count(r.open)} still locked.`;
                        const hintedLocked = r.hintedLocked > 0 ? ` · ⭐ ${count(r.hintedLocked)} hinted locked` : '';
                        return `${head} — ${sphereName(r.sphere)}: ${count(r.locations.length)} in logic`
                            + ` · +${count(r.total - r.locations.length)} later · ${count(rest)} locked${hintedLocked}${names(r, cap)}`;
                    };

                    // A one-slot reply walks the whole list: what somebody has hinted, then the
                    // soonest sphere, then each later sphere under its own heading. The header and
                    // the closing counts stay on every page.
                    const pagesFor = (r, room) => {
                        if (!r.ok || r.total === 0) return [blockFor(r, perSlot)];
                        const rest = Number.isFinite(r.open) ? r.open - r.total : 0;
                        const head = r.mode === 'sphere1'
                            ? `**${r.slot}** — sphere 1 only: ${count(r.total)} open${rest ? ` · ${count(rest)} further in` : ''}`
                            : `**${r.slot}** — ${sphereName(r.sphere)}: ${count(r.locations.length)} in logic`;
                        const later = r.mode === 'sphere1' ? [] : (r.later || []);
                        const groups = later.slice(0, 6).map(g => `${sphereName(g.sphere)} (${count(g.count)})`).join(', ')
                            + (later.length > 6 ? ` and ${later.length - 6} more spheres` : '');
                        const tail = [
                            ...(r.mode === 'sphere1' ? [] : [later.length > 0 ? `Also in logic: ${groups}` : 'Nothing later in logic yet']),
                            ...(r.mode !== 'sphere1' && rest > 0 ? [`${count(rest)} still locked`] : []),
                            ...(r.hintedLocked > 0 ? [`⭐ ${count(r.hintedLocked)} hinted still locked`] : [])
                        ];
                        const closing = r.mode === 'sphere1' || later.length > 0 || rest > 0 || r.hintedLocked > 0
                            ? (tail.length > 0 ? `_${tail.join(' · ')}_` : '')
                            : '';
                        const entries = Array.isArray(r.all)
                            ? r.all
                            : r.locations.map(name => ({ name, sphere: r.sphere, hinted: false }));
                        // Room for the header, the closing line and "Page 999 of 999".
                        const space = room - head.length - closing.length - 24;

                        const pages = [];
                        let lines = [];
                        let listed = 0;
                        let used = 0;
                        let current = r.sphere;
                        const linesFor = (entry) => {
                            if (entry.hinted) return [hintLine(r, entry, r.sphere)];
                            const out = entry.sphere !== current ? [heading(entry.sphere)] : [];
                            out.push(`• ${escapeName(entry.name)}${noteOf(r, entry.name)}`);
                            return out;
                        };
                        entries.forEach((entry, index) => {
                            let add = linesFor(entry);
                            let size = add.reduce((n, line) => n + line.length + 1, 0);
                            // A last entry that fits rides on this page rather than opening a page
                            // of its own, as "…1 more" never takes the line the one name would.
                            const lastFits = index === entries.length - 1 && listed === perSlot && used + size <= space;
                            if (listed > 0 && ((listed >= perSlot && !lastFits) || used + size > space)) {
                                pages.push(lines);
                                lines = [];
                                listed = 0;
                                used = 0;
                                current = r.sphere;
                                add = linesFor(entry);
                                size = add.reduce((n, line) => n + line.length + 1, 0);
                            }
                            lines.push(...add);
                            listed += 1;
                            used += size;
                            if (!entry.hinted) current = entry.sphere;
                        });
                        if (lines.length > 0) pages.push(lines);
                        return pages.map((page, i) => [
                            head,
                            ...page,
                            closing,
                            pages.length > 1 ? `_Page ${i + 1} of ${pages.length}_` : ''
                        ].filter(Boolean).join('\n'));
                    };

                    // Counted from the slots actually answered; a slot that is not in the room is
                    // listed, but is not one of "your slots" with anything in logic.
                    const answered = listedSlots.filter(r => r.ok).length;
                    const header = !many
                        ? '🧭 **What is in logic**'
                        : answered > 0
                            ? `🧭 **What is in logic across ${answered} of your slots**`
                            : idle.length === 0 && exhausted.length > 0
                                ? `🧭 **Nothing left to check across your ${live.length} slots**`
                                : `🧭 **Nothing in logic yet across your ${live.length} slots**`;
                    const nameList = (rs) => rs.slice(0, 10).map(r => slotLabel(r.slot)).join(', ')
                        + (rs.length > 10 ? ` and ${rs.length - 10} more` : '');
                    const doneNames = done.length <= 4
                        ? ` (${done.map(r => slotLabel(r.slot)).join(', ')})`
                        : '';
                    const skipped = done.length > 0
                        ? ` ${done.length} finished slot${done.length === 1 ? '' : 's'} skipped${doneNames}.`
                        : '';
                    const idleLogic = idle.filter(r => r.mode === 'logic');
                    const idleFallback = idle.filter(r => r.mode !== 'logic');
                    const idleNote = (idleLogic.length > 0 ? ` ${idleLogic.length} with nothing in logic yet: ${nameList(idleLogic)}.` : '')
                        + (idleFallback.length > 0 ? ` ${idleFallback.length} with nothing open in sphere 1: ${nameList(idleFallback)}.` : '')
                        + (exhausted.length > 0 ? ` ${exhausted.length} with nothing left to check: ${nameList(exhausted)}.` : '');
                    // Sphere 1 alone is only ever a fallback, and the reply says why, since "sphere
                    // 1 only" for a slot with plenty open reads as a bug otherwise.
                    const fallbacks = live.filter(r => r.ok && r.mode === 'sphere1');
                    const fallbackWhy = fallbacks.map(r => LOGIC_UNAVAILABLE[r.why]).find(Boolean);
                    const fallbackNote = fallbacks.length === 0 ? ''
                        : ` Sphere 1 only where the seed's own logic is unavailable${fallbackWhy ? ` (${fallbackWhy})` : ''}: it needs nothing, so it is always in logic.`;
                    const lead = live.some(r => r.ok && r.mode === 'logic')
                        ? 'In logic with the items each slot has received, by the seed\'s own rules; earliest sphere first. '
                        : '';
                    // Only for someone who asked for it (`!ap nexthide`). The count says why a list came
                    // up shorter than the room tracker suggests. An answer from sphere data files, used
                    // when the seed could not be loaded or its worker failed mid-question, cannot see
                    // where items are, and says it left nothing out rather than looking like one that
                    // had nothing to leave out.
                    const leftOut = live.reduce((n, r) => n + (Number.isFinite(r.hidden) ? r.hidden : 0), 0);
                    const couldNotHide = hideFinished && live.some(r => (r.ok || r.reason === 'nothing-left') && !Number.isFinite(r.hidden));
                    const leftOutNote = (leftOut > 0
                        ? ` ${count(leftOut)} left out because their items go to slots that have goaled or released.`
                        : '')
                        + (couldNotHide ? ' Nothing was left out for slots that have finished: that needs this seed loaded from the Archipelago install.' : '');
                    // Said only on a message that shows a ⭐, which a slot cut for length may not.
                    const footerFor = (body) => `_${lead}Nothing here says what is in them.${leftOutNote}`
                        + `${String(body).includes('⭐') ? ' ⭐ marks a location somebody has hinted.' : ''}`
                        + `${String(body).includes(NOTE) ? ` ${NOTE} marks a checkpoint that waits until the gap shown is heard (Timesanity Strict).` : ''}`
                        + `${fallbackNote}${skipped}${idleNote}_`;

                    // 2000 characters is a hard limit and an oversized send is rejected outright.
                    // Measured with both marks' notes, the longest footer.
                    const budget = 1900 - header.length - footerFor('⭐' + NOTE).length;
                    const ordered = monitor.orderBySoonest(listedSlots);
                    const message = (body) => [header, body, footerFor(body)].filter(Boolean).join('\n');
                    if (!many) {
                        const pages = pagesFor(ordered[0], budget).map(message);
                        if (pages.length > 1) {
                            const token = nextPages.register({ userId: callerId, pages });
                            return reply({ content: pages[0], components: [nextPages.row(token, 0, pages.length)] });
                        }
                        return reply(pages[0]);
                    }
                    const kept = [];
                    let used = 0;
                    for (const r of ordered) {
                        const block = blockFor(r, perSlot);
                        if (used + block.length + 2 > budget) break;
                        kept.push(block);
                        used += block.length + 2;
                    }
                    if (kept.length < ordered.length) kept.push(`…and ${ordered.length - kept.length} more slot(s).`);
                    return reply(message(kept.join('\n\n')));
                }

                if (action === 'nexthide') {
                    if (!callerId) return say('I could not work out who that setting is for.');
                    // Yours across every room, so a watch id means nothing here. A leading integer is
                    // still read as one, as everywhere else: '1' and '0' are switch words too, and
                    // `!ap nexthide 1`, typed out of habit, would otherwise turn it on. The switch is
                    // the one word after any id, so a line with anything more says how to use it.
                    const rawToggle = opt('enabled');
                    const given = words.slice(argBase);
                    const word = given.length === 1 ? given[0] : '';
                    const toggle = rawToggle !== null ? !!rawToggle
                        : truthy(word) ? true
                        : falsy(word) ? false
                        : null;
                    const which = 'checks whose items go to slots that have goaled or released';
                    if (toggle === null) {
                        const usage = given.length > 0 && !interaction ? `Usage: \`${prefix}ap nexthide <on|off>\`\n` : '';
                        return say(usage + (nextPrefs.hidesFinished(callerId)
                            ? `🧭 Your \`${prefix}ap next\` leaves out ${which}. \`${prefix}ap nexthide off\` lists them again.`
                            : `🧭 Your \`${prefix}ap next\` lists every check, whoever its item is for. \`${prefix}ap nexthide on\` leaves out ${which}.`));
                    }
                    nextPrefs.setHideFinished(callerId, toggle);
                    // Said once, here: a check it leaves out is one whose item is for somebody who has
                    // finished, which is more than the list otherwise says about any check.
                    return say(toggle
                        ? `✅ Your \`${prefix}ap next\` now leaves out ${which}, and counts them at the end. Only yours changes. ` +
                          'Leaving a check out does tell you its item is for somebody who has finished.'
                        : `✅ Your \`${prefix}ap next\` lists every check again, whoever its item is for.`);
                }

                if (action === 'hintpings') {
                    const id = idFrom();
                    if (id === null) return badId();

                    // Same shape as `pings`: a closed vocabulary at the end of the line, so
                    // whatever sits in front of it is the slot name.
                    const slashMode = opt('mode');
                    const tail = String(words[words.length - 1] || '').toLowerCase();
                    const mode = slashMode ? String(slashMode)
                        : claims.HINT_PING_MODES.includes(tail) ? tail
                        : null;
                    const slot = slashMode ? slotArg(argBase) : slotArg(argBase, -1);

                    if (!slot || !mode) {
                        return say(
                            `Usage: \`${prefix}ap hintpings [id] <slot name> <${claims.HINT_PING_MODES.join('|')}>\`` +
                            `\n` + Object.entries(claims.HINT_PING_HELP).map(([k, v]) => `• \`${k}\` — ${v}`).join('\n') +
                            `\n\nSeparate from \`${prefix}ap pings\`, which is about items arriving for you. ` +
                            `Hint pings fire when somebody wants an item out of **your** world, and start off.`
                        );
                    }

                    const list = monitor.listClaims(id);
                    if (list === null) return say(`No watch with ID ${id}.`);
                    const held = list.find(c => claims.sameSlot(c.slot, slot));
                    if (!held) return say(`Nobody has claimed ${slotLabel(slot)} on watch #${id}.`);
                    if (held.userId !== callerId && !isOwner(msg)) {
                        return say(`🔒 ${slotLabel(held.slot)} is claimed by <@${held.userId}> — only they or the bot owner can change it.`);
                    }

                    const updated = monitor.setClaimHintPings(id, slot, mode);
                    return say(`✅ ${slotLabel(updated.slot)} — hints for your world send ${claims.HINT_PING_HELP[claims.hintPingMode(updated)]}.`);
                }

                if (action === 'trackerhide') {
                    const id = idFrom();
                    if (id === null) return badId();

                    // `on` or `off` comes off the end of the line, as the mode does for `hintpings`,
                    // and the rest is the slot name. Only those two words: slot names have spaces in
                    // them, and the wider switch vocabulary would read `Zack 1` as "turn Zack on". A
                    // line of one word is all slot name, so a slot can be asked about by itself,
                    // and the reply then says what it has.
                    const rawToggle = opt('enabled');
                    const tail = !interaction && words.length > argBase + 1 ? String(words[words.length - 1]).toLowerCase() : '';
                    const toggle = rawToggle !== null ? !!rawToggle
                        : tail === 'on' ? true
                        : tail === 'off' ? false
                        : null;
                    const slot = !interaction && toggle !== null ? slotArg(argBase, -1) : slotArg(argBase);
                    if (!slot) {
                        return say(`Usage: \`${prefix}ap trackerhide [id] <slot name> [on|off]\`. With neither, it says what the slot has.`);
                    }

                    const list = monitor.listClaims(id);
                    if (list === null) return say(`No watch with ID ${id}.`);
                    const held = list.find(c => claims.sameSlot(c.slot, slot));
                    if (!held) {
                        return say(`Nobody has claimed ${slotLabel(slot)} on watch #${id}. \`${prefix}ap claim ${id} <slot name>\` takes one.`);
                    }
                    // Every client in the room can read the list, and it says which of the player's
                    // locations hold items for finished slots, so only the player turns it on. The
                    // owner can still turn it off, or ask how it stands.
                    if (held.userId !== callerId) {
                        if (!isOwner(msg)) {
                            return say(`🔒 ${slotLabel(held.slot)} is claimed by <@${held.userId}> — only they or the bot owner can change it.`);
                        }
                        if (toggle === true) {
                            return say(`🔒 ${slotLabel(held.slot)} is claimed by <@${held.userId}>, and only they can turn this on: the list is theirs to publish.`);
                        }
                    }

                    // Turning it off is always allowed: that is how a list kept for a slot the room
                    // no longer names, or names as something else, goes.
                    const described = monitor.describeSlot(id, held.slot);
                    const read = !!(described && described.known);
                    if (read && toggle !== false) {
                        if (!described.canonical) {
                            return say(`${slotLabel(held.slot)} is not a slot in this multiworld, so there is no list to keep for it.`);
                        }
                        if (monitor.isGroupSlot(id, held.slot)) {
                            return say(`${slotLabel(held.slot)} is an item link, which has no tracker of its own to keep a list for.`);
                        }
                        if (described.game && !apTrackerHide.readsKey(described.game)) {
                            return say(`${slotLabel(held.slot)} plays ${escapeName(described.game)}. Only the Divinity Original Sin 2 tracker pack reads this list.`);
                        }
                    }

                    const label = slotLabel(held.slot);
                    const stop = `\`${prefix}ap trackerhide ${id} ${held.slot} off\` stops it.`;
                    const n = (value) => Number(value).toLocaleString('en-US');
                    const cannot = (problem) => `the bot cannot write the list (${TRACKER_UNAVAILABLE[problem] || 'the bot log says why'}).` +
                        (TRACKER_FINAL.has(problem) ? '' : ' It tries again by itself.');
                    const listed = (w) => `${n(w.listed)} of its ${n(w.total)} checks, for ${n(w.finished)} finished slot${w.finished === 1 ? '' : 's'}`;
                    const status = monitor.trackerHideStatus(id, held.slot);
                    const on = claims.hidesInTracker(held);
                    // One watch keeps each list. Another watch of the same room may be that watch, and
                    // then this one neither turns it on nor clears it.
                    const keptBy = status && status.keptBy !== null && status.keptBy !== undefined ? status.keptBy : null;
                    const elsewhere = keptBy === null ? '' : `Watch #${keptBy} keeps the list for ${label}, not this one. `;
                    if (toggle === true && keptBy !== null) {
                        return say(`🔒 ${elsewhere}\`${prefix}ap trackerhide ${keptBy} ${held.slot} off\` there first, then turn it on here.`);
                    }
                    // Two people holding one slot on two watches of the room: the bot cannot tell
                    // which of them plays it, and the list is the player's to publish.
                    const rival = toggle === true && !on && status && status.rival ? status.rival : null;
                    if (rival) {
                        return say(`🔒 ${label} is also claimed by <@${rival.userId}> on watch #${rival.watchId} of this room, ` +
                            'so the bot cannot tell whose list it is to publish. It keeps none until one of those claims goes.');
                    }
                    if (toggle === null || (toggle === false && !on && keptBy !== null)) {
                        if (!on) {
                            return say(keptBy !== null
                                ? `🗺️ ${elsewhere}\`${prefix}ap trackerhide ${keptBy} ${held.slot}\` says how it stands, and \`${prefix}ap trackerhide ${keptBy} ${held.slot} off\` stops it.`
                                : `🗺️ ${label}: the bot keeps no list for your tracker. \`${prefix}ap trackerhide ${id} ${held.slot} on\` starts one.`);
                        }
                        if (status && status.written) {
                            return say(`🗺️ ${label}: the bot keeps the list for your tracker ` +
                                `(${listed(status.written)}, written <t:${Math.floor(status.written.at / 1000)}:t>). ${stop}`);
                        }
                        if (status && status.problem) return say(`🗺️ ${label}: on, but ${cannot(status.problem)} ${stop}`);
                        return say(`🗺️ ${label}: on. The bot writes the list ${status && status.connected
                            ? 'as soon as the seed\'s placements have been read'
                            : 'once it is connected to the room'}. ${stop}`);
                    }

                    // Waits a few seconds for the first write, so the reply says how it went.
                    const updated = await monitor.setTrackerHide(id, held.slot, toggle, { waitMs: monitor.trackerTiming.replyWaitMs });
                    if (!updated) return say(`Nobody has claimed ${slotLabel(slot)} on watch #${id}.`);
                    const after = monitor.trackerHideStatus(id, held.slot);
                    const connected = !!(after && after.connected);
                    if (!toggle) {
                        if (after && after.keptBy !== null && after.keptBy !== undefined) {
                            return say(`✅ ${label}: this watch no longer keeps a list for it, but watch #${after.keptBy} still does. ` +
                                `\`${prefix}ap trackerhide ${after.keptBy} ${held.slot} off\` stops it there.`);
                        }
                        return say(`✅ ${label}: the bot no longer keeps that list, and clears it from the room` +
                            `${connected ? '' : ' once it is connected again'}. Your tracker shows every check again.`);
                    }
                    if (after && after.problem) return say(`⚠️ ${label}: on, but ${cannot(after.problem)} ${stop}`);
                    const when = after && after.written ? ` It lists ${listed(after.written)} so far.`
                        : connected ? ' The bot writes it as soon as the seed\'s placements have been read.'
                        : ' The bot writes it once it is connected to the room.';
                    return say(`✅ ${label}: the bot now keeps a list in the room of your checks whose items only go to slots ` +
                        `that have goaled or released, and your DOS2 tracker hides them. Anyone connected to the room can read that list.${when}` +
                        (read && described.game ? '' : '\n⚠️ I haven\'t read the room yet, so I couldn\'t check that this slot plays Divinity Original Sin 2.'));
                }

                if (action === 'hints') {
                    const id = idFrom();
                    if (id === null) return badId();
                    const list = monitor.listHints(id);
                    if (list === null) return say(`No watch with ID ${id}.`);
                    if (list.length === 0) {
                        return say(`No outstanding hints on watch #${id}. Everything hinted has been found.`);
                    }

                    // Optional slot filter, which is what anyone actually holding a slot wants.
                    const only = slotArg(argBase);
                    const rows = only
                        ? list.filter(h => claims.sameSlot(h.finder, only) || claims.sameSlot(h.receiver, only))
                        : list;
                    if (only && rows.length === 0) {
                        return say(`No outstanding hints involving ${slotLabel(only)} on watch #${id}.`);
                    }

                    // Priority first: somebody flagged those as the ones that matter.
                    const sorted = [...rows].sort((a, b) =>
                        (b.priority - a.priority) || a.finder.localeCompare(b.finder));

                    const header = only
                        ? `🔎 **Outstanding hints involving ${slotLabel(only)}** (watch #${id})`
                        : `🔎 **${rows.length} outstanding hint(s)** on watch #${id}`;
                    const all = sorted.map(h =>
                        `• ${h.priority ? '⭐ ' : ''}**${escapeName(h.item)}** for ${slotLabel(h.receiver)}` +
                        ` — in ${slotLabel(h.finder)}'s world at ${escapeName(h.where)}`);

                    // Same budgeting as `claims`: 2000 characters is a hard limit and an
                    // oversized send is rejected outright rather than truncated by Discord.
                    const budget = 1900 - header.length;
                    const lines = [];
                    let used = 0;
                    for (const line of all) {
                        if (used + line.length + 1 > budget) break;
                        lines.push(line);
                        used += line.length + 1;
                    }
                    if (lines.length < all.length) lines.push(`…and ${all.length - lines.length} more.`);
                    return say(`${header}\n${lines.join('\n')}`);
                }

                if (action === 'claims') {
                    const id = idFrom();
                    if (id === null) return badId();
                    const list = monitor.listClaims(id);
                    if (list === null) return say(`No watch with ID ${id}.`);
                    if (list.length === 0) {
                        return say(
                            `Nobody has claimed a slot on watch #${id} yet — \`${prefix}ap claim ${id} <slot name>\` takes one.`
                        );
                    }

                    // Fitted to Discord's 2000-character limit rather than to a flat count of 40:
                    // 40 rows of this shape run to roughly 2,070 characters and the send was
                    // rejected outright, so a big room got an error instead of its claim list.
                    const header = `🧩 **Claimed slots on watch #${id}**`;
                    const sorted = [...list].sort((a, b) => a.slot.localeCompare(b.slot));
                    const all = sorted.map(c => `• ${slotLabel(c.slot)} — <@${c.userId}> (${c.pings})`);

                    const budget = 1900 - header.length;
                    const lines = [];
                    let used = 0;
                    for (const line of all) {
                        if (used + line.length + 1 > budget) break;
                        lines.push(line);
                        used += line.length + 1;
                    }
                    if (lines.length < all.length) lines.push(`…and ${all.length - lines.length} more.`);
                    return say(`${header}\n${lines.join('\n')}`);
                }

                if (action === 'goals') {
                    const who = mentionedUser() || callerId;
                    const count = goals.countFor(who);
                    const mine = who === callerId;

                    if (count === 0) {
                        return say(mine
                            ? `You haven't goaled a multiworld yet, or none of the slots you goaled were claimed at the time.`
                            : `<@${who}> has no goals recorded.`);
                    }

                    // Newest first: the recent ones are the ones anybody is asking about.
                    const entries = goals.entriesFor(who)
                        .sort((a, b) => String(b.at).localeCompare(String(a.at)))
                        .slice(0, 15)
                        .map(e => `• ${slotLabel(e.slot || e.key)}`);
                    const more = count > entries.length ? `\n…and ${count - entries.length} more.` : '';

                    return say(
                        `🏁 ${mine ? 'You have' : `<@${who}> has`} goaled **${count}** multiworld${count === 1 ? '' : 's'}.\n` +
                        `${entries.join('\n')}${more}`
                    );
                }

                if (action === 'leaderboard') {
                    const board = goals.leaderboard();
                    if (board.length === 0) {
                        return say('No goals recorded yet. Claim a slot with `' + prefix + 'ap claim` and finish it.');
                    }
                    const lines = leaderboard.renderBoard(
                        board,
                        row => `<@${row.userId}> — **${row.count}**`,
                        { limit: 15 }
                    );
                    return say(`🏁 **Multiworlds goaled**\n${lines.join('\n')}`);
                }

                if (action === 'password') {
                    const typed = interaction ? null : words.slice(argBase).join(' ');
                    const password = opt('password') || typed || null;

                    // The prefix form puts the password in a channel message. Delete it before
                    // anything else can fail and leave it sitting there.
                    if (!interaction && msg.deletable) {
                        try { await msg.delete(); } catch (_) {}
                    }

                    const id = idFrom();
                    if (id === null) return badId();

                    // Clearing has to be asked for in words. Since a leading integer is always
                    // read as the watch id, `!ap password 0` meaning "set it to 0" left nothing
                    // after the id and would otherwise have silently CLEARED the password —
                    // after deleting the only copy of it the user had.
                    if (!interaction && !typed) {
                        return say(
                            `That would clear the password rather than set one. ` +
                            `Use \`${prefix}ap password ${id} clear\` if that is what you meant, ` +
                            `or \`/ap password\` with the field left empty.`
                        );
                    }
                    const clearing = !password || (!interaction && typed.trim().toLowerCase() === 'clear');

                    const state = monitor.setPassword(id, clearing ? null : password);
                    if (!state) return say(`No watch with ID ${id}.`);
                    return say(
                        `🔑 **${state.watch.label}** (#${id}) — password ${clearing ? 'cleared' : 'set'}; reconnecting.`
                    );
                }

                return say(`Unknown sub-command \`${action}\`. Try \`${prefix}ap help\`.`);
            } catch (err) {
                logger.error('!ap failed:', err);
                return say(`❌ ${err.message || 'Something went wrong — check the bot log.'}`);
            }
        }
    }
};
