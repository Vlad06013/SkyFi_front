/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL: string;
  readonly VITE_REVERB_APP_KEY: string;
  readonly VITE_REVERB_HOST?: string;
  readonly VITE_REVERB_PORT?: string;
  readonly VITE_REVERB_SCHEME?: string;
  readonly VITE_REVERB_PROXY?: string;
  /** Канал обновлений десктопной сборки (ubuntu/windows[-dev]), api.md §19. */
  readonly APP_UPDATE_PLATFORM?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
