/**
 * HORIZON · spectrum.ts
 * /blog/ 光谱仪：光谱条与文章列表双向联动、谐波邻域联动、FLIP 排序动画、搜索（/ 快捷键 + 防抖）、
 * 标签筛选、URL 状态双向同步（返回/刷新不丢条件）、元数据预解析消除热路径重复 JSON/Date 解析。
 */
import { captureFlipRects, playFlipRects } from './motion';

type SortKey = 'newest' | 'oldest' | 'mass';

interface RowMeta {
  el: HTMLElement;
  id: string;
  ts: number;
  dayIndex: number;
  pos: number;
  mass: number;
  search: string;
  categories: string[];
  tags: string[];
}

export function initSpectrum() {
  const root = document.querySelector<HTMLElement>('[data-spectrum-root]');
  if (!root) return;

  const list = root.querySelector<HTMLElement>('[data-spec-list]');
  const rows = [...root.querySelectorAll<HTMLElement>('[data-post-row]')];
  const bars = [...root.querySelectorAll<HTMLElement>('[data-spec-bar]')];
  const readout = root.querySelector<HTMLElement>('[data-spec-readout]');
  const search = root.querySelector<HTMLInputElement>('[data-spec-search]');
  const countEl = root.querySelector<HTMLElement>('[data-spec-count]');
  const emptyEl = root.querySelector<HTMLElement>('[data-spec-empty]');
  const resetBtn = root.querySelector<HTMLButtonElement>('[data-spec-reset]');
  const catBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-spec-cat]')];
  const tagBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-spec-tag]')];
  const sortBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-spec-sort]')];
  if (!list) return;

  // 预解析行元数据，避免每次筛选/输入重复 Date.parse / JSON.parse
  const parseArr = (raw: string | undefined) => {
    try {
      const parsed = JSON.parse(raw || '[]');
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  };
  // 复用已输出的标题和摘要，避免把全文检索字段再嵌入 HTML。
  const metas: RowMeta[] = rows.map((el) => {
    const categories = parseArr(el.dataset.categories);
    const tags = parseArr(el.dataset.tags);
    const title = el.querySelector('.hz-row__link')?.textContent || '';
    const description = el.querySelector('.hz-row__desc')?.textContent || '';
    return {
      el, categories, tags,
      id: el.dataset.id || '',
      ts: Date.parse(el.dataset.date || '') || 0,
      dayIndex: Number(el.dataset.dayIndex || '0'),
      pos: Number(el.dataset.pos || '0'),
      mass: Number(el.dataset.mass || '0'),
      search: [title, description, ...categories, ...tags, el.dataset.format === 'pdf' ? 'pdf 文档' : '']
        .join(' ').toLowerCase(),
    };
  });

  const barMap = new Map(bars.map((b) => [b.dataset.id || '', b]));
  const rowMap = new Map(rows.map((r) => [r.dataset.id || '', r]));

  let activeCategory = 'all';
  let activeTag = 'all';
  let sortKey: SortKey = 'newest';
  let query = '';

  const params = new URLSearchParams(location.search);
  const initQ = params.get('q')?.trim() || '';
  const initCat = params.get('cat')?.trim() || '';
  const initTag = params.get('tag')?.trim() || '';
  const initSort = params.get('sort')?.trim() || '';
  if (initQ && search) {
    search.value = initQ;
    query = initQ.toLowerCase();
  }
  if (initCat && catBtns.some((b) => b.dataset.specCat === initCat)) {
    activeCategory = initCat;
  }
  if (initTag && tagBtns.some((b) => b.dataset.specTag === initTag)) {
    activeTag = initTag;
  }
  if (initSort === 'newest' || initSort === 'oldest' || initSort === 'mass') {
    sortKey = initSort;
  }

  const syncUrl = () => {
    const next = new URLSearchParams();
    const rawQ = search?.value.trim() || '';
    if (rawQ) next.set('q', rawQ);
    if (activeCategory !== 'all') next.set('cat', activeCategory);
    if (activeTag !== 'all') next.set('tag', activeTag);
    if (sortKey !== 'newest') next.set('sort', sortKey);
    const qs = next.toString();
    const nextUrl = `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`;
    if (nextUrl !== location.pathname + location.search + location.hash) {
      history.replaceState(null, '', nextUrl);
    }
  };

  const fmtMass = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

  const updateReadout = (id: string | null) => {
    if (!readout) return;
    if (!id) {
      readout.textContent = 'HOVER SPECTRAL LINE OR RECORD TO LOCK WAVELENGTH';
      return;
    }
    const row = rowMap.get(id);
    if (!row) return;
    const title = row.querySelector('.hz-row__link')?.textContent;
    const z = row.querySelector('.hz-row__z')?.textContent;
    readout.textContent = [row.dataset.lensLabel, title, row.dataset.mass + ' 字', z].join(' · ');
  };

  const barsWrap = root.querySelector<HTMLElement>('.hz-spec__bars');
  const indices = new Map(bars.map((bar, i) => [bar.dataset.id, i]));
  let linked: string | null = null;
  const highlight = (id: string, enabled: boolean) => {
    rowMap.get(id)?.classList.toggle('is-linked', enabled);
    const index = indices.get(id);
    if (index === undefined) return;
    bars[index].classList.toggle('is-linked', enabled);
    for (const distance of [1, 2]) {
      for (const i of [index - distance, index + distance]) {
        bars[i]?.classList.toggle('is-near-' + distance, enabled);
      }
    }
  };

  const linkPair = (id: string | null) => {
    if (linked === id) return;
    const bar = id ? barMap.get(id) : null;
    const cx = bar ? bar.offsetLeft + bar.offsetWidth / 2 : 0;
    if (linked) highlight(linked, false);
    if (id) highlight(id, true);
    linked = id;
    if (bar) barsWrap?.style.setProperty('--spec-x', cx.toFixed(1) + 'px');
    barsWrap?.style.setProperty('--spec-laser', bar ? '1' : '0');
    updateReadout(id);
  };

  // SSR 已按 newest 输出。只有切换排序方式才需要移动节点。
  let renderedSort: SortKey = 'newest';
  const apply = (animate = false, pushUrl = true) => {
    let shown = 0;
    let totalMass = 0;
    const firstRects = animate ? captureFlipRects(rows) : new Map<HTMLElement, DOMRect>();

    if (renderedSort !== sortKey) {
      metas.sort((a, b) => {
        if (sortKey === 'oldest') {
          return a.ts - b.ts || a.dayIndex - b.dayIndex || b.pos - a.pos;
        }
        if (sortKey === 'mass') {
          return b.mass - a.mass || b.ts - a.ts || a.pos - b.pos;
        }
        return b.ts - a.ts || b.dayIndex - a.dayIndex || a.pos - b.pos;
      });
      list.replaceChildren(...metas.map(({ el }) => el));
      renderedSort = sortKey;
    }

    for (const meta of metas) {
      const matchQ = !query || meta.search.includes(query);
      const matchCat = activeCategory === 'all'
        || (activeCategory === 'uncategorized'
          ? meta.categories.length === 0
          : meta.categories.includes(activeCategory));
      const matchTag = activeTag === 'all' || meta.tags.includes(activeTag);
      const ok = matchQ && matchCat && matchTag;

      if (meta.el.hidden === ok) meta.el.hidden = !ok;
      barMap.get(meta.id)?.classList.toggle('is-dimmed', !ok);

      if (ok) {
        shown += 1;
        totalMass += meta.mass;
      }
    }
    if (animate) playFlipRects(rows, firstRects, 360);

    if (countEl) {
      countEl.textContent = `${shown} / ${rows.length} RECORDS · ${fmtMass(totalMass)} CHARS`;
    }
    if (emptyEl) {
      emptyEl.hidden = shown > 0;
    }

    catBtns.forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.specCat === activeCategory));
    });
    tagBtns.forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.specTag === activeTag));
    });
    sortBtns.forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.specSort === sortKey));
    });

    if (pushUrl) syncUrl();
  };

  let searchTimer = 0;
  search?.addEventListener('input', () => {
    window.clearTimeout(searchTimer);
    const nextQ = search.value.trim().toLowerCase();
    if (!nextQ) {
      query = '';
      apply(false);
      return;
    }
    searchTimer = window.setTimeout(() => {
      query = nextQ;
      apply(false);
    }, 110);
  });

  catBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const clicked = btn.dataset.specCat || 'all';
      activeCategory = activeCategory === clicked && clicked !== 'all' ? 'all' : clicked;
      apply(true);
    });
  });

  tagBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const clicked = btn.dataset.specTag || 'all';
      activeTag = activeTag === clicked && clicked !== 'all' ? 'all' : clicked;
      apply(true);
    });
  });

  sortBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.specSort as SortKey;
      if (k === 'newest' || k === 'oldest' || k === 'mass') {
        if (k === sortKey) return;
        sortKey = k;
        apply(true);
      }
    });
  });

  resetBtn?.addEventListener('click', () => {
    window.clearTimeout(searchTimer);
    query = '';
    activeCategory = 'all';
    activeTag = 'all';
    if (search) search.value = '';
    apply(true);
    search?.focus();
  });

  bars.forEach((bar) => {
    const id = bar.dataset.id || '';
    bar.addEventListener('pointerenter', () => linkPair(id));
    bar.addEventListener('focus', () => linkPair(id));
    bar.addEventListener('pointerleave', () => linkPair(null));
    bar.addEventListener('blur', () => linkPair(null));
    bar.addEventListener('click', () => {
      const row = rowMap.get(id);
      if (!row) return;
      if (row.hidden) {
        window.clearTimeout(searchTimer);
        query = '';
        activeCategory = 'all';
        activeTag = 'all';
        if (search) search.value = '';
        apply(false);
      }
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      linkPair(id);
      row.querySelector<HTMLAnchorElement>('.hz-row__link')?.focus({ preventScroll: true });
    });
  });

  rows.forEach((row) => {
    const id = row.dataset.id || '';
    row.addEventListener('pointerenter', () => linkPair(id));
    row.addEventListener('pointerleave', () => linkPair(null));
  });

  document.addEventListener('keydown', (e) => {
    if (!search) return;
    if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const active = document.activeElement as HTMLElement | null;
      const tag = active?.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && !active?.isContentEditable) {
        e.preventDefault();
        search.focus();
        search.select();
      }
    } else if (e.key === 'Escape' && document.activeElement === search) {
      if (search.value) {
        window.clearTimeout(searchTimer);
        search.value = '';
        query = '';
        apply(false);
      } else {
        search.blur();
      }
    }
  });

  if (query || activeCategory !== 'all' || activeTag !== 'all' || sortKey !== 'newest') {
    apply(false, false);
  }
}

initSpectrum();
