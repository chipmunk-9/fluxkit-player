/**
 * MP4 / fMP4 demuxer.
 *
 * Streaming design: boxes are parsed as they arrive and mdat payloads are
 * sliced into samples on the fly, so HTTP-FMP4 starts playing before the
 * segment finishes downloading. Non-fragmented MP4 is supported when `moov`
 * precedes `mdat` (faststart), which is what streaming services ship.
 */
import type { AudioTrack, Demuxer, DemuxerSink, Sample, Track, VideoTrack } from '../types';
import { FluxKitError } from '../types';
import { ByteBuffer } from '../utils/buffer';
import { ByteReader, readAscii } from '../utils/bytes';
import { parseAvcC, parseHvcC } from '../codec/config';
import { buildAudioSpecificConfig, parseAudioSpecificConfig } from '../codec/aac';

interface Box {
  type: string;
  start: number;
  end: number;
  headerSize: number;
  payload: Uint8Array;
}

function readBoxes(data: Uint8Array): Box[] {
  const out: Box[] = [];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let off = 0;
  while (off + 8 <= data.length) {
    const size32 = view.getUint32(off);
    const type = readAscii(data, off + 4, off + 8);
    let headerSize = 8;
    let size = size32;
    if (size32 === 1) {
      if (off + 16 > data.length) break;
      size = Number(view.getBigUint64(off + 8));
      headerSize = 16;
    } else if (size32 === 0) {
      size = data.length - off;
    }
    if (size < headerSize || off + size > data.length) break;
    out.push({
      type,
      start: off,
      end: off + size,
      headerSize,
      payload: data.subarray(off + headerSize, off + size),
    });
    off += size;
  }
  return out;
}

function findBox(boxes: Box[], type: string): Box | undefined {
  return boxes.find((b) => b.type === type);
}

function findBoxes(boxes: Box[], type: string): Box[] {
  return boxes.filter((b) => b.type === type);
}

interface PendingSample {
  offset: number;
  size: number;
  dts: number;
  pts: number;
  duration: number;
  keyframe: boolean;
  trackId: number;
}

interface RunLength {
  count: number;
  value: number;
}

export class Mp4Demuxer implements Demuxer {
  readonly format = 'mp4';

  private buf = new ByteBuffer(64 * 1024);
  private bufStart = 0;
  private skipBytes = 0;
  private state: 'boxes' | 'mdat' = 'boxes';
  private mdatEnd = 0;
  private pending: PendingSample[] = [];
  private pendingIndex = 0;
  private moovDone = false;
  private sawMdatFirst = false;
  private mediaDuration = 0;

  private readonly tracks = new Map<number, Track>();

  constructor(private readonly sink: DemuxerSink) {}

  private sawMoof = false;

  get fragmented(): boolean {
    return this.sawMoof;
  }

  /** Movie duration in seconds from mvhd, when present. */
  get duration(): number | undefined {
    return this.mediaDuration > 0 ? this.mediaDuration : undefined;
  }

  push(chunk: Uint8Array): void {
    let data = chunk;
    if (this.skipBytes > 0 && data.length > 0) {
      const drop = Math.min(this.skipBytes, data.length);
      this.skipBytes -= drop;
      this.bufStart += drop;
      data = data.subarray(drop);
    }
    if (data.length > 0) this.buf.append(data);
    this.parse();
  }

  flush(): void {
    // Try to drain whatever is already complete.
    this.parse();
  }

  reset(): void {
    this.buf.clear();
    this.bufStart = 0;
    this.skipBytes = 0;
    this.state = 'boxes';
    this.pending = [];
    this.pendingIndex = 0;
    this.moovDone = false;
    this.sawMdatFirst = false;
    this.tracks.clear();
  }

  private consume(n: number): void {
    this.buf.skip(n);
    this.bufStart += n;
  }

  /** Drop n bytes that we never need, buffering only what has arrived. */
  private skipAhead(n: number): void {
    const inBuffer = Math.min(n, this.buf.length);
    this.consume(inBuffer);
    const rest = n - inBuffer;
    if (rest > 0) this.skipBytes = rest;
  }

  private parse(): void {
    for (;;) {
      if (this.state === 'mdat') {
        if (!this.pumpMdat()) return;
        continue;
      }

      if (this.buf.length < 8) return;
      const head = this.buf.peek(Math.min(this.buf.length, 16))!;
      let size = ((head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3]) >>> 0;
      const type = readAscii(head, 4, 8);
      let headerSize = 8;

      if (size === 1) {
        if (this.buf.length < 16) return;
        const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
        size = Number(view.getBigUint64(8));
        headerSize = 16;
      } else if (size === 0) {
        size = Number.MAX_SAFE_INTEGER;
      }
      if (size < headerSize) {
        throw new FluxKitError('MP4_BAD_BOX', `invalid ${type} box size ${size}`);
      }

      const boxStart = this.bufStart;

      if (type === 'mdat') {
        this.consume(headerSize);
        if (this.pending.length === 0) {
          // Nothing references this payload: skip it (e.g. moov is at the end).
          if (!this.moovDone) this.sawMdatFirst = true;
          if (size === Number.MAX_SAFE_INTEGER) {
            this.skipBytes = Number.MAX_SAFE_INTEGER;
          } else {
            const remaining = boxStart + size - this.bufStart;
            if (remaining > 0) this.skipAhead(remaining);
          }
          continue;
        }
        this.mdatEnd = size === Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : boxStart + size;
        this.state = 'mdat';
        continue;
      }

      if (size === Number.MAX_SAFE_INTEGER) {
        // Unbounded unknown box: nothing sensible to do but drop the rest.
        this.skipBytes = Number.MAX_SAFE_INTEGER;
        return;
      }
      if (this.buf.length < size) return;

      const boxData = this.buf.peek(size)!.slice();
      this.consume(size);
      this.handleBox(type, boxData, boxStart, headerSize);
    }
  }

  private pumpMdat(): boolean {
    while (this.pendingIndex < this.pending.length) {
      const s = this.pending[this.pendingIndex];
      const available = this.bufStart + this.buf.length;
      if (s.offset + s.size > available) break;

      const gap = s.offset - this.bufStart;
      if (gap > 0) this.consume(gap);
      if (s.offset < this.bufStart) {
        // The bytes were already dropped — cannot recover this sample.
        this.pendingIndex++;
        continue;
      }
      const payload = this.buf.consume(s.size);
      this.bufStart += s.size;
      this.pendingIndex++;

      // Samples whose track was not announced (e.g. an unsupported ec-3
      // rendition) are dropped instead of being mislabelled.
      const track = this.tracks.get(s.trackId);
      if (!track) continue;

      const sample: Sample = {
        trackId: s.trackId,
        kind: track.kind,
        dts: s.dts,
        pts: s.pts,
        duration: s.duration,
        keyframe: s.keyframe,
        data: payload,
      };
      this.sink.onSample(sample);
    }

    if (this.pendingIndex < this.pending.length) {
      const ended = this.skipBytes === Number.MAX_SAFE_INTEGER;
      if (ended) {
        this.pending = [];
        this.pendingIndex = 0;
      }
      return false;
    }

    this.pending = [];
    this.pendingIndex = 0;
    this.state = 'boxes';

    if (this.mdatEnd !== Number.MAX_SAFE_INTEGER) {
      const remaining = this.mdatEnd - this.bufStart;
      if (remaining > 0) this.skipAhead(remaining);
    }
    return true;
  }

  private handleBox(type: string, data: Uint8Array, boxStart: number, headerSize: number): void {
    switch (type) {
      case 'moov':
        this.parseMoov(data.subarray(headerSize));
        break;
      case 'moof':
        this.sawMoof = true;
        this.parseMoof(data.subarray(headerSize), boxStart, headerSize);
        break;
      default:
        // ftyp / styp / sidx / emsg / free / mfra / udta / meta — ignored.
        break;
    }
  }

  private parseMoov(data: Uint8Array): void {
    const boxes = readBoxes(data);
    const mvhd = findBox(boxes, 'mvhd');
    if (mvhd) {
      try {
        const r = new ByteReader(mvhd.payload);
        const version = r.u8();
        r.u24();
        r.skip(version === 1 ? 16 : 8);
        const timescale = r.u32();
        const duration = version === 1 ? r.u64() : r.u32();
        if (timescale > 0 && duration > 0) this.mediaDuration = duration / timescale;
      } catch {
        // duration is optional
      }
    }
    for (const trak of findBoxes(boxes, 'trak')) {
      this.parseTrak(trak.payload);
    }
    this.moovDone = true;
    if (this.tracks.size > 0) this.sink.onTracks([...this.tracks.values()]);
  }

  private parseTrak(data: Uint8Array): void {
    const boxes = readBoxes(data);
    const tkhd = findBox(boxes, 'tkhd');
    const mdia = findBox(boxes, 'mdia');
    if (!tkhd || !mdia) return;

    let trackId = 0;
    let tkhdWidth = 0;
    let tkhdHeight = 0;
    {
      const r = new ByteReader(tkhd.payload);
      const version = r.u8();
      r.u24();
      if (version === 1) {
        r.skip(16);
      } else {
        r.skip(8);
      }
      trackId = r.u32();
      r.skip(4);
      if (version === 1) r.skip(8);
      else r.skip(4);
      r.skip(8); // reserved
      r.skip(8); // layer + alternate group + volume + reserved
      r.skip(36); // matrix
      tkhdWidth = r.u32() / 65536;
      tkhdHeight = r.u32() / 65536;
    }

    const mdiaBoxes = readBoxes(mdia.payload);
    const mdhd = findBox(mdiaBoxes, 'mdhd');
    const hdlr = findBox(mdiaBoxes, 'hdlr');
    const minf = findBox(mdiaBoxes, 'minf');
    if (!mdhd || !hdlr || !minf) return;

    let timescale = 1000;
    {
      const r = new ByteReader(mdhd.payload);
      const version = r.u8();
      r.u24();
      r.skip(version === 1 ? 16 : 8);
      timescale = r.u32() || 1000;
    }

    let handler = '';
    {
      const r = new ByteReader(hdlr.payload);
      r.skip(8); // version/flags + pre_defined
      handler = r.fourcc();
    }
    if (handler !== 'vide' && handler !== 'soun') return;

    const stbl = findBox(readBoxes(minf.payload), 'stbl');
    if (!stbl) return;
    const stblBoxes = readBoxes(stbl.payload);
    const stsd = findBox(stblBoxes, 'stsd');
    if (!stsd) return;

    const track =
      handler === 'vide'
        ? this.parseVideoTrack(stsd.payload, trackId, timescale, tkhdWidth, tkhdHeight)
        : this.parseAudioTrack(stsd.payload, trackId, timescale);
    if (!track) return;

    this.tracks.set(trackId, track);

    // Fragmented files keep empty sample tables in moov; only classic MP4
    // needs the index-driven extraction here.
    const stsz = findBox(stblBoxes, 'stsz');
    if (!stsz || !this.hasSampleTable(stblBoxes)) return;
    const samples = this.buildSampleTable(stblBoxes, track, trackId);
    if (samples.length > 0) {
      if (this.sawMdatFirst && samples[0].offset < this.bufStart) {
        throw new FluxKitError(
          'MP4_MOOV_AT_END',
          'this MP4 has its index (moov) at the end of the file; re-mux it with faststart, or use native playback',
        );
      }
      this.pending = this.pending.concat(samples).sort((a, b) => a.offset - b.offset);
    }
  }

  private hasSampleTable(boxes: Box[]): boolean {
    const stsz = findBox(boxes, 'stsz');
    if (!stsz) return false;
    const view = new DataView(stsz.payload.buffer, stsz.payload.byteOffset, stsz.payload.byteLength);
    return view.getUint32(8) > 0; // sample_count
  }

  private buildSampleTable(boxes: Box[], track: Track, trackId: number): PendingSample[] {
    const stsz = findBox(boxes, 'stsz')!;
    const stts = findBox(boxes, 'stts');
    const ctts = findBox(boxes, 'ctts');
    const stsc = findBox(boxes, 'stsc');
    const stss = findBox(boxes, 'stss');
    const stco = findBox(boxes, 'stco');
    const co64 = findBox(boxes, 'co64');

    const sz = new ByteReader(stsz.payload);
    sz.skip(4);
    const uniformSize = sz.u32();
    const sampleCount = sz.u32();
    const sizes: number[] = [];
    if (uniformSize === 0) {
      for (let i = 0; i < sampleCount; i++) sizes.push(sz.u32());
    }

    const chunkOffsets: number[] = [];
    if (stco) {
      const r = new ByteReader(stco.payload);
      r.skip(4);
      const count = r.u32();
      for (let i = 0; i < count; i++) chunkOffsets.push(r.u32());
    } else if (co64) {
      const r = new ByteReader(co64.payload);
      r.skip(4);
      const count = r.u32();
      for (let i = 0; i < count; i++) chunkOffsets.push(r.u64());
    }

    const stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
    if (stsc) {
      const r = new ByteReader(stsc.payload);
      r.skip(4);
      const count = r.u32();
      for (let i = 0; i < count; i++) {
        stscEntries.push({ firstChunk: r.u32(), samplesPerChunk: r.u32() });
        r.u32();
      }
    }

    const decodeDeltas: RunLength[] = [];
    if (stts) {
      const r = new ByteReader(stts.payload);
      r.skip(4);
      const count = r.u32();
      for (let i = 0; i < count; i++) decodeDeltas.push({ count: r.u32(), value: r.u32() });
    }

    const cttsEntries: RunLength[] = [];
    if (ctts) {
      const r = new ByteReader(ctts.payload);
      const version = r.u8();
      r.u24();
      const count = r.u32();
      for (let i = 0; i < count; i++) {
        const c = r.u32();
        cttsEntries.push({ count: c, value: version === 1 ? r.i32() : r.u32() });
      }
    }

    const syncSamples = new Set<number>();
    if (stss) {
      const r = new ByteReader(stss.payload);
      r.skip(4);
      const count = r.u32();
      for (let i = 0; i < count; i++) syncSamples.add(r.u32());
    }

    let sttsIndex = 0;
    let sttsRemaining = decodeDeltas[0]?.count ?? 0;
    let cttsIndex = 0;
    let cttsRemaining = cttsEntries[0]?.count ?? 0;
    let dts = 0;
    let sampleIndex = 0;
    let scIndex = 0;
    const samples: PendingSample[] = [];

    for (let chunk = 1; chunk <= chunkOffsets.length && sampleIndex < sampleCount; chunk++) {
      while (scIndex + 1 < stscEntries.length && stscEntries[scIndex + 1].firstChunk <= chunk) scIndex++;
      const samplesPerChunk = stscEntries[scIndex]?.samplesPerChunk ?? 0;
      let offset = chunkOffsets[chunk - 1];

      for (let i = 0; i < samplesPerChunk && sampleIndex < sampleCount; i++) {
        const size = uniformSize || sizes[sampleIndex] || 0;
        const delta = decodeDeltas[sttsIndex]?.value ?? 0;

        let cts = 0;
        if (cttsEntries.length > 0) {
          const entry = cttsEntries[cttsIndex];
          cts = entry?.value ?? 0;
          cttsRemaining--;
          if (cttsRemaining <= 0) {
            cttsIndex++;
            cttsRemaining = cttsEntries[cttsIndex]?.count ?? 0;
          }
        }

        samples.push({
          offset,
          size,
          dts,
          pts: dts + cts,
          duration: delta,
          keyframe:
            syncSamples.size > 0 ? syncSamples.has(sampleIndex + 1) : track.kind === 'video' ? true : true,
          trackId,
        });

        offset += size;
        dts += delta;
        sampleIndex++;

        sttsRemaining--;
        if (sttsRemaining <= 0) {
          sttsIndex++;
          sttsRemaining = decodeDeltas[sttsIndex]?.count ?? 0;
        }
      }
    }
    return samples;
  }

  private parseVideoTrack(
    stsd: Uint8Array,
    trackId: number,
    timescale: number,
    tkhdWidth: number,
    tkhdHeight: number,
  ): VideoTrack | null {
    const r = new ByteReader(stsd);
    r.skip(4);
    r.u32(); // entry count
    if (r.remaining < 8) return null;
    const entrySize = r.u32();
    const format = r.fourcc();
    if (format !== 'avc1' && format !== 'avc3' && format !== 'hvc1' && format !== 'hev1') return null;

    const entryStart = r.offset;
    r.skip(6);
    r.u16(); // data reference index
    r.skip(16); // pre_defined + reserved + pre_defined[3]
    const width = r.u16();
    const height = r.u16();
    r.skip(50); // resolutions, reserved, frame_count, compressorname, depth, pre_defined

    const childStart = entryStart + 78;
    const entryEnd = entryStart - 8 + entrySize;
    const childBoxes = readBoxes(stsd.subarray(childStart, entryEnd));

    if (format === 'avc1' || format === 'avc3') {
      const avcC = childBoxes.find((b) => b.type === 'avcC');
      if (!avcC) return null;
      const config = avcC.payload.slice();
      const parsed = parseAvcC(config);
      return {
        kind: 'video',
        id: trackId,
        codec: 'avc',
        timescale,
        width: width || parsed.info?.width || tkhdWidth || 0,
        height: height || parsed.info?.height || tkhdHeight || 0,
        fps: parsed.info?.fps,
        codecPrivate: config,
        profile: parsed.info?.profile,
        level: parsed.info?.level,
      };
    }

    const hvcC = childBoxes.find((b) => b.type === 'hvcC');
    if (!hvcC) return null;
    const config = hvcC.payload.slice();
    const parsed = parseHvcC(config);
    return {
      kind: 'video',
      id: trackId,
      codec: 'hevc',
      timescale,
      width: width || parsed.info?.width || tkhdWidth || 0,
      height: height || parsed.info?.height || tkhdHeight || 0,
      codecPrivate: config,
      profile: parsed.info?.profileIdc,
      level: parsed.info?.levelIdc,
    };
  }

  private parseAudioTrack(stsd: Uint8Array, trackId: number, timescale: number): AudioTrack | null {
    const r = new ByteReader(stsd);
    r.skip(4);
    r.u32();
    if (r.remaining < 8) return null;
    const entrySize = r.u32();
    const format = r.fourcc();

    const entryStart = r.offset;
    r.skip(6);
    r.u16(); // data reference index
    r.skip(8); // reserved
    const channels = r.u16();
    r.skip(6); // samplesize + pre_defined + reserved
    const sampleRate = r.u32() >>> 16;

    if (format === 'alaw' || format === 'ulaw') {
      // G.711 in fMP4 (ZLMediaKit and some cameras use this).
      return {
        kind: 'audio',
        id: trackId,
        codec: format === 'alaw' ? 'g711a' : 'g711u',
        timescale,
        sampleRate: sampleRate || 8000,
        channels: channels || 1,
      };
    }
    if (format === 'ec-3' || format === 'ac-3') {
      this.sink.onError?.(new FluxKitError('UNSUPPORTED_AUDIO', `Dolby ${format} audio is not supported`));
      return null;
    }
    if (format !== 'mp4a') return null;

    const childStart = entryStart + 28;
    const childBytes = stsd.subarray(childStart, entryStart + (entrySize - 8));
    const childBoxes = readBoxes(childBytes);
    const esds = childBoxes.find((b) => b.type === 'esds');
    let asc: Uint8Array | undefined;
    if (esds) {
      const found = parseEsds(esds.payload);
      if (found) asc = found;
    }
    let sampleRateOut = sampleRate || 44100;
    let channelsOut = channels || 2;
    if (asc) {
      try {
        const parsed = parseAudioSpecificConfig(asc);
        sampleRateOut = parsed.sampleRate || sampleRateOut;
        channelsOut = parsed.channels || channelsOut;
      } catch {
        // keep container values
      }
    }
    return {
      kind: 'audio',
      id: trackId,
      codec: 'aac',
      timescale,
      sampleRate: sampleRateOut,
      channels: channelsOut,
      codecPrivate: asc ?? buildAudioSpecificConfig(2, sampleRateOut, channelsOut),
    };
  }

  private parseMoof(data: Uint8Array, moofStart: number, headerSize = 8): void {
    const boxes = readBoxes(data);

    for (const traf of findBoxes(boxes, 'traf')) {
      const trafBoxes = readBoxes(traf.payload);
      const tfhd = findBox(trafBoxes, 'tfhd');
      if (!tfhd) continue;

      const r = new ByteReader(tfhd.payload);
      r.u8();
      const flags = r.u24();
      const trackId = r.u32();
      let baseDataOffset = moofStart; // default-base-is-moof / implicit
      if (flags & 0x000001) baseDataOffset = r.u64();
      if (flags & 0x000002) r.u32(); // sample_description_index
      const defaultDuration = flags & 0x000008 ? r.u32() : 0;
      const defaultSize = flags & 0x000010 ? r.u32() : 0;
      const defaultFlags = flags & 0x000020 ? r.u32() : 0;

      const tfdt = findBox(trafBoxes, 'tfdt');
      let dts = 0;
      if (tfdt) {
        const t = new ByteReader(tfdt.payload);
        const version = t.u8();
        t.u24();
        dts = version === 1 ? t.u64() : t.u32();
      }

      let dataCursor = 0;
      let firstTrun = true;
      for (const trun of findBoxes(trafBoxes, 'trun')) {
        const t = new ByteReader(trun.payload);
        const version = t.u8();
        const tflags = t.u24();
        const sampleCount = t.u32();
        let dataOffset = 0;
        if (tflags & 0x000001) dataOffset = t.i32();
        let firstSampleFlags: number | null = null;
        if (tflags & 0x000004) firstSampleFlags = t.u32();

        if (firstTrun) {
          dataCursor =
            tflags & 0x000001 ? baseDataOffset + dataOffset : moofStart + data.length + headerSize + 8;
          firstTrun = false;
        } else if (tflags & 0x000001) {
          dataCursor = baseDataOffset + dataOffset;
        }

        for (let i = 0; i < sampleCount; i++) {
          const duration = tflags & 0x000100 ? t.u32() : defaultDuration;
          const size = tflags & 0x000200 ? t.u32() : defaultSize;
          let sampleFlags = tflags & 0x000400 ? t.u32() : defaultFlags;
          if (i === 0 && firstSampleFlags !== null) sampleFlags = firstSampleFlags;
          const cts = tflags & 0x000800 ? (version === 1 ? t.i32() : t.u32()) : 0;

          const isSync = (sampleFlags & 0x00010000) === 0; // sample_is_non_sync_sample
          this.pending.push({
            offset: dataCursor,
            size,
            dts,
            pts: dts + cts,
            duration,
            keyframe: isSync,
            trackId,
          });
          dataCursor += size;
          dts += duration;
        }
      }
    }
    this.pending.sort((a, b) => a.offset - b.offset);
  }
}

function parseEsds(data: Uint8Array): Uint8Array | null {
  let off = 4; // version + flags
  const readLen = (): number => {
    let len = 0;
    for (let i = 0; i < 4; i++) {
      const b = data[off++];
      len = (len << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return len;
  };
  if (data[off] !== 0x03) return null;
  off++;
  const esLen = readLen();
  const esEnd = Math.min(off + esLen, data.length);
  off += 2; // ES_ID
  const flags = data[off++] ?? 0;
  if (flags & 0x80) off += 2;
  if (flags & 0x40) off += 1 + (data[off] ?? 0);
  if (flags & 0x20) off += 2;

  while (off < esEnd) {
    const tag = data[off++];
    const len = readLen();
    if (tag === 0x04) {
      off += 13;
      const innerTag = data[off++];
      const innerLen = readLen();
      if (innerTag === 0x05) return data.subarray(off, off + innerLen);
      off += innerLen;
    } else {
      off += len;
    }
  }
  return null;
}
