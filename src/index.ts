/**
 * FluxKit public entry point.
 *
 * @packageDocumentation
 */

export { FluxKit, VERSION } from './player';
export { FluxKit as default } from './player';

export * from './types';
export { resolveOptions, detectProtocol, DEFAULTS } from './config';

export { FlvDemuxer, FlvTagParser, FLV_TIMESCALE } from './demux/flv';
export { Mp4Demuxer } from './demux/mp4';
export { TsDemuxer, TS_TIMESCALE } from './demux/ts';
export {
  parseMasterPlaylist,
  parseMediaPlaylist,
  parseMediaRenditions,
  parseAttributes,
  selectVariant,
  resolveUrl,
  type HlsMediaPlaylist,
  type HlsSegment,
  type HlsVariant,
} from './demux/hls';

export { StreamSource } from './source/stream';
export { HlsSource } from './source/hls';

export { MseRenderer } from './render/mse';
export { WebCodecsRenderer, isWebCodecsSupported } from './render/webcodecs';
export { SoftwareRenderer } from './render/software';
export {
  createSoftwareDecoder,
  installSoftWorker,
  type SoftFrame,
  type SoftVideoDecoder,
  type SoftLoaders,
  type SoftWorkerResponse,
  type SoftWorkerScope,
} from './soft';
export { Libde265Decoder } from './soft/libde265';
export { H264BsdDecoder } from './soft/h264bsd';

export {
  buildInitSegment,
  Fmp4Muxer,
  mimeTypeFor,
  videoMimeType,
  audioMimeType,
  codecLabel,
} from './remux/fmp4';

export {
  parseAvcSps,
  buildAvcC,
  avcCodecString,
  avccToAnnexB,
  splitAnnexB,
  nalsToAvcc,
  isAvcKeyframe,
} from './codec/h264';
export { parseHevcSps, buildHvcC, hevcCodecString, isHevcKeyframe } from './codec/h265';
export { parseAudioSpecificConfig, buildAudioSpecificConfig, aacCodecString, parseAdts } from './codec/aac';
export { parseAvcC, parseHvcC } from './codec/config';
export { decodeG711, decodeG711Float, type G711Law } from './codec/g711';

export { HttpStream, fetchText, fetchBytes } from './io/http';
export { WsTransport, WsStream } from './io/websocket';

export { encodeAmf0, decodeAmf0, encodeAmf0Values, decodeAmf0All } from './protocol/amf0';

export { Timeline } from './pipeline/timeline';
export { Segmenter } from './pipeline/segmenter';
