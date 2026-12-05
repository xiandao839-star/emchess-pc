/**
 * SocketIoBridge — 100% Native WebSocket Bridge (NO VPN, NO DOM click simulation).
 *
 * - Captures IN/OUT WebSocket & Socket.IO frames from the embedded WebView preload hook.
 * - Automatically learns outgoing move & chat packet templates (binary or JSON/Socket.IO).
 * - Automatically detects player side (Red/Black) and Spectator mode.
 * - Encodes outgoing move & chat packets for direct ws.send() injection.
 */

import { EventEmitter } from 'events';
import { MatchStore } from '../core/matchStore';
import { STARTPOS_FEN } from '../core/types';
import {
  applyMove,
  extractPlacement,
  extractTurnChar,
  isCaptureMove,
  isLegalMoveStrict,
} from '../core/xiangqiRules';
import {
  captureBinaryChatTemplate,
  captureBinaryMoveTemplate,
  CapturedChatTemplate,
  CapturedMoveTemplate,
  captureTextChatTemplate,
  captureTextMoveTemplate,
  decodeBinaryZigaFrame,
  decodeSocketIoTextFrame,
  EncodedWsPayload,
  encodeOutgoingChatPacket,
  encodeOutgoingMovePacket,
  GameResultKind,
  ZigaEvent,
} from './zigaProtocol';

export interface WebViewFrameMessage {
  direction: 'IN' | 'OUT';
  url: string;
  transport: 'socketio' | 'websocket';
  isBinary: boolean;
  text?: string;
  base64?: string;
  timestamp: number;
  injected?: boolean;
}

export class SocketIoWebViewBridge extends EventEmitter {
  private rotated180 = false;
  private activeSocketConnected = false;
  private moveTemplate: CapturedMoveTemplate | null = null;
  private chatTemplate: CapturedChatTemplate | null = null;
  private knownUserId: string | null = null;
  private lastOpponentTurnStartMs = 0;

  constructor(private readonly store: MatchStore) {
    super();
  }

  public setRotated180(rotated: boolean): void {
    this.rotated180 = rotated;
  }

  public isRotated180(): boolean {
    return this.rotated180;
  }

  public isConnected(): boolean {
    return this.activeSocketConnected;
  }

  public hasCapturedMoveTemplate(): boolean {
    return this.moveTemplate !== null;
  }

  public hasCapturedChatTemplate(): boolean {
    return this.chatTemplate !== null;
  }

  public getOpponentTurnStartMs(): number {
    return this.lastOpponentTurnStartMs;
  }

  public markOpponentTurnStarted(nowMs = Date.now()): void {
    this.lastOpponentTurnStartMs = nowMs;
  }

  public clearOpponentTurnTimer(): void {
    this.lastOpponentTurnStartMs = 0;
  }

  public onWebViewSocketOpen(): void {
    this.activeSocketConnected = true;
    this.store.dispatch({ type: 'ConnectionChanged', socketConnected: true, reconnecting: false });
  }

  public onWebViewSocketClose(): void {
    this.activeSocketConnected = false;
    const active = this.store.getState().matchActive;
    this.store.dispatch({
      type: 'ConnectionChanged',
      socketConnected: false,
      reconnecting: active,
    });
  }

  /**
   * Builds a live WebSocket move packet matching the active session's captured wire template
   * (or standard Ziga binary CMD_MOVE=28 wire format).
   */
  public buildMovePayload(uciMove: string): EncodedWsPayload | null {
    const state = this.store.getState();
    return encodeOutgoingMovePacket(uciMove, state.redBottom, this.rotated180, this.moveTemplate);
  }

  /**
   * Builds a live WebSocket chat packet matching the active session's captured chat template
   * (or standard Ziga binary CMD_CHAT_OUT_17=23 wire format).
   */
  public buildChatPayload(messageText: string): EncodedWsPayload | null {
    return encodeOutgoingChatPacket(messageText, this.chatTemplate);
  }

  /**
   * Entry point for every WebSocket frame captured inside the Electron WebView.
   */
  public handleWebViewFrame(msg: WebViewFrameMessage): ZigaEvent | null {
    const state = this.store.getState();
    if (!state.socketConnected) {
      this.activeSocketConnected = true;
      this.store.dispatch({ type: 'ConnectionChanged', socketConnected: true, reconnecting: false });
    }

    let event: ZigaEvent | null = null;
    if (msg.isBinary && msg.base64) {
      const bytes = Buffer.from(msg.base64, 'base64');
      if (msg.direction === 'OUT' && !msg.injected) {
        const mvTpl = captureBinaryMoveTemplate(bytes);
        if (mvTpl) this.moveTemplate = mvTpl;
        const chatTpl = captureBinaryChatTemplate(bytes);
        if (chatTpl) this.chatTemplate = chatTpl;
      }
      event = decodeBinaryZigaFrame(msg.direction, bytes, state.redBottom, this.rotated180);
    } else if (!msg.isBinary && msg.text) {
      if (msg.direction === 'OUT' && !msg.injected) {
        const mvTpl = captureTextMoveTemplate(msg.text);
        if (mvTpl) this.moveTemplate = mvTpl;
        const chatTpl = captureTextChatTemplate(msg.text);
        if (chatTpl) this.chatTemplate = chatTpl;
      }
      event = decodeSocketIoTextFrame(msg.direction, msg.text, state.redBottom, this.rotated180);
    }

    if (!event) return null;

    this.applyEventToStore(event, msg);
    return event;
  }

  private resolveAutoSideFromSignal(sig: Extract<ZigaEvent, { kind: 'signal' }>): {
    redBottom?: boolean;
    isSpectator?: boolean;
  } {
    if (sig.myUserId) {
      this.knownUserId = sig.myUserId;
    }

    let redBottom = sig.redBottom;
    let isSpectator = sig.isSpectator;

    const uid = sig.myUserId ?? this.knownUserId;
    if (uid && (sig.redUserId || sig.blackUserId)) {
      if (sig.redUserId && uid === sig.redUserId) {
        redBottom = true;
        isSpectator = false;
      } else if (sig.blackUserId && uid === sig.blackUserId) {
        redBottom = false;
        isSpectator = false;
      } else if (sig.redUserId && sig.blackUserId) {
        isSpectator = true;
      }
    }

    return { redBottom, isSpectator };
  }

  private applyEventToStore(event: ZigaEvent, raw: WebViewFrameMessage): void {
    const state = this.store.getState();

    if (event.kind === 'signal') {
      if (event.signalType === 'HEARTBEAT') return;

      const resolved = this.resolveAutoSideFromSignal(event);

      switch (event.signalType) {
        case 'USER_INFO':
          if (resolved.isSpectator !== undefined) {
            this.store.dispatch({ type: 'SpectatorModeChanged', isSpectator: resolved.isSpectator });
          }
          if (resolved.redBottom !== undefined && !resolved.isSpectator) {
            this.store.dispatch({ type: 'ManualSideToggle', redBottom: resolved.redBottom });
          }
          break;

        case 'MATCH_STARTED':
        case 'NEW_MATCH':
          this.clearOpponentTurnTimer();
          this.store.dispatch({
            type: 'MatchStarted',
            incrementMatchCount: true,
            redBottom: resolved.redBottom,
            isSpectator: resolved.isSpectator ?? false,
          });
          if (event.fen) {
            this.store.dispatch({
              type: 'BoardSync',
              redBottom: resolved.redBottom ?? this.store.getState().redBottom,
              syncedFen: event.fen,
              turn: event.turn ?? extractTurnChar(event.fen),
              resetHistory: true,
              reason: 'MATCH_START_FEN',
              isSpectator: resolved.isSpectator ?? false,
            });
          }
          if (!this.store.getState().isSpectator && this.store.getState().phase === 'WAITING_OPPONENT') {
            this.markOpponentTurnStarted(raw.timestamp);
          }
          this.emit('match-started', this.store.getState());
          break;

        case 'GAME_START_OR_STATE':
        case 'ROOM_SYNC':
          if (event.fen) {
            this.store.dispatch({
              type: 'BoardSync',
              redBottom: resolved.redBottom ?? state.redBottom,
              syncedFen: event.fen,
              turn: event.turn ?? extractTurnChar(event.fen),
              resetHistory: true,
              reason: 'SOCKET_STATE_SYNC',
              isSpectator: resolved.isSpectator,
            });
            const updated = this.store.getState();
            if (!updated.isSpectator && updated.phase === 'WAITING_OPPONENT') {
              this.markOpponentTurnStarted(raw.timestamp);
            } else {
              this.clearOpponentTurnTimer();
            }
            this.emit('board-updated', { state: updated, lastOppMove: null, wasCapture: false });
          } else {
            if (resolved.isSpectator !== undefined) {
              this.store.dispatch({ type: 'SpectatorModeChanged', isSpectator: resolved.isSpectator });
            }
            if (resolved.redBottom !== undefined && !resolved.isSpectator) {
              this.store.dispatch({ type: 'ManualSideToggle', redBottom: resolved.redBottom });
            }
          }
          break;

        case 'SEAT_WAITING_READY':
          this.clearOpponentTurnTimer();
          this.store.dispatch({ type: 'SeatWaitingReady', waiting: true });
          break;

        case 'SEAT_READY':
          this.store.dispatch({ type: 'SeatWaitingReady', waiting: false });
          break;

        case 'GAME_END': {
          this.clearOpponentTurnTimer();
          this.store.dispatch({ type: 'GameEnded' });
          const result: GameResultKind | undefined = event.gameResult;
          this.emit('game-ended', { state: this.store.getState(), result });
          break;
        }
      }
      return;
    }

    // Move event
    const uci = event.uciMove.toLowerCase();

    if (event.direction === 'OUT') {
      // Auto side confirmation: if we make the very first move from startpos, we are definitely Red
      const isStartpos = extractPlacement(state.currentFen) === extractPlacement(STARTPOS_FEN);
      if (isStartpos && (!state.sideConfirmed || !state.redBottom)) {
        this.store.dispatch({ type: 'ManualSideToggle', redBottom: true });
      }
      if (state.isSpectator) {
        this.store.dispatch({ type: 'SpectatorModeChanged', isSpectator: false });
      }
      if (!raw.injected) {
        this.store.dispatch({ type: 'ManualSelfMoveOut', uci, atMs: raw.timestamp });
      }
      this.markOpponentTurnStarted(raw.timestamp);
      this.emit('self-move', { uci, state: this.store.getState() });
      return;
    }

    // Direction == 'IN'
    if (this.store.isRecentSelfMove(uci, raw.timestamp)) {
      return;
    }

    // Auto side detection on opening move: if an IN move arrives on startpos, Red moved (opponent), so we are Black!
    const isStartpos = extractPlacement(state.currentFen) === extractPlacement(STARTPOS_FEN);
    if (isStartpos && state.moveHistory.length === 0 && !state.isSpectator && state.redBottom) {
      this.store.dispatch({ type: 'ManualSideToggle', redBottom: false });
    }

    const latest = this.store.getState();
    const curFen = latest.currentFen;
    const curTurnIsRed = extractTurnChar(curFen) === 'w';
    const wasCapture = isCaptureMove(curFen, uci);

    if (isLegalMoveStrict(curFen, uci, curTurnIsRed)) {
      const nextFen = applyMove(curFen, uci);
      if (nextFen) {
        this.clearOpponentTurnTimer();
        this.store.dispatch({ type: 'OpponentMoveIn', uciMove: uci, nextFen });
        this.emit('board-updated', {
          state: this.store.getState(),
          lastOppMove: uci,
          wasCapture,
        });
      }
    } else if (raw.isBinary && raw.base64) {
      // Auto-detect 180-degree board coordinate flip on server
      const rotated = decodeBinaryZigaFrame(
        'IN',
        Buffer.from(raw.base64, 'base64'),
        latest.redBottom,
        !this.rotated180
      );
      if (rotated && rotated.kind === 'move' && isLegalMoveStrict(curFen, rotated.uciMove, curTurnIsRed)) {
        this.rotated180 = !this.rotated180;
        const nextFen = applyMove(curFen, rotated.uciMove);
        if (nextFen) {
          this.clearOpponentTurnTimer();
          this.store.dispatch({ type: 'OpponentMoveIn', uciMove: rotated.uciMove, nextFen });
          this.emit('board-updated', {
            state: this.store.getState(),
            lastOppMove: rotated.uciMove,
            wasCapture: isCaptureMove(curFen, rotated.uciMove),
          });
        }
      }
    }
  }

  public async close(): Promise<void> {
    this.activeSocketConnected = false;
    this.clearOpponentTurnTimer();
  }
}
