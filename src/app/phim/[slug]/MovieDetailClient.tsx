'use client';

import Image from 'next/image';
import Link from 'next/link';
import { Play, Calendar, CalendarClock, Clock, Star, Film, Users, Heart, Loader2, Sparkles, MessageSquareText, Tv } from 'lucide-react';
import { useMovieDetails, useMoviePeoples, useMovieRecommendations, useMdlReviewLink, useSeriesSchedule, useMovieExtraSources } from '@/presentation/hooks/useMovies';
import { Movie, ServerData } from '@/domain/entities/Movie';
import EpisodeList from '@/presentation/components/EpisodeList';
import MovieCard from '@/presentation/components/MovieCard';
import { Skeleton } from '@/presentation/components/Skeleton';
import { cn, sanitizeHtml } from '@/lib/utils';
import { useState, useEffect, useMemo } from 'react';
import { toggleFavorite, isFavorite, getHistory } from '@/lib/userStore';
import { getUserId, fetchUserHistory } from '@/lib/syncHistory';
import { formatEpisodeLabel, getEpisodeSlugFromDetail } from '@/lib/episodeUtils';
import { cloudMsToSeconds } from '@/lib/historyMapper';

import { useSearchParams } from 'next/navigation';

function getYouTubeEmbedId(url: string): string | null {
  if (!url) return null;
  const match = url.match(/(?:v=|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  return match?.[1] ?? null;
}

function formatScheduleDateVi(isoDate?: string | null): string | null {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const [y, m, d] = isoDate.split('-');
  return `${d}/${m}/${y}`;
}

function formatEpisodeBadge(episodeCurrent?: string, maxEpisodes?: number | null): string | null {
  const cur = episodeCurrent?.trim() || '';
  if (!cur && !maxEpisodes) return null;
  if (!maxEpisodes || maxEpisodes <= 0) return cur || null;
  if (!cur) return `${maxEpisodes} tập`;

  // Already contains "/total" (e.g. "Hoàn Tất (16/16)" or "Tập 10/16")
  if (cur.includes('/')) return cur;
  if (/full/i.test(cur)) return cur;

  return `${cur} / ${maxEpisodes}`;
}

function getScheduleSourceLabel(source?: 'mdl' | 'tmdb' | 'provider'): string | null {
  if (source === 'mdl') return 'MyDramaList';
  if (source === 'tmdb') return 'TMDB';
  if (source === 'provider') return 'Nguồn phim';
  return null;
}

export default function MovieDetailClient({
  slug,
  initialMovie,
  sourceParam: propSource,
}: {
  slug: string;
  initialMovie?: Movie | null;
  sourceParam?: 'ophim' | 'phimapi' | 'nguonc' | 'vsmov';
}) {
  const searchParams = useSearchParams();
  const sourceParam = (searchParams.get('source') as 'ophim' | 'phimapi' | 'nguonc' | 'vsmov') || propSource || initialMovie?.source || 'phimapi';

  const { data: movie, isLoading, isError } = useMovieDetails(slug, sourceParam, { initialData: initialMovie });
  const { data: peoples } = useMoviePeoples(slug, movie?.tmdb, {
    originName: movie?.originName,
    name: movie?.name,
    actors: movie?.actors,
    year: movie?.year,
    type: movie?.type,
  });
  const { data: recommendations } = useMovieRecommendations(slug, {
    source: movie?.source || sourceParam,
    name: movie?.name,
    originName: movie?.originName,
    tmdbId: movie?.tmdb?.id,
    tmdbType: movie?.tmdb?.type,
    year: movie?.year,
    type: movie?.type,
    enabled: !!movie,
  });
  const { data: mdlData } = useMdlReviewLink(movie);
  const { data: scheduleData } = useSeriesSchedule(movie);
  const { data: extraSources, isLoading: isExtraLoading } = useMovieExtraSources(movie, sourceParam);
  const [watchProgress, setWatchProgress] = useState<{
    episodeSlug: string;
    episodeLabel: string;
    time: number;
    serverIndex?: number;
    episodeIndex?: number;
  } | null>(null);
  const [isBookmarked, setIsBookmarked] = useState(false);
  const [loadingActorId, setLoadingActorId] = useState<number | string | null>(null);

  // Tự động reset spinner khi người dùng Back lại trang (popstate / pageshow bfcache)
  useEffect(() => {
    const handleReset = () => setLoadingActorId(null);
    window.addEventListener('pageshow', handleReset);
    window.addEventListener('popstate', handleReset);
    return () => {
      window.removeEventListener('pageshow', handleReset);
      window.removeEventListener('popstate', handleReset);
    };
  }, []);

  const combinedServers = useMemo<ServerData[]>(() => {
    const baseServers = movie?.servers ? [...movie.servers] : [];
    const merged = [...baseServers];
    if (extraSources) {
      extraSources.forEach((extra) => {
        if (merged.some((existing) => existing.serverName === extra.serverName)) return;
        merged.push(extra);
      });
    }
    return merged;
  }, [movie?.servers, extraSources]);

  useEffect(() => {
    let isCancelled = false;

    const loadUserStates = async () => {
      // Luôn cập nhật trạng thái Yêu thích bất kể đang đăng nhập User ID hay không
      setIsBookmarked(isFavorite(slug));

      const activeUserId = getUserId();
      if (activeUserId) {
        const item: any = await fetchUserHistory(activeUserId, slug);
        if (isCancelled) return;
        if (item) {
          const sIdx = item.serverIndex ?? item.server_index ?? 0;
          const sName = item.serverName ?? item.server_name ?? null;
          const epIdx = item.episodeIndex ?? item.episode_index ?? 0;
          const savedEpSlug = item.episodeSlug || item.episode_slug;
          const savedEpName = item.episodeName || item.episode_name;
          const targetSlug =
            savedEpSlug || getEpisodeSlugFromDetail(movie, sIdx, epIdx, sName);
          const sec = cloudMsToSeconds(item.position);
          if (targetSlug) {
            setWatchProgress({
              episodeSlug: targetSlug,
              episodeLabel: formatEpisodeLabel(savedEpName || targetSlug, epIdx),
              time: sec,
              serverIndex: sIdx,
              episodeIndex: epIdx,
            });
            return;
          }
        }
        setWatchProgress(null);
      } else {
        let resolved: {
          episodeSlug: string;
          episodeLabel: string;
          time: number;
          serverIndex?: number;
          episodeIndex?: number;
        } | null = null;

        const saved = localStorage.getItem(`watch-progress-${slug}`);
        if (saved) {
          try {
            const parsed = JSON.parse(saved);
            if (parsed?.episodeSlug) {
              let sIdx = typeof parsed.serverIndex === 'number' ? parsed.serverIndex : undefined;
              let epIdx = typeof parsed.episodeIndex === 'number' ? parsed.episodeIndex : undefined;
              let epName = parsed.episodeName as string | undefined;
              if (sIdx === undefined || epIdx === undefined) {
                const history = getHistory();
                const found = history.find((m) => m.slug === slug);
                if (found) {
                  if (sIdx === undefined && typeof found.serverIndex === 'number') {
                    sIdx = found.serverIndex;
                  }
                  if (epIdx === undefined && typeof found.episodeIndex === 'number') {
                    epIdx = found.episodeIndex;
                  }
                  if (!epName && found.lastEpisodeName) {
                    epName = found.lastEpisodeName;
                  }
                }
              }
              resolved = {
                episodeSlug: parsed.episodeSlug,
                episodeLabel: formatEpisodeLabel(epName || parsed.episodeSlug, epIdx),
                time: Number(parsed.time) || 0,
                serverIndex: sIdx,
                episodeIndex: epIdx,
              };
            }
          } catch {}
        }

        if (!resolved) {
          const history = getHistory();
          const found = history.find((m) => m.slug === slug);
          if (found && found.lastEpisodeSlug) {
            resolved = {
              episodeSlug: found.lastEpisodeSlug,
              episodeLabel: formatEpisodeLabel(
                found.lastEpisodeName || found.lastEpisodeSlug,
                found.episodeIndex
              ),
              time: found.lastTime ?? 0,
              serverIndex: found.serverIndex ?? 0,
              episodeIndex: found.episodeIndex,
            };
          }
        }

        if (!isCancelled) {
          setWatchProgress(resolved);
        }
      }
    };

    loadUserStates();

    const handleFavChange = () => setIsBookmarked(isFavorite(slug));
    const handleHistoryOrUserChange = () => {
      loadUserStates();
    };

    window.addEventListener('storage', handleHistoryOrUserChange);
    window.addEventListener('movie-favorites-changed', handleFavChange);
    window.addEventListener('movie-history-changed', handleHistoryOrUserChange);
    window.addEventListener('movie-user-changed', handleHistoryOrUserChange);

    return () => {
      isCancelled = true;
      window.removeEventListener('storage', handleHistoryOrUserChange);
      window.removeEventListener('movie-favorites-changed', handleFavChange);
      window.removeEventListener('movie-history-changed', handleHistoryOrUserChange);
      window.removeEventListener('movie-user-changed', handleHistoryOrUserChange);
    };
  }, [slug, movie]);

  const handleToggleFavorite = () => {
    if (movie) {
      const added = toggleFavorite(movie);
      setIsBookmarked(added);
    }
  };

  if (isLoading) {
    return (
      <div className="min-h-screen">
        <Skeleton className="w-full h-[60vh]" />
        <div className="container -mt-32 relative z-10 flex gap-8">
          <Skeleton className="w-64 aspect-[2/3] rounded-lg shrink-0" />
          <div className="flex-1 space-y-4 pt-10">
            <Skeleton className="w-3/4 h-12" />
            <Skeleton className="w-1/2 h-6" />
            <Skeleton className="w-full h-32" />
          </div>
        </div>
      </div>
    );
  }

  if (isError || !movie) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <p className="text-red-500">Failed to load movie details. Please try again.</p>
      </div>
    );
  }

  const backdropImage = movie.thumbUrl || movie.posterUrl;
  const posterImage = movie.posterUrl || movie.thumbUrl;

  // Find first available episode for the Play button
  let firstEpisodeLink = '';
  for (let sIdx = 0; sIdx < combinedServers.length; sIdx++) {
    const srv = combinedServers[sIdx];
    if (srv.episodes && srv.episodes.length > 0) {
      const playParams = new URLSearchParams();
      if (sourceParam) playParams.set('source', sourceParam);
      if (sIdx > 0) playParams.set('server', String(sIdx));
      const qs = playParams.toString();
      firstEpisodeLink = `/xem-phim/${movie.slug}/${srv.episodes[0].slug}${qs ? `?${qs}` : ''}`;
      break;
    }
  }

  const defaultMdlQuery = (movie.originName || movie.name || '').trim();
  const mdlFallbackSearchUrl =
    mdlData?.fallbackSearchUrl ||
    (defaultMdlQuery
      ? `https://mydramalist.com/search?adv=titles&q=${encodeURIComponent(defaultMdlQuery)}`
      : 'https://mydramalist.com');
  const commentHref = mdlData?.reviewUrl || mdlFallbackSearchUrl;
  const commentTitle =
    mdlData?.reviewUrl && mdlData.bestMatch
      ? `Mở reviews & comments trên MyDramaList (${mdlData.bestMatch.title}${
          mdlData.bestMatch.year ? ` • ${mdlData.bestMatch.year}` : ''
        })`
      : 'Tìm & xem bình luận trên MyDramaList';

  return (
    <div className="min-h-screen pb-20">
      {/* Backdrop */}
      <div className="relative w-full h-[60vh] md:h-[70vh]">
        <Image
          src={backdropImage}
          alt={movie.name}
          fill
          unoptimized
          sizes="100vw"
          quality={85}
          className="object-cover object-top"
          priority
        />
        <div className="absolute inset-0 bg-gradient-to-t from-black via-black/60 to-transparent" />
        <div className="absolute inset-0 bg-gradient-to-r from-black via-black/40 to-transparent" />
      </div>

      <div className="container relative z-10 -mt-32 md:-mt-48">
        <div className="flex flex-col md:flex-row gap-8 md:gap-12">
          {/* Poster */}
          <div 
            className="shrink-0 w-48 md:w-72 mx-auto md:mx-0 rounded-xl overflow-hidden shadow-2xl border border-zinc-800 h-fit animate-in fade-in slide-in-from-bottom-4 duration-500"
          >
            <div className="relative w-full">
              <Image
                src={posterImage}
                alt={movie.name}
                width={300}
                height={450}
                unoptimized
                sizes="(max-width: 768px) 192px, 288px"
                quality={85}
                className="w-full h-auto object-cover"
                priority
              />
            </div>
          </div>

          {/* Info */}
          <div 
            className="flex-1 space-y-6 pt-4 md:pt-10 animate-in fade-in slide-in-from-bottom-4 duration-700"
          >
            <div>
              <h1 className="text-4xl md:text-5xl font-bold font-outfit text-white mb-2">
                {movie.name}
              </h1>
              <h2 className="text-xl text-zinc-400 font-medium">
                {movie.originName}
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-4 text-sm font-medium">
              {movie.imdbRating > 0 && (
                <div className="flex items-center px-3 py-1 bg-yellow-500 text-black rounded-md font-bold">
                  <Star className="w-4 h-4 mr-1.5 fill-current" />
                  {movie.imdbRating}
                </div>
              )}
              <span className="px-3 py-1 bg-primary text-white rounded-md">
                {movie.quality}
              </span>
              <span className="px-3 py-1 bg-zinc-800 text-zinc-200 rounded-md">
                {movie.lang}
              </span>
              {movie.year && (
                <div className="flex items-center text-zinc-300">
                  <Calendar className="w-4 h-4 mr-1.5" />
                  {movie.year}
                </div>
              )}
              {movie.time && (
                <div className="flex items-center text-zinc-300">
                  <Clock className="w-4 h-4 mr-1.5" />
                  {movie.time}
                </div>
              )}
              {(() => {
                const epBadge = formatEpisodeBadge(movie.episodeCurrent, scheduleData?.maxEpisodes);
                if (!epBadge) return null;
                return (
                  <div className="flex items-center text-zinc-300">
                    <Film className="w-4 h-4 mr-1.5" />
                    {epBadge}
                  </div>
                );
              })()}
            </div>

            {movie.type !== 'single' &&
              scheduleData &&
              (scheduleData.maxEpisodes || scheduleData.weeklySchedule || scheduleData.nextEpisode) && (
                <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3 rounded-xl bg-zinc-900/75 border border-zinc-800/90 text-sm">
                  {scheduleData.maxEpisodes && (
                    <div className="flex items-center gap-2">
                      <Tv className="w-4 h-4 text-primary shrink-0" />
                      <span className="text-zinc-400">Số tập:</span>
                      <span className="font-semibold text-white">
                        {scheduleData.maxEpisodes} tập
                      </span>
                    </div>
                  )}
                  {scheduleData.weeklySchedule && (
                    <div className="flex items-center gap-2">
                      <CalendarClock className="w-4 h-4 text-emerald-400 shrink-0" />
                      <span className="text-zinc-400">Lịch phát sóng:</span>
                      <span className="font-semibold text-emerald-300">
                        {scheduleData.weeklySchedule}
                      </span>
                    </div>
                  )}
                  {scheduleData.nextEpisode && scheduleData.status !== 'ended' && (
                    <div className="flex items-center gap-2">
                      <Calendar className="w-4 h-4 text-amber-400 shrink-0" />
                      <span className="text-zinc-400">Tập kế tiếp:</span>
                      <span className="font-semibold text-amber-300">
                        Tập {scheduleData.nextEpisode.episodeNumber}
                        {formatScheduleDateVi(scheduleData.nextEpisode.airDate)
                          ? ` • ${formatScheduleDateVi(scheduleData.nextEpisode.airDate)}`
                          : ''}
                      </span>
                    </div>
                  )}
                  {(() => {
                    const srcLabel = getScheduleSourceLabel(
                      scheduleData.weeklyScheduleSource || scheduleData.maxEpisodesSource
                    );
                    if (!srcLabel) return null;
                    return (
                      <span className="ml-auto text-xs text-zinc-500">
                        Nguồn: {srcLabel}
                      </span>
                    );
                  })()}
                </div>
              )}

            <div className="flex flex-wrap gap-4">
              {firstEpisodeLink && (
                <Link
                  href={firstEpisodeLink}
                  className="inline-flex items-center justify-center px-8 py-3.5 bg-white text-black font-semibold rounded-lg hover:bg-zinc-200 transition-colors shadow-lg shadow-white/10"
                >
                  <Play className="w-5 h-5 mr-2 fill-current" />
                  Xem Ngay
                </Link>
              )}
              {watchProgress && (
                <Link
                  href={`/xem-phim/${slug}/${encodeURIComponent(watchProgress.episodeSlug)}?${new URLSearchParams({
                    ...(sourceParam ? { source: sourceParam } : {}),
                    ...(typeof watchProgress.serverIndex === 'number' && watchProgress.serverIndex >= 0
                      ? { server: String(watchProgress.serverIndex) }
                      : {}),
                    ...(typeof watchProgress.episodeIndex === 'number' && watchProgress.episodeIndex >= 0
                      ? { epIdx: String(watchProgress.episodeIndex) }
                      : {}),
                  }).toString()}`}
                  className="inline-flex items-center justify-center px-8 py-3.5 bg-zinc-800 text-white font-semibold rounded-lg hover:bg-zinc-700 transition-colors shadow-lg border border-zinc-700"
                >
                  <Play className="w-5 h-5 mr-2" />
                  Xem Tiếp ({watchProgress.episodeLabel || watchProgress.episodeSlug})
                </Link>
              )}
              <button
                onClick={handleToggleFavorite}
                className={cn(
                  "inline-flex items-center justify-center p-3.5 rounded-lg transition-all duration-300 border shadow-lg",
                  isBookmarked 
                    ? "bg-red-600/10 border-red-600/50 text-red-600" 
                    : "bg-zinc-800 border-zinc-700 text-zinc-400 hover:text-white"
                )}
                title={isBookmarked ? "Xoá khỏi yêu thích" : "Thêm vào yêu thích"}
              >
                <Heart className={cn("w-6 h-6 transition-transform duration-300", isBookmarked ? "fill-red-600 scale-110" : "scale-100")} />
              </button>
              <a
                href={commentHref}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center px-6 py-3.5 bg-[#1675b6] text-white font-semibold rounded-lg hover:bg-[#115889] transition-colors shadow-lg shadow-[#1675b6]/20"
                title={commentTitle}
              >
                <MessageSquareText className="w-5 h-5 mr-2" />
                Comment
              </a>
              {movie.imdbId && (
                <a
                  href={`https://www.imdb.com/title/${movie.imdbId}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center px-6 py-3.5 bg-[#f5c518] text-black font-bold rounded-lg hover:bg-[#e2b616] transition-colors shadow-lg"
                >
                  IMDb
                </a>
              )}
            </div>

            <div className="prose prose-invert max-w-none pt-4">
              <h3 className="text-lg font-semibold text-white mb-2">Nội dung</h3>
              <div 
                className="text-zinc-400 leading-relaxed text-sm md:text-base"
                dangerouslySetInnerHTML={{ __html: sanitizeHtml(movie.description) }} 
              />
            </div>

            {/* Trailer */}
            {movie.trailerUrl && getYouTubeEmbedId(movie.trailerUrl) && (
              <div className="pt-8 border-t border-zinc-800">
                <h3 className="text-xl font-bold font-outfit mb-6 flex items-center gap-2">
                  <Play className="w-6 h-6 text-red-500 fill-red-500" />
                  Trailer Phim
                </h3>
                <div className="relative w-full aspect-video rounded-2xl overflow-hidden shadow-2xl border border-zinc-800 bg-black">
                  <iframe
                    src={`https://www.youtube-nocookie.com/embed/${getYouTubeEmbedId(movie.trailerUrl)}?rel=0&modestbranding=1`}
                    className="absolute inset-0 w-full h-full"
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                    allowFullScreen
                    loading="lazy"
                    title={`${movie.name} trailer`}
                  />
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-6 border-t border-zinc-800">
              <div>
                <span className="text-zinc-500 block mb-1">Thể loại</span>
                <div className="flex flex-wrap gap-2">
                  {movie.categories?.map((cat, idx) => (
                    <span key={cat.id || cat.slug || cat.name || idx} className="text-sm text-zinc-300">
                      {cat.name}
                    </span>
                  ))}
                </div>
              </div>
              <div>
                <span className="text-zinc-500 block mb-1">Quốc gia</span>
                <div className="flex flex-wrap gap-2">
                  {movie.countries?.map((country, idx) => (
                    <span key={country.id || country.slug || country.name || idx} className="text-sm text-zinc-300">
                      {country.name}
                    </span>
                  ))}
                </div>
              </div>
              {movie.directors && movie.directors.length > 0 && movie.directors[0] !== "" && (
                <div>
                  <span className="text-zinc-500 block mb-1">Đạo diễn</span>
                  <span className="text-sm text-zinc-300">{movie.directors.join(', ')}</span>
                </div>
              )}
              {movie.actors && movie.actors.length > 0 && movie.actors[0] !== "" && (
                <div>
                  <span className="text-zinc-500 block mb-1">Diễn viên</span>
                  <span className="text-sm text-zinc-300">{movie.actors.join(', ')}</span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Episodes */}
        {(combinedServers.length > 0 || isExtraLoading) && (
          <div className="mt-20">
            <div className="flex flex-wrap items-center gap-3 mb-8">
              <h3 className="text-2xl font-bold font-outfit">Danh sách tập</h3>
              {isExtraLoading && (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-zinc-900 border border-zinc-800 text-xs text-zinc-400">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  Đang tìm thêm nguồn phụ...
                </span>
              )}
            </div>
            {combinedServers.length > 0 ? (
              <EpisodeList servers={combinedServers} movieSlug={movie.slug} source={sourceParam} />
            ) : (
              <div className="grid grid-cols-3 sm:grid-cols-6 md:grid-cols-8 lg:grid-cols-10 gap-2 md:gap-3">
                {Array.from({ length: 10 }).map((_, idx) => (
                  <Skeleton key={idx} className="h-10 rounded-lg" />
                ))}
              </div>
            )}
          </div>
        )}

        {/* Cast — bất đồng bộ, không block UI chính */}
        {peoples && peoples.length > 0 && (
          <div className="mt-16">
            <h3 className="text-xl font-bold font-outfit mb-6 flex items-center gap-2">
              <Users className="w-6 h-6 text-red-500" />
              Dàn Diễn Viên
            </h3>
            <div className="flex gap-6 overflow-x-auto pb-4 scrollbar-hide">
              {peoples.map((person: any, i: number) => {
                const actorHref = person.id
                  ? `/dien-vien/${person.id}?name=${encodeURIComponent(person.name)}`
                  : undefined;
                const isLoadingThisActor = loadingActorId === person.id;
                return (
                  <Link
                    key={person.id || i}
                    href={actorHref || '#'}
                    prefetch={false}
                    onClick={() => {
                      if (person.id) {
                        setLoadingActorId(person.id);
                        setTimeout(() => setLoadingActorId(null), 1500);
                      }
                    }}
                    className={cn(
                      "flex flex-col items-center text-center min-w-[100px] group transition-all",
                      actorHref ? "cursor-pointer" : "cursor-default pointer-events-none"
                    )}
                    title={actorHref ? `Xem danh sách phim của ${person.name}` : person.name}
                  >
                    <div className="relative w-20 h-20 md:w-24 md:h-24 rounded-full overflow-hidden mb-3 border-2 border-zinc-800 group-hover:border-red-500 group-hover:scale-105 transition-all duration-300 shadow-xl bg-zinc-900">
                      {person.image ? (
                        <Image
                          src={person.image}
                          alt={person.name}
                          fill
                          unoptimized
                          sizes="96px"
                          quality={75}
                          className={cn(
                            "object-cover transition-transform duration-300 group-hover:scale-110",
                            isLoadingThisActor && "opacity-40"
                          )}
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-2xl font-bold text-zinc-600 bg-zinc-800">
                          {person.name.charAt(0)}
                        </div>
                      )}
                      {isLoadingThisActor && (
                        <div className="absolute inset-0 bg-black/60 backdrop-blur-[1px] flex items-center justify-center z-10">
                          <Loader2 className="w-6 h-6 text-red-500 animate-spin" />
                        </div>
                      )}
                    </div>
                    <div className="flex flex-col gap-0.5">
                      <span className="text-sm font-bold text-white group-hover:text-red-500 transition-colors line-clamp-1 px-1">
                        {person.name}
                      </span>
                      {person.originalName && (
                        <span className="text-[10px] text-zinc-400 line-clamp-1 italic px-1">
                          ({person.originalName})
                        </span>
                      )}
                    </div>
                    <span className="text-[11px] text-zinc-500 mt-1 line-clamp-1 px-1">
                      {person.role || 'Diễn viên'}
                    </span>
                  </Link>
                );
              })}
            </div>
          </div>
        )}

        {/* Phim Đề Xuất — bất đồng bộ, không block UI chính */}
        {recommendations && recommendations.length > 0 && (
          <div className="mt-16">
            <h3 className="text-xl font-bold font-outfit mb-6 flex items-center gap-2">
              <Sparkles className="w-6 h-6 text-red-500" />
              Phim Đề Xuất
              <span className="text-sm font-normal text-zinc-400">
                ({recommendations.length} phim)
              </span>
            </h3>
            <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 2xl:grid-cols-8 gap-2 sm:gap-3 lg:gap-4">
              {recommendations.map((rec) => (
                <MovieCard key={rec.slug || rec.id} movie={rec} />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
