import { Movie, ServerData } from '@/domain/entities/Movie';
import {
  mapMovieDetail,
  mapNguonCListResponse,
  mapNguonCMovieFromList,
  mapV1ListResponse,
  mapVsmovListResponse,
  mapVsmovMovieFromList,
} from '@/data/mappers/OPhimMapper';
import { parsePartSlug, stripPartFromTitle } from '@/lib/partUtils';
import { normalizeTmdbText } from '@/lib/tmdbMatch';

export type MovieSource = 'phimapi' | 'ophim' | 'nguonc' | 'vsmov';

export interface ExtraSourceResolveInput {
  slug: string;
  source?: MovieSource;
  name?: string;
  originName?: string;
  year?: number;
  type?: string;
  tmdbId?: string;
  tmdbType?: 'movie' | 'tv';
  tmdbSeason?: number;
  imdbId?: string;
  fresh?: boolean;
}

interface ProviderDetailResult {
  detail: Movie | null;
  servers: ServerData[];
}

interface TitleForms {
  raw: string;
  clean: string;
  fullNorm: string;
  baseNorm: string;
  explicitPart: number | null;
  hasLatin: boolean;
}

interface MatchProfile {
  slug: string;
  origin: TitleForms;
  name: TitleForms;
  explicitPart: number | null;
  year: number;
  formatKind: 'single' | 'series' | 'unknown';
  tmdbId: string;
  tmdbType: 'movie' | 'tv' | '';
  tmdbSeason: number;
  imdbId: string;
}

const ALL_SOURCES: readonly MovieSource[] = ['phimapi', 'ophim', 'nguonc', 'vsmov'];
const DETAIL_TIMEOUT_MS = 4500;
const SEARCH_TIMEOUT_MS = 5000;
const PROVIDER_TIME_BUDGET_MS = 9500;
const MIN_STEP_BUDGET_MS = 600;
const MAX_SEARCH_QUERIES = 3;
const PROVIDER_FETCH_HEADERS: Record<string, string> = {
  accept: 'application/json',
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

const WORD_TO_NUM: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  i: 1,
  ii: 2,
  iii: 3,
  iv: 4,
  v: 5,
  vi: 6,
  vii: 7,
  viii: 8,
  ix: 9,
  x: 10,
};

function extractM3u8FromEmbed(embedUrl: string, explicitM3u8?: string): string {
  if (explicitM3u8 && explicitM3u8.includes('.m3u8')) return explicitM3u8;
  if (!embedUrl) return '';
  if (embedUrl.includes('.m3u8')) return embedUrl;

  try {
    const urlObj = new URL(embedUrl);
    const params = new URLSearchParams(urlObj.search);
    for (const [, val] of params.entries()) {
      if (val.includes('.m3u8')) return val;
    }
  } catch {}

  return explicitM3u8 || '';
}

function buildFetchOptions(isFresh: boolean): RequestInit & { next?: { revalidate: number } } {
  return isFresh ? { cache: 'no-store' } : { next: { revalidate: 120 } };
}

function isPlayableServer(server: ServerData): boolean {
  return (
    Array.isArray(server.episodes) &&
    server.episodes.length > 0 &&
    server.episodes.some((ep) => Boolean(ep.linkM3u8 || ep.linkEmbed))
  );
}

function hasPlayableServers(servers: ServerData[]): boolean {
  return servers.some(isPlayableServer);
}

function stripBracketNoise(raw?: string | null): string {
  if (!raw) return '';
  return raw
    .replace(
      /\(\s*(?:vietsub|thuyết minh|thuyet minh|lồng tiếng|long tieng|tm|lt|full hd|hd|4k|fhd|cam|bản đẹp|ban dep|raw|engsub)\s*\)/gi,
      ' '
    )
    .replace(
      /\[\s*(?:vietsub|thuyết minh|thuyet minh|lồng tiếng|long tieng|tm|lt|full hd|hd|4k|fhd|cam|bản đẹp|ban dep|raw|engsub)\s*\]/gi,
      ' '
    )
    .replace(/\(\s*(?:19\d{2}|20\d{2})\s*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractExplicitPartFromSlug(slug?: string | null): number | null {
  const parsed = parsePartSlug(slug);
  if (parsed) return parsed.partNum;
  if (!slug) return null;
  const m = slug.match(/(?:^|-)(?:season|part|ss|mua)-?(\d{1,2})(?:-|$)/i);
  if (m) {
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n) && n >= 1 && n <= 50) return n;
  }
  return null;
}

function extractExplicitPartFromTitle(title?: string | null): number | null {
  if (!title) return null;
  const numMatch = title.match(
    /(?:^|[\s(\[-])(?:phần|phan|season|part|mùa|mua|ss|chapter|vol\.?)\s*[:\-]?\s*(\d{1,2})\b/i
  );
  if (numMatch) {
    const n = Number.parseInt(numMatch[1], 10);
    if (Number.isFinite(n) && n >= 1 && n <= 50) return n;
  }

  const wordMatch = title.match(
    /(?:^|[\s(\[-])(?:phần|phan|season|part|chapter)\s*[:\-]?\s*(one|two|three|four|five|six|seven|eight|nine|ten|x|ix|viii|vii|vi|iv|iii|ii|i)\b/i
  );
  if (wordMatch) {
    return WORD_TO_NUM[wordMatch[1].toLowerCase()] ?? null;
  }

  return null;
}

function stripAllPartMarkers(title: string): string {
  return stripPartFromTitle(title)
    .replace(/\(\s*(?:mùa|mua|ss|chapter|vol\.?)\s*\d+\s*\)/gi, ' ')
    .replace(/(?:^|[\s(\[:–—-])(?:mùa|mua|ss|chapter|vol\.?)\s*[:\-]?\s*\d+\b/gi, ' ')
    .replace(
      /(?:^|[\s(\[:–—-])(?:phần|phan|season|part|chapter)\s*[:\-]?\s*(?:one|two|three|four|five|six|seven|eight|nine|ten|x|ix|viii|vii|vi|iv|iii|ii|i)\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function buildTitleForms(raw?: string | null): TitleForms {
  const safeRaw = (raw || '').trim();
  const clean = stripBracketNoise(safeRaw);
  const explicitPart = extractExplicitPartFromTitle(clean);
  const baseStr = stripAllPartMarkers(clean);
  const fullNorm = normalizeTmdbText(clean);
  const baseNorm = normalizeTmdbText(baseStr) || fullNorm;
  const hasLatin = /[a-z]{3,}/i.test(clean);

  return {
    raw: safeRaw,
    clean,
    fullNorm,
    baseNorm,
    explicitPart,
    hasLatin,
  };
}

function normalizeTmdbId(raw?: string | null): string {
  const s = (raw || '').trim();
  if (!s || s === '0' || /^(?:null|undefined|n\/a)$/i.test(s)) return '';
  return s;
}

function normalizeImdbId(raw?: string | null): string {
  const s = (raw || '').trim().toLowerCase();
  if (!s || s === '0' || /^(?:null|undefined|n\/a)$/i.test(s)) return '';
  return s;
}

function parseEpisodeTotalCount(raw?: string): number {
  if (!raw) return Number.NaN;
  const slashMatch = raw.match(/\d+\s*\/\s*(\d+)/);
  if (slashMatch) {
    return Number.parseInt(slashMatch[1], 10);
  }
  const firstNum = raw.match(/\d+/);
  return firstNum ? Number.parseInt(firstNum[0], 10) : Number.NaN;
}

function inferFormatKind(meta: {
  source?: MovieSource;
  type?: string;
  episodeTotal?: string;
  episodeCurrent?: string;
  servers?: ServerData[];
}): 'single' | 'series' | 'unknown' {
  const maxServerEps = (meta.servers || []).reduce(
    (max, s) => Math.max(max, s.episodes?.length || 0),
    0
  );
  if (maxServerEps > 1) return 'series';

  const epCurrent = (meta.episodeCurrent || '').trim();
  const epTotalNum = parseEpisodeTotalCount(meta.episodeTotal);

  if (meta.type === 'series' || meta.type === 'tvshows') return 'series';
  if (Number.isFinite(epTotalNum) && epTotalNum > 1) return 'series';
  if (epTotalNum !== 1 && /tập\s*\d+/i.test(epCurrent) && !/full/i.test(epCurrent)) {
    return 'series';
  }

  if (/full/i.test(epCurrent)) return 'single';
  // Nguồn C list mapper defaults missing `type` to 'single', so require episode evidence for Nguồn C
  if (meta.type === 'single') {
    if (meta.source !== 'nguonc' || epTotalNum === 1 || maxServerEps === 1) {
      return 'single';
    }
  }

  return 'unknown';
}

function buildProfileFromInput(input: ExtraSourceResolveInput): MatchProfile {
  const origin = buildTitleForms(input.originName);
  const name = buildTitleForms(input.name);
  const tmdbSeason =
    typeof input.tmdbSeason === 'number' && input.tmdbSeason > 0 ? input.tmdbSeason : 0;
  const slugPart = extractExplicitPartFromSlug(input.slug);
  const explicitPart =
    tmdbSeason > 0
      ? tmdbSeason
      : slugPart ?? origin.explicitPart ?? name.explicitPart ?? null;

  return {
    slug: input.slug,
    origin,
    name,
    explicitPart,
    year: typeof input.year === 'number' && input.year > 1900 ? input.year : 0,
    formatKind: inferFormatKind({ source: input.source, type: input.type }),
    tmdbId: normalizeTmdbId(input.tmdbId),
    tmdbType: input.tmdbType || '',
    tmdbSeason,
    imdbId: normalizeImdbId(input.imdbId),
  };
}

function buildProfileFromMovie(movie: Movie): MatchProfile {
  const origin = buildTitleForms(movie.originName);
  const name = buildTitleForms(movie.name);
  const tmdbSeason =
    typeof movie.tmdb?.season === 'number' && movie.tmdb.season > 0 ? movie.tmdb.season : 0;
  const slugPart = extractExplicitPartFromSlug(movie.slug);
  const explicitPart =
    tmdbSeason > 0
      ? tmdbSeason
      : slugPart ?? origin.explicitPart ?? name.explicitPart ?? null;

  return {
    slug: movie.slug,
    origin,
    name,
    explicitPart,
    year: movie.year > 1900 ? movie.year : 0,
    formatKind: inferFormatKind({
      source: movie.source,
      type: movie.type,
      episodeTotal: movie.episodeTotal,
      episodeCurrent: movie.episodeCurrent,
      servers: movie.servers,
    }),
    tmdbId: normalizeTmdbId(movie.tmdb?.id),
    tmdbType: movie.tmdb?.type || '',
    tmdbSeason,
    imdbId: normalizeImdbId(movie.imdbId),
  };
}

function extractTrailingSmallNumber(norm: string): { prefix: string; num: number } | null {
  const numMatch = norm.match(/^(.{3,}?)\s+(\d{1,2})$/);
  if (numMatch) {
    const n = Number.parseInt(numMatch[2], 10);
    if (n >= 2 && n <= 20) {
      return { prefix: numMatch[1].trim(), num: n };
    }
  }
  const romanMatch = norm.match(/^(.{3,}?)\s+(ii|iii|iv|v|vi|vii|viii|ix|x)$/);
  if (romanMatch) {
    const n = WORD_TO_NUM[romanMatch[2]];
    if (n && n >= 2) {
      return { prefix: romanMatch[1].trim(), num: n };
    }
  }
  return null;
}

function isTrailingNumberOnlyDiff(shorter: string, longer: string): boolean {
  if (!longer.startsWith(`${shorter} `)) return false;
  const tail = longer.slice(shorter.length + 1).trim();
  if (/^\d{1,2}$/.test(tail)) {
    const n = Number.parseInt(tail, 10);
    return n >= 2 && n <= 20;
  }
  return /^(?:ii|iii|iv|v|vi|vii|viii|ix|x)$/i.test(tail);
}

function isSafePartialTitleMatch(a: string, b: string): boolean {
  if (!a || !b || a === b) return false;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;

  // Prevent "Squid Game" matching "Squid Game 2" via startsWith
  if (isTrailingNumberOnlyDiff(shorter, longer)) return false;

  const wordCount = shorter.split(' ').filter(Boolean).length;
  if (shorter.length < 6 || (wordCount < 2 && shorter.length < 8)) {
    return false;
  }

  if (longer.startsWith(`${shorter} `)) {
    return true;
  }

  return longer.includes(shorter) && shorter.length / longer.length >= 0.6;
}

function hasTrailingNumberConflict(a: string, b: string): boolean {
  if (!a || !b || a === b) return false;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (isTrailingNumberOnlyDiff(shorter, longer)) return true;

  const trailA = extractTrailingSmallNumber(a);
  const trailB = extractTrailingSmallNumber(b);
  if (trailA && trailB && trailA.prefix === trailB.prefix && trailA.num !== trailB.num) {
    return true;
  }

  return false;
}

function wordOverlapScore(a: string, b: string): number {
  if (hasTrailingNumberConflict(a, b)) return 0;
  const wordsA = new Set(a.split(' ').filter((w) => w.length >= 2 || /^\d+$/.test(w)));
  const wordsB = new Set(b.split(' ').filter((w) => w.length >= 2 || /^\d+$/.test(w)));
  if (wordsA.size === 0 || wordsB.size === 0) return 0;

  let intersection = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) intersection += 1;
  }
  const union = new Set([...wordsA, ...wordsB]).size;
  return union > 0 ? intersection / union : 0;
}

function matchesWithPartTitle(targetForms: TitleForms, targetPart: number | null, candForms: TitleForms, candPart: number | null): boolean {
  if (!targetForms.baseNorm || !candForms.baseNorm) return false;

  if (targetPart !== null && targetPart >= 2 && candPart === null) {
    const trailing = extractTrailingSmallNumber(candForms.fullNorm);
    if (trailing && trailing.num === targetPart && trailing.prefix === targetForms.baseNorm) {
      return true;
    }
  }

  if (candPart !== null && candPart >= 2 && targetPart === null) {
    const trailing = extractTrailingSmallNumber(targetForms.fullNorm);
    if (trailing && trailing.num === candPart && trailing.prefix === candForms.baseNorm) {
      return true;
    }
  }

  return false;
}

function arePartsCompatible(target: MatchProfile, cand: MatchProfile): boolean {
  const tPart = target.explicitPart;
  const cPart = cand.explicitPart;

  if (tPart !== null && cPart !== null) {
    return tPart === cPart;
  }

  if (tPart !== null && tPart >= 2 && cPart === null) {
    // Allow if candidate encodes the part number directly as trailing number (e.g. "Squid Game 2")
    return (
      matchesWithPartTitle(target.origin, tPart, cand.origin, null) ||
      matchesWithPartTitle(target.name, tPart, cand.name, null)
    );
  }

  if (cPart !== null && cPart >= 2 && (tPart === null || tPart === 1)) {
    if (tPart === null) {
      const matchesTrailing =
        matchesWithPartTitle(target.origin, null, cand.origin, cPart) ||
        matchesWithPartTitle(target.name, null, cand.name, cPart);
      if (matchesTrailing) return true;
    }
    return false;
  }

  if (tPart === null && cPart === null) {
    if (
      hasTrailingNumberConflict(target.origin.fullNorm, cand.origin.fullNorm) ||
      hasTrailingNumberConflict(target.name.fullNorm, cand.name.fullNorm)
    ) {
      return false;
    }
  }

  return true;
}

function hasIdConflict(target: MatchProfile, cand: MatchProfile): { conflict: boolean; matched: boolean } {
  let matched = false;

  if (target.tmdbId && cand.tmdbId) {
    if (target.tmdbId !== cand.tmdbId) {
      return { conflict: true, matched: false };
    }
    matched = true;
  }

  if (target.tmdbType && cand.tmdbType && target.tmdbType !== cand.tmdbType) {
    return { conflict: true, matched: false };
  }

  if (target.imdbId && cand.imdbId) {
    if (target.imdbId !== cand.imdbId) {
      return { conflict: true, matched: false };
    }
    matched = true;
  }

  return { conflict: false, matched };
}

function hasSlugDetailConflict(target: MatchProfile, detail: Movie): boolean {
  const hasAnyTargetHint = Boolean(
    target.origin.fullNorm || target.name.fullNorm || target.tmdbId || target.imdbId
  );
  if (!hasAnyTargetHint) return false;

  const cand = buildProfileFromMovie(detail);

  const idCheck = hasIdConflict(target, cand);
  if (idCheck.conflict) return true;

  if (!arePartsCompatible(target, cand)) return true;

  if (target.formatKind !== 'unknown' && cand.formatKind !== 'unknown' && target.formatKind !== cand.formatKind) {
    return true;
  }

  if (target.year > 0 && cand.year > 0) {
    const yearDiff = Math.abs(target.year - cand.year);
    if (!idCheck.matched && yearDiff > 2) return true;
    if (idCheck.matched && yearDiff > 2 && target.explicitPart !== cand.explicitPart) return true;
  }

  if (idCheck.matched) return false;

  // Reject clear title mismatch when both sides provide comparable titles
  const titlePairs: Array<[TitleForms, TitleForms]> = [
    [target.origin, cand.origin],
    [target.name, cand.name],
    [target.origin, cand.name],
    [target.name, cand.origin],
  ];

  let comparableCount = 0;
  let anyOverlap = false;

  for (const [a, b] of titlePairs) {
    if (!a.baseNorm || !b.baseNorm) continue;
    comparableCount += 1;
    if (
      a.baseNorm === b.baseNorm ||
      a.fullNorm === b.fullNorm ||
      isSafePartialTitleMatch(a.baseNorm, b.baseNorm) ||
      wordOverlapScore(a.baseNorm, b.baseNorm) >= 0.45
    ) {
      anyOverlap = true;
      break;
    }
  }

  return comparableCount > 0 && !anyOverlap;
}

function scoreSearchCandidate(target: MatchProfile, candidate: Movie): number | null {
  const cand = buildProfileFromMovie(candidate);

  const idCheck = hasIdConflict(target, cand);
  if (idCheck.conflict) return null;

  if (!arePartsCompatible(target, cand)) return null;

  if (target.formatKind !== 'unknown' && cand.formatKind !== 'unknown' && target.formatKind !== cand.formatKind) {
    return null;
  }

  let yearDiff: number | null = null;
  if (target.year > 0 && cand.year > 0) {
    yearDiff = Math.abs(target.year - cand.year);
    if (!idCheck.matched && yearDiff > 1) return null;
    if (idCheck.matched && yearDiff > 2) return null;
  }

  // If both provide Latin originName and neither matches nor overlaps, do not falsely match on loose Vietnamese name
  if (
    !idCheck.matched &&
    target.origin.hasLatin &&
    cand.origin.hasLatin &&
    target.origin.baseNorm &&
    cand.origin.baseNorm
  ) {
    const exactOrTrailing =
      target.origin.baseNorm === cand.origin.baseNorm ||
      target.origin.fullNorm === cand.origin.fullNorm ||
      matchesWithPartTitle(target.origin, target.explicitPart, cand.origin, cand.explicitPart);
    const partial = isSafePartialTitleMatch(target.origin.baseNorm, cand.origin.baseNorm);
    const overlap = wordOverlapScore(target.origin.baseNorm, cand.origin.baseNorm);

    if (!exactOrTrailing && !partial && overlap < 0.45) {
      return null;
    }
  }

  let titleScore = 0;

  if (
    target.origin.baseNorm &&
    cand.origin.baseNorm &&
    (target.origin.baseNorm === cand.origin.baseNorm ||
      target.origin.fullNorm === cand.origin.fullNorm ||
      matchesWithPartTitle(target.origin, target.explicitPart, cand.origin, cand.explicitPart))
  ) {
    titleScore += 120;
  } else if (
    target.origin.baseNorm &&
    cand.origin.baseNorm &&
    isSafePartialTitleMatch(target.origin.baseNorm, cand.origin.baseNorm)
  ) {
    titleScore += 50;
  }

  if (
    target.name.baseNorm &&
    cand.name.baseNorm &&
    (target.name.baseNorm === cand.name.baseNorm ||
      target.name.fullNorm === cand.name.fullNorm ||
      matchesWithPartTitle(target.name, target.explicitPart, cand.name, cand.explicitPart))
  ) {
    titleScore += 95;
  } else if (
    target.name.baseNorm &&
    cand.name.baseNorm &&
    isSafePartialTitleMatch(target.name.baseNorm, cand.name.baseNorm)
  ) {
    titleScore += 40;
  }

  if (
    titleScore === 0 &&
    ((target.origin.baseNorm &&
      cand.name.baseNorm &&
      target.origin.baseNorm === cand.name.baseNorm) ||
      (target.name.baseNorm &&
        cand.origin.baseNorm &&
        target.name.baseNorm === cand.origin.baseNorm))
  ) {
    titleScore += 85;
  }

  if (!idCheck.matched && titleScore === 0) {
    return null;
  }

  let totalScore = titleScore;
  if (target.tmdbId && cand.tmdbId && target.tmdbId === cand.tmdbId) totalScore += 200;
  if (target.imdbId && cand.imdbId && target.imdbId === cand.imdbId) totalScore += 180;
  if (yearDiff === 0) totalScore += 30;
  else if (yearDiff === 1) totalScore += 12;
  if (target.explicitPart !== null && cand.explicitPart === target.explicitPart) totalScore += 20;
  if (target.formatKind !== 'unknown' && cand.formatKind === target.formatKind) totalScore += 10;

  return totalScore;
}

function buildSearchQueries(input: ExtraSourceResolveInput): string[] {
  const queries: string[] = [];
  const seen = new Set<string>();

  const pushQuery = (raw?: string) => {
    const q = (raw || '').replace(/\s+/g, ' ').trim();
    if (q.length < 2) return;
    const key = q.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    queries.push(q);
  };

  const cleanOrigin = stripBracketNoise(input.originName);
  if (cleanOrigin) {
    const noParensOrigin = cleanOrigin.replace(/[()[\]]/g, ' ').replace(/\s+/g, ' ').trim();
    pushQuery(noParensOrigin);

    const strippedPartOrigin = stripAllPartMarkers(cleanOrigin);
    pushQuery(strippedPartOrigin);

    // If title has subtitle after ":" or " - ", add main title as fallback
    const colonIdx = strippedPartOrigin.indexOf(':');
    if (colonIdx >= 4) {
      pushQuery(strippedPartOrigin.slice(0, colonIdx));
    }
  }

  const cleanName = stripBracketNoise(input.name);
  if (cleanName) {
    const noParensName = cleanName.replace(/[()[\]]/g, ' ').replace(/\s+/g, ' ').trim();
    pushQuery(noParensName);
    pushQuery(stripAllPartMarkers(cleanName));
  }

  return queries.slice(0, MAX_SEARCH_QUERIES);
}

interface RawV1Episode {
  name?: string;
  slug?: string;
  filename?: string;
  link_embed?: string;
  link_m3u8?: string;
}

interface RawV1Server {
  server_name?: string;
  server_data?: RawV1Episode[];
}

interface RawNguonCEpisode {
  name?: string;
  slug?: string;
  embed?: string;
  m3u8?: string;
}

interface RawNguonCServer {
  server_name?: string;
  items?: RawNguonCEpisode[];
}

function mapV1FallbackServers(
  episodes: RawV1Server[],
  defaultLabel: string,
  matchTokens: string[],
  suffixLabel: string
): ServerData[] {
  return episodes.map((s) => {
    let sName = s.server_name || defaultLabel;
    const lower = sName.toLowerCase();
    if (!matchTokens.some((tok) => lower.includes(tok))) {
      sName = `${sName} ${suffixLabel}`;
    }
    return {
      serverName: sName,
      episodes: (s.server_data || []).map((ep) => ({
        name: ep.name || '',
        slug: ep.slug || '',
        filename: ep.filename || '',
        linkEmbed: ep.link_embed || '',
        linkM3u8: ep.link_m3u8 || '',
      })),
    };
  });
}

async function fetchV1ProviderDetail(
  source: 'phimapi' | 'ophim',
  encodedSlug: string,
  fetchOptions: RequestInit & { next?: { revalidate: number } },
  timeoutMs: number
): Promise<ProviderDetailResult | null> {
  const isPhimApi = source === 'phimapi';
  const url = isPhimApi
    ? `https://phimapi.com/phim/${encodedSlug}`
    : `https://ophim1.com/phim/${encodedSlug}`;
  const defaultCdn = isPhimApi
    ? 'https://phimimg.com/upload/vod'
    : 'https://img.ophim.live/uploads/movies';

  const res = await fetch(url, {
    ...fetchOptions,
    headers: PROVIDER_FETCH_HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  const data = await res.json();
  if (!data || data.status === false || !Array.isArray(data.episodes)) return null;

  const cdn = data.pathImage ? String(data.pathImage).replace(/\/$/, '') : defaultCdn;
  const detail = data.movie ? mapMovieDetail(data.movie, data.episodes, cdn, source) : null;
  const servers: ServerData[] = detail?.servers
    ? detail.servers
    : mapV1FallbackServers(
        data.episodes as RawV1Server[],
        isPhimApi ? 'PhimAPI' : 'OPhim',
        isPhimApi ? ['phimapi', 'nguồn chính'] : ['ophim', 'nguồn phụ'],
        isPhimApi ? '(Nguồn Chính - PhimAPI)' : '(Nguồn Phụ - OPhim)'
      );
  return { detail, servers };
}

async function fetchProviderDetail(
  source: MovieSource,
  slug: string,
  fetchOptions: RequestInit & { next?: { revalidate: number } },
  timeoutMs: number
): Promise<ProviderDetailResult | null> {
  const encodedSlug = encodeURIComponent(slug);

  try {
    if (source === 'phimapi' || source === 'ophim') {
      return await fetchV1ProviderDetail(source, encodedSlug, fetchOptions, timeoutMs);
    }

    if (source === 'nguonc') {
      const res = await fetch(`https://phim.nguonc.com/api/film/${encodedSlug}`, {
        ...fetchOptions,
        headers: PROVIDER_FETCH_HEADERS,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (!data || data.status === false || !data.movie || !Array.isArray(data.movie.episodes)) {
        return null;
      }
      const servers: ServerData[] = (data.movie.episodes as RawNguonCServer[]).map((s) => {
        let sName = s.server_name || 'Nguồn C';
        if (!sName.toLowerCase().includes('nguồn c') && !sName.toLowerCase().includes('nguonc')) {
          sName = `${sName} (Nguồn C)`;
        }
        return {
          serverName: sName,
          episodes: Array.isArray(s.items)
            ? s.items.map((ep) => {
                const embedUrl = ep.embed || '';
                const explicitM3u8 = ep.m3u8 || '';
                return {
                  name: ep.name || 'Tập 1',
                  slug: ep.slug || 'tap-1',
                  filename: ep.name || '',
                  linkEmbed: embedUrl,
                  linkM3u8: extractM3u8FromEmbed(embedUrl, explicitM3u8),
                };
              })
            : [],
        };
      });
      const detail: Movie = {
        ...mapNguonCMovieFromList(data.movie),
        source: 'nguonc',
        servers,
      };
      return { detail, servers };
    }

    // VSMOV
    const res = await fetch(`https://vsmov.com/api/phim/${encodedSlug}`, {
      ...fetchOptions,
      headers: PROVIDER_FETCH_HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || data.status === false) return null;

    const episodesRaw = Array.isArray(data.episodes)
      ? (data.episodes as RawV1Server[])
      : Array.isArray(data.data?.episodes)
        ? (data.data.episodes as RawV1Server[])
        : null;
    if (!episodesRaw) return null;

    const servers: ServerData[] = episodesRaw.map((s) => {
      let sName = (s.server_name || 'VSMOV').replace(/[\r\n]+/g, ' ').trim();
      if (!sName.toLowerCase().includes('vsmov') && !sName.toLowerCase().includes('nguồn 4')) {
        sName = `${sName} (VSMOV)`;
      }
      const serverEpisodes = Array.isArray(s.server_data) ? s.server_data : [];
      return {
        serverName: sName,
        episodes: serverEpisodes.map((ep) => ({
          name: ep.name || 'Tập 1',
          slug: ep.slug || 'tap-1',
          filename: ep.filename || ep.name || '',
          linkEmbed: ep.link_embed || '',
          linkM3u8: ep.link_m3u8 || '',
        })),
      };
    });

    const movieRaw = data.movie || data.data?.movie || data.data;
    const detail: Movie | null = movieRaw
      ? { ...mapVsmovMovieFromList(movieRaw), source: 'vsmov', servers }
      : null;
    return { detail, servers };
  } catch {
    return null;
  }
}

const SEARCH_ENDPOINTS: Record<
  MovieSource,
  {
    buildUrl: (encodedKw: string) => string;
    mapList: (body: Record<string, unknown>) => ReturnType<typeof mapV1ListResponse>;
  }
> = {
  phimapi: {
    buildUrl: (kw) => `https://phimapi.com/v1/api/tim-kiem?keyword=${kw}&limit=24&page=1`,
    mapList: mapV1ListResponse,
  },
  ophim: {
    buildUrl: (kw) => `https://ophim1.com/v1/api/tim-kiem?keyword=${kw}&page=1`,
    mapList: mapV1ListResponse,
  },
  nguonc: {
    buildUrl: (kw) => `https://phim.nguonc.com/api/films/search?keyword=${kw}&page=1`,
    mapList: mapNguonCListResponse,
  },
  vsmov: {
    buildUrl: (kw) => `https://vsmov.com/api/tim-kiem?keyword=${kw}&limit=24&page=1`,
    mapList: mapVsmovListResponse,
  },
};

async function searchProviderMovies(
  source: MovieSource,
  keyword: string,
  fetchOptions: RequestInit & { next?: { revalidate: number } },
  timeoutMs: number
): Promise<Movie[]> {
  const { buildUrl, mapList } = SEARCH_ENDPOINTS[source];

  try {
    const res = await fetch(buildUrl(encodeURIComponent(keyword)), {
      ...fetchOptions,
      headers: PROVIDER_FETCH_HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as Record<string, unknown>;
    return mapList(data).items.map((item) => ({ ...item, source }));
  } catch {
    return [];
  }
}

async function resolvePhimApiByTmdb(
  target: MatchProfile,
  rejectedSlug: string | null,
  fetchOptions: RequestInit & { next?: { revalidate: number } },
  deadline: number
): Promise<ProviderDetailResult | null> {
  if (!target.tmdbId || !target.tmdbType) return null;
  const tmdbTimeout = Math.min(SEARCH_TIMEOUT_MS, deadline - Date.now());
  if (tmdbTimeout < MIN_STEP_BUDGET_MS) return null;

  try {
    const res = await fetch(`https://phimapi.com/tmdb/${target.tmdbType}/${target.tmdbId}`, {
      ...fetchOptions,
      headers: PROVIDER_FETCH_HEADERS,
      signal: AbortSignal.timeout(tmdbTimeout),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || data.status === false || !data.movie?.slug) return null;

    const candSlug = String(data.movie.slug);
    if (rejectedSlug && candSlug === rejectedSlug) return null;

    let candidateDetail: ProviderDetailResult | null = null;
    if (Array.isArray(data.episodes)) {
      const cdn = data.pathImage
        ? String(data.pathImage).replace(/\/$/, '')
        : 'https://phimimg.com/upload/vod';
      const detail = mapMovieDetail(data.movie, data.episodes, cdn, 'phimapi');
      candidateDetail = { detail, servers: detail.servers || [] };
    } else {
      const detailTimeout = Math.min(SEARCH_TIMEOUT_MS, deadline - Date.now());
      if (detailTimeout < MIN_STEP_BUDGET_MS) return null;
      candidateDetail = await fetchProviderDetail('phimapi', candSlug, fetchOptions, detailTimeout);
    }

    if (!candidateDetail || !hasPlayableServers(candidateDetail.servers)) return null;
    if (candidateDetail.detail && hasSlugDetailConflict(target, candidateDetail.detail)) {
      return null;
    }
    return candidateDetail;
  } catch {
    return null;
  }
}

async function resolveOneExtraSource(
  source: MovieSource,
  input: ExtraSourceResolveInput,
  target: MatchProfile,
  searchQueries: string[],
  fetchOptions: RequestInit & { next?: { revalidate: number } }
): Promise<ServerData[]> {
  const deadline = Date.now() + PROVIDER_TIME_BUDGET_MS;
  let rejectedSlug: string | null = null;

  // Kick off direct slug lookup and first search query in parallel so a 404/slow slug
  // doesn't eat the budget before search even starts.
  const slugTimeout = Math.min(DETAIL_TIMEOUT_MS, deadline - Date.now());
  const slugPromise: Promise<ProviderDetailResult | null> =
    slugTimeout >= MIN_STEP_BUDGET_MS
      ? fetchProviderDetail(source, input.slug, fetchOptions, slugTimeout)
      : Promise.resolve(null);

  const firstQuery = searchQueries[0];
  const firstSearchPromise: Promise<Movie[]> | null = firstQuery
    ? searchProviderMovies(
        source,
        firstQuery,
        fetchOptions,
        Math.min(SEARCH_TIMEOUT_MS, deadline - Date.now())
      ).catch(() => [])
    : null;

  // 1. Fast path: check direct slug lookup first (returns immediately on hit)
  const slugHit = await slugPromise;
  if (slugHit && hasPlayableServers(slugHit.servers)) {
    const conflict = slugHit.detail ? hasSlugDetailConflict(target, slugHit.detail) : false;
    if (!conflict) {
      return slugHit.servers;
    }
    rejectedSlug = input.slug;
  }

  // 2. PhimAPI bonus fast path by TMDB ID (useful when primary source is OPhim/NguồnC/VSMOV)
  if (source === 'phimapi' && target.tmdbId && target.tmdbType) {
    const tmdbHit = await resolvePhimApiByTmdb(
      target,
      rejectedSlug || (slugHit && !hasPlayableServers(slugHit.servers) ? input.slug : null),
      fetchOptions,
      deadline
    );
    if (tmdbHit) {
      return tmdbHit.servers;
    }
  }

  // 3. Search fallback: search primarily by English/origin name, then Vietnamese name
  if (searchQueries.length === 0) return [];

  const triedSlugs = new Set<string>();
  if (rejectedSlug) triedSlugs.add(rejectedSlug);
  if (slugHit && !hasPlayableServers(slugHit.servers)) triedSlugs.add(input.slug);

  for (let qIdx = 0; qIdx < searchQueries.length; qIdx++) {
    let candidates: Movie[];
    if (qIdx === 0 && firstSearchPromise) {
      candidates = await firstSearchPromise;
    } else {
      const searchTimeout = Math.min(SEARCH_TIMEOUT_MS, deadline - Date.now());
      if (searchTimeout < MIN_STEP_BUDGET_MS) break;
      candidates = await searchProviderMovies(source, searchQueries[qIdx], fetchOptions, searchTimeout);
    }
    if (candidates.length === 0) continue;

    const scored = candidates
      .filter((c) => c.slug && !triedSlugs.has(c.slug))
      .map((c) => ({ candidate: c, score: scoreSearchCandidate(target, c) }))
      .filter((entry): entry is { candidate: Movie; score: number } => entry.score !== null)
      .sort((a, b) => b.score - a.score);

    // Inspect top 2 matched candidates in case the first has 0 playable episodes or detail conflict
    for (const { candidate } of scored.slice(0, 2)) {
      const detailTimeout = Math.min(SEARCH_TIMEOUT_MS, deadline - Date.now());
      if (detailTimeout < MIN_STEP_BUDGET_MS) return [];

      triedSlugs.add(candidate.slug);
      const detailHit = await fetchProviderDetail(source, candidate.slug, fetchOptions, detailTimeout);
      if (!detailHit || !hasPlayableServers(detailHit.servers)) continue;
      if (detailHit.detail && hasSlugDetailConflict(target, detailHit.detail)) continue;
      return detailHit.servers;
    }
  }

  return [];
}

/**
 * Resolve backup/extra servers for a movie from all other providers.
 * Tries fast-path direct slug lookup first, then falls back to Search API
 * (prioritizing English/origin name, then Vietnamese name) with strict metadata matching.
 */
export async function resolveExtraSources(input: ExtraSourceResolveInput): Promise<ServerData[]> {
  if (!input.slug) return [];

  const primarySource: MovieSource =
    input.source && ALL_SOURCES.includes(input.source) ? input.source : 'phimapi';
  const targetSources = ALL_SOURCES.filter((s) => s !== primarySource);

  const fetchOptions = buildFetchOptions(input.fresh === true);
  const targetProfile = buildProfileFromInput(input);
  const searchQueries = buildSearchQueries(input);

  const settled = await Promise.allSettled(
    targetSources.map((src) =>
      resolveOneExtraSource(src, input, targetProfile, searchQueries, fetchOptions)
    )
  );

  const extraList: ServerData[] = [];
  const addedServerNames = new Set<string>();

  for (const result of settled) {
    if (result.status !== 'fulfilled' || !Array.isArray(result.value)) continue;
    for (const server of result.value) {
      if (!server.serverName || addedServerNames.has(server.serverName)) continue;
      if (!isPlayableServer(server)) continue;
      addedServerNames.add(server.serverName);
      extraList.push(server);
    }
  }

  return extraList;
}
