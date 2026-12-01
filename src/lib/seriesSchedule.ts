import type {
  NextEpisodeInfo,
  SeriesAiringStatus,
  SeriesScheduleInfo,
  SeriesScheduleSource,
} from '@/domain/entities/SeriesSchedule';
import {
  fetchMdlTitleDetails,
  isExplicitlyNonAsianCountries,
  isValidMdlPath,
  searchMdlTitles,
} from '@/lib/mydramalist';
import {
  buildTmdbSearchQueries,
  findStrictTmdbMatch,
  type TmdbSearchCandidate,
} from '@/lib/tmdbMatch';

const TMDB_BASE_URL = 'https://api.themoviedb.org/3';
const TMDB_TIMEOUT_MS = 6_000;
const REVALIDATE_SECONDS = 21_600; // 6 hours

export interface SeriesScheduleInput {
  name?: string;
  originName?: string;
  year?: number;
  type?: string;
  countries?: string[];
  episodeTotal?: string;
  episodeCurrent?: string;
  showtimes?: string;
  tmdbId?: string;
  tmdbType?: 'movie' | 'tv';
  tmdbSeason?: number;
  mdlPath?: string;
}

// Canonical Vietnamese weekday ordering: Mon(1), Tue(2), Wed(3), Thu(4), Fri(5), Sat(6), Sun(0)
const VN_WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

const VN_DAY_LABELS: Record<number, string> = {
  1: 'Thứ 2',
  2: 'Thứ 3',
  3: 'Thứ 4',
  4: 'Thứ 5',
  5: 'Thứ 6',
  6: 'Thứ 7',
  0: 'Chủ Nhật',
};

const EN_DAY_TO_INDEX: Array<[RegExp, number]> = [
  [/\b(?:mon|monday)\b/i, 1],
  [/\b(?:tue|tues|tuesday)\b/i, 2],
  [/\b(?:wed|wednesday)\b/i, 3],
  [/\b(?:thu|thur|thurs|thursday)\b/i, 4],
  [/\b(?:fri|friday)\b/i, 5],
  [/\b(?:sat|saturday)\b/i, 6],
  [/\b(?:sun|sunday)\b/i, 0],
];

const VN_DAY_TO_INDEX: Array<[RegExp, number]> = [
  [/(?:thứ\s*2|thu\s*2|\bt2\b)/i, 1],
  [/(?:thứ\s*3|thu\s*3|\bt3\b)/i, 2],
  [/(?:thứ\s*4|thu\s*4|\bt4\b)/i, 3],
  [/(?:thứ\s*5|thu\s*5|\bt5\b)/i, 4],
  [/(?:thứ\s*6|thu\s*6|\bt6\b)/i, 5],
  [/(?:thứ\s*7|thu\s*7|\bt7\b)/i, 6],
  [/(?:chủ\s*nhật|chu\s*nhat|\bcn\b)/i, 0],
];

/** Sort weekday indices in Vietnamese week order (Mon..Sat, Sun). */
function sortWeekdaysVn(days: Iterable<number>): number[] {
  const unique = new Set<number>();
  for (const d of days) {
    if (d >= 0 && d <= 6) unique.add(d);
  }
  return VN_WEEK_ORDER.filter((d) => unique.has(d));
}

/** Format weekday indices into a clean Vietnamese weekly schedule label. */
export function formatVietnameseWeeklySchedule(days: number[]): string | null {
  const sorted = sortWeekdaysVn(days);
  if (sorted.length === 0) return null;
  if (sorted.length === 7) return 'Mỗi ngày trong tuần';
  if (sorted.length === 1) return `${VN_DAY_LABELS[sorted[0]]} hằng tuần`;
  if (sorted.length === 2) {
    return `${VN_DAY_LABELS[sorted[0]]} & ${VN_DAY_LABELS[sorted[1]]} hằng tuần`;
  }

  // Check if weekdays form a single contiguous range in VN_WEEK_ORDER (e.g., Mon-Fri)
  const positions = sorted.map((d) => VN_WEEK_ORDER.indexOf(d as (typeof VN_WEEK_ORDER)[number]));
  let isContiguous = true;
  for (let i = 1; i < positions.length; i++) {
    if (positions[i] !== positions[i - 1] + 1) {
      isContiguous = false;
      break;
    }
  }

  if (isContiguous) {
    return `${VN_DAY_LABELS[sorted[0]]} - ${VN_DAY_LABELS[sorted[sorted.length - 1]]} hằng tuần`;
  }

  return `${sorted.map((d) => VN_DAY_LABELS[d]).join(', ')} hằng tuần`;
}

/** Parse English weekday string like "Friday, Saturday" into weekday indices. */
function parseEnglishWeekdays(text?: string | null): number[] {
  if (!text) return [];
  const found: number[] = [];
  for (const [regex, dayIdx] of EN_DAY_TO_INDEX) {
    if (regex.test(text)) found.push(dayIdx);
  }
  return sortWeekdaysVn(found);
}

/** Parse Vietnamese weekday string like "Thứ 6, Thứ 7 lúc 20:00" into weekday indices. */
function parseVietnameseWeekdays(text?: string | null): number[] {
  if (!text) return [];
  if (/(?:mỗi\s*ngày|hằng\s*ngày|hang\s*ngay|moi\s*ngay|cả\s*tuần)/i.test(text)) {
    return [...VN_WEEK_ORDER];
  }
  const found: number[] = [];
  for (const [regex, dayIdx] of VN_DAY_TO_INDEX) {
    if (regex.test(text)) found.push(dayIdx);
  }
  return sortWeekdaysVn(found);
}

/** Parse positive integer episode total from provider string (e.g. "16", "40 Tập", "24/24"). */
export function parseProviderEpisodeTotal(raw?: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(?:\?|0|full|n\/a|đang cập nhật|dang cap nhat|chưa rõ)$/i.test(trimmed)) {
    return null;
  }

  // Handle "12/24" or "24/24" -> take denominator
  const slashMatch = trimmed.match(/\/\s*(\d{1,4})/);
  if (slashMatch) {
    const n = Number.parseInt(slashMatch[1], 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  const numMatch = trimmed.match(/\b(\d{1,4})\b/);
  if (!numMatch) return null;
  const n = Number.parseInt(numMatch[1], 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Clean raw provider showtimes text (strip HTML and placeholder values). */
function cleanProviderShowtimes(raw?: string | null): string | null {
  if (!raw) return null;
  const stripped = raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return null;
  if (
    /^(?:đang cập nhật|dang cap nhat|chưa có lịch chiếu|chua co lich chieu|không có|n\/a|\?|-+)$/i.test(
      stripped
    )
  ) {
    return null;
  }
  return stripped;
}

/** Infer whether a movie is completed based on provider episodeCurrent text. */
function inferStatusFromProvider(episodeCurrent?: string): SeriesAiringStatus {
  if (!episodeCurrent) return 'unknown';
  const lower = episodeCurrent.toLowerCase();
  if (lower.includes('hoàn tất') || lower.includes('full')) return 'ended';
  if (lower.includes('trailer') || lower.includes('sắp chiếu')) return 'upcoming';
  if (lower.includes('tập')) return 'airing';
  return 'unknown';
}

// ---------- TMDB helpers ----------

interface TmdbSeasonSummary {
  season_number?: number;
  episode_count?: number;
  air_date?: string | null;
}

interface TmdbEpisodePayload {
  episode_number?: number;
  season_number?: number;
  air_date?: string | null;
  name?: string;
}

interface TmdbTvDetailPayload {
  id?: number;
  status?: string;
  in_production?: boolean;
  number_of_episodes?: number;
  number_of_seasons?: number;
  first_air_date?: string | null;
  last_air_date?: string | null;
  seasons?: TmdbSeasonSummary[];
  next_episode_to_air?: TmdbEpisodePayload | null;
  last_episode_to_air?: TmdbEpisodePayload | null;
}

interface TmdbSeasonDetailPayload {
  season_number?: number;
  episodes?: TmdbEpisodePayload[];
}

interface TmdbScheduleResult {
  tmdbId: string;
  seasonNumber: number;
  maxEpisodes: number | null;
  weekdays: number[];
  weeklySchedule: string | null;
  status: SeriesAiringStatus;
  nextEpisode: NextEpisodeInfo | null;
  airedRange: string | null;
}

async function fetchTmdbJson<T>(pathWithQuery: string): Promise<T | null> {
  const token = process.env.TMDB_API_TOKEN;
  if (!token) return null;

  try {
    const res = await fetch(`${TMDB_BASE_URL}${pathWithQuery}`, {
      headers: {
        accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      next: { revalidate: REVALIDATE_SECONDS },
      signal: AbortSignal.timeout(TMDB_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function mapTmdbStatus(status?: string, inProduction?: boolean): SeriesAiringStatus {
  const s = (status || '').toLowerCase();
  if (s === 'ended' || s === 'canceled' || s === 'cancelled') return 'ended';
  if (s === 'planned' || s === 'in production' && !inProduction) return 'upcoming';
  if (s === 'returning series' || inProduction) return 'airing';
  return 'unknown';
}

function pickTargetSeason(
  tv: TmdbTvDetailPayload,
  requestedSeason?: number,
  targetYear?: number
): number {
  const regularSeasons = (tv.seasons || []).filter(
    (s) => typeof s.season_number === 'number' && s.season_number > 0
  );

  if (requestedSeason && requestedSeason > 0) {
    if (regularSeasons.some((s) => s.season_number === requestedSeason)) {
      return requestedSeason;
    }
  }

  if (regularSeasons.length === 1 && regularSeasons[0].season_number) {
    return regularSeasons[0].season_number;
  }

  // Match by year if the show has multiple seasons
  if (targetYear && regularSeasons.length > 1) {
    const exactYear = regularSeasons.find((s) => {
      const y = s.air_date ? Number.parseInt(s.air_date.slice(0, 4), 10) : NaN;
      return y === targetYear;
    });
    if (exactYear?.season_number) return exactYear.season_number;
  }

  if (tv.next_episode_to_air?.season_number && tv.next_episode_to_air.season_number > 0) {
    return tv.next_episode_to_air.season_number;
  }

  if (tv.last_episode_to_air?.season_number && tv.last_episode_to_air.season_number > 0) {
    return tv.last_episode_to_air.season_number;
  }

  const latest = regularSeasons[regularSeasons.length - 1];
  return latest?.season_number || 1;
}

/**
 * Infers weekly airing days from a TMDB season's episode air_date list.
 * Avoids false positives for single-day binge drops (e.g. Netflix full-season releases).
 */
function inferWeekdaysFromAirDates(episodes: TmdbEpisodePayload[]): number[] {
  const validDates = episodes
    .map((ep) => (typeof ep.air_date === 'string' ? ep.air_date.trim() : ''))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));

  if (validDates.length === 0) return [];

  // Sample recent/upcoming slice for very long seasons (e.g. > 40 eps)
  const sample = validDates.length > 40 ? validDates.slice(-20) : validDates;
  const uniqueDates = new Set(sample);

  // Binge-drop detection: >= 4 episodes all released on 1-2 dates
  if (sample.length >= 4 && uniqueDates.size <= 2) {
    return [];
  }

  const counts = new Map<number, number>();
  for (const dateStr of uniqueDates) {
    const dt = new Date(`${dateStr}T00:00:00Z`);
    if (Number.isNaN(dt.getTime())) continue;
    const day = dt.getUTCDay();
    counts.set(day, (counts.get(day) || 0) + 1);
  }

  if (counts.size === 0) return [];

  const totalUniqueDates = uniqueDates.size;
  const maxCount = Math.max(...counts.values());

  // For shows with enough dated episodes, filter out one-off special/holiday shifts
  const minThreshold = totalUniqueDates >= 4 ? Math.max(2, Math.ceil(maxCount * 0.35)) : 1;
  const frequentDays: number[] = [];
  for (const [day, count] of counts.entries()) {
    if (count >= minThreshold) {
      frequentDays.push(day);
    }
  }

  return sortWeekdaysVn(frequentDays);
}

function formatDateVi(isoDate?: string | null): string | null {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const [y, m, d] = isoDate.split('-');
  return `${d}/${m}/${y}`;
}

async function resolveTmdbSchedule(
  input: SeriesScheduleInput
): Promise<TmdbScheduleResult | null> {
  if (!process.env.TMDB_API_TOKEN) return null;

  let tmdbId = input.tmdbType === 'movie' ? undefined : input.tmdbId;

  if (!tmdbId) {
    const queries = buildTmdbSearchQueries({
      originName: input.originName,
      name: input.name,
      year: input.year,
      type: input.type || 'series',
    });

    for (const q of queries) {
      const searchData = await fetchTmdbJson<{ results?: TmdbSearchCandidate[] }>(
        `/search/multi?query=${encodeURIComponent(q)}&language=en-US`
      );
      if (!searchData?.results?.length) continue;

      const matched = findStrictTmdbMatch(searchData.results, {
        originName: input.originName,
        name: input.name,
        year: input.year,
        type: 'series',
      });
      if (matched && matched.type === 'tv') {
        tmdbId = matched.id;
        break;
      }
    }
  }

  if (!tmdbId) return null;

  const tv = await fetchTmdbJson<TmdbTvDetailPayload>(
    `/tv/${encodeURIComponent(tmdbId)}?language=vi-VN`
  );
  if (!tv || !tv.id) return null;

  const seasonNumber = pickTargetSeason(tv, input.tmdbSeason, input.year);
  const seasonMeta = (tv.seasons || []).find(
    (s) => s.season_number === seasonNumber
  );

  let maxEpisodes: number | null =
    typeof seasonMeta?.episode_count === 'number' && seasonMeta.episode_count > 0
      ? seasonMeta.episode_count
      : typeof tv.number_of_episodes === 'number' && tv.number_of_episodes > 0
      ? tv.number_of_episodes
      : null;

  const seasonDetail = await fetchTmdbJson<TmdbSeasonDetailPayload>(
    `/tv/${encodeURIComponent(tmdbId)}/season/${seasonNumber}?language=vi-VN`
  );

  const episodes = Array.isArray(seasonDetail?.episodes)
    ? seasonDetail.episodes
    : [];

  if (maxEpisodes === null && episodes.length > 0) {
    maxEpisodes = episodes.length;
  }

  const weekdays = inferWeekdaysFromAirDates(episodes);
  const weeklySchedule = formatVietnameseWeeklySchedule(weekdays);

  const nextEpRaw = tv.next_episode_to_air;
  const nextEpisode: NextEpisodeInfo | null =
    nextEpRaw &&
    typeof nextEpRaw.episode_number === 'number' &&
    typeof nextEpRaw.air_date === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(nextEpRaw.air_date)
      ? {
          episodeNumber: nextEpRaw.episode_number,
          seasonNumber: nextEpRaw.season_number,
          airDate: nextEpRaw.air_date,
          name: nextEpRaw.name || undefined,
        }
      : null;

  const firstDate = formatDateVi(
    episodes[0]?.air_date || seasonMeta?.air_date || tv.first_air_date
  );
  const lastDate = formatDateVi(
    episodes[episodes.length - 1]?.air_date || tv.last_air_date
  );
  const airedRange =
    firstDate && lastDate && firstDate !== lastDate
      ? `${firstDate} - ${lastDate}`
      : firstDate || null;

  return {
    tmdbId: String(tv.id),
    seasonNumber,
    maxEpisodes,
    weekdays,
    weeklySchedule,
    status: mapTmdbStatus(tv.status, tv.in_production),
    nextEpisode,
    airedRange,
  };
}

// ---------- MDL helper ----------

interface MdlScheduleResult {
  mdlPath: string;
  maxEpisodes: number | null;
  weekdays: number[];
  weeklySchedule: string | null;
  airedRange: string | null;
}

async function resolveMdlSchedule(
  input: SeriesScheduleInput
): Promise<MdlScheduleResult | null> {
  if (isExplicitlyNonAsianCountries(input.countries)) {
    return null;
  }

  let mdlPath = input.mdlPath && isValidMdlPath(input.mdlPath) ? input.mdlPath : null;
  let searchEpisodes: number | null = null;

  if (!mdlPath) {
    const searchRes = await searchMdlTitles({
      name: input.name,
      originName: input.originName,
      year: input.year,
      type: input.type,
      countries: input.countries,
      tmdbId: input.tmdbId,
      tmdbType: input.tmdbType,
    });

    if (searchRes.ok && searchRes.bestMatch) {
      mdlPath = searchRes.bestMatch.path;
      if (
        typeof searchRes.bestMatch.episodes === 'number' &&
        searchRes.bestMatch.episodes > 0
      ) {
        searchEpisodes = searchRes.bestMatch.episodes;
      }
    }
  }

  if (!mdlPath) return null;

  const detail = await fetchMdlTitleDetails(mdlPath);
  const maxEpisodes = detail?.episodes ?? searchEpisodes ?? null;
  const weekdays = parseEnglishWeekdays(detail?.airedOn);
  const weeklySchedule = formatVietnameseWeeklySchedule(weekdays);

  return {
    mdlPath,
    maxEpisodes,
    weekdays,
    weeklySchedule,
    airedRange: detail?.aired ?? null,
  };
}

// ---------- Combined waterfall resolver ----------

/**
 * Resolves max episodes and weekly airing schedule for a TV series
 * using existing project sources: MyDramaList (Kuryana), TMDB, and OPhim/PhimAPI.
 */
export async function resolveSeriesSchedule(
  input: SeriesScheduleInput
): Promise<SeriesScheduleInfo> {
  const providerMaxEpisodes = parseProviderEpisodeTotal(input.episodeTotal);
  const providerShowtimes = cleanProviderShowtimes(input.showtimes);
  const providerWeekdays = parseVietnameseWeekdays(providerShowtimes);
  const providerStatus = inferStatusFromProvider(input.episodeCurrent);

  const isAsian = !isExplicitlyNonAsianCountries(input.countries);

  // Query TMDB and MDL in parallel to minimize latency
  const [tmdbSettled, mdlSettled] = await Promise.allSettled([
    resolveTmdbSchedule(input),
    isAsian ? resolveMdlSchedule(input) : Promise.resolve(null),
  ]);

  const tmdb = tmdbSettled.status === 'fulfilled' ? tmdbSettled.value : null;
  const mdl = mdlSettled.status === 'fulfilled' ? mdlSettled.value : null;

  // 1. Resolve maxEpisodes
  // Asian: MDL -> TMDB -> Provider
  // Non-Asian: TMDB -> Provider
  let maxEpisodes: number | null = null;
  let maxEpisodesSource: SeriesScheduleSource | undefined;

  if (isAsian) {
    if (mdl?.maxEpisodes) {
      maxEpisodes = mdl.maxEpisodes;
      maxEpisodesSource = 'mdl';
    } else if (tmdb?.maxEpisodes) {
      maxEpisodes = tmdb.maxEpisodes;
      maxEpisodesSource = 'tmdb';
    } else if (providerMaxEpisodes) {
      maxEpisodes = providerMaxEpisodes;
      maxEpisodesSource = 'provider';
    }
  } else {
    if (tmdb?.maxEpisodes) {
      maxEpisodes = tmdb.maxEpisodes;
      maxEpisodesSource = 'tmdb';
    } else if (providerMaxEpisodes) {
      maxEpisodes = providerMaxEpisodes;
      maxEpisodesSource = 'provider';
    }
  }

  // 2. Resolve weeklySchedule & weekdays
  // Asian: MDL -> TMDB -> Provider showtimes
  // Non-Asian: TMDB -> Provider showtimes
  let weeklySchedule: string | null = null;
  let weekdays: number[] = [];
  let weeklyScheduleSource: SeriesScheduleSource | undefined;

  if (isAsian) {
    if (mdl?.weeklySchedule) {
      weeklySchedule = mdl.weeklySchedule;
      weekdays = mdl.weekdays;
      weeklyScheduleSource = 'mdl';
    } else if (tmdb?.weeklySchedule) {
      weeklySchedule = tmdb.weeklySchedule;
      weekdays = tmdb.weekdays;
      weeklyScheduleSource = 'tmdb';
    } else if (providerShowtimes) {
      weeklySchedule =
        providerWeekdays.length > 0
          ? formatVietnameseWeeklySchedule(providerWeekdays) || providerShowtimes
          : providerShowtimes;
      weekdays = providerWeekdays;
      weeklyScheduleSource = 'provider';
    }
  } else {
    if (tmdb?.weeklySchedule) {
      weeklySchedule = tmdb.weeklySchedule;
      weekdays = tmdb.weekdays;
      weeklyScheduleSource = 'tmdb';
    } else if (providerShowtimes) {
      weeklySchedule =
        providerWeekdays.length > 0
          ? formatVietnameseWeeklySchedule(providerWeekdays) || providerShowtimes
          : providerShowtimes;
      weekdays = providerWeekdays;
      weeklyScheduleSource = 'provider';
    }
  }

  const status: SeriesAiringStatus =
    tmdb?.status && tmdb.status !== 'unknown' ? tmdb.status : providerStatus;

  return {
    ok: true,
    maxEpisodes,
    maxEpisodesSource,
    weeklySchedule,
    weekdays,
    weeklyScheduleSource,
    status,
    nextEpisode: tmdb?.nextEpisode ?? null,
    airedRange: tmdb?.airedRange ?? mdl?.airedRange ?? null,
    providerShowtimes,
    tmdbId: tmdb?.tmdbId ?? input.tmdbId,
    tmdbSeason: tmdb?.seasonNumber ?? input.tmdbSeason,
    mdlPath: mdl?.mdlPath ?? input.mdlPath,
  };
}
