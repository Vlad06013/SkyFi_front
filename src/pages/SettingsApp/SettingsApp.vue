<template>
  <div>
    <AppBar title="Приложение" back />

    <div class="sec-label">Звук</div>
    <div class="vol-row">
      <div class="vol-head">
        <div class="ico">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 9.5v5h3.2L12 18.2V5.8L7.2 9.5H4z" />
            <path d="M15.2 9.1a3.4 3.4 0 0 1 0 5.8" />
            <path d="M17.4 7a6.2 6.2 0 0 1 0 10" />
          </svg>
        </div>
        <div class="track-title">Громкость</div>
        <span class="numeric">{{ Math.round(volume) }}</span>
      </div>
      <SeekBar v-model="volume" label="громкость" />
    </div>

    <div class="sec-label">Интерфейс</div>
    <div class="layout-pick">
      <button
        v-for="option in layoutOptions"
        :key="option.id"
        class="chip"
        type="button"
        :class="{ active: layoutProfile === option.id }"
        @click="setLayout(option.id)"
      >
        {{ option.label }}
      </button>
    </div>

    <div class="sec-label">Приложение</div>
    <SettingRow v-if="updatesEnabled" :title="updateReady ? 'Обновить приложение' : 'Приложение'" :idle="updateIdle">
      <template #icon>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20 12a8 8 0 1 1-2.3-5.7" />
          <path d="M20 4v5h-5" />
        </svg>
      </template>
      <button class="btn btn-ghost sm" type="button" :disabled="updateBusy || isOffline" @click="checkUpdate">
        {{ updateReady ? 'Обновить' : 'Проверить обновления' }}
      </button>
    </SettingRow>
    <SettingRow v-else title="Скачать приложение" idle="APK" clickable @open="sheet = 'download'">
      <template #icon>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 4v11" />
          <path d="M8 11.5 12 16l4-4.5" />
          <path d="M5 19h14" />
        </svg>
      </template>
      <span class="go" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9 6.5 15 12l-6 5.5" />
        </svg>
      </span>
    </SettingRow>
    <SettingRow
      :title="hasDownloads ? 'Очистить скачанное' : 'Скачанное'"
      :idle="hasDownloads ? downloadedSize : 'ничего нет'"
    >
      <template #icon>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M5 7h14M10 7V5h4v2M8 7l.7 12h6.6L16 7" />
          <path d="M10 11v5M14 11v5" />
        </svg>
      </template>
      <button v-if="hasDownloads" class="btn btn-danger sm" type="button" @click="askClearDownloads">Очистить</button>
    </SettingRow>
    <SettingRow title="Диагностика сети" idle="журнал проверок связи" clickable @open="sheet = 'netlog'">
      <template #icon>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M3 12h4l2.5-6 4 12 2.5-6h5" />
        </svg>
      </template>
      <span class="go" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9 6.5 15 12l-6 5.5" />
        </svg>
      </span>
    </SettingRow>

    <AppSheet :open="sheet !== null" :title="sheet === 'netlog' ? 'Диагностика сети' : 'Скачать SkyFi'" @close="sheet = null">
      <template v-if="sheet === 'netlog'">
        <div class="netlog-actions">
          <button class="btn btn-ghost sm" type="button" :disabled="!netlog.length" @click="copyNetlog">Копировать</button>
          <button class="btn btn-ghost sm" type="button" :disabled="!netlog.length" @click="clearNetlog">Очистить</button>
        </div>
        <div v-if="!netlog.length" class="idle netlog-empty">Пока пусто — события связи (коннекты и разрывы сокета) пишутся сюда.</div>
        <div v-for="(entry, index) in netlog" :key="index" class="netlog-row">
          <div class="netlog-head">
            <span class="numeric">{{ netlogTime(entry.at) }}</span>
            <span :class="entry.transition === 'offline' || entry.event === 'force-offline' || entry.event === 'unavailable' || entry.event === 'failed' ? 'netlog-bad' : 'netlog-ok'">
              {{ netlogStatus(entry) }}
            </span>
            <span v-if="entry.transition" class="netlog-transition">
              {{ entry.transition === 'offline' ? '→ офлайн' : '→ онлайн' }}
            </span>
          </div>
          <div v-if="entry.detail || entry.activity" class="idle netlog-sub">
            {{ [entry.detail, entry.activity].filter(Boolean).join(' · ') }}
          </div>
        </div>
      </template>
      <template v-else>
        <template v-for="group in downloadGroups" :key="group.label ?? 'prod'">
          <div v-if="group.label" class="dl-group-label">{{ group.label }}</div>
          <SettingRow
            v-for="build in group.items"
            :key="build.id"
            :title="build.title"
            :idle="build.idle"
            clickable
            @open="downloadBuild(build)"
          >
            <template #icon>
              <svg v-if="build.id === 'android'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <rect x="7" y="3" width="10" height="18" rx="2" />
                <path d="M11 18h2" />
              </svg>
              <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="4" width="18" height="12" rx="2" />
                <path d="M8 20h8M12 16v4" />
              </svg>
            </template>
            <span class="go" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 4v11" />
                <path d="M8 11.5 12 16l4-4.5" />
                <path d="M5 19h14" />
              </svg>
            </span>
          </SettingRow>
        </template>
        <div class="idle dl-note">Всегда последний опубликованный релиз. Dev-канал обновляется чаще и живёт отдельно от прода.</div>
      </template>
    </AppSheet>

    <AppConfirm
      :open="confirmClear"
      title="Удалить скачанное?"
      message="Все скачанные треки будут удалены с устройства."
      confirm-label="Удалить"
      @confirm="clearDownloads"
      @close="confirmClear = false"
    />
  </div>
</template>

<script src="./SettingsApp.ts" lang="ts"></script>

<style scoped src="../settings-shared.css"></style>
