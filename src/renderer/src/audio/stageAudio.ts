/**
 * StageAudio · 开机 / 首页 / 融化 / 工作台 四段独立音轨的 Web Audio 混音引擎
 *
 * 相比旧版 <audio> 元素 + 每帧手动改 volume 的做法：
 *  1. 首页待机底音使用 AudioBufferSourceNode.loop（素材已离线做成首尾样本级连续，循环点零缝隙、零音量凹陷）；
 *     工作台云海音轨（bg）只播放一次后自然淡出归于宁静，不打扰修图专注；
 *  2. 场景切换使用等功率（sin / cos）曲线交叉淡化，两条声音交叠期间总响度保持平稳，不会出现中段“塌陷”或突然顶高；
 *  3. 增益由音频线程按采样精度自动化，不受渲染帧率抖动影响，没有拉链噪声；
 *  4. 静音 / 取消静音走主增益短时平滑，不会“咔哒”一下硬切。
 */

export type StageTrack = 'opening' | 'idle' | 'melt' | 'bg';

const TRACKS: Record<StageTrack, { base: string; loop: boolean; level: number }> = {
  opening: { base: '01_opening', loop: false, level: 1 },
  idle: { base: '02_home_idle', loop: true, level: 1 },
  melt: { base: '03_melt', loop: false, level: 1 },
  bg: { base: '04_bg_loop', loop: false, level: 1 }
};

/** 按顺序尝试的扩展名：默认交付 wav（样本精确无编码器填充），也兼容日后直接替换为其他格式 */
const EXTS = ['wav', 'flac', 'ogg', 'm4a', 'mp3', 'mp4'];

const MASTER_VOLUME = 0.84;

interface Voice {
  track: StageTrack;
  src: AudioBufferSourceNode;
  gain: GainNode;
  fadingOut: boolean;
}

export interface PlayOptions {
  /** 新音轨淡入时长（秒） */
  fadeIn?: number;
  /** 其余正在发声的音轨淡出时长（秒） */
  fadeOut?: number;
  /** 起播偏移（秒），用于与画面对齐 */
  offset?: number;
}

function equalPowerCurve(from: number, to: number, n = 96): Float32Array {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = i / (n - 1);
    c[i] =
      to >= from
        ? from + (to - from) * Math.sin((p * Math.PI) / 2)
        : to + (from - to) * Math.cos((p * Math.PI) / 2);
  }
  return c;
}

export class StageAudio {
  private ctx: AudioContext;
  private master: GainNode;
  private glue: DynamicsCompressorNode;
  private buffers = new Map<StageTrack, AudioBuffer>();
  private loading = new Map<StageTrack, Promise<AudioBuffer | null>>();
  private voices: Voice[] = [];
  private current: StageTrack | null = null;
  private pending: { track: StageTrack; opts: PlayOptions; requestedAt: number } | null = null;
  private disposed = false;
  private unlockHandler: (() => void) | null = null;

  constructor(muted: boolean) {
    this.ctx = new AudioContext({ latencyHint: 'playback' });
    this.master = this.ctx.createGain();
    this.master.gain.value = muted ? 0 : MASTER_VOLUME;

    // 柔和总压限器：多轨短时交叠或快速往返切页时自动稳住峰值，防止响度顶高或削波
    this.glue = this.ctx.createDynamicsCompressor();
    this.glue.threshold.value = -6;
    this.glue.knee.value = 12;
    this.glue.ratio.value = 3;
    this.glue.attack.value = 0.015;
    this.glue.release.value = 0.22;

    this.master.connect(this.glue);
    this.glue.connect(this.ctx.destination);

    // 兜底：若运行环境的自动播放策略挂起了音频上下文，首次交互时恢复
    this.unlockHandler = () => {
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    };
    window.addEventListener('pointerdown', this.unlockHandler, true);
    window.addEventListener('keydown', this.unlockHandler, true);
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});

    (Object.keys(TRACKS) as StageTrack[]).forEach((t) => void this.load(t));
  }

  private async readBytes(fileName: string): Promise<ArrayBuffer | null> {
    const api = (window as any).prismAPI;
    if (window.location.protocol === 'file:' && api?.readStageAudio) {
      const bytes: Uint8Array | null = await api.readStageAudio(fileName);
      if (!bytes) return null;
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    }
    try {
      const res = await fetch(`./audio/${fileName}`);
      if (!res.ok) return null;
      return await res.arrayBuffer();
    } catch {
      return null;
    }
  }

  private load(track: StageTrack): Promise<AudioBuffer | null> {
    const existing = this.loading.get(track);
    if (existing) return existing;
    const p = (async () => {
      for (const ext of EXTS) {
        try {
          const bytes = await this.readBytes(`${TRACKS[track].base}.${ext}`);
          if (!bytes || this.disposed) continue;
          const buf = await this.ctx.decodeAudioData(bytes);
          this.buffers.set(track, buf);
          this.onBufferReady(track);
          return buf;
        } catch {
          // 尝试下一个格式
        }
      }
      return null;
    })();
    this.loading.set(track, p);
    return p;
  }

  private onBufferReady(track: StageTrack) {
    const pend = this.pending;
    if (!pend || pend.track !== track || this.disposed) return;
    this.pending = null;
    const buf = this.buffers.get(track)!;
    const elapsed = (performance.now() - pend.requestedAt) / 1000;
    let offset = pend.opts.offset ?? 0;
    if (!TRACKS[track].loop) {
      offset += elapsed;
      if (offset > buf.duration - 0.4) return; // 一次性音效已错过，不再补放
    }
    this.startVoice(track, offset, Math.max(pend.opts.fadeIn ?? 0.6, 0.08));
  }

  /** 将某个增益从当前实际值按等功率曲线平滑过渡到目标值（安全打断进行中的曲线，无咔哒跳变） */
  private rampGain(param: AudioParam, to: number, dur: number) {
    const now = this.ctx.currentTime;
    const cancelHold = (param as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam })
      .cancelAndHoldAtTime;
    if (typeof cancelHold === 'function') {
      cancelHold.call(param, now);
    } else {
      param.cancelScheduledValues(now);
    }
    const from = Math.max(0, Math.min(1, param.value));
    const startAt = now + 0.006;
    param.setValueAtTime(from, startAt);
    if (dur <= 0.012 || Math.abs(to - from) < 1e-4) {
      param.linearRampToValueAtTime(to, startAt + Math.max(0.008, dur));
      return;
    }
    param.setValueCurveAtTime(equalPowerCurve(from, to), startAt + 0.002, dur);
  }

  private startVoice(track: StageTrack, offset: number, fadeIn: number) {
    const buf = this.buffers.get(track);
    if (!buf) return;
    const cfg = TRACKS[track];
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.loop = cfg.loop;
    const gain = this.ctx.createGain();
    gain.gain.value = 0;
    src.connect(gain).connect(this.master);
    const voice: Voice = { track, src, gain, fadingOut: false };
    src.onended = () => {
      try {
        gain.disconnect();
      } catch {}
      this.voices = this.voices.filter((v) => v !== voice);
    };
    const off = cfg.loop ? offset % buf.duration : Math.min(Math.max(0, offset), buf.duration);
    src.start(this.ctx.currentTime + 0.01, off);
    this.rampGain(gain.gain, cfg.level, Math.max(0.02, fadeIn));
    this.voices.push(voice);
  }

  private fadeOutVoice(v: Voice, dur: number) {
    // 已在淡出的声音保持原有淡出曲线，避免被反复重排产生音量跳变
    if (v.fadingOut) return;
    v.fadingOut = true;
    const d = Math.max(0.05, dur);
    this.rampGain(v.gain.gain, 0, d);
    try {
      v.src.stop(this.ctx.currentTime + d + 0.06);
    } catch {}
  }

  /** 切换到某段音轨：旧音轨等功率淡出，新音轨等功率淡入，两者交叠 */
  play(track: StageTrack, opts: PlayOptions = {}) {
    if (this.disposed) return;
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    const fadeIn = opts.fadeIn ?? 0.6;
    const fadeOut = opts.fadeOut ?? 1.2;

    const alive = this.voices.find((v) => v.track === track && !v.fadingOut);
    if (this.current === track && alive) return;
    this.current = track;

    this.voices.forEach((v) => {
      if (v !== alive) this.fadeOutVoice(v, fadeOut);
    });
    if (alive) {
      // 同一音轨尚在发声（例如快速往返切换）：直接把它拉回目标音量，避免重复叠两层
      this.rampGain(alive.gain.gain, TRACKS[track].level, fadeIn);
      this.pending = null;
      return;
    }

    if (this.buffers.has(track)) {
      this.pending = null;
      this.startVoice(track, opts.offset ?? 0, fadeIn);
    } else {
      this.pending = { track, opts, requestedAt: performance.now() };
      void this.load(track);
    }
  }

  setMuted(muted: boolean) {
    if (this.disposed) return;
    this.rampGain(this.master.gain, muted ? 0 : MASTER_VOLUME, muted ? 0.22 : 0.4);
  }

  dispose() {
    this.disposed = true;
    this.pending = null;
    if (this.unlockHandler) {
      window.removeEventListener('pointerdown', this.unlockHandler, true);
      window.removeEventListener('keydown', this.unlockHandler, true);
    }
    this.voices.forEach((v) => {
      try {
        v.src.stop();
      } catch {}
    });
    this.voices = [];
    this.ctx.close().catch(() => {});
  }
}
