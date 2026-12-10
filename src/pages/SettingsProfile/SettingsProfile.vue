<template>
  <div>
    <AppBar title="Профиль" back />

    <div v-if="user" class="friend-row" style="padding:12px 2px 16px">
      <div
        class="pic-plus round sm"
        :class="{ 'is-disabled': isOffline }"
        role="button"
        tabindex="0"
        aria-label="загрузить фото"
        :aria-disabled="isOffline"
        @click="pickAvatar"
        @keydown.enter.prevent="pickAvatar"
      >
        <div class="avatar ini">
          <img v-if="user.avatar_url" :src="resolveUrl(user.avatar_url)" alt="">
          <template v-else>{{ user.name.slice(0, 1) }}</template>
        </div>
        <span class="plus" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </span>
      </div>
      <input ref="avatarInput" type="file" accept="image/*" hidden @change="onAvatarPicked">
      <div class="track-meta">
        <div class="track-title" style="font-size:16px">{{ user.name }}</div>
        <div class="idle">{{ user.email }}</div>
      </div>
      <button class="icon-btn ghost" type="button" aria-label="изменить имя" :disabled="isOffline" @click.stop="openName">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4z" />
        </svg>
      </button>
    </div>

    <div class="sec-label">Аккаунт</div>
    <SettingRow
      title="Сбросить пароль"
      idle="код придёт на почту"
      :class="{ 'is-disabled': isOffline }"
      clickable
      @open="openPassword"
    >
      <template #icon>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <rect x="5" y="10.5" width="14" height="9.5" rx="2" />
          <path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3" />
        </svg>
      </template>
      <span class="go" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9 6.5 15 12l-6 5.5" />
        </svg>
      </span>
    </SettingRow>

    <div class="logout-wrap">
      <button class="btn btn-danger" type="button" @click="logout">Выйти</button>
    </div>

    <AppSheet :open="nameOpen" title="Имя" @close="nameOpen = false">
      <form class="up-form" @submit.prevent="saveName">
        <label>Как к вам обращаться</label>
        <div class="field is-focus">
          <input v-model="draft">
        </div>
        <button class="btn btn-primary" type="submit" style="width:100%;justify-content:center;margin-top:4px">
          Сохранить
        </button>
      </form>
    </AppSheet>

    <AppSheet :open="passOpen" title="Сброс пароля" @close="passOpen = false">
      <form v-if="passStep === 1" class="up-form" @submit.prevent="sendCode">
        <label>На какую почту отправить код</label>
        <div class="field is-focus">
          <input v-model="passEmail" type="email">
        </div>
        <button
          class="btn btn-primary"
          type="submit"
          style="width:100%;justify-content:center;margin-top:4px"
          :disabled="passPending"
        >
          {{ passPending ? 'Отправляем…' : 'Отправить код' }}
        </button>
      </form>
      <form v-else class="up-form" @submit.prevent="submitReset">
        <label>Код из письма</label>
        <div class="field is-focus">
          <input v-model="passCode" inputmode="numeric" autocomplete="one-time-code">
        </div>
        <label>Новый пароль</label>
        <div class="field">
          <input v-model="passPassword" type="password" autocomplete="new-password">
        </div>
        <label>Новый пароль ещё раз</label>
        <div class="field">
          <input v-model="passConfirmation" type="password" autocomplete="new-password">
        </div>
        <button
          class="btn btn-primary"
          type="submit"
          style="width:100%;justify-content:center;margin-top:4px"
          :disabled="passPending"
        >
          {{ passPending ? 'Сохраняем…' : 'Обновить пароль' }}
        </button>
        <p class="idle" style="margin-top:10px">
          После сброса все устройства выйдут из аккаунта, включая это.
        </p>
      </form>
    </AppSheet>
  </div>
</template>

<script src="./SettingsProfile.ts" lang="ts"></script>

<style scoped src="../settings-shared.css"></style>
