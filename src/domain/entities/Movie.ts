/**
 * Domain Entities — Clean, framework-agnostic data structures
 * representing the core business objects of the application.
 */

export interface Category {
  id: string;
  name: string;
  slug: string;
}

export interface Country {
  id: string;
  name: string;
  slug: string;
}

export interface FilterOption {
  _id?: string;
  name: string;
  slug: string;
}

export interface Episode {
  name: string;
  slug: string;
  filename: string;
  linkEmbed: string;
  linkM3u8: string;
}

export interface ServerData {
  serverName: string;
  episodes: Episode[];
}

export interface Movie {
  id: string;
  name: string;
  slug: string;
  originName: string;
  type: 'single' | 'series' | 'hoathinh' | 'tvshows';
  posterUrl: string;
  thumbUrl: string;
  year: number;
  quality: string;
  lang: string;
  episodeCurrent: string;
  episodeTotal: string;
  showtimes?: string;
  time: string;
  description: string;
  categories: Category[];
  countries: Country[];
  actors: string[];
  directors: string[];
  tmdbVoteAverage: number;
  imdbRating: number;
  imdbId: string;
  imdbVoteCount: number;
  tmdb?: {
    type: 'movie' | 'tv';
    id: string;
    season?: number;
    voteAverage?: number;
    voteCount?: number;
  };
  /** Only available in detail responses */
  servers?: ServerData[];
  /** Trailer URL if available */
  trailerUrl?: string;
  /** Last modified timestamp */
  modifiedTime?: string;
  /** Primary source tag */
  source?: 'ophim' | 'phimapi' | 'nguonc' | 'vsmov';
  /** Watch progress fields */
  movieName?: string;
  serverIndex?: number;
  serverName?: string;
  episodeIndex?: number;
  lastEpisodeSlug?: string;
  lastEpisodeName?: string;
  /** Playback position in seconds (normalized across Local and Cloud modes) */
  lastTime?: number;
  /** Playback duration in seconds (normalized across Local and Cloud modes) */
  lastDuration?: number;
  /** True if the watched episode was the latest available episode when saved */
  isLatestEpisode?: boolean;
  /** Total episodes available on the active server when saved */
  totalEpisodes?: number;
  /** ISO timestamp or epoch ms of when this movie was last watched */
  watchedAt?: string;
  /** Runtime flag populated by episode-update checker when a newer episode is released */
  hasNewEpisode?: boolean;
  /** Name of the newly released latest episode (e.g. "Tập 12") */
  latestEpisodeName?: string;
  /** Slug of the newly released latest episode */
  latestEpisodeSlug?: string;
}

export interface MovieListResult {
  items: Movie[];
  pagination: {
    totalItems: number;
    totalItemsPerPage: number;
    currentPage: number;
    totalPages: number;
  };
  /** CDN base URL for images */
  cdnImageDomain: string;
}
