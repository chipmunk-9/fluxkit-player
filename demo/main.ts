import { FluxKit, type PlayerStats } from '../src/index';

const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => {
  const el = document.querySelector(selector);
  if (!el) throw new Error(`missing element ${selector}`);
  return el as T;
};

const stage = $('#stage');
const urlInput = $('#url') as HTMLInputElement;
const preset = $('#preset') as HTMLSelectElement;
const decoder = $('#decoder') as HTMLSelectElement;
const overlay = $('#overlay');
const logEl = $('#log');

const player = new FluxKit(stage, {
  decoder: 'auto',
  autoplay: true,
  muted: true,
  logLevel: 'info',
  softDecode: {
    loaders: {
      hevc: () => import('@yume-chan/libde265'),
      avc: () => import('@yume-chan/h264bsd'),
    },
  },
});

function appendLog(level: string, message: string): void {
  const line = document.createElement('div');
  line.textContent = `[${level}] ${message}`;
  if (level === 'error') line.className = 'error';
  if (level === 'warn') line.className = 'warn';
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

function showError(err: unknown): void {
  let message = err instanceof Error ? `${(err as { code?: string }).code ?? 'ERROR'}: ${err.message}` : String(err);
  if (/failed to fetch|networkerror|load failed/i.test(message)) {
    message +=
      '\n\n常见原因：\n' +
      '· 源站 HTTPS 是自签证书：浏览器在 fetch 阶段就会拦截，请先信任证书；\n' +
      '· 跨域缺少 Access-Control-Allow-Origin：需要源站放行，或走同源反向代理。\n' +
      '本地调试可把 https 源站代理到 http://localhost:5173 下再播放。';
  }
  overlay.textContent = message;
  overlay.classList.remove('hidden');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '--:--';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function renderStats(stats: PlayerStats): void {
  $('#s-protocol').textContent = stats.protocol.toUpperCase();
  $('#s-decoder').textContent = `${stats.decoder}${stats.hardwareAcceleration === 'preferred' ? ' · hw' : ''}`;
  $('#s-codec').textContent = [stats.videoCodec, stats.audioCodec].filter(Boolean).join(' / ') || '—';
  $('#s-resolution').textContent = stats.width && stats.height ? `${stats.width}×${stats.height}` : '—';
  $('#s-fps').textContent = stats.fps ? `${stats.fps.toFixed(1)} fps` : '—';
  $('#s-kbps').textContent = stats.kbps ? `${stats.kbps} kbps` : '—';
  $('#s-buffer').textContent = `${stats.bufferAhead.toFixed(1)} s`;
  $('#s-latency').textContent = stats.live ? `${stats.latency.toFixed(1)} s` : 'VOD';
  $('#s-bytes').textContent = formatBytes(stats.bytesReceived);
  $('#s-dropped').textContent = String(stats.droppedVideoFrames);
  $('#s-aframes').textContent = String(stats.decodedAudioFrames);
  const peak = stats.audioPeak * 100;
  $('#s-apeak').textContent =
    stats.decodedAudioFrames > 0
      ? `${peak < 1 ? peak.toFixed(2) : peak.toFixed(1)}%${stats.audioPeak < 0.02 ? '（静音源？）' : ''}`
      : '—';
  $('#s-astate').textContent =
    stats.audioPath === 'mse'
      ? 'MSE 内解码'
      : `${stats.audioState} · ${Math.round(stats.audioVolume * 100)}%`;
  $('#s-astate').title = stats.audioState === 'suspended' ? '需要用户手势才能播放音频' : '';
  $('#s-apath').textContent =
    stats.audioPath === 'mse'
      ? 'MSE（浏览器解码）'
      : stats.audioPath === 'webaudio'
        ? 'Web Audio'
        : '—';
}

player.on('log', ({ level, message }) => appendLog(level, message));
player.on('error', (err) => {
  appendLog('error', err instanceof Error ? err.message : String(err));
  showError(err);
});
player.on('ready', ({ protocol, decoder: mode, tracks }) => {
  overlay.classList.add('hidden');
  $('#mode').textContent = `${protocol} · ${mode}`;
  appendLog('info', `ready: ${protocol} / ${mode} / ${tracks.length} track(s)`);
});
player.on('stats', renderStats);
player.on('metadata', ({ width, height, live }) => {
  appendLog('info', `metadata: ${width}×${height}${live ? ' (live)' : ''}`);
});

window.setInterval(() => {
  const duration = player.duration;
  $('#time').textContent = `${formatTime(player.currentTime)} / ${Number.isFinite(duration) ? formatTime(duration) : 'LIVE'}`;
  const btn = $('#playPause');
  btn.textContent = player.paused ? '播放' : '暂停';
}, 250);

async function start(): Promise<void> {
  const url = urlInput.value.trim();
  if (!url) return;
  overlay.classList.add('hidden');
  logEl.textContent = '';

  try {
    await player.load(url);
  } catch (err) {
    showError(err);
  }
}

$('#load').addEventListener('click', () => void start());
urlInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') void start();
});

preset.addEventListener('change', () => {
  if (!preset.value) return;
  urlInput.value = preset.value;
  void start();
});

$('#playPause').addEventListener('click', () => {
  if (player.paused) void player.play();
  else player.pause();
});

$('#stop').addEventListener('click', () => {
  player.stop();
  overlay.textContent = '已停止';
  overlay.classList.remove('hidden');
});

let muted = true;

function renderMute(): void {
  $('#mute').textContent = muted ? '取消静音' : '静音';
}

$('#mute').addEventListener('click', () => {
  muted = !muted;
  player.setMuted(muted);
  renderMute();

// Independent 1 kHz beep: verifies speakers/browser audio without the stream.
$('#tone').addEventListener('click', async () => {
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) {
    appendLog('error', 'AudioContext is not available');
    return;
  }
  const ctx = new Ctor();
  await ctx.resume();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.value = 1000;
  gain.gain.value = 0.15;
  osc.connect(gain).connect(ctx.destination);
  osc.start();
  osc.stop(ctx.currentTime + 0.8);
  appendLog('info', '1 kHz test tone played (0.8s)');
  window.setTimeout(() => void ctx.close(), 1200);
});
});

$('#volume').addEventListener('input', (event) => {
  const value = Number((event.target as HTMLInputElement).value);
  player.setVolume(value);
  if (value > 0 && muted) {
    muted = false;
    player.setMuted(false);
    renderMute();

// Independent 1 kHz beep: verifies speakers/browser audio without the stream.
$('#tone').addEventListener('click', async () => {
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) {
    appendLog('error', 'AudioContext is not available');
    return;
  }
  const ctx = new Ctor();
  await ctx.resume();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.value = 1000;
  gain.gain.value = 0.15;
  osc.connect(gain).connect(ctx.destination);
  osc.start();
  osc.stop(ctx.currentTime + 0.8);
  appendLog('info', '1 kHz test tone played (0.8s)');
  window.setTimeout(() => void ctx.close(), 1200);
});
  }
});

renderMute();

// Independent 1 kHz beep: verifies speakers/browser audio without the stream.
$('#tone').addEventListener('click', async () => {
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) {
    appendLog('error', 'AudioContext is not available');
    return;
  }
  const ctx = new Ctor();
  await ctx.resume();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.value = 1000;
  gain.gain.value = 0.15;
  osc.connect(gain).connect(ctx.destination);
  osc.start();
  osc.stop(ctx.currentTime + 0.8);
  appendLog('info', '1 kHz test tone played (0.8s)');
  window.setTimeout(() => void ctx.close(), 1200);
});

decoder.addEventListener('change', () => {
  player.setDecoderMode(decoder.value as 'auto' | 'mse' | 'webcodecs' | 'software' | 'native');
  appendLog('info', `decoder preference: ${decoder.value} (applies on next load)`);
});

$('#fallback').addEventListener('change', (event) => {
  player.setNativeFallback((event.target as HTMLInputElement).checked);
});

$('#softDecode').addEventListener('change', (event) => {
  player.setSoftDecode((event.target as HTMLInputElement).checked);
});

appendLog('info', 'FluxKit demo ready — paste a stream URL or pick a preset');
