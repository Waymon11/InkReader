# 墨阅 InkReader

自建书库的中文小说阅读器。用书源搜书追更，也能读自己的 TXT / EPUB；网页里改过的正文会存到本机，再次阅读时优先显示，不会写回书源站。

项目只有一个 Node 服务和一套原生前端，没有构建步骤，一个容器就能跑起来。数据全部留在自己的机器上。

## 功能

- **书源搜书**：兼容 Legado 书源（CSS / XPath / JSONPath / 正则 / JS 规则），多源并发，搜索结果流式返回。
- **追更与目录**：按需抓取章节列表和正文，支持批量检查更新。
- **正文编辑**：阅读页直接改正文，保存到本地 SQLite 覆盖层；改过的字段在自动补全、换源时保留，可一键恢复原文。
- **元数据管理**：封面、简介、作者、分类、字数、章节数、阅读进度和书签都可在网页里编辑。
- **本地书导入**：TXT 自动识别 GBK / UTF-8 / UTF-16 并智能分章，EPUB 解析目录、封面和简介；导入后可继续编辑并回写文件。
- **离线阅读**：整书缓存到服务端，前端 PWA 可安装到手机桌面。

## 运行

准备一台有 Docker 的机器（NAS、小主机、云服务器都行），把仓库拉下来：

```bash
git clone https://github.com/Waymon11/InkReader.git
cd InkReader
docker compose up -d --build
```

浏览器打开 `http://机器IP:8082`。首次进入书架是空的，先到「书源」导入规则才能搜书。

容器会把数据写在项目目录下的四个文件夹里：

| 目录 | 内容 |
| --- | --- |
| `data/` | SQLite 数据库、封面 |
| `books/` | 缓存的书籍正文 |
| `cache/` | 临时文件与日志 |
| `localbooks/` | 你的本地小说文件 |

升级时拉新代码再 `docker compose up -d --build` 即可，数据不会丢。

### 本地开发

不想用 Docker 也可以直接跑，需要 Node.js 22+：

```bash
cd server && npm install
cd .. && npm start
```

访问 `http://localhost:8080`。测试用 `npm test`。

## 配置

`docker-compose.yml` 里的环境变量都可按需调整：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 容器内监听端口 |
| `SEARCH_CONCURRENCY` | `6` | 搜索并发数，低配机器调到 2-3 |
| `FETCH_TIMEOUT` | `15000` | 单源抓取超时（毫秒） |
| `MAX_SOURCES` | `3000` | 最多启用的书源数 |
| `UPLOAD_MAX_MB` | `200` | 上传文件大小上限 |
| `LOCAL_BOOK_DIR` | `/app/localbooks` | 本地小说目录在容器内的路径 |
| `AUTH_ENABLED` | `0` | 设为 `1` 开启访问鉴权 |
| `AUTH_TOKEN` | 空 | 鉴权令牌，开启鉴权前务必设成随机长字符串 |

服务默认监听 `0.0.0.0`。只在局域网内用可以不开鉴权；映射到公网时请开启 `AUTH_ENABLED`，并设置足够长的 `AUTH_TOKEN`，否则任何人都能访问你的书库。

## 书源

项目不内置任何书源，也不替你访问任何站点。书源需要自行导入，格式遵循 Legado 规则。导入入口在网页的「书源」页，支持粘贴单个规则或批量导入 JSON。

装好之后书架为空是正常的——导入书源、搜书、加入书架才会开始有数据。

## 结构

```
server/src/   Node 服务与 API
server/test/  规则引擎等单元测试
web/          原生前端（无构建步骤）
Dockerfile    镜像定义
docker-compose.yml
```

后端依赖 Express、better-sqlite3、cheerio、iconv-lite、multer，前端零依赖。数据库用 SQLite，不需要额外安装。

## 许可

MIT。详见 [LICENSE](LICENSE)。
