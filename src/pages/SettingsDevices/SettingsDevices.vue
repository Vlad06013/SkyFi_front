<template>
  <div>
    <AppBar title="Устройства" back />

    <SettingRow
      v-if="!isTv"
      title="Сканировать QR"
      idle="вход на ТВ или магнитолу"
      :class="{ 'is-disabled': isOffline }"
      clickable
      @open="openScanner"
    >
      <template #icon>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="3" width="7" height="7" rx="1" />
          <rect x="14" y="3" width="7" height="7" rx="1" />
          <rect x="3" y="14" width="7" height="7" rx="1" />
          <path d="M14 14h3v3h4v4h-7z" />
        </svg>
      </template>
      <span class="go" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9 6.5 15 12l-6 5.5" />
        </svg>
      </span>
    </SettingRow>

    <div class="sec-label">Входы в аккаунт</div>
    <div v-if="!loaded" class="idle" style="padding:6px 2px 10px">Загружаем список…</div>
    <div v-else-if="!list.length" class="idle" style="padding:6px 2px 10px">
      Других входов нет — это устройство единственное.
    </div>
    <template v-else>
      <div v-for="device in list" :key="device.device_uuid" class="dev-row">
        <span class="dev-dot" :class="{ on: device.is_online }" aria-hidden="true" />
        <div class="dev-meta">
          <div class="dev-name">
            <span class="track-title">{{ device.name }}</span>
            <span v-if="device.device_uuid === myDeviceUuid" class="idle">это устройство</span>
            <span v-if="device.device_uuid === activeDeviceId" class="dev-playing">играет сейчас</span>
          </div>
          <div class="idle">
            {{ typeLabel(device.type) }} · {{ device.is_online ? 'онлайн' : 'офлайн' }}
          </div>
        </div>
        <button
          class="icon-btn ghost dev-exit"
          type="button"
          aria-label="выйти с устройства"
          :disabled="isOffline || exiting"
          @click="askExit(device)"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M14 4h4a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 18 20h-4" />
            <path d="M10 8l-4 4 4 4M6 12h9" />
          </svg>
        </button>
      </div>
    </template>

    <AppConfirm
      :open="confirmUuid !== null"
      title="Выйти с устройства?"
      :message="confirmDevice ? `«${confirmDevice.name}» потеряет доступ к аккаунту.` : ''"
      confirm-label="Выйти"
      :confirm-disabled="exiting"
      @confirm="exit"
      @close="confirmUuid = null"
    />

    <QrScannerSheet :open="scanOpen" @close="scanOpen = false" @scanned="onScanned" />
  </div>
</template>

<script src="./SettingsDevices.ts" lang="ts"></script>

<style scoped src="../settings-shared.css"></style>
