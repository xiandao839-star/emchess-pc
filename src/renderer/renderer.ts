/**
 * Renderer UI controller — interactive 9x10 Xiangqi SVG board, arrows,
 * Electron <webview> Socket.IO controller, and strategy settings panel.
 */

interface EmChessApi {
  getInitialState: () => Promise<AppStatePayload>;
  getWebviewPreloadPath: () => Promise<string>;
  analyzeNow: () => Promise<unknown>;
  applyManualMove: (uciMove: string) => Promise<{ ok: boolean; error?: string }>;
  setBoardFen: (fen: string) => Promise<{ ok: boolean }>;
  newGame: () => Promise<{ ok: boolean }>;
  toggleSide: (redBottom: boolean) => Promise<{ ok: boolean }>;
  updateSettings: (partial: Record<string, unknown>) => Promise<{ ok: boolean }>;
  selectEngineBinary: () => Promise<{ ok: boolean; path?: string }>;
  selectNnueFile: () => Promise<{ ok: boolean; path?: string }>;
  selectBookFile: () => Promise<{ ok: boolean }>;
  connectSocketIoUrl: (url: string) => Promise<{ ok: boolean }>;
  disconnectSocketIo: () => Promise<{ ok: boolean }>;
  onStateUpdate: (cb: (data: AppStatePayload) => void) => () => void;
  onPvUpdate: (cb: (data: PvUpdatePayload) => void) => () => void;
  onDecision: (cb: (data: DecisionPayload) => void) => () => void;
  onFrameLog: (cb: (data: FrameLogPayload) => void) => () => void;
  onAppLog: (cb: (line: string) => void) => () => void;
}

interface AppStatePayload {
  match: {
    phase: string;
    redBottom: boolean;
    myColor: 'w' | 'b';
    currentFen: string;
    socketConnected: boolean;
    moveHistory: string[];
  };
  book: { sourceLabel: string; entryCount: number };
  engine: {
    ready: boolean;
    nnueActive: boolean;
    nnueInfo: string | null;
    lastError: string | null;
    threads: number;
    hashMb: number;
    isAnalyzing: boolean;
  };
  settings: {
    searchModeKey: string;
    attackStyleEnabled: boolean;
    openingBookEnabled: boolean;
    cloudBookEnabled: boolean;
    ponderEnabled: boolean;
    autoAnalyzeOnTurn: boolean;
    threads: number;
    hashMb: number;
  };
  socket: { activeUrl: string; localHubPort: number };
  lastDecision: DecisionPayload | null;
}

interface PvUpdatePayload {
  bestMove: string;
  depth: number;
  scoreText: string;
  nps: number;
  pvMoves: string[];
}

interface DecisionPayload {
  analysis: {
    bestMove: string;
    ponderMove: string | null;
    pvList: Array<{
      bestMove: string;
      depth: number;
      score: { isMate: boolean; score: number };
      pvMoves: string[];
    }>;
  };
  sourceTag: string;
  elapsedMs: number;
  nps: number;
}

interface FrameLogPayload {
  timestamp: number;
  direction: 'IN' | 'OUT';
  transport: string;
  summary: string;
  url: string;
}

interface Window {
  emchess: EmChessApi;
}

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

function $(id: string): HTMLElement {
  return document.getElementById(id)!;
}

function appendLog(line: string): void {
  const pre = $('log-output');
  const existing = pre.textContent ? pre.textContent.split('\n') : [];
  existing.push(line);
  if (existing.length > 120) existing.splice(0, existing.length - 120);
  pre.textContent = existing.join('\n');
  pre.scrollTop = pre.scrollHeight;
}

function parseBoardGrid(fen: string): string[][] {
  const placement = fen.trim().split(/\s+/)[0] ?? '';
  const ranks = placement.split('/');
  const grid: string[][] = Array.from({ length: 10 }, () => Array(9).fill(' '));
  if (ranks.length !== 10) return grid;
  for (let i = 0; i < 10; i++) {
    const r = 9 - i;
    let c = 0;
    for (const ch of ranks[i]) {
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

function sqToSvgPoint(col: number, row: number): { x: number; y: number } {
  const padX = 28;
  const padY = 28;
  const cell = 38;
  const dispCol = redBottom ? col : 8 - col;
  const dispRow = redBottom ? 9 - row : row;
  return { x: padX + dispCol * cell, y: padY + dispRow * cell };
}

function drawArrowSvg(uci: string, color: string, markerId: string): string {
  if (!uci || uci.length < 4) return '';
  const fc = uci.charCodeAt(0) - 97;
  const fr = uci.charCodeAt(1) - 48;
  const tc = uci.charCodeAt(2) - 97;
  const tr = uci.charCodeAt(3) - 48;
  if (fc < 0 || fc > 8 || fr < 0 || fr > 9 || tc < 0 || tc > 8 || tr < 0 || tr > 9) return '';
  const p1 = sqToSvgPoint(fc, fr);
  const p2 = sqToSvgPoint(tc, tr);
  return `<line x1="${p1.x}" y1="${p1.y}" x2="${p2.x}" y2="${p2.y}" stroke="${color}" stroke-width="5" stroke-linecap="round" stroke-opacity="0.88" marker-end="url(#${markerId})" />`;
}

function renderBoard(): void {
  const grid = parseBoardGrid(currentFen);
  const padX = 28;
  const padY = 28;
  const cell = 38;
  const w = padX * 2 + cell * 8;
  const h = padY * 2 + cell * 9;

  let lines = '';
  for (let r = 0; r < 10; r++) {
    const y = padY + r * cell;
    lines += `<line x1="${padX}" y1="${y}" x2="${padX + cell * 8}" y2="${y}" stroke="#7c5b34" stroke-width="1.2"/>`;
  }
  for (let c = 0; c < 9; c++) {
    const x = padX + c * cell;
    if (c === 0 || c === 8) {
      lines += `<line x1="${x}" y1="${padY}" x2="${x}" y2="${padY + cell * 9}" stroke="#7c5b34" stroke-width="1.4"/>`;
    } else {
      lines += `<line x1="${x}" y1="${padY}" x2="${x}" y2="${padY + cell * 4}" stroke="#7c5b34" stroke-width="1.2"/>`;
      lines += `<line x1="${x}" y1="${padY + cell * 5}" x2="${x}" y2="${padY + cell * 9}" stroke="#7c5b34" stroke-width="1.2"/>`;
    }
  }
  // Palace diagonals
  lines += `<line x1="${padX + cell * 3}" y1="${padY}" x2="${padX + cell * 5}" y2="${padY + cell * 2}" stroke="#7c5b34" stroke-width="1.1"/>`;
  lines += `<line x1="${padX + cell * 5}" y1="${padY}" x2="${padX + cell * 3}" y2="${padY + cell * 2}" stroke="#7c5b34" stroke-width="1.1"/>`;
  lines += `<line x1="${padX + cell * 3}" y1="${padY + cell * 7}" x2="${padX + cell * 5}" y2="${padY + cell * 9}" stroke="#7c5b34" stroke-width="1.1"/>`;
  lines += `<line x1="${padX + cell * 5}" y1="${padY + cell * 7}" x2="${padX + cell * 3}" y2="${padY + cell * 9}" stroke="#7c5b34" stroke-width="1.1"/>`;

  const riverY = padY + cell * 4.65;
  const river = `
    <text x="${padX + cell * 2}" y="${riverY}" text-anchor="middle" fill="#6b4c28" font-size="16" font-weight="600">楚 河</text>
    <text x="${padX + cell * 6}" y="${riverY}" text-anchor="middle" fill="#6b4c28" font-size="16" font-weight="600">漢 界</text>
  `;

  let pieces = '';
  for (let r = 0; r < 10; r++) {
    for (let c = 0; c < 9; c++) {
      const sq = String.fromCharCode(97 + c) + r;
      const pt = sqToSvgPoint(c, r);
      const ch = grid[r][c];
      const isSelected = selectedSquare === sq;

      if (ch !== ' ') {
        const isRed = ch === ch.toUpperCase();
        const fill = isRed ? '#fef2f2' : '#f1f5f9';
        const stroke = isSelected ? '#3b82f6' : isRed ? '#b91c1c' : '#1e293b';
        const textColor = isRed ? '#b91c1c' : '#0f172a';
        pieces += `
          <g class="sq-hit" data-sq="${sq}" style="cursor:pointer">
            <circle cx="${pt.x}" cy="${pt.y}" r="16" fill="${fill}" stroke="${stroke}" stroke-width="${isSelected ? 3 : 2}" />
            <text x="${pt.x}" y="${pt.y + 6}" text-anchor="middle" fill="${textColor}" font-size="17" font-weight="700">${PIECE_LABELS[ch] ?? ch}</text>
          </g>`;
      } else {
        pieces += `<circle class="sq-hit" data-sq="${sq}" cx="${pt.x}" cy="${pt.y}" r="14" fill="transparent" style="cursor:pointer" />`;
      }
    }
  }

  const arrows =
    (ponderMoveArrow ? drawArrowSvg(ponderMoveArrow, '#38bdf8', 'arrow-ponder') : '') +
    (bestMoveArrow ? drawArrowSvg(bestMoveArrow, '#22c55e', 'arrow-best') : '');

  const svg = `
    <svg viewBox="0 0 ${w} ${h}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <marker id="arrow-best" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
          <path d="M 0 1 L 10 5 L 0 9 z" fill="#22c55e" />
        </marker>
        <marker id="arrow-ponder" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
          <path d="M 0 1 L 10 5 L 0 9 z" fill="#38bdf8" />
        </marker>
      </defs>
      <rect x="0" y="0" width="${w}" height="${h}" rx="8" fill="#e7c697" />
      ${lines}
      ${river}
      ${pieces}
      ${arrows}
    </svg>`;

  const host = $('xiangqi-board');
  host.innerHTML = svg;

  host.querySelectorAll('.sq-hit').forEach((el) => {
    el.addEventListener('click', async () => {
      const sq = (el as HTMLElement).dataset.sq ?? null;
      if (!sq) return;
      if (!selectedSquare) {
        selectedSquare = sq;
        renderBoard();
      } else if (selectedSquare === sq) {
        selectedSquare = null;
        renderBoard();
      } else {
        const uci = selectedSquare + sq;
        selectedSquare = null;
        const res = await window.emchess.applyManualMove(uci);
        if (!res.ok && res.error) {
          appendLog(`[Board] ${res.error}`);
        }
        renderBoard();
      }
    });
  });
}

function applyStateToUi(data: AppStatePayload): void {
  currentFen = data.match.currentFen;
  redBottom = data.match.redBottom;

  const pillEngine = $('pill-engine');
  pillEngine.textContent = data.engine.ready
    ? `Pikafish: OK (${data.engine.threads}T / ${data.engine.hashMb}MB)`
    : 'Pikafish: Chưa sẵn sàng';
  pillEngine.className = `pill ${data.engine.ready ? 'pill-ok' : 'pill-warn'}`;

  const pillNnue = $('pill-nnue');
  pillNnue.textContent = data.engine.nnueActive ? 'NNUE: Active' : 'NNUE: Chưa nạp';
  pillNnue.className = `pill ${data.engine.nnueActive ? 'pill-ok' : 'pill-muted'}`;

  const pillBook = $('pill-book');
  pillBook.textContent = `Book: ${data.book.entryCount.toLocaleString()} thế`;
  pillBook.className = `pill ${data.book.entryCount > 0 ? 'pill-ok' : 'pill-muted'}`;

  const pillSocket = $('pill-socket');
  pillSocket.textContent = data.match.socketConnected
    ? `Socket.IO: Connected (${data.match.phase})`
    : `Socket.IO: ${data.match.phase}`;
  pillSocket.className = `pill ${data.match.socketConnected ? 'pill-ok' : 'pill-muted'}`;

  $('hub-info').textContent = data.socket.localHubPort
    ? `Hub: 127.0.0.1:${data.socket.localHubPort}`
    : 'Hub: Off';

  $('btn-flip-side').textContent = `Đang cầm: ${redBottom ? 'Đỏ' : 'Đen'}`;
  ($('sel-mode') as HTMLSelectElement).value = data.settings.searchModeKey;
  ($('num-threads') as HTMLInputElement).value = String(data.settings.threads);
  ($('sel-hash') as HTMLSelectElement).value = String(data.settings.hashMb);
  ($('chk-attack') as HTMLInputElement).checked = data.settings.attackStyleEnabled;
  ($('chk-book') as HTMLInputElement).checked = data.settings.openingBookEnabled;
  ($('chk-cloud') as HTMLInputElement).checked = data.settings.cloudBookEnabled;
  ($('chk-ponder') as HTMLInputElement).checked = data.settings.ponderEnabled;
  ($('chk-auto') as HTMLInputElement).checked = data.settings.autoAnalyzeOnTurn;

  if (data.lastDecision) {
    renderDecision(data.lastDecision);
  }
  renderBoard();
}

function renderDecision(decision: DecisionPayload): void {
  bestMoveArrow = decision.analysis.bestMove || null;
  ponderMoveArrow = decision.analysis.ponderMove || null;

  $('hud-best-move').textContent = decision.analysis.bestMove || '--';
  $('hud-source-tag').textContent = decision.sourceTag || 'IDLE';
  $('hud-time').textContent = `${decision.elapsedMs}ms`;
  $('hud-nps').textContent = decision.nps.toLocaleString();

  const pv1 = decision.analysis.pvList[0];
  if (pv1) {
    $('hud-depth').textContent = String(pv1.depth);
    const sc = pv1.score;
    $('hud-eval').textContent = sc.isMate
      ? sc.score > 0
        ? `+M${sc.score}`
        : `-M${Math.abs(sc.score)}`
      : `${sc.score >= 0 ? '+' : ''}${sc.score}cp`;
    $('hud-pv-line').textContent = pv1.pvMoves.join(' ');
  }
  renderBoard();
}

async function bootstrap(): Promise<void> {
  const preloadUrl = await window.emchess.getWebviewPreloadPath();
  const host = $('webview-host');
  const wv = document.createElement('webview') as HTMLElement & {
    src: string;
    preload: string;
    goBack: () => void;
    reload: () => void;
    openDevTools: () => void;
  };
  wv.setAttribute('preload', preloadUrl);
  wv.setAttribute('src', ($('input-wv-url') as HTMLInputElement).value);
  wv.setAttribute('partition', 'persist:emchess_webview');
  host.appendChild(wv);

  $('btn-wv-go').addEventListener('click', () => {
    let url = ($('input-wv-url') as HTMLInputElement).value.trim();
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    wv.src = url;
  });
  $('btn-wv-back').addEventListener('click', () => wv.goBack());
  $('btn-wv-reload').addEventListener('click', () => wv.reload());
  $('btn-wv-devtools').addEventListener('click', () => wv.openDevTools());

  $('btn-sio-connect').addEventListener('click', async () => {
    const url = ($('input-sio-url') as HTMLInputElement).value.trim();
    if (!url) return;
    await window.emchess.connectSocketIoUrl(url);
  });

  $('btn-analyze').addEventListener('click', () => void window.emchess.analyzeNow());
  $('btn-new-game').addEventListener('click', () => {
    bestMoveArrow = null;
    ponderMoveArrow = null;
    void window.emchess.newGame();
  });
  $('btn-flip-side').addEventListener('click', () => {
    void window.emchess.toggleSide(!redBottom);
  });

  const pushSettings = () => {
    void window.emchess.updateSettings({
      searchModeKey: ($('sel-mode') as HTMLSelectElement).value,
      threads: Number.parseInt(($('num-threads') as HTMLInputElement).value, 10) || 2,
      hashMb: Number.parseInt(($('sel-hash') as HTMLSelectElement).value, 10) || 128,
      attackStyleEnabled: ($('chk-attack') as HTMLInputElement).checked,
      openingBookEnabled: ($('chk-book') as HTMLInputElement).checked,
      cloudBookEnabled: ($('chk-cloud') as HTMLInputElement).checked,
      ponderEnabled: ($('chk-ponder') as HTMLInputElement).checked,
      autoAnalyzeOnTurn: ($('chk-auto') as HTMLInputElement).checked,
    });
  };

  ['sel-mode', 'num-threads', 'sel-hash', 'chk-attack', 'chk-book', 'chk-cloud', 'chk-ponder', 'chk-auto'].forEach(
    (id) => $(id).addEventListener('change', pushSettings)
  );

  $('btn-pick-engine').addEventListener('click', () => void window.emchess.selectEngineBinary());
  $('btn-pick-nnue').addEventListener('click', () => void window.emchess.selectNnueFile());
  $('btn-pick-book').addEventListener('click', () => void window.emchess.selectBookFile());
  $('btn-clear-log').addEventListener('click', () => {
    $('log-output').textContent = '';
  });

  window.emchess.onStateUpdate(applyStateToUi);
  window.emchess.onDecision(renderDecision);
  window.emchess.onPvUpdate((pv) => {
    bestMoveArrow = pv.bestMove;
    $('hud-best-move').textContent = pv.bestMove;
    $('hud-depth').textContent = String(pv.depth);
    $('hud-eval').textContent = pv.scoreText;
    $('hud-nps').textContent = pv.nps.toLocaleString();
    $('hud-pv-line').textContent = pv.pvMoves.join(' ');
    renderBoard();
  });
  window.emchess.onFrameLog((frame) => {
    appendLog(`[${frame.transport.toUpperCase()} ${frame.direction}] ${frame.summary}`);
  });
  window.emchess.onAppLog(appendLog);

  const init = await window.emchess.getInitialState();
  applyStateToUi(init);
}

void bootstrap();
