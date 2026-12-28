import { extname } from "node:path";
import type { DecodedImage, ImageFormat } from "./types.js";

function isPng(buffer: Buffer): boolean {
  return (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  );
}

function decodePngSize(buffer: Buffer): { width: number; height: number } | null {
  if (!isPng(buffer)) return null;
  if (buffer.readUInt32BE(8) !== 13) return null;
  if (buffer.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function decodeJpegSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;

  let offset = 2;
  while (offset + 2 <= buffer.length) {
    // Skip fill bytes; a marker is 0xFF followed by its identifier.
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) break;

    const marker = buffer[offset]!;
    offset += 1;

    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buffer.length) break;

    const segmentSize = buffer.readUInt16BE(offset);
    if (segmentSize < 2 || offset + segmentSize > buffer.length) break;

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segmentSize < 7) return null;
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }

    offset += segmentSize;
  }
  return null;
}

function decodeGifSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 10) return null;
  const signature = buffer.toString("ascii", 0, 6);
  if (signature !== "GIF87a" && signature !== "GIF89a") return null;
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height } : null;
}

function decodeWebpSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 16) return null;
  if (buffer.toString("ascii", 0, 4) !== "RIFF") return null;
  if (buffer.toString("ascii", 8, 12) !== "WEBP") return null;

  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const fourcc = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > buffer.length) return null;

    if (fourcc === "VP8X") {
      if (chunkSize < 10) return null;
      const width = 1 + buffer.readUIntLE(dataStart + 4, 3);
      const height = 1 + buffer.readUIntLE(dataStart + 7, 3);
      return width > 0 && height > 0 ? { width, height } : null;
    }

    if (fourcc === "VP8 ") {
      if (chunkSize < 10) return null;
      if (
        buffer[dataStart + 3] !== 0x9d ||
        buffer[dataStart + 4] !== 0x01 ||
        buffer[dataStart + 5] !== 0x2a
      ) {
        return null;
      }
      const width = buffer.readUInt16LE(dataStart + 6) & 0x3fff;
      const height = buffer.readUInt16LE(dataStart + 8) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }

    if (fourcc === "VP8L") {
      if (chunkSize < 5) return null;
      if (buffer[dataStart] !== 0x2f) return null;
      const bits = buffer.readUInt32LE(dataStart + 1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      return { width, height };
    }

    // RIFF chunks are padded to an even byte boundary.
    offset = dataEnd + (chunkSize % 2);
  }

  return null;
}

/**
 * Lightweight structural decode: validates container magic/headers and reads
 * dimensions without decoding pixels or requiring a native image dependency.
 */
export function decodeImage(buffer: Buffer): DecodedImage | null {
  try {
    let format: ImageFormat | null = null;
    let size: { width: number; height: number } | null = null;

    if (isPng(buffer)) {
      format = "png";
      size = decodePngSize(buffer);
    } else if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      format = "jpeg";
      size = decodeJpegSize(buffer);
    } else if (
      buffer.length >= 6 &&
      buffer.toString("ascii", 0, 3) === "GIF"
    ) {
      format = "gif";
      size = decodeGifSize(buffer);
    } else if (
      buffer.length >= 12 &&
      buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WEBP"
    ) {
      format = "webp";
      size = decodeWebpSize(buffer);
    }

    if (!format || !size) return null;
    return {
      format,
      mimeType: mimeForFormat(format),
      width: size.width,
      height: size.height,
    };
  } catch {
    return null;
  }
}

export function formatFromMime(mime: string | null | undefined): ImageFormat | null {
  if (!mime) return null;
  const normalized = mime.split(";")[0]?.trim().toLowerCase();
  switch (normalized) {
    case "image/jpeg":
    case "image/jpg":
    case "image/pjpeg":
      return "jpeg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    default:
      return null;
  }
}

export function formatFromFilename(filename: string): ImageFormat | null {
  switch (extname(filename).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "jpeg";
    case ".png":
      return "png";
    case ".webp":
      return "webp";
    case ".gif":
      return "gif";
    default:
      return null;
  }
}

export function mimeForFormat(format: ImageFormat): string {
  return `image/${format === "jpeg" ? "jpeg" : format}`;
}

export function extensionForFormat(format: ImageFormat): string {
  return format === "jpeg" ? "jpg" : format;
}
