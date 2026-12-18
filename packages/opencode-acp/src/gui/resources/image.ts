import type { ContentBlockDto } from "../types";

// Leave half the window's 128 image slots for the host and other plugins.
const MAX_CACHED_IMAGES = 64;
const MAX_DATA_URL_BYTES = 16 * 1024 * 1024;

type ImageBlock = Extract<ContentBlockDto, { type: "image" }>;

export function makeImageBlockKey(taskScope: string, blockKey: string): string {
  return `${taskScope}\n${blockKey}`;
}

export interface ImageCache {
  getOrLoadImage(scope: string, cacheKey: string, block: ImageBlock): ImageId | null;
  imageVersionsForScope(scope: string): string;
  imageVersionsForPrefix(scope: string, keyPrefix: string): string;
}

export interface ImageCacheController extends ImageCache {
  clearByScope(matchesScope: (scope: string) => boolean): void;
  dispose(): void;
}

interface ImageSource {
  failed: boolean;
}

export function createImageCache(ctx: WindowContext): ImageCacheController {
  const Images = ctx.GetService("Images");
  const sources = new WeakMap<ImageBlock, ImageSource>();
  const entries = new Map<string, { scope: string; source: ImageSource; id: ImageId }>();
  const references = new Map<ImageId, number>();

  function isUsable(id: ImageId, source: ImageSource): boolean {
    const state = Images.State(id);
    if (state.status !== "failed") return true;
    // Host eviction is retryable; decode failures stay with the source.
    source.failed = state.error !== "no such image";
    return false;
  }

  function release(key: string): void {
    const entry = entries.get(key);
    if (entry === undefined) return;
    entries.delete(key);
    const count = references.get(entry.id)! - 1;
    if (count > 0) references.set(entry.id, count);
    else {
      references.delete(entry.id);
      Images.Release(entry.id);
    }
  }

  function getOrLoadImage(scope: string, cacheKey: string, block: ImageBlock): ImageId | null {
    if (task.signal.aborted) return null;
    const existing = entries.get(cacheKey);
    let evictionKey: string | undefined;
    if (existing === undefined && entries.size >= MAX_CACHED_IMAGES) {
      // The host pins visible images. Evicting this scope during render would reload them on the next frame.
      for (const [key, entry] of entries) {
        if (entry.scope !== scope) {
          evictionKey = key;
          break;
        }
      }
      if (evictionKey === undefined) return null;
    }

    let source = sources.get(block);
    if (source === undefined) {
      source = { failed: false };
      sources.set(block, source);
    }

    if (existing?.source === source && isUsable(existing.id, source)) {
      entries.delete(cacheKey);
      entries.set(cacheKey, existing);
      return existing.id;
    }

    const prefix = `data:${block.mimeType};base64,`;
    if (source.failed || prefix.length + block.data.length > MAX_DATA_URL_BYTES) {
      release(cacheKey);
      return null;
    }

    const id = Images.Load(prefix + block.data, { maxSize: 1024 });
    // Load deduplicates by content. Acquire the new reference before releasing a previous block that may share it.
    references.set(id, (references.get(id) ?? 0) + 1);
    release(cacheKey);
    entries.set(cacheKey, { scope, source, id });
    if (!isUsable(id, source)) {
      release(cacheKey);
      return null;
    }
    if (evictionKey !== undefined) release(evictionKey);
    return id;
  }

  function versions(scope: string, prefix: string): string {
    const parts: string[] = [];
    for (const [key, entry] of entries) {
      if (entry.scope !== scope || !key.startsWith(prefix)) continue;
      const state = Images.State(entry.id);
      parts.push(`${key}=${entry.id}:${state.status}:${state.width ?? 0}x${state.height ?? 0}`);
    }
    if (parts.length > 1) parts.sort();
    return parts.join(",");
  }

  function clearByScope(matchesScope: (scope: string) => boolean): void {
    for (const [key, entry] of entries) {
      if (matchesScope(entry.scope)) release(key);
    }
  }

  return {
    getOrLoadImage,
    imageVersionsForScope: (scope) => versions(scope, ""),
    imageVersionsForPrefix: versions,
    clearByScope,
    dispose: () => clearByScope(() => true),
  };
}
