/**
 * Lightweight WebGL2 screen-space optical blur & local dissolve renderer.
 *
 * Pipeline (pure optical Gaussian — no procedural smoke / cloud / noise textures):
 *   1. source RGBA frame -> RGBA8 texture (premultiplied, flipped to GL orientation)
 *   2. pass 1: horizontal 13-tap Gaussian  (source -> ping target A)
 *   3. pass 2: vertical   13-tap Gaussian  (target A -> pong target B)
 *   4. pass 3: composite to the canvas
 *        - global mode: blurred frame + soft-light frosted dominant-colour gradient
 *        - local mode : masked blurred/tinted region + ice-blue optical contour,
 *          fully transparent outside the mask so the crisp canvas shows through
 *
 * If WebGL2 is unavailable or the context is lost, the renderer degrades to a
 * Canvas2D implementation (`ctx.filter = blur()` + gradient tint + mask alpha).
 */

export interface OpticalSourceFrame {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

export interface OpticalMaskFrame {
  width: number;
  height: number;
  alpha: Uint8Array;
}

export interface OpticalGlobalOptions {
  blurRadius: number; // 0..32 px
  dominantColors: [string, string, string];
  tintStrength?: number; // 0..0.35, default 0.16
}

export interface OpticalLocalOptions {
  blurRadius: number; // 0..32 px
  dominantColors: [string, string, string];
  contourGlow?: number; // 0..1, default 1.0
  timeSec?: number; // gentle subtle breathing shimmer on the ice-blue contour only
}

/** Long edge cap for the ping-pong blur targets (keeps 60fps on integrated GPUs). */
const MAX_WORK_EDGE = 1280;
/** Blur radius (px) at which the frosted treatment reaches full strength. */
const BLUR_FACTOR_FULL_RADIUS = 22;
/** Below this radius the renderer emits the crisp source / nothing at all. */
const MIN_BLUR_RADIUS = 0.15;
const DEFAULT_TINT_STRENGTH = 0.16;
const MAX_TINT_STRENGTH = 0.35;

const FULLSCREEN_VS = `#version 300 es
out vec2 vUv;
void main() {
  float x = float((gl_VertexID << 1) & 2);
  float y = float(gl_VertexID & 2);
  vUv = vec2(x, y);
  gl_Position = vec4(x * 2.0 - 1.0, y * 2.0 - 1.0, 0.0, 1.0);
}`;

/** True separable 13-tap Gaussian (centre tap + 6 symmetric taps per side). */
const BLUR_FS = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uStep;   // texel-space step (direction * tap spacing)
uniform float uSigma; // gaussian sigma expressed in tap units
uniform float uLod;   // mip level used to pre-filter a downscaled source
out vec4 outColor;
void main() {
  float s2 = 2.0 * uSigma * uSigma;
  vec4 acc = textureLod(uTex, vUv, uLod);
  float wsum = 1.0;
  for (int i = 1; i <= 6; i++) {
    float fi = float(i);
    float w = exp(-(fi * fi) / s2);
    vec2 off = uStep * fi;
    acc += (textureLod(uTex, vUv + off, uLod) + textureLod(uTex, vUv - off, uLod)) * w;
    wsum += 2.0 * w;
  }
  outColor = acc / wsum;
}`;

const COMPOSITE_FS = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
uniform sampler2D uSrcTex;
uniform sampler2D uBlurTex;
uniform sampler2D uMaskTex;
uniform vec2 uMaskTexel;
uniform vec3 uColor0;
uniform vec3 uColor1;
uniform vec3 uColor2;
uniform float uRadius;
uniform float uTintStrength;
uniform float uContourGlow;
uniform float uTime;
uniform int uMode;
out vec4 outColor;

vec3 softLight(vec3 base, vec3 blend) {
  vec3 dark = 2.0 * base * blend + base * base * (1.0 - 2.0 * blend);
  vec3 light = sqrt(max(base, vec3(0.0))) * (2.0 * blend - 1.0) + 2.0 * base * (1.0 - blend);
  return mix(dark, light, step(vec3(0.5), blend));
}

// Frosted gradient derived purely from the dominant colours (no noise).
vec3 frostGradient(vec2 uv) {
  float a = smoothstep(0.0, 1.0, uv.x * 0.62 + (1.0 - uv.y) * 0.38);
  vec3 g = mix(uColor0, uColor1, a);
  float b = smoothstep(0.12, 0.96, (1.0 - uv.x) * 0.42 + uv.y * 0.58);
  return mix(g, uColor2, b * 0.55);
}

// Premultiplied blurred frame + subtle soft-light frost.
vec4 frostedLayer(vec2 uv, float blurFactor) {
  vec4 src = textureLod(uSrcTex, uv, 0.0);
  vec4 blur = textureLod(uBlurTex, uv, 0.0);
  vec3 baseP = mix(src.rgb, blur.rgb, smoothstep(0.0, 1.0, blurFactor));
  vec3 base = clamp(baseP / max(src.a, 0.0001), 0.0, 1.0);
  vec3 grad = frostGradient(uv);
  float t = uTintStrength * smoothstep(0.0, 0.6, blurFactor);
  vec3 col = mix(base, softLight(base, grad), t);
  col = mix(col, grad, 0.10 * t);
  return vec4(col * src.a, src.a);
}

void main() {
  if (uMode == 0) {
    if (uRadius <= 0.15) {
      outColor = textureLod(uSrcTex, vUv, 0.0);
      return;
    }
    outColor = frostedLayer(vUv, clamp(uRadius / 22.0, 0.0, 1.0));
    return;
  }

  float m = textureLod(uMaskTex, vUv, 0.0).r;
  float mR = textureLod(uMaskTex, vUv + vec2(uMaskTexel.x, 0.0), 0.0).r;
  float mL = textureLod(uMaskTex, vUv - vec2(uMaskTexel.x, 0.0), 0.0).r;
  float mU = textureLod(uMaskTex, vUv + vec2(0.0, uMaskTexel.y), 0.0).r;
  float mD = textureLod(uMaskTex, vUv - vec2(0.0, uMaskTexel.y), 0.0).r;

  float edge = length(vec2(mR - mL, mU - mD));
  float band = 1.0 - smoothstep(0.0, 0.34, abs(m - 0.5));

  float blurFactor = clamp(uRadius / 22.0, 0.0, 1.0);
  float blurAlpha = uRadius <= 0.15 ? 0.0 : clamp(uRadius / 4.0, 0.0, 1.0);
  vec4 inner = frostedLayer(vUv, blurFactor) * (smoothstep(0.02, 0.25, m) * blurAlpha);

  float shimmer = 0.88 + 0.12 * sin(uTime * 2.6);
  float glow = uContourGlow * shimmer;
  float nearMask = smoothstep(0.0, 0.05, m);
  float outer = clamp(edge * 1.9 + band * 0.42, 0.0, 1.0) * glow * nearMask;
  float core = smoothstep(0.34, 0.72, edge * 1.25 + band * 0.5) * glow * nearMask;
  float contourA = clamp(outer * 0.5 + core * 0.85, 0.0, 1.0);
  vec3 contourCol = mix(
    vec3(0.56, 0.85, 1.0),
    vec3(0.88, 0.97, 1.0),
    clamp(core / max(contourA, 0.0001), 0.0, 1.0)
  );
  vec4 contour = vec4(contourCol * contourA, contourA);

  outColor = contour + inner * (1.0 - contour.a);
}`;

type Rgb = [number, number, number];

interface InternalRender {
  mode: 0 | 1;
  radius: number;
  colors: [Rgb, Rgb, Rgb];
  tint: number;
  glow: number;
  time: number;
  mask: OpticalMaskFrame | null;
}

function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return lo;
  return value < lo ? lo : value > hi ? hi : value;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Parses `#RRGGBB` (also tolerates `#RGB` / no leading `#`) to normalized RGB. */
function parseHexColor(hex: string, fallback: Rgb): Rgb {
  if (typeof hex !== 'string') return fallback;
  let raw = hex.trim();
  if (raw.startsWith('#')) raw = raw.slice(1);
  if (raw.length === 3) {
    raw = raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2];
  }
  if (!/^[0-9a-fA-F]{6}$/.test(raw)) return fallback;
  const r = parseInt(raw.slice(0, 2), 16) / 255;
  const g = parseInt(raw.slice(2, 4), 16) / 255;
  const b = parseInt(raw.slice(4, 6), 16) / 255;
  return [r, g, b];
}

function resolveColors(colors: [string, string, string]): [Rgb, Rgb, Rgb] {
  const fallback: Rgb = [0.5, 0.5, 0.5];
  return [
    parseHexColor(colors[0], fallback),
    parseHexColor(colors[1], fallback),
    parseHexColor(colors[2], fallback)
  ];
}

function toCssRgb(color: Rgb): string {
  const ch = (v: number): string => String(Math.round(clamp(v, 0, 1) * 255));
  return `rgb(${ch(color[0])}, ${ch(color[1])}, ${ch(color[2])})`;
}

function isValidSource(source: OpticalSourceFrame | null): source is OpticalSourceFrame {
  return (
    !!source &&
    Number.isFinite(source.width) &&
    Number.isFinite(source.height) &&
    source.width > 0 &&
    source.height > 0 &&
    source.rgba.length >= source.width * source.height * 4
  );
}

function isValidMask(mask: OpticalMaskFrame | null): mask is OpticalMaskFrame {
  return (
    !!mask &&
    Number.isFinite(mask.width) &&
    Number.isFinite(mask.height) &&
    mask.width > 0 &&
    mask.height > 0 &&
    mask.alpha.length >= mask.width * mask.height
  );
}

export class OpticalBlurRenderer {
  private canvasEl: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;

  private blurProgram: WebGLProgram | null = null;
  private compositeProgram: WebGLProgram | null = null;
  private srcTex: WebGLTexture | null = null;
  private blurTexA: WebGLTexture | null = null;
  private blurTexB: WebGLTexture | null = null;
  private fboA: WebGLFramebuffer | null = null;
  private fboB: WebGLFramebuffer | null = null;
  private maskTex: WebGLTexture | null = null;

  private srcW = 0;
  private srcH = 0;
  private workW = 0;
  private workH = 0;
  private maskW = 0;
  private maskH = 0;

  private readonly uniforms = new Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>();

  private scratchSrc: HTMLCanvasElement | null = null;
  private scratchLayer: HTMLCanvasElement | null = null;
  private scratchMask: HTMLCanvasElement | null = null;

  private lostListener: ((event: Event) => void) | null = null;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement) {
    this.canvasEl = canvas;

    const gl = this.tryCreateContext(canvas);
    if (gl) {
      this.gl = gl;
      const listener = (event: Event): void => {
        event.preventDefault();
        this.handleContextLost();
      };
      this.lostListener = listener;
      canvas.addEventListener('webglcontextlost', listener, false);

      if (this.initGL(gl)) return;

      // WebGL2 unusable: a canvas that owns a GL context can never return a 2D one,
      // so swap in an identical clone before degrading.
      this.teardownGL();
      this.gl = null;
      if (this.lostListener) {
        canvas.removeEventListener('webglcontextlost', this.lostListener, false);
        this.lostListener = null;
      }
      this.canvasEl = this.cloneCanvas(canvas);
    }

    this.setup2D();
  }

  // ---------------------------------------------------------------- public API

  renderGlobal(source: OpticalSourceFrame, opts: OpticalGlobalOptions): void {
    if (this.disposed) return;
    if (!isValidSource(source)) {
      this.clear();
      return;
    }
    const internal: InternalRender = {
      mode: 0,
      radius: clamp(opts.blurRadius, 0, 32),
      colors: resolveColors(opts.dominantColors),
      tint: clamp(opts.tintStrength ?? DEFAULT_TINT_STRENGTH, 0, MAX_TINT_STRENGTH),
      glow: 0,
      time: 0,
      mask: null
    };
    this.render(source, internal);
  }

  renderLocal(
    source: OpticalSourceFrame,
    mask: OpticalMaskFrame,
    opts: OpticalLocalOptions
  ): void {
    if (this.disposed) return;
    if (!isValidSource(source) || !isValidMask(mask)) {
      this.clear();
      return;
    }
    const internal: InternalRender = {
      mode: 1,
      radius: clamp(opts.blurRadius, 0, 32),
      colors: resolveColors(opts.dominantColors),
      tint: DEFAULT_TINT_STRENGTH,
      glow: clamp(opts.contourGlow ?? 1, 0, 1),
      time: Number.isFinite(opts.timeSec ?? 0) ? (opts.timeSec ?? 0) : 0,
      mask
    };
    this.render(source, internal);
  }

  clear(): void {
    if (this.disposed) return;
    const gl = this.gl;
    if (gl) {
      const cw = this.canvasEl.width;
      const ch = this.canvasEl.height;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, cw, ch);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    const ctx = this.ctx2d;
    if (ctx) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, this.canvasEl.width, this.canvasEl.height);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.lostListener) {
      this.canvasEl.removeEventListener('webglcontextlost', this.lostListener, false);
      this.lostListener = null;
    }

    this.teardownGL();
    this.gl = null;
    this.ctx2d = null;
    this.scratchSrc = null;
    this.scratchLayer = null;
    this.scratchMask = null;
    this.uniforms.clear();
  }

  // ------------------------------------------------------------- context setup

  private tryCreateContext(canvas: HTMLCanvasElement): WebGL2RenderingContext | null {
    try {
      return canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false
      });
    } catch {
      return null;
    }
  }

  private initGL(gl: WebGL2RenderingContext): boolean {
    const blur = this.createProgram(gl, FULLSCREEN_VS, BLUR_FS);
    const composite = this.createProgram(gl, FULLSCREEN_VS, COMPOSITE_FS);
    if (!blur || !composite) {
      if (blur) gl.deleteProgram(blur);
      if (composite) gl.deleteProgram(composite);
      return false;
    }
    this.blurProgram = blur;
    this.compositeProgram = composite;

    // Probe an RGBA8 render target once so a failure falls back before first use.
    const probeTex = gl.createTexture();
    const probeFbo = gl.createFramebuffer();
    if (!probeTex || !probeFbo) {
      if (probeTex) gl.deleteTexture(probeTex);
      if (probeFbo) gl.deleteFramebuffer(probeFbo);
      return false;
    }
    gl.bindTexture(gl.TEXTURE_2D, probeTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.bindFramebuffer(gl.FRAMEBUFFER, probeFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, probeTex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.deleteFramebuffer(probeFbo);
    gl.deleteTexture(probeTex);

    if (!ok) return false;

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);
    gl.clearColor(0, 0, 0, 0);
    return true;
  }

  private createProgram(
    gl: WebGL2RenderingContext,
    vsSource: string,
    fsSource: string
  ): WebGLProgram | null {
    const vs = this.compileShader(gl, gl.VERTEX_SHADER, vsSource);
    const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return null;
    }
    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.warn('[OpticalBlurRenderer] program link failed:', gl.getProgramInfoLog(program));
      gl.deleteProgram(program);
      return null;
    }
    return program;
  }

  private compileShader(
    gl: WebGL2RenderingContext,
    type: number,
    source: string
  ): WebGLShader | null {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.warn('[OpticalBlurRenderer] shader compile failed:', gl.getShaderInfoLog(shader));
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  private uniform(gl: WebGL2RenderingContext, program: WebGLProgram, name: string): WebGLUniformLocation | null {
    let cache = this.uniforms.get(program);
    if (!cache) {
      cache = new Map<string, WebGLUniformLocation | null>();
      this.uniforms.set(program, cache);
    }
    if (!cache.has(name)) {
      cache.set(name, gl.getUniformLocation(program, name));
    }
    return cache.get(name) ?? null;
  }

  private handleContextLost(): void {
    if (this.disposed) return;
    this.teardownGL();
    this.gl = null;

    if (this.lostListener) {
      this.canvasEl.removeEventListener('webglcontextlost', this.lostListener, false);
      this.lostListener = null;
    }

    // A canvas that already owns a WebGL context can never hand out a 2D one,
    // so swap in an identical clone before degrading.
    this.canvasEl = this.cloneCanvas(this.canvasEl);
    this.setup2D();
    this.clear();
  }

  private cloneCanvas(source: HTMLCanvasElement): HTMLCanvasElement {
    try {
      const clone = source.cloneNode(false) as HTMLCanvasElement;
      clone.width = source.width;
      clone.height = source.height;
      const parent = source.parentNode;
      if (parent) {
        parent.replaceChild(clone, source);
        return clone;
      }
    } catch {
      // fall through to the original element
    }
    return source;
  }

  private setup2D(): void {
    try {
      this.ctx2d = this.canvasEl.getContext('2d');
    } catch {
      this.ctx2d = null;
    }
    if (!this.ctx2d) {
      console.warn('[OpticalBlurRenderer] Canvas2D fallback unavailable; renders are no-ops.');
    }
  }

  // ------------------------------------------------------------- GL resources

  private teardownGL(): void {
    const gl = this.gl;
    const textures: Array<WebGLTexture | null> = [
      this.srcTex,
      this.blurTexA,
      this.blurTexB,
      this.maskTex
    ];
    const fbos: Array<WebGLFramebuffer | null> = [this.fboA, this.fboB];
    const programs: Array<WebGLProgram | null> = [this.blurProgram, this.compositeProgram];

    this.uniforms.clear();
    this.blurProgram = null;
    this.compositeProgram = null;
    this.srcTex = null;
    this.blurTexA = null;
    this.blurTexB = null;
    this.fboA = null;
    this.fboB = null;
    this.maskTex = null;
    this.srcW = 0;
    this.srcH = 0;
    this.workW = 0;
    this.workH = 0;
    this.maskW = 0;
    this.maskH = 0;
    if (!gl) return;
    try {
      if (gl.isContextLost()) return;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.useProgram(null);
      for (const tex of textures) {
        if (tex) gl.deleteTexture(tex);
      }
      for (const fbo of fbos) {
        if (fbo) gl.deleteFramebuffer(fbo);
      }
      for (const program of programs) {
        if (program) gl.deleteProgram(program);
      }
    } catch {
      // context already gone — nothing to reclaim
    }
  }

  private createTexture(gl: WebGL2RenderingContext): WebGLTexture | null {
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    return tex;
  }

  private uploadSource(
    gl: WebGL2RenderingContext,
    source: OpticalSourceFrame,
    wantMips: boolean
  ): boolean {
    if (!this.srcTex || this.srcW !== source.width || this.srcH !== source.height) {
      if (this.srcTex) gl.deleteTexture(this.srcTex);
      this.srcTex = this.createTexture(gl);
      this.srcW = source.width;
      this.srcH = source.height;
    }
    const tex = this.srcTex;
    if (!tex) return false;

    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      source.width,
      source.height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      source.rgba
    );
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    if (wantMips) {
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }
    return true;
  }

  private uploadMask(gl: WebGL2RenderingContext, mask: OpticalMaskFrame): boolean {
    if (!this.maskTex || this.maskW !== mask.width || this.maskH !== mask.height) {
      if (this.maskTex) gl.deleteTexture(this.maskTex);
      this.maskTex = this.createTexture(gl);
      this.maskW = mask.width;
      this.maskH = mask.height;
    }
    const tex = this.maskTex;
    if (!tex) return false;

    gl.bindTexture(gl.TEXTURE_2D, tex);
    // Single-channel rows are not 4-byte aligned: alignment MUST be 1 here.
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8,
      mask.width,
      mask.height,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      mask.alpha
    );
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return true;
  }

  private ensureBlurTargets(gl: WebGL2RenderingContext, width: number, height: number): boolean {
    if (
      this.blurTexA &&
      this.blurTexB &&
      this.fboA &&
      this.fboB &&
      this.workW === width &&
      this.workH === height
    ) {
      return true;
    }

    if (this.blurTexA) gl.deleteTexture(this.blurTexA);
    if (this.blurTexB) gl.deleteTexture(this.blurTexB);
    if (this.fboA) gl.deleteFramebuffer(this.fboA);
    if (this.fboB) gl.deleteFramebuffer(this.fboB);
    this.blurTexA = null;
    this.blurTexB = null;
    this.fboA = null;
    this.fboB = null;

    const texA = this.createTexture(gl);
    const texB = this.createTexture(gl);
    const fboA = gl.createFramebuffer();
    const fboB = gl.createFramebuffer();
    if (!texA || !texB || !fboA || !fboB) {
      if (texA) gl.deleteTexture(texA);
      if (texB) gl.deleteTexture(texB);
      if (fboA) gl.deleteFramebuffer(fboA);
      if (fboB) gl.deleteFramebuffer(fboB);
      return false;
    }

    for (const tex of [texA, texB]) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texA, 0);
    const okA = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboB);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texB, 0);
    const okB = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    if (!okA || !okB) {
      gl.deleteTexture(texA);
      gl.deleteTexture(texB);
      gl.deleteFramebuffer(fboA);
      gl.deleteFramebuffer(fboB);
      return false;
    }

    this.blurTexA = texA;
    this.blurTexB = texB;
    this.fboA = fboA;
    this.fboB = fboB;
    this.workW = width;
    this.workH = height;
    return true;
  }

  // -------------------------------------------------------------- GL renderer

  private render(source: OpticalSourceFrame, internal: InternalRender): void {
    const gl = this.gl;
    if (gl && this.blurProgram && this.compositeProgram) {
      if (this.renderGL(gl, source, internal)) return;
      // GL path failed at runtime — degrade permanently.
      this.teardownGL();
      this.gl = null;
      this.canvasEl = this.cloneCanvas(this.canvasEl);
      this.setup2D();
    }
    this.render2D(source, internal);
  }

  private renderGL(
    gl: WebGL2RenderingContext,
    source: OpticalSourceFrame,
    internal: InternalRender
  ): boolean {
    if (gl.isContextLost()) return false;

    const cw = this.canvasEl.width;
    const ch = this.canvasEl.height;
    if (cw <= 0 || ch <= 0) return true;

    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    if (source.width > maxTex || source.height > maxTex) return false;
    if (internal.mask && (internal.mask.width > maxTex || internal.mask.height > maxTex)) {
      return false;
    }

    const scale = Math.min(1, MAX_WORK_EDGE / Math.max(source.width, source.height));
    const workW = Math.max(1, Math.round(source.width * scale));
    const workH = Math.max(1, Math.round(source.height * scale));

    const downscaled = source.width > workW || source.height > workH;
    if (!this.uploadSource(gl, source, downscaled)) return false;
    if (!this.ensureBlurTargets(gl, workW, workH)) return false;
    if (internal.mask && !this.uploadMask(gl, internal.mask)) return false;

    const blurProgram = this.blurProgram;
    const compositeProgram = this.compositeProgram;
    const texA = this.blurTexA;
    const texB = this.blurTexB;
    const fboA = this.fboA;
    const fboB = this.fboB;
    const srcTex = this.srcTex;
    if (!blurProgram || !compositeProgram || !texA || !texB || !fboA || !fboB || !srcTex) {
      return false;
    }

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.SCISSOR_TEST);

    // --- pass 1 + 2: separable 13-tap Gaussian on ping-pong RGBA8 targets
    const effRadius = internal.radius * (workW / source.width);
    if (internal.radius > MIN_BLUR_RADIUS && effRadius > 0.02) {
      const sigmaTexels = Math.max(effRadius * 0.5, 0.35);
      const step = Math.max(1, (sigmaTexels * 2.5) / 6);
      const sigmaTaps = sigmaTexels / step;
      const baseLod = downscaled ? Math.max(0, Math.log2(source.width / workW)) : 0;

      gl.useProgram(blurProgram);
      // Detach the other units so no render-target texture is bound while drawing.
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(this.uniform(gl, blurProgram, 'uTex'), 0);
      gl.uniform1f(this.uniform(gl, blurProgram, 'uSigma'), sigmaTaps);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
      gl.viewport(0, 0, workW, workH);
      gl.bindTexture(gl.TEXTURE_2D, srcTex);
      gl.uniform2f(this.uniform(gl, blurProgram, 'uStep'), step / workW, 0);
      gl.uniform1f(this.uniform(gl, blurProgram, 'uLod'), baseLod);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fboB);
      gl.viewport(0, 0, workW, workH);
      gl.bindTexture(gl.TEXTURE_2D, texA);
      gl.uniform2f(this.uniform(gl, blurProgram, 'uStep'), 0, step / workH);
      gl.uniform1f(this.uniform(gl, blurProgram, 'uLod'), 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    // --- pass 3: composite to the canvas
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, cw, ch);
    gl.useProgram(compositeProgram);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(this.uniform(gl, compositeProgram, 'uSrcTex'), 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, texB);
    gl.uniform1i(this.uniform(gl, compositeProgram, 'uBlurTex'), 1);

    gl.activeTexture(gl.TEXTURE2);
    const maskTex = this.maskTex;
    if (internal.mode === 1 && maskTex) {
      gl.bindTexture(gl.TEXTURE_2D, maskTex);
    } else {
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    gl.uniform1i(this.uniform(gl, compositeProgram, 'uMaskTex'), 2);

    const maskW = internal.mask ? internal.mask.width : 1;
    const maskH = internal.mask ? internal.mask.height : 1;
    gl.uniform2f(
      this.uniform(gl, compositeProgram, 'uMaskTexel'),
      1 / Math.max(1, maskW),
      1 / Math.max(1, maskH)
    );
    gl.uniform3fv(this.uniform(gl, compositeProgram, 'uColor0'), internal.colors[0]);
    gl.uniform3fv(this.uniform(gl, compositeProgram, 'uColor1'), internal.colors[1]);
    gl.uniform3fv(this.uniform(gl, compositeProgram, 'uColor2'), internal.colors[2]);
    gl.uniform1f(this.uniform(gl, compositeProgram, 'uRadius'), internal.radius);
    gl.uniform1f(this.uniform(gl, compositeProgram, 'uTintStrength'), internal.tint);
    gl.uniform1f(this.uniform(gl, compositeProgram, 'uContourGlow'), internal.glow);
    gl.uniform1f(this.uniform(gl, compositeProgram, 'uTime'), internal.time);
    gl.uniform1i(this.uniform(gl, compositeProgram, 'uMode'), internal.mode);

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    return true;
  }

  // ------------------------------------------------------------ Canvas2D path

  private scratch(
    which: 'src' | 'layer' | 'mask',
    width: number,
    height: number
  ): CanvasRenderingContext2D | null {
    let canvas: HTMLCanvasElement | null;
    if (which === 'src') canvas = this.scratchSrc;
    else if (which === 'layer') canvas = this.scratchLayer;
    else canvas = this.scratchMask;

    if (!canvas) {
      try {
        canvas = document.createElement('canvas');
      } catch {
        return null;
      }
      if (which === 'src') this.scratchSrc = canvas;
      else if (which === 'layer') this.scratchLayer = canvas;
      else this.scratchMask = canvas;
    }

    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    return canvas.getContext('2d');
  }

  private render2D(source: OpticalSourceFrame, internal: InternalRender): void {
    const ctx = this.ctx2d;
    if (!ctx) return;
    const cw = this.canvasEl.width;
    const ch = this.canvasEl.height;
    if (cw <= 0 || ch <= 0) return;

    const srcCtx = this.scratch('src', source.width, source.height);
    if (!srcCtx) return;
    try {
      const img = new ImageData(new Uint8ClampedArray(source.rgba), source.width, source.height);
      srcCtx.putImageData(img, 0, 0);
    } catch {
      this.clear();
      return;
    }
    const srcCanvas = this.scratchSrc;
    if (!srcCanvas) return;

    const cssRadius = internal.radius * (cw / source.width);
    const blurFactor = clamp(internal.radius / BLUR_FACTOR_FULL_RADIUS, 0, 1);
    const tintAlpha = internal.tint * smoothstep(0, 0.6, blurFactor);

    const paintFrosted = (target: CanvasRenderingContext2D): void => {
      target.globalCompositeOperation = 'source-over';
      target.globalAlpha = 1;
      target.clearRect(0, 0, cw, ch);
      if (internal.radius <= MIN_BLUR_RADIUS) {
        target.drawImage(srcCanvas, 0, 0, cw, ch);
        return;
      }
      target.filter = `blur(${cssRadius.toFixed(2)}px)`;
      target.drawImage(srcCanvas, 0, 0, cw, ch);
      target.filter = 'none';
      if (tintAlpha > 0.001) {
        const grad = target.createLinearGradient(0, 0, cw, ch);
        grad.addColorStop(0, toCssRgb(internal.colors[0]));
        grad.addColorStop(0.55, toCssRgb(internal.colors[1]));
        grad.addColorStop(1, toCssRgb(internal.colors[2]));
        target.globalCompositeOperation = 'soft-light';
        target.globalAlpha = tintAlpha;
        target.fillStyle = grad;
        target.fillRect(0, 0, cw, ch);
        target.globalCompositeOperation = 'source-over';
        target.globalAlpha = 1;
      }
    };

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, cw, ch);

    const mask = internal.mask;
    if (internal.mode === 0) {
      paintFrosted(ctx);
      return;
    }

    if (!mask || internal.radius <= MIN_BLUR_RADIUS) {
      // Nothing to dissolve (and the 2D path draws no optical contour).
      return;
    }

    const layerCtx = this.scratch('layer', cw, ch);
    const maskCtx = this.scratch('mask', mask.width, mask.height);
    if (!layerCtx || !maskCtx) return;

    paintFrosted(layerCtx);

    const maskImg = maskCtx.createImageData(mask.width, mask.height);
    const data = maskImg.data;
    const alpha = mask.alpha;
    const count = Math.min(alpha.length, mask.width * mask.height);
    for (let i = 0, p = 0; i < count; i++, p += 4) {
      data[p] = 255;
      data[p + 1] = 255;
      data[p + 2] = 255;
      data[p + 3] = alpha[i];
    }
    maskCtx.putImageData(maskImg, 0, 0);

    const maskCanvas = this.scratchMask;
    const layerCanvas = this.scratchLayer;
    if (!maskCanvas || !layerCanvas) return;

    layerCtx.globalCompositeOperation = 'destination-in';
    layerCtx.globalAlpha = 1;
    layerCtx.drawImage(maskCanvas, 0, 0, cw, ch);
    layerCtx.globalCompositeOperation = 'source-over';

    ctx.globalAlpha = clamp(internal.radius / 4, 0, 1);
    ctx.drawImage(layerCanvas, 0, 0);
    ctx.globalAlpha = 1;
  }
}
