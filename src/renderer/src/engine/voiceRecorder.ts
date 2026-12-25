/**
 * Prism Studio · 纯原生离线录音编码器（零外部依赖）
 *
 * - 实时输出归一化 RMS 音量能量（驱动光环/声波动画）
 * - 停止时线性重采样为 16kHz / 16-bit / Mono 标准 PCM WAV 字节
 * - 供本地 SenseVoice ONNX 侧车（POST /transcribe）离线转写
 */

const TARGET_SAMPLE_RATE = 16000;

function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || input.length <= 1) return input;
  const outLen = Math.max(1, Math.round((input.length * toRate) / fromRate));
  const out = new Float32Array(outLen);
  const ratio = (input.length - 1) / Math.max(1, outLen - 1);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const lo = Math.floor(pos);
    const hi = Math.min(input.length - 1, lo + 1);
    const frac = pos - lo;
    out[i] = input[lo] * (1 - frac) + input[hi] * frac;
  }
  return out;
}

function encodePcm16Wav(samples: Float32Array, sampleRate: number): Uint8Array {
  const numSamples = samples.length;
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // audio format = PCM
  view.setUint16(22, 1, true); // channels = mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
    offset += 2;
  }

  return new Uint8Array(buf);
}

export class PrismVoiceRecorder {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private silenceGain: GainNode | null = null;
  private chunks: Float32Array[] = [];
  private sampleRate = 48000;
  private startedAt = 0;
  private recording = false;

  public isRecording(): boolean {
    return this.recording;
  }

  public async start(onEnergy?: (energy01: number) => void): Promise<void> {
    this.cancel();
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前环境不支持麦克风录音，请直接输入文字指令');
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          channelCount: 1
        }
      });
    } catch {
      throw new Error('未能打开麦克风，请检查系统权限或连接状态');
    }

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    const source = ctx.createMediaStreamSource(stream);
    // ScriptProcessorNode 零额外 Worklet 资源打包依赖，兼容 Electron 35
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const silenceGain = ctx.createGain();
    silenceGain.gain.value = 0;

    this.stream = stream;
    this.audioCtx = ctx;
    this.source = source;
    this.processor = processor;
    this.silenceGain = silenceGain;
    this.sampleRate = ctx.sampleRate || 48000;
    this.chunks = [];
    this.startedAt = performance.now();
    this.recording = true;

    processor.onaudioprocess = (ev) => {
      if (!this.recording) return;
      const input = ev.inputBuffer.getChannelData(0);
      const copy = new Float32Array(input.length);
      copy.set(input);
      this.chunks.push(copy);

      if (onEnergy) {
        let sum = 0;
        for (let i = 0; i < copy.length; i++) {
          sum += copy[i] * copy[i];
        }
        const rms = Math.sqrt(sum / Math.max(1, copy.length));
        onEnergy(Math.min(1, Math.max(0.08, rms * 5.6)));
      }
    };

    source.connect(processor);
    processor.connect(silenceGain);
    silenceGain.connect(ctx.destination);
  }

  public async stop(): Promise<{ wavBytes: Uint8Array; durationMs: number }> {
    const durationMs = this.startedAt > 0 ? Math.round(performance.now() - this.startedAt) : 0;
    const rate = this.sampleRate;
    const captured = this.chunks;
    this.cleanup();

    let total = 0;
    for (const c of captured) total += c.length;
    const merged = new Float32Array(total);
    let offset = 0;
    for (const c of captured) {
      merged.set(c, offset);
      offset += c.length;
    }

    const resampled = resampleLinear(merged, rate, TARGET_SAMPLE_RATE);
    const wavBytes = encodePcm16Wav(resampled, TARGET_SAMPLE_RATE);
    return { wavBytes, durationMs };
  }

  public cancel(): void {
    this.cleanup();
    this.chunks = [];
  }

  private cleanup(): void {
    this.recording = false;
    this.startedAt = 0;
    if (this.processor) {
      this.processor.onaudioprocess = null;
      try {
        this.processor.disconnect();
      } catch {
        // ignore
      }
      this.processor = null;
    }
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        // ignore
      }
      this.source = null;
    }
    if (this.silenceGain) {
      try {
        this.silenceGain.disconnect();
      } catch {
        // ignore
      }
      this.silenceGain = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // ignore
        }
      });
      this.stream = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }
}
