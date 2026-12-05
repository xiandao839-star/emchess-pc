/**
 * MatchStore — 1:1 port of com.xiangqi.assistant.service.ZigaMemoryStore
 * adapted cleanly for PC Socket.IO WebView transport (no VPN required).
 */

import { STARTPOS_FEN } from './types';
import {
  applyMove,
  extractPlacement,
  extractTurnChar,
  fenPositionKey,
  normalizeFenTurn,
} from './xiangqiRules';

export type MatchPhase =
  | 'WAITING_SOCKET'
  | 'RECONNECTING'
  | 'WAITING_READY'
  | 'IN_LOBBY'
  | 'DETECTING_SIDE'
  | 'PLAYING_OUR_TURN'
  | 'WAITING_OPPONENT';

export interface RecentSelfMove {
  uci: string;
  atMs: number;
}

export interface MatchBoardState {
  phase: MatchPhase;
  matchIndex: number;
  redBottom: boolean;
  myColor: 'w' | 'b';
  sideConfirmed: boolean;
  isSpectator: boolean;
  currentFen: string;
  baseFen: string;
  moveHistory: string[];
  lastSelfMove: string | null;
  lastSelfMoveAtMs: number;
  recentSelfMoves: RecentSelfMove[];
  socketConnected: boolean;
  matchActive: boolean;
  reconnecting: boolean;
  waitingReady: boolean;
  hearts: number | null;
  sessionResetCount: number;
  version: number;
}

export type MatchIntent =
  | { type: 'MatchStarted'; incrementMatchCount?: boolean; redBottom?: boolean; isSpectator?: boolean }
  | { type: 'GameEnded' }
  | { type: 'SeatWaitingReady'; waiting: boolean }
  | { type: 'OpponentMoveIn'; uciMove: string; nextFen: string }
  | { type: 'SelfMoveOptimisticCommit'; uci: string; nextFen?: string | null; atMs?: number }
  | { type: 'ManualSelfMoveOut'; uci: string; atMs?: number }
  | {
      type: 'BoardSync';
      redBottom: boolean;
      syncedFen: string;
      turn: 'w' | 'b';
      resetHistory?: boolean;
      reason?: string;
      isSpectator?: boolean;
    }
  | { type: 'ConnectionChanged'; socketConnected: boolean; reconnecting?: boolean }
  | { type: 'ManualSideToggle'; redBottom: boolean }
  | { type: 'SpectatorModeChanged'; isSpectator: boolean }
  | { type: 'HeartsUpdated'; hearts: number | null }
  | { type: 'SessionReset' };

const SELF_ECHO_WINDOW_MS = 3000;

function oppositeColor(color: 'w' | 'b'): 'w' | 'b' {
  return color === 'w' ? 'b' : 'w';
}

function pruneAndAppendSelfMove(
  existing: readonly RecentSelfMove[],
  uci: string,
  atMs: number
): RecentSelfMove[] {
  const kept = existing.filter((m) => {
    const dt = atMs - m.atMs;
    return dt >= 0 && dt <= SELF_ECHO_WINDOW_MS;
  });
  return uci.length >= 4 ? [...kept, { uci, atMs }] : kept;
}

function computePhase(params: {
  socketConnected: boolean;
  reconnecting: boolean;
  waitingReady: boolean;
  matchActive: boolean;
  sideConfirmed: boolean;
  currentFen: string;
  myColor: 'w' | 'b';
}): MatchPhase {
  if (!params.socketConnected) return 'WAITING_SOCKET';
  if (params.reconnecting) return 'RECONNECTING';
  if (params.waitingReady) return 'WAITING_READY';
  if (!params.matchActive) return 'IN_LOBBY';
  if (!params.sideConfirmed) return 'DETECTING_SIDE';
  return extractTurnChar(params.currentFen) === params.myColor
    ? 'PLAYING_OUR_TURN'
    : 'WAITING_OPPONENT';
}

export function createInitialMatchState(): MatchBoardState {
  return {
    phase: 'WAITING_SOCKET',
    matchIndex: 0,
    redBottom: true,
    myColor: 'w',
    sideConfirmed: true,
    isSpectator: false,
    currentFen: STARTPOS_FEN,
    baseFen: STARTPOS_FEN,
    moveHistory: [],
    lastSelfMove: null,
    lastSelfMoveAtMs: 0,
    recentSelfMoves: [],
    socketConnected: false,
    matchActive: false,
    reconnecting: false,
    waitingReady: false,
    hearts: null,
    sessionResetCount: 0,
    version: 0,
  };
}

export class MatchStore {
  private state: MatchBoardState = createInitialMatchState();
  private readonly visitedFenCounts = new Map<string, number>();
  private readonly rejectedMoves = new Set<string>();
  private rejectedMovesFenKey = '';
  private readonly listeners = new Set<(state: MatchBoardState) => void>();

  constructor() {
    this.recordVisitedFen(STARTPOS_FEN);
  }

  public getState(): MatchBoardState {
    return this.state;
  }

  public subscribe(listener: (state: MatchBoardState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public getVisitedFenCounts(): ReadonlyMap<string, number> {
    return this.visitedFenCounts;
  }

  public recordVisitedFen(fen: string): void {
    if (!fen.trim()) return;
    const key = fenPositionKey(fen);
    this.visitedFenCounts.set(key, (this.visitedFenCounts.get(key) ?? 0) + 1);
  }

  public clearVisitedFens(): void {
    this.visitedFenCounts.clear();
  }

  public recordRejectedMoveForFen(fen: string, uciMove: string): void {
    const mv = uciMove.trim().toLowerCase();
    if (mv.length < 4 || !fen.trim()) return;
    const key = fenPositionKey(fen);
    if (key !== this.rejectedMovesFenKey) {
      this.rejectedMoves.clear();
      this.rejectedMovesFenKey = key;
    }
    this.rejectedMoves.add(mv);
  }

  public getRejectedMovesForFen(fen: string): Set<string> {
    if (!fen.trim() || fenPositionKey(fen) !== this.rejectedMovesFenKey) {
      return new Set();
    }
    return new Set(this.rejectedMoves);
  }

  public clearRejectedMoves(): void {
    this.rejectedMoves.clear();
    this.rejectedMovesFenKey = '';
  }

  /**
   * 1:1 port of ZigaSocketBridge.wouldRepeatPositionOrLoop(curFen, uciMove)
   */
  public wouldRepeatPositionOrLoop(curFen: string, uciMove: string): boolean {
    const mv = uciMove.trim().toLowerCase();
    if (mv.length < 4) return false;

    const history = this.state.moveHistory;
    if (history.length >= 2) {
      const prevSelf = history[history.length - 2].trim().toLowerCase();
      if (
        prevSelf.length >= 4 &&
        mv.slice(0, 2) === prevSelf.slice(2, 4) &&
        mv.slice(2, 4) === prevSelf.slice(0, 2)
      ) {
        return true;
      }
    }

    const nextFen = applyMove(curFen, mv);
    if (!nextFen) return false;
    return (this.visitedFenCounts.get(fenPositionKey(nextFen)) ?? 0) >= 1;
  }

  public isRecentSelfMove(uciMove: string, nowMs = Date.now()): boolean {
    const mv = uciMove.trim().toLowerCase();
    if (mv.length < 4) return false;
    return this.state.recentSelfMoves.some(
      (m) => m.uci === mv && nowMs - m.atMs >= 0 && nowMs - m.atMs <= SELF_ECHO_WINDOW_MS
    );
  }

  public canBotSearchOrMove(): boolean {
    const s = this.state;
    return (
      !s.isSpectator &&
      s.sideConfirmed &&
      extractTurnChar(s.currentFen) === s.myColor &&
      s.phase === 'PLAYING_OUR_TURN'
    );
  }

  public dispatch(intent: MatchIntent): MatchBoardState {
    const prev = this.state;
    const next = this.reduce(prev, intent);
    this.state = next;

    if (intent.type === 'MatchStarted' || intent.type === 'SessionReset') {
      this.clearVisitedFens();
      this.clearRejectedMoves();
      this.recordVisitedFen(STARTPOS_FEN);
    } else if (
      intent.type === 'OpponentMoveIn' ||
      intent.type === 'SelfMoveOptimisticCommit' ||
      intent.type === 'ManualSelfMoveOut' ||
      intent.type === 'BoardSync'
    ) {
      if (intent.type === 'BoardSync' && intent.resetHistory !== false) {
        this.clearVisitedFens();
        this.clearRejectedMoves();
      }
      this.recordVisitedFen(next.currentFen);
    }

    for (const listener of this.listeners) {
      listener(next);
    }
    return next;
  }

  private reduce(cur: MatchBoardState, intent: MatchIntent): MatchBoardState {
    const version = cur.version + 1;

    switch (intent.type) {
      case 'MatchStarted': {
        const redBottom = intent.redBottom !== undefined ? intent.redBottom : cur.redBottom;
        const myColor: 'w' | 'b' = redBottom ? 'w' : 'b';
        const sideConfirmed = true;
        const isSpectator = intent.isSpectator ?? false;
        return {
          ...cur,
          phase: computePhase({
            socketConnected: cur.socketConnected,
            reconnecting: false,
            waitingReady: false,
            matchActive: true,
            sideConfirmed,
            currentFen: STARTPOS_FEN,
            myColor,
          }),
          matchIndex: intent.incrementMatchCount ? cur.matchIndex + 1 : cur.matchIndex,
          redBottom,
          myColor,
          sideConfirmed,
          isSpectator,
          currentFen: STARTPOS_FEN,
          baseFen: STARTPOS_FEN,
          moveHistory: [],
          lastSelfMove: null,
          lastSelfMoveAtMs: 0,
          recentSelfMoves: [],
          matchActive: true,
          reconnecting: false,
          waitingReady: false,
          version,
        };
      }

      case 'GameEnded': {
        return {
          ...cur,
          phase: computePhase({
            socketConnected: cur.socketConnected,
            reconnecting: false,
            waitingReady: false,
            matchActive: false,
            sideConfirmed: false,
            currentFen: cur.currentFen,
            myColor: cur.myColor,
          }),
          sideConfirmed: false,
          recentSelfMoves: [],
          matchActive: false,
          reconnecting: false,
          waitingReady: false,
          version,
        };
      }

      case 'SeatWaitingReady': {
        const matchActive = intent.waiting ? false : cur.matchActive;
        return {
          ...cur,
          phase: computePhase({
            socketConnected: cur.socketConnected,
            reconnecting: cur.reconnecting,
            waitingReady: intent.waiting,
            matchActive,
            sideConfirmed: cur.sideConfirmed,
            currentFen: cur.currentFen,
            myColor: cur.myColor,
          }),
          matchActive,
          waitingReady: intent.waiting,
          version,
        };
      }

      case 'OpponentMoveIn': {
        const mv = intent.uciMove.trim().toLowerCase();
        const moveHistory = mv.length >= 4 ? [...cur.moveHistory, mv] : cur.moveHistory;
        return {
          ...cur,
          phase: computePhase({
            socketConnected: cur.socketConnected,
            reconnecting: false,
            waitingReady: false,
            matchActive: true,
            sideConfirmed: cur.sideConfirmed,
            currentFen: intent.nextFen,
            myColor: cur.myColor,
          }),
          currentFen: intent.nextFen,
          moveHistory,
          matchActive: true,
          reconnecting: false,
          waitingReady: false,
          version,
        };
      }

      case 'SelfMoveOptimisticCommit': {
        const mv = intent.uci.trim().toLowerCase();
        const atMs = intent.atMs ?? Date.now();
        let nextFen =
          intent.nextFen && intent.nextFen.trim()
            ? intent.nextFen
            : applyMove(cur.currentFen, mv);
        if (!nextFen) {
          nextFen = normalizeFenTurn(cur.currentFen, oppositeColor(cur.myColor));
        }
        const normalized = normalizeFenTurn(nextFen, oppositeColor(cur.myColor));
        const changed =
          mv.length >= 4 && extractPlacement(normalized) !== extractPlacement(cur.currentFen);
        const moveHistory = changed ? [...cur.moveHistory, mv] : cur.moveHistory;
        return {
          ...cur,
          phase: computePhase({
            socketConnected: cur.socketConnected,
            reconnecting: false,
            waitingReady: false,
            matchActive: true,
            sideConfirmed: cur.sideConfirmed,
            currentFen: normalized,
            myColor: cur.myColor,
          }),
          currentFen: normalized,
          moveHistory,
          lastSelfMove: mv,
          lastSelfMoveAtMs: atMs,
          recentSelfMoves: pruneAndAppendSelfMove(cur.recentSelfMoves, mv, atMs),
          matchActive: true,
          reconnecting: false,
          waitingReady: false,
          version,
        };
      }

      case 'ManualSelfMoveOut': {
        const mv = intent.uci.trim().toLowerCase();
        const atMs = intent.atMs ?? Date.now();
        const applied =
          applyMove(normalizeFenTurn(cur.currentFen, cur.myColor), mv) ??
          normalizeFenTurn(cur.currentFen, oppositeColor(cur.myColor));
        const normalized = normalizeFenTurn(applied, oppositeColor(cur.myColor));
        const changed =
          mv.length >= 4 && extractPlacement(normalized) !== extractPlacement(cur.currentFen);
        const moveHistory = changed ? [...cur.moveHistory, mv] : cur.moveHistory;
        return {
          ...cur,
          phase: computePhase({
            socketConnected: cur.socketConnected,
            reconnecting: false,
            waitingReady: false,
            matchActive: true,
            sideConfirmed: cur.sideConfirmed,
            currentFen: normalized,
            myColor: cur.myColor,
          }),
          currentFen: normalized,
          moveHistory,
          lastSelfMove: mv,
          lastSelfMoveAtMs: atMs,
          recentSelfMoves: pruneAndAppendSelfMove(cur.recentSelfMoves, mv, atMs),
          matchActive: true,
          reconnecting: false,
          waitingReady: false,
          version,
        };
      }

      case 'BoardSync': {
        const myColor: 'w' | 'b' = intent.redBottom ? 'w' : 'b';
        const normalized = normalizeFenTurn(intent.syncedFen, intent.turn);
        const resetHistory = intent.resetHistory ?? true;
        const reason = intent.reason ?? 'SYNC';
        const matchActive =
          cur.matchActive || reason.includes('START') || reason.includes('SYNC');
        const isSpectator = intent.isSpectator ?? cur.isSpectator;
        return {
          ...cur,
          phase: computePhase({
            socketConnected: cur.socketConnected,
            reconnecting: false,
            waitingReady: false,
            matchActive,
            sideConfirmed: true,
            currentFen: normalized,
            myColor,
          }),
          redBottom: intent.redBottom,
          myColor,
          sideConfirmed: true,
          isSpectator,
          currentFen: normalized,
          baseFen: resetHistory ? normalized : cur.baseFen,
          moveHistory: resetHistory ? [] : cur.moveHistory,
          matchActive,
          reconnecting: false,
          waitingReady: false,
          version,
        };
      }

      case 'ConnectionChanged': {
        const reconnecting = intent.reconnecting ?? false;
        return {
          ...cur,
          phase: computePhase({
            socketConnected: intent.socketConnected,
            reconnecting,
            waitingReady: cur.waitingReady,
            matchActive: cur.matchActive,
            sideConfirmed: cur.sideConfirmed,
            currentFen: cur.currentFen,
            myColor: cur.myColor,
          }),
          socketConnected: intent.socketConnected,
          reconnecting,
          version,
        };
      }

      case 'ManualSideToggle': {
        const myColor: 'w' | 'b' = intent.redBottom ? 'w' : 'b';
        return {
          ...cur,
          phase: computePhase({
            socketConnected: cur.socketConnected,
            reconnecting: cur.reconnecting,
            waitingReady: cur.waitingReady,
            matchActive: cur.matchActive,
            sideConfirmed: true,
            currentFen: cur.currentFen,
            myColor,
          }),
          redBottom: intent.redBottom,
          myColor,
          sideConfirmed: true,
          isSpectator: false,
          version,
        };
      }

      case 'SpectatorModeChanged': {
        return {
          ...cur,
          isSpectator: intent.isSpectator,
          version,
        };
      }

      case 'HeartsUpdated': {
        return {
          ...cur,
          hearts: intent.hearts,
          version,
        };
      }

      case 'SessionReset': {
        return {
          ...createInitialMatchState(),
          matchIndex: cur.matchIndex,
          sessionResetCount: cur.sessionResetCount + 1,
          version,
        };
      }
    }
  }
}
