/**
 * EM Chess PC — Electron Main Process
 *
 * Wires together:
 *  - PikafishEngine (native UCI + NNUE + Multi-Branch EcoPonder + SmartEarlyStop)
 *  - OpeningBookManager (assets/extreme_book.bin with bit-exact Zobrist hashing)
 *  - CloudBookPrefetcher (ChessDB HTTPS + 4-branch prefetch)
 *  - MoveDecisionEngine (1:1 playing-strategy pipeline from EM-Chess v3.9 APK)
 *  - SocketIoWebViewBridge (WebView Socket.IO / WebSocket capture — NO VPN)
 */

import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { CloudBookPrefetcher } from '../core/cloudBook';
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
import { applyMove, extractTurnChar, isCaptureMove, isLegalMoveStrict } from '../core/xiangqiRules';
import { SocketIoWebViewBridge, WebViewFrameMessage } from '../protocol/socketIoBridge';

let mainWindow: BrowserWindow | null = null;
const store = new MatchStore();
const book = new OpeningBookManager();
const cloudBook = new CloudBookPrefetcher();
const socketBridge = new SocketIoWebViewBridge(store);

let engine: PikafishEngine | null = null;
let decisionEngine: MoveDecisionEngine | null = null;
let isAnalyzing = false;
let lastDecision: SearchDecision | null = null;
let localHubPort = 0;

interface AppSettings extends DecisionSettings {
  autoAnalyzeOnTurn: boolean;
  threads: number;
  hashMb: number;
  enginePath: string;
  nnuePath: string;
}

const settings: AppSettings = {
  searchMode: resolveSearchMode('balanced'),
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

function autoDetectEngineFiles(): { enginePath: string; nnuePath: string } {
  const binNames =
    process.platform === 'win32'
      ? ['pikafish.exe', 'pikafish-avx2.exe', 'pikafish-bmi2.exe', 'pikafish-sse41-popcnt.exe']
      : ['pikafish', 'pikafish-avx2', 'pikafish-bmi2'];

  let foundBin = '';
  for (const name of binNames) {
    const p = resolveResourcePath('engine', name);
    if (fs.existsSync(p)) {
      foundBin = p;
      break;
    }
  }

  let foundNnue = '';
  const nnueCandidates = [
    resolveResourcePath('engine', 'pikafish.nnue'),
    resolveResourcePath('assets', 'pikafish.nnue'),
  ];
  for (const p of nnueCandidates) {
    if (fs.existsSync(p)) {
      foundNnue = p;
      break;
    }
  }

  return { enginePath: foundBin, nnuePath: foundNnue };
}

function pushLog(message: string): void {
  const stamped = `[${new Date().toLocaleTimeString()}] ${message}`;
  mainWindow?.webContents.send('app:log', stamped);
}

function getFullStatePayload() {
  return {
    match: store.getState(),
    book: book.getActiveBookInfo(),
    engine: {
      ready: engine?.isReady() ?? false,
      nnueActive: engine?.isNnueActive() ?? false,
      nnueInfo: engine?.getNnueInfo() ?? null,
      lastError: engine?.getLastError() ?? null,
      threads: engine?.getActiveThreads() ?? settings.threads,
      hashMb: engine?.getConfig().hashMb ?? settings.hashMb,
      enginePath: settings.enginePath,
      nnuePath: settings.nnuePath,
      isAnalyzing,
    },
    settings: {
      searchModeKey: settings.searchMode.key,
      attackStyleEnabled: settings.attackStyleEnabled,
      openingBookEnabled: settings.openingBookEnabled,
      cloudBookEnabled: settings.cloudBookEnabled,
      ponderEnabled: settings.ponderEnabled,
      autoAnalyzeOnTurn: settings.autoAnalyzeOnTurn,
      threads: settings.threads,
      hashMb: settings.hashMb,
    },
    socket: {
      activeUrl: socketBridge.getActiveUrl(),
      localHubPort,
    },
    lastDecision,
  };
}

function broadcastState(): void {
  mainWindow?.webContents.send('app:state-update', getFullStatePayload());
}

async function initEngine(): Promise<boolean> {
  if (engine) {
    await engine.close();
    engine = null;
  }
  const detected = autoDetectEngineFiles();
  if (!settings.enginePath && detected.enginePath) settings.enginePath = detected.enginePath;
  if (!settings.nnuePath && detected.nnuePath) settings.nnuePath = detected.nnuePath;

  engine = new PikafishEngine({
    enginePath: settings.enginePath,
    nnuePath: settings.nnuePath,
    threads: settings.threads,
    hashMb: settings.hashMb,
    multiPv: 1,
  });

  engine.on('log', (line: string) => pushLog(`[Pikafish] ${line}`));
  decisionEngine = new MoveDecisionEngine(engine, book, cloudBook, store);

  if (!settings.enginePath) {
    pushLog(
      'Chưa thấy binary Pikafish trong thư mục engine/. Chạy "npm run setup:engine" hoặc chọn file pikafish.exe trong giao diện.'
    );
    broadcastState();
    return false;
  }

  const ok = await engine.initialize();
  broadcastState();
  return ok;
}

async function runAnalysis(lastOppMove: string | null = null, wasCapture = false): Promise<SearchDecision | null> {
  if (!decisionEngine || !engine) return null;
  if (isAnalyzing) return null;

  const st = store.getState();
  const turnIsRed = extractTurnChar(st.currentFen) === 'w';
  isAnalyzing = true;
  broadcastState();

  try {
    const decision = await decisionEngine.selectBestMove(
      {
        fen: st.currentFen,
        mySideIsRed: turnIsRed,
        lastOpponentMove: lastOppMove,
        lastOpponentWasCapture: wasCapture,
        onPvUpdate: (pv, isBound) => {
          if (!isBound && pv.rank === 1) {
            mainWindow?.webContents.send('engine:pv-update', {
              bestMove: pv.bestMove,
              depth: pv.depth,
              scoreText: formatScoreCompact(pv.score),
              nps: pv.nps,
              pvMoves: pv.pvMoves,
            });
          }
        },
      },
      settings
    );

    lastDecision = decision;
    mainWindow?.webContents.send('engine:decision', decision);
    socketBridge.broadcastAnalysis({
      fen: st.currentFen,
      bestMove: decision.analysis.bestMove,
      ponderMove: decision.analysis.ponderMove,
      sourceTag: decision.sourceTag,
      score: decision.analysis.pvList[0]?.score ?? null,
      depth: decision.analysis.pvList[0]?.depth ?? 0,
      elapsedMs: decision.elapsedMs,
    });

    const topPv = decision.analysis.pvList[0];
    pushLog(
      `[${decision.sourceTag}] Best=${decision.analysis.bestMove || '--'} | Eval=${formatScoreCompact(
        topPv?.score
      )} | d=${topPv?.depth ?? 0} | ${decision.elapsedMs}ms | nps=${decision.nps}`
    );

    return decision;
  } catch (err) {
    pushLog(`Lỗi phân tích: ${(err as Error).message}`);
    return null;
  } finally {
    isAnalyzing = false;
    broadcastState();
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1420,
    height: 900,
    minWidth: 1080,
    minHeight: 720,
    title: 'EM Chess PC v3.9 — WebView Socket.IO + Pikafish Strategy',
    backgroundColor: '#0f141c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });

  const htmlPath = path.join(__dirname, '..', 'renderer', 'index.html');
  void mainWindow.loadFile(htmlPath);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle('app:get-state', () => getFullStatePayload());
  ipcMain.handle('app:get-webview-preload', () => {
    const rawPath = path.join(__dirname, 'webviewPreload.js');
    const unpackedPath = rawPath.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    const finalPath = unpackedPath !== rawPath && fs.existsSync(unpackedPath) ? unpackedPath : rawPath;
    return pathToFileURL(finalPath).href;
  });

  ipcMain.handle('engine:analyze-now', async () => {
    return runAnalysis();
  });

  ipcMain.handle('board:manual-move', async (_ev, uciMove: string) => {
    const st = store.getState();
    const turnIsRed = extractTurnChar(st.currentFen) === 'w';
    const mv = uciMove.trim().toLowerCase();
    if (!isLegalMoveStrict(st.currentFen, mv, turnIsRed)) {
      return { ok: false, error: `Nước đi không hợp lệ: ${mv}` };
    }
    const wasCapture = isCaptureMove(st.currentFen, mv);
    const nextFen = applyMove(st.currentFen, mv);
    if (!nextFen) return { ok: false, error: 'Không thể áp dụng nước đi' };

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
      if (settings.autoAnalyzeOnTurn) {
        void runAnalysis(mv, wasCapture);
      }
    }
    broadcastState();
    return { ok: true, fen: nextFen };
  });

  ipcMain.handle('board:set-fen', async (_ev, fen: string) => {
    const trimmed = fen.trim();
    const turn = extractTurnChar(trimmed);
    store.dispatch({
      type: 'BoardSync',
      redBottom: store.getState().redBottom,
      syncedFen: trimmed,
      turn,
      resetHistory: true,
      reason: 'MANUAL_FEN',
    });
    decisionEngine?.resetForNewGame();
    broadcastState();
    return { ok: true };
  });

  ipcMain.handle('board:new-game', async () => {
    store.dispatch({ type: 'MatchStarted', incrementMatchCount: true });
    decisionEngine?.resetForNewGame();
    cloudBook.clearCache();
    await engine?.newGame();
    lastDecision = null;
    broadcastState();
    if (settings.autoAnalyzeOnTurn && store.getState().myColor === 'w') {
      void runAnalysis();
    }
    return { ok: true };
  });

  ipcMain.handle('board:toggle-side', (_ev, redBottom: boolean) => {
    store.dispatch({ type: 'ManualSideToggle', redBottom });
    broadcastState();
    return { ok: true };
  });

  ipcMain.handle('settings:update', async (_ev, partial: Record<string, unknown>) => {
    if (typeof partial.searchModeKey === 'string') {
      settings.searchMode = resolveSearchMode(partial.searchModeKey);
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
    let engineOptsChanged = false;
    if (typeof partial.threads === 'number' && partial.threads >= 1) {
      settings.threads = Math.floor(partial.threads);
      engineOptsChanged = true;
    }
    if (typeof partial.hashMb === 'number' && partial.hashMb >= 32) {
      settings.hashMb = Math.floor(partial.hashMb);
      engineOptsChanged = true;
    }
    if (engineOptsChanged && engine) {
      await engine.updateOptions(settings.threads, settings.hashMb);
    }
    broadcastState();
    return { ok: true };
  });

  ipcMain.handle('engine:select-binary', async () => {
    const res = await dialog.showOpenDialog({
      title: 'Chọn file thực thi Pikafish (pikafish.exe / pikafish)',
      properties: ['openFile'],
    });
    if (res.canceled || res.filePaths.length === 0) return { ok: false };
    settings.enginePath = res.filePaths[0];
    const ok = await initEngine();
    return { ok, path: settings.enginePath };
  });

  ipcMain.handle('engine:select-nnue', async () => {
    const res = await dialog.showOpenDialog({
      title: 'Chọn file mạng nơ-ron NNUE (pikafish.nnue)',
      filters: [{ name: 'NNUE Network', extensions: ['nnue'] }],
      properties: ['openFile'],
    });
    if (res.canceled || res.filePaths.length === 0) return { ok: false };
    settings.nnuePath = res.filePaths[0];
    const ok = await initEngine();
    return { ok, path: settings.nnuePath };
  });

  ipcMain.handle('book:select-file', async () => {
    const res = await dialog.showOpenDialog({
      title: 'Chọn file Opening Book (.bin)',
      filters: [{ name: 'Opening Book', extensions: ['bin'] }],
      properties: ['openFile'],
    });
    if (res.canceled || res.filePaths.length === 0) return { ok: false };
    const loaded = book.loadFromFile(res.filePaths[0]);
    broadcastState();
    return { ok: loaded, info: book.getActiveBookInfo() };
  });

  ipcMain.handle('socketio:connect', (_ev, url: string) => {
    socketBridge.connectExternalSocketIo(url);
    return { ok: true };
  });

  ipcMain.handle('socketio:disconnect', () => {
    socketBridge.disconnectExternalSocketIo();
    broadcastState();
    return { ok: true };
  });

  // WebView Socket.IO / WebSocket preload messages (replaces Android VPN capture)
  ipcMain.on('webview-ws:open', (_ev, payload: { url: string }) => {
    socketBridge.onWebViewSocketOpen(payload.url);
    broadcastState();
  });

  ipcMain.on('webview-ws:close', (_ev, payload: { url: string }) => {
    socketBridge.onWebViewSocketClose(payload.url);
    broadcastState();
  });

  ipcMain.on('webview-ws:frame', (_ev, msg: WebViewFrameMessage) => {
    socketBridge.handleWebViewFrame(msg);
  });
}

function wireBridgeEvents(): void {
  store.subscribe(() => broadcastState());

  socketBridge.on('log', (line: string) => pushLog(line));
  socketBridge.on('frame', (frameLog: unknown) => {
    mainWindow?.webContents.send('socketio:frame', frameLog);
  });

  socketBridge.on('match-started', () => {
    decisionEngine?.resetForNewGame();
    cloudBook.prefetchOpponentBranchesAsync(STARTPOS_FEN);
    void engine?.newGame();
    if (settings.autoAnalyzeOnTurn && store.canBotSearchOrMove()) {
      void runAnalysis();
    }
  });

  socketBridge.on(
    'board-updated',
    (info: { lastOppMove: string | null; wasCapture: boolean }) => {
      if (settings.autoAnalyzeOnTurn && store.canBotSearchOrMove()) {
        void runAnalysis(info.lastOppMove, info.wasCapture);
      }
    }
  );

  socketBridge.on('self-move', () => {
    if (decisionEngine) {
      decisionEngine.startPostMovePrefetchAndPonder(
        store.getState().currentFen,
        lastDecision?.analysis.ponderMove ?? null,
        settings
      );
    }
  });
}

app.whenReady().then(async () => {
  const bookPath = resolveResourcePath('assets', 'extreme_book.bin');
  if (book.loadFromFile(bookPath, 'extreme_book.bin')) {
    const info = book.getActiveBookInfo();
    console.log(`Loaded ${info.sourceLabel}: ${info.entryCount} entries`);
  }

  wireBridgeEvents();
  registerIpcHandlers();
  createWindow();

  localHubPort = await socketBridge.startLocalSocketIoHub(18091);
  await initEngine();
  broadcastState();
});

app.on('window-all-closed', async () => {
  await socketBridge.close();
  await engine?.close();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
