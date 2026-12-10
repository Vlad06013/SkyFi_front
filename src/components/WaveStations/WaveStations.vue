<template>
  <section
    v-show="catalog"
    ref="root"
    class="wave-arc"
    :class="{ 'is-ready': ready, 'is-busy': busy, 'is-drag': dragging, 'is-settle': settling, 'is-stack': stackLabels }"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @wheel.prevent="onWheel"
  >
    <button
      v-for="slot in slots"
      :key="slot.key"
      class="wave-arc-item"
      :class="{ 'is-on': tiles[slot.index].id === currentId }"
      type="button"
      :style="styleFor(slot)"
      :aria-pressed="tiles[slot.index].id === currentId"
      :disabled="busy"
      @click="onItemClick(tiles[slot.index], slot.index)"
    >
      <span class="wave-arc-mark">
        <span class="wave-arc-icon">
          <svg v-if="isReshuffle(tiles[slot.index])" class="wave-arc-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 7h3.2l3.6 4.6M16.2 7H20M4 17h3.2l8.6-10H20" />
            <path d="m16.2 4.6 3.8 2.4-3.8 2.4M16.2 14.6l3.8 2.4-3.8 2.4" />
          </svg>
          <img v-else-if="tileCover(tiles[slot.index])" :src="tileCover(tiles[slot.index])" alt="" @error="markBroken(tiles[slot.index].id)">
        </span>
        <svg v-if="pendingId === tiles[slot.index].id" class="wave-arc-spin" viewBox="0 0 36 36" aria-hidden="true">
          <circle cx="18" cy="18" r="16" fill="none" stroke="currentColor" stroke-width="2" opacity=".28" />
          <circle cx="18" cy="18" r="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-dasharray="28 100" />
        </svg>
      </span>
      <span class="wave-arc-name">{{ tiles[slot.index].name }}</span>
    </button>
  </section>
</template>

<script src="./WaveStations.ts" lang="ts"></script>

<style scoped src="./WaveStations.css"></style>
