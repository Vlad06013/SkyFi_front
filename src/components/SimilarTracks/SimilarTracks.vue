<template>
  <section v-if="items.length" class="similar" aria-label="Похожие треки">
    <div class="similar-head">
      <svg class="similar-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
        <path d="M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8" />
      </svg>
      <h3 class="similar-title">Похожие треки</h3>
    </div>
    <div class="similar-grid">
      <div
        v-for="item in items"
        :key="`${item.source_type}:${item.source_id}`"
        class="similar-item"
        :class="{ 'is-on': isPlaying(item) }"
        role="button"
        tabindex="0"
        @click="play(item)"
        @keydown.enter="play(item)"
      >
        <span class="similar-cover" :style="{ background: coverVar(item.source_type) }">
          <CoverSlot :src="trackCover(item)" />
          <SourceBadge :source="item.source_type" />
        </span>
        <span class="similar-meta">
          <span class="similar-name">{{ item.title }}</span>
          <span class="similar-artist">{{ artistsLine(item.artists) }}</span>
        </span>
        <span
          class="similar-like"
          :class="{ liked: isLiked(item) }"
          role="button"
          :aria-label="isLiked(item) ? 'убрать из избранного' : 'в избранное'"
          @pointerdown.stop
          @click.stop="toggleLike(item)"
        >
          <svg
            viewBox="0 0 24 24"
            :fill="isLiked(item) ? 'currentColor' : 'none'"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M12 20s-7-4.3-9-9c-1.2-2.8.6-6 3.8-6C9 5 12 8 12 8s3-3 5.2-3C20.4 5 22.2 8.2 21 11c-2 4.7-9 9-9 9z" />
          </svg>
        </span>
      </div>
    </div>
  </section>
</template>

<script src="./SimilarTracks.ts" lang="ts"></script>

<style scoped src="./SimilarTracks.css"></style>
