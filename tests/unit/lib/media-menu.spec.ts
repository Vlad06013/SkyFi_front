import { describe, expect, it } from 'vitest';
import { bindConfirmText } from '@/components/BindPicker/BindPicker';
import { artistsLine } from '@/lib/cover';
import { buildMenuItems, entityFromSnapshot } from '@/lib/media-menu';
import type { ArtistSnapshot } from '@/types';

describe('lib/media-menu — entityFromSnapshot', () => {
  it('артист без поля artists (форма с провода) не падает, artist = title', () => {
    const artist = {
      type: 'artist',
      source_type: 'yandex_music',
      source_id: '6964',
      title: 'Five Finger Death Punch',
      cover_url: null,
    } as unknown as ArtistSnapshot;
    const entity = entityFromSnapshot(artist);
    expect(entity.title).toBe('Five Finger Death Punch');
    expect(entity.artist).toBe('Five Finger Death Punch');
    expect(entity.sourceId).toBe('6964');
  });
});

describe('привязка видео — текст подтверждения', () => {
  it('собирает исполнителя и название обеих сторон', () => {
    expect(
      bindConfirmText(
        { artist: 'Кино', title: 'Кукушка' },
        { artist: 'Виктор Цой', title: 'Кукушка' },
      ),
    ).toBe('Привязать видео (Кино Кукушка) к треку (Виктор Цой Кукушка)');
  });
});

describe('lib/cover — artistsLine', () => {
  it('переваривает отсутствующий artists', () => {
    expect(artistsLine(undefined)).toBe('');
    expect(artistsLine(null)).toBe('');
    expect(artistsLine([{ name: 'А' }, { name: 'Б' }])).toBe('А, Б');
  });
});

describe('lib/media-menu — офлайн-гейт', () => {
  const entity = { title: 'Т', artist: 'А', source: 'yandex_music', sourceId: 't1' };

  it('онлайн: без disabled-флагов', () => {
    const items = buildMenuItems('my-tracks', entity, { liked: false, downloaded: false }, false);
    expect(items.every((item) => !item.disabled)).toBe(true);
  });

  it('офлайн: активны лайк на избранном, удаление скачанного и «В очередь» для скачанного', () => {
    const state = { liked: true, downloaded: true };
    const items = buildMenuItems('my-tracks', entity, state, true);
    const active = items.filter((item) => !item.disabled).map((item) => item.id);
    expect(active).toEqual(['queue', 'like', 'download']);
  });

  it('видео привязывается к треку, трек — к видео; офлайн оба пункта выключены', () => {
    const online = { liked: false, downloaded: false };
    const video = buildMenuItems('my-videos', entity, online, false);
    const nowVideo = buildMenuItems('now-video', entity, online, false);
    const track = buildMenuItems('my-tracks', entity, online, false);
    const nowTrack = buildMenuItems('now-track', entity, online, false);
    expect(video.find((item) => item.id === 'bind-track')?.label).toBe('Привязать к треку');
    expect(nowVideo.some((item) => item.id === 'bind-track')).toBe(true);
    expect(track.find((item) => item.id === 'bind-video')?.label).toBe('Привязать видео');
    expect(nowTrack.some((item) => item.id === 'bind-video')).toBe(true);
    expect(buildMenuItems('my-videos', entity, online, true).find((item) => item.id === 'bind-track')?.disabled).toBe(
      true,
    );
    expect(buildMenuItems('now-track', entity, online, true).find((item) => item.id === 'bind-video')?.disabled).toBe(
      true,
    );
  });

  it('извлечь аудио есть у видео Дзена и YouTube и выключено офлайн', () => {
    const online = { liked: false, downloaded: false };
    const youtube = { ...entity, source: 'youtube' as const };
    const dzen = { ...entity, source: 'dzen' as const };
    expect(buildMenuItems('my-videos', youtube, online, false).find((item) => item.id === 'extract-audio')?.label).toBe(
      'Извлечь аудио',
    );
    expect(buildMenuItems('now-video', dzen, online, false).some((item) => item.id === 'extract-audio')).toBe(true);
    expect(buildMenuItems('my-videos', entity, online, false).some((item) => item.id === 'extract-audio')).toBe(false);
    expect(buildMenuItems('my-videos', youtube, online, true).find((item) => item.id === 'extract-audio')?.disabled).toBe(
      true,
    );
  });

  it('офлайн: не-лайкнутое сердечко, «скачать» и «В очередь» нескачанного выключены', () => {
    const items = buildMenuItems('my-tracks', entity, { liked: false, downloaded: false }, true);
    const like = items.find((item) => item.id === 'like');
    const download = items.find((item) => item.id === 'download');
    const queue = items.find((item) => item.id === 'queue');
    expect(like?.disabled).toBe(true);
    expect(download?.disabled).toBe(true);
    expect(queue?.disabled).toBe(true);
  });
});
