import { computed, defineComponent, ref } from 'vue';
import { useRouter } from 'vue-router';
import { storeToRefs } from 'pinia';
import AppBar from '@/components/AppBar/AppBar.vue';
import AppSheet from '@/components/AppSheet/AppSheet.vue';
import SettingRow from '@/components/SettingRow/SettingRow.vue';
import { usePageRefresh } from '@/composables/usePageRefresh';
import * as authApi from '@/api/auth';
import { resolveUrl } from '@/lib/endpoints';
import { useAuthStore } from '@/stores/auth';
import { useOnlineStore } from '@/stores/online';
import { useToastStore } from '@/stores/toast';

export default defineComponent({
  name: 'SettingsProfilePage',
  components: { AppBar, AppSheet, SettingRow },
  setup() {
    const router = useRouter();
    const auth = useAuthStore();
    const { user } = storeToRefs(auth);
    const toast = useToastStore();
    usePageRefresh(() => auth.restoreSession({ refresh: true }));

    // Офлайн (баг 25): правки профиля и сброс пароля требуют сети —
    // кнопки гасим, обработчики страхуют гардом.
    const online = useOnlineStore();
    const isOffline = computed(() => online.isOnline === false);

    // --- Имя
    const nameOpen = ref(false);
    const draft = ref(user.value?.name ?? '');

    function openName() {
      if (isOffline.value) return;
      draft.value = user.value?.name ?? '';
      nameOpen.value = true;
    }

    async function saveName() {
      const name = draft.value.trim();
      if (!name) return;
      try {
        await auth.rename(name);
        nameOpen.value = false;
      } catch (error) {
        toast.show(error instanceof Error ? error.message : 'Не удалось сохранить имя', '', true);
      }
    }

    // --- Аватар
    const avatarInput = ref<HTMLInputElement | null>(null);
    const avatarBusy = ref(false);

    function pickAvatar() {
      if (avatarBusy.value || isOffline.value) return;
      avatarInput.value?.click();
    }

    async function onAvatarPicked() {
      const file = avatarInput.value?.files?.[0];
      if (!file) return;
      avatarBusy.value = true;
      try {
        await auth.uploadAvatar(file);
        toast.show('Фото', 'обновлено');
      } catch (error) {
        toast.show(error instanceof Error ? error.message : 'Не удалось загрузить фото', '', true);
      } finally {
        avatarBusy.value = false;
        if (avatarInput.value) avatarInput.value.value = '';
      }
    }

    // --- Сброс пароля: тот же флоу, что на логине (код из письма).
    // После сброса бэк отзывает все токены и устройства — сессия
    // этого приложения тоже умирает, уходим на логин (api.md §3).
    const passOpen = ref(false);
    const passStep = ref<1 | 2>(1);
    const passEmail = ref('');
    const passCode = ref('');
    const passPassword = ref('');
    const passConfirmation = ref('');
    const passPending = ref(false);

    function openPassword() {
      if (isOffline.value) return;
      passStep.value = 1;
      passEmail.value = user.value?.email ?? '';
      passCode.value = '';
      passPassword.value = '';
      passConfirmation.value = '';
      passOpen.value = true;
    }

    async function sendCode() {
      if (passPending.value) return;
      passPending.value = true;
      try {
        const response = await authApi.forgotPassword(passEmail.value);
        toast.show(response?.message ?? 'Код отправлен на почту');
        passStep.value = 2;
      } catch (error) {
        toast.show(error instanceof Error ? error.message : 'Не удалось отправить код', '', true);
      } finally {
        passPending.value = false;
      }
    }

    async function submitReset() {
      if (passPending.value) return;
      passPending.value = true;
      try {
        await authApi.resetPassword({
          email: passEmail.value,
          code: passCode.value,
          password: passPassword.value,
          password_confirmation: passConfirmation.value,
        });
        passOpen.value = false;
        await auth.reset();
        toast.show('Пароль обновлён', 'войдите с новым');
        await router.replace('/login');
      } catch (error) {
        toast.show(error instanceof Error ? error.message : 'Не удалось обновить пароль', '', true);
      } finally {
        passPending.value = false;
      }
    }

    async function logout() {
      await auth.logout();
      await router.replace('/login');
    }

    return {
      user,
      resolveUrl,
      isOffline,
      nameOpen,
      draft,
      openName,
      saveName,
      avatarInput,
      avatarBusy,
      pickAvatar,
      onAvatarPicked,
      passOpen,
      passStep,
      passEmail,
      passCode,
      passPassword,
      passConfirmation,
      passPending,
      openPassword,
      sendCode,
      submitReset,
      logout,
    };
  },
});
