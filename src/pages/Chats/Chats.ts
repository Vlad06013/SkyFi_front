import { computed, defineComponent } from 'vue';
import { useRouter } from 'vue-router';
import { storeToRefs } from 'pinia';
import AppBar from '@/components/AppBar/AppBar.vue';
import { usePageRefresh } from '@/composables/usePageRefresh';
import { friendInitial, friendTone } from '@/lib/friends';
import { resolveUrl } from '@/lib/endpoints';
import { useAuthStore } from '@/stores/auth';
import { useChatsStore } from '@/stores/chats';
import { useFriendsStore } from '@/stores/friends';
import type { ChatMessage } from '@/types';

export default defineComponent({
  name: 'Chats',
  components: { AppBar },
  setup() {
    const chats = useChatsStore();
    const friends = useFriendsStore();
    const auth = useAuthStore();
    const { conversations, loading, hasMore, failed } = storeToRefs(chats);
    const router = useRouter();
    const rows = computed(() => conversations.value);
    const weekdays = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

    void chats.ensure();
    usePageRefresh(() => chats.ensure(true));

    function preview(message: ChatMessage | null): string {
      if (!message) return 'нет сообщений';
      const text = message.text?.trim();
      if (text) return text;
      if (message.snapshot) return message.snapshot.title;
      return '';
    }

    function when(iso: string | null): string {
      if (!iso) return '';
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return '';
      const start = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
      const days = Math.round((start(new Date()) - start(date)) / 86_400_000);
      if (days <= 0) return date.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });
      if (days === 1) return 'вчера';
      if (days < 7) return weekdays[date.getDay()] ?? '';
      return date.toLocaleDateString('ru', { day: 'numeric', month: 'short' });
    }

    function ticks(message: ChatMessage | null, peerId: number): '' | 'sent' | 'read' {
      if (!message || !(Number(message.id) > 0)) return '';
      // is_read бэк ставит только на мои исходящие. Прочитано — две галки.
      if (message.is_read) return 'read';
      const senderId = Number(message.sender?.id);
      const mine = Number.isFinite(senderId) && senderId === Number(auth.user?.id);
      const incoming = Number.isFinite(senderId) && senderId === Number(peerId);
      // Чужое — без галок. Своё, ещё не прочитанное — одна: с сервера уже доставлено.
      if (incoming || !mine) return '';
      return 'sent';
    }

    function isOnline(userId: number) {
      return friends.isUserOnline(userId);
    }

    function isTyping(userId: number) {
      return chats.isTyping(userId);
    }

    function open(peerId: number) {
      void router.push(`/chats/${peerId}`);
    }

    function openFriend(peerId: number) {
      void router.push(`/friends/${peerId}`);
    }

    return {
      rows,
      loading,
      failed,
      hasMore,
      preview,
      when,
      ticks,
      isOnline,
      isTyping,
      open,
      openFriend,
      loadMore: () => chats.loadMore(),
      friendInitial,
      friendTone,
      resolveUrl,
    };
  },
});
