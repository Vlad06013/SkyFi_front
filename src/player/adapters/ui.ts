import type { Router } from 'vue-router';
import { PLAY_SOURCE_SINGLE } from '@/lib/play-sources';
import { usePlayerStore } from '@/player/runtime/store';
import type { AnySnapshot, PlaySource } from '@/types';

/**
 * UI-адаптер плеера (src/player/adapters): единая точка входа компонентов,
 * страниц и composables для команд плеера. Тап по списку нормализуется
 * здесь; транспорт и ручные переходы делегируются координатору стора,
 * который пропускает их через ядро (7c–8c). Реактивные данные для
 * отображения компоненты читают из стора (storeToRefs), а мутируют
 * плеер только через этот адаптер.
 */

/** Как запускать трек/видео из списка. */
export interface OpenPlayOptions {
  playbackSource?: PlaySource;
  /** Контекст целиком: движок строит переходы сразу, без resolver. */
  contextItems?: AnySnapshot[];
  /** Opaque-ссылка контекста (query поиска, id плейлиста) — в стейт. */
  contextRef?: string | null;
}

/** Опции прямого запуска: как у тапа по списку плюс сид перемешки и позиция. */
export interface UiPlayOptions {
  contextItems?: AnySnapshot[];
  contextRef?: string | null;
  /** false — переход движка, сид shuffle не роллим; пользовательский тап роллит. */
  rollSeed?: boolean;
  /** Стартовая позиция в секундах; обычный тап — 0. */
  position?: number;
}

/**
 * Обычный клик по снапшоту (единое поведение списков): трек/видео —
 * сразу в плеер (текущий — toggle), сущность с деталкой
 * (album/artist/playlist) — на экран деталей. null/undefined — no-op.
 */
export function openSnapshot(router: Router, snapshot: AnySnapshot | null | undefined, play?: OpenPlayOptions): void {
  if (!snapshot) return;
  if (snapshot.type === 'track' || snapshot.type === 'video') {
    void playOrToggle(snapshot, play?.playbackSource ?? PLAY_SOURCE_SINGLE, {
      contextItems: play?.contextItems,
      contextRef: play?.contextRef,
    });
    return;
  }
  const paths = { album: '/album', artist: '/artist', playlist: '/playlist' } as const;
  void router.push(`${paths[snapshot.type]}/${snapshot.source_type}/${snapshot.source_id}`);
}

/** Прямой запуск снапшота (кнопка «играть контекстом», пункт меню «слушать»). */
export function playSnapshot(
  snapshot: AnySnapshot,
  playbackSource: PlaySource = PLAY_SOURCE_SINGLE,
  opts: UiPlayOptions = {},
): Promise<void> {
  return usePlayerStore().playSnapshot(snapshot, playbackSource, opts);
}

/** Тап по строке списка: совпадение по snapshotKey с текущим — toggle, иной — прямой запуск. */
export function playOrToggle(
  snapshot: AnySnapshot,
  playbackSource: PlaySource = PLAY_SOURCE_SINGLE,
  opts: UiPlayOptions = {},
): Promise<void> {
  return usePlayerStore().playOrToggle(snapshot, playbackSource, opts);
}

/** Кнопка play/pause: дебаунс двойного клика, пинок при рассинхроне, офлайн-фолбэк — в координаторе. */
export function togglePlay(): Promise<void> {
  return usePlayerStore().togglePlay();
}

/** Ручной «вперёд»: офлайн-волна-гейт стора + решение перехода ядром. */
export function skipNext(): void {
  usePlayerStore().skipNext();
}

/** Ручной «назад»: офлайн-волна-гейт стора + порог рестарта/предыдущий решает ядро по свежей позиции. */
export function skipPrevious(): Promise<void> {
  return usePlayerStore().skipPrevious();
}

/** Перемотка в абсолютные секунды (драг ползунка, TV-пульт): локально сразу, на сервер после паузы драга. */
export function seek(seconds: number): void {
  usePlayerStore().seek(seconds);
}

/** Перемотка по доле [0..1] длительности эффективного снапшота (трек или клип). */
export function seekRatio(ratio: number): void {
  usePlayerStore().seekRatio(ratio);
}

/** Цикл repeat: off → all → one (оптимистично локально, на сервер — PATCH /options). */
export function toggleRepeat(): Promise<void> {
  return usePlayerStore().toggleRepeat();
}

/** Переключение shuffle: включение роллит новый сид перемешки, текущий трек не прерывается. */
export function toggleShuffle(): Promise<void> {
  return usePlayerStore().toggleShuffle();
}

/** Режим клипов (clips_enabled): на чистом видео выключение игнорируется. */
export function toggleClips(): Promise<void> {
  return usePlayerStore().toggleClips();
}

/** Ручной выбор качества клипа: фиксирует высоту и выключает HLS ABR-режим. */
export function setClipQuality(quality: number): void {
  usePlayerStore().setClipQuality(quality);
}

/** Вернуть HLS-качество в автоматический режим (ABR с потолком предпочтения). */
export function setClipQualityAuto(): void {
  usePlayerStore().setClipQualityAuto();
}

/** Выбор аудиодорожки HLS-манифеста (дубляж); null — дорожка по умолчанию. */
export function setClipAudioId(id: string | null): void {
  usePlayerStore().setClipAudioId(id);
}

/** Громкость в процентах [0..100] с клампом и персистом в Preferences. */
export function setVolume(percent: number): void {
  usePlayerStore().setVolume(percent);
}

/** Развернуть плеер (no-op, если ничего не выбрано). */
export function openExpanded(): void {
  usePlayerStore().openExpanded();
}

/** Свернуть развёрнутый плеер. */
export function closeExpanded(): void {
  usePlayerStore().closeExpanded();
}

/** Войти в волну с главной: играет первый непрослушанный трек серверного окна. */
export function joinWave(): Promise<boolean> {
  return usePlayerStore().joinWave();
}

/** Выбрать станцию волны (обрывает летящий выбор прежней); false — команда не прошла. */
export function selectWaveStation(stationId: string): Promise<boolean> {
  return usePlayerStore().selectWaveStation(stationId);
}

/** Добавить снапшот в конец очереди (в офлайне — локальный pending id < 0 с дошивкой на коннекте). */
export function enqueueSnapshot(snapshot: AnySnapshot): Promise<boolean> {
  return usePlayerStore().enqueueSnapshot(snapshot);
}

/** Убрать элемент очереди по id (в офлайне трогает только локальные добавки id < 0). */
export function removeQueueItem(id: number): Promise<void> {
  return usePlayerStore().removeQueueItem(id);
}

/** Перенос pending-элемента очереди с индекса from на индекс to. */
export function reorderQueue(from: number, to: number): Promise<void> {
  return usePlayerStore().reorderQueue(from, to);
}

/** Лениво загрузить очередь при первом открытии панели (повторные вызовы — no-op). */
export function ensureQueue(): Promise<void> {
  return usePlayerStore().ensureQueue();
}

/** Сделать устройство активным (ответ — полный стейт плеера, применяется сразу). */
export function activateDevice(deviceUuid: string): Promise<boolean> {
  return usePlayerStore().activateDevice(deviceUuid);
}
