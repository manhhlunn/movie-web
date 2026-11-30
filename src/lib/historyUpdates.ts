import { Movie } from '@/domain/entities/Movie';
import type { HistoryEpisodeUpdate } from '@/app/api/history/check-updates/route';

export type { HistoryEpisodeUpdate };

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
 * Kiểm tra tập mới cho danh sách lịch sử phim:
 * CHỈ truy vấn những phim có `isLatestEpisode === true`.
 * Sử dụng cache 5 phút + gộp request trùng (deduplication) để tối ưu hiệu năng.
 */
export async function checkHistoryNewEpisodes(
  movies: Movie[]
): Promise<Record<string, HistoryEpisodeUpdate>> {
  if (typeof window === 'undefined' || !Array.isArray(movies) || movies.length === 0) {
    return {};
  }

  const latestMovies = movies.filter((m) => m.isLatestEpisode === true).slice(0, 20);
  if (latestMovies.length === 0) {
    return {};
  }

  const now = Date.now();
  const result: Record<string, HistoryEpisodeUpdate> = {};
  const toFetch: Movie[] = [];

  for (const movie of latestMovies) {
    const key = buildCacheKey(movie);
    const cached = updateCache.get(key);
    if (cached && cached.expiresAt > now) {
      result[movie.slug] = cached.data;
    } else {
      toFetch.push(movie);
    }
  }

  if (toFetch.length === 0) {
    return result;
  }

  const batchKey = toFetch
    .map(buildCacheKey)
    .sort()
    .join(';;');

  let fetchPromise = inFlightBatchMap.get(batchKey);
  if (!fetchPromise) {
    fetchPromise = (async () => {
      try {
        const res = await fetch('/api/history/check-updates', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: toFetch.map((m) => ({
              slug: m.slug,
              source: m.source || 'phimapi',
              serverIndex: m.serverIndex ?? 0,
              serverName: m.serverName || null,
              episodeIndex: m.episodeIndex ?? 0,
              episodeSlug: m.lastEpisodeSlug || null,
              episodeName: m.lastEpisodeName || null,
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

  const fetchedUpdates = await fetchPromise;
  return { ...result, ...fetchedUpdates };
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
