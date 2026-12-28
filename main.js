'use strict';

const { app, BrowserWindow, ipcMain, dialog, Menu, shell, clipboard, nativeTheme } = require('electron');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const MD_EXTS = ['.md', '.markdown', '.mdown', '.mkd', '.mdx', '.txt', '.text'];
const HTML_EXTS = ['.html', '.htm'];
const SKIP_DIRS = new Set([
  '.git', '.obsidian', '.trash', '.build', 'node_modules', 'pods', 'vendor', 'assets',
  '$recycle.bin', 'system volume information'
]);
const IMAGE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml'
};

let win = null;
let currentFile = null;
let pageReady = false;
let pendingOpen = null;
let dirty = false;
let forceClose = false;
let pendingImageAfterSave = false;
let workspacePath = '';
let cutPath = '';
let copyPath = '';
let lastSelectedText = '';
let settingsFile = '';
let settings = { autoSave: true, intervalMin: 1, backup: true, workspacePath: '' };

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  if (index === -1 || process.argv.length <= index + 1) return null;
  return process.argv[index + 1];
}

/* =========================================================
 * 设置持久化
 * ========================================================= */

function loadSettings() {
  settingsFile = path.join(app.getPath('userData'), 'settings.json');
  try {
    const raw = fs.readFileSync(settingsFile, 'utf8');
    Object.assign(settings, JSON.parse(raw) || {});
  } catch (err) { /* 首次运行 */ }
  const forced = argValue('--dev-workspace');
  if (forced) settings.workspacePath = forced;
  if (typeof settings.intervalMin !== 'number' || !isFinite(settings.intervalMin)) settings.intervalMin = 1;
  settings.intervalMin = Math.min(60, Math.max(1, Math.round(settings.intervalMin)));
}

function persistSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2), 'utf8');
  } catch (err) { /* 忽略写入失败 */ }
}

/* =========================================================
 * 与网页通信
 * ========================================================= */

function send(name, payload) {
  if (!win || win.isDestroyed() || !pageReady) return;
  win.webContents.send('native-event', name, payload || {});
}

function runJS(script) {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(script).catch(function () {});
}

function execCommand(cmd) {
  runJS('window.MarkPad && window.MarkPad.exec(' + JSON.stringify(cmd) + ')');
}

function requestMarkdown() {
  if (!win || win.isDestroyed() || !pageReady) return Promise.resolve('');
  return win.webContents.executeJavaScript('window.MarkPad ? window.MarkPad.serialize() : ""')
    .catch(function () { return ''; });
}

function updateTitle(displayName) {
  if (!win || win.isDestroyed()) return;
  const name = displayName || (currentFile ? path.basename(currentFile) : '未命名');
  win.setTitle(name + ' — MarkPad');
}

/* =========================================================
 * 文件树与读写
 * ========================================================= */

function listTree(dir, depth) {
  if (depth > 6) return [];
  let items = [];
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return [];
  }

  const dirs = [];
  const files = [];
  for (const item of items) {
    if (item.name.startsWith('.')) continue;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      if (SKIP_DIRS.has(item.name.toLowerCase())) continue;
      dirs.push({ type: 'dir', name: item.name, path: full, children: listTree(full, depth + 1) });
    } else if (item.isFile()) {
      if (MD_EXTS.indexOf(path.extname(item.name).toLowerCase()) !== -1) {
        files.push({ type: 'file', name: item.name, path: full });
      }
    }
  }
  const compare = function (a, b) { return a.name.localeCompare(b.name, 'zh'); };
  dirs.sort(compare);
  files.sort(compare);
  return dirs.concat(files);
}

function sendWorkspace() {
  if (!workspacePath) {
    send('workspace', { path: '', name: '', children: [] });
    return;
  }
  let exists = false;
  try { exists = fs.statSync(workspacePath).isDirectory(); } catch (err) { exists = false; }
  if (!exists) {
    send('workspace', { path: '', name: '', children: [] });
    return;
  }
  send('workspace', {
    path: workspacePath,
    name: path.basename(workspacePath),
    children: listTree(workspacePath, 0)
  });
}

function restoreWorkspace() {
  if (!settings.workspacePath) {
    settings.workspacePath = path.join(app.getPath('documents'), 'MarkPad 笔记');
    try { fs.mkdirSync(settings.workspacePath, { recursive: true }); } catch (err) { settings.workspacePath = ''; }
    persistSettings();
  }
  workspacePath = settings.workspacePath || '';
  sendWorkspace();
}

function collectImages(markdown, baseDir) {
  const result = [];
  const seen = new Set();
  const regex = /!\[[^\]]*\]\(([^)\s]+)/g;
  let match;
  while ((match = regex.exec(markdown)) !== null) {
    const ref = match[1];
    if (/^(https?:|data:)/i.test(ref)) continue;
    const clean = ref.replace(/^\.\//, '');
    if (seen.has(clean)) continue;
    seen.add(clean);
    const candidates = [path.resolve(baseDir, clean)];
    if (workspacePath) candidates.push(path.resolve(workspacePath, clean));
    let found = null;
    for (const candidate of candidates) {
      try {
        if (fs.statSync(candidate).isFile()) { found = candidate; break; }
      } catch (err) { /* 继续找 */ }
    }
    if (!found) continue;
    const mime = IMAGE_MIME[path.extname(found).toLowerCase()] || 'application/octet-stream';
    try {
      const data = fs.readFileSync(found).toString('base64');
      result.push({ path: clean, dataURI: 'data:' + mime + ';base64,' + data });
    } catch (err) { /* 忽略读不了的图 */ }
  }
  return result;
}

function openURL(file) {
  let content = '';
  let format = 'markdown';
  const ext = path.extname(file).toLowerCase();
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (err) {
    dialog.showMessageBox(win, {
      type: 'warning',
      message: '无法打开「' + path.basename(file) + '」',
      detail: err.message,
      buttons: ['好']
    });
    return;
  }
  if (HTML_EXTS.indexOf(ext) !== -1) format = 'html';
  const editable = MD_EXTS.indexOf(ext) !== -1;
  currentFile = editable ? file : null;
  dirty = false;
  updateTitle();
  const baseDir = path.dirname(file);
  send('openDocument', {
    name: path.basename(file),
    path: file,
    content: content,
    format: format,
    saved: editable,
    images: collectImages(content, baseDir)
  });
}

async function flushCurrent() {
  if (!currentFile || !dirty) return;
  const markdown = await requestMarkdown();
  if (markdown === null || markdown === undefined) return;
  try {
    await writeDocument(String(markdown), currentFile);
    dirty = false;
    if (win && !win.isDestroyed()) win.setDocumentEdited(false);
  } catch (err) { /* 忽略 */ }
}

async function writeDocument(markdown, file) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  try {
    if (settings.backup && fs.existsSync(file)) {
      const bak1 = file + '.bak1';
      const bak2 = file + '.bak2';
      const bak3 = file + '.bak3';
      if (fs.existsSync(bak3)) await fsp.rm(bak3, { force: true });
      if (fs.existsSync(bak2)) await fsp.rename(bak2, bak3);
      if (fs.existsSync(bak1)) await fsp.rename(bak1, bak2);
      await fsp.copyFile(file, bak1);
    }
  } catch (err) { /* 备份失败不影响保存 */ }
  await fsp.writeFile(file, markdown, 'utf8');
}

/* =========================================================
 * 保存 / 打开 / 新建
 * ========================================================= */

function defaultFileName() {
  const now = new Date();
  const pad = function (n) { return String(n).padStart(2, '0'); };
  return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + '.md';
}

function suggestedFileName() {
  if (!currentFile) return defaultFileName();
  return path.basename(currentFile);
}

async function askSavePath(suggested) {
  const result = await dialog.showSaveDialog(win, {
    title: '保存为 Markdown 文件',
    defaultPath: suggested ? path.join(workspacePath || app.getPath('documents'), suggested) : defaultFileName(),
    filters: [{ name: 'Markdown', extensions: ['md'] }, { name: '文本', extensions: ['txt'] }]
  });
  if (result.canceled || !result.filePath) return null;
  return result.filePath;
}

async function performSave(forcePanel) {
  const markdown = await requestMarkdown();
  if (!forcePanel && currentFile) {
    try {
      await writeDocument(String(markdown), currentFile);
      dirty = false;
      if (win && !win.isDestroyed()) win.setDocumentEdited(false);
      send('saved', { name: path.basename(currentFile), path: currentFile });
    } catch (err) {
      send('notice', { text: '保存失败：' + err.message });
    }
    return true;
  }
  const target = await askSavePath(suggestedFileName());
  if (!target) return false;
  try {
    await writeDocument(String(markdown), target);
    currentFile = target;
    dirty = false;
    updateTitle();
    if (win && !win.isDestroyed()) win.setDocumentEdited(false);
    send('saved', { name: path.basename(target), path: target });
    sendWorkspace();
    if (pendingImageAfterSave) {
      pendingImageAfterSave = false;
      pickImage();
    }
    return true;
  } catch (err) {
    send('notice', { text: '保存失败：' + err.message });
    return false;
  }
}

async function presentOpenPanel() {
  const result = await dialog.showOpenDialog(win, {
    title: '选择要打开的文档',
    properties: ['openFile'],
    filters: [
      { name: 'Markdown / 文本', extensions: ['md', 'markdown', 'mdown', 'mkd', 'mdx', 'txt', 'text', 'html', 'htm'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  });
  if (result.canceled || !result.filePaths.length) return;
  await flushCurrent();
  openURL(result.filePaths[0]);
}

async function startNewDocument() {
  await flushCurrent();
  const markdown = await requestMarkdown();
  const hasContent = String(markdown || '').trim().length > 0;
  if (hasContent && !currentFile) {
    const saved = await performSave(true);
    if (!saved) return;
  }
  // 新建后先进入命名界面；有工作区时直接在该目录落盘
  send('promptCreateFile', { dir: workspacePath || '' });
}

function startNewUntitled(name) {
  const base = String(name || '').trim() || '未命名';
  const finalName = /\.md$/i.test(base) ? base : base + '.md';
  currentFile = null;
  dirty = false;
  updateTitle(finalName);
  if (win && !win.isDestroyed()) win.setDocumentEdited(false);
  send('newDocument', { name: finalName });
}

async function exportHTML() {
  const data = await win.webContents.executeJavaScript(
    'window.MarkPad ? JSON.stringify({html: MarkPad.exportHTML(), name: MarkPad.documentName()}) : "{}"'
  ).catch(function () { return '{}'; });
  let parsed = {};
  try { parsed = JSON.parse(data || '{}'); } catch (err) { parsed = {}; }
  const baseName = String(parsed.name || '未命名').replace(/\.(md|markdown|txt)$/i, '');
  const result = await dialog.showSaveDialog(win, {
    title: '导出为 HTML',
    defaultPath: path.join(workspacePath || app.getPath('documents'), baseName + '.html'),
    filters: [{ name: 'HTML', extensions: ['html'] }]
  });
  if (result.canceled || !result.filePath) return;
  try {
    await fsp.writeFile(result.filePath, String(parsed.html || ''), 'utf8');
    send('notice', { text: '已导出 HTML' });
  } catch (err) {
    send('notice', { text: '导出失败：' + err.message });
  }
}

function copyRichText(html, plain) {
  clipboard.write({ html: html || '', text: plain || '' });
  send('notice', { text: '已复制富文本，可直接粘贴到公众号' });
}

/* =========================================================
 * 图片
 * ========================================================= */

async function pickImage() {
  if (!workspacePath && !currentFile) {
    pendingImageAfterSave = true;
    send('notice', { text: '请先保存文档或选择工作区文件夹' });
    performSave(true);
    return;
  }
  const result = await dialog.showOpenDialog(win, {
    title: '选择图片',
    properties: ['openFile'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'] }]
  });
  if (result.canceled || !result.filePaths.length) return;

  const source = result.filePaths[0];
  const root = workspacePath || path.dirname(currentFile);
  const assetsDir = path.join(root, 'assets');
  try {
    await fsp.mkdir(assetsDir, { recursive: true });
  } catch (err) { /* 目录已存在 */ }

  let dest = path.join(assetsDir, path.basename(source));
  let index = 1;
  while (fs.existsSync(dest) && path.resolve(dest) !== path.resolve(source)) {
    const ext = path.extname(source);
    const stem = path.basename(source, ext);
    dest = path.join(assetsDir, stem + '-' + index + ext);
    index += 1;
  }
  try {
    if (path.resolve(dest) !== path.resolve(source)) await fsp.copyFile(source, dest);
    const mime = IMAGE_MIME[path.extname(dest).toLowerCase()] || 'image/png';
    const dataURI = 'data:' + mime + ';base64,' + fs.readFileSync(dest).toString('base64');
    const relative = path.relative(root, dest).split(path.sep).join('/');
    send('insertImage', {
      dataURI: dataURI,
      relative: relative,
      alt: path.basename(source, path.extname(source))
    });
  } catch (err) {
    send('notice', { text: '插入图片失败：' + err.message });
  }
}

/* =========================================================
 * 侧边栏文件操作
 * ========================================================= */

async function chooseWorkspace() {
  const result = await dialog.showOpenDialog(win, {
    title: '选择笔记文件夹',
    properties: ['openDirectory', 'createDirectory']
  });
  if (result.canceled || !result.filePaths.length) return;
  workspacePath = result.filePaths[0];
  settings.workspacePath = workspacePath;
  persistSettings();
  sendWorkspace();
}

function uniqueName(dir, base, ext) {
  let candidate = base + ext;
  let index = 2;
  while (fs.existsSync(path.join(dir, candidate))) {
    candidate = base + ' ' + index + ext;
    index += 1;
  }
  return candidate;
}

async function createFile(dir, name) {
  const rawName = String(name || '').trim();
  let targetDir = dir || workspacePath;
  if (!targetDir) {
    if (!rawName) {
      send('promptCreateFile', { dir: '' });
      return;
    }
    startNewUntitled(rawName);
    return;
  }
  try {
    if (!fs.statSync(targetDir).isDirectory()) targetDir = path.dirname(targetDir);
  } catch (err) {
    targetDir = workspacePath || app.getPath('documents');
  }
  if (!rawName) {
    // 未带名称时先让网页弹出命名输入框
    send('promptCreateFile', { dir: targetDir });
    return;
  }
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    let fileName = /\.md$/i.test(rawName) ? rawName : rawName + '.md';
    if (fs.existsSync(path.join(targetDir, fileName))) {
      const base = fileName.replace(/\.md$/i, '');
      fileName = uniqueName(targetDir, base, '.md');
    }
    const full = path.join(targetDir, fileName);
    fs.writeFileSync(full, '', 'utf8');
    await flushCurrent();
    currentFile = full;
    dirty = false;
    updateTitle();
    sendWorkspace();
    send('openDocument', {
      name: fileName,
      path: full,
      content: '',
      format: 'markdown',
      saved: true,
      images: []
    });
  } catch (err) {
    send('notice', { text: '新建失败：' + err.message });
  }
}

async function createFolder(dir, name) {
  const target = path.join(dir, name);
  try {
    await fsp.mkdir(target, { recursive: true });
    sendWorkspace();
    send('notice', { text: '已新建分组「' + name + '」' });
  } catch (err) {
    send('notice', { text: '新建分组失败：' + err.message });
  }
}

/// 跟随主文件一起重命名/移动配套的 .bak1 / .bak2 / .bak3 备份
async function moveBackups(oldPath, newPath, isDir) {
  if (isDir) return;
  for (let index = 1; index <= 3; index += 1) {
    const oldBak = oldPath + '.bak' + index;
    const newBak = newPath + '.bak' + index;
    try {
      if (!fs.existsSync(oldBak)) continue;
      if (fs.existsSync(newBak)) await fsp.rm(newBak, { force: true });
      await fsp.rename(oldBak, newBak);
    } catch (err) { /* 忽略单个备份迁移失败 */ }
  }
}

async function renamePath(target, value, isDir) {
  try {
    let name = String(value).trim();
    if (!name) return;
    if (!isDir && MD_EXTS.indexOf(path.extname(name).toLowerCase()) === -1) name += '.md';
    const dest = path.join(path.dirname(target), name);
    if (path.resolve(dest) === path.resolve(target)) return;
    if (fs.existsSync(dest)) {
      send('notice', { text: '「' + name + '」已存在' });
      return;
    }
    const wasCurrent = currentFile === target;
    await fsp.rename(target, dest);
    await moveBackups(target, dest, isDir);
    if (wasCurrent) {
      currentFile = dest;
      updateTitle();
      send('saved', { name: path.basename(dest), path: dest });
    }
    sendWorkspace();
    send('notice', { text: '已重命名' });
  } catch (err) {
    send('notice', { text: '重命名失败：' + err.message });
  }
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function moveInto(from, toDir) {
  try {
    if (isInside(toDir, from)) {
      send('notice', { text: '不能把分组移动到它自己里面' });
      return;
    }
    if (path.resolve(path.dirname(from)) === path.resolve(toDir)) {
      send('notice', { text: '已经在目标分组里了' });
      return;
    }
    const dest = path.join(toDir, path.basename(from));
    if (fs.existsSync(dest)) {
      send('notice', { text: '目标位置已有同名文件' });
      return;
    }
    const wasCurrent = currentFile === from;
    if (wasCurrent) await flushCurrent();
    const isDir = fs.statSync(from).isDirectory();
    await fsp.rename(from, dest);
    await moveBackups(from, dest, isDir);
    if (wasCurrent) {
      currentFile = dest;
      updateTitle();
      send('saved', { name: path.basename(dest), path: dest });
    }
    sendWorkspace();
    send('notice', { text: '已移动到「' + path.basename(toDir) + '」' });
  } catch (err) {
    send('notice', { text: '移动失败：' + err.message });
  }
}

async function copyInto(from, toDir) {
  try {
    if (isInside(toDir, from)) {
      send('notice', { text: '不能复制到自身内部' });
      return;
    }
    const stat = fs.statSync(from);
    const base = path.basename(from, stat.isDirectory() ? '' : path.extname(from));
    const ext = stat.isDirectory() ? '' : path.extname(from);
    const name = uniqueName(toDir, base, ext);
    const dest = path.join(toDir, name);
    if (stat.isDirectory()) {
      await fsp.cp(from, dest, { recursive: true });
    } else {
      await fsp.copyFile(from, dest);
    }
    sendWorkspace();
    send('notice', { text: '已粘贴「' + name + '」' });
  } catch (err) {
    send('notice', { text: '粘贴失败：' + err.message });
  }
}

async function duplicatePath(from) {
  try {
    const stat = fs.statSync(from);
    const dir = path.dirname(from);
    if (stat.isDirectory()) {
      const name = uniqueName(dir, path.basename(from) + ' 副本', '');
      await fsp.cp(from, path.join(dir, name), { recursive: true });
    } else {
      const ext = path.extname(from);
      const stem = path.basename(from, ext);
      const name = uniqueName(dir, stem + ' 副本', ext);
      await fsp.copyFile(from, path.join(dir, name));
    }
    sendWorkspace();
    send('notice', { text: '已创建副本' });
  } catch (err) {
    send('notice', { text: '复制失败：' + err.message });
  }
}

async function deletePath(target, isDir) {
  const label = isDir ? '删除分组「' + path.basename(target) + '」？' : '删除「' + path.basename(target) + '」？';
  const result = await dialog.showMessageBox(win, {
    type: 'warning',
    message: label,
    detail: '删除后可在系统回收站中找回。',
    buttons: ['删除', '取消'],
    defaultId: 0,
    cancelId: 1
  });
  if (result.response !== 0) return;
  try {
    await shell.trashItem(target);
    if (currentFile === target) {
      currentFile = null;
      updateTitle();
      send('newDocument');
    }
    sendWorkspace();
  } catch (err) {
    send('notice', { text: '删除失败：' + err.message });
  }
}

async function pasteInto(targetDir) {
  if (cutPath) {
    const from = cutPath;
    cutPath = '';
    await moveInto(from, targetDir);
    return;
  }
  if (copyPath) {
    await copyInto(copyPath, targetDir);
    return;
  }
  send('notice', { text: '剪贴板里没有可粘贴的文件' });
}

/* =========================================================
 * 右键菜单
 * ========================================================= */

function baseName(name) {
  const ext = path.extname(name);
  return MD_EXTS.indexOf(ext.toLowerCase()) !== -1 ? path.basename(name, ext) : name;
}

function showContextMenu(body) {
  const kind = body.kind || 'editor';
  lastSelectedText = body.selectedText || '';
  const hasSelection = !!lastSelectedText;
  const template = [];

  if (kind === 'editor') {
    template.push(
      { label: '撤销', role: 'undo' },
      { label: '重做', role: 'redo' },
      { type: 'separator' },
      { label: '剪切', role: 'cut', enabled: hasSelection },
      { label: '复制', role: 'copy', enabled: hasSelection },
      { label: '粘贴', role: 'paste' },
      { label: '删除', enabled: hasSelection, click: function () { runJS('window.MarkPad && window.MarkPad.deleteSelection()'); } },
      { type: 'separator' },
      { label: '全选', role: 'selectAll' },
      { type: 'separator' },
      { label: '插入链接…', click: function () { execCommand('link'); } },
      { label: '插入图片…', click: function () { execCommand('image'); } }
    );
  } else if (kind === 'file') {
    const filePath = body.path || '';
    const folder = path.dirname(filePath);
    template.push(
      { label: '新建分类', click: function () { send('promptNewGroup', { dir: folder }); } },
      { label: '新建笔记', click: function () { createFile(folder); } },
      { type: 'separator' },
      { label: '重命名…', click: function () { send('promptRename', { path: filePath, name: baseName(body.name || path.basename(filePath)), isDir: false }); } },
      { label: '剪切', click: function () { cutPath = filePath; copyPath = ''; clipboard.writeText(filePath); send('notice', { text: '已剪切「' + path.basename(filePath) + '」，粘贴到目标分组即可' }); } },
      { label: '复制', click: function () { copyPath = filePath; cutPath = ''; clipboard.writeText(filePath); send('notice', { text: '已复制「' + path.basename(filePath) + '」' }); } },
      { label: '粘贴', click: function () { pasteInto(folder); } },
      { label: '复制为副本', click: function () { duplicatePath(filePath); } },
      { type: 'separator' },
      { label: '在资源管理器中显示', click: function () { shell.showItemInFolder(filePath); } },
      { label: '删除…', click: function () { deletePath(filePath, false); } }
    );
  } else if (kind === 'dir') {
    const dirPath = body.path || '';
    template.push(
      { label: '新建分类', click: function () { send('promptNewGroup', { dir: dirPath }); } },
      { label: '新建笔记', click: function () { createFile(dirPath); } },
      { type: 'separator' },
      { label: '重命名…', click: function () { send('promptRename', { path: dirPath, name: body.name || path.basename(dirPath), isDir: true }); } },
      { label: '剪切', click: function () { cutPath = dirPath; copyPath = ''; clipboard.writeText(dirPath); send('notice', { text: '已剪切「' + path.basename(dirPath) + '」' }); } },
      { label: '复制', click: function () { copyPath = dirPath; cutPath = ''; clipboard.writeText(dirPath); } },
      { label: '粘贴', click: function () { pasteInto(dirPath); } },
      { type: 'separator' },
      { label: '在资源管理器中显示', click: function () { shell.showItemInFolder(dirPath); } },
      { label: '删除分组…', click: function () { deletePath(dirPath, true); } }
    );
  } else {
    const target = body.path || workspacePath;
    const hasTarget = !!target;
    template.push(
      { label: '新建分类', enabled: hasTarget, click: function () { send('promptNewGroup', { dir: target }); } },
      { label: '新建笔记', enabled: hasTarget, click: function () { createFile(target); } },
      { type: 'separator' },
      { label: '粘贴', enabled: hasTarget, click: function () { pasteInto(target); } }
    );
    if (hasTarget) {
      template.push(
        { type: 'separator' },
        { label: '在资源管理器中显示', click: function () { shell.openPath(target); } }
      );
    }
  }

  Menu.buildFromTemplate(template).popup({ window: win });
}

/* =========================================================
 * 应用菜单
 * ========================================================= */

function buildAppMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        { label: '新建', accelerator: 'CmdOrCtrl+N', click: function () { startNewDocument(); } },
        { label: '打开…', accelerator: 'CmdOrCtrl+O', click: function () { presentOpenPanel(); } },
        { type: 'separator' },
        { label: '保存', accelerator: 'CmdOrCtrl+S', click: function () { performSave(false); } },
        { label: '另存为…', accelerator: 'CmdOrCtrl+Shift+S', click: function () { performSave(true); } },
        { type: 'separator' },
        { label: '导出为 HTML…', click: function () { exportHTML(); } },
        { label: '复制到公众号', accelerator: 'CmdOrCtrl+Shift+C', click: function () { copyRichTextWeb(); } },
        { type: 'separator' },
        { label: '选择笔记文件夹…', click: function () { chooseWorkspace(); } },
        { type: 'separator' },
        { label: '退出', role: 'quit' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' }
      ]
    },
    {
      label: '格式',
      submenu: [
        { label: '正文', click: function () { execCommand('paragraph'); } },
        { label: '标题 1', click: function () { execCommand('h1'); } },
        { label: '标题 2', click: function () { execCommand('h2'); } },
        { label: '标题 3', click: function () { execCommand('h3'); } },
        { type: 'separator' },
        { label: '加粗', accelerator: 'CmdOrCtrl+B', click: function () { execCommand('bold'); } },
        { label: '斜体', accelerator: 'CmdOrCtrl+I', click: function () { execCommand('italic'); } },
        { label: '删除线', click: function () { execCommand('strike'); } },
        { type: 'separator' },
        { label: '无序列表', click: function () { execCommand('ul'); } },
        { label: '有序列表', click: function () { execCommand('ol'); } },
        { label: '引用', click: function () { execCommand('quote'); } },
        { label: '代码块', click: function () { execCommand('code'); } },
        { type: 'separator' },
        { label: '插入链接…', click: function () { execCommand('link'); } },
        { label: '插入图片…', click: function () { execCommand('image'); } },
        { label: '插入表格', click: function () { execCommand('table'); } },
        { label: '分割线', click: function () { execCommand('hr'); } }
      ]
    },
    {
      label: '视图',
      submenu: [
        { label: '切换源码 / 所见即所得', accelerator: 'CmdOrCtrl+/', click: function () { execCommand('toggleSource'); } },
        { label: '显示 / 隐藏侧边栏', accelerator: 'CmdOrCtrl+\\', click: function () { execCommand('toggleSidebar'); } },
        { type: 'separator' },
        { label: '设置…', accelerator: 'CmdOrCtrl+,', click: function () { runJS('window.MarkPad && window.MarkPad.openSettings()'); } },
        { type: 'separator' },
        { label: '重新加载', role: 'reload' },
        { label: '开发者工具', role: 'toggleDevTools' }
      ]
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于 MarkPad',
          click: function () {
            dialog.showMessageBox(win, {
              type: 'info',
              message: 'MarkPad ' + app.getVersion(),
              detail: '轻量 Markdown 编辑器\n所见即所得编辑、分组文件树、公众号富文本复制。',
              buttons: ['好']
            });
          }
        }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function copyRichTextWeb() {
  win.webContents.executeJavaScript(
    'window.MarkPad ? JSON.stringify({html: MarkPad.wechatHTML(), plain: MarkPad.plainText()}) : "{}"'
  ).then(function (raw) {
    let parsed = {};
    try { parsed = JSON.parse(raw || '{}'); } catch (err) { parsed = {}; }
    copyRichText(parsed.html, parsed.plain);
  }).catch(function () {});
}

/* =========================================================
 * 命令分发
 * ========================================================= */

function handleCommand(body) {
  const cmd = body.cmd;
  switch (cmd) {
    case 'ready':
      pageReady = true;
      send('hostInfo', { version: app.getVersion().replace(/\.0$/, '') });
      restoreWorkspace();
      if (pendingOpen) {
        const target = pendingOpen;
        pendingOpen = null;
        openURL(target);
      }
      break;
    case 'state':
      dirty = !!body.dirty;
      if (win && !win.isDestroyed()) win.setDocumentEdited(dirty);
      break;
    case 'save':
      performSave(false);
      break;
    case 'saveAs':
      performSave(true);
      break;
    case 'open':
      flushCurrent().then(presentOpenPanel);
      break;
    case 'new':
      startNewDocument();
      break;
    case 'exportHTML':
      exportHTML();
      break;
    case 'copyWeChat':
      copyRichText(body.html || '', body.plain || '');
      break;
    case 'pickImage':
      pickImage();
      break;
    case 'chooseFolder':
      chooseWorkspace();
      break;
    case 'refreshTree':
      sendWorkspace();
      break;
    case 'openPath':
      if (body.path) flushCurrent().then(function () { openURL(body.path); });
      break;
    case 'createFile':
      createFile(body.dir || workspacePath, body.name);
      break;
    case 'createFolder':
      if (body.dir && body.name) createFolder(body.dir, body.name);
      break;
    case 'rename':
      if (body.path) renamePath(body.path, body.value, !!body.isDir);
      break;
    case 'moveFile':
      if (body.from && body.toDir) moveInto(body.from, body.toDir);
      break;
    case 'flush':
      flushCurrent();
      break;
    case 'notice':
      send('notice', { text: body.text || '' });
      break;
    case 'settings':
      if (typeof body.autoSave === 'boolean') settings.autoSave = body.autoSave;
      if (typeof body.intervalMin === 'number') settings.intervalMin = body.intervalMin;
      if (typeof body.backup === 'boolean') settings.backup = body.backup;
      persistSettings();
      break;
    case 'theme':
      nativeTheme.themeSource = body.dark ? 'dark' : 'light';
      if (win && !win.isDestroyed()) win.setBackgroundColor(body.dark ? '#1e1f22' : '#ffffff');
      break;
    case 'contextMenu':
      showContextMenu(body);
      break;
    default:
      break;
  }
}

/* =========================================================
 * 窗口与生命周期
 * ========================================================= */

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 760,
    minHeight: 480,
    title: 'MarkPad',
    backgroundColor: '#ffffff',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });

  win.once('ready-to-show', function () { win.show(); });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  win.on('close', function (event) {
    if (forceClose || !dirty) return;
    event.preventDefault();
    dialog.showMessageBox(win, {
      type: 'question',
      message: '退出前要保存文件吗？',
      detail: currentFile ? path.basename(currentFile) : '当前文档还没有保存到磁盘。',
      buttons: ['保存并退出', '不保存', '取消'],
      defaultId: 0,
      cancelId: 2
    }).then(function (result) {
      if (result.response === 0) {
        performSave(false).then(function (ok) {
          if (ok) {
            forceClose = true;
            win.close();
          }
        });
      } else if (result.response === 1) {
        forceClose = true;
        win.close();
      }
    });
  });

  const snapshot = argValue('--snapshot');
  const evalScript = argValue('--eval');
  if (snapshot || evalScript) {
    win.webContents.once('did-finish-load', function () {
      const target = argValue('--open-file');
      if (target) openURL(target);
      if (evalScript) {
        setTimeout(function () {
          win.webContents.executeJavaScript(evalScript).catch(function () {});
        }, 900);
      }
      if (snapshot) {
        setTimeout(function () {
          win.capturePage().then(function (image) {
            fs.writeFileSync(snapshot, image.toPNG());
            forceClose = true;
            app.quit();
          }).catch(function () {
            forceClose = true;
            app.quit();
          });
        }, 2300);
      }
    });
  }
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', function () {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(function () {
    loadSettings();
    ipcMain.on('native', function (_event, body) {
      if (body && typeof body === 'object') handleCommand(body);
    });
    const openFile = argValue('--open-file');
    if (openFile) pendingOpen = openFile;
    buildAppMenu();
    createWindow();
  });

  app.on('window-all-closed', function () {
    app.quit();
  });
}
