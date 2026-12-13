import { defineConfig } from 'cypress';

export default defineConfig({
  e2e: {
    supportFile: 'tests/e2e/support/e2e.{js,jsx,ts,tsx}',
    specPattern: 'tests/e2e/specs/**/*.cy.{js,jsx,ts,tsx}',
    videosFolder: 'tests/e2e/videos',
    screenshotsFolder: 'tests/e2e/screenshots',
    // Dev-сервер vite поднят на https (vite.config.ts, mkcert): http-порт
    // не слушается. Самоподписанный сертификат — chromeWebSecurity off.
    baseUrl: 'https://localhost:5173',
    chromeWebSecurity: false,
    setupNodeEvents(on, config) {
      // Плеерные спеки стартуют воспроизведение программно (без жеста):
      // без флага Chromium отклоняет play() с NotAllowedError.
      on('before:browser:launch', (browser, launchOptions) => {
        if (browser.family === 'chromium') {
          launchOptions.args.push('--autoplay-policy=no-user-gesture-required');
        }
        return launchOptions;
      });
      return config;
    },
  },
});
