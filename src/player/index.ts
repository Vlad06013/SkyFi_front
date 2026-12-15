import { bindMediaKeys } from '@/player/adapters/media-keys';
import { bindMediaSession } from '@/player/adapters/media-session';
import { createAudioDriver, setAudioDriverEvents, useAudioPlayback } from '@/player/drivers/audio/audio-driver';
import { bindPlayerOutput } from '@/player/drivers/output';
import { combineDrivers } from '@/player/drivers/types';
import { createVideoDriver, setVideoDriverEvents, useVideoPlayback } from '@/player/drivers/video/video-driver';
import { useClipResolve } from '@/player/runtime/clips/resolve';
import { bindPlayerDispatcher, createDispatcher, type PlayerDispatcher } from '@/player/runtime/dispatcher';
import { isOfflinePlayback, isOfflinePlayable } from '@/player/runtime/session';
import { useStreamPrefetch } from '@/player/runtime/prefetch';
import { usePlayerStore } from '@/player/runtime/store';

/**
 * Композиционный корень плеера (src/player): собирает ядро, драйверы
 * вывода, адаптеры входов и рантайм-подписки вокруг стора-координатора.
 * Вызывается один раз из main.ts после гидратации кеша ссылок и скачанного.
 */
export function initPlayer(): PlayerDispatcher {
  const player = usePlayerStore();
  player.bindServerPlayback();
  useAudioPlayback();

  const dispatcher = createDispatcher({
    core: {
      isOffline: () => isOfflinePlayback(),
      isPlayableOffline: (snapshot) => isOfflinePlayable(snapshot),
      rollId: () => crypto.randomUUID(),
      playbackDurationSeconds: () => player.durationSeconds || null,
    },
    driver: combineDrivers(createAudioDriver(), createVideoDriver()),
    onCommand: (command) => {
      // Факт ended с элемента: стор пропускает сессионные гейты
      // (возврат в волну / офлайн-фолбэк) и передаёт track-ended ядру.
      if (command.type === 'track-ended') player.handleTrackEnded();
    },
    onPlayIntent: (snapshot, source, position) => {
      // Ядро выбрало снапшот для игры — исполняем через серверную
      // координацию стора (локальный старт + /play).
      void player.playSnapshot(snapshot, source, { rollSeed: false, position });
    },
    onLoadContext: (source, contextRef, reason) => {
      // Конец контекста: стор расширяет страницу/станцию волны или
      // уходит в фолбэк избранного.
      void player.handleLoadContext(source, contextRef, reason);
    },
  });
  bindPlayerDispatcher(dispatcher);
  setAudioDriverEvents((event) => dispatcher.handleDriverEvent(event));
  setVideoDriverEvents((event) => dispatcher.handleDriverEvent(event));

  // Факт звука для тестов «до звука» и будущего эквалайзера.
  bindPlayerOutput();
  bindMediaKeys();
  // Нативная медиасессия: foreground-service, иначе фон глушит звук.
  bindMediaSession();
  useVideoPlayback();
  // Резолв «трек → клип» (api.md §8): после видео-движка — порядок
  // вотчеров резолв до подъёма потоков.
  useClipResolve();
  // Предзагрузка stream URL: 2 трека вперёд/назад, только на активном (§9).
  useStreamPrefetch();

  return dispatcher;
}
