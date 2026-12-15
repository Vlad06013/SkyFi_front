import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Router } from 'vue-router';
import {
  activateDevice,
  closeExpanded,
  enqueueSnapshot,
  openExpanded,
  openSnapshot,
  playOrToggle,
  playSnapshot,
  seek,
  seekRatio,
  selectWaveStation,
  setClipAudioId,
  setClipQuality,
  setClipQualityAuto,
  setVolume,
  skipNext,
  skipPrevious,
  toggleClips,
  togglePlay,
  toggleRepeat,
  toggleShuffle,
} from '@/player/adapters/ui';
import { usePlayerStore } from '@/player/runtime/store';
import type { AnySnapshot } from '@/types';

const pushMock = vi.fn();
const router = { push: pushMock } as unknown as Router;

const track: AnySnapshot = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: '123',
  title: 'трек',
  artists: [{ name: 'артист' }],
  duration_ms: 200_000,
  cover_url: null,
  album: null,
  stream_url: null,
};

describe('player/adapters/ui: openSnapshot', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('трек → в плеер', () => {
    openSnapshot(router, track);
    expect(usePlayerStore().current?.source_id).toBe('123');
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('видео → в плеер', () => {
    const video: AnySnapshot = { ...track, type: 'video' };
    openSnapshot(router, video);
    expect(usePlayerStore().current?.type).toBe('video');
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('альбом → деталка', () => {
    const album: AnySnapshot = { ...track, type: 'album' };
    openSnapshot(router, album);
    expect(pushMock).toHaveBeenCalledWith('/album/yandex_music/123');
  });

  it('плейлист → деталка', () => {
    const playlist: AnySnapshot = { ...track, type: 'playlist' };
    openSnapshot(router, playlist);
    expect(pushMock).toHaveBeenCalledWith('/playlist/yandex_music/123');
  });

  it('null — ничего', () => {
    openSnapshot(router, null);
    expect(pushMock).not.toHaveBeenCalled();
    expect(usePlayerStore().current?.source_id).not.toBe('123');
  });
});

describe('player/adapters/ui: команды UI (8d)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.restoreAllMocks();
  });

  it('playSnapshot / playOrToggle нормализуют дефолтный источник single и опции списка', async () => {
    const player = usePlayerStore();
    const direct = vi.spyOn(player, 'playSnapshot').mockResolvedValue(undefined);
    const toggle = vi.spyOn(player, 'playOrToggle').mockResolvedValue(undefined);

    await playSnapshot(track);
    expect(direct).toHaveBeenCalledWith(track, 'single', {});

    const opts = { contextItems: [track], contextRef: 'рок' };
    await playOrToggle(track, 'search', opts);
    expect(toggle).toHaveBeenCalledWith(track, 'search', opts);
  });

  it('транспорт и ручные переходы делегируются координатору стора (решения — в ядре)', async () => {
    const player = usePlayerStore();
    const play = vi.spyOn(player, 'togglePlay').mockResolvedValue(undefined);
    const next = vi.spyOn(player, 'skipNext').mockImplementation(() => undefined);
    const prev = vi.spyOn(player, 'skipPrevious').mockResolvedValue(undefined);
    const repeat = vi.spyOn(player, 'toggleRepeat').mockResolvedValue(undefined);
    const shuffle = vi.spyOn(player, 'toggleShuffle').mockResolvedValue(undefined);
    const clips = vi.spyOn(player, 'toggleClips').mockResolvedValue(undefined);

    await togglePlay();
    skipNext();
    await skipPrevious();
    await toggleRepeat();
    await toggleShuffle();
    await toggleClips();

    expect(play).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
    expect(prev).toHaveBeenCalledTimes(1);
    expect(repeat).toHaveBeenCalledTimes(1);
    expect(shuffle).toHaveBeenCalledTimes(1);
    expect(clips).toHaveBeenCalledTimes(1);
  });

  it('seek / seekRatio / громкость / качество клипа / панели / очередь / станции / устройства', async () => {
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track };
    const seekSpy = vi.spyOn(player, 'seek');
    const ratioSpy = vi.spyOn(player, 'seekRatio');
    const volumeSpy = vi.spyOn(player, 'setVolume');
    const qualitySpy = vi.spyOn(player, 'setClipQuality');
    const autoSpy = vi.spyOn(player, 'setClipQualityAuto');
    const audioSpy = vi.spyOn(player, 'setClipAudioId');
    const enqueueSpy = vi.spyOn(player, 'enqueueSnapshot').mockResolvedValue(true);
    const stationSpy = vi.spyOn(player, 'selectWaveStation').mockResolvedValue(true);
    const deviceSpy = vi.spyOn(player, 'activateDevice').mockResolvedValue(true);

    seek(42);
    expect(player.state.position_seconds).toBe(42);
    seekRatio(0.5);
    expect(player.state.position_seconds).toBe(100);
    setVolume(55);
    setClipQuality(1080);
    setClipQualityAuto();
    setClipAudioId('ru');
    await enqueueSnapshot(track);
    await selectWaveStation('rec:1');
    await activateDevice('uuid-2');
    openExpanded();
    expect(player.expanded).toBe(true);
    closeExpanded();
    expect(player.expanded).toBe(false);

    expect(seekSpy).toHaveBeenCalledWith(42);
    expect(ratioSpy).toHaveBeenCalledWith(0.5);
    expect(volumeSpy).toHaveBeenCalledWith(55);
    expect(qualitySpy).toHaveBeenCalledWith(1080);
    expect(autoSpy).toHaveBeenCalledTimes(1);
    expect(audioSpy).toHaveBeenCalledWith('ru');
    expect(enqueueSpy).toHaveBeenCalledWith(track);
    expect(stationSpy).toHaveBeenCalledWith('rec:1');
    expect(deviceSpy).toHaveBeenCalledWith('uuid-2');
  });
});
