/* 重绘画室 · 页面交互与状态管理 */
(function () {
  'use strict';

  const ASSETS = window.LAB_ASSETS || { contents: {}, styles: {} };
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const fmt = (n) => Math.round(n).toLocaleString('en-US');
  const pad2 = (n) => (n < 10 ? '0' + n : '' + n);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const MAX_SIDE = 860;

  const STYLE_EXTRA = {
    starry: { plate: 'PLATE 01', kind: '后印象派 · 布面油画', swatches: ['#1e2a4a', '#31427f', '#6a8095', '#93a092', '#d8b25a'] },
    wave:   { plate: 'PLATE 02', kind: '浮世绘 · 木版画', swatches: ['#19224e', '#3f5673', '#7d97a6', '#d8c5a0', '#ece6d4'] },
    monet:  { plate: 'PLATE 03', kind: '印象派 · 布面油画', swatches: ['#475455', '#6f868b', '#a9967f', '#d29a62', '#c9d2d0'] },
    scream: { plate: 'PLATE 04', kind: '表现主义 · 蛋彩纸板', swatches: ['#1c2620', '#5c4a38', '#c84d16', '#d27b38', '#e0b76a'] }
  };

  const els = {};
  const state = {
    content: null,
    style: null,
    options: { brushScale: 1, strength: 0.88, layers: 3, seed: 2026024 },
    status: 'idle',
    runId: 0,
    abort: null,
    result: null,
    ops: null,
    stages: [],
    stageCount: -1,
    progressPct: -1,
    cmp: 46,
    replayId: 0,
    replayAbort: null,
    lbIndex: 0,
    lbCtx: null,
    howStarted: false
  };
  let runTimer = 0;
  let cmpAnim = 0;
  let toastTimer = 0;

  /* ------------------------------------------------------------------ *
   *  图片加载
   * ------------------------------------------------------------------ */
  const imgCache = new Map();
  function loadImage(src) {
    if (imgCache.has(src)) return imgCache.get(src);
    const p = new Promise(function (resolve, reject) {
      const im = new Image();
      im.onload = function () { resolve(im); };
      im.onerror = function () { imgCache.delete(src); reject(new Error('image load failed')); };
      im.src = src;
    });
    imgCache.set(src, p);
    return p;
  }
  function decodeFresh(src) {
    return new Promise(function (resolve, reject) {
      const im = new Image();
      im.onload = function () { resolve(im); };
      im.onerror = function () { reject(new Error('image decode failed')); };
      im.src = src;
    });
  }

  function targetDims(img) {
    const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
    const long = Math.max(w0, h0);
    const scale = long < 520 ? 1 : Math.min(1.7, MAX_SIDE / long);
    return { W: Math.max(96, Math.round(w0 * scale)), H: Math.max(96, Math.round(h0 * scale)) };
  }

  /* ------------------------------------------------------------------ *
   *  画布几何 / 对比层
   * ------------------------------------------------------------------ */
  function syncCanvasGeometry() {
    if (!state.content || !state.content.img) return;
    const d = targetDims(state.content.img);
    els.canvasShell.style.aspectRatio = d.W + ' / ' + d.H;
    els.stageMeta.textContent = 'CANVAS 01 · ' + d.W + ' × ' + d.H;
    els.contentCanvas.width = d.W;
    els.contentCanvas.height = d.H;
    const cx = els.contentCanvas.getContext('2d');
    cx.imageSmoothingEnabled = true;
    cx.imageSmoothingQuality = 'high';
    cx.drawImage(state.content.img, 0, 0, d.W, d.H);
    els.emptyVeil.style.backgroundImage = 'linear-gradient(rgba(9,31,27,.58),rgba(9,31,27,.58)), url("' + state.content.src + '")';
  }

  /* ------------------------------------------------------------------ *
   *  评估区「本页实测」面板：同步当前结果 / 正在画的缩略图
   * ------------------------------------------------------------------ */
  function syncLiveTrip() {
    const L = els.live;
    if (!L) return;
    if (state.content && state.content.src) L.contentImg.src = state.content.src;
    if (state.style && state.style.src) L.styleImg.src = state.style.src;
    const st = state.result && state.result.stages;
    if (st && st.length) {
      L.resultImg.src = st[st.length - 1].src;
      L.root.classList.add('has-result');
    } else {
      L.root.classList.remove('has-result');
    }
  }

  function liveVerdict(ms, sf) {
    const cOk = ms >= 0.48, sOk = sf >= 0.72;
    if (cOk && sOk) return '内容保住了，风格也借到了。可以放大看看局部，或换个「笔触大小」再画一版对比。';
    if (!cOk && sOk) return '风格借得很足，但构形被盖住了些——把「笔触大小」调小一档，或把「风格浓度」降一点，内容会回来。';
    if (cOk && !sOk) return '构形很稳，风格还偏淡——把「风格浓度」调高，或换一幅笔触更明确的风格图，天空也会更“像”它。';
    return '两边都还差一口气：先把「笔触大小」调小稳住内容，再把「风格浓度」往右推，风格才立得住。';
  }

  /** mode: 'idle' | 'painting' | 'done' | 'error' */
  function renderLiveEval(mode) {
    const L = els.live;
    if (!L) return;
    const root = L.root, res = state.result, m = res && res.metrics;
    if (mode === 'done' && m) {
      const ms = clamp(m.contentMsssim, 0, 1), sf = clamp(m.styleFit, 0, 1), ov = clamp(m.overall, 0, 1);
      root.classList.add('is-live');
      L.badge.classList.remove('is-busy');
      L.badge.textContent = '实测完成';
      L.content.textContent = ms.toFixed(2);
      L.contentBar.style.width = Math.round(ms * 100) + '%';
      L.style.textContent = Math.round(sf * 100) + '%';
      L.styleBar.style.width = Math.round(sf * 100) + '%';
      L.overall.textContent = Math.round(ov * 100) + '%';
      L.overallBar.style.width = Math.round(ov * 100) + '%';
      L.chroma.textContent = Math.round(clamp(m.styleChroma, 0, 1) * 100) + '%';
      L.gram.textContent = Math.round(clamp(m.styleGram, 0, 1) * 100) + '%';
      L.verdictText.textContent = liveVerdict(ms, sf);
      return;
    }
    root.classList.remove('is-live');
    L.badge.classList.toggle('is-busy', mode === 'painting');
    L.badge.textContent = mode === 'painting' ? '重绘中…' : mode === 'error' ? '重绘中断' : '等待重绘';
    if (mode === 'painting' || mode === 'idle') {
      L.content.textContent = '—'; L.contentBar.style.width = '0%';
      L.style.textContent = '—'; L.styleBar.style.width = '0%';
      L.overall.textContent = '—'; L.overallBar.style.width = '0%';
      L.chroma.textContent = '—'; L.gram.textContent = '—';
    }
    if (mode === 'painting') {
      root.classList.remove('has-result');
      L.wait.textContent = '重绘中…';
      L.verdictText.textContent = '正在重绘这一张，画完后这里会更新为最新的实测分数。';
    } else if (mode === 'error') {
      L.wait.textContent = '未完成';
      L.verdictText.textContent = '这一次没画成，回工作台再试一次；点「开始重绘」会重新算分。';
    } else {
      if (!root.classList.contains('has-result')) L.wait.textContent = '待重绘';
      L.verdictText.textContent = '在工作台点「开始重绘」，这里会显示当前这幅画的实测结果。';
    }
  }

  /* ------------------------------------------------------------------ *
   *  设置内容图 / 风格图
   * ------------------------------------------------------------------ */
  function setContent(data) {
    state.content = data;
    els.contentThumb.src = data.src;
    els.contentThumb.alt = '内容图：' + data.label;
    els.contentFile.textContent = data.key ? '示例 · ' + data.label : data.fileName || data.label;
    els.contentFile.title = data.fileName || data.label;
    els.contentHint.textContent = data.hint || '';
    els.contentSlot.classList.remove('is-loading');
    $$('.preset-btn', els.contentPresets).forEach(function (b) { b.classList.toggle('active', b.dataset.key === data.key); b.setAttribute('aria-pressed', b.dataset.key === data.key ? 'true' : 'false'); });
    syncCanvasGeometry();
    syncLiveTrip();
  }

  function setStyle(data) {
    state.style = data;
    els.styleThumb.src = data.src;
    els.styleThumb.alt = '风格图：' + data.label;
    els.styleFile.textContent = data.key ? '示例 · ' + data.label : data.fileName || data.label;
    els.styleFile.title = data.fileName || data.label;
    els.styleHint.textContent = data.hint || '';
    els.styleSlot.classList.remove('is-loading');
    $$('.preset-btn', els.stylePresets).forEach(function (b) { b.classList.toggle('active', b.dataset.key === data.key); b.setAttribute('aria-pressed', b.dataset.key === data.key ? 'true' : 'false'); });
    updateCurrentStyleCard();
    syncLiveTrip();
  }

  async function applyPresetContent(key) {
    const item = ASSETS.contents[key];
    if (!item) return false;
    try {
      const img = await loadImage(item.src);
      setContent({
        key: key, img: img, label: item.label, src: item.src,
        hint: item.hint
      });
      return true;
    } catch (e) {
      toast('示例内容图加载失败，请换一张试试', 'error');
      return false;
    }
  }

  async function applyPresetStyle(key) {
    const item = ASSETS.styles[key];
    if (!item) return false;
    try {
      const img = await loadImage(item.src);
      setStyle({
        key: key, img: img, label: item.label, src: item.src,
        hint: item.artist + '，' + item.year
      });
      return true;
    } catch (e) {
      toast('示例风格图加载失败，请换一张试试', 'error');
      return false;
    }
  }

  function chooseContentPreset(key) {
    if (state.content && state.content.key === key) return;
    applyPresetContent(key).then(function (ok) { if (ok) startStudioRun('preset-content'); });
  }
  function chooseStylePreset(key) {
    if (state.style && state.style.key === key) return;
    applyPresetStyle(key).then(function (ok) { if (ok) startStudioRun('preset-style'); });
  }

  /* ------------------------------------------------------------------ *
   *  上传与拖拽
   * ------------------------------------------------------------------ */
  function handleFile(kind, file) {
    if (!file) return;
    const isImageType = /^image\//i.test(file.type || '');
    const isImageName = /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name || '');
    if (!isImageType && !isImageName) { toast('请选择图片文件（JPG / PNG / WebP 等）', 'error'); return; }
    if (file.size > 30 * 1024 * 1024) { toast('图片超过 30MB，请压缩后再试', 'error'); return; }
    const slot = kind === 'content' ? els.contentSlot : els.styleSlot;
    slot.classList.add('is-loading');
    const reader = new FileReader();
    reader.onerror = function () { slot.classList.remove('is-loading'); toast('读取文件失败，请重试', 'error'); };
    reader.onload = async function () {
      const src = String(reader.result);
      try {
        const img = await decodeFresh(src);
        const w = img.naturalWidth, h = img.naturalHeight;
        const rawName = file.name || '上传图片';
        const nice = rawName.replace(/\.[^.]+$/, '').slice(0, 26) || '上传图片';
        if (kind === 'content') {
          setContent({ key: null, img: img, label: nice, src: src, fileName: rawName, hint: '上传图片 · ' + w + ' × ' + h });
        } else {
          setStyle({ key: null, img: img, label: nice, src: src, fileName: rawName, hint: '上传风格图 · ' + w + ' × ' + h });
        }
        toast(kind === 'content' ? '内容图已更换，开始重绘' : '风格图已更换，开始重绘');
        startStudioRun('upload-' + kind);
      } catch (e) {
        slot.classList.remove('is-loading');
        toast('这张图片无法解码，换一张 JPG / PNG / WebP 试试', 'error');
      }
    };
    reader.readAsDataURL(file);
  }

  function bindSlot(slot, input, kind) {
    slot.addEventListener('click', function (e) {
      if (e.target === input) return;
      input.click();
    });
    input.addEventListener('click', function (e) { e.stopPropagation(); });
    slot.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); }
    });
    input.addEventListener('change', function () {
      const f = input.files && input.files[0];
      input.value = '';
      if (f) handleFile(kind, f);
    });
    ['dragenter', 'dragover'].forEach(function (ev) {
      slot.addEventListener(ev, function (e) {
        e.preventDefault(); e.stopPropagation();
        if (e.dataTransfer) { try { e.dataTransfer.dropEffect = 'copy'; } catch (_) { /* noop */ } }
        slot.classList.add('dragover');
      });
    });
    slot.addEventListener('dragleave', function (e) {
      if (e.relatedTarget && slot.contains(e.relatedTarget)) return;
      slot.classList.remove('dragover');
    });
    slot.addEventListener('drop', function (e) {
      e.preventDefault(); e.stopPropagation();
      slot.classList.remove('dragover');
      const dt = e.dataTransfer;
      const f = dt && dt.files && dt.files[0];
      if (f) handleFile(kind, f); else toast('请拖入一张图片文件', 'error');
    });
  }
  window.addEventListener('dragover', function (e) { e.preventDefault(); });
  window.addEventListener('drop', function (e) { e.preventDefault(); });

  /* ------------------------------------------------------------------ *
   *  预设按钮与风格卡片
   * ------------------------------------------------------------------ */
  function buildPresets() {
    Object.keys(ASSETS.contents).forEach(function (key) {
      const item = ASSETS.contents[key];
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'preset-btn'; b.dataset.key = key;
      b.title = item.label + ' · ' + item.hint;
      b.setAttribute('aria-label', '示例内容图：' + item.label);
      b.setAttribute('aria-pressed', 'false');
      const im = document.createElement('img');
      im.src = item.src; im.alt = ''; im.draggable = false;
      b.appendChild(im);
      b.addEventListener('click', function () { chooseContentPreset(key); });
      els.contentPresets.appendChild(b);
    });
    Object.keys(ASSETS.styles).forEach(function (key) {
      const item = ASSETS.styles[key];
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'preset-btn'; b.dataset.key = key;
      b.title = item.label + ' · ' + item.artist + '，' + item.year;
      b.setAttribute('aria-label', '示例风格图：' + item.label);
      b.setAttribute('aria-pressed', 'false');
      const im = document.createElement('img');
      im.src = item.src; im.alt = ''; im.draggable = false;
      b.appendChild(im);
      b.addEventListener('click', function () { chooseStylePreset(key); });
      els.stylePresets.appendChild(b);
    });
  }

  function renderStyleCards() {
    els.styleGrid.innerHTML = Object.keys(ASSETS.styles).map(function (key) {
      const st = ASSETS.styles[key];
      const ex = STYLE_EXTRA[key] || { plate: 'PLATE', kind: '', swatches: [] };
      return '<article class="style-card reveal" data-style="' + key + '">' +
        '<div class="style-thumb">' +
          '<img src="' + st.src + '" alt="' + esc(st.artist) + '《' + esc(st.label) + '》" loading="lazy" draggable="false">' +
          '<span class="style-badge">当前风格</span>' +
          '<span class="style-year">' + esc(st.year) + '</span>' +
        '</div>' +
        '<div class="style-body">' +
          '<div class="style-meta"><span>' + esc(ex.plate) + '</span><span>' + esc(ex.kind) + '</span></div>' +
          '<div class="style-name"><b>' + esc(st.label) + '</b><small>' + esc(st.artist) + '</small></div>' +
          '<p class="style-note">' + esc(st.note) + '</p>' +
          '<div class="style-tags">' + st.tags.map(function (t) { return '<span>' + esc(t) + '</span>'; }).join('') + '</div>' +
          '<div class="style-foot">' +
            '<div class="style-swatches" aria-hidden="true">' + ex.swatches.map(function (c) { return '<i style="background:' + c + '"></i>'; }).join('') + '</div>' +
            '<button class="style-use" type="button" data-use="' + key + '"><span>用它重绘</span><svg class="ico"><use href="#i-arrow-right"/></svg></button>' +
          '</div>' +
        '</div>' +
      '</article>';
    }).join('');
    els.styleGrid.addEventListener('click', function (e) {
      const btn = e.target.closest('[data-use]');
      if (!btn) return;
      useStyleFromCard(btn.dataset.use);
    });
    updateCurrentStyleCard();
  }

  function updateCurrentStyleCard() {
    const cur = state.style && state.style.key;
    $$('.style-card', els.styleGrid).forEach(function (card) {
      const on = card.dataset.style === cur;
      card.classList.toggle('is-current', on);
      const span = $('.style-use span', card);
      if (span) span.textContent = on ? '正在用它重绘' : '用它重绘';
      const btn = $('.style-use', card);
      if (btn) btn.setAttribute('aria-label', on ? '当前风格：' + (state.style ? state.style.label : '') + '，回到工作台' : '用这幅画的风格重绘当前内容图');
    });
  }

  async function useStyleFromCard(key) {
    const studio = document.getElementById('studio');
    if (state.style && state.style.key === key) {
      studio.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
      if (state.status === 'done') toast('正在用《' + ASSETS.styles[key].label + '》重绘，画布已就绪');
      return;
    }
    const ok = await applyPresetStyle(key);
    if (!ok) return;
    studio.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
    startStudioRun('style-card');
  }

  /* ------------------------------------------------------------------ *
   *  控件
   * ------------------------------------------------------------------ */
  function setupControls() {
    function bindRange(input, out, key, format) {
      const update = function () {
        const min = +input.min, max = +input.max, v = +input.value;
        input.style.setProperty('--fill', (((v - min) / (max - min)) * 100).toFixed(1) + '%');
        out.textContent = format(v);
      };
      input.value = state.options[key];
      input.addEventListener('input', update);
      input.addEventListener('change', function () {
        update();
        state.options[key] = +input.value;
        scheduleRun();
      });
      update();
    }
    bindRange(els.brushRange, els.brushOut, 'brushScale', function (v) { return v.toFixed(2) + '×'; });
    bindRange(els.strengthRange, els.strengthOut, 'strength', function (v) { return Math.round(v * 100) + '%'; });
    bindRange(els.layersRange, els.layersOut, 'layers', function (v) { return Math.round(v) + ' 层'; });
  }

  function scheduleRun() {
    clearTimeout(runTimer);
    runTimer = setTimeout(function () { startStudioRun('params'); }, 260);
  }

  /* ------------------------------------------------------------------ *
   *  舞台 UI
   * ------------------------------------------------------------------ */
  function setStatus(status) {
    state.status = status;
    els.stage.classList.toggle('is-painting', status === 'painting');
    els.stage.classList.toggle('is-done', status === 'done');
    els.stage.classList.toggle('is-error', status === 'error');
  }

  function resetForPainting() {
    cancelAnimationFrame(cmpAnim);
    els.canvasShell.classList.remove('is-done');
    els.canvasShell.classList.add('no-compare');
    els.canvasShell.classList.remove('has-image');
    els.emptyVeil.querySelector('.veil-ink').textContent = '研墨中…';
    els.stateLabel.textContent = '分析内容与风格…';
    els.progressFill.style.width = '0%';
    els.progressPct.textContent = '0%';
    els.progressLabel.textContent = '读图 · 分析结构';
    state.progressPct = 0;
    els.mStruct.textContent = '—'; els.mStructBar.style.width = '0%';
    els.mStyle.textContent = '—'; els.mStyleBar.style.width = '0%';
    els.mStrokes.textContent = '—';
    els.mTime.textContent = '—';
    els.mLayers.textContent = '铺色 · 塑形 · 点睛';
    els.mSize.textContent = '含分析、迁移、落笔';
    els.replayBtn.disabled = true;
    els.downloadBtn.disabled = true;
    els.runBtn.disabled = true;
    els.runBtn.classList.add('is-busy');
    els.runBtnText.textContent = '正在重绘…';
    state.stages = [];
    state.stageCount = -1;
    els.processTrack.innerHTML = '<div class="process-empty">落笔后，这里会出现每一层的切片</div>';
    renderLiveEval('painting');
  }

  function renderProcess(stages, live) {
    if (!stages || !stages.length) {
      els.processTrack.innerHTML = '<div class="process-empty">落笔后，这里会出现每一层的切片</div>';
      return;
    }
    const total = 1 + (+els.layersRange.value);
    els.processTrack.innerHTML = stages.map(function (s, i) {
      return '<button class="stage-chip' + (live && i === stages.length - 1 ? ' is-loading' : '') + '" type="button" data-i="' + i + '" aria-label="回看阶段 ' + (i + 1) + '：' + esc(s.label) + '">' +
        '<span class="sc-thumb"><img src="' + s.src + '" alt="" draggable="false"><i class="sc-zoom"><svg class="ico"><use href="#i-expand"/></svg></i></span>' +
        '<span class="sc-no">阶段 ' + pad2(i + 1) + ' / ' + pad2(Math.max(total, stages.length)) + '</span>' +
        '<b class="sc-label">' + esc(s.label) + '</b>' +
        '<span class="sc-note">' + esc(s.note || '') + '</span>' +
      '</button>';
    }).join('');
  }

  function handleProgress(p) {
    const pct = Math.round((p.progress || 0) * 100);
    if (p.phase === 'analyze') {
      els.progressLabel.textContent = p.message || '分析结构与配色';
    } else if (p.phase === 'base') {
      els.canvasShell.classList.add('has-image');
      els.stateLabel.textContent = '铺好调色底稿 · 准备落笔';
      els.progressLabel.textContent = '色彩底稿完成 · 开始落笔';
    } else if (p.phase === 'pass') {
      els.canvasShell.classList.add('has-image');
      els.stateLabel.textContent = (p.passDone != null ? '正在落笔 · ' : '准备落笔 · ') + p.passLabel;
      els.progressLabel.textContent = p.message || '';
      if (p.stages && p.stages.length !== state.stageCount) {
        state.stageCount = p.stages.length;
        renderProcess(p.stages, true);
      }
    } else if (p.phase === 'metrics') {
      els.progressLabel.textContent = p.message || '对照内容与风格，现算指标';
      els.stateLabel.textContent = '收笔 · 现算内容与风格';
    }
    if (pct !== state.progressPct && pct >= 0 && pct <= 100) {
      state.progressPct = pct;
      els.progressFill.style.width = pct + '%';
      els.progressPct.textContent = pct + '%';
    }
  }

  /* 对比滑块 */
  function setCompare(pct) {
    const v = clamp(pct, 0, 100);
    state.cmp = v;
    els.canvasShell.style.setProperty('--cmp', v.toFixed(2) + '%');
    els.tagContent.style.opacity = v < 13 ? '0' : '1';
  }
  function revealCompare() {
    const shell = els.canvasShell;
    shell.classList.add('is-done');
    shell.tabIndex = 0;
    shell.setAttribute('aria-label', '对比画布：左右拖动中线，或按左右方向键比较内容原图与重绘结果');
    cancelAnimationFrame(cmpAnim);
    if (reduceMotion) { setCompare(46); return; }
    const from = 100, to = 46, dur = 980, t0 = performance.now();
    function step(now) {
      const t = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - t, 3);
      setCompare(from + (to - from) * e);
      if (t < 1) cmpAnim = requestAnimationFrame(step);
    }
    cmpAnim = requestAnimationFrame(step);
  }
  function pctFromEvent(e) {
    const r = els.canvasShell.getBoundingClientRect();
    return clamp(((e.clientX - r.left) / r.width) * 100, 0, 100);
  }
  function bindCompare() {
    els.canvasShell.addEventListener('pointerdown', function (e) {
      if (!els.canvasShell.classList.contains('is-done') || state.status !== 'done') return;
      cancelAnimationFrame(cmpAnim);
      state.dragging = true;
      try { els.canvasShell.setPointerCapture(e.pointerId); } catch (_) { /* noop */ }
      setCompare(pctFromEvent(e));
      e.preventDefault();
    });
    els.canvasShell.addEventListener('pointermove', function (e) {
      if (!state.dragging) return;
      setCompare(pctFromEvent(e));
    });
    ['pointerup', 'pointercancel'].forEach(function (ev) {
      els.canvasShell.addEventListener(ev, function (e) {
        if (!state.dragging) return;
        state.dragging = false;
        try { els.canvasShell.releasePointerCapture(e.pointerId); } catch (_) { /* noop */ }
      });
    });
    els.canvasShell.addEventListener('keydown', function (e) {
      if (!els.canvasShell.classList.contains('is-done') || state.status !== 'done') return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        cancelAnimationFrame(cmpAnim);
        setCompare(state.cmp + (e.key === 'ArrowLeft' ? -4 : 4));
      }
    });
  }

  /* ------------------------------------------------------------------ *
   *  主重绘流程
   * ------------------------------------------------------------------ */
  async function startStudioRun(reason) {
    if (!state.content || !state.style) return;
    clearTimeout(runTimer);
    if (state.abort) state.abort.aborted = true;
    if (state.replayAbort) state.replayAbort.aborted = true;
    state.replayId++;
    const runId = ++state.runId;
    const abort = { aborted: false };
    state.abort = abort;

    resetForPainting();
    setStatus('painting');

    const options = {
      maxSide: MAX_SIDE,
      brushScale: state.options.brushScale,
      strength: state.options.strength,
      layers: state.options.layers,
      seed: state.options.seed,
      frameBudget: reduceMotion ? 2600 : 12,
      pace: reduceMotion ? 0 : 1
    };

    try {
      const res = await window.StyleEngine.run({
        content: state.content.img,
        style: state.style.img,
        canvas: els.paintCanvas,
        options: options,
        signal: abort,
        onProgress: function (p) { if (runId === state.runId) handleProgress(p); }
      });
      if (runId !== state.runId) return;

      state.result = res;
      state.ops = res.ops;
      state.stages = res.stages;

      els.canvasShell.classList.add('has-image');
      els.canvasShell.classList.remove('no-compare');
      setStatus('done');

      els.runBtn.disabled = false;
      els.runBtn.classList.remove('is-busy');
      els.runBtnText.textContent = '开始重绘';
      els.replayBtn.disabled = false;
      els.downloadBtn.disabled = false;

      const m = res.metrics;
      els.mStruct.textContent = m.contentMsssim.toFixed(2);
      els.mStructBar.style.width = Math.round(clamp(m.contentMsssim, 0, 1) * 100) + '%';
      els.mStyle.textContent = Math.round(clamp(m.styleFit, 0, 1) * 100) + '%';
      els.mStyleBar.style.width = Math.round(clamp(m.styleFit, 0, 1) * 100) + '%';
      els.mStrokes.innerHTML = fmt(m.strokes) + '<small>笔</small>';
      els.mLayers.textContent = res.layerInfo.map(function (l) { return l.label.slice(-2); }).join(' · ');
      els.mTime.innerHTML = (m.elapsedMs / 1000).toFixed(1) + '<small>秒</small>';
      els.mSize.textContent = res.W + ' × ' + res.H + ' px · 含分析、迁移、落笔';

      els.progressFill.style.width = '100%';
      els.progressPct.textContent = '100%';
      state.progressPct = 100;
      els.progressLabel.textContent = '已完成 · 共 ' + fmt(m.strokes) + ' 笔 · ' + res.layerInfo.length + ' 层';
      els.stageMeta.textContent = 'CANVAS 01 · ' + res.W + ' × ' + res.H;
      els.stateLabel.textContent = '已完成 · 拖动中线对比原图';
      els.canvasShell.classList.remove('no-compare');
      renderProcess(res.stages, false);
      revealCompare();
      syncLiveTrip();
      renderLiveEval('done');
      // 画完后把当前状态记在按钮标题里，方便键盘用户
      els.downloadBtn.title = '下载当前画布（' + res.W + ' × ' + res.H + ' PNG）';
    } catch (err) {
      if (runId !== state.runId || (err && err.name === 'AbortError')) return;
      if (window.console && console.error) console.error('[StyleEngine]', err);
      setStatus('error');
      els.runBtn.disabled = false;
      els.runBtn.classList.remove('is-busy');
      els.runBtnText.textContent = '重新试试';
      els.progressLabel.textContent = '这一张没画成，点「重新试试」再画一次';
      els.stateLabel.textContent = '绘制中断';
      els.progressPct.textContent = '—';
      renderLiveEval('error');
      toast('重绘时出了点问题，请再试一次', 'error');
    }
  }

  /* 重播笔触 */
  async function replayStrokes() {
    if (!state.result || !state.ops || state.status === 'painting') return;
    clearTimeout(runTimer);
    if (state.abort) state.abort.aborted = true;
    if (state.replayAbort) state.replayAbort.aborted = true;
    cancelAnimationFrame(cmpAnim);
    const rid = ++state.replayId;
    const abort = { aborted: false };
    state.replayAbort = abort;

    els.canvasShell.classList.remove('is-done');
    els.canvasShell.classList.add('no-compare');
    setStatus('painting');
    els.replayBtn.disabled = true;
    els.downloadBtn.disabled = true;
    els.runBtn.disabled = true;
    els.runBtn.classList.add('is-busy');
    els.runBtnText.textContent = '正在重播…';
    els.stateLabel.textContent = '重播笔触中';
    els.progressFill.style.width = '0%';
    els.progressPct.textContent = '0%';
    state.progressPct = 0;
    els.progressLabel.textContent = '从底稿开始重播每一笔';

    const ctx = els.paintCanvas.getContext('2d');
    ctx.drawImage(state.result.baseCanvas, 0, 0);
    try {
      await window.StyleEngine.drawOps(ctx, state.ops, {
        signal: abort,
        frameBudget: reduceMotion ? 2600 : 12,
        durationMs: reduceMotion ? 0 : clamp(state.ops.length / 2.75, 1100, 3200),
        onProgress: function (done, total) {
          if (rid !== state.replayId) return;
          const pct = Math.round((done / total) * 100);
          if (pct !== state.progressPct) {
            state.progressPct = pct;
            els.progressFill.style.width = pct + '%';
            els.progressPct.textContent = pct + '%';
          }
          els.progressLabel.textContent = '重播笔触 · ' + fmt(done) + ' / ' + fmt(total) + ' 笔';
        }
      });
      if (rid !== state.replayId) return;
      finishReplay();
    } catch (err) {
      if (rid !== state.replayId || (err && err.name === 'AbortError')) return;
      finishReplay();
    }
  }

  function finishReplay() {
    setStatus('done');
    els.runBtn.disabled = false;
    els.runBtn.classList.remove('is-busy');
    els.runBtnText.textContent = '开始重绘';
    els.replayBtn.disabled = false;
    els.downloadBtn.disabled = false;
    els.progressFill.style.width = '100%';
    els.progressPct.textContent = '100%';
    state.progressPct = 100;
    const m = state.result.metrics;
    els.progressLabel.textContent = '已完成 · 共 ' + fmt(m.strokes) + ' 笔 · ' + state.result.layerInfo.length + ' 层';
    els.stateLabel.textContent = '已完成 · 拖动中线对比原图';
    els.canvasShell.classList.remove('no-compare');
    revealCompare();
  }

  /* 下载 */
  function downloadResult() {
    if (!state.result) return;
    const c = document.createElement('canvas');
    c.width = els.paintCanvas.width; c.height = els.paintCanvas.height;
    c.getContext('2d').drawImage(els.paintCanvas, 0, 0);
    const name = '重绘_' + (state.content.key ? state.content.label : state.content.label.slice(0, 16)) + '_x_' + state.style.label.slice(0, 16) + '.png';
    c.toBlob(function (blob) {
      if (!blob) { toast('导出失败，请再试一次', 'error'); return; }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
      toast('已导出 PNG · ' + c.width + ' × ' + c.height);
    }, 'image/png');
  }

  /* ------------------------------------------------------------------ *
   *  示例切换
   * ------------------------------------------------------------------ */
  async function shufflePair() {
    const cks = Object.keys(ASSETS.contents), sks = Object.keys(ASSETS.styles);
    if (!cks.length || !sks.length) return;
    let ck, sk, guard = 0;
    do { ck = cks[Math.floor(Math.random() * cks.length)]; } while (cks.length > 1 && state.content && ck === state.content.key && ++guard < 20);
    guard = 0;
    do { sk = sks[Math.floor(Math.random() * sks.length)]; } while (sks.length > 1 && state.style && sk === state.style.key && ++guard < 20);
    const okC = await applyPresetContent(ck);
    const okS = await applyPresetStyle(sk);
    if (!okC || !okS) return;
    toast('换一套示例：' + state.content.label + ' × ' + state.style.label);
    startStudioRun('shuffle');
  }
  function reseed() {
    state.options.seed = (Math.floor(Math.random() * 0x7fffffff) + 1) >>> 0;
    toast('换了一种下笔顺序');
    startStudioRun('reseed');
  }

  /* ------------------------------------------------------------------ *
   *  阶段回看
   * ------------------------------------------------------------------ */
  function lbSource() {
    return state.lbCtx || {
      stages: state.stages,
      contentLabel: state.content ? state.content.label : '',
      styleLabel: state.style ? state.style.label : ''
    };
  }
  function openLightbox(i, ctx) {
    state.lbCtx = ctx || null;
    const stages = lbSource().stages;
    if (!stages || !stages[i]) return;
    state.lbIndex = clamp(i, 0, stages.length - 1);
    updateLightbox();
    if (typeof els.lightbox.showModal === 'function') {
      if (!els.lightbox.open) els.lightbox.showModal();
    } else {
      els.lightbox.setAttribute('open', '');
    }
  }
  function updateLightbox() {
    const src = lbSource(), stages = src.stages, i = state.lbIndex, s = stages[i];
    if (!s) return;
    els.lbImg.src = s.src;
    els.lbImg.alt = s.label + '：' + src.contentLabel + ' × ' + src.styleLabel;
    els.lbTitle.textContent = s.label;
    els.lbNote.textContent = (s.note || '') + ' · ' + src.contentLabel + ' × ' + src.styleLabel;
    els.lbStep.textContent = '阶段 ' + pad2(i + 1) + ' / ' + pad2(stages.length);
    els.lbPrev.disabled = stages.length < 2;
    els.lbNext.disabled = stages.length < 2;
  }
  function stepLightbox(delta) {
    const n = lbSource().stages.length;
    if (n < 2) return;
    state.lbIndex = (state.lbIndex + delta + n) % n;
    updateLightbox();
  }
  function bindLightbox() {
    els.lbClose.addEventListener('click', function () { if (els.lightbox.close) els.lightbox.close(); else els.lightbox.removeAttribute('open'); });
    els.lbPrev.addEventListener('click', function () { stepLightbox(-1); });
    els.lbNext.addEventListener('click', function () { stepLightbox(1); });
    els.lightbox.addEventListener('click', function (e) { if (e.target === els.lightbox) { if (els.lightbox.close) els.lightbox.close(); else els.lightbox.removeAttribute('open'); } });
    els.lightbox.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowLeft') { e.preventDefault(); stepLightbox(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); stepLightbox(1); }
    });
    els.processTrack.addEventListener('click', function (e) {
      const chip = e.target.closest('.stage-chip');
      if (!chip || chip.classList.contains('is-loading')) return;
      openLightbox(+chip.dataset.i);
    });
  }

  /* ------------------------------------------------------------------ *
   *  提示
   * ------------------------------------------------------------------ */
  function toast(msg, type) {
    els.toast.textContent = msg;
    els.toast.classList.toggle('is-error', type === 'error');
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.classList.remove('show'); }, 2800);
  }

  /* ------------------------------------------------------------------ *
   *  滚动动画 / 导航高亮
   * ------------------------------------------------------------------ */
  let revealObserver = null;
  function setupReveal() {
    const items = $$('.reveal');
    if (!('IntersectionObserver' in window) || reduceMotion) {
      items.forEach(function (el) { el.classList.add('in'); });
      return;
    }
    revealObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) {
          const el = en.target;
          el.classList.add('in');
          revealObserver.unobserve(el);
          setTimeout(function () { el.style.transitionDelay = ''; }, 1300);
        }
      });
    }, { threshold: 0.1, rootMargin: '0px 0px -5% 0px' });
    items.forEach(function (el, i) {
      el.style.transitionDelay = Math.min(i, 6) * 55 + 'ms';
      revealObserver.observe(el);
    });
    // 安全兜底：极端情况下也让内容可见
    setTimeout(function () { items.forEach(function (el) { el.classList.add('in'); }); }, 2600);
  }
  function setupNav() {
    if (!('IntersectionObserver' in window)) return;
    const links = $$('.nav a');
    const ids = ['studio', 'blend', 'eval', 'how', 'styles'];
    const io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) {
          links.forEach(function (a) { a.classList.toggle('is-active', a.getAttribute('href') === '#' + en.target.id); });
        }
      });
    }, { rootMargin: '-42% 0px -52% 0px', threshold: 0 });
    ids.forEach(function (id) { const s = document.getElementById(id); if (s) io.observe(s); });
  }

  /* ------------------------------------------------------------------ *
   *  Hero 示例 & 原理演示
   * ------------------------------------------------------------------ */
  let heroPromise = null;
  function runHero() {
    heroPromise = (async function () {
      const heroCanvas = els.heroCanvas;
      const statusEl = els.heroStatus;
      const label = statusEl.querySelector('b');
      function setHero(txt, cls) {
        label.textContent = txt;
        statusEl.classList.remove('is-done', 'is-error');
        if (cls) statusEl.classList.add(cls);
      }
      setHero('研墨中');
      try {
        const imgs = await Promise.all([loadImage(ASSETS.contents.town.src), loadImage(ASSETS.styles.starry.src)]);
        let lastPct = -1;
        const res = await window.StyleEngine.run({
          content: imgs[0], style: imgs[1], canvas: heroCanvas,
          options: { maxSide: 800, brushScale: 0.92, strength: 0.9, layers: 3, seed: 7, frameBudget: reduceMotion ? 2600 : 10, pace: reduceMotion ? 0 : 1.15 },
          onProgress: function (p) {
            if (p.phase === 'pass') {
              const pct = Math.round((p.progress || 0) * 100);
              if (pct !== lastPct) { lastPct = pct; setHero('落笔中 ' + pct + '%'); }
            } else if (p.phase === 'analyze' && lastPct < 0) {
              setHero('研墨中');
            }
          }
        });
        setHero('已完成 · ' + fmt(res.metrics.strokes) + ' 笔', 'is-done');
        heroCanvas.setAttribute('aria-label', '河畔小城以梵高《星夜》的配色与笔触算法重绘的结果，共 ' + fmt(res.metrics.strokes) + ' 笔');
      } catch (e) {
        setHero('示例暂不可用', 'is-error');
      }
    })();
    return heroPromise;
  }

  function runHowDemo() {
    if (state.howStarted) return;
    state.howStarted = true;
    (async function () {
      try {
        const imgs = await Promise.all([loadImage(ASSETS.contents.town.src), loadImage(ASSETS.styles.wave.src)]);
        const res = await window.StyleEngine.run({
          content: imgs[0], style: imgs[1], canvas: document.createElement('canvas'),
          options: { maxSide: 520, brushScale: 1.0, strength: 0.9, layers: 3, seed: 21, frameBudget: reduceMotion ? 2200 : 45, pace: reduceMotion ? 0 : 3.4, diagnostics: true },
          onProgress: function () {}
        });
        if (res.diagnostics && res.diagnostics.fieldDataURL) els.demoField.src = res.diagnostics.fieldDataURL;
        els.demoStyleImg.src = imgs[1].src;
        els.demoPalette.innerHTML = res.palette.map(function (c) { return '<i style="background:' + c.hex + '" title="' + c.hex + '"></i>'; }).join('');
        const st = res.stages;
        if (st[2]) els.demoPaint.src = st[2].src; else if (st[1]) els.demoPaint.src = st[1].src;
        if (st.length) els.demoFinal.src = st[st.length - 1].src;
      } catch (e) {
        if (window.console && console.warn) console.warn('[demo]', e);
      }
    })();
  }

  /* ------------------------------------------------------------------ *
   *  02 混合风格迁移：一张内容图 × 两幅风格图 × 一个比例
   * ------------------------------------------------------------------ */
  const bstate = {
    content: null, styleA: null, styleB: null,
    mix: 0.5, strength: 0.88, layers: 3, seed: 2026024,
    status: 'idle', runId: 0, abort: null, result: null, ops: null,
    stages: [], stageCount: -1, progressPct: -1, cmp: 46, dragging: false,
    replayId: 0, replayAbort: null
  };
  const bel = {};
  let bRunTimer = 0;
  let bCmpAnim = 0;

  function bSetStatus(status) {
    bstate.status = status;
    bel.stage.classList.toggle('is-painting', status === 'painting');
    bel.stage.classList.toggle('is-done', status === 'done');
    bel.stage.classList.toggle('is-error', status === 'error');
  }

  function bSyncGeometry() {
    if (!bstate.content || !bstate.content.img) return;
    const d = targetDims(bstate.content.img);
    bel.shell.style.aspectRatio = d.W + ' / ' + d.H;
    bel.stageMeta.textContent = 'CANVAS 02 · ' + d.W + ' × ' + d.H;
    bel.contentCanvas.width = d.W;
    bel.contentCanvas.height = d.H;
    const cx = bel.contentCanvas.getContext('2d');
    cx.imageSmoothingEnabled = true;
    cx.imageSmoothingQuality = 'high';
    cx.drawImage(bstate.content.img, 0, 0, d.W, d.H);
    bel.emptyVeil.style.backgroundImage = 'linear-gradient(rgba(9,31,27,.58),rgba(9,31,27,.58)), url("' + bstate.content.src + '")';
  }

  function bSetContent(data) {
    bstate.content = data;
    bel.contentThumb.src = data.src;
    bel.contentThumb.alt = '内容图：' + data.label;
    bel.contentFile.textContent = data.key ? '示例 · ' + data.label : data.fileName || data.label;
    bel.contentFile.title = data.fileName || data.label;
    bel.contentHint.textContent = data.hint || '';
    bel.contentSlot.classList.remove('is-loading');
    $$('.preset-btn', bel.contentPresets).forEach(function (b) {
      b.classList.toggle('active', b.dataset.key === data.key);
      b.setAttribute('aria-pressed', b.dataset.key === data.key ? 'true' : 'false');
    });
    bSyncGeometry();
  }

  function bSetStyle(which, data) {
    const box = bel.style[which];
    bstate[which === 'A' ? 'styleA' : 'styleB'] = data;
    box.thumb.src = data.src;
    box.thumb.alt = '风格图 ' + which + '：' + data.label;
    box.file.textContent = data.key ? '示例 · ' + data.label : data.fileName || data.label;
    box.file.title = data.fileName || data.label;
    box.hint.textContent = data.hint || '';
    box.slot.classList.remove('is-loading');
    $$('.preset-btn', box.presets).forEach(function (b) {
      b.classList.toggle('active', b.dataset.key === data.key);
      b.setAttribute('aria-pressed', b.dataset.key === data.key ? 'true' : 'false');
    });
  }

  async function bApplyPresetContent(key) {
    const item = ASSETS.contents[key];
    if (!item) return false;
    try {
      const img = await loadImage(item.src);
      bSetContent({ key: key, img: img, label: item.label, src: item.src, hint: item.hint });
      return true;
    } catch (e) {
      toast('示例内容图加载失败，请换一张试试', 'error');
      return false;
    }
  }

  async function bApplyPresetStyle(which, key) {
    const item = ASSETS.styles[key];
    if (!item) return false;
    try {
      const img = await loadImage(item.src);
      bSetStyle(which, { key: key, img: img, label: item.label, src: item.src, hint: item.artist + '，' + item.year });
      return true;
    } catch (e) {
      toast('示例风格图加载失败，请换一张试试', 'error');
      return false;
    }
  }

  function bChooseContentPreset(key) {
    if (bstate.content && bstate.content.key === key) return;
    bApplyPresetContent(key).then(function (ok) { if (ok) bStartRun('preset-content'); });
  }
  function bChooseStylePreset(which, key) {
    const cur = which === 'A' ? bstate.styleA : bstate.styleB;
    if (cur && cur.key === key) return;
    bApplyPresetStyle(which, key).then(function (ok) { if (ok) bStartRun('preset-style-' + which); });
  }

  function bBuildPresets() {
    Object.keys(ASSETS.contents).forEach(function (key) {
      const item = ASSETS.contents[key];
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'preset-btn'; b.dataset.key = key;
      b.title = item.label + ' · ' + item.hint;
      b.setAttribute('aria-label', '混合重绘内容图示例：' + item.label);
      b.setAttribute('aria-pressed', 'false');
      const im = document.createElement('img');
      im.src = item.src; im.alt = ''; im.draggable = false;
      b.appendChild(im);
      b.addEventListener('click', function () { bChooseContentPreset(key); });
      bel.contentPresets.appendChild(b);
    });
    ['A', 'B'].forEach(function (which) {
      Object.keys(ASSETS.styles).forEach(function (key) {
        const item = ASSETS.styles[key];
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'preset-btn'; b.dataset.key = key;
        b.title = '风格 ' + which + '：' + item.label + ' · ' + item.artist + '，' + item.year;
        b.setAttribute('aria-label', '风格 ' + which + ' 示例：' + item.label);
        b.setAttribute('aria-pressed', 'false');
        const im = document.createElement('img');
        im.src = item.src; im.alt = ''; im.draggable = false;
        b.appendChild(im);
        b.addEventListener('click', function () { bChooseStylePreset(which, key); });
        bel.style[which].presets.appendChild(b);
      });
    });
  }

  function bHandleFile(which, file) {
    if (!file) return;
    const isImageType = /^image\//i.test(file.type || '');
    const isImageName = /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name || '');
    if (!isImageType && !isImageName) { toast('请选择图片文件（JPG / PNG / WebP 等）', 'error'); return; }
    if (file.size > 30 * 1024 * 1024) { toast('图片超过 30MB，请压缩后再试', 'error'); return; }
    const slot = which === 'content' ? bel.contentSlot : bel.style[which].slot;
    slot.classList.add('is-loading');
    const reader = new FileReader();
    reader.onerror = function () { slot.classList.remove('is-loading'); toast('读取文件失败，请重试', 'error'); };
    reader.onload = async function () {
      const src = String(reader.result);
      try {
        const img = await decodeFresh(src);
        const w = img.naturalWidth, h = img.naturalHeight;
        const rawName = file.name || '上传图片';
        const nice = rawName.replace(/\.[^.]+$/, '').slice(0, 26) || '上传图片';
        if (which === 'content') {
          bSetContent({ key: null, img: img, label: nice, src: src, fileName: rawName, hint: '上传图片 · ' + w + ' × ' + h });
          toast('混合重绘的内容图已更换，开始重画');
        } else {
          bSetStyle(which, { key: null, img: img, label: nice, src: src, fileName: rawName, hint: '上传风格图 · ' + w + ' × ' + h });
          toast('风格图 ' + which + ' 已更换，按当前比例重画');
        }
        bStartRun('upload-' + which);
      } catch (e) {
        slot.classList.remove('is-loading');
        toast('这张图片无法解码，换一张 JPG / PNG / WebP 试试', 'error');
      }
    };
    reader.readAsDataURL(file);
  }

  function bBindSlot(slot, input, which) {
    slot.addEventListener('click', function (e) {
      if (e.target === input) return;
      input.click();
    });
    input.addEventListener('click', function (e) { e.stopPropagation(); });
    slot.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); }
    });
    input.addEventListener('change', function () {
      const f = input.files && input.files[0];
      input.value = '';
      if (f) bHandleFile(which, f);
    });
    ['dragenter', 'dragover'].forEach(function (ev) {
      slot.addEventListener(ev, function (e) {
        e.preventDefault(); e.stopPropagation();
        if (e.dataTransfer) { try { e.dataTransfer.dropEffect = 'copy'; } catch (_) { /* noop */ } }
        slot.classList.add('dragover');
      });
    });
    slot.addEventListener('dragleave', function (e) {
      if (e.relatedTarget && slot.contains(e.relatedTarget)) return;
      slot.classList.remove('dragover');
    });
    slot.addEventListener('drop', function (e) {
      e.preventDefault(); e.stopPropagation();
      slot.classList.remove('dragover');
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) bHandleFile(which, f); else toast('请拖入一张图片文件', 'error');
    });
  }

  function bUpdateMixUI() {
    const pctA = Math.round((1 - bstate.mix) * 100), pctB = 100 - pctA;
    bel.mixOut.innerHTML = '<span class="mx-a">A ' + pctA + '%</span><span class="mx-sep">·</span><span class="mx-b">B ' + pctB + '%</span>';
    bel.mixRange.setAttribute('aria-valuetext', '风格 A ' + pctA + '%，风格 B ' + pctB + '%');
    bel.chips.forEach(function (c) {
      const on = Math.abs(+c.dataset.mix - bstate.mix) < 0.001;
      c.classList.toggle('is-active', on);
      c.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function bScheduleRun() {
    clearTimeout(bRunTimer);
    bRunTimer = setTimeout(function () { bStartRun('params'); }, 240);
  }

  function bSetupControls() {
    function bindRange(input, out, key, format) {
      const update = function () {
        const min = +input.min, max = +input.max, v = +input.value;
        input.style.setProperty('--fill', (((v - min) / (max - min)) * 100).toFixed(1) + '%');
        out.textContent = format(v);
      };
      input.value = bstate[key];
      input.addEventListener('input', update);
      input.addEventListener('change', function () {
        update();
        bstate[key] = +input.value;
        bScheduleRun();
      });
      update();
    }
    bel.mixRange.addEventListener('input', function () {
      bstate.mix = clamp(+bel.mixRange.value, 0, 1);
      bUpdateMixUI();
    });
    bel.mixRange.addEventListener('change', function () {
      bstate.mix = clamp(+bel.mixRange.value, 0, 1);
      bUpdateMixUI();
      bScheduleRun();
    });
    bel.chips.forEach(function (c) {
      c.addEventListener('click', function () {
        bstate.mix = clamp(+c.dataset.mix, 0, 1);
        bel.mixRange.value = String(bstate.mix);
        bUpdateMixUI();
        bStartRun('ratio');
      });
    });
    bindRange(bel.strengthRange, bel.strengthOut, 'strength', function (v) { return Math.round(v * 100) + '%'; });
    bindRange(bel.layersRange, bel.layersOut, 'layers', function (v) { return Math.round(v) + ' 层'; });
  }

  function bRenderProcess(stages, live) {
    if (!stages || !stages.length) {
      bel.processTrack.innerHTML = '<div class="process-empty">落笔后，这里会出现每一层的切片</div>';
      return;
    }
    const total = 1 + bstate.layers;
    bel.processTrack.innerHTML = stages.map(function (s, i) {
      return '<button class="stage-chip' + (live && i === stages.length - 1 ? ' is-loading' : '') + '" type="button" data-i="' + i + '" aria-label="回看阶段 ' + (i + 1) + '：' + esc(s.label) + '">' +
        '<span class="sc-thumb"><img src="' + s.src + '" alt="" draggable="false"><i class="sc-zoom"><svg class="ico"><use href="#i-expand"/></svg></i></span>' +
        '<span class="sc-no">阶段 ' + pad2(i + 1) + ' / ' + pad2(Math.max(total, stages.length)) + '</span>' +
        '<b class="sc-label">' + esc(s.label) + '</b>' +
        '<span class="sc-note">' + esc(s.note || '') + '</span>' +
      '</button>';
    }).join('');
  }

  function bHandleProgress(p) {
    const pct = Math.round((p.progress || 0) * 100);
    if (p.phase === 'analyze') {
      bel.progressLabel.textContent = p.message || '分析内容与两幅风格';
    } else if (p.phase === 'base') {
      bel.shell.classList.add('has-image');
      bel.stateLabel.textContent = '铺好混合底稿 · 准备落笔';
      bel.progressLabel.textContent = '混合色彩底稿完成 · 开始落笔';
    } else if (p.phase === 'pass') {
      bel.shell.classList.add('has-image');
      bel.stateLabel.textContent = (p.passDone != null ? '正在落笔 · ' : '准备落笔 · ') + p.passLabel;
      bel.progressLabel.textContent = p.message || '';
      if (p.stages && p.stages.length !== bstate.stageCount) {
        bstate.stageCount = p.stages.length;
        bRenderProcess(p.stages, true);
      }
    } else if (p.phase === 'metrics') {
      bel.progressLabel.textContent = p.message || '对照内容与两幅风格，现算指标';
      bel.stateLabel.textContent = '收笔 · 现算内容与混合风格';
    }
    if (pct !== bstate.progressPct && pct >= 0 && pct <= 100) {
      bstate.progressPct = pct;
      bel.progressFill.style.width = pct + '%';
      bel.progressPct.textContent = pct + '%';
    }
  }

  function bResetForPainting() {
    cancelAnimationFrame(bCmpAnim);
    bel.shell.classList.remove('is-done');
    bel.shell.classList.add('no-compare');
    bel.shell.classList.remove('has-image');
    bel.emptyVeil.querySelector('.veil-ink').textContent = '研墨中…';
    bel.stateLabel.textContent = '分析内容与两幅风格…';
    bel.progressFill.style.width = '0%';
    bel.progressPct.textContent = '0%';
    bel.progressLabel.textContent = '读图 · 分析两幅风格';
    bstate.progressPct = 0;
    bel.mStruct.textContent = '—'; bel.mStructBar.style.width = '0%';
    bel.mStyle.textContent = '—'; bel.mStyleBar.style.width = '0%';
    bel.mStyleNote.textContent = '分别对 A、B 算风格接近度，再按混合比例加权。';
    bel.mStrokes.textContent = '—';
    bel.mTime.textContent = '—';
    bel.mLayers.textContent = '铺色 · 塑形 · 点睛';
    bel.mSize.textContent = '含两幅风格的分析与混合';
    bel.replayBtn.disabled = true;
    bel.downloadBtn.disabled = true;
    bel.runBtn.disabled = true;
    bel.runBtn.classList.add('is-busy');
    bel.runBtnText.textContent = '正在混合重绘…';
    bstate.stages = [];
    bstate.stageCount = -1;
    bel.processTrack.innerHTML = '<div class="process-empty">落笔后，这里会出现每一层的切片</div>';
  }

  function bSetCompare(pct) {
    const v = clamp(pct, 0, 100);
    bstate.cmp = v;
    bel.shell.style.setProperty('--cmp', v.toFixed(2) + '%');
    bel.tagContent.style.opacity = v < 13 ? '0' : '1';
  }
  function bRevealCompare() {
    bel.shell.classList.add('is-done');
    bel.shell.tabIndex = 0;
    bel.shell.setAttribute('aria-label', '混合重绘对比画布：左右拖动中线，或按左右方向键比较内容原图与混合重绘结果');
    cancelAnimationFrame(bCmpAnim);
    if (reduceMotion) { bSetCompare(46); return; }
    const from = 100, to = 46, dur = 980, t0 = performance.now();
    function step(now) {
      const t = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - t, 3);
      bSetCompare(from + (to - from) * e);
      if (t < 1) bCmpAnim = requestAnimationFrame(step);
    }
    bCmpAnim = requestAnimationFrame(step);
  }
  function bPctFromEvent(e) {
    const r = bel.shell.getBoundingClientRect();
    return clamp(((e.clientX - r.left) / r.width) * 100, 0, 100);
  }
  function bBindCompare() {
    bel.shell.addEventListener('pointerdown', function (e) {
      if (!bel.shell.classList.contains('is-done') || bstate.status !== 'done') return;
      cancelAnimationFrame(bCmpAnim);
      bstate.dragging = true;
      try { bel.shell.setPointerCapture(e.pointerId); } catch (_) { /* noop */ }
      bSetCompare(bPctFromEvent(e));
      e.preventDefault();
    });
    bel.shell.addEventListener('pointermove', function (e) {
      if (!bstate.dragging) return;
      bSetCompare(bPctFromEvent(e));
    });
    ['pointerup', 'pointercancel'].forEach(function (ev) {
      bel.shell.addEventListener(ev, function (e) {
        if (!bstate.dragging) return;
        bstate.dragging = false;
        try { bel.shell.releasePointerCapture(e.pointerId); } catch (_) { /* noop */ }
      });
    });
    bel.shell.addEventListener('keydown', function (e) {
      if (!bel.shell.classList.contains('is-done') || bstate.status !== 'done') return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        cancelAnimationFrame(bCmpAnim);
        bSetCompare(bstate.cmp + (e.key === 'ArrowLeft' ? -4 : 4));
      }
    });
  }

  async function bStartRun(reason) {
    if (!bstate.content || !bstate.styleA || !bstate.styleB) return;
    clearTimeout(bRunTimer);
    if (bstate.abort) bstate.abort.aborted = true;
    if (bstate.replayAbort) bstate.replayAbort.aborted = true;
    bstate.replayId++;
    const runId = ++bstate.runId;
    const abort = { aborted: false };
    bstate.abort = abort;

    bResetForPainting();
    bSetStatus('painting');

    const options = {
      maxSide: MAX_SIDE,
      brushScale: 1,
      strength: bstate.strength,
      layers: bstate.layers,
      seed: bstate.seed,
      frameBudget: reduceMotion ? 2600 : 12,
      pace: reduceMotion ? 0 : 1
    };

    try {
      const res = await window.StyleEngine.run({
        content: bstate.content.img,
        style: bstate.styleA.img,
        styleB: bstate.styleB.img,
        styleMix: bstate.mix,
        canvas: bel.paintCanvas,
        options: options,
        signal: abort,
        onProgress: function (p) { if (runId === bstate.runId) bHandleProgress(p); }
      });
      if (runId !== bstate.runId) return;

      bstate.result = res;
      bstate.ops = res.ops;
      bstate.stages = res.stages;

      bel.shell.classList.add('has-image');
      bel.shell.classList.remove('no-compare');
      bSetStatus('done');

      bel.runBtn.disabled = false;
      bel.runBtn.classList.remove('is-busy');
      bel.runBtnText.textContent = '按比例重绘';
      bel.replayBtn.disabled = false;
      bel.downloadBtn.disabled = false;

      const m = res.metrics;
      const pctA = Math.round((1 - bstate.mix) * 100), pctB = 100 - pctA;
      bel.mStruct.textContent = m.contentMsssim.toFixed(2);
      bel.mStructBar.style.width = Math.round(clamp(m.contentMsssim, 0, 1) * 100) + '%';
      bel.mStyle.textContent = Math.round(clamp(m.styleFit, 0, 1) * 100) + '%';
      bel.mStyleBar.style.width = Math.round(clamp(m.styleFit, 0, 1) * 100) + '%';
      bel.mStyleNote.textContent = 'A 接近 ' + Math.round(clamp(m.styleFitA, 0, 1) * 100) + '% · B 接近 ' + Math.round(clamp(m.styleFitB, 0, 1) * 100) + '%（按 ' + pctA + ' : ' + pctB + ' 加权）';
      bel.mStrokes.innerHTML = fmt(m.strokes) + '<small>笔</small>';
      bel.mLayers.textContent = res.layerInfo.map(function (l) { return l.label.slice(-2); }).join(' · ');
      bel.mTime.innerHTML = (m.elapsedMs / 1000).toFixed(1) + '<small>秒</small>';
      bel.mSize.textContent = res.W + ' × ' + res.H + ' px · ' + res.layerInfo.length + ' 层';

      bel.progressFill.style.width = '100%';
      bel.progressPct.textContent = '100%';
      bstate.progressPct = 100;
      bel.progressLabel.textContent = '已完成 · 比例 A ' + pctA + ' : B ' + pctB + ' · 共 ' + fmt(m.strokes) + ' 笔';
      bel.stageMeta.textContent = 'CANVAS 02 · ' + res.W + ' × ' + res.H;
      bel.stateLabel.textContent = '已完成 · 拖动中线对比原图';
      bel.shell.classList.remove('no-compare');
      bRenderProcess(res.stages, false);
      bRevealCompare();
      bel.downloadBtn.title = '下载当前混合画布（' + res.W + ' × ' + res.H + ' PNG）';
    } catch (err) {
      if (runId !== bstate.runId || (err && err.name === 'AbortError')) return;
      if (window.console && console.error) console.error('[StyleEngine·blend]', err);
      bSetStatus('error');
      bel.runBtn.disabled = false;
      bel.runBtn.classList.remove('is-busy');
      bel.runBtnText.textContent = '重新试试';
      bel.progressLabel.textContent = '这一张没画成，点「重新试试」再画一次';
      bel.stateLabel.textContent = '绘制中断';
      bel.progressPct.textContent = '—';
      toast('混合重绘时出了点问题，请再试一次', 'error');
    }
  }

  async function bReplay() {
    if (!bstate.result || !bstate.ops || bstate.status === 'painting') return;
    clearTimeout(bRunTimer);
    if (bstate.abort) bstate.abort.aborted = true;
    if (bstate.replayAbort) bstate.replayAbort.aborted = true;
    cancelAnimationFrame(bCmpAnim);
    const rid = ++bstate.replayId;
    const abort = { aborted: false };
    bstate.replayAbort = abort;

    bel.shell.classList.remove('is-done');
    bel.shell.classList.add('no-compare');
    bSetStatus('painting');
    bel.replayBtn.disabled = true;
    bel.downloadBtn.disabled = true;
    bel.runBtn.disabled = true;
    bel.runBtn.classList.add('is-busy');
    bel.runBtnText.textContent = '正在重播…';
    bel.stateLabel.textContent = '重播笔触中';
    bel.progressFill.style.width = '0%';
    bel.progressPct.textContent = '0%';
    bstate.progressPct = 0;
    bel.progressLabel.textContent = '从混合底稿开始重播每一笔';

    const ctx = bel.paintCanvas.getContext('2d');
    ctx.drawImage(bstate.result.baseCanvas, 0, 0);
    try {
      await window.StyleEngine.drawOps(ctx, bstate.ops, {
        signal: abort,
        frameBudget: reduceMotion ? 2600 : 12,
        durationMs: reduceMotion ? 0 : clamp(bstate.ops.length / 2.75, 1100, 3200),
        onProgress: function (done, total) {
          if (rid !== bstate.replayId) return;
          const pct = Math.round((done / total) * 100);
          if (pct !== bstate.progressPct) {
            bstate.progressPct = pct;
            bel.progressFill.style.width = pct + '%';
            bel.progressPct.textContent = pct + '%';
          }
          bel.progressLabel.textContent = '重播笔触 · ' + fmt(done) + ' / ' + fmt(total) + ' 笔';
        }
      });
      if (rid !== bstate.replayId) return;
      bFinishReplay();
    } catch (err) {
      if (rid !== bstate.replayId || (err && err.name === 'AbortError')) return;
      bFinishReplay();
    }
  }

  function bFinishReplay() {
    bSetStatus('done');
    bel.runBtn.disabled = false;
    bel.runBtn.classList.remove('is-busy');
    bel.runBtnText.textContent = '按比例重绘';
    bel.replayBtn.disabled = false;
    bel.downloadBtn.disabled = false;
    bel.progressFill.style.width = '100%';
    bel.progressPct.textContent = '100%';
    bstate.progressPct = 100;
    const pctA = Math.round((1 - bstate.mix) * 100), pctB = 100 - pctA;
    bel.progressLabel.textContent = '已完成 · 比例 A ' + pctA + ' : B ' + pctB + ' · 共 ' + fmt(bstate.result.metrics.strokes) + ' 笔';
    bel.stateLabel.textContent = '已完成 · 拖动中线对比原图';
    bel.shell.classList.remove('no-compare');
    bRevealCompare();
  }

  function bDownload() {
    if (!bstate.result) return;
    const c = document.createElement('canvas');
    c.width = bel.paintCanvas.width; c.height = bel.paintCanvas.height;
    c.getContext('2d').drawImage(bel.paintCanvas, 0, 0);
    const pctA = Math.round((1 - bstate.mix) * 100), pctB = 100 - pctA;
    const name = '混合重绘_' + (bstate.content.label || '内容').slice(0, 14) +
      '_A-' + (bstate.styleA.label || 'A').slice(0, 12) + pctA +
      '_B-' + (bstate.styleB.label || 'B').slice(0, 12) + pctB + '.png';
    c.toBlob(function (blob) {
      if (!blob) { toast('导出失败，请再试一次', 'error'); return; }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
      toast('已导出混合重绘 PNG · ' + c.width + ' × ' + c.height);
    }, 'image/png');
  }

  async function bShufflePair() {
    const cks = Object.keys(ASSETS.contents), sks = Object.keys(ASSETS.styles);
    if (!cks.length || sks.length < 2) return;
    let ck, guard = 0;
    do { ck = cks[Math.floor(Math.random() * cks.length)]; } while (cks.length > 1 && bstate.content && ck === bstate.content.key && ++guard < 20);
    const ak = sks[Math.floor(Math.random() * sks.length)];
    let bk; do { bk = sks[Math.floor(Math.random() * sks.length)]; } while (bk === ak);
    const mixes = [0.3, 0.4, 0.5, 0.6, 0.7];
    const mix = mixes[Math.floor(Math.random() * mixes.length)];
    const okC = await bApplyPresetContent(ck), okA = await bApplyPresetStyle('A', ak), okB = await bApplyPresetStyle('B', bk);
    if (!okC || !okA || !okB) return;
    bstate.mix = mix;
    bel.mixRange.value = String(mix);
    bUpdateMixUI();
    toast('换一组：' + bstate.content.label + ' × A《' + bstate.styleA.label + '》/ B《' + bstate.styleB.label + '》');
    bStartRun('shuffle');
  }

  function bReseed() {
    bstate.seed = (Math.floor(Math.random() * 0x7fffffff) + 1) >>> 0;
    toast('混合重绘换了一种下笔顺序');
    bStartRun('reseed');
  }

  function bLbCtx() {
    const pctA = Math.round((1 - bstate.mix) * 100), pctB = 100 - pctA;
    return {
      stages: bstate.stages,
      contentLabel: bstate.content ? bstate.content.label : '',
      styleLabel: 'A《' + (bstate.styleA ? bstate.styleA.label : 'A') + '》' + pctA + '% + B《' + (bstate.styleB ? bstate.styleB.label : 'B') + '》' + pctB + '%'
    };
  }

  function setupBlendAuto() {
    const sec = document.getElementById('blend');
    if (!sec) return;
    const kick = function () {
      if (bstate.runId === 0 && bstate.content && bstate.styleA && bstate.styleB) bStartRun('auto');
    };
    if ('IntersectionObserver' in window) {
      const io = new IntersectionObserver(function (entries) {
        if (entries.some(function (en) { return en.isIntersecting; })) { io.disconnect(); kick(); }
      }, { rootMargin: '320px 0px' });
      io.observe(sec);
    } else {
      setTimeout(kick, 1400);
    }
  }

  function setupBlend() {
    bel.contentSlot = $('#bContentSlot'); bel.contentInput = $('#bContentInput'); bel.contentThumb = $('#bContentThumb');
    bel.contentFile = $('#bContentFile'); bel.contentHint = $('#bContentHint'); bel.contentPresets = $('#bContentPresets');
    bel.style = {
      A: { slot: $('#bStyleASlot'), input: $('#bStyleAInput'), thumb: $('#bStyleAThumb'), file: $('#bStyleAFile'), hint: $('#bStyleAHint'), presets: $('#bStyleAPresets') },
      B: { slot: $('#bStyleBSlot'), input: $('#bStyleBInput'), thumb: $('#bStyleBThumb'), file: $('#bStyleBFile'), hint: $('#bStyleBHint'), presets: $('#bStyleBPresets') }
    };
    bel.mixRange = $('#bMixRange'); bel.mixOut = $('#bMixOut');
    bel.strengthRange = $('#bStrengthRange'); bel.strengthOut = $('#bStrengthOut');
    bel.layersRange = $('#bLayersRange'); bel.layersOut = $('#bLayersOut');
    bel.runBtn = $('#bRunBtn'); bel.runBtnText = $('#bRunBtnText'); bel.shuffleBtn = $('#bShuffleBtn'); bel.reseedBtn = $('#bReseedBtn');
    bel.paintCanvas = $('#bPaintCanvas'); bel.contentCanvas = $('#bContentCanvas');
    bel.shell = $('#bCanvasShell'); bel.compareLayer = $('#bCompareLayer'); bel.compareLine = $('#bCompareLine');
    bel.tagContent = $('#bTagContent'); bel.tagResult = $('#bTagResult'); bel.emptyVeil = $('#bEmptyVeil');
    bel.stateLabel = $('#bStateLabel'); bel.stageMeta = $('#bStageMeta'); bel.stage = $('#bStage');
    bel.progressFill = $('#bProgressFill'); bel.progressLabel = $('#bProgressLabel'); bel.progressPct = $('#bProgressPct');
    bel.replayBtn = $('#bReplayBtn'); bel.downloadBtn = $('#bDownloadBtn');
    bel.mStruct = $('#bMStruct'); bel.mStructBar = $('#bMStructBar'); bel.mStyle = $('#bMStyle'); bel.mStyleBar = $('#bMStyleBar');
    bel.mStyleNote = $('#bMStyleNote'); bel.mStrokes = $('#bMStrokes'); bel.mLayers = $('#bMLayers'); bel.mTime = $('#bMTime'); bel.mSize = $('#bMSize');
    bel.processTrack = $('#bProcessTrack');
    bel.chips = $$('.ratio-chip', document.getElementById('blend'));

    bBuildPresets();
    bSetupControls();
    bBindCompare();
    bBindSlot(bel.contentSlot, bel.contentInput, 'content');
    bBindSlot(bel.style.A.slot, bel.style.A.input, 'A');
    bBindSlot(bel.style.B.slot, bel.style.B.input, 'B');
    bel.runBtn.addEventListener('click', function () { bStartRun('button'); });
    bel.shuffleBtn.addEventListener('click', function () { bShufflePair(); });
    bel.reseedBtn.addEventListener('click', function () { bReseed(); });
    bel.replayBtn.addEventListener('click', function () { bReplay(); });
    bel.downloadBtn.addEventListener('click', function () { bDownload(); });
    bel.processTrack.addEventListener('click', function (e) {
      const chip = e.target.closest('.stage-chip');
      if (!chip || chip.classList.contains('is-loading')) return;
      openLightbox(+chip.dataset.i, bLbCtx());
    });
    bUpdateMixUI();

    // 默认组合：云上雪山 × A《神奈川冲浪里》× B《星夜》，五五开；滚到附近再起笔
    Promise.all([bApplyPresetContent('mountain'), bApplyPresetStyle('A', 'wave'), bApplyPresetStyle('B', 'starry')]).then(setupBlendAuto);
  }

  /* ------------------------------------------------------------------ *
   *  事件绑定与初始化
   * ------------------------------------------------------------------ */
  function cacheEls() {
    els.heroCanvas = $('#heroCanvas');
    els.heroStatus = $('#heroStatus');
    els.heroContentThumb = $('#heroContentThumb');
    els.heroStyleThumb = $('#heroStyleThumb');
    els.contentSlot = $('#contentSlot'); els.contentInput = $('#contentInput'); els.contentThumb = $('#contentThumb');
    els.contentFile = $('#contentFile'); els.contentHint = $('#contentHint'); els.contentPresets = $('#contentPresets');
    els.styleSlot = $('#styleSlot'); els.styleInput = $('#styleInput'); els.styleThumb = $('#styleThumb');
    els.styleFile = $('#styleFile'); els.styleHint = $('#styleHint'); els.stylePresets = $('#stylePresets');
    els.brushRange = $('#brushRange'); els.brushOut = $('#brushOut');
    els.strengthRange = $('#strengthRange'); els.strengthOut = $('#strengthOut');
    els.layersRange = $('#layersRange'); els.layersOut = $('#layersOut');
    els.runBtn = $('#runBtn'); els.runBtnText = $('#runBtnText'); els.shuffleBtn = $('#shuffleBtn'); els.reseedBtn = $('#reseedBtn');
    els.paintCanvas = $('#paintCanvas'); els.contentCanvas = $('#contentCanvas');
    els.canvasShell = $('#canvasShell'); els.compareLayer = $('#compareLayer'); els.compareLine = $('#compareLine');
    els.tagContent = $('#tagContent'); els.tagResult = $('#tagResult'); els.emptyVeil = $('#emptyVeil');
    els.stateLabel = $('#stateLabel'); els.stageMeta = $('#stageMeta'); els.stage = $('.stage');
    els.progressFill = $('#progressFill'); els.progressLabel = $('#progressLabel'); els.progressPct = $('#progressPct');
    els.replayBtn = $('#replayBtn'); els.downloadBtn = $('#downloadBtn');
    els.mStruct = $('#mStruct'); els.mStructBar = $('#mStructBar'); els.mStyle = $('#mStyle'); els.mStyleBar = $('#mStyleBar');
    els.mStrokes = $('#mStrokes'); els.mLayers = $('#mLayers'); els.mTime = $('#mTime'); els.mSize = $('#mSize');
    els.processTrack = $('#processTrack');
    els.demoField = $('#demoField'); els.demoPalette = $('#demoPalette'); els.demoStyleImg = $('#demoStyleImg');
    els.demoPaint = $('#demoPaint'); els.demoFinal = $('#demoFinal');
    els.styleGrid = $('#styleGrid');
    els.lightbox = $('#lightbox'); els.lbImg = $('#lbImg'); els.lbTitle = $('#lbTitle'); els.lbNote = $('#lbNote');
    els.lbStep = $('#lbStep'); els.lbPrev = $('#lbPrev'); els.lbNext = $('#lbNext'); els.lbClose = $('#lbClose');
    els.toast = $('#toast');
    els.live = {
      root: $('#liveEval'), badge: $('#liveBadge'), contentImg: $('#liveContentImg'), styleImg: $('#liveStyleImg'),
      resultImg: $('#liveResultImg'), wait: $('#liveResultWait'),
      content: $('#liveContent'), contentBar: $('#liveContentBar'),
      style: $('#liveStyle'), styleBar: $('#liveStyleBar'),
      overall: $('#liveOverall'), overallBar: $('#liveOverallBar'),
      chroma: $('#liveChroma'), gram: $('#liveGram'), verdictText: $('#liveVerdictText')
    };
  }

  function bindEvents() {
    bindSlot(els.contentSlot, els.contentInput, 'content');
    bindSlot(els.styleSlot, els.styleInput, 'style');
    els.runBtn.addEventListener('click', function () { startStudioRun('button'); });
    els.shuffleBtn.addEventListener('click', function () { shufflePair(); });
    els.reseedBtn.addEventListener('click', function () { reseed(); });
    els.replayBtn.addEventListener('click', function () { replayStrokes(); });
    els.downloadBtn.addEventListener('click', function () { downloadResult(); });
    state.dragging = false;
    bindCompare();
    bindLightbox();
  }

  function init() {
    cacheEls();
    els.heroContentThumb.src = ASSETS.contents.town.src;
    els.heroStyleThumb.src = ASSETS.styles.starry.src;

    buildPresets();
    renderStyleCards();
    setupControls();
    setupBlend();
    bindEvents();
    setupReveal();
    setupNav();

    // 默认示例：云上雪山 × 神奈川冲浪里
    const ready = Promise.all([applyPresetContent('mountain'), applyPresetStyle('wave')]);
    runHero();

    // 原理演示：滚动到附近（或空闲 5 秒后）再算，避免和首屏抢资源
    const how = document.getElementById('how');
    if ('IntersectionObserver' in window) {
      const howIO = new IntersectionObserver(function (entries) {
        if (entries.some(function (en) { return en.isIntersecting; })) { howIO.disconnect(); runHowDemo(); }
      }, { rootMargin: '520px 0px' });
      howIO.observe(how);
      setTimeout(runHowDemo, 5200);
    } else {
      runHowDemo();
    }

    // Hero 画完后再启动工作台自动绘制；若用户已手动触发，则不抢画布
    Promise.all([ready, heroPromise]).then(function () {
      setTimeout(function () {
        if (state.runId === 0 && state.content && state.style) startStudioRun('auto');
      }, 120);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
