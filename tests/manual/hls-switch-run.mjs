import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));
const hlsPath = join(root, '../../node_modules/hls.js/dist/hls.mjs');
const mode = process.argv[2] === 'sync' ? 'sync' : 'async';

const server = createServer((req, res) => {
  const url = req.url || '/';
  if (url.startsWith('/hls.mjs')) {
    res.setHeader('content-type', 'text/javascript');
    res.end(readFileSync(hlsPath));
    return;
  }
  res.setHeader('content-type', 'text/html');
  res.end(readFileSync(join(root, 'hls-switch.html')));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const page = `http://127.0.0.1:${port}/?sync=${mode === 'sync' ? '1' : '0'}`;
const debugPort = 9300 + (mode === 'sync' ? 1 : 2);
const chrome = spawn(
  'google-chrome',
  [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--mute-audio',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=/tmp/skyfi-hls-${mode}`,
    page,
  ],
  { stdio: 'ignore' },
);

const deadline = Date.now() + 25000;
let text = '';
while (Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 500));
  try {
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
    const tab = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    if (!tab) continue;
    const socket = new WebSocket(tab.webSocketDebuggerUrl);
    const expr = await new Promise((resolve, reject) => {
      socket.addEventListener('open', () => {
        socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.getElementById("out").textContent', returnByValue: true } }));
      });
      socket.addEventListener('message', (event) => {
        const payload = JSON.parse(event.data);
        if (payload.id === 1) resolve(payload.result?.result?.value || '');
      });
      socket.addEventListener('error', () => reject(new Error('cdp')));
    });
    socket.close();
    text = expr;
    if (text.includes('after-second')) break;
  } catch {
    /* chrome ещё поднимается */
  }
}

chrome.kill();
server.close();
console.log(`\n===== ${mode} =====\n${text || '(пусто)'}`);
const second = text.split('\n').find((line) => line.includes('after-second')) || '';
const time = Number(/t=([0-9.]+)/.exec(second)?.[1] ?? 0);
if (mode === 'async' && time < 1) process.exitCode = 1;
if (mode === 'sync' && time >= 1) process.exitCode = 1;
if (!second) process.exitCode = 1;
