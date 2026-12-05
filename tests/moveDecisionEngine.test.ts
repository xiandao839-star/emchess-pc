import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { CloudBookPrefetcher } from '../src/core/cloudBook';
import { MatchStore } from '../src/core/matchStore';
import { DecisionSettings, MoveDecisionEngine } from '../src/core/moveDecisionEngine';
import { OpeningBookManager } from '../src/core/openingBook';
import { PikafishEngine } from '../src/core/pikafishEngine';
import { AnalysisResult, SEARCH_MODES, STARTPOS_FEN } from '../src/core/types';
import { applyMove } from '../src/core/xiangqiRules';
import { SocketIoWebViewBridge } from '../src/protocol/socketIoBridge';
import { ZIGA_CMD } from '../src/protocol/zigaProtocol';

const BOOK_PATH = path.resolve(__dirname, '..', 'assets', 'extreme_book.bin');

function createMockEngine(analyzeImpl?: (opts: any) => Promise<AnalysisResult>): PikafishEngine {
  const defaultRes: AnalysisResult = {
    bestMove: 'h2e2',
    ponderMove: 'h9g7',
    pvList: [
      {
        rank: 1,
        bestMove: 'h2e2',
        score: { isMate: false, score: 35 },
        depth: 18,
        pvMoves: ['h2e2', 'h9g7'],
        nps: 450000,
        nodes: 90000,
      },
    ],
    errorMessage: null,
    nps: 450000,
    isPonderHit: false,
    isBookHit: false,
    isCloudHit: false,
    isOnlyMove: false,
    isExtended: false,
    searchElapsedMs: 120,
    bestMoveChangedAtLastDepth: false,
    stopReason: 'FULL',
    activeThreadsUsed: 2,
  };

  return {
    getActiveThreads: () => 2,
    getLastPonderSnapshot: () => ({ bestMove: null, score: null, depth: 0 }),
    consumePonderSleepSavedMs: () => 0,
    stopPondering: vi.fn(async () => {}),
    checkPonderHit: vi.fn(async () => null),
    checkMultiBranchPonderHit: vi.fn(async () => null),
    startMultiBranchPonder: vi.fn(() => {}),
    newGame: vi.fn(async () => true),
    restart: vi.fn(async () => true),
    analyzePosition: vi.fn(analyzeImpl ?? (async () => defaultRes)),
  } as unknown as PikafishEngine;
}

const DEFAULT_SETTINGS: DecisionSettings = {
  searchMode: SEARCH_MODES.balanced,
  attackStyleEnabled: true,
  openingBookEnabled: true,
  cloudBookEnabled: true,
  ponderEnabled: true,
};

describe('MoveDecisionEngine Full Waterfall & SocketIoWebViewBridge', () => {
  it('picks BOOK immediately on startpos using bundled extreme_book.bin without invoking Pikafish', async () => {
    const engine = createMockEngine();
    const book = new OpeningBookManager();
    book.loadFromFile(BOOK_PATH, 'extreme_book.bin');
    const cloud = new CloudBookPrefetcher();
    const store = new MatchStore();
    const decisionEngine = new MoveDecisionEngine(engine, book, cloud, store);

    const decision = await decisionEngine.selectBestMove(
      { fen: STARTPOS_FEN, mySideIsRed: true },
      DEFAULT_SETTINGS
    );

    expect(decision.sourceTag).toBe('BOOK');
    expect(['h2e2', 'b2e2', 'c3c4']).toContain(decision.analysis.bestMove);
    expect((engine.analyzePosition as any).mock.calls.length).toBe(0);
  });

  it('uses prefetched CLOUD_SHARP with attack-style anti-trade when book is disabled', async () => {
    const engine = createMockEngine();
    const book = new OpeningBookManager();
    const cloud = new CloudBookPrefetcher();
    const store = new MatchStore();

    // Red rook a3 can trade Black rook a6 (equal trade) or play h2e2
    const fen = '1nbakabnr/9/1c5c1/r1p1p1p1p/9/9/R1P1P1P1P/1C5C1/9/1NBAKABNR w - - 0 1';
    cloud.putCache(fen, {
      bestMove: 'a3a6',
      score: 20,
      note: null,
      depth: 45,
      candidates: [
        { move: 'a3a6', score: 20, rank: 2, note: null },
        { move: 'h2e2', score: 15, rank: 2, note: null },
      ],
    });

    const decisionEngine = new MoveDecisionEngine(engine, book, cloud, store);
    const decision = await decisionEngine.selectBestMove(
      { fen, mySideIsRed: true },
      { ...DEFAULT_SETTINGS, openingBookEnabled: false }
    );

    expect(decision.sourceTag).toBe('CLOUD_SHARP');
    expect(decision.analysis.bestMove).toBe('h2e2');
  });

  it('accepts Ponder Hit (P-HIT) when depth >= 12 and avoids redundant search', async () => {
    const engine = createMockEngine();
    (engine.checkMultiBranchPonderHit as any).mockResolvedValueOnce({
      bestMove: 'h0g2',
      ponderMove: 'b9c7',
      pvList: [
        {
          rank: 1,
          bestMove: 'h0g2',
          score: { isMate: false, score: 45 },
          depth: 15,
          pvMoves: ['h0g2', 'b9c7'],
          nps: 500000,
          nodes: 50000,
        },
      ],
      errorMessage: null,
      nps: 500000,
      isPonderHit: true,
      isBookHit: false,
      isCloudHit: false,
      isOnlyMove: false,
      isExtended: false,
      searchElapsedMs: 280,
      bestMoveChangedAtLastDepth: false,
      stopReason: 'PHIT',
      activeThreadsUsed: 2,
    });

    const book = new OpeningBookManager();
    const cloud = new CloudBookPrefetcher();
    const store = new MatchStore();
    const decisionEngine = new MoveDecisionEngine(engine, book, cloud, store);

    const decision = await decisionEngine.selectBestMove(
      { fen: STARTPOS_FEN, mySideIsRed: true, lastOpponentMove: 'h9g7' },
      { ...DEFAULT_SETTINGS, openingBookEnabled: false, cloudBookEnabled: false }
    );

    expect(decision.sourceTag).toBe('P-HIT');
    expect(decision.analysis.bestMove).toBe('h0g2');
    expect((engine.analyzePosition as any).mock.calls.length).toBe(0);
  });

  it('triggers MultiPV=3 ANTI_REP break when Pikafish bestMove would repeat visited FEN', async () => {
    const afterH2E2 = applyMove(STARTPOS_FEN, 'h2e2')!;
    const store = new MatchStore();
    // Simulate that the position after h2e2 was already visited twice
    store.recordVisitedFen(afterH2E2);
    store.recordVisitedFen(afterH2E2);

    let call = 0;
    const engine = createMockEngine(async (opts) => {
      call++;
      if (call === 1) {
        return {
          bestMove: 'h2e2',
          ponderMove: 'h9g7',
          pvList: [
            { rank: 1, bestMove: 'h2e2', score: { isMate: false, score: 30 }, depth: 18, pvMoves: ['h2e2'], nps: 400000, nodes: 80000 },
          ],
          errorMessage: null,
          nps: 400000,
          isPonderHit: false,
          isBookHit: false,
          isCloudHit: false,
          isOnlyMove: false,
          isExtended: false,
          searchElapsedMs: 200,
          bestMoveChangedAtLastDepth: false,
          stopReason: 'FULL',
          activeThreadsUsed: 2,
        };
      }
      expect(opts.multiPvOverride).toBe(3);
      return {
        bestMove: 'h2e2',
        ponderMove: null,
        pvList: [
          { rank: 1, bestMove: 'h2e2', score: { isMate: false, score: 30 }, depth: 16, pvMoves: ['h2e2'], nps: 400000, nodes: 60000 },
          { rank: 2, bestMove: 'b2e2', score: { isMate: false, score: 25 }, depth: 16, pvMoves: ['b2e2'], nps: 400000, nodes: 60000 },
        ],
        errorMessage: null,
        nps: 400000,
        isPonderHit: false,
        isBookHit: false,
        isCloudHit: false,
        isOnlyMove: false,
        isExtended: false,
        searchElapsedMs: 220,
        bestMoveChangedAtLastDepth: false,
        stopReason: 'FULL',
        activeThreadsUsed: 2,
      };
    });

    const decisionEngine = new MoveDecisionEngine(
      engine,
      new OpeningBookManager(),
      new CloudBookPrefetcher(),
      store
    );

    const decision = await decisionEngine.selectBestMove(
      { fen: STARTPOS_FEN, mySideIsRed: true },
      { ...DEFAULT_SETTINGS, openingBookEnabled: false, cloudBookEnabled: false, ponderEnabled: false }
    );

    expect(decision.sourceTag).toBe('ANTI_REP');
    expect(decision.analysis.bestMove).toBe('b2e2');
    expect(call).toBe(2);
  });

  it('SocketIoWebViewBridge updates MatchStore seamlessly from WebView Socket.IO & binary frames without VPN', () => {
    const store = new MatchStore();
    const bridge = new SocketIoWebViewBridge(store);

    // 1. Socket.IO match start
    bridge.handleWebViewFrame({
      direction: 'IN',
      url: 'wss://game.ziga.vn/socket.io/?EIO=4&transport=websocket',
      transport: 'socketio',
      isBinary: false,
      text: '42["game_start",{"side":"red"}]',
      timestamp: 1000,
    });
    expect(store.getState().phase).toBe('PLAYING_OUR_TURN');

    // 2. Self move OUT via binary Ziga frame (h2e2)
    const outFrame = Buffer.from([ZIGA_CMD.CMD_MOVE, 0, 0, 0, 0, 7, 2, 4, 2, 0, 0]).toString('base64');
    bridge.handleWebViewFrame({
      direction: 'OUT',
      url: 'wss://game.ziga.vn:18090',
      transport: 'websocket',
      isBinary: true,
      base64: outFrame,
      timestamp: 1500,
    });
    expect(store.getState().phase).toBe('WAITING_OPPONENT');
    expect(store.getState().moveHistory).toEqual(['h2e2']);

    // 3. Opponent move IN via Socket.IO text frame (h9g7)
    bridge.handleWebViewFrame({
      direction: 'IN',
      url: 'wss://game.ziga.vn/socket.io/?EIO=4&transport=websocket',
      transport: 'socketio',
      isBinary: false,
      text: '42["move",{"uci":"h9g7"}]',
      timestamp: 2500,
    });
    expect(store.getState().phase).toBe('PLAYING_OUR_TURN');
    expect(store.getState().moveHistory).toEqual(['h2e2', 'h9g7']);
  });
});
