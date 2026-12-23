import {
  OfflineSyncQueue,
  resolveProgressConflict,
  toEpochMs
} from './offline-queue.js';

export const SUPABASE_CONFIG = {
  url: 'https://ycokzejqpenvlamvzhrm.supabase.co',
  publishableKey: 'sb_publishable_YzLKM2MCjKhqrc91vgmsFA_8RZlzyOZ'
};

export const DEFAULT_GOOGLE_CLIENT_ID =
  '22283534025-av56s1jjavk740hd5n4i7r10jkjajd1f.apps.googleusercontent.com';

export const DEFAULT_GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.appdata',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile'
].join(' ');

const DRIVE_SYNC_FILENAME = 'audiobook-player-sync-v1.json';
const SESSION_STORAGE_KEY = 'audiobook_player_supabase_session_v1';
const GOOGLE_TOKEN_STORAGE_KEY = 'audiobook_player_google_token_v1';
const GOOGLE_CLIENT_ID_STORAGE_KEY = 'audiobook_player_google_client_id_v1';
const DEVICE_ID_STORAGE_KEY = 'audiobook_player_device_id_v1';
const BROADCAST_CHANNEL_NAME = 'audiobook-player-sync-channel';

function deriveDisplayNameFromEmail(email = '') {
  const local = String(email || '').split('@')[0] || '';
  const cleaned = local.replace(/[._-]+/g, ' ').trim();
  if (!cleaned) return 'Listener';
  return cleaned.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

async function computeGravatarUrl(email = '') {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean || !globalThis.crypto?.subtle || typeof TextEncoder === 'undefined') {
    return '';
  }
  try {
    const bytes = new TextEncoder().encode(clean);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    const hex = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    return `https://www.gravatar.com/avatar/${hex}?s=128&d=404`;
  } catch {
    return '';
  }
}

function parseAuthErrorMessage(payload, fallback = 'Authentication failed.') {
  if (!payload) return fallback;
  if (typeof payload === 'string') {
    try {
      const parsed = JSON.parse(payload);
      return parsed.msg || parsed.error_description || parsed.message || parsed.error || fallback;
    } catch {
      return payload || fallback;
    }
  }
  return (
    payload.msg ||
    payload.error_description ||
    payload.message ||
    payload.error ||
    fallback
  );
}

function generateId(prefix = 'dev') {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function extractAndroidModelFromUserAgent(ua = '', navigatorObj = null) {
  const uaDataModel = String(navigatorObj?.userAgentData?.model || '').trim();
  if (uaDataModel && uaDataModel.length > 1 && !/^(k|android|linux|mobile|wv)$/i.test(uaDataModel)) {
    return uaDataModel;
  }
  const match = String(ua || '').match(/Android[^;)]*;\s*([^;)]+)/i);
  if (!match?.[1]) return '';
  const cleaned = match[1]
    .replace(/\s+Build\/.*$/i, '')
    .replace(/\s+MIUI\/.*$/i, '')
    .trim();
  if (
    !cleaned ||
    cleaned.length <= 1 ||
    /^(k|wv|mobile|android|linux|[a-z]{2}(?:-[a-z]{2})?)$/i.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

export function detectDeviceName(navigatorObj, windowObj = null) {
  try {
    const nativeName = windowObj?.AudiobookOAuthNative?.getDeviceName?.();
    if (typeof nativeName === 'string' && nativeName.trim()) {
      return nativeName.trim();
    }
  } catch {
    // Fall through to User-Agent detection
  }
  const ua = navigatorObj?.userAgent || '';
  if (/Android/i.test(ua)) {
    const model = extractAndroidModelFromUserAgent(ua, navigatorObj);
    return model ? `Android (${model})` : 'Android Phone';
  }
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS Device';
  if (/Windows/i.test(ua)) return 'Windows PC';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'Mac';
  if (/Linux/i.test(ua)) return 'Linux PC';
  return 'Web Player';
}

function detectPlatform(navigatorObj) {
  const ua = navigatorObj?.userAgent || '';
  if (/Android/i.test(ua)) return 'android';
  if (/Windows/i.test(ua)) return 'windows';
  return 'web';
}

/**
 * Processes an incoming cross-device playback event against the local player state.
 * When another device on the same account emits PLAYBACK_STARTED, instructs the local
 * player to pause immediately and sync its book/chapter/position to the remote device.
 *
 * @param {object} localState
 * @param {object} remoteEvent
 * @returns {object}
 */
export function handleRemoteEvent(localState = {}, remoteEvent = null) {
  const fallback = {
    shouldPauseLocal: false,
    updatedBookKey: localState?.bookKey ?? null,
    updatedChapterIndex: localState?.chapterIndex ?? 0,
    updatedPositionSec: localState?.positionSec ?? 0,
    activeDeviceName: localState?.deviceName ?? null
  };

  if (!remoteEvent || typeof remoteEvent !== 'object') {
    return fallback;
  }

  // Ignore events originating from this same device
  if (remoteEvent.deviceId && localState?.deviceId && remoteEvent.deviceId === localState.deviceId) {
    return fallback;
  }

  const eventType = remoteEvent.event || remoteEvent.type || '';
  const updatedBookKey = remoteEvent.bookKey ?? localState?.bookKey ?? null;
  const updatedChapterIndex =
    remoteEvent.chapterIndex !== undefined
      ? Number(remoteEvent.chapterIndex)
      : (localState?.chapterIndex ?? 0);
  const updatedPositionSec =
    remoteEvent.positionSec !== undefined
      ? Number(remoteEvent.positionSec)
      : (localState?.positionSec ?? 0);
  const activeDeviceName = remoteEvent.deviceName ?? null;

  if (eventType === 'PLAYBACK_STARTED') {
    return {
      shouldPauseLocal: true,
      updatedBookKey,
      updatedChapterIndex,
      updatedPositionSec,
      activeDeviceName
    };
  }

  if (eventType === 'PLAYBACK_PAUSED' || eventType === 'POSITION_SYNC') {
    const localTs = toEpochMs(localState?.clientUpdatedAt);
    const remoteTs = toEpochMs(remoteEvent.clientUpdatedAt);
    const shouldApplyRemotePos =
      remoteTs === 0 || localTs === 0 || remoteTs >= localTs;

    return {
      shouldPauseLocal: false,
      updatedBookKey: shouldApplyRemotePos ? updatedBookKey : (localState?.bookKey ?? null),
      updatedChapterIndex: shouldApplyRemotePos
        ? updatedChapterIndex
        : (localState?.chapterIndex ?? 0),
      updatedPositionSec: shouldApplyRemotePos
        ? updatedPositionSec
        : (localState?.positionSec ?? 0),
      activeDeviceName
    };
  }

  return {
    ...fallback,
    activeDeviceName
  };
}

function buildDriveStreamUrl(fileId) {
  const clean = String(fileId || '').trim();
  return clean ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(clean)}?alt=media` : '';
}

const MAX_CLOUD_DATA_COVER_LEN = 32 * 1024;

function sanitizeCoverUrlForCloud(rawCoverUrl) {
  const clean = String(rawCoverUrl || '').trim();
  if (!clean || clean.startsWith('blob:')) return '';
  if (clean.startsWith('data:image/') && clean.length > MAX_CLOUD_DATA_COVER_LEN) {
    return '';
  }
  return clean;
}

function sanitizeMediaEntry(entry, index = 0) {
  if (!entry || typeof entry !== 'object') return null;
  const driveFileId = String(entry.driveFileId || entry.drive_file_id || '').trim();
  const rawStreamUrl = String(entry.driveStreamUrl || entry.drive_stream_url || '').trim();
  const driveStreamUrl = rawStreamUrl || (driveFileId ? buildDriveStreamUrl(driveFileId) : '');
  const audioUrl = String(entry.audioUrl || entry.audio_url || '').trim();
  const episodeId = String(entry.episodeId || entry.episode_id || '').trim();
  const publishedAt = String(entry.publishedAt || entry.published_at || '').trim();
  const durationNum = Number(entry.durationSec ?? entry.duration_sec ?? entry.duration);
  const hasPositiveDuration = Number.isFinite(durationNum) && durationNum > 0;
  const hasExplicitZeroDuration = entry.duration !== undefined && durationNum === 0;
  const mimeType = String(entry.mimeType || entry.mime_type || '').trim();
  const clean = {
    index: Number.isFinite(Number(entry.index)) ? Number(entry.index) : index,
    title: entry.title || entry.name || `Chapter ${index + 1}`,
    ...(entry.fileName ? { fileName: entry.fileName } : {}),
    ...(entry.name ? { name: entry.name } : {}),
    startSec: Number.isFinite(Number(entry.startSec)) ? Number(entry.startSec) : 0,
    ...(hasPositiveDuration ? { durationSec: durationNum, duration: durationNum } : {}),
    ...(!hasPositiveDuration && hasExplicitZeroDuration ? { duration: 0 } : {}),
    ...(Number.isFinite(Number(entry.sizeBytes ?? entry.size)) && Number(entry.sizeBytes ?? entry.size) > 0
      ? { sizeBytes: Number(entry.sizeBytes ?? entry.size) }
      : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(driveFileId ? { driveFileId } : {}),
    ...(driveStreamUrl ? { driveStreamUrl } : {}),
    ...(episodeId ? { episodeId } : {}),
    ...(audioUrl ? { audioUrl } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(typeof entry.description === 'string' && entry.description ? { description: entry.description } : {}),
    ...(entry.offlineCached !== undefined ? { offlineCached: Boolean(entry.offlineCached) } : {})
  };
  return clean;
}

function maxEpisodeProgressUpdatedAtMs(episodeProgress) {
  if (!episodeProgress || typeof episodeProgress !== 'object' || Array.isArray(episodeProgress)) {
    return 0;
  }
  let maxMs = 0;
  for (const entry of Object.values(episodeProgress)) {
    if (!entry || typeof entry !== 'object') continue;
    const ts = toEpochMs(entry.updatedAt);
    if (ts > maxMs) maxMs = ts;
  }
  return maxMs;
}

export function mergeEpisodeProgressMaps(existingMap = {}, incomingMap = {}, progressResetAt = 0) {
  const a = existingMap && typeof existingMap === 'object' && !Array.isArray(existingMap) ? existingMap : {};
  const b = incomingMap && typeof incomingMap === 'object' && !Array.isArray(incomingMap) ? incomingMap : {};
  const effectiveResetAt = toEpochMs(progressResetAt);
  const isAfterReset = (entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (effectiveResetAt <= 0) return true;
    return toEpochMs(entry.updatedAt) > effectiveResetAt;
  };
  const merged = {};
  for (const epId of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const first = isAfterReset(a[epId]) ? a[epId] : null;
    const second = isAfterReset(b[epId]) ? b[epId] : null;
    if (!first && !second) continue;
    if (!first) {
      merged[epId] = { ...second };
      continue;
    }
    if (!second) {
      merged[epId] = { ...first };
      continue;
    }
    const firstTs = toEpochMs(first.updatedAt);
    const secondTs = toEpochMs(second.updatedAt);
    const winner =
      secondTs > firstTs
        ? second
        : firstTs > secondTs
          ? first
          : Number(second.positionSec || 0) >= Number(first.positionSec || 0)
            ? second
            : first;
    merged[epId] = {
      ...winner,
      completed: Boolean(first.completed || second.completed || winner.completed)
    };
  }
  return merged;
}

function sanitizeMediaList(list) {
  if (!Array.isArray(list)) return [];
  return list.map((entry, idx) => sanitizeMediaEntry(entry, idx)).filter(Boolean);
}

export function normalizeCloudBook(rawBook, fallbackDevice = {}) {
  if (!rawBook || typeof rawBook !== 'object') return null;
  const bookKey = String(rawBook.bookKey || rawBook.book_key || rawBook.id || '').trim();
  if (!bookKey) return null;

  const meta = rawBook.metadata_json && typeof rawBook.metadata_json === 'object' ? rawBook.metadata_json : {};
  const driveFileId = String(rawBook.driveFileId || rawBook.drive_file_id || '').trim();
  const driveFolderId = String(
    rawBook.driveFolderId || rawBook.drive_folder_id || meta.driveFolderId || ''
  ).trim();
  const coverDriveFileId = String(rawBook.coverDriveFileId || meta.coverDriveFileId || '').trim();
  const coverUrl = sanitizeCoverUrlForCloud(rawBook.coverUrl || rawBook.cover_url || '');

  const rawChapters = rawBook.chapters_json ?? rawBook.chapters ?? meta.chapters;
  const chapters = sanitizeMediaList(rawChapters);

  const rawTracks = rawBook.tracks ?? meta.tracks;
  const tracks = sanitizeMediaList(rawTracks);

  const rawSeriesOrder = rawBook.seriesOrder ?? meta.seriesOrder;
  const seriesOrder =
    rawSeriesOrder != null && rawSeriesOrder !== '' && Number.isFinite(Number(rawSeriesOrder))
      ? Number(rawSeriesOrder)
      : null;

  const driveStreamUrl =
    String(rawBook.driveStreamUrl || '').trim() ||
    (driveFileId ? buildDriveStreamUrl(driveFileId) : '') ||
    (tracks.find((t) => t.driveStreamUrl)?.driveStreamUrl || '') ||
    (chapters.find((c) => c.driveStreamUrl)?.driveStreamUrl || '');

  const rawSources = [
    ...(Array.isArray(rawBook.sources) ? rawBook.sources : []),
    ...(Array.isArray(meta.sources) ? meta.sources : []),
    ...(rawBook.source ? [rawBook.source] : []),
    ...(meta.source ? [meta.source] : [])
  ].filter(Boolean);
  const isPodcast = Boolean(
    rawBook.isPodcast ||
      meta.isPodcast ||
      rawBook.mediaType === 'podcast' ||
      meta.mediaType === 'podcast' ||
      rawSources.includes('podcast') ||
      bookKey.startsWith('podcast:')
  );
  const mediaType = isPodcast ? 'podcast' : (rawBook.mediaType || meta.mediaType || 'audiobook');
  const feedUrl = String(rawBook.feedUrl || meta.feedUrl || '').trim();
  const lastFeedRefreshAt = String(rawBook.lastFeedRefreshAt || meta.lastFeedRefreshAt || '').trim();
  const rawTotalListeningSec = Number(
    rawBook.totalListeningSec ??
      rawBook.total_listening_sec ??
      meta.totalListeningSec ??
      meta.total_listening_sec ??
      0
  );
  const totalListeningSec =
    Number.isFinite(rawTotalListeningSec) && rawTotalListeningSec > 0 ? rawTotalListeningSec : 0;
  const progressResetAt = Math.max(
    toEpochMs(rawBook.progressResetAt ?? rawBook.progress_reset_at ?? 0),
    toEpochMs(meta.progressResetAt ?? meta.progress_reset_at ?? 0)
  );
  const rawEpProgress = rawBook.episodeProgress || meta.episodeProgress;
  const episodeProgress = mergeEpisodeProgressMaps(rawEpProgress, {}, progressResetAt);
  const lastPlayedAt = rawBook.lastPlayedAt || meta.lastPlayedAt || rawBook.last_played_at || null;
  const lastPlayedMs = Math.max(
    toEpochMs(lastPlayedAt),
    maxEpisodeProgressUpdatedAtMs(episodeProgress)
  );
  const isResetNewer = progressResetAt > 0 && lastPlayedMs <= progressResetAt;
  const hasDriveMedia =
    !isPodcast &&
    Boolean(
      driveFileId ||
        driveStreamUrl ||
        tracks.some((t) => t.driveFileId || t.driveStreamUrl) ||
        chapters.some((c) => c.driveFileId || c.driveStreamUrl)
    );
  const sourceSet = new Set(rawSources);
  if (hasDriveMedia) sourceSet.add('drive');
  if (isPodcast) sourceSet.add('podcast');
  const sources = Array.from(sourceSet);
  const source = String(
    rawBook.source ||
      meta.source ||
      (isPodcast ? 'podcast' : sources.includes('drive') ? 'drive' : sources[0] || '')
  ).trim();

  const durationSec = Number(
    rawBook.totalDurationSec ?? rawBook.total_duration_sec ?? rawBook.durationSec ?? rawBook.duration_sec ?? 0
  );
  const safeDurationSec = Number.isFinite(durationSec) ? durationSec : 0;

  const enrichmentCheckedAt = rawBook.enrichmentCheckedAt || meta.enrichmentCheckedAt || null;
  const originDeviceId = rawBook.originDeviceId || meta.originDeviceId || fallbackDevice.deviceId || null;
  const originDeviceName = rawBook.originDeviceName || meta.originDeviceName || fallbackDevice.deviceName || null;
  const updatedAt = rawBook.updatedAt || meta.updatedAt || rawBook.updated_at || new Date().toISOString();

  const progressFields = isResetNewer
    ? { chapterIndex: 0, positionSec: 0, completed: false }
    : {
        ...(rawBook.chapterIndex !== undefined || meta.chapterIndex !== undefined
          ? { chapterIndex: Number(rawBook.chapterIndex ?? meta.chapterIndex ?? 0) || 0 }
          : {}),
        ...(rawBook.positionSec !== undefined || meta.positionSec !== undefined
          ? { positionSec: Number(rawBook.positionSec ?? meta.positionSec ?? 0) || 0 }
          : {}),
        ...(rawBook.completed !== undefined || meta.completed !== undefined
          ? { completed: Boolean(rawBook.completed ?? meta.completed) }
          : {})
      };

  return {
    id: bookKey,
    bookKey,
    title: rawBook.title || 'Untitled',
    author: rawBook.author || '',
    narrator: rawBook.narrator || '',
    series: rawBook.series || '',
    seriesOrder,
    description: rawBook.description ?? meta.description ?? '',
    coverUrl,
    coverDriveFileId,
    durationSec: safeDurationSec,
    totalDurationSec: safeDurationSec,
    totalListeningSec,
    progressResetAt,
    ...(lastPlayedAt ? { lastPlayedAt } : {}),
    ...progressFields,
    sources,
    ...(source ? { source } : {}),
    isPodcast,
    mediaType,
    feedUrl,
    lastFeedRefreshAt,
    episodeProgress,
    driveFileId,
    driveStreamUrl,
    driveFolderId,
    chapters,
    tracks,
    ...(enrichmentCheckedAt ? { enrichmentCheckedAt } : {}),
    ...(originDeviceId ? { originDeviceId } : {}),
    ...(originDeviceName ? { originDeviceName } : {}),
    updatedAt
  };
}

export function mergeCloudBook(existingBook, incomingBook) {
  if (!existingBook) return incomingBook;
  if (!incomingBook) return existingBook;

  const existingTs = toEpochMs(existingBook.updatedAt);
  const incomingTs = toEpochMs(incomingBook.updatedAt);
  const newer = incomingTs >= existingTs ? incomingBook : existingBook;
  const older = incomingTs >= existingTs ? existingBook : incomingBook;

  const tracks =
    Array.isArray(newer.tracks) && newer.tracks.length > 0
      ? newer.tracks
      : Array.isArray(older.tracks)
        ? older.tracks
        : [];
  const chapters =
    Array.isArray(newer.chapters) && newer.chapters.length > 0
      ? newer.chapters
      : Array.isArray(older.chapters)
        ? older.chapters
        : [];
  const driveFileId = newer.driveFileId || older.driveFileId || '';
  const driveStreamUrl = newer.driveStreamUrl || older.driveStreamUrl || (driveFileId ? buildDriveStreamUrl(driveFileId) : '');
  const driveFolderId = newer.driveFolderId || older.driveFolderId || '';
  const coverDriveFileId = newer.coverDriveFileId || older.coverDriveFileId || '';
  const isPodcast = Boolean(newer.isPodcast || older.isPodcast);
  const hasDriveMedia =
    !isPodcast &&
    Boolean(
      driveFileId ||
        driveStreamUrl ||
        tracks.some((t) => t.driveFileId || t.driveStreamUrl) ||
        chapters.some((c) => c.driveFileId || c.driveStreamUrl)
    );
  const combinedSources = Array.from(
    new Set([
      ...(Array.isArray(older.sources) ? older.sources : []),
      ...(Array.isArray(newer.sources) ? newer.sources : []),
      ...(hasDriveMedia ? ['drive'] : []),
      ...(isPodcast ? ['podcast'] : [])
    ])
  );

  const totalListeningSec = Math.max(
    0,
    Number(older.totalListeningSec ?? 0) || 0,
    Number(newer.totalListeningSec ?? 0) || 0
  );
  const effectiveResetAt = Math.max(
    toEpochMs(older.progressResetAt ?? 0),
    toEpochMs(newer.progressResetAt ?? 0)
  );
  const episodeProgress = mergeEpisodeProgressMaps(
    older.episodeProgress,
    newer.episodeProgress,
    effectiveResetAt
  );
  const olderPlayedMs = Math.max(
    toEpochMs(older.lastPlayedAt),
    maxEpisodeProgressUpdatedAtMs(older.episodeProgress)
  );
  const newerPlayedMs = Math.max(
    toEpochMs(newer.lastPlayedAt),
    maxEpisodeProgressUpdatedAtMs(newer.episodeProgress)
  );
  const latestPlayedMs = Math.max(olderPlayedMs, newerPlayedMs);
  const latestLastPlayedAt =
    newerPlayedMs >= olderPlayedMs
      ? (newer.lastPlayedAt || older.lastPlayedAt || null)
      : (older.lastPlayedAt || newer.lastPlayedAt || null);
  const isResetNewer = effectiveResetAt > 0 && latestPlayedMs <= effectiveResetAt;

  let progressPatch = {};
  if (isResetNewer) {
    progressPatch = {
      chapterIndex: 0,
      positionSec: 0,
      completed: false
    };
  } else if (
    effectiveResetAt > 0 &&
    olderPlayedMs > effectiveResetAt &&
    newerPlayedMs <= effectiveResetAt
  ) {
    progressPatch = {
      ...(older.chapterIndex !== undefined ? { chapterIndex: Number(older.chapterIndex) || 0 } : {}),
      ...(older.positionSec !== undefined ? { positionSec: Number(older.positionSec) || 0 } : {}),
      ...(older.completed !== undefined ? { completed: Boolean(older.completed) } : {})
    };
  }

  return {
    ...older,
    ...newer,
    coverUrl: newer.coverUrl || older.coverUrl || '',
    coverDriveFileId,
    driveFileId,
    driveStreamUrl,
    driveFolderId,
    tracks,
    chapters,
    sources: combinedSources,
    isPodcast,
    mediaType: isPodcast ? 'podcast' : (newer.mediaType || older.mediaType || 'audiobook'),
    feedUrl: newer.feedUrl || older.feedUrl || '',
    lastFeedRefreshAt: newer.lastFeedRefreshAt || older.lastFeedRefreshAt || '',
    episodeProgress,
    totalDurationSec: Number(newer.totalDurationSec || older.totalDurationSec || 0),
    totalListeningSec,
    progressResetAt: effectiveResetAt,
    ...(latestLastPlayedAt ? { lastPlayedAt: latestLastPlayedAt } : {}),
    ...progressPatch,
    originDeviceId: newer.originDeviceId || older.originDeviceId || null,
    originDeviceName: newer.originDeviceName || older.originDeviceName || null,
    updatedAt: newer.updatedAt || older.updatedAt
  };
}

function normalizeDeviceRecord(row, currentDeviceId) {
  if (!row || typeof row !== 'object') return null;
  const deviceId = String(row.device_id ?? row.deviceId ?? '').trim();
  if (!deviceId) return null;
  const currentBookKey = row.current_book_key ?? row.currentBookKey ?? row.active_book_key ?? row.activeBookKey ?? null;
  const currentChapterIndex = Number(
    row.current_chapter_index ?? row.currentChapterIndex ?? row.chapterIndex ?? 0
  );
  const currentPositionSec = Number(
    row.current_position_sec ?? row.currentPositionSec ?? row.positionSec ?? 0
  );
  const lastSeenAt =
    row.last_seen_at ??
    row.lastSeenAt ??
    row.updated_at ??
    row.updatedAt ??
    row.last_played_at ??
    row.lastPlayedAt ??
    null;
  const isPlaying = Boolean(row.is_playing ?? row.isPlaying);
  const isActivePlayer = Boolean(row.is_active_player ?? row.isActivePlayer ?? isPlaying);
  return {
    deviceId,
    deviceName: row.device_name ?? row.deviceName ?? 'Device',
    platform: row.platform ?? 'web',
    activeBookKey: currentBookKey,
    currentBookKey,
    activeBookTitle: row.active_book_title ?? row.activeBookTitle ?? row.book_title ?? row.bookTitle ?? '',
    chapterIndex: Number.isFinite(currentChapterIndex) ? currentChapterIndex : 0,
    currentChapterIndex: Number.isFinite(currentChapterIndex) ? currentChapterIndex : 0,
    positionSec: Number.isFinite(currentPositionSec) ? currentPositionSec : 0,
    currentPositionSec: Number.isFinite(currentPositionSec) ? currentPositionSec : 0,
    durationSec: Number(row.duration_sec ?? row.durationSec ?? 0),
    isPlaying,
    isActivePlayer,
    lastSeenAt,
    isCurrentDevice: deviceId === currentDeviceId
  };
}

function getDeviceLastSeenMs(dev) {
  if (!dev || typeof dev !== 'object') return 0;
  return toEpochMs(
    dev.lastSeenAt ??
      dev.last_seen_at ??
      dev.updatedAt ??
      dev.updated_at ??
      dev.lastPlayedAt ??
      dev.last_played_at ??
      0
  );
}

function isAndroidDeviceRecord(dev) {
  if (!dev || typeof dev !== 'object') return false;
  const platform = String(dev.platform || '').trim().toLowerCase();
  const name = String(dev.deviceName ?? dev.device_name ?? '').trim();
  const id = String(dev.deviceId ?? dev.device_id ?? '').trim();
  return platform === 'android' || /^android\b/i.test(name) || /^dev_android_/i.test(id);
}

function isGenericAndroidDeviceName(name = '') {
  const norm = String(name || '').trim().toLowerCase();
  return (
    !norm ||
    norm === 'android device' ||
    norm === 'android phone' ||
    norm === 'android' ||
    norm === 'device'
  );
}

function normalizeAndroidModelKey(name = '') {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/^android\s*\((.+)\)$/i, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function androidModelKeysMatch(keyA = '', keyB = '') {
  if (!keyA || !keyB) return false;
  if (keyA === keyB) return true;
  if (keyA.length >= 4 && keyB.endsWith(` ${keyA}`)) return true;
  if (keyB.length >= 4 && keyA.endsWith(` ${keyB}`)) return true;
  return false;
}

function pickPreferredDevice(candidates = [], currentDeviceId = null) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    const bestId = String(best.deviceId ?? best.device_id ?? '');
    const candId = String(candidate.deviceId ?? candidate.device_id ?? '');
    if (currentDeviceId && candId === currentDeviceId && bestId !== currentDeviceId) {
      best = candidate;
      continue;
    }
    if (currentDeviceId && bestId === currentDeviceId && candId !== currentDeviceId) {
      continue;
    }
    const candTs = getDeviceLastSeenMs(candidate);
    const bestTs = getDeviceLastSeenMs(best);
    if (candTs > bestTs) {
      best = candidate;
      continue;
    }
    if (candTs === bestTs) {
      const candNative = /^dev_android_/i.test(candId);
      const bestNative = /^dev_android_/i.test(bestId);
      if (candNative && !bestNative) {
        best = candidate;
        continue;
      }
      const candNameLen = String(candidate.deviceName ?? candidate.device_name ?? '').trim().length;
      const bestNameLen = String(best.deviceName ?? best.device_name ?? '').trim().length;
      if (candNameLen > bestNameLen) {
        best = candidate;
      }
    }
  }
  return best;
}

function deduplicateDevicesWithStaleIds(devices = [], currentDeviceId = null) {
  if (!Array.isArray(devices) || devices.length === 0) {
    return { devices: [], staleDeviceIds: [] };
  }

  // Step 1: Deduplicate identical deviceId entries first
  const byId = new Map();
  for (const raw of devices) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.deviceId ?? raw.device_id ?? '').trim();
    if (!id) continue;
    const existing = byId.get(id);
    if (!existing || getDeviceLastSeenMs(raw) >= getDeviceLastSeenMs(existing)) {
      byId.set(id, {
        ...(existing || {}),
        ...raw,
        deviceId: id,
        ...(currentDeviceId !== null && currentDeviceId !== undefined
          ? { isCurrentDevice: id === currentDeviceId }
          : {})
      });
    }
  }

  const nonAndroid = [];
  const specificAndroidGroups = [];
  const genericAndroids = [];

  for (const dev of byId.values()) {
    if (!isAndroidDeviceRecord(dev)) {
      nonAndroid.push(dev);
      continue;
    }
    const rawName = String(dev.deviceName ?? dev.device_name ?? '').trim();
    if (isGenericAndroidDeviceName(rawName)) {
      genericAndroids.push(dev);
      continue;
    }
    const modelKey = normalizeAndroidModelKey(rawName);
    let matchedGroup = specificAndroidGroups.find((g) => androidModelKeysMatch(g.key, modelKey));
    if (!matchedGroup) {
      matchedGroup = { key: modelKey, members: [] };
      specificAndroidGroups.push(matchedGroup);
    } else if (modelKey.length > matchedGroup.key.length) {
      matchedGroup.key = modelKey;
    }
    matchedGroup.members.push(dev);
  }

  const staleDeviceIds = new Set();
  const keptAndroids = [];

  for (const group of specificAndroidGroups) {
    const winner = pickPreferredDevice(group.members, currentDeviceId);
    if (!winner) continue;
    // Prefer the most descriptive (non-generic) name in the group if winner had a shorter alias
    let bestName = String(winner.deviceName ?? winner.device_name ?? '').trim();
    for (const member of group.members) {
      const mId = String(member.deviceId ?? member.device_id ?? '');
      if (mId && mId !== winner.deviceId) {
        staleDeviceIds.add(mId);
      }
      const mName = String(member.deviceName ?? member.device_name ?? '').trim();
      if (mName && !isGenericAndroidDeviceName(mName) && !/^android\s*\(/i.test(mName) && /^android\s*\(/i.test(bestName)) {
        bestName = mName;
      }
    }
    keptAndroids.push(bestName && bestName !== winner.deviceName ? { ...winner, deviceName: bestName } : winner);
  }

  if (genericAndroids.length > 0) {
    const currentGeneric = currentDeviceId
      ? genericAndroids.find((d) => d.deviceId === currentDeviceId)
      : null;

    if (keptAndroids.length > 0 && !currentGeneric) {
      // All legacy generic 'Android Device' / 'Android Phone' rows collapse into the specific Android device(s)
      for (const gen of genericAndroids) {
        staleDeviceIds.add(gen.deviceId);
      }
    } else if (currentGeneric && keptAndroids.length === 1) {
      // Current session is on Android with a generic UA while 1 specific model exists: keep currentDeviceId with the richer model name
      const specific = keptAndroids[0];
      staleDeviceIds.add(specific.deviceId);
      for (const gen of genericAndroids) {
        if (gen.deviceId !== currentGeneric.deviceId) {
          staleDeviceIds.add(gen.deviceId);
        }
      }
      keptAndroids[0] = {
        ...currentGeneric,
        deviceName: specific.deviceName || currentGeneric.deviceName
      };
    } else {
      // Only generic Android rows exist (or currentGeneric alongside multiple distinct phones): collapse generics to 1
      const winner = pickPreferredDevice(genericAndroids, currentDeviceId);
      if (winner) {
        for (const gen of genericAndroids) {
          if (gen.deviceId !== winner.deviceId) {
            staleDeviceIds.add(gen.deviceId);
          }
        }
        keptAndroids.push(winner);
      }
    }
  }

  if (currentDeviceId) {
    staleDeviceIds.delete(currentDeviceId);
  }

  const deduped = [...nonAndroid, ...keptAndroids].sort(
    (a, b) => getDeviceLastSeenMs(b) - getDeviceLastSeenMs(a)
  );

  return {
    devices: deduped,
    staleDeviceIds: Array.from(staleDeviceIds)
  };
}

/**
 * Collapses duplicate Android device rows (including legacy generic 'Android Device' rows
 * and same-model rows) into a single entry per physical device, preferring `currentDeviceId`
 * when on Android or otherwise the newest `last_seen_at` / `lastSeenAt` / `updatedAt`.
 *
 * @param {object[]} devices
 * @param {string|null} [currentDeviceId=null]
 * @returns {object[]}
 */
export function deduplicateDevicesList(devices = [], currentDeviceId = null) {
  return deduplicateDevicesWithStaleIds(devices, currentDeviceId).devices;
}

function createEmptyDriveSyncPayload() {
  return {
    version: 1,
    driveFolder: null,
    library: {},
    progress: {},
    bookmarks: [],
    devices: {}
  };
}

function normalizeDriveSyncPayload(raw) {
  if (!raw || typeof raw !== 'object') return createEmptyDriveSyncPayload();
  const base = createEmptyDriveSyncPayload();
  base.version = Number(raw.version || 1);
  if (raw.driveFolder && typeof raw.driveFolder === 'object') {
    base.driveFolder = {
      folderId: String(raw.driveFolder.folderId || ''),
      folderName: String(raw.driveFolder.folderName || ''),
      ...(raw.driveFolder.lastActiveBookKey ? { lastActiveBookKey: raw.driveFolder.lastActiveBookKey } : {}),
      updatedAt: raw.driveFolder.updatedAt || null
    };
  }
  if (raw.library && typeof raw.library === 'object' && !Array.isArray(raw.library)) {
    for (const [key, book] of Object.entries(raw.library)) {
      const normalized = normalizeCloudBook({ ...book, bookKey: book?.bookKey || key });
      if (normalized?.bookKey) {
        base.library[normalized.bookKey] = normalized;
      }
    }
  }
  if (raw.progress && typeof raw.progress === 'object' && !Array.isArray(raw.progress)) {
    for (const [key, cp] of Object.entries(raw.progress)) {
      const mapped = mapProgressRowToClient({ ...cp, bookKey: cp?.bookKey || cp?.book_key || key });
      if (mapped?.bookKey) {
        base.progress[mapped.bookKey] = mapped;
      }
    }
  }
  if (Array.isArray(raw.bookmarks)) {
    base.bookmarks = raw.bookmarks.map(mapBookmarkRowToClient).filter(Boolean);
  }
  if (raw.devices && typeof raw.devices === 'object' && !Array.isArray(raw.devices)) {
    for (const [devId, dev] of Object.entries(raw.devices)) {
      if (dev && typeof dev === 'object') {
        base.devices[devId] = { ...dev, deviceId: dev.deviceId || devId };
      }
    }
  }
  return base;
}

function mergeDriveSyncPayloads(remoteRaw, delta = {}) {
  const remote = normalizeDriveSyncPayload(remoteRaw);
  const merged = {
    version: 1,
    driveFolder: remote.driveFolder,
    library: { ...remote.library },
    progress: { ...remote.progress },
    bookmarks: [...remote.bookmarks],
    devices: { ...remote.devices }
  };

  if (delta.driveFolder && typeof delta.driveFolder === 'object') {
    const remoteTs = toEpochMs(remote.driveFolder?.updatedAt);
    const deltaTs = toEpochMs(delta.driveFolder.updatedAt);
    if (!remote.driveFolder || deltaTs >= remoteTs) {
      merged.driveFolder = {
        folderId: String(delta.driveFolder.folderId || ''),
        folderName: String(delta.driveFolder.folderName || ''),
        ...(delta.driveFolder.lastActiveBookKey
          ? { lastActiveBookKey: delta.driveFolder.lastActiveBookKey }
          : remote.driveFolder?.lastActiveBookKey
            ? { lastActiveBookKey: remote.driveFolder.lastActiveBookKey }
            : {}),
        updatedAt: delta.driveFolder.updatedAt || new Date().toISOString()
      };
    }
  }

  if (delta.replaceLibrary) {
    merged.library = {};
  }
  if (Array.isArray(delta.deleteBookKeys)) {
    for (const key of delta.deleteBookKeys) {
      delete merged.library[key];
    }
  }
  if (delta.library && typeof delta.library === 'object') {
    for (const [key, book] of Object.entries(delta.library)) {
      const normalized = normalizeCloudBook({ ...book, bookKey: book?.bookKey || key });
      if (!normalized?.bookKey) continue;
      merged.library[normalized.bookKey] = mergeCloudBook(merged.library[normalized.bookKey], normalized);
    }
  }

  if (delta.progress && typeof delta.progress === 'object') {
    for (const [key, cp] of Object.entries(delta.progress)) {
      const mapped = mapProgressRowToClient({ ...cp, bookKey: cp?.bookKey || cp?.book_key || key });
      if (!mapped?.bookKey) continue;
      merged.progress[mapped.bookKey] = resolveProgressConflict(merged.progress[mapped.bookKey], mapped);
    }
  }

  if (Array.isArray(delta.bookmarks) && delta.bookmarks.length > 0) {
    const byKey = new Map();
    for (const bm of [...merged.bookmarks, ...delta.bookmarks.map(mapBookmarkRowToClient).filter(Boolean)]) {
      const dedupeKey = bm.id || `${bm.bookKey}:${bm.chapterIndex}:${Math.round(bm.positionSec)}`;
      const existing = byKey.get(dedupeKey);
      if (!existing || toEpochMs(bm.clientUpdatedAt) >= toEpochMs(existing.clientUpdatedAt)) {
        byKey.set(dedupeKey, bm);
      }
    }
    merged.bookmarks = Array.from(byKey.values());
  }

  if (Array.isArray(delta.deleteDeviceIds)) {
    for (const devId of delta.deleteDeviceIds) {
      if (devId) delete merged.devices[devId];
    }
  }
  if (delta.devices && typeof delta.devices === 'object') {
    for (const [devId, dev] of Object.entries(delta.devices)) {
      if (!dev || typeof dev !== 'object') continue;
      const existing = merged.devices[devId];
      if (!existing || toEpochMs(dev.lastSeenAt) >= toEpochMs(existing.lastSeenAt)) {
        merged.devices[devId] = { ...dev, deviceId: dev.deviceId || devId };
      }
    }
  }

  const dedupedDevices = deduplicateDevicesList(
    Object.values(merged.devices),
    delta.currentDeviceId || null
  );
  const nextDevicesMap = {};
  for (const dev of dedupedDevices) {
    if (dev?.deviceId) {
      nextDevicesMap[dev.deviceId] = dev;
    }
  }
  merged.devices = nextDevicesMap;

  return merged;
}

function mapProgressRowToClient(row) {
  if (!row) return null;
  return {
    bookKey: row.book_key ?? row.bookKey,
    chapterIndex: Number(row.chapter_index ?? row.chapterIndex ?? 0),
    positionSec: Number(row.position_sec ?? row.positionSec ?? 0),
    durationSec: Number(row.duration_sec ?? row.durationSec ?? 0),
    playbackRate: Number(row.playback_rate ?? row.playbackRate ?? 1),
    completed: Boolean(row.is_finished ?? row.completed),
    deviceId: row.device_id ?? row.deviceId ?? null,
    deviceName: row.device_name ?? row.deviceName ?? null,
    clientUpdatedAt: row.client_updated_at ?? row.clientUpdatedAt ?? row.updated_at ?? null
  };
}

function mapBookmarkRowToClient(row) {
  if (!row) return null;
  return {
    id: row.id,
    bookKey: row.book_key ?? row.bookKey,
    chapterIndex: Number(row.chapter_index ?? row.chapterIndex ?? 0),
    positionSec: Number(row.position_sec ?? row.positionSec ?? 0),
    label: row.label ?? '',
    note: row.note ?? '',
    clientUpdatedAt: row.client_updated_at ?? row.clientUpdatedAt ?? row.created_at ?? null
  };
}

const GOOGLE_TOKEN_SYNC_MAX_AGE_MS = 50 * 60 * 1000;

function encodeDriveFolderNameEnvelope({ folderName = '', googleAccessToken = '', googleTokenObtainedAt = 0 } = {}) {
  const cleanName = String(folderName || '').trim();
  const cleanToken = typeof googleAccessToken === 'string' ? googleAccessToken.trim() : '';
  const obtainedAt = Number(googleTokenObtainedAt || 0) || 0;
  const ageMs = obtainedAt > 0 ? Date.now() - obtainedAt : 0;
  if (cleanToken && obtainedAt > 0 && ageMs < GOOGLE_TOKEN_SYNC_MAX_AGE_MS) {
    return JSON.stringify({
      folderName: cleanName,
      googleAccessToken: cleanToken,
      googleTokenObtainedAt: obtainedAt
    });
  }
  return cleanName;
}

function decodeDriveFolderNameEnvelope(rawDriveFolderName) {
  const raw = String(rawDriveFolderName || '').trim();
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && typeof parsed.folderName === 'string') {
        return {
          folderName: parsed.folderName.trim(),
          googleAccessToken: typeof parsed.googleAccessToken === 'string' ? parsed.googleAccessToken.trim() : '',
          googleTokenObtainedAt: Number(parsed.googleTokenObtainedAt || 0) || 0
        };
      }
    } catch {
      // Fall through to plain folder name
    }
  }
  return {
    folderName: raw,
    googleAccessToken: '',
    googleTokenObtainedAt: 0
  };
}

/**
 * Coordinates Google OAuth authentication, Supabase REST persistence,
 * Google Drive appDataFolder cloud sync, Realtime WebSocket / BroadcastChannel
 * cross-device playback handoff, and automatic offline queue flushing.
 */
export class SupabaseSyncService {
  /**
   * @param {object} [options]
   */
  constructor(options = {}) {
    this.config = options.config || SUPABASE_CONFIG;
    this.offlineQueue = options.offlineQueue || new OfflineSyncQueue({
      storage: options.storage,
      indexedDB: options.indexedDB
    });
    this.fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis);
    this.storage =
      options.storage !== undefined
        ? options.storage
        : typeof globalThis.localStorage !== 'undefined'
          ? globalThis.localStorage
          : null;
    this.navigatorObj =
      options.navigatorObj !== undefined
        ? options.navigatorObj
        : typeof globalThis.navigator !== 'undefined'
          ? globalThis.navigator
          : null;
    this.windowObj =
      options.windowObj !== undefined
        ? options.windowObj
        : typeof globalThis.window !== 'undefined'
          ? globalThis.window
          : null;
    this.WebSocketImpl =
      options.WebSocketImpl !== undefined
        ? options.WebSocketImpl
        : typeof globalThis.WebSocket !== 'undefined'
          ? globalThis.WebSocket
          : null;
    this.BroadcastChannelImpl =
      options.BroadcastChannelImpl !== undefined
        ? options.BroadcastChannelImpl
        : typeof globalThis.BroadcastChannel !== 'undefined'
          ? globalThis.BroadcastChannel
          : null;

    this.deviceId = options.deviceId || this._loadOrCreateDeviceId();
    this.deviceName = options.deviceName || detectDeviceName(this.navigatorObj, this.windowObj);
    this.platform = options.platform || detectPlatform(this.navigatorObj);

    this.session = this._loadSession();
    /** @type {Set<Function>} */
    this._remoteListeners = new Set();
    /** @type {Set<Function>} */
    this._flushListeners = new Set();
    /** @type {Set<Function>} */
    this._googleTokenListeners = new Set();
    this._channel = null;
    this._ws = null;
    this._heartbeatTimer = null;
    this._phxRef = 1;
    this._flushing = false;

    this.driveSyncFileId = null;
    this.lastDriveSyncModifiedTime = null;
    this.needsDriveSyncReauth = false;
    this.needsDriveConsent = false;
    this._lastDrivePayload = null;
    this._lastLocalDeviceState = null;
    this._androidDevicesPrunedForUserId = null;
    this._driveWriteQueue = Promise.resolve();
    this.googleAccessToken =
      this.session?.provider_token ||
      this.session?.googleAccessToken ||
      this._loadManualGoogleToken() ||
      null;
    this.googleTokenObtainedAt = Number(this.session?.googleTokenObtainedAt || 0) || 0;
    this.hasServerDriveRefresh = Boolean(this.session?.hasServerDriveRefresh);
    this._serverCodeFlowEnabled = null;
    this._pendingClaimId = null;
    this._lastGoogleTokenFromRemote = false;
    this._bridgeInFlight = new Map();
    this._bridgeFailedEmails = new Set();
    this._silentGoogleRefreshInFlight = null;
    this._lastSilentGoogleRefreshFailAt = 0;

    this._onOnlineBound = () => {
      void this.flushOfflineQueue();
    };

    if (this.windowObj && typeof this.windowObj.addEventListener === 'function') {
      this.windowObj.addEventListener('online', this._onOnlineBound);
    }

    this._initBroadcastChannel();
  }

  _loadOrCreateDeviceId() {
    try {
      const nativeId = this.windowObj?.AudiobookOAuthNative?.getDeviceId?.();
      const cleanNative =
        typeof nativeId === 'string' ? nativeId.trim().replace(/[^a-zA-Z0-9_-]/g, '') : '';
      if (cleanNative) {
        const canonicalId = cleanNative.startsWith('dev_android_')
          ? cleanNative
          : `dev_android_${cleanNative}`;
        if (this.storage) {
          try {
            this.storage.setItem(DEVICE_ID_STORAGE_KEY, canonicalId);
          } catch {
            // Ignore storage persistence errors
          }
        }
        return canonicalId;
      }
    } catch {
      // Fall back to stored or generated device ID
    }

    if (this.storage) {
      try {
        const existing = this.storage.getItem(DEVICE_ID_STORAGE_KEY);
        if (existing) return existing;
        const created = generateId('dev');
        this.storage.setItem(DEVICE_ID_STORAGE_KEY, created);
        return created;
      } catch {
        // Fallback below
      }
    }
    return generateId('dev');
  }

  _getTauriInvoke() {
    const fn =
      this.windowObj?.__TAURI_INTERNALS__?.invoke ||
      this.windowObj?.__TAURI__?.core?.invoke;
    return typeof fn === 'function' ? fn : null;
  }

  _parseAuthSessionJson(raw) {
    if (!raw) return null;
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (parsed.user || parsed.access_token || parsed.provider_token || parsed.auth_mode) {
          return parsed;
        }
      }
    } catch {
      // Ignore corrupt session payloads
    }
    return null;
  }

  _loadAndroidNativeAuthSessionSync() {
    if (!this._isCapacitorEnvironment()) return null;
    const nativeBridge = this.windowObj?.AudiobookOAuthNative;
    if (typeof nativeBridge?.loadAuthSession !== 'function') return null;
    try {
      return this._parseAuthSessionJson(nativeBridge.loadAuthSession());
    } catch {
      return null;
    }
  }

  async _loadNativeAuthSession() {
    if (this._isTauriEnvironment()) {
      const tauriInvoke = this._getTauriInvoke();
      if (tauriInvoke) {
        try {
          const raw = await tauriInvoke('desktop_load_auth_session', {});
          const parsed = this._parseAuthSessionJson(raw);
          if (parsed) return parsed;
        } catch {
          // Ignore native desktop session read errors
        }
      }
    }
    if (this._isCapacitorEnvironment()) {
      const androidSession = this._loadAndroidNativeAuthSessionSync();
      if (androidSession) return androidSession;
    }
    return null;
  }

  _persistNativeAuthSession(session) {
    if (!session) {
      void this._clearNativeAuthSession();
      return;
    }
    let sessionJson;
    try {
      sessionJson = JSON.stringify(session);
    } catch {
      return;
    }
    if (this._isTauriEnvironment()) {
      const tauriInvoke = this._getTauriInvoke();
      if (tauriInvoke) {
        try {
          Promise.resolve(tauriInvoke('desktop_save_auth_session', { sessionJson })).catch(() => {});
        } catch {
          // Ignore native desktop save errors
        }
      }
    }
    if (this._isCapacitorEnvironment()) {
      try {
        this.windowObj?.AudiobookOAuthNative?.saveAuthSession?.(sessionJson);
      } catch {
        // Ignore native Android save errors
      }
    }
  }

  async _clearNativeAuthSession() {
    if (this._isTauriEnvironment()) {
      const tauriInvoke = this._getTauriInvoke();
      if (tauriInvoke) {
        try {
          await tauriInvoke('desktop_clear_auth_session', {});
        } catch {
          // Ignore native desktop clear errors
        }
      }
    }
    if (this._isCapacitorEnvironment()) {
      try {
        this.windowObj?.AudiobookOAuthNative?.clearAuthSession?.();
      } catch {
        // Ignore native Android clear errors
      }
    }
  }

  async _fetchWithTimeout(url, init = {}, timeoutMs = 8000) {
    if (!this.fetchImpl) {
      throw new Error('fetch implementation is not available');
    }
    if (
      typeof AbortController !== 'function' ||
      init?.signal ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0
    ) {
      return this.fetchImpl(url, init);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }, timeoutMs);
    timer?.unref?.();
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  _loadSession() {
    if (this.storage) {
      try {
        const raw = this.storage.getItem(SESSION_STORAGE_KEY);
        const parsed = this._parseAuthSessionJson(raw);
        if (parsed) {
          return parsed;
        }
      } catch {
        // Fall back to durable OfflineSyncQueue / native backup
      }
    }
    const backup = this.offlineQueue?.getAuthSession?.();
    if (backup && typeof backup === 'object') {
      return backup;
    }
    return this._loadAndroidNativeAuthSessionSync();
  }

  _saveSession(session, { skipNativeWrite = false } = {}) {
    this.session = session || null;
    if (this.storage) {
      try {
        if (this.session) {
          this.storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(this.session));
        } else {
          this.storage.removeItem(SESSION_STORAGE_KEY);
        }
      } catch {
        // Ignore storage failures
      }
    }
    if (this.session) {
      this.offlineQueue?.saveAuthSession?.(this.session);
    } else {
      this.offlineQueue?.clearAuthSession?.();
    }
    if (!skipNativeWrite) {
      this._persistNativeAuthSession(this.session);
    }
  }

  /**
   * Fast, zero-network hydration of persisted session across localStorage,
   * IndexedDB (OfflineSyncQueue), and native OS storage (Tauri disk / Android SharedPreferences).
   * Re-persists any recovered session back across all layers.
   * @returns {Promise<object|null>}
   */
  async hydratePersistedSession() {
    await this.offlineQueue?.ready?.();
    let parsedLocal = null;
    if (this.storage) {
      try {
        const raw = this.storage.getItem(SESSION_STORAGE_KEY);
        parsedLocal = this._parseAuthSessionJson(raw);
      } catch {
        parsedLocal = null;
      }
    }

    let session = parsedLocal;
    let recoveredFromBackup = false;

    if (!session) {
      const idbBackup = this.offlineQueue?.getAuthSession?.();
      if (idbBackup && typeof idbBackup === 'object') {
        session = idbBackup;
        recoveredFromBackup = true;
      }
    }

    if (!session) {
      const nativeSession = await this._loadNativeAuthSession();
      if (nativeSession) {
        session = nativeSession;
        recoveredFromBackup = true;
      }
    }

    if (!session && this.session && typeof this.session === 'object') {
      session = this.session;
    }

    this.session = session || null;
    this.hasServerDriveRefresh = Boolean(this.session?.hasServerDriveRefresh);

    if (this.session) {
      if (recoveredFromBackup || !parsedLocal) {
        this._saveSession(this.session, { skipNativeWrite: false });
      }
      this.googleAccessToken =
        this.session?.provider_token ||
        this.session?.googleAccessToken ||
        this._loadManualGoogleToken() ||
        null;
      this.googleTokenObtainedAt = Number(this.session?.googleTokenObtainedAt || 0) || 0;
    } else {
      this.googleAccessToken = this._loadManualGoogleToken() || null;
      this.googleTokenObtainedAt = 0;
    }

    return this.session?.user ? this.session : null;
  }

  _isOnline() {
    if (typeof this.navigatorObj?.onLine === 'boolean') {
      return this.navigatorObj.onLine;
    }
    return true;
  }

  _getHeaders(extra = {}) {
    const token = this.session?.access_token || this.config.publishableKey;
    return {
      apikey: this.config.publishableKey,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...extra
    };
  }

  async _rest(path, { method = 'GET', body, headers = {}, keepalive = false, _retried = false } = {}) {
    if (!this.fetchImpl) {
      throw new Error('fetch implementation is not available');
    }
    const url = `${this.config.url}/rest/v1/${path.replace(/^\//, '')}`;
    const res = await this.fetchImpl(url, {
      method,
      headers: this._getHeaders(headers),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(keepalive ? { keepalive: true } : {})
    });
    if (res.status === 401 && !_retried && this.isAuthenticated()) {
      const prevToken = this.session?.access_token;
      const refreshed = await this._refreshAccessToken().catch(() => false);
      if (!refreshed && this.session?.auth_mode === 'google_oauth' && this.session?.user?.email) {
        await this._ensureSupabaseSessionForGoogleUser(
          this.session.user.email,
          this.session.user.user_metadata || {},
          { force: true }
        ).catch(() => null);
      }
      if (this.session?.access_token && this.session.access_token !== prevToken) {
        const retryBody =
          body && typeof body === 'object' && !Array.isArray(body) && body.user_id && this.session?.user?.id
            ? { ...body, user_id: this.session.user.id }
            : Array.isArray(body) && this.session?.user?.id
              ? body.map((row) =>
                  row && typeof row === 'object' && row.user_id ? { ...row, user_id: this.session.user.id } : row
                )
              : body;
        return this._rest(path, { method, body: retryBody, headers, keepalive, _retried: true });
      }
    }
    if (!res.ok) {
      const errorText = typeof res.text === 'function' ? await res.text() : `HTTP ${res.status}`;
      throw new Error(`Supabase REST ${method} ${path} failed (${res.status}): ${errorText}`);
    }
    const text = typeof res.text === 'function' ? await res.text() : '';
    return text ? JSON.parse(text) : null;
  }

  /**
   * Returns true if a Supabase user session is active.
   * @returns {boolean}
   */
  isAuthenticated() {
    return Boolean(this.session?.access_token && this.session?.user?.id);
  }

  /**
   * Returns true if the current 1-hour implicit Google OAuth access token (`ya29.*`)
   * has aged past its lifetime minus bufferMs (default: 5 minutes -> 55 min max age).
   * @param {number} [bufferMs=300000]
   * @returns {boolean}
   */
  isGoogleTokenExpired(bufferMs = 5 * 60 * 1000) {
    const obtainedAt = Number(this.googleTokenObtainedAt || this.session?.googleTokenObtainedAt || 0);
    if (!Number.isFinite(obtainedAt) || obtainedAt <= 0) {
      return false;
    }
    const safeBuffer = Number.isFinite(Number(bufferMs))
      ? Math.max(0, Number(bufferMs))
      : 5 * 60 * 1000;
    return Date.now() - obtainedAt > 3600 * 1000 - safeBuffer;
  }

  _hasStoredDriveFolder() {
    try {
      const storedFolderId = this.storage?.getItem?.('audiobook_drive_folder_v1');
      if (typeof storedFolderId === 'string' && storedFolderId.trim()) {
        return true;
      }
    } catch {
      // Ignore storage errors
    }
    return Boolean(this._lastDrivePayload?.driveFolder?.folderId);
  }

  /**
   * Returns true if a non-expired Google Drive OAuth access token is currently active.
   * @returns {boolean}
   */
  isGoogleDriveConnected() {
    return Boolean(this.getGoogleAccessToken() && !this.isGoogleTokenExpired());
  }

  /**
   * Returns the current Google Drive connection state: `'connected' | 'expired' | 'disconnected'`.
   * @returns {'connected' | 'expired' | 'disconnected'}
   */
  getGoogleDriveConnectionState() {
    if (this.isGoogleDriveConnected()) {
      return 'connected';
    }
    if (this.getGoogleAccessToken()) {
      return 'expired';
    }
    if (
      this.needsDriveSyncReauth ||
      this.needsDriveConsent ||
      this.session?.auth_mode === 'google_oauth' ||
      (Boolean(this.session) && this._hasStoredDriveFolder())
    ) {
      return 'expired';
    }
    return 'disconnected';
  }

  /**
   * Returns true if a non-expired Google OAuth token is available for Drive appDataFolder sync.
   * @returns {boolean}
   */
  hasDriveSyncToken() {
    return Boolean(
      this.getGoogleAccessToken() &&
        !this.needsDriveSyncReauth &&
        !this.isGoogleTokenExpired()
    );
  }

  /**
   * Returns true if either a Supabase session or a Google OAuth token/session is active for cloud sync.
   * @returns {boolean}
   */
  hasCloudSyncAuth() {
    return Boolean(
      this.isAuthenticated() ||
        this.getGoogleAccessToken() ||
        this.session?.auth_mode === 'google_oauth'
    );
  }

  /**
   * Forces a Supabase access token refresh using session.refresh_token.
   * @returns {Promise<boolean>}
   */
  async _refreshAccessToken() {
    const result = await this.refreshSupabaseSessionIfNeeded({ force: true });
    return Boolean(result?.refreshed && this.session?.access_token);
  }

  /**
   * Refreshes the Supabase access token using session.refresh_token when expired or nearing expiry.
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<{ refreshed: boolean, session: object|null }>}
   */
  async refreshSupabaseSessionIfNeeded(options = {}) {
    const refreshToken = this.session?.refresh_token;
    if (!refreshToken || !this.fetchImpl || !this._isOnline()) {
      return { refreshed: false, session: this.session };
    }

    const decodeJwtExpMs = (jwt) => {
      try {
        const parts = String(jwt || '').split('.');
        if (parts.length !== 3 || typeof atob !== 'function') return 0;
        const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
        return payload?.exp ? Number(payload.exp) * 1000 : 0;
      } catch {
        return 0;
      }
    };

    const expiresAtMs = this.session?.expires_at
      ? Number(this.session.expires_at) * 1000
      : decodeJwtExpMs(this.session?.access_token);

    if (!options.force && expiresAtMs > 0 && Date.now() < expiresAtMs - 60_000) {
      return { refreshed: false, session: this.session };
    }

    try {
      const res = await this.fetchImpl(`${this.config.url}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: {
          apikey: this.config.publishableKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ refresh_token: refreshToken })
      });
      if (!res.ok) {
        return { refreshed: false, session: this.session };
      }
      const data = await res.json();
      if (!data?.access_token) {
        return { refreshed: false, session: this.session };
      }
      const updated = {
        ...this.session,
        access_token: data.access_token,
        refresh_token: data.refresh_token || refreshToken,
        expires_in: Number(data.expires_in || this.session.expires_in || 3600),
        expires_at: data.expires_at || Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
        user: data.user || this.session.user
      };
      this._saveSession(updated);
      return { refreshed: true, session: updated };
    } catch {
      return { refreshed: false, session: this.session };
    }
  }

  /**
   * Manually sets or clears the active session (useful for auth restoration and testing).
   * @param {object|null} session
   */
  setSession(session) {
    this._saveSession(session);
    this.hasServerDriveRefresh = Boolean(session?.hasServerDriveRefresh);
    this.googleAccessToken =
      session?.provider_token ||
      session?.googleAccessToken ||
      this._loadManualGoogleToken() ||
      null;
    const sessionObtainedAt = Number(session?.googleTokenObtainedAt || 0);
    this.googleTokenObtainedAt =
      Number.isFinite(sessionObtainedAt) && sessionObtainedAt > 0
        ? sessionObtainedAt
        : (this.googleAccessToken ? Date.now() : 0);
  }

  async _parseJsonResponse(res) {
    if (!res) return null;
    try {
      if (typeof res.json === 'function') {
        return await res.json();
      }
      if (typeof res.text === 'function') {
        const text = await res.text();
        return text ? JSON.parse(text) : null;
      }
    } catch {
      // Ignore JSON parse failures
    }
    return null;
  }

  /**
   * Returns true when a server-side Google Drive refresh token is active for the authenticated user.
   * @returns {boolean}
   */
  isAlwaysOnDriveEnabled() {
    return Boolean(this.hasServerDriveRefresh && this.isAuthenticated());
  }

  /**
   * Checks whether the Supabase Edge Function has GOOGLE_OAUTH_CLIENT_SECRET configured for
   * server-side OAuth authorization code flow. Caches `true` only so newly configured secrets
   * take effect immediately without restarting.
   * @returns {Promise<boolean>}
   */
  async isServerCodeFlowEnabled() {
    if (this._serverCodeFlowEnabled === true) {
      return true;
    }
    if (!this._isOnline() || !this.fetchImpl || !this.config?.url) {
      return false;
    }
    try {
      const res = await this._fetchWithTimeout(
        `${this.config.url}/functions/v1/google-drive-auth`,
        {
          method: 'POST',
          headers: {
            apikey: this.config.publishableKey,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ action: 'config' })
        },
        2500
      );
      if (!res?.ok) return false;
      const data = await this._parseJsonResponse(res);
      if (data?.code_flow_enabled === true) {
        this._serverCodeFlowEnabled = true;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async _ensureFreshSupabaseJwtIfExpiring() {
    if (!this._isOnline() || !this.fetchImpl || !this.session?.refresh_token) {
      return;
    }
    if (!this.isAuthenticated()) {
      await this.refreshSupabaseSessionIfNeeded({ force: true }).catch(() => null);
      return;
    }
    let expiresAtMs = this.session?.expires_at ? Number(this.session.expires_at) * 1000 : 0;
    if (!expiresAtMs && typeof atob === 'function') {
      try {
        const parts = String(this.session.access_token || '').split('.');
        if (parts.length === 3) {
          const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
          expiresAtMs = payload?.exp ? Number(payload.exp) * 1000 : 0;
        }
      } catch {
        expiresAtMs = 0;
      }
    }
    if (expiresAtMs > 0 && Date.now() >= expiresAtMs - 60_000) {
      await this.refreshSupabaseSessionIfNeeded().catch(() => null);
    }
  }

  /**
   * Exchanges a Google OAuth authorization code via the `google-drive-auth` Edge Function,
   * keeping the Google refresh_token strictly on the server and hydrating local session state.
   * @param {string} code
   * @param {string} [redirectUri]
   * @returns {Promise<{ ok: boolean, session?: object|null, profile?: object, hasRefreshToken?: boolean, claimId?: string|null, reason?: string, error?: string }>}
   */
  async exchangeGoogleAuthCode(
    code,
    redirectUri = 'https://larxe1.github.io/Audiobook-Player/oauth-callback.html'
  ) {
    const cleanCode = String(code || '').trim();
    if (!cleanCode) {
      return {
        ok: false,
        reason: 'missing_code',
        error: 'Missing Google authorization code.'
      };
    }
    if (!this._isOnline() || !this.fetchImpl || !this.config?.url) {
      return {
        ok: false,
        reason: 'offline',
        error: 'Unable to exchange Google authorization code while offline.'
      };
    }

    if (this.session?.refresh_token) {
      await this._ensureFreshSupabaseJwtIfExpiring();
    }

    const headers = {
      apikey: this.config.publishableKey,
      'Content-Type': 'application/json'
    };
    if (this.isAuthenticated() && this.session?.access_token) {
      headers.Authorization = `Bearer ${this.session.access_token}`;
    }

    let res = null;
    let data = null;
    try {
      res = await this._fetchWithTimeout(
        `${this.config.url}/functions/v1/google-drive-auth`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            action: 'exchange',
            code: cleanCode,
            redirectUri
          })
        },
        12000
      );
      data = await this._parseJsonResponse(res);
    } catch (err) {
      return {
        ok: false,
        reason: 'code_exchange_failed',
        error: err?.message || 'Google code exchange failed.'
      };
    }

    if (!res?.ok || !data?.ok || !data?.access_token) {
      return {
        ok: false,
        reason: data?.error || 'code_exchange_failed',
        error: data?.error_description || 'Google code exchange failed.'
      };
    }

    const claimId = data.claim_id || null;
    if (claimId) {
      this._pendingClaimId = claimId;
    }

    const completed = await this.completeGoogleOAuthToken(data.access_token);

    if (claimId) {
      if (this._pendingClaimId === claimId && this.isAuthenticated()) {
        this._pendingClaimId = null;
        await this.claimGoogleRefreshToken(claimId).catch(() => null);
      }
    } else {
      this.hasServerDriveRefresh = Boolean(data.has_refresh_token);
      if (this.session) {
        this._saveSession({
          ...this.session,
          hasServerDriveRefresh: this.hasServerDriveRefresh
        });
      }
    }

    return {
      ...completed,
      session: this.session || completed.session,
      hasRefreshToken: Boolean(data.has_refresh_token),
      claimId
    };
  }

  /**
   * Claims a pending login-screen server refresh token for the newly authenticated Supabase user.
   * @param {string} claimId
   * @returns {Promise<{ ok: boolean, reason?: string }>}
   */
  async claimGoogleRefreshToken(claimId) {
    const cleanId = String(claimId || '').trim();
    if (!cleanId) {
      return { ok: false, reason: 'missing_auth_or_claim_id' };
    }
    if (!this._isOnline() || !this.fetchImpl || !this.config?.url) {
      return { ok: false, reason: 'offline' };
    }
    if (this.session?.refresh_token) {
      await this._ensureFreshSupabaseJwtIfExpiring();
    }
    if (!this.isAuthenticated()) {
      return { ok: false, reason: 'missing_auth_or_claim_id' };
    }

    const doClaimCall = async () => {
      const res = await this._fetchWithTimeout(
        `${this.config.url}/functions/v1/google-drive-auth`,
        {
          method: 'POST',
          headers: {
            apikey: this.config.publishableKey,
            Authorization: `Bearer ${this.session.access_token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            action: 'claim',
            claimId: cleanId
          })
        },
        8000
      );
      const data = await this._parseJsonResponse(res);
      return { res, data };
    };

    try {
      let { res, data } = await doClaimCall();
      if (
        res?.status === 401 &&
        (data?.error === 'invalid_authorization' || data?.error === 'missing_authorization') &&
        this.session?.refresh_token
      ) {
        const prevToken = this.session.access_token;
        const refreshed = await this._refreshAccessToken().catch(() => false);
        if (refreshed && this.session?.access_token && this.session.access_token !== prevToken) {
          ({ res, data } = await doClaimCall());
        }
      }
      if (res?.ok && data?.ok) {
        this.hasServerDriveRefresh = true;
        if (this.session) {
          this._saveSession({
            ...this.session,
            hasServerDriveRefresh: true
          });
        }
        return { ok: true };
      }
      return { ok: false, reason: data?.error || 'claim_failed' };
    } catch {
      return { ok: false, reason: 'claim_failed' };
    }
  }

  /**
   * Requests a fresh Google Drive access token from the server using the stored refresh token.
   * Never throws; clears `hasServerDriveRefresh` if the server reports `no_refresh_token` or `refresh_token_revoked`.
   * @returns {Promise<boolean>}
   */
  async refreshGoogleTokenViaServer() {
    if (!this._isOnline() || !this.fetchImpl || !this.config?.url) {
      return false;
    }
    if (this.session?.refresh_token) {
      await this._ensureFreshSupabaseJwtIfExpiring();
    }
    if (!this.isAuthenticated()) {
      return false;
    }

    const doRefreshCall = async () => {
      const res = await this._fetchWithTimeout(
        `${this.config.url}/functions/v1/google-drive-auth`,
        {
          method: 'POST',
          headers: {
            apikey: this.config.publishableKey,
            Authorization: `Bearer ${this.session.access_token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ action: 'refresh' })
        },
        8000
      );
      const data = await this._parseJsonResponse(res);
      return { res, data };
    };

    try {
      let { res, data } = await doRefreshCall();
      if (
        res?.status === 401 &&
        (data?.error === 'invalid_authorization' || data?.error === 'missing_authorization') &&
        this.session?.refresh_token
      ) {
        const prevToken = this.session.access_token;
        const refreshed = await this._refreshAccessToken().catch(() => false);
        if (refreshed && this.session?.access_token && this.session.access_token !== prevToken) {
          ({ res, data } = await doRefreshCall());
        }
      }

      if (res?.status === 200 && data?.ok && data?.access_token) {
        this.hasServerDriveRefresh = true;
        if (this.session) {
          this.session = { ...this.session, hasServerDriveRefresh: true };
        }
        this.setGoogleAccessToken(data.access_token, {
          obtainedAt: Number(data.obtained_at) || Date.now()
        });
        return true;
      }

      if (
        (res?.status === 401 || res?.status === 404) &&
        (data?.error === 'no_refresh_token' || data?.error === 'refresh_token_revoked')
      ) {
        this.hasServerDriveRefresh = false;
        if (this.session) {
          this._saveSession({
            ...this.session,
            hasServerDriveRefresh: false
          });
        }
        return false;
      }

      return false;
    } catch {
      return false;
    }
  }

  /**
   * Fetches server-side Google Drive refresh status for the authenticated user.
   * @returns {Promise<{ hasRefreshToken: boolean, codeFlowEnabled: boolean, googleEmail: string|null, updatedAt: string|null }|null>}
   */
  async fetchServerDriveStatus() {
    if (!this._isOnline() || !this.fetchImpl || !this.config?.url) {
      return null;
    }
    if (this.session?.refresh_token) {
      await this._ensureFreshSupabaseJwtIfExpiring();
    }
    if (!this.isAuthenticated()) {
      return null;
    }

    const doStatusCall = async () => {
      const res = await this._fetchWithTimeout(
        `${this.config.url}/functions/v1/google-drive-auth`,
        {
          method: 'POST',
          headers: {
            apikey: this.config.publishableKey,
            Authorization: `Bearer ${this.session.access_token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ action: 'status' })
        },
        8000
      );
      const data = await this._parseJsonResponse(res);
      return { res, data };
    };

    try {
      let { res, data } = await doStatusCall();
      if (
        res?.status === 401 &&
        (data?.error === 'invalid_authorization' || data?.error === 'missing_authorization') &&
        this.session?.refresh_token
      ) {
        const prevToken = this.session.access_token;
        const refreshed = await this._refreshAccessToken().catch(() => false);
        if (refreshed && this.session?.access_token && this.session.access_token !== prevToken) {
          ({ res, data } = await doStatusCall());
        }
      }
      if (res?.ok && data?.ok) {
        this.hasServerDriveRefresh = Boolean(data.has_refresh_token);
        if (data.code_flow_enabled === true) {
          this._serverCodeFlowEnabled = true;
        }
        if (this.session) {
          this._saveSession({
            ...this.session,
            hasServerDriveRefresh: this.hasServerDriveRefresh
          });
        }
        return {
          hasRefreshToken: Boolean(data.has_refresh_token),
          codeFlowEnabled: Boolean(data.code_flow_enabled),
          googleEmail: data.google_email || null,
          updatedAt: data.updated_at || null
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  _loadManualGoogleToken() {
    if (!this.storage) return null;
    try {
      return this.storage.getItem(GOOGLE_TOKEN_STORAGE_KEY) || null;
    } catch {
      return null;
    }
  }

  /**
   * Subscribes to Google access token updates (e.g., silent refresh, OAuth completion, or token expiry).
   * Returns an unsubscribe function.
   * @param {(token: string|null) => void} callback
   * @returns {() => void}
   */
  onGoogleTokenChange(callback) {
    if (typeof callback !== 'function') {
      throw new Error('Callback must be a function');
    }
    this._googleTokenListeners.add(callback);
    return () => {
      this._googleTokenListeners.delete(callback);
    };
  }

  _emitGoogleTokenChange(token, meta = {}) {
    for (const listener of this._googleTokenListeners) {
      try {
        listener(token || null, meta);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  /**
   * Persists a Google OAuth provider token for Google Drive API v3 calls.
   * @param {string|null} token
   * @param {{ obtainedAt?: number, fromRemote?: boolean }} [options]
   */
  setGoogleAccessToken(token, options = {}) {
    const clean = typeof token === 'string' ? token.trim() : '';
    const parsedObtainedAt = Number(options?.obtainedAt || 0);
    const obtainedAt = clean
      ? (Number.isFinite(parsedObtainedAt) && parsedObtainedAt > 0 ? parsedObtainedAt : Date.now())
      : null;
    this.googleAccessToken = clean || null;
    this.googleTokenObtainedAt = obtainedAt || 0;
    this._lastGoogleTokenFromRemote = Boolean(options?.fromRemote);
    if (clean) {
      this.needsDriveSyncReauth = false;
      this.needsDriveConsent = false;
      this._lastSilentGoogleRefreshFailAt = 0;
    } else {
      this.driveSyncFileId = null;
      this.lastDriveSyncModifiedTime = null;
      this._lastDrivePayload = null;
    }
    if (this.storage) {
      try {
        if (clean) {
          this.storage.setItem(GOOGLE_TOKEN_STORAGE_KEY, clean);
        } else {
          this.storage.removeItem(GOOGLE_TOKEN_STORAGE_KEY);
        }
      } catch {
        // Ignore storage failures
      }
    }
    if (this.session) {
      this._saveSession({
        ...this.session,
        provider_token: clean || null,
        googleAccessToken: clean || null,
        googleTokenObtainedAt: obtainedAt
      });
    }
    this._emitGoogleTokenChange(this.googleAccessToken, { fromRemote: this._lastGoogleTokenFromRemote });
  }

  /**
   * Returns the Google OAuth provider token if available (for Google Drive API v3 calls).
   * @returns {string|null}
   */
  getGoogleAccessToken() {
    return (
      this.session?.provider_token ||
      this.session?.googleAccessToken ||
      this.googleAccessToken ||
      this._loadManualGoogleToken() ||
      null
    );
  }

  /**
   * Returns the configured Google OAuth Client ID (falling back to the local default).
   * @returns {string}
   */
  getGoogleClientId() {
    if (this.storage) {
      try {
        const stored = this.storage.getItem(GOOGLE_CLIENT_ID_STORAGE_KEY);
        if (stored !== null) return stored.trim();
      } catch {
        // Ignore storage errors
      }
    }
    return this.config.googleClientId || DEFAULT_GOOGLE_CLIENT_ID;
  }

  /**
   * Persists a custom Google OAuth Client ID (or clears to revert to default).
   * @param {string|null} clientId
   */
  setGoogleClientId(clientId) {
    if (!this.storage) return;
    const clean = typeof clientId === 'string' ? clientId.trim() : '';
    try {
      if (clean) {
        this.storage.setItem(GOOGLE_CLIENT_ID_STORAGE_KEY, clean);
      } else {
        this.storage.removeItem(GOOGLE_CLIENT_ID_STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }

  _isTauriEnvironment() {
    const origin = this.windowObj?.location?.origin || '';
    return Boolean(
      this.windowObj?.__TAURI__ ||
        this.windowObj?.__TAURI_INTERNALS__ ||
        /tauri\.localhost/i.test(origin)
    );
  }

  _isCapacitorEnvironment() {
    const origin = this.windowObj?.location?.origin || '';
    const protocol = this.windowObj?.location?.protocol || '';
    const ua = this.navigatorObj?.userAgent || '';
    return Boolean(
      this.windowObj?.Capacitor ||
        this.windowObj?.AudiobookOAuthNative ||
        protocol === 'capacitor:' ||
        /^capacitor:\/\//i.test(origin) ||
        (/Android/i.test(ua) && /^https?:\/\/localhost(?::\d+)?$/i.test(origin))
    );
  }

  /**
   * Queries Supabase /auth/v1/settings to inspect enabled auth providers before navigating.
   * @param {{ forceRefresh?: boolean }} [options]
   * @returns {Promise<object|null>}
   */
  async getAuthSettings({ forceRefresh = false } = {}) {
    if (!forceRefresh && this._authSettings) {
      return this._authSettings;
    }
    if (!this.fetchImpl || !this._isOnline()) {
      return null;
    }
    try {
      const res = await this.fetchImpl(`${this.config.url}/auth/v1/settings`, {
        headers: {
          apikey: this.config.publishableKey
        }
      });
      if (!res.ok) return null;
      const data = await res.json();
      this._authSettings = data;
      return data;
    } catch {
      return null;
    }
  }

  /**
   * Restores and validates any persisted Supabase or Google OAuth session.
   * Validates the long-lived Supabase session first, adopts any fresher cross-device
   * Google token from Supabase settings, and only validates non-expired Google tokens.
   * When Supabase auth is valid, keeps `needsDriveSyncReauth = false` across restarts.
   * @returns {Promise<object|null>}
   */
  async restoreSession() {
    await this.hydratePersistedSession();
    if (!this.session) {
      return null;
    }

    // 1. Validate or refresh the long-lived Supabase session FIRST
    if (this.session?.access_token && this._isOnline() && this.fetchImpl) {
      try {
        const res = await this._fetchWithTimeout(`${this.config.url}/auth/v1/user`, {
          headers: {
            apikey: this.config.publishableKey,
            Authorization: `Bearer ${this.session.access_token}`
          }
        });
        if (res.ok) {
          const user = await res.json();
          const prevMeta = this.session.user?.user_metadata || {};
          const nextMeta = user?.user_metadata || {};
          const mergedUser = {
            ...this.session.user,
            ...user,
            email: user?.email || this.session.user?.email || '',
            user_metadata: {
              ...prevMeta,
              ...nextMeta,
              email: nextMeta.email || prevMeta.email || user?.email || this.session.user?.email || '',
              name: nextMeta.name || prevMeta.name || '',
              full_name: nextMeta.full_name || prevMeta.full_name || '',
              avatar_url: nextMeta.avatar_url || prevMeta.avatar_url || '',
              picture: nextMeta.picture || prevMeta.picture || ''
            }
          };
          this._saveSession({ ...this.session, user: mergedUser });
        } else if (res.status === 401 || res.status === 403) {
          const refreshed = await this._refreshAccessToken().catch(() => false);
          if (!refreshed || !this.isAuthenticated()) {
            const hasUser = Boolean(
              this.session?.user &&
                (this.session.user.id ||
                  this.session.user.email ||
                  (this.session.user.user_metadata &&
                    Object.keys(this.session.user.user_metadata).length > 0))
            );
            if (hasUser) {
              this._saveSession({
                ...this.session,
                auth_mode: this.session.auth_mode || 'google_oauth',
                access_token: null,
                refresh_token: null
              });
            } else {
              this._saveSession(null);
              return null;
            }
          }
        }
      } catch {
        // Offline fallback: keep persisted user session if user object exists
      }
    }

    if (this.session?.user?.email && !this.isAuthenticated() && this._isOnline() && this.fetchImpl) {
      await this._ensureSupabaseSessionForGoogleUser(
        this.session.user.email,
        this.session.user.user_metadata || {}
      ).catch(() => null);
    }

    // 2. Adopt any fresher (<50 min) Google OAuth token synced from another device via Supabase
    if (this.isAuthenticated() && this._isOnline() && this.fetchImpl) {
      await this._fetchMergedDriveFolderConfig(null).catch(() => null);
    }

    // 3. Validate Google token only when it is NOT already known expired; otherwise clear & silently refresh
    if (this.session?.auth_mode === 'google_oauth') {
      const googleToken = this.getGoogleAccessToken();
      if (googleToken) {
        if (this.isGoogleTokenExpired()) {
          this._clearExpiredGoogleTokenInMemory();
        } else if (this._isOnline() && this.fetchImpl) {
          try {
            const res = await this._fetchWithTimeout('https://www.googleapis.com/oauth2/v3/userinfo', {
              headers: { Authorization: `Bearer ${googleToken}` }
            });
            if (res.ok) {
              const info = await res.json();
              const updatedUser = {
                ...(this.session.user || {}),
                id: this.session.access_token && this.session.user?.id
                  ? this.session.user.id
                  : (info.sub ? `google_${info.sub}` : (this.session.user?.id || 'google_user')),
                email: info.email || this.session.user?.email || '',
                user_metadata: {
                  ...(this.session.user?.user_metadata || {}),
                  email: info.email || this.session.user?.email || '',
                  name: info.name || this.session.user?.user_metadata?.name || '',
                  full_name: info.name || this.session.user?.user_metadata?.full_name || '',
                  avatar_url: info.picture || this.session.user?.user_metadata?.avatar_url || '',
                  picture: info.picture || this.session.user?.user_metadata?.picture || ''
                }
              };
              this._saveSession({ ...this.session, user: updatedUser });
            } else if (res.status === 401) {
              this._clearExpiredGoogleTokenInMemory();
              if (!this.isAuthenticated() && !this._isTauriEnvironment()) {
                this.needsDriveSyncReauth = true;
              }
            } else if (res.status === 403) {
              this._clearExpiredGoogleTokenInMemory();
              if (!this.isAuthenticated()) {
                this.needsDriveSyncReauth = true;
                this.needsDriveConsent = true;
              }
            }
          } catch {
            // Offline fallback: keep persisted Google user profile
          }
        }
      }

      if (
        (!this.getGoogleAccessToken() || this.isGoogleTokenExpired()) &&
        !this.needsDriveConsent
      ) {
        const refreshed = await this._trySilentGoogleRefresh().catch(() => false);
        if (!refreshed && !this.isAuthenticated()) {
          this.needsDriveSyncReauth = true;
        }
      }
    }

    // 4. When Supabase session is authenticated, NEVER prompt "Reconnect Google Sync" on app open
    if (this.isAuthenticated()) {
      this.needsDriveSyncReauth = false;
      this.connectRealtime();
      void this.flushOfflineQueue();
    }

    return this.session?.user ? this.session : null;
  }

  _clearExpiredGoogleTokenInMemory() {
    this.googleAccessToken = null;
    this.googleTokenObtainedAt = 0;
    this.driveSyncFileId = null;
    this.lastDriveSyncModifiedTime = null;
    this._lastDrivePayload = null;
    if (this.session) {
      this.session.provider_token = null;
      this.session.googleAccessToken = null;
      this.session.googleTokenObtainedAt = null;
    }
    if (this.storage) {
      try {
        this.storage.removeItem(GOOGLE_TOKEN_STORAGE_KEY);
      } catch {
        // Ignore storage failures
      }
    }
    if (this.session) {
      this._saveSession(this.session);
    }
    this._emitGoogleTokenChange(null, { expired: true });
  }

  /**
   * Returns { id, email, name, avatarUrl } from Google user_metadata, or null if signed out.
   * @returns {{ id: string|null, email: string, name: string, avatarUrl: string }|null}
   */
  getUserProfile() {
    const user = this.session?.user;
    if (!user) return null;
    const meta = user.user_metadata || {};
    const email = user.email || meta.email || '';
    return {
      id: user.id || null,
      email,
      name: meta.full_name || meta.name || email || 'Listener',
      avatarUrl: meta.avatar_url || meta.picture || ''
    };
  }

  /**
   * Signs in with Gmail + password via Supabase /auth/v1/token?grant_type=password,
   * automatically creating the account via /auth/v1/signup if it does not exist yet.
   * @param {string} emailInput
   * @param {string} passwordInput
   * @returns {Promise<{ ok: boolean, session: object|null, created?: boolean, confirmationRequired?: boolean, error?: string }>}
   */
  async signInWithEmail(emailInput, passwordInput) {
    const email = String(emailInput || '').trim().toLowerCase();
    const password = String(passwordInput || '');

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { ok: false, session: null, error: 'Enter a valid Gmail address.' };
    }
    if (password.length < 6) {
      return { ok: false, session: null, error: 'Password must be at least 6 characters.' };
    }
    if (!this.fetchImpl) {
      return { ok: false, session: null, error: 'Network fetch is unavailable.' };
    }
    if (!this._isOnline()) {
      return { ok: false, session: null, error: 'You appear to be offline.' };
    }

    const avatarUrl = await computeGravatarUrl(email);
    const displayName = deriveDisplayNameFromEmail(email);

    const finalizeSession = (data, created = false) => {
      const existingMeta = data.user?.user_metadata || {};
      const enrichedUser = {
        ...data.user,
        email: data.user?.email || email,
        user_metadata: {
          ...existingMeta,
          email: existingMeta.email || email,
          full_name: existingMeta.full_name || existingMeta.name || displayName,
          name: existingMeta.name || existingMeta.full_name || displayName,
          avatar_url: existingMeta.avatar_url || existingMeta.picture || avatarUrl,
          picture: existingMeta.picture || existingMeta.avatar_url || avatarUrl
        }
      };
      const session = {
        access_token: data.access_token,
        refresh_token: data.refresh_token || null,
        provider_token: this.getGoogleAccessToken() || null,
        expires_in: Number(data.expires_in || 3600),
        token_type: data.token_type || 'bearer',
        user: enrichedUser
      };
      this._saveSession(session);
      this.connectRealtime();
      void this.flushOfflineQueue();
      return { ok: true, session, created, confirmationRequired: false };
    };

    try {
      const signInRes = await this.fetchImpl(
        `${this.config.url}/auth/v1/token?grant_type=password`,
        {
          method: 'POST',
          headers: {
            apikey: this.config.publishableKey,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ email, password })
        }
      );

      const signInText = typeof signInRes.text === 'function' ? await signInRes.text() : '';
      const signInData = signInText ? JSON.parse(signInText) : {};

      if (signInRes.ok && signInData?.access_token) {
        return finalizeSession(signInData, false);
      }

      const signInMsg = parseAuthErrorMessage(signInData, 'Invalid login credentials');
      if (/email not confirmed/i.test(signInMsg)) {
        return {
          ok: false,
          session: null,
          confirmationRequired: true,
          error: 'Confirm your Gmail verification link first, then click Sign In with Gmail.'
        };
      }

      const looksLikeMissingOrInvalid =
        signInRes.status === 400 &&
        /invalid login credentials|invalid_credentials|invalid_grant/i.test(signInMsg);
      if (!looksLikeMissingOrInvalid) {
        return { ok: false, session: null, error: signInMsg };
      }

      // Account may not exist yet — try automatic sign-up
      const signupRes = await this.fetchImpl(`${this.config.url}/auth/v1/signup`, {
        method: 'POST',
        headers: {
          apikey: this.config.publishableKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          email,
          password,
          data: {
            full_name: displayName,
            name: displayName,
            avatar_url: avatarUrl,
            picture: avatarUrl
          }
        })
      });

      const signupText = typeof signupRes.text === 'function' ? await signupRes.text() : '';
      const signupData = signupText ? JSON.parse(signupText) : {};

      if (signupRes.ok && signupData?.access_token) {
        return finalizeSession(signupData, true);
      }

      if (signupRes.ok && (signupData?.id || signupData?.user?.id)) {
        return {
          ok: false,
          session: null,
          created: true,
          confirmationRequired: true,
          error: `Account created for ${email}! Open the confirmation email in Gmail, then click Sign In.`
        };
      }

      const signupMsg = parseAuthErrorMessage(signupData, signInMsg);
      if (/already registered|already exists|user_already_exists/i.test(signupMsg)) {
        return {
          ok: false,
          session: null,
          error: 'Incorrect password for this Gmail account.'
        };
      }
      return { ok: false, session: null, error: signupMsg };
    } catch (err) {
      return {
        ok: false,
        session: null,
        error: err?.message || 'Unable to reach authentication server.'
      };
    }
  }

  async _deriveGoogleBridgePassword(emailInput) {
    const email = String(emailInput || '').trim().toLowerCase();
    const material = `audiobook-player-google-bridge-v1::ycokzejqpenvlamvzhrm::${email}`;
    if (globalThis.crypto?.subtle && typeof TextEncoder !== 'undefined') {
      try {
        const bytes = new TextEncoder().encode(material);
        const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
        const hex = Array.from(new Uint8Array(digest))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
        return `AbBridge!${hex.slice(0, 40)}#9`;
      } catch {
        // Fall through to deterministic JS mixer
      }
    }
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < material.length; i += 1) {
      const code = material.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
    }
    return `AbBridge!${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}#9`;
  }

  /**
   * Automatically bridges a Google OAuth user into a real Supabase Auth session
   * so Supabase REST tables and Realtime remain active across devices and after
   * the 1-hour implicit Google access token expires.
   * @param {string} emailInput
   * @param {object} [profileMeta={}]
   * @param {{ force?: boolean }} [options={}]
   * @returns {Promise<object|null>}
   */
  async _ensureSupabaseSessionForGoogleUser(emailInput, profileMeta = {}, options = {}) {
    const email = String(emailInput || '').trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return null;
    }
    if (!options.force && this.isAuthenticated() && (this.session?.user?.email || '').toLowerCase() === email) {
      return this.session;
    }
    if (!this._isOnline() || !this.fetchImpl) {
      return null;
    }
    if (!options.force && this._bridgeFailedEmails?.has(email)) {
      return null;
    }
    if (this._bridgeInFlight?.has(email)) {
      return this._bridgeInFlight.get(email);
    }

    const run = (async () => {
      const existingSession = this.session;
      const existingMeta = existingSession?.user?.user_metadata || {};
      const displayName =
        profileMeta.full_name ||
        profileMeta.name ||
        existingMeta.full_name ||
        existingMeta.name ||
        deriveDisplayNameFromEmail(email);
      const avatarUrl =
        profileMeta.avatar_url ||
        profileMeta.picture ||
        existingMeta.avatar_url ||
        existingMeta.picture ||
        (await computeGravatarUrl(email));

      const bridgePassword = await this._deriveGoogleBridgePassword(email);

      const finalizeBridgedSession = (authData) => {
        if (!authData?.access_token || !authData?.user?.id) {
          return null;
        }
        const supaMeta = authData.user?.user_metadata || {};
        const googleToken =
          this.getGoogleAccessToken() ||
          existingSession?.provider_token ||
          existingSession?.googleAccessToken ||
          this.googleAccessToken ||
          null;
        const bridgedSession = {
          ...(existingSession || {}),
          access_token: authData.access_token,
          refresh_token: authData.refresh_token || existingSession?.refresh_token || null,
          provider_token: googleToken,
          ...(googleToken ? { googleAccessToken: googleToken } : {}),
          auth_mode: 'google_oauth',
          expires_in: Number(authData.expires_in || 3600),
          expires_at:
            authData.expires_at ||
            Math.floor(Date.now() / 1000) + Number(authData.expires_in || 3600),
          token_type: authData.token_type || 'bearer',
          user: {
            ...authData.user,
            email: authData.user?.email || email,
            user_metadata: {
              ...supaMeta,
              ...existingMeta,
              email,
              full_name: displayName || supaMeta.full_name || supaMeta.name || '',
              name: displayName || supaMeta.name || supaMeta.full_name || '',
              avatar_url: avatarUrl || supaMeta.avatar_url || supaMeta.picture || '',
              picture: avatarUrl || supaMeta.picture || supaMeta.avatar_url || ''
            }
          }
        };
        this._bridgeFailedEmails?.delete(email);
        this._saveSession(bridgedSession);
        this.connectRealtime();
        void this.flushOfflineQueue();
        return bridgedSession;
      };

      const tokenUrl = `${this.config.url}/auth/v1/token?grant_type=password`;
      const authHeaders = {
        apikey: this.config.publishableKey,
        'Content-Type': 'application/json'
      };

      try {
        const signInRes = await this.fetchImpl(tokenUrl, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ email, password: bridgePassword })
        });
        const signInText = typeof signInRes.text === 'function' ? await signInRes.text() : '';
        const signInData = signInText ? JSON.parse(signInText) : {};

        if (signInRes.ok && signInData?.access_token) {
          return finalizeBridgedSession(signInData);
        }

        const signInMsg = parseAuthErrorMessage(signInData, '');
        if (/email not confirmed/i.test(signInMsg)) {
          this._bridgeFailedEmails?.add(email);
          return null;
        }

        const looksLikeMissingOrInvalid =
          signInRes.status === 400 &&
          /invalid login credentials|invalid_credentials|invalid_grant/i.test(signInMsg);
        if (!looksLikeMissingOrInvalid) {
          return null;
        }

        const signupRes = await this.fetchImpl(`${this.config.url}/auth/v1/signup`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            email,
            password: bridgePassword,
            data: {
              full_name: displayName,
              name: displayName,
              avatar_url: avatarUrl,
              picture: avatarUrl
            }
          })
        });
        const signupText = typeof signupRes.text === 'function' ? await signupRes.text() : '';
        const signupData = signupText ? JSON.parse(signupText) : {};

        if (signupRes.ok && signupData?.access_token) {
          return finalizeBridgedSession(signupData);
        }

        if (signupRes.ok && (signupData?.id || signupData?.user?.id)) {
          const postSignupRes = await this.fetchImpl(tokenUrl, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ email, password: bridgePassword })
          });
          const postText = typeof postSignupRes.text === 'function' ? await postSignupRes.text() : '';
          const postData = postText ? JSON.parse(postText) : {};
          if (postSignupRes.ok && postData?.access_token) {
            return finalizeBridgedSession(postData);
          }
          const postMsg = parseAuthErrorMessage(postData, '');
          if (/email not confirmed/i.test(postMsg)) {
            this._bridgeFailedEmails?.add(email);
          }
          return null;
        }

        const signupMsg = parseAuthErrorMessage(signupData, '');
        if (/already registered|already exists|user_already_exists/i.test(signupMsg)) {
          this._bridgeFailedEmails?.add(email);
        }
        return null;
      } catch {
        return null;
      }
    })();

    this._bridgeInFlight?.set(email, run);
    try {
      return await run;
    } finally {
      this._bridgeInFlight?.delete(email);
    }
  }

  /**
   * Fetches Google userinfo using a Google OAuth access token, persists Drive access,
   * and links/updates the active session with real Gmail email, name, and photo.
   * @param {string} accessToken
   * @returns {Promise<{ ok: boolean, session: object|null, profile?: object, error?: string }>}
   */
  async completeGoogleOAuthToken(accessToken) {
    const cleanToken = String(accessToken || '').trim();
    if (!cleanToken) {
      return { ok: false, session: null, error: 'Missing Google access token.' };
    }

    let info = {};
    if (this.fetchImpl) {
      try {
        const res = await this.fetchImpl('https://www.googleapis.com/oauth2/v3/userinfo', {
          headers: { Authorization: `Bearer ${cleanToken}` }
        });
        if (res.ok) {
          info = await res.json();
        }
      } catch {
        // Proceed with token even if userinfo lookup fails
      }
    }

    this.setGoogleAccessToken(cleanToken);
    const email = info.email || this.session?.user?.email || '';
    if (email) {
      this._bridgeFailedEmails?.delete(email.toLowerCase());
    }
    const displayName =
      info.name ||
      this.session?.user?.user_metadata?.full_name ||
      deriveDisplayNameFromEmail(email);
    const avatarUrl =
      info.picture ||
      this.session?.user?.user_metadata?.avatar_url ||
      (email ? await computeGravatarUrl(email) : '');

    const tokenObtainedAt = Date.now();
    if (this.isAuthenticated()) {
      const updated = {
        ...this.session,
        auth_mode: 'google_oauth',
        provider_token: cleanToken,
        googleAccessToken: cleanToken,
        googleTokenObtainedAt: tokenObtainedAt,
        user: {
          ...this.session.user,
          email: this.session.user.email || email,
          user_metadata: {
            ...(this.session.user.user_metadata || {}),
            email,
            name: displayName,
            full_name: displayName,
            avatar_url: avatarUrl,
            picture: avatarUrl
          }
        }
      };
      this._saveSession(updated);
      if (this._pendingClaimId) {
        const pendingClaimId = this._pendingClaimId;
        this._pendingClaimId = null;
        await this.claimGoogleRefreshToken(pendingClaimId).catch(() => null);
      }
      return { ok: true, session: this.session || updated, profile: this.getUserProfile() };
    }

    const googleSession = {
      access_token: null,
      provider_token: cleanToken,
      googleAccessToken: cleanToken,
      googleTokenObtainedAt: tokenObtainedAt,
      auth_mode: 'google_oauth',
      hasServerDriveRefresh: Boolean(this.hasServerDriveRefresh),
      user: {
        id: info.sub ? `google_${info.sub}` : 'google_user',
        email,
        user_metadata: {
          email,
          name: displayName,
          full_name: displayName,
          avatar_url: avatarUrl,
          picture: avatarUrl
        }
      }
    };
    this._saveSession(googleSession);

    if (email) {
      await this._ensureSupabaseSessionForGoogleUser(email, {
        email,
        name: displayName,
        full_name: displayName,
        avatar_url: avatarUrl,
        picture: avatarUrl
      }).catch(() => null);
    }

    if (this._pendingClaimId && this.isAuthenticated()) {
      const pendingClaimId = this._pendingClaimId;
      this._pendingClaimId = null;
      await this.claimGoogleRefreshToken(pendingClaimId).catch(() => null);
    }

    return { ok: true, session: this.session || googleSession, profile: this.getUserProfile() };
  }

  /**
   * Loads Google Identity Services (accounts.google.com/gsi/client) on demand.
   * @returns {Promise<boolean>}
   */
  async _ensureGoogleIdentityScript() {
    if (this.windowObj?.google?.accounts?.oauth2) return true;
    if (typeof document === 'undefined' || typeof globalThis.window === 'undefined') return false;

    return new Promise((resolve) => {
      const existing = document.querySelector('script[src*="accounts.google.com/gsi/client"]');
      if (existing) {
        const timer = setTimeout(() => resolve(Boolean(globalThis.window?.google?.accounts?.oauth2)), 4000);
        existing.addEventListener('load', () => {
          clearTimeout(timer);
          resolve(Boolean(globalThis.window?.google?.accounts?.oauth2));
        }, { once: true });
        existing.addEventListener('error', () => {
          clearTimeout(timer);
          resolve(false);
        }, { once: true });
        return;
      }

      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      const timer = setTimeout(() => resolve(Boolean(globalThis.window?.google?.accounts?.oauth2)), 5000);
      script.onload = () => {
        clearTimeout(timer);
        resolve(Boolean(globalThis.window?.google?.accounts?.oauth2));
      };
      script.onerror = () => {
        clearTimeout(timer);
        resolve(false);
      };
      document.head.appendChild(script);
    });
  }

  /**
   * Runs direct Google OAuth via native Tauri popup, Android native bridge, GIS Token Client,
   * or browser popup window (never replacing the main window).
   * @param {object} [options]
   * @returns {Promise<{ ok: boolean, session?: object|null, reason?: string, error?: string }>}
   */
  async signInWithGooglePopup(options = {}) {
    const clientId = (options.clientId || this.getGoogleClientId() || '').trim();
    if (!clientId) {
      return {
        ok: false,
        reason: 'no_google_client_id',
        error: 'No Google Client ID configured.'
      };
    }

    const scopes = options.scopes || DEFAULT_GOOGLE_SCOPES;
    const promptValue = options.forceConsent ? 'select_account consent' : (options.prompt || 'select_account');
    const useCodeFlow =
      options.useCodeFlow !== undefined
        ? Boolean(options.useCodeFlow)
        : (!options.silent ? await this.isServerCodeFlowEnabled().catch(() => false) : false);
    const effectiveUseCodeFlow = Boolean(useCodeFlow && !options.silent);

    // 1. Native Tauri Desktop Google Sign-In Popup (opens dedicated WebviewWindow to accounts.google.com)
    const tauriInvoke = this._getTauriInvoke();
    if (!options.forceBrowserPopup && this._isTauriEnvironment() && typeof tauriInvoke === 'function') {
      const handleTauriAuthCode = async (authCode) => {
        const exchanged = await this.exchangeGoogleAuthCode(
          authCode,
          'https://larxe1.github.io/Audiobook-Player/oauth-callback.html'
        );
        if (!exchanged?.ok && exchanged?.reason === 'server_oauth_not_configured') {
          return this.signInWithGooglePopup({ ...options, useCodeFlow: false });
        }
        return exchanged;
      };
      try {
        const startRes = await tauriInvoke('desktop_start_google_oauth', {
          silent: Boolean(options.silent),
          loginHint: options.hint || null,
          forceRefresh: Boolean(options.forceRefresh || options.forceConsent),
          forceConsent: Boolean(options.forceConsent),
          useCodeFlow: effectiveUseCodeFlow
        });
        if (startRes?.status === 'success' && startRes?.authCode) {
          return await handleTauriAuthCode(startRes.authCode);
        }
        if (startRes?.status === 'success' && startRes?.accessToken) {
          return await this.completeGoogleOAuthToken(startRes.accessToken);
        }
        if (startRes?.status === 'superseded') {
          return {
            ok: false,
            reason: 'superseded',
            error: 'Sign-in superseded by a newer request.'
          };
        }
        if (startRes?.status === 'needs_interactive' && options.silent) {
          if (options.autoInteractiveOnSilentFail !== false) {
            return this.signInWithGooglePopup({ ...options, silent: false });
          }
          return {
            ok: false,
            reason: 'needs_interactive',
            error: 'Interactive Google sign-in required.'
          };
        }
        const attemptId = startRes?.attemptId ?? null;
        const pollTimeoutMs = options.silent ? 15000 : 180000;
        const startedAt = Date.now();
        while (Date.now() - startedAt < pollTimeoutMs) {
          await new Promise((r) => setTimeout(r, 350));
          const pollRes = await tauriInvoke(
            'desktop_poll_google_oauth',
            attemptId != null ? { attemptId } : {}
          );
          if (pollRes?.status === 'success' && pollRes?.authCode) {
            return await handleTauriAuthCode(pollRes.authCode);
          }
          if (pollRes?.status === 'success' && pollRes?.accessToken) {
            return await this.completeGoogleOAuthToken(pollRes.accessToken);
          }
          if (pollRes?.status === 'superseded') {
            return {
              ok: false,
              reason: 'superseded',
              error: 'Sign-in superseded by a newer request.'
            };
          }
          if (pollRes?.status === 'closed') {
            return {
              ok: false,
              reason: 'popup_closed',
              error: 'Google sign-in popup was closed.'
            };
          }
          if (pollRes?.status === 'needs_interactive' && options.silent) {
            if (options.autoInteractiveOnSilentFail !== false) {
              return this.signInWithGooglePopup({ ...options, silent: false });
            }
            return {
              ok: false,
              reason: 'needs_interactive',
              error: 'Interactive Google sign-in required.'
            };
          }
        }
        return {
          ok: false,
          reason: 'oauth_timeout',
          error: 'Google sign-in timed out.'
        };
      } catch (err) {
        return {
          ok: false,
          reason: 'tauri_oauth_error',
          error: err?.message || 'Unable to open Google sign-in popup.'
        };
      }
    }

    // 2. Native Android (Capacitor) Google Sign-In Bridge if registered by the .apk shell
    if (this._isCapacitorEnvironment() && typeof this.windowObj?.__ANDROID_GOOGLE_OAUTH__ === 'function') {
      try {
        const androidRes = await this.windowObj.__ANDROID_GOOGLE_OAUTH__(
          clientId,
          scopes,
          options.hint || '',
          {
            forceConsent: Boolean(options.forceConsent),
            forceRefresh: Boolean(options.forceRefresh),
            useCodeFlow: effectiveUseCodeFlow
          }
        );
        if (androidRes?.code && !(androidRes?.access_token || androidRes?.accessToken)) {
          const exchanged = await this.exchangeGoogleAuthCode(
            androidRes.code,
            'https://larxe1.github.io/Audiobook-Player/oauth-callback.html'
          );
          if (!exchanged?.ok && exchanged?.reason === 'server_oauth_not_configured') {
            return this.signInWithGooglePopup({ ...options, useCodeFlow: false });
          }
          return exchanged;
        }
        if (androidRes?.access_token || androidRes?.accessToken) {
          return await this.completeGoogleOAuthToken(androidRes.access_token || androidRes.accessToken);
        }
        return {
          ok: false,
          reason: androidRes?.error || 'android_oauth_cancelled',
          error: androidRes?.error_description || 'Google sign-in did not complete.'
        };
      } catch (err) {
        return {
          ok: false,
          reason: 'android_oauth_error',
          error: err?.message || 'Google sign-in popup failed on Android.'
        };
      }
    }

    const nativeOAuthBridge = this.windowObj?.AudiobookOAuthNative;
    if (
      this._isCapacitorEnvironment() &&
      (typeof nativeOAuthBridge?.startGoogleOAuth === 'function' ||
        typeof nativeOAuthBridge?.startGoogleOAuthCode === 'function')
    ) {
      const parseNativePayload = (raw) => {
        if (!raw) return null;
        if (typeof raw === 'string') {
          try {
            return JSON.parse(raw);
          } catch {
            return null;
          }
        }
        return typeof raw === 'object' ? raw : null;
      };

      const redirectUri = 'https://larxe1.github.io/Audiobook-Player/oauth-callback.html';
      const initialPending = parseNativePayload(nativeOAuthBridge.consumePendingResult?.());
      if (initialPending?.access_token || initialPending?.accessToken) {
        return await this.completeGoogleOAuthToken(
          initialPending.access_token || initialPending.accessToken
        );
      }
      if (initialPending?.code) {
        const exchanged = await this.exchangeGoogleAuthCode(initialPending.code, redirectUri);
        if (!exchanged?.ok && exchanged?.reason === 'server_oauth_not_configured') {
          return this.signInWithGooglePopup({ ...options, useCodeFlow: false });
        }
        return exchanged;
      }

      const randomNonce =
        typeof globalThis.crypto?.randomUUID === 'function'
          ? globalThis.crypto.randomUUID().replace(/-/g, '')
          : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      const state = `android_${randomNonce}`;
      const cancelDelayMs = Math.max(0, Number(options.androidCancelDelayMs ?? 1800));
      const doc = this.windowObj?.document || (typeof document !== 'undefined' ? document : null);

      return await new Promise((resolve) => {
        let settled = false;
        let cancelTimer = null;
        let overallTimer = null;

        const cleanup = () => {
          if (cancelTimer) {
            clearTimeout(cancelTimer);
            cancelTimer = null;
          }
          if (overallTimer) {
            clearTimeout(overallTimer);
            overallTimer = null;
          }
          if (doc && typeof doc.removeEventListener === 'function') {
            doc.removeEventListener('visibilitychange', onReturnToApp);
          }
          if (this.windowObj && typeof this.windowObj.removeEventListener === 'function') {
            this.windowObj.removeEventListener('visibilitychange', onReturnToApp);
            this.windowObj.removeEventListener('focus', onReturnToApp);
          }
          if (this.windowObj && this.windowObj.__onAndroidGoogleOAuthResult === onAndroidResult) {
            delete this.windowObj.__onAndroidGoogleOAuthResult;
          }
        };

        const finish = (result) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        };

        const handlePayload = async (rawPayload) => {
          const payload = parseNativePayload(rawPayload);
          if (!payload || settled) return;

          if (payload.state !== state) {
            if (payload.error && !payload.state) {
              finish({
                ok: false,
                reason: payload.error || 'android_oauth_cancelled',
                error: payload.error_description || 'Google sign-in did not complete.'
              });
              return;
            }
            finish({
              ok: false,
              reason: 'oauth_state_mismatch',
              error: 'Google sign-in state verification failed.'
            });
            return;
          }

          if (payload.error) {
            finish({
              ok: false,
              reason: payload.error || 'android_oauth_cancelled',
              error: payload.error_description || 'Google sign-in was cancelled or rejected.'
            });
            return;
          }

          const token = payload.access_token || payload.accessToken;
          if (token) {
            settled = true;
            cleanup();
            resolve(await this.completeGoogleOAuthToken(token));
            return;
          }

          if (payload.code) {
            settled = true;
            cleanup();
            const exchanged = await this.exchangeGoogleAuthCode(payload.code, redirectUri);
            if (!exchanged?.ok && exchanged?.reason === 'server_oauth_not_configured') {
              resolve(await this.signInWithGooglePopup({ ...options, useCodeFlow: false }));
              return;
            }
            resolve(exchanged);
            return;
          }

          finish({
            ok: false,
            reason: 'android_oauth_cancelled',
            error: 'Google sign-in did not return an access token.'
          });
        };

        const onAndroidResult = (rawPayload) => {
          void handlePayload(rawPayload);
        };

        const checkPendingResult = () => {
          const pending = parseNativePayload(nativeOAuthBridge.consumePendingResult?.());
          if (pending) {
            void handlePayload(pending);
            return true;
          }
          return false;
        };

        const onReturnToApp = () => {
          if (settled) return;
          if (doc && (doc.hidden || doc.visibilityState === 'hidden')) {
            return;
          }
          if (checkPendingResult()) return;
          if (!cancelTimer) {
            cancelTimer = setTimeout(() => {
              if (settled) return;
              if (checkPendingResult()) return;
              finish({
                ok: false,
                reason: 'popup_closed',
                error: 'Google sign-in was cancelled.'
              });
            }, cancelDelayMs);
          }
        };

        this.windowObj.__onAndroidGoogleOAuthResult = onAndroidResult;

        if (doc && typeof doc.addEventListener === 'function') {
          doc.addEventListener('visibilitychange', onReturnToApp);
        }
        if (this.windowObj && typeof this.windowObj.addEventListener === 'function') {
          this.windowObj.addEventListener('visibilitychange', onReturnToApp);
          this.windowObj.addEventListener('focus', onReturnToApp);
        }

        overallTimer = setTimeout(() => {
          finish({
            ok: false,
            reason: 'oauth_timeout',
            error: 'Google sign-in timed out.'
          });
        }, 180000);

        try {
          let started;
          if (effectiveUseCodeFlow && typeof nativeOAuthBridge.startGoogleOAuthCode === 'function') {
            started = nativeOAuthBridge.startGoogleOAuthCode(
              clientId,
              scopes,
              options.hint || '',
              state,
              redirectUri,
              'select_account consent'
            );
          } else {
            try {
              started = nativeOAuthBridge.startGoogleOAuth(
                clientId,
                scopes,
                options.hint || '',
                state,
                redirectUri,
                promptValue
              );
            } catch (bridgeErr) {
              const msg = String(bridgeErr?.message || bridgeErr || '');
              if (
                /wrong number of arguments|method not found|no such method|overload|parameter count|argument/i.test(
                  msg
                )
              ) {
                started = nativeOAuthBridge.startGoogleOAuth(
                  clientId,
                  scopes,
                  options.hint || '',
                  state,
                  redirectUri
                );
              } else {
                throw bridgeErr;
              }
            }
          }
          if (started === false) {
            finish({
              ok: false,
              reason: 'android_oauth_error',
              error: 'Unable to open Google sign-in in Chrome Custom Tabs.'
            });
          }
        } catch (err) {
          finish({
            ok: false,
            reason: 'android_oauth_error',
            error: err?.message || 'Google sign-in failed on Android.'
          });
        }
      });
    }

    // 3. Browser / PWA: try Google Identity Services token client first, falling back to popup window
    const openBrowserOAuthPopup = () => {
      if (typeof this.windowObj?.open !== 'function') {
        return Promise.resolve({
          ok: false,
          reason: 'popup_unavailable',
          error: 'Google sign-in popup is unavailable in this window.'
        });
      }

      const origin = this.windowObj?.location?.origin || 'http://localhost';
      const pathname = this.windowObj?.location?.pathname || '/';
      const baseDir = pathname.endsWith('/') ? pathname : pathname.replace(/[^/]*$/, '');
      const defaultRedirectUri = effectiveUseCodeFlow
        ? `${origin}${baseDir}oauth-callback.html`
        : `${origin}${pathname}`;
      const redirectUri = options.redirectTo || defaultRedirectUri;
      const useCodePopup = Boolean(effectiveUseCodeFlow && redirectUri.endsWith('oauth-callback.html'));
      const authParams = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: useCodePopup ? 'code' : 'token',
        scope: scopes,
        include_granted_scopes: 'true',
        prompt: useCodePopup ? 'select_account consent' : promptValue
      });
      if (useCodePopup) {
        authParams.set('access_type', 'offline');
      }
      if (options.hint) authParams.set('login_hint', options.hint);
      const oauthUrl = `https://accounts.google.com/o/oauth2/v2/auth?${authParams.toString()}`;
      let popup = null;
      try {
        popup = this.windowObj.open(
          oauthUrl,
          'audiobook_google_oauth',
          'width=500,height=680,menubar=no,toolbar=no'
        );
      } catch {
        popup = null;
      }

      if (!popup || (this._isCapacitorEnvironment() && typeof popup.closed !== 'boolean')) {
        return Promise.resolve({
          ok: false,
          reason: 'popup_blocked',
          error: 'Google sign-in popup was blocked. Allow popups and try again.'
        });
      }

      return new Promise((resolve) => {
        const startedAt = Date.now();
        let settled = false;
        let poll = null;

        const cleanup = () => {
          if (poll) {
            clearInterval(poll);
            poll = null;
          }
          if (this.windowObj && typeof this.windowObj.removeEventListener === 'function') {
            this.windowObj.removeEventListener('message', onMessage);
          }
        };

        const onMessage = async (event) => {
          if (settled) return;
          if (event?.origin && origin && event.origin !== origin) return;
          const data = event?.data;
          if (!data || data.type !== 'audiobook_google_oauth') return;
          settled = true;
          cleanup();
          try { popup.close(); } catch {}
          if (data.code && !data.access_token) {
            const exchanged = await this.exchangeGoogleAuthCode(data.code, redirectUri);
            if (!exchanged?.ok && exchanged?.reason === 'server_oauth_not_configured') {
              resolve(await this.signInWithGooglePopup({ ...options, useCodeFlow: false }));
              return;
            }
            resolve(exchanged);
            return;
          }
          if (data.access_token) {
            resolve(await this.completeGoogleOAuthToken(data.access_token));
            return;
          }
          resolve({
            ok: false,
            reason: 'oauth_error',
            error: data.error_description || data.error || 'Google sign-in was cancelled or rejected.'
          });
        };

        if (this.windowObj && typeof this.windowObj.addEventListener === 'function') {
          this.windowObj.addEventListener('message', onMessage);
        }

        poll = setInterval(async () => {
          if (settled) return;
          if (popup.closed) {
            settled = true;
            cleanup();
            resolve({
              ok: false,
              reason: 'popup_closed',
              error: 'Google sign-in window was closed.'
            });
            return;
          }
          try {
            const search = popup.location?.search || '';
            if (search.includes('code=')) {
              const params = new URLSearchParams(search.replace(/^\?/, ''));
              const code = params.get('code');
              if (code && !params.get('error')) {
                settled = true;
                cleanup();
                try { popup.close(); } catch {}
                const exchanged = await this.exchangeGoogleAuthCode(code, redirectUri);
                if (!exchanged?.ok && exchanged?.reason === 'server_oauth_not_configured') {
                  resolve(await this.signInWithGooglePopup({ ...options, useCodeFlow: false }));
                  return;
                }
                resolve(exchanged);
                return;
              }
            }
            const hash = popup.location?.hash || '';
            if (hash.includes('access_token=')) {
              settled = true;
              cleanup();
              const params = new URLSearchParams(hash.replace(/^#/, ''));
              const token = params.get('access_token');
              try { popup.close(); } catch {}
              resolve(await this.completeGoogleOAuthToken(token));
              return;
            }
            if (hash.includes('error=') || search.includes('error=')) {
              settled = true;
              cleanup();
              try { popup.close(); } catch {}
              resolve({
                ok: false,
                reason: 'oauth_error',
                error: 'Google sign-in was cancelled or rejected.'
              });
              return;
            }
          } catch {
            // Cross-origin while user is on accounts.google.com
          }
          if (Date.now() - startedAt > 120000) {
            settled = true;
            cleanup();
            try { popup.close(); } catch {}
            resolve({
              ok: false,
              reason: 'oauth_timeout',
              error: 'Google sign-in timed out.'
            });
          }
        }, 300);
      });
    };

    if (!effectiveUseCodeFlow && !options.forcePopup && (await this._ensureGoogleIdentityScript())) {
      const oauth2 = this.windowObj?.google?.accounts?.oauth2;
      if (oauth2?.initTokenClient) {
        return new Promise((resolve) => {
          let settled = false;
          const timeout = setTimeout(() => {
            if (!settled) {
              settled = true;
              resolve({
                ok: false,
                reason: 'oauth_timeout',
                error: 'Google sign-in timed out.'
              });
            }
          }, 60000);

          try {
            const client = oauth2.initTokenClient({
              client_id: clientId,
              scope: scopes,
              hint: options.hint || undefined,
              callback: async (resp) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                if (resp?.error || !resp?.access_token) {
                  resolve({
                    ok: false,
                    reason: resp?.error || 'oauth_cancelled',
                    error: resp?.error_description || 'Google sign-in did not complete.'
                  });
                  return;
                }
                resolve(await this.completeGoogleOAuthToken(resp.access_token));
              },
              error_callback: async () => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                resolve(await openBrowserOAuthPopup());
              }
            });
            client.requestAccessToken({ prompt: promptValue });
          } catch {
            if (!settled) {
              settled = true;
              clearTimeout(timeout);
              void openBrowserOAuthPopup().then(resolve);
            }
          }
        });
      }
    }

    return openBrowserOAuthPopup();
  }

  /**
   * Initiates Google OAuth via Supabase Auth only after verifying /auth/v1/settings (`external.google === true`).
   * Never replaces the main window with a raw JSON error page when the provider is disabled.
   * @param {object} [options]
   * @returns {Promise<{ url: string, supported?: boolean|null, reason?: string, ok?: boolean, session?: object|null, error?: string }>}
   */
  async signInWithGoogle(options = {}) {
    const redirectTo =
      options.redirectTo ||
      this.windowObj?.location?.origin ||
      'http://localhost';
    const scopes = options.scopes || DEFAULT_GOOGLE_SCOPES;

    const params = new URLSearchParams({
      provider: 'google',
      redirect_to: redirectTo,
      scopes,
      access_type: 'offline',
      prompt: options.forceConsent ? 'select_account consent' : (options.prompt || 'consent')
    });

    const authUrl = `${this.config.url}/auth/v1/authorize?${params.toString()}`;
    if (options.autoRedirect === false) {
      return { url: authUrl };
    }

    const settings = options.skipSettingsCheck ? { external: { google: true } } : await this.getAuthSettings();
    const googleEnabledOnSupabase = Boolean(settings?.external?.google);

    if (!googleEnabledOnSupabase) {
      if (options.fallbackToDirectGoogleOAuth && this.getGoogleClientId()) {
        const directResult = await this.signInWithGooglePopup(options);
        return { url: authUrl, supported: false, ...directResult };
      }
      return {
        url: authUrl,
        supported: false,
        ok: false,
        reason: 'provider_not_enabled',
        error: 'Google sign-in is not enabled on the Supabase server.'
      };
    }

    if (this._isTauriEnvironment() || this._isCapacitorEnvironment() || options.preferPopup) {
      if (typeof this.windowObj?.open === 'function') {
        let popup = null;
        try {
          popup = this.windowObj.open(authUrl, 'audiobook_supabase_google', 'width=520,height=680');
        } catch {
          popup = null;
        }
        if (popup) {
          return { url: authUrl, supported: true, mode: 'popup' };
        }
      }
      return {
        url: authUrl,
        supported: true,
        ok: false,
        reason: 'popup_unavailable',
        error: 'Popup unavailable in this app window.'
      };
    }

    if (this.windowObj?.location?.assign) {
      this.windowObj.location.assign(authUrl);
    }
    return { url: authUrl, supported: true, mode: 'redirect' };
  }

  /**
   * Parses an OAuth redirect callback URL or hash fragment and hydrates the Supabase user profile.
   * @param {string} [urlOrHash]
   * @returns {Promise<object|null>}
   */
  async handleAuthCallback(urlOrHash) {
    const raw =
      urlOrHash ??
      this.windowObj?.location?.hash ??
      this.windowObj?.location?.search ??
      '';
    const fragment = raw.includes('#') ? raw.split('#')[1] : raw.replace(/^[?#]/, '');
    const params = new URLSearchParams(fragment);
    const accessToken = params.get('access_token');
    if (!accessToken) return null;

    const scopeParam = params.get('scope') || '';
    if (accessToken.startsWith('ya29.') || scopeParam.includes('googleapis.com')) {
      const result = await this.completeGoogleOAuthToken(accessToken);
      return result.ok ? result.session : null;
    }

    const session = {
      access_token: accessToken,
      refresh_token: params.get('refresh_token') || null,
      provider_token: params.get('provider_token') || null,
      expires_in: Number(params.get('expires_in') || 3600),
      token_type: params.get('token_type') || 'bearer',
      user: null
    };

    if (this.fetchImpl) {
      try {
        const res = await this.fetchImpl(`${this.config.url}/auth/v1/user`, {
          headers: {
            apikey: this.config.publishableKey,
            Authorization: `Bearer ${accessToken}`
          }
        });
        if (res.ok) {
          session.user = await res.json();
        } else if (res.status === 401 || res.status === 403) {
          return null;
        }
      } catch {
        // Keep token-only session if user lookup is temporarily offline
      }
    }

    if (session.provider_token || session.user?.app_metadata?.provider === 'google') {
      session.auth_mode = 'google_oauth';
    }
    if (session.provider_token) {
      this.setGoogleAccessToken(session.provider_token);
    }
    this._saveSession(session);
    this.connectRealtime();
    return session;
  }

  /**
   * Signs out from Supabase Auth, clears local session, and disconnects Realtime.
   * @returns {Promise<void>}
   */
  async signOut() {
    const token = this.session?.access_token;
    if (token && this.fetchImpl && this._isOnline()) {
      try {
        await this.fetchImpl(`${this.config.url}/auth/v1/logout`, {
          method: 'POST',
          headers: {
            apikey: this.config.publishableKey,
            Authorization: `Bearer ${token}`
          }
        });
      } catch {
        // Proceed with local sign-out even if network call fails
      }
    }
    this.driveSyncFileId = null;
    this.lastDriveSyncModifiedTime = null;
    this._lastDrivePayload = null;
    this.needsDriveSyncReauth = false;
    this.needsDriveConsent = false;
    this._lastLocalDeviceState = null;
    this.googleAccessToken = null;
    this.hasServerDriveRefresh = false;
    this._pendingClaimId = null;
    this._bridgeFailedEmails?.clear();
    this._bridgeInFlight?.clear();
    this._silentGoogleRefreshInFlight = null;
    this._lastSilentGoogleRefreshFailAt = 0;
    this._saveSession(null, { skipNativeWrite: true });
    this.setGoogleAccessToken(null);
    this.disconnectRealtime();
    await this._clearNativeAuthSession();
    const tauriInvoke = this._getTauriInvoke();
    if (this._isTauriEnvironment() && typeof tauriInvoke === 'function') {
      try {
        await tauriInvoke('desktop_clear_google_oauth', {});
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  /**
   * Proactively refreshes the 1-hour Google Drive access token across all platforms
   * (Supabase cross-device adoption -> Tauri silent WebView -> Android native silent WebView
   * -> Web/PWA hidden iframe) before expiry (default: 45 minutes) or whenever missing.
   * @param {{ maxAgeMs?: number, silent?: boolean, force?: boolean }} [options]
   * @returns {Promise<boolean>}
   */
  async ensureFreshGoogleToken({ maxAgeMs = 45 * 60 * 1000, silent = true, force = false } = {}) {
    if (this._isOnline() && !this.needsDriveConsent) {
      if (force) {
        this._lastSilentGoogleRefreshFailAt = 0;
      }
      const prevToken = this.getGoogleAccessToken();
      let currentToken = prevToken;
      let obtainedAt = Number(this.googleTokenObtainedAt || this.session?.googleTokenObtainedAt || 0);
      let isStale =
        this.isGoogleTokenExpired() ||
        (obtainedAt > 0 && Date.now() - obtainedAt >= maxAgeMs);
      let adoptedDifferentToken = false;

      if ((force || !currentToken || isStale) && this.isAuthenticated()) {
        await this._fetchMergedDriveFolderConfig(null).catch(() => null);
        currentToken = this.getGoogleAccessToken();
        obtainedAt = Number(this.googleTokenObtainedAt || this.session?.googleTokenObtainedAt || 0);
        isStale =
          this.isGoogleTokenExpired() ||
          (obtainedAt > 0 && Date.now() - obtainedAt >= maxAgeMs);
        adoptedDifferentToken = Boolean(
          currentToken && currentToken !== prevToken && !this.isGoogleTokenExpired()
        );
      }

      const hasDriveContext = Boolean(
        this.session?.auth_mode === 'google_oauth' ||
          currentToken ||
          this.hasServerDriveRefresh ||
          this._hasStoredDriveFolder() ||
          this.needsDriveSyncReauth
      );
      const shouldSilentRefresh = !currentToken || isStale || (force && !adoptedDifferentToken);
      if (shouldSilentRefresh && hasDriveContext && silent !== false) {
        await this._trySilentGoogleRefresh({ force }).catch(() => false);
      }
    }
    return Boolean(this.getGoogleAccessToken() && !this.isGoogleTokenExpired());
  }

  _buildSilentGoogleOAuthUrl(email, state, redirectUri) {
    const clientId = (this.getGoogleClientId() || '').trim();
    if (!clientId) return '';
    const authParams = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'token',
      scope: DEFAULT_GOOGLE_SCOPES,
      include_granted_scopes: 'true',
      prompt: 'none'
    });
    if (email) authParams.set('login_hint', email);
    if (state) authParams.set('state', state);
    return `https://accounts.google.com/o/oauth2/v2/auth?${authParams.toString()}`;
  }

  async _tryAndroidNativeSilentGoogleRefresh(email, timeoutMs = 6000) {
    const nativeBridge = this.windowObj?.AudiobookOAuthNative;
    if (
      !this._isCapacitorEnvironment() ||
      typeof nativeBridge?.startSilentGoogleOAuth !== 'function'
    ) {
      return false;
    }

    const randomNonce =
      typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID().replace(/-/g, '')
        : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    const state = `android_silent_${randomNonce}`;
    const redirectUri = 'https://larxe1.github.io/Audiobook-Player/oauth-callback.html';
    const silentUrl = this._buildSilentGoogleOAuthUrl(email, state, redirectUri);
    if (!silentUrl) return false;

    const parseNativePayload = (raw) => {
      if (!raw) return null;
      if (typeof raw === 'string') {
        try {
          return JSON.parse(raw);
        } catch {
          return null;
        }
      }
      return typeof raw === 'object' ? raw : null;
    };

    return await new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const prevHandler = this.windowObj?.__onAndroidGoogleOAuthResult;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (this.windowObj && this.windowObj.__onAndroidGoogleOAuthResult === onSilentResult) {
          if (typeof prevHandler === 'function') {
            this.windowObj.__onAndroidGoogleOAuthResult = prevHandler;
          } else {
            delete this.windowObj.__onAndroidGoogleOAuthResult;
          }
        }
      };

      const finish = (ok) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(Boolean(ok));
      };

      const onSilentResult = (rawPayload) => {
        const payload = parseNativePayload(rawPayload);
        if (!payload) return;
        if (payload.state && payload.state !== state) {
          if (typeof prevHandler === 'function') {
            prevHandler(rawPayload);
          }
          return;
        }
        if (payload.error) {
          finish(false);
          return;
        }
        const token = payload.access_token || payload.accessToken;
        if (token) {
          settled = true;
          cleanup();
          void this.completeGoogleOAuthToken(token)
            .then((res) => resolve(Boolean(res?.ok && this.getGoogleAccessToken())))
            .catch(() => resolve(false));
          return;
        }
        finish(false);
      };

      this.windowObj.__onAndroidGoogleOAuthResult = onSilentResult;
      timer = setTimeout(() => {
        const pending = parseNativePayload(nativeBridge.consumePendingResult?.());
        if (pending && (!pending.state || pending.state === state) && (pending.access_token || pending.accessToken)) {
          onSilentResult(pending);
          return;
        }
        finish(false);
      }, timeoutMs);

      try {
        nativeBridge.startSilentGoogleOAuth(silentUrl);
      } catch {
        finish(false);
      }
    });
  }

  async _tryHiddenIframeSilentGoogleRefresh(email, timeoutMs = 5000) {
    const doc = this.windowObj?.document || (typeof document !== 'undefined' ? document : null);
    if (
      !doc ||
      typeof doc.createElement !== 'function' ||
      !doc.body ||
      typeof doc.body.appendChild !== 'function' ||
      !this.windowObj ||
      typeof this.windowObj.addEventListener !== 'function'
    ) {
      return false;
    }

    const origin = this.windowObj?.location?.origin || '';
    if (!origin || origin === 'null' || !/^https?:/i.test(origin)) {
      return false;
    }
    const pathname = this.windowObj?.location?.pathname || '/';
    const baseDir = pathname.endsWith('/') ? pathname : pathname.replace(/[^/]*$/, '');
    const redirectUri = `${origin}${baseDir}oauth-callback.html`;
    const randomNonce =
      typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID().replace(/-/g, '')
        : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    const state = `web_silent_${randomNonce}`;
    const silentUrl = this._buildSilentGoogleOAuthUrl(email, state, redirectUri);
    if (!silentUrl) return false;

    let iframe = null;
    try {
      return await new Promise((resolve) => {
        let settled = false;
        let timer = null;

        const cleanup = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (this.windowObj && typeof this.windowObj.removeEventListener === 'function') {
            this.windowObj.removeEventListener('message', onMessage);
          }
          if (iframe) {
            try {
              iframe.onload = null;
              iframe.onerror = null;
              if (typeof iframe.remove === 'function') {
                iframe.remove();
              } else if (iframe.parentNode && typeof iframe.parentNode.removeChild === 'function') {
                iframe.parentNode.removeChild(iframe);
              }
            } catch {
              // ignore cleanup errors
            }
            iframe = null;
          }
        };

        const finish = (ok) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(Boolean(ok));
        };

        const completeToken = (token) => {
          settled = true;
          cleanup();
          void this.completeGoogleOAuthToken(token)
            .then((res) => resolve(Boolean(res?.ok && this.getGoogleAccessToken())))
            .catch(() => resolve(false));
        };

        const onMessage = (event) => {
          if (settled) return;
          if (event?.origin && origin && event.origin !== origin) return;
          const data = event?.data;
          if (!data || data.type !== 'audiobook_google_oauth') return;
          if (data.state && data.state !== state) return;
          if (data.access_token) {
            completeToken(data.access_token);
            return;
          }
          finish(false);
        };

        this.windowObj.addEventListener('message', onMessage);
        timer = setTimeout(() => finish(false), timeoutMs);

        iframe = doc.createElement('iframe');
        iframe.style.display = 'none';
        iframe.setAttribute?.('aria-hidden', 'true');
        iframe.setAttribute?.('tabindex', '-1');
        iframe.onload = () => {
          if (settled || !iframe) return;
          try {
            const hash = iframe.contentWindow?.location?.hash || '';
            const search = iframe.contentWindow?.location?.search || '';
            const raw = hash || search;
            if (raw && (raw.includes('access_token=') || raw.includes('error='))) {
              const params = new URLSearchParams(raw.replace(/^[?#]/, ''));
              const paramState = params.get('state') || '';
              if (!paramState || paramState === state) {
                const token = params.get('access_token');
                if (token) {
                  completeToken(token);
                } else {
                  finish(false);
                }
              }
            }
          } catch {
            // Cross-origin while on accounts.google.com; wait for redirect or timeout
          }
        };
        iframe.onerror = () => finish(false);
        iframe.src = silentUrl;
        doc.body.appendChild(iframe);
      });
    } catch {
      if (iframe) {
        try {
          if (typeof iframe.remove === 'function') iframe.remove();
          else if (iframe.parentNode?.removeChild) iframe.parentNode.removeChild(iframe);
        } catch {
          // ignore
        }
      }
      return false;
    }
  }

  /**
   * Attempts a silent background Google OAuth refresh across all platforms without opening a visible popup:
   * 1. Adopt a fresh (<50 min) token from Supabase cross-device settings if authenticated.
   * 2. On Tauri Desktop: `desktop_start_google_oauth` with `silent: true` (`prompt: 'none'`).
   * 3. On Android Capacitor: `AudiobookOAuthNative.startSilentGoogleOAuth` (offscreen WebView, 6s timeout).
   * 4. On Web / PWA / fallback: hidden `<iframe>` with `prompt=none` (5s timeout, safely cleaned up).
   * Deduplicates concurrent calls and applies a 60s cooldown after failed attempts.
   * @returns {Promise<boolean>}
   */
  async _trySilentGoogleRefresh({ force = false } = {}) {
    const hasDriveContext = Boolean(
      this.session?.auth_mode === 'google_oauth' ||
        this.getGoogleAccessToken() ||
        this.hasServerDriveRefresh ||
        this._hasStoredDriveFolder() ||
        this.needsDriveSyncReauth
    );
    if (!this._isOnline() || (!this.session?.user?.email && !this.hasServerDriveRefresh) || !hasDriveContext) {
      return false;
    }
    if (this._silentGoogleRefreshInFlight) {
      return this._silentGoogleRefreshInFlight;
    }
    if (
      !force &&
      this._lastSilentGoogleRefreshFailAt &&
      Date.now() - this._lastSilentGoogleRefreshFailAt < 60_000
    ) {
      return false;
    }

    const email = this.session?.user?.email || '';
    const prevToken = this.getGoogleAccessToken();
    const prevObtainedAt = Number(this.googleTokenObtainedAt || this.session?.googleTokenObtainedAt || 0);
    this._silentGoogleRefreshInFlight = (async () => {
      try {
        // 1. Server-side refresh token via google-drive-auth Edge Function (highest priority)
        if (this.isAuthenticated()) {
          const serverOk = await this.refreshGoogleTokenViaServer().catch(() => false);
          if (serverOk && this.getGoogleAccessToken()) {
            this._lastSilentGoogleRefreshFailAt = 0;
            return true;
          }
        }

        // 2. Check Supabase for a fresher cross-device Google token
        if (this.isAuthenticated() && this.fetchImpl) {
          await this._fetchMergedDriveFolderConfig(null).catch(() => null);
          const nextToken = this.getGoogleAccessToken();
          const nextObtainedAt = Number(this.googleTokenObtainedAt || this.session?.googleTokenObtainedAt || 0);
          if (
            nextToken &&
            !this.isGoogleTokenExpired() &&
            (nextToken !== prevToken || nextObtainedAt > prevObtainedAt)
          ) {
            this._lastSilentGoogleRefreshFailAt = 0;
            return true;
          }
        }

        // 3. Tauri Desktop silent WebView refresh
        if (this._isTauriEnvironment()) {
          const res = await this.signInWithGooglePopup({
            silent: true,
            forceRefresh: true,
            autoInteractiveOnSilentFail: false,
            hint: email
          });
          if (res?.ok && this.getGoogleAccessToken()) {
            this._lastSilentGoogleRefreshFailAt = 0;
            return true;
          }
          this._lastSilentGoogleRefreshFailAt = Date.now();
          return false;
        }

        // 4. Android Capacitor native silent WebView refresh (do NOT fall through to web iframe on Capacitor)
        if (this._isCapacitorEnvironment()) {
          if (typeof this.windowObj?.AudiobookOAuthNative?.startSilentGoogleOAuth === 'function') {
            const androidOk = await this._tryAndroidNativeSilentGoogleRefresh(email, 6000);
            if (androidOk && this.getGoogleAccessToken()) {
              this._lastSilentGoogleRefreshFailAt = 0;
              return true;
            }
          }
          this._lastSilentGoogleRefreshFailAt = Date.now();
          return false;
        }

        // 5. Web / PWA hidden iframe fallback
        const iframeOk = await this._tryHiddenIframeSilentGoogleRefresh(email, 5000);
        if (iframeOk && this.getGoogleAccessToken()) {
          this._lastSilentGoogleRefreshFailAt = 0;
          return true;
        }

        this._lastSilentGoogleRefreshFailAt = Date.now();
        return false;
      } catch {
        this._lastSilentGoogleRefreshFailAt = Date.now();
        return false;
      } finally {
        this._silentGoogleRefreshInFlight = null;
      }
    })();

    return this._silentGoogleRefreshInFlight;
  }

  async _driveFetch(url, init = {}) {
    const { _retriedSilentRefresh = false, silent = false, ...fetchInit } = init;
    let token = this.getGoogleAccessToken();
    const hasDriveContext = Boolean(
      this.session?.auth_mode === 'google_oauth' ||
        token ||
        this.hasServerDriveRefresh ||
        this._hasStoredDriveFolder()
    );
    if ((!token || this.isGoogleTokenExpired()) && hasDriveContext) {
      const refreshed = await this._trySilentGoogleRefresh().catch(() => false);
      if (refreshed) {
        token = this.getGoogleAccessToken();
      }
    }
    if (!token || this.isGoogleTokenExpired() || !this.fetchImpl || !this._isOnline()) {
      return { res: null, forbidden: false, unauthorized: false, text: '' };
    }
    try {
      const res = await this.fetchImpl(url, {
        ...fetchInit,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(fetchInit.headers || {})
        }
      });
      if (res.status === 401) {
        if (!_retriedSilentRefresh) {
          const refreshed = await this._trySilentGoogleRefresh().catch(() => false);
          if (refreshed && this.getGoogleAccessToken() && !this.isGoogleTokenExpired()) {
            return this._driveFetch(url, { ...fetchInit, silent, _retriedSilentRefresh: true });
          }
        }
        const text = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
        if (this.isAuthenticated()) {
          this._clearExpiredGoogleTokenInMemory();
        } else {
          this.needsDriveSyncReauth = true;
        }
        return { res, forbidden: false, unauthorized: true, text };
      }
      if (res.status === 403) {
        const text = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
        if (!text || /insufficientPermissions|insufficient|PERMISSION_DENIED|scope/i.test(text)) {
          if (!this.isAuthenticated()) {
            this.needsDriveSyncReauth = true;
            this.needsDriveConsent = true;
          } else if (!silent) {
            this.needsDriveConsent = true;
          }
        }
        return { res, forbidden: true, unauthorized: false, text };
      }
      return { res, forbidden: false, unauthorized: false, text: '' };
    } catch {
      return { res: null, forbidden: false, unauthorized: false, text: '' };
    }
  }

  async _findDriveSyncFileMeta({ silent = false } = {}) {
    const token = this.getGoogleAccessToken();
    if (!token || this.isGoogleTokenExpired() || !this.fetchImpl || !this._isOnline()) {
      return null;
    }

    if (this.driveSyncFileId) {
      try {
        const { res, forbidden, unauthorized } = await this._driveFetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(this.driveSyncFileId)}?fields=id,name,modifiedTime`,
          { silent }
        );
        if (forbidden || unauthorized) return null;
        if (res?.ok) {
          const meta = await res.json();
          if (meta?.id) return meta;
        }
        if (res?.status === 404) {
          this.driveSyncFileId = null;
        }
      } catch {
        // Fall through to list query
      }
    }

    const query = encodeURIComponent(`name='${DRIVE_SYNC_FILENAME}' and trashed=false`);
    const listUrl = `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${query}&fields=files(id,name,modifiedTime)&pageSize=1`;
    try {
      const { res, forbidden, unauthorized } = await this._driveFetch(listUrl, { silent });
      if (forbidden || unauthorized || !res?.ok) return null;
      const data = await res.json();
      const file = Array.isArray(data?.files) ? data.files[0] : null;
      if (file?.id) {
        this.driveSyncFileId = file.id;
      }
      return file || null;
    } catch {
      return null;
    }
  }

  async _readDriveSyncPayload({ force = false } = {}) {
    const token = this.getGoogleAccessToken();
    if (!token || this.isGoogleTokenExpired() || !this.fetchImpl || !this._isOnline()) {
      return { exists: false, changed: false, payload: null, modifiedTime: null };
    }

    const silent = this.isAuthenticated();
    const meta = await this._findDriveSyncFileMeta({ silent });
    if (this.needsDriveSyncReauth) {
      return { exists: false, changed: false, payload: null, modifiedTime: null };
    }
    if (!meta?.id) {
      return { exists: false, changed: false, payload: null, modifiedTime: null };
    }

    if (
      !force &&
      meta.modifiedTime &&
      this.lastDriveSyncModifiedTime &&
      meta.modifiedTime === this.lastDriveSyncModifiedTime &&
      this._lastDrivePayload
    ) {
      return {
        exists: true,
        changed: false,
        payload: this._lastDrivePayload,
        modifiedTime: meta.modifiedTime
      };
    }

    try {
      const { res, forbidden, unauthorized } = await this._driveFetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(meta.id)}?alt=media`,
        { silent }
      );
      if (forbidden || unauthorized || !res?.ok) {
        return {
          exists: true,
          changed: false,
          payload: this._lastDrivePayload || null,
          modifiedTime: null
        };
      }
      const rawText = typeof res.text === 'function' ? await res.text() : '';
      const parsed = rawText ? JSON.parse(rawText) : (typeof res.json === 'function' ? await res.json() : null);
      const payload = normalizeDriveSyncPayload(parsed);
      this._lastDrivePayload = payload;
      this.lastDriveSyncModifiedTime = meta.modifiedTime || new Date().toISOString();
      return {
        exists: true,
        changed: true,
        payload,
        modifiedTime: this.lastDriveSyncModifiedTime
      };
    } catch {
      return {
        exists: true,
        changed: false,
        payload: this._lastDrivePayload || null,
        modifiedTime: null
      };
    }
  }

  async _writeDriveSyncPayload(buildDeltaFn) {
    const task = this._driveWriteQueue.then(async () => {
      const token = this.getGoogleAccessToken();
      if (!token || this.isGoogleTokenExpired() || !this.fetchImpl || !this._isOnline()) {
        return null;
      }

      const silent = this.isAuthenticated();
      const remoteState = await this._readDriveSyncPayload({ force: true });
      if (this.needsDriveSyncReauth) {
        return null;
      }

      const remotePayload = remoteState.payload || createEmptyDriveSyncPayload();
      const delta = typeof buildDeltaFn === 'function' ? buildDeltaFn(remotePayload) : buildDeltaFn;
      if (!delta) return remotePayload;

      const merged = mergeDriveSyncPayloads(remotePayload, delta);
      const boundary = `audiobook_sync_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const metadata = this.driveSyncFileId
        ? { name: DRIVE_SYNC_FILENAME }
        : { name: DRIVE_SYNC_FILENAME, parents: ['appDataFolder'] };

      const multipartBody =
        `--${boundary}\r\n` +
        'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
        `${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\n` +
        'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
        `${JSON.stringify(merged)}\r\n` +
        `--${boundary}--`;

      const uploadUrl = this.driveSyncFileId
        ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(this.driveSyncFileId)}?uploadType=multipart&fields=id,modifiedTime`
        : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime';

      const { res, forbidden, unauthorized } = await this._driveFetch(uploadUrl, {
        method: this.driveSyncFileId ? 'PATCH' : 'POST',
        headers: {
          'Content-Type': `multipart/related; boundary=${boundary}`
        },
        body: multipartBody,
        silent
      });

      if (forbidden || unauthorized || !res?.ok) {
        return null;
      }

      try {
        const resData = typeof res.json === 'function' ? await res.json() : null;
        if (resData?.id) this.driveSyncFileId = resData.id;
        this.lastDriveSyncModifiedTime = resData?.modifiedTime || new Date().toISOString();
      } catch {
        this.lastDriveSyncModifiedTime = new Date().toISOString();
      }
      this._lastDrivePayload = merged;
      return merged;
    });

    this._driveWriteQueue = task.catch(() => null);
    return task;
  }

  _computeLatestActivePlayback({ devices = [], progress = {}, driveFolder = null, library = [] } = {}) {
    const byKey = new Map();
    const byTitle = new Map();
    const normalizeTitle = (t) => String(t || '').trim().toLowerCase().replace(/\s+/g, ' ');
    for (const book of Array.isArray(library) ? library : []) {
      if (book?.bookKey) byKey.set(book.bookKey, book);
      const nt = normalizeTitle(book?.title);
      if (nt && !byTitle.has(nt)) byTitle.set(nt, book);
    }

    const candidates = [];

    for (const dev of Array.isArray(devices) ? devices : []) {
      if (!dev || typeof dev !== 'object') continue;
      let bookKey = String(dev.currentBookKey || dev.activeBookKey || '').trim() || null;
      let bookTitle = String(dev.activeBookTitle || '').trim();
      const matched =
        (bookKey && byKey.get(bookKey)) ||
        (bookTitle && byTitle.get(normalizeTitle(bookTitle))) ||
        null;
      if (!bookKey && matched?.bookKey) bookKey = matched.bookKey;
      if (!bookTitle && matched?.title) bookTitle = matched.title;
      if (!bookKey && !bookTitle) continue;

      let updatedAt = dev.lastSeenAt || dev.updatedAt || dev.lastPlayedAt || null;
      let ts = toEpochMs(updatedAt);
      let chapterIndex = Number(dev.currentChapterIndex ?? dev.chapterIndex ?? 0);
      let positionSec = Number(dev.currentPositionSec ?? dev.positionSec ?? 0);

      if (bookKey && progress && progress[bookKey]) {
        const prog = progress[bookKey];
        const progTs = toEpochMs(prog.clientUpdatedAt || prog.updatedAt || prog.lastPlayedAt);
        if (progTs > ts && (!prog.deviceId || prog.deviceId === dev.deviceId)) {
          chapterIndex = Number(prog.chapterIndex ?? chapterIndex);
          positionSec = Number(prog.positionSec ?? positionSec);
          updatedAt = prog.clientUpdatedAt || prog.updatedAt || prog.lastPlayedAt || updatedAt;
          ts = progTs;
        }
      }

      candidates.push({
        source: 'device',
        bookKey,
        bookTitle,
        chapterIndex: Number.isFinite(chapterIndex) ? chapterIndex : 0,
        positionSec: Number.isFinite(positionSec) ? positionSec : 0,
        isPlaying: Boolean(dev.isPlaying),
        updatedAt,
        ts,
        deviceId: dev.deviceId || null,
        deviceName: dev.deviceName || null
      });
    }

    if (progress && typeof progress === 'object') {
      for (const [key, prog] of Object.entries(progress)) {
        if (!prog || typeof prog !== 'object') continue;
        const bookKey = String(prog.bookKey || key || '').trim() || null;
        const matched = bookKey ? byKey.get(bookKey) : null;
        const bookTitle = String(prog.bookTitle || matched?.title || '').trim();
        if (!bookKey && !bookTitle) continue;
        const updatedAt = prog.clientUpdatedAt || prog.updatedAt || prog.lastPlayedAt || null;
        const chapterIndex = Number(prog.chapterIndex ?? 0);
        const positionSec = Number(prog.positionSec ?? 0);
        candidates.push({
          source: 'progress',
          bookKey,
          bookTitle,
          chapterIndex: Number.isFinite(chapterIndex) ? chapterIndex : 0,
          positionSec: Number.isFinite(positionSec) ? positionSec : 0,
          isPlaying: false,
          updatedAt,
          ts: toEpochMs(updatedAt),
          deviceId: prog.deviceId || null,
          deviceName: prog.deviceName || null
        });
      }
    }

    if (driveFolder && typeof driveFolder === 'object' && driveFolder.lastActiveBookKey) {
      const bookKey = String(driveFolder.lastActiveBookKey).trim();
      if (bookKey) {
        const matched = byKey.get(bookKey);
        const prog = progress?.[bookKey];
        const updatedAt = prog?.clientUpdatedAt || driveFolder.updatedAt || null;
        candidates.push({
          source: 'driveFolder',
          bookKey,
          bookTitle: String(matched?.title || '').trim(),
          chapterIndex: Number.isFinite(Number(prog?.chapterIndex)) ? Number(prog.chapterIndex) : 0,
          positionSec: Number.isFinite(Number(prog?.positionSec)) ? Number(prog.positionSec) : 0,
          isPlaying: false,
          updatedAt,
          ts: toEpochMs(updatedAt),
          deviceId: prog?.deviceId || null,
          deviceName: prog?.deviceName || null
        });
      }
    }

    if (candidates.length === 0) return null;

    const maxTs = Math.max(...candidates.map((c) => c.ts || 0), 0);
    const RECENT_PLAYING_WINDOW_MS = 30 * 60 * 1000;
    const recentPlaying = candidates.filter(
      (c) => c.isPlaying && (c.ts === 0 || maxTs === 0 || maxTs - c.ts <= RECENT_PLAYING_WINDOW_MS)
    );
    const pool = recentPlaying.length > 0 ? recentPlaying : candidates;

    pool.sort((a, b) => {
      if ((b.ts || 0) !== (a.ts || 0)) return (b.ts || 0) - (a.ts || 0);
      if (Boolean(b.isPlaying) !== Boolean(a.isPlaying)) return b.isPlaying ? 1 : -1;
      if ((b.source === 'device') !== (a.source === 'device')) return b.source === 'device' ? 1 : -1;
      return (b.positionSec || 0) - (a.positionSec || 0);
    });

    const win = pool[0];
    return {
      bookKey: win.bookKey || null,
      bookTitle: win.bookTitle || '',
      chapterIndex: win.chapterIndex,
      positionSec: win.positionSec,
      isPlaying: Boolean(win.isPlaying),
      updatedAt: win.updatedAt || null,
      deviceId: win.deviceId || null,
      deviceName: win.deviceName || null
    };
  }

  /**
   * Checks Google Drive appDataFolder modifiedTime (lightweight metadata check first)
   * and Supabase if authenticated, returning merged cloud state.
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<{ changed: boolean, library: object[], progress: Record<string, object>, devices: object[], driveFolder: object|null, latestActivePlayback: object|null }>}
   */
  async pullCloudSnapshot({ force = false } = {}) {
    if (this._isOnline() && this.session?.user?.email && !this.isAuthenticated()) {
      await this._ensureSupabaseSessionForGoogleUser(
        this.session.user.email,
        this.session.user.user_metadata || {}
      ).catch(() => null);
    }

    const localProgress = this.offlineQueue.getAllLocalProgress();
    if (!this._isOnline() || !this.hasCloudSyncAuth()) {
      const devices = this._lastLocalDeviceState ? [this._lastLocalDeviceState] : [];
      return {
        changed: false,
        library: [],
        progress: localProgress,
        devices,
        driveFolder: null,
        latestActivePlayback: this._computeLatestActivePlayback({
          devices,
          progress: localProgress,
          driveFolder: null,
          library: []
        })
      };
    }

    let driveResult = { exists: false, changed: false, payload: this._lastDrivePayload, modifiedTime: null };
    if (this.hasDriveSyncToken()) {
      driveResult = await this._readDriveSyncPayload({ force });
    }

    if (!force && !driveResult.changed && !this.isAuthenticated()) {
      const cached = driveResult.payload || this._lastDrivePayload;
      const library = cached ? Object.values(cached.library || {}) : [];
      const progress = { ...(cached?.progress || {}), ...localProgress };
      const devices = cached
        ? Object.values(cached.devices || {})
            .map((d) => normalizeDeviceRecord(d, this.deviceId))
            .filter(Boolean)
        : [];
      const driveFolder = cached?.driveFolder || null;
      return {
        changed: false,
        library,
        progress,
        devices,
        driveFolder,
        latestActivePlayback: this._computeLatestActivePlayback({
          devices,
          progress,
          driveFolder,
          library
        })
      };
    }

    if (this.isAuthenticated()) {
      await this.refreshSupabaseSessionIfNeeded().catch(() => null);
    }

    const [library, progress, devices, driveFolder] = await Promise.all([
      this._fetchMergedLibraryItems(driveResult.payload),
      this._fetchMergedProgress(driveResult.payload),
      this._fetchMergedDevices(driveResult.payload),
      this._fetchMergedDriveFolderConfig(driveResult.payload)
    ]);

    return {
      changed: Boolean(driveResult.changed || this.isAuthenticated() || force),
      library,
      progress,
      devices,
      driveFolder,
      latestActivePlayback: this._computeLatestActivePlayback({
        devices,
        progress,
        driveFolder,
        library
      })
    };
  }

  /**
   * Pushes a playback progress checkpoint to Supabase /rest/v1/audiobook_progress
   * or Google Drive appDataFolder, falling back to OfflineSyncQueue when offline.
   * @param {object} checkpoint
   * @returns {Promise<{ synced: boolean, queued: boolean, record: object }>}
   */
  async pushProgress(checkpoint) {
    const stamped = {
      ...checkpoint,
      deviceId: checkpoint.deviceId || this.deviceId,
      deviceName: checkpoint.deviceName || this.deviceName,
      clientUpdatedAt: checkpoint.clientUpdatedAt || new Date().toISOString()
    };

    this.offlineQueue.saveLocalProgress(stamped.bookKey, stamped);

    if (!this._isOnline() || !this.hasCloudSyncAuth()) {
      const queuedRecord = this.offlineQueue.enqueueProgress(stamped);
      return { synced: false, queued: true, record: queuedRecord };
    }

    try {
      let synced = false;
      if (this.isAuthenticated()) {
        const row = {
          user_id: this.session.user.id,
          book_key: stamped.bookKey,
          chapter_index: Number(stamped.chapterIndex ?? 0),
          position_sec: Number(stamped.positionSec ?? 0),
          playback_rate: Number(stamped.playbackRate ?? 1),
          is_finished: Boolean(stamped.completed ?? stamped.isFinished),
          device_id: stamped.deviceId,
          device_name: stamped.deviceName,
          client_updated_at: stamped.clientUpdatedAt
        };

        await this._rest('audiobook_progress?on_conflict=user_id,book_key', {
          method: 'POST',
          headers: {
            Prefer: 'resolution=merge-duplicates,return=representation'
          },
          body: row
        });
        synced = true;
      } else if (this.hasDriveSyncToken()) {
        const written = await this._writeDriveSyncPayload({
          progress: { [stamped.bookKey]: stamped }
        });
        synced = Boolean(written);
      }

      if (synced) {
        this.offlineQueue.clearFlushed(stamped.bookKey, stamped.clientUpdatedAt);
        return { synced: true, queued: false, record: stamped };
      }

      const queuedRecord = this.offlineQueue.enqueueProgress(stamped);
      return { synced: false, queued: true, record: queuedRecord };
    } catch {
      const queuedRecord = this.offlineQueue.enqueueProgress(stamped);
      return { synced: false, queued: true, record: queuedRecord };
    }
  }

  async _fetchMergedProgress(preloadedDrivePayload = undefined) {
    const localMap = this.offlineQueue.getAllLocalProgress();
    if (!this._isOnline() || !this.hasCloudSyncAuth()) {
      return localMap;
    }

    const merged = { ...localMap };

    if (this.isAuthenticated()) {
      try {
        const rows = await this._rest(
          'audiobook_progress?select=*&order=client_updated_at.desc'
        );
        for (const row of Array.isArray(rows) ? rows : []) {
          const remote = mapProgressRowToClient(row);
          if (!remote?.bookKey) continue;
          const winner = resolveProgressConflict(merged[remote.bookKey], remote);
          if (winner) {
            merged[remote.bookKey] = winner;
            this.offlineQueue.saveLocalProgress(remote.bookKey, winner);
          }
        }
      } catch {
        // Keep local/Drive results
      }
    }

    if (preloadedDrivePayload !== undefined ? Boolean(preloadedDrivePayload) : this.hasDriveSyncToken()) {
      try {
        const drivePayload =
          preloadedDrivePayload !== undefined
            ? preloadedDrivePayload
            : (await this._readDriveSyncPayload()).payload;
        if (drivePayload?.progress && typeof drivePayload.progress === 'object') {
          for (const [bookKey, remote] of Object.entries(drivePayload.progress)) {
            const normalized = mapProgressRowToClient({ ...remote, bookKey: remote?.bookKey || bookKey });
            if (!normalized?.bookKey) continue;
            const winner = resolveProgressConflict(merged[normalized.bookKey], normalized);
            if (winner) {
              merged[normalized.bookKey] = winner;
              this.offlineQueue.saveLocalProgress(normalized.bookKey, winner);
            }
          }
        }
      } catch {
        // Keep local/Supabase results
      }
    }

    return merged;
  }

  /**
   * Fetches all progress records from Supabase and/or Drive appDataFolder and reconciles them
   * with local records via resolveProgressConflict so newer offline positions are never overwritten.
   * @returns {Promise<Record<string, object>>}
   */
  async fetchAllProgress() {
    return this._fetchMergedProgress();
  }

  /**
   * Saves a bookmark locally and pushes it to Supabase /rest/v1/audiobook_bookmarks or Drive appDataFolder.
   * @param {string} bookKey
   * @param {object} bookmark
   * @returns {Promise<{ synced: boolean, queued: boolean, bookmark: object }>}
   */
  async saveBookmark(bookKey, bookmark) {
    const savedLocal = this.offlineQueue.saveLocalBookmark(bookKey, bookmark, true);

    if (!this._isOnline() || !this.hasCloudSyncAuth()) {
      return { synced: false, queued: true, bookmark: savedLocal };
    }

    try {
      let synced = false;
      if (this.isAuthenticated()) {
        await this._rest('audiobook_bookmarks', {
          method: 'POST',
          headers: {
            Prefer: 'return=representation'
          },
          body: {
            user_id: this.session.user.id,
            book_key: savedLocal.bookKey,
            chapter_index: savedLocal.chapterIndex,
            position_sec: savedLocal.positionSec,
            label: savedLocal.label || '',
            note: savedLocal.note || '',
            client_updated_at: savedLocal.clientUpdatedAt
          }
        });
        synced = true;
      } else if (this.hasDriveSyncToken()) {
        const written = await this._writeDriveSyncPayload({
          bookmarks: [savedLocal]
        });
        synced = Boolean(written);
      }

      if (synced) {
        this.offlineQueue.clearFlushedBookmark(savedLocal.id);
        return { synced: true, queued: false, bookmark: savedLocal };
      }
      return { synced: false, queued: true, bookmark: savedLocal };
    } catch {
      return { synced: false, queued: true, bookmark: savedLocal };
    }
  }

  /**
   * Fetches bookmarks for a book from Supabase / Drive appDataFolder and merges local bookmarks.
   * @param {string} [bookKey]
   * @returns {Promise<object[]>}
   */
  async fetchBookmarks(bookKey) {
    const localList = bookKey ? this.offlineQueue.getLocalBookmarks(bookKey) : [];
    if (!this._isOnline() || !this.hasCloudSyncAuth()) {
      return localList;
    }

    const remoteList = [];

    if (this.isAuthenticated()) {
      try {
        const query = bookKey
          ? `audiobook_bookmarks?book_key=eq.${encodeURIComponent(bookKey)}&select=*&order=position_sec.asc`
          : 'audiobook_bookmarks?select=*&order=created_at.desc';
        const rows = await this._rest(query);
        remoteList.push(...(Array.isArray(rows) ? rows : []).map(mapBookmarkRowToClient).filter(Boolean));
      } catch {
        // Keep other sources
      }
    }

    if (this.hasDriveSyncToken()) {
      try {
        const { payload } = await this._readDriveSyncPayload();
        const driveBookmarks = Array.isArray(payload?.bookmarks) ? payload.bookmarks : [];
        for (const bm of driveBookmarks) {
          if (!bookKey || bm.bookKey === bookKey) {
            remoteList.push(bm);
          }
        }
      } catch {
        // Keep other sources
      }
    }

    const seen = new Set();
    const combined = [];
    for (const bm of [...remoteList, ...localList]) {
      const dedupeKey = bm.id || `${bm.bookKey}:${bm.chapterIndex}:${Math.round(bm.positionSec)}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      combined.push(bm);
    }
    return combined.sort((a, b) => a.positionSec - b.positionSec);
  }

  /**
   * Actively removes stale duplicate device_id rows from Supabase `audiobook_devices`
   * and/or Google Drive `appDataFolder.devices`.
   * @param {string[]} staleDeviceIds
   * @param {{ pruneSupabase?: boolean, pruneDrive?: boolean }} [options]
   * @returns {Promise<number>}
   */
  async _pruneStaleDevices(staleDeviceIds = [], { pruneSupabase = true, pruneDrive = true } = {}) {
    const cleanIds = Array.from(
      new Set(
        (Array.isArray(staleDeviceIds) ? staleDeviceIds : [])
          .map((id) => String(id || '').trim())
          .filter((id) => id && id !== this.deviceId)
      )
    );
    if (cleanIds.length === 0 || !this._isOnline() || !this.hasCloudSyncAuth()) {
      return 0;
    }

    if (pruneSupabase && this.isAuthenticated() && this.session?.user?.id) {
      const userId = encodeURIComponent(this.session.user.id);
      const chunkSize = 50;
      for (let i = 0; i < cleanIds.length; i += chunkSize) {
        const chunk = cleanIds.slice(i, i + chunkSize);
        const filter =
          chunk.length === 1
            ? `device_id=eq.${encodeURIComponent(chunk[0])}`
            : `device_id=in.(${chunk.map((id) => `"${encodeURIComponent(id)}"`).join(',')})`;
        await this._rest(`audiobook_devices?user_id=eq.${userId}&${filter}`, {
          method: 'DELETE'
        }).catch(() => null);
      }
    }

    if (pruneDrive && this.hasDriveSyncToken()) {
      await this._writeDriveSyncPayload({
        deleteDeviceIds: cleanIds,
        currentDeviceId: this.deviceId
      }).catch(() => null);
    }

    return cleanIds.length;
  }

  /**
   * Registers or updates this device in Supabase /rest/v1/audiobook_devices and/or Drive appDataFolder.
   * @param {object} [deviceState]
   * @returns {Promise<object|null>}
   */
  async registerDevice(deviceState = {}) {
    const currentBookKey = deviceState.activeBookKey ?? deviceState.currentBookKey ?? null;
    const currentChapterIndex = Number(
      deviceState.chapterIndex ?? deviceState.currentChapterIndex ?? 0
    );
    const currentPositionSec = Number(
      deviceState.positionSec ?? deviceState.currentPositionSec ?? 0
    );
    const lastSeenAt = deviceState.lastSeenAt || new Date().toISOString();
    const isPlaying = Boolean(deviceState.isPlaying);
    const isActivePlayer = Boolean(deviceState.isActivePlayer ?? isPlaying);
    const keepalive = deviceState.keepalive === true;

    const normalizedLocal = normalizeDeviceRecord(
      {
        deviceId: this.deviceId,
        deviceName: deviceState.deviceName || this.deviceName,
        platform: deviceState.platform || this.platform,
        activeBookKey: currentBookKey,
        currentBookKey,
        activeBookTitle: deviceState.activeBookTitle || '',
        chapterIndex: currentChapterIndex,
        currentChapterIndex,
        positionSec: currentPositionSec,
        currentPositionSec,
        durationSec: Number(deviceState.durationSec ?? 0),
        isPlaying,
        isActivePlayer,
        lastSeenAt
      },
      this.deviceId
    );
    this._lastLocalDeviceState = normalizedLocal;

    if (!this._isOnline() || !this.hasCloudSyncAuth()) {
      return null;
    }

    let supabaseResult = null;
    let staleFromSupabase = [];
    if (this.isAuthenticated()) {
      const payload = {
        user_id: this.session.user.id,
        device_id: this.deviceId,
        device_name: normalizedLocal.deviceName,
        platform: normalizedLocal.platform,
        is_active_player: isActivePlayer,
        is_playing: isPlaying,
        current_book_key: currentBookKey,
        current_chapter_index: currentChapterIndex,
        current_position_sec: currentPositionSec,
        last_seen_at: lastSeenAt
      };
      try {
        supabaseResult = await this._rest('audiobook_devices?on_conflict=user_id,device_id', {
          method: 'POST',
          headers: {
            Prefer: 'resolution=merge-duplicates,return=representation'
          },
          body: payload,
          ...(keepalive ? { keepalive: true } : {})
        });
      } catch {
        // Still attempt Drive sync if available
      }

      const shouldScanAndroidDupes =
        !keepalive &&
        normalizedLocal.platform === 'android' &&
        (deviceState.pruneDuplicates === true ||
          this._androidDevicesPrunedForUserId !== this.session.user.id);
      if (shouldScanAndroidDupes) {
        this._androidDevicesPrunedForUserId = this.session.user.id;
        try {
          const rows = await this._rest('audiobook_devices?select=*&order=last_seen_at.desc');
          const normalizedRows = (Array.isArray(rows) ? rows : [])
            .map((row) => normalizeDeviceRecord(row, this.deviceId))
            .filter(Boolean);
          const { staleDeviceIds } = deduplicateDevicesWithStaleIds(
            [normalizedLocal, ...normalizedRows],
            this.deviceId
          );
          staleFromSupabase = staleDeviceIds;
          if (staleFromSupabase.length > 0) {
            await this._pruneStaleDevices(staleFromSupabase, {
              pruneSupabase: true,
              pruneDrive: false
            });
          }
        } catch {
          // Best-effort duplicate cleanup
        }
      }
    }

    let driveResult = null;
    if (this.hasDriveSyncToken()) {
      driveResult = await this._writeDriveSyncPayload({
        devices: {
          [this.deviceId]: normalizedLocal
        },
        ...(staleFromSupabase.length > 0 ? { deleteDeviceIds: staleFromSupabase } : {}),
        currentDeviceId: this.deviceId
      }).catch(() => null);
    }

    if (!supabaseResult && !driveResult) return null;
    return supabaseResult || normalizedLocal;
  }

  async _fetchMergedDevices(preloadedDrivePayload = undefined) {
    if (!this._isOnline() || !this.hasCloudSyncAuth()) {
      return [
        this._lastLocalDeviceState || {
          deviceId: this.deviceId,
          deviceName: this.deviceName,
          platform: this.platform,
          isCurrentDevice: true
        }
      ];
    }

    const byId = new Map();
    const supaDeviceIds = new Set();
    const driveDeviceIds = new Set();

    if (this.isAuthenticated()) {
      try {
        const rows = await this._rest('audiobook_devices?select=*&order=last_seen_at.desc');
        for (const row of Array.isArray(rows) ? rows : []) {
          const normalized = normalizeDeviceRecord(row, this.deviceId);
          if (normalized) {
            supaDeviceIds.add(normalized.deviceId);
            byId.set(normalized.deviceId, normalized);
          }
        }
      } catch {
        // Continue with Drive/local
      }
    }

    if (preloadedDrivePayload !== undefined ? Boolean(preloadedDrivePayload) : this.hasDriveSyncToken()) {
      try {
        const drivePayload =
          preloadedDrivePayload !== undefined
            ? preloadedDrivePayload
            : (await this._readDriveSyncPayload()).payload;
        if (drivePayload?.devices && typeof drivePayload.devices === 'object') {
          for (const rawDev of Object.values(drivePayload.devices)) {
            const normalized = normalizeDeviceRecord(rawDev, this.deviceId);
            if (!normalized) continue;
            driveDeviceIds.add(normalized.deviceId);
            const existing = byId.get(normalized.deviceId);
            if (!existing || toEpochMs(normalized.lastSeenAt) >= toEpochMs(existing.lastSeenAt)) {
              byId.set(normalized.deviceId, {
                ...(existing || {}),
                ...normalized,
                activeBookTitle: normalized.activeBookTitle || existing?.activeBookTitle || '',
                durationSec: normalized.durationSec || existing?.durationSec || 0
              });
            }
          }
        }
      } catch {
        // Keep Supabase results
      }
    }

    const { devices: dedupedDevices, staleDeviceIds } = deduplicateDevicesWithStaleIds(
      Array.from(byId.values()),
      this.deviceId
    );

    if (staleDeviceIds.length > 0) {
      const supaStale = staleDeviceIds.filter((id) => supaDeviceIds.has(id));
      const driveStale = staleDeviceIds.filter((id) => driveDeviceIds.has(id));
      await this._pruneStaleDevices(staleDeviceIds, {
        pruneSupabase: supaStale.length > 0,
        pruneDrive: driveStale.length > 0
      }).catch(() => null);
    }

    return dedupedDevices;
  }

  /**
   * Lists connected devices on this account from Supabase and/or Google Drive appDataFolder.
   * @returns {Promise<object[]>}
   */
  async fetchDevices() {
    return this._fetchMergedDevices();
  }

  /**
   * Persists the linked Google Drive folder configuration across Supabase and/or Drive appDataFolder,
   * safely enveloping fresh Google OAuth token metadata for cross-device adoption.
   * @param {{ folderId?: string, folderName?: string, lastActiveBookKey?: string|null, updatedAt?: string, googleAccessToken?: string, googleTokenObtainedAt?: number }} [config]
   * @returns {Promise<{ folderId: string, folderName: string, lastActiveBookKey: string|null, updatedAt: string }|null>}
   */
  async syncDriveFolderConfig({
    folderId = '',
    folderName = '',
    lastActiveBookKey = null,
    updatedAt,
    googleAccessToken,
    googleTokenObtainedAt
  } = {}) {
    const cleanConfig = {
      folderId: String(folderId || '').trim(),
      folderName: String(folderName || '').trim(),
      lastActiveBookKey: lastActiveBookKey || null,
      updatedAt: updatedAt || new Date().toISOString()
    };

    if (!this._isOnline() || !this.hasCloudSyncAuth()) {
      return null;
    }

    const tokenToSync =
      typeof googleAccessToken === 'string'
        ? googleAccessToken.trim()
        : (this.getGoogleAccessToken() || '');
    const rawObtainedAt = Number(
      googleTokenObtainedAt ||
      this.googleTokenObtainedAt ||
      this.session?.googleTokenObtainedAt ||
      0
    );
    const obtainedAtToSync = tokenToSync
      ? (Number.isFinite(rawObtainedAt) && rawObtainedAt > 0 ? rawObtainedAt : Date.now())
      : 0;
    const isFreshToken = Boolean(
      tokenToSync &&
      obtainedAtToSync > 0 &&
      Date.now() - obtainedAtToSync < GOOGLE_TOKEN_SYNC_MAX_AGE_MS
    );

    const encodedFolderName = encodeDriveFolderNameEnvelope({
      folderName: cleanConfig.folderName,
      googleAccessToken: isFreshToken ? tokenToSync : '',
      googleTokenObtainedAt: isFreshToken ? obtainedAtToSync : 0
    });

    let supaSaved = false;
    if (this.isAuthenticated()) {
      try {
        await this._rest('audiobook_user_settings?on_conflict=user_id', {
          method: 'POST',
          headers: {
            Prefer: 'resolution=merge-duplicates,return=representation'
          },
          body: {
            user_id: this.session.user.id,
            drive_folder_id: cleanConfig.folderId,
            drive_folder_name: encodedFolderName,
            last_active_book_key: cleanConfig.lastActiveBookKey,
            updated_at: cleanConfig.updatedAt
          }
        });
        supaSaved = true;
      } catch (err) {
        const msg = String(err?.message || '');
        if (/PGRST204|column/i.test(msg)) {
          try {
            await this._rest('audiobook_user_settings?on_conflict=user_id', {
              method: 'POST',
              headers: {
                Prefer: 'resolution=merge-duplicates,return=representation'
              },
              body: {
                user_id: this.session.user.id,
                drive_folder_id: cleanConfig.folderId,
                last_active_book_key: cleanConfig.lastActiveBookKey,
                updated_at: cleanConfig.updatedAt
              }
            });
            supaSaved = true;
          } catch {
            // Continue to Drive appDataFolder
          }
        }
      }
    }

    let driveSaved = false;
    if (this.hasDriveSyncToken()) {
      const drivePayloadConfig = isFreshToken
        ? {
            ...cleanConfig,
            googleAccessToken: tokenToSync,
            googleTokenObtainedAt: obtainedAtToSync
          }
        : cleanConfig;
      const written = await this._writeDriveSyncPayload({
        driveFolder: drivePayloadConfig
      }).catch(() => null);
      driveSaved = Boolean(written);
    }

    if (!supaSaved && !driveSaved) return null;
    return cleanConfig;
  }

  async _fetchMergedDriveFolderConfig(preloadedDrivePayload = undefined) {
    if (!this._isOnline() || !this.hasCloudSyncAuth()) {
      return null;
    }

    let supaConfig = null;
    let supaTokenInfo = null;
    if (this.isAuthenticated()) {
      try {
        const rows = await this._rest('audiobook_user_settings?select=*&limit=1');
        const row = Array.isArray(rows) ? rows[0] : null;
        if (row) {
          const decoded = decodeDriveFolderNameEnvelope(row.drive_folder_name);
          supaConfig = {
            folderId: String(row.drive_folder_id || ''),
            folderName: decoded.folderName,
            lastActiveBookKey: row.last_active_book_key || null,
            updatedAt: row.updated_at || null
          };
          if (decoded.googleAccessToken && decoded.googleTokenObtainedAt > 0) {
            supaTokenInfo = {
              googleAccessToken: decoded.googleAccessToken,
              googleTokenObtainedAt: decoded.googleTokenObtainedAt
            };
          }
        }
      } catch {
        // Continue to Drive
      }
    }

    let driveConfig = null;
    let driveTokenInfo = null;
    if (preloadedDrivePayload !== undefined ? Boolean(preloadedDrivePayload) : this.hasDriveSyncToken()) {
      try {
        const drivePayload =
          preloadedDrivePayload !== undefined
            ? preloadedDrivePayload
            : (await this._readDriveSyncPayload()).payload;
        if (drivePayload?.driveFolder && typeof drivePayload.driveFolder === 'object') {
          const decoded = decodeDriveFolderNameEnvelope(drivePayload.driveFolder.folderName);
          driveConfig = {
            folderId: String(drivePayload.driveFolder.folderId || ''),
            folderName: decoded.folderName,
            lastActiveBookKey: drivePayload.driveFolder.lastActiveBookKey || null,
            updatedAt: drivePayload.driveFolder.updatedAt || null
          };
          const dfToken =
            typeof drivePayload.driveFolder.googleAccessToken === 'string'
              ? drivePayload.driveFolder.googleAccessToken.trim()
              : decoded.googleAccessToken;
          const dfObtainedAt =
            Number(drivePayload.driveFolder.googleTokenObtainedAt || decoded.googleTokenObtainedAt || 0) || 0;
          if (dfToken && dfObtainedAt > 0) {
            driveTokenInfo = {
              googleAccessToken: dfToken,
              googleTokenObtainedAt: dfObtainedAt
            };
          }
        }
      } catch {
        // Ignore
      }
    }

    const tokenCandidates = [supaTokenInfo, driveTokenInfo].filter(
      (c) =>
        c &&
        c.googleAccessToken &&
        c.googleTokenObtainedAt > 0 &&
        Date.now() - c.googleTokenObtainedAt < GOOGLE_TOKEN_SYNC_MAX_AGE_MS
    );
    tokenCandidates.sort((a, b) => b.googleTokenObtainedAt - a.googleTokenObtainedAt);
    const freshestRemoteToken = tokenCandidates[0] || null;
    const localObtainedAt =
      Number(this.googleTokenObtainedAt || this.session?.googleTokenObtainedAt || 0) || 0;
    if (
      freshestRemoteToken &&
      freshestRemoteToken.googleTokenObtainedAt > localObtainedAt &&
      freshestRemoteToken.googleAccessToken !== this.getGoogleAccessToken()
    ) {
      this.setGoogleAccessToken(freshestRemoteToken.googleAccessToken, {
        obtainedAt: freshestRemoteToken.googleTokenObtainedAt,
        fromRemote: true
      });
    }

    if (!supaConfig && !driveConfig) return null;
    if (!supaConfig) return driveConfig;
    if (!driveConfig) return supaConfig;
    return toEpochMs(driveConfig.updatedAt) >= toEpochMs(supaConfig.updatedAt)
      ? driveConfig
      : supaConfig;
  }

  /**
   * Fetches the linked Google Drive folder configuration from Supabase and/or Drive appDataFolder.
   * @returns {Promise<{ folderId: string, folderName: string, lastActiveBookKey: string|null, updatedAt: string|null }|null>}
   */
  async fetchDriveFolderConfig() {
    return this._fetchMergedDriveFolderConfig();
  }

  /**
   * Normalizes a library item for cross-device cloud persistence (Supabase + Drive appDataFolder).
   * @param {object} item
   * @returns {object|null}
   */
  _normalizeLibraryItemForCloud(item) {
    return normalizeCloudBook(item, { deviceId: this.deviceId, deviceName: this.deviceName });
  }

  /**
   * Upserts normalized library items to Supabase /rest/v1/audiobook_library_items
   * and/or Google Drive appDataFolder, preserving Drive tracks and origin device metadata.
   * @param {object[]} items
   * @returns {Promise<object[]|null>}
   */
  async syncLibraryItems(items = []) {
    if (this._isOnline() && this.session?.user?.email && !this.isAuthenticated()) {
      await this._ensureSupabaseSessionForGoogleUser(
        this.session.user.email,
        this.session.user.user_metadata || {}
      ).catch(() => null);
    }

    if (!this._isOnline() || !this.hasCloudSyncAuth() || !Array.isArray(items) || items.length === 0) {
      return null;
    }

    const normalizedItems = items
      .map((item) => this._normalizeLibraryItemForCloud(item))
      .filter(Boolean);
    if (normalizedItems.length === 0) {
      return null;
    }

    const buildRows = (userId) =>
      normalizedItems.map((item) => ({
        user_id: userId,
        book_key: item.bookKey,
        title: item.title || 'Untitled',
        author: item.author || '',
        narrator: item.narrator || '',
        series: item.series || '',
        description: item.description || '',
        cover_url: item.coverUrl || '',
        sources: Array.isArray(item.sources) ? item.sources : [],
        drive_file_id: item.driveFileId || null,
        drive_folder_id: item.driveFolderId || null,
        total_duration_sec: Number(item.totalDurationSec ?? item.durationSec ?? 0),
        chapters_json: Array.isArray(item.chapters) ? item.chapters : [],
        metadata_json: {
          tracks: Array.isArray(item.tracks) ? item.tracks : [],
          coverDriveFileId: item.coverDriveFileId || '',
          driveFolderId: item.driveFolderId || '',
          ...(item.source ? { source: item.source } : {}),
          isPodcast: Boolean(item.isPodcast),
          mediaType: item.isPodcast ? 'podcast' : (item.mediaType || 'audiobook'),
          ...(item.feedUrl ? { feedUrl: item.feedUrl } : {}),
          ...(item.lastFeedRefreshAt ? { lastFeedRefreshAt: item.lastFeedRefreshAt } : {}),
          ...(item.isPodcast || (item.episodeProgress && Object.keys(item.episodeProgress).length > 0)
            ? { episodeProgress: item.episodeProgress || {} }
            : {}),
          ...(Number(item.totalListeningSec) > 0
            ? { totalListeningSec: Number(item.totalListeningSec) }
            : {}),
          ...(Number(item.progressResetAt) > 0
            ? { progressResetAt: Number(item.progressResetAt) }
            : {}),
          ...(item.lastPlayedAt ? { lastPlayedAt: item.lastPlayedAt } : {}),
          ...(item.chapterIndex !== undefined ? { chapterIndex: Number(item.chapterIndex) || 0 } : {}),
          ...(item.positionSec !== undefined ? { positionSec: Number(item.positionSec) || 0 } : {}),
          ...(item.completed !== undefined ? { completed: Boolean(item.completed) } : {}),
          seriesOrder:
            item.seriesOrder != null && Number.isFinite(Number(item.seriesOrder))
              ? Number(item.seriesOrder)
              : null,
          ...(item.enrichmentCheckedAt ? { enrichmentCheckedAt: item.enrichmentCheckedAt } : {}),
          originDeviceId: item.originDeviceId || this.deviceId,
          originDeviceName: item.originDeviceName || this.deviceName,
          updatedAt: item.updatedAt || new Date().toISOString()
        }
      }));

    let supaResult = null;
    if (this.isAuthenticated()) {
      try {
        supaResult = await this._rest('audiobook_library_items?on_conflict=user_id,book_key', {
          method: 'POST',
          headers: {
            Prefer: 'resolution=merge-duplicates,return=representation'
          },
          body: buildRows(this.session.user.id)
        });
      } catch (err) {
        const msg = String(err?.message || '');
        if (/\(401\)|401|JWT/i.test(msg)) {
          const refreshed = await this._refreshAccessToken().catch(() => false);
          if (!refreshed && this.session?.user?.email) {
            await this._ensureSupabaseSessionForGoogleUser(
              this.session.user.email,
              this.session.user.user_metadata || {},
              { force: true }
            ).catch(() => null);
          }
          if (this.isAuthenticated()) {
            try {
              supaResult = await this._rest('audiobook_library_items?on_conflict=user_id,book_key', {
                method: 'POST',
                headers: {
                  Prefer: 'resolution=merge-duplicates,return=representation'
                },
                body: buildRows(this.session.user.id)
              });
            } catch {
              supaResult = null;
            }
          }
        }
      }
    }

    let driveResult = null;
    if (this.hasDriveSyncToken()) {
      try {
        const libraryMap = {};
        for (const item of normalizedItems) {
          libraryMap[item.bookKey] = item;
        }
        driveResult = await this._writeDriveSyncPayload({
          library: libraryMap
        });
      } catch {
        driveResult = null;
      }
    }

    if (!supaResult && !driveResult) return null;
    return supaResult || normalizedItems;
  }

  /**
   * Deletes matching library items from Supabase and/or Google Drive appDataFolder
   * for the authenticated user (e.g. when wiping synced Google Drive books).
   * @param {string[]} [bookKeys=[]]
   * @param {{ all?: boolean }} [options={}]
   * @returns {Promise<{ ok: boolean, deleted: number }>}
   */
  async deleteLibraryItems(bookKeys = [], options = {}) {
    if (!this._isOnline() || !this.hasCloudSyncAuth()) {
      return { ok: false, deleted: 0 };
    }

    const keys = Array.isArray(bookKeys)
      ? Array.from(new Set(bookKeys.map((k) => String(k || '').trim()).filter(Boolean)))
      : [];

    if (!options?.all && keys.length === 0) {
      return { ok: true, deleted: 0 };
    }

    let deleted = 0;
    if (this.isAuthenticated()) {
      const userId = encodeURIComponent(this.session.user.id);
      if (options?.all) {
        await this._rest(`audiobook_library_items?user_id=eq.${userId}`, {
          method: 'DELETE'
        });
        deleted = -1;
      } else {
        const chunkSize = 50;
        for (let i = 0; i < keys.length; i += chunkSize) {
          const chunk = keys.slice(i, i + chunkSize);
          const filter =
            chunk.length === 1
              ? `book_key=eq.${encodeURIComponent(chunk[0])}`
              : `book_key=in.(${chunk.map((k) => `"${encodeURIComponent(k)}"`).join(',')})`;
          await this._rest(`audiobook_library_items?user_id=eq.${userId}&${filter}`, {
            method: 'DELETE'
          });
          deleted += chunk.length;
        }
      }
    }

    if (this.hasDriveSyncToken()) {
      if (options?.all) {
        await this._writeDriveSyncPayload({
          replaceLibrary: true,
          library: {}
        }).catch(() => null);
        if (!this.isAuthenticated()) deleted = -1;
      } else {
        await this._writeDriveSyncPayload({
          deleteBookKeys: keys
        }).catch(() => null);
        if (!this.isAuthenticated()) deleted = keys.length;
      }
    }

    return { ok: true, deleted };
  }

  async _fetchMergedLibraryItems(preloadedDrivePayload = undefined) {
    if (!this._isOnline() || !this.hasCloudSyncAuth()) {
      return [];
    }

    const mergedByKey = new Map();

    if (this.isAuthenticated()) {
      try {
        const rows = await this._rest('audiobook_library_items?select=*&order=updated_at.desc&limit=10000');
        for (const row of Array.isArray(rows) ? rows : []) {
          const normalized = normalizeCloudBook(row);
          if (!normalized?.bookKey) continue;
          mergedByKey.set(
            normalized.bookKey,
            mergeCloudBook(mergedByKey.get(normalized.bookKey), normalized)
          );
        }
      } catch {
        // Continue to Drive appDataFolder
      }
    }

    if (preloadedDrivePayload !== undefined ? Boolean(preloadedDrivePayload) : this.hasDriveSyncToken()) {
      try {
        const drivePayload =
          preloadedDrivePayload !== undefined
            ? preloadedDrivePayload
            : (await this._readDriveSyncPayload()).payload;
        if (drivePayload?.library && typeof drivePayload.library === 'object') {
          for (const [key, rawBook] of Object.entries(drivePayload.library)) {
            const normalized = normalizeCloudBook({ ...rawBook, bookKey: rawBook?.bookKey || key });
            if (!normalized?.bookKey) continue;
            mergedByKey.set(
              normalized.bookKey,
              mergeCloudBook(mergedByKey.get(normalized.bookKey), normalized)
            );
          }
        }
      } catch {
        // Keep Supabase results
      }
    }

    return Array.from(mergedByKey.values());
  }

  /**
   * Fetches synced library items from Supabase and/or Google Drive appDataFolder.
   * @returns {Promise<object[]>}
   */
  async fetchLibraryItems() {
    return this._fetchMergedLibraryItems();
  }

  _initBroadcastChannel() {
    if (!this.BroadcastChannelImpl) return;
    try {
      this._channel = new this.BroadcastChannelImpl(BROADCAST_CHANNEL_NAME);
      this._channel.onmessage = (msg) => {
        if (msg?.data) {
          this.receiveRemoteEvent(msg.data);
        }
      };
    } catch {
      this._channel = null;
    }
  }

  /**
   * Opens the Supabase Realtime Phoenix WebSocket channel for cross-device handoff.
   */
  connectRealtime() {
    if (!this.WebSocketImpl || !this._isOnline() || !this.isAuthenticated()) {
      return;
    }
    if (this._ws && this._ws.readyState <= 1) {
      return;
    }

    const wsBase = this.config.url.replace(/^http/, 'ws');
    const wsUrl = `${wsBase}/realtime/v1/websocket?apikey=${encodeURIComponent(this.config.publishableKey)}&vsn=1.0.0`;
    const topic = `realtime:audiobook-sync:${this.session.user.id}`;

    try {
      const ws = new this.WebSocketImpl(wsUrl);
      this._ws = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            topic,
            event: 'phx_join',
            payload: {
              config: {
                broadcast: { self: false }
              },
              access_token: this.session.access_token
            },
            ref: String(this._phxRef++)
          })
        );

        this._heartbeatTimer = setInterval(() => {
          if (ws.readyState === 1) {
            ws.send(
              JSON.stringify({
                topic: 'phoenix',
                event: 'heartbeat',
                payload: {},
                ref: String(this._phxRef++)
              })
            );
          }
        }, 25000);
      };

      ws.onmessage = (event) => {
        try {
          const frame = JSON.parse(event.data);
          if (frame?.event === 'broadcast' && frame?.payload?.payload) {
            this.receiveRemoteEvent(frame.payload.payload);
          }
        } catch {
          // Ignore non-JSON frames
        }
      };

      ws.onclose = () => {
        if (this._heartbeatTimer) {
          clearInterval(this._heartbeatTimer);
          this._heartbeatTimer = null;
        }
      };
    } catch {
      this._ws = null;
    }
  }

  /**
   * Closes Realtime WebSocket and heartbeat timer.
   */
  disconnectRealtime() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._ws) {
      try {
        this._ws.close();
      } catch {
        // Ignore close errors
      }
      this._ws = null;
    }
  }

  /**
   * Broadcasts playback state across BroadcastChannel (cross-tab) and Supabase Realtime (cross-device).
   * @param {object} statePayload
   * @returns {object}
   */
  broadcastPlaybackState(statePayload = {}) {
    const event =
      statePayload.event ||
      (statePayload.isPlaying ? 'PLAYBACK_STARTED' : 'PLAYBACK_PAUSED');

    const message = {
      event,
      deviceId: statePayload.deviceId || this.deviceId,
      deviceName: statePayload.deviceName || this.deviceName,
      bookKey: statePayload.bookKey ?? null,
      chapterIndex: Number(statePayload.chapterIndex ?? 0),
      positionSec: Number(statePayload.positionSec ?? 0),
      clientUpdatedAt: statePayload.clientUpdatedAt || new Date().toISOString()
    };

    if (this._channel) {
      try {
        this._channel.postMessage(message);
      } catch {
        // Ignore BroadcastChannel errors
      }
    }

    if (this._ws && this._ws.readyState === 1 && this.session?.user?.id) {
      const topic = `realtime:audiobook-sync:${this.session.user.id}`;
      try {
        this._ws.send(
          JSON.stringify({
            topic,
            event: 'broadcast',
            payload: {
              type: 'broadcast',
              event: 'playback_handoff',
              payload: message
            },
            ref: String(this._phxRef++)
          })
        );
      } catch {
        // Ignore WebSocket send failures
      }
    }

    return message;
  }

  /**
   * Delivers an incoming remote playback event to registered listeners (ignoring self-echoes).
   * @param {object} remoteEvent
   */
  receiveRemoteEvent(remoteEvent) {
    if (!remoteEvent || remoteEvent.deviceId === this.deviceId) {
      return;
    }
    for (const listener of this._remoteListeners) {
      try {
        listener(remoteEvent);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  /**
   * Subscribes to remote playback handoff events. Returns an unsubscribe function.
   * @param {(event: object) => void} callback
   * @returns {() => void}
   */
  onRemotePlaybackEvent(callback) {
    if (typeof callback !== 'function') {
      throw new Error('Callback must be a function');
    }
    this._remoteListeners.add(callback);
    return () => {
      this._remoteListeners.delete(callback);
    };
  }

  /**
   * Subscribes to offline queue flush notifications.
   * @param {(result: object) => void} callback
   * @returns {() => void}
   */
  onQueueFlushed(callback) {
    if (typeof callback !== 'function') {
      throw new Error('Callback must be a function');
    }
    this._flushListeners.add(callback);
    return () => {
      this._flushListeners.delete(callback);
    };
  }

  /**
   * Flushes all queued offline progress checkpoints and bookmarks to Supabase and/or Google Drive appDataFolder.
   * @returns {Promise<{ flushedProgress: number, flushedBookmarks: number, remaining: number }>}
   */
  async flushOfflineQueue() {
    if (this._flushing) {
      return {
        flushedProgress: 0,
        flushedBookmarks: 0,
        remaining: this.offlineQueue.getPendingQueue().length
      };
    }

    if (!this._isOnline() || !this.hasCloudSyncAuth()) {
      return {
        flushedProgress: 0,
        flushedBookmarks: 0,
        remaining: this.offlineQueue.getPendingQueue().length
      };
    }

    this._flushing = true;
    let flushedProgress = 0;
    let flushedBookmarks = 0;

    try {
      const pendingProgress = this.offlineQueue.getPendingQueue();
      const pendingBookmarks = this.offlineQueue.getPendingBookmarks();

      if (this.isAuthenticated()) {
        for (const cp of pendingProgress) {
          try {
            await this._rest('audiobook_progress?on_conflict=user_id,book_key', {
              method: 'POST',
              headers: {
                Prefer: 'resolution=merge-duplicates,return=representation'
              },
              body: {
                user_id: this.session.user.id,
                book_key: cp.bookKey,
                chapter_index: Number(cp.chapterIndex ?? 0),
                position_sec: Number(cp.positionSec ?? 0),
                playback_rate: Number(cp.playbackRate ?? 1),
                is_finished: Boolean(cp.completed ?? cp.isFinished),
                device_id: cp.deviceId || this.deviceId,
                device_name: cp.deviceName || this.deviceName,
                client_updated_at: cp.clientUpdatedAt
              }
            });
            this.offlineQueue.clearFlushed(cp.bookKey, cp.clientUpdatedAt);
            flushedProgress += 1;
          } catch {
            // Stop flushing further items on network failure; keep remaining queued
            break;
          }
        }

        for (const bm of pendingBookmarks) {
          try {
            await this._rest('audiobook_bookmarks', {
              method: 'POST',
              headers: {
                Prefer: 'return=representation'
              },
              body: {
                user_id: this.session.user.id,
                book_key: bm.bookKey,
                chapter_index: bm.chapterIndex,
                position_sec: bm.positionSec,
                label: bm.label || '',
                note: bm.note || '',
                client_updated_at: bm.clientUpdatedAt
              }
            });
            this.offlineQueue.clearFlushedBookmark(bm.id);
            flushedBookmarks += 1;
          } catch {
            break;
          }
        }
      } else if (this.hasDriveSyncToken() && (pendingProgress.length > 0 || pendingBookmarks.length > 0)) {
        const progressDelta = {};
        for (const cp of pendingProgress) {
          progressDelta[cp.bookKey] = cp;
        }
        const written = await this._writeDriveSyncPayload({
          progress: progressDelta,
          bookmarks: pendingBookmarks
        }).catch(() => null);
        if (written) {
          for (const cp of pendingProgress) {
            this.offlineQueue.clearFlushed(cp.bookKey, cp.clientUpdatedAt);
            flushedProgress += 1;
          }
          for (const bm of pendingBookmarks) {
            this.offlineQueue.clearFlushedBookmark(bm.id);
            flushedBookmarks += 1;
          }
        }
      }

      const result = {
        flushedProgress,
        flushedBookmarks,
        remaining: this.offlineQueue.getPendingQueue().length
      };

      for (const listener of this._flushListeners) {
        try {
          listener(result);
        } catch {
          // Isolate listener errors
        }
      }

      return result;
    } finally {
      this._flushing = false;
    }
  }

  /**
   * Cleans up event listeners, BroadcastChannel, and Realtime WebSocket connections.
   */
  destroy() {
    if (this.windowObj && typeof this.windowObj.removeEventListener === 'function') {
      this.windowObj.removeEventListener('online', this._onOnlineBound);
    }
    if (this._channel) {
      try {
        this._channel.close();
      } catch {
        // Ignore close errors
      }
      this._channel = null;
    }
    this.disconnectRealtime();
  }
}
