import { ErrorCode } from "../src/protocol.ts";
import { ClientMessageID, GoGameMessageID, RoomMessageID, LegacyMsgTypeID } from "../src/protocol.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "buffer";
import { Session } from "../src/session.ts";
import { ByoyomiAnnouncements } from "../src/clock.ts";
import { encode } from "../src/wire.ts";
import * as game from "../src/game.ts";
import { actionsBlocked, blocked, boardAvailable } from "../src/state";
import type { NetMsg } from "../src/framing.ts";
import type { Transport } from "../src/transport.ts";

function setup() {
  const sounds: string[] = [];
  const sockets: {
    receive: (frame: NetMsg) => void;
    fail: (reason: string) => void;
    sent: { command: number; payload: Buffer }[];
    closed: boolean;
  }[] = [];
  const s = new Session({ onSound: name => sounds.push(name), connectionFactory: async (_host, _port, receive, fail) => {
    const socket = { receive, fail, sent: [] as { command: number; payload: Buffer }[], closed: false };
    sockets.push(socket);
    return {
      send(command, payload) { socket.sent.push({ command, payload: Buffer.from(payload) }); },
      close() { socket.closed = true; },
    } satisfies Transport;
  } });
  s.login("test", "password");
  const packet = (msgTypeID: number, fields: Parameters<typeof encode>[0]) =>
    ({ msgTypeID, flag: 0, rawProto: encode(fields) });
  const reply = (service: number, op: number, fields = {}) => s.receive(s.generation, {
    msgTypeID: LegacyMsgTypeID.MTID_CS_GATEWAYSERVER_PACKET, flag: 0, rawProto: game.encodeFgwMessage(42, service, op, fields, 63),
  });
  const authenticate = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    s.receive(s.generation, packet(2005, { 1: 0, 2: 42, 8: "token" }));
    s.receive(s.generation, packet(3005, { 3: [{ 1: 1, 21: "gateway", 22: 3001 }] }));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    reply(game.SVR_TYPE_FGW, ClientMessageID.MID_LOGIN_REQUEST, { 1: 0 });
    reply(game.GAME_SVR_MGR, RoomMessageID.RM_LOGIN_GAME_SVR_MGR_REQUEST, { 1: 0 });
  };
  const fields = () => reply(game.GAME_SVR_MGR, RoomMessageID.RM_FETCH_FIELD_CFG, { 1: [{ 1: 101, 2: 19, 3: 1200, 4: 3, 5: 60, 12: 1 }] });
  const restore = (finished = false, clock: { 7: number; 8?: number; 9: number } = { 7: 300, 8: 3, 9: 60 }) => reply(game.GAME_SVR, GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, {
    1: 0, 3: [{ 1: 42, 3: "Test", 6: 1, ...clock }],
    4: [{ 1: 1, 2: 3, 3: 3, 4: 1 }, { 1: 1, 2: 15, 3: 15, 4: 2 }],
    6: finished ? 5 : 3, 7: 23, 10: 202, 12: game.GAME_SVR, 13: 63,
    ...(finished ? { 15: { 1: 2, 3: 3 } } : {}),
  });
  const start = async () => {
    await authenticate(); fields(); reply(game.GAME_SVR_MGR, RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST, { 1: 1 });
    assert.equal(s.phase, "ready", s.status);
    s.match();
    reply(game.GAME_SVR, GoGameMessageID.GC_START_SET_PIECE_NOTIFY, { 6: 23, 7: 202, 9: [{ 1: 42, 6: 1 }] });
    s.play(3, 3); reply(game.GAME_SVR, GoGameMessageID.GC_SET_PIECE_NOTIFY, { 1: 3, 2: 3, 3: 1 });
  };
  return { s, sounds, sockets, reply, authenticate, fields, restore, start };
}

test("gateway loss preserves the board and rejoins through authentication and discovery in either order", async context => {
  const time = 100_000;
  context.mock.timers.enable({ apis: ["Date"], now: time * 1000 });
  for (const fieldsFirst of [true, false]) {
    const { s, sounds, sockets, reply, authenticate, fields, restore, start } = setup();
    try {
      await start();
      sounds.length = 0;
      s.clocks[1] = { main: 300, periods: 3, byoyomi: 60, at: time - 20 };
      s.clocks[2] = { main: 120, periods: 3, byoyomi: 60, at: time - 8 };
      const before = s.snapshot(), oldGateway = sockets[1];
      oldGateway.fail("Proxy connection closed (code 1011: TCP read failed)");
      const reconnecting = s.snapshot();
      assert.equal(reconnecting.phase, "reconnecting");
      assert.equal(reconnecting.status, "Proxy connection closed (code 1011: TCP read failed) reconnecting attempt 1");
      assert.deepEqual(reconnecting.stones, before.stones);
      assert.deepEqual(reconnecting.players, before.players);
      assert.deepEqual(reconnecting.clocks[1], before.clocks[1]);
      assert.deepEqual(reconnecting.clocks[2], { ...before.clocks[2], main: 112, at: time });
      assert.ok(boardAvailable(reconnecting));
      assert.ok(blocked(reconnecting)); assert.ok(actionsBlocked(reconnecting));
      assert.throws(() => s.play(4, 4));
      assert.ok(oldGateway.closed);
      oldGateway.receive({ msgTypeID: LegacyMsgTypeID.MTID_CS_GATEWAYSERVER_PACKET, flag: 0, rawProto: game.encodeFgwMessage(42, game.GAME_SVR, GoGameMessageID.GC_SET_PIECE_NOTIFY, { 1: 4, 2: 4, 3: 2 }) });
      assert.deepEqual(s.snapshot().stones, before.stones);
      await authenticate();
      if (fieldsFirst) fields();
      reply(game.GAME_SVR_MGR, RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST, { 1: 0, 2: game.GAME_SVR, 3: 63 });
      if (!fieldsFirst) fields();
      assert.equal(s.snapshot().phase, "reconnecting");
      assert.deepEqual(s.snapshot().stones, before.stones);
      assert.deepEqual(s.snapshot().clocks, reconnecting.clocks);
      const sync = sockets.at(-1)!.sent.filter(p => p.command === LegacyMsgTypeID.MTID_CS_GATEWAYSERVER_PACKET).map(p => game.decodeFgwMessage(p.payload)).find(([h]) => h.number(1) === GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST);
      assert.equal(sync?.[0].number(8), 63);
      restore();
      assert.equal(s.snapshot().phase, "playing");
      assert.equal(s.board.moves.length, 2);
      assert.deepEqual(sounds, ["stone"], "the opponent's recovered move plays once");
      restore();
      assert.deepEqual(sounds, ["stone"], "repeated snapshots stay silent");
      assert.ok(!blocked(s.snapshot()));
      sockets.at(-1)!.fail("Proxy connection closed");
      assert.match(s.snapshot().status, /attempt 1/);
    } finally { s.close(); }
  }
});

test("rejoining the same game announces the restored deduction after a long outage", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: 100_000_000 });
  const { s, sockets, reply, authenticate, fields, restore, start } = setup();
  const voices: string[] = [], speaker = new ByoyomiAnnouncements(name => voices.push(name));
  const update = () => speaker.update(s.snapshot());
  try {
    await start();
    reply(game.GAME_SVR, GoGameMessageID.GC_GAME_COUNTDOWN_NOTIFY, { 2: 0, 3: 3, 4: 60, 5: 42 });
    update();
    sockets[1].fail("Proxy connection closed");
    update();
    context.mock.timers.setTime(Date.now() + 25_000);
    await authenticate(); fields();
    reply(game.GAME_SVR_MGR, RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST, { 1: 0, 2: game.GAME_SVR, 3: 63 });
    restore(false, { 7: 0, 9: 23 });
    update();
    assert.deepEqual(voices, [], "a snapshot without a period count does not replace the baseline");
    restore(false, { 7: 0, 8: 2, 9: 23 });
    update(); update();
    assert.deepEqual(voices, ["periods-2"]);
  } finally { s.close(); }
});

test("timeouts and network errors retry with progress; close cancels retries and stale opens", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { s, sockets, start } = setup();
  try {
    await start();
    sockets[1].fail("Proxy connection closed");
    context.mock.timers.tick(15000);
    assert.match(s.snapshot().status, /reconnection timed out.*attempt 1/);
    context.mock.timers.tick(2000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.ok(sockets[2].closed, "late open from the timed out attempt is closed");
    assert.match(s.snapshot().status, /reconnecting attempt 2/);
    sockets.at(-1)!.fail("Proxy unreachable");
    assert.match(s.snapshot().status, /reconnection failed Proxy unreachable.*attempt 2/);
    const attempts = sockets.length;
    s.close();
    context.mock.timers.tick(60000);
    await Promise.resolve();
    assert.equal(s.snapshot().phase, "disconnected");
    assert.equal(sockets.length, attempts);
  } finally { s.close(); }
});

test("silent network stalls reconnect, and a game ending during the outage can be restored without a lock", async context => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { s, sockets, start, authenticate, reply, fields, restore } = setup();
  try {
    await start();
    context.mock.timers.tick(25000);
    assert.equal(s.snapshot().phase, "reconnecting");
    assert.ok(sockets[1].closed);
    await authenticate(); fields();
    reply(game.GAME_SVR_MGR, RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST, { 1: ErrorCode.NEC_LOCK_NOT_EXIST_ERR });
    assert.equal(s.snapshot().phase, "reconnecting");
    restore(true);
    assert.equal(s.snapshot().phase, "finished");
    assert.equal(s.snapshot().game_over, true);
    assert.equal(s.snapshot().result, "W+R");
    assert.equal(s.snapshot().status, "Result: W+R");
    assert.match(s.board.sgf(s.result), /RE\[W\+R\]/);
  } finally { s.close(); }
});

test("a failed connection open retries while preserving an unconfirmed stone until authoritative recovery", async () => {
  const { s, sockets, start } = setup();
  try {
    await start();
    s.board.passTurn(2);
    s.play(4, 4);
    const visible = s.snapshot().stones;
    s.connectionFactory = async () => { throw Error("offline"); };
    sockets[1].fail("Proxy connection closed");
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.deepEqual(s.snapshot().stones, visible);
    assert.match(s.snapshot().status, /reconnection failed login connection failed.*attempt 1/);
    assert.ok(blocked(s.snapshot()));
  } finally { s.close(); }
});

test("rejected synchronization retries and partial game events cannot unlock recovery", async () => {
  const { s, sockets, start, authenticate, fields, reply } = setup();
  try {
    await start(); sockets[1].fail("Proxy connection closed");
    await authenticate(); fields();
    reply(game.GAME_SVR_MGR, RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST, { 1: 0, 2: game.GAME_SVR, 3: 63 });
    reply(game.GAME_SVR, GoGameMessageID.GC_SET_GAME_END_NOTIFY, { 1: 0, 2: 2, 4: 3 });
    assert.equal(s.snapshot().phase, "reconnecting");
    reply(game.GAME_SVR, GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, { 1: 1 });
    assert.match(s.snapshot().status, /reconnection failed invalid protocol response/);
    assert.ok(blocked(s.snapshot()));
  } finally { s.close(); }
});

for (const failure of ["socket loss", "snapshot rejection", "snapshot timeout", "invalid snapshot move", "missing player"]) {
  test(`sequence recovery hands ${failure} to reconnect and accepts its restored snapshot`, async context => {
    context.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { s, sockets, start, authenticate, fields, restore, reply } = setup();
    try {
      await start();
      const oldGateway = sockets[1];
      reply(game.GAME_SVR, GoGameMessageID.GC_HEART_BEAT_REQUEST, { 3: { 1: s.synSeqId + 1 } });
      assert.ok(blocked(s.snapshot()));
      if (failure === "socket loss") oldGateway.fail("Proxy connection closed");
      else if (failure === "snapshot rejection") reply(game.GAME_SVR, GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, { 1: 123 });
      else if (failure === "invalid snapshot move" || failure === "missing player") {
        reply(game.GAME_SVR, GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, {
          1: 0, 3: [{ 1: failure === "missing player" ? 43 : 42, 6: 1 }],
          4: [{ 1: 1, 2: failure === "invalid snapshot move" ? 99 : 3, 3: 3, 4: 1 }],
          5: { 1: 1 }, 6: 3, 7: 23, 10: 202, 12: game.GAME_SVR, 13: 63,
        });
      }
      else {
        for (let step = 1; step <= 6; step++) {
          context.mock.timers.tick(5000);
          if (step < 6) reply(game.SVR_TYPE_FGW, ClientMessageID.MID_HEART_BEAT_REQUEST);
        }
        const fetches = oldGateway.sent.filter(packet => packet.command === LegacyMsgTypeID.MTID_CS_GATEWAYSERVER_PACKET)
          .map(packet => game.decodeFgwMessage(packet.payload))
          .filter(([header]) => header.number(1) === GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST);
        assert.equal(fetches.length, 3);
      }
      assert.equal(s.snapshot().phase, "reconnecting");
      assert.equal(s.snapshot().moves, 1, "a malformed replacement cannot overwrite the preserved game");
      assert.ok(oldGateway.closed);
      await authenticate(); fields();
      reply(game.GAME_SVR_MGR, 100115, { 1: 0, 2: game.GAME_SVR, 3: 63 });
      restore();
      assert.equal(s.phase, "playing");
      assert.equal(s.pending, false);
      assert.equal(s.board.moves.length, 2);
      assert.doesNotThrow(() => s.play(4, 4));
    } finally { s.close(); }
  });
}

async function ready(f: ReturnType<typeof setup>) {
  await f.authenticate();
  f.fields();
  f.reply(game.GAME_SVR_MGR, RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST, { 1: 1 });
}

test('fatal login rejections during matchmaking recovery return to login without more retries', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  for (const service of ['navigation', 'gateway', 'room-manager']) {
    const f = setup();
    try {
      await ready(f);
      f.sockets[1].fail('Offline');
      if (service === 'navigation') {
        for (let i = 0; i < 5; i++) await Promise.resolve();
        f.s.receive(f.s.generation, { msgTypeID: 2005, flag: 0,
          rawProto: encode({ 1: ErrorCode.NEC_USERNAME_PASSWORD_ERROR }) });
      } else {
        await f.authenticate();
        if (service === 'gateway') f.reply(game.SVR_TYPE_FGW, ClientMessageID.MID_LOGIN_REQUEST, { 1: -1 });
        else f.reply(game.GAME_SVR_MGR, RoomMessageID.RM_LOGIN_GAME_SVR_MGR_REQUEST, { 1: -1 });
      }
      assert.equal(f.s.snapshot().phase, 'error', service);
      assert.match(f.s.status, /incorrect credentials|gateway login status -1|room manager login failed/);
      assert.equal(f.s.fgwConnection, null);
      const sockets = f.sockets.length;
      context.mock.timers.tick(60000);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      assert.equal(f.sockets.length, sockets, service);
      assert.equal(f.s.snapshot().phase, 'error', service);
    } finally { f.s.close(); }
  }
});

test('matchmaking recovery restores a match assigned during the outage instead of starting another search', async () => {
  const f = setup();
  try {
    await ready(f); f.s.match(); f.sockets[1].fail('Offline');
    await f.authenticate(); f.fields();
    f.reply(game.GAME_SVR_MGR, RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST, { 1: 0, 2: game.GAME_SVR, 3: 63, 4: 23, 7: 202 });
    f.restore();
    assert.equal(f.s.snapshot().phase, 'playing');
    assert.equal(f.s.color, 1);
    assert.equal(f.s.spectating, false);
  } finally { f.s.close(); }
});

test('a server kick during matchmaking recovery is terminal', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const f = setup();
  try {
    await ready(f);
    f.sockets[1].fail('Offline'); await f.authenticate();
    f.reply(game.SVR_TYPE_FGW, ClientMessageID.MID_KICKOUT_NOTIFY, { 1: 51001 });
    const sockets = f.sockets.length;
    context.mock.timers.tick(60000);
    assert.equal(f.s.snapshot().phase, 'error');
    assert.equal(f.sockets.length, sockets);
    assert.equal(f.s.spectating, false);
  } finally { f.s.close(); }
});

for (const fieldsFirst of [true, false]) {
  test(`post-game reconnect stays silent and retains review until discovery completes (fields first: ${fieldsFirst})`, async () => {
    const { s, sockets, start, restore, authenticate, fields, reply } = setup();
    try {
      await start(); restore(true);
      const before = s.snapshot(), board = s.board;
      s.estimation = { phase: 'loading' };
      sockets[1].fail('Proxy connection closed');
      assert.equal(s.snapshot().phase, 'finished');
      assert.equal(s.snapshot().status, before.status);
      assert.equal(s.snapshot().estimation?.phase, 'loading');
      await authenticate();
      if (fieldsFirst) fields();
      // A stale lock must not reopen the completed room.
      reply(game.GAME_SVR_MGR, RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST, { 1: 0, 2: game.GAME_SVR, 3: 63 });
      if (!fieldsFirst) fields();
      assert.equal(s.phase, 'finished');
      assert.equal(s.snapshot().gameId, before.gameId);
      assert.equal(s.board, board);
      assert.deepEqual(s.snapshot().players, before.players);
      assert.equal(s.snapshot().gatewayAvailable, true);
      assert.equal(s.snapshot().estimation?.phase, 'loading');
      s.quitRoom();
      assert.equal(s.phase, 'ready');
      assert.equal(s.snapshot().gatewayAvailable, true);
    } finally { s.close(); }
  });
}

test('a failed post-game reconnect leaves the review intact without an error or retry', async () => {
  const { s, sockets, start, restore } = setup();
  try {
    await start(); restore(true);
    const before = s.snapshot();
    sockets[1].fail('Proxy connection closed');
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(sockets.length, 3, 'tries to reconnect without asking for credentials');
    sockets[2].fail('connection failed');
    assert.equal(s.phase, 'finished');
    assert.equal(s.snapshot().status, before.status);
    assert.equal(s.snapshot().notice, before.notice);
    assert.deepEqual(s.snapshot().stones, before.stones);
    s.quitRoom();
    assert.equal(s.phase, 'ready');
  } finally { s.close(); }
});

test('quitting during a background reconnect continues discovery for the lobby', async () => {
  const { s, sockets, start, restore, authenticate, fields, reply } = setup();
  try {
    await start(); restore(true);
    sockets[1].fail('Proxy connection closed');
    s.quitRoom();
    assert.equal(s.snapshot().game_over, false);
    await authenticate(); fields();
    reply(game.GAME_SVR_MGR, RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST, { 1: 1 });
    assert.equal(s.phase, 'ready');
    assert.equal(s.snapshot().gatewayAvailable, true);
  } finally { s.close(); }
});
