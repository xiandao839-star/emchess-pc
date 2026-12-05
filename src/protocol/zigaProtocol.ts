/**
 * ZigaProtocolDecoder — 1:1 port of com.xiangqi.assistant.service.ZigaProtocolDecoder
 * PLUS Socket.IO / Engine.IO text & JSON event decoding for PC WebView Socket.IO bridge.
 *
 * Supports BOTH:
 *  1. Ziga binary WebSocket payloads (CMD_MOVE=28, CMD_GAME_STATE_2C=44, CMD_MATCH_INFO_C6=198,
 *     CMD_GAME_END_8A=138, CMD_GAME_END_FD=253, CMD_ROOM_SYNC_1B/33, CMD_HEARTBEAT_A8, etc.)
 *  2. Socket.IO / Engine.IO frames (e.g. `42["move", {...}]`, `42["game_start", {...}]`, JSON payloads)
 */

export const ZIGA_CMD = {
  ZIGA_WS_PORT: 18090,
  CMD_CHAT_OUT_17: 23,
  CMD_CHAT_IN_18: 24,
  CMD_ROOM_SYNC_1B: 27,
  CMD_MOVE: 28,
  CMD_GAME_STATE_24: 36,
  CMD_STATE_PROBE_27: 39,
  CMD_GAME_STATE_2C: 44,
  CMD_ROOM_SYNC_33: 51,
  CMD_GAME_END_8A: 138,
  CMD_HEARTBEAT_A8: 168,
  CMD_MATCH_INFO_C6: 198,
  CMD_STATE_PROBE_CE: 206,
  CMD_GAME_END_FD: 253,
} as const;

export type SignalType =
  | 'NEW_MATCH'
  | 'MATCH_READY'
  | 'SEAT_WAITING_READY'
  | 'SEAT_READY'
  | 'MATCH_STARTED'
  | 'ROOM_SYNC'
  | 'GAME_START_OR_STATE'
  | 'STATE_PROBE'
  | 'CHAT_MSG_IN'
  | 'CHAT_MSG_OUT'
  | 'GAME_END'
  | 'HEARTBEAT';

export type ZigaEvent =
  | {
      kind: 'move';
      direction: 'IN' | 'OUT';
      fromCol: number;
      fromRow: number;
      toCol: number;
      toRow: number;
      uciMove: string;
      rawPayloadLen: number;
      remainSeconds: number;
    }
  | {
      kind: 'signal';
      direction: 'IN' | 'OUT';
      commandByte: number;
      signalType: SignalType;
      byte7: number;
      byte8: number;
      rawPayloadLen: number;
      rawHex: string;
      fen?: string;
      redBottom?: boolean;
      turn?: 'w' | 'b';
    };

export function toHexCompact(payload: Uint8Array, maxBytes = 64): string {
  const len = Math.min(payload.length, maxBytes);
  const parts: string[] = [];
  for (let i = 0; i < len; i++) {
    parts.push(payload[i].toString(16).toUpperCase().padStart(2, '0'));
  }
  return parts.join(' ');
}

export function toUciSquare(
  col: number,
  row: number,
  _redBottom: boolean,
  rotated180 = false
): string | null {
  if (col < 0 || col >= 9 || row < 0 || row >= 10) return null;
  const c = rotated180 ? 8 - col : col;
  const r = rotated180 ? 9 - row : row;
  return String.fromCharCode(c + 97) + String(r);
}

export function toUciMove(
  fromCol: number,
  fromRow: number,
  toCol: number,
  toRow: number,
  redBottom: boolean,
  rotated180 = false
): string | null {
  const from = toUciSquare(fromCol, fromRow, redBottom, rotated180);
  const to = toUciSquare(toCol, toRow, redBottom, rotated180);
  if (!from || !to || from === to) return null;
  return from + to;
}

export function uciToZigaCoords(
  uciMove: string,
  _redBottom: boolean,
  rotated180 = false
): [number, number, number, number] | null {
  if (uciMove.length < 4) return null;
  let fc = uciMove.toLowerCase().charCodeAt(0) - 97;
  let fr = uciMove.charCodeAt(1) - 48;
  let tc = uciMove.toLowerCase().charCodeAt(2) - 97;
  let tr = uciMove.charCodeAt(3) - 48;
  if (fc < 0 || fc >= 9 || fr < 0 || fr >= 10 || tc < 0 || tc >= 9 || tr < 0 || tr >= 10) {
    return null;
  }
  if (rotated180) {
    fc = 8 - fc;
    fr = 9 - fr;
    tc = 8 - tc;
    tr = 9 - tr;
  }
  return [fc, fr, tc, tr];
}

/**
 * 1:1 port of ZigaProtocolDecoder.decode(direction, payload, redBottom) for binary frames.
 */
export function decodeBinaryZigaFrame(
  direction: 'IN' | 'OUT',
  payload: Uint8Array,
  redBottom: boolean,
  rotated180 = false
): ZigaEvent | null {
  if (payload.length === 0) return null;

  const cmdOffset =
    payload.length >= 3 && ((payload[0] << 8) | payload[1]) === payload.length - 2 ? 2 : 0;
  const cmd = payload[cmdOffset];

  switch (cmd) {
    case ZIGA_CMD.CMD_CHAT_OUT_17:
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'CHAT_MSG_OUT',
        byte7: 0,
        byte8: 0,
        rawPayloadLen: payload.length,
        rawHex: toHexCompact(payload, 32),
      };

    case ZIGA_CMD.CMD_CHAT_IN_18:
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'CHAT_MSG_IN',
        byte7: 0,
        byte8: 0,
        rawPayloadLen: payload.length,
        rawHex: toHexCompact(payload, 32),
      };

    case ZIGA_CMD.CMD_ROOM_SYNC_1B:
    case ZIGA_CMD.CMD_ROOM_SYNC_33:
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'ROOM_SYNC',
        byte7: 0,
        byte8: 0,
        rawPayloadLen: payload.length,
        rawHex: '',
      };

    case ZIGA_CMD.CMD_MOVE:
      return decodeBinaryMove(direction, payload, cmdOffset, redBottom, rotated180);

    case ZIGA_CMD.CMD_GAME_STATE_24:
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'GAME_START_OR_STATE',
        byte7: 0,
        byte8: 0,
        rawPayloadLen: payload.length,
        rawHex: toHexCompact(payload, 64),
      };

    case ZIGA_CMD.CMD_STATE_PROBE_27:
    case ZIGA_CMD.CMD_STATE_PROBE_CE:
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'STATE_PROBE',
        byte7: 0,
        byte8: 0,
        rawPayloadLen: payload.length,
        rawHex: toHexCompact(payload, 64),
      };

    case ZIGA_CMD.CMD_GAME_STATE_2C: {
      const byte7 = payload.length > 7 ? payload[7] : 0;
      const byte8 = payload.length > 8 ? payload[8] : 0;
      let signalType: SignalType;
      if (byte8 === 0) signalType = 'MATCH_STARTED';
      else if (byte8 === 1) signalType = 'SEAT_READY';
      else if (byte8 === 2) signalType = 'SEAT_WAITING_READY';
      else signalType = 'GAME_END';
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType,
        byte7,
        byte8,
        rawPayloadLen: payload.length,
        rawHex: '',
      };
    }

    case ZIGA_CMD.CMD_GAME_END_8A:
    case ZIGA_CMD.CMD_GAME_END_FD:
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'GAME_END',
        byte7: 0,
        byte8: 0,
        rawPayloadLen: payload.length,
        rawHex: '',
      };

    case ZIGA_CMD.CMD_HEARTBEAT_A8:
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'HEARTBEAT',
        byte7: 0,
        byte8: 0,
        rawPayloadLen: payload.length,
        rawHex: '',
      };

    case ZIGA_CMD.CMD_MATCH_INFO_C6:
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'NEW_MATCH',
        byte7: 0,
        byte8: 0,
        rawPayloadLen: payload.length,
        rawHex: '',
      };

    default:
      return null;
  }
}

function decodeBinaryMove(
  direction: 'IN' | 'OUT',
  payload: Uint8Array,
  cmdOffset: number,
  redBottom: boolean,
  rotated180: boolean
): ZigaEvent | null {
  if (payload.length !== 15 && payload.length !== 11) return null;
  if (cmdOffset + 8 >= payload.length) return null;

  const fromCol = payload[cmdOffset + 5];
  const fromRow = payload[cmdOffset + 6];
  const toCol = payload[cmdOffset + 7];
  const toRow = payload[cmdOffset + 8];

  let remainSeconds = -1;
  if (cmdOffset + 12 < payload.length) {
    const val =
      ((payload[cmdOffset + 9] << 24) >>> 0) |
      (payload[cmdOffset + 10] << 16) |
      (payload[cmdOffset + 11] << 8) |
      payload[cmdOffset + 12];
    if (val >= 0 && val <= 86400) {
      remainSeconds = val;
    }
  }

  const uciMove = toUciMove(fromCol, fromRow, toCol, toRow, redBottom, rotated180);
  if (!uciMove) return null;

  return {
    kind: 'move',
    direction,
    fromCol,
    fromRow,
    toCol,
    toRow,
    uciMove,
    rawPayloadLen: payload.length,
    remainSeconds,
  };
}

/**
 * Decode Socket.IO / Engine.IO text frames (e.g. `42["move", {"from":"h2","to":"e2"}]`,
 * `42["game_start", {"side":"red","fen":"..."}]`, or plain JSON objects).
 */
export function decodeSocketIoTextFrame(
  direction: 'IN' | 'OUT',
  rawText: string,
  redBottom: boolean,
  rotated180 = false
): ZigaEvent | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // Engine.IO ping/pong
  if (trimmed === '2' || trimmed === '3') {
    return {
      kind: 'signal',
      direction,
      commandByte: ZIGA_CMD.CMD_HEARTBEAT_A8,
      signalType: 'HEARTBEAT',
      byte7: 0,
      byte8: 0,
      rawPayloadLen: trimmed.length,
      rawHex: '',
    };
  }

  let eventName = '';
  let data: Record<string, unknown> | null = null;

  // Socket.IO EVENT packet: `42[...]` or `42/namespace,[...]`
  const sioMatch = trimmed.match(/^42(?:\/[^,\[]+,)?(\[[\s\S]*\])$/);
  if (sioMatch) {
    try {
      const arr = JSON.parse(sioMatch[1]);
      if (Array.isArray(arr) && typeof arr[0] === 'string') {
        eventName = arr[0].toLowerCase();
        if (arr[1] && typeof arr[1] === 'object') {
          data = arr[1] as Record<string, unknown>;
        } else if (typeof arr[1] === 'string') {
          data = { move: arr[1] };
        }
      }
    } catch {
      return null;
    }
  } else if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      eventName = String(parsed.event ?? parsed.type ?? parsed.cmd ?? '').toLowerCase();
      data = (parsed.data && typeof parsed.data === 'object'
        ? (parsed.data as Record<string, unknown>)
        : parsed) as Record<string, unknown>;
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (!data) return null;

  // 1. Check for UCI / coordinate move payload
  const uciCandidate =
    (typeof data.uci === 'string' && data.uci) ||
    (typeof data.uciMove === 'string' && data.uciMove) ||
    (typeof data.move === 'string' && data.move) ||
    (typeof data.from === 'string' && typeof data.to === 'string' ? data.from + data.to : '');

  if (uciCandidate && /^[a-i][0-9][a-i][0-9]$/i.test(uciCandidate.trim())) {
    const clean = uciCandidate.trim().toLowerCase();
    const coords = uciToZigaCoords(clean, redBottom, false);
    if (coords) {
      return {
        kind: 'move',
        direction,
        fromCol: coords[0],
        fromRow: coords[1],
        toCol: coords[2],
        toRow: coords[3],
        uciMove: clean,
        rawPayloadLen: trimmed.length,
        remainSeconds: typeof data.remainSeconds === 'number' ? data.remainSeconds : -1,
      };
    }
  }

  // Numeric coordinate fields (fromCol/fromRow/toCol/toRow or x1/y1/x2/y2)
  const fc = numField(data, ['fromCol', 'fromX', 'x1', 'fx', 'startX']);
  const fr = numField(data, ['fromRow', 'fromY', 'y1', 'fy', 'startY']);
  const tc = numField(data, ['toCol', 'toX', 'x2', 'tx', 'endX']);
  const tr = numField(data, ['toRow', 'toY', 'y2', 'ty', 'endY']);
  if (fc !== null && fr !== null && tc !== null && tr !== null) {
    const uciMove = toUciMove(fc, fr, tc, tr, redBottom, rotated180);
    if (uciMove) {
      return {
        kind: 'move',
        direction,
        fromCol: fc,
        fromRow: fr,
        toCol: tc,
        toRow: tr,
        uciMove,
        rawPayloadLen: trimmed.length,
        remainSeconds: typeof data.remainSeconds === 'number' ? data.remainSeconds : -1,
      };
    }
  }

  // 2. Match lifecycle / board sync signals
  const fen = typeof data.fen === 'string' ? data.fen : undefined;
  const sideStr = String(data.side ?? data.color ?? data.myColor ?? '').toLowerCase();
  const parsedRedBottom =
    typeof data.redBottom === 'boolean'
      ? data.redBottom
      : sideStr === 'red' || sideStr === 'w' || sideStr === 'r'
      ? true
      : sideStr === 'black' || sideStr === 'b'
      ? false
      : undefined;
  const turnStr = String(data.turn ?? '').toLowerCase();
  const parsedTurn: 'w' | 'b' | undefined =
    turnStr === 'b' || turnStr === 'black'
      ? 'b'
      : turnStr === 'w' || turnStr === 'r' || turnStr === 'red'
      ? 'w'
      : undefined;

  if (
    eventName.includes('end') ||
    eventName.includes('over') ||
    eventName.includes('finish') ||
    eventName.includes('resign')
  ) {
    return {
      kind: 'signal',
      direction,
      commandByte: ZIGA_CMD.CMD_GAME_END_FD,
      signalType: 'GAME_END',
      byte7: 0,
      byte8: 0,
      rawPayloadLen: trimmed.length,
      rawHex: '',
    };
  }

  if (
    eventName.includes('start') ||
    eventName.includes('new_match') ||
    eventName.includes('match_info')
  ) {
    return {
      kind: 'signal',
      direction,
      commandByte: ZIGA_CMD.CMD_GAME_STATE_2C,
      signalType: 'MATCH_STARTED',
      byte7: 0,
      byte8: 0,
      rawPayloadLen: trimmed.length,
      rawHex: '',
      fen,
      redBottom: parsedRedBottom,
      turn: parsedTurn,
    };
  }

  if (fen || eventName.includes('state') || eventName.includes('sync') || eventName.includes('board')) {
    return {
      kind: 'signal',
      direction,
      commandByte: ZIGA_CMD.CMD_GAME_STATE_24,
      signalType: 'GAME_START_OR_STATE',
      byte7: 0,
      byte8: 0,
      rawPayloadLen: trimmed.length,
      rawHex: '',
      fen,
      redBottom: parsedRedBottom,
      turn: parsedTurn,
    };
  }

  return null;
}

function numField(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'number' && Number.isInteger(v)) return v;
  }
  return null;
}
