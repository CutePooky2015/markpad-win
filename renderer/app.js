(function () {
  'use strict';

  /* =========================================================
   * 基础
   * ========================================================= */

  const host = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.native;

  function post(cmd, payload) {
    const body = Object.assign({ cmd: cmd }, payload || {});
    if (host) {
      host.postMessage(body);
    } else {
      console.log('[no host]', body);
    }
  }

  const editor = document.getElementById('wysiwyg');
  const docTitle = document.getElementById('doc-title');
  const paper = document.getElementById('paper');
  const canvas = document.getElementById('canvas');
  const source = document.getElementById('source');
  const toolbar = document.getElementById('toolbar');
  const styleSelect = document.getElementById('style-select');
  const modeBtn = document.getElementById('mode-btn');
  const statusName = document.getElementById('status-name');
  const statusDot = document.getElementById('status-dot');
  const statusSave = document.getElementById('status-save');
  const statusMode = document.getElementById('status-mode');
  const statusBlock = document.getElementById('status-block');
  const statusCount = document.getElementById('status-count');
  const statusVersion = document.getElementById('status-version');
  const toastEl = document.getElementById('toast');
  const sidebarEl = document.getElementById('sidebar');
  const panelFiles = document.getElementById('panel-files');
  const panelOutline = document.getElementById('panel-outline');
  const fileTreeEl = document.getElementById('file-tree');
  const outlineListEl = document.getElementById('outline-list');
  const workspaceLabel = document.getElementById('workspace-label');
  const btnChooseFolder = document.getElementById('btn-choose-folder');
  const btnNewFile = document.getElementById('btn-new-file');
  const btnNewGroup = document.getElementById('btn-new-group');
  const btnSettings = document.getElementById('btn-settings');
  const fontSelect = document.getElementById('font-select');
  const sizeSelect = document.getElementById('size-select');
  const sizeDec = document.getElementById('size-dec');
  const sizeInc = document.getElementById('size-inc');

  const settingsMask = document.getElementById('settings-mask');
  const setUiFont = document.getElementById('set-ui-font');
  const setUiSize = document.getElementById('set-ui-size');
  const setTheme = document.getElementById('set-theme');
  const setShowExt = document.getElementById('set-show-ext');
  const setAutoSave = document.getElementById('set-autosave');
  const setIntervalInput = document.getElementById('set-interval');
  const setBackup = document.getElementById('set-backup');

  const state = {
    mode: 'wysiwyg',
    name: '未命名',
    path: null,
    saved: false,
    dirty: false,
    tab: 'files',
    imageMap: new Map() // dataURI -> 相对路径
  };

  const tree = {
    workspace: { path: '', name: '' },
    nodes: [],
    collapsed: new Set()
  };

  // 虚拟分组「未分组」的占位路径，不代表真实目录
  const UNGROUPED_PATH = '__ungrouped__';

  let revision = 0;
  let savedRevision = 0;
  let saveTimer = null;
  let pendingRevision = 0;
  let savedRange = null;
  let toastTimer = null;
  let dragPath = null;

  /* =========================================================
   * 设置
   * ========================================================= */

  const SETTINGS_KEY = 'markpad.settings';
  const defaultSettings = {
    uiFont: '',
    uiSize: 13,
    theme: 'auto',
    showExt: false,
    autoSave: true,
    intervalMin: 1,
    backup: true
  };

  function readJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const value = JSON.parse(raw);
      return value === null || value === undefined ? fallback : value;
    } catch (err) {
      return fallback;
    }
  }

  const settings = Object.assign({}, defaultSettings, readJSON(SETTINGS_KEY, {}));
  if (typeof settings.intervalMin !== 'number' || !isFinite(settings.intervalMin)) settings.intervalMin = 1;
  settings.intervalMin = Math.min(60, Math.max(1, Math.round(settings.intervalMin)));

  const themeQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function isDarkNow() {
    if (settings.theme === 'dark') return true;
    if (settings.theme === 'light') return false;
    return !!(themeQuery && themeQuery.matches);
  }

  function applyTheme(push) {
    const dark = isDarkNow();
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    if (push !== false) post('theme', { dark: dark });
  }

  function saveSettings() {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }

  function pushSettings() {
    post('settings', {
      autoSave: settings.autoSave,
      intervalMin: settings.intervalMin,
      backup: settings.backup
    });
  }

  function applyUiSettings() {
    const root = document.documentElement;
    if (settings.uiFont) root.style.setProperty('--ui-font', settings.uiFont);
    else root.style.removeProperty('--ui-font');
    root.style.setProperty('--ui-size', (Number(settings.uiSize) || 13) + 'px');
    applyTheme();
  }

  const KEEP_EXT = /\.(md|markdown|mdown|mkd|mdx|txt|text)$/i;

  function displayName(name) {
    if (!name) return '';
    return settings.showExt ? name : name.replace(KEEP_EXT, '');
  }

  /* =========================================================
   * Markdown <-> HTML
   * ========================================================= */

  marked.setOptions({ gfm: true, breaks: true });

  const turndown = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    fence: '```',
    emDelimiter: '*',
    strongDelimiter: '**',
    linkStyle: 'inlined'
  });

  if (window.turndownPluginGfm) {
    turndown.use(turndownPluginGfm.gfm);
  }

  turndown.addRule('markpadImage', {
    filter: 'img',
    replacement: function (content, node) {
      const raw = node.getAttribute('src') || '';
      const path = node.getAttribute('data-path') || (raw.indexOf('data:') === 0 ? state.imageMap.get(raw) : raw);
      if (!path) return '';
      const alt = node.getAttribute('alt') || '';
      const title = node.getAttribute('title');
      return '![' + alt + '](' + path + (title ? ' "' + title + '"' : '') + ')';
    }
  });

  turndown.addRule('markpadPre', {
    filter: function (node) { return node.nodeName === 'PRE'; },
    replacement: function (content, node) {
      const codeEl = node.querySelector('code');
      let lang = '';
      if (codeEl) {
        const cls = codeEl.getAttribute('class') || '';
        const m = cls.match(/language-([\w+#-]+)/);
        if (m) lang = m[1];
      }
      const code = (codeEl ? codeEl.textContent : node.textContent).replace(/\n+$/, '');
      return '\n\n```' + lang + '\n' + code + '\n```\n\n';
    }
  });

  turndown.addRule('markpadEmptyBlock', {
    filter: function (node) {
      return /^(P|DIV)$/.test(node.nodeName) && !node.textContent.trim() && !node.querySelector('img,hr,table,pre');
    },
    replacement: function () { return ''; }
  });

  const ALLOWED_ATTRS = ['href', 'src', 'alt', 'title', 'colspan', 'rowspan', 'data-path'];

  function normalizeHtml(html) {
    const doc = document.implementation.createHTMLDocument('markpad');
    doc.body.innerHTML = html;

    // 把 span 上的视觉样式还原成语义标签
    doc.body.querySelectorAll('span[style]').forEach(function (el) {
      const s = el.style;
      const weight = (s.fontWeight || '').toLowerCase();
      const bold = weight === 'bold' || /^[6-9]00$/.test(weight);
      const italic = /italic/.test((s.fontStyle || '').toLowerCase());
      const strike = /line-through/.test((s.textDecoration || s.textDecorationLine || '').toLowerCase());
      let tag = null;
      if (bold) tag = 'strong';
      else if (italic) tag = 'em';
      else if (strike) tag = 's';
      if (tag) {
        const wrapper = doc.createElement(tag);
        wrapper.innerHTML = el.innerHTML;
        el.replaceWith(wrapper);
      }
    });

    doc.body.querySelectorAll('b').forEach(function (el) { el.outerHTML = '<strong>' + el.innerHTML + '</strong>'; });
    doc.body.querySelectorAll('i').forEach(function (el) { el.outerHTML = '<em>' + el.innerHTML + '</em>'; });
    doc.body.querySelectorAll('strike, del').forEach(function (el) { el.outerHTML = '<s>' + el.innerHTML + '</s>'; });

    // 去掉多余属性（保留代码块语言标记）
    doc.body.querySelectorAll('*').forEach(function (el) {
      Array.prototype.slice.call(el.attributes).forEach(function (attr) {
        if (ALLOWED_ATTRS.indexOf(attr.name) !== -1) return;
        if (attr.name === 'class' && el.nodeName === 'CODE' && /^language-/.test(attr.value)) return;
        el.removeAttribute(attr.name);
      });
    });

    // 块级包裹统一成段落
    doc.body.querySelectorAll('div, section, article, header, footer, main, aside, figure').forEach(function (el) {
      if (el.querySelector('table, pre, ul, ol, blockquote')) return;
      const p = doc.createElement('p');
      p.innerHTML = el.innerHTML;
      el.replaceWith(p);
    });

    // 解包 span
    doc.body.querySelectorAll('span').forEach(function (el) {
      const parent = el.parentNode;
      if (!parent) return;
      while (el.firstChild) parent.insertBefore(el.firstChild, el);
      el.remove();
    });

    // 清理空段落
    doc.body.querySelectorAll('p').forEach(function (p) {
      if (!p.textContent.trim() && !p.querySelector('img, hr, br, table')) p.remove();
    });

    return doc.body.innerHTML;
  }

  function htmlToMarkdown(html) {
    if (!html) return '';
    const cleaned = normalizeHtml(html);
    let md = turndown.turndown(cleaned);
    md = md.replace(/\u00a0/g, ' ');
    md = md.replace(/\u200b/g, '');
    // 压缩列表符号后的多余空格，让源文件更整洁
    md = md.replace(/^([ \t]*)([-*+]) {2,}/gm, '$1$2 ');
    md = md.replace(/^([ \t]*)(\d+\.) {2,}/gm, '$1$2 ');
    md = md.replace(/\n{3,}/g, '\n\n');
    return md.trim();
  }

  function markdownToHtml(md) {
    if (!md || !md.trim()) return '';
    return marked.parse(md);
  }

  function rebindImages(html, images) {
    if (!images || !images.length) return html;
    const doc = document.implementation.createHTMLDocument('markpad');
    doc.body.innerHTML = html;
    doc.body.querySelectorAll('img').forEach(function (img) {
      const src = img.getAttribute('src') || '';
      if (src.indexOf('data:') === 0) return;
      const clean = decodeURI(src).replace(/^\.\//, '');
      const hit = images.find(function (x) { return x.path === src || x.path === clean; });
      if (hit) {
        img.setAttribute('data-path', hit.path);
        img.setAttribute('src', hit.dataURI);
        state.imageMap.set(hit.dataURI, hit.path);
      }
    });
    return doc.body.innerHTML;
  }

  /* =========================================================
   * 文档装载与序列化
   * ========================================================= */

  function setMarkdown(md, images) {
    let html = markdownToHtml(md);
    html = rebindImages(html, images);
    editor.innerHTML = html;
    refreshEmptyState();
    updateCount();
    canvas.scrollTop = 0;
  }

  /// 把 Markdown 首行的一级标题拆成「文章标题 + 正文」
  function splitTitle(markdown) {
    const text = (markdown || '').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    let index = 0;
    while (index < lines.length && !lines[index].trim()) index++;
    if (index < lines.length) {
      const match = lines[index].match(/^#\s+(.+)$/);
      if (match) {
        return {
          title: match[1].trim(),
          body: lines.slice(index + 1).join('\n').replace(/^\n+/, '')
        };
      }
    }
    return { title: '', body: text };
  }

  /// 把「文章标题 + 正文」合成完整 Markdown
  function composeMarkdown(bodyMarkdown) {
    const title = (docTitle.value || '').trim().replace(/\s+/g, ' ');
    const body = (bodyMarkdown || '').replace(/^\n+/, '').trim();
    if (!title) return body ? body + '\n' : '';
    return '# ' + title + '\n\n' + (body ? body + '\n' : '');
  }

  function serialize() {
    if (state.mode === 'source') {
      return source.value.trim() ? source.value.replace(/\s+$/, '') + '\n' : '';
    }
    return composeMarkdown(htmlToMarkdown(editor.innerHTML));
  }

  function plainText() {
    if (state.mode === 'source') return source.value;
    const title = (docTitle.value || '').trim();
    const body = editor.innerText || '';
    return title ? title + '\n\n' + body : body;
  }

  function serializeForSource() {
    return composeMarkdown(htmlToMarkdown(editor.innerHTML)).replace(/\s+$/, '');
  }

  /* =========================================================
   * 状态与提示
   * ========================================================= */

  function showToast(text) {
    toastEl.textContent = text;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, 2400);
  }

  function updateStatus() {
    statusName.textContent = displayName(state.name);
    statusName.title = state.name;
    statusDot.className = 'dot' + (state.dirty ? '' : (state.saved ? ' saved' : ' idle'));
    if (!state.saved) {
      statusSave.textContent = state.dirty ? '未保存' : '尚未保存';
    } else {
      statusSave.textContent = state.dirty ? '编辑中…' : '已保存';
    }
    statusMode.textContent = state.mode === 'source' ? 'Markdown 源码' : '所见即所得';
    if (state.mode === 'source') statusBlock.textContent = '源码';
    modeBtn.textContent = state.mode === 'source' ? '所见' : '源码';
    modeBtn.classList.toggle('is-on', state.mode === 'source');
  }

  function updateCount() {
    const text = state.mode === 'source' ? source.value : (editor.innerText || '');
    const count = text.replace(/\s/g, '').length;
    statusCount.textContent = count + ' 字';
  }

  function refreshEmptyState() {
    const has = editor.textContent.trim().length > 0 || editor.querySelector('img, hr, table, pre');
    editor.classList.toggle('is-empty', !has);
  }

  function markDirty() {
    revision += 1;
    state.dirty = true;
    updateStatus();
    post('state', { dirty: true });

    if (settings.autoSave && state.saved) {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(silentSave, settings.intervalMin * 60 * 1000);
    }
    updateCount();
    refreshEmptyState();
    scheduleOutline();
  }

  function silentSave() {
    if (!settings.autoSave) return;
    if (!state.saved) return;
    pendingRevision = revision;
    post('save', { markdown: serialize() });
  }

  /* =========================================================
   * 编辑命令
   * ========================================================= */

  function placeCaret(node) {
    const range = document.createRange();
    range.selectNodeContents(node);
    range.collapse(true);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function placeCaretAtStart() {
    editor.focus();
    const first = editor.firstElementChild;
    if (!first) return;
    placeCaret(first);
  }

  function closestTag(node, names) {
    if (!node) return null;
    let el = node.nodeType === 3 ? node.parentNode : node;
    while (el && el !== editor) {
      if (names.indexOf(el.nodeName) !== -1) return el;
      el = el.parentNode;
    }
    return null;
  }

  function currentBlock() {
    const sel = window.getSelection();
    if (!sel || !sel.anchorNode) return null;
    let el = sel.anchorNode.nodeType === 3 ? sel.anchorNode.parentNode : sel.anchorNode;
    while (el && el !== editor) {
      if (/^(P|H1|H2|H3|H4|H5|H6|BLOCKQUOTE|PRE|LI|DIV|TD|TH)$/.test(el.nodeName)) return el;
      el = el.parentNode;
    }
    if (el === editor) return null;
    return null;
  }

  const BLOCK_LABELS = {
    p: '正文',
    h1: '标题 1',
    h2: '标题 2',
    h3: '标题 3',
    blockquote: '引用',
    pre: '代码块'
  };

  function syncStyleSelect() {
    const block = currentBlock();
    const tag = block ? block.nodeName.toLowerCase() : 'p';
    const value = BLOCK_LABELS[tag] ? tag : 'p';
    styleSelect.value = value;
    statusBlock.textContent = tag === 'li' ? '列表' : BLOCK_LABELS[value];
  }

  function setBlock(tag) {
    editor.focus();
    const block = currentBlock();
    const current = block ? block.nodeName.toLowerCase() : '';
    const target = current === tag ? 'p' : tag;
    document.execCommand('formatBlock', false, '<' + target + '>');
    syncStyleSelect();
  }

  function toggleList(kind) {
    editor.focus();
    const commands = { ul: 'insertUnorderedList', ol: 'insertOrderedList' };
    const inList = closestTag(window.getSelection().anchorNode, ['UL', 'OL']);
    if (inList) {
      const current = inList.nodeName.toLowerCase();
      document.execCommand(commands[current]);
      if (current !== kind) document.execCommand(commands[kind]);
    } else {
      document.execCommand(commands[kind]);
    }
    syncStyleSelect();
  }

  function insertTable() {
    const cols = 3;
    const rows = 3;
    let html = '<table><thead><tr>';
    for (let i = 0; i < cols; i++) html += '<th>标题 ' + (i + 1) + '</th>';
    html += '</tr></thead><tbody>';
    for (let r = 0; r < rows; r++) {
      html += '<tr>';
      for (let c = 0; c < cols; c++) html += '<td><br></td>';
      html += '</tr>';
    }
    html += '</tbody></table><p><br></p>';
    editor.focus();
    document.execCommand('insertHTML', false, html);
  }

  function insertLink() {
    const sel = window.getSelection();
    const selectedText = sel ? sel.toString() : '';
    const anchor = closestTag(sel && sel.anchorNode, ['A']);
    showModal('插入链接', anchor ? (anchor.getAttribute('href') || '') : 'https://', function (value) {
      if (!value) return;
      if (anchor) { anchor.setAttribute('href', value); return; }
      editor.focus();
      if (selectedText) {
        document.execCommand('createLink', false, value);
        const created = closestTag(window.getSelection().anchorNode, ['A']);
        if (created) created.setAttribute('href', value);
      } else {
        document.execCommand('insertHTML', false,
          '<a href="' + escapeAttr(value) + '">' + escapeHtml(value) + '</a>');
      }
      markDirty();
    });
  }

  function exec(cmd) {
    switch (cmd) {
      case 'toggleSource': toggleSource(); return;
      case 'toggleSidebar': toggleSidebar(); return;
      case 'open': post('open'); return;
      case 'save': post('save', { markdown: serialize() }); return;
      case 'chooseFolder': post('chooseFolder'); return;
      case 'zoomIn': stepDocSize(1); return;
      case 'zoomOut': stepDocSize(-1); return;
      case 'zoomReset': applyDocSize(DEFAULT_DOC_SIZE); return;
      case 'settings': openSettings(); return;
      case 'image':
        if (state.mode === 'source') { showToast('请切换回所见即所得模式再插入图片'); return; }
        saveSelection();
        post('pickImage');
        return;
      default: break;
    }

    if (state.mode === 'source') {
      sourceCommand(cmd);
      return;
    }

    editor.focus();

    switch (cmd) {
      case 'undo': document.execCommand('undo'); break;
      case 'redo': document.execCommand('redo'); break;
      case 'bold': document.execCommand('bold'); break;
      case 'italic': document.execCommand('italic'); break;
      case 'strike': document.execCommand('strikeThrough'); break;
      case 'h1': case 'h2': case 'h3': setBlock(cmd); break;
      case 'paragraph': setBlock('p'); break;
      case 'quote': setBlock('blockquote'); break;
      case 'code': setBlock('pre'); break;
      case 'ul': toggleList('ul'); break;
      case 'ol': toggleList('ol'); break;
      case 'hr': document.execCommand('insertHorizontalRule'); break;
      case 'table': insertTable(); break;
      case 'link': insertLink(); break;
      case 'clear':
        document.execCommand('removeFormat');
        document.execCommand('formatBlock', false, '<p>');
        break;
      default: return;
    }
    markDirty();
  }

  function toggleSource() {
    if (state.mode === 'wysiwyg') {
      source.value = serializeForSource();
      state.mode = 'source';
      document.body.classList.add('mode-source');
      source.focus();
    } else {
      const md = source.value;
      state.mode = 'wysiwyg';
      document.body.classList.remove('mode-source');
      const parts = splitTitle(md);
      docTitle.value = parts.title;
      setMarkdown(parts.body, null);
      editor.focus();
      syncStyleSelect();
    }
    updateStatus();
    updateCount();
    markDirty();
  }

  /* =========================================================
   * 源码模式下的命令
   * ========================================================= */

  function sourceCommand(cmd) {
    const start = source.selectionStart;
    const end = source.selectionEnd;
    const value = source.value;
    const selected = value.slice(start, end);

    function surround(before, after) {
      const text = before + selected + (after === undefined ? before : after);
      source.value = value.slice(0, start) + text + value.slice(end);
      source.selectionStart = start + before.length;
      source.selectionEnd = start + before.length + selected.length;
      afterEditSource();
    }

    function linePrefix(prefix) {
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      let lineEnd = value.indexOf('\n', end);
      if (lineEnd === -1) lineEnd = value.length;
      const block = value.slice(lineStart, lineEnd);
      const lines = block.split('\n').map(function (line, i) {
        const cleaned = line.replace(/^(\s*)(#{1,6}\s|>\s|[-*+]\s|\d+\.\s)?/, '$1');
        return prefix.replace(/\$n/g, String(i + 1)) + cleaned;
      });
      const replaced = lines.join('\n');
      source.value = value.slice(0, lineStart) + replaced + value.slice(lineEnd);
      source.selectionStart = lineStart;
      source.selectionEnd = lineStart + replaced.length;
      afterEditSource();
    }

    switch (cmd) {
      case 'bold': surround('**'); break;
      case 'italic': surround('*'); break;
      case 'strike': surround('~~'); break;
      case 'code': surround('\n```\n', '\n```\n'); break;
      case 'h1': linePrefix('# '); break;
      case 'h2': linePrefix('## '); break;
      case 'h3': linePrefix('### '); break;
      case 'paragraph': linePrefix(''); break;
      case 'quote': linePrefix('> '); break;
      case 'ul': linePrefix('- '); break;
      case 'ol': linePrefix('$n. '); break;
      case 'hr': surround('\n---\n'); break;
      case 'link': insertLinkSource(start, end, selected); break;
      default: break;
    }
  }

  function insertLinkSource(start, end, selected) {
    const value = source.value;
    showModal('插入链接', 'https://', function (url) {
      if (!url) return;
      const label = selected || url;
      const text = '[' + label + '](' + url + ')';
      source.value = value.slice(0, start) + text + value.slice(end);
      afterEditSource();
    });
  }

  function afterEditSource() {
    updateCount();
    markDirty();
    source.focus();
  }

  /* =========================================================
   * 输入增强
   * ========================================================= */

  /// 空文档里直接打字时，WebKit 会把文字放在 #wysiwyg 根下的裸文本节点里；
  /// 先把相邻裸文本节点包进 <p>，后续规则才能拿到块级容器。
  function wrapRootText() {
    const sel = window.getSelection();
    if (!sel || !sel.anchorNode || sel.anchorNode.nodeType !== 3) return;
    const node = sel.anchorNode;
    if (node.parentNode !== editor) return;
    const offset = sel.anchorOffset;
    const p = document.createElement('p');
    let start = node;
    while (start.previousSibling && start.previousSibling.nodeType === 3) start = start.previousSibling;
    let end = node;
    while (end.nextSibling && end.nextSibling.nodeType === 3) end = end.nextSibling;
    editor.insertBefore(p, start);
    let cur = start;
    while (cur) {
      const next = cur.nextSibling;
      p.appendChild(cur);
      if (cur === end) break;
      cur = next;
    }
    const range = document.createRange();
    range.setStart(node, Math.min(offset, node.length));
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  /// 光标所在的最外层编辑块（P / DIV 等直接子元素）
  function topBlock() {
    const sel = window.getSelection();
    if (!sel || !sel.anchorNode) return null;
    let el = sel.anchorNode.nodeType === 3 ? sel.anchorNode.parentNode : sel.anchorNode;
    while (el && el !== editor && el.parentNode !== editor) el = el.parentNode;
    if (!el || el === editor) return null;
    return el;
  }

  function focusEndOf(node) {
    const range = document.createRange();
    range.selectNodeContents(node);
    range.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    editor.focus();
  }

  function focusStartOf(node) {
    const range = document.createRange();
    range.setStart(node, 0);
    range.collapse(true);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    editor.focus();
  }

  /// 转换后的空块里放一个 <br>，避免 WebKit 在空标题/空引用里继续输入时另起段落
  function fillBlock(el, text) {
    if (text) {
      el.textContent = text;
      focusEndOf(el);
    } else {
      el.innerHTML = '<br>';
      focusStartOf(el);
    }
  }

  function replaceBlock(block, newEl, focusEl) {
    if (!block.parentNode) return;
    block.parentNode.replaceChild(newEl, block);
    if (focusEl) fillBlock(focusEl.el, focusEl.text);
    else fillBlock(newEl, '');
  }

  /// 中文输入法下可能输入全角符号，匹配前统一成半角（长度不变，便于保留原文）
  function normalizeRuleText(raw) {
    return raw
      .replace(/＃/g, '#')
      .replace(/＞/g, '>')
      .replace(/[－—–]/g, '-')
      .replace(/＊/g, '*')
      .replace(/＋/g, '+')
      .replace(/[．。]/g, '.')
      .replace(/[０-９]/g, function (ch) {
        return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
      });
  }

  function applyInputRules() {
    if (state.mode !== 'wysiwyg') return;
    wrapRootText();
    const block = topBlock();
    if (!block || !/^(P|DIV)$/.test(block.nodeName)) return;
    const raw = block.textContent || '';
    const text = normalizeRuleText(raw);
    // 保留原始文本（只裁掉前缀），避免把标题里的全角字符也改掉
    function restOf(match) {
      const rest = match[match.length - 1] || '';
      return raw.slice(raw.length - rest.length);
    }

    function contentOf(match) {
      return restOf(match).replace(/^\s+/, '');
    }

    // 标题：# / ## / ### 后面可直接跟内容，也可先打空格
    let match = text.match(/^(#{1,3})(.*)$/);
    if (match) {
      const rest = match[2];
      // 还没输入内容、或可能继续打 ## / ### 时先等待
      if (!rest || rest.charAt(0) === '#') return;
      const h = document.createElement('h' + match[1].length);
      replaceBlock(block, h, { el: h, text: contentOf(match) });
      markDirty();
      syncStyleSelect();
      return;
    }
    // 引用：> 后面可直接跟内容
    match = text.match(/^>(.*)$/);
    if (match) {
      if (!match[1]) return;
      const quote = document.createElement('blockquote');
      const p = document.createElement('p');
      quote.appendChild(p);
      replaceBlock(block, quote, { el: p, text: contentOf(match) });
      markDirty();
      syncStyleSelect();
      return;
    }
    // 无序列表：- / * / + 后面可直接跟内容
    match = text.match(/^[-*+](.*)$/);
    if (match) {
      if (!match[1]) return;
      const ul = document.createElement('ul');
      const li = document.createElement('li');
      ul.appendChild(li);
      replaceBlock(block, ul, { el: li, text: contentOf(match) });
      markDirty();
      syncStyleSelect();
      return;
    }
    // 有序列表：1. / 2. ... 后面可直接跟内容
    match = text.match(/^(\d+)[.、](.*)$/);
    if (match) {
      if (!match[2]) return;
      const ol = document.createElement('ol');
      if (match[1] !== '1') ol.setAttribute('start', match[1]);
      const li = document.createElement('li');
      ol.appendChild(li);
      replaceBlock(block, ol, { el: li, text: contentOf(match) });
      markDirty();
      syncStyleSelect();
      return;
    }
    // 代码块：输入 ``` 或 ```lang 即转换
    match = text.match(/^```([A-Za-z0-9_+-]*)\s?$/);
    if (match) {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      if (match[1]) code.className = 'language-' + match[1];
      pre.appendChild(code);
      replaceBlock(block, pre, { el: code, text: '' });
      markDirty();
      syncStyleSelect();
      return;
    }
  }

  function sanitizePasted(html) {
    const doc = document.implementation.createHTMLDocument('paste');
    doc.body.innerHTML = html;
    doc.body.querySelectorAll('script, style, meta, link, iframe, video, audio, form, input, button, nav, svg')
      .forEach(function (el) { el.remove(); });
    doc.body.querySelectorAll('*').forEach(function (el) {
      Array.prototype.slice.call(el.attributes).forEach(function (attr) {
        const name = attr.name.toLowerCase();
        if (name === 'href' || name === 'src' || name === 'alt' || name === 'title'
          || name === 'colspan' || name === 'rowspan') return;
        el.removeAttribute(attr.name);
      });
    });
    return doc.body.innerHTML;
  }

  function saveSelection() {
    const sel = window.getSelection();
    if (sel && sel.rangeCount && editor.contains(sel.anchorNode)) {
      savedRange = sel.getRangeAt(0).cloneRange();
    }
  }

  function restoreSelection() {
    editor.focus();
    if (!savedRange) return;
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(savedRange);
  }

  /* =========================================================
   * 公众号 / 导出
   * ========================================================= */

  const WECHAT_STYLE = {
    h1: 'font-size:22px;font-weight:700;line-height:1.4;margin:32px 0 16px;color:#1a1a1a;',
    h2: 'font-size:19px;font-weight:700;line-height:1.45;margin:28px 0 14px;color:#1a1a1a;',
    h3: 'font-size:17px;font-weight:600;line-height:1.5;margin:24px 0 12px;color:#1a1a1a;',
    p: 'font-size:16px;line-height:1.8;margin:0 0 16px;color:#3f3f3f;letter-spacing:0.02em;',
    blockquote: 'margin:0 0 16px;padding:10px 16px;border-left:3px solid #d0d0d0;background:#f8f8f8;color:#6a6a6a;font-size:15px;line-height:1.8;',
    pre: 'margin:0 0 16px;padding:14px 16px;background:#f7f7f8;border-radius:6px;overflow-x:auto;font-size:13px;line-height:1.7;',
    ul: 'margin:0 0 16px;padding-left:22px;',
    ol: 'margin:0 0 16px;padding-left:22px;',
    li: 'font-size:16px;line-height:1.8;margin:0 0 8px;color:#3f3f3f;',
    a: 'color:#576b95;text-decoration:none;',
    img: 'max-width:100%;height:auto;display:block;margin:0 auto 16px;border-radius:4px;',
    hr: 'border:none;border-top:1px solid #e6e6e6;margin:26px 0;',
    table: 'border-collapse:collapse;width:100%;margin:0 0 16px;font-size:14px;',
    th: 'border:1px solid #e0e0e0;padding:8px 10px;background:#fafafa;font-weight:600;text-align:left;',
    td: 'border:1px solid #e0e0e0;padding:8px 10px;text-align:left;',
    strong: 'font-weight:600;color:#1a1a1a;',
    em: 'font-style:italic;',
    s: 'text-decoration:line-through;',
    code: 'font-family:Menlo,Consolas,monospace;font-size:13px;background:#f2f2f4;color:#c7254e;padding:2px 5px;border-radius:3px;'
  };

  function buildWechatHtml() {
    const root = document.createElement('div');
    root.innerHTML = state.mode === 'source' ? markdownToHtml(source.value) : editor.innerHTML;

    if (state.mode !== 'source') {
      const title = (docTitle.value || '').trim();
      if (title) {
        const heading = document.createElement('h1');
        heading.textContent = title;
        root.insertBefore(heading, root.firstChild);
      }
    }

    root.querySelectorAll('*').forEach(function (el) {
      Array.prototype.slice.call(el.attributes).forEach(function (attr) {
        if (attr.name !== 'href' && attr.name !== 'src' && attr.name !== 'alt') el.removeAttribute(attr.name);
      });
      const style = WECHAT_STYLE[el.tagName.toLowerCase()];
      if (style) el.setAttribute('style', style);
    });

    root.querySelectorAll('pre code').forEach(function (el) {
      el.setAttribute('style', 'font-family:Menlo,Consolas,monospace;font-size:13px;line-height:1.7;color:#1a1a1a;background:none;padding:0;');
    });

    return root.innerHTML;
  }

  function exportHTML() {
    const body = buildWechatHtml();
    return '<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n'
      + '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
      + '<title>' + escapeHtml(state.name) + '</title>\n'
      + '<style>body{max-width:720px;margin:56px auto;padding:0 22px;'
      + 'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;'
      + 'background:#fff;color:#3f3f3f}img{max-width:100%}</style>\n'
      + '</head>\n<body>\n' + body + '\n</body>\n</html>\n';
  }

  function copyForWeChat() {
    const html = buildWechatHtml();
    if (!html.trim()) { showToast('当前文档没有内容'); return; }
    post('copyWeChat', { html: html, plain: plainText() });
    if (html.indexOf('data:image') !== -1) {
      setTimeout(function () {
        showToast('已复制｜本地图片需在公众号内重新上传');
      }, 300);
    }
  }

  /* =========================================================
   * 字号与正文字体
   * ========================================================= */

  const FONT_KEY = 'markpad.font';
  const DOC_SIZE_KEY = 'markpad.docSize';
  const DEFAULT_DOC_SIZE = 12;

  // 中文号数，与 Word / WPS 一致
  const CN_SIZES = [
    ['初号', 42], ['小初', 36], ['一号', 26], ['小一', 24],
    ['二号', 22], ['小二', 18], ['三号', 16], ['小三', 15],
    ['四号', 14], ['小四', 12], ['五号', 10.5], ['小五', 9],
    ['六号', 7.5], ['小六', 6.5], ['七号', 5.5], ['八号', 5]
  ];
  const NUMBER_SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 22, 24, 28, 32, 36, 42, 48, 56, 64, 72];
  // 增大 / 减小一号时依次经过的磅值
  const SIZE_STEPS = [5, 5.5, 6.5, 7.5, 9, 10, 10.5, 12, 14, 15, 16, 18, 22, 24, 26, 36, 42];

  function sizeLabel(value) {
    for (let i = 0; i < CN_SIZES.length; i++) {
      if (Math.abs(CN_SIZES[i][1] - value) < 0.01) return CN_SIZES[i][0];
    }
    return String(value);
  }

  function getDocSize() {
    const raw = parseFloat(localStorage.getItem(DOC_SIZE_KEY) || '');
    return isNaN(raw) ? DEFAULT_DOC_SIZE : Math.min(72, Math.max(5, raw));
  }

  function buildSizeOptions() {
    const seen = {};
    let html = '';
    CN_SIZES.forEach(function (item) {
      seen[String(item[1])] = true;
      html += '<option value="' + item[1] + '">' + item[0] + '</option>';
    });
    NUMBER_SIZES.forEach(function (value) {
      if (seen[String(value)]) return;
      html += '<option value="' + value + '">' + value + '</option>';
    });
    sizeSelect.innerHTML = html;
  }

  function syncSizeSelect(value) {
    if (!sizeSelect) return;
    const exists = Array.prototype.some.call(sizeSelect.options, function (option) {
      return Math.abs(Number(option.value) - value) < 0.01;
    });
    if (!exists) {
      const option = document.createElement('option');
      option.value = String(value);
      option.textContent = String(value);
      sizeSelect.appendChild(option);
    }
    sizeSelect.value = String(value);
  }

  function applyDocSize(value, silent) {
    const size = Math.min(72, Math.max(5, Number(value) || DEFAULT_DOC_SIZE));
    document.documentElement.style.setProperty('--doc-size', size + 'pt');
    localStorage.setItem(DOC_SIZE_KEY, String(size));
    syncSizeSelect(size);
    if (!silent) showToast('正文字号 ' + sizeLabel(size));
  }

  function stepDocSize(direction) {
    const current = getDocSize();
    let next = current;
    if (direction > 0) {
      for (let i = 0; i < SIZE_STEPS.length; i++) {
        if (SIZE_STEPS[i] > current + 0.01) { next = SIZE_STEPS[i]; break; }
      }
    } else {
      for (let i = SIZE_STEPS.length - 1; i >= 0; i--) {
        if (SIZE_STEPS[i] < current - 0.01) { next = SIZE_STEPS[i]; break; }
      }
    }
    applyDocSize(next);
  }

  function getDocFont() {
    return localStorage.getItem(FONT_KEY) || '';
  }

  function applyDocFont(value) {
    let font = value || '';
    if (font) {
      const exists = Array.prototype.some.call(fontSelect.options, function (option) {
        return option.value === font;
      });
      if (!exists) font = '';
    }
    if (font) document.documentElement.style.setProperty('--doc-font', font);
    else document.documentElement.style.removeProperty('--doc-font');
    localStorage.setItem(FONT_KEY, font);
    if (fontSelect) {
      if (font) fontSelect.value = font;
      else fontSelect.selectedIndex = 0;
    }
  }

  /* =========================================================
   * 弹窗
   * ========================================================= */

  const modalMask = document.getElementById('modal-mask');
  const modalTitle = document.getElementById('modal-title');
  const modalInput = document.getElementById('modal-input');
  let modalCallback = null;

  function showModal(title, initial, callback) {
    modalTitle.textContent = title;
    modalInput.value = initial || '';
    modalMask.classList.add('show');
    modalCallback = callback;
    setTimeout(function () { modalInput.focus(); modalInput.select(); }, 30);
  }

  function closeModal() {
    modalMask.classList.remove('show');
    modalCallback = null;
    editor.focus();
  }

  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-ok').addEventListener('click', function () {
    const value = modalInput.value.trim();
    const cb = modalCallback;
    modalMask.classList.remove('show');
    modalCallback = null;
    if (cb) cb(value);
  });
  modalInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('modal-ok').click(); }
    if (e.key === 'Escape') { e.preventDefault(); closeModal(); }
  });
  modalMask.addEventListener('mousedown', function (e) {
    if (e.target === modalMask) closeModal();
  });

  /* =========================================================
   * 设置面板
   * ========================================================= */

  function syncSettingsUI() {
    setUiFont.value = settings.uiFont || '';
    setUiSize.value = String(Number(settings.uiSize) || 13);
    setTheme.value = settings.theme;
    setShowExt.checked = !!settings.showExt;
    setAutoSave.checked = !!settings.autoSave;
    setIntervalInput.value = String(settings.intervalMin);
    setBackup.checked = !!settings.backup;
  }

  function openSettings() {
    syncSettingsUI();
    settingsMask.classList.add('show');
  }

  function closeSettings() {
    settingsMask.classList.remove('show');
    editor.focus();
  }

  document.getElementById('settings-close').addEventListener('click', closeSettings);
  settingsMask.addEventListener('mousedown', function (e) {
    if (e.target === settingsMask) closeSettings();
  });

  setUiFont.addEventListener('change', function () {
    settings.uiFont = setUiFont.value;
    saveSettings();
    applyUiSettings();
    showToast('已更新界面字体');
  });

  setUiSize.addEventListener('change', function () {
    settings.uiSize = Number(setUiSize.value) || 13;
    saveSettings();
    applyUiSettings();
  });

  setTheme.addEventListener('change', function () {
    settings.theme = setTheme.value;
    saveSettings();
    applyTheme();
  });

  setShowExt.addEventListener('change', function () {
    settings.showExt = setShowExt.checked;
    saveSettings();
    updateStatus();
    renderFilePanel();
  });

  setAutoSave.addEventListener('change', function () {
    settings.autoSave = setAutoSave.checked;
    saveSettings();
    pushSettings();
    if (!settings.autoSave) clearTimeout(saveTimer);
  });

  setIntervalInput.addEventListener('change', function () {
    let value = parseInt(setIntervalInput.value, 10);
    if (isNaN(value)) value = 1;
    value = Math.min(60, Math.max(1, value));
    settings.intervalMin = value;
    setIntervalInput.value = String(value);
    saveSettings();
    pushSettings();
  });

  setBackup.addEventListener('change', function () {
    settings.backup = setBackup.checked;
    saveSettings();
    pushSettings();
  });

  if (themeQuery && themeQuery.addEventListener) {
    themeQuery.addEventListener('change', function () {
      if (settings.theme === 'auto') applyTheme();
    });
  }

  /* =========================================================
   * 小工具
   * ========================================================= */

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function escapeAttr(text) {
    return escapeHtml(text).replace(/'/g, '&#39;');
  }

  /* =========================================================
   * 事件
   * ========================================================= */

  docTitle.addEventListener('input', function () {
    markDirty();
  });

  docTitle.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      editor.focus();
      placeCaretAtStart();
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      docTitle.blur();
      editor.focus();
    }
  });

  editor.addEventListener('input', function (e) {
    if (!e.isComposing) applyInputRules();
    markDirty();
  });

  editor.addEventListener('compositionend', function () {
    applyInputRules();
  });

  editor.addEventListener('keydown', function (e) {
    const meta = e.metaKey || e.ctrlKey;
    if (meta && !e.shiftKey) {
      const map = { b: 'bold', i: 'italic', k: 'link', 1: 'h1', 2: 'h2', 3: 'h3', 0: 'paragraph' };
      const key = e.key.toLowerCase();
      if (map[key]) { e.preventDefault(); exec(map[key]); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      const block = currentBlock();
      if (block && block.nodeName === 'PRE') {
        document.execCommand('insertText', false, '\n');
        e.preventDefault();
        return;
      }
      if (block && block.nodeName === 'BLOCKQUOTE' && !block.textContent.trim()) {
        e.preventDefault();
        document.execCommand('formatBlock', false, '<p>');
        markDirty();
      }
    }
    if (e.key === 'Tab') {
      const block = currentBlock();
      if (block && block.nodeName === 'LI') {
        e.preventDefault();
        document.execCommand(e.shiftKey ? 'outdent' : 'indent');
        markDirty();
      }
    }
  });

  editor.addEventListener('paste', function (e) {
    const data = e.clipboardData;
    if (!data) return;
    const html = data.getData('text/html');
    const text = data.getData('text/plain');
    e.preventDefault();

    if (html && html.trim()) {
      document.execCommand('insertHTML', false, sanitizePasted(html));
      markDirty();
      return;
    }
    if (!text) return;

    const looksMarkdown = /(^|\n)\s{0,3}(#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```)/.test(text);
    if (looksMarkdown) {
      document.execCommand('insertHTML', false, markdownToHtml(text));
    } else {
      document.execCommand('insertHTML', false, escapeHtml(text).replace(/\n/g, '<br>'));
    }
    markDirty();
  });

  editor.addEventListener('drop', function (e) {
    e.preventDefault();
  });

  editor.addEventListener('click', function (e) {
    const link = closestTag(e.target, ['A']);
    if (link && (e.metaKey || e.ctrlKey)) {
      const href = link.getAttribute('href');
      if (href) window.open(href);
    }
  });

  document.addEventListener('selectionchange', function () {
    if (state.mode !== 'wysiwyg') return;
    if (!editor.contains(window.getSelection().anchorNode)) return;
    syncStyleSelect();
    // 更新按钮状态
    toolbar.querySelectorAll('[data-cmd="bold"],[data-cmd="italic"],[data-cmd="strike"]').forEach(function (btn) {
      let on = false;
      try { on = document.queryCommandState(btn.dataset.cmd === 'strike' ? 'strikeThrough' : btn.dataset.cmd); } catch (err) { on = false; }
      btn.classList.toggle('is-on', on);
    });
  });

  toolbar.addEventListener('mousedown', function (e) {
    if (e.target.closest('.tool-btn, .pill-btn')) e.preventDefault();
  });

  toolbar.addEventListener('click', function (e) {
    const btn = e.target.closest('[data-cmd]');
    if (!btn) return;
    const cmd = btn.dataset.cmd;
    if (cmd === 'copyWeChat') { copyForWeChat(); return; }
    exec(cmd);
  });

  modeBtn.addEventListener('click', function () { toggleSource(); });

  document.querySelectorAll('.side-tab').forEach(function (btn) {
    btn.addEventListener('click', function () { switchSideTab(btn.dataset.tab); });
  });

  btnChooseFolder.addEventListener('click', function () { post('chooseFolder'); });
  btnNewFile.addEventListener('click', createFileHere);

  // 拖到侧边栏空白处 = 移回工作区根目录
  fileTreeEl.addEventListener('dragover', function (e) {
    if (!dragPath || e.target !== fileTreeEl) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    fileTreeEl.classList.add('drop-root');
  });
  fileTreeEl.addEventListener('dragleave', function (e) {
    if (e.target === fileTreeEl) fileTreeEl.classList.remove('drop-root');
  });
  fileTreeEl.addEventListener('drop', function (e) {
    if (e.target !== fileTreeEl) return;
    e.preventDefault();
    fileTreeEl.classList.remove('drop-root');
    const from = e.dataTransfer.getData('text/plain') || dragPath;
    dragPath = null;
    const root = tree.workspace.path;
    if (from && root && from !== root) post('moveFile', { from: from, toDir: root });
  });
  btnNewGroup.addEventListener('click', createGroupHere);
  btnSettings.addEventListener('click', openSettings);

  sizeSelect.addEventListener('change', function () { applyDocSize(Number(sizeSelect.value)); });
  sizeDec.addEventListener('click', function () { stepDocSize(-1); });
  sizeInc.addEventListener('click', function () { stepDocSize(1); });
  fontSelect.addEventListener('change', function () {
    applyDocFont(fontSelect.value);
    showToast(fontSelect.value ? '已切换正文字体' : '已恢复默认字体');
  });

  /* =========================================================
   * 右键菜单（交给宿主弹出中文菜单）
   * ========================================================= */

  function selectedTextValue() {
    if (document.activeElement === docTitle) {
      const start = docTitle.selectionStart || 0;
      const end = docTitle.selectionEnd || 0;
      return end > start ? docTitle.value.slice(start, end) : '';
    }
    if (state.mode === 'source') {
      const start = source.selectionStart || 0;
      const end = source.selectionEnd || 0;
      return end > start ? source.value.slice(start, end) : '';
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !editor.contains(sel.anchorNode)) return '';
    return sel.toString();
  }

  function postContextMenu(kind, e, path, name) {
    const payload = {
      kind: kind,
      x: e.clientX,
      y: e.clientY,
      selectedText: kind === 'editor' ? selectedTextValue() : ''
    };
    if (path) {
      payload.path = path;
      payload.name = name;
    }
    if (kind === 'file') payload.dirs = collectDirs(tree.nodes, []);
    post('contextMenu', payload);
  }

  function placeCaretAtPoint(x, y) {
    editor.focus();
    if (document.caretRangeFromPoint) {
      const range = document.caretRangeFromPoint(x, y);
      if (range && editor.contains(range.startContainer)) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } else if (document.caretPositionFromPoint) {
      const position = document.caretPositionFromPoint(x, y);
      if (position && position.offsetNode) {
        const range = document.createRange();
        range.setStart(position.offsetNode, position.offset);
        range.collapse(true);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
  }

  /// 宿主在右键位置调用：按落点元素决定弹哪种菜单
  function openContextMenuAt(x, y) {
    const element = document.elementFromPoint(x, y);
    if (!element) return;
    const row = element.closest ? element.closest('.tree-row') : null;
    if (row) {
      if (row.dataset.kind === 'virtual') {
        post('contextMenu', {
          kind: 'sidebar',
          x: x,
          y: y,
          path: tree.workspace.path || '',
          selectedText: ''
        });
        return;
      }
      postContextMenu(row.dataset.kind === 'dir' ? 'dir' : 'file', { clientX: x, clientY: y },
        row.dataset.path, row.dataset.name);
      return;
    }
    // 侧边栏空白处：统一使用侧边栏菜单
    if (sidebarEl && sidebarEl.contains(element)) {
      post('contextMenu', {
        kind: 'sidebar',
        x: x,
        y: y,
        path: tree.workspace.path || '',
        selectedText: ''
      });
      return;
    }
    if (element === docTitle) {
      docTitle.focus();
    } else if (element === source) {
      source.focus();
    } else if (element === editor || editor.contains(element) || element === paper || element === canvas) {
      // 保留用户已拖选的文字选区：仅当选区为空/折叠时才把光标落到右键位置
      const sel = window.getSelection();
      const hasSelection = sel && sel.rangeCount > 0 && !sel.isCollapsed
        && editor.contains(sel.anchorNode || null)
        && editor.contains(sel.focusNode || null);
      if (!hasSelection) placeCaretAtPoint(x, y);
      postContextMenu('editor', { clientX: x, clientY: y });
    }
  }

  // 右键完全由原生侧接管，这里只负责挡掉系统默认菜单
  document.addEventListener('contextmenu', function (e) { e.preventDefault(); });

  let scrollTick = false;
  canvas.addEventListener('scroll', function () {
    if (scrollTick) return;
    scrollTick = true;
    requestAnimationFrame(function () {
      scrollTick = false;
      updateOutlineActive();
    });
  });

  styleSelect.addEventListener('change', function () {
    const value = styleSelect.value;
    exec(value === 'p' ? 'paragraph' : value);
  });

  source.addEventListener('input', function () {
    updateCount();
    markDirty();
    scheduleRenderPreview();
  });

  let previewTimer = null;
  function scheduleRenderPreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(function () { /* 预留：源码模式实时预览 */ }, 400);
  }

  /* =========================================================
   * 侧边栏：目录树与大纲
   * ========================================================= */

  function toggleSidebar() {
    document.body.classList.toggle('sidebar-hidden');
    localStorage.setItem('markpad.sidebar',
      document.body.classList.contains('sidebar-hidden') ? '0' : '1');
  }

  function switchSideTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.side-tab').forEach(function (btn) {
      btn.classList.toggle('is-on', btn.dataset.tab === tab);
    });
    panelFiles.classList.toggle('hidden', tab !== 'files');
    panelOutline.classList.toggle('hidden', tab !== 'outline');
    localStorage.setItem('markpad.tab', tab);
    if (tab === 'outline') renderOutline();
  }

  function renderEmptyTree() {
    const hasWorkspace = !!tree.workspace.path;
    if (!hasWorkspace) {
      fileTreeEl.innerHTML = '<div class="tree-empty">还没有打开文件夹。<br>选一个文件夹，里面的 Markdown 文档都会列在这里。<br><button id="empty-choose">选择文件夹</button></div>';
    } else {
      fileTreeEl.innerHTML = '<div class="tree-empty">这个文件夹里还没有 Markdown 文档。<br><button id="empty-new">新建一篇</button></div>';
    }
    const chooseBtn = document.getElementById('empty-choose');
    if (chooseBtn) chooseBtn.addEventListener('click', function () { post('chooseFolder'); });
    const newBtn = document.getElementById('empty-new');
    if (newBtn) newBtn.addEventListener('click', createFileHere);
  }

  function normalizePath(s) {
    return String(s).replace(/^\/private\//, '/').replace(/\\/g, '/');
  }

  function samePath(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    return normalizePath(a) === normalizePath(b);
  }

  function persistCollapsed() {
    localStorage.setItem('markpad.collapsed', JSON.stringify(Array.from(tree.collapsed)));
  }

  function toggleDir(path) {
    if (tree.collapsed.has(path)) tree.collapsed.delete(path);
    else tree.collapsed.add(path);
    persistCollapsed();
    renderTree(tree.nodes, fileTreeEl, 0);
  }

  function collectDirs(nodes, out) {
    (nodes || []).forEach(function (node) {
      if (node.type !== 'dir') return;
      out.push({ path: node.path, name: node.name });
      collectDirs(node.children, out);
    });
    return out;
  }

  /// 让某个区域接收拖拽，放下即移动到该分组
  function bindDirDrop(el, dirPath) {
    const targetDir = dirPath === UNGROUPED_PATH ? tree.workspace.path : dirPath;
    el.addEventListener('dragover', function (e) {
      if (!dragPath) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      el.classList.add('drop-target');
    });
    el.addEventListener('dragleave', function (e) {
      if (e.target === el) el.classList.remove('drop-target');
    });
    el.addEventListener('drop', function (e) {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove('drop-target');
      const from = e.dataTransfer.getData('text/plain') || dragPath;
      dragPath = null;
      if (from && targetDir && from !== targetDir) post('moveFile', { from: from, toDir: targetDir });
    });
  }

  function renderTree(nodes, container, depth) {
    container.innerHTML = '';
    if (!nodes || !nodes.length) return;

    nodes.forEach(function (node) {
      const isDir = node.type === 'dir';
      const isVirtual = isDir && !!node.virtual;
      const row = document.createElement('div');
      row.className = 'tree-row ' + (isDir ? 'dir' : 'file');
      row.style.paddingLeft = (8 + depth * 12) + 'px';
      row.dataset.kind = isVirtual ? 'virtual' : (isDir ? 'dir' : 'file');
      row.dataset.path = node.path;
      row.dataset.name = node.name;
      row.title = node.name;

      if (isDir) {
        const isCollapsed = tree.collapsed.has(node.path);
        if (isCollapsed) row.classList.add('collapsed');

        const toggle = document.createElement('span');
        toggle.className = 'toggle';
        toggle.textContent = isCollapsed ? '+' : '−';
        row.appendChild(toggle);

        const label = document.createElement('span');
        label.className = 'label';
        label.textContent = node.name;
        row.appendChild(label);

        row.addEventListener('click', function () { toggleDir(node.path); });

        bindDirDrop(row, node.path);

        container.appendChild(row);

        if (!isCollapsed) {
          const kids = document.createElement('div');
          kids.className = 'tree-kids';
          bindDirDrop(kids, node.path);
          renderTree(node.children || [], kids, depth + 1);
          if (kids.childNodes.length) {
            container.appendChild(kids);
          } else {
            const hint = document.createElement('div');
            hint.className = 'tree-empty';
            hint.style.paddingLeft = (26 + depth * 12) + 'px';
            hint.textContent = '空分组';
            bindDirDrop(hint, node.path);
            container.appendChild(hint);
          }
        }
      } else {
        if (samePath(state.path, node.path)) row.classList.add('active');

        const label = document.createElement('span');
        label.className = 'label';
        label.textContent = displayName(node.name);
        row.appendChild(label);

        row.draggable = true;
        row.addEventListener('dragstart', function (e) {
          dragPath = node.path;
          row.classList.add('dragging');
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', node.path);
        });
        row.addEventListener('dragend', function () {
          dragPath = null;
          row.classList.remove('dragging');
        });

        row.addEventListener('click', function () {
          if (samePath(state.path, node.path)) return;
          post('openPath', { path: node.path });
        });
        container.appendChild(row);
      }
    });
  }

  function renderFilePanel() {
    workspaceLabel.textContent = tree.workspace.name || '未选择文件夹';
    if (!tree.nodes.length) {
      renderEmptyTree();
      return;
    }
    renderTree(displayTreeNodes(tree.nodes), fileTreeEl, 0);
  }

  /// 根目录下散落的笔记统一收进虚拟分组「未分组」
  function displayTreeNodes(nodes) {
    const dirs = [];
    const loose = [];
    nodes.forEach(function (node) {
      if (node.type === 'dir') dirs.push(node);
      else loose.push(node);
    });
    if (loose.length) {
      dirs.push({
        type: 'dir',
        virtual: true,
        path: UNGROUPED_PATH,
        name: '未分组',
        children: loose
      });
    }
    return dirs;
  }

  function createFileHere() {
    if (!tree.workspace.path) { post('chooseFolder'); return; }
    let dir = tree.workspace.path;
    if (state.path && normalizePath(state.path).indexOf(normalizePath(tree.workspace.path)) === 0) {
      const index = Math.max(state.path.lastIndexOf('/'), state.path.lastIndexOf('\\'));
      if (index > tree.workspace.path.length) dir = state.path.slice(0, index);
    }
    showModal('新建笔记', '未命名', function (name) {
      if (!name) return;
      post('createFile', { dir: dir, name: name });
    });
  }

  function createGroupHere() {
    if (!tree.workspace.path) { post('chooseFolder'); return; }
    showModal('新建分组', '新分组', function (name) {
      if (!name) return;
      post('createFolder', { dir: tree.workspace.path, name: name });
    });
  }

  function renderOutline() {
    if (!outlineListEl) return;
    const headings = editor.querySelectorAll('h1, h2, h3');
    outlineListEl.innerHTML = '';

    if (!headings.length) {
      outlineListEl.innerHTML = '<div class="tree-empty">文档里还没有标题。<br>输入 “# ” 加空格即可创建标题。</div>';
      return;
    }

    headings.forEach(function (heading, index) {
      const id = 'ol-' + index;
      heading.dataset.outlineId = id;
      const level = parseInt(heading.tagName.charAt(1), 10);
      const row = document.createElement('div');
      row.className = 'outline-row' + (level > 1 ? ' lv' + level : '');
      row.style.paddingLeft = (8 + (level - 1) * 13) + 'px';
      row.dataset.target = id;
      row.textContent = heading.textContent.trim() || '（空标题）';
      row.title = row.textContent;
      row.addEventListener('click', function () { scrollToHeading(heading); });
      outlineListEl.appendChild(row);
    });

    updateOutlineActive();
  }

  function scrollToHeading(heading) {
    const top = heading.getBoundingClientRect().top
      - canvas.getBoundingClientRect().top + canvas.scrollTop - 28;
    canvas.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  }

  function updateOutlineActive() {
    if (state.tab !== 'outline') return;
    const headings = editor.querySelectorAll('h1, h2, h3');
    if (!headings.length) return;
    const canvasTop = canvas.getBoundingClientRect().top;
    let currentId = null;
    headings.forEach(function (heading) {
      if (heading.getBoundingClientRect().top - canvasTop <= 70) {
        currentId = heading.dataset.outlineId;
      }
    });
    if (!currentId && headings.length) currentId = headings[0].dataset.outlineId;
    outlineListEl.querySelectorAll('.outline-row').forEach(function (row) {
      row.classList.toggle('is-current', row.dataset.target === currentId);
    });
  }

  let outlineTimer = null;
  function scheduleOutline() {
    clearTimeout(outlineTimer);
    outlineTimer = setTimeout(function () {
      if (state.tab === 'outline') renderOutline();
    }, 260);
  }

  /* =========================================================
   * 宿主接口
   * ========================================================= */

  window.MarkPad = {
    workspace: function (payload) {
      payload = payload || {};
      tree.workspace = { path: payload.path || '', name: payload.name || '' };
      tree.nodes = payload.children || [];
      renderFilePanel();
    },

    openDocument: function (payload) {
      payload = payload || {};
      state.name = payload.name || '未命名';
      state.path = payload.path || null;
      state.saved = !!payload.saved;
      state.dirty = false;
      revision = 0;
      savedRevision = 0;
      state.imageMap.clear();

      let content = payload.content || '';
      if (payload.format === 'html') {
        content = htmlToMarkdown(sanitizePasted(content));
      } else if (payload.format === 'plainText') {
        content = content;
      }

      const parts = splitTitle(content);
      docTitle.value = parts.title;
      setMarkdown(parts.body, payload.images || []);
      if (state.mode === 'source') {
        source.value = serializeForSource();
      }
      updateStatus();
      updateCount();
      post('state', { dirty: false });
      placeCaretAtStart();
      syncStyleSelect();
      renderFilePanel();
      renderOutline();
    },

    newDocument: function (payload) {
      payload = payload || {};
      state.name = payload.name || '未命名';
      state.path = null;
      state.saved = false;
      state.dirty = false;
      revision = 0;
      savedRevision = 0;
      state.imageMap.clear();
      editor.innerHTML = '';
      source.value = '';
      docTitle.value = '';
      refreshEmptyState();
      updateStatus();
      updateCount();
      post('state', { dirty: false });
      renderFilePanel();
      renderOutline();
      editor.focus();
    },

    saved: function (payload) {
      payload = payload || {};
      if (payload.name) state.name = payload.name;
      if (payload.path) state.path = payload.path;
      state.saved = true;
      savedRevision = Math.max(savedRevision, pendingRevision);
      state.dirty = revision > savedRevision;
      updateStatus();
      if (!state.dirty) post('state', { dirty: false });
    },

    insertImage: function (payload) {
      payload = payload || {};
      if (!payload.dataURI) return;
      state.imageMap.set(payload.dataURI, payload.relative);
      restoreSelection();
      const html = '<img src="' + escapeAttr(payload.dataURI) + '" data-path="'
        + escapeAttr(payload.relative) + '" alt="' + escapeAttr(payload.alt || '') + '"><p><br></p>';
      document.execCommand('insertHTML', false, html);
      markDirty();
    },

    notice: function (payload) {
      if (payload && payload.text) showToast(payload.text);
    },

    hostInfo: function (payload) {
      if (!statusVersion) return;
      const version = payload && payload.version ? payload.version : '';
      statusVersion.textContent = version ? '版本号：' + version : '';
    },

    serialize: function () { return serialize(); },
    plainText: function () { return plainText(); },
    documentName: function () { return state.name; },
    documentPath: function () { return state.path || ''; },
    exportHTML: function () { return exportHTML(); },
    wechatHTML: function () { return buildWechatHtml(); },
    selectionText: function () { return selectedTextValue(); },
    openSettings: function () { openSettings(); },
    handleContextMenu: function (x, y) { openContextMenuAt(x, y); },

    promptRename: function (payload) {
      payload = payload || {};
      const isDir = !!payload.isDir;
      showModal(isDir ? '重命名分组' : '重命名文档', payload.name || '', function (value) {
        if (!value || value === payload.name) return;
        post('rename', { path: payload.path, value: value, isDir: isDir });
      });
    },

    promptNewGroup: function (payload) {
      payload = payload || {};
      showModal('新建子分组', '新分组', function (name) {
        if (!name) return;
        post('createFolder', { dir: payload.dir, name: name });
      });
    },

    promptCreateFile: function (payload) {
      payload = payload || {};
      showModal('新建笔记', '未命名', function (name) {
        if (!name) return;
        post('createFile', { dir: payload.dir || '', name: name });
      });
    },

    deleteSelection: function () {
      if (document.activeElement === docTitle) {
        const start = docTitle.selectionStart || 0;
        const end = docTitle.selectionEnd || 0;
        if (end <= start) return;
        docTitle.setRangeText('', start, end, 'end');
        markDirty();
        return;
      }
      if (state.mode === 'source') {
        const start = source.selectionStart || 0;
        const end = source.selectionEnd || 0;
        if (end <= start) return;
        source.setRangeText('', start, end, 'end');
        afterEditSource();
        return;
      }
      editor.focus();
      document.execCommand('delete');
      markDirty();
    },

    pasteText: function (text) {
      if (typeof text !== 'string' || !text) return;
      if (document.activeElement === docTitle) {
        const start = docTitle.selectionStart || 0;
        const end = docTitle.selectionEnd || 0;
        docTitle.setRangeText(text.replace(/\s*\n+\s*/g, ' '), start, end, 'end');
        markDirty();
        return;
      }
      if (state.mode === 'source') {
        const start = source.selectionStart || 0;
        const end = source.selectionEnd || 0;
        source.focus();
        source.setRangeText(text, start, end, 'end');
        afterEditSource();
        return;
      }
      editor.focus();
      const looksMarkdown = /(^|\n)\s{0,3}(#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```)/.test(text);
      if (looksMarkdown) {
        document.execCommand('insertHTML', false, markdownToHtml(text));
      } else {
        document.execCommand('insertHTML', false, escapeHtml(text).replace(/\n/g, '<br>'));
      }
      markDirty();
    },

    exec: function (cmd) { exec(cmd); }
  };

  /* =========================================================
   * 启动
   * ========================================================= */

  document.execCommand('defaultParagraphSeparator', false, 'p');

  buildSizeOptions();
  applyUiSettings();
  applyDocFont(getDocFont());
  applyDocSize(getDocSize(), true);

  const storedCollapsed = readJSON('markpad.collapsed', []);
  if (Array.isArray(storedCollapsed)) {
    storedCollapsed.forEach(function (path) {
      if (typeof path === 'string') tree.collapsed.add(path);
    });
  }

  if (localStorage.getItem('markpad.sidebar') === '0') {
    document.body.classList.add('sidebar-hidden');
  }
  switchSideTab(localStorage.getItem('markpad.tab') || 'files');
  renderFilePanel();
  editor.innerHTML = '';
  refreshEmptyState();
  updateStatus();
  updateCount();
  editor.focus();

  pushSettings();
  post('ready');
})();
