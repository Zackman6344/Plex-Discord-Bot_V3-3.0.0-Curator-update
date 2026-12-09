// app/utils.js's quitter in a real process. A Commercial Break's Plex pause has been answered and
// is still to be read back when the quit comes (SIGINT, as the single-instance pipe emits it), so
// the Plex control's stop() lifts it with a play, here to a loopback stand-in for PMS. On Windows a
// process.exit straight after that play's fetch died on a libuv assertion (UV_HANDLE_CLOSING in
// src\win\async.c, exit code 3221226505, 0xC0000409) in 26 runs of 26. A 100 ms wait before
// process.exit still let 2 quits of 438 abort, and 3 of 100 with 6 quits running at once; with the
// quit's 500 ms wait, 595 quits of 595 exited with 0, 200 of them with 6 at once (2026-12-09).
//
// Harness: the test runs this file again as the child, PLEXBOT_QUIT_PORT naming the stand-in's
// port. The child runs app/utils.js's start() with every module it requires swapped in
// require.cache (no discord.js login, stand-ins for config/keys.js and config/plex.js, nothing that
// writes data/), the real helpers/apMediaPlexControl.js over the real createPms, whose fetch sends
// pms.test and nothing else to the stand-in, and a stand-in game whose stop() answers the control's
// stop(), as helpers/apMediaGame.js's does. The quit comes 50 ms after PMS answered the pause.

const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PORT_ENV = 'PLEXBOT_QUIT_PORT';
const QUIT_AFTER_PAUSE_MS = 50;

function child(port) {
	const fs = require('node:fs');
	const stub = (rel, exports) => {
		const file = require.resolve(path.join(ROOT, rel));
		require.cache[file] = { id: file, filename: file, loaded: true, exports };
		return file;
	};
	const keys = { botToken: 'not-a-token' };
	const plexFile = { hostname: 'pms.test', port: 32400, token: '', homeOwnerToken: '' };
	const configFiles = [stub('config/keys.js', keys), stub('config/plex.js', plexFile)];

	class FakeClient {
		login() { return Promise.resolve(); }
		destroy() {}
	}
	class FakeBot {
		constructor() { this.songQueue = []; }
		stop() {}
		destroy() {}
	}
	const discord = require.resolve('discord.js');
	require.cache[discord] = { id: discord, filename: discord, loaded: true, exports: { Client: FakeClient, GatewayIntentBits: {}, Partials: {} } };
	const logger = {
		info() {},
		warn() {},
		debug() {},
		error: (...args) => fs.writeSync(2, `logged: ${args.map(String).join(' ')}\n`),
	};
	stub('config/config.js', {});
	stub('app/bot.js', FakeBot);
	stub('app/music.js', () => {});
	stub('helpers/logger.js', logger);
	stub('helpers/commandLog.js', { recordEvent() {} });
	stub('helpers/processPriority.js', { bindToConfig() {} });
	stub('helpers/voiceHealth.js', { bindToConfig() {} });
	stub('helpers/discordRetry.js', { restOptions: () => ({}) });
	stub('helpers/eventServer.js', { stopEventServer() {} });
	stub('helpers/healthMonitor.js', { stopHealthMonitor() {} });
	stub('helpers/kometaTheater.js', { stopKometaTheater() {} });
	stub('helpers/archipelagoMonitor.js', { detachArchipelagoMonitor() {} });
	stub('helpers/restartHandoff.js', { endAll() {} });
	stub('helpers/calibreIndex.js', { instance: () => ({ stop() {} }) });

	const { createPms } = require('../helpers/apMediaPlex.js');
	const { createPlexControl } = require('../helpers/apMediaPlexControl.js');
	let pauseAnswered = null;
	const paused = new Promise((resolve) => {
		pauseAnswered = resolve;
	});
	const fetchImpl = (url, init) => {
		const u = new URL(url);
		if (u.host !== 'pms.test:32400') return Promise.reject(new Error(`a request for ${u.host}`));
		const answer = fetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, init);
		if (u.pathname === '/player/playback/pause') answer.then(() => pauseAnswered());
		return answer;
	};
	const pms = createPms({ loadConfig: () => ({ hostname: 'pms.test', port: 32400, token: 'BOT-TOKEN-test-0001', homeOwnerToken: 'OWNER-TOKEN-test-0001' }), fetchImpl });
	const ctl = createPlexControl({ pms, logger });
	stub('helpers/apMediaGame.js', { stop: () => ctl.stop() });
	const utils = require('../app/utils.js');

	// The live bot's gateway holds the process open until its exit. The deadline ends a child whose
	// test process was killed, which would otherwise run on.
	setInterval(() => {}, 1000);
	setTimeout(() => process.exit(70), 20000).unref();

	const session = {
		sessionId: 'sess-1', sessionKey: '12', accountId: 1, ratingKey: 2001, type: 'movie', state: 'playing',
		viewOffset: 600000, duration: 8160000, at: Date.now(), terminateId: 'sess-1', showKey: null,
		player: { machineIdentifier: 'htpc-1', product: 'Plex HTPC', platform: 'Windows', platformVersion: '10', version: '1.71.1', title: 'Living Room', local: true },
	};
	ctl.apply('commercial_break', { session, userId: '100000000000000001', slot: 'ZackPlex' });
	paused.then(() => setTimeout(() => {
		utils.start();
		const intact = configFiles.every((file, i) => require.cache[file].exports === [keys, plexFile][i]);
		fs.writeSync(1, `config ${intact}\nquit ${Date.now()}\n`);
		process.emit('SIGINT');
	}, QUIT_AFTER_PAUSE_MS));
}

function parent() {
	const test = require('node:test');
	const assert = require('node:assert');
	const http = require('node:http');
	const { spawn } = require('node:child_process');

	const RUNS = 3;
	const CHILD_LIMIT_MS = 15000;

	// PMS on loopback: one Plex HTPC row whose state follows the pause and play sent to it. Every
	// answer closes its connection, so the lifting play opens a fresh one.
	function standIn() {
		const pms = { state: 'playing', hits: [] };
		pms.server = http.createServer((req, res) => {
			const { pathname } = new URL(req.url, 'http://127.0.0.1');
			pms.hits.push(pathname);
			res.setHeader('Connection', 'close');
			if (pathname === '/status/sessions') {
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({ MediaContainer: { size: 1, Metadata: [{
					ratingKey: '2001', type: 'movie', viewOffset: 600000, duration: 8160000, sessionKey: '12',
					User: { id: '1', title: 'Owner' },
					Player: { machineIdentifier: 'htpc-1', product: 'Plex HTPC', platform: 'Windows', platformVersion: '10', version: '1.71.1', title: 'Living Room', state: pms.state, local: true },
					Session: { id: 'sess-1', location: 'lan' },
				}] } }));
				return;
			}
			if (pathname === '/player/playback/pause') pms.state = 'paused';
			if (pathname === '/player/playback/play') pms.state = 'playing';
			res.end('');
		});
		return pms;
	}

	function quitChild(port) {
		return new Promise((resolve) => {
			const env = { ...process.env, [PORT_ENV]: String(port) };
			delete env.NODE_TEST_CONTEXT;
			const proc = spawn(process.execPath, [__filename], { cwd: ROOT, env, windowsHide: true });
			let out = '';
			let err = '';
			proc.stdout.on('data', (d) => { out += d; });
			proc.stderr.on('data', (d) => { err += d; });
			const limit = setTimeout(() => proc.kill(), CHILD_LIMIT_MS);
			proc.on('exit', (code, signal) => {
				clearTimeout(limit);
				resolve({ code, signal, out, err, exitAt: Date.now() });
			});
		});
	}

	test(`a quit right after the play that lifts a Plex pause exits with 0, in each of ${RUNS} runs`, { timeout: RUNS * CHILD_LIMIT_MS + 10000 }, async () => {
		const runs = [];
		for (let run = 1; run <= RUNS; run++) {
			const pms = standIn();
			await new Promise((resolve) => pms.server.listen(0, '127.0.0.1', resolve));
			try {
				const r = await quitChild(pms.server.address().port);
				runs.push({ ...r, hits: pms.hits, state: pms.state });
			} finally {
				pms.server.close();
				pms.server.closeAllConnections();
			}
		}
		const seen = JSON.stringify(runs.map((r) => ({ code: r.code, signal: r.signal, err: r.err.trim() })));
		assert.deepStrictEqual(runs.map((r) => [r.code, r.signal]), runs.map(() => [0, null]), seen);
		for (const [i, r] of runs.entries()) {
			const what = `run ${i + 1}`;
			assert.strictEqual(r.err, '', what);
			assert.match(r.out, /^config true$/m, `${what}: only the stand-ins of config/keys.js and config/plex.js were loaded`);
			assert.deepStrictEqual(r.hits, ['/status/sessions', '/player/playback/pause', '/player/playback/play'], `${what}: the lifting play went out`);
			assert.strictEqual(r.state, 'playing', what);
			const quitAt = Number((r.out.match(/^quit (\d+)$/m) || [])[1]);
			assert.ok(r.exitAt - quitAt < 3000, `${what}: exited once the play answered, ${r.exitAt - quitAt} ms after the quit`);
		}
	});
}

if (process.env[PORT_ENV]) child(Number(process.env[PORT_ENV]));
else parent();
