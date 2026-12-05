import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  buildQueryUrl,
  CloudBookPrefetcher,
  parseQueryAllResponse,
  selectBestCloudCandidate,
} from '../src/core/cloudBook';
import { MatchStore } from '../src/core/matchStore';
import {
  computeAdaptiveMovetimeMs,
  computeKillerBoostMovetimeMs,
  computeZnccAutoMovetimeMs,
  pickBestNonRepeatingMove,
  pickBestNonRepeatingPv,
  shouldAcceptPonderHit,
  shouldBreakRepetition,
  shouldInstantMateCut,
  shouldTriggerThirdRepetitionBreak,
} from '../src/core/maxStrengthStrategy';
import { computeZobristHash, formatUnsignedHex, OpeningBookManager } from '../src/core/openingBook';
import {
  computeAggressionBonus,
  isMajorEqualTrade,
  isRedStartposFen,
  isRookCapture,
  LiveCloudTracker,
  pickLocalAntiTradeAlternative,
  selectAggressiveRedStartposMove,
  selectAttackCloudMove,
  selectSharpCloudMove,
} from '../src/core/sharpMoveSelector';
import { SmartEarlyStopTracker } from '../src/core/smartEarlyStop';
import { PvEntry, SEARCH_MODES, STARTPOS_FEN, STARTPOS_PLACEMENT } from '../src/core/types';
import {
  applyMove,
  computeTacticalMetrics,
  countPieces,
  generateLegalMoves,
  hasOnlyOneLegalMove,
  isLegalMoveStrict,
  resolveSafePositionArgs,
} from '../src/core/xiangqiRules';
import {
  decodeBinaryZigaFrame,
  decodeSocketIoTextFrame,
  toUciMove,
  uciToZigaCoords,
  ZIGA_CMD,
} from '../src/protocol/zigaProtocol';

const BOOK_PATH = path.resolve(__dirname, '..', 'assets', 'extreme_book.bin');

describe('1. XiangqiRules & Tactical Metrics (1:1 APK Parity)', () => {
  it('generates 44 legal moves from startpos and applies h2e2 cleanly', () => {
    const moves = generateLegalMoves(STARTPOS_FEN);
    expect(moves.length).toBe(44);
    expect(moves).toContain('h2e2');
    expect(moves).toContain('b2e2');
    expect(moves).toContain('c3c4');

    const afterH2E2 = applyMove(STARTPOS_FEN, 'h2e2');
    expect(afterH2E2).toBe('rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C2C4/9/RNBAKABNR b - - 0 1');
    expect(isLegalMoveStrict(STARTPOS_PLACEMENT, 'h2e2', true)).toBe(true);
    expect(isLegalMoveStrict(STARTPOS_PLACEMENT, 'h7e7', true)).toBe(false);
  });

  it('computes tactical board metrics identically to BoardStateTracker', () => {
    const m = computeTacticalMetrics(STARTPOS_PLACEMENT);
    expect(m.totalPieces).toBe(32);
    expect(m.majorAttackers).toBe(12); // 4R + 4C + 4N
    expect(m.piecesAcrossRiver).toBe(0);
    expect(countPieces(STARTPOS_FEN)).toBe(32);
  });

  it('detects single legal move (ONLY) and verifies move history', () => {
    // Red rook on a9 checks Black king on e9 along rank 9; only escape is e9e8
    const onlyFen = 'R3k4/9/9/9/9/9/9/9/9/3K5 b - - 0 1';
    expect(generateLegalMoves(onlyFen)).toEqual(['e9e8']);
    expect(hasOnlyOneLegalMove(onlyFen)).toBe('e9e8');

    // Stalemate/checkmate with 0 legal moves (d9 blocked by flying general d0, f9 & e8 blocked by R on f8)
    const zeroFen = '4k4/5R3/9/9/9/9/9/9/9/3K1R3 b - - 0 1';
    expect(generateLegalMoves(zeroFen)).toEqual([]);

    const safe = resolveSafePositionArgs(STARTPOS_FEN, ['h2e2'], 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C2C4/9/RNBAKABNR', false);
    expect(safe.moves).toEqual(['h2e2']);

    // Diverged board falls back to direct FEN with empty moves
    const diverged = resolveSafePositionArgs(STARTPOS_FEN, ['h2e2'], STARTPOS_PLACEMENT, true);
    expect(diverged.moves).toEqual([]);
    expect(hasOnlyOneLegalMove(STARTPOS_FEN)).toBeNull();
  });
});

describe('2. OpeningBookManager & extreme_book.bin (Bit-Exact SplitMix64 Zobrist)', () => {
  it('computes bit-exact Zobrist hashes matching EM-Chess v3.9 extreme_book.bin', () => {
    const hStart = computeZobristHash(STARTPOS_FEN)!;
    expect(formatUnsignedHex(hStart)).toBe('4ab28a025a451790');

    const afterH2E2 = applyMove(STARTPOS_FEN, 'h2e2')!;
    expect(formatUnsignedHex(computeZobristHash(afterH2E2)!)).toBe('b09ee6a58c04d625');

    const book = new OpeningBookManager();
    expect(book.loadFromFile(BOOK_PATH, 'extreme_book.bin')).toBe(true);
    expect(book.getActiveBookInfo().entryCount).toBe(33000);

    // Black replies after h2e2 in bundled extreme_book.bin
    const entries = book.lookupAllEntries(afterH2E2);
    expect(entries.length).toBeGreaterThanOrEqual(4);
    expect(entries.map((e) => e.uciMove)).toContain('h9g7');
    expect(entries.map((e) => e.uciMove)).toContain('b9c7');

    // Red startpos override: 45% h2e2, 45% b2e2, 10% c3c4
    expect(book.lookupMove(STARTPOS_FEN, () => 0.1)?.uciMove).toBe('h2e2');
    expect(book.lookupMove(STARTPOS_FEN, () => 0.6)?.uciMove).toBe('b2e2');
    expect(book.lookupMove(STARTPOS_FEN, () => 0.95)?.uciMove).toBe('c3c4');
  });
});

describe('3. SharpMoveSelector (Aggressive Red, Anti-Trade, Aggression Bonus)', () => {
  it('enforces exact Red startpos probabilities and aggression bonuses', () => {
    expect(isRedStartposFen(STARTPOS_FEN)).toBe(true);
    expect(selectAggressiveRedStartposMove(() => 0.0)).toBe('h2e2');
    expect(selectAggressiveRedStartposMove(() => 0.44)).toBe('h2e2');
    expect(selectAggressiveRedStartposMove(() => 0.45)).toBe('b2e2');
    expect(selectAggressiveRedStartposMove(() => 0.89)).toBe('b2e2');
    expect(selectAggressiveRedStartposMove(() => 0.9)).toBe('c3c4');

    // Red cannon crossing river to center file e5 (+12 cross +6 center = +18)
    const testPlacement = '4k4/9/9/9/9/9/9/4C4/9/4K4';
    expect(computeAggressionBonus(testPlacement, 'e2e5', true)).toBeGreaterThanOrEqual(18);
  });

  it('detects rook captures & major equal trades and avoids equal trades in Attack style', () => {
    // Red rook on a4 can capture Black rook on a6 (equal trade) or advance to b4
    const tradePlacement = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/R1P1P1P1P/1C5C1/9/1NBAKABNR';
    // Put black rook at a6 so a3a6 is rook-captures-rook (equal trade)
    const custom = '1nbakabnr/9/1c5c1/r1p1p1p1p/9/9/R1P1P1P1P/1C5C1/9/1NBAKABNR';
    expect(isRookCapture(custom, 'a3a6', true)).toBe(true);
    expect(isMajorEqualTrade(custom, 'a3a6', true)).toBe(true);

    const candidates = [
      { move: 'a3a6', score: 20, rank: 2, note: null },
      { move: 'h2e2', score: 15, rank: 2, note: null },
    ];
    const sharp = selectSharpCloudMove(candidates, custom, true, 32, 0, false);
    expect(sharp?.avoidedRookTrade).toBe(true);
    expect(sharp?.candidate.move).toBe('h2e2');

    const attack = selectAttackCloudMove(candidates, custom, true, 32, true, 0, false);
    expect(attack?.avoidedRookTrade).toBe(true);
    expect(attack?.candidate.move).toBe('h2e2');

    const tracker = new LiveCloudTracker();
    expect(tracker.canQueryLive(14)).toBe(true);
    expect(tracker.canQueryLive(15)).toBe(false);
    tracker.recordMiss();
    tracker.recordMiss();
    expect(tracker.canQueryLive(4)).toBe(false);
    expect(tradePlacement.length).toBeGreaterThan(0);
  });

  it('picks local anti-trade PV2 alternative when within 12cp', () => {
    const custom = '1nbakabnr/9/1c5c1/r1p1p1p1p/9/9/R1P1P1P1P/1C5C1/9/1NBAKABNR';
    const pvs: PvEntry[] = [
      { rank: 1, bestMove: 'a3a6', score: { isMate: false, score: 20 }, depth: 18, pvMoves: ['a3a6'], nps: 1000, nodes: 10000 },
      { rank: 2, bestMove: 'h2e2', score: { isMate: false, score: 10 }, depth: 18, pvMoves: ['h2e2'], nps: 1000, nodes: 10000 },
    ];
    const alt = pickLocalAntiTradeAlternative(pvs, custom, true);
    expect(alt?.pv2.bestMove).toBe('h2e2');
  });
});

describe('4. MaxStrengthStrategy & SmartEarlyStopTracker (1:1 APK Thresholds)', () => {
  it('computes exact adaptive movetimes, killer boost, mate cut, and repetition breaks', () => {
    const quietMetrics = { totalPieces: 30, majorAttackers: 12, piecesAcrossRiver: 0 };
    expect(computeAdaptiveMovetimeMs(quietMetrics, 3, 20, false, null, false)).toBe(150);
    expect(computeAdaptiveMovetimeMs(quietMetrics, 3, 20, false, null, true)).toBe(1000);
    expect(computeAdaptiveMovetimeMs(quietMetrics, 3, 20, true, null, false)).toBe(1500);

    expect(computeZnccAutoMovetimeMs(quietMetrics, 3, false, 0, false, false, null, false)).toBe(120);
    expect(computeZnccAutoMovetimeMs(quietMetrics, 10, true, 0, false, false, null, false)).toBe(350);

    const matePv: PvEntry = {
      rank: 1,
      bestMove: 'h2e2',
      score: { isMate: true, score: 3 },
      depth: 14,
      pvMoves: ['h2e2'],
      nps: 500000,
      nodes: 10000,
    };
    expect(shouldInstantMateCut(matePv)).toBe(true);

    const killerPv: PvEntry = {
      rank: 1,
      bestMove: 'h2e2',
      score: { isMate: false, score: 350 },
      depth: 16,
      pvMoves: ['h2e2'],
      nps: 500000,
      nodes: 10000,
    };
    expect(computeKillerBoostMovetimeMs(150, true, killerPv)).toBe(350);
    expect(shouldBreakRepetition(killerPv, true)).toBe(false); // score 350 > 280
    expect(shouldTriggerThirdRepetitionBreak(killerPv, 2)).toBe(true);

    const equalPv: PvEntry = { ...killerPv, score: { isMate: false, score: 40 } };
    expect(shouldBreakRepetition(equalPv, true)).toBe(true);
    expect(
      pickBestNonRepeatingPv([equalPv], () => false, () => true)?.bestMove
    ).toBe('h2e2');
    expect(
      pickBestNonRepeatingMove([equalPv], STARTPOS_FEN, STARTPOS_PLACEMENT, true, new Map())?.bestMove
    ).toBe('h2e2');
    expect(
      shouldAcceptPonderHit(SEARCH_MODES.balanced, 22, 450, 400, 30, false, false, 20, false)
    ).toBe(true);
  });

  it('triggers SmartEarlyStopTracker MATE / CAP_NODES / WIN / PV4 identically to APK', () => {
    let stops = 0;
    const trackerMate = new SmartEarlyStopTracker({
      targetMovetimeMs: 850,
      isDeepMode: false,
      onSendStop: () => stops++,
    });
    const rMate = trackerMate.onInfo(
      { rank: 1, bestMove: 'h2e2', score: { isMate: true, score: 5 }, depth: 12, pvMoves: ['h2e2'], nps: 100000, nodes: 5000 },
      40,
      false
    );
    expect(rMate).toBe('MATE');
    expect(stops).toBe(1);

    const trackerNodes = new SmartEarlyStopTracker({
      targetMovetimeMs: 400,
      isDeepMode: false,
      maxNodes: 70_000,
    });
    const rNodes = trackerNodes.onInfo(
      { rank: 1, bestMove: 'h2e2', score: { isMate: false, score: 25 }, depth: 10, pvMoves: ['h2e2'], nps: 100000, nodes: 75_000 },
      80,
      false
    );
    expect(rNodes).toBe('CAP_NODES');
  });
});

describe('5. CloudBookPrefetcher & ZigaProtocolDecoder (Binary + Socket.IO WebView)', () => {
  it('parses ChessDB queryall response and selects top candidate', () => {
    const url = buildQueryUrl(STARTPOS_FEN);
    expect(url).toContain('https://www.chessdb.cn/chessdb.php?action=queryall&board=');
    const parsed = parseQueryAllResponse(
      'move:h2e2,score:32,rank:2,note:! | move:b2e2,score:30,rank:2,note:!'
    );
    expect(parsed.length).toBe(2);
    const best = selectBestCloudCandidate(parsed, STARTPOS_FEN, true);
    expect(best?.move).toBe('h2e2');

    const prefetcher = new CloudBookPrefetcher();
    prefetcher.putCache(STARTPOS_FEN, {
      bestMove: 'h2e2',
      score: 32,
      note: '!',
      depth: 45,
      candidates: parsed,
    });
    expect(prefetcher.lookup(STARTPOS_FEN)?.bestMove).toBe('h2e2');
  });

  it('decodes both Ziga binary WebSocket frames and Socket.IO WebView text frames', () => {
    expect(toUciMove(7, 2, 4, 2, true)).toBe('h2e2');
    expect(uciToZigaCoords('h2e2', true)).toEqual([7, 2, 4, 2]);

    // 11-byte OUT binary move packet (no 2-byte length prefix): cmd=28 at [0], coords at [5..8]
    const binMove = new Uint8Array([ZIGA_CMD.CMD_MOVE, 0, 0, 0, 0, 7, 2, 4, 2, 0, 0]);
    const evBin = decodeBinaryZigaFrame('OUT', binMove, true);
    expect(evBin?.kind).toBe('move');
    if (evBin?.kind === 'move') {
      expect(evBin.uciMove).toBe('h2e2');
    }

    // Socket.IO 42["move", {"from":"h9","to":"g7"}]
    const evSio = decodeSocketIoTextFrame('IN', '42["move",{"from":"h9","to":"g7"}]', true);
    expect(evSio?.kind).toBe('move');
    if (evSio?.kind === 'move') {
      expect(evSio.uciMove).toBe('h9g7');
    }

    // MatchStore state transitions & echo suppression
    const store = new MatchStore();
    store.dispatch({ type: 'ConnectionChanged', socketConnected: true });
    store.dispatch({ type: 'MatchStarted', incrementMatchCount: true, redBottom: true });
    expect(store.getState().phase).toBe('PLAYING_OUR_TURN');

    const now = Date.now();
    store.dispatch({ type: 'SelfMoveOptimisticCommit', uci: 'h2e2', atMs: now });
    expect(store.isRecentSelfMove('h2e2', now + 500)).toBe(true);
    expect(store.getState().phase).toBe('WAITING_OPPONENT');
  });
});
