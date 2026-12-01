/**
 * Domain entities for TV series episode count & weekly release schedule.
 */

export type SeriesScheduleSource = 'mdl' | 'tmdb' | 'provider';

export type SeriesAiringStatus = 'airing' | 'ended' | 'upcoming' | 'unknown';

export interface NextEpisodeInfo {
  episodeNumber: number;
  seasonNumber?: number;
  /** ISO date YYYY-MM-DD */
  airDate: string;
  name?: string;
}

export interface SeriesScheduleInfo {
  ok: boolean;
  /** Resolved maximum number of episodes for the current season / series */
  maxEpisodes: number | null;
  maxEpisodesSource?: SeriesScheduleSource;
  /** Human-readable Vietnamese weekly schedule, e.g. "Thứ 6 & Thứ 7 hằng tuần" */
  weeklySchedule: string | null;
  /** Canonical weekday indices: 0 = Sun, 1 = Mon, ..., 6 = Sat */
  weekdays: number[];
  weeklyScheduleSource?: SeriesScheduleSource;
  status: SeriesAiringStatus;
  nextEpisode: NextEpisodeInfo | null;
  /** Optional aired date range string (e.g. "22/11/2024 - 04/01/2025") */
  airedRange?: string | null;
  /** Raw showtimes text from OPhim / PhimAPI if available */
  providerShowtimes?: string | null;
  tmdbId?: string;
  tmdbSeason?: number;
  mdlPath?: string;
}
