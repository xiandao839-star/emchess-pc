/**
 * CloudBookPrefetcher — 1:1 port of com.xiangqi.assistant.domain.CloudBookPrefetcher
 *
 * Queries ChessDB (https://www.chessdb.cn/chessdb.php?action=queryall&board=<FEN>),
 * caches positive/negative responses (LRU 2000), and prefetches up to 4 opponent
 * branches asynchronously after every move.
 */

import { applyMove, isLegalMoveStrict } from './xiangqiRules';

export interface CloudCandidate {
  move: string;
  score: number;
  rank: number;
  note: string | null;
}

export interface CloudEntry {
  bestMove: string;
  score: number;
  note: string | null;
  depth: number;
  candidates: CloudCandidate[];
}

export const CLOUD_BOOK_CONSTANTS = {
  BASE_URL: 'https://www.chessdb.cn/chessdb.php',
  CONNECT_TIMEOUT_MS: 900,
  READ_TIMEOUT_MS: 900,
  MAX_CACHE_SIZE: 2000,
  MAX_PREFETCH_BRANCHES: 4,
  MAX_SCORE_DROP_FROM_TOP_CP: 10,
} as const;

export function cleanFenKey(fen: string): string {
  const parts = fen.trim().split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[0]} ${parts[1].toLowerCase()}`;
  }
  return fen.trim();
}

export function toFullStandardFen(fen: string): string {
  const parts = fen.trim().split(/\s+/);
  if (parts.length >= 6) {
    return parts.slice(0, 6).join(' ');
  }
  const placement = parts[0] ?? '';
  const rawSide = (parts[1] ?? 'w').toLowerCase();
  const side = rawSide === 'w' || rawSide === 'b' ? rawSide : 'w';
  return `${placement} ${side} - - 0 1`;
}

export function buildQueryUrl(fen: string): string {
  const encoded = encodeURIComponent(toFullStandardFen(fen));
  return `${CLOUD_BOOK_CONSTANTS.BASE_URL}?action=queryall&board=${encoded}`;
}

function parseCandidateToken(token: string): CloudCandidate | null {
  if (!token.includes('move:')) return null;
  let move = '';
  let rank = 0;
  let score: number | null = null;
  let note: string | null = null;

  for (const part of token.split(',')) {
    const colon = part.indexOf(':');
    if (colon <= 0 || colon >= part.length - 1) continue;
    const key = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).replace(/^[\0 \r\n\t]+|[\0 \r\n\t]+$/g, '');
    switch (key) {
      case 'move':
        move = val.toLowerCase();
        break;
      case 'score': {
        const parsed = Number.parseInt(val, 10);
        if (!Number.isNaN(parsed)) score = parsed;
        break;
      }
      case 'rank': {
        const parsed = Number.parseInt(val, 10);
        rank = Number.isNaN(parsed) ? 0 : parsed;
        break;
      }
      case 'note':
        note = val;
        break;
    }
  }

  if (move.length < 4 || score === null) return null;
  return { move, score, rank, note };
}

export function parseQueryAllResponse(rawResponse: string): CloudCandidate[] {
  const trimmed = rawResponse.replace(/^[\0 \r\n\t]+|[\0 \r\n\t]+$/g, '');
  if (!trimmed) return [];
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('nobestmove') ||
    lower.startsWith('unknown') ||
    lower.startsWith('invalid board') ||
    lower.startsWith('checkmate') ||
    lower.startsWith('stalemate')
  ) {
    return [];
  }

  const out: CloudCandidate[] = [];
  for (const rawToken of trimmed.split(/[|\n]/)) {
    const token = rawToken.replace(/^[\0 \r\n\t]+|[\0 \r\n\t]+$/g, '');
    const parsed = parseCandidateToken(token);
    if (parsed && parsed.move.length >= 4) {
      out.push(parsed);
    }
  }
  return out;
}

export function selectBestCloudCandidate(
  candidates: readonly CloudCandidate[],
  fen: string,
  sideIsRed: boolean
): CloudCandidate | null {
  const legal = candidates.filter(
    (c) => c.move.length >= 4 && isLegalMoveStrict(fen, c.move, sideIsRed)
  );
  if (legal.length === 0) return null;

  let maxScore = legal[0].score;
  for (let i = 1; i < legal.length; i++) {
    if (legal[i].score > maxScore) maxScore = legal[i].score;
  }

  const nearTop = legal.filter(
    (c) => c.score >= maxScore - CLOUD_BOOK_CONSTANTS.MAX_SCORE_DROP_FROM_TOP_CP
  );
  if (nearTop.length === 0) return null;

  return nearTop.reduce((best, cur) => {
    if (cur.score !== best.score) return cur.score > best.score ? cur : best;
    return cur.rank > best.rank ? cur : best;
  });
}

export class CloudBookPrefetcher {
  private readonly cloudCache = new Map<string, CloudEntry>();
  private readonly opponentBranchesCache = new Map<string, string[]>();
  private readonly negativeCache = new Set<string>();
  private prefetchAbort: AbortController | null = null;
  private enabled = true;

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public isNegativeCached(fen: string): boolean {
    return this.negativeCache.has(cleanFenKey(fen));
  }

  public markNegativeCached(fen: string): void {
    const key = cleanFenKey(fen);
    if (this.negativeCache.has(key)) return;
    this.negativeCache.add(key);
    while (this.negativeCache.size > CLOUD_BOOK_CONSTANTS.MAX_CACHE_SIZE) {
      const oldest = this.negativeCache.values().next().value;
      if (oldest === undefined) break;
      this.negativeCache.delete(oldest);
    }
  }

  public getOpponentBranches(fen: string): string[] {
    return this.opponentBranchesCache.get(cleanFenKey(fen)) ?? [];
  }

  public lookup(fen: string): CloudEntry | null {
    if (!this.enabled) return null;
    const key = cleanFenKey(fen);
    const entry = this.cloudCache.get(key);
    if (!entry) return null;
    const sideIsRed = (key.split(' ')[1] ?? 'w').startsWith('w');
    if (isLegalMoveStrict(key, entry.bestMove, sideIsRed)) {
      return entry;
    }
    this.cloudCache.delete(key);
    return null;
  }

  public lookupCandidates(fen: string): CloudCandidate[] | null {
    const entry = this.lookup(fen);
    if (!entry) return null;
    if (entry.candidates.length > 0) return entry.candidates;
    return [
      {
        move: entry.bestMove,
        score: entry.score,
        rank: 1,
        note: entry.note,
      },
    ];
  }

  public putCache(fen: string, entry: CloudEntry): void {
    const key = cleanFenKey(fen);
    this.negativeCache.delete(key);
    if (!this.cloudCache.has(key) && this.cloudCache.size >= CLOUD_BOOK_CONSTANTS.MAX_CACHE_SIZE) {
      const oldest = this.cloudCache.keys().next().value;
      if (oldest !== undefined) this.cloudCache.delete(oldest);
    }
    this.cloudCache.set(key, entry);
  }

  public async queryLive(fen: string, timeoutMs = 450): Promise<CloudCandidate[] | null> {
    if (!this.enabled) return null;
    const key = cleanFenKey(fen);
    const cached = this.lookupCandidates(key);
    if (cached && cached.length > 0) return cached;
    if (this.negativeCache.has(key)) return null;

    const fullFen = toFullStandardFen(key);
    const sideIsRed = (key.split(' ')[1] ?? 'w').startsWith('w');
    const clampedTimeout = Math.max(150, Math.min(1500, timeoutMs));

    const candidates = await this.queryChessDbCandidates(fullFen, clampedTimeout);
    if (candidates.length === 0) return null;

    const best = selectBestCloudCandidate(candidates, key, sideIsRed);
    if (best) {
      this.putCache(key, {
        bestMove: best.move,
        score: best.score,
        note: best.note,
        depth: 45,
        candidates,
      });
    }
    return candidates;
  }

  public prefetchOpponentBranchesAsync(currentFenAfterMyMove: string): void {
    if (!this.enabled) return;
    if (this.prefetchAbort) {
      this.prefetchAbort.abort();
    }
    const controller = new AbortController();
    this.prefetchAbort = controller;

    void (async () => {
      try {
        const key = cleanFenKey(currentFenAfterMyMove);
        if (this.negativeCache.has(key)) return;
        const fullFen = toFullStandardFen(key);
        const oppIsRed = (key.split(' ')[1] ?? 'w').startsWith('w');

        const oppCandidates = await this.queryChessDbCandidates(
          fullFen,
          CLOUD_BOOK_CONSTANTS.READ_TIMEOUT_MS,
          controller.signal
        );
        if (controller.signal.aborted) return;

        const legalOpp = oppCandidates
          .filter((c) => isLegalMoveStrict(key, c.move, oppIsRed))
          .sort((a, b) => (b.score !== a.score ? b.score - a.score : b.rank - a.rank));

        if (legalOpp.length === 0) return;

        const topBranches = legalOpp.slice(0, CLOUD_BOOK_CONSTANTS.MAX_PREFETCH_BRANCHES);
        this.opponentBranchesCache.set(
          key,
          topBranches.map((b) => b.move)
        );

        const ourIsRed = !oppIsRed;
        await Promise.all(
          topBranches.map(async (branch) => {
            if (controller.signal.aborted) return;
            const childFen = applyMove(fullFen, branch.move);
            if (!childFen) return;
            const childKey = cleanFenKey(childFen);
            if (this.cloudCache.has(childKey) || this.negativeCache.has(childKey)) return;

            const replies = await this.queryChessDbCandidates(
              toFullStandardFen(childKey),
              CLOUD_BOOK_CONSTANTS.READ_TIMEOUT_MS,
              controller.signal
            );
            if (controller.signal.aborted || replies.length === 0) return;
            const bestReply = selectBestCloudCandidate(replies, childKey, ourIsRed);
            if (bestReply) {
              this.putCache(childKey, {
                bestMove: bestReply.move,
                score: bestReply.score,
                note: bestReply.note,
                depth: 45,
                candidates: replies,
              });
            }
          })
        );
      } catch {
        // Ignore network/abort errors in background prefetch
      }
    })();
  }

  private async queryChessDbCandidates(
    fullFen: string,
    timeoutMs: number,
    externalSignal?: AbortSignal
  ): Promise<CloudCandidate[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        return [];
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const url = buildQueryUrl(fullFen);
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'text/plain, */*',
          'User-Agent': 'ExtremeXiangqi/3.8',
        },
        signal: controller.signal,
      });
      if (!res.ok) return [];
      const text = await res.text();
      const parsed = parseQueryAllResponse(text);
      if (parsed.length === 0) {
        this.markNegativeCached(fullFen);
      }
      return parsed;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  public clearCache(): void {
    if (this.prefetchAbort) {
      this.prefetchAbort.abort();
      this.prefetchAbort = null;
    }
    this.cloudCache.clear();
    this.opponentBranchesCache.clear();
  }
}
