/**
 * Worker-side software decoding.
 *
 * Users create a tiny module worker that imports the player and calls
 * `installSoftWorker(self)`. Decoding and YUV→RGB conversion both happen in the
 * worker; the main thread only receives `ImageBitmap` frames (drawn with 2D
 * canvas), so screenshot/recording keep working.
 *
 *   // soft-worker.js
 *   import { installSoftWorker } from 'fluxkit-player';
 *   installSoftWorker(self);
 */
import type { VideoTrack } from '../types';
import { Libde265Decoder } from './libde265';
import { H264BsdDecoder } from './h264bsd';
import { OpenH264Decoder } from './openh264';
import type { SoftFrame, SoftVideoDecoder } from './types';
import type {
  SoftWorkerFrames,
  SoftWorkerRequest,
  SoftWorkerResponse,
  SoftWorkerScope,
} from './worker-protocol';

/**
 * Reusable OffscreenCanvas + YUV→RGBA conversion.
 *
 * Uses fixed-point lookup tables and reuses the ImageData buffer; at 1080p this
 * is ~1.4× faster than the straightforward float implementation and avoids an
 * 8 MB allocation per frame.
 */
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

class GlBitmapConverter {
  private canvas: OffscreenCanvas | null = null;
  private gl: WebGLRenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private quad: WebGLBuffer | null = null;
  private textures: WebGLTexture[] = [];
  private uniforms: {
    texRange: WebGLUniformLocation;
    y: WebGLUniformLocation;
    u: WebGLUniformLocation;
    v: WebGLUniformLocation;
  } | null = null;
  private width = 0;
  private height = 0;
  private packed = new Uint8Array(0);

  private create(width: number, height: number): void {
    this.canvas = new OffscreenCanvas(width, height);
    const gl = this.canvas.getContext('webgl', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
      desynchronized: true,
    }) as WebGLRenderingContext | null;
    if (!gl) throw new Error('OffscreenCanvas WebGL is unavailable');
    this.gl = gl;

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
    this.program = program;

    const texRange = gl.getUniformLocation(program, 'uTexRange');
    const y = gl.getUniformLocation(program, 'uY');
    const u = gl.getUniformLocation(program, 'uU');
    const v = gl.getUniformLocation(program, 'uV');
    if (!texRange || !y || !u || !v) throw new Error('missing uniforms');
    this.uniforms = { texRange, y, u, v };

    const quad = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(program, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    this.quad = quad;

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
    this.textures = [makeTexture(0), makeTexture(1), makeTexture(2)];
    gl.uniform1i(y, 0);
    gl.uniform1i(u, 1);
    gl.uniform1i(v, 2);
    this.width = width;
    this.height = height;
  }

  private upload(texture: WebGLTexture, unit: number, plane: SoftFrame['y']): void {
    const gl = this.gl!;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    let data = plane.bytes;
    if (plane.stride !== plane.width) {
      const size = plane.width * plane.height;
      if (this.packed.length < size) this.packed = new Uint8Array(size);
      data = this.packed.subarray(0, size);
      for (let row = 0; row < plane.height; row++) {
        data.set(
          plane.bytes.subarray(row * plane.stride, row * plane.stride + plane.width),
          row * plane.width,
        );
      }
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

  convert(frame: SoftFrame): ImageBitmap {
    const width = frame.crop.width;
    const height = frame.crop.height;
    if (!this.canvas || this.width !== width || this.height !== height) {
      this.dispose();
      this.create(width, height);
    }
    const gl = this.gl!;
    const uniforms = this.uniforms!;
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.uniform4f(
      uniforms.texRange,
      frame.crop.left / frame.y.width,
      frame.crop.top / frame.y.height,
      (frame.crop.left + frame.crop.width) / frame.y.width,
      (frame.crop.top + frame.crop.height) / frame.y.height,
    );
    this.upload(this.textures[0], 0, frame.y);
    this.upload(this.textures[1], 1, frame.u);
    this.upload(this.textures[2], 2, frame.v);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.flush();
    return this.canvas!.transferToImageBitmap();
  }

  private dispose(): void {
    const gl = this.gl;
    if (!gl) return;
    for (const texture of this.textures) gl.deleteTexture(texture);
    if (this.quad) gl.deleteBuffer(this.quad);
    if (this.program) gl.deleteProgram(this.program);
    this.textures = [];
    this.quad = null;
    this.program = null;
    this.uniforms = null;
    this.gl = null;
    this.canvas = null;
  }
}

class BitmapConverter {
  private canvas: OffscreenCanvas | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;
  private image: ImageData | null = null;
  private width = 0;
  private height = 0;
  private glConverter: GlBitmapConverter | null = null;
  private glFailed = false;

  private readonly luma = new Int32Array(256);
  private readonly cbBlue = new Int32Array(256);
  private readonly cbGreen = new Int32Array(256);
  private readonly crGreen = new Int32Array(256);
  private readonly crRed = new Int32Array(256);

  constructor() {
    for (let i = 0; i < 256; i++) {
      this.luma[i] = (298 * (i - 16) + 128) >> 8;
      const chroma = i - 128;
      this.crRed[i] = (409 * chroma) >> 8;
      this.cbGreen[i] = (-100 * chroma) >> 8;
      this.crGreen[i] = (-208 * chroma) >> 8;
      this.cbBlue[i] = (516 * chroma) >> 8;
    }
  }

  convert(frame: SoftFrame): ImageBitmap {
    if (!this.glFailed && !this.glConverter) this.glConverter = new GlBitmapConverter();
    if (!this.glFailed && this.glConverter) {
      try {
        return this.glConverter.convert(frame);
      } catch {
        this.glFailed = true;
        this.glConverter = null;
      }
    }
    const width = frame.crop.width;
    const height = frame.crop.height;
    if (!this.canvas || this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas = new OffscreenCanvas(width, height);
      this.ctx = this.canvas.getContext('2d');
      this.image = null;
    }
    const ctx = this.ctx;
    if (!ctx) throw new Error('OffscreenCanvas 2D context is unavailable');

    if (!this.image || this.width !== width || this.height !== height) {
      this.image = ctx.createImageData(width, height);
      this.width = width;
      this.height = height;
    }
    const out = this.image.data;
    const { y, u, v } = frame;
    let index = 0;
    for (let row = 0; row < height; row++) {
      const lumaRow = (frame.crop.top + row) * y.stride + frame.crop.left;
      const chromaRow = ((frame.crop.top + row) >> 1) * u.stride + (frame.crop.left >> 1);
      for (let col = 0; col < width; col++) {
        const base = this.luma[y.bytes[lumaRow + col]];
        const cb = u.bytes[chromaRow + (col >> 1)];
        const cr = v.bytes[chromaRow + (col >> 1)];
        out[index++] = base + this.crRed[cr];
        out[index++] = base + this.cbGreen[cb] + this.crGreen[cr];
        out[index++] = base + this.cbBlue[cb];
        out[index++] = 255;
      }
    }
    ctx.putImageData(this.image, 0, 0);
    return this.canvas.transferToImageBitmap();
  }
}

export function installSoftWorker(scope: SoftWorkerScope): void {
  let decoder: SoftVideoDecoder | null = null;
  let chain: Promise<void> = Promise.resolve();
  let awaitingKeyframe = false;
  const converter = new BitmapConverter();

  const post = (message: SoftWorkerResponse, transfer: Transferable[] = []): void => {
    scope.postMessage(message, transfer);
  };

  const sendFrames = (id: number, frames: SoftFrame[]): void => {
    const out = frames.map((frame) => {
      try {
        return { ptsUs: frame.ptsUs, bitmap: converter.convert(frame) };
      } finally {
        frame.release?.();
      }
    });
    const message: SoftWorkerFrames = { type: 'frames', id, frames: out };
    post(message, out.map((frame) => frame.bitmap) as Transferable[]);
  };

  const handle = async (message: SoftWorkerRequest): Promise<void> => {
    if (message.type === 'init') {
      const track = message.track as VideoTrack;
      const profile = track.codec === 'avc' ? (track.codecPrivate[1] ?? 0) : 0;
      const baseline = track.codec === 'avc' && (profile === 66 || profile === 88);
      const instance: SoftVideoDecoder =
        track.codec === 'hevc'
          ? new Libde265Decoder({ copyPlanes: false })
          : baseline
            ? new H264BsdDecoder()
            : new OpenH264Decoder();
      await instance.configure(track);
      const modules = message.modules;
      const moduleUrl = track.codec === 'hevc' ? modules?.hevc : baseline ? modules?.avc : modules?.openh264;
      const loader = moduleUrl ? () => import(/* @vite-ignore */ moduleUrl) : undefined;
      await instance.init(
        loader ??
          (track.codec === 'hevc'
            ? () => import('@yume-chan/libde265')
            : baseline
              ? () => import('@yume-chan/h264bsd')
              : () => import('@enaium/openh264-kmp')),
      );
      decoder = instance;
      post({ type: 'ready', name: instance.name });
      return;
    }

    if (message.type === 'close') {
      try {
        decoder?.close();
      } finally {
        decoder = null;
        scope.close();
      }
      return;
    }

    if (!decoder) throw new Error('soft worker is not initialized');
    if (message.type === 'decode') {
      if (awaitingKeyframe && !message.keyframe) {
        post({ type: 'frames', id: message.id, frames: [] });
        return;
      }
      try {
        const frames = await decoder.decode(message.data, message.ptsUs, message.keyframe);
        if (message.keyframe) awaitingKeyframe = false;
        sendFrames(message.id, frames);
      } catch (err) {
        awaitingKeyframe = true;
        decoder.reset?.();
        post({
          type: 'warning',
          id: message.id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    if (message.type === 'flush') {
      sendFrames(message.id, await decoder.flush());
    }
  };

  scope.onmessage = (event: MessageEvent) => {
    const message = event.data as SoftWorkerRequest;
    chain = chain
      .then(() => handle(message))
      .catch((err) => {
        post({
          type: 'error',
          id: (message as { id?: number }).id,
          message: err instanceof Error ? err.message : String(err),
        });
      });
  };
}
