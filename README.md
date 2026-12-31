# 复旦 elearning 课件预览助手

> 点开课件直接预览，确认是自己要的再下载。适用于复旦大学 elearning（Canvas LMS）的 Chrome / Edge 浏览器扩展。

**在线下载与安装说明**：本仓库开启 GitHub Pages 后，访问
`https://<你的GitHub用户名>.github.io/fudan-elearning-preview/` 即可，页面上有下载按钮和三步安装教程。

---

## 它解决什么问题

Canvas 文件预览浮层对很多课件只显示「没有预览可用于此文件」，必须先下载到本地打开，才能判断是不是自己要的内容。期末复习翻几十个课件时，「下载 → 打开 → 发现不对 → 删掉」这个循环非常耗时。

本插件接管该浮层，在页面内直接渲染课件正文，确认后再点「下载课件」，并自动标记已预览 / 已下载。

## 快速开始

1. 下载 [`dist/fudan-elearning-preview-v1.1.0.zip`](dist/fudan-elearning-preview-v1.1.0.zip) 并解压，得到 `fudan-elearning-preview` 文件夹。
   （也可以直接用本仓库的 [`extension/`](extension/) 目录，内容一致。）
2. 打开 `edge://extensions`，在**左下角**开启「开发人员模式」；Chrome 为 `chrome://extensions`，开关在**右上角**。
3. 点「加载解压缩的扩展」，选择解压出的 `fudan-elearning-preview` 文件夹。
4. 登录 `https://elearning.fudan.edu.cn/`，进入课程「文件」页，点开任意课件。

> 要求 Chrome / Edge 114+，仅支持 Manifest V3。无需构建、无需 npm、无需 API 密钥。

## 支持的格式

| 格式 | 预览方式 | 说明 |
|---|---|---|
| PDF | PDF.js 高清逐页 canvas 渲染 | high-DPI；首屏只渲染第 1 页，其余滚动懒加载 |
| DOCX | mammoth 本地转 HTML | 正文可读，样式简化 |
| PPTX | JSZip 解包提取逐页文字与图片 | 用于判断内容，版式有损 |
| .doc / .ppt / 压缩包等 | 不支持内嵌预览 | 明确提示 + 一键下载，不伪造预览 |

## 工程结构

```
├── index.html          # GitHub Pages 落地页（下载 + 安装教程）
├── dist/               # 打包好的安装包 zip
├── extension/          # 完整可加载的插件源码
│   ├── manifest.json   # MV3 清单，权限最小化
│   ├── vendor/         # 本地打包依赖，离线可用
│   ├── src/content/    # 适配层、渲染器、Shadow DOM UI、入口编排
│   ├── src/background/ # service worker：代理取件、标记存储、诊断
│   └── src/popup/      # 工具栏弹窗：已看记录
└── docs/INSTALL.md     # 详细安装与验收说明
```

关键设计：以 URL `?preview=<id>` 契约触发（抗站点改版）；站点选择器集中在 `src/content/adapter.js` 单一适配层；文件取件由 service worker 代理并 base64 回传；预览窗用 Shadow DOM 隔离；PDF 用 PDF.js 绕开浏览器内置查看器。

## 隐私与合规边界

- 只处理**用户自己已登录、页面已正常展示**的课件，一次只取当前点开的那一个文件。
- 不绕过登录墙 / 权限 / 付费墙，不批量构造请求抓取课程或全站文件。
- 不读取、不存储账号 Cookie 与凭据；课件内容只在页面内存，不上传任何服务器，不对外分发。
- 浏览器扩展存储里只保存「文件名 + ID + 时间」的标记，不缓存课件内容。
- 运行时不调用任何大模型或在线 AI 接口。
- 站点改版需重验：若隐藏 Canvas 原生浮层失效，在 `PREVIEW_ROOT_SELECTORS` 补新的语义选择器即可。

## 依赖许可

- [PDF.js 3.11.174](https://github.com/mozilla/pdf.js) — Apache-2.0
- [mammoth.js 1.8.0](https://github.com/mwilliamson/mammoth.js) — BSD-2-Clause
- [JSZip 3.10.1](https://github.com/Stuk/jszip) — MIT / GPLv3

本项目自身代码采用 MIT 许可，见 [LICENSE](LICENSE)。
