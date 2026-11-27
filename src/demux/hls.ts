/** HLS playlist (m3u8) parsing. */

export interface HlsVariant {
  uri: string;
  bandwidth: number;
  resolution?: string;
  codecs?: string;
  frameRate?: number;
  audioGroup?: string;
  subtitleGroup?: string;
}

export interface HlsRendition {
  type: string;
  groupId: string;
  name: string;
  uri?: string;
  default: boolean;
  autoselect: boolean;
  language?: string;
}

export interface HlsKey {
  method: string;
  uri?: string;
  /** Explicit `IV=0x...` (128-bit hex). */
  iv?: string;
  /** `KEYFORMAT`, defaulting to `identity` when omitted. */
  keyformat?: string;
}

export interface HlsByteRange {
  offset: number;
  length: number;
}

/** LL-HLS partial segment (`EXT-X-PART`). */
export interface HlsPart {
  uri: string;
  duration: number;
  independent: boolean;
  gap: boolean;
  byterange?: HlsByteRange;
}

export interface HlsSegment {
  uri: string;
  duration: number;
  sequence: number;
  discontinuity: boolean;
  /** True once the full segment URI is available. */
  complete: boolean;
  /** LL-HLS parts listed for this segment (possibly still growing). */
  parts: HlsPart[];
  byterange?: HlsByteRange;
  map?: string;
  mapByterange?: HlsByteRange;
  key?: HlsKey;
}

export interface HlsMediaPlaylist {
  targetDuration: number;
  mediaSequence: number;
  /** Monotonic count of discontinuities before this playlist window. */
  discontinuitySequence: number;
  /** LL-HLS `PART-TARGET` in seconds. */
  partTarget: number;
  /** LL-HLS blocking playlist reload. */
  canBlockReload: boolean;
  /** LL-HLS `PART-HOLD-BACK` in seconds. */
  partHoldBack?: number;
  segments: HlsSegment[];
  endList: boolean;
  map?: string;
  mapByterange?: HlsByteRange;
  encrypted: boolean;
}

export function resolveUrl(uri: string, base: string): string {
  try {
    return new URL(uri, base).href;
  } catch {
    return uri;
  }
}

/** Parse `KEY=VALUE,KEY="a,b"` attribute lists. */
export function parseAttributes(input: string): Record<string, string> {
  const out: Record<string, string> = {};
  let current = '';
  let quoted = false;
  const parts: string[] = [];
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"') quoted = !quoted;
    if (ch === ',' && !quoted) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

export function parseMasterPlaylist(text: string, baseUrl: string): HlsVariant[] {
  const variants: HlsVariant[] = [];
  const all = lines(text);
  for (let i = 0; i < all.length; i++) {
    const line = all[i];
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
    let uri = '';
    for (let j = i + 1; j < all.length; j++) {
      if (!all[j].startsWith('#')) {
        uri = all[j];
        break;
      }
    }
    if (!uri) continue;
    variants.push({
      uri: resolveUrl(uri, baseUrl),
      bandwidth: Number(attrs.BANDWIDTH ?? 0),
      resolution: attrs.RESOLUTION,
      codecs: attrs.CODECS,
      frameRate: attrs['FRAME-RATE'] ? Number(attrs['FRAME-RATE']) : undefined,
      audioGroup: attrs.AUDIO,
      subtitleGroup: attrs.SUBTITLES,
    });
  }
  return variants;
}

/** `#EXT-X-MEDIA` entries (alternate audio / subtitles). */
export function parseMediaRenditions(text: string, baseUrl: string): HlsRendition[] {
  const out: HlsRendition[] = [];
  for (const line of lines(text)) {
    if (!line.startsWith('#EXT-X-MEDIA:')) continue;
    const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
    if (!attrs.TYPE || !attrs['GROUP-ID']) continue;
    out.push({
      type: attrs.TYPE,
      groupId: attrs['GROUP-ID'],
      name: attrs.NAME ?? '',
      uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : undefined,
      default: attrs.DEFAULT === 'YES',
      autoselect: attrs.AUTOSELECT === 'YES',
      language: attrs.LANGUAGE,
    });
  }
  return out;
}

function parseByteRange(value: string, lastEnd: number): HlsByteRange {
  const [lenStr, offStr] = value.split('@');
  const length = Number(lenStr);
  const offset = offStr !== undefined ? Number(offStr) : lastEnd;
  return { offset: Number.isFinite(offset) ? offset : 0, length: Number.isFinite(length) ? length : 0 };
}

export function parseMediaPlaylist(text: string, baseUrl: string): HlsMediaPlaylist {
  const all = lines(text);
  const playlist: HlsMediaPlaylist = {
    targetDuration: 4,
    mediaSequence: 0,
    discontinuitySequence: 0,
    partTarget: 1,
    canBlockReload: false,
    segments: [],
    endList: false,
    encrypted: false,
  };

  let duration = 0;
  let discontinuity = false;
  let byterange: HlsByteRange | undefined;
  let parts: HlsPart[] = [];
  let map: string | undefined;
  let mapByterange: HlsByteRange | undefined;
  let key: HlsKey | undefined;
  const lastRangeEndByUri = new Map<string, number>();

  for (let i = 0; i < all.length; i++) {
    const line = all[i];
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      playlist.targetDuration = Number(line.slice('#EXT-X-TARGETDURATION:'.length)) || 4;
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      playlist.mediaSequence = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length)) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      playlist.discontinuitySequence = Number(line.slice('#EXT-X-DISCONTINUITY-SEQUENCE:'.length)) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-PART-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-PART-INF:'.length));
      const target = Number(attrs['PART-TARGET']);
      if (Number.isFinite(target) && target > 0) playlist.partTarget = target;
      continue;
    }
    if (line.startsWith('#EXT-X-SERVER-CONTROL:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-SERVER-CONTROL:'.length));
      playlist.canBlockReload = attrs['CAN-BLOCK-RELOAD'] === 'YES';
      const holdBack = Number(attrs['PART-HOLD-BACK']);
      if (Number.isFinite(holdBack) && holdBack > 0) playlist.partHoldBack = holdBack;
      continue;
    }
    if (line.startsWith('#EXT-X-PART:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-PART:'.length));
      const gap = attrs.GAP === 'YES';
      if (attrs.URI) {
        const uri = resolveUrl(attrs.URI, baseUrl);
        let range: HlsByteRange | undefined;
        if (attrs.BYTERANGE) {
          range = parseByteRange(attrs.BYTERANGE, lastRangeEndByUri.get(uri) ?? 0);
          lastRangeEndByUri.set(uri, range.offset + range.length);
        }
        parts.push({
          uri,
          duration: Number(attrs.DURATION) || 0,
          independent: attrs.INDEPENDENT === 'YES',
          gap,
          byterange: range,
        });
      } else if (gap) {
        // A gap part has no URI but still occupies an index for _HLS_part.
        parts.push({
          uri: '',
          duration: Number(attrs.DURATION) || 0,
          independent: false,
          gap: true,
        });
      }
      continue;
    }
    if (line === '#EXT-X-ENDLIST') {
      playlist.endList = true;
      continue;
    }
    if (line === '#EXT-X-DISCONTINUITY') {
      discontinuity = true;
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      duration = Number(line.slice('#EXTINF:'.length).split(',')[0]) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      // The next URI line is the segment this range belongs to; use its last
      // end offset when "@offset" is omitted.
      const next = all[i + 1];
      const lastEnd =
        next && !next.startsWith('#') ? (lastRangeEndByUri.get(resolveUrl(next, baseUrl)) ?? 0) : 0;
      byterange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length), lastEnd);
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        map = resolveUrl(attrs.URI, baseUrl);
        mapByterange = attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, 0) : undefined;
        if (!playlist.map) {
          playlist.map = map;
          playlist.mapByterange = mapByterange;
        }
      }
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      if (attrs.METHOD && attrs.METHOD !== 'NONE') {
        playlist.encrypted = true;
        key = {
          method: attrs.METHOD,
          uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : undefined,
          iv: attrs.IV,
          keyformat: attrs.KEYFORMAT,
        };
      } else {
        key = undefined;
      }
      continue;
    }
    if (line.startsWith('#')) continue;

    const uri = resolveUrl(line, baseUrl);
    const segment: HlsSegment = {
      uri,
      duration,
      sequence: playlist.mediaSequence + playlist.segments.length,
      discontinuity,
      complete: true,
      parts,
      map: map ?? playlist.map,
      mapByterange: mapByterange ?? playlist.mapByterange,
      key,
    };
    if (byterange) {
      segment.byterange = byterange;
      lastRangeEndByUri.set(uri, byterange.offset + byterange.length);
    } else {
      lastRangeEndByUri.delete(uri);
    }
    playlist.segments.push(segment);
    duration = 0;
    discontinuity = false;
    byterange = undefined;
    parts = [];
  }

  // An LL-HLS playlist can end with parts of a segment that is still being
  // produced (there is no EXTINF/URI yet). Expose it as an incomplete segment
  // so the source can start fetching parts with low latency.
  if (parts.length > 0) {
    playlist.segments.push({
      uri: '',
      duration: parts.reduce((sum, part) => sum + part.duration, 0),
      sequence: playlist.mediaSequence + playlist.segments.length,
      discontinuity,
      complete: false,
      parts,
      map: map ?? playlist.map,
      mapByterange: mapByterange ?? playlist.mapByterange,
      key,
    });
  }

  return playlist;
}

/** Pick a variant under the bitrate cap, preferring the highest quality. */
export function selectVariant(variants: HlsVariant[], maxBandwidth?: number): HlsVariant | null {
  if (variants.length === 0) return null;
  const allowed = maxBandwidth
    ? variants.filter((v) => !v.bandwidth || v.bandwidth <= maxBandwidth)
    : variants;
  const pool = allowed.length > 0 ? allowed : variants;
  return [...pool].sort((a, b) => b.bandwidth - a.bandwidth)[0] ?? null;
}
