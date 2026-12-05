/**
 * DebugRingBuffer — Always-On In-Memory Black-Box Logger (RAM only, max 1,000 entries).
 *
 * Captures every WebSocket IN/OUT packet and state transition from app startup even
 * while the Hidden Debug Panel is closed. Never writes to disk unless explicitly
 * triggered by the user clicking "Lưu file .txt".
 */

export interface DebugBufferEntryInput {
  timestamp: number;
  direction: 'IN' | 'OUT' | 'SYS';
  isBinary: boolean;
  size: number;
  rawPreview: string;
  parsedEvent: string;
  phase: string;
  mySide: string;
  turn: string;
  roomId: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

export function formatDebugTimestamp(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(
    d.getMilliseconds()
  )}`;
}

export function formatDebugFilename(now: Date = new Date()): string {
  const yyyy = now.getFullYear();
  const mm = pad2(now.getMonth() + 1);
  const dd = pad2(now.getDate());
  const hh = pad2(now.getHours());
  const mi = pad2(now.getMinutes());
  const ss = pad2(now.getSeconds());
  return `emchess-debug-${yyyy}${mm}${dd}-${hh}${mi}${ss}.txt`;
}

export function formatDebugEntryLine(entry: DebugBufferEntryInput): string {
  const ts = formatDebugTimestamp(entry.timestamp);
  const kindTag = entry.direction === 'SYS' ? 'SYS' : entry.isBinary ? `${entry.direction}:BIN(${entry.size}B)` : `${entry.direction}:TXT(${entry.size}B)`;
  return `[${ts}] [${kindTag}] ${entry.rawPreview} | ${entry.parsedEvent} | [State: ${entry.phase} / ${entry.mySide} / turn=${entry.turn} / room=${entry.roomId}]`;
}

export class DebugRingBuffer {
  private readonly capacity: number;
  private readonly lines: string[] = [];

  constructor(capacity = 1000) {
    this.capacity = Math.max(10, capacity);
  }

  public push(entry: DebugBufferEntryInput): string {
    const formatted = formatDebugEntryLine(entry);
    this.lines.push(formatted);
    if (this.lines.length > this.capacity) {
      this.lines.shift();
    }
    return formatted;
  }

  public getAll(): string[] {
    return this.lines.slice();
  }

  public getText(): string {
    return this.lines.join('\n');
  }

  public size(): number {
    return this.lines.length;
  }

  public clear(): void {
    this.lines.length = 0;
  }
}
