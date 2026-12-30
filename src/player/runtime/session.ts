import { Preferences } from '@capacitor/preferences';
import { orderedContext, snapshotKey } from '@/player/core/transitions';
import { debugLog } from '@/lib/debug-log';
import { useDownloadsStore } from '@/stores/downloads';
import { useFavoritesStore } from '@/stores/favorites';
import { useOnlineStore } from '@/stores/online';
import { useToastStore } from '@/stores/toast';
import type { AnySnapshot, PlaySource, TrackSnapshot } from '@/types';

/**
 * Офлайн-сессия плеера (runtime). Переехала из stores/player.ts
 * (шаг 3 рефактора): расхождение локального транспорта с серверным
 * стейтом, фолбэк на скачанное, флаг возврата в волну.
 *
 * Фикс кейса «волна → офлайн → скачанное молчит»: кандидаты фолбэка
 * раньше брались только из избранного (кеш вкладки мог быть пуст) —
 * теперь источник истины — скачанное (downloads store, он поднят
 * сразу с бутом), избранное лишь задаёт порядок, когда поднято.
 *
 * Модуль не импортирует стор плеера: обратная связь — через bridge,
 * который передаёт сам стор при инициализации (initPlayerSession).
 */

/** Обратная связь со стором плеера: то, что здесь решать нельзя. */
export interface SessionBridge {
  /** Прямой запуск трека (= playSnapshot в сторе). */
  play(snapshot: AnySnapshot, source: PlaySource, opts?: { contextItems?: AnySnapshot[] }): Promise<void>;
  /** Текущий серверный стейт (свежие значения, не слепок). */
  getState(): { current_snapshot: AnySnapshot | null; play_source: PlaySource; is_playing: boolean };
  /** Локальная правка стейта (is_playing взводит/гасит). */
  patchState(patch: { is_playing?: boolean }): void;
}

let bridge: SessionBridge | null = null;

/** Передача моста: вызывается из стора плеера при его создании. */
export function initPlayerSession(next: SessionBridge): void {
  bridge = next;
}

/** Мост есть: без него сессия вне стора не жива. */
function requireBridge(): SessionBridge | null {
  return bridge;
}

function fallbackStorageKey(userId: number | null): string {
  return `skyfi.wave-fallback.${userId ?? 0}`;
}

/**
 * Полный локальный сброс (logout): расхождение, возврат в волну, лок фолбэка.
 * Сохранённый на устройстве флаг возврата тоже стираем — чужой сессии он не нужен.
 */
export function resetPlayerSession(): void {
  offlineSession = false;
  fallbackInflight = null;
  if (resumeWaveAfterCurrent || resumeWaveKey != null) {
    resumeWaveAfterCurrent = false;
    resumeWaveKey = null;
    void Preferences.remove({ key: fallbackStorageKey(fallbackUserId) }).catch(() => undefined);
  }
}

// --- Расхождение с сервером (бывший offlineSession стора).

let offlineSession = false;

/**
 * Офлайн-сессия: локальные транспортные действия разошлись с сервером
 * (проигрывали без сети или сеть оборвалась посреди воспроизведения).
 * Пока флаг стоит, resync на reconnect сливает стейт по владению
 * (локальный трек/позиция/is_playing — правда), а не подменяет его
 * протухшим серверным (баг 10). Снимается любой полной подменой
 * стейта и logout'ом.
 */
export function isOfflineSession(): boolean {
  return offlineSession;
}

/** Пометить расхождение: любая локальная транспортная правка в офлайне. */
export function markOfflineSession(): void {
  if (!offlineSession) debugLog('session', 'офлайн-сессия: расхождение с сервером');
  offlineSession = true;
}

/** Закрыть расхождение: серверный стейт снова правда (полная подмена). */
export function clearOfflineSession(): void {
  if (offlineSession) debugLog('session', 'офлайн-сессия: закрыта');
  offlineSession = false;
}

// --- Возврат в волну после офлайн-фолбэка (бывший resumeWaveAfterCurrent).

let resumeWaveAfterCurrent = false;
/** Ключ трека волны, с которого ушли в скачанное (диагностика и будущий резюм). */
let resumeWaveKey: string | null = null;
let fallbackUserId: number | null = null;

/**
 * Офлайн-фолбэк из волны доигрывает скачанные треки: когда сеть вернулась,
 * ближайший `ended` возвращает в волну, а не остаётся в фолбэк-контексте.
 * Флаг персистится на устройстве (баг 67): перезапуск приложения офлайн
 * не должен терять то, что скачанное включено автоматически из-за обрыва,
 * а не выбрано пользователем руками.
 */
export function shouldResumeWaveAfterCurrent(): boolean {
  return resumeWaveAfterCurrent;
}

export function getResumeWaveKey(): string | null {
  return resumeWaveKey;
}

export function setResumeWaveAfterCurrent(value: boolean, waveKey: string | null = resumeWaveKey): void {
  const nextKey = value ? waveKey : null;
  if (resumeWaveAfterCurrent === value && resumeWaveKey === nextKey) return;
  resumeWaveAfterCurrent = value;
  resumeWaveKey = nextKey;
  const key = fallbackStorageKey(fallbackUserId);
  debugLog('session', value ? 'возврат в волну после скачанного: ждёт ended' : 'возврат в волну снят', {
    waveKey: nextKey,
  });
  if (value) {
    void Preferences.set({ key, value: JSON.stringify({ waveKey: nextKey }) }).catch(() => undefined);
  } else {
    void Preferences.remove({ key }).catch(() => undefined);
  }
}

/** Поднять сохранённый на устройстве флаг возврата в волну (старт сессии). */
export async function hydratePlayerSession(userId: number | null): Promise<void> {
  fallbackUserId = userId;
  try {
    const { value } = await Preferences.get({ key: fallbackStorageKey(userId) });
    if (fallbackUserId !== userId) return;
    if (!value) {
      resumeWaveAfterCurrent = false;
      resumeWaveKey = null;
      return;
    }
    const parsed = JSON.parse(value) as { waveKey?: unknown };
    resumeWaveAfterCurrent = true;
    resumeWaveKey = typeof parsed.waveKey === 'string' ? parsed.waveKey : null;
  } catch {
    /* битая запись — как отсутствие флага */
  }
}

// --- Факты офлайна.

/** Офлайн-режим: команды на сервер не уходят, играет только скачанное. */
export function isOfflinePlayback(): boolean {
  return useOnlineStore().isOnline === false;
}

/** Играбелен ли снапшот офлайн: только скачанный трек (не видео). */
export function isOfflinePlayable(snapshot: AnySnapshot): boolean {
  return snapshot.type === 'track' && useDownloadsStore().isDownloaded(snapshot);
}

/**
 * Уход из волны офлайн: текущий трек окна не скачан — руками дальше
 * по окну идти некуда, только скачанное избранное.
 */
export function leavingOfflineWave(): boolean {
  const state = requireBridge()?.getState();
  return (
    !!state &&
    isOfflinePlayback() &&
    state.play_source === 'wave' &&
    !!state.current_snapshot &&
    !isOfflinePlayable(state.current_snapshot)
  );
}

/**
 * Кандидаты офлайн-фолбэка. Избранное (когда поднято) задаёт порядок
 * и идёт первым; дальше — всё остальное скачанное по свежести. Источник
 * истины — downloads store: его база поднята с бутом и жива в офлайне,
 * а кеш избранного может быть ещё пуст.
 */
export function downloadedFavorites(): TrackSnapshot[] {
  const seen = new Set<string>();
  const result: TrackSnapshot[] = [];
  for (const track of useFavoritesStore().tracks) {
    if (track.type !== 'track' || !isOfflinePlayable(track)) continue;
    seen.add(snapshotKey(track));
    result.push(track);
  }
  for (const snapshot of useDownloadsStore().items) {
    if (seen.has(snapshotKey(snapshot))) continue;
    seen.add(snapshotKey(snapshot));
    result.push(snapshot);
  }
  return result;
}

/**
 * Случайный порядок скачанного для автофолбэка (баг 66): каждый обрыв
 * сети раньше начинал с одного и того же downloaded[0]. Перемешиваем
 * копию по свежему сиду, не трогая серверный shuffle_enabled; если
 * первым выпал трек, который только что оборвался, меняем его со
 * вторым — сразу после обрыва та же песня не перезапускается.
 */
export function shuffledFallbackContext(
  candidates: TrackSnapshot[],
  current: AnySnapshot | null,
  seed: string,
): TrackSnapshot[] {
  const shuffled = orderedContext(candidates, true, seed) as TrackSnapshot[];
  if (current && shuffled.length > 1 && snapshotKey(shuffled[0]) === snapshotKey(current)) {
    [shuffled[0], shuffled[1]] = [shuffled[1], shuffled[0]];
  }
  return shuffled;
}

// --- Фолбэк на скачанное (бывший continueOfflineDownloads стора).

let fallbackInflight: Promise<void> | null = null;

/**
 * Офлайн оборвал поток: буфер текущего трека кончился (или волна не
 * скачана) — включаем случайный скачанный трек и строим от него контекст.
 * Гейты: уже играем скачанное из избранного — не трогаем; осознанная
 * пауза и не force — не стартуем (срыв буфера посреди паузы сам ничего
 * не включает; сетевой фейл команды зовёт с force). Уход из волны
 * запоминаем на устройстве: при живой сети ближайший шаг (автопереход
 * по ended или любой ручной next/prev) возвращает в волну; осознанный
 * выбор пользователя флаг снимает, а сети отдаёт реальное состояние
 * (server-sync, pushActualState). Пустой список: ручной вызов тостит,
 * автоматический — снимает залипший is_playing.
 */
export function continueOfflineDownloads(opts: { force?: boolean; manual?: boolean } = {}): Promise<void> | null {
  if (!isOfflinePlayback()) return null;
  if (fallbackInflight) return fallbackInflight;
  const session = requireBridge();
  if (!session) return null;
  const state = session.getState();
  const current = state.current_snapshot;
  if (current && isOfflinePlayable(current) && state.play_source === 'favorites') return null;
  if (!opts.force && !state.is_playing) return null;

  const manual = opts.manual === true;
  const wasWave = state.play_source === 'wave';
  const waveKey = wasWave && current ? snapshotKey(current) : null;
  fallbackInflight = (async () => {
    const downloaded = downloadedFavorites();
    if (!downloaded.length || !isOfflinePlayback()) {
      debugLog('session', 'офлайн-фолбэк: скачанного нет', { manual });
      if (manual) {
        useToastStore().show('Трек не скачан', 'в офлайне играет только скачанное', true);
      } else if (
        session.getState().is_playing &&
        session.getState().current_snapshot &&
        !isOfflinePlayable(session.getState().current_snapshot!)
      ) {
        // Буфер кончился, скачанного нет: ползунок замер, а значок
        // остаётся «играет» — пока is_playing не снять.
        debugLog('session', 'офлайн-фолбэк: буфер кончился, is_playing снят');
        session.patchState({ is_playing: false });
      }
      return;
    }
    const context = shuffledFallbackContext(downloaded, current, crypto.randomUUID());
    const start = context[0];
    debugLog('session', 'офлайн-фолбэк: переключение на случайное скачанное', {
      key: snapshotKey(start),
      count: context.length,
      fromWave: wasWave,
    });
    await session.play(start, 'favorites', { contextItems: context });
    const landed = session.getState().current_snapshot;
    if (landed && snapshotKey(landed) === snapshotKey(start) && session.getState().play_source === 'favorites') {
      if (wasWave) setResumeWaveAfterCurrent(true, waveKey);
    }
  })().finally(() => {
    fallbackInflight = null;
  });
  return fallbackInflight;
}
