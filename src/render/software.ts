/**
 * WASM software renderer.
 *
 * Decodes H.265 (libde265) or H.264 (h264bsd/OpenH264) on the CPU, converts
 * YUV420 to RGB on the GPU (WebGL) and presents frames against the audio clock.
 * This is the last-resort path for browsers without a platform HEVC decoder.
 */
import type { AudioTrack, Renderer, RendererStats, Sample, Track, VideoTrack } from '../types';
import { FluxKitError } from '../types';
import { avccToAnnexB } from '../codec/h264';
import { AudioOutput } from './audio';
import { createSoftwareDecoder, type SoftFrame, type SoftVideoDecoder } from '../soft';
import type { SoftLoaders } from '../soft';
import type { SoftWorkerResponse } from '../soft/worker-protocol';
import { planLiveResync } from './backlog';

/** A live software decoder this far behind the clock is resynced at a keyframe. */
const LIVE_RESYNC_LAG_SECONDS = 1;

export interface SoftwareOptions {
  fit: 'contain' | 'cover' | 'fill';
  live: boolean;
  volume: number;
  maxDecodeAhead: number;
  dropLateFrames: boolean;
  loaders?: SoftLoaders;
  /** Worker URL or factory for off-main-thread decode. */
  worker?: string | (() => Worker);
  modules?: { avc?: string; openh264?: string; hevc?: string };
  onError?: (err: Error) => void;
  onWarning?: (message: string) => void;
  onFirstFrame?: (width: number, height: number) => void;
}

interface PendingAccessUnit {
  annexB: Uint8Array;
  ptsUs: number;
  keyframe: boolean;
}

interface PresentItem {
  ptsUs: number;
  frame?: SoftFrame;
  bitmap?: ImageBitmap;
}

interface GlState {
  gl: WebGLRenderingContext;
  program: WebGLProgram;
  quad: WebGLBuffer;
  textures: [WebGLTexture, WebGLTexture, WebGLTexture];
  uniforms: {
    texRange: WebGLUniformLocation;
    y: WebGLUniformLocation;
    u: WebGLUniformLocation;
    v: WebGLUniformLocation;
  };
}

const VERTEX_SHADER = `
attribute vec2 aPos;
uniform vec4 uTexRange;
varying vec2 vTex;
void main() {
  vTex = mix(uTexRange.xy, uTexRange.zw, aPos * 0.5 + 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `
precision mediump float;
varying vec2 vTex;
uniform sampler2D uY;
uniform sampler2D uU;
uniform sampler2D uV;
void main() {
  vec2 uv = vec2(vTex.x, 1.0 - vTex.y);
  float y = texture2D(uY, uv).r;
  float u = texture2D(uU, uv).r - 0.5;
  float v = texture2D(uV, uv).r - 0.5;
  y = 1.164 * (y - 0.0625);
  gl_FragColor = vec4(y + 1.596 * v, y - 0.813 * v - 0.391 * u, y + 2.018 * u, 1.0);
}`;

export class SoftwareRenderer implements Renderer {
  readonly mode = 'software' as const;

  private decoder: SoftVideoDecoder | null = null;
  private videoTrack: VideoTrack | null = null;
  private readonly audio: AudioOutput;
  private readonly canvas: HTMLCanvasElement;

  private backlog: PendingAccessUnit[] = [];
  private present: PresentItem[] = [];
  private decoding = false;
  private rafId = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private paused = false;
  private anchored = false;
  private anchorMedia = 0;
  private rate = 1;
  private anchorWall = 0;

  private decoded = 0;
  private dropped = 0;
  private firstFrameReported = false;
  private destroyed = false;
  private ended = false;

  private gl: GlState | null = null;
  private glFailed = false;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private tmpCanvas: HTMLCanvasElement | null = null;
  private tmpCtx: CanvasRenderingContext2D | null = null;
  private imageData: ImageData | null = null;
  private resizeObserver: ResizeObserver | null = null;

  private worker: Worker | null = null;
  private workerReady = false;
  private workerName = '';
  private workerInFlight = 0;
  private workerMaxInFlight = 4;
  private workerId = 0;
  private workerFlushPending = false;
  private workerFlushId = 0;

  private lastDecodedPtsUs = -1;
  private dropBeforeUs = 0;
  private awaitingKeyframe = false;

  constructor(
    private readonly options: SoftwareOptions,
    canvas: HTMLCanvasElement,
  ) {
    this.canvas = canvas;
    this.audio = new AudioOutput({ volume: options.volume, onError: options.onError });
  }

  get stats(): RendererStats {
    return {
      decodedVideoFrames: this.decoded,
      droppedVideoFrames: this.dropped,
      decodedAudioFrames: this.audio.decodedFrames,
      audioPeak: this.audio.peak,
      audioState: this.audio.state,
      audioVolume: this.audio.volumeLevel,
      audioPath: this.audio.configured ? 'webaudio' : 'none',
    };
  }

  get currentTime(): number {
    return this.anchored ? this.mediaTime() : 0;
  }

  get framesPending(): number {
    return (
      this.present.length +
      this.backlog.length +
      (this.decoding ? 1 : 0) +
      this.workerInFlight +
      (this.workerFlushPending ? 1 : 0)
    );
  }

  get usingWorker(): boolean {
    return this.worker !== null;
  }

  get backlogSeconds(): number {
    const last =
      this.backlog.length > 0
        ? this.backlog[this.backlog.length - 1].ptsUs
        : this.present.length > 0
          ? this.present[this.present.length - 1].ptsUs
          : 0;
    return last > 0 ? Math.max(0, last / 1e6 - this.mediaTime()) : 0;
  }

  get decoderName(): string {
    return this.workerName || this.decoder?.name || 'none';
  }

  captureStream(): MediaStream | null {
    const canvas = this.canvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream };
    return typeof canvas.captureStream === 'function' ? canvas.captureStream(30) : null;
  }

  captureAudioStream(): MediaStream | null {
    return this.audio.captureStream();
  }

  async attach(tracks: Track[]): Promise<void> {
    const video = tracks.find((t): t is VideoTrack => t.kind === 'video');
    if (video && !this.decoder && !this.worker) {
      this.videoTrack = video;
      let workerReady = false;
      if (this.options.worker) workerReady = await this.initWorker(video);
      if (!workerReady) {
        this.decoder = await createSoftwareDecoder(video, this.options.loaders);
      }
      this.resize();
      this.observeResize();
    }
    const audio = tracks.find((t): t is AudioTrack => t.kind === 'audio');
    if (audio && !this.audio.configured) this.audio.configure(audio);
  }

  private async initWorker(track: VideoTrack): Promise<boolean> {
    let worker: Worker | null = null;
    try {
      const spec = this.options.worker!;
      worker = typeof spec === 'function' ? spec() : new Worker(spec, { type: 'module' });
      const name = await new Promise<string>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('soft worker init timeout')), 8000);
        worker!.onerror = (event: ErrorEvent) => {
          window.clearTimeout(timer);
          reject(new Error(event.message || 'soft worker error'));
        };
        worker!.onmessage = (event: MessageEvent) => {
          const message = event.data as SoftWorkerResponse;
          if (message.type === 'ready') {
            window.clearTimeout(timer);
            resolve(message.name);
          } else if (message.type === 'error') {
            window.clearTimeout(timer);
            reject(new Error(message.message));
          }
        };
        const codecPrivate = track.codecPrivate.slice();
        worker!.postMessage(
          {
            type: 'init',
            track: { ...track, codecPrivate },
            modules: this.options.modules,
          },
          [codecPrivate.buffer as ArrayBuffer],
        );
      });

      worker.onmessage = (event: MessageEvent) => this.onWorkerMessage(event.data as SoftWorkerResponse);
      worker.onerror = (event: ErrorEvent) => {
        this.options.onError?.(new Error(event.message || 'soft worker error'));
      };
      this.worker = worker;
      this.workerReady = true;
      this.workerName = name;
      console.info(`[fluxkit] software decode worker: ${name}`);
      return true;
    } catch (err) {
      worker?.terminate();
      console.warn('[fluxkit] software worker unavailable, falling back to the main thread', err);
      return false;
    }
  }

  private onWorkerMessage(message: SoftWorkerResponse): void {
    if (message.type === 'frames') {
      const isFlush = this.workerFlushPending && message.id === this.workerFlushId;
      if (isFlush) this.workerFlushPending = false;
      else this.workerInFlight = Math.max(0, this.workerInFlight - 1);

      for (const frame of message.frames) {
        if (frame.ptsUs < this.dropBeforeUs) {
          frame.bitmap.close();
          this.dropped++;
          continue;
        }
        this.decoded++;
        this.present.push({ ptsUs: frame.ptsUs, bitmap: frame.bitmap });
        if (frame.ptsUs > this.lastDecodedPtsUs) this.lastDecodedPtsUs = frame.ptsUs;
      }
      if (this.present.length > 1) this.present.sort((a, b) => a.ptsUs - b.ptsUs);
      if (!this.anchored && this.present.length > 0) {
        this.anchored = true;
        this.anchorMedia = this.present[0].ptsUs / 1e6;
        this.anchorWall = performance.now();
      }
      this.startRaf();
      this.pumpWorker();
      return;
    }
    if (message.type === 'warning') {
      if (this.workerFlushPending && message.id === this.workerFlushId) {
        this.workerFlushPending = false;
      } else {
        this.workerInFlight = Math.max(0, this.workerInFlight - 1);
      }
      this.options.onWarning?.(`video decode failed: ${message.message}; waiting for keyframe`);
      this.dropBeforeUs = this.lastDecodedPtsUs + 1;
      return;
    }
    if (message.type === 'error') {
      if (this.workerFlushPending && message.id === this.workerFlushId) {
        this.workerFlushPending = false;
      } else {
        this.workerInFlight = Math.max(0, this.workerInFlight - 1);
      }
      this.options.onError?.(new Error(message.message));
    }
  }

  private pumpWorker(): void {
    const worker = this.worker;
    if (!worker || !this.workerReady || this.paused || this.destroyed) return;
    if (this.present.length >= this.options.maxDecodeAhead) return;

    while (this.workerInFlight < this.workerMaxInFlight && this.backlog.length > 0) {
      const next = this.backlog.shift()!;
      const id = ++this.workerId;
      this.workerInFlight++;
      worker.postMessage(
        { type: 'decode', id, data: next.annexB, ptsUs: next.ptsUs, keyframe: next.keyframe },
        [next.annexB.buffer as ArrayBuffer],
      );
    }
  }

  write(track: Track, samples: Sample[]): void {
    if (this.destroyed || samples.length === 0) return;

    if (track.kind === 'video') {
      if (!this.decoder && !this.worker) return;
      for (const sample of samples) {
        if (this.awaitingKeyframe) {
          if (!sample.keyframe) continue;
          this.awaitingKeyframe = false;
        }
        this.backlog.push({
          annexB: avccToAnnexB(sample.data),
          ptsUs: Math.round((sample.pts * 1e6) / track.timescale),
          keyframe: sample.keyframe,
        });
      }
      this.maybeResync();
      if (this.worker) this.pumpWorker();
      else this.scheduleDecode();
      return;
    }

    this.audio.write(samples);
  }

  private scheduleDecode(): void {
    if (this.worker || this.decoding || this.destroyed || this.paused || !this.decoder) return;
    if (this.present.length >= this.options.maxDecodeAhead) return;
    if (this.backlog.length === 0) return;
    this.decoding = true;
    this.timer = setTimeout(this.decodeStep, 0);
  }

  private decodeStep = async (): Promise<void> => {
    this.timer = null;
    if (this.destroyed || this.paused || !this.decoder) {
      this.decoding = false;
      return;
    }
    if (this.present.length >= this.options.maxDecodeAhead) {
      this.decoding = false;
      return;
    }

    const next = this.backlog.shift();
    if (!next) {
      this.decoding = false;
      return;
    }

    let frames: SoftFrame[] = [];
    try {
      frames = await this.decoder.decode(next.annexB, next.ptsUs, next.keyframe);
    } catch (err) {
      // A corrupt/skipped access unit must not stop playback or black out the
      // canvas. Drop the backlog and wait for the next keyframe.
      const message = err instanceof Error ? err.message : String(err);
      this.options.onWarning?.(`video decode failed: ${message}; waiting for keyframe`);
      this.decoder.reset?.();
      this.awaitingKeyframe = true;
      this.backlog = [];
      for (const item of this.present) item.bitmap?.close();
      this.present = [];
    }
    this.decoding = false;
    if (this.destroyed) return;

    for (const frame of frames) {
      if (frame.ptsUs < this.dropBeforeUs) {
        this.dropped++;
        continue;
      }
      this.decoded++;
      this.present.push({ ptsUs: frame.ptsUs, frame });
      if (frame.ptsUs > this.lastDecodedPtsUs) this.lastDecodedPtsUs = frame.ptsUs;
    }
    // libde265 can hand frames back in decode order; the presenter needs
    // presentation order.
    if (this.present.length > 1) this.present.sort((a, b) => a.ptsUs - b.ptsUs);
    if (!this.anchored && this.present.length > 0) {
      this.anchored = true;
      this.anchorMedia = this.present[0].ptsUs / 1e6;
      this.anchorWall = performance.now();
    }

    if (this.present.length < this.options.maxDecodeAhead) this.scheduleDecode();
    this.startRaf();
  };

  /**
   * Resync a live stream that has fallen behind. Only whole GOPs are dropped:
   * the software decoder cannot resume in the middle of an inter-frame chain.
   */
  private maybeResync(): void {
    if (!this.options.live || !this.anchored || this.destroyed || this.lastDecodedPtsUs < 0) return;
    const now = this.mediaTime();
    if (now - this.lastDecodedPtsUs / 1e6 <= LIVE_RESYNC_LAG_SECONDS) return;

    const plan = planLiveResync(this.backlog, now);
    if (plan.cut === 0 && !plan.awaitingKeyframe) return;

    if (plan.cut > 0) this.backlog.splice(0, plan.cut);
    this.awaitingKeyframe = plan.awaitingKeyframe;
    this.dropBeforeUs = Math.round((now - 0.2) * 1e6);

    const kept: PresentItem[] = [];
    for (const item of this.present) {
      if (item.ptsUs >= this.dropBeforeUs) kept.push(item);
      else {
        item.bitmap?.close();
        this.dropped++;
      }
    }
    this.present = kept;
  }

  private mediaTime(): number {
    const audioClock = this.audio.clock;
    if (audioClock !== null) return audioClock;
    return this.anchorMedia + ((performance.now() - this.anchorWall) / 1000) * this.rate;
  }

  private startRaf(): void {
    if (this.rafId !== 0 || this.paused || this.destroyed) return;
    this.rafId = requestAnimationFrame(this.tick);
  }

  private tick = (): void => {
    this.rafId = 0;
    if (this.paused || this.destroyed) return;
    if (!this.anchored) {
      this.startRaf();
      return;
    }

    if (this.options.live) this.maybeResync();
    const now = this.mediaTime();
    let picked: PresentItem | null = null;
    while (this.present.length > 0 && this.present[0].ptsUs / 1e6 <= now + 0.005) {
      if (picked) {
        picked.bitmap?.close();
        if (this.options.dropLateFrames) this.dropped++;
      }
      picked = this.present.shift()!;
    }
    if (picked) {
      if (picked.bitmap) this.renderBitmap(picked.bitmap);
      else if (picked.frame) this.render(picked.frame);
    }

    if (this.worker) this.pumpWorker();
    else this.scheduleDecode();
    if (this.present.length > 0 || this.backlog.length > 0) this.rafId = requestAnimationFrame(this.tick);
  };

  /* ---------------------------------------------------------------- */
  /* Rendering                                                         */
  /* ---------------------------------------------------------------- */

  private resize(): void {
    const parent = this.canvas.parentElement;
    const width = parent?.clientWidth || this.videoTrack?.width || 640;
    const height = parent?.clientHeight || this.videoTrack?.height || 360;
    const dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
    const cw = Math.max(1, Math.round(width * dpr));
    const ch = Math.max(1, Math.round(height * dpr));
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw;
      this.canvas.height = ch;
    }
  }

  private observeResize(): void {
    if (this.resizeObserver || typeof ResizeObserver === 'undefined') return;
    const parent = this.canvas.parentElement;
    if (!parent) return;
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(parent);
  }

  private renderBitmap(bitmap: ImageBitmap): void {
    const width = bitmap.width;
    const height = bitmap.height;
    if (!this.firstFrameReported && width > 0 && height > 0) {
      this.firstFrameReported = true;
      this.options.onFirstFrame?.(width, height);
    }
    this.resize();
    if (!this.ctx2d) this.ctx2d = this.canvas.getContext('2d');
    const ctx = this.ctx2d;
    if (!ctx) {
      bitmap.close();
      return;
    }

    const cw = this.canvas.width;
    const ch = this.canvas.height;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, cw, ch);

    let dw = cw;
    let dh = ch;
    if (this.options.fit === 'contain') {
      const ratio = Math.min(cw / width, ch / height);
      dw = width * ratio;
      dh = height * ratio;
    } else if (this.options.fit === 'cover') {
      const ratio = Math.max(cw / width, ch / height);
      dw = width * ratio;
      dh = height * ratio;
    }
    ctx.drawImage(bitmap, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
    bitmap.close();
  }

  private render(frame: SoftFrame): void {
    if (!this.firstFrameReported) {
      this.firstFrameReported = true;
      this.options.onFirstFrame?.(frame.crop.width, frame.crop.height);
    }
    this.resize();
    if (!this.gl && !this.glFailed) this.initGl();
    if (this.gl) this.renderGl(frame);
    else this.render2d(frame);
  }

  private initGl(): void {
    try {
      const gl = this.canvas.getContext('webgl', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: true,
        desynchronized: true,
      }) as WebGLRenderingContext | null;
      if (!gl) {
        this.glFailed = true;
        return;
      }

      const compile = (type: number, source: string): WebGLShader => {
        const shader = gl.createShader(type)!;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
          throw new Error(`shader compile failed: ${gl.getShaderInfoLog(shader)}`);
        }
        return shader;
      };

      const program = gl.createProgram()!;
      gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX_SHADER));
      gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(`program link failed: ${gl.getProgramInfoLog(program)}`);
      }
      gl.useProgram(program);

      const texRange = gl.getUniformLocation(program, 'uTexRange');
      const y = gl.getUniformLocation(program, 'uY');
      const u = gl.getUniformLocation(program, 'uU');
      const v = gl.getUniformLocation(program, 'uV');
      if (!texRange || !y || !u || !v) throw new Error('missing uniforms');

      const quad = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const aPos = gl.getAttribLocation(program, 'aPos');
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

      const makeTexture = (unit: number): WebGLTexture => {
        const texture = gl.createTexture()!;
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return texture;
      };

      this.gl = {
        gl,
        program,
        quad,
        textures: [makeTexture(0), makeTexture(1), makeTexture(2)],
        uniforms: { texRange, y, u, v },
      };
      gl.uniform1i(y, 0);
      gl.uniform1i(u, 1);
      gl.uniform1i(v, 2);
    } catch {
      this.gl = null;
      this.glFailed = true;
    }
  }

  private uploadPlane(texture: WebGLTexture, unit: number, plane: SoftFrame['y']): void {
    const gl = this.gl!.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    let data = plane.bytes;
    if (plane.stride !== plane.width) {
      const packed = new Uint8Array(plane.width * plane.height);
      for (let row = 0; row < plane.height; row++) {
        packed.set(
          plane.bytes.subarray(row * plane.stride, row * plane.stride + plane.width),
          row * plane.width,
        );
      }
      data = packed;
    }
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.LUMINANCE,
      plane.width,
      plane.height,
      0,
      gl.LUMINANCE,
      gl.UNSIGNED_BYTE,
      data,
    );
  }

  private renderGl(frame: SoftFrame): void {
    const state = this.gl!;
    const gl = state.gl;
    const canvas = this.canvas;
    const cw = canvas.width;
    const ch = canvas.height;

    gl.viewport(0, 0, cw, ch);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const vw = frame.crop.width;
    const vh = frame.crop.height;
    let dw = cw;
    let dh = ch;
    if (this.options.fit === 'contain') {
      const ratio = Math.min(cw / vw, ch / vh);
      dw = vw * ratio;
      dh = vh * ratio;
    } else if (this.options.fit === 'cover') {
      const ratio = Math.max(cw / vw, ch / vh);
      dw = vw * ratio;
      dh = vh * ratio;
    }
    const dx = (cw - dw) / 2;
    const dy = (ch - dh) / 2;

    gl.viewport(Math.round(dx), Math.round(dy), Math.round(dw), Math.round(dh));

    gl.useProgram(state.program);
    gl.uniform4f(
      state.uniforms.texRange,
      frame.crop.left / frame.width,
      frame.crop.top / frame.height,
      (frame.crop.left + frame.crop.width) / frame.width,
      (frame.crop.top + frame.crop.height) / frame.height,
    );

    this.uploadPlane(state.textures[0], 0, frame.y);
    this.uploadPlane(state.textures[1], 1, frame.u);
    this.uploadPlane(state.textures[2], 2, frame.v);

    gl.bindBuffer(gl.ARRAY_BUFFER, state.quad);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private render2d(frame: SoftFrame): void {
    if (!this.ctx2d) {
      this.ctx2d = this.canvas.getContext('2d');
      if (!this.ctx2d) return;
    }
    const crop = frame.crop;
    const width = crop.width;
    const height = crop.height;

    if (!this.tmpCanvas || this.tmpCanvas.width !== width || this.tmpCanvas.height !== height) {
      this.tmpCanvas = document.createElement('canvas');
      this.tmpCanvas.width = width;
      this.tmpCanvas.height = height;
      this.tmpCtx = this.tmpCanvas.getContext('2d');
      this.imageData = this.tmpCtx?.createImageData(width, height) ?? null;
    }
    if (!this.tmpCtx || !this.imageData) return;

    const out = this.imageData.data;
    const { y, u, v } = frame;
    let index = 0;
    for (let row = 0; row < height; row++) {
      const lumaRow = (crop.top + row) * y.stride + crop.left;
      const chromaRow = ((crop.top + row) >> 1) * u.stride + (crop.left >> 1);
      for (let col = 0; col < width; col++) {
        const luma = y.bytes[lumaRow + col] - 16;
        const cb = u.bytes[chromaRow + (col >> 1)] - 128;
        const cr = v.bytes[chromaRow + (col >> 1)] - 128;
        const c = 1.164 * luma;
        out[index++] = Math.max(0, Math.min(255, c + 1.596 * cr));
        out[index++] = Math.max(0, Math.min(255, c - 0.813 * cr - 0.391 * cb));
        out[index++] = Math.max(0, Math.min(255, c + 2.018 * cb));
        out[index++] = 255;
      }
    }
    this.tmpCtx.putImageData(this.imageData, 0, 0);

    const ctx = this.ctx2d;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, cw, ch);

    let dw = cw;
    let dh = ch;
    if (this.options.fit === 'contain') {
      const ratio = Math.min(cw / width, ch / height);
      dw = width * ratio;
      dh = height * ratio;
    } else if (this.options.fit === 'cover') {
      const ratio = Math.max(cw / width, ch / height);
      dw = width * ratio;
      dh = height * ratio;
    }
    ctx.drawImage(this.tmpCanvas, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
  }

  /* ---------------------------------------------------------------- */
  /* Controls                                                          */
  /* ---------------------------------------------------------------- */

  setPaused(paused: boolean): void {
    if (paused === this.paused) return;
    this.paused = paused;
    this.audio.setPaused(paused);
    if (paused) {
      if (this.rafId) cancelAnimationFrame(this.rafId);
      this.rafId = 0;
      return;
    }
    this.anchored = false;
    if (this.present.length > 0) {
      this.anchored = true;
      this.anchorMedia = this.present[0].ptsUs / 1e6;
      this.anchorWall = performance.now();
    }
    if (this.worker) this.pumpWorker();
    else this.scheduleDecode();
    this.startRaf();
  }

  resumeAudio(): Promise<void> | void {
    return this.audio.resume();
  }

  setVolume(volume: number): void {
    this.audio.setVolume(volume);
  }

  setPlaybackRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    const now = this.anchored ? this.mediaTime() : 0;
    this.rate = Math.min(4, Math.max(0.25, rate));
    this.audio.setRate(this.rate);
    if (this.anchored) {
      this.anchorMedia = now;
      this.anchorWall = performance.now();
    }
  }

  flush(): void {
    // Nothing to flush: each write is decoded on its own.
  }

  endOfStream(): void {
    if (this.ended) return;
    if (this.worker) {
      if (!this.workerReady) return;
      this.ended = true;
      this.workerFlushPending = true;
      this.workerFlushId = ++this.workerId;
      this.worker.postMessage({ type: 'flush', id: this.workerFlushId });
      return;
    }
    if (!this.decoder) return;
    this.ended = true;
    const decoder = this.decoder;
    void Promise.resolve(decoder.flush())
      .then((frames) => {
        if (this.destroyed) return;
        for (const frame of frames) {
          this.decoded++;
          this.present.push({ ptsUs: frame.ptsUs, frame });
        }
        this.startRaf();
      })
      .catch(() => {
        // ignore
      });
  }

  reset(): void {
    this.backlog = [];
    for (const item of this.present) item.bitmap?.close();
    this.present = [];
    this.anchored = false;
    this.ended = false;
    this.lastDecodedPtsUs = -1;
    this.dropBeforeUs = 0;
    this.awaitingKeyframe = false;
    this.audio.reset();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    try {
      this.decoder?.close();
    } catch {
      // ignore
    }
    this.decoder = null;

    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'close' });
      } catch {
        // ignore
      }
      this.worker.terminate();
      this.worker = null;
      this.workerReady = false;
    }
    for (const item of this.present) item.bitmap?.close();
    this.present = [];

    this.audio.destroy();

    if (this.gl) {
      const { gl } = this.gl;
      for (const texture of this.gl.textures) gl.deleteTexture(texture);
      gl.deleteBuffer(this.gl.quad);
      gl.deleteProgram(this.gl.program);
      this.gl = null;
    }
  }
}

/** For callers that want to distinguish "no decoder" from a runtime error. */
export function softwareDecoderError(err: unknown): FluxKitError {
  return err instanceof FluxKitError ? err : new FluxKitError('SOFT_DECODE_FAILED', String(err), err);
}
