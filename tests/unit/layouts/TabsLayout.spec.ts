import { describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createPinia } from 'pinia';
import TabsLayout from '@/layouts/TabsLayout/TabsLayout.vue';
import { useAppUpdateStore } from '@/stores/app-update';

const Page = defineComponent({
  props: { label: { type: String, required: true } },
  template: '<div class="page">{{ label }}</div>',
});

function installScroll(el: HTMLElement) {
  let top = 0;
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = value;
    },
  });
}

async function mountLayout() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: '/',
        component: TabsLayout,
        children: [
          { path: 'home', component: Page, props: { label: 'home' } },
          { path: 'library', component: Page, props: { label: 'library' } },
        ],
      },
    ],
  });
  const wrapper = mount(
    defineComponent({ template: '<router-view />' }),
    {
      global: {
        plugins: [router, createPinia()],
        stubs: { MiniPlayer: true, TabBar: true, NowPlaying: true },
      },
    },
  );
  await router.push('/library');
  await router.isReady();
  await flushPromises();
  const body = wrapper.get('.sky-body').element as HTMLElement;
  installScroll(body);
  return { wrapper, router, body };
}

describe('layouts/TabsLayout — прокрутка вкладок', () => {
  it('сдвиг «Моего» не уносит главную и возвращается при возврате', async () => {
    const { router, body } = await mountLayout();

    body.scrollTop = 480;
    await router.push('/home');
    await flushPromises();
    expect(body.scrollTop).toBe(0);

    await router.push('/library');
    await flushPromises();
    expect(body.scrollTop).toBe(480);
  });

  it('свайп по колесу станций справа не тянет обновление, левее колеса — тянет', async () => {
    const { wrapper, router, body } = await mountLayout();
    await router.push('/home');
    await flushPromises();
    const check = vi.spyOn(useAppUpdateStore(), 'check').mockResolvedValue(undefined);
    const arc = document.createElement('div');
    arc.className = 'wave-arc';
    const tile = document.createElement('button');
    tile.className = 'wave-arc-item';
    arc.appendChild(tile);
    body.appendChild(arc);

    const touch = (type: string, target: EventTarget, y: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'touches', { value: [{ clientX: 900, clientY: y }] });
      target.dispatchEvent(event);
    };

    touch('touchstart', tile, 100);
    touch('touchmove', body, 260);
    touch('touchend', body, 260);
    expect(wrapper.get('.pull-refresh').attributes('style')).toContain('height: 0px');
    expect(check).not.toHaveBeenCalled();

    const page = body.querySelector('.page')!;
    touch('touchstart', page, 100);
    touch('touchmove', body, 260);
    await flushPromises();
    expect(wrapper.get('.pull-refresh').attributes('style')).toContain('height: 80px');
    touch('touchend', body, 260);
    expect(check).toHaveBeenCalledTimes(1);
  });
});
