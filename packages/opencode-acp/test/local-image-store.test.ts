import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createLocalImageStore } from "../src/runtime/adapters/index.js";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

describe("local image store", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "opencode-acp-local-image-store-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("resolves relative paths against cwd and sniffs supported image formats by magic bytes", () => {
    const formats: Array<{ name: string; bytes: Buffer; mimeType: string }> = [
      { name: "image.png", bytes: PNG_BYTES, mimeType: "image/png" },
      { name: "image.jpg", bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), mimeType: "image/jpeg" },
      { name: "image.gif", bytes: Buffer.from("GIF89a"), mimeType: "image/gif" },
      { name: "image.webp", bytes: Buffer.from("RIFF0000WEBP"), mimeType: "image/webp" },
      { name: "image.bmp", bytes: Buffer.from([0x42, 0x4d]), mimeType: "image/bmp" },
    ];

    for (const format of formats) {
      writeFileSync(path.join(dir, format.name), format.bytes);
    }

    const store = createLocalImageStore(dir);
    for (const format of formats) {
      const resolved = store.resolve(format.name);
      expect(resolved?.mimeType).toBe(format.mimeType);
      expect(resolved?.path).toBe(path.join(dir, format.name));
      expect(resolved?.base64).toBe(format.bytes.toString("base64"));
      expect(resolved?.bytes).toBe(format.bytes.length);
    }
  });

  it("rejects missing files, directories, non-images and files over 4 MiB", () => {
    const store = createLocalImageStore(dir);
    expect(store.resolve("missing.png")).toBeNull();
    expect(store.resolve(".")).toBeNull();

    const nonImagePath = path.join(dir, "fake.png");
    writeFileSync(nonImagePath, "not an image");
    expect(store.resolve(nonImagePath)).toBeNull();

    const oversizedPath = path.join(dir, "huge.png");
    const oversizedBytes = Buffer.alloc(4 * 1024 * 1024 + 1);
    PNG_BYTES.copy(oversizedBytes, 0, 0, 8);
    writeFileSync(oversizedPath, oversizedBytes);
    expect(store.resolve(oversizedPath)).toBeNull();
  });

  it("caches successful results by resolved path and does not cache failures", () => {
    const store = createLocalImageStore(dir);
    const imagePath = path.join(dir, "later.png");

    expect(store.resolve(imagePath)).toBeNull();
    writeFileSync(imagePath, PNG_BYTES);

    const first = store.resolve("later.png");
    const second = store.resolve(imagePath);
    expect(first).not.toBeNull();
    expect(first?.base64).toBe(PNG_BYTES.toString("base64"));
    expect(second).toBe(first);
  });

  it("bounds the cache to 64 images and resets it on clear", () => {
    const store = createLocalImageStore(dir);
    const paths: string[] = [];
    for (let index = 0; index < 65; index += 1) {
      const imagePath = path.join(dir, `image-${index}.png`);
      writeFileSync(imagePath, PNG_BYTES);
      paths.push(imagePath);
    }

    for (let index = 0; index < 64; index += 1) {
      expect(store.resolve(paths[index]!)).not.toBeNull();
    }
    expect(store.resolve(paths[64]!)).toBeNull();
    expect(store.resolve(paths[0]!)?.base64).toBe(PNG_BYTES.toString("base64"));

    store.clear();
    expect(store.resolve(paths[64]!)).not.toBeNull();
  });

  it("bounds cached bytes to 32 MiB and resets the budget on clear", () => {
    const imageBytes = 4 * 1024 * 1024;
    const paddedPng = Buffer.alloc(imageBytes);
    PNG_BYTES.copy(paddedPng, 0, 0, 8);
    const store = createLocalImageStore(dir);
    const paths: string[] = [];
    for (let index = 0; index < 9; index += 1) {
      const imagePath = path.join(dir, `large-${index}.png`);
      writeFileSync(imagePath, paddedPng);
      paths.push(imagePath);
    }

    for (let index = 0; index < 8; index += 1) {
      expect(store.resolve(paths[index]!)?.bytes).toBe(imageBytes);
    }
    expect(store.resolve(paths[8]!)).toBeNull();

    store.clear();
    expect(store.resolve(paths[8]!)?.bytes).toBe(imageBytes);
  });
});
