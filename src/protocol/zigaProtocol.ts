/**
 * ZigaProtocol — Native WebSocket binary & Socket.IO/JSON decoder + outgoing packet encoder.
 *
 * Supports BOTH:
 *  1. Ziga binary WebSocket payloads (CMD_MOVE=28, CMD_CHAT_OUT_17=23, CMD_GAME_STATE_2C=44,
 *     CMD_MATCH_INFO_C6=198, CMD_GAME_END_8A=138, CMD_GAME_END_FD=253, CMD_ROOM_SYNC_1B/33, etc.)
 *  2. Socket.IO / Engine.IO / JSON text frames (e.g. `42["move", {...}]`, `42["chat", {...}]`, etc.)
 *  3. Automatic template capture of outgoing move & chat packets so ws.send() injection
 *     mirrors the live session's exact header, opcode, sequence ID, and wire schema.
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
  | 'USER_INFO'
  | 'STATE_PROBE'
  | 'CHAT_MSG_IN'
  | 'CHAT_MSG_OUT'
  | 'GAME_END'
  | 'HEARTBEAT';

export type GameResultKind = 'win' | 'loss' | 'draw';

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
      isSpectator?: boolean;
      myUserId?: string;
      redUserId?: string;
      blackUserId?: string;
      gameResult?: GameResultKind;
    };

export interface EncodedWsPayload {
  isBinary: boolean;
  base64?: string;
  text?: string;
}

export type CapturedMoveTemplate =
  | {
      kind: 'binary';
      templateBytes: Uint8Array;
      cmdOffset: number;
      hasLengthPrefix: boolean;
      seqOffset: number | null;
      seqCounter: number;
    }
  | {
      kind: 'socketio';
      prefix: string; // e.g. '42' or '42/game,'
      eventName: string;
      sampleObj: Record<string, unknown>;
      format: 'uci' | 'from_to_sq' | 'xy_num';
      uciKey?: string;
      coordKeys?: [string, string, string, string];
    }
  | {
      kind: 'json';
      wrapperKey: string | null; // 'data' if nested
      rootSample: Record<string, unknown>;
      sampleObj: Record<string, unknown>;
      format: 'uci' | 'from_to_sq' | 'xy_num';
      uciKey?: string;
      coordKeys?: [string, string, string, string];
    };

export type CapturedChatTemplate =
  | {
      kind: 'binary';
      prefixBytes: Uint8Array; // bytes before 2-byte UTF-8 length + text (after optional frame length prefix)
      hasFrameLengthPrefix: boolean;
      hasTextLengthPrefix: boolean;
      suffixBytes: Uint8Array;
    }
  | {
      kind: 'socketio';
      prefix: string;
      eventName: string;
      sampleObj: Record<string, unknown> | null;
      textKey: string;
    }
  | {
      kind: 'json';
      wrapperKey: string | null;
      rootSample: Record<string, unknown>;
      sampleObj: Record<string, unknown>;
      textKey: string;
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
        byte7: payload.length > 7 ? payload[7] : 0,
        byte8: payload.length > 8 ? payload[8] : 0,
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
        byte7: payload.length > 7 ? payload[7] : 0,
        byte8: payload.length > 8 ? payload[8] : 0,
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
        byte7: payload.length > 7 ? payload[7] : 0,
        byte8: payload.length > 8 ? payload[8] : 0,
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
        byte7: payload.length > 7 ? payload[7] : 0,
        byte8: payload.length > 8 ? payload[8] : 0,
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
  if (payload.length !== 15 && payload.length !== 11 && payload.length !== 13 && payload.length !== 9) {
    return null;
  }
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
 * Captures an outgoing binary move frame (`CMD_MOVE=28`) as a reusable wire template.
 */
export function captureBinaryMoveTemplate(payload: Uint8Array): CapturedMoveTemplate | null {
  if (payload.length < 9) return null;
  const hasLengthPrefix =
    payload.length >= 3 && ((payload[0] << 8) | payload[1]) === payload.length - 2;
  const cmdOffset = hasLengthPrefix ? 2 : 0;
  if (payload[cmdOffset] !== ZIGA_CMD.CMD_MOVE) return null;
  if (cmdOffset + 8 >= payload.length) return null;

  const copy = new Uint8Array(payload);
  // Byte at cmdOffset + 1 or cmdOffset + 4 is often a sequence/session byte in Ziga binary frames
  const seqOffset = cmdOffset + 1 < cmdOffset + 5 ? cmdOffset + 1 : null;
  return {
    kind: 'binary',
    templateBytes: copy,
    cmdOffset,
    hasLengthPrefix,
    seqOffset,
    seqCounter: seqOffset !== null ? copy[seqOffset] : 0,
  };
}

/**
 * Captures an outgoing binary chat frame (`CMD_CHAT_OUT_17=23`) as a reusable wire template.
 */
export function captureBinaryChatTemplate(payload: Uint8Array): CapturedChatTemplate | null {
  if (payload.length < 4) return null;
  const hasFrameLengthPrefix =
    payload.length >= 3 && ((payload[0] << 8) | payload[1]) === payload.length - 2;
  const cmdOffset = hasFrameLengthPrefix ? 2 : 0;
  if (payload[cmdOffset] !== ZIGA_CMD.CMD_CHAT_OUT_17) return null;

  // Locate 2-byte big-endian string length marker inside payload body
  let textLenOffset = -1;
  for (let i = cmdOffset + 1; i + 2 <= payload.length; i++) {
    const candidateLen = (payload[i] << 8) | payload[i + 1];
    if (candidateLen >= 1 && i + 2 + candidateLen <= payload.length) {
      textLenOffset = i;
      break;
    }
  }

  if (textLenOffset >= 0) {
    const textLen = (payload[textLenOffset] << 8) | payload[textLenOffset + 1];
    const prefixBytes = new Uint8Array(payload.slice(cmdOffset, textLenOffset));
    const suffixBytes = new Uint8Array(payload.slice(textLenOffset + 2 + textLen));
    return {
      kind: 'binary',
      prefixBytes,
      hasFrameLengthPrefix,
      hasTextLengthPrefix: true,
      suffixBytes,
    };
  }

  return {
    kind: 'binary',
    prefixBytes: new Uint8Array(payload.slice(cmdOffset, Math.min(payload.length, cmdOffset + 5))),
    hasFrameLengthPrefix,
    hasTextLengthPrefix: false,
    suffixBytes: new Uint8Array(0),
  };
}

/**
 * Captures an outgoing Socket.IO or JSON text move frame as a reusable wire template.
 */
export function captureTextMoveTemplate(rawText: string): CapturedMoveTemplate | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const sioMatch = trimmed.match(/^(42(?:\/[^,\[]+,)?)(\[[\s\S]*\])$/);
  if (sioMatch) {
    try {
      const arr = JSON.parse(sioMatch[2]);
      if (Array.isArray(arr) && typeof arr[0] === 'string' && arr[1] && typeof arr[1] === 'object') {
        const obj = arr[1] as Record<string, unknown>;
        const shape = detectMoveObjectShape(obj);
        if (shape) {
          return {
            kind: 'socketio',
            prefix: sioMatch[1],
            eventName: arr[0],
            sampleObj: { ...obj },
            ...shape,
          };
        }
      }
    } catch {
      return null;
    }
  } else if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const nested =
        parsed.data && typeof parsed.data === 'object'
          ? (parsed.data as Record<string, unknown>)
          : null;
      const target = nested ?? parsed;
      const shape = detectMoveObjectShape(target);
      if (shape) {
        return {
          kind: 'json',
          wrapperKey: nested ? 'data' : null,
          rootSample: { ...parsed },
          sampleObj: { ...target },
          ...shape,
        };
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Captures an outgoing Socket.IO or JSON text chat frame as a reusable wire template.
 */
export function captureTextChatTemplate(rawText: string): CapturedChatTemplate | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const sioMatch = trimmed.match(/^(42(?:\/[^,\[]+,)?)(\[[\s\S]*\])$/);
  if (sioMatch) {
    try {
      const arr = JSON.parse(sioMatch[2]);
      if (Array.isArray(arr) && typeof arr[0] === 'string') {
        const ev = arr[0].toLowerCase();
        if (!ev.includes('chat') && !ev.includes('msg') && !ev.includes('message')) {
          return null;
        }
        if (typeof arr[1] === 'string') {
          return {
            kind: 'socketio',
            prefix: sioMatch[1],
            eventName: arr[0],
            sampleObj: null,
            textKey: '',
          };
        }
        if (arr[1] && typeof arr[1] === 'object') {
          const obj = arr[1] as Record<string, unknown>;
          const textKey = findChatTextKey(obj);
          if (textKey) {
            return {
              kind: 'socketio',
              prefix: sioMatch[1],
              eventName: arr[0],
              sampleObj: { ...obj },
              textKey,
            };
          }
        }
      }
    } catch {
      return null;
    }
  } else if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const ev = String(parsed.event ?? parsed.type ?? parsed.cmd ?? '').toLowerCase();
      if (!ev.includes('chat') && !ev.includes('msg') && !ev.includes('message')) {
        return null;
      }
      const nested =
        parsed.data && typeof parsed.data === 'object'
          ? (parsed.data as Record<string, unknown>)
          : null;
      const target = nested ?? parsed;
      const textKey = findChatTextKey(target);
      if (textKey) {
        return {
          kind: 'json',
          wrapperKey: nested ? 'data' : null,
          rootSample: { ...parsed },
          sampleObj: { ...target },
          textKey,
        };
      }
    } catch {
      return null;
    }
  }
  return null;
}

function detectMoveObjectShape(obj: Record<string, unknown>): {
  format: 'uci' | 'from_to_sq' | 'xy_num';
  uciKey?: string;
  coordKeys?: [string, string, string, string];
} | null {
  for (const key of ['uci', 'uciMove', 'move']) {
    if (typeof obj[key] === 'string' && /^[a-i][0-9][a-i][0-9]$/i.test(String(obj[key]).trim())) {
      return { format: 'uci', uciKey: key };
    }
  }
  if (
    typeof obj.from === 'string' &&
    typeof obj.to === 'string' &&
    /^[a-i][0-9]$/i.test(obj.from.trim()) &&
    /^[a-i][0-9]$/i.test(obj.to.trim())
  ) {
    return { format: 'from_to_sq' };
  }

  const keySets: Array<[string, string, string, string]> = [
    ['fromCol', 'fromRow', 'toCol', 'toRow'],
    ['fromX', 'fromY', 'toX', 'toY'],
    ['x1', 'y1', 'x2', 'y2'],
    ['fx', 'fy', 'tx', 'ty'],
    ['startX', 'startY', 'endX', 'endY'],
  ];
  for (const ks of keySets) {
    if (ks.every((k) => typeof obj[k] === 'number' && Number.isInteger(obj[k]))) {
      return { format: 'xy_num', coordKeys: ks };
    }
  }
  return null;
}

function findChatTextKey(obj: Record<string, unknown>): string | null {
  for (const k of ['message', 'msg', 'text', 'content', 'chat', 'body']) {
    if (typeof obj[k] === 'string') return k;
  }
  return null;
}

/**
 * Encodes a UCI move into a live WebSocket payload matching the captured outgoing template
 * (or standard Ziga binary CMD_MOVE=28 packet if no outgoing template was seen yet).
 */
export function encodeOutgoingMovePacket(
  uciMove: string,
  redBottom: boolean,
  rotated180: boolean,
  template: CapturedMoveTemplate | null
): EncodedWsPayload | null {
  const clean = uciMove.trim().toLowerCase();
  const coords = uciToZigaCoords(clean, redBottom, rotated180);
  if (!coords) return null;
  const [fc, fr, tc, tr] = coords;

  if (!template || template.kind === 'binary') {
    let bytes: Uint8Array;
    let cmdOffset: number;
    if (template && template.kind === 'binary') {
      bytes = new Uint8Array(template.templateBytes);
      cmdOffset = template.cmdOffset;
      if (template.seqOffset !== null) {
        template.seqCounter = (template.seqCounter + 1) & 0xff;
        bytes[template.seqOffset] = template.seqCounter;
      }
    } else {
      // Default Ziga 11-byte outgoing CMD_MOVE packet: [lenHi, lenLo, CMD_MOVE=28, 0,0,0,0, fc, fr, tc, tr]
      bytes = new Uint8Array(11);
      bytes[0] = 0;
      bytes[1] = 9;
      bytes[2] = ZIGA_CMD.CMD_MOVE;
      cmdOffset = 2;
    }
    bytes[cmdOffset + 5] = fc & 0xff;
    bytes[cmdOffset + 6] = fr & 0xff;
    bytes[cmdOffset + 7] = tc & 0xff;
    bytes[cmdOffset + 8] = tr & 0xff;
    return {
      isBinary: true,
      base64: Buffer.from(bytes).toString('base64'),
    };
  }

  // Socket.IO or JSON text move template
  const payloadObj: Record<string, unknown> = { ...template.sampleObj };
  if (template.format === 'uci' && template.uciKey) {
    payloadObj[template.uciKey] = clean;
  } else if (template.format === 'from_to_sq') {
    payloadObj.from = clean.slice(0, 2);
    payloadObj.to = clean.slice(2, 4);
  } else if (template.format === 'xy_num' && template.coordKeys) {
    const [k1, k2, k3, k4] = template.coordKeys;
    payloadObj[k1] = fc;
    payloadObj[k2] = fr;
    payloadObj[k3] = tc;
    payloadObj[k4] = tr;
  }

  if (template.kind === 'socketio') {
    return {
      isBinary: false,
      text: `${template.prefix}${JSON.stringify([template.eventName, payloadObj])}`,
    };
  }

  const root = template.wrapperKey
    ? { ...template.rootSample, [template.wrapperKey]: payloadObj }
    : payloadObj;
  return {
    isBinary: false,
    text: JSON.stringify(root),
  };
}

/**
 * Encodes a Vietnamese chat string into a live WebSocket payload matching the captured
 * outgoing chat template (or standard Ziga binary CMD_CHAT_OUT_17=23 packet by default).
 */
export function encodeOutgoingChatPacket(
  messageText: string,
  template: CapturedChatTemplate | null
): EncodedWsPayload | null {
  const clean = messageText.trim();
  if (!clean) return null;

  if (!template || template.kind === 'binary') {
    const textBytes = Buffer.from(clean, 'utf8');
    const prefix =
      template && template.kind === 'binary'
        ? template.prefixBytes
        : new Uint8Array([ZIGA_CMD.CMD_CHAT_OUT_17, 0, 0, 0, 0]);
    const suffix = template && template.kind === 'binary' ? template.suffixBytes : new Uint8Array(0);
    const hasFrameLen = template && template.kind === 'binary' ? template.hasFrameLengthPrefix : true;
    const hasTextLen = template && template.kind === 'binary' ? template.hasTextLengthPrefix : true;

    const bodyLen = prefix.length + (hasTextLen ? 2 : 0) + textBytes.length + suffix.length;
    const totalLen = (hasFrameLen ? 2 : 0) + bodyLen;
    const out = new Uint8Array(totalLen);
    let offset = 0;

    if (hasFrameLen) {
      out[offset++] = (bodyLen >>> 8) & 0xff;
      out[offset++] = bodyLen & 0xff;
    }
    out.set(prefix, offset);
    offset += prefix.length;

    if (hasTextLen) {
      out[offset++] = (textBytes.length >>> 8) & 0xff;
      out[offset++] = textBytes.length & 0xff;
    }
    out.set(textBytes, offset);
    offset += textBytes.length;

    if (suffix.length > 0) {
      out.set(suffix, offset);
    }

    return {
      isBinary: true,
      base64: Buffer.from(out).toString('base64'),
    };
  }

  if (template.kind === 'socketio') {
    if (!template.sampleObj) {
      return {
        isBinary: false,
        text: `${template.prefix}${JSON.stringify([template.eventName, clean])}`,
      };
    }
    const obj = { ...template.sampleObj, [template.textKey]: clean };
    return {
      isBinary: false,
      text: `${template.prefix}${JSON.stringify([template.eventName, obj])}`,
    };
  }

  const obj = { ...template.sampleObj, [template.textKey]: clean };
  const root = template.wrapperKey
    ? { ...template.rootSample, [template.wrapperKey]: obj }
    : obj;
  return {
    isBinary: false,
    text: JSON.stringify(root),
  };
}

/**
 * Decode Socket.IO / Engine.IO / JSON text frames including auto side, spectator & game result.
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

  // Chat signals
  if (eventName.includes('chat') || eventName.includes('message')) {
    return {
      kind: 'signal',
      direction,
      commandByte: direction === 'OUT' ? ZIGA_CMD.CMD_CHAT_OUT_17 : ZIGA_CMD.CMD_CHAT_IN_18,
      signalType: direction === 'OUT' ? 'CHAT_MSG_OUT' : 'CHAT_MSG_IN',
      byte7: 0,
      byte8: 0,
      rawPayloadLen: trimmed.length,
      rawHex: '',
    };
  }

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

  // Numeric coordinate fields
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

  // 2. Match lifecycle / user info / spectator / board sync signals
  const fen = typeof data.fen === 'string' ? data.fen : undefined;
  const sideStr = String(data.side ?? data.color ?? data.myColor ?? data.mySide ?? '').toLowerCase();
  const roleStr = String(data.role ?? data.seatRole ?? data.status ?? '').toLowerCase();

  const myUserId = strField(data, ['myUserId', 'userId', 'uid', 'selfId', 'playerId']);
  const redUserId = strField(data, ['redUserId', 'redId', 'firstPlayerId', 'hostId']);
  const blackUserId = strField(data, ['blackUserId', 'blackId', 'secondPlayerId', 'guestId']);

  let parsedRedBottom: boolean | undefined =
    typeof data.redBottom === 'boolean'
      ? data.redBottom
      : sideStr === 'red' || sideStr === 'w' || sideStr === 'r' || sideStr === '0'
      ? true
      : sideStr === 'black' || sideStr === 'b' || sideStr === '1'
      ? false
      : undefined;

  if (parsedRedBottom === undefined && myUserId) {
    if (redUserId && myUserId === redUserId) parsedRedBottom = true;
    else if (blackUserId && myUserId === blackUserId) parsedRedBottom = false;
  }

  let isSpectator: boolean | undefined =
    typeof data.isSpectator === 'boolean'
      ? data.isSpectator
      : typeof data.spectator === 'boolean'
      ? data.spectator
      : typeof data.watching === 'boolean'
      ? data.watching
      : roleStr.includes('spectator') || roleStr.includes('watch') || roleStr.includes('viewer')
      ? true
      : typeof data.mySeat === 'number' && data.mySeat < 0
      ? true
      : undefined;

  if (
    isSpectator === undefined &&
    myUserId &&
    redUserId &&
    blackUserId &&
    myUserId !== redUserId &&
    myUserId !== blackUserId
  ) {
    isSpectator = true;
  }

  const turnStr = String(data.turn ?? '').toLowerCase();
  const parsedTurn: 'w' | 'b' | undefined =
    turnStr === 'b' || turnStr === 'black'
      ? 'b'
      : turnStr === 'w' || turnStr === 'r' || turnStr === 'red'
      ? 'w'
      : undefined;

  const resultStr = String(data.result ?? data.outcome ?? '').toLowerCase();
  const gameResult: GameResultKind | undefined =
    resultStr === 'win' || resultStr === 'victory'
      ? 'win'
      : resultStr === 'loss' || resultStr === 'lose' || resultStr === 'defeat'
      ? 'loss'
      : resultStr === 'draw' || resultStr === 'tie'
      ? 'draw'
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
      gameResult,
    };
  }

  if (
    eventName.includes('user_info') ||
    eventName.includes('userinfo') ||
    eventName.includes('profile') ||
    eventName.includes('auth')
  ) {
    return {
      kind: 'signal',
      direction,
      commandByte: ZIGA_CMD.CMD_ROOM_SYNC_1B,
      signalType: 'USER_INFO',
      byte7: 0,
      byte8: 0,
      rawPayloadLen: trimmed.length,
      rawHex: '',
      redBottom: parsedRedBottom,
      isSpectator,
      myUserId,
      redUserId,
      blackUserId,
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
      isSpectator,
      myUserId,
      redUserId,
      blackUserId,
    };
  }

  if (
    fen ||
    parsedRedBottom !== undefined ||
    isSpectator !== undefined ||
    eventName.includes('state') ||
    eventName.includes('sync') ||
    eventName.includes('board') ||
    eventName.includes('room')
  ) {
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
      isSpectator,
      myUserId,
      redUserId,
      blackUserId,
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

function strField(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return undefined;
}
