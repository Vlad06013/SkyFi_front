import axios from 'axios';
import { defineStore } from 'pinia';
import { computed, reactive, ref, watch } from 'vue';
import { Capacitor } from '@capacitor/core';
import { fetchAudioFile } from '@/api/audio';
import { apiAbsoluteUrl } from '@/api/http';
import { fetchEntityDetails } from '@/api/details';
import { clearLocalCover, coverSize, setLocalCover } from '@/lib/cover';
import { resolveUrl } from '@/lib/endpoints';
import {
  deleteCollectionRecord,
  deleteLinkRecord,
  deleteTrackRecord,
  loadDownloadDb,
  saveCollectionRecord,
  saveLinkRecord,
  saveTrackRecord,
  type CollectionRecord,
  type LinkRecord,
  type TrackRecord,
} from '@/lib/download-db';
import { downloadTrackFile, fetchEntityDetailsNative, openDownload, removeDownload, saveCoverFromUrl, writeDownload } from '@/lib/download-files';
import { downloadService } from '@/lib/download-service';
import { collectionPercent, savedCollection } from '@/lib/collection-progress';
import { collectionSearchQuery, searchDownloads, trackSearchQuery } from '@/lib/download-search';
import { coverFilePath, entityKey, isCollection, linkId, trackFilePath, type CollectionSnapshot } from '@/lib/download-keys';
import { registerNetActivity } from '@/lib/net-log';
import { useOnlineStore } from '@/stores/online';
import { useToastStore } from '@/stores/toast';
import type { AnySnapshot, TrackSnapshot } from '@/types';

export type BulkKind = 'tracks' | 'albums' | 'playlists';

const DETAILS_LIMIT = 50;

export function isDownloadAbort(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  return axios.isAxiosError(error) && error.code === 'ERR_CANCELED';
}

function aborted(): never {
  throw new DOMException('aborted', 'AbortError');
}

function coverUrlOf(snapshot: AnySnapshot): string | null {
  if (snapshot.type === 'track') return snapshot.cover_url ?? snapshot.album?.cover_url ?? null;
  if (snapshot.type === 'video') return snapshot.cover_url;
  return snapshot.cover_url;
}

/** Скачанные треки, связи с альбомами/плейлистами и одна закачка «скачать всё». */
export const useDownloadsStore = defineStore('downloads', () => {
  const toast = useToastStore();
  const trackRows = ref<TrackRecord[]>([]);
  /** O(1)-проверка «трек скачан»: Set трекает ключи по отдельности, чужая закачка не дёргает все строки. */
  const downloadedTrackKeys = reactive(new Set<string>());
  const collections = ref<CollectionRecord[]>([]);
  const links = ref<LinkRecord[]>([]);
  const bulk = ref<{ kind: BulkKind; total: number; done: number; current: string | null } | null>(null);
  /** Процент одного файла: loaded / Content-Length. К кнопке «скачать всё» не относится. */
  const filePct = ref<Record<string, number>>({});
  let bulkAbort: AbortController | null = null;
  /** Докачка обложек (repairCovers): один прогон за раз, отменяется cancelActive. */
  let repairAbort: AbortController | null = null;
  const fileStops = new Set<AbortController>();
  const inflight = new Map<string, Promise<void>>();
  /** Отложенный стоп foreground-сервиса: между треками «скачать всё» сервис не мигает. */
  let serviceStopTimer: ReturnType<typeof setTimeout> | null = null;

  const items = computed(() =>
    [...trackRows.value]
      .sort((a, b) => b.downloadedAt - a.downloadedAt)
      .map((row) => row.snapshot),
  );

  const downloadedBytes = computed(() => trackRows.value.reduce((sum, row) => sum + row.bytes, 0));

  /** «Скачать всё»: сколько треков уже лежит / сколько всего в этой закачке. */
  const bulkPct = computed(() => {
    const job = bulk.value;
    if (!job?.total) return 0;
    return Math.min(100, Math.round((job.done / job.total) * 100));
  });

  function hasTrack(key: string) {
    return downloadedTrackKeys.has(key);
  }

  function downloadedKeys() {
    return new Set(downloadedTrackKeys);
  }

  /** Связь трека с владельцем. Память сразу, запись в базу не ждёт проверки файла. */
  function linkExisting(trackKeys: string[], ownerKey: string) {
    const writes: Promise<void>[] = [];
    for (const trackKey of trackKeys) {
      const id = linkId(trackKey, ownerKey);
      if (links.value.some((link) => link.id === id)) continue;
      const row: LinkRecord = { id, trackKey, ownerKey };
      links.value = [...links.value, row];
      writes.push(saveLinkRecord(row));
    }
    return writes;
  }

  function linkedCount(ownerKey: string) {
    let count = 0;
    for (const link of links.value) {
      if (link.ownerKey === ownerKey && downloadedTrackKeys.has(link.trackKey)) count += 1;
    }
    return count;
  }

  function trackFilePct(sourceType: string, sourceId: string): number | null {
    const pct = filePct.value[`track:${sourceType}:${sourceId}`];
    return pct === undefined ? null : pct;
  }

  function searchDownloaded(query: string) {
    return searchDownloads(query, trackRows.value, collections.value, links.value);
  }

  function isDownloaded(snapshot: AnySnapshot) {
    return isEntityDownloaded(snapshot.type, snapshot.source_type, snapshot.source_id);
  }

  function collectionRow(type: string, sourceType: string, sourceId: string) {
    return collections.value.find((item) => item.key === `${type}:${sourceType}:${sourceId}`);
  }

  function collectionProgress(type: string, sourceType: string, sourceId: string): number | null {
    return collectionPercent(
      collectionRow(type, sourceType, sourceId),
      trackRows.value,
      links.value,
      filePct.value,
      downloadedTrackKeys,
    );
  }

  function savedCollectionOf(type: string, sourceType: string, sourceId: string) {
    return savedCollection(collectionRow(type, sourceType, sourceId), trackRows.value, links.value);
  }

  function isEntityDownloaded(type: string, sourceType: string, sourceId: string) {
    if (!sourceId || (type !== 'track' && type !== 'album' && type !== 'playlist')) return false;
    const key = `${type}:${sourceType}:${sourceId}`;
    if (type === 'track') return hasTrack(key);
    const row = collections.value.find((item) => item.key === key);
    if (!row) return false;
    return linkedCount(row.key) >= row.total;
  }

  function cancelBulk() {
    bulkAbort?.abort();
    bulkAbort = null;
    bulk.value = null;
    releaseDownloads();
  }

  /** Обрыв и «скачать всё», и отдельного трека: кольцо на кнопке в этот момент крутится. */
  function cancelActive() {
    cancelBulk();
    repairAbort?.abort();
    repairAbort = null;
    for (const stop of fileStops) stop.abort();
    fileStops.clear();
  }

  function bindStop(parent: AbortSignal) {
    const stop = new AbortController();
    fileStops.add(stop);
    const fromParent = () => stop.abort();
    if (parent.aborted) stop.abort();
    else parent.addEventListener('abort', fromParent);
    stop.signal.addEventListener('abort', () => {
      fileStops.delete(stop);
      parent.removeEventListener('abort', fromParent);
    });
    return stop.signal;
  }

  // Foreground-service закачки (android, баг 56): живёт между первой и
  // последней активной закачкой. Стоп откладываем на пару секунд:
  // «скачать всё» идёт треки последовательно, а поднять FGS из фона
  // (Android 12+) нельзя — мигание сервисом оставило бы треки без защиты.
  function keepAliveDownloads() {
    if (serviceStopTimer) {
      clearTimeout(serviceStopTimer);
      serviceStopTimer = null;
    }
    if (inflight.size > 0) void downloadService.start();
  }

  function releaseDownloads() {
    if (inflight.size > 0 || bulk.value) return;
    if (serviceStopTimer) clearTimeout(serviceStopTimer);
    serviceStopTimer = setTimeout(() => {
      serviceStopTimer = null;
      if (inflight.size === 0 && !bulk.value) void downloadService.stop();
    }, 2000);
  }

  function beginBulk(kind: BulkKind) {
    cancelBulk();
    const controller = new AbortController();
    bulkAbort = controller;
    bulk.value = { kind, total: 0, done: 0, current: null };
    return controller;
  }

  function endBulk(controller: AbortController) {
    if (bulkAbort !== controller) return;
    bulkAbort = null;
    bulk.value = null;
    releaseDownloads();
  }

  function addTotal(count: number) {
    if (!bulk.value || count <= 0) return;
    bulk.value = { ...bulk.value, total: bulk.value.total + count };
  }

  function markBytes(key: string, loaded: number, total: number) {
    const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
    if (filePct.value[key] === pct) return;
    filePct.value[key] = pct;
  }

  function clearBytes(key: string) {
    if (!(key in filePct.value)) return;
    delete filePct.value[key];
  }

  function finishFile() {
    if (!bulk.value) return;
    bulk.value = { ...bulk.value, done: bulk.value.done + 1 };
  }

  function afterPaint(): Promise<void> {
    // В фоновом WebView кадров нет: rAF не сработает никогда, и очередь
    // «скачать всё» вставала бы после каждого трека (баг 56). В скрытой
    // странице пропускаем кадр таймером — рендер всё равно не идёт.
    if (typeof document !== 'undefined' && document.hidden) {
      return new Promise((resolve) => setTimeout(resolve, 0));
    }
    return new Promise((resolve) => {
      if (typeof requestAnimationFrame !== 'function') {
        setTimeout(resolve, 0);
        return;
      }
      // Страховка на случай пропавшего кадра у видимой страницы.
      const fallback = setTimeout(() => {
        cancelAnimationFrame(rafId);
        resolve();
      }, 1000);
      const rafId = requestAnimationFrame(() => {
        clearTimeout(fallback);
        resolve();
      });
    });
  }

  /** Декод до публикации: смена src на диске не декодирует картинку в том же кадре, что плазма.
   *  Таймаут — чтобы зависший onload не останавливал всю очередь «скачать всё». */
  function decodeCover(url: string): Promise<void> {
    if (typeof Image === 'undefined') return Promise.resolve();
    return new Promise((resolve) => {
      const img = new Image();
      const timer = setTimeout(done, 1500);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      img.onload = () => {
        if (typeof img.decode === 'function') void img.decode().then(done, done);
        else done();
      };
      img.onerror = done;
      img.src = url;
    });
  }

  async function publishCover(key: string, path: string, mime: string) {
    const src = await openDownload(path, mime);
    if (!src) return;
    await decodeCover(src);
    setLocalCover(key, src);
  }

  /**
   * Докачка обложек, которые не скачались ранее: закачки до появления
   * coverPath (2026-11-25) и треки, чья обложка оборвалась при скачивании.
   * Без ремонта такие треки в офлайне остаются без картинок — локального
   * файла нет, а сетевой URL не грузится. Тихо, по одной, только онлайн;
   * повторный вызов во время прогона — no-op.
   */
  async function repairCovers() {
    if (repairAbort) return;
    if (useOnlineStore().isOnline !== true) return;
    const controller = new AbortController();
    repairAbort = controller;
    try {
      const rows = [
        ...trackRows.value.filter((row) => !row.coverPath),
        ...collections.value.filter((row) => !row.coverPath),
      ];
      for (const row of rows) {
        if (controller.signal.aborted) return;
        if (useOnlineStore().isOnline !== true) return;
        if (!coverUrlOf(row.snapshot)) continue;
        try {
          await ensureCover(row.snapshot, controller.signal);
        } catch {
          /* обложка не критична — следующая */
        }
      }
    } finally {
      repairAbort = null;
    }
  }

  async function ensureCover(snapshot: AnySnapshot, signal: AbortSignal) {
    // Ссылка с бэка относительная (api.md §1.7) — хост подставляем перед fetch.
    // Бэк шлёт 200x200 — для офлайн-плеера мыльно, качаем 600x600 (coverSize).
    const raw = resolveUrl(coverUrlOf(snapshot));
    const url = raw ? coverSize(raw, 600) : null;
    if (!url) return;
    const key = entityKey(snapshot);
    const track = trackRows.value.find((row) => row.key === key);
    const collection = collections.value.find((row) => row.key === key);
    const existing = track?.coverPath ?? collection?.coverPath;
    const mime = track?.coverMime ?? collection?.coverMime ?? 'image/jpeg';
    if (existing) {
      await publishCover(key, existing, mime);
      return;
    }
    let saved: string | null = null;
    try {
      saved = await saveCoverFromUrl(url, coverFilePath(snapshot), signal);
    } catch (error) {
      if (isDownloadAbort(error) || signal.aborted) throw error;
      return;
    }
    if (!saved) return;
    const path = coverFilePath(snapshot);
    // Поля точечно, без замены массива: списки и счётчик «скачать всё»
    // зависят от ключей треков и не должны пересчитываться из-за обложки.
    if (track) {
      track.coverPath = path;
      track.coverMime = saved;
      await saveTrackRecord({ ...track });
    } else if (collection) {
      collection.coverPath = path;
      collection.coverMime = saved;
      await saveCollectionRecord({ ...collection });
    }
    await publishCover(key, path, saved);
  }

  async function storeFile(snapshot: TrackSnapshot, signal: AbortSignal) {
    const key = entityKey(snapshot);
    if (hasTrack(key)) return;
    const pending = inflight.get(key);
    if (pending) {
      await pending;
      return;
    }
    const job = (async () => {
      markBytes(key, 0, 0);
      const fileSignal = bindStop(signal);
      const path = trackFilePath(snapshot);
      let size = 0;
      if (Capacitor.isNativePlatform()) {
        // Нативный CapacitorHttp: закачка идёт в фоне, пока WebView-запрос
        // встаёт на скрытом рендере (баг 56). Процента по байтам нет —
        // индикатор крутится «вслепую», размер берём из stat файла.
        size = await downloadTrackFile(apiAbsoluteUrl('audio/file'), snapshot, path, fileSignal);
      } else {
        // Прогресс по байтам отдаёт ответ с Content-Length (api.md §7).
        const bytes = await fetchAudioFile(snapshot, fileSignal, (loaded, total) => {
          size = loaded;
          markBytes(key, loaded, total);
        });
        if (fileSignal.aborted) aborted();
        await writeDownload(path, bytes, 'audio/mpeg');
      }
      const row: TrackRecord = {
        key,
        snapshot,
        path,
        bytes: size,
        coverPath: null,
        coverMime: null,
        downloadedAt: Date.now(),
        searchQuery: trackSearchQuery(snapshot),
      };
      // Кадр между записью файла и реактивным списком: иначе плазма и бегущая
      // строка стоят ровно в момент, когда трек докачался.
      await afterPaint();
      downloadedTrackKeys.add(key);
      trackRows.value = [row, ...trackRows.value.filter((item) => item.key !== key)];
      await saveTrackRecord(row);
      clearBytes(key);
    })().finally(() => {
      inflight.delete(key);
      clearBytes(key);
      releaseDownloads();
    });
    inflight.set(key, job);
    keepAliveDownloads();
    await job;
  }

  async function addLink(trackKey: string, ownerKey: string) {
    await Promise.all(linkExisting([trackKey], ownerKey));
  }

  async function saveTrack(snapshot: TrackSnapshot, ownerKey: string, signal: AbortSignal, report: boolean) {
    if (signal.aborted) aborted();
    const key = entityKey(snapshot);
    // Уже в индексе — файл не открываем и обложку не перепроверяем.
    // Недостающие обложки добирает repairCovers, не прогон «скачать всё».
    if (hasTrack(key)) {
      await addLink(key, ownerKey);
      return;
    }
    if (report && bulk.value) bulk.value = { ...bulk.value, current: snapshot.title };
    await storeFile(snapshot, signal);
    await addLink(key, ownerKey);
    await ensureCover(snapshot, signal);
    if (report) finishFile();
  }

  async function listTracks(snapshot: CollectionSnapshot, signal: AbortSignal) {
    const tracks: TrackSnapshot[] = [];
    let entity: CollectionSnapshot = snapshot;
    const source = { type: snapshot.type, source_type: snapshot.source_type, source_id: snapshot.source_id };
    const listPage = (page: number) =>
      Capacitor.isNativePlatform()
        ? fetchEntityDetailsNative(apiAbsoluteUrl('details'), source, page, DETAILS_LIMIT, signal)
        : fetchEntityDetails(source, { page, limit: DETAILS_LIMIT }, signal);
    for (let page = 1; page < 100; page += 1) {
      if (signal.aborted) aborted();
      const payload = await listPage(page);
      if (payload.entity.type === 'album' || payload.entity.type === 'playlist') entity = payload.entity;
      const pageTracks = payload.tracks.items.filter((item): item is TrackSnapshot => item.type === 'track');
      if (pageTracks.length === 0) break;
      tracks.push(...pageTracks);
      if (pageTracks.length < DETAILS_LIMIT) break;
    }
    return { entity, tracks };
  }

  async function refreshCollectionQuery(key: string) {
    const row = collections.value.find((item) => item.key === key);
    if (!row) return;
    const nested = links.value
      .filter((link) => link.ownerKey === key)
      .map((link) => trackRows.value.find((track) => track.key === link.trackKey))
      .filter((track): track is TrackRecord => Boolean(track))
      .map((track) => track.searchQuery || trackSearchQuery(track.snapshot));
    const searchQuery = collectionSearchQuery(row.snapshot, nested);
    if (row.searchQuery === searchQuery) return;
    row.searchQuery = searchQuery;
    await saveCollectionRecord({ ...row });
  }

  async function rememberCollection(row: CollectionRecord) {
    collections.value = [...collections.value.filter((item) => item.key !== row.key), row];
    await saveCollectionRecord(row);
  }

  async function runCollection(snapshot: CollectionSnapshot, signal: AbortSignal, report: boolean) {
    const key = entityKey(snapshot);
    const prev = collections.value.find((item) => item.key === key);
    // Список уже записан и каждый ключ есть в индексе: файлы не трогаем и
    // детали альбома заново не запрашиваем.
    if (prev?.trackKeys?.length && prev.total > 0 && prev.trackKeys.length >= prev.total) {
      const have = downloadedKeys();
      if (prev.trackKeys.every((trackKey) => have.has(trackKey))) {
        await Promise.all(linkExisting(prev.trackKeys, key));
        return false;
      }
    }
    const listed = await listTracks(snapshot, signal);
    const listedKey = entityKey(listed.entity);
    const stored = collections.value.find((item) => item.key === listedKey);
    const trackKeys = listed.tracks.map((track) => entityKey(track));
    await rememberCollection({
      key: listedKey,
      snapshot: listed.entity,
      total: listed.tracks.length,
      coverPath: stored?.coverPath ?? null,
      coverMime: stored?.coverMime ?? null,
      searchQuery: collectionSearchQuery(listed.entity, []),
      trackKeys,
    });
    const have = downloadedKeys();
    const pending = listed.tracks.filter((track) => !have.has(entityKey(track)));
    const linkWrites = linkExisting(
      trackKeys.filter((trackKey) => have.has(trackKey)),
      listedKey,
    );
    if (report) addTotal(pending.length);
    let failed = false;
    for (const track of pending) {
      if (signal.aborted) aborted();
      try {
        await saveTrack(track, listedKey, signal, report);
      } catch (error) {
        if (isDownloadAbort(error) || signal.aborted) throw error;
        failed = true;
      }
    }
    if (!signal.aborted) await ensureCover(listed.entity, signal);
    await Promise.all(linkWrites);
    await refreshCollectionQuery(listedKey);
    return failed;
  }

  async function downloadTrack(snapshot: TrackSnapshot) {
    await saveTrack(snapshot, entityKey(snapshot), new AbortController().signal, false);
  }

  async function downloadCollection(snapshot: CollectionSnapshot) {
    const controller = beginBulk(snapshot.type === 'album' ? 'albums' : 'playlists');
    try {
      const failed = await runCollection(snapshot, controller.signal, true);
      if (failed) throw new Error('не все треки скачались');
    } finally {
      endBulk(controller);
    }
  }

  async function downloadAllTracks(list: TrackSnapshot[]) {
    const have = downloadedKeys();
    const pending = list.filter((track) => !have.has(entityKey(track)));
    if (!pending.length) return;
    const controller = beginBulk('tracks');
    try {
      addTotal(pending.length);
      let failed = false;
      for (const track of pending) {
        if (controller.signal.aborted) return;
        try {
          await saveTrack(track, entityKey(track), controller.signal, true);
        } catch (error) {
          if (isDownloadAbort(error) || controller.signal.aborted) return;
          failed = true;
        }
      }
      if (failed) toast.show('Скачивание', 'не все треки скачались', true);
    } finally {
      endBulk(controller);
    }
  }

  async function downloadAllCollections(kind: 'albums' | 'playlists', list: CollectionSnapshot[]) {
    const pending = list.filter((item) => !isEntityDownloaded(item.type, item.source_type, item.source_id));
    if (!pending.length) return;
    const controller = beginBulk(kind);
    try {
      let failed = false;
      for (const item of pending) {
        if (controller.signal.aborted) return;
        try {
          if (await runCollection(item, controller.signal, true)) failed = true;
        } catch (error) {
          if (isDownloadAbort(error) || controller.signal.aborted) return;
          failed = true;
        }
      }
      if (failed) toast.show('Скачивание', 'не все треки скачались', true);
    } finally {
      endBulk(controller);
    }
  }

  async function clearDownloads() {
    cancelActive();
    const tracks = [...trackRows.value];
    const owned = [...collections.value];
    const linkIds = links.value.map((link) => link.id);
    trackRows.value = [];
    downloadedTrackKeys.clear();
    collections.value = [];
    links.value = [];
    filePct.value = {};
    await Promise.all([
      ...linkIds.map((id) => deleteLinkRecord(id)),
      ...tracks.map((row) => deleteTrackRecord(row.key)),
      ...owned.map((row) => deleteCollectionRecord(row.key)),
      ...tracks.map((row) => removeDownload(row.path)),
      ...tracks.filter((row) => row.coverPath).map((row) => removeDownload(row.coverPath!)),
      ...owned.filter((row) => row.coverPath).map((row) => removeDownload(row.coverPath!)),
    ]);
    for (const row of tracks) clearLocalCover(row.key);
    for (const row of owned) clearLocalCover(row.key);
  }

  async function removeTrack(snapshot: AnySnapshot) {
    if (snapshot.type !== 'track') return;
    const key = entityKey(snapshot);
    const row = trackRows.value.find((item) => item.key === key);
    const owned = links.value.filter((link) => link.trackKey === key);
    links.value = links.value.filter((link) => link.trackKey !== key);
    trackRows.value = trackRows.value.filter((item) => item.key !== key);
    downloadedTrackKeys.delete(key);
    await Promise.all(owned.map((link) => deleteLinkRecord(link.id)));
    await deleteTrackRecord(key);
    if (row) {
      await removeDownload(row.path);
      if (row.coverPath) await removeDownload(row.coverPath);
    }
    clearLocalCover(key);
  }

  async function removeCollection(snapshot: AnySnapshot) {
    if (!isCollection(snapshot)) return;
    const key = entityKey(snapshot);
    const owned = links.value.filter((link) => link.ownerKey === key);
    links.value = links.value.filter((link) => link.ownerKey !== key);
    const row = collections.value.find((item) => item.key === key);
    collections.value = collections.value.filter((item) => item.key !== key);
    await Promise.all(owned.map((link) => deleteLinkRecord(link.id)));
    await deleteCollectionRecord(key);
    if (row?.coverPath) await removeDownload(row.coverPath);
    clearLocalCover(key);
    for (const link of owned) {
      if (links.value.some((item) => item.trackKey === link.trackKey)) continue;
      const track = trackRows.value.find((item) => item.key === link.trackKey);
      if (track) await removeTrack(track.snapshot);
    }
  }

  async function localUrl(snapshot: TrackSnapshot) {
    const row = trackRows.value.find((item) => item.key === entityKey(snapshot));
    if (!row) return null;
    return openDownload(row.path, 'audio/mpeg');
  }

  async function hydrate() {
    try {
      const data = await loadDownloadDb();
      trackRows.value = data.tracks;
      collections.value = data.collections;
      links.value = data.links;
      downloadedTrackKeys.clear();
      for (const row of trackRows.value) {
        downloadedTrackKeys.add(row.key);
        if (row.searchQuery) continue;
        row.searchQuery = trackSearchQuery(row.snapshot);
        await saveTrackRecord({ ...row });
      }
      for (const row of data.collections) {
        if (row.searchQuery) continue;
        await refreshCollectionQuery(row.key);
      }
      for (const row of data.tracks) {
        if (row.coverPath) await publishCover(row.key, row.coverPath, row.coverMime || 'image/jpeg');
      }
      for (const row of data.collections) {
        if (row.coverPath) await publishCover(row.key, row.coverPath, row.coverMime || 'image/jpeg');
      }
      // Запуск онлайн-ремонта и здесь, не только на флапе сети: приложение,
      // стартовавшее уже онлайн, иначе никогда не долечивало обложки.
      if (useOnlineStore().isOnline === true) void repairCovers();
    } catch {
      trackRows.value = [];
      downloadedTrackKeys.clear();
      collections.value = [];
      links.value = [];
    }
  }

  // Диагностика офлайн-флапа: в момент промаха health-зонда
  // журнал покажет, шла ли закачка — главный подозреваемый в загрузке бэка.
  registerNetActivity('downloads', () => {
    const parts: string[] = [];
    if (bulk.value) parts.push(`скачивание всё ${bulk.value.done}/${bulk.value.total}`);
    const pcts = Object.values(filePct.value);
    if (pcts.length) parts.push(`файл ${Math.max(...pcts)}%`);
    return parts.length ? parts.join(' · ') : null;
  });

  // Появление сети — повод долечить обложки скачанного (см. repairCovers).
  watch(
    () => useOnlineStore().isOnline,
    (online, prev) => {
      if (online === true && prev !== true) void repairCovers();
    },
  );

  return {
    items,
    downloadedBytes,
    bulk,
    bulkPct,
    filePct,
    trackFilePct,
    searchDownloaded,
    isDownloaded,
    collectionProgress,
    savedCollectionOf,
    isEntityDownloaded,
    hydrate,
    downloadTrack,
    downloadCollection,
    downloadAllTracks,
    downloadAllCollections,
    cancelBulk,
    cancelActive,
    removeTrack,
    removeCollection,
    clearDownloads,
    localUrl,
    repairCovers,
  };
});
