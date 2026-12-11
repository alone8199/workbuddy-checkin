# WorkBuddy 每日签到

给 [WorkBuddy](https://www.workbuddy.cn) 用的每日自动签到工具：到点自己签到、积分自己算清楚，还给一个能随时打开看的工作台面板。

不用装服务器，整套东西跑在 Cloudflare Workers 上——免费额度够用，一次部署，之后基本不用管。

```
浏览器打开面板  →  看余额、看签到日历、看记录
每天 06:00     →  Worker 自动签到，结果写进日志
```

---

## 它解决什么问题

- **总是忘记签到**：每天定时自动完成，连续天数不会断。
- **不知道攒了多少分**：面板直接显示余额、各额度分组、活动累计、今日获得。
- **想确认到底签没签**：日历年历一眼看出哪几天漏了，还有覆盖率与最长连续。
- **出问题看不到原因**：签到记录 / 统计 / 运行日志三个标签页，失败原因写得很清楚。
- **token 过期没提示**：凭据剩余天数做成进度条，快过期变红。

## 面板长什么样

打开 Worker 域名会先要求登录（口令登录，见「访问控制」），进去之后从上到下：

| 区域 | 内容 |
|---|---|
| 顶部 | 积分余额大数字 + 各额度分组（平台奖励 / 套餐基础 / 套餐赠送 / 购买积分），右上角可退出登录 |
| 右上 | 今日状态（已签到 / 待签到 / 活动未开启 / 凭据过期）+ **立即签到** 按钮 + 上次与下次执行时间 |
| 指标条 | 连续签到、活动累计、今日获得、令牌剩余（带进度条） |
| 账户池 | 每行一个账号：状态点、备注名、uid、续期权剩余天数、同步时间；可切换当前账户 / 移除；右上「全部签到」「添加账户」 |
| 签到日历 | 月历热力图，已签到高亮，未来日期虚线；`‹ 2026年12月 ›` 可往前翻 24 个月；右侧显示本月签到 / 覆盖率 / 最长连续 |
| 底部标签页 | 签到记录、统计、运行日志 |

## 快速开始

### 0. 你需要准备

- 一个 Cloudflare 账号（免费版即可）
- 本机装了 WorkBuddy 客户端并已登录（凭据由 `wb-bind.cjs` 自动读取，不需要手工复制 token）

凭据的两种取法，推荐第一种：

```bash
node wb-bind.cjs --check      # 只读本机客户端的凭据并显示状态（不推送、不重启客户端）
```

它会离线解密客户端本地保存的授权信息，直接拿到 `uid` / `accessToken` / `refreshToken`，全程不需要关闭 WorkBuddy。

如果只是想生成一份 `credentials.json`（老流程，需要重启客户端），仍可用：

```bash
node wb-export-token.cjs      # 生成 credentials.json
```

脚本会自己找到 WorkBuddy 装在哪，不用改代码：先看 `--exe` 参数、`WORKBUDDY_EXE` 环境变量、上次成功的缓存，再问运行中的进程、注册表卸载项，最后退到常见目录和浅层磁盘扫描。

```bash
node wb-export-token.cjs --find                        # 只打印定位到的路径，不碰客户端
node wb-export-token.cjs --exe "D:\WB\WorkBuddy\WorkBuddy.exe"   # 实在找不到就手动指定
```

> `wb-export-token.cjs` 会先关闭客户端，再以 `--inspect` 重启来读取 token，导出完成后客户端保持运行。日常授权请优先用 `wb-bind.cjs`。

内容形如：

```json
{ "uid": "你的uid", "accessToken": "你的token", "domain": "www.workbuddy.cn" }
```

> `accessToken` 等同于账号密码，不要提交到任何仓库、不要发到群里。本仓库的 `.gitignore` 已经屏蔽了 `credentials.json` 与 `.cache/`。

### 1. 克隆并安装

```bash
git clone https://github.com/alone8199/workbuddy-checkin.git
cd workbuddy-checkin/cf-worker
npm install
```

### 2. 建日志仓库（KV）

```bash
npx wrangler login          # 浏览器授权一次
npx wrangler kv namespace create LOGS
```

把输出里的 `id` 填进 `wrangler.toml`：

```toml
[[kv_namespaces]]
binding = "LOGS"
id = "刚刚拿到的 id"
```

### 3. 配置密钥（同步密钥 + 访问口令 + 会话密钥）

```bash
cd cf-worker

# ① 本机推送凭据用的同步密钥
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))" | npx wrangler secret put SYNC_KEY

# ② 面板访问口令（生成 PBKDF2 摘要；口令会打印出来，记下来）
node set-password.cjs | npx wrangler secret put ADMIN_AUTH

# ③ 会话签名密钥
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))" | npx wrangler secret put SESSION_SECRET
```

三个密钥的分工：`SYNC_KEY` 只给本机脚本用（走 `/api/sync`）；`ADMIN_AUTH` 是面板登录口令的 PBKDF2-SHA256 摘要（20000 次迭代，口令本身不落库）；`SESSION_SECRET` 用于给会话 Cookie 做 HMAC-SHA256 签名。

> 注意 `node set-password.cjs | npx wrangler secret put ADMIN_AUTH` 管道会把「口令 + 摘要」两行都送进去。稳妥做法是先 `node set-password.cjs` 看到口令与 `ADMIN_AUTH: ...` 那行，再单独 `npx wrangler secret put ADMIN_AUTH` 粘贴 `pbkdf2$...` 这一段。

### 4. 部署

```bash
npm run deploy
```

终端会打印面板地址。本项目已绑定自有二级域名，线上入口是 **https://wb.neob.dpdns.org/**（`wrangler.toml` 里的 `routes` + `custom_domain = true`，DNS 记录由 Workers 自动创建）。

### 5. 登录并添加账户

打开面板会先跳到 `/login`，输入第 3 步生成的口令。进去后「账户池」里点 **添加账户**：弹出 WorkBuddy 官方登录页（`www.workbuddy.cn/login?platform=workbuddy&state=…`），扫码或登录后自动绑定，账户出现在列表里。

多个账户就重复点几次「添加账户」，每次用不同的 WorkBuddy 账号登录即可。列表里可以切换当前账户、移除账户，也可以「全部签到」一次性处理所有账户。

绑定后 Worker 持有 `accessToken` + `refreshToken`，并在到期前 3 天自动续期（`POST /v2/plugin/auth/token/refresh`，续期会轮换 refreshToken，Worker 会立刻回写 KV），不需要你定期操作。

关于「凭据多久」：这个账号实测 **accessToken 28 天、refreshToken 30 天**（`expiresIn = 2419200` / `refreshExpiresIn = 2591999`），不是一年。真正让它长期有效的是续期：每次续期都会重新签发 28 天 / 30 天的双令牌，只要在 30 天窗口内续一次，链路就不会断。桌面端之所以「一年不用登录」，是它一直在后台续期，而不是单张令牌有一年寿命。

不想用扫码、或者想沿用本机客户端已登录的会话，可以用本地脚本（离线解密客户端凭据后推送，不重启客户端）：

```bash
node wb-bind.cjs --check                                  # 只看本机凭据状态
node wb-bind.cjs --url https://wb.neob.dpdns.org --key <SYNC_KEY>   # 推送
node wb-bind.cjs --install                                # 注册 Windows 计划任务，每 3 天自动同步
```

两种方式写的是同一个账户池：扫码走独立会话链路，本地脚本推送则沿用桌面端已登录的会话，两者互不顶替。

## 访问控制

面板里存着多个账号的双令牌，因此默认要求登录，实现如下（都在 Worker 内，无外部依赖）：

| 层 | 做法 |
|---|---|
| 口令 | PBKDF2-SHA256 / 20000 次迭代 / 16 字节随机盐，只存摘要（`ADMIN_AUTH`），不存明文 |
| 会话 | 7 天，Cookie 为 `HttpOnly + Secure + SameSite=Lax`，载荷 `{sid, exp}` 用 HMAC-SHA256 签名，改一位即失效 |
| CSRF | 双提交：`wb_csrf` 可读 Cookie + 请求头 `X-CSRF` 必须一致，且写操作校验 `Origin` 同源 |
| 限流 | 同一 IP 连续 8 次口令错误锁定 15 分钟（KV 计数，窗口自动过期） |
| 时序 | 口令哈希与签名比较均为定长比较，不按字节提前返回 |
| 两步验证（可选） | 设置 `TOTP_SECRET`（Base32）后，登录页会多一个 6 位动态码输入框，校验窗口 ±30 秒 |
| 页面 | `Cache-Control: no-store`、`noindex`，令牌从不出现在 HTML 里 |

改口令：`node cf-worker/set-password.cjs` 生成新摘要 → `npx wrangler secret put ADMIN_AUTH`，旧会话不受影响但下次登录用新口令。

要更强的一层，可以在 Cloudflare 控制台给这个域名套 **Cloudflare Access**（邮箱 OTP 或 SSO），Worker 这层鉴权就会变成第二道防线。

## 日常使用

- **什么都不用做**：每天北京时间 06:00 自动签到（Cron `0 22 * * *` UTC），**账户池里的所有账号逐个执行**，日志按 `[账户名]` 区分。
- **想手动补签**：打开面板点「立即签到」（当前账户）或「全部签到」（整池）。接口本身按天去重，多点几次也不会重复加分。
- **看历史**：日历往前翻月；「签到记录」保留最近 30 条，「运行日志」保留最近 200 行。

## 常见问题

**面板显示「凭据已过期」**
`accessToken` 到期了。在本机跑一次 `node wb-bind.cjs`（会自动读最新凭据并推送），不需要再手工上 Secret。若客户端本身也已退出登录，脚本会自动拉起 WorkBuddy 让你登录，登录完成后自动继续。

**余额显示 0 或「连接失败」**
先确认 `CREDENTIALS` 里的 `uid` / `accessToken` 没写错、`domain` 是 `www.workbuddy.cn`。凭据没问题的话，多半是请求被上游拦了——本项目的请求都带浏览器 User-Agent，若你改动过 `checkin.js` 的请求头，注意别把它删掉。

**定时任务没跑**
`wrangler.toml` 里的 `[triggers] crons` 是否还在，部署后用 `npm run tail` 看实时日志。KV 里还没有记录时，面板会显示「暂无签到记录，等待首次自动签到」，这是正常的。

**能改签到时间吗**
改 `wrangler.toml` 里的 cron 表达式，注意它用 **UTC**：`0 22 * * *` = 北京 06:00，`0 0 * * *` = 北京 08:00。

**面板能加密码吗**
面板本身不设鉴权（方便随时打开）。如果不想公开，推荐在 Cloudflare 控制台给这个 Worker 套一层 **Cloudflare Access**，而不是在代码里加密钥。

## 本地开发

```bash
cd cf-worker
npm run dev      # 本地起 Worker，wrangler dev 不会真跑 cron，用面板按钮触发签到
npm run tail     # 看线上实时日志
```

想在没有网络/凭据的情况下调界面，可以用 `node make-preview.js` 生成 `preview.html`——它注入模拟数据，纯静态，浏览器直接打开。

## 目录结构

```
.
├── cf-worker/                 Cloudflare Worker 版（推荐）
│   ├── src/worker.js          入口：鉴权 + 账户池 + 路由 + 内嵌面板（HTML/CSS/JS）
│   ├── src/checkin.js         签到与查询核心逻辑
│   ├── set-password.cjs       生成访问口令的 PBKDF2 摘要（ADMIN_AUTH）
│   ├── wrangler.toml          KV 绑定、Cron、自定义域名、兼容日期
│   ├── make-preview.js        生成带模拟数据的本地预览
│   └── README.md              开发者视角的部署/迁移说明
├── wb-checkin-server.cjs      Node 版签到主程序（单次执行）
├── wb-panel.cjs               Node 版面板（端口 7777，?key= 鉴权）
├── wb-checkin-random.sh       服务器 cron 入口：随机延迟 0~60 分钟后执行
├── wb-bind.cjs                账号授权 + 凭据自动同步（离线解密客户端凭据 → 推送 Worker KV）
├── wb-export-token.cjs        从本机客户端导出 accessToken（自动定位安装目录，需重启客户端）
├── decrypt-auth.cjs           解密本地保存的认证信息
└── wb-inspect.mjs             调试：查看账号与活动状态
```

Node 版适合有常开服务器的场景：

```bash
node wb-checkin-server.cjs                 # 执行一次签到
WB_PANEL_PORT=7777 node wb-panel.cjs       # 起面板
```

## 数据与隐私

- 云端只存两样东西：**凭据**（Worker Secret）和**签到日志**（KV，最近 200 行）。
- 日志里有签到时间与积分变化，没有密码、没有 cookie。
- 仓库里不含任何凭据文件；`.workbuddy/`、`.wrangler/`、`*.log` 也都在忽略列表里。
- 想彻底清除：`npx wrangler delete` 删 Worker，再删掉 KV 命名空间。

## 说明

个人自用的自动化小工具，接口行为随上游变化，不保证长期可用。请遵守 WorkBuddy 的服务条款，不要用于批量、多账号等滥用场景。
