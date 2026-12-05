import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  AutoChatGenerator,
  detectCustomChatMilestoneForPly,
  parseCustomChatPresets,
} from '../src/core/autoChatGenerator';
import { AutoFlowController, computeReadyDelayMs } from '../src/core/autoFlowController';
import { CloudBookPrefetcher } from '../src/core/cloudBook';
import { SharedEnginePool } from '../src/core/enginePool';
import { MatchStore } from '../src/core/matchStore';
import { OpeningBookManager } from '../src/core/openingBook';
import { resolveSearchMode, SearchDecision } from '../src/core/types';
import {
  HeadlessMultiSessionRunner,
  HeadlessRuntimeSettings,
  HeadlessWsLike,
} from '../src/protocol/headlessRunner';
import { SocketIoWebViewBridge } from '../src/protocol/socketIoBridge';
import {
  decodeBinaryZigaFrame,
  encodeAutoFlowEnterLobbyPacket,
  encodeAutoFlowQuickJoinPacket,
  encodeAutoFlowReadyPacket,
  toHexCompact,
  ZIGA_CMD,
} from '../src/protocol/zigaProtocol';

const ROOT_DIR = path.resolve(__dirname, '..');

function waitMs(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

class MockHeadlessWs implements HeadlessWsLike {
  public readyState = 0; // CONNECTING
  public binaryType?: string;
  public readonly sentFrames: Uint8Array[] = [];
  public closed = false;
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(public readonly url: string, public readonly sessionId: string) {}

  public addEventListener(
    type: 'open' | 'close' | 'error' | 'message',
    listener: (ev: unknown) => void
  ): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  public emitOpen(): void {
    this.readyState = 1;
    for (const cb of this.listeners.get('open') ?? []) cb({});
  }

  public emitBinary(bytes: number[]): void {
    const u8 = new Uint8Array(bytes);
    for (const cb of this.listeners.get('message') ?? []) {
      cb({ data: u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) });
    }
  }

  public send(data: string | ArrayBuffer | Uint8Array): void {
    if (data instanceof Uint8Array) {
      this.sentFrames.push(new Uint8Array(data));
    } else if (data instanceof ArrayBuffer) {
      this.sentFrames.push(new Uint8Array(data));
    } else {
      this.sentFrames.push(new Uint8Array(Buffer.from(data, 'utf8')));
    }
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    for (const cb of this.listeners.get('close') ?? []) cb({});
  }
}

describe('Feature 1: Auto-Flow Protocol, Hearts Parsing & Session Reset', () => {
  it('encodes exact Ziga Auto-Flow binary packets (0x45, 0x3B, 0x2B)', () => {
    const p45 = encodeAutoFlowEnterLobbyPacket();
    const p3b = encodeAutoFlowQuickJoinPacket();
    const p2b = encodeAutoFlowReadyPacket();

    expect(toHexCompact(Buffer.from(p45.base64!, 'base64'))).toBe('00 06 45 00 00 00 00 13');
    expect(toHexCompact(Buffer.from(p3b.base64!, 'base64'))).toBe('00 05 3B 00 00 00 00');
    expect(toHexCompact(Buffer.from(p2b.base64!, 'base64'))).toBe('00 06 2B 00 00 00 00 01');
  });

  it('extracts hearts (Tim) accurately from 0x05, 0x88, and 0x1B without false positives', () => {
    // 0x88 compact binary 1-byte hearts = 5
    const pkt88Bin = new Uint8Array([0x00, 0x06, 0x88, 0x00, 0x00, 0x00, 0x01, 0x05]);
    const ev88 = decodeBinaryZigaFrame('IN', pkt88Bin, true);
    expect(ev88?.kind).toBe('signal');
    if (ev88?.kind === 'signal') {
      expect(ev88.signalType).toBe('ACCOUNT_INFO');
      expect(ev88.hearts).toBe(5);
    }

    // 0x05 login info with embedded JSON hearts = 3
    const json05 = Buffer.from('{"userId":"guest1","hearts":3}', 'utf8');
    const bodyLen05 = 5 + json05.length;
    const pkt05 = new Uint8Array(2 + bodyLen05);
    pkt05[0] = (bodyLen05 >> 8) & 0xff;
    pkt05[1] = bodyLen05 & 0xff;
    pkt05[2] = ZIGA_CMD.CMD_LOGIN_INFO_05;
    pkt05.set(json05, 7);
    const ev05 = decodeBinaryZigaFrame('IN', pkt05, true);
    expect(ev05?.kind).toBe('signal');
    if (ev05?.kind === 'signal') {
      expect(ev05.hearts).toBe(3);
      expect(ev05.myUserId).toBe('guest1');
    }

    // 0x1B room sync with embedded JSON tim = 0
    const json1b = Buffer.from('{"roomId":99,"tim":0}', 'utf8');
    const bodyLen1b = 5 + json1b.length;
    const pkt1bJson = new Uint8Array(2 + bodyLen1b);
    pkt1bJson[0] = (bodyLen1b >> 8) & 0xff;
    pkt1bJson[1] = bodyLen1b & 0xff;
    pkt1bJson[2] = ZIGA_CMD.CMD_ROOM_SYNC_1B;
    pkt1bJson.set(json1b, 7);
    const ev1b = decodeBinaryZigaFrame('IN', pkt1bJson, true);
    expect(ev1b?.kind).toBe('signal');
    if (ev1b?.kind === 'signal') {
      expect(ev1b.hearts).toBe(0);
    }

    // Standard 9-byte binary 0x1B room sync [00 07 1B 00 00 00 0A 00 00] must NOT falsely report hearts=0
    const plain1b = new Uint8Array([0, 7, ZIGA_CMD.CMD_ROOM_SYNC_1B, 0, 0, 0, 10, 0, 0]);
    const evPlain1b = decodeBinaryZigaFrame('IN', plain1b, true);
    expect(evPlain1b?.kind).toBe('signal');
    if (evPlain1b?.kind === 'signal') {
      expect(evPlain1b.hearts).toBeUndefined();
    }
  });

  it('enforces 1.5s–2.5s ready delay bounds and runs full IN_LOBBY -> WAITING_READY -> hearts=0 reset flow', async () => {
    expect(computeReadyDelayMs(() => 0)).toBe(1500);
    expect(computeReadyDelayMs(() => 0.5)).toBe(2000);
    expect(computeReadyDelayMs(() => 1)).toBe(2500);

    const store = new MatchStore();
    const bridge = new SocketIoWebViewBridge(store);
    const sentHex: string[] = [];
    let resetCalls = 0;

    const controller = new AutoFlowController({
      getState: () => store.getState(),
      sendPayload: (payload) => {
        if (payload.isBinary && payload.base64) {
          sentHex.push(toHexCompact(Buffer.from(payload.base64, 'base64')));
        }
        return true;
      },
      onSessionReset: () => {
        resetCalls++;
        bridge.resetSession();
      },
      timing: {
        lobbyInitialDelayMinMs: 10,
        lobbyInitialDelayMaxMs: 10,
        lobbyBetweenStepMinMs: 10,
        lobbyBetweenStepMaxMs: 10,
        lobbyRetryIntervalMs: 5000,
        readyDelayMinMs: 15,
        readyDelayMaxMs: 15,
        sessionResetDelayMinMs: 10,
        sessionResetDelayMaxMs: 10,
        sessionResetCooldownMs: 50,
      },
    });

    store.subscribe((st) => controller.onStateChanged(st));
    bridge.on('hearts-updated', (info: { hearts: number }) => controller.onHeartsUpdated(info.hearts));

    controller.updateSettings({ autoFlowEnabled: true, autoResetSessionEnabled: true });

    // Open WS -> phase becomes IN_LOBBY -> should send 0x45 then 0x3B
    bridge.onWebViewSocketOpen();
    expect(store.getState().phase).toBe('IN_LOBBY');
    await waitMs(45);
    expect(sentHex.slice(0, 2)).toEqual([
      '00 06 45 00 00 00 00 13',
      '00 05 3B 00 00 00 00',
    ]);

    // Server sends 0x2C byte8=2 (WAITING_READY) -> should send 0x2B
    bridge.handleWebViewFrame({
      direction: 'IN',
      url: 'wss://game',
      transport: 'websocket',
      isBinary: true,
      base64: Buffer.from(new Uint8Array([0, 7, 0x2c, 0, 0, 0, 2, 0, 2])).toString('base64'),
      timestamp: Date.now(),
    });
    expect(store.getState().phase).toBe('WAITING_READY');
    await waitMs(40);
    expect(sentHex[2]).toBe('00 06 2B 00 00 00 00 01');

    // Server sends 0x88 with hearts = 0 -> should trigger auto session reset
    bridge.handleWebViewFrame({
      direction: 'IN',
      url: 'wss://game',
      transport: 'websocket',
      isBinary: true,
      base64: Buffer.from(new Uint8Array([0, 6, 0x88, 0, 0, 0, 3, 0])).toString('base64'),
      timestamp: Date.now(),
    });
    expect(store.getState().hearts).toBe(0);
    await waitMs(35);
    expect(resetCalls).toBe(1);
    expect(store.getState().sessionResetCount).toBe(1);
    expect(store.getState().hearts).toBeNull();

    controller.dispose();
  });
});

describe('Feature 2: Custom Chat Presets Manager & Fixed Milestones', () => {
  it('parses lines cleanly and picks non-repeating random presets across reshuffles', () => {
    const parsed = parseCustomChatPresets('  Chào bác! \n\nHay quá!\nChào bác!\n  Tái đấu nhé  \n');
    expect(parsed).toEqual(['Chào bác!', 'Hay quá!', 'Tái đấu nhé']);

    const gen = new AutoChatGenerator();
    gen.setCustomPresets(parsed);
    expect(gen.hasCustomPresets()).toBe(true);

    // First full cycle must contain all 3 unique presets without repeats
    const cycle1 = [
      gen.pickNextCustomPreset(),
      gen.pickNextCustomPreset(),
      gen.pickNextCustomPreset(),
    ];
    expect(new Set(cycle1).size).toBe(3);

    // Across 20 picks, consecutive duplicates must never occur
    let prev = cycle1[2];
    for (let i = 0; i < 20; i++) {
      const next = gen.pickNextCustomPreset();
      expect(next).not.toBeNull();
      expect(next).not.toBe(prev);
      prev = next;
    }
  });

  it('fires on AFTER_MOVE_4, MIDGAME, and GAME_END milestones while respecting custom cooldown', () => {
    expect(detectCustomChatMilestoneForPly(6)).toBeNull();
    expect(detectCustomChatMilestoneForPly(8)).toBe('AFTER_MOVE_4');
    expect(detectCustomChatMilestoneForPly(20)).toBe('MIDGAME');

    const gen = new AutoChatGenerator();
    gen.setCustomPresets('Câu 1\nCâu 2\nCâu 3');
    gen.setCustomCooldownMs(15000);

    const m1 = gen.maybeGenerateForMilestone('AFTER_MOVE_4', 'medium', { nowMs: 10_000 });
    expect(m1).not.toBeNull();

    // Duplicate AFTER_MOVE_4 in same match is suppressed
    expect(gen.maybeGenerateForMilestone('AFTER_MOVE_4', 'medium', { nowMs: 40_000 })).toBeNull();

    // MIDGAME during cooldown (5s < 15s) is blocked
    expect(gen.maybeGenerateForMilestone('MIDGAME', 'medium', { nowMs: 15_000 })).toBeNull();

    // MIDGAME after cooldown (20s >= 15s) succeeds with a different preset
    const m2 = gen.maybeGenerateForMilestone('MIDGAME', 'medium', { nowMs: 30_000 });
    expect(m2).not.toBeNull();
    expect(m2).not.toBe(m1);

    // GAME_END after cooldown succeeds with the 3rd unique preset
    const m3 = gen.maybeGenerateForMilestone('GAME_END', 'medium', { nowMs: 50_000 });
    expect(m3).not.toBeNull();
    expect(new Set([m1, m2, m3]).size).toBe(3);
  });
});

describe('Feature 3: SharedEnginePool & Headless Multi-Session Runner', () => {
  it('serializes concurrent session searches in FIFO order via SharedEnginePool', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];

    const pool = new SharedEnginePool(
      () => null,
      new OpeningBookManager(),
      new CloudBookPrefetcher(),
      async (_store, req) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(req.fen);
        await waitMs(15);
        inFlight--;
        return {
          analysis: {
            bestMove: 'h2e2',
            ponderMove: null,
            pvList: [],
            errorMessage: null,
            nps: 1000,
            isPonderHit: false,
            isBookHit: false,
            isCloudHit: false,
            isOnlyMove: false,
            isExtended: false,
            searchElapsedMs: 15,
            bestMoveChangedAtLastDepth: false,
            stopReason: 'NORM',
            activeThreadsUsed: 1,
          },
          sourceTag: 'NORM',
          elapsedMs: 15,
          nps: 1000,
        };
      }
    );

    const s1 = new MatchStore();
    const s2 = new MatchStore();
    const s3 = new MatchStore();
    const decSettings = {
      searchMode: resolveSearchMode('fast'),
      attackStyleEnabled: true,
      openingBookEnabled: false,
      cloudBookEnabled: false,
      ponderEnabled: true,
    };

    const [r1, r2, r3] = await Promise.all([
      pool.enqueueDecision('sess-1', s1, { fen: 'fen-1', mySideIsRed: true }, decSettings),
      pool.enqueueDecision('sess-2', s2, { fen: 'fen-2', mySideIsRed: true }, decSettings),
      pool.enqueueDecision('sess-3', s3, { fen: 'fen-3', mySideIsRed: true }, decSettings),
    ]);

    expect(maxInFlight).toBe(1);
    expect(order).toEqual(['fen-1', 'fen-2', 'fen-3']);
    expect(r1?.analysis.bestMove).toBe('h2e2');
    expect(r2?.analysis.bestMove).toBe('h2e2');
    expect(r3?.analysis.bestMove).toBe('h2e2');
    expect(pool.getTotalProcessed()).toBe(3);
  });

  it('runs 3 concurrent headless sessions end-to-end with auto-flow, moves, custom chat, game end, and zero-heart session reset', async () => {
    const socketsByIndex = new Map<number, MockHeadlessWs[]>();
    const allSockets: MockHeadlessWs[] = [];

    const mockPool = new SharedEnginePool(
      () => null,
      new OpeningBookManager(),
      new CloudBookPrefetcher(),
      async (): Promise<SearchDecision> => ({
        analysis: {
          bestMove: 'h2e2',
          ponderMove: null,
          pvList: [
            {
              rank: 1,
              bestMove: 'h2e2',
              score: { isMate: false, score: 35 },
              depth: 12,
              pvMoves: ['h2e2'],
              nps: 100000,
              nodes: 50000,
            },
          ],
          errorMessage: null,
          nps: 100000,
          isPonderHit: false,
          isBookHit: false,
          isCloudHit: false,
          isOnlyMove: false,
          isExtended: false,
          searchElapsedMs: 5,
          bestMoveChangedAtLastDepth: false,
          stopReason: 'NORM',
          activeThreadsUsed: 1,
        },
        sourceTag: 'NORM',
        elapsedMs: 5,
        nps: 100000,
      })
    );

    const runtimeSettings: HeadlessRuntimeSettings = {
      searchMode: resolveSearchMode('fast'),
      strengthProfile: 'max',
      attackStyleEnabled: true,
      openingBookEnabled: false,
      cloudBookEnabled: false,
      ponderEnabled: false,
      autoMoveEnabled: true,
      autoChatEnabled: true,
      chatIntensity: 'medium',
      customChatPresetsText: 'Test câu 1\nTest câu 2\nTest câu 3',
      chatCooldownSec: 5,
      autoFlowEnabled: true,
      autoResetSessionEnabled: true,
    };

    const runner = new HeadlessMultiSessionRunner(mockPool, runtimeSettings, {
      wsFactory: (url, sessionId) => {
        const ws = new MockHeadlessWs(url, sessionId);
        allSockets.push(ws);
        const match = sessionId.match(/^S(\d+)-/);
        const idx = match ? parseInt(match[1], 10) : 0;
        const arr = socketsByIndex.get(idx) ?? [];
        arr.push(ws);
        socketsByIndex.set(idx, arr);
        return ws;
      },
      autoFlowTiming: {
        lobbyInitialDelayMinMs: 10,
        lobbyInitialDelayMaxMs: 10,
        lobbyBetweenStepMinMs: 10,
        lobbyBetweenStepMaxMs: 10,
        lobbyRetryIntervalMs: 5000,
        readyDelayMinMs: 10,
        readyDelayMaxMs: 10,
        sessionResetDelayMinMs: 10,
        sessionResetDelayMaxMs: 10,
        sessionResetCooldownMs: 30,
      },
      heartbeatIntervalMs: 0,
      moveDelayOverrideMs: 10,
      chatDelayOverrideMs: 10,
      resetReconnectDelayMs: 15,
    });

    runner.setEndpointUrl('wss://mock-server.local/ws');
    const initialStats = runner.start(3);
    expect(initialStats.running).toBe(true);
    expect(initialStats.activeSessions).toBe(3);
    expect(allSockets.length).toBe(3);

    const initialSessionIds = allSockets.map((s) => s.sessionId);
    expect(new Set(initialSessionIds).size).toBe(3);

    // 1. Open all 3 sockets -> IN_LOBBY -> each sends 0x45 then 0x3B
    for (const ws of allSockets) ws.emitOpen();
    await waitMs(45);

    for (const ws of allSockets) {
      const hexes = ws.sentFrames.map((f) => toHexCompact(f));
      expect(hexes).toContain('00 06 45 00 00 00 00 13');
      expect(hexes).toContain('00 05 3B 00 00 00 00');
    }

    // 2. Server sends WAITING_READY (0x2C byte8=2) -> each sends 0x2B
    for (const ws of allSockets) {
      ws.emitBinary([0, 7, 0x2c, 0, 0, 0, 2, 0, 2]);
    }
    await waitMs(35);
    for (const ws of allSockets) {
      const hexes = ws.sentFrames.map((f) => toHexCompact(f));
      expect(hexes).toContain('00 06 2B 00 00 00 00 01');
    }

    // 3. Server sends MATCH_STARTED (0x1A ending 00 01 => RED) -> each computes move via SharedEnginePool & sends 0x1C
    for (const ws of allSockets) {
      ws.emitBinary([0, 7, 0x1a, 0, 0, 0, 3, 0x00, 0x01]);
    }
    await waitMs(60);
    for (const ws of allSockets) {
      const hasMove1c = ws.sentFrames.some((f) => f.length === 11 && f[2] === ZIGA_CMD.CMD_MOVE);
      expect(hasMove1c).toBe(true);
    }

    // 4. Server sends GAME_END (0xFD) -> completedGames=3 & GAME_END custom chat sent (0x17)
    for (const ws of allSockets) {
      ws.emitBinary([0, 7, 0xfd, 0, 0, 0, 4, 0, 0]);
    }
    await waitMs(45);
    for (const ws of allSockets) {
      const hasChat17 = ws.sentFrames.some((f) => f.length >= 7 && f[2] === ZIGA_CMD.CMD_CHAT_OUT_17);
      expect(hasChat17).toBe(true);
    }

    let midStats = runner.getStats();
    expect(midStats.completedGames).toBe(3);
    expect(midStats.totalChatsSent).toBe(3);

    // 5. Server sends hearts=0 (0x88) -> each disconnects, rotates sessionId, and opens a fresh socket
    for (const ws of [...allSockets]) {
      ws.emitBinary([0, 6, 0x88, 0, 0, 0, 5, 0]);
    }
    await waitMs(70);

    const endStats = runner.getStats();
    expect(endStats.totalSessionResets).toBe(3);
    expect(allSockets.length).toBe(6); // 3 original + 3 newly reconnected sockets
    for (let i = 1; i <= 3; i++) {
      const pair = socketsByIndex.get(i)!;
      expect(pair.length).toBe(2);
      expect(pair[0].closed).toBe(true);
      expect(pair[1].sessionId).not.toBe(pair[0].sessionId);
    }

    const stopped = runner.stop();
    expect(stopped.running).toBe(false);
    expect(stopped.activeSessions).toBe(0);
    expect(stopped.completedGames).toBe(3);
    expect(stopped.totalChatsSent).toBe(3);
    expect(stopped.totalSessionResets).toBe(3);
  });

  it('verifies all new UI controls exist in index.html without leaking any forbidden technical terms', () => {
    const html = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'), 'utf8');
    const rendererTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'renderer.ts'), 'utf8');
    const css = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'styles.css'), 'utf8');

    expect(html).toContain('id="chk-autoflow"');
    expect(html).toContain('id="chk-autoreset"');
    expect(html).toContain('id="pill-hearts"');
    expect(html).toContain('id="txt-chat-presets"');
    expect(html).toContain('id="rng-chat-cooldown"');
    expect(html).toContain('id="tab-headless"');
    expect(html).toContain('id="hl-stat-active"');
    expect(html).toContain('id="hl-stat-games"');
    expect(html).toContain('id="hl-stat-chats"');
    expect(html).toContain('id="hl-stat-resets"');

    // Extra Zero Tech Leak guard (including "Engine" on renderer UI)
    for (const content of [html, rendererTs, css]) {
      expect(content).not.toMatch(/\bengine\b/i);
      expect(content).not.toMatch(/pikafish/i);
      expect(content).not.toMatch(/socket\.io/i);
      expect(content).not.toMatch(/sv\.ziga\.games/i);
      expect(content).not.toMatch(/wss:\/\//i);
    }
  });
});
