declare module '@enaium/openh264-kmp' {
  export interface OpenH264Shim {
    versionString(): string;
    decoderCreate(): number;
    decoderDestroy(pointer: number): void;
    decode(pointer: number, payloadBase64: string, pts: number): number;
    flush(pointer: number): number;
    frameBlob(pointer: number): string;
  }
  export function initOpenH264Kmp(source?: string | URL | Uint8Array | ArrayBuffer): Promise<OpenH264Shim>;
  export default initOpenH264Kmp;
}
