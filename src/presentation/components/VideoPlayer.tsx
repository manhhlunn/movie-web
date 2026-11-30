'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type Hls from 'hls.js';
import {
  Play,
  Pause,
  Volume2,
  VolumeX,
  Maximize,
  Minimize,
  Settings,
  Loader2,
  RotateCw,
  Rewind,
  FastForward,
  PictureInPicture,
  AlertTriangle,
  RefreshCw,
  ExternalLink,
  Tv,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  addToHistory,
  suppressNextHistoryCleanupSave,
  isHistoryCleanupSaveSuppressed,
  clearHistoryCleanupSaveSuppression,
} from '@/lib/userStore';
import { getUserId, fetchUserHistory } from '@/lib/syncHistory';
import { computeWatchedEpisodeMeta, isEpisodeMatch } from '@/lib/episodeUtils';
import { cloudMsToSeconds } from '@/lib/historyMapper';
import { useRouter } from 'next/navigation';
import { useVideoHotkeys } from '@/presentation/hooks/useVideoHotkeys';
import { QualitySelector } from '@/presentation/components/player/QualitySelector';
import { VideoSettingsModal } from '@/presentation/components/player/VideoSettingsModal';
import { AdSkipOverlay, AdSkippedToast } from '@/presentation/components/player/AdSkipOverlay';
import {
  AdRange,
  FragmentLike,
  areAdRangesChanged,
  extractAdRangesFromFragments,
  findAdRangeForFragment,
  getSkipTargetForAdRange,
  isAdSegment,
} from '@/lib/adDetection';

interface VideoPlayerProps {
  linkM3u8?: string;
  linkEmbed?: string;
  title?: string;
  poster?: string;
  movieSlug?: string;
  episodeSlug?: string;
  serverIndex?: number;
  episodeIndex?: number;
  source?: string;
  movie?: any;
  nextEpisodeUrl?: string;
  onNextEpisode?: () => void;
  isHistorySaveReady?: boolean;
  serverSwitchToken?: number;
}

interface PlaybackSnapshot {
  movieSlug: string;
  episodeSlug: string;
  serverIndex: number;
  episodeIndex: number;
  time: number;
  duration: number;
  isIframe: boolean;
}

/**
 * Lưu tiến độ xem phim vào localStorage (khi chưa đăng nhập ID) và đồng bộ lịch sử.
 */
function persistWatchProgress({
  movie,
  movieSlug,
  episodeSlug,
  serverIndex,
  episodeIndex,
  source,
  time,
  duration,
  force = false,
  allowZeroPosition = false,
  resetPosition = false,
}: {
  movie: any;
  movieSlug: string;
  episodeSlug: string;
  serverIndex: number;
  episodeIndex: number;
  source?: string;
  time: number;
  duration: number;
  force?: boolean;
  allowZeroPosition?: boolean;
  resetPosition?: boolean;
}) {
  const meta =
    movie && Array.isArray(movie.servers) && movie.servers.length > 0
      ? computeWatchedEpisodeMeta(movie, serverIndex, episodeIndex, episodeSlug)
      : null;

  if (!getUserId()) {
    try {
      localStorage.setItem(
        `watch-progress-${movieSlug}`,
        JSON.stringify({
          episodeSlug: meta?.episodeSlug || episodeSlug,
          episodeName: meta?.episodeName || undefined,
          serverIndex,
          serverName: meta?.serverName || undefined,
          episodeIndex,
          isLatestEpisode: meta?.isLatestEpisode ?? false,
          totalEpisodes: meta?.totalEpisodes ?? 0,
          time,
          duration,
          updatedAt: Date.now(),
        })
      );
    } catch {}
  }

  if (!movie) return;
  const movieWithSource = source && !movie.source ? { ...movie, source } : movie;
  addToHistory(
    movieWithSource,
    meta?.episodeSlug || episodeSlug,
    time,
    duration,
    serverIndex,
    episodeIndex,
    force,
    {
      allowZeroPosition,
      resetPosition,
      ...(meta
        ? {
            isLatestEpisode: meta.isLatestEpisode,
            totalEpisodes: meta.totalEpisodes,
            serverName: meta.serverName,
            episodeName: meta.episodeName || undefined,
          }
        : {}),
    }
  );
}

function isIOSDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

async function fetchAdRangesForNative(url: string): Promise<AdRange[]> {
  try {
    const res = await fetch(url);
    if (!res.ok) return [];
    const text = await res.text();
    const lines = text.split(/\r?\n/);
    
    // Check if master playlist
    const masterInf = lines.findIndex(l => l.startsWith('#EXT-X-STREAM-INF'));
    if (masterInf !== -1) {
      for (let i = masterInf + 1; i < lines.length; i++) {
        const sub = lines[i].trim();
        if (sub && !sub.startsWith('#')) {
          const subUrl = new URL(sub, url).href;
          return fetchAdRangesForNative(subUrl);
        }
      }
      return [];
    }
    
    // Media playlist: compute segment timestamps
    let curTime = 0;
    let curDur = 0;
    const detected: { start: number; end: number; duration: number }[] = [];
    let curAd: { start: number; end: number; duration: number } | null = null;
    
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith('#EXTINF:')) {
        const m = line.match(/#EXTINF:([0-9.]+)/);
        if (m) curDur = parseFloat(m[1]);
      } else if (line && !line.startsWith('#')) {
        const isAd = isAdSegment(line);
        if (isAd) {
          if (!curAd) curAd = { start: curTime, end: curTime + curDur, duration: curDur };
          else { curAd.end = curTime + curDur; curAd.duration += curDur; }
        } else if (curAd) {
          detected.push(curAd);
          curAd = null;
        }
        curTime += curDur;
        curDur = 0;
      }
    }
    if (curAd) detected.push(curAd);
    return detected;
  } catch (e) {
    return [];
  }
}

export default function VideoPlayer({
  linkM3u8,
  linkEmbed,
  title,
  poster,
  movieSlug,
  episodeSlug,
  serverIndex = 0,
  episodeIndex = 0,
  source,
  movie,
  nextEpisodeUrl,
  onNextEpisode,
  isHistorySaveReady = true,
  serverSwitchToken = 0,
}: VideoPlayerProps) {
  const [useIframeFallback, setUseIframeFallback] = useState(false);
  const [fallbackReason, setFallbackReason] = useState<string | null>(null);
  const currentTrackKey = `${linkM3u8}-${linkEmbed}-${serverIndex}-${episodeSlug}`;
  const [prevTrackKey, setPrevTrackKey] = useState(currentTrackKey);
  const latestPlaybackRef = useRef<PlaybackSnapshot | null>(null);
  const lastHandledSwitchTokenRef = useRef(0);

  if (prevTrackKey !== currentTrackKey) {
    setPrevTrackKey(currentTrackKey);
    setUseIframeFallback(false);
    setFallbackReason(null);
  }

  // Xóa trạng thái kẹt Iframe cũ trong localStorage (nếu có) khi đổi tập/nguồn
  useEffect(() => {
    try {
      localStorage.removeItem('player-preferred-mode');
    } catch {}
  }, [linkM3u8, episodeSlug]);

  useEffect(() => {
    if (useIframeFallback) {
      clearHistoryCleanupSaveSuppression(movieSlug);
    }
  }, [useIframeFallback, movieSlug]);

  const handleSwitchToIframe = (reason?: string) => {
    if (movieSlug) {
      suppressNextHistoryCleanupSave(movieSlug);
    }
    setFallbackReason(reason || null);
    setUseIframeFallback(true);
  };

  const handleSwitchToHLS = () => {
    setFallbackReason(null);
    setUseIframeFallback(false);
  };

  const normalizedLinkEmbed = (linkEmbed || '').trim();
  const isM3u8Valid = !useIframeFallback && !!(linkM3u8 && linkM3u8.toLowerCase().includes('.m3u8'));

  if (isM3u8Valid && linkM3u8) {
    return (
      <HLSPlayer 
        url={linkM3u8} 
        title={title} 
        poster={poster} 
        movieSlug={movieSlug} 
        episodeSlug={episodeSlug}
        serverIndex={serverIndex}
        episodeIndex={episodeIndex}
        source={source}
        movie={movie} 
        nextEpisodeUrl={nextEpisodeUrl} 
        onNextEpisode={onNextEpisode} 
        linkEmbed={normalizedLinkEmbed || undefined}
        onSwitchIframe={handleSwitchToIframe}
        isHistorySaveReady={isHistorySaveReady}
        serverSwitchToken={serverSwitchToken}
        latestPlaybackRef={latestPlaybackRef}
        lastHandledSwitchTokenRef={lastHandledSwitchTokenRef}
      />
    );
  }

  if (normalizedLinkEmbed) {
    return (
      <IframePlayer 
        url={normalizedLinkEmbed} 
        title={title} 
        isFallback={useIframeFallback}
        fallbackReason={fallbackReason}
        onRetryM3u8={linkM3u8 ? handleSwitchToHLS : undefined}
        movieSlug={movieSlug}
        episodeSlug={episodeSlug}
        serverIndex={serverIndex}
        episodeIndex={episodeIndex}
        source={source}
        movie={movie}
        isHistorySaveReady={isHistorySaveReady}
        serverSwitchToken={serverSwitchToken}
        latestPlaybackRef={latestPlaybackRef}
        lastHandledSwitchTokenRef={lastHandledSwitchTokenRef}
      />
    );
  }

  return (
    <div className="relative w-full aspect-video bg-zinc-900 rounded-xl flex items-center justify-center">
      <p className="text-zinc-500 text-sm">Không có nguồn phát</p>
    </div>
  );
}

// ─── HLS Player ──────────────────────────────────────────────

function HLSPlayer({ 
  url, 
  title, 
  poster, 
  movieSlug, 
  episodeSlug,
  serverIndex = 0,
  episodeIndex = 0,
  source,
  movie,
  nextEpisodeUrl,
  onNextEpisode,
  linkEmbed,
  onSwitchIframe,
  isHistorySaveReady = true,
  serverSwitchToken = 0,
  latestPlaybackRef,
  lastHandledSwitchTokenRef,
}: { 
  url: string; 
  title?: string; 
  poster?: string;
  movieSlug?: string;
  episodeSlug?: string;
  serverIndex?: number;
  episodeIndex?: number;
  source?: string;
  movie?: any;
  nextEpisodeUrl?: string;
  onNextEpisode?: () => void;
  linkEmbed?: string;
  onSwitchIframe?: (reason?: string) => void;
  isHistorySaveReady?: boolean;
  serverSwitchToken?: number;
  latestPlaybackRef?: React.RefObject<PlaybackSnapshot | null>;
  lastHandledSwitchTokenRef?: React.RefObject<number>;
}) {
  const router = useRouter();
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(() => {
    if (typeof window === 'undefined') return false;
    try {
      const saved = localStorage.getItem('player-muted');
      return saved !== null ? saved === 'true' : false;
    } catch {
      return false;
    }
  });
  const [volume, setVolume] = useState(() => {
    if (typeof window === 'undefined') return 1;
    try {
      const saved = localStorage.getItem('player-volume');
      if (saved !== null) {
        const v = parseFloat(saved);
        if (!isNaN(v)) return v;
      }
    } catch {}
    return 1;
  });
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [slowNetworkWarning, setSlowNetworkWarning] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  // Auto skip ads states
  const [autoSkipAds, setAutoSkipAds] = useState(() => {
    if (typeof window === 'undefined') return true;
    try {
      const saved = localStorage.getItem('player-autoskip-ads');
      return saved !== null ? saved === 'true' : true;
    } catch {
      return true;
    }
  });
  const [adSkippedToast, setAdSkippedToast] = useState<string | null>(null);
  const [adRanges, setAdRanges] = useState<AdRange[]>([]);
  const [activeAdInfo, setActiveAdInfo] = useState<AdRange | null>(null);
  const adRangesRef = useRef<AdRange[]>([]);
  const lastCommittedAdRangesRef = useRef<AdRange[]>([]);
  const autoSkipAdsRef = useRef<boolean>(autoSkipAds);
  const activeAdInfoRef = useRef<AdRange | null>(null);
  const lastSkippedTimeRef = useRef<number>(0);
  const lastSkippedTargetRef = useRef<number | null>(null);
  const adSkipToastTimerRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    autoSkipAdsRef.current = autoSkipAds;
  }, [autoSkipAds]);

  useEffect(() => {
    activeAdInfoRef.current = activeAdInfo;
  }, [activeAdInfo]);

  const getActiveLevelFragments = useCallback((): readonly FragmentLike[] | undefined => {
    const hls = hlsRef.current;
    if (!hls) return undefined;
    const lvlIdx = hls.currentLevel !== -1 ? hls.currentLevel : hls.loadLevel;
    return hls.levels?.[lvlIdx]?.details?.fragments;
  }, []);

  const resetAdRanges = useCallback(() => {
    adRangesRef.current = [];
    lastCommittedAdRangesRef.current = [];
    lastSkippedTimeRef.current = 0;
    lastSkippedTargetRef.current = null;
    setAdRanges([]);
    setActiveAdInfo(null);
  }, []);

  const syncAdRanges = useCallback((fragments: readonly FragmentLike[], forceUiUpdate = false) => {
    const detected = extractAdRangesFromFragments(fragments);
    if (areAdRangesChanged(adRangesRef.current, detected, 0.01)) {
      adRangesRef.current = detected;
    }

    const uiTolerance = forceUiUpdate ? 0.01 : 0.5;
    if (areAdRangesChanged(lastCommittedAdRangesRef.current, detected, uiTolerance)) {
      if (lastCommittedAdRangesRef.current.length === 0 && detected.length > 0) {
        console.log('[VideoPlayer] Phát hiện khoảng quảng cáo cần bỏ qua:', detected);
      }
      lastCommittedAdRangesRef.current = detected;
      setAdRanges(detected);
    }
  }, []);

  const skipAdRange = useCallback(
    (
      video: HTMLVideoElement,
      adRange: AdRange,
      fragments?: readonly FragmentLike[],
      options?: { force?: boolean; toastPrefix?: string }
    ) => {
      const target = getSkipTargetForAdRange(
        fragments ?? getActiveLevelFragments(),
        adRange,
        video.duration || 0
      );
      const now = Date.now();
      const isSameTarget =
        lastSkippedTargetRef.current !== null &&
        Math.abs(target - lastSkippedTargetRef.current) <= 0.05;

      if (!options?.force && isSameTarget && now - lastSkippedTimeRef.current < 2000) {
        return;
      }

      const shouldShowToast = options?.force || now - lastSkippedTimeRef.current > 2000;
      lastSkippedTimeRef.current = now;
      lastSkippedTargetRef.current = target;
      video.currentTime = target;
      setActiveAdInfo(null);

      if (shouldShowToast) {
        const secs = Math.max(1, Math.round(adRange.duration));
        const prefix = options?.toastPrefix ?? '⚡ Đã tự động bỏ qua';
        if (adSkipToastTimerRef.current) {
          clearTimeout(adSkipToastTimerRef.current);
        }
        setAdSkippedToast(`${prefix} ${secs}s quảng cáo`);
        adSkipToastTimerRef.current = setTimeout(() => {
          setAdSkippedToast(null);
          adSkipToastTimerRef.current = null;
        }, 3500);
      }
    },
    [getActiveLevelFragments]
  );

  const toggleAutoSkipAds = (val: boolean) => {
    setAutoSkipAds(val);
    autoSkipAdsRef.current = val;
    localStorage.setItem('player-autoskip-ads', String(val));
    if (val && activeAdInfoRef.current && videoRef.current) {
      skipAdRange(videoRef.current, activeAdInfoRef.current, undefined, { force: true });
    }
  };

  const [showControls, setShowControls] = useState(true);
  const [progress, setProgress] = useState(0);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [isRotated, setIsRotated] = useState(false);
  const controlsTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const seekTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const pendingSeekTimeRef = useRef<number | null>(null);
  const handleNextEpisodeRef = useRef<(() => void) | null>(null);
  
  const progressBarRef = useRef<HTMLDivElement>(null);
  const progressFillRef = useRef<HTMLDivElement>(null);
  const bufferFillRef = useRef<HTMLDivElement>(null);
  const timeDisplayRef = useRef<HTMLSpanElement>(null);
  const isDraggingRef = useRef(false);
  const targetResumeRef = useRef<number>(0);
  const hasResumedRef = useRef<boolean>(false);
  const isHistoryFetchingRef = useRef<boolean>(true);

  const formatTime = (s: number, dur?: number) => {
    const totalDuration = dur !== undefined ? dur : duration;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = Math.floor(s % 60);
    
    if (totalDuration >= 3600 || h > 0) {
      return `${h}:${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`;
    }
    return `${m}:${sec.toString().padStart(2, '0')}`;
  };

  const [hoverPos, setHoverPos] = useState<number | null>(null);
  const [hoverTime, setHoverTime] = useState<number>(0);
  const [hasActivatedPreview, setHasActivatedPreview] = useState(false);
  const previewHoverTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Speed, Quality and PiP states
  const [playbackRate, setPlaybackRate] = useState(1);
  const [showSpeedMenu, setShowSpeedMenu] = useState(false);
  const [qualityLevels, setQualityLevels] = useState<{ index: number; height: number }[]>([]);
  const [currentQuality, setCurrentQuality] = useState<number>(-1);
  const [showQualityMenu, setShowQualityMenu] = useState(false);
  const [isPiPSupported] = useState(() => {
    return typeof document !== 'undefined' && 'pictureInPictureEnabled' in document;
  });
  
  // Custom intro/outro settings per movie
  const [movieSettings, setMovieSettings] = useState<{ introDuration: number; outroDuration: number }>(() => {
    if (typeof window === 'undefined' || !movieSlug) return { introDuration: 45, outroDuration: 120 };
    try {
      const savedMovie = localStorage.getItem(`movie-settings-${movieSlug}`);
      if (savedMovie) return JSON.parse(savedMovie);
    } catch {}
    return { introDuration: 45, outroDuration: 120 };
  });

  const [playerSettings, setPlayerSettings] = useState<{ skipDuration: number }>(() => {
    if (typeof window === 'undefined') return { skipDuration: 10 };
    try {
      const savedPlayer = localStorage.getItem('player-settings');
      if (savedPlayer) return JSON.parse(savedPlayer);
    } catch {}
    return { skipDuration: 10 };
  });
  const [showSettingsModal, setShowSettingsModal] = useState(false);

  // Cập nhật cài đặt intro/outro khi chuyển phim khác (adjust state during render)
  const [prevMovieSlug, setPrevMovieSlug] = useState(movieSlug);
  if (movieSlug !== prevMovieSlug) {
    setPrevMovieSlug(movieSlug);
    let updatedMovieSettings = { introDuration: 45, outroDuration: 120 };
    if (typeof window !== 'undefined' && movieSlug) {
      try {
        const savedMovie = localStorage.getItem(`movie-settings-${movieSlug}`);
        if (savedMovie) updatedMovieSettings = JSON.parse(savedMovie);
      } catch {}
    }
    setMovieSettings(updatedMovieSettings);
  }

  // Apply volume / muted state to video element
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.volume = volume;
      videoRef.current.muted = isMuted;
    }
  }, [volume, isMuted]);

  const saveSettings = (newMovieSettings: { introDuration: number, outroDuration: number }, newPlayerSettings: { skipDuration: number }) => {
    setMovieSettings(newMovieSettings);
    if (movieSlug) {
      localStorage.setItem(`movie-settings-${movieSlug}`, JSON.stringify(newMovieSettings));
    }
    
    setPlayerSettings(newPlayerSettings);
    localStorage.setItem('player-settings', JSON.stringify(newPlayerSettings));
    
    setShowSettingsModal(false);
  };

  const speeds = [0.5, 0.75, 1, 1.25, 1.5, 2];

  // Track window dimensions for perfect rotated fit (only when isRotated is active)
  const [windowDims, setWindowDims] = useState({ width: 0, height: 0 });
  useEffect(() => {
    if (typeof window !== 'undefined' && isRotated) {
      const updateDims = () => setWindowDims({ width: window.innerWidth, height: window.innerHeight });
      updateDims();
      window.addEventListener('resize', updateDims, { passive: true });
      return () => window.removeEventListener('resize', updateDims);
    }
  }, [isRotated]);

  const justSwitchedResumeRef = useRef<{ token: number; time: number } | null>(null);
  const movieRef = useRef(movie);
  useEffect(() => {
    movieRef.current = movie;
  }, [movie]);

  // Lưu ngay lập tức khi người dùng chủ động đổi sang server HLS khác
  useEffect(() => {
    if (
      !serverSwitchToken ||
      !lastHandledSwitchTokenRef ||
      serverSwitchToken === lastHandledSwitchTokenRef.current
    ) {
      return;
    }
    lastHandledSwitchTokenRef.current = serverSwitchToken;

    if (!movieSlug || !episodeSlug || !movieRef.current) return;

    const isSingle = movieRef.current?.type === 'single';
    const prev = latestPlaybackRef?.current;
    let preservedTime = 0;
    let preservedDuration = 0;

    if (
      prev &&
      prev.movieSlug === movieSlug &&
      !prev.isIframe &&
      isEpisodeMatch(prev.episodeSlug, episodeSlug, isSingle && prev.episodeIndex === episodeIndex) &&
      prev.time > 5 &&
      (!prev.duration || prev.time < prev.duration * 0.95)
    ) {
      preservedTime = prev.time;
      preservedDuration = prev.duration || 0;
    } else if (!getUserId()) {
      try {
        const savedData = localStorage.getItem(`watch-progress-${movieSlug}`);
        if (savedData) {
          const parsed = JSON.parse(savedData);
          if (
            isEpisodeMatch(parsed.episodeSlug, episodeSlug, isSingle && parsed.episodeIndex === episodeIndex) &&
            parsed.time > 5 &&
            (!parsed.duration || parsed.time < parsed.duration * 0.95)
          ) {
            preservedTime = parsed.time;
            preservedDuration = parsed.duration || 0;
          }
        }
      } catch {}
    }

    justSwitchedResumeRef.current = { token: serverSwitchToken, time: preservedTime };

    persistWatchProgress({
      movie: movieRef.current,
      movieSlug,
      episodeSlug,
      serverIndex,
      episodeIndex,
      source,
      time: preservedTime,
      duration: preservedDuration,
      force: true,
      allowZeroPosition: true,
      resetPosition: preservedTime <= 0,
    });
  }, [
    serverSwitchToken,
    movieSlug,
    episodeSlug,
    serverIndex,
    episodeIndex,
    source,
    lastHandledSwitchTokenRef,
    latestPlaybackRef,
  ]);

  // Save progress logic (Mỗi 5s, khi pause và khi rời trang)
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !movieSlug || !episodeSlug) return;

    const saveCurrentProgress = (force = false) => {
      if (!isHistorySaveReady) return;
      // QUAN TRỌNG: Đang kiểm tra lịch sử xem cũ từ Supabase/localStorage -> Không ghi đè
      if (isHistoryFetchingRef.current) return;
      if (!video || video.currentTime <= 5) return;
      // QUAN TRỌNG: Không lưu đè nếu phim có tiến độ cũ nhưng video chưa kịp seek
      if (targetResumeRef.current > 5 && !hasResumedRef.current) return;

      persistWatchProgress({
        movie,
        movieSlug,
        episodeSlug,
        serverIndex,
        episodeIndex,
        source,
        time: video.currentTime,
        duration: video.duration || 0,
        force,
      });
    };

    const interval = setInterval(() => {
      if (!video.paused && video.currentTime > 5) {
        saveCurrentProgress(false);
      }
    }, 5000);

    const handlePause = () => {
      saveCurrentProgress(true);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        saveCurrentProgress(true);
      }
    };

    const handlePageHide = () => {
      saveCurrentProgress(true);
    };

    video.addEventListener('pause', handlePause);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      clearInterval(interval);
      video.removeEventListener('pause', handlePause);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      if (latestPlaybackRef && movieSlug && episodeSlug) {
        latestPlaybackRef.current = {
          movieSlug,
          episodeSlug,
          serverIndex,
          episodeIndex,
          time: video.currentTime || 0,
          duration: video.duration || 0,
          isIframe: false,
        };
      }
      if (!isHistoryCleanupSaveSuppressed(movieSlug)) {
        saveCurrentProgress(true);
      }
    };
  }, [movieSlug, episodeSlug, movie, serverIndex, episodeIndex, source, isHistorySaveReady, latestPlaybackRef]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    // Thiết lập tương thích iOS Safari & MSE
    const isIOS = isIOSDevice();
    try {
      if (!isIOS) {
        video.disableRemotePlayback = true;
      }
      (video as any).webkitPlaysInline = true;
    } catch (e) {}

    setIsLoading(true);
    setHasError(false);
    setErrorMessage(null);
    setSlowNetworkWarning(false);
    setHasActivatedPreview(false);
    setQualityLevels([]);
    setCurrentQuality(-1);
    setShowQualityMenu(false);
    resetAdRanges();
    setAdSkippedToast(null);
    if (previewHoverTimerRef.current) {
      clearTimeout(previewHoverTimerRef.current);
      previewHoverTimerRef.current = null;
    }

    // Quản lý thời điểm tua tiếp tục xem phim (Resume)
    targetResumeRef.current = 0;
    hasResumedRef.current = false;
    isHistoryFetchingRef.current = true;

    // Timeout dự phòng mạng chậm: tối đa 4 giây để mở khóa saveCurrentProgress
    const historyFetchTimeout = setTimeout(() => {
      isHistoryFetchingRef.current = false;
    }, 4000);

    const isSingle = movie?.type === 'single';

    const doSeek = (targetTime: number) => {
      if (hasResumedRef.current || targetTime <= 3) return;
      const v = videoRef.current;
      if (!v) return;

      if (v.readyState >= 1) {
        try {
          if (!v.duration || targetTime < v.duration * 0.95) {
            v.currentTime = targetTime;
            hasResumedRef.current = true;
          } else {
            hasResumedRef.current = true;
          }
        } catch (e) {
          console.warn('[VideoPlayer] Lỗi seek vị trí xem tiếp:', e);
        }
      }
    };

    const activeUserId = getUserId();

    // CHỈ đọc localStorage khi CHƯA nhập ID (tránh rò rỉ tiến độ local sang tài khoản Cloud)
    if (!activeUserId) {
      try {
        const savedData = localStorage.getItem(`watch-progress-${movieSlug}`);
        if (savedData) {
          const progress = JSON.parse(savedData);
          if (
            isEpisodeMatch(progress.episodeSlug, episodeSlug, isSingle) &&
            progress.time > 3 &&
            (!progress.duration || progress.time < progress.duration * 0.95)
          ) {
            targetResumeRef.current = progress.time;
          }
        } else {
          const historyStr = localStorage.getItem('user_history');
          if (historyStr) {
            const historyList = JSON.parse(historyStr);
            const found = Array.isArray(historyList) ? historyList.find((m: any) => m.slug === movieSlug) : null;
            if (found && found.lastTime > 3) {
              const isMatch =
                isSingle ||
                (found.serverIndex === serverIndex && found.episodeIndex === episodeIndex) ||
                (found.lastEpisodeSlug && isEpisodeMatch(found.lastEpisodeSlug, episodeSlug, isSingle));
              if (isMatch && (!found.lastDuration || found.lastTime < found.lastDuration * 0.95)) {
                targetResumeRef.current = found.lastTime;
              }
            }
          }
        }
      } catch (e) {}
    }

    // Lấy tiến độ đã lưu cho tập phim này
    if (
      serverSwitchToken &&
      justSwitchedResumeRef.current &&
      justSwitchedResumeRef.current.token === serverSwitchToken
    ) {
      const switchedTime = justSwitchedResumeRef.current.time;
      justSwitchedResumeRef.current = null;
      targetResumeRef.current = switchedTime > 3 ? switchedTime : 0;
      isHistoryFetchingRef.current = false;
      clearTimeout(historyFetchTimeout);
      if (targetResumeRef.current > 3) {
        doSeek(targetResumeRef.current);
      }
    } else if (movieSlug && episodeSlug) {
      if (activeUserId) {
        // NẾU ĐÃ NHẬP ID: Lấy tiến độ trực tiếp từ Supabase API (đơn vị mili-giây -> giây)
        fetchUserHistory(activeUserId, movieSlug)
          .then((item: any) => {
            isHistoryFetchingRef.current = false;
            clearTimeout(historyFetchTimeout);
            if (item) {
              const savedServerIdx = item.serverIndex ?? item.server_index ?? 0;
              const savedEpIdx = item.episodeIndex ?? item.episode_index ?? 0;
              const savedEpSlug = item.episodeSlug ?? item.episode_slug;
              const isMatch =
                isSingle ||
                (savedServerIdx === serverIndex && savedEpIdx === episodeIndex) ||
                (savedEpSlug && isEpisodeMatch(savedEpSlug, episodeSlug, isSingle));

              if (isMatch) {
                const sec = cloudMsToSeconds(item.position);
                const durSec = cloudMsToSeconds(item.duration);
                if (sec > 3 && (!durSec || sec < durSec * 0.95)) {
                  targetResumeRef.current = sec;
                  doSeek(sec);
                }
              }
            }
          })
          .catch(() => {
            isHistoryFetchingRef.current = false;
          });
      } else {
        // CHƯA NHẬP ID: Chỉ dùng localStorage, không gọi API Supabase
        isHistoryFetchingRef.current = false;
        clearTimeout(historyFetchTimeout);
        if (targetResumeRef.current > 3) {
          doSeek(targetResumeRef.current);
        }
      }
    } else {
      isHistoryFetchingRef.current = false;
    }

    const onCanResume = () => {
      if (!hasResumedRef.current && targetResumeRef.current > 3) {
        doSeek(targetResumeRef.current);
      }
    };
    video.addEventListener('loadedmetadata', onCanResume);
    video.addEventListener('loadeddata', onCanResume);
    video.addEventListener('canplay', onCanResume);
    video.addEventListener('playing', onCanResume);
    video.addEventListener('timeupdate', onCanResume);

    // Network delay warning timer (5 seconds) — chỉ cảnh báo, KHÔNG tự động ép chuyển sang Iframe
    const slowTimer = setTimeout(() => {
      setSlowNetworkWarning(true);
    }, 5000);

    let isCancelled = false;
    let hls: Hls | null = null;
    let onNativeLoaded: (() => void) | null = null;
    let onNativeError: (() => void) | null = null;

    const useNativeHLS = isIOS && video.canPlayType('application/vnd.apple.mpegurl');

    const setupNativeHLS = () => {
      let nativeLoadedHandled = false;
      let nativeProxyRetried = false;

      video.src = url;
      video.load();
      fetchAdRangesForNative(url).then(ranges => {
        if (isCancelled || nativeProxyRetried) return;
        if (ranges.length > 0) {
          console.log('[VideoPlayer] Native Safari: phát hiện các đoạn quảng cáo:', ranges);
          adRangesRef.current = ranges;
          lastCommittedAdRangesRef.current = ranges;
          setAdRanges(ranges);
        }
      });

      onNativeLoaded = () => {
        if (nativeLoadedHandled) return;
        nativeLoadedHandled = true;
        if (onNativeLoaded) {
          video.removeEventListener('loadedmetadata', onNativeLoaded);
          video.removeEventListener('loadeddata', onNativeLoaded);
          video.removeEventListener('canplay', onNativeLoaded);
        }

        setIsLoading(false);
        setSlowNetworkWarning(false);
        if (targetResumeRef.current > 3) {
          doSeek(targetResumeRef.current);
        }
        const playPromise = video.play();
        if (playPromise !== undefined) {
          playPromise
            .then(() => setIsPlaying(true))
            .catch(() => {
              // iOS Safari chặn unmuted autoplay: phải tắt isLoading ngay để hiện nút Play cho người dùng bấm!
              setIsLoading(false);
              setIsPlaying(false);
            });
        }
      };

      onNativeError = () => {
        if (!nativeProxyRetried && !url.includes('/api/stream-filter')) {
          nativeProxyRetried = true;
          nativeLoadedHandled = false;
          resetAdRanges();
          console.warn('[VideoPlayer] Native Safari HLS lỗi trực tiếp, thử qua proxy /api/stream-filter...');
          video.src = `/api/stream-filter?url=${encodeURIComponent(url)}`;
          video.load();
          const p = video.play();
          if (p !== undefined) {
            p.then(() => {
              setIsLoading(false);
              setIsPlaying(true);
            }).catch(() => {
              setIsLoading(false);
              setIsPlaying(false);
            });
          }
          return;
        }
        console.warn('[VideoPlayer] Native Safari HLS error:', video.error);
        if (linkEmbed && onSwitchIframe) {
          console.warn('[VideoPlayer] iOS Safari HLS và proxy đều không thể phát, tự động chuyển sang Iframe...');
          onSwitchIframe('Nguồn trực tiếp không tương thích với Safari iOS');
          return;
        }
        setIsLoading(false);
        setHasError(true);
        setErrorMessage('Thiết bị iOS/Safari không thể phát trực tiếp nguồn video này (CORS hoặc định dạng không hỗ trợ). Vui lòng chọn nguồn khác hoặc bấm "Dùng Iframe Dự Phòng".');
      };

      video.addEventListener('loadedmetadata', onNativeLoaded);
      video.addEventListener('loadeddata', onNativeLoaded);
      video.addEventListener('canplay', onNativeLoaded);
      video.addEventListener('error', onNativeError);

      const initialPlayPromise = video.play();
      if (initialPlayPromise !== undefined) {
        initialPlayPromise
          .then(() => {
            setIsLoading(false);
            setSlowNetworkWarning(false);
            setIsPlaying(true);
          })
          .catch(() => {
            setIsLoading(false);
            setIsPlaying(false);
          });
      }
    };

    if (useNativeHLS) {
      setupNativeHLS();
    } else {
      // Dynamic import hls.js: chỉ tải khi client không phải iOS và cần phát HLS
      import('hls.js').then((HlsModule) => {
        if (isCancelled) return;
        const Hls = HlsModule.default;

        if (!Hls.isSupported()) {
          if (video.canPlayType('application/vnd.apple.mpegurl')) {
            setupNativeHLS();
          } else {
            setIsLoading(false);
            setHasError(true);
            setErrorMessage('Trình duyệt không hỗ trợ phát định dạng video HLS này.');
          }
          return;
        }

        hls = new Hls({
          preferManagedMediaSource: false, // Tắt ManagedMediaSource để tránh lỗi MSE trên Safari
          startPosition: targetResumeRef.current > 3 ? targetResumeRef.current : -1,
          maxLoadingDelay: 4,
          maxBufferLength: 45, // Tải trước 45 giây: mức cân bằng lý tưởng, chống giật khựng và không quá tải RAM
          maxMaxBufferLength: 90, // Giới hạn đệm tối đa 90 giây
          maxBufferSize: 60 * 1000 * 1000, // 60MB bộ nhớ chuẩn MSE tránh xả RAM liên tục gây giật frame
          backBufferLength: 30, // Giữ 30s đệm phía sau để tiết kiệm RAM cho giải mã
          enableWorker: true,
          startLevel: -1,
          capLevelToPlayerSize: true,
          startFragPrefetch: true,
          lowLatencyMode: false,
          maxBufferHole: 1.0, // Cho phép bỏ qua khe hở timestamp tới 1s từ các CDN phim mà không khựng lại
          highBufferWatchdogPeriod: 2, // Tự động phát hiện và thoát trạng thái kẹt khi có buffer
          nudgeMaxRetry: 5, // Tự động nhích nhẹ video vượt qua frame bị lỗi
          nudgeOffset: 0.1, // Bước nhích 0.1s giúp tiếp tục phát ngay lập tức
          fragLoadingTimeOut: 20000,
          fragLoadingMaxRetry: 4,
          fragLoadingRetryDelay: 1000,
        });
        hlsRef.current = hls;
        hls.loadSource(url);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
          setIsLoading(false);
          setSlowNetworkWarning(false);

          // Lấy danh sách độ phân giải nếu Master Playlist có nhiều mức chất lượng
          if (data?.levels && data.levels.length > 1) {
            const seenHeights = new Set<number>();
            const levels: { index: number; height: number }[] = [];
            data.levels.forEach((lvl, idx) => {
              if (lvl.height && lvl.height > 0 && !seenHeights.has(lvl.height)) {
                seenHeights.add(lvl.height);
                levels.push({ index: idx, height: lvl.height });
              }
            });
            levels.sort((a, b) => b.height - a.height);
            setQualityLevels(levels);
          }

          if (targetResumeRef.current > 3) {
            doSeek(targetResumeRef.current);
          }
          const playPromise = video.play();
          if (playPromise !== undefined) {
            playPromise
              .then(() => setIsPlaying(true))
              .catch(() => {
                // Trình duyệt / iOS chặn autoplay có âm thanh khi chưa tương tác
                setIsPlaying(false);
              });
          }
        });

        hls.on(Hls.Events.LEVEL_LOADED, (_, data) => {
          // Phát hiện các đoạn quảng cáo ban đầu theo playlist
          syncAdRanges(data.details?.fragments || [], true);
        });

        hls.on(Hls.Events.LEVEL_UPDATED, (_, data) => {
          const targetLevel = hls && hls.currentLevel !== -1 ? hls.currentLevel : hls?.loadLevel;
          if (hls && targetLevel !== undefined && targetLevel !== -1 && data.level !== targetLevel) {
            return;
          }
          syncAdRanges(data.details?.fragments || []);
        });

        hls.on(Hls.Events.LEVEL_PTS_UPDATED, (_, data) => {
          // Cập nhật lại vị trí quảng cáo theo PTS thực tế khi hls.js nạp/transmux fragment
          // (tránh lệch thời gian khi #EXTINF trong playlist sai khác so với PTS thật)
          if (data.frag && data.frag.type !== 'main') return;
          const targetLevel = hls && hls.currentLevel !== -1 ? hls.currentLevel : hls?.loadLevel;
          if (hls && targetLevel !== undefined && targetLevel !== -1 && data.frag && data.frag.level !== targetLevel) {
            return;
          }
          syncAdRanges(data.details?.fragments || []);
        });

        hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) => {
          const switchedFrags = hls?.levels?.[data.level]?.details?.fragments;
          if (switchedFrags) {
            syncAdRanges(switchedFrags, true);
          }
        });

        hls.on(Hls.Events.FRAG_CHANGED, (_, data) => {
          const frag = data.frag;
          if (!frag) return;
          const levelFrags = hls?.levels?.[frag.level]?.details?.fragments;
          if (levelFrags) {
            syncAdRanges(levelFrags);
          }

          const segUrl = frag.relurl || frag.url || '';
          const isAd = isAdSegment(segUrl);
          if (isAd) {
            const matchedAd =
              (levelFrags ? findAdRangeForFragment(levelFrags, frag) : null) ||
              adRangesRef.current.find(a => frag.start >= a.start - 1 && frag.start <= a.end) || {
                start: frag.start,
                end: frag.start + frag.duration,
                duration: frag.duration,
              };

            if (autoSkipAdsRef.current) {
              skipAdRange(video, matchedAd, levelFrags);
            } else {
              setActiveAdInfo(matchedAd);
            }
          } else {
            // Chỉ tắt nút Skip Ad nếu thời gian hiện tại không còn nằm trong khoảng quảng cáo nào
            const v = videoRef.current;
            const isInAd = v && adRangesRef.current.some(a => v.currentTime >= a.start && v.currentTime < a.end);
            if (!isInAd) {
              setActiveAdInfo(null);
            }
          }
        });

        let netRetries = 0;
        let triedStreamFilterProxy = false;
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (data.fatal) {
            switch (data.type) {
              case Hls.ErrorTypes.NETWORK_ERROR:
                netRetries++;
                if (netRetries <= 2) {
                  console.warn(`[HLS] Network error retry ${netRetries}/2...`);
                  hls?.startLoad();
                } else if (!triedStreamFilterProxy && !url.includes('/api/stream-filter')) {
                  triedStreamFilterProxy = true;
                  resetAdRanges();
                  console.warn('[HLS] Thử kết nối qua proxy /api/stream-filter để vượt lỗi CORS/Ad segment...');
                  hls?.loadSource(`/api/stream-filter?url=${encodeURIComponent(url)}`);
                  hls?.startLoad();
                } else {
                  console.error('[HLS] Network error max retries reached');
                  setIsLoading(false);
                  setHasError(true);
                  setErrorMessage('Lỗi mạng hoặc server video không phản hồi (Network Timeout/CORS). Bạn có thể bấm "Thử tải lại" hoặc chuyển sang nguồn phát khác.');
                  hls?.destroy();
                }
                break;
              case Hls.ErrorTypes.MEDIA_ERROR:
                console.warn('[HLS] Media error, attempting recovery...', data);
                hls?.recoverMediaError();
                break;
              default:
                console.error('[HLS] Unrecoverable error:', data);
                setIsLoading(false);
                setHasError(true);
                setErrorMessage('Không thể phát luồng video từ nguồn này (Codec/Format Error). Bạn có thể chọn server khác hoặc bấm "Dùng Iframe Dự Phòng".');
                hls?.destroy();
                break;
            }
          }
        });
      }).catch((err) => {
        console.error('[HLS Import Error]', err);
        if (!isCancelled && video.canPlayType('application/vnd.apple.mpegurl')) {
          setupNativeHLS();
        }
      });
    }

    return () => {
      isCancelled = true;
      clearTimeout(slowTimer);
      clearTimeout(historyFetchTimeout);
      if (previewHoverTimerRef.current) {
        clearTimeout(previewHoverTimerRef.current);
        previewHoverTimerRef.current = null;
      }
      if (adSkipToastTimerRef.current) {
        clearTimeout(adSkipToastTimerRef.current);
        adSkipToastTimerRef.current = null;
      }
      hlsRef.current = null;
      hls?.destroy();
      if (bufferFillRef.current) bufferFillRef.current.style.width = '0%';
      if (video) {
        video.removeEventListener('loadedmetadata', onCanResume);
        video.removeEventListener('loadeddata', onCanResume);
        video.removeEventListener('canplay', onCanResume);
        video.removeEventListener('playing', onCanResume);
        video.removeEventListener('timeupdate', onCanResume);
        if (onNativeLoaded) {
          video.removeEventListener('loadedmetadata', onNativeLoaded);
          video.removeEventListener('loadeddata', onNativeLoaded);
          video.removeEventListener('canplay', onNativeLoaded);
        }
        if (onNativeError) {
          video.removeEventListener('error', onNativeError);
        }
        video.pause();
        video.removeAttribute('src');
        video.load();
      }
    };
  }, [url, episodeSlug, retryCount, resetAdRanges, syncAdRanges, skipAdRange]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let lastSecond = -1;

    const checkAdAtCurrentTime = (v: HTMLVideoElement, curT: number) => {
      if (adRangesRef.current.length === 0 || v.seeking) return;

      const currentAd = adRangesRef.current.find(ad => curT >= ad.start - 0.25 && curT < ad.end);
      if (currentAd) {
        if (autoSkipAdsRef.current) {
          skipAdRange(v, currentAd, getActiveLevelFragments());
        } else {
          const prev = activeAdInfoRef.current;
          if (!prev || Math.abs(prev.start - currentAd.start) > 0.1 || Math.abs(prev.end - currentAd.end) > 0.1) {
            setActiveAdInfo(currentAd);
          }
        }
      } else if (activeAdInfoRef.current) {
        setActiveAdInfo(null);
      }
    };

    const onTimeUpdate = () => {
      const v = videoRef.current;
      if (!v) return;

      const curT = v.currentTime;
      const dur = v.duration || 0;

      checkAdAtCurrentTime(v, curT);

      if (pendingSeekTimeRef.current === null) {
        const pct = dur > 0 ? (curT / dur) * 100 : 0;
        // 1. Cập nhật DOM thanh tiến độ trực tiếp (mượt 60fps, không kích hoạt re-render React)
        if (progressFillRef.current && !isDraggingRef.current) {
          progressFillRef.current.style.width = `${pct}%`;
        }
        // 2. Cập nhật nhãn thời gian qua ref
        if (timeDisplayRef.current) {
          timeDisplayRef.current.textContent = `${formatTime(curT, dur)} / ${formatTime(dur, dur)}`;
        }

        // 3. Chỉ kích hoạt React state khi số giây thay đổi (1 lần/giây thay vì 4-5 lần/giây)
        const curSec = Math.floor(curT);
        if (curSec !== lastSecond) {
          lastSecond = curSec;
          setCurrentTime(curT);
          if (!isDraggingRef.current) {
            setProgress(pct);
          }
        }
      }

      updateBufferBar();
    };

    const updateBufferBar = () => {
      const v = videoRef.current;
      if (!v || !bufferFillRef.current || !v.duration) return;
      const curT = v.currentTime;
      const dur = v.duration;
      if (v.buffered && v.buffered.length > 0) {
        for (let i = v.buffered.length - 1; i >= 0; i--) {
          if (v.buffered.start(i) <= curT && curT <= v.buffered.end(i) + 2) {
            const bufPct = Math.min(100, (v.buffered.end(i) / dur) * 100);
            bufferFillRef.current.style.width = `${bufPct}%`;
            return;
          }
        }
      }
    };
    const onProgress = () => updateBufferBar();
    const onDurationChange = () => {
      setDuration(video.duration || 0);
      updateBufferBar();
    };

    let waitTimer: NodeJS.Timeout | null = null;
    const onWaiting = () => {
      if (waitTimer) clearTimeout(waitTimer);
      // Không bật isLoading nếu video đang paused (ví dụ iOS Safari từ chối unmuted autoplay)
      if (video.paused) return;
      waitTimer = setTimeout(() => {
        if (!video.paused) {
          setIsLoading(true);
        }
      }, 250);
    };
    const onCanPlay = () => {
      if (waitTimer) clearTimeout(waitTimer);
      setIsLoading(false);
    };
    const onSeeked = () => {
      onCanPlay();
      const v = videoRef.current;
      if (v) {
        checkAdAtCurrentTime(v, v.currentTime);
      }
    };
    const onPauseClearWait = () => {
      if (waitTimer) clearTimeout(waitTimer);
      setIsLoading(false);
    };

    const onEnded = () => {
      setIsPlaying(false);
      handleNextEpisodeRef.current?.();
    };

    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('progress', onProgress);
    video.addEventListener('durationchange', onDurationChange);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('canplay', onCanPlay);
    video.addEventListener('playing', onCanPlay);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('pause', onPauseClearWait);
    video.addEventListener('ended', onEnded);

    return () => {
      if (waitTimer) clearTimeout(waitTimer);
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('progress', onProgress);
      video.removeEventListener('durationchange', onDurationChange);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('playing', onCanPlay);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('pause', onPauseClearWait);
      video.removeEventListener('ended', onEnded);
    };
  }, [getActiveLevelFragments, skipAdRange]);

  // Fullscreen sync logic
  useEffect(() => {
    const handleFullscreenChange = () => {
      const isCurrentlyFullscreen = !!(
        document.fullscreenElement ||
        (document as any).webkitFullscreenElement ||
        (document as any).mozFullScreenElement ||
        (document as any).msFullscreenElement
      );
      setIsFullscreen(isCurrentlyFullscreen);
      if (!isCurrentlyFullscreen) {
        setIsRotated(false);
      }
    };

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    document.addEventListener('mozfullscreenchange', handleFullscreenChange);
    document.addEventListener('MSFullscreenChange', handleFullscreenChange);

    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
      document.removeEventListener('mozfullscreenchange', handleFullscreenChange);
      document.removeEventListener('MSFullscreenChange', handleFullscreenChange);

      // Clean up fullscreen on unmount to prevent browser UI hanging/glitches
      if (
        document.fullscreenElement ||
        (document as any).webkitFullscreenElement ||
        (document as any).mozFullScreenElement ||
        (document as any).msFullscreenElement
      ) {
        if (document.exitFullscreen) {
          document.exitFullscreen().catch(() => {});
        } else if ((document as any).webkitExitFullscreen) {
          try {
            (document as any).webkitExitFullscreen();
          } catch (e) {}
        }
      }
    };
  }, []);




  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      const playPromise = video.play();
      if (playPromise !== undefined) {
        playPromise
          .then(() => {
            setIsPlaying(true);
            setIsLoading(false);
          })
          .catch(() => {
            setIsPlaying(false);
            setIsLoading(false);
          });
      } else {
        setIsPlaying(true);
      }
    } else {
      video.pause();
      setIsPlaying(false);
      setIsLoading(false);
    }
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    const nextMuted = !video.muted;
    video.muted = nextMuted;
    setIsMuted(nextMuted);
    localStorage.setItem('player-muted', String(nextMuted));
  };

  const handleVolumeChange = (newVol: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = newVol;
    setVolume(newVol);
    if (newVol === 0) {
      video.muted = true;
      setIsMuted(true);
      localStorage.setItem('player-muted', 'true');
    } else if (isMuted) {
      video.muted = false;
      setIsMuted(false);
      localStorage.setItem('player-muted', 'false');
    }
    localStorage.setItem('player-volume', String(newVol));
  };

  const toggleRotation = () => {
    setIsRotated(!isRotated);
  };

  const applySeek = (newTime: number) => {
    const video = videoRef.current;
    if (!video) return;

    // Cập nhật ngay UI để người dùng thấy thanh tua chạy mượt không bị khựng
    setCurrentTime(newTime);
    setProgress(duration ? (newTime / duration) * 100 : 0);
    showControlsTemporarily();

    pendingSeekTimeRef.current = newTime;
    if (seekTimeoutRef.current) {
      clearTimeout(seekTimeoutRef.current);
    }

    // Debounce 180ms: gom các lần tua liên tiếp (ví dụ ấn mũi tên 3-4 lần liên tục) lại thành 1 lần seek duy nhất
    seekTimeoutRef.current = setTimeout(() => {
      const target = pendingSeekTimeRef.current;
      pendingSeekTimeRef.current = null;
      if (video && target !== null) {
        // Gán trực tiếp currentTime thay vì fastSeek để tránh nhảy lệch về keyframe cũ khi tua ngắn (5s-10s)
        video.currentTime = target;
      }
    }, 180);
  };

  const skipBackward = () => {
    const video = videoRef.current;
    if (!video || !duration) return;
    const base = pendingSeekTimeRef.current !== null ? pendingSeekTimeRef.current : video.currentTime;
    const target = Math.max(base - playerSettings.skipDuration, 0);
    applySeek(target);
  };

  const skipForward = () => {
    const video = videoRef.current;
    if (!video || !duration) return;
    const base = pendingSeekTimeRef.current !== null ? pendingSeekTimeRef.current : video.currentTime;
    const target = Math.min(base + playerSettings.skipDuration, duration);
    applySeek(target);
  };

  const changeSpeed = (speed: number) => {
    const video = videoRef.current;
    if (video) {
      video.playbackRate = speed;
      setPlaybackRate(speed);
      setShowSpeedMenu(false);
    }
  };

  const changeQuality = (levelIndex: number) => {
    if (hlsRef.current) {
      hlsRef.current.currentLevel = levelIndex;
      setCurrentQuality(levelIndex);
      setShowQualityMenu(false);
    }
  };

  const togglePiP = async (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    const video = videoRef.current;
    if (!video) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (document.pictureInPictureEnabled) {
        await video.requestPictureInPicture();
      }
    } catch (error) {
      console.error('Failed to toggle PiP', error);
    }
  };

  const toggleFullscreen = async () => {
    const container = containerRef.current;
    const video = videoRef.current;
    if (!container || !video) return;

    const isCurrentlyRealFullscreen = !!(
      document.fullscreenElement ||
      (document as any).webkitFullscreenElement ||
      (document as any).mozFullScreenElement ||
      (document as any).msFullscreenElement
    );

    if (isFullscreen) {
      if (isCurrentlyRealFullscreen) {
        try {
          if (document.exitFullscreen) await document.exitFullscreen();
          else if ((document as any).webkitExitFullscreen) await (document as any).webkitExitFullscreen();
          else if ((document as any).mozCancelFullScreen) await (document as any).mozCancelFullScreen();
          else if ((document as any).msExitFullscreen) await (document as any).msExitFullscreen();
        } catch (err) {
          console.error('Error exiting fullscreen', err);
        }
      }
      setIsFullscreen(false);
      setIsRotated(false);
      return;
    }

    try {
      // Try official Fullscreen API first (works on Desktop, Android, iPad)
      if (container.requestFullscreen) {
        await container.requestFullscreen();
      } else if ((container as any).webkitRequestFullscreen) {
        await (container as any).webkitRequestFullscreen();
      } else if ((container as any).mozRequestFullScreen) {
        await (container as any).mozRequestFullScreen();
      } else if ((container as any).msRequestFullscreen) {
        await (container as any).msRequestFullscreen();
      } else {
        // Fallback to Full Window mode for iOS iPhone
        // This keeps our custom controls and rotation button visible
        setIsFullscreen(true);
      }
    } catch (err) {
      // If all fails, still trigger Full Window mode
      setIsFullscreen(true);
    }
  };

  const calculateProgress = (clientX: number, clientY: number) => {
    if (!progressBarRef.current) return 0;
    const rect = progressBarRef.current.getBoundingClientRect();
    let pos = 0;
    
    if (isRotated && isFullscreen) {
       // When rotated 90deg, the progress bar runs along the Y axis of the screen
       pos = (clientY - rect.top) / rect.height;
    } else {
       pos = (clientX - rect.left) / rect.width;
    }
    return Math.max(0, Math.min(1, pos));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    isDraggingRef.current = true;
    const pos = calculateProgress(e.clientX, e.clientY);
    setProgress(pos * 100);
    setHoverPos(pos);
    setHoverTime(pos * duration);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pos = calculateProgress(e.clientX, e.clientY);
    setHoverPos(pos);
    setHoverTime(pos * duration);

    // Chỉ khởi tạo VideoPreview trên Desktop khi chuột giữ trên thanh tua >= 150ms
    if (
      !hasActivatedPreview &&
      e.pointerType === 'mouse' &&
      typeof window !== 'undefined' &&
      window.innerWidth >= 768 &&
      !previewHoverTimerRef.current
    ) {
      previewHoverTimerRef.current = setTimeout(() => {
        setHasActivatedPreview(true);
        previewHoverTimerRef.current = null;
      }, 150);
    }

    if (isDraggingRef.current) {
      if (progressFillRef.current) {
        progressFillRef.current.style.width = `${pos * 100}%`;
      }
      setProgress(pos * 100);
    }
  };

  const handlePointerLeave = () => {
    if (previewHoverTimerRef.current) {
      clearTimeout(previewHoverTimerRef.current);
      previewHoverTimerRef.current = null;
    }
    if (!isDraggingRef.current) {
      setHoverPos(null);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (previewHoverTimerRef.current) {
      clearTimeout(previewHoverTimerRef.current);
      previewHoverTimerRef.current = null;
    }
    if (isDraggingRef.current) {
      isDraggingRef.current = false;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch (err) {}
      const pos = calculateProgress(e.clientX, e.clientY);
      if (videoRef.current && duration) {
        videoRef.current.currentTime = pos * duration;
      }
      setHoverPos(null);
    }
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (previewHoverTimerRef.current) {
      clearTimeout(previewHoverTimerRef.current);
      previewHoverTimerRef.current = null;
    }
    isDraggingRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch (err) {}
    setHoverPos(null);
  };

  const clickTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  const handleVideoClick = (e: React.MouseEvent<HTMLVideoElement>) => {
    if (showSpeedMenu || showQualityMenu) {
      setShowSpeedMenu(false);
      setShowQualityMenu(false);
      return;
    }

    const rect = e.currentTarget.getBoundingClientRect();
    const clickX = e.clientX - rect.left;

    if (e.detail === 1) {
      clickTimeoutRef.current = setTimeout(() => {
        if (isPlaying && !showControls) {
          showControlsTemporarily();
        } else {
          togglePlay();
        }
      }, 250);
    } else if (e.detail === 2) {
      if (clickTimeoutRef.current) {
        clearTimeout(clickTimeoutRef.current);
      }
      if (clickX > rect.width / 2) {
        skipForward();
      } else {
        skipBackward();
      }
    }
  };

  const showControlsTemporarily = () => {
    setShowControls(true);
    if (controlsTimeoutRef.current) {
      clearTimeout(controlsTimeoutRef.current);
    }
    controlsTimeoutRef.current = setTimeout(() => {
      if (videoRef.current && !videoRef.current.paused) {
        setShowControls(false);
      }
    }, 1500); // 1.5s is a better balance for mobile
  };

  // Keyboard shortcuts
  useVideoHotkeys({
    onTogglePlay: togglePlay,
    onSkipForward: skipForward,
    onSkipBackward: skipBackward,
    onToggleFullscreen: toggleFullscreen,
    onToggleMute: toggleMute,
    onShowControls: showControlsTemporarily,
    enabled: true,
  });

  const introLen = movieSettings.introDuration;
  const outroLen = movieSettings.outroDuration;

  const showSkipIntro = currentTime > 0 && currentTime < introLen;
  const showNextEpisode = duration > 0 && (duration - currentTime < outroLen);

  const handleSkipIntro = () => {
    if (videoRef.current) {
      videoRef.current.currentTime = introLen; // Skip to configured intro end
      showControlsTemporarily();
    }
  };

  const handleNextEpisode = async () => {
    if (onNextEpisode) {
      onNextEpisode();
      return;
    }

    if (nextEpisodeUrl) {
      // Exit fullscreen if active to prevent UI freeze on Chrome/Safari
      if (
        document.fullscreenElement ||
        (document as any).webkitFullscreenElement ||
        (document as any).mozFullScreenElement ||
        (document as any).msFullscreenElement
      ) {
        try {
          if (document.exitFullscreen) {
            await document.exitFullscreen();
          } else if ((document as any).webkitExitFullscreen) {
            await (document as any).webkitExitFullscreen();
          } else if ((document as any).mozCancelFullScreen) {
            await (document as any).mozCancelFullScreen();
          } else if ((document as any).msExitFullscreen) {
            await (document as any).msExitFullscreen();
          }
        } catch (err) {
          console.error('Error exiting fullscreen before navigation:', err);
        }
      }
      router.push(nextEpisodeUrl);
    }
  };

  useEffect(() => {
    handleNextEpisodeRef.current = handleNextEpisode;
  });

  return (
    <div
      ref={containerRef}
      className={cn(
        "relative w-full bg-black overflow-hidden group transition-all duration-300",
        isFullscreen ? "fixed inset-0 z-[9999] rounded-0" : "aspect-video rounded-xl"
      )}
      onMouseMove={showControlsTemporarily}
      onMouseLeave={() => isPlaying && setShowControls(false)}
    >
      <div 
        className="relative w-full h-full flex items-center justify-center bg-black"
        style={isRotated && isFullscreen ? { 
          width: windowDims.height > 0 ? `${windowDims.height}px` : '100dvh', 
          height: windowDims.width > 0 ? `${windowDims.width}px` : '100dvw', 
          position: 'absolute',
          top: '50%', 
          left: '50%', 
          transform: 'translate(-50%, -50%) rotate(90deg)' 
        } : {}}
      >
        {/* Top Controls */}
        <div
          className={cn(
            "absolute top-0 left-0 right-0 bg-gradient-to-b from-black/90 via-black/40 to-transparent pb-16 pt-3 sm:pt-4 px-3 sm:px-4 transition-opacity duration-300 flex items-center justify-between z-20 gap-2",
            showControls || !isPlaying || isLoading ? "opacity-100" : "opacity-0 pointer-events-none"
          )}
        >
          {/* Top Left: Nút chuyển sang Iframe luôn hiển thị khi có linkEmbed */}
          <div className="flex items-center gap-2 pointer-events-auto">
            {linkEmbed && onSwitchIframe && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onSwitchIframe('Người dùng chủ động chuyển sang Iframe');
                }}
                className="flex items-center gap-1.5 px-2.5 sm:px-3 py-1 sm:py-1.5 bg-black/75 hover:bg-zinc-800 text-yellow-300 hover:text-yellow-200 border border-yellow-500/50 hover:border-yellow-400 rounded-lg text-[11px] sm:text-xs font-semibold shadow-lg backdrop-blur-md transition-all active:scale-95 cursor-pointer"
                title="Bấm để chuyển sang nguồn phát Iframe (Dự phòng cho iOS / Safari)"
              >
                <Tv className="w-3.5 h-3.5 text-yellow-400 shrink-0" />
                <span className="whitespace-nowrap">Đổi sang Iframe</span>
              </button>
            )}
          </div>

          {/* Top Right: Chất lượng, Tốc độ & Cài đặt */}
          <div className="flex items-center gap-2 sm:gap-3 pointer-events-auto">
          {/* Quality Menu */}
          <QualitySelector
            qualityLevels={qualityLevels}
            currentQuality={currentQuality}
            isOpen={showQualityMenu}
            onToggle={(e) => {
              e.stopPropagation();
              setShowSpeedMenu(false);
              setShowQualityMenu(!showQualityMenu);
            }}
            onSelectQuality={changeQuality}
          />

          {/* Speed Menu */}
          <div className="relative">
            {showSpeedMenu && (
              <div className="absolute top-full right-0 mt-2 bg-black/90 backdrop-blur-md rounded-lg p-1 min-w-[80px] flex flex-col items-center z-50 shadow-xl border border-zinc-800">
                {speeds.map((s) => (
                  <button
                    key={s}
                    onClick={(e) => { e.stopPropagation(); changeSpeed(s); }}
                    className={cn(
                      "w-full text-xs py-2 px-3 rounded hover:bg-white/20 transition-colors text-center",
                      playbackRate === s ? "text-red-500 font-bold bg-white/10" : "text-white"
                    )}
                  >
                    {s === 1 ? 'Chuẩn' : `${s}x`}
                  </button>
                ))}
              </div>
            )}
            <button
              onClick={(e) => {
                e.stopPropagation();
                setShowQualityMenu(false);
                setShowSpeedMenu(!showSpeedMenu);
              }}
              className="text-white hover:text-red-500 transition-colors text-xs font-semibold h-8 w-8 flex items-center justify-center rounded hover:bg-white/10"
              title="Tốc độ phát"
            >
              {playbackRate}x
            </button>
          </div>

          <button
            onClick={(e) => { e.stopPropagation(); setShowSettingsModal(true); }}
            className="text-white hover:text-red-500 transition-colors h-8 w-8 flex items-center justify-center rounded hover:bg-white/10"
            title="Cài đặt Intro/Outro"
          >
            <Settings className="w-5 h-5" />
          </button>
          </div>
        </div>

        <video
          ref={videoRef}
          className="absolute inset-0 w-full h-full object-contain"
          onClick={handleVideoClick}
          playsInline
          {...{
            'webkit-playsinline': 'true',
          }}
          preload="auto"
          poster={poster}
          onLoadedData={(e) => { 
            e.currentTarget.playbackRate = playbackRate; 
            e.currentTarget.volume = volume;
            e.currentTarget.muted = isMuted;
          }}
        />

      {/* Loading spinner with Network Warning */}
      {isLoading && !hasError && (
        <div className={cn(
          "absolute inset-0 flex flex-col items-center justify-center z-30 p-4 text-center transition-all duration-200 pointer-events-none",
          currentTime > 0 ? "bg-black/20" : "bg-black/60 backdrop-blur-sm"
        )}>
          <Loader2 className="w-10 h-10 text-red-600 animate-spin mb-3" />
          {currentTime === 0 && (
            <p className="text-white text-xs sm:text-sm font-medium">Đang kết nối luồng video...</p>
          )}
          {slowNetworkWarning && (
            <div className="mt-3 bg-zinc-900/95 border border-yellow-500/30 rounded-lg px-3 py-2 text-xs text-yellow-400 max-w-sm animate-pulse shadow-lg">
              ⚠️ Mạng đang chậm hoặc server phản hồi lâu. Bạn có thể thử chọn nguồn phát khác phía trên.
            </div>
          )}
          {linkEmbed && onSwitchIframe && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onSwitchIframe('Người dùng chuyển sang Iframe khi đang tải');
              }}
              className="mt-4 flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-amber-500 to-yellow-500 hover:from-amber-400 hover:to-yellow-400 text-zinc-950 font-bold rounded-xl text-xs sm:text-sm shadow-2xl transition-all active:scale-95 cursor-pointer pointer-events-auto border border-yellow-200"
            >
              <Tv className="w-4 h-4 fill-current shrink-0" />
              <span>Không phát được trên iOS? Bấm dùng Iframe</span>
            </button>
          )}
        </div>
      )}

      {/* Explicit Video Error Overlay */}
      {hasError && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-zinc-950/95 z-40 p-6 text-center">
          <div className="w-12 h-12 sm:w-14 sm:h-14 rounded-full bg-red-500/10 border border-red-500/30 flex items-center justify-center mb-3 sm:mb-4 text-red-500 shadow-lg shadow-red-500/10">
            <AlertTriangle className="w-6 h-6 sm:w-8 sm:h-8" />
          </div>
          <h3 className="text-base sm:text-lg font-bold text-white mb-1 sm:mb-2">Lỗi Nguồn Phát Video</h3>
          <p className="text-xs sm:text-sm text-zinc-400 max-w-md mb-5 leading-relaxed">
            {errorMessage || 'Không thể kết nối hoặc phát nguồn video này.'}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              onClick={() => setRetryCount((c) => c + 1)}
              className="flex items-center gap-2 px-4 py-2 bg-red-600 hover:bg-red-500 text-white rounded-lg text-xs sm:text-sm font-medium transition-all shadow-lg shadow-red-600/20 active:scale-95 cursor-pointer"
            >
              <RefreshCw className="w-4 h-4" />
              <span>Thử tải lại</span>
            </button>

            {linkEmbed && onSwitchIframe && (
              <button
                onClick={() => onSwitchIframe()}
                className="flex items-center gap-2 px-4 py-2 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded-lg text-xs sm:text-sm font-medium transition-all border border-zinc-700 active:scale-95 cursor-pointer"
              >
                <ExternalLink className="w-4 h-4" />
                <span>Dùng Iframe Dự Phòng</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Settings Modal */}
      <VideoSettingsModal
        isOpen={showSettingsModal}
        onClose={() => setShowSettingsModal(false)}
        movieSettings={movieSettings}
        playerSettings={playerSettings}
        onSaveSettings={saveSettings}
        autoSkipAds={autoSkipAds}
        onToggleAutoSkipAds={toggleAutoSkipAds}
        linkEmbed={linkEmbed}
        onSwitchIframe={onSwitchIframe}
      />

      {/* Toast thông báo đã tự động bỏ qua quảng cáo */}
      <AdSkippedToast message={adSkippedToast} />

      {/* Center play and skip buttons */}
      {(showControls || !isPlaying) && !isLoading && (
        <div 
          onClick={(e) => e.stopPropagation()}
          className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 flex items-center justify-center gap-6 sm:gap-12 z-30 transition-opacity duration-300 pointer-events-auto"
        >
          <button 
            onClick={(e) => { e.stopPropagation(); skipBackward(); }}
            className="w-10 h-10 sm:w-14 sm:h-14 rounded-full bg-black/30 hover:bg-black/60 text-white flex items-center justify-center backdrop-blur-sm transition-all hover:scale-110"
            title={`Tua lại ${playerSettings.skipDuration}s`}
          >
            <Rewind className="w-5 h-5 sm:w-6 sm:h-6 fill-current" />
          </button>
          
          <button 
            onClick={(e) => { e.stopPropagation(); togglePlay(); }}
            className="w-14 h-14 sm:w-16 sm:h-16 rounded-full bg-red-600/70 hover:bg-red-600 text-white flex items-center justify-center backdrop-blur-sm shadow-xl shadow-red-600/20 transition-all hover:scale-110"
            title={isPlaying ? "Tạm dừng" : "Phát"}
          >
            {isPlaying ? (
              <Pause className="w-6 h-6 sm:w-8 sm:h-8 fill-current" />
            ) : (
              <Play className="w-6 h-6 sm:w-8 sm:h-8 fill-current ml-1" />
            )}
          </button>
          
          <button 
            onClick={(e) => { e.stopPropagation(); skipForward(); }}
            className="w-10 h-10 sm:w-14 sm:h-14 rounded-full bg-black/30 hover:bg-black/60 text-white flex items-center justify-center backdrop-blur-sm transition-all hover:scale-110"
            title={`Tua tới ${playerSettings.skipDuration}s`}
          >
            <FastForward className="w-5 h-5 sm:w-6 sm:h-6 fill-current" />
          </button>
        </div>
      )}

      {/* Smart Action Buttons (Skip Intro & Next Episode & Skip Ad) */}
      <div className="absolute bottom-24 right-4 sm:right-6 flex flex-col gap-3 items-end z-20 pointer-events-none">
        {/* Nút bỏ qua quảng cáo khi user không bật autoSkip */}
        <AdSkipOverlay
          activeAdInfo={activeAdInfo}
          autoSkipAds={autoSkipAds}
          currentTime={currentTime}
          onSkipAd={() => {
            if (videoRef.current && activeAdInfo) {
              skipAdRange(videoRef.current, activeAdInfo, undefined, {
                force: true,
                toastPrefix: '⚡ Đã bỏ qua',
              });
            }
          }}
        />
        {showSkipIntro && (
          <button
            onClick={(e) => { e.stopPropagation(); handleSkipIntro(); }}
            className={cn(
              "bg-black/60 hover:bg-white hover:text-black text-white px-4 py-2 rounded font-semibold backdrop-blur-md transition-all border border-zinc-700 hover:border-white pointer-events-auto",
              showControls ? "opacity-100 translate-y-0" : "opacity-0 translate-y-2 pointer-events-none"
            )}
          >
            Bỏ qua Intro
          </button>
        )}
        
        {showNextEpisode && nextEpisodeUrl && (
          <button
            onClick={(e) => { e.stopPropagation(); handleNextEpisode(); }}
            className="bg-red-600 hover:bg-red-500 text-white px-5 py-3 rounded font-bold shadow-2xl transition-all pointer-events-auto flex items-center gap-2 hover:scale-105 animate-in fade-in slide-in-from-right-4 duration-500"
          >
            Tập tiếp theo
            <FastForward className="w-5 h-5 fill-current" />
          </button>
        )}
      </div>

      {/* Controls bar */}
      <div
        className={cn(
          'absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/90 via-black/50 to-transparent pt-16 pb-3 px-4 transition-opacity duration-300',
          showControls || !isPlaying ? 'opacity-100' : 'opacity-0 pointer-events-none'
        )}
      >
        {/* Progress bar */}
        <div className="relative w-full">
          {/* Preview Box - Giữ instance HLS sau lần hover đầu tiên để không tải lại playlist liên tục */}
          {hasActivatedPreview && duration > 0 && (
            <div 
              className={cn(
                "hidden md:flex absolute bottom-full mb-4 transform -translate-x-1/2 flex-col items-center pointer-events-none transition-opacity duration-200",
                hoverPos !== null ? "opacity-100 visible" : "opacity-0 invisible"
              )}
              style={{ left: `${(hoverPos ?? 0) * 100}%` }}
            >
              <div className="w-48 sm:w-64 md:w-80 aspect-video bg-black rounded-lg border-2 border-zinc-500 overflow-hidden shadow-2xl relative mb-1">
                <VideoPreview url={url} time={hoverTime} isActive={hoverPos !== null} />
              </div>
              <div className="bg-black/80 backdrop-blur-sm text-white text-xs px-2 py-1 rounded font-mono shadow">
                {formatTime(hoverTime)}
              </div>
            </div>
          )}

          <div
            ref={progressBarRef}
            className="w-full h-1.5 bg-zinc-700 rounded-full cursor-pointer mb-3 group/progress hover:h-2.5 transition-all touch-none relative overflow-hidden"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerLeave={handlePointerLeave}
            onPointerCancel={handlePointerCancel}
          >
            {/* Thanh hiển thị lượng video đã tải trước (buffer bar) */}
            <div
              ref={bufferFillRef}
              className="absolute left-0 top-0 bottom-0 bg-white/25 rounded-full pointer-events-none transition-all duration-200 z-10"
              style={{ width: '0%' }}
            />
            {/* Ad markers on progress bar */}
            {duration > 0 && adRanges.map((ad, idx) => {
              const leftPct = Math.max(0, Math.min(100, (ad.start / duration) * 100));
              const widthPct = Math.max(0, Math.min(100 - leftPct, Math.max((ad.duration / duration) * 100, 0.6)));
              return (
                <div 
                  key={idx}
                  className="absolute top-0 bottom-0 bg-yellow-400/90 rounded-full pointer-events-none z-15"
                  style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                  title={`Quảng cáo (${Math.round(ad.duration)}s - Tự động bỏ qua)`}
                />
              );
            })}
            <div
              ref={progressFillRef}
              className="h-full bg-red-600 rounded-full relative z-20"
              style={{ width: `${progress}%` }}
            >
              <div className="absolute right-0 top-1/2 -translate-y-1/2 w-3.5 h-3.5 bg-red-500 rounded-full shadow-lg opacity-0 group-hover/progress:opacity-100 transition-opacity" />
            </div>
          </div>
        </div>

        {/* Bottom controls */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <button
              onClick={togglePlay}
              className="text-white hover:text-red-500 transition-colors"
            >
              {isPlaying ? <Pause className="w-5 h-5 fill-current" /> : <Play className="w-5 h-5 fill-current" />}
            </button>
            <div className="flex items-center group/volume relative">
              <button
                onClick={toggleMute}
                className="text-white hover:text-red-500 transition-colors"
                title={isMuted || volume === 0 ? "Bật âm thanh" : "Tắt âm thanh"}
              >
                {isMuted || volume === 0 ? <VolumeX className="w-5 h-5" /> : <Volume2 className="w-5 h-5" />}
              </button>
              <div className="w-0 overflow-hidden group-hover/volume:w-16 sm:group-hover/volume:w-20 transition-all duration-200 flex items-center ml-1">
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={isMuted ? 0 : volume}
                  onChange={(e) => handleVolumeChange(parseFloat(e.target.value))}
                  className="w-14 sm:w-16 h-1 bg-zinc-700 rounded-lg appearance-none cursor-pointer accent-red-600"
                />
              </div>
            </div>
            <span ref={timeDisplayRef} className="text-xs text-zinc-300 font-mono">
              {formatTime(currentTime)} / {formatTime(duration)}
            </span>
          </div>
          <div className="flex items-center gap-3 relative">
            {title && (
              <span className="text-xs text-zinc-400 hidden lg:block truncate max-w-[200px]">
                {title}
              </span>
            )}

            {isPiPSupported && (
              <button
                onClick={togglePiP}
                className="text-white hover:text-red-500 transition-colors"
                title="Picture in Picture"
              >
                <PictureInPicture className="w-5 h-5" />
              </button>
            )}

            <button
              onClick={toggleFullscreen}
              className="text-white hover:text-red-500 transition-colors"
              title="Toàn màn hình"
            >
              {isFullscreen ? <Minimize className="w-5 h-5" /> : <Maximize className="w-5 h-5" />}
            </button>
            {isFullscreen && (
              <button
                onClick={toggleRotation}
                className="text-white hover:text-red-500 transition-colors md:hidden"
                title="Xoay màn hình"
              >
                <RotateCw className={cn("w-5 h-5 transition-transform", isRotated && "rotate-90")} />
              </button>
            )}
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}

// ─── Video Preview ───────────────────────────────────────────
// Chỉ hiển thị trên desktop, giữ nguyên instance HLS và có debounce để tránh tạo nhiều HLS connection

function VideoPreview({ url, time, isActive }: { url: string; time: number; isActive: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let isCancelled = false;
    let hls: Hls | null = null;

    import('hls.js').then((HlsModule) => {
      if (isCancelled) return;
      const Hls = HlsModule.default;
      if (Hls.isSupported()) {
        hls = new Hls({
          maxBufferLength: 1,
          maxMaxBufferLength: 2,
          enableWorker: true,
          startLevel: 0,
          capLevelToPlayerSize: true,
          startFragPrefetch: false,
          maxBufferSize: 10 * 1000 * 1000,
        });
        hls.loadSource(url);
        hls.attachMedia(video);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = url;
      }
    });

    return () => {
      isCancelled = true;
      hls?.destroy();
      if (video) {
        video.removeAttribute('src');
        video.load();
      }
    };
  }, [url]);

  useEffect(() => {
    if (!isActive) return;
    const timer = setTimeout(() => {
      if (videoRef.current && Math.abs(videoRef.current.currentTime - time) > 1.5) {
        videoRef.current.currentTime = time;
      }
    }, 250);

    return () => clearTimeout(timer);
  }, [time, isActive]);

  return <video ref={videoRef} className="w-full h-full object-cover" muted playsInline />;
}

// ─── Iframe Player ───────────────────────────────────────────

function IframePlayer({ 
  url, 
  title, 
  isFallback,
  fallbackReason,
  onRetryM3u8,
  movieSlug,
  episodeSlug,
  serverIndex = 0,
  episodeIndex = 0,
  source,
  movie,
  isHistorySaveReady = true,
  serverSwitchToken = 0,
  latestPlaybackRef,
  lastHandledSwitchTokenRef,
}: { 
  url: string; 
  title?: string;
  isFallback?: boolean;
  fallbackReason?: string | null;
  onRetryM3u8?: () => void;
  movieSlug?: string;
  episodeSlug?: string;
  serverIndex?: number;
  episodeIndex?: number;
  source?: string;
  movie?: any;
  isHistorySaveReady?: boolean;
  serverSwitchToken?: number;
  latestPlaybackRef?: React.RefObject<PlaybackSnapshot | null>;
  lastHandledSwitchTokenRef?: React.RefObject<number>;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const trimmedUrl = (url || '').trim();
  const safeUrl = trimmedUrl.startsWith('//')
    ? `https:${trimmedUrl}`
    : trimmedUrl.replace(/^http:\/\//i, 'https://');
  const movieRef = useRef(movie);
  const lastSavedKeyRef = useRef<string | null>(null);
  const hasMovie = !!movie;

  useEffect(() => {
    movieRef.current = movie;
  }, [movie]);

  // Nếu là server Iframe: lưu ngay position = 0 (không cần lưu mốc thời gian để tua)
  useEffect(() => {
    if (lastHandledSwitchTokenRef && serverSwitchToken) {
      lastHandledSwitchTokenRef.current = serverSwitchToken;
    }
    if (latestPlaybackRef) {
      latestPlaybackRef.current = {
        movieSlug: movieSlug || '',
        episodeSlug: episodeSlug || '',
        serverIndex,
        episodeIndex,
        time: 0,
        duration: 0,
        isIframe: true,
      };
    }

    if (!isHistorySaveReady) return;
    if (!movieSlug || !episodeSlug || !hasMovie || !movieRef.current) return;

    const saveKey = `${movieSlug}:${serverIndex}:${episodeIndex}:${episodeSlug}:${url}`;
    if (lastSavedKeyRef.current === saveKey) return;
    lastSavedKeyRef.current = saveKey;

    persistWatchProgress({
      movie: movieRef.current,
      movieSlug,
      episodeSlug,
      serverIndex,
      episodeIndex,
      source,
      time: 0,
      duration: 0,
      force: true,
      allowZeroPosition: true,
      resetPosition: true,
    });
  }, [
    movieSlug,
    episodeSlug,
    serverIndex,
    episodeIndex,
    url,
    source,
    hasMovie,
    isHistorySaveReady,
    serverSwitchToken,
    latestPlaybackRef,
    lastHandledSwitchTokenRef,
  ]);

  // Dùng useLayoutEffect để cleanup chạy đồng bộ TRƯỚC khi React gỡ node hoặc <Activity> ẩn (display: none)
  useLayoutEffect(() => {
    const el = iframeRef.current;
    if (el && safeUrl && el.getAttribute('src') !== safeUrl) {
      el.src = safeUrl;
    }
    return () => {
      if (el) {
        el.src = 'about:blank';
      }
    };
  }, [safeUrl]);

  return (
    <div className="relative w-full aspect-video bg-black rounded-xl overflow-hidden group">
      <iframe
        ref={iframeRef}
        key={safeUrl}
        src={safeUrl}
        title={title || 'Video player'}
        className="w-full h-full border-0"
        allowFullScreen
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen"
        loading="eager"
        referrerPolicy="strict-origin-when-cross-origin"
      />
      {/* Top Bar của Iframe Player: Luôn hiện badge nguồn & nút chuyển về HLS nếu có */}
      <div className="absolute top-3 left-3 z-20 flex items-center gap-2 pointer-events-auto">
        <div className="flex items-center gap-1.5 bg-black/80 backdrop-blur-md px-2.5 py-1.5 rounded-lg border border-yellow-500/40 text-xs text-yellow-300 shadow-xl">
          <span className="flex h-2 w-2 relative">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-yellow-400 opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-yellow-500"></span>
          </span>
          <span className="font-medium text-[11px] sm:text-xs">
            {fallbackReason ? `Iframe: ${fallbackReason}` : isFallback ? 'Nguồn Iframe (Dự phòng)' : 'Nguồn Iframe'}
          </span>
        </div>

        {onRetryM3u8 && (
          <button
            type="button"
            onClick={onRetryM3u8}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-black/80 hover:bg-zinc-800 text-zinc-200 hover:text-white border border-zinc-700 hover:border-zinc-500 text-[11px] sm:text-xs font-semibold shadow-xl backdrop-blur-md transition-all active:scale-95 cursor-pointer"
            title="Thử lại kết nối luồng trực tiếp HLS"
          >
            <RefreshCw className="w-3.5 h-3.5 text-red-500 shrink-0" />
            <span>Đổi về HLS</span>
          </button>
        )}
      </div>

      {/* Nút mở tab mới (luôn hiện mờ trên mobile, hiện rõ khi hover trên desktop) */}
      <div className="absolute top-3 right-3 opacity-90 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity z-20 flex items-center gap-2 bg-black/80 backdrop-blur-md px-3 py-1.5 rounded-lg border border-white/10 text-xs text-zinc-300 pointer-events-auto">
        <span className="font-medium text-zinc-400 hidden xs:inline">Nguồn Iframe</span>
        <a
          href={safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1 text-red-400 hover:text-red-300 font-bold ml-1 transition-colors"
        >
          <ExternalLink className="w-3.5 h-3.5" />
          <span>Mở tab mới</span>
        </a>
      </div>
    </div>
  );
}
