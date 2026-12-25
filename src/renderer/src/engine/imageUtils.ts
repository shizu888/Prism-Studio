import type {
  AssetItem,
  LayerNode,
  MaskBufferData,
  PatchBufferData,
  VersionSnapshot
} from '@shared/types';
import type { IlabSerializedAsset } from '@shared/ilabCodec';

const PREVIEW_MAX_EDGE = 1600;

function loadImageFromUrl(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('无法读取该图片格式'));
    img.src = url;
  });
}

export function extractRgbaFromImage(
  img: HTMLImageElement,
  targetW: number,
  targetH: number
): Uint8ClampedArray {
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, targetW, targetH);
  return ctx.getImageData(0, 0, targetW, targetH).data;
}

export function rgbaToDataUrl(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  maxEdge = 160,
  mime = 'image/jpeg',
  quality = 0.82
): string {
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = width;
  srcCanvas.height = height;
  const sctx = srcCanvas.getContext('2d')!;
  const imgData = new ImageData(new Uint8ClampedArray(rgba), width, height);
  sctx.putImageData(imgData, 0, 0);

  const scale = Math.min(1, maxEdge / Math.max(width, height));
  const dw = Math.max(1, Math.round(width * scale));
  const dh = Math.max(1, Math.round(height * scale));
  const dstCanvas = document.createElement('canvas');
  dstCanvas.width = dw;
  dstCanvas.height = dh;
  const dctx = dstCanvas.getContext('2d')!;
  dctx.drawImage(srcCanvas, 0, 0, dw, dh);
  return dstCanvas.toDataURL(mime, quality);
}

export function rgbaToEncodedBytes(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  format: 'png' | 'jpg' | 'webp',
  qualityPercent: number
): Promise<Uint8Array> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);

  const mime =
    format === 'png' ? 'image/png' : format === 'webp' ? 'image/webp' : 'image/jpeg';
  const q = Math.max(0.1, Math.min(1, qualityPercent / 100));

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      async (blob) => {
        if (!blob) return reject(new Error('导出编码失败'));
        const buf = await blob.arrayBuffer();
        resolve(new Uint8Array(buf));
      },
      mime,
      format === 'png' ? undefined : q
    );
  });
}

export async function decodeBytesToAsset(
  bytes: Uint8Array,
  name: string,
  mimeType = 'image/png',
  presetId?: string
): Promise<AssetItem> {
  const extMatch = name.match(/\.([a-zA-Z0-9]+)$/);
  const ext = extMatch ? extMatch[1].toLowerCase() : mimeType.includes('jpeg') ? 'jpg' : 'png';
  const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], { type: mimeType });
  const blobUrl = URL.createObjectURL(blob);
  const img = await loadImageFromUrl(blobUrl);

  const width = img.naturalWidth;
  const height = img.naturalHeight;
  const scale = Math.min(1, PREVIEW_MAX_EDGE / Math.max(width, height));
  const previewWidth = Math.max(1, Math.round(width * scale));
  const previewHeight = Math.max(1, Math.round(height * scale));
  const previewRgba = extractRgbaFromImage(img, previewWidth, previewHeight);
  const fullRgba = scale >= 0.999 ? previewRgba : undefined;
  const thumbUrl = rgbaToDataUrl(previewRgba, previewWidth, previewHeight, 120);

  const id = presetId || crypto.randomUUID();
  return {
    id,
    name,
    mimeType,
    ext,
    width,
    height,
    originalBlobUrl: blobUrl,
    originalBytes: bytes,
    previewWidth,
    previewHeight,
    previewRgba,
    fullRgba,
    layers: [],
    selectedLayerId: null,
    commits: [
      {
        id: crypto.randomUUID(),
        timestamp: Date.now(),
        source: 'user',
        summary: '原图',
        thumbnailDataUrl: thumbUrl,
        layersSnapshot: []
      }
    ],
    commitCursor: 0,
    snapshots: [],
    masks: {},
    patches: {}
  };
}

export async function ensureFullRgba(asset: AssetItem): Promise<Uint8ClampedArray> {
  if (asset.fullRgba) return asset.fullRgba;
  const img = await loadImageFromUrl(asset.originalBlobUrl);
  const full = extractRgbaFromImage(img, asset.width, asset.height);
  asset.fullRgba = full;
  return full;
}

/* ------------------------------------------------------------------ *
 * 选区蒙版与局部补丁的纯 Canvas2D 编解码工具（零额外依赖）
 * ------------------------------------------------------------------ */

/** 扫描 alpha > 16 的像素，返回归一化 [x, y, w, h]（0..1）；空蒙版返回全 0。 */
export function computeMaskBbox(
  alpha: Uint8Array,
  width: number,
  height: number
): [number, number, number, number] {
  if (!alpha || width <= 0 || height <= 0) return [0, 0, 0, 0];

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      if (alpha[rowOffset + x] > 16) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < 0 || maxY < 0) return [0, 0, 0, 0];

  return [
    minX / width,
    minY / height,
    (maxX - minX + 1) / width,
    (maxY - minY + 1) / height
  ];
}

/** RGBA 缓冲区编码为 PNG 字节。 */
export function rgbaToPngBytes(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): Promise<Uint8Array> {
  return rgbaToEncodedBytes(rgba, width, height, 'png', 100);
}

/** 单通道蒙版编码为灰度 PNG 字节（R=G=B=alpha，A=255）。 */
export function maskAlphaToPngBytes(
  alpha: Uint8Array,
  width: number,
  height: number
): Promise<Uint8Array> {
  const total = Math.max(0, width * height);
  const rgba = new Uint8ClampedArray(total * 4);
  for (let i = 0; i < total; i++) {
    const v = alpha[i];
    const o = i * 4;
    rgba[o] = v;
    rgba[o + 1] = v;
    rgba[o + 2] = v;
    rgba[o + 3] = 255;
  }
  return rgbaToEncodedBytes(rgba, width, height, 'png', 100);
}

/** PNG 字节解码为 RGBA 缓冲区。 */
export async function pngBytesToRgba(
  bytes: Uint8Array
): Promise<{ width: number; height: number; rgba: Uint8ClampedArray }> {
  const blob = new Blob(
    [bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer],
    { type: 'image/png' }
  );
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImageFromUrl(url);
    const width = Math.max(1, img.naturalWidth);
    const height = Math.max(1, img.naturalHeight);
    const rgba = extractRgbaFromImage(img, width, height);
    return { width, height, rgba };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** PNG 字节解码为单通道蒙版（R 通道）并计算归一化包围盒。 */
export async function pngBytesToMaskAlpha(
  bytes: Uint8Array
): Promise<{ width: number; height: number; alpha: Uint8Array; bbox: [number, number, number, number] }> {
  const { width, height, rgba } = await pngBytesToRgba(bytes);
  const total = width * height;
  const alpha = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    alpha[i] = rgba[i * 4];
  }
  return { width, height, alpha, bbox: computeMaskBbox(alpha, width, height) };
}

/** 蒙版是否含有可见像素（阈值 16）。 */
export function isMaskNonEmpty(mask?: { alpha: Uint8Array } | null): boolean {
  const alpha = mask?.alpha;
  if (!alpha) return false;
  for (let i = 0; i < alpha.length; i++) {
    if (alpha[i] > 16) return true;
  }
  return false;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function toPlainBytes(source: ArrayLike<number>, expected: number): Uint8Array {
  const out = new Uint8Array(expected);
  const len = Math.min(expected, source.length);
  for (let i = 0; i < len; i++) out[i] = source[i];
  return out;
}

function toPlainClampedBytes(source: ArrayLike<number>, expected: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(expected);
  const len = Math.min(expected, source.length);
  for (let i = 0; i < len; i++) out[i] = source[i];
  return out;
}

/**
 * 由 .ilab 序列化条目重建 AssetItem（App.tsx 与 DynamicIsland.tsx 共用），
 * 完整恢复图层栈、版本快照、蒙版与局部补丁。
 */
export async function restoreAssetFromIlab(
  item: IlabSerializedAsset,
  binaries: Record<string, Uint8Array>,
  maskBinaries?: Record<string, Uint8Array>,
  patchBinaries?: Record<string, Uint8Array>
): Promise<AssetItem | null> {
  const bin = binaries[item.id];
  if (!bin) return null;

  const asset = await decodeBytesToAsset(bin, item.name, item.mimeType, item.id);
  asset.layers = cloneJson<LayerNode[]>(item.layers || []);
  asset.selectedLayerId = asset.layers[asset.layers.length - 1]?.id ?? null;
  asset.snapshots = cloneJson<VersionSnapshot[]>(item.snapshots || []);

  const masks: Record<string, MaskBufferData> = {};
  for (const meta of item.maskMetas ?? []) {
    const raw = maskBinaries?.[`${item.id}_${meta.id}`];
    if (!raw) continue;
    const alpha = toPlainBytes(raw, meta.width * meta.height);
    const bbox: [number, number, number, number] =
      Array.isArray(meta.bbox) && meta.bbox.length === 4
        ? [meta.bbox[0], meta.bbox[1], meta.bbox[2], meta.bbox[3]]
        : computeMaskBbox(alpha, meta.width, meta.height);
    masks[meta.id] = {
      id: meta.id,
      width: meta.width,
      height: meta.height,
      alpha,
      bbox
    };
  }
  asset.masks = masks;

  const patches: Record<string, PatchBufferData> = {};
  for (const meta of item.patchMetas ?? []) {
    const raw = patchBinaries?.[`${item.id}_${meta.id}`];
    if (!raw) continue;
    const rgba = toPlainClampedBytes(raw, meta.width * meta.height * 4);
    patches[meta.id] = {
      id: meta.id,
      width: meta.width,
      height: meta.height,
      rgba
    };
  }
  asset.patches = patches;

  return asset;
}

/**
 * 将当前工作区序列化为 .ilab v1.1 载荷（含 maskMetas / patchMetas 及对应二进制）。
 */
export function serializeAssetsForIlab(
  assets: Record<string, AssetItem>,
  assetOrder: string[]
): {
  assets: IlabSerializedAsset[];
  binaries: Record<string, Uint8Array>;
  maskBinaries: Record<string, Uint8Array>;
  patchBinaries: Record<string, Uint8Array>;
} {
  const outAssets: IlabSerializedAsset[] = [];
  const binaries: Record<string, Uint8Array> = {};
  const maskBinaries: Record<string, Uint8Array> = {};
  const patchBinaries: Record<string, Uint8Array> = {};

  for (const id of assetOrder) {
    const asset = assets[id];
    if (!asset) continue;

    const maskMetas: NonNullable<IlabSerializedAsset['maskMetas']> = [];
    for (const mask of Object.values(asset.masks ?? {})) {
      if (!mask) continue;
      maskMetas.push({
        id: mask.id,
        width: mask.width,
        height: mask.height,
        bbox: [mask.bbox[0], mask.bbox[1], mask.bbox[2], mask.bbox[3]]
      });
      maskBinaries[`${asset.id}_${mask.id}`] = toPlainBytes(mask.alpha, mask.width * mask.height);
    }

    const patchMetas: NonNullable<IlabSerializedAsset['patchMetas']> = [];
    for (const patch of Object.values(asset.patches ?? {})) {
      if (!patch) continue;
      patchMetas.push({
        id: patch.id,
        width: patch.width,
        height: patch.height
      });
      patchBinaries[`${asset.id}_${patch.id}`] = toPlainBytes(
        patch.rgba,
        patch.width * patch.height * 4
      );
    }

    outAssets.push({
      id: asset.id,
      name: asset.name,
      mimeType: asset.mimeType,
      ext: asset.ext,
      width: asset.width,
      height: asset.height,
      layers: cloneJson<LayerNode[]>(asset.layers ?? []),
      snapshots: cloneJson<VersionSnapshot[]>(asset.snapshots ?? []),
      maskMetas,
      patchMetas
    });

    binaries[asset.id] = asset.originalBytes;
  }

  return { assets: outAssets, binaries, maskBinaries, patchBinaries };
}
