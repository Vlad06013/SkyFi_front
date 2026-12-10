import { beforeEach, describe, expect, it, vi } from 'vitest';
import { http } from '@/api/http';
import { deleteChatMessage, editChatMessage, fetchChatMessages, fetchChats, markChatRead, sendChatMessage, setChatReaction } from '@/api/chats';
import type { TrackSnapshot } from '@/types';

vi.mock('@/api/http', () => ({
  http: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
}));

const getMock = vi.mocked(http.get);
const postMock = vi.mocked(http.post);
const putMock = vi.mocked(http.put);
const deleteMock = vi.mocked(http.delete);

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
    putMock.mockReset();
    deleteMock.mockReset();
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

  it('правка, удаление и реакция бьют в сообщение', async () => {
    putMock.mockResolvedValue({} as never);
    deleteMock.mockResolvedValue({} as never);
    await editChatMessage(8, 'новый текст');
    await setChatReaction(8, '👍');
    await deleteChatMessage(8);
    expect(putMock).toHaveBeenCalledWith('chats/messages/8', { text: 'новый текст' });
    expect(putMock).toHaveBeenCalledWith('chats/messages/8/reaction', { emoji: '👍' });
    expect(deleteMock).toHaveBeenCalledWith('chats/messages/8');
  });
});
