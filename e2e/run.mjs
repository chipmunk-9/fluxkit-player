#!/usr/bin/env node
/**
 * Headless end-to-end check: real Chrome, real network, real MSE/WebCodecs.
 *
 *   node e2e/run.mjs [scenario ...]
 *
 * Serves /dist and /e2e, launches google-chrome headless, drives it through
 * the DevTools protocol and waits until playback actually advances.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = normalize(join(fileURLToPath(new URL('.', import.meta.url)), '..'));
const PORT = 8123;
const CDP_PORT = 9333;

const scenarios = [
  {
    name: 'hls-mse',
    url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
    decoder: 'mse',
    expect: { minTime: 1.0, minFrames: 3 },
  },
  {
    name: 'flv-mse',
    url: 'https://sf1-cdn-tos.huoshanstatic.com/obj/media-fe/xgplayer_doc_video/flv/xgplayer-demo-360p.flv',
    decoder: 'mse',
    expect: { minTime: 1.0, minFrames: 3 },
  },
  {
    name: 'mp4-mse',
    url: 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
    decoder: 'mse',
    expect: { minTime: 1.0, minFrames: 3 },
  },
  {
    name: 'mp4-webcodecs',
    url: 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
    decoder: 'webcodecs',
    expect: { minTime: 0.8, minFrames: 3 },
  },
  {
    name: 'hls-auto',
    url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
    decoder: 'auto',
    expect: { minTime: 1.0, minFrames: 3 },
  },
];

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json',
};

function startServer() {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      try {
        const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
        if (path === '/') {
          res.writeHead(302, { location: '/e2e/page.html' });
          res.end();
          return;
        }
        const file = normalize(join(root, path));
        if (!file.startsWith(root)) {
          res.writeHead(403).end();
          return;
        }
        const body = await readFile(file);
        res.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' });
        res.end(body);
      } catch {
        res.writeHead(404).end('not found');
      }
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForDebugger() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((p) => p.type === 'page');
      if (page) return page;
    } catch {
      // not up yet
    }
    await sleep(100);
  }
  throw new Error('Chrome DevTools endpoint did not come up');
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ id, method, params }));
    return promise;
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return result.result?.value;
  }
}

async function runScenario(scenario, index) {
  const userDataDir = `/tmp/fluxkit-e2e-${process.pid}-${index}`;
  const chrome = spawn(
    'google-chrome',
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--mute-audio',
      '--no-first-run',
      '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${CDP_PORT}`,
      `http://127.0.0.1:${PORT}/e2e/page.html?url=${encodeURIComponent(scenario.url)}&decoder=${scenario.decoder}`,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let chromeErr = '';
  chrome.stderr.on('data', (chunk) => {
    chromeErr += chunk.toString();
  });

  try {
    const page = await waitForDebugger();
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    const cdp = new Cdp(ws);
    await cdp.send('Runtime.enable');

    const started = Date.now();
    let last = null;
    while (Date.now() - started < 30_000) {
      const snapshot = await cdp.evaluate('window.__snapshot ? window.__snapshot() : null');
      if (snapshot) {
        last = snapshot;
        if (snapshot.error) break;
        const ok =
          snapshot.currentTime >= scenario.expect.minTime &&
          snapshot.stats.frames >= scenario.expect.minFrames &&
          (snapshot.video.width > 0 || snapshot.canvas.width > 0);
        if (ok) break;
      }
      await sleep(400);
    }

    const ok =
      !!last &&
      !last.error &&
      last.currentTime >= scenario.expect.minTime &&
      last.stats.frames >= scenario.expect.minFrames;

    return {
      name: scenario.name,
      ok,
      snapshot: last
        ? {
            currentTime: last.currentTime,
            decoder: last.decoder,
            video: last.video,
            canvas: last.canvas,
            stats: last.stats,
            error: last.error,
          }
        : null,
      logs: last?.logs,
    };
  } finally {
    chrome.kill('SIGKILL');
    if (chromeErr && process.env.DEBUG_CHROME) console.error(chromeErr.slice(-2000));
    await sleep(300);
  }
}

const server = await startServer();
const only = process.argv.slice(2);
const selected = only.length > 0 ? scenarios.filter((s) => only.includes(s.name)) : scenarios;

let failed = 0;
for (let i = 0; i < selected.length; i++) {
  const scenario = selected[i];
  process.stdout.write(`\n=== ${scenario.name} (${scenario.decoder}) ===\n`);
  const result = await runScenario(scenario, i);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) failed++;
}

server.close();
console.log(failed === 0 ? '\nE2E: all scenarios passed' : `\nE2E: ${failed} scenario(s) failed`);
process.exit(failed === 0 ? 0 : 1);
