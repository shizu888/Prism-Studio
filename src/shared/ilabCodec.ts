import { zip, unzip, strToU8, strFromU8 } from 'fflate';
import type { LayerNode, VersionSnapshot } from './types';

export const ILAB_SCHEMA_VERSION = '1.1';

export interface IlabManifest {
  schemaVersion: string;
  app: 'Prism Studio';
  savedAt: string;
  activeAssetId: string | null;
}

export interface IlabSerializedMaskMeta {
  id: string;
  width: number;
  height: number;
  bbox: [number, number, number, number];
}

export interface IlabSerializedPatchMeta {
  id: string;
  width: number;
  height: number;
}

export interface IlabSerializedAsset {
  id: string;
  name: string;
  mimeType: string;
  ext: string;
  width: number;
  height: number;
  layers: LayerNode[];
  snapshots: VersionSnapshot[];
  maskMetas?: IlabSerializedMaskMeta[];
  patchMetas?: IlabSerializedPatchMeta[];
}

export interface IlabProjectPayload {
  manifest: IlabManifest;
  assets: IlabSerializedAsset[];
  binaries: Record<string, Uint8Array>;
  /** key 为 `${assetId}_${maskId}`，打包至 `masks/${key}.bin` */
  maskBinaries?: Record<string, Uint8Array>;
  /** key 为 `${assetId}_${patchId}`，打包至 `patches/${key}.rgba` */
  patchBinaries?: Record<string, Uint8Array>;
}

const MASK_PREFIX = 'masks/';
const MASK_SUFFIX = '.bin';
const PATCH_PREFIX = 'patches/';
const PATCH_SUFFIX = '.rgba';

export function encodeIlabProject(payload: IlabProjectPayload): Promise<Uint8Array> {
  const files: Record<string, Uint8Array> = {
    'manifest.json': strToU8(JSON.stringify(payload.manifest, null, 2)),
    'workspace.json': strToU8(JSON.stringify({ assets: payload.assets }, null, 2))
  };

  for (const asset of payload.assets) {
    const bin = payload.binaries[asset.id];
    if (bin) {
      files[`assets/${asset.id}.${asset.ext}`] = bin;
    }
  }

  for (const key of Object.keys(payload.maskBinaries ?? {})) {
    const bin = payload.maskBinaries?.[key];
    if (bin) {
      files[`${MASK_PREFIX}${key}${MASK_SUFFIX}`] = bin;
    }
  }

  for (const key of Object.keys(payload.patchBinaries ?? {})) {
    const bin = payload.patchBinaries?.[key];
    if (bin) {
      files[`${PATCH_PREFIX}${key}${PATCH_SUFFIX}`] = bin;
    }
  }

  return new Promise((resolve, reject) => {
    zip(files, { level: 0 }, (err, data) => {
      if (err) reject(err);
      else resolve(data);
    });
  });
}

export function decodeIlabProject(bytes: Uint8Array): Promise<IlabProjectPayload> {
  return new Promise((resolve, reject) => {
    unzip(bytes, (err, entries) => {
      if (err) return reject(new Error(`无法解析工程文件：${err.message}`));
      if (!entries['manifest.json'] || !entries['workspace.json']) {
        return reject(new Error('工程文件结构不完整'));
      }
      try {
        const manifest = JSON.parse(strFromU8(entries['manifest.json'])) as IlabManifest;
        if (!manifest.schemaVersion?.startsWith('1.')) {
          return reject(new Error(`不支持的工程版本：${manifest.schemaVersion}`));
        }
        const workspace = JSON.parse(strFromU8(entries['workspace.json'])) as {
          assets: IlabSerializedAsset[];
        };
        const binaries: Record<string, Uint8Array> = {};
        for (const asset of workspace.assets) {
          const key = `assets/${asset.id}.${asset.ext}`;
          if (entries[key]) {
            binaries[asset.id] = entries[key];
          }
        }

        const maskBinaries: Record<string, Uint8Array> = {};
        const patchBinaries: Record<string, Uint8Array> = {};
        for (const path of Object.keys(entries)) {
          const data = entries[path];
          if (!data) continue;
          if (
            path.startsWith(MASK_PREFIX) &&
            path.endsWith(MASK_SUFFIX) &&
            path.length > MASK_PREFIX.length + MASK_SUFFIX.length
          ) {
            maskBinaries[path.slice(MASK_PREFIX.length, path.length - MASK_SUFFIX.length)] = data;
          } else if (
            path.startsWith(PATCH_PREFIX) &&
            path.endsWith(PATCH_SUFFIX) &&
            path.length > PATCH_PREFIX.length + PATCH_SUFFIX.length
          ) {
            patchBinaries[path.slice(PATCH_PREFIX.length, path.length - PATCH_SUFFIX.length)] = data;
          }
        }

        const payload: IlabProjectPayload = { manifest, assets: workspace.assets, binaries };
        // 向后兼容：v1.0 归档不含 masks/ 与 patches/，此时不附加对应字段
        if (Object.keys(maskBinaries).length > 0) {
          payload.maskBinaries = maskBinaries;
        }
        if (Object.keys(patchBinaries).length > 0) {
          payload.patchBinaries = patchBinaries;
        }
        resolve(payload);
      } catch (e) {
        reject(new Error(`工程内容读取失败：${(e as Error).message}`));
      }
    });
  });
}
