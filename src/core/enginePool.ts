/**
 * SharedEnginePool — Shared FIFO Pikafish calculation queue for Multi-Session Headless Runner.
 *
 * Allows N concurrent WebSocket sessions to share a single Pikafish engine instance,
 * OpeningBookManager, and CloudBookPrefetcher with minimal RAM overhead and strict
 * UCI serialization (no colliding `go` / `stop` commands across sessions).
 */

import { CloudBookPrefetcher } from './cloudBook';
import { MatchStore } from './matchStore';
import { DecisionSettings, MoveDecisionEngine, SelectMoveRequest } from './moveDecisionEngine';
import { OpeningBookManager } from './openingBook';
import { PikafishEngine } from './pikafishEngine';
import { SearchDecision } from './types';

export type EngineDecisionExecutor = (
  store: MatchStore,
  req: SelectMoveRequest,
  settings: DecisionSettings
) => Promise<SearchDecision | null>;

interface QueuedTask {
  sessionKey: string;
  store: MatchStore;
  req: SelectMoveRequest;
  settings: DecisionSettings;
  canceled: boolean;
  resolve: (decision: SearchDecision | null) => void;
}

export class SharedEnginePool {
  private readonly queue: QueuedTask[] = [];
  private active = false;
  private totalProcessed = 0;
  private readonly customExecutor: EngineDecisionExecutor | null;

  constructor(
    private readonly getEngine: () => PikafishEngine | null,
    private readonly book: OpeningBookManager,
    private readonly cloudBook: CloudBookPrefetcher,
    customExecutor?: EngineDecisionExecutor
  ) {
    this.customExecutor = customExecutor ?? null;
  }

  public getQueueDepth(): number {
    return this.queue.filter((t) => !t.canceled).length + (this.active ? 1 : 0);
  }

  public isBusy(): boolean {
    return this.active;
  }

  public getTotalProcessed(): number {
    return this.totalProcessed;
  }

  public cancelSessionTasks(sessionKey: string): void {
    for (const task of this.queue) {
      if (task.sessionKey === sessionKey && !task.canceled) {
        task.canceled = true;
        task.resolve(null);
      }
    }
  }

  public cancelAll(): void {
    while (this.queue.length > 0) {
      const task = this.queue.shift();
      if (task && !task.canceled) {
        task.canceled = true;
        task.resolve(null);
      }
    }
  }

  public enqueueDecision(
    sessionKey: string,
    store: MatchStore,
    req: SelectMoveRequest,
    settings: DecisionSettings
  ): Promise<SearchDecision | null> {
    // Supersede any older queued request for the same session
    this.cancelSessionTasks(sessionKey);

    return new Promise<SearchDecision | null>((resolve) => {
      this.queue.push({
        sessionKey,
        store,
        req,
        settings: {
          ...settings,
          // Disable cross-session pondering in shared multi-session queue to prevent interference
          ponderEnabled: false,
        },
        canceled: false,
        resolve,
      });
      void this.drainQueue();
    });
  }

  private async drainQueue(): Promise<void> {
    if (this.active) return;
    this.active = true;

    try {
      while (this.queue.length > 0) {
        const task = this.queue.shift();
        if (!task || task.canceled) continue;

        try {
          let decision: SearchDecision | null = null;
          if (this.customExecutor) {
            decision = await this.customExecutor(task.store, task.req, task.settings);
          } else {
            const engine = this.getEngine();
            if (engine) {
              const decisionEngine = new MoveDecisionEngine(
                engine,
                this.book,
                this.cloudBook,
                task.store
              );
              decision = await decisionEngine.selectBestMove(task.req, task.settings);
            }
          }
          this.totalProcessed++;
          if (!task.canceled) {
            task.resolve(decision);
          }
        } catch {
          if (!task.canceled) {
            task.resolve(null);
          }
        }
      }
    } finally {
      this.active = false;
    }
  }
}
