import { Movie } from '@/domain/entities/Movie';
import { WatchHistoryItem } from '@/lib/syncHistory';
import { formatEpisodeLabel } from '@/lib/episodeUtils';
import { normalizeImageUrl } from '@/lib/utils';

/**
 * Chuẩn hóa vị trí/thời lượng từ API Cloud (mili-giây) sang giây cho tầng UI.
 */
export function cloudMsToSeconds(value?: number | null): number {
  const num = Number(value) || 0;
  if (num <= 0) return 0;
  return num / 1000;
}

/**
 * Chuyển đổi WatchHistoryItem từ Supabase API sang domain entity Movie dùng thống nhất trên UI.
 * Mọi giá trị lastTime / lastDuration sau khi map đều có đơn vị là GIÂY (seconds).
 */
export function mapWatchHistoryItemToMovie(item: WatchHistoryItem): Movie {
  const serverIndex = item.serverIndex ?? item.server_index ?? 0;
  const serverName = item.serverName ?? item.server_name ?? undefined;
  const episodeIndex = item.episodeIndex ?? item.episode_index ?? 0;
  const rawEpisodeSlug = item.episodeSlug ?? item.episode_slug ?? undefined;
  const rawEpisodeName = item.episodeName ?? item.episode_name ?? undefined;
  const episodeSlug = rawEpisodeSlug || `tap-${episodeIndex + 1}`;
  const episodeLabel = formatEpisodeLabel(rawEpisodeName || rawEpisodeSlug, episodeIndex);

  const posterUrl = normalizeImageUrl(
    item.posterUrl || item.poster_url || item.thumbUrl || item.thumb_url
  );
  const thumbUrl = normalizeImageUrl(
    item.thumbUrl || item.thumb_url || item.posterUrl || item.poster_url
  );
  const name = item.movieName || item.movie_name || item.slug;

  return {
    id: String(item.id || item.slug),
    name,
    movieName: name,
    slug: item.slug,
    originName: '',
    type: 'series',
    posterUrl,
    thumbUrl,
    year: 0,
    quality: '',
    lang: '',
    episodeCurrent: episodeLabel,
    episodeTotal: '',
    time: '',
    description: '',
    categories: [],
    countries: [],
    actors: [],
    directors: [],
    tmdbVoteAverage: 0,
    imdbRating: 0,
    imdbId: '',
    imdbVoteCount: 0,
    source: (item.source as Movie['source']) || 'phimapi',
    serverIndex,
    serverName: serverName || undefined,
    episodeIndex,
    lastEpisodeSlug: episodeSlug,
    lastEpisodeName: rawEpisodeName || undefined,
    lastTime: cloudMsToSeconds(item.position),
    lastDuration: cloudMsToSeconds(item.duration),
    isLatestEpisode: Boolean(item.isLatestEpisode ?? item.is_latest_episode ?? false),
    totalEpisodes: Number(item.totalEpisodes ?? item.total_episodes) || 0,
    watchedAt: item.updatedAt || item.updated_at || item.createdAt || item.created_at || undefined,
  };
}

/**
 * Chuẩn hóa phim lịch sử lấy từ localStorage để tương thích định dạng chung.
 */
export function normalizeLocalHistoryMovie(movie: Movie): Movie {
  const episodeLabel =
    formatEpisodeLabel(movie.lastEpisodeName || movie.lastEpisodeSlug, movie.episodeIndex) ||
    movie.episodeCurrent;

  return {
    ...movie,
    posterUrl: normalizeImageUrl(movie.posterUrl || movie.thumbUrl),
    thumbUrl: normalizeImageUrl(movie.thumbUrl || movie.posterUrl),
    episodeCurrent: episodeLabel || movie.episodeCurrent,
  };
}

/**
 * Tạo đường dẫn xem tiếp chuẩn xác (đính kèm source, server, và epIdx để WatchClient resolve đúng tập).
 */
export function buildWatchHref(movie: Movie, effectiveSource?: string): string {
  const source = movie.source || effectiveSource;
  const hasProgress = Boolean(movie.lastEpisodeSlug || typeof movie.episodeIndex === 'number');

  if (!hasProgress) {
    const detailParams = new URLSearchParams();
    if (source) detailParams.set('source', source);
    const detailQuery = detailParams.toString() ? `?${detailParams.toString()}` : '';
    return `/phim/${movie.slug}${detailQuery}`;
  }

  const epSlug =
    movie.lastEpisodeSlug ||
    `tap-${Math.max(0, Number(movie.episodeIndex) || 0) + 1}`;

  const watchParams = new URLSearchParams();
  if (source) watchParams.set('source', source);
  if (typeof movie.serverIndex === 'number' && movie.serverIndex >= 0) {
    watchParams.set('server', String(movie.serverIndex));
  }
  if (typeof movie.episodeIndex === 'number' && movie.episodeIndex >= 0) {
    watchParams.set('epIdx', String(movie.episodeIndex));
  }
  if (movie.hasNewEpisode) {
    watchParams.set('fresh', '1');
  }
  const watchQuery = watchParams.toString() ? `?${watchParams.toString()}` : '';
  return `/xem-phim/${movie.slug}/${encodeURIComponent(epSlug)}${watchQuery}`;
}

/**
 * Định dạng giây thành mm:ss hoặc h:mm:ss để hiển thị tiến độ xem.
 */
export function formatWatchDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const totalSec = Math.floor(seconds);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Định dạng thời gian tương đối tiếng Việt (vd: "Vừa xong", "15 phút trước", "2 ngày trước").
 */
export function formatRelativeWatchTime(timestamp?: string | number | null): string {
  if (!timestamp) return '';
  const ms = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp);
  if (!Number.isFinite(ms)) return '';

  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'Vừa xem';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} giờ trước`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return 'Hôm qua';
  if (diffDay < 30) return `${diffDay} ngày trước`;
  const diffMonth = Math.floor(diffDay / 30);
  return `${diffMonth} tháng trước`;
}
