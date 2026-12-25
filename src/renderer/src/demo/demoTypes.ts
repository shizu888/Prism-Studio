import rawContent from './demoContent.json';
import type { AssetItem } from '@shared/types';
import { decodeBytesToAsset } from '../engine/imageUtils';

export type DemoNodeId =
  | 'opening'
  | 'choreo_10'
  | 'live_ai'
  | 'credits'
  | 'member_1'
  | 'handoff_2'
  | 'member_2'
  | 'handoff_3'
  | 'member_3'
  | 'finale';

export interface DemoNodeSpec {
  id: DemoNodeId;
  order: number;
  shortcutKey: string;
  partLabel: string;
  title: string;
  islandLabel: string;
  usesLiveWorkbench: boolean;
  isHandoff?: boolean;
  memberId?: 'member_1' | 'member_2' | 'member_3';
}

export const DEMO_NODES: readonly DemoNodeSpec[] = [
  {
    id: 'opening',
    order: 1,
    shortcutKey: '1',
    partLabel: '序幕',
    title: '丝绸入境',
    islandLabel: 'Prism Studio',
    usesLiveWorkbench: false
  },
  {
    id: 'choreo_10',
    order: 2,
    shortcutKey: '2',
    partLabel: '第一部分 · 团队大作业',
    title: '10 项功能连续剧场',
    islandLabel: '功能演播 · 10 项全览',
    usesLiveWorkbench: true
  },
  {
    id: 'live_ai',
    order: 3,
    shortcutKey: '3',
    partLabel: '第一部分 · 团队大作业',
    title: '端侧 AI 语音高潮',
    islandLabel: '端侧 AI · 实机语音',
    usesLiveWorkbench: true
  },
  {
    id: 'credits',
    order: 4,
    shortcutKey: '4',
    partLabel: '第一部分 · 团队大作业',
    title: '空间退镜与大作业分工',
    islandLabel: '团队分工 · Prism Studio',
    usesLiveWorkbench: false
  },
  {
    id: 'member_1',
    order: 5,
    shortcutKey: '5',
    partLabel: '第二部分 · 个人平时实验',
    title: '01 演示成员 A · 课程汇报',
    islandLabel: '课程汇报 · 01 演示成员 A',
    usesLiveWorkbench: false,
    memberId: 'member_1'
  },
  {
    id: 'handoff_2',
    order: 6,
    shortcutKey: '6',
    partLabel: '换人中断 ①',
    title: '02 演示成员 B · 待命',
    islandLabel: '02 · 演示成员 B 待命',
    usesLiveWorkbench: false,
    isHandoff: true,
    memberId: 'member_2'
  },
  {
    id: 'member_2',
    order: 7,
    shortcutKey: '7',
    partLabel: '第二部分 · 个人平时实验',
    title: '02 演示成员 B · 课程汇报',
    islandLabel: '课程汇报 · 02 演示成员 B',
    usesLiveWorkbench: false,
    memberId: 'member_2'
  },
  {
    id: 'handoff_3',
    order: 8,
    shortcutKey: '8',
    partLabel: '换人中断 ②',
    title: '03 演示成员 C · 待命',
    islandLabel: '03 · 演示成员 C 待命',
    usesLiveWorkbench: false,
    isHandoff: true,
    memberId: 'member_3'
  },
  {
    id: 'member_3',
    order: 9,
    shortcutKey: '9',
    partLabel: '第二部分 · 个人平时实验',
    title: '03 演示成员 C · 课程汇报',
    islandLabel: '课程汇报 · 03 演示成员 C',
    usesLiveWorkbench: false,
    memberId: 'member_3'
  },
  {
    id: 'finale',
    order: 10,
    shortcutKey: '0',
    partLabel: '终幕',
    title: '静谧收尾 & Q&A',
    islandLabel: 'Prism Studio · 致谢',
    usesLiveWorkbench: false
  }
] as const;

export interface DemoFeatureSpec {
  index: number;
  key: string;
  shortLabel: string;
  title: string;
  detail: string;
}

export interface DemoLabTrackItem {
  id: string;
  code: string;
  shortName: string;
  fullName: string;
  ownerId: 'member_1' | 'member_2' | 'member_3';
  summary: string;
}

export interface DemoLabPair {
  id: string;
  labId: string;
  title: string;
  beforeLabel: string;
  afterLabel: string;
  beforeSrc: string;
  afterSrc: string;
  caption: string;
}

export interface DemoMemberSpec {
  id: 'member_1' | 'member_2' | 'member_3';
  orderLabel: string;
  name: string;
  isLead: boolean;
  projectRole: string;
  projectDuties: string;
  claimedLabIds: string[];
  labFocusTitle: string;
  labPairs: DemoLabPair[];
  reflections: string[];
}

export interface DemoContentConfig {
  project: {
    name: string;
    cnName: string;
    course: string;
    taskLabel: string;
    openingSubtitle: string;
    closingQuote: string;
    closingSub: string;
  };
  showcase: {
    mainAsset: string;
    overlayAsset: string;
    beachRawAsset: string;
    beachFinalUrl: string;
    features: DemoFeatureSpec[];
  };
  courseLabs: DemoLabTrackItem[];
  members: DemoMemberSpec[];
}

export const DEMO_CONTENT = rawContent as unknown as DemoContentConfig;

/**
 * 读取 public/demo/ 下的演示图片并解码为真软件 AssetItem：
 * - 桌面打包版（file://）经主进程白名单 IPC 读取原始字节，彻底避免画布跨域污染；
 * - 开发服（http://）直接使用 fetch 读取。
 */
export async function loadDemoImageAsset(
  relPath: string,
  displayName: string,
  presetId?: string
): Promise<AssetItem | null> {
  const cleanRel = relPath.replace(/^\.?\/?demo\//i, '').replace(/^\//, '');
  const ext = cleanRel.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';

  let bytes: Uint8Array | null = null;
  const api = (window as any).prismAPI;

  if (api?.readDemoAsset) {
    try {
      const raw = await api.readDemoAsset(cleanRel);
      if (raw) {
        bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      }
    } catch {
      // fall through to fetch
    }
  }

  if (!bytes) {
    try {
      const res = await fetch(`./demo/${cleanRel}`);
      if (res.ok) {
        bytes = new Uint8Array(await res.arrayBuffer());
      }
    } catch {
      return null;
    }
  }

  if (!bytes || bytes.byteLength === 0) return null;
  return decodeBytesToAsset(bytes, displayName, ext, presetId);
}
