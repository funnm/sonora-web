import {
  deleteTrack,
  getAllTracksMeta,
  getMeta,
  getTrackBlob,
  requestPersistentStorage,
  saveTrack,
  setMeta,
  updateTrackDuration,
} from './db.js';
import {
  ACCENT_PALETTES,
  extractMp3MetadataFromBlob,
  formatTime,
  formatTotalDuration,
  getAccentPalette,
  getAudioExtension,
  parseAudioFilename,
} from './id3.js';

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2];

const state = {
  tracks: [],
  likedIds: [],
  playlists: [],
  recentIds: [],
  recentSearches: [],

  // Navigation
  activeTab: 'home',
  collectionTarget: null, // { type, id, title, subtitle, accentColor, accentColorDark }
  searchQuery: '',
  libraryFilter: 'all',
  librarySort: 'recent',

  // Player
  queue: [],
  originalQueue: [],
  currentIndex: -1,
  contextTitle: 'Tu Biblioteca',
  isPlaying: false,
  currentTime: 0,
  duration: 0,
  isShuffle: false,
  repeatMode: 'off', // 'off' | 'all' | 'one'
  playbackSpeed: 1,
  sleepOption: 'off', // 'off' | 'end_of_track' | 15 | 30 | 45 | 60
  sleepEndAt: null,
  sleepRemainingSec: null,
  isNowPlayingOpen: false,
  isScrubbing: false,

  // PC Wi-Fi Sync (carpeta musica/)
  pcMusicAvailable: false,
  pcFiles: [],
  isSyncingPc: false,
  syncProgressText: '',

  // Offline / Serverless PWA status
  offlineMode: 'checking', // 'checking' | 'ready' | 'insecure' | 'unsupported'
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
};

let currentObjectUrl = null;
let sleepInterval = null;
let toastTimer = null;

const audioEl = document.getElementById('audioEl');
const fileInput = document.getElementById('fileInput');
const mainScroll = document.getElementById('mainScroll');
const miniPlayerMount = document.getElementById('miniPlayerMount');
const nowPlayingSheet = document.getElementById('nowPlayingSheet');
const modalBackdrop = document.getElementById('modalBackdrop');
const toastEl = document.getElementById('toast');

// Configure Offline Service Worker & detect HTTP vs HTTPS secure context
async function verifyAppShellCached() {
  if (!('caches' in window)) return false;
  try {
    const match = await caches.match('./index.html', { ignoreSearch: true });
    return Boolean(match);
  } catch {
    return false;
  }
}

async function setupOfflineSupport() {
  if (!window.isSecureContext) {
    state.offlineMode = 'insecure';
    renderMainView();
    return;
  }

  if (!('serviceWorker' in navigator)) {
    state.offlineMode = 'unsupported';
    renderMainView();
    return;
  }

  try {
    const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });

    const checkReady = async () => {
      await navigator.serviceWorker.ready;
      for (let attempt = 0; attempt < 6; attempt++) {
        if (await verifyAppShellCached()) {
          state.offlineMode = 'ready';
          renderMainView();
          return;
        }
        await new Promise((r) => setTimeout(r, 350));
      }
      state.offlineMode = 'ready';
      renderMainView();
    };

    if (reg.installing) {
      reg.installing.addEventListener('statechange', (e) => {
        if (e.target && e.target.state === 'activated') {
          checkReady().catch(() => {});
        }
      });
    }

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      checkReady().catch(() => {});
    });

    await checkReady();
  } catch {
    state.offlineMode = 'unsupported';
    renderMainView();
  }
}

window.addEventListener('online', () => {
  state.isOnline = true;
  renderMainView();
});

window.addEventListener('offline', () => {
  state.isOnline = false;
  renderMainView();
});

// Configure iOS Audio Session so audio plays even when hardware silent switch is on
function ensureIosPlaybackSession() {
  if ('audioSession' in navigator && navigator.audioSession) {
    try {
      navigator.audioSession.type = 'playback';
    } catch {
      // Ignore if unsupported
    }
  }
}

function isStandaloneMode() {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('visible'), 2600);
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getGreeting() {
  const h = new Date().getHours();
  if (h < 12) return 'Buenos días';
  if (h < 19) return 'Buenas tardes';
  return 'Buenas noches';
}

function getCurrentTrack() {
  if (state.currentIndex < 0 || state.currentIndex >= state.queue.length) return null;
  const queued = state.queue[state.currentIndex];
  return state.tracks.find((t) => t.id === queued.id) || queued;
}

function isLiked(trackId) {
  return state.likedIds.includes(trackId);
}

function getTrackMap() {
  const map = new Map();
  for (const t of state.tracks) map.set(t.id, t);
  return map;
}

function getArtists() {
  const map = new Map();
  for (const t of state.tracks) {
    const key = t.artist || 'Artista desconocido';
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(t);
  }
  return Array.from(map.entries())
    .map(([name, tracks]) => {
      const [accentColor, accentColorDark] = getAccentPalette(`artist_${name}`);
      return {
        name,
        tracks,
        trackCount: tracks.length,
        accentColor,
        accentColorDark,
        artworkDataUrl: tracks.find((t) => t.artworkDataUrl)?.artworkDataUrl || null,
      };
    })
    .sort((a, b) => b.trackCount - a.trackCount || a.name.localeCompare(b.name));
}

function shuffleWithAnchor(list, anchorId) {
  const copy = [...list];
  let anchor = null;
  if (anchorId) {
    const idx = copy.findIndex((t) => t.id === anchorId);
    if (idx !== -1) [anchor] = copy.splice(idx, 1);
  }
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return anchor ? [anchor, ...copy] : copy;
}

// SVG icon helpers (zero external requests, 100% offline)
const ICONS = {
  heartFilled: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>',
  heartOutline: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
  dots: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  play: '<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11-6.86a1 1 0 0 0 0-1.7l-11-6.86A1 1 0 0 0 8 5.14z"/></svg>',
  pause: '<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
  next: '<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor"><path d="M5 5.5v13l9.5-6.5L5 5.5zm11 0h2.5v13H16v-13z"/></svg>',
  prev: '<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor"><path d="M19 5.5v13L9.5 12 19 5.5zM5.5 5.5H8v13H5.5v-13z"/></svg>',
  shuffle: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>',
  repeat: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
  queue: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="14" y2="18"/></svg>',
  moon: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
  plusCircle: '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>',
  chevDown: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
  back: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>',
  note: '<svg width="42%" height="42%" viewBox="0 0 24 24" fill="currentColor" opacity="0.9"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg>',
  plus: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
  trash: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>',
};

function renderArtworkHtml({
  size = 48,
  radius = 6,
  uri = null,
  accentColor = '#1E7D68',
  accentColorDark = '#0D352C',
  variant = 'track',
  monogram = '',
  extraClass = '',
}) {
  const styleSize = size ? `width:${size}px;height:${size}px;` : 'width:100%;height:100%;';
  const radiusCss = variant === 'artist' ? 'border-radius:50%;' : `border-radius:${radius}px;`;

  if (variant === 'liked') {
    return `<div class="artwork liked ${extraClass}" style="${styleSize}${radiusCss}">
      <svg width="${Math.round((size || 120) * 0.44)}" height="${Math.round((size || 120) * 0.44)}" viewBox="0 0 24 24" fill="#fff"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
    </div>`;
  }

  if (uri) {
    return `<div class="artwork ${variant === 'artist' ? 'circle' : ''} ${extraClass}" style="${styleSize}${radiusCss}">
      <img src="${esc(uri)}" alt="" />
    </div>`;
  }

  const initials = monogram
    ? monogram
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((w) => (w[0] || '').toUpperCase())
        .join('')
    : '';

  const inner =
    variant === 'artist' && initials
      ? `<span class="monogram" style="font-size:${Math.max(14, Math.round((size || 80) * 0.34))}px">${esc(initials)}</span>`
      : ICONS.note;

  return `<div class="artwork ${variant === 'artist' ? 'circle' : ''} ${extraClass}" style="${styleSize}${radiusCss}background:linear-gradient(135deg,${esc(accentColor)},${esc(accentColorDark)});">
    <div class="gloss"></div>
    ${inner}
  </div>`;
}

// --- MediaSession API for iPhone Lock Screen & Control Center ---
function updateMediaSession(track) {
  if (!('mediaSession' in navigator) || !track) return;
  try {
    const artwork = track.artworkDataUrl
      ? [{ src: track.artworkDataUrl, sizes: '512x512', type: 'image/jpeg' }]
      : [{ src: new URL('./icon-512.png', window.location.href).href, sizes: '512x512', type: 'image/png' }];

    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album || 'Sonora',
      artwork,
    });
    navigator.mediaSession.playbackState = state.isPlaying ? 'playing' : 'paused';
  } catch {
    // Ignore on unsupported browsers
  }
}

function updatePositionState() {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  if (!Number.isFinite(audioEl.duration) || audioEl.duration <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: audioEl.duration,
      playbackRate: audioEl.playbackRate || 1,
      position: Math.min(audioEl.currentTime || 0, audioEl.duration),
    });
  } catch {
    // Ignore
  }
}

function bindMediaSessionHandlers() {
  if (!('mediaSession' in navigator)) return;
  const set = (action, handler) => {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      // Unsupported action
    }
  };
  set('play', () => togglePlayPause(true));
  set('pause', () => togglePlayPause(false));
  set('previoustrack', () => previousTrack());
  set('nexttrack', () => nextTrack(false));
  set('seekbackward', (d) => seekTo(Math.max(0, audioEl.currentTime - (d?.seekOffset || 10))));
  set('seekforward', (d) =>
    seekTo(Math.min(audioEl.duration || 0, audioEl.currentTime + (d?.seekOffset || 10)))
  );
  set('seekto', (d) => {
    if (typeof d?.seekTime === 'number') seekTo(d.seekTime);
  });
}

// --- Playback Core ---
async function loadAndPlayTrack(track) {
  ensureIosPlaybackSession();
  const blob = await getTrackBlob(track.id);
  if (!blob) {
    showToast('No se encontró el audio guardado.');
    return;
  }

  if (currentObjectUrl) {
    URL.revokeObjectURL(currentObjectUrl);
    currentObjectUrl = null;
  }

  currentObjectUrl = URL.createObjectURL(blob);
  audioEl.src = currentObjectUrl;
  audioEl.playbackRate = state.playbackSpeed;
  state.currentTime = 0;
  state.duration = track.duration || 0;

  try {
    await audioEl.play();
    state.isPlaying = true;
  } catch {
    state.isPlaying = false;
  }

  recordPlay(track.id);
  updateMediaSession(track);
  renderAll();
}

function playTrack(track, queueTracks, contextTitle = 'Tu Biblioteca') {
  const sourceList = queueTracks && queueTracks.length ? queueTracks : [track];
  state.originalQueue = sourceList;
  state.contextTitle = contextTitle;

  if (state.isShuffle && sourceList.length > 1) {
    state.queue = shuffleWithAnchor(sourceList, track.id);
    state.currentIndex = 0;
  } else {
    state.queue = [...sourceList];
    state.currentIndex = Math.max(
      0,
      sourceList.findIndex((t) => t.id === track.id)
    );
  }
  loadAndPlayTrack(state.queue[state.currentIndex]);
}

function playCollection(tracks, startIndex = 0, shuffleFirst = false, contextTitle = 'Tu Biblioteca') {
  if (!tracks.length) return;
  state.originalQueue = [...tracks];
  state.contextTitle = contextTitle;

  if (shuffleFirst) {
    state.isShuffle = true;
    state.queue = shuffleWithAnchor(tracks);
    state.currentIndex = 0;
  } else {
    state.isShuffle = false;
    state.queue = [...tracks];
    state.currentIndex = Math.max(0, Math.min(startIndex, tracks.length - 1));
  }
  loadAndPlayTrack(state.queue[state.currentIndex]);
}

async function togglePlayPause(forcePlay) {
  const track = getCurrentTrack();
  if (!track) return;
  ensureIosPlaybackSession();

  const shouldPlay = typeof forcePlay === 'boolean' ? forcePlay : audioEl.paused;
  if (shouldPlay) {
    try {
      await audioEl.play();
      state.isPlaying = true;
    } catch {
      state.isPlaying = false;
    }
  } else {
    audioEl.pause();
    state.isPlaying = false;
  }
  updateMediaSession(track);
  renderAll();
}

function nextTrack(isAuto = false) {
  if (!state.queue.length || state.currentIndex < 0) return;

  if (isAuto && state.sleepOption === 'end_of_track') {
    audioEl.pause();
    state.isPlaying = false;
    setSleepTimer('off');
    showToast('Temporizador finalizado');
    renderAll();
    return;
  }

  if (isAuto && state.repeatMode === 'one') {
    audioEl.currentTime = 0;
    audioEl.play().catch(() => {});
    return;
  }

  const nextIdx = state.currentIndex + 1;
  if (nextIdx < state.queue.length) {
    state.currentIndex = nextIdx;
    loadAndPlayTrack(state.queue[nextIdx]);
  } else if (state.repeatMode === 'all' || !isAuto) {
    state.currentIndex = 0;
    loadAndPlayTrack(state.queue[0]);
  } else {
    audioEl.pause();
    state.isPlaying = false;
    state.currentTime = 0;
    renderAll();
  }
}

function previousTrack() {
  if (!state.queue.length || state.currentIndex < 0) return;
  if (audioEl.currentTime > 3) {
    seekTo(0);
    return;
  }
  const prevIdx = state.currentIndex > 0 ? state.currentIndex - 1 : state.queue.length - 1;
  state.currentIndex = prevIdx;
  loadAndPlayTrack(state.queue[prevIdx]);
}

function seekTo(seconds) {
  if (!Number.isFinite(seconds)) return;
  const maxDur = Number.isFinite(audioEl.duration) ? audioEl.duration : state.duration;
  const clamped = Math.max(0, Math.min(seconds, maxDur || seconds));
  audioEl.currentTime = clamped;
  state.currentTime = clamped;
  updateProgressDom();
  updatePositionState();
}

function toggleShuffle() {
  const active = getCurrentTrack();
  state.isShuffle = !state.isShuffle;
  if (state.isShuffle) {
    const base = state.originalQueue.length ? state.originalQueue : state.queue;
    state.queue = shuffleWithAnchor(base, active?.id);
    state.currentIndex = active ? 0 : -1;
  } else {
    const base = state.originalQueue.length ? state.originalQueue : state.queue;
    state.queue = [...base];
    state.currentIndex = active ? Math.max(0, base.findIndex((t) => t.id === active.id)) : -1;
  }
  renderNowPlaying();
}

function cycleRepeat() {
  state.repeatMode =
    state.repeatMode === 'off' ? 'all' : state.repeatMode === 'all' ? 'one' : 'off';
  renderNowPlaying();
}

function cycleSpeed() {
  const idx = SPEED_OPTIONS.indexOf(state.playbackSpeed);
  state.playbackSpeed = SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length];
  audioEl.playbackRate = state.playbackSpeed;
  updatePositionState();
  renderNowPlaying();
}

function setSleepTimer(option) {
  state.sleepOption = option;
  clearInterval(sleepInterval);
  sleepInterval = null;

  if (option === 'off' || option === 'end_of_track') {
    state.sleepEndAt = null;
    state.sleepRemainingSec = null;
  } else {
    state.sleepEndAt = Date.now() + option * 60 * 1000;
    const tick = () => {
      const diff = Math.max(0, Math.ceil((state.sleepEndAt - Date.now()) / 1000));
      state.sleepRemainingSec = diff;
      if (diff <= 0) {
        audioEl.pause();
        state.isPlaying = false;
        setSleepTimer('off');
        showToast('Reproducción pausada por temporizador');
        renderAll();
      } else if (state.isNowPlayingOpen) {
        renderNowPlaying();
      }
    };
    tick();
    sleepInterval = setInterval(tick, 1000);
  }
  renderNowPlaying();
}

// --- Library Mutations ---
function toggleLike(trackId) {
  if (state.likedIds.includes(trackId)) {
    state.likedIds = state.likedIds.filter((id) => id !== trackId);
  } else {
    state.likedIds = [trackId, ...state.likedIds];
  }
  setMeta('likedIds', state.likedIds);
  renderAll();
}

function recordPlay(trackId) {
  state.recentIds = [trackId, ...state.recentIds.filter((id) => id !== trackId)].slice(0, 20);
  setMeta('recentIds', state.recentIds);
}

function addRecentSearch(q) {
  const trimmed = q.trim();
  if (trimmed.length < 2) return;
  state.recentSearches = [
    trimmed,
    ...state.recentSearches.filter((x) => x.toLowerCase() !== trimmed.toLowerCase()),
  ].slice(0, 8);
  setMeta('recentSearches', state.recentSearches);
}

function createPlaylist(name, description, palette, initialTrackId = null) {
  const trimmed = name.trim() || 'Mi Playlist';
  const [accentColor, accentColorDark] = palette || getAccentPalette(`${trimmed}_${Date.now()}`);
  const pl = {
    id: `pl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: trimmed,
    description: (description || '').trim(),
    trackIds: initialTrackId ? [initialTrackId] : [],
    createdAt: Date.now(),
    accentColor,
    accentColorDark,
  };
  state.playlists = [pl, ...state.playlists];
  setMeta('playlists', state.playlists);
  showToast(`Playlist "${pl.name}" creada`);
  renderAll();
}

function deletePlaylist(playlistId) {
  state.playlists = state.playlists.filter((p) => p.id !== playlistId);
  setMeta('playlists', state.playlists);
  if (state.collectionTarget?.type === 'playlist' && state.collectionTarget.id === playlistId) {
    state.collectionTarget = null;
  }
  showToast('Playlist eliminada');
  renderAll();
}

function toggleTrackInPlaylist(playlistId, trackId) {
  state.playlists = state.playlists.map((pl) => {
    if (pl.id !== playlistId) return pl;
    const exists = pl.trackIds.includes(trackId);
    return {
      ...pl,
      trackIds: exists ? pl.trackIds.filter((id) => id !== trackId) : [...pl.trackIds, trackId],
    };
  });
  setMeta('playlists', state.playlists);
  renderAll();
}

async function handleDeleteTrack(trackId) {
  await deleteTrack(trackId);
  state.tracks = state.tracks.filter((t) => t.id !== trackId);
  state.likedIds = state.likedIds.filter((id) => id !== trackId);
  state.recentIds = state.recentIds.filter((id) => id !== trackId);
  state.playlists = state.playlists.map((p) => ({
    ...p,
    trackIds: p.trackIds.filter((id) => id !== trackId),
  }));
  setMeta('likedIds', state.likedIds);
  setMeta('recentIds', state.recentIds);
  setMeta('playlists', state.playlists);
  showToast('Canción eliminada del dispositivo');
  renderAll();
}

function getPendingPcFiles() {
  if (!state.pcFiles.length) return [];
  const existing = new Set(state.tracks.map((t) => `${t.filename}::${t.fileSize || 0}`));
  return state.pcFiles.filter((f) => !existing.has(`${f.name}::${f.size || 0}`));
}

async function checkPcMusic() {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 1500) : null;
  try {
    const res = await fetch('./api/pc-music', {
      cache: 'no-store',
      signal: controller ? controller.signal : undefined,
    });
    if (!res.ok) return;
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return;
    const data = await res.json();
    if (data && data.available && Array.isArray(data.files)) {
      state.pcMusicAvailable = true;
      state.pcFiles = data.files;
      renderMainView();
    }
  } catch {
    // Running standalone offline or static host without PC sync API
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function syncFromPc() {
  if (state.isSyncingPc) return;
  state.isSyncingPc = true;
  state.syncProgressText = 'Buscando canciones en carpeta musica/...';
  renderMainView();

  try {
    await checkPcMusic();
    const pending = getPendingPcFiles();
    if (!pending.length) {
      showToast(
        state.pcFiles.length
          ? 'Tu iPhone ya tiene todas las canciones de musica/'
          : 'No hay archivos de audio en la carpeta musica/'
      );
      return;
    }

    let transferred = 0;
    for (let i = 0; i < pending.length; i++) {
      const file = pending[i];
      state.syncProgressText = `Pasando ${i + 1}/${pending.length}: ${file.name}`;
      renderMainView();

      const resp = await fetch(file.url, { cache: 'no-store' });
      if (!resp.ok) continue;
      const blob = await resp.blob();

      const parsed = parseAudioFilename(file.name);
      const id3 = await extractMp3MetadataFromBlob(blob, file.name);
      const title = id3?.title || parsed.title;
      const artist = id3?.artist || parsed.artist;
      const album = id3?.album || parsed.album;
      const [accentColor, accentColorDark] = getAccentPalette(`${artist}-${title}`);

      const record = {
        id: `pc_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
        filename: file.name,
        title,
        artist,
        album,
        folder: file.folder || 'PC (musica)',
        duration: 0,
        fileSize: file.size || blob.size,
        dateAdded: file.mtime || Date.now(),
        accentColor,
        accentColorDark,
        artworkDataUrl: id3?.artworkDataUrl || null,
        blob,
      };

      const metaOnly = await saveTrack(record);
      state.tracks = [metaOnly, ...state.tracks];
      transferred++;
    }

    if (transferred > 0) {
      requestPersistentStorage();
    }
    showToast(
      transferred === 1
        ? '1 canción transferida a tu iPhone'
        : `${transferred} canciones transferidas a tu iPhone`
    );
  } catch {
    showToast('No se pudo conectar con la PC. Verifica que sigas en el mismo Wi-Fi.');
  } finally {
    state.isSyncingPc = false;
    state.syncProgressText = '';
    renderAll();
  }
}

async function handleImportFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  showToast(`Importando ${files.length} ${files.length === 1 ? 'canción' : 'canciones'}...`);
  let importedCount = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const parsed = parseAudioFilename(file.name);
    const id3 = await extractMp3MetadataFromBlob(file, file.name);
    const title = id3?.title || parsed.title;
    const artist = id3?.artist || parsed.artist;
    const album = id3?.album || parsed.album;
    const [accentColor, accentColorDark] = getAccentPalette(`${artist}-${title}`);

    const record = {
      id: `trk_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
      filename: file.name,
      title,
      artist,
      album,
      folder: 'Mi iPhone',
      duration: 0,
      fileSize: file.size,
      dateAdded: file.lastModified || Date.now(),
      accentColor,
      accentColorDark,
      artworkDataUrl: id3?.artworkDataUrl || null,
      blob: file,
    };

    const metaOnly = await saveTrack(record);
    state.tracks = [metaOnly, ...state.tracks];
    importedCount++;
  }

  if (importedCount > 0) {
    requestPersistentStorage();
  }
  fileInput.value = '';
  showToast(
    importedCount === 1
      ? '1 canción guardada en tu iPhone'
      : `${importedCount} canciones guardadas en tu iPhone`
  );
  renderAll();
}

// --- Audio Element Events ---
audioEl.addEventListener('timeupdate', () => {
  if (state.isScrubbing) return;
  state.currentTime = audioEl.currentTime || 0;
  updateProgressDom();
});

audioEl.addEventListener('loadedmetadata', () => {
  if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
    state.duration = audioEl.duration;
    const cur = getCurrentTrack();
    if (cur && (!cur.duration || Math.abs(cur.duration - audioEl.duration) > 1)) {
      cur.duration = Math.round(audioEl.duration);
      updateTrackDuration(cur.id, audioEl.duration);
    }
    updateProgressDom();
    updatePositionState();
  }
});

audioEl.addEventListener('play', () => {
  state.isPlaying = true;
  const cur = getCurrentTrack();
  if (cur) updateMediaSession(cur);
  renderMiniPlayer();
  renderNowPlaying();
});

audioEl.addEventListener('pause', () => {
  state.isPlaying = false;
  const cur = getCurrentTrack();
  if (cur) updateMediaSession(cur);
  renderMiniPlayer();
  renderNowPlaying();
});

audioEl.addEventListener('ended', () => {
  nextTrack(true);
});

function updateProgressDom() {
  const dur = state.duration || getCurrentTrack()?.duration || 0;
  const pct = dur > 0 ? Math.min(100, Math.max(0, (state.currentTime / dur) * 100)) : 0;

  const miniFill = document.getElementById('miniProgressFill');
  if (miniFill) miniFill.style.width = `${pct}%`;

  const scrubber = document.getElementById('npScrubber');
  if (scrubber && !state.isScrubbing) {
    scrubber.max = String(dur || 1);
    scrubber.value = String(Math.min(state.currentTime, dur || 1));
  }
  const curEl = document.getElementById('npTimeCur');
  if (curEl && !state.isScrubbing) curEl.textContent = formatTime(state.currentTime);
  const durEl = document.getElementById('npTimeDur');
  if (durEl) durEl.textContent = formatTime(dur);
}

// --- Rendering Helpers ---
function renderTrackRowHtml(track, opts = {}) {
  const active = getCurrentTrack()?.id === track.id;
  const liked = isLiked(track.id);
  const idxHtml =
    typeof opts.index === 'number'
      ? `<div class="track-index">${
          active
            ? `<div class="eq-bars ${state.isPlaying ? 'playing' : ''}"><span></span><span></span><span></span></div>`
            : opts.index + 1
        }</div>`
      : '';
  const inlineEq =
    active && typeof opts.index !== 'number'
      ? `<div class="eq-bars ${state.isPlaying ? 'playing' : ''}"><span></span><span></span><span></span></div>`
      : '';

  return `<div class="track-row" data-play-track="${esc(track.id)}" data-context="${esc(opts.context || 'Todas las canciones')}">
    ${idxHtml}
    ${renderArtworkHtml({
      size: 46,
      radius: 5,
      uri: track.artworkDataUrl,
      accentColor: track.accentColor,
      accentColorDark: track.accentColorDark,
    })}
    <div class="track-meta">
      <div class="track-title-line">
        ${inlineEq}
        <div class="track-title ${active ? 'active' : ''}">${esc(track.title)}</div>
      </div>
      <div class="track-sub">${esc(track.artist)}${track.duration > 0 ? ` • ${formatTime(track.duration)}` : ''}</div>
    </div>
    <button class="row-icon-btn ${liked ? 'liked' : ''}" data-toggle-like="${esc(track.id)}" type="button" aria-label="Me gusta">
      ${liked ? ICONS.heartFilled : ICONS.heartOutline}
    </button>
    <button class="row-icon-btn" data-track-menu="${esc(track.id)}" data-playlist-id="${esc(opts.playlistId || '')}" type="button" aria-label="Más opciones">
      ${ICONS.dots}
    </button>
  </div>`;
}

function getCollectionTracks(target) {
  const map = getTrackMap();
  if (target.type === 'liked') {
    return state.likedIds.map((id) => map.get(id)).filter(Boolean);
  }
  if (target.type === 'recent') {
    return state.recentIds.map((id) => map.get(id)).filter(Boolean);
  }
  if (target.type === 'all') return [...state.tracks];
  if (target.type === 'artist') {
    return state.tracks.filter((t) => t.artist === target.id);
  }
  if (target.type === 'playlist') {
    const pl = state.playlists.find((p) => p.id === target.id);
    if (!pl) return [];
    return pl.trackIds.map((id) => map.get(id)).filter(Boolean);
  }
  return [];
}

function renderOfflineBanner() {
  if (state.offlineMode !== 'insecure') return '';
  return `<div class="offline-warning-banner" role="status">
    <div class="offline-warning-title">⚠️ Modo servidor local (HTTP)</div>
    <p class="offline-warning-text">
      iPhone bloquea el guardado offline en HTTP: si apagas tu PC la app quedará en blanco. Sube la carpeta <strong>sonora-web</strong> a Netlify, Cloudflare o GitHub Pages (HTTPS) para usarla sin servidor ni internet.
    </p>
  </div>`;
}

function renderOfflineBadge() {
  if (state.offlineMode !== 'ready') return '';
  if (!state.isOnline) {
    return '<span class="offline-badge offline">● Sin conexión</span>';
  }
  return '<span class="offline-badge">● Offline listo • Sin servidor</span>';
}

function renderHome() {
  const cur = getCurrentTrack();
  const topTint = cur?.accentColorDark || '#193B2D';
  const map = getTrackMap();
  const recentTracks = state.recentIds.map((id) => map.get(id)).filter(Boolean);
  const likedCount = state.likedIds.filter((id) => map.has(id)).length;

  const offlineWarningBanner = renderOfflineBanner();
  const offlineBadgeHtml = renderOfflineBadge();
  const statusStrip = offlineBadgeHtml
    ? `<div class="status-strip">${offlineBadgeHtml}</div>`
    : '';

  const installBanner =
    !isStandaloneMode() && state.offlineMode !== 'insecure'
      ? `<a class="install-banner" href="./instalar.html">
          <span><strong>Instalar en tu iPhone (sin servidor ni internet):</strong> añádela a tu pantalla de inicio desde Safari.</span>
          <span>→</span>
        </a>`
      : '';

  const pendingPc = getPendingPcFiles();
  const pcSyncCard =
    state.isSyncingPc || pendingPc.length > 0
      ? `<div class="pc-sync-card">
          <div class="pc-sync-info">
            <div class="pc-sync-title">${
              state.isSyncingPc
                ? 'Transfiriendo desde tu PC...'
                : `Música lista en tu PC (${pendingPc.length} ${pendingPc.length === 1 ? 'nueva' : 'nuevas'})`
            }</div>
            <div class="pc-sync-sub">${esc(
              state.isSyncingPc
                ? state.syncProgressText
                : 'Carpeta musica/ lista para guardar en tu iPhone'
            )}</div>
          </div>
          <button class="pc-sync-btn" data-sync-pc="1" ${state.isSyncingPc ? 'disabled' : ''} type="button">
            ${state.isSyncingPc ? 'Pasando...' : 'Pasar al iPhone'}
          </button>
        </div>`
      : '';

  const pcHeaderBtn = state.pcMusicAvailable
    ? `<button class="header-sync-btn" data-sync-pc="1" type="button" title="Sincronizar carpeta musica/ de la PC">↻ PC</button>`
    : '';

  if (state.tracks.length === 0) {
    return `
      <div class="top-wash" style="background:linear-gradient(180deg, ${esc(topTint)} 0%, #121212 100%)">
        <div class="header-row">
          <h1 class="greeting">${getGreeting()}</h1>
          <div class="header-actions">
            ${pcHeaderBtn}
            <button class="import-pill" data-trigger-import="1" type="button">${ICONS.plus} Importar</button>
          </div>
        </div>
        ${statusStrip}
        ${offlineWarningBanner}
        ${pcSyncCard}
        ${installBanner}
        <div class="hero-card">
          <div class="hero-badge">
            <svg width="34" height="34" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg>
          </div>
          <h2 class="hero-title">Tu música descargada en iPhone</h2>
          <p class="hero-sub">Transfiere canciones desde la carpeta <strong>musica/</strong> de tu PC por Wi-Fi o impórtalas desde Archivos / Descargas de tu iPhone.</p>
          ${
            state.pcMusicAvailable
              ? `<button class="btn-primary-full" data-sync-pc="1" ${state.isSyncingPc ? 'disabled' : ''} type="button">
                  ${state.isSyncingPc ? 'Transfiriendo canciones...' : `⬇ Pasar ${pendingPc.length || ''} canciones de mi PC`}
                </button>`
              : ''
          }
          <button class="btn-primary-full" style="${
            state.pcMusicAvailable ? 'background:var(--elevated);color:#fff;border:1px solid var(--border-strong)' : ''
          }" data-trigger-import="1" type="button">
            ${ICONS.plus} Importar desde Archivos del iPhone
          </button>
          <p class="hero-tip">Una vez guardadas, tus canciones quedan almacenadas en Sonora dentro de tu iPhone.</p>
        </div>
      </div>`;
  }

  const quickItems = [
    {
      title: 'Tus Me Gusta',
      variant: 'liked',
      accentColor: '#5222D0',
      accentColorDark: '#1F1147',
      target: {
        type: 'liked',
        id: 'liked',
        title: 'Tus Me Gusta',
        subtitle: 'Tus canciones favoritas en este iPhone',
        accentColor: '#5222D0',
        accentColorDark: '#1F1147',
      },
    },
    {
      title: 'Todas las canciones',
      variant: 'track',
      uri: state.tracks[0]?.artworkDataUrl,
      accentColor: '#1DB954',
      accentColorDark: '#0D4A23',
      target: {
        type: 'all',
        id: 'all',
        title: 'Todas las canciones',
        subtitle: 'Música guardada en tu iPhone',
        accentColor: '#1DB954',
        accentColorDark: '#0D4A23',
      },
    },
    ...state.playlists.slice(0, 4).map((pl) => ({
      title: pl.name,
      variant: 'playlist',
      accentColor: pl.accentColor,
      accentColorDark: pl.accentColorDark,
      target: {
        type: 'playlist',
        id: pl.id,
        title: pl.name,
        subtitle: pl.description,
        accentColor: pl.accentColor,
        accentColorDark: pl.accentColorDark,
      },
    })),
  ].slice(0, 6);

  const quickGridHtml = quickItems
    .map(
      (item) => `<button class="quick-card" data-open-collection='${esc(JSON.stringify(item.target))}' type="button">
        ${renderArtworkHtml({
          size: 54,
          radius: 0,
          uri: item.uri,
          variant: item.variant,
          accentColor: item.accentColor,
          accentColorDark: item.accentColorDark,
        })}
        <span class="quick-card-title">${esc(item.title)}</span>
      </button>`
    )
    .join('');

  const recentSection = recentTracks.length
    ? `<section class="section">
        <div class="section-header"><h2 class="section-title">Escuchado recientemente</h2></div>
        <div class="carousel">
          ${recentTracks
            .slice(0, 10)
            .map(
              (t) => `<button class="square-card" data-play-track="${esc(t.id)}" data-context="Escuchado recientemente" type="button">
                ${renderArtworkHtml({
                  size: 132,
                  radius: 8,
                  uri: t.artworkDataUrl,
                  accentColor: t.accentColor,
                  accentColorDark: t.accentColorDark,
                })}
                <div class="card-title">${esc(t.title)}</div>
                <div class="card-sub">${esc(t.artist)}</div>
              </button>`
            )
            .join('')}
        </div>
      </section>`
    : '';

  const playlistsSection = `<section class="section">
    <div class="section-header">
      <h2 class="section-title">Tus playlists</h2>
      <button class="section-link" data-open-create-playlist="1" type="button">+ Nueva</button>
    </div>
    <div class="carousel">
      <button class="square-card" data-open-collection='${esc(
        JSON.stringify({
          type: 'liked',
          id: 'liked',
          title: 'Tus Me Gusta',
          subtitle: 'Tus favoritas en tu iPhone',
          accentColor: '#5222D0',
          accentColorDark: '#1F1147',
        })
      )}' type="button">
        ${renderArtworkHtml({ size: 132, radius: 8, variant: 'liked' })}
        <div class="card-title">Tus Me Gusta</div>
        <div class="card-sub">${likedCount} ${likedCount === 1 ? 'canción' : 'canciones'}</div>
      </button>
      ${state.playlists
        .map(
          (pl) => `<button class="square-card" data-open-collection='${esc(
            JSON.stringify({
              type: 'playlist',
              id: pl.id,
              title: pl.name,
              subtitle: pl.description,
              accentColor: pl.accentColor,
              accentColorDark: pl.accentColorDark,
            })
          )}' type="button">
            ${renderArtworkHtml({
              size: 132,
              radius: 8,
              accentColor: pl.accentColor,
              accentColorDark: pl.accentColorDark,
            })}
            <div class="card-title">${esc(pl.name)}</div>
            <div class="card-sub">${pl.trackIds.length} ${pl.trackIds.length === 1 ? 'canción' : 'canciones'}</div>
          </button>`
        )
        .join('')}
      <button class="square-card" data-open-create-playlist="1" type="button">
        <div class="create-tile-box">${ICONS.plus}</div>
        <div class="card-title">Crear playlist</div>
        <div class="card-sub">Organiza tu música</div>
      </button>
    </div>
  </section>`;

  const previewTracks = state.tracks.slice(0, 15);
  const songsSection = `<section class="section">
    <div class="section-header">
      <h2 class="section-title">Canciones en tu iPhone</h2>
      <button class="shuffle-pill" data-shuffle-all="1" type="button">${ICONS.shuffle} Aleatorio</button>
    </div>
    <div>
      ${previewTracks.map((t) => renderTrackRowHtml(t, { context: 'Todas las canciones' })).join('')}
    </div>
  </section>`;

  return `
    <div class="top-wash" style="background:linear-gradient(180deg, ${esc(topTint)} 0%, #121212 100%)">
      <div class="header-row">
        <h1 class="greeting">${getGreeting()}</h1>
        <div class="header-actions">
          ${pcHeaderBtn}
          <button class="import-pill" data-trigger-import="1" type="button">${ICONS.plus} Importar</button>
        </div>
      </div>
      ${statusStrip}
      ${offlineWarningBanner}
      ${pcSyncCard}
      ${installBanner}
      <div class="quick-grid">${quickGridHtml}</div>
    </div>
    ${recentSection}
    ${playlistsSection}
    ${songsSection}
  `;
}

function renderSearch() {
  const q = state.searchQuery.trim().toLowerCase();
  const artists = getArtists();
  const map = getTrackMap();
  const likedCount = state.likedIds.filter((id) => map.has(id)).length;
  const recentCount = state.recentIds.filter((id) => map.has(id)).length;

  let bodyHtml = '';

  if (!q) {
    const tiles = [
      {
        title: 'Todas las canciones',
        sub: `${state.tracks.length} pistas`,
        c1: '#1DB954',
        c2: '#0F5C2A',
        target: { type: 'all', id: 'all', title: 'Todas las canciones', accentColor: '#1DB954', accentColorDark: '#0D4A23' },
      },
      {
        title: 'Tus Me Gusta',
        sub: `${likedCount} favoritas`,
        c1: '#5038A0',
        c2: '#271563',
        target: { type: 'liked', id: 'liked', title: 'Tus Me Gusta', accentColor: '#5222D0', accentColorDark: '#1F1147' },
      },
      {
        title: 'Recientes',
        sub: `${recentCount} escuchadas`,
        c1: '#E13300',
        c2: '#6E1800',
        target: { type: 'recent', id: 'recent', title: 'Escuchado recientemente', accentColor: '#C43912', accentColorDark: '#4A1506' },
      },
      ...artists.slice(0, 5).map((a) => ({
        title: a.name,
        sub: `${a.trackCount} pistas`,
        c1: a.accentColor,
        c2: a.accentColorDark,
        target: { type: 'artist', id: a.name, title: a.name, subtitle: 'Artista en tu iPhone', accentColor: a.accentColor, accentColorDark: a.accentColorDark },
      })),
    ];

    bodyHtml = `
      <div class="section-header" style="margin-top:8px"><h2 class="section-title" style="font-size:17px">Explorar tu música</h2></div>
      <div class="browse-grid">
        ${tiles
          .map(
            (tile) => `<button class="browse-tile" style="background:linear-gradient(135deg,${tile.c1},${tile.c2})" data-open-collection='${esc(
              JSON.stringify(tile.target)
            )}' type="button">
              <div class="browse-tile-title">${esc(tile.title)}</div>
              <div class="browse-tile-sub">${esc(tile.sub)}</div>
              <div class="browse-tile-decor">${ICONS.play}</div>
            </button>`
          )
          .join('')}
      </div>`;
  } else {
    const matchTracks = state.tracks.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.artist.toLowerCase().includes(q) ||
        t.album.toLowerCase().includes(q)
    );
    const matchArtists = artists.filter((a) => a.name.toLowerCase().includes(q));
    const matchPlaylists = state.playlists.filter((p) => p.name.toLowerCase().includes(q));

    if (!matchTracks.length && !matchArtists.length && !matchPlaylists.length) {
      bodyHtml = `<div class="empty-state">Sin resultados para "<strong>${esc(state.searchQuery.trim())}</strong>".</div>`;
    } else {
      bodyHtml = `
        ${
          matchTracks.length
            ? `<div class="section-header"><h3 class="section-title" style="font-size:15px;color:var(--text-secondary)">Canciones</h3></div>
               ${matchTracks.map((t) => renderTrackRowHtml(t, { context: `Búsqueda: ${state.searchQuery.trim()}` })).join('')}`
            : ''
        }
        ${
          matchArtists.length
            ? `<div class="section-header" style="margin-top:16px"><h3 class="section-title" style="font-size:15px;color:var(--text-secondary)">Artistas</h3></div>
               ${matchArtists
                 .map(
                   (a) => `<button class="lib-item" data-open-collection='${esc(
                     JSON.stringify({
                       type: 'artist',
                       id: a.name,
                       title: a.name,
                       subtitle: 'Artista en tu iPhone',
                       accentColor: a.accentColor,
                       accentColorDark: a.accentColorDark,
                     })
                   )}' type="button">
                     ${renderArtworkHtml({
                       size: 48,
                       uri: a.artworkDataUrl,
                       variant: 'artist',
                       monogram: a.name,
                       accentColor: a.accentColor,
                       accentColorDark: a.accentColorDark,
                     })}
                     <div class="lib-meta">
                       <div class="lib-title">${esc(a.name)}</div>
                       <div class="lib-sub">Artista • ${a.trackCount} ${a.trackCount === 1 ? 'canción' : 'canciones'}</div>
                     </div>
                   </button>`
                 )
                 .join('')}`
            : ''
        }
        ${
          matchPlaylists.length
            ? `<div class="section-header" style="margin-top:16px"><h3 class="section-title" style="font-size:15px;color:var(--text-secondary)">Playlists</h3></div>
               ${matchPlaylists
                 .map(
                   (pl) => `<button class="lib-item" data-open-collection='${esc(
                     JSON.stringify({
                       type: 'playlist',
                       id: pl.id,
                       title: pl.name,
                       subtitle: pl.description,
                       accentColor: pl.accentColor,
                       accentColorDark: pl.accentColorDark,
                     })
                   )}' type="button">
                     ${renderArtworkHtml({
                       size: 48,
                       radius: 6,
                       accentColor: pl.accentColor,
                       accentColorDark: pl.accentColorDark,
                     })}
                     <div class="lib-meta">
                       <div class="lib-title">${esc(pl.name)}</div>
                       <div class="lib-sub">Playlist • ${pl.trackIds.length} canciones</div>
                     </div>
                   </button>`
                 )
                 .join('')}`
            : ''
        }
      `;
    }
  }

  return `
    <div class="search-header">
      <h1 class="screen-title">Buscar</h1>
      <div class="search-box">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#121212" stroke-width="2.2"><circle cx="11" cy="11" r="7.5"/><path d="m20.5 20.5-4.35-4.35"/></svg>
        <input id="searchInput" type="search" value="${esc(state.searchQuery)}" placeholder="¿Qué quieres escuchar?" autocomplete="off" />
        ${state.searchQuery ? '<button id="clearSearchBtn" type="button" style="color:#555;font-weight:700">✕</button>' : ''}
      </div>
    </div>
    ${bodyHtml}
  `;
}

function renderLibrary() {
  const filters = [
    { id: 'all', label: 'Todo' },
    { id: 'playlists', label: 'Playlists' },
    { id: 'tracks', label: 'Canciones' },
    { id: 'artists', label: 'Artistas' },
  ];
  const sortLabel =
    state.librarySort === 'recent'
      ? 'Recientes'
      : state.librarySort === 'alpha'
      ? 'Alfabético A-Z'
      : 'Duración';

  const map = getTrackMap();
  const likedCount = state.likedIds.filter((id) => map.has(id)).length;
  const artists = getArtists();

  let contentHtml = '';
  if (state.libraryFilter === 'tracks') {
    const sorted = [...state.tracks].sort((a, b) => {
      if (state.librarySort === 'alpha') return a.title.localeCompare(b.title);
      if (state.librarySort === 'duration') return (b.duration || 0) - (a.duration || 0);
      return (b.dateAdded || 0) - (a.dateAdded || 0);
    });
    contentHtml = sorted.length
      ? sorted.map((t) => renderTrackRowHtml(t, { context: 'Todas las canciones' })).join('')
      : `<div class="empty-state">Aún no tienes canciones importadas.<br/><button class="import-pill" style="margin-top:14px" data-trigger-import="1" type="button">${ICONS.plus} Importar canciones</button></div>`;
  } else if (state.libraryFilter === 'artists') {
    contentHtml = artists.length
      ? artists
          .map(
            (a) => `<button class="lib-item" data-open-collection='${esc(
              JSON.stringify({
                type: 'artist',
                id: a.name,
                title: a.name,
                subtitle: 'Artista en tu iPhone',
                accentColor: a.accentColor,
                accentColorDark: a.accentColorDark,
              })
            )}' type="button">
              ${renderArtworkHtml({
                size: 56,
                uri: a.artworkDataUrl,
                variant: 'artist',
                monogram: a.name,
                accentColor: a.accentColor,
                accentColorDark: a.accentColorDark,
              })}
              <div class="lib-meta">
                <div class="lib-title">${esc(a.name)}</div>
                <div class="lib-sub">Artista • ${a.trackCount} ${a.trackCount === 1 ? 'canción' : 'canciones'}</div>
              </div>
            </button>`
          )
          .join('')
      : '<div class="empty-state">Importa canciones para ver tus artistas aquí.</div>';
  } else {
    contentHtml = `
      <button class="lib-item" data-open-collection='${esc(
        JSON.stringify({
          type: 'liked',
          id: 'liked',
          title: 'Tus Me Gusta',
          subtitle: 'Tus canciones favoritas en este iPhone',
          accentColor: '#5222D0',
          accentColorDark: '#1F1147',
        })
      )}' type="button">
        ${renderArtworkHtml({ size: 56, radius: 6, variant: 'liked' })}
        <div class="lib-meta">
          <div class="lib-title">Tus Me Gusta</div>
          <div class="lib-sub">Playlist • ${likedCount} ${likedCount === 1 ? 'canción' : 'canciones'}</div>
        </div>
      </button>
      ${
        state.libraryFilter === 'all'
          ? `<button class="lib-item" data-open-collection='${esc(
              JSON.stringify({
                type: 'all',
                id: 'all',
                title: 'Todas las canciones',
                subtitle: 'Música guardada en tu iPhone',
                accentColor: '#1DB954',
                accentColorDark: '#0D4A23',
              })
            )}' type="button">
              ${renderArtworkHtml({ size: 56, radius: 6, accentColor: '#1DB954', accentColorDark: '#0D4A23' })}
              <div class="lib-meta">
                <div class="lib-title">Todas las canciones</div>
                <div class="lib-sub">Biblioteca local • ${state.tracks.length} canciones</div>
              </div>
            </button>`
          : ''
      }
      ${state.playlists
        .map(
          (pl) => `<button class="lib-item" data-open-collection='${esc(
            JSON.stringify({
              type: 'playlist',
              id: pl.id,
              title: pl.name,
              subtitle: pl.description,
              accentColor: pl.accentColor,
              accentColorDark: pl.accentColorDark,
            })
          )}' type="button">
            ${renderArtworkHtml({
              size: 56,
              radius: 6,
              accentColor: pl.accentColor,
              accentColorDark: pl.accentColorDark,
            })}
            <div class="lib-meta">
              <div class="lib-title">${esc(pl.name)}</div>
              <div class="lib-sub">Playlist • ${pl.trackIds.length} ${pl.trackIds.length === 1 ? 'canción' : 'canciones'}</div>
            </div>
          </button>`
        )
        .join('')}
      <button class="lib-item" data-open-create-playlist="1" type="button">
        <div class="artwork" style="width:56px;height:56px;border-radius:6px;background:var(--elevated);color:var(--text-secondary)">${ICONS.plus}</div>
        <div class="lib-meta">
          <div class="lib-title">Crear nueva playlist</div>
          <div class="lib-sub">Organiza tus canciones descargadas</div>
        </div>
      </button>
    `;
  }

  return `
    <div class="library-top">
      <div class="library-header-row">
        <div class="avatar-group">
          <div class="avatar-circle">S</div>
          <h1 class="greeting" style="font-size:23px">Tu Biblioteca</h1>
        </div>
        <div class="header-actions">
          ${
            state.pcMusicAvailable
              ? '<button class="header-sync-btn" data-sync-pc="1" type="button" title="Sincronizar carpeta musica/">↻ PC</button>'
              : ''
          }
          <button class="icon-pill-btn" data-trigger-import="1" type="button" title="Importar">${ICONS.plus}</button>
          <button class="icon-pill-btn" data-open-create-playlist="1" type="button" title="Nueva playlist">♫</button>
        </div>
      </div>
      <div class="chips-row">
        ${filters
          .map(
            (f) => `<button class="chip ${state.libraryFilter === f.id ? 'active' : ''}" data-lib-filter="${f.id}" type="button">${f.label}</button>`
          )
          .join('')}
      </div>
    </div>
    <div class="sort-bar">
      <button class="sort-btn" data-cycle-sort="1" type="button">⇅ ${sortLabel}</button>
      <div class="sort-bar-right">
        ${renderOfflineBadge()}
        <span>${state.tracks.length} ${state.tracks.length === 1 ? 'canción' : 'canciones'}</span>
      </div>
    </div>
    <div style="padding-top:6px">${contentHtml}</div>
  `;
}

function renderCollectionDetail() {
  const target = state.collectionTarget;
  if (!target) return '';

  const pl = target.type === 'playlist' ? state.playlists.find((p) => p.id === target.id) : null;
  const tracks = getCollectionTracks(target);
  const title = pl?.name || target.title;
  const subtitle = pl?.description || target.subtitle || '';
  const accentColor = pl?.accentColor || target.accentColor || '#1DB954';
  const accentColorDark = pl?.accentColorDark || target.accentColorDark || '#0D4A23';
  const totalSec = tracks.reduce((s, t) => s + (t.duration || 0), 0);

  const cur = getCurrentTrack();
  const isPlayingHere =
    state.isPlaying && cur && state.contextTitle === title && tracks.some((t) => t.id === cur.id);

  const variant =
    target.type === 'liked'
      ? 'liked'
      : target.type === 'artist'
      ? 'artist'
      : 'playlist';

  return `
    <div class="collection-hero" style="background:linear-gradient(180deg, ${esc(accentColor)} 0%, ${esc(accentColorDark)} 58%, #121212 100%)">
      <div class="collection-top-bar">
        <button class="back-circle" data-close-collection="1" type="button" aria-label="Volver">${ICONS.back}</button>
        ${
          pl
            ? `<button class="back-circle" data-delete-playlist="${esc(pl.id)}" type="button" aria-label="Eliminar playlist">${ICONS.trash}</button>`
            : ''
        }
      </div>
      <div class="collection-cover-wrap">
        ${renderArtworkHtml({
          size: 188,
          radius: 10,
          uri: target.type === 'artist' ? tracks.find((t) => t.artworkDataUrl)?.artworkDataUrl : null,
          variant,
          monogram: title,
          accentColor,
          accentColorDark,
        })}
      </div>
      <h1 class="collection-title">${esc(title)}</h1>
      ${subtitle ? `<p class="collection-sub">${esc(subtitle)}</p>` : ''}
      <div class="collection-stats">
        ${tracks.length} ${tracks.length === 1 ? 'canción' : 'canciones'}${totalSec > 0 ? ` • ${formatTotalDuration(totalSec)}` : ''}
      </div>
      <div class="collection-actions">
        <button class="import-pill" style="background:rgba(255,255,255,0.12);color:#fff" data-trigger-import="1" type="button">${ICONS.plus} Importar</button>
        <div style="display:flex;align-items:center;gap:14px">
          <button class="row-icon-btn ${state.isShuffle ? 'liked' : ''}" data-toggle-shuffle="1" type="button">${ICONS.shuffle}</button>
          <button class="play-fab" data-play-collection="1" ${tracks.length === 0 ? 'disabled' : ''} type="button">
            ${isPlayingHere ? ICONS.pause : ICONS.play}
          </button>
        </div>
      </div>
    </div>
    <div>
      ${
        tracks.length
          ? tracks
              .map((t, i) =>
                renderTrackRowHtml(t, {
                  index: i,
                  context: title,
                  playlistId: pl ? pl.id : '',
                })
              )
              .join('')
          : `<div class="empty-state">No hay canciones aquí todavía.</div>`
      }
    </div>
  `;
}

function renderMiniPlayer() {
  const track = getCurrentTrack();
  if (!track) {
    miniPlayerMount.innerHTML = '';
    return;
  }
  const liked = isLiked(track.id);
  const dur = state.duration || track.duration || 0;
  const pct = dur > 0 ? Math.min(100, Math.max(0, (state.currentTime / dur) * 100)) : 0;

  miniPlayerMount.innerHTML = `
    <div class="mini-player" data-open-np="1" style="background:linear-gradient(90deg, ${esc(track.accentColorDark)} 0%, #202020 100%)">
      <div class="mini-player-inner">
        ${renderArtworkHtml({
          size: 42,
          radius: 5,
          uri: track.artworkDataUrl,
          accentColor: track.accentColor,
          accentColorDark: track.accentColorDark,
        })}
        <div class="mini-meta">
          <div class="mini-title">${esc(track.title)}</div>
          <div class="mini-artist">${esc(track.artist)}</div>
        </div>
        <button class="row-icon-btn ${liked ? 'liked' : ''}" data-toggle-like="${esc(track.id)}" type="button">
          ${liked ? ICONS.heartFilled : ICONS.heartOutline}
        </button>
        <button class="row-icon-btn" style="color:#fff" data-toggle-play="1" type="button">
          ${state.isPlaying ? ICONS.pause : ICONS.play}
        </button>
        <button class="row-icon-btn" style="color:#fff" data-next-track="1" type="button">
          ${ICONS.next}
        </button>
      </div>
      <div class="mini-progress-track">
        <div id="miniProgressFill" class="mini-progress-fill" style="width:${pct}%"></div>
      </div>
    </div>
  `;
}

function renderNowPlaying() {
  const track = getCurrentTrack();
  if (!track) {
    nowPlayingSheet.classList.remove('open');
    nowPlayingSheet.innerHTML = '';
    return;
  }

  nowPlayingSheet.style.background = `linear-gradient(180deg, ${track.accentColor} 0%, ${track.accentColorDark} 54%, #121212 96%)`;
  nowPlayingSheet.classList.toggle('open', state.isNowPlayingOpen);
  nowPlayingSheet.setAttribute('aria-hidden', state.isNowPlayingOpen ? 'false' : 'true');

  const liked = isLiked(track.id);
  const dur = state.duration || track.duration || 1;
  const sleepLabel =
    state.sleepOption === 'end_of_track'
      ? 'Fin'
      : state.sleepRemainingSec !== null
      ? formatTime(state.sleepRemainingSec)
      : '';

  nowPlayingSheet.innerHTML = `
    <div class="np-header">
      <button class="row-icon-btn" style="color:#fff" data-close-np="1" type="button">${ICONS.chevDown}</button>
      <div class="np-header-center">
        <div class="np-eyebrow">REPRODUCIENDO DESDE</div>
        <div class="np-context">${esc(state.contextTitle)}</div>
      </div>
      <button class="row-icon-btn" style="color:#fff" data-track-menu="${esc(track.id)}" type="button">${ICONS.dots}</button>
    </div>

    <div class="np-art-stage">
      <div class="np-art-frame ${state.isPlaying ? 'playing' : ''}">
        ${renderArtworkHtml({
          size: 0,
          radius: 12,
          uri: track.artworkDataUrl,
          accentColor: track.accentColor,
          accentColorDark: track.accentColorDark,
        })}
      </div>
    </div>

    <div>
      <div class="np-info-row">
        <div class="np-info-text">
          <div class="np-title">${esc(track.title)}</div>
          <div class="np-artist">${esc(track.artist)}</div>
        </div>
        <button class="row-icon-btn ${liked ? 'liked' : ''}" style="color:${liked ? 'var(--primary)' : '#fff'}" data-toggle-like="${esc(track.id)}" type="button">
          ${liked ? ICONS.heartFilled : ICONS.heartOutline}
        </button>
      </div>

      <div class="scrubber-wrap">
        <input id="npScrubber" class="scrubber" type="range" min="0" max="${dur}" step="0.5" value="${Math.min(state.currentTime, dur)}" />
        <div class="time-row">
          <span id="npTimeCur">${formatTime(state.currentTime)}</span>
          <span id="npTimeDur">${formatTime(state.duration || track.duration)}</span>
        </div>
      </div>

      <div class="np-controls">
        <button class="np-side-btn ${state.isShuffle ? 'active' : ''}" data-toggle-shuffle="1" type="button">
          ${ICONS.shuffle}
          ${state.isShuffle ? '<span class="active-dot"></span>' : ''}
        </button>
        <button class="row-icon-btn" style="color:#fff" data-prev-track="1" type="button">${ICONS.prev}</button>
        <button class="np-play-btn" data-toggle-play="1" type="button">${state.isPlaying ? ICONS.pause : ICONS.play}</button>
        <button class="row-icon-btn" style="color:#fff" data-next-track="1" type="button">${ICONS.next}</button>
        <button class="np-side-btn ${state.repeatMode !== 'off' ? 'active' : ''}" data-cycle-repeat="1" type="button">
          ${ICONS.repeat}
          ${state.repeatMode === 'one' ? '<span class="repeat-one-tag">1</span>' : ''}
          ${state.repeatMode !== 'off' ? '<span class="active-dot"></span>' : ''}
        </button>
      </div>

      <div class="np-utility">
        <button class="speed-pill ${state.playbackSpeed !== 1 ? 'active' : ''}" data-cycle-speed="1" type="button">${state.playbackSpeed}x</button>
        <button class="util-btn ${sleepLabel ? 'active' : ''}" data-open-sleep="1" type="button">${ICONS.moon}${sleepLabel ? `<span>${sleepLabel}</span>` : ''}</button>
        <button class="util-btn" data-open-add-playlist="${esc(track.id)}" type="button">${ICONS.plusCircle}</button>
        <button class="util-btn" data-open-queue="1" type="button">${ICONS.queue}</button>
      </div>
    </div>
  `;

  const scrubber = document.getElementById('npScrubber');
  if (scrubber) {
    scrubber.addEventListener('pointerdown', () => {
      state.isScrubbing = true;
    });
    scrubber.addEventListener('input', () => {
      state.isScrubbing = true;
      const val = Number(scrubber.value);
      const curEl = document.getElementById('npTimeCur');
      if (curEl) curEl.textContent = formatTime(val);
    });
    scrubber.addEventListener('change', () => {
      const val = Number(scrubber.value);
      state.isScrubbing = false;
      seekTo(val);
    });
  }
}

function renderMainView() {
  const prevScroll = mainScroll.scrollTop;
  if (state.collectionTarget) {
    mainScroll.innerHTML = renderCollectionDetail();
  } else if (state.activeTab === 'home') {
    mainScroll.innerHTML = renderHome();
  } else if (state.activeTab === 'search') {
    mainScroll.innerHTML = renderSearch();
    const input = document.getElementById('searchInput');
    if (input) {
      input.addEventListener('input', (e) => {
        state.searchQuery = e.target.value;
        renderMainView();
        const refocused = document.getElementById('searchInput');
        if (refocused) {
          refocused.focus();
          refocused.setSelectionRange(refocused.value.length, refocused.value.length);
        }
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') addRecentSearch(state.searchQuery);
      });
    }
    const clearBtn = document.getElementById('clearSearchBtn');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        state.searchQuery = '';
        renderMainView();
      });
    }
  } else {
    mainScroll.innerHTML = renderLibrary();
  }

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === state.activeTab);
  });

  if (state.activeTab === 'search' && state.searchQuery) {
    mainScroll.scrollTop = prevScroll;
  }
}

function renderAll() {
  renderMainView();
  renderMiniPlayer();
  renderNowPlaying();
}

// --- Modals ---
function closeModal() {
  modalBackdrop.className = 'modal-backdrop';
  modalBackdrop.innerHTML = '';
}

function openTrackMenuModal(trackId, playlistId = '') {
  const track = state.tracks.find((t) => t.id === trackId);
  if (!track) return;
  const liked = isLiked(track.id);

  modalBackdrop.className = 'modal-backdrop open';
  modalBackdrop.innerHTML = `
    <div class="sheet">
      <div class="sheet-handle"></div>
      <div style="display:flex;align-items:center;gap:12px;padding:4px 18px 14px;border-bottom:1px solid var(--border)">
        ${renderArtworkHtml({
          size: 48,
          radius: 6,
          uri: track.artworkDataUrl,
          accentColor: track.accentColor,
          accentColorDark: track.accentColorDark,
        })}
        <div style="min-width:0;flex:1">
          <div class="track-title">${esc(track.title)}</div>
          <div class="track-sub">${esc(track.artist)} • ${getAudioExtension(track.filename)}</div>
        </div>
      </div>
      <div class="sheet-scroll">
        <button class="sheet-action" data-modal-like="${esc(track.id)}" type="button">
          <span style="color:${liked ? 'var(--primary)' : '#fff'}">${liked ? ICONS.heartFilled : ICONS.heartOutline}</span>
          <span>${liked ? 'Quitar de Tus Me Gusta' : 'Añadir a Tus Me Gusta'}</span>
        </button>
        <button class="sheet-action" data-modal-play-next="${esc(track.id)}" type="button">
          <span>⏭</span><span>Reproducir a continuación</span>
        </button>
        <button class="sheet-action" data-modal-add-queue="${esc(track.id)}" type="button">
          <span>${ICONS.queue}</span><span>Añadir a la cola</span>
        </button>
        <button class="sheet-action" data-modal-add-pl="${esc(track.id)}" type="button">
          <span>${ICONS.plusCircle}</span><span>Añadir a una playlist</span>
        </button>
        ${
          playlistId
            ? `<button class="sheet-action danger" data-modal-rem-pl="${esc(playlistId)}" data-track="${esc(track.id)}" type="button">
                <span>✕</span><span>Quitar de esta playlist</span>
              </button>`
            : ''
        }
        <button class="sheet-action danger" data-modal-del-track="${esc(track.id)}" type="button">
          <span>${ICONS.trash}</span><span>Eliminar del iPhone</span>
        </button>
      </div>
    </div>
  `;
}

function openCreatePlaylistModal(initialTrackId = null) {
  let selectedIdx = 1;
  modalBackdrop.className = 'modal-backdrop open center';
  modalBackdrop.innerHTML = `
    <div class="dialog">
      <h3>Nueva playlist</h3>
      <input id="plNameInput" class="field-input" type="text" placeholder="Nombre de tu playlist" maxlength="60" />
      <input id="plDescInput" class="field-input" type="text" placeholder="Descripción opcional" maxlength="120" />
      <div class="swatches">
        ${ACCENT_PALETTES.slice(0, 7)
          .map(
            (p, idx) =>
              `<button class="swatch ${idx === selectedIdx ? 'selected' : ''}" data-swatch="${idx}" style="background:linear-gradient(135deg,${p[0]},${p[1]})" type="button"></button>`
          )
          .join('')}
      </div>
      <div class="dialog-actions">
        <button class="btn-ghost" data-close-modal="1" type="button">Cancelar</button>
        <button id="confirmCreatePl" class="btn-confirm" type="button">Crear</button>
      </div>
    </div>
  `;

  modalBackdrop.querySelectorAll('[data-swatch]').forEach((el) => {
    el.addEventListener('click', () => {
      selectedIdx = Number(el.dataset.swatch);
      modalBackdrop.querySelectorAll('[data-swatch]').forEach((s) =>
        s.classList.toggle('selected', Number(s.dataset.swatch) === selectedIdx)
      );
    });
  });

  document.getElementById('confirmCreatePl').addEventListener('click', () => {
    const name = document.getElementById('plNameInput').value.trim();
    const desc = document.getElementById('plDescInput').value.trim();
    if (!name) return;
    createPlaylist(name, desc, ACCENT_PALETTES[selectedIdx], initialTrackId);
    closeModal();
  });

  setTimeout(() => document.getElementById('plNameInput')?.focus(), 50);
}

function openAddToPlaylistModal(trackId) {
  modalBackdrop.className = 'modal-backdrop open';
  modalBackdrop.innerHTML = `
    <div class="sheet">
      <div class="sheet-handle"></div>
      <div class="sheet-header">
        <span class="sheet-title">Añadir a playlist</span>
        <button data-close-modal="1" type="button" style="font-size:20px;color:var(--text-secondary)">✕</button>
      </div>
      <div style="padding:12px 16px;text-align:center">
        <button class="import-pill" style="background:#fff;color:#000" data-new-pl-with-track="${esc(trackId)}" type="button">${ICONS.plus} Nueva playlist</button>
      </div>
      <div class="sheet-scroll">
        ${
          state.playlists.length
            ? state.playlists
                .map((pl) => {
                  const has = pl.trackIds.includes(trackId);
                  return `<button class="lib-item" data-toggle-pl-track="${esc(pl.id)}" data-track="${esc(trackId)}" type="button">
                    ${renderArtworkHtml({ size: 44, radius: 6, accentColor: pl.accentColor, accentColorDark: pl.accentColorDark })}
                    <div class="lib-meta">
                      <div class="lib-title">${esc(pl.name)}</div>
                      <div class="lib-sub">${pl.trackIds.length} canciones</div>
                    </div>
                    <span style="font-size:20px;color:${has ? 'var(--primary)' : 'var(--text-muted)'}">${has ? '✓' : '○'}</span>
                  </button>`;
                })
                .join('')
            : '<div class="empty-state">Aún no tienes playlists.</div>'
        }
      </div>
    </div>
  `;
}

function openSleepTimerModal() {
  const options = [
    { val: 'off', label: 'Desactivado' },
    { val: 15, label: '15 minutos' },
    { val: 30, label: '30 minutos' },
    { val: 45, label: '45 minutos' },
    { val: 60, label: '60 minutos' },
    { val: 'end_of_track', label: 'Al terminar esta canción' },
  ];
  modalBackdrop.className = 'modal-backdrop open';
  modalBackdrop.innerHTML = `
    <div class="sheet">
      <div class="sheet-handle"></div>
      <div class="sheet-header">
        <span class="sheet-title">Temporizador de apagado</span>
        <button data-close-modal="1" type="button" style="font-size:20px;color:var(--text-secondary)">✕</button>
      </div>
      <div class="sheet-scroll">
        ${options
          .map((o) => {
            const sel = String(state.sleepOption) === String(o.val);
            return `<button class="sheet-action" style="justify-content:space-between;color:${sel ? 'var(--primary)' : '#fff'}" data-set-sleep="${esc(o.val)}" type="button">
              <span>${o.label}</span><span>${sel ? '✓' : ''}</span>
            </button>`;
          })
          .join('')}
      </div>
    </div>
  `;
}

function openQueueModal() {
  const cur = getCurrentTrack();
  const upNext =
    state.currentIndex >= 0
      ? state.queue.slice(state.currentIndex + 1).map((t, i) => ({
          track: state.tracks.find((x) => x.id === t.id) || t,
          qIdx: state.currentIndex + 1 + i,
        }))
      : [];

  modalBackdrop.className = 'modal-backdrop open';
  modalBackdrop.innerHTML = `
    <div class="sheet">
      <div class="sheet-handle"></div>
      <div class="sheet-header">
        <span class="sheet-title">Cola de reproducción</span>
        <button data-close-modal="1" type="button" style="font-size:20px;color:var(--text-secondary)">✕</button>
      </div>
      <div class="sheet-scroll">
        ${
          cur
            ? `<div style="padding:12px 16px 6px;font-size:12px;font-weight:700;color:var(--text-secondary);text-transform:uppercase">Reproduciendo ahora</div>
               <div class="track-row">
                 ${renderArtworkHtml({ size: 44, radius: 5, uri: cur.artworkDataUrl, accentColor: cur.accentColor, accentColorDark: cur.accentColorDark })}
                 <div class="track-meta">
                   <div class="track-title active">${esc(cur.title)}</div>
                   <div class="track-sub">${esc(cur.artist)}</div>
                 </div>
               </div>`
            : ''
        }
        <div style="display:flex;justify-content:space-between;align-items:center;padding:14px 16px 6px">
          <span style="font-size:12px;font-weight:700;color:var(--text-secondary);text-transform:uppercase">A continuación (${upNext.length})</span>
          ${upNext.length ? '<button class="section-link" data-clear-upnext="1" type="button">Limpiar</button>' : ''}
        </div>
        ${
          upNext.length
            ? upNext
                .map(
                  ({ track, qIdx }) => `<div class="track-row" data-jump-queue="${qIdx}">
                    ${renderArtworkHtml({ size: 42, radius: 5, uri: track.artworkDataUrl, accentColor: track.accentColor, accentColorDark: track.accentColorDark })}
                    <div class="track-meta">
                      <div class="track-title">${esc(track.title)}</div>
                      <div class="track-sub">${esc(track.artist)}</div>
                    </div>
                    <button class="row-icon-btn" data-remove-queue="${qIdx}" type="button">✕</button>
                  </div>`
                )
                .join('')
            : '<div class="empty-state">No hay más canciones en la cola.</div>'
        }
      </div>
    </div>
  `;
}

// --- Delegated Event Handling ---
fileInput.addEventListener('change', (e) => {
  handleImportFiles(e.target.files);
});

document.addEventListener('click', (e) => {
  const target = e.target.closest('button, [data-play-track], [data-open-np], [data-jump-queue]');
  if (!target) {
    if (e.target === modalBackdrop) closeModal();
    return;
  }

  // Bottom tabs
  if (target.dataset.tab) {
    state.activeTab = target.dataset.tab;
    state.collectionTarget = null;
    mainScroll.scrollTop = 0;
    renderMainView();
    return;
  }

  if (target.dataset.retryBoot) {
    init();
    return;
  }

  if (target.dataset.triggerImport) {
    fileInput.click();
    return;
  }

  if (target.dataset.syncPc) {
    syncFromPc();
    return;
  }

  if (target.dataset.toggleLike) {
    e.stopPropagation();
    toggleLike(target.dataset.toggleLike);
    return;
  }

  if (target.dataset.trackMenu) {
    e.stopPropagation();
    openTrackMenuModal(target.dataset.trackMenu, target.dataset.playlistId || '');
    return;
  }

  if (target.dataset.openCollection) {
    state.collectionTarget = JSON.parse(target.dataset.openCollection);
    mainScroll.scrollTop = 0;
    renderMainView();
    return;
  }

  if (target.dataset.closeCollection) {
    state.collectionTarget = null;
    mainScroll.scrollTop = 0;
    renderMainView();
    return;
  }

  if (target.dataset.openCreatePlaylist) {
    openCreatePlaylistModal(null);
    return;
  }

  if (target.dataset.deletePlaylist) {
    if (confirm('¿Eliminar esta playlist? Tus canciones seguirán en el iPhone.')) {
      deletePlaylist(target.dataset.deletePlaylist);
    }
    return;
  }

  if (target.dataset.libFilter) {
    state.libraryFilter = target.dataset.libFilter;
    renderMainView();
    return;
  }

  if (target.dataset.cycleSort) {
    state.librarySort =
      state.librarySort === 'recent' ? 'alpha' : state.librarySort === 'alpha' ? 'duration' : 'recent';
    renderMainView();
    return;
  }

  if (target.dataset.shuffleAll) {
    playCollection(state.tracks, 0, true, 'Todas las canciones');
    return;
  }

  if (target.dataset.playCollection && state.collectionTarget) {
    const list = getCollectionTracks(state.collectionTarget);
    const title =
      (state.collectionTarget.type === 'playlist'
        ? state.playlists.find((p) => p.id === state.collectionTarget.id)?.name
        : null) || state.collectionTarget.title;
    const cur = getCurrentTrack();
    if (state.isPlaying && cur && state.contextTitle === title && list.some((t) => t.id === cur.id)) {
      togglePlayPause(false);
    } else {
      playCollection(list, 0, state.isShuffle, title);
    }
    return;
  }

  if (target.dataset.togglePlay) {
    e.stopPropagation();
    togglePlayPause();
    return;
  }

  if (target.dataset.nextTrack) {
    e.stopPropagation();
    nextTrack(false);
    return;
  }

  if (target.dataset.prevTrack) {
    e.stopPropagation();
    previousTrack();
    return;
  }

  if (target.dataset.toggleShuffle) {
    toggleShuffle();
    renderMainView();
    return;
  }

  if (target.dataset.cycleRepeat) {
    cycleRepeat();
    return;
  }

  if (target.dataset.cycleSpeed) {
    cycleSpeed();
    return;
  }

  if (target.dataset.openNp) {
    state.isNowPlayingOpen = true;
    renderNowPlaying();
    return;
  }

  if (target.dataset.closeNp) {
    state.isNowPlayingOpen = false;
    renderNowPlaying();
    return;
  }

  if (target.dataset.openSleep) {
    openSleepTimerModal();
    return;
  }

  if (target.dataset.openQueue) {
    openQueueModal();
    return;
  }

  if (target.dataset.openAddPlaylist) {
    openAddToPlaylistModal(target.dataset.openAddPlaylist);
    return;
  }

  // Modal actions
  if (target.dataset.closeModal) {
    closeModal();
    return;
  }

  if (target.dataset.modalLike) {
    toggleLike(target.dataset.modalLike);
    closeModal();
    return;
  }

  if (target.dataset.modalPlayNext) {
    const tr = state.tracks.find((t) => t.id === target.dataset.modalPlayNext);
    if (tr) {
      if (state.queue.length === 0 || state.currentIndex < 0) {
        playTrack(tr, [tr], 'Cola');
      } else {
        state.queue.splice(state.currentIndex + 1, 0, tr);
        showToast('Se reproducirá a continuación');
      }
    }
    closeModal();
    return;
  }

  if (target.dataset.modalAddQueue) {
    const tr = state.tracks.find((t) => t.id === target.dataset.modalAddQueue);
    if (tr) {
      if (state.queue.length === 0 || state.currentIndex < 0) {
        playTrack(tr, [tr], 'Cola');
      } else {
        state.queue.push(tr);
        showToast('Añadida a la cola');
      }
    }
    closeModal();
    return;
  }

  if (target.dataset.modalAddPl) {
    openAddToPlaylistModal(target.dataset.modalAddPl);
    return;
  }

  if (target.dataset.modalRemPl) {
    toggleTrackInPlaylist(target.dataset.modalRemPl, target.dataset.track);
    closeModal();
    return;
  }

  if (target.dataset.modalDelTrack) {
    if (confirm('¿Eliminar esta canción del almacenamiento de Sonora?')) {
      handleDeleteTrack(target.dataset.modalDelTrack);
    }
    closeModal();
    return;
  }

  if (target.dataset.newPlWithTrack) {
    openCreatePlaylistModal(target.dataset.newPlWithTrack);
    return;
  }

  if (target.dataset.togglePlTrack) {
    toggleTrackInPlaylist(target.dataset.togglePlTrack, target.dataset.track);
    openAddToPlaylistModal(target.dataset.track);
    return;
  }

  if (target.dataset.setSleep) {
    const raw = target.dataset.setSleep;
    const parsed = raw === 'off' || raw === 'end_of_track' ? raw : Number(raw);
    setSleepTimer(parsed);
    closeModal();
    return;
  }

  if (target.dataset.clearUpnext) {
    if (state.currentIndex >= 0) {
      state.queue = state.queue.slice(0, state.currentIndex + 1);
    }
    openQueueModal();
    return;
  }

  if (target.dataset.removeQueue !== undefined) {
    e.stopPropagation();
    const idx = Number(target.dataset.removeQueue);
    if (idx > state.currentIndex && idx < state.queue.length) {
      state.queue.splice(idx, 1);
      openQueueModal();
    }
    return;
  }

  if (target.dataset.jumpQueue !== undefined) {
    const idx = Number(target.dataset.jumpQueue);
    if (idx >= 0 && idx < state.queue.length) {
      state.currentIndex = idx;
      loadAndPlayTrack(state.queue[idx]);
      closeModal();
    }
    return;
  }

  if (target.dataset.playTrack) {
    const id = target.dataset.playTrack;
    const ctx = target.dataset.context || 'Todas las canciones';
    const track = state.tracks.find((t) => t.id === id);
    if (!track) return;

    let list = state.tracks;
    if (state.collectionTarget) {
      list = getCollectionTracks(state.collectionTarget);
    } else if (ctx === 'Escuchado recientemente') {
      const map = getTrackMap();
      list = state.recentIds.map((rid) => map.get(rid)).filter(Boolean);
    }
    playTrack(track, list, ctx);
  }
});

// --- Boot ---
async function init() {
  bindMediaSessionHandlers();
  try {
    const [tracks, likedIds, playlists, recentIds, recentSearches] = await Promise.all([
      getAllTracksMeta(),
      getMeta('likedIds', []),
      getMeta('playlists', []),
      getMeta('recentIds', []),
      getMeta('recentSearches', []),
    ]);
    state.tracks = tracks;
    state.likedIds = likedIds;
    state.playlists = playlists;
    state.recentIds = recentIds;
    state.recentSearches = recentSearches;
    window.__sonoraBooted = true;
    renderAll();
    requestPersistentStorage();
    setupOfflineSupport();
    checkPcMusic();
  } catch (err) {
    window.__sonoraBooted = true;
    const msg = err && err.message ? err.message : 'No se pudo leer el almacenamiento local del dispositivo.';
    mainScroll.innerHTML = `
      <div class="boot-error-card">
        <div class="hero-badge">!</div>
        <h2 class="hero-title">No se pudo abrir tu biblioteca</h2>
        <p class="hero-sub">${esc(msg)}</p>
        <button class="btn-primary-full" data-retry-boot="1" type="button">Reintentar</button>
      </div>
    `;
  }
}

init();
