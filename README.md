# miz

基于 Bun、TypeScript、SnowLuma 官方 SDK 与 SnowLuma 的插件化 QQ 机器人。

miz 面向群聊协作和内容订阅场景，内置提醒、日程、活动报名、群待办、群问答、B 站主播订阅、财经新闻、每日壁纸、视频搬运、二维码、FF14 市场查询等功能。需要持久化的数据通过 Prisma 保存到 PostgreSQL，定时任务在重复触发时会自动避免并发执行。

## 功能概览

| 分类 | 功能 |
| --- | --- |
| 群聊协作 | 单次或循环提醒、群日程、活动报名、群待办、群问答、全群广播 |
| 内容订阅 | B 站主播开播、下播与动态推送，财经新闻推送，每日 Bing 壁纸 |
| 实用工具 | 视频下载与 QQ 兼容转码、二维码生成与识别、FF14 国服市场查询与低价提醒 |
| 娱乐功能 | 占卜、B 站礼物抽奖与礼物特效查询、米哈游笑话图、文字和图片复读 |
| 运行能力 | 插件自动发现、TOML 分层配置、配置热重载、请求限流与缓存、优雅停机 |

## 技术栈

- [Bun](https://bun.sh/)：运行时、包管理与测试。
- TypeScript：机器人、插件和脚本的实现语言。
- [@snowluma/sdk](https://www.npmjs.com/package/@snowluma/sdk)：连接 SnowLuma OneBot WebSocket 服务。
- PostgreSQL + Prisma：保存订阅状态、提醒、日程、活动、FAQ、待办和消息投递记录。
- yt-dlp + 稳定版 FFmpeg：视频下载、合并和 H.264/AAC 转码。

## 快速开始

### 前置条件

- Bun
- 已启用 OneBot WebSocket 的 SnowLuma
- PostgreSQL
- 视频功能需要 `yt-dlp` 和 `ffmpeg`
- FFmpeg 请使用稳定发行版；不要使用 Git master/nightly 开发版，后者生成的 MP4 可能被 QQ 富媒体上传拒绝

建议先确认 SnowLuma WebSocket、访问令牌和 PostgreSQL 均可从 miz 的运行环境访问。

### 1. 获取项目并安装依赖

```bash
git clone https://github.com/PullAndRun/miz-ai-base.git miz
cd miz
bun install
```

### 2. 创建配置

最小可运行配置只需要网关和 PostgreSQL。创建 `config/app.toml`：

```toml
[miz.gateway]
url = "ws://127.0.0.1:3000"
accessToken = "replace-with-your-token"

[miz.postgresql]
url = "http://127.0.0.1:5432"
database = "miz"
username = "postgres"
password = "replace-with-your-password"
```

完整字段可参考 [`config/example/app.toml`](config/example/app.toml)。示例中的空字符串和 `0` 是待填写占位值；复制完整示例后，请填写需要的字段，并删除不使用的可选占位项，否则配置校验可能失败。

FF14 低价提醒和 VTB 群订阅分别参考：

- [`config/example/ff14.toml`](config/example/ff14.toml) → `config/ff14.toml`
- [`config/example/vtb.toml`](config/example/vtb.toml) → `config/vtb.toml`

这些本地配置均已加入 `.gitignore`，不要提交访问令牌、数据库密码、Cookie 等敏感信息。

### 3. 准备视频工具（可选）

如果启用视频功能，需要先将 yt-dlp 放到以下默认位置，或在 `[miz.video]` 中改为实际路径：

| 系统 | yt-dlp | FFmpeg |
| --- | --- | --- |
| Windows | `tools/yt-dlp.exe` | `tools/ffmpeg.exe` |
| Linux / Docker | `tools/yt-dlp` | `tools/ffmpeg` |

FFmpeg 和 yt-dlp 需要先自行安装。执行 `bun run start` 或 `bun run dev` 时，应用启动前仍会检查并更新 npm 依赖，同时查询 FFmpeg 和 yt-dlp 的最新版本，但不会下载或更新这两个工具。没有更新时只显示本地版本；发现更新时显示 `本地版本 -> 最新版本`：

```text
FFmpeg: 8.1.2 -> 8.2
yt-dlp: 2026.07.04 -> 2026.08.01
```

需要主动检测并更新 npm 依赖、FFmpeg 和 yt-dlp 时，仍使用完整更新命令。它会按当前 CPU 架构查询和准备 Windows 与 Linux 两套工具文件；下载支持 `[miz.network].proxyUrl`，FFmpeg 会校验 SHA-256：

```bash
bun run dependencies:update -- normal
```

Linux 下需要为两个文件添加执行权限：

```bash
chmod +x tools/yt-dlp tools/ffmpeg
```

### 4. 启动

```bash
bun run start
```

启动脚本会依次生成 Prisma Client、执行已有数据库迁移，然后连接 SnowLuma 并加载插件与定时任务。

开发时可以使用监听模式：

```bash
bun run dev
```

## 配置说明

### 配置文件与覆盖顺序

普通模式按以下顺序合并配置，后面的文件覆盖前面的同名字段：

```text
config/app.toml
  → config/ff14.toml
  → config/vtb.toml
  → config/app.local.toml
```

Docker 模式最后再合并：

```text
→ config/app.docker.toml
```

对象字段会递归合并，数组会整体替换。`ff14.toml`、`vtb.toml` 和 `app.local.toml` 都是可选文件；`app.toml` 始终必需。

通用外部 API URL 放在 `app.toml`。`ff14.toml` 只保存低价提醒目标和批量查价清单，`vtb.toml` 只保存群订阅；本机网关、数据库和代理等环境相关地址继续放在 `app.local.toml`，Docker 地址放在 `app.docker.toml`。

运行期间修改 `config` 目录中的 TOML 文件，会重新加载插件和定时任务配置。如果修改了网关地址、SnowLuma 连接参数等连接级配置，建议重启进程以确保完全生效。

### 主要配置段

| 配置段 | 作用 |
| --- | --- |
| `[miz.gateway]` | SnowLuma OneBot WebSocket 地址和访问令牌。 |
| `[miz.postgresql]` | PostgreSQL 主机地址、数据库名、用户名和密码。 |
| `[miz.snowluma]` | 日志级别、连接超时、心跳、API 超时和 API 重试次数；网关断线后会持续自动重连，直至恢复连接。 |
| `[miz.plugins]` | 命令前缀和插件目录，默认分别为 `miz`、`plugins`。 |
| `[miz.network]` | 供视频和 VTB 请求使用的代理地址 `proxyUrl`。 |
| `[miz.reminder]` | 提醒轮询、批量处理数量和管理白名单。 |
| `[miz.schedule]` | 群日程轮询、提前提醒分钟数和管理白名单。 |
| `[miz.activity]` | 活动提醒、人数上限、批量处理数量和管理白名单。 |
| `[miz.faq]` | 每群词条上限、答案长度上限和管理白名单。 |
| `[miz.todo]` | 群待办提醒、批量处理数量和管理白名单。 |
| `[miz.broadcast]` | 可以向机器人所在全部群发送广播的用户白名单。 |
| `[miz.recall]` | 可以撤回迷子群消息的用户白名单；群主和管理员无需加入白名单。 |
| `[miz.video]` | 视频开关、白名单、B 站域名、下载目录、SnowLuma 共享媒体目录、工具路径，以及视频任务并发上限 `maxConcurrentJobs`（默认 2，最大 8）。 |
| `[miz.news]` | 财经新闻接口、目标群和定时表达式。 |
| `[miz.wallpaper]` | Bing 官方元数据接口、图片基址、开关、定时表达式，以及群发间隔 `sendIntervalMs`（默认 30000 毫秒）和随机抖动 `sendJitterMs`（默认 10000 毫秒）。 |
| `[miz.ff14]` | Universalis 市场接口及其前端使用的物品搜索接口、返回条数、低价提醒开关、定时表达式、批量查价参考条数 `batchSampleSize`（默认 5）和管理白名单；每条 `priceAlerts` 可单独配置提醒成员列表 `priceAlertAtUserIds`，每条 `batchQueries` 配置一个群的批量查价清单，并用 `alertEnabled`、`alertAtUserIds` 控制定时售卖提醒。 |
| `[miz.vtb]` | B 站数据接口、网页与直播基址、轮询策略、实时大航海/打赏连接限流、缓存及管理白名单。 |

VTB 实时事件默认只连接当前正在直播的房间；`liveEventMaxConnections`（默认 12）、`liveEventConnectIntervalMs`、`liveEventReconnectBaseMs` 和 `liveEventReconnectMaxMs` 控制并发、错峰及退避。`contributionMinAmount`（默认 50，单位为人民币）控制普通礼物/醒目留言的最低实时感谢金额；加入大航海、续费大航海和红包不受此项限制。连续打赏会进入可配置的防刷屏汇总窗口：`contributionBatchWindowMs`（默认 10000 毫秒）控制静默等待时间，每次新打赏都会刷新计时；`contributionBatchMaxWaitMs`（默认 120000 毫秒）限制单批最长等待时间。加入大航海、续费和红包仍即时提醒。相关事件写入 PostgreSQL，下播时感谢加入大航海和续费观众，并展示打赏金额前 5 名。若 WebSocket 或事件令牌接口不可用，原有 HTTP 轮询和新增大航海感谢仍会继续工作。

在 `config/vtb.toml` 的订阅块中设置 `contributionStreamers = ["主播昵称"]`，即可为该群开启实时事件感谢；该主播必须同时存在于 `streamers`。舰长、提督、总督加入大航海和续费都会推送，普通礼物累计价值达到 `miz.vtb.contributionMinAmount` 元才推送，直播间红包开始时也会提醒群员进入直播间抢红包。执行 `miz vtb unsubscribe contribution <主播昵称>` 后，该群的打赏、舰长、续费和红包等所有实时事件都会关闭；事件仍会保留用于下播汇总。

未填写对应接口地址时，依赖该接口的命令会提示尚未配置，相关定时任务会自动停用并记录原因。示例配置已填写 Bing 官方地址。每日风景图按群串行发送，默认在上一群发送完成后再等待 30–40 秒，避免短时间内集中群发触发 QQ 风控。

### VTB 订阅

每个群使用一个 `[[miz.vtb.subscriptions]]` 配置块：

```toml
[[miz.vtb.subscriptions]]
groupId = "123456789"
streamers = ["主播甲", "主播乙"]
dynamicStreamers = ["主播甲"]
atAllStreamers = ["主播甲"]
dynamicAtAllStreamers = ["主播甲"]
```

- `streamers` 中的主播会推送开播和下播。
- 只有同时出现在 `streamers` 和 `dynamicStreamers` 中的主播才会轮询并推送最新动态。
- 动态轮询直连 Bilibili 接口，复用 `miz vtb login` 保存的凭据；未登录时会跳过动态轮询。
- `atAllStreamers` 控制开播通知是否 `@全体成员`；`dynamicAtAllStreamers` 控制动态通知是否 `@全体成员`，两者都必须对应已订阅的主播。
- 只有机器人是群主或管理员，且该 QQ 账号在群内仍有可用的 `@全体成员` 次数时，开播或动态通知才会真正 `@全体`；否则发送普通通知。
- 开播与动态通知的图片优先写入 `[miz.video]` 配置的共享目录并以 `file://` 发送，SnowLuma 直接读取文件，不受 50MiB 单帧影响；共享目录不可写时自动退回压缩后的 base64。
- 群管理员或 VTB 管理员白名单成员可以通过命令直接维护 `config/vtb.toml` 中的订阅。

### FF14 批量查价

批量查价清单按群配置在 `config/ff14.toml`，每段 `[[miz.ff14.batchQueries]]` 声明推送目标、分区、商品清单和可选的售卖线：

```toml
[[miz.ff14.batchQueries]]
groupId = 627836955
region = "猫"
sellPrice = 120
alertEnabled = true
alertAtUserIds = [361390990]
itemNames = ["火之水晶", "冰之水晶", "风之水晶"]
```

- 一条命令查询清单里的全部商品，每个商品取最低 `batchSampleSize`（默认 5）条挂单。
- 排序和取数都按交易板默认的单件价格（`pricePerUnit`）升序，不按挂单件数加权：1 件散卖的低价挂单和整叠挂单一起比较。
- 参考价取这几条挂单的中位价，避免某条超低挂单把行情带偏；推送里同时列出前几条挂单的价格，方便自己判断。
- 参考价达到 `sellPrice` 就标成「达到售卖线」，说明这个价格值得上线挂单；在售不足 `batchSampleSize` 条（默认 5 条）的稀薄行情也会列出来并标出在售条数。推送只有一行一个商品：`✅ 风之晶簇 148｜前5 146/148/148/150/154`、`🔍 雷之晶簇 15｜在售2 14/15`。其余商品不列出，一个都没有时只回一句提示，不发合并转发。不配置 `sellPrice` 时没有达标一说，按行情全部列出。
- 打开 `alertEnabled` 后，会按 `[miz.ff14].priceAlertCron` 的节奏（默认每小时）自动推送售卖提醒：参考价达到售卖线、或在售不足 `batchSampleSize` 条的商品才会推，同一个价位只提醒一次，价位变了才再提醒；`alertAtUserIds` 指定提醒时要 `@` 的成员，留空就只发群消息。
- 行情差别大的品类可以拆成多段配置块，各用一条售卖线。
- 在群里发 `miz ff14 batch` 查询本群清单并把结果推回本群；带群号（例如 `miz ff14 batch 627836955`）会把结果推到该群，需要群管理或 FF14 管理白名单权限。

## Docker 部署

项目自带 [`docker-compose.yml`](docker-compose.yml)，使用 `oven/bun:latest`，将项目根目录挂载到容器的 `/app`，并在容器启动时安装生产依赖、执行数据库迁移和启动机器人。

Compose 使用名为 `diana` 的外部网络。首次部署时，如果该网络不存在，需要先创建：

```bash
docker network create diana
docker compose up -d
```

如使用其他网络名称，请同步修改 Compose。SnowLuma、PostgreSQL、代理等依赖服务也需要加入同一网络，或者在 `config/app.docker.toml` 中填写容器能够访问的地址。

首次执行 `bun run start:docker` 时，会根据 `config/example/app.docker.toml` 自动创建最小的 `config/app.docker.toml`：

- SnowLuma：`ws://snowluma:3001`
- PostgreSQL：`http://postgresql:5432`
- 代理：`http://clash:7890`

这些名称只是默认容器名，请按实际环境修改。文件创建后不会被后续启动覆盖。

Docker 模式发送视频时，miz 先通过扫码登录保存的 B 站凭据和 `[miz.network].proxyUrl` 调用 yt-dlp 下载最佳视频和音频，再统一通过稳定版 FFmpeg 转码为 H.264/AAC MP4，结果写入项目的 `temp` 目录。

视频发送依次尝试三种方式：先把 `snowlumaMediaDirectory` 下的 `file:///` 路径作为普通 `video` 消息交给 SnowLuma；失败后改用 `base64://...` 的 `video` 消息；仍失败时，再把文件 `video` 消息段作为单节点合并转发发送。三种发送均禁用自动重试，并在任一方式失败（包括超时）后继续下一种。使用文件和转发方式时，SnowLuma 必须能读取 `snowlumaMediaDirectory`，Docker 部署需要把同一个宿主机 `temp` 目录挂载到该路径。

```yaml
services:
  snowluma:
    volumes:
      - ./temp:/app/media
```

对应配置：

```toml
[miz.video]
snowlumaMediaDirectory = "/app/media"
```

## 命令

默认命令前缀为 `miz`，可以通过 `[miz.plugins].commandPrefix` 修改。发送 `miz help` 或 `miz 帮助` 可以查看机器人实际加载的命令。

| 命令 | 说明与权限 |
| --- | --- |
| `miz help` | 显示已加载插件和命令说明。 |
| `miz 占卜 [主题]` | 抽取今日签，可附带想问的事情；英文命令为 `fortune`。 |
| `miz news` | 查询当前会话尚未投递的财经快讯。 |
| `miz wallpaper` | 获取并发送当日 Bing 壁纸。 |
| `miz qrcode <文本>` | 将最多 1000 个字符生成二维码。 |
| `miz qrcode decode` | 与二维码图片放在同一条消息中，识别最大 10 MB 的图片。 |
| `miz video <URL>` | 下载并发送视频；普通成员仅可使用 B 站链接，白名单成员可使用其他 yt-dlp 支持的站点。 |
| `miz remind 30m 内容` | 创建单次提醒；支持 `m`、`h`、`d`，最长 365 天。 |
| `miz remind every 1d 内容` | 创建循环提醒。使用 `@QQ号` 或 `@全体成员` 指定提醒对象，需要群管理或提醒白名单权限。 |
| `miz remind list/cancel/edit ...` | 查看、取消或编辑提醒；普通成员只能管理自己创建的提醒。 |
| `miz schedule add YYYY-MM-DD HH:mm 内容` | 创建群日程；需要群主、群管理员或日程白名单权限。 |
| `miz schedule list` | 查看本群即将开始的日程。 |
| `miz schedule cancel <编号>` | 取消群日程；需要日程管理权限。 |
| `miz activity create YYYY-MM-DD HH:mm 内容` | 发起活动报名；需要群管理或活动白名单权限。 |
| `miz activity list/join/leave ...` | 查看、参加或退出活动；参加和退出不需要管理权限。 |
| `miz activity cancel <编号>` | 取消活动；需要活动管理权限。 |
| `miz faq <关键词>` / `miz faq list` | 查询群问答或查看已收录关键词。 |
| `miz faq add/edit/delete ...` | 添加、修改或删除词条；需要群管理或 FAQ 白名单权限。 |
| `miz todo add [YYYY-MM-DD HH:mm] [@QQ号] 内容` | 添加群待办；指定其他负责人需要群管理或待办白名单权限。 |
| `miz todo list/done/cancel ...` | 查看、完成或取消待办；创建者、负责人和管理者拥有不同的处理权限。 |
| `miz vtb live <主播昵称>` | 查询主播当前直播状态。 |
| `miz vtb dynamic <主播昵称>` | 查询主播最新动态。 |
| `miz vtb list/subscribe/unsubscribe ...` | 查看或维护本群订阅；支持 `live`、`dynamic`、`contribution`，`list` 会列出实时打赏感谢状态；需要群管理员或 VTB 管理员白名单权限。 |
| `miz vtb atall live/dynamic enable/disable <主播昵称>` | 分别开启或关闭直播、动态通知的 `@全体成员`；需要先订阅对应类型，并需要群管理员或 VTB 管理员白名单权限。 |
| `miz vtb sync` | 同步主播昵称、MID 和直播间资料；仅 VTB 管理员白名单可用。 |
| `miz vtb gift <礼物名>` | 用一条合并转发消息发指定礼物的特效：礼物名、礼物 ID、价格（电池与人民币）、特效 ID 等台账数据，加上礼物的展示效果；同名礼物取礼物 ID 最大的一版，有全屏特效的送特效视频，没有的送礼物动图，名字后面加 `动图` 可以只看动图。 |
| `miz抽奖` | 迷子的小游戏：从素材库里随机抽一款 B 站礼物，用合并转发附上抽奖揭晓（中奖群友的昵称放在卡片最前面，卡片预览里就能看出是谁抽的；取不到昵称时用「你」）和它的展示效果；抽奖池只保留 B 站明码标价的付费礼物，按价值分四档稀有度（⭐ 稀有 / ✨ 史诗 / 💎 传说 / 👑 神话），越贵越难抽到；1 迷币只对应恰好标价 1 电池的礼物，免费、0 价格或不能合法折算的礼物不参与。抽到的礼物按价值折算成**迷币**（同名礼物有多个版本时按最高电池价值计算），奖品行会显示本次获得和该群累计；每个群每人每天只能抽一次（同群不同人各算一次，跨群也各算一次，私聊按用户算），迷币按群按人记录在 PostgreSQL 的 `gift_lottery_coin_balances` 表里。 |
| `miz 抽奖查询` | 用一条合并转发查看自己最近 10 天最多 10 次抽奖记录：首行固定为「昵称 最近10次抽奖」，逐条展示抽中日期、礼物名和礼物对应的迷币价值；内容能放下时合并消息里只有一个节点，放不下时自动拆成多个节点但不会拆成多条群消息。跨群和私聊记录都按当前 QQ 号汇总，查询不消耗每天的抽奖名额。英文参数为 `history` 或 `query`。 |
| `miz抽奖榜单` | 看本群迷币榜前 10 名，按实际迷币排序。金额满 1 万或 1 亿时自动用万、亿显示，省略尾数时加 `≈`。榜单优先显示群名片或昵称，取不到时显示 QQ 号，不 `@` 人。不在前 10 时附上自己的名次，只看榜不消耗当日抽奖名额。 |
| `miz ff14 <分区> <道具名>` | 查询国服市场；分区简写为猫、猪、狗、鸟。 |
| `miz ff14 batch [群号]` | 批量查价：查询 `config/ff14.toml` 中该群的商品清单，每种商品取最低 5 条挂单的中位价作参考；只列出参考价达到售卖线 `sellPrice` 的商品，以及在售不足 5 条的稀薄行情，一个都没有时只回一句提示。带群号时可以从别的群或私聊触发，需要群管理或 FF14 管理白名单权限。 |
| `miz ff14 list` | 用一条合并转发展示当前群的全部商品推送及启用状态；转发内每 10 个商品归为一个节点。 |
| `miz ff14 add <分区> <最高价> <道具名> [@成员 ...]` | 给当前群增加商品推送，可指定触发时要 at 的成员；需要群管理或 FF14 管理白名单权限。 |
| `miz ff14 remove <道具名>` | 删除当前群中该商品的全部推送；需要管理权限。 |
| `miz ff14 disable/enable <道具名>` | 暂时禁用或恢复当前群中该商品的推送，不删除配置；需要管理权限。 |
| `miz broadcast <内容>` | 向机器人所在全部群发送最多 1000 字的广播；仅广播白名单可用。 |
| `miz recall [数量]` / `miz 撤回 [数量]` | 从群消息历史中查找并撤回迷子账号最近发送的消息（包括同一账号从手机等其他客户端发出的消息），数量默认为 1、单次最多 20；仅 `[miz.recall].whitelistUserIds` 中的 QQ 号可用。成功后静默，超时或部分失败时会提示结果。 |
| `miz joke` | 随机发送 10 张不重复的米哈游笑话图。 |

多数英文命令同时提供中文别名，具体以 `miz help` 的输出为准。`miz 抽奖` 和 `miz vtb gift` 读取项目根目录的 `resource/bili-gift` 素材库（`素材索引.json` 与各素材文件）；素材库体积较大，未提交到仓库，需要自行放入该目录，缺失时命令会提示管理员检查。特效视频本身坏了（结构损坏会让 QQ 提示播放失败）时会自动改用该礼物的动图，并在日志里记一条 warn，方便管理员替换素材。

复读不是命令：同一群连续第 3 次出现相同文本或图片时，机器人复读一次。可识别的命令消息不会参与复读计数。

## 定时任务

| 任务 | 默认计划 |
| --- | --- |
| 每日壁纸 | 每天 08:00，发送到机器人所在的全部群。 |
| 财经新闻 | 每 5 分钟检查配置群的新内容。 |
| 单次与循环提醒 | 每分钟检查，单批默认处理 20 条。 |
| 群日程 | 每分钟检查，默认提前 30 分钟提醒。 |
| 活动报名 | 每分钟检查，默认提前 30 分钟提醒报名成员。 |
| 群待办 | 每分钟检查，默认提前 30 分钟提醒负责人。 |
| VTB 直播 | 每 3 分钟批量检查直播状态。 |
| VTB 动态 | 分片轮转，默认约 15 分钟覆盖全部订阅主播。 |
| VTB 资料同步 | 默认每周日 00:00。 |
| FF14 低价提醒 | 默认每小时检查，实际目标及每条提醒的 `priceAlertAtUserIds` 由 `config/ff14.toml` 配置；已提醒的市场挂单会记录到 PostgreSQL，同一挂单只提醒一次，连续 3 天未再出现的挂单记录会自动清理。 |
| FF14 售卖提醒 | 与低价提醒共用同一个 cron；`batchQueries` 中打开 `alertEnabled` 的清单会在参考价达到 `sellPrice`、或在售不足 `batchSampleSize` 条时推送，价位记录到 PostgreSQL，同一个价位只提醒一次，参考价变化后才再提醒。 |

同一个定时任务不会重叠执行：前一次还未结束时，下一次会跳过并写入日志。短暂的事件循环或容器调度延迟会被容忍；确实错过 cron 时刻时，任务恢复调度后会自动补跑一次。VTB 上游请求还会合并相同并发查询、限制请求间隔，并在遇到 429、412 或连续故障时暂时熔断，冷却后自动恢复。FF14 道具名称与 ID 会保存在 PostgreSQL，命中后只查询动态市场价格；所有 FF14 外部请求共用保守的请求间隔，并在限流时按 `Retry-After` 退避重试。

## 插件开发

准备为 miz 添加插件时，请先阅读完整的 [插件开发指南](PLUGIN_DEVELOPMENT.md)。其中包含插件接口、命令解析、消息格式、权限、并发、配置、数据库、定时任务和测试约定。

运行时会递归扫描 `[miz.plugins].directory`，加载 `.ts`、`.js` 和 `.mjs` 文件。模块可以通过 `default`、`plugin` 或 `plugins` 导出一个或多个插件。

最小命令插件：

```ts
import type { MizPlugin } from "@/plugins";

const pingPlugin: MizPlugin = {
  name: "ping",
  commands: ["ping"],
  description: "检查机器人是否在线。\n用法：miz ping",
  async handle({ reply }) {
    await reply("pong");
  },
};

export default pingPlugin;
```

插件可以使用 `reply`、`replyForward`、网关实例、当前配置、日志器和已加载插件信息。没有命令但需要监听所有消息的插件，可以提供 `onMessage`，内置复读功能就是这种形式。

## 项目结构

```text
config/example/   配置模板
plugins/          可自动发现的命令与消息插件
prisma/           Prisma Schema 与数据库迁移
scripts/          启动和迁移脚本
src/              网关、配置、任务、仓储和业务实现
tests/            Bun 单元测试
tools/            本地 yt-dlp 与 FFmpeg（不提交到 Git）
temp/             临时媒体文件（不提交到 Git）
```

## 验证与维护

```bash
bun test
bun run typecheck
bun run prisma:generate
bun run prisma:migrate
bun audit
```

常用脚本：

| 脚本 | 作用 |
| --- | --- |
| `bun run start` | 更新 npm 依赖、检查并显示媒体工具版本后，以普通模式启动、生成 Prisma Client 并执行迁移。 |
| `bun run start:docker` | 更新 npm 依赖、检查并显示媒体工具版本后，以 Docker 模式启动并加载 `app.docker.toml`。 |
| `bun run dev` | 更新 npm 依赖、检查并显示媒体工具版本后，以普通模式监听源文件变化。 |
| `bun run dev:docker` | 更新 npm 依赖、检查并显示媒体工具版本后，以 Docker 配置监听源文件变化。 |
| `bun run dependencies:update -- normal` | 使用本机 `app.local.toml` 的代理检测并更新 npm 依赖、FFmpeg 和 yt-dlp。 |
| `bun run dependencies:update -- docker` | 使用 Docker `app.docker.toml` 的代理检测并更新 npm 依赖、FFmpeg 和 yt-dlp。 |
| `bun run prisma:migrate` | 使用当前配置执行 `prisma migrate deploy`。 |
| `bun run prisma:push` | 将 Schema 直接推送到数据库，适合本地开发验证。 |

日志默认输出到控制台。外部接口调用失败时，优先检查接口地址、代理、B 站 Cookie、容器网络、PostgreSQL 和 SnowLuma 网关状态。

## 常见问题

### 配置启动时报校验错误

检查是否保留了完整示例中的空字符串或不合法的 `0` 占位值。只保留需要覆盖的可选字段，或者为其填写有效值。

### 视频下载成功但 QQ 发送失败

先检查 SnowLuma 日志中的具体富媒体错误，并确认 miz 的项目 `temp` 目录与 SnowLuma 的 `snowlumaMediaDirectory` 指向同一份宿主机目录、SnowLuma 有读取权限；文件路径发送失败后，miz 还会自动尝试 Base64 和单节点合并转发。

### VTB、新闻、壁纸或 FF14 功能提示未配置

这些功能依赖外部接口。补全对应配置段中的 API 地址后保存 TOML；运行时会热重载配置。原生文件事件之外还有内容指纹校验兜底，运行时重建遇到短暂故障会恢复旧配置并自动重试。VTB 订阅和 FF14 低价提醒由命令修改后还会直接刷新对应任务。修改程序代码本身仍需要重启生产进程部署。

### 开播通知没有 `@全体成员`

确认主播已加入该群订阅的 `atAllStreamers`，机器人在群内具有群主或管理员身份，并且账号仍有可用的 `@全体成员` 次数。
