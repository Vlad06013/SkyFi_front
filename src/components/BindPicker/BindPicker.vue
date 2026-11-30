<template>
  <AppSheet :open="mode != null" :title="title" @close="onSheetClose">
    <template v-if="mode === 'bind-track'">
      <div class="field" :class="{ 'is-focus': focused }">
        <button class="bind-go" type="button" aria-label="найти" @click="runSearch">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
            <circle cx="11" cy="11" r="7" />
            <path d="M16.5 16.5 21 21" />
          </svg>
        </button>
        <input
          v-model="query"
          placeholder="поиск по моему"
          @focus="focused = true"
          @blur="focused = false"
          @keydown.enter.prevent="runSearch"
        >
        <button
          v-if="query"
          class="field-clear"
          type="button"
          aria-label="очистить поиск"
          @click="clearQuery"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
            <path d="M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5" />
          </svg>
        </button>
      </div>
      <div v-if="!visibleTracks.length" class="empty">
        <div class="et">{{ appliedQuery.trim() ? 'Ничего не нашлось' : 'В избранном нет треков' }}</div>
      </div>
      <div v-else class="bind-list">
        <SnapshotRow
          v-for="track in visibleTracks"
          :key="`${track.source_type}:${track.source_id}`"
          :title="track.title"
          :subtitle="artistsLine(track.artists)"
          :source="track.source_type"
          :source-id="track.source_id"
          :cover="trackCover(track)"
          :duration-ms="track.duration_ms"
          :menuable="false"
          @open="askTrack(track)"
        />
        <button v-if="shown < filteredTracks.length" class="btn btn-secondary bind-more" type="button" @click="shown += PAGE">
          Ещё
        </button>
      </div>
    </template>

    <template v-else-if="mode === 'bind-video'">
      <div class="chip-scroll bind-sources">
        <button
          v-for="item in resources"
          :key="item.id"
          class="chip"
          :class="{ active: resource === item.id }"
          type="button"
          @click="selectResource(item.id)"
        >
          {{ item.label }}
        </button>
      </div>
      <div class="field" :class="{ 'is-focus': focused }">
        <button class="bind-go" type="button" aria-label="найти" :disabled="loading" @click="runSearch">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
            <circle cx="11" cy="11" r="7" />
            <path d="M16.5 16.5 21 21" />
          </svg>
        </button>
        <input
          v-model="query"
          placeholder="ролик или ссылка"
          maxlength="500"
          @focus="focused = true"
          @blur="focused = false"
          @keydown.enter.prevent="runSearch"
        >
        <button
          v-if="query"
          class="field-clear"
          type="button"
          aria-label="очистить поиск"
          @click="clearQuery"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
            <path d="M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5" />
          </svg>
        </button>
      </div>
      <div v-if="loading && !videos.length" class="loading-line">
        <svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
          <circle cx="12" cy="12" r="8" opacity=".25" />
          <path d="M12 4a8 8 0 0 1 8 8" stroke-linecap="round" />
        </svg>
      </div>
      <div v-else-if="error && !videos.length" class="empty">
        <div class="et">{{ error }}</div>
        <button class="btn btn-primary bind-more" type="button" @click="retry">Повторить</button>
      </div>
      <div v-else-if="searched && !videos.length" class="empty">
        <div class="et">Ничего не нашлось</div>
      </div>
      <div v-else-if="!searched" class="empty">
        <div class="et">Ищите ролики на YouTube или в Дзене</div>
      </div>
      <div v-else class="bind-list">
        <SnapshotRow
          v-for="video in videos"
          :key="`${video.source_type}:${video.source_id}`"
          kind="video"
          :title="video.title"
          :subtitle="artistsLine(video.artists)"
          :source="video.source_type"
          :source-id="video.source_id"
          :cover="video.cover_url ? resolveUrl(video.cover_url) : ''"
          :duration-ms="video.duration_ms"
          :menuable="false"
          @open="askVideo(video)"
        />
        <button v-if="hasMore" class="btn btn-secondary bind-more" type="button" :disabled="loadingMore" @click="loadMore">
          Ещё
        </button>
      </div>
    </template>
  </AppSheet>
  <AppConfirm
    :open="confirmText != null"
    title="Привязать"
    :message="confirmText ?? ''"
    confirm-label="Да"
    cancel-label="Нет"
    :danger="false"
    :confirm-disabled="sending"
    @confirm="submit"
    @close="pending = null"
  />
</template>

<script src="./BindPicker.ts" lang="ts"></script>

<style scoped src="./BindPicker.css"></style>
