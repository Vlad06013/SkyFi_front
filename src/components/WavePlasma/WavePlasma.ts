import { defineComponent, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue';

function noiseHash(ix: number, iy: number) {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return (((n >>> 0) & 0xffffff) / 0xffffff) * 2 - 1;
}

function valueNoise(x: number, y: number) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = noiseHash(ix, iy);
  const b = noiseHash(ix + 1, iy);
  const c = noiseHash(ix, iy + 1);
  const d = noiseHash(ix + 1, iy + 1);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function fbm(x: number, y: number) {
  let v = 0;
  let amp = 0.65;
  for (let i = 0; i < 3; i++) {
    v += amp * valueNoise(x, y);
    x = x * 2.03 + 1.7;
    y = y * 2.03 + 9.2;
    amp *= 0.5;
  }
  return v;
}

const PLASMA = 200;

export default defineComponent({
  name: 'WavePlasma',
  props: {
    playing: { type: Boolean, default: true },
  },
  setup(props) {
    const plasma = ref<HTMLCanvasElement | null>(null);
    const snow = ref<HTMLCanvasElement | null>(null);
    let auraFrame = 0;
    let live = false;
    let plasmaImage: ImageData | null = null;
    let flowX = 0;
    let flowY = 0;
    let flowW = 0;
    let flowV = 0;
    let flowHue = 0;
    let aim = 0;
    let aim2 = 0;
    let lastReal = -1;
    let clock = 0;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    interface SnowFlake {
      x: number;
      y: number;
      r: number;
      vy: number;
      wobble: number;
      wobbleSpeed: number;
      phase: number;
      alpha: number;
      /** Скорость сноса ветром (css px/с) — задействуется при воспроизведении. */
      wind: number;
      /** Турбулентность: частота и фаза собственного качания порыва снежинки. */
      turbSpeed: number;
      turbPhase: number;
      /** Порог бури: снежинка вылетает, когда буря догоняет этот уровень. */
      onset: number;
    }

    let snowFrame = 0;
    let flakes: SnowFlake[] = [];
    let snowLast = -1;
    let snowDpr = 1;
    /** Порыв: 0 — тихий снег, 1 — снегопад с ветром. Плавно к цели. */
    let gust = 0;
    /** Уровень снегопада: дышит сам по себе — бывают затишья вплоть до
     *  почти пустого неба и обратные нарастания. Медленное блуждание. */
    let snowLevel = 0.8;
    let snowLevelAim = 0.8;
    let snowShiftAt = 0;
    /** Направление и сила ветра: блуждание по целям, значения подтягиваются
     *  плавно — развороты редки и проходят через штиль. */
    let windDir = 0.6;
    let windDirAim = 0.6;
    let windGain = 1;
    let windGainAim = 1;
    let windShiftAt = 0;

    function seedSnow(width: number, height: number) {
      const area = (width / snowDpr) * (height / snowDpr);
      const count = Math.max(130, Math.min(520, Math.round(area / 3000)));
      // Снежинки рождаются только над верхом видимого окна, растянуто
      // на четверть экрана вглубь: первая сыпь за секунду, дальше волнами.
      flakes = Array.from({ length: count }, () => ({
        x: Math.random() * width,
        y: -(8 + Math.random() * height * 0.25) * snowDpr,
        r: (1.2 + Math.random() * 1.6) * snowDpr,
        vy: (28 + Math.random() * 45) * snowDpr,
        wobble: (6 + Math.random() * 22) * snowDpr,
        wobbleSpeed: 0.6 + Math.random() * 1.4,
        phase: Math.random() * Math.PI * 2,
        alpha: 0.92 + Math.random() * 0.08,
        wind: (180 + 300 * Math.sqrt(Math.random())) * snowDpr,
        turbSpeed: 0.5 + Math.random() * 1.1,
        turbPhase: Math.random() * Math.PI * 2,
        onset: Math.random(),
      }));
    }

    /** Бэкинг под css-размер канваса (меняется при повороте) + пересев снежинок. */
    function fitSnow() {
      const canvas = snow.value;
      if (!canvas) return false;
      snowDpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(canvas.clientWidth * snowDpr));
      const h = Math.max(1, Math.round(canvas.clientHeight * snowDpr));
      if (canvas.width === w && canvas.height === h && flakes.length) return true;
      canvas.width = w;
      canvas.height = h;
      seedSnow(w, h);
      return true;
    }

    function paintSnow(time: number) {
      const canvas = snow.value;
      const ctx = canvas?.getContext('2d');
      if (canvas && ctx && fitSnow()) {
        const dt = snowLast < 0 ? 0.016 : Math.min(0.05, Math.max(0, (time - snowLast) / 1000));
        snowLast = time;
        gust += ((props.playing ? 1 : 0) - gust) * Math.min(1, dt * 1.1);
        if (time > snowShiftAt) {
          snowShiftAt = time + 8000 + Math.random() * 12000;
          // Треть смен погоды — глубокое затишье, остальное — от небольшой
          // мороси до полной метели. Переходы медленные (см. snowLevel).
          const roll = Math.random();
          snowLevelAim = roll < 0.32 ? 0.04 + Math.random() * 0.22 : 0.45 + Math.random() * 0.55;
        }
        snowLevel += (snowLevelAim - snowLevel) * Math.min(1, dt * 0.2);
        if (time > windShiftAt) {
          windShiftAt = time + 6000 + Math.random() * 6000;
          // Направление: модуль гуляет плавно, знак переворачивается редко —
          // разворот — длинная дуга через штиль, а не рывок.
          const flip = Math.random() < 0.05 ? -1 : 1;
          const mag = Math.max(0.55, Math.min(1, Math.abs(windDirAim) + (Math.random() - 0.5) * 0.3));
          windDirAim = flip * mag;
          // Сила блуждает от текущей, без перекидывания на новое значение.
          windGainAim = Math.max(0.6, Math.min(1.5, windGainAim + (Math.random() - 0.5) * 0.5));
        }
        windDir += (windDirAim - windDir) * Math.min(1, dt * 0.45);
        windGain += (windGainAim - windGain) * Math.min(1, dt * 0.3);
        const storm = gust * windGain * Math.abs(windDir);
        // Сколько снега в небе: дыхание погоды + накидка бури при игре.
        const level = Math.min(1, snowLevel * (0.65 + 0.8 * storm));
        // В затишье проседает всё — и количество, и скорость оставшихся.
        const pace = 0.35 + 0.65 * level;
        const w = canvas.width;
        const h = canvas.height;
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = '#fff';
        ctx.strokeStyle = '#fff';
        ctx.lineCap = 'round';
        for (const flake of flakes) {
          const turb = 0.65 + 0.55 * Math.sin(time * 0.001 * flake.turbSpeed + flake.turbPhase);
          const vx = Math.sin(time * 0.001 * flake.wobbleSpeed + flake.phase) * flake.wobble + flake.wind * gust * windDir * windGain * turb;
          const vy = flake.vy * (1 + gust * 2.2);
          flake.x += vx * pace * dt;
          flake.y += vy * pace * dt;
          if (flake.y > h + flake.r) {
            // Долетела до низа — снова сверху, в той же колонне.
            flake.y = -flake.r;
          }
          // Вылет за бок — вход с противоположного на ТОЙ ЖЕ высоте:
          // траектория непрерывная, экран — окно в бесконечный мир.
          if (flake.x > w + flake.r) flake.x = -flake.r;
          else if (flake.x < -flake.r) flake.x = w + flake.r;
          // Снежинка живет, пока уровень погоды выше её порога: в затишье
          // небо пустеет плавно, по одной гаснущей снежинке.
          const vis = Math.max(0, Math.min(1, (level - flake.onset) / 0.06));
          if (vis <= 0) continue;
          const speed = Math.hypot(vx, vy);
          // Единый рендер: штрих по вектору полёта длиной от скорости.
          // На тишине длина ~0 и круглый колпачок рисует точку;
          // буря растит штрих пропорционально — без переключения режимов.
          const tail = Math.min(22 * snowDpr, speed * 0.012);
          const k = tail / Math.max(1, speed);
          ctx.globalAlpha = flake.alpha * vis;
          ctx.lineWidth = flake.r * 2;
          ctx.beginPath();
          ctx.moveTo(flake.x - vx * k, flake.y - vy * k);
          ctx.lineTo(flake.x, flake.y);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
      if (live && !reduceMotion) snowFrame = requestAnimationFrame(paintSnow);
    }

    function paintAura(time: number) {
      const canvas = plasma.value;
      const ctx = canvas?.getContext('2d');
      if (canvas && ctx) {
        plasmaImage ??= ctx.createImageData(PLASMA, PLASMA);
        const data = plasmaImage.data;
        const real = time * 0.001;
        const realDt = lastReal < 0 ? 0 : Math.min(0.05, Math.max(0, real - lastReal));
        lastReal = real;
        const dt = realDt * (props.playing ? 1 : 0.05);
        clock += dt;
        const t = clock;
        const turn = (current: number, target: number, limit: number) => {
          const delta = Math.atan2(Math.sin(target - current), Math.cos(target - current));
          return current + Math.max(-limit, Math.min(limit, delta));
        };
        aim = turn(aim, fbm(t * 0.05, 2.4) * Math.PI * 2, 0.35 * dt);
        aim2 = turn(aim2, fbm(t * 0.04 + 3, 9.1) * Math.PI * 2, 0.25 * dt);
        const pace = Math.min(0.3, 0.22 + Math.abs(fbm(t * 0.19, 5.2)) * 0.2);
        flowX += Math.cos(aim) * pace * dt;
        flowY += Math.sin(aim) * pace * dt;
        const pace2 = Math.min(0.2, 0.14 + Math.abs(fbm(t * 0.15, 11.4)) * 0.12);
        flowW += Math.cos(aim2) * pace2 * dt;
        flowV += Math.sin(aim2) * pace2 * dt;
        flowHue += Math.min(0.34, 0.24 + Math.abs(fbm(t * 0.11, 14.2)) * 0.18) * dt;
        const stirX = flowX + fbm(t * 0.1, 1.7) * 0.05;
        const stirY = flowY + fbm(t * 0.09, 4.4) * 0.05;
        const warp = flowW;
        const warpB = flowV;
        const bend = 1.45 + Math.sin(flowHue * 0.3) * 0.28;
        const hueT = flowHue;
        let p = 0;
        for (let y = 0; y < PLASMA; y++) {
          const ny = (y / (PLASMA - 1) - 0.5) * 2;
          for (let x = 0; x < PLASMA; x++) {
            const nx = (x / (PLASMA - 1) - 0.5) * 2;
            const r = Math.hypot(nx, ny);
            const px = nx * 1.15;
            const py = ny * 1.15;
            const qx = fbm(px + stirX, py + stirY);
            const qy = fbm(px + 4.1 - stirY, py + 1.7 + stirX);
            const field = fbm(px + qx * bend + warp, py + qy * bend + warpB);
            const n = Math.min(1, Math.max(0, field * 0.55 + 0.5));
            const edge = Math.max(0, 1 - r * 0.92);
            const fall = Math.max(0, r - 0.15);
            const fade = Math.exp(-fall * fall * 0.9) * edge;
            const hue = hueT + qy * 2.7 + qx * 1.1;
            const cr = 0.5 + 0.5 * Math.sin(hue);
            const cg = 0.5 + 0.5 * Math.sin(hue + 2.1);
            const cb = 0.5 + 0.5 * Math.sin(hue + 4.2);
            const body = Math.min(1, fade * (0.42 + n * 0.7) * 0.85);
            const contour = fade * (1 - Math.abs(n * 2 - 1)) ** 2.4;
            const hot = fade * Math.max(0, (n - 0.58) / 0.42) ** 1.3;
            const ink = body * 0.9 + contour;
            data[p++] = Math.min(255, (ink * (50 + cr * 205) + hot * 255) | 0);
            data[p++] = Math.min(255, (ink * (50 + cg * 205) + hot * 255) | 0);
            data[p++] = Math.min(255, (ink * (50 + cb * 205) + hot * 255) | 0);
            data[p++] = Math.min(255, ((body + contour * 0.95 + hot) * 255) | 0);
          }
        }
        ctx.putImageData(plasmaImage, 0, 0);
      }
      if (live && !reduceMotion) auraFrame = requestAnimationFrame(paintAura);
    }

    function start() {
      if (!live || auraFrame) return;
      paintAura(performance.now());
    }

    function stop() {
      cancelAnimationFrame(auraFrame);
      auraFrame = 0;
    }

    function startSnow() {
      if (!live || snowFrame || reduceMotion) return;
      snowLast = -1;
      paintSnow(performance.now());
    }

    function stopSnow() {
      cancelAnimationFrame(snowFrame);
      snowFrame = 0;
    }

    function onVisibility() {
      if (document.visibilityState === 'hidden') {
        stop();
        stopSnow();
      } else {
        start();
        startSnow();
      }
    }

    onMounted(() => {
      live = true;
      document.addEventListener('visibilitychange', onVisibility);
      start();
      startSnow();
    });
    onActivated(() => {
      live = true;
      start();
      startSnow();
    });
    onDeactivated(() => {
      live = false;
      stop();
      stopSnow();
    });
    onBeforeUnmount(() => {
      live = false;
      stop();
      stopSnow();
      document.removeEventListener('visibilitychange', onVisibility);
    });

    return { plasma, snow };
  },
});
