import { NextRequest, NextResponse } from 'next/server';
import { MovieSource, resolveExtraSources } from '@/lib/extraSources';

const VALID_SOURCES = new Set<MovieSource>(['phimapi', 'ophim', 'nguonc', 'vsmov']);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  const { slug } = await params;
  if (!slug) {
    return NextResponse.json([], { headers: CORS_HEADERS });
  }

  const sp = request.nextUrl.searchParams;
  const isFresh = sp.get('fresh') === '1';

  const rawSource = sp.get('source') as MovieSource | null;
  const source: MovieSource =
    rawSource && VALID_SOURCES.has(rawSource) ? rawSource : 'phimapi';

  const yearRaw = sp.get('year');
  const yearNum = yearRaw ? Number.parseInt(yearRaw, 10) : undefined;
  const seasonRaw = sp.get('tmdbSeason');
  const seasonNum = seasonRaw ? Number.parseInt(seasonRaw, 10) : undefined;
  const rawTmdbType = sp.get('tmdbType');
  const tmdbType =
    rawTmdbType === 'movie' || rawTmdbType === 'tv' ? rawTmdbType : undefined;

  const extraList = await resolveExtraSources({
    slug,
    source,
    name: sp.get('name')?.trim().slice(0, 150) || undefined,
    originName: sp.get('originName')?.trim().slice(0, 150) || undefined,
    year: yearNum && Number.isFinite(yearNum) ? yearNum : undefined,
    type: sp.get('type')?.trim().slice(0, 40) || undefined,
    tmdbId: sp.get('tmdbId')?.trim().slice(0, 40) || undefined,
    tmdbType,
    tmdbSeason:
      seasonNum && Number.isFinite(seasonNum) && seasonNum > 0 ? seasonNum : undefined,
    imdbId: sp.get('imdbId')?.trim().slice(0, 40) || undefined,
    fresh: isFresh,
  });

  return NextResponse.json(extraList, {
    headers: {
      ...CORS_HEADERS,
      'Cache-Control': isFresh
        ? 'no-store'
        : 'public, s-maxage=120, stale-while-revalidate=60',
    },
  });
}
