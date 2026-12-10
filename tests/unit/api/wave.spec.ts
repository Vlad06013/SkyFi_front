import { beforeEach, describe, expect, it, vi } from 'vitest';
import { http } from '@/api/http';
import { fetchWaveStations, fetchWaveWindow, postWaveStation, waveStationId, waveStationName } from '@/api/wave';
import type { TrackSnapshot, WaveStation } from '@/types';

vi.mock('@/api/http', () => ({
  http: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

const getMock = vi.mocked(http.get);
const postMock = vi.mocked(http.post);

const station: WaveStation = {
  id: 'activity:workout',
  name: 'Тренируюсь',
  description: null,
  cover_url: 'https://cdn.test/workout.jpg',
  background_color: '#112233',
};

const track: TrackSnapshot & { played: boolean } = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: 't1',
  title: 'радиотишина',
  artists: [],
  duration_ms: null,
  cover_url: null,
  album: null,
  stream_url: null,
  played: false,
};

describe('api/wave станции', () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
    waveStationId.value = null;
    waveStationName.value = '';
  });

  it('окно запоминает станцию и отдаёт снапшоты', async () => {
    getMock.mockResolvedValue({ station, snapshots: [{ ...track, played: true }] });

    const items = await fetchWaveWindow();

    expect(getMock).toHaveBeenCalledWith('wave');
    expect(items).toEqual([{ ...track, played: true }]);
    expect(waveStationId.value).toBe('activity:workout');
    expect(waveStationName.value).toBe('Тренируюсь');
  });

  it('плитки — GET wave/stations как есть', async () => {
    const payload = {
      current_id: 'user:onyourwave',
      reshuffle: { ...station, id: 'diversity:reshuffle', name: 'Встряхнуть' },
      recommendations: [station],
      contexts: [station],
    };
    getMock.mockResolvedValue(payload);

    await expect(fetchWaveStations()).resolves.toEqual(payload);
    expect(getMock).toHaveBeenCalledWith('wave/stations');
  });

  it('смена станции шлёт station_id и запоминает плитку ответа', async () => {
    postMock.mockResolvedValue({ station, snapshots: [track] });

    const items = await postWaveStation('activity:workout', {
      origin_device_id: 'dev-1',
      command_id: 'cmd-1',
    });

    expect(postMock).toHaveBeenCalledWith('wave/station', {
      station_id: 'activity:workout',
      origin_device_id: 'dev-1',
      command_id: 'cmd-1',
    });
    expect(items).toEqual([track]);
    expect(waveStationId.value).toBe('activity:workout');
    expect(waveStationName.value).toBe('Тренируюсь');
  });
});
