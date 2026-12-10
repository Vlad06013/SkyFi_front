<template>
  <div class="chat-page chat-wallpaper">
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
        <div
          v-for="message in messages"
          :key="message.client_uuid || message.id"
          class="bubble-row"
          :class="{ 'is-mine': isMine(message), 'is-swiping': swiping && swipeId === message.id }"
          @pointerdown="onSwipeStart($event, message)"
          @pointermove="onSwipeMove"
          @pointerup="onSwipeEnd"
          @pointercancel="onSwipeEnd"
          @click.capture="onRowClick"
        >
          <span class="bubble-reply-hint" :style="hintStyle(message)" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M9 14 4 9l5-5" />
              <path d="M4 9h9a7 7 0 0 1 7 7v3" />
            </svg>
          </span>
          <article
            class="bubble"
            :class="{ 'is-mine': isMine(message), 'is-read': isRead(message) }"
            :style="shiftStyle(message)"
            @click="onBubbleClick($event, message)"
          >
            <div v-if="message.reply_to" class="bubble-quote">
              <span class="bubble-quote-name">{{ quoteAuthor(message.reply_to.sender_id) }}</span>
              <span class="bubble-quote-text">{{ quoteBody(message.reply_to.text, message.reply_to.snapshot) }}</span>
            </div>
            <div v-if="message.snapshot" class="bubble-snap" :class="{ 'is-on': snapPlaying(message.snapshot) }">
              <div class="bubble-snap-main">
                <span class="thumb" :class="{ 'is-round': message.snapshot.type === 'artist' }" :style="{ background: coverVar(message.snapshot.source_type) }">
                  <CoverSlot :src="snapshotCover(message.snapshot)" />
                </span>
                <span class="bubble-snap-copy">
                  <span class="bubble-snap-title">{{ message.snapshot.title }}</span>
                  <span v-if="snapArtists(message.snapshot)" class="bubble-snap-sub">{{ snapArtists(message.snapshot) }}</span>
                </span>
              </div>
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
            <div v-if="reactionChips(message).length" class="bubble-reacts">
              <button
                v-for="chip in reactionChips(message)"
                :key="chip.emoji"
                class="bubble-react"
                :class="{ 'is-mine': chip.mine }"
                type="button"
                @click="pickReaction(message, chip.emoji)"
              >{{ chip.emoji }} {{ chip.count }}</button>
            </div>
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
        </div>
      </template>
    </div>

    <form class="chat-compose" @submit.prevent="send">
      <div v-if="editing" class="chat-banner">
        <span class="chat-banner-copy">
          <span class="chat-banner-name">Изменение</span>
          <span class="chat-banner-text">{{ editing.text }}</span>
        </span>
        <button class="chat-banner-x" type="button" aria-label="отменить изменение" @click="cancelEdit">×</button>
      </div>
      <div v-else-if="replying" class="chat-banner">
        <span class="chat-banner-copy">
          <span class="chat-banner-name">{{ quoteAuthor(replying.sender.id) }}</span>
          <span class="chat-banner-text">{{ quoteBody(replying.text, replying.snapshot) }}</span>
        </span>
        <button class="chat-banner-x" type="button" aria-label="отменить ответ" @click="cancelReply">×</button>
      </div>
      <div class="chat-compose-row">
        <input ref="draftEl" v-model="draft" maxlength="4000" placeholder="Сообщение" enterkeyhint="send">
        <button class="btn btn-primary sm" type="submit" :disabled="sending || !draft.trim()">{{ editing ? 'сохранить' : 'отправить' }}</button>
      </div>
    </form>

    <div v-if="menuMessage" class="chat-menu-mask" @click="closeMenu">
      <div class="chat-menu" :style="menuStyle" role="menu" @click.stop>
        <div class="chat-menu-emojis">
          <button
            v-for="emoji in reactions"
            :key="emoji"
            type="button"
            :class="{ 'is-on': myEmoji(menuMessage) === emoji }"
            @click="pickReaction(menuMessage, emoji)"
          >{{ emoji }}</button>
        </div>
        <button v-if="menuMessage.snapshot" class="chat-menu-act" type="button" @click="openFromMenu(menuMessage)">Открыть</button>
        <button class="chat-menu-act" type="button" @click="startReply(menuMessage)">Ответить</button>
        <button v-if="canEdit(menuMessage)" class="chat-menu-act" type="button" @click="startEdit(menuMessage)">Изменить</button>
        <button class="chat-menu-act is-danger" type="button" @click="askRemove(menuMessage)">Удалить</button>
      </div>
    </div>

    <AppConfirm
      :open="confirmOpen"
      title="Удалить у всех?"
      message="Сообщение исчезнет у вас и у собеседника."
      confirm-label="Удалить"
      @confirm="removeMessage"
      @close="closeConfirm"
    />
  </div>
</template>

<script src="./Chat.ts" lang="ts"></script>
<style src="./Chat.css"></style>
<style src="@/styles/chat-wallpaper.css"></style>
