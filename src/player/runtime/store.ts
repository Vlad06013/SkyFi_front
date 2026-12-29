import { acceptHMRUpdate, defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { ApiError, isOfflineError, isServerUnreachableError } from '@/api/http';
import * as playerApi from '@/api/player';
import * as waveApi from '@/api/wave';
import { pendingSnapshots, sortQueue } from '@/player/core/queue';
import { contextKeyOf, createPlayerContext } from '@/player/runtime/context';
import { createPlayerQueue } from '@/player/runtime/queue';
import {
  peekAdjacent,
  resolveNext,
  resolveOfflineNext,
  resolveOfflinePrevious,
  resolvePrevious,
  snapshotKey,
  SKIP_RESTART_AFTER,
  type EngineContext,
  type NextReason,
} from '@/player/core/transitions';
import {
  advanceWaveStation,
  bindWaveFeedback,
  finishWaveListen,
  initPlayerWave,
  invalidateWave,
  joinWave,
  noteWaveFavorite,
  resetPlayerWave,
  selectWaveStation,
} from '@/player/runtime/wave';
import { recordNetEvent, registerNetActivity } from '@/lib/net-log';
import { unlockMediaPlayback } from '@/player/adapters/media-unlock';
import { clipPlaybackVideoFor, clipActiveFor, effectiveSnapshotFor } from '@/player/runtime/clips/selection';
import { createClipModeState } from '@/player/runtime/clips/state';
import { readPlayerDevicePrefs, writePlayerDevicePrefs } from '@/player/runtime/prefs';
import {
  clearPlayerCache,
  hydratePlayerCache,
  initPlayerPersist,
  markPlayerPersistReady,
  persistPlayerCache,
  resetPlayerPersist,
} from '@/player/runtime/persist';
import {
  anchorFromAudio,
  anchorPosition,
  cancelPendingSeek,
  extrapolatedPosition,
  freezePositionAt,
  hasPendingSeek,
  initPlayerClock,
  positionSeconds,
  resetPlayerClock,
  seek,
  seekRatio,
  startPositionTicker,
  writeLocalPosition,
} from '@/player/runtime/clock';
import {
  applyCommandState as applyCommandStateSync,
  applyServerState as applyServerStateSync,
  applyServerStateMerged as applyServerStateMergedSync,
  applySocketState as applySocketStateSync,
  activateDevice as activateDeviceSync,
  applyActiveDevice as applyActiveDeviceSync,
  getLastPositionPushSeconds,
  initServerSync,
  isServerStateApplied,
  resync as resyncServer,
  resetServerSync,
  setLastPositionPushSeconds,
} from '@/player/runtime/server-sync';
import {
  clearOfflineSession,
  continueOfflineDownloads as continueOfflineDownloadsSession,
  hydratePlayerSession,
  isOfflinePlayback,
  isOfflinePlayable,
  leavingOfflineWave as leavingOfflineWaveSession,
  markOfflineSession,
  resetPlayerSession,
  setResumeWaveAfterCurrent,
  shouldResumeWaveAfterCurrent,
  initPlayerSession,
} from '@/player/runtime/session';
import type { CommandResult, CorePlaybackState } from '@/player/core/types';
import { dispatchPlayerCommand, resetPlayerDispatcher, syncPlayerDispatcher } from '@/player/runtime/dispatcher';
import { onRealtimeReconnect } from '@/realtime';
import { useAuthStore } from '@/stores/auth';
import { useDevicesStore } from '@/stores/devices';
import { useDownloadsStore } from '@/stores/downloads';
import { useOnlineStore } from '@/stores/online';
import { useToastStore } from '@/stores/toast';
import type { AnySnapshot, EchoFields, PlaySource, PlayerStatePayload, PlayerStateView, RepeatMode, VideoSnapshot } from '@/types';

/**
 * Реактивный фасад плеера для UI (src/player/runtime/store): сохраняет
 * Pinia-интерфейс usePlayerStore и серверную координацию команд
 * (/play, pause/resume, repeat/shuffle/clips с оптимизмом и откатом).
 * Решения переходов делегирует ядру через runtime/dispatcher.ts;
 * серверное зеркало — server-sync.ts, офлайн-фолбэк — session.ts,
 * позиция/seek — clock.ts, очередь — queue.ts, контекст — context.ts,
 * клипы — clips/*, волна — wave.ts, кеш — persist.ts, префсы — prefs.ts.
 * UI вызывает команды через src/player/adapters/ui.ts, данные читает отсюда.
 */

const repeatCycle: RepeatMode[] = ['off', 'all', 'one'];

export const usePlayerStore = defineStore('player', () => {
  const toast = useToastStore();

  // --- Состояние (источник истины — сервер; до ответа плеера нет)

  function freshPlayerState(): PlayerStateView {
    return {
      id: 0,
      current_snapshot: null,
      position_seconds: 0,
      is_playing: false,
      repeat_mode: 'off',
      shuffle_enabled: false,
      version: 0,
      play_source: 'single',
      previous_play_source: 'single',
      previous_play_source_snapshot: null,
      context_ref: null,
      clips_enabled: false,
      shuffle_seed: null,
      active_device_id: null,
      devices: [],
    };
  }

  const state = ref<PlayerStateView>(freshPlayerState());

  const expanded = ref(false);
  const current = computed(() => state.value.current_snapshot);

  // Состояние и мутаторы клип-режима — src/player/runtime/clips/state.ts (шаг 9d).
  const clips = createClipModeState(() => current.value);
  const {
    clipMode,
    clipQuality,
    clipQualities,
    clipStreams,
    clipHls,
    clipHlsHeights,
    clipHlsAuto,
    clipAudioId,
    clipAudioTracks,
    clipVideo,
    clipAlternatives,
    clipTrackKey,
    clipResolveNonce,
    clipStatus,
  } = clips;

  /** Эффективное видео для видео-движка: чистое видео из выдачи или клип на треке. */
  const clipPlaybackVideo = computed<VideoSnapshot | null>(() =>
    clipPlaybackVideoFor(current.value, clipMode.value, clipVideo.value, clipTrackKey.value),
  );
  /** Клип реально играет — аудио-движок молчит, позицию ведёт видео. */
  const clipActive = computed(() => clipActiveFor(clipPlaybackVideo.value));
  /**
   * Эффективный снапшот воспроизведения: клип фактически подменяет трек —
   * движки и прогресс видят видео, очередь/волна/переходы — по-прежнему трек.
   * Позиция одна на оба снапшота: секунда N на клипе ≠ секунде N трека,
   * это осознанный компромисс (frontend.md §7).
   */
  const effectiveCurrent = computed<AnySnapshot | null>(() =>
    effectiveSnapshotFor(clipPlaybackVideo.value, current.value),
  );
  const volume = ref(72);

  // Очередь (api.md §6, офлайн-добавки) — src/player/runtime/queue.ts (шаг 9d).
  const playerQueue = createPlayerQueue({
    getPlayerStateId: () => state.value.id,
    toastError: (cause, fallback) => toastError(cause, fallback),
  });
  const { queue, queueLoaded } = playerQueue;

  // Материализованный контекст и его пагинация — src/player/runtime/context.ts (шаг 9d).
  const playerContext = createPlayerContext(() => state.value);
  const { contextItems } = playerContext;

  /**
   * Зеркало списков в ядре (8a): queuePending (только pending, playing_now/
   * played/skipped отсекаем) и материализованный контекст. Синхронный
   * вотчер — единая точка для всех мутаций: мосты server-sync
   * (setQueue/setContextItems/resync), локальные enqueue/reorder/remove,
   * офлайн-добавки (id < 0), dropFromQueue, резолв/пагинация/волна и
   * гидратация кеша. flush: 'sync' — playSnapshot/skipNext в том же тике
   * уже видят свежие списки, а не прошлый кадр.
   */
  watch(
    [queue, contextItems],
    ([items, ctx]) => {
      syncPlayerDispatcher({
        queuePending: pendingSnapshots(items),
        contextItems: ctx,
      });
    },
    { flush: 'sync' },
  );

  // Офлайн-тогл shuffle/repeat пишет только во вью: серверного ответа,
  // который учит зеркало, нет. Без этой синхронизации ядро листает
  // скачанное в исходном порядке. Сид с null не синхронизируем: серверный
  // стейт без shuffle_seed не должен затирать ключ зеркала (7e).
  watch(
    () => [state.value.shuffle_enabled, state.value.shuffle_seed, state.value.repeat_mode] as const,
    ([shuffleEnabled, seed, repeatMode]) => {
      syncPlayerDispatcher({
        shuffleEnabled,
        ...(seed != null ? { shuffleSeed: seed } : {}),
        repeatMode,
      });
    },
    { flush: 'sync' },
  );

  // --- Роли и команды (api.md §1.6: эхо-поля всегда с uuid устройства)

  /** Активное устройство = источник истины воспроизведения. */
  const isActiveDevice = computed(() => {
    if (isOfflinePlayback()) return true;
    const uuid = useDevicesStore().myDeviceUuid;
    return uuid != null && state.value.active_device_id === uuid;
  });

  const canCommand = computed(() => useAuthStore().isAuthed);

  function echo(): EchoFields | null {
    const origin = useDevicesStore().myDeviceUuid;
    return origin ? { origin_device_id: origin, command_id: crypto.randomUUID() } : null;
  }

  /**
   * Команда с устройством. uuid берём локальный (генерится на устройстве,
   * api.md §4); сессия уже создана логином — регистрировать нечего.
   * null — разлогинены: команда не уйдёт (этот клиент серверу неизвестен).
   */
  async function withDevice<T>(run: (fields: EchoFields) => Promise<T>): Promise<T | null> {
    const devices = useDevicesStore();
    let fields = echo();
    if (!fields) {
      if (!(await devices.ensurePresence())) return null;
      fields = echo();
      if (!fields) return null;
    }
    return run(fields);
  }

  /** Тост ошибки сети/бэка; офлайн-ошибки молчат (optimizations.md «Офлайн-гейт»). */
  function toastError(cause: unknown, fallback: string) {
    if (isOfflineError(cause)) return;
    // 401 — сессия уже сбрасывается (unauthorizedHandler → /login): тосты
    // команд в этот момент — шум на пустом экране.
    if (cause instanceof ApiError && cause.kind === 'auth') return;
    toast.show(cause instanceof Error ? cause.message : fallback, '', true);
  }

  /**
   * Команда не ушла: регистрация устройства не прошла. Почти всегда это тот
   * же обрыв сети/бэка — в офлайне молчим (обрыв виден баннером), служебные
   * формулировки про регистрацию юзеру не показываем. Разлогиненному —
   * тоже: его команды уже никому не нужны.
   */
  function toastUnregistered() {
    if (isOfflinePlayback() || !canCommand.value) return;
    toast.show('Нет соединения с сервером', 'команда не выполнена — повторите', true);
  }

  function isServerUnreachable(cause: unknown): boolean {
    return isServerUnreachableError(cause);
  }

  async function resync() {
    return resyncServer();
  }

  function applyServerStateMerged(payload: PlayerStatePayload) {
    return applyServerStateMergedSync(payload);
  }

  async function activateDevice(deviceUuid: string): Promise<boolean> {
    return activateDeviceSync(deviceUuid);
  }

  function applyActiveDevice(deviceUuid: string | null) {
    applyActiveDeviceSync(deviceUuid);
  }

  function applyServerState(payload: PlayerStatePayload, opts: { force?: boolean } = {}) {
    applyServerStateSync(payload, opts);
  }

  function applyCommandState(payload: PlayerStatePayload) {
    applyCommandStateSync(payload);
  }

  function applySocketState(payload: PlayerStatePayload) {
    applySocketStateSync(payload);
  }

  // Контекст (runtime/context.ts) и волна (runtime/wave.ts) живут в src/player/runtime/.

  // --- Движок переходов (core/transitions.ts)

  function engineContext(): EngineContext {
    return {
      current: state.value.current_snapshot,
      playSource: state.value.play_source,
      previousSource: state.value.previous_play_source,
      previous: state.value.previous_play_source_snapshot,
      repeatMode: state.value.repeat_mode,
      shuffleEnabled: state.value.shuffle_enabled,
      seed:
        state.value.shuffle_seed ??
        `static:${useAuthStore().user?.id ?? 0}:${state.value.play_source}:${state.value.context_ref ?? ''}`,
      queuePending: pendingSnapshots(queue.value),
      contextItems: contextItems.value,
    };
  }

  /**
   * Токен транспортной команды (play/restart): быстрое листание шлёт
   * команды подряд, а применяет ответ только последняя — поздний ответ
   * прежней команды не откатывает уже выбранный трек. Летящий /play
   * прежнего токена отменяем совсем: на бэк дожидается только последний.
   */
  let playToken = 0;
  let playAbort: AbortController | null = null;

  /**
   * Соседи виртуального потока для предзагрузки stream URL
   * (frontend.md §9): движок знает и очередь, и контекст, и волну.
   */
  function adjacentSnapshots(aheadCount: number, backCount: number) {
    return peekAdjacent(engineContext(), aheadCount, backCount);
  }

  /**
   * Ручной «вперёд». Стор держит два сессионных гейта: офлайн-волна
   * (вперёд = скачанное) и ждущий возврат в волну (флаг — стор же
   * снимает, шагом рулит joinWave ниже); остальное (очередь → контекст →
   * previous_* → load-context) решает ядро (8c), исполнение — тот же
   * путь, что у ended (8b). Без блокировки «переход уже идёт»: ядро
   * синхронно двигает current, а гонки /play разруливает playToken.
   */
  function skipNext() {
    cancelPendingSeek();
    // Волна + офлайн: «вперёд» не берёт следующий трек окна (его нет локально),
    // а включает скачанное избранное.
    if (leavingOfflineWaveSession()) {
      void continueOfflineDownloadsSession({ force: true });
      return;
    }
    // Скачанное играет автоматически из-за обрыва, сеть вернулась: любой
    // ручной шаг = автопереход — возвращаем в волну (баг 74). Осознанный
    // выбор пользователя флаг уже снял — тут не сработает.
    if (shouldResumeWaveAfterCurrent() && !isOfflinePlayback()) {
      setResumeWaveAfterCurrent(false);
      void joinWave();
      return;
    }
    const result = dispatchPlayerCommand({ type: 'next', reason: 'manual' });
    if (result) applyCoreTransitionResult(result);
  }

  /**
   * Автопереход по `ended` с элемента. Стор держит только сессионные
   * гейты (возврат в волну, обрыв нескачанного офлайн-буфера); «что
   * дальше» решает ядро (8b): next → onPlayIntent (playSnapshot),
   * repeat=one → seek(0)+play на элементе ядром + commitRestart здесь,
   * конец контекста → load-context в handleLoadContext.
   */
  function handleTrackEnded() {
    if (shouldResumeWaveAfterCurrent() && !isOfflinePlayback()) {
      setResumeWaveAfterCurrent(false);
      void joinWave();
      return;
    }
    // Поток доиграл буфер до конца файла: waiting не было, дальше волны
    // в офлайне нет. Скачанное избранное — тот же шаг, что и обрыв буфера.
    const current = state.value.current_snapshot;
    if (isOfflinePlayback() && (!current || !isOfflinePlayable(current))) {
      void continueOfflineDownloadsSession({ force: true });
      return;
    }
    cancelPendingSeek();
    const result = dispatchPlayerCommand({ type: 'track-ended' });
    if (result) applyCoreTransitionResult(result);
  }

  /**
   * Общий хвост переходов, решённых ядром (ended/next/previous, 8b–8c):
   * новый сид офлайн-перемешки переносим в стор (превью/фолбэк), а на
   * рестарт (repeat=one по ended или previous за порогом/в начале)
   * догоняем позицию и серверный seek(0) — элемент уже перемотан драйвером.
   */
  function applyCoreTransitionResult(result: CommandResult): void {
    if (result.state.shuffleSeed && result.state.shuffleSeed !== state.value.shuffle_seed) {
      state.value = { ...state.value, shuffle_seed: result.state.shuffleSeed };
    }
    if (result.effects.some((effect) => effect.type === 'driver-seek')) {
      void commitRestart();
    }
  }

  /**
   * Эффект load-context от ядра (конец контекста при repeat=off):
   * сначала стор пробует расширить пагинированный контекст или перейти
   * на следующую станцию конечной волны, иначе — фолбэк в избранное.
   */
  async function handleLoadContext(source: PlaySource, _contextRef: string | null, reason: NextReason): Promise<void> {
    if (source !== 'favorites') return;
    if (isOfflinePlayback()) {
      await continueOfflineDownloadsSession({ force: true });
      return;
    }
    const currentSource = state.value.play_source;
    if ((currentSource === 'search' || currentSource === 'playlist') && playerContext.hasMore()) {
      if (await playerContext.expandPage(currentSource)) {
        // Страница уже в contextItems и в зеркале (8a) — ядро пересматривает шаг.
        dispatchPlayerCommand({ type: 'next', reason });
        return;
      }
    }
    if (
      currentSource === 'wave' &&
      isActiveDevice.value &&
      waveApi.isWaveWindowExhausted(
        reason === 'ended' && state.value.current_snapshot ? snapshotKey(state.value.current_snapshot) : null,
      )
    ) {
      const advanced = await advanceWaveStation();
      if (advanced) return;
    }
    const favorites = await playerContext.loadFavorites();
    if (favorites.length) await playSnapshot(favorites[0], 'favorites', { rollSeed: false });
    else toast.show('В избранном пусто', '', true);
  }

  /**
   * Ручной «назад». Сессионные гейты — стор (офлайн-волна, ждущий
   * возврат в волну — симметрично skipNext); порог рестарта
   * (>3 с → рестарт, иначе предыдущий из виртуального потока) решает ядро
   * (8c). Позицию из часов элемента синхронизируем в зеркало ДО команды:
   * timeupdate пишет якорь стора мимо диспетчера, иначе ядро решило бы
   * по протухшей позиции последнего seek/репорта.
   */
  async function skipPrevious() {
    cancelPendingSeek();
    if (leavingOfflineWaveSession()) {
      await continueOfflineDownloadsSession({ force: true });
      return;
    }
    // Симметрично skipNext: автофолбэк ждёт возврата в волну — ручной
    // «назад» ведёт себя как автопереход (баг 74).
    if (shouldResumeWaveAfterCurrent() && !isOfflinePlayback()) {
      setResumeWaveAfterCurrent(false);
      void joinWave();
      return;
    }
    syncPlayerDispatcher({ positionSeconds: Math.round(positionSeconds.value) });
    const result = dispatchPlayerCommand({ type: 'previous' });
    if (result) applyCoreTransitionResult(result);
  }

  /**
   * Серверная сторона рестарта, решённого ядром (previous за порогом/в
   * начале, repeat=one по ended): позиция 0 в стейт/якорь и seek(0) на
   * сервер под токеном playToken; сам элемент уже перемотан драйвером (8b).
   */
  async function commitRestart() {
    state.value = {
      ...state.value,
      position_seconds: 0,
      is_playing: true,
    };
    anchorPosition();
    if (isOfflinePlayback()) markOfflineSession();
    if (!canCommand.value || isOfflinePlayback()) return;
    // Рестарт владеет транспортом: поздний ответ прежнего /play его не откатывает.
    const token = ++playToken;
    const prevPush = getLastPositionPushSeconds();
    setLastPositionPushSeconds(0);
    try {
      const payload = await withDevice((fields) => playerApi.seekTo(0, fields));
      if (token !== playToken) return;
      if (!payload) {
        setLastPositionPushSeconds(prevPush);
        return;
      }
      applyServerState(payload, { force: true });
    } catch (cause) {
      if (token !== playToken) return;
      setLastPositionPushSeconds(prevPush);
      toastError(cause, 'Не удалось перезапустить трек');
    }
  }

  /**
   * context_ref для /play (api.md §5): явный из вызова побеждает; search/
   * playlist без явного сохраняют серверный — переходы движка и next пульта
   * идут внутри того же контекста, указатель стирать нельзя (пульт = зеркало,
   * не источник контекста); queue ref не трогает (в очереди живёт прежний
   * контекст возврата); остальные источники шлют null — их ref всегда null.
   */
  function playContextRef(playbackSource: PlaySource, explicit: string | null | undefined): string | null | undefined {
    if (explicit !== undefined) return explicit;
    if (playbackSource === 'queue') return undefined;
    if (playbackSource === 'search' || playbackSource === 'playlist') return state.value.context_ref;
    return null;
  }

  /**
   * Зеркалирование выбранного снапшота в ядро через sync (без команды play):
   * стор уже запустил трек и владеет серверным раундтрипом, а эффект
   * resolve-and-load из команды play вызвал бы onPlayIntent → playSnapshot
   * повторно. Очередь и contextItems уже в зеркале (вотчер 8a сработал на
   * dropFromQueue и присваивание contextItems выше).
   */
  function mirrorPlayToCore(
    snapshot: AnySnapshot,
    playbackSource: PlaySource,
    opts: { contextRef?: string | null; position?: number },
  ) {
    const patch: Partial<CorePlaybackState> = {
      current: snapshot,
      playSource: playbackSource,
      positionSeconds: Math.max(0, Math.round(opts.position ?? 0)),
      wantPlaying: true,
    };
    const contextRef = playContextRef(playbackSource, opts.contextRef);
    if (contextRef !== undefined) patch.contextRef = contextRef;
    syncPlayerDispatcher(patch);
  }

  /** Откат оптимистичного запуска: зеркало ядра возвращается на прежний серверный стейт. */
  function mirrorViewToCore(view: PlayerStateView) {
    syncPlayerDispatcher({
      current: view.current_snapshot,
      playSource: view.play_source,
      contextRef: view.context_ref,
      positionSeconds: view.position_seconds,
      wantPlaying: view.is_playing,
    });
  }

  /**
   * Прямой запуск (api.md §5). Пользовательский тап — rollSeed: ролл сида
   * детерминированного shuffle; переходы движка ключ не трогают. Тап из
   * списка передаёт contextItems — движок строит переходы сразу, без
   * ожидания resolver. position — стартовая секунда (интент ядра).
   */
  async function playSnapshot(
    snapshot: AnySnapshot,
    playbackSource: PlaySource = 'single',
    opts: {
      rollSeed?: boolean;
      contextItems?: AnySnapshot[];
      contextRef?: string | null;
      position?: number;
      /** Внутренний вызов из автофолбэка скачанного: не сбрасывает флаг возврата в волну. */
      fromFallback?: boolean;
    } = {},
  ) {
    // До await: жест тапа ещё жив, иначе play() после get-url браузер глушит.
    unlockMediaPlayback();
    if (isOfflinePlayback() && !isOfflinePlayable(snapshot)) return;
    // Ручной выбор трека в списке (в том числе скачанного) или вход в волну —
    // это уже не автофолбэк из-за обрыва: при появлении сети в волну сами не уходим.
    if (!opts.fromFallback && (playbackSource === 'wave' || opts.rollSeed !== false)) {
      setResumeWaveAfterCurrent(false);
    }
    const startPosition = Math.max(0, Math.round(opts.position ?? 0));
    const leaving = state.value.current_snapshot;
    const sameTrack =
      leaving != null &&
      snapshotKey(leaving) === snapshotKey(snapshot) &&
      state.value.play_source === playbackSource;
    if (!sameTrack) finishWaveListen();
    cancelPendingSeek();
    playerQueue.notePlay(snapshot, playbackSource);
    const contextRef = playContextRef(playbackSource, opts.contextRef);
    if (opts.contextItems) {
      playerContext.setExplicit(
        opts.contextItems,
        contextRef === undefined ? null : contextKeyOf(playbackSource, contextRef),
      );
    }
    if (!canCommand.value || isOfflinePlayback()) {
      if (isOfflinePlayback()) markOfflineSession();
      state.value = {
        ...state.value,
        current_snapshot: snapshot,
        position_seconds: startPosition,
        is_playing: true,
        play_source: playbackSource,
      };
      anchorPosition();
      mirrorPlayToCore(snapshot, playbackSource, { ...opts, position: startPosition });
      return;
    }
    // Быстрое листание: каждый запуск — новый токен. Летящий /play прежнего
    // тапа отменяем, а его поздний ответ/ошибку отбрасываем — актуален
    // только последний запуск, где остановились.
    const token = ++playToken;
    playAbort?.abort();
    const controller = new AbortController();
    playAbort = controller;
    // Скачанный трек звучит из локального файла: старт не ждёт сервер,
    // а обрыв сети его не откатывает (баг 14) — координацию догоняем ниже.
    const localSound = isOfflinePlayable(snapshot);
    // Оптимистичный старт: на LTE ответ /play едет секунды, а тап уже выбрал
    // трек. Применяем его сразу (движки параллельно идут за потоком — звук
    // стартует раньше), при ошибке откатываемся. Пульт ждёт ответ.
    // Скачанное стартует всегда: ждать мёртвый бэк нельзя.
    const optimistic = isActiveDevice.value || localSound;
    const prevState = state.value;
    if (optimistic) {
      state.value = {
        ...state.value,
        current_snapshot: snapshot,
        position_seconds: startPosition,
        is_playing: true,
        play_source: playbackSource,
      };
      anchorPosition();
      mirrorPlayToCore(snapshot, playbackSource, { ...opts, position: startPosition });
    }
    // Пока синхронизация скачанного летит, локальный транспорт — правда:
    // reconnect сливает стейт по владению, а не подменяет его серверным
    // (механика бага 10), иначе force-подмена вернула бы старый трек.
    if (localSound) markOfflineSession();
    // /play сам назначает это устройство, если активного нет или оно офлайн
    // (api.md §4). Отдельный activate перед командой не шлём.
    // /play стартует трек с 0 и на сервере: housekeeping-broadcast'ы будут
    // нести 0 — позиция наша, слияние по владению, не подмена.
    const prevPush = getLastPositionPushSeconds();
    setLastPositionPushSeconds(0);
    try {
      const extra: { context_ref?: string | null; shuffle_seed?: string | null } = {
        shuffle_seed: opts.rollSeed === false ? undefined : crypto.randomUUID(),
      };
      if (contextRef !== undefined) extra.context_ref = contextRef;
      const payload = await withDevice((fields) =>
        playerApi.playSnapshot(snapshot, playbackSource, fields, extra, controller.signal),
      );
      if (token !== playToken) return;
      if (!payload) {
        setLastPositionPushSeconds(prevPush);
        // Скачанное уже звучит из файла: незарегистрированное устройство
        // (та же мёртвая сеть) — не повод откатывать трек и тостить.
        if (localSound) return;
        if (optimistic) {
          state.value = prevState;
          anchorPosition();
          mirrorViewToCore(prevState);
        }
        toastUnregistered();
        return;
      }
      // Сервер команду принял — офлайн-сессии скачанного больше нет.
      if (localSound) clearOfflineSession();
      // Свой ответ /play всегда с позицией 0. Устройство, которое само
      // отправило play, уже играет этот трек: пока ответ ехал, позиция
      // ушла вперёд, и force-подмена отматывает воспроизведение на начало.
      // Координацию берём с сервера, транспорт оставляем локальным.
      // Пульт звука не начинал — ждёт ответ и подменяет стейт целиком.
      if (optimistic) {
        applyServerStateMerged(payload);
        return;
      }
      // Пессимистичный старт (пульт/до активации): сервер принял команду —
      // зеркало ядра учит выбор (в оптимистичной ветке оно уже выучено).
      mirrorPlayToCore(snapshot, playbackSource, { ...opts, position: startPosition });
      applyServerState(payload, { force: true });
    } catch (cause) {
      // Отменён следующим тапом или уже неактуален — не ошибка, молча выходим.
      if (token !== playToken || controller.signal.aborted) return;
      setLastPositionPushSeconds(prevPush);
      // Мёртвый бэк не откатывает скачанный трек: он играет из файла,
      // а офлайн-сессия сохранит его при reconnect-resync (баги 10/14).
      if (localSound && isServerUnreachable(cause)) {
        useOnlineStore().noteServerUnreachable('play скачанного');
        return;
      }
      // Мёртвая зона до детекта сокета (баг 65): нескачанный трек не смог
      // стартовать по сети. Откат на прежний нескачанный трек волны всё равно
      // молчит — сразу уходим в скачанное вместо стопа на откате.
      if (optimistic && isActiveDevice.value && isServerUnreachable(cause)) {
        useOnlineStore().noteServerUnreachable('play нескачанного');
        markOfflineSession();
        if (continueOfflineDownloadsSession({ force: true })) return;
      }
      if (optimistic) {
        state.value = prevState;
        anchorPosition();
        mirrorViewToCore(prevState);
      }
      toastError(cause, 'Не удалось включить');
      void resync();
    } finally {
      if (playAbort === controller) playAbort = null;
    }
  }

  /**
   * Тап по строке списка (единое поведение списков): текущий снапшот —
   * пауза/плей (togglePlay: при рассинхроне пинает элемент), иной — прямой
   * запуск. Совпадение по snapshotKey, а не по идентичности объектов.
   */
  async function playOrToggle(
    snapshot: AnySnapshot,
    playbackSource: PlaySource = 'single',
    opts: { rollSeed?: boolean; contextItems?: AnySnapshot[]; contextRef?: string | null } = {},
  ) {
    const current = state.value.current_snapshot;
    if (current && snapshotKey(current) === snapshotKey(snapshot)) {
      await togglePlay();
      return;
    }
    await playSnapshot(snapshot, playbackSource, opts);
  }

  /**
   * Транспортный приказ элементу — через ядро (7c): стор решает, когда и
   * что менять, ядро отражает намерение (wantPlaying) и исполняет приказ
   * драйвером. Явные pause/resume, не toggle: стор — источник правды о
   * намерении, зеркалу не нужно знать прежнее состояние.
   */
  function dispatchTransport(wantPlaying: boolean) {
    dispatchPlayerCommand({ type: wantPlaying ? 'resume' : 'pause' });
  }

  /** Второй toggle в тот же клик (кнопка паузы в клипе сносит иконку, клик проваливается на экран). */
  let lastToggleAt = 0;

  async function togglePlay() {
    const now = Date.now();
    if (now - lastToggleAt < 400) return;
    lastToggleAt = now;
    if (isOfflinePlayback()) {
      unlockMediaPlayback();
      const current = state.value.current_snapshot;
      const playable = current != null && isOfflinePlayable(current);
      // Буфер ещё звучит — тап это пауза. Иначе нескачанный поток
      // включать нечем: стартуем скачанное избранное. Залипший
      // «играет» на оборванном буфере — тот же случай, не пауза.
      if (!playable && !(state.value.is_playing && audioPlaying.value && !playbackStalled.value)) {
        void continueOfflineDownloadsSession({ force: true, manual: true });
        return;
      }
      if (state.value.is_playing && !audioPlaying.value) {
        dispatchTransport(true);
        return;
      }
      // Перед остановкой локальную позицию кладём в стейт: иначе сырое
      // position_seconds (последний seek/репорт) протухало, и пауза
      // прыгала прогрессом назад, часто в 0.
      if (isOfflinePlayback()) markOfflineSession();
      writeLocalPosition();
      state.value = {
        ...state.value,
        is_playing: !state.value.is_playing,
      };
      anchorPosition();
      dispatchTransport(state.value.is_playing);
      return;
    }
    if (!canCommand.value) {
      writeLocalPosition();
      state.value = {
        ...state.value,
        is_playing: !state.value.is_playing,
      };
      anchorPosition();
      dispatchTransport(state.value.is_playing);
      return;
    }
    const wasPlaying = state.value.is_playing;
    // Рассинхрон после загрузки страницы/сбоя потока: сервер уверен, что
    // играем, а элемент активного устройства молчит (автоплей отклонён,
    // ссылка протухла). Обычный toggle дал бы паузу — и второй тап (resume)
    // не помог бы: is_playing не меняется, вотчеры элемент не пинают.
    // Пинаем движок напрямую, сервер не трогаем.
    if (wasPlaying && isActiveDevice.value && !audioPlaying.value) {
      // Загрузка (резолв клипа, get-url, прогрев) — не рассинхрон: тап во
      // время неё — честная пауза. В клип-режиме звук резолвом больше не
      // маскируется, и без этого выхода пауза была бы недоступна до кадра.
      if (engineLoading.value || streamWarming.value || clipStatus.value === 'resolving') {
        await commitTransport(false);
        return;
      }
      unlockMediaPlayback();
      dispatchTransport(true);
      return;
    }
    await commitTransport(!wasPlaying);
  }

  let hardwareAt = 0;

  /**
   * Медиа-клавиша. В отличие от togglePlay, пауза уходит на бэк даже если
   * элемент уже замолчал сам: иначе сервер остаётся в play.
   */
  async function hardwareTransport(action: 'play' | 'pause') {
    if (action === 'pause' && !state.value.is_playing) return;
    if (action === 'play' && state.value.is_playing) {
      if (isActiveDevice.value && !audioPlaying.value) {
        unlockMediaPlayback();
        dispatchTransport(true);
      }
      return;
    }
    const now = Date.now();
    if (now - hardwareAt < 350) return;
    hardwareAt = now;
    await commitTransport(action === 'play');
  }

  async function commitTransport(wantPlaying: boolean) {
    if (state.value.is_playing === wantPlaying) return;
    if (wantPlaying) unlockMediaPlayback();
    if (!canCommand.value || isOfflinePlayback()) {
      if (!wantPlaying) cancelPendingSeek();
      // Играть нескачанное в офлайне нечем — иначе «play» без звука,
      // с бегущим ползунком. Вместо тишины — скачанное избранное.
      if (wantPlaying && (!state.value.current_snapshot || !isOfflinePlayable(state.value.current_snapshot))) {
        void continueOfflineDownloadsSession({ force: true, manual: true });
        return;
      }
      if (isOfflinePlayback()) markOfflineSession();
      writeLocalPosition();
      state.value = {
        ...state.value,
        is_playing: wantPlaying,
      };
      anchorPosition();
      dispatchTransport(wantPlaying);
      return;
    }
    const wasPlaying = !wantPlaying;
    // Оптимистично, с откатом по ошибке. Пауза сама
    // увозит позицию — висящий seek отменяем, чтобы не дёргать бэк дважды.
    if (wasPlaying) cancelPendingSeek();
    writeLocalPosition();
    state.value = {
      ...state.value,
      is_playing: wantPlaying,
    };
    anchorPosition();
    dispatchTransport(wantPlaying);
    const prevPush = getLastPositionPushSeconds();
    try {
      if (wasPlaying) setLastPositionPushSeconds(Math.round(extrapolatedPosition.value));
      const payload = await withDevice((fields) =>
        wasPlaying
          ? playerApi.pausePlayback(fields, Math.round(extrapolatedPosition.value))
          : playerApi.resumePlayback(fields),
      );
      if (!payload) {
        setLastPositionPushSeconds(prevPush);
        // Скачанное переживает мёртвый бэк локально (та же логика, что в playSnapshot).
        if (state.value.current_snapshot && isOfflinePlayable(state.value.current_snapshot)) {
          markOfflineSession();
          return;
        }
        if (wantPlaying && isActiveDevice.value && isOfflinePlayback()) {
          if (continueOfflineDownloadsSession({ force: true })) return;
        }
        state.value = {
          ...state.value,
          is_playing: wasPlaying,
        };
        anchorPosition();
        dispatchTransport(wasPlaying);
        toastUnregistered();
        return;
      }
      applyServerState(payload, { force: true });
    } catch (cause) {
      setLastPositionPushSeconds(prevPush);
      if (isServerUnreachable(cause)) {
        if (state.value.current_snapshot && isOfflinePlayable(state.value.current_snapshot)) {
          useOnlineStore().noteServerUnreachable('транспорт скачанного');
          markOfflineSession();
          return;
        }
        if (wantPlaying && isActiveDevice.value) {
          useOnlineStore().noteServerUnreachable('resume нескачанного');
          markOfflineSession();
          if (continueOfflineDownloadsSession({ force: true })) return;
        }
      }
      state.value = {
        ...state.value,
        is_playing: wasPlaying,
      };
      anchorPosition();
      dispatchTransport(wasPlaying);
      toastError(cause, 'Не удалось переключить воспроизведение');
      void resync();
    }
  }

  async function toggleRepeat() {
    const index = repeatCycle.indexOf(state.value.repeat_mode);
    const next = repeatCycle[(index + 1) % repeatCycle.length];
    if (!canCommand.value || isOfflinePlayback()) {
      state.value = { ...state.value, repeat_mode: next };
      return;
    }
    try {
      const payload = await withDevice((fields) => playerApi.patchPlaybackOptions({ repeat_mode: next }, fields));
      if (!payload) return;
      applyCommandState(payload);
    } catch (cause) {
      toastError(cause, 'Не удалось сменить повтор');
    }
  }

  async function toggleShuffle() {
    const next = !state.value.shuffle_enabled;
    if (!canCommand.value || isOfflinePlayback()) {
      state.value = {
        ...state.value,
        shuffle_enabled: next,
        shuffle_seed: next ? crypto.randomUUID() : null,
      };
      return;
    }
    // Включение — ролл ключа («перемешать заново»); выключение — seed: null.
    const seed = next ? crypto.randomUUID() : null;
    try {
      const payload = await withDevice((fields) => playerApi.patchPlaybackOptions({ shuffle_enabled: next }, fields, seed));
      if (!payload) return;
      applyCommandState(payload);
    } catch (cause) {
      toastError(cause, 'Не удалось переключить shuffle');
    }
  }

  // Позиция (якорь/экстраполяция/тикер репортов) и seek с отложенным
  // коммитом живут в src/player/runtime/clock.ts (initPlayerClock ниже).

  /** Аудио-элемент активного устройства реально звучит (метит композабл по событиям). */
  const audioPlaying = ref(false);

  // Уход в офлайн посреди своего воспроизведения — уже офлайн-сессия,
  // даже если локальной команды ещё не было. Иначе reconnect, пока буфер
  // доигрывает (или уже играет скачанное), force-подменой воскрешает волну.
  watch(
    () => useOnlineStore().isOnline,
    (online, prev) => {
      if (online !== false || prev === false) return;
      const uuid = useDevicesStore().myDeviceUuid;
      const wasActive = uuid != null && state.value.active_device_id === uuid;
      if (state.value.is_playing && (wasActive || audioPlaying.value)) markOfflineSession();
    },
  );
  /**
   * Видео ждёт буфер (`waiting`/`stalled`) при включённом воспроизведении.
   * `playing` уже был, поэтому audioPlaying остаётся true — без этого флага
   * ползунок дальше тикает по часам, хотя кадр стоит.
   */
  const playbackStalled = ref(false);

  function setAudioPlaying(playing: boolean) {
    audioPlaying.value = playing;
  }

  /** Застыть на текущей секунде и продолжить с неё, когда буфер доедет. */
  function setPlaybackStalled(stalled: boolean, atSeconds?: number) {
    if (playbackStalled.value === stalled && atSeconds == null) return;
    const measured = atSeconds != null && Number.isFinite(atSeconds) ? atSeconds : extrapolatedPosition.value;
    freezePositionAt(measured);
    playbackStalled.value = stalled;
  }

  /** Текущий движок грузит поток/резолвит клип — реконсиляцию-паузу держим, пока грузится. */
  const engineLoading = ref(false);

  function setEngineLoading(loading: boolean) {
    engineLoading.value = loading;
  }

  /**
   * Движок применил поток и ждёт, пока элемент реально заиграет (`playing`).
   * canplay для холодного HLS врёт: буфер на один кадр есть, а сегмент с
   * origin ещё десятки секунд — это ожидание, не рассинхрон. Пока греемся,
   * реконсиляция «честной паузы» молчит, иначе resume тут же добивается паузой.
   */
  const streamWarming = ref(false);

  function setStreamWarming(warming: boolean) {
    streamWarming.value = warming;
  }

  /** Трек ещё без звука: качается ссылка или поток. Клип сюда не входит. */
  const audioLoading = computed(
    () =>
      !clipActive.value &&
      current.value?.type === 'track' &&
      state.value.is_playing &&
      (engineLoading.value || streamWarming.value),
  );

  // --- Подмена значка: фактическое воспроизведение против мнения сервера

  /**
   * Рассинхрон: сервер уверен, что играем, а элемент активного устройства
   * молчит (после загрузки страницы автоплей отклонён, протухший поток).
   * Пульт и гости зеркалят сервер — им верить нечему. Загрузка — не
   * рассинхрон: резолв клипа, get-url и прогрев до первого кадра держат
   * честную тишину со спиннером — значок паузы на них не подменяем
   * (в клип-режиме аудио резолв больше не маскирует своим звуком).
   */
  const playbackDesynced = computed(
    () =>
      state.value.is_playing &&
      !!state.value.current_snapshot &&
      canCommand.value &&
      isActiveDevice.value &&
      !audioPlaying.value &&
      !engineLoading.value &&
      !streamWarming.value &&
      clipStatus.value !== 'resolving',
  );
  /** Мгновенная подмена мелькает на переходах (подгрузка потока ~секунду). */
  const DESYNC_GRACE_MS = 1_500;
  /** Рассинхрон дольше грейса — показываем паузу честно. */
  const desyncGracePassed = ref(false);
  let desyncTimer: ReturnType<typeof setTimeout> | null = null;
  watch(playbackDesynced, (desynced) => {
    if (desyncTimer) {
      clearTimeout(desyncTimer);
      desyncTimer = null;
    }
    if (!desynced) {
      desyncGracePassed.value = false;
      return;
    }
    desyncTimer = setTimeout(() => {
      desyncTimer = null;
      desyncGracePassed.value = true;
    }, DESYNC_GRACE_MS);
  });

  /** Реальная пауза с текущей позицией — реконсиляция рассинхрона. */
  function pauseToServer() {
    const fields = echo();
    if (!fields) return;
    const prevPush = getLastPositionPushSeconds();
    setLastPositionPushSeconds(Math.round(extrapolatedPosition.value));
    void playerApi
      .pausePlayback(fields, Math.round(extrapolatedPosition.value))
      .then((payload) => applyServerState(payload, { force: true }))
      .catch(() => {
        setLastPositionPushSeconds(prevPush);
        /* следующий виток догонит */
      });
  }

  /**
   * Одноразовая реконсиляция загрузки: свежая страница сама не играет
   * (автоплей без жеста отклонён — в WebView APK всегда), а сервер присылает
   * `is_playing=true` с прошлой сессии. Вместо секунд притворства шлём сразу
   * честную паузу — сервер и пульты сразу знают правду. Одноразово: дальше
   * застрявший рассинхрон добирает обычная реконсиляция.
   */
  let bootPauseSent = false;

  function reconcileBoot() {
    if (bootPauseSent) return;
    bootPauseSent = true;
    if (!isActiveDevice.value || !canCommand.value || !state.value.is_playing) return;
    pauseToServer();
  }

  /**
   * Реконсиляция с сервером: это активное устройство, сервер уверен, что
   * играем, а элемент молчит и поток не грузится — значит воспроизведения
   * нет (автоплей отклонён при загрузке, протухший поток). Шлём реальную
   * паузу, чтобы сервер и пульты узнали правду, а не местную подмену значка.
   */
  const DESYNC_CONFIRM_MS = 3_000;
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  watch([playbackDesynced, engineLoading, streamWarming], ([desynced, loading, warming]) => {
    if (reconcileTimer) {
      clearTimeout(reconcileTimer);
      reconcileTimer = null;
    }
    if (!desynced || loading || warming) return;
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null;
      // К тику всё могло переиграться (медленный буфер, тап) — перепроверяем.
      if (!playbackDesynced.value || engineLoading.value || streamWarming.value) return;
      // Автопауза выключена: код на месте, вызов не стартует.
      // pauseToServer();
    }, DESYNC_CONFIRM_MS);
  });

  /** Фактическое воспроизведение для UI: иконка плея, эквалайзер, анимации. */
  const isPlaying = computed(() => {
    if (!state.value.is_playing) return false;
    if (!playbackDesynced.value) return true;
    return !desyncGracePassed.value;
  });

  const ensureQueue = playerQueue.ensureQueue;
  const refreshQueue = playerQueue.refreshQueue;
  const enqueueSnapshot = playerQueue.enqueueSnapshot;
  const removeQueueItem = playerQueue.removeQueueItem;
  const reorderQueue = playerQueue.reorderQueue;

  // --- Производные для UI

  // Громкость и качество клипа живут в Preferences, как история поиска.
  // Режим клипов здесь не храним: серверный clips_enabled — источник истины,
  // устройства иначе расходились бы в режиме (на одном видео, на другом аудио).
  // Качество наоборот локальное (экраны устройств разные, сокетами его не
  // синхронизируем). Персистим именно выбор пользователя: рабочий clipQuality
  // клампится по потокам прогрессива и затёр бы предпочтение.
  let prefsHydrating = true;
  let volumeTouched = false;
  let prefsTimer: ReturnType<typeof setTimeout> | null = null;

  function rememberPlayerPrefs() {
    if (prefsHydrating) return;
    if (prefsTimer) clearTimeout(prefsTimer);
    prefsTimer = setTimeout(() => {
      prefsTimer = null;
      void writePlayerDevicePrefs({
        volume: volume.value,
        ...clips.getQualityPreference(),
      });
    }, 200);
  }

  watch(volume, rememberPlayerPrefs);

  void readPlayerDevicePrefs().then((saved) => {
    if (saved && !volumeTouched) volume.value = saved.volume;
    if (saved) clips.hydrateQualityPreference(saved.clipQuality, saved.clipHlsAuto);
    prefsHydrating = false;
    if (volumeTouched || clips.hasTouchedQuality()) rememberPlayerPrefs();
  });
  const title = computed(() => current.value?.title ?? '');
  const artist = computed(() =>
    current.value?.artists.map((a) => a.name).join(', ') ?? '',
  );
  const previewNext = computed<AnySnapshot | null>(() => {
    // При уходе из нескачанной волны фолбэк выбирает случайный скачанный трек:
    // показывать первый из списка в превью было бы обещанием не того трека.
    if (leavingOfflineWaveSession()) return null;
    // Автофолбэк ждёт возврата в волну: следующий шаг — волна (конкретного
    // трека в превью нет), а не следующий скачанный из контекста (баг 74).
    if (shouldResumeWaveAfterCurrent() && !isOfflinePlayback()) return null;
    const action = isOfflinePlayback()
      ? resolveOfflineNext(engineContext(), 'manual', isOfflinePlayable, () => crypto.randomUUID()).action
      : resolveNext(engineContext(), 'manual');
    return action.action === 'play' ? action.snapshot : null;
  });
  const previewPrevious = computed<AnySnapshot | null>(() => {
    if (leavingOfflineWaveSession()) return null;
    if (shouldResumeWaveAfterCurrent() && !isOfflinePlayback()) return null;
    const action = isOfflinePlayback()
      ? resolveOfflinePrevious(engineContext(), SKIP_RESTART_AFTER, isOfflinePlayable)
      : resolvePrevious(engineContext(), SKIP_RESTART_AFTER);
    return action.action === 'play' ? action.snapshot : null;
  });

  /**
   * Шаг переключит что-то, даже если конкретный трек в превью неизвестен
   * (конец контекста → фолбэк избранного, уход в скачанное офлайн, ждущий
   * возврат в волну). Гейт свайпа смотрит сюда, а не на previewNext —
   * иначе свайп отскакивал бы в состояниях, где переход реален.
   */
  const canStepNext = computed(() => {
    if (previewNext.value) return true;
    if (leavingOfflineWaveSession()) return true;
    if (shouldResumeWaveAfterCurrent() && !isOfflinePlayback()) return true;
    const action = isOfflinePlayback()
      ? resolveOfflineNext(engineContext(), 'manual', isOfflinePlayable, () => crypto.randomUUID()).action
      : resolveNext(engineContext(), 'manual');
    return action.action !== 'noop';
  });
  const canStepPrevious = computed(() => {
    if (previewPrevious.value) return true;
    if (leavingOfflineWaveSession()) return true;
    if (shouldResumeWaveAfterCurrent() && !isOfflinePlayback()) return true;
    const action = isOfflinePlayback()
      ? resolveOfflinePrevious(engineContext(), SKIP_RESTART_AFTER, isOfflinePlayable)
      : resolvePrevious(engineContext(), SKIP_RESTART_AFTER);
    return action.action !== 'noop';
  });
  const album = computed(() => {
    const snap = current.value;
    if (snap?.type === 'track') return snap.album?.title ?? '';
    return '';
  });
  const durationSeconds = computed(() => {
    // Длительность эффективного снапшота: в клип-режиме ползунок живёт
    // по длительности клипа, а не трека.
    const snap = effectiveCurrent.value;
    if (snap && (snap.type === 'track' || snap.type === 'video')) {
      return (snap.duration_ms ?? 0) / 1000;
    }
    return 0;
  });
  const progress = computed(() => {
    const duration = durationSeconds.value;
    if (!duration) return 0;
    return Math.min(100, (extrapolatedPosition.value / duration) * 100);
  });
  /**
   * Плавное заполнение только на тике воспроизведения (~1 с).
   * Сброс в 0, старт с позиции и seek — сразу, без доезда.
   */
  const progressSmooth = ref(false);
  watch(progress, (next, prev) => {
    const step = next - (prev ?? 0);
    const duration = durationSeconds.value;
    const tickPct = duration > 0 ? (1.5 / duration) * 100 : 0;
    // Пульт звука не имеет, но зеркало играет — ползунок тоже ползёт плавно.
    const sounding = audioPlaying.value || (!isActiveDevice.value && canCommand.value);
    const flowing = isPlaying.value && sounding && !engineLoading.value && !streamWarming.value && !playbackStalled.value;
    progressSmooth.value = flowing && step > 0 && step <= tickPct;
  });

  // --- Режим клипов (api.md §8): серверный флаг clips_enabled — все
  // --- устройства играют в одном режиме (PATCH /options, бродкаст).
  // --- Локальный clipMode — зеркало флага; движки и UI следят за ним.

  const applyClipsEnabled = clips.applyClipsEnabled;

  async function toggleClips() {
    // Чистое видео не на что переключать: выключение оставило бы пустой звук.
    if (current.value?.type === 'video') return;
    if (!canCommand.value || isOfflinePlayback()) {
      // Мок-режим и офлайн: сервера нет — тоглим локально, движок следит за clipMode.
      if (clipMode.value) {
        clipMode.value = false;
        clearClip();
      } else {
        clipMode.value = true;
      }
      state.value = { ...state.value, clips_enabled: clipMode.value };
      return;
    }
    const next = !clipMode.value;
    const prev = clipMode.value;
    // Оптимистично, с откатом: движок начинает резолв клипа сразу, без
    // ожидания ответа (пульт увидит бродкастом).
    clipMode.value = next;
    if (!next) clearClip();
    try {
      const payload = await withDevice((fields) => playerApi.patchPlaybackOptions({ clips_enabled: next }, fields));
      if (!payload) {
        clipMode.value = prev;
        if (!prev) clearClip();
        toastUnregistered();
        return;
      }
      applyCommandState(payload);
    } catch (cause) {
      clipMode.value = prev;
      if (!prev) clearClip();
      toastError(cause, 'Не удалось переключить режим клипов');
      void resync();
    }
  }

  const setClipResolving = clips.setClipResolving;
  const setClipResolved = clips.setClipResolved;
  const setClipUnavailable = clips.setClipUnavailable;
  const clearClip = clips.clearClip;
  const noteVideoBound = clips.noteVideoBound;
  const setClipStreams = clips.setClipStreams;
  const clampClipQualityToStreams = clips.clampClipQualityToStreams;
  const setClipHls = clips.setClipHls;
  const setClipHlsHeights = clips.setClipHlsHeights;
  const setClipAudioTracks = clips.setClipAudioTracks;
  const setClipAudioId = clips.setClipAudioId;

  function setClipQuality(quality: number) {
    clips.setClipQuality(quality);
    rememberPlayerPrefs();
  }

  function setClipQualityAuto() {
    clips.setClipQualityAuto();
    rememberPlayerPrefs();
  }

  function openExpanded() {
    if (current.value) expanded.value = true;
  }

  function closeExpanded() {
    expanded.value = false;
  }

  function setVolume(percent: number) {
    volumeTouched = true;
    volume.value = Math.round(Math.min(100, Math.max(0, percent)));
  }

  // --- Жизненный цикл: старт/реконнект

  let unbindReconnect: (() => void) | null = null;

  /**
   * Полный локальный стоп по выходу из аккаунта (и по 401): звук, летящие
   * команды, очередь, контекст, тикер позиции, закачки. Без него после
   * logout продолжала играть песня (офлайн-ветка isActiveDevice не глушит,
   * медиасессия могла возобновить), а догоняющие запросы с мёртвым токеном
   * сыпали тостами ошибок.
   */
  function teardownLocalPlayback() {
    playAbort?.abort();
    playAbort = null;
    playToken += 1;
    resetPlayerWave();
    resetPlayerSession();
    resetPlayerDispatcher();
    setLastPositionPushSeconds(null);
    state.value = freshPlayerState();
    resetPlayerClock();
    resetPlayerPersist();
    playerQueue.reset();
    playerContext.reset();
    expanded.value = false;
    clips.resetClips();
    audioPlaying.value = false;
    playbackStalled.value = false;
    useDownloadsStore().cancelActive();
  }

  // Серверное зеркало живёт вне стора (src/player/runtime/server-sync.ts):
  // стейт и локальные помощники получает через этот мост.
  initServerSync({
    getState: () => state.value,
    replaceState: (next) => {
      state.value = next;
      // Зеркало ядра (7e): единый choke-point серверных подмен — учим его
      // фактам, иначе remote-правки с другого устройства расходили бы
      // зеркало с реальностью (решения ядром, шаг 8, требуют честного
      // зеркала). Ключи с null/undefined пропускаем: {...state, ...patch}
      // перезаписал бы их явным undefined.
      const patch: Parameters<typeof syncPlayerDispatcher>[0] = {
        current: next.current_snapshot,
        playSource: next.play_source,
        contextRef: next.context_ref,
        repeatMode: next.repeat_mode,
        shuffleEnabled: next.shuffle_enabled,
        wantPlaying: next.is_playing,
        positionSeconds: next.position_seconds,
      };
      if (next.previous_play_source != null) patch.previousSource = next.previous_play_source;
      if (next.previous_play_source_snapshot != null) patch.previous = next.previous_play_source_snapshot;
      if (next.shuffle_seed != null) patch.shuffleSeed = next.shuffle_seed;
      syncPlayerDispatcher(patch);
    },
    getQueue: () => queue.value,
    setQueue: (items) => {
      queue.value = items;
    },
    setQueueLoaded: (value) => {
      queueLoaded.value = value;
    },
    setContextItems: (items) => {
      playerContext.setItems(items);
    },
    isAudioPlaying: () => audioPlaying.value,
    isActiveDevice: () => isActiveDevice.value,
    canCommand: () => canCommand.value,
    anchorPosition,
    writeLocalPosition,
    applyServerDevices: (devices) => useDevicesStore().applyServerDevices(devices),
    applyClipsEnabled,
    syncContextWithSource: () => void playerContext.syncWithSource(),
    toastError,
    toastUnregistered,
    withDevice,
  });

  // Офлайн-сессия живёт вне стора (src/player/runtime/session.ts):
  // обратную связь (play/стейт/правки) она получает через этот мост.
  initPlayerSession({
    play: (snapshot, source, opts) =>
      playSnapshot(snapshot, source, { contextItems: opts?.contextItems, fromFallback: true }),
    getState: () => state.value,
    patchState: (patch) => {
      const transportChanged = patch.is_playing !== undefined && patch.is_playing !== state.value.is_playing;
      state.value = { ...state.value, ...patch };
      if (transportChanged) dispatchTransport(state.value.is_playing);
    },
  });

  // Часы позиции и seek живут в src/player/runtime/clock.ts (шаг 9b).
  initPlayerClock({
    getState: () => state.value,
    setPositionSeconds: (seconds) => {
      state.value = { ...state.value, position_seconds: seconds };
    },
    getDurationSeconds: () => durationSeconds.value,
    isActiveDevice: () => isActiveDevice.value,
    canCommand: () => canCommand.value,
    isServerUnreachable,
    withDevice,
    applyServerStateMerged,
    toastError,
  });

  // Кеш плеера в IndexedDB живёт в src/player/runtime/persist.ts (шаг 9b).
  initPlayerPersist({
    getCache: () => ({
      state: state.value,
      queue: queue.value,
      contextItems: contextItems.value,
    }),
    isServerStateApplied,
    applyHydrated: (cache) => {
      state.value = cache.state;
      queue.value = sortQueue(cache.queue ?? []);
      queueLoaded.value = true;
      playerContext.hydrate(
        cache.contextItems ?? [],
        contextKeyOf(cache.state.play_source, cache.state.context_ref),
      );
      anchorPosition();
    },
  });

  watch([state, queue, contextItems], () => persistPlayerCache());

  // Волна (окно, станции, фидбек непрослушанного) — src/player/runtime/wave.ts (шаг 9c).
  initPlayerWave({
    getState: () => state.value,
    play: (snapshot, source, opts) => playSnapshot(snapshot, source, { contextItems: opts?.contextItems }),
    reloadWaveContext: () => {
      playerContext.reloadWave();
    },
    isActiveDevice: () => isActiveDevice.value,
    isAudioPlaying: () => audioPlaying.value,
    getProgressRatio: () => progress.value / 100,
    getPositionSeconds: () => positionSeconds.value,
    withDevice,
    toastError,
    toastUnregistered,
  });
  bindWaveFeedback();

  function bindServerPlayback() {
    const auth = useAuthStore();
    watch(
      () => [auth.isAuthed, useOnlineStore().isOnline] as const,
      ([authed, online]) => {
        if (authed) {
          startPositionTicker();
          unbindReconnect ??= onRealtimeReconnect(() => {
            void playerQueue.syncAfterConnect();
            void resync();
          });
          const userId = auth.user?.id;
          void (async () => {
            if (userId) {
              await Promise.all([hydratePlayerCache(userId), hydratePlayerSession(userId)]);
            }
            if (!useAuthStore().isAuthed) return;
            markPlayerPersistReady();
            if (online !== true) return;
            void playerQueue.syncAfterConnect();
            void resync();
          })();
        } else {
          resetPlayerPersist();
          resetServerSync();
          teardownLocalPlayback();
          void clearPlayerCache();
          unbindReconnect?.();
          unbindReconnect = null;
        }
      },
      { immediate: true },
    );
  }

  // Диагностика офлайн-флапа: журнал зондов на экране
  // настроек показывает, что делало приложение в момент промаха health.
  // «get-url» и «ждёт playing» разделены: это разные узкие места (запрос
  // ссылки против ожидания первого кадра); запас буфера и ступень HLS
  // добавляют пробы движков ('клип'/'звук').
  registerNetActivity('player', () => {
    const parts: string[] = [];
    if (state.value.is_playing) parts.push(audioPlaying.value ? 'играет' : 'play без звука');
    if (engineLoading.value) parts.push('get-url');
    if (streamWarming.value) parts.push('ждёт playing');
    if (playbackStalled.value) parts.push('буфер');
    if (hasPendingSeek()) parts.push('seek');
    return parts.length ? parts.join(' · ') : null;
  });

  // Переходы активного устройства — в журнал сети: «активация слетела»
  // в поле иначе не отличить от команды пульта (источник виден по соседним
  // записям: presence/disconnect/коннекты).
  watch(
    () => state.value.active_device_id,
    (active, prev) => {
      if (active === prev) return;
      const mine = useDevicesStore().myDeviceUuid;
      const mark = (uuid: string | null) => (uuid == null ? '—' : uuid === mine ? 'это устройство' : uuid);
      recordNetEvent('active-device', `${mark(prev)} → ${mark(active)}`);
    },
  );

  return {
    state,
    expanded,
    // Автопауза при загрузке выключена (см. applyServerState): функция
    // выставлена наружу, чтобы не быть мёртвым кодом, вызов не стартует.
    reconcileBoot,
    clipMode,
    clipQuality,
    clipQualities,
    clipStreams,
    clipHls,
    clipHlsHeights,
    clipHlsAuto,
    clipAudioId,
    clipAudioTracks,
    clipVideo,
    clipAlternatives,
    clipTrackKey,
    clipResolveNonce,
    clipStatus,
    clipPlaybackVideo,
    clipActive,
    setClipStreams,
    clampClipQualityToStreams,
    setClipHls,
    setClipHlsHeights,
    setClipAudioTracks,
    setClipAudioId,
    setClipQualityAuto,
    setClipResolving,
    setClipResolved,
    setClipUnavailable,
    clearClip,
    noteVideoBound,
    volume,
    queue,
    queueLoaded,
    isActiveDevice,
    current,
    effectiveCurrent,
    title,
    artist,
    previewNext,
    previewPrevious,
    canStepNext,
    canStepPrevious,
    skipRestartAfter: SKIP_RESTART_AFTER,
    album,
    durationSeconds,
    progress,
    progressSmooth,
    positionSeconds,
    audioPlaying,
    playbackStalled,
    engineLoading,
    streamWarming,
    audioLoading,
    isPlaying,
    setAudioPlaying,
    setPlaybackStalled,
    setEngineLoading,
    setStreamWarming,
    anchorFromAudio,
    togglePlay,
    hardwareTransport,
    toggleShuffle,
    toggleRepeat,
    playSnapshot,
    playOrToggle,
    ensureQueue,
    refreshQueue,
    enqueueSnapshot,
    removeQueueItem,
    reorderQueue,
    skipNext,
    skipPrevious,
    adjacentSnapshots,
    handleTrackEnded,
    handleLoadContext,
    continueOfflineDownloads: continueOfflineDownloadsSession,
    seek,
    seekRatio,
    toggleClips,
    setClipQuality,
    openExpanded,
    closeExpanded,
    setVolume,
    applyServerState,
    applySocketState,
    applyActiveDevice,
    activateDevice,
    resync,
    invalidateWave,
    joinWave,
    selectWaveStation,
    noteWaveFavorite,
    bindServerPlayback,
  };
});

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(usePlayerStore, import.meta.hot));
}
