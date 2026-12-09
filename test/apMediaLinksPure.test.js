// helpers/apMediaLinks.js: the DeathLink and TrapLink texts and the trap names on either side
// (spec 07-wave4.md 7.1, 7.2).

const test = require('node:test');
const assert = require('node:assert');
const links = require('../helpers/apMediaLinks.js');

const kindOf = (name) => links.trapLinkKind(name).kind;

test('every name this world sends maps back: Freeze Trap to Buffering, Rights Expired\'s alias to Intermission', () => {
	assert.deepStrictEqual({ ...links.TRAP_LINK_OUT }, {
		buffering: 'Freeze Trap',
		rights_expired: 'Paralyze Trap',
		commercial_break: 'Cutscene Trap',
		shuffle_mode: 'Confusion Trap',
		rewind: 'Teleport Trap',
		intermission: 'Stun Trap',
		slow_motion: 'Slow Trap',
	});
	for (const [kind, name] of Object.entries(links.TRAP_LINK_OUT)) {
		const back = links.trapLinkKind(name);
		assert.strictEqual(back.known, true, name);
		assert.strictEqual(back.kind, kind === 'rights_expired' ? 'intermission' : kind, name);
	}
	assert.ok(Object.isFrozen(links.TRAP_LINK_OUT) && Object.isFrozen(links.TRAP_LINK_IN));
});

test('the SMW 0.6.8 names map as the table says, and no name comes in as Rights Expired', () => {
	assert.deepStrictEqual(['Freeze Trap', 'Frozen Trap'].map(kindOf), ['buffering', 'buffering']);
	assert.deepStrictEqual(['Chaos Control Trap', 'Paralyze Trap', 'Stun Trap'].map(kindOf), ['intermission', 'intermission', 'intermission']);
	assert.deepStrictEqual(['Ice Trap', 'Iceland Trap', 'Buffering'].map(kindOf), ['buffering', 'buffering', 'buffering']);
	assert.strictEqual(kindOf('Time Stop Trap'), 'intermission');
	assert.ok(!Object.values(links.TRAP_LINK_IN).includes('rights_expired'));
	assert.deepStrictEqual(links.trapLinkKind('Rights Expired'), { kind: 'commercial_break', known: true });
});

test('an unknown name or none comes in as the default, a Commercial Break, with known false', () => {
	assert.strictEqual(links.TRAP_LINK_DEFAULT, 'commercial_break');
	for (const name of ['Ice Physics Trap', '', null, undefined, 'Trap', 'constructor', 'Constructor Trap', 'toString']) {
		assert.deepStrictEqual(links.trapLinkKind(name), { kind: 'commercial_break', known: false }, String(name));
	}
});

test('case, spaces, punctuation and a missing Trap do not matter', () => {
	for (const name of ['freeze trap', 'FREEZE TRAP', 'Freeze', ' Freeze-Trap ', 'freezetrap']) assert.strictEqual(kindOf(name), 'buffering', name);
	assert.strictEqual(kindOf('Slow Motion'), 'slow_motion');
	assert.strictEqual(kindOf('Reverse Controls Trap'), 'shuffle_mode');
	assert.strictEqual(kindOf('Random Teleport Trap'), 'rewind');
	assert.strictEqual(links.linkWord('Chaos Control Trap'), 'chaoscontrol');
	assert.strictEqual(links.linkWord('Trap Door'), 'trapdoor');
});

test('every word of the table maps to one of the six kinds a link can bring', () => {
	const kinds = new Set(['buffering', 'intermission', 'slow_motion', 'shuffle_mode', 'commercial_break', 'rewind']);
	for (const [word, kind] of Object.entries(links.TRAP_LINK_IN)) {
		assert.match(word, /^[a-z]+$/, word);
		assert.ok(kinds.has(kind), `${word} -> ${kind}`);
	}
	assert.strictEqual(Object.keys(links.TRAP_LINK_IN).length, 57);
});

test('the causes a death carries are one line of plain text, the title cut to 80', () => {
	assert.strictEqual(links.walkoutCause('Zack', 'The Matrix (1999)', 40 * 60000 + 5000), 'Zack walked out of The Matrix (1999) at 40:05.');
	assert.strictEqual(links.voiceCause('Zack', 'Hey Jude', 'skip', 72000), 'Zack lost Hey Jude to a skip at 1:12.');
	assert.strictEqual(links.voiceCause('Zack', 'Hey Jude', 'stop', 72000), 'Zack lost Hey Jude to a stop at 1:12.');
	assert.strictEqual(links.voiceCause('Zack', 'Hey Jude', 'kick', 3723000), 'Zack lost Hey Jude at 1:02:03 when the bot was disconnected.');
	assert.strictEqual(links.voiceCause('Zack', 'Hey Jude', 'natural', 72000), null);
	const long = 'x'.repeat(100);
	assert.strictEqual(links.walkoutCause('Zack', long, 0), `Zack walked out of ${'x'.repeat(79)}\u2026 at 0:00.`);
	assert.strictEqual(links.voiceCause('Zack', 'Two\nlines *here*', 'skip', 2000), 'Zack lost Two lines *here* to a skip at 0:02.');
});

test('deathReason: the source and the cause on one line, cut to 100', () => {
	assert.strictEqual(links.deathReason('Alice', 'Alice fell in a pit'), 'DeathLink from Alice: Alice fell in a pit');
	assert.strictEqual(links.deathReason('Alice', ''), 'DeathLink from Alice.');
	assert.strictEqual(links.deathReason('Alice', null), 'DeathLink from Alice.');
	const reason = links.deathReason('Alice', 'y'.repeat(300));
	assert.strictEqual([...reason].length, 100);
	assert.ok(reason.endsWith('\u2026'));
	assert.strictEqual(links.deathReason('Al\tice', 'fell\r\ninto lava'), 'DeathLink from Al ice: fell into lava');
});

test('plainText drops control characters and runs of space and cuts by code point', () => {
	assert.strictEqual(links.plainText('  a\u0000b\n\nc  ', 10), 'a b c');
	assert.strictEqual(links.plainText('\u{1F480}'.repeat(5), 3), '\u{1F480}\u{1F480}\u2026');
	assert.strictEqual(links.plainText(undefined, 5), '');
	assert.strictEqual(links.clock(59999), '0:59');
});

test('the link tags are the two the room routes by', () => {
	assert.strictEqual(links.DEATH_LINK_TAG, 'DeathLink');
	assert.strictEqual(links.TRAP_LINK_TAG, 'TrapLink');
	assert.strictEqual(links.TRAP_NAME_MAX, 60);
});

test('the six names an SMW 0.6.8 player sends: Ice, Stun, Literature and Reverse map, Timer and Thwimp take the default (W4-check C14)', () => {
	assert.deepStrictEqual(['Ice Trap', 'Stun Trap', 'Literature Trap', 'Reverse Trap'].map((name) => links.trapLinkKind(name)), [
		{ kind: 'buffering', known: true },
		{ kind: 'intermission', known: true },
		{ kind: 'commercial_break', known: true },
		{ kind: 'shuffle_mode', known: true },
	]);
	for (const name of ['Timer Trap', 'Thwimp Trap']) assert.deepStrictEqual(links.trapLinkKind(name), { kind: 'commercial_break', known: false }, name);
});
