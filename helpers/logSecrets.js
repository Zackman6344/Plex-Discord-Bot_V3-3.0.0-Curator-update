// helpers/logSecrets.js
// The values no log may carry, read from the local config: the bot token, the Gemini key, the Plex
// server token and the owner's Plex Home token, the Tautulli key and the Calibre password, each of 8
// characters or more. helpers/commandLog.js and helpers/logger.js put [redacted] in their place.
//
// /config sets the Tautulli key and the Calibre password on the live config object while the bot
// runs, so every call reads the six values again off the config modules, and the list is built anew
// only when one of them changed. The config files are required only inside secrets(), on the first
// line either log writes, and nothing here logs: logger.js redacts every line through this file, so a
// log line from here would come back through it.

const FIELDS = [['keys', 'botToken'], ['keys', 'geminiApiKey'], ['plex', 'token'], ['plex', 'homeOwnerToken'], ['config', 'tautulliApiKey'], ['config', 'calibrePassword']];

let sources = null;
let values = [];
let redactions = [];

function load(file) {
	try {
		return require(file);
	} catch (_) {
		return null; // not configured yet
	}
}

/** Values that must never reach a log, as the local config holds them now. */
function secrets() {
	if (!sources) sources = { keys: load('../config/keys.js'), plex: load('../config/plex.js'), config: load('../config/config.js') };
	const now = FIELDS.map(([source, field]) => (sources[source] ? sources[source][field] : undefined));
	if (now.length !== values.length || now.some((value, i) => value !== values[i])) {
		values = now;
		redactions = now.filter((value) => typeof value === 'string' && value.length >= 8);
	}
	return redactions;
}

/** The text with every secret replaced by [redacted]. */
function redact(text) {
	let out = String(text);
	for (const secret of secrets()) {
		if (out.includes(secret)) out = out.split(secret).join('[redacted]');
	}
	return out;
}

/** Tests: require the config modules again at the next call, after a test put its own in place. */
function _reset() {
	sources = null;
	values = [];
	redactions = [];
}

module.exports = { secrets, redact, _reset };
