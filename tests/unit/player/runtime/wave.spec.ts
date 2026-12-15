import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import * as waveApi from '@/api/wave';
import {
  feedbackOnFavorite,
  feedbackOnLeave,
  feedbackOnProgress,
  finishWaveListen,
  initPlayerWave,
  joinWave,
  noteWaveFavorite,
  resetPlayerWave,
  selectWaveStation,
  bindWaveFeedback,
  type WaveListen,
  type WaveRuntimeBridge,
} from '@/player/runtime/wave';
import { effectScope, nextTick, ref } from 'vue';
import type { AnySnapshot, PlayerStateView, WaveItem } from '@/types';

vi.mock('@/api/wave', async () => {
  const actual = await vi.importActual<typeof import('@/api/wave')>('@/api/wave');
  return {
    ...actual,
    fetchWaveWindow: vi.fn(),
    postWaveStation: vi.fn(),
    sendWaveFeedback: vi.fn(),
  };
});

function listen(patch: Partial<WaveListen> = {}): WaveListen {
  return { unplayed: true, liked: false, disliked: false, sent: null, heard: true, heardRatio: 0, ...patch };
}

describe('wave feedback', () => {
  it('по прослушанному ничего не шлёт', () => {
    const played = listen({ unplayed: false });
    expect(feedbackOnFavorite(played, true)).toBeNull();
    expect(feedbackOnFavorite(played, false)).toBeNull();
    expect(feedbackOnProgress(played, 0.9)).toBeNull();
    expect(feedbackOnLeave(played, 0.1)).toBeNull();
  });

  it('лайк — сердечко или прогресс больше 70%', () => {
    expect(feedbackOnFavorite(listen(), true)).toBe('like');
    expect(feedbackOnProgress(listen(), 0.7)).toBeNull();
    expect(feedbackOnProgress(listen(), 0.71)).toBe('like');
    expect(feedbackOnLeave(listen(), 0.8)).toBe('like');
  });

  it('скип — дизлайк или уход короче 70%', () => {
    expect(feedbackOnFavorite(listen(), false)).toBe('skip');
    expect(feedbackOnLeave(listen(), 0.69)).toBe('skip');
    expect(feedbackOnLeave(listen({ disliked: true }), 0.9)).toBe('skip');
  });

  it('без реального звука и с порогом уже на старте ничего не шлёт', () => {
    expect(feedbackOnProgress(listen({ heard: false }), 0.9)).toBeNull();
    expect(feedbackOnLeave(listen({ heard: false }), 0.2)).toBeNull();
    expect(feedbackOnProgress(listen({ heardRatio: 0.8 }), 0.9)).toBeNull();
    expect(feedbackOnFavorite(listen({ heard: false }), true)).toBe('like');
  });

  it('уже отправленную реакцию не повторяет', () => {
    expect(feedbackOnLeave(listen({ sent: 'like' }), 0.2)).toBeNull();
    expect(feedbackOnProgress(listen({ sent: 'like' }), 0.9)).toBeNull();
    expect(feedbackOnFavorite(listen({ sent: 'like' }), true)).toBeNull();
    expect(feedbackOnProgress(listen({ disliked: true }), 0.9)).toBeNull();
  });
});

describe('runtime/wave: обвязка окна, станций и захода (9c)', () => {
  const track: AnySnapshot = {
    type: 'track',
    source_type: 'yandex_music',
    source_id: 'w1',
    title: 'волна 1',
    artists: [{ name: 'артист' }],
    duration_ms: 180_000,
    cover_url: null,
    album: null,
    stream_url: null,
  };

  function waveItem(item: AnySnapshot, played: boolean): WaveItem {
    return { ...item, played } as WaveItem;
  }

  function mockBridge(over: Partial<WaveRuntimeBridge> = {}) {
    const state: PlayerStateView = {
      id: 1,
      current_snapshot: null,
      position_seconds: 12,
      is_playing: true,
      repeat_mode: 'off',
      shuffle_enabled: false,
      version: 1,
      play_source: 'single',
      previous_play_source: 'single',
      previous_play_source_snapshot: null,
      context_ref: null,
      clips_enabled: false,
      shuffle_seed: null,
      active_device_id: 'mine',
      devices: [],
    };
    const bridge: WaveRuntimeBridge = {
      getState: () => state,
      play: vi.fn().mockResolvedValue(undefined),
      reloadWaveContext: vi.fn(),
      isActiveDevice: () => true,
      isAudioPlaying: () => true,
      getProgressRatio: () => 0.2,
      getPositionSeconds: () => 12,
      withDevice: (run) => run({ origin_device_id: 'mine', command_id: 'c1' }),
      toastError: vi.fn(),
      toastUnregistered: vi.fn(),
      ...over,
    };
    initPlayerWave(bridge);
    return bridge;
  }

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    vi.mocked(waveApi.sendWaveFeedback).mockResolvedValue(undefined as never);
    waveApi.waveStationPending.value = null;
  });

  afterEach(() => {
    resetPlayerWave();
    waveApi.waveStationPending.value = null;
  });

  it('joinWave играет первый непрослушанный трек окна с контекстом без played', async () => {
    const heard = waveItem(track, true);
    const fresh = waveItem({ ...track, source_id: 'w2' }, false);
    vi.mocked(waveApi.fetchWaveWindow).mockResolvedValue([heard, fresh]);
    const bridge = mockBridge();

    await joinWave();

    expect(bridge.play).toHaveBeenCalledTimes(1);
    expect(bridge.play).toHaveBeenCalledWith(
      expect.objectContaining({ source_id: 'w2' }),
      'wave',
      { contextItems: [expect.not.objectContaining({ played: true }), expect.not.objectContaining({ played: false })] },
    );
  });

  it('новый выбор станции обрывает летящий POST прежнего без тоста ошибки', async () => {
    let firstSignal: AbortSignal | undefined;
    vi.mocked(waveApi.postWaveStation)
      .mockImplementationOnce((_id, _fields, signal) => {
        firstSignal = signal;
        return new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      })
      .mockResolvedValueOnce([waveItem(track, false)]);
    const bridge = mockBridge();

    const stale = selectWaveStation('rec:a');
    const fresh = await selectWaveStation('rec:b');

    expect(firstSignal?.aborted).toBe(true);
    expect(await stale).toBe(false);
    expect(fresh).toBe(true);
    expect(bridge.toastError).not.toHaveBeenCalled();
    expect(bridge.play).toHaveBeenCalledTimes(1);
  });

  it('bindWaveFeedback: заход по вотчеру — сердечко шлёт like, уход не дублирует', async () => {
    const current = ref<AnySnapshot | null>(null);
    const source = ref('single');
    const playing = ref(true);
    const ratio = ref(0.1);
    const base = mockBridge();
    mockBridge({
      getState: () => ({ ...base.getState(), current_snapshot: current.value, play_source: source.value as never }),
      isAudioPlaying: () => playing.value,
      getProgressRatio: () => ratio.value,
    });
    vi.spyOn(waveApi, 'isWaveTrackPlayed').mockReturnValue(false);
    const scope = effectScope();
    scope.run(() => bindWaveFeedback());

    source.value = 'wave';
    current.value = track;
    await nextTick();

    noteWaveFavorite(track, true);
    expect(waveApi.sendWaveFeedback).toHaveBeenCalledTimes(1);
    expect(waveApi.sendWaveFeedback).toHaveBeenCalledWith('w1', 'like', 12);

    // Переход на следующий трек закрывает w1 без повторного фидбека;
    // уход с нового w2 короче 70% шлёт один skip, повторный финиш молчит.
    current.value = { ...track, source_id: 'w2' };
    await nextTick();
    finishWaveListen();
    expect(waveApi.sendWaveFeedback).toHaveBeenCalledTimes(2);
    expect(waveApi.sendWaveFeedback).toHaveBeenLastCalledWith('w2', 'skip', 12);
    finishWaveListen();
    expect(waveApi.sendWaveFeedback).toHaveBeenCalledTimes(2);
    scope.stop();
  });
});
