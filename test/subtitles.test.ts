import { describe, expect, it } from 'vitest';
import { parseWebVtt } from '../src/render/subtitles';

describe('WebVTT parser', () => {
  it('parses cues, ids/notes and strips markup', () => {
    const text = `WEBVTT

NOTE this is ignored

cue-1
00:00:01.000 --> 00:00:03.250 line:80%
Hello <b>world</b>
&amp; friends

00:04.000 --> 00:05.000
Second line
`;
    const cues = parseWebVtt(text);
    expect(cues).toHaveLength(2);
    expect(cues[0]).toEqual({ startMs: 1000, endMs: 3250, text: 'Hello world\n& friends' });
    expect(cues[1].startMs).toBe(4000);
    expect(cues[1].text).toBe('Second line');
  });

  it('applies the X-TIMESTAMP-MAP offset', () => {
    const text = `WEBVTT
X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000

00:00:01.000 --> 00:00:02.000
Mapped
`;
    const cues = parseWebVtt(text);
    expect(cues[0].startMs).toBe(11000); // 10s MPEGTS + 1s local
    expect(cues[0].endMs).toBe(12000);
  });

  it('ignores malformed cue blocks', () => {
    const text = `WEBVTT

not a cue

00:00:02.000 --> 00:00:01.000
Backwards
`;
    expect(parseWebVtt(text)).toEqual([]);
  });
});
