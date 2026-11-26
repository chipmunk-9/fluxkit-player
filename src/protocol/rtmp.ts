/**
 * RTMP client over a WebSocket bridge.
 *
 * Browsers cannot open TCP sockets, so RTMP is tunnelled through a WebSocket
 * gateway that forwards raw bytes (e.g. nginx `rtmp` + a ws proxy, or
 * `ws-tcp-relay`). The protocol implementation here is complete: handshake,
 * chunk stream, AMF0 commands, play and FLV tag extraction.
 */
import { ByteBuffer } from '../utils/buffer';
import { ByteWriter, concatBytes } from '../utils/bytes';
import { WsTransport } from '../io/websocket';
import { decodeAmf0All, encodeAmf0Values, type AmfValue } from './amf0';

export const RTMP_TYPE = {
  SET_CHUNK_SIZE: 1,
  ABORT: 2,
  ACK: 3,
  USER_CONTROL: 4,
  WINDOW_ACK_SIZE: 5,
  SET_PEER_BANDWIDTH: 6,
  AUDIO: 8,
  VIDEO: 9,
  DATA_AMF0: 18,
  SHARED_OBJECT: 19,
  COMMAND_AMF0: 20,
} as const;

export interface RtmpMessage {
  type: number;
  timestamp: number;
  streamId: number;
  payload: Uint8Array;
}

interface ChunkState {
  timestamp: number;
  msgLength: number;
  msgType: number;
  streamId: number;
  buffer: Uint8Array[];
  received: number;
  extended: boolean;
}

class ChunkReader {
  private buf = new ByteBuffer(64 * 1024);
  private chunkSize = 128;
  private readonly states = new Map<number, ChunkState>();

  onMessage?: (message: RtmpMessage) => void;

  setChunkSize(size: number): void {
    this.chunkSize = size;
  }

  feed(data: Uint8Array): void {
    this.buf.append(data);
    this.parse();
  }

  private parse(): void {
    for (;;) {
      const first = this.buf.peekByte(0);
      if (first < 0) return;

      const fmt = (first >> 6) & 0x03;
      let csid = first & 0x3f;
      let headerLen = 1;
      if (csid === 0) {
        const b = this.buf.peekByte(1);
        if (b < 0) return;
        csid = 64 + b;
        headerLen = 2;
      } else if (csid === 1) {
        const b1 = this.buf.peekByte(1);
        const b2 = this.buf.peekByte(2);
        if (b1 < 0 || b2 < 0) return;
        csid = 64 + b1 + b2 * 256;
        headerLen = 3;
      }

      const state = this.states.get(csid) ?? {
        timestamp: 0,
        msgLength: 0,
        msgType: 0,
        streamId: 0,
        buffer: [],
        received: 0,
        extended: false,
      };

      const messageHeaderLen = fmt === 0 ? 11 : fmt === 1 ? 7 : fmt === 2 ? 3 : 0;
      if (this.buf.length < headerLen + messageHeaderLen) return;

      const header = this.buf.peek(headerLen + messageHeaderLen)!;
      const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
      let p = headerLen;
      let extended = false;

      if (fmt === 0) {
        const ts = (header[p] << 16) | (header[p + 1] << 8) | header[p + 2];
        state.timestamp = ts;
        state.msgLength = (header[p + 3] << 16) | (header[p + 4] << 8) | header[p + 5];
        state.msgType = header[p + 6];
        state.streamId = view.getUint32(p + 7, true);
        extended = ts === 0xffffff;
      } else if (fmt === 1) {
        const delta = (header[p] << 16) | (header[p + 1] << 8) | header[p + 2];
        state.timestamp += delta;
        state.msgLength = (header[p + 3] << 16) | (header[p + 4] << 8) | header[p + 5];
        state.msgType = header[p + 6];
        extended = delta === 0xffffff;
      } else if (fmt === 2) {
        const delta = (header[p] << 16) | (header[p + 1] << 8) | header[p + 2];
        state.timestamp += delta;
        extended = delta === 0xffffff;
      } else {
        extended = state.extended;
      }
      state.extended = extended;

      let extendedLen = 0;
      if (extended && fmt !== 0) {
        if (this.buf.length < headerLen + messageHeaderLen + 4) return;
        const ext = this.buf.peek(headerLen + messageHeaderLen + 4)!;
        const extView = new DataView(ext.buffer, ext.byteOffset, ext.byteLength);
        state.timestamp = extView.getUint32(headerLen + messageHeaderLen);
        extendedLen = 4;
      } else if (extended) {
        extendedLen = 4;
      }

      const remaining = state.msgLength - state.received;
      const payloadLen = Math.min(this.chunkSize, Math.max(0, remaining));
      const total = headerLen + messageHeaderLen + extendedLen + payloadLen;
      if (this.buf.length < total) return;

      const full = this.buf.peek(total)!;
      const payload = full.slice(headerLen + messageHeaderLen + extendedLen, total);
      this.buf.skip(total);

      state.buffer.push(payload);
      state.received += payloadLen;
      this.states.set(csid, state);

      if (state.received >= state.msgLength) {
        const message: RtmpMessage = {
          type: state.msgType,
          timestamp: state.timestamp,
          streamId: state.streamId,
          payload: concatBytes(...state.buffer),
        };
        state.buffer = [];
        state.received = 0;
        this.handleControl(message);
        this.onMessage?.(message);
      }
    }
  }

  private handleControl(message: RtmpMessage): void {
    if (message.type === RTMP_TYPE.SET_CHUNK_SIZE && message.payload.length >= 4) {
      const view = new DataView(message.payload.buffer, message.payload.byteOffset, 4);
      this.chunkSize = view.getUint32(0) & 0x7fffffff;
    }
  }
}

export interface RtmpUrl {
  host: string;
  app: string;
  stream: string;
  tcUrl: string;
  port: number;
}

export function parseRtmpUrl(input: string): RtmpUrl {
  const url = new URL(input.replace(/^rtmps?:\/\//, 'http://'));
  const parts = url.pathname.split('/').filter(Boolean);
  const app = parts[0] ?? '';
  const stream = parts.slice(1).join('/') + url.search;
  const port = Number(url.port) || (input.startsWith('rtmps') ? 443 : 1935);
  return {
    host: url.hostname,
    port,
    app,
    stream,
    tcUrl: `rtmp://${url.host}/${app}`,
  };
}

type CommandResult = AmfValue[];

export class RtmpClient {
  private transport = new WsTransport();
  private reader = new ChunkReader();
  private pending = new Map<number, { resolve: (v: CommandResult) => void; reject: (e: Error) => void }>();
  private transaction = 0;
  private windowAck = 0;
  private receivedBytes = 0;
  private playResolve: (() => void) | null = null;
  private playReject: ((e: Error) => void) | null = null;
  private closed = false;

  onMedia?: (type: number, timestamp: number, data: Uint8Array) => void;
  onError?: (err: Error) => void;
  onClose?: () => void;

  constructor() {
    this.reader.onMessage = (msg) => this.handleMessage(msg);
  }

  async connect(wsUrl: string, rtmpUrl: string, timeout = 10_000): Promise<void> {
    const url = parseRtmpUrl(rtmpUrl);
    this.transport.onError = (err) => this.onError?.(err);
    this.transport.onClose = (clean) => {
      if (this.closed) return;
      this.closed = true;
      const err = new Error(clean ? 'RTMP connection closed' : 'RTMP connection lost');
      this.playReject?.(err);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      this.onClose?.();
    };

    await this.transport.connect(wsUrl, { timeout });
    await this.handshake(timeout);

    this.transport.onData = (data) => this.onData(data);

    await this.call('connect', [
      {
        app: url.app,
        flashVer: 'FMLE/3.0 (compatible; FluxKit/0.1)',
        tcUrl: url.tcUrl,
        fpad: false,
        capabilities: 15,
        audioCodecs: 4071,
        videoCodecs: 252,
        videoFunction: 1,
        objectEncoding: 0,
      },
    ]);

    const created = await this.call('createStream', [null]);
    const streamId = Number(created[3] ?? 1) || 1;

    const playing = new Promise<void>((resolve, reject) => {
      this.playResolve = resolve;
      this.playReject = reject;
    });
    this.call('play', [null, url.stream], streamId, true);
    await Promise.race([
      playing,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error('RTMP play timeout')), timeout)),
    ]);
  }

  private handshake(timeout: number): Promise<void> {
    const c1 = new Uint8Array(1536);
    new DataView(c1.buffer).setUint32(0, Date.now());
    crypto.getRandomValues(c1.subarray(8));
    this.transport.send(concatBytes(Uint8Array.of(3), c1));

    return new Promise<void>((resolve, reject) => {
      const buf = new ByteBuffer(8192);
      const timer = setTimeout(() => reject(new Error('RTMP handshake timeout')), timeout);
      this.transport.onData = (data) => {
        buf.append(data);
        if (buf.length < 3073) return;
        const packet = buf.peek(3073)!.slice();
        buf.skip(3073);
        if (packet[0] !== 3) {
          clearTimeout(timer);
          reject(new Error(`unsupported RTMP version ${packet[0]}`));
          return;
        }
        const s1 = packet.subarray(1, 1537);
        this.transport.send(s1); // C2 echoes S1
        clearTimeout(timer);
        resolve();
        this.transport.onData = (d) => this.onData(d);
        if (buf.length > 0) this.onData(buf.consume(buf.length));
      };
    });
  }

  private onData(data: Uint8Array): void {
    this.receivedBytes += data.length;
    if (this.windowAck > 0 && this.receivedBytes >= this.windowAck) {
      this.receivedBytes = 0;
      this.sendAck();
    }
    this.reader.feed(data);
  }

  private sendAck(): void {
    const total = this.receivedBytes;
    this.receivedBytes = 0;
    const w = new ByteWriter(4);
    w.u32(total >>> 0);
    this.sendMessage(RTMP_TYPE.ACK, 0, w.toUint8Array());
  }

  private handleMessage(message: RtmpMessage): void {
    switch (message.type) {
      case RTMP_TYPE.WINDOW_ACK_SIZE:
        if (message.payload.length >= 4) {
          this.windowAck = new DataView(message.payload.buffer, message.payload.byteOffset, 4).getUint32(0);
        }
        return;
      case RTMP_TYPE.SET_CHUNK_SIZE: {
        if (message.payload.length >= 4) {
          const size = new DataView(message.payload.buffer, message.payload.byteOffset, 4).getUint32(0) & 0x7fffffff;
          this.reader.setChunkSize(size);
        }
        return;
      }
      case RTMP_TYPE.AUDIO:
      case RTMP_TYPE.VIDEO:
      case RTMP_TYPE.DATA_AMF0:
        this.onMedia?.(message.type, message.timestamp, message.payload);
        return;
      case RTMP_TYPE.COMMAND_AMF0:
        this.handleCommand(message);
        return;
      default:
        return;
    }
  }

  private handleCommand(message: RtmpMessage): void {
    let values: AmfValue[];
    try {
      values = decodeAmf0All(message.payload);
    } catch {
      return;
    }
    const name = values[0];
    const transaction = Number(values[1] ?? 0);

    if (name === '_result' || name === '_error') {
      const pending = this.pending.get(transaction);
      if (pending) {
        this.pending.delete(transaction);
        if (name === '_result') pending.resolve(values);
        else pending.reject(new Error(`RTMP ${name}: ${JSON.stringify(values[3] ?? values[2] ?? '')}`));
      }
      return;
    }

    if (name === 'onStatus') {
      const info = values[3] as Record<string, AmfValue> | undefined;
      const code = info?.code;
      if (code === 'NetStream.Play.Start' || code === 'NetStream.Play.PublishNotify') {
        this.playResolve?.();
        this.playResolve = null;
      } else if (typeof code === 'string' && code.startsWith('NetStream.Play.Failed')) {
        this.playReject?.(new Error(`RTMP play failed: ${code}`));
      }
    }
  }

  private call(name: string, args: AmfValue[], streamId = 0, isPlay = false): Promise<CommandResult> {
    const transaction = ++this.transaction;
    const payload = encodeAmf0Values(name, transaction, ...args);
    this.sendMessage(RTMP_TYPE.COMMAND_AMF0, streamId, payload);
    if (isPlay) return Promise.resolve([]);
    return new Promise<CommandResult>((resolve, reject) => {
      this.pending.set(transaction, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(transaction)) {
          this.pending.delete(transaction);
          reject(new Error(`RTMP command ${name} timed out`));
        }
      }, 10_000);
    });
  }

  private sendMessage(type: number, streamId: number, payload: Uint8Array): void {
    const csid = 3;
    const w = new ByteWriter(payload.length + 32);
    w.u8(csid); // fmt 0
    w.u24(0); // timestamp
    w.u24(payload.length);
    w.u8(type);
    w.u8(streamId & 0xff);
    w.u8((streamId >>> 8) & 0xff);
    w.u8((streamId >>> 16) & 0xff);
    w.u8((streamId >>> 24) & 0xff);

    const header = w.toUint8Array();
    const chunkSize = 128;
    let offset = 0;
    let first = true;
    do {
      const chunk = payload.subarray(offset, offset + chunkSize);
      const prefix = first ? header : Uint8Array.of(0xc0 | csid);
      this.transport.send(concatBytes(prefix, chunk));
      offset += chunk.length;
      first = false;
    } while (offset < payload.length);
  }

  close(): void {
    this.closed = true;
    this.transport.close();
  }
}
