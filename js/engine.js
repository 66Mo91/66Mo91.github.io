/*
 * 重绘画室 · 风格重绘引擎（纯浏览器端，无模型、无网络请求）
 * ------------------------------------------------------------------
 * 不是“把风格图叠在内容图上”，而是真的从一张调色底稿开始，一笔一笔重新画：
 *
 *   1. 读内容：把内容图转到 CIELAB，用结构张量读出每一处的边缘与走向。
 *   2. 借风格：取风格图的 LAB 均值/方差做 Reinhard 色彩迁移，再用 k-means 提取
 *      风格色板，把画面颜色向色板靠拢。风格图的笔触走向（结构张量）也会被借来；
 *      内容图的平坦区（天空、水面）还会借入把风格图起伏拆碎后的局部纹理——
 *      只借纹理不搬主体，风格图自己的构图不会被画进来。
 *   3. 重绘：从大笔到小笔分四层生成「曲率笔触」。每一笔从种子点出发，沿方向场
 *      双向生长成弧线，宽度两端收锋，带几道鬃毛纹。后一层只在“画布与目标差得远”
 *      的地方落笔（Hertzmann 1998 的粗细层叠加思路）。
 *   4. 点睛：用风格色板里最亮/最暗的极色，在底稿明暗的极值处点短促的高光与暗笔。
 *
 * 评估：每画完一张，对当前结果现算三件事——
 *   内容保留 = 内容图与重绘图的 MS-SSIM（多尺度结构相似度）；
 *   风格接近 = 重绘图与风格图的多尺度 Gram 矩阵相似度（手作 LAB + 梯度特征）；
 *   综合 = 两者的几何平均。它们不依赖预训练网络，所以不等同于论文中的 LPIPS / FID / ArtFID。
 */
(function (global) {
  'use strict';

  /* ------------------------------------------------------------------ *
   *  基础工具
   * ------------------------------------------------------------------ */
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const PI = Math.PI;

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function nextFrame() {
    return new Promise(function (res) {
      if (typeof document !== 'undefined' && document.hidden) setTimeout(res, 0);
      else requestAnimationFrame(function () { res(); });
    });
  }

  function abortError() {
    const e = new Error('aborted');
    e.name = 'AbortError';
    return e;
  }

  /* ------------------------------------------------------------------ *
   *  颜色转换：sRGB <-> CIELAB (D65)
   * ------------------------------------------------------------------ */
  const SRGB_TO_LIN = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    SRGB_TO_LIN[i] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }
  const Xn = 0.95047, Yn = 1.0, Zn = 1.08883;
  function labF(t) { return t > 0.008856451679 ? Math.cbrt(t) : 7.787037037 * t + 16 / 116; }
  function labFinv(t) { const t3 = t * t * t; return t3 > 0.008856451679 ? t3 : (t - 16 / 116) / 7.787037037; }

  /** r,g,b 0..255 -> writes L,a,b into out[0..2] */
  function rgbToLab(r, g, b, out) {
    const rl = SRGB_TO_LIN[r < 0 ? 0 : r > 255 ? 255 : Math.round(r)];
    const gl = SRGB_TO_LIN[g < 0 ? 0 : g > 255 ? 255 : Math.round(g)];
    const bl = SRGB_TO_LIN[b < 0 ? 0 : b > 255 ? 255 : Math.round(b)];
    const x = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / Xn;
    const y = (0.2126729 * rl + 0.7151522 * gl + 0.0721750 * bl) / Yn;
    const z = (0.0193339 * rl + 0.1191920 * gl + 0.9503041 * bl) / Zn;
    const fx = labF(x), fy = labF(y), fz = labF(z);
    out[0] = 116 * fy - 16;
    out[1] = 500 * (fx - fy);
    out[2] = 200 * (fy - fz);
  }

  function gammaEnc(v) {
    if (v <= 0) return 0;
    if (v >= 1) return 255;
    return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));
  }

  /** L,a,b -> writes r,g,b (0..255) into out[0..2] */
  function labToRgb(L, a, b, out) {
    const fy = (L + 16) / 116;
    const fx = fy + a / 500;
    const fz = fy - b / 200;
    const x = Xn * labFinv(fx);
    const y = Yn * labFinv(fy);
    const z = Zn * labFinv(fz);
    const rl = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
    const gl = -0.9692660 * x + 1.8760108 * y + 0.0415560 * z;
    const bl = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
    out[0] = gammaEnc(rl);
    out[1] = gammaEnc(gl);
    out[2] = gammaEnc(bl);
  }

  function rgbToHex(r, g, b) {
    return '#' + [r, g, b].map(function (v) { return clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0'); }).join('');
  }

  /* ------------------------------------------------------------------ *
   *  图像处理小工具
   * ------------------------------------------------------------------ */
  function gaussianBlur(src, W, H, sigma) {
    const radius = Math.max(1, Math.ceil(sigma * 3));
    const k = new Float32Array(radius * 2 + 1);
    let sum = 0;
    for (let i = -radius; i <= radius; i++) {
      const v = Math.exp(-(i * i) / (2 * sigma * sigma));
      k[i + radius] = v; sum += v;
    }
    for (let i = 0; i < k.length; i++) k[i] /= sum;
    const tmp = new Float32Array(W * H);
    const dst = new Float32Array(W * H);
    // horizontal
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        let acc = 0;
        for (let i = -radius; i <= radius; i++) {
          const xx = x + i < 0 ? 0 : x + i >= W ? W - 1 : x + i;
          acc += src[row + xx] * k[i + radius];
        }
        tmp[row + x] = acc;
      }
    }
    // vertical
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let acc = 0;
        for (let i = -radius; i <= radius; i++) {
          const yy = y + i < 0 ? 0 : y + i >= H ? H - 1 : y + i;
          acc += tmp[yy * W + x] * k[i + radius];
        }
        dst[y * W + x] = acc;
      }
    }
    return dst;
  }

  /** 结构张量：返回平滑后的 Jxx, Jxy, Jyy（用于估计走向与相干性） */
  function structureTensor(lum, W, H, gradSigma, tensorSigma) {
    const sm = gaussianBlur(lum, W, H, gradSigma);
    const jxx = new Float32Array(W * H), jxy = new Float32Array(W * H), jyy = new Float32Array(W * H);
    for (let y = 0; y < H; y++) {
      const ym = y > 0 ? y - 1 : 0, yp = y < H - 1 ? y + 1 : H - 1;
      for (let x = 0; x < W; x++) {
        const xm = x > 0 ? x - 1 : 0, xp = x < W - 1 ? x + 1 : W - 1;
        const gx = (sm[y * W + xp] - sm[y * W + xm]) * 0.5;
        const gy = (sm[yp * W + x] - sm[ym * W + x]) * 0.5;
        const i = y * W + x;
        jxx[i] = gx * gx; jxy[i] = gx * gy; jyy[i] = gy * gy;
      }
    }
    return {
      xx: gaussianBlur(jxx, W, H, tensorSigma),
      xy: gaussianBlur(jxy, W, H, tensorSigma),
      yy: gaussianBlur(jyy, W, H, tensorSigma)
    };
  }

  /* ------------------------------------------------------------------ *
   *  评估工具：全部在浏览器里现算，不依赖预训练网络
   *  - msSsim: 多尺度结构相似度（Wang et al. 2003），衡量“内容/结构保没保住”
   *  - gramSimilarity: 多尺度 Gram 矩阵相似度（Gatys et al. 2015 风格统计的思路），
   *    特征不是神经网络激活，而是 LAB 三通道 + 亮度梯度三通道
   * ------------------------------------------------------------------ */
  function ssimMean(x, y, W, H) {
    const C1 = 0.01 * 0.01, C2 = 0.03 * 0.03;
    const N = W * H;
    const mx = gaussianBlur(x, W, H, 1.5), my = gaussianBlur(y, W, H, 1.5);
    const xx = new Float32Array(N), yy = new Float32Array(N), xy = new Float32Array(N);
    for (let i = 0; i < N; i++) { const a = x[i], b = y[i]; xx[i] = a * a; yy[i] = b * b; xy[i] = a * b; }
    const mxx = gaussianBlur(xx, W, H, 1.5), myy = gaussianBlur(yy, W, H, 1.5), mxy = gaussianBlur(xy, W, H, 1.5);
    let sl = 0, scs = 0, cnt = 0;
    for (let j = 2; j < H - 2; j++) {
      const row = j * W;
      for (let i = 2; i < W - 2; i++) {
        const p = row + i;
        const ux = mx[p], uy = my[p];
        const vx = mxx[p] - ux * ux, vy = myy[p] - uy * uy, cv = mxy[p] - ux * uy;
        sl += (2 * ux * uy + C1) / (ux * ux + uy * uy + C1);
        scs += (2 * cv + C2) / (vx + vy + C2);
        cnt++;
      }
    }
    return cnt ? { l: sl / cnt, cs: scs / cnt } : { l: 0, cs: 0 };
  }

  function halfImage(a, W, H) {
    const w = W >> 1, h = H >> 1;
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const r0 = y * 2 * W, r1 = r0 + W;
      for (let x = 0; x < w; x++) {
        const x2 = x * 2;
        out[y * w + x] = (a[r0 + x2] + a[r0 + x2 + 1] + a[r1 + x2] + a[r1 + x2 + 1]) * 0.25;
      }
    }
    return out;
  }

  const MS_WEIGHTS = [0.0448, 0.2856, 0.3001, 0.2363, 0.1333];
  function msSsim(x0, y0, W, H) {
    let x = x0, y = y0, w = W, h = H;
    let logSum = 0, wSum = 0;
    for (let s = 0; s < 5; s++) {
      if (w < 16 || h < 16) break;
      const st = ssimMean(x, y, w, h);
      const cs = Math.max(st.cs, 1e-4);
      const nextW = w >> 1, nextH = h >> 1;
      const last = s === 4 || nextW < 16 || nextH < 16;
      const term = last ? Math.max(st.l, 0) * cs : cs;
      const wt = MS_WEIGHTS[s];
      logSum += wt * Math.log(Math.max(term, 1e-4));
      wSum += wt;
      if (last) break;
      x = halfImage(x, w, h); y = halfImage(y, w, h);
      w = nextW; h = nextH;
    }
    return wSum > 0 ? clamp(Math.exp(logSum / wSum), 0, 1) : 0;
  }

  /** 把任意可绘制源缩到 side×side，抽 6 通道（L,a,b + 亮度 gx,gy,|g|）并算 Gram 矩阵 */
  const GRAM_CH = 6;
  function gramFeatures(src, side) {
    const t = side || 96;
    const c = document.createElement('canvas'); c.width = t; c.height = t;
    const cx = c.getContext('2d', { willReadFrequently: true });
    cx.imageSmoothingEnabled = true; cx.imageSmoothingQuality = 'high';
    cx.drawImage(src, 0, 0, t, t);
    const d = cx.getImageData(0, 0, t, t).data;
    const n = t * t;
    const L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n);
    const lab = [0, 0, 0];
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      rgbToLab(d[p], d[p + 1], d[p + 2], lab);
      L[i] = lab[0] / 100; A[i] = lab[1] / 100; B[i] = lab[2] / 100;
    }
    const LS = gaussianBlur(L, t, t, 1.0);
    const gx = new Float32Array(n), gy = new Float32Array(n), gm = new Float32Array(n);
    for (let y = 1; y < t - 1; y++) {
      for (let x = 1; x < t - 1; x++) {
        const i = y * t + x;
        const dx = (LS[i + 1] - LS[i - 1]) * 0.5, dy = (LS[i + t] - LS[i - t]) * 0.5;
        gx[i] = dx * 8; gy[i] = dy * 8; gm[i] = Math.sqrt(dx * dx + dy * dy) * 8;
      }
    }
    const ch = [L, A, B, gx, gy, gm];
    const G = new Float32Array(GRAM_CH * GRAM_CH);
    for (let a = 0; a < GRAM_CH; a++) {
      for (let b = a; b < GRAM_CH; b++) {
        let s = 0; const ca = ch[a], cb = ch[b];
        for (let i = 0; i < n; i++) s += ca[i] * cb[i];
        G[a * GRAM_CH + b] = s / n; G[b * GRAM_CH + a] = s / n;
      }
    }
    return G;
  }
  /** 多尺度（96 与 48）Gram 统计相似度：对角线能量接近度 + 归一化相关性矩阵余弦 */
  function gramStyleSimilarity(srcResult, srcStyle) {
    let corrSum = 0, energySum = 0, n = 0;
    const sides = [96, 48];
    for (let si = 0; si < sides.length; si++) {
      const Gr = gramFeatures(srcResult, sides[si]), Gs = gramFeatures(srcStyle, sides[si]);
      let dot = 0, nr = 0, ns = 0;
      for (let a = 0; a < GRAM_CH; a++) {
        for (let b = 0; b < GRAM_CH; b++) {
          const dr = Math.sqrt(Gr[a * GRAM_CH + a] * Gr[b * GRAM_CH + b]) || 1e-12;
          const ds = Math.sqrt(Gs[a * GRAM_CH + a] * Gs[b * GRAM_CH + b]) || 1e-12;
          const vr = Gr[a * GRAM_CH + b] / dr, vs = Gs[a * GRAM_CH + b] / ds;
          dot += vr * vs; nr += vr * vr; ns += vs * vs;
        }
      }
      corrSum += dot / (Math.sqrt(nr * ns) || 1);
      let e = 0;
      const ec = [0, 1, 2, 5]; // L, a, b, 梯度幅值
      for (let k = 0; k < ec.length; k++) {
        const c = ec[k];
        const r = Math.sqrt(Gr[c * GRAM_CH + c]) / (Math.sqrt(Gs[c * GRAM_CH + c]) || 1e-9);
        e += r <= 1 ? r : 1 / r;
      }
      energySum += e / ec.length;
      n++;
    }
    return clamp(0.5 * (corrSum / n) + 0.5 * (energySum / n), 0, 1);
  }

  function statsOf(vals, stride) {
    // vals: Float32Array, sample channels with 3-float stride
    const n = vals.length / 3;
    let m0 = 0, m1 = 0, m2 = 0;
    for (let i = 0; i < n; i += stride) {
      m0 += vals[i * 3]; m1 += vals[i * 3 + 1]; m2 += vals[i * 3 + 2];
    }
    const cnt = Math.ceil(n / stride);
    m0 /= cnt; m1 /= cnt; m2 /= cnt;
    let v0 = 0, v1 = 0, v2 = 0;
    for (let i = 0; i < n; i += stride) {
      const a = vals[i * 3] - m0, b = vals[i * 3 + 1] - m1, c = vals[i * 3 + 2] - m2;
      v0 += a * a; v1 += b * b; v2 += c * c;
    }
    return { mean: [m0, m1, m2], std: [Math.sqrt(v0 / cnt), Math.sqrt(v1 / cnt), Math.sqrt(v2 / cnt)] };
  }

  /* k-means (k-means++ 初始化，LAB 空间) */
  function extractPalette(lab, k, rnd) {
    const n = lab.length / 3;
    const sampleN = Math.min(n, 4200);
    const idx = new Uint32Array(sampleN);
    for (let i = 0; i < sampleN; i++) idx[i] = Math.floor(rnd() * n);
    const pts = new Float32Array(sampleN * 3);
    for (let i = 0; i < sampleN; i++) {
      pts[i * 3] = lab[idx[i] * 3]; pts[i * 3 + 1] = lab[idx[i] * 3 + 1]; pts[i * 3 + 2] = lab[idx[i] * 3 + 2];
    }
    const cent = new Float32Array(k * 3);
    const first = Math.floor(rnd() * sampleN);
    cent[0] = pts[first * 3]; cent[1] = pts[first * 3 + 1]; cent[2] = pts[first * 3 + 2];
    const dist = new Float32Array(sampleN).fill(1e9);
    for (let c = 1; c < k; c++) {
      let total = 0;
      for (let i = 0; i < sampleN; i++) {
        const dl = pts[i * 3] - cent[(c - 1) * 3], da = pts[i * 3 + 1] - cent[(c - 1) * 3 + 1], db = pts[i * 3 + 2] - cent[(c - 1) * 3 + 2];
        const d = dl * dl + da * da + db * db;
        if (d < dist[i]) dist[i] = d;
        total += dist[i];
      }
      let r = rnd() * total, pick = 0;
      for (let i = 0; i < sampleN; i++) { r -= dist[i]; if (r <= 0) { pick = i; break; } }
      cent[c * 3] = pts[pick * 3]; cent[c * 3 + 1] = pts[pick * 3 + 1]; cent[c * 3 + 2] = pts[pick * 3 + 2];
    }
    const assign = new Uint16Array(sampleN);
    for (let iter = 0; iter < 16; iter++) {
      const acc = new Float64Array(k * 3), cnt = new Uint32Array(k);
      for (let i = 0; i < sampleN; i++) {
        let best = 0, bd = 1e18;
        const l = pts[i * 3], a = pts[i * 3 + 1], b = pts[i * 3 + 2];
        for (let c = 0; c < k; c++) {
          const dl = l - cent[c * 3], da = a - cent[c * 3 + 1], db = b - cent[c * 3 + 2];
          const d = dl * dl + da * da + db * db;
          if (d < bd) { bd = d; best = c; }
        }
        assign[i] = best; cnt[best]++;
        acc[best * 3] += l; acc[best * 3 + 1] += a; acc[best * 3 + 2] += b;
      }
      for (let c = 0; c < k; c++) {
        if (cnt[c] > 0) { cent[c * 3] = acc[c * 3] / cnt[c]; cent[c * 3 + 1] = acc[c * 3 + 1] / cnt[c]; cent[c * 3 + 2] = acc[c * 3 + 2] / cnt[c]; }
      }
    }
    const colors = [];
    const tmp = [0, 0, 0];
    for (let c = 0; c < k; c++) {
      const L = clamp(cent[c * 3], 0, 100);
      const a = clamp(cent[c * 3 + 1], -95, 95);
      const b = clamp(cent[c * 3 + 2], -95, 95);
      labToRgb(L, a, b, tmp);
      colors.push({ L: L, a: a, b: b, r: tmp[0], g: tmp[1], b8: tmp[2], hex: rgbToHex(tmp[0], tmp[1], tmp[2]) });
    }
    colors.sort(function (p, q) { return p.L - q.L; });
    return { lab: cent, colors: colors };
  }

  /* ------------------------------------------------------------------ *
   *  笔触绘制
   * ------------------------------------------------------------------ */
  // 各层笔触参数：k = 直径相对 D0；spacing = 种子网格间距(×D)；steps = 单侧生长步数；
  // stepLen = 每步长度(×D)；maxTurn = 每步最大转角；err = 落笔阈值(0 = 全画)；colorStop = 撞色停笔阈值
  const PASS_DEFS = [
    { k: 1.00, spacing: 0.78, steps: 5, stepLen: 0.56, maxTurn: 0.34, err: 0,   colorStop: 999, taper: 0.52, bristles: 2, alpha: 0.95, rate: 1050 },
    { k: 0.52, spacing: 0.95, steps: 5, stepLen: 0.56, maxTurn: 0.38, err: 15,  colorStop: 34,  taper: 0.44, bristles: 1, alpha: 0.94, rate: 1900 },
    { k: 0.30, spacing: 1.00, steps: 4, stepLen: 0.58, maxTurn: 0.42, err: 11,  colorStop: 28,  taper: 0.42, bristles: 0, alpha: 0.95, rate: 3900 },
    { k: 0.185, spacing: 1.05, steps: 4, stepLen: 0.60, maxTurn: 0.46, err: 8.5, colorStop: 24,  taper: 0.40, bristles: 0, alpha: 0.95, rate: 6000 }
  ];

  const PASS_LABELS = {
    2: ['大笔铺色', '中笔收形'],
    3: ['大笔铺色', '中笔塑形', '小笔点睛'],
    4: ['大笔铺色', '中笔塑形', '小笔收拾', '细笔点睛']
  };

  function strokeProfile(t, taper) {
    // t in [0,1] -> radius factor in [0, 1] (1 = full half-width)
    const s = Math.sin(PI * clamp(t, 0, 1));
    return taper + (1 - taper) * Math.pow(s, 0.55);
  }

  function drawStrokeOp(ctx, op) {
    const pts = op.pts;
    const n = pts.length >> 1;
    if (n < 2) return;
    const D = op.D, half = D * 0.5, taper = op.taper;
    // 外轮廓：先左侧后右侧，围成一条带收锋的笔触带
    let first = true;
    const lx = new Float32Array(n), ly = new Float32Array(n), rx = new Float32Array(n), ry = new Float32Array(n);
    const tx = new Float32Array(n), ty = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const i0 = i === 0 ? 0 : i - 1, i1 = i === n - 1 ? n - 1 : i + 1;
      let dx = pts[i1 * 2] - pts[i0 * 2], dy = pts[i1 * 2 + 1] - pts[i0 * 2 + 1];
      const len = Math.sqrt(dx * dx + dy * dy) || 1;
      dx /= len; dy /= len;
      tx[i] = dx; ty[i] = dy;
      const r = half * strokeProfile(i / (n - 1), taper);
      const nx = -dy, ny = dx;
      lx[i] = pts[i * 2] + nx * r; ly[i] = pts[i * 2 + 1] + ny * r;
      rx[i] = pts[i * 2] - nx * r; ry[i] = pts[i * 2 + 1] - ny * r;
    }
    ctx.beginPath();
    ctx.moveTo(lx[0], ly[0]);
    for (let i = 1; i < n; i++) ctx.lineTo(lx[i], ly[i]);
    for (let i = n - 1; i >= 0; i--) ctx.lineTo(rx[i], ry[i]);
    ctx.closePath();
    ctx.fillStyle = op.fill;
    ctx.fill();

    // 鬃毛纹：沿笔触方向偏移的几道细高光/暗纹
    if (op.bristles) {
      for (let b = 0; b < op.bristles.length; b++) {
        const br = op.bristles[b];
        const i0 = Math.max(0, Math.floor(br.from * (n - 1)));
        const i1 = Math.min(n - 1, Math.ceil(br.to * (n - 1)));
        if (i1 - i0 < 1) continue;
        ctx.beginPath();
        for (let i = i0; i <= i1; i++) {
          const r = half * strokeProfile(i / (n - 1), taper) * br.off;
          const x = pts[i * 2] - ty[i] * r, y = pts[i * 2 + 1] + tx[i] * r;
          if (i === i0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = br.fill;
        ctx.lineWidth = br.lw;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
    }
  }

  /* 逐帧分批画完一组笔触，返回 Promise；用于首绘与“重播笔触”。
     durationMs > 0 时按时间表匀速落笔（动画节奏）；否则按 frameBudget 尽快画完。 */
  async function drawOps(ctx, ops, opts) {
    opts = opts || {};
    const signal = opts.signal;
    const onProgress = opts.onProgress || function () {};
    const budget = opts.frameBudget || 13;
    const total = ops.length;
    const dur = opts.durationMs || 0;
    onProgress(0, total);
    if (!total) return;
    let i = 0;
    const t0 = performance.now();
    while (i < total) {
      if (signal && signal.aborted) throw abortError();
      const frameStart = performance.now();
      let target = total;
      if (dur > 0) {
        // 按已过去的时间计算“此刻应落笔到第几笔”，慢机器会自动追赶
        target = Math.min(total, Math.max(1, Math.ceil((frameStart - t0) / dur * total)));
      }
      while (i < target) {
        drawStrokeOp(ctx, ops[i]);
        i++;
        const elapsed = performance.now() - frameStart;
        if (dur > 0) { if (elapsed >= budget) break; }
        else if ((i & 15) === 0 && elapsed >= budget) break;
      }
      onProgress(i, total);
      if (i < total) await nextFrame();
    }
  }

  /* ------------------------------------------------------------------ *
   *  主流程
   * ------------------------------------------------------------------ */
  async function run(params) {
    const contentImg = params.content;
    const styleImg = params.style;
    const styleImgB = params.styleB || null;          // 混合风格的风格图 B（可选）
    const styleMix = clamp(params.styleMix == null ? 0.5 : params.styleMix, 0, 1); // 0 = 全用 A，1 = 全用 B
    const hasBlend = !!styleImgB;
    const canvas = params.canvas;
    const options = params.options || {};
    const onProgress = params.onProgress || function () {};
    const signal = params.signal;
    const tStart = performance.now();

    const seed = (options.seed == null ? 2026024 : options.seed) >>> 0;
    const rnd = mulberry32(seed);
    const maxSide = options.maxSide || 860;
    const strength = clamp(options.strength == null ? 0.86 : options.strength, 0.2, 1);
    const brushScale = clamp(options.brushScale == null ? 1 : options.brushScale, 0.7, 1.5);
    const layers = clamp(Math.round(options.layers == null ? 3 : options.layers), 2, 4);
    const budgetMs = options.frameBudget || 13;
    const pace = options.pace == null ? 1 : options.pace; // 0 = 不等待动画，尽快画完

    function checkAbort() { if (signal && signal.aborted) throw abortError(); }
    function report(phase, progress, extra) {
      onProgress(Object.assign({ phase: phase, progress: clamp(progress, 0, 1) }, extra || {}));
    }

    /* ---------- 画布尺寸 ---------- */
    const cw0 = contentImg.naturalWidth || contentImg.width;
    const ch0 = contentImg.naturalHeight || contentImg.height;
    const cLong = Math.max(cw0, ch0);
    // 预设素材约 720px，允许适度放大到 860 以保证画布清晰；过小的上传图不强行放大
    const cScale = cLong < 520 ? 1 : Math.min(1.7, maxSide / cLong);
    const W = Math.max(96, Math.round(cw0 * cScale));
    const H = Math.max(96, Math.round(ch0 * cScale));
    const N = W * H;

    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    /* ---------- 读取内容图 ---------- */
    report('analyze', 0.02, { message: '读取内容图' });
    const cCanvas = document.createElement('canvas'); cCanvas.width = W; cCanvas.height = H;
    const cctx = cCanvas.getContext('2d', { willReadFrequently: true });
    cctx.imageSmoothingEnabled = true; cctx.imageSmoothingQuality = 'high';
    cctx.drawImage(contentImg, 0, 0, W, H);
    const cData = cctx.getImageData(0, 0, W, H).data;
    await nextFrame(); checkAbort();

    /* ---------- 读取风格图（缩到小图做统计）；混合模式读 A、B 两张 ---------- */
    function readStyle(img) {
      const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
      const scale = Math.min(1, 210 / Math.max(w0, h0));
      const SW = Math.max(32, Math.round(w0 * scale)), SH = Math.max(32, Math.round(h0 * scale));
      const cv = document.createElement('canvas'); cv.width = SW; cv.height = SH;
      const cx = cv.getContext('2d', { willReadFrequently: true });
      cx.drawImage(img, 0, 0, SW, SH);
      const data = cx.getImageData(0, 0, SW, SH).data;
      const lab = new Float32Array(SW * SH * 3);
      const lum = new Float32Array(SW * SH);
      const t3 = [0, 0, 0];
      for (let i = 0, p = 0; i < SW * SH; i++, p += 4) {
        rgbToLab(data[p], data[p + 1], data[p + 2], t3);
        lab[i * 3] = t3[0]; lab[i * 3 + 1] = t3[1]; lab[i * 3 + 2] = t3[2];
        lum[i] = t3[0];
      }
      return { img: img, w0: w0, h0: h0, SW: SW, SH: SH, data: data, lab: lab, lum: lum };
    }
    // 混合两张风格图的 LAB 均值 / 方差（方差含两组均值差的项，相当于把两批像素并在一起）
    function blendStats(a, b, t) {
      const mean = [0, 0, 0], std = [0, 0, 0];
      for (let c = 0; c < 3; c++) {
        mean[c] = lerp(a.mean[c], b.mean[c], t);
        const va = a.std[c] * a.std[c] + (a.mean[c] - mean[c]) * (a.mean[c] - mean[c]);
        const vb = b.std[c] * b.std[c] + (b.mean[c] - mean[c]) * (b.mean[c] - mean[c]);
        std[c] = Math.sqrt(Math.max(0, (1 - t) * va + t * vb));
      }
      return { mean: mean, std: std };
    }
    // 混合两张风格图的色板：都按明度排好序，序号一一对应后线性插值
    function blendPalette(pa, pb, t) {
      const cols = [];
      const tmp = [0, 0, 0];
      for (let i = 0; i < pa.colors.length; i++) {
        const a = pa.colors[i], b = pb.colors[Math.min(i, pb.colors.length - 1)];
        const L = lerp(a.L, b.L, t), aa = lerp(a.a, b.a, t), bb = lerp(a.b, b.b, t);
        labToRgb(clamp(L, 0, 100), aa, bb, tmp);
        cols.push({ L: L, a: aa, b: bb, r: tmp[0], g: tmp[1], b8: tmp[2], hex: rgbToHex(tmp[0], tmp[1], tmp[2]) });
      }
      cols.sort(function (p, q) { return p.L - q.L; });
      const lab = new Float32Array(cols.length * 3);
      for (let i = 0; i < cols.length; i++) { lab[i * 3] = cols[i].L; lab[i * 3 + 1] = cols[i].a; lab[i * 3 + 2] = cols[i].b; }
      return { lab: lab, colors: cols };
    }

    const styleA = readStyle(styleImg);
    const sw0 = styleA.w0, sh0 = styleA.h0;
    const SW = styleA.SW, SH = styleA.SH;
    const sData = styleA.data, sLab = styleA.lab, sLum = styleA.lum;
    let styleB = null, paletteB = null, sStatsB = null, sJB = null;
    if (hasBlend) {
      styleB = readStyle(styleImgB);
      sStatsB = statsOf(styleB.lab, 1);
      // 用独立的随机序列提取 B 的色板，保证单风格路径的笔触序列不受影响
      paletteB = extractPalette(styleB.lab, 8, mulberry32((seed ^ 0x5BD1E995) >>> 0));
      sJB = structureTensor(styleB.lum, styleB.SW, styleB.SH, 1.0, 2.6);
    }

    /* ---------- LAB 转换（内容图） ---------- */
    const tmp3 = [0, 0, 0];
    const cLab = new Float32Array(N * 3);
    const cLum = new Float32Array(N);
    for (let i = 0, p = 0; i < N; i++, p += 4) {
      rgbToLab(cData[p], cData[p + 1], cData[p + 2], tmp3);
      cLab[i * 3] = tmp3[0]; cLab[i * 3 + 1] = tmp3[1]; cLab[i * 3 + 2] = tmp3[2];
      cLum[i] = tmp3[0];
    }
    await nextFrame(); checkAbort();

    /* ---------- 统计：风格 / 内容 ---------- */
    const cStats = statsOf(cLab, 1);
    const sStatsA = statsOf(sLab, 1);
    const paletteA = extractPalette(sLab, 8, rnd);
    const sStats = hasBlend ? blendStats(sStatsA, sStatsB, styleMix) : sStatsA;
    const palette = hasBlend ? blendPalette(paletteA, paletteB, styleMix) : paletteA;
    const pLab = palette.lab, pColors = palette.colors, K = pColors.length;
    const ratios = [
      clamp(sStats.std[0] / (cStats.std[0] || 1), 0.62, 1.5),
      clamp(sStats.std[1] / (cStats.std[1] || 1), 0.55, 2.2),
      clamp(sStats.std[2] / (cStats.std[2] || 1), 0.55, 2.2)
    ];
    const sJA = structureTensor(sLum, SW, SH, 1.0, 2.6);
    const sJ = sJA; // 单风格路径沿用
    const cJ = structureTensor(cLum, W, H, 1.1, 3.1);
    report('analyze', 0.08, { message: hasBlend ? '混合两幅风格图的色板与笔向' : '提取风格色板 · 计算方向场', palette: pColors });
    await nextFrame(); checkAbort();

    /* ---------- 风格纹理：把风格图的局部起伏拆碎后借进平坦区（混合时两张按比例叠加） ---------- */
    // 以 cover 方式把风格图铺到画布坐标（不拉伸，居中裁切），取“原图 − 大尺度模糊”的中频残差，
    // 归一化后切成小块、随机平移 + 镜像、羽化拼回。它只注入内容图的平坦区（天空、水面、素墙），
    // 并且只借纹理不搬构图——风格图的主体（一整道浪、人像、建筑、徽标）被拆散后拼不出原形。
    // 图案在低分辨率（长边约 200px）上算，再双线性放大；既快，又恰好只留下“一整笔大小”的起伏
    const patPS = Math.min(1, 200 / Math.max(W, H));
    const PW = Math.max(24, Math.round(W * patPS)), PH = Math.max(24, Math.round(H * patPS));
    const patSigmaLow = clamp(Math.max(W, H) * 0.06 * patPS, 2.2, 12.5);

    function makePattern(img, w0, h0, salt) {
      const outL = new Float32Array(N), outA = new Float32Array(N), outB = new Float32Array(N);
      const pc = document.createElement('canvas'); pc.width = PW; pc.height = PH;
      const pctx = pc.getContext('2d', { willReadFrequently: true });
      pctx.imageSmoothingEnabled = true; pctx.imageSmoothingQuality = 'high';
      const sc = Math.max(PW / w0, PH / h0);
      const dw = w0 * sc, dh = h0 * sc;
      pctx.drawImage(img, (PW - dw) / 2, (PH - dh) / 2, dw, dh);
      const pd = pctx.getImageData(0, 0, PW, PH).data;
      const pn = PW * PH;
      const pL = new Float32Array(pn), pA = new Float32Array(pn), pB = new Float32Array(pn);
      const t3 = [0, 0, 0];
      for (let i = 0, p = 0; i < pn; i++, p += 4) {
        rgbToLab(pd[p], pd[p + 1], pd[p + 2], t3);
        pL[i] = t3[0]; pA[i] = t3[1]; pB[i] = t3[2];
      }
      const pLlow = gaussianBlur(pL, PW, PH, patSigmaLow);
      const pAlow = gaussianBlur(pA, PW, PH, patSigmaLow);
      const pBlow = gaussianBlur(pB, PW, PH, patSigmaLow);
      const rL = new Float32Array(pn), rA = new Float32Array(pn), rB = new Float32Array(pn);
      let mL = 0, mA = 0, mB = 0;
      for (let i = 0; i < pn; i++) {
        rL[i] = pL[i] - pLlow[i]; rA[i] = pA[i] - pAlow[i]; rB[i] = pB[i] - pBlow[i];
        mL += rL[i]; mA += rA[i]; mB += rB[i];
      }
      mL /= pn; mA /= pn; mB /= pn;
      let vL = 0, vA = 0, vB = 0;
      for (let i = 0; i < pn; i++) {
        const dl = rL[i] - mL, da = rA[i] - mA, db = rB[i] - mB;
        vL += dl * dl; vA += da * da; vB += db * db;
      }
      const iL = 1 / Math.max(2, Math.sqrt(vL / pn));
      const iA = 1 / Math.max(1.5, Math.sqrt(vA / pn));
      const iB = 1 / Math.max(1.5, Math.sqrt(vB / pn));
      for (let i = 0; i < pn; i++) { rL[i] = (rL[i] - mL) * iL; rA[i] = (rA[i] - mA) * iA; rB[i] = (rB[i] - mB) * iB; }

      /* 去主体：不再按原位置整幅照搬，而是把残差切成小块、随机平移 + 随机镜像后羽化拼回。
       * 这样借到的只是风格图的局部笔触与纹理（《星夜》的旋涡短笔、《神奈川冲浪里》的浪花卷纹），
       * 而它的构图与主体（那一整道浪、上传风格图里的人像/建筑/徽标）被拆散，拼不出原来的形象。 */
      const rndP = mulberry32((seed ^ salt) >>> 0);
      const PATCH = clamp(Math.round(Math.max(PW, PH) * 0.18), 14, 44);
      const STEP = Math.max(4, Math.round(PATCH * 0.5));
      const cL = new Float32Array(pn), cA = new Float32Array(pn), cB = new Float32Array(pn);
      {
        const wsum = new Float32Array(pn);
        const win = new Float32Array(PATCH);
        for (let i = 0; i < PATCH; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * PI * (i + 0.5)) / PATCH);
        const maxSx = Math.max(0, PW - PATCH), maxSy = Math.max(0, PH - PATCH);
        for (let cy = -PATCH / 2; cy < PH + PATCH / 2; cy += STEP) {
          for (let cx = -PATCH / 2; cx < PW + PATCH / 2; cx += STEP) {
            const tx = Math.round(cx - PATCH / 2), ty = Math.round(cy - PATCH / 2);
            const sx = Math.floor(rndP() * (maxSx + 1)), sy = Math.floor(rndP() * (maxSy + 1));
            const fx = rndP() < 0.5, fy = rndP() < 0.5;
            for (let j = 0; j < PATCH; j++) {
              const y = ty + j; if (y < 0 || y >= PH) continue;
              const wy = win[j];
              const srcJ = sy + (fy ? PATCH - 1 - j : j);
              for (let i = 0; i < PATCH; i++) {
                const x = tx + i; if (x < 0 || x >= PW) continue;
                const w = wy * win[i];
                const srcI = sx + (fx ? PATCH - 1 - i : i);
                const di = y * PW + x, si = srcJ * PW + srcI;
                cL[di] += rL[si] * w; cA[di] += rA[si] * w; cB[di] += rB[si] * w;
                wsum[di] += w;
              }
            }
          }
        }
        // 归一化覆盖率，再把拼好的纹理重新归一化到单位起伏
        let mL2 = 0, mA2 = 0, mB2 = 0;
        for (let i = 0; i < pn; i++) {
          const w = wsum[i] || 1;
          cL[i] /= w; cA[i] /= w; cB[i] /= w;
          mL2 += cL[i]; mA2 += cA[i]; mB2 += cB[i];
        }
        mL2 /= pn; mA2 /= pn; mB2 /= pn;
        let vL2 = 0, vA2 = 0, vB2 = 0;
        for (let i = 0; i < pn; i++) {
          const dl = cL[i] - mL2, da = cA[i] - mA2, db = cB[i] - mB2;
          vL2 += dl * dl; vA2 += da * da; vB2 += db * db;
        }
        const sL2 = 1 / Math.max(1e-3, Math.sqrt(vL2 / pn));
        const sA2 = 1 / Math.max(1e-3, Math.sqrt(vA2 / pn));
        const sB2 = 1 / Math.max(1e-3, Math.sqrt(vB2 / pn));
        for (let i = 0; i < pn; i++) {
          cL[i] = (cL[i] - mL2) * sL2; cA[i] = (cA[i] - mA2) * sA2; cB[i] = (cB[i] - mB2) * sB2;
        }
      }
      // 双线性放大到画布尺寸
      for (let y = 0; y < H; y++) {
        const fy = (y + 0.5) * PH / H - 0.5;
        const y0 = clamp(Math.floor(fy), 0, PH - 1), y1 = Math.min(PH - 1, y0 + 1), ty = clamp(fy - y0, 0, 1);
        const w0 = 1 - ty, row0 = y0 * PW, row1 = y1 * PW, outRow = y * W;
        for (let x = 0; x < W; x++) {
          const fx = (x + 0.5) * PW / W - 0.5;
          const x0 = clamp(Math.floor(fx), 0, PW - 1), x1 = Math.min(PW - 1, x0 + 1), tx = clamp(fx - x0, 0, 1);
          const u0 = 1 - tx, u1 = tx;
          const a0 = row0 + x0, a1 = row0 + x1, b0 = row1 + x0, b1 = row1 + x1;
          outL[outRow + x] = (cL[a0] * u0 + cL[a1] * u1) * w0 + (cL[b0] * u0 + cL[b1] * u1) * ty;
          outA[outRow + x] = (cA[a0] * u0 + cA[a1] * u1) * w0 + (cA[b0] * u0 + cA[b1] * u1) * ty;
          outB[outRow + x] = (cB[a0] * u0 + cB[a1] * u1) * w0 + (cB[b0] * u0 + cB[b1] * u1) * ty;
        }
      }
      return { L: outL, A: outA, B: outB };
    }

    const patA = makePattern(styleImg, sw0, sh0, 0x9E3779B9);
    let patSL = patA.L, patSA = patA.A, patSB = patA.B;
    if (hasBlend) {
      const patB = makePattern(styleImgB, styleB.w0, styleB.h0, 0x85EBCA6B);
      const wa = 1 - styleMix;
      for (let i = 0; i < N; i++) {
        patSL[i] = patSL[i] * wa + patB.L[i] * styleMix;
        patSA[i] = patSA[i] * wa + patB.A[i] * styleMix;
        patSB[i] = patSB[i] * wa + patB.B[i] * styleMix;
      }
    }
    // 内容平坦度：结构张量迹越小越平（天空/水面 → 接近 1，建筑/枝叶 → 接近 0）
    const flatW = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const tr = cJ.xx[i] + cJ.yy[i];
      const q = tr / 0.9;
      flatW[i] = 1 / (1 + q * q);
    }
    // 与「风格浓度」联动：浓度越高，越多借风格图里打碎的纹理；浓度很低时天空几乎保持原样
    const patAmt = clamp(strength * 1.12 - 0.06, 0, 1.08);
    const pAmpL = patAmt * sStats.std[0] * 0.92;
    const pAmpA = patAmt * sStats.std[1] * 0.92;
    const pAmpB = patAmt * sStats.std[2] * 0.92;
    await nextFrame(); checkAbort();

    /* ---------- 色彩底稿（Reinhard 迁移 + 色板靠拢 + 平坦区借碎纹理） ---------- */
    const base = new Uint8ClampedArray(N * 4);
    const baseL = new Float32Array(N);
    const baseLHist = new Uint32Array(101);
    const snapBase = strength * 0.52;
    const cM = cStats.mean, sM = sStats.mean;
    for (let i = 0; i < N; i++) {
      const L = cLab[i * 3], a = cLab[i * 3 + 1], b = cLab[i * 3 + 2];
      const mL = clamp((L - cM[0]) * ratios[0] + sM[0], 0, 100);
      const ma = (a - cM[1]) * ratios[1] + sM[1];
      const mb = (b - cM[2]) * ratios[2] + sM[2];
      let L2 = L + (mL - L) * strength;
      let a2 = a + (ma - a) * strength;
      let b2 = b + (mb - b) * strength;
      // 平坦区：把打碎后的风格纹理叠进来（星空的旋涡短笔、浪花的卷纹都在碎块里，拼不出原主体）
      const fw = flatW[i];
      if (fw > 0.015) {
        const k = fw;
        L2 += k * pAmpL * patSL[i];
        a2 += k * pAmpA * patSA[i];
        b2 += k * pAmpB * patSB[i];
      }
      // 找最近色板色
      let best = 0, bd = 1e18;
      for (let c = 0; c < K; c++) {
        const dl = L2 - pLab[c * 3], da = a2 - pLab[c * 3 + 1], db = b2 - pLab[c * 3 + 2];
        const d = dl * dl * 0.9 + da * da + db * db;
        if (d < bd) { bd = d; best = c; }
      }
      L2 = lerp(L2, pLab[best * 3], snapBase * 0.62);
      a2 = lerp(a2, pLab[best * 3 + 1], snapBase);
      b2 = lerp(b2, pLab[best * 3 + 2], snapBase);
      L2 = clamp(L2, 0, 100);
      labToRgb(L2, a2, b2, tmp3);
      base[i * 4] = tmp3[0]; base[i * 4 + 1] = tmp3[1]; base[i * 4 + 2] = tmp3[2]; base[i * 4 + 3] = 255;
      baseL[i] = L2;
      baseLHist[Math.round(L2)]++;
    }

    /* ---------- 底稿画布 ---------- */
    const baseCanvas = document.createElement('canvas'); baseCanvas.width = W; baseCanvas.height = H;
    const bctx = baseCanvas.getContext('2d');
    const baseImageData = new ImageData(new Uint8ClampedArray(base), W, H);
    bctx.putImageData(baseImageData, 0, 0);
    ctx.drawImage(baseCanvas, 0, 0);

    function makeThumb() {
      const tw = 380, th = Math.max(1, Math.round(H / W * tw));
      const tc = document.createElement('canvas'); tc.width = Math.min(tw, W); tc.height = Math.round(H / W * tc.width);
      const tctx = tc.getContext('2d'); tctx.imageSmoothingEnabled = true; tctx.imageSmoothingQuality = 'high';
      tctx.drawImage(canvas, 0, 0, tc.width, tc.height);
      return tc.toDataURL('image/jpeg', 0.78);
    }
    const stages = [];
    stages.push({ key: 'base', label: '色彩底稿', note: '色板靠拢 · 碎纹理借入（不搬主体）', src: makeThumb() });

    report('base', 0.12, { message: '铺好调色底稿', stages: stages.slice(), palette: pColors });
    await nextFrame(); checkAbort();

    /* ---------- 方向场 ---------- */
    // 风格图铺到画布坐标的方式与底稿图案保持一致：cover（保持比例、居中裁切）
    // 这样不管上传什么长宽比，借来的笔触走向都会和借来的旋涡/浪纹落在同一处
    const fSc = Math.max(W / sw0, H / sh0);
    const fDw = sw0 * fSc, fDh = sh0 * fSc, fOx = (W - fDw) / 2, fOy = (H - fDh) / 2;
    // 在 (x,y) 处取某一张风格图的笔触走向（cover 映射到画布，与借来的纹理落在同一处）
    function styleAngleAt(st, J, x, y) {
      const sc = Math.max(W / st.w0, H / st.h0);
      const dw = st.w0 * sc, dh = st.h0 * sc, ox = (W - dw) / 2, oy = (H - dh) / 2;
      const sx = clamp((((x - ox) / dw) * st.SW) | 0, 0, st.SW - 1);
      const sy = clamp((((y - oy) / dh) * st.SH) | 0, 0, st.SH - 1);
      const si = sy * st.SW + sx;
      const sxx = J.xx[si], sxy = J.xy[si], syy = J.yy[si];
      const st2 = sxx + syy;
      let coh = 0;
      if (st2 > 1e-8) coh = Math.sqrt((sxx - syy) * (sxx - syy) + 4 * sxy * sxy) / st2;
      if (coh > 0.18 && st2 > 1.2) return 0.5 * Math.atan2(2 * sxy, sxx - syy) + PI * 0.5;
      // 风格图在此处也没有明确笔向：给一点缓慢起伏的“手腕抖动”
      return Math.sin(x * 0.012 + Math.sin(y * 0.007) * 1.9) * 1.25 + Math.cos(y * 0.013 + x * 0.004) * 0.85;
    }
    const field = {
      // 在 (x,y) 处返回笔触应遵循的方向（弧度，线方向）
      angle: function (x, y) {
        const ix = x < 0 ? 0 : x >= W ? W - 1 : x | 0;
        const iy = y < 0 ? 0 : y >= H ? H - 1 : y | 0;
        const i = iy * W + ix;
        const cxx = cJ.xx[i], cxy = cJ.xy[i], cyy = cJ.yy[i];
        const tr = cxx + cyy;
        let coh = 0;
        if (tr > 1e-8) coh = Math.sqrt((cxx - cyy) * (cxx - cyy) + 4 * cxy * cxy) / tr;
        const tc = 0.5 * Math.atan2(2 * cxy, cxx - cyy) + PI * 0.5;
        // 内容边缘越明确、越强，越听内容的；平坦处借风格图的笔触走向
        const cw = clamp((coh - 0.12) / 0.45, 0, 1) * clamp(tr / (tr + 2.6), 0, 1);
        if (cw > 0.985) return tc;
        let ts;
        if (hasBlend) {
          // 两张风格图的笔向用倍角向量按比例混合（方向没有正反，用 2θ 防止 180° 跳变）
          const ta = styleAngleAt(styleA, sJA, x, y), tb = styleAngleAt(styleB, sJB, x, y);
          const wa = 1 - styleMix;
          ts = 0.5 * Math.atan2(wa * Math.sin(2 * ta) + styleMix * Math.sin(2 * tb), wa * Math.cos(2 * ta) + styleMix * Math.cos(2 * tb));
        } else {
          const sx = clamp((((x - fOx) / fDw) * SW) | 0, 0, SW - 1), sy = clamp((((y - fOy) / fDh) * SH) | 0, 0, SH - 1);
          const si = sy * SW + sx;
          const sxx = sJ.xx[si], sxy = sJ.xy[si], syy = sJ.yy[si];
          const st = sxx + syy;
          let sc = 0;
          if (st > 1e-8) sc = Math.sqrt((sxx - syy) * (sxx - syy) + 4 * sxy * sxy) / st;
          if (sc > 0.18 && st > 1.2) {
            ts = 0.5 * Math.atan2(2 * sxy, sxx - syy) + PI * 0.5;
          } else {
            // 风格图在此处也没有明确笔向：给一点缓慢起伏的“手腕抖动”
            ts = Math.sin(x * 0.012 + Math.sin(y * 0.007) * 1.9) * 1.25 + Math.cos(y * 0.013 + x * 0.004) * 0.85;
          }
        }
        // 用倍角向量混合两个线方向
        const zx = cw * Math.cos(2 * tc) + (1 - cw) * Math.cos(2 * ts);
        const zy = cw * Math.sin(2 * tc) + (1 - cw) * Math.sin(2 * ts);
        return 0.5 * Math.atan2(zy, zx);
      }
    };

    /* ---------- 颜色采样 ---------- */
    function sampleBase(rx, ry) {
      const ix = clamp(Math.round(rx), 0, W - 1), iy = clamp(Math.round(ry), 0, H - 1);
      const p = (iy * W + ix) * 4;
      return [base[p], base[p + 1], base[p + 2]];
    }
    function sampleBaseAvg(rx, ry) {
      // 3x3 均值，减少噪声
      let r = 0, g = 0, b = 0, n = 0;
      const cx = Math.round(rx), cy = Math.round(ry);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = clamp(cx + dx, 0, W - 1), y = clamp(cy + dy, 0, H - 1);
        const p = (y * W + x) * 4;
        r += base[p]; g += base[p + 1]; b += base[p + 2]; n++;
      }
      return [r / n, g / n, b / n];
    }

    const baseD = Math.max(13, Math.min(W, H) * 0.058) * brushScale;
    const passLabels = PASS_LABELS[layers];
    const allOps = [];
    let strokesDone = 0;

    /* ---------- 生成一层笔触 ---------- */
    function traceDir(x, y, dir, cfg, D, seedRGB, stepLen, maxTurn, steps, colorStop) {
      const pts = [x, y];
      let cx = x, cy = y;
      for (let s = 1; s <= steps; s++) {
        const fa = field.angle(cx, cy);
        let na = fa;
        let diff = na - dir;
        while (diff > PI * 0.5) { na -= PI; diff = na - dir; }
        while (diff < -PI * 0.5) { na += PI; diff = na - dir; }
        dir += clamp(diff, -maxTurn, maxTurn);
        const nx = cx + Math.cos(dir) * stepLen, ny = cy + Math.sin(dir) * stepLen;
        if (nx < 1 || ny < 1 || nx > W - 2 || ny > H - 2) break;
        if (s >= 2 && colorStop < 900) {
          const q = sampleBase(nx, ny);
          const cd = (Math.abs(q[0] - seedRGB[0]) + Math.abs(q[1] - seedRGB[1]) + Math.abs(q[2] - seedRGB[2])) / 3;
          if (cd > colorStop) break;
        }
        cx = nx; cy = ny;
        pts.push(cx, cy);
      }
      return pts;
    }

    function buildOp(sx, sy, D, cfg, angleJitter) {
      const seedRGB = sampleBaseAvg(sx, sy);
      // 笔触底色：底稿色 + LAB 轻微抖动（同一位画家也不会调出完全一样的颜色）
      rgbToLab(seedRGB[0], seedRGB[1], seedRGB[2], tmp3);
      const jL = (rnd() - 0.5) * 4.2, ja = (rnd() - 0.5) * 2.6, jb = (rnd() - 0.5) * 2.6;
      labToRgb(clamp(tmp3[0] + jL, 0, 100), tmp3[1] + ja, tmp3[2] + jb, tmp3);
      const col = [tmp3[0], tmp3[1], tmp3[2]];

      let a0 = field.angle(sx, sy) + (angleJitter || 0) + (rnd() < 0.5 ? 0 : PI);
      const maxTurn = cfg.maxTurn * (0.62 + rnd() * 0.76);
      const stepLen = D * cfg.stepLen;
      const fw = traceDir(sx, sy, a0, cfg, D, col, stepLen, maxTurn, cfg.steps, cfg.colorStop);
      const bw = traceDir(sx, sy, a0 + PI, cfg, D, col, stepLen, maxTurn, cfg.steps, cfg.colorStop);
      // bw[0..] 从种子向外反向；把它倒过来接到 fw 前面
      const pts = new Float32Array((bw.length + fw.length - 2));
      let k = 0;
      for (let i = bw.length - 2; i >= 0; i -= 2) { pts[k++] = bw[i]; pts[k++] = bw[i + 1]; }
      for (let i = 0; i < fw.length; i += 2) { pts[k++] = fw[i]; pts[k++] = fw[i + 1]; }

      const op = {
        pts: pts, D: D, taper: cfg.taper,
        fill: 'rgba(' + Math.round(col[0]) + ',' + Math.round(col[1]) + ',' + Math.round(col[2]) + ',' + cfg.alpha + ')',
        rgb: col, layer: 0
      };
      if (cfg.bristles) {
        const n = pts.length >> 1;
        const brs = [];
        for (let b = 0; b < cfg.bristles; b++) {
          const light = rnd() < 0.55 ? 1 : -1;
          const amt = 0.10 + rnd() * 0.12;
          const bc = [
            clamp(col[0] + light * 255 * amt, 0, 255),
            clamp(col[1] + light * 255 * amt, 0, 255),
            clamp(col[2] + light * 255 * amt, 0, 255)
          ];
          brs.push({
            off: (rnd() - 0.5) * 1.15,
            from: 0.10 + rnd() * 0.18,
            to: 0.72 + rnd() * 0.2,
            lw: D * (0.065 + rnd() * 0.055),
            fill: 'rgba(' + Math.round(bc[0]) + ',' + Math.round(bc[1]) + ',' + Math.round(bc[2]) + ',' + (0.16 + rnd() * 0.12).toFixed(3) + ')'
          });
        }
        // 点状小笔触不需要毛纹；极短笔触也不加
        if (n >= 4) op.bristles = brs;
      }
      return op;
    }

    function localError(cur, cx, cy, rad) {
      let e = 0, n = 0;
      for (let oy = -0.55; oy <= 0.56; oy += 0.55) {
        for (let ox = -0.55; ox <= 0.56; ox += 0.55) {
          const x = clamp(Math.round(cx + ox * rad), 0, W - 1), y = clamp(Math.round(cy + oy * rad), 0, H - 1);
          const p = (y * W + x) * 4;
          e += Math.abs(cur[p] - base[p]) + Math.abs(cur[p + 1] - base[p + 1]) + Math.abs(cur[p + 2] - base[p + 2]);
          n += 3;
        }
      }
      return e / n;
    }

    function generatePass(passIdx) {
      const cfg = PASS_DEFS[passIdx];
      const D = baseD * cfg.k;
      const ops = [];
      const spacing = D * cfg.spacing;
      let cur = null;
      if (cfg.err > 0) cur = ctx.getImageData(0, 0, W, H).data;
      const cols = Math.ceil(W / spacing) + 2, rows = Math.ceil(H / spacing) + 2;
      const offX = rnd() * spacing, offY = rnd() * spacing;
      for (let gy = 0; gy < rows; gy++) {
        for (let gx = 0; gx < cols; gx++) {
          const px = gx * spacing + (gy & 1 ? spacing * 0.5 : 0) + offX + (rnd() - 0.5) * spacing * 0.82;
          const py = gy * spacing + offY + (rnd() - 0.5) * spacing * 0.82;
          if (px < 1 || py < 1 || px > W - 2 || py > H - 2) continue;
          if (cfg.err > 0 && localError(cur, px, py, D * 0.42) < cfg.err) continue;
          const op = buildOp(px, py, D, cfg);
          op.layer = passIdx;
          ops.push(op);
        }
      }
      return { ops: ops, D: D };
    }

    /* 点睛：用风格色板的极亮 / 极暗色，在明暗极值处下短促的点睛笔 */
    function buildAccents(D) {
      const ops = [];
      const bright = pColors[K - 1], dark = pColors[0];
      if (!bright || !dark) return ops;
      // 底稿亮度分位
      let acc = 0, qHi = 70, qLo = 30, hiSet = false, loSet = false;
      for (let l = 0; l <= 100; l++) {
        acc += baseLHist[l];
        if (!loSet && acc >= N * 0.14) { qLo = l; loSet = true; }
        if (!hiSet && acc >= N * 0.86) { qHi = l; hiSet = true; }
      }
      const maxB = Math.max(10, Math.round(15 + 16 * strength));
      const maxD = Math.max(8, Math.round(9 + 12 * strength));
      let nB = 0, nD = 0;
      const Da = D * 0.72;
      const jitterCol = function (c, amtL, amtC) {
        labToRgb(clamp(c.L + (rnd() - 0.5) * amtL, 0, 100),
          c.a + (rnd() - 0.5) * amtC, c.b + (rnd() - 0.5) * amtC, tmp3);
        return [tmp3[0], tmp3[1], tmp3[2]];
      };
      for (let tries = 0; tries < 900 && (nB < maxB || nD < maxD); tries++) {
        const x = 2 + rnd() * (W - 4), y = 2 + rnd() * (H - 4);
        const L = baseL[(y | 0) * W + (x | 0)];
        let c = null, isBright = false;
        if (L > qHi && nB < maxB && rnd() < 0.9) { c = bright; isBright = true; }
        else if (L < qLo && nD < maxD) { c = dark; }
        if (!c) continue;
        const col = jitterCol(c, 8, 9);
        const a0 = field.angle(x, y) + (rnd() - 0.5) * 0.9 + (rnd() < 0.5 ? 0 : PI);
        const steps = 2 + (rnd() < 0.45 ? 1 : 0);
        const stepLen = Da * (0.62 + rnd() * 0.25);
        const pts = [x, y];
        let cx = x, cy = y, dir = a0;
        const maxTurn = 0.55;
        for (let s = 1; s <= steps; s++) {
          const na = field.angle(cx, cy);
          let d = na - dir;
          while (d > PI * 0.5) { dir += PI; d = na - dir; }
          while (d < -PI * 0.5) { dir -= PI; d = na - dir; }
          dir += clamp(d, -maxTurn, maxTurn);
          const nx = cx + Math.cos(dir) * stepLen, ny = cy + Math.sin(dir) * stepLen;
          if (nx < 1 || ny < 1 || nx > W - 2 || ny > H - 2) break;
          cx = nx; cy = ny; pts.push(cx, cy);
        }
        const Dn = Da * (0.78 + rnd() * 0.5);
        ops.push({
          pts: new Float32Array(pts), D: Dn, taper: 0.36,
          fill: 'rgba(' + Math.round(col[0]) + ',' + Math.round(col[1]) + ',' + Math.round(col[2]) + ',' + (isBright ? 0.86 : 0.72).toFixed(2) + ')',
          rgb: col, layer: 99, accent: isBright ? 'light' : 'dark'
        });
        if (isBright) nB++; else nD++;
      }
      return ops;
    }

    /* ---------- 逐层绘制 ---------- */
    const layerInfo = [];
    const baseProgress = 0.14, span = 0.78;
    let approxTotal = 0;

    for (let p = 0; p < layers; p++) {
      checkAbort();
      const isLast = p === layers - 1;
      const label = passLabels[p];
      report('pass', baseProgress + span * (p / layers), {
        message: '第 ' + (p + 1) + ' 层 · ' + label + '（生成笔触）',
        passIndex: p, passLabel: label, strokes: strokesDone, stages: stages.slice()
      });
      const gen = generatePass(p);
      if (options.debug) console.log('pass', p, 'n', gen.ops.length, gen.ops.slice(0, 8).map(function (o) { return o.fill + ' pts:' + (o.pts.length >> 1) + ' sample:' + Array.from(o.pts.slice(0, 2)); }), 'baseSamples', [sampleBase(100, 100), sampleBase(300, 300), sampleBase(600, 100), sampleBase(360, 330)]);
      let ops = gen.ops;
      if (isLast) {
        const accents = buildAccents(gen.D);
        if (accents.length) ops = ops.concat(accents);
      }
      await nextFrame(); checkAbort();

      // 按笔触大小分速落笔：大笔慢、小笔快，动画节奏约 2–3 秒
      const durationMs = pace > 0 ? (ops.length / (PASS_DEFS[p].rate * pace)) * 1000 : 0;
      await drawOps(ctx, ops, {
        signal: signal,
        frameBudget: budgetMs,
        durationMs: durationMs,
        onProgress: function (done, total) {
          const frac = (p + (total ? done / total : 1)) / layers;
          report('pass', baseProgress + span * Math.min(1, frac), {
            message: '第 ' + (p + 1) + ' 层 · ' + label + '（落笔中）',
            passIndex: p, passLabel: label, passDone: done, passTotal: total,
            strokes: strokesDone + done, stages: stages.slice()
          });
        }
      });
      strokesDone += ops.length;
      for (let i = 0; i < ops.length; i++) allOps.push(ops[i]);
      layerInfo.push({ label: label, count: ops.length, diameter: +gen.D.toFixed(1) });

      const thumb = makeThumb();
      stages.push({
        key: 'pass' + p, label: label,
        note: '笔径 ' + gen.D.toFixed(0) + 'px · ' + ops.length + ' 笔',
        src: thumb
      });
      report('pass', baseProgress + span * ((p + 1) / layers), {
        message: '第 ' + (p + 1) + ' 层 · ' + label + ' 完成',
        passIndex: p, passLabel: label, strokes: strokesDone, stages: stages.slice()
      });
      await nextFrame();
    }

    checkAbort();

    /* ---------- 诊断可视化：方向场 ---------- */
    let diagnostics = null;
    if (options.diagnostics) {
      const fw = 600, fh = Math.max(1, Math.round(H / W * fw));
      const fc = document.createElement('canvas'); fc.width = fw; fc.height = fh;
      const fg = fc.getContext('2d');
      fg.fillStyle = '#0b211d'; fg.fillRect(0, 0, fw, fh);
      fg.globalAlpha = 0.30; fg.drawImage(contentImg, 0, 0, fw, fh); fg.globalAlpha = 1;
      fg.fillStyle = 'rgba(7, 25, 22, 0.50)'; fg.fillRect(0, 0, fw, fh);
      const r2 = mulberry32((seed ^ 0x9e3779b9) >>> 0);
      for (let k = 0; k < 560; k++) {
        let x = r2() * fw, y = r2() * fh;
        const len = 3 + Math.floor(r2() * 5), stepPx = 5.4;
        let a = field.angle(x / fw * W, y / fh * H), prev = false;
        fg.beginPath(); fg.moveTo(x, y);
        for (let s = 0; s < len; s++) {
          let na = field.angle(x / fw * W, y / fh * H);
          if (prev) {
            let d = na - a;
            while (d > PI * 0.5) { na -= PI; d = na - a; }
            while (d < -PI * 0.5) { na += PI; d = na - a; }
          }
          a += clamp(na - a, -0.42, 0.42); prev = true;
          x += Math.cos(a) * stepPx; y += Math.sin(a) * stepPx;
          if (x < 0 || y < 0 || x > fw || y > fh) break;
          fg.lineTo(x, y);
        }
        const t = r2();
        fg.strokeStyle = t < 0.70 ? 'rgba(240,246,238,' + (0.32 + r2() * 0.5).toFixed(3) + ')'
          : t < 0.87 ? 'rgba(232,160,72,' + (0.5 + r2() * 0.4).toFixed(3) + ')'
            : 'rgba(108,220,196,' + (0.4 + r2() * 0.45).toFixed(3) + ')';
        fg.lineWidth = 0.8 + r2() * 1.15; fg.lineCap = 'round'; fg.stroke();
      }
      diagnostics = { fieldDataURL: fc.toDataURL('image/jpeg', 0.86) };
    }

    /* ---------- 评估：全部在浏览器里对当前这一张现算 ---------- */
    report('metrics', 0.94, { message: '对照内容与风格，现算指标', strokes: strokesDone, stages: stages.slice() });
    const finalData = ctx.getImageData(0, 0, W, H).data;

    // 内容保留 1：多尺度结构相似度 MS-SSIM（sRGB 亮度，0..1）
    const cGray = new Float32Array(N), fGray = new Float32Array(N);
    for (let i = 0, p = 0; i < N; i++, p += 4) {
      cGray[i] = (0.2126 * cData[p] + 0.7152 * cData[p + 1] + 0.0722 * cData[p + 2]) / 255;
    }
    // 内容结构：梯度幅值相关系数
    const gC = new Float32Array(N), gR = new Float32Array(N);
    const fLum = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const p = i * 4;
      fGray[i] = (0.2126 * finalData[p] + 0.7152 * finalData[p + 1] + 0.0722 * finalData[p + 2]) / 255;
      fLum[i] = 0.2126 * finalData[p] + 0.7152 * finalData[p + 1] + 0.0722 * finalData[p + 2];
    }
    const contentMsssim = msSsim(cGray, fGray, W, H);
    const cBlur = gaussianBlur(cLum, W, H, 2.6);
    const fBlur = gaussianBlur(fLum, W, H, 2.6);
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        const cgx = cBlur[i + 1] - cBlur[i - 1], cgy = cBlur[i + W] - cBlur[i - W];
        const fgx = fBlur[i + 1] - fBlur[i - 1], fgy = fBlur[i + W] - fBlur[i - W];
        gC[i] = Math.sqrt(cgx * cgx + cgy * cgy);
        gR[i] = Math.sqrt(fgx * fgx + fgy * fgy);
      }
    }
    function pearson(a, b) {
      let ma = 0, mb = 0, n = 0;
      for (let i = 0; i < N; i++) { if (a[i] || b[i]) { ma += a[i]; mb += b[i]; n++; } }
      if (!n) return 0;
      ma /= n; mb /= n;
      let sa = 0, sb = 0, sab = 0;
      for (let i = 0; i < N; i++) {
        if (!(a[i] || b[i])) continue;
        const da = a[i] - ma, db = b[i] - mb;
        sa += da * da; sb += db * db; sab += da * db;
      }
      return sab / (Math.sqrt(sa * sb) || 1);
    }
    const structureGrad = clamp(pearson(gC, gR), 0, 1);
    const structure = clamp(pearson(cBlur, fBlur), 0, 1);

    // 风格色彩：LAB 直方图（6×8×8）交集
    function labHist(dataRGB, step) {
      const bins = new Uint32Array(6 * 8 * 8);
      let total = 0;
      const t = [0, 0, 0];
      for (let p = 0; p < dataRGB.length; p += 4 * step) {
        rgbToLab(dataRGB[p], dataRGB[p + 1], dataRGB[p + 2], t);
        const bl = clamp((t[0] / 100 * 6) | 0, 0, 5);
        const ba = clamp(((t[1] + 64) / 128 * 8) | 0, 0, 7);
        const bb = clamp(((t[2] + 64) / 128 * 8) | 0, 0, 7);
        bins[(bl * 8 + ba) * 8 + bb]++; total++;
      }
      const out = new Float32Array(bins.length);
      for (let i = 0; i < bins.length; i++) out[i] = bins[i] / (total || 1);
      return out;
    }
    // 风格色彩（色相/彩度维度）：a,b 平面 12×12 直方图交集，更贴近“配色像不像”
    function chromaHist(dataRGB, step) {
      const bins = new Uint32Array(12 * 12);
      let total = 0;
      const t = [0, 0, 0];
      for (let p = 0; p < dataRGB.length; p += 4 * step) {
        rgbToLab(dataRGB[p], dataRGB[p + 1], dataRGB[p + 2], t);
        const ba = clamp(((t[1] + 72) / 144 * 12) | 0, 0, 11);
        const bb = clamp(((t[2] + 72) / 144 * 12) | 0, 0, 11);
        bins[ba * 12 + bb]++; total++;
      }
      const out = new Float32Array(bins.length);
      for (let i = 0; i < bins.length; i++) out[i] = bins[i] / (total || 1);
      return out;
    }
    const hr = labHist(finalData, 2), cr = chromaHist(finalData, 2);
    // 风格接近：配色重合（色相–彩度直方图）+ Gram 纹理统计相似度，各占一半
    function evalStyle(st) {
      const hs = labHist(st.data, 1), cs = chromaHist(st.data, 1);
      let colorInter = 0, chromaInter = 0;
      for (let i = 0; i < hs.length; i++) colorInter += Math.min(hs[i], hr[i]);
      for (let i = 0; i < cs.length; i++) chromaInter += Math.min(cs[i], cr[i]);
      const gram = gramStyleSimilarity(canvas, st.img);
      return { color: colorInter, chroma: chromaInter, gram: gram, fit: clamp(0.5 * chromaInter + 0.5 * gram, 0, 1) };
    }
    const fitA = evalStyle(styleA);
    const fitB = hasBlend ? evalStyle(styleB) : fitA;
    const wB = hasBlend ? styleMix : 0, wA = hasBlend ? 1 - styleMix : 1;
    const inter = fitA.color * wA + fitB.color * wB;
    const chromaInter = fitA.chroma * wA + fitB.chroma * wB;
    const styleGram = fitA.gram * wA + fitB.gram * wB;
    const styleFit = clamp(fitA.fit * wA + fitB.fit * wB, 0, 1);
    // 综合：内容 × 风格的几何平均（任一维度明显偏低，综合分都会被拉下来）
    const overall = Math.sqrt(clamp(contentMsssim, 0, 1) * clamp(styleFit, 0, 1));

    const elapsed = performance.now() - tStart;
    const metrics = {
      contentMsssim: contentMsssim,
      styleGram: styleGram,
      styleFit: styleFit,
      overall: overall,
      styleFitA: fitA.fit,
      styleFitB: fitB.fit,
      styleMix: hasBlend ? styleMix : 0,
      blended: hasBlend,
      structure: structure,
      structureGrad: structureGrad,
      styleColor: inter,
      styleChroma: chromaInter,
      strokes: strokesDone,
      elapsedMs: Math.round(elapsed),
      palette: pColors.map(function (c) { return c.hex; })
    };

    report('done', 1, { message: '重绘完成', strokes: strokesDone, stages: stages.slice(), metrics: metrics });

    return {
      width: W, height: H, W: W, H: H,
      canvas: canvas, baseCanvas: baseCanvas,
      layerInfo: layerInfo, stages: stages, metrics: metrics,
      palette: pColors,
      paletteA: paletteA.colors,
      paletteB: paletteB ? paletteB.colors : null,
      blended: hasBlend,
      styleMix: hasBlend ? styleMix : 0,
      strokes: strokesDone,
      ops: allOps,
      diagnostics: diagnostics
    };
  }

  global.StyleEngine = {
    run: run,
    drawOps: drawOps,
    drawStrokeOp: drawStrokeOp,
    // 供测试与校准使用
    evalTools: {
      msSsim: msSsim,
      gramFeatures: gramFeatures,
      gramStyleSimilarity: gramStyleSimilarity
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
