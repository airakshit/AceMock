declare module "heic-decode" {
  export interface HeicDecodeOptions {
    buffer: Buffer | Uint8Array | ArrayBuffer;
  }

  export interface DecodedHeicImage {
    width: number;
    height: number;
    data: Uint8ClampedArray;
  }

  function decode(options: HeicDecodeOptions): Promise<DecodedHeicImage>;

  export default decode;
}
