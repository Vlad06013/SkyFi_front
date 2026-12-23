// Конфиг electron-builder. Канал и платформа — из env сборки, которые
// передаёт scripts/release-desktop.sh бэка (api.md §19): SKYFI_BUILD_CHANNEL
// (prod/dev) разводит имя/applicationId, чтобы dev и prod ставились рядом
// и не перезаписывали друг друга; APP_UPDATE_PLATFORM (ubuntu/windows[-dev])
// — канал обновлений, он же зашивается в dist/build-info.json через vite.
//
//   SKYFI_BUILD_CHANNEL=prod APP_UPDATE_PLATFORM=ubuntu npm run desktop:build
//   SKYFI_BUILD_CHANNEL=dev  APP_UPDATE_PLATFORM=windows-dev npm run desktop:build

const channel = process.env.SKYFI_BUILD_CHANNEL ?? 'dev';
const platform = process.env.APP_UPDATE_PLATFORM ?? 'ubuntu-dev';
const isDev = channel !== 'prod';

/** @type {import('electron-builder').Configuration} */
const config = {
  appId: isDev ? 'com.skyfi.desktop.dev' : 'com.skyfi.desktop',
  productName: isDev ? 'SkyFi Dev' : 'SkyFi',
  directories: {
    output: `release-desktop/${platform}`,
  },
  files: ['dist/**', 'desktop/**', 'package.json'],
  linux: {
    target: ['deb'],
    category: 'AudioVideo',
    icon: 'desktop/icons',
    executableName: isDev ? 'skyfi-desktop-dev' : 'skyfi-desktop',
    maintainer: 'Vlad06013 <vlaprokudi06013@gmail.com>',
    artifactName: `\${productName}-\${version}-ubuntu-\${arch}.\${ext}`,
    desktop: {
      entry: {
        Name: isDev ? 'SkyFi Dev' : 'SkyFi',
        Icon: isDev ? 'skyfi-desktop-dev' : 'skyfi-desktop',
        StartupWMClass: isDev ? 'skyfi-desktop-dev' : 'skyfi-desktop',
      },
    },
  },
  deb: {
    packageName: isDev ? 'skyfi-desktop-dev' : 'skyfi-desktop',
  },
  win: {
    target: ['nsis'],
    artifactName: `\${productName}-\${version}-windows-\${arch}-setup.\${ext}`,
  },
};

module.exports = config;
