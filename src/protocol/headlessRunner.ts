/**
 * HeadlessMultiSessionRunner — Ultra-low-RAM Multi-Session Headless Protocol & Engine Runner.
 *
 * - Runs N independent native WebSocket sessions concurrently without rendering any <webview>.
 * - Each session owns an isolated sessionId, MatchStore, SocketIoWebViewBridge, AutoChatGenerator,
 *   and AutoFlowController (Feature 1 & Feature 2).
 * - All sessions share a single SharedEnginePool (FIFO Pikafish queue) to minimize RAM & CPU contention.
 * - Aggregates live stability metrics: activeSessions, completedGames, totalChatsSent, totalSessionResets.
 */

import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import {
  AutoChatGenerator,
  ChatEventKind,
  ChatIntensity,
  CustomChatMilestone,
  detectCustomChatMilestoneForPly,
} from '../core/autoChatGenerator';
import { AutoFlowController, AutoFlowTimingConfig } from '../core/autoFlowController';
import { SharedEnginePool } from '../core/enginePool';
import { computeHumanChatDelayMs, computeHumanMoveDelayMs } from '../core/humanizer';
import { MatchPhase, MatchStore } from '../core/matchStore';
import { DecisionSettings } from '../core/moveDecisionEngine';
import { SearchDecision } from '../core/types';
import { applyMove, extractTurnChar, isLegalMoveStrict, isSideInCheck } from '../core/xiangqiRules';
import { SocketIoWebViewBridge } from './socketIoBridge';
import { EncodedWsPayload, GameResultKind } from './zigaProtocol';

export interface HeadlessWsLike {
  readonly readyState: number;
  binaryType?: string;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (ev: unknown) => void): void;
}

export type HeadlessWsFactory = (url: string, sessionId: string) => HeadlessWsLike;

export interface HeadlessRuntimeSettings extends DecisionSettings {
  autoMoveEnabled: boolean;
  autoChatEnabled: boolean;
  chatIntensity: ChatIntensity;
  customChatPresetsText: string;
  chatCooldownSec: number;
  autoFlowEnabled: boolean;
  autoResetSessionEnabled: boolean;
}

export type HeadlessWorkerStatus =
  | 'idle'
  | 'connecting'
  | 'running'
  | 'resetting'
  | 'stopped'
  | 'error';

export interface HeadlessSessionSummary {
  sessionId: string;
  index: number;
  status: HeadlessWorkerStatus;
  phase: MatchPhase;
  hearts: number | null;
  gamesCompleted: number;
  chatsSent: number;
  sessionResets: number;
  lastError: string | null;
}

export interface HeadlessRunnerStats {
  running: boolean;
  targetCount: number;
  activeSessions: number;
  completedGames: number;
  totalChatsSent: number;
  totalSessionResets: number;
  queueDepth: number;
  hasEndpoint: boolean;
  sessions: HeadlessSessionSummary[];
}

export interface HeadlessRunnerOptions {
  wsFactory?: HeadlessWsFactory;
  autoFlowTiming?: Partial<AutoFlowTimingConfig>;
  heartbeatIntervalMs?: number;
  reconnectDelayMs?: number;
  resetReconnectDelayMs?: number;
  moveDelayOverrideMs?: number;
  chatDelayOverrideMs?: number;
  rng?: () => number;
}

const WS_OPEN_STATE = 1;

function createSessionToken(index: number): string {
  const rand = crypto.randomBytes(3).toString('hex');
  return `S${index}-${rand}`;
}

function defaultWsFactory(url: string): HeadlessWsLike {
  const GlobalWs = (globalThis as unknown as {
    WebSocket?: new (u: string) => HeadlessWsLike;
  }).WebSocket;
  if (!GlobalWs) {
    throw new Error('WebSocket runtime unavailable');
  }
  const ws = new GlobalWs(url);
  ws.binaryType = 'arraybuffer';
  return ws;
}

class HeadlessSessionWorker {
  public sessionId: string;
  public status: HeadlessWorkerStatus = 'idle';
  public gamesCompleted = 0;
  public chatsSent = 0;
  public sessionResets = 0;
  public lastError: string | null = null;

  public readonly store: MatchStore;
  public readonly bridge: SocketIoWebViewBridge;
  public readonly autoChat: AutoChatGenerator;
  public readonly autoFlow: AutoFlowController;

  private ws: HeadlessWsLike | null = null;
  private isAnalyzing = false;
  private pendingMoveTimer: NodeJS.Timeout | null = null;
  private pendingChatTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private intentionalClose = false;
  private stopped = true;
  private prevEvalCp: number | null = null;
  private endpointUrl: string;
  private settings: HeadlessRuntimeSettings;

  constructor(
    public readonly index: number,
    endpointUrl: string,
    initialSettings: HeadlessRuntimeSettings,
    private readonly enginePool: SharedEnginePool,
    private readonly options: HeadlessRunnerOptions,
    private readonly onChanged: () => void
  ) {
    this.sessionId = createSessionToken(index);
    this.endpointUrl = endpointUrl;
    this.settings = { ...initialSettings };

    this.store = new MatchStore();
    this.bridge = new SocketIoWebViewBridge(this.store);
    this.autoChat = new AutoChatGenerator();
    this.syncChatConfig();

    this.autoFlow = new AutoFlowController({
      getState: () => this.store.getState(),
      sendPayload: (payload) => this.sendWsPayload(payload),
      onSessionReset: () => this.performSessionReset(),
      rng: this.options.rng,
      timing: this.options.autoFlowTiming,
    });
    this.autoFlow.updateSettings({
      autoFlowEnabled: this.settings.autoFlowEnabled,
      autoResetSessionEnabled: this.settings.autoResetSessionEnabled,
    });

    this.wireEvents();
  }

  public getSummary(): HeadlessSessionSummary {
    const st = this.store.getState();
    return {
      sessionId: this.sessionId,
      index: this.index,
      status: this.status,
      phase: st.phase,
      hearts: st.hearts,
      gamesCompleted: this.gamesCompleted,
      chatsSent: this.chatsSent,
      sessionResets: this.sessionResets,
      lastError: this.lastError,
    };
  }

  public updateSettings(next: HeadlessRuntimeSettings): void {
    this.settings = { ...next };
    this.syncChatConfig();
    this.autoFlow.updateSettings({
      autoFlowEnabled: next.autoFlowEnabled,
      autoResetSessionEnabled: next.autoResetSessionEnabled,
    });
  }

  public setEndpointUrl(url: string): void {
    this.endpointUrl = url;
    if (!this.stopped && !this.ws && url) {
      this.connect();
    }
  }

  public start(): void {
    this.stopped = false;
    this.intentionalClose = false;
    this.lastError = null;
    if (!this.endpointUrl) {
      this.status = 'connecting';
      this.onChanged();
      return;
    }
    this.connect();
  }

  public stop(): void {
    this.stopped = true;
    this.intentionalClose = true;
    this.clearAllTimers();
    this.autoFlow.cancelAll();
    this.enginePool.cancelSessionTasks(this.sessionId);
    this.closeSocketSafely();
    this.status = 'stopped';
    this.onChanged();
  }

  public dispose(): void {
    this.stop();
    this.autoFlow.dispose();
  }

  private syncChatConfig(): void {
    this.autoChat.setCustomPresets(this.settings.customChatPresetsText);
    this.autoChat.setCustomCooldownMs(
      this.settings.chatCooldownSec > 0 ? this.settings.chatCooldownSec * 1000 : null
    );
  }

  private wireEvents(): void {
    this.store.subscribe((st) => {
      this.autoFlow.onStateChanged(st);
      this.onChanged();
    });

    this.bridge.on('hearts-updated', (info: { hearts: number }) => {
      this.autoFlow.onHeartsUpdated(info.hearts);
      this.onChanged();
    });

    this.bridge.on('waiting-ready', (st) => {
      this.autoFlow.onStateChanged(st);
      this.onChanged();
    });

    this.bridge.on('match-started', () => {
      this.cancelPendingMove();
      this.cancelPendingChat();
      this.prevEvalCp = null;
      this.autoChat.resetForNewMatch();

      const st = this.store.getState();
      if (!st.isSpectator) {
        if (!this.autoChat.hasCustomPresets()) {
          this.scheduleBuiltInChat('OPENING');
        }
        if (this.store.canBotSearchOrMove()) {
          void this.requestMoveAnalysis(null, false);
        }
      }
      this.onChanged();
    });

    this.bridge.on(
      'board-updated',
      (info: { lastOppMove: string | null; wasCapture: boolean }) => {
        this.autoChat.onTurnChanged();
        this.maybeTriggerMilestoneChatForCurrentPly();
        if (this.store.canBotSearchOrMove()) {
          void this.requestMoveAnalysis(info.lastOppMove, info.wasCapture);
        }
      }
    );

    this.bridge.on('self-move', () => {
      this.cancelPendingMove();
      this.autoChat.onTurnChanged();
      this.maybeTriggerMilestoneChatForCurrentPly();
    });

    this.bridge.on('game-ended', (info: { result?: GameResultKind }) => {
      this.cancelPendingMove();
      this.enginePool.cancelSessionTasks(this.sessionId);
      this.gamesCompleted++;

      const st = this.store.getState();
      if (!st.isSpectator) {
        if (this.autoChat.hasCustomPresets()) {
          this.scheduleMilestoneChat('GAME_END');
        } else {
          const endEv: ChatEventKind =
            info.result === 'win'
              ? 'WIN'
              : info.result === 'loss'
              ? 'LOSS'
              : info.result === 'draw'
              ? 'DRAW'
              : this.prevEvalCp !== null && this.prevEvalCp >= 350
              ? 'WIN'
              : this.prevEvalCp !== null && this.prevEvalCp <= -350
              ? 'LOSS'
              : 'DRAW';
          this.scheduleBuiltInChat(endEv);
        }
      }
      this.onChanged();
    });
  }

  private connect(): void {
    if (this.stopped || !this.endpointUrl) return;
    this.clearReconnectTimer();
    this.closeSocketSafely();

    this.status = 'connecting';
    this.intentionalClose = false;
    this.lastError = null;
    this.onChanged();

    const factory = this.options.wsFactory ?? defaultWsFactory;
    let ws: HeadlessWsLike;
    try {
      ws = factory(this.endpointUrl, this.sessionId);
    } catch (err) {
      this.status = 'error';
      this.lastError = err instanceof Error ? err.message : String(err);
      this.onChanged();
      this.scheduleReconnect(this.options.reconnectDelayMs ?? 4000);
      return;
    }

    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws || this.stopped) return;
      this.status = 'running';
      this.lastError = null;
      this.bridge.onWebViewSocketOpen();
      this.startHeartbeat();
      this.onChanged();
    });

    ws.addEventListener('message', (ev: unknown) => {
      if (this.ws !== ws || this.stopped) return;
      const msgEv = ev as { data?: unknown };
      void this.handleIncomingRaw(msgEv?.data);
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws || this.stopped) return;
      this.lastError = 'Lỗi kết nối phiên';
      this.onChanged();
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopHeartbeat();
      this.cancelPendingMove();
      this.cancelPendingChat();
      this.enginePool.cancelSessionTasks(this.sessionId);

      if (!this.intentionalClose) {
        this.bridge.onWebViewSocketClose();
        if (!this.stopped) {
          this.status = 'connecting';
          this.onChanged();
          this.scheduleReconnect(this.options.reconnectDelayMs ?? 4000);
        }
      }
    });
  }

  private async handleIncomingRaw(data: unknown): Promise<void> {
    const ts = Date.now();
    if (typeof data === 'string') {
      this.bridge.handleWebViewFrame({
        direction: 'IN',
        url: this.endpointUrl,
        transport: data.startsWith('42') ? 'socketio' : 'websocket',
        isBinary: false,
        text: data,
        timestamp: ts,
      });
      return;
    }

    if (data instanceof ArrayBuffer) {
      this.bridge.handleWebViewFrame({
        direction: 'IN',
        url: this.endpointUrl,
        transport: 'websocket',
        isBinary: true,
        base64: Buffer.from(new Uint8Array(data)).toString('base64'),
        timestamp: ts,
      });
      return;
    }

    if (ArrayBuffer.isView(data)) {
      const u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      this.bridge.handleWebViewFrame({
        direction: 'IN',
        url: this.endpointUrl,
        transport: 'websocket',
        isBinary: true,
        base64: Buffer.from(u8).toString('base64'),
        timestamp: ts,
      });
      return;
    }

    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      try {
        const ab = await data.arrayBuffer();
        if (this.stopped) return;
        this.bridge.handleWebViewFrame({
          direction: 'IN',
          url: this.endpointUrl,
          transport: 'websocket',
          isBinary: true,
          base64: Buffer.from(new Uint8Array(ab)).toString('base64'),
          timestamp: ts,
        });
      } catch {
        // ignore unreadable blob
      }
    }
  }

  private sendWsPayload(payload: EncodedWsPayload): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN_STATE) return false;
    try {
      if (payload.isBinary && payload.base64) {
        const buf = Buffer.from(payload.base64, 'base64');
        const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        this.ws.send(u8);
        return true;
      }
      if (!payload.isBinary && payload.text !== undefined) {
        this.ws.send(payload.text);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private async requestMoveAnalysis(
    lastOppMove: string | null,
    wasCapture: boolean
  ): Promise<void> {
    if (this.stopped || this.isAnalyzing) return;
    const st = this.store.getState();
    if (!this.store.canBotSearchOrMove() || !st.socketConnected) return;

    const fenSnapshot = st.currentFen;
    const versionSnapshot = st.version;
    const turnIsRed = extractTurnChar(fenSnapshot) === 'w';
    const ply = st.moveHistory.length;

    this.isAnalyzing = true;
    this.onChanged();

    let decision: SearchDecision | null = null;
    try {
      decision = await this.enginePool.enqueueDecision(
        this.sessionId,
        this.store,
        {
          fen: fenSnapshot,
          mySideIsRed: turnIsRed,
          lastOpponentMove: lastOppMove,
          lastOpponentWasCapture: wasCapture,
        },
        this.settings
      );
    } finally {
      this.isAnalyzing = false;
      this.onChanged();
    }

    if (this.stopped || !decision) return;

    const latest = this.store.getState();
    const bestMove = decision.analysis.bestMove;
    if (
      latest.version !== versionSnapshot ||
      !this.settings.autoMoveEnabled ||
      !bestMove ||
      bestMove.length < 4 ||
      latest.isSpectator ||
      !latest.socketConnected ||
      !this.store.canBotSearchOrMove() ||
      !isLegalMoveStrict(latest.currentFen, bestMove, turnIsRed)
    ) {
      return;
    }

    const topScore = decision.analysis.pvList[0]?.score;
    const curCp = topScore
      ? topScore.isMate
        ? topScore.score > 0
          ? 10000
          : -10000
        : topScore.score
      : null;
    const evalSwing =
      topScore && !topScore.isMate && this.prevEvalCp !== null
        ? Math.abs(topScore.score - this.prevEvalCp)
        : 0;

    const waitMs =
      this.options.moveDelayOverrideMs !== undefined
        ? this.options.moveDelayOverrideMs
        : computeHumanMoveDelayMs({
            fen: fenSnapshot,
            moveUci: bestMove,
            ply,
            sourceTag: decision.sourceTag,
            searchElapsedMs: decision.elapsedMs,
            isCheck: isSideInCheck(fenSnapshot, turnIsRed),
            isMate: Boolean(topScore?.isMate),
            evalSwingCp: evalSwing,
            rng: this.options.rng,
          }).remainingWaitMs;

    this.cancelPendingMove();
    this.pendingMoveTimer = setTimeout(() => {
      this.pendingMoveTimer = null;
      if (this.stopped) return;
      const nowState = this.store.getState();
      if (
        !this.settings.autoMoveEnabled ||
        nowState.isSpectator ||
        !nowState.socketConnected ||
        nowState.version !== versionSnapshot ||
        !this.store.canBotSearchOrMove()
      ) {
        return;
      }

      const packet = this.bridge.buildMovePayload(bestMove);
      if (packet && this.sendWsPayload(packet)) {
        const nextFen = applyMove(nowState.currentFen, bestMove);
        this.store.dispatch({
          type: 'SelfMoveOptimisticCommit',
          uci: bestMove,
          nextFen,
        });
        this.bridge.markOpponentTurnStarted(Date.now());
        this.autoChat.onTurnChanged();
        if (curCp !== null) this.prevEvalCp = curCp;
        this.maybeTriggerMilestoneChatForCurrentPly();
      }
    }, waitMs);
  }

  private maybeTriggerMilestoneChatForCurrentPly(): void {
    if (!this.settings.autoChatEnabled || !this.autoChat.hasCustomPresets()) return;
    const st = this.store.getState();
    if (!st.matchActive || st.isSpectator || !st.socketConnected) return;
    const milestone = detectCustomChatMilestoneForPly(st.moveHistory.length);
    if (milestone) {
      this.scheduleMilestoneChat(milestone);
    }
  }

  private scheduleMilestoneChat(milestone: CustomChatMilestone): void {
    if (!this.settings.autoChatEnabled || this.stopped) return;
    const st = this.store.getState();
    if (st.isSpectator || !st.socketConnected) return;

    const text = this.autoChat.maybeGenerateForMilestone(milestone, this.settings.chatIntensity, {
      rng: this.options.rng,
    });
    if (!text) return;
    this.enqueueChatDelivery(text);
  }

  private scheduleBuiltInChat(event: ChatEventKind): void {
    if (!this.settings.autoChatEnabled || this.stopped) return;
    const st = this.store.getState();
    if (st.isSpectator || !st.socketConnected) return;

    const text = this.autoChat.maybeGenerate(event, this.settings.chatIntensity, {
      rng: this.options.rng,
    });
    if (!text) return;
    this.enqueueChatDelivery(text);
  }

  private enqueueChatDelivery(text: string): void {
    const delayMs =
      this.options.chatDelayOverrideMs !== undefined
        ? this.options.chatDelayOverrideMs
        : computeHumanChatDelayMs(text, this.options.rng);

    this.cancelPendingChat();
    this.pendingChatTimer = setTimeout(() => {
      this.pendingChatTimer = null;
      if (this.stopped || !this.settings.autoChatEnabled) return;
      const latest = this.store.getState();
      if (latest.isSpectator || !latest.socketConnected) return;
      const packet = this.bridge.buildChatPayload(text);
      if (packet && this.sendWsPayload(packet)) {
        this.chatsSent++;
        this.onChanged();
      }
    }, delayMs);
  }

  private async performSessionReset(): Promise<void> {
    if (this.stopped) return;
    this.status = 'resetting';
    this.intentionalClose = true;
    this.clearAllTimers();
    this.enginePool.cancelSessionTasks(this.sessionId);
    this.closeSocketSafely();

    // Rotate guest session ID & wipe temporary session state
    this.sessionId = createSessionToken(this.index);
    this.sessionResets++;
    this.prevEvalCp = null;
    this.autoChat.resetForNewMatch();
    this.bridge.resetSession();
    this.onChanged();

    const reconnectDelay = this.options.resetReconnectDelayMs ?? 1800;
    this.scheduleReconnect(reconnectDelay);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const interval = this.options.heartbeatIntervalMs ?? 20_000;
    if (interval <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || !this.ws || this.ws.readyState !== WS_OPEN_STATE) return;
      this.sendWsPayload(this.bridge.buildHeartbeatPayload());
    }, interval);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(delayMs: number): void {
    this.clearReconnectTimer();
    if (this.stopped || !this.endpointUrl) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) {
        this.connect();
      }
    }, Math.max(10, delayMs));
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private cancelPendingMove(): void {
    if (this.pendingMoveTimer) {
      clearTimeout(this.pendingMoveTimer);
      this.pendingMoveTimer = null;
    }
  }

  private cancelPendingChat(): void {
    if (this.pendingChatTimer) {
      clearTimeout(this.pendingChatTimer);
      this.pendingChatTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.cancelPendingMove();
    this.cancelPendingChat();
    this.stopHeartbeat();
    this.clearReconnectTimer();
  }

  private closeSocketSafely(): void {
    const sock = this.ws;
    this.ws = null;
    if (!sock) return;
    try {
      sock.close();
    } catch {
      // ignore close errors
    }
  }
}

export class HeadlessMultiSessionRunner extends EventEmitter {
  private readonly workers: HeadlessSessionWorker[] = [];
  private running = false;
  private targetCount = 2;
  private endpointUrl = '';
  private settings: HeadlessRuntimeSettings;

  // Cumulative stats preserved across restarts during app session
  private archivedGames = 0;
  private archivedChats = 0;
  private archivedResets = 0;

  constructor(
    private readonly enginePool: SharedEnginePool,
    initialSettings: HeadlessRuntimeSettings,
    private readonly options: HeadlessRunnerOptions = {}
  ) {
    super();
    this.settings = { ...initialSettings };
  }

  public setEndpointUrl(url: string): void {
    const trimmed = url.trim();
    if (!trimmed) return;
    this.endpointUrl = trimmed;
    for (const w of this.workers) {
      w.setEndpointUrl(trimmed);
    }
    this.emitStats();
  }

  public getEndpointUrl(): string {
    return this.endpointUrl;
  }

  public updateSettings(next: HeadlessRuntimeSettings): void {
    this.settings = { ...next };
    for (const w of this.workers) {
      w.updateSettings(next);
    }
  }

  public isRunning(): boolean {
    return this.running;
  }

  public start(count: number): HeadlessRunnerStats {
    const clamped = Math.max(1, Math.min(20, Math.floor(count) || 1));
    this.stop();

    this.targetCount = clamped;
    this.running = true;

    for (let i = 1; i <= clamped; i++) {
      const worker = new HeadlessSessionWorker(
        i,
        this.endpointUrl,
        this.settings,
        this.enginePool,
        this.options,
        () => this.emitStats()
      );
      this.workers.push(worker);
      worker.start();
    }

    const stats = this.getStats();
    this.emit('stats', stats);
    return stats;
  }

  public stop(): HeadlessRunnerStats {
    for (const w of this.workers) {
      this.archivedGames += w.gamesCompleted;
      this.archivedChats += w.chatsSent;
      this.archivedResets += w.sessionResets;
      w.dispose();
    }
    this.workers.length = 0;
    this.running = false;
    const stats = this.getStats();
    this.emit('stats', stats);
    return stats;
  }

  public getStats(): HeadlessRunnerStats {
    let activeSessions = 0;
    let liveGames = 0;
    let liveChats = 0;
    let liveResets = 0;

    const sessions = this.workers.map((w) => {
      const s = w.getSummary();
      if (s.status === 'running' || s.status === 'connecting' || s.status === 'resetting') {
        activeSessions++;
      }
      liveGames += s.gamesCompleted;
      liveChats += s.chatsSent;
      liveResets += s.sessionResets;
      return s;
    });

    return {
      running: this.running,
      targetCount: this.targetCount,
      activeSessions,
      completedGames: this.archivedGames + liveGames,
      totalChatsSent: this.archivedChats + liveChats,
      totalSessionResets: this.archivedResets + liveResets,
      queueDepth: this.enginePool.getQueueDepth(),
      hasEndpoint: this.endpointUrl.length > 0,
      sessions,
    };
  }

  private emitStats(): void {
    this.emit('stats', this.getStats());
  }
}
