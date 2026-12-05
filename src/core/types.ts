/**
 * Core types & strategy constants ported 1:1 from EM-Chess v3.9 APK
 * (com.xiangqi.assistant.domain.* & com.xiangqi.assistant.uniffi.xiangqi_bridge.*)
 */

export const STARTPOS_PLACEMENT =
  'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR';

export const STARTPOS_FEN = `${STARTPOS_PLACEMENT} w - - 0 1`;

/**
 * Engine & strategy numeric constants matching CommercialConfig + SearchMode in APK v3.9.
 */
export const STRATEGY_CONSTANTS = {
  FAST_MOVETIME_MS: 150,
  FAST_MAX_NODES: 70_000,
  BALANCED_MOVETIME_MS: 400,
  BALANCED_MAX_NODES: 170_000,
  STRONG_MOVETIME_MS: 850,
  STRONG_MAX_NODES: 320_000,
  PC_DEEP_MOVETIME_MS: 2_000,
  NODE_CAP_MIN_DEPTH: 10,
  CLOUD_BOOK_MAX_PLY: 14,
  ECO_PONDER_MAX_MS: 350,
  ECO_PONDER_MAX_DEPTH: 15,
  PONDER_HIT_MIN_DEPTH: 13,
  PONDER_MAX_TIME_MS: 6_000,
  HARD_WATCHDOG_MARGIN_MS: 180,
  STOP_WAIT_MAX_MS: 20,
  MAX_PONDER_CACHE_SIZE: 200,
  MIN_VALID_NNUE_BYTES: 31_457_280,
} as const;

export type SearchModeKey = 'auto' | 'fast' | 'balanced' | 'strong' | 'pc_deep';

export interface SearchModeSpec {
  key: SearchModeKey;
  label: string;
  movetimeMs: number | null;
  depth: number | null;
  scanIntervalMs: number;
  tapDelayMs: number;
  maxNodes: number | null;
  isAdaptiveAuto: boolean;
  isTurboSpeed: boolean;
}

export const SEARCH_MODES: Record<SearchModeKey, SearchModeSpec> = {
  auto: {
    key: 'auto',
    label: 'Auto',
    movetimeMs: null,
    depth: null,
    scanIntervalMs: 150,
    tapDelayMs: 35,
    maxNodes: STRATEGY_CONSTANTS.BALANCED_MAX_NODES,
    isAdaptiveAuto: true,
    isTurboSpeed: false,
  },
  fast: {
    key: 'fast',
    label: 'Nhanh',
    movetimeMs: STRATEGY_CONSTANTS.FAST_MOVETIME_MS,
    depth: null,
    scanIntervalMs: 60,
    tapDelayMs: 30,
    maxNodes: STRATEGY_CONSTANTS.FAST_MAX_NODES,
    isAdaptiveAuto: false,
    isTurboSpeed: true,
  },
  balanced: {
    key: 'balanced',
    label: 'Cân bằng',
    movetimeMs: STRATEGY_CONSTANTS.BALANCED_MOVETIME_MS,
    depth: null,
    scanIntervalMs: 150,
    tapDelayMs: 35,
    maxNodes: STRATEGY_CONSTANTS.BALANCED_MAX_NODES,
    isAdaptiveAuto: false,
    isTurboSpeed: false,
  },
  strong: {
    key: 'strong',
    label: 'Mạnh',
    movetimeMs: STRATEGY_CONSTANTS.STRONG_MOVETIME_MS,
    depth: null,
    scanIntervalMs: 150,
    tapDelayMs: 40,
    maxNodes: STRATEGY_CONSTANTS.STRONG_MAX_NODES,
    isAdaptiveAuto: false,
    isTurboSpeed: false,
  },
  pc_deep: {
    key: 'pc_deep',
    label: 'PC Sâu (2s)',
    movetimeMs: STRATEGY_CONSTANTS.PC_DEEP_MOVETIME_MS,
    depth: null,
    scanIntervalMs: 150,
    tapDelayMs: 40,
    maxNodes: null,
    isAdaptiveAuto: false,
    isTurboSpeed: false,
  },
};

export function resolveSearchMode(key?: string | null): SearchModeSpec {
  if (!key) return SEARCH_MODES.balanced;
  switch (key.trim()) {
    case 'auto':
    case 'Auto':
      return SEARCH_MODES.auto;
    case 'fast':
    case 'Nhanh':
    case '50ms':
    case '0.05s':
    case '0.1s':
      return SEARCH_MODES.fast;
    case 'balanced':
    case 'Cân bằng':
    case '0.5s':
      return SEARCH_MODES.balanced;
    case 'strong':
    case 'Mạnh':
    case '1.5s':
    case 'D25':
    case 'D30':
      return SEARCH_MODES.strong;
    case 'pc_deep':
      return SEARCH_MODES.pc_deep;
    default:
      return SEARCH_MODES.balanced;
  }
}

export interface MoveScore {
  isMate: boolean;
  score: number;
}

export interface PvEntry {
  rank: number;
  bestMove: string;
  score: MoveScore;
  depth: number;
  pvMoves: string[];
  nps: number;
  nodes: number;
}

export interface AnalysisResult {
  bestMove: string;
  ponderMove: string | null;
  pvList: PvEntry[];
  errorMessage: string | null;
  nps: number;
  isPonderHit: boolean;
  isBookHit: boolean;
  isCloudHit: boolean;
  isOnlyMove: boolean;
  isExtended: boolean;
  searchElapsedMs: number;
  bestMoveChangedAtLastDepth: boolean;
  stopReason: string;
  activeThreadsUsed: number;
}

export interface PonderSnapshot {
  bestMove: string | null;
  score: MoveScore | null;
  depth: number;
}

export interface PonderCacheEntry {
  branchFen: string;
  bestMove: string;
  ponderMove: string | null;
  depth: number;
  score: MoveScore;
  nps: number;
  pvList: PvEntry[];
  elapsedMs: number;
  timestamp: number;
}

export interface TacticalBoardMetrics {
  totalPieces: number;
  majorAttackers: number;
  piecesAcrossRiver: number;
}

export interface EngineConfig {
  enginePath: string;
  nnuePath: string;
  threads: number;
  hashMb: number;
  multiPv: number;
}

export type ThermalLevel = 'COOL' | 'WARM' | 'HOT';

export interface ThermalPolicy {
  level: ThermalLevel;
  targetThreads: number;
  allowPonder: boolean;
  maxPonderMs: number;
  maxMovetimeMs: number | null;
}

export interface SearchDecision {
  analysis: AnalysisResult;
  sourceTag: string;
  elapsedMs: number;
  nps: number;
}

export function formatScoreCompact(score: MoveScore | null | undefined): string {
  if (!score) return '--';
  if (score.isMate) {
    return score.score > 0 ? `+M${score.score}` : `-M${Math.abs(score.score)}`;
  }
  return `${score.score >= 0 ? '+' : ''}${score.score}cp`;
}
