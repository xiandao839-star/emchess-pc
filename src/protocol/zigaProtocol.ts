/**
 * ZigaProtocol — Native WebSocket binary & Socket.IO/JSON decoder + direct outgoing packet encoder.
 *
 * - Decodes Ziga binary WebSocket frames (CMD_MOVE=28, CMD_CHAT_OUT_17=23, CMD_GAME_STATE_2C=44,
 *   CMD_GAME_STATE_24=36, CMD_MATCH_INFO_C6=198, CMD_ROOM_SYNC_1B/33, CMD_GAME_END_8A/FD, etc.)
 *   and Socket.IO / JSON text frames.
 * - Extracts roomId / tableId / 4-byte binary room header & logged-in user identity automatically
 *   from incoming login, profile, room sync, and match-start frames.
 * - Encodes outgoing Ziga move & chat packets directly without needing a prior manual "bait" move.
 */

export const ZIGA_CMD = {
  ZIGA_WS_PORT: 18090,
  CMD_LOGIN_INFO_05: 5,
  CMD_CHAT_OUT_17: 23,
  CMD_CHAT_IN_18: 24,
  CMD_MATCH_START_1A: 26,
  CMD_ROOM_SYNC_1B: 27,
  CMD_MOVE: 28,
  CMD_GAME_STATE_24: 36,
  CMD_STATE_PROBE_27: 39,
  CMD_READY_OUT_2B: 43,
  CMD_GAME_STATE_2C: 44,
  CMD_ROOM_SYNC_33: 51,
  CMD_QUICK_JOIN_3B: 59,
  CMD_ENTER_LOBBY_45: 69,
  CMD_ACCOUNT_INFO_88: 136,
  CMD_MATCH_INIT_8A: 138,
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
  | 'MATCH_INIT_SYNC'
  | 'OPPONENT_JOINED'
  | 'ROOM_SYNC'
  | 'GAME_START_OR_STATE'
  | 'USER_INFO'
  | 'ACCOUNT_INFO'
  | 'STATE_PROBE'
  | 'CHAT_MSG_IN'
  | 'CHAT_MSG_OUT'
  | 'GAME_END'
  | 'HEARTBEAT';

export type GameResultKind = 'win' | 'loss' | 'draw';

export interface SeatIdentityInfo {
  userId?: string;
  username?: string;
  isRed?: boolean;
  seatIndex?: number;
}

export interface ZigaSessionContext {
  roomId: string | number | null;
  tableId: string | number | null;
  sessionId: string | number | null;
  seqId: number;
  binaryRoomHeader: Uint8Array | null;
  transportMode: 'binary' | 'socketio' | 'json';
  socketioPrefix: string;
  myUserId: string | null;
  myUsername: string | null;
  hearts: number | null;
}

export function createEmptySessionContext(): ZigaSessionContext {
  return {
    roomId: null,
    tableId: null,
    sessionId: null,
    seqId: 0,
    binaryRoomHeader: null,
    transportMode: 'binary',
    socketioPrefix: '42',
    myUserId: null,
    myUsername: null,
    hearts: null,
  };
}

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
      seqId?: number;
      binaryHeader?: Uint8Array;
      roomId?: string | number;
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
      seqId?: number;
      fen?: string;
      redBottom?: boolean;
      turn?: 'w' | 'b';
      isSpectator?: boolean;
      myUserId?: string;
      myUsername?: string;
      redUserId?: string;
      redUsername?: string;
      blackUserId?: string;
      blackUsername?: string;
      seats?: SeatIdentityInfo[];
      roomId?: string | number;
      tableId?: string | number;
      sessionId?: string | number;
      binaryHeader?: Uint8Array;
      gameResult?: GameResultKind;
      hearts?: number;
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
      prefix: string;
      eventName: string;
      sampleObj: Record<string, unknown>;
      format: 'uci' | 'from_to_sq' | 'xy_num';
      uciKey?: string;
      coordKeys?: [string, string, string, string];
    }
  | {
      kind: 'json';
      wrapperKey: string | null;
      rootSample: Record<string, unknown>;
      sampleObj: Record<string, unknown>;
      format: 'uci' | 'from_to_sq' | 'xy_num';
      uciKey?: string;
      coordKeys?: [string, string, string, string];
    };

export type CapturedChatTemplate =
  | {
      kind: 'binary';
      prefixBytes: Uint8Array;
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

function extractBinaryHeader4(payload: Uint8Array, cmdOffset: number): Uint8Array | undefined {
  if (payload.length < cmdOffset + 5) return undefined;
  return new Uint8Array(payload.slice(cmdOffset + 1, cmdOffset + 5));
}

function header4ToSeqId(hdr: Uint8Array | undefined): number | undefined {
  if (!hdr || hdr.length < 4) return undefined;
  return (((hdr[0] << 24) >>> 0) | (hdr[1] << 16) | (hdr[2] << 8) | hdr[3]) >>> 0;
}

/**
 * Attempts to extract an embedded JSON object inside a binary WebSocket payload (if present).
 */
function tryExtractEmbeddedJson(payload: Uint8Array): Record<string, unknown> | null {
  const text = Buffer.from(payload).toString('utf8');
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;
  const slice = text.slice(firstBrace, lastBrace + 1);
  if (slice.length > 16384) return null;
  try {
    const parsed = JSON.parse(slice);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

const HEART_TEXT_REGEX =
  /(?:hearts?|heartCount|numHearts?|remain(?:ing)?Hearts?|soTim|tim|lives?|livesCount|remain(?:ing)?Turns?|freeTurns?|playTurns?|energy|stamina)["']?\s*[:=]\s*(\d{1,4})/i;

/**
 * Extracts remaining play turns / hearts (Tim) from Ziga binary account/profile packets
 * (`cmd=0x05`, `cmd=0x88`, `cmd=0x1B`), supporting embedded JSON, ASCII key=value markers,
 * and compact binary integer formats without false positives on standard room-sync frames.
 */
function extractHeartsFromBinary(
  cmd: number,
  payload: Uint8Array,
  cmdOffset: number,
  embeddedHearts?: number
): number | undefined {
  if (embeddedHearts !== undefined) return embeddedHearts;

  // Check UTF-8 / ASCII key-value markers inside binary payload
  if (payload.length >= 10) {
    const asText = Buffer.from(payload).toString('utf8');
    const m = asText.match(HEART_TEXT_REGEX);
    if (m) {
      const parsed = parseInt(m[1], 10);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 9999) {
        return parsed;
      }
    }
  }

  const bodyOffset = cmdOffset + 5;
  if (bodyOffset >= payload.length) return undefined;
  const body = payload.subarray(bodyOffset);

  if (cmd === ZIGA_CMD.CMD_ACCOUNT_INFO_88) {
    if (body.length === 1 && body[0] <= 99) {
      return body[0];
    }
    if (body.length === 2) {
      const u16 = (body[0] << 8) | body[1];
      if (u16 <= 999) return u16;
      if (body[1] <= 99) return body[1];
    }
    if (body.length === 4) {
      const u32 =
        (((body[0] << 24) >>> 0) | (body[1] << 16) | (body[2] << 8) | body[3]) >>> 0;
      if (u32 <= 999) return u32;
    }
    if (body.length >= 5 && body.length <= 24) {
      // Check trailing 4-byte BE small integer [00 00 00 NN] or leading 4-byte BE small integer
      const tail = body.subarray(body.length - 4);
      if (tail[0] === 0 && tail[1] === 0 && tail[2] === 0 && tail[3] <= 99) {
        return tail[3];
      }
      if (body[0] === 0 && body[1] === 0 && body[2] === 0 && body[3] <= 99) {
        return body[3];
      }
    }
  }

  if (cmd === ZIGA_CMD.CMD_LOGIN_INFO_05) {
    if (body.length === 1 && body[0] <= 99) {
      return body[0];
    }
    if (body.length === 4) {
      const u32 =
        (((body[0] << 24) >>> 0) | (body[1] << 16) | (body[2] << 8) | body[3]) >>> 0;
      if (u32 <= 999) return u32;
    }
    if (body.length >= 5 && body.length <= 24) {
      const tail = body.subarray(body.length - 4);
      if (tail[0] === 0 && tail[1] === 0 && tail[2] === 0 && tail[3] <= 99) {
        return tail[3];
      }
    }
  }

  return undefined;
}

/**
 * Decodes Ziga binary WebSocket frames, extracting 4-byte incrementing seqId,
 * hearts/turns (0x05/0x88/0x1B), and accurate match-start (0x1A), init-sync (0x8A),
 * opponent-joined (0xC6), and end (0xFD) opcodes.
 */
export function decodeBinaryZigaFrame(
  direction: 'IN' | 'OUT',
  payload: Uint8Array,
  redBottom: boolean,
  rotated180 = false
): ZigaEvent | null {
  if (payload.length === 0) return null;

  if (payload[0] === 0x7b || (payload[0] === 0x34 && payload[1] === 0x32)) {
    const asText = Buffer.from(payload).toString('utf8');
    const textEvent = decodeSocketIoTextFrame(direction, asText, redBottom, rotated180);
    if (textEvent) return textEvent;
  }

  const cmdOffset =
    payload.length >= 3 && ((payload[0] << 8) | payload[1]) === payload.length - 2 ? 2 : 0;
  const cmd = payload[cmdOffset];
  const binaryHeader = extractBinaryHeader4(payload, cmdOffset);
  const seqId = header4ToSeqId(binaryHeader);

  const embeddedObj = payload.length >= 16 ? tryExtractEmbeddedJson(payload) : null;
  const embeddedMeta = embeddedObj ? extractMetaFromObject(embeddedObj) : null;

  switch (cmd) {
    case ZIGA_CMD.CMD_LOGIN_INFO_05:
    case ZIGA_CMD.CMD_ACCOUNT_INFO_88: {
      const hearts = extractHeartsFromBinary(cmd, payload, cmdOffset, embeddedMeta?.hearts);
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'ACCOUNT_INFO',
        byte7: payload.length > 7 ? payload[7] : 0,
        byte8: payload.length > 8 ? payload[8] : 0,
        rawPayloadLen: payload.length,
        rawHex: toHexCompact(payload, 48),
        seqId,
        binaryHeader,
        ...(embeddedMeta ?? {}),
        ...(hearts !== undefined ? { hearts } : {}),
      };
    }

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
        seqId,
        binaryHeader,
        roomId: embeddedMeta?.roomId,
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
        seqId,
        binaryHeader,
        roomId: embeddedMeta?.roomId,
      };

    case ZIGA_CMD.CMD_MATCH_START_1A: {
      // Real Ziga 9-byte match start frame: [00 07 1A seq0 seq1 seq2 seq3 b7 b8]
      // Last 2 bytes: 00 01 => RED (w), 01 00 => BLACK (b)
      const bPrev = payload.length >= 2 ? payload[payload.length - 2] : 0;
      const bLast = payload.length >= 1 ? payload[payload.length - 1] : 0;
      let sideIsRed: boolean | undefined;
      if (bPrev === 0x00 && bLast === 0x01) {
        sideIsRed = true;
      } else if (bPrev === 0x01 && bLast === 0x00) {
        sideIsRed = false;
      }
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'MATCH_STARTED',
        byte7: bPrev,
        byte8: bLast,
        rawPayloadLen: payload.length,
        rawHex: toHexCompact(payload, 32),
        seqId,
        binaryHeader,
        ...(embeddedMeta ?? {}),
        redBottom: sideIsRed ?? embeddedMeta?.redBottom,
        isSpectator: false,
      };
    }

    case ZIGA_CMD.CMD_ROOM_SYNC_1B:
    case ZIGA_CMD.CMD_ROOM_SYNC_33: {
      const hearts =
        cmd === ZIGA_CMD.CMD_ROOM_SYNC_1B
          ? extractHeartsFromBinary(cmd, payload, cmdOffset, embeddedMeta?.hearts)
          : embeddedMeta?.hearts;
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'ROOM_SYNC',
        byte7: payload.length > 7 ? payload[7] : 0,
        byte8: payload.length > 8 ? payload[8] : 0,
        rawPayloadLen: payload.length,
        rawHex: toHexCompact(payload, 48),
        seqId,
        binaryHeader,
        ...(embeddedMeta ?? {}),
        ...(hearts !== undefined ? { hearts } : {}),
      };
    }

    case ZIGA_CMD.CMD_MOVE:
      return decodeBinaryMove(direction, payload, cmdOffset, redBottom, rotated180, seqId, binaryHeader);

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
        seqId,
        binaryHeader,
        ...(embeddedMeta ?? {}),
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
        seqId,
        binaryHeader,
        ...(embeddedMeta ?? {}),
      };

    case ZIGA_CMD.CMD_READY_OUT_2B:
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'SEAT_READY',
        byte7: payload.length > 7 ? payload[7] : 0,
        byte8: payload.length > 8 ? payload[8] : 0,
        rawPayloadLen: payload.length,
        rawHex: toHexCompact(payload, 32),
        seqId,
        binaryHeader,
      };

    case ZIGA_CMD.CMD_GAME_STATE_2C: {
      const byte7 = payload.length > 7 ? payload[7] : 0;
      const byte8 = payload.length > 8 ? payload[8] : 0;
      let signalType: SignalType;
      if (byte8 === 0) signalType = 'MATCH_READY';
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
        rawHex: toHexCompact(payload, 32),
        seqId,
        binaryHeader,
        ...(embeddedMeta ?? {}),
      };
    }

    case ZIGA_CMD.CMD_MATCH_INIT_8A:
      // Sent 1ms right after 0x1A by server — NOT GAME_END!
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'MATCH_INIT_SYNC',
        byte7: payload.length > 7 ? payload[7] : 0,
        byte8: payload.length > 8 ? payload[8] : 0,
        rawPayloadLen: payload.length,
        rawHex: toHexCompact(payload, 32),
        seqId,
        binaryHeader,
        ...(embeddedMeta ?? {}),
      };

    case ZIGA_CMD.CMD_GAME_END_FD:
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'GAME_END',
        byte7: payload.length > 7 ? payload[7] : 0,
        byte8: payload.length > 8 ? payload[8] : 0,
        rawPayloadLen: payload.length,
        rawHex: toHexCompact(payload, 32),
        seqId,
        binaryHeader,
        ...(embeddedMeta ?? {}),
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
      // Opponent joined room — does NOT start match or trigger early search/moves
      return {
        kind: 'signal',
        direction,
        commandByte: cmd,
        signalType: 'OPPONENT_JOINED',
        byte7: payload.length > 7 ? payload[7] : 0,
        byte8: payload.length > 8 ? payload[8] : 0,
        rawPayloadLen: payload.length,
        rawHex: toHexCompact(payload, 48),
        seqId,
        binaryHeader,
        ...(embeddedMeta ?? {}),
      };

    default:
      if (embeddedMeta && (embeddedMeta.myUserId || embeddedMeta.myUsername || embeddedMeta.fen || embeddedMeta.seats)) {
        return {
          kind: 'signal',
          direction,
          commandByte: cmd,
          signalType: embeddedMeta.fen ? 'GAME_START_OR_STATE' : 'USER_INFO',
          byte7: 0,
          byte8: 0,
          rawPayloadLen: payload.length,
          rawHex: toHexCompact(payload, 48),
          seqId,
          binaryHeader,
          ...embeddedMeta,
        };
      }
      return null;
  }
}

function decodeBinaryMove(
  direction: 'IN' | 'OUT',
  payload: Uint8Array,
  cmdOffset: number,
  redBottom: boolean,
  rotated180: boolean,
  seqId?: number,
  binaryHeader?: Uint8Array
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
    seqId,
    binaryHeader,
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
  return {
    kind: 'binary',
    templateBytes: copy,
    cmdOffset,
    hasLengthPrefix,
    seqOffset: null, // bytes [cmdOffset+1..cmdOffset+4] are roomId/session header, DO NOT corrupt by incrementing!
    seqCounter: 0,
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

function writeNextSeqIdBytes(
  target: Uint8Array,
  offset: number,
  session?: ZigaSessionContext | null
): void {
  if (!session) return;
  const nextSeq = (session.seqId + 1) >>> 0;
  session.seqId = nextSeq;
  target[offset] = (nextSeq >>> 24) & 0xff;
  target[offset + 1] = (nextSeq >>> 16) & 0xff;
  target[offset + 2] = (nextSeq >>> 8) & 0xff;
  target[offset + 3] = nextSeq & 0xff;
}

/**
 * Directly encodes a UCI move into a live Ziga outgoing WebSocket packet — works on Move 1
 * with ZERO "bait move" using the incrementing 4-byte seqId in bytes [cmdOffset+1..cmdOffset+4].
 */
export function encodeOutgoingMovePacket(
  uciMove: string,
  redBottom: boolean,
  rotated180: boolean,
  template: CapturedMoveTemplate | null,
  session?: ZigaSessionContext | null
): EncodedWsPayload | null {
  const clean = uciMove.trim().toLowerCase();
  const coords = uciToZigaCoords(clean, redBottom, rotated180);
  if (!coords) return null;
  const [fc, fr, tc, tr] = coords;

  // 1. Use captured outgoing template if available (incrementing 4-byte seqId cleanly)
  if (template) {
    if (template.kind === 'binary') {
      const bytes = new Uint8Array(template.templateBytes);
      const cmdOffset = template.cmdOffset;
      if (session) {
        writeNextSeqIdBytes(bytes, cmdOffset + 1, session);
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

    const payloadObj: Record<string, unknown> = { ...template.sampleObj };
    if (session?.roomId !== null && session?.roomId !== undefined && 'roomId' in payloadObj) {
      payloadObj.roomId = session.roomId;
    }
    if (session?.tableId !== null && session?.tableId !== undefined && 'tableId' in payloadObj) {
      payloadObj.tableId = session.tableId;
    }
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

  // 2. Direct built-in encoder (NO bait move needed!)
  const mode = session?.transportMode ?? 'binary';

  if (mode === 'socketio' || mode === 'json') {
    const obj: Record<string, unknown> = {
      fromCol: fc,
      fromRow: fr,
      toCol: tc,
      toRow: tr,
      from: clean.slice(0, 2),
      to: clean.slice(2, 4),
      uci: clean,
    };
    if (session?.roomId !== null && session?.roomId !== undefined) obj.roomId = session.roomId;
    if (session?.tableId !== null && session?.tableId !== undefined) obj.tableId = session.tableId;
    if (session?.sessionId !== null && session?.sessionId !== undefined) obj.sessionId = session.sessionId;

    if (mode === 'socketio') {
      const prefix = session?.socketioPrefix || '42';
      return {
        isBinary: false,
        text: `${prefix}${JSON.stringify(['move', obj])}`,
      };
    }
    return {
      isBinary: false,
      text: JSON.stringify({ event: 'move', ...obj }),
    };
  }

  // Direct Ziga 11-byte binary CMD_MOVE=28 wire format:
  // [lenHi=0, lenLo=9, CMD_MOVE=28, seq0..3, fromCol, fromRow, toCol, toRow]
  const bytes = new Uint8Array(11);
  bytes[0] = 0;
  bytes[1] = 9;
  bytes[2] = ZIGA_CMD.CMD_MOVE;
  writeNextSeqIdBytes(bytes, 3, session);
  bytes[7] = fc & 0xff;
  bytes[8] = fr & 0xff;
  bytes[9] = tc & 0xff;
  bytes[10] = tr & 0xff;
  return {
    isBinary: true,
    base64: Buffer.from(bytes).toString('base64'),
  };
}

/**
 * Encodes a Vietnamese chat string into a live WebSocket payload matching the captured
 * outgoing chat template or direct Ziga binary/text wire format with incrementing seqId.
 */
export function encodeOutgoingChatPacket(
  messageText: string,
  template: CapturedChatTemplate | null,
  session?: ZigaSessionContext | null
): EncodedWsPayload | null {
  const clean = messageText.trim();
  if (!clean) return null;

  if (!template) {
    const mode = session?.transportMode ?? 'binary';
    if (mode === 'socketio') {
      const obj: Record<string, unknown> = { message: clean };
      if (session?.roomId !== null && session?.roomId !== undefined) obj.roomId = session.roomId;
      return {
        isBinary: false,
        text: `${session?.socketioPrefix || '42'}${JSON.stringify(['chat', obj])}`,
      };
    }
    if (mode === 'json') {
      const obj: Record<string, unknown> = { event: 'chat', message: clean };
      if (session?.roomId !== null && session?.roomId !== undefined) obj.roomId = session.roomId;
      return {
        isBinary: false,
        text: JSON.stringify(obj),
      };
    }
  }

  if (!template || template.kind === 'binary') {
    const textBytes = Buffer.from(clean, 'utf8');
    let prefix: Uint8Array;
    if (template && template.kind === 'binary') {
      prefix = new Uint8Array(template.prefixBytes);
      if (prefix.length >= 5 && session) {
        writeNextSeqIdBytes(prefix, 1, session);
      }
    } else {
      prefix = new Uint8Array([ZIGA_CMD.CMD_CHAT_OUT_17, 0, 0, 0, 0]);
      writeNextSeqIdBytes(prefix, 1, session);
    }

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
    if (session?.roomId !== null && session?.roomId !== undefined && 'roomId' in obj) {
      obj.roomId = session.roomId;
    }
    return {
      isBinary: false,
      text: `${template.prefix}${JSON.stringify([template.eventName, obj])}`,
    };
  }

  const obj = { ...template.sampleObj, [template.textKey]: clean };
  if (session?.roomId !== null && session?.roomId !== undefined && 'roomId' in obj) {
    obj.roomId = session.roomId;
  }
  const root = template.wrapperKey
    ? { ...template.rootSample, [template.wrapperKey]: obj }
    : obj;
  return {
    isBinary: false,
    text: JSON.stringify(root),
  };
}

/**
 * Exact binary packet for entering the lobby/channel (`cmd=0x45`):
 * `00 06 45 00 00 00 00 13`
 */
export function encodeAutoFlowEnterLobbyPacket(): EncodedWsPayload {
  const bytes = new Uint8Array([0x00, 0x06, ZIGA_CMD.CMD_ENTER_LOBBY_45, 0x00, 0x00, 0x00, 0x00, 0x13]);
  return {
    isBinary: true,
    base64: Buffer.from(bytes).toString('base64'),
  };
}

/**
 * Exact binary packet for quick-joining a table (`cmd=0x3B`):
 * `00 05 3B 00 00 00 00`
 */
export function encodeAutoFlowQuickJoinPacket(): EncodedWsPayload {
  const bytes = new Uint8Array([0x00, 0x05, ZIGA_CMD.CMD_QUICK_JOIN_3B, 0x00, 0x00, 0x00, 0x00]);
  return {
    isBinary: true,
    base64: Buffer.from(bytes).toString('base64'),
  };
}

/**
 * Exact binary packet for confirming ready state at table (`cmd=0x2B`):
 * `00 06 2B 00 00 00 00 01`
 */
export function encodeAutoFlowReadyPacket(): EncodedWsPayload {
  const bytes = new Uint8Array([0x00, 0x06, ZIGA_CMD.CMD_READY_OUT_2B, 0x00, 0x00, 0x00, 0x00, 0x01]);
  return {
    isBinary: true,
    base64: Buffer.from(bytes).toString('base64'),
  };
}

/**
 * Binary keepalive heartbeat frame (`cmd=0xA8`) for headless sessions.
 */
export function encodeHeartbeatPacket(): EncodedWsPayload {
  const bytes = new Uint8Array([0x00, 0x05, ZIGA_CMD.CMD_HEARTBEAT_A8, 0x00, 0x00, 0x00, 0x00]);
  return {
    isBinary: true,
    base64: Buffer.from(bytes).toString('base64'),
  };
}

const HEART_OBJ_KEYS = [
  'hearts',
  'heart',
  'heartCount',
  'numHeart',
  'numHearts',
  'remainingHearts',
  'remainHearts',
  'tim',
  'soTim',
  'lives',
  'life',
  'livesCount',
  'remainTurns',
  'remainingTurns',
  'freeTurns',
  'playTurns',
  'turnsLeft',
  'turnLeft',
  'energy',
  'stamina',
];

function extractHeartsFromObject(data: Record<string, unknown>): number | undefined {
  const containers: Record<string, unknown>[] = [data];
  for (const nestedKey of ['user', 'me', 'profile', 'account', 'wallet', 'info']) {
    const val = data[nestedKey];
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      containers.push(val as Record<string, unknown>);
    }
  }
  for (const obj of containers) {
    for (const k of HEART_OBJ_KEYS) {
      const raw = obj[k];
      if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 9999) {
        return raw;
      }
      if (typeof raw === 'string' && /^\d{1,4}$/.test(raw.trim())) {
        const parsed = parseInt(raw.trim(), 10);
        if (parsed >= 0 && parsed <= 9999) return parsed;
      }
    }
  }
  return undefined;
}

/**
 * Extracts comprehensive room, player identity, seat list, side, spectator, hearts & game result fields
 * from any JSON/Socket.IO payload object.
 */
function extractMetaFromObject(data: Record<string, unknown>) {
  const fen = typeof data.fen === 'string' ? data.fen : undefined;
  const sideStr = String(
    data.side ?? data.color ?? data.myColor ?? data.mySide ?? data.playerSide ?? ''
  ).toLowerCase();
  const roleStr = String(data.role ?? data.seatRole ?? data.userRole ?? '').toLowerCase();

  const roomId = idField(data, ['roomId', 'room_id', 'rid', 'matchId', 'gameId', 'room']);
  const tableId = idField(data, ['tableId', 'table_id', 'tid', 'boardId', 'table']);
  const sessionId = idField(data, ['sessionId', 'session_id', 'session', 'token']);
  const hearts = extractHeartsFromObject(data);

  const meObj =
    (data.me && typeof data.me === 'object' ? (data.me as Record<string, unknown>) : null) ??
    (data.user && typeof data.user === 'object' ? (data.user as Record<string, unknown>) : null) ??
    (data.profile && typeof data.profile === 'object'
      ? (data.profile as Record<string, unknown>)
      : null);

  const myUserId =
    strField(data, ['myUserId', 'selfId', 'userId', 'uid', 'accountId', 'playerId']) ??
    (meObj ? strField(meObj, ['id', 'uid', 'userId', 'accountId']) : undefined);
  const myUsername =
    strField(data, ['myUsername', 'myName', 'username', 'userName', 'displayName', 'nickname', 'account']) ??
    (meObj ? strField(meObj, ['username', 'userName', 'name', 'displayName', 'nickname']) : undefined);

  const redObj =
    (data.redPlayer && typeof data.redPlayer === 'object'
      ? (data.redPlayer as Record<string, unknown>)
      : null) ??
    (data.red && typeof data.red === 'object' ? (data.red as Record<string, unknown>) : null) ??
    (data.firstPlayer && typeof data.firstPlayer === 'object'
      ? (data.firstPlayer as Record<string, unknown>)
      : null);

  const blackObj =
    (data.blackPlayer && typeof data.blackPlayer === 'object'
      ? (data.blackPlayer as Record<string, unknown>)
      : null) ??
    (data.black && typeof data.black === 'object' ? (data.black as Record<string, unknown>) : null) ??
    (data.secondPlayer && typeof data.secondPlayer === 'object'
      ? (data.secondPlayer as Record<string, unknown>)
      : null);

  let redUserId =
    strField(data, ['redUserId', 'redId', 'firstPlayerId', 'hostId']) ??
    (redObj ? strField(redObj, ['id', 'uid', 'userId', 'playerId']) : undefined);
  let redUsername =
    strField(data, ['redUsername', 'redName', 'firstPlayerName']) ??
    (redObj ? strField(redObj, ['username', 'userName', 'name', 'displayName', 'nickname']) : undefined);

  let blackUserId =
    strField(data, ['blackUserId', 'blackId', 'secondPlayerId', 'guestId']) ??
    (blackObj ? strField(blackObj, ['id', 'uid', 'userId', 'playerId']) : undefined);
  let blackUsername =
    strField(data, ['blackUsername', 'blackName', 'secondPlayerName']) ??
    (blackObj ? strField(blackObj, ['username', 'userName', 'name', 'displayName', 'nickname']) : undefined);

  // Extract seats/players arrays (common in room/match start frames)
  const seats: SeatIdentityInfo[] = [];
  const rawList = data.players ?? data.seats ?? data.users ?? data.members;
  if (Array.isArray(rawList)) {
    rawList.forEach((item, idx) => {
      if (!item || typeof item !== 'object') return;
      const obj = item as Record<string, unknown>;
      const uid = strField(obj, ['id', 'uid', 'userId', 'playerId', 'accountId']);
      const uname = strField(obj, ['username', 'userName', 'name', 'displayName', 'nickname']);
      const sStr = String(obj.side ?? obj.color ?? obj.team ?? '').toLowerCase();
      const seatIdx =
        numField(obj, ['seat', 'seatIndex', 'seatId', 'index', 'pos']) ?? idx;

      let isRed: boolean | undefined;
      if (typeof obj.isRed === 'boolean') isRed = obj.isRed;
      else if (typeof obj.isFirst === 'boolean') isRed = obj.isFirst;
      else if (sStr === 'red' || sStr === 'w' || sStr === 'r' || sStr === '0') isRed = true;
      else if (sStr === 'black' || sStr === 'b' || sStr === '1') isRed = false;
      else if (rawList.length === 2 && (seatIdx === 0 || seatIdx === 1)) isRed = seatIdx === 0;

      seats.push({ userId: uid, username: uname, isRed, seatIndex: seatIdx });
      if (isRed === true) {
        if (!redUserId && uid) redUserId = uid;
        if (!redUsername && uname) redUsername = uname;
      } else if (isRed === false) {
        if (!blackUserId && uid) blackUserId = uid;
        if (!blackUsername && uname) blackUsername = uname;
      }
    });
  }

  let parsedRedBottom: boolean | undefined =
    typeof data.redBottom === 'boolean'
      ? data.redBottom
      : typeof data.isRed === 'boolean'
      ? data.isRed
      : sideStr === 'red' || sideStr === 'w' || sideStr === 'r' || sideStr === '0'
      ? true
      : sideStr === 'black' || sideStr === 'b' || sideStr === '1'
      ? false
      : undefined;

  if (parsedRedBottom === undefined && (myUserId || myUsername)) {
    const lowName = myUsername?.toLowerCase();
    if (
      (myUserId && redUserId && myUserId === redUserId) ||
      (lowName && redUsername && lowName === redUsername.toLowerCase())
    ) {
      parsedRedBottom = true;
    } else if (
      (myUserId && blackUserId && myUserId === blackUserId) ||
      (lowName && blackUsername && lowName === blackUsername.toLowerCase())
    ) {
      parsedRedBottom = false;
    }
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

  if (isSpectator === undefined && (myUserId || myUsername) && (redUserId || redUsername) && (blackUserId || blackUsername)) {
    const lowName = myUsername?.toLowerCase();
    const matchesRed =
      (myUserId && redUserId && myUserId === redUserId) ||
      (lowName && redUsername && lowName === redUsername.toLowerCase());
    const matchesBlack =
      (myUserId && blackUserId && myUserId === blackUserId) ||
      (lowName && blackUsername && lowName === blackUsername.toLowerCase());
    if (!matchesRed && !matchesBlack) {
      isSpectator = true;
    }
  }

  const turnStr = String(data.turn ?? data.currentTurn ?? '').toLowerCase();
  const parsedTurn: 'w' | 'b' | undefined =
    turnStr === 'b' || turnStr === 'black' || turnStr === '1'
      ? 'b'
      : turnStr === 'w' || turnStr === 'r' || turnStr === 'red' || turnStr === '0'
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

  return {
    fen,
    redBottom: parsedRedBottom,
    turn: parsedTurn,
    isSpectator,
    myUserId,
    myUsername,
    redUserId,
    redUsername,
    blackUserId,
    blackUsername,
    seats: seats.length > 0 ? seats : undefined,
    roomId,
    tableId,
    sessionId,
    gameResult,
    hearts,
  };
}

/**
 * Decode Socket.IO / Engine.IO / JSON text frames including auto side, roomId, spectator & game result.
 */
export function decodeSocketIoTextFrame(
  direction: 'IN' | 'OUT',
  rawText: string,
  redBottom: boolean,
  rotated180 = false
): ZigaEvent | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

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
      eventName = String(parsed.event ?? parsed.type ?? parsed.cmd ?? parsed.action ?? '').toLowerCase();
      data = (parsed.data && typeof parsed.data === 'object'
        ? { ...parsed, ...(parsed.data as Record<string, unknown>) }
        : parsed) as Record<string, unknown>;
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (!data) return null;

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
        roomId: idField(data, ['roomId', 'room_id', 'tableId']),
      };
    }
  }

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
        roomId: idField(data, ['roomId', 'room_id', 'tableId']),
      };
    }
  }

  // 2. Match lifecycle / login / profile / room / board sync signals
  const meta = extractMetaFromObject(data);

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
      ...meta,
    };
  }

  if (
    eventName.includes('login') ||
    eventName.includes('user_info') ||
    eventName.includes('userinfo') ||
    eventName.includes('profile') ||
    eventName.includes('account') ||
    eventName.includes('heart') ||
    eventName.includes('auth') ||
    eventName === 'me'
  ) {
    return {
      kind: 'signal',
      direction,
      commandByte: meta.hearts !== undefined ? ZIGA_CMD.CMD_ACCOUNT_INFO_88 : ZIGA_CMD.CMD_ROOM_SYNC_1B,
      signalType: eventName.includes('account') || eventName.includes('heart') ? 'ACCOUNT_INFO' : 'USER_INFO',
      byte7: 0,
      byte8: 0,
      rawPayloadLen: trimmed.length,
      rawHex: '',
      ...meta,
    };
  }

  if (
    eventName.includes('start') ||
    eventName.includes('new_game') ||
    eventName.includes('newgame') ||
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
      ...meta,
    };
  }

  if (
    meta.fen ||
    meta.redBottom !== undefined ||
    meta.isSpectator !== undefined ||
    meta.seats !== undefined ||
    meta.roomId !== undefined ||
    meta.hearts !== undefined ||
    eventName.includes('state') ||
    eventName.includes('sync') ||
    eventName.includes('board') ||
    eventName.includes('room') ||
    eventName.includes('table') ||
    eventName.includes('seat')
  ) {
    return {
      kind: 'signal',
      direction,
      commandByte: meta.hearts !== undefined ? ZIGA_CMD.CMD_ACCOUNT_INFO_88 : ZIGA_CMD.CMD_GAME_STATE_24,
      signalType:
        meta.hearts !== undefined && !meta.fen
          ? 'ACCOUNT_INFO'
          : eventName.includes('room') || eventName.includes('table')
          ? 'ROOM_SYNC'
          : 'GAME_START_OR_STATE',
      byte7: 0,
      byte8: 0,
      rawPayloadLen: trimmed.length,
      rawHex: '',
      ...meta,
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

function idField(obj: Record<string, unknown>, keys: string[]): string | number | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}
