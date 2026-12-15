import type { Router } from 'vue-router';
import { revealQueue } from '@/lib/player-reveal';
import { usePlayerStore } from '@/player/runtime/store';

/**
 * Адаптер системных уведомлений (src/player/adapters): тап по пушу или
 * локальной нотификации, адресованный плееру. Разбор FCM-конверта и
 * соц-цели (чаты/друзья) остаются в lib/push.ts и lib/notify.ts.
 */

/**
 * Тап по уведомлению «добавил в очередь»: просим развёртку открыть слой
 * очереди; если играть нечего (развёртка без current не рисуется) —
 * уводим на главную, откуда можно начать воспроизведение. Повторный
 * переход на уже открытую главную не пушим.
 */
export function openPlayerQueueTarget(router: Router): void {
  revealQueue();
  if (!usePlayerStore().current && router.currentRoute.value.fullPath !== '/home') {
    void router.push('/home');
  }
}
