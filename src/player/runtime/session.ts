import { snapshotKey } from '@/player/core/transitions';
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

/** Полный локальный сброс (logout): расхождение, возврат в волну, лок фолбэка. */
export function resetPlayerSession(): void {
  offlineSession = false;
  resumeWaveAfterCurrent = false;
  fallbackInflight = null;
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

/**
 * Офлайн-фолбэк доигрывает скачанный трек, а сеть вернулась: после его
 * конца возвращаемся в волну, а не остаёмся в фолбэк-контексте. Флаг
 * держится на одно доигрывание.
 */
export function shouldResumeWaveAfterCurrent(): boolean {
  return resumeWaveAfterCurrent;
}

export function setResumeWaveAfterCurrent(value: boolean): void {
  resumeWaveAfterCurrent = value;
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

// --- Фолбэк на скачанное (бывший continueOfflineDownloads стора).

let fallbackInflight: Promise<void> | null = null;

/**
 * Офлайн оборвал поток: буфер текущего трека кончился (или волна не
 * скачана) — включаем скачанное. Гейты: уже играем скачанное из
 * избранного — не трогаем; пауза и не force — не стартуем (срыв буфера
 * посреди паузы сам ничего не включает). Пустой список: ручной вызов
 * тостит, автоматический — снимает залипший is_playing.
 */
export function continueOfflineDownloads(opts: { force?: boolean; manual?: boolean } = {}): Promise<void> | null {
  if (!isOfflinePlayback()) return null;
  if (fallbackInflight) return fallbackInflight;
  const session = requireBridge();
  if (!session) return null;
  const state = session.getState();
  const current = state.current_snapshot;
  if (current && isOfflinePlayable(current) && state.play_source === 'favorites') return null;
  // Флаг ставим только после удачной смены трека: прошлый переход его
  // зажёг и не сменил трек — next/prev/play молча выходили бы навсегда.
  if (shouldResumeWaveAfterCurrent()) setResumeWaveAfterCurrent(false);
  if (!opts.force && !state.is_playing) return null;

  const manual = opts.manual === true;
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
    debugLog('session', 'офлайн-фолбэк: переключение на скачанное', { key: snapshotKey(downloaded[0]), count: downloaded.length });
    await session.play(downloaded[0], 'favorites', { contextItems: downloaded });
    const landed = session.getState().current_snapshot;
    if (
      landed &&
      snapshotKey(landed) === snapshotKey(downloaded[0]) &&
      session.getState().play_source === 'favorites'
    ) {
      setResumeWaveAfterCurrent(true);
    }
  })().finally(() => {
    fallbackInflight = null;
  });
  return fallbackInflight;
}
