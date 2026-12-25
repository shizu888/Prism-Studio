import type { AssetItem, MaskBufferData } from '@shared/types';
import { computeMaskBbox, rgbaToPngBytes } from './imageUtils';

export interface CleanupRegion {
  id: string;
  label: string;
  score: number;
  bbox: [number, number, number, number];
  area: number;
  polygon: Array<[number, number]>;
}

interface CleanupScanCacheEntry {
  width: number;
  height: number;
  blocks: CleanupRegion[];
  status: 'scanning' | 'ready';
}

const scanCache = new Map<string, CleanupScanCacheEntry>();
const inFlight = new Set<string>();

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 导入后后台静默“清理识别”：轻量 YOLO11n-seg 在 CPU 识别主要区块，
 * 不占用本地显卡重模型显存，不阻塞导入流程。
 */
export async function scheduleCleanupScan(asset: AssetItem): Promise<void> {
  if (scanCache.has(asset.id) || inFlight.has(asset.id)) return;
  const api = (window as any).prismAPI;
  if (!api?.sidecarScan) return;

  inFlight.add(asset.id);
  scanCache.set(asset.id, {
    width: asset.previewWidth,
    height: asset.previewHeight,
    blocks: [],
    status: 'scanning'
  });

  try {
    const imagePng = await rgbaToPngBytes(
      asset.previewRgba,
      asset.previewWidth,
      asset.previewHeight
    );
    for (let attempt = 0; attempt < 6; attempt++) {
      const res = await api.sidecarScan({ imagePng });
      if (res?.ok) {
        scanCache.set(asset.id, {
          width: res.width ?? asset.previewWidth,
          height: res.height ?? asset.previewHeight,
          blocks: Array.isArray(res.blocks) ? res.blocks : [],
          status: 'ready'
        });
        return;
      }
      if (attempt < 5) await delay(1800);
    }
    scanCache.delete(asset.id);
  } catch {
    scanCache.delete(asset.id);
  } finally {
    inFlight.delete(asset.id);
  }
}

export function getCleanupRegions(assetId: string): CleanupRegion[] {
  return scanCache.get(assetId)?.blocks ?? [];
}

export function getCleanupRegionSummary(assetId: string): Array<{
  id: string;
  label: string;
  score: number;
  bbox: [number, number, number, number];
  area: number;
}> {
  return getCleanupRegions(assetId).map((b) => ({
    id: b.id,
    label: b.label,
    score: b.score,
    bbox: b.bbox,
    area: b.area
  }));
}

/**
 * 将跨多个区块的目标合并为一个蒙版：多边形并集栅格化（缺多边形时回退 bbox 矩形）。
 */
export function mergeRegionsToMask(
  assetId: string,
  blockIds: string[],
  width: number,
  height: number
): MaskBufferData | null {
  const all = getCleanupRegions(assetId);
  if (all.length === 0) return null;
  const wanted = new Set(blockIds);
  const picked = all.filter((b) => wanted.has(b.id));
  if (picked.length === 0) return null;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#ffffff';

  for (const block of picked) {
    if (block.polygon && block.polygon.length >= 3) {
      ctx.beginPath();
      block.polygon.forEach((pt, idx) => {
        const x = Math.max(0, Math.min(width, pt[0] * width));
        const y = Math.max(0, Math.min(height, pt[1] * height));
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.closePath();
      ctx.fill('nonzero');
    } else {
      const [bx, by, bw, bh] = block.bbox;
      ctx.fillRect(bx * width, by * height, bw * width, bh * height);
    }
  }

  const img = ctx.getImageData(0, 0, width, height).data;
  const alpha = new Uint8Array(width * height);
  for (let i = 0; i < alpha.length; i++) {
    alpha[i] = img[i * 4];
  }
  const bbox = computeMaskBbox(alpha, width, height);
  const id = `mask_blocks_${Date.now().toString(36)}`;
  return { id, width, height, alpha, bbox };
}
