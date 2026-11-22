// helpers/logSecrets.js: the values no log may carry, read from the local config.
//
// The bug: secrets() read the config once, so a Calibre password or a Tautulli key set through /config
// while the bot ran (configStore's writeOverride changes the live config object) reached both logs as
// typed until a restart.
//
// Every config module is a fake put in require.cache before logSecrets first requires it, so the real
// config/keys.js, plex.js and config.js are never loaded. Fake values only.

const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

function fake(rel, values) {
	const file = require.resolve(rel);
	const m = new Module(file);
	m.filename = file;
	m.loaded = true;
	m.exports = { ...values };
	require.cache[file] = m;
	return m.exports;
}

const KEYS = { botToken: 'fake-bot-token-for-tests-000000', geminiApiKey: 'fake-gemini-key-for-tests' };
const PLEX = { token: 'fakePlexTokenForTests', homeOwnerToken: 'fakeHomeTokenForTests' };
const CONFIG = { tautulliApiKey: 'fakeTautulliKeyForTests000000000', calibrePassword: '' };
const keys = fake('../config/keys.js', KEYS);
const plex = fake('../config/plex.js', PLEX);
const config = fake('../config/config.js', CONFIG);
const logSecrets = require('../helpers/logSecrets.js');

test.afterEach(() => {
	Object.assign(keys, KEYS);
	Object.assign(plex, PLEX);
	Object.assign(config, CONFIG);
	logSecrets._reset();
});

test('each of the six values of 8 characters or more reads [redacted], and a shorter one stays as typed', () => {
	config.calibrePassword = 'fake-calibre-password';
	const line = [KEYS.botToken, KEYS.geminiApiKey, PLEX.token, PLEX.homeOwnerToken, CONFIG.tautulliApiKey, 'fake-calibre-password'].join(' | ');
	assert.strictEqual(logSecrets.redact(`sent ${line}`), `sent ${Array(6).fill('[redacted]').join(' | ')}`);
	config.calibrePassword = 'seven77';
	assert.strictEqual(logSecrets.redact('login seven77 refused'), 'login seven77 refused');
});

test('a Calibre password or a Tautulli key set while the bot runs is redacted from the next line on', () => {
	assert.strictEqual(logSecrets.redact('the first line'), 'the first line');
	config.calibrePassword = 'fake-calibre-set-later';
	assert.strictEqual(logSecrets.redact('pw fake-calibre-set-later'), 'pw [redacted]');
	config.tautulliApiKey = 'fakeTautulliKeySetLater0000000000';
	assert.strictEqual(logSecrets.redact('key fakeTautulliKeySetLater0000000000'), 'key [redacted]');
	assert.strictEqual(logSecrets.redact(`old ${CONFIG.tautulliApiKey}`), `old ${CONFIG.tautulliApiKey}`, 'the replaced key is no secret any more');
	plex.homeOwnerToken = undefined;
	assert.ok(!logSecrets.secrets().includes(PLEX.homeOwnerToken));
});

test('the list is built again only when one of the six values changed', () => {
	const first = logSecrets.secrets();
	assert.strictEqual(logSecrets.secrets(), first);
	keys.geminiApiKey = 'fake-gemini-key-replaced';
	const second = logSecrets.secrets();
	assert.notStrictEqual(second, first);
	assert.ok(second.includes('fake-gemini-key-replaced'));
	assert.strictEqual(logSecrets.secrets(), second);
});

test('_reset makes the next call read config modules a test put in place since', () => {
	assert.ok(logSecrets.secrets().includes(PLEX.token));
	fake('../config/plex.js', { token: 'fakePlexTokenSwapped0', homeOwnerToken: '' });
	logSecrets._reset();
	const now = logSecrets.secrets();
	assert.ok(now.includes('fakePlexTokenSwapped0') && !now.includes(PLEX.token), JSON.stringify(now.length));
	require.cache[require.resolve('../config/plex.js')].exports = plex;
});
