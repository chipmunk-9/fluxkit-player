/**
 * Built-in overlay control bar.
 *
 * Enabled with `new FluxKit(el, { controls: true })`. Framework-free: it only
 * touches the container it is given and the public player API.
 */
import type { FluxKit } from '../player';

export interface ControlBarOptions {
  autoHide: number;
  screenshot: boolean;
  record: boolean;
  fullscreen: boolean;
  downloadName: string;
}

const ICONS = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.14v13.72c0 .8.86 1.3 1.55.9l11.02-6.86a1.05 1.05 0 0 0 0-1.8L9.55 4.24A1.05 1.05 0 0 0 8 5.14Z"/></svg>',
  pause:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4.5" width="4" height="15" rx="1"/><rect x="14" y="4.5" width="4" height="15" rx="1"/></svg>',
  stop: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  volume:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5v5h3.2l4.3 3.4V6.1L7.2 9.5H4Zm11.1-2.1a1 1 0 0 1 1.4 1.4 4.4 4.4 0 0 1 0 6.4 1 1 0 1 1-1.4-1.4 2.4 2.4 0 0 0 0-3.6 1 1 0 0 1 0-2.8Z"/></svg>',
  muted:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5v5h3.2l4.3 3.4V6.1L7.2 9.5H4Zm11.3 1 1.8-1.8 1.4 1.4-1.8 1.8 1.8 1.8-1.4 1.4-1.8-1.8-1.8 1.8-1.4-1.4 1.8-1.8-1.8-1.8 1.4-1.4 1.8 1.8Z"/></svg>',
  camera:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4 7.7 6H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-2.7L15 4H9Zm3 4.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9Zm0 2a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z"/></svg>',
  record: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="6"/></svg>',
  recordStop:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>',
  fullscreen:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h6v2H6v4H4V4Zm10 0h6v6h-2V6h-4V4ZM4 14h2v4h4v2H4v-6Zm14 0h2v6h-6v-2h4v-4Z"/></svg>',
  pip: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h18a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm1 2v10h16V7H4Zm9 4h5v5h-5v-5Z"/></svg>',
  exitFullscreen:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4h2v5H6V7h3V4Zm4 0h2v3h3v2h-5V4ZM6 15h5v5H9v-3H6v-2Zm8 0h5v2h-3v3h-2v-5Z"/></svg>',
  chevron:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.4 9.3a1 1 0 0 1 1.4 0L12 12.5l3.2-3.2a1 1 0 1 1 1.4 1.4l-3.9 3.9a1 1 0 0 1-1.4 0L7.4 10.7a1 1 0 0 1 0-1.4Z"/></svg>',
} as const;

const STYLE_ID = 'fluxkit-controls-style';

function injectStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.fk-controls{position:absolute;left:0;right:0;bottom:0;z-index:30;box-sizing:border-box;padding:34px 12px 10px;background:linear-gradient(to top,rgba(4,7,12,.82),rgba(4,7,12,.4) 55%,rgba(4,7,12,0));color:#fff;font:12px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;user-select:none;transition:opacity .2s ease;outline:none}
.fk-controls[data-visible="false"]{opacity:0;pointer-events:none}
.fk-controls:focus-visible{box-shadow:inset 0 0 0 2px rgba(91,140,255,.7)}
.fk-progress{position:relative;height:4px;border-radius:999px;background:rgba(255,255,255,.22);cursor:pointer;touch-action:none}
.fk-controls.fk-is-live .fk-progress{cursor:default}
.fk-buffer,.fk-played{position:absolute;top:0;bottom:0;left:0;height:100%;border-radius:999px}
.fk-buffer{background:rgba(255,255,255,.3)}
.fk-played{background:#5b8cff}
.fk-thumb{position:absolute;top:50%;left:0;width:11px;height:11px;border-radius:50%;background:#fff;transform:translate(-50%,-50%);box-shadow:0 0 0 2px rgba(91,140,255,.65);pointer-events:none}
.fk-controls.fk-is-live .fk-thumb{display:none}
.fk-row{display:flex;align-items:center;gap:6px;margin-top:8px}
.fk-btn{width:30px;height:30px;display:grid;place-items:center;padding:0;border:0;border-radius:8px;background:transparent;color:#fff;cursor:pointer;flex:none}
.fk-btn:hover{background:rgba(255,255,255,.13)}
.fk-btn:focus-visible{outline:2px solid #5b8cff;outline-offset:1px}
.fk-btn svg{width:18px;height:18px;fill:currentColor;display:block}
.fk-btn.fk-rec{color:#ff5c7a}
.fk-controls.fk-recording .fk-rec{background:rgba(255,92,122,.16)}
.fk-time{white-space:nowrap;font-variant-numeric:tabular-nums;color:rgba(255,255,255,.88);margin:0 4px}
.fk-live{display:none;align-items:center;gap:5px;font-size:10px;font-weight:700;letter-spacing:.7px;color:#ff5c7a;margin-left:2px;padding:2px 4px;border:0;background:transparent;border-radius:4px;cursor:pointer;font-family:inherit}
.fk-live:hover{background:rgba(255,92,122,.14)}
.fk-controls.fk-is-live .fk-live{display:inline-flex}
.fk-live::before{content:"";width:6px;height:6px;border-radius:50%;background:#ff5c7a}
.fk-rec-time{display:none;color:#ff5c7a;font-variant-numeric:tabular-nums;font-size:11px}
.fk-controls.fk-recording .fk-rec-time{display:inline}
.fk-volume{display:flex;align-items:center;gap:3px}
.fk-volume input{width:70px;accent-color:#5b8cff;height:14px;cursor:pointer}
.fk-spacer{flex:1}
.fk-rate-wrap{position:relative;flex:none}
.fk-rate-btn{height:28px;display:inline-flex;align-items:center;gap:4px;padding:0 8px 0 10px;border:1px solid rgba(255,255,255,.16);border-radius:8px;background:rgba(255,255,255,.06);color:rgba(255,255,255,.92);font:600 11px/1 inherit;letter-spacing:.2px;cursor:pointer;outline:none;transition:background .15s ease,border-color .15s ease}
.fk-rate-btn:hover{background:rgba(255,255,255,.13);border-color:rgba(255,255,255,.26)}
.fk-rate-btn:focus-visible{outline:2px solid #5b8cff;outline-offset:1px}
.fk-rate-btn svg{width:12px;height:12px;fill:currentColor;opacity:.62;transition:transform .15s ease}
.fk-rate-btn[aria-expanded="true"]{background:rgba(255,255,255,.14);border-color:rgba(255,255,255,.28)}
.fk-rate-btn[aria-expanded="true"] svg{transform:rotate(180deg)}
.fk-rate-menu{position:absolute;right:0;bottom:calc(100% + 8px);z-index:50;display:none;min-width:88px;padding:4px;border:1px solid rgba(255,255,255,.14);border-radius:10px;background:rgba(18,23,34,.96);box-shadow:0 12px 32px rgba(0,0,0,.48);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px)}
.fk-rate-menu[data-open="true"]{display:block;animation:fk-menu-in .12s ease-out}
.fk-rate-item{display:flex;align-items:center;justify-content:space-between;width:100%;padding:7px 8px;border:0;border-radius:6px;background:transparent;color:rgba(255,255,255,.82);font:11px/1 inherit;text-align:left;cursor:pointer;outline:none}
.fk-rate-item:hover,.fk-rate-item:focus-visible{background:rgba(255,255,255,.12);color:#fff}
.fk-rate-item[aria-checked="true"]{color:#fff;font-weight:700}
.fk-rate-item[aria-checked="true"]::after{content:"";width:5px;height:9px;margin-left:10px;border:solid #5b8cff;border-width:0 2px 2px 0;transform:rotate(45deg)}
@keyframes fk-menu-in{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:none}}
.fk-spinner{position:absolute;inset:0;display:none;place-items:center;z-index:26;pointer-events:none}
.fk-spinner[data-show="true"]{display:grid}
.fk-spinner::after{content:"";width:34px;height:34px;border-radius:50%;border:3px solid rgba(255,255,255,.22);border-top-color:#fff;animation:fk-spin .8s linear infinite}
@keyframes fk-spin{to{transform:rotate(360deg)}}
.fk-toast{position:absolute;left:50%;bottom:78px;transform:translateX(-50%);max-width:82%;display:none;z-index:40;padding:8px 12px;border-radius:8px;background:rgba(18,23,34,.94);color:#ffd7de;font-size:12px;line-height:1.45;box-shadow:0 8px 24px rgba(0,0,0,.35);white-space:pre-wrap;word-break:break-word}
.fk-toast[data-show="true"]{display:block}
@media (max-width:560px){.fk-rate-wrap,.fk-pip{display:none!important}}
@media (max-width:560px){.fk-volume input{width:46px}.fk-time{font-size:11px}.fk-controls{padding-left:8px;padding-right:8px}}
@media (prefers-reduced-motion:reduce){.fk-controls{transition:none}.fk-rate-menu[data-open="true"]{animation:none}.fk-rate-btn svg{transition:none}}
`;
  document.head.appendChild(style);
}

function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '--:--';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function stamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export class ControlBar {
  private readonly root: HTMLDivElement;
  private readonly progress: HTMLDivElement;
  private readonly bufferBar: HTMLDivElement;
  private readonly playedBar: HTMLDivElement;
  private readonly thumb: HTMLDivElement;
  private readonly playButton: HTMLButtonElement;
  private readonly stopButton: HTMLButtonElement;
  private readonly muteButton: HTMLButtonElement;
  private readonly volumeInput: HTMLInputElement;
  private readonly timeLabel: HTMLSpanElement;
  private readonly recTime: HTMLSpanElement;
  private readonly shotButton: HTMLButtonElement | null = null;
  private readonly recordButton: HTMLButtonElement | null = null;
  private readonly fullscreenButton: HTMLButtonElement | null = null;
  private readonly pipButton: HTMLButtonElement | null = null;
  private readonly rateWrap: HTMLDivElement | null = null;
  private readonly rateButton: HTMLButtonElement | null = null;
  private readonly rateMenu: HTMLDivElement | null = null;
  private readonly rateItems: HTMLButtonElement[] = [];
  private rateMenuOpen = false;
  private lastRate = -1;
  private readonly spinner: HTMLDivElement;
  private readonly toast: HTMLDivElement;
  private toastTimer = 0;

  private readonly cleanups: Array<() => void> = [];
  private timer = 0;
  private hideTimer = 0;
  private dragging = false;
  private dragTimeMs = 0;
  private pendingSeekMs: number | null = null;
  private recordStartedAt = 0;
  private destroyed = false;

  constructor(
    private readonly player: FluxKit,
    private readonly container: HTMLElement,
    private readonly options: ControlBarOptions,
  ) {
    injectStyles();
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    if (!container.hasAttribute('tabindex')) container.tabIndex = 0;

    this.root = document.createElement('div');
    this.root.className = 'fk-controls';
    this.root.dataset.visible = 'true';
    this.root.innerHTML = `
      <div class="fk-progress" role="slider" tabindex="0" aria-label="播放进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
        <div class="fk-buffer"></div>
        <div class="fk-played"></div>
        <div class="fk-thumb"></div>
      </div>
      <div class="fk-row">
        <button class="fk-btn" data-action="play" aria-label="播放"></button>
        <button class="fk-btn" data-action="stop" aria-label="停止">${ICONS.stop}</button>
        <div class="fk-volume">
          <button class="fk-btn" data-action="mute" aria-label="静音"></button>
          <input type="range" min="0" max="1" step="0.01" value="1" aria-label="音量" />
        </div>
        <span class="fk-time">00:00 / --:--</span>
        <button class="fk-live" type="button" aria-label="跳到直播最新">LIVE</button>
        <span class="fk-spacer"></span>
        <span class="fk-rec-time"></span>
        <div class="fk-rate-wrap">
          <button class="fk-rate-btn" type="button" aria-haspopup="menu" aria-expanded="false" aria-label="播放速度">
            <span class="fk-rate-label">1×</span>
            ${ICONS.chevron}
          </button>
          <div class="fk-rate-menu" role="menu" aria-label="播放速度">
            <button class="fk-rate-item" type="button" role="menuitemradio" aria-checked="false" data-rate="0.5">0.5×</button>
            <button class="fk-rate-item" type="button" role="menuitemradio" aria-checked="false" data-rate="0.75">0.75×</button>
            <button class="fk-rate-item" type="button" role="menuitemradio" aria-checked="true" data-rate="1">1×</button>
            <button class="fk-rate-item" type="button" role="menuitemradio" aria-checked="false" data-rate="1.25">1.25×</button>
            <button class="fk-rate-item" type="button" role="menuitemradio" aria-checked="false" data-rate="1.5">1.5×</button>
            <button class="fk-rate-item" type="button" role="menuitemradio" aria-checked="false" data-rate="2">2×</button>
          </div>
        </div>
        ${document.pictureInPictureEnabled ? `<button class="fk-btn fk-pip" data-action="pip" aria-label="画中画">${ICONS.pip}</button>` : ''}
        ${this.options.screenshot ? `<button class="fk-btn" data-action="shot" aria-label="截图">${ICONS.camera}</button>` : ''}
        ${this.options.record ? `<button class="fk-btn fk-rec" data-action="record" aria-label="录制">${ICONS.record}</button>` : ''}
        ${this.options.fullscreen ? `<button class="fk-btn" data-action="fullscreen" aria-label="全屏">${ICONS.fullscreen}</button>` : ''}
      </div>`;
    container.appendChild(this.root);

    this.progress = this.query('.fk-progress');
    this.bufferBar = this.query('.fk-buffer');
    this.playedBar = this.query('.fk-played');
    this.thumb = this.query('.fk-thumb');
    this.playButton = this.query('[data-action="play"]');
    this.stopButton = this.query('[data-action="stop"]');
    this.muteButton = this.query('[data-action="mute"]');
    this.volumeInput = this.query('.fk-volume input');
    this.timeLabel = this.query('.fk-time');
    this.recTime = this.query('.fk-rec-time');
    this.shotButton = this.root.querySelector('[data-action="shot"]');
    this.recordButton = this.root.querySelector('[data-action="record"]');
    this.fullscreenButton = this.root.querySelector('[data-action="fullscreen"]');
    this.pipButton = this.root.querySelector('[data-action="pip"]');
    this.rateWrap = this.root.querySelector('.fk-rate-wrap');
    this.rateButton = this.root.querySelector('.fk-rate-btn');
    this.rateMenu = this.root.querySelector('.fk-rate-menu');
    if (this.rateMenu) {
      this.rateItems = [...this.rateMenu.querySelectorAll<HTMLButtonElement>('.fk-rate-item')];
    }

    this.spinner = document.createElement('div');
    this.spinner.className = 'fk-spinner';
    this.spinner.dataset.show = 'false';
    container.appendChild(this.spinner);

    this.toast = document.createElement('div');
    this.toast.className = 'fk-toast';
    this.toast.dataset.show = 'false';
    container.appendChild(this.toast);

    this.bind();
    this.updatePlayButton();
    this.updateVolume();
    this.updateProgress();
  }

  private query<T extends Element>(selector: string): T {
    const el = this.root.querySelector<T>(selector);
    if (!el) throw new Error(`FluxKit controls: missing ${selector}`);
    return el;
  }

  private bind(): void {
    const on = <K extends keyof HTMLElementEventMap>(
      target: HTMLElement | Document,
      type: K,
      handler: (event: HTMLElementEventMap[K]) => void,
      options?: AddEventListenerOptions,
    ): void => {
      target.addEventListener(type, handler as EventListener, options);
      this.cleanups.push(() => target.removeEventListener(type, handler as EventListener, options));
    };

    on(this.playButton, 'click', () => this.togglePlay());
    on(this.stopButton, 'click', () => {
      this.player.stop();
      this.updatePlayButton();
      this.updateProgress();
    });
    on(this.muteButton, 'click', () => {
      this.player.setMuted(!this.player.muted);
      this.updateVolume();
    });
    on(this.volumeInput, 'input', () => {
      const value = Number(this.volumeInput.value);
      this.player.setVolume(value);
      if (value > 0 && this.player.muted) this.player.setMuted(false);
      this.updateVolume();
    });

    // Progress: click / drag / keyboard.
    on(this.progress, 'pointerdown', (event) => this.onPointerDown(event as PointerEvent));
    on(this.progress, 'pointermove', (event) => {
      if (this.dragging) this.onPointerMove(event as PointerEvent);
    });
    on(this.progress, 'pointerup', (event) => this.onPointerUp(event as PointerEvent));
    on(this.progress, 'pointercancel', (event) => this.onPointerCancel(event as PointerEvent));
    on(this.progress, 'keydown', (event) => {
      if (this.player.isLive) return;
      const key = (event as KeyboardEvent).key;
      if (key === 'ArrowLeft') this.player.seek(Math.max(0, this.player.currentTime - 5000));
      else if (key === 'ArrowRight') this.player.seek(this.player.currentTime + 5000);
      else if (key === 'Home') this.player.seek(0);
      else if (key === 'End') this.player.seek(Math.max(0, this.player.duration - 1000));
      else return;
      event.preventDefault();
    });

    if (this.shotButton) {
      on(this.shotButton, 'click', () => void this.takeSnapshot());
    }
    if (this.recordButton) {
      on(this.recordButton, 'click', () => void this.toggleRecording());
    }
    if (this.fullscreenButton) {
      on(this.fullscreenButton, 'click', () => void this.player.toggleFullscreen());
    }
    if (this.pipButton) {
      on(this.pipButton, 'click', () => void this.player.togglePictureInPicture());
    }
    if (this.rateButton && this.rateMenu) {
      on(this.rateButton, 'click', () => this.setRateMenu(!this.rateMenuOpen));
      on(this.rateButton, 'keydown', (event) => {
        const key = (event as KeyboardEvent).key;
        if (key !== 'ArrowDown' && key !== 'ArrowUp') return;
        event.preventDefault();
        this.setRateMenu(true);
      });
      for (const item of this.rateItems) {
        on(item, 'click', () => {
          this.player.setPlaybackRate(Number(item.dataset.rate));
          this.setRateMenu(false);
          this.rateButton?.focus();
        });
      }
      on(this.rateMenu, 'keydown', (event) => this.onRateMenuKeyDown(event as KeyboardEvent));
      on(document, 'pointerdown', (event) => {
        if (!this.rateMenuOpen) return;
        if (this.rateWrap?.contains(event.target as Node)) return;
        this.setRateMenu(false);
      });
    }

    const liveButton = this.root.querySelector<HTMLButtonElement>('.fk-live');
    if (liveButton) on(liveButton, 'click', () => void this.player.seekToLive());

    const onPip = () => this.updatePipButton();
    const video = this.player.videoElement;
    video.addEventListener('enterpictureinpicture', onPip);
    video.addEventListener('leavepictureinpicture', onPip);
    this.cleanups.push(() => {
      video.removeEventListener('enterpictureinpicture', onPip);
      video.removeEventListener('leavepictureinpicture', onPip);
    });

    this.cleanups.push(
      this.player.on('play', () => {
        this.updatePlayButton();
        this.scheduleHide();
      }),
      this.player.on('pause', () => {
        this.updatePlayButton();
        this.show(false);
      }),
      this.player.on('ready', () => this.updateProgress()),
      this.player.on('metadata', () => this.updateProgress()),
      this.player.on('ended', () => {
        this.updatePlayButton();
        this.show(false);
      }),
      this.player.on('stats', () => this.updateProgress()),
      this.player.on('loading', ({ loading }) => {
        this.spinner.dataset.show = String(loading);
      }),
      this.player.on('error', (err) => this.showToast(err instanceof Error ? err.message : String(err))),
      this.player.on('reconnecting', ({ attempt, max }) =>
        this.showToast(`连接中断，正在重连 (${attempt}/${max})…`),
      ),
      this.player.on('reconnected', () => this.showToast('已重新连接')),
      this.player.on('ready', () => {
        this.pendingSeekMs = null;
        this.updateRateVisibility();
        this.updatePipButton();
        this.updateProgress();
      }),
      this.player.on('seeked', () => {
        this.pendingSeekMs = null;
        this.updateProgress();
      }),
    );

    const show = () => this.show(true);
    on(this.container, 'pointermove', show);
    on(this.container, 'pointerdown', show);
    on(this.container, 'touchstart', show as unknown as (event: Event) => void, { passive: true });
    on(this.container, 'keydown', (event) => this.onKeyDown(event as KeyboardEvent));
    on(document, 'fullscreenchange', () => this.updateFullscreenButton());

    this.timer = window.setInterval(() => {
      if (this.destroyed) return;
      this.updateProgress();
      this.updateRecordTimer();
      this.syncRate();
    }, 250);
    this.updateFullscreenButton();
  }

  private onKeyDown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement;
    if (target && /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(target.tagName)) return;
    switch (event.key) {
      case ' ':
      case 'k':
      case 'K':
        this.togglePlay();
        break;
      case 'ArrowLeft':
        void this.player.seek(Math.max(0, this.player.currentTime - 5000));
        break;
      case 'ArrowRight':
        void this.player.seek(this.player.currentTime + 5000);
        break;
      case 'm':
      case 'M':
        this.player.setMuted(!this.player.muted);
        this.updateVolume();
        break;
      case 'f':
      case 'F':
        void this.player.toggleFullscreen();
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  private togglePlay(): void {
    if (this.player.paused) void this.player.play();
    else this.player.pause();
  }

  private updatePlayButton(): void {
    const paused = this.player.paused;
    this.playButton.innerHTML = paused ? ICONS.play : ICONS.pause;
    this.playButton.setAttribute('aria-label', paused ? '播放' : '暂停');
  }

  private updateVolume(): void {
    const muted = this.player.muted;
    const volume = muted ? 0 : this.player.volume;
    this.volumeInput.value = String(volume);
    this.muteButton.innerHTML = muted || volume === 0 ? ICONS.muted : ICONS.volume;
    this.muteButton.setAttribute('aria-label', muted ? '取消静音' : '静音');
  }

  private onPointerDown(event: PointerEvent): void {
    if (this.player.isLive) return;
    const target = this.pointerToTime(event);
    if (target === null) return;
    this.dragging = true;
    this.dragTimeMs = target;
    this.progress.setPointerCapture?.(event.pointerId);
    this.updateProgress();
  }

  private onPointerMove(event: PointerEvent): void {
    if (!this.dragging) return;
    const target = this.pointerToTime(event);
    if (target === null) return;
    this.dragTimeMs = target;
    this.updateProgress();
  }

  private onPointerUp(event: PointerEvent): void {
    if (!this.dragging) return;
    this.dragging = false;
    this.releasePointer(event);
    const target = this.dragTimeMs;
    this.pendingSeekMs = target;
    void this.player.seek(target).catch(() => {
      this.pendingSeekMs = null;
      this.updateProgress();
    });
    this.updateProgress();
  }

  private onPointerCancel(event: PointerEvent): void {
    if (!this.dragging) return;
    this.dragging = false;
    this.pendingSeekMs = null;
    this.releasePointer(event);
    this.updateProgress();
  }

  private releasePointer(event: PointerEvent): void {
    try {
      this.progress.releasePointerCapture?.(event.pointerId);
    } catch {
      // ignore
    }
  }

  private pointerToTime(event: PointerEvent): number | null {
    const duration = this.player.duration;
    if (!Number.isFinite(duration) || duration <= 0) return null;
    const rect = this.progress.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width)));
    return ratio * duration;
  }

  private bufferedEndMs(): number {
    try {
      const buffered = this.player.videoElement.buffered;
      let end = 0;
      for (let i = 0; i < buffered.length; i++) end = Math.max(end, buffered.end(i));
      return end * 1000;
    } catch {
      return 0;
    }
  }

  private updateProgress(): void {
    const duration = this.player.duration;
    const live = this.player.isLive || !Number.isFinite(duration) || duration <= 0;
    this.root.classList.toggle('fk-is-live', live);

    if (live) {
      this.playedBar.style.width = '100%';
      this.bufferBar.style.width = '100%';
      this.thumb.style.left = '100%';
      this.timeLabel.textContent = formatTime(this.player.currentTime);
      this.progress.setAttribute('aria-disabled', 'true');
      this.progress.setAttribute('aria-valuenow', '100');
      return;
    }

    const now = this.dragging ? this.dragTimeMs : (this.pendingSeekMs ?? this.player.currentTime);
    const ratio = Math.min(1, Math.max(0, now / duration));
    this.playedBar.style.width = `${ratio * 100}%`;
    this.thumb.style.left = `${ratio * 100}%`;
    const buffered = Math.min(1, Math.max(0, this.bufferedEndMs() / duration));
    this.bufferBar.style.width = `${buffered * 100}%`;
    this.timeLabel.textContent = `${formatTime(now)} / ${formatTime(duration)}`;
    this.progress.setAttribute('aria-disabled', 'false');
    this.progress.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
  }

  private async takeSnapshot(): Promise<void> {
    try {
      const blob = await this.player.snapshot();
      download(blob, `${this.options.downloadName}-${stamp()}.png`);
    } catch (err) {
      console.error('[fluxkit] snapshot failed', err);
    }
  }

  private async toggleRecording(): Promise<void> {
    try {
      if (this.player.isRecording) {
        const blob = await this.player.stopRecording();
        if (blob) {
          const extension = blob.type.includes('mp4') ? 'mp4' : 'webm';
          download(blob, `${this.options.downloadName}-${stamp()}.${extension}`);
        }
        this.updateRecordButton();
        return;
      }
      this.player.startRecording();
      this.recordStartedAt = Date.now();
      this.updateRecordButton();
    } catch (err) {
      console.error('[fluxkit] recording failed', err);
    }
  }

  private updateRecordButton(): void {
    const recording = this.player.isRecording;
    this.root.classList.toggle('fk-recording', recording);
    if (this.recordButton) {
      this.recordButton.innerHTML = recording ? ICONS.recordStop : ICONS.record;
      this.recordButton.setAttribute('aria-label', recording ? '停止录制' : '录制');
    }
    this.updateRecordTimer();
  }

  private updateRecordTimer(): void {
    if (!this.player.isRecording) {
      this.recTime.textContent = '';
      return;
    }
    const seconds = Math.floor((Date.now() - this.recordStartedAt) / 1000);
    this.recTime.textContent = `REC ${formatTime(seconds * 1000)}`;
  }

  private setRateMenu(open: boolean): void {
    if (!this.rateMenu || !this.rateButton) return;
    this.rateMenuOpen = open;
    this.rateMenu.dataset.open = String(open);
    this.rateButton.setAttribute('aria-expanded', String(open));
    if (open) {
      this.show(false);
      this.syncRate();
      const selected =
        this.rateItems.find((item) => item.getAttribute('aria-checked') === 'true') ?? this.rateItems[0];
      selected?.focus();
      return;
    }
    if (!this.player.paused) this.scheduleHide();
  }

  private onRateMenuKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      this.setRateMenu(false);
      this.rateButton?.focus();
      return;
    }
    if (event.key === 'Tab') {
      this.setRateMenu(false);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = this.rateItems.indexOf(document.activeElement as HTMLButtonElement);
    const last = this.rateItems.length - 1;
    let next = index;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = last;
    else if (event.key === 'ArrowDown') next = index >= last ? 0 : index + 1;
    else next = index <= 0 ? last : index - 1;
    this.rateItems[next]?.focus();
  }

  private syncRate(): void {
    const rate = this.player.playbackRate;
    if (rate === this.lastRate) return;
    this.lastRate = rate;
    const label = this.rateButton?.querySelector('.fk-rate-label');
    if (label) label.textContent = `${rate}×`;
    for (const item of this.rateItems) {
      item.setAttribute('aria-checked', String(Number(item.dataset.rate) === rate));
    }
  }

  private updateRateVisibility(): void {
    if (!this.rateWrap) return;
    const mode = this.player.decoderMode;
    const allowed = mode !== 'none';
    this.rateWrap.style.display = allowed ? '' : 'none';
    if (this.pipButton) this.pipButton.style.display = allowed ? '' : 'none';
    if (!allowed) this.setRateMenu(false);
    this.syncRate();
  }

  private updatePipButton(): void {
    if (!this.pipButton) return;
    const active = !!document.pictureInPictureElement;
    this.pipButton.innerHTML = ICONS.pip;
    this.pipButton.setAttribute('aria-label', active ? '退出画中画' : '画中画');
    this.pipButton.style.opacity = active ? '0.65' : '';
  }

  private showToast(message: string): void {
    this.toast.textContent = message;
    this.toast.dataset.show = 'true';
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toast.dataset.show = 'false';
    }, 5000);
  }

  private updateFullscreenButton(): void {
    if (!this.fullscreenButton) return;
    const fullscreen = document.fullscreenElement === this.container;
    this.fullscreenButton.innerHTML = fullscreen ? ICONS.exitFullscreen : ICONS.fullscreen;
    this.fullscreenButton.setAttribute('aria-label', fullscreen ? '退出全屏' : '全屏');
  }

  private show(schedule: boolean): void {
    this.root.dataset.visible = 'true';
    if (this.hideTimer) window.clearTimeout(this.hideTimer);
    this.hideTimer = 0;
    if (schedule) this.scheduleHide();
  }

  private scheduleHide(): void {
    if (this.hideTimer) window.clearTimeout(this.hideTimer);
    if (this.player.paused || this.rateMenuOpen) return;
    this.hideTimer = window.setTimeout(() => {
      if (this.dragging || this.player.paused || this.rateMenuOpen) return;
      this.root.dataset.visible = 'false';
    }, this.options.autoHide);
  }

  destroy(): void {
    this.destroyed = true;
    if (this.timer) window.clearInterval(this.timer);
    if (this.hideTimer) window.clearTimeout(this.hideTimer);
    for (const cleanup of this.cleanups) cleanup();
    this.cleanups.length = 0;
    this.spinner.remove();
    this.toast.remove();
    this.root.remove();
  }
}
