/*
 * 在真正的 Obsidian 裡驗證 HTML Highlighter。
 *
 * 用法：node test/e2e.mjs [一篇真實文章的路徑]
 *
 * 在系統暫存資料夾建立 vault 和 Obsidian 設定檔，另外開一個 Obsidian（不影響正在使用的那個），
 * 用 Chrome DevTools Protocol 送出真正的滑鼠和鍵盤事件，最後關閉並清掉暫存資料。
 * 任何一項失敗就以非零的狀態碼結束。只能在 Windows 執行。
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OBSIDIAN_EXE = path.join(process.env.LOCALAPPDATA, 'Programs', 'Obsidian', 'Obsidian.exe');
const OBSIDIAN_DATA = path.join(process.env.APPDATA, 'obsidian');
const articlePath = process.argv[2];

/* ---------- 測試用的 vault ---------- */

const PASSAGE = '四元數用四個數字表示旋轉，the unit quaternion never hits gimbal lock，插值也很平滑。';
const REWRAPPED_PASSAGE = PASSAGE.replace('unit quaternion', 'unit\n      quaternion').replace('gimbal lock', 'gimbal\n lock');
const FIND_WORD = 'Pineapple';
const FIND_COUNT = 7;
// 比外掛延後存檔的時間長，用來確認「沒有寫入」。
const SAVE_WAIT_MS = 800;

function fixture({ intro = '開頭的段落。', passage = PASSAGE, css = '' } = {}) {
  const sections = Array.from({ length: 40 }, (_, i) => {
    const word = i < FIND_COUNT ? (i % 2 ? FIND_WORD : FIND_WORD.toLowerCase()) : 'apple';
    return `<h2 id="s-${i}">第 ${i} 節</h2><p>這是第 ${i} 節的說明 ${word}，${'內容寫得長一點，換行後才有足夠的高度。'.repeat(6)}</p>`;
  });
  return `<!DOCTYPE html>
<html lang="zh-Hant-TW"><head><meta charset="utf-8"><title>測試文章</title>
<style>
html { scroll-behavior: smooth }
body { margin: 0 auto; max-width: 640px; padding: 24px; font: 16px/1.8 sans-serif; background: #fff; color: #111 }
@media (prefers-color-scheme: dark) { body { background: #111; color: #eee } }
${css}
</style></head>
<body>
<h1>測試文章</h1>
<p id="intro">${intro}</p>
<p id="passage">${passage}</p>
<p id="inline">目前的旋轉角是 <b id="angle">30.0</b> 度，向量會跟著轉動。</p>
<p id="rewritten">誤差是 <b>1.50</b> 公尺，收斂了 <b>3</b> 次。</p>
<p><input id="slider" type="range" min="0" max="90" value="30" style="width:300px"></p>
<p><a id="jump" href="#s-30">跳到第 30 節</a>　<a id="other" href="other.html">另一篇</a></p>
<p hidden>這段沒有顯示 ${FIND_WORD}</p>
${sections.join('\n')}
<script>
document.documentElement.dataset.script = 'ran';
const slider = document.getElementById('slider');
slider.addEventListener('input', () => {
  document.getElementById('angle').textContent = (+slider.value).toFixed(1);
  document.getElementById('rewritten').innerHTML = '誤差是 <b>' + (slider.value / 20).toFixed(2) + '</b> 公尺，收斂了 <b>' + slider.value + '</b> 次。';
});
</script>
</body></html>`;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'html-reader-e2e-'));
const vault = path.join(root, 'vault');
const profile = path.join(root, 'profile');
const installedPlugin = path.join(vault, '.obsidian', 'plugins', 'html-highlighter');
const vaultFile = (name) => path.join(vault, ...name.split('/'));
const writeVaultFile = (name, content) => {
  fs.mkdirSync(path.dirname(vaultFile(name)), { recursive: true });
  fs.writeFileSync(vaultFile(name), content);
};

function buildVault() {
  fs.mkdirSync(installedPlugin, { recursive: true });
  for (const name of ['manifest.json', 'main.js', 'styles.css']) {
    fs.copyFileSync(path.join(PLUGIN_DIR, name), path.join(installedPlugin, name));
  }
  for (const name of ['article', 'other', 'mark', 'edit', 'embedded', 'dynamic', 'find', 'links', 'folder/rename']) {
    writeVaultFile(`${name}.html`, fixture());
  }
  // 段落自己限寬，這種寫法很常見。圖片旁的說明框是刻意設定的寬度，要保留。
  writeVaultFile(
    'wide.html',
    fixture({ css: 'p { max-width: 20em } .figure { max-width: 200px }' }).replace(
      '<h1>',
      '<div class="figure"><img alt="圖" width="100" height="50">圖片說明</div><h1>',
    ),
  );
  writeVaultFile('note.md', '上面\n\n![[embedded.html|x700]]\n\n下面\n');
  writeVaultFile('sizes.md', '![[other.html|600x300]]\n\n![[other.html]]\n\n![[other.html#s-20|x200]]\n');
  writeVaultFile('long.md', `![[embedded.html|x700]]\n\n${'一段文字\n\n'.repeat(400)}`);
  if (articlePath) fs.copyFileSync(articlePath, vaultFile('real.html'));

  fs.mkdirSync(profile);
  const vaults = { '0123456789abcdef': { path: vault, ts: Date.now(), open: true } };
  fs.writeFileSync(path.join(profile, 'obsidian.json'), JSON.stringify({ vaults }));
  // 安裝程式附的版本比較舊，複製使用者正在用的那一版。
  const [newest] = fs
    .readdirSync(OBSIDIAN_DATA)
    .filter((name) => /^obsidian-.*\.asar$/.test(name))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  if (newest) fs.copyFileSync(path.join(OBSIDIAN_DATA, newest), path.join(profile, newest));
}

const SIDECAR_SUFFIX = '.highlights.json';

/** vault 裡所有標記檔的內容：文章路徑 -> 標記。外掛延後存檔，所以要等到符合條件為止。 */
async function waitForData(description, predicate) {
  return waitFor(`標記檔：${description}`, () => {
    let all;
    try {
      const sidecars = fs
        .readdirSync(vault, { recursive: true })
        .map((name) => name.replaceAll('\\', '/'))
        .filter((name) => name.endsWith(SIDECAR_SUFFIX) && !name.startsWith('.obsidian/'));
      all = Object.fromEntries(
        sidecars.map((name) => [
          name.slice(0, -SIDECAR_SUFFIX.length),
          JSON.parse(fs.readFileSync(vaultFile(name), 'utf8')).highlights,
        ]),
      );
    } catch {
      // 檔案寫到一半，或剛好被刪除
      return null;
    }
    return predicate(all) ? all : null;
  });
}

/** data.json 裡的設定。 */
async function waitForSettings(description, predicate) {
  const file = path.join(installedPlugin, 'data.json');
  return waitFor(`data.json：${description}`, () => {
    if (!fs.existsSync(file)) return null;
    const { settings } = JSON.parse(fs.readFileSync(file, 'utf8') || '{}');
    return predicate(settings ?? {});
  });
}

/* ---------- 操作 Obsidian ---------- */

async function waitFor(description, probe, timeout = 8000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = await probe();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`等不到：${description}`);
    await sleep(50);
  }
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** 用 CDP 控制一個 Obsidian 視窗。 */
class Page {
  static async connect(port) {
    const target = await waitFor(
      'Obsidian 視窗',
      async () => {
        const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json(), () => []);
        return targets.find((t) => t.type === 'page' && t.url.startsWith('app://obsidian.md'));
      },
      60000,
    );
    const page = new Page();
    page.errors = [];
    page.pending = new Map();
    page.socket = new WebSocket(target.webSocketDebuggerUrl);
    page.socket.addEventListener('message', ({ data }) => page.receive(JSON.parse(data)));
    // Obsidian 中途關閉時，還在等的指令不會有回應，要讓它們失敗，才走得到清理的步驟。
    page.socket.addEventListener('close', () => {
      for (const { reject } of page.pending.values()) reject(new Error('Obsidian 已經關閉'));
      page.pending.clear();
    });
    await new Promise((resolve) => page.socket.addEventListener('open', resolve, { once: true }));
    await page.send('Runtime.enable');
    // 測試視窗可能被別的視窗擋住，要讓網頁以為自己有焦點。
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    return page;
  }

  receive({ id, result, error, method, params }) {
    if (id) {
      const { resolve, reject } = this.pending.get(id);
      this.pending.delete(id);
      if (error) reject(new Error(error.message));
      else resolve(result);
    } else if (method === 'Runtime.exceptionThrown') {
      const { exception, text } = params.exceptionDetails;
      this.errors.push(exception?.description ?? text);
    } else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
      this.errors.push(params.args.map((arg) => arg.description ?? arg.value).join(' '));
    }
  }

  send(method, params = {}) {
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Obsidian 已經關閉'));
    return new Promise((resolve, reject) => {
      const id = (this.lastId = (this.lastId ?? 0) + 1);
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /** 在 Obsidian 裡執行函式。參數和回傳值都要能轉成 JSON。 */
  async run(fn, ...args) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression: `(${fn})(${args.map((arg) => JSON.stringify(arg) ?? 'undefined').join(', ')})`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  mouse(type, { x, y }, options = {}) {
    return this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...options });
  }

  async click(point) {
    await this.mouse('mouseMoved', point, { button: 'none' });
    await this.mouse('mousePressed', point);
    await this.mouse('mouseReleased', point);
  }

  async drag(from, to) {
    await this.mouse('mouseMoved', from, { button: 'none' });
    await this.mouse('mousePressed', from);
    await this.mouse('mouseMoved', { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }, { buttons: 1 });
    await this.mouse('mouseMoved', to, { buttons: 1 });
    await this.mouse('mouseReleased', to);
  }

  async press(key, { ctrl = false } = {}) {
    const code = key.length === 1 ? `Key${key.toUpperCase()}` : key;
    const windowsVirtualKeyCode = { Enter: 13, Escape: 27 }[key] ?? key.toUpperCase().charCodeAt(0);
    const event = { key, code, windowsVirtualKeyCode, modifiers: ctrl ? 2 : 0 };
    const text = key === 'Enter' ? '\r' : undefined;
    await this.send('Input.dispatchKeyEvent', { ...event, type: text ? 'keyDown' : 'rawKeyDown', text });
    await this.send('Input.dispatchKeyEvent', { ...event, type: 'keyUp' });
  }

  type(text) {
    return this.send('Input.insertText', { text });
  }
}

/** 注入 Obsidian 的輔助函式。只觀察畫面和 DOM，不呼叫外掛的內部方法。 */
function installHelpers() {
  const frames = () => Array.from(document.querySelectorAll('.html-reader-frame > iframe'));
  window.t = {
    /** 顯示中的第 n 個 iframe */
    frame: (n = 0) => frames().filter((iframe) => iframe.clientHeight > 0)[n],
    async open(name, { newTab = false, subpath } = {}) {
      const leaf = app.workspace.getLeaf(newTab ? 'tab' : false);
      await leaf.openFile(app.vault.getFileByPath(name), { active: true, eState: subpath ? { subpath } : undefined });
    },
    /** 每項檢查都從一個空白分頁開始，前一項失敗才不會影響後面。 */
    async closeAll() {
      const leaves = [];
      // 回呼函式傳回真值會讓 Obsidian 停止走訪，所以不能直接傳回 push 的結果。
      app.workspace.iterateRootLeaves((leaf) => {
        leaves.push(leaf);
      });
      for (const leaf of leaves.slice(1)) leaf.detach();
      await leaves[0].setViewState({ type: 'empty' });
    },
    /** 畫面上被某個 Highlight 塗色的文字，連續空白壓成一個空格 */
    painted: (name, n = 0) =>
      Array.from(t.frame(n)?.contentWindow.CSS.highlights.get(name) ?? [], (range) =>
        range.toString().replace(/\s+/g, ' '),
      ),
    paintedCount: (n = 0) => t.frame(n)?.contentWindow.CSS.highlights.size,
    /** iframe 裡的矩形換算成視窗座標 */
    toWindow(rect, n) {
      const offset = t.frame(n).getBoundingClientRect();
      return { left: rect.left + offset.left, right: rect.right + offset.left, y: rect.top + offset.top + rect.height / 2 };
    },
    /** 選取 selector 裡全部文字時，滑鼠要從哪裡拖到哪裡 */
    dragPoints(selector, n = 0) {
      const doc = t.frame(n).contentDocument;
      doc.getSelection().removeAllRanges();
      const element = doc.querySelector(selector);
      element.scrollIntoView({ block: 'center', behavior: 'instant' });
      const walker = doc.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const texts = [];
      while (walker.nextNode()) if (walker.currentNode.data.trim()) texts.push(walker.currentNode);
      const rectOf = (node, offset) => {
        const range = doc.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + 1);
        return t.toWindow(range.getBoundingClientRect(), n);
      };
      const first = texts[0];
      const last = texts.at(-1);
      const from = rectOf(first, first.data.search(/\S/));
      const to = rectOf(last, last.data.trimEnd().length - 1);
      return { from: { x: from.left + 1, y: from.y }, to: { x: to.right - 1, y: to.y } };
    },
    isSelected(selector, n) {
      const doc = t.frame(n).contentDocument;
      const compact = (text) => text.replace(/\s/g, '');
      return compact(doc.getSelection().toString()) === compact(doc.querySelector(selector).textContent);
    },
    /** 第 n 個 iframe 裡的元素中心。省略 n 代表 iframe 外面、顯示中的元素，沒有則為 null。 */
    centerOf(selector, n) {
      if (n === undefined) {
        const rect = Array.from(document.querySelectorAll(selector), (el) => el.getBoundingClientRect()).find((r) => r.width > 0);
        return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null;
      }
      const element = t.frame(n).contentDocument.querySelector(selector);
      element.scrollIntoView({ block: 'center', behavior: 'instant' });
      const { left, right, y } = t.toWindow(element.getBoundingClientRect(), n);
      return { x: (left + right) / 2, y };
    },
    scrollTop: () => t.frame().contentDocument.scrollingElement.scrollTop,
    topOf: (selector) => t.frame().contentDocument.querySelector(selector).getBoundingClientRect().top,
  };
}

/** @type {Page} */
let page;

const painted = (color, n = 0) => page.run((name, n) => t.painted(name, n), `hr-${color}`, n);

const waitForPainted = (color, texts, n = 0) =>
  waitFor(`${color} 標記塗在「${texts.join('」「')}」`, async () => {
    const actual = await painted(color, n);
    return JSON.stringify(actual) === JSON.stringify(texts);
  });

/** 開啟檔案，等到文章載入完、外掛的功能也掛上去。 */
async function open(name, options) {
  await page.run((name, options) => t.open(name, options), name, options);
  await waitForArticle();
}

const waitForArticle = (n = 0) =>
  waitFor('文章載入', () =>
    page.run((n) => {
      const doc = t.frame(n)?.contentDocument;
      // 全寬的 <style> 是外掛最後加進去的，看到它就代表功能都掛上去了。
      return doc?.URL === 'about:srcdoc' && doc.readyState === 'complete' && doc.head.lastChild.textContent.includes('data-hr-wide');
    }, n),
  );

const waitForPoint = (selector, n) =>
  waitFor(`${selector} 顯示`, () => page.run((selector, n) => t.centerOf(selector, n), selector, n));

async function clickOn(selector, n) {
  let point = await waitForPoint(selector, n);
  if (n !== undefined) {
    // centerOf 會捲動文章，回復閱讀位置也會，而捲動事件會收起工具列。等位置不再變動才點。
    await waitFor(`${selector} 停止捲動`, async () => {
      await page.run(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const next = await page.run((selector, n) => t.centerOf(selector, n), selector, n);
      const isStill = next.x === point.x && next.y === point.y;
      point = next;
      return isStill;
    });
  }
  await page.click(point);
}

const dot = (color) => `.html-reader-toolbar .html-reader-dot[data-color="${color}"]`;

/** 用滑鼠拖曳選取，再點工具列的顏色。 */
async function highlight(selector, color, n = 0) {
  // 使用者的滑鼠剛好移過測試視窗時，會打斷模擬的拖曳。沒有選到整段文字就重拖一次。
  await waitFor(`選取 ${selector}`, async () => {
    const { from, to } = await page.run((selector, n) => t.dragPoints(selector, n), selector, n);
    await page.drag(from, to);
    return page.run((selector, n) => t.isSelected(selector, n), selector, n);
  });
  await clickOn(dot(color));
}

/* ---------- 檢查 ---------- */

const results = [];

async function check(name, run) {
  try {
    await page.run(() => t.closeAll());
    const note = await run();
    results.push(true);
    console.log(`PASS  ${name}${note ? `（${note}）` : ''}`);
  } catch (error) {
    results.push(false);
    console.log(`FAIL  ${name}\n      ${error.stack.split('\n').slice(0, 6).join('\n      ')}`);
  }
}

async function runChecks() {
  await check('1. 載入外掛沒有錯誤，HTML 用 html-reader 開啟、填滿分頁、執行文章的程式', async () => {
    await page.run(async () => {
      await app.plugins.setEnable(true);
      await app.plugins.enablePluginAndSave('html-highlighter');
    });
    await open('article.html');
    const state = await page.run(() => {
      const { view } = app.workspace.activeLeaf;
      const content = view.containerEl.querySelector('.view-content').getBoundingClientRect();
      const frame = t.frame().getBoundingClientRect();
      const doc = t.frame().contentDocument;
      return {
        type: view.getViewType(),
        gaps: ['left', 'top', 'right', 'bottom'].map((side) => Math.abs(content[side] - frame[side])),
        height: frame.height,
        text: doc.body.innerText,
        script: doc.documentElement.dataset.script,
      };
    });
    assert.equal(state.type, 'html-reader');
    assert.ok(Math.max(...state.gaps) <= 1 && state.height > 300, `iframe 沒有填滿分頁：${JSON.stringify(state)}`);
    assert.ok(state.text.includes(PASSAGE), '看不到文章的內文');
    assert.equal(state.script, 'ran');
    assert.deepEqual(page.errors, []);
  });

  await check('2. 切換 Obsidian 的深淺色，文章的 prefers-color-scheme 跟著變', async () => {
    await open('article.html');
    const isDark = () => page.run(() => t.frame().contentWindow.matchMedia('(prefers-color-scheme: dark)').matches);
    for (const [theme, expected] of [['obsidian', true], ['moonstone', false], ['obsidian', true]]) {
      await page.run((theme) => app.changeTheme(theme), theme);
      await waitFor(`prefers-color-scheme: dark 是 ${expected}`, async () => (await isDark()) === expected);
    }
  });

  await check('3. 閱讀位置：同分頁換檔案、切換分頁、關閉重開都回到原位，#id 優先', async () => {
    await open('article.html');
    const target = 2345;
    const assertRestored = async (when) => {
      await waitFor(`${when}回到原位`, async () => Math.abs((await page.run(() => t.scrollTop())) - target) <= 2);
      await sleep(200);
      const top = await page.run(() => t.scrollTop());
      assert.ok(Math.abs(top - target) <= 2, `${when}停在 ${top}，應該是 ${target}`);
    };
    await page.run((top) => t.frame().contentWindow.scrollTo({ top, behavior: 'instant' }), target);
    await sleep(100);

    await open('other.html');
    assert.equal(await page.run(() => t.scrollTop()), 0, '另一個檔案應該從頂端開始');
    await open('article.html');
    await assertRestored('同分頁換檔案後');

    await page.run(() => {
      window.articleLeaf = app.workspace.activeLeaf;
    });
    await open('other.html', { newTab: true });
    await page.run(() => app.workspace.setActiveLeaf(window.articleLeaf, { focus: true }));
    await assertRestored('切換分頁後');

    await page.run(() => window.articleLeaf.detach());
    await open('article.html', { newTab: true });
    await assertRestored('關閉重開後');

    await open('other.html');
    await open('article.html', { subpath: '#s-10' });
    await waitFor('捲到 #s-10', async () => Math.abs(await page.run(() => t.topOf('#s-10'))) <= 2);
    await open('article.html', { subpath: '#第 12 節' });
    await waitFor('捲到標題文字「第 12 節」', async () => Math.abs(await page.run(() => t.topOf('#s-12'))) <= 2);
  });

  await check('4. 標記：拖曳選取後點顏色、存檔、重新載入外掛、改色、刪除', async () => {
    await open('mark.html');
    await highlight('#passage', 'yellow');
    await waitForPainted('yellow', [PASSAGE]);
    const { 'mark.html': saved } = await waitForData('有一筆標記', (all) => all['mark.html']?.length === 1);
    assert.equal(saved[0].text, PASSAGE);
    assert.equal(saved[0].color, 'yellow');
    assert.ok(await page.run(() => t.frame().contentWindow.getSelection().isCollapsed), '標記後應該取消選取');
    assert.equal(await page.run((s) => t.centerOf(s), dot('yellow')), null, '標記後應該收起工具列');

    await page.run(async () => {
      await app.plugins.disablePlugin('html-highlighter');
      await app.plugins.enablePlugin('html-highlighter');
    });
    await open('mark.html');
    await waitForPainted('yellow', [PASSAGE]);

    await clickOn('#passage', 0);
    await clickOn(dot('blue'));
    await waitForPainted('blue', [PASSAGE]);
    assert.deepEqual(await painted('yellow'), []);
    await waitForData('改成藍色', (all) => all['mark.html']?.[0].color === 'blue');

    await clickOn('#passage', 0);
    await waitForPoint(`${dot('blue')}[aria-pressed="true"]`);
    await page.press('Escape');
    assert.equal(await page.run((s) => t.centerOf(s), dot('blue')), null, 'Escape 應該收起工具列');

    await clickOn('#passage', 0);
    await clickOn('.html-reader-delete');
    await waitFor('沒有任何標記', async () => (await page.run(() => t.paintedCount())) === 0);
    await waitForData('沒有標記', (all) => Object.keys(all).length === 0);
  });

  await check('5. 檔案在外部修改後自動重載，標記和閱讀位置還在；原文不見時列為找不到', async () => {
    await open('edit.html');
    await highlight('#passage', 'green');
    await waitForPainted('green', [PASSAGE]);
    await waitForData('有標記', (all) => all['edit.html']?.length === 1);
    await page.run(() => {
      t.frame().contentDocument.querySelector('#s-20').scrollIntoView({ behavior: 'instant' });
    });
    await sleep(100);

    const waitForReload = (text) =>
      waitFor('自動重載', () => page.run((text) => t.frame()?.contentDocument?.querySelector('#intro')?.textContent === text, text));
    const intro = '新增的內容讓後面的段落往下移。'.repeat(20);
    writeVaultFile('edit.html', fixture({ intro, passage: REWRAPPED_PASSAGE }));
    await waitForReload(intro);
    await waitForArticle();
    await waitForPainted('green', [PASSAGE]);
    const top = await page.run(() => t.topOf('#s-20'));
    assert.ok(Math.abs(top) <= 2, `重載後第 20 節應該還在視窗頂端，實際在 ${top}`);

    writeVaultFile('edit.html', fixture({ passage: '這一段改寫成完全不同的內容。' }));
    await waitForReload('開頭的段落。');
    await waitForArticle();
    assert.equal(await page.run(() => t.paintedCount()), 0, '原文不見了，不該塗色');
    await clickOn('.workspace-leaf.mod-active .view-action[aria-label="標記清單"]');
    const item = await waitFor('標記清單', () =>
      page.run(() => document.querySelector('.prompt .suggestion-item')?.innerText),
    );
    assert.ok(item.includes(PASSAGE) && item.includes('找不到'), `清單內容是「${item}」`);
    await page.press('Escape');

    writeVaultFile('edit.html', fixture());
    await waitForPainted('green', [PASSAGE]);
    await page.run(() => app.commands.executeCommandById('html-highlighter:show-highlights'));
    await waitFor('標記清單', () => page.run(() => document.querySelector('.prompt .suggestion-item')?.innerText));
    await page.press('Enter');
    const isCentered = () =>
      page.run(() => {
        const { innerHeight } = t.frame().contentWindow;
        const rect = t.frame().contentDocument.querySelector('#passage').getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= innerHeight;
      });
    await waitFor('選取清單項目後捲到標記', isCentered);
    assert.deepEqual(await painted('flash'), [PASSAGE]);
  });

  await check('6. 分頁和筆記內嵌同一個檔案：標記互相同步，|x700 的高度是 700px', async () => {
    await open('embedded.html');
    await page.run(async () => {
      const leaf = app.workspace.getLeaf('split', 'vertical');
      await leaf.openFile(app.vault.getFileByPath('note.md'), { state: { mode: 'preview' } });
      window.noteLeaf = leaf;
    });
    await waitForArticle(1);
    const embedHeight = () => page.run(() => t.frame(1).closest('.html-reader-embed').getBoundingClientRect().height);
    assert.equal(await embedHeight(), 700);

    await highlight('#passage', 'pink', 0);
    await waitForPainted('pink', [PASSAGE], 0);
    await waitForPainted('pink', [PASSAGE], 1);
    await highlight('#inline', 'blue', 1);
    await waitForPainted('blue', ['目前的旋轉角是 30.0 度，向量會跟著轉動。'], 1);
    await waitForPainted('blue', ['目前的旋轉角是 30.0 度，向量會跟著轉動。'], 0);

    await page.run(() => window.noteLeaf.setViewState({ type: 'markdown', state: { file: 'note.md', mode: 'source', source: false } }));
    await waitForArticle(1);
    await waitFor('Live Preview 的高度是 700px', async () => (await embedHeight()) === 700);
    await waitForPainted('pink', [PASSAGE], 1);

    // 筆記捲遠時，Obsidian 會移除 iframe。這段期間新增的標記，捲回來後也要看得到。
    await page.run(() => window.noteLeaf.openFile(app.vault.getFileByPath('long.md'), { state: { mode: 'preview' } }));
    await waitForArticle(1);
    const scrollNote = (line) => page.run((line) => window.noteLeaf.view.previewMode.applyScroll(line), line);
    await scrollNote(300);
    await waitFor('內嵌的 iframe 被移除', () => page.run(() => !t.frame(1)));
    await highlight('#rewritten', 'green', 0);
    await waitForPainted('green', ['誤差是 1.50 公尺，收斂了 3 次。'], 0);
    await scrollNote(0);
    await waitForArticle(1);
    await waitForPainted('green', ['誤差是 1.50 公尺，收斂了 3 次。'], 1);

    await page.run(() => window.noteLeaf.openFile(app.vault.getFileByPath('sizes.md'), { state: { mode: 'preview' } }));
    await waitForArticle(3);
    const sizes = await page.run(() =>
      [1, 2, 3].map((n) => {
        const el = t.frame(n).closest('.html-reader-embed');
        const { width, height } = el.getBoundingClientRect();
        return { width, height, isFullWidth: Math.abs(width - el.parentElement.clientWidth) <= 1 };
      }),
    );
    assert.equal(sizes[0].height, 300);
    assert.ok(sizes[0].width <= 600, `600x300 的寬度是 ${sizes[0].width}`);
    assert.ok(sizes[1].height === 400 && sizes[1].isFullWidth, `預設尺寸是 ${JSON.stringify(sizes[1])}`);
    assert.equal(sizes[2].height, 200);
    const top = await page.run(() => t.frame(3).contentDocument.querySelector('#s-20').getBoundingClientRect().top);
    assert.ok(Math.abs(top) <= 2, `![[other.html#s-20]] 應該停在第 20 節，實際在 ${top}`);
  });

  await check('7. 滑桿改寫標記裡的數字後，整句仍然有標記', async () => {
    await open('dynamic.html');
    await highlight('#inline', 'yellow');
    await highlight('#rewritten', 'green');
    await waitForPainted('yellow', ['目前的旋轉角是 30.0 度，向量會跟著轉動。']);
    await waitForPainted('green', ['誤差是 1.50 公尺，收斂了 3 次。']);
    await clickOn('#slider', 0);
    const value = await page.run(() => +t.frame().contentDocument.querySelector('#slider').value);
    assert.notEqual(value, 30, '滑桿的值應該改變');
    await waitForPainted('yellow', [`目前的旋轉角是 ${value.toFixed(1)} 度，向量會跟著轉動。`]);
    await waitForPainted('green', [`誤差是 ${(value / 20).toFixed(2)} 公尺，收斂了 ${value} 次。`]);
  });

  await check('8. 尋找：Ctrl+F 開啟、顯示數量、Enter 前進、Escape 關閉並清除', async () => {
    await open('find.html');
    await clickOn('#intro', 0);
    await page.press('f', { ctrl: true });
    await waitForPoint('.html-reader-find input');
    await page.type(FIND_WORD.toUpperCase());
    const count = () => page.run(() => document.querySelector('.html-reader-find-count').textContent);
    await waitFor(`計數是 1 / ${FIND_COUNT}`, async () => (await count()) === `1 / ${FIND_COUNT}`);
    assert.equal((await painted('find')).length, FIND_COUNT);
    assert.deepEqual(await painted('find-current'), [FIND_WORD.toLowerCase()]);
    await page.press('Enter');
    assert.equal(await count(), `2 / ${FIND_COUNT}`);
    assert.deepEqual(await painted('find-current'), [FIND_WORD]);
    const isInView = await page.run(() => {
      const [range] = t.frame().contentWindow.CSS.highlights.get('hr-find-current');
      const rect = range.getBoundingClientRect();
      const middle = t.frame().contentWindow.innerHeight / 2;
      return Math.abs(rect.top + rect.height / 2 - middle) <= 2;
    });
    assert.ok(isInView, '目前的結果應該捲到視窗中央');

    await page.press('Escape');
    assert.equal(await page.run(() => t.centerOf('.html-reader-find')), null, 'Escape 應該關閉尋找列');
    assert.deepEqual([await painted('find'), await painted('find-current')], [[], []]);
    assert.ok(await page.run(() => document.activeElement === t.frame()), '焦點應該回到文章');

    await open('other.html', { newTab: true });
    await page.press('f', { ctrl: true });
    await waitForPoint('.html-reader-find input');
    await page.press('Escape');

    await page.run(() => app.workspace.getLeaf('split').openFile(app.vault.getFileByPath('find.html')));
    await waitForArticle(1);
    await clickOn('#intro', 0);
    await page.run(() => app.commands.executeCommandById('html-highlighter:find'));
    await waitForPoint('.html-reader-find input');
    const isInClickedTab = await page.run(() => t.frame(0).parentElement.contains(document.activeElement));
    assert.ok(isInClickedTab, '分割畫面時，尋找應該作用在剛點過的文章');
  });

  await check('9. 文章裡的 #連結在 iframe 內捲動，指向 vault 檔案的連結在 Obsidian 開啟', async () => {
    await open('links.html');
    await clickOn('#jump', 0);
    await waitFor('捲到第 30 節', async () => Math.abs(await page.run(() => t.topOf('#s-30'))) <= 2);
    const state = await page.run(() => ({
      url: t.frame().contentDocument.URL,
      hasText: t.frame().contentDocument.body.innerText.includes('第 30 節'),
    }));
    assert.deepEqual(state, { url: 'about:srcdoc', hasText: true });
    await clickOn('#other', 0);
    await waitFor('開啟 other.html', () => page.run(() => app.workspace.getActiveFile()?.path === 'other.html'));

    await page.run(() => app.workspace.activeLeaf.openFile(app.vault.getFileByPath('note.md'), { state: { mode: 'preview' } }));
    await waitForArticle();
    await clickOn('#jump', 0);
    await waitFor('內嵌的文章捲到第 30 節', async () => Math.abs(await page.run(() => t.topOf('#s-30'))) <= 2);
    assert.equal(await page.run(() => app.workspace.getActiveFile().path), 'note.md', '應該留在筆記裡捲動，不是另外開檔案');
  });

  await check('10. 在 Obsidian 裡改檔名或資料夾名稱，標記跟著新的路徑', async () => {
    await open('folder/rename.html');
    await highlight('#passage', 'yellow');
    const { 'folder/rename.html': before } = await waitForData('有標記', (all) => all['folder/rename.html']?.length === 1);

    await page.run(() => app.fileManager.renameFile(app.vault.getFileByPath('folder/rename.html'), 'folder/renamed.html'));
    let all = await waitForData('新檔名', (all) => all['folder/renamed.html']);
    assert.deepEqual(all['folder/renamed.html'], before);
    assert.ok(!('folder/rename.html' in all), '舊檔名的標記檔應該刪除');

    await page.run(() => app.fileManager.renameFile(app.vault.getFolderByPath('folder'), 'moved'));
    all = await waitForData('新資料夾名稱', (all) => all['moved/renamed.html']);
    assert.deepEqual(all['moved/renamed.html'], before);
    assert.ok(!('folder/renamed.html' in all), '舊資料夾不該留下標記檔');
    assert.deepEqual(await painted('yellow'), [PASSAGE], '開著的分頁應該還看得到標記');
  });

  await check('11. 全寬：預設拿掉文章的寬度上限，切換時標記和閱讀位置還在，設定存進 data.json', async () => {
    await open('wide.html');
    const layout = () =>
      page.run(() => {
        const doc = t.frame().contentDocument;
        return {
          maxWidth: doc.defaultView.getComputedStyle(doc.body).maxWidth,
          body: doc.body.getBoundingClientRect().width,
          passage: doc.querySelector('#passage').getBoundingClientRect().width,
          content: doc.body.clientWidth - parseFloat(doc.defaultView.getComputedStyle(doc.body).paddingLeft) * 2,
          figure: doc.defaultView.getComputedStyle(doc.querySelector('.figure')).maxWidth,
          view: doc.documentElement.clientWidth,
          pressed: document.querySelector('.workspace-leaf.mod-active .view-action[aria-pressed]')?.getAttribute('aria-pressed'),
        };
      });
    let state = await layout();
    assert.equal(state.maxWidth, 'none', `全寬時 body 的 max-width 是 ${state.maxWidth}`);
    assert.ok(Math.abs(state.body - state.view) <= 1, `全寬時 body 寬 ${state.body}，視窗寬 ${state.view}`);
    assert.ok(Math.abs(state.passage - state.content) <= 1, `全寬時段落寬 ${state.passage}，內文區寬 ${state.content}`);
    assert.equal(state.figure, '200px', '有圖片的區塊應該保留原本的寬度');
    assert.equal(state.pressed, 'true');

    await highlight('#passage', 'yellow');
    await waitForPainted('yellow', [PASSAGE]);
    await page.run(() => t.frame().contentDocument.querySelector('#s-20').scrollIntoView({ behavior: 'instant' }));
    await sleep(100);

    await clickOn('.workspace-leaf.mod-active .view-action[aria-pressed]');
    await waitFor('關閉全寬', async () => (await layout()).maxWidth === '640px');
    state = await layout();
    assert.ok(state.body <= 640 + 48 + 1, `關閉全寬後 body 寬 ${state.body}`);
    assert.ok(state.passage <= 20 * 16 + 1, `關閉全寬後段落寬 ${state.passage}`);
    assert.equal(state.pressed, 'false');
    const top = await page.run(() => t.topOf('#s-20'));
    assert.ok(Math.abs(top) <= 2, `切換後第 20 節應該還在視窗頂端，實際在 ${top}`);
    assert.deepEqual(await painted('yellow'), [PASSAGE]);
    await waitForSettings('fullWidth 是 false', (settings) => settings.fullWidth === false);
    await waitForData('標記沒有被設定蓋掉', (all) => all['wide.html']?.length === 1);

    await page.run(() => app.commands.executeCommandById('html-highlighter:toggle-full-width'));
    await waitFor('開啟全寬', async () => (await layout()).maxWidth === 'none');
    await waitForSettings('fullWidth 是 true', (settings) => settings.fullWidth === true);

    // 舊版的 data.json 沒有 settings，要照樣載入、預設全寬。
    const dataFile = path.join(installedPlugin, 'data.json');
    await page.run(() => app.plugins.disablePlugin('html-highlighter'));
    fs.writeFileSync(dataFile, JSON.stringify({ version: 1, highlights: {} }));
    await page.run(() => app.plugins.enablePlugin('html-highlighter'));
    await open('wide.html');
    assert.equal((await layout()).maxWidth, 'none', '舊版 data.json 應該預設全寬');
  });

  await check('11b. 字型大小：預設 12px，改了立刻套用到文章和 Markdown，並存進 data.json', async () => {
    const dataFile = path.join(installedPlugin, 'data.json');
    const sizes = () =>
      page.run(() => {
        const doc = t.frame().contentDocument;
        return {
          html: doc.defaultView.getComputedStyle(doc.body).fontSize,
          markdown: getComputedStyle(document.body).getPropertyValue('--font-text-size').trim(),
        };
      });
    await open('wide.html');
    assert.deepEqual(await sizes(), { html: '12px', markdown: '12px' });

    await page.run(() => t.frame().contentDocument.querySelector('#s-20').scrollIntoView({ behavior: 'instant' }));
    await sleep(100);
    await page.run(() => app.plugins.plugins['html-highlighter'].updateSettings({ htmlFontSize: 20, markdownFontSize: 18 }));
    await waitFor('字型大小改變', async () => (await sizes()).html === '20px');
    assert.equal((await sizes()).markdown, '18px');
    const top = await page.run(() => t.topOf('#s-20'));
    assert.ok(Math.abs(top) <= 2, `改字型大小後第 20 節應該還在視窗頂端，實際在 ${top}`);
    await waitForSettings('字型大小已儲存', (s) => s.htmlFontSize === 20 && s.markdownFontSize === 18);

    // 超出範圍或格式不對的值用預設值。停用外掛時 Markdown 要回到 Obsidian 自己的大小。
    await page.run(() => app.plugins.disablePlugin('html-highlighter'));
    assert.equal(await page.run(() => document.getElementById('html-reader-markdown-font-size')), null);
    fs.writeFileSync(dataFile, JSON.stringify({ version: 1, highlights: {}, settings: { htmlFontSize: 500, markdownFontSize: '18' } }));
    await page.run(() => app.plugins.enablePlugin('html-highlighter'));
    await open('wide.html');
    assert.deepEqual(await sizes(), { html: '12px', markdown: '12px' });
  });

  if (articlePath) await check('12. 真實文章：標記一段內文、重新開啟後還在', checkRealArticle);

  await check('13. 整個過程沒有未處理的錯誤', async () => {
    assert.deepEqual(page.errors, []);
  });

  await check('14. data.json 被外部程式改寫時立刻更新畫面；內容損壞時停止載入，不覆蓋檔案', async () => {
    const dataFile = path.join(installedPlugin, 'data.json');
    await open('mark.html');
    await highlight('#passage', 'yellow');
    await waitForPainted('yellow', [PASSAGE]);
    await waitForData('有黃色標記', (all) => all['mark.html']?.[0].color === 'yellow');
    const saved = fs.readFileSync(sidecar, 'utf8');
    assert.equal(saved.split('\n').filter((line) => line.includes('"id"')).length, 1, '一筆標記應該佔一行');
    fs.writeFileSync(sidecar, saved.replaceAll('"yellow"', '"blue"'));
    await waitForPainted('blue', [PASSAGE]);

    const broken = `<<<<<<< HEAD\n${saved}=======\n${saved}>>>>>>> theirs\n`;
    fs.writeFileSync(sidecar, broken);
    await waitFor('標記檔損壞時不塗色', async () => (await page.run(() => t.paintedCount())) === 0);
    await highlight('#inline', 'green');
    await sleep(SAVE_WAIT_MS);
    assert.equal(fs.readFileSync(sidecar, 'utf8'), broken, '損壞的標記檔不該被覆蓋');
    assert.deepEqual(await painted('green'), [], '標記檔損壞時不該新增標記');

    fs.writeFileSync(sidecar, saved);
    await waitForPainted('yellow', [PASSAGE]);
    fs.rmSync(sidecar);
    await waitFor('標記檔被刪除後不塗色', async () => (await page.run(() => t.paintedCount())) === 0);
    await sleep(SAVE_WAIT_MS);
    assert.ok(!fs.existsSync(sidecar), '被刪除的標記檔不該被寫回來');
    await page.run(() => app.plugins.disablePlugin('html-highlighter'));
  });

  await check('15. 第一次啟用時沿用 HTML Scroll Memory 記下的閱讀位置', async () => {
    await page.run(() => {
      app.saveLocalStorage('html-reader-positions', null);
      app.saveLocalStorage('html-scroll-memory', { 'article.html': { top: 600, height: 0, block: -1, ratio: 0, gap: 0 } });
    });
    await page.run(() => app.plugins.enablePlugin('html-highlighter'));
    await open('article.html');
    await waitFor('回到舊外掛記下的位置', async () => Math.abs((await page.run(() => t.scrollTop())) - 600) <= 2);
    await page.run(() => app.plugins.disablePlugin('html-highlighter'));
  });

  await check('16. 標記後立刻關閉 Obsidian，標記仍然存檔', async () => {
    await page.run(() => app.plugins.enablePlugin('html-highlighter'));
    await open('mark.html');
    await highlight('#passage', 'pink');
    await page.run(() => {
      setTimeout(() => window.close(), 0);
    });
    assert.ok(await Promise.race([exited.then(() => true), sleep(10000).then(() => false)]), 'Obsidian 沒有關閉');
    await waitForData('有標記', (all) => all['mark.html']?.[0].color === 'pink');
  });
}

async function checkRealArticle() {
  await open('real.html');
  const text = await page.run(() => {
    const doc = t.frame().contentDocument;
    const paragraph = Array.from(doc.querySelectorAll('p')).find(
      (p) => p.textContent.trim().length > 60 && !p.querySelector('math') && p.getClientRects().length > 0,
    );
    paragraph.id = 'e2e-paragraph';
    return paragraph.textContent.trim().replace(/\s+/g, ' ');
  });
  await highlight('#e2e-paragraph', 'yellow');
  await waitForPainted('yellow', [text]);
  await waitForData('有標記', (all) => all['real.html']?.[0].text === text);
  await open('other.html');
  await open('real.html');
  await waitForPainted('yellow', [text]);

  // 量測時間是唯一直接呼叫外掛內部方法的地方。重畫包含建立文字模型、定位和更新塗色。
  const { times, characters } = await page.run(() => {
    const { highlighter, doc } = app.workspace.activeLeaf.view.frame.session;
    const times = [];
    for (let i = 0; i < 25; i++) {
      const start = performance.now();
      highlighter.repaint();
      times.push(performance.now() - start);
    }
    const body = doc.body.cloneNode(true);
    for (const element of body.querySelectorAll('script, style, annotation')) element.remove();
    return { times: times.sort((a, b) => a - b), characters: body.textContent.replace(/\s+/g, ' ').length };
  });
  const size = Math.round(fs.statSync(articlePath).size / 1024);
  return `重畫 1 筆標記：中位數 ${times[12].toFixed(1)} ms，範圍 ${times[0].toFixed(1)}–${times[24].toFixed(1)} ms，25 次；文章 ${size} KB、內文 ${characters} 字元`;
}

/* ---------- 執行 ---------- */

buildVault();
const port = await freePort();
const obsidian = spawn(
  OBSIDIAN_EXE,
  [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    // 視窗被擋住時，Chrome 會暫停繪製和計時器，測試會跟著變慢或卡住。
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
  ],
  { stdio: 'ignore' },
);
const exited = new Promise((resolve) => obsidian.once('exit', resolve));

try {
  page = await Page.connect(port);
  await waitFor('Obsidian 準備好', () => page.run(() => globalThis.app?.workspace?.layoutReady === true), 60000);
  await page.run(installHelpers);
  // 新的 vault 帶著外掛資料夾時，Obsidian 會先問是否信任作者。關掉對話框，否則它會擋住滑鼠。
  const hasDialog = () => page.run(() => document.querySelector('.modal-container') !== null);
  await waitFor('信任 vault 的對話框', hasDialog);
  await page.press('Escape');
  await waitFor('對話框關閉', async () => !(await hasDialog()));
  console.log(`${await page.run(() => document.title.match(/Obsidian [\d.]+$/)?.[0] ?? document.title)}\n`);
  await runChecks();
} catch (error) {
  results.push(false);
  console.log(`FAIL  測試環境\n      ${error.stack}`);
} finally {
  page?.send('Browser.close').catch(() => {});
  const isClosed = await Promise.race([exited.then(() => true), sleep(10000).then(() => false)]);
  if (!isClosed) obsidian.kill();
  await exited;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

const failures = results.filter((passed) => !passed).length;
console.log(`\n${results.length - failures} 項通過，${failures} 項失敗`);
process.exit(failures > 0 ? 1 : 0);
