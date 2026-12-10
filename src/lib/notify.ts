import type { Router } from 'vue-router';
import { revealQueue } from '@/lib/player-reveal';
import { usePlayerStore } from '@/stores/player';

/**
 * Соц-события на экране: тост шлют хендлеры, здесь только короткий сигнал.
 * Шторка — только FCM (каналы chat и friends). Локальные уведомления
 * из фона не ставим: они дублировали пуш.
 */

/** Куда вести тап по системному уведомлению. */
export type SocialTarget =
  | { to: 'friends' }
  | { to: 'friend'; userId: number }
  | { to: 'queue' }
  | { to: 'chat'; peerId: number };

/** На экране — сигнал поверх тоста. В фоне шторку не трогаем: её рисует пуш. */
export function notifySocial(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  playNotifySound();
}

function go(router: Router, path: string): void {
  if (router.currentRoute.value.fullPath === path) return;
  void router.push(path);
}

/** Тап по уведомлению: друзья, чат или очередь плеера. */
export function openSocialTarget(router: Router, target: SocialTarget): void {
  if (target.to === 'friends') {
    go(router, '/friends');
    return;
  }
  if (target.to === 'friend') {
    go(router, `/friends/${target.userId}`);
    return;
  }
  if (target.to === 'chat') {
    go(router, `/chats/${target.peerId}`);
    return;
  }
  revealQueue();
  if (!usePlayerStore().current) go(router, '/home');
}

let audioCtx: AudioContext | null = null;

/** Короткий двухтональный сигнал без ассета (WebAudio). Best-effort: до первого жеста контекст может быть заблокирован. */
function playNotifySound(): void {
  try {
    audioCtx ??= new AudioContext();
    if (audioCtx.state === 'suspended') void audioCtx.resume();
    const ctx = audioCtx;
    const start = ctx.currentTime;
    const tones: Array<[number, number]> = [
      [0, 880],
      [0.12, 1174.66],
    ];
    for (const [offset, frequency] of tones) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start + offset);
      gain.gain.exponentialRampToValueAtTime(0.2, start + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.35);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start + offset);
      osc.stop(start + offset + 0.4);
    }
  } catch {
    /* звук уведомления — не критично */
  }
}
