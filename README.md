# MarkPad（Windows 版）

轻量 Markdown 编辑器的 Windows 版本，基于 Electron，界面与功能与 macOS 版一致。

macOS 原生版见：[markpad-mac](https://github.com/CutePooky2015/markpad-mac)

## 功能

- 所见即所得编辑，支持标题、列表、引用、代码块、表格、分割线、链接与图片
- 正文上方的文章总标题区，保存时写入文件首行的 `# 标题`
- 工具栏：打开 / 保存、字体与字号（中文号数）、粗体斜体删除线、列表、引用、代码块、插入图片与表格
- 左侧边栏：文件树 + 大纲导航
  - 分组即磁盘子文件夹，支持新建、重命名、删除、拖拽移动
  - 根目录笔记自动归入「未分组」
  - 中文右键菜单：新建分类 / 新建笔记 / 剪切 / 复制 / 粘贴 / 复制为副本 / 删除
- Markdown 源码模式一键切换
- 复制为公众号富文本
- 自动保存（间隔可调，单位分钟），可选保留最近 3 份 `.bak` 轮转备份
- 设置面板：界面字体、夜间模式、是否显示文件扩展名、自动保存开关与间隔
- 退出前统一提示保存

## 下载

在 [Gitee Releases](https://gitee.com/pookywu/markpad-win/releases) 或 [GitHub Releases](https://github.com/CutePooky2015/markpad-win/releases) 下载：

- `MarkPad-Setup-<版本>.exe`：安装版
- `MarkPad-<版本>-portable.exe`：免安装版

支持 Windows 10 / 11（x64）。

## 开发

```bash
npm install
npm start          # 本地运行
npm run dist:win   # 打包 exe
```

调试参数（与 macOS 版一致）：

```bash
npx electron . --dev-workspace <笔记目录> --open-file <文件> --snapshot <截图.png> --eval "<JS>"
```

## 结构

- `main.js`：主进程，负责窗口、菜单、文件读写、目录树、备份轮转、图片、剪贴板与右键菜单
- `preload.js`：模拟 WKWebView 的 `webkit.messageHandlers.native` 桥接
- `renderer/`：编辑器前端，与 macOS 版共用同一套代码

## 与 macOS 版的差异

- 只支持打开 `md / markdown / txt / html`，不支持 docx、rtf、odt（依赖 macOS 系统接口）
- 「复制到公众号」使用标准 HTML 剪贴板，微信 Windows 编辑器兼容性弱于 macOS 版

## 许可

[MIT](LICENSE)
