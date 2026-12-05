/**
 * SmartEarlyStopTracker — 1:1 port of
 * com.xiangqi.assistant.uniffi.xiangqi_bridge.SmartEarlyStopTracker
 *
 * Implements exact early-stop triggers:
 *   MATE, CAP_NODES, DRAW, WIN, PV4, NORM
 * and boost diagnostics:
 *   bound, scoreSwing, pvFlip
 */

import { PvEntry } from './types';

export interface SmartEarlyStopOptions {
  targetMovetimeMs: number;
  isDeepMode: boolean;
  onSendStop?: () => void;
  baseTargetMs?: number;
  pieceCount?: number;
  maxNodes?: number | null;
}

export class SmartEarlyStopTracker {
  public readonly targetMovetimeMs: number;
  public readonly isDeepMode: boolean;
  public readonly baseTargetMs: number;
  public readonly pieceCount: number;
  public readonly maxNodes: number | null;

  private readonly onSendStop: () => void;
  private _earlyStopSent = false;
  private _triggeredReason: string | null = null;
  private _stopSendCount = 0;
  private _boostTriggerReason: string | null = null;

  private lastBestMove = '';
  private lastDepth = 0;
  private stableDepthCount = 0;
  private recentScores: number[] = [];

  constructor(opts: SmartEarlyStopOptions) {
    this.targetMovetimeMs = opts.targetMovetimeMs;
    this.isDeepMode = opts.isDeepMode;
    this.onSendStop = opts.onSendStop ?? (() => {});
    this.baseTargetMs = opts.baseTargetMs ?? opts.targetMovetimeMs;
    this.pieceCount = opts.pieceCount ?? 32;
    this.maxNodes = opts.maxNodes ?? null;
  }

  public get earlyStopSent(): boolean {
    return this._earlyStopSent;
  }

  public get triggeredReason(): string | null {
    return this._triggeredReason;
  }

  public get stopSendCount(): number {
    return this._stopSendCount;
  }

  public get boostTriggerReason(): string | null {
    return this._boostTriggerReason;
  }

  public onInfo(
    pv: PvEntry,
    elapsedMs: number,
    isBoundLine: boolean,
    nodesOverride?: number
  ): string | null {
    if (this._earlyStopSent || pv.rank !== 1 || pv.bestMove.length < 4) {
      return null;
    }

    if (isBoundLine) {
      if (
        this.targetMovetimeMs > this.baseTargetMs &&
        elapsedMs >= this.baseTargetMs &&
        this._boostTriggerReason === null
      ) {
        this._boostTriggerReason = 'bound';
      }
      return null;
    }

    const effectiveNodes = nodesOverride && nodesOverride > 0 ? nodesOverride : pv.nodes;

    if (pv.depth > this.lastDepth) {
      if (pv.bestMove === this.lastBestMove) {
        this.stableDepthCount++;
      } else {
        this.lastBestMove = pv.bestMove;
        this.stableDepthCount = 1;
        this.recentScores = [];
      }

      if (!pv.score.isMate) {
        if (this.recentScores.length >= 4) {
          this.recentScores.shift();
        }
        this.recentScores.push(pv.score.score);
      } else {
        this.recentScores = [];
      }
      this.lastDepth = pv.depth;
    } else if (pv.depth === this.lastDepth && pv.bestMove !== this.lastBestMove) {
      this.lastBestMove = pv.bestMove;
      this.stableDepthCount = 1;
      this.recentScores = [];
      if (!pv.score.isMate) {
        this.recentScores.push(pv.score.score);
      }
    }

    const scoreDelta =
      this.recentScores.length >= 2
        ? Math.abs(
            this.recentScores[this.recentScores.length - 1] -
              this.recentScores[this.recentScores.length - 2]
          )
        : Number.MAX_SAFE_INTEGER;

    const normEligible =
      this.targetMovetimeMs > this.baseTargetMs &&
      elapsedMs >= this.baseTargetMs &&
      !pv.score.isMate &&
      this.stableDepthCount >= 2 &&
      scoreDelta <= 20;

    if (
      this.targetMovetimeMs > this.baseTargetMs &&
      elapsedMs >= this.baseTargetMs &&
      !normEligible &&
      this._boostTriggerReason === null
    ) {
      this._boostTriggerReason =
        this.stableDepthCount >= 2 && scoreDelta > 20 ? 'scoreSwing' : 'pvFlip';
    }

    let reason: string | null = null;
    if (
      pv.score.isMate &&
      pv.score.score > 0 &&
      pv.score.score <= 15 &&
      pv.depth >= 12 &&
      elapsedMs >= 35
    ) {
      reason = 'MATE';
    } else if (
      this.maxNodes !== null &&
      this.maxNodes > 0 &&
      effectiveNodes >= this.maxNodes &&
      pv.depth >= 10
    ) {
      reason = 'CAP_NODES';
    } else if (
      this.pieceCount <= 12 &&
      !pv.score.isMate &&
      Math.abs(pv.score.score) <= 3 &&
      pv.depth >= 28 &&
      elapsedMs >= 350 &&
      this.stableDepthCount >= 2
    ) {
      reason = 'DRAW';
    } else if (
      !pv.score.isMate &&
      pv.score.score >= 450 &&
      pv.depth >= 18 &&
      this.stableDepthCount >= 3 &&
      elapsedMs >= 350
    ) {
      reason = 'WIN';
    } else if (
      !this.isDeepMode &&
      !pv.score.isMate &&
      pv.depth >= 18 &&
      this.stableDepthCount >= 4 &&
      elapsedMs >= 350
    ) {
      reason = 'PV4';
    } else if (normEligible) {
      reason = 'NORM';
    }

    if (!reason) return null;

    this._earlyStopSent = true;
    this._triggeredReason = reason;
    this._stopSendCount++;
    this.onSendStop();
    return reason;
  }
}
