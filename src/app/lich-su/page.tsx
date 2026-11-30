'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { getHistory, removeFromHistory } from '@/lib/userStore';
import { getUserId, fetchUserHistory, deleteUserHistory } from '@/lib/syncHistory';
import {
  mapWatchHistoryItemToMovie,
  normalizeLocalHistoryMovie,
} from '@/lib/historyMapper';
import {
  applyEpisodeUpdates,
  checkHistoryNewEpisodesWithSummary,
  invalidateEpisodeUpdateCache,
  isEligibleForAutoUpdateCheck,
} from '@/lib/historyUpdates';
import { Movie } from '@/domain/entities/Movie';
import MovieCard from '@/presentation/components/MovieCard';
import { Skeleton } from '@/presentation/components/Skeleton';
import {
  Clock,
  Home,
  Trash2,
  Cloud,
  HardDrive,
  AlertCircle,
  RefreshCw,
  Search,
  Sparkles,
  CheckCircle2,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { motion } from 'framer-motion';

export default function HistoryPage() {
  const [movies, setMovies] = useState<Movie[]>([]);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isCheckingUpdates, setIsCheckingUpdates] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checkNotice, setCheckNotice] = useState<{ text: string; hasNew: boolean } | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [onlyNewEpisodes, setOnlyNewEpisodes] = useState(false);
  const requestIdRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showCheckNotice = useCallback((text: string, hasNew: boolean) => {
    setCheckNotice({ text, hasNew });
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = setTimeout(() => {
      setCheckNotice(null);
    }, 6000);
  }, []);

  const loadHistory = useCallback(
    async (options?: { bypassCache?: boolean; forceCheckUpdates?: boolean }) => {
      const reqId = ++requestIdRef.current;
      const isManualCheck = options?.forceCheckUpdates === true;

      // Đảm bảo mọi cập nhật state diễn ra bất đồng bộ để tránh cascading renders trong useEffect
      await Promise.resolve();
      if (reqId !== requestIdRef.current) return;

      const userId = getUserId();
      setCurrentUserId(userId);
      setError(null);
      if (isManualCheck) {
        setCheckNotice(null);
        setIsCheckingUpdates(true);
      }

      let loadedMovies: Movie[] = [];

      if (userId) {
        const onlineItems = await fetchUserHistory(userId, undefined, {
          bypassCache: options?.bypassCache,
        });
        if (reqId !== requestIdRef.current) return;
        if (Array.isArray(onlineItems)) {
          loadedMovies = onlineItems.map(mapWatchHistoryItemToMovie);
        } else {
          setError('Không thể tải lịch sử từ Supabase Cloud. Vui lòng kiểm tra kết nối mạng và thử lại.');
          setIsLoading(false);
          setIsCheckingUpdates(false);
          return;
        }
      } else {
        const local = getHistory();
        loadedMovies = local.map(normalizeLocalHistoryMovie);
      }

      setMovies(loadedMovies);
      setIsLoading(false);

      // Tự động: kiểm tra phim có isLatestEpisode === true + bản ghi cũ chưa có totalEpisodes.
      // Thủ công (bấm nút "Kiểm tra tập mới"): luôn kiểm tra + bypass cache + hiện kết quả.
      const shouldCheck = isManualCheck
        ? loadedMovies.length > 0
        : loadedMovies.some(isEligibleForAutoUpdateCheck);

      if (shouldCheck) {
        setIsCheckingUpdates(true);
        try {
          const summary = await checkHistoryNewEpisodesWithSummary(loadedMovies, {
            forceRefresh: isManualCheck,
            includeUnflaggedFallback: isManualCheck,
          });
          if (reqId !== requestIdRef.current) return;
          setMovies((prev) => applyEpisodeUpdates(prev, summary.updates));

          if (isManualCheck) {
            if (summary.newCount > 0) {
              showCheckNotice(
                `Đã kiểm tra ${summary.checkedCount} phim — tìm thấy ${summary.newCount} phim có tập mới!`,
                true
              );
            } else {
              showCheckNotice(
                `Đã kiểm tra ${summary.checkedCount} phim — hiện chưa có tập mới hơn.`,
                false
              );
            }
          }
        } finally {
          if (reqId === requestIdRef.current) {
            setIsCheckingUpdates(false);
          }
        }
      } else if (isManualCheck) {
        setIsCheckingUpdates(false);
        showCheckNotice('Chưa có phim nào trong lịch sử để kiểm tra.', false);
      }
    },
    [showCheckNotice]
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadHistory();
    }, 0);
    const handleReload = () => {
      void loadHistory();
    };
    const handleUserSwitch = () => {
      setIsLoading(true);
      setOnlyNewEpisodes(false);
      void loadHistory({ bypassCache: true });
    };
    window.addEventListener('storage', handleReload);
    window.addEventListener('movie-history-changed', handleReload);
    window.addEventListener('movie-user-changed', handleUserSwitch);
    return () => {
      clearTimeout(timer);
      if (noticeTimerRef.current) {
        clearTimeout(noticeTimerRef.current);
      }
      requestIdRef.current += 1;
      window.removeEventListener('storage', handleReload);
      window.removeEventListener('movie-history-changed', handleReload);
      window.removeEventListener('movie-user-changed', handleUserSwitch);
    };
  }, [loadHistory]);

  const handleRemoveSingle = useCallback(
    async (slug: string) => {
      setMovies((prev) => prev.filter((m) => m.slug !== slug));
      const ok = await removeFromHistory(slug);
      if (!ok) {
        setError('Không thể xóa phim khỏi lịch sử Cloud. Vui lòng thử lại.');
        void loadHistory({ bypassCache: true });
      }
    },
    [loadHistory]
  );

  const clearHistory = async () => {
    if (isClearing) return;
    if (!confirm('Bạn có chắc muốn xoá toàn bộ lịch sử xem phim?')) return;

    const userId = getUserId();
    setError(null);

    if (userId) {
      setIsClearing(true);
      const ok = await deleteUserHistory(userId);
      setIsClearing(false);

      if (!ok) {
        setError('Không thể xóa lịch sử trên Supabase Cloud. Vui lòng thử lại.');
        return;
      }
      setMovies([]);
      setOnlyNewEpisodes(false);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('movie-history-changed'));
      }
    } else {
      try {
        localStorage.setItem('user_history', JSON.stringify([]));
        Object.keys(localStorage).forEach((key) => {
          if (key.startsWith('watch-progress-')) {
            localStorage.removeItem(key);
          }
        });
      } catch {}
      invalidateEpisodeUpdateCache();
      setMovies([]);
      setOnlyNewEpisodes(false);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('movie-history-changed'));
      }
    }
  };

  const newEpisodeCount = useMemo(
    () => movies.filter((m) => m.hasNewEpisode).length,
    [movies]
  );

  const filteredMovies = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return movies.filter((m) => {
      if (onlyNewEpisodes && !m.hasNewEpisode) return false;
      if (q && !m.name.toLowerCase().includes(q) && !m.slug.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [movies, searchQuery, onlyNewEpisodes]);

  return (
    <div className="min-h-screen py-20 px-4 sm:px-6 lg:px-8">
      <div className="max-w-[1400px] mx-auto">
        <header className="flex flex-col sm:flex-row items-start sm:items-center justify-between mb-8 border-b border-zinc-800 pb-8 gap-6">
          <div className="flex items-center gap-4">
            <div className="w-12 h-12 rounded-2xl bg-blue-600/20 flex items-center justify-center shrink-0">
              <Clock className="w-6 h-6 text-blue-500" />
            </div>
            <div>
              <div className="flex items-center gap-2.5 flex-wrap">
                <h1 className="text-3xl font-bold text-white">Phim đã xem</h1>
                {!isLoading && movies.length > 0 && (
                  <span className="px-2.5 py-0.5 rounded-full bg-zinc-800 text-zinc-300 text-xs font-semibold">
                    {movies.length} phim
                  </span>
                )}
                {isCheckingUpdates && (
                  <span className="inline-flex items-center gap-1.5 text-xs text-zinc-400">
                    <RefreshCw className="w-3.5 h-3.5 animate-spin text-orange-400" />
                    Đang kiểm tra tập mới...
                  </span>
                )}
              </div>
              {currentUserId ? (
                <div className="flex items-center gap-1.5 text-xs sm:text-sm text-emerald-400 mt-1 font-medium">
                  <Cloud className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span>
                    Đồng bộ Supabase Cloud với ID:{' '}
                    <strong className="font-mono text-white underline">{currentUserId}</strong>{' '}
                    (Không lưu ở máy này)
                  </span>
                </div>
              ) : (
                <div className="flex items-center gap-1.5 text-xs sm:text-sm text-zinc-400 mt-1">
                  <HardDrive className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                  <span>Đang lưu cục bộ trên thiết bị này (Chưa đăng nhập ID)</span>
                </div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 sm:gap-3 flex-wrap">
            {movies.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => void loadHistory({ bypassCache: true, forceCheckUpdates: true })}
                  disabled={isCheckingUpdates || isLoading}
                  className="flex items-center gap-1.5 px-3.5 py-2 bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 hover:text-white rounded-lg transition-colors text-sm disabled:opacity-50 cursor-pointer"
                  title="Làm mới danh sách & kiểm tra tập mới"
                >
                  <RefreshCw className={`w-4 h-4 ${isCheckingUpdates ? 'animate-spin text-orange-400' : ''}`} />
                  <span>{isCheckingUpdates ? 'Đang kiểm tra...' : 'Kiểm tra tập mới'}</span>
                </button>
                <button
                  type="button"
                  onClick={clearHistory}
                  disabled={isClearing}
                  className="flex items-center gap-2 px-3.5 py-2 text-zinc-400 hover:text-red-500 transition-colors text-sm disabled:opacity-50 cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                  {isClearing ? 'Đang xoá...' : 'Xoá tất cả'}
                </button>
              </>
            )}
            <Link
              href="/"
              className="flex items-center gap-2 px-4 py-2 bg-zinc-800 hover:bg-zinc-700 text-white rounded-lg transition-colors text-sm"
            >
              <Home className="w-4 h-4" />
              Về trang chủ
            </Link>
          </div>
        </header>

        {/* Check result notice banner */}
        {checkNotice && (
          <div
            className={`mb-6 px-4 py-3 rounded-xl border flex items-center justify-between gap-3 text-sm ${
              checkNotice.hasNew
                ? 'bg-orange-950/40 border-orange-700/50 text-orange-200'
                : 'bg-zinc-900/90 border-zinc-800 text-zinc-300'
            }`}
          >
            <div className="flex items-center gap-2.5">
              {checkNotice.hasNew ? (
                <Sparkles className="w-4 h-4 text-orange-400 shrink-0" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              )}
              <span>{checkNotice.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setCheckNotice(null)}
              className="text-zinc-400 hover:text-white cursor-pointer"
              aria-label="Đóng thông báo"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Error banner */}
        {error && (
          <div className="mb-6 p-4 rounded-xl bg-red-950/50 border border-red-800/60 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 text-sm text-red-200">
              <AlertCircle className="w-5 h-5 text-red-400 shrink-0" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setIsLoading(true);
                loadHistory({ bypassCache: true });
              }}
              className="px-4 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-semibold transition-colors shrink-0 cursor-pointer"
            >
              Thử lại
            </button>
          </div>
        )}

        {/* Filter & Search bar when history has items */}
        {!isLoading && movies.length > 0 && (
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 mb-8">
            <div className="relative flex-1 max-w-md">
              <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Tìm phim trong lịch sử..."
                className="w-full bg-zinc-900/80 border border-zinc-800 focus:border-zinc-600 rounded-xl pl-10 pr-9 py-2 text-sm text-white placeholder-zinc-500 outline-none transition-colors"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-white cursor-pointer"
                  aria-label="Xóa từ khóa"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            {newEpisodeCount > 0 && (
              <button
                type="button"
                onClick={() => setOnlyNewEpisodes((prev) => !prev)}
                className={`inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold border transition-all cursor-pointer ${
                  onlyNewEpisodes
                    ? 'bg-gradient-to-r from-red-600 to-orange-500 text-white border-orange-400/50 shadow-lg shadow-red-600/20'
                    : 'bg-zinc-900 border-zinc-800 text-orange-300 hover:border-orange-500/50 hover:bg-zinc-800'
                }`}
              >
                <Sparkles className="w-4 h-4" />
                <span>Có tập mới ({newEpisodeCount})</span>
              </button>
            )}
          </div>
        )}

        {isLoading ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4 sm:gap-6">
            {Array.from({ length: 12 }).map((_, i) => (
              <Skeleton key={i} className="w-full aspect-[2/3] rounded-lg" />
            ))}
          </div>
        ) : movies.length > 0 ? (
          filteredMovies.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4 sm:gap-6">
              {filteredMovies.map((movie, i) => (
                <MovieCard
                  key={movie.slug}
                  movie={movie}
                  index={i}
                  preferWatchUrl={true}
                  showWatchMeta={true}
                  onRemove={handleRemoveSingle}
                />
              ))}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-24 text-center">
              <p className="text-zinc-400 text-base mb-4">
                Không tìm thấy phim nào khớp với bộ lọc hiện tại.
              </p>
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setOnlyNewEpisodes(false);
                }}
                className="px-5 py-2 bg-zinc-800 hover:bg-zinc-700 text-white text-sm font-medium rounded-lg transition-colors cursor-pointer"
              >
                Đặt lại bộ lọc
              </button>
            </div>
          )
        ) : (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex flex-col items-center justify-center py-32 text-center"
          >
            <div className="w-20 h-20 rounded-full bg-zinc-900 flex items-center justify-center mb-6">
              <Clock className="w-10 h-10 text-zinc-700" />
            </div>
            <h2 className="text-xl font-semibold text-white mb-2">Chưa có lịch sử</h2>
            <p className="text-zinc-500 max-w-md">
              Bạn chưa xem bất kỳ bộ phim nào. Hãy bắt đầu trải nghiệm ngay!
            </p>
            <Link
              href="/"
              className="mt-8 px-8 py-3 bg-red-600 hover:bg-red-700 text-white font-bold rounded-xl transition-all hover:scale-105"
            >
              Xem phim ngay
            </Link>
          </motion.div>
        )}
      </div>
    </div>
  );
}
