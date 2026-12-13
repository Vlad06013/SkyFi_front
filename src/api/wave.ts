import { ref } from 'vue';
import { http } from '@/api/http';
import { snapshotKey } from '@/player/core/transitions';
import type { AnySnapshot, EchoFields, WaveFeedbackType, WaveItem, WavePayload, WaveStation, WaveStationsPayload } from '@/types';

/** Обычная волна, на неё возвращает крестик у названия станции. */
export const WAVE_STATION_DEFAULT = 'user:onyourwave';

/** Какая станция сейчас играет. Обновляется из GET /wave и POST /wave/station. */
export const waveStationId = ref<string | null>(null);
/** Название выбранной станции для подписи на главной. */
export const waveStationName = ref('');
/** Станция в переключении — под неё спиннер в карусели и на обложке главной. */
export const waveStationPending = ref<string | null>(null);
/** Поколение переключения: каждый новый выбор бампает. Чужой finally
 *  (запрос, перебитый более новым тапом) не снимает чужой спиннер
 *  и не откатывает чужое оптимистичное состояние. */
export const waveStationEpoch = ref(0);

/**
 * Окно волны целиком (api.md §14): сервер — источник истины ротации.
 * Ответ всегда полное окно в порядке следования, пустым не бывает.
 * Рост окна приходит сокетом `playback.wave.updated` — отдельного
 * догружающего запроса нет.
 */
/** Ключи треков, которые окно уже пометило прослушанными. Отметки не снимаются. */
const playedTrackKeys = new Set<string>();

/** Ключи текущего окна и его прослушанные — отдельно от глобальных отметок:
 *  «окно выпрослушано» считаем по самому окну, иначе трек, слышанный ещё
 *  на прошлой станции, поспорил бы с текущей (конечные станции, автошаг). */
let windowKeys: string[] = [];
const windowPlayed = new Set<string>();

export function rememberWavePlayed(items: WaveItem[]) {
  for (const item of items) {
    if (item.played) playedTrackKeys.add(snapshotKey(item));
  }
}

export function markWaveTrackPlayed(snapshot: AnySnapshot) {
  playedTrackKeys.add(snapshotKey(snapshot));
}

export function markWaveTrackKey(key: string) {
  playedTrackKeys.add(key);
  windowPlayed.add(key);
}

export function isWaveTrackPlayed(snapshot: AnySnapshot) {
  return playedTrackKeys.has(snapshotKey(snapshot));
}

/**
 * Окно выпрослушано целиком: у каждого его трека флаг played. justEndedKey —
 * трек, только что доигравший по ended: сервер помечает позиционно и
 * последний трек окна его не дождётся (пометка идёт очередью за play),
 * поэтому на автопереходе считаем его прослушанным сами.
 */
export function isWaveWindowExhausted(justEndedKey: string | null): boolean {
  if (!windowKeys.length) return false;
  return windowKeys.every((key) => windowPlayed.has(key) || key === justEndedKey);
}

/** «Встряхнуть» — кнопка ротации, не станция: автопереход её не берёт. */
export function isReshuffleStation(id: string) {
  return id === 'diversity:reshuffle' || id.endsWith(':reshuffle');
}

/**
 * Следующая станция списка плиток (порядок карусели: рекомендации, затем
 * занятия; «встряхнуть» пропускается) за currentId. Список конечный —
 * после последней идём по кругу на первую, музыка не обрывается.
 */
export function nextWaveStationId(catalog: WaveStationsPayload, currentId: string | null): string | null {
  const tiles = [...catalog.recommendations, ...catalog.contexts].filter(
    (tile): tile is WaveStation => Boolean(tile) && !isReshuffleStation(tile.id),
  );
  if (!tiles.length) return null;
  const index = tiles.findIndex((tile) => tile.id === currentId);
  return tiles[(index + 1) % tiles.length]?.id ?? tiles[0].id;
}

/** Плитка по id (имя для пилюли). */
export function waveStationById(catalog: WaveStationsPayload, id: string | null): WaveStation | null {
  if (!id) return null;
  return [...catalog.recommendations, catalog.reshuffle, ...catalog.contexts].find((tile) => tile?.id === id) ?? null;
}

function absorbWave(payload: WavePayload): WaveItem[] {
  rememberWavePlayed(payload.snapshots);
  windowKeys = payload.snapshots.map(snapshotKey);
  windowPlayed.clear();
  for (const item of payload.snapshots) {
    if (item.played) windowPlayed.add(snapshotKey(item));
  }
  // Пока идёт переключение станции (pending стоит), окно с сервера
  // отражает ЕЩЁ старую станцию: новый POST ещё не применился, а ротация
  // старой уже шлёт wave.updated → GET /wave «догоняет» пилюлей прежнюю
  // станцию посреди переключения. Именем владеет оптимистичный выбор;
  // свой же ответ нового POST пропускаем — там то же имя, что на плитке.
  if (!waveStationPending.value) {
    if (payload.station?.id) waveStationId.value = payload.station.id;
    if (payload.station?.name) waveStationName.value = payload.station.name;
  }
  return payload.snapshots;
}

export function fetchWaveWindow() {
  return http.get<WavePayload>('wave').then(absorbWave);
}

/** Экран плиток (api.md §14). 422 — Яндекс не подключён, тоста нет: это решает экран. */
export function fetchWaveStations() {
  return http.get<WaveStationsPayload>('wave/stations');
}

/** Смена станции: чипы сбрасываются, цепочка треков заменяется. Ответ — то же окно, что GET /wave.
 * signal обрывает устаревший выбор: новый тап по станции отменяет ещё летящий POST. */
export function postWaveStation(stationId: string, fields?: EchoFields, signal?: AbortSignal) {
  const body = { station_id: stationId, ...fields };
  const request = signal
    ? http.post<WavePayload>('wave/station', body, { signal })
    : http.post<WavePayload>('wave/station', body);
  return request.then(absorbWave);
}

/** Реакция ротации (api.md §14). batch_id бэк берёт из окна сам. */
export function sendWaveFeedback(trackId: string, type: WaveFeedbackType, totalPlayedSeconds?: number) {
  return http.post<unknown>('wave/feedback', {
    track_id: trackId,
    type,
    ...(totalPlayedSeconds != null
      ? { total_played_seconds: Math.round(totalPlayedSeconds * 10) / 10 }
      : {}),
  });
}

/** Снапшот без флага окна: в play и контекст плеера played не уходит. */
export function waveSnapshot(item: WaveItem): AnySnapshot {
  const { played: _played, ...snapshot } = item;
  return snapshot;
}
