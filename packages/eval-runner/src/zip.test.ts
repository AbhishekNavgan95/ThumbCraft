import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { makeTempDir, removeDir } from "./test/helpers.js";
import { crc32, createZip, writeZipFile } from "./zip.js";

interface ParsedEntry {
  path: string;
  data: Buffer;
  method: number;
}

function parseZip(buffer: Buffer): ParsedEntry[] {
  const endOffset = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(endOffset).toBeGreaterThanOrEqual(0);
  const entryCount = buffer.readUInt16LE(endOffset + 10);
  const centralOffset = buffer.readUInt32LE(endOffset + 16);
  expect(entryCount).toBe(buffer.readUInt16LE(endOffset + 8));
  expect(entryCount).toBe(buffer.readUInt16LE(endOffset + 10));
  if (entryCount > 0) {
    expect(buffer.readUInt32LE(centralOffset)).toBe(0x02014b50);
  }

  const entries: ParsedEntry[] = [];
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    expect(buffer.readUInt32LE(offset)).toBe(0x02014b50);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);

    expect(buffer.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed);
    entries.push({ path: name, data, method });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

describe("crc32", () => {
  it("matches known CRC32 vectors", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
    expect(crc32(Buffer.alloc(0))).toBe(0);
    expect(crc32(Buffer.from("hello"))).toBe(0x3610a686);
  });
});

describe("createZip", () => {
  it("creates a readable archive with stored and deflated entries", () => {
    const repeated = Buffer.from("thumbnail-eval-data-".repeat(200));
    const tiny = Buffer.from("x");
    const zip = createZip([
      { path: "README.md", data: repeated, modifiedAt: new Date("2026-05-06T07:08:09Z") },
      { path: "cases/c1/result.json", data: Buffer.from("{}") },
      { path: "tiny.txt", data: tiny },
      { path: "unicode-π.txt", data: Buffer.from("utf8") },
    ]);
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    const entries = parseZip(zip);
    expect(entries.map((entry) => entry.path)).toEqual([
      "README.md",
      "cases/c1/result.json",
      "tiny.txt",
      "unicode-π.txt",
    ]);
    expect(entries[0]?.method).toBe(8);
    expect(entries[0]?.data.equals(repeated)).toBe(true);
    expect(entries[1]?.data.toString()).toBe("{}");
    expect(entries[2]?.method).toBe(0);
    expect(entries[3]?.data.toString()).toBe("utf8");
    // General purpose UTF-8 flag is set in local headers.
    expect(createZip([{ path: "π", data: tiny }]).readUInt16LE(6) & 0x0800).toBe(0x0800);
  });

  it("normalizes backslashes and leading slashes", () => {
    const zip = createZip([{ path: "\\folder\\file.txt", data: Buffer.from("ok") }]);
    expect(parseZip(zip)[0]?.path).toBe("folder/file.txt");
  });

  it("handles an empty archive", () => {
    const zip = createZip([]);
    expect(zip.length).toBe(22);
    expect(zip.readUInt32LE(0)).toBe(0x06054b50);
    expect(parseZip(zip)).toEqual([]);
  });

  it("rejects unsafe entry paths", () => {
    for (const path of ["", "/", "../escape.txt", "a/../b.txt", "a//b.txt", "./file.txt"]) {
      expect(() => createZip([{ path, data: Buffer.from("x") }])).toThrow();
    }
  });

  it("writes the archive to disk", () => {
    const dir = makeTempDir();
    try {
      const filePath = join(dir, "out.zip");
      writeZipFile(filePath, [{ path: "a.txt", data: Buffer.from("content") }]);
      const parsed = parseZip(readFileSync(filePath));
      expect(parsed).toHaveLength(1);
      expect(parsed[0]?.data.toString()).toBe("content");
    } finally {
      removeDir(dir);
    }
  });
});
