import type { HistogramData, LayerMaskRef } from '@shared/types';

export interface FrameBuffer {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

export function stableHash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function computeLayerKey(
  prevKey: string,
  layerId: string,
  category: string,
  visible: boolean,
  params: Record<string, unknown>,
  qualityTag: string,
  mask?: LayerMaskRef
): string {
  if (!visible) return prevKey;
  const maskPart = mask ? JSON.stringify(mask) : '';
  return stableHash(`${prevKey}|${layerId}|${category}|${qualityTag}|${JSON.stringify(params)}|${maskPart}`);
}

export class LayerPipelineCache {
  private readonly maxEntries: number;
  private readonly store = new Map<string, FrameBuffer>();

  constructor(maxEntries = 24) {
    this.maxEntries = maxEntries;
  }

  get(key: string): FrameBuffer | undefined {
    const hit = this.store.get(key);
    if (!hit) return undefined;
    this.store.delete(key);
    this.store.set(key, hit);
    return hit;
  }

  set(key: string, frame: FrameBuffer): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, frame);
  }

  clear(): void {
    this.store.clear();
  }
}

export function computeHistogram(rgba: Uint8ClampedArray): HistogramData {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const luma = new Uint32Array(256);

  for (let i = 0; i < rgba.length; i += 4) {
    const rv = rgba[i];
    const gv = rgba[i + 1];
    const bv = rgba[i + 2];
    r[rv]++;
    g[gv]++;
    b[bv]++;
    const y = (rv * 54 + gv * 183 + bv * 19) >> 8;
    luma[y]++;
  }

  let maxCount = 1;
  for (let i = 1; i < 255; i++) {
    if (r[i] > maxCount) maxCount = r[i];
    if (g[i] > maxCount) maxCount = g[i];
    if (b[i] > maxCount) maxCount = b[i];
    if (luma[i] > maxCount) maxCount = luma[i];
  }
  return { r, g, b, luma, maxCount };
}
