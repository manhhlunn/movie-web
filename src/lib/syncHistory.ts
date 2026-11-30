import { invalidateEpisodeUpdateCache } from '@/lib/historyUpdates';

export interface WatchHistoryItem {
  id?: number | string;
  syncId?: string;
  sync_id?: string;
  userId?: string | null;
  user_id?: string | null;
  slug: string;
  source: string;
  serverIndex: number;
  server_index?: number;
  serverName?: string | null;
  server_name?: string | null;
  episodeIndex: number;
  episode_index?: number;
  episodeSlug?: string | null;
  episode_slug?: string | null;
  episodeName?: string | null;
  episode_name?: string | null;
  isLatestEpisode?: boolean;
  is_latest_episode?: boolean;
  totalEpisodes?: number;
  total_episodes?: number;
  /** Thời điểm đã xem (mili-giây từ API Cloud) */
  position: number;
  /** Tổng thời lượng video (mili-giây từ API Cloud) */
  duration: number;
  movieName?: string | null;
  movie_name?: string | null;
  posterUrl?: string | null;
  poster_url?: string | null;
  thumbUrl?: string | null;
  thumb_url?: string | null;
  createdAt?: string;
  created_at?: string;
  updatedAt?: string;
  updated_at?: string;
}

export interface SyncHistoryParams {
  slug: string;
  source: string;
  serverIndex: number;
  serverName?: string;
  episodeIndex: number;
  episodeSlug?: string;
  episodeName?: string;
  isLatestEpisode?: boolean;
  totalEpisodes?: number;
  /** Vị trí phát hiện tại (giây) từ Web Player */
  position: number;
  /** Tổng thời lượng video (giây) từ Web Player */
  duration?: number;
  movieName?: string;
  posterUrl?: string;
  thumbUrl?: string;
  resetPosition?: boolean;
  updatedAt?: string;
}

const USER_ID_KEY = 'movie_web_user_id';

export function getUserId(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(USER_ID_KEY);
}

export function setUserId(userId: string | null) {
  if (typeof window === 'undefined') return;
  lastSyncedMap.clear();
  userHistoryCache.clear();
  inFlightFetches.clear();
  invalidateEpisodeUpdateCache();
  if (userId && userId.trim()) {
    localStorage.setItem(USER_ID_KEY, userId.trim());
  } else {
    localStorage.removeItem(USER_ID_KEY);
  }
  window.dispatchEvent(new CustomEvent('movie-user-changed', { detail: userId?.trim() || null }));
}

// Memory cache of last synced state per movie to prevent redundant network calls
const lastSyncedMap = new Map<
  string,
  {
    position: number;
    serverIndex: number;
    episodeIndex: number;
    isLatestEpisode: boolean;
    timestamp: number;
  }
>();

// Short-term cache & in-flight deduplication for fetchUserHistory (3s TTL)
const FETCH_CACHE_TTL_MS = 3000;
const userHistoryCache = new Map<
  string,
  { data: WatchHistoryItem[] | WatchHistoryItem | null; timestamp: number }
>();
const inFlightFetches = new Map<string, Promise<WatchHistoryItem[] | WatchHistoryItem | null>>();

export function invalidateUserHistoryCache(userId?: string) {
  if (!userId) {
    userHistoryCache.clear();
    return;
  }
  for (const key of userHistoryCache.keys()) {
    if (key.startsWith(`${userId}:`)) {
      userHistoryCache.delete(key);
    }
  }
}

function toMsPayload(params: SyncHistoryParams) {
  const positionMs = Math.max(0, Math.round((Number(params.position) || 0) * 1000));
  const durationMs = Math.max(0, Math.round((Number(params.duration) || 0) * 1000));
  return {
    slug: params.slug,
    source: params.source || 'phimapi',
    serverIndex: params.serverIndex,
    ...(params.serverName ? { serverName: params.serverName } : {}),
    episodeIndex: params.episodeIndex,
    ...(params.episodeSlug ? { episodeSlug: params.episodeSlug } : {}),
    ...(params.episodeName ? { episodeName: params.episodeName } : {}),
    isLatestEpisode: Boolean(params.isLatestEpisode),
    totalEpisodes: Math.max(0, Math.floor(Number(params.totalEpisodes) || 0)),
    position: positionMs,
    duration: durationMs,
    positionMs,
    durationMs,
    unit: 'ms' as const,
    movieName: params.movieName,
    posterUrl: params.posterUrl,
    thumbUrl: params.thumbUrl,
    ...(params.resetPosition ? { resetPosition: true } : {}),
    ...(params.updatedAt ? { updatedAt: params.updatedAt } : {}),
  };
}

/**
 * Sync watch history to online API (Throttled: at most once every 10 seconds per movie unless forced or episode/server changed)
 */
export async function syncWatchHistory(params: SyncHistoryParams, force = false): Promise<boolean> {
  if (typeof window === 'undefined') return false;

  const userId = getUserId();
  if (!userId) return false;

  const now = Date.now();
  const lastSync = lastSyncedMap.get(params.slug);
  const isLatest = Boolean(params.isLatestEpisode);

  if (!force && lastSync) {
    const elapsed = now - lastSync.timestamp;
    const posDiff = Math.abs(params.position - lastSync.position);
    const sameTrack =
      lastSync.serverIndex === params.serverIndex &&
      lastSync.episodeIndex === params.episodeIndex &&
      lastSync.isLatestEpisode === isLatest;

    // Chỉ throttle nếu cùng server/tập và chưa qua 10s hoặc vị trí thay đổi < 5 giây
    if (sameTrack && (elapsed < 10000 || posDiff < 5)) {
      return false;
    }
  }

  lastSyncedMap.set(params.slug, {
    position: params.position,
    serverIndex: params.serverIndex,
    episodeIndex: params.episodeIndex,
    isLatestEpisode: isLatest,
    timestamp: now,
  });

  if (force) {
    invalidateUserHistoryCache(userId);
  }
  invalidateEpisodeUpdateCache(params.slug);

  try {
    const res = await fetch(`/api/history/user/${encodeURIComponent(userId)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(toMsPayload(params)),
      // Keep alive so request completes even if user closes the tab
      keepalive: true,
    });

    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data?.success) {
        invalidateUserHistoryCache(userId);
        return true;
      }
    }
    return false;
  } catch (err) {
    console.warn('[SyncHistory] Network error syncing watch history:', err);
    return false;
  }
}

/**
 * Batch sync danh sách phim (vd: gộp lịch sử từ bộ nhớ máy lên Supabase Cloud trong 1 request duy nhất)
 */
export async function syncBatchWatchHistory(
  userId: string,
  items: SyncHistoryParams[],
  options?: { skipExisting?: boolean }
): Promise<{ success: boolean; syncedCount: number }> {
  if (typeof window === 'undefined' || !userId || items.length === 0) {
    return { success: false, syncedCount: 0 };
  }

  try {
    const res = await fetch(`/api/history/user/${encodeURIComponent(userId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: items.slice(0, 50).map(toMsPayload),
        skipExisting: options?.skipExisting ?? true,
      }),
    });

    if (!res.ok) {
      return { success: false, syncedCount: 0 };
    }
    const data = await res.json();
    if (!data?.success) {
      return { success: false, syncedCount: 0 };
    }

    invalidateUserHistoryCache(userId);
    invalidateEpisodeUpdateCache();
    window.dispatchEvent(new CustomEvent('movie-history-changed'));
    return {
      success: true,
      syncedCount: Number(data.syncedCount) ?? 0,
    };
  } catch (err) {
    console.warn('[SyncHistory] Error batch syncing watch history:', err);
    return { success: false, syncedCount: 0 };
  }
}

/**
 * Fetch online watch history directly by User ID from /api/history/user/[id]
 * Includes in-flight request deduplication and 3s TTL cache.
 * Trả về `null` khi lỗi mạng / Supabase chưa cấu hình, trả về `[]` khi thành công nhưng chưa có dữ liệu.
 */
export async function fetchUserHistory(
  userId: string,
  slug?: string,
  options?: { bypassCache?: boolean }
): Promise<WatchHistoryItem[] | WatchHistoryItem | null> {
  if (!userId) return null;
  const cacheKey = `${userId}:${slug || '__all__'}`;
  const now = Date.now();

  if (!options?.bypassCache) {
    const cached = userHistoryCache.get(cacheKey);
    if (cached && now - cached.timestamp < FETCH_CACHE_TTL_MS) {
      return cached.data;
    }

    const existingPromise = inFlightFetches.get(cacheKey);
    if (existingPromise) {
      return existingPromise;
    }
  }

  const fetchPromise = (async () => {
    try {
      const url = `/api/history/user/${encodeURIComponent(userId)}${slug ? `?slug=${encodeURIComponent(slug)}` : ''}`;
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) return null;
      const data = await res.json();
      if (data?.success === false) {
        return null;
      }
      const result = slug ? data.item || null : Array.isArray(data.items) ? data.items : [];
      userHistoryCache.set(cacheKey, { data: result, timestamp: Date.now() });
      return result;
    } catch (err) {
      console.warn('[SyncHistory] Error fetching history by user ID:', err);
      return null;
    } finally {
      inFlightFetches.delete(cacheKey);
    }
  })();

  inFlightFetches.set(cacheKey, fetchPromise);
  return fetchPromise;
}

/**
 * Delete watch history directly by User ID from /api/history/user/[id]
 */
export async function deleteUserHistory(userId: string, slug?: string): Promise<boolean> {
  if (!userId) return false;
  // Xóa cache ngay trước khi gọi API để ngăn race condition trả dữ liệu cũ
  invalidateUserHistoryCache(userId);
  if (slug) {
    lastSyncedMap.delete(slug);
    invalidateEpisodeUpdateCache(slug);
  } else {
    lastSyncedMap.clear();
    invalidateEpisodeUpdateCache();
  }

  try {
    const url = `/api/history/user/${encodeURIComponent(userId)}${slug ? `?slug=${encodeURIComponent(slug)}` : ''}`;
    const res = await fetch(url, { method: 'DELETE' });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    if (data?.success === false) return false;
    invalidateUserHistoryCache(userId);
    return true;
  } catch (err) {
    console.warn('[SyncHistory] Error deleting user history:', err);
    return false;
  }
}
