/** SDP parsing for RTSP. */

export interface SdpRtpMap {
  encoding: string;
  clockRate: number;
  channels?: number;
}

export interface SdpMedia {
  type: 'video' | 'audio' | 'application' | 'text';
  port: number;
  protocol: string;
  payloadTypes: number[];
  rtpmap: Record<number, SdpRtpMap>;
  fmtp: Record<number, Record<string, string>>;
  attributes: Record<string, string>;
  control?: string;
  channel?: number;
}

export interface SdpDescription {
  media: SdpMedia[];
  sessionControl?: string;
  baseUrl?: string;
  tool?: string;
}

export function base64ToBytes(input: string): Uint8Array {
  const binary = atob(input.replace(/\s/g, ''));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function hexToBytes(input: string): Uint8Array {
  const clean = input.trim();
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function parseSdp(text: string): SdpDescription {
  const result: SdpDescription = { media: [] };
  let current: SdpMedia | null = null;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.length < 2 || line[1] !== '=') continue;
    const kind = line[0];
    const value = line.slice(2);

    if (kind === 'm') {
      const parts = value.split(/\s+/);
      current = {
        type: parts[0] as SdpMedia['type'],
        port: Number(parts[1]) || 0,
        protocol: parts[2] ?? 'RTP/AVP',
        payloadTypes: parts.slice(3).map(Number),
        rtpmap: {},
        fmtp: {},
        attributes: {},
      };
      result.media.push(current);
      continue;
    }

    if (kind !== 'a') continue;

    const colon = value.indexOf(':');
    const key = colon < 0 ? value : value.slice(0, colon);
    const attrValue = colon < 0 ? '' : value.slice(colon + 1);

    if (!current) {
      if (key === 'control') result.sessionControl = attrValue;
      else if (key === 'tool') result.tool = attrValue;
      else if (key === 'base') result.baseUrl = attrValue;
      continue;
    }

    if (key === 'control') {
      current.control = attrValue;
      continue;
    }
    if (key === 'rtpmap') {
      const [ptStr, rest] = attrValue.split(/\s+/);
      if (!rest) continue;
      const [encoding, clockRate, channels] = rest.split('/');
      current.rtpmap[Number(ptStr)] = {
        encoding,
        clockRate: Number(clockRate) || 90000,
        channels: channels ? Number(channels) : undefined,
      };
      continue;
    }
    if (key === 'fmtp') {
      const space = attrValue.indexOf(' ');
      if (space < 0) continue;
      const pt = Number(attrValue.slice(0, space));
      const map: Record<string, string> = {};
      for (const pair of attrValue.slice(space + 1).split(';')) {
        const eq = pair.indexOf('=');
        if (eq > 0) map[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
      }
      current.fmtp[pt] = map;
      continue;
    }
    current.attributes[key] = attrValue;
  }

  return result;
}

export function resolveControl(control: string | undefined, baseUrl: string): string {
  if (!control || control === '*') return baseUrl;
  if (/^rtsp:\/\//i.test(control)) return control;
  const base = baseUrl.replace(/\/+$/, '');
  return `${base}/${control.replace(/^\/+/, '')}`;
}
