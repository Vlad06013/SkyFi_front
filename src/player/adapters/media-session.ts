import { Capacitor } from '@capacitor/core';
import { MediaSession } from '@capgo/capacitor-media-session';
import type { ActionHandler, MediaSessionAction, MediaSessionPlaybackState } from '@capgo/capacitor-media-session';
import { watch } from 'vue';
import { onAudioBecomingNoisy } from '@/lib/audio-focus';
import { artistsLine, snapshotCover } from '@/lib/cover';
import { noteMediaScrub, stopMediaScrub } from '@/lib/media-scrub';
import { hardwareSkip } from '@/player/adapters/media-keys';
import { usePlayerStore } from '@/player/runtime/store';

/**
 * Нативная медиасессия (Android): при playing/paused плагин поднимает
 * foreground-service с уведомлением — без него система душит WebView
 * в фоне и музыка встаёт на паузу при сворачивании. Метаданные, состояние
 * и позиция зеркалятся из стора; кнопки уведомления/локскрина ведут в те
 * же команды, что медиа-клавиши (media-keys). Удержание next/prev на руле
 * приходит потоком seekforward/seekbackward — это перемотка (media-scrub).
 * Отключение наушников (провод/Bluetooth) — пауза через нативный
 * ресивер ACTION_AUDIO_BECOMING_NOISY (lib/audio-focus). В браузере — no-op.
 */
export function bindMediaSession() {
  if (!Capacitor.isNativePlatform()) return;
  const player = usePlayerStore();

  // Нативная сторона плагина СЪЕДАЕТ вызов на каждое событие
  // (handler.resolve закрывает PluginCall — следующее нажатие того же
  // action падает в «No handler»): без перерегистрации работало бы
  // только первое нажатие с момента bind'а (пауза — да, resume — нет).
  const on = (action: MediaSessionAction, run: ActionHandler) => {
    const register = () =>
      void MediaSession.setActionHandler({ action }, (details) => {
        register();
        run(details);
      }).catch(() => undefined);
    register();
  };
  on('play', () => {
    stopMediaScrub();
    void player.hardwareTransport('play');
  });
  on('pause', () => {
    stopMediaScrub();
    void player.hardwareTransport('pause');
  });
  on('nexttrack', () => hardwareSkip('next'));
  on('previoustrack', () => hardwareSkip('prev'));
  // Удержание кнопок руля: система шлёт поток FF/REW — крутим перемотку.
  on('seekforward', () => noteMediaScrub(1));
  on('seekbackward', () => noteMediaScrub(-1));
  on('seekto', (details) => {
    stopMediaScrub();
    if (typeof details.seekTime === 'number') player.seek(details.seekTime);
  });

  // Отключение наушников: пауза, как у любого плеера (баг 73). Пульту
  // звук не локальный — на его устройстве глушить нечего.
  onAudioBecomingNoisy(() => {
    if (!player.isActiveDevice) return;
    stopMediaScrub();
    void player.hardwareTransport('pause');
  });

  // Звук играет только с активного устройства: пульту сервис и уведомление
  // не нужны, 'none' гасит и то и другое.
  const sounding = () => player.isActiveDevice && player.effectiveCurrent != null;

  watch(
    () => player.effectiveCurrent,
    (snap) => {
      if (!snap) return;
      const artwork = snapshotCover(snap, 600);
      void MediaSession.setMetadata({
        title: snap.title,
        artist: artistsLine(snap.artists),
        album: snap.type === 'track' ? (snap.album?.title ?? undefined) : undefined,
        artwork: artwork ? [{ src: artwork }] : [],
      }).catch(() => undefined);
    },
    { immediate: true },
  );

  function pushPosition(playing: boolean) {
    const snap = player.effectiveCurrent;
    if (!sounding() || !snap) return;
    const duration =
      (snap.type === 'track' || snap.type === 'video') && snap.duration_ms ? snap.duration_ms / 1000 : 0;
    if (!duration) return;
    void MediaSession.setPositionState({
      duration,
      position: Math.min(player.positionSeconds, duration),
      // На паузе скорость 0: иначе шторка сама крутит прогресс вперёд.
      playbackRate: playing ? 1 : 0,
    }).catch(() => undefined);
  }

  watch(
    () => [sounding(), player.state.is_playing] as const,
    ([active, playing]) => {
      const playbackState: MediaSessionPlaybackState = !active ? 'none' : playing ? 'playing' : 'paused';
      void MediaSession.setPlaybackState({ playbackState }).catch(() => undefined);
      pushPosition(playing);
    },
    { immediate: true },
  );

  // Прогресс на локскрине: редкий апдейт, дальше система сама ведёт позицию
  // по playbackRate. Без duration сессия прогресс не рисует — пропускаем.
  window.setInterval(() => pushPosition(player.state.is_playing), 5_000);
}
