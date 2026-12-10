import { beforeEach, describe, expect, it, vi } from 'vitest';
import { http } from '@/api/http';
import { fetchChatMessages, fetchChats, markChatRead, sendChatMessage } from '@/api/chats';
import type { TrackSnapshot } from '@/types';

vi.mock('@/api/http', () => ({
  http: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

const getMock = vi.mocked(http.get);
const postMock = vi.mocked(http.post);

const track: TrackSnapshot = {
  type: 'track',
  source_type: 'yandex_music',
  source_id: '1',
  title: 'радиотишина',
  artists: [{ name: 'завтра' }],
  duration_ms: null,
  cover_url: null,
  album: null,
  stream_url: null,
};

describe('api/chats', () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
  });

  it('список и история запрашивают страницу', async () => {
    getMock.mockResolvedValue([] as never);
    await fetchChats(1);
    await fetchChatMessages(4, 2);
    expect(getMock).toHaveBeenCalledWith('chats', { params: { page: 1, limit: 30 } });
    expect(getMock).toHaveBeenCalledWith('chats/4/messages', { params: { page: 2, limit: 30 } });
  });

  it('отправка кладёт снапшот и client_uuid, прочтение — пустое тело', async () => {
    postMock.mockResolvedValue({} as never);
    await sendChatMessage(4, { snapshot: track, client_uuid: 'abc' });
    await markChatRead(4, 12);
    expect(postMock).toHaveBeenCalledWith('chats/4/messages', { ...track, client_uuid: 'abc' });
    expect(postMock).toHaveBeenCalledWith('chats/4/read', { message_id: 12 });
  });
});
