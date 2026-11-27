import { describe, expect, it } from 'vitest';
import { parseMasterPlaylist, parseMediaPlaylist } from '../src/demux/hls';

const BASE = 'https://cdn.example.com/live/index.m3u8';

describe('HLS playlists', () => {
  it('parses a master playlist and resolves relative URIs', () => {
    const text = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"
high/index.m3u8
`;
    const variants = parseMasterPlaylist(text, BASE);
    expect(variants).toHaveLength(2);
    expect(variants[0].bandwidth).toBe(800000);
    expect(variants[1].uri).toBe('https://cdn.example.com/live/high/index.m3u8');
  });

  it('parses a VOD media playlist with keyframes', () => {
    const text = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4"
#EXTINF:5.005,
seg0.m4s
#EXTINF:5.005,
seg1.m4s
#EXT-X-ENDLIST
`;
    const playlist = parseMediaPlaylist(text, BASE);
    expect(playlist.targetDuration).toBe(6);
    expect(playlist.mediaSequence).toBe(10);
    expect(playlist.endList).toBe(true);
    expect(playlist.segments).toHaveLength(2);
    expect(playlist.segments[0].sequence).toBe(10);
    expect(playlist.segments[1].sequence).toBe(11);
    expect(playlist.segments[0].map).toBe('https://cdn.example.com/live/init.mp4');
    expect(playlist.segments[0].uri).toBe('https://cdn.example.com/live/seg0.m4s');
  });

  it('parses live playlists with discontinuity and keys', () => {
    const text = `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:42
#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x000102030405060708090a0b0c0d0e0f,KEYFORMAT="identity"
#EXTINF:2.0,
a.ts
#EXT-X-DISCONTINUITY
#EXTINF:2.0,
b.ts
`;
    const playlist = parseMediaPlaylist(text, BASE);
    expect(playlist.endList).toBe(false);
    expect(playlist.encrypted).toBe(true);
    expect(playlist.segments[0].key?.uri).toBe('https://cdn.example.com/live/key.bin');
    expect(playlist.segments[0].key?.iv).toBe('0x000102030405060708090a0b0c0d0e0f');
    expect(playlist.segments[0].key?.keyformat).toBe('identity');
    expect(playlist.segments[1].discontinuity).toBe(true);
    expect(playlist.discontinuitySequence).toBe(0);
  });

  it('parses the discontinuity sequence across playlist reloads', () => {
    const text = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:100
#EXT-X-DISCONTINUITY-SEQUENCE:7
#EXTINF:4,
a.ts
#EXT-X-DISCONTINUITY
#EXTINF:4,
b.ts
#EXT-X-ENDLIST
`;
    const playlist = parseMediaPlaylist(text, BASE);
    expect(playlist.discontinuitySequence).toBe(7);
    expect(playlist.segments[0].discontinuity).toBe(false);
    expect(playlist.segments[1].discontinuity).toBe(true);
  });

  it('parses LL-HLS parts and server control tags', () => {
    const text = `#EXTM3U
#EXT-X-VERSION:9
#EXT-X-TARGETDURATION:2
#EXT-X-PART-INF:PART-TARGET=0.5
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=1.5
#EXT-X-MEDIA-SEQUENCE:20
#EXTINF:2,
#EXT-X-PART:DURATION=0.5,URI="seg20.part0.ts",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.5,URI="seg20.part1.ts"
seg20.ts
#EXT-X-PART:DURATION=0.5,URI="seg21.part0.ts",INDEPENDENT=YES
`;
    const playlist = parseMediaPlaylist(text, BASE);
    expect(playlist.partTarget).toBe(0.5);
    expect(playlist.canBlockReload).toBe(true);
    expect(playlist.partHoldBack).toBe(1.5);
    expect(playlist.segments).toHaveLength(2);

    const complete = playlist.segments[0];
    expect(complete.complete).toBe(true);
    expect(complete.sequence).toBe(20);
    expect(complete.parts).toHaveLength(2);
    expect(complete.parts[0].independent).toBe(true);
    expect(complete.parts[1].uri).toBe('https://cdn.example.com/live/seg20.part1.ts');

    const partial = playlist.segments[1];
    expect(partial.complete).toBe(false);
    expect(partial.sequence).toBe(21);
    expect(partial.uri).toBe('');
    expect(partial.duration).toBe(0.5);
    expect(partial.parts).toHaveLength(1);
  });

  it('parses part byte ranges and gaps', () => {
    const text = `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-PART:DURATION=1,URI="all.ts",BYTERANGE="500@0"
#EXT-X-PART:DURATION=1,URI="all.ts",BYTERANGE="500@500",GAP=YES
`;
    const playlist = parseMediaPlaylist(text, BASE);
    const segment = playlist.segments[0];
    expect(segment.complete).toBe(false);
    expect(segment.parts[0].byterange).toEqual({ offset: 0, length: 500 });
    expect(segment.parts[1].byterange).toEqual({ offset: 500, length: 500 });
    expect(segment.parts[1].gap).toBe(true);
  });

  it('handles part byte-range offsets and URI-less gap parts', () => {
    const text = `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-PART:DURATION=0.5,URI="all.ts",BYTERANGE="100@0"
#EXT-X-PART:DURATION=0.5,URI="all.ts",BYTERANGE="200"
#EXT-X-PART:DURATION=0.5,GAP=YES
`;
    const playlist = parseMediaPlaylist(text, BASE);
    const parts = playlist.segments[0].parts;
    expect(parts).toHaveLength(3);
    expect(parts[1].byterange).toEqual({ offset: 100, length: 200 });
    expect(parts[2]).toMatchObject({ uri: '', gap: true, duration: 0.5 });
  });

  it('handles byte ranges', () => {
    const text = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXTINF:4,
#EXT-X-BYTERANGE:1000@0
all.ts
#EXTINF:4,
#EXT-X-BYTERANGE:2000
all.ts
#EXT-X-ENDLIST
`;
    const playlist = parseMediaPlaylist(text, BASE);
    expect(playlist.segments[0].byterange).toEqual({ offset: 0, length: 1000 });
    expect(playlist.segments[1].byterange).toEqual({ offset: 1000, length: 2000 });
  });
});
