<template>
  <div v-if="current" class="mp-viewport" @keydown.capture="onRemoteKey">
    <div
      ref="trackEl"
      class="mp-track"
      tabindex="-1"
      @pointerdown="onDragStart"
      @scroll="onScroll"
    >
      <div
        v-for="(pane, index) in panes"
        :key="index"
        class="mp-pane"
        :aria-hidden="index !== 1"
      >
        <div class="mini-player">
          <div class="thumb" :style="{ background: coverVar(pane.snapshot.source_type) }">
            <div
              v-if="index === 1 && clipActive"
              :ref="onClipHost"
              class="mp-clip-host"
              :class="{ 'is-frame': miniFrame }"
            />
            <img
              v-if="coverShown(pane.cover)"
              class="mp-cover"
              :class="{ 'is-behind': index === 1 && miniFrame }"
              :src="pane.cover"
              alt=""
              @error="markCoverBroken(pane.cover)"
            >
            <CoverMark v-else-if="!(index === 1 && miniFrame)" />
            <template v-if="pane.snapshot.type === 'video'">
              <ClipSpinner v-if="index === 1 && clipBuffering" :percent="clipBufferPercent" />
              <span class="vid-badge" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="3" y="6" width="18" height="12" rx="2" />
                  <path d="M10.2 9.6v4.8l4.2-2.4z" fill="currentColor" stroke="none" />
                </svg>
              </span>
            </template>
            <template v-else>
              <SourceBadge :source="pane.snapshot.source_type" />
              <ClipSpinner v-if="index === 1 && (audioLoading || (clipMode && clipBuffering))" :percent="clipBuffering ? clipBufferPercent : null" />
            </template>
          </div>
          <div class="track-meta">
            <button
              v-if="index === 1 && !pair"
              class="track-title mp-link"
              type="button"
              :disabled="entityLinkPending"
              @pointerdown.stop
              @click.stop="openTrackAlbum(pane.snapshot)"
            >{{ pane.title }}</button>
            <div v-else class="track-title">{{ pane.title }}</div>
            <button
              v-if="index === 1 && !pair && pane.artist"
              class="track-artist mp-link"
              type="button"
              :disabled="entityLinkPending"
              @pointerdown.stop
              @click.stop="openArtist(pane.snapshot)"
            >{{ pane.artist }}</button>
            <div v-else class="track-artist">{{ pane.artist }}</div>
          </div>
          <span
            class="icon-btn"
            :class="{ liked: index === 1 && liked }"
            role="button"
            aria-label="лайк"
            @click.stop="onLike(index, $event)"
          >
            <svg viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 20s-7-4.3-9-9c-1.2-2.8.6-6 3.8-6C9 5 12 8 12 8s3-3 5.2-3C20.4 5 22.2 8.2 21 11c-2 4.7-9 9-9 9z" />
            </svg>
          </span>
          <span
            class="fab small"
            role="button"
            :aria-label="playing && paneIsCurrent(index) ? 'пауза' : 'играть'"
            @pointerdown.stop
            @click.stop="onTogglePlay(index)"
          >
            <svg v-if="playing && paneIsCurrent(index)" viewBox="0 0 24 24" fill="currentColor">
              <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" />
            </svg>
            <svg v-else viewBox="0 0 24 24" fill="currentColor">
              <path d="M8 5.5v13l11-6.5z" />
            </svg>
          </span>
          <div class="bar" :class="{ 'is-smooth': index === 1 && progressSmooth }"><i :style="{ width: (index === 1 ? progress : 0) + '%' }" /></div>
        </div>
      </div>
    </div>
    <ClipLikeMenu
      :open="likeMenu !== null"
      :top="likeMenu?.top ?? 0"
      :right="likeMenu?.right ?? 0"
      :track-liked="trackLiked"
      :video-liked="videoLiked"
      @close="closeLikeMenu"
      @pick="likeSide"
    />
  </div>
</template>

<script src="./MiniPlayer.ts" lang="ts"></script>

<style scoped src="./MiniPlayer.css"></style>
