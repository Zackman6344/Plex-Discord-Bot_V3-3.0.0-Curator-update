// The hint ping, driven end to end: a real client against the stand-in server, a real claim
// store, and assertions on what actually reaches a channel or a DM.
//
// The unit tests next door cover the store's arithmetic. What this file is for is the ordering
// that arithmetic depends on — that the backlog present at first connect is absorbed silently,
// and that a hint arriving afterwards is the only thing anyone hears about.

const test = require('node:test');
const assert = require('node:assert');

const { useTempStores, startFakeServer, closeServer, fakeDiscord, waitFor } = require('./helpers/apServer.js');
const stores = useTempStores('hintpings');

const claims = require('../helpers/archipelagoClaims.js');
const hintStore = require('../helpers/archipelagoHints.js');
const monitor = require('../helpers/archipelagoMonitor.js');
const config = require('../config/config.js');

const SEED = 'Seed_HINTS';

function hint(over) {
    return Object.assign({
        receiving_player: 2, finding_player: 1, location: 5000,
        item: 77, found: false, entrance: '', item_flags: 0, status: 0
    }, over || {});
}

// The releases store keeps a heard release in memory under its watch and seed, which the next
// connect() would restore: a release test would leave slot 2 done for every test after it.
function resetStores() {
    claims.reset();
    hintStore.reset();
    require('../helpers/archipelagoReleases.js').reset();
    stores.cleanup();
}

/** Bring a watch up against a stand-in room and wait for the first hint read to land. */
async function connect(t, { hints, apSlot = 'SlotA', slotInfo = {} }) {
    const server = await startFakeServer({ slots: ['SlotA', 'SlotB'], seedName: SEED, watchSlot: 1, hints, slotInfo });
    const discord = fakeDiscord();

    const saved = {};
    for (const k of Object.keys(config)) if (k.startsWith('archipelago')) saved[k] = config[k];

    config.archipelagoEnabled = true;
    config.archipelagoRoomUrl = '';
    config.archipelagoHost = '127.0.0.1';
    config.archipelagoPort = server.port;
    config.archipelagoSlot = apSlot;
    config.archipelagoChannelId = 'chan-1';

    monitor.startArchipelagoMonitor(discord.client);

    t.after(async () => {
        config.archipelagoEnabled = false;
        monitor.applyConfig();
        Object.assign(config, saved);
        await closeServer(server.wss);
        resetStores();
    });

    // The hint read is answered after Connected, so wait for the store rather than the socket.
    await waitFor(() => hintStore.isSeeded(SEED), 'the hint baseline to be seeded');
    return { server, discord };
}

test('the backlog present at first connect pings nobody', async (t) => {
    resetStores();
    // Twenty outstanding hints against slot 1, which is the shape the live room actually had.
    const backlog = Array.from({ length: 20 }, (_, i) => hint({ location: 6000 + i }));
    const { discord } = await connect(t, { hints: { 1: backlog } });

    claims.claim({ watchId: 0, slot: 'SlotA', userId: 'u1' });
    claims.setHintPings(0, 'SlotA', 'channel');

    // Nothing announced: the claim was made after the baseline, and the baseline is silent
    // regardless. Twenty pings of pure backlog is the failure this guards.
    const pings = discord.posted.filter(p => String(p.content || '').includes('waiting on'));
    assert.strictEqual(pings.length, 0);
    assert.strictEqual(discord.dms.length, 0);
});

test('a listed hint carries its location id and the finding slot number', async (t) => {
    resetStores();
    await connect(t, { hints: { 1: [hint({ location: 6100 })] } });

    const rows = await waitFor(() => {
        const list = monitor.listHints(0);
        return list && list.length === 1 ? list : null;
    }, 'the hint row');
    assert.strictEqual(rows[0].location, 6100);
    assert.strictEqual(rows[0].findingPlayer, 1);
    assert.strictEqual(rows[0].finder, 'SlotA');
});

test('a hint placed after the baseline reaches the finder in the channel', async (t) => {
    resetStores();
    const { server, discord } = await connect(t, { hints: { 1: [hint({ location: 1 })] } });

    claims.claim({ watchId: 0, slot: 'SlotA', userId: 'u1' });
    claims.setHintPings(0, 'SlotA', 'channel');

    // SlotA is the finder: somebody wants an item out of their world.
    server.sendPacket({
        cmd: 'SetReply',
        key: '_read_hints_0_1',
        value: [hint({ location: 1 }), hint({ location: 2, status: 30 })]
    });

    const ping = await waitFor(
        () => discord.posted.find(p => String(p.content || '').includes('waiting on')),
        'the hint ping'
    );

    assert.match(ping.content, /<@u1>/, 'the claimant is mentioned');
    assert.match(ping.content, /priority/, 'status 30 is called out');
    // Same mention discipline as every other send: an explicit whitelist, nothing parsed.
    assert.deepStrictEqual(ping.allowedMentions, { parse: [], users: ['u1'] });

    // Replayed on the next connect, it must not fire again.
    const before = discord.posted.length;
    server.sendPacket({ cmd: 'SetReply', key: '_read_hints_0_1', value: [hint({ location: 2, status: 30 })] });
    await new Promise(r => setTimeout(r, 250));
    assert.strictEqual(discord.posted.length, before, 'a hint is announced once, ever');
});

test('off is the default, so an unopted claim hears nothing', async (t) => {
    resetStores();
    const { server, discord } = await connect(t, { hints: { 1: [hint({ location: 1 })] } });

    // Claimed, but never opted in.
    claims.claim({ watchId: 0, slot: 'SlotA', userId: 'u1' });

    server.sendPacket({ cmd: 'SetReply', key: '_read_hints_0_1', value: [hint({ location: 42 })] });
    await new Promise(r => setTimeout(r, 250));

    assert.strictEqual(discord.posted.filter(p => String(p.content || '').includes('waiting on')).length, 0);
    assert.strictEqual(discord.dms.length, 0);
});

test('dm keeps it out of the channel entirely', async (t) => {
    resetStores();
    const { server, discord } = await connect(t, { hints: { 1: [hint({ location: 1 })] } });

    claims.claim({ watchId: 0, slot: 'SlotA', userId: 'u1' });
    claims.setHintPings(0, 'SlotA', 'dm');

    server.sendPacket({ cmd: 'SetReply', key: '_read_hints_0_1', value: [hint({ location: 99 })] });

    const dm = await waitFor(() => discord.dms[0], 'the direct message');
    assert.strictEqual(dm.userId, 'u1');
    assert.match(dm.payload.content, /waiting on/);
    // Choosing dm was a choice to keep this out of the channel; falling back there would undo it.
    assert.strictEqual(discord.posted.filter(p => String(p.content || '').includes('waiting on')).length, 0);
});

test('the finder is pinged, not the receiver', async (t) => {
    resetStores();
    const { server, discord } = await connect(t, { hints: { 1: [hint({ location: 1 })] } });

    // SlotB is the one waiting; SlotA is the one who has to go and dig it out.
    claims.claim({ watchId: 0, slot: 'SlotB', userId: 'receiver' });
    claims.setHintPings(0, 'SlotB', 'channel');
    claims.claim({ watchId: 0, slot: 'SlotA', userId: 'finder' });
    claims.setHintPings(0, 'SlotA', 'channel');

    server.sendPacket({
        cmd: 'SetReply',
        key: '_read_hints_0_1',
        value: [hint({ location: 777, finding_player: 1, receiving_player: 2 })]
    });

    const ping = await waitFor(
        () => discord.posted.find(p => String(p.content || '').includes('waiting on')),
        'the hint ping'
    );
    // The receiver placed the hint and already knows. Only the finder can act on it.
    assert.match(ping.content, /<@finder>/);
    assert.ok(!ping.content.includes('<@receiver>'), 'the person who asked is not notified');
});

const GAMES = (finder) => ({ 1: { name: 'SlotA', game: finder, type: 1 }, 2: { name: 'SlotB', game: 'ChecksFinder', type: 1 } });
const pingAt = (discord, where) => discord.posted.find(p => String(p.content || '').includes(`it is at Location#${where}`));

test('a game\'s describer adds its line under the hint ping, in the channel and in a DM alike', async (t) => {
    resetStores();
    const asked = [];
    const answers = { 2: '  Open: this check is at 30m.  ', 3: 'x'.repeat(301), 4: '   ', 5: null, 6: 42 };
    const off = monitor.setGameDescriber('Plex Media', {
        hint: (q) => {
            asked.push(q);
            return q.location in answers ? answers[q.location] : `In a DM: ${q.location}`;
        }
    });
    t.after(off);
    const { server, discord } = await connect(t, { hints: { 1: [hint({ location: 1 })] }, slotInfo: GAMES('Plex Media') });

    claims.claim({ watchId: 0, slot: 'SlotA', userId: 'u1' });
    claims.setHintPings(0, 'SlotA', 'channel');
    server.sendPacket({
        cmd: 'SetReply',
        key: '_read_hints_0_1',
        value: [2, 3, 4, 5, 6].map(location => hint({ location, status: location === 2 ? 30 : 0 }))
    });
    await waitFor(() => [2, 3, 4, 5, 6].every(where => pingAt(discord, where)), 'five hint pings');

    const lines = (where) => pingAt(discord, where).content.split('\n');
    assert.match(lines(2)[0], /^<@u1> .*is waiting on .* it is at Location#2 \*\*\(priority\)\*\*\.$/);
    assert.deepStrictEqual(lines(2).slice(1), ['Open: this check is at 30m.']);
    assert.deepStrictEqual(lines(3).slice(1), ['x'.repeat(300)], 'cut to 300 characters');
    for (const where of [4, 5, 6]) assert.strictEqual(lines(where).length, 1, `location ${where}: no line for a blank or non-string answer`);
    assert.deepStrictEqual(pingAt(discord, 2).allowedMentions, { parse: [], users: ['u1'] });
    assert.deepStrictEqual(asked.find(q => q.location === 2), { watchId: 0, seedName: SEED, team: 0, slot: 'SlotA', slotId: 1, location: 2, status: 30 });

    claims.setHintPings(0, 'SlotA', 'dm');
    server.sendPacket({ cmd: 'SetReply', key: '_read_hints_0_1', value: [hint({ location: 7 })] });
    const dm = await waitFor(() => discord.dms[0], 'the direct message');
    assert.deepStrictEqual(dm.payload.content.split('\n').slice(1), ['In a DM: 7']);
    assert.match(dm.payload.content.split('\n')[0], /^\u{1F50E} `SlotB` is waiting on/u);
});

test('a slot of another game pings as before, and a describer that throws leaves the ping as it was', async (t) => {
    resetStores();
    const asked = [];
    const off = monitor.setGameDescriber('Plex Media', { hint: (q) => { asked.push(q); return 'never shown'; } });
    t.after(off);
    const { server, discord } = await connect(t, { hints: { 1: [hint({ location: 1 })] }, slotInfo: GAMES('Lingo') });
    claims.claim({ watchId: 0, slot: 'SlotA', userId: 'u1' });
    claims.setHintPings(0, 'SlotA', 'channel');
    server.sendPacket({ cmd: 'SetReply', key: '_read_hints_0_1', value: [hint({ location: 2 })] });
    const plain = await waitFor(() => pingAt(discord, 2), 'the hint ping');
    assert.strictEqual(plain.content.split('\n').length, 1);
    assert.deepStrictEqual(asked, [], 'the Plex Media describer is never asked about a Lingo slot');
    off();

    const logger = require('../helpers/logger.js');
    const warned = [];
    const realWarn = logger.warn;
    logger.warn = (...args) => warned.push(args.join(' '));
    t.after(() => { logger.warn = realWarn; });
    t.after(monitor.setGameDescriber('Lingo', { hint: () => { throw new Error('boom'); } }));
    server.sendPacket({ cmd: 'SetReply', key: '_read_hints_0_1', value: [hint({ location: 3 })] });
    const thrown = await waitFor(() => pingAt(discord, 3), 'the hint ping after a throw');
    assert.strictEqual(thrown.content, plain.content.replace('Location#2', 'Location#3'));
    assert.ok(warned.includes('[AP] the Lingo describer threw: boom'), warned.join('\n'));
});

test('listHints rows carry the hint status, avoid and done, and a goal of the receiver makes done true', async (t) => {
    resetStores();
    const old = hint({ location: 13 });
    delete old.status;
    const { server } = await connect(t, {
        hints: { 1: [hint({ location: 10, status: 20 }), hint({ location: 11, status: 30 }), hint({ location: 12, receiving_player: 1 }), old] }
    });
    const rows = await waitFor(() => {
        const list = monitor.listHints(0);
        return list && list.length === 4 ? list : null;
    }, 'the hint rows');
    const at = (list, location) => {
        const r = list.find(row => row.location === location);
        return [r.status, r.avoid, r.done, r.priority];
    };
    assert.deepStrictEqual(at(rows, 10), [20, true, false, false]);
    assert.deepStrictEqual(at(rows, 11), [30, false, false, true]);
    assert.deepStrictEqual(at(rows, 12), [0, false, false, false]);
    assert.deepStrictEqual(at(rows, 13), [0, false, false, false], 'a hint with no status reads as unspecified');

    server.sendGoal(2);
    const after = await waitFor(() => {
        const list = monitor.listHints(0);
        return list && list.find(row => row.location === 10).done ? list : null;
    }, 'done after the receiver\'s goal');
    assert.deepStrictEqual([10, 11, 12, 13].map(location => at(after, location)[2]), [true, true, false, true]);
});

// The Plex Media game reads these two for a slot of its own: a released slot shows no collected
// marks, and a waiting-on mark leaves out a receiver nothing can help any more.
const releaseOf = (slot) => ({ cmd: 'PrintJSON', type: 'Release', team: 0, slot, data: [{ text: `Player ${slot} (Team #1) has released all remaining items from their world.` }] });

test('slotFinished reads a slot\'s goal and release off the watch, by any spelling, and null for a slot or a watch it does not know', async (t) => {
    resetStores();
    const { server } = await connect(t, { hints: { 1: [hint({ location: 1 })] } });
    assert.deepStrictEqual(monitor.slotFinished(0, 'SlotB'), { goaled: false, released: false });
    server.sendPacket(releaseOf(2));
    const released = await waitFor(() => {
        const finished = monitor.slotFinished(0, 'slotb');
        return finished && finished.released ? finished : null;
    }, 'the release');
    assert.deepStrictEqual(released, { goaled: false, released: true });
    server.sendGoal(1);
    await waitFor(() => monitor.slotFinished(0, 'SlotA').goaled, 'the goal');
    assert.deepStrictEqual(monitor.slotFinished(0, ' SlotA '), { goaled: true, released: false });
    assert.deepStrictEqual(monitor.slotFinished('0', 'SlotB'), { goaled: false, released: true }, 'a watch id as text');
    assert.strictEqual(monitor.slotFinished(0, 'Nobody'), null);
    assert.strictEqual(monitor.slotFinished(9, 'SlotB'), null);
});

test('doneSlots holds the slots that goaled or released and each item-link group all of whose members did', async (t) => {
    resetStores();
    const slotInfo = {
        3: { name: 'Link', game: 'ChecksFinder', type: 2, group_members: [2] },
        4: { name: 'Pair', game: 'ChecksFinder', type: 2, group_members: [1, 2] }
    };
    const { server } = await connect(t, { hints: { 1: [hint({ location: 1 })] }, slotInfo });
    const done = () => [...monitor.doneSlots(0)].sort((a, b) => a - b);
    assert.deepStrictEqual(done(), []);
    server.sendPacket(releaseOf(2));
    await waitFor(() => monitor.doneSlots(0).has(2), 'the release');
    assert.deepStrictEqual(done(), [2, 3], 'the group whose one member released, not the one still waiting on slot 1');
    server.sendGoal(1);
    await waitFor(() => monitor.doneSlots(0).has(1), 'the goal');
    assert.deepStrictEqual(done(), [1, 2, 3, 4]);
    assert.strictEqual(monitor.doneSlots(9), null);
});

// The bug: escapeMarkdown leaves a masked link [text](url) working, and its maskedLink option escapes
// only the first of several. The Plex Media world names its items and locations after titles a
// player writes into their YAML, so a hint DM or a claim ping showed a clickable link as the bot.
test('item and location names reach a ping as text, every masked link escaped', () => {
    resetStores();
    const body = monitor.hintPingBody({
        asker: 'SlotB', item: '[Free](https://evil.example/a)',
        where: 'Watch [x](https://evil.example/b) [y](https://evil.example/c)', slot: 'SlotA', priority: true
    });
    assert.doesNotMatch(body, /(^|[^\\])\[(Free|x|y)\]\(/);
    assert.match(body, /is waiting on \*\*\\\[Free\]\(https:\/\/evil\.example\/a\)\*\* from your world `SlotA` .* it is at Watch \\\[x\]\(https:\/\/evil\.example\/b\) \\\[y\]\(https:\/\/evil\.example\/c\) \*\*\(priority\)\*\*\.$/);

    claims.claim({ watchId: 7, slot: 'SlotA', userId: 'u1', pings: 'all' });
    const state = { watch: { id: 7 }, client: { slotNameFor: () => 'SlotA' } };
    const ping = monitor.pingFor(state, { receiving: 1, group: 'items', flags: 0, text: 'SlotB sent [Gift](https://evil.example/d) to SlotA ([y](https://evil.example/e))' });
    assert.strictEqual(ping.userId, 'u1');
    assert.doesNotMatch(ping.line, /(^|[^\\])\[(Gift|y)\]\(/);
    assert.match(ping.line, /^<@u1> `SlotA` .* SlotB sent \\\[Gift\]\(https:\/\/evil\.example\/d\) to SlotA \(\\\[y\]\(https:\/\/evil\.example\/e\)\)$/);
    resetStores();
});
