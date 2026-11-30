<template>
  <div class="clip-spinner" aria-hidden="true">
    <span class="clip-spinner-badge">
      <svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
        <circle cx="12" cy="12" r="8" opacity=".25" />
        <path d="M12 4a8 8 0 0 1 8 8" stroke-linecap="round" />
      </svg>
      <span v-if="percent != null" class="clip-buffer-pct">{{ percent }}</span>
    </span>
  </div>
</template>

<script src="./ClipSpinner.ts" lang="ts"></script>
