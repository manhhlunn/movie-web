import { NextRequest, NextResponse } from 'next/server';
import { supabase, isSupabaseConfigured } from '@/lib/supabase';

export interface HistoryPayload {
  userId?: string;
  source: string;
  slug: string;
  serverIndex?: number;
  serverName?: string | null;
  episodeIndex?: number;
  episodeSlug?: string | null;
  episodeName?: string | null;
  isLatestEpisode?: boolean;
  totalEpisodes?: number;
  position?: number;
  duration?: number;
  positionMs?: number;
  durationMs?: number;
  unit?: 'ms' | 's';
  movieName?: string | null;
  posterUrl?: string | null;
  thumbUrl?: string | null;
  resetPosition?: boolean;
}

const ALLOWED_SOURCES = new Set(['phimapi', 'ophim', 'nguonc', 'vsmov']);
const ALLOWED_CORS_ORIGIN = (process.env.HISTORY_CORS_ORIGIN || '*').trim() || '*';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': ALLOWED_CORS_ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

// Lightweight in-memory sliding-window rate limiter for write endpoints
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_WRITES = 90;
const writeRateMap = new Map<string, { count: number; resetAt: number }>();

function checkWriteRateLimit(request: NextRequest, userId: string): boolean {
  const now = Date.now();
  if (writeRateMap.size > 1000) {
    for (const [k, v] of writeRateMap.entries()) {
      if (v.resetAt <= now) writeRateMap.delete(k);
    }
  }

  const forwarded = request.headers.get('x-forwarded-for') || '';
  const ip = forwarded.split(',')[0]?.trim() || request.headers.get('x-real-ip') || 'unknown';
  const key = `${ip}:${userId}`;
  const entry = writeRateMap.get(key);

  if (!entry || entry.resetAt <= now) {
    writeRateMap.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }

  if (entry.count >= RATE_LIMIT_MAX_WRITES) {
    return false;
  }
  entry.count += 1;
  return true;
}

export function jsonWithCors(data: unknown, init?: ResponseInit) {
  return NextResponse.json(data, {
    ...init,
    headers: {
      ...CORS_HEADERS,
      'Cache-Control': 'no-store',
      ...(init?.headers || {}),
    },
  });
}

export function handleOptionsHistory() {
  return new NextResponse(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

function validateUserId(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const trimmed = String(raw).trim();
  if (trimmed.length < 2 || trimmed.length > 128) return null;
  // Disallow control characters
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
  return trimmed;
}

function sanitizeSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) return null;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
  return trimmed;
}

function sanitizeSource(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  return ALLOWED_SOURCES.has(lower) ? lower : null;
}

function sanitizeText(raw: unknown, maxLen: number): string | null {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str) return null;
  return str.slice(0, maxLen);
}

function sanitizeMediaUrl(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str || str.length > 1000) return null;
  // Reject dangerous URI schemes
  if (/^(javascript|vbscript|data):/i.test(str)) return null;
  if (str.startsWith('https://') || str.startsWith('http://') || str.startsWith('/')) {
    return str;
  }
  return null;
}

/**
 * Chuẩn hóa thời gian đầu vào khi POST sang mili-giây nguyên (Long).
 * - Nếu client gửi rõ `positionMs`/`durationMs` hoặc `unit: 'ms'`: tin tưởng tuyệt đối, không đoán.
 * - Nếu client cũ gửi `position`/`duration` không gắn đơn vị: dùng heuristic tương thích ngược.
 */
function normalizeIncomingToMilliseconds(rawPos: number, rawDur: number, hasExplicitMs: boolean) {
  const safePos = Number.isFinite(rawPos) ? Math.max(0, rawPos) : 0;
  const safeDur = Number.isFinite(rawDur) ? Math.max(0, rawDur) : 0;

  if (hasExplicitMs) {
    return {
      positionMs: Math.round(safePos),
      durationMs: Math.round(safeDur),
    };
  }

  const isSeconds =
    (safeDur > 0 && safeDur < 20000) ||
    (!Number.isInteger(safePos) && safePos > 0 && safePos < 86400) ||
    (safeDur === 0 && safePos > 0 && safePos < 1000);

  return {
    positionMs: isSeconds ? Math.round(safePos * 1000) : Math.round(safePos),
    durationMs: isSeconds ? Math.round(safeDur * 1000) : Math.round(safeDur),
  };
}

/**
 * Chuẩn hóa giá trị đọc ra từ DB:
 * DB đã lưu chuẩn mili-giây, tuyệt đối KHÔNG nhân 1000 lại đối với video ngắn < 20s.
 * Chỉ chuyển đổi nếu phát hiện bản ghi quá khứ có phần thập phân giây (vd: 125.43).
 */
function normalizeStoredRowMilliseconds(rawPos: number, rawDur: number) {
  const safePos = Number.isFinite(rawPos) ? Math.max(0, rawPos) : 0;
  const safeDur = Number.isFinite(rawDur) ? Math.max(0, rawDur) : 0;

  const isLegacyFloatSeconds =
    (!Number.isInteger(safePos) && safePos > 0 && safePos < 86400) ||
    (!Number.isInteger(safeDur) && safeDur > 0 && safeDur < 86400);

  if (isLegacyFloatSeconds) {
    return {
      positionMs: Math.round(safePos * 1000),
      durationMs: Math.round(safeDur * 1000),
    };
  }

  return {
    positionMs: Math.round(safePos),
    durationMs: Math.round(safeDur),
  };
}

export function formatHistoryRow(row: Record<string, unknown> | null | undefined) {
  if (!row) return null;
  const movieName = (row.movie_name || row.movieName || '') as string;
  const posterUrl = (row.poster_url || row.posterUrl || '') as string;
  const thumbUrl = (row.thumb_url || row.thumbUrl || posterUrl) as string;

  const rawPos = Number(row.position) || 0;
  const rawDur = Number(row.duration) || 0;
  const { positionMs, durationMs } = normalizeStoredRowMilliseconds(rawPos, rawDur);

  const userId = String(row.user_id || row.userId || row.sync_id || row.syncId || '');

  return {
    id: row.id,
    userId,
    syncId: userId, // Tương thích ngược cho client cũ
    slug: row.slug,
    source: row.source,
    serverIndex: row.server_index ?? row.serverIndex ?? 0,
    serverName: row.server_name ?? row.serverName ?? null,
    episodeIndex: row.episode_index ?? row.episodeIndex ?? 0,
    episodeSlug: row.episode_slug ?? row.episodeSlug ?? null,
    episodeName: row.episode_name ?? row.episodeName ?? null,
    isLatestEpisode: Boolean(row.is_latest_episode ?? row.isLatestEpisode ?? false),
    totalEpisodes: Number(row.total_episodes ?? row.totalEpisodes) || 0,
    position: positionMs,
    duration: durationMs,
    movieName,
    posterUrl,
    thumbUrl,
    createdAt: row.created_at || row.createdAt || null,
    updatedAt: row.updated_at || row.updatedAt || null,
  };
}

function isMissingColumnError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '').toLowerCase();
  return (
    code === 'PGRST204' ||
    code === '42703' ||
    msg.includes('schema cache') ||
    (msg.includes('column') && msg.includes('does not exist'))
  );
}

interface NormalizedUpsertRow {
  extended: Record<string, unknown>;
  legacy: Record<string, unknown>;
}

async function buildUpsertRow(
  userId: string,
  body: Record<string, unknown> | null | undefined
): Promise<NormalizedUpsertRow | { error: string }> {
  const b = body || {};
  const slug = sanitizeSlug(b.slug);
  const source = sanitizeSource(b.source);

  if (!slug || !source) {
    return {
      error: 'Thiếu hoặc sai định dạng thông tin bắt buộc: slug và source (phimapi|ophim|nguonc|vsmov).',
    };
  }

  const effectiveMovieName = sanitizeText(b.movieName ?? b.movie_name, 300);
  const effectivePosterUrl = sanitizeMediaUrl(b.posterUrl ?? b.poster_url);
  const effectiveThumbUrl = sanitizeMediaUrl(b.thumbUrl ?? b.thumb_url) || effectivePosterUrl;
  const effectiveServerIndex = Math.max(0, Math.floor(Number(b.serverIndex ?? b.server_index) || 0));
  const effectiveServerName = sanitizeText(b.serverName ?? b.server_name, 150);
  const effectiveEpisodeIndex = Math.max(
    0,
    Math.floor(Number(b.playerIndex ?? b.player_index ?? b.episodeIndex ?? b.episode_index) || 0)
  );
  const effectiveEpisodeSlug = sanitizeText(b.episodeSlug ?? b.episode_slug, 120);
  const effectiveEpisodeName = sanitizeText(b.episodeName ?? b.episode_name, 120);
  const effectiveIsLatestEpisode = Boolean(b.isLatestEpisode ?? b.is_latest_episode ?? false);
  const effectiveTotalEpisodes = Math.max(
    0,
    Math.floor(Number(b.totalEpisodes ?? b.total_episodes) || 0)
  );

  const hasExplicitMs =
    b.positionMs !== undefined ||
    b.position_ms !== undefined ||
    b.unit === 'ms';
  const rawPos = Number(b.positionMs ?? b.position_ms ?? b.position) || 0;
  const rawDur = Number(b.durationMs ?? b.duration_ms ?? b.duration) || 0;

  const { positionMs: effectivePosition, durationMs: effectiveDuration } =
    normalizeIncomingToMilliseconds(rawPos, rawDur, hasExplicitMs);

  let finalPosition = Math.max(0, effectivePosition);
  let finalDuration = Math.max(0, effectiveDuration);

  // BẢO VỆ TIẾN ĐỘ: Nếu client gửi vị trí <= 0, giữ lại tiến độ cũ nếu cùng serverIndex và episodeIndex
  // (trừ khi client chủ động resetPosition, ví dụ chuyển sang Iframe).
  if (finalPosition <= 0 && !b.resetPosition && supabase) {
    const { data: existing } = await supabase
      .from('watch_history')
      .select('position, duration, episode_index, server_index')
      .eq('user_id', userId)
      .eq('slug', slug)
      .maybeSingle();

    if (
      existing &&
      Number(existing.position) > 0 &&
      existing.episode_index === effectiveEpisodeIndex &&
      existing.server_index === effectiveServerIndex
    ) {
      const stored = normalizeStoredRowMilliseconds(
        Number(existing.position) || 0,
        Number(existing.duration) || 0
      );
      finalPosition = stored.positionMs;
      finalDuration = stored.durationMs || finalDuration;
    }
  }

  const updatedAt =
    typeof b.updatedAt === 'string' && !Number.isNaN(Date.parse(b.updatedAt))
      ? new Date(b.updatedAt).toISOString()
      : new Date().toISOString();

  const legacy: Record<string, unknown> = {
    user_id: userId,
    slug,
    source,
    server_index: effectiveServerIndex,
    episode_index: effectiveEpisodeIndex,
    position: finalPosition,
    duration: finalDuration,
    movie_name: effectiveMovieName,
    poster_url: effectivePosterUrl,
    thumb_url: effectiveThumbUrl,
    updated_at: updatedAt,
  };

  const extended: Record<string, unknown> = {
    ...legacy,
    server_name: effectiveServerName,
    episode_slug: effectiveEpisodeSlug,
    episode_name: effectiveEpisodeName,
    is_latest_episode: effectiveIsLatestEpisode,
    total_episodes: effectiveTotalEpisodes,
  };

  return { extended, legacy };
}

export async function handleGetHistory(
  request: NextRequest,
  explicitUserId?: string,
  includeUserIdInResponse = false
) {
  try {
    const { searchParams } = new URL(request.url);
    const rawUserId =
      explicitUserId ??
      searchParams.get('userId') ??
      searchParams.get('id') ??
      searchParams.get('syncId') ??
      searchParams.get('deviceId');
    const userId = validateUserId(rawUserId);

    if (!userId) {
      return jsonWithCors(
        { success: false, error: 'Thiếu hoặc sai định dạng userId (2–128 ký tự).' },
        { status: 400 }
      );
    }

    if (!isSupabaseConfigured || !supabase) {
      return jsonWithCors({
        success: false,
        warning: 'Supabase chưa được cấu hình biến môi trường trên server (.env.local).',
        items: [],
      });
    }

    const slug = sanitizeSlug(searchParams.get('slug'));
    const limit = Math.min(100, Math.max(1, Number(searchParams.get('limit')) || 50));

    if (slug) {
      const { data, error } = await supabase
        .from('watch_history')
        .select('*')
        .eq('user_id', userId)
        .eq('slug', slug)
        .maybeSingle();

      if (error) {
        console.error('[API History] Error fetching single history item:', error);
        return jsonWithCors({ success: false, error: error.message }, { status: 500 });
      }

      return jsonWithCors({
        success: true,
        ...(includeUserIdInResponse ? { userId } : {}),
        item: formatHistoryRow(data),
      });
    }

    const { data, error } = await supabase
      .from('watch_history')
      .select('*')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(limit);

    if (error) {
      console.error('[API History] Error fetching history list:', error);
      return jsonWithCors({ success: false, error: error.message }, { status: 500 });
    }

    return jsonWithCors({
      success: true,
      ...(includeUserIdInResponse ? { userId } : {}),
      items: (data || []).map(formatHistoryRow),
    });
  } catch (err: unknown) {
    console.error('[API History] Internal Server Error:', err);
    const message = err instanceof Error ? err.message : 'Internal Server Error';
    return jsonWithCors(
      { success: false, error: message },
      { status: 500 }
    );
  }
}

export async function handlePostHistory(
  request: NextRequest,
  explicitUserId?: string,
  includeUserIdInResponse = false
) {
  try {
    const body = (await request.json()) as Record<string, unknown> | null;
    const rawUserId =
      explicitUserId ??
      body?.userId ??
      body?.id ??
      body?.syncId ??
      body?.deviceId;
    const userId = validateUserId(rawUserId);

    if (!userId) {
      return jsonWithCors(
        { success: false, error: 'Thiếu hoặc sai định dạng userId (2–128 ký tự).' },
        { status: 400 }
      );
    }

    if (!checkWriteRateLimit(request, userId)) {
      return jsonWithCors(
        { success: false, error: 'Quá nhiều yêu cầu lưu lịch sử. Vui lòng thử lại sau ít phút.' },
        { status: 429 }
      );
    }

    if (!isSupabaseConfigured || !supabase) {
      return jsonWithCors({
        success: false,
        warning: 'Supabase chưa được cấu hình biến môi trường trên server (.env.local).',
        savedLocalOnly: true,
      });
    }

    // Hỗ trợ Batch Upsert (vd: đồng bộ lịch sử cục bộ lên Cloud trong 1 request)
    if (Array.isArray(body?.items)) {
      const rawItems = body.items.slice(0, 50);
      const dedupMap = new Map<string, NormalizedUpsertRow>();

      for (const item of rawItems) {
        const built = await buildUpsertRow(userId, item as Record<string, unknown>);
        if ('error' in built) continue;
        const slugKey = String(built.legacy.slug);
        if (!dedupMap.has(slugKey)) {
          dedupMap.set(slugKey, built);
        }
      }

      const rows = Array.from(dedupMap.values());
      if (rows.length === 0) {
        return jsonWithCors({
          success: true,
          ...(includeUserIdInResponse ? { userId } : {}),
          items: [],
          syncedCount: 0,
        });
      }

      const skipExisting = Boolean(body?.skipExisting);
      const upsertOptions = {
        onConflict: 'user_id,slug',
        ...(skipExisting ? { ignoreDuplicates: true } : {}),
      };

      let { data, error } = await supabase
        .from('watch_history')
        .upsert(rows.map((r) => r.extended), upsertOptions)
        .select();

      let schemaOutdated = false;
      if (error && isMissingColumnError(error)) {
        schemaOutdated = true;
        console.warn(
          '[API History] Bảng watch_history chưa có các cột mới (is_latest_episode, total_episodes, episode_slug...). Vui lòng chạy lại supabase_schema.sql. Tự động fallback schema cũ.'
        );
        const retry = await supabase
          .from('watch_history')
          .upsert(rows.map((r) => r.legacy), upsertOptions)
          .select();
        data = retry.data;
        error = retry.error;
      }

      if (error) {
        console.error('[API History] Error batch upserting watch history:', error);
        return jsonWithCors({ success: false, error: error.message }, { status: 500 });
      }

      return jsonWithCors({
        success: true,
        ...(includeUserIdInResponse ? { userId } : {}),
        ...(schemaOutdated ? { schemaOutdated: true } : {}),
        syncedCount: data?.length ?? rows.length,
        items: (data || []).map(formatHistoryRow),
      });
    }

    // Single item Upsert
    const built = await buildUpsertRow(userId, body);
    if ('error' in built) {
      return jsonWithCors({ success: false, error: built.error }, { status: 400 });
    }

    let { data, error } = await supabase
      .from('watch_history')
      .upsert(built.extended, { onConflict: 'user_id,slug' })
      .select()
      .single();

    let schemaOutdated = false;
    if (error && isMissingColumnError(error)) {
      schemaOutdated = true;
      console.warn(
        '[API History] Bảng watch_history chưa có các cột mới (is_latest_episode, total_episodes, episode_slug...). Vui lòng chạy lại supabase_schema.sql. Tự động fallback schema cũ.'
      );
      const retry = await supabase
        .from('watch_history')
        .upsert(built.legacy, { onConflict: 'user_id,slug' })
        .select()
        .single();
      data = retry.data;
      error = retry.error;
    }

    if (error) {
      console.error('[API History] Error upserting watch history:', error);
      return jsonWithCors({ success: false, error: error.message }, { status: 500 });
    }

    return jsonWithCors({
      success: true,
      ...(includeUserIdInResponse ? { userId } : {}),
      ...(schemaOutdated ? { schemaOutdated: true } : {}),
      data: formatHistoryRow(data),
    });
  } catch (err: unknown) {
    console.error('[API History] Internal Server Error:', err);
    const message = err instanceof Error ? err.message : 'Internal Server Error';
    return jsonWithCors(
      { success: false, error: message },
      { status: 500 }
    );
  }
}

export async function handleDeleteHistory(
  request: NextRequest,
  explicitUserId?: string,
  includeUserIdInResponse = false
) {
  try {
    const { searchParams } = new URL(request.url);
    const rawUserId =
      explicitUserId ??
      searchParams.get('userId') ??
      searchParams.get('id') ??
      searchParams.get('syncId') ??
      searchParams.get('deviceId');
    const userId = validateUserId(rawUserId);

    if (!userId) {
      return jsonWithCors(
        { success: false, error: 'Thiếu hoặc sai định dạng userId (2–128 ký tự).' },
        { status: 400 }
      );
    }

    if (!checkWriteRateLimit(request, userId)) {
      return jsonWithCors(
        { success: false, error: 'Quá nhiều yêu cầu. Vui lòng thử lại sau ít phút.' },
        { status: 429 }
      );
    }

    if (!isSupabaseConfigured || !supabase) {
      return jsonWithCors({
        success: false,
        warning: 'Supabase chưa được cấu hình biến môi trường trên server (.env.local).',
      });
    }

    const slug = sanitizeSlug(searchParams.get('slug'));
    let query = supabase.from('watch_history').delete().eq('user_id', userId);
    if (slug) {
      query = query.eq('slug', slug);
    }

    const { error } = await query;
    if (error) {
      console.error('[API History] Error deleting history:', error);
      return jsonWithCors({ success: false, error: error.message }, { status: 500 });
    }

    return jsonWithCors({
      success: true,
      ...(includeUserIdInResponse ? { userId } : {}),
    });
  } catch (err: unknown) {
    console.error('[API History] Internal Server Error:', err);
    const message = err instanceof Error ? err.message : 'Internal Server Error';
    return jsonWithCors(
      { success: false, error: message },
      { status: 500 }
    );
  }
}
