/**
 * Renderer UI controller — interactive 9x10 Xiangqi board, settings, and hidden diagnostics drawer.
 */

interface EmChessApi {
  getInitialState: () => Promise<AppStatePayload>;
  getWebviewPreloadPath: () => Promise<string>;
  analyzeNow: () => Promise<unknown>;
  applyManualMove: (uciMove: string) => Promise<{ ok: boolean }>;
  newGame: () => Promise<{ ok: boolean }>;
  toggleSide: (redBottom: boolean) => Promise<{ ok: boolean }>;
  updateSettings: (partial: Record<string, unknown>) => Promise<{ ok: boolean }>;
  setDebugMode: (enabled: boolean) => Promise<{
    ok: boolean;
    enabled: boolean;
    history: string[];
    status: DebugStatusPayload | null;
  }>;
  copyDebugLog: () => Promise<{ ok: boolean; count: number }>;
  saveDebugLog: () => Promise<{ ok: boolean; filePath: string; filename: string; count: number }>;
  clearDebugBuffer: () => Promise<{ ok: boolean }>;
  openInspector: () => Promise<{ ok: boolean }>;
  onStateUpdate: (cb: (data: AppStatePayload) => void) => () => void;
  onPvUpdate: (cb: (data: PvUpdatePayload) => void) => () => void;
  onDecision: (cb: (data: DecisionPayload | null) => void) => () => void;
  onDebugLine: (cb: (line: string) => void) => () => void;
  onDebugStatus: (cb: (data: DebugStatusPayload) => void) => () => void;
}

interface AppStatePayload {
  match: {
    phase: string;
    redBottom: boolean;
    myColor: 'w' | 'b';
    isSpectator: boolean;
    currentFen: string;
    socketConnected: boolean;
    moveHistory: string[];
  };
  system: {
    ready: boolean;
    busy: boolean;
    thinking: boolean;
    maxCpu?: number;
  };
  settings: {
    strengthProfile: 'natural' | 'master' | 'max';
    searchModeKey: string;
    autoMoveEnabled: boolean;
    autoChatEnabled: boolean;
    chatIntensity: 'low' | 'medium' | 'high';
    attackStyleEnabled: boolean;
    openingBookEnabled: boolean;
    cloudBookEnabled: boolean;
    ponderEnabled: boolean;
    autoAnalyzeOnTurn: boolean;
    threads: number;
    hashMb: number;
  };
  lastDecision: DecisionPayload | null;
}

interface PvUpdatePayload {
  bestMove: string;
  depth: number;
  scoreText: string;
  pvMoves: string[];
}

interface DecisionPayload {
  bestMove: string;
  ponderMove: string | null;
  scoreText: string;
  depth: number;
  pvMoves: string[];
}

interface DebugStatusPayload {
  roomId: string;
  tableId: string;
  myUserId: string;
  myUsername: string;
  mySide: string;
  turn: string;
  phase: string;
  transportMode: string;
  hasRoomHeader: boolean;
  hasMoveTemplate: boolean;
}

interface Window {
  emchess: EmChessApi;
}

const HOME_URL = 'https://zigavn.com/';

const PIECE_LABELS: Record<string, string> = {
  K: '帥',
  A: '仕',
  B: '相',
  N: '傌',
  R: '俥',
  C: '炮',
  P: '兵',
  k: '將',
  a: '士',
  b: '象',
  n: '馬',
  r: '車',
  c: '砲',
  p: '卒',
};

let currentFen = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1';
let redBottom = true;
let selectedSquare: string | null = null;
let bestMoveArrow: string | null = null;
let ponderMoveArrow: string | null = null;
let debugOpen = false;
const debugLines: string[] = [];

type WebviewEl = HTMLElement & {
  src: string;
  canGoBack: () => boolean;
  goBack: () => void;
  reload: () => void;
  loadURL: (u: string) => void;
};

let webviewEl: WebviewEl | null = null;

function $(id: string): HTMLElement {
  return document.getElementById(id)!;
}

function parseBoard(fen: string): (string | null)[][] {
  const placement = fen.trim().split(/\s+/)[0] || '';
  const rows = placement.split('/');
  const grid: (string | null)[][] = Array.from({ length: 10 }, () => Array(9).fill(null));
  for (let r = 0; r < Math.min(10, rows.length); r++) {
    let c = 0;
    for (const ch of rows[r]) {
      if (ch >= '1' && ch <= '9') {
        c += ch.charCodeAt(0) - 48;
      } else if (c < 9) {
        grid[r][c] = ch;
        c++;
      }
    }
  }
  return grid;
}

function squareToScreen(file: number, rank: number): { x: number; y: number } {
  const margin = 24;
  const step = 38;
  const col = redBottom ? file : 8 - file;
  const row = redBottom ? 9 - rank : rank;
  return { x: margin + col * step, y: margin + row * step };
}

function uciSquareCoords(sq: string): { file: number; rank: number } | null {
  if (!sq || sq.length < 2) return null;
  const file = sq.charCodeAt(0) - 97;
  const rank = sq.charCodeAt(1) - 48;
  if (file < 0 || file >= 9 || rank < 0 || rank >= 10) return null;
  return { file, rank };
}

function buildArrowSvg(uci: string, color: string, markerId: string): string {
  if (!uci || uci.length < 4) return '';
  const from = uciSquareCoords(uci.slice(0, 2));
  const to = uciSquareCoords(uci.slice(2, 4));
  if (!from || !to) return '';
  const p1 = squareToScreen(from.file, from.rank);
  const p2 = squareToScreen(to.file, to.rank);
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const dist = Math.hypot(dx, dy) || 1;
  const ex = p2.x - (dx / dist) * 14;
  const ey = p2.y - (dy / dist) * 14;
  return `<line x1="${p1.x}" y1="${p1.y}" x2="${ex}" y2="${ey}" stroke="${color}" stroke-width="5" stroke-linecap="round" opacity="0.88" marker-end="url(#${markerId})" />`;
}

function renderBoard(): void {
  const container = $('xiangqi-board');
  const grid = parseBoard(currentFen);
  const W = 352;
  const H = 390;
  const margin = 24;
  const step = 38;

  let lines = '';
  for (let r = 0; r < 10; r++) {
    const y = margin + r * step;
    lines += `<line x1="${margin}" y1="${y}" x2="${margin + 8 * step}" y2="${y}" stroke="#5b3e24" stroke-width="1.2"/>`;
  }
  for (let c = 0; c < 9; c++) {
    const x = margin + c * step;
    if (c === 0 || c === 8) {
      lines += `<line x1="${x}" y1="${margin}" x2="${x}" y2="${margin + 9 * step}" stroke="#5b3e24" stroke-width="1.4"/>`;
    } else {
      lines += `<line x1="${x}" y1="${margin}" x2="${x}" y2="${margin + 4 * step}" stroke="#5b3e24" stroke-width="1.2"/>`;
      lines += `<line x1="${x}" y1="${margin + 5 * step}" x2="${x}" y2="${margin + 9 * step}" stroke="#5b3e24" stroke-width="1.2"/>`;
    }
  }

  lines += `<line x1="${margin + 3 * step}" y1="${margin}" x2="${margin + 5 * step}" y2="${margin + 2 * step}" stroke="#5b3e24" stroke-width="1.1"/>`;
  lines += `<line x1="${margin + 5 * step}" y1="${margin}" x2="${margin + 3 * step}" y2="${margin + 2 * step}" stroke="#5b3e24" stroke-width="1.1"/>`;
  lines += `<line x1="${margin + 3 * step}" y1="${margin + 7 * step}" x2="${margin + 5 * step}" y2="${margin + 9 * step}" stroke="#5b3e24" stroke-width="1.1"/>`;
  lines += `<line x1="${margin + 5 * step}" y1="${margin + 7 * step}" x2="${margin + 3 * step}" y2="${margin + 9 * step}" stroke="#5b3e24" stroke-width="1.1"/>`;

  const riverY = margin + 4.5 * step + 5;
  const riverText = `<text x="${margin + 2 * step}" y="${riverY}" text-anchor="middle" font-size="16" fill="#7c5431" font-family="serif">楚 河</text>
    <text x="${margin + 6 * step}" y="${riverY}" text-anchor="middle" font-size="16" fill="#7c5431" font-family="serif">漢 界</text>`;

  let piecesSvg = '';
  for (let fenRow = 0; fenRow < 10; fenRow++) {
    const rank = 9 - fenRow;
    for (let file = 0; file < 9; file++) {
      const sqName = String.fromCharCode(97 + file) + String(rank);
      const { x, y } = squareToScreen(file, rank);
      const piece = grid[fenRow][file];
      const isSelected = selectedSquare === sqName;

      if (piece) {
        const isRed = piece === piece.toUpperCase();
        const fill = isRed ? '#fef3c7' : '#f1f5f9';
        const stroke = isSelected ? '#3b82f6' : isRed ? '#b91c1c' : '#1e293b';
        const textColor = isRed ? '#b91c1c' : '#0f172a';
        const label = PIECE_LABELS[piece] || piece;
        piecesSvg += `
          <g class="sq-hit" data-sq="${sqName}" style="cursor:pointer">
            <circle cx="${x}" cy="${y}" r="16" fill="${fill}" stroke="${stroke}" stroke-width="${isSelected ? 3 : 2}" />
            <circle cx="${x}" cy="${y}" r="13" fill="none" stroke="${stroke}" stroke-width="0.7" opacity="0.55" />
            <text x="${x}" y="${y + 5}" text-anchor="middle" font-size="15" font-weight="700" fill="${textColor}" font-family="serif">${label}</text>
          </g>`;
      } else {
        piecesSvg += `<circle class="sq-hit" data-sq="${sqName}" cx="${x}" cy="${y}" r="14" fill="transparent" style="cursor:pointer" />`;
      }
    }
  }

  let arrows = '';
  if (ponderMoveArrow) {
    arrows += buildArrowSvg(ponderMoveArrow, '#38bdf8', 'arrow-ponder');
  }
  if (bestMoveArrow) {
    arrows += buildArrowSvg(bestMoveArrow, '#f59e0b', 'arrow-best');
  }

  container.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <marker id="arrow-best" markerWidth="6" markerHeight="6" refX="3" refY="3" orient="auto">
          <path d="M0,0 L6,3 L0,6 Z" fill="#f59e0b" />
        </marker>
        <marker id="arrow-ponder" markerWidth="6" markerHeight="6" refX="3" refY="3" orient="auto">
          <path d="M0,0 L6,3 L0,6 Z" fill="#38bdf8" />
        </marker>
      </defs>
      <rect x="0" y="0" width="${W}" height="${H}" rx="8" fill="#dfb982" stroke="#8d6438" stroke-width="2"/>
      ${lines}
      ${riverText}
      ${piecesSvg}
      ${arrows}
    </svg>`;

  container.querySelectorAll('.sq-hit').forEach((el) => {
    el.addEventListener('click', () => {
      const sq = (el as HTMLElement).dataset.sq;
      if (!sq) return;
      void handleSquareClick(sq);
    });
  });
}

async function handleSquareClick(sq: string): Promise<void> {
  if (!selectedSquare) {
    selectedSquare = sq;
    renderBoard();
    return;
  }
  if (selectedSquare === sq) {
    selectedSquare = null;
    renderBoard();
    return;
  }
  const uci = selectedSquare + sq;
  selectedSquare = null;
  const res = await window.emchess.applyManualMove(uci);
  if (!res.ok) {
    selectedSquare = sq;
  }
  renderBoard();
}

function formatPhaseLabel(phase: string, isSpectator: boolean, thinking: boolean): string {
  if (isSpectator) return 'Khán giả';
  if (thinking) return 'Đang suy nghĩ...';
  switch (phase) {
    case 'PLAYING_OUR_TURN':
      return 'Lượt của bạn';
    case 'WAITING_OPPONENT':
      return 'Đợi đối thủ';
    case 'WAITING_READY':
      return 'Chờ sẵn sàng';
    case 'RECONNECTING':
      return 'Đang kết nối lại';
    case 'IN_LOBBY':
      return 'Ngoài sảnh';
    default:
      return 'Chờ ván mới';
  }
}

function clearDecisionHud(): void {
  bestMoveArrow = null;
  ponderMoveArrow = null;
  $('hud-best-move').textContent = '--';
  $('hud-eval').textContent = '--';
  $('hud-depth').textContent = '0';
  $('hud-pv-line').textContent = '--';
}

function applyDecision(decision: DecisionPayload | null): void {
  if (!decision) {
    clearDecisionHud();
    renderBoard();
    return;
  }
  bestMoveArrow = decision.bestMove || null;
  ponderMoveArrow = decision.ponderMove || null;
  $('hud-best-move').textContent = decision.bestMove || '--';
  $('hud-eval').textContent = decision.scoreText || '--';
  $('hud-depth').textContent = String(decision.depth || 0);
  $('hud-pv-line').textContent = (decision.pvMoves || []).slice(0, 6).join(' ') || '--';
  renderBoard();
}

function applyState(state: AppStatePayload): void {
  currentFen = state.match.currentFen;
  redBottom = state.match.redBottom;

  const pillSys = $('pill-system');
  pillSys.textContent = state.system.ready ? 'Hệ thống: Sẵn sàng' : 'Hệ thống: Đang khởi tạo';
  pillSys.className = `pill ${state.system.ready ? 'pill-ok' : 'pill-warn'}`;

  const pillSync = $('pill-sync');
  pillSync.textContent = state.match.socketConnected ? 'Đồng bộ: Đã kết nối' : 'Đồng bộ: Chờ kết nối';
  pillSync.className = `pill ${state.match.socketConnected ? 'pill-ok' : 'pill-muted'}`;

  const pillRole = $('pill-role');
  if (state.match.isSpectator) {
    pillRole.textContent = 'Vai trò: Khán giả (Đã khóa)';
    pillRole.className = 'pill pill-warn';
  } else if (state.match.socketConnected) {
    pillRole.textContent = `Vai trò: Cầm ${state.match.redBottom ? 'Đỏ' : 'Đen'}`;
    pillRole.className = 'pill pill-ok';
  } else {
    pillRole.textContent = 'Vai trò: Chờ vào bàn';
    pillRole.className = 'pill pill-muted';
  }

  $('hud-phase-badge').textContent = formatPhaseLabel(
    state.match.phase,
    state.match.isSpectator,
    state.system.thinking
  );

  $('btn-flip-side').textContent = state.match.redBottom ? 'Cầm: Đỏ' : 'Cầm: Đen';

  ($('sel-strength') as HTMLSelectElement).value = state.settings.strengthProfile;
  ($('sel-mode') as HTMLSelectElement).value = state.settings.searchModeKey;

  const numThreads = $('num-threads') as HTMLInputElement;
  if (state.system.maxCpu) {
    numThreads.max = String(state.system.maxCpu);
  }
  if (document.activeElement !== numThreads) {
    numThreads.value = String(state.settings.threads);
  }
  ($('sel-hash') as HTMLSelectElement).value = String(state.settings.hashMb);

  const chkAutoMove = $('chk-automove') as HTMLInputElement;
  const chkAutoChat = $('chk-autochat') as HTMLInputElement;
  const selChatLevel = $('sel-chat-level') as HTMLSelectElement;

  chkAutoMove.checked = state.settings.autoMoveEnabled;
  chkAutoChat.checked = state.settings.autoChatEnabled;
  selChatLevel.value = state.settings.chatIntensity;

  chkAutoMove.disabled = state.match.isSpectator;
  chkAutoChat.disabled = state.match.isSpectator;
  selChatLevel.disabled = state.match.isSpectator || !state.settings.autoChatEnabled;
  $('badge-spectator-lock').classList.toggle('hidden', !state.match.isSpectator);

  ($('chk-attack') as HTMLInputElement).checked = state.settings.attackStyleEnabled;
  ($('chk-book') as HTMLInputElement).checked = state.settings.openingBookEnabled;
  ($('chk-cloud') as HTMLInputElement).checked = state.settings.cloudBookEnabled;
  ($('chk-ponder') as HTMLInputElement).checked = state.settings.ponderEnabled;
  ($('chk-auto') as HTMLInputElement).checked = state.settings.autoAnalyzeOnTurn;

  if (state.lastDecision) {
    applyDecision(state.lastDecision);
  } else {
    clearDecisionHud();
    renderBoard();
  }
}

let debugToastTimer: ReturnType<typeof setTimeout> | null = null;

function showDebugToast(msg: string): void {
  const el = $('dbg-toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  if (debugToastTimer) clearTimeout(debugToastTimer);
  debugToastTimer = setTimeout(() => {
    el.classList.add('hidden');
  }, 3200);
}

function renderDebugBuffer(): void {
  $('dbg-count').textContent = `${debugLines.length}/1000`;
  const pre = $('dbg-log');
  pre.textContent = debugLines.join('\n');
  pre.scrollTop = pre.scrollHeight;
}

async function setDebugDrawerVisible(visible: boolean): Promise<void> {
  debugOpen = visible;
  $('debug-drawer').classList.toggle('hidden', !visible);
  const res = await window.emchess.setDebugMode(visible);
  if (visible && res && res.ok) {
    debugLines.length = 0;
    if (Array.isArray(res.history)) {
      for (const line of res.history) {
        debugLines.push(line);
      }
    }
    if (res.status) {
      applyDebugStatus(res.status);
    }
    renderDebugBuffer();
  }
}

function appendDebugLine(line: string): void {
  if (!debugOpen) return;
  debugLines.push(line);
  if (debugLines.length > 1000) debugLines.shift();
  renderDebugBuffer();
}

function applyDebugStatus(st: DebugStatusPayload): void {
  $('dbg-room').textContent = `Room: ${st.roomId}${st.hasRoomHeader ? ' (HDR)' : ''}`;
  $('dbg-side').textContent = `Phe: ${st.mySide}`;
  $('dbg-turn').textContent = `Lượt: ${st.turn} (${st.phase})`;
  const userTxt = st.myUsername !== '--' ? st.myUsername : st.myUserId;
  $('dbg-user').textContent = `TK: ${userTxt}`;
  $('dbg-tpl').textContent = `Gói đi: ${st.hasMoveTemplate ? 'Mẫu sống' : 'Trực tiếp'}`;
}

function setupWebView(preloadUrl: string): void {
  const host = $('webview-host');
  const wv = document.createElement('webview') as WebviewEl;
  wv.setAttribute('preload', preloadUrl);
  wv.setAttribute('allowpopups', 'true');
  wv.setAttribute('partition', 'persist:emchess');
  wv.src = HOME_URL;
  host.innerHTML = '';
  host.appendChild(wv);
  webviewEl = wv;
}

function wireUiEvents(): void {
  $('btn-wv-back').addEventListener('click', () => {
    if (webviewEl?.canGoBack()) webviewEl.goBack();
  });
  $('btn-wv-reload').addEventListener('click', () => webviewEl?.reload());
  $('btn-wv-home').addEventListener('click', () => {
    webviewEl?.loadURL(HOME_URL);
  });

  // Triple-click logo trigger for Hidden Debug Drawer
  let clickCount = 0;
  let clickTimer: ReturnType<typeof setTimeout> | null = null;
  $('brand-trigger').addEventListener('click', () => {
    clickCount++;
    if (clickTimer) clearTimeout(clickTimer);
    if (clickCount >= 3) {
      clickCount = 0;
      void setDebugDrawerVisible(!debugOpen);
      return;
    }
    clickTimer = setTimeout(() => {
      clickCount = 0;
    }, 650);
  });

  $('btn-dbg-copy').addEventListener('click', async () => {
    const res = await window.emchess.copyDebugLog();
    if (res.ok) {
      showDebugToast(`Đã copy ${res.count} dòng`);
    }
  });
  $('btn-dbg-save').addEventListener('click', async () => {
    const res = await window.emchess.saveDebugLog();
    if (res.ok) {
      showDebugToast(`Đã lưu: ${res.filename}`);
    } else {
      showDebugToast('Lỗi lưu file');
    }
  });
  $('btn-dbg-clear').addEventListener('click', async () => {
    await window.emchess.clearDebugBuffer();
    debugLines.length = 0;
    renderDebugBuffer();
    showDebugToast('Đã xóa bộ đệm');
  });
  $('btn-dbg-inspect').addEventListener('click', () => {
    void window.emchess.openInspector();
  });
  $('btn-dbg-close').addEventListener('click', () => {
    void setDebugDrawerVisible(false);
  });

  $('btn-analyze').addEventListener('click', () => {
    void window.emchess.analyzeNow();
  });
  $('btn-new-game').addEventListener('click', () => {
    clearDecisionHud();
    void window.emchess.newGame();
  });
  $('btn-flip-side').addEventListener('click', () => {
    void window.emchess.toggleSide(!redBottom);
  });

  const pushSettings = () => {
    const threadsVal = Math.max(1, parseInt(($('num-threads') as HTMLInputElement).value, 10) || 2);
    const hashVal = Math.max(64, parseInt(($('sel-hash') as HTMLSelectElement).value, 10) || 128);
    void window.emchess.updateSettings({
      strengthProfile: ($('sel-strength') as HTMLSelectElement).value,
      searchModeKey: ($('sel-mode') as HTMLSelectElement).value,
      threads: threadsVal,
      hashMb: hashVal,
      autoMoveEnabled: ($('chk-automove') as HTMLInputElement).checked,
      autoChatEnabled: ($('chk-autochat') as HTMLInputElement).checked,
      chatIntensity: ($('sel-chat-level') as HTMLSelectElement).value,
      attackStyleEnabled: ($('chk-attack') as HTMLInputElement).checked,
      openingBookEnabled: ($('chk-book') as HTMLInputElement).checked,
      cloudBookEnabled: ($('chk-cloud') as HTMLInputElement).checked,
      ponderEnabled: ($('chk-ponder') as HTMLInputElement).checked,
      autoAnalyzeOnTurn: ($('chk-auto') as HTMLInputElement).checked,
    });
  };

  [
    'sel-strength',
    'sel-mode',
    'num-threads',
    'sel-hash',
    'chk-automove',
    'chk-autochat',
    'sel-chat-level',
    'chk-attack',
    'chk-book',
    'chk-cloud',
    'chk-ponder',
    'chk-auto',
  ].forEach((id) => {
    $(id).addEventListener('change', pushSettings);
  });

  // Secret Ctrl+Shift+D toggles Hidden Debug Drawer; block unauthorized inspect shortcuts otherwise
  window.addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && k === 'd') {
        e.preventDefault();
        void setDebugDrawerVisible(!debugOpen);
        return;
      }
      if (
        !debugOpen &&
        (k === 'f12' ||
          ((e.ctrlKey || e.metaKey) && e.shiftKey && (k === 'i' || k === 'j' || k === 'c')) ||
          ((e.ctrlKey || e.metaKey) && k === 'u'))
      ) {
        e.preventDefault();
      }
    },
    true
  );

  window.addEventListener(
    'contextmenu',
    (e: MouseEvent) => {
      if (!debugOpen) e.preventDefault();
    },
    true
  );
}

async function bootstrap(): Promise<void> {
  wireUiEvents();
  const [preloadUrl, initState] = await Promise.all([
    window.emchess.getWebviewPreloadPath(),
    window.emchess.getInitialState(),
  ]);
  setupWebView(preloadUrl);
  applyState(initState);

  window.emchess.onStateUpdate((st) => applyState(st));
  window.emchess.onPvUpdate((pv) => {
    bestMoveArrow = pv.bestMove || bestMoveArrow;
    $('hud-best-move').textContent = pv.bestMove || '--';
    $('hud-eval').textContent = pv.scoreText || '--';
    $('hud-depth').textContent = String(pv.depth || 0);
    $('hud-pv-line').textContent = (pv.pvMoves || []).slice(0, 6).join(' ') || '--';
    renderBoard();
  });
  window.emchess.onDecision((dec) => applyDecision(dec));
  window.emchess.onDebugLine((line) => appendDebugLine(line));
  window.emchess.onDebugStatus((st) => applyDebugStatus(st));
}

void bootstrap();
