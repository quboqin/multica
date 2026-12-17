# 独立 Mac 验证 · 阶段 A

当前可离线验证接单、选测、串行租约、源码传输、回执、Checks 报送协议和只读发布判断。**旧作业、分支保护和发布要求继续生效。** 这里没有安装服务、注册 runner、创建虚拟机或写入仓库检查的安装步骤。测试不使用真实 App、用户凭据或外部网络。

## 从仓库根目录复现

使用 Node 22.22.3 和仓库锁定的 pnpm。前四条只用 Node 内置模块和已有的 Git 对象。

```sh
node scripts/mac-validation.mjs policy
node scripts/mac-validation.mjs diff "$(git rev-parse origin/qqb_main)" "$(git rev-parse HEAD)"
node --test scripts/mac-validation/*.test.mjs
node --test scripts/ci-scope.test.mjs scripts/check-release-ci.test.mjs
pnpm test:scripts
```

`diff` 仅计算祖先到后代的完整路径集，输出带 `offline: true`。它不验投递、不派工、不签发结果。受信控制程序内置两套路径和命令，选测测试将它们与已审基线的配置比较。路径区分大小写，改名按删除加新增处理。仅改 README 或 Go 模块文件均免测，仅改 PowerShell 安装测试选安装，移出进程目录选进程，改 CI 工作流或选测测试选两项。

`fixture.mjs` 只由测试导入，创建临时随机密钥、内存 GitHub API 和合成管理端。可单独运行 `node --test scripts/mac-validation/adapters.test.mjs`，它在临时仓库真实读对象、验证字节、展开无害文件、读写私有账本，并通过本地 Unix 套接字验证认证与重放拒绝。所有虚拟机生命周期、用例计数、销毁证明和 GitHub 返回值均为夹具。普通主机上没有运行任何候选命令。宿主的架构、工具和摘要往返只供环境对照。

## 接入前提和接口

下文供独立管理员和测试在获准环境接入。所有命令均指 `node scripts/mac-validation.mjs <子命令>`。控制程序与镜像启动器从审核过的独立副本运行，按受控部署清单校验整套代码的摘要。禁止从 PR 目录加载控制程序、配置、依赖或密钥。部署时使用独立非登录身份、固定 Node 和 Git 路径及隔离的环境，清除用户配置和代理。没有可销毁的干净客体时停在离线测试。

| 角色 | 最少配置与权限 |
| --- | --- |
| 受信配置 | `MAC_APP_ID` 固定专用 App 来源，`MAC_INSTALLATION_ID` 固定该仓安装，`MAC_POLICY_DIGEST` 固定审核通过的 policy 输出，`MAC_IMAGE_DIGEST` 固定只读母版 SHA-256。不可从事件、PR、检查或待测目录推断。策略不兼容时换名重新走保护流程。 |
| Git 读端 | `MAC_MIRROR` 指向专用完整对象库。由受信同步端从固定仓库核验并同步主线和 `refs/pull/<n>/{head,merge}`，不检出、不递归子模块。脚本只读本地对象。缺对象、截断或不安全的树均阻断。 |
| 控制端 | `MAC_LEDGER` 为专用身份拥有的 0700 目录，位于工作树外。首次用 `init <最后已对账的主线完整 SHA>` 建账。每次写入锁定单写者，刷盘并原子替换。锁残留时先核无活跃写者、管理端租约及销毁状态，再由管理员恢复。不得重置游标、删除失败记录或用绿色图标重建证据。 |
| 只读 API | `MAC_READ_TOKEN` 为短期只读安装令牌，限仓库 1349369744 的 Metadata、Contents、Pull requests 与 Checks 读取。核 repo 全名、ID、默认分支和提交。 |
| 投递及授权 | `MAC_WEBHOOK_KEY` 为独立投递密钥的原始 UTF-8 文本，至少 32 字节。维护者控制请求使用独立 `MAC_CONTROL_KEY`，32 字节小写十六进制编码。接入方负责访问控制、轮换、完整投递队列、失败重送和时钟。 |
| 报送端 | 仅获准的 `tick` 进程接收独立短期 `MAC_CHECKS_TOKEN`，只写本仓 Checks。专用 App 令牌由受信签发端供应，私钥不进入脚本。无内容写、合并、管理或发布权限。 |
| 管理端 | `MAC_SERVICE_HOST` 与 `MAC_SERVICE_UID` 由受信部署固定为指定 Mac 和独立非 root 身份。`MAC_MANAGER_SOCKET` 为受保护的绝对 Unix 套接字路径，`MAC_MANAGER_KEY` 为另一个 32 字节十六进制密钥。仅实测授权后，控制端才可配置 `MAC_MODE=approved-live`。该开关不能证明环境隔离。 |

本实现走已批准的原始事件投递入口。接入方保留原始投递直到 `accept` 持久化成功，失败时按投递 ID 补送。主机不监听公网。控制端不自行配置 webhook、不申请令牌，也不以轮询分支头替代漏掉的 push。

1. **接单。** 每次 `accept` 从标准输入读取一个 JSON 对象。字段为 `delivery`（投递 UUID）、`event`（`pull_request`、`push` 或 `control`）、`body`（原始字节的标准 Base64）和 `signature`（`sha256=` 加原始正文的 HMAC-SHA256 小写十六进制值）。投递端须保留可信事件头和 ID。返回 `{"accepted":true,"key":"<候选摘要>"}`。控制操作可无 key。重复投递或相同逻辑键不会再次派工。同 ID 换内容拒绝。账本只存摘要和必要字段。
2. **PR。** 含草稿的 opened、synchronize、reopened 及编辑时重核。关闭或移出目标使旧任务失效。B 必须是当前主线且为 H 祖先。M 可合并、双亲依次为 B 和 H，树与 H 相同。核源仓 ID、源 ref、目标 PR 两条 ref、分页前后状态、文件总数和完整 Git 差异。超过 3000 个文件用 Git 完整重算。只在 H 实跑并报 H。若 GitHub 实际要求 M、同 H 的不同 PR 有歧义、旧结果不能撤销或失效后原 H 重开，冻结并要求独立新提交。fork 默认拒绝，须先确认目标仓关联能力并固定 `MAC_FORK_ASSOCIATION=verified`，再逐提交独立审批。测试或策略变化也须审批。
3. **主线。** 逐次接收 `refs/heads/qqb_main` 的 before 和实际 after=P。核游标、可达性及整个区间，保留每个 push。主线推进使旧基线 PR 失效。游标有缺口时停止新增派工和签收，按原序补交原始事件。定期核对投递队列、主线及未结束 PR。不同事件不能互相补证。
4. **全量与授权。** 独立时钟每天 03:23 UTC 调用 `schedule`，固定当时默认分支提交。普通手动请求由可信维护者入口签发，重核本仓分支 ref 和完整 SHA。两者均全测，按事件和请求摘要另名。手动 CI 的其余工作仍走原入口，两端互不调用。非空 target_sha 诊断请求拒绝。控制请求的签名前正文格式如下，时间为 UTC RFC 3339，带毫秒且有效期最多五分钟。

```json
{"schema":1,"request_id":"<与 delivery 相同的 UUID>","action":"manual","ref":"refs/heads/qqb_main","sha":"<40 位提交>","target_sha":"","expires_at":"<UTC 时间>","subject":null}
```

`approve` 的 subject 为候选摘要，`retry` 和 `cancel` 为当前任务 ID，均使用目标主线 ref 及对应实测 SHA。补验须原失败已报、租约已清理或未分配，并另签新请求。首次失败、代次和补验分开保存。未确认清理的槽位保持封停。

## 串行执行与销毁

受信监督程序串行调用 `tick`，建议每 15 秒一次，确保含 API 耗时在内的轮询间隔小于 90 秒。它先处理已有租约，再对账、登记未完成检查并读回，随后才允许单槽派工。每项从干净母版克隆。排队 15 分钟、作业外限 360 分钟、心跳 90 秒、销毁确认 2 分钟。调用超时或进程中断可能使本轮失败。管理端必须独立超时、回收并保留销毁凭据。

- 参考 `contracts.d.ts`、`manager.mjs` 和 `guest.mjs`。每个连接一次请求。首行 UTF-8 JSON 包含字符串 body 与 mac。body 是紧凑 JSON，含 message、bytes，执行时另有 files，行后紧跟 bytes 个 Git batch 原始字节。管理端读取时先限制首行 16 MiB、数据 256 MiB，再用 `decodeRequest` 验签、租约、命令、时间、镜像和输入摘要。请求 mac 对 `request\n` 加 body 计算，响应使用 `response\n`，均为 HMAC-SHA256 小写十六进制。响应同样包裹 body 与 mac，限 16 KiB，以 EOF 收尾。响应正文回显 schema=1、nonce 和 binding（按消息字段顺序对租约紧凑 JSON 做 SHA-256）。每次挑战不同。
- `prepare` 返回 `unavailable` 且 allocated=false，或 `ready` 和 isolation。管理端须持久互斥认领任务、代次和租约，拒绝重复执行，独立确认原生 Darwin ARM64、精确 Go 1.27.4、Bash、BSD 工具、离线和干净身份。禁共享、剪贴板、网络、宿主服务、登录会话、钥匙串、凭据、代理套接字和跨任务缓存。
- `execute` 只转交核过的源码和任务、命令 ID。受控镜像内 `unpack` 在全新私有目录核 SHA-256 及各 Git blob，拒绝越界、链接、非普通文件和覆盖。源码限 50000 个文件、240 MiB。启动前由镜像监督器隔离只读输入、建立私有 HOME、TMP 和缓存。仅向独立普通测试用户提供干净环境。调用 `launch(input, observe)`，由受信 observe 按给定参数创建独立进程组并采集退出和用例。管理端、报送端的密钥与租约绝不进入候选进程。
- 安装项在根目录执行 `bash scripts/install.test.sh`，核八个入口各一次和结束标记。进程项在 `server` 执行 `go test ./internal/daemon/processtree/ -v -count=3 -timeout=5m`，两项测试各三轮，退出竞争每轮 1000 次。审查测试清单并独立观测实际完成情况，禁止依据候选打印的 PASS、JSON 或截图签发回执。
- 执行确认和 `poll` 心跳使用 `running`。完成返回 `finished`、isolation、receipt、cleanup。明确取消或超时可返回 `cancelled` 或 `timeout` 和隔离、清理证明。每条路径均须终止进程组、强停残留客体、注销实例、删除写层和临时介质、核无残留。`destroy` 须幂等撤销，含尚未启动的租约，返回 `destroyed` 和 cleanup，拒绝之后的迟到执行。未确认则封停槽位并告警。
- **适配器边界。** 代码提供真实对象读取、客户端、管理端解码、客体输入展开和固定启动接口。尚需环境方实现并验收虚拟机驱动、受保护的 observe、客体外独立认证及销毁清单核对。没有运行时降级到宿主 shell 的路径。必须先用无害哨兵验证中断回收与下一客体文件、进程、缓存均不可见。

## 核验与回退

`status` 列出脱敏任务、代次、命令、排队及执行耗时、退出码和报送状态。未启动或未取得退出码用 null。按 scope 和 reason 聚合，保留首败。监督程序须收集非零退出及 alerts，尤其是 PUSH_GAP、UNREPORTED、MANAGER_PENDING、QUARANTINE。不能使用 tick 的退出码判定候选通过。

| 结论 | Checks 结果 |
| --- | --- |
| PASS | 仅当前代次、完整受控回执、零退出、无信号、全覆盖且确认清理时 success |
| UNMATCHED | 完整差异证明未命中才 skipped，零执行、无回执 |
| NO_EXECUTOR、CANCELLED、TIMEOUT | 分别为 action_required、cancelled、timed_out |
| TEST、MISSING、CLEANUP、ISOLATION | failure。未能报送保持缺失或未完成，禁止放行 |

PR 在 H 上使用 `mac-pr-install-v1`、`mac-pr-processtree-v1`。主线在 P 上使用 `mac-push-install-v1`、`mac-push-processtree-v1`。报送只用 [Checks API](https://docs.github.com/en/rest/checks/runs)，按 task_id 对应 external_id，检查 ID 持久绑定。创建响应丢失先查重，无法消歧时停。完成写入失败只重送同一回执，回读验证摘要。合入前运行 `audit <候选摘要>` 重核候选、两条最新检查和本地记录。

独立只读命令 `verify-push <before> <P> <安装代次> <进程代次>` 使用可信投递账本给出的区间和两个最新授权代次。须独立核对 P 为拟发布提交。它重新计算路径，使用 filter=all 遍历检查页，达到 1000 条保守阻断。缺页、代次冲突、错误来源、旧绿、缺报、清理缺证均拒绝。这个命令尚未接入发布。原标签来源检查及 CI、Mobile Verify 的最新精确 push 仍须通过。

1. 阶段 A 只保留草稿。B 需在同步后的迁移 PR 上独立实测两项、验证失败与隔离、保留真实检查 ID 和销毁回执。C 由管理员保留原规则 24712889 的 strict、讨论和原有两项来源 15368，叠加两条 PR 检查并绑定真实 App ID。逐项观察缺报确实阻断、正确结果解除，核无新增绕过。任一条件不足均保留旧作业。
2. 父任务核实后才允许 D。在同一 PR 移除安装矩阵的 Mac 一格、进程 job 及 backend 对它的依赖和映射。保留 Ubuntu、Windows 两种 PowerShell、fail-fast 关闭、两处 installer、macos-runtime 和其他专项。更新接线测试并为标签 verify 单独配置 contents、actions、checks 只读，发布前和标签校验均追加独立 push 核验。迁移新 H 重验四项，合入 P 另验两项和原两条工作流。
3. 迁移 P 验毕后由 #41 负责人另行同步。保留其诊断输入、非空 target_sha 排除、文档路径、依赖安装、脚本全测和新增发布构建。三方合并选测断言，不能整文件覆盖。旧 H 的评审、失败或成功均不迁移。同步后重新计算差异并按新 H、P 分别验收。
4. C 前停止并行接入即可。C 后未合入时先验证旧门禁完整，再由管理员按快照撤增量。D 后先冻结合入与发布，保持四项保护，恢复独立服务，走受保护回退 PR 恢复旧矩阵、进程作业、依赖和发布判断。PR 和实际 push 复验通过后，管理员再撤增量。容量不足或无法回退时维持冻结。
