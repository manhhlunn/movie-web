'use client';

import { useState, memo } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { Play, Clock, Film, Star, X, Sparkles } from 'lucide-react';
import { Movie } from '@/domain/entities/Movie';
import { cn, normalizeImageUrl } from '@/lib/utils';
import {
  buildWatchHref,
  formatRelativeWatchTime,
  formatWatchDuration,
} from '@/lib/historyMapper';

interface MovieCardProps {
  movie: Movie;
  index?: number;
  className?: string;
  source?: 'ophim' | 'phimapi' | 'nguonc' | 'vsmov';
  preferWatchUrl?: boolean;
  onRemove?: (slug: string) => void;
  showWatchMeta?: boolean;
}

const MovieCard = memo(
  ({
    movie,
    className,
    source: propsSource,
    preferWatchUrl,
    onRemove,
    showWatchMeta,
  }: MovieCardProps) => {
    const initialSrc = normalizeImageUrl(movie.posterUrl || movie.thumbUrl);
    const [imgSrc, setImgSrc] = useState(initialSrc);
    const [prevInitial, setPrevInitial] = useState(initialSrc);

    // Sync state cleanly if movie prop changes without triggering useEffect churn
    if (prevInitial !== initialSrc) {
      setPrevInitial(initialSrc);
      setImgSrc(initialSrc);
    }

    const effectiveSource = movie.source || propsSource;
    const hasProgress = Boolean(
      movie.lastEpisodeSlug || typeof movie.episodeIndex === 'number'
    );

    const detailParams = new URLSearchParams();
    if (effectiveSource) detailParams.set('source', effectiveSource);
    const detailQuery = detailParams.toString() ? `?${detailParams.toString()}` : '';

    const href =
      preferWatchUrl && hasProgress
        ? buildWatchHref(movie, effectiveSource)
        : `/phim/${movie.slug}${detailQuery}`;

    const percent =
      movie.lastTime && movie.lastDuration && movie.lastDuration > 0
        ? Math.min(100, Math.max(3, Math.round((movie.lastTime / movie.lastDuration) * 100)))
        : 0;

    const relativeWatched = showWatchMeta ? formatRelativeWatchTime(movie.watchedAt) : '';

    const handleImageError = () => {
      const fallback = normalizeImageUrl(movie.thumbUrl);
      if (imgSrc !== fallback && fallback !== '/placeholder-poster.svg') {
        setImgSrc(fallback);
        return;
      }
      if (imgSrc !== '/placeholder-poster.svg') {
        setImgSrc('/placeholder-poster.svg');
      }
    };

    const handleRemoveClick = (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      onRemove?.(movie.slug);
    };

    return (
      <div
        className={cn(
          'group relative flex-shrink-0 cursor-pointer rounded-lg overflow-hidden bg-zinc-900',
          'transition-transform duration-300 hover:scale-105 hover:z-30 hover:shadow-2xl hover:shadow-black/70',
          className || 'w-full'
        )}
      >
        {/* Nút xóa từng phim - đặt ngoài Link để giữ HTML5 hợp lệ */}
        {onRemove && (
          <button
            type="button"
            onClick={handleRemoveClick}
            className="absolute top-1.5 right-1.5 w-7 h-7 bg-black/75 hover:bg-red-600 text-zinc-200 hover:text-white rounded-full flex items-center justify-center opacity-90 sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 transition-all z-40 shadow-lg cursor-pointer"
            title="Xóa khỏi lịch sử"
            aria-label={`Xóa ${movie.name} khỏi lịch sử`}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}

        <Link href={href} prefetch={false} className="block">
          <div className="relative w-full aspect-[2/3] overflow-hidden bg-zinc-800">
            <Image
              src={imgSrc}
              alt={movie.name}
              fill
              unoptimized
              sizes="(max-width: 640px) 170px, (max-width: 1024px) 230px, 260px"
              quality={75}
              referrerPolicy="no-referrer"
              className="object-cover transition-transform duration-500 group-hover:scale-110"
              onError={handleImageError}
            />

            {/* Top-left badges: NEW (khi có tập mới) + Quality */}
            {(movie.hasNewEpisode || movie.quality) && (
              <div className="absolute top-1.5 left-1.5 z-20 flex flex-wrap items-center gap-1 max-w-[75%]">
                {movie.hasNewEpisode && (
                  <span
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-gradient-to-r from-red-600 to-orange-500 text-[9px] font-black text-white rounded-[4px] uppercase tracking-wider shadow-lg shadow-red-600/50 ring-1 ring-white/25"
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
                    NEW
                  </span>
                )}
                {movie.quality && (
                  <span className="px-1.5 py-0.5 bg-red-600/90 text-[9px] font-black text-white rounded-[3px] uppercase tracking-wider shadow">
                    {movie.quality}
                  </span>
                )}
              </div>
            )}

            {/* Episode badge (dịch sang trái khi có nút xóa để không bị đè trên mobile) */}
            {movie.episodeCurrent && (
              <div
                className={cn(
                  'absolute top-1.5 z-10 transition-all',
                  onRemove ? 'right-9 sm:right-1.5 sm:group-hover:right-9' : 'right-1.5'
                )}
              >
                <span className="px-1.5 py-0.5 bg-black/85 border border-white/10 text-[10px] font-bold text-white rounded-[4px] shadow max-w-[80px] truncate block">
                  {movie.episodeCurrent}
                </span>
              </div>
            )}

            {/* Always-visible title with blur backdrop */}
            <div className="absolute inset-x-0 bottom-0 h-2/5 bg-gradient-to-t from-black via-black/80 to-transparent z-10" />
            <div className="absolute inset-x-0 bottom-0 px-2.5 pb-2.5 z-20 transition-opacity duration-300 group-hover:opacity-0">
              {movie.hasNewEpisode && movie.latestEpisodeName && (
                <div className="mb-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-orange-500/20 border border-orange-400/40 text-[10px] font-semibold text-orange-300">
                  <Sparkles className="w-2.5 h-2.5 shrink-0" />
                  <span className="truncate">Mới: {movie.latestEpisodeName}</span>
                </div>
              )}
              <h3 className="text-[13px] sm:text-[15px] font-bold text-white leading-snug line-clamp-2">
                {movie.name}
              </h3>
              {showWatchMeta && relativeWatched && (
                <p className="text-[10px] text-zinc-400 mt-0.5 truncate">{relativeWatched}</p>
              )}
            </div>

            {/* Progress bar if movie has progress */}
            {percent > 0 && (
              <div className="absolute bottom-0 left-0 right-0 h-1 bg-white/20 z-20">
                <div className="h-full bg-red-600" style={{ width: `${percent}%` }} />
              </div>
            )}

            {/* Hover info overlay — Pure CSS group-hover for maximum performance */}
            <div
              className={cn(
                'absolute inset-0 z-30 flex flex-col justify-end p-2.5',
                'bg-gradient-to-t from-black/95 via-black/70 to-black/30',
                'transition-opacity duration-300 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 pointer-events-none group-hover:pointer-events-auto'
              )}
            >
              {/* Play button */}
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                <div className="w-12 h-12 rounded-full bg-red-600 flex items-center justify-center shadow-xl shadow-red-600/50 scale-90 group-hover:scale-100 transition-transform duration-200">
                  <Play className="w-5 h-5 text-white fill-white ml-0.5" />
                </div>
              </div>

              {/* Metadata chips */}
              <div className="space-y-1.5 mt-auto">
                <h3
                  aria-hidden="true"
                  className="text-[13px] font-bold text-white leading-snug line-clamp-2"
                >
                  {movie.name}
                </h3>
                <div className="flex flex-wrap gap-1">
                  {movie.imdbRating > 0 && (
                    <span className="px-1.5 py-0.5 bg-yellow-500 text-[9px] font-black text-black rounded flex items-center gap-0.5">
                      <Star className="w-2 h-2 fill-current" />
                      {movie.imdbRating}
                    </span>
                  )}
                  {movie.quality && (
                    <span className="px-1.5 py-0.5 bg-red-600 text-[9px] font-black text-white rounded uppercase tracking-wide">
                      {movie.quality}
                    </span>
                  )}
                  {movie.lang && (
                    <span className="px-1.5 py-0.5 bg-white/15 text-[9px] font-semibold text-white rounded">
                      {movie.lang}
                    </span>
                  )}
                  {movie.year > 0 && (
                    <span className="px-1.5 py-0.5 bg-white/10 text-[9px] text-zinc-300 rounded">
                      {movie.year}
                    </span>
                  )}
                </div>
                <div className="flex flex-col gap-0.5">
                  {movie.hasNewEpisode && (
                    <span className="flex items-center gap-1 text-[10px] text-orange-400 font-semibold">
                      <Sparkles className="w-2.5 h-2.5 shrink-0" />
                      {movie.latestEpisodeName
                        ? `Có tập mới: ${movie.latestEpisodeName}`
                        : 'Đã có tập mới'}
                    </span>
                  )}
                  {showWatchMeta && movie.lastTime && movie.lastTime > 0 ? (
                    <span className="flex items-center gap-1 text-[10px] text-zinc-300">
                      <Clock className="w-2.5 h-2.5 shrink-0" />
                      {movie.lastDuration && movie.lastDuration > 0
                        ? `${formatWatchDuration(movie.lastTime)} / ${formatWatchDuration(movie.lastDuration)} (${percent}%)`
                        : formatWatchDuration(movie.lastTime)}
                    </span>
                  ) : (
                    movie.time && (
                      <span className="flex items-center gap-1 text-[10px] text-zinc-300">
                        <Clock className="w-2.5 h-2.5 shrink-0" />
                        {movie.time}
                      </span>
                    )
                  )}
                  {movie.episodeCurrent && (
                    <span className="flex items-center gap-1 text-[10px] text-emerald-400 font-medium">
                      <Film className="w-2.5 h-2.5 shrink-0" />
                      {movie.episodeCurrent}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>
        </Link>
      </div>
    );
  }
);

MovieCard.displayName = 'MovieCard';
export default MovieCard;
