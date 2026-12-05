/**
 * Humanizer — Anti-AI Humanized Strength & Natural Timing Engine.
 *
 * 1. Humanized Strength Modes:
 *    - 'natural' (Default — "Tự nhiên (Chống quét AI)"):
 *      Uses MultiPV (top 2–3 moves) in middlegame/quiet positions to occasionally pick
 *      the 2nd (or rarely 3rd) best move within a small 25–45cp tolerance, avoiding
 *      100% engine-correlation streaks while preserving forced tactical accuracy
 *      (check escapes, mate sequences, free captures, single legal moves).
 *    - 'master' ("Cao thủ"):
 *      Very high accuracy with occasional subtle variety (<= 15cp) in quiet positions.
 *    - 'max' ("Tối đa"):
 *      Pure 1:1 maximum playing strength (still obeys human timing on auto-move).
 *
 * 2. Human Timing Distribution (Gaussian + Log-Normal):
 *    - NEVER sends 0ms packets, even on book/cloud/ponder hits.
 *    - Opening (ply < 10):          900ms – 2300ms
 *    - Normal middlegame:          1800ms – 5500ms
 *    - Complex / major exchange:   4000ms – 9000ms
 *    - Auto-Chat typing delay:     1500ms – 4000ms
 */

import { AnalysisResult, PvEntry } from './types';
import { computeTacticalMetrics, isCaptureMove, isSideInCheck } from './xiangqiRules';

export type StrengthProfile = 'natural' | 'master' | 'max';

export interface HumanizeMoveInput {
  fen: string;
  mySideIsRed: boolean;
  ply: number;
  profile: StrengthProfile;
  analysis: AnalysisResult;
  sourceTag: string;
  /** Optional deterministic RNG in [0, 1) for unit testing */
  rng?: () => number;
}

export interface HumanizeMoveResult {
  chosenMove: string;
  chosenPv: PvEntry | null;
  wasHumanized: boolean;
  deltaCp: number;
}

export interface HumanTimingInput {
  fen: string;
  moveUci: string;
  ply: number;
  sourceTag: string;
  searchElapsedMs: number;
  isCheck?: boolean;
  isMate?: boolean;
  evalSwingCp?: number;
  rng?: () => number;
}

const MIN_ABSOLUTE_MOVE_DELAY_MS = 900;
const MIN_POST_SEARCH_BUFFER_MS = 350;

/**
 * Standard normal sample via Box-Muller transform.
 */
export function sampleGaussian(rng: () => number = Math.random): number {
  let u = 0;
  let v = 0;
  while (u <= 1e-7) u = rng();
  while (v <= 1e-7) v = rng();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

/**
 * Clamped log-normal sample bounded smoothly inside [minMs, maxMs].
 */
export function sampleLogNormalBounded(
  minMs: number,
  maxMs: number,
  medianFraction = 0.42,
  sigma = 0.34,
  rng: () => number = Math.random
): number {
  const span = Math.max(1, maxMs - minMs);
  const medianOffset = span * medianFraction;
  const z = sampleGaussian(rng);
  const raw = minMs + medianOffset * Math.exp(sigma * z);
  return Math.round(Math.max(minMs, Math.min(maxMs, raw)));
}

/**
 * Decides whether the engine search should request MultiPV=3 for natural move diversity.
 */
export function shouldUseMultiPvForHumanizer(
  profile: StrengthProfile,
  fen: string,
  mySideIsRed: boolean,
  ply: number
): boolean {
  if (profile === 'max') return false;
  if (ply < 4) return false;
  if (isSideInCheck(fen, mySideIsRed)) return false;
  return true;
}

/**
 * Selects a human-like move from MultiPV candidates while NEVER throwing away
 * check escapes, mate sequences, forced single moves, or clearly winning tactics.
 */
export function applyHumanizedMoveSelection(input: HumanizeMoveInput): HumanizeMoveResult {
  const rng = input.rng ?? Math.random;
  const pvList = input.analysis.pvList;
  const pv1 = pvList[0] ?? null;
  const baseMove = (input.analysis.bestMove || pv1?.bestMove || '').toLowerCase();

  if (!baseMove || input.profile === 'max' || pvList.length < 2 || !pv1) {
    return { chosenMove: baseMove, chosenPv: pv1, wasHumanized: false, deltaCp: 0 };
  }

  // Mandatory tactical preservation rules
  if (input.sourceTag === 'ONLY' || input.analysis.isOnlyMove) {
    return { chosenMove: baseMove, chosenPv: pv1, wasHumanized: false, deltaCp: 0 };
  }
  if (pv1.score.isMate) {
    return { chosenMove: baseMove, chosenPv: pv1, wasHumanized: false, deltaCp: 0 };
  }
  if (isSideInCheck(input.fen, input.mySideIsRed)) {
    return { chosenMove: baseMove, chosenPv: pv1, wasHumanized: false, deltaCp: 0 };
  }

  const pv2 = pvList[1];
  if (!pv2 || !pv2.bestMove || pv2.score.isMate) {
    return { chosenMove: baseMove, chosenPv: pv1, wasHumanized: false, deltaCp: 0 };
  }

  const delta12 = pv1.score.score - pv2.score.score;
  // If PV1 is a free capture or huge tactical advantage over PV2, ALWAYS keep PV1
  if (delta12 > 55 || (isCaptureMove(input.fen, pv1.bestMove) && delta12 > 30)) {
    return { chosenMove: baseMove, chosenPv: pv1, wasHumanized: false, deltaCp: 0 };
  }

  if (input.profile === 'master') {
    const maxDelta = 15;
    if (delta12 >= 0 && delta12 <= maxDelta && rng() < 0.16) {
      return {
        chosenMove: pv2.bestMove.toLowerCase(),
        chosenPv: pv2,
        wasHumanized: true,
        deltaCp: delta12,
      };
    }
    return { chosenMove: baseMove, chosenPv: pv1, wasHumanized: false, deltaCp: 0 };
  }

  // Profile: 'natural' ("Tự nhiên — Chống quét AI")
  // Adaptive tolerance: 25cp in sharp positions up to 45cp in quiet middlegame
  const metrics = computeTacticalMetrics(input.fen);
  const isComplex = metrics.piecesAcrossRiver >= 5 || metrics.majorAttackers >= 10;
  const maxDeltaPv2 = isComplex ? 25 : input.ply >= 8 ? 45 : 32;
  const pickPv2Prob = input.ply < 8 ? 0.24 : isComplex ? 0.30 : 0.38;

  // Consider PV3 rarely if very close (<= 28cp)
  const pv3 = pvList[2];
  if (
    pv3 &&
    pv3.bestMove &&
    !pv3.score.isMate &&
    pv1.score.score - pv3.score.score >= 0 &&
    pv1.score.score - pv3.score.score <= 28 &&
    rng() < 0.10
  ) {
    return {
      chosenMove: pv3.bestMove.toLowerCase(),
      chosenPv: pv3,
      wasHumanized: true,
      deltaCp: pv1.score.score - pv3.score.score,
    };
  }

  if (delta12 >= 0 && delta12 <= maxDeltaPv2 && rng() < pickPv2Prob) {
    return {
      chosenMove: pv2.bestMove.toLowerCase(),
      chosenPv: pv2,
      wasHumanized: true,
      deltaCp: delta12,
    };
  }

  return { chosenMove: baseMove, chosenPv: pv1, wasHumanized: false, deltaCp: 0 };
}

/**
 * Computes how long (in ms) to wait BEFORE calling ws.send() for a move.
 * Strictly prohibits 0ms packets regardless of book/cloud/ponder hits.
 *
 * Returns BOTH total desired human think time and remaining wait delay after searchElapsedMs.
 */
export function computeHumanMoveDelayMs(input: HumanTimingInput): {
  targetThinkMs: number;
  remainingWaitMs: number;
} {
  const rng = input.rng ?? Math.random;
  const metrics = computeTacticalMetrics(input.fen);
  const capture = isCaptureMove(input.fen, input.moveUci);
  const majorTradeOrComplex =
    (capture && metrics.majorAttackers >= 6) ||
    metrics.piecesAcrossRiver >= 6 ||
    Math.abs(input.evalSwingCp ?? 0) >= 130;

  let minMs: number;
  let maxMs: number;
  let medianFrac = 0.42;

  if (input.ply < 10) {
    // Opening: 0.9s – 2.3s
    minMs = 900;
    maxMs = 2300;
    medianFrac = 0.40;
  } else if (input.isMate) {
    // Forced mate: fast decisive human finish, still >= 1.1s
    minMs = 1100;
    maxMs = 2600;
    medianFrac = 0.35;
  } else if (majorTradeOrComplex || input.isCheck) {
    // Complex tactical position / major exchange: 4.0s – 9.0s
    minMs = 4000;
    maxMs = 9000;
    medianFrac = 0.45;
  } else {
    // Normal middlegame / endgame: 1.8s – 5.5s
    minMs = 1800;
    maxMs = 5500;
    medianFrac = 0.42;
  }

  // Occasional brief "human pause" (5% chance) in middlegame for extra realism
  if (input.ply >= 10 && !input.isMate && rng() < 0.05) {
    minMs = Math.min(minMs + 1200, maxMs - 500);
  }

  const targetThinkMs = Math.max(
    MIN_ABSOLUTE_MOVE_DELAY_MS,
    sampleLogNormalBounded(minMs, maxMs, medianFrac, 0.33, rng)
  );

  // Subtract actual engine compute time, but ALWAYS wait a natural human hand-movement buffer
  const rawRemaining = targetThinkMs - Math.max(0, input.searchElapsedMs);
  const jitter = Math.round(rng() * 180);
  const remainingWaitMs = Math.max(
    input.searchElapsedMs < 150 ? MIN_ABSOLUTE_MOVE_DELAY_MS : MIN_POST_SEARCH_BUFFER_MS + jitter,
    Math.round(rawRemaining)
  );

  return { targetThinkMs, remainingWaitMs };
}

/**
 * Computes human typing delay before sending an auto-chat WebSocket packet (1.5s – 4.0s).
 */
export function computeHumanChatDelayMs(
  messageText: string,
  rng: () => number = Math.random
): number {
  const baseMin = 1500;
  const baseMax = 4000;
  const lenFactor = Math.min(1.0, Math.max(0.15, messageText.length / 45));
  const medianFrac = 0.25 + lenFactor * 0.45;
  return sampleLogNormalBounded(baseMin, baseMax, medianFrac, 0.26, rng);
}
