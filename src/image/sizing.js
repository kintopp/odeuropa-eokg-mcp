// Fits an image to what a vision model accepts without downscaling it, by resizing on the server: the Odeuropa
// image server is not IIIF and serves one fixed copy, so a smaller copy can only be made here.

import sharp from 'sharp';
import { VISION_PATCH, VISION_MAX_EDGE, VISION_MAX_TOKENS, VISION_JPEG_QUALITY } from '../config.js';
import { ToolError } from '../lib/errors.js';

const tokens = (w, h) => Math.ceil(w / VISION_PATCH) * Math.ceil(h / VISION_PATCH);
const fits = (w, h) => w <= VISION_MAX_EDGE && h <= VISION_MAX_EDGE && tokens(w, h) <= VISION_MAX_TOKENS;

/**
 * The largest size at this aspect ratio that fits, never larger than the image itself. The long edge is scanned down
 * from the cap and the short edge rounded from it, so the first fit is the answer and no monotonicity needs proving.
 */
function visionSize(width, height) {
  if (fits(width, height)) return { width, height };
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  let l = Math.min(long, VISION_MAX_EDGE);
  let s;
  // Terminates: a square fits at 1932 px, and the short edge never exceeds the long one.
  for (; ; l--) {
    s = Math.max(1, Math.round((l * short) / long));
    if (tokens(l, s) <= VISION_MAX_TOKENS) break;
  }
  return width >= height ? { width: l, height: s } : { width: s, height: l };
}

/**
 * The image as the model should receive it. An image that already fits is returned untouched; a larger one is
 * downscaled to a JPEG at the largest fitting size. `resized` is the delivered size, or null when untouched.
 */
export async function fitForVision({ buffer, mimeType }, dims) {
  const target = visionSize(dims.width, dims.height);
  if (target.width === dims.width && target.height === dims.height) return { buffer, mimeType, resized: null };
  try {
    const out = await sharp(buffer)
      .resize(target.width, target.height, { fit: 'fill' })
      .jpeg({ quality: VISION_JPEG_QUALITY })
      .toBuffer();
    return { buffer: out, mimeType: 'image/jpeg', resized: target };
  } catch {
    throw new ToolError(
      `The image is ${dims.width}×${dims.height} px, over what a vision model accepts, and could not be decoded to make a smaller copy.`,
      'Open image_url in a browser instead.',
    );
  }
}
