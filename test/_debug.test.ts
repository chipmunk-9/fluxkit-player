import { describe, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Mp4Demuxer } from '../src/demux/mp4';
describe('a1 init', () => { it('parses', () => {
  const d = new Mp4Demuxer({ onTracks: t => console.log('A1 TRACKS', t.map(x => ({kind:x.kind, codec:x.codec, id:x.id, ts:x.timescale, sr:(x as any).sampleRate, ch:(x as any).channels}))), onSample: s => console.log('sample', s.kind) });
  d.push(new Uint8Array(readFileSync('/tmp/a1init.bin')));
});});
