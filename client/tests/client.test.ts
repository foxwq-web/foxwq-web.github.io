import { ErrorCode } from "../src/protocol.ts";
import { GAME_SVR, GAME_SVR_MGR, GoGameMessageID, RoomMessageID, SVR_TYPE_FGW, LegacyMsgTypeID } from "../src/protocol.ts";
import { setupFoxGame } from './fox-game.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'buffer';
import { Board } from '../src/board.ts';
import { encode, decode, signed, readVarint } from '../src/wire.ts';
import { netMsgToBytes as frame, extractNetMsgFromBytes, encodeFgwPacket, splitFgwPacket } from '../src/framing.ts';
import { Session, loginRequest } from '../src/session.ts';
import type { Fields, Message } from '../src/wire.ts';
import type { NetMsg } from '../src/framing.ts';
import type { Transport } from '../src/transport.ts';
import type { SessionState } from '../src/state.ts';
import { NetworkLog, type NetworkEntry } from '../src/network-log.ts';
import * as game from '../src/game.ts';
import timeoutResult from './fixtures/timeout-result.json' with { type: 'json' };
import countingMap from './fixtures/counting-map.json' with { type: 'json' };

function unpack(payload: Buffer): [Message, Message] {
  const [header, body] = game.decodeFgwMessage(payload);
  assert.ok(header && body);
  return [header, body];
}


test('wire preserves nested, repeated and all 64-bit values; rejects malformed input', () => {
  const m = decode(encode({ 1: -1, 2: { 1: 1200, 2: 60, 3: 3 }, 3: [Buffer.from('a'), Buffer.from('b')], 4: 18446744073709551615n }));
  assert.equal(signed(m.one(1)), -1); assert.equal(m.sub(2).one(1), 1200);
  assert.deepEqual(m.get(3)!.map(b => b.toString()), ['a', 'b']); assert.equal(m.one(4), 18446744073709551615n);
  for (const bytes of ['00', '0a056869', '08ffffffffffffffffffff']) assert.throws(() => decode(Buffer.from(bytes, 'hex')));
  assert.throws(() => readVarint(Buffer.from([128])));
});
test('login contract', () => {
  const m = decode(loginRequest('test', 'password', '001122334455'));
  assert.equal(m.text(3), '5f4dcc3b5aa765d61d8327deb882cf99'); assert.equal(m.text(7), '001122334455'); assert.equal(m.one(5), 11509231);
});
test('login profile is available before matchmaking and follows the current player', () => {
  const s = new Session();
  s.connection = { send() {}, close() {} };
  s.receive(s.generation, { msgTypeID: 2005, flag: 0, rawProto: encode({
    1: 0, 2: 42, 3: { 1: 42, 2: 'account', 3: 'StoneRiver', 4: 20 }, 8: 'token',
  }) });
  try {
    assert.deepEqual(s.snapshot().account, { name: 'StoneRiver', rank: '3d' });
    assert.deepEqual(s.players, {});
    s.readGameUserInfo(decode(encode({ 1: 43, 3: 'Opponent', 4: 18, 6: 1 })));
    assert.deepEqual(s.snapshot().account, { name: 'StoneRiver', rank: '3d' });
    s.readGameUserInfo(decode(encode({ 1: 42, 3: 'StoneRiver', 4: 21, 6: 2 })));
    assert.deepEqual(s.snapshot().account, { name: 'StoneRiver', rank: '4d' });
  } finally {
    s.close();
  }
});
test('Fox credential rejection shows a login error and stops authentication', () => {
  const s = new Session();
  const sent: Parameters<Transport["send"]>[] = [];
  let closed = false;
  s.connection = { send: (...args) => sent.push(args), close: () => { closed = true; } };
  s.phase = 'authenticating';
  s.receive(s.generation, { msgTypeID: 2005, flag: 0, rawProto: encode({ 1: ErrorCode.NEC_USERNAME_PASSWORD_ERROR }) });
  assert.equal(s.phase, 'error');
  assert.equal(s.status, 'incorrect credentials');
  assert.equal(s.uid, 0);
  assert.equal(s.token.length, 0);
  assert.equal(closed, true);
  assert.deepEqual(sent, []);
});
test('framing matches reference bytes, fragmentation, extended headers and compression', () => {
  const fixture = Buffer.from('000707d00001b800d8', 'hex');
  assert.deepEqual(frame(2000, Buffer.alloc(0)), fixture);
  for (let i = 0; i < fixture.length; i++) assert.equal(extractNetMsgFromBytes(fixture.subarray(0, i)), null);
  assert.equal(extractNetMsgFromBytes(fixture)![0].msgTypeID, 2000);
  assert.throws(() => extractNetMsgFromBytes(Buffer.from('000707d00001b800d9', 'hex')), /adler/);
  const small = frame(7000, Buffer.alloc(0x7ffe - 7, 120)), large = frame(7000, Buffer.alloc(0x7fff - 7, 120));
  assert.equal(small.readUInt16BE(0), 0x7ffe); assert.equal(large.subarray(0, 8).toString('hex'), '7fff000b00007fff');
  assert.equal(extractNetMsgFromBytes(large)![0].rawProto.length, 0x7fff - 7);
  const packet = frame(LegacyMsgTypeID.MTID_CS_GATEWAYSERVER_PACKET, Buffer.alloc(5000, 97), true);
  assert.equal(packet[4], 2); assert.equal(extractNetMsgFromBytes(Buffer.concat([packet, fixture]))![1], packet.length);
  assert.deepEqual(extractNetMsgFromBytes(packet)![0].rawProto, Buffer.alloc(5000, 97)); assert.throws(() => extractNetMsgFromBytes(packet, 100));
  const envelope = encodeFgwPacket(Buffer.from('0801', 'hex'), Buffer.from('1002', 'hex'));
  assert.equal(envelope.toString('hex'), '000208011002'); assert.deepEqual(splitFgwPacket(envelope).map(b => b.toString('hex')), ['0801', '1002']);
});
test('capture, suicide, ko, passes and SGF escaping', () => {
  const board = new Board();
  for (const [x,y] of [[1,0],[0,1],[2,1]]) board.play(x,y,1);
  board.play(1,1,2); board.play(1,2,1); assert.equal(board.stones[20],0); assert.equal(board.captures[1],1);
  assert.throws(() => board.play(1,1,2), /suicide/);
  const ko = new Board();
  for (const [x,y] of [[0,1],[1,0],[2,1]]) ko.play(x,y,1);
  for (const [x,y] of [[1,1],[0,2],[2,2],[1,3]]) ko.play(x,y,2);
  ko.play(1,2,1); assert.throws(() => ko.play(1,1,2), /ko/); ko.passTurn(2); ko.passTurn(1); ko.play(1,1,2); assert.equal(ko.stones[39],0);
  const recorded = new Board(); recorded.play(3,3); recorded.passTurn(); recorded.passTurn();
  assert.match(recorded.sgf('', 'a]b'), /PB\[a\\\]b\]/); assert.match(recorded.sgf(), /;B\[dd\];W\[\];B\[\]/);
});
function countingSession() {
  const s = new Session(), sent: [number, Message, Message][] = [];
  s.fgwConnection = { send: (command, payload) => sent.push([command, ...unpack(Buffer.from(payload))]), close() {} };
  s.uid = 42; s.color = 1; s.roomKey = { 1: GAME_SVR, 2: 63, 3: 23, 4: 202 }; s.phase = 'playing';
  return { s, sent, notify: (op: number, fields: Fields) => s.gameSvrProcess(op, decode(encode(fields)), decode(encode({}))) };
}
test('counting request uses the game node, blocks duplicate requests and recovers from rejection', () => {
  const { s, sent, notify } = countingSession();
  s.requestCounting();
  assert.equal(sent.at(-1)![0], LegacyMsgTypeID.MTID_CS_GATEWAYSERVER_PACKET); assert.equal(sent.at(-1)![1].one(1), 301);
  assert.equal(sent.at(-1)![1].one(7), GAME_SVR); assert.equal(sent.at(-1)![1].one(8), 63);
  assert.equal(sent.at(-1)![2].one(1), 0);
  assert.throws(() => s.requestCounting(), /already active/);
  notify(GoGameMessageID.GC_CALCULATE_REQUEST, { 1: 0 }); assert.equal(s.pending, false); assert.equal(s.counting, true);
  assert.throws(() => s.play(3, 3), /confirmation/); assert.throws(() => s.passTurn(), /confirmation/);
  notify(GoGameMessageID.GC_CALCULATE_ANSWER_NOTIFY, { 1: false, 2: 1 }); assert.equal(s.counting, false); assert.equal(s.phase, 'playing');
  s.requestCounting(); notify(GoGameMessageID.GC_CALCULATE_REQUEST, { 1: -1 }); assert.equal(s.counting, false); assert.equal(s.pending, false);
  s.close(); assert.throws(() => s.requestCounting(), /no active/);
});
test('confirmed moves clear stale pass and rejection status', () => {
  for (const status of ['Opponent passed', 'action 201 rejected 1']) {
    const { s, notify } = countingSession();
    s.status = status;
    notify(GoGameMessageID.GC_SET_PIECE_NOTIFY, { 1: 3, 2: 3, 3: 1 });
    assert.equal(s.status, '');
    assert.equal(s.board.turn, 2);
    s.close();
  }
});
test('counting outside your turn never sends a request', () => {
  const { s, sent } = countingSession();
  try {
    s.board.turn = 3 - s.color;
    const before = sent.length;
    assert.throws(() => s.requestCounting(), /wait for your turn/);
    assert.equal(sent.length, before);
    assert.equal(s.pending, false);
    assert.equal(s.counting, false);
  } finally { s.close(); }
});
test('passing on your turn leaves an incoming counting request available to answer', () => {
  const { s, sent, notify } = countingSession();
  try {
    notify(GoGameMessageID.GC_CALCULATE_CONFIRM_NOTIFY, { 1: 0, 2: 1 });
    const confirmation = structuredClone(s.pendingConfirmation);
    s.passTurn();
    assert.equal(sent.at(-1)![1].one(1), 204);
    assert.equal(s.pending, true);
    assert.deepEqual(s.pendingConfirmation, confirmation);
  } finally { s.close(); }
});
test('a pass advances the board at once and the reply does not pass twice', () => {
  const { s, sent, notify } = countingSession();
  try {
    s.passTurn();
    assert.equal(sent.at(-1)![1].one(1), GoGameMessageID.GC_SKIP_SET_PIECE_REQUEST);
    assert.equal(s.board.passes, 1);
    assert.equal(s.board.turn, 3 - s.color);
    assert.equal(s.snapshot().pendingMove, true);
    notify(GoGameMessageID.GC_SKIP_SET_PIECE_NOTIFY, {});
    assert.equal(s.board.passes, 1);
    assert.equal(s.board.turn, 3 - s.color);
    assert.equal(s.pending, false);
    assert.equal(s.status, 'You passed');
    assert.equal(s.snapshot().notice?.game, true);
  } finally { s.close(); }
});
test('a rejected pass restores the board and reports the failure', () => {
  const { s, notify } = countingSession();
  try {
    const turn = s.board.turn;
    s.passTurn();
    notify(GoGameMessageID.GC_SKIP_SET_PIECE_REQUEST, { 1: -1 });
    assert.equal(s.board.passes, 0);
    assert.equal(s.board.turn, turn);
    assert.equal(s.pending, false);
    assert.equal(s.snapshot().pendingMove, false);
    assert.match(s.status, /action 204 rejected/);
    assert.equal(s.snapshot().notice?.error, true);
  } finally { s.close(); }
});
test('a pass confirmation preserves the resignation preview until the server result', () => {
  const { s, notify } = countingSession();
  try {
    s.passTurn();
    s.resign();
    notify(GoGameMessageID.GC_SKIP_SET_PIECE_NOTIFY, {});
    assert.equal(s.snapshot().resignationResult, 'Void');
    assert.equal(s.pending, true);
    assert.equal(s.board.passes, 1);
    notify(GoGameMessageID.GC_SET_GAME_END_NOTIFY, { 1: 0, 2: 1, 3: 50 });
    assert.equal(s.snapshot().resignationResult, undefined);
    assert.equal(s.result, 'B+1');
    assert.equal(s.board.passes, 1);
  } finally { s.close(); }
});
test('both counting confirmation stages reply with their own mode; only Fox ends the game', () => {
  const { s, sent, notify } = countingSession();
  for (const mode of [1, 2]) for (const accept of [false, true]) {
    notify(GoGameMessageID.GC_CALCULATE_CONFIRM_NOTIFY, { 1: 0, 2: mode, 8: 2 });
    assert.equal(s.snapshot().confirmationKind, mode === 1 ? 'counting-request' : 'counting-result');
    s.confirm(accept);
    assert.equal(sent.at(-1)![1].one(1), 304); assert.equal(sent.at(-1)![1].one(8), 63);
    assert.equal(sent.at(-1)![2].one(1), Number(accept)); assert.equal(sent.at(-1)![2].one(2), mode);
    assert.equal(s.snapshot().confirmation, false); assert.equal(s.phase, 'playing');
    assert.throws(() => s.confirm(accept), /no pending/);
    notify(GoGameMessageID.GC_CALCULATE_ANSWER_REQUEST, { 1: 0 }); assert.equal(s.counting, accept);
    notify(GoGameMessageID.GC_CALCULATE_ANSWER_NOTIFY, { 1: accept, 2: mode });
    assert.equal(s.counting, accept); assert.equal(s.phase, 'playing');
  }
  notify(GoGameMessageID.GC_CALCULATE_CONFIRM_NOTIFY, { 1: 0, 2: 2 });
  notify(GoGameMessageID.GC_SET_GAME_END_NOTIFY, { 1: 0, 2: 1, 3: 125, 4: 2 });
  assert.equal(s.phase, 'finished'); assert.equal(s.result, 'B+2.5');
  assert.equal(s.snapshot().confirmation, false); assert.equal(s.counting, false);
  notify(GoGameMessageID.GC_CALCULATE_CONFIRM_NOTIFY, { 1: 0, 2: 1 }); assert.equal(s.snapshot().confirmation, false);
  s.close();
});
test('final results decode Fox hundredths of zi to points for either winner', () => {
  for (const op of [402, 403, 405]) {
    for (const [winner, value, result] of [
      [1, 125, 'B+2.5'], [2, 1225, 'W+24.5'],
      [1, 50, 'B+1'], [2, 75, 'W+1.5'],
      [1, -1, 'B+R'], [1, -99, 'B+'], [2, undefined, 'W+'],
    ]) {
      const { s, notify } = countingSession();
      try {
        notify(op, { 1: 0, 2: winner, ...(value === undefined ? {} : { 3: value }), 4: 2 });
        assert.equal(s.result, result);
        assert.equal(s.status, `Result: ${result}`);
        assert.equal(s.phase, 'finished');
        assert.ok(s.board.sgf(s.result).includes(`RE[${result}]`));
      } finally { s.close(); }
    }
  }
});
test('recorded timeout result packets show White winning on time in the UI and SGF', () => {
  const { s } = countingSession();
  try {
    const [first] = extractNetMsgFromBytes(Buffer.from(timeoutResult.packets[0].frame, 'base64'))!;
    const room = game.decodeFgwMessage(first.rawProto)[1].sub(13);
    s.roomKey = Object.fromEntries([1, 2, 3, 4].map(field => [field, room.number(field)]));
    assert.equal(timeoutResult.packets.length, 2);
    for (const packet of timeoutResult.packets) {
      const bytes = Buffer.from(packet.frame, 'base64');
      const [decoded, size] = extractNetMsgFromBytes(bytes)!;
      assert.equal(size, bytes.length);
      const [header, body] = game.decodeFgwMessage(decoded.rawProto);
      assert.equal(header.number(1), packet.op);
      assert.equal(signed(body.one(3)), -2);
      s.gameSvrProcess(packet.op, body, header);
      assert.equal(s.phase, 'finished');
      assert.equal(s.result, timeoutResult.expectedResult);
      assert.equal(s.snapshot().status, 'Result: W+T');
      assert.match(s.board.sgf(s.result), /RE\[W\+T\]/);
    }
  } finally { s.close(); }
});

test('timeout margins retain the winner for every game-end notification', () => {
  for (const op of [402, 403, 405]) for (const winner of [1, 2]) {
    const { s, notify } = countingSession();
    try {
      notify(op, { 1: 0, 2: winner, 3: -2, 4: 2 });
      const result = `${winner === 1 ? 'B' : 'W'}+T`;
      assert.equal(s.result, result);
      assert.equal(s.status, `Result: ${result}`);
      assert.equal(s.phase, 'finished');
      assert.ok(s.board.sgf(s.result).includes(`RE[${result}]`));
    } finally { s.close(); }
  }
});

test('counting errors do not open a dialog, failed answers can be retried, disconnect clears dialogs', () => {
  const { s, notify } = countingSession();
  notify(GoGameMessageID.GC_CALCULATE_CONFIRM_NOTIFY, { 1: -1, 2: 1 }); assert.equal(s.snapshot().confirmation, false);
  notify(GoGameMessageID.GC_CALCULATE_CONFIRM_NOTIFY, { 1: 0, 2: 99 }); assert.equal(s.snapshot().confirmation, false);
  notify(GoGameMessageID.GC_CALCULATE_CONFIRM_NOTIFY, { 1: 0, 2: 2 }); s.confirm(true); notify(GoGameMessageID.GC_CALCULATE_ANSWER_REQUEST, { 1: -1 });
  assert.equal(s.snapshot().confirmationKind, 'counting-result');
  s.confirm(false); notify(GoGameMessageID.GC_CALCULATE_ANSWER_NOTIFY, { 1: false, 2: 2 });
  assert.equal(s.counting, false); assert.equal(s.pending, false);
  notify(GoGameMessageID.GC_CALCULATE_CONFIRM_NOTIFY, { 1: 0, 2: 1 }); s.close();
  assert.equal(s.snapshot().confirmation, false); assert.equal(s.counting, false);
});
test('Fox clock resumption ends counting after a rejection without a 306 notification', () => {
  for (const mode of [1, 2]) {
    const { s, sent, notify } = countingSession();
    try {
      // fox-network-log-20261020T0356: 303, reject, 304 status 1,
      // then 109 in the same inbound packet. Fox subsequently plays a move.
      s.color = 2;
      notify(GoGameMessageID.GC_CALCULATE_CONFIRM_NOTIFY, { 1: 0, 2: mode, 7: 20 });
      s.confirm(false);
      notify(GoGameMessageID.GC_CALCULATE_ANSWER_REQUEST, { 1: 1 });
      notify(GoGameMessageID.GC_RESUME_COUNTDOWN_NOTIFY, { 1: 3, 2: { 1: 0, 2: 732, 3: 3, 4: 60, 5: 43, 6: 23 } });
      assert.equal(s.pending, false);
      assert.equal(s.counting, false);
      assert.equal(s.countingAnswer, null);
      assert.equal(s.snapshot().confirmation, false);
      assert.equal(s.clocks[1].main, 732);
      assert.throws(() => s.confirm(false), /no pending confirmation/);
      notify(GoGameMessageID.GC_SET_PIECE_NOTIFY, { 1: 1, 2: 3, 3: 1, 5: { 1: 31 } });
      s.play(3, 3);
      assert.equal(sent.at(-1)![1].number(1), 201);
      assert.equal(s.pending, true);
      // An ordinary clock resumption must not clear an unrelated pending move.
      notify(GoGameMessageID.GC_RESUME_COUNTDOWN_NOTIFY, { 2: { 2: 700, 3: 3, 4: 60, 5: s.uid } });
      assert.equal(s.pending, true);
    } finally { s.close(); }
  }
});
test('counting result decodes the float area and server winner without using final-result margin', () => {
  const count = Buffer.alloc(4); count.writeFloatLE(185.5);
  const m = decode(Buffer.concat([encode({ 1: 0, 2: 2, 8: 1 }), Buffer.from([0x35]), count]));
  assert.deepEqual(game.decodeCalculateConfirmNotify(m), { winner: 'Black wins', black: 185.5, white: 175.5, komi: 7.5 });
  assert.deepEqual(game.decodeCalculateConfirmNotify(decode(encode({ 8: 3 }))), { winner: 'Draw' });
  count.writeFloatLE(NaN);
  assert.deepEqual(game.decodeCalculateConfirmNotify(decode(Buffer.concat([Buffer.from([0x35]), count]))), { winner: null });
});

test('counting map matches the captured server response and ignores trailing padding', () => {
  const result = game.decodeCalculateConfirmNotify(decode(encode({ 5: countingMap.map, 8: countingMap.winner })));
  assert.equal(result.winner, 'White wins');
  assert.equal(result.ownership!.length, 361);
  assert.deepEqual(result.ownership, [...countingMap.map.slice(0, 361)].map(Number));
  assert.equal(result.ownership![0], 1);
  assert.equal(result.ownership!.filter(owner => owner === 2).length, 99);
  for (const map of ['', '1'.repeat(360), '1'.repeat(180) + 'x' + '2'.repeat(180)]) {
    assert.deepEqual(game.decodeCalculateConfirmNotify(decode(encode({ 5: map, 8: 2 }))), { winner: 'White wins' });
  }
});


test('browser WebSocket transport: login, gateway, start before entry, play, pass, resume, resign', async () => {
  const Original = globalThis.WebSocket, requests: [number, number][] = [];
  const room = {1:GAME_SVR,2:63,3:23,4:202}, user = {1:42,6:1,7:1200,8:3,9:60}, rules = {1:19,6:1200,7:60,8:3};
  class FakeWebSocket extends EventTarget {
    static OPEN=1;
    url: URL;
    readyState: number;
    bufferedAmount: number;
    constructor(url: string | URL, protocols?: string | string[]) {
      super(); this.url=new URL(url); this.readyState=0; this.bufferedAmount=0;
      assert.deepEqual(protocols,['tcp-proxy','a'.repeat(43)]);
      queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new Event('open'));});
    }
    close(){this.readyState=3;queueMicrotask(()=>this.dispatchEvent(new Event('close')));}
    response(command: number, body: Uint8Array) {
      const packet=frame(command,body,true);

      for(const part of [packet.subarray(0,3),packet.subarray(3)]) queueMicrotask(()=>{
        if(this.readyState===1)this.dispatchEvent(new MessageEvent('message',{data:Uint8Array.from(part).buffer}));
      });
    }
    reply(service: number,op: number,body: Fields){this.response(LegacyMsgTypeID.MTID_CS_GATEWAYSERVER_PACKET,game.encodeFgwMessage(42,service,op,body,service===GAME_SVR?63:1));}
    send(data: Uint8Array){
      const [p]=extractNetMsgFromBytes(Buffer.from(data))!;
      if(this.url.searchParams.get('port')==='10000') {
        const m=decode(p.rawProto);
        if(p.msgTypeID===2000){assert.equal(m.text(7).length,12);this.response(2005,encode({1:0,2:42,8:Buffer.from('private-token')}));}
        else if(p.msgTypeID===3000){const body=encode({1:0,3:[{1:1,21:'119.91.247.46',22:3001}]});this.response(3005,body);this.response(3005,body);}
        else if(p.msgTypeID===3010)this.response(3015,encode({1:0}));
        return;
      }
      const [h,m]=game.decodeFgwMessage(p.rawProto), service=h.number(7), op=h.number(1); requests.push([service,op]);
      assert.equal(h.one(3),42);assert.equal(h.text(19),'11509231');
      if(service===SVR_TYPE_FGW&&op===1){assert.equal(m.text(1),'private-token');this.reply(service,op,{1:0});}
      else if(service===20046&&op===201)this.reply(service,op,{1:0,3:0,4:1});
      else if(service===30016&&op===111)this.reply(service,op,{1:0});
      else if(op===RoomMessageID.RM_LOGIN_GAME_SVR_MGR_REQUEST)this.reply(service,op,{1:0});
      else if(op===RoomMessageID.RM_FETCH_FIELD_CFG)this.reply(service,op,{1:[{1:101,2:19,3:1200,4:3,5:60,7:0,12:1}]});
      else if(op===RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST)this.reply(service,op,{1:ErrorCode.NEC_LOCK_NOT_EXIST_ERR});
      else if(op===RoomMessageID.RM_AUTO_INVITE_REQUEST){assert.equal(m.one(1),101);this.reply(service,op,{1:0});this.reply(GAME_SVR,GoGameMessageID.GC_START_SET_PIECE_NOTIFY,{1:rules,6:23,7:202,9:[user]});this.reply(GAME_SVR_MGR,RoomMessageID.RM_ENTER_ROOM_NOTIFY,{1:0,2:GAME_SVR,3:63,4:23,7:202});}
      else if(op===GoGameMessageID.GC_READY_REQUEST)this.reply(service,op,{1:0});
      else if(op===GoGameMessageID.GC_SET_PIECE_REQUEST){assert.equal(m.sub(4).one(1),0);this.reply(service,op,{1:0});this.reply(service,GoGameMessageID.GC_SET_PIECE_NOTIFY,{1:3,2:3,3:1,5:{1:1}});this.reply(service,GoGameMessageID.GC_SET_PIECE_NOTIFY,{1:15,2:15,3:2,5:{1:2}});}
      else if(op===GoGameMessageID.GC_SKIP_SET_PIECE_REQUEST){assert.equal(m.sub(1).one(1),2);this.reply(service,op,{1:0});this.reply(service,GoGameMessageID.GC_SKIP_SET_PIECE_NOTIFY,{2:{1:3}});}
      else if(op===GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST)this.reply(service,op,{1:0,2:rules,3:[user],4:[{1:1,2:3,3:3,4:1},{1:1,2:15,3:15,4:2},{1:2,4:1}],5:{1:3},6:3,7:23,10:202,12:GAME_SVR,13:63});
      else if(op===GoGameMessageID.GC_GIVE_UP_REQUEST){assert.deepEqual(game.plain(m.sub(2)),room);this.reply(service,op,{1:0});this.reply(service,GoGameMessageID.GC_SET_GAME_END_NOTIFY,{1:0,2:2,3:-1,4:3});}
    }
  }
  globalThis.WebSocket=FakeWebSocket as unknown as typeof WebSocket;
  const s=new Session({proxyUrl:'wss://example.com/proxy',proxyToken:'a'.repeat(43)});
  const records = new Map();
  s.networkLog = new NetworkLog({
    put(record) { records.set(record.key, record); }, read: () => [...records.values()],
  });
  const wait=async (predicate: () => boolean)=>{for(let i=0;i<100;i++){if(predicate())return;await new Promise(r=>setTimeout(r,5));}assert.fail(JSON.stringify(s.snapshot()));};
  try {
    s.login('test','password');await wait(()=>s.phase==='ready');assert.equal(s.servers.length,1);assert.ok(!JSON.stringify(s.snapshot()).includes('private-token'));
    s.match();await wait(()=>s.phase==='playing');assert.equal(s.color,1);
    s.play(3,3);await wait(()=>s.board.moves.length===2);assert.equal(s.synSeqId,2);
    s.passTurn();await wait(()=>s.board.moves.length===3);s.sendFgwChannelMsg(GAME_SVR,GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST,{},63);await wait(()=>s.status==='Game synchronized');
    assert.deepEqual(s.board.moves,[[1,3,3],[2,15,15],[1,null,null]]);s.resign();await wait(()=>s.phase==='finished');assert.equal(s.result,'W+R');assert.match(s.board.sgf(s.result),/RE\[W\+R\]/);
    const log: NetworkEntry[] = JSON.parse(await s.networkLog.serialize());
    assert.ok(Array.isArray(log));
    assert.ok(!(await s.networkLog.serialize()).includes('a'.repeat(43)), 'proxy access token is excluded');
    assert.deepEqual([...new Set(log.filter(e => e.source.startsWith('client:')).map(e => e.destination))],
      ['43.132.13.39:10000', '119.91.247.46:3001']);
    const packets = (client: string, inbound: boolean) => {
      const chunks = log.filter(e => (inbound ? e.destination : e.source) === client);
      let stream = Buffer.concat(chunks.map(e => Buffer.from(e.payload, 'base64')));
      const result: NetMsg[] = [];
      while (stream.length) { const [packet, size] = extractNetMsgFromBytes(stream)!; result.push(packet); stream = stream.subarray(size); }
      return result;
    };
    const firstClient = log.find(e => e.source.startsWith('client:'))!.source;
    const secondClient = log.find(e => e.source.startsWith('client:') && e.source !== firstClient)!.source;
    assert.ok(!packets(firstClient, false).some(p => p.msgTypeID === 2000));
    assert.ok(!packets(firstClient, true).some(p => p.msgTypeID === 2005));
    assert.ok(log.some(e => !e.payload));
    for (const entry of log)
      assert.ok(!Buffer.from(entry.payload, 'base64').includes(Buffer.from('private-token')));
    assert.ok(packets(secondClient, false).some(p => game.decodeFgwMessage(p.rawProto)[0].one(1) === RoomMessageID.RM_AUTO_INVITE_REQUEST));
    assert.ok(packets(secondClient, true).some(p => game.decodeFgwMessage(p.rawProto)[0].one(1) === GoGameMessageID.GC_SET_GAME_END_NOTIFY));
    assert.ok(log.every(e => !Number.isNaN(Date.parse(e.timestamp)) &&
      Object.keys(e).every(key => ['timestamp', 'source', 'destination', 'payload', 'connectionDiagnostic', 'websocketClose'].includes(key))));
    assert.ok(log.some(e => e.connectionDiagnostic?.event === 'open'));
  } finally {s.close();globalThis.WebSocket=Original;}
});
test('late asynchronous login cannot overwrite a disconnected session', async () => {
  let resolve!: (transport: Transport) => void;let closed=false;
  const s=new Session({proxyUrl:'wss://example.com',proxyToken:'a'.repeat(43),connectionFactory:()=>new Promise(r=>{resolve=r;})});
  s.login('test','password');s.close();resolve({close(){closed=true;},send(){assert.fail('stale send');}});
  await new Promise(r=>setTimeout(r,0));assert.equal(closed,true);assert.equal(s.phase,'disconnected');
});

test('online placement is immediate, confirmation is silent, and rejection restores captures and clocks', () => {
  const sounds: string[] = [], s = new Session({ onSound: name => sounds.push(name) });
  s.fgwConnection = { send() {}, close() {} }; s.phase = 'playing'; s.color = 1; s.uid = 42;
  s.roomKey = { 1: GAME_SVR, 2: 63 }; s.clocks = { 1: { main: 60, periods: 3, byoyomi: 60, at: Date.now() / 1000 } };
  for (const [x, y] of [[1, 0], [0, 1], [2, 1]]) s.board.play(x, y, 1);
  s.board.play(1, 1, 2);
  const before = s.board.clone(), clocks = structuredClone(s.clocks);
  s.play(1, 2);
  assert.equal(s.board.stones[20], 0); assert.equal(s.board.captures[1], 1);
  assert.equal(s.pending, true); assert.deepEqual(sounds, ['stone-capture-small']);
  assert.throws(() => s.play(5, 5));
  s.gameSvrProcess(GoGameMessageID.GC_SET_PIECE_REQUEST, decode(encode({ 1: 7 })), decode(encode({})));
  assert.deepEqual(s.board, before); assert.deepEqual(s.clocks, clocks); assert.equal(s.pending, false);
  s.play(1, 2);
  s.gameSvrProcess(GoGameMessageID.GC_SET_PIECE_REQUEST, decode(encode({ 1: 0 })), decode(encode({})));
  assert.equal(s.pending, true);
  s.gameSvrProcess(GoGameMessageID.GC_SET_PIECE_NOTIFY, decode(encode({ 1: 1, 2: 2, 3: 1, 5: { 1: 9 } })), decode(encode({})));
  assert.equal(s.board.moves.length, before.moves.length + 1); assert.equal(s.synSeqId, 9);
  assert.equal(s.pending, false); assert.deepEqual(sounds, ['stone-capture-small', 'stone-capture-small']);
  s.gameSvrProcess(GoGameMessageID.GC_SET_PIECE_NOTIFY, decode(encode({ 1: 15, 2: 15, 3: 2 })), decode(encode({})));
  assert.deepEqual(sounds, ['stone-capture-small', 'stone-capture-small', 'stone']); s.close();
});

test('send failure leaves board untouched; close undoes an unconfirmed move', () => {
  const s = new Session(); s.phase = 'playing'; s.color = 1; s.roomKey = { 1: GAME_SVR, 2: 63 };
  s.fgwConnection = { send() { throw Error('closed'); }, close() {} };
  assert.throws(() => s.play(3, 3), /closed/); assert.equal(s.board.moves.length, 0); assert.equal(s.pending, false);
  s.fgwConnection!.send = () => {}; s.play(3, 3); s.close(); assert.equal(s.board.moves.length, 0);
});

test('countdown notifications populate the correct player clock', () => {
  const s = new Session(); s.uid = 42; s.color = 2; s.phase = 'playing';
  s.gameSvrProcess(GoGameMessageID.GC_GAME_COUNTDOWN_NOTIFY, decode(encode({ 2: 0, 3: 2, 4: 10, 5: 42 })), decode(encode({})));
  assert.equal(s.clocks[2].main, 0); assert.equal(s.clocks[2].periods, 2); assert.equal(s.clocks[2].byoyomi, 10);
  s.gameSvrProcess(GoGameMessageID.GC_GAME_COUNTDOWN_NOTIFY, decode(encode({ 2: 60, 3: 3, 4: 60, 5: 99 })), decode(encode({})));
  assert.equal(s.clocks[1].main, 60);
});

test('authoritative synchronization replaces an optimistic move without replaying sounds', () => {
  const sounds: string[] = [], s = new Session({ onSound: name => sounds.push(name) });
  s.uid = 42; s.color = 1; s.phase = 'playing'; s.roomKey = { 1: GAME_SVR, 2: 63 };
  s.fgwConnection = { send() {}, close() {} }; s.play(3, 3);
  s.gameSvrProcess(GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, decode(encode({ 1: 0, 3: [{ 1: 42, 6: 1, 7: 1200, 8: 3, 9: 60 }],
    4: [{ 1: 1, 2: 3, 3: 3, 4: 1 }], 5: { 1: 4 }, 6: 3, 12: GAME_SVR, 13: 63 })), decode(encode({})));
  assert.equal(s.pendingMove, null); assert.equal(s.pending, false); assert.equal(s.synSeqId, 4);
  assert.deepEqual(s.board.moves, [[1, 3, 3]]); assert.deepEqual(sounds, ['stone']); s.close();
});

test('discovery waits for the game-lock check in either response order', () => {
  const fields = decode(encode({1:[{1:101,2:19,3:1200,4:3,5:60,7:0,12:1}]}));
  for (const order of [[RoomMessageID.RM_FETCH_FIELD_CFG,RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST],[RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST,RoomMessageID.RM_FETCH_FIELD_CFG]]) {
    const s = new Session(); s.phase = 'gateway';
    s.gameSvrMgrProcess(order[0], order[0] === RoomMessageID.RM_FETCH_FIELD_CFG ? fields : decode(encode({1:ErrorCode.NEC_LOCK_NOT_EXIST_ERR})));
    assert.equal(s.phase, 'gateway');
    assert.throws(() => s.match(), /wait for server discovery/);
    s.gameSvrMgrProcess(order[1], order[1] === RoomMessageID.RM_FETCH_FIELD_CFG ? fields : decode(encode({1:ErrorCode.NEC_LOCK_NOT_EXIST_ERR})));
    assert.equal(s.phase, 'ready'); s.close();
  }
});

test('existing game skips ready and matchmaking, even when field discovery arrives first', () => {
  const fields = decode(encode({1:[{1:101,2:19,3:1200,4:3,5:60,7:0,12:1}]}));
  for (const order of [[RoomMessageID.RM_FETCH_FIELD_CFG,RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST],[RoomMessageID.RM_QUERY_GAME_LOCK_REQUEST,RoomMessageID.RM_FETCH_FIELD_CFG]]) {
    const s = new Session(), sent: [Message, Message][] = [];
    s.phase = 'gateway'; s.uid = 42;
    s.fgwConnection = {send(command, payload) { sent.push(unpack(Buffer.from(payload))); }, close() {}};
    for (const op of order) {
      s.gameSvrMgrProcess(op, op === RoomMessageID.RM_FETCH_FIELD_CFG ? fields : decode(encode({1:0,2:game.GAME_SVR,3:63})));
      assert.notEqual(s.phase, 'ready');
    }
    assert.equal(s.phase, 'resuming');
    assert.equal(sent[0][0].one(1), 501);
    s.gameSvrProcess(GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, decode(encode({1:0,3:[{1:42,6:1}],4:[{1:1,2:3,3:3,4:1}],5:{1:1},6:3,7:23,10:202,12:GAME_SVR,13:63})), decode(encode({})));
    assert.equal(s.phase, 'playing'); assert.equal(s.color, 1); assert.equal(s.board.stones[60], 1);
    assert.ok(!sent.some(([h]) => h.one(1) === RoomMessageID.RM_AUTO_INVITE_REQUEST)); s.close();
  }
});


test('finished synchronization clears counting and a new match starts without stale confirmations', () => {
  const { s, notify } = countingSession();
  notify(GoGameMessageID.GC_CALCULATE_CONFIRM_NOTIFY, { 1: 0, 2: 2 });
  s.confirm(true);
  notify(GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, { 1: 0, 3: [{ 1: 42, 6: 1 }], 6: 5 });
  assert.equal(s.phase, 'finished');
  assert.equal(s.snapshot().confirmation, false);
  assert.equal(s.counting, false);
  assert.equal(s.countingAnswer, null);

  s.counting = true;
  s.pendingConfirmation = ['counting-result', {}];
  s.countingAnswer = { accept: true, confirmation: s.pendingConfirmation };
  s.fieldId = 101;
  s.match();
  assert.equal(s.phase, 'matching');
  assert.equal(s.snapshot().confirmation, false);
  assert.equal(s.counting, false);
  assert.equal(s.countingAnswer, null);
  s.close();
});

test('Fox time controls are discovered dynamically and the selected field is sent for matchmaking', () => {
  const s = new Session(), sent: [Message, Message][] = [];
  s.phase = 'gateway'; s.gameLockChecked = true;
  s.fgwConnection = { send: (command, payload) => sent.push(unpack(Buffer.from(payload))), close() {} };
  const field = (id: number, main: number, periods = 3, byoyomi = 30, extra: Fields = {}) => ({1:id,2:19,3:main,4:periods,5:byoyomi,7:0,12:1,...extra});
  s.gameSvrMgrProcess(RoomMessageID.RM_FETCH_FIELD_CFG, decode(encode({1:[field(101,1200,3,60),field(102,300),field(103,0,5),field(104,600,3,30,{2:9}),field(105,600,3,30,{7:1}),field(106,600,3,30,{12:2}),field(107,-1),field(102,300)]})));
  assert.equal(s.phase, 'ready');
  assert.deepEqual(s.snapshot().matchFields.map(f => f.id), [103,102,101]);
  assert.equal(s.fieldId, 101);
  // One click starts searching the chosen control.
  s.selectMatchField(102); assert.equal(s.snapshot().time, '5m30s');
  assert.equal(s.phase, 'matching');
  assert.throws(() => s.selectMatchField(999), /no time control available/);
  assert.equal(sent.at(-1)![0].one(1), RoomMessageID.RM_AUTO_INVITE_REQUEST);
  assert.equal(sent.at(-1)![1].one(1), 102); assert.equal(sent.at(-1)![1].one(2), 0);
  // Choosing another control during a search switches it immediately.
  s.selectMatchField(101); assert.equal(s.fieldId, 101);
  assert.equal(s.status, 'Searching for 19,20m60s...');
  const before = s.snapshot(), sentBefore = sent.length;
  for (const op of [RoomMessageID.RM_AUTO_INVITE_PLAYER_CONFIRM_NOTIFY, RoomMessageID.GC_GAME_RULE_CONFIRM_NOTIFY, RoomMessageID.RM_AUTO_INVITE_MAKE_RULE_NOTIFY]) {
    s.gameSvrMgrProcess(op, decode(encode({1:7,2:{1:19,6:1200,8:3,7:60}})));
    assert.deepEqual(s.snapshot(), before);
    assert.equal(sent.length, sentBefore);
    assert.throws(() => s.confirm(true), /no pending confirmation/);
  }
  s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_CANCEL_REQUEST, decode(encode({})));
  s.selectMatchField(103); assert.equal(s.snapshot().time, '30s');
  s.close(); assert.deepEqual(s.snapshot().matchFields, []);
});

test('match discovery supports missing default and empty configuration without starting a search', () => {
  const s = new Session(); s.phase = 'gateway'; s.gameLockChecked = true;
  s.gameSvrMgrProcess(RoomMessageID.RM_FETCH_FIELD_CFG, decode(encode({1:[{1:207,2:19,3:600,4:3,5:30,7:0,12:1}]})));
  assert.equal(s.fieldId, 207); assert.equal(s.phase, 'ready');
  s.close(); s.phase = 'gateway'; s.gameLockChecked = true;
  s.gameSvrMgrProcess(RoomMessageID.RM_FETCH_FIELD_CFG, decode(encode({})));
  assert.equal(s.phase, 'ready'); assert.equal(s.fieldId, null);
  assert.equal(s.status, 'No time controls available');
  assert.throws(() => s.match(), /discovery/); s.close();
});

test('remembered time controls survive changed field IDs and fall back when unavailable', () => {
  const preferredTimeControl = { size: 19, main: 300, periods: 3, byoyomi: 30 };
  const s = new Session({ preferredTimeControl });
  s.phase = 'gateway'; s.gameLockChecked = true;
  s.fgwConnection = { send() {}, close() {} };
  const discover = (fields: number[][]) => s.gameSvrMgrProcess(RoomMessageID.RM_FETCH_FIELD_CFG, decode(encode({ 1: fields.map(([id, main, byoyomi]) => ({ 1:id, 2:19, 3:main, 4:3, 5:byoyomi, 7:0, 12:1 })) })));
  discover([[201,1200,60],[202,300,30]]);
  assert.equal(s.fieldId, 202);
  s.selectMatchField(201);
  assert.equal(s.phase, 'matching');

  s.fieldId = null;
  discover([[301,1200,60],[302,300,30]]);
  assert.equal(s.fieldId, 301);
  s.fieldId = null;
  s.preferredTimeControl = preferredTimeControl;
  discover([[401,1200,60],[402,600,30]]);
  assert.equal(s.fieldId, 401);
  s.fieldId = null;
  discover([]);
  assert.equal(s.fieldId, null);
  assert.deepEqual(s.preferredTimeControl, preferredTimeControl);
  s.close();
});

test('field populations follow field IDs in either discovery order and reset on disconnect', () => {
  const population = decode(encode({1:0,2:[{1:102,2:27},{1:101,2:0},{1:999,2:8},{1:103,2:-1}]}));
  const config = decode(encode({1:[{1:101,2:19,3:1200,4:3,5:60,7:0,12:1},{1:102,2:19,3:300,4:3,5:30,7:0,12:1}]}));
  for (const order of [[RoomMessageID.RM_FETCH_ALL_FIELD_INFO_REQUEST,RoomMessageID.RM_FETCH_FIELD_CFG],[RoomMessageID.RM_FETCH_FIELD_CFG,RoomMessageID.RM_FETCH_ALL_FIELD_INFO_REQUEST]]) {
    const s = new Session(); s.phase = 'gateway'; s.gameLockChecked = true;
    s.fgwConnection = { send() {}, close() {} };
    for (const op of order) s.gameSvrMgrProcess(op, op === RoomMessageID.RM_FETCH_ALL_FIELD_INFO_REQUEST ? population : config);
    assert.deepEqual(s.snapshot().fieldPlayers, {101:0,102:27,999:8});
    assert.equal(s.phase, 'ready'); assert.equal(s.fieldId, 101);
    s.selectMatchField(102);
    s.gameSvrMgrProcess(RoomMessageID.RM_FETCH_ALL_FIELD_INFO_REQUEST, decode(encode({1:0,2:[{1:102,2:1}]})));
    assert.deepEqual(s.snapshot().fieldPlayers, {102:1}); assert.equal(s.fieldId, 102);
    s.gameSvrMgrProcess(RoomMessageID.RM_FETCH_ALL_FIELD_INFO_REQUEST, decode(encode({1:-1})));
    assert.deepEqual(s.snapshot().fieldPlayers, {102:1});
    s.close(); assert.deepEqual(s.snapshot().fieldPlayers, {});
  }
});

test('field populations refresh every 25 seconds in matchmaking and stop during a game', () => {
  const s = new Session(), sent: [Message, Message][] = [];
  s.fgwConnection = {send: (command,payload) => sent.push(unpack(Buffer.from(payload))),close(){}};
  s.phase = 'ready'; s.fieldPlayersRequestedAt = 1000;
  s.refreshFieldPlayers(25999); assert.equal(sent.length, 0);
  s.refreshFieldPlayers(26000); assert.equal(sent.length, 1);
  assert.equal(sent[0][0].one(7), game.GAME_SVR_MGR); assert.equal(sent[0][0].one(1), RoomMessageID.RM_FETCH_ALL_FIELD_INFO_REQUEST);
  assert.equal(sent[0][1].size, 0);
  s.refreshFieldPlayers(26001); assert.equal(sent.length, 1);
  s.phase = 'matching'; s.refreshFieldPlayers(51000); assert.equal(sent.length, 2);
  s.phase = 'playing'; s.refreshFieldPlayers(76000); assert.equal(sent.length, 2);
  s.close(); s.refreshFieldPlayers(101000); assert.equal(sent.length, 2);
});

test('quitting an active room waits for Fox resignation, then returns to matchmaking without disconnecting', () => {
  const {s, sent, notify} = countingSession();
  s.fieldId = 101; s.fieldsLoaded = true; s.gameLockChecked = true;
  s.matchFields = [{id:101,size:19,main:1200,periods:3,byoyomi:60}];
  s.token = Buffer.from('session'); const gateway = s.fgwConnection, generation = s.generation;
  s.quitRoom();
  assert.equal(sent.at(-1)![1].one(1), 311); assert.equal(sent.at(-1)![1].one(8), 63);
  assert.deepEqual(game.plain(sent.at(-1)![2].sub(2)), {1:GAME_SVR,2:63,3:23,4:202});
  assert.equal(s.phase, 'playing'); assert.equal(s.snapshot().quitRequested, true);
  assert.throws(() => s.quitRoom(), /waiting to confirm/);
  notify(GoGameMessageID.GC_GIVE_UP_REQUEST, {1:0}); assert.equal(s.phase, 'playing');
  notify(GoGameMessageID.GC_SET_GAME_END_NOTIFY, {1:0,2:2,3:-1,4:3});
  assert.equal(s.phase, 'ready'); assert.equal(s.result, ''); assert.equal(s.gameOver, false);
  assert.deepEqual(s.board, new Board()); assert.deepEqual(s.players, {}); assert.deepEqual(s.clocks, {});
  assert.equal(s.fgwConnection, gateway); assert.equal(s.generation, generation); assert.equal(s.token.toString(), 'session');
  assert.deepEqual(s.roomKey, {}); assert.equal(s.color, 0); assert.equal(s.quitRequested, false);

  notify(GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, {1:0,3:[{1:42,6:1}],6:3,12:GAME_SVR,13:63});
  notify(GoGameMessageID.GC_SET_GAME_RESULT_NOTIFY, {1:0,2:2,4:3});
  s.gameSvrMgrProcess(RoomMessageID.RM_ENTER_ROOM_NOTIFY, decode(encode({1:0,2:GAME_SVR,3:63,4:23,7:202})));
  assert.equal(s.phase, 'ready'); assert.deepEqual(s.roomKey, {});
  s.match(); assert.equal(s.phase, 'matching'); assert.equal(sent.at(-1)![1].one(1), RoomMessageID.RM_AUTO_INVITE_REQUEST);
  s.gameSvrProcess(GoGameMessageID.GC_START_SET_PIECE_NOTIFY, decode(encode({6:24,7:203,9:[{1:42,6:1}]})), decode(encode({8:63}))); assert.equal(s.phase, 'playing');
  s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_REQUEST, decode(encode({1:0}))); assert.equal(s.phase, 'playing');
  s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_CANCEL_REQUEST, decode(encode({1:0}))); assert.equal(s.phase, 'playing');
  s.close(); assert.equal(s.phase, 'disconnected'); assert.deepEqual(s.roomKey, {}); assert.equal(s.color, 0);
});

test('finished rooms quit immediately; rejected or failed resignation stays in the game', () => {
  const {s, notify} = countingSession();
  s.fgwConnection!.send = () => {throw Error('Send failed');};
  assert.throws(() => s.quitRoom(), /Send failed/); assert.equal(s.phase, 'playing'); assert.equal(s.quitRequested, false);
  s.fgwConnection!.send = () => {};
  s.quitRoom(); notify(GoGameMessageID.GC_GIVE_UP_REQUEST, {1:-1});
  assert.equal(s.phase, 'playing'); assert.equal(s.quitRequested, false); assert.equal(s.pending, false);
  s.quitRoom(); notify(GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, {1:0,3:[{1:42,6:1}],6:3,7:23,10:202,12:GAME_SVR,13:63});
  assert.equal(s.phase, 'playing'); assert.equal(s.quitRequested, false);
  s.quitRoom(); notify(GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, {1:0,3:[{1:42,6:1}],6:5,7:23,10:202,12:GAME_SVR,13:63});
  assert.equal(s.phase, 'ready'); assert.equal(s.gameOver, false);
  s.phase = 'finished'; s.roomKey = {1:GAME_SVR,2:63}; s.color = 1;
  s.quitRoom(); assert.equal(s.phase, 'ready'); assert.deepEqual(s.roomKey, {});
  assert.throws(() => s.quitRoom(), /no room to quit/); s.close();
});

test('matchmaking outcomes explain why searching stopped and allow retrying', () => {
  const outcomes = [
    [RoomMessageID.RM_AUTO_INVITE_REQUEST, { 1: -1 }, 'matchmaking rejected -1'],
    [RoomMessageID.RM_AUTO_INVITE_TIMEOUT_NOTIFY, {}, 'matchmaking timed out'],
    [RoomMessageID.RM_AUTO_INVITE_CANCEL_REQUEST, { 1: 0 }, 'Matchmaking cancelled'],
    [RoomMessageID.RM_AUTO_INVITE_CANCEL_NOTIFY, {}, 'Matchmaking cancelled'],
  ] as const;
  for (const [messageId, fields, status] of outcomes) {
    const s = new Session();
    try {
      s.phase = 'ready'; s.fieldId = 101;
      s.matchFields = [{ id: 101, size: 19, main: 1200, periods: 3, byoyomi: 60 }];
      s.matchSettings = s.matchFields[0];
      s.fgwConnection = { send() {}, close() {} };
      s.match();
      s.gameSvrMgrProcess(messageId, decode(encode(fields)));
      assert.equal(s.snapshot().phase, 'ready');
      assert.equal(s.snapshot().status, status);
      assert.equal(s.fieldId, 101);

      // Refreshes and duplicate terminal messages must preserve the explanation.
      s.gameSvrMgrProcess(RoomMessageID.RM_FETCH_ALL_FIELD_INFO_REQUEST, decode(encode({ 1: 0 })));
      s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_CANCEL_NOTIFY, decode(encode({})));
      assert.equal(s.status, status);
      s.match();
      assert.equal(s.phase, 'matching');
      assert.equal(s.status, 'Searching for 19,20m60s...');
      s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_REQUEST, decode(encode({ 1: 0 })));
      assert.equal(s.phase, 'matching');
      assert.equal(s.status, 'Searching for 19,20m60s...');
    } finally {
      s.close();
    }
  }
});

test('clicking the searching button cancels the search and another button restarts it', () => {
  const s = new Session(), sent: [Message, Message][] = [];
  try {
    s.phase = 'ready';
    s.matchFields = [
      { id: 101, size: 19, main: 1200, periods: 3, byoyomi: 60 },
      { id: 102, size: 19, main: 300, periods: 3, byoyomi: 30 },
    ];
    s.fieldId = 101; s.matchSettings = s.matchFields[0];
    s.fgwConnection = { send: (command, payload) => sent.push(unpack(Buffer.from(payload))), close() {} };
    s.match();
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_REQUEST, decode(encode({ 1: 0 })));
    assert.equal(s.status, 'Searching for 19,20m60s...');

    // The searching button cancels instead of starting a second search.
    s.cancelMatch();
    assert.equal(sent.at(-1)![0].one(1), RoomMessageID.RM_AUTO_INVITE_CANCEL_REQUEST);
    // The UI stops searching immediately; only the wire exchange waits.
    assert.equal(s.phase, 'ready');
    assert.equal(s.status, 'Matchmaking cancelled');
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_CANCEL_NOTIFY, decode(encode({})));
    assert.equal(s.phase, 'ready');
    assert.equal(s.status, 'Matchmaking cancelled');
    assert.equal(s.fieldId, 101);

    // Another button keeps searching, with the new time control.
    s.match();
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_REQUEST, decode(encode({ 1: 0 })));
    s.switchMatch(102);
    assert.equal(s.fieldId, 102);
    assert.equal(s.status, 'Searching for 19,5m30s...');
    assert.equal(s.phase, 'matching');
    assert.equal(sent.at(-1)![0].one(1), RoomMessageID.RM_AUTO_INVITE_CANCEL_REQUEST);
    const before = sent.length;
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_CANCEL_NOTIFY, decode(encode({})));
    assert.equal(s.phase, 'matching');
    assert.equal(s.status, 'Searching for 19,5m30s...');
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1)![0].one(1), RoomMessageID.RM_AUTO_INVITE_REQUEST);
    assert.equal(sent.at(-1)![1].one(1), 102);
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_REQUEST, decode(encode({ 1: 0 })));
    assert.equal(s.status, 'Searching for 19,5m30s...');

    // Cancelling a pending switch drops the queued search entirely.
    s.switchMatch(101);
    assert.equal(s.fieldId, 101);
    s.cancelMatch();
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_CANCEL_NOTIFY, decode(encode({})));
    assert.equal(s.phase, 'ready');
    assert.equal(s.status, 'Matchmaking cancelled');
  } finally {
    s.close();
  }
});

test('rapid time control clicks converge on the latest choice without losing a click', () => {
  const s = new Session(), sent: [Message, Message][] = [];
  const last = () => sent.at(-1)!;
  const ackRequest = () => s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_REQUEST, decode(encode({ 1: 0 })));
  const ackCancel = () => s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_CANCEL_NOTIFY, decode(encode({})));
  try {
    s.phase = 'ready';
    s.matchFields = [
      { id: 101, size: 19, main: 1200, periods: 3, byoyomi: 60 },
      { id: 100, size: 19, main: 300, periods: 3, byoyomi: 30 },
    ];
    s.fieldId = 101; s.matchSettings = s.matchFields[0];
    s.fgwConnection = { send: (command, payload) => sent.push(unpack(Buffer.from(payload))), close() {} };

    // First click starts the search and the UI shows it before the server replies.
    s.selectMatchField(101);
    assert.equal(s.phase, 'matching');
    assert.equal(s.status, 'Searching for 19,20m60s...');
    assert.equal(last()[0].one(1), RoomMessageID.RM_AUTO_INVITE_REQUEST);
    assert.equal(last()[1].one(1), 101);
    ackRequest();

    // A click on another control switches the search instantly.
    s.selectMatchField(100);
    assert.equal(s.fieldId, 100);
    assert.equal(s.status, 'Searching for 19,5m30s...');
    assert.equal(last()[0].one(1), RoomMessageID.RM_AUTO_INVITE_CANCEL_REQUEST);
    ackCancel();
    assert.equal(last()[0].one(1), RoomMessageID.RM_AUTO_INVITE_REQUEST);
    assert.equal(last()[1].one(1), 100);

    // Further clicks during the cancel keep only the newest choice.
    ackRequest();
    s.selectMatchField(101);
    s.selectMatchField(100);
    s.selectMatchField(101);
    assert.equal(s.fieldId, 101);
    assert.equal(s.status, 'Searching for 19,20m60s...');
    assert.equal(last()[0].one(1), RoomMessageID.RM_AUTO_INVITE_CANCEL_REQUEST);
    ackCancel();
    assert.equal(last()[0].one(1), RoomMessageID.RM_AUTO_INVITE_REQUEST);
    assert.equal(last()[1].one(1), 101);
    ackRequest();

    // Clicking the searching control stops at once and leaves no search behind.
    const packets = sent.length;
    s.selectMatchField(101);
    assert.equal(s.phase, 'ready');
    assert.equal(s.status, 'Matchmaking cancelled');
    assert.equal(sent.length, packets + 1);
    assert.equal(last()[0].one(1), RoomMessageID.RM_AUTO_INVITE_CANCEL_REQUEST);
    ackCancel();
    assert.equal(s.phase, 'ready');
    assert.equal(sent.length, packets + 1);
  } finally {
    s.close();
  }
});

test('cancelling before the search is confirmed still stops it on the server', () => {
  const s = new Session(), sent: [Message, Message][] = [];
  try {
    s.phase = 'ready'; s.fieldId = 101;
    s.matchFields = [{ id: 101, size: 19, main: 1200, periods: 3, byoyomi: 60 }];
    s.matchSettings = s.matchFields[0];
    s.fgwConnection = { send: (command, payload) => sent.push(unpack(Buffer.from(payload))), close() {} };

    s.match();
    assert.equal(sent.at(-1)![0].one(1), RoomMessageID.RM_AUTO_INVITE_REQUEST);
    // The click is instant even though the request is still unanswered.
    s.cancelMatch();
    assert.equal(s.phase, 'ready');
    assert.equal(sent.length, 1);
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_REQUEST, decode(encode({ 1: 0 })));
    assert.equal(sent.length, 2);
    assert.equal(sent.at(-1)![0].one(1), RoomMessageID.RM_AUTO_INVITE_CANCEL_REQUEST);
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_CANCEL_NOTIFY, decode(encode({})));
    assert.equal(s.phase, 'ready');
    assert.equal(s.status, 'Matchmaking cancelled');
  } finally {
    s.close();
  }
});

test('a repeated click while a switch is in flight keeps the requested search', () => {
  const s = new Session(), sent: [Message, Message][] = [];
  try {
    s.phase = 'ready'; s.fieldId = 101;
    s.matchFields = [
      { id: 101, size: 19, main: 1200, periods: 3, byoyomi: 60 },
      { id: 100, size: 19, main: 300, periods: 3, byoyomi: 30 },
    ];
    s.matchSettings = s.matchFields[0];
    s.fgwConnection = { send: (command, payload) => sent.push(unpack(Buffer.from(payload))), close() {} };

    s.match();
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_REQUEST, decode(encode({ 1: 0 })));
    s.selectMatchField(100);
    const packets = sent.length;
    // The switch is still unconfirmed, so an impatient repeat click must not
    // turn into a cancel.
    s.selectMatchField(100);
    assert.equal(s.phase, 'matching');
    assert.equal(s.status, 'Searching for 19,5m30s...');
    assert.equal(sent.length, packets);
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_CANCEL_NOTIFY, decode(encode({})));
    assert.equal(sent.at(-1)![0].one(1), RoomMessageID.RM_AUTO_INVITE_REQUEST);
    assert.equal(sent.at(-1)![1].one(1), 100);
    // Once confirmed, the same click stops the search.
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_REQUEST, decode(encode({ 1: 0 })));
    s.selectMatchField(100);
    assert.equal(s.phase, 'ready');
    assert.equal(sent.at(-1)![0].one(1), RoomMessageID.RM_AUTO_INVITE_CANCEL_REQUEST);
  } finally {
    s.close();
  }
});

test('a click after cancelling starts the chosen time control in one step', () => {
  const s = new Session(), sent: [Message, Message][] = [];
  try {
    s.phase = 'ready';
    s.matchFields = [
      { id: 108, size: 19, main: 60, periods: 3, byoyomi: 20 },
      { id: 100, size: 19, main: 300, periods: 3, byoyomi: 30 },
      { id: 101, size: 19, main: 1200, periods: 3, byoyomi: 60 },
    ];
    s.fieldId = 101; s.matchSettings = s.matchFields[2];
    s.fgwConnection = { send: (command, payload) => sent.push(unpack(Buffer.from(payload))), close() {} };

    // 3rd, 3rd, 2nd: the last click must start searching the 2nd control
    // instead of only selecting it.
    s.selectMatchField(101);
    assert.equal(sent.at(-1)![1].one(1), 101);
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_REQUEST, decode(encode({ 1: 0 })));
    s.selectMatchField(101);
    assert.equal(s.phase, 'ready');
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_CANCEL_NOTIFY, decode(encode({})));
    assert.equal(s.phase, 'ready');
    const packets = sent.length;
    s.selectMatchField(100);
    assert.equal(s.phase, 'matching');
    assert.equal(s.fieldId, 100);
    assert.equal(s.status, 'Searching for 19,5m30s...');
    assert.equal(sent.length, packets + 1);
    assert.equal(sent.at(-1)![0].one(1), RoomMessageID.RM_AUTO_INVITE_REQUEST);
    assert.equal(sent.at(-1)![1].one(1), 100);
  } finally {
    s.close();
  }
});

test('restarting the same time control before the cancel reply starts a new search', () => {
  const s = new Session(), sent: [Message, Message][] = [];
  try {
    s.phase = 'ready'; s.fieldId = 101;
    s.matchFields = [{ id: 101, size: 19, main: 1200, periods: 3, byoyomi: 60 }];
    s.matchSettings = s.matchFields[0];
    s.fgwConnection = { send: (command, payload) => sent.push(unpack(Buffer.from(payload))), close() {} };

    s.match();
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_REQUEST, decode(encode({ 1: 0 })));
    s.selectMatchField(101); // stop
    assert.equal(s.phase, 'ready');
    s.selectMatchField(101); // search again before the cancel reply
    assert.equal(s.phase, 'matching');
    assert.equal(s.status, 'Searching for 19,20m60s...');
    s.gameSvrMgrProcess(RoomMessageID.RM_AUTO_INVITE_CANCEL_NOTIFY, decode(encode({})));
    assert.equal(s.phase, 'matching');
    assert.equal(s.status, 'Searching for 19,20m60s...');
    assert.equal(sent.at(-1)![0].one(1), RoomMessageID.RM_AUTO_INVITE_REQUEST);
    assert.equal(sent.at(-1)![1].one(1), 101);
  } finally {
    s.close();
  }
});

test('late matchmaking endings do not interrupt joining or playing', () => {
  const s = new Session();
  try {
    for (const phase of ['joining', 'playing'] as const) {
      s.phase = phase; s.status = 'Game in progress';
      for (const messageId of [RoomMessageID.RM_AUTO_INVITE_REQUEST, RoomMessageID.RM_AUTO_INVITE_TIMEOUT_NOTIFY,
        RoomMessageID.RM_AUTO_INVITE_CANCEL_REQUEST, RoomMessageID.RM_AUTO_INVITE_CANCEL_NOTIFY]) {
        s.gameSvrMgrProcess(messageId, decode(encode({ 1: -1 })));
        assert.equal(s.phase, phase);
        assert.equal(s.status, 'Game in progress');
      }
    }
  } finally {
    s.close();
  }
});

test('a failed matchmaking send preserves the finished game screen and result', () => {
  const {s, notify} = countingSession();
  notify(GoGameMessageID.GC_SET_GAME_END_NOTIFY, {1:0,2:2,4:3}); s.fieldId = 101;
  s.fgwConnection!.send = () => {throw Error('Send failed');};
  assert.throws(() => s.match(), /Send failed/);
  assert.equal(s.phase, 'finished'); assert.equal(s.result, 'W+R');
  assert.equal(s.color, 1); assert.equal(s.gameOver, true); assert.notDeepEqual(s.roomKey, {});
  s.close();
});

test('game start announces once, including starting as White, while synchronization and restoration stay silent', () => {
  const sounds: string[] = [], s = new Session({onSound:name=>sounds.push(name)});
  s.uid = 42; s.phase = 'matching';
  const header = decode(encode({8:63}));
  const start = decode(encode({1:{7:30},6:23,7:202,9:[{1:42,6:2,7:300,8:3,9:30}]}));
  s.gameSvrProcess(GoGameMessageID.GC_START_SET_PIECE_NOTIFY, start, header); s.gameSvrProcess(GoGameMessageID.GC_START_SET_PIECE_NOTIFY, start, header);
  assert.deepEqual(sounds, ['start-play']); assert.equal(s.color, 2); assert.equal(s.clocks[2].periodLength, 30);
  const env = decode(encode({1:0,2:{7:30},3:[{1:42,6:2,7:300,8:3,9:10}],6:3,7:23,10:202,12:GAME_SVR,13:63}));
  s.gameSvrProcess(GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, env, header); assert.deepEqual(sounds, ['start-play']);
  s.gameSvrProcess(GoGameMessageID.GC_GAME_COUNTDOWN_NOTIFY, decode(encode({2:0,3:2,4:10,5:42})), header); assert.equal(s.clocks[2].periodLength, 30);
  s.close(); s.uid = 42; s.phase = 'resuming';
  s.gameSvrProcess(GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, env, header); s.gameSvrProcess(GoGameMessageID.GC_START_SET_PIECE_NOTIFY, start, header);
  assert.deepEqual(sounds, ['start-play']);
  s.close(); s.uid = 42; s.phase = 'joining';
  s.gameSvrProcess(GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, env, header); s.gameSvrProcess(GoGameMessageID.GC_START_SET_PIECE_NOTIFY, start, header);
  assert.deepEqual(sounds, ['start-play','start-play']); s.close();
});

test('spectator start and environment snapshots stay silent while live moves remain audible', () => {
  for (const id of [GoGameMessageID.GC_START_SET_PIECE_NOTIFY, GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST]) {
    const sounds: string[] = [], s = new Session({ onSound: name => sounds.push(name) });
    try {
      s.uid = 42; s.phase = 'joining'; s.spectating = true;
      s.roomKey = { 1: GAME_SVR, 2: 63, 3: 23, 4: 202 };
      const header = decode(encode({ 7: GAME_SVR, 8: 63 }));
      const snapshot = id === GoGameMessageID.GC_START_SET_PIECE_NOTIFY
        ? { 1: { 7: 30 }, 6: 23, 7: 202, 9: [{ 1: 99, 6: 1 }, { 1: 100, 6: 2 }] }
        : { 1: 0, 2: { 7: 30 }, 3: [{ 1: 99, 6: 1 }, { 1: 100, 6: 2 }], 6: 3, 7: 23, 10: 202, 12: GAME_SVR, 13: 63 };
      s.gameSvrProcess(id, decode(encode(snapshot)), header);
      assert.equal(s.phase, 'playing');
      assert.deepEqual(sounds, []);
      s.gameSvrProcess(GoGameMessageID.GC_SET_PIECE_NOTIFY, decode(encode({ 1: 3, 2: 3, 3: 1 })), header);
      assert.equal(s.board.moves.length, 1);
      assert.deepEqual(sounds, ['stone']);
    } finally { s.close(); }
  }
});

const koSequence = [[0,1],[1,1],[1,0],[0,2],[2,1],[2,2],[10,10],[1,3],[1,2]];
const suicideSequence = [[1,0],[10,10],[0,1],[11,10],[2,1],[12,10],[1,2]];
function position(sequence: readonly (readonly number[])[]) {
  const board = new Board();
  for (const [x,y] of sequence) board.play(x,y);
  return board;
}

test('ko and suicide validation are immutable, including the former authoritative bypass', () => {
  for (const [sequence, point, reason] of [[koSequence,[1,1],/ko/],[suicideSequence,[1,1],/suicide/]] as const) {
    const board = position(sequence), before = structuredClone(board);
    assert.throws(()=>board.checkMove(...point),reason);
    assert.throws(()=>board.play(...point),reason);
    assert.throws(()=>(board.play as (...args: unknown[]) => unknown)(...point,board.turn,true),reason);
    assert.deepEqual(structuredClone(board),before);
  }
});

test('illegal online moves cannot change stones, history, clocks, play audio, or send a packet', () => {
  for (const [sequence, reason] of [[koSequence,/ko/],[suicideSequence,/suicide/]] as const) {
    const sent: Parameters<Transport["send"]>[] = [], sounds: string[] = [], s = new Session({onSound:name=>sounds.push(name)});
    s.board = position(sequence); s.phase = 'playing'; s.color = s.board.turn;
    s.roomKey = {1:GAME_SVR,2:63,3:23,4:202};
    s.clocks = {2:{main:120,periods:3,byoyomi:60,at:Date.now()/1000}};
    s.fgwConnection = {send:(...args)=>sent.push(args),close(){}};
    const before = structuredClone(s.board), clocks = structuredClone(s.clocks);
    assert.throws(()=>s.play(1,1),reason);
    assert.deepEqual(structuredClone(s.board),before); assert.deepEqual(s.clocks,clocks);
    assert.equal(s.pending,false); assert.equal(s.pendingMove,null);
    assert.deepEqual(sent,[]); assert.deepEqual(sounds,[]); s.close();
  }
});

test('ko remains illegal after confirmed captures and reconnecting, but recapture after a ko threat is legal', () => {
  const sent: Parameters<Transport["send"]>[] = [], s = new Session(); s.phase = 'playing'; s.uid = 42; s.color = 2;
  s.board = position(koSequence.slice(0,-1)); s.roomKey = {1:GAME_SVR,2:63,3:23,4:202};
  s.fgwConnection = {send:(...args)=>sent.push(args),close(){}};
  s.gameSvrProcess(GoGameMessageID.GC_SET_PIECE_NOTIFY,decode(encode({1:1,2:2,3:1,5:{1:1}})),decode(encode({})));
  assert.throws(()=>s.play(1,1),/ko/); assert.equal(sent.length,0);
  const env = decode(encode({1:0,3:[{1:42,6:2}],4:koSequence.map(([x,y],i)=>({1:1,2:x,3:y,4:i%2+1})),6:3,7:23,10:202,12:GAME_SVR,13:63}));
  s.phase = 'resuming'; s.gameSvrProcess(GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST,env,decode(encode({})));
  assert.throws(()=>s.play(1,1),/ko/); assert.equal(sent.length,0);

  s.board.play(15,15); s.board.play(16,15); s.play(1,1);
  assert.equal(sent.length,1); assert.equal(s.board.stones[20],2); assert.equal(s.board.stones[39],0); s.close();
});

test('capturing to gain a liberty is legal even when the intersection starts surrounded', () => {
  const board = new Board(5);
  for (const [x,y] of [[2,0],[1,1],[3,1],[0,2],[4,2],[1,3],[3,3],[2,4]]) board.play(x,y,1);
  for (const [x,y] of [[2,1],[1,2],[3,2],[2,3]]) board.play(x,y,2);
  const before = structuredClone(board), candidate = board.checkMove(2,2,1);
  assert.deepEqual(structuredClone(board),before); assert.equal(candidate.captures,4);
  board.play(2,2,1); assert.equal(board.stones[12],1); assert.equal(board.captures[1],4);
});


test('session updates are coalesced and expose the completed command and packet state', async () => {
  const updates: SessionState[] = [];
  const s = new Session({ onChange: state => updates.push(state) });
  setupFoxGame(s);
  s.play(3, 3);
  assert.equal(updates.length, 0);
  await Promise.resolve();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].moves, 1);
  s.changed();
  await Promise.resolve();
  assert.equal(updates.length, 1);
  s.phase = 'playing'; s.color = 1;
  s.gameSvrProcess(GoGameMessageID.GC_GAME_COUNTDOWN_NOTIFY, decode(encode({1:2,2:45,3:3,4:20,5:true})), decode(encode({})));
  await Promise.resolve();
  assert.equal(updates.length, 2);
  assert.equal(updates[1].clocks[2].main, 45);
  s.close();
  await Promise.resolve();
  assert.equal(updates.at(-1)!.phase, 'disconnected');
});


test('player names and ranks follow their colors through game start and restoration', () => {
  const s = new Session();
  s.phase = 'joining'; s.uid = 42;
  const users = [
    {1:42,2:'account-one',3:'棋手一',4:20,6:1,7:300,8:3,9:30},
    {1:43,2:'BambooMoon',4:17,6:2,7:300,8:3,9:30}
  ];
  s.gameSvrProcess(GoGameMessageID.GC_START_SET_PIECE_NOTIFY, decode(encode({6:23,7:202,9:users})), decode(encode({8:63})));
  assert.deepEqual(s.snapshot().players, {
    1:{id:42,name:'棋手一',rank:'3d'}, 2:{id:43,name:'BambooMoon',rank:'1k'}
  });
  s.gameSvrProcess(GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, decode(encode({1:0,3:[{...users[1],6:1,4:18},{...users[0],6:2,4:21}],6:3,7:23,10:202,12:GAME_SVR,13:63})), decode(encode({})));
  assert.equal(s.color, 2);
  assert.deepEqual(s.snapshot().players, {
    1:{id:43,name:'BambooMoon',rank:'1d'}, 2:{id:42,name:'棋手一',rank:'4d'}
  });
  s.gameSvrProcess(GoGameMessageID.GC_FETCH_GAME_ENV_REQUEST, decode(encode({1:0,3:[{1:43,6:1},{1:42,6:2}],6:5,7:23,10:202,12:GAME_SVR,13:63})), decode(encode({})));
  assert.equal(s.snapshot().players[2].name, '棋手一');
  s.fgwConnection = {send(){},close(){}}; s.fieldId = 101; s.match();
  assert.deepEqual(s.snapshot().players, {});
  s.close();
});

test('rank labels cover kyu, dan, professional and unavailable ranks', () => {
  for (const [rank, label] of [[0,'18k'],[17,'1k'],[18,'1d'],[26,'9d'],[27,'1p'],[35,'9p'],[-1,''],[100,'1p'],[101,'2p'],[103,'4p'],[108,'9p'],[109,''],[99,''],[null,'']] as const) {
    assert.equal(game.rankLabel(rank as number), label);
  }
});

test('time controls use compact minute and byoyomi notation', () => {
  assert.equal(game.timeLabel({main:60,periods:3,byoyomi:20}), '1m20s');
  assert.equal(game.timeLabel({main:45,periods:0,byoyomi:0}), '45s');
  assert.equal(game.timeLabel({main:0,periods:5,byoyomi:30}), '30s');
});


test('resignation previews the result and returns to live play on rejection', () => {
  for (const [moves, color, result] of [[10, 1, 'Void'], [11, 1, 'W+R'], [11, 2, 'B+R']] as const) {
    const {s, notify} = countingSession();
    try {
      s.color = color;
      for (let x = 0; x < moves; x++) s.board.play(x, 3);
      s.resign();
      assert.equal(s.snapshot().phase, 'playing');
      assert.equal(s.snapshot().game_over, false);
      assert.equal(s.snapshot().result, '');
      assert.equal(s.snapshot().resignationResult, result);
      assert.equal(s.snapshot().pending, true);
      notify(GoGameMessageID.GC_GIVE_UP_REQUEST, {1: 7});
      assert.equal(s.snapshot().phase, 'playing');
      assert.equal(s.snapshot().game_over, false);
      assert.equal(s.snapshot().result, '');
      assert.equal(s.snapshot().resignationResult, undefined);
      assert.equal(s.snapshot().notice?.error, true);
      s.resign();
      notify(GoGameMessageID.GC_GIVE_UP_REQUEST, {1: 0});
      assert.equal(s.snapshot().game_over, false);
      assert.equal(s.snapshot().resignationResult, result);
      assert.equal(s.snapshot().pending, true);
      notify(GoGameMessageID.GC_SET_GAME_END_NOTIFY, result === 'Void'
        ? {1: 0, 2: 3 - color, 3: 0, 4: 8}
        : {1: 0, 2: 3 - color, 3: -1, 4: 3});
      assert.equal(s.snapshot().phase, 'finished');
      assert.equal(s.snapshot().game_over, true);
      assert.equal(s.snapshot().result, result);
      assert.equal(s.snapshot().resignationResult, undefined);
      assert.equal(s.snapshot().pending, false);
    } finally { s.close(); }
  }
});

test('resignation can follow an unconfirmed placement and remains pending after its reply', () => {
  for (const rejected of [false, true]) {
    const s = new Session(), sent: number[] = [];
    try {
      s.fgwConnection = {send(service, payload) { sent.push(unpack(Buffer.from(payload))[0].number(1)); }, close() {}};
      s.phase = 'playing'; s.color = 1; s.roomKey = {1: GAME_SVR, 2: 63};
      s.play(3, 3); s.resign();
      assert.deepEqual(sent, [201, 311]);
      assert.equal(s.snapshot().pendingMove, false);
      assert.throws(() => s.resign(), /waiting to confirm/);
      s.gameSvrProcess(rejected ? 201 : 203, decode(encode(rejected ? {1: 7} : {1: 3, 2: 3, 3: 1})), decode(encode({})));
      assert.equal(s.pending, true);
      assert.throws(() => s.resign(), /waiting to confirm/);
      s.gameSvrProcess(GoGameMessageID.GC_GIVE_UP_REQUEST, decode(encode({1: 7})), decode(encode({})));
      assert.equal(s.pending, false);
    } finally { s.close(); }
  }
});


test('a rejected resignation preserves a placement still awaiting confirmation', () => {
  const s = new Session();
  try {
    s.fgwConnection = {send() {}, close() {}};
    s.phase = 'playing'; s.color = 1; s.roomKey = {1: GAME_SVR, 2: 63};
    s.play(3, 3); s.resign();
    s.gameSvrProcess(GoGameMessageID.GC_GIVE_UP_REQUEST, decode(encode({1: 7})), decode(encode({})));
    assert.equal(s.pending, true);
    assert.equal(s.snapshot().pendingMove, true);
    assert.equal(s.board.stones[3 * 19 + 3], 1);
    s.gameSvrProcess(GoGameMessageID.GC_SET_PIECE_NOTIFY, decode(encode({1: 3, 2: 3, 3: 1})), decode(encode({})));
    assert.equal(s.pending, false);
    assert.equal(s.board.moves.length, 1);
  } finally { s.close(); }
});
