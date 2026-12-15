/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL: string;
  readonly VITE_API_URL_LOCAL?: string;
  /** `true` — всегда домашняя пара, без сверки внешнего IP. */
  readonly VITE_IS_LOCAL_FORCE?: string;
  readonly VITE_REVERB_APP_KEY: string;
  readonly VITE_REVERB_HOST?: string;
  readonly VITE_REVERB_HOST_LOCAL?: string;
  readonly VITE_REVERB_PORT?: string;
  readonly VITE_REVERB_PORT_LOCAL?: string;
  readonly VITE_REVERB_SCHEME?: string;
  readonly VITE_REVERB_PROXY?: string;
  /** Канал обновлений десктопной сборки (ubuntu/windows[-dev]), api.md §19. */
  readonly APP_UPDATE_PLATFORM?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
