<template>
  <div v-if="isTv" class="tv-home" :class="{ 'is-clip': clipActive, 'is-clip-idle': clipWatch }">
    <section class="tv-hero" :class="{ 'is-clip': clipActive }">
      <div
        v-if="clipActive"
        :ref="onHomeClipHost"
        class="tv-clip-host"
        :class="{ 'is-frame': homeFrame }"
      />
      <img
        v-if="showHomePoster && coverShown(coverSrc)"
        class="tv-clip-poster"
        :src="coverSrc"
        alt=""
        @error="markCoverBroken(coverSrc)"
      >
      <div v-if="clipActive" class="tv-clip-shade" />
      <div class="tv-hero-copy" :inert="clipWatch || undefined">
        <div class="tv-kicker">{{ clipActive ? 'Клип' : (current ? 'Сейчас играет' : 'Волна') }}</div>
        <h2 v-if="pair" class="tv-pair">
          <span>{{ trackLine }}</span>
          <span>{{ videoLine }}</span>
        </h2>
        <h2 v-else>{{ title || 'Ничего не играет' }}</h2>
        <div v-if="heroMeta && !pair" class="tv-meta">{{ heroMeta }}</div>
        <div class="tv-actions">
          <button class="tv-play" type="button" @click="onListen">
            <svg v-if="playing && current" viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" /></svg>
            <svg v-else viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z" /></svg>
            {{ playing && current ? 'Пауза' : 'Слушать' }}
          </button>
          <button v-if="showJoinWave && !clipActive" class="tv-ghost" type="button" @click="joinWave">В волну</button>
          <button
            v-if="current && current.type !== 'video'"
            class="tv-ghost"
            :class="{ 'is-on': clipMode }"
            type="button"
            @click="toggleClips"
          >
            {{ clipMode ? 'Выключить клип' : 'Клип' }}
          </button>
          <button
            v-if="clipChoices.length"
            class="tv-icon"
            :class="{ 'is-on': stripOpen }"
            type="button"
            aria-label="другие видео"
            :aria-expanded="stripOpen"
            @click="toggleStrip"
          >
            <ClipVideosIcon />
          </button>
          <button
            v-if="current"
            class="tv-icon"
            :class="{ liked }"
            type="button"
            aria-label="в избранном"
            @click="onHeart"
          >
            <svg viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 20s-7-4.3-9-9c-1.2-2.8.6-6 3.8-6C9 5 12 8 12 8s3-3 5.2-3C20.4 5 22.2 8.2 21 11c-2 4.7-9 9-9 9z" />
            </svg>
          </button>
        </div>
        <ClipStrip
          v-if="stripOpen && clipChoices.length"
          :videos="clipChoices"
          :current-id="clipChoiceId"
          :busy="clipChoiceBusy"
          @pointerdown="pokeStrip"
          @wheel="pokeStrip"
          @activity="pokeStrip"
          @pick="pickClip"
        />
      </div>
      <div v-if="!clipActive && current" class="tv-disc" :class="{ 'is-on': playing }" aria-hidden="true">
        <span class="tv-face" :style="{ background: coverVar(current.source_type) }">
          <img v-if="coverShown(discCover)" :src="discCover" alt="" @error="markCoverBroken(discCover)">
          <CoverMark v-else />
          <SourceBadge :source="current.source_type" />
        </span>
      </div>
    </section>
    <WaveStations v-show="!clipActive" />
    <section class="tv-shelf">
      <h3>Избранное</h3>
      <div v-if="!shelfTracks.length" class="tv-shelf-empty">В избранном пока нет треков</div>
      <div v-else ref="shelfEl" class="tv-posters">
        <button
          v-for="track in shelfTracks"
          :key="track.source_type + ':' + track.source_id"
          class="tv-poster"
          :class="{ 'is-on': isCurrentTrack(track) }"
          type="button"
          @click="playFavorite(track)"
        >
          <span class="art" :style="{ background: coverVar(track.source_type) }">
            <CoverSlot :src="trackCover(track)" />
          </span>
          <span class="poster-title">{{ track.title }}</span>
          <span class="poster-sub">{{ artistsLine(track.artists) }}</span>
        </button>
        <span v-if="shelfHasMore" ref="shelfSentinel" class="tv-shelf-more" />
      </div>
    </section>
  </div>
  <div v-else class="wave-page">
    <div class="wave-screen">
    <div class="wave-stage" :class="{ 'is-video': clipActive }">
      <div class="wave-blobs" aria-hidden="true">
        <span class="wave-blob wave-blob-a" />
        <span class="wave-blob wave-blob-b" />
        <span class="wave-blob wave-blob-c" />
      </div>
      <button v-if="showJoinWave" class="wave-return" type="button" @click="joinWave">В волну</button>
      <div v-if="showStation && !clipActive" class="wave-station">
        <span class="wave-station-text">Станция: <span class="wave-station-name">{{ stationName }}</span></span>
        <button v-if="stationCustom" class="wave-station-x" type="button" aria-label="обычная волна" @click.stop="resetStation">×</button>
      </div>
      <div class="wave-disc" role="button" tabindex="0" aria-label="развернуть плеер" @click="openExpanded">
        <WavePlasma v-if="!clipActive" :playing="playing" :class="{ 'is-on': playing }" />
        <div class="cover" :style="{ background: current ? coverVar(current.source_type) : 'var(--gradient-cover-1)' }">
          <div
            v-if="clipActive"
            :ref="onHomeClipHost"
            class="home-clip-host"
            :class="{ 'is-frame': homeFrame }"
          />
          <img
            v-if="coverShown(coverSrc)"
            class="home-cover"
            :class="{ 'is-behind': homeFrame }"
            :src="coverSrc"
            alt=""
            @error="markCoverBroken(coverSrc)"
          >
          <CoverMark v-else-if="current && !homeFrame" />
          <SourceBadge v-if="current" :source="current.source_type" />
          <ClipSpinner v-if="audioLoading || stationSwitching || ((clipMode || clipActive) && clipBuffering)" :percent="clipBuffering ? clipBufferPercent : null" />
        </div>
      </div>
      <div class="wave-name">
        <div v-if="showStation && clipActive" class="wave-station">
          <span class="wave-station-text">Станция: <span class="wave-station-name">{{ stationName }}</span></span>
          <button v-if="stationCustom" class="wave-station-x" type="button" aria-label="обычная волна" @click.stop="resetStation">×</button>
        </div>
        <ClipStrip
          v-if="stripOpen && clipChoices.length"
          class="wave-clip-pop"
          :videos="clipChoices"
          :current-id="clipChoiceId"
          :busy="clipChoiceBusy"
          @pointerdown="pokeStrip"
          @wheel="pokeStrip"
          @activity="pokeStrip"
          @pick="pickClip"
        />
        <div class="wave-name-row">
          <button
            v-if="clipChoices.length"
            class="icon-btn wave-clip-btn"
            :class="{ 'is-on': stripOpen }"
            type="button"
            aria-label="другие видео"
            :aria-expanded="stripOpen"
            @click.stop="toggleStrip"
          >
            <ClipVideosIcon />
          </button>
          <button class="wave-skip" type="button" aria-label="назад" @pointerdown="flashPress" @click="skipPrevious">
            <svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 6.5 10 12l8 5.5zM6 6.5h2.5v11H6z" /></svg>
          </button>
          <div class="wave-pill" :class="{ 'is-pair': pair }" role="button" tabindex="0" aria-label="развернуть плеер" @click="openExpanded">
            <span class="wave-pill-fill" :class="{ 'is-smooth': progressSmooth }" :style="{ '--p': progress }" />
            <button class="wave-play" type="button" :aria-label="playing ? 'пауза' : 'играть'" @click.stop="togglePlay">
              <svg v-if="playing" viewBox="0 0 24 24" fill="currentColor">
                <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" />
              </svg>
              <svg v-else viewBox="0 0 24 24" fill="currentColor">
                <path d="M9 5.5v13l10-6.5z" />
              </svg>
            </button>
            <span
              v-if="pair"
              ref="pillText"
              class="wave-pill-text is-pair"
            >
              <span class="wave-pill-line" :class="{ 'is-run': lineRuns[0] }">
                <span class="wave-pill-track" :style="lineRuns[0] ? { animationDuration: lineDuration[0] } : undefined">
                  <span class="wave-pill-sample">{{ trackLine }}</span>
                  <span v-if="lineRuns[0]" aria-hidden="true">{{ trackLine }}</span>
                </span>
              </span>
              <span class="wave-pill-line" :class="{ 'is-run': lineRuns[1] }">
                <span class="wave-pill-track" :style="lineRuns[1] ? { animationDuration: lineDuration[1] } : undefined">
                  <span class="wave-pill-sample">{{ videoLine }}</span>
                  <span v-if="lineRuns[1]" aria-hidden="true">{{ videoLine }}</span>
                </span>
              </span>
            </span>
            <span v-else ref="pillText" class="wave-pill-text" :class="{ 'is-run': titleRuns }">
              <span class="wave-pill-track" :style="titleRuns ? { animationDuration: titleDuration } : undefined">
                <span class="wave-pill-sample">{{ artist }} — {{ title }}</span>
                <span v-if="titleRuns" aria-hidden="true">{{ artist }} — {{ title }}</span>
              </span>
            </span>
            <button class="icon-btn" :class="{ liked }" type="button" aria-label="в избранном" @click.stop="onHeart">
              <svg viewBox="0 0 24 24" fill="currentColor">
                <path d="M12 20s-7-4.3-9-9c-1.2-2.8.6-6 3.8-6C9 5 12 8 12 8s3-3 5.2-3C20.4 5 22.2 8.2 21 11c-2 4.7-9 9-9 9z" />
              </svg>
            </button>
          </div>
          <button class="wave-skip" type="button" aria-label="вперёд" @pointerdown="flashPress" @click="skipNext">
            <svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 6.5l8 5.5-8 5.5zM15.5 6.5H18v11h-2.5z" /></svg>
          </button>
        </div>
      </div>
    </div>
    </div>
    <WaveStations />
  </div>
  <ClipLikeMenu
    :open="likeMenu !== null"
    :top="likeMenu?.top ?? 0"
    :right="likeMenu?.right ?? 0"
    :track-liked="trackLiked"
    :video-liked="videoLiked"
    @close="closeLikeMenu"
    @pick="likeSide"
  />
</template>

<script src="./Home.ts" lang="ts"></script>

<style scoped src="./Home.css"></style>
