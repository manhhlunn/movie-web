/**
 * Utility functions for episode slug normalization and matching.
 * Handles Vietnamese accents, URL encoding, case variations, and prefix variations:
 * e.g., 'T%E1%BA%ADp%2003', 'Tập 03', 'tap-03', 'tap-3', 'ep-03', '03', 'full', 'tap-full'.
 */

export function normalizeEpisodeSlug(raw?: string | null): string {
  if (!raw) return '';
  let s = String(raw).trim();
  try {
    s = decodeURIComponent(s);
  } catch {
    // If malformed URI, continue with original
  }
  // Strip Vietnamese diacritics / accents
  s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  s = s.toLowerCase().trim();
  // Strip prefix like "tap-", "tap ", "ep-", "ep ", "episode ", "t-"
  s = s.replace(/^(tap|ep|episode|t)[\s\-_]*/i, '');
  // Strip leading zeroes e.g. "03" -> "3" (unless it's just "0")
  if (/^0+[1-9]/.test(s)) {
    s = s.replace(/^0+/, '');
  }
  return s.trim();
}

export function isEpisodeMatch(
  ep1?: string | null,
  ep2?: string | null,
  isSingleMovie = false
): boolean {
  if (!ep1 && !ep2) return true;
  if (isSingleMovie) return true;
  if (ep1 === ep2) return true;

  const n1 = normalizeEpisodeSlug(ep1);
  const n2 = normalizeEpisodeSlug(ep2);

  if (n1 === n2) return true;

  // Single movie aliases: "full", "1", "tap-1", "tap-full", ""
  const isFullOrSingle1 = n1 === 'full' || n1 === '1' || n1 === '';
  const isFullOrSingle2 = n2 === 'full' || n2 === '1' || n2 === '';
  if (isFullOrSingle1 && isFullOrSingle2) return true;

  return false;
}

interface MovieWithServersLike {
  type?: string;
  episodeCurrent?: string;
  episodeTotal?: string;
  servers?: Array<{
    serverName?: string;
    episodes?: Array<{ name?: string; slug?: string }>;
  }>;
}

/**
 * Lấy episodeSlug trực tiếp từ thông tin chi tiết phim (detail) + serverIndex + episodeIndex
 */
export function getEpisodeSlugFromDetail(
  movie?: MovieWithServersLike | null,
  serverIndex = 0,
  episodeIndex = 0,
  serverName?: string | null
): string {
  if (!movie || !movie.servers || !movie.servers.length) {
    return 'tap-1';
  }
  let server =
    serverName
      ? movie.servers.find((s) => s?.serverName === serverName)
      : undefined;
  if (!server) {
    const sIdx = Math.max(0, Math.min(Number(serverIndex) || 0, movie.servers.length - 1));
    server = movie.servers[sIdx];
  }
  if (!server || !server.episodes || !server.episodes.length) {
    return 'tap-1';
  }
  const epIdx = Math.max(0, Math.min(Number(episodeIndex) || 0, server.episodes.length - 1));
  const episode = server.episodes[epIdx];
  return episode?.slug || episode?.name || 'tap-1';
}

/**
 * Trích xuất số tập dạng số học từ slug hoặc tên tập (vd: "tap-08" -> 8, "Tập 12" -> 12).
 * Trả về null nếu là phim lẻ ("Full", "HD", "Trailer"...) hoặc không có chữ số.
 */
export function extractEpisodeNumber(raw?: string | null): number | null {
  if (!raw) return null;
  const normalized = normalizeEpisodeSlug(raw);
  if (!normalized || normalized === 'full' || normalized === 'hd' || normalized === 'cam' || normalized === 'trailer') {
    return null;
  }
  const directNum = normalized.match(/^(\d+(?:\.\d+)?)$/);
  if (directNum) return parseFloat(directNum[1]);

  const embedded = normalized.match(/(\d+(?:\.\d+)?)/);
  if (embedded) return parseFloat(embedded[1]);
  return null;
}

/**
 * Tìm tập mới nhất trong danh sách tập của 1 server (hỗ trợ cả sắp xếp tăng dần lẫn giảm dần).
 */
export function getLatestEpisodeInServer(episodes?: Array<{ name?: string; slug?: string }> | null): {
  episode: { name?: string; slug?: string } | null;
  index: number;
  order: 'asc' | 'desc';
} {
  if (!Array.isArray(episodes) || episodes.length === 0) {
    return { episode: null, index: -1, order: 'asc' };
  }
  if (episodes.length === 1) {
    return { episode: episodes[0], index: 0, order: 'asc' };
  }

  const firstNum = extractEpisodeNumber(episodes[0]?.name || episodes[0]?.slug);
  const lastNum = extractEpisodeNumber(
    episodes[episodes.length - 1]?.name || episodes[episodes.length - 1]?.slug
  );

  if (firstNum !== null && lastNum !== null && firstNum > lastNum) {
    return { episode: episodes[0], index: 0, order: 'desc' };
  }
  return { episode: episodes[episodes.length - 1], index: episodes.length - 1, order: 'asc' };
}

/**
 * Kiểm tra liệu một bộ phim có phải phim lẻ đã hoàn tất (không có tập tiếp theo) hay không.
 */
export function isSingleCompletedMovie(
  movie?: { type?: string; episodeCurrent?: string; episodeTotal?: string } | null,
  episodes?: Array<{ name?: string; slug?: string }> | null
): boolean {
  const count = Array.isArray(episodes) ? episodes.length : 0;
  if (count > 1) return false;

  if (movie?.type === 'single') {
    return true;
  }

  if (count === 1) {
    const epNorm = normalizeEpisodeSlug(episodes?.[0]?.slug || episodes?.[0]?.name);
    if (epNorm === 'full' || epNorm === 'hd') return true;
  }

  return false;
}

/**
 * Tính toán metadata tập đang xem để lưu vào lịch sử:
 * - isLatestEpisode: TRUE nếu tập đang xem là tập mới nhất trên server hiện tại (dành cho phim nhiều tập/đang ra)
 * - totalEpisodes: Tổng số tập hiện có trên server đang xem
 * - episodeSlug / episodeName / serverName: Thông tin chính xác để khôi phục & hiển thị
 */
export function computeWatchedEpisodeMeta(
  movie?: MovieWithServersLike | null,
  serverIndex = 0,
  episodeIndex = 0,
  fallbackEpisodeSlug?: string
): {
  isLatestEpisode: boolean;
  totalEpisodes: number;
  episodeSlug: string;
  episodeName: string;
  serverName?: string;
} {
  const servers = Array.isArray(movie?.servers) ? movie.servers : [];
  const safeServerIdx = servers.length > 0 ? Math.max(0, Math.min(serverIndex, servers.length - 1)) : 0;
  const server = servers[safeServerIdx];
  const episodes: Array<{ name?: string; slug?: string }> = Array.isArray(server?.episodes)
    ? server.episodes
    : [];

  const totalEpisodes = episodes.length;
  const safeEpIdx =
    totalEpisodes > 0 ? Math.max(0, Math.min(episodeIndex, totalEpisodes - 1)) : 0;
  const currentEp = episodes[safeEpIdx];

  const episodeSlug = currentEp?.slug || fallbackEpisodeSlug || `tap-${safeEpIdx + 1}`;
  const episodeName = currentEp?.name || '';
  const serverName = server?.serverName || undefined;

  if (totalEpisodes === 0 || isSingleCompletedMovie(movie, episodes)) {
    return {
      isLatestEpisode: false,
      totalEpisodes,
      episodeSlug,
      episodeName,
      serverName,
    };
  }

  const latest = getLatestEpisodeInServer(episodes);
  const isLatest =
    latest.index === safeEpIdx ||
    Boolean(
      latest.episode &&
        (isEpisodeMatch(latest.episode.slug, episodeSlug) ||
          (episodeName && isEpisodeMatch(latest.episode.name, episodeName)))
    );

  return {
    isLatestEpisode: isLatest,
    totalEpisodes,
    episodeSlug,
    episodeName,
    serverName,
  };
}

/**
 * Định dạng nhãn hiển thị tên tập phim gọn gàng (vd: "tap-08" -> "Tập 8", "full" -> "Full", "Tập 08" -> "Tập 8").
 */
export function formatEpisodeLabel(nameOrSlug?: string | null, episodeIndex?: number): string {
  if (nameOrSlug) {
    const trimmed = String(nameOrSlug).trim();
    if (/^full$/i.test(trimmed) || /^tap[-_\s]*full$/i.test(trimmed)) {
      return 'Full';
    }
    if (/^(tập|tap)\s+/i.test(trimmed)) {
      const rest = trimmed.replace(/^(tập|tap)\s+/i, '').trim();
      const cleaned = /^0+[1-9]/.test(rest) ? rest.replace(/^0+/, '') : rest;
      return `Tập ${cleaned}`;
    }
    const clean = trimmed
      .replace(/^tap[-_]?/i, '')
      .replace(/^ep[-_]?/i, '')
      .replace(/^0+([1-9])/, '$1');
    if (!clean) return 'Full';
    if (/^full$/i.test(clean)) return 'Full';
    // Nếu là tên tập đặc biệt không bắt đầu bằng chữ số (vd: OVA, Special, HD, CAM, Trailer), giữ nguyên nhãn
    if (!/^\d/.test(clean)) return trimmed;
    return `Tập ${clean}`;
  }
  if (typeof episodeIndex === 'number' && episodeIndex >= 0) {
    return `Tập ${episodeIndex + 1}`;
  }
  return '';
}
