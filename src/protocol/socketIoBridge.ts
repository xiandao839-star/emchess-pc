/**
 * SocketIoBridge — PC WebView Socket.IO / WebSocket bridge (NO VPN!).
 *
 * Receives real-time Socket.IO & WebSocket frames intercepted directly inside
 * the Electron WebView preload script AND optionally hosts/connects a standard
 * Socket.IO server/client (`socket.io` / `socket.io-client`) on localhost so
 * external scripts or custom web clients can also exchange board/move events.
 */

import { EventEmitter } from 'events';
import * as http from 'http';
import { Server as SocketIoServer } from 'socket.io';
import { io as createSocketIoClient, Socket as ClientSocket } from 'socket.io-client';
import { MatchStore } from '../core/matchStore';
import { applyMove, extractTurnChar, isCaptureMove, isLegalMoveStrict } from '../core/xiangqiRules';
import {
  decodeBinaryZigaFrame,
  decodeSocketIoTextFrame,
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
}

export interface DecodedFrameLog {
  timestamp: number;
  direction: 'IN' | 'OUT';
  transport: string;
  summary: string;
  url: string;
}

export class SocketIoWebViewBridge extends EventEmitter {
  private localServer: http.Server | null = null;
  private ioServer: SocketIoServer | null = null;
  private clientSocket: ClientSocket | null = null;
  private rotated180 = false;
  private activeWebViewSocketUrl = '';

  constructor(private readonly store: MatchStore) {
    super();
  }

  public setRotated180(rotated: boolean): void {
    this.rotated180 = rotated;
  }

  public getActiveUrl(): string {
    return this.activeWebViewSocketUrl;
  }

  /**
   * Starts an optional local Socket.IO hub (default port 18091) so external
   * clients or companion views can push/subscribe to live EM Chess events.
   */
  public startLocalSocketIoHub(port = 18091): Promise<number> {
    return new Promise((resolve) => {
      if (this.ioServer) {
        resolve(port);
        return;
      }
      const server = http.createServer();
      const io = new SocketIoServer(server, {
        cors: { origin: '*' },
      });

      io.on('connection', (socket) => {
        this.emit('log', `[Socket.IO Hub] Client connected: ${socket.id}`);
        this.store.dispatch({ type: 'ConnectionChanged', socketConnected: true, reconnecting: false });

        socket.onAny((eventName: string, payload: unknown) => {
          const text = `42${JSON.stringify([eventName, payload])}`;
          this.handleWebViewFrame({
            direction: 'IN',
            url: `socketio://hub/${socket.id}`,
            transport: 'socketio',
            isBinary: false,
            text,
            timestamp: Date.now(),
          });
        });

        socket.on('disconnect', () => {
          this.emit('log', `[Socket.IO Hub] Client disconnected: ${socket.id}`);
        });
      });

      server.on('error', (err) => {
        this.emit('log', `[Socket.IO Hub] Port ${port} unavailable (${err.message}), skipping hub`);
        resolve(0);
      });

      server.listen(port, '127.0.0.1', () => {
        this.localServer = server;
        this.ioServer = io;
        this.emit('log', `[Socket.IO Hub] Listening on http://127.0.0.1:${port}`);
        resolve(port);
      });
    });
  }

  /**
   * Connects directly as a Socket.IO client to a user-provided Socket.IO URL (optional).
   */
  public connectExternalSocketIo(url: string): void {
    this.disconnectExternalSocketIo();
    const sock = createSocketIoClient(url, {
      transports: ['websocket', 'polling'],
      reconnection: true,
    });
    this.clientSocket = sock;

    sock.on('connect', () => {
      this.activeWebViewSocketUrl = url;
      this.store.dispatch({ type: 'ConnectionChanged', socketConnected: true, reconnecting: false });
      this.emit('log', `[Socket.IO Client] Connected to ${url}`);
    });

    sock.on('disconnect', (reason) => {
      this.store.dispatch({
        type: 'ConnectionChanged',
        socketConnected: false,
        reconnecting: this.store.getState().matchActive,
      });
      this.emit('log', `[Socket.IO Client] Disconnected (${reason})`);
    });

    sock.onAny((eventName: string, payload: unknown) => {
      const text = `42${JSON.stringify([eventName, payload])}`;
      this.handleWebViewFrame({
        direction: 'IN',
        url,
        transport: 'socketio',
        isBinary: false,
        text,
        timestamp: Date.now(),
      });
    });
  }

  public disconnectExternalSocketIo(): void {
    if (this.clientSocket) {
      this.clientSocket.disconnect();
      this.clientSocket = null;
    }
  }

  public broadcastAnalysis(payload: unknown): void {
    this.ioServer?.emit('emchess:analysis', payload);
  }

  public onWebViewSocketOpen(url: string): void {
    this.activeWebViewSocketUrl = url;
    this.store.dispatch({ type: 'ConnectionChanged', socketConnected: true, reconnecting: false });
    this.emit('log', `[WebView Socket] Connected: ${url}`);
  }

  public onWebViewSocketClose(url: string): void {
    if (this.activeWebViewSocketUrl === url) {
      this.activeWebViewSocketUrl = '';
    }
    const active = this.store.getState().matchActive;
    this.store.dispatch({
      type: 'ConnectionChanged',
      socketConnected: false,
      reconnecting: active,
    });
    this.emit('log', `[WebView Socket] Closed: ${url}`);
  }

  /**
   * Entry point for every WebSocket / Socket.IO frame captured inside the Electron WebView.
   */
  public handleWebViewFrame(msg: WebViewFrameMessage): ZigaEvent | null {
    const state = this.store.getState();
    if (!state.socketConnected) {
      this.activeWebViewSocketUrl = msg.url;
      this.store.dispatch({ type: 'ConnectionChanged', socketConnected: true, reconnecting: false });
    }

    let event: ZigaEvent | null = null;
    if (msg.isBinary && msg.base64) {
      const bytes = Buffer.from(msg.base64, 'base64');
      event = decodeBinaryZigaFrame(msg.direction, bytes, state.redBottom, this.rotated180);
    } else if (!msg.isBinary && msg.text) {
      event = decodeSocketIoTextFrame(msg.direction, msg.text, state.redBottom, this.rotated180);
    }

    if (!event) return null;

    this.applyEventToStore(event, msg);
    return event;
  }

  private applyEventToStore(event: ZigaEvent, raw: WebViewFrameMessage): void {
    const state = this.store.getState();

    if (event.kind === 'signal') {
      if (event.signalType === 'HEARTBEAT') return;

      const logItem: DecodedFrameLog = {
        timestamp: raw.timestamp,
        direction: event.direction,
        transport: raw.transport,
        summary: `SIGNAL ${event.signalType}${event.fen ? ' (FEN)' : ''}`,
        url: raw.url,
      };
      this.emit('frame', logItem);

      switch (event.signalType) {
        case 'MATCH_STARTED':
        case 'NEW_MATCH':
          this.store.dispatch({
            type: 'MatchStarted',
            incrementMatchCount: true,
            redBottom: event.redBottom,
          });
          if (event.fen) {
            this.store.dispatch({
              type: 'BoardSync',
              redBottom: event.redBottom ?? this.store.getState().redBottom,
              syncedFen: event.fen,
              turn: event.turn ?? extractTurnChar(event.fen),
              resetHistory: true,
              reason: 'MATCH_START_FEN',
            });
          }
          this.emit('match-started', this.store.getState());
          break;

        case 'GAME_START_OR_STATE':
          if (event.fen) {
            this.store.dispatch({
              type: 'BoardSync',
              redBottom: event.redBottom ?? state.redBottom,
              syncedFen: event.fen,
              turn: event.turn ?? extractTurnChar(event.fen),
              resetHistory: true,
              reason: 'SOCKET_STATE_SYNC',
            });
            this.emit('board-updated', { state: this.store.getState(), lastOppMove: null, wasCapture: false });
          }
          break;

        case 'SEAT_WAITING_READY':
          this.store.dispatch({ type: 'SeatWaitingReady', waiting: true });
          break;

        case 'SEAT_READY':
          this.store.dispatch({ type: 'SeatWaitingReady', waiting: false });
          break;

        case 'GAME_END':
          this.store.dispatch({ type: 'GameEnded' });
          this.emit('game-ended', this.store.getState());
          break;
      }
      return;
    }

    // Move event
    const uci = event.uciMove.toLowerCase();
    const logItem: DecodedFrameLog = {
      timestamp: raw.timestamp,
      direction: event.direction,
      transport: raw.transport,
      summary: `MOVE ${uci}${event.remainSeconds >= 0 ? ` (${event.remainSeconds}s)` : ''}`,
      url: raw.url,
    };
    this.emit('frame', logItem);

    if (event.direction === 'OUT') {
      this.store.dispatch({ type: 'ManualSelfMoveOut', uci, atMs: raw.timestamp });
      this.emit('self-move', { uci, state: this.store.getState() });
      return;
    }

    // Direction == 'IN'
    if (this.store.isRecentSelfMove(uci, raw.timestamp)) {
      // Echo of our own move — ignore duplicate application
      return;
    }

    const curFen = state.currentFen;
    const curTurnIsRed = extractTurnChar(curFen) === 'w';
    const wasCapture = isCaptureMove(curFen, uci);

    if (isLegalMoveStrict(curFen, uci, curTurnIsRed)) {
      const nextFen = applyMove(curFen, uci);
      if (nextFen) {
        this.store.dispatch({ type: 'OpponentMoveIn', uciMove: uci, nextFen });
        this.emit('board-updated', {
          state: this.store.getState(),
          lastOppMove: uci,
          wasCapture,
        });
      }
    } else {
      // Try 180-degree rotated coordinates if board orientation was flipped on server
      const rotated = decodeBinaryZigaFrame(
        'IN',
        Buffer.from(raw.base64 ?? '', 'base64'),
        state.redBottom,
        !this.rotated180
      );
      if (rotated && rotated.kind === 'move' && isLegalMoveStrict(curFen, rotated.uciMove, curTurnIsRed)) {
        this.rotated180 = !this.rotated180;
        const nextFen = applyMove(curFen, rotated.uciMove);
        if (nextFen) {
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
    this.disconnectExternalSocketIo();
    if (this.ioServer) {
      await this.ioServer.close();
      this.ioServer = null;
    }
    if (this.localServer) {
      this.localServer.close();
      this.localServer = null;
    }
  }
}
