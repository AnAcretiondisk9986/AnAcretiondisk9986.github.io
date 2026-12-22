import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';

// 在 astro preview 启动后运行，可传入自定义预览地址。
const base = process.argv[2] || 'http://localhost:4321/';
const browser = await puppeteer.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(6000);
  const visit = async (path) => {
    const response = await page.goto(new URL(path, base).href, { waitUntil: 'domcontentloaded' });
    assert.ok(response.ok() || response.status() === 304, path);
    await page.evaluate(() => document.fonts.ready);
  };
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await visit('/blog/');
  for (const width of [320, 360, 390, 430, 520, 521, 720, 900, 901, 1024, 1121, 1440]) {
    await page.setViewport({ width, height: 844, isMobile: true, hasTouch: true });
    const valid = await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const brand = rect('.hz-brand__name');
      const tools = rect('.hz-tools');
      const nav = rect('.hz-nav');
      return tools.right <= innerWidth && brand.right <= (nav.width ? nav.left : tools.left)
        && nav.right <= tools.left && document.documentElement.scrollWidth <= innerWidth
        && (innerWidth > 720 || rect('.hz-row').top < innerHeight);
    });
    assert.ok(valid, 'layout at ' + width);
  }
  console.log('layout OK');
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await page.tap('[data-cmdk-open]');
  await page.waitForSelector('#hz-cmdk[open]');
  await page.keyboard.press('Escape');
  await page.tap('[data-menu-open]');
  await page.waitForSelector('[data-menu-open][aria-expanded="true"]');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-menu-open][aria-expanded="false"]');
  await page.waitForSelector('[data-menu][hidden]');
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  await page.tap('[data-theme-toggle]');
  await page.waitForFunction(old => document.documentElement.dataset.theme !== old, {}, theme);
  console.log('controls OK');
  await visit('/blog/');
  await page.type('[data-spec-search]', 'zzzz-no-match-zzzz');
  await page.waitForSelector('[data-spec-empty]:not([hidden])');
  await page.click('[data-spec-reset]');
  await page.waitForSelector('[data-spec-empty][hidden]');
  await page.click('[data-spec-sort="mass"]');
  const sizes = await page.$$eval('[data-post-row]', rows => rows.map(r => Number(r.dataset.mass)));
  assert.deepEqual(sizes, [...sizes].sort((a,b) => b-a));
  await page.click('[data-spec-tag]:not([data-spec-tag="all"])');
  const count = () => page.$$eval('[data-post-row]:not([hidden])', rows => rows.length);
  const filtered = await count();
  assert.ok(filtered > 0 && filtered < sizes.length);
  await page.reload({ waitUntil: 'domcontentloaded' });
  assert.equal(await count(), filtered);
  await page.click('[data-spec-tag="all"]');
  await page.type('[data-spec-search]', 'windows');
  await page.waitForFunction(() => location.search.includes('q=windows'));
  assert.ok(await count() > 0 && await count() < sizes.length);
  const article = await page.$eval('[data-post-row]:not([hidden]) a', a => a.href);
  await visit(article);
  console.log('filter, sort, URL and article OK');
  await visit('/gallery/');
  await page.click('[data-gal-tab="journal"]');
  await page.waitForSelector('[data-gal-tab="journal"][aria-selected="true"]');
  for (const path of ['/academics/', '/schedule/', '/schedule/exams/', '/projects/']) {
    await visit(path);
    assert.equal(await page.$eval('.hz-search', el => getComputedStyle(el).display), 'flex', path);
  }
  await visit('/');
  await page.waitForSelector('[data-hero][data-disk-mode]');
  assert.deepEqual(errors, []);
  console.log('gallery, shared filters and home OK');
} finally {
  await browser.close();
}
