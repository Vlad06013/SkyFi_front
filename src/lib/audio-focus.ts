import { Capacitor, registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

interface AudioFocusNative {
  addListener(event: 'becomingNoisy', listener: () => void): Promise<PluginListenerHandle>;
}

const native = registerPlugin<AudioFocusNative>('AudioFocus');

/**
 * Отключение наушников (android, баг 73): нативный ресивер ловит
 * ACTION_AUDIO_BECOMING_NOISY (провод и Bluetooth — звук переехал на
 * динамик), WebView сам на паузу не ставит. В браузере — no-op.
 */
export function onAudioBecomingNoisy(run: () => void): void {
  if (!Capacitor.isNativePlatform()) return;
  void native.addListener('becomingNoisy', run).catch(() => undefined);
}
