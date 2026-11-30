import { Movie } from "@/domain/entities/Movie";
import { normalizeImageUrl } from "@/lib/utils";
import { computeWatchedEpisodeMeta, formatEpisodeLabel } from "@/lib/episodeUtils";
import { invalidateEpisodeUpdateCache } from "@/lib/historyUpdates";
import {
  syncWatchHistory,
  syncBatchWatchHistory,
  getUserId,
  deleteUserHistory,
  type SyncHistoryParams,
} from "@/lib/syncHistory";

const FAVORITES_KEY = "user_favorites";
const HISTORY_KEY = "user_history";
const MAX_HISTORY = 50;

const cleanupSuppressionMap = new Map<string, number>();

export function suppressNextHistoryCleanupSave(slug: string) {
  if (!slug) return;
  cleanupSuppressionMap.set(slug, Date.now());
}

export function isHistoryCleanupSaveSuppressed(slug?: string): boolean {
  if (!slug) return false;
  const ts = cleanupSuppressionMap.get(slug);
  if (!ts) return false;
  return Date.now() - ts < 5000;
}

export function clearHistoryCleanupSaveSuppression(slug?: string) {
  if (!slug) return;
  cleanupSuppressionMap.delete(slug);
}

export const getFavorites = (): Movie[] => {
  if (typeof window === "undefined") return [];
  try {
    const stored = localStorage.getItem(FAVORITES_KEY);
    return stored ? JSON.parse(stored) : [];
  } catch (e) {
    console.warn('[userStore] Failed to read favorites from localStorage:', e);
    return [];
  }
};

export const toggleFavorite = (movie: Movie): boolean => {
  const favorites = getFavorites();
  const index = favorites.findIndex((m) => m.slug === movie.slug);
  let isAdded = false;

  if (index > -1) {
    favorites.splice(index, 1);
    isAdded = false;
  } else {
    const { id, name, slug, posterUrl, thumbUrl, quality, year, lang, episodeCurrent } = movie;
    favorites.unshift({
      id,
      name,
      movieName: name,
      slug,
      posterUrl: posterUrl || thumbUrl,
      thumbUrl,
      quality,
      year,
      lang,
      episodeCurrent,
    } as Movie);
    isAdded = true;
  }

  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(favorites));
  } catch (e) {
    console.warn('[userStore] Failed to save favorites to localStorage:', e);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('movie-favorites-changed'));
  }
  return isAdded;
};

export const isFavorite = (slug: string): boolean => {
  const favorites = getFavorites();
  return favorites.some((m) => m.slug === slug);
};

/**
 * Đọc danh sách lịch sử cục bộ thô trong localStorage (bỏ qua trạng thái userId).
 * Chỉ dùng cho tính năng gộp (migrate) lịch sử từ máy lên Cloud.
 */
export const getLocalHistoryRaw = (): Movie[] => {
  if (typeof window === "undefined") return [];
  try {
    const stored = localStorage.getItem(HISTORY_KEY);
    const parsed = stored ? JSON.parse(stored) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    console.warn('[userStore] Failed to read local history:', e);
    return [];
  }
};

export const clearLocalHistoryOnly = () => {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify([]));
    Object.keys(localStorage).forEach((key) => {
      if (key.startsWith('watch-progress-')) {
        localStorage.removeItem(key);
      }
    });
  } catch {}
};

/**
 * Đồng bộ toàn bộ lịch sử cục bộ hiện có trên máy lên Supabase Cloud cho `userId`.
 */
export async function migrateLocalHistoryToCloud(
  userId: string,
  clearLocalAfter = false
): Promise<{ success: boolean; syncedCount: number }> {
  const localMovies = getLocalHistoryRaw();
  if (!userId || localMovies.length === 0) {
    return { success: true, syncedCount: 0 };
  }

  const payloads: SyncHistoryParams[] = localMovies
    .filter((m) => Boolean(m?.slug))
    .map((m) => ({
      slug: m.slug,
      source: m.source || 'phimapi',
      serverIndex: typeof m.serverIndex === 'number' ? m.serverIndex : 0,
      serverName: m.serverName,
      episodeIndex: typeof m.episodeIndex === 'number' ? m.episodeIndex : 0,
      episodeSlug: m.lastEpisodeSlug,
      episodeName: m.lastEpisodeName,
      isLatestEpisode: Boolean(m.isLatestEpisode),
      totalEpisodes: m.totalEpisodes ?? 0,
      position: typeof m.lastTime === 'number' && m.lastTime > 0 ? m.lastTime : 0,
      duration: typeof m.lastDuration === 'number' && m.lastDuration > 0 ? m.lastDuration : 0,
      movieName: m.name || m.movieName || m.slug,
      posterUrl: normalizeImageUrl(m.posterUrl || m.thumbUrl),
      thumbUrl: normalizeImageUrl(m.thumbUrl || m.posterUrl),
      updatedAt: m.watchedAt,
    }));

  const result = await syncBatchWatchHistory(userId, payloads);
  if (result.success && clearLocalAfter) {
    clearLocalHistoryOnly();
  }
  return result;
}

export const getHistory = (): Movie[] => {
  if (typeof window === "undefined") return [];
  const userId = getUserId();
  // Nếu có ID người dùng: KHÔNG dùng lịch sử cục bộ
  if (userId) {
    return [];
  }
  return getLocalHistoryRaw();
};

export interface AddToHistoryOptions {
  allowZeroPosition?: boolean;
  resetPosition?: boolean;
  isLatestEpisode?: boolean;
  totalEpisodes?: number;
  serverName?: string;
  episodeName?: string;
}

export const addToHistory = (
  movie: Movie,
  lastEpisodeSlug?: string,
  lastTime?: number,
  lastDuration?: number,
  serverIndex?: number,
  episodeIndex?: number,
  force = false,
  options?: AddToHistoryOptions
) => {
  const userId = getUserId();
  const movieName = movie.name || movie.movieName || '';
  const rawPoster = movie.posterUrl || movie.thumbUrl || '';
  const rawThumb = movie.thumbUrl || movie.posterUrl || '';
  const posterUrl = normalizeImageUrl(rawPoster);
  const thumbUrl = normalizeImageUrl(rawThumb);

  const safeServerIndex = serverIndex ?? movie.serverIndex ?? 0;
  const safeEpisodeIndex = episodeIndex ?? movie.episodeIndex ?? 0;

  // Tự động xác định có phải tập mới nhất, tổng số tập, tên tập và tên server từ chi tiết phim
  const hasServers = Array.isArray(movie.servers) && movie.servers.length > 0;
  const computedMeta = hasServers
    ? computeWatchedEpisodeMeta(movie, safeServerIndex, safeEpisodeIndex, lastEpisodeSlug)
    : null;

  const effectiveEpisodeSlug =
    lastEpisodeSlug || computedMeta?.episodeSlug || movie.lastEpisodeSlug;
  const effectiveEpisodeName =
    options?.episodeName || computedMeta?.episodeName || movie.lastEpisodeName || undefined;
  const effectiveServerName =
    options?.serverName || computedMeta?.serverName || movie.serverName || undefined;
  const effectiveIsLatestEpisode =
    options?.isLatestEpisode !== undefined
      ? options.isLatestEpisode
      : computedMeta !== null
        ? computedMeta.isLatestEpisode
        : Boolean(movie.isLatestEpisode);
  const effectiveTotalEpisodes =
    options?.totalEpisodes !== undefined
      ? options.totalEpisodes
      : computedMeta !== null
        ? computedMeta.totalEpisodes
        : movie.totalEpisodes ?? 0;

  // ─── NẾU CÓ NHẬP ID: CHỈ LƯU VÀO SUPABASE, KHÔNG LƯU Ở LOCAL CỦA MÁY NỮA ───
  if (userId) {
    const allowZero = options?.allowZeroPosition === true;
    // KHÔNG BAO GIỜ ghi đè tiến độ về 0 khi mở trang hoặc chưa có thời gian xem thực tế (trừ khi chủ động lưu 0 như Iframe / đổi server)
    if (lastTime === undefined || (!allowZero && lastTime <= 0) || (allowZero && lastTime < 0)) {
      return;
    }

    syncWatchHistory(
      {
        slug: movie.slug,
        source: movie.source || 'phimapi',
        serverIndex: safeServerIndex,
        serverName: effectiveServerName,
        episodeIndex: safeEpisodeIndex,
        episodeSlug: effectiveEpisodeSlug,
        episodeName: effectiveEpisodeName,
        isLatestEpisode: effectiveIsLatestEpisode,
        totalEpisodes: effectiveTotalEpisodes,
        position: lastTime,
        duration: lastDuration ?? movie.lastDuration ?? 0,
        movieName,
        posterUrl,
        thumbUrl,
        resetPosition: options?.resetPosition,
      },
      force
    ).then((synced) => {
      if (synced && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('movie-history-changed'));
      }
    });
    return;
  }

  // ─── NẾU KHÔNG NHẬP ID: LƯU VÀO LOCALSTORAGE BÌNH THƯỜNG ───
  const history = getHistory();
  const index = history.findIndex((m) => m.slug === movie.slug);
  const nowIso = new Date().toISOString();
  const episodeLabel =
    formatEpisodeLabel(effectiveEpisodeName || effectiveEpisodeSlug, safeEpisodeIndex) ||
    movie.episodeCurrent;

  let movieToStore: Movie;
  if (index > -1) {
    const existing = history[index];
    movieToStore = {
      ...existing,
      name: movieName || existing.name,
      movieName: movieName || existing.movieName,
      posterUrl: posterUrl || existing.posterUrl,
      thumbUrl: thumbUrl || existing.thumbUrl || posterUrl,
      source: movie.source || existing.source,
      episodeCurrent: episodeLabel || existing.episodeCurrent,
      serverIndex: safeServerIndex,
      serverName: effectiveServerName ?? existing.serverName,
      episodeIndex: safeEpisodeIndex,
      lastEpisodeSlug: effectiveEpisodeSlug || existing.lastEpisodeSlug,
      lastEpisodeName: effectiveEpisodeName ?? existing.lastEpisodeName,
      isLatestEpisode: effectiveIsLatestEpisode,
      totalEpisodes: effectiveTotalEpisodes || existing.totalEpisodes || 0,
      watchedAt: nowIso,
      hasNewEpisode: false,
      lastTime: options?.resetPosition
        ? 0
        : lastTime !== undefined
          ? lastTime
          : existing.lastTime,
      lastDuration: options?.resetPosition
        ? 0
        : lastDuration !== undefined
          ? lastDuration
          : existing.lastDuration,
    };
    history.splice(index, 1);
  } else {
    const { id, name, slug, quality, year, lang, source, type } = movie;
    movieToStore = {
      id,
      name: movieName || name,
      movieName: movieName || name,
      slug,
      type: type || 'series',
      posterUrl,
      thumbUrl,
      quality,
      year,
      lang,
      episodeCurrent: episodeLabel,
      source,
      serverIndex: safeServerIndex,
      serverName: effectiveServerName,
      episodeIndex: safeEpisodeIndex,
      lastEpisodeSlug: effectiveEpisodeSlug,
      lastEpisodeName: effectiveEpisodeName,
      isLatestEpisode: effectiveIsLatestEpisode,
      totalEpisodes: effectiveTotalEpisodes,
      watchedAt: nowIso,
      hasNewEpisode: false,
      lastTime,
      lastDuration,
    } as Movie;
  }

  history.unshift(movieToStore);

  if (history.length > MAX_HISTORY) {
    history.pop();
  }

  invalidateEpisodeUpdateCache(movie.slug);

  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  } catch (e) {
    console.warn('[userStore] Failed to save history to localStorage:', e);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('movie-history-changed'));
  }
};

export const removeFromHistory = async (slug: string): Promise<boolean> => {
  invalidateEpisodeUpdateCache(slug);

  const userId = getUserId();
  if (userId) {
    // Xóa trực tiếp trên Supabase rồi mới phát sự kiện cập nhật
    const ok = await deleteUserHistory(userId, slug);
    if (ok && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('movie-history-changed'));
    }
    return ok;
  }

  const history = getHistory();
  const filtered = history.filter((m) => m.slug !== slug);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(filtered));
    localStorage.removeItem(`watch-progress-${slug}`);
  } catch (e) {
    console.warn('[userStore] Failed to remove history from localStorage:', e);
    return false;
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('movie-history-changed'));
  }
  return true;
};
