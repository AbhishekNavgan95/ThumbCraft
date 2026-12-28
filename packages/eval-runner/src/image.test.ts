import { describe, expect, it } from "vitest";
import {
  decodeImage,
  extensionForFormat,
  formatFromFilename,
  formatFromMime,
  mimeForFormat,
} from "./image.js";

function pngBuffer(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write("IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

function jpegBuffer(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(40);
  buffer[0] = 0xff;
  buffer[1] = 0xd8;
  buffer[2] = 0xff;
  buffer[3] = 0xe0;
  buffer.writeUInt16BE(16, 4);
  // bytes 6..19 are APP0 payload
  buffer[20] = 0xff;
  buffer[21] = 0xc0;
  buffer.writeUInt16BE(17, 22);
  buffer[24] = 8;
  buffer.writeUInt16BE(height, 25);
  buffer.writeUInt16BE(width, 27);
  return buffer;
}

function gifBuffer(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(16);
  buffer.write("GIF89a", 0, "ascii");
  buffer.writeUInt16LE(width, 6);
  buffer.writeUInt16LE(height, 8);
  return buffer;
}

function webpVp8xBuffer(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(30);
  buffer.write("RIFF", 0, "ascii");
  buffer.write("WEBP", 8, "ascii");
  buffer.write("VP8X", 12, "ascii");
  buffer.writeUInt32LE(10, 16);
  buffer.writeUIntLE(width - 1, 24, 3);
  buffer.writeUIntLE(height - 1, 27, 3);
  return buffer;
}

function webpVp8Buffer(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(30);
  buffer.write("RIFF", 0, "ascii");
  buffer.write("WEBP", 8, "ascii");
  buffer.write("VP8 ", 12, "ascii");
  buffer.writeUInt32LE(10, 16);
  buffer[23] = 0x9d;
  buffer[24] = 0x01;
  buffer[25] = 0x2a;
  buffer.writeUInt16LE(width, 26);
  buffer.writeUInt16LE(height, 28);
  return buffer;
}

function webpVp8lBuffer(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(25);
  buffer.write("RIFF", 0, "ascii");
  buffer.write("WEBP", 8, "ascii");
  buffer.write("VP8L", 12, "ascii");
  buffer.writeUInt32LE(5, 16);
  buffer[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buffer.writeUInt32LE(bits >>> 0, 21);
  return buffer;
}

describe("image decoding", () => {
  it("decodes PNG dimensions", () => {
    expect(decodeImage(pngBuffer(1280, 720))).toEqual({
      format: "png",
      mimeType: "image/png",
      width: 1280,
      height: 720,
    });
  });

  it("decodes JPEG dimensions through APP and SOF segments", () => {
    expect(decodeImage(jpegBuffer(1024, 576))).toEqual({
      format: "jpeg",
      mimeType: "image/jpeg",
      width: 1024,
      height: 576,
    });
  });

  it("decodes GIF dimensions", () => {
    expect(decodeImage(gifBuffer(320, 240))).toEqual({
      format: "gif",
      mimeType: "image/gif",
      width: 320,
      height: 240,
    });
  });

  it("decodes WebP VP8X dimensions", () => {
    expect(decodeImage(webpVp8xBuffer(900, 1600))).toEqual({
      format: "webp",
      mimeType: "image/webp",
      width: 900,
      height: 1600,
    });
  });

  it("decodes WebP VP8 lossy dimensions", () => {
    expect(decodeImage(webpVp8Buffer(640, 480))).toEqual({
      format: "webp",
      mimeType: "image/webp",
      width: 640,
      height: 480,
    });
  });

  it("decodes WebP VP8L lossless dimensions", () => {
    expect(decodeImage(webpVp8lBuffer(777, 333))).toEqual({
      format: "webp",
      mimeType: "image/webp",
      width: 777,
      height: 333,
    });
  });

  it("rejects invalid, truncated, and unknown payloads", () => {
    expect(decodeImage(Buffer.alloc(0))).toBeNull();
    expect(decodeImage(Buffer.from("not an image"))).toBeNull();
    expect(decodeImage(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    const badPng = pngBuffer(10, 10);
    badPng.writeUInt32BE(0, 16);
    expect(decodeImage(badPng)).toBeNull();
    const badJpeg = jpegBuffer(10, 10);
    badJpeg.writeUInt16BE(0, 25);
    expect(decodeImage(badJpeg)).toBeNull();
    const badGif = gifBuffer(100, 100);
    badGif[0] = 0x58;
    expect(decodeImage(badGif)).toBeNull();
    const badWebp = webpVp8xBuffer(100, 100);
    badWebp.writeUInt32LE(999, 16);
    expect(decodeImage(badWebp)).toBeNull();
  });
});

describe("image format helpers", () => {
  it("maps MIME types", () => {
    expect(formatFromMime("image/jpeg")).toBe("jpeg");
    expect(formatFromMime("image/jpg")).toBe("jpeg");
    expect(formatFromMime("image/png; charset=binary")).toBe("png");
    expect(formatFromMime("image/webp")).toBe("webp");
    expect(formatFromMime("IMAGE/GIF")).toBe("gif");
    expect(formatFromMime("application/octet-stream")).toBeNull();
    expect(formatFromMime(null)).toBeNull();
  });

  it("maps filenames", () => {
    expect(formatFromFilename("photo.JPEG")).toBe("jpeg");
    expect(formatFromFilename("photo.jpg")).toBe("jpeg");
    expect(formatFromFilename("art.png")).toBe("png");
    expect(formatFromFilename("anim.webp")).toBe("webp");
    expect(formatFromFilename("loop.gif")).toBe("gif");
    expect(formatFromFilename("data.bin")).toBeNull();
  });

  it("maps formats to MIME types and extensions", () => {
    expect(mimeForFormat("jpeg")).toBe("image/jpeg");
    expect(mimeForFormat("png")).toBe("image/png");
    expect(mimeForFormat("webp")).toBe("image/webp");
    expect(mimeForFormat("gif")).toBe("image/gif");
    expect(extensionForFormat("jpeg")).toBe("jpg");
    expect(extensionForFormat("png")).toBe("png");
    expect(extensionForFormat("webp")).toBe("webp");
    expect(extensionForFormat("gif")).toBe("gif");
  });
});
