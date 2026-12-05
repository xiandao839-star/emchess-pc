/**
 * MaxStrengthStrategy — 1:1 port of com.xiangqi.assistant.domain.MaxStrengthStrategy
 * plus ZnccGameLoop.Companion adaptive time, repetition-breaking, and ponder-hit logic.
 */

import {
  PonderSnapshot,
  PvEntry,
  SearchModeSpec,
  STRATEGY_CONSTANTS,
  TacticalBoardMetrics,
  ThermalPolicy,
} from './types';
import { applyMove, fenPositionKey, isLegalMoveStrict } from './xiangqiRules';

/**
 * 1:1 port of MaxStrengthStrategy.computeAdaptiveMovetimeMs(...)
 */
export function computeAdaptiveMovetimeMs(
  metrics: TacticalBoardMetrics,
  _moveCount: number,
  lastEvalCp: number | null,
  lastEvalWasMate: boolean,
  ponderSnapshot: PonderSnapshot | null,
  lastOpponentMoveWasCapture: boolean
): number {
  const ponderScore = ponderSnapshot?.score ?? null;
  const ponderIsMate = ponderScore?.isMate ?? false;
  const evalSwing =
    lastEvalCp !== null && ponderScore !== null && !ponderScore.isMate
      ? Math.abs(ponderScore.score - lastEvalCp)
      : 0;

  if (lastEvalWasMate || ponderIsMate || evalSwing >= 90) {
    return 1500;
  }
  if (lastOpponentMoveWasCapture) {
    return metrics.totalPieces <= 16 || metrics.piecesAcrossRiver >= 3 ? 1350 : 1000;
  }
  const absEval = Math.abs(lastEvalCp ?? 0);
  if (metrics.totalPieces <= 14 && absEval < 550) {
    return 1100;
  }
  if (evalSwing < 45) {
    return metrics.piecesAcrossRiver < 3 || absEval >= 450 || metrics.majorAttackers < 6
      ? 150
      : 850;
  }
  return 850;
}

/**
 * 1:1 port of ZnccGameLoop.Companion.computeZnccAutoMovetimeMs(...)
 * Used when SearchMode == AUTO in the live game loop.
 */
export function computeZnccAutoMovetimeMs(
  metrics: TacticalBoardMetrics,
  moveCount: number,
  inCheck: boolean,
  lastEvalCp: number | null,
  lastEvalWasMate: boolean,
  lastOppWasCapture: boolean,
  ponderScoreCp: number | null,
  ponderIsMate: boolean
): number {
  const evalSwing =
    lastEvalCp !== null && ponderScoreCp !== null && !ponderIsMate
      ? Math.abs(ponderScoreCp - lastEvalCp)
      : 0;

  if (inCheck || lastEvalWasMate || ponderIsMate || lastOppWasCapture || evalSwing >= 90) {
    return 350;
  }
  const absEval = Math.abs(lastEvalCp ?? 0);
  if (metrics.totalPieces <= 14 || evalSwing >= 45) {
    return 280;
  }
  if (metrics.piecesAcrossRiver < 3 || absEval >= 450) {
    return moveCount > 6 || metrics.piecesAcrossRiver !== 0 ? 220 : 120;
  }
  return 280;
}

/**
 * 1:1 port of MaxStrengthStrategy.shouldBreakRepetition(...)
 */
export function shouldBreakRepetition(bestPv: PvEntry | null, wouldRepeat: boolean): boolean {
  if (!wouldRepeat) return false;
  if (!bestPv || !bestPv.score) return true;
  return !bestPv.score.isMate && bestPv.score.score > -120 && bestPv.score.score <= 280;
}

/**
 * 1:1 port of ZnccGameLoop.Companion.shouldTriggerThirdRepetitionBreak(...)
 */
export function shouldTriggerThirdRepetitionBreak(
  topPv: PvEntry | null,
  nextVisitCount: number
): boolean {
  if (nextVisitCount < 2) return false;
  if (!topPv || !topPv.score) return true;
  return !topPv.score.isMate && topPv.score.score > -120;
}

/**
 * 1:1 port of MaxStrengthStrategy.shouldInstantMateCut(...)
 */
export function shouldInstantMateCut(pv: PvEntry | null): boolean {
  return (
    pv !== null &&
    pv.rank === 1 &&
    pv.score.isMate &&
    pv.score.score >= 1 &&
    pv.score.score < 4
  );
}

/**
 * 1:1 port of MaxStrengthStrategy.computeKillerBoostMovetimeMs(...)
 */
export function computeKillerBoostMovetimeMs(
  baseMovetimeMs: number,
  isFastOrAutoMode: boolean,
  topPv: PvEntry | null
): number | null {
  if (!isFastOrAutoMode || !topPv || topPv.score.isMate || topPv.score.score <= 300) {
    return null;
  }
  return Math.max(Math.min(350, baseMovetimeMs + 250), 250);
}

/**
 * 1:1 port of MaxStrengthStrategy.pickBestNonRepeatingPv(...)
 */
export function pickBestNonRepeatingPv(
  pvList: readonly PvEntry[],
  wouldRepeatFn: (uciMove: string) => boolean,
  isOwnPieceFn: (fromSquare: string) => boolean
): PvEntry | null {
  if (pvList.length === 0) return null;
  const sorted = [...pvList].sort((a, b) => a.rank - b.rank);
  const top = sorted[0];
  if (top.score.isMate && top.score.score > 0) return null;

  for (const pv of sorted) {
    const move = pv.bestMove;
    if (move.length < 4) continue;
    const fromSq = move.slice(0, 2);
    if (!isOwnPieceFn(fromSq) || wouldRepeatFn(move)) continue;
    if (pv.score.isMate && pv.score.score < 0) continue;

    if (!top.score.isMate && !pv.score.isMate) {
      if (pv.score.score <= -150) continue;
      const maxDrop = top.score.score >= 200 ? 240 : 160;
      if (top.score.score - pv.score.score > maxDrop) continue;
    }
    return pv;
  }
  return null;
}

export function nextPositionVisitCount(
  directFen: string,
  uciMove: string,
  fenVisitCount: ReadonlyMap<string, number>
): number {
  const nextFen = applyMove(directFen, uciMove);
  if (!nextFen) return 0;
  return fenVisitCount.get(fenPositionKey(nextFen)) ?? 0;
}

/**
 * 1:1 port of ZnccGameLoop.Companion.shouldBypassCachedMoveForRepetition(...)
 */
export function shouldBypassCachedMoveForRepetition(
  currentPlacement: string,
  mySideIsRed: boolean,
  candidateMove: string,
  fenVisitCount: ReadonlyMap<string, number>,
  lastMyMove: string
): boolean {
  const sideChar = mySideIsRed ? 'w' : 'b';
  if ((fenVisitCount.get(`${currentPlacement} ${sideChar}`) ?? 0) >= 2) {
    return true;
  }
  if (candidateMove.length >= 4 && lastMyMove.length >= 4) {
    const cFrom = candidateMove.slice(0, 2).toLowerCase();
    const cTo = candidateMove.slice(2, 4).toLowerCase();
    const lFrom = lastMyMove.slice(0, 2).toLowerCase();
    const lTo = lastMyMove.slice(2, 4).toLowerCase();
    if (cFrom === lTo && cTo === lFrom) {
      return true;
    }
  }
  const directFen = `${currentPlacement} ${sideChar} - - 0 1`;
  return nextPositionVisitCount(directFen, candidateMove, fenVisitCount) >= 1;
}

/**
 * 1:1 port of ZnccGameLoop.Companion.pickBestNonRepeatingMove(...)
 */
export function pickBestNonRepeatingMove(
  pvList: readonly PvEntry[],
  directFen: string,
  activePlacement: string,
  mySideIsRed: boolean,
  fenVisitCount: ReadonlyMap<string, number>,
  maxAllowedDropCp = 120,
  minScoreCp = -150
): PvEntry | null {
  if (pvList.length === 0) return null;
  const sorted = [...pvList].sort((a, b) => a.rank - b.rank);
  const top = sorted[0];
  if (top.score.isMate && top.score.score > 0) return null;

  for (const pv of sorted) {
    const move = pv.bestMove.trim().toLowerCase();
    if (move.length < 4) continue;
    if (!isLegalMoveStrict(activePlacement, move, mySideIsRed)) continue;
    if (nextPositionVisitCount(directFen, move, fenVisitCount) >= 1) continue;
    if (pv.score.isMate && pv.score.score < 0) continue;

    if (
      top.score.isMate ||
      pv.score.isMate ||
      (pv.score.score > minScoreCp && top.score.score - pv.score.score <= maxAllowedDropCp)
    ) {
      return pv;
    }
  }
  return null;
}

/**
 * 1:1 port of ZnccGameLoop.Companion.shouldAcceptPonderHit(...)
 */
export function shouldAcceptPonderHit(
  mode: SearchModeSpec,
  ponderDepth: number,
  ponderCalcMs: number,
  targetMovetimeMs: number,
  ponderScoreCp: number,
  ponderIsMate: boolean,
  isBoundLine: boolean,
  lastEvalCp: number | null,
  lastEvalWasMate: boolean
): boolean {
  if (ponderDepth <= 0) return false;
  if (ponderIsMate && ponderScoreCp > 0) return true;
  if (isBoundLine) return false;

  const minDepth = mode.depth !== null ? Math.max(mode.depth, 22) : 22;
  if (ponderDepth >= minDepth && ponderCalcMs >= Math.max(targetMovetimeMs, 1)) {
    return lastEvalCp === null || lastEvalWasMate || ponderScoreCp - lastEvalCp > -35;
  }
  return false;
}

/**
 * 1:1 port of ZnccGameLoop.Companion.computeEcoPonderBudget(...)
 */
export function computeEcoPonderBudget(
  _mode: SearchModeSpec,
  thermalPolicy?: ThermalPolicy | null
): { maxPonderMs: number; maxPonderDepth: number } {
  if (thermalPolicy && (!thermalPolicy.allowPonder || thermalPolicy.maxPonderMs <= 0)) {
    return { maxPonderMs: 0, maxPonderDepth: 0 };
  }
  const maxMs = thermalPolicy
    ? Math.max(Math.min(STRATEGY_CONSTANTS.ECO_PONDER_MAX_MS, thermalPolicy.maxPonderMs), 0)
    : STRATEGY_CONSTANTS.ECO_PONDER_MAX_MS;
  return {
    maxPonderMs: maxMs,
    maxPonderDepth: STRATEGY_CONSTANTS.ECO_PONDER_MAX_DEPTH,
  };
}
