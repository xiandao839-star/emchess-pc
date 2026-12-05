import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { AutoChatGenerator, ChatEventKind } from '../src/core/autoChatGenerator';
import { DebugRingBuffer, formatDebugFilename } from '../src/core/debugRingBuffer';
import {
  applyHumanizedMoveSelection,
  computeHumanChatDelayMs,
  computeHumanMoveDelayMs,
} from '../src/core/humanizer';
import { MatchStore } from '../src/core/matchStore';
import { AnalysisResult, STARTPOS_FEN } from '../src/core/types';
import { SocketIoWebViewBridge } from '../src/protocol/socketIoBridge';
import {
  captureBinaryChatTemplate,
  captureBinaryMoveTemplate,
  captureTextChatTemplate,
  captureTextMoveTemplate,
  decodeBinaryZigaFrame,
  decodeSocketIoTextFrame,
  encodeOutgoingChatPacket,
  encodeOutgoingMovePacket,
  ZIGA_CMD,
} from '../src/protocol/zigaProtocol';

const ROOT_DIR = path.resolve(__dirname, '..');

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

describe('Stealth Pro Compliance & Cross-Check Audit', () => {
  it('Rule 1: 100% WebSocket Native — ZERO sendInputEvent or simulated canvas clicks in src/', () => {
    const srcFiles = walkFiles(path.join(ROOT_DIR, 'src'));
    expect(srcFiles.length).toBeGreaterThan(0);

    for (const file of srcFiles) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content).not.toMatch(/sendInputEvent/i);
      expect(content).not.toMatch(/dispatchEvent\s*\(\s*new\s+MouseEvent/i);
    }

    const preloadContent = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'main', 'webviewPreload.ts'),
      'utf8'
    );
    expect(preloadContent).toContain('originalSend.call(target.ws, payload)');
    expect(preloadContent).toContain('MutationObserver');
  });

  it('Rule 2: Zero Tech Leak — ZERO forbidden technical strings anywhere in src/renderer/', () => {
    const rendererFiles = walkFiles(path.join(ROOT_DIR, 'src', 'renderer'));
    expect(rendererFiles.length).toBeGreaterThanOrEqual(3);

    const forbiddenPatterns = [
      /pikafish/i,
      /nnue/i,
      /socket\.io/i,
      /chessdb/i,
      /ecoponder/i,
      /127\.0\.0\.1/,
      /wss:\/\//i,
      /sv\.ziga\.games/i,
      /33,000/,
      /extreme_book/i,
      /devtools/i,
      /18091/,
    ];

    for (const file of rendererFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const pat of forbiddenPatterns) {
        expect(content, `Forbidden pattern ${pat} leaked in ${path.basename(file)}`).not.toMatch(pat);
      }
    }

    const html = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'), 'utf8');
    expect(html).toContain('id="num-threads"');
    expect(html).toContain('id="sel-hash"');
    expect(html).toContain('id="debug-drawer" class="debug-drawer hidden"');

    const rendererTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'renderer.ts'), 'utf8');
    expect(rendererTs).toContain('https://zigavn.com/');
  });

  it('includes network-level ad blocking rules in main.ts', () => {
    const mainTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'main', 'main.ts'), 'utf8');
    expect(mainTs).toContain('googlesyndication.com');
    expect(mainTs).toContain('doubleclick.net');
    expect(mainTs).toContain('googleadservices.com');
    expect(mainTs).toContain('onBeforeRequest');
  });
});

describe('Native WebSocket Move/Chat Direct Encoding & Auto Side/Reset Fixes', () => {
  it('encodes Move 1 directly with incrementing 4-byte binary seqId (ZERO bait move needed)', () => {
    const store = new MatchStore();
    const bridge = new SocketIoWebViewBridge(store);

    // Incoming ROOM_SYNC binary packet carrying 4-byte seqId [0x00, 0x00, 0x00, 0x0A]
    const roomSync = new Uint8Array([0, 7, ZIGA_CMD.CMD_ROOM_SYNC_1B, 0x00, 0x00, 0x00, 0x0a, 0, 0]);
    bridge.handleWebViewFrame({
      direction: 'IN',
      url: 'wss://game',
      transport: 'websocket',
      isBinary: true,
      base64: Buffer.from(roomSync).toString('base64'),
      timestamp: 1000,
    });

    // No prior outgoing move template captured!
    expect(bridge.hasCapturedMoveTemplate()).toBe(false);
    expect(bridge.getSessionContext().seqId).toBe(10);

    const directMove = bridge.buildMovePayload('h2e2');
    expect(directMove).not.toBeNull();
    expect(directMove!.isBinary).toBe(true);

    const outBytes = Buffer.from(directMove!.base64!, 'base64');
    expect(outBytes.length).toBe(11);
    expect(outBytes[0]).toBe(0);
    expect(outBytes[1]).toBe(9);
    expect(outBytes[2]).toBe(ZIGA_CMD.CMD_MOVE);
    // Incrementing 4-byte seqId (10 -> 11 = 0x0B)
    expect(Array.from(outBytes.slice(3, 7))).toEqual([0x00, 0x00, 0x00, 0x0b]);
    expect(Array.from(outBytes.slice(7, 11))).toEqual([7, 2, 4, 2]);
  });

  it('replays real Ziga sequence 0xC6 -> 0x2B -> 0x2C -> 0x1A -> 0x8A -> 0x1C -> 0x17 -> 0xFD without 0x8A kicking to lobby', () => {
    const store = new MatchStore();
    const bridge = new SocketIoWebViewBridge(store);
    let matchStarts = 0;
    let gameEnds = 0;
    bridge.on('match-started', () => matchStarts++);
    bridge.on('game-ended', () => gameEnds++);

    const sendBin = (dir: 'IN' | 'OUT', bytes: number[], ts: number) =>
      bridge.handleWebViewFrame({
        direction: dir,
        url: 'wss://game',
        transport: 'websocket',
        isBinary: true,
        base64: Buffer.from(new Uint8Array(bytes)).toString('base64'),
        timestamp: ts,
      });

    // Previous game left stale non-startpos FEN and Black side
    store.dispatch({
      type: 'BoardSync',
      redBottom: false,
      syncedFen: '4k4/5R3/9/9/9/9/9/9/9/3K1R3 b - - 0 40',
      turn: 'b',
      resetHistory: true,
    });
    store.dispatch({ type: 'GameEnded' });

    // 1. 0xC6: Opponent joins room -> must NOT start match prematurely
    sendBin('IN', [0, 7, 0xc6, 0, 0, 0, 1, 0, 0], 1000);
    expect(matchStarts).toBe(0);
    expect(store.getState().matchActive).toBe(false);

    // 2. 0x2B (OUT Ready) + 0x2C (IN seat ready)
    sendBin('OUT', [0, 6, 0x2b, 0, 0, 0, 2, 1], 1100);
    sendBin('IN', [0, 7, 0x2c, 0, 0, 0, 3, 0, 0], 1150);
    expect(matchStarts).toBe(0);

    // 3. 0x1A (9 bytes) ending with 00 01 => RED (w), resets board cleanly to STARTPOS_FEN!
    sendBin('IN', [0, 7, 0x1a, 0, 0, 0, 4, 0x00, 0x01], 1200);
    expect(matchStarts).toBe(1);
    expect(store.getState().currentFen).toBe(STARTPOS_FEN);
    expect(store.getState().redBottom).toBe(true);
    expect(store.getState().myColor).toBe('w');
    expect(store.getState().phase).toBe('PLAYING_OUR_TURN');
    expect(store.canBotSearchOrMove()).toBe(true);

    // 4. 0x8A arrives 1ms right after 0x1A => MUST NOT end game or kick to lobby!
    sendBin('IN', [0, 7, 0x8a, 0, 0, 0, 5, 0, 0], 1201);
    expect(gameEnds).toBe(0);
    expect(store.getState().matchActive).toBe(true);
    expect(store.getState().phase).toBe('PLAYING_OUR_TURN');
    expect(store.canBotSearchOrMove()).toBe(true);

    // 5. Direct Move 1 (0x1C) + Chat (0x17) encoded with incrementing seqId (5 -> 6 -> 7)
    const mvPacket = bridge.buildMovePayload('h2e2');
    expect(mvPacket?.isBinary).toBe(true);
    const mvBytes = Buffer.from(mvPacket!.base64!, 'base64');
    expect(mvBytes[2]).toBe(0x1c);
    expect(mvBytes[6]).toBe(6);

    // Simulate our move OUT + opponent reply IN (0x1C)
    sendBin('OUT', Array.from(mvBytes), 2500);
    sendBin('IN', [0, 13, 0x1c, 0, 0, 0, 7, 7, 9, 6, 7, 0, 0, 2, 0x58], 4000);
    expect(store.getState().moveHistory).toEqual(['h2e2', 'h9g7']);

    const chatPacket = bridge.buildChatPayload('Chào bác nhé');
    expect(chatPacket?.isBinary).toBe(true);
    const chatBytes = Buffer.from(chatPacket!.base64!, 'base64');
    expect(chatBytes[2]).toBe(0x17);
    expect(chatBytes[6]).toBe(8);

    // 6. Real game end via 0xFD
    sendBin('IN', [0, 7, 0xfd, 0, 0, 0, 9, 0, 0], 5000);
    expect(gameEnds).toBe(1);
    expect(store.getState().matchActive).toBe(false);

    // 7. Next game starts via 0x1A ending with 01 00 => BLACK (b), WAITING_OPPONENT
    sendBin('IN', [0, 7, 0x1a, 0, 0, 0, 10, 0x01, 0x00], 6000);
    expect(matchStarts).toBe(2);
    expect(store.getState().currentFen).toBe(STARTPOS_FEN);
    expect(store.getState().redBottom).toBe(false);
    expect(store.getState().myColor).toBe('b');
    expect(store.getState().phase).toBe('WAITING_OPPONENT');
  });

  it('resets board & switches cleanly from Black (old game) to Red (new game) via seat matching', () => {
    const store = new MatchStore();
    const bridge = new SocketIoWebViewBridge(store);
    bridge.setPageUserIdentity('u100', 'HeroVN');

    // Old game ended while holding Black on a non-startpos FEN
    store.dispatch({
      type: 'BoardSync',
      redBottom: false,
      syncedFen: '4k4/5R3/9/9/9/9/9/9/9/3K1R3 b - - 0 40',
      turn: 'b',
      resetHistory: true,
    });
    store.dispatch({ type: 'GameEnded' });
    expect(store.getState().redBottom).toBe(false);
    expect(store.getState().matchActive).toBe(false);

    // New game starts with logged-in user seated as Red in players array
    bridge.handleWebViewFrame({
      direction: 'IN',
      url: 'ws://game',
      transport: 'socketio',
      isBinary: false,
      text: '42["new_game",{"roomId":555,"players":[{"id":"u100","username":"HeroVN","side":"red"},{"id":"u200","username":"Rival","side":"black"}]}]',
      timestamp: 5000,
    });

    const st = store.getState();
    expect(st.currentFen).toBe(STARTPOS_FEN);
    expect(st.moveHistory).toEqual([]);
    expect(st.redBottom).toBe(true);
    expect(st.myColor).toBe('w');
    expect(st.isSpectator).toBe(false);
    expect(st.phase).toBe('PLAYING_OUR_TURN');
    expect(store.canBotSearchOrMove()).toBe(true);
  });

  it('captures binary CMD_MOVE=28 template and encodes move cleanly', () => {
    const sample = new Uint8Array([0, 9, ZIGA_CMD.CMD_MOVE, 0x05, 0x11, 0x22, 0x33, 7, 2, 4, 2]);
    const tpl = captureBinaryMoveTemplate(sample);
    expect(tpl).not.toBeNull();

    const encoded = encodeOutgoingMovePacket('b2e2', true, false, tpl);
    expect(encoded).not.toBeNull();
    expect(encoded!.isBinary).toBe(true);

    const outBytes = Buffer.from(encoded!.base64!, 'base64');
    const decoded = decodeBinaryZigaFrame('OUT', outBytes, true, false);
    expect(decoded?.kind).toBe('move');
    if (decoded?.kind === 'move') {
      expect(decoded.uciMove).toBe('b2e2');
    }
  });

  it('captures Socket.IO text move & chat templates and encodes matching outgoing payloads', () => {
    const mvTpl = captureTextMoveTemplate('42["make_move",{"room":99,"x1":7,"y1":2,"x2":4,"y2":2}]');
    expect(mvTpl?.kind).toBe('socketio');
    const encMv = encodeOutgoingMovePacket('c3c4', true, false, mvTpl);
    expect(encMv?.isBinary).toBe(false);
    expect(encMv?.text).toContain('"room":99');
    const decMv = decodeSocketIoTextFrame('OUT', encMv!.text!, true, false);
    expect(decMv?.kind).toBe('move');
    if (decMv?.kind === 'move') expect(decMv.uciMove).toBe('c3c4');

    const chatTpl = captureTextChatTemplate('42["room_chat",{"room":99,"msg":"hello"}]');
    expect(chatTpl?.kind).toBe('socketio');
    const encChat = encodeOutgoingChatPacket('Chào bác nhé!', chatTpl);
    expect(encChat?.isBinary).toBe(false);
    expect(encChat?.text).toBe('42["room_chat",{"room":99,"msg":"Chào bác nhé!"}]');
  });

  it('captures binary CMD_CHAT_OUT_17=23 template and encodes UTF-8 Vietnamese chat', () => {
    const sampleText = Buffer.from('hi', 'utf8');
    const bodyLen = 5 + 2 + sampleText.length;
    const raw = new Uint8Array(2 + bodyLen);
    raw[0] = 0;
    raw[1] = bodyLen;
    raw[2] = ZIGA_CMD.CMD_CHAT_OUT_17;
    raw[3] = 0xaa;
    raw[7] = 0;
    raw[8] = sampleText.length;
    raw.set(sampleText, 9);

    const tpl = captureBinaryChatTemplate(raw);
    expect(tpl?.kind).toBe('binary');
    const encoded = encodeOutgoingChatPacket('Chiếu tướng bác ơi!', tpl);
    expect(encoded?.isBinary).toBe(true);
    const buf = Buffer.from(encoded!.base64!, 'base64');
    expect(buf[2]).toBe(ZIGA_CMD.CMD_CHAT_OUT_17);
    expect(buf[3]).toBe(0xaa);
    expect(buf.toString('utf8')).toContain('Chiếu tướng bác ơi!');
  });

  it('auto-detects side & locks spectator mode in MatchStore via WebView WebSocket frames', () => {
    const store = new MatchStore();
    const bridge = new SocketIoWebViewBridge(store);

    bridge.handleWebViewFrame({
      direction: 'IN',
      url: 'ws://game',
      transport: 'socketio',
      isBinary: false,
      text: '42["user_info",{"myUserId":"u999","redUserId":"u1","blackUserId":"u2"}]',
      timestamp: 1000,
    });
    expect(store.getState().isSpectator).toBe(true);
    expect(store.canBotSearchOrMove()).toBe(false);

    bridge.handleWebViewFrame({
      direction: 'IN',
      url: 'ws://game',
      transport: 'socketio',
      isBinary: false,
      text: '42["game_start",{"myUserId":"u2","redUserId":"u1","blackUserId":"u2","fen":"' + STARTPOS_FEN + '"}]',
      timestamp: 2000,
    });
    expect(store.getState().isSpectator).toBe(false);
    expect(store.getState().redBottom).toBe(false);
    expect(store.getState().myColor).toBe('b');
  });
});

describe('Anti-AI Humanizer & Combinatorial AutoChatGenerator', () => {
  it('never returns 0ms move or chat delays and obeys opening/middlegame/complex bounds', () => {
    const opening = computeHumanMoveDelayMs({
      fen: STARTPOS_FEN,
      moveUci: 'h2e2',
      ply: 2,
      sourceTag: 'BOOK',
      searchElapsedMs: 0,
      rng: () => 0.5,
    });
    expect(opening.targetThinkMs).toBeGreaterThanOrEqual(900);
    expect(opening.targetThinkMs).toBeLessThanOrEqual(2300);
    expect(opening.remainingWaitMs).toBeGreaterThanOrEqual(900);

    const midgame = computeHumanMoveDelayMs({
      fen: '2bakab2/9/2n1c1n2/p1p1p1p1p/9/9/P1P1P1P1P/2N1C1N2/9/2BAKAB2 w - - 0 10',
      moveUci: 'c2d4',
      ply: 18,
      sourceTag: 'NORM',
      searchElapsedMs: 250,
      rng: () => 0.5,
    });
    expect(midgame.targetThinkMs).toBeGreaterThanOrEqual(1800);
    expect(midgame.targetThinkMs).toBeLessThanOrEqual(5500);
    expect(midgame.remainingWaitMs).toBeGreaterThan(350);

    const complex = computeHumanMoveDelayMs({
      fen: '2bakab2/9/2n1c1n2/p1p1p1p1p/9/9/P1P1P1P1P/2N1C1N2/9/2BAKAB2 w - - 0 10',
      moveUci: 'c2e2',
      ply: 24,
      sourceTag: 'NORM',
      searchElapsedMs: 400,
      isCheck: true,
      rng: () => 0.5,
    });
    expect(complex.targetThinkMs).toBeGreaterThanOrEqual(4000);
    expect(complex.targetThinkMs).toBeLessThanOrEqual(9000);

    const chatDelay = computeHumanChatDelayMs('Chào bác, làm ván vui vẻ nhé!', () => 0.5);
    expect(chatDelay).toBeGreaterThanOrEqual(1500);
    expect(chatDelay).toBeLessThanOrEqual(4000);
  });

  it('selects PV2 in Natural mode when delta is small, but strictly preserves mates & checks', () => {
    const quietFen = '2bakab2/9/2n1c1n2/p1p1p1p1p/9/9/P1P1P1P1P/2N1C1N2/9/2BAKAB2 w - - 0 10';
    const analysis: AnalysisResult = {
      bestMove: 'e2e5',
      ponderMove: 'c9e7',
      pvList: [
        {
          rank: 1,
          bestMove: 'e2e5',
          score: { isMate: false, score: 40 },
          depth: 18,
          pvMoves: ['e2e5', 'c9e7'],
          nps: 300000,
          nodes: 100000,
        },
        {
          rank: 2,
          bestMove: 'c2d4',
          score: { isMate: false, score: 20 },
          depth: 18,
          pvMoves: ['c2d4', 'c9e7'],
          nps: 300000,
          nodes: 100000,
        },
      ],
      errorMessage: null,
      nps: 300000,
      isPonderHit: false,
      isBookHit: false,
      isCloudHit: false,
      isOnlyMove: false,
      isExtended: false,
      searchElapsedMs: 300,
      bestMoveChangedAtLastDepth: false,
      stopReason: 'NORM',
      activeThreadsUsed: 2,
    };

    const pickNatural = applyHumanizedMoveSelection({
      fen: quietFen,
      mySideIsRed: true,
      ply: 16,
      profile: 'natural',
      analysis,
      sourceTag: 'NORM',
      rng: () => 0.15,
    });
    expect(pickNatural.wasHumanized).toBe(true);
    expect(pickNatural.chosenMove).toBe('c2d4');

    const mateAnalysis: AnalysisResult = {
      ...analysis,
      pvList: [
        { ...analysis.pvList[0], score: { isMate: true, score: 3 } },
        analysis.pvList[1],
      ],
    };
    const pickMate = applyHumanizedMoveSelection({
      fen: quietFen,
      mySideIsRed: true,
      ply: 16,
      profile: 'natural',
      analysis: mateAnalysis,
      sourceTag: 'MATE',
      rng: () => 0.01,
    });
    expect(pickMate.wasHumanized).toBe(false);
    expect(pickMate.chosenMove).toBe('e2e5');
  });

  it('generates thousands of Vietnamese chat combinations and enforces cooldowns', () => {
    expect(AutoChatGenerator.countTotalCombinations()).toBeGreaterThan(5000);

    const gen = new AutoChatGenerator();
    const events: ChatEventKind[] = [
      'OPENING',
      'BIG_CAPTURE',
      'OPP_BLUNDER',
      'CHECK_OR_MATE',
      'COMEBACK',
      'OPP_SLOW',
      'WIN',
      'LOSS',
      'DRAW',
    ];
    for (const ev of events) {
      const msg = gen.composeUnique(ev, 'high');
      expect(msg.length).toBeGreaterThan(5);
    }

    const first = gen.maybeGenerate('BIG_CAPTURE', 'medium', { nowMs: 10000, force: true });
    expect(first).not.toBeNull();
    const blocked = gen.maybeGenerate('OPP_BLUNDER', 'medium', { nowMs: 15000, rng: () => 0.01 });
    expect(blocked).toBeNull();
    const allowed = gen.maybeGenerate('OPP_BLUNDER', 'medium', { nowMs: 30000, rng: () => 0.01 });
    expect(allowed).not.toBeNull();
  });
});

describe('Always-On Black-Box DebugRingBuffer (RAM, max 1,000 entries)', () => {
  it('enforces max 1,000 capacity, formats exact black-box lines, clears cleanly, and names .txt files', () => {
    const buf = new DebugRingBuffer(1000);
    for (let i = 0; i < 1050; i++) {
      buf.push({
        timestamp: 1700000000000 + i,
        direction: i % 2 === 0 ? 'IN' : 'OUT',
        isBinary: true,
        size: 11,
        rawPreview: `00 09 1C 00 00 00 ${i.toString(16).padStart(2, '0')}`,
        parsedEvent: `EVT_${i}`,
        phase: 'PLAYING_OUR_TURN',
        mySide: 'RED (w)',
        turn: 'w',
        roomId: '12345',
      });
    }

    expect(buf.size()).toBe(1000);
    const all = buf.getAll();
    expect(all[0]).toContain('EVT_50');
    expect(all[999]).toContain('EVT_1049');
    expect(all[999]).toContain('[State: PLAYING_OUR_TURN / RED (w) / turn=w / room=12345]');

    buf.clear();
    expect(buf.size()).toBe(0);
    expect(buf.getText()).toBe('');

    const fname = formatDebugFilename(new Date(2026, 11, 5, 9, 8, 7));
    expect(fname).toBe('emchess-debug-20261205-090807.txt');
  });
});

