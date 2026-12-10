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

    function onVisibility() {
      if (document.visibilityState === 'hidden') stop();
      else start();
    }

    onMounted(() => {
      live = true;
      document.addEventListener('visibilitychange', onVisibility);
      start();
    });
    onActivated(() => {
      live = true;
      start();
    });
    onDeactivated(() => {
      live = false;
      stop();
    });
    onBeforeUnmount(() => {
      live = false;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    });

    return { plasma };
  },
});
