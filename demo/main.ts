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
  transport: {},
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
  const message = err instanceof Error ? `${(err as { code?: string }).code ?? 'ERROR'}: ${err.message}` : String(err);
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

$('#volume').addEventListener('input', (event) => {
  player.setVolume(Number((event.target as HTMLInputElement).value));
});

decoder.addEventListener('change', () => {
  player.setDecoderMode(decoder.value as 'auto' | 'mse' | 'webcodecs' | 'native');
  appendLog('info', `decoder preference: ${decoder.value} (applies on next load)`);
});

$('#fallback').addEventListener('change', (event) => {
  player.setNativeFallback((event.target as HTMLInputElement).checked);
});

const rtspGateway = $('#rtspGateway') as HTMLInputElement;
const rtmpGateway = $('#rtmpGateway') as HTMLInputElement;
for (const input of [rtspGateway, rtmpGateway]) {
  input.addEventListener('change', () => {
    player.setTransport({
      rtspGateway: rtspGateway.value.trim() || undefined,
      rtmpGateway: rtmpGateway.value.trim() || undefined,
    });
  });
}

appendLog('info', 'FluxKit demo ready — paste a stream URL or pick a preset');
