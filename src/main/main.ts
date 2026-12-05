/**
 * EM Chess PC — Electron Main Process (Stealth Pro Edition)
 *
 * - 100% Native WebSocket transport via WebView preload hook (NO VPN, NO DOM clicks).
 * - Automatic side & spectator detection, Auto-Move & Auto-Chat via ws.send().
 * - Anti-AI Humanized Strength ('natural' / 'master' / 'max') + Gaussian/Log-normal timing.
 * - Production lockdown: no menu bar, no DevTools, no console output, neutral resource names.
 */

import { app, BrowserWindow, ipcMain, Menu, WebContents } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { AutoChatGenerator, ChatEventKind, ChatIntensity } from '../core/autoChatGenerator';
import { CloudBookPrefetcher } from '../core/cloudBook';
import {
  computeHumanChatDelayMs,
  computeHumanMoveDelayMs,
  StrengthProfile,
} from '../core/humanizer';
import { MatchStore } from '../core/matchStore';
import { DecisionSettings, MoveDecisionEngine } from '../core/moveDecisionEngine';
import { OpeningBookManager } from '../core/openingBook';
import { PikafishEngine } from '../core/pikafishEngine';
import {
  formatScoreCompact,
  resolveSearchMode,
  SearchDecision,
  STARTPOS_FEN,
} from '../core/types';
import {
  applyMove,
  extractTurnChar,
  getPieceAtSquare,
  isCaptureMove,
  isLegalMoveStrict,
  isSideInCheck,
} from '../core/xiangqiRules';
import { SocketIoWebViewBridge, WebViewFrameMessage } from '../protocol/socketIoBridge';
import { GameResultKind } from '../protocol/zigaProtocol';

const IS_PROD = app.isPackaged || process.env.EMCHESS_PROD === '1';

if (IS_PROD) {
  const noop = () => undefined;
  console.log = noop;
  console.info = noop;
  console.debug = noop;
  console.warn = noop;
  console.error = noop;
}

let mainWindow: BrowserWindow | null = null;
let activeWebviewContents: WebContents | null = null;

const store = new MatchStore();
const book = new OpeningBookManager();
const cloudBook = new CloudBookPrefetcher();
const socketBridge = new SocketIoWebViewBridge(store);
const autoChat = new AutoChatGenerator();

let engine: PikafishEngine | null = null;
let decisionEngine: MoveDecisionEngine | null = null;
let isAnalyzing = false;
let isWaitingHumanDelay = false;
let lastDecision: SearchDecision | null = null;
let prevEvalCpForChat: number | null = null;
let minEvalCpInMatch = 0;

let pendingAutoMoveTimer: NodeJS.Timeout | null = null;
let pendingAutoChatTimer: NodeJS.Timeout | null = null;
let oppSlowCheckInterval: NodeJS.Timeout | null = null;

interface AppSettings extends DecisionSettings {
  strengthProfile: StrengthProfile;
  autoMoveEnabled: boolean;
  autoChatEnabled: boolean;
  chatIntensity: ChatIntensity;
  autoAnalyzeOnTurn: boolean;
  threads: number;
  hashMb: number;
  enginePath: string;
  nnuePath: string;
}

const settings: AppSettings = {
  searchMode: resolveSearchMode('balanced'),
  strengthProfile: 'natural',
  autoMoveEnabled: true,
  autoChatEnabled: false,
  chatIntensity: 'medium',
  attackStyleEnabled: true,
  openingBookEnabled: true,
  cloudBookEnabled: true,
  ponderEnabled: true,
  autoAnalyzeOnTurn: true,
  threads: Math.max(2, Math.min(4, Math.floor(os.cpus().length / 2) || 2)),
  hashMb: 128,
  enginePath: '',
  nnuePath: '',
};

function resolveResourcePath(...segments: string[]): string {
  const candidates: string[] = [];
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    candidates.push(path.join(process.env.PORTABLE_EXECUTABLE_DIR, ...segments));
  }
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, ...segments));
  }
  candidates.push(
    path.join(app.getAppPath(), ...segments),
    path.join(__dirname, '..', '..', ...segments)
  );

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function autoDetectCoreResources(): { enginePath: string; nnuePath: string; bookPath: string } {
  const binNames =
    process.platform === 'win32'
      ? ['core_svc.bin', 'pikafish.exe', 'pikafish-avx2.exe']
      : ['core_svc.bin', 'pikafish', 'pikafish-avx2'];

  let foundBin = '';
  for (const name of binNames) {
    const p = resolveResourcePath('engine', name);
    if (fs.existsSync(p)) {
      foundBin = p;
      break;
    }
  }

  let foundWeights = '';
  const weightCandidates = [
    resolveResourcePath('engine', 'weights.dat'),
    resolveResourcePath('engine', 'pikafish.nnue'),
    resolveResourcePath('assets', 'weights.dat'),
  ];
  for (const p of weightCandidates) {
    if (fs.existsSync(p)) {
      foundWeights = p;
      break;
    }
  }

  let foundBook = '';
  const bookCandidates = [
    resolveResourcePath('assets', 'cache.dat'),
    resolveResourcePath('assets', 'extreme_book.bin'),
  ];
  for (const p of bookCandidates) {
    if (fs.existsSync(p)) {
      foundBook = p;
      break;
    }
  }

  return { enginePath: foundBin, nnuePath: foundWeights, bookPath: foundBook };
}

function cancelPendingAutoMove(): void {
  if (pendingAutoMoveTimer) {
    clearTimeout(pendingAutoMoveTimer);
    pendingAutoMoveTimer = null;
  }
  if (isWaitingHumanDelay) {
    isWaitingHumanDelay = false;
  }
}

function cancelPendingAutoChat(): void {
  if (pendingAutoChatTimer) {
    clearTimeout(pendingAutoChatTimer);
    pendingAutoChatTimer = null;
  }
}

function sendRawWebSocketPayload(payload: { isBinary: boolean; base64?: string; text?: string }): boolean {
  if (!activeWebviewContents || activeWebviewContents.isDestroyed()) {
    return false;
  }
  activeWebviewContents.send('webview-ws:inject-send', payload);
  return true;
}

function scheduleAutoChat(event: ChatEventKind, force = false): void {
  if (!settings.autoChatEnabled) return;
  const st = store.getState();
  if (st.isSpectator || !st.socketConnected) return;

  const text = autoChat.maybeGenerate(event, settings.chatIntensity, { force });
  if (!text) return;

  const delayMs = computeHumanChatDelayMs(text);
  cancelPendingAutoChat();

  pendingAutoChatTimer = setTimeout(() => {
    pendingAutoChatTimer = null;
    if (!settings.autoChatEnabled) return;
    const latest = store.getState();
    if (latest.isSpectator || !latest.socketConnected) return;
    const packet = socketBridge.buildChatPayload(text);
    if (packet) {
      sendRawWebSocketPayload(packet);
    }
  }, delayMs);
}

function getFullStatePayload() {
  const match = store.getState();
  return {
    match: {
      phase: match.phase,
      redBottom: match.redBottom,
      myColor: match.myColor,
      isSpectator: match.isSpectator,
      currentFen: match.currentFen,
      socketConnected: match.socketConnected,
      moveHistory: match.moveHistory,
    },
    system: {
      ready: engine?.isReady() ?? false,
      busy: isAnalyzing || isWaitingHumanDelay,
      thinking: isWaitingHumanDelay,
    },
    settings: {
      strengthProfile: settings.strengthProfile,
      searchModeKey: settings.searchMode.key,
      autoMoveEnabled: settings.autoMoveEnabled,
      autoChatEnabled: settings.autoChatEnabled,
      chatIntensity: settings.chatIntensity,
      attackStyleEnabled: settings.attackStyleEnabled,
      openingBookEnabled: settings.openingBookEnabled,
      cloudBookEnabled: settings.cloudBookEnabled,
      ponderEnabled: settings.ponderEnabled,
      autoAnalyzeOnTurn: settings.autoAnalyzeOnTurn,
    },
    lastDecision: lastDecision
      ? {
          bestMove: lastDecision.analysis.bestMove,
          ponderMove: lastDecision.analysis.ponderMove,
          scoreText: formatScoreCompact(lastDecision.analysis.pvList[0]?.score),
          depth: lastDecision.analysis.pvList[0]?.depth ?? 0,
          pvMoves: lastDecision.analysis.pvList[0]?.pvMoves ?? [],
        }
      : null,
  };
}

function broadcastState(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:state-update', getFullStatePayload());
  }
}

async function initCoreSystem(): Promise<boolean> {
  if (engine) {
    await engine.close();
    engine = null;
  }
  const detected = autoDetectCoreResources();
  if (!settings.enginePath && detected.enginePath) settings.enginePath = detected.enginePath;
  if (!settings.nnuePath && detected.nnuePath) settings.nnuePath = detected.nnuePath;

  engine = new PikafishEngine({
    enginePath: settings.enginePath,
    nnuePath: settings.nnuePath,
    threads: settings.threads,
    hashMb: settings.hashMb,
    multiPv: 1,
  });

  decisionEngine = new MoveDecisionEngine(engine, book, cloudBook, store);

  if (!settings.enginePath) {
    broadcastState();
    return false;
  }

  const ok = await engine.initialize();
  broadcastState();
  return ok;
}

function isMajorPieceCaptured(fenBefore: string, uciMove: string): boolean {
  if (uciMove.length < 4) return false;
  const target = getPieceAtSquare(fenBefore, uciMove.slice(2, 4));
  if (!target) return false;
  const low = target.toLowerCase();
  return low === 'r' || low === 'c' || low === 'n';
}

function evaluateChatTriggersAfterDecision(
  fenBeforeMove: string,
  bestMove: string,
  decision: SearchDecision
): void {
  const topPv = decision.analysis.pvList[0];
  const score = topPv?.score;
  const curCp = score ? (score.isMate ? (score.score > 0 ? 10000 : -10000) : score.score) : null;

  if (curCp !== null) {
    if (curCp < minEvalCpInMatch) {
      minEvalCpInMatch = curCp;
    }
  }

  const nextFen = applyMove(fenBeforeMove, bestMove);
  const oppSideIsRed = extractTurnChar(fenBeforeMove) !== 'w';
  const givesCheck = nextFen ? isSideInCheck(nextFen, oppSideIsRed) : false;

  if ((score?.isMate && score.score > 0) || givesCheck) {
    scheduleAutoChat('CHECK_OR_MATE');
  } else if (minEvalCpInMatch <= -120 && curCp !== null && curCp >= 80) {
    minEvalCpInMatch = 0; // trigger once per comeback
    scheduleAutoChat('COMEBACK');
  } else if (prevEvalCpForChat !== null && curCp !== null && curCp - prevEvalCpForChat > 150) {
    scheduleAutoChat('OPP_BLUNDER');
  } else if (isMajorPieceCaptured(fenBeforeMove, bestMove)) {
    scheduleAutoChat('BIG_CAPTURE');
  }

  if (curCp !== null) {
    prevEvalCpForChat = curCp;
  }
}

async function runAnalysis(
  lastOppMove: string | null = null,
  wasCapture = false,
  allowAutoSend = true
): Promise<SearchDecision | null> {
  if (!decisionEngine || !engine) return null;
  if (isAnalyzing) return null;

  const st = store.getState();
  const fenSnapshot = st.currentFen;
  const versionSnapshot = st.version;
  const turnIsRed = extractTurnChar(fenSnapshot) === 'w';
  const ply = st.moveHistory.length;

  cancelPendingAutoMove();
  isAnalyzing = true;
  broadcastState();

  try {
    const decision = await decisionEngine.selectBestMove(
      {
        fen: fenSnapshot,
        mySideIsRed: turnIsRed,
        lastOpponentMove: lastOppMove,
        lastOpponentWasCapture: wasCapture,
        onPvUpdate: (pv, isBound) => {
          if (!isBound && pv.rank === 1 && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('engine:pv-update', {
              bestMove: pv.bestMove,
              depth: pv.depth,
              scoreText: formatScoreCompact(pv.score),
              pvMoves: pv.pvMoves,
            });
          }
        },
      },
      settings
    );

    lastDecision = decision;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('engine:decision', {
        bestMove: decision.analysis.bestMove,
        ponderMove: decision.analysis.ponderMove,
        scoreText: formatScoreCompact(decision.analysis.pvList[0]?.score),
        depth: decision.analysis.pvList[0]?.depth ?? 0,
        pvMoves: decision.analysis.pvList[0]?.pvMoves ?? [],
      });
    }

    const bestMove = decision.analysis.bestMove;
    const latest = store.getState();

    // Auto-Move via 100% Native WebSocket with Human-like Anti-AI Timing (NEVER 0ms)
    if (
      allowAutoSend &&
      settings.autoMoveEnabled &&
      bestMove &&
      bestMove.length >= 4 &&
      !latest.isSpectator &&
      latest.socketConnected &&
      latest.version === versionSnapshot &&
      store.canBotSearchOrMove() &&
      isLegalMoveStrict(latest.currentFen, bestMove, turnIsRed)
    ) {
      const topScore = decision.analysis.pvList[0]?.score;
      const evalSwing =
        topScore && !topScore.isMate && prevEvalCpForChat !== null
          ? Math.abs(topScore.score - prevEvalCpForChat)
          : 0;
      const { remainingWaitMs } = computeHumanMoveDelayMs({
        fen: fenSnapshot,
        moveUci: bestMove,
        ply,
        sourceTag: decision.sourceTag,
        searchElapsedMs: decision.elapsedMs,
        isCheck: isSideInCheck(fenSnapshot, turnIsRed),
        isMate: Boolean(topScore?.isMate),
        evalSwingCp: evalSwing,
      });

      isWaitingHumanDelay = true;
      broadcastState();

      pendingAutoMoveTimer = setTimeout(() => {
        pendingAutoMoveTimer = null;
        isWaitingHumanDelay = false;

        const nowState = store.getState();
        if (
          !settings.autoMoveEnabled ||
          nowState.isSpectator ||
          !nowState.socketConnected ||
          nowState.version !== versionSnapshot ||
          !store.canBotSearchOrMove()
        ) {
          broadcastState();
          return;
        }

        const wsPacket = socketBridge.buildMovePayload(bestMove);
        if (wsPacket && sendRawWebSocketPayload(wsPacket)) {
          const nextFen = applyMove(nowState.currentFen, bestMove);
          store.dispatch({
            type: 'SelfMoveOptimisticCommit',
            uci: bestMove,
            nextFen,
          });
          socketBridge.markOpponentTurnStarted(Date.now());
          autoChat.onTurnChanged();

          evaluateChatTriggersAfterDecision(fenSnapshot, bestMove, decision);

          if (decisionEngine && nextFen) {
            decisionEngine.startPostMovePrefetchAndPonder(
              nextFen,
              decision.analysis.ponderMove,
              settings
            );
          }
        }
        broadcastState();
      }, remainingWaitMs);
    }

    return decision;
  } catch {
    return null;
  } finally {
    isAnalyzing = false;
    broadcastState();
  }
}

function lockDownWebContents(wc: WebContents): void {
  if (!IS_PROD) return;

  wc.on('before-input-event', (event, input) => {
    const key = (input.key || '').toLowerCase();
    const isDevtoolsCombo =
      key === 'f12' ||
      ((input.control || input.meta) && input.shift && (key === 'i' || key === 'j' || key === 'c')) ||
      ((input.control || input.meta) && key === 'u');
    if (isDevtoolsCombo) {
      event.preventDefault();
    }
  });

  wc.on('devtools-opened', () => {
    wc.closeDevTools();
  });

  wc.on('context-menu', (event) => {
    event.preventDefault();
  });
}

function createWindow(): void {
  Menu.setApplicationMenu(null);

  mainWindow = new BrowserWindow({
    width: 1420,
    height: 900,
    minWidth: 1080,
    minHeight: 720,
    title: 'EM Chess PC',
    autoHideMenuBar: true,
    backgroundColor: '#0f141c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
      devTools: !IS_PROD,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  lockDownWebContents(mainWindow.webContents);

  mainWindow.webContents.on('will-attach-webview', (_event, webPreferences) => {
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = false;
    webPreferences.devTools = !IS_PROD;
  });

  const htmlPath = path.join(__dirname, '..', 'renderer', 'index.html');
  void mainWindow.loadFile(htmlPath);

  mainWindow.on('closed', () => {
    mainWindow = null;
    activeWebviewContents = null;
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle('app:get-state', () => getFullStatePayload());
  ipcMain.handle('app:get-webview-preload', () => {
    const rawPath = path.join(__dirname, 'webviewPreload.js');
    const unpackedPath = rawPath.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    const finalPath =
      unpackedPath !== rawPath && fs.existsSync(unpackedPath) ? unpackedPath : rawPath;
    return pathToFileURL(finalPath).href;
  });

  ipcMain.handle('engine:analyze-now', async () => {
    return runAnalysis(null, false, false);
  });

  ipcMain.handle('board:manual-move', async (_ev, uciMove: string) => {
    const st = store.getState();
    const turnIsRed = extractTurnChar(st.currentFen) === 'w';
    const mv = uciMove.trim().toLowerCase();
    if (!isLegalMoveStrict(st.currentFen, mv, turnIsRed)) {
      return { ok: false };
    }
    cancelPendingAutoMove();
    const wasCapture = isCaptureMove(st.currentFen, mv);
    const nextFen = applyMove(st.currentFen, mv);
    if (!nextFen) return { ok: false };

    const isOurMove = (turnIsRed ? 'w' : 'b') === st.myColor;
    if (isOurMove) {
      store.dispatch({ type: 'SelfMoveOptimisticCommit', uci: mv, nextFen });
      if (decisionEngine) {
        decisionEngine.startPostMovePrefetchAndPonder(
          nextFen,
          lastDecision?.analysis.ponderMove ?? null,
          settings
        );
      }
    } else {
      store.dispatch({ type: 'OpponentMoveIn', uciMove: mv, nextFen });
      if (settings.autoAnalyzeOnTurn && !st.isSpectator) {
        void runAnalysis(mv, wasCapture, true);
      }
    }
    broadcastState();
    return { ok: true, fen: nextFen };
  });

  ipcMain.handle('board:new-game', async () => {
    cancelPendingAutoMove();
    cancelPendingAutoChat();
    prevEvalCpForChat = null;
    minEvalCpInMatch = 0;
    autoChat.resetForNewMatch();
    store.dispatch({ type: 'MatchStarted', incrementMatchCount: true });
    decisionEngine?.resetForNewGame();
    cloudBook.clearCache();
    await engine?.newGame();
    lastDecision = null;
    broadcastState();
    if (settings.autoAnalyzeOnTurn && store.canBotSearchOrMove()) {
      void runAnalysis(null, false, true);
    }
    return { ok: true };
  });

  ipcMain.handle('board:toggle-side', (_ev, redBottom: boolean) => {
    cancelPendingAutoMove();
    store.dispatch({ type: 'ManualSideToggle', redBottom });
    broadcastState();
    return { ok: true };
  });

  ipcMain.handle('settings:update', async (_ev, partial: Record<string, unknown>) => {
    if (
      partial.strengthProfile === 'natural' ||
      partial.strengthProfile === 'master' ||
      partial.strengthProfile === 'max'
    ) {
      settings.strengthProfile = partial.strengthProfile;
    }
    if (typeof partial.searchModeKey === 'string') {
      settings.searchMode = resolveSearchMode(partial.searchModeKey);
    }
    if (typeof partial.autoMoveEnabled === 'boolean') {
      settings.autoMoveEnabled = partial.autoMoveEnabled;
      if (!partial.autoMoveEnabled) cancelPendingAutoMove();
    }
    if (typeof partial.autoChatEnabled === 'boolean') {
      settings.autoChatEnabled = partial.autoChatEnabled;
      if (!partial.autoChatEnabled) cancelPendingAutoChat();
    }
    if (
      partial.chatIntensity === 'low' ||
      partial.chatIntensity === 'medium' ||
      partial.chatIntensity === 'high'
    ) {
      settings.chatIntensity = partial.chatIntensity;
    }
    if (typeof partial.attackStyleEnabled === 'boolean') {
      settings.attackStyleEnabled = partial.attackStyleEnabled;
    }
    if (typeof partial.openingBookEnabled === 'boolean') {
      settings.openingBookEnabled = partial.openingBookEnabled;
      book.setEnabled(partial.openingBookEnabled);
    }
    if (typeof partial.cloudBookEnabled === 'boolean') {
      settings.cloudBookEnabled = partial.cloudBookEnabled;
      cloudBook.setEnabled(partial.cloudBookEnabled);
    }
    if (typeof partial.ponderEnabled === 'boolean') {
      settings.ponderEnabled = partial.ponderEnabled;
    }
    if (typeof partial.autoAnalyzeOnTurn === 'boolean') {
      settings.autoAnalyzeOnTurn = partial.autoAnalyzeOnTurn;
    }
    broadcastState();
    return { ok: true };
  });

  // Native WebView WebSocket IPC channels
  ipcMain.on('webview-ws:open', (ev) => {
    activeWebviewContents = ev.sender;
    socketBridge.onWebViewSocketOpen();
    broadcastState();
  });

  ipcMain.on('webview-ws:close', () => {
    cancelPendingAutoMove();
    cancelPendingAutoChat();
    socketBridge.onWebViewSocketClose();
    broadcastState();
  });

  ipcMain.on('webview-ws:frame', (ev, msg: WebViewFrameMessage) => {
    activeWebviewContents = ev.sender;
    socketBridge.handleWebViewFrame(msg);
  });

  ipcMain.on('webview-ws:inject-result', () => {
    // Handled silently in release mode
  });
}

function wireBridgeEvents(): void {
  store.subscribe(() => broadcastState());

  socketBridge.on('match-started', () => {
    cancelPendingAutoMove();
    cancelPendingAutoChat();
    prevEvalCpForChat = null;
    minEvalCpInMatch = 0;
    autoChat.resetForNewMatch();
    decisionEngine?.resetForNewGame();
    cloudBook.prefetchOpponentBranchesAsync(STARTPOS_FEN);
    void engine?.newGame();

    if (!store.getState().isSpectator) {
      scheduleAutoChat('OPENING');
      if (settings.autoAnalyzeOnTurn && store.canBotSearchOrMove()) {
        void runAnalysis(null, false, true);
      }
    }
  });

  socketBridge.on(
    'board-updated',
    (info: { lastOppMove: string | null; wasCapture: boolean }) => {
      autoChat.onTurnChanged();
      if (settings.autoAnalyzeOnTurn && store.canBotSearchOrMove()) {
        void runAnalysis(info.lastOppMove, info.wasCapture, true);
      }
    }
  );

  socketBridge.on('self-move', () => {
    cancelPendingAutoMove();
    autoChat.onTurnChanged();
    if (decisionEngine) {
      decisionEngine.startPostMovePrefetchAndPonder(
        store.getState().currentFen,
        lastDecision?.analysis.ponderMove ?? null,
        settings
      );
    }
  });

  socketBridge.on('game-ended', (info: { result?: GameResultKind }) => {
    cancelPendingAutoMove();
    if (store.getState().isSpectator) return;

    let endEvent: ChatEventKind | null = null;
    if (info.result === 'win') endEvent = 'WIN';
    else if (info.result === 'loss') endEvent = 'LOSS';
    else if (info.result === 'draw') endEvent = 'DRAW';
    else if (prevEvalCpForChat !== null) {
      if (prevEvalCpForChat >= 350) endEvent = 'WIN';
      else if (prevEvalCpForChat <= -350) endEvent = 'LOSS';
      else endEvent = 'DRAW';
    }
    if (endEvent) {
      scheduleAutoChat(endEvent);
    }
  });

  // Periodic check for slow opponent (> 25s thinking) to trigger natural chat
  oppSlowCheckInterval = setInterval(() => {
    if (!settings.autoChatEnabled) return;
    const st = store.getState();
    if (st.isSpectator || !st.matchActive || st.phase !== 'WAITING_OPPONENT') return;
    const started = socketBridge.getOpponentTurnStartMs();
    if (started > 0 && Date.now() - started >= 25000) {
      scheduleAutoChat('OPP_SLOW');
    }
  }, 4000);
}

app.on('web-contents-created', (_event, contents) => {
  lockDownWebContents(contents);
  if (contents.getType() === 'webview') {
    activeWebviewContents = contents;
  }
});

app.whenReady().then(async () => {
  const resources = autoDetectCoreResources();
  if (resources.bookPath) {
    book.loadFromFile(resources.bookPath, 'cache');
  }

  wireBridgeEvents();
  registerIpcHandlers();
  createWindow();

  await initCoreSystem();
  broadcastState();
});

app.on('window-all-closed', async () => {
  cancelPendingAutoMove();
  cancelPendingAutoChat();
  if (oppSlowCheckInterval) {
    clearInterval(oppSlowCheckInterval);
    oppSlowCheckInterval = null;
  }
  await socketBridge.close();
  await engine?.close();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
