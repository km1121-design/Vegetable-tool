/**
 * アプリのアイコン（public/icons/*.png）を作り直す。
 *   NODE_PATH=$(npm root -g) node scripts/icon/render.cjs
 * 元の絵は scripts/icon/icon.html（512px）。Playwright（Chromium）と、書体の読み込みにネットが要る。
 */
const { chromium } = require('playwright');
const path = require('path');

const SIZES = [
  ['icon-512.png', 512],
  ['icon-maskable-512.png', 512, '?maskable'],
  ['icon-192.png', 192],
  ['apple-touch-icon.png', 180],
  ['favicon-32.png', 32],
];

(async () => {
  const root = path.join(__dirname, '..', '..');
  const proxy = process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY } : undefined;
  const browser = await chromium.launch({ proxy });
  for (const [name, size, query = ''] of SIZES) {
    const page = await browser.newPage({ viewport: { width: 512, height: 512 }, deviceScaleFactor: size / 512, ignoreHTTPSErrors: true });
    await page.goto(`file://${path.join(__dirname, 'icon.html')}${query}`);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(800);
    await page.locator('#icon').screenshot({ path: path.join(root, 'public', 'icons', name) });
    await page.close();
  }
  await browser.close();
  console.log('public/icons を作り直しました');
})();
