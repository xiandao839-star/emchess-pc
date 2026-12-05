/**
 * SharpMoveSelector — 1:1 port of com.xiangqi.assistant.domain.SharpMoveSelector
 *
 * Implements:
 *  - Aggressive Red startpos opening (45% h2e2, 45% b2e2, 10% c3c4)
 *  - Rook capture & Major Equal Trade detection (R/C/N vs R/C/N, gain < 200)
 *  - Aggression bonus (+12 cross river, +6 deeper across river, +6 heavy piece on central files d/e/f, +15 check)
 *  - selectSharpCloudMove & selectAttackCloudMove
 *  - pickLocalAntiTradeAlternative
 *  - LiveCloudTracker (ply <= 14, max 2 consecutive misses)
 *  - computeSearchTimeBudget
 */

import { CloudCandidate } from './cloudBook';
import { PvEntry, SearchModeSpec, STARTPOS_PLACEMENT, ThermalPolicy } from './types';
import {
  clonePosition,
  countPieces as rulesCountPieces,
  extractPlacement,
  isKingInCheckOrFacing,
  isLegalMoveStrict,
  parseFen,
} from './xiangqiRules';

export const SHARP_CONSTANTS = {
  LIVE_CLOUD_MAX_PLY: 14,
  LIVE_CLOUD_MAX_CONSECUTIVE_MISSES: 2,
  LIVE_CLOUD_TIMEOUT_MS: 450,
  CLOUD_NEAR_TOP_CP: 10,
  CLOUD_ANTI_TRADE_MIN_PIECES: 18,
  CLOUD_ANTI_TRADE_MIN_SCORE: -15,
  CLOUD_ANTI_TRADE_MAX_SCORE: 50,
  LOCAL_ANTI_TRADE_MIN_PIECES: 16,
  LOCAL_ANTI_TRADE_MIN_SCORE: -10,
  LOCAL_ANTI_TRADE_MAX_SCORE: 25,
  LOCAL_ANTI_TRADE_MAX_DROP_CP: 12,
  LOCAL_ANTI_TRADE_PROBE_MS: 400,
  CRITICAL_BOOST_BASE_MS: 1500,
  CRITICAL_BOOST_MAX_MS: 2600,
  CRITICAL_BOOST_MIN_PLY: 12,
  CRITICAL_BOOST_MAX_PLY: 55,
  CRITICAL_BOOST_MIN_PIECES: 16,
  CRITICAL_BOOST_MIN_EVAL_CP: -45,
  CRITICAL_BOOST_MAX_EVAL_CP: 95,
} as const;

export interface CloudSelectionResult {
  candidate: CloudCandidate;
  avoidedRookTrade: boolean;
  topMove: string;
  topScore: number;
}

export interface SearchTimeBudget {
  baseTargetMs: number;
  maxBudgetMs: number;
  boostEligible: boolean;
}

export class LiveCloudTracker {
  private _consecutiveMisses = 0;

  public get consecutiveMisses(): number {
    return this._consecutiveMisses;
  }

  public canQueryLive(ply: number): boolean {
    return (
      ply <= SHARP_CONSTANTS.LIVE_CLOUD_MAX_PLY &&
      this._consecutiveMisses < SHARP_CONSTANTS.LIVE_CLOUD_MAX_CONSECUTIVE_MISSES
    );
  }

  public recordHit(): void {
    this._consecutiveMisses = 0;
  }

  public recordMiss(): void {
    this._consecutiveMisses++;
  }

  public resetForNewGame(): void {
    this._consecutiveMisses = 0;
  }
}

export function selectAggressiveRedStartposMove(rng: () => number = Math.random): string {
  const roll = Math.floor(rng() * 100);
  if (roll < 45) return 'h2e2';
  if (roll < 90) return 'b2e2';
  return 'c3c4';
}

export function isRedStartposFen(fen: string): boolean {
  const parts = fen.trim().split(/\s+/);
  if (parts.length === 0) return false;
  const placement = parts[0];
  const side = (parts[1] ?? 'w').toLowerCase();
  return placement === STARTPOS_PLACEMENT && side === 'w';
}

export function isRookCapture(
  placement: string,
  uciMove: string,
  mySideIsRed: boolean
): boolean {
  if (uciMove.length < 4) return false;
  const pos = parseFen(`${extractPlacement(placement)} ${mySideIsRed ? 'w' : 'b'} - - 0 1`);
  if (!pos) return false;
  const tc = uciMove.toLowerCase().charCodeAt(2) - 97;
  const tr = uciMove.charCodeAt(3) - 48;
  if (tc < 0 || tc >= 9 || tr < 0 || tr >= 10) return false;
  return pos.board[tr][tc] === (mySideIsRed ? 'r' : 'R');
}

export function pieceMaterialValue(piece: string): number {
  switch (piece.toLowerCase()) {
    case 'k':
      return 10000;
    case 'r':
      return 900;
    case 'c':
      return 450;
    case 'n':
      return 400;
    case 'a':
    case 'b':
      return 200;
    case 'p':
      return 100;
    default:
      return 0;
  }
}

export function isMajorEqualTrade(
  placement: string,
  uciMove: string,
  mySideIsRed: boolean
): boolean {
  const mv = uciMove.trim().toLowerCase();
  if (mv.length < 4) return false;
  const fc = mv.charCodeAt(0) - 97;
  const fr = mv.charCodeAt(1) - 48;
  const tc = mv.charCodeAt(2) - 97;
  const tr = mv.charCodeAt(3) - 48;
  if (fc < 0 || fc >= 9 || tc < 0 || tc >= 9 || fr < 0 || fr >= 10 || tr < 0 || tr >= 10) {
    return false;
  }
  const pos = parseFen(`${extractPlacement(placement)} ${mySideIsRed ? 'w' : 'b'} - - 0 1`);
  if (!pos || isKingInCheckOrFacing(pos, mySideIsRed)) {
    return false;
  }
  const mover = pos.board[fr][fc];
  const target = pos.board[tr][tc];
  if (mover === ' ' || target === ' ') return false;

  const ml = mover.toLowerCase();
  const tl = target.toLowerCase();
  const moverMajor = ml === 'r' || ml === 'c' || ml === 'n';
  const targetMajor = tl === 'r' || tl === 'c' || tl === 'n';
  if (moverMajor && targetMajor) {
    return pieceMaterialValue(tl) - pieceMaterialValue(ml) < 200;
  }
  return false;
}

export function computeAggressionBonus(
  placement: string,
  uciMove: string,
  mySideIsRed: boolean
): number {
  const mv = uciMove.trim().toLowerCase();
  if (mv.length < 4) return 0;
  const fc = mv.charCodeAt(0) - 97;
  const fr = mv.charCodeAt(1) - 48;
  const tc = mv.charCodeAt(2) - 97;
  const tr = mv.charCodeAt(3) - 48;
  if (fc < 0 || fc >= 9 || tc < 0 || tc >= 9 || fr < 0 || fr >= 10 || tr < 0 || tr >= 10) {
    return 0;
  }
  const pos = parseFen(`${extractPlacement(placement)} ${mySideIsRed ? 'w' : 'b'} - - 0 1`);
  if (!pos) return 0;
  const piece = pos.board[fr][fc];
  if (piece === ' ') return 0;

  let bonus = 0;
  const lower = piece.toLowerCase();

  if (mySideIsRed) {
    if (fr <= 4 && tr >= 5) {
      bonus = 12;
    } else if (tr >= 5 && tr > fr) {
      bonus = 6;
    }
  } else {
    if (fr >= 5 && tr <= 4) {
      bonus = 12;
    } else if (tr <= 4 && tr < fr) {
      bonus = 6;
    }
  }

  if ((lower === 'r' || lower === 'c' || lower === 'n') && tc >= 3 && tc < 6) {
    bonus += 6;
  }

  const next = clonePosition(pos);
  next.board[tr][tc] = piece;
  next.board[fr][fc] = ' ';
  if (isKingInCheckOrFacing(next, !mySideIsRed)) {
    bonus += 15;
  }
  return bonus;
}

export function selectSharpCloudMove(
  candidates: readonly CloudCandidate[],
  placement: string,
  mySideIsRed: boolean,
  pieceCount = rulesCountPieces(placement),
  lastEvalCp: number | null = null,
  lastEvalWasMate = false,
  isRepeatingMove: (uciMove: string) => boolean = () => false
): CloudSelectionResult | null {
  if (lastEvalWasMate && (lastEvalCp ?? 0) > 0) return null;

  const cleanPlacement = extractPlacement(placement);
  const legal = candidates.filter(
    (c) =>
      c.move.length >= 4 &&
      isLegalMoveStrict(cleanPlacement, c.move, mySideIsRed) &&
      !isRepeatingMove(c.move)
  );
  if (legal.length === 0) return null;

  const sorted = [...legal].sort((a, b) =>
    b.score !== a.score ? b.score - a.score : b.rank - a.rank
  );
  const topScore = sorted[0].score;
  const nearTop = sorted.filter((c) => c.score >= topScore - SHARP_CONSTANTS.CLOUD_NEAR_TOP_CP);
  const minScoreFloor =
    lastEvalCp !== null && lastEvalCp >= 350 ? lastEvalCp - 80 : Number.MIN_SAFE_INTEGER;
  const acceptable = nearTop.filter((c) => c.score >= minScoreFloor);
  if (acceptable.length === 0) return null;

  const top = acceptable[0];
  const shouldAvoidRookTrade =
    pieceCount >= SHARP_CONSTANTS.CLOUD_ANTI_TRADE_MIN_PIECES &&
    topScore >= SHARP_CONSTANTS.CLOUD_ANTI_TRADE_MIN_SCORE &&
    topScore <= SHARP_CONSTANTS.CLOUD_ANTI_TRADE_MAX_SCORE &&
    isRookCapture(cleanPlacement, top.move, mySideIsRed);

  if (shouldAvoidRookTrade) {
    const nonRook = acceptable.find((c) => !isRookCapture(cleanPlacement, c.move, mySideIsRed));
    if (nonRook) {
      return {
        candidate: nonRook,
        avoidedRookTrade: true,
        topMove: top.move,
        topScore: top.score,
      };
    }
  }

  return {
    candidate: top,
    avoidedRookTrade: false,
    topMove: top.move,
    topScore: top.score,
  };
}

export function selectAttackCloudMove(
  candidates: readonly CloudCandidate[],
  placement: string,
  mySideIsRed: boolean,
  pieceCount: number,
  attackStyleEnabled: boolean,
  lastEvalCp: number | null = null,
  lastEvalWasMate = false,
  isRepeatingMove: (uciMove: string) => boolean = () => false
): CloudSelectionResult | null {
  if (!attackStyleEnabled) {
    return selectSharpCloudMove(
      candidates,
      placement,
      mySideIsRed,
      pieceCount,
      lastEvalCp,
      lastEvalWasMate,
      isRepeatingMove
    );
  }

  if (lastEvalWasMate && (lastEvalCp ?? 0) > 0) return null;

  const cleanPlacement = extractPlacement(placement);
  const legal = candidates.filter(
    (c) =>
      c.move.length >= 4 &&
      isLegalMoveStrict(cleanPlacement, c.move, mySideIsRed) &&
      !isRepeatingMove(c.move)
  );
  if (legal.length === 0) return null;

  const sorted = [...legal].sort((a, b) =>
    b.score !== a.score ? b.score - a.score : b.rank - a.rank
  );
  const top = sorted[0];
  const topScore = top.score;
  const minScoreFloor =
    lastEvalCp !== null && lastEvalCp >= 350 ? lastEvalCp - 80 : Number.MIN_SAFE_INTEGER;

  const avoidMajorTrade =
    pieceCount >= 18 && (topScore < 350 || !mySideIsRed) && topScore < 450;

  if (avoidMajorTrade && isMajorEqualTrade(cleanPlacement, top.move, mySideIsRed)) {
    const alternatives = sorted.filter(
      (c) =>
        c.score >= topScore - 35 &&
        c.score >= minScoreFloor &&
        !isMajorEqualTrade(cleanPlacement, c.move, mySideIsRed)
    );
    if (alternatives.length > 0) {
      let bestAlt = alternatives[0];
      let bestTotal =
        bestAlt.score + computeAggressionBonus(cleanPlacement, bestAlt.move, mySideIsRed);
      for (let i = 1; i < alternatives.length; i++) {
        const cur = alternatives[i];
        const total = cur.score + computeAggressionBonus(cleanPlacement, cur.move, mySideIsRed);
        if (total > bestTotal) {
          bestAlt = cur;
          bestTotal = total;
        }
      }
      return {
        candidate: bestAlt,
        avoidedRookTrade: true,
        topMove: top.move,
        topScore: top.score,
      };
    }
  }

  const attackPool = sorted.filter(
    (c) =>
      c.score >= topScore - 25 &&
      c.score >= minScoreFloor &&
      !(avoidMajorTrade && isMajorEqualTrade(cleanPlacement, c.move, mySideIsRed))
  );

  let chosen = top;
  if (attackPool.length > 1) {
    chosen = attackPool[0];
    let bestTotal =
      chosen.score + computeAggressionBonus(cleanPlacement, chosen.move, mySideIsRed);
    for (let i = 1; i < attackPool.length; i++) {
      const cur = attackPool[i];
      const total = cur.score + computeAggressionBonus(cleanPlacement, cur.move, mySideIsRed);
      if (total > bestTotal) {
        chosen = cur;
        bestTotal = total;
      }
    }
  }

  return {
    candidate: chosen,
    avoidedRookTrade: false,
    topMove: top.move,
    topScore: top.score,
  };
}

export function pickLocalAntiTradeAlternative(
  pvList: readonly PvEntry[],
  placement: string,
  mySideIsRed: boolean,
  isRepeatingMove: (uciMove: string) => boolean = () => false
): { pv1: PvEntry; pv2: PvEntry } | null {
  const sorted = [...pvList].sort((a, b) => a.rank - b.rank);
  const pv1 = sorted.find((p) => p.rank === 1) ?? sorted[0];
  const pv2 = sorted.find((p) => p.rank === 2) ?? sorted[1];
  if (!pv1 || !pv2 || pv1.score.isMate || pv2.score.isMate) return null;

  const move2 = pv2.bestMove.trim().toLowerCase();
  if (move2.length < 4) return null;

  const cleanPlacement = extractPlacement(placement);
  if (
    isLegalMoveStrict(cleanPlacement, move2, mySideIsRed) &&
    !isRepeatingMove(move2) &&
    !isRookCapture(cleanPlacement, move2, mySideIsRed) &&
    pv2.score.score >= pv1.score.score - SHARP_CONSTANTS.LOCAL_ANTI_TRADE_MAX_DROP_CP
  ) {
    return { pv1, pv2 };
  }
  return null;
}

export function computeSearchTimeBudget(
  _mode: SearchModeSpec,
  baseTargetMs: number,
  thermalPolicy?: ThermalPolicy | null
): SearchTimeBudget {
  const effective =
    thermalPolicy?.maxMovetimeMs != null
      ? Math.min(baseTargetMs, thermalPolicy.maxMovetimeMs)
      : baseTargetMs;
  return {
    baseTargetMs: effective,
    maxBudgetMs: effective,
    boostEligible: false,
  };
}

export function isCloudMoveAcceptable(
  cloudScore: number,
  lastEngineScoreCp: number | null,
  lastEngineWasMate: boolean
): boolean {
  if (lastEngineWasMate && (lastEngineScoreCp ?? 0) > 0) return false;
  return lastEngineScoreCp === null || lastEngineScoreCp < 350 || cloudScore >= lastEngineScoreCp - 80;
}
