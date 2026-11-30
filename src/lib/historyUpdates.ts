import { Movie } from '@/domain/entities/Movie';
import type { HistoryEpisodeUpdate } from '@/app/api/history/check-updates/route';

export type { HistoryEpisodeUpdate };

export interface CheckUpdatesOptions {
  /** Bỏ qua cache client & server để kiểm tra trực tiếp từ nguồn phim */
  forceRefresh?: boolean;
  /** Khi bấm thủ công mà chưa có phim nào gắn cờ isLatestEpisode (dữ liệu cũ), fallback kiểm tra tối đa 15 phim gần nhất */
  includeUnflaggedFallback?: boolean;
}

export interface CheckUpdatesSummary {
  updates: Record<string, HistoryEpisodeUpdate>;
  checkedCount: number;
  newCount: number;
  usedFallback: boolean;
}

const CLIENT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 phút cache phía client
const updateCache = new Map<string, { data: HistoryEpisodeUpdate; expiresAt: number }>();
const inFlightBatchMap = new Map<string, Promise<Record<string, HistoryEpisodeUpdate>>>();

function buildCacheKey(movie: Movie): string {
  return [
    movie.slug,
    movie.source || 'phimapi',
    movie.serverIndex ?? 0,
    movie.serverName || '',
    movie.episodeIndex ?? 0,
    movie.lastEpisodeSlug || '',
    movie.totalEpisodes ?? 0,
  ].join('|');
}

export function invalidateEpisodeUpdateCache(slug?: string) {
  if (!slug) {
    updateCache.clear();
    return;
  }
  for (const key of updateCache.keys()) {
    if (key.startsWith(`${slug}|`)) {
      updateCache.delete(key);
    }
  }
}

/**
 * Xác định phim có thuộc diện tự động kiểm tra tập mới khi load Home / Lịch sử hay không:
 * - Bỏ qua phim lẻ (Full, hoặc type === 'single' <= 1 tập, hoặc totalEpisodes === 1 && !isLatestEpisode).
 * - Kiểm tra TẤT CẢ phim bộ / nhiều tập (kể cả đang xem dở 5/10 hay đã xem 10/10):
 *   chỉ cần server có thêm tập mới hơn `totalEpisodes` lúc lưu (vd: 10 -> 11) sẽ gắn dấu NEW!
 */
export function isEligibleForAutoUpdateCheck(movie: Movie): boolean {
  if (!movie?.slug) return false;

  const slugNorm = (movie.lastEpisodeSlug || '').trim().toLowerCase();
  const nameNorm = (movie.lastEpisodeName || '').trim().toLowerCase();
  if (slugNorm === 'full' || slugNorm === 'tap-full' || nameNorm === 'full') {
    return false;
  }

  // Phim lẻ đã hoàn tất (lúc lưu có totalEpisodes === 1 và isLatestEpisode === false)
  if (movie.totalEpisodes === 1 && !movie.isLatestEpisode) {
    return false;
  }

  if (movie.type === 'single' && (!movie.totalEpisodes || movie.totalEpisodes <= 1)) {
    return false;
  }

  return true;
}

/**
 * Kiểm tra tập mới cho danh sách lịch sử phim với kết quả tóm tắt chi tiết.
 * - Mặc định (tự động): kiểm tra phim có `isLatestEpisode === true` + bản ghi cũ chưa có `totalEpisodes`.
 * - Thủ công (`includeUnflaggedFallback: true`): nếu không có phim nào khớp điều kiện tự động,
 *   tự động kiểm tra tối đa 15 phim gần nhất.
 */
export async function checkHistoryNewEpisodesWithSummary(
  movies: Movie[],
  options?: CheckUpdatesOptions
): Promise<CheckUpdatesSummary> {
  if (typeof window === 'undefined' || !Array.isArray(movies) || movies.length === 0) {
    return { updates: {}, checkedCount: 0, newCount: 0, usedFallback: false };
  }

  const eligibleMovies = movies.filter(isEligibleForAutoUpdateCheck).slice(0, 20);
  let targetMovies = eligibleMovies;
  let usedFallback = false;

  if (targetMovies.length === 0 && options?.includeUnflaggedFallback) {
    targetMovies = movies.filter((m) => Boolean(m?.slug)).slice(0, 15);
    usedFallback = targetMovies.length > 0;
  }

  if (targetMovies.length === 0) {
    return { updates: {}, checkedCount: 0, newCount: 0, usedFallback: false };
  }

  const forceRefresh = options?.forceRefresh === true;
  if (forceRefresh) {
    for (const m of targetMovies) {
      invalidateEpisodeUpdateCache(m.slug);
    }
  }

  const now = Date.now();
  const result: Record<string, HistoryEpisodeUpdate> = {};
  const toFetch: Movie[] = [];

  for (const movie of targetMovies) {
    const key = buildCacheKey(movie);
    const cached = !forceRefresh ? updateCache.get(key) : undefined;
    if (cached && cached.expiresAt > now) {
      result[movie.slug] = cached.data;
    } else {
      toFetch.push(movie);
    }
  }

  let fetchedUpdates: Record<string, HistoryEpisodeUpdate> = {};
  if (toFetch.length > 0) {
    const batchKey =
      (forceRefresh ? 'fresh::' : '') +
      toFetch
        .map(buildCacheKey)
        .sort()
        .join(';;');

    let fetchPromise = !forceRefresh ? inFlightBatchMap.get(batchKey) : undefined;
    if (!fetchPromise) {
      fetchPromise = (async () => {
        try {
          const res = await fetch('/api/history/check-updates', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            cache: forceRefresh ? 'no-store' : 'default',
            body: JSON.stringify({
              forceRefresh,
              items: toFetch.map((m) => ({
                slug: m.slug,
                source: m.source || 'phimapi',
                serverIndex: m.serverIndex ?? 0,
                serverName: m.serverName || null,
                episodeIndex: m.episodeIndex ?? 0,
                episodeSlug: m.lastEpisodeSlug || null,
                episodeName: m.lastEpisodeName || null,
                isLatestEpisode: Boolean(m.isLatestEpisode),
                totalEpisodes: m.totalEpisodes ?? 0,
              })),
            }),
          });
          if (!res.ok) return {};
          const data = await res.json();
          const updates: Record<string, HistoryEpisodeUpdate> = data?.updates || {};
          const expiresAt = Date.now() + CLIENT_CACHE_TTL_MS;

          for (const m of toFetch) {
            const itemUpdate = updates[m.slug];
            if (itemUpdate) {
              updateCache.set(buildCacheKey(m), { data: itemUpdate, expiresAt });
            }
          }
          return updates;
        } catch (err) {
          console.warn('[HistoryUpdates] Không thể kiểm tra tập mới:', err);
          return {};
        } finally {
          inFlightBatchMap.delete(batchKey);
        }
      })();

      inFlightBatchMap.set(batchKey, fetchPromise);
    }

    fetchedUpdates = await fetchPromise;
  }

  const mergedUpdates = { ...result, ...fetchedUpdates };
  const newCount = Object.values(mergedUpdates).filter((u) => u?.hasNewEpisode).length;

  return {
    updates: mergedUpdates,
    checkedCount: targetMovies.length,
    newCount,
    usedFallback,
  };
}

/**
 * Wrapper gọn cho các nơi chỉ cần map updates (vd: ContinueWatching).
 */
export async function checkHistoryNewEpisodes(
  movies: Movie[],
  options?: CheckUpdatesOptions
): Promise<Record<string, HistoryEpisodeUpdate>> {
  const { updates } = await checkHistoryNewEpisodesWithSummary(movies, options);
  return updates;
}

/**
 * Gắn cờ `hasNewEpisode` & thông tin tập mới nhất vào danh sách phim lịch sử.
 */
export function applyEpisodeUpdates(
  movies: Movie[],
  updates: Record<string, HistoryEpisodeUpdate>
): Movie[] {
  if (!updates || Object.keys(updates).length === 0) return movies;
  let changed = false;
  const next = movies.map((movie) => {
    const upd = updates[movie.slug];
    if (!upd) return movie;
    if (
      movie.hasNewEpisode === upd.hasNewEpisode &&
      movie.latestEpisodeName === upd.latestEpisodeName &&
      movie.latestEpisodeSlug === upd.latestEpisodeSlug
    ) {
      return movie;
    }
    changed = true;
    return {
      ...movie,
      hasNewEpisode: upd.hasNewEpisode,
      latestEpisodeName: upd.latestEpisodeName,
      latestEpisodeSlug: upd.latestEpisodeSlug,
    };
  });
  return changed ? next : movies;
}
