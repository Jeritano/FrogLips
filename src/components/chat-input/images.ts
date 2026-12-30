import { MAX_IMAGE_BYTES } from "../../lib/model-capabilities";

export const IMAGE_MIME_RE = /^image\/(png|jpe?g|webp|gif|bmp|heic|heif|tiff)$/i;
/** Longest side of a sent picture, in pixels; models scale down further. */
const IMAGE_SIDE = 2048;
/** A larger file is not opened at all. */
export const IMAGE_FILE_BYTES = 64 * 1024 * 1024;

/** Draws a picture anew as a PNG, which leaves out its EXIF data (where and
 *  when a photo was taken). A photo is made smaller until it fits
 *  {@link MAX_IMAGE_BYTES}. Returns the raw base64 (no data: prefix), plus the
 *  byte count of the new PNG. */
export async function fileToScrubbedPng(
  file: File,
): Promise<{ base64: string; size_bytes: number }> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error("read failed"));
    r.readAsDataURL(file);
  });
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = () => reject(new Error("decode failed"));
    i.src = dataUrl;
  });
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas unavailable");
  for (let side = IMAGE_SIDE; ; side *= 0.7) {
    const scale = Math.min(1, side / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const png = canvas.toDataURL("image/png");
    const base64 = png.slice(png.indexOf(",") + 1);
    // 4 base64 chars ≈ 3 bytes; ignore padding for an estimate
    const size_bytes = Math.floor((base64.length * 3) / 4);
    if (size_bytes <= MAX_IMAGE_BYTES || side < 256) {
      return { base64, size_bytes };
    }
  }
}
