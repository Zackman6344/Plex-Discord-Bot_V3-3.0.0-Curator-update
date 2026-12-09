// The game half of the per-slot switches (spec 5.1, 2.10).

const test = require('node:test');
const assert = require('node:assert');
const { setup, linkSlot, settledPosts, slotData, SLOT } = require('./helpers/apMediaHarness.js');
const switchRegistry = require('../helpers/apMediaSwitches.js');

const ON = `Skip Intro now counts as heard for \`${SLOT}\`.`;
const switchEvents = (h) => h.events.filter((e) => e.kind === 'apmedia-switch');

async function strictSlot(t, sd = slotData({ timesanity_strict: true })) {
	const h = await setup(t, { sd });
	const key = await linkSlot(h);
	await settledPosts(h);
	return { h, key };
}

test('a switch is off and nothing is stored until it is set, and setting it twice answers already', async (t) => {
	const { h, key } = await strictSlot(t);
	assert.deepStrictEqual(h.store.bindings.get(key).switches, {});
	assert.deepStrictEqual(h.game.switches(key), {
		ok: true,
		slot: SLOT,
		rows: switchRegistry.SWITCHES.map((s) => ({ name: s.name, label: s.label, short: s.short, help: s.help, on: false, from: 'default' })),
	});
	assert.deepStrictEqual(h.game.switches(key).rows.map((r) => r.name), ['intro', 'played', 'waiting', 'playlists', 'deathlink', 'traplink', 'control', 'stops']);
	assert.deepStrictEqual(await h.game.setSwitch(key, 'skip-intro', 'on', { by: '42' }), { ok: true, message: ON, name: 'intro', on: true });
	assert.deepStrictEqual(h.store.bindings.get(key).switches, { intro: true });
	assert.deepStrictEqual(switchEvents(h).map(({ slot, name, on, by }) => ({ slot, name, on, by })), [{ slot: SLOT, name: 'intro', on: true, by: '42' }]);
	assert.deepStrictEqual(await h.game.setSwitch(key, 'intro', true), { ok: true, message: `\`intro\` is already on for \`${SLOT}\`.`, name: 'intro', on: true });
	assert.strictEqual(switchEvents(h).length, 1);
	const off = await h.game.setSwitch(key, 'intro', '0');
	assert.strictEqual(off.message, `Skip Intro no longer counts as heard for \`${SLOT}\`: an intro jumped over leaves a gap again.`);
	assert.deepStrictEqual(h.store.bindings.get(key).switches, { intro: false });
	assert.deepStrictEqual(h.game.status(key).bindings[0].switches.map(({ name, on, from }) => ({ name, on, from })), [
		{ name: 'intro', on: false, from: 'switch' },
		{ name: 'played', on: false, from: 'default' },
		{ name: 'waiting', on: false, from: 'default' },
		{ name: 'playlists', on: false, from: 'default' },
		{ name: 'deathlink', on: false, from: 'default' },
		{ name: 'traplink', on: false, from: 'default' },
		{ name: 'control', on: false, from: 'default' },
		{ name: 'stops', on: false, from: 'default' },
	]);
});

test('a switch on a slot without Timesanity Strict says it changes nothing there', async (t) => {
	const { h, key } = await strictSlot(t, slotData({}));
	const set = await h.game.setSwitch(key, 'intro', 'yes');
	assert.strictEqual(set.message, `${ON} \`${SLOT}\` does not use Timesanity Strict, so this changes nothing for it.`);
	assert.strictEqual(h.game.status(key).bindings[0].switches[0].on, true);
});

test('setSwitch refuses an unknown slot, an unknown name and a missing on or off', async (t) => {
	const { h, key } = await strictSlot(t);
	const p = h.config.commandPrefix || '!';
	assert.deepStrictEqual(await h.game.setSwitch('nope', 'intro', true), { ok: false, message: 'There is no such Plex Media slot.' });
	assert.deepStrictEqual(await h.game.setSwitch(key, 'outro', true), { ok: false, message: 'There is no switch called `outro`. The switches: intro, played, waiting, playlists, deathlink, traplink, control, stops.' });
	assert.deepStrictEqual(await h.game.setSwitch(key, 'intro', 'maybe'), { ok: false, message: `Say \`on\` or \`off\`: \`${p}apmedia switch intro on|off [slot]\`.` });
	assert.deepStrictEqual(h.store.bindings.get(key).switches, {});
	assert.deepStrictEqual(h.game.switches('nope'), { ok: false, message: 'There is no such Plex Media slot.' });
	assert.deepStrictEqual([h.game.switchName('Skip Intro'), h.game.switchName('INTRO'), h.game.switchName('outro')], ['intro', 'intro', null]);
});

test('switch names and aliases are unique, and none reads as another followed by an on or off word', () => {
	const words = switchRegistry.SWITCHES.flatMap((s) => [s.name, ...s.aliases]);
	assert.strictEqual(new Set(words).size, words.length);
	for (const word of words) {
		for (const onOff of ['on', 'off', 'yes', 'no', 'true', 'false']) {
			assert.ok(!words.includes(switchRegistry.switchWord(word + onOff)), `${word} ${onOff}`);
		}
	}
	assert.deepStrictEqual(switchRegistry.effective({ name: 'x', seed: () => true }, {}, {}), { on: true, from: 'seed' });
	assert.deepStrictEqual(switchRegistry.effective({ name: 'x', seed: () => true }, { x: false }, {}), { on: false, from: 'switch' });
});

// --- the link switches (spec 07-wave4.md 7.1-7.3, 02-interfaces.md 2.10) ----------------------

const { FRIEND } = require('./helpers/apMediaHarness.js');

const LINKED = { death_link: true, death_link_grace: 10, trap_link: true, plex_control: 'also_stop' };
const view = (h, key, name) => h.game.switches(key).rows.find((r) => r.name === name);

test('a 0.5.0 seed turns the link switches on from the YAML for the owner, and never Plex control for a friend', async (t) => {
	const owner = await setup(t, { sd: slotData(LINKED) });
	const key = await linkSlot(owner);
	assert.deepStrictEqual(owner.game.switches(key).rows.slice(4).map(({ name, on, from }) => [name, on, from]), [
		['deathlink', true, 'seed'], ['traplink', true, 'seed'], ['control', true, 'seed'], ['stops', true, 'seed'],
	]);
	assert.strictEqual(view(owner, key, 'control').help, switchRegistry.switchNamed('control').help);
	const friend = await setup(t, { sd: slotData(LINKED) });
	const fkey = await linkSlot(friend, { user: FRIEND });
	assert.deepStrictEqual(friend.game.switches(fkey).rows.slice(4).map(({ name, on, from }) => [name, on, from]), [
		['deathlink', true, 'seed'], ['traplink', true, 'seed'], ['control', false, 'default'], ['stops', false, 'default'],
	]);
	const note = ' The seed asks for it; turn it on with /apmedia switch.';
	assert.strictEqual(view(friend, fkey, 'control').help, `${switchRegistry.switchNamed('control').help}${note}`);
	assert.strictEqual(view(friend, fkey, 'stops').help, `${switchRegistry.switchNamed('stops').help}${note}`);
	assert.strictEqual(view(friend, fkey, 'deathlink').help, switchRegistry.switchNamed('deathlink').help);
});

test('the one-switch view of a link switch carries its warnings; intro\'s view keeps its own help', async (t) => {
	const h = await setup(t, { config: { apMediaVoiceTraps: false, apMediaVoiceCredit: false, apMediaPlexControl: false } });
	const key = await linkSlot(h);
	const reg = (name) => switchRegistry.switchNamed(name);
	assert.strictEqual(view(h, key, 'deathlink').help, `${reg('deathlink').help} Voice traps are off on this server, so a death from the room leaves the bot's voice alone for now. The bot's voice counts for nothing on this server, so a song skipped there sends no death.`);
	assert.strictEqual(view(h, key, 'traplink').help, `${reg('traplink').help} Voice traps are off on this server, so only Buffering and Rights Expired go out, and only a freeze trap comes in, as Buffering, for now.`);
	assert.strictEqual(view(h, key, 'control').help, `${reg('control').help} The owner has it off for this server (\`apMediaPlexControl\`), so nothing reaches your Plex player for now. Voice traps are off on this server, so no trap reaches your Plex player for now.`);
	assert.strictEqual(view(h, key, 'stops').help, reg('stops').help);
	assert.strictEqual(view(h, key, 'intro').help, reg('intro').help, 'a slot without Timesanity Strict: the warn stays on the reply');
	const set = await h.game.setSwitch(key, 'traplink', 'on');
	assert.strictEqual(set.message, `TrapLink is on for \`${SLOT}\`. Voice traps are off on this server, so only Buffering and Rights Expired go out, and only a freeze trap comes in, as Buffering, for now.`);
});

test('control and stops need homeOwnerToken to go on, an off never; a seed value already on answers already', async (t) => {
	const blank = await setup(t, { game: { plexConfig: { homeOwnerToken: '  ' } } });
	const key = await linkSlot(blank);
	for (const name of ['control', 'stops']) {
		assert.deepStrictEqual(await blank.game.setSwitch(key, name, 'on'), { ok: false, message: 'Plex control needs `homeOwnerToken` in config/plex.js.' });
		assert.strictEqual((await blank.game.setSwitch(key, name, 'off')).message, `\`${name}\` is already off for \`${SLOT}\`.`);
	}
	const set = await setup(t, { sd: slotData(LINKED), game: { plexConfig: { homeOwnerToken: 'x' } } });
	const skey = await linkSlot(set);
	assert.deepStrictEqual(await set.game.setSwitch(skey, 'plex control', 'on'), { ok: true, message: `\`control\` is already on for \`${SLOT}\`.`, name: 'control', on: true });
	const off = await set.game.setSwitch(skey, 'stops', 'off');
	assert.deepStrictEqual(off, { ok: true, message: `Plex stops are off for \`${SLOT}\`.`, name: 'stops', on: false });
	assert.deepStrictEqual(set.store.bindings.get(skey).switches, { stops: false }, 'D30: the switch turns off what the YAML turned on');
});
