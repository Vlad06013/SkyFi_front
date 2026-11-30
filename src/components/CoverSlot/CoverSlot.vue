<template>
  <img v-if="shown" :src="src" alt="" @error="broken = true">
  <CoverMark v-else />
</template>

<script src="./CoverSlot.ts" lang="ts"></script>
