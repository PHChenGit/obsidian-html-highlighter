'use strict';

/*
 * HTML Highlighter
 *
 * 用 iframe 顯示 vault 裡的 .html 檔案，並在同一個 iframe 上提供三件事：
 * 檢視與嵌入、記住閱讀位置、螢光筆標記。
 *
 * 類別的關係：
 *   HtmlView（分頁）、HtmlEmbed（筆記裡的 ![[檔案.html]]）
 *     └ HtmlFrame：一個 iframe，負責載入檔案
 *         └ DocumentSession：iframe 目前那份文件，每次載入都整個換新
 *             ├ Highlighter、Toolbar：標記
 *             ├ FindBar：尋找
 *             ├ WideLayout：全寬
 *             └ ScrollKeeper：閱讀位置
 *
 * 依賴的 Obsidian 內部行為（不在公開 API 裡，Obsidian 更新後如果失效，先檢查這裡）：
 *   - app.embedRegistry 的 registerExtension、unregisterExtension，以及它會呼叫元件的 loadFile()
 *   - 嵌入的尺寸寫在容器的 alt、width、height 屬性
 *   - Live Preview 不會攔截 .interactive-child 裡的點擊
 */

const {
  Component,
  Events,
  FileSystemAdapter,
  FileView,
  FuzzySuggestModal,
  Keymap,
  Notice,
  Plugin,
  PluginSettingTab,
  Scope,
  Setting,
  debounce,
  setIcon,
  stripHeading,
} = require('obsidian');

const VIEW_TYPE = 'html-reader';
const EXTENSIONS = ['html', 'htm'];

const COLOR_NAMES = { yellow: '黃色', green: '綠色', blue: '藍色', pink: '粉紅色' };
const COLORS = Object.keys(COLOR_NAMES);

const CONTEXT_LENGTH = 32;
const MIN_NUMERIC_EVIDENCE = 8;
const MAX_MATCHES = 1000;
const CLICK_TOLERANCE_PX = 4;

const POSITIONS_KEY = 'html-reader-positions';
const LEGACY_POSITIONS_KEY = 'html-scroll-memory';
const SIDECAR_SUFFIX = '.highlights.json';
const BLOCK_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, pre, table, figure';

const SAVE_DELAY_MS = 300;
const RELOAD_DELAY_MS = 300;
const REPAINT_DELAY_MS = 100;
const SELECTION_DELAY_MS = 150;
const FLASH_MS = 1200;
const RESIZE_DELAY_MS = 200;

const DEFAULT_SETTINGS = { fullWidth: true, markdownFontSize: 12, htmlFontSize: 12 };
const MIN_FONT_SIZE = 8;
const MAX_FONT_SIZE = 32;
const FONT_SIZE_KEYS = ['markdownFontSize', 'htmlFontSize'];
const MARKDOWN_FONT_STYLE_ID = 'html-reader-markdown-font-size';

// 至少這個比例的內文段落都在某個元素裡面，它才算是內文的容器。
const MIN_CONTAINER_SHARE = 0.3;
// 這些元素裡面不會有內文區塊，掃描時整個跳過。
const OPAQUE_ELEMENTS = new Set(['math', 'svg', 'pre', 'script', 'style', 'template', 'noscript', 'canvas', 'video', 'iframe', 'select', 'textarea']);
// 包著這些元素的區塊多半是圖片或圖表，寬度是刻意設定的。
const MEDIA_SELECTOR = 'img, svg, canvas, video, iframe, picture, object, embed';
const FLOW_DISPLAYS = ['block', 'flow-root', 'list-item'];
const BLOCK_DISPLAYS = [...FLOW_DISPLAYS, 'flex', 'grid', 'table'];
const WIDE_ATTR = 'data-hr-wide';
const WIDE_PAD_VAR = '--hr-wide-pad';
const FONT_SIZE_VAR = '--hr-font-size';

// 拿掉文章自己設定的寬度上限。最外層的容器保留左右留白，字才不會貼著邊，原本的留白比較大就用原本的。
const WIDE_CSS = `
[${WIDE_ATTR}] { max-width: none !important; }
[${WIDE_ATTR}~="fixed"] { width: auto !important; }
[${WIDE_ATTR}~="outer"] {
  box-sizing: border-box !important;
  padding-inline: max(var(${WIDE_PAD_VAR}, 0px), clamp(16px, 3vw, 48px)) !important;
}
`;

// 字型大小蓋掉文章在 html 和 body 上的設定。用 em、rem、% 的文字會跟著變，文章自己用 px 寫死的不變。
// 標記的顏色半透明，疊在淺色和深色的文章上都看得到字。黃色特別亮，深色主題要調淡，次要文字才有足夠的對比。
const FRAME_CSS = `
html, body { font-size: var(${FONT_SIZE_VAR}) !important; }
::highlight(hr-yellow) { background-color: rgba(255, 205, 0, 0.42); }
::highlight(hr-green) { background-color: rgba(60, 200, 90, 0.36); }
::highlight(hr-blue) { background-color: rgba(70, 150, 255, 0.36); }
::highlight(hr-pink) { background-color: rgba(255, 90, 165, 0.36); }
::highlight(hr-find) { background-color: rgba(255, 150, 50, 0.45); }
::highlight(hr-find-current) { background-color: #ff8c1a; color: #000; }
::highlight(hr-flash) { background-color: rgba(255, 120, 0, 0.7); }
@media (prefers-color-scheme: dark) {
  ::highlight(hr-yellow) { background-color: rgba(255, 205, 0, 0.28); }
}
`;

/**
 * @typedef {object} Highlight
 * @property {string} id
 * @property {'yellow'|'green'|'blue'|'pink'} color
 * @property {string} text 標記的文字，連續空白壓成一個空格
 * @property {string} prefix 前文，最多 32 個字元
 * @property {string} suffix 後文，最多 32 個字元
 * @property {number} start 建立當時在全文裡的位置，只用來在多個候選之間挑最近的
 * @property {string} created ISO 時間
 */

/**
 * 頁面高度沒變時用 top 還原，最準確。高度變了（例如收合側邊欄後文字重新換行、字型或圖表
 * 較晚載入），同樣的像素位置會落在別的段落，所以改用「第幾個段落、讀到該段落的多少比例」還原。
 *
 * @typedef {object} Position
 * @property {number} top 捲動位置（px）
 * @property {number} height 記錄當時的頁面總高度（px）
 * @property {number} block 視窗頂端那個段落在 BLOCK_SELECTOR 結果中的索引，沒有則為 -1
 * @property {number} ratio 視窗頂端落在該段落內的比例，還沒進入該段落則為 0
 * @property {number} gap 視窗頂端還沒進入該段落時（例如停在圖表上），距離該段落多遠（px）
 */

/**
 * 文件載入完、或隱藏的分頁再次顯示時，要停在哪裡。null 代表頂端。
 *
 * @typedef {{ position: Position } | { subpath: string } | null} Landing
 */

/* ---------- 文字模型：標記和尋找共用 ---------- */

/**
 * 整份文件的文字，連續空白壓成一個空格。第 i 個字元來自 nodes[i] 的第 offsets[i] 個字元。
 * 隱藏的文字也包含在內，切換頁籤時模型才不會變。
 *
 * @typedef {{ text: string, nodes: Text[], offsets: number[] }} TextModel
 * @typedef {{ start: number, end: number }} Span
 */

// annotation 是 MathML 附帶的 TeX 原始碼，從來不顯示。留著的話，標記的文字裡每個算式都會重複一次。
const SKIPPED_ELEMENTS = new Set(['script', 'style', 'noscript', 'template', 'annotation', 'annotation-xml']);

/** @returns {TextModel} */
function buildTextModel(body) {
  const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => {
    if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
    return SKIPPED_ELEMENTS.has(node.localName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
  });
  const nodes = [];
  const offsets = [];
  let text = '';
  let isAfterSpace = true;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    for (let offset = 0; offset < node.data.length; offset++) {
      const isSpace = /\s/.test(node.data[offset]);
      if (isSpace && isAfterSpace) continue;
      isAfterSpace = isSpace;
      text += isSpace ? ' ' : node.data[offset];
      nodes.push(node);
      offsets.push(offset);
    }
  }
  return { text, nodes, offsets };
}

/** 第一個讓 predicate 成立的索引。predicate 必須先全部不成立，再全部成立。 */
function firstIndex(length, predicate) {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (predicate(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** @returns {Span | null} 去掉頭尾空白後的範圍，沒有選到文字時為 null */
function spanFromRange({ text, nodes, offsets }, range) {
  let start = firstIndex(text.length, (i) => range.comparePoint(nodes[i], offsets[i]) >= 0);
  let end = firstIndex(text.length, (i) => range.comparePoint(nodes[i], offsets[i] + 1) > 0);
  if (text[start] === ' ') start++;
  if (text[end - 1] === ' ') end--;
  return start < end ? { start, end } : null;
}

/** @returns {Range} */
function rangeFromSpan({ nodes, offsets }, { start, end }) {
  const range = nodes[start].ownerDocument.createRange();
  range.setStart(nodes[start], offsets[start]);
  range.setEnd(nodes[end - 1], offsets[end - 1] + 1);
  return range;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** @returns {Span[]} */
function findSpans(text, source, flags = 'g') {
  return Array.from(text.matchAll(new RegExp(source, flags)), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

/* ---------- 標記的定位 ---------- */

const NUMBER = /[-−+]?\d+(?:[.,]\d+)*(?:[eE][-−+]?\d+)?/;

function commonPrefixLength(a, b) {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) length++;
  return length;
}

function commonSuffixLength(a, b) {
  let length = 0;
  while (length < a.length && length < b.length && a.at(-1 - length) === b.at(-1 - length)) length++;
  return length;
}

/** @returns {Highlight} */
function createHighlight({ text }, { start, end }, color) {
  return {
    id: crypto.randomUUID(),
    color,
    text: text.slice(start, end),
    prefix: text.slice(Math.max(0, start - CONTEXT_LENGTH), start),
    suffix: text.slice(end, end + CONTEXT_LENGTH),
    start,
    created: new Date().toISOString(),
  };
}

/**
 * 在目前的內文裡找出標記的位置。同樣的文字出現多次時，選前後文最吻合的，再選離原位置最近的。
 *
 * 找不到完全相同的文字時，把數字當成可以改變的部分再找一次。文章的滑桿會重寫整句說明，
 * 只換掉裡面的數字，這時標記應該留在同一句上。
 *
 * @param {TextModel} model
 * @param {Highlight} highlight
 * @returns {Span | null}
 */
function locate({ text }, highlight) {
  let spans = findSpans(text, escapeRegExp(highlight.text));
  let minScore = 0;
  if (spans.length === 0) {
    const literals = highlight.text.split(NUMBER);
    if (literals.length === 1) return null;
    spans = findSpans(text, literals.map(escapeRegExp).join(NUMBER.source));
    // 只標記了一個數字時，全文的數字都會吻合，要靠前後文確認是同一個。
    minScore = MIN_NUMERIC_EVIDENCE - literals.join('').length;
  }

  let best = null;
  for (const span of spans) {
    const score =
      commonSuffixLength(text.slice(Math.max(0, span.start - CONTEXT_LENGTH), span.start), highlight.prefix) +
      commonPrefixLength(text.slice(span.end, span.end + CONTEXT_LENGTH), highlight.suffix);
    const distance = Math.abs(span.start - highlight.start);
    if (score < minScore) continue;
    if (!best || score > best.score || (score === best.score && distance < best.distance)) {
      best = { span, score, distance };
    }
  }
  return best?.span ?? null;
}

/* ---------- 閱讀位置 ---------- */

/** @returns {Position} */
function readPosition(scroller) {
  const position = { top: scroller.scrollTop, height: scroller.scrollHeight, block: -1, ratio: 0, gap: 0 };
  const blocks = scroller.ownerDocument.querySelectorAll(BLOCK_SELECTOR);
  for (let i = 0; i < blocks.length; i++) {
    const rect = blocks[i].getBoundingClientRect();
    if (rect.height === 0 || rect.bottom <= 0) continue;
    position.block = i;
    position.ratio = Math.max(0, -rect.top / rect.height);
    position.gap = Math.max(0, rect.top);
    break;
  }
  return position;
}

function applyPosition(scroller, position) {
  let { top } = position;
  if (scroller.scrollHeight !== position.height) {
    const block = scroller.ownerDocument.querySelectorAll(BLOCK_SELECTOR)[position.block];
    const rect = block?.getBoundingClientRect();
    if (rect?.height > 0) {
      top = scroller.scrollTop + rect.top + position.ratio * rect.height - position.gap;
    }
  }
  // 文章設定了 scroll-behavior: smooth，這裡要指定 instant 才不會從頂部滑下來。
  scroller.scrollTo({ top, behavior: 'instant' });
}

/* ---------- iframe 內的操作 ---------- */

function paint(win, name, ranges, priority = 0) {
  if (ranges.length === 0) {
    win.CSS.highlights.delete(name);
    return;
  }
  const highlight = new win.Highlight(...ranges);
  highlight.priority = priority;
  win.CSS.highlights.set(name, highlight);
}

/** 把一段文字捲到視窗中央。 */
function revealRange(range) {
  const element = range.startContainer.parentElement;
  let closedDetails;
  while ((closedDetails = element.closest('details:not([open])'))) closedDetails.open = true;

  // 先捲動程式碼區塊這類內層的捲軸，再把整頁捲到置中。
  element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  const doc = element.ownerDocument;
  const rect = range.getBoundingClientRect();
  doc.scrollingElement.scrollBy({
    top: rect.top - Math.max(0, (doc.defaultView.innerHeight - rect.height) / 2),
    behavior: 'instant',
  });
}

function decodeFragment(fragment) {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

/** 捲到 #後面指定的元素：先找 id，再找文字相同的標題。 */
function scrollToFragment(doc, fragment) {
  const name = decodeFragment(fragment.replace(/^#/, ''));
  const heading = stripHeading(name).toLowerCase();
  const target =
    doc.getElementById(name) ??
    Array.from(doc.querySelectorAll('h1, h2, h3, h4, h5, h6')).find(
      (element) => stripHeading(element.textContent).toLowerCase() === heading,
    );
  if (target) target.scrollIntoView({ behavior: 'instant' });
  else if (name === '' || name === 'top') doc.scrollingElement.scrollTo({ top: 0, behavior: 'instant' });
}

/** 網址指向 vault 裡的檔案時，回傳那個檔案。接受相對路徑和 file:// 的絕對路徑。 */
function resolveVaultFile(app, sourceFile, url) {
  const resource = new URL(app.vault.getResourcePath(sourceFile));
  const root = decodeFragment(resource.pathname).slice(0, -sourceFile.path.length);
  const path = decodeFragment(url.pathname);
  const isLocal = url.protocol === 'file:' || (url.protocol === resource.protocol && url.host === resource.host);
  return isLocal && path.startsWith(root) ? app.vault.getFileByPath(path.slice(root.length)) : null;
}

/* ---------- 儲存 ---------- */

/** 標記檔放在文章旁邊：`文章.html` 的標記存在 `文章.html.highlights.json`。 */
const sidecarPath = (path) => path + SIDECAR_SUFFIX;

/** 標記檔所屬的文章路徑。不是標記檔時回傳 null。 */
function documentPath(path) {
  if (!path.endsWith(SIDECAR_SUFFIX)) return null;
  const owner = path.slice(0, -SIDECAR_SUFFIX.length);
  return EXTENSIONS.some((extension) => owner.toLowerCase().endsWith(`.${extension}`)) ? owner : null;
}

function isHighlight(value) {
  return (
    COLORS.includes(value?.color) &&
    ['id', 'text', 'prefix', 'suffix', 'created'].every((key) => typeof value[key] === 'string') &&
    value.text !== '' &&
    typeof value.start === 'number'
  );
}

/** 一筆標記一行，git 的差異與合併就以一筆標記為單位。 */
function serializeHighlights(highlights) {
  const lines = highlights.map((highlight) => `    ${JSON.stringify(highlight)}`);
  return `{\n  "version": 1,\n  "highlights": [\n${lines.join(',\n')}\n  ]\n}\n`;
}

/** @returns {Highlight[]} 依 start 排序。內容不是標記檔時丟出錯誤。 */
function parseHighlights(text) {
  const data = JSON.parse(text);
  const isValid = data?.version === 1 && Array.isArray(data.highlights) && data.highlights.every(isHighlight);
  if (!isValid) throw new Error('不是 HTML Highlighter 的標記檔');
  return data.highlights.sort((a, b) => a.start - b.start);
}

/**
 * 設定不像標記那麼重要，格式不對就用預設值，不停止載入。
 *
 * @returns {{ fullWidth: boolean, markdownFontSize: number, htmlFontSize: number }}
 */
function parseSettings(data) {
  const stored = data?.settings;
  const settings = { ...DEFAULT_SETTINGS };
  if (typeof stored?.fullWidth === 'boolean') settings.fullWidth = stored.fullWidth;
  for (const key of FONT_SIZE_KEYS) {
    if (isFontSize(stored?.[key])) settings[key] = stored[key];
  }
  return settings;
}

function isFontSize(value) {
  return Number.isInteger(value) && value >= MIN_FONT_SIZE && value <= MAX_FONT_SIZE;
}

/**
 * 所有文章的標記。每篇文章的標記存在它旁邊的標記檔，所以由 vault 的 git 追蹤，
 * 文章被 .gitignore 排除時，標記檔也一起被排除。某篇文章的標記改變時發出 change 事件。
 */
class HighlightStore extends Events {
  constructor(plugin) {
    super();
    this.plugin = plugin;
    this.vault = plugin.app.vault;
    /** @type {Record<string, Highlight[]>} 文章路徑 -> 依 start 排序的標記 */
    this.byPath = {};
    /** @type {Map<string, string>} 文章路徑 -> 標記檔在磁碟上的內容。檔案事件的內容和它相同，就是自己寫入造成的。 */
    this.onDisk = new Map();
    /** @type {Set<string>} 標記改了、還沒寫入的文章 */
    this.unsaved = new Set();
    /** @type {Set<string>} 標記檔讀不懂的文章。修好之前不寫入，否則會蓋掉裡面的標記。 */
    this.unreadable = new Set();
    /** @type {Map<string, number>} 文章路徑 -> 最近一次讀取的編號，較早的讀取比較晚回來時捨棄 */
    this.reads = new Map();
    this.saving = Promise.resolve();
    this.requestSave = debounce(() => this.save(), SAVE_DELAY_MS);
  }

  /** 讀進 vault 裡所有的標記檔，之後跟著檔案的變動更新。vault 的檔案清單準備好之後才能呼叫。 */
  async load() {
    const { plugin, vault } = this;
    for (const name of ['create', 'modify', 'delete']) {
      plugin.registerEvent(vault.on(name, (file) => this.refresh(file.path)));
    }
    plugin.registerEvent(
      vault.on('rename', (file, oldPath) => {
        this.refresh(oldPath);
        this.refresh(file.path);
      }),
    );
    await Promise.all(vault.getFiles().map((file) => this.refresh(file.path)));
    await this.adoptPluginData();
  }

  /** 標記檔有變動（git 同步、手動編輯、被刪除）時，改用磁碟上的內容。 */
  async refresh(path) {
    const owner = documentPath(path);
    if (owner === null) return;
    const read = (this.reads.get(owner) ?? 0) + 1;
    this.reads.set(owner, read);
    const file = this.vault.getFileByPath(path);
    // 讀到一半檔案被刪除時當成沒有檔案，刪除事件會再來一次。
    const text = file ? await this.vault.read(file).catch(() => null) : null;
    if (this.reads.get(owner) !== read || text === this.diskText(owner)) return;

    this.setDiskText(owner, text);
    this.unsaved.delete(owner);
    this.unreadable.delete(owner);
    let highlights = [];
    try {
      if (text !== null) highlights = parseHighlights(text);
    } catch {
      this.unreadable.add(owner);
      new Notice(`HTML Highlighter：讀不懂 ${path}，這篇文章的標記暫時不顯示。檔案修好後會自動恢復。`, 10000);
    }
    this.show(owner, highlights);
  }

  /** 最早的版本把所有標記存在外掛資料夾的 data.json。搬進各篇文章的標記檔，確定寫入後從 data.json 拿掉。 */
  async adoptPluginData() {
    const legacy = await this.plugin.loadData();
    const entries = Object.entries(legacy?.highlights ?? {});
    const isValid = legacy?.version === 1 && entries.every(([, list]) => Array.isArray(list) && list.every(isHighlight));
    if (!isValid || entries.length === 0 || entries.some(([path]) => this.unreadable.has(path))) return;
    for (const [path, highlights] of entries) {
      const known = new Set(this.list(path).map((highlight) => highlight.id));
      this.add(path, ...highlights.filter((highlight) => !known.has(highlight.id)));
    }
    await this.save();
    // data.json 還存著設定，所以只拿掉標記，不刪檔案。
    if (this.unsaved.size === 0) await this.plugin.saveData({ version: 1, settings: this.plugin.settings });
  }

  diskText(path) {
    return this.onDisk.get(path) ?? null;
  }

  setDiskText(path, text) {
    if (text === null) this.onDisk.delete(path);
    else this.onDisk.set(path, text);
  }

  /** 立刻寫入還沒存檔的變更。沒有變更時回傳 undefined。 */
  flush() {
    return this.requestSave.run();
  }

  /** 把改過的標記寫回各自的標記檔，一次只進行一輪。 */
  save() {
    this.saving = this.saving.then(async () => {
      const paths = [...this.unsaved];
      this.unsaved.clear();
      // 改檔名是「舊路徑清空、新路徑寫入」。先寫入再刪除，中途失敗時舊的標記檔還在。
      const hasHighlights = (path) => this.list(path).length > 0;
      for (const path of [...paths.filter(hasHighlights), ...paths.filter((path) => !hasHighlights(path))]) {
        await this.write(path);
      }
    });
    return this.saving;
  }

  /** 沒有標記的文章不留標記檔。 */
  async write(path) {
    const highlights = this.list(path);
    const text = highlights.length > 0 ? serializeHighlights(highlights) : null;
    const previous = this.diskText(path);
    if (text === previous) return;
    // 寫入前就記下內容，寫入引發的檔案事件才認得出是自己造成的。
    this.setDiskText(path, text);
    try {
      const file = this.vault.getFileByPath(sidecarPath(path));
      if (text === null) await (file && this.vault.delete(file));
      else if (file) await this.vault.modify(file, text);
      else await this.vault.create(sidecarPath(path), text);
    } catch (error) {
      this.setDiskText(path, previous);
      this.unsaved.add(path);
      console.error(error);
      new Notice(`HTML Highlighter：${sidecarPath(path)} 寫入失敗，這篇文章的標記還沒存檔。`, 10000);
    }
  }

  /** @returns {Highlight[]} */
  list(path) {
    return this.byPath[path] ?? [];
  }

  add(path, ...highlights) {
    this.replace(path, [...this.list(path), ...highlights].sort((a, b) => a.start - b.start));
  }

  recolor(path, id, color) {
    this.replace(path, this.list(path).map((highlight) => (highlight.id === id ? { ...highlight, color } : highlight)));
  }

  remove(path, id) {
    this.replace(path, this.list(path).filter((highlight) => highlight.id !== id));
  }

  renamePath(oldPath, newPath) {
    const moved = this.list(oldPath);
    if (moved.length === 0) return;
    this.replace(oldPath, []);
    this.add(newPath, ...moved);
  }

  replace(path, highlights) {
    if (this.unreadable.has(path)) {
      new Notice(`HTML Highlighter：讀不懂 ${sidecarPath(path)}，修好之前不能修改這篇文章的標記。`, 10000);
      return;
    }
    this.show(path, highlights);
    this.unsaved.add(path);
    this.requestSave();
  }

  show(path, highlights) {
    if (highlights.length > 0) this.byPath[path] = highlights;
    else delete this.byPath[path];
    this.trigger('change', path);
  }
}

/** 每個檔案讀到哪裡，存在這台電腦的 localStorage，不會寫進 vault。 */
class ReadingPositions {
  constructor(app) {
    this.app = app;
    /** @type {Record<string, Position>} */
    // 第一次啟用時沿用 HTML Scroll Memory 外掛記下的位置，資料格式相同。之後都讀寫自己的鍵。
    this.byPath = app.loadLocalStorage(POSITIONS_KEY) ?? app.loadLocalStorage(LEGACY_POSITIONS_KEY) ?? {};
    this.requestSave = debounce(() => app.saveLocalStorage(POSITIONS_KEY, this.byPath), SAVE_DELAY_MS);
  }

  flush() {
    this.requestSave.run();
  }

  get(path) {
    return this.byPath[path] ?? null;
  }

  set(path, position) {
    if (position.top > 0) this.byPath[path] = position;
    else delete this.byPath[path];
    this.requestSave();
  }

  renamePath(oldPath, newPath) {
    if (!(oldPath in this.byPath)) return;
    this.byPath[newPath] = this.byPath[oldPath];
    delete this.byPath[oldPath];
    this.requestSave();
  }
}

/* ---------- 外掛 ---------- */

module.exports = class HtmlReaderPlugin extends Plugin {
  async onload() {
    this.settings = { ...DEFAULT_SETTINGS };
    // data.json 只存設定，標記存在各篇文章旁邊的標記檔。
    this.requestSaveData = debounce(() => this.saveData({ version: 1, settings: this.settings }), SAVE_DELAY_MS);
    this.highlights = new HighlightStore(this);
    this.positions = new ReadingPositions(this.app);
    /** @type {Set<HtmlEmbed>} */
    this.embeds = new Set();
    /** @type {Set<HtmlFrame>} 分頁和嵌入裡所有的 iframe，設定改變時要更新 */
    this.frames = new Set();
    await this.loadStoredData();
    // 外掛比 vault 的檔案清單早載入，版面準備好之後才找得到標記檔。
    this.app.workspace.onLayoutReady(() => this.highlights.load());

    this.applyMarkdownFontSize();
    // 彈出視窗有自己的文件，要另外套用。
    this.registerEvent(this.app.workspace.on('window-open', () => this.applyMarkdownFontSize()));
    this.register(() => this.removeMarkdownFontSize());

    this.registerView(VIEW_TYPE, (leaf) => new HtmlView(leaf, this));
    this.registerExtensions(EXTENSIONS, VIEW_TYPE);

    const { embedRegistry, vault, workspace } = this.app;
    for (const extension of EXTENSIONS) {
      embedRegistry.registerExtension(extension, (context, file, subpath) => new HtmlEmbed(this, context, file, subpath));
      this.register(() => embedRegistry.unregisterExtension(extension));
    }

    this.registerEvent(
      vault.on('rename', (file, oldPath) => {
        this.highlights.renamePath(oldPath, file.path);
        this.positions.renamePath(oldPath, file.path);
      }),
    );
    // 刻意不處理 delete：編輯工具和 git 常用「刪除再建立」的方式更新檔案，標記和位置不該因此消失。

    this.registerEvent(
      workspace.on('quit', (tasks) => {
        this.positions.flush();
        // 有工作要等，Obsidian 就會先顯示「Saving...」再關閉。沒有東西要存就不要加。
        for (const saving of [this.highlights.flush(), this.requestSaveData.run()]) {
          if (saving) tasks.addPromise(saving);
        }
      }),
    );

    this.addFrameCommand('show-highlights', '顯示 HTML 標記清單', (frame) => frame.showHighlights());
    this.addFrameCommand('find', '在 HTML 中尋找', (frame) => frame.find());
    this.addCommand({
      id: 'toggle-full-width',
      name: '切換 HTML 全寬',
      callback: () => this.setFullWidth(!this.settings.fullWidth),
    });
    this.addSettingTab(new HtmlReaderSettingTab(this));
  }

  onunload() {
    // 筆記裡的嵌入不屬於外掛的子元件。留著的話，它們會用這份過時的資料蓋掉重新載入後的標記檔。
    for (const embed of [...this.embeds]) embed.unload();
    this.positions.flush();
    this.highlights.flush();
    this.requestSaveData.run();
  }

  async loadStoredData() {
    this.settings = parseSettings(await this.loadData());
  }

  /** git 同步等外部程式改了 data.json 時由 Obsidian 呼叫。 */
  async onExternalSettingsChange() {
    await this.loadStoredData();
    this.applySettings();
  }

  setFullWidth(fullWidth) {
    this.updateSettings({ fullWidth });
  }

  /** @param {Partial<typeof DEFAULT_SETTINGS>} patch */
  updateSettings(patch) {
    if (Object.entries(patch).every(([key, value]) => this.settings[key] === value)) return;
    this.settings = { ...this.settings, ...patch };
    this.requestSaveData();
    this.applySettings();
  }

  /** 主視窗和所有彈出視窗的文件。 */
  windowDocuments() {
    const docs = new Set([document]);
    this.app.workspace.iterateAllLeaves((leaf) => docs.add(leaf.view.containerEl.ownerDocument));
    return docs;
  }

  /** Obsidian 把字型大小寫在 body 的行內樣式，要用 !important 才蓋得過。 */
  applyMarkdownFontSize() {
    const css = `body { --font-text-size: ${this.settings.markdownFontSize}px !important; }`;
    let changed = false;
    for (const doc of this.windowDocuments()) {
      let styleEl = doc.getElementById(MARKDOWN_FONT_STYLE_ID);
      if (!styleEl) {
        styleEl = doc.createElement('style');
        styleEl.id = MARKDOWN_FONT_STYLE_ID;
        doc.head.append(styleEl);
      }
      if (styleEl.textContent === css) continue;
      styleEl.textContent = css;
      changed = true;
    }
    // 編輯器要重新量行高。
    if (changed) this.app.workspace.trigger('css-change');
  }

  removeMarkdownFontSize() {
    for (const doc of this.windowDocuments()) doc.getElementById(MARKDOWN_FONT_STYLE_ID)?.remove();
    this.app.workspace.trigger('css-change');
  }

  /** 讓已經開著的分頁和嵌入立刻套用目前的設定，不重新載入文章。 */
  applySettings() {
    this.applyMarkdownFontSize();
    for (const frame of this.frames) frame.session?.applySettings();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof HtmlView) leaf.view.updateFullWidthAction();
    }
  }

  addFrameCommand(id, name, run) {
    this.addCommand({
      id,
      name,
      checkCallback: (isChecking) => {
        const frame = this.app.workspace.getActiveViewOfType(HtmlView)?.frame;
        if (!frame) return false;
        if (!isChecking) run(frame);
        return true;
      },
    });
  }
};

class HtmlReaderSettingTab extends PluginSettingTab {
  constructor(plugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }

  display() {
    this.containerEl.empty();
    new Setting(this.containerEl)
      .setName('全寬')
      .setDesc('拿掉文章自己設定的寬度上限，讓內文跟著分頁寬度調整，只保留少許左右留白。')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.fullWidth).onChange((value) => this.plugin.setFullWidth(value)),
      );
    this.addFontSizeSetting(
      'markdownFontSize',
      'Markdown 字型大小',
      '套用到所有 Markdown 筆記，會取代 Obsidian「外觀」裡的字型大小。',
    );
    this.addFontSizeSetting(
      'htmlFontSize',
      'HTML 字型大小',
      '文章內文的基準字型大小。文章自己用 px 寫死大小的文字不受影響。',
    );
  }

  addFontSizeSetting(key, name, desc) {
    const fallback = DEFAULT_SETTINGS[key];
    new Setting(this.containerEl)
      .setName(name)
      .setDesc(`${desc}預設 ${fallback}px。`)
      .addSlider((slider) =>
        slider
          .setLimits(MIN_FONT_SIZE, MAX_FONT_SIZE, 1)
          .setValue(this.plugin.settings[key])
          .setDynamicTooltip()
          .onChange((value) => this.plugin.updateSettings({ [key]: value })),
      )
      .addExtraButton((button) =>
        button
          .setIcon('reset')
          .setTooltip('還原預設值')
          .onClick(() => {
            this.plugin.updateSettings({ [key]: fallback });
            this.display();
          }),
      );
  }
}

/* ---------- 兩種容器：分頁與筆記內嵌 ---------- */

class HtmlView extends FileView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    /** @type {HtmlFrame | null} */
    this.frame = null;

    // 焦點在 iframe 外面時（例如剛開啟檔案），按鍵由 Obsidian 處理，不會送進文章。
    this.scope = new Scope(this.app.scope);
    this.scope.register(['Mod'], 'f', () => {
      this.frame?.find();
      return false;
    });
  }

  getViewType() {
    return VIEW_TYPE;
  }

  getIcon() {
    return 'book-open-text';
  }

  onload() {
    super.onload();
    const { adapter } = this.app.vault;
    if (adapter instanceof FileSystemAdapter) {
      this.addAction('globe', '用預設瀏覽器開啟', () => {
        if (this.file) window.open(adapter.getFilePath(this.file.path), '_external');
      });
    }
    this.addAction('highlighter', '標記清單', () => this.frame?.showHighlights());
    this.fullWidthAction = this.addAction('move-horizontal', '全寬', () =>
      this.plugin.setFullWidth(!this.plugin.settings.fullWidth),
    );
    this.updateFullWidthAction();
  }

  updateFullWidthAction() {
    if (!this.fullWidthAction) return;
    const { fullWidth } = this.plugin.settings;
    this.fullWidthAction.toggleClass('is-active', fullWidth);
    this.fullWidthAction.setAttribute('aria-pressed', String(fullWidth));
    this.fullWidthAction.setAttribute('aria-label', fullWidth ? '全寬：開啟' : '全寬：關閉');
  }

  async onLoadFile(file) {
    const { positions } = this.plugin;
    const position = positions.get(file.path);
    this.frame = this.addChild(
      new HtmlFrame(this.plugin, this.contentEl, file, {
        landing: position && { position },
        // 用 file.path 而不是先存下路徑，檔案改名後才會記到新的路徑。
        onScroll: (current) => positions.set(file.path, current),
        // 點進 iframe 時 Obsidian 不會知道。不切換的話，分割畫面時命令會作用在另一個分頁。
        onFocus: () => this.app.workspace.setActiveLeaf(this.leaf),
      }),
    );
  }

  async onUnloadFile() {
    this.removeChild(this.frame);
    this.frame = null;
  }

  setEphemeralState(state) {
    super.setEphemeralState(state);
    if (state?.subpath) this.frame?.land({ subpath: state.subpath });
  }
}

/** 筆記裡的 ![[檔案.html]]。由 Obsidian 的 embedRegistry 建立。 */
class HtmlEmbed extends Component {
  constructor(plugin, context, file, subpath) {
    super();
    this.plugin = plugin;
    this.containerEl = context.containerEl;
    this.file = file;
    this.subpath = subpath;
  }

  onload() {
    this.plugin.embeds.add(this);
    this.register(() => this.plugin.embeds.delete(this));

    this.containerEl.addClass('html-reader-embed');
    this.applySize();
    // Live Preview 建立嵌入之後才寫入尺寸，編輯 ![[...|x700]] 時也只改屬性、不重建。
    const observer = new MutationObserver(() => this.applySize());
    observer.observe(this.containerEl, { attributeFilter: ['alt', 'width', 'height'] });
    this.register(() => observer.disconnect());

    this.addChild(
      new HtmlFrame(this.plugin, this.containerEl, this.file, {
        landing: this.subpath ? { subpath: this.subpath } : null,
        onScroll: () => {},
        onFocus: () => {},
      }),
    );
  }

  /** Obsidian 會呼叫這個方法。內容在 onload 就開始載入，這裡不用做事。 */
  loadFile() {}

  applySize() {
    // Obsidian 認得「600」和「600x700」，會寫成 width、height 屬性；「x700」它不認得，原樣留在 alt。
    const width = this.containerEl.getAttribute('width');
    const height =
      this.containerEl.getAttribute('height') ??
      /(?:^|\|)\s*x(\d+)\s*$/.exec(this.containerEl.getAttribute('alt') ?? '')?.[1];
    this.containerEl.setCssStyles({ width: width ? `${width}px` : '100%', height: `${height ?? 400}px` });
  }
}

/* ---------- 一個 iframe ---------- */

class HtmlFrame extends Component {
  /**
   * @param {HtmlReaderPlugin} plugin
   * @param {HTMLElement} parentEl
   * @param {TFile} file
   * @param {{ landing: Landing, onScroll: (position: Position) => void, onFocus: () => void }} options
   */
  constructor(plugin, parentEl, file, { landing, onScroll, onFocus }) {
    super();
    this.plugin = plugin;
    this.app = plugin.app;
    this.parentEl = parentEl;
    this.file = file;
    this.landing = landing;
    this.onScroll = onScroll;
    this.onFocus = onFocus;
    this.generation = 0;
    /** @type {DocumentSession | null} */
    this.session = null;
    this.rootEl = createDiv({ cls: ['html-reader-frame', 'interactive-child'] });
    this.iframe = createEl('iframe');
  }

  onload() {
    this.parentEl.append(this.rootEl);
    this.plugin.frames.add(this);
    this.register(() => {
      this.plugin.frames.delete(this);
      this.generation++;
      this.rootEl.remove();
    });

    this.applyTheme();
    this.registerEvent(this.app.workspace.on('css-change', () => this.applyTheme()));

    const requestReload = debounce(() => this.loadDocument(), RELOAD_DELAY_MS, true);
    this.register(() => requestReload.cancel());
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (file.path === this.file.path) requestReload();
      }),
    );

    // 不只第一次載入：iframe 被移到別的視窗，或筆記捲遠再捲回來時，瀏覽器都會重新載入內容。
    this.registerDomEvent(this.iframe, 'load', () => this.startSession());
    this.loadDocument();
  }

  /** 文章用 prefers-color-scheme 切換深淺色，iframe 的 color-scheme 會決定它的結果。 */
  applyTheme() {
    this.iframe.setCssStyles({ colorScheme: this.app.isDarkMode() ? 'dark' : 'light' });
  }

  async loadDocument() {
    const generation = ++this.generation;
    const html = await this.app.vault.read(this.file);
    if (generation !== this.generation) return;

    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const base = parsed.createElement('base');
    base.href = this.app.vault.getResourcePath(this.file);
    parsed.head.prepend(base);
    this.iframe.srcdoc = parsed.documentElement.outerHTML;
    if (!this.iframe.isConnected) this.rootEl.append(this.iframe);
  }

  startSession() {
    this.endSession();
    // 文章裡的程式可能把 iframe 導到別的網址，那就不是這個檔案的內容了。
    const isArticle = this.iframe.contentDocument?.URL === 'about:srcdoc';
    if (isArticle) this.session = this.addChild(new DocumentSession(this));
  }

  endSession() {
    if (this.session) this.removeChild(this.session);
    this.session = null;
  }

  /** @param {Landing} landing */
  land(landing) {
    this.landing = landing;
    this.session?.scrollKeeper.land();
  }

  find() {
    this.session?.findBar.open();
  }

  showHighlights() {
    if (this.session) new HighlightListModal(this.app, this.session.highlighter).open();
  }
}

/** iframe 目前那份文件，以及掛在上面的功能。重新載入時整個換新，不留下舊文件的狀態。 */
class DocumentSession extends Component {
  constructor(frame) {
    super();
    this.frame = frame;
    this.iframe = frame.iframe;
    this.doc = frame.iframe.contentDocument;
    this.win = frame.iframe.contentWindow;
  }

  onload() {
    const style = this.doc.createElement('style');
    style.textContent = FRAME_CSS;
    this.doc.head.append(style);
    // 要在 WideLayout 之前：字型大小會影響用 em 設定的寬度。
    this.applyFontSize();

    // 筆記捲遠時，Obsidian 會把 iframe 移出畫面，文件就此失效，等捲回來才重新載入。
    this.registerDomEvent(this.win, 'pagehide', () => this.frame.endSession());
    this.registerDomEvent(this.win, 'focus', () => this.frame.onFocus());
    this.registerDomEvent(this.doc, 'click', (event) => this.followLink(event));
    this.highlighter = this.addChild(new Highlighter(this));
    this.findBar = this.addChild(new FindBar(this));
    // 要在 ScrollKeeper 之前：版面寬度決定好了，捲到的位置才會對。
    this.wideLayout = this.addChild(new WideLayout(this));
    this.scrollKeeper = this.addChild(new ScrollKeeper(this));
  }

  applyFontSize() {
    this.doc.documentElement.style.setProperty(FONT_SIZE_VAR, `${this.frame.plugin.settings.htmlFontSize}px`);
  }

  /** 設定改變時套用到這份文件，並留在原本讀到的段落。 */
  applySettings() {
    const scroller = this.doc.scrollingElement;
    const position = this.iframe.clientHeight > 0 ? readPosition(scroller) : null;
    this.applyFontSize();
    this.wideLayout.update();
    if (position) applyPosition(scroller, position);
  }

  followLink(event) {
    // 文章自己處理過的點擊不再插手。
    if (event.defaultPrevented) return;
    const anchor = event.target.closest?.('a[href]');
    if (!anchor) return;

    const { app, file } = this.frame;
    const href = anchor.getAttribute('href');
    if (href.startsWith('#')) {
      // 有了 <base>，瀏覽器會把 #id 解讀成另一個網址而離開這份文件。
      event.preventDefault();
      scrollToFragment(this.doc, href);
      return;
    }
    const url = URL.parse(href, this.doc.baseURI);
    const target = url && resolveVaultFile(app, file, url);
    if (target) {
      event.preventDefault();
      app.workspace.openLinkText(target.path + decodeFragment(url.hash), file.path, Keymap.isModEvent(event));
    } else {
      anchor.setAttribute('target', '_blank');
    }
  }
}

/* ---------- 全寬 ---------- */

/**
 * 文章常用 max-width 或固定的 width 把內文限制在畫面中間，有兩層：
 *   - 容器：從內文段落往上找，很多段落共同的祖先如果有這種限制，就要放寬。
 *   - 內文區塊：段落、清單、重點框、導覽列這類自己設定 max-width 的區塊（例如 p { max-width: 40em }）。
 *     裡面有圖片、圖表的，和 flex、grid 裡的項目不動。
 * 呼叫時 WIDE_CSS 必須是停用的，讀到的才是文章原本的樣式。
 *
 * @returns {Map<Element, { kinds: string[], pad: number }>}
 */
function findWidthLimiters(doc) {
  const win = doc.defaultView;
  const limiters = new Map();
  if (!doc.body) return limiters;

  const counts = new Map();
  let total = 0;
  for (const block of doc.body.querySelectorAll(BLOCK_SELECTOR)) {
    if (block.textContent.trim() === '') continue;
    total++;
    for (let element = block.parentElement; element; element = element.parentElement) {
      counts.set(element, (counts.get(element) ?? 0) + 1);
    }
  }
  const minCount = Math.max(1, Math.ceil(total * MIN_CONTAINER_SHARE));
  for (const [element, count] of counts) {
    if (count < minCount) continue;
    const kinds = widthLimits(win, element);
    if (kinds.length > 0) limiters.set(element, { kinds, pad: 0 });
  }

  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_ELEMENT, (node) =>
    OPAQUE_ELEMENTS.has(node.localName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  );
  while (walker.nextNode()) {
    const element = walker.currentNode;
    if (!limiters.has(element) && isLimitedTextBlock(win, element)) limiters.set(element, { kinds: ['max'], pad: 0 });
  }

  for (const [element, limiter] of limiters) {
    let isOuter = true;
    for (let parent = element.parentElement; parent && isOuter; parent = parent.parentElement) {
      isOuter = !limiters.has(parent);
    }
    if (!isOuter) continue;
    const style = win.getComputedStyle(element);
    limiter.kinds.push('outer');
    limiter.pad = Math.max(parseFloat(style.paddingLeft) || 0, parseFloat(style.paddingRight) || 0);
  }
  return limiters;
}

/** 自己設定了 max-width 的內文區塊：一般排版裡的區塊元素，裡面沒有圖片或圖表。 */
function isLimitedTextBlock(win, element) {
  const style = win.getComputedStyle(element);
  if (!style.maxWidth.endsWith('px') || !BLOCK_DISPLAYS.includes(style.display)) return false;
  if (style.position === 'absolute' || style.position === 'fixed') return false;
  const parent = element.parentElement;
  if (!parent || !FLOW_DISPLAYS.includes(win.getComputedStyle(parent).display)) return false;
  return !element.matches(MEDIA_SELECTOR) && !element.querySelector(MEDIA_SELECTOR) && element.textContent.trim() !== '';
}

/** @returns {string[]} 'max' 是有 max-width，'fixed' 是比外層窄而且置中，通常是固定的 width */
function widthLimits(win, element) {
  const style = win.getComputedStyle(element);
  if (['inline', 'contents', 'none'].includes(style.display)) return [];
  const kinds = [];
  // max-width 的計算值：長度一律換算成 px，百分比維持百分比，沒有設定是 none。
  if (style.maxWidth.endsWith('px')) kinds.push('max');

  const parent = element.parentElement;
  if (parent) {
    const parentStyle = win.getComputedStyle(parent);
    // 只看一般的區塊排版。flex、grid 裡比較窄的多半是側欄旁的欄位，改了會弄亂版面。
    const isFlow = FLOW_DISPLAYS.includes(parentStyle.display);
    const inner = parent.clientWidth - parseFloat(parentStyle.paddingLeft) - parseFloat(parentStyle.paddingRight);
    const left = parseFloat(style.marginLeft);
    const isCentered = left > 1 && Math.abs(left - parseFloat(style.marginRight)) <= 1;
    if (isFlow && isCentered && element.getBoundingClientRect().width < inner - 1) kinds.push('fixed');
  }
  return kinds;
}

class WideLayout extends Component {
  constructor(session) {
    super();
    this.session = session;
    this.settings = () => session.frame.plugin.settings;
    /** @type {Element[]} */
    this.marked = [];
  }

  onload() {
    const { doc, win } = this.session;
    this.styleEl = doc.createElement('style');
    this.styleEl.textContent = WIDE_CSS;
    doc.head.append(this.styleEl);
    this.update();

    // 文章的 media query 可能在視窗變寬時才加上寬度限制，所以要重新判斷。
    const requestUpdate = debounce(() => this.update(), RESIZE_DELAY_MS, true);
    this.registerDomEvent(win, 'resize', () => requestUpdate());
    this.register(() => {
      requestUpdate.cancel();
      this.mark(new Map());
      this.styleEl.remove();
    });
  }

  /** 依照目前的設定和視窗大小重新判斷，並留在原本讀到的段落。 */
  update() {
    const { doc, iframe } = this.session;
    const scroller = doc.scrollingElement;
    const position = iframe.clientHeight > 0 ? readPosition(scroller) : null;

    this.styleEl.disabled = true;
    const limiters = this.settings().fullWidth ? findWidthLimiters(doc) : new Map();
    this.mark(limiters);
    this.styleEl.disabled = limiters.size === 0;

    // 寬度改變後文字重新換行，頁面高度跟著變，applyPosition 會改用段落定位。
    if (position) applyPosition(scroller, position);
  }

  /** @param {Map<Element, { kinds: string[], pad: number }>} limiters */
  mark(limiters) {
    for (const element of this.marked) {
      if (limiters.has(element)) continue;
      element.removeAttribute(WIDE_ATTR);
      element.style.removeProperty(WIDE_PAD_VAR);
    }
    for (const [element, { kinds, pad }] of limiters) {
      element.setAttribute(WIDE_ATTR, kinds.join(' '));
      if (kinds.includes('outer')) element.style.setProperty(WIDE_PAD_VAR, `${pad}px`);
      else element.style.removeProperty(WIDE_PAD_VAR);
    }
    this.marked = [...limiters.keys()];
  }
}

/* ---------- 閱讀位置 ---------- */

class ScrollKeeper extends Component {
  constructor(session) {
    super();
    this.session = session;
    this.isShown = false;
  }

  onload() {
    const { iframe, win } = this.session;
    this.isShown = iframe.clientHeight > 0;
    this.land();
    this.registerDomEvent(win, 'scroll', () => this.handleScroll(), { passive: true });

    const observer = new ResizeObserver(() => {
      const wasShown = this.isShown;
      this.isShown = iframe.clientHeight > 0;
      if (this.isShown && !wasShown) this.land();
    });
    observer.observe(iframe);
    this.register(() => observer.disconnect());
  }

  land() {
    const { frame, doc, iframe } = this.session;
    // 隱藏的分頁沒有版面，捲不動。等它顯示時再捲。
    if (!frame.landing || iframe.clientHeight === 0) return;
    if ('subpath' in frame.landing) {
      scrollToFragment(doc, frame.landing.subpath);
      frame.landing = { position: readPosition(doc.scrollingElement) };
    } else {
      applyPosition(doc.scrollingElement, frame.landing.position);
    }
  }

  handleScroll() {
    const { frame, doc, iframe } = this.session;
    // 分頁被隱藏的瞬間，瀏覽器會送出位置為 0 的捲動事件，不能當成使用者的捲動。
    if (!this.isShown || iframe.clientHeight === 0) return;
    const position = readPosition(doc.scrollingElement);
    frame.landing = { position };
    frame.onScroll(position);
  }
}

/* ---------- 標記 ---------- */

class Highlighter extends Component {
  constructor(session) {
    super();
    this.session = session;
    this.store = session.frame.plugin.highlights;
    /** @type {{ highlight: Highlight, range: Range | null }[]} 上次繪製的結果，找不到位置的 range 為 null */
    this.entries = [];
    this.isPressing = false;
  }

  get path() {
    return this.session.frame.file.path;
  }

  onload() {
    const { doc, win } = this.session;
    this.toolbar = this.addChild(new Toolbar(this.session));
    this.endFlash = debounce(() => paint(win, 'hr-flash', []), FLASH_MS, true);

    this.repaint();
    this.registerEvent(
      this.store.on('change', (path) => {
        if (path === this.path) this.repaint();
      }),
    );

    // 文章的滑桿會重寫文字，原本的 Range 會因此縮成空的，要重新定位。
    const requestRepaint = debounce(() => this.repaint(), REPAINT_DELAY_MS);
    this.register(() => requestRepaint.cancel());
    const observer = new MutationObserver(() => {
      if (this.entries.length > 0) requestRepaint();
    });
    observer.observe(doc.body, { childList: true, characterData: true, subtree: true });
    this.register(() => observer.disconnect());

    // 用 selectionchange 而不是只看 mouseup，鍵盤和觸控選取才會出現工具列。拖曳途中先不顯示。
    const requestOffer = debounce(() => this.offerSelection(), SELECTION_DELAY_MS, true);
    this.register(() => requestOffer.cancel());
    this.registerDomEvent(doc, 'selectionchange', requestOffer);
    this.registerDomEvent(doc, 'pointerdown', () => {
      this.isPressing = true;
    });
    for (const type of ['pointerup', 'pointercancel']) {
      this.registerDomEvent(doc, type, () => {
        this.isPressing = false;
        requestOffer();
      });
    }
    this.registerDomEvent(doc, 'click', (event) => this.offerEntry(event));
  }

  /** 依照 store 的內容重畫全部標記。重複呼叫的結果相同。 */
  repaint() {
    const { doc, win } = this.session;
    const highlights = this.store.list(this.path);
    if (highlights.length === 0 && this.entries.length === 0) return;

    const model = buildTextModel(doc.body);
    this.entries = highlights.map((highlight) => {
      const span = locate(model, highlight);
      return { highlight, range: span && rangeFromSpan(model, span) };
    });
    for (const color of COLORS) {
      const painted = this.entries.filter(({ highlight, range }) => range && highlight.color === color);
      paint(win, `hr-${color}`, painted.map(({ range }) => range));
    }
  }

  offerSelection() {
    const selection = this.session.win.getSelection();
    if (this.isPressing || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (!spanFromRange(buildTextModel(this.session.doc.body), range)) return;

    this.toolbar.show(range.getBoundingClientRect(), {
      onPick: (color) => {
        // 顯示工具列之後文章可能重寫過文字，用當下的選取範圍重算。
        const model = buildTextModel(this.session.doc.body);
        const span = spanFromRange(model, range);
        selection.removeAllRanges();
        if (span) this.store.add(this.path, createHighlight(model, span, color));
      },
    });
  }

  offerEntry(event) {
    if (!this.session.win.getSelection().isCollapsed) return;
    const hits = [];
    for (const { highlight, range } of this.entries) {
      // 行距大的文章，兩行塗色之間有幾 px 的空隙，點在空隙裡也算點到標記。
      const rect = Array.from(range?.getClientRects() ?? []).find(
        ({ left, right, top, bottom }) =>
          event.clientX >= left &&
          event.clientX <= right &&
          event.clientY >= top - CLICK_TOLERANCE_PX &&
          event.clientY <= bottom + CLICK_TOLERANCE_PX,
      );
      if (rect) hits.push({ highlight, rect });
    }
    if (hits.length === 0) return;

    const { highlight, rect } = hits.reduce((a, b) => (b.highlight.text.length < a.highlight.text.length ? b : a));
    this.toolbar.show(rect, {
      color: highlight.color,
      onPick: (color) => this.store.recolor(this.path, highlight.id, color),
      onDelete: () => this.store.remove(this.path, highlight.id),
    });
  }

  /** 捲到某個標記，閃一下讓人看到它在哪裡。 */
  reveal(range) {
    revealRange(range);
    paint(this.session.win, 'hr-flash', [range], 1);
    this.endFlash();
  }
}

/** 浮在 iframe 上方的顏色按鈕。放在 iframe 外面，才不會更動文章的內容。 */
class Toolbar extends Component {
  constructor(session) {
    super();
    this.session = session;
    this.el = createDiv({ cls: 'html-reader-toolbar', attr: { role: 'toolbar', 'aria-label': '標記' } });
  }

  onload() {
    const { frame, doc } = this.session;
    this.hide();
    frame.rootEl.append(this.el);
    this.register(() => this.el.remove());

    // 不擋下 mousedown 的話，焦點會離開文章，選取的文字也跟著取消。
    this.registerDomEvent(this.el, 'mousedown', (event) => event.preventDefault());

    const hide = () => this.hide();
    this.registerDomEvent(doc, 'pointerdown', hide);
    this.registerDomEvent(doc, 'keydown', hide);
    this.registerDomEvent(doc, 'scroll', hide, { capture: true, passive: true });
    this.registerDomEvent(frame.rootEl.ownerDocument, 'pointerdown', (event) => {
      if (!this.el.contains(event.target)) this.hide();
    });
  }

  hide() {
    this.el.hide();
  }

  /**
   * @param {DOMRect} rect 要避開的文字，座標以 iframe 的左上角為原點
   * @param {{ color?: string, onPick: (color: string) => void, onDelete?: () => void }} options
   */
  show(rect, { color: currentColor, onPick, onDelete }) {
    this.el.empty();
    const addButton = (cls, label, onClick) => {
      const button = this.el.createEl('button', { cls: ['clickable-icon', cls], attr: { 'aria-label': label } });
      button.addEventListener('click', () => {
        this.hide();
        onClick();
      });
      return button;
    };
    for (const color of COLORS) {
      const button = addButton('html-reader-dot', `${COLOR_NAMES[color]}標記`, () => onPick(color));
      button.dataset.color = color;
      button.setAttribute('aria-pressed', String(color === currentColor));
    }
    if (onDelete) setIcon(addButton('html-reader-delete', '刪除標記', onDelete), 'trash-2');
    this.el.show();
    this.moveTo(rect);
  }

  moveTo(rect) {
    const { frame, iframe } = this.session;
    const gap = 8;
    const maxLeft = frame.rootEl.clientWidth - this.el.offsetWidth - gap;
    const maxTop = frame.rootEl.clientHeight - this.el.offsetHeight - gap;
    const above = rect.top - this.el.offsetHeight - gap;
    const top = iframe.offsetTop + (above >= gap ? above : rect.bottom + gap);
    const left = iframe.offsetLeft + rect.left + (rect.width - this.el.offsetWidth) / 2;
    this.el.setCssStyles({
      top: `${Math.max(gap, Math.min(top, maxTop))}px`,
      left: `${Math.max(gap, Math.min(left, maxLeft))}px`,
    });
  }
}

/** 這個檔案的所有標記，依文章順序排列。目前內文裡找不到的排在最後，選了就刪除。 */
class HighlightListModal extends FuzzySuggestModal {
  constructor(app, highlighter) {
    super(app);
    this.highlighter = highlighter;
    this.limit = Infinity;
    this.emptyStateText = '這個檔案還沒有標記';
    this.setPlaceholder('搜尋標記的文字');
  }

  getItems() {
    const { entries } = this.highlighter;
    return [
      ...entries
        .filter(({ range }) => range)
        .sort((a, b) => a.range.compareBoundaryPoints(Range.START_TO_START, b.range)),
      ...entries.filter(({ range }) => !range),
    ];
  }

  getItemText({ highlight }) {
    return highlight.text;
  }

  renderSuggestion(match, el) {
    const { highlight, range } = match.item;
    el.addClass('html-reader-list-item');
    el.createSpan({ cls: 'html-reader-dot', attr: { 'data-color': highlight.color } });
    const contentEl = el.createDiv();
    super.renderSuggestion(match, contentEl.createDiv({ cls: 'html-reader-list-text' }));
    if (!range) contentEl.createDiv({ cls: 'html-reader-list-missing', text: '目前的內文裡找不到，選取就刪除' });
  }

  onChooseItem({ highlight, range }) {
    if (range) this.highlighter.reveal(range);
    else this.highlighter.store.remove(this.highlighter.path, highlight.id);
  }
}

/* ---------- 尋找 ---------- */

class FindBar extends Component {
  constructor(session) {
    super();
    this.session = session;
    this.index = 0;
    this.el = createDiv({ cls: 'html-reader-find' });
  }

  onload() {
    this.el.hide();
    this.session.frame.rootEl.prepend(this.el);
    this.register(() => this.el.remove());

    this.inputEl = this.el.createEl('input', {
      type: 'text',
      attr: { placeholder: '在文章中尋找', 'aria-label': '在文章中尋找', spellcheck: 'false' },
    });
    this.countEl = this.el.createSpan({ cls: 'html-reader-find-count' });
    const addButton = (icon, label, onClick) => {
      const button = this.el.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': label } });
      setIcon(button, icon);
      button.addEventListener('click', onClick);
    };
    addButton('chevron-up', '上一個', () => this.goTo(this.index - 1));
    addButton('chevron-down', '下一個', () => this.goTo(this.index + 1));
    addButton('x', '關閉', () => this.close());

    this.registerDomEvent(this.inputEl, 'input', () => this.search());
    this.registerDomEvent(this.inputEl, 'keydown', (event) => {
      // 用輸入法選字時的 Enter 和 Escape 是給輸入法的。
      if (event.isComposing) return;
      if (event.key === 'Enter') this.goTo(this.index + (event.shiftKey ? -1 : 1));
      else if (event.key === 'Escape') this.close();
    });
    this.registerDomEvent(this.session.doc, 'keydown', (event) => {
      if (Keymap.isModifier(event, 'Mod') && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        this.open();
      } else if (event.key === 'Escape' && this.el.isShown()) {
        this.close();
      }
    });
  }

  open() {
    const selected = this.session.win.getSelection().toString().trim();
    if (selected && !selected.includes('\n')) this.inputEl.value = selected;
    this.el.show();
    this.inputEl.focus();
    this.inputEl.select();
    this.search();
  }

  close() {
    this.el.hide();
    this.show([]);
    this.session.win.focus();
  }

  /** 從目前看到的地方開始找，才不會一打字就跳回文章開頭。 */
  search() {
    const matches = this.findMatches();
    const nearest = matches.findIndex((range) => range.getBoundingClientRect().top >= 0);
    this.show(matches, Math.max(0, nearest));
  }

  /** 每次都重新尋找，滑桿改寫過的文字才不會留下失效的結果。 */
  goTo(index) {
    this.show(this.findMatches(), index);
  }

  /** @returns {Range[]} */
  findMatches() {
    const query = this.inputEl.value.replace(/\s+/g, ' ');
    if (query.trim() === '') return [];
    const model = buildTextModel(this.session.doc.body);
    const matches = [];
    for (const span of findSpans(model.text, escapeRegExp(query), 'gi')) {
      const range = rangeFromSpan(model, span);
      // 沒有顯示出來的文字（例如別的頁籤）捲不過去，不列入結果。
      if (range.getClientRects().length > 0) matches.push(range);
      if (matches.length === MAX_MATCHES) break;
    }
    return matches;
  }

  show(matches, index = 0) {
    const { win } = this.session;
    const total = matches.length;
    this.index = total === 0 ? 0 : (index + total) % total;
    paint(win, 'hr-find', matches, 2);
    paint(win, 'hr-find-current', matches.slice(this.index, this.index + 1), 3);
    this.countEl.setText(`${total === 0 ? 0 : this.index + 1} / ${total}${total === MAX_MATCHES ? '+' : ''}`);
    if (total > 0) revealRange(matches[this.index]);
  }
}
