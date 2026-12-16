/**
 * HORIZON · pdf-reader.ts
 * 基于 PDF.js (pdfjs-dist v6) 的原生交互式 PDF 阅读器引擎：
 *   - HiDPI 矢量画布渲染 + 精准对齐的可选文本层（TextLayer）+ 可点击链接注释层
 *   - 视口虚拟化懒渲染 + 远页回收，30+ 页讲义毫秒首屏、低内存占用
 *   - 三种阅读布局（连续滚动 / 单页翻页 / 双页对开）+ 三种纸面色调（原纸 / 暖纸 / 暗夜反色）
 *   - PDF 全文实时检索与跨页高亮跳转 + 章节大纲（自动同步左侧栏 SECTIONS // 目录）+ 懒加载缩略图
 *   - 全屏沉浸阅读、Ctrl+滚轮缩放、键盘快捷键、原版 PDF 打印与下载
 */
import type * as PdfJsNS from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';

type ViewMode = 'scroll' | 'single' | 'spread';
type PaperTone = 'paper' | 'warm' | 'night';
type ZoomMode = 'fit-width' | 'fit-page' | 'custom';

interface OutlineItem {
  title: string;
  page: number;
  level: number;
}

interface SearchMatch {
  page: number;
  start: number;
  end: number;
}

interface PageSlot {
  pageNum: number;
  wrap: HTMLElement;
  meta: HTMLElement;
  frame: HTMLElement;
  canvas: HTMLCanvasElement;
  textDiv: HTMLDivElement;
  linksDiv: HTMLDivElement;
  baseWidth: number;
  baseHeight: number;
  renderedScale: number;
  rendering: boolean;
  renderTask: RenderTask | null;
  textLayer: PdfJsNS.TextLayer | null;
  textItems: string[];
  textSpans: HTMLElement[];
}

const VENDOR_BASE = '/vendor/pdfjs/';
const ZOOM_STEPS = [0.6, 0.75, 0.9, 1, 1.15, 1.25, 1.5, 1.75, 2, 2.5];
const TONE_KEY = 'hz-pdf-tone';

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * CJK PDF（尤其是 Source Han / Noto CJK 导出的文档）常把「大/心/高/皮/毛/马/色」等字
 * 映射为康熙部首码位（U+2F00..U+2FDF）。按字符逐一做 NFKC 归一化，既能修复中文检索，
 * 又尽量维持单字符 1:1 映射便于精准高亮。
 */
function normalizeForSearch(s: string): string {
  return s.normalize('NFKC').toLowerCase();
}

let pdfjsPromise: Promise<typeof PdfJsNS> | null = null;

async function loadPdfJs(): Promise<typeof PdfJsNS> {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist').then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = `${VENDOR_BASE}pdf.worker.min.mjs`;
      return mod;
    });
  }
  return pdfjsPromise;
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function mountReader(root: HTMLElement) {
  if (root.dataset.pdfMounted === '1') return;
  // 若包裹在未解锁的门禁容器内，先跳过，待解锁后再挂载
  if (root.closest('[hidden]')) return;

  const src = root.dataset.pdfSrc?.trim() || '';
  if (!src) return;
  root.dataset.pdfMounted = '1';

  const stage = root.querySelector<HTMLElement>('[data-pdf-stage]');
  const pagesEl = root.querySelector<HTMLElement>('[data-pdf-pages]');
  const statusEl = root.querySelector<HTMLElement>('[data-pdf-status]');
  const statusTitle = root.querySelector<HTMLElement>('[data-pdf-status-title]');
  const statusSub = root.querySelector<HTMLElement>('[data-pdf-status-sub]');
  const meterFill = root.querySelector<HTMLElement>('[data-pdf-meter-fill]');
  const errorActions = root.querySelector<HTMLElement>('[data-pdf-error-actions]');
  const retryBtn = root.querySelector<HTMLButtonElement>('[data-pdf-retry]');

  const drawerToggle = root.querySelector<HTMLButtonElement>('[data-pdf-drawer-toggle]');
  const tabBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-pdf-tab]')];
  const paneOutline = root.querySelector<HTMLElement>('[data-pdf-pane="outline"]');
  const paneThumbs = root.querySelector<HTMLElement>('[data-pdf-pane="thumbs"]');
  const outlineList = root.querySelector<HTMLElement>('[data-pdf-outline-list]');
  const thumbsList = root.querySelector<HTMLElement>('[data-pdf-thumbs-list]');

  const prevBtn = root.querySelector<HTMLButtonElement>('[data-pdf-prev]');
  const nextBtn = root.querySelector<HTMLButtonElement>('[data-pdf-next]');
  const pageInput = root.querySelector<HTMLInputElement>('[data-pdf-page-input]');
  const totalEl = root.querySelector<HTMLElement>('[data-pdf-total]');

  const zoomOutBtn = root.querySelector<HTMLButtonElement>('[data-pdf-zoom-out]');
  const zoomInBtn = root.querySelector<HTMLButtonElement>('[data-pdf-zoom-in]');
  const zoomSelect = root.querySelector<HTMLSelectElement>('[data-pdf-zoom-select]');

  const modeBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-pdf-mode]')];
  const toneBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-pdf-tone]')];
  const fullscreenBtn = root.querySelector<HTMLButtonElement>('[data-pdf-fullscreen]');
  const footMeta = root.querySelector<HTMLElement>('[data-pdf-foot-meta]');

  const findToggle = root.querySelector<HTMLButtonElement>('[data-pdf-find-toggle]');
  const findBar = root.querySelector<HTMLElement>('[data-pdf-find-bar]');
  const findInput = root.querySelector<HTMLInputElement>('[data-pdf-find-input]');
  const findStatus = root.querySelector<HTMLElement>('[data-pdf-find-status]');
  const findPrev = root.querySelector<HTMLButtonElement>('[data-pdf-find-prev]');
  const findNext = root.querySelector<HTMLButtonElement>('[data-pdf-find-next]');
  const findClose = root.querySelector<HTMLButtonElement>('[data-pdf-find-close]');

  const readingBar = document.querySelector<HTMLElement>('[data-reading-bar]');
  const railTocNav = document.querySelector<HTMLElement>('[data-entry-toc]');
  const railTocList = railTocNav?.querySelector<HTMLElement>('[data-toc-list]');
  const railEl = document.getElementById('hz-entry-rail');

  if (!stage || !pagesEl) return;

  let pdfjs: typeof PdfJsNS | null = null;
  let pdfDoc: PDFDocumentProxy | null = null;
  let numPages = 0;
  let currentPage = 1;
  let viewMode: ViewMode = 'scroll';
  let paperTone: PaperTone = 'paper';
  let zoomMode: ZoomMode = 'fit-width';
  let customScale = 1;
  let activeScale = 1;
  let renderEpoch = 0;

  const slots: PageSlot[] = [];
  const pageCache = new Map<number, PDFPageProxy>();
  let outlineItems: OutlineItem[] = [];
  const outlineDrawerBtns: Array<{ page: number; btn: HTMLButtonElement }> = [];
  const outlineRailLinks: Array<{ page: number; link: HTMLAnchorElement }> = [];
  const thumbBtns: HTMLButtonElement[] = [];
  const thumbRendered = new Set<number>();
  let thumbObserver: IntersectionObserver | null = null;

  // 全文搜索状态
  const pagePlainText = new Map<number, string>();
  let searchQuery = '';
  let searchMatches: SearchMatch[] = [];
  let searchActiveIdx = -1;
  let searchIndexing = false;

  // 恢复上次选择的纸张色调
  try {
    const savedTone = localStorage.getItem(TONE_KEY);
    if (savedTone === 'paper' || savedTone === 'warm' || savedTone === 'night') {
      paperTone = savedTone;
    }
  } catch {
    /* ignore */
  }

  const applyTone = (tone: PaperTone, persist: boolean) => {
    paperTone = tone;
    pagesEl.dataset.tone = tone;
    toneBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.pdfTone === tone)));
    if (persist) {
      try {
        localStorage.setItem(TONE_KEY, tone);
      } catch {
        /* ignore */
      }
    }
  };
  applyTone(paperTone, false);

  const setStatus = (title: string, sub: string, pct?: number, isError = false) => {
    if (!statusEl) return;
    statusEl.hidden = false;
    if (statusTitle) statusTitle.textContent = title;
    if (statusSub) statusSub.textContent = sub;
    if (meterFill && pct !== undefined) {
      meterFill.style.width = `${clamp(pct, 4, 100).toFixed(0)}%`;
    }
    if (errorActions) errorActions.hidden = !isError;
  };

  const hideStatus = () => {
    if (statusEl) statusEl.hidden = true;
  };

  const getPage = async (pageNum: number): Promise<PDFPageProxy> => {
    const cached = pageCache.get(pageNum);
    if (cached) return cached;
    if (!pdfDoc) throw new Error('PDF not loaded');
    const page = await pdfDoc.getPage(pageNum);
    pageCache.set(pageNum, page);
    return page;
  };

  const computeScale = (baseWidth: number, baseHeight: number): number => {
    const style = getComputedStyle(stage);
    const padX = (parseFloat(style.paddingLeft) || 16) + (parseFloat(style.paddingRight) || 16);
    const padY = (parseFloat(style.paddingTop) || 16) + (parseFloat(style.paddingBottom) || 16);
    const availW = Math.max(260, stage.clientWidth - padX - 8);
    const availH = Math.max(320, stage.clientHeight - padY - 28);

    if (zoomMode === 'custom') {
      return clamp(customScale, 0.5, 3);
    }
    if (zoomMode === 'fit-page') {
      const cols = viewMode === 'spread' ? 2 : 1;
      const colW = cols === 2 ? (availW - 20) / 2 : availW;
      return clamp(Math.min(colW / baseWidth, availH / baseHeight), 0.45, 2.5);
    }
    // fit-width：单页/连续滚动时保持舒适阅读最大宽度，双页时自动并排
    if (viewMode === 'spread') {
      const colW = Math.max(240, (availW - 20) / 2);
      return clamp(colW / baseWidth, 0.45, 2.2);
    }
    const targetW = Math.min(availW, 920);
    return clamp(targetW / baseWidth, 0.45, 2.4);
  };

  const syncZoomSelect = () => {
    if (!zoomSelect) return;
    if (zoomMode === 'fit-width' || zoomMode === 'fit-page') {
      zoomSelect.value = zoomMode;
      return;
    }
    const pct = `${Math.round(activeScale * 100)}%`;
    let customOpt = zoomSelect.querySelector<HTMLOptionElement>('option[data-custom-zoom]');
    const preset = [...zoomSelect.options].find(
      (o) => !o.dataset.customZoom && Math.abs(Number(o.value) - activeScale) < 0.02,
    );
    if (preset) {
      if (customOpt) customOpt.remove();
      zoomSelect.value = preset.value;
    } else {
      if (!customOpt) {
        customOpt = document.createElement('option');
        customOpt.dataset.customZoom = '1';
        zoomSelect.append(customOpt);
      }
      customOpt.value = String(activeScale);
      customOpt.textContent = pct;
      zoomSelect.value = customOpt.value;
    }
  };

  const syncProgressAndHighlights = () => {
    if (pageInput && document.activeElement !== pageInput) {
      pageInput.value = String(currentPage);
    }
    if (prevBtn) prevBtn.disabled = currentPage <= 1;
    if (nextBtn) {
      const step = viewMode === 'spread' ? (currentPage === 1 ? 1 : 2) : 1;
      nextBtn.disabled = currentPage >= numPages || (viewMode === 'spread' && currentPage + step > numPages && currentPage >= numPages - 1);
    }
    thumbBtns.forEach((btn, i) => {
      btn.classList.toggle('is-active', i + 1 === currentPage);
    });

    // 同步当前章节高亮（抽屉大纲 + 博客左侧栏 SECTIONS // 目录）
    if (outlineItems.length > 0) {
      let activeIdx = 0;
      for (let i = 0; i < outlineItems.length; i += 1) {
        if (outlineItems[i].page <= currentPage) activeIdx = i;
        else break;
      }
      outlineDrawerBtns.forEach(({ btn }, i) => {
        btn.classList.toggle('is-active', i === activeIdx);
      });
      outlineRailLinks.forEach(({ link }, i) => {
        const isCur = i === activeIdx;
        link.classList.toggle('is-active', isCur);
        if (isCur) {
          link.setAttribute('aria-current', 'location');
          if (railEl && railEl.scrollHeight > railEl.clientHeight + 8) {
            const rRect = railEl.getBoundingClientRect();
            const lRect = link.getBoundingClientRect();
            if (lRect.top < rRect.top + 48 || lRect.bottom > rRect.bottom - 36) {
              link.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            }
          }
        } else {
          link.removeAttribute('aria-current');
        }
      });
    }

    // 同步顶部阅读进度条
    if (readingBar && numPages > 0) {
      let ratio = numPages === 1 ? 1 : (currentPage - 1) / (numPages - 1);
      if (viewMode === 'scroll' && stage.scrollHeight > stage.clientHeight + 20) {
        ratio = clamp(stage.scrollTop / (stage.scrollHeight - stage.clientHeight), 0, 1);
      }
      readingBar.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }
  };

  const visiblePageRange = (): [number, number] => {
    if (numPages === 0) return [1, 0];
    if (viewMode === 'single') return [currentPage, currentPage];
    if (viewMode === 'spread') {
      if (currentPage === 1) return [1, 1];
      const left = currentPage % 2 === 0 ? currentPage : currentPage - 1;
      return [left, Math.min(numPages, left + 1)];
    }
    return [1, numPages];
  };

  const applyVisibilityForMode = () => {
    pagesEl.dataset.mode = viewMode;
    modeBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.pdfMode === viewMode)));
    if (viewMode === 'scroll') {
      slots.forEach((s) => {
        s.wrap.hidden = false;
      });
    } else {
      const [lo, hi] = visiblePageRange();
      slots.forEach((s) => {
        s.wrap.hidden = s.pageNum < lo || s.pageNum > hi;
      });
    }
  };

  const updateSlotDimensions = () => {
    if (slots.length === 0) return;
    activeScale = computeScale(slots[0].baseWidth, slots[0].baseHeight);
    syncZoomSelect();
    for (const slot of slots) {
      const w = Math.floor(slot.baseWidth * activeScale);
      const h = Math.floor(slot.baseHeight * activeScale);
      slot.frame.style.width = `${w}px`;
      slot.frame.style.height = `${h}px`;
      slot.frame.style.setProperty('--total-scale-factor', String(activeScale));
    }
  };

  // 将当前搜索词高亮渲染到某一页的 textLayer span 上（支持 NFKC 归一化与跨 span 匹配）
  const paintPageHighlights = (slot: PageSlot) => {
    if (slot.textSpans.length === 0) return;
    const q = normalizeForSearch(searchQuery.trim());

    // 先还原纯文本（清除旧 <mark>）
    for (let i = 0; i < slot.textSpans.length; i += 1) {
      const span = slot.textSpans[i];
      if (span.dataset.hasMark === '1') {
        span.textContent = slot.textItems[i] ?? span.textContent ?? '';
        delete span.dataset.hasMark;
      }
    }
    if (!q) return;

    const pageMatches = searchMatches.filter((m) => m.page === slot.pageNum);
    if (pageMatches.length === 0) return;

    const activeMatch = searchActiveIdx >= 0 ? searchMatches[searchActiveIdx] : null;
    let offset = 0;
    for (let i = 0; i < slot.textSpans.length; i += 1) {
      const rawStr = slot.textItems[i] ?? '';
      const normStr = normalizeForSearch(rawStr);
      const span = slot.textSpans[i];
      const itemStart = offset;
      const itemEnd = offset + normStr.length;
      offset = itemEnd;

      if (!rawStr) continue;

      // 找出与当前 span 区间重叠的全部匹配
      const overlaps: Array<{ start: number; end: number; isCurrent: boolean }> = [];
      for (const m of pageMatches) {
        if (m.end <= itemStart || m.start >= itemEnd) continue;
        const localStart = Math.max(0, m.start - itemStart);
        const localEnd = Math.min(normStr.length, m.end - itemStart);
        if (localEnd <= localStart) continue;
        // 多数字符 NFKC 后长度一致；若遇到连字展开则按比例夹紧到 rawStr 范围内
        const ratio = normStr.length > 0 ? rawStr.length / normStr.length : 1;
        const rStart = clamp(Math.floor(localStart * ratio), 0, rawStr.length);
        const rEnd = clamp(Math.ceil(localEnd * ratio), rStart, rawStr.length);
        if (rEnd > rStart) {
          overlaps.push({ start: rStart, end: rEnd, isCurrent: m === activeMatch });
        }
      }
      if (overlaps.length === 0) continue;

      overlaps.sort((a, b) => a.start - b.start);
      let html = '';
      let cursor = 0;
      for (const seg of overlaps) {
        const s = Math.max(cursor, seg.start);
        const e = Math.max(s, seg.end);
        if (s > cursor) html += escapeHtml(rawStr.slice(cursor, s));
        if (e > s) {
          html += `<mark class="hz-pdf__hit${seg.isCurrent ? ' is-current' : ''}">${escapeHtml(rawStr.slice(s, e))}</mark>`;
        }
        cursor = e;
      }
      if (cursor < rawStr.length) html += escapeHtml(rawStr.slice(cursor));
      span.innerHTML = html;
      span.dataset.hasMark = '1';
    }
  };

  const renderLinks = async (page: PDFPageProxy, viewport: PdfJsNS.PageViewport, linksDiv: HTMLDivElement) => {
    linksDiv.innerHTML = '';
    try {
      const annots = await page.getAnnotations({ intent: 'display' });
      for (const a of annots) {
        if (a.subtype !== 'Link' || !Array.isArray(a.rect)) continue;
        const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(a.rect);
        const left = Math.min(x1, x2);
        const top = Math.min(y1, y2);
        const width = Math.abs(x2 - x1);
        const height = Math.abs(y2 - y1);
        if (width < 2 || height < 2) continue;

        const el = document.createElement('a');
        el.className = 'hz-pdf__link';
        el.style.left = `${left}px`;
        el.style.top = `${top}px`;
        el.style.width = `${width}px`;
        el.style.height = `${height}px`;

        if (a.url && /^https?:\/\//i.test(a.url)) {
          el.href = a.url;
          el.target = '_blank';
          el.rel = 'noopener noreferrer';
          el.title = a.url;
        } else if (a.dest) {
          el.href = '#';
          el.addEventListener('click', async (ev) => {
            ev.preventDefault();
            const targetPage = await resolveDestPage(a.dest);
            if (targetPage) goToPage(targetPage);
          });
        } else {
          continue;
        }
        linksDiv.append(el);
      }
    } catch {
      /* 注释层失败不影响正文阅读 */
    }
  };

  const renderPageSlot = async (slot: PageSlot, epoch: number) => {
    if (!pdfjs || !pdfDoc) return;
    if (slot.rendering) return;
    if (Math.abs(slot.renderedScale - activeScale) < 0.005) {
      paintPageHighlights(slot);
      return;
    }

    slot.rendering = true;
    slot.frame.classList.add('is-loading');

    try {
      const page = await getPage(slot.pageNum);
      if (epoch !== renderEpoch) return;

      const baseVp = page.getViewport({ scale: 1 });
      if (Math.abs(baseVp.width - slot.baseWidth) > 1 || Math.abs(baseVp.height - slot.baseHeight) > 1) {
        slot.baseWidth = baseVp.width;
        slot.baseHeight = baseVp.height;
      }

      const scale = activeScale;
      const viewport = page.getViewport({ scale });
      const dpr = clamp(window.devicePixelRatio || 1, 1, 2.25);

      const cssW = Math.floor(viewport.width);
      const cssH = Math.floor(viewport.height);
      slot.frame.style.width = `${cssW}px`;
      slot.frame.style.height = `${cssH}px`;
      slot.frame.style.setProperty('--total-scale-factor', String(scale));

      slot.canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
      slot.canvas.height = Math.max(1, Math.floor(viewport.height * dpr));

      const ctx = slot.canvas.getContext('2d', { alpha: false });
      if (!ctx) return;

      if (slot.renderTask) {
        try {
          slot.renderTask.cancel();
        } catch {
          /* ignore */
        }
      }

      const renderTask = page.render({
        canvasContext: ctx,
        canvas: slot.canvas,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      });
      slot.renderTask = renderTask;
      await renderTask.promise;
      slot.renderTask = null;
      if (epoch !== renderEpoch) return;

      // 渲染精准对齐的可选文本层
      if (slot.textLayer) {
        try {
          slot.textLayer.cancel();
        } catch {
          /* ignore */
        }
      }
      slot.textDiv.innerHTML = '';
      pdfjs.setLayerDimensions(slot.textDiv, viewport);
      slot.textDiv.style.setProperty('--total-scale-factor', String(scale));

      const textContent = await page.getTextContent();
      if (epoch !== renderEpoch) return;

      const textLayer = new pdfjs.TextLayer({
        textContentSource: textContent,
        container: slot.textDiv,
        viewport,
      });
      slot.textLayer = textLayer;
      await textLayer.render();
      if (epoch !== renderEpoch) return;

      slot.textItems = textLayer.textContentItemsStr.slice();
      slot.textSpans = textLayer.textDivs.slice();
      if (!pagePlainText.has(slot.pageNum)) {
        pagePlainText.set(slot.pageNum, slot.textItems.map(normalizeForSearch).join(''));
      }

      paintPageHighlights(slot);
      void renderLinks(page, viewport, slot.linksDiv);

      slot.renderedScale = scale;
      slot.frame.classList.remove('is-loading');
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name !== 'RenderingCancelledException') {
        slot.frame.classList.remove('is-loading');
      }
    } finally {
      slot.rendering = false;
    }
  };

  const releaseDistantSlots = (centerPage: number) => {
    if (viewMode !== 'scroll' || numPages <= 14) return;
    for (const slot of slots) {
      if (Math.abs(slot.pageNum - centerPage) > 10 && slot.renderedScale > 0 && !slot.rendering) {
        slot.canvas.width = 1;
        slot.canvas.height = 1;
        slot.textDiv.innerHTML = '';
        slot.linksDiv.innerHTML = '';
        slot.textItems = [];
        slot.textSpans = [];
        slot.renderedScale = 0;
        slot.frame.classList.add('is-loading');
      }
    }
  };

  const renderVisibleWindow = () => {
    if (!pdfDoc || slots.length === 0) return;
    const epoch = renderEpoch;

    if (viewMode !== 'scroll') {
      const [lo, hi] = visiblePageRange();
      for (let p = lo; p <= hi; p += 1) {
        const slot = slots[p - 1];
        if (slot) void renderPageSlot(slot, epoch);
      }
      return;
    }

    const stageRect = stage.getBoundingClientRect();
    let bestPage = currentPage;
    let bestOverlap = -1;
    const toRender: PageSlot[] = [];

    for (const slot of slots) {
      const r = slot.wrap.getBoundingClientRect();
      const overlap = Math.min(r.bottom, stageRect.bottom) - Math.max(r.top, stageRect.top);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestPage = slot.pageNum;
      }
      if (r.bottom >= stageRect.top - stageRect.height * 1.1 && r.top <= stageRect.bottom + stageRect.height * 1.4) {
        toRender.push(slot);
      }
    }

    if (bestPage !== currentPage) {
      currentPage = bestPage;
    }
    syncProgressAndHighlights();

    // 优先渲染当前页与紧邻页
    toRender.sort((a, b) => Math.abs(a.pageNum - currentPage) - Math.abs(b.pageNum - currentPage));
    for (const slot of toRender) {
      void renderPageSlot(slot, epoch);
    }
    releaseDistantSlots(currentPage);
  };

  const reRenderAllVisible = () => {
    renderEpoch += 1;
    for (const slot of slots) {
      if (slot.renderTask) {
        try {
          slot.renderTask.cancel();
        } catch {
          /* ignore */
        }
        slot.renderTask = null;
      }
      slot.rendering = false;
      slot.renderedScale = 0;
    }
    updateSlotDimensions();
    applyVisibilityForMode();
    renderVisibleWindow();
  };

  const goToPage = (targetRaw: number, behavior: ScrollBehavior = 'smooth') => {
    if (numPages === 0) return;
    const target = clamp(Math.round(targetRaw), 1, numPages);
    currentPage = target;
    applyVisibilityForMode();
    syncProgressAndHighlights();

    if (viewMode === 'scroll') {
      const slot = slots[target - 1];
      if (slot) {
        const top = Math.max(0, slot.wrap.offsetTop - 14);
        stage.scrollTo({ top, behavior });
      }
    } else {
      stage.scrollTo({ top: 0, behavior: 'auto' });
    }
    renderVisibleWindow();
  };

  const resolveDestPage = async (dest: unknown): Promise<number | null> => {
    if (!pdfDoc || !dest) return null;
    try {
      const resolved = typeof dest === 'string' ? await pdfDoc.getDestination(dest) : dest;
      if (!Array.isArray(resolved) || !resolved[0]) return null;
      const ref = resolved[0];
      if (typeof ref === 'number') return clamp(ref + 1, 1, numPages);
      const idx = await pdfDoc.getPageIndex(ref);
      return clamp(idx + 1, 1, numPages);
    } catch {
      return null;
    }
  };

  // 解析 PDF 内嵌书签并同步到抽屉大纲 & 博客左侧栏目录
  const buildOutline = async () => {
    if (!pdfDoc) return;
    const raw = await pdfDoc.getOutline().catch(() => null);
    const items: OutlineItem[] = [];

    const walk = async (nodes: Array<{ title?: string; dest?: unknown; items?: unknown[] }>, level: number) => {
      for (const node of nodes) {
        const title = String(node.title || '').trim();
        const page = await resolveDestPage(node.dest);
        if (title && page) {
          items.push({ title, page, level });
        }
        if (Array.isArray(node.items) && node.items.length > 0 && level < 2) {
          await walk(node.items as Array<{ title?: string; dest?: unknown; items?: unknown[] }>, level + 1);
        }
      }
    };

    if (Array.isArray(raw) && raw.length > 0) {
      await walk(raw, 1);
    }
    outlineItems = items;
    outlineDrawerBtns.length = 0;
    outlineRailLinks.length = 0;

    if (outlineList) {
      outlineList.innerHTML = '';
      if (items.length === 0) {
        outlineList.innerHTML = '<li class="hz-pdf__outline-empty">此 PDF 未包含内嵌书签<br/>可切换至「页面缩略」快速跳转</li>';
      } else {
        for (const item of items) {
          const li = document.createElement('li');
          if (item.level > 1) li.className = 'hz-pdf__outline-item--sub';
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'hz-pdf__outline-btn';
          const textSpan = document.createElement('span');
          textSpan.textContent = item.title;
          const pageSpan = document.createElement('span');
          pageSpan.className = 'hz-pdf__outline-page';
          pageSpan.textContent = `P.${item.page}`;
          btn.append(textSpan, pageSpan);
          btn.addEventListener('click', () => {
            goToPage(item.page);
            if (window.innerWidth <= 960) setDrawerOpen(false);
          });
          li.append(btn);
          outlineList.append(li);
          outlineDrawerBtns.push({ page: item.page, btn });
        }
      }
    }

    // 同步注入到 HORIZON 左侧栏 SECTIONS // 目录
    if (railTocNav && railTocList && items.length > 0) {
      railTocList.innerHTML = '';
      for (const item of items) {
        const li = document.createElement('li');
        if (item.level > 1) li.className = 'hz-toc__sub';
        const a = document.createElement('a');
        a.href = `#pdf-page-${item.page}`;
        a.textContent = item.title;
        a.addEventListener('click', (e) => {
          e.preventDefault();
          goToPage(item.page);
        });
        li.append(a);
        railTocList.append(li);
        outlineRailLinks.push({ page: item.page, link: a });
      }
      railTocNav.hidden = false;
    }

    syncProgressAndHighlights();
  };

  // 构建懒加载页面缩略图
  const buildThumbs = () => {
    if (!thumbsList || numPages === 0) return;
    thumbsList.innerHTML = '';
    thumbBtns.length = 0;
    thumbRendered.clear();
    thumbObserver?.disconnect();

    for (let p = 1; p <= numPages; p += 1) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hz-pdf__thumb';
      btn.dataset.thumbPage = String(p);
      btn.innerHTML = `<span class="hz-pdf__thumb-box"><canvas></canvas></span><span class="hz-pdf__thumb-num">PAGE ${pad2(p)}</span>`;
      btn.addEventListener('click', () => {
        goToPage(p);
        if (window.innerWidth <= 960) setDrawerOpen(false);
      });
      thumbsList.append(btn);
      thumbBtns.push(btn);
    }

    thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const btn = entry.target as HTMLButtonElement;
          const p = Number(btn.dataset.thumbPage || '0');
          if (!p || thumbRendered.has(p)) continue;
          thumbRendered.add(p);
          void renderThumb(p, btn);
        }
      },
      { root: paneThumbs, rootMargin: '160px 0px' },
    );
    thumbBtns.forEach((b) => thumbObserver?.observe(b));
  };

  const renderThumb = async (pageNum: number, btn: HTMLButtonElement) => {
    try {
      const page = await getPage(pageNum);
      const canvas = btn.querySelector('canvas');
      if (!canvas) return;
      const baseVp = page.getViewport({ scale: 1 });
      const scale = (132 * Math.min(window.devicePixelRatio || 1, 2)) / baseVp.width;
      const vp = page.getViewport({ scale });
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) return;
      await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;
    } catch {
      /* ignore thumb failure */
    }
  };

  // 全文搜索实现
  const ensureAllTextIndexed = async () => {
    if (!pdfDoc || searchIndexing) return;
    if (pagePlainText.size >= numPages) return;
    searchIndexing = true;
    if (findStatus) findStatus.textContent = '正在索引全文…';
    try {
      for (let p = 1; p <= numPages; p += 1) {
        if (pagePlainText.has(p)) continue;
        const page = await getPage(p);
        const tc = await page.getTextContent();
        const joined = tc.items
          .map((it) => ('str' in it ? normalizeForSearch(it.str) : ''))
          .join('');
        pagePlainText.set(p, joined);
      }
    } finally {
      searchIndexing = false;
    }
  };

  const jumpToSearchMatch = (idx: number) => {
    if (searchMatches.length === 0) return;
    searchActiveIdx = ((idx % searchMatches.length) + searchMatches.length) % searchMatches.length;
    const match = searchMatches[searchActiveIdx];
    if (findStatus) findStatus.textContent = `${searchActiveIdx + 1} / ${searchMatches.length}`;

    goToPage(match.page, 'auto');
    const slot = slots[match.page - 1];
    if (slot) {
      void renderPageSlot(slot, renderEpoch).then(() => {
        slots.forEach((s) => {
          if (s.renderedScale > 0) paintPageHighlights(s);
        });
        const curMark = slot.textDiv.querySelector<HTMLElement>('mark.hz-pdf__hit.is-current');
        curMark?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      });
    }
  };

  const runSearch = async (rawQuery: string) => {
    searchQuery = rawQuery.trim();
    searchMatches = [];
    searchActiveIdx = -1;

    if (!searchQuery) {
      slots.forEach((s) => paintPageHighlights(s));
      if (findStatus) findStatus.textContent = '输入关键词检索';
      if (findPrev) findPrev.disabled = true;
      if (findNext) findNext.disabled = true;
      return;
    }

    await ensureAllTextIndexed();
    const q = normalizeForSearch(searchQuery);
    for (let p = 1; p <= numPages; p += 1) {
      const text = pagePlainText.get(p) || '';
      let pos = text.indexOf(q);
      while (pos !== -1) {
        searchMatches.push({ page: p, start: pos, end: pos + q.length });
        pos = text.indexOf(q, pos + q.length);
      }
    }

    const hasHits = searchMatches.length > 0;
    if (findPrev) findPrev.disabled = !hasHits;
    if (findNext) findNext.disabled = !hasHits;

    if (!hasHits) {
      slots.forEach((s) => paintPageHighlights(s));
      if (findStatus) findStatus.textContent = '0 / 0 · 未找到';
      return;
    }

    // 优先跳到当前页或之后的第一个匹配
    const firstNear = searchMatches.findIndex((m) => m.page >= currentPage);
    jumpToSearchMatch(firstNear >= 0 ? firstNear : 0);
  };

  const setDrawerOpen = (open: boolean) => {
    root.dataset.drawerOpen = open ? 'true' : 'false';
    drawerToggle?.setAttribute('aria-pressed', String(open));
    window.setTimeout(() => reRenderAllVisible(), 40);
  };

  const openFindBar = () => {
    if (!findBar) return;
    findBar.hidden = false;
    findToggle?.setAttribute('aria-pressed', 'true');
    findInput?.focus();
    findInput?.select();
  };

  const closeFindBar = () => {
    if (!findBar) return;
    findBar.hidden = true;
    findToggle?.setAttribute('aria-pressed', 'false');
    if (findInput) findInput.value = '';
    void runSearch('');
  };

  const toggleFullscreen = async () => {
    const isFs = document.fullscreenElement === root || root.classList.contains('is-fullscreen');
    if (isFs) {
      if (document.fullscreenElement === root) {
        await document.exitFullscreen().catch(() => {});
      }
      root.classList.remove('is-fullscreen');
      fullscreenBtn?.setAttribute('aria-pressed', 'false');
    } else {
      try {
        if (root.requestFullscreen) {
          await root.requestFullscreen();
        } else {
          root.classList.add('is-fullscreen');
        }
      } catch {
        root.classList.add('is-fullscreen');
      }
      fullscreenBtn?.setAttribute('aria-pressed', 'true');
    }
    window.setTimeout(() => reRenderAllVisible(), 120);
  };

  const stepZoom = (dir: 1 | -1) => {
    const cur = activeScale;
    let next = cur;
    if (dir > 0) {
      next = ZOOM_STEPS.find((s) => s > cur + 0.04) ?? Math.min(3, cur * 1.2);
    } else {
      const reversed = [...ZOOM_STEPS].reverse();
      next = reversed.find((s) => s < cur - 0.04) ?? Math.max(0.5, cur / 1.2);
    }
    zoomMode = 'custom';
    customScale = next;
    reRenderAllVisible();
  };

  // 绑定工具栏交互
  drawerToggle?.addEventListener('click', () => {
    setDrawerOpen(root.dataset.drawerOpen !== 'true');
  });

  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.pdfTab;
      tabBtns.forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
      if (paneOutline) paneOutline.hidden = tab !== 'outline';
      if (paneThumbs) paneThumbs.hidden = tab !== 'thumbs';
    });
  });

  prevBtn?.addEventListener('click', () => {
    const step = viewMode === 'spread' && currentPage > 2 ? 2 : 1;
    goToPage(currentPage - step);
  });

  nextBtn?.addEventListener('click', () => {
    const step = viewMode === 'spread' && currentPage >= 2 ? 2 : 1;
    goToPage(currentPage + step);
  });

  pageInput?.addEventListener('change', () => {
    const val = parseInt(pageInput.value, 10);
    if (Number.isFinite(val)) goToPage(val);
    else pageInput.value = String(currentPage);
  });

  pageInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const val = parseInt(pageInput.value, 10);
      if (Number.isFinite(val)) goToPage(val);
      pageInput.blur();
    }
  });

  zoomOutBtn?.addEventListener('click', () => stepZoom(-1));
  zoomInBtn?.addEventListener('click', () => stepZoom(1));

  zoomSelect?.addEventListener('change', () => {
    const v = zoomSelect.value;
    if (v === 'fit-width' || v === 'fit-page') {
      zoomMode = v;
    } else {
      const num = parseFloat(v);
      if (Number.isFinite(num) && num > 0) {
        zoomMode = 'custom';
        customScale = num;
      }
    }
    reRenderAllVisible();
  });

  modeBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextMode = btn.dataset.pdfMode as ViewMode;
      if (!nextMode || nextMode === viewMode) return;
      viewMode = nextMode;
      if (viewMode === 'spread' && currentPage > 1 && currentPage % 2 === 1) {
        currentPage = Math.max(2, currentPage - 1);
      }
      reRenderAllVisible();
      goToPage(currentPage, 'auto');
    });
  });

  toneBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const t = btn.dataset.pdfTone as PaperTone;
      if (t === 'paper' || t === 'warm' || t === 'night') applyTone(t, true);
    });
  });

  fullscreenBtn?.addEventListener('click', () => {
    void toggleFullscreen();
  });

  document.addEventListener('fullscreenchange', () => {
    const isFs = document.fullscreenElement === root;
    root.classList.toggle('is-fullscreen', isFs);
    fullscreenBtn?.setAttribute('aria-pressed', String(isFs));
    window.setTimeout(() => reRenderAllVisible(), 120);
  });

  findToggle?.addEventListener('click', () => {
    if (findBar?.hidden) openFindBar();
    else closeFindBar();
  });
  findClose?.addEventListener('click', closeFindBar);
  findPrev?.addEventListener('click', () => jumpToSearchMatch(searchActiveIdx - 1));
  findNext?.addEventListener('click', () => jumpToSearchMatch(searchActiveIdx + 1));

  let findTimer = 0;
  findInput?.addEventListener('input', () => {
    window.clearTimeout(findTimer);
    const val = findInput.value;
    findTimer = window.setTimeout(() => {
      void runSearch(val);
    }, 180);
  });
  findInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (searchMatches.length > 0) {
        jumpToSearchMatch(e.shiftKey ? searchActiveIdx - 1 : searchActiveIdx + 1);
      } else {
        void runSearch(findInput.value);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeFindBar();
    }
  });

  // 舞台滚动同步虚拟化渲染与进度条
  let scrollRaf = 0;
  stage.addEventListener(
    'scroll',
    () => {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        renderVisibleWindow();
      });
    },
    { passive: true },
  );

  // Ctrl + 滚轮缩放
  stage.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0025);
      zoomMode = 'custom';
      customScale = clamp(activeScale * factor, 0.5, 3);
      reRenderAllVisible();
    },
    { passive: false },
  );

  // 键盘快捷键
  document.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog[open]')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      // 仅当焦点在 PDF 阅读器区域内或全屏时接管 Ctrl+F
      if (root.contains(document.activeElement) || document.fullscreenElement === root || root.classList.contains('is-fullscreen')) {
        e.preventDefault();
        openFindBar();
      }
      return;
    }
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === 'ArrowRight') {
      if (viewMode !== 'scroll' || root.contains(document.activeElement)) {
        e.preventDefault();
        const step = viewMode === 'spread' && currentPage >= 2 ? 2 : 1;
        goToPage(currentPage + step);
      }
    } else if (e.key === 'ArrowLeft') {
      if (viewMode !== 'scroll' || root.contains(document.activeElement)) {
        e.preventDefault();
        const step = viewMode === 'spread' && currentPage > 2 ? 2 : 1;
        goToPage(currentPage - step);
      }
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      stepZoom(1);
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      stepZoom(-1);
    } else if (e.key === '0') {
      e.preventDefault();
      zoomMode = 'fit-width';
      reRenderAllVisible();
    } else if (e.key.toLowerCase() === 'f') {
      e.preventDefault();
      void toggleFullscreen();
    } else if (e.key === 'Escape' && root.classList.contains('is-fullscreen')) {
      void toggleFullscreen();
    }
  });

  // 容器宽度变化时自适应重新计算缩放
  let resizeTimer = 0;
  let lastStageW = stage.clientWidth;
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      if (Math.abs(stage.clientWidth - lastStageW) < 8) return;
      lastStageW = stage.clientWidth;
      if (zoomMode !== 'custom') {
        window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => reRenderAllVisible(), 140);
      }
    }).observe(stage);
  }

  // 左侧栏「打印 PDF」按钮联动：直接调用隐藏 iframe 打印原版矢量 PDF
  document.querySelector<HTMLButtonElement>('[data-pdf-print-btn]')?.addEventListener('click', () => {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    iframe.src = src;
    iframe.onload = () => {
      try {
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print();
      } catch {
        window.open(src, '_blank', 'noopener,noreferrer');
      }
      window.setTimeout(() => iframe.remove(), 60_000);
    };
    document.body.append(iframe);
  });

  // 加载 PDF 文档并初始化页面骨架
  const loadDocument = async () => {
    setStatus('LOADING VECTOR PDF…', '正在拉取文档并初始化 PDF.js 渲染引擎', 12, false);
    try {
      pdfjs = await loadPdfJs();
      const loadingTask = pdfjs.getDocument({
        url: src,
        cMapUrl: `${VENDOR_BASE}cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${VENDOR_BASE}standard_fonts/`,
        wasmUrl: `${VENDOR_BASE}wasm/`,
      });

      loadingTask.onProgress = ({ loaded, total }) => {
        if (total && total > 0) {
          const pct = Math.min(96, Math.round((loaded / total) * 100));
          setStatus(
            `LOADING VECTOR PDF · ${pct}%`,
            `已加载 ${fmtBytes(loaded)} / ${fmtBytes(total)}`,
            pct,
          );
        } else if (loaded > 0) {
          setStatus('LOADING VECTOR PDF…', `已加载 ${fmtBytes(loaded)}`, 48);
        }
      };

      pdfDoc = await loadingTask.promise;
      numPages = pdfDoc.numPages;

      if (totalEl) totalEl.textContent = String(numPages);
      if (pageInput) pageInput.max = String(numPages);
      if (footMeta) {
        const sz = root.dataset.pdfSize ? ` · ${root.dataset.pdfSize}` : '';
        footMeta.textContent = `A4 VECTOR PDF · ${numPages} PAGES${sz}`;
      }

      const firstPage = await getPage(1);
      const firstVp = firstPage.getViewport({ scale: 1 });

      pagesEl.innerHTML = '';
      slots.length = 0;

      for (let p = 1; p <= numPages; p += 1) {
        const wrap = document.createElement('div');
        wrap.className = 'hz-pdf__page-wrap';
        wrap.id = `pdf-page-${p}`;
        wrap.dataset.pageNum = String(p);

        const meta = document.createElement('div');
        meta.className = 'hz-pdf__page-meta';
        meta.innerHTML = `<span>PAGE ${pad2(p)} / ${pad2(numPages)}</span><span>VECTOR · SELECTABLE</span>`;

        const frame = document.createElement('div');
        frame.className = 'hz-pdf__page is-loading';

        const canvas = document.createElement('canvas');
        canvas.className = 'hz-pdf__canvas';

        const textDiv = document.createElement('div');
        textDiv.className = 'textLayer';

        const linksDiv = document.createElement('div');
        linksDiv.className = 'hz-pdf__links';

        frame.append(canvas, textDiv, linksDiv);
        wrap.append(meta, frame);
        pagesEl.append(wrap);

        slots.push({
          pageNum: p,
          wrap,
          meta,
          frame,
          canvas,
          textDiv,
          linksDiv,
          baseWidth: firstVp.width,
          baseHeight: firstVp.height,
          renderedScale: 0,
          rendering: false,
          renderTask: null,
          textLayer: null,
          textItems: [],
          textSpans: [],
        });
      }

      updateSlotDimensions();
      applyVisibilityForMode();
      hideStatus();

      // 检查 URL Hash 锚点（如 #pdf-page-5）
      const hashMatch = location.hash.match(/^#pdf-page-(\d+)$/);
      if (hashMatch) {
        const target = parseInt(hashMatch[1], 10);
        if (target >= 1 && target <= numPages) {
          goToPage(target, 'auto');
        }
      } else {
        renderVisibleWindow();
      }

      // 异步构建目录大纲与缩略图
      void buildOutline();
      buildThumbs();
    } catch (err) {
      console.error('[hz-pdf] Failed to load PDF:', err);
      setStatus(
        'PDF LOAD FAILED',
        '文档加载受阻，请点击重试或直接打开原版 PDF 文件。',
        100,
        true,
      );
    }
  };

  retryBtn?.addEventListener('click', () => {
    void loadDocument();
  });

  void loadDocument();
}

export function initPdfReaders() {
  document.querySelectorAll<HTMLElement>('[data-pdf-reader]').forEach(mountReader);
}
