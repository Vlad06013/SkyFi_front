import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch, type CSSProperties } from 'vue';
import { ApiError } from '@/api/http';
import { fetchWaveStations, isReshuffleStation, waveStationEpoch, waveStationId, waveStationName, waveStationPending } from '@/api/wave';
import ClipSpinner from '@/components/ClipSpinner/ClipSpinner.vue';
import { usePageRefresh } from '@/composables/usePageRefresh';
import { resolveUrl } from '@/lib/endpoints';
import { useOnlineStore } from '@/stores/online';
import { selectWaveStation } from '@/player/adapters/ui';
import { usePlayerStore } from '@/player/runtime/store';
import { useYandexStore } from '@/stores/yandex';
import type { WaveStation, WaveStationsPayload } from '@/types';

const GAP = 14;
/** Почти прямая: на краю экрана уход всего на столько пикселей. */
const BOW = 18;
/** Лента идёт 1:1 за пальцем — плитка под пальцем не убегает от него. */
const DRAG_GAIN = 1;
/** Окно последних отсчётов, по которому считаем скорость отпускания. */
const FLICK_WINDOW_MS = 90;
/** Сколько миллисекунд скорости превращаем в дополнительный докрут. */
const FLICK_MS = 240;
const FLICK_MAX = 6;

/** Позиция ленты после сдвига пальца на deltaPx. stepPx — ширина одной плитки. */
export function draggedRot(start: number, deltaPx: number, stepPx: number): number {
  const step = Math.max(1, stepPx);
  return start - (deltaPx / step) * DRAG_GAIN;
}

/** Плитки, которые резкий свайп докручивает после отпускания. Скорость — в плитках за мс. */
export function flickTiles(velocityPerMs: number): number {
  if (!Number.isFinite(velocityPerMs)) return 0;
  return Math.max(-FLICK_MAX, Math.min(FLICK_MAX, velocityPerMs * FLICK_MS));
}

export interface ArcMetrics {
  vertical: boolean;
  icon: number;
  nameW: number;
  step: number;
}

export interface ArcSlot {
  key: string;
  index: number;
  x: number;
  y: number;
  icon: number;
  nameW: number;
  flow?: boolean;
}

export function arcMetrics(width: number, height: number, vertical: boolean): ArcMetrics {
  const icon = vertical ? (width >= 240 ? 56 : 48) : 56;
  const nameW = Math.max(72, Math.min(150, vertical ? width - icon - 40 : 128));
  const row = vertical ? icon : icon + 8 + nameW;
  return { vertical, icon, nameW, step: row + GAP };
}

/** Индексы бесконечной ленты, которые попадают в видимое окно. */
function virtualRange(rot: number, step: number, limit: number) {
  return {
    first: Math.ceil(rot - limit / step),
    last: Math.floor(rot + limit / step),
  };
}

/**
 * Почти прямое колесо. Ключ — место на бесконечной ленте:
 * плитка уезжает за край и там же снимается, новая появляется
 * с другого края. Одна и та же кнопка через экран не переезжает.
 */
export function arcSlots(count: number, rot: number, width: number, height: number, vertical: boolean): ArcSlot[] {
  if (count < 1 || width < 8 || height < 8) return [];
  const { icon, nameW, step } = arcMetrics(width, height, vertical);
  const axis = vertical ? height : width;
  const limit = axis / 2 + step;
  const rowW = icon + 8 + nameW;
  const { first, last } = virtualRange(rot, step, limit);
  const slots: ArcSlot[] = [];
  for (let virtual = first; virtual <= last; virtual += 1) {
    const along = (virtual - rot) * step;
    const bend = BOW * (along / (axis / 2)) ** 2;
    const index = ((virtual % count) + count) % count;
    slots.push({
      key: String(virtual),
      index,
      x: vertical ? 10 + bend : width / 2 + along - rowW / 2,
      y: vertical ? height / 2 + along - icon / 2 : 16 + bend,
      icon,
      nameW,
    });
  }
  return slots;
}

const PHONE_BOW = 10;
/** Зазор между подписями и нижним меню. */
const PHONE_LIFT = 16;

/** Телефон: подпись под иконкой, на ширину экрана ровно четыре плитки. */
export function phoneSlots(count: number, rot: number, width: number, height: number): ArcSlot[] {
  if (count < 1 || width < 8 || height < 8) return [];
  const step = width / 4;
  const lift = height >= 110 ? PHONE_LIFT : Math.max(2, Math.min(8, Math.round(height * 0.06)));
  const bow = height >= 110 ? PHONE_BOW : Math.min(PHONE_BOW, 4);
  const iconCap = Math.max(22, height - 20 - lift - bow);
  const icon = Math.min(48, iconCap, Math.max(22, step - 36));
  const nameW = Math.max(48, step - 12);
  const limit = width / 2 + step;
  const { first, last } = virtualRange(rot, step, limit);
  const slots: ArcSlot[] = [];
  for (let virtual = first; virtual <= last; virtual += 1) {
    const along = (virtual - rot) * step;
    const bend = bow * (along / (width / 2)) ** 2;
    const index = ((virtual % count) + count) % count;
    slots.push({
      key: String(virtual),
      index,
      x: width / 2 + along - step / 2,
      y: Math.max(0, height - icon - 20 - (bow - bend) - lift),
      icon,
      nameW,
    });
  }
  return slots;
}

function isReshuffle(tile: WaveStation) {
  return isReshuffleStation(tile.id);
}

export default defineComponent({
  name: 'WaveStations',
  components: { ClipSpinner },
  setup() {
    const online = useOnlineStore();
    const yandex = useYandexStore();
    const player = usePlayerStore();
    const catalog = ref<WaveStationsPayload | null>(null);
    /** Спиннер ждущей плитки — общий стейт: его же ставит сброс станции крестиком. */
    const pendingId = waveStationPending;
    const broken = ref<Record<string, true>>({});
    const root = ref<HTMLElement | null>(null);
    const box = ref({ w: 0, h: 0 });
    /** Правая колонка десктопа — вертикальное колесо, даже если она шире своей высоты. */
    const sideWheel = ref(false);
    /** Телефон: подпись под иконкой, на ширину экрана четыре плитки. */
    const stackLabels = ref(false);
    const rot = ref(0);
    const dragging = ref(false);
    let request = 0;
    let observer: ResizeObserver | null = null;
    let layoutObserver: MutationObserver | null = null;
    let settleGen = 0;
    let glideFrame = 0;
    const mediaLists: MediaQueryList[] = [];
    let drag: { id: number; y: number; rot: number; moved: boolean; samples: { t: number; rot: number }[] } | null = null;
    let skipClick = false;
    const reduceMotion =
      typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    /** Подсветка выбора — только пока играет волна: ушёл в избранное/плейлист, подсветка снята. */
    const currentId = computed(() => {
      if (player.state.play_source !== 'wave') return '';
      return waveStationId.value || catalog.value?.current_id || '';
    });

    const tiles = computed((): WaveStation[] => {
      const data = catalog.value;
      if (!data) return [];
      return [...data.recommendations, data.reshuffle, ...data.contexts].filter((tile): tile is WaveStation => Boolean(tile));
    });

    const ready = computed(() => box.value.w > 8 && box.value.h > 8);

    const slots = computed((): ArcSlot[] => {
      if (!tiles.value.length) return [];
      if (!ready.value) {
        return tiles.value.map((_, index) => ({
          key: `flow-${index}`,
          index,
          x: 0,
          y: 0,
          icon: 48,
          nameW: 140,
          flow: true,
        }));
      }
      if (stackLabels.value) {
        return phoneSlots(tiles.value.length, rot.value, box.value.w, box.value.h);
      }
      return arcSlots(tiles.value.length, rot.value, box.value.w, box.value.h, sideWheel.value);
    });

    function readSideWheel() {
      const layout = document.documentElement.dataset.layout;
      const media = (query: string) => typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
      const landscapeShort = media('(orientation: landscape)') && media('(max-height: 500px)');
      const phoneViewport = media('(max-width: 700px)') || (landscapeShort && media('(max-width: 1000px)'));
      // Альбомный низкий экран — правая колонка, как у десктопа: горизонтальная
      // полоса снизу ложилась поверх прогресс-пилюли плеера (CSS в Home.css).
      const phone = !landscapeShort && (layout === 'phone' || (layout !== 'car' && layout !== 'tv' && phoneViewport));
      stackLabels.value = phone;
      sideWheel.value = !phone && layout !== 'tv' && (layout === 'car' || landscapeShort || media('(min-width: 1051px)'));
    }

    function measure() {
      readSideWheel();
      const el = root.value;
      if (!el) return;
      box.value = { w: el.clientWidth, h: el.clientHeight };
    }

    async function load() {
      if (online.isOnline !== true || yandex.connected === false) return;
      const mine = ++request;
      try {
        const payload = await fetchWaveStations();
        if (mine !== request) return;
        catalog.value = payload;
        await nextTick();
        measure();
      } catch (cause) {
        if (mine !== request) return;
        catalog.value = null;
        if (cause instanceof ApiError && (cause.kind === 'validation' || cause.kind === 'offline')) return;
      }
    }

    /** Грузили/грузимся в текущем «можно грузить» состоянии: онлайн и
     *  статус Яндекса приходят по очереди, без флага каждый из них дёргал
     *  бы load повторно — два запроса stations на старте. Свайп-обновление
     *  идёт в load напрямую и флаг не трогает. */
    let armed = false;
    watch(
      () => [online.isOnline, yandex.connected] as const,
      ([isOnline, connected]) => {
        if (isOnline === false || connected === false) {
          armed = false;
          catalog.value = null;
          return;
        }
        if (isOnline !== true || armed) return;
        armed = true;
        void load();
      },
      { immediate: true },
    );

    watch([tiles, currentId], () => {
      const selected = tiles.value.find((tile) => tile.id === currentId.value);
      if (selected?.name) waveStationName.value = selected.name;
      if (drag) return;
      const index = tiles.value.findIndex((tile) => tile.id === currentId.value);
      if (index < 0) return;
      stopGlide();
      rot.value = index;
    });

    usePageRefresh(load);

    onMounted(() => {
      measure();
      if (typeof ResizeObserver === 'function' && root.value) {
        observer = new ResizeObserver(measure);
        observer.observe(root.value);
      }
      if (typeof MutationObserver === 'function') {
        layoutObserver = new MutationObserver(measure);
        layoutObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-layout'] });
      }
      if (typeof window.matchMedia === 'function') {
        for (const query of ['(max-width: 700px)', '(max-width: 1000px)', '(min-width: 1051px)', '(orientation: landscape)', '(max-height: 500px)']) {
          const list = window.matchMedia(query);
          list.addEventListener('change', measure);
          mediaLists.push(list);
        }
      }
    });

    onBeforeUnmount(() => {
      observer?.disconnect();
      layoutObserver?.disconnect();
      stopGlide();
      for (const list of mediaLists) list.removeEventListener('change', measure);
    });

    function stopGlide() {
      settleGen += 1;
      if (!glideFrame) return;
      cancelAnimationFrame(glideFrame);
      glideFrame = 0;
    }

    function stepPx() {
      if (stackLabels.value) return Math.max(1, box.value.w / 4);
      return Math.max(1, arcMetrics(box.value.w, box.value.h, sideWheel.value).step);
    }

    /** Докрут сам, кадр за кадром: промежуточные плитки успевают проехать. */
    function glideTo(target: number) {
      stopGlide();
      const from = rot.value;
      const dist = target - from;
      if (!Number.isFinite(dist) || Math.abs(dist) < 0.001 || reduceMotion) {
        rot.value = target;
        return;
      }
      const gen = settleGen;
      const ms = Math.min(420, Math.max(140, Math.abs(dist) * 55));
      const start = performance.now();
      const tick = (now: number) => {
        if (gen !== settleGen) return;
        const t = Math.min(1, (now - start) / ms);
        const eased = 1 - (1 - t) ** 3;
        rot.value = t === 1 ? target : from + dist * eased;
        glideFrame = t < 1 ? requestAnimationFrame(tick) : 0;
      };
      glideFrame = requestAnimationFrame(tick);
    }

    function noteDrag(rotNow: number) {
      if (!drag) return;
      const t = performance.now();
      drag.samples.push({ t, rot: rotNow });
      const cutoff = t - FLICK_WINDOW_MS;
      while (drag.samples.length > 1 && drag.samples[0].t < cutoff) drag.samples.shift();
    }

    function dragVelocity(now: number) {
      if (!drag) return 0;
      const cutoff = now - FLICK_WINDOW_MS;
      const recent = drag.samples.filter((sample) => sample.t >= cutoff);
      if (recent.length < 2) return 0;
      const first = recent[0];
      const last = recent[recent.length - 1];
      const dt = last.t - first.t;
      if (dt < 16 || now - last.t > FLICK_WINDOW_MS) return 0;
      return (last.rot - first.rot) / dt;
    }

    function tileCover(tile: WaveStation) {
      if (broken.value[tile.id]) return '';
      return resolveUrl(tile.cover_url);
    }

    function markBroken(id: string) {
      broken.value = { ...broken.value, [id]: true };
    }

    function styleFor(slot: ArcSlot): CSSProperties {
      if (slot.flow) {
        return { '--arc-icon': `${slot.icon}px`, '--arc-name': `${slot.nameW}px` };
      }
      let x = slot.x;
      if (sideWheel.value) {
        const rowW = slot.icon + 8 + slot.nameW;
        const bend = slot.x - 10;
        x = box.value.w - rowW - 12 - (BOW - bend);
      }
      const style: CSSProperties = {
        transform: `translate(${x}px, ${slot.y}px)`,
        '--arc-icon': `${slot.icon}px`,
        '--arc-name': `${slot.nameW}px`,
      };
      if (stackLabels.value) style['--arc-step'] = `${box.value.w / 4}px`;
      return style;
    }

    async function pick(tile: WaveStation) {
      // Глушить тапы busy нельзя: новый выбор обрывает летящий POST
      // прежнего и переключает сразу (баг: «пока грузится — не переключить»).
      const epoch = ++waveStationEpoch.value;
      const prev = waveStationId.value;
      const prevName = waveStationName.value;
      pendingId.value = tile.id;
      waveStationId.value = tile.id;
      waveStationName.value = tile.name;
      let ok = false;
      try {
        ok = await selectWaveStation(tile.id);
      } finally {
        // Перебит более новым выбором — состоянием владеет он, чужой
        // finally спиннер не снимает и откат не делает.
        if (epoch === waveStationEpoch.value) {
          pendingId.value = null;
        }
      }
      if (epoch !== waveStationEpoch.value) return;
      if (!ok) {
        waveStationId.value = prev;
        waveStationName.value = prevName;
        return;
      }
      if (catalog.value) catalog.value = { ...catalog.value, current_id: tile.id };
    }

    function onItemClick(tile: WaveStation, index: number) {
      if (skipClick) {
        skipClick = false;
        return;
      }
      stopGlide();
      rot.value = index;
      void pick(tile);
    }

    function onPointerDown(event: PointerEvent) {
      if (event.button !== 0) return;

      const el = event.currentTarget;
      if (!(el instanceof HTMLElement)) return;

      stopGlide();

      drag = {
        id: event.pointerId,
        y: sideWheel.value ? event.clientY : event.clientX,
        rot: rot.value,
        moved: false,
        samples: [{ t: performance.now(), rot: rot.value }],
      };

      dragging.value = true;

      // Захватываем указатель самой кнопкой станции,
      // чтобы обычный click продолжал приходить на неё.
      const target = event.target instanceof Element
          ? event.target.closest<HTMLElement>('.wave-arc-item')
          : null;

      (target ?? el).setPointerCapture(event.pointerId);
    }

    // function onPointerDown(event: PointerEvent) {
    //   if (event.button !== 0) return;
    //   const el = event.currentTarget;
    //   if (!(el instanceof HTMLElement)) return;
    //   stopGlide();
    //   drag = {
    //     id: event.pointerId,
    //     y: sideWheel.value ? event.clientY : event.clientX,
    //     rot: rot.value,
    //     moved: false,
    //     samples: [{ t: performance.now(), rot: rot.value }],
    //   };
    //   dragging.value = true;
    //   el.setPointerCapture(event.pointerId);
    // }

    function onPointerMove(event: PointerEvent) {
      if (!drag || event.pointerId !== drag.id) return;
      const point = sideWheel.value ? event.clientY : event.clientX;
      const delta = point - drag.y;
      if (Math.abs(delta) > 4) drag.moved = true;
      const next = draggedRot(drag.rot, delta, stepPx());
      noteDrag(next);
      rot.value = next;
    }

    function endDrag(event: PointerEvent, cancelled: boolean) {
      if (!drag || event.pointerId !== drag.id) return;
      const moved = drag.moved;
      const velocity = cancelled ? 0 : dragVelocity(performance.now());
      drag = null;
      dragging.value = false;
      if (!moved) return;
      skipClick = true;
      glideTo(Math.round(rot.value + flickTiles(velocity)));
    }

    function onPointerUp(event: PointerEvent) {
      endDrag(event, false);
    }

    function onPointerCancel(event: PointerEvent) {
      endDrag(event, true);
    }

    function onWheel(event: WheelEvent) {
      if (!tiles.value.length) return;
      const raw = event.deltaY || event.deltaX;
      if (!raw) return;
      stopGlide();
      const px = event.deltaMode === 1 ? raw * 16 : event.deltaMode === 2 ? raw * 400 : raw;
      rot.value += (px / stepPx()) * DRAG_GAIN;
    }

    return {
      root,
      catalog,
      pendingId,
      ready,
      dragging,
      stackLabels,
      tiles,
      slots,
      currentId,
      tileCover,
      markBroken,
      styleFor,
      isReshuffle,
      onItemClick,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onWheel,
    };
  },
});
