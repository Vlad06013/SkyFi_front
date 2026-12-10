<template>
  <Teleport to="body">
    <div v-if="open" class="sky-toast-anchor yandex-notice">
      <div class="sky-toast toast has-action" :style="faceStyle" @pointerdown="onPointerDown">
        <div>
          <strong>Яндекс не подключён</strong>
          <div class="who">Подключите, чтобы пользоваться поиском</div>
        </div>
        <button class="btn btn-primary sm" type="button" @click="connect">Подключить</button>
      </div>
    </div>
  </Teleport>
</template>

<script src="./YandexNotice.ts" lang="ts"></script>
