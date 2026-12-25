/**
 * DemoAudioEngine · 现有视频动画音轨（开机 / 待机 / 融化）与实机语音回应混音器
 */

export type DemoAudioKey =
  | 'opening'
  | 'idle'
  | 'melt'
  | 'ack_start'
  | 'ack_done';

const AUDIO_FILES: Record<DemoAudioKey, { file: string; gain: number; loop?: boolean }> = {
  opening: { file: '01_opening.wav', gain: 0.78 },
  idle: { file: '02_home_idle.wav', gain: 0.42, loop: true },
  melt: { file: '03_melt.wav', gain: 0.74 },
  ack_start: { file: 'demo/demo_ack_start.wav', gain: 0.92 },
  ack_done: { file: 'demo/demo_ack_done.wav', gain: 0.92 }
};

interface ActiveVoice {
  key: DemoAudioKey;
  isBed: boolean;
  src: AudioBufferSourceNode;
  gain: GainNode;
}

class DemoAudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private gate: GainNode | null = null;
  private buffers = new Map<DemoAudioKey, AudioBuffer>();
  private loading = new Map<DemoAudioKey, Promise<AudioBuffer | null>>();
  private voices: ActiveVoice[] = [];
  private muted = false;
  private vacuumTimer: number | null = null;

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const ctx = new AudioContext({ latencyHint: 'interactive' });
      const gate = ctx.createGain();
      gate.gain.value = 1.0;

      const master = ctx.createGain();
      master.gain.value = this.muted ? 0.0 : 0.88;

      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -8;
      comp.knee.value = 10;
      comp.ratio.value = 3;
      comp.attack.value = 0.01;
      comp.release.value = 0.18;

      gate.connect(master);
      master.connect(comp);
      comp.connect(ctx.destination);

      this.ctx = ctx;
      this.gate = gate;
      this.master = master;
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private async readBytes(relFile: string): Promise<ArrayBuffer | null> {
    const api = (window as any).prismAPI;
    if (window.location.protocol === 'file:' && api?.readStageAudio) {
      const bytes: Uint8Array | null = await api.readStageAudio(relFile);
      if (!bytes) return null;
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    }
    try {
      const res = await fetch(`./audio/${relFile}`);
      if (!res.ok) return null;
      return await res.arrayBuffer();
    } catch {
      return null;
    }
  }

  async preload(keys?: DemoAudioKey[]): Promise<void> {
    const list = keys ?? (Object.keys(AUDIO_FILES) as DemoAudioKey[]);
    await Promise.all(list.map((k) => this.loadKey(k)));
  }

  private loadKey(key: DemoAudioKey): Promise<AudioBuffer | null> {
    if (this.buffers.has(key)) return Promise.resolve(this.buffers.get(key)!);
    const inflight = this.loading.get(key);
    if (inflight) return inflight;

    const p = (async () => {
      try {
        const bytes = await this.readBytes(AUDIO_FILES[key].file);
        if (!bytes) return null;
        const ctx = this.ensureContext();
        const decoded = await ctx.decodeAudioData(bytes);
        this.buffers.set(key, decoded);
        return decoded;
      } catch {
        return null;
      }
    })();

    this.loading.set(key, p);
    return p;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (!this.ctx || !this.master) return;
    const now = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(now);
    this.master.gain.setValueAtTime(this.master.gain.value, now);
    this.master.gain.linearRampToValueAtTime(muted ? 0.0 : 0.88, now + 0.015);
  }

  /** 触发绝对真空静音窗口（前后 12ms 防爆音斜坡） */
  triggerVacuumSilence(durationMs: number): void {
    const ctx = this.ensureContext();
    if (!this.gate) return;
    if (this.vacuumTimer !== null) {
      window.clearTimeout(this.vacuumTimer);
      this.vacuumTimer = null;
    }
    this.stopBeds(0.014);
    const now = ctx.currentTime;
    const g = this.gate.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(0.0, now + 0.012);

    this.vacuumTimer = window.setTimeout(() => {
      this.vacuumTimer = null;
      if (!this.ctx || !this.gate) return;
      const t = this.ctx.currentTime;
      this.gate.gain.cancelScheduledValues(t);
      this.gate.gain.setValueAtTime(0.0, t);
      this.gate.gain.linearRampToValueAtTime(1.0, t + 0.014);
    }, Math.max(60, durationMs));
  }

  /** 停止长音轨（开机/待机/融化），保留短语音不截断 */
  stopBeds(fadeOutSec = 0.28): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const d = Math.max(0.012, fadeOutSec);
    this.voices.forEach((v) => {
      if (!v.isBed) return;
      try {
        v.gain.gain.cancelScheduledValues(now);
        v.gain.gain.setValueAtTime(v.gain.gain.value, now);
        v.gain.gain.linearRampToValueAtTime(0.0, now + d);
        v.src.stop(now + d + 0.03);
      } catch {
        // ignore
      }
    });
    this.voices = this.voices.filter((v) => !v.isBed);
  }

  stopAll(fadeOutSec = 0.08): void {
    if (this.vacuumTimer !== null) {
      window.clearTimeout(this.vacuumTimer);
      this.vacuumTimer = null;
    }
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const d = Math.max(0.012, fadeOutSec);
    if (this.gate) {
      this.gate.gain.cancelScheduledValues(now);
      this.gate.gain.setValueAtTime(1.0, now);
    }
    this.voices.forEach((v) => {
      try {
        v.gain.gain.cancelScheduledValues(now);
        v.gain.gain.setValueAtTime(v.gain.gain.value, now);
        v.gain.gain.linearRampToValueAtTime(0.0, now + d);
        v.src.stop(now + d + 0.02);
      } catch {
        // ignore
      }
    });
    this.voices = [];
  }

  /** 播放背景/转场音轨（自动淡出前一条 bed） */
  async playBed(
    key: 'opening' | 'idle' | 'melt',
    opts?: { offsetSec?: number; fadeInSec?: number; fadeOutPrevSec?: number }
  ): Promise<void> {
    const ctx = this.ensureContext();
    const buf = await this.loadKey(key);
    if (!buf || !this.gate) return;

    this.stopBeds(opts?.fadeOutPrevSec ?? 0.35);

    const cfg = AUDIO_FILES[key];
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = Boolean(cfg.loop);

    const gain = ctx.createGain();
    const fadeIn = Math.max(0.015, opts?.fadeInSec ?? 0.12);
    const now = ctx.currentTime;
    gain.gain.setValueAtTime(0.0, now);
    gain.gain.linearRampToValueAtTime(cfg.gain, now + fadeIn);

    src.connect(gain).connect(this.gate);
    const voice: ActiveVoice = { key, isBed: true, src, gain };
    src.onended = () => {
      try {
        gain.disconnect();
      } catch {}
      this.voices = this.voices.filter((x) => x !== voice);
    };

    const off = Math.max(0, Math.min(opts?.offsetSec ?? 0, Math.max(0, buf.duration - 0.1)));
    src.start(now + 0.005, off);
    this.voices.push(voice);
  }

  /** 播放本地 0ms 语音回应 */
  async playOneShot(
    key: 'ack_start' | 'ack_done',
    gainScale = 1.0
  ): Promise<void> {
    const ctx = this.ensureContext();
    const buf = await this.loadKey(key);
    if (!buf || !this.gate) return;

    const cfg = AUDIO_FILES[key];
    const src = ctx.createBufferSource();
    src.buffer = buf;

    const gain = ctx.createGain();
    gain.gain.value = cfg.gain * gainScale;

    src.connect(gain).connect(this.gate);
    const voice: ActiveVoice = { key, isBed: false, src, gain };
    src.onended = () => {
      try {
        gain.disconnect();
      } catch {}
      this.voices = this.voices.filter((x) => x !== voice);
    };
    src.start(ctx.currentTime + 0.004);
    this.voices.push(voice);
  }
}

export const demoAudio = new DemoAudioEngine();
