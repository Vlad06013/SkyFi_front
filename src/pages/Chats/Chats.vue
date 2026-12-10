<template>
  <div class="chats-page chat-wallpaper">
    <AppBar title="Чаты" />

    <div v-if="loading && !rows.length" class="loading-line">
      <svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
        <circle cx="12" cy="12" r="8" opacity=".25" />
        <path d="M12 4a8 8 0 0 1 8 8" stroke-linecap="round" />
      </svg>
    </div>
    <div v-else-if="failed && !rows.length" class="empty">
      <div class="et">Не удалось загрузить чаты</div>
    </div>
    <div v-else-if="!rows.length" class="empty">
      <div class="et">Пока нет переписок</div>
      <div class="es">Напишите другу с его страницы</div>
    </div>
    <template v-else>
      <div v-for="row in rows" :key="row.peer.id" class="chat-row">
        <button class="chat-ava" type="button" @click="openFriend(row.peer.id)">
          <span class="avatar-wrap">
            <span class="avatar ini" :class="friendTone(row.peer.id)">
              <img v-if="row.peer.avatar_url" :src="resolveUrl(row.peer.avatar_url)" alt="">
              <template v-else>{{ friendInitial(row.peer.name) }}</template>
            </span>
            <i v-if="isOnline(row.peer.id)" class="presence-dot" aria-hidden="true" />
          </span>
        </button>
        <button class="chat-name" type="button" @click="open(row.peer.id)">{{ row.peer.name }}</button>
        <button class="chat-side" type="button" @click="open(row.peer.id)">
          <span class="chat-side-top">
            <span v-if="ticks(row.last_message, row.peer.id) === 'read'" class="chat-ticks is-read" aria-label="прочитано">✓✓</span>
            <span v-else-if="ticks(row.last_message, row.peer.id) === 'sent'" class="chat-ticks" aria-label="доставлено">✓</span>
            <span v-if="row.last_message" class="chat-when">{{ when(row.last_message.created_at) }}</span>
          </span>
          <span v-if="row.unread_count" class="chat-unread">{{ row.unread_count > 99 ? '99+' : row.unread_count }}</span>
        </button>
        <button
          class="chat-preview"
          :class="{ 'is-typing': isTyping(row.peer.id) }"
          type="button"
          @click="open(row.peer.id)"
        >{{ isTyping(row.peer.id) ? 'печатает…' : preview(row.last_message) }}</button>
      </div>
      <button v-if="hasMore" class="btn btn-ghost sm chat-more" type="button" :disabled="loading" @click="loadMore">
        ещё
      </button>
    </template>
  </div>
</template>

<script src="./Chats.ts" lang="ts"></script>
<style src="./Chats.css"></style>
<style src="@/styles/chat-wallpaper.css"></style>
