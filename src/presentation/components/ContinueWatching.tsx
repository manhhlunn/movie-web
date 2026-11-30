'use client';

import { useEffect, useState } from 'react';
import { Movie } from '@/domain/entities/Movie';
import { getHistory, removeFromHistory } from '@/lib/userStore';
import { getUserId, fetchUserHistory } from '@/lib/syncHistory';
import {
  buildWatchHref,
  mapWatchHistoryItemToMovie,
  normalizeLocalHistoryMovie,
} from '@/lib/historyMapper';
import { formatEpisodeLabel } from '@/lib/episodeUtils';
import {
  applyEpisodeUpdates,
  checkHistoryNewEpisodes,
  isEligibleForAutoUpdateCheck,
} from '@/lib/historyUpdates';
import Image from 'next/image';
import Link from 'next/link';
import { Play, X, ChevronRight, Sparkles } from 'lucide-react';
import { motion } from 'framer-motion';
import { normalizeImageUrl } from '@/lib/utils';

export default function ContinueWatching() {
  const [history, setHistory] = useState<Movie[]>([]);

  const handleRemove = async (e: React.MouseEvent, slug: string) => {
    e.preventDefault();
    e.stopPropagation();
    const prevSnapshot = history;
    setHistory((prev) => prev.filter((m) => m.slug !== slug));
    const ok = await removeFromHistory(slug);
    if (!ok) {
      setHistory(prevSnapshot);
    }
  };

  useEffect(() => {
    let activeRequestId = 0;

    const refreshHistory = async () => {
      const reqId = ++activeRequestId;
      const userId = getUserId();
      let loaded: Movie[] = [];

      if (userId) {
        const onlineItems = await fetchUserHistory(userId);
        if (reqId !== activeRequestId) return;
        if (Array.isArray(onlineItems)) {
          loaded = onlineItems.map(mapWatchHistoryItemToMovie).slice(0, 12);
        } else {
          // Lỗi kết nối Cloud -> không ghi đè dữ liệu local
          return;
        }
      } else {
        const data = getHistory();
        loaded = data.map(normalizeLocalHistoryMovie).slice(0, 12);
      }

      setHistory(loaded);

      // Kiểm tra tập mới không chặn UI (phim đang dừng ở tập mới nhất + bản ghi cũ chưa có totalEpisodes)
      if (loaded.some(isEligibleForAutoUpdateCheck)) {
        const updates = await checkHistoryNewEpisodes(loaded);
        if (reqId !== activeRequestId) return;
        setHistory((prev) => applyEpisodeUpdates(prev, updates));
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshHistory();
      }
    };

    refreshHistory();
    window.addEventListener('storage', refreshHistory);
    window.addEventListener('movie-history-changed', refreshHistory);
    window.addEventListener('movie-user-changed', refreshHistory);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      activeRequestId++;
      window.removeEventListener('storage', refreshHistory);
      window.removeEventListener('movie-history-changed', refreshHistory);
      window.removeEventListener('movie-user-changed', refreshHistory);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  if (history.length === 0) return null;

  return (
    <section className="relative py-4">
      {/* Header */}
      <div className="flex items-center justify-between px-4 sm:px-6 lg:px-8 mb-4">
        <h2 className="text-xl md:text-2xl font-bold text-white flex items-center">
          <span className="inline-block w-1 h-6 bg-red-600 rounded-full mr-3" />
          Tiếp tục xem
        </h2>
        <Link
          href="/lich-su"
          className="flex items-center gap-1 text-xs sm:text-sm font-medium text-zinc-400 hover:text-white transition-colors"
        >
          <span>Xem tất cả</span>
          <ChevronRight className="w-4 h-4" />
        </Link>
      </div>

      <div className="relative">
        <div
          className="flex gap-4 overflow-x-auto pb-6 pt-2 scrollbar-hide px-4 sm:px-6"
          style={{ scrollbarWidth: 'none', msOverflowStyle: 'none' }}
        >
          {history.map((movie) => {
            const hasProgress = Boolean(
              movie.lastEpisodeSlug || typeof movie.episodeIndex === 'number'
            );
            const href = buildWatchHref(movie);
            const episodeDisplay = formatEpisodeLabel(
              movie.lastEpisodeName || movie.lastEpisodeSlug,
              movie.episodeIndex
            );

            const hasPlayPosition = Boolean(movie.lastTime && movie.lastTime > 0);
            const percent =
              hasPlayPosition && movie.lastDuration && movie.lastDuration > 0
                ? Math.min(100, Math.max(3, Math.round((movie.lastTime! / movie.lastDuration!) * 100)))
                : hasPlayPosition
                  ? 25
                  : 0;

            return (
              <motion.div
                key={movie.slug}
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                className="flex-none w-64 md:w-80 group relative"
              >
                {/* Quick remove button - luôn hiện rõ trên mobile, hiện khi hover trên desktop */}
                <button
                  type="button"
                  onClick={(e) => handleRemove(e, movie.slug)}
                  className="absolute top-2 right-2 w-7 h-7 bg-black/75 hover:bg-red-600 text-zinc-200 hover:text-white rounded-full flex items-center justify-center opacity-90 sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 transition-all z-20 shadow-lg cursor-pointer"
                  title="Xóa khỏi danh sách xem tiếp"
                  aria-label={`Xóa ${movie.name} khỏi danh sách xem tiếp`}
                >
                  <X className="w-4 h-4" />
                </button>

                <Link href={href} prefetch={false} className="block relative">
                  <div className="relative aspect-video rounded-xl overflow-hidden border border-white/5 shadow-lg">
                    <Image
                      src={normalizeImageUrl(movie.thumbUrl || movie.posterUrl)}
                      alt={movie.name}
                      fill
                      unoptimized
                      sizes="(max-width: 768px) 256px, 320px"
                      quality={75}
                      className="object-cover transition-transform duration-500 group-hover:scale-110"
                    />
                    <div className="absolute inset-0 bg-black/40 group-hover:bg-black/20 transition-colors flex items-center justify-center">
                      <div className="w-12 h-12 bg-red-600 rounded-full flex items-center justify-center transform scale-0 group-hover:scale-100 transition-transform shadow-xl">
                        <Play className="w-6 h-6 text-white fill-white ml-1" />
                      </div>
                    </div>

                    {/* Dấu NEW khi phim đã có tập mới hơn */}
                    {movie.hasNewEpisode && (
                      <div
                        className="absolute top-2 left-2 z-10 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-gradient-to-r from-red-600 to-orange-500 text-[10px] font-black text-white uppercase tracking-wider shadow-lg shadow-red-600/50 ring-1 ring-white/25"
                        title={
                          movie.latestEpisodeName
                            ? `Có tập mới: ${movie.latestEpisodeName}`
                            : 'Có tập mới'
                        }
                      >
                        <span className="relative flex h-1.5 w-1.5">
                          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-white opacity-75" />
                          <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-white" />
                        </span>
                        <span>NEW</span>
                      </div>
                    )}

                    {/* Progress Bar (only if has progress > 0) */}
                    {hasProgress && percent > 0 && (
                      <div className="absolute bottom-0 left-0 right-0 h-1 bg-white/20">
                        <div
                          className="h-full bg-red-600 transition-all duration-300"
                          style={{ width: `${percent}%` }}
                        />
                      </div>
                    )}
                  </div>

                  <div className="mt-3 space-y-1 px-1">
                    <h3 className="text-white font-bold text-sm md:text-base truncate group-hover:text-red-500 transition-colors">
                      {movie.name}
                    </h3>
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-zinc-500 text-xs font-medium uppercase tracking-wider truncate">
                        {hasProgress
                          ? percent > 0
                            ? `Tiếp tục: ${episodeDisplay} (${percent}%)`
                            : `Tiếp tục: ${episodeDisplay}`
                          : 'Xem ngay'}
                      </p>
                      {movie.hasNewEpisode && movie.latestEpisodeName && (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-orange-400 shrink-0">
                          <Sparkles className="w-3 h-3" />
                          {movie.latestEpisodeName}
                        </span>
                      )}
                    </div>
                  </div>
                </Link>
              </motion.div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
