/**
 * XiangqiRules — 1:1 port of com.xiangqi.assistant.domain.XiangqiRules
 * plus BoardStateTracker.getTacticalComplexityMetrics & ZnccGameLoop king checks.
 *
 * Board coordinates:
 *   board[r][c], r in [0..9] (0 = Red bottom rank, 9 = Black top rank),
 *                c in [0..8] ('a'..'i').
 *   Empty square = ' '.
 *   Red pieces: uppercase K, A, B, N, R, C, P
 *   Black pieces: lowercase k, a, b, n, r, c, p
 */

import { STARTPOS_PLACEMENT, TacticalBoardMetrics } from './types';

export interface XiangqiPosition {
  board: string[][];
  isRedTurn: boolean;
}

const HORSE_MOVES: ReadonlyArray<readonly [number, number, number, number]> = [
  [-2, -1, -1, 0],
  [-2, 1, -1, 0],
  [2, -1, 1, 0],
  [2, 1, 1, 0],
  [-1, -2, 0, -1],
  [1, -2, 0, -1],
  [-1, 2, 0, 1],
  [1, 2, 0, 1],
];

const ORTHO_DIRS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

function isUpperCase(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 65 && code <= 90;
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isOwnPiece(piece: string, isRed: boolean): boolean {
  return piece !== ' ' && isUpperCase(piece) === isRed;
}

function isOppPiece(piece: string, isRed: boolean): boolean {
  return piece !== ' ' && isUpperCase(piece) !== isRed;
}

function formatUci(fromR: number, fromC: number, toR: number, toC: number): string {
  return (
    String.fromCharCode(fromC + 97) +
    String.fromCharCode(fromR + 48) +
    String.fromCharCode(toC + 97) +
    String.fromCharCode(toR + 48)
  );
}

export function clonePosition(pos: XiangqiPosition): XiangqiPosition {
  return {
    board: pos.board.map((row) => row.slice()),
    isRedTurn: pos.isRedTurn,
  };
}

export function parseFen(fen: string): XiangqiPosition | null {
  const trimmed = fen.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/\s+/);
  if (parts.length === 0) return null;
  const ranks = parts[0].split('/');
  if (ranks.length !== 10) return null;

  const board: string[][] = Array.from({ length: 10 }, () =>
    Array.from({ length: 9 }, () => ' ')
  );

  for (let i = 0; i < 10; i++) {
    const r = 9 - i;
    const rankStr = ranks[i];
    let c = 0;
    for (let k = 0; k < rankStr.length; k++) {
      const ch = rankStr[k];
      if (isDigit(ch)) {
        const count = ch.charCodeAt(0) - 48;
        for (let m = 0; m < count; m++) {
          if (c < 9) {
            board[r][c] = ' ';
            c++;
          }
        }
      } else if (c < 9) {
        board[r][c] = ch;
        c++;
      }
    }
    if (c !== 9) return null;
  }

  const sideStr = (parts[1] ?? 'w').toLowerCase();
  const isRedTurn = sideStr === 'w' || sideStr === 'r';
  return { board, isRedTurn };
}

export function toFen(pos: XiangqiPosition): string {
  const rows: string[] = [];
  for (let r = 9; r >= 0; r--) {
    let rowStr = '';
    let empty = 0;
    for (let c = 0; c < 9; c++) {
      const ch = pos.board[r][c];
      if (ch === ' ') {
        empty++;
      } else {
        if (empty > 0) {
          rowStr += String(empty);
          empty = 0;
        }
        rowStr += ch;
      }
    }
    if (empty > 0) rowStr += String(empty);
    rows.push(rowStr);
  }
  return `${rows.join('/')} ${pos.isRedTurn ? 'w' : 'b'} - - 0 1`;
}

export function extractPlacement(fen: string): string {
  const trimmed = fen.trim();
  const idx = trimmed.indexOf(' ');
  return idx >= 0 ? trimmed.slice(0, idx) : trimmed;
}

export function extractTurnChar(fen: string): 'w' | 'b' {
  const parts = fen.trim().split(/\s+/);
  if (parts.length >= 2 && parts[1].toLowerCase() === 'b') {
    return 'b';
  }
  return 'w';
}

export function normalizeFenTurn(fen: string, turn: 'w' | 'b'): string {
  let placement = extractPlacement(fen);
  if (!placement) placement = STARTPOS_PLACEMENT;
  return `${placement} ${turn === 'b' ? 'b' : 'w'} - - 0 1`;
}

export function fenPositionKey(fen: string): string {
  const parts = fen.trim().split(/\s+/);
  if (parts.length < 2) return fen.trim();
  return `${parts[0]} ${parts[1].toLowerCase()}`;
}

export function isKingInCheckOrFacing(pos: XiangqiPosition, isRed: boolean): boolean {
  const ownKing = isRed ? 'K' : 'k';
  const oppKing = isRed ? 'k' : 'K';

  let kr = -1;
  let kc = -1;
  let okr = -1;
  let okc = -1;

  for (let r = 0; r < 10; r++) {
    for (let c = 3; c < 6; c++) {
      const ch = pos.board[r][c];
      if (ch === ownKing) {
        kr = r;
        kc = c;
      } else if (ch === oppKing) {
        okr = r;
        okc = c;
      }
    }
  }

  if (kr === -1) return true;

  // Flying general check
  if (okr !== -1 && kc === okc) {
    const minR = Math.min(kr, okr);
    const maxR = Math.max(kr, okr);
    let blocked = false;
    for (let r = minR + 1; r < maxR; r++) {
      if (pos.board[r][kc] !== ' ') {
        blocked = true;
        break;
      }
    }
    if (!blocked) return true;
  }

  // Chariot check
  const oppRook = isRed ? 'r' : 'R';
  for (const [dr, dc] of ORTHO_DIRS) {
    let step = 1;
    while (true) {
      const r = kr + dr * step;
      const c = kc + dc * step;
      if (r < 0 || r >= 10 || c < 0 || c >= 9) break;
      const ch = pos.board[r][c];
      if (ch !== ' ') {
        if (ch === oppRook) return true;
        break;
      }
      step++;
    }
  }

  // Cannon check
  const oppCannon = isRed ? 'c' : 'C';
  for (const [dr, dc] of ORTHO_DIRS) {
    let step = 1;
    let jumped = false;
    while (true) {
      const r = kr + dr * step;
      const c = kc + dc * step;
      if (r < 0 || r >= 10 || c < 0 || c >= 9) break;
      const ch = pos.board[r][c];
      if (jumped) {
        if (ch !== ' ') {
          if (ch === oppCannon) return true;
          break;
        }
      } else if (ch !== ' ') {
        jumped = true;
      }
      step++;
    }
  }

  // Horse check
  const oppHorse = isRed ? 'n' : 'N';
  for (const [dr, dc, legR, legC] of HORSE_MOVES) {
    const hr = kr + dr;
    const hc = kc + dc;
    if (hr >= 0 && hr < 10 && hc >= 0 && hc < 9 && pos.board[hr][hc] === oppHorse) {
      const blockR = hr - legR;
      const blockC = hc - legC;
      if (
        blockR >= 0 &&
        blockR < 10 &&
        blockC >= 0 &&
        blockC < 9 &&
        pos.board[blockR][blockC] === ' '
      ) {
        return true;
      }
    }
  }

  // Soldier check
  const oppPawn = isRed ? 'p' : 'P';
  const fwdR = isRed ? kr + 1 : kr - 1;
  if (fwdR >= 0 && fwdR < 10 && pos.board[fwdR][kc] === oppPawn) {
    return true;
  }
  for (const dc of [-1, 1]) {
    const sc = kc + dc;
    if (sc >= 0 && sc < 9 && pos.board[kr][sc] === oppPawn) {
      return true;
    }
  }

  return false;
}

function genKingMoves(pos: XiangqiPosition, r: number, c: number, isRed: boolean, out: string[]): void {
  const minR = isRed ? 0 : 7;
  const maxR = isRed ? 2 : 9;
  for (const [dr, dc] of ORTHO_DIRS) {
    const nr = r + dr;
    const nc = c + dc;
    if (nr >= minR && nr <= maxR && nc >= 3 && nc <= 5 && !isOwnPiece(pos.board[nr][nc], isRed)) {
      out.push(formatUci(r, c, nr, nc));
    }
  }
}

function genAdvisorMoves(pos: XiangqiPosition, r: number, c: number, isRed: boolean, out: string[]): void {
  const minR = isRed ? 0 : 7;
  const maxR = isRed ? 2 : 9;
  const dirs = [
    [-1, -1],
    [-1, 1],
    [1, -1],
    [1, 1],
  ];
  for (const [dr, dc] of dirs) {
    const nr = r + dr;
    const nc = c + dc;
    if (nr >= minR && nr <= maxR && nc >= 3 && nc <= 5 && !isOwnPiece(pos.board[nr][nc], isRed)) {
      out.push(formatUci(r, c, nr, nc));
    }
  }
}

function genElephantMoves(pos: XiangqiPosition, r: number, c: number, isRed: boolean, out: string[]): void {
  const minR = isRed ? 0 : 5;
  const maxR = isRed ? 4 : 9;
  const dirs = [
    [-2, -2],
    [-2, 2],
    [2, -2],
    [2, 2],
  ];
  for (const [dr, dc] of dirs) {
    const nr = r + dr;
    const nc = c + dc;
    if (
      nr >= minR &&
      nr <= maxR &&
      nc >= 0 &&
      nc < 9 &&
      pos.board[r + dr / 2][c + dc / 2] === ' ' &&
      !isOwnPiece(pos.board[nr][nc], isRed)
    ) {
      out.push(formatUci(r, c, nr, nc));
    }
  }
}

function genHorseMoves(pos: XiangqiPosition, r: number, c: number, isRed: boolean, out: string[]): void {
  for (const [dr, dc, legR, legC] of HORSE_MOVES) {
    const nr = r + dr;
    const nc = c + dc;
    if (
      nr >= 0 &&
      nr < 10 &&
      nc >= 0 &&
      nc < 9 &&
      pos.board[r + legR][c + legC] === ' ' &&
      !isOwnPiece(pos.board[nr][nc], isRed)
    ) {
      out.push(formatUci(r, c, nr, nc));
    }
  }
}

function genChariotMoves(pos: XiangqiPosition, r: number, c: number, isRed: boolean, out: string[]): void {
  for (const [dr, dc] of ORTHO_DIRS) {
    let step = 1;
    while (true) {
      const nr = r + dr * step;
      const nc = c + dc * step;
      if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) break;
      const target = pos.board[nr][nc];
      if (target === ' ') {
        out.push(formatUci(r, c, nr, nc));
        step++;
      } else {
        if (isOppPiece(target, isRed)) {
          out.push(formatUci(r, c, nr, nc));
        }
        break;
      }
    }
  }
}

function genCannonMoves(pos: XiangqiPosition, r: number, c: number, isRed: boolean, out: string[]): void {
  for (const [dr, dc] of ORTHO_DIRS) {
    let jumped = false;
    let step = 1;
    while (true) {
      const nr = r + dr * step;
      const nc = c + dc * step;
      if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) break;
      const target = pos.board[nr][nc];
      if (jumped) {
        if (target !== ' ') {
          if (isOppPiece(target, isRed)) {
            out.push(formatUci(r, c, nr, nc));
          }
          break;
        }
      } else if (target === ' ') {
        out.push(formatUci(r, c, nr, nc));
      } else {
        jumped = true;
      }
      step++;
    }
  }
}

function genSoldierMoves(pos: XiangqiPosition, r: number, c: number, isRed: boolean, out: string[]): void {
  const nr = isRed ? r + 1 : r - 1;
  if (nr >= 0 && nr < 10 && !isOwnPiece(pos.board[nr][c], isRed)) {
    out.push(formatUci(r, c, nr, c));
  }
  if (isRed ? r < 5 : r > 4) return;
  for (const dc of [-1, 1]) {
    const nc = c + dc;
    if (nc >= 0 && nc < 9 && !isOwnPiece(pos.board[r][nc], isRed)) {
      out.push(formatUci(r, c, r, nc));
    }
  }
}

export function generateLegalMoves(fen: string): string[] {
  const pos = parseFen(fen);
  if (!pos) return [];
  const isRed = pos.isRedTurn;
  const pseudo: string[] = [];

  for (let r = 0; r < 10; r++) {
    for (let c = 0; c < 9; c++) {
      const ch = pos.board[r][c];
      if (ch !== ' ' && isUpperCase(ch) === isRed) {
        switch (ch.toUpperCase()) {
          case 'K':
            genKingMoves(pos, r, c, isRed, pseudo);
            break;
          case 'A':
            genAdvisorMoves(pos, r, c, isRed, pseudo);
            break;
          case 'B':
            genElephantMoves(pos, r, c, isRed, pseudo);
            break;
          case 'N':
            genHorseMoves(pos, r, c, isRed, pseudo);
            break;
          case 'R':
            genChariotMoves(pos, r, c, isRed, pseudo);
            break;
          case 'C':
            genCannonMoves(pos, r, c, isRed, pseudo);
            break;
          case 'P':
            genSoldierMoves(pos, r, c, isRed, pseudo);
            break;
        }
      }
    }
  }

  const legal: string[] = [];
  for (const mv of pseudo) {
    const fc = mv.charCodeAt(0) - 97;
    const fr = mv.charCodeAt(1) - 48;
    const tc = mv.charCodeAt(2) - 97;
    const tr = mv.charCodeAt(3) - 48;
    const moved = pos.board[fr][fc];
    const captured = pos.board[tr][tc];
    pos.board[tr][tc] = moved;
    pos.board[fr][fc] = ' ';
    const inCheck = isKingInCheckOrFacing(pos, isRed);
    pos.board[fr][fc] = moved;
    pos.board[tr][tc] = captured;
    if (!inCheck) legal.push(mv);
  }
  return legal;
}

export function applyMove(fen: string, uciMove: string): string | null {
  const mv = uciMove.trim().toLowerCase();
  if (mv.length < 4) return null;
  const pos = parseFen(fen);
  if (!pos) return null;

  const fc = mv.charCodeAt(0) - 97;
  const fr = mv.charCodeAt(1) - 48;
  const tc = mv.charCodeAt(2) - 97;
  const tr = mv.charCodeAt(3) - 48;

  if (fc < 0 || fc >= 9 || fr < 0 || fr >= 10 || tc < 0 || tc >= 9 || tr < 0 || tr >= 10) {
    return null;
  }

  const piece = pos.board[fr][fc];
  if (piece === ' ') return null;
  const pieceIsRed = isUpperCase(piece);
  if (pieceIsRed !== pos.isRedTurn) return null;

  const next = clonePosition(pos);
  next.board[tr][tc] = piece;
  next.board[fr][fc] = ' ';

  if (isKingInCheckOrFacing(next, pieceIsRed)) return null;
  return toFen({ board: next.board, isRedTurn: !pos.isRedTurn });
}

export function isLegalMove(fen: string, uciMove: string): boolean {
  const mv = uciMove.trim().toLowerCase();
  if (mv.length < 4) return false;
  return generateLegalMoves(fen).includes(mv.slice(0, 4));
}

export function isLegalMoveStrict(
  currentBoard: string,
  uciMove: string,
  myColorIsRed: boolean
): boolean {
  const mv = uciMove.trim().toLowerCase();
  if (mv.length < 4) return false;
  const from = mv.slice(0, 2);
  const to = mv.slice(2, 4);
  if (from === to) return false;

  const fullFen = `${extractPlacement(currentBoard)} ${myColorIsRed ? 'w' : 'b'} - - 0 1`;
  const pos = parseFen(fullFen);
  if (!pos) return false;

  const fc = from.charCodeAt(0) - 97;
  const fr = from.charCodeAt(1) - 48;
  const tc = to.charCodeAt(0) - 97;
  const tr = to.charCodeAt(1) - 48;

  if (fc < 0 || fc >= 9 || fr < 0 || fr >= 10 || tc < 0 || tc >= 9 || tr < 0 || tr >= 10) {
    return false;
  }

  const piece = pos.board[fr][fc];
  if (piece === ' ' || isUpperCase(piece) !== myColorIsRed) return false;

  const target = pos.board[tr][tc];
  if (target !== ' ' && isUpperCase(target) === myColorIsRed) return false;

  if (!generateLegalMoves(fullFen).includes(from + to)) return false;

  const next = clonePosition(pos);
  next.board[tr][tc] = piece;
  next.board[fr][fc] = ' ';
  return !isKingInCheckOrFacing(next, myColorIsRed);
}

export function hasOnlyOneLegalMove(fen: string): string | null {
  const legal = generateLegalMoves(fen);
  return legal.length === 1 ? legal[0] : null;
}

export function verifyMoveHistoryMatchesBoard(
  initialFen: string,
  moves: readonly string[],
  currentPlacement: string,
  expectedRedTurn: boolean
): boolean {
  const initTrim = initialFen.trim();
  const curTrim = currentPlacement.trim();
  if (!initTrim || !curTrim) return false;
  if (!parseFen(initTrim)) return false;

  let curFen = initTrim;
  for (const rawMove of moves) {
    const mv = rawMove.trim().toLowerCase();
    if (mv.length < 4 || !isLegalMove(curFen, mv)) return false;
    const next = applyMove(curFen, mv);
    if (!next) return false;
    curFen = next;
  }

  const replayed = parseFen(curFen);
  const expected = parseFen(`${extractPlacement(curTrim)} ${expectedRedTurn ? 'w' : 'b'} - - 0 1`);
  if (!replayed || !expected || replayed.isRedTurn !== expectedRedTurn) return false;

  for (let r = 0; r < 10; r++) {
    for (let c = 0; c < 9; c++) {
      if (replayed.board[r][c] !== expected.board[r][c]) return false;
    }
  }
  return true;
}

export function resolveSafePositionArgs(
  initialFen: string,
  moves: readonly string[],
  currentPlacement: string,
  expectedRedTurn: boolean
): { baseFen: string; moves: string[] } {
  const placement = extractPlacement(currentPlacement);
  const directFen = `${placement} ${expectedRedTurn ? 'w' : 'b'} - - 0 1`;
  if (
    moves.length > 0 &&
    verifyMoveHistoryMatchesBoard(initialFen, moves, placement, expectedRedTurn)
  ) {
    return { baseFen: initialFen.trim(), moves: [...moves] };
  }
  return { baseFen: directFen, moves: [] };
}

export function isFenLegallySane(fen: string): boolean {
  const pos = parseFen(fen);
  if (!pos) return false;
  // Side that just moved must NOT be in check or facing king
  return !isKingInCheckOrFacing(pos, extractTurnChar(fen) === 'b');
}

export function isSideInCheck(placementOrFen: string, sideIsRed: boolean): boolean {
  const pos = parseFen(`${extractPlacement(placementOrFen)} ${sideIsRed ? 'w' : 'b'} - - 0 1`);
  if (!pos) return false;
  return isKingInCheckOrFacing(pos, sideIsRed);
}

export function isCaptureMove(fen: string, uciMove: string): boolean {
  const mv = uciMove.trim().toLowerCase();
  if (mv.length < 4) return false;
  const pos = parseFen(fen);
  if (!pos) return false;
  const tc = mv.charCodeAt(2) - 97;
  const tr = mv.charCodeAt(3) - 48;
  if (tc < 0 || tc >= 9 || tr < 0 || tr >= 10) return false;
  return pos.board[tr][tc] !== ' ';
}

export function getPieceAtSquare(fenOrPlacement: string, uciSquare: string): string | null {
  const sq = uciSquare.trim().toLowerCase();
  if (sq.length < 2) return null;
  const pos = parseFen(`${extractPlacement(fenOrPlacement)} w - - 0 1`);
  if (!pos) return null;
  const c = sq.charCodeAt(0) - 97;
  const r = sq.charCodeAt(1) - 48;
  if (c < 0 || c >= 9 || r < 0 || r >= 10) return null;
  const ch = pos.board[r][c];
  return ch === ' ' ? null : ch;
}

export function isOwnPieceAtUciSquare(
  fenOrPlacement: string,
  uciSquare: string,
  mySideIsRed: boolean
): boolean {
  if (uciSquare.length < 2) return false;
  const pos = parseFen(`${extractPlacement(fenOrPlacement)} ${mySideIsRed ? 'w' : 'b'} - - 0 1`);
  if (!pos) return false;
  const c = uciSquare.toLowerCase().charCodeAt(0) - 97;
  const r = uciSquare.charCodeAt(1) - 48;
  if (c < 0 || c >= 9 || r < 0 || r >= 10) return false;
  return isOwnPiece(pos.board[r][c], mySideIsRed);
}

export function countPieces(placementOrFen: string): number {
  const placement = extractPlacement(placementOrFen);
  let count = 0;
  for (let i = 0; i < placement.length; i++) {
    const code = placement.charCodeAt(i);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      count++;
    }
  }
  return count;
}

/**
 * 1:1 port of BoardStateTracker.getTacticalComplexityMetrics()
 */
export function computeTacticalMetrics(placementOrFen: string): TacticalBoardMetrics {
  const pos = parseFen(`${extractPlacement(placementOrFen)} w - - 0 1`);
  if (!pos) {
    return { totalPieces: 32, majorAttackers: 12, piecesAcrossRiver: 0 };
  }
  let totalPieces = 0;
  let majorAttackers = 0;
  let piecesAcrossRiver = 0;

  for (let r = 0; r < 10; r++) {
    for (let c = 0; c < 9; c++) {
      const ch = pos.board[r][c];
      if (ch !== ' ') {
        totalPieces++;
        const up = ch.toUpperCase();
        if (up === 'C' || up === 'N' || up === 'R') {
          majorAttackers++;
        }
        const isRed = isUpperCase(ch);
        if ((isRed && r >= 5) || (!isRed && r <= 4)) {
          piecesAcrossRiver++;
        }
      }
    }
  }

  return { totalPieces, majorAttackers, piecesAcrossRiver };
}
