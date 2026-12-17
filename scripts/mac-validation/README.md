# 独立 Mac 验证 · 阶段 A

本目录提供离线测试、受信程序和环境接口。两项验证尚未接管门禁。保留原作业、保护和发布要求。没有独立审批、投递、授权记录、管理驱动或干净客体时停在离线测试。

## 离线复现和证据边界

仅在一次性非特权沙箱内从仓库根目录运行以下命令。禁网、禁宿主挂载与代理，不注入凭据，独立 UID，结束后销毁并核残留。不要在日常账户或部署目录运行候选及其测试。前三条只需 Node 22 和本地 Git。最后一条是仓库全量脚本回归，另需 Bash、锁定的 pnpm、匹配的 Node 和离线依赖。

```sh
node scripts/mac-validation.mjs policy
node --test scripts/mac-validation/*.test.mjs
node --test scripts/ci-scope.test.mjs scripts/check-release-ci.test.mjs
pnpm test:scripts
```

有独立 Git 对象库的沙箱还可运行 `node scripts/mac-validation.mjs diff <B> <H>`。输出仅用于离线核对。公开入口只提供 policy 和 diff，无法接单、引导受信副本、派工或签收。

| 用例 | 实际可核 | 模拟边界 |
| --- | --- | --- |
| `adapters.test.mjs`、`service.test.mjs` | 无害 Git 对象、完整裸库和缺对象拒绝、文件展开、锁与刷盘、带认证的 Unix 客户端和服务端、断帧、重放、进程重开时的状态恢复 | 同 UID 套接字，内存见证方，模拟驱动及其时间、关机和清理清单。没有跨身份、跨客体或断电实测 |
| `intake.test.mjs`、`recovery.test.mjs` | 短期随机密钥验签、变更程序或身份拒绝、补漏与回退、倒序失效、同头冻结、排队及逐轮反例 | 签发方、GitHub、时钟与受保护探针用合成数据。部署审批只在内存中测试签名与内容验证 |
| `controller.test.mjs`、`checks.test.mjs` | 任务、租约、撤销、失败保留、分代报送、分页读回及只读判断 | `fixture.mjs` 拦截 HTTP，独立记录由测试构造。没有真实派工、外部写入或真实 App ID 的证明 |

## 候选外引导

以下是环境接入契约，获准后由各角色的受控监督进程分别调用。环境需先独立评审、安装和固定只读副本。严禁将工作树作为运行目录，禁止日常账户用环境变量开启真实模式。

1. 将 `scripts/mac-validation-bootstrap.mjs` 独立核验后固定为 `/Library/MulticaMac/bootstrap.mjs`。同目录包含受控的 ARM64 Node 22.22.3 可执行文件 `node`、独立部署方公钥 `authority.pem`、环境方的单文件 `provider.mjs` 和 `bundle/`。后者只含 checks、controller、guest、intake、journal、manager、objects、policy、runtime、service、store、trust 的 .mjs 文件。树及祖先由 root 拥有，拒绝软链和组或其他用户可写。环境方还须排除可写 ACL、动态依赖与预加载。适配文件只依赖内置模块，覆盖驱动和观察器的接入代码。外部二进制由镜像或监督进程另行固定并实测。
2. 监督进程只传 PATH、LANG、TZ，固定工具与工作目录，按角色使用独立身份。调用 `/Library/MulticaMac/node /Library/MulticaMac/bootstrap.mjs <角色> <操作> [参数]`。读取 stdout 第一行 `{role,nonce,actual}`，独立签发方核对进程身份、部署清单和撤销记录，向子进程 FD 3 写入一次 `{record,signature}` 后关闭。record 为 `{role,nonce,active,valid_until,manifest}`，挑战 32 随机字节，最长 60 秒。最终读 stdout 的 JSON 结果并核退出状态。失败或告警均阻断。服务端 serve 常驻。
3. 清单 schema 2 固定 version、host、repo_id 1349369744、app_id、installation_id、policy_digest、image_digest、fork_association、node、git、bootstrap、adapter、modules、roles 和 public_keys。工具与文件用原字节 SHA-256，Git 固定 /usr/bin/git。每个角色指定唯一 UID 和引导文件中声明的精确 permissions，宿主为专用非 root，guest 为独立客体内的监督身份并另核该角色 host。候选进程始终降权。只有整包及签名通过，才加载环境提供的 `provision(role, grant)`。由签发方复核挑战再授短期能力。部署标识取清单紧凑 JSON 的 SHA-256，变更时重新审核，禁止沿用旧账本或旧绿。
4. 各域使用不同 Ed25519 密钥。签名字节为域名、一个 LF 和 UTF-8 的 `JSON.stringify(record)`，保留字段顺序，签名用小写十六进制。引导使用 deployment 域。清单内 control、channel、witness 三把 PEM 公钥分别验证 control、delivery、checkpoint 域。审批私钥与 App 私钥均在独立签发端。程序不会生成部署信任根。

## 最少能力和调用顺序

`runtime.mjs` 的 capabilitiesFor 白名单按角色严格核键，详见 `contracts.d.ts`。所有角色的 `valid()` 同步核授权、身份和撤销，管理端的 `valid(token)` 另核独立批准、最新任务、未完成检查 ID、输入摘要和在途租约。不可用、超时或证据不全时拒绝。控制端、报送端、校验端的 reader 是仅限本仓的短期只读凭据。报送端独占不同的 Checks 写凭据。无内容写、合并、管理或发布权限。

| 角色和操作 | 提供的最少资源与返回 |
| --- | --- |
| `mirror sync` | 专用完整裸库 mirror 和 `source() → {tip,pulls:[{number,head,merge}]}`。在未发布副本中从固定仓库原子获取主线与两条 PR ref。全量 fsck、缺对象和引用核对通过后由监督端发布只读快照。禁止外部对象库、用户配置和未审 Git 配置 |
| `intake init`、`accept` | 私有 directory、witness、独立 webhook 密钥、read 和 capture。只持久化签名头。原文由受信投递端保管和补送 |
| `manager init`、`serve` | 私有 directory、witness、driver、短 socket、专用 group、authorizePeer 和 32 字节独立 managerKey。无驱动时永不就绪 |
| `controller init <主线 SHA>` | 私有 directory、witness、只读 mirror、reader、socket、managerKey、delivery、highWater、reporter 和 authority。仅在投递基线为 0 且完整 SHA 对齐时建账 |
| `controller drain`、`tick`、`status`、`schedule`、`audit <候选摘要>` | 依次补漏、照管在途任务或分配空槽、读脱敏摘要、独立全量定时、合入前逐代核验。独立时钟每 15 秒优先 tick，有在途任务时禁止做慢分页 |
| `guest supervise` | 受控输入 `input() → {input:{task_id,command_id},source}`、supervisor 的专用 uid、gid、monitor。候选进程无通道、密钥或租约 |
| `reporter init`、`report <任务 ID>` | 私有 directory、witness、reader、writer、只读 mirror 和 authority。控制端的 `reporter(taskId)` 只可调用此限参接口 |
| `verifier verify-push <P>` | reader、只读 mirror 和 authority。仅收拟发布提交的完整 SHA，无任意区间、代次或写入入口。尚未接入真实发布 |

每个 init 只执行一次。各方目录必须独占、0700、使用规范绝对路径，账本文件 0600。环境方需实现独立且单调的 `witness.head(name)` 和 `commit(name,previous,next,record)`，按旧摘要条件持久写入并核新摘要。按仓库、部署与角色隔离，不能由本地副本回填。应用写排他锁、临时文件、刷盘、原子替换再确认见证。残锁、回退、见证提交中断、审批签名或代次历史不全、活动槽与管理端不符时冻结。管理员先核清在途及销毁，再按可信记录恢复，禁止重建空账本。

### 接单、补漏与审批

- `read()` 给出 `{delivery,event,body,signature}`。投递端保真 UUID、事件头与原文字节，body 是标准 Base64。pull_request 和 push 先用至少 32 字节独立密钥对原文校验 HMAC-SHA256，签名以 `sha256=` 开头。核仓库、安装与事件后，`capture(envelope,digest,deployment)` 幂等保存原文并返回签名头 `{record,signature}`。record 为 `{sequence,deployment,delivery,event,digest}`，digest 绑定整个信封。按从 1 开始的连续序号落盘后才回 `{"accepted":true,"sequence":1}`。重复同 ID 须同签名同序号。
- `highWater()` 给出独立渠道的最新序号。`delivery(n,signal)` 在 5 秒内返回对应头、签名和 envelope。控制端只存签名头，先验投递再推进游标。每次最多 8 条，缺页按原序补送。存在缺口停派，不能把两次 push 合并。活动槽只在队头处理签名取消和撤销，独立授权端还须及时向管理端传达撤销。只对账到最新主线后才能签收。
- PR 核实时 B、H、M、源仓和分支、分页前后状态、改名前后路径和完整树差异。B 为 H 祖先，M 双亲依次 B、H 且与 H 同树，只报 H。迟到关闭或改目标要重读当前状态且仅能失效匹配代次。同 H 歧义或旧绿无法消除时冻结，要求新提交。fork 默认关闭，核实目标仓关联能力后才可启用，仍需逐提交审批。策略及测试变化也须审批。
- 每个主线 push 核真实 before 到 after=P 的完整区间。独立时钟每日 03:23 UTC 固定默认分支 SHA。普通手动入口核 ref 与完整 SHA，和定时一样两项全跑，分别按请求另名。非空 target_sha 诊断拒绝。控制正文示例如下，签名有效期最多 5 分钟，时间用 UTC 毫秒。

```json
{"schema":2,"deployment":"<清单摘要>","request_id":"<投递 UUID>","action":"manual","ref":"refs/heads/qqb_main","sha":"<完整 SHA>","target_sha":"","expires_at":"<到期时间>","subject":null}
```

approve 和 revoke 的 subject 为候选摘要，retry 和 cancel 指向当前任务 ID。补验只接受已报失败且已确认清理或未领租约的任务，新建代次并保留首败。

### 单槽和客体

- 受保护 Unix 绝对路径不超过 103 个 UTF-8 字节。管理端目录 0710、socket 0660，专用组只允许控制端连接。环境方用 `authorizePeer(client)` 核对对端真实身份。测试单 UID 使用 0700/0600。每连接一个请求，方向前缀 request 或 response 加 LF 和原始 body 做 HMAC-SHA256，外层 `{body,mac}`。请求首行含 LF 最多 16 MiB，后接声明的 batch，最多 256 MiB。响应最多 16 KiB 并关闭。每次 RPC 30 秒，克隆、启动和观测各限 25 秒，须先验证冷启动预算。
- status 核槽位，prepare 持久认领唯一租约再 clone。未分配才回 `{"state":"unavailable","allocated":false}`。每项每代新建一个离线 Darwin ARM64 客体。核母版、无网络设备、无共享或宿主服务、无代理、无剪贴板、无用户会话与凭据，以及前次哨兵、缓存、进程均不可见。驱动返回完整 Isolation 和不重用的 guest、layer、media 摘要。未证实隔离不能 ready。
- execute 只传固定 ID 和已验源树。文件按 mode、hash、size、path 排列，最多 5 万普通文件，净内容 240 MiB。按 `[tree,files,SHA256(batch)]` 核传输摘要，逐 blob 验证。客体监督器固定只读源码、独立 HOME/TMP 和 Go 缓存并降权，另验工具。monitor.arm 需独立证明只读挂载、隔离、无凭据和真实工具链。离线预备 BSD 工具、Bash、Go 1.27.4 及所需依赖。禁自动下载。
- 根目录执行 `bash scripts/install.test.sh`，八项各一次及结束标记一次。server 内执行 `go test ./internal/daemon/processtree/ -v -count=3 -timeout=5m`，每轮两用例均完成、验证后代消失和恰好 1000 次竞争。拒绝 999/1000/1001、漏轮、跳过、重复和伪标记。受保护探针独立观测，候选 stdout 和 stderr 均丢弃。驱动只在确认启动后回 running，poll 核实际等待、信号、时间和证据。
- 两项从入队或批准时各计 15 分钟，补验独立计时。区分等槽耗尽 QUEUE_EXPIRED、无可用者 NO_EXECUTOR 和 PREPARATION。执行租约 360 分钟，Go 包限 5 分钟。管理端独立每秒核撤销和心跳，断联 90 秒撤销，回收限 120 秒。重启只回收，不重派。幂等 destroy 先写撤销，再由 fenceAndDestroy 禁止迟到启动、停进程组、强停并注销客体、销毁写层和介质。逐项对照已移除清单并重读库存为空。失败或超限封停并告警。保留首因、实际退出或信号与清理结果。未启动和启动未知均不补退出码。

### 独立报送和验收

`authority({purpose,target,nonce})` 返回签名的 Checkpoint，目的为 report、audit 或 release，分别绑定任务 ID、候选摘要或 P。环境方从独立投递、批准和撤销、管理端实测及报送记录产生，不能从待验报告、本地可改账本或调用者声明推断。每次挑战有效期最多 30 秒。记录真实区间、连续游标、完整任务历史，另从最新授权记录给出两项 latest。新代一经批准立即列入，尚未报送的检查 ID 留空。操作前后核版本头、完整性、授权、序号、游标、两项任务、代次、检查 ID、执行状态和各证据摘要。

报送前复算范围和逐代验历史，先持久化创建意图，登记未完成检查并读回，再派工。创建应答不明仅对账，禁止盲目再建。按相同 ID 重送不可变结论，报送端与控制端分别读回。PR 两项名为 mac-pr-install-v1、mac-pr-processtree-v1，主线为 mac-push-install-v1、mac-push-processtree-v1。通过须真实执行和清理确认。仅完整差异证明免测才可 skipped。无执行器或排队耗尽为 action_required，取消为 cancelled，超时为 timed_out，其余失败为 failure。无法报送保留缺失或未完成。只读校验逐页核全部来源、关联、状态与完整摘要，满 1000 条、缺页或歧义即阻断。

## 后续阶段与回退

1. 阶段 A 只保留草稿。B 需在同步后的迁移 PR 上独立实测两项、验证失败与隔离、保留真实检查 ID 和销毁回执。C 由管理员保留原规则 24712889 的 strict、讨论和原有两项来源 15368，叠加两条 PR 检查并绑定真实 App ID。逐项观察缺报确实阻断、正确结果解除，核无新增绕过。任一条件不足均保留旧作业。
2. 父任务核实后才允许 D。在同一 PR 移除安装矩阵的 Mac 一格、进程 job 及 backend 对它的依赖和映射。保留 Ubuntu、Windows 两种 PowerShell、fail-fast 关闭、两处 installer、macos-runtime 和其他专项。更新接线测试并为标签 verify 单独配置 contents、actions、checks 只读，发布前和标签校验均追加独立 push 核验。迁移新 H 重验四项，合入 P 另验两项和原两条工作流。
3. 迁移 P 验毕后由 #41 负责人另行同步。保留其诊断输入、非空 target_sha 排除、文档路径、依赖安装、脚本全测和新增发布构建。三方合并选测断言，不能整文件覆盖。旧 H 的评审、失败或成功均不迁移。同步后重新计算差异并按新 H、P 分别验收。
4. C 前停止并行接入即可。C 后未合入时先验证旧门禁完整，再由管理员按快照撤增量。D 后先冻结合入与发布，保持四项保护，恢复独立服务，走受保护回退 PR 恢复旧矩阵、进程作业、依赖和发布判断。PR 和实际 push 复验通过后，管理员再撤增量。容量不足或无法回退时维持冻结。
