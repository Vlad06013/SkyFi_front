<template>
  <ContextMenu :open="open" :top="top" :right="right" @close="emit('close')">
    <button type="button" :class="{ liked: trackLiked }" @click="emit('pick', 'track')">
      <svg viewBox="0 0 24 24" fill="currentColor">
        <path d="M12 20s-7-4.3-9-9c-1.2-2.8.6-6 3.8-6C9 5 12 8 12 8s3-3 5.2-3C20.4 5 22.2 8.2 21 11c-2 4.7-9 9-9 9z" />
      </svg>
      Трек
    </button>
    <button type="button" :class="{ liked: videoLiked }" @click="emit('pick', 'video')">
      <svg viewBox="0 0 24 24" fill="currentColor">
        <path d="M12 20s-7-4.3-9-9c-1.2-2.8.6-6 3.8-6C9 5 12 8 12 8s3-3 5.2-3C20.4 5 22.2 8.2 21 11c-2 4.7-9 9-9 9z" />
      </svg>
      Видео
    </button>
  </ContextMenu>
</template>

<script src="./ClipLikeMenu.ts" lang="ts"></script>
