import { NextRequest, NextResponse } from 'next/server';
import {
  resolveSeriesSchedule,
  type SeriesScheduleInput,
} from '@/lib/seriesSchedule';

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;

  try {
    const yearRaw = sp.get('year');
    const yearNum = yearRaw ? Number.parseInt(yearRaw, 10) : undefined;
    const seasonRaw = sp.get('tmdbSeason');
    const seasonNum = seasonRaw ? Number.parseInt(seasonRaw, 10) : undefined;
    const countriesRaw = sp.get('countries');
    const tmdbTypeParam = sp.get('tmdbType');

    const input: SeriesScheduleInput = {
      name: sp.get('name')?.trim() || undefined,
      originName: sp.get('originName')?.trim() || undefined,
      year: Number.isFinite(yearNum) ? yearNum : undefined,
      type: sp.get('type')?.trim() || undefined,
      countries: countriesRaw
        ? countriesRaw
            .split(',')
            .map((c) => c.trim())
            .filter(Boolean)
        : undefined,
      episodeTotal: sp.get('episodeTotal')?.trim() || undefined,
      episodeCurrent: sp.get('episodeCurrent')?.trim() || undefined,
      showtimes: sp.get('showtimes')?.trim() || undefined,
      tmdbId: sp.get('tmdbId')?.trim() || undefined,
      tmdbType:
        tmdbTypeParam === 'tv' || tmdbTypeParam === 'movie'
          ? tmdbTypeParam
          : undefined,
      tmdbSeason:
        Number.isFinite(seasonNum) && (seasonNum as number) > 0
          ? seasonNum
          : undefined,
      mdlPath: sp.get('mdlPath')?.trim() || undefined,
    };

    if (!input.name && !input.originName && !input.tmdbId) {
      return NextResponse.json(
        {
          ok: false,
          maxEpisodes: null,
          weeklySchedule: null,
          weekdays: [],
          status: 'unknown',
          nextEpisode: null,
        },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const result = await resolveSeriesSchedule(input);

    return NextResponse.json(result, {
      status: 200,
      headers: {
        'Cache-Control':
          'public, max-age=1800, s-maxage=21600, stale-while-revalidate=21600',
      },
    });
  } catch (err) {
    console.error('[api/movies/[slug]/schedule] unexpected error:', err);
    return NextResponse.json(
      {
        ok: false,
        maxEpisodes: null,
        weeklySchedule: null,
        weekdays: [],
        status: 'unknown',
        nextEpisode: null,
      },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
