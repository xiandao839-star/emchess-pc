/**
 * OpeningBookManager — 1:1 bit-exact port of com.xiangqi.assistant.domain.OpeningBookManager
 *
 * Reads the exact 16-byte Big-Endian binary format used by assets/extreme_book.bin
 * using the exact SplitMix64 Zobrist hashing constants ("XQEXTREM" seed).
 */

import * as fs from 'fs';
import { isRedStartposFen, selectAggressiveRedStartposMove } from './sharpMoveSelector';

const MASK_64 = (1n << 64n) - 1n;
const ZOBRIST_SEED = 0x585145585452454dn; // 6363943994125337933L
const SPLITMIX_INC = 0x9e3779b97f4a7c15n; // -7046029254386353131L
const SPLITMIX_MUL1 = 0xbf58476d1ce4e5b9n; // -4658895280553007687L
const SPLITMIX_MUL2 = 0x94d049bb133111ebn; // -7723592293110705685L
const BLACK_TO_MOVE_SEED = 0xaf93dc10563778ben; // -5795046332771632962L

export const ENTRY_SIZE = 16;

function splitMix64(xInit: bigint): bigint {
  const j = (xInit + SPLITMIX_INC) & MASK_64;
  const j2 = ((j ^ (j >> 30n)) * SPLITMIX_MUL1) & MASK_64;
  const j3 = ((j2 ^ (j2 >> 27n)) * SPLITMIX_MUL2) & MASK_64;
  return (j3 ^ (j3 >> 31n)) & MASK_64;
}

const PIECE_KEYS: bigint[] = (() => {
  const arr: bigint[] = new Array(1260);
  for (let i = 0; i < 1260; i++) {
    const seed = (BigInt(i + 1) * SPLITMIX_INC + ZOBRIST_SEED) & MASK_64;
    arr[i] = splitMix64(seed);
  }
  return arr;
})();

const BLACK_TO_MOVE_KEY = splitMix64(BLACK_TO_MOVE_SEED);

function pieceToIndex(ch: string): number {
  switch (ch) {
    case 'K':
      return 0;
    case 'A':
      return 1;
    case 'B':
      return 2;
    case 'N':
      return 3;
    case 'R':
      return 4;
    case 'C':
      return 5;
    case 'P':
      return 6;
    case 'k':
      return 7;
    case 'a':
      return 8;
    case 'b':
      return 9;
    case 'n':
      return 10;
    case 'r':
      return 11;
    case 'c':
      return 12;
    case 'p':
      return 13;
    default:
      return -1;
  }
}

export interface BookEntry {
  key: bigint;
  fromSq: number;
  toSq: number;
  uciMove: string;
  weight: number;
  learn: number;
}

export interface BookHit {
  uciMove: string;
  weight: number;
  candidateCount: number;
  zobristHex: string;
  sourceLabel: string;
}

export function computeZobristHash(fen: string): bigint | null {
  const parts = fen.trim().split(/\s+/);
  if (parts.length === 0 || !parts[0]) return null;
  const boardStr = parts[0];
  const turnStr = parts[1] ?? 'w';

  let hash = 0n;
  let col = 0;
  let row = 9;

  for (let i = 0; i < boardStr.length; i++) {
    const ch = boardStr[i];
    if (ch === '/') {
      if (col !== 9 || --row < 0) return null;
      col = 0;
    } else if (ch >= '1' && ch <= '9') {
      col += ch.charCodeAt(0) - 48;
      if (col > 9) return null;
    } else {
      const idx = pieceToIndex(ch);
      if (idx < 0 || row < 0 || row >= 10 || col < 0 || col >= 9) return null;
      hash ^= PIECE_KEYS[idx * 90 + row * 9 + col];
      col++;
    }
  }

  if (row !== 0 || col !== 9) return null;
  if (turnStr.toLowerCase() === 'b') {
    hash ^= BLACK_TO_MOVE_KEY;
  }
  return hash & MASK_64;
}

export function formatUnsignedHex(hash: bigint): string {
  return (hash & MASK_64).toString(16).padStart(16, '0');
}

function sqToUci(sq: number): string | null {
  if (sq < 0 || sq >= 90) return null;
  return String.fromCharCode((sq % 9) + 97) + String(Math.floor(sq / 9));
}

export class OpeningBookManager {
  private activeBookBytes: Buffer | null = null;
  private activeBookSource = 'extreme_book.bin';
  private activeEntryCount = 0;
  private enabled = true;

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public loadFromFile(filePath: string, sourceLabel?: string): boolean {
    if (!fs.existsSync(filePath)) return false;
    const bytes = fs.readFileSync(filePath);
    return this.loadFromBytes(bytes, sourceLabel ?? filePath.split(/[\\/]/).pop() ?? 'book.bin');
  }

  public loadFromBytes(bytes: Buffer | Uint8Array, sourceLabel = 'memory.bin'): boolean {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (buf.length < ENTRY_SIZE) return false;
    this.activeBookBytes = buf;
    this.activeBookSource = sourceLabel;
    this.activeEntryCount = Math.floor(buf.length / ENTRY_SIZE);
    return true;
  }

  public getActiveBookInfo(): { sourceLabel: string; entryCount: number } {
    return { sourceLabel: this.activeBookSource, entryCount: this.activeEntryCount };
  }

  private decodeEntry(bytes: Buffer, entryIndex: number): BookEntry | null {
    const off = entryIndex * ENTRY_SIZE;
    if (off < 0 || off + ENTRY_SIZE > bytes.length) return null;
    const key = bytes.readBigUInt64BE(off);
    const rawMove = bytes.readUInt16BE(off + 8);
    const weight = bytes.readUInt16BE(off + 10);
    const learn = bytes.readInt32BE(off + 12);
    const fromSq = (rawMove >>> 7) & 127;
    const toSq = rawMove & 127;
    const fromUci = sqToUci(fromSq);
    const toUci = sqToUci(toSq);
    if (!fromUci || !toUci) return null;
    return {
      key,
      fromSq,
      toSq,
      uciMove: fromUci + toUci,
      weight,
      learn,
    };
  }

  public lookupAllEntries(fen: string): BookEntry[] {
    const bytes = this.activeBookBytes;
    const count = this.activeEntryCount;
    if (!bytes || count <= 0) return [];
    const hash = computeZobristHash(fen);
    if (hash === null) return [];

    // Binary search for lower bound of unsigned 64-bit hash
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const midKey = bytes.readBigUInt64BE(mid * ENTRY_SIZE);
      if (midKey < hash) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    const matches: BookEntry[] = [];
    for (let i = lo; i < count; i++) {
      const entry = this.decodeEntry(bytes, i);
      if (!entry || entry.key !== hash) break;
      matches.push(entry);
    }
    return matches;
  }

  /**
   * 1:1 port of OpeningBookManager.lookupMove(fen, rng)
   */
  public lookupMove(fen: string, rng: () => number = Math.random): BookHit | null {
    if (!this.enabled) return null;

    if (isRedStartposFen(fen)) {
      const move = selectAggressiveRedStartposMove(rng);
      const hash = computeZobristHash(fen) ?? 0n;
      return {
        uciMove: move,
        weight: move === 'c3c4' ? 10 : 45,
        candidateCount: 3,
        zobristHex: formatUnsignedHex(hash),
        sourceLabel: 'sharp_red_opening',
      };
    }

    const hash = computeZobristHash(fen);
    if (hash === null) return null;
    const matches = this.lookupAllEntries(fen);
    if (matches.length === 0) return null;

    let maxWeight = matches[0].weight;
    for (let i = 1; i < matches.length; i++) {
      if (matches[i].weight > maxWeight) maxWeight = matches[i].weight;
    }

    const threshold = Math.max(Math.floor((maxWeight * 7) / 10), 1);
    let filtered = matches.filter((e) => e.weight >= threshold);
    if (filtered.length === 0) filtered = matches;

    let totalWeight = 0;
    for (const e of filtered) {
      totalWeight += Math.max(e.weight, 1);
    }

    const pick = Math.floor(rng() * totalWeight);
    let acc = 0;
    let chosen = filtered[0];
    for (const e of filtered) {
      acc += Math.max(e.weight, 1);
      if (pick < acc) {
        chosen = e;
        break;
      }
    }

    return {
      uciMove: chosen.uciMove,
      weight: chosen.weight,
      candidateCount: matches.length,
      zobristHex: formatUnsignedHex(hash),
      sourceLabel: this.activeBookSource,
    };
  }
}
