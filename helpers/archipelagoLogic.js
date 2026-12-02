// helpers/archipelagoLogic.js
//
// Which of a slot's unchecked locations are in logic, by the seed's own rules.
//
// Sphere numbers cannot answer that. A sphere is what became reachable once EVERY item from the
// spheres before it was collected, across the whole multiworld, so a slot's sphere 3 can hang on an
// item still sitting in an idle player's sphere 1. The rules themselves live in each game's Python
// world, so the answer comes from scripts/ap-logic-worker.py: a Python process that loads the
// Archipelago install that generated the seed, rebuilds the seed's logic, checks the rebuild
// against the multidata, and then answers for any slot in milliseconds. This file finds what the
// worker needs, keeps one running, and talks to it.
//
// **Only a seed generated on this machine can be rebuilt.** It takes the yamls, the apworlds and
// the seed number. The multidata has only the seed NAME, which is derived from the number; the
// number itself is on the first line of the spoiler in the same output zip, and in the Generate log
// until Archipelago deletes it a week later.
//
// **The yamls are copied the first time a seed is seen.** The Players folder moves on to the next
// async, and one yaml added to it renumbers every slot after it, which is how the 35-slot seed of
// 2026-11-09 stopped rebuilding the day after it was generated: five yamls for the next game were
// copied in. So while the Generate log still names the files and none has changed since the run,
// they are copied into data/archipelago/seeds/<seed>/ with the multidata, and the worker rolls that
// copy from then on.
//
// **One worker, started when a room it can rebuild connects and then kept.** Loading every world and
// rebuilding a big seed takes about half a minute and half a gigabyte, so it is done once, before
// anybody asks, rather than per command.

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const config = require('../config/config.js');
const logger = require('./logger.js');

const WORKER_SCRIPT = path.join(__dirname, '..', 'scripts', 'ap-logic-worker.py');
// The rebuild measured 38 s on the 79-slot seed this was built against, on an idle machine. The
// same machine has taken four times as long for a generation while other work ran beside it.
const READY_TIMEOUT_MS = 5 * 60 * 1000;
const QUERY_TIMEOUT_MS = 60 * 1000;
// A seed that failed to rebuild is not retried on every command: the cause is on disk and usually
// stays there. Long enough to stop a loop, short enough that fixing the cause is picked up soon.
const FAILURE_RETRY_MS = 10 * 60 * 1000;
const STDERR_LINES_KEPT = 40;
// A Generate log names the seed on one of its first lines, but after a line per player. Big
// enough for a few hundred players without reading whole logs.
const LOG_HEAD_BYTES = 128 * 1024;

function installDir() {
    return String(config.archipelagoInstallDir || '').trim();
}

/**
 * The Python version an install was frozen with, from the python3XX.dll cx_Freeze ships beside it.
 * Its compiled modules load into that minor version and no other.
 * @returns {Promise<string|null>} e.g. "3.13"
 */
async function frozenPythonVersion(apDir) {
    let names;
    try {
        names = await fs.promises.readdir(apDir);
    } catch (_) {
        return null;
    }
    for (const name of names) {
        const match = /^python3(\d+)\.dll$/i.exec(name);
        if (match) return `3.${Number(match[1])}`;
    }
    return null;
}

async function readHead(file, bytes) {
    const handle = await fs.promises.open(file, 'r');
    try {
        const buffer = Buffer.alloc(bytes);
        const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
        return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
        await handle.close();
    }
}

function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Keyed by the logs folder's modification time, which moves whenever a generation adds a log.
// A seed that is not there is then only searched for again once something new could be.
const generationSearches = new Map();

/**
 * What the Generate log of the run that produced a seed says: its number, and the yamls it rolled.
 *
 * The lines read "Generating for 35 players, 22585070207533418417 Seed 16496140521916006544 with
 * plando: ..." and, per player, "P12 Weights: ZackLL11800.yaml >> <description>". A yaml holding
 * several players names its file once per player. A run that failed and was retried leaves a log
 * for each attempt under a different seed, so the match is on the name, and the newest log that
 * has it wins.
 * @returns {Promise<{seed: string, log: string, files: string[], at: number, plando: string|null}|null>}
 *   `at` is when the run started (the log's creation time), `plando` the run's plando options
 */
async function findGeneration(apDir, seedName) {
    const logs = path.join(apDir, 'logs');
    let stamp;
    try {
        stamp = (await fs.promises.stat(logs)).mtimeMs;
    } catch (_) {
        return null;
    }
    const cacheKey = `${logs}|${seedName}`;
    const cached = generationSearches.get(cacheKey);
    if (cached && (cached.found || cached.stamp === stamp)) return cached.found;

    const pattern = new RegExp(`\\b${escapeRegExp(seedName)} Seed (\\d+)\\b`);
    const entries = [];
    for (const name of await fs.promises.readdir(logs)) {
        if (!/^Generate_\d+_.*\.txt$/i.test(name)) continue;
        const file = path.join(logs, name);
        try {
            const stat = await fs.promises.stat(file);
            // Created when the run opened it, which is when the yamls were read; the modification
            // time is the end of a run that can take ten minutes.
            entries.push({ file, mtime: stat.mtimeMs, started: stat.birthtimeMs || stat.mtimeMs });
        } catch (_) { /* removed while listing */ }
    }
    entries.sort((a, b) => b.mtime - a.mtime);

    let found = null;
    for (const { file, started } of entries) {
        let head;
        try {
            head = await readHead(file, LOG_HEAD_BYTES);
        } catch (_) {
            continue;
        }
        const match = pattern.exec(head);
        if (!match) continue;
        const files = [];
        for (const line of head.split(/\r?\n/)) {
            const weights = /\bP\d+ Weights: (.+?) >> /.exec(line);
            if (weights && !files.includes(weights[1])) files.push(weights[1]);
        }
        const plando = new RegExp(`\\b${escapeRegExp(seedName)} Seed \\d+ with plando: ([^\\r\\n]*)`).exec(head);
        found = { seed: match[1], log: file, files, at: started, plando: plando ? plando[1].trim() : null };
        break;
    }
    generationSearches.set(cacheKey, { found, stamp });
    return found;
}

/** The seed number behind a seed name, from its Generate log. @returns {Promise<string|null>} */
async function findSeedNumber(apDir, seedName) {
    const generation = await findGeneration(apDir, seedName);
    return generation ? generation.seed : null;
}

/**
 * The folder Archipelago rolls yamls from: host.yaml's generator.player_files_path, relative to the
 * install unless absolute, and "Players" when host.yaml does not say.
 */
async function hostPlayersDir(apDir) {
    let text = '';
    try {
        text = await fs.promises.readFile(path.join(apDir, 'host.yaml'), 'utf8');
    } catch (_) { /* no host.yaml: Archipelago's own default */ }
    // Only the generator's own: Universal Tracker keeps a player_files_path of its own further down.
    const section = /^generator:[ \t]*\r?\n((?:[ \t]+[^\r\n]*\r?\n|[ \t]*\r?\n)*)/m.exec(text);
    const line = section && /^[ \t]+player_files_path:[ \t]*([^\r\n]*)$/m.exec(section[1]);
    const dir = (line && yamlScalar(line[1])) || 'Players';
    return path.isAbsolute(dir) ? dir : path.join(apDir, dir);
}

/** A one-line YAML scalar as host.yaml writes it: double-quoted with escapes, single-quoted, or plain. */
function yamlScalar(raw) {
    const text = String(raw || '').trim();
    if (text.startsWith('"')) {
        let out = '';
        for (let i = 1; i < text.length; i += 1) {
            if (text[i] === '\\' && i + 1 < text.length) out += text[++i];
            else if (text[i] === '"') return out;
            else out += text[i];
        }
        return out;
    }
    if (text.startsWith("'")) {
        const end = text.indexOf("'", 1);
        return (end === -1 ? text.slice(1) : text.slice(1, end)).replace(/''/g, "'");
    }
    return text.replace(/[ \t]+#.*$/, '').trim();
}

function seedsDir() {
    return process.env.PLEXBOT_AP_SEEDS_DIR || path.join(__dirname, '..', 'data', 'archipelago', 'seeds');
}

// Under the test runner the override is required, the gate the other stores use, so a test run
// never copies anything into the live bot's data folder.
function snapshotsUsable() {
    return !process.env.NODE_TEST_CONTEXT || !!process.env.PLEXBOT_AP_SEEDS_DIR;
}

function fileSafe(text) {
    return String(text || '').replace(/[^A-Za-z0-9._-]+/g, '_');
}

// Where the bot's copy of a seed's multidata goes, whether or not one has been made.
function keptMultidata(seedName) {
    return path.join(seedsDir(), fileSafe(seedName), `AP_${fileSafe(seedName)}.zip`);
}

async function readSnapshot(seedName) {
    const dir = path.join(seedsDir(), fileSafe(seedName));
    let manifest;
    try {
        manifest = JSON.parse(await fs.promises.readFile(path.join(dir, 'seed.json'), 'utf8'));
    } catch (_) {
        return null;
    }
    if (!manifest || manifest.seedName !== seedName) return null;
    const multidata = keptMultidata(seedName);
    let haveMultidata = true;
    try {
        await fs.promises.access(multidata);
    } catch (_) {
        haveMultidata = false;
    }
    return {
        dir,
        players: path.join(dir, 'players'),
        multidata: haveMultidata ? multidata : null,
        seed: manifest.seed || null,
        plando: typeof manifest.plando === 'string' ? manifest.plando : null,
        files: Array.isArray(manifest.files) ? manifest.files : []
    };
}

const snapshotNotes = new Set();
function noteSnapshot(seedName, why) {
    const key = `${seedName}|${why}`;
    if (snapshotNotes.has(key)) return;
    snapshotNotes.add(key);
    logger.info(`no copy kept of seed ${seedName}'s yamls: ${why}`);
}

// One copy at a time per seed, which every caller shares. The copy goes through one `.partial`
// folder, and two at once (the prewarm and `!ap trackerhide`'s read both look a seed up as its room
// connects) had the second's rm take yamls the first had copied: the short copy was kept, and every
// rebuild of the seed failed on it from then on.
const snapshotsMaking = new Map();

/**
 * The bot's copy of a seed's yamls and multidata, made now if there is none yet, the Generate log
 * still names every yaml, and none of them has changed since the run. Null when there is none and
 * none can be made; the worker then rolls the Players folder as it stands.
 * @returns {Promise<{dir: string, players: string, multidata: string|null, seed: string|null,
 *   files: string[]}|null>}
 */
function seedSnapshot(apDir, seedName, multidata) {
    if (!snapshotsUsable()) return Promise.resolve(null);
    const key = `${seedsDir()}|${seedName}`;
    const making = snapshotsMaking.get(key);
    if (making) return making;
    const made = makeSnapshot(apDir, seedName, multidata).finally(() => {
        if (snapshotsMaking.get(key) === made) snapshotsMaking.delete(key);
    });
    snapshotsMaking.set(key, made);
    return made;
}

async function makeSnapshot(apDir, seedName, multidata) {
    const held = await readSnapshot(seedName);
    if (held) return held;

    const generation = await findGeneration(apDir, seedName);
    if (!generation || generation.files.length === 0) return null;
    const source = await hostPlayersDir(apDir);
    for (const file of generation.files) {
        let stat;
        try {
            stat = await fs.promises.stat(path.join(source, file));
        } catch (_) {
            noteSnapshot(seedName, `${file} is no longer in ${source}`);
            return null;
        }
        // Copying a yaml edited since the run started would keep the edit, not what the seed rolled.
        // The write time only: Windows moves a file's change time for attribute and metadata updates
        // nobody made to its text, which would refuse a good copy. A yaml overwritten by a copy that
        // keeps an older write time gets past this, and the worker's name, game and sphere checks
        // are what catch it.
        if (stat.mtimeMs > generation.at) {
            noteSnapshot(seedName, `${file} has changed since the seed was generated`);
            return null;
        }
    }

    const dir = path.join(seedsDir(), fileSafe(seedName));
    const staging = `${dir}.partial`;
    try {
        await fs.promises.rm(staging, { recursive: true, force: true });
        await fs.promises.mkdir(path.join(staging, 'players'), { recursive: true });
        for (const file of generation.files) {
            await fs.promises.copyFile(path.join(source, file), path.join(staging, 'players', file));
        }
        if (multidata) await fs.promises.copyFile(multidata, path.join(staging, `AP_${fileSafe(seedName)}.zip`));
        // Written last, so a copy cut short is never read as a finished one.
        await fs.promises.writeFile(path.join(staging, 'seed.json'), JSON.stringify({
            seedName,
            seed: generation.seed,
            plando: generation.plando,
            files: generation.files,
            log: generation.log,
            savedAt: new Date().toISOString()
        }, null, 2));
        await fs.promises.rm(dir, { recursive: true, force: true });
        await fs.promises.rename(staging, dir);
    } catch (err) {
        logger.warn(`could not keep a copy of seed ${seedName}'s yamls: ${err.message || err}`);
        try { await fs.promises.rm(staging, { recursive: true, force: true }); } catch (_) { /* best effort */ }
        return null;
    }
    logger.info(`kept a copy of seed ${seedName}'s ${generation.files.length} yaml(s) and multidata in ${dir}`);
    return readSnapshot(seedName);
}

/**
 * Everything the worker needs for one seed, or why it cannot have it.
 *
 * The output zip, or the bot's copy of it, is what says the seed was generated here. The seed
 * number is only a spare: the worker reads it off the spoiler inside the zip, which lasts as long
 * as the zip does, while Archipelago deletes its logs after a week.
 * @returns {Promise<{ok: true, apDir: string, seed: string|null, seedName: string,
 *   multidata: string, pythonVersion: string, playersDir: string|null}|
 *   {ok: false, reason: string, detail: string}>} playersDir is the bot's copy of the seed's yamls
 */
async function locateSeed(apDir, seedName) {
    if (!apDir) return { ok: false, reason: 'disabled', detail: 'archipelagoInstallDir is blank' };
    if (!seedName) return { ok: false, reason: 'no-seed', detail: 'the room has not said which seed it is' };

    const pythonVersion = await frozenPythonVersion(apDir);
    if (!pythonVersion) {
        return { ok: false, reason: 'no-install', detail: `no Archipelago install at ${apDir}` };
    }
    const output = path.join(apDir, 'output', `AP_${seedName}.zip`);
    let outputHere = true;
    try {
        await fs.promises.access(output);
    } catch (_) {
        outputHere = false;
    }
    const snapshot = await seedSnapshot(apDir, seedName, outputHere ? output : null);
    const multidata = outputHere ? output : snapshot && snapshot.multidata;
    if (!multidata) {
        return { ok: false, reason: 'not-generated-here', detail: `no output/AP_${seedName}.zip in ${apDir}` };
    }
    const generation = snapshot ? null : await findGeneration(apDir, seedName);
    const seed = (snapshot && snapshot.seed) || (generation && generation.seed) || null;
    const plando = snapshot ? snapshot.plando : generation && generation.plando;
    return { ok: true, apDir, seed, seedName, multidata, pythonVersion, playersDir: snapshot ? snapshot.players : null, plando: plando || null };
}

const pythons = new Map();

/**
 * The interpreter to run the worker with: archipelagoPython when set, otherwise the Windows
 * launcher's install of the version the Archipelago build needs.
 *
 * Resolved to python.exe itself rather than run through `py`: the launcher starts Python as a
 * child and waits on it, so killing the launcher would orphan the half-gigabyte process under it.
 * @returns {Promise<{ok: true, command: string}|{ok: false, reason: 'no-python', detail: string}>}
 */
async function resolvePython(version) {
    const configured = String(config.archipelagoPython || '').trim();
    if (configured) return { ok: true, command: configured };
    if (pythons.has(version)) return pythons.get(version);

    const launcher = process.platform === 'win32' ? 'py' : `python${version}`;
    const args = process.platform === 'win32'
        ? [`-${version}`, '-c', 'import sys; print(sys.executable)']
        : ['-c', 'import sys; print(sys.executable)'];
    const found = await new Promise((resolve) => {
        execFile(launcher, args, { timeout: 20000, windowsHide: true }, (err, stdout) => {
            const exe = String(stdout || '').trim();
            if (err || !exe) {
                resolve({
                    ok: false,
                    reason: 'no-python',
                    detail: `Python ${version} is needed (the version this Archipelago was built with) and ${launcher} could not find it`
                });
            } else {
                resolve({ ok: true, command: exe });
            }
        });
    });
    // A miss is not cached, so installing Python is picked up without a restart.
    if (found.ok) pythons.set(version, found);
    return found;
}

/**
 * One worker process and the JSON-lines conversation with it.
 *
 * Replies are matched to requests by id, so a slow answer can never be taken for the next one's.
 * Everything the worker's worlds print goes to stderr, and only the last few lines are kept, for
 * the log when it fails.
 */
class LogicWorker {
    constructor({ command, args, label }) {
        this.command = command;
        this.args = args;
        this.label = label || 'logic';
        this.state = 'idle';
        this.slots = null;
        this.info = null;
        this.stage = null;
        this.stderr = [];
        this.pending = new Map();
        this.nextId = 1;
        this.exitDetail = null;
        this.readyPromise = new Promise((resolve, reject) => {
            this.resolveReady = resolve;
            this.rejectReady = reject;
        });
        // Nobody may be waiting yet when startup fails; the rejection is still read later.
        this.readyPromise.catch(() => {});
    }

    start() {
        this.state = 'starting';
        this.startedAt = Date.now();
        try {
            this.child = spawn(this.command, this.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        } catch (err) {
            // Some spawn failures throw rather than arriving as an 'error' event, a .cmd given as
            // archipelagoPython among them. Left 'starting', every later `!ap next` would wait
            // five minutes on a process that never existed.
            this.onExit(null, err);
            return this;
        }

        readline.createInterface({ input: this.child.stdout }).on('line', line => this.onLine(line));
        readline.createInterface({ input: this.child.stderr }).on('line', (line) => {
            this.stderr.push(line);
            if (this.stderr.length > STDERR_LINES_KEPT) this.stderr.shift();
        });
        this.child.on('error', err => this.onExit(null, err));
        this.child.on('exit', (code, signal) => this.onExit(code, signal ? new Error(`killed by ${signal}`) : null));
        // A write after the process died would otherwise throw out of an unrelated command.
        this.child.stdin.on('error', () => {});
        return this;
    }

    onLine(line) {
        let message;
        try {
            message = JSON.parse(line);
        } catch (_) {
            logger.warn(`[AP:${this.label}] logic worker sent something that is not JSON: ${line.slice(0, 200)}`);
            return;
        }
        if (message.event === 'progress') {
            this.stage = message.stage;
        } else if (message.event === 'ready') {
            this.state = 'ready';
            this.info = message;
            this.slots = message.slots || {};
            this.resolveReady(this);
        } else if (message.event === 'fatal') {
            this.exitDetail = message.error;
            this.state = 'failed';
            this.rejectReady(new Error(message.error));
        } else if (message.id !== undefined && this.pending.has(message.id)) {
            const waiting = this.pending.get(message.id);
            this.pending.delete(message.id);
            clearTimeout(waiting.timer);
            if (message.ok) waiting.resolve(message);
            else waiting.reject(new Error(message.error || 'the logic worker refused the request'));
        }
    }

    onExit(code, err) {
        if (this.state === 'exited') return;
        const was = this.state;
        this.state = 'exited';
        const detail = this.exitDetail
            || (err && err.message)
            || `exited with code ${code}${this.stderr.length ? `: ${this.stderr[this.stderr.length - 1]}` : ''}`;
        this.exitDetail = detail;
        if (was !== 'ready') this.rejectReady(new Error(detail));
        for (const waiting of this.pending.values()) {
            clearTimeout(waiting.timer);
            waiting.reject(new Error(`logic worker stopped: ${detail}`));
        }
        this.pending.clear();
        if (was === 'ready' && !this.stopping) logger.warn(`[AP:${this.label}] logic worker stopped: ${detail}`);
    }

    get alive() {
        return this.state === 'starting' || this.state === 'ready';
    }

    whenReady(timeoutMs = READY_TIMEOUT_MS) {
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`not ready after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
        });
        return Promise.race([this.readyPromise, timeout]).finally(() => clearTimeout(timer));
    }

    request(body, timeoutMs = QUERY_TIMEOUT_MS) {
        if (this.state !== 'ready') return Promise.reject(new Error('the logic worker is not ready'));
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                // The worker answers one request at a time, so one that has stalled holds up every
                // question after it. Stopping it lets the next `!ap next` start a fresh one.
                logger.warn(`[AP:${this.label}] logic worker gave no answer in ${Math.round(timeoutMs / 1000)} s; stopping it`);
                this.stopping = true;
                this.kill();
                reject(new Error(`no answer after ${Math.round(timeoutMs / 1000)} s`));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.child.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
        });
    }

    /**
     * @param {Array<{slot: number, checked: number[]}>} queries
     * @param {Object<string, Array<[number, number, number]>>} received every slot's NetworkItems
     *   as [item, location, flags], whichever slots are asked about: a rule in one slot's world can
     *   wait on another slot's items, as Dungeon Defenders' rules do
     * @param {{finished?: number[]}} [options] finished: the slots that have goaled or released.
     *   Given, every result leaves out the locations whose items go to them and counts them in
     *   `hidden`; left out, the request is the one this sent before that existed.
     * @returns {Promise<Array>} one result per query, in order
     */
    async inLogic(queries, received, options = {}) {
        const body = { op: 'inLogic', slots: queries, received: received || {} };
        if (Array.isArray(options.finished)) body.finished = options.finished;
        const reply = await this.request(body);
        return reply.results || [];
    }

    stop() {
        if (!this.child || this.state === 'exited') return;
        this.stopping = true;
        // Closing stdin is the worker's signal to finish; the kill is for one still rebuilding,
        // which does not read stdin until it is ready.
        try { this.child.stdin.end(); } catch (_) { /* already closed */ }
        const child = this.child;
        setTimeout(() => { if (this.state !== 'exited') child.kill(); }, 2000).unref();
    }

    kill() {
        if (this.child && this.state !== 'exited') this.child.kill();
    }
}

// Swappable so the tests can stand a fake worker in for Python and a fake install in for disk.
// -O because the frozen build was compiled with optimize=1; -s -S so nothing installed into this
// Python can shadow what the install ships; -B so nothing is compiled into the install's folders.
const deps = { locateSeed, resolvePython, workerScript: WORKER_SCRIPT, pythonFlags: ['-O', '-s', '-S', '-B'] };

const current = { key: null, worker: null, seedName: null };
const failures = new Map();
// The runs readReceivers starts, each gone by itself in a few seconds.
const oneShots = new Set();
let exitHookInstalled = false;

function installExitHook() {
    if (exitHookInstalled) return;
    exitHookInstalled = true;
    process.once('exit', () => {
        if (current.worker) current.worker.kill();
        for (const child of oneShots) {
            try { child.kill(); } catch (_) { /* already gone */ }
        }
    });
}

const RECEIVERS_TIMEOUT_MS = 2 * 60 * 1000;

/**
 * Who each location of some slots gives its item to, read off a seed's multidata, for
 * `!ap trackerhide`: [location, receiving slot] pairs, an item-link group's own number for a link
 * item, and no item. A run of the worker of its own (`--receivers`) that reads the multidata,
 * answers once and exits, so it never touches the worker `acquire()` hands out: that one serves
 * `!ap next` for one seed at a time, and a rebuild costs half a minute for an answer the multidata
 * alone gives.
 * @param {string} seedName
 * @param {number[]} slots
 * @param {{label?: string, timeoutMs?: number}} [options]
 * @returns {Promise<{ok: true, results: Array<{slot: number, receivers: Array<[number, number]>}|
 *   {slot: number, error: string}>}|{ok: false, reason: string, detail: string}>} reasons as
 *   acquire() gives them, `failed` for a run that did not answer
 */
async function readReceivers(seedName, slots, options = {}) {
    let located;
    let python;
    try {
        located = await deps.locateSeed(installDir(), seedName);
        if (!located.ok) return located;
        python = await deps.resolvePython(located.pythonVersion);
        if (!python.ok) return python;
    } catch (err) {
        return { ok: false, reason: 'failed', detail: err.message || String(err) };
    }
    installExitHook();
    const args = [...deps.pythonFlags, deps.workerScript,
        '--ap-dir', located.apDir,
        '--seed-name', located.seedName,
        '--multidata', located.multidata,
        '--receivers', slots.map(Number).join(',')];
    const result = await runOnce(python.command, args, options.timeoutMs || RECEIVERS_TIMEOUT_MS);
    if (!result.ok) logger.warn(`[AP:${options.label || '?'}] could not read the placements of seed ${seedName}: ${result.detail}`);
    return result;
}

function runOnce(command, args, timeoutMs) {
    return new Promise((resolve) => {
        const stderr = [];
        let child = null;
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (child) oneShots.delete(child);
            resolve(result);
        };
        const timer = setTimeout(() => {
            if (child) {
                try { child.kill(); } catch (_) { /* already gone */ }
            }
            finish({ ok: false, reason: 'failed', detail: `no answer after ${Math.round(timeoutMs / 1000)} s` });
        }, timeoutMs);
        try {
            child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        } catch (err) {
            finish({ ok: false, reason: 'failed', detail: err.message || String(err) });
            return;
        }
        oneShots.add(child);
        readline.createInterface({ input: child.stdout }).on('line', (line) => {
            let message;
            try {
                message = JSON.parse(line);
            } catch (_) {
                return;
            }
            if (message.event === 'receivers') {
                finish({ ok: true, results: Array.isArray(message.results) ? message.results : [] });
            } else if (message.event === 'fatal') {
                finish({ ok: false, reason: 'failed', detail: String(message.error || 'the placements could not be read') });
            }
        });
        readline.createInterface({ input: child.stderr }).on('line', (line) => {
            stderr.push(line);
            if (stderr.length > 5) stderr.shift();
        });
        child.on('error', err => finish({ ok: false, reason: 'failed', detail: err.message || String(err) }));
        // 'close', not 'exit': stdout can still hold the answer when the process has exited.
        child.on('close', code => finish({
            ok: false,
            reason: 'failed',
            detail: `exited with code ${code} without answering${stderr.length ? `: ${stderr[stderr.length - 1]}` : ''}`
        }));
    });
}

/**
 * A ready worker for a seed, starting one if needed, or why there is none.
 *
 * Concurrent callers during a startup share it. A different seed replaces the running worker
 * rather than adding a second one, since each holds a whole multiworld.
 *
 * @param {string} seedName
 * @param {{label?: string, onWait?: Function}} [options] onWait is called once, before a wait for
 *   a worker that is still starting, so the caller can say the answer is on its way
 * @returns {Promise<{ok: true, worker: LogicWorker}|{ok: false, reason: string, detail: string}>}
 */
async function acquire(seedName, options = {}) {
    const turn = choosing.then(() => choose(seedName, options));
    choosing = turn.catch(() => {});
    let chosen;
    try {
        chosen = await turn;
    } catch (err) {
        logger.warn(`[AP:${options.label || '?'}] could not start the logic worker: ${err.message || err}`);
        return { ok: false, reason: 'failed', detail: err.message || String(err) };
    }
    if (!chosen.worker) return chosen;
    return waitFor(chosen.worker, chosen.key, options);
}

// Everything up to the spawn runs one caller at a time. Finding the seed and the interpreter both
// await, so two `!ap next` a moment apart on a cold start would otherwise both miss the worker the
// first was about to start, and the second would stop the first one's half-built process.
let choosing = Promise.resolve();

async function choose(seedName, options) {
    const apDir = installDir();
    const located = await deps.locateSeed(apDir, seedName);
    if (!located.ok) {
        // Blanking the install setting is how this is switched off, and that should hand back the
        // half gigabyte a running worker holds, not just stop the next one starting.
        if (located.reason === 'disabled') stopAll();
        else noteOnce(options, seedName, located);
        return located;
    }

    // A prewarm never takes the worker from a seed somebody may be using; checked here, in turn,
    // so a choose queued just ahead has already set current.worker.
    if (options.prewarm && current.worker && current.worker.alive && current.seedName && current.seedName !== seedName) {
        return { ok: false, reason: 'busy', detail: `the worker is serving seed ${current.seedName}` };
    }

    const key = `${located.apDir}|${located.seedName}`;
    const held = current.key === key ? current.worker : null;
    // One being stopped (a timed-out question) is on its way out, not a worker to hand over. One
    // that could not rebuild answers sphere 1 until its cause has had time to be fixed, or until a
    // copy of the yamls exists that it was not started with. A healthy one is kept whatever happens
    // to the copy since: it has already rolled what it needed.
    const degraded = held && held.degradedAt;
    const stale = degraded && Date.now() - held.degradedAt >= FAILURE_RETRY_MS;
    const improved = degraded && located.playersDir && held.playersDir !== located.playersDir;
    if (held && held.alive && !held.stopping && !stale && !improved) {
        return { worker: held, key };
    }

    const failed = failures.get(key);
    if (failed && Date.now() - failed.at < FAILURE_RETRY_MS) {
        return { ok: false, reason: 'failed', detail: failed.detail };
    }

    const python = await deps.resolvePython(located.pythonVersion);
    if (!python.ok) {
        noteOnce(options, seedName, python);
        return python;
    }

    if (current.worker) current.worker.stop();
    const worker = new LogicWorker({
        command: python.command,
        args: [...deps.pythonFlags, deps.workerScript,
            '--ap-dir', located.apDir,
            '--seed-name', located.seedName,
            '--multidata', located.multidata,
            ...(located.seed ? ['--seed', located.seed] : []),
            ...(located.playersDir ? ['--players-dir', located.playersDir] : []),
            ...(located.plando !== null && located.plando !== undefined ? ['--plando', located.plando] : [])],
        label: options.label
    });
    worker.playersDir = located.playersDir || null;
    current.key = key;
    current.worker = worker;
    installExitHook();
    current.seedName = located.seedName;
    logger.info(`[AP:${options.label || '?'}] starting the logic worker for seed ${located.seedName}`);
    worker.start();
    return { worker, key };
}

async function waitFor(worker, key, options) {
    if (worker.state !== 'ready' && typeof options.onWait === 'function') {
        try { await options.onWait(); } catch (_) { /* only a status message */ }
    }
    try {
        await worker.whenReady();
    } catch (err) {
        const detail = err.message || String(err);
        worker.kill();
        // A worker stopped on purpose (another seed took over, its watch went) did not fail, and
        // remembering it as failed would keep its seed on sphere 1 for ten minutes.
        if (worker.stopping) return { ok: false, reason: 'stopped', detail };
        failures.set(key, { at: Date.now(), detail });
        const tail = worker.stderr.slice(-5).join(' | ');
        logger.warn(`[AP:${options.label || '?'}] logic worker unavailable: ${detail}${tail ? ` (stderr: ${tail})` : ''}`);
        return { ok: false, reason: 'failed', detail };
    }
    if (worker.startedAt && !worker.announced) {
        worker.announced = true;
        const label = options.label || '?';
        const seconds = Math.round((Date.now() - worker.startedAt) / 1000);
        const rebuildError = worker.info && worker.info.rebuildError;
        if (rebuildError) {
            worker.degradedAt = Date.now();
            // One line rather than one per slot: every slot falls back for the same reason.
            logger.warn(`[AP:${label}] logic worker ready in ${seconds} s, answering sphere 1 only until the cause is fixed `
                + `(it tries again after ${Math.round(FAILURE_RETRY_MS / 60000)} minutes): ${rebuildError}`);
        } else {
            const slots = Object.values(worker.slots || {});
            const verified = slots.filter(s => s.verified).length;
            logger.info(`[AP:${label}] logic worker ready in ${seconds} s: ${verified}/${slots.length} slots verified against the multidata`);
            for (const [slot, s] of Object.entries(worker.slots || {})) {
                if (!s.verified) logger.warn(`[AP:${label}] slot ${slot} answers sphere 1 only: ${s.reason}`);
            }
        }
    }
    return { ok: true, worker };
}

// The reply only says why in a few words, so the specifics go to the log: once per seed and
// reason, since every `!ap next` on a room generated elsewhere would otherwise repeat it.
const noted = new Set();
function noteOnce(options, seedName, why) {
    const key = `${seedName}|${why.reason}`;
    if (noted.has(key)) return;
    noted.add(key);
    logger.info(`[AP:${options.label || '?'}] exact logic unavailable for seed ${seedName}: ${why.detail}`);
}

function stopAll() {
    if (current.worker) current.worker.stop();
    current.worker = null;
    current.key = null;
    current.seedName = null;
}

/**
 * Start the worker for a seed in the background, for a room that has just connected, so the first
 * `!ap next` after a restart finds it ready. A worker already serving another seed is left alone:
 * only one runs, and taking it from a room somebody is using would cost them the minute instead.
 */
function prewarm(seedName, options = {}) {
    if (!installDir() || !seedName) return;
    acquire(seedName, { label: options.label, prewarm: true }).catch(() => {});
}

/** Stop the worker if it is the one serving this seed, for when the last watch on it goes. */
function release(seedName) {
    if (seedName && current.seedName === seedName) stopAll();
}

let lastSettings = null;
const settingsListeners = new Set();

/**
 * Hear when the install or its Python changes, for anything that holds back after a failure: the
 * monitor's `!ap trackerhide` read waits out a back-off otherwise.
 * @returns {() => void} unsubscribe
 */
function onSettingsChanged(fn) {
    settingsListeners.add(fn);
    return () => { settingsListeners.delete(fn); };
}

/**
 * For the monitor to call whenever an archipelago* setting is saved. Blanking the install stops a
 * running worker there and then rather than at the next `!ap next`, and a changed install or
 * Python forgets earlier failures, so the fix is tried straight away instead of in ten minutes.
 * @returns {boolean} whether the install or the Python changed since the last call
 */
function configChanged() {
    const settings = `${installDir()}|${String(config.archipelagoPython || '').trim()}`;
    const changed = lastSettings !== null && settings !== lastSettings;
    if (changed) {
        failures.clear();
        pythons.clear();
    }
    lastSettings = settings;
    if (!installDir()) stopAll();
    if (changed) {
        for (const fn of [...settingsListeners]) {
            try {
                fn();
            } catch (err) {
                logger.warn(`a settings listener threw: ${err.message || err}`);
            }
        }
    }
    return changed;
}

module.exports = {
    acquire,
    prewarm,
    readReceivers,
    locateSeed,
    findGeneration,
    findSeedNumber,
    hostPlayersDir,
    seedSnapshot,
    keptMultidata,
    frozenPythonVersion,
    resolvePython,
    LogicWorker,
    release,
    configChanged,
    onSettingsChanged,
    stopAll,
    // For the tests, which swap in a fake worker and a fake install, and reset between cases.
    _deps: deps,
    _reset() {
        stopAll();
        failures.clear();
        generationSearches.clear();
        snapshotNotes.clear();
        pythons.clear();
        noted.clear();
        lastSettings = null;
    }
};
