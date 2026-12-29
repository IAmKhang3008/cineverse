import { useEffect, useState, useRef, useCallback, useMemo } from "react";
import { useParams, Link, useLocation, useNavigate } from "react-router-dom";
import { api, getImageUrl, searchTmdbWithCache, hasForeignTitleChars, getCachedCanonicalTitle, resolveCanonicalTitleAsync } from "@/lib/api";
import { getMoviePosterSync } from "@/utils/imageUtils";
import { Play, Settings, SkipForward, Volume2, Maximize, AlertCircle, Film, Heart, ArrowLeft, ExternalLink, Tv, Sparkles, RefreshCcw } from "lucide-react";
import { useHistory } from "@/hooks/useHistory";
import { useFavorites } from "@/hooks/useFavorites";
import { useToast } from "@/contexts/ToastContext";
import { decodeHtml, cn, cleanLangString } from "@/lib/utils";
import { motion } from "motion/react";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { toMovieTitleCase } from "@/lib/utils";
import { Skeleton } from "@/components/Skeleton";

type EmbedProvider = 'vidsrc' | 'embedmaster';

const VIDSRC_HOST_SUFFIXES = ['vidsrc.sh', 'vidsrc.me', 'vidsrc.to', 'vidsrc.xyz', 'vidsrc.in', 'vidsrc.pm', 'vidsrc.net', 'vidsrc.cc', 'vidsrc-ip.com'];
const EMBEDMASTER_HOST_SUFFIXES = ['embedmaster.link', 'embedmaster.com'];

function isAllowedHost(origin: string, suffixes: string[]): boolean {
  if (!origin) return false;
  try {
    const hostname = new URL(origin).hostname.toLowerCase();
    return suffixes.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

function isAllowedVidSrcOrigin(origin: string): boolean {
  return isAllowedHost(origin, VIDSRC_HOST_SUFFIXES);
}

function isAllowedEmbedMasterOrigin(origin: string): boolean {
  return isAllowedHost(origin, EMBEDMASTER_HOST_SUFFIXES);
}

function formatTimestamp(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds || 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => n.toString().padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

function extractEmbedDetails(rawUrl?: string): { mediaType: 'movie' | 'tv'; id?: string; season?: string; episode?: string } | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    const tvPathMatch = parsed.pathname.match(/\/tv\/([^/]+)\/(\d+)(?:\/|-)?(\d+)/);
    if (tvPathMatch) {
      return {
        mediaType: 'tv',
        id: tvPathMatch[1],
        season: String(parseInt(tvPathMatch[2], 10)),
        episode: String(parseInt(tvPathMatch[3], 10)),
      };
    }
    const moviePathMatch = parsed.pathname.match(/\/movie\/([^/]+)/);
    if (moviePathMatch) {
      return { mediaType: 'movie', id: moviePathMatch[1] };
    }
    const tvQueryId = parsed.searchParams.get('tmdb') || parsed.searchParams.get('imdb');
    if (parsed.pathname.includes('/tv') && tvQueryId) {
      const season = parsed.searchParams.get('season');
      const episode = parsed.searchParams.get('episode');
      return {
        mediaType: 'tv',
        id: tvQueryId,
        season: season ? String(parseInt(season, 10)) : undefined,
        episode: episode ? String(parseInt(episode, 10)) : undefined,
      };
    }
    if (parsed.pathname.includes('/movie') && tvQueryId) {
      return { mediaType: 'movie', id: tvQueryId };
    }
  } catch {
    return null;
  }
  return null;
}

function buildProgressKeys(
  provider: EmbedProvider,
  movie: any,
  episode: any,
  embedUrl?: string,
  eventInfo?: { imdb?: string | null; tmdb?: string | number | null; mediaType?: string | null; season?: string | number | null; episode?: string | number | null }
): string[] {
  const keys = new Set<string>();
  const prefix = provider === 'vidsrc' ? 'vidsrc_progress' : 'embedmaster_progress';
  const details = extractEmbedDetails(embedUrl);

  const isTv =
    eventInfo?.mediaType === 'tv' ||
    details?.mediaType === 'tv' ||
    movie?.tmdb?.type === 'tv' ||
    movie?.type === 'series' ||
    movie?.type === 'tvshows';

  const epMatch = episode?.name?.match(/\d+/) || episode?.slug?.match(/\d+/);
  const season = String(eventInfo?.season ?? details?.season ?? (movie as any)?.season ?? (movie?.tmdb as any)?.season ?? 1);
  const ep = String(eventInfo?.episode ?? details?.episode ?? (epMatch ? parseInt(epMatch[0], 10) : 1));

  const candidateIds = [
    eventInfo?.tmdb,
    eventInfo?.imdb,
    details?.id,
    movie?.tmdb?.id,
    (movie?.tmdb as any)?.imdb_id,
  ]
    .filter((v) => v !== null && v !== undefined && String(v).trim() !== '')
    .map((v) => String(v).trim());

  for (const id of candidateIds) {
    keys.add(isTv ? `${prefix}_${id}_${season}_${ep}` : `${prefix}_${id}`);
  }

  if (keys.size === 0 && movie?.slug) {
    keys.add(isTv ? `${prefix}_slug_${movie.slug}_${season}_${ep}` : `${prefix}_slug_${movie.slug}`);
  }

  return Array.from(keys);
}

function readSavedProgress(keys: string[]): number {
  try {
    for (const key of keys) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const num = parseFloat(raw);
      if (Number.isFinite(num) && num > 5) {
        return num;
      }
    }
  } catch {
    // Ignore storage read errors
  }
  return 0;
}

function writeSavedProgress(keys: string[], seconds: number): void {
  if (!Number.isFinite(seconds) || seconds <= 5) return;
  const val = Math.floor(seconds).toString();
  try {
    for (const key of keys) {
      localStorage.setItem(key, val);
    }
  } catch {
    // Ignore storage quota errors
  }
}

function clearSavedProgress(keys: string[]): void {
  try {
    for (const key of keys) {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}

const OPENED_PLAYER_KEYS_STORAGE = 'cineverse_opened_player_keys';
const IDENTITY_QUERY_PARAMS = ['tmdb', 'imdb', 'season', 'episode'];
const openedPlayerKeysMemory = new Set<string>();

function hydrateOpenedPlayerKeys(): Set<string> {
  if (openedPlayerKeysMemory.size > 0) return openedPlayerKeysMemory;
  try {
    const raw = sessionStorage.getItem(OPENED_PLAYER_KEYS_STORAGE);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item) {
            openedPlayerKeysMemory.add(item);
          }
        }
      }
    }
  } catch {
    // Ignore sessionStorage errors
  }
  return openedPlayerKeysMemory;
}

function recordOpenedPlayerKey(key: string): void {
  if (!key) return;
  const set = hydrateOpenedPlayerKeys();
  set.add(key);
  try {
    sessionStorage.setItem(OPENED_PLAYER_KEYS_STORAGE, JSON.stringify(Array.from(set)));
  } catch {
    // Ignore sessionStorage errors
  }
}

function normalizePlayerKey(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    const base = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '').toLowerCase();
    const idParts: string[] = [];
    for (const param of IDENTITY_QUERY_PARAMS) {
      const val = parsed.searchParams.get(param);
      if (val) idParts.push(`${param}=${val.toLowerCase()}`);
    }
    return idParts.length > 0 ? `${base}?${idParts.join('&')}` : base;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

export default function Watch() {
  const { slug } = useParams<{ slug: string }>();
  const [movie, setMovie] = useState<any>(null);
  const [bestPosterUrl, setBestPosterUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!movie) return;
    import('@/utils/imageUtils').then(({ getMoviePoster }) => {
      getMoviePoster(
        movie.tmdb?.poster_path || movie.poster_path,
        movie.name || movie.origin_name,
        movie.poster_url || movie.thumb_url,
        'w780'
      ).then(url => setBestPosterUrl(url));
    });
  }, [movie]);

  const [episodes, setEpisodes] = useState<any[]>([]);
  const [currentEpisode, setCurrentEpisode] = useState<any>(null);
  const [currentServer, setCurrentServer] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [cinemaMode, setCinemaMode] = useState(false);
  const [autoPlay, setAutoPlay] = useState(true);
  const [relatedMovies, setRelatedMovies] = useState<any[]>([]);
  const [loadingRelated, setLoadingRelated] = useState<boolean>(true);
  const [relatedRetryNonce, setRelatedRetryNonce] = useState<number>(0);

  // Saved progress state (VidSrc & EmbedMaster postMessage API)
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [lastSavedTime, setLastSavedTime] = useState<number>(0);

  // Refs to avoid stale closures inside the window message listener
  const activeMovieRef = useRef<any>(null);
  const activeEpisodeRef = useRef<any>(null);
  const autoPlayRef = useRef<boolean>(true);
  const hasHandledCompleteRef = useRef<boolean>(false);
  const handleNextEpisodeRef = useRef<() => void>(() => {});

  useEffect(() => {
    activeMovieRef.current = movie;
    activeEpisodeRef.current = currentEpisode;
    autoPlayRef.current = autoPlay;
  }, [movie, currentEpisode, autoPlay]);

  useEffect(() => {
    const handlePlayerMessage = (event: MessageEvent) => {
      // Peachify
      if (event.origin === 'https://peachify.pro') {
        if (event.data?.type === 'MEDIA_DATA') {
          localStorage.setItem('peachifyProgress', JSON.stringify(event.data.data));
        }
        return;
      }

      // VidAPI
      if (event.origin === 'https://vaplayer.ru' || event.origin === 'https://vidapi.ru') {
        if (event.data?.type === 'PLAYER_EVENT') {
          const { player_info, player_status, player_progress } = event.data.data;
          if (player_status === 'playing') {
            const id = player_info.imdb || player_info.tmdb;
            if (id) {
              const key = player_info.mediaType === 'tv'
                ? `vidapi_progress_${id}_${player_info.season}_${player_info.episode}`
                : `vidapi_progress_${id}`;
              localStorage.setItem(key, player_progress.toString());
            }
          }
        }
        return;
      }

      // Parse JSON string payloads safely if needed
      let payload = event.data;
      if (typeof payload === 'string') {
        try {
          payload = JSON.parse(payload);
        } catch {
          if (autoPlayRef.current && payload === 'video_ended') {
            handleNextEpisodeRef.current();
          }
          return;
        }
      }

      if (!payload || typeof payload !== 'object') return;

      // VidSrc Player Events (https://vidsrc.sh)
      if (payload.type === 'PLAYER_EVENT' && payload.data && isAllowedVidSrcOrigin(event.origin)) {
        const { player_info, player_status, player_progress } = payload.data;
        const progressNum = typeof player_progress === 'number' ? player_progress : parseFloat(player_progress || '0');
        const keys = buildProgressKeys(
          'vidsrc',
          activeMovieRef.current,
          activeEpisodeRef.current,
          activeEpisodeRef.current?.link_embed,
          player_info
        );

        if (player_status === 'playing' || player_status === 'paused' || player_status === 'seeked') {
          if (player_status === 'playing') hasHandledCompleteRef.current = false;
          if (progressNum > 5 && keys.length > 0) {
            writeSavedProgress(keys, progressNum);
            setLastSavedTime(progressNum);
          }
        } else if (player_status === 'completed') {
          if (keys.length > 0) {
            clearSavedProgress(keys);
          }
          setLastSavedTime(0);
          if (autoPlayRef.current && !hasHandledCompleteRef.current) {
            hasHandledCompleteRef.current = true;
            handleNextEpisodeRef.current();
          }
        }
        return;
      }

      // EmbedMaster Player Events (https://embedmaster.link)
      if (payload.source === 'embedmaster_player' && isAllowedEmbedMasterOrigin(event.origin)) {
        const eventName = String(payload.event || '').toLowerCase();
        const info = payload.info;
        const keys = buildProgressKeys(
          'embedmaster',
          activeMovieRef.current,
          activeEpisodeRef.current,
          activeEpisodeRef.current?.link_embed
        );

        const rawTime =
          typeof info === 'number'
            ? info
            : typeof info?.currentTime === 'number'
            ? info.currentTime
            : typeof info?.time === 'number'
            ? info.time
            : typeof info?.position === 'number'
            ? info.position
            : typeof payload.time === 'number'
            ? payload.time
            : NaN;

        if (eventName === 'play' || eventName === 'playing') {
          hasHandledCompleteRef.current = false;
        } else if (
          eventName === 'pause' ||
          eventName === 'paused' ||
          eventName === 'time' ||
          eventName === 'timeupdate' ||
          eventName === 'progress' ||
          eventName === 'seek' ||
          eventName === 'seeked'
        ) {
          if (Number.isFinite(rawTime) && rawTime > 5 && keys.length > 0) {
            writeSavedProgress(keys, rawTime);
            setLastSavedTime(rawTime);
          }
        } else if (eventName === 'ended' || eventName === 'complete' || eventName === 'completed') {
          if (keys.length > 0) {
            clearSavedProgress(keys);
          }
          setLastSavedTime(0);
          if (autoPlayRef.current && !hasHandledCompleteRef.current) {
            hasHandledCompleteRef.current = true;
            handleNextEpisodeRef.current();
          }
        }
        return;
      }

      // Generic iframe ended fallback
      if (autoPlayRef.current && payload.event === 'ended' && !hasHandledCompleteRef.current) {
        hasHandledCompleteRef.current = true;
        handleNextEpisodeRef.current();
      }
    };

    window.addEventListener('message', handlePlayerMessage);
    return () => {
      window.removeEventListener('message', handlePlayerMessage);
    };
  }, []);

  const epDisplay = movie?.type === 'series'
    ? `Tập ${currentEpisode?.name || ''}`
    : 'Full';

  const pageTitle = movie
    ? `Xem ${toMovieTitleCase(movie.name)} - ${epDisplay} | Cineverse`
    : "Đang tải... | Cineverse";

  useDocumentTitle(pageTitle);

  const location = useLocation();
  const navigate = useNavigate();
  const fromSearch = location.state?.fromSearch;

  const { addToHistory, history } = useHistory();
  const { isFavorite, toggleFavorite } = useFavorites();
  const { showToast } = useToast();
  const playerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const fetchDetail = async () => {
      if (!slug) return;
      setLoading(true);
      setLoadingRelated(true);
      setRelatedMovies([]);
      try {
        const res = await api.getMovieDetail(slug);
        
        // Bảo vệ dữ liệu TMDB ID từ trang Detail, nhưng giữ nguyên tiêu đề chuẩn canonical
        const movieFromState = location.state?.movieDetail;
        if (movieFromState && res.movie) {
          if (movieFromState.tmdb?.id && !res.movie.tmdb?.id) {
            res.movie.tmdb = movieFromState.tmdb;
          }
          if ((!res.movie.name || hasForeignTitleChars(res.movie.name)) && movieFromState.name && !hasForeignTitleChars(movieFromState.name)) {
            res.movie.name = movieFromState.name;
          }
          if ((!res.movie.origin_name || hasForeignTitleChars(res.movie.origin_name)) && movieFromState.origin_name && !hasForeignTitleChars(movieFromState.origin_name)) {
            res.movie.origin_name = movieFromState.origin_name;
          }
        }

        setMovie(res.movie);
        
        // 1. Shallow copy to avoid mutating the cached res.episodes array
        // 2. Filter out any existing Multi-sub/vidstuck/vidsrc to prevent duplicate injections on re-renders/cache hits
        let fetchedEpisodes = [...(res.episodes || [])].filter(s => 
          !s.server_name?.includes('Multi-sub') && !s.server_name?.toLowerCase().includes('peachify')
        );
        
        // Inject Multi-sub servers if TMDB ID is available or resolved
        let tmdbId = res.movie?.tmdb?.id || movieFromState?.tmdb?.id;
        if (!tmdbId && res.movie) {
          const tmdbRes = await searchTmdbWithCache(res.movie);
          if (tmdbRes?.id) {
            tmdbId = String(tmdbRes.id);
            res.movie.tmdb = { ...(res.movie.tmdb || {}), id: tmdbId, type: tmdbRes.media_type, season: tmdbRes.season || 1 };
          }
        }

        const tmdbType = res.movie?.tmdb?.type;
        const localType = res.movie?.type;
        const epsCount = fetchedEpisodes[0]?.server_data?.length || 1;
        const totalEps = parseInt(res.movie?.episode_total || '1', 10);
        
        let isTv = false;
        if (tmdbType) {
          isTv = tmdbType === 'tv';
        } else {
          isTv = localType === 'series' || localType === 'tvshows' || epsCount > 1 || (localType === 'hoathinh' && totalEps > 1);
        }
        
        
        const fastSeason = (res.movie as any)?.season;
        const isSeries = isTv || epsCount > 1;
        const vidsrcId = tmdbId || (res.movie?.tmdb as any)?.imdb_id || '';
        const vidsrcTvParams = `ds_lang=en&autonext=${autoPlayRef.current ? '1' : '0'}`;
        const vidsrcMovieParams = 'ds_lang=en';

        if (isSeries) {
          let multiSub1Data: any[] = [];
          let multiSub2Data: any[] = [];
          
          if (fetchedEpisodes[0]?.server_data?.length) {
            fetchedEpisodes[0].server_data.forEach((ep) => {
               const epMatch = ep.name.match(/\d+/);
               // Parse to integer to remove leading zeros for EmbedMaster / VidSrc
               const epNum = epMatch ? parseInt(epMatch[0], 10).toString() : '1';
               const seasonNum = fastSeason || (res.movie?.tmdb as any)?.season || 1;
               
               // Multi-sub #1 (EmbedMaster)
               multiSub1Data.push({
                 ...ep,
                 slug: ep.slug + '-embedmaster',
                 link_embed: `https://embedmaster.link/tv/${tmdbId || ''}/${seasonNum}/${epNum}?skin=onyx&welcome_page=on&autoplay=on`
               });

               // Multi-sub #2 (VidSrc)
               multiSub2Data.push({
                 ...ep,
                 slug: ep.slug + '-vidsrc',
                 link_embed: `https://vidsrc.sh/embed/tv/${vidsrcId}/${seasonNum}/${epNum}?${vidsrcTvParams}`
               });
            });
          } else {
            // Fallback for TV series with no fetched episodes
            const seasonNum = fastSeason || (res.movie?.tmdb as any)?.season || 1;
            // Multi-sub #1 (EmbedMaster)
            multiSub1Data.push({
              name: 'Tập 1',
              slug: 'tap-1-embedmaster',
              filename: 'Tập 1',
              link_embed: `https://embedmaster.link/tv/${tmdbId || ''}/${seasonNum}/1?skin=onyx&welcome_page=on&autoplay=on`
            });
            // Multi-sub #2 (VidSrc)
            multiSub2Data.push({
              name: 'Tập 1',
              slug: 'tap-1-vidsrc',
              filename: 'Tập 1',
              link_embed: `https://vidsrc.sh/embed/tv/${vidsrcId}/${seasonNum}/1?${vidsrcTvParams}`
            });
          }

          if (multiSub1Data.length > 0) {
            fetchedEpisodes.push({ server_name: "Multi-sub #1", server_data: multiSub1Data });
            fetchedEpisodes.push({ server_name: "Multi-sub #2", server_data: multiSub2Data });
          }
        } else {
          // Movie (Single episode)
          // Multi-sub #1 (EmbedMaster)
          fetchedEpisodes.push({
            server_name: "Multi-sub #1",
            server_data: [{
              name: 'Full',
              slug: 'full-embedmaster',
              filename: 'Full',
              link_embed: `https://embedmaster.link/movie/${tmdbId || ''}?skin=onyx&welcome_page=on&autoplay=on`
            }]
          });
          // Multi-sub #2 (VidSrc)
          fetchedEpisodes.push({
            server_name: "Multi-sub #2",
            server_data: [{
              name: 'Full',
              slug: 'full-vidsrc',
              filename: 'Full',
              link_embed: `https://vidsrc.sh/embed/movie/${vidsrcId}?${vidsrcMovieParams}`
            }]
          });
        }

        setEpisodes(fetchedEpisodes);
        if (fetchedEpisodes.length > 0) {
          const vietsub = fetchedEpisodes.find(s => !s.server_name?.includes('Multi-sub') && !s.server_name?.toLowerCase().includes('peachify'));
          const hasVietsubPlayable = Boolean(
            vietsub &&
            vietsub.server_data?.some((ep: any) => 
              ep.link_embed && 
              ep.slug?.toLowerCase().trim() !== 'trailer' && 
              ep.name?.toLowerCase().trim() !== 'trailer'
            )
          );

          if (hasVietsubPlayable && vietsub?.server_data?.[0]) {
            setCurrentEpisode(vietsub.server_data[0]);
            setCurrentServer(vietsub.server_name);
          } else {
            // Phim không có trên phimapi hoặc chỉ có trailer:
            // Khởi tạo nguồn chính tạm thời để kích hoạt đếm ngược 5 giây trước khi chuyển sang Multi-sub #1
            setCurrentServer(vietsub ? vietsub.server_name : 'Nguồn chính');
            setCurrentEpisode(vietsub?.server_data?.[0] || {
              name: 'Chưa có bản chiếu chính',
              slug: 'trailer',
              link_embed: '',
            });
          }
        }
        
      } catch (error) {
        console.warn("Failed to fetch movie detail", error);
        showToast("Không thể tải dữ liệu phim. Vui lòng kiểm tra kết nối mạng.", "error");
      } finally {
        setLoading(false);
      }
    };
    fetchDetail();
  }, [slug, showToast]);

  // Independent loader for "Có thể bạn muốn xem" so recommendation errors never block the player
  useEffect(() => {
    if (!movie?.slug) return;
    let cancelled = false;

    const loadSidebarRelated = async () => {
      setLoadingRelated(true);
      try {
        const items = await api.getRelatedMovies(movie, { limit: 6 });
        if (cancelled) return;
        const withCached = items.map((m: any) => {
          const cached = getCachedCanonicalTitle(m);
          return cached ? { ...m, name: cached.name, origin_name: cached.origin_name } : m;
        });
        setRelatedMovies(withCached);

        Promise.all(
          withCached.map(async (m: any) => {
            const resolved = await resolveCanonicalTitleAsync(m);
            return resolved ? { ...m, name: resolved.name, origin_name: resolved.origin_name } : m;
          })
        ).then((enriched) => {
          if (!cancelled) setRelatedMovies(enriched);
        }).catch(() => {});
      } catch (err) {
        console.warn("[Watch] Failed to load related movies:", err);
      } finally {
        if (!cancelled) setLoadingRelated(false);
      }
    };

    loadSidebarRelated();
    return () => {
      cancelled = true;
    };
  }, [movie?.slug, movie?.tmdb?.id, relatedRetryNonce]);

  useEffect(() => {
    if (movie && currentEpisode) {
      addToHistory(movie, currentEpisode.name, Math.random() * 100);
    }
  }, [movie, currentEpisode]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && cinemaMode) {
        setCinemaMode(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [cinemaMode]);

  useEffect(() => {
    if (cinemaMode) {
      document.body.classList.add('cinema-mode');
    } else {
      document.body.classList.remove('cinema-mode');
    }
    return () => {
      document.body.classList.remove('cinema-mode');
    };
  }, [cinemaMode]);

  const handleNextEpisode = useCallback(() => {
    if (!currentEpisode || !currentServer || !episodes.length) return;
    
    const server = episodes.find(s => s.server_name === currentServer);
    if (!server) return;
    
    const currentIndex = server.server_data.findIndex((ep: any) => ep.slug === currentEpisode.slug);
    if (currentIndex >= 0 && currentIndex < server.server_data.length - 1) {
      setCurrentEpisode(server.server_data[currentIndex + 1]);
    }
  }, [currentEpisode, currentServer, episodes]);

  useEffect(() => {
    handleNextEpisodeRef.current = handleNextEpisode;
  }, [handleNextEpisode]);

  const formatServerDisplayName = (name: string) => {
    if (!name) return '#Vietsub';
    let clean = name.trim();
    if (/vietsub/i.test(clean)) {
      return '#Vietsub';
    }
    if (!clean.startsWith('#')) {
      clean = `#${clean}`;
    }
    return clean;
  };

  const isMultiSub = currentServer?.includes('Multi-sub') || currentServer?.toLowerCase().includes('peachify');
  const isVidsrcActive = currentServer === 'Multi-sub #2' || Boolean(currentEpisode?.link_embed?.includes('vidsrc.'));
  const isEmbedMasterActive = currentServer === 'Multi-sub #1' || Boolean(currentEpisode?.link_embed?.includes('embedmaster.'));
  const activeProvider: EmbedProvider | null = isVidsrcActive ? 'vidsrc' : isEmbedMasterActive ? 'embedmaster' : null;
  const isExternalTabMultiSub = Boolean(isMultiSub);
  const vietsubServer = episodes.find(s => !s.server_name?.includes('Multi-sub') && !s.server_name?.toLowerCase().includes('peachify')) || episodes[0];

  // Restore saved timestamp label whenever episode/server switches
  useEffect(() => {
    hasHandledCompleteRef.current = false;

    if (!activeProvider || !currentEpisode?.link_embed) {
      setLastSavedTime(0);
      return;
    }

    const keys = buildProgressKeys(activeProvider, movie, currentEpisode, currentEpisode.link_embed);
    setLastSavedTime(readSavedProgress(keys));
  }, [activeProvider, currentEpisode?.slug, currentEpisode?.link_embed, movie?.slug]);

  const handleSwitchToVietsub = () => {
    if (vietsubServer && vietsubServer.server_data?.[0]) {
      setCurrentServer(vietsubServer.server_name);
      setCurrentEpisode(vietsubServer.server_data[0]);
      showToast(`Đã chuyển sang server ${formatServerDisplayName(vietsubServer.server_name)}`, "info");
    }
  };

  // Kiểm tra nếu link bị hỏng, thiếu link hoặc chỉ có trailer
  const isLinkBroken = !currentEpisode?.link_embed || !currentEpisode.link_embed.includes('http');
  const isOnlyTrailer = Boolean(
    (currentEpisode?.name?.toLowerCase().trim() === 'trailer' || currentEpisode?.slug?.toLowerCase().trim() === 'trailer') &&
    !episodes.some(s => 
      !s.server_name?.includes('Multi-sub') && 
      !s.server_name?.toLowerCase().includes('peachify') && 
      s.server_data?.some((ep: any) => 
        ep.slug?.toLowerCase().trim() !== 'trailer' && 
        ep.name?.toLowerCase().trim() !== 'trailer'
      )
    )
  );

  const isStreamBrokenOrTrailer = Boolean(!loading && movie && currentEpisode && !isMultiSub && (isLinkBroken || isOnlyTrailer));

  // Fresh-tab launcher (_blank + noopener,noreferrer) with session-scoped per-URL/episode deduplication
  // Never reuses a named target so existing tabs (like YouTube) can never be overwritten.
  const lastOpenedTimeRef = useRef<number>(0);
  const [, setOpenedTabRevision] = useState<number>(0);

  const openPlayerTab = useCallback((rawUrl: string, options: { force?: boolean } = {}) => {
    if (!rawUrl) return false;
    const force = Boolean(options.force);
    const now = Date.now();

    // Always debounce rapid double-clicks (< 1200ms)
    if (now - lastOpenedTimeRef.current < 1200) {
      return false;
    }

    const dedupeKey = normalizePlayerKey(rawUrl);
    const openedSet = hydrateOpenedPlayerKeys();

    // Only block duplicate opens for the exact same movie/episode URL
    if (!force && dedupeKey && openedSet.has(dedupeKey)) {
      showToast('Tập phim này đã được mở trong tab trước đó. Bấm "Mở lại tab mới" nếu bạn đã đóng.', "info");
      return false;
    }

    lastOpenedTimeRef.current = now;
    if (dedupeKey) {
      recordOpenedPlayerKey(dedupeKey);
      setOpenedTabRevision((r) => r + 1);
    }

    let targetUrl = rawUrl;
    if (targetUrl.includes('vaplayer.ru') || targetUrl.includes('vidapi.ru')) {
      targetUrl += (targetUrl.includes('?') ? '&' : '?') + 'autoplay=1';
    }

    const openViaAnchor = () => {
      const a = document.createElement('a');
      a.href = targetUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    };

    try {
      const win = window.open(targetUrl, '_blank', 'noopener,noreferrer');
      if (!win) {
        openViaAnchor();
      }
    } catch (err) {
      console.warn('Player tab launcher error:', err);
      openViaAnchor();
    }
    return true;
  }, [showToast]);

  const [autoRedirectTimer, setAutoRedirectTimer] = useState<number>(5);
  const hasTriggeredRef = useRef<boolean>(false);

  const triggerMultiSubAuto = async (isManualClick = false) => {
    // Prefer Multi-sub #1 (EmbedMaster)
    let multiSubServerObj = episodes.find(s => s.server_name === 'Multi-sub #1' || s.server_name?.includes('Multi-sub #1'))
      || episodes.find(s => s.server_name?.includes('Multi-sub') || s.server_name?.toLowerCase().includes('peachify'));

    // Match current episode number if available
    let targetEp: any = null;
    if (multiSubServerObj?.server_data?.length) {
      if (currentEpisode) {
        const currentEpMatch = currentEpisode.name?.match(/\d+/) || currentEpisode.slug?.match(/\d+/);
        if (currentEpMatch) {
          const currentNum = parseInt(currentEpMatch[0], 10);
          targetEp = multiSubServerObj.server_data.find((ep: any) => {
            const epMatch = ep.name?.match(/\d+/) || ep.slug?.match(/\d+/);
            return epMatch && parseInt(epMatch[0], 10) === currentNum;
          });
        }
      }
      if (!targetEp) {
        targetEp = multiSubServerObj.server_data.find((ep: any) => ep.name?.includes('#1') || ep.slug?.includes('embedmaster'))
          || multiSubServerObj.server_data[0];
      }
    }

    let tmdbId = movie?.tmdb?.id;
    if (!tmdbId && movie) {
      const tmdbRes = await searchTmdbWithCache(movie);
      if (tmdbRes?.id) {
        tmdbId = String(tmdbRes.id);
        movie.tmdb = { ...(movie.tmdb || {}), id: tmdbId, type: tmdbRes.media_type, season: tmdbRes.season || 1 };
      }
    }

    const tmdbType = movie?.tmdb?.type;
    const localType = movie?.type;
    const epsCount = episodes[0]?.server_data?.length || 1;
    const totalEps = parseInt(movie?.episode_total || '1', 10);
    
    let isTv = false;
    if (tmdbType) {
      isTv = tmdbType === 'tv';
    } else {
      isTv = localType === 'series' || localType === 'tvshows' || epsCount > 1 || (localType === 'hoathinh' && totalEps > 1);
    }
    
    const fastSeasonFb = (movie as any)?.season;
    const seasonNum = fastSeasonFb || (movie?.tmdb as any)?.season || 1; 
    const currentEpMatch = currentEpisode?.name?.match(/\d+/) || currentEpisode?.slug?.match(/\d+/);
    const epNum = currentEpMatch ? parseInt(currentEpMatch[0], 10).toString() : '1';

    // Multi-sub #1 (EmbedMaster) fallback URL
    const fallbackUrl = isTv 
      ? `https://embedmaster.link/tv/${tmdbId || ''}/${seasonNum}/${epNum}?skin=onyx&welcome_page=on&autoplay=on`
      : `https://embedmaster.link/movie/${tmdbId || ''}?skin=onyx&welcome_page=on&autoplay=on`;
    const urlToOpen = targetEp?.link_embed || fallbackUrl;

    if (multiSubServerObj && targetEp) {
      setCurrentServer(multiSubServerObj.server_name);
      setCurrentEpisode(targetEp);
    } else {
      setCurrentServer('Multi-sub #1');
      setCurrentEpisode({
        name: isTv ? `Tập ${epNum} (Multi-sub #1)` : 'Full (Multi-sub #1)',
        slug: isTv ? `tap-${epNum}-embedmaster` : 'full-embedmaster',
        filename: 'Multi-sub #1',
        link_embed: fallbackUrl,
        link_m3u8: '',
      });
    }

    if (isManualClick && urlToOpen) {
      openPlayerTab(getCleanedEmbedUrl(urlToOpen), { force: true });
    }
    showToast(
      isManualClick
        ? "Đã chuyển sang trình phát Multi-sub #1"
        : "Đã chuyển sang Multi-sub #1 — bấm \"Mở tab mới\" để phát.",
      "info"
    );
  };

  useEffect(() => {
    if (isStreamBrokenOrTrailer) {
      setAutoRedirectTimer(5);
      hasTriggeredRef.current = false;
      let count = 5;
      const interval = setInterval(() => {
        count -= 1;
        if (count <= 0) {
          clearInterval(interval);
          setAutoRedirectTimer(0);
          if (!hasTriggeredRef.current) {
            hasTriggeredRef.current = true;
            triggerMultiSubAuto(false);
          }
        } else {
          setAutoRedirectTimer(count);
        }
      }, 1000);
      return () => clearInterval(interval);
    }
  }, [isStreamBrokenOrTrailer, currentServer, currentEpisode]);

  // Helper to sanitize and apply resume parameters to embed URLs
  const getCleanedEmbedUrl = useCallback((url: string) => {
    if (!url) return "";
    try {
      const newUrl = new URL(url);
      newUrl.searchParams.delete('ads');
      newUrl.searchParams.delete('adt');

      const tmdbId = movie?.tmdb?.id;
      const isTv = movie?.tmdb?.type === 'tv' || movie?.type === 'series' || movie?.type === 'hoathinh';

      // VidSrc Customization & Auto-resume via startAt
      if (isAllowedVidSrcOrigin(newUrl.origin)) {
        if (!newUrl.searchParams.has('ds_lang')) newUrl.searchParams.set('ds_lang', 'en');
        if (newUrl.pathname.includes('/embed/tv')) {
          newUrl.searchParams.set('autonext', autoPlayRef.current ? '1' : '0');
        }
        const keys = buildProgressKeys('vidsrc', movie, currentEpisode, url);
        const saved = readSavedProgress(keys);
        if (saved > 5 && !newUrl.searchParams.has('startAt')) {
          newUrl.searchParams.set('startAt', Math.floor(saved).toString());
        }
        return newUrl.toString();
      }

      // EmbedMaster Onyx Skin & Autoplay (resume handled via postMessage seek command)
      if (isAllowedEmbedMasterOrigin(newUrl.origin)) {
        if (!newUrl.searchParams.has('skin')) newUrl.searchParams.set('skin', 'onyx');
        if (!newUrl.searchParams.has('welcome_page')) newUrl.searchParams.set('welcome_page', 'on');
        if (!newUrl.searchParams.has('autoplay')) newUrl.searchParams.set('autoplay', 'on');
        return newUrl.toString();
      }

      if (!tmdbId) return newUrl.toString();

      // Peachify Auto-resume
      if (newUrl.hostname === 'peachify.pro') {
        try {
          const savedProgress = JSON.parse(localStorage.getItem('peachifyProgress') || '{}');
          if (savedProgress[tmdbId]) {
            const mediaData = savedProgress[tmdbId];
            let watched = 0;
            if (isTv) {
              const season = movie?.tmdb?.season || 1;
              const epMatch = currentEpisode?.name?.match(/\d+/);
              const episode = epMatch ? epMatch[0] : '1';
              const epKey = `s${season}e${episode}`;
              watched = mediaData.show_progress?.[epKey]?.progress?.watched || 0;
            } else {
              watched = mediaData.progress?.watched || 0;
            }
            if (watched > 5) {
              newUrl.searchParams.set('startAt', Math.floor(watched).toString());
            }
          }
        } catch (e) {
          console.error("Error reading peachify progress", e);
        }
      }

      // VidAPI Auto-resume
      if (newUrl.hostname === 'vaplayer.ru' || newUrl.hostname === 'vidapi.ru') {
        try {
          const idMatch = newUrl.pathname.match(/\/embed\/(?:movie|tv)\/([^/]+)/);
          if (idMatch && idMatch[1]) {
            const id = idMatch[1];
            let key = `vidapi_progress_${id}`;
            if (isTv) {
              const season = movie?.tmdb?.season || 1;
              const epMatch = currentEpisode?.name?.match(/\d+/);
              const episode = epMatch ? epMatch[0] : '1';
              key = `vidapi_progress_${id}_${season}_${episode}`;
            }
            const savedProgress = localStorage.getItem(key);
            if (savedProgress && parseFloat(savedProgress) > 5) {
              newUrl.searchParams.set('resumeAt', Math.floor(parseFloat(savedProgress)).toString());
            }
          }
        } catch (e) {
          console.error("Error reading vidapi progress", e);
        }
      }

      return newUrl.toString();
    } catch {
      return url;
    }
  }, [movie, currentEpisode]);

  // Memoize iframe src strictly per episode/server selection so live progress updates never reload the iframe
  const activeIframeSrc = useMemo(() => {
    if (!currentEpisode?.link_embed) return undefined;
    return getCleanedEmbedUrl(currentEpisode.link_embed) || undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentEpisode?.slug, currentEpisode?.link_embed, currentServer, movie?.tmdb?.id, (movie?.tmdb as any)?.imdb_id]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-[80vh]">
        <div className="w-12 h-12 border-4 border-[#E50914] border-t-transparent rounded-full animate-spin"></div>
      </div>
    );
  }

  if (!movie || !currentEpisode) {
    return (
      <div className="flex flex-col items-center justify-center h-[80vh] text-white space-y-6">
        <h1 className="text-2xl md:text-3xl font-heading font-bold">Không tìm thấy tập phim</h1>
        <div className="flex items-center gap-4">
          <button
            onClick={() => navigate(-1)}
            className="inline-flex items-center gap-2 text-white/80 hover:text-white bg-black/40 hover:bg-black/60 px-4 py-2 md:px-5 md:py-2.5 rounded-full backdrop-blur-md border border-white/10 transition-all font-medium cursor-pointer text-sm md:text-base"
          >
            <ArrowLeft className="w-4 h-4 md:w-5 md:h-5" />
            Quay lại
          </button>
          <button
            onClick={() => window.location.reload()}
            className="inline-flex items-center gap-2 bg-[#E50914] hover:bg-[#b80710] text-white px-4 py-2 md:px-5 md:py-2.5 rounded-full backdrop-blur-md transition-all font-medium cursor-pointer text-sm md:text-base shadow-[0_4px_14px_rgba(229,9,20,0.4)] hover:shadow-[0_6px_20px_rgba(229,9,20,0.6)] hover:-translate-y-0.5"
          >
            <RefreshCcw className="w-4 h-4 md:w-5 md:h-5" />
            Làm mới
          </button>
        </div>
      </div>
    );
  }

  const favorite = isFavorite(movie.slug);
  const handleFavoriteClick = () => {
    const success = toggleFavorite(movie);
    if (!success) {
      showToast("Bạn cần đăng nhập để thêm phim vào yêu thích!", "error");
      return;
    }
    if (!favorite) {
      showToast("Đã thêm vào danh sách yêu thích", "success");
    } else {
      showToast("Đã xóa khỏi danh sách yêu thích", "info");
    }
  };

  const isWatched = (epName: string) => {
    const historyItem = history.find(h => h?.slug === movie?.slug);
    return historyItem?.currentEpisode === epName;
  };

  return (
    <motion.div 
      initial={{ opacity: 0, scale: 0.95 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 1.05 }}
      transition={{ duration: 0.4 }}
      className="pb-20"
    >
      {/* Cinema Mode Overlay */}
      {cinemaMode && (
        <div className="fixed inset-0 bg-black/95 z-[40]"></div>
      )}
      
      <div className="max-w-[1280px] mx-auto px-4 sm:px-6 py-6 md:py-8 mt-16">
        {fromSearch ? (
          <button 
            onClick={() => navigate(-1)}
            className="inline-flex items-center gap-2 text-gray-400 hover:text-white mb-4 md:mb-6 transition-colors font-medium cursor-pointer relative z-50 text-sm md:text-base"
          >
            <ArrowLeft className="w-4 h-4 md:w-5 md:h-5" />
            Quay lại
          </button>
        ) : (
          <Link 
            to={`/movie/${slug}`} 
            className="inline-flex items-center gap-2 text-gray-400 hover:text-white mb-4 md:mb-6 transition-colors font-medium relative z-50 text-sm md:text-base"
          >
            <ArrowLeft className="w-4 h-4 md:w-5 md:h-5" />
            Quay lại
          </Link>
        )}
        
        {/* Player Section */}
        <div 
          ref={playerRef}
          className={cn(
            "relative w-full aspect-video bg-black rounded-xl overflow-hidden shadow-2xl border border-white/10 mb-4 transition-all duration-500 video-container",
            cinemaMode ? "z-50" : ""
          )}
        >
          {isExternalTabMultiSub ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#0d0d12] p-6 text-center z-20 overflow-hidden">
              {/* Subtle blurred poster backdrop */}
              {movie?.poster_url && (
                <div 
                  className="absolute inset-0 bg-cover bg-center opacity-15 blur-2xl scale-125 pointer-events-none"
                  style={{ backgroundImage: `url(${bestPosterUrl || getImageUrl(movie.poster_url)})` }}
                />
              )}
              <div className="absolute inset-0 bg-gradient-to-t from-[#0d0d12] via-[#0d0d12]/85 to-[#0d0d12]/95 pointer-events-none" />

              <div className="relative z-10 max-w-xl mx-auto flex flex-col items-center px-4">
                {/* Glowing Badge */}
                <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#E50914]/15 border border-[#E50914]/40 text-[#E50914] text-xs font-semibold tracking-wide mb-5 shadow-[0_0_15px_rgba(229,9,20,0.25)] animate-pulse">
                  <Sparkles className="w-4 h-4 text-[#E50914]" />
                  <span>Nguồn: {currentServer || "Multi-sub #1"}</span>
                </div>

                {/* Main Heading */}
                <h3 className="text-base sm:text-lg md:text-xl lg:text-2xl font-heading font-extrabold text-white leading-snug mb-2 tracking-wide drop-shadow-md">
                  Nguồn phụ sẵn sàng mở trong tab mới.
                </h3>

                <p className="text-gray-300 text-xs sm:text-sm mb-6 max-w-sm leading-relaxed font-medium">
                  Mỗi phim/tập sẽ mở ở tab mới riêng biệt và không ghi đè các tab khác bạn đang mở.
                </p>

                {/* Action buttons */}
                <div className="flex flex-col sm:flex-row items-center justify-center gap-3 w-full sm:w-auto">
                  <button
                    onClick={() => {
                      if (currentEpisode?.link_embed) {
                        openPlayerTab(getCleanedEmbedUrl(currentEpisode.link_embed), { force: true });
                      } else {
                        triggerMultiSubAuto(true);
                      }
                    }}
                    className="bg-[#E50914] hover:bg-red-700 text-white w-full sm:w-auto min-h-[48px] px-5 py-2.5 rounded-lg font-bold text-xs sm:text-sm flex items-center justify-center gap-2 transition-all shadow-[0_4px_20px_rgba(229,9,20,0.4)] hover:scale-105 active:scale-95 cursor-pointer"
                  >
                    <ExternalLink className="w-4 h-4" />
                    <span>{currentEpisode?.link_embed && hydrateOpenedPlayerKeys().has(normalizePlayerKey(currentEpisode.link_embed)) ? 'Mở lại tab mới' : 'Mở tab mới'}</span>
                  </button>

                  {vietsubServer && (
                    <button
                      onClick={handleSwitchToVietsub}
                      className="bg-white/10 hover:bg-white/20 border border-white/15 text-white w-full sm:w-auto min-h-[48px] px-5 py-2.5 rounded-lg font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 transition-all hover:scale-105 active:scale-95 cursor-pointer backdrop-blur-md"
                    >
                      <Tv className="w-4 h-4 text-[#E50914]" />
                      <span>Về nguồn chính</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : isStreamBrokenOrTrailer ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#0d0d12] p-6 text-center z-20 overflow-hidden">
              {movie?.poster_url && (
                <div 
                  className="absolute inset-0 bg-cover bg-center opacity-15 blur-2xl scale-125 pointer-events-none"
                  style={{ backgroundImage: `url(${bestPosterUrl || getImageUrl(movie.poster_url)})` }}
                />
              )}
              <div className="absolute inset-0 bg-gradient-to-t from-[#0d0d12] via-[#0d0d12]/85 to-[#0d0d12]/95 pointer-events-none" />

              <div className="relative z-10 max-w-xl mx-auto flex flex-col items-center px-4">
                <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-400 text-xs font-semibold tracking-wide mb-5 shadow-[0_0_15px_rgba(245,158,11,0.25)] animate-pulse">
                  <AlertCircle className="w-4 h-4 text-amber-400" />
                  <span>Tự động chuyển nguồn phát ({autoRedirectTimer}s)</span>
                </div>

                <h3 className="text-base sm:text-lg md:text-xl lg:text-2xl font-heading font-extrabold text-white leading-snug mb-2 tracking-wide drop-shadow-md text-center">
                  Nguồn phát chính không khả dụng.
                </h3>
                <p className="text-xs sm:text-sm font-semibold text-gray-300 mb-6 text-center">
                  Đang tự động chuyển sang nguồn phụ Multi-sub #1...
                </p>

                <button
                  onClick={() => triggerMultiSubAuto(true)}
                  className="bg-[#E50914] hover:bg-red-700 text-white w-full sm:w-auto min-h-[48px] px-6 py-3 rounded-xl font-bold text-sm sm:text-base flex items-center justify-center gap-2.5 transition-all shadow-[0_4px_25px_rgba(229,9,20,0.5)] hover:scale-105 active:scale-95 cursor-pointer"
                >
                  <ExternalLink className="w-5 h-5" />
                  <span>Chuyển nguồn ngay ({autoRedirectTimer > 0 ? `${autoRedirectTimer}s` : 'Multi-sub #1'})</span>
                </button>
              </div>
            </div>
          ) : currentEpisode?.link_embed ? (
            <iframe
              ref={iframeRef}
              id={isEmbedMasterActive ? "embedmaster_iframe" : "cineverse_player_iframe"}
              key={currentEpisode?.slug || currentEpisode?.link_embed || currentServer}
              src={activeIframeSrc}
              title={currentEpisode.name || "Video player"}
              width="100%"
              height="100%"
              className="w-full h-full"
              allowFullScreen
              referrerPolicy="origin"
              allow="autoplay *; fullscreen *; picture-in-picture *; encrypted-media *"
              frameBorder="0"
            ></iframe>
          ) : (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#121212] p-8 text-center z-20">
              <p className="text-gray-400">Không tìm thấy nguồn phát cho tập này.</p>
            </div>
          )}
          
          {/* Overlay bảo vệ: Ngăn chặn click chuột phải hoặc click nhầm vào banner ẩn */}
          <div className="absolute inset-0 pointer-events-none border-[10px] border-transparent"></div>
        </div>

        {/* Cảnh báo nếu link chết (Ngắt tính năng nếu không sạch) */}
        {!currentEpisode.link_embed.includes('http') && (
          <div className="bg-[#E50914]/20 text-[#E50914] p-4 rounded-xl flex items-center gap-3 mb-6 border border-[#E50914]/30">
            <AlertCircle className="w-5 h-5" />
            <p className="text-sm font-medium">Link phim có dấu hiệu bị hỏng hoặc chứa quảng cáo độc hại. Hệ thống đã tạm ngắt trình phát.</p>
          </div>
        )}

        {/* Player Controls Bar */}
        <div className={cn(
          "bg-[#121212] p-4 rounded-xl border border-white/5 shadow-sm mb-8 transition-all duration-500",
          cinemaMode ? "relative z-50" : ""
        )}>
          <div className="flex flex-wrap items-center justify-between gap-4">
            {/* Nhóm bên trái: Settings & Cinema Mode */}
            <div className="flex items-center gap-4 overflow-x-auto custom-scrollbar pb-1 sm:pb-0 w-full sm:w-auto">
              <button className="flex items-center gap-2 text-sm font-medium text-[#A0A0A0] hover:text-white transition-colors whitespace-nowrap bg-[#2A2A2A] px-3 py-1.5 rounded-lg">
                <Settings className="w-4 h-4" /> 
                Chất lượng: {movie?.quality?.toUpperCase() === 'FHD' ? '1080p' : movie?.quality?.toUpperCase() === 'HD' ? '720p' : movie?.quality || 'Tự động'}
              </button>
              
              <button className="flex items-center gap-2 text-sm font-medium text-[#A0A0A0] hover:text-white transition-colors whitespace-nowrap bg-[#2A2A2A] px-3 py-1.5 rounded-lg">
                <Volume2 className="w-4 h-4" /> 
                Audio: Gốc
              </button>
              
              <button 
                onClick={() => setCinemaMode(!cinemaMode)}
                className={cn(
                  "flex items-center gap-2 text-sm font-medium transition-colors whitespace-nowrap px-3 py-1.5 rounded-lg cursor-pointer",
                  cinemaMode 
                    ? "bg-[#E50914] text-white shadow-[0_0_15px_rgba(229,9,20,0.4)]" 
                    : "text-[#A0A0A0] hover:text-white bg-[#2A2A2A]"
                )}
              >
                <Film className="w-4 h-4" />
                Rạp phim: {cinemaMode ? 'Bật' : 'Tắt'}
              </button>

              {currentEpisode?.link_embed && (
                <button
                  onClick={() => {
                    if (currentEpisode?.link_embed) {
                      openPlayerTab(getCleanedEmbedUrl(currentEpisode.link_embed), { force: true });
                    }
                  }}
                  className="flex items-center gap-2 text-sm font-medium text-[#A0A0A0] hover:text-white transition-colors whitespace-nowrap bg-[#2A2A2A] px-3 py-1.5 rounded-lg hover:bg-white/10 cursor-pointer"
                  title="Mở trình phát trong tab mới riêng biệt"
                >
                  <ExternalLink className="w-4 h-4 text-[#E50914]" />
                  Mở trong tab mới
                </button>
              )}

              {!isMultiSub && episodes.some(s => s.server_name?.includes('Multi-sub')) && (
                <button
                  onClick={() => triggerMultiSubAuto(true)}
                  className="flex items-center gap-2 text-sm font-medium text-[#A0A0A0] hover:text-white transition-colors whitespace-nowrap bg-[#2A2A2A] px-3 py-1.5 rounded-lg hover:bg-white/10 cursor-pointer"
                  title="Chuyển sang nguồn phụ Multi-sub #1"
                >
                  <Sparkles className="w-4 h-4 text-yellow-400" />
                  <span>Nguồn phụ #1</span>
                </button>
              )}
            </div>
            
            {/* Nhóm bên phải: Status & Auto-play */}
            <div className="flex items-center gap-6 w-full sm:w-auto justify-between sm:justify-end border-t sm:border-t-0 border-white/5 pt-3 sm:pt-0">
              {lastSavedTime > 5 ? (
                <div className="flex items-center gap-2 text-sm font-medium text-[#10B981] tabular-nums">
                  <span className="h-2 w-2 rounded-full bg-[#10B981]" />
                  Đã lưu {formatTimestamp(lastSavedTime)}
                </div>
              ) : (
                <div className="flex items-center gap-2 text-sm font-medium text-[#A0A0A0]">
                  Tự động lưu tiến trình
                </div>
              )}

              <label className="flex items-center gap-2 cursor-pointer">
                <span className="text-sm font-medium text-[#A0A0A0]">Tự động chuyển tập</span>
                <div className="relative">
                  <input 
                    type="checkbox" 
                    className="sr-only peer" 
                    checked={autoPlay}
                    onChange={(e) => setAutoPlay(e.target.checked)}
                  />
                  <div className="w-9 h-5 bg-gray-600 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[#E50914]"></div>
                </div>
              </label>
            </div>
          </div>
        </div>

        {/* Content Below Player */}
        <div className="flex flex-col lg:flex-row gap-8 transition-opacity duration-500 two-column-layout">
          
          {/* Left Column (70%) */}
          <div className="w-full lg:w-[70%]">
            {/* Movie Info & Actions */}
            <div className="mb-6 md:mb-8">
              <div className="flex flex-col md:flex-row md:items-start justify-between gap-4 mb-4">
                <div>
                  <h1 
                    className="text-xl md:text-[24px] font-heading font-bold text-white mb-1 tracking-tight"
                    dangerouslySetInnerHTML={{ __html: movie.name }}
                  />
                  <h2 
                    className="text-base md:text-[18px] text-[#A0A0A0] font-medium mb-2 italic"
                    dangerouslySetInnerHTML={{ __html: movie.origin_name }}
                  />
                  <p className="text-[#A0A0A0] text-xs md:text-sm font-medium flex flex-wrap items-center gap-2">
                    <span>
                      {currentEpisode.name.toLowerCase().includes('full') 
                        ? 'Tập Full' 
                        : `Tập ${currentEpisode.name.replace(/^Tập\s+/i, '')}${movie.episode_total && movie.episode_total !== "1" && movie.episode_total !== "Full" ? `/${movie.episode_total}` : ''}`}
                    </span>
                    <span>•</span>
                    <span className="text-white font-bold">{movie.quality || 'HD'}</span>
                    <span>•</span>
                    <span>{cleanLangString(movie.lang, true) || 'Vietsub'}</span>
                  </p>
                </div>
                
                <div className="flex items-center gap-3 w-full md:w-auto">
                  <button 
                    onClick={handleFavoriteClick}
                    className={`flex items-center justify-center gap-2 px-4 py-2.5 md:py-2 rounded-lg font-medium transition-colors border w-full md:w-auto ${
                      favorite 
                      ? 'bg-[#E50914]/10 border-[#E50914] text-[#E50914]' 
                      : 'bg-transparent border-gray-600 text-gray-300 hover:border-[#E50914] hover:text-[#E50914]'
                    }`}
                  >
                    <Heart className={`w-4 h-4 md:w-5 md:h-5 ${favorite ? 'fill-current' : ''}`} />
                    {favorite ? 'Bỏ yêu thích' : 'Yêu thích'}
                  </button>
                </div>
              </div>
            </div>

            {/* Episodes List */}
            <div className="bg-[#121212] rounded-xl p-4 md:p-6 border border-white/5 shadow-sm">
              <h3 className="text-base md:text-[18px] font-heading font-bold text-white tracking-wider mb-4 md:mb-6 pb-3 border-b border-white/10">
                DANH SÁCH TẬP
              </h3>
              
              <div className="max-h-[300px] md:max-h-[400px] overflow-y-auto pr-2 custom-scrollbar">
                {episodes.map((server: any, serverIdx: number) => {
                  const isMultiSubServer = server.server_name?.includes('Multi-sub') || server.server_name?.toLowerCase().includes('peachify');
                  return (
                    <div key={serverIdx} className="mb-6 last:mb-0">
                      <div className="flex items-center justify-between mb-3 pl-1">
                        <h4 className="text-[#A0A0A0] text-[10px] md:text-xs font-bold uppercase tracking-wider flex items-center gap-2">
                          <span>{formatServerDisplayName(server.server_name)}</span>
                        </h4>
                        {isMultiSubServer && (
                          <span className="text-[8px] sm:text-[10px] bg-yellow-500/20 text-yellow-500 border border-yellow-500/40 px-2 py-0.5 rounded-full font-medium sm:font-semibold whitespace-nowrap" title="Nguồn phụ này không phải lúc nào cũng có sẵn phim">
                            Có thể không có sẵn
                          </span>
                        )}
                      </div>
                      <div className="grid grid-cols-4 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-8 gap-2">
                        {server.server_data.map((ep: any, idx: number) => {
                          const isCurrent = currentEpisode?.slug === ep.slug && currentServer === server.server_name;
                          const watched = isWatched(ep.name);
                          const isExternalTabServer = isMultiSubServer;
                          
                          return (
                            <button
                              key={idx}
                              onClick={() => {
                                if (isExternalTabServer && ep.link_embed) {
                                  openPlayerTab(getCleanedEmbedUrl(ep.link_embed), { force: false });
                                }
                                setCurrentEpisode(ep);
                                setCurrentServer(server.server_name);
                              }}
                              className={`
                                h-[36px] md:h-[40px] rounded-[8px] text-xs md:text-sm font-medium transition-all flex items-center justify-center cursor-pointer
                                ${isCurrent 
                                  ? 'bg-[#E50914] text-white shadow-[0_4px_12px_rgba(229,9,20,0.4)] ring-2 ring-[#E50914]/50 font-bold' 
                                  : isMultiSubServer
                                  ? 'bg-[#E50914]/15 text-[#E50914] border border-[#E50914]/30 hover:bg-[#E50914] hover:text-white font-semibold'
                                  : watched
                                  ? 'bg-[#4A4A4A] text-[#E0E0E0]'
                                  : 'bg-[#2A2A2A] text-[#A0A0A0] hover:bg-[#333] hover:text-white'
                                }
                              `}
                            >
                              {ep.name}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Right Column (30%) */}
          <div className="w-full lg:w-[30%]">
            <div className="bg-[#121212] rounded-xl p-4 md:p-6 border border-white/5 shadow-sm">
              <h3 className="text-sm md:text-[16px] font-heading font-bold text-white tracking-wider mb-4 md:mb-6 pb-3 border-b border-white/10 uppercase">
                Có thể bạn muốn xem
              </h3>
              
              <div className="flex flex-col gap-3 md:gap-4">
                {loadingRelated ? (
                  [...Array(6)].map((_, idx) => (
                    <div key={`sidebar-sk-${idx}`} className="flex items-center gap-3 md:gap-4 p-2">
                      <Skeleton className="w-[50px] h-[75px] md:w-[60px] md:h-[90px] rounded-md flex-shrink-0" />
                      <div className="flex-1 space-y-2">
                        <Skeleton className="h-4 w-4/5 rounded-sm" />
                        <Skeleton className="h-3 w-1/2 rounded-sm" />
                      </div>
                    </div>
                  ))
                ) : relatedMovies.length > 0 ? (
                  relatedMovies.map((m, idx) => (
                    <Link 
                      key={`${m.slug || m._id || 'rec'}-${idx}`} 
                      to={`/movie/${m.slug}`}
                      className="flex items-center gap-3 md:gap-4 p-2 min-h-[44px] rounded-lg hover:bg-[#2A2A2A] transition-colors group"
                    >
                      <div className="w-[50px] h-[75px] md:w-[60px] md:h-[90px] rounded-md overflow-hidden flex-shrink-0 bg-gray-800 border border-white/10">
                        <AsyncRelatedPoster movie={m} />
                      </div>
                      <div className="flex flex-col justify-center min-w-0">
                        <h4 
                          className="text-white font-medium text-xs md:text-sm line-clamp-2 group-hover:text-[#E50914] transition-colors mb-1"
                          title={decodeHtml(m.name)}
                          dangerouslySetInnerHTML={{ __html: m.name }}
                        />
                        <p className="text-[#A0A0A0] text-[10px] md:text-xs tabular-nums truncate">
                          {m.year || 'N/A'} · {decodeHtml(m.episode_current) || 'Full'}
                        </p>
                      </div>
                    </Link>
                  ))
                ) : (
                  <div className="py-8 text-center">
                    <p className="text-sm text-[#A0A0A0] mb-4">Chưa tải được danh sách gợi ý.</p>
                    <button
                      type="button"
                      onClick={() => setRelatedRetryNonce((n) => n + 1)}
                      className="min-h-[44px] px-4 py-2 rounded-lg bg-[#2A2A2A] hover:bg-[#333] text-white text-xs font-semibold inline-flex items-center gap-2 cursor-pointer transition-colors"
                    >
                      <RefreshCcw className="w-3.5 h-3.5" />
                      <span>Tải lại gợi ý</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
          
        </div>
      </div>
    </motion.div>
  );
}


function AsyncRelatedPoster({ movie }: { movie: any }) {
  const [posterUrl, setPosterUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const fetchBestPoster = async () => {
      try {
        const { getMoviePoster } = await import('@/utils/imageUtils');
        
        let tmdbCandidate = movie.poster_path || movie.tmdb?.poster_path;
        const isAlreadyTmdbUrl = movie.poster_url && movie.poster_url.includes('image.tmdb.org');
        
        if (tmdbCandidate || isAlreadyTmdbUrl) {
          const resolvedUrl = await getMoviePoster(
            tmdbCandidate,
            movie.name || movie.origin_name,
            movie.poster_url || movie.thumb_url,
            'w185'
          );
          if (resolvedUrl && !cancelled) {
            setPosterUrl(resolvedUrl);
            return;
          }
        }

        let tmdbId = movie.tmdb?.id;
        let tmdbType = movie.tmdb?.type || 'movie';
        
        if (!tmdbId && (movie.origin_name || movie.name)) {
          const { searchTmdbWithCache } = await import('@/lib/api');
          const searchResult = await searchTmdbWithCache(movie);
          if (searchResult?.id) {
            tmdbId = searchResult.id;
            tmdbType = searchResult.media_type || 'movie';
          }
        }

        if (tmdbId) {
          const apiKey = (import.meta as any).env.VITE_TMDB_API_KEY || '15d2ea6d0dc1d476efbca3eba2b9bbfb';
          const combinedUrl = `https://api.themoviedb.org/3/${tmdbType}/${tmdbId}?api_key=${apiKey}&language=vi&append_to_response=images&include_image_language=en,null`;
          const { fetchWithCache, TTL } = await import('@/lib/cache');
          const { extractBestPoster } = await import('@/lib/api');
          const combinedData = await fetchWithCache(`tmdb_combined_${tmdbType}_${tmdbId}`, () => fetch(combinedUrl).then(r => r.json()), TTL.TMDB_STATIC);
          if (combinedData?.images?.posters?.length) {
            const enPoster = combinedData.images.posters.find((p: any) => p.iso_639_1 === 'en');
            if (enPoster?.file_path) {
              combinedData.poster_path = enPoster.file_path;
            }
          }
          const bestPoster = extractBestPoster(combinedData?.images);
          if (bestPoster && !cancelled) {
            setPosterUrl(bestPoster);
            return;
          }
          if (combinedData.poster_path && !cancelled) {
            setPosterUrl(`https://image.tmdb.org/t/p/w185${combinedData.poster_path}`);
            return;
          }
        }

        const { api } = await import('@/lib/api');
        const imagesData = await api.getMovieImages(movie.slug).catch(() => null);
        if (imagesData?.images?.length > 0) {
          const { getImageUrl } = await import('@/lib/api');
          const basePosterUrl = imagesData.image_sizes?.poster?.w500 || "https://image.tmdb.org/t/p/w500";
          const posterImg = imagesData.images.find((img: any) => img.aspect_ratio && img.aspect_ratio < 1.0);
          if (posterImg && !cancelled) {
            setPosterUrl(getImageUrl(`${basePosterUrl}${posterImg.file_path}`, 'poster'));
            return;
          }
        }

        if (!cancelled) {
          const { getImageUrl } = await import('@/lib/api');
          setPosterUrl(getImageUrl(movie.poster_url || movie.thumb_url, 'poster'));
        }

      } catch (err) {
        if (!cancelled) {
          const { getImageUrl } = await import('@/lib/api');
          setPosterUrl(getImageUrl(movie.poster_url || movie.thumb_url, 'poster'));
        }
      }
    };
    fetchBestPoster();
    return () => { cancelled = true; };
  }, [movie]);

  return (
    <img 
      src={posterUrl || undefined} 
      alt={movie.name}
      className={`w-full h-full object-cover group-hover:scale-110 transition-transform duration-300 ${!posterUrl ? 'opacity-0' : 'opacity-100'}`}
      referrerPolicy="no-referrer"
      loading="lazy"
    />
  );
}
