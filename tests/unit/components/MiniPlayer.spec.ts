import { nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, expect, it, vi } from 'vitest';
import { fetchEntityDetails } from '@/api/details';
import MiniPlayer from '@/components/MiniPlayer/MiniPlayer.vue';
import { usePlayerStore } from '@/player/runtime/store';
import { useToastStore } from '@/stores/toast';
import type { QueueItem, TrackSnapshot } from '@/types';

const routerPush = vi.fn().mockResolvedValue(undefined);

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return {
    ...actual,
    useRoute: () => ({ name: 'library', path: '/library' }),
    useRouter: () => ({ push: routerPush }),
  };
});

vi.mock('@/api/details', () => ({
  fetchEntityDetails: vi.fn(),
}));

function track(sourceId: string): TrackSnapshot {
  return {
    type: 'track',
    source_type: 'yandex_music',
    source_id: sourceId,
    title: sourceId,
    artists: [{ name: 'a' }],
    duration_ms: 180000,
    cover_url: null,
    album: null,
    stream_url: null,
  };
}

function installScroll(el: HTMLElement, width: number) {
  let left = 0;
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => width });
  Object.defineProperty(el, 'scrollLeft', {
    configurable: true,
    get: () => left,
    set: (value: number) => {
      left = value;
    },
  });
  return () => left;
}

async function frames(count: number) {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  }
}

describe('components/MiniPlayer — обложка', () => {
  it('без обложки пишет название трека и не рисует картинку', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: { ...track('t1'), title: 'Кукушка' },
      is_playing: false,
    };

    const wrapper = mount(MiniPlayer, { global: { plugins: [pinia] } });
    await nextTick();

    const playing = wrapper.findAll('.mp-pane')[1];
    expect(playing?.find('img').exists()).toBe(false);
    expect(playing?.find('.cover-fallback svg').exists()).toBe(true);
    expect(playing?.get('.cover-fallback').text()).toBe('');
  });

  it('есть обложка — картинка, без подписи на подложке', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: { ...track('t1'), title: 'Кукушка', cover_url: 'https://cdn.example/c.jpg' },
      is_playing: false,
    };

    const wrapper = mount(MiniPlayer, { global: { plugins: [pinia] } });
    await nextTick();

    const playing = wrapper.findAll('.mp-pane')[1];
    expect(playing?.get('img').attributes('src')).toBe('https://cdn.example/c.jpg');
    expect(playing?.find('.cover-fallback').exists()).toBe(false);
  });

  it('битая ссылка обложки сменяется названием', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: { ...track('t1'), title: 'Кукушка', cover_url: 'https://cdn.example/missing.jpg' },
      is_playing: false,
    };

    const wrapper = mount(MiniPlayer, { global: { plugins: [pinia] } });
    await nextTick();

    const playing = wrapper.findAll('.mp-pane')[1];
    await playing?.get('img').trigger('error');
    await nextTick();

    expect(playing?.find('img').exists()).toBe(false);
    expect(playing?.find('.cover-fallback svg').exists()).toBe(true);
    expect(playing?.get('.cover-fallback').text()).toBe('');
  });
});

describe('components/MiniPlayer — кнопка play', () => {
  it('видимый дубль текущего трека показывает паузу и тоглит', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track('t1'), is_playing: true };

    const wrapper = mount(MiniPlayer, { global: { plugins: [pinia] } });
    await nextTick();

    const buttons = wrapper.findAll('.fab');
    expect(buttons[0]?.attributes('aria-label')).toBe('пауза');

    await buttons[0]?.trigger('click');
    await nextTick();

    expect(player.state.is_playing).toBe(false);
    expect(buttons[0]?.attributes('aria-label')).toBe('играть');
  });

  it('после раскладки вьюпорт стоит на текущем слайде', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track('t1'), is_playing: false };

    const wrapper = mount(MiniPlayer, {
      global: { plugins: [pinia] },
      attachTo: document.body,
    });
    const el = wrapper.get('.mp-track').element as HTMLElement;
    const scrollLeft = installScroll(el, 320);

    await nextTick();
    await frames(2);

    expect(scrollLeft()).toBe(340);
    wrapper.unmount();
  });
});

describe('components/MiniPlayer — свайпы (баг 15)', () => {
  function pointer(type: string, x: number): Event {
    const event = new Event(type, { cancelable: true });
    Object.defineProperties(event, {
      clientX: { value: x },
      pointerId: { value: 1 },
      pointerType: { value: 'touch' },
      button: { value: 0 },
    });
    return event;
  }

  function queueItem(id: number, snapshot: TrackSnapshot): QueueItem {
    return { id, player_state_id: 1, added_by_user_id: null, position: id, status: 'pending', snapshot };
  }

  function setup() {
    const pinia = createPinia();
    setActivePinia(pinia);
    const player = usePlayerStore();
    player.state = { ...player.state, current_snapshot: track('t1'), is_playing: true };
    // Очередь даёт previewNext/previewPrevious без сети.
    player.queue = [queueItem(1, track('t2')), queueItem(2, track('t3'))];
    const skipNext = vi.spyOn(player, 'skipNext').mockImplementation(() => undefined);
    const wrapper = mount(MiniPlayer, { global: { plugins: [pinia] }, attachTo: document.body });
    const el = wrapper.get('.mp-track').element as HTMLElement;
    const scrollLeft = installScroll(el, 320);
    // jsdom не знает pointer capture и element.scrollTo — заглушки.
    Object.assign(el, {
      setPointerCapture: () => undefined,
      releasePointerCapture: () => undefined,
      hasPointerCapture: () => false,
      scrollTo: (opts: { left?: number }) => {
        if (opts.left != null) el.scrollLeft = opts.left;
      },
    });
    // Докрутка до края идёт на rAF — кадры гоняем вручную.
    let frame: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frame = cb;
      return 1;
    });
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const pump = (ms: number) => {
      now += ms;
      frame?.(now);
    };
    return { player, wrapper, el, scrollLeft, skipNext, pump };
  }

  function swipe(el: HTMLElement, from: number, to: number) {
    el.dispatchEvent(pointer('pointerdown', from));
    window.dispatchEvent(pointer('pointermove', to));
    window.dispatchEvent(pointer('pointerup', to));
  }

  it('свайп влево докатывает ленту до края и коммитит на месте, без дебаунса', async () => {
    const { wrapper, el, scrollLeft, skipNext, pump } = setup();
    await nextTick();

    swipe(el, 300, 180);
    // Коммит — в конце докрутки, а не мгновенно посреди драга.
    expect(skipNext).not.toHaveBeenCalled();

    pump(200);
    expect(skipNext).toHaveBeenCalledTimes(1);
    // Докрутилась до края (2 * 340) и пересела на центр незаметно.
    expect(scrollLeft()).toBe(340);
    wrapper.unmount();
  });

  it('быстрые свайпы подряд коммитят каждый, а не схлопываются в один', async () => {
    const { wrapper, el, skipNext, pump } = setup();
    await nextTick();

    swipe(el, 300, 180);
    swipe(el, 300, 180);
    swipe(el, 300, 180);
    pump(200);

    expect(skipNext).toHaveBeenCalledTimes(3);
    wrapper.unmount();
  });

  it('короткий сдвиг — не свайп: лента возвращается в центр без переключения', async () => {
    const { wrapper, el, scrollLeft, skipNext } = setup();
    await nextTick();

    // 80px на панели 320px — меньше порога (макс 96px): переключать не надо.
    swipe(el, 300, 220);

    expect(skipNext).not.toHaveBeenCalled();
    expect(scrollLeft()).toBe(340);
    wrapper.unmount();
  });

  it('свайп, начатый по .track-meta мимо кнопок, переключает трек', async () => {
    const { wrapper, skipNext, pump } = setup();
    await nextTick();

    // Жест начинается по пустому месту .track-meta — не по кнопке .mp-link.
    const meta = wrapper.get('.mp-pane:nth-child(2) .track-meta').element as HTMLElement;
    const bubbled = (type: string, x: number): Event => {
      const event = pointer(type, x);
      event.initEvent(type, true, true);
      return event;
    };
    meta.dispatchEvent(bubbled('pointerdown', 220));
    window.dispatchEvent(bubbled('pointermove', 90));
    window.dispatchEvent(bubbled('pointerup', 90));
    pump(200);

    expect(skipNext).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('свайп, начатый по названию, переключает трек и глушит хвостовой click', async () => {
    routerPush.mockClear();
    const { wrapper, skipNext, pump } = setup();
    await nextTick();

    // Длинное название перекрывает бар — жест начинается по .mp-link.
    const link = wrapper.get('.mp-pane:nth-child(2) .track-title.mp-link').element as HTMLElement;
    const bubbled = (type: string, x: number): Event => {
      const event = pointer(type, x);
      event.initEvent(type, true, true);
      return event;
    };
    link.dispatchEvent(bubbled('pointerdown', 220));
    window.dispatchEvent(bubbled('pointermove', 90));
    window.dispatchEvent(bubbled('pointerup', 90));
    pump(200);

    expect(skipNext).toHaveBeenCalledTimes(1);
    // Хвостовой click того же жеста — не переход на альбом.
    link.dispatchEvent(bubbled('click', 90));
    expect(routerPush).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});

describe('components/MiniPlayer — ссылка на исполнителя', () => {
  it('клик по исполнителю ведёт на деталку и не разворачивает плеер', async () => {
    routerPush.mockClear();
    vi.mocked(fetchEntityDetails).mockReset();
    vi.mocked(fetchEntityDetails).mockResolvedValue({
      entity: { type: 'artist', source_type: 'yandex_music', source_id: 'a1', title: 'A', artists: [], cover_url: null },
      tracks: { items: [], total: 0, has_more: false },
      albums: { items: [], total: 0, has_more: false },
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: { ...track('t1'), artists: [{ name: 'Кино', source_id: 'a1' }] },
      is_playing: false,
    };
    const openExpanded = vi.spyOn(player, 'openExpanded');
    const wrapper = mount(MiniPlayer, { global: { plugins: [pinia] } });
    await nextTick();

    const link = wrapper.get('.mp-pane:nth-child(2) .track-artist.mp-link');
    expect(link.text()).toBe('Кино');
    await link.trigger('click');
    await vi.waitFor(() => expect(routerPush).toHaveBeenCalledWith({ path: '/artist/yandex_music/a1' }));
    expect(openExpanded).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('клик по названию трека ведёт на альбом с выделенным треком и не разворачивает плеер', async () => {
    routerPush.mockClear();
    vi.mocked(fetchEntityDetails).mockReset();
    vi.mocked(fetchEntityDetails).mockResolvedValue({
      entity: { type: 'album', source_type: 'yandex_music', source_id: 'al1', title: 'A', artists: [], cover_url: null, year: null, track_count: 1 },
      tracks: { items: [], total: 0, has_more: false },
      albums: { items: [], total: 0, has_more: false },
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: { ...track('t1'), album: { title: 'Альбом', source_id: 'al1' } },
      is_playing: false,
    };
    const openExpanded = vi.spyOn(player, 'openExpanded');
    const wrapper = mount(MiniPlayer, { global: { plugins: [pinia] } });
    await nextTick();

    await wrapper.get('.mp-pane:nth-child(2) .track-title.mp-link').trigger('click');
    await vi.waitFor(() =>
      expect(routerPush).toHaveBeenCalledWith({
        path: '/album/yandex_music/al1',
        query: { track: 't1' },
      }),
    );
    expect(openExpanded).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('тап по названию (pointerdown/up без движения) по-прежнему ведёт на деталку', async () => {
    routerPush.mockClear();
    vi.mocked(fetchEntityDetails).mockReset();
    vi.mocked(fetchEntityDetails).mockResolvedValue({
      entity: { type: 'artist', source_type: 'yandex_music', source_id: 'a1', title: 'A', artists: [], cover_url: null },
      tracks: { items: [], total: 0, has_more: false },
      albums: { items: [], total: 0, has_more: false },
    });
    const pinia = createPinia();
    setActivePinia(pinia);
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: { ...track('t1'), artists: [{ name: 'Кино', source_id: 'a1' }] },
      is_playing: false,
    };
    const wrapper = mount(MiniPlayer, { global: { plugins: [pinia] } });
    await nextTick();

    const link = wrapper.get('.mp-pane:nth-child(2) .track-artist.mp-link').element as HTMLElement;
    const bubbled = (type: string, x: number): Event => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        clientX: { value: x },
        pointerId: { value: 1 },
        pointerType: { value: 'touch' },
        button: { value: 0 },
      });
      return event;
    };
    link.dispatchEvent(bubbled('pointerdown', 220));
    window.dispatchEvent(bubbled('pointerup', 220));
    link.dispatchEvent(bubbled('click', 220));

    await vi.waitFor(() => expect(routerPush).toHaveBeenCalledWith({ path: '/artist/yandex_music/a1' }));
    wrapper.unmount();
  });

  it('без id артиста показывает «Исполнитель не найден» и остаётся на месте', async () => {
    routerPush.mockClear();
    vi.mocked(fetchEntityDetails).mockReset();
    const pinia = createPinia();
    setActivePinia(pinia);
    const player = usePlayerStore();
    player.state = {
      ...player.state,
      current_snapshot: { ...track('t1'), source_type: 'upload', artists: [{ name: 'Свой трек' }] },
      is_playing: false,
    };
    const wrapper = mount(MiniPlayer, { global: { plugins: [pinia] } });
    await nextTick();

    await wrapper.get('.track-artist.mp-link').trigger('click');
    expect(fetchEntityDetails).not.toHaveBeenCalled();
    expect(routerPush).not.toHaveBeenCalled();
    expect(useToastStore().toast?.title).toBe('Исполнитель не найден');
    wrapper.unmount();
  });
});

