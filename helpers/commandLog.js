// helpers/commandLog.js
//
// A structured record of what the bot was asked to do and what it said back.
//
// The console logger tells you what the bot was thinking; this tells you what actually happened:
// who ran what, with which arguments, by which route (prefix / slash / button), how long it took,
// whether it threw, and every message the bot posted in response. That is the difference between
// "a command failed yesterday" and being able to read the exact invocation back.
//
// Format is JSON Lines, one event per line, in daily files under data/logs/. Plain text so it can
// be grepped, and one-object-per-line so a half-written final line (bot killed mid-append) costs
// one event rather than the whole file.
//
// Events:
//   {t, type: 'invoke',  id, path, command, args, user, userId, channel, channelId, guildId}
//   {t, type: 'outcome', id, ok, ms, error}
//   {t, type: 'output',  id, kind, channelId, content, embeds, components}

const fs = require('fs');
const path = require('path');

const DIR = process.env.PLEXBOT_LOG_DIR || path.join(__dirname, '..', 'data', 'logs');
// Day-files are kept indefinitely. Set PLEXBOT_LOG_RETENTION_DAYS to a positive number to delete
// anything older than that; unset, 0 or unparseable keeps everything. The parse and the prune
// itself live in logPrune.js, shared with logger.js, so one setting really does cover both sinks
// rather than two copies that happen to agree.
const logPrune = require('./logPrune.js');
const logSecrets = require('./logSecrets.js');
const RETENTION_DAYS = logPrune.retentionDays();
const COMMAND_LOG = /^commands-(\d{4}-\d{2}-\d{2})\.jsonl$/;
// How far back a read goes when the caller does not say. Kept separate from retention: files are
// now kept forever, and `npm run logs` reading every day since install would only get slower.
// Pass `{ days: 0 }` to read the lot.
const DEFAULT_READ_DAYS = 14;
const MAX_CONTENT = 400;
const MAX_EMBED_TEXT = 200;
const MAX_ARGS = 300;

let counter = 0;

function scrub(text, max, { keepLines = false } = {}) {
    if (text === null || text === undefined) return null;
    let out = logSecrets.redact(text);
    // Stack traces stay line-shaped because that's how they're read; everything else collapses
    // to one line so a multi-line embed can't sprawl across the log.
    out = keepLines ? out.replace(/[ \t]+/g, ' ').trim() : out.replace(/\s+/g, ' ').trim();
    return out.length > max ? out.slice(0, max - 1) + '…' : out;
}

function fileForToday() {
    return path.join(DIR, `commands-${new Date().toISOString().slice(0, 10)}.jsonl`);
}

/** Drop day-files older than the retention window. Cheap, and only once an hour. */
function prune() {
    logPrune.pruneDayFiles(DIR, COMMAND_LOG, 'command-log');
}

// Under the test runner, only write when a test has pointed PLEXBOT_LOG_DIR somewhere of its own.
// That keeps this module's own tests working while making it impossible for some *other* test to
// scribble into the real log by accident.
const underTest = !!process.env.NODE_TEST_CONTEXT;
const enabled = process.env.PLEXBOT_COMMAND_LOG !== '0' && (!underTest || !!process.env.PLEXBOT_LOG_DIR);

function write(event) {
    if (!enabled) return;
    try {
        fs.mkdirSync(DIR, { recursive: true });
        fs.appendFileSync(fileForToday(), JSON.stringify({ t: new Date().toISOString(), ...event }) + '\n');
        prune();
    } catch (_) {
        // Logging must never take the bot down, and reporting a logging failure through the
        // logger risks a loop. Swallow it; `npm run logs` showing nothing is the symptom.
    }
}

// A slash command whose option was picked from autocomplete arrives with only the chosen value
// (a book id), so a wrong pick could not be told from a typo afterwards. Autocomplete notes the
// text typed so far here, in memory only, and the next slash invocation of that command by that
// user carries the latest note in its args. One log line per keystroke would bury everything else.
const TYPED_TTL_MS = 2 * 60 * 1000;
const TYPED_MAX = 100;
const TYPED_KEEP = 500;
const typed = new Map();

/**
 * @param {{ userId: string, command: string, sub?: string|null, text: string }} note `sub`, when
 *   given, must be the first word of the invocation's args for the note to be attached
 */
function noteTyped({ userId, command, sub = null, text } = {}) {
    if (!userId || !command) return;
    const now = Date.now();
    for (const [k, v] of typed) if (now - v.at > TYPED_TTL_MS) typed.delete(k);
    const value = String(text || '').trim().slice(0, TYPED_MAX);
    const k = `${userId}::${command}`;
    typed.delete(k);
    if (!value) return;
    if (typed.size >= TYPED_KEEP) typed.delete(typed.keys().next().value);
    typed.set(k, { text: value, sub: sub ? String(sub) : null, at: now });
}

function withTyped(info) {
    if (info.path !== 'slash' || !info.userId || !info.command) return info.args;
    const k = `${info.userId}::${info.command}`;
    const note = typed.get(k);
    typed.delete(k);
    if (!note || Date.now() - note.at > TYPED_TTL_MS) return info.args;
    const args = info.args === null || info.args === undefined ? '' : String(info.args);
    if (note.sub && args.split(' ')[0] !== note.sub) return info.args;
    if (args.toLowerCase().includes(note.text.toLowerCase())) return info.args;
    return `${args} [typed "${note.text}"]`.trim();
}

/**
 * Record that a command was invoked. The returned id ties the outcome and any output back to it.
 *
 * @param {Object} info
 * @param {string} info.path - 'prefix' | 'slash' | 'button' | 'select' | 'autocomplete'
 * @returns {string} invocation id
 */
function startInvocation(info = {}) {
    const id = `${Date.now().toString(36)}-${(counter++).toString(36)}`;
    write({
        type: 'invoke',
        id,
        path: info.path || 'unknown',
        command: info.command || null,
        args: scrub(withTyped(info), MAX_ARGS),
        user: scrub(info.user, 80),
        userId: info.userId || null,
        channel: scrub(info.channel, 80),
        channelId: info.channelId || null,
        guildId: info.guildId || null
    });
    return id;
}

/**
 * @param {boolean} awaited - whether the handler's own promise was waited on. Many commands
 *   start async work and return immediately; recording that distinction stops the log claiming
 *   a 1ms success for a command that is still running (or about to fail).
 */
function finishInvocation(id, { ok = true, ms = null, error = null, awaited = true } = {}) {
    write({
        type: 'outcome',
        id,
        ok: !!ok,
        awaited: !!awaited,
        ms: typeof ms === 'number' ? Math.round(ms) : null,
        error: error ? scrub(error.stack || error.message || String(error), 900, { keepLines: true }) : null
    });
}

// A payload carrying one of these component ids holds a page of a copyrighted book (the
// read-along, helpers/readAlongCard.js), sent privately to one person. The renderer guarantees
// every such payload carries the row, so the check is by id, not by guessing at the text.
const PRIVATE_TEXT_PREFIXES = ['bookpage:'];
const PRIVATE_TEXT = '[book text not logged]';

// A Plex Media list row's waiting-on mark, and the status line that adds them up, say which of a
// slot's locations hold another player's key item, which the bot asked the room and keeps in
// memory only. The owner allowed that peek only in the slot's own player's private replies, and the
// day files keep a slash command's first reply and every page turn with no end date, so a line that
// shows a mark never reaches them. The notes that only say the marks will come, the !ap password
// line and the playlist PIN prompts carry the key without the words and are kept.
const WAITING_TEXT = '[waiting-on marks not logged]';
const WAITING_KEY = '\u{1F511}';
const WAITING_WORDS = ' key item';

function plain(x) {
    return x && typeof x.toJSON === 'function' ? x.toJSON() : x;
}

/** The text with each line that shows a waiting-on mark replaced by WAITING_TEXT. */
function withoutMarks(text) {
    if (typeof text !== 'string' || !text.includes(WAITING_KEY)) return text;
    return text.split('\n').map((line) => (line.includes(WAITING_KEY) && line.includes(WAITING_WORDS) ? WAITING_TEXT : line)).join('\n');
}

/**
 * True when any component id in the payload names private text. Reads raw JSON rows and the
 * discord.js classes alike (Message.components from the messageCreate path, builders).
 */
function carriesPrivateText(payload) {
    if (!payload || typeof payload !== 'object') return false;
    for (const rawRow of payload.components || []) {
        const row = plain(rawRow) || {};
        for (const raw of row.components || (row.data && row.data.components) || []) {
            const c = raw || {};
            const id = String(c.custom_id || c.customId || (c.data && c.data.custom_id) || '');
            if (PRIVATE_TEXT_PREFIXES.some((p) => id.startsWith(p))) return true;
        }
    }
    return false;
}

/** The parts of a sent Message the log keeps; shared with app/music.js's output recorder. */
function payloadOfMessage(message) {
    return { content: message.content, embeds: message.embeds, components: message.components };
}

/** Summarise a Discord message payload down to what's worth keeping. */
function summarise(payload) {
    if (payload === null || payload === undefined) return { content: null, embeds: [], components: 0 };
    if (typeof payload === 'string') return { content: scrub(withoutMarks(payload), MAX_CONTENT), embeds: [], components: 0 };
    if (carriesPrivateText(payload)) {
        return {
            content: payload.content ? PRIVATE_TEXT : null,
            embeds: (payload.embeds || []).slice(0, 5).map(() => ({ title: PRIVATE_TEXT, description: null, fields: 0 })),
            components: (payload.components || []).length
        };
    }

    const embeds = [];
    for (const embed of (payload.embeds || []).slice(0, 5)) {
        const data = embed && typeof embed.toJSON === 'function' ? embed.toJSON() : (embed && embed.data) || embed || {};
        embeds.push({
            title: scrub(withoutMarks(data.title), MAX_EMBED_TEXT),
            description: scrub(withoutMarks(data.description), MAX_EMBED_TEXT),
            fields: (data.fields || []).length
        });
    }
    return {
        content: scrub(withoutMarks(payload.content), MAX_CONTENT),
        embeds,
        components: (payload.components || []).length
    };
}

/**
 * Record something the bot said. `kind` distinguishes a channel post from an interaction reply,
 * since the two look identical after the fact but come from different code paths.
 */
function recordOutput({ id = null, kind = 'message', channelId = null, payload = null } = {}) {
    const { content, embeds, components } = summarise(payload);
    if (!content && embeds.length === 0 && !components) return;
    write({ type: 'output', id, kind, channelId, content, embeds, components });
}

/**
 * Record something that happened without anyone typing a command — a track starting, a voice
 * join failing, the process catching a crash. The command log could previously only describe
 * work a user asked for, so anything that broke while the bot ran itself (a queue advancing, a
 * timer firing) left no trace at all.
 */
function recordEvent(kind, detail = {}) {
    const clean = {};
    for (const [key, value] of Object.entries(detail || {})) {
        if (value === null || value === undefined) continue;
        if (typeof value === 'number' || typeof value === 'boolean') clean[key] = value;
        else if (typeof value === 'string') clean[key] = scrub(value, 300);
        else clean[key] = scrub(JSON.stringify(value), 300);
    }
    write({ type: 'event', kind: String(kind || 'event').slice(0, 60), ...clean });
}

/** Non-command events, newest last. */
function readEventLog({ limit = 40, kind = null, days = DEFAULT_READ_DAYS } = {}) {
    let events = readEvents({ days }).filter((e) => e.type === 'event');
    if (kind) events = events.filter((e) => e.kind === kind);
    // slice(-0) is slice(0), which returns everything rather than nothing, so a limit of 0 or a
    // typo has to be caught before it gets here.
    const take = countOr(limit, 40);
    return take > 0 ? events.slice(-take) : [];
}

/**
 * Normalise a caller-supplied window or limit.
 * A typo used to do the opposite of what was asked: `--days=abc` gave NaN, `NaN > 0` is false,
 * and the reader fell through to "every file there is" instead of narrowing.
 * @returns {number} a non-negative integer, or `fallback` when the value is not usable
 */
function countOr(value, fallback) {
    // Number('') and Number('   ') are 0, so an empty --days read as "every file there is" and
    // slipped past the guard that exists to stop exactly that. Absent and blank are not a count.
    if (value === null || value === undefined) return fallback;
    if (typeof value === 'string' && value.trim() === '') return fallback;
    const parsed = Math.floor(Number(value));
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Every event from the most recent `days` day-files, oldest first. Malformed lines are skipped.
 * @param {{days?: number}} [options] days: 0 reads every file there is; anything unusable falls
 *   back to the default window rather than widening.
 */
function readEvents({ days = DEFAULT_READ_DAYS } = {}) {
    days = countOr(days, DEFAULT_READ_DAYS);
    const events = [];
    let files = [];
    try {
        files = fs.readdirSync(DIR).filter((f) => /^commands-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
    } catch (_) {
        return events;
    }
    const window = days > 0 ? files.slice(-days) : files;
    for (const name of window) {
        let raw = '';
        try { raw = fs.readFileSync(path.join(DIR, name), 'utf8'); } catch (_) { continue; }
        for (const line of raw.split('\n')) {
            if (!line.trim()) continue;
            try { events.push(JSON.parse(line)); } catch (_) { /* torn final line */ }
        }
    }
    return events;
}

/**
 * Events folded back into one record per invocation, newest first — the shape you actually want
 * when reading back "what happened".
 */
function readInvocations({ limit = 25, command = null, userId = null, errorsOnly = false, sinceMs = null, days = null } = {}) {
    const byId = new Map();
    const loose = [];

    const wanted = windowFor({ days, sinceMs });

    for (const event of readEvents({ days: wanted })) {
        if (event.type === 'invoke') {
            byId.set(event.id, { ...event, outputs: [], ok: null, ms: null, error: null, awaited: true });
        } else if (event.type === 'outcome' && byId.has(event.id)) {
            Object.assign(byId.get(event.id), {
                ok: event.ok,
                ms: event.ms,
                error: event.error,
                awaited: event.awaited !== false
            });
        } else if (event.type === 'output') {
            if (event.id && byId.has(event.id)) byId.get(event.id).outputs.push(event);
            else loose.push(event);
        }
    }

    let list = [...byId.values()].reverse();
    if (command) list = list.filter((i) => i.command === command);
    if (userId) list = list.filter((i) => i.userId === userId);
    if (errorsOnly) list = list.filter((i) => i.ok === false || i.error);
    if (sinceMs) {
        const cutoff = Date.now() - sinceMs;
        list = list.filter((i) => new Date(i.t).getTime() >= cutoff);
    }
    return { invocations: list.slice(0, limit), unattached: loose.slice(-limit) };
}

/**
 * How many day-files a read should cover. One copy, because readInvocations decides this and
 * windowInfo has to report the same answer — two copies would drift and the report would then
 * describe a window nobody read.
 * Day-files are kept forever, so a `sinceMs` reaching further back than the default window has to
 * widen it or the answer is quietly truncated at DEFAULT_READ_DAYS files.
 * @returns {number} 0 meaning every file there is
 */
function windowFor({ days = null, sinceMs = null } = {}) {
    if (days !== null && days !== undefined) return countOr(days, DEFAULT_READ_DAYS);
    if (sinceMs) return Math.max(DEFAULT_READ_DAYS, Math.ceil(sinceMs / 86400000) + 1);
    return DEFAULT_READ_DAYS;
}

/**
 * How the read window compares to what is actually on disk, without reading any of it.
 * Retention is unlimited but reads still default to DEFAULT_READ_DAYS, so every reader needs to
 * be able to say "there is more than this" — previously only `--stats` could, and a search whose
 * match fell outside the window answered "nothing logged yet" with a year of files sitting there.
 * @param {{days?: number}} [options] days 0 means the whole store, so nothing is hidden
 * @returns {{windowDays: number, filesOnDisk: number, windowed: boolean}}
 */
function windowInfo({ days = null, sinceMs = null } = {}) {
    const window = windowFor({ days, sinceMs });
    let onDisk = 0;
    try {
        onDisk = fs.readdirSync(DIR).filter((f) => COMMAND_LOG.test(f)).length;
    } catch (_) { /* the directory may not exist yet */ }
    return { windowDays: window, filesOnDisk: onDisk, windowed: window > 0 && onDisk > window };
}

/**
 * Totals over a window of day-files, never over the whole store unless asked.
 * `windowDays` and `filesRead` come back so a caller can say which it is: retention is unlimited
 * now, so presenting a 14-file slice as a lifetime total under-reports without saying so.
 */
function stats({ days = DEFAULT_READ_DAYS } = {}) {
    const window = countOr(days, DEFAULT_READ_DAYS);
    const events = readEvents({ days: window });
    let onDisk = 0;
    try {
        onDisk = fs.readdirSync(DIR).filter((f) => COMMAND_LOG.test(f)).length;
    } catch (_) { /* the directory may not exist yet */ }
    const invokes = events.filter((e) => e.type === 'invoke');
    const outcomes = events.filter((e) => e.type === 'outcome');
    const byCommand = {};
    for (const i of invokes) byCommand[i.command] = (byCommand[i.command] || 0) + 1;
    return {
        dir: DIR,
        // 0 means every file was read, so the totals really are lifetime.
        windowDays: window,
        filesOnDisk: onDisk,
        windowed: window > 0 && onDisk > window,
        events: events.length,
        invocations: invokes.length,
        failures: outcomes.filter((o) => !o.ok).length,
        outputs: events.filter((e) => e.type === 'output').length,
        topCommands: Object.entries(byCommand).sort((a, b) => b[1] - a[1]).slice(0, 10)
    };
}

// exported for tests
function _reset() {
    // Shared with the bot log since logger.js redacts too, so any log line may have filled it.
    logSecrets._reset();
    // The prune throttle lives in logPrune now, so zeroing a local was resetting nothing: seven
    // test files call this expecting a clean module and silently kept an hour-old throttle.
    logPrune.resetThrottle();
    counter = 0;
    typed.clear();
}

module.exports = {
    startInvocation, noteTyped, finishInvocation, recordOutput, recordEvent, readEventLog, readEvents, readInvocations, stats,
    summarise, carriesPrivateText, payloadOfMessage, _reset, _dir: DIR, countOr, windowInfo, RETENTION_DAYS, DEFAULT_READ_DAYS
};
