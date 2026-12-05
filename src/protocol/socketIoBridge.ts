/**
 * SocketIoBridge — 100% Native WebSocket Bridge (NO VPN, NO DOM move clicks).
 *
 * - Captures IN/OUT WebSocket frames from WebView preload hook.
 * - Automatically tracks ZigaSessionContext (roomId, tableId, 4-byte binaryRoomHeader,
 *   myUserId, myUsername, transportMode) from login/profile/room/start frames.
 * - Auto-detects Red/Black side & Spectator mode by matching logged-in identity against seats.
 * - Directly encodes Move 1 outgoing Ziga packets without requiring a prior "bait" move.
 * - Emits live packet diagnostics for the Hidden Debug Panel when enabled.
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
  createEmptySessionContext,
  decodeBinaryZigaFrame,
  decodeSocketIoTextFrame,
  encodeAutoFlowEnterLobbyPacket,
  encodeAutoFlowQuickJoinPacket,
  encodeAutoFlowReadyPacket,
  EncodedWsPayload,
  encodeHeartbeatPacket,
  encodeOutgoingChatPacket,
  encodeOutgoingMovePacket,
  GameResultKind,
  toHexCompact,
  ZigaEvent,
  ZigaSessionContext,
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

export interface DebugFrameRecord {
  timestamp: number;
  direction: 'IN' | 'OUT';
  isBinary: boolean;
  size: number;
  preview: string;
  decoded: string;
}

export class SocketIoWebViewBridge extends EventEmitter {
  private rotated180 = false;
  private activeSocketConnected = false;
  private moveTemplate: CapturedMoveTemplate | null = null;
  private chatTemplate: CapturedChatTemplate | null = null;
  private session: ZigaSessionContext = createEmptySessionContext();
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

  public getSessionContext(): Readonly<ZigaSessionContext> {
    return this.session;
  }

  public getDebugSnapshot() {
    const st = this.store.getState();
    return {
      roomId: this.session.roomId !== null ? String(this.session.roomId) : '--',
      tableId: this.session.tableId !== null ? String(this.session.tableId) : '--',
      myUserId: this.session.myUserId ?? '--',
      myUsername: this.session.myUsername ?? '--',
      mySide: st.isSpectator ? 'SPECTATOR' : st.redBottom ? 'RED (w)' : 'BLACK (b)',
      turn: extractTurnChar(st.currentFen),
      phase: st.phase,
      transportMode: this.session.transportMode,
      hasRoomHeader: this.session.binaryRoomHeader !== null,
      hasMoveTemplate: this.moveTemplate !== null,
      hearts: st.hearts,
    };
  }

  /**
   * Accepts passive identity hint read from page storage (when session cookie/token
   * logged in before WebSocket opened).
   */
  public setPageUserIdentity(userId?: string | null, username?: string | null): void {
    if (userId && userId.trim()) this.session.myUserId = userId.trim();
    if (username && username.trim()) this.session.myUsername = username.trim();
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
   * Resets all transient session/guest context and store state for a clean session refresh.
   */
  public resetSession(): void {
    this.activeSocketConnected = false;
    this.moveTemplate = null;
    this.chatTemplate = null;
    this.session = createEmptySessionContext();
    this.clearOpponentTurnTimer();
    this.store.dispatch({ type: 'SessionReset' });
  }

  /**
   * Builds a live WebSocket move packet immediately (Move 1 included, zero bait move)
   * using captured template or direct Ziga binary/text wire encoding + live roomId/header.
   */
  public buildMovePayload(uciMove: string): EncodedWsPayload | null {
    const state = this.store.getState();
    return encodeOutgoingMovePacket(
      uciMove,
      state.redBottom,
      this.rotated180,
      this.moveTemplate,
      this.session
    );
  }

  /**
   * Builds a live WebSocket chat packet using captured template or direct Ziga wire format.
   */
  public buildChatPayload(messageText: string): EncodedWsPayload | null {
    return encodeOutgoingChatPacket(messageText, this.chatTemplate, this.session);
  }

  public buildAutoFlowEnterLobbyPayload(): EncodedWsPayload {
    return encodeAutoFlowEnterLobbyPacket();
  }

  public buildAutoFlowQuickJoinPayload(): EncodedWsPayload {
    return encodeAutoFlowQuickJoinPacket();
  }

  public buildAutoFlowReadyPayload(): EncodedWsPayload {
    return encodeAutoFlowReadyPacket();
  }

  public buildHeartbeatPayload(): EncodedWsPayload {
    return encodeHeartbeatPacket();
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
    let rawSize = 0;
    let preview = '';
    let rawBinaryCmdHex = '';

    if (msg.isBinary && msg.base64) {
      const bytes = Buffer.from(msg.base64, 'base64');
      rawSize = bytes.length;
      preview = toHexCompact(bytes, 96);
      this.session.transportMode = 'binary';
      if (bytes.length > 0) {
        const cmdOff =
          bytes.length >= 3 && ((bytes[0] << 8) | bytes[1]) === bytes.length - 2 ? 2 : 0;
        rawBinaryCmdHex = `0x${bytes[cmdOff].toString(16).toUpperCase().padStart(2, '0')}`;
      }

      if (msg.direction === 'OUT' && !msg.injected) {
        const mvTpl = captureBinaryMoveTemplate(bytes);
        if (mvTpl) this.moveTemplate = mvTpl;
        const chatTpl = captureBinaryChatTemplate(bytes);
        if (chatTpl) this.chatTemplate = chatTpl;
      }
      event = decodeBinaryZigaFrame(msg.direction, bytes, state.redBottom, this.rotated180);
    } else if (!msg.isBinary && msg.text) {
      rawSize = msg.text.length;
      preview = msg.text.length > 400 ? msg.text.slice(0, 400) + '…' : msg.text;
      const sioPrefixMatch = msg.text.trim().match(/^(42(?:\/[^,\[]+,)?)/);
      if (sioPrefixMatch) {
        this.session.transportMode = 'socketio';
        this.session.socketioPrefix = sioPrefixMatch[1];
      } else if (msg.text.trim().startsWith('{')) {
        this.session.transportMode = 'json';
      }

      if (msg.direction === 'OUT' && !msg.injected) {
        const mvTpl = captureTextMoveTemplate(msg.text);
        if (mvTpl) this.moveTemplate = mvTpl;
        const chatTpl = captureTextChatTemplate(msg.text);
        if (chatTpl) this.chatTemplate = chatTpl;
      }
      event = decodeSocketIoTextFrame(msg.direction, msg.text, state.redBottom, this.rotated180);
    }

    if (event) {
      this.updateSessionFromEvent(event);
      this.applyEventToStore(event, msg);
    }

    // Emit raw diagnostic record for Always-On Black-Box Ring Buffer (skip heartbeats)
    const isHeartbeat = event?.kind === 'signal' && event.signalType === 'HEARTBEAT';
    if (!isHeartbeat && rawSize > 0) {
      const decodedSummary = !event
        ? `RAW${rawBinaryCmdHex ? ` cmd=${rawBinaryCmdHex}` : ''}`
        : event.kind === 'move'
        ? `MOVE ${event.uciMove}${event.remainSeconds >= 0 ? ` (${event.remainSeconds}s)` : ''}`
        : `SIG ${event.signalType} cmd=0x${event.commandByte.toString(16).toUpperCase()}${
            event.roomId !== undefined ? ` room=${event.roomId}` : ''
          }${event.hearts !== undefined ? ` hearts=${event.hearts}` : ''}${
            event.redBottom !== undefined ? ` side=${event.redBottom ? 'RED' : 'BLACK'}` : ''
          }${event.isSpectator ? ' SPECTATOR' : ''}`;
      const dbg: DebugFrameRecord = {
        timestamp: msg.timestamp,
        direction: msg.direction,
        isBinary: msg.isBinary,
        size: rawSize,
        preview,
        decoded: decodedSummary,
      };
      this.emit('debug-frame', dbg);
    }

    return event;
  }

  private updateSessionFromEvent(event: ZigaEvent): void {
    if (event.seqId !== undefined && event.seqId > this.session.seqId) {
      this.session.seqId = event.seqId;
    }
    if (event.kind === 'move') {
      if (event.binaryHeader) this.session.binaryRoomHeader = event.binaryHeader;
      if (event.roomId !== undefined) this.session.roomId = event.roomId;
      return;
    }

    if (event.binaryHeader) this.session.binaryRoomHeader = event.binaryHeader;
    if (event.roomId !== undefined) this.session.roomId = event.roomId;
    if (event.tableId !== undefined) this.session.tableId = event.tableId;
    if (event.sessionId !== undefined) this.session.sessionId = event.sessionId;
    if (event.myUserId) this.session.myUserId = event.myUserId;
    if (event.myUsername) this.session.myUsername = event.myUsername;
    if (event.hearts !== undefined) this.session.hearts = event.hearts;
  }

  private resolveAutoSideFromSignal(sig: Extract<ZigaEvent, { kind: 'signal' }>): {
    redBottom?: boolean;
    isSpectator?: boolean;
  } {
    let redBottom = sig.redBottom;
    let isSpectator = sig.isSpectator;

    const uid = sig.myUserId ?? this.session.myUserId;
    const uname = (sig.myUsername ?? this.session.myUsername)?.toLowerCase();

    const matchesMe = (targetId?: string, targetName?: string): boolean => {
      if (uid && targetId && uid === targetId) return true;
      if (uname && targetName && uname === targetName.toLowerCase()) return true;
      return false;
    };

    // 1. Direct Red / Black ID or username comparison
    if (redBottom === undefined && (uid || uname)) {
      const isRed = matchesMe(sig.redUserId, sig.redUsername);
      const isBlack = matchesMe(sig.blackUserId, sig.blackUsername);
      if (isRed) {
        redBottom = true;
        isSpectator = false;
      } else if (isBlack) {
        redBottom = false;
        isSpectator = false;
      } else if ((sig.redUserId || sig.redUsername) && (sig.blackUserId || sig.blackUsername)) {
        isSpectator = true;
      }
    }

    // 2. Match against seats/players array
    if (redBottom === undefined && sig.seats && sig.seats.length > 0 && (uid || uname)) {
      let foundSeat = false;
      for (const seat of sig.seats) {
        if (matchesMe(seat.userId, seat.username)) {
          foundSeat = true;
          if (seat.isRed !== undefined) {
            redBottom = seat.isRed;
          } else if (seat.seatIndex === 0 || seat.seatIndex === 1) {
            redBottom = seat.seatIndex === 0;
          }
          isSpectator = false;
          break;
        }
      }
      if (!foundSeat && sig.seats.length >= 2 && isSpectator === undefined) {
        isSpectator = true;
      }
    }

    return { redBottom, isSpectator };
  }

  private applyEventToStore(event: ZigaEvent, raw: WebViewFrameMessage): void {
    const state = this.store.getState();

    if (event.kind === 'signal') {
      if (event.signalType === 'HEARTBEAT' || event.signalType === 'MATCH_INIT_SYNC') {
        // 0xA8 heartbeat & 0x8A post-start sync must NEVER disrupt active match state
        return;
      }

      if (event.hearts !== undefined) {
        this.store.dispatch({ type: 'HeartsUpdated', hearts: event.hearts });
        this.emit('hearts-updated', {
          hearts: event.hearts,
          commandByte: event.commandByte,
          state: this.store.getState(),
        });
      }

      const resolved = this.resolveAutoSideFromSignal(event);

      switch (event.signalType) {
        case 'USER_INFO':
        case 'ACCOUNT_INFO':
          if (resolved.isSpectator !== undefined) {
            this.store.dispatch({ type: 'SpectatorModeChanged', isSpectator: resolved.isSpectator });
          }
          if (resolved.redBottom !== undefined && !resolved.isSpectator) {
            this.store.dispatch({ type: 'ManualSideToggle', redBottom: resolved.redBottom });
          }
          break;

        case 'OPPONENT_JOINED':
          // 0xC6: Opponent entered the table — do NOT start match or trigger early move search
          if (resolved.isSpectator !== undefined) {
            this.store.dispatch({ type: 'SpectatorModeChanged', isSpectator: resolved.isSpectator });
          }
          break;

        case 'MATCH_READY':
          // 0x2C byte8=0: Both seats ready; actual match start + side arrives on 0x1A
          this.store.dispatch({ type: 'SeatWaitingReady', waiting: false });
          break;

        case 'MATCH_STARTED':
        case 'NEW_MATCH': {
          this.clearOpponentTurnTimer();
          // Always cleanly reset board to startpos (or synced FEN) and lock exact side from 0x1A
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
          const afterStart = this.store.getState();
          if (!afterStart.isSpectator && afterStart.phase === 'WAITING_OPPONENT') {
            this.markOpponentTurnStarted(raw.timestamp);
          }
          this.emit('match-started', afterStart);
          break;
        }

        case 'GAME_START_OR_STATE': {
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
          } else if (state.matchActive && state.moveHistory.length >= 1) {
            // Binary 0x24 received after moves have been played -> game ended
            this.clearOpponentTurnTimer();
            this.store.dispatch({ type: 'GameEnded' });
            this.emit('game-ended', { state: this.store.getState(), result: event.gameResult });
          } else {
            if (resolved.isSpectator !== undefined) {
              this.store.dispatch({ type: 'SpectatorModeChanged', isSpectator: resolved.isSpectator });
            }
            if (resolved.redBottom !== undefined && !resolved.isSpectator) {
              this.store.dispatch({ type: 'ManualSideToggle', redBottom: resolved.redBottom });
            }
          }
          break;
        }

        case 'ROOM_SYNC':
          if (event.fen) {
            this.store.dispatch({
              type: 'BoardSync',
              redBottom: resolved.redBottom ?? state.redBottom,
              syncedFen: event.fen,
              turn: event.turn ?? extractTurnChar(event.fen),
              resetHistory: true,
              reason: 'ROOM_SYNC_FEN',
              isSpectator: resolved.isSpectator,
            });
            this.emit('board-updated', { state: this.store.getState(), lastOppMove: null, wasCapture: false });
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
          if (state.matchActive && state.moveHistory.length >= 1) {
            this.store.dispatch({ type: 'GameEnded' });
            this.emit('game-ended', { state: this.store.getState(), result: event.gameResult });
          }
          this.store.dispatch({ type: 'SeatWaitingReady', waiting: true });
          this.emit('waiting-ready', this.store.getState());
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
      // If we are in lobby / post-game and send a move from startpos, auto-start fresh game as Red
      if (!state.matchActive && isLegalMoveStrict(STARTPOS_FEN, uci, true)) {
        this.store.dispatch({ type: 'MatchStarted', incrementMatchCount: true, redBottom: true, isSpectator: false });
      }
      const curState = this.store.getState();
      const isStartpos = extractPlacement(curState.currentFen) === extractPlacement(STARTPOS_FEN);
      if (isStartpos && (!curState.sideConfirmed || !curState.redBottom)) {
        this.store.dispatch({ type: 'ManualSideToggle', redBottom: true });
      }
      if (curState.isSpectator) {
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

    // If previous match ended (stuck on old FEN / IN_LOBBY) and a legal startpos opening move arrives,
    // immediately reset to a fresh match as Black!
    if (!state.matchActive && isLegalMoveStrict(STARTPOS_FEN, uci, true)) {
      this.store.dispatch({
        type: 'MatchStarted',
        incrementMatchCount: true,
        redBottom: false,
        isSpectator: false,
      });
    }

    const latestPre = this.store.getState();
    const isStartpos = extractPlacement(latestPre.currentFen) === extractPlacement(STARTPOS_FEN);
    if (isStartpos && latestPre.moveHistory.length === 0 && !latestPre.isSpectator && latestPre.redBottom) {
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
      // Auto-detect 180-degree coordinate flip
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
