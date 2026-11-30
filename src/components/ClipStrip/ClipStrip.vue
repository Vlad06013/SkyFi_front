<template>
  <div class="clip-strip" role="listbox" aria-label="другие видео" @scroll.passive="$emit('activity')">
    <button
      v-for="video in videos"
      :key="keyOf(video)"
      class="clip-strip-item"
      :class="{ 'is-on': isOn(video) }"
      type="button"
      role="option"
      :aria-selected="isOn(video)"
      :aria-label="video.title"
      :disabled="busy"
      @click.stop="pick(video)"
    >
      <CoverSlot :src="video.cover_url ? resolveUrl(video.cover_url) : ''" />
    </button>
  </div>
</template>

<script src="./ClipStrip.ts" lang="ts"></script>

<style scoped src="./ClipStrip.css"></style>
