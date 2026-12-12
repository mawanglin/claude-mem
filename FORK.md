# claude-mem（Cob 的 fork）

上游：<https://github.com/thedotmack/claude-mem>
本 fork：<https://github.com/mawanglin/claude-mem>，自己的改动都在 **`custom`** 分支。

## 为什么要 fork

上游只有**一个常驻 worker**，所有客户端都连它，记忆整理（调用 Claude 模型）一律按 **worker 启动时所在的 Claude 账号**计费。
用 `claude-switch` 同时开多个账号（work / sales / personal……）时，谁先把 worker 拉起来，就由谁替所有账号、甚至 Codex 会话付额度；
这个账号额度用完，所有账号的记忆都跟着暂停。

本 fork 的目标：**记忆仍汇集在同一个库，但每个会话只用它自己所在的账号整理；Codex 会话用它自己 `CODEX_HOME` 的 ChatGPT 账号整理；任何会话都不借用别的账号或别的应用。**

## 分支与版本规则

- `main`：只同步上游，不提交自己的改动。
- `custom`：自己的改动；发版、本机安装都从这个分支出。
- 版本号：上游版本 + `-cob.N`，如上游 `16.1.2` → `16.1.2-cob.1`、`16.1.2-cob.2`。上游升级后小版本号从 `-cob.1` 重新开始。
- 绝不向上游（`upstream`）推送、开 PR 或提 issue。
- 推送目标：`github_2008`、`gitea_local`、`gitea_bird`、`gitea_jdxb`、`vscode_2008`（`gitea_bird`/`gitea_jdxb` 与 `gitea_local` 看起来是同一个 Gitea 实例）。
  GitHub 本机存了两个账号，推送时要指定：`git -c credential.https://github.com.username=mawanglin push github_2008 custom`。

## 代码改动

### 16.1.2-cob.1：每个会话用自己的 Claude 账号

| 位置 | 改动 |
|---|---|
| `src/shared/session-claude-profile.ts`（新） | 请求头 `x-claude-mem-claude-config-dir`；按 `contentSessionId` 记住会话账号；用 `AsyncLocalStorage` 提供"当前会话账号"上下文；只接受用户主目录下真实存在的目录 |
| `src/shared/worker-utils.ts` | `workerHttpRequest` 在发往 worker 的请求里带上本进程的 `CLAUDE_CONFIG_DIR` |
| `src/services/worker/http/routes/SessionRoutes.ts` | `session-init` / `observations` / `summarize` 三个入口记下会话账号；`ensureGeneratorRunning` 把"放行判断 + 启动生成器"整段放进该会话账号的上下文 |
| `src/shared/oauth-token.ts` | `resolveClaudeCredentialProfile`：未显式设置 `CLAUDE_MEM_CLAUDE_CONFIG_DIR` 时优先用当前会话账号。凭据读取、子进程 `CLAUDE_CONFIG_DIR`、额度标识都经过这里，所以一处改动全部跟着切换 |
| `src/shared/quota-cooldown.ts` | `claude` 的额度冷却按账号分别保存（键为 `claude#<账号标识>`），一个账号用完只暂停它自己的会话，其他账号照常 |

关闭方式：在 `~/.claude-mem/settings.json` 显式设置 `CLAUDE_MEM_CLAUDE_CONFIG_DIR`，所有会话就固定用该账号（与上游行为一致）。

没有改数据库结构，没有动排队、重试、恢复机制（遵守 `docs/architecture/observer-lifecycle.md`）。

### 16.1.2-cob.2：只有 Claude Code 的 hook 才上报账号

Codex 等客户端的 hook 环境里没有 `CLAUDE_CONFIG_DIR`，cob.1 会把它们当成默认账号 `~/.claude`。现在：

- 有 `CLAUDE_CONFIG_DIR` → 上报该目录；
- 没有，但处在 Claude Code 的 hook 里（有 `CLAUDE_PROJECT_DIR`）→ 上报默认账号；
- 都不是 → 不带请求头，worker 用全局账号（与上游一致）。

### 每个会话只用自己的账号（`CLAUDE_MEM_OWN_ACCOUNT_ONLY`，默认开）

起因（2026-12-05）：Codex 额度用完后，上游默认的额度备用（`CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER` 为空即 `claude`）把这个 Codex 会话转去用 Claude，
而 Codex 会话没有自己的 Claude 账号，就借用了 worker 全局账号。worker 是 Codex 拉起来的，全局账号落到默认 `~/.claude`，那里的登录早已结束，
于是 Codex 会话启动时提示 `The Claude Code login stored in this credential store has ended (loginEnded=tokens cleared)`。

规则：**不管是同一个应用开了多个账号，还是多个应用同时在跑，每个会话只用捕获它的那个进程自己的账号**。
自己的账号用不了（没登录、额度用完、登录结束），这个会话的观察就不跑，待处理的输入按生命周期约定丢弃；不借同应用的其他账号，也不借别的应用。

| 应用 | 用什么 | 怎么认账号 |
|---|---|---|
| Claude Code | `claude` 观察者，只用会话自己 `CLAUDE_CONFIG_DIR` 里的登录 | 请求头 `x-claude-mem-claude-config-dir`（已有） |
| Codex | `codex` 观察者，只用会话自己 `CODEX_HOME` 里的 ChatGPT 登录 | 请求头 `x-claude-mem-codex-home`（只有 Codex 的 hook 发；默认 `~/.codex` 发空值）。`codexctl codex --account` 固定账号启动时会设 `CODEX_HOME`，一样能区分 |
| Antigravity CLI (`agy`) | `antigravity` 观察者，通过 `agy --input-format stream-json --output-format stream-json` 只用当前 `agy` OAuth 登录（默认模型 `gemini-4-hydrogen-low`，不消耗 Claude/Codex 额度） | 请求头 `x-claude-mem-antigravity-account`（读取本地 token 的账号邮箱，用于按账号独立冷却，配合 `agy-switch` 切账号隔离） |
| Gemini CLI | 不跑观察者 | claude-mem 目前没有能用 Gemini CLI 自己登录的观察者（现有 Gemini provider 只认 API key，那不是会话自己的账号） |
| 其他应用 | 不变，走原来的配置 | — |

开启时被关掉的"借用"路径：

| 位置 | 改动 |
|---|---|
| `src/shared/session-account.ts`（新） | 应用→观察者对照表、Codex 账号请求头与按会话记忆、`AsyncLocalStorage` 上下文、`inOwnAccountSession()`、开关 `ownAccountOnly()` |
| `provider-dispatch.ts` | 这三类会话固定用自己的观察者，忽略 `CLAUDE_MEM_PROVIDER` / `CLAUDE_MEM_PROVIDER_BY_SOURCE`；会话内 `quotaFallbackTarget` 恒为空（不做额度备用） |
| `claude-fallback-readiness.ts` | 会话内不用 `CLAUDE_MEM_QUOTA_FALLBACK_AUTH_METHOD` 的替补凭据 |
| `EnvManager.ts` / `oauth-token.ts` | 会话内不用 `~/.claude-mem/.env` 的 key / token / 网关，也不用 worker 进程的 `CLAUDE_CODE_OAUTH_TOKEN`；会话账号优先于 `CLAUDE_MEM_CLAUDE_CONFIG_DIR` |
| `SessionRoutes.ts` | 三个入口记下 Codex 账号；启动观察者前检查：会话没报账号、Codex 账号没登录、Gemini 会话 → 不启动并丢弃待处理输入（每个会话只记一次 WARN）；恢复轮询按会话账号判断冷却 |
| `CodexProvider.ts` / `CodexAppServerClient.ts` | 每个 Codex 账号一个 app-server 池；`hasCodexChatGptLogin(home)` |
| `quota-cooldown.ts` | `codex` 的额度冷却也按账号（`codex#<CODEX_HOME>`）分开 |
| `oauth-token.ts` / `context.ts` | 登录失效标记按 Claude 账号分文件（`oauth-stale-<哈希>.marker`），只提示给该账号的 Claude Code 会话；旧的共享 `oauth-stale.marker` 会被删掉 |
| `session-claude-profile.ts` / `worker-utils.ts` / `hook-command.ts` | hook 进程记下自己是哪个应用；非 Claude Code 的 hook 即使环境里有 `CLAUDE_CONFIG_DIR` 也不上报 Claude 账号；`CLAUDE_MEM_OBSERVER_SUBPROCESS=1` 在 `hookCommand` 入口直接 no-op，防止 `agy` 子进程触发递归 hook |
| `AntigravityProvider.ts` / `AntigravityCliClient.ts` / `antigravity-account.ts`（新，17.3.2-cob.2） | 原生 `antigravity` 观察者 provider（通过 `agy` 的 `stream-json` 协议按 stdin 传 prompt、合并同上下文观察批次、上限 2 并发）；按账号邮箱隔离冷却；`ContextBuilder.ts` 按应用过滤 SessionStart 告警，AGY/Codex 不再误显 Claude 额度告警 |
| `antigravity-cli.ts` / `context.ts`（17.3.7-cob.2） | AGY 适配器改用新版 `systemMessage` + `metadata.user_markdown` 协议，在 `SessionStart` 内联渲染记忆横幅（`PreInvocation` 仍只注入模型不刷屏）；Codex 在不重复请求 worker、不撑爆 stdout 上限的前提下增加精简摘要横幅（最新 5 条 + 总条数 + Viewer 链接，上限 1200 字符） |
| `AntigravityCliClient.ts`（17.3.7-cob.3） | 每次 AGY 观察器回合（含正常完成、错误、超时/取消）退出后，捕获流式事件里的 `conversation_id` 并通过串行队列后台执行 `agy conversations clean --yes <id...>` 自动清理临时会话，不再污染 `/resume` 列表与本地磁盘 |

关闭：`~/.claude-mem/settings.json` 设 `"CLAUDE_MEM_OWN_ACCOUNT_ONLY": "false"`（或同名环境变量），恢复上游的派发、额度备用和替补凭据。
测试预加载（`tests/runner-preload.ts`）把它设为 `false`，上游测试照旧测上游行为；`tests/shared/session-account.test.ts` 打开它测本规则。

不在会话里的后台任务（My Work 刷新、知识库等）仍用 worker 自己的账号，不受影响。

### 测试

- 新增 `tests/shared/session-claude-profile.test.ts`（10 个用例）：请求头解析与目录校验、会话账号记忆、子进程环境与额度标识随会话切换、显式设置优先、额度按账号暂停、生成器在会话账号下启动、只有 Claude Code hook 上报。
- 修改 `tests/worker/quota-cooldown-profile.test.ts`：上游 6 个用例按"全局只有一个 claude 冷却"断言，改为"每个账号各自保留冷却"，并新增"多个账号同时用完"用例。
- 完整快速测试集：6580 通过；21 个失败在未改动的上游代码上同样失败（备份、自动更新、OpenCode 等，与本机环境有关）。
  `tests/cli/handlers/observation-spool-timing.test.ts` 是 200ms 计时测试，本机负载下时有失败，改动前后都会出现。

## 本机部署（2026-11-24）

### Claude Code

1. `~/.claude/settings.json` 的 `extraKnownMarketplaces.thedotmack` 改为
   `{"source":{"source":"github","repo":"mawanglin/claude-mem","ref":"custom"}}`。
2. `claude plugin marketplace add 'mawanglin/claude-mem#custom'`，再 `claude plugin update claude-mem@thedotmack -y`。
3. 删除插件缓存里的上游版本（16.1.0 / 16.1.1 / 16.1.2）。**必须删**：版本排序里同一基础版本的正式版排在预发布版前面，上游 `16.1.2` 会压过 `16.1.2-cob.N`，hook 会选中上游。
4. 重启 worker：在新版本缓存目录执行 `bun scripts/worker-service.cjs stop`，再 `CLAUDE_CONFIG_DIR=/config/.claude-work bun scripts/worker-service.cjs start`。
   worker 自己的账号只用于不属于任何会话的后台任务。
5. `~/.claude-mem/settings.json` 设 `CLAUDE_MEM_AUTO_UPDATE=false`，防止 claude-mem 自带的自动更新换回上游。

### 发现的环境问题：hook 找不到 `claude-mem` 启动器

上游从 16.1.0 起，Claude Code 的 hook 直接调用 PATH 上的 `claude-mem` 启动器（装在 `/config/.local/bin`）。
`.bashrc` 里虽有 `export PATH="$HOME/.local/bin:$PATH"`（还被安装程序重复加了 3 次），但 Claude Code 不从交互式 shell 启动，PATH 里没有这个目录，
hook 全部报 `Executable not found in $PATH: "claude-mem"`。**升到 16.1.x 以后新开的 Claude 会话一直没有被记录**，与额度无关。

修复：`ln -s /config/.local/bin/claude-mem /usr/local/bin/claude-mem`（撤销：删除这个链接）。

**2026-12-04 容器重建后 `/usr/local/bin` 被重新生成，这个链接丢了，Claude Code 会话从 12-04 09:28 起一直没被记录**（Codex 会话不受影响，它的 hook 写的是绝对路径）。
2026-12-06 重新建了这个链接，另在持久目录 `/config/.cargo/bin`（也在 PATH 上）放了同样的链接，容器再重建也不会丢。撤销：删除这两个链接。

### `/config/.local/bin/claude-mem` 是原生 worker 二进制，升级后要重新编译

这台机器上的 `claude-mem` 不是上游那个只负责转发到插件目录的小启动器（它的 `--version` 打印协议号，如 `6`），
而是把打包好的 `worker-service.cjs` 编译成的原生二进制（`--version` 打印 `17.2.4-cob.N`），**代码在二进制里**。
Claude Code 和 Codex 的 hook 都调用它，所以**只更新插件目录不够，hook 仍跑旧代码**（cob.2 部署时就因此让 Codex 会话没带上账号）。每次升级在 `npm run build` 之后：

```bash
bun build --compile --minify --compile-autoload-package-json --external sharp \
  --define __CMEM_MEDIA_STANDALONE__=true --entry-naming '[name].js' \
  ./plugin/scripts/worker-service.cjs ./plugin/scripts/context-read-worker.cjs ./plugin/scripts/work-view-read-worker.cjs \
  --outfile /tmp/claude-mem.new
/tmp/claude-mem.new --version          # 应为新版本号
cp -p /config/.local/bin/claude-mem <备份目录>/ && mv /tmp/claude-mem.new /config/.local/bin/claude-mem
```

不要用 `npm run build:cli-binary`：它从 TypeScript 源码编译，不注入版本号（`0.0.0-dev`），hook 与 worker 版本对不上。
`claude plugin update` 后新版本缓存目录没有 `node_modules`，要在该目录 `bun install --production`。

### Codex

1. `codex plugin add claude-mem@claude-mem-local`（插件源就是 `~/.claude/plugins/marketplaces/thedotmack`，即 fork 的 `custom`）。
2. 上游 16.x 的 Codex 插件**不再自带 hook**（`.codex-plugin/plugin.json` 指向空的 `codex-no-bundled-hooks.json`），
   hook 要写进用户自己的 `~/.codex/hooks.json`，这样插件更新后不用重新确认信任。
   用 fork 源码里的安装函数写入（不能用 `npx claude-mem install`，那会装上游 npm 版本）：
   ```bash
   bun -e "const m = await import('./src/services/integrations/CodexCliInstaller.ts'); process.exitCode = await m.installCodexCli('/config/.claude/plugins/marketplaces/thedotmack');"
   ```
   写入 7 个 hook，命令形如 `'/config/.local/bin/claude-mem' hook codex <事件>`。
3. 交互式打开 `codex`，在 "Hooks need review" 里选 **Trust all and continue**（只需一次）。
4. `~/.claude-mem/settings.json` 设
   `CLAUDE_MEM_PROVIDER_BY_SOURCE = {"codex":"codex","claude":"claude"}`：Codex 会话用 `codex`（`~/.codex` 当前登录的 ChatGPT 账号，由 `codexctl` 管理）整理，不占 Claude 额度。

### 备份

- Claude 插件配置、缓存、插件源、claude-mem 设置：`/config/.claude/backup-claude-mem-fork-20261124/`
- Codex 配置与旧插件缓存：`/config/.codex/backup-claude-mem-upgrade-20261124/`

## 验证结果（2026-11-24）

| 验证 | 方法 | 结果 |
|---|---|---|
| Claude hook 能到达 worker | 修好 PATH 后用 work 账号跑 `claude -p` 短会话 | 会话初始化、记录排队、`Starting SDK query` 均出现，hook 无报错 |
| **按会话账号计费** | 用 sales 账号启动 worker（sales 正处于 7 天额度暂停），再跑 work 会话 | work 会话照常整理，额度记录标为 `.claude-work#09506441`；若按 worker 账号计费会被 sales 的暂停拦下 |
| Codex 用自己的账号 | 跑 `codex exec` 短会话 | 日志 `Generator auto-starting (observation) using Codex`，生成会话总结 |
| Codex hook 信任生效 | 信任后**不加** `--dangerously-bypass-hook-trust` 再跑 | 无信任提示，会话 257 登记为 `platform_source=codex` 并生成总结 |
| 数据写入同一个库 | 查询 `~/.claude-mem/claude-mem.db` | 16:50 后 8 个会话（Claude 6、Codex 2）、8 条提问、2 条总结（#3233、#3234）；测试只跑了 `echo`，模型判断无可记内容，`observations` 为 0 属预期 |

没能参与验证的账号：personal（订阅提示付款逾期）、默认 `~/.claude`（登录已过期）。

## 验证结果（2026-12-06，17.2.4-cob.2）

| 验证 | 结果 |
|---|---|
| Codex 会话用自己的账号 | `codex exec` 短会话（会话 343）：`Generator auto-starting (observation) using Codex`，生成总结 #3731，没有任何 Claude 记录 |
| Claude Code 会话用自己的账号 | 修好 PATH 后当前会话（344）立即开始记录，存下观察 #27071 |
| 账号额度用完不借用 | `.claude-work` 的 5 小时额度到 98%，额度保护暂停该账号；同账号的 `claude -p` 会话（345）被跳过，没有转去用 Codex 或其他 Claude 账号 |
| 完整快速测试集 | 与改动前对比无新增失败；只在本机出现的失败来自 ACL 文件系统（权限类测试）和时区（日期格式测试），改动前同样失败 |

## 同步上游的流程

```bash
git fetch upstream
git checkout main && git merge --ff-only upstream/main
git checkout custom && git rebase main          # 解决冲突，重点看上面"代码改动"表里的文件
# package.json 版本改为 <新上游版本>-cob.1
bun install && npm run typecheck:root
bun test tests/shared/session-claude-profile.test.ts tests/shared/session-account.test.ts tests/worker/quota-cooldown-profile.test.ts
npm run build                                    # 已安装的客户端运行的是打包产物，必须构建
git add -A && git commit
for r in github_2008 gitea_local gitea_bird gitea_jdxb vscode_2008; do git push --force-with-lease $r custom; done
# 本机更新
claude plugin marketplace update thedotmack
claude plugin update claude-mem@thedotmack -y
codex plugin add claude-mem@claude-mem-local
# 新版本缓存目录里 bun install --production
# 重新编译并替换 /config/.local/bin/claude-mem（见上面"原生 worker 二进制"一节）
# 用新版本缓存目录里的 scripts/worker-service.cjs stop / start 重启 worker
```

rebase 后要推送，需 `--force-with-lease`；`main` 只做快进同步。
