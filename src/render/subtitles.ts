/** HLS WebVTT subtitles: playlist loading, cue parsing and DOM overlay. */
import type { HlsMediaPlaylist } from '../demux/hls';
import { parseMediaPlaylist } from '../demux/hls';
import { fetchText } from '../io/http';
import { sleep } from '../utils/async';

export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

function timeToMs(value: string): number {
  const parts = value.trim().replace(',', '.').split(':');
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + Number(part);
  return Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000);
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function cueText(lines: string[]): string {
  return decodeEntities(lines.join('\n').replace(/<[^>]*>/g, '')).trim();
}

/**
 * Parse a WebVTT file. HLS subtitle segments may carry an X-TIMESTAMP-MAP
 * header mapping local cue time to the 90 kHz media timeline.
 */
export function parseWebVtt(text: string, baseOffsetMs = 0): SubtitleCue[] {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let offset = baseOffsetMs;
  let firstBlank = lines.findIndex((line) => line.trim() === '');
  if (firstBlank < 0) firstBlank = lines.length;
  for (let i = 0; i < firstBlank; i++) {
    const match = /X-TIMESTAMP-MAP\s*=\s*LOCAL:([^,]+),\s*MPEGTS:(\d+)/i.exec(lines[i]);
    if (match) {
      offset = (Number(match[2]) / 90000) * 1000 - timeToMs(match[1]);
      break;
    }
  }

  const cues: SubtitleCue[] = [];
  let block: string[] = [];
  const flush = (): void => {
    if (block.length === 0) return;
    const first = block[0].trim().toUpperCase();
    if (first.startsWith('NOTE') || first.startsWith('STYLE') || first.startsWith('REGION')) {
      block = [];
      return;
    }
    const timingIndex = block.findIndex((line) => line.includes('-->'));
    if (timingIndex < 0) {
      block = [];
      return;
    }
    const [startRaw, endRaw] = block[timingIndex].split('-->');
    const end = endRaw.trim().split(/\s+/)[0];
    const startMs = timeToMs(startRaw) + offset;
    const endMs = timeToMs(end) + offset;
    const body = cueText(block.slice(timingIndex + 1));
    if (body && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      cues.push({ startMs, endMs, text: body });
    }
    block = [];
  };

  for (let i = firstBlank + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      flush();
      continue;
    }
    block.push(line);
  }
  flush();
  return cues;
}

export interface SubtitleRendererOptions {
  getTime: () => number;
  live?: boolean;
  timeout?: number;
  onError?: (err: Error) => void;
}

/** One active subtitle rendition. Rendering is a simple DOM overlay. */
export class SubtitleRenderer {
  private readonly host: HTMLDivElement;
  private readonly label: HTMLSpanElement;
  private cues: SubtitleCue[] = [];
  private seen = new Set<number>();
  private timer = 0;
  private generation = 0;
  private destroyed = false;
  private current = '';
  private lastPrune = 0;

  constructor(
    container: HTMLElement,
    private readonly options: SubtitleRendererOptions,
  ) {
    this.host = document.createElement('div');
    this.host.className = 'fk-subtitles';
    this.host.style.cssText =
      'position:absolute;left:0;right:0;bottom:9%;display:none;justify-content:center;pointer-events:none;z-index:4;padding:0 6%;';
    this.label = document.createElement('span');
    this.label.style.cssText =
      'max-width:90%;padding:4px 10px;border-radius:4px;background:rgba(0,0,0,.72);color:#fff;font:500 clamp(14px,2.2vw,22px)/1.35 system-ui,-apple-system,Segoe UI,sans-serif;text-align:center;white-space:pre-line;text-shadow:0 1px 2px rgba(0,0,0,.9);';
    this.host.appendChild(this.label);
    container.appendChild(this.host);
    this.timer = window.setInterval(this.tick, 100);
  }

  get activeText(): string {
    return this.current;
  }

  async load(playlistUrl: string, headers?: Record<string, string>): Promise<void> {
    const generation = ++this.generation;
    this.cues = [];
    this.seen.clear();
    this.current = '';
    this.label.textContent = '';
    this.host.style.display = 'none';
    this.lastPrune = 0;

    let reported = false;
    let retryDelay = 500;
    for (;;) {
      try {
        if (this.destroyed || generation !== this.generation) return;
        const text = await this.fetchWithRetry(playlistUrl, headers);
        const playlist = parseMediaPlaylist(text, playlistUrl);
        await this.loadSegments(playlist, generation, headers);
        this.cues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
        if (playlist.endList) return;
        retryDelay = 500;
        await sleep(Math.max(500, playlist.targetDuration * 500));
      } catch (err) {
        if (this.destroyed || generation !== this.generation) return;
        if (!reported) {
          reported = true;
          this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
        if (!this.options.live) return;
        await sleep(retryDelay);
        retryDelay = Math.min(retryDelay * 2, 5000);
      }
    }
  }

  private async fetchWithRetry(url: string, headers?: Record<string, string>): Promise<string> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fetchText(url, { headers, timeout: this.options.timeout });
      } catch (err) {
        lastError = err;
        if (attempt < 2) await sleep(300 * (attempt + 1));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async loadSegments(
    playlist: HlsMediaPlaylist,
    generation: number,
    headers?: Record<string, string>,
  ): Promise<void> {
    for (const segment of playlist.segments) {
      if (this.destroyed || generation !== this.generation) return;
      if (this.seen.has(segment.sequence)) continue;
      const segmentHeaders = { ...headers };
      if (segment.byterange) {
        const { offset, length } = segment.byterange;
        segmentHeaders.Range = `bytes=${offset}-${offset + length - 1}`;
      }
      const text = await this.fetchWithRetry(segment.uri, segmentHeaders);
      if (this.destroyed || generation !== this.generation) return;
      this.seen.add(segment.sequence);
      this.cues.push(...parseWebVtt(text));
    }
  }

  private tick = (): void => {
    if (this.destroyed) return;
    const now = this.options.getTime();
    if (this.options.live && now - this.lastPrune > 5000) {
      this.lastPrune = now;
      this.cues = this.cues.filter((cue) => cue.endMs >= now - 60_000);
    }
    const text = this.cues
      .filter((cue) => now >= cue.startMs && now < cue.endMs)
      .map((cue) => cue.text)
      .join('\n');
    if (text === this.current) return;
    this.current = text;
    this.label.textContent = text;
    this.host.style.display = text ? 'flex' : 'none';
  };

  destroy(): void {
    this.destroyed = true;
    this.generation++;
    if (this.timer) window.clearInterval(this.timer);
    this.timer = 0;
    this.host.remove();
  }
}
