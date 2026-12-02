// test/helpers/apServer.js
//
// The stand-in Archipelago server the suite drives the real client against, plus the fake Discord
// client and temp-file plumbing that went with it.
//
// Four test files carried their own copy and they had already drifted: one sent no `seed_name`,
// another sent its own, the fake Discord channels differed in whether they pushed `{id, content}`
// or the raw payload, and only some cleaned up the files they wrote. A protocol change on the bot
// side meant finding and fixing four near-identical fakes.
//
// Not named *.test.js, so `node --test test/*.test.js` does not try to run it.

const os = require('node:os');
const fs = require('node:fs');
const pathMod = require('node:path');
const { WebSocketServer } = require('ws');

/**
 * Point every Archipelago store at its own temp file for this process.
 * Call before requiring any helper, since each reads its path at module load.
 * @returns {{paths: Object, cleanup: () => void}}
 */
function useTempStores(prefix) {
    const file = (name) => pathMod.join(os.tmpdir(), `plexbot-test-${prefix}-${name}-${process.pid}.json`);
    const paths = {
        claims: file('claims'),
        watches: file('watches'),
        goals: file('goals'),
        roles: file('roles'),
        hints: file('hints'),
        catchup: file('catchup'),
        next: file('next'),
        releases: file('releases'),
        trackerhide: file('trackerhide')
    };
    process.env.PLEXBOT_AP_CLAIMS_FILE = paths.claims;
    process.env.PLEXBOT_AP_WATCHES_FILE = paths.watches;
    process.env.PLEXBOT_AP_GOALS_FILE = paths.goals;
    process.env.PLEXBOT_AP_ROLES_FILE = paths.roles;
    process.env.PLEXBOT_AP_HINTS_FILE = paths.hints;
    process.env.PLEXBOT_AP_CATCHUP_FILE = paths.catchup;
    process.env.PLEXBOT_AP_NEXT_FILE = paths.next;
    process.env.PLEXBOT_AP_RELEASES_FILE = paths.releases;
    process.env.PLEXBOT_AP_TRACKERHIDE_FILE = paths.trackerhide;

    return {
        paths,
        cleanup() {
            // The durable stores (releases, trackerhide) also leave an hourly `.bak` beside their file.
            for (const p of Object.values(paths)) {
                for (const f of [p, `${p}.bak`]) {
                    try { fs.unlinkSync(f); } catch (_) {}
                }
            }
        }
    };
}

/**
 * A server that completes the RoomInfo -> Connect -> Connected handshake.
 * @param {Object} [options]
 * @param {string[]} [options.slots]     slot names, numbered from 1 in order
 * @param {Object}   [options.aliases]   slot name -> display alias. Defaults to the name, but a
 *   test that cares whether the bot reads `name` or `alias` must set a DIFFERENT one, or both
 *   fields carry the same string and the assertion passes either way.
 * @param {string}   [options.seedName]  RoomInfo.seed_name; the goal tally keys on it
 * @param {number}   [options.watchSlot] which slot the connecting client is told it is
 * @param {boolean}  [options.refuse]    answer Connect with ConnectionRefused instead. setRefuse()
 *   on the result changes it for the next Connect.
 * @param {Object}   [options.hints]     slot number -> Hint[], answered to the data-storage Get.
 *   Left out, the Get goes unanswered exactly as before, so a test that does not care about
 *   hints sees no Retrieved and nothing downstream of one fires.
 * @param {boolean}  [options.answerGet] answer EVERY key of the data-storage Get: hints from
 *   `hints`, goal statuses from `statuses`, null for the rest. This is what sets the client's
 *   roomStateReadAt, which a catch-up waits for. Off by default so existing tests see no change.
 * @param {Object}   [options.statuses]  slot number -> client status (30 = goal), read by
 *   answerGet. Held by reference, so a test can change it between connects.
 * @param {Object}   [options.slotInfo]  Connected.slot_info, e.g. an item-link group as
 *   `{3: {name: 'Link', game: 'X', type: 2, group_members: [1, 2]}}`
 * @returns {Promise<{wss, port, sendPacket, sendItem, sendItemSend, sendGoal, setRefuse, received,
 *   stored, answerSets}>} `stored` is data storage as `Set` left it; answerSets(false) stops the
 *   SetReply a `want_reply` asks for, as a socket that drops before the answer would
 */
function startFakeServer(options = {}) {
    const {
        slots = ['SlotA', 'SlotB'],
        aliases = {},
        seedName = 'Seed_TEST',
        watchSlot = 1,
        refuse = false,
        hints = null,
        answerGet = false,
        statuses = {},
        slotInfo = {}
    } = options;

    const wss = new WebSocketServer({ port: 0 });   // 0 = let the OS pick, so a busy port cannot flake
    const received = [];
    const stored = {};
    let answeringSets = true;
    let live = null;
    let refusing = refuse;

    wss.on('connection', (socket) => {
        live = socket;
        const send = (packets) => socket.send(JSON.stringify(packets));
        send([{ cmd: 'RoomInfo', games: [], datapackage_checksums: {}, password: false, seed_name: seedName }]);

        socket.on('message', (raw) => {
            for (const packet of JSON.parse(raw.toString())) {
                received.push(packet);
                // As MultiServer does it: the stored value, else the packet's default, goes through
                // each operation in turn, and only a setter that asked hears back.
                if (packet.cmd === 'Set') {
                    const has = Object.prototype.hasOwnProperty.call(stored, packet.key);
                    const original = has ? stored[packet.key] : (packet.default === undefined ? 0 : packet.default);
                    let value = original;
                    for (const op of packet.operations || []) {
                        if (op.operation === 'replace') value = op.value;
                    }
                    stored[packet.key] = value;
                    if (packet.want_reply && answeringSets) {
                        send([{ cmd: 'SetReply', key: packet.key, value, original_value: original, slot: watchSlot }]);
                    }
                    continue;
                }
                // Answer the data-storage read the client makes on connect, but only for the
                // keys this test actually supplied. Answering everything would fire the hint and
                // status paths in tests that are about neither.
                if (packet.cmd === 'Get' && answerGet) {
                    const keys = {};
                    for (const key of packet.keys || []) {
                        const hint = /_read_hints_\d+_(\d+)$/.exec(key);
                        const status = /^_read_client_status_\d+_(\d+)$/.exec(key);
                        if (hint) keys[key] = (hints && hints[Number(hint[1])]) || [];
                        else if (status) keys[key] = statuses[Number(status[1])] ?? 0;
                        else keys[key] = null;
                    }
                    send([{ cmd: 'Retrieved', keys }]);
                    continue;
                }
                if (packet.cmd === 'Get' && hints) {
                    const keys = {};
                    for (const key of packet.keys || []) {
                        const match = /_read_hints_\d+_(\d+)$/.exec(key);
                        if (match && hints[Number(match[1])]) keys[key] = hints[Number(match[1])];
                    }
                    if (Object.keys(keys).length > 0) send([{ cmd: 'Retrieved', keys }]);
                    continue;
                }
                if (packet.cmd !== 'Connect') continue;
                if (refusing) {
                    send([{ cmd: 'ConnectionRefused', errors: ['InvalidSlot'] }]);
                    continue;
                }
                send([{
                    cmd: 'Connected',
                    team: 0,
                    slot: watchSlot,
                    players: slots.map((name, i) => ({ team: 0, slot: i + 1, name, alias: aliases[name] || name })),
                    slot_info: slotInfo,
                    missing_locations: [],
                    checked_locations: []
                }]);
            }
        });
    });

    return new Promise((resolve) => wss.on('listening', () => resolve({
        wss,
        port: wss.address().port,
        received,
        stored,
        answerSets: (value) => { answeringSets = !!value; },
        sendPacket: (packet) => live.send(JSON.stringify([packet])),
        // No data package is loaded, so an item_name part renders its own text: this keeps a test
        // about the path under test rather than about name resolution.
        sendItem: (receiving, flags, name = 'Progressive Sword') => live.send(JSON.stringify([{
            cmd: 'PrintJSON', type: 'ItemSend', receiving,
            item: { item: 1, location: 2, player: watchSlot, flags },
            data: [
                { text: 'Watcher sent ' },
                { type: 'item_name', text: name, flags },
                { text: ' onward' }
            ]
        }])),
        // An ItemSend shaped the way the server composes one, with its own sender and location,
        // so each call has a distinct catch-up key (sendItem above always uses location 2).
        sendItemSend: ({ receiving, sender = watchSlot, location, item = 1, flags = 0 }) => live.send(JSON.stringify([{
            cmd: 'PrintJSON', type: 'ItemSend', receiving,
            item: { item, location, player: sender, flags },
            data: receiving === sender
                ? [{ type: 'player_id', text: String(sender) }, { text: ' found their ' },
                    { type: 'item_id', text: String(item), player: receiving, flags },
                    { text: ' (' }, { type: 'location_id', text: String(location), player: sender }, { text: ')' }]
                : [{ type: 'player_id', text: String(sender) }, { text: ' sent ' },
                    { type: 'item_id', text: String(item), player: receiving, flags }, { text: ' to ' },
                    { type: 'player_id', text: String(receiving) }, { text: ' (' },
                    { type: 'location_id', text: String(location), player: sender }, { text: ')' }]
        }])),
        setRefuse: (value) => { refusing = !!value; },
        sendGoal: (slot, text = `Player ${slot} (Team #1) has completed their goal.`) => live.send(JSON.stringify([{
            cmd: 'PrintJSON', type: 'Goal', team: 0, slot, data: [{ text }]
        }]))
    })));
}

function closeServer(wss) {
    return new Promise((resolve) => {
        for (const socket of wss.clients) socket.terminate();
        wss.close(resolve);
    });
}

/**
 * A Discord client stub that records whole payloads, so mention suppression can be asserted and
 * not just the text.
 */
function fakeDiscord() {
    const posted = [];
    const dms = [];
    return {
        posted,
        dms,
        client: {
            channels: {
                fetch: async (id) => ({
                    id,
                    send: async (payload) => { posted.push(payload); return {}; }
                })
            },
            // A hint ping set to `dm` never reaches a channel, so a test asserting it has to be
            // able to see the direct message instead.
            users: {
                fetch: async (id) => ({
                    id,
                    send: async (payload) => { dms.push({ userId: id, payload }); return {}; }
                })
            }
        }
    };
}

/** Poll until `predicate` returns something truthy, or fail saying what was being waited for. */
function waitFor(predicate, what, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const tick = () => {
            const hit = predicate();
            if (hit) return resolve(hit);
            if (Date.now() - started > timeoutMs) return reject(new Error(`timed out waiting for ${what}`));
            setTimeout(tick, 50);
        };
        tick();
    });
}

module.exports = { useTempStores, startFakeServer, closeServer, fakeDiscord, waitFor };
