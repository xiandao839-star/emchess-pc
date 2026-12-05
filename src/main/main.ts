/**
 * EM Chess PC — Electron Main Process (Stealth Pro Edition)
 *
 * - 100% Native WebSocket transport via WebView preload hook (NO VPN, NO DOM move clicks).
 * - Automatic side & spectator detection, clean new-game board/HUD reset, direct Move 1 WS injection.
 * - Persistent user settings (CPU Threads, Memory MB, strength profile, toggles).
 * - Network-level Electron Ad Blocker on WebView session + preload CSS/popup cleaner.
 * - Production lockdown + Hidden Debug Mode (Ctrl+Shift+D / triple-click logo) with live IN/OUT inspector.
 */

import { app, BrowserWindow, clipboard, ipcMain, Menu, session, WebContents } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import {
  AutoChatGenerator,
  ChatEventKind,
  ChatIntensity,
  CustomChatMilestone,
  detectCustomChatMilestoneForPly,
} from '../core/autoChatGenerator';
import { AutoFlowController } from '../core/autoFlowController';
import { CloudBookPrefetcher } from '../core/cloudBook';
import { DebugRingBuffer, formatDebugFilename } from '../core/debugRingBuffer';
import { SharedEnginePool } from '../core/enginePool';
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
import {
  HeadlessMultiSessionRunner,
  HeadlessRuntimeSettings,
} from '../protocol/headlessRunner';
import {
  DebugFrameRecord,
  SocketIoWebViewBridge,
  WebViewFrameMessage,
} from '../protocol/socketIoBridge';
import { GameResultKind } from '../protocol/zigaProtocol';

const IS_PROD = app.isPackaged || process.env.EMCHESS_PROD === '1';
const GAME_HOME_URL = 'https://zigavn.com/';

if (IS_PROD) {
  const noop = () => undefined;
  console.log = noop;
  console.info = noop;
  console.debug = noop;
  console.warn = noop;
  console.error = noop;
}

const AD_BLOCK_HOST_PATTERNS: readonly string[] = [
  'googlesyndication.com',
  'doubleclick.net',
  'googleadservices.com',
  'adservice.google.com',
  'adservice.google.com.vn',
  'adtrafficquality.google',
  'pagead2.googlesyndication.com',
  'tpc.googlesyndication.com',
  'adnxs.com',
  'adsrvr.org',
  'taboola.com',
  'outbrain.com',
  'mgid.com',
  'popads.net',
  'propellerads.com',
  'criteo.com',
  'criteo.net',
  'rubiconproject.com',
  'pubmatic.com',
  'openx.net',
  'amazon-adsystem.com',
  'adroll.com',
  'scorecardresearch.com',
  'admicro.vn',
  'adtima.vn',
  'eclick.vn',
  'ants.vn',
  'novanet.vn',
  'geniee.jp',
];

let mainWindow: BrowserWindow | null = null;
let activeWebviewContents: WebContents | null = null;
let debugModeEnabled = false;

const store = new MatchStore();
const book = new OpeningBookManager();
const cloudBook = new CloudBookPrefetcher();
const socketBridge = new SocketIoWebViewBridge(store);
const autoChat = new AutoChatGenerator();
const debugRingBuffer = new DebugRingBuffer(1000);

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
  customChatPresetsText: string;
  chatCooldownSec: number;
  autoFlowEnabled: boolean;
  autoResetSessionEnabled: boolean;
  headlessSessionCount: number;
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
  customChatPresetsText: '',
  chatCooldownSec: 20,
  autoFlowEnabled: false,
  autoResetSessionEnabled: false,
  headlessSessionCount: 2,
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

function getHeadlessRuntimeSettings(): HeadlessRuntimeSettings {
  return {
    searchMode: settings.searchMode,
    strengthProfile: settings.strengthProfile,
    attackStyleEnabled: settings.attackStyleEnabled,
    openingBookEnabled: settings.openingBookEnabled,
    cloudBookEnabled: settings.cloudBookEnabled,
    ponderEnabled: false,
    autoMoveEnabled: settings.autoMoveEnabled,
    autoChatEnabled: settings.autoChatEnabled,
    chatIntensity: settings.chatIntensity,
    customChatPresetsText: settings.customChatPresetsText,
    chatCooldownSec: settings.chatCooldownSec,
    autoFlowEnabled: settings.autoFlowEnabled,
    autoResetSessionEnabled: settings.autoResetSessionEnabled,
  };
}

const sharedEnginePool = new SharedEnginePool(() => engine, book, cloudBook);
const headlessRunner = new HeadlessMultiSessionRunner(
  sharedEnginePool,
  getHeadlessRuntimeSettings()
);
let mainAutoFlow: AutoFlowController | null = null;

function syncAutomationSettings(): void {
  autoChat.setCustomPresets(settings.customChatPresetsText);
  autoChat.setCustomCooldownMs(settings.chatCooldownSec * 1000);
  mainAutoFlow?.updateSettings({
    autoFlowEnabled: settings.autoFlowEnabled,
    autoResetSessionEnabled: settings.autoResetSessionEnabled,
  });
  headlessRunner.updateSettings(getHeadlessRuntimeSettings());
}

function getPrefsFilePath(): string {
  return path.join(app.getPath('userData'), 'prefs.json');
}

function loadSavedPreferences(): void {
  try {
    const p = getPrefsFilePath();
    if (!fs.existsSync(p)) return;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>;
    if (
      raw.strengthProfile === 'natural' ||
      raw.strengthProfile === 'master' ||
      raw.strengthProfile === 'max'
    ) {
      settings.strengthProfile = raw.strengthProfile;
    }
    if (typeof raw.searchModeKey === 'string') {
      settings.searchMode = resolveSearchMode(raw.searchModeKey);
    }
    if (typeof raw.autoMoveEnabled === 'boolean') settings.autoMoveEnabled = raw.autoMoveEnabled;
    if (typeof raw.autoChatEnabled === 'boolean') settings.autoChatEnabled = raw.autoChatEnabled;
    if (raw.chatIntensity === 'low' || raw.chatIntensity === 'medium' || raw.chatIntensity === 'high') {
      settings.chatIntensity = raw.chatIntensity;
    }
    if (typeof raw.customChatPresetsText === 'string') {
      settings.customChatPresetsText = raw.customChatPresetsText;
    }
    if (typeof raw.chatCooldownSec === 'number' && Number.isFinite(raw.chatCooldownSec)) {
      settings.chatCooldownSec = Math.max(5, Math.min(120, Math.round(raw.chatCooldownSec)));
    }
    if (typeof raw.autoFlowEnabled === 'boolean') settings.autoFlowEnabled = raw.autoFlowEnabled;
    if (typeof raw.autoResetSessionEnabled === 'boolean') {
      settings.autoResetSessionEnabled = raw.autoResetSessionEnabled;
    }
    if (typeof raw.headlessSessionCount === 'number' && Number.isFinite(raw.headlessSessionCount)) {
      settings.headlessSessionCount = Math.max(1, Math.min(20, Math.floor(raw.headlessSessionCount)));
    }
    if (typeof raw.attackStyleEnabled === 'boolean') settings.attackStyleEnabled = raw.attackStyleEnabled;
    if (typeof raw.openingBookEnabled === 'boolean') settings.openingBookEnabled = raw.openingBookEnabled;
    if (typeof raw.cloudBookEnabled === 'boolean') settings.cloudBookEnabled = raw.cloudBookEnabled;
    if (typeof raw.ponderEnabled === 'boolean') settings.ponderEnabled = raw.ponderEnabled;
    if (typeof raw.autoAnalyzeOnTurn === 'boolean') settings.autoAnalyzeOnTurn = raw.autoAnalyzeOnTurn;
    if (typeof raw.threads === 'number' && raw.threads >= 1 && raw.threads <= 64) {
      settings.threads = Math.floor(raw.threads);
    }
    if (typeof raw.hashMb === 'number' && raw.hashMb >= 32 && raw.hashMb <= 2048) {
      settings.hashMb = Math.floor(raw.hashMb);
    }
  } catch {
    // Ignore corrupted preference file
  }
}

function savePreferences(): void {
  try {
    const payload = {
      strengthProfile: settings.strengthProfile,
      searchModeKey: settings.searchMode.key,
      autoMoveEnabled: settings.autoMoveEnabled,
      autoChatEnabled: settings.autoChatEnabled,
      chatIntensity: settings.chatIntensity,
      customChatPresetsText: settings.customChatPresetsText,
      chatCooldownSec: settings.chatCooldownSec,
      autoFlowEnabled: settings.autoFlowEnabled,
      autoResetSessionEnabled: settings.autoResetSessionEnabled,
      headlessSessionCount: settings.headlessSessionCount,
      attackStyleEnabled: settings.attackStyleEnabled,
      openingBookEnabled: settings.openingBookEnabled,
      cloudBookEnabled: settings.cloudBookEnabled,
      ponderEnabled: settings.ponderEnabled,
      autoAnalyzeOnTurn: settings.autoAnalyzeOnTurn,
      threads: settings.threads,
      hashMb: settings.hashMb,
    };
    fs.mkdirSync(path.dirname(getPrefsFilePath()), { recursive: true });
    fs.writeFileSync(getPrefsFilePath(), JSON.stringify(payload, null, 2), 'utf8');
  } catch {
    // Ignore disk write errors
  }
}

function installNetworkAdBlocker(): void {
  const sessions = [session.fromPartition('persist:emchess'), session.defaultSession];
  for (const sess of sessions) {
    sess.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      try {
        const host = new URL(details.url).hostname.toLowerCase();
        const blocked = AD_BLOCK_HOST_PATTERNS.some(
          (pat) => host === pat || host.endsWith('.' + pat)
        );
        if (blocked) {
          callback({ cancel: true });
          return;
        }
      } catch {
        // Ignore malformed URLs
      }
      callback({ cancel: false });
    });
  }
}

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

function clearLastDecisionUi(): void {
  lastDecision = null;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('engine:decision', null);
  }
}

function recordSystemDebug(rawPreview: string, parsedEvent: string): void {
  const snap = socketBridge.getDebugSnapshot();
  const line = debugRingBuffer.push({
    timestamp: Date.now(),
    direction: 'SYS',
    isBinary: false,
    size: 0,
    rawPreview,
    parsedEvent,
    phase: snap.phase,
    mySide: snap.mySide,
    turn: snap.turn,
    roomId: snap.roomId,
  });
  if (debugModeEnabled && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('debug:line', line);
  }
}

function sendRawWebSocketPayload(payload: { isBinary: boolean; base64?: string; text?: string }): boolean {
  if (!activeWebviewContents || activeWebviewContents.isDestroyed()) {
    return false;
  }
  activeWebviewContents.send('webview-ws:inject-send', payload);
  return true;
}

function enqueueMainChatText(text: string): void {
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

function scheduleAutoChat(event: ChatEventKind, force = false): void {
  if (!settings.autoChatEnabled) return;
  if (autoChat.hasCustomPresets()) return;
  const st = store.getState();
  if (st.isSpectator || !st.socketConnected) return;

  const text = autoChat.maybeGenerate(event, settings.chatIntensity, { force });
  if (!text) return;

  enqueueMainChatText(text);
}

function scheduleCustomMilestoneChat(milestone: CustomChatMilestone): void {
  if (!settings.autoChatEnabled || !autoChat.hasCustomPresets()) return;
  const st = store.getState();
  if (st.isSpectator || !st.socketConnected) return;

  const text = autoChat.maybeGenerateForMilestone(milestone, settings.chatIntensity);
  if (!text) return;

  enqueueMainChatText(text);
}

function maybeTriggerCustomMilestoneForCurrentPly(): void {
  if (!settings.autoChatEnabled || !autoChat.hasCustomPresets()) return;
  const st = store.getState();
  if (!st.matchActive || st.isSpectator || !st.socketConnected) return;
  const milestone = detectCustomChatMilestoneForPly(st.moveHistory.length);
  if (milestone) {
    scheduleCustomMilestoneChat(milestone);
  }
}

async function performMainGuestSessionReset(): Promise<void> {
  cancelPendingAutoMove();
  cancelPendingAutoChat();
  mainAutoFlow?.cancelAll();
  clearLastDecisionUi();
  prevEvalCpForChat = null;
  minEvalCpInMatch = 0;
  autoChat.resetForNewMatch();

  recordSystemDebug('clearing guest cookies/storage & reconnecting', 'SESSION_RESET');

  if (activeWebviewContents && !activeWebviewContents.isDestroyed()) {
    try {
      activeWebviewContents.send('webview-ws:reset-session');
    } catch {
      // ignore if guest already navigating
    }
  }

  try {
    const guestSession = session.fromPartition('persist:emchess');
    await guestSession.clearStorageData({
      storages: ['cookies', 'localstorage', 'indexdb', 'websql', 'cachestorage', 'serviceworkers'],
    });
    await guestSession.clearCache();
  } catch {
    // ignore storage clear error
  }

  socketBridge.resetSession();
  broadcastState();

  if (activeWebviewContents && !activeWebviewContents.isDestroyed()) {
    try {
      await activeWebviewContents.loadURL(GAME_HOME_URL);
    } catch {
      // ignore navigation abort
    }
  }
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
      hearts: match.hearts,
      sessionResetCount: match.sessionResetCount,
    },
    system: {
      ready: engine?.isReady() ?? false,
      busy: isAnalyzing || isWaitingHumanDelay,
      thinking: isWaitingHumanDelay,
      maxCpu: Math.max(1, os.cpus().length),
    },
    settings: {
      strengthProfile: settings.strengthProfile,
      searchModeKey: settings.searchMode.key,
      autoMoveEnabled: settings.autoMoveEnabled,
      autoChatEnabled: settings.autoChatEnabled,
      chatIntensity: settings.chatIntensity,
      customChatPresetsText: settings.customChatPresetsText,
      chatCooldownSec: settings.chatCooldownSec,
      autoFlowEnabled: settings.autoFlowEnabled,
      autoResetSessionEnabled: settings.autoResetSessionEnabled,
      headlessSessionCount: settings.headlessSessionCount,
      attackStyleEnabled: settings.attackStyleEnabled,
      openingBookEnabled: settings.openingBookEnabled,
      cloudBookEnabled: settings.cloudBookEnabled,
      ponderEnabled: settings.ponderEnabled,
      autoAnalyzeOnTurn: settings.autoAnalyzeOnTurn,
      threads: settings.threads,
      hashMb: settings.hashMb,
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

function broadcastDebugStatus(): void {
  if (!debugModeEnabled || !mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('debug:status', socketBridge.getDebugSnapshot());
}

function broadcastHeadlessStats(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('headless:stats', headlessRunner.getStats());
  }
}

function broadcastState(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:state-update', getFullStatePayload());
  }
  broadcastDebugStatus();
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

  if (curCp !== null && curCp < minEvalCpInMatch) {
    minEvalCpInMatch = curCp;
  }

  const nextFen = applyMove(fenBeforeMove, bestMove);
  const oppSideIsRed = extractTurnChar(fenBeforeMove) !== 'w';
  const givesCheck = nextFen ? isSideInCheck(nextFen, oppSideIsRed) : false;

  if ((score?.isMate && score.score > 0) || givesCheck) {
    scheduleAutoChat('CHECK_OR_MATE');
  } else if (minEvalCpInMatch <= -120 && curCp !== null && curCp >= 80) {
    minEvalCpInMatch = 0;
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

    // Abort stale decision if a new game or board reset occurred during analysis
    const latest = store.getState();
    if (latest.version !== versionSnapshot) {
      return null;
    }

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

    // Auto-Move via 100% Native WebSocket (works on Move 1 with zero bait move, NEVER 0ms)
    if (
      allowAutoSend &&
      settings.autoMoveEnabled &&
      bestMove &&
      bestMove.length >= 4 &&
      !latest.isSpectator &&
      latest.socketConnected &&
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
          maybeTriggerCustomMilestoneForCurrentPly();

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
    if (isDevtoolsCombo && !debugModeEnabled) {
      event.preventDefault();
    }
  });

  wc.on('devtools-opened', () => {
    if (!debugModeEnabled) {
      wc.closeDevTools();
    }
  });

  wc.on('context-menu', (event) => {
    if (!debugModeEnabled) {
      event.preventDefault();
    }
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
      devTools: true, // Guarded dynamically by lockDownWebContents until Hidden Debug Mode is unlocked
    },
  });

  mainWindow.setMenuBarVisibility(false);
  lockDownWebContents(mainWindow.webContents);

  mainWindow.webContents.on('will-attach-webview', (_event, webPreferences) => {
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = false;
    webPreferences.devTools = true;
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
    clearLastDecisionUi();
    prevEvalCpForChat = null;
    minEvalCpInMatch = 0;
    autoChat.resetForNewMatch();
    store.dispatch({ type: 'MatchStarted', incrementMatchCount: true });
    decisionEngine?.resetForNewGame();
    cloudBook.clearCache();
    await engine?.newGame();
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
    if (settings.autoAnalyzeOnTurn && store.canBotSearchOrMove()) {
      void runAnalysis(null, false, true);
    }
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
    if (typeof partial.customChatPresetsText === 'string') {
      settings.customChatPresetsText = partial.customChatPresetsText;
    }
    if (typeof partial.chatCooldownSec === 'number' && Number.isFinite(partial.chatCooldownSec)) {
      settings.chatCooldownSec = Math.max(5, Math.min(120, Math.round(partial.chatCooldownSec)));
    }
    if (typeof partial.autoFlowEnabled === 'boolean') {
      settings.autoFlowEnabled = partial.autoFlowEnabled;
    }
    if (typeof partial.autoResetSessionEnabled === 'boolean') {
      settings.autoResetSessionEnabled = partial.autoResetSessionEnabled;
    }
    if (
      typeof partial.headlessSessionCount === 'number' &&
      Number.isFinite(partial.headlessSessionCount)
    ) {
      settings.headlessSessionCount = Math.max(1, Math.min(20, Math.floor(partial.headlessSessionCount)));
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

    let coreOptsChanged = false;
    if (typeof partial.threads === 'number' && Number.isFinite(partial.threads)) {
      const clamped = Math.max(1, Math.min(64, Math.floor(partial.threads)));
      if (clamped !== settings.threads) {
        settings.threads = clamped;
        coreOptsChanged = true;
      }
    }
    if (typeof partial.hashMb === 'number' && Number.isFinite(partial.hashMb)) {
      const clamped = Math.max(32, Math.min(2048, Math.floor(partial.hashMb)));
      if (clamped !== settings.hashMb) {
        settings.hashMb = clamped;
        coreOptsChanged = true;
      }
    }

    syncAutomationSettings();
    savePreferences();
    if (coreOptsChanged && engine) {
      await engine.updateOptions(settings.threads, settings.hashMb);
    }
    broadcastState();
    return { ok: true };
  });

  ipcMain.handle('session:reset', async () => {
    await performMainGuestSessionReset();
    return { ok: true };
  });

  // Headless Multi-Session Runner IPC
  ipcMain.handle('headless:get-stats', () => headlessRunner.getStats());
  ipcMain.handle('headless:start', (_ev, count: number) => {
    const clamped = Math.max(1, Math.min(20, Math.floor(Number(count)) || settings.headlessSessionCount));
    settings.headlessSessionCount = clamped;
    savePreferences();
    headlessRunner.updateSettings(getHeadlessRuntimeSettings());
    const stats = headlessRunner.start(clamped);
    recordSystemDebug(`count=${clamped} endpoint=${headlessRunner.getEndpointUrl() ? 'ready' : 'waiting'}`, 'HEADLESS_START');
    broadcastState();
    broadcastHeadlessStats();
    return stats;
  });
  ipcMain.handle('headless:stop', () => {
    const stats = headlessRunner.stop();
    recordSystemDebug('stopped all headless sessions', 'HEADLESS_STOP');
    broadcastHeadlessStats();
    return stats;
  });

  // Hidden Black-Box Debug Mode IPC (100% RAM ring buffer until explicitly exported)
  ipcMain.handle('debug:set-mode', (_ev, enabled: boolean) => {
    debugModeEnabled = Boolean(enabled);
    if (!debugModeEnabled) {
      if (activeWebviewContents && !activeWebviewContents.isDestroyed()) {
        activeWebviewContents.closeDevTools();
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.closeDevTools();
      }
      return { ok: true, enabled: false, history: [], status: null };
    }
    const status = socketBridge.getDebugSnapshot();
    broadcastDebugStatus();
    return {
      ok: true,
      enabled: true,
      history: debugRingBuffer.getAll(),
      status,
    };
  });

  ipcMain.handle('debug:copy-log', () => {
    const text = debugRingBuffer.getText();
    clipboard.writeText(text);
    return { ok: true, count: debugRingBuffer.size() };
  });

  ipcMain.handle('debug:save-log', () => {
    const filename = formatDebugFilename(new Date());
    const preferredDirs: string[] = [];
    if (process.env.PORTABLE_EXECUTABLE_DIR) {
      preferredDirs.push(process.env.PORTABLE_EXECUTABLE_DIR);
    }
    try {
      preferredDirs.push(app.getPath('desktop'));
    } catch {
      // ignore
    }
    preferredDirs.push(app.getPath('userData'));

    const header = [
      `# EM Chess PC Black-Box Snapshot (${new Date().toISOString()})`,
      `# Status: ${JSON.stringify(socketBridge.getDebugSnapshot())}`,
      `# Total Entries: ${debugRingBuffer.size()}`,
      '',
    ].join('\n');
    const content = header + debugRingBuffer.getText() + '\n';

    for (const dir of preferredDirs) {
      try {
        if (!dir) continue;
        fs.mkdirSync(dir, { recursive: true });
        const target = path.join(dir, filename);
        fs.writeFileSync(target, content, 'utf8');
        return { ok: true, filePath: target, filename, count: debugRingBuffer.size() };
      } catch {
        // try next directory
      }
    }
    return { ok: false, filePath: '', filename, count: 0 };
  });

  ipcMain.handle('debug:clear-buffer', () => {
    debugRingBuffer.clear();
    return { ok: true };
  });

  ipcMain.handle('debug:open-inspector', () => {
    if (!debugModeEnabled) return { ok: false };
    if (activeWebviewContents && !activeWebviewContents.isDestroyed()) {
      activeWebviewContents.openDevTools({ mode: 'detach' });
      return { ok: true };
    }
    return { ok: false };
  });

  // Native WebView WebSocket IPC channels
  ipcMain.on('webview-ws:open', (ev, payload?: { url?: string }) => {
    activeWebviewContents = ev.sender;
    if (payload?.url && /^wss?:\/\//i.test(payload.url)) {
      const low = payload.url.toLowerCase();
      if (
        low.includes('ziga') ||
        low.includes('chess') ||
        low.includes('game') ||
        low.includes('socket.io') ||
        !headlessRunner.getEndpointUrl()
      ) {
        headlessRunner.setEndpointUrl(payload.url);
      }
    }
    socketBridge.onWebViewSocketOpen();
    recordSystemDebug(payload?.url ? `url=${payload.url}` : 'ws-open', 'WS_OPEN');
    broadcastState();
  });

  ipcMain.on('webview-ws:close', (_ev, payload?: { url?: string }) => {
    cancelPendingAutoMove();
    cancelPendingAutoChat();
    socketBridge.onWebViewSocketClose();
    recordSystemDebug(payload?.url ? `url=${payload.url}` : 'ws-close', 'WS_CLOSE');
    broadcastState();
  });

  ipcMain.on('webview-ws:frame', (ev, msg: WebViewFrameMessage) => {
    activeWebviewContents = ev.sender;
    if (!headlessRunner.getEndpointUrl() && msg.url && /^wss?:\/\//i.test(msg.url)) {
      headlessRunner.setEndpointUrl(msg.url);
    }
    socketBridge.handleWebViewFrame(msg);
  });

  ipcMain.on('webview-ws:user-hint', (_ev, hint: { userId?: string; username?: string }) => {
    socketBridge.setPageUserIdentity(hint?.userId, hint?.username);
    recordSystemDebug(
      `uid=${hint?.userId || ''} name=${hint?.username || ''}`,
      'USER_HINT'
    );
    broadcastDebugStatus();
  });

  ipcMain.on('webview-ws:inject-result', (_ev, res?: { ok?: boolean; reason?: string }) => {
    recordSystemDebug(
      `ok=${Boolean(res?.ok)} reason=${res?.reason || ''}`,
      'WS_INJECT_RESULT'
    );
  });
}

function wireBridgeEvents(): void {
  mainAutoFlow = new AutoFlowController({
    getState: () => store.getState(),
    sendPayload: (payload) => sendRawWebSocketPayload(payload),
    onSessionReset: () => performMainGuestSessionReset(),
    onLog: (ev) => recordSystemDebug(ev, 'AUTO_FLOW'),
  });
  syncAutomationSettings();

  headlessRunner.on('stats', () => {
    broadcastHeadlessStats();
  });

  store.subscribe((nextState) => {
    mainAutoFlow?.onStateChanged(nextState);
    broadcastState();
  });

  // Always-On Background Ring Buffer (records every IN/OUT frame into RAM even while panel is hidden)
  socketBridge.on('debug-frame', (rec: DebugFrameRecord) => {
    const snap = socketBridge.getDebugSnapshot();
    const line = debugRingBuffer.push({
      timestamp: rec.timestamp,
      direction: rec.direction,
      isBinary: rec.isBinary,
      size: rec.size,
      rawPreview: rec.preview,
      parsedEvent: rec.decoded,
      phase: snap.phase,
      mySide: snap.mySide,
      turn: snap.turn,
      roomId: snap.roomId,
    });
    if (debugModeEnabled && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('debug:line', line);
      broadcastDebugStatus();
    }
  });

  socketBridge.on('hearts-updated', (info: { hearts: number }) => {
    mainAutoFlow?.onHeartsUpdated(info.hearts);
    broadcastState();
  });

  socketBridge.on('waiting-ready', (st) => {
    mainAutoFlow?.onStateChanged(st);
  });

  socketBridge.on('match-started', () => {
    cancelPendingAutoMove();
    cancelPendingAutoChat();
    clearLastDecisionUi();
    prevEvalCpForChat = null;
    minEvalCpInMatch = 0;
    autoChat.resetForNewMatch();
    decisionEngine?.resetForNewGame();
    cloudBook.prefetchOpponentBranchesAsync(STARTPOS_FEN);
    void engine?.newGame();
    broadcastState();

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
      maybeTriggerCustomMilestoneForCurrentPly();
      if (info.lastOppMove === null) {
        clearLastDecisionUi();
      }
      if (settings.autoAnalyzeOnTurn && store.canBotSearchOrMove()) {
        void runAnalysis(info.lastOppMove, info.wasCapture, true);
      }
    }
  );

  socketBridge.on('self-move', () => {
    cancelPendingAutoMove();
    autoChat.onTurnChanged();
    maybeTriggerCustomMilestoneForCurrentPly();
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
    clearLastDecisionUi();
    broadcastState();
    if (store.getState().isSpectator) return;

    if (autoChat.hasCustomPresets()) {
      scheduleCustomMilestoneChat('GAME_END');
      return;
    }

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

  oppSlowCheckInterval = setInterval(() => {
    if (!settings.autoChatEnabled || autoChat.hasCustomPresets()) return;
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
  loadSavedPreferences();
  installNetworkAdBlocker();

  const resources = autoDetectCoreResources();
  if (resources.bookPath) {
    book.loadFromFile(resources.bookPath, 'cache');
  }

  wireBridgeEvents();
  registerIpcHandlers();
  createWindow();

  await initCoreSystem();
  broadcastState();
  broadcastHeadlessStats();
});

app.on('window-all-closed', async () => {
  cancelPendingAutoMove();
  cancelPendingAutoChat();
  mainAutoFlow?.dispose();
  headlessRunner.stop();
  sharedEnginePool.cancelAll();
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
