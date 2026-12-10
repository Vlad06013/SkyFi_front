<template>
  <nav class="tabbar">
    <svg v-if="isTv" class="rail-logo" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
      <path d="M4.2 10.6a8.4 8.4 0 0 1 15.6 0" />
      <path d="M9 12.4v8.1l7.7-4.05z" fill="currentColor" stroke="none" />
    </svg>
    <template v-for="item in tabs" :key="item.id">
      <router-link
        v-if="item.to"
        class="tab"
        :class="{ on: isOn(item.to) }"
        :to="item.to"
      >
        <span v-if="item.count" class="tab-count">{{ item.count > 99 ? '99+' : item.count }}</span>
        <i v-else-if="item.badge" class="badge-dot" />
        <svg v-if="item.id === 'home'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z" />
        </svg>
        <svg v-else-if="item.id === 'search'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
          <circle cx="11" cy="11" r="7" />
          <path d="M16.5 16.5 21 21" />
        </svg>
        <svg v-else-if="item.id === 'library'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="8.4" />
          <path d="M12 15.4s-3.4-2-4.4-4.3c-.6-1.4.3-2.9 1.8-2.9 1 0 2.6 1 2.6 1s1.6-1 2.6-1c1.5 0 2.4 1.5 1.8 2.9-1 2.3-4.4 4.3-4.4 4.3z" fill="currentColor" stroke="none" />
        </svg>
        <svg v-else-if="item.id === 'friends'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
          <circle cx="9" cy="8" r="3.5" />
          <path d="M3.5 19c.7-3 2.9-4.5 5.5-4.5s4.8 1.5 5.5 4.5" />
        </svg>
        <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M5 6.5h14a2 2 0 0 1 2 2V15a2 2 0 0 1-2 2H9l-4 3.2V8.5a2 2 0 0 1 2-2z" />
        </svg>
        <span class="tab-label">{{ item.label }}</span>
      </router-link>
      <button
        v-else
        class="tab is-settings"
        :class="{ on: isOn('/settings') }"
        type="button"
        @click="openSettings"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="3.2" />
          <path d="M12 2.8v2.7M12 18.5v2.7M21.2 12h-2.7M5.5 12H2.8M18.7 5.3l-1.9 1.9M7.2 16.8l-1.9 1.9M18.7 18.7l-1.9-1.9M7.2 7.2 5.3 5.3" />
        </svg>
        <span class="tab-label">{{ item.label }}</span>
      </button>
    </template>
    <AppSheet :open="menuOpen" title="Настройки" @close="menuOpen = false">
      <SettingRow
        v-for="item in menuItems"
        :key="item.id"
        :title="item.label"
        :idle="item.hint"
        clickable
        @open="goSettings(item.to)"
      >
        <template #icon>
          <svg v-if="item.id === 'profile'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
            <circle cx="12" cy="8" r="3.6" />
            <path d="M5 20c.8-3.4 3.6-5 7-5s6.2 1.6 7 5" />
          </svg>
          <svg v-else-if="item.id === 'devices'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="4.5" width="13" height="10" rx="1.5" />
            <path d="M8 18.5h3" />
            <rect x="17.5" y="9.5" width="4" height="9.5" rx="1.2" />
          </svg>
          <svg v-else-if="item.id === 'accounts'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="8.5" />
            <path d="M4 12h16" />
            <path d="M12 3.5c-4.7 4.8-4.7 12.2 0 17M12 3.5c4.7 4.8 4.7 12.2 0 17" />
          </svg>
          <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 7.5h9M17.5 7.5H20M4 16.5h4M11.5 16.5H20" />
            <circle cx="15" cy="7.5" r="2" />
            <circle cx="9.5" cy="16.5" r="2" />
          </svg>
        </template>
        <span class="go" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M9 6.5 15 12l-6 5.5" />
          </svg>
        </span>
      </SettingRow>
    </AppSheet>
  </nav>
</template>

<script src="./TabBar.ts" lang="ts"></script>
