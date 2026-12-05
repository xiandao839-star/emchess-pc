/**
 * MoveDecisionEngine — 1:1 unified playing-strategy pipeline from
 * ZigaSocketBridge.selectBestMoveForWs + ZnccGameLoop.computeTurnMove.
 *
 * Exact decision waterfall:
 *  1. Forced single legal move (ONLY)
 *  2. Local Opening Book (extreme_book.bin + aggressive Red startpos override, ply < 4 || weight >= 50)
 *  3. Prefetched Cloud Book (ChessDB + SharpMoveSelector.selectAttackCloudMove, ply <= 50, score >= -120)
 *  4. Ponder Hit (checkPonderHit / checkMultiBranchPonderHit, depth >= 12 || elapsed >= 450 || mate)
 *  5. Live Cloud Book query (ply <= 16 && pieceCount >= 28 + LiveCloudTracker)
 *  6. Full Pikafish Search (adaptive movetime / mode budget, SmartEarlyStop, searchmoves excluding rejected, retry newGame/restart)
 *  7. Anti-Repetition MultiPV=3 break (shouldTriggerThirdRepetitionBreak / MaxStrengthStrategy.shouldBreakRepetition)
 *  8. Post-move background Cloud Book Prefetch + Multi-Branch EcoPonder
 */

import { CloudBookPrefetcher } from './cloudBook';
import {
  applyHumanizedMoveSelection,
  shouldUseMultiPvForHumanizer,
  StrengthProfile,
} from './humanizer';
import { MatchStore } from './matchStore';
import {
  computeEcoPonderBudget,
  computeZnccAutoMovetimeMs,
  nextPositionVisitCount,
  pickBestNonRepeatingMove,
  shouldBreakRepetition,
  shouldBypassCachedMoveForRepetition,
  shouldTriggerThirdRepetitionBreak,
} from './maxStrengthStrategy';
import { OpeningBookManager } from './openingBook';
import { PikafishEngine } from './pikafishEngine';
import {
  computeSearchTimeBudget,
  LiveCloudTracker,
  selectAttackCloudMove,
  SHARP_CONSTANTS,
} from './sharpMoveSelector';
import {
  AnalysisResult,
  PvEntry,
  SearchDecision,
  SearchModeSpec,
  STRATEGY_CONSTANTS,
} from './types';
import {
  computeTacticalMetrics,
  countPieces,
  extractPlacement,
  fenPositionKey,
  generateLegalMoves,
  hasOnlyOneLegalMove,
  isFenLegallySane,
  isLegalMoveStrict,
  isSideInCheck,
  resolveSafePositionArgs,
} from './xiangqiRules';

export interface DecisionSettings {
  searchMode: SearchModeSpec;
  strengthProfile?: StrengthProfile;
  attackStyleEnabled: boolean;
  openingBookEnabled: boolean;
  cloudBookEnabled: boolean;
  ponderEnabled: boolean;
}

export interface SelectMoveRequest {
  fen: string;
  mySideIsRed: boolean;
  lastOpponentMove?: string | null;
  lastOpponentWasCapture?: boolean;
  onPvUpdate?: (pv: PvEntry, isBound: boolean) => void;
}

function singleMoveResult(
  move: string,
  cp: number,
  depth: number,
  stopReason: string,
  flags: { isBookHit?: boolean; isCloudHit?: boolean; isOnlyMove?: boolean } = {}
): AnalysisResult {
  return {
    bestMove: move,
    ponderMove: null,
    pvList: [
      {
        rank: 1,
        bestMove: move,
        score: { isMate: false, score: cp },
        depth,
        pvMoves: [move],
        nps: 0,
        nodes: 0,
      },
    ],
    errorMessage: null,
    nps: 0,
    isPonderHit: false,
    isBookHit: flags.isBookHit ?? false,
    isCloudHit: flags.isCloudHit ?? false,
    isOnlyMove: flags.isOnlyMove ?? false,
    isExtended: false,
    searchElapsedMs: 0,
    bestMoveChangedAtLastDepth: false,
    stopReason,
    activeThreadsUsed: 0,
  };
}

export class MoveDecisionEngine {
  public readonly liveCloudTracker = new LiveCloudTracker();
  private readonly rejectedCloudFens = new Set<string>();
  private lastEvalCp: number | null = null;
  private lastEvalWasMate = false;

  constructor(
    private readonly engine: PikafishEngine,
    private readonly book: OpeningBookManager,
    private readonly cloudBook: CloudBookPrefetcher,
    private readonly store: MatchStore
  ) {}

  public resetForNewGame(): void {
    this.liveCloudTracker.resetForNewGame();
    this.rejectedCloudFens.clear();
    this.lastEvalCp = null;
    this.lastEvalWasMate = false;
  }

  public getLastEval(): { cp: number | null; isMate: boolean } {
    return { cp: this.lastEvalCp, isMate: this.lastEvalWasMate };
  }

  public async selectBestMove(
    req: SelectMoveRequest,
    settings: DecisionSettings
  ): Promise<SearchDecision> {
    const fen = req.fen.trim();
    const placement = extractPlacement(fen);
    const mySideIsRed = req.mySideIsRed;
    const state = this.store.getState();
    const ply = state.moveHistory.length;
    const pieceCount = countPieces(placement);
    const rejectedMoves = this.store.getRejectedMovesForFen(fen);
    const fenKey = fenPositionKey(fen);

    this.book.setEnabled(settings.openingBookEnabled);
    this.cloudBook.setEnabled(settings.cloudBookEnabled);

    const isMoveBlocked = (mv: string): boolean => {
      const low = mv.toLowerCase();
      return rejectedMoves.has(low) || this.store.wouldRepeatPositionOrLoop(fen, low);
    };

    // 1. Forced single legal move (ONLY)
    const onlyMove = hasOnlyOneLegalMove(fen);
    if (
      onlyMove &&
      !rejectedMoves.has(onlyMove.toLowerCase()) &&
      isLegalMoveStrict(placement, onlyMove, mySideIsRed)
    ) {
      return {
        analysis: singleMoveResult(onlyMove, 0, 1, 'ONLY', { isOnlyMove: true }),
        sourceTag: 'ONLY',
        elapsedMs: 0,
        nps: 0,
      };
    }

    // 2. Local Opening Book (extreme_book.bin + aggressive Red startpos override)
    if (settings.openingBookEnabled) {
      const bookHit = this.book.lookupMove(fen);
      if (bookHit) {
        const low = bookHit.uciMove.toLowerCase();
        const bypassRep = shouldBypassCachedMoveForRepetition(
          placement,
          mySideIsRed,
          low,
          this.store.getVisitedFenCounts(),
          state.lastSelfMove ?? ''
        );
        if (
          !rejectedMoves.has(low) &&
          !bypassRep &&
          (ply < 4 || bookHit.weight >= 50) &&
          isLegalMoveStrict(placement, low, mySideIsRed)
        ) {
          return {
            analysis: singleMoveResult(low, 0, 1, 'BOOK', { isBookHit: true }),
            sourceTag: 'BOOK',
            elapsedMs: 0,
            nps: 0,
          };
        }
      }
    }

    // 3. Prefetched Cloud Book (ChessDB + SharpMoveSelector.selectAttackCloudMove)
    const isRejectedCloud = this.rejectedCloudFens.has(fenKey);
    const cachedCloud =
      settings.cloudBookEnabled && ply <= 50 && !isRejectedCloud
        ? this.cloudBook.lookupCandidates(fen)
        : null;

    if (cachedCloud && cachedCloud.length > 0) {
      const topRaw = cachedCloud.reduce((a, b) => (b.score > a.score ? b : a));
      const selection = selectAttackCloudMove(
        cachedCloud,
        placement,
        mySideIsRed,
        pieceCount,
        settings.attackStyleEnabled,
        this.lastEvalCp,
        this.lastEvalWasMate,
        isMoveBlocked
      );

      const repeatsWhileAhead =
        selection !== null &&
        (topRaw.score > 80 || (this.lastEvalCp ?? 0) > 80) &&
        this.store.wouldRepeatPositionOrLoop(fen, topRaw.move) &&
        selection.candidate.move === topRaw.move;

      if (!selection || repeatsWhileAhead) {
        this.rejectedCloudFens.add(fenKey);
      } else if (
        selection.candidate.score >= -120 &&
        !this.store.wouldRepeatPositionOrLoop(fen, selection.candidate.move) &&
        !rejectedMoves.has(selection.candidate.move.toLowerCase())
      ) {
        this.lastEvalCp = selection.candidate.score;
        this.lastEvalWasMate = false;
        this.liveCloudTracker.recordHit();
        return {
          analysis: singleMoveResult(
            selection.candidate.move,
            selection.candidate.score,
            45,
            'CLOUD',
            { isCloudHit: true }
          ),
          sourceTag: selection.avoidedRookTrade ? 'CLOUD_SHARP' : 'CLOUD',
          elapsedMs: 0,
          nps: 0,
        };
      }
    }

    // 4. Ponder Hit (single-branch or multi-branch EcoPonder cache)
    const lastOpp = req.lastOpponentMove?.trim().toLowerCase() ?? '';
    if (settings.ponderEnabled && lastOpp.length >= 4) {
      let ponderRes = await this.engine.checkPonderHit(lastOpp);
      if (!ponderRes) {
        ponderRes = await this.engine.checkMultiBranchPonderHit(fen, lastOpp);
      }
      if (ponderRes && ponderRes.bestMove.length >= 4) {
        const pv1 = ponderRes.pvList[0] ?? null;
        const depth = pv1?.depth ?? 0;
        const isMate = pv1?.score.isMate ?? false;
        const low = ponderRes.bestMove.toLowerCase();
        const repeats = this.store.wouldRepeatPositionOrLoop(fen, low);
        const sufficient =
          depth >= 12 || ponderRes.searchElapsedMs >= 450 || isMate || ponderRes.searchElapsedMs === 0;

        if (
          !repeats &&
          !rejectedMoves.has(low) &&
          sufficient &&
          isLegalMoveStrict(placement, low, mySideIsRed)
        ) {
          if (pv1 && !pv1.score.isMate) {
            this.lastEvalCp = pv1.score.score;
            this.lastEvalWasMate = false;
          } else if (pv1 && pv1.score.isMate) {
            this.lastEvalCp = pv1.score.score > 0 ? 10000 : -10000;
            this.lastEvalWasMate = true;
          }
          this.engine.consumePonderSleepSavedMs();
          return {
            analysis: { ...ponderRes, stopReason: 'PHIT' },
            sourceTag: 'P-HIT',
            elapsedMs: ponderRes.searchElapsedMs,
            nps: ponderRes.nps,
          };
        }
      }
    }

    // 5. Live Cloud Book query (opening phase: ply <= 16 && pieceCount >= 28)
    if (
      settings.cloudBookEnabled &&
      ply <= 16 &&
      pieceCount >= 28 &&
      !isRejectedCloud &&
      (!cachedCloud || cachedCloud.length === 0) &&
      this.liveCloudTracker.canQueryLive(ply)
    ) {
      const liveStart = Date.now();
      const liveCandidates = await this.cloudBook.queryLive(
        fen,
        SHARP_CONSTANTS.LIVE_CLOUD_TIMEOUT_MS
      );
      const liveElapsed = Math.max(0, Date.now() - liveStart);

      if (liveCandidates && liveCandidates.length > 0) {
        const selection = selectAttackCloudMove(
          liveCandidates,
          placement,
          mySideIsRed,
          pieceCount,
          settings.attackStyleEnabled,
          this.lastEvalCp,
          this.lastEvalWasMate,
          isMoveBlocked
        );
        if (
          selection &&
          selection.candidate.score >= -120 &&
          !this.store.wouldRepeatPositionOrLoop(fen, selection.candidate.move) &&
          !rejectedMoves.has(selection.candidate.move.toLowerCase())
        ) {
          this.lastEvalCp = selection.candidate.score;
          this.lastEvalWasMate = false;
          this.liveCloudTracker.recordHit();
          return {
            analysis: singleMoveResult(
              selection.candidate.move,
              selection.candidate.score,
              45,
              'CLOUD_LIVE',
              { isCloudHit: true }
            ),
            sourceTag: 'CLOUD_LIVE',
            elapsedMs: liveElapsed,
            nps: 0,
          };
        }
        this.rejectedCloudFens.add(fenKey);
        this.liveCloudTracker.recordMiss();
      } else {
        this.liveCloudTracker.recordMiss();
      }
    }

    // 6. Full Pikafish Search
    if (!isFenLegallySane(fen)) {
      return {
        analysis: {
          bestMove: '',
          ponderMove: null,
          pvList: [],
          errorMessage: 'INVALID_FEN_WAIT',
          nps: 0,
          isPonderHit: false,
          isBookHit: false,
          isCloudHit: false,
          isOnlyMove: false,
          isExtended: false,
          searchElapsedMs: 0,
          bestMoveChangedAtLastDepth: false,
          stopReason: 'INVALID_FEN_WAIT',
          activeThreadsUsed: this.engine.getActiveThreads(),
        },
        sourceTag: 'INVALID_FEN_WAIT',
        elapsedMs: 0,
        nps: 0,
      };
    }

    // Compute movetime budget using APK Auto / Mode formulas
    const mode = settings.searchMode;
    let targetMovetimeMs: number;
    if (mode.isAdaptiveAuto) {
      const metrics = computeTacticalMetrics(placement);
      const inCheck = isSideInCheck(placement, mySideIsRed);
      const ponderSnap = this.engine.getLastPonderSnapshot();
      const moveNumber = Math.floor(ply / 2) + 1;
      targetMovetimeMs = computeZnccAutoMovetimeMs(
        metrics,
        moveNumber,
        inCheck,
        this.lastEvalCp,
        this.lastEvalWasMate,
        req.lastOpponentWasCapture ?? false,
        ponderSnap.score ? ponderSnap.score.score : null,
        ponderSnap.score?.isMate ?? false
      );
    } else {
      targetMovetimeMs = Math.max(50, mode.movetimeMs ?? STRATEGY_CONSTANTS.BALANCED_MOVETIME_MS);
    }

    const budget = computeSearchTimeBudget(mode, targetMovetimeMs, null);
    const hardTimeoutMs =
      mode.depth !== null ? 5000 : Math.min(budget.maxBudgetMs + 300, 3500);

    let searchMoves: string[] | null = null;
    if (rejectedMoves.size > 0) {
      const allowed = generateLegalMoves(fen).filter((m) => !rejectedMoves.has(m.toLowerCase()));
      if (allowed.length > 0) searchMoves = allowed;
    }

    await this.engine.stopPondering();
    const safeArgs = resolveSafePositionArgs(
      state.baseFen,
      state.moveHistory,
      placement,
      mySideIsRed
    );

    const strengthProfile: StrengthProfile = settings.strengthProfile ?? 'max';
    const humanizerMultiPv = shouldUseMultiPvForHumanizer(
      strengthProfile,
      placement,
      mySideIsRed,
      ply
    )
      ? 3
      : null;

    const searchStart = Date.now();
    let result = await this.engine.analyzePosition({
      fen: safeArgs.baseFen,
      moves: safeArgs.moves,
      movetimeMs: budget.maxBudgetMs,
      depth: mode.depth,
      hardTimeoutMs,
      multiPvOverride: humanizerMultiPv,
      fallbackFen: fen,
      baseTargetMs: budget.baseTargetMs,
      pieceCount,
      maxNodes: mode.maxNodes,
      searchMoves,
      onPvUpdate: req.onPvUpdate,
    });

    const errStr = result.errorMessage ?? '';
    if (
      errStr.toLowerCase().includes('unsupported position') ||
      errStr.toLowerCase().includes('king can be captured')
    ) {
      return {
        analysis: result,
        sourceTag: 'INVALID_FEN_WAIT',
        elapsedMs: Math.max(Date.now() - searchStart, result.searchElapsedMs),
        nps: 0,
      };
    }

    // Retry with ucinewgame -> restartEngine if Pikafish returned empty/error (identical to APK ZigaSocketBridge)
    if (errStr.trim().length > 0 || result.bestMove.length < 4) {
      await this.engine.newGame();
      result = await this.engine.analyzePosition({
        fen,
        moves: [],
        movetimeMs: budget.maxBudgetMs,
        depth: mode.depth,
        hardTimeoutMs,
        multiPvOverride: humanizerMultiPv,
        fallbackFen: fen,
        baseTargetMs: budget.baseTargetMs,
        pieceCount,
        maxNodes: mode.maxNodes,
        searchMoves,
        onPvUpdate: req.onPvUpdate,
      });

      const err2 = result.errorMessage ?? '';
      if (err2.trim().length > 0 || result.bestMove.length < 4) {
        await this.engine.restart();
        result = await this.engine.analyzePosition({
          fen,
          moves: [],
          movetimeMs: budget.maxBudgetMs,
          depth: mode.depth,
          hardTimeoutMs,
          multiPvOverride: humanizerMultiPv,
          fallbackFen: fen,
          baseTargetMs: budget.baseTargetMs,
          pieceCount,
          maxNodes: mode.maxNodes,
          searchMoves,
          onPvUpdate: req.onPvUpdate,
        });
      }
    }

    // 7. Anti-Repetition MultiPV=3 break (identical to ZnccGameLoop.computeTurnMove)
    if (result.bestMove.length >= 4) {
      const topPv = result.pvList.find((p) => p.rank === 1) ?? result.pvList[0] ?? null;
      const nextVisitCount = nextPositionVisitCount(
        fen,
        result.bestMove,
        this.store.getVisitedFenCounts()
      );
      const shouldBreak =
        shouldTriggerThirdRepetitionBreak(topPv, nextVisitCount) ||
        shouldBreakRepetition(topPv, nextVisitCount >= 1);

      if (shouldBreak) {
        const breakMovetime = mode.isTurboSpeed
          ? 70
          : Math.min(Math.max(budget.baseTargetMs, 220), 750);
        const multiRes = await this.engine.analyzePosition({
          fen: safeArgs.baseFen,
          moves: safeArgs.moves,
          movetimeMs: breakMovetime,
          depth: mode.depth,
          hardTimeoutMs: breakMovetime + 250,
          multiPvOverride: 3,
          fallbackFen: fen,
          pieceCount,
          searchMoves,
        });
        const altPv = pickBestNonRepeatingMove(
          multiRes.pvList,
          fen,
          placement,
          mySideIsRed,
          this.store.getVisitedFenCounts(),
          120,
          -150
        );
        if (altPv && isLegalMoveStrict(placement, altPv.bestMove, mySideIsRed)) {
          result = {
            ...multiRes,
            bestMove: altPv.bestMove,
            stopReason: 'ANTI_REP',
          };
        }
      }
    }

    // 8. Humanized Strength selection (Natural / Master mode via MultiPV)
    let sourceTag = result.stopReason.trim() || 'NORM';
    if (strengthProfile !== 'max' && result.bestMove.length >= 4 && sourceTag !== 'ANTI_REP') {
      const humanized = applyHumanizedMoveSelection({
        fen: placement,
        mySideIsRed,
        ply,
        profile: strengthProfile,
        analysis: result,
        sourceTag,
      });
      if (
        humanized.wasHumanized &&
        humanized.chosenMove.length >= 4 &&
        isLegalMoveStrict(placement, humanized.chosenMove, mySideIsRed)
      ) {
        result = {
          ...result,
          bestMove: humanized.chosenMove,
          ponderMove: humanized.chosenPv?.pvMoves[1] ?? result.ponderMove,
        };
        sourceTag = 'NATURAL';
      }
    }

    const finalPv = result.pvList[0] ?? null;
    if (finalPv?.score) {
      if (finalPv.score.isMate) {
        this.lastEvalCp = finalPv.score.score > 0 ? 10000 : -10000;
        this.lastEvalWasMate = true;
      } else {
        this.lastEvalCp = finalPv.score.score;
        this.lastEvalWasMate = false;
      }
    }

    const totalElapsed = Math.max(Date.now() - searchStart, result.searchElapsedMs);

    return {
      analysis: result,
      sourceTag,
      elapsedMs: totalElapsed,
      nps: result.nps,
    };
  }

  /**
   * 1:1 port of ZigaSocketBridge.startPostTapPrefetchAndPonder(...)
   */
  public startPostMovePrefetchAndPonder(
    nextFenAfterOurMove: string,
    ponderMove: string | null,
    settings: DecisionSettings
  ): void {
    const ply = this.store.getState().moveHistory.length;
    if (settings.cloudBookEnabled && ply <= 50) {
      this.cloudBook.prefetchOpponentBranchesAsync(nextFenAfterOurMove);
    }

    if (!settings.ponderEnabled) return;
    const { maxPonderMs, maxPonderDepth } = computeEcoPonderBudget(settings.searchMode, null);
    if (maxPonderMs <= 0) return;

    const expected =
      ponderMove && ponderMove.trim().length >= 4 ? ponderMove.trim().toLowerCase() : null;
    const oppBranches = this.cloudBook.getOpponentBranches(nextFenAfterOurMove);

    if (expected || oppBranches.length > 0) {
      this.engine.startMultiBranchPonder(
        nextFenAfterOurMove,
        expected,
        oppBranches,
        maxPonderMs,
        maxPonderDepth
      );
    }
  }
}
