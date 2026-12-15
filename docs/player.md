# Плеер: целевая архитектура

Рабочий документ фронта, декабрь 2026. Фиксируем слои, файлы и правила
рефактора плеера. Обновляется по ходу работы; решения по шагам —
в `optimizations.md`, баги — в `bugs.md`.

Текущее состояние до рефактора:

- `src/stores/player.ts` — 2459 строк, стор «на всё» (серверное
  зеркало, контексты, очередь, часы позиции, клипы, волна, офлайн).
- `src/composables/useAudioPlayback.ts` — 685 строк, аудио-движок.
- `src/composables/useVideoPlayback.ts` — 1222 строки, видео/клипы.
- `src/lib/hls-engine.ts` — 465 строк, HLS.

## Принципы (договорённости)

1. **Локально сначала.** Команда исполняется немедленно: драйвер
   грузит источник и играет. Синхронизация с сервером — фоновый
   наблюдатель, она никогда не блокирует звук. Офлайн-решения берутся
   только из локальных данных (скачанное + кеш окна волны).
2. **Ядро чистое.** Без DOM, сети, Pinia. Вход — команды, выход —
   события и приказы драйверу.
3. **Все входы — адаптеры.** Тап, медиаклавиша, сокет пульта, пуш,
   TV-пульт: каждый знает только свой транспорт и нормализуется
   в команду ядру. Плееру пофиг, кто прислал команду.
4. **FSM вместо супа флагов.** Одно состояние автомата вместо
   комбинации `engineLoading` / `streamWarming` / `playbackStalled` /
   `audioPlaying` / `clipStatus`.
5. **Один примитив гонок.** «Поколение запроса» вместо шести
   самодельных токенов (`playToken`, `loadAbort`, `contextToken`,
   `stationAbort`, `playAttempt`, `frameToken`).
6. **Output — тестируемый выход.** Единая точка «что реально
   звучит» + WebAudio-analyser. На нём строятся тесты «до звука»
   и будущий эквалайзер.
7. **Комментарий над каждой функцией.** В новом коде плеера у
   каждой функции — doc-комментарий: что делает, контракт, краевые
   случаи. Стиль — как в существующем репозитории.

### SRP: одна причина для изменений у каждого модуля

| Модуль | Меняется, когда… |
|---|---|
| `core/` | меняются правила воспроизведения (переходы, shuffle, repeat, очередь) |
| `runtime/server-sync.ts` | меняется серверный контракт (api.md) |
| `runtime/source-resolver.ts` | меняется способ добычи источника (api/кеши/файлы) |
| `drivers/` | меняется платформа (WebView, браузеры, HLS) |
| `adapters/` | меняется транспорт входа (новый пульт, новый вид пуша) |
| `runtime/store.ts` | почти никогда: только делегирование |

Точки риска (следим, чтобы не выросли): `store.ts` — не превращать
в новый god object, логику не писать; `server-sync.ts` — если
потянет в себя устройства целиком, выделяем `device-session`.
Клипы дробим сразу — см. `runtime/clips/` ниже.

## Слои (директории)

| Слой | Зона ответственности | Не знает о |
|---|---|---|
| `core/` | Решения: что играть, переходы, контексты, очередь, FSM | DOM, сети, Pinia, сервере, кешах |
| `runtime/` | Приложение вокруг ядра: фасад для UI, серверное зеркало, офлайн-сессия, часы позиции, клипы, волна, префсы, резолвер источников | платформенных костылях элементов |
| `drivers/` | Вывод: аудио/видео-элементы, HLS, буферизация, output | что играть и почему |
| `adapters/` | Входы: нормализация транспорта в команды ядра | доменной логике |

Граница потока: адаптер → команда → core → приказ драйверу →
событие → core → состояние фасада → UI. `server-sync` состояние
только наблюдает и догоняет сервер.

## Файлы

```
src/player/
  index.ts                  — композиционный корень: createPlayer(deps),
                              initPlayer(). Заменяет блок main.ts:101-108
                              (bindServerPlayback + useAudioPlayback +
                              bindMediaKeys + bindMediaSession +
                              useVideoPlayback + useStreamPrefetch)
  core/                     — чистое ядро (без DOM/сети/Pinia)
    types.ts                — Command, PlayerEvent, PlayerState,
                              QueueState, ContextState
    transitions.ts          — resolveNext/resolvePrevious/restart,
                              shuffle-order (переезд playback-engine.ts
                              + офлайн-варианты из стора)
    context.ts              — материализация контекстов: favorites/
                              uploads/wave/search/playlist, пагинация
    queue.ts                — очередь: сортировка, pending, буфер
                              офлайн-добавок
    player.ts               — PlayerCore: FSM, applyCommand() →
                              состояние + события + приказы драйверу
    trace.ts                — трейс command → decision → event
                              (ассертится в тестах, в dev — консоль)
  runtime/                  — приложение вокруг ядра
    store.ts                — реактивный фасад для UI (usePlayerStore) +
                              серверная координация команд (/play,
                              pause/resume, repeat/shuffle/clips)
    source-resolver.ts      — источник звука снапшота: локальный файл →
                              кеш ссылок → get-url (единственное место,
                              знающее про downloads/api/online)
    server-sync.ts          — серверное зеркало: version-gate, слияние
                              по владению, resync/reconnect, нормализация
                              чужих команд ядру, активация устройств
    session.ts              — офлайн: расхождение с сервером, фолбэк
                              на скачанное
    clock.ts                — позиция: якорь, экстраполяция, тикер
                              репорта, seek с отложенным коммитом
    context.ts              — материализованный контекст по указателю
                              (play_source + context_ref) + пагинация
    queue.ts                — серверная очередь: CRUD, офлайн-добавки
                              с досылом, дочистка playing_now
    clips/                  — клип-режим
      state.ts              — реактивное состояние клипа, качество,
                              дорожки, инвалидация по смене трека
      resolve.ts            — резолв: /videos/resolve, статусы
                              idle→resolving→ready/unavailable, кеш
                              (clip-resolve-cache), инвалидация по bind/
                              смене трека
      selection.ts          — чистое решение «что играет»: чистое видео
                              или клип на треке (эффективный снапшот)
      quality.ts            — лестница качеств: streams/HLS-высоты →
                              пункты селекта, кламп, clipQuality/
                              clipHlsAuto
      tracks.ts             — аудиодорожки HLS: список, выбор, сброс
                              недоступной
    wave.ts                 — волна: окно, станции, фидбек
    prefetch.ts             — что греть заранее: соседние stream URL,
                              резолв клипов вперёд, политика hls-warm
    prefs.ts                — громкость/качество клипа + персист
    persist.ts              — гидратация/сохранение кеша плеера
  drivers/                  — вывод звука и видео
    types.ts                — PlaybackDriver: prepare/play/pause/seek/
                              dispose + onEvent
    elements.ts             — карантин платформенных костылей
                              <audio>/<video>: пересоздание элемента
                              (Android WebView), drain, монтирование
    output.ts               — факт звука: sounding-снапшот, analyser,
                              громкость; API тестов «до звука»
    audio/
      audio-driver.ts       — политика трека: получил source → играет;
                              автоплей-гейты
      audio-buffer.ts       — буфер: stall-вотч, офлайн-край,
                              ended vs обрыв
    video/
      video-driver.ts       — потоки/HLS-выбор, прогрессив, первый кадр
      video-buffer.ts       — буфер сегментов, процент, waiting
      hls-driver.ts         — переезд hls-engine.ts
  adapters/                 — входы (транспорт → команды)
    ui.ts                   — тапы по спискам (open-snapshot) + команды UI
                              вместо прямых вызовов API стора из компонентов
    media-keys.ts           — гарнитура/клавиатура
    media-session.ts        — локскрин/foreground service
    media-unlock.ts         — разблокировка автоплея по жесту
    realtime.ts             — сокеты плеера (обвязка над src/realtime)
    notifications.ts        — тап в пуш/локальную нотификацию
    tv-remote.ts            — TV-пульт
```

## Переезд существующего кода

### Правила переезда

- Переносим код, не пишем с нуля: каждая строка старых файлов —
  оплаченный багфикс (bugs.md).
- Старый файл удаляется в том же коммите, что и переезд: дубликатов
  и «помеченных на удаление» не держим. Архив — git история.
- Частичный переезд: вывезенный код удаляется из старого файла
  сразу; файл удаляется, когда пустеет.
- Коммит = законченный переезд одной ответственности + спека к ней.
- **Подключение — по мере готовности слоя, не big-bang в конце.**
  Новый модуль включается в тот же коммит, где старая логика
  удаляется: двух хозяев одной ответственности не бывает. Порядок
  включения: transitions (уже — стор их зовёт) → шаг 3–4 стор
  делегирует source-resolver/session/server-sync → шаг 5 стор
  исполняет эффекты ядра через PlaybackDriver (ядро становится
  координатором) → шаг 6 входы нормализуются в команды, стор —
  тонкий фасад. Ядро не включаем раньше выноса офлайн/серверных
  забот — иначе они вернутся в него обратно.

| Было | Стало |
|---|---|
| `lib/playback-engine.ts` | `core/transitions.ts` (старый удалён) |
| `lib/context-resolver.ts` | чистые части — `core/context.ts`, состояние/пагинация — `runtime/context.ts`; сетевые функции страниц остаются в `lib/context-resolver.ts` |
| `stores/player.ts` (2459 строк) | удалён: переходы — `core/*`, фасад и серверная координация — `runtime/store.ts` (~1550 строк) + `runtime/{queue,context,clips/state}.ts` |
| `composables/useAudioPlayback.ts` | `drivers/audio/*` + `runtime/source-resolver.ts` (старый удалён) |
| `composables/useVideoPlayback.ts` | `drivers/video/*` + `runtime/clips/*` (старый удалён) |
| `lib/hls-engine.ts` | `drivers/video/hls-driver.ts` (старый удалён) |
| `lib/media-session.ts`, `lib/media-keys.ts`, `lib/media-unlock.ts`, `lib/tv-remote.ts`, `lib/open-snapshot.ts` | `adapters/*` (старые удалены) |
| `lib/wave-feedback.ts` + waveApi-обвязка | `runtime/wave.ts` (старый удалён) |
| `lib/player-prefs.ts` | `runtime/prefs.ts` (старый удалён) |
| `lib/clip-resolve-cache.ts`, `lib/stream-url-cache.ts`, `lib/own-stream.ts` | остаются в `lib/` как общие кеши/хранилища (используются также main.ts, stores/auth.ts, страницами); политика — в `runtime/source-resolver.ts`, `runtime/clips/*`, `runtime/prefetch.ts` |
| `lib/library-cache.ts` (плеерная часть) | `runtime/persist.ts` (схема Dexie едина в `lib/library-cache.ts`) |
| `composables/useStreamPrefetch.ts` | `runtime/prefetch.ts` (старый удалён) |
| `lib/hls-warm.ts` | механизм warm-кеша — `drivers/video/hls-warm.ts`; политика «когда/что греть» — `runtime/prefetch.ts` (старый удалён) |
| `lib/scrub-preview.ts` | остаётся у UI (окошко превью под курсором, к плееру не относится) |
| `composables/useClipChoices.ts`, `useResolvedClip.ts` | UI-адаптеры над `runtime/clips/` |
| `lib/buffer-ranges.ts`, `lib/buffer-progress.ts` | остаются в `lib/` (чистые утилиты) |

## Не трогаем (только интерфейсы)

- `src/realtime/` — роутер и хендлеры сокетов;
- `stores/devices.ts`, `lib/device.ts` — устройства/presence;
- downloads-сервис: `stores/downloads.ts`, `lib/download-*.ts`,
  `lib/download-db.ts`;
- `api/*` — контракты с бэком.

## Тесты

Три слоя, новые, под плеер (существующие unit-тесты утилит
не трогаем):

```
test_audio/                 — 3 коротких mp3, в корне репо (vite dev
                            отдаёт файлы из корня; в production
                            не попадают)
tests/unit/player/          — слой 1: ядро без DOM
tests/e2e/specs/player/     — слой 2: реальный браузер «до звука»
```

1. **Слой 1 — ядро (vitest, без DOM).** Команды → решения → приказы
   драйверу; драйвер фейковый и записывает вызовы. Кейсы: shuffle,
   repeat, очередь, офлайн-фильтр, рестарт. Плюс слой 1.5: рантайм
   против фейкового драйвера (`createPlayer` с mock-зависимостями).
2. **Слой 2 — выход (cypress, реальный Chromium).** Снапшот с URL
   `/test-media/track-a.mp3` гоняем через настоящий `initPlayer()`,
   ассертим `output`: `currentTime` растёт И analyser не молчит.
   Ловит: «думает что играет», подмену треков (UI ≠ звук), кряканье
   переходов. Требует launch-флага
   `--autoplay-policy=no-user-gesture-required`.
3. **Регресс по `bugs.md`.** По мере переезда модуля его пункты
   становятся кейсами слоя 1.

Правило привязки: спека рядом с модулем, имя зеркалит файл
(`quality.ts` → `quality.spec.ts` в `tests/unit/player/`). Спека
проверяет контракт модуля, а не строки кода: у тривиальных
делегатов спеки нет или минимальны. Обрыв «рабочего звена» при
правке ловится на разной глубине: правишь `core` — падает спека
ядра; правишь рантайм — слой 1.5 (фейковый драйвер); правишь
драйвер — контрактный тест драйвера; весь путь «тап → звук»
держит cypress-спек.

Видео для тестов (онлайн; проверены 2026-12-13, CORS открыт,
годятся для cypress и ручных проверок; офлайн-видео нет —
не скачиваем):

- Прогрессив: `https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4`
  (на нём же зелёный `tests/e2e/specs/player/video-baseline.cy.ts`: реальный
  video-driver играет живой файл, ассерты — output.sounding/soundingKey,
  currentTime и videoWidth растут; видео офлайн не скачиваем, поэтому
  тестовые ролики — только онлайн; GET /favorites мокается полной формой
  со все пять секций — гидрация присваивает их как есть)
- HLS мультибитрейт (селект качества / ABR):
  `https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8`
- HLS мультивариантный:
  `https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8`

## Миграция (порядок шагов)

1. ✅ `core/` + тесты слоя 1 (2026-12-13): types, transitions
   (переезд `lib/playback-engine.ts` + офлайн-переходы из стора,
   старый файл удалён), queue, context, player (редьюсер команд),
   trace. Спеки: 69 кейсов в `tests/unit/player/core/`.
2. ✅ output-seam + cypress baseline (2026-12-13): `drivers/types.ts`
   (интерфейс PlaybackDriver + события), `drivers/output.ts` (чит-модель
   «что звучит» + WebAudio-зонд, dev-точка `__skyfiOutput`), вайринг в
   main.ts. `cypress.config.ts`: https baseUrl (vite поднят на https),
   `chromeWebSecurity: false` (mkcert), launch-флаг
   `--autoplay-policy=no-user-gesture-required`. Спека
   `tests/e2e/specs/player/baseline.cy.ts`: герметичный baseline —
   сессия сидится в localStorage под ключом `CapacitorStorage.skyfi.session`
   (префикс группы Capacitor), boot-запросы перехвачены catch-all'ом
   (иначе живой бэк отвечает 401 фейковому токену и сессия сносится),
   get-url мокается на `test_audio/1.mp3`. Зелёный эталон: реальный код
   плеера проигрывает реальный файл, output звучит (analyser rms > 0).
3. ✅ `runtime/source-resolver.ts` + `runtime/session.ts` (2026-12-13).
   Резолвер — единственное место, знающее про downloads/кеши/get-url/
   blob своего потока: useAudioPlayback получил готовую ссылку, его блок
   резолва вырезан. Сессия — флаги расхождения с сервером, фолбэк на
   скачанное, мост из стора (initPlayerSession).
   **Фикс:** кандидаты офлайн-фолбэка брались только из избранного
   (кеш вкладки мог быть пуст → «волна → офлайн → скачанное молчало») —
   теперь источник истины downloads store (`items`, поднят с бутом),
   избранное лишь задаёт порядок. Спеки: `tests/unit/player/runtime/`
   (24 кейса).
4. ✅ `runtime/server-sync.ts` (2026-12-13). Весь серверный контур
   стора (resync, applyServerState слияние, activateDevice, Command/
   Socket-ветки, version-gate) переехал за мост `ServerSyncBridge`;
   стор только делегирует. Спека
   `tests/unit/player/runtime/server-sync.spec.ts`.
   **Урок:** `initServerSync` обязан звать `resetServerSync()` — модульное
   состояние привязано к жизни стора, иначе reconnect-тесты стора падают
   от протухшего моста. В спеке держатель `world` не деструктурировать
   (`const { state } = world` даёт снимок; читать `world.state`).
   Юниты 823/823, vue-tsc и eslint чистые, cypress baseline зелёный.
5. ✅ `drivers/` по файлам (2026-12-14). Переезд без переписывания:
   `composables/useAudioPlayback.ts` (626 строк) распилен на
   `drivers/elements.ts` (синглтоны <audio>/<video>, пересоздание под
   WebView, парковка, монтирование; громкость — параметром, политики нет),
   `drivers/audio/audio-buffer.ts` (факты буфера: край файла, офлайн-дыра,
   stall-вотч) и `drivers/audio/audio-driver.ts` (политика трека:
   loadSnapshot, глушение хвоста, автоплей-гейты, вотчеры).
   `composables/useVideoPlayback.ts` (1222 строки) — на
   `drivers/video/video-buffer.ts` (clipBuffering/Percent, процент
   сегментов, чистые helpers), `drivers/video/video-driver.ts` (потоки,
   HLS-выбор, первый кадр, хосты, резолв — временно, шаг 6) и
   `drivers/video/hls-driver.ts` (переезд `lib/hls-engine.ts`, стёрт).
   Граница буфер/драйвер проведена по «факты параметризованы, решения у
   драйвера»: buffer-модули не тянут состояние драйвера (appliedKey,
   resumeAt — параметры). Старые composable и lib/hls-engine удалены в том
   же коммите; импорты переключены (main.ts, output.ts, NowPlaying,
   MiniPlayer, Home, спеки). Спеки переехали:
   `tests/unit/player/drivers/{audio-driver,video-driver,hls-driver}.spec.ts`.
   Резолв клипов и качество/дорожки из драйвера — следующим шагом 6
   (runtime/clips/), раньше адаптеров. Юниты 823/823, vue-tsc чисто.
   Known pre-existing: 2 eslint-ошибки в NowPlaying.ts (scrubPaint,
   paintScrub) — из HEAD, к переезду отношения не имеют (пофикшены шагом 6).
6. ✅ `runtime/clips/` (2026-12-14). Клип-логика выведена из video-driver
   и стора по файлам плана: `resolve.ts` — резолв «трек → видео» +
   вотчер `useClipResolve()` (main.ts зовёт после useVideoPlayback:
   порядок «резолв до потоков»), `selection.ts` — чистое «что играет»
   (clipPlaybackVideoFor/clipActiveFor/effectiveSnapshotFor), `quality.ts`
   — пункты селекта и клампы, `tracks.ts` — выбор/сброс аудиодорожки.
   Стор делегирует геттеры и мутаторы чистым функциям (источник правды
   по правилам — clips/, по форме стейта — стор). Драйвер отдал ~250 строк
   (resolveClip/applyClipResolve/вотчер): loadVideo/refreshStreams/
   scheduleTtlRefresh/maybeHintCookies — экспорты драйвера, шов
   clips → drivers односторонний (цикла нет). Спека чистых helpers:
   `tests/unit/player/runtime/clips.spec.ts`; video-driver.spec зовёт
   useClipResolve вместе с useVideoPlayback. Заодно: 2 pre-existing
   eslint-ошибки NowPlaying (scrubPaint/paintScrub), неиспользуемые
   SKIP_RESTART_AFTER/PlayerEffect в core/player.ts и лишние импорты
   source-resolver.spec. Юниты 831/831, vue-tsc и eslint чистые,
   cypress baseline зелёный. video-driver — 1029 строк, внутри только
   транспорт+поверхность; при желании дробим дальше (streams/surface) —
   вне текущего плана.
7. ✅ Ядро — координатор (2026-12-14, инкременты 7a–7e). Стор сегодня и есть
   боевой координатор (токены гонок, оптимизм, офлайн-фолбэки — оплаченный
   багфикс), поэтому переключение его команд на ядро идёт инкрементами, не
   big-bang. Инкремент 7a: реальный PlaybackDriver для аудио
   (`createAudioDriver` — load/play/pause/seek/stop тонкими методами над
   loadSnapshot/tryPlay; loadSnapshot поднят на уровень модуля; факты
   элемента (playing/paused/ended/stalled/error) эмитятся в приёмник
   setAudioDriverEvents) + диспетчер ядра (`runtime/dispatcher.ts`:
   зеркало CorePlaybackState со sync(), dispatch() → applyCommand →
   исполнение эффектов через PlaybackDriver, ended → track-ended наружу
   через onCommand). Вайринг в main.ts: диспетчер существует, факты
   аудио-элемента доходят до него; onCommand не регистрируется — поведение
   не менялось (переключение команд стора = 7b). Спеки:
   `tests/unit/player/runtime/dispatcher.spec.ts` (7 кейсов на чистом ядре
   с фейковым драйвером). Юниты 838/838, vue-tsc и eslint чистые, оба
   cypress baseline зелёные.
   Инкремент 7b: первые реальные команды через ядро. Видео — тоже
   PlaybackDriver (`createVideoDriver` в video-driver.ts; load/play/pause/
   seek/stop тонкими методами над loadVideo/tryPlay, факты не эмитятся —
   видео по-прежнему сам себе координатор), оба драйвера склеены в
   `combineDrivers` (drivers/types.ts: приказ уходит всем, каждый гейтит
   свой тип снапшота). Стор: `seek()` и `restartTrack()` вместо бампов
   `mediaSeek` зовут `dispatchPlayerCommand` (dispatcher.ts: держатель
   bindPlayerDispatcher + dispatchPlayerCommand, false — диспетчер не
   поднят); вотчеры дрейфа остались потреблять mediaSeek для серверных
   пушей. Вайринг в main.ts: dispatcher на combineDrivers(audio, video),
   bindPlayerDispatcher + DEV `window.__playerDispatcher`. E2E-бейзлайн
   дополнен seek-шагом: «стор → диспетчер → драйвер → элемент», реальный
   mp3, ассерты до звука (store=5, ядро=5, currentTime>4, rms>0.001).
   Спеки: `tests/unit/player/runtime/dispatcher-routing.spec.ts` (3 кейса:
   seek с клампом через драйвер, seek без диспетчера, restart через
   skipPrevious). Баги моков, пойманные seek-шагом (эхо ответов):
   `/play` и `/seek` обязаны отвечать `is_playing: true` и seek — ещё
   эхом `position_seconds`, иначе дефолтный playerState() замораживал
   элемент. Отдельный баг данных: `duration_ms` мока обязана совпадать
   с реальным файлом потока — seek за EOF клампится элементом в конец
   файла, трек эндится посреди теста; baseline переведён на 2.mp3 (~25 с),
   сторож — `tests/e2e/specs/player/test-audio-durations.cy.ts` (эталонные
   длительности по декодеру: 1.mp3=3.239, 2.mp3=25.025, 3.mp3=12.826).
   Юниты 841/841, vue-tsc и eslint чистые, все три cypress-спека плеера
   зелёные (baseline с seek, video-baseline, durations).
   Инкремент 7c: транспорт (pause/resume) через ядро. Стор — по-прежнему
   единственный решальщик (офлайн-ветки, серверный раундтрип, откаты), но
   приказ элементу идёт через ядро: `dispatchTransport(wantPlaying)`
   шлёт явные `pause`/`resume` (не toggle: стор — источник правды о
   намерении) в 6 точках: togglePlay (офлайн-флип, флип без canCommand),
   commitTransport (оптимистичный флип, офлайн-ветка, два отката по
   ошибке/пустому ответу). Ядро отражает намерение в wantPlaying и
   исполняет driver-play/driver-pause; вотчер is_playing драйвера пока
   живёт параллельно (снимается позже, когда ядро станет решальщиком).
   E2E-baseline дополнен паузой/возобновлением: is_playing/audioPlaying/
   wantPlaying вниз, позиция замерла (700 мс), resume → всё вверх, звук
   продолжается (rms>0.001). Баг мока, пойманный шагом: resume идёт на
   `player/resume` (не player/play) — без явного перехвата запрос падал в
   catch-all и ответ без state молча схлопывался. Спеки:
   dispatcher-routing.spec.ts +4 кейса (pause/resume/откат/без диспетчера),
   мок '@/api/player' по образцу stores/player.spec. Юниты 845/845,
   vue-tsc и eslint чистые, все три cypress-спека зелёные.
   Инкремент 7d: play-зеркало и ended-факты через диспетчер. Стор по-прежнему
   координатор, но выбор зеркалируется в ядро (`mirrorPlayToCore` в трёх
   точках playSnapshot: офлайн-ветка, оптимистичный флип, пессимистичный
   старт после ответа сервера — третью поймал baseline: до активации
   устройства isActiveDevice=false и зеркало молчало): ядро учит
   current/позицию/wantPlaying (сидом пока не пользуется, rollSeed false).
   Эффект resolve-and-load дублирует локальный запуск — движок по ключу
   повтор не пропускает. Факт ended с элемента: драйвер эмитит и молчит
   (прямой вызов store.handleTrackEnded убран), main.ts заводит onCommand
   диспетчера в store.handleTrackEnded; ядру команду НЕ возвращаем —
   у зеркала нет очереди/контекста, applyNext ядра решил бы переход по
   своим пустым данным (двойное решение). Переезд решения в ядро — шаг 8.
   E2E: новый спек `tests/e2e/specs/player/track-ended.cy.ts` — 1.mp3
   (3.239 с) доигрывает реально до конца, факт идёт по цепочке
   (ассерт по логу __skyfiDebug: [audio] факт ended → [dispatcher]),
   стор обрабатывает переход (фолбэк в пустое избранное → тост в DOM).
   Baseline дополнен ассертами зеркала (current/wantPlaying/positionSeconds).
   Спеки: dispatcher-routing.spec.ts +2 кейса (play-зеркало, ended через
   onCommand без возврата в ядро). Юниты 847/847, vue-tsc и eslint чистые,
   все четыре cypress-спека плеера зелёные.
   Инкремент 7e: зеркало не расходится с реальностью. Дыра: серверные
   подмены (remote-пауза/скип, ответы команд, сокеты) меняли стор мимо
   команд ядру, зеркало оставалось на прежних фактах — шаг 8 решал бы
   ядром по протухшим данным. Закрыто в choke-point `replaceState` (мост
   initServerSync): каждая серверная подмена/патч подтягивает зеркало
   (syncPlayerDispatcher: current/playSource/previous*/contextRef/режимы/
   wantPlaying/позиция; shuffle_seed null НЕ затирает сид — {...state,
   ...patch} перезаписал бы undefined). Logout-разводка
   (teardownLocalPlayback) сбрасывает зеркало (resetPlayerDispatcher).
   Ручные next/previous зеркалятся косвенно — их решения заканчиваются
   в playSnapshot/restartTrack (7b/7d), отдельной команды ядру не нужно.
   E2E-дискриминатор в baseline: ответ pause несёт repeat_mode/shuffle
   (play-команда их не трогает) — зеркало обязано выучить их только
   через sync. Спеки: dispatcher-routing.spec.ts +2 кейса (факты из
   applyServerState, сид не затирается). Юниты 849/849, vue-tsc и eslint
   чистые, все четыре cypress-спека плеера зелёные. Новые механизмы
   слоя покрыты отладочными логами (lib/debug-log, конвенция
   frontend.md §2.3): dispatcher (команды/эффекты/sync/факты), драйверы
   (граница команд + факты элементов + ветки load), output (переключения
   звучания), source-resolver (источник по приоритетам), clips (резолв/
   кламп качества), session (офлайн-сессия/фолбэк), server-sync (пути
   применения серверного стейта).
8. 🚧 `adapters/*` — переход решений в ядро. Стор остаётся
   координатором сети/офлайна/волны/клипов, но перестаёт решать
   переходы. Что НЕ переезжает никуда: server-sync (раундтрипы,
   version-gate, слияние по владению), session (офлайн-фолбэк,
   возврат в волну), clips (резолв/потоки), prefetch. Дробление:
   8a. ✅ Зеркало: очередь и контекст (2026-12-14). Раньше у зеркала
       queuePending/contextItems оставались пустыми — applyNext решал
       бы по пустоте. Закрыто синхронным вотчером (`flush: 'sync'` на
       `[queue, contextItems]` в stores/player.ts) → syncPlayerDispatcher:
       единый choke-point накрывает все пути разом — мосты server-sync
       (setQueue после replaceState в полной подмене и слиянии,
       setContextItems в resync), локальные enqueue/reorder/remove/
       refreshQueue/dropFromQueue/syncQueueAfterConnect, офлайн-добавки
       (id < 0), резолвер контекста, волну (окно целиком + invalidateWave),
       пагинацию expandContextPage, гидратацию кеша и logout. В зеркало
       идут только pending со снапшотом (playing_now/played/skipped
       отсекаем, порядок position). Дубли sortQueue/snapshotId в сторе
       удалены — импорт из core/queue.ts (там же pendingSnapshots для
       engineContext). Поведение стора не менялось: решения переходов
       пока за стором (8b/8c). Спеки:
       `tests/unit/player/runtime/dispatcher-lists.spec.ts` (13 кейсов,
       включая resolveNext по buildEngineContext зеркала: очередь →
       контекст). Юниты 862/862, vue-tsc чисто, eslint по изменённым
       файлам чисто (4 pre-existing ошибки в HEAD: YandexNotice,
       Chat/Chats multi-word, MiniPlayer.spec), все 4 cypress-спека
       плеера зелёные.
   8b. ✅ Переходы по ended — решение ядра (2026-12-14).
       `handleTrackEnded` стора схлопнут до session-гейтов
       (resumeWave / офлайн-фолбэк нескачанного) + возврата команды
       `track-ended` ядру (без диспетчера — прежний `skipNext('ended')`).
       Эффекты ядра маршрутизирует диспетчер: транспортные →
       PlaybackDriver, `resolve-and-load` (получил `source: PlaySource`)
       → хук `onPlayIntent` → `playSnapshot(..., { rollSeed: false,
       position })` (без хука — прежний `driver.load`), `load-context`
       (получил `reason: 'manual' | 'ended'`) → `handleLoadContext`
       стора: догрузка страницы search/playlist с повторным `next`
       ядру → переход на следующую станцию исчерпанной волны (ручной
       next не считает трек прослушанным) → офлайн-фолбэк / фолбэк в
       избранное (кеш-хит загруженного избранного сохранён).
       `repeat=one`: `applyRestart` эмитит `driver-seek(0)` +
       `driver-play` (после `ended` элемент на паузе, одного seek мало),
       стор по факту `driver-seek` в результате команды вызывает
       `commitRestart()` (позиция 0 + якорь + `seekTo(0)` на сервер под
       `playToken`, вынесено из `restartTrack`). Два тонких места:
       - `mirrorPlayToCore` переведён с `dispatch({type:'play'})` на
         `syncPlayerDispatcher` — зеркало уже запущенного стором трека
         больше не испускает дубль `resolve-and-load` (иначе рекурсия
         `playSnapshot`); откат оптимистичного `/play` откатывает и
         зеркало (`mirrorViewToCore`).
       - Найдена и закрыта гонка: `playSnapshot` с явным `contextItems`
         не инвалидировал `contextToken`, и поздний ответ летящего
         `syncContextWithSource` того же ключа затирал свежий список.
       Офлайн-шаффл: новый сид перемешки из ядра синхронизируется в
       `state.shuffle_seed`. Спеки:
       `tests/unit/player/runtime/dispatcher-ended.spec.ts` (10 кейсов)
       + обновлены `core/player.spec.ts`, `dispatcher.spec.ts`,
       `dispatcher-routing.spec.ts`; e2e
       `tests/e2e/specs/player/queue-ended.cy.ts` — очередь из 2 треков
       (1.mp3 → 2.mp3 → 3.mp3), оба перехода по честному `ended` решает
       ядро (`current`/`queuePending` ядра + звук output/rms). Юниты
       873/873, vue-tsc и eslint по изменённым файлам чистые, все 5
       cypress-спеков плеера зелёные.
   8c. ✅ Ручные next/previous — решение ядра (2026-12-14).
       `skipNext('manual')` и `skipPrevious()` схлопнуты до сессионного
       гейта офлайн-волны (`leavingOfflineWaveSession`) + команд
       `{type:'next', reason:'manual'}` / `{type:'previous'}` ядру;
       исполнение — общий путь 8b (`onPlayIntent` → `playSnapshot`,
       `load-context` → `handleLoadContext` с `reason:'manual'`, где
       волна не считает пропущенный трек прослушанным). Общий хвост
       переходов вынесен в `applyCoreTransitionResult` (сид офлайн-
       перемешки + `commitRestart` при `driver-seek` из ядра).
       **Ключевая деталь `previous`:** перед командой зеркало
       синхронизируется позицией из часов (`positionSeconds` стора):
       `timeupdate` пишет якорь мимо диспетчера, иначе порог рестарта
       `> 3 с` решался бы по протухшей позиции последнего seek/репорта.
       Быстрое листание без блокировки сохранено: ядро синхронно двигает
       `current`, гонки `/play` разруливает `playToken` + `playAbort`.
       `playOrToggle` на текущем треке уже идёт через `togglePlay` →
       транспорт ядра (7c). Старые `offlineNext`/`runAction`/
       `expandContextFor` оставлены только как фолбэк при неподнятом
       диспетчере и для превью/prefetch — снос в 8e/9. Спеки:
       `tests/unit/player/runtime/dispatcher-manual.spec.ts` (10 кейсов:
       repeat=one при ручном next, пустой контекст → load-context,
       волна без justEndedKey, порог 3 с от часов элемента, previous из
       очереди в previous_*, быстрое листание с abort, playOrToggle);
       в `dispatcher-lists.spec.ts` подключены хуки `onPlayIntent`/
       `onLoadContext`. E2E `baseline.cy.ts` дополнен шагом `skipNext`
       на моке очереди (`3.mp3`, честные `duration_ms` и эхо `/play`).
       Юниты 883/883, vue-tsc и eslint по изменённым файлам чистые,
       все 5 cypress-спеков плеера зелёные.
   8d. ✅ Адаптеры входов (2026-12-14, ручной прогон принят 2026-12-15).
       Все 7 файлов src/player/adapters/
       на месте, старые файлы удалены в том же изменении:
       - Переезд без переписывания (git mv): `lib/media-keys.ts`,
         `lib/media-session.ts`, `lib/media-unlock.ts`, `lib/tv-remote.ts`
         → `adapters/*`; `lib/open-snapshot.ts` → `adapters/ui.ts`.
         Импорты переключены в main.ts, драйверах, elements.ts, сторе,
         TabsLayout, media-scrub.spec.
       - `adapters/ui.ts`: помимо `openSnapshot` экспортирует команды UI
         (`playSnapshot`, `playOrToggle`, `togglePlay`, `skipNext`,
         `skipPrevious`, `seek`/`seekRatio`, `toggleRepeat`/`toggleShuffle`/
         `toggleClips`, качество/дорожка клипа, `setVolume`,
         `openExpanded`/`closeExpanded`, `joinWave`/`selectWaveStation`,
         очередь, `activateDevice`). Компоненты и страницы (Home,
         NowPlaying, MiniPlayer, Library, Search, SearchV2, Playlist,
         Album, Artist, Friend, Chat, SimilarTracks, MediaActionSheet,
         WaveStations, useMediaMenu, TabsLayout) больше не вызывают
         командные методы стора — только адаптер (реактивные данные
         по-прежнему читают через storeToRefs).
       - `adapters/realtime.ts`: нормализация плеерных сокетов
         (`state.updated`, `queue.updated`, `wave.updated`,
         `active_device`, `friend.queue.item.added`); роутер и эхо/дедуп
         в `src/realtime/` не тронуты, хендлеры делегируют в адаптер.
       - `adapters/notifications.ts`: тап по уведомлению очереди
         (`openPlayerQueueTarget` — revealQueue + фолбэк на /home без
         текущего трека и без повторного push на /home); ветка `'queue'`
         в `lib/notify.ts` делегирует сюда.
       - Догон 2026-12-15: `lib/media-scrub.ts` (удержание FF/REW на
         руле/гарнитуре) переведён с прямого `store.seek()` на `seek`
         из `adapters/ui.ts` — прямых командных вызовов стора вне
         адаптеров не осталось.
       Спеки: `tests/unit/player/adapters/` (`ui.spec.ts`,
       `media-keys.spec.ts`, `realtime.spec.ts`, `notifications.spec.ts`
       + переехавшая `tv-remote.spec.ts`). Юниты 899/899, vue-tsc и
       eslint по изменённым файлам чистые. Полный e2e-прогон: все 5
       спеков плеера зелёные; `auth.cy.ts`, `fixes-auth.cy.ts`,
       `search-details.cy.ts` падают одинаково и на чистом HEAD —
       живой дев-бэк отвечает 422 на GET /user / логин (окружение,
       не регрессия фронта).
   8e. ✅ Снятие параллельных путей (2026-12-15, ручной прогон принят
       2026-12-15 вместе с 8d).
       - Драйверы = исполнители эффектов + эмиттеры фактов. Из
         `useAudioPlayback` и `useVideoPlayback` удалены параллельные
         вотчеры `is_playing` (транспорт), `[position_seconds, mediaSeek]`
         (подгонка дрейфа) и `engineKick`. Остались только подписки на
         факты среды/UI: смена источника/роли активного/исхода резолва,
         громкость, возврат сети после офлайн-глушения, качество/дорожки,
         спиннер буфера, хосты и удержание экрана.
       - Логика кика/перезагрузки из удалённых вотчеров переехала в
         `playCurrentAudio`/`playCurrentVideo`/`pauseCurrentVideo`
         (вызываются из `createAudioDriver`/`createVideoDriver`):
         гейт `appliedKey`, перезагрузка при `el.error`/пустом src,
         `hlsResume` + `tryPlay`. Из стора удалены `engineKick`/
         `kickEngine` и `mediaSeek`: тап при рассинхроне
         (`togglePlay`/`hardwareTransport`) шлёт `resume` ядру.
       - Закрыты две дыры, которые держались на удалённых вотчерах:
         (1) `session.patchState({ is_playing: false })` (офлайн-фолбэк
         без скачанного) теперь диспатчит транспорт ядру — иначе UI
         встал бы на паузу, а элемент продолжил играть;
         (2) `applyServerState` на активном устройстве нормализует дифф
         транспорта/позиции того же трека в команды ядру (холодный
         `resync` поверх кеша `is_playing: true` против серверной паузы,
         чужой seek); `applySocketState` делегирует ему без повторного
         диспатча (слияние своего репорта `ownPosition` сохранено).
       - Факт `ended` видео-элемента идёт через `setVideoDriverEvents`
         → `dispatcher.handleDriverEvent` → `onCommand` (как у аудио),
         прямой вызов `store.handleTrackEnded()` из драйвера убран.
       Спеки: `audio-driver.spec.ts` (seek края буфера через
       `driver.seek`, `driver.play/pause`), `video-driver.spec.ts`
       (боевой вайринг диспетчера + `ended` через `DriverEvent`),
       `dispatcher-routing.spec.ts` (+6 кейсов: hardwareTransport,
       patchState офлайн-фолбэка, сокетные seek/эхо/пауза, холодный
       старт), `player.spec.ts` (пинок рассинхрона через шпион драйвера).
       E2E `baseline.cy.ts` дополнен шагом чужих команд по сокету
       (пауза на 2 с → resume со seek на 6 с, ассерты до звука).
       Юниты 907/907, vue-tsc и eslint чистые, все 5 cypress-спеков
       плеера зелёные. Чек-лист ручного прогона (пройден 2026-12-15):
       - тапы по спискам (трек/видео/альбом), тоггл по текущему треку;
       - мини-плеер (кнопки, свайпы вперёд/назад) и развёрнутый плеер
         (play/pause, seek драгом, repeat=one, shuffle, очередь);
       - клипы: вкл/выкл на треке, селект качества/ABR, аудиодорожка;
       - офлайн: старт скачанного, обрыв волны → скачанное (в т.ч.
         пустое скачанное — пауза без звука), seek на край буфера;
       - клавиатура/гарнитура/руль (короткий next/prev, удержание —
         перемотка, play/pause при рассинхроне);
       - TV-пульт (фокус, стрелки влево/вправо — seek с разгоном);
       - второе устройство (пульт): play/pause/seek/next/shuffle/repeat,
         перехват активности туда-обратно.
9. ✅ Схлопывание старого стора (2026-12-15, инкременты 9a–9d).
   `src/stores/player.ts` (было 2459 строк) удалён; композиционный корень
   `src/player/index.ts` (`initPlayer()`) заменил блок сборки в main.ts.
   - 9a. `src/player/index.ts` (`initPlayer`); снесены мёртвые фолбэки
     без диспетчера (`offlineNext`/`offlinePrevious` стора, `runAction`,
     `expandContextFor`, `restartTrack`); `previewNext`/`previewPrevious`
     зовут чистые `resolveOffline*` из ядра. Тесты стора переведены на
     боевой диспетчер (`tests/unit/player/test-dispatcher.ts`).
   - 9b. `runtime/clock.ts` (якорь, экстраполяция, тикер репорта, seek с
     отложенным коммитом — через `PlayerClockBridge`), `runtime/prefs.ts`
     (переезд `lib/player-prefs.ts`), `runtime/persist.ts` (плеерная часть
     `lib/library-cache.ts` + правила гидратации/записи кеша). Спеки:
     `clock.spec.ts`, `prefs.spec.ts`.
   - 9c. `runtime/wave.ts` (`lib/wave-feedback.ts` + окно/станции/учёт
     захода через `WaveRuntimeBridge`), `runtime/prefetch.ts` (переезд
     `useStreamPrefetch`), `drivers/video/hls-warm.ts` (переезд
     `lib/hls-warm.ts`). Спеки переехали зеркалом + кейсы моста волны.
   - 9d. `runtime/clips/state.ts` (`createClipModeState`: refs/мутаторы
     клипа, качество/дорожки, инвалидация по смене трека),
     `runtime/queue.ts` (`createPlayerQueue`: CRUD, офлайн-добавки,
     дочистка playing_now), `runtime/context.ts` (`createPlayerContext`:
     резолв по указателю, пагинация, токены гонок). Фасад перенесён в
     `runtime/store.ts` (все импорты `@/stores/player` переключены на
     `@/player/runtime/store`, старый файл удалён).
   Итог: юниты 917/917, vue-tsc чисто, eslint по плееру чисто (в src/
   остаются 3 pre-existing ошибки HEAD в YandexNotice/Chat/Chats), все
   5 cypress-спеков плеера зелёные. Осознанный остаток: `runtime/store.ts`
   (~1550 строк) держит серверную координацию команд (`playSnapshot`,
   `commitTransport`, `commitRestart`, `toggleRepeat/Shuffle/Clips`,
   десинк-флаги); при следующем касании транспорта можно выделить
   `runtime/playback.ts`, отдельного big-bang не требуется.

## Согласовано (2026-12-13)

- Нарезка на 4 директории (`core/runtime/drivers/adapters`) — да.
- Локальные аудио: `test_audio/` в корне (3 коротких mp3). Видео
  офлайн нет — тестируем по онлайн-ссылкам из раздела «Тесты».
- Слой 1.5 (рантайм против фейкового драйвера в vitest) — сразу,
  в рамках шагов 1–2: `createPlayer(deps)` из него и растёт.
- Клип-режим дробим сразу: `runtime/clips/` (resolve, selection,
  quality, tracks); предзагрузка — отдельный `runtime/prefetch.ts`.
