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
#EXT-X-KEY:METHOD=AES-128,URI="key.bin"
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
