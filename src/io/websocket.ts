/** WebSocket transport shared by WS-FLV, RTSP-over-WS and RTMP-over-WS. */

export interface WsOptions {
  timeout?: number;
  protocols?: string | string[];
}

export class WsTransport {
  private socket: WebSocket | null = null;
  private closedByUs = false;

  onData?: (data: Uint8Array) => void;
  onText?: (text: string) => void;
  onClose?: (clean: boolean) => void;
  onError?: (err: Error) => void;

  get readyState(): number {
    return this.socket?.readyState ?? WebSocket.CLOSED;
  }

  connect(url: string, options: WsOptions = {}): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = new WebSocket(url, options.protocols);
      this.socket = socket;
      socket.binaryType = 'arraybuffer';

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.close();
        reject(new Error(`WebSocket connect timeout: ${url}`));
      }, options.timeout ?? 10_000);

      socket.onopen = () => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve();
      };
      socket.onmessage = (event: MessageEvent) => {
        if (typeof event.data === 'string') {
          this.onText?.(event.data);
          return;
        }
        if (event.data instanceof ArrayBuffer) {
          this.onData?.(new Uint8Array(event.data));
          return;
        }
        if (typeof Blob !== 'undefined' && event.data instanceof Blob) {
          void event.data.arrayBuffer().then((buf) => this.onData?.(new Uint8Array(buf)));
        }
      };
      socket.onerror = () => {
        const err = new Error(`WebSocket error: ${url}`);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
        this.onError?.(err);
      };
      socket.onclose = (event: CloseEvent) => {
        clearTimeout(timer);
        this.socket = null;
        if (!settled) {
          settled = true;
          reject(new Error(`WebSocket closed before open: ${url}`));
          return;
        }
        this.onClose?.(event.wasClean || this.closedByUs);
      };
    });
  }

  send(data: Uint8Array | string): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(data);
  }

  close(): void {
    this.closedByUs = true;
    const socket = this.socket;
    this.socket = null;
    try {
      socket?.close();
    } catch {
      // ignore
    }
  }
}

/** WS-FLV: raw FLV bytes pushed from a WebSocket. */
export class WsStream {
  private transport: WsTransport | null = null;

  async start(
    url: string,
    sink: { onData: (chunk: Uint8Array) => void; onEnd: () => void; onError: (err: Error) => void },
    options: WsOptions = {},
  ): Promise<void> {
    const transport = new WsTransport();
    this.transport = transport;
    transport.onData = sink.onData;
    transport.onError = sink.onError;
    transport.onClose = () => sink.onEnd();
    await transport.connect(url, options);
  }

  stop(): void {
    this.transport?.close();
    this.transport = null;
  }
}
