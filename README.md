# 墨阅 InkReader

一个自托管的中文小说阅读器。用书源搜索和追更网络小说，也可以导入自己的 TXT / EPUB；所有数据留在自己的服务器或 NAS 上。项目不内置任何书源或内容站点，内容来源由使用者自行决定。

服务端是一个 Node 进程，前端是原生 HTML / CSS / JavaScript，没有构建步骤。整套系统由一个 Docker 容器提供，不强制依赖外部数据库或第三方服务。

## 功能

- **书源搜书**：兼容 Legado 书源格式（CSS / XPath / JSONPath / 正则 / JS 规则），多源并发搜索，结果流式返回。
- **追更管理**：按需抓取目录和正文，批量检查更新，完本与连载状态自动判定。
- **正文编辑**：阅读页直接改字，改动存入本地覆盖层；站内手改字段在补全、换源时保持权威，可一键恢复原文。
- **元数据管理**：封面、简介、作者、分类、字数、章节数、阅读进度和书签均可在网页中编辑。
- **本地书库**：TXT 自动识别 GBK / UTF-8 / UTF-16 并智能分章，EPUB 解析目录、封面与简介；导入后可继续编辑并回写源文件。
- **离线阅读**：整书正文可缓存到服务端；前端作为 PWA 安装后可离线访问已缓存内容。
- **可选鉴权**：可开启 token 鉴权后再暴露到公网。

## 界面预览

桌面端：书架、阅读页、多源搜索与书源管理。

<table>
  <tr>
    <td align="center"><b>书架</b><br><img src="docs/screenshots/shelf-desktop.png" width="100%" alt="书架"></td>
    <td align="center"><b>阅读页</b><br><img src="docs/screenshots/reader-desktop.png" width="100%" alt="阅读页"></td>
  </tr>
  <tr>
    <td align="center"><b>多源搜索</b><br><img src="docs/screenshots/search-desktop.png" width="100%" alt="多源搜索"></td>
    <td align="center"><b>书源管理</b><br><img src="docs/screenshots/sources-desktop.png" width="100%" alt="书源管理"></td>
  </tr>
</table>

手机端：书架与阅读页。

<table>
  <tr>
    <td align="center"><b>书架</b><br><img src="docs/screenshots/shelf-mobile.png" width="45%" alt="手机书架"></td>
    <td align="center"><b>阅读页</b><br><img src="docs/screenshots/reader-mobile.png" width="45%" alt="手机阅读页"></td>
  </tr>
</table>

## 项目定位与边界

墨阅专注于**阅读**这一件事：把书源或本地文件里的文字整理成舒适、可离线、可编辑的阅读体验，围绕它做搜索、追更、正文编辑和进度管理。

**关于书源**：项目不内置、不分发任何书源或内容站点规则，也不代替使用者访问任何内容站点。书源由使用者自行导入，并自行判断其合法性与可用性——这既是对内容版权的尊重，也是这个项目能够长期存在的前提。

以下功能**暂时没有加入计划**：

- 听书、语音朗读或音频播放
- 漫画、视频、影视等媒体内容的浏览与播放
- 多用户、账号体系与云同步
- 全文检索等偏离轻量阅读的周边功能

以上更多是项目定位上的取舍，而非单纯的技术限制——墨阅希望保持轻量、可自托管、专注阅读。若日后确有相关需求，也可以再评估；现阶段更建议用已有的专用服务来补足。

## 快速开始

准备一台装有 Docker 与 Docker Compose 的机器（NAS、小主机或云服务器均可）。

```bash
git clone https://github.com/Waymon11/InkReader.git
cd InkReader
docker compose up -d --build
```

启动后访问 `http://<服务器IP>:8082`。首次打开书架是空的，需要先到「书源」页导入书源规则，才能搜索和加入书籍。

容器会在项目目录下创建并写入：

| 目录 | 内容 |
| --- | --- |
| `data/` | SQLite 数据库、封面 |
| `books/` | 缓存的书籍正文 |
| `cache/` | 临时文件与日志 |
| `localbooks/` | 本地小说文件 |

升级时拉取新代码后重新执行 `docker compose up -d --build` 即可，上述数据目录一般会保留，不被覆盖。

### 本地运行

不使用 Docker 时需要 Node.js 22 或更高版本：

```bash
cd server && npm install
cd .. && npm start
```

访问 `http://localhost:8080`。运行测试用 `npm test`。

## 配置

在 `docker-compose.yml` 中通过环境变量调整：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 容器内监听端口 |
| `SEARCH_CONCURRENCY` | `6` | 搜索并发数，低配机器可调至 2-3 |
| `FETCH_TIMEOUT` | `15000` | 单源抓取超时（毫秒） |
| `MAX_SOURCES` | `3000` | 最多启用的书源数 |
| `UPLOAD_MAX_MB` | `200` | 上传文件大小上限（MB） |
| `LOCAL_BOOK_DIR` | `/app/localbooks` | 本地小说目录在容器内的路径 |
| `AUTH_ENABLED` | `0` | 设为 `1` 开启访问鉴权 |
| `AUTH_TOKEN` | 空 | 鉴权令牌，开启鉴权前须设为随机长字符串 |

服务默认监听 `0.0.0.0`。仅在局域网内使用可不开启鉴权；若映射到公网，建议将 `AUTH_ENABLED` 设为 `1` 并设置足够长的 `AUTH_TOKEN`，否则任何人都可能访问到你的书库。

本地小说目录通过 `localbooks` 卷挂载。若已有存放 TXT / EPUB 的目录，可把 `docker-compose.yml` 中该行改为宿主机上的实际路径。

## 书源

项目不内置书源，也不代替使用者访问任何内容站点。书源需要自行导入，格式遵循 Legado 规则。在网页「书源」页可粘贴单条规则或批量导入 JSON。

导入书源后即可搜索并加入书架；在此之前书架为空是正常状态。使用他人分享的书源时，请自行确认其来源、合法性与可用性；由此产生的一切后果由使用者自行承担。

## 内容整理建议

网络小说在传播过程中，正文里常混入与故事无关的内容——作者感言与请假单章、书末推书广告，以及部分非官方书源夹带的网址水印、乱码等。这些噪声会打断阅读节奏，也往往难以在抓取阶段彻底避免。

如果对此有较高要求，可以参考下面这套流程，在不破坏正文原貌的前提下获得更干净的阅读体验：

1. **先存本地**：通过书源把书籍抓取并保存到本地书库，得到一份完整、可反复处理的 TXT 文本。
2. **交给 AI 清理**：借助 AI 按统一规范清除无关内容、理顺章节编号与顺序。项目附带一份《小说 TXT 优化标准》，可直接作为处理规范参考：[docs/小说优化标准.md](docs/小说优化标准.md)。
3. **阅读中微调**：导入墨阅后，利用「正文编辑」对残留的个别错字、标点做轻微修正。改动保存在本地覆盖层，不影响原文，可随时恢复。

这样把"批量清理"交给 AI、"精细修正"留给阅读时的随手编辑，两者配合能在保留正文原貌的同时改善观感。需要再次说明的是，第三方书源的合法性与可用性请自行判断，本项目不内置、不分发任何书源或内容站点规则。

## 技术栈

- 后端：Node.js + Express + better-sqlite3，运行时依赖 5 个包
- 前端：原生 HTML / CSS / JavaScript，零构建、零依赖
- 规则引擎：cheerio + 内置 JSONPath + 受限 JS 沙箱（`node:vm`）
- 数据：SQLite 单文件数据库，无需独立服务
- 部署：Node Alpine 镜像，约 150 MB

## 目录结构

```
server/src/   Node 服务与 API
server/test/  规则引擎、解析等单元测试
web/          原生前端（无构建步骤）
docs/         配套文档（小说优化标准等）
Dockerfile    镜像定义
docker-compose.yml
```

## 许可

MIT。详见 [LICENSE](LICENSE)。
