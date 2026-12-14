import sharp from 'sharp';
import { z } from 'zod';
import { Failure } from './security.js';
export const encodedImage = z
  .string()
  .min(4)
  .max(2796204)
  .base64()
  .describe('Base64 PNG or JPEG, maximum 2 MiB and 12 megapixels');
export async function image(encoded: string) {
  try {
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > 2097152) throw Error();
    // Check signature before opening the decoder, then fully decode, strip metadata and serve JPEG only.
    if (
      !bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) &&
      !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    )
      throw Error();
    const source = sharp(bytes, { limitInputPixels: 12000000, failOn: 'warning' });
    const meta = await source.metadata();
    if (!['png', 'jpeg'].includes(meta.format) || (meta.pages ?? 1) > 1) throw Error();
    const output = await source
      .rotate()
      .flatten({ background: '#fff' })
      .resize({ width: 2200, height: 2200, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 92 })
      .toBuffer();
    if (output.length > 4194304) throw Error();
    return output;
  } catch {
    throw new Failure(400, 'proof');
  }
}
