<template>
  <div class="appbar">
    <button v-if="back" class="icon-btn ghost" type="button" aria-label="назад" @click="goBack">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M14.5 6 8 12.5 14.5 19" />
      </svg>
    </button>
    <div v-else class="logo">{{ title }}</div>
  </div>
</template>

<script src="./AppBar.ts" lang="ts"></script>
