/**
 * RTSP client over a WebSocket bridge.
 *
 * Requires a gateway that tunnels the RTSP control connection and the
 * interleaved RTP/RTCP stream (RTP/AVP/TCP). Media is depacketized to AVCC.
 */
import { ByteBuffer } from '../utils/buffer';
import { readAscii } from '../utils/bytes';
import { WsTransport } from '../io/websocket';
import { FluxKitError } from '../types';

export interface RtspResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
}

export interface RtspCredentials {
  username: string;
  password: string;
}

/* ------------------------------------------------------------------ */
/* MD5 (WebCrypto intentionally omits it, and Digest auth needs it)    */
/* ------------------------------------------------------------------ */

function leftRotate(value: number, bits: number): number {
  return (value << bits) | (value >>> (32 - bits));
}

const MD5_SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const MD5_K = (() => {
  const table = new Int32Array(64);
  for (let i = 0; i < 64; i++) table[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) | 0;
  return table;
})();

export function md5(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLength = bytes.length * 8;
  const paddedLength = (((bytes.length + 8) >> 6) + 1) << 6;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(bytes);
  buffer[bytes.length] = 0x80;
  const view = new DataView(buffer.buffer);
  view.setUint32(paddedLength - 8, bitLength >>> 0, true);
  view.setUint32(paddedLength - 4, Math.floor(bitLength / 0x100000000), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let offset = 0; offset < paddedLength; offset += 64) {
    const words = new Int32Array(16);
    for (let i = 0; i < 16; i++) words[i] = view.getInt32(offset + i * 4, true);

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const tmp = d;
      d = c;
      c = b;
      b = (b + leftRotate((a + f + MD5_K[i] + words[g]) | 0, MD5_SHIFTS[(i >> 4) * 4 + (i % 4)])) | 0;
      a = tmp;
    }

    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }

  return [a0, b0, c0, d0]
    .map((word) => {
      let out = '';
      for (let i = 0; i < 4; i++) out += ((word >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
      return out;
    })
    .join('');
}

function parseChallenge(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  const body = header.replace(/^Digest\s+/i, '');
  const re = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^,\s]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body))) out[match[1]] = match[2] ?? match[3] ?? '';
  return out;
}

export function buildAuthorization(
  challenge: string,
  credentials: RtspCredentials,
  method: string,
  uri: string,
): string {
  if (/^Basic/i.test(challenge)) {
    return `Basic ${btoa(`${credentials.username}:${credentials.password}`)}`;
  }
  const params = parseChallenge(challenge);
  const realm = params.realm ?? '';
  const nonce = params.nonce ?? '';
  const opaque = params.opaque;
  const algorithm = params.algorithm ?? 'MD5';
  const qop = params.qop?.split(',')[0]?.trim();
  const cnonce = Math.random().toString(16).slice(2, 10);
  const nc = '00000001';

  const ha1 = md5(`${credentials.username}:${realm}:${credentials.password}`);
  const ha2 = md5(`${method}:${uri}`);
  const response = qop ? md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${nonce}:${ha2}`);

  let out =
    `Digest username="${credentials.username}", realm="${realm}", nonce="${nonce}", uri="${uri}", ` +
    `response="${response}", algorithm=${algorithm}`;
  if (qop) out += `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"`;
  if (opaque) out += `, opaque="${opaque}"`;
  return out;
}

/* ------------------------------------------------------------------ */

export class RtspClient {
  private transport = new WsTransport();
  private buf = new ByteBuffer(64 * 1024);
  private cseq = 0;
  private readonly pending = new Map<number, { resolve: (res: RtspResponse) => void; reject: (err: Error) => void }>();
  private credentials: RtspCredentials | null = null;
  private authHeader: string | null = null;
  private session: string | null = null;
  private closed = false;

  onRtp?: (channel: number, payload: Uint8Array) => void;
  onError?: (err: Error) => void;
  onClose?: () => void;

  async connect(gateway: string, rtspUrl: string, timeout = 10_000): Promise<void> {
    const parsed = new URL(rtspUrl.replace(/^rtsps?:\/\//i, 'http://'));
    if (parsed.username) {
      this.credentials = {
        username: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
      };
    }

    await this.transport.connect(gateway, { timeout });
    this.transport.onData = (data) => this.onData(data);
    this.transport.onText = (text) => this.onData(new TextEncoder().encode(text));
    this.transport.onError = (err) => this.onError?.(err);
    this.transport.onClose = () => {
      if (this.closed) return;
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error('RTSP connection closed'));
      this.pending.clear();
      this.onClose?.();
    };
  }

  private onData(data: Uint8Array): void {
    this.buf.append(data);
    this.parse();
  }

  private parse(): void {
    for (;;) {
      const first = this.buf.peekByte(0);
      if (first < 0) return;

      if (first === 0x24) {
        // Interleaved binary frame: '$' channel(1) length(2)
        if (this.buf.length < 4) return;
        const head = this.buf.peek(4)!;
        const channel = head[1];
        const length = (head[2] << 8) | head[3];
        if (this.buf.length < 4 + length) return;
        const frame = this.buf.consume(4 + length);
        this.onRtp?.(channel, frame.subarray(4));
        continue;
      }

      const headerEnd = this.findHeaderEnd();
      if (headerEnd < 0) return;
      const head = this.buf.peek(headerEnd + 4)!;
      const headText = readAscii(head, 0, headerEnd);
      const contentLength = (() => {
        const match = /content-length:\s*(\d+)/i.exec(headText);
        return match ? Number(match[1]) : 0;
      })();
      const total = headerEnd + 4 + contentLength;
      if (this.buf.length < total) return;
      const body = readAscii(this.buf.peek(total)!, headerEnd + 4, total);
      this.buf.skip(total);
      this.handleResponse(headText, body);
    }
  }

  private findHeaderEnd(): number {
    const view = this.buf.peek(this.buf.length)!;
    for (let i = 0; i + 3 < view.length; i++) {
      if (view[i] === 13 && view[i + 1] === 10 && view[i + 2] === 13 && view[i + 3] === 10) return i;
    }
    return -1;
  }

  private handleResponse(headText: string, body: string): void {
    const lines = headText.split('\r\n');
    const statusLine = lines[0] ?? '';
    const match = /^RTSP\/\d\.\d\s+(\d{3})\s*(.*)$/.exec(statusLine);
    if (!match) return;
    const headers: Record<string, string> = {};
    for (let i = 1; i < lines.length; i++) {
      const colon = lines[i].indexOf(':');
      if (colon > 0) headers[lines[i].slice(0, colon).trim().toLowerCase()] = lines[i].slice(colon + 1).trim();
    }
    const response: RtspResponse = {
      status: Number(match[1]),
      statusText: match[2],
      headers,
      body,
    };
    if (headers.session) this.session = headers.session.split(';')[0].trim();
    const cseq = Number(headers.cseq);
    const pending = this.pending.get(cseq);
    if (pending) {
      this.pending.delete(cseq);
      pending.resolve(response);
    }
  }

  private sendRaw(method: string, url: string, headers: Record<string, string>, body: string): Promise<RtspResponse> {
    const cseq = ++this.cseq;
    const lines = [`${method} ${url} RTSP/1.0`, `CSeq: ${cseq}`, 'User-Agent: FluxKit/0.1'];
    if (this.session && headers.Session === undefined && method !== 'DESCRIBE' && method !== 'OPTIONS') {
      lines.push(`Session: ${this.session}`);
    }
    for (const [key, value] of Object.entries(headers)) lines.push(`${key}: ${value}`);
    const text = `${lines.join('\r\n')}\r\n\r\n${body}`;
    const promise = new Promise<RtspResponse>((resolve, reject) => {
      this.pending.set(cseq, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(cseq)) {
          this.pending.delete(cseq);
          reject(new FluxKitError('RTSP_TIMEOUT', `RTSP ${method} timed out`));
        }
      }, 10_000);
    });
    this.transport.send(text);
    return promise;
  }

  async request(method: string, url: string, headers: Record<string, string> = {}, body = ''): Promise<RtspResponse> {
    const extra = { ...headers };
    if (this.authHeader) extra.Authorization = this.authHeader;
    let response = await this.sendRaw(method, url, extra, body);

    if (response.status === 401 && this.credentials) {
      const challenge = response.headers['www-authenticate'] ?? '';
      this.authHeader = buildAuthorization(challenge, this.credentials, method, url);
      extra.Authorization = this.authHeader;
      response = await this.sendRaw(method, url, extra, body);
    }

    if (response.status >= 400) {
      throw new FluxKitError('RTSP_ERROR', `RTSP ${method} failed: ${response.status} ${response.statusText}`, response);
    }
    return response;
  }

  close(): void {
    this.closed = true;
    this.transport.close();
  }
}
