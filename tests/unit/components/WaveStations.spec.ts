import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { ApiError } from '@/api/http';
import { fetchWaveStations, waveStationId, waveStationPending } from '@/api/wave';
import { arcMetrics, arcSlots, draggedRot, flickTiles, phoneSlots } from '@/components/WaveStations/WaveStations.ts';
import WaveStations from '@/components/WaveStations/WaveStations.vue';
import { useOnlineStore } from '@/stores/online';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import { useYandexStore } from '@/stores/yandex';
import type { WaveStation, WaveStationsPayload } from '@/types';

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return {
    ...actual,
    useRoute: () => ({ name: 'home' }),
    useRouter: () => ({ push: vi.fn() }),
  };
});

vi.mock('@/api/wave', async () => {
  const { ref } = await import('vue');
  return {
    fetchWaveStations: vi.fn(),
    isReshuffleStation: (id: string) => id === 'diversity:reshuffle' || id.endsWith(':reshuffle'),
    waveStationId: ref<string | null>(null),
    waveStationName: ref(''),
    waveStationPending: ref<string | null>(null),
    waveStationEpoch: ref(0),
  };
});

const fetchMock = vi.mocked(fetchWaveStations);

function tile(id: string, name: string): WaveStation {
  return {
    id,
    name,
    description: id === 'diversity:reshuffle' ? 'Другая подборка' : null,
    cover_url: `https://cdn.test/${id}.jpg`,
    background_color: '#123456',
  };
}

function catalog(): WaveStationsPayload {
  return {
    current_id: 'user:onyourwave',
    reshuffle: tile('diversity:reshuffle', 'Встряхнуть'),
    recommendations: [tile('user:onyourwave', 'Моя волна'), tile('user:hits', 'Хиты')],
    contexts: [
      tile('activity:workout', 'Тренируюсь'),
      tile('activity:dance', 'Танцую'),
      tile('activity:work', 'Работаю'),
    ],
  };
}

function mountStations() {
  const pinia = createPinia();
  setActivePinia(pinia);
  useOnlineStore().isOnline = true;
  const player = usePlayerStore();
  player.state = { ...player.state, play_source: 'wave' };
  const select = vi.spyOn(player, 'selectWaveStation').mockResolvedValue(true);
  const wrapper = mount(WaveStations, { global: { plugins: [pinia] } });
  return { wrapper, select };
}

describe('WaveStations', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(catalog());
    waveStationId.value = null;
    waveStationPending.value = null;
  });

  afterEach(() => {
    document.querySelector('.sky-body')?.remove();
    delete document.documentElement.dataset.layout;
    vi.restoreAllMocks();
  });

  it('показывает каждую рекомендацию, каждое занятие и встряхнуть', async () => {
    const { wrapper } = mountStations();
    await flushPromises();

    const names = wrapper.findAll('.wave-arc-name').map((node) => node.text());
    expect(names).toEqual(['Моя волна', 'Хиты', 'Встряхнуть', 'Тренируюсь', 'Танцую', 'Работаю']);
    expect(wrapper.findAll('.wave-arc-glyph')).toHaveLength(1);
    expect(wrapper.get('[aria-pressed="true"]').text()).toContain('Моя волна');
  });

  it('stations грузится один раз, когда онлайн и статус Яндекса приходят по очереди', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useOnlineStore().isOnline = null;
    const player = usePlayerStore();
    player.state = { ...player.state, play_source: 'wave' };
    mount(WaveStations, { global: { plugins: [pinia] } });
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalled();

    useOnlineStore().isOnline = true; // сокет поднялся — грузим
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    useYandexStore().connected = true; // статус Яндекса догнал — повторно не грузим
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('лента идёт 1:1 за пальцем, резкий свайп докручивает сильнее', () => {
    expect(draggedRot(0, 100, 100)).toBeCloseTo(-1);
    expect(Math.abs(draggedRot(0, 100, 100))).toBeLessThanOrEqual(1);
    expect(flickTiles(0)).toBe(0);
    expect(flickTiles(2.2 / 60)).toBe(6);
    expect(flickTiles(-2.2 / 60)).toBe(-6);
    expect(flickTiles(0.2 / 150)).toBeCloseTo(0.32);
  });

  function stepPxOf() {
    return arcMetrics(320, 800, true).step;
  }

  async function swipeSideWheel(release: 'up' | 'cancel', pauseMs: number) {
    document.documentElement.dataset.layout = 'car';
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
    Object.defineProperty(Element.prototype, 'setPointerCapture', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    let frame: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frame = cb;
      return 1;
    });
    const { wrapper } = mountStations();
    await flushPromises();
    const arc = wrapper.get('.wave-arc');
    const step = stepPxOf();
    const currentRot = () => {
      const slot = wrapper.vm.slots[0];
      return Number(slot.key) - (slot.y - 400 + slot.icon / 2) / step;
    };

    const startRot = currentRot();
    await arc.trigger('pointerdown', { pointerId: 1, button: 0, clientY: 400 });
    now = 1016;
    // 130px — не целое число плиток (шаг 70): посадка на плитку отрабатывает.
    await arc.trigger('pointermove', { pointerId: 1, clientY: 270 });
    // 1:1: сдвиг пальца на 130px двигает ленту ровно на 130px.
    expect((currentRot() - startRot) * step).toBeCloseTo(130, 1);

    now = 1020 + pauseMs;
    await arc.trigger(release === 'up' ? 'pointerup' : 'pointercancel', { pointerId: 1, clientY: 270 });
    now += 1000;
    frame?.(now);
    await wrapper.vm.$nextTick();
    const moved = (currentRot() - startRot) * step;
    wrapper.unmount();
    return moved;
  }

  it('резкий свайп по вертикальному колесу докручивает после отпускания', async () => {
    const moved = await swipeSideWheel('up', 0);
    // 130px драг + инерция минимум на две плитки сверх драга.
    expect(moved).toBeGreaterThan(130 + stepPxOf());
  });

  it('пауза перед отпусканием и pointercancel не дают лишнего докрута', async () => {
    const paused = await swipeSideWheel('up', 200);
    // Без инерции лента только досаживается до ближайшей целой плитки (2 шага от 130px).
    expect(paused).toBeCloseTo(stepPxOf() * 2, -1);
    const cancelled = await swipeSideWheel('cancel', 0);
    expect(cancelled).toBeCloseTo(stepPxOf() * 2, -1);
  });

  it('колесо почти прямое и строки не накладываются', () => {
    const vertical = arcSlots(8, 0, 320, 720, true);
    const seen = vertical.filter((slot) => slot.y > -slot.icon && slot.y < 720);
    const tops = seen.map((slot) => slot.y).sort((a, b) => a - b);
    for (let index = 1; index < tops.length; index += 1) {
      expect(tops[index] - tops[index - 1]).toBeGreaterThanOrEqual(seen[0].icon - 0.5);
    }
    const inside = vertical.filter((slot) => {
      const mid = slot.y + slot.icon / 2;
      return mid > 0 && mid < 720;
    });
    const center = inside.reduce((best, slot) => (
      Math.abs(slot.y + slot.icon / 2 - 360) < Math.abs(best.y + best.icon / 2 - 360) ? slot : best
    ));
    const maxBend = Math.max(...inside.map((slot) => slot.x - center.x));
    expect(maxBend).toBeLessThanOrEqual(18.5);

    const wideColumn = arcSlots(8, 0, 740, 700, true);
    const wideCenter = wideColumn.reduce((best, slot) => (
      Math.abs(slot.y + slot.icon / 2 - 350) < Math.abs(best.y + best.icon / 2 - 350) ? slot : best
    ));
    expect(Math.abs(wideCenter.y + wideCenter.icon / 2 - 350)).toBeLessThan(40);

    const horizontal = arcSlots(8, 0, 390, 176, false);
    const row = horizontal.filter((slot) => slot.x > -200 && slot.x < 500);
    const lefts = row.map((slot) => slot.x).sort((a, b) => a - b);
    for (let index = 1; index < lefts.length; index += 1) {
      expect(lefts[index] - lefts[index - 1]).toBeGreaterThanOrEqual(row[0].icon);
    }
  });

  it('на телефоне четыре плитки на ширину, подпись в метрике плитки', () => {
    const width = 390;
    const step = width / 4;
    const slots = phoneSlots(8, 0, width, 124);
    const zero = slots.find((slot) => slot.key === '0');
    const one = slots.find((slot) => slot.key === '1');
    expect(zero).toBeTruthy();
    expect(one).toBeTruthy();
    expect(one!.x - zero!.x).toBeCloseTo(step);
    expect(zero!.nameW).toBeLessThanOrEqual(step);
    const two = slots.find((slot) => slot.key === '2');
    expect(two!.x - one!.x).toBeCloseTo(step);
    expect(zero!.y + zero!.icon).toBeLessThan(124 - 16);
  });

  it('на низком альбомном экране иконка меньше и не уезжает вверх', () => {
    const tall = phoneSlots(8, 0, 800, 124).find((slot) => slot.key === '0');
    const short = phoneSlots(8, 0, 800, 72).find((slot) => slot.key === '0');
    expect(tall).toBeTruthy();
    expect(short).toBeTruthy();
    expect(short!.icon).toBeLessThan(tall!.icon);
    expect(short!.y).toBeGreaterThanOrEqual(0);
  });

  it('сдвиг не переносит видимую плитку на другой край', () => {
    const step = arcMetrics(320, 800, true).step;
    const before = arcSlots(6, -3, 320, 800, true);
    const after = arcSlots(6, -3.2, 320, 800, true);
    let paired = 0;
    for (const slot of before) {
      const next = after.find((item) => item.key === slot.key);
      if (!next) continue;
      paired += 1;
      expect(next.y - slot.y).toBeCloseTo(0.2 * step, 5);
    }
    expect(paired).toBeGreaterThan(3);
  });

  it('подсветка станции снимается, когда играет не волна', async () => {
    const { wrapper } = mountStations();
    const player = usePlayerStore();
    await flushPromises();
    expect(wrapper.get('[aria-pressed="true"]').text()).toContain('Моя волна');

    player.state = { ...player.state, play_source: 'favorites' };
    await nextTick();
    expect(wrapper.find('[aria-pressed="true"]').exists()).toBe(false);

    player.state = { ...player.state, play_source: 'wave' };
    await nextTick();
    expect(wrapper.get('[aria-pressed="true"]').text()).toContain('Моя волна');
  });

  it('пока станция переключается, над её обложкой крутится спиннер', async () => {
    const { wrapper, select } = mountStations();
    let resolveSelect!: (ok: boolean) => void;
    select.mockImplementation(() => new Promise((ok) => { resolveSelect = ok; }));
    await flushPromises();

    const hits = wrapper.findAll('.wave-arc-item').find((button) => button.text().includes('Хиты'))!;
    await hits.trigger('click');

    expect(hits.find('.wave-arc-pending').exists()).toBe(true);
    expect(hits.find('.wave-arc-pending .clip-spinner').exists()).toBe(true);

    resolveSelect(true);
    await flushPromises();
    expect(hits.find('.wave-arc-pending').exists()).toBe(false);
  });

  it('тап включает станцию и возвращает экран к плееру', async () => {
    const { wrapper, select } = mountStations();
    await flushPromises();

    await wrapper.findAll('.wave-arc-item').find((button) => button.text().includes('Тренируюсь'))!.trigger('click');
    await flushPromises();

    expect(select).toHaveBeenCalledWith('activity:workout');
    expect(waveStationId.value).toBe('activity:workout');
    expect(wrapper.get('[aria-pressed="true"]').text()).toContain('Тренируюсь');
  });

  it('тап по следующей станции во время загрузки переключает сразу', async () => {
    const { wrapper, select } = mountStations();
    let resolveFirst!: (ok: boolean) => void;
    let resolveSecond!: (ok: boolean) => void;
    select
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveSecond = resolve; }));
    await flushPromises();

    const reshuffle = wrapper.findAll('.wave-arc-item').find((button) => button.text().includes('Встряхнуть'))!;
    const workout = wrapper.findAll('.wave-arc-item').find((button) => button.text().includes('Тренируюсь'))!;

    await reshuffle.trigger('click');
    expect(select).toHaveBeenCalledWith('diversity:reshuffle');
    expect(waveStationPending.value).toBe('diversity:reshuffle');

    // Первый выбор ещё летит — второй тап не ждёт его и переключает сразу
    await workout.trigger('click');
    expect(select).toHaveBeenCalledTimes(2);
    expect(select).toHaveBeenLastCalledWith('activity:workout');
    expect(waveStationPending.value).toBe('activity:workout');

    // Устаревший отказ не снимает чужой спиннер и не откатывает выбор
    resolveFirst(false);
    await flushPromises();
    expect(waveStationPending.value).toBe('activity:workout');
    expect(waveStationId.value).toBe('activity:workout');

    resolveSecond(true);
    await flushPromises();
    expect(waveStationPending.value).toBeNull();
    expect(waveStationId.value).toBe('activity:workout');
  });

  it('неудачная смена возвращает подсветку и не скроллит', async () => {
    const { wrapper, select } = mountStations();
    select.mockResolvedValue(false);
    await flushPromises();

    await wrapper.findAll('.wave-arc-item').find((button) => button.text().includes('Танцую'))!.trigger('click');
    await flushPromises();

    expect(waveStationId.value).toBeNull();
    expect(wrapper.get('[aria-pressed="true"]').text()).toContain('Моя волна');
  });

  it('422 прячет плитки и не тостит', async () => {
    fetchMock.mockRejectedValue(new ApiError(422, 'validation', 'Подключите Яндекс'));
    const { wrapper } = mountStations();
    await flushPromises();

    expect(wrapper.find('.wave-arc').isVisible()).toBe(false);
    expect(useToastStore().toast).toBeNull();
  });

  it('офлайн и отключённый Яндекс каталог не запрашивают', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useOnlineStore().isOnline = false;
    const offline = mount(WaveStations, { global: { plugins: [pinia] } });
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(offline.find('.wave-arc').isVisible()).toBe(false);
    offline.unmount();

    fetchMock.mockClear();
    const again = createPinia();
    setActivePinia(again);
    useOnlineStore().isOnline = true;
    useYandexStore().connected = false;
    const hidden = mount(WaveStations, { global: { plugins: [again] } });
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(hidden.find('.wave-arc').isVisible()).toBe(false);
  });
});
