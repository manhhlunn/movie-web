import { NextRequest, NextResponse } from 'next/server';
import { movieRepository } from '@/data/repositories/MovieRepositoryImpl';
import { Movie, ServerData } from '@/domain/entities/Movie';
import {
  extractEpisodeNumber,
  formatEpisodeLabel,
  getLatestEpisodeInServer,
  isEpisodeMatch,
  isSingleCompletedMovie,
} from '@/lib/episodeUtils';

export interface CheckUpdateItemInput {
  slug: string;
  source?: 'phimapi' | 'ophim' | 'nguonc' | 'vsmov';
  serverIndex?: number;
  serverName?: string | null;
  episodeIndex?: number;
  episodeSlug?: string | null;
  episodeName?: string | null;
  isLatestEpisode?: boolean;
  totalEpisodes?: number;
}

export interface HistoryEpisodeUpdate {
  slug: string;
  hasNewEpisode: boolean;
  latestEpisodeName?: string;
  latestEpisodeSlug?: string;
  latestEpisodeIndex?: number;
  totalEpisodes: number;
  episodeCurrent?: string;
}

const ALLOWED_SOURCES = new Set(['phimapi', 'ophim', 'nguonc', 'vsmov']);
const ALLOWED_CORS_ORIGIN = (process.env.HISTORY_CORS_ORIGIN || '*').trim() || '*';
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': ALLOWED_CORS_ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 phút cache server-side
const MAX_ITEMS_PER_REQUEST = 20;
const CONCURRENCY_LIMIT = 5;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_CHECKS = 30;

const detailCache = new Map<string, { movie: Movie | null; expiresAt: number }>();
const checkRateMap = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(request: NextRequest): boolean {
  const now = Date.now();
  if (checkRateMap.size > 1000) {
    for (const [k, v] of checkRateMap.entries()) {
      if (v.resetAt <= now) checkRateMap.delete(k);
    }
  }
  const forwarded = request.headers.get('x-forwarded-for') || '';
  const ip = forwarded.split(',')[0]?.trim() || request.headers.get('x-real-ip') || 'unknown';
  const entry = checkRateMap.get(ip);
  if (!entry || entry.resetAt <= now) {
    checkRateMap.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (entry.count >= RATE_LIMIT_MAX_CHECKS) return false;
  entry.count += 1;
  return true;
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

function inferSourceFromServerName(
  fallbackSource: 'phimapi' | 'ophim' | 'nguonc' | 'vsmov',
  serverName?: string | null
): 'phimapi' | 'ophim' | 'nguonc' | 'vsmov' {
  if (!serverName) return fallbackSource;
  const lower = serverName.toLowerCase();
  // Kiểm tra PhimAPI / Nguồn Chính TRƯỚC (tránh "nguồn chính" khớp nhầm chuỗi con "nguồn c")
  if (lower.includes('phimapi') || lower.includes('nguồn chính')) return 'phimapi';
  if (lower.includes('ophim') || lower.includes('nguồn phụ')) return 'ophim';
  if (
    lower.includes('nguonc') ||
    /(?:^|[\s(-])nguồn\s*c(?:$|[\s)-])/i.test(lower)
  ) {
    return 'nguonc';
  }
  if (lower.includes('vsmov') || lower.includes('nguồn 4')) return 'vsmov';
  return fallbackSource;
}

async function getCachedMovieDetail(
  slug: string,
  source: 'phimapi' | 'ophim' | 'nguonc' | 'vsmov',
  forceRefresh = false
): Promise<Movie | null> {
  const now = Date.now();
  if (detailCache.size > 500) {
    for (const [key, entry] of detailCache.entries()) {
      if (entry.expiresAt <= now) detailCache.delete(key);
    }
  }

  const cacheKey = `${source}:${slug}`;
  if (!forceRefresh) {
    const cached = detailCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.movie;
    }
  }

  const movie = await movieRepository.getMovieDetails(slug, source).catch(() => null);
  detailCache.set(cacheKey, {
    movie,
    expiresAt: now + CACHE_TTL_MS,
  });
  return movie;
}

function findTargetServer(
  servers: ServerData[],
  serverName?: string | null,
  serverIndex = 0
): ServerData | undefined {
  if (!servers || servers.length === 0) return undefined;

  if (serverName) {
    const lowerTarget = serverName.trim().toLowerCase();
    const exact = servers.find((s) => s.serverName.trim().toLowerCase() === lowerTarget);
    if (exact) return exact;

    const baseName = lowerTarget.replace(/\s*\([^)]*\)\s*/g, '').trim();
    if (baseName) {
      const partial = servers.find((s) =>
        s.serverName.trim().toLowerCase().includes(baseName)
      );
      if (partial) return partial;
    }
  }

  if (serverIndex >= 0 && serverIndex < servers.length) {
    return servers[serverIndex];
  }

  return servers[0];
}

async function evaluateItemUpdate(
  item: CheckUpdateItemInput,
  forceRefresh = false
): Promise<HistoryEpisodeUpdate> {
  const rawSource = String(item.source || 'phimapi').toLowerCase();
  const baseSource = (ALLOWED_SOURCES.has(rawSource) ? rawSource : 'phimapi') as
    | 'phimapi'
    | 'ophim'
    | 'nguonc'
    | 'vsmov';
  const targetSource = inferSourceFromServerName(baseSource, item.serverName);

  const movie = await getCachedMovieDetail(item.slug, targetSource, forceRefresh);
  if (!movie || !movie.servers || movie.servers.length === 0) {
    return {
      slug: item.slug,
      hasNewEpisode: false,
      totalEpisodes: item.totalEpisodes || 0,
    };
  }

  let serversToSearch: ServerData[] = movie.servers;
  const requestedServerIdx = item.serverIndex ?? 0;

  // Bản ghi cũ chưa lưu serverName nhưng đang xem ở server phụ (serverIndex >= số server của nguồn chính PhimAPI)
  if (!item.serverName && targetSource === 'phimapi' && requestedServerIdx >= movie.servers.length) {
    const [ophimMovie, nguoncMovie, vsmovMovie] = await Promise.all([
      getCachedMovieDetail(item.slug, 'ophim', forceRefresh),
      getCachedMovieDetail(item.slug, 'nguonc', forceRefresh),
      getCachedMovieDetail(item.slug, 'vsmov', forceRefresh),
    ]);
    const merged: ServerData[] = [...movie.servers];
    for (const extraMovie of [ophimMovie, nguoncMovie, vsmovMovie]) {
      if (extraMovie?.servers?.length) {
        for (const s of extraMovie.servers) {
          if (!merged.some((existing) => existing.serverName === s.serverName)) {
            merged.push(s);
          }
        }
      }
    }
    serversToSearch = merged;
  }

  const server = findTargetServer(serversToSearch, item.serverName, requestedServerIdx);
  const episodes = server?.episodes || [];
  const currentTotal = episodes.length;

  if (currentTotal === 0 || isSingleCompletedMovie(movie, episodes)) {
    return {
      slug: item.slug,
      hasNewEpisode: false,
      totalEpisodes: currentTotal,
      episodeCurrent: movie.episodeCurrent,
    };
  }

  const latest = getLatestEpisodeInServer(episodes);
  const latestEp = latest.episode;
  const latestEpName = latestEp
    ? formatEpisodeLabel(latestEp.name || latestEp.slug, latest.index)
    : undefined;

  const watchedTotal = Math.max(0, Number(item.totalEpisodes) || 0);
  const watchedIdx = Math.max(0, Number(item.episodeIndex) || 0);
  const latestNum = extractEpisodeNumber(latestEp?.name || latestEp?.slug);
  const watchedNum = extractEpisodeNumber(item.episodeName || item.episodeSlug);

  let hasNewEpisode = false;

  if (watchedTotal > 0) {
    // Đã lưu tổng số tập tại thời điểm xem (vd: đang xem 5/10 -> watchedTotal = 10):
    // - Nếu phim vẫn 10 tập -> FALSE (không báo nhầm NEW dù đang ở tập 5)
    // - Nếu phim lên 11 tập (currentTotal > watchedTotal) -> TRUE (NEW • Tập 11)
    if (currentTotal > watchedTotal) {
      hasNewEpisode = true;
    } else if (
      item.isLatestEpisode &&
      latestNum !== null &&
      watchedNum !== null &&
      latestNum > watchedNum
    ) {
      hasNewEpisode = true;
    }
  } else {
    // Bản ghi cũ chưa có totalEpisodes -> fallback so sánh theo tập đã xem
    if (currentTotal > watchedIdx + 1) {
      hasNewEpisode = true;
    } else if (latestNum !== null && watchedNum !== null && latestNum > watchedNum) {
      hasNewEpisode = true;
    } else if (
      latestEp &&
      item.episodeSlug &&
      currentTotal >= watchedIdx + 1 &&
      !isEpisodeMatch(latestEp.slug, item.episodeSlug) &&
      !isEpisodeMatch(latestEp.name, item.episodeName || item.episodeSlug) &&
      (latestNum === null || watchedNum === null || latestNum > watchedNum)
    ) {
      hasNewEpisode = true;
    }
  }

  return {
    slug: item.slug,
    hasNewEpisode,
    latestEpisodeName: latestEpName,
    latestEpisodeSlug: latestEp?.slug,
    latestEpisodeIndex: latest.index >= 0 ? latest.index : undefined,
    totalEpisodes: currentTotal,
    episodeCurrent: latestEpName || movie.episodeCurrent,
  };
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

export async function POST(request: NextRequest) {
  try {
    if (!checkRateLimit(request)) {
      return NextResponse.json(
        { success: false, error: 'Quá nhiều yêu cầu kiểm tra tập mới. Vui lòng thử lại sau.', updates: {} },
        { status: 429, headers: CORS_HEADERS }
      );
    }

    const body = await request.json();
    const rawItems = Array.isArray(body?.items) ? body.items : [];
    const forceRefresh = Boolean(body?.forceRefresh);

    const validItems: CheckUpdateItemInput[] = [];
    const seen = new Set<string>();

    for (const raw of rawItems) {
      const slug = typeof raw?.slug === 'string' ? raw.slug.trim() : '';
      if (!slug || slug.length > 200 || seen.has(slug)) continue;
      seen.add(slug);
      validItems.push({
        slug,
        source: raw.source,
        serverIndex: typeof raw.serverIndex === 'number' ? raw.serverIndex : 0,
        serverName: typeof raw.serverName === 'string' ? raw.serverName : null,
        episodeIndex: typeof raw.episodeIndex === 'number' ? raw.episodeIndex : 0,
        episodeSlug: typeof raw.episodeSlug === 'string' ? raw.episodeSlug : null,
        episodeName: typeof raw.episodeName === 'string' ? raw.episodeName : null,
        isLatestEpisode: Boolean(raw.isLatestEpisode),
        totalEpisodes: typeof raw.totalEpisodes === 'number' ? raw.totalEpisodes : 0,
      });
      if (validItems.length >= MAX_ITEMS_PER_REQUEST) break;
    }

    if (validItems.length === 0) {
      return NextResponse.json({ success: true, updates: {} }, { headers: CORS_HEADERS });
    }

    const evaluated = await runWithConcurrency(validItems, CONCURRENCY_LIMIT, (item) =>
      evaluateItemUpdate(item, forceRefresh)
    );
    const updates: Record<string, HistoryEpisodeUpdate> = {};
    for (const res of evaluated) {
      updates[res.slug] = res;
    }

    return NextResponse.json(
      { success: true, updates },
      {
        headers: {
          ...CORS_HEADERS,
          'Cache-Control': forceRefresh ? 'no-store' : 'private, max-age=120',
        },
      }
    );
  } catch (err: unknown) {
    console.error('[API History Check Updates] Error:', err);
    const message = err instanceof Error ? err.message : 'Internal Server Error';
    return NextResponse.json(
      { success: false, error: message, updates: {} },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}
