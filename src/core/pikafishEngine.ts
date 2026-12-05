/**
 * PikafishEngine — 1:1 port of com.xiangqi.assistant.uniffi.xiangqi_bridge.XiangqiEngine
 *
 * Manages native Pikafish UCI process on PC (Windows/Linux/macOS):
 *  - Hash fallback sequence [requested, 256, 128, 64]
 *  - UCI option discovery & exact anti-draw options:
 *      EvalFile, Threads, Hash, Move Overhead=0, Ponder=true, MultiPV,
 *      DrawValue=-25, Contempt=30, UCI_LimitStrength=false, Skill Level=20,
 *      RepetitionRule=true, DrawRule=true
 *  - Startup NNUE verification via `position startpos` + `eval` + `go depth 1`
 *  - SmartEarlyStopTracker integration & hard watchdog salvage
 *  - Multi-Branch EcoPonder (up to 2 opponent branches, 70/30 budget split, LRU 200 cache)
 */

import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { SmartEarlyStopTracker } from './smartEarlyStop';
import {
  AnalysisResult,
  EngineConfig,
  MoveScore,
  PonderCacheEntry,
  PonderSnapshot,
  PvEntry,
  STRATEGY_CONSTANTS,
} from './types';
import { applyMove, fenPositionKey, isLegalMoveStrict } from './xiangqiRules';

export interface AnalyzeOptions {
  fen: string;
  moves?: string[];
  movetimeMs?: number;
  depth?: number | null;
  hardTimeoutMs?: number | null;
  multiPvOverride?: number | null;
  fallbackFen?: string | null;
  isTopUp?: boolean;
  baseTargetMs?: number | null;
  pieceCount?: number;
  maxNodes?: number | null;
  searchMoves?: string[] | null;
  onPvUpdate?: (pv: PvEntry, isBound: boolean) => void;
}

interface UciGoSession {
  reqId: number;
  isPonder: boolean;
  startTimeMs: number;
  onPv?: (pv: PvEntry, isBound: boolean) => void;
  pvMap: Map<number, PvEntry>;
  bestMove: string;
  ponderMove: string | null;
  gotBestMoveLine: boolean;
  canceled: boolean;
  lastNps: number;
  lastNodes: number;
  lastRank1Depth: number;
  lastRank1Move: string;
  bestMoveChangedAtLastDepth: boolean;
  lastInfoLine: string;
  error: string | null;
  resolveDone: () => void;
  donePromise: Promise<void>;
}

function createSession(
  reqId: number,
  isPonder: boolean,
  onPv?: (pv: PvEntry, isBound: boolean) => void
): UciGoSession {
  let resolveDone!: () => void;
  const donePromise = new Promise<void>((res) => {
    resolveDone = res;
  });
  return {
    reqId,
    isPonder,
    startTimeMs: Date.now(),
    onPv,
    pvMap: new Map(),
    bestMove: '',
    ponderMove: null,
    gotBestMoveLine: false,
    canceled: false,
    lastNps: 0,
    lastNodes: 0,
    lastRank1Depth: 0,
    lastRank1Move: '',
    bestMoveChangedAtLastDepth: false,
    lastInfoLine: '',
    error: null,
    resolveDone,
    donePromise,
  };
}

export class PikafishEngine extends EventEmitter {
  private config: EngineConfig;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private readonly supportedOptions = new Map<string, { name: string; type: string }>();
  private supportedUciOptionsList: string[] = [];

  private isEngineReady = false;
  private nnueFileValid = false;
  private nnueLoadFailed = false;
  private nnueConfirmedByOutput = false;
  private _isNnueActive = false;
  private _nnueInfo: string | null = null;
  private _lastError: string | null = null;

  private activeThreads: number;
  private activeMultiPv = 1;
  private currentReqId = 0;

  private state: 'idle' | 'searching' | 'pondering' | 'stopping' = 'idle';
  private activePonderKey = '';
  private activePonderSession: UciGoSession | null = null;
  private readonly pendingGoQueue: UciGoSession[] = [];
  private readyWaiters: Array<() => void> = [];
  private uciOkWaiters: Array<() => void> = [];

  private readonly ponderCache = new Map<string, PonderCacheEntry>();
  private ponderEndedAtMs = 0;
  private ponderExpectedMove: string | null = null;
  private ponderBestMove: string | null = null;
  private ponderPonderMove: string | null = null;
  private ponderDepth = 0;
  private ponderNps = 0;
  private ponderPvList: PvEntry[] = [];

  private lastPonderBestMove: string | null = null;
  private lastPonderScore: MoveScore | null = null;
  private lastPonderDepth = 0;

  private cachedPvMove = '';
  private cachedDepth = 0;
  private cachedNps = 0;
  private cachedPvList: PvEntry[] = [];

  private searchQueue: Promise<void> = Promise.resolve();

  constructor(config: EngineConfig) {
    super();
    this.config = { ...config };
    this.activeThreads = Math.max(1, config.threads);
  }

  public getConfig(): EngineConfig {
    return { ...this.config };
  }

  public isReady(): boolean {
    return this.isEngineReady && this.proc !== null && !this.proc.killed && this.proc.exitCode === null;
  }

  public isNnueActive(): boolean {
    return this._isNnueActive;
  }

  public getNnueInfo(): string | null {
    return this._nnueInfo;
  }

  public getLastError(): string | null {
    return this._lastError;
  }

  public getSupportedUciOptionsSummary(): string {
    return this.supportedUciOptionsList.join(', ');
  }

  public getActiveThreads(): number {
    return Math.max(1, this.activeThreads);
  }

  public getActiveMultiPv(): number {
    return this.activeMultiPv;
  }

  public isPonderRunning(): boolean {
    return this.state === 'pondering';
  }

  public getLastPonderSnapshot(): PonderSnapshot {
    return {
      bestMove: this.lastPonderBestMove,
      score: this.lastPonderScore,
      depth: this.lastPonderDepth,
    };
  }

  public consumePonderSleepSavedMs(): number {
    if (this.ponderEndedAtMs <= 0) return 0;
    const saved = Math.max(0, Math.min(60_000, Date.now() - this.ponderEndedAtMs));
    this.ponderEndedAtMs = 0;
    return saved;
  }

  public clearPonderCache(): void {
    this.ponderCache.clear();
  }

  private putPonderCacheEntry(key: string, entry: PonderCacheEntry): void {
    if (!this.ponderCache.has(key) && this.ponderCache.size >= STRATEGY_CONSTANTS.MAX_PONDER_CACHE_SIZE) {
      const oldest = this.ponderCache.keys().next().value;
      if (oldest !== undefined) this.ponderCache.delete(oldest);
    }
    this.ponderCache.set(key, entry);
  }

  public async initialize(): Promise<boolean> {
    const requestedHash = Math.max(32, Math.min(2048, this.config.hashMb));
    const candidates = Array.from(new Set([requestedHash, 256, 128, 64].filter((h) => h <= requestedHash)));
    for (const hashMb of candidates) {
      this.config.hashMb = hashMb;
      if (await this.startProcessSingle()) {
        return true;
      }
      this.emit('log', `Pikafish startup failed with Hash=${hashMb}MB (${this._lastError}), retrying lower...`);
    }
    return false;
  }

  private async startProcessSingle(): Promise<boolean> {
    this.closeProcessOnly();
    this._lastError = null;
    this.nnueFileValid = false;
    this.nnueLoadFailed = false;
    this.nnueConfirmedByOutput = false;
    this._isNnueActive = false;
    this._nnueInfo = null;
    this.supportedOptions.clear();
    this.supportedUciOptionsList = [];
    this.pendingGoQueue.length = 0;
    this.activePonderSession = null;

    if (!this.config.enginePath || !fs.existsSync(this.config.enginePath)) {
      this._lastError = `Không tìm thấy file binary Pikafish tại: ${this.config.enginePath}`;
      return false;
    }

    try {
      if (process.platform !== 'win32') {
        fs.chmodSync(this.config.enginePath, 0o755);
      }
    } catch {
      // ignore chmod errors
    }

    if (this.config.nnuePath && fs.existsSync(this.config.nnuePath)) {
      const st = fs.statSync(this.config.nnuePath);
      this.nnueFileValid = st.size > STRATEGY_CONSTANTS.MIN_VALID_NNUE_BYTES;
    }

    try {
      const engineDir = path.dirname(this.config.enginePath);
      const proc = spawn(this.config.enginePath, [], {
        cwd: engineDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.proc = proc;

      const handleLine = (raw: string) => this.onStdoutLine(raw);
      const rl = readline.createInterface({ input: proc.stdout });
      this.rl = rl;
      rl.on('line', handleLine);
      proc.stderr.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split(/\r?\n/)) {
          if (line.trim()) this.onStdoutLine(line);
        }
      });
      proc.on('exit', (code) => {
        this.isEngineReady = false;
        this.emit('log', `Pikafish process exited (code=${code})`);
        this.failAllPending('Pikafish process exited');
      });
      proc.on('error', (err) => {
        this._lastError = `Lỗi tiến trình Pikafish: ${err.message}`;
        this.isEngineReady = false;
        this.failAllPending(this._lastError);
      });

      const uciOkPromise = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 5000);
        this.uciOkWaiters.push(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });

      this.sendCmd('uci');
      const gotUciOk = await uciOkPromise;
      if (!gotUciOk) {
        this._lastError = 'Pikafish không phản hồi uciok';
        this.closeProcessOnly();
        return false;
      }

      this.supportedUciOptionsList = Array.from(this.supportedOptions.values()).map((o) => o.name);

      if (this.nnueFileValid && this.config.nnuePath) {
        const evalValue =
          path.resolve(path.dirname(this.config.nnuePath)) === path.resolve(engineDir)
            ? path.basename(this.config.nnuePath)
            : this.config.nnuePath;
        this.sendCmd(`setoption name EvalFile value ${evalValue}`);
      }

      const maxCpu = Math.max(1, os.cpus().length);
      const threads = Math.max(1, Math.min(this.config.threads, maxCpu));
      const hashMb = Math.max(32, Math.min(this.config.hashMb, 2048));

      this.sendCmd(`setoption name Threads value ${threads}`);
      this.activeThreads = threads;
      this.sendCmd(`setoption name Hash value ${hashMb}`);
      this.sendCmd('setoption name Move Overhead value 0');
      this.sendCmd('setoption name Ponder value true');
      this.sendCmd(`setoption name MultiPV value ${Math.max(1, this.config.multiPv)}`);
      this.activeMultiPv = Math.max(1, this.config.multiPv);

      // Exact anti-draw & full-strength UCI options from APK v3.9
      const drawValue = this.supportedOptions.get('drawvalue');
      if (drawValue) {
        this.sendCmd(`setoption name ${drawValue.name} value -25`);
      }
      const contempt = this.supportedOptions.get('contempt');
      if (contempt) {
        this.sendCmd(`setoption name ${contempt.name} value 30`);
      }
      const limitStrength = this.supportedOptions.get('uci_limitstrength');
      if (limitStrength) {
        this.sendCmd(`setoption name ${limitStrength.name} value false`);
      }
      const skillLevel = this.supportedOptions.get('skill level');
      if (skillLevel) {
        this.sendCmd(`setoption name ${skillLevel.name} value 20`);
      }
      const repRule = this.supportedOptions.get('repetitionrule');
      if (repRule && repRule.type.toLowerCase() === 'check') {
        this.sendCmd(`setoption name ${repRule.name} value true`);
      }
      const drawRule = this.supportedOptions.get('drawrule');
      if (drawRule && drawRule.type.toLowerCase() === 'check') {
        this.sendCmd(`setoption name ${drawRule.name} value true`);
      }

      this.isEngineReady = true;
      const ready = await this.sendIsReadyAndWait(5000);
      if (!ready) {
        this._lastError = 'Pikafish không phản hồi readyok';
        this.closeProcessOnly();
        return false;
      }

      // Startup NNUE & search sanity check (matches APK startProcessSingle)
      const probeSession = createSession(++this.currentReqId, false);
      this.pendingGoQueue.push(probeSession);
      this.sendCmd('position startpos');
      this.sendCmd('eval');
      this.sendCmd('go depth 1');

      const probeOk = await Promise.race([
        probeSession.donePromise.then(() => true),
        new Promise<boolean>((res) => setTimeout(() => res(false), 4000)),
      ]);

      if (!probeOk || !this.isReady()) {
        this._lastError = 'Pikafish không hoàn thành self-test go depth 1';
        this.closeProcessOnly();
        return false;
      }

      if (this.nnueFileValid && !this.nnueLoadFailed) {
        this._isNnueActive = true;
      }

      this.state = 'idle';
      this.emit(
        'log',
        `Pikafish ready: Threads=${this.activeThreads}, Hash=${hashMb}MB, NNUE=${this._isNnueActive} (${this._nnueInfo ?? 'OK'})`
      );
      return true;
    } catch (err) {
      this._lastError = `Lỗi khởi động Pikafish: ${(err as Error).message}`;
      this.closeProcessOnly();
      return false;
    }
  }

  private parseUciOptionLine(line: string): void {
    if (!line.startsWith('option name ')) return;
    const rest = line.slice('option name '.length);
    const typeIdx = rest.indexOf(' type ');
    if (typeIdx <= 0) return;
    const name = rest.slice(0, typeIdx).trim();
    const type = rest
      .slice(typeIdx + 6)
      .trim()
      .split(/\s+/)[0];
    this.supportedOptions.set(name.toLowerCase(), { name, type });
  }

  private checkNnueLine(line: string): void {
    const lower = line.toLowerCase();
    if (
      lower.includes('was not loaded successfully') ||
      lower.includes('failed to load') ||
      lower.includes('not found') ||
      lower.includes('might need to specify') ||
      lower.includes('classical evaluation') ||
      lower.includes('network evaluation parameters compatible') ||
      (lower.includes('error') &&
        (lower.includes('nnue') || lower.includes('network') || lower.includes('evalfile')))
    ) {
      this.nnueLoadFailed = true;
      this._isNnueActive = false;
      this._nnueInfo = line.replace(/^info string\s+/i, '').trim();
      this._lastError = this._nnueInfo;
      return;
    }

    if (
      lower.includes('nnue evaluation using') ||
      lower.includes('[with scaled nnue') ||
      lower.includes('nnue network contributions') ||
      lower.startsWith('nnue evaluation')
    ) {
      this.nnueConfirmedByOutput = true;
      if (lower.includes('nnue evaluation using') || this._nnueInfo === null) {
        this._nnueInfo = line.replace(/^info string\s+/i, '').trim();
      }
      if (this.nnueFileValid && !this.nnueLoadFailed) {
        this._isNnueActive = true;
      }
    }
  }

  private onStdoutLine(raw: string): void {
    const line = raw.trim();
    if (!line) return;

    if (line.startsWith('option name ')) {
      this.parseUciOptionLine(line);
      return;
    }
    if (line === 'uciok') {
      const waiters = this.uciOkWaiters.splice(0);
      waiters.forEach((fn) => fn());
      return;
    }
    if (line === 'readyok') {
      const waiters = this.readyWaiters.splice(0);
      waiters.forEach((fn) => fn());
      return;
    }

    this.checkNnueLine(line);

    const active = this.pendingGoQueue[0];
    if (!active) return;

    if (line.startsWith('info ')) {
      active.lastInfoLine = line;
      if (line.includes(' pv ')) {
        const isBound = line.includes(' lowerbound') || line.includes(' upperbound');
        const pv = this.parseInfoLine(line, active);
        if (pv) {
          if (pv.nps > 0) active.lastNps = pv.nps;
          if (pv.nodes > 0) active.lastNodes = pv.nodes;
          if (!isBound) {
            active.pvMap.set(pv.rank, pv);
            if (pv.rank === 1) {
              if (pv.depth > active.lastRank1Depth) {
                active.bestMoveChangedAtLastDepth =
                  active.lastRank1Move.length >= 4 && active.lastRank1Move !== pv.bestMove;
                active.lastRank1Depth = pv.depth;
                active.lastRank1Move = pv.bestMove;
              } else if (pv.depth === active.lastRank1Depth && active.lastRank1Move !== pv.bestMove) {
                active.bestMoveChangedAtLastDepth = active.lastRank1Move.length >= 4;
                active.lastRank1Move = pv.bestMove;
              }
            }
          }
          active.onPv?.(pv, isBound);
        }
      }
      return;
    }

    if (line.startsWith('bestmove ')) {
      const tokens = line.split(/\s+/);
      active.bestMove = tokens[1] ?? '';
      const ponderIdx = tokens.indexOf('ponder');
      if (ponderIdx >= 0 && ponderIdx + 1 < tokens.length) {
        active.ponderMove = tokens[ponderIdx + 1];
      }
      active.gotBestMoveLine = true;
      this.pendingGoQueue.shift();
      active.resolveDone();
    }
  }

  public parseInfoLine(line: string, session?: UciGoSession | null): PvEntry | null {
    const tokens = line.split(/\s+/);
    const pvMoves: string[] = [];
    let scoreVal = 0;
    let isMate = false;
    let nodes = 0;
    let rank = 1;
    let depth = 1;
    let nps = 0;
    let timeMs = 0;

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === 'pv') {
        for (let j = i + 1; j < tokens.length; j++) {
          pvMoves.push(tokens[j]);
        }
        break;
      } else if (tok === 'depth' && i + 1 < tokens.length) {
        const v = Number.parseInt(tokens[++i], 10);
        if (!Number.isNaN(v)) depth = v;
      } else if (tok === 'multipv' && i + 1 < tokens.length) {
        const v = Number.parseInt(tokens[++i], 10);
        if (!Number.isNaN(v)) rank = v;
      } else if (tok === 'nodes' && i + 1 < tokens.length) {
        const v = Number.parseInt(tokens[++i], 10);
        if (!Number.isNaN(v)) nodes = v;
      } else if (tok === 'nps' && i + 1 < tokens.length) {
        const v = Number.parseInt(tokens[++i], 10);
        if (!Number.isNaN(v)) nps = v;
      } else if (tok === 'time' && i + 1 < tokens.length) {
        const v = Number.parseInt(tokens[++i], 10);
        if (!Number.isNaN(v)) timeMs = v;
      } else if (tok === 'score' && i + 2 < tokens.length) {
        const kind = tokens[i + 1];
        const v = Number.parseInt(tokens[i + 2], 10);
        if (!Number.isNaN(v)) {
          if (kind === 'cp') {
            scoreVal = v;
            isMate = false;
          } else if (kind === 'mate') {
            scoreVal = v;
            isMate = true;
          }
        }
        i += 2;
      }
    }

    if (nodes > 0 && session) {
      session.lastNodes = nodes;
    }
    if (nps <= 0 && nodes > 0) {
      const elapsed = timeMs > 0 ? timeMs : Math.max(1, Date.now() - (session?.startTimeMs ?? Date.now()));
      nps = Math.floor((1000 * nodes) / elapsed);
    }

    if (pvMoves.length === 0) return null;
    return {
      rank,
      bestMove: pvMoves[0],
      score: { isMate, score: scoreVal },
      depth,
      pvMoves,
      nps,
      nodes,
    };
  }

  private sendCmd(cmd: string): void {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error('Pikafish stdin not writable');
    }
    this.proc.stdin.write(`${cmd}\n`);
  }

  private sendIsReadyAndWait(timeoutMs = 1500): Promise<boolean> {
    if (!this.isReady()) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter((w) => w !== onReady);
        resolve(false);
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.readyWaiters.push(onReady);
      try {
        this.sendCmd('isready');
      } catch {
        clearTimeout(timer);
        this.readyWaiters = this.readyWaiters.filter((w) => w !== onReady);
        resolve(false);
      }
    });
  }

  public async updateOptions(threads: number, hashMb: number): Promise<boolean> {
    await this.stopPondering();
    const t = Math.max(1, Math.min(64, Math.floor(threads)));
    const h = Math.max(32, Math.min(2048, Math.floor(hashMb)));
    if (this.config.threads === t && this.config.hashMb === h && this.isReady()) {
      return true;
    }
    this.config.threads = t;
    this.config.hashMb = h;
    if (!this.isReady()) {
      return this.initialize();
    }
    try {
      if (this.activeThreads !== t) {
        this.sendCmd(`setoption name Threads value ${t}`);
        this.activeThreads = t;
      }
      this.sendCmd(`setoption name Hash value ${h}`);
      return await this.sendIsReadyAndWait(1500);
    } catch {
      this.isEngineReady = false;
      return false;
    }
  }

  private async setMultiPvSync(pvCount: number): Promise<void> {
    if (!this.isReady()) return;
    const clamped = Math.max(1, Math.min(10, Math.floor(pvCount)));
    if (this.activeMultiPv === clamped) return;
    try {
      this.sendCmd(`setoption name MultiPV value ${clamped}`);
      if (await this.sendIsReadyAndWait(600)) {
        this.activeMultiPv = clamped;
      }
    } catch {
      // ignore
    }
  }

  public async newGame(): Promise<boolean> {
    await this.stopPondering();
    this.state = 'idle';
    this.clearPonderCache();
    this.lastPonderBestMove = null;
    this.lastPonderScore = null;
    this.lastPonderDepth = 0;
    this.ponderExpectedMove = null;
    this.ponderBestMove = null;
    this.ponderPonderMove = null;
    this.ponderDepth = 0;
    this.ponderNps = 0;
    this.ponderPvList = [];

    if (!this.isReady()) {
      return this.initialize();
    }
    try {
      this.sendCmd('ucinewgame');
      return await this.sendIsReadyAndWait(1500);
    } catch {
      this.isEngineReady = false;
      return false;
    }
  }

  public async restart(): Promise<boolean> {
    await this.stopPondering();
    this.closeProcessOnly();
    return this.initialize();
  }

  public async stopPondering(): Promise<void> {
    this.ponderExpectedMove = null;
    const session = this.activePonderSession;
    this.activePonderSession = null;
    this.activePonderKey = '';

    if (!session && this.state !== 'pondering') {
      return;
    }
    if (this.state === 'pondering') {
      this.state = 'stopping';
    }
    if (session && !session.gotBestMoveLine) {
      session.canceled = true;
      try {
        this.sendCmd('stop');
      } catch {
        // ignore
      }
      await Promise.race([
        session.donePromise,
        new Promise<void>((res) => setTimeout(res, STRATEGY_CONSTANTS.STOP_WAIT_MAX_MS)),
      ]);
    }
    this.state = 'idle';
  }

  /**
   * 1:1 port of XiangqiEngine.startMultiBranchPonder(...)
   * Ponders up to 2 opponent candidate moves (70% / 30% time split), stopping early at maxPonderDepth.
   */
  public startMultiBranchPonder(
    currentFenAfterMyMove: string,
    expectedOppMove: string | null,
    altOppMoves: readonly string[],
    maxPonderMs: number = STRATEGY_CONSTANTS.ECO_PONDER_MAX_MS,
    maxPonderDepth: number = STRATEGY_CONSTANTS.ECO_PONDER_MAX_DEPTH
  ): void {
    void this.runMultiBranchPonder(
      currentFenAfterMyMove,
      expectedOppMove,
      altOppMoves,
      maxPonderMs,
      maxPonderDepth
    );
  }

  private async runMultiBranchPonder(
    currentFenAfterMyMove: string,
    expectedOppMove: string | null,
    altOppMoves: readonly string[],
    maxPonderMs: number,
    maxPonderDepth: number
  ): Promise<void> {
    await this.stopPondering();
    if (maxPonderMs <= 0 || !this.isReady()) {
      this.ponderEndedAtMs = Date.now();
      return;
    }

    const parts = currentFenAfterMyMove.trim().split(/\s+/);
    const oppIsRed = (parts[1] ?? 'w').toLowerCase() === 'w';
    const branches: string[] = [];

    if (
      expectedOppMove &&
      expectedOppMove.length >= 4 &&
      isLegalMoveStrict(currentFenAfterMyMove, expectedOppMove, oppIsRed)
    ) {
      branches.push(expectedOppMove.toLowerCase());
    }
    for (const raw of altOppMoves) {
      const mv = raw.toLowerCase();
      if (
        mv.length >= 4 &&
        !branches.includes(mv) &&
        isLegalMoveStrict(currentFenAfterMyMove, mv, oppIsRed)
      ) {
        branches.push(mv);
      }
    }
    if (branches.length === 0) return;

    const reqId = ++this.currentReqId;
    this.ponderEndedAtMs = 0;
    const totalStart = Date.now();
    const totalBudget = Math.max(150, Math.min(STRATEGY_CONSTANTS.PONDER_MAX_TIME_MS, maxPonderMs));
    const topTwo = branches.slice(0, 2);

    for (let idx = 0; idx < topTwo.length; idx++) {
      const oppMove = topTwo[idx];
      const elapsedTotal = Date.now() - totalStart;
      if (elapsedTotal >= totalBudget || this.currentReqId !== reqId || !this.isReady()) {
        break;
      }

      const branchFen = applyMove(currentFenAfterMyMove, oppMove);
      if (!branchFen) continue;
      const key = fenPositionKey(branchFen);
      if (this.ponderCache.has(key)) continue;

      let branchBudget = Math.max(150, totalBudget - elapsedTotal);
      if (topTwo.length > 1 && idx === 0) {
        branchBudget = Math.min(branchBudget, Math.max(Math.floor((70 * totalBudget) / 100), 250));
      }

      if (this.state !== 'idle') break;
      this.state = 'pondering';
      this.activePonderKey = key;

      let bDepth = 0;
      let bScore: MoveScore = { isMate: false, score: 0 };
      let bMove = '';
      let bNps = 0;
      let stopSent = false;

      const session = createSession(reqId, true, (pv, isBound) => {
        if (pv.rank === 1 && !isBound) {
          bDepth = pv.depth;
          bScore = pv.score;
          bMove = pv.bestMove;
          if (pv.nps > 0) bNps = pv.nps;

          this.lastPonderDepth = pv.depth;
          this.lastPonderScore = pv.score;
          this.lastPonderBestMove = pv.bestMove;
          this.cachedPvMove = pv.bestMove;
          this.cachedDepth = pv.depth;
          this.cachedNps = pv.nps;
          this.cachedPvList = [pv];

          if (
            !stopSent &&
            (pv.depth >= maxPonderDepth || (pv.score.isMate && pv.score.score > 0 && pv.depth >= 10))
          ) {
            stopSent = true;
            try {
              this.sendCmd('stop');
            } catch {
              // ignore
            }
          }
        }
      });

      this.activePonderSession = session;

      try {
        if (this.currentReqId !== reqId) {
          session.canceled = true;
        } else {
          this.pendingGoQueue.push(session);
          this.sendCmd(`position fen ${branchFen}`);
          this.sendCmd(`go movetime ${branchBudget}`);
        }

        if (!session.canceled) {
          const finished = await Promise.race([
            session.donePromise.then(() => true),
            new Promise<boolean>((res) => setTimeout(() => res(false), branchBudget + 150)),
          ]);
          if (!finished && !stopSent) {
            stopSent = true;
            try {
              this.sendCmd('stop');
            } catch {
              // ignore
            }
            await Promise.race([
              session.donePromise,
              new Promise<void>((res) => setTimeout(res, STRATEGY_CONSTANTS.STOP_WAIT_MAX_MS)),
            ]);
          }
        }

        const bestMove =
          session.bestMove.length >= 4 &&
          session.bestMove !== '(none)' &&
          session.bestMove !== '0000'
            ? session.bestMove
            : bMove;

        const elapsed = Math.max(1, Date.now() - session.startTimeMs);
        if (
          !session.canceled &&
          bestMove.length >= 4 &&
          bestMove !== '(none)' &&
          bestMove !== '0000'
        ) {
          const pvList = Array.from(session.pvMap.values()).sort((a, b) => a.rank - b.rank);
          this.putPonderCacheEntry(key, {
            branchFen,
            bestMove,
            ponderMove: session.ponderMove,
            depth: bDepth,
            score: bScore,
            nps: session.lastNps > 0 ? session.lastNps : bNps,
            pvList,
            elapsedMs: elapsed,
            timestamp: Date.now(),
          });
        }
      } catch {
        // ignore ponder errors
      } finally {
        if (this.activePonderSession === session) {
          this.activePonderSession = null;
        }
        if (this.state === 'pondering' && this.activePonderKey === key) {
          this.state = 'idle';
          this.activePonderKey = '';
        }
      }
    }

    if (this.currentReqId === reqId) {
      this.ponderEndedAtMs = Date.now();
    }
  }

  /**
   * 1:1 port of XiangqiEngine.checkMultiBranchPonderHit(...)
   */
  public async checkMultiBranchPonderHit(
    fenAfterOppMove: string,
    _actualOppMove: string
  ): Promise<AnalysisResult | null> {
    const key = fenPositionKey(fenAfterOppMove);
    const cached = this.ponderCache.get(key);
    if (cached && cached.bestMove.length >= 4 && cached.depth >= STRATEGY_CONSTANTS.PONDER_HIT_MIN_DEPTH) {
      await this.stopPondering();
      return {
        bestMove: cached.bestMove,
        ponderMove: cached.ponderMove,
        pvList: cached.pvList,
        errorMessage: null,
        nps: cached.nps,
        isPonderHit: true,
        isBookHit: false,
        isCloudHit: false,
        isOnlyMove: false,
        isExtended: false,
        searchElapsedMs: cached.elapsedMs,
        bestMoveChangedAtLastDepth: false,
        stopReason: 'PHIT',
        activeThreadsUsed: this.getActiveThreads(),
      };
    }

    if (this.state === 'pondering' && this.activePonderKey === key) {
      const move = this.cachedPvMove;
      const depth = this.cachedDepth;
      const pvList = this.cachedPvList;
      const nps = this.cachedNps;
      const elapsed = this.activePonderSession
        ? Math.max(1, Date.now() - this.activePonderSession.startTimeMs)
        : 0;
      await this.stopPondering();
      if (move.length >= 4 && depth >= STRATEGY_CONSTANTS.PONDER_HIT_MIN_DEPTH) {
        return {
          bestMove: move,
          ponderMove: null,
          pvList,
          errorMessage: null,
          nps,
          isPonderHit: true,
          isBookHit: false,
          isCloudHit: false,
          isOnlyMove: false,
          isExtended: false,
          searchElapsedMs: elapsed,
          bestMoveChangedAtLastDepth: false,
          stopReason: 'PHIT',
          activeThreadsUsed: this.getActiveThreads(),
        };
      }
    }

    await this.stopPondering();
    return null;
  }

  /**
   * 1:1 port of XiangqiEngine.checkPonderHit(...)
   */
  public async checkPonderHit(actualOppMove: string): Promise<AnalysisResult | null> {
    if (
      this.ponderExpectedMove &&
      actualOppMove.toLowerCase() === this.ponderExpectedMove.toLowerCase()
    ) {
      const move = this.ponderBestMove ?? this.cachedPvMove;
      if (move.length >= 4 && this.ponderDepth >= STRATEGY_CONSTANTS.PONDER_HIT_MIN_DEPTH) {
        await this.stopPondering();
        return {
          bestMove: move,
          ponderMove: this.ponderPonderMove,
          pvList: this.ponderPvList.length > 0 ? this.ponderPvList : this.cachedPvList,
          errorMessage: null,
          nps: this.ponderNps,
          isPonderHit: true,
          isBookHit: false,
          isCloudHit: false,
          isOnlyMove: false,
          isExtended: false,
          searchElapsedMs: 0,
          bestMoveChangedAtLastDepth: false,
          stopReason: 'PHIT',
          activeThreadsUsed: this.getActiveThreads(),
        };
      }
    }
    await this.stopPondering();
    return null;
  }

  /**
   * Serialized 1:1 port of XiangqiEngine.analyzePosition(...)
   */
  public analyzePosition(opts: AnalyzeOptions): Promise<AnalysisResult> {
    const run = this.searchQueue.then(() => this.analyzePositionInternal(opts));
    this.searchQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async analyzePositionInternal(opts: AnalyzeOptions): Promise<AnalysisResult> {
    await this.stopPondering();

    const cleanFen = opts.fen.trim();
    const moves = opts.moves ?? [];
    if (!this.isReady()) {
      await this.initialize();
    }
    if (!this.isReady()) {
      return {
        bestMove: '',
        ponderMove: null,
        pvList: [],
        errorMessage: this._lastError ?? 'Engine chưa sẵn sàng',
        nps: 0,
        isPonderHit: false,
        isBookHit: false,
        isCloudHit: false,
        isOnlyMove: false,
        isExtended: false,
        searchElapsedMs: 0,
        bestMoveChangedAtLastDepth: false,
        stopReason: 'ERROR',
        activeThreadsUsed: this.getActiveThreads(),
      };
    }

    const reqId = ++this.currentReqId;
    this.state = 'searching';
    this.cachedPvMove = '';
    this.cachedDepth = 0;
    this.cachedNps = 0;
    this.cachedPvList = [];

    const effectiveMovetime = Math.max(15, opts.movetimeMs ?? 400);
    const effectiveBaseTarget = Math.max(
      15,
      Math.min(effectiveMovetime, opts.baseTargetMs ?? effectiveMovetime)
    );
    const depth = opts.depth ?? null;
    const hardTimeout =
      opts.hardTimeoutMs ??
      (depth && depth > 0
        ? 5000
        : Math.min(effectiveMovetime + STRATEGY_CONSTANTS.HARD_WATCHDOG_MARGIN_MS, 3500));

    const effectiveMultiPv =
      opts.multiPvOverride != null ? Math.max(1, opts.multiPvOverride) : this.config.multiPv;
    const changedMultiPv = effectiveMultiPv !== this.config.multiPv;
    if (changedMultiPv) {
      await this.setMultiPvSync(effectiveMultiPv);
    }

    try {
      let result = await this.runSearchOnce({
        cleanFen,
        moves,
        movetimeMs: effectiveMovetime,
        depth,
        hardTimeoutMs: hardTimeout,
        effectiveMultiPv,
        reqId,
        isTopUp: opts.isTopUp ?? false,
        baseTargetMs: effectiveBaseTarget,
        pieceCount: opts.pieceCount ?? 32,
        maxNodes: opts.maxNodes ?? null,
        searchMoves: opts.searchMoves ?? null,
        onPvUpdate: opts.onPvUpdate,
      });

      // History fallback identical to APK XiangqiEngine.analyzePosition
      if (result.bestMove.length < 4 && moves.length > 0) {
        const fbFen = (opts.fallbackFen ?? cleanFen).trim();
        if (!this.isReady()) {
          await this.initialize();
        }
        if (this.isReady()) {
          const fbRes = await this.runSearchOnce({
            cleanFen: fbFen,
            moves: [],
            movetimeMs: effectiveMovetime,
            depth,
            hardTimeoutMs: hardTimeout,
            effectiveMultiPv,
            reqId,
            isTopUp: opts.isTopUp ?? false,
            baseTargetMs: effectiveBaseTarget,
            pieceCount: opts.pieceCount ?? 32,
            maxNodes: opts.maxNodes ?? null,
            searchMoves: opts.searchMoves ?? null,
            onPvUpdate: opts.onPvUpdate,
          });
          if (fbRes.bestMove.length >= 4) {
            result = fbRes;
          }
        }
      }

      if (result.bestMove.length < 4 && !this.isReady()) {
        await this.initialize();
      }
      return result;
    } finally {
      this.state = 'idle';
      if (changedMultiPv && this.isReady()) {
        await this.setMultiPvSync(this.config.multiPv);
      }
    }
  }

  private async runSearchOnce(params: {
    cleanFen: string;
    moves: string[];
    movetimeMs: number;
    depth: number | null;
    hardTimeoutMs: number;
    effectiveMultiPv: number;
    reqId: number;
    isTopUp: boolean;
    baseTargetMs: number;
    pieceCount: number;
    maxNodes: number | null;
    searchMoves: string[] | null;
    onPvUpdate?: (pv: PvEntry, isBound: boolean) => void;
  }): Promise<AnalysisResult> {
    const startMs = Date.now();
    const tracker =
      params.effectiveMultiPv === 1
        ? new SmartEarlyStopTracker({
            targetMovetimeMs: params.movetimeMs,
            isDeepMode: params.baseTargetMs >= 500 && params.depth === null,
            onSendStop: () => {
              try {
                this.sendCmd('stop');
              } catch {
                // ignore
              }
            },
            baseTargetMs: params.baseTargetMs,
            pieceCount: params.pieceCount,
            maxNodes: params.maxNodes,
          })
        : null;

    const session = createSession(params.reqId, false, (pv, isBound) => {
      params.onPvUpdate?.(pv, isBound);
      if (pv.rank === 1) {
        const elapsed = Math.max(0, Date.now() - startMs);
        if (!isBound) {
          this.cachedPvMove = pv.bestMove;
          this.cachedDepth = pv.depth;
          this.cachedNps = pv.nps;
        }
        tracker?.onInfo(pv, elapsed, isBound, pv.nodes);
      }
    });

    const posCmd =
      params.moves.length === 0
        ? `position fen ${params.cleanFen}`
        : `position fen ${params.cleanFen} moves ${params.moves.join(' ')}`;

    const cleanSearchMoves = params.searchMoves
      ? Array.from(
          new Set(
            params.searchMoves.map((m) => m.trim().toLowerCase()).filter((m) => m.length >= 4)
          )
        )
      : [];
    const searchMovesSuffix =
      cleanSearchMoves.length > 0 ? ` searchmoves ${cleanSearchMoves.join(' ')}` : '';
    const goBase =
      params.depth && params.depth > 0
        ? `go depth ${params.depth}`
        : `go movetime ${params.movetimeMs}`;
    const goCmd = `${goBase}${searchMovesSuffix}`;

    try {
      this.pendingGoQueue.push(session);
      this.sendCmd(posCmd);
      this.sendCmd(goCmd);
    } catch (err) {
      const idx = this.pendingGoQueue.indexOf(session);
      if (idx >= 0) this.pendingGoQueue.splice(idx, 1);
      const msg = `Lỗi giao tiếp Pikafish: ${(err as Error).message}`;
      this._lastError = msg;
      this.isEngineReady = false;
      return {
        bestMove: '',
        ponderMove: null,
        pvList: [],
        errorMessage: msg,
        nps: 0,
        isPonderHit: false,
        isBookHit: false,
        isCloudHit: false,
        isOnlyMove: false,
        isExtended: false,
        searchElapsedMs: 0,
        bestMoveChangedAtLastDepth: false,
        stopReason: 'ERROR',
        activeThreadsUsed: this.getActiveThreads(),
      };
    }

    let timedOut = false;
    const completed = await Promise.race([
      session.donePromise.then(() => true),
      new Promise<boolean>((res) => setTimeout(() => res(false), params.hardTimeoutMs)),
    ]);

    if (!completed) {
      timedOut = true;
      if (!tracker?.earlyStopSent) {
        try {
          this.sendCmd('stop');
        } catch {
          // ignore
        }
      }
      const stopped = await Promise.race([
        session.donePromise.then(() => true),
        new Promise<boolean>((res) =>
          setTimeout(() => res(false), STRATEGY_CONSTANTS.STOP_WAIT_MAX_MS)
        ),
      ]);
      if (!stopped) {
        this.isEngineReady = false;
        const idx = this.pendingGoQueue.indexOf(session);
        if (idx >= 0) this.pendingGoQueue.splice(idx, 1);
        try {
          this.proc?.kill();
        } catch {
          // ignore
        }
      }
    }

    const elapsedMs = Math.max(1, Date.now() - startMs);
    let bestMove = session.bestMove;
    const ponderMove = session.ponderMove;
    const pvSorted = Array.from(session.pvMap.values()).sort((a, b) => a.rank - b.rank);

    // Watchdog salvage identical to APK
    if (!bestMove || bestMove === '(none)' || bestMove === '0000') {
      const salvage =
        this.cachedPvMove.length >= 4 ? this.cachedPvMove : (pvSorted[0]?.bestMove ?? '');
      if (salvage.length >= 4 && salvage !== '(none)' && salvage !== '0000') {
        bestMove = salvage;
      }
    }

    if (bestMove.length >= 4 && bestMove !== '(none)' && bestMove !== '0000') {
      let nps = session.lastNps;
      if (nps <= 0 && session.lastNodes > 0) {
        nps = Math.floor((session.lastNodes * 1000) / elapsedMs);
      }

      const triggered = tracker?.triggeredReason ?? null;
      const usedBoost =
        params.movetimeMs > params.baseTargetMs &&
        triggered === null &&
        !timedOut &&
        elapsedMs >= params.baseTargetMs + 150;

      let stopReason: string;
      if (timedOut) {
        stopReason = 'TIMEOUT';
      } else if (triggered && params.isTopUp) {
        stopReason = `TOPUP+${triggered}`;
      } else if (triggered) {
        stopReason = triggered;
      } else if (usedBoost) {
        stopReason = 'BOOST';
      } else if (params.isTopUp) {
        stopReason = 'TOPUP';
      } else {
        stopReason = 'FULL';
      }

      const finalPvList: PvEntry[] =
        pvSorted.length > 0
          ? pvSorted
          : [
              {
                rank: 1,
                bestMove,
                score: { isMate: false, score: 0 },
                depth: params.depth ?? 1,
                pvMoves: [bestMove],
                nps,
                nodes: session.lastNodes,
              },
            ];

      return {
        bestMove,
        ponderMove,
        pvList: finalPvList,
        errorMessage: null,
        nps,
        isPonderHit: false,
        isBookHit: false,
        isCloudHit: false,
        isOnlyMove: false,
        isExtended: false,
        searchElapsedMs: elapsedMs,
        bestMoveChangedAtLastDepth: session.bestMoveChangedAtLastDepth,
        stopReason,
        activeThreadsUsed: this.getActiveThreads(),
      };
    }

    return {
      bestMove: '',
      ponderMove: null,
      pvList: [],
      errorMessage: timedOut ? `Timeout ${params.hardTimeoutMs}ms` : session.error,
      nps: 0,
      isPonderHit: false,
      isBookHit: false,
      isCloudHit: false,
      isOnlyMove: false,
      isExtended: false,
      searchElapsedMs: elapsedMs,
      bestMoveChangedAtLastDepth: false,
      stopReason: timedOut ? 'TIMEOUT' : 'FULL',
      activeThreadsUsed: this.getActiveThreads(),
    };
  }

  private failAllPending(reason: string): void {
    while (this.pendingGoQueue.length > 0) {
      const s = this.pendingGoQueue.shift()!;
      s.canceled = true;
      s.error = reason;
      s.resolveDone();
    }
    const ready = this.readyWaiters.splice(0);
    ready.forEach((fn) => fn());
    const uci = this.uciOkWaiters.splice(0);
    uci.forEach((fn) => fn());
  }

  private closeProcessOnly(): void {
    this.state = 'idle';
    this.activePonderSession = null;
    this.activePonderKey = '';
    this.failAllPending('Engine closed');

    if (this.proc) {
      try {
        if (this.proc.stdin.writable) {
          this.proc.stdin.write('quit\n');
        }
      } catch {
        // ignore
      }
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
    }
    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // ignore
      }
    }
    this.proc = null;
    this.rl = null;
    this.isEngineReady = false;
  }

  public async close(): Promise<void> {
    await this.stopPondering();
    this.closeProcessOnly();
  }
}
