import { desktopApi } from '@/lib/desktop';

/** Открыть URL снаружи приложения. В APK навигация главного фрейма на
 *  чужой хост уходит в систему (Bridge.launchIntent → ACTION_VIEW):
 *  ссылку забирает браузер, WebView остаётся на месте. `window.open` для
 *  этого не подходит: onCreateWindow в WebView Capacitor не реализован,
 *  вызов молча ничего не делает. На десктопе (Electron) своя схема
 *  skyfi:// — внешние http(s) ссылки идут в системный браузер через мост,
 *  навигация окна запрещена (main.cjs will-navigate). */
export function openExternalUrl(url: string): void {
  const desktop = desktopApi();
  if (desktop) {
    void desktop.openExternal(url);
    return;
  }
  window.location.assign(url);
}
