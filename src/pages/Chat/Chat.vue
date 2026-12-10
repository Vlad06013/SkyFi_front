<template>
  <div class="chat-page">
    <div class="appbar chat-head">
      <button class="icon-btn ghost" type="button" aria-label="назад" @click="goBack">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M14.5 6 8 12.5 14.5 19" />
        </svg>
      </button>
      <button class="chat-peer" type="button" @click="openFriend">
        <span class="avatar ini">
          <img v-if="peer.avatar_url" :src="resolveUrl(peer.avatar_url)" alt="">
          <template v-else>{{ peerInitial }}</template>
        </span>
        <span class="chat-head-text">
          <span class="chat-title">{{ peer.name }}</span>
          <span v-if="peerTyping" class="chat-typing">печатает…</span>
          <span v-else-if="peerOnline" class="chat-presence">онлайн</span>
          <span v-else-if="peerSeen" class="chat-seen">{{ peerSeen }}</span>
        </span>
      </button>
    </div>

    <div ref="logEl" class="chat-log" @scroll="onScroll">
      <div v-if="loading && !messages.length" class="loading-line">
        <svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
          <circle cx="12" cy="12" r="8" opacity=".25" />
          <path d="M12 4a8 8 0 0 1 8 8" stroke-linecap="round" />
        </svg>
      </div>
      <div v-else-if="loadError && !messages.length" class="empty">
        <div class="et">{{ loadError }}</div>
      </div>
      <template v-else>
        <p v-if="!messages.length" class="chat-empty">Напишите первое сообщение</p>
        <article
          v-for="message in messages"
          :key="message.client_uuid || message.id"
          class="bubble"
          :class="{ 'is-mine': isMine(message), 'is-read': isRead(message) }"
        >
          <div v-if="message.snapshot" class="bubble-snap" :class="{ 'is-on': snapPlaying(message.snapshot) }">
            <button class="bubble-snap-main" type="button" @click="openSnap(message.snapshot)">
              <span class="thumb" :class="{ 'is-round': message.snapshot.type === 'artist' }" :style="{ background: coverVar(message.snapshot.source_type) }">
                <CoverSlot :src="snapshotCover(message.snapshot)" />
              </span>
              <span class="bubble-snap-copy">
                <span class="bubble-snap-title">{{ message.snapshot.title }}</span>
                <span v-if="snapArtists(message.snapshot)" class="bubble-snap-sub">{{ snapArtists(message.snapshot) }}</span>
              </span>
            </button>
            <button
              class="fab small"
              type="button"
              :aria-label="snapPlaying(message.snapshot) ? 'пауза' : 'играть'"
              @click="toggleSnap(message.snapshot)"
            >
              <svg v-if="snapPlaying(message.snapshot)" viewBox="0 0 24 24" fill="currentColor">
                <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" />
              </svg>
              <svg v-else viewBox="0 0 24 24" fill="currentColor">
                <path d="M8 5.5v13l11-6.5z" />
              </svg>
            </button>
          </div>
          <p v-if="message.text" class="bubble-text">{{ message.text }}</p>
          <span class="bubble-meta">
            <template v-if="message.edited_at">изменено · </template>
            {{ when(message.created_at) }}
            <span
              v-if="isMine(message) && message.id > 0"
              class="bubble-ticks"
              :class="{ 'is-read': isRead(message) }"
              :aria-label="isRead(message) ? 'прочитано' : 'доставлено'"
            >{{ isRead(message) ? '✓✓' : '✓' }}</span>
          </span>
        </article>
      </template>
    </div>

    <form class="chat-compose" @submit.prevent="send">
      <input v-model="draft" maxlength="4000" placeholder="Сообщение" enterkeyhint="send">
      <button class="btn btn-primary sm" type="submit" :disabled="sending || !draft.trim()">отправить</button>
    </form>
  </div>
</template>

<script src="./Chat.ts" lang="ts"></script>
<style src="./Chat.css"></style>
