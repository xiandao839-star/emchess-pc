/**
 * AutoFlowController — Automated Match-Loop & Zero-Heart Session Reset state machine.
 *
 * Shared identically by both the Main WebView session and Headless Multi-Session workers:
 *  - IN_LOBBY: sequentially sends cmd=0x45 (00 06 45 00 00 00 00 13) then cmd=0x3B (00 05 3B 00 00 00 00).
 *  - WAITING_READY (cmd=0x2C): waits 1.5s–2.5s then sends cmd=0x2B (00 06 2B 00 00 00 00 01).
 *  - Hearts == 0 + autoResetSessionEnabled: triggers session reset (disconnect, clear temp guest session, reconnect).
 */

import { MatchBoardState } from './matchStore';
import {
  encodeAutoFlowEnterLobbyPacket,
  encodeAutoFlowQuickJoinPacket,
  encodeAutoFlowReadyPacket,
  EncodedWsPayload,
} from '../protocol/zigaProtocol';

export interface AutoFlowSettings {
  autoFlowEnabled: boolean;
  autoResetSessionEnabled: boolean;
}

export interface AutoFlowTimingConfig {
  lobbyInitialDelayMinMs: number;
  lobbyInitialDelayMaxMs: number;
  lobbyBetweenStepMinMs: number;
  lobbyBetweenStepMaxMs: number;
  lobbyRetryIntervalMs: number;
  readyDelayMinMs: number;
  readyDelayMaxMs: number;
  sessionResetDelayMinMs: number;
  sessionResetDelayMaxMs: number;
  sessionResetCooldownMs: number;
}

export const DEFAULT_AUTO_FLOW_TIMING: Readonly<AutoFlowTimingConfig> = {
  lobbyInitialDelayMinMs: 1100,
  lobbyInitialDelayMaxMs: 2000,
  lobbyBetweenStepMinMs: 650,
  lobbyBetweenStepMaxMs: 1200,
  lobbyRetryIntervalMs: 14000,
  readyDelayMinMs: 1500,
  readyDelayMaxMs: 2500,
  sessionResetDelayMinMs: 900,
  sessionResetDelayMaxMs: 1600,
  sessionResetCooldownMs: 15000,
};

export interface AutoFlowCallbacks {
  getState: () => MatchBoardState;
  sendPayload: (payload: EncodedWsPayload) => boolean;
  onSessionReset: () => Promise<void> | void;
  onLog?: (event: string) => void;
  rng?: () => number;
  timing?: Partial<AutoFlowTimingConfig>;
}

export function computeReadyDelayMs(
  rng: () => number = Math.random,
  minMs = DEFAULT_AUTO_FLOW_TIMING.readyDelayMinMs,
  maxMs = DEFAULT_AUTO_FLOW_TIMING.readyDelayMaxMs
): number {
  const span = Math.max(0, maxMs - minMs);
  return Math.round(minMs + Math.min(1, Math.max(0, rng())) * span);
}

function randomBetween(minMs: number, maxMs: number, rng: () => number): number {
  const span = Math.max(0, maxMs - minMs);
  return Math.round(minMs + Math.min(1, Math.max(0, rng())) * span);
}

export class AutoFlowController {
  private settings: AutoFlowSettings = {
    autoFlowEnabled: false,
    autoResetSessionEnabled: false,
  };
  private readonly timing: AutoFlowTimingConfig;
  private readonly rng: () => number;

  private lobbyStep1Timer: NodeJS.Timeout | null = null;
  private lobbyStep2Timer: NodeJS.Timeout | null = null;
  private lobbyRetryTimer: NodeJS.Timeout | null = null;
  private readyTimer: NodeJS.Timeout | null = null;
  private resetTimer: NodeJS.Timeout | null = null;

  private readySentForCurrentSeat = false;
  private resetInProgress = false;
  private lastResetAtMs = 0;
  private disposed = false;

  constructor(private readonly cb: AutoFlowCallbacks) {
    this.timing = { ...DEFAULT_AUTO_FLOW_TIMING, ...(cb.timing ?? {}) };
    this.rng = cb.rng ?? Math.random;
  }

  public getSettings(): AutoFlowSettings {
    return { ...this.settings };
  }

  public updateSettings(partial: Partial<AutoFlowSettings>): void {
    if (typeof partial.autoFlowEnabled === 'boolean') {
      this.settings.autoFlowEnabled = partial.autoFlowEnabled;
    }
    if (typeof partial.autoResetSessionEnabled === 'boolean') {
      this.settings.autoResetSessionEnabled = partial.autoResetSessionEnabled;
    }

    if (!this.settings.autoFlowEnabled) {
      this.cancelLobbyTimers();
      this.cancelReadyTimer();
    } else {
      this.onStateChanged(this.cb.getState());
    }

    if (!this.settings.autoResetSessionEnabled) {
      this.cancelResetTimer();
    } else {
      const st = this.cb.getState();
      if (st.hearts === 0) {
        this.onHeartsUpdated(0);
      }
    }
  }

  public onStateChanged(state: MatchBoardState): void {
    if (this.disposed || this.resetInProgress) return;

    if (!this.settings.autoFlowEnabled || !state.socketConnected || state.isSpectator) {
      this.cancelLobbyTimers();
      this.cancelReadyTimer();
      return;
    }

    // Do not auto-join a new match if hearts are depleted and auto-reset is active
    if (state.hearts === 0 && this.settings.autoResetSessionEnabled) {
      this.cancelLobbyTimers();
      this.cancelReadyTimer();
      this.onHeartsUpdated(0);
      return;
    }

    if (state.phase === 'IN_LOBBY') {
      this.cancelReadyTimer();
      this.readySentForCurrentSeat = false;
      this.scheduleLobbyJoinSequence();
      return;
    }

    if (state.phase === 'WAITING_READY') {
      this.cancelLobbyTimers();
      this.scheduleReadyConfirm();
      return;
    }

    // Playing or reconnecting: clear all lobby/ready timers
    this.cancelLobbyTimers();
    this.cancelReadyTimer();
    if (state.phase === 'PLAYING_OUR_TURN' || state.phase === 'WAITING_OPPONENT') {
      this.readySentForCurrentSeat = false;
    }
  }

  public onHeartsUpdated(hearts: number): void {
    if (this.disposed) return;
    if (hearts !== 0 || !this.settings.autoResetSessionEnabled) return;
    if (this.resetInProgress || this.resetTimer) return;

    const now = Date.now();
    if (this.lastResetAtMs > 0 && now - this.lastResetAtMs < this.timing.sessionResetCooldownMs) {
      return;
    }

    this.cancelLobbyTimers();
    this.cancelReadyTimer();

    const delayMs = randomBetween(
      this.timing.sessionResetDelayMinMs,
      this.timing.sessionResetDelayMaxMs,
      this.rng
    );

    this.resetTimer = setTimeout(() => {
      this.resetTimer = null;
      if (this.disposed || !this.settings.autoResetSessionEnabled) return;
      const latest = this.cb.getState();
      if (latest.hearts !== 0) return;

      this.resetInProgress = true;
      this.lastResetAtMs = Date.now();
      this.cb.onLog?.('AUTO_RESET_SESSION_TRIGGERED');

      Promise.resolve(this.cb.onSessionReset())
        .catch(() => {
          // Ignore reset errors; runner/main will handle reconnect
        })
        .finally(() => {
          this.resetInProgress = false;
          this.readySentForCurrentSeat = false;
        });
    }, delayMs);
  }

  private scheduleLobbyJoinSequence(): void {
    if (this.lobbyStep1Timer || this.lobbyStep2Timer || this.lobbyRetryTimer) return;

    const step1Delay = randomBetween(
      this.timing.lobbyInitialDelayMinMs,
      this.timing.lobbyInitialDelayMaxMs,
      this.rng
    );

    this.lobbyStep1Timer = setTimeout(() => {
      this.lobbyStep1Timer = null;
      if (this.disposed || !this.settings.autoFlowEnabled || this.resetInProgress) return;
      const st = this.cb.getState();
      if (st.phase !== 'IN_LOBBY' || !st.socketConnected || st.isSpectator) return;

      const sent45 = this.cb.sendPayload(encodeAutoFlowEnterLobbyPacket());
      if (sent45) {
        this.cb.onLog?.('AUTO_FLOW_SEND_0x45');
      }

      const step2Delay = randomBetween(
        this.timing.lobbyBetweenStepMinMs,
        this.timing.lobbyBetweenStepMaxMs,
        this.rng
      );

      this.lobbyStep2Timer = setTimeout(() => {
        this.lobbyStep2Timer = null;
        if (this.disposed || !this.settings.autoFlowEnabled || this.resetInProgress) return;
        const st2 = this.cb.getState();
        if (st2.phase !== 'IN_LOBBY' || !st2.socketConnected || st2.isSpectator) return;

        const sent3b = this.cb.sendPayload(encodeAutoFlowQuickJoinPacket());
        if (sent3b) {
          this.cb.onLog?.('AUTO_FLOW_SEND_0x3B');
        }

        // Schedule gentle retry in case no opponent/table was matched yet
        this.lobbyRetryTimer = setTimeout(() => {
          this.lobbyRetryTimer = null;
          if (this.disposed || !this.settings.autoFlowEnabled || this.resetInProgress) return;
          const stRetry = this.cb.getState();
          if (stRetry.phase === 'IN_LOBBY' && stRetry.socketConnected && !stRetry.isSpectator) {
            this.scheduleLobbyJoinSequence();
          }
        }, this.timing.lobbyRetryIntervalMs);
      }, step2Delay);
    }, step1Delay);
  }

  private scheduleReadyConfirm(): void {
    if (this.readyTimer || this.readySentForCurrentSeat) return;

    const delayMs = computeReadyDelayMs(
      this.rng,
      this.timing.readyDelayMinMs,
      this.timing.readyDelayMaxMs
    );

    this.readyTimer = setTimeout(() => {
      this.readyTimer = null;
      if (this.disposed || !this.settings.autoFlowEnabled || this.resetInProgress) return;
      const st = this.cb.getState();
      if (st.phase !== 'WAITING_READY' || !st.socketConnected || st.isSpectator) return;

      const sent = this.cb.sendPayload(encodeAutoFlowReadyPacket());
      if (sent) {
        this.readySentForCurrentSeat = true;
        this.cb.onLog?.(`AUTO_FLOW_SEND_0x2B (${delayMs}ms)`);
      }
    }, delayMs);
  }

  private cancelLobbyTimers(): void {
    if (this.lobbyStep1Timer) {
      clearTimeout(this.lobbyStep1Timer);
      this.lobbyStep1Timer = null;
    }
    if (this.lobbyStep2Timer) {
      clearTimeout(this.lobbyStep2Timer);
      this.lobbyStep2Timer = null;
    }
    if (this.lobbyRetryTimer) {
      clearTimeout(this.lobbyRetryTimer);
      this.lobbyRetryTimer = null;
    }
  }

  private cancelReadyTimer(): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }

  private cancelResetTimer(): void {
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
      this.resetTimer = null;
    }
  }

  public cancelAll(): void {
    this.cancelLobbyTimers();
    this.cancelReadyTimer();
    this.cancelResetTimer();
    this.readySentForCurrentSeat = false;
  }

  public dispose(): void {
    this.disposed = true;
    this.cancelAll();
  }
}
