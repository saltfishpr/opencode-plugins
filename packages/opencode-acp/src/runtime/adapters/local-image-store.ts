import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import type { LocalImageStore, ResolvedLocalImage } from "./types.js";

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGES_PER_STORE = 64;
const MAX_TOTAL_IMAGE_BYTES = 32 * 1024 * 1024;

function sniffImageMimeType(data: Buffer): string | null {
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  if (data.length >= 6) {
    const header = data.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") {
      return "image/gif";
    }
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) {
    return "image/bmp";
  }
  return null;
}

function loadResolvedImage(resolvedPath: string): ResolvedLocalImage | null {
  let stats;
  try {
    stats = statSync(resolvedPath);
  } catch {
    return null;
  }
  if (!stats.isFile() || stats.size > MAX_IMAGE_BYTES) return null;

  let data: Buffer;
  try {
    data = readFileSync(resolvedPath);
  } catch {
    return null;
  }
  if (data.length > MAX_IMAGE_BYTES) return null;

  const mimeType = sniffImageMimeType(data);
  if (mimeType === null) return null;

  return {
    path: resolvedPath,
    mimeType,
    base64: data.toString("base64"),
    bytes: data.length,
  };
}

class FileLocalImageStore implements LocalImageStore {
  private readonly cache = new Map<string, ResolvedLocalImage>();
  private totalBytes = 0;

  constructor(private readonly cwd: string) {}

  resolve(inputPath: string): ResolvedLocalImage | null {
    const resolvedPath = resolve(this.cwd, inputPath);
    const cached = this.cache.get(resolvedPath);
    if (cached !== undefined) {
      return cached;
    }

    const image = loadResolvedImage(resolvedPath);
    if (image === null) return null;
    if (this.cache.size >= MAX_IMAGES_PER_STORE) return null;
    if (this.totalBytes + image.bytes > MAX_TOTAL_IMAGE_BYTES) return null;

    this.cache.set(resolvedPath, image);
    this.totalBytes += image.bytes;
    return image;
  }

  clear(): void {
    this.cache.clear();
    this.totalBytes = 0;
  }
}

export function createLocalImageStore(cwd: string): LocalImageStore {
  return new FileLocalImageStore(cwd);
}
