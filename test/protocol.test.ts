import { describe, expect, it } from 'vitest';
import { md5, buildAuthorization, parseRtmpUrl, parseSdp, parseRtp } from '../src/index';

describe('RTSP helpers', () => {
  it('computes MD5 digests', () => {
    expect(md5('')).toBe('d41d8cd98f00b204e9800998ecf8427e');
    expect(md5('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
    expect(md5('The quick brown fox jumps over the lazy dog')).toBe('9e107d9d372bb6826bd81d3542a419d6');
  });

  it('builds a digest authorization header', () => {
    const header = buildAuthorization(
      'Digest realm="cam", nonce="abc123", qop="auth"',
      { username: 'admin', password: 'secret' },
      'DESCRIBE',
      'rtsp://cam/stream',
    );
    expect(header).toContain('username="admin"');
    expect(header).toContain('uri="rtsp://cam/stream"');
    expect(header).toMatch(/response="[0-9a-f]{32}"/);
  });

  it('parses RTMP urls', () => {
    const url = parseRtmpUrl('rtmp://live.example.com/app/stream1?token=abc');
    expect(url.app).toBe('app');
    expect(url.stream).toBe('stream1?token=abc');
    expect(url.tcUrl).toBe('rtmp://live.example.com/app');
  });
});

describe('SDP', () => {
  it('parses H.264 and AAC tracks', () => {
    const sdp = `v=0
o=- 0 0 IN IP4 0.0.0.0
s=FluxKit
t=0 0
a=control:*
m=video 0 RTP/AVP 96
a=rtpmap:96 H264/90000
a=fmtp:96 packetization-mode=1;sprop-parameter-sets=Z2QAH6zZQFAFuhAAAAMAEAAAAwPI8UKg,aM48gA==
a=control:trackID=0
m=audio 0 RTP/AVP 97
a=rtpmap:97 MPEG4-GENERIC/44100/2
a=fmtp:97 profile-level-id=1;mode=AAC-hbr;sizelength=13;config=1210
a=control:trackID=1
`;
    const parsed = parseSdp(sdp);
    expect(parsed.media).toHaveLength(2);
    expect(parsed.media[0].rtpmap[96].encoding).toBe('H264');
    expect(parsed.media[0].control).toBe('trackID=0');
    expect(parsed.media[1].rtpmap[97].clockRate).toBe(44100);
    expect(parsed.media[1].fmtp[97].config).toBe('1210');
  });
});

describe('RTP', () => {
  it('parses an RTP header', () => {
    const packet = new Uint8Array(12 + 4);
    packet[0] = 0x80;
    packet[1] = 0xe0; // marker + payload type 96
    packet[2] = 0x12;
    packet[3] = 0x34;
    packet[4] = 0;
    packet[5] = 0;
    packet[6] = 0x2d;
    packet[7] = 0xc6;
    packet.set([0x65, 0x88, 0x84, 0x00], 12);
    const rtp = parseRtp(packet);
    expect(rtp?.marker).toBe(true);
    expect(rtp?.payloadType).toBe(96);
    expect(rtp?.sequence).toBe(0x1234);
    expect(rtp?.timestamp).toBe(0x2dc6);
    expect(rtp?.payload).toEqual(Uint8Array.of(0x65, 0x88, 0x84, 0x00));
  });
});
