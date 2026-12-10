import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, ref, watch, type CSSProperties } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import WavePlasma from '@/components/WavePlasma/WavePlasma.vue';
import { arcMetrics, arcSlots, type ArcSlot } from '@/components/WaveStations/WaveStations';
import clipFrame from '@/assets/clip-frame.jpg';

const STATIONS = [
  { id: 'user:onyourwave', name: 'Моя волна', glyph: 'wave' },
  { id: 'activity:workout', name: 'Тренировка', glyph: 'workout' },
  { id: 'activity:work', name: 'Работа', glyph: 'work' },
  { id: 'activity:party', name: 'Вечеринка', glyph: 'party' },
  { id: 'activity:rest', name: 'Отдых', glyph: 'rest' },
  { id: 'activity:drive', name: 'В дороге', glyph: 'drive' },
  { id: 'activity:sleep', name: 'Сон', glyph: 'sleep' },
  { id: 'genre:rock', name: 'Рок', glyph: 'rock' },
  { id: 'genre:jazz', name: 'Джаз', glyph: 'jazz' },
  { id: 'genre:electronic', name: 'Электроника', glyph: 'electronic' },
  { id: 'reshuffle', name: 'Встряхнуть', glyph: 'shuffle' },
];

const PHONE_BOW = 10;

function wrapIndex(delta: number, count: number) {
  let value = ((delta % count) + count) % count;
  if (value > count / 2) value -= count;
  return value;
}

/** Телефон: подпись под иконкой, на ширину экрана ровно четыре плитки. */
function phoneSlots(count: number, rot: number, width: number, height: number): ArcSlot[] {
  if (count < 1 || width < 8 || height < 8) return [];
  const step = width / 4;
  const icon = Math.min(48, Math.max(36, step - 36));
  const nameW = Math.max(48, step - 12);
  const limit = width / 2 + step;
  const maxK = Math.max(1, Math.ceil(limit / (count * step)) + 1);
  const stack = icon + 20;
  const slots: ArcSlot[] = [];
  for (let index = 0; index < count; index += 1) {
    const base = wrapIndex(index - rot, count);
    for (let copy = -maxK; copy <= maxK; copy += 1) {
      const along = (base + copy * count) * step;
      if (Math.abs(along) > limit) continue;
      const bend = PHONE_BOW * (along / (width / 2)) ** 2;
      slots.push({
        key: `${index}:${copy}`,
        index,
        x: width / 2 + along - step / 2,
        y: height - stack - (PHONE_BOW - bend),
        icon,
        nameW,
      });
    }
  }
  return slots;
}

type Device = 'desktop' | 'car' | 'phone';

function readDevice(value: unknown): Device {
  return value === 'car' || value === 'phone' || value === 'desktop' ? value : 'desktop';
}

export default defineComponent({
  name: 'WaveLab',
  components: { WavePlasma },
  setup() {
    const route = useRoute();
    const router = useRouter();
    const device = ref<Device>(readDevice(route.query.device));
    const clip = ref(route.query.clip === '1');
    const current = ref(0);
    const rot = ref(0);
    const dragging = ref(false);
    const rail = ref<HTMLElement | null>(null);
    const box = ref({ w: 0, h: 0 });
    const side = computed(() => device.value !== 'phone');
    const slots = computed(() => (
      side.value
        ? arcSlots(STATIONS.length, rot.value, box.value.w, box.value.h, true)
        : phoneSlots(STATIONS.length, rot.value, box.value.w, box.value.h)
    ));

    function stepSize() {
      if (!side.value) return Math.max(1, box.value.w / 4);
      return arcMetrics(box.value.w, box.value.h, true).step;
    }

    const caption = computed(() => {
      const place = device.value === 'phone' ? 'станции снизу' : 'станции справа';
      const mode = clip.value ? 'клип' : 'аудио';
      const name = device.value === 'desktop' ? 'Десктоп' : device.value === 'car' ? 'Магнитола' : 'Телефон';
      return `${name} · ${mode} · ${place}`;
    });

    function measure() {
      const el = rail.value;
      if (!el) return;
      box.value = { w: el.clientWidth, h: el.clientHeight };
    }

    let observer: ResizeObserver | null = null;

    onMounted(() => {
      observer = new ResizeObserver(measure);
      if (rail.value) observer.observe(rail.value);
      measure();
    });
    onBeforeUnmount(() => {
      observer?.disconnect();
    });

    watch([device, clip], async () => {
      await nextTick();
      measure();
      const query: Record<string, string> = { device: device.value };
      if (clip.value) query.clip = '1';
      void router.replace({ query });
    });

    let drag: { id: number; point: number; rot: number; moved: boolean } | null = null;
    let skipClick = false;

    function onPointerDown(event: PointerEvent) {
      if (event.button !== 0) return;
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
      drag = {
        id: event.pointerId,
        point: side.value ? event.clientY : event.clientX,
        rot: rot.value,
        moved: false,
      };
      dragging.value = true;
    }

    function onPointerMove(event: PointerEvent) {
      if (!drag || drag.id !== event.pointerId) return;
      const point = side.value ? event.clientY : event.clientX;
      const delta = point - drag.point;
      if (Math.abs(delta) > 4) drag.moved = true;
      rot.value = drag.rot - delta / stepSize();
    }

    function onPointerUp(event: PointerEvent) {
      if (!drag || drag.id !== event.pointerId) return;
      skipClick = drag.moved;
      rot.value = Math.round(rot.value);
      drag = null;
      dragging.value = false;
    }

    function onWheel(event: WheelEvent) {
      const raw = event.deltaY || event.deltaX;
      if (!raw) return;
      const px = event.deltaMode === 1 ? raw * 16 : event.deltaMode === 2 ? raw * 400 : raw;
      rot.value += px / 320;
    }

    function onPick(index: number) {
      if (skipClick) {
        skipClick = false;
        return;
      }
      current.value = index;
      rot.value = index;
    }

    function styleFor(slot: ArcSlot): CSSProperties {
      const rowW = slot.icon + 8 + slot.nameW;
      const bend = slot.x - 10;
      const x = side.value ? box.value.w - rowW - 12 - (18 - bend) : slot.x;
      const y = slot.y;
      const mid = side.value
        ? Math.abs(slot.y + slot.icon / 2 - box.value.h / 2)
        : Math.abs(slot.x + box.value.w / 8 - box.value.w / 2);
      return {
        transform: `translate(${x}px, ${y}px)`,
        zIndex: 1000 - Math.round(mid),
        '--arc-icon': `${slot.icon}px`,
        '--arc-name': `${slot.nameW}px`,
      };
    }

    return {
      stations: STATIONS,
      clipFrame,
      device,
      clip,
      current,
      dragging,
      rail,
      side,
      slots,
      caption,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onWheel,
      onPick,
      styleFor,
    };
  },
});
