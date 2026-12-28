import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { deflateRawSync } from "node:zlib";

export interface ZipEntry {
  /** POSIX-style path inside the archive. */
  path: string;
  data: Buffer;
  /** Optional modification timestamp; defaults to 1980-01-01 when omitted. */
  modifiedAt?: Date;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function normalizeEntryPath(input: string): string {
  const path = input.replaceAll("\\", "/").replace(/^\/+/, "");
  if (path.length === 0) {
    throw new Error("ZIP entry path must not be empty");
  }
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`Unsafe ZIP entry path: ${input}`);
  }
  return path;
}

function dosDateTime(date: Date | undefined): { time: number; date: number } {
  if (!date || Number.isNaN(date.getTime())) {
    // Valid DOS timestamp baseline: 1980-01-01 00:00:00.
    return { time: 0, date: (0 << 9) | (1 << 5) | 1 };
  }
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  return {
    time: (hours << 11) | (minutes << 5) | seconds,
    date: ((year - 1980) << 9) | (month << 5) | day,
  };
}

interface PreparedEntry {
  nameBytes: Buffer;
  method: number;
  crc: number;
  compressed: Buffer;
  uncompressedSize: number;
  dosTime: number;
  dosDate: number;
  localOffset: number;
}

/**
 * Pure-Node ZIP writer using raw deflate and CRC32. Supports UTF-8 filenames
 * (general purpose flag bit 11) and chooses store/deflate per entry.
 */
export function createZip(entries: ZipEntry[]): Buffer {
  if (entries.length > 0xffff) {
    throw new Error("ZIP archive has too many entries (max 65535)");
  }

  const chunks: Buffer[] = [];
  const prepared: PreparedEntry[] = [];
  let offset = 0;

  for (const entry of entries) {
    const normalizedPath = normalizeEntryPath(entry.path);
    const nameBytes = Buffer.from(normalizedPath, "utf8");
    const crc = crc32(entry.data);
    const deflated = deflateRawSync(entry.data);
    const useDeflate = deflated.length < entry.data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : entry.data;
    const { time: dosTime, date: dosDate } = dosDateTime(entry.modifiedAt);

    if (
      entry.data.length > 0xffffffff ||
      payload.length > 0xffffffff ||
      offset > 0xffffffff
    ) {
      throw new Error("ZIP64 archives are not supported");
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    chunks.push(localHeader, nameBytes, payload);
    prepared.push({
      nameBytes,
      method,
      crc,
      compressed: payload,
      uncompressedSize: entry.data.length,
      dosTime,
      dosDate,
      localOffset: offset,
    });
    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDirectoryStart = offset;
  for (const entry of prepared) {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(entry.method, 10);
    header.writeUInt16LE(entry.dosTime, 12);
    header.writeUInt16LE(entry.dosDate, 14);
    header.writeUInt32LE(entry.crc, 16);
    header.writeUInt32LE(entry.compressed.length, 20);
    header.writeUInt32LE(entry.uncompressedSize, 24);
    header.writeUInt16LE(entry.nameBytes.length, 28);
    header.writeUInt16LE(0, 30);
    header.writeUInt16LE(0, 32);
    header.writeUInt16LE(0, 34);
    header.writeUInt16LE(0, 36);
    header.writeUInt32LE(0, 38);
    header.writeUInt32LE(entry.localOffset, 42);
    chunks.push(header, entry.nameBytes);
    offset += header.length + entry.nameBytes.length;
  }

  const centralDirectorySize = offset - centralDirectoryStart;
  if (
    offset > 0xffffffff ||
    centralDirectorySize > 0xffffffff ||
    centralDirectoryStart > 0xffffffff
  ) {
    throw new Error("ZIP64 archives are not supported");
  }

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(prepared.length, 8);
  end.writeUInt16LE(prepared.length, 10);
  end.writeUInt32LE(centralDirectorySize, 12);
  end.writeUInt32LE(centralDirectoryStart, 16);
  end.writeUInt16LE(0, 20);
  chunks.push(end);

  return Buffer.concat(chunks);
}

export function writeZipFile(filePath: string, entries: ZipEntry[]): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, createZip(entries));
}
