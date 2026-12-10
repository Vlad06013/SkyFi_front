<template>
  <div class="lab">
    <svg class="glyph-src" aria-hidden="true">
      <symbol id="lab-wave" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M4 14.2a8 8 0 0 1 16 0" />
        <path d="M7.6 14.2a4.4 4.4 0 0 1 8.8 0" />
        <path d="M10.6 12.2v3.4l3-1.7z" fill="currentColor" stroke="none" />
      </symbol>
      <symbol id="lab-workout" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
        <path d="M6.5 8.5v7M17.5 8.5v7M3.8 10.2v3.6M20.2 10.2v3.6M6.5 12h11" />
      </symbol>
      <symbol id="lab-work" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="8" width="18" height="11" rx="2" />
        <path d="M8 8V6.6A1.6 1.6 0 0 1 9.6 5h4.8A1.6 1.6 0 0 1 16 6.6V8M3 13h18" />
      </symbol>
      <symbol id="lab-party" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M9 18.5V7l9-2v11.5" />
        <circle cx="7" cy="18.5" r="2" />
        <circle cx="16" cy="16.5" r="2" />
      </symbol>
      <symbol id="lab-rest" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M5.5 9h10v5.2a3.6 3.6 0 0 1-3.6 3.6H9.1A3.6 3.6 0 0 1 5.5 14.2z" />
        <path d="M15.5 10.4h2a2.3 2.3 0 0 1 0 4.6h-2" />
        <path d="M8 5.2c.5.7.5 1.3 0 2M11.2 5.2c.5.7.5 1.3 0 2" />
      </symbol>
      <symbol id="lab-drive" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M4 15.2 6.4 9.4A2 2 0 0 1 8.2 8h7.6a2 2 0 0 1 1.8 1.4l2.4 5.8" />
        <path d="M3.5 15.2h17V18a1 1 0 0 1-1 1h-.8a1.6 1.6 0 0 1-1.6-1.6v-.4H6.9v.4A1.6 1.6 0 0 1 5.3 19H4.5a1 1 0 0 1-1-1z" />
      </symbol>
      <symbol id="lab-sleep" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M15.8 3.8A7.6 7.6 0 1 0 20.2 16 6.1 6.1 0 0 1 15.8 3.8z" />
      </symbol>
      <symbol id="lab-rock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M13 2.8 5.5 13H11l-1 8.2L18.5 10H13z" />
      </symbol>
      <symbol id="lab-jazz" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M9 16.8V6.2l8-1.6v9.2" />
        <circle cx="7.2" cy="16.8" r="2" />
      </symbol>
      <symbol id="lab-electronic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 12h3.2l2.2-6 4.2 12 2.2-6H21" />
      </symbol>
      <symbol id="lab-shuffle" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M4 7h3.2l3.6 4.6M16.2 7H20M4 17h3.2l8.6-10H20" />
        <path d="m16.2 4.6 3.8 2.4-3.8 2.4M16.2 14.6l3.8 2.4-3.8 2.4" />
      </symbol>
    </svg>
    <header class="lab-bar">
      <div class="lab-switch" role="tablist">
        <button type="button" :class="{ on: device === 'desktop' }" @click="device = 'desktop'">Десктоп</button>
        <button type="button" :class="{ on: device === 'car' }" @click="device = 'car'">Магнитола</button>
        <button type="button" :class="{ on: device === 'phone' }" @click="device = 'phone'">Телефон</button>
      </div>
      <button class="lab-clip" type="button" :class="{ on: clip }" @click="clip = !clip">Клип</button>
      <span class="lab-caption">{{ caption }}</span>
    </header>
    <div class="bench">
      <div class="frame" :class="device">
        <div class="screen" :class="{ side, clip }">
          <section class="player" :class="{ clip }">
            <button class="bell" type="button" aria-label="уведомления">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M6.5 9.5a5.5 5.5 0 1 1 11 0c0 5.5 2.5 6.5 2.5 8H4c0-1.5 2.5-2.5 2.5-8z" />
                <path d="M10 20a2 2 0 0 0 4 0" />
              </svg>
            </button>
            <div v-if="clip" class="clip-fill">
              <img :src="clipFrame" alt="">
            </div>
            <div v-else class="disc">
              <WavePlasma />
              <span class="cover" />
            </div>
            <div class="chrome">
              <div class="pill">
                <span class="fill" />
                <span class="text">Кино — Группа крови</span>
                <button class="heart" type="button" aria-label="в избранном">
                  <svg viewBox="0 0 24 24" fill="currentColor">
                    <path d="M12 20s-7-4.3-9-9c-1.2-2.8.6-6 3.8-6C9 5 12 8 12 8s3-3 5.2-3C20.4 5 22.2 8.2 21 11c-2 4.7-9 9-9 9z" />
                  </svg>
                </button>
              </div>
              <div class="controls">
                <button type="button" aria-label="назад">
                  <svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 6.5 10 12l8 5.5zM6 6.5h2.5v11H6z" /></svg>
                </button>
                <button class="play" type="button" aria-label="пауза">
                  <svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" /></svg>
                </button>
                <button type="button" aria-label="вперёд">
                  <svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 6.5l8 5.5-8 5.5zM15.5 6.5H18v11h-2.5z" /></svg>
                </button>
              </div>
            </div>
          </section>
          <section
            ref="rail"
            class="rail"
            :class="{ drag: dragging }"
            @pointerdown="onPointerDown"
            @pointermove="onPointerMove"
            @pointerup="onPointerUp"
            @pointercancel="onPointerUp"
            @wheel.prevent="onWheel"
          >
            <button
              v-for="slot in slots"
              :key="slot.key"
              class="tile"
              :class="{ on: slot.index === current }"
              type="button"
              :style="styleFor(slot)"
              @click="onPick(slot.index)"
            >
              <span class="icon">
                <svg class="glyph" viewBox="0 0 24 24">
                  <use :href="`#lab-${stations[slot.index].glyph}`" />
                </svg>
              </span>
              <span class="name">{{ stations[slot.index].name }}</span>
            </button>
          </section>
        </div>
        <div class="dock">
          <nav class="tabbar">
            <button class="tab on" type="button">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z" />
              </svg>
              <span class="tab-label">Главная</span>
            </button>
            <button class="tab" type="button">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
                <circle cx="11" cy="11" r="7" />
                <path d="M16.5 16.5 21 21" />
              </svg>
              <span class="tab-label">Поиск</span>
            </button>
            <button class="tab" type="button">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="8.4" />
                <path d="M12 15.4s-3.4-2-4.4-4.3c-.6-1.4.3-2.9 1.8-2.9 1 0 2.6 1 2.6 1s1.6-1 2.6-1c1.5 0 2.4 1.5 1.8 2.9-1 2.3-4.4 4.3-4.4 4.3z" fill="currentColor" stroke="none" />
              </svg>
              <span class="tab-label">Моё</span>
            </button>
            <button class="tab" type="button">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
                <circle cx="9" cy="8" r="3.5" />
                <path d="M3.5 19c.7-3 2.9-4.5 5.5-4.5s4.8 1.5 5.5 4.5" />
              </svg>
              <span class="tab-label">Друзья</span>
            </button>
            <button class="tab" type="button">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="3.2" />
                <path d="M12 2.8v2.7M12 18.5v2.7M21.2 12h-2.7M5.5 12H2.8M18.7 5.3l-1.9 1.9M7.2 16.8l-1.9 1.9M18.7 18.7l-1.9-1.9M7.2 7.2 5.3 5.3" />
              </svg>
              <span class="tab-label">Настройки</span>
            </button>
          </nav>
        </div>
      </div>
    </div>
  </div>
</template>

<script src="./WaveLab.ts" lang="ts"></script>

<style scoped src="./WaveLab.css"></style>
