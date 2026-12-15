import { watch } from 'vue';
import { getAudioElement } from '@/player/drivers/elements';
import { snapshotKey } from '@/player/core/transitions';
import { usePlayerStore } from '@/player/runtime/store';
import { debugLog } from '@/lib/debug-log';

/**
 * Output — единая точка факта звука: «что реально играет». Чит-модель
 * поверх драйверов: факты элемента сводятся в наблюдаемое состояние.
 * Слой 2 тестов (cypress) ассертит его как «до звука», позже сюда
 * же ляжет эквалайзер (анализатор уже здесь, WebAudio).
 *
 * Переходный период: источник фактов — флаги стора, которые метят драйверы
 * (src/player/drivers). Когда ядро станет координатором (шаг 6–7), факты
 * будут приходить сюда напрямую от драйверов — API модуля не изменится.
 */

/** Снимок вывода: факт, а не мнение сервера. */
export interface OutputSnapshot {
  /** Ключ снапшота, который реально звучит; null — тишина. */
  soundingKey: string | null;
  /** Элемент в состоянии playing (событие пришло с него). */
  sounding: boolean;
}

const state: OutputSnapshot = {
  soundingKey: null,
  sounding: false,
};

/**
 * Подписка output на факты воспроизведения. Звучит — только когда
 * и элемент сигналил playing (sounding) и есть эффективный снапшот:
 * ключ выводится из пары, а не из мнения стейта, иначе «UI показывает
 * B, звук A» тест не поймает.
 */
export function bindPlayerOutput(): void {
  const player = usePlayerStore();
  watch(
    () => [player.audioPlaying, player.effectiveCurrent] as const,
    ([playing, snapshot]) => {
      const nextKey = playing && snapshot ? snapshotKey(snapshot) : null;
      if (nextKey !== state.soundingKey || playing !== state.sounding) {
        debugLog('output', 'звучание переключилось', { sounding: playing, key: nextKey, was: state.soundingKey });
      }
      state.sounding = playing;
      state.soundingKey = nextKey;
    },
    { immediate: true },
  );
  if (import.meta.env.DEV) exposeOutputDebug();
}

/** Текущий снимок вывода (для тестов и dev-диагностики). */
export function getOutputSnapshot(): OutputSnapshot {
  return { ...state };
}

// --- Сигнальный зонд (WebAudio): отвечает на вопрос «реально ли
// --- играет или тишина», медиа-элемент врёт реже, но тоже умеет.

let audioCtx: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
/** Элемент, на который натянут источник: MediaElementSource одноразовый. */
let probedElement: HTMLMediaElement | null = null;

/**
 * Натянуть анализатор на текущий аудио-элемент. Повторный вызов на
 * том же элементе — no-op; на новом элементе пересоздаёт цепочку
 * (источник одноразовый, элемент пересоздаётся при смене трека).
 */
export function attachSignalProbe(): boolean {
  const element = getAudioElement();
  if (!element) return false;
  audioCtx ??= new AudioContext();
  if (audioCtx.state === 'suspended') void audioCtx.resume();
  if (probedElement === element && analyser) return true;
  const source = audioCtx.createMediaElementSource(element);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  source.connect(analyser);
  // Без подключения к destination элемент молчит — звук должен идти дальше.
  analyser.connect(audioCtx.destination);
  probedElement = element;
  return true;
}

/** Среднеквадрат амплитуды с анализатора; 0 — нет зонда или тишина. */
export function signalRms(): number {
  if (!analyser) return 0;
  const buffer = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (const value of buffer) sum += value * value;
  return Math.sqrt(sum / buffer.length);
}

/** Позиция текущего аудио-элемента, секунды; null — элемента нет. */
export function elementTime(): number | null {
  const element = getAudioElement();
  return element ? element.currentTime : null;
}

/** DEV-диагностика в консоли (как __player): точка входа тестов. */
function exposeOutputDebug(): void {
  (window as unknown as { __skyfiOutput: unknown }).__skyfiOutput = {
    snapshot: getOutputSnapshot,
    attachProbe: attachSignalProbe,
    rms: signalRms,
    elementTime,
  };
}
