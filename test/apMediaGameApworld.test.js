// P6's health note (spec 5.6): an installed plex_media.apworld that is not the bot's own build shows
// at the end of the health detail, after any problems, as plain text for !diag's code block; the
// status never changes for it, so the health monitor sends no DM. Each case clears apworldBuild's
// cache of the installed file's answer, which is keyed by its size and mtime.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const build = require('../helpers/apworldBuild.js');
const contracts = require('../helpers/apMediaContracts.js');
const { createGame, createApMediaStore, fakeMonitor, quietLogger, baseConfig, setup, linkSlot, OWNER, FRIEND } = require('./helpers/apMediaHarness.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), `plexbot-test-apmedia-apworld-${process.pid}-`));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const BUILT = build.buildApworld();
const MANIFEST = `${contracts.APWORLD_NAME}/archipelago.json`;
const WANT = contracts.WORLD_VERSION;
const TAIL = ': /apmedia apworld';
const WAITING = '0 slots, waiting to start';
let made = 0;

/** The members of a stored zip, as buildApworld writes them. */
function members(buf) {
	return build.readZipDirectory(buf).map((e) => {
		const start = e.localOffset + 30 + buf.readUInt16LE(e.localOffset + 26) + buf.readUInt16LE(e.localOffset + 28);
		return { name: e.name, data: Buffer.from(buf.subarray(start, start + e.compressedSize)) };
	});
}

function rezip(change) {
	const list = change(members(BUILT.buffer));
	return build._internal.zipStore(list.map(({ name, data }) => ({ name, data, crc: build.crc32(data) })));
}

const withManifest = (edit) => rezip((list) => list.map((m) => {
	if (m.name !== MANIFEST) return m;
	return { name: m.name, data: Buffer.from(JSON.stringify(edit(JSON.parse(m.data.toString('utf8'))))) };
}));

const changing = (...names) => rezip((list) => list.map((m) => (names.includes(m.name) ? { name: m.name, data: Buffer.concat([m.data, Buffer.from('\n# changed\n')]) } : m)));

/** An Archipelago folder holding this file as custom_worlds/plex_media.apworld, or none. */
function install(buffer = null) {
	made += 1;
	const dir = path.join(TMP, `install-${made}`);
	fs.mkdirSync(path.join(dir, 'custom_worlds'), { recursive: true });
	if (buffer) fs.writeFileSync(build.installedApworldPath(dir), buffer);
	return dir;
}

function game(dir, config = {}, store = createApMediaStore()) {
	build._internal.resetInstalledCache();
	return createGame({ store, monitor: fakeMonitor({}, null), config: baseConfig({ archipelagoInstallDir: dir, ...config }), logger: quietLogger(), commandLog: { recordEvent() {} } });
}

const note = (text) => `the installed plex_media.apworld ${text}${TAIL}`;

test('the bot\'s own build installed adds nothing, and neither does a blank install folder', () => {
	assert.deepStrictEqual(game(install(BUILT.buffer)).health(), { status: 'ok', detail: WAITING });
	for (const dir of ['', '   ', undefined]) assert.deepStrictEqual(game(dir).health(), { status: 'ok', detail: WAITING }, JSON.stringify(dir));
});

test('a build with files that differ names how many, in the singular for one', () => {
	const two = BUILT.files.filter((name) => name.endsWith('.py')).slice(0, 2);
	assert.deepStrictEqual(game(install(changing(...two))).health(), { status: 'ok', detail: `${WAITING}; ${note(`is world ${WANT} with 2 files that differ from the bot's`)}` });
	assert.deepStrictEqual(game(install(changing(two[0]))).health(), { status: 'ok', detail: `${WAITING}; ${note(`is world ${WANT} with 1 file that differs from the bot's`)}` });
});

test('another world version, or none, names both versions', () => {
	assert.strictEqual(game(install(withManifest((m) => ({ ...m, world_version: '0.3.0' })))).health().detail, `${WAITING}; ${note(`is world 0.3.0, the bot's is ${WANT}`)}`);
	assert.strictEqual(game(install(withManifest(({ world_version: _, ...m }) => m))).health().detail, `${WAITING}; ${note(`has no world version, the bot's is ${WANT}`)}`);
});

test('a version from the installed file is plain text: a backtick reads as a quote, and a long one is cut', () => {
	assert.strictEqual(game(install(withManifest((m) => ({ ...m, world_version: '0.3.`0' })))).health().detail, `${WAITING}; ${note(`is world 0.3.'0, the bot's is ${WANT}`)}`);
	const long = game(install(withManifest((m) => ({ ...m, world_version: 'v'.repeat(100) })))).health().detail;
	assert.strictEqual(long, `${WAITING}; ${note(`is world ${'v'.repeat(59)}\u2026, the bot's is ${WANT}`)}`);
	assert.ok(!long.includes('`'));
});

test('no file, a file that is not a zip, and one that cannot be read each say so, with the code when there is one', (t) => {
	assert.strictEqual(game(install()).health().detail, `${WAITING}; no plex_media.apworld is installed in Archipelago${TAIL}`);
	assert.strictEqual(game(install(Buffer.from('not a zip at all'))).health().detail, `${WAITING}; ${note('cannot be read')}`);
	const dir = install(changing(BUILT.files[0]));
	const file = path.resolve(build.installedApworldPath(dir));
	const real = fs.readFileSync;
	t.mock.method(fs, 'readFileSync', (target, ...rest) => {
		if (path.resolve(String(target)) === file) throw Object.assign(new Error('locked by another program'), { code: 'EBUSY' });
		return real(target, ...rest);
	});
	assert.strictEqual(game(dir).health().detail, `${WAITING}; ${note('cannot be read (EBUSY)')}`);
});

test('the note never changes the status: it follows the problems, and a disabled or missing feature gets none', () => {
	const dir = install(withManifest((m) => ({ ...m, world_version: '0.3.0' })));
	const store = createApMediaStore();
	store.bindings.put({ watchId: 0, slot: 'Zack', userId: OWNER, state: 'refused', stateDetail: { reason: 'InvalidSlot', errors: [] } });
	const sick = game(dir, {}, store).health();
	assert.deepStrictEqual(sick, {
		status: 'error',
		detail: `1 slot refused (Zack: InvalidSlot); ${note(`is world 0.3.0, the bot's is ${WANT}`)}`,
		problems: [{ key: 'refused:0::zack:InvalidSlot', text: '`Zack` refused by its room (`InvalidSlot`)' }],
	});
	assert.deepStrictEqual(game(dir, { apMediaEnabled: false }).health(), { status: 'disabled', detail: 'apMediaEnabled is off (/config \u2192 AP Media)' });
	assert.strictEqual(game(dir, { archipelagoEnabled: false }).health().status, 'missing');
	assert.ok(!game(dir, { archipelagoEnabled: false }).health().detail.includes('apworld'));
});

test('a running game\'s detail ends with the note too', async (t) => {
	const dir = install(changing(BUILT.files[0]));
	build._internal.resetInstalledCache();
	const h = await setup(t, { config: { archipelagoInstallDir: dir } });
	await linkSlot(h, { user: FRIEND });
	assert.deepStrictEqual(h.game.health(), { status: 'ok', detail: `1 slot, 1 connected, no linked accounts; ${note(`is world ${WANT} with 1 file that differs from the bot's`)}` });
});
