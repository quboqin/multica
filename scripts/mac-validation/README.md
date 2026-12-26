# 独立 Mac 验证 · 阶段 A

MAGI-118二次交付以 [ADOPTION.md](./ADOPTION.md) 为当前协议；受保护模块现为20项（新增adoption.mjs），7个原生程序不变。以下保留原native/VM与发布接线背景，旧窗口、旧部署批准及旧多轮安排不能复用。

MAGI-118 当前候选、现场入口及一轮实测的模型限制见 [HANDOFF.md](./HANDOFF.md)。本轮没有新的现场准入或真实 Mac/App 回执；下述旧窗口与历史回报不可复用。

本目录提供离线测试、受信程序和环境接口。两项验证尚未实际接管门禁。阶段 B 切换候选及四项保护的准入顺序见 [CUTOVER.md](CUTOVER.md)，该本地候选不授权推送、改变规则或启用。没有独立审批、投递、授权记录、管理驱动或干净客体时停在离线测试。

原生固定任务的本地增量、证据类型、管理员暂存/撤销命令及现场停止条件见 [NATIVE.md](NATIVE.md)。它不以 VM 字段代签原生证据，未经现场核验仍不接单。

## 离线复现和证据边界

仅在一次性非特权沙箱内从仓库根目录运行以下命令。禁网、禁宿主挂载与代理，不注入凭据，独立 UID，结束后销毁并核残留。不要在日常账户或部署目录运行候选及其测试。前四条只需 Node 22 和本地 Git。最后一条是仓库全量脚本回归，另需 Bash、锁定的 pnpm、匹配的 Node 和离线依赖。

```sh
node scripts/mac-validation.mjs policy
node --test scripts/mac-validation/*.test.mjs
node --test scripts/mac-validation/deadlines.integration.mjs
node --test scripts/ci-scope.test.mjs scripts/check-release-ci.test.mjs
pnpm test:scripts
```

### 复现含 Git 的离线测试

1. 由候选之外的监督程序核对获准宿主、完整 H、只读源清单和已审本地镜像 ID。用本地 Unix 端点和空客户端配置，禁拉取、构建和安装。仅选已带 Node 及 Git 的 Linux ARM64 镜像。此次在隔离内由 `node -v` 和 `git --version` 实测 v22.19.0、2.49.1。此版本组合只用于离线测试，受控 Mac 运行时另有版本要求。
2. 在传入任何源码前创建空的一次性实例，保存创建返回的完整 ID，立即注册异常退出清理。参考已核参数如下。监督端逐项检查该 ID 对应的网络、UID、只读根、权限、零共享挂载、零 bind 和环境变量白名单。镜像自带卷、密钥、代理配置、外部套接字或可见宿主信息均须停止。不要执行来自 PR 的宿主脚本。

```text
--pull never --network none --user 61298:61298 --cap-drop ALL
--security-opt no-new-privileges --pids-limit 96 --memory 1200m --cpus=2
--read-only --workdir /tmp --ipc private --no-healthcheck --log-driver none
--tmpfs /tmp:rw,noexec,nosuid,nodev,size=320m,mode=1777
--tmpfs /app:ro,noexec,nosuid,nodev --tmpfs /root:ro,noexec,nosuid,nodev
--tmpfs /home:ro,noexec,nosuid,nodev --tmpfs /usr/local/lib/node_modules:ro,noexec,nosuid,nodev
-i --entrypoint /bin/sh
```

3. 先在空实例内确认 UID、NoNewPrivs、有效能力全零、仅回环可用、无路由、无凭据和代理、上轮哨兵不可见及上述工具版本。经 stdin 单向传入 H 的普通文件 tar，解包至空的私有 tmpfs 目录。范围为 `scripts/mac-validation/`、`scripts/mac-validation*.mjs`、`scripts/ci-scope*.mjs`、`scripts/check-release-ci*.mjs`、`scripts/install.test.sh`、`.github/ci-paths.json`、`.github/actions/frontend-quality/action.yml`、`.github/workflows/{ci,mobile-verify}.yml`、`server/{internal,pkg,cmd}`、`.env.example`、`.multica/environments.toml`。排除 .git、个人配置和未跟踪文件。仅在实例内设 `HOME=/tmp`，从解包根运行上面的 `node --test` 命令，保留各自退出状态及汇总。Git 适配测试自建无害对象、裸库及缺对象对照，无需远端或复制现有对象库。不得在这里执行两项 Mac 命令。
4. 测试失败、超时或中断也只移除本次完整 ID，核对移除返回同一 ID，再按该 ID 查询须明确返回对象不存在。通信失败、截断或只有退出码不能证明已销毁。每次单独记 UTC、完整 ID 的 SHA-256 前 16 位、用例组、隔离检查、移除和缺席读回。核对不清时停止复用，禁止枚举其他实例或以重跑替证。

有独立 Git 对象库的沙箱还可运行 `node scripts/mac-validation.mjs diff <B> <H>`。输出仅用于离线核对。公开入口只提供 policy 和 diff，无法接单、引导受信副本、派工或签收。

| 用例 | 实际可核 | 模拟边界 |
| --- | --- | --- |
| `interrupt.test.mjs` | 经 control 重开、Unix 连接及子进程 SIGKILL 核授权、首因、原 ID、双项停写、残锁及原清理时限 | 退役确认、VM、独立记录和 HTTP 用替身。仅在沙箱内中断清理进程和模拟 POST 已提交的报送进程 |
| `resumption.test.mjs` | 旧报告与补验、封停与待决取消、串接来宾通道与受控驱动、撤销落盘前 SIGKILL、清理时序、跨投递读回 | 假时钟控制边界，使用真实 Unix 套接字和独立文件。来宾、强停、探针、审批和 App 均为替身 |
| `boundaries.test.mjs` | 首次扫描前后重开、末次等待期间独立落盘、失败补证、控制意图与入渠之间中断、跨批读回。可用 `node --test scripts/mac-validation/boundaries.test.mjs` 单跑 | 时钟可控。实际重开文件和套接字。采集方在另一轮事件循环写入，控制意图写入内存后注入异常。独立止动、补证归档、库存与 App 由替身提供 |
| `interleaving.test.mjs` | 截止端首次止动时见证故障、正常重开和截止端子进程 SIGKILL、末次旧快照跨线、创建意图刷盘及批准表两次读取间来件。可用 `node --test scripts/mac-validation/interleaving.test.mjs` 单跑 | 文件、见证提交、套接字及阻塞事件循环的等待真实。UTC 时序受控。强停回调写标记，来宾、批准、库存和 App 均为替身 |
| `gate-save.test.mjs` | 关门及首次登记的普通保存前读头失败、原件重投及同毫秒新授权。可用 `node --test scripts/mac-validation/gate-save.test.mjs` 单跑 | 在原失败报告上用 begin 设置待核占用。单写者，文件、见证、重开和子进程关门真实。故障、渠道、时钟、派工和 Checks 用替身 |
| `succession.test.mjs` | `node --test scripts/mac-validation/succession.test.mjs` 验保存故障、旧回调、原检查对账、独立止损。门、授权、渠道、控制账及各自文件见证实际重开，子进程实测锁争用和遗留锁，Unix 连接实测退役后零发送 | 同 UID，退役裁决、时钟、原件保管、Checks、管理驱动及两路库存为替身。跨账对账在同一进程演练，不证明现场身份、断电或物理销毁 |
| `ordering.test.mjs` | 续期提交后读头失败、控制账本保存期间补验、生产端自退出起计时。可用 `node --test scripts/mac-validation/ordering.test.mjs` 单跑 | 独立子进程重开或中断，文件、见证、套接字和空子进程等待真实。UTC、停机、采集、审批和 App 数据受控 |
| `deadlines.integration.mjs` | 另起沙箱预留至少 150 秒。五套单槽账本并行，清理延迟 0.7、33、121 秒，另核退出 7 和退出 0 后库存异常，30 秒通信超时断开至撤销后 121 秒再补读，核新挑战和单次启动 | 连接、时钟、刷盘和签名真实，退出、资源、销毁、远端 ID 用替身。长测独立于通配符套件 |
| `handoff.test.mjs` | 经实际 control 入口重开文件账本、见证 CAS、缺页恢复、撤销、定时、报送冲突和签名交叉校验 | 投递、批准、管理和报送分源构造，时钟、驱动、对端 UID 和 HTTP 为替身，未证明跨身份独立性 |
| `adapters.test.mjs`、`service.test.mjs` | 无害 Git 对象、完整裸库和缺对象拒绝、文件展开、锁与刷盘、带认证的 Unix 客户端和服务端、断帧、重放、进程重开时的状态恢复 | 同 UID 套接字，内存见证方，模拟驱动及其时间、关机和清理清单。没有跨身份、跨客体或断电实测 |
| `intake.test.mjs`、`recovery.test.mjs` | 短期随机密钥验签、变更程序或身份拒绝、补漏与回退、倒序失效、同头冻结、排队及逐轮反例 | 签发方、GitHub、时钟与受保护探针用合成数据。部署审批只在内存中测试签名与内容验证 |
| `controller.test.mjs`、`checks.test.mjs` | 任务、租约、撤销、失败保留、分代报送、分页读回及只读判断 | `fixture.mjs` 拦截 HTTP，独立记录由测试构造。没有真实派工、外部写入或真实 App ID 的证明 |

## 候选外引导

以下是环境接入契约，获准后由各角色的受控监督进程分别调用。环境需先独立评审、安装和固定只读副本。严禁将工作树作为运行目录，禁止日常账户用环境变量开启真实模式。

1. 将 `scripts/mac-validation-bootstrap.mjs` 独立核验后固定为 `/Library/MulticaMac/bootstrap.mjs`。同目录包含受控的 ARM64 Node 22.22.3 可执行文件 `node`、独立部署方公钥 `authority.pem`、环境方的单文件 `provider.mjs` 和 `bundle/`。后者只含 checks、controller、evidence、guest、intake、journal、manager、objects、policy、provider、runtime、service、store、trust 共 14 个 .mjs 文件。树及祖先由 root 拥有，拒绝软链和组或其他用户可写。环境方还须排除可写 ACL、动态依赖与预加载。适配文件只依赖内置模块，覆盖驱动和观察器的接入代码。外部二进制由镜像或监督进程另行固定并实测。
2. 监督进程只传 PATH、LANG、TZ，固定工具与工作目录，按角色使用独立身份。调用 `/Library/MulticaMac/node /Library/MulticaMac/bootstrap.mjs <角色> <操作> [参数]`。读取 stdout 第一行 `{role,nonce,actual,operation:{action,args}}`，独立签发方核对进程身份、部署清单和撤销记录，向子进程 FD 3 写入一次 `{record,signature}` 后关闭。record 为 `{role,nonce,active,valid_until,manifest}`，挑战 32 随机字节，最长 60 秒。`controller resume` 还必须在同一签名 record 中提供 `invocation:{action:"resume",ownerId,taskId,checkId,candidateKey}`，签发方在持有端独立核本次 supervisor owner、原任务、原检查及候选，不信任命令请求自报的归属。引导核任务、检查与命令参数相同，给本次回包绑定授权的 deployment、nonce 及 invocation；其他操作不接受 invocation。最终读 stdout 的 JSON 结果并核退出状态。失败或告警均阻断。服务端 serve 常驻。
3. 清单 schema 2 固定 version、host、repo_id 1349369744、app_id、installation_id、policy_digest、image_digest、fork_association、node、git、bootstrap、adapter、modules、roles 和 public_keys。工具与文件用原字节 SHA-256，Git 固定 /usr/bin/git。每个角色指定唯一 UID 和引导文件中声明的精确 permissions，宿主为专用非 root，guest 为独立客体内的监督身份并另核该角色 host。候选进程始终降权。只有整包及签名通过，才由包内 `provider.mjs` 的 `provision(role, grant, connect)` 调用环境根目录 `provider.mjs` 导出的 `connect(role, grant)`。后者须在候选外复核实际进程及挑战，返回 role、uid、deployment、valid 和下表对应角色的端点。只向运行模块投递白名单能力。部署标识取清单紧凑 JSON 的 SHA-256，变更时重新审核，禁止沿用旧账本或旧绿。
4. 各域使用不同 Ed25519 密钥。签名字节为域名、一个 LF 和 UTF-8 的 `JSON.stringify(record)`，保留字段顺序，签名用小写十六进制。引导使用 deployment 域。清单内 control、channel、witness 三把 PEM 公钥分别验证 control、delivery、checkpoint 域。审批私钥与 App 私钥均在独立签发端。程序不会生成部署信任根。

## 最少能力和调用顺序

`runtime.mjs` 的 capabilitiesFor 白名单按角色严格核键，详见 `contracts.d.ts`。所有角色的 `valid()` 同步核授权、身份和撤销，管理端的 `valid(token)` 另核独立批准、最新任务、未完成检查 ID、输入摘要和在途租约。不可用、超时或证据不全时拒绝。控制端、报送端、校验端的 reader 是仅限本仓的短期只读凭据。报送端独占不同的 Checks 写凭据。无内容写、合并、管理或发布权限。

| 角色和操作 | 提供的最少资源与返回 |
| --- | --- |
| `mirror sync` | 专用完整裸库 mirror 和 `source() → {tip,pulls:[{number,head,merge}]}`。在未发布副本中从固定仓库原子获取主线与两条 PR ref。全量 fsck、缺对象和引用核对通过后由监督端发布只读快照。禁止外部对象库、用户配置和未审 Git 配置 |
| `intake init`、`accept` | 私有 directory、witness、独立 webhook 密钥、read、capture 和 header。只持久化签名头。原文由受信投递端保管和补送 |
| `manager init`、`serve` | 私有 directory、witness、driver、短 socket、专用 group、peerCredentials、deadlines、inventoryReader、withdrawals 和 32 字节独立 managerKey。无驱动时永不就绪 |
| `controller init <主线 SHA>` | 私有 directory、witness、只读 mirror、reader、socket、managerKey、delivery、highWater、settle、gate、reporter 和 authority。仅在投递基线为 0 且完整 SHA 对齐时建账 |
| `controller drain`、`tick`、`status`、`schedule`、`audit <候选摘要>` | 依次补漏、照管在途任务或分配空槽、读脱敏摘要、独立全量定时、合入前逐代核验。独立时钟每 15 秒优先 tick，有在途任务时禁止做慢分页 |
| `guest supervise` | 受控输入 `input() → {input:{task_id,command_id},source}`、supervisor 的测试 uid、gid、受保护 token、journal、probe。候选进程无通道、密钥或租约 |
| `reporter init`、`report <任务 ID>` | 私有 directory、witness、reader、writer、只读 mirror、gate 和 authority。控制端的 `reporter(taskId)` 只可调用此限参接口 |
| `verifier verify-push <P>` | reader、只读 mirror 和 authority。仅收拟发布提交的完整 SHA，无任意区间、代次或写入入口。尚未接入真实发布 |

控制账本 schema 4、管理槽 schema 3。管理 RPC 仍为 schema 1，租约含 candidate_key，终态要求下文的新字段。旧清单、旧槽、旧控制账本不兼容。阶段 A 未部署，禁止用历史映射直接签批。接入前核清存量租约与销毁证据，经独立审批在新部署分区建立基线，保留旧证据。每个 init 只执行一次。各方目录必须独占、0700、使用规范绝对路径，账本文件 0600。环境方需实现独立且单调的 `witness.head(name)` 和 `commit(name,previous,next,record)`，按旧摘要条件持久写入并核新摘要。按仓库、部署与角色隔离，不能由本地副本回填。应用写排他锁、临时文件、刷盘、原子替换再确认见证。残锁、回退、见证提交中断、审批签名或代次历史不全、活动槽与管理端不符时冻结。管理员先核清在途及销毁，再按可信记录恢复，禁止重建空账本。

普通 `save()` 从核前驱起到核完新头期间，`current()` 均为 false。即使只有前置读头失败一次，也须停用该实例，关闭后按原文件和见证重开。双方不符则保全两侧并停写。关门或首次登记失败时，禁止沿用内存占用或首判确认补验。恢复后仍有占用时重投原件，按原 ID 核清，提前补验仍为 REPORT_PENDING。截止端的 `saveFence(stop)` 仍先保留首停或待核标记并执行强停，不等待见证恢复。

残锁恢复需要独立监督端以 `witness.retired(name,{id,pid},head)` 核已登记的进程实例 UUID、PID、见证头和实际退出。程序还会核文件摘要、互斥恢复锁并保留原锁，超时、PID 缺失、见证不明或客户端自述均不能解锁。缺此接口时拒绝残锁恢复。

### 保存失败后的停用与接续

1. intake、controller、reporter、manager 每次接续各自新建 `writerSession(deployment, alert)`。各自的 `watch(role, witness)` 返回本角色、部署及 ordinary 绑定。provision 与 run 拒绝裸见证、错角色、错部署及退役会话，按原顶层白名单投递。provision 绑定普通入口、valid、签发、确认和门调用，reporter 只收到 candidate、status、freeze。controller 不收到 maintenance、原件、私钥、其他端目录或整套端口。实际跨身份鉴权与旧连接撤销仍由外置 connect 及监督方提供。
2. 普通保存失败立即拒绝旧会话和迟到成功答复。alert 只收 BUSINESS_PAUSED、仓库、部署、角色、账名、写者 UUID 摘要和阶段。predecessor 与 local 尚未提交见证，commit_unknown 不知提交结果，readback 已返回提交但未核回。告警同步抛错或异步拒绝均不能恢复写者或中止止损。先停入口再 close，在途未完报 IN_FLIGHT 并保留锁。等本地调用结束及外部在途核清后才能再次 close，旧会话不能复活。
3. manager 的 watch 另提供 maintenance，原槽账通过它持续核见证和清理，普通入口与驱动仍用 ordinary。只有 manager 投影可使用该通道。openManager 将它持有的唯一槽位 watchdog 包为 CLEANUP 告警，原 listen 定时器直接调用，失败关闭服务。run 退出前等待已进行的清理并再次止损，再关原账。截止端独立持有原截止账，调用 `deadlineOwner(db, now, stop, session)`，其 sweep 自动包为 STOP 告警且不受 ordinary 退役限制。provision 要求 manager 使用已接此告警的 deadlines。独立监督必须在管理服务之外持续调度 sweep，包括服务退出或重启期间。首次强停失败保留原首因、时间和待核标记。两路库存、截止或见证缺证均不确认清理、不放槽。此处不安装外部监督进程。
4. 已有非成功报告、空槽且仅待核一个任务的提前补验时，受审监督端按角色协调接续。每个原账持有端仅在自己的 UID 和 0700 原目录中执行以下工厂，各自核原见证和锁。book 只有该端原 directory、witness。工厂只提供 open(dependencies, ownerId)。成功后返回与实际开账会话绑定的 ownerId、guard、close、version、seal 和本角色接口，不能交给 controller。工厂没有全局 close 或 guard。监督端只保存本次实际取得且 ownerId 相符的句柄，失败装配不能关闭复用持有端的旧账。关闭后重新装配需要新工厂，原锁与独立退役规则不变。approvals 端独立核 applied 控制决定，channel 端独占 archive 与 seal。环境负责映射经过认证的同步端点，不以共享目录或 UID 接通。

```js
// 分别在 gate、approvals、channel 的原持有端装配，不在控制端聚合目录。
const owner = deliveryOwner(name, { config, keys, now, book, alert,
  applied, archive, seal }); // 仅向对应持有端传所需依赖

// 监督端只持有端点。archive.pending 由原件保管方提供有序争议清单。
const handoff = reopenDelivery({ config, keys, now, archive,
  owners, supervision, alert, applied });
sources.channel = handoff.signer.channel;
sources.approvals = handoff.signer.approvals;
sources.reports.status = handoff.signer.status;
// connect 分别给已认证角色投影，controllerWitness 属于控制端本次会话。
const controllerPorts = handoff.controller(controllerWitness);
const reporterPorts = handoff.reporter;
const intakePorts = handoff.intake;
const withdrawals = handoff.withdrawals;
// 只有受保护监督端持有 handoff，不把它或以下 services 交给控制端。
const result = await handoff.resume({
  taskId, checkId, services: supervisorReadServices,
  invoke: () => callAuthenticatedController("resume", [taskId, String(checkId)]),
});
```

supervision 的 freeze(role, ownerId)、activate(role, ownerId)、abort(role, ownerId) 对 gate、approvals、channel、controller、reporter、intake 逐端明确返回 true。ownerId 是本次受保护监督会话的不可变摘要，用于核对回执与本次变更归属，本身不授予身份或启停权限。持有端按经过认证的调用者和该 ID 核回所有权，不能撤回其他接续。freeze 先核旧身份停用、排队连接及外部在途。只有监督端持有最终启停，control 的 recovery 投影仅有 guard、matches、verify、begin、ended，匹配本次原任务与原检查，provision 会再次收窄。

handoff.resume 在监督端先取得本次接续所有权，调用原受保护 controller 入口。然后从 applied 独立核回见证一致的整个控制状态，验证原件、首判、两端结算和关门，另用监督端自己的只读 Git/Checks 与独立签发端读取原检查并核新挑战。控制端声称成功或回传 JSON 不能代替证明。核证开始时固定 gate、approvals、channel 三账的见证头。独立核证完成后，协调方逐一调用实际持有端的 seal(expectedHead)。持有端串行拒绝在办业务写，先禁止新的业务写，再核同一见证头，返回只属于该次取得的解除函数。控制端、渠道端和授权端均不能绕过此状态，读取、撤销查询及独立止损保持。核原检查的整个过程、每一端启用之前和整组返回之前，都复核同一见证版本、原件清单、控制状态及已关门结果，intake 最后启用。在整组确认前，门的 begin、complete、freeze、registerRetry，授权的 record、settle 和渠道 capture 均在修改内存或账本之前报 HANDOFF_SEALED。最终版本读取间隙的普通写也被拒绝。三账保持禁止业务写直到六端回执齐备、最后核证通过并固定整组提交决定，然后按逆序恢复业务写，最后缓存和返回成功。若失败则清除成功缓存，保持停止或按本次所有权撤回。即使门内容恢复相同，核证前的版本变化也结束本次。证据不足不启用，确定 Check 冲突继续持久冻结候选。

已完成的同任务同检查重试只读回本次结果，零新增核证或启停。控制入口在已生效后也只读回结果。在办重复调用稳定拒绝 IN_FLIGHT，不取得回滚权。真实部分启用失败由所属监督调用按同一 ownerId 撤回本次已确认冻结的端点，原账、原代和首因保全。明确拒绝冻结时不撤回未取得的端点，也不关闭其他装配的句柄。明确控制拒绝、凭证到期或权限失效立即结束本次，零启用，不能用监督方的新挑战覆盖拒绝。只有受保护传输适配确认回包结果未知时才抛包内 TransportUnknown，允许继续独立对账。普通 Error 或错误消息字符串均不代表投递未知。若未知回包后的独立读回已确定原检查冲突，返回 REPORT_CONFLICT，并通过 Error.cause 保留原 TransportUnknown，门持续冻结且零启用。暂时缺证仍保留原未知回包结果，不作为确定冲突。未知冻结也只按本次 ownerId 核回，不能撤回其他所有者。状态与结果缓存属于本次监督会话，进程重启仍须由独立持有端核旧身份、在途和原记录，不能用内存状态替代跨进程退役证明。

确定冲突由本次监督端的原任务、原检查独立读回分支标识，Error.readback 为冻结的 `{taskId,checkId}`。整账 validate 失败单独报 LEDGER_INVALID，cause 保留账本原异常，若先前回包未知则 transport 保留原 TransportUnknown。其他条目即使报同名 REPORT_CONFLICT，也不能生成目标 readback 或触发目标已核冲突判定。两种结果均终止本次、无成功缓存。确定目标冲突及账本异常的 Error.rollback 分别记录本次 ownerId、逆序句柄关闭 handles 和逐端撤回 withdrawals。关闭回执为 closed 或 unknown，监督会话仍在办时保留其余锁并记 retained，待在办核清后才能关闭。撤回明确 true 为 confirmed，明确 false 为 refused，抛错或其他返回为 unknown，异常保留在对应 cause。继续尝试本次其余句柄和全部已冻结端，撤回异常不覆盖主结果和原传输原因。unknown 不表示远端已撤回，close 回执也不代替远端核销。现场传输须分别保留并认证这些结果及所有权，仅输出脱敏摘要，不能靠错误名称重建检查证据。

签名通过后才比较本次挑战的 nonce、purpose、target 和 deployment。绑定失配报 CHECKPOINT_BINDING，只由模块建立来源标记。签发端抛出的同名错误和重放标记会先剥离，不能冒充本次凭证的比较结果。凭证到期仍按 CHECKPOINT 或 CHECKPOINT_EXPIRED 处理，签发暂缺仍按暂时缺证处理，均不因新增分类生成永久目标冲突。

控制端明确审计拒绝单列 source=controller。audit 和 readback.status=matched 只表示控制端判读，原拒绝保留在 rejection，审计理由保留在 cause。它始终阻断，不进入监督端成功确认，不补作监督 GET。受保护适配需认证当前控制端、同一 deployment、ownerId 和本次任务检查回复后，才能构造 ControllerAuditRefusal({deployment,ownerId,taskId,checkId,candidateKey,cause})。构造器不认证身份，监督方另外核本次 deployment、ownerId 和任务检查。普通 Error 的同名文本和附带字段、其他所有者的标记不能取得该来源，撤回拒绝或未知也不能覆盖主拒绝。

开门接续在原检查字段匹配后核 report 凭证，若确定审计失败，保留 AUDIT_INVALID、原 cause、控制端 matched 及 stage=report。候选仍登记阻断，门冻结单列 confirmed 或 unknown，监督端不把它改成无原因的目标冲突，也不把控制端 matched 当作监督读证。readClosed 的对应阶段为 audit。到期、签发暂缺和无本次来源标记的同名错误仍按原暂缺逻辑处理，真实字段不符另由监督端核原 ID。

包内控制端拒绝须同时匹配本次 invoke 的私有异步调用身份、本次 resumeControl 创建的读回服务、原任务及检查。来源在实际字段比较后的审计分支生成，只由本次控制端出口确认归属。旧调用的同目标错误、其他读者的错误和经内部回调转抛的旧错误均不能取得当前 controller 来源。该身份仅限本进程活调用，不序列化或暴露成 RPC 能力。跨进程 ControllerAuditRefusal 仍要求外置适配认证当前回复及本次 ownerId，其标记与包内来源分开核验。所有撤回始终归本次 ownerId，监督端字段证据继续由独立服务取得。

本次 reader 已确认的控制端审计拒绝，在保存候选阻断之前固定调用归属。控制账保存或见证回读失败不会覆盖该拒绝，registration.status 分别为 confirmed 或 unknown，unknown 的 cause 保存本次登记失败原因。原审计 cause、字段 matched、门 freeze 及本次 rollback 各自保留，登记未知须沿原分区核清，不能据已写入字节推断确认。

监督端 readClosed 的审计结论也核实际 reader。本次字段比较匹配后，审计依赖转抛其他读者的已有错误，报 AUDIT_UNVERIFIED，readback.status=matched 仅表示本次字段结果，audit.status=unconfirmed，cause 保留转交错误供诊断，不作为本次独立审计结论。先前传输未知另留 transport，停止并记录本次撤回，无冻结或启用。

跨进程 ControllerAuditRefusal 增加 stage，省略时只保留既有 audit 语义。stage=report 必须带 freeze.status 的 confirmed 或 unknown，audit 阶段不能附门冻结。可携带 registration 的 confirmed/unknown 及对应原因。构造器校验阶段和适用状态，外置适配认证当前回复后保真投影，本次 ownerId 校验继续生效，监督端不补读控制端已判读的字段。

普通 tick 只接受当前 reconcile 服务产生并绑定原任务、检查、候选的审计拒绝。当轮登记 job.conflict、保存后保留 REPORT_CONFLICT 告警，另列 audit_code=AUDIT_INVALID、stage=report 及受限 reason 代码，随即停止本轮后续候选处理。reason 仅输出内部允许的错误代码，不外发原堆栈或任意异常文本。既有冲突告警和门冻结仍有效。

独立控制进程也按自身 reader、原任务检查候选保留已取得的审计拒绝，先标 source=controller 和 stage，再尝试登记。保存失败返回原审计 cause、matched、freeze 和 registration=unknown，不要求监督端的包内异步上下文。该上下文仍是监督方认可包内当前调用的额外条件。跨进程回包须经受保护适配认证本次请求及所有者后映射为 ControllerAuditRefusal，不能凭公开错误字段认证来源。

部署命令核完整包和签名授权后，通过受保护适配入口 `controllerReply(grant.invocation, invoke)` 调用实际控制入口。仅 `resumeControl` 本次 reader 的私有调用记录且 deployment、任务、检查、候选相符，才输出受限拒绝 JSON：`schema=1,status=rejected,code=AUDIT_INVALID,source=controller,stage,deployment,nonce,ownerId,taskId,checkId,candidateKey,reason,readback:{status:"matched"},registration:{status}`，报送阶段另含 `freeze:{status}`。reason 只取内部允许原因码，其余统一 `AUDIT_INVALID`；无堆栈、任意异常文本或凭据。冻结和登记分别保留 confirmed/unknown；audit 阶段不附门冻结。公开字段或旧错误不能取得本次私有记录。

`commandResult(invoke,output,diagnostic)` 是适配和 CLI 共用的最终出口，拒绝 JSON 输出 stdout 后返回退出码 1。其他引导错误只报 `BOOT_DENIED` 和非零退出。外置适配先认证实际回复进程、当前连接及授权，核唯一最终 JSON 与退出码，再以 `controllerRefusal(reply,expected)` 核同一 deployment、nonce、ownerId、任务、检查、候选、阶段和状态，构造包内拒绝。双方 nonce 均须独立满足非零、小写 64 位十六进制格式；缺失或格式错误不能靠相等通过。freeze（仅 report 阶段）和 registration 仅接受一个自有数据字段 status，值为 confirmed 或 unknown；额外 cause、诊断或其他字段均拒绝，再重建状态对象，不接收跨进程诊断内容。expected 来自原任务和本次受认证授权，不从 reply 反填；该函数不执行身份认证。监督端 handoff.resume 保留主拒绝、冻结、登记，按本次 ownerId 另记全部逐端撤回，refused/unknown 不能覆盖主拒绝。回包不是监督端独立读证或启用授权，也不代替逐端撤回回执。原任务、检查和候选的字段缺证或绑定不符继续停止。签名 invocation 在取控制账锁前，通过 recovery.begin 的第四参数核部署、owner、原任务、原检查及候选。首次准入从独立见证 applied 读取并校验完整控制状态、原目标、报告与清理记录，再保留本 owner 的目标绑定和在办占位，返回仅给首次获准调用的 `{permit}`；实际控制端仍须取原排他锁、核原账、再次比较候选，才能消费、对账或保存。已有同目标在办返回字符串 IN_FLIGHT，不争抢原锁；已生效返回 false，只读回原结果。错目标或首次见证不可用一律拒绝，不能从锁存在推断绑定。三参包内首次准入也返回独占 permit；外置同步端点须按当前认证请求保留第四参数及 `{permit}`/false/IN_FLIGHT 三态，不能按异常名称重建来源。占位仅协调本 owner 的原调用，不代替原件、Check、审计和版本的独立核证。

业务完成而释放仍待证时，实际恢复入口只为本次已准入调用的真实释放错误登记私有来源。`controllerReply` 输出 `schema=1,status=release_pending,code=RELEASE_PENDING,source=controller`、六项调用绑定、`business:{status:"completed"}` 与 `release:{status:"unknown",writer}`；共用命令出口 stdout 输出唯一 JSON，退出 1，不包含异常文本、路径或 permit。受保护传输先认证原进程/连接及当前调用，核最终帧和退出码，再用 `controllerReleasePending(reply,expected)` 校验规定数据字段、状态和绑定，返回包内待证结果给 handoff.resume。此结果只表达本次业务已完成，不能代替释放证明或独立核证。裸 JSON、公开异常附带字段、错绑定、真实业务拒绝或普通 BOOT_DENIED 都不能升级为该结果。监督端等原 permit 通道的同一 writer 释放确认后，才独立核原检查一次；补证前不读证、不启用、不撤回。

实际 resumeControl 从本次认证端点获得在办结果后，将它登记为当前调用的私有来源。controllerReply 仅将该来源投影为最终 `schema=1,status=in_flight,code=IN_FLIGHT,source=controller,deployment,nonce,ownerId,taskId,checkId,candidateKey`，共用命令出口输出 JSON 并退出 1。普通 Error(IN_FLIGHT) 及公开附带字段仍只报 BOOT_DENIED。调用方先认证实际进程/连接和本次授权，再核最终帧六项绑定；在办不是完成或读证，不应再次派工、撤回或关闭原调用。审计拒绝回包的独立语义保持。

投递未知由监督端独立对账持有该在办状态，迟到控制调用不得并行重做。监督 confirm 从本次见证选出的原目标返回候选绑定；整组最终版本核证及六端回执完成后，该绑定与已生效结果一同提交。因此未调用控制端 verify 的独立成功路径，在正常追加后继代后也能读回原结果。绑定仅属本 owner/会话，重启或换 owner 仍须重新核原账、原件及写者归属。

监督端收到在办回复时，受保护传输先认证实际进程、连接及本次授权，再用 `controllerInFlight(reply,expected)` 校验唯一最终帧的六项绑定、格式及字段，得到包内等待结果。裸 JSON、错绑定或普通失败不会变成等待/成功凭据。包内 `controllerReply` 的本次结果保留私有来源；跨进程序列化后必须重新经过受认证接收端校验，不能按退出 1 或异常名称推断在办。

首次准入同时建立本 owner、原任务和原检查唯一控制调用的终局等待。每次受认证连接须取得独立 `handoff.controller(witness)` 投影，首次 begin 仅向胜出调用签出随机一次性 `{permit}`；同 owner/目标的重投只获得在办或缓存分类。`resumeControl` 将 permit 保存在本次调用栈，不输出命令回包；`recovery.ended(config,taskId,checkId,permit,terminal)` 同时核原连接和 permit，换连接即使持有该 permit 也拒绝。普通入口退役后，仅该原连接的原调用保留终局权；错目标、错误 permit 和已结案的重复终局均拒绝，不能启停或关闭任一端。

普通失败命令的认证适配另用 `controllerCommandFailure({exit,stdout,stderr},expected)`：先认证实际进程、连接和当前签名调用，确认退出 1、stdout 无结果且 stderr 唯一 BOOT_DENIED，再构造包内命令失败。监督端仅在原准入的六项绑定（包括原 nonce）与此认证结果一致时，按本次已认证拒绝终局处理，另存 commandFailure，补证后回交原拒绝及逐端 rollback。普通 Error(BOOT_DENIED)、错绑定、没有本次拒绝终局或已完成业务时的普通命令失败均继续停止，不能补造成成功或读证。

查询连接不参与原调用的持有者守卫。每个连接普通入口只检查自身有效性；只有首次准入胜出的原持有者被纳入交接会话的共享见证检查。查询自己的会话关闭后，其 begin、账本和业务端点均退休，不能影响原持有者或监督端的独立核证。原持有者或监督会话真实退役仍停止普通操作；原在途终局权保持前述限制。

控制账在准入恢复专用路径分别记录业务 completed/rejected（error 保留原拒绝）及释放 `release:{status,writer,cause?}`；writer 是本次写者 ID 摘要，`release.locks` 分别列出本次取得的 main/recovery 锁及释放状态；任一待证时总体仍为 unknown。业务拒绝不因关锁失败丢失。恢复锁也以独占、含本次 ID 的私有记录取得，按自身 ID 清理、同步和读回；核验拒绝与恢复锁清理错误分开保存。只有本次全部锁按原 ID 删除、目录同步并读回不存在后才确认释放；没有取得任何本次锁才记 not_acquired，不动其他锁；已取得恢复锁但尚未取得主锁不能算作未取锁。unknown 释放只保存结论，仍保持冻结与全部归属。原调用所属的受保护连接在核清同一 writer 的全部本次锁释放后，可用原 permit 补交仅含 `{release:{status,writer,locks}}` 的回执；locks 必须逐项完整覆盖首次资源清单，每项只有 resource/status 两个数据字段且资源唯一，总状态必须与明细一致，confirmed 项不可退回 unknown。允许有实际进展的部分补证，尚有 unknown 时继续冻结；只有全项 confirmed 才结束等待。首次 release、清理首因和每次已接受的逐锁快照保留为 firstRelease/releaseHistory，不被补报覆盖。原拒绝结果的 termination 中可核这些证据；补报不能替换既存业务结论；错 writer 拒绝。未核清不得补报，不能用时间、稳定版本或其他 writer 的退出代替。独立退役仍须现场外部监督证明，本轮不提供自行声明退役的入口。

本次准入控制调用的普通拒绝由监督端自有错误载体回交：original 和 cause 均保留原异常引用，commandFailure、termination 和 rollback 只写入该载体，不修改外部 Error，即使原异常不可扩展也执行一次逐端撤回。控制端实际 AUDIT_UNVERIFIED 同样保留原拒绝及每端回执，不因撤回拒绝或未知被覆盖；载体不复制异常的审计或读证标记，不将普通拒绝提升为审计证明。未认证的旧异常和错绑定仍不能提供目标核证。

本次原终局的异常仅有 AUDIT_INVALID 错误名而无当前审计证明时，仍降为 UNAUTHENTICATED_REJECTION；自有载体的 downgrade.reason 保存该分类原因，original/cause 保留原拒绝，另保留当前命令诊断、释放证据和逐端回执。此关联只取本次获准原调用的同一终局对象，错命令绑定及无本次终局均不能生成该载体或审计来源。

共享 journal 即使没有生命周期观察器，构造、重开或实际业务拒绝叠加本次锁清理失败也返回 JOURNAL_RELEASE_UNKNOWN：cause 保留首拒绝，cleanup 保留清理异常，release 保存本次 writer、逐锁清单及未知状态。摄取、报送、普通控制账及调度入口统一用 withJournal 关闭，单独关锁失败的 cause 为 undefined。独占主锁创建成功后的身份写入或同步失败返回 JOURNAL_INITIALIZATION_FAILED，cause 保留原 I/O 异常；身份可核时按本次 ID 清理并记录 confirmed，身份不完整或清理未证实时记录 unknown，cleanup 单列清理异常。带观察器且无描述符关闭异常时，原 I/O 拒绝不包装，逐锁结果及清理异常由原观察器保留。明确未取得任何本次锁的普通拒绝不包装。writerSession.reopen 适用同一约定。该记录不授予清理其他写者资源的权限；confirmed 仅表示列出的本次锁已核清，不表示业务成功或允许恢复。

身份写入或同步先败、描述符关闭再败时，两种入口均由自有初始化错误保存 cause 首错和 descriptorClose 关闭异常，不修改外部异常。初始化最终快照在本次主锁与恢复锁均完成清理尝试后形成；release.cleanupHistory 按尝试顺序保留 resource/status/cause（成功时无 cause），release.cause 与 cleanup 保留首个清理错误，后续失败不覆盖。普通观察器路径也保存同样的清理历史及首因；只有存在描述符关闭异常时包装该路径的初始化拒绝，其他原 I/O 仍通过原观察器回交。两把锁均核清才报告均 confirmed，部分清理时仅实际待证项为 unknown；原完整资源集合及单调补证规则保持不变。清理历史仅为诊断，不替代物理释放或连接认证。

恢复锁自身初始化使用相同的首错与关闭保全路径；即使完整身份随后成功清理，无观察器仍取得 JOURNAL_INITIALIZATION_FAILED、cause、descriptorClose（存在时）、本次 writer 和 recovery 最终状态。恢复锁身份未核清时为 unknown，此时尚未接管的原主锁保持原归属，不计入本次锁清单。清理每把锁的父目录时，若同步与关闭连续失败，release.cause/cleanup 仍为首个清理错误，该次 cleanupHistory 行分别保存 cause 同步首错和 descriptorClose 关闭异常；只有关闭失败时首错为关闭异常。同步、关闭或缺失读回未确认时该锁仍为 unknown，路径已删除也不能自行推定释放；补证仍须同写者、完整锁集及实际持久化与读回。

真实 IPC 需认证原安装进程/连接、首次签发 permit 的当前调用以及释放补报。permit 是当前会话的权限，禁止记录、输出或转交给重投方；同目标/owner 本身无终局权。跨进程业务拒绝仍经既有受认证拒绝适配恢复来源、原因与登记状态，不能转发错误文本冒充独立读证。

`handoff.resume` 在等待点收到认证在办回复、投递未知甚至错误回包时，只要本 owner 原调用已经准入，就先等待该调用终局。等待中保持冻结、租约、原锁和操作归属，不作独立 Check/审计读证、六端启用或撤回。明确拒绝与投递未知无论先后都停止启用，保留原拒绝和 transport；已登记冲突仍按原 ID 做独立诊断，字段匹配不能消除已知拒绝。正常结束后仍须监督端独立 confirm，控制端成功回执不是读证。控制端未开始且原件已结算的合法投递未知继续允许独立确认。没有终局回执时保持等待，时间经过、账本版本稳定或 Check 匹配都不证明原调用退出；不能自造退役回执，失联进程的独立退役仍须现场外部监督证据。

转交 reader 错误可能经签发依赖包装在 Error.cause 中。readClosed 仅检查有界、无环的数据 cause 链中的模块来源标记，将此类转交作为 AUDIT_UNVERIFIED 的诊断原因，保留本次字段 matched、audit=unconfirmed、原 transport 和本次撤回。不会访问诊断 getter，也不会把旧原因升级为本次审计结论。无来源的签发暂缺和到期继续按原语义停止。

普通 tick 在已确认报送审计拒绝后，即使保存或见证回读失败也结束本轮，回传原 REPORT_CONFLICT 告警、audit_code、stage、有界 reason，以及 freeze.status 和 registration.status。保存失败只标 registration=unknown，不输出保存异常文本或堆栈。内存中的 job.conflict 和可能已写入的字节均不能代替原分区与见证核清，核清之前不得恢复接单。

登记诊断首次读取 applied 或控制账见证失败时，报 CONTROL_WITNESS_UNAVAILABLE。cause 保留原明确拒绝或 TransportUnknown，reply.status 分别为 rejected 或 unknown，witness 标记 unreadable，registration.status=unconfirmed 只列原任务和检查。此时不读取目标检查，无 readback 或 freeze，原控制账登记继续阻断，按本次归属保留逐端撤回。这与已读出登记后的 gate.version 缺证路径分开。

readClosed 将 GET 应答字段比较和后续审计分开取证，仅字段比较不符生成 source=check 的私有来源记录及目标冲突结果。GET 抛错即使同名也无字段比较证据。字段匹配后，审计或签发端的确定异常报 AUDIT_INVALID，cause 保留审计原因，audit 为 `{candidateKey}`，readback 为 `{taskId,checkId,status:"matched"}`，只说明本次 GET 字段匹配，不表示审计通过。若先前传输未知，transport 单独保留原错误。整账预检仍用 LEDGER_INVALID，审计暂时缺证继续按原逻辑停止。控制端遇确定审计异常仍持久阻断候选，不能从通用 conflict 标志推断目标 GET 不符。三类失败的 rollback 均按本次 ownerId 保真投影，不靠错误名称或跨调用缓存重建来源。

目标字段冲突一经核实即保留 readback，随后门的 begin/freeze 保存及见证读回独立记录在 freeze。全部返回记 `{status:"confirmed"}`，任一步失败记 `{status:"unknown",cause}`。未知不抹掉已取得的目标读证或原传输 cause，仍零启用、无成功缓存并尝试本次逐端撤回。冻结未知须在原分区、原所有者和原任务上独立核清，不能把本地已写入或撤回确认当作冻结持久确认。

控制端已在原控制账登记本任务的 conflict 且原检查、报告与清理记录相符时，监督端对原 ID 做只读诊断。原传输未知或明确 REPORT_CONFLICT 拒绝均可进入此诊断，监督端只按独立 GET 的真实字段不符建立目标 readback，再单独核冻结及撤回。控制端的错误名称和登记本身不能成为目标读证。独立读回匹配或证据不可用仍报 CONFLICT_UNVERIFIED，registration 保留来源和原任务、检查，verification 单列 matched 或 unknown 及原因，cause 保留原传输或拒绝，rollback 保留本次逐端状态。此诊断始终失败，零启用且不缓存成功，不签新审计或授权，不解除原控制账阻断。其他明确拒绝仍立即终止。

普通 handoff.resume 从取得接续所有权到原调用结束均计入本次在办状态，包含 controller 回包和监督端独立 GET、审计等待。等待期间公开 close 先退役入口再报 IN_FLIGHT，三账锁继续保留。原调用恢复后无法通过退役守卫，由它结束自己的在办状态并按同一 ownerId 撤回及关闭。其他显式绑定回调仍在办时继续保锁，核清后才可再次关闭或接续，重复调用不能清除所属调用的在办状态。

applied 每次从独立见证核回原控制版本，archive.pending 每次给完整有序 `[{delivery,fingerprint}]`，未知时抛错。渠道端发送前只投影 lookup、record，渠道持有端 open 在取锁前核普通或空原型对象、全部自有键（含非枚举与 Symbol）、两项数据属性均为可调用方法，拒绝额外键、继承能力、访问器和不可调用值。通过后重新构造并冻结两个方法，渠道内部使用新投影，不保留原输入作为能力对象。all、check、settle 不交渠道，跨身份鉴权由现场独立核验。参与端名称不增加引导角色或权限。

控制端仍经独立引导、原 provision 和 run，以 `controller resume <原 taskId> <原 checkId>` 调用。仅该端打开原控制账，监督端的 recovery 回调只返回核对结果。原件、占用、首判、批准、决定、序号和清单须全相符。缺失尾段只沿 capture 重投，禁止补序、手填或清占用。控制和授权两端须同为 REPORT_PENDING，或在原签名、原捕获时间、首判 true、决定时已到期及两端决定摘要都核实时，同为 EXPIRED。到期无意图不可补授。仍占用走 reconcile，持久关门走 readClosed，均只读原检查 ID，不写 Checks、不增代或派工。仅审计凭证自然到期报 CHECKPOINT_EXPIRED，本次接续失败，换新会话及新挑战重核。真实 ID、App、结论、头或授权分歧仍冻结两项。

实际驱动在 clone、start、observe 前后及 deadlines.renew 最终调用前核本次普通会话。退役不撤回已发送请求，可能执行的请求保留原租约、意图及检查 ID，先走独立认证 destroy、read 核清。尚未发送的连接在首字节前拒绝。destroy、read、独立撤销查询、强停和清理不依赖普通会话存活。未知、残留或超期继续占槽，原最早首停与 120 秒上限不变。

### 切换所需最小方案

1. 本 PR 保持 Draft，原两项作业及 ci-gate、mobile、规则 24712889 的来源和发布流程继续生效。环境方核七角色身份、完整已审核包、工具、镜像和策略，重签清单形成新 deployment。冻结旧端、核清原租约与外部在途，原分区留存，只按同版原记录接续。
2. 部署最少参数为各端已审文件摘要、公钥及清单，角色 UID 与进程鉴权端点，各自私有目录和独立见证，原件保管及完整清单，监督 freeze/activate/abort，实际驱动与独立截止调度、强停和库存接口，短 socket、专用 group 与对端身份校验，以及实际 App 的只读/报送凭据引用和来源绑定。本文不提供密钥，不生成真实授权。
3. 现场须在同一完整提交逐项新建客体，实跑安装和进程清理，独立核命令、探针、首停、退出或未知、两路销毁及原 App 回执。分别证实失败、缺报、错 SHA、旧成功与错来源均阻断，独立验收与架构裁决只针对新提交。本地文件、Unix 连接和受控替身结果不能代替这些证据。
4. 条件齐备后在同一 PR 单独评审切换，先确认等效来源和失败阻断，再退出旧两作业。开发不改线上保护、不切换、不合入或发布。回退先停新接单和普通写、独立止损继续，保全原件、账本、锁、见证、首因、租约、意图和原 ID。降版前核清在途并重审整包，禁止复活旧会话或用新分区绕过不明状态。

### 接单、补漏与审批

- `read()` 给出 `{delivery,event,body,signature}`。投递端保真 UUID、事件头与原文字节，body 是标准 Base64。pull_request 和 push 先用至少 32 字节独立密钥对原文校验 HMAC-SHA256，签名以 `sha256=` 开头。核仓库、安装与事件后，`capture(envelope,digest,deployment,replayOnly)` 幂等保存原文并返回签名头 `{record,signature}`。record 为 `{sequence,deployment,delivery,event,digest,captured_at,semantics}`，digest 绑定整个信封，semantics 绑定原摘要和 request。过期时 replayOnly 为真，只恢复已有签收或相同意图的原时间，不延长授权。按从 1 开始的连续序号落盘后才回 `{"accepted":true,"sequence":1}`。重复同 ID 须同签名同序号。
- `highWater()` 给出独立渠道的最新序号。`delivery(n,signal)` 在 5 秒内只返回 `{record,signature,request}`。request 限白名单事实及必要的批准凭证。控制端无权取得 webhook 原文、密钥或渠道的 original 接口。接单端确认丢失时用 `header(n,signal)` 逐号恢复签名头。控制端持久化签名头和经过字段筛选的待处理请求。每次最多收 8 条、应用 8 条。status 的 received 为已验收前缀，sequence 为已应用或明确拒绝的连续前缀。旧 PR、过期请求记录序号、头摘要及拒绝原因。缺前驱时暂停派发与签收，由投递方按原始证据补投，逐次核区间。已知租约的取消和撤销优先处理，授权端在 capture 时独立登记，管理端无需等 drain。封停仍可 drain 和 tick 对账清理失败，告警未消除时禁止开槽。
- PR 核实时 B、H、M、源仓和分支、分页前后状态、改名前后路径和完整树差异。B 为 H 祖先，M 双亲依次 B、H 且与 H 同树，只报 H。迟到关闭或改目标要重读当前状态且仅能失效匹配代次。同 H 歧义或旧绿无法消除时冻结，要求新提交。fork 默认关闭，核实目标仓关联能力后才可启用，仍需逐提交审批。策略及测试变化也须审批。
- 每个主线 push 核真实 before 到 after=P 的完整区间。独立时钟每日 03:23 UTC 调用 schedule，单独加锁写 clock，固定原时隙和当时默认分支 SHA。空闲 tick 按时隙幂等消费，不使用后来的 SHA。普通手动入口核 ref 与完整 SHA，和定时一样两项全跑，分别按请求另名。非空 target_sha 诊断拒绝。控制正文示例如下，签名有效期最多 5 分钟，时间用 UTC 毫秒。

```json
{"schema":2,"deployment":"<清单摘要>","request_id":"<投递 UUID>","action":"manual","ref":"refs/heads/qqb_main","sha":"<完整 SHA>","target_sha":"","expires_at":"<到期时间>","subject":null}
```

授权端以 request_id 记录原始时间和摘要。capture 先登记 pending 再提交渠道，若中断则重投原件。cancel、revoke 自登记即止动。控制端将结果和待发送的 outcomes 一并持久化，drain 重试 `settle({record,signature,rejected,decided_at})`，按原决定摘要幂等确认 effective 或 rejected。受保护的端点须先查验独立见证的控制决定。过期的批准和补验明确拒绝，未决时不得签旧成功。取证或合并信息暂不可用时保留请求，明确不允许的 fork 落拒因。缺号不派发，管理端仍独立核撤销。

approve 和 revoke 的 subject 为候选摘要，retry 和 cancel 指向当前任务 ID。补验只接受已报失败且已确认清理或未领租约的任务，新建代次并保留首败。旧报告已落盘但 gate 未完成时，提前提交的 retry 明确拒绝为 REPORT_PENDING。先 drain 确认原决定，tick 按原检查 ID 再读及核签，完成旧任务后才接受新请求。封停时仍先止动，等 drain 追平并核清取消决定后，只能按原 ID 报 failure，首因保留 CANCELLED。决定应答丢失时重送同一决定。

### 单槽和客体

- 受保护 Unix 绝对路径不超过 103 个 UTF-8 字节。管理端目录 0710、socket 0660，专用组只允许控制端连接。环境方从内核以 `peerCredentials(client)` 取得连接者 uid、gid，包内 peerGate 对照受批控制 UID 和专用组，拒绝调用方自报。测试单 UID 使用 0700/0600。每连接一个请求，方向前缀 request 或 response 加 LF 和原始 body 做 HMAC-SHA256，外层 `{body,mac}`。请求首行含 LF 最多 16 MiB，后接声明的 batch，最多 256 MiB。响应最多 16 KiB 并关闭。每次 RPC 30 秒，克隆、启动和观测各限 25 秒，须先验证冷启动预算。
- status 核槽位，prepare 持久认领唯一租约再 clone。未分配才回 `{"state":"unavailable","allocated":false}`，此绑定随即作废，重试须换租约。每项每代新建一个离线 Darwin ARM64 客体。核母版、无网络设备、无共享或宿主服务、无代理、无剪贴板、无用户会话与凭据，以及前次哨兵、缓存、进程均不可见。驱动返回完整 Isolation 和不重用的 guest、layer、media 摘要。未证实隔离不能 ready。
- execute 只传固定 ID 和已验源树。文件按 mode、hash、size、path 排列，最多 5 万普通文件，净内容 240 MiB。按 `[tree,files,SHA256(batch)]` 核传输摘要，逐 blob 验证。客体监督器固定只读源码、独立 HOME/TMP 和 Go 缓存并降权，另验工具。monitor.arm 需独立证明只读挂载、隔离、无凭据和真实工具链。离线预备 BSD 工具、Bash、Go 1.27.4 及所需依赖。禁自动下载。
- 根目录执行 `bash scripts/install.test.sh`，八项各一次及结束标记一次。server 内执行 `go test ./internal/daemon/processtree/ -v -count=3 -timeout=5m`，每轮两用例均完成、验证后代消失和恰好 1000 次竞争。拒绝 999/1000/1001、漏轮、跳过、重复和伪标记。受保护探针独立观测，候选 stdout 和 stderr 均丢弃。驱动只在确认启动后回 running，poll 核实际等待、信号、时间和证据。
- 两项从入队或批准时各计 15 分钟，补验独立计时。区分等槽耗尽 QUEUE_EXPIRED、无可用者 NO_EXECUTOR 和 PREPARATION。执行租约 360 分钟，Go 包限 5 分钟。管理端独立每秒核撤销和心跳，断联 90 秒撤销，回收限 120 秒。重启只回收，不重派。幂等 destroy 先写撤销，再由 fenceAndDestroy 禁止迟到启动、停进程组、强停并注销客体、销毁写层和介质。逐项对照已移除清单并重读库存为空。失败或超限封停并告警。保留首因、实际退出或信号与清理结果。未启动和启动未知均不补退出码。

### 管理端接线与终态恢复

1. 以完整 Lease 的摘要为 binding。由独立监督端提供持久 journal 和强制停机函数 `stop(binding)`，组装 `deadlineOwner(db, now, stop, session)`。在管理进程之外每秒调用 sweep，见证不可读或超过心跳及硬截止即停。底层须确保停机在重启后仍生效。guardedDriver 包装驱动，另由 `inventoryReader.list(binding)` 核对新建与销毁清单，传 null 查全槽。`withdrawals.check(token)` 仅明确返回 false 才允许执行。硬件适配器仍须原子拒绝撤销后的迟到请求。
2. 受保护来宾监督端按租约初始化独占空 journal。guestChannel 在 spawn 和退出时分别持久写入。驱动 start 等待 ack()，observe 读取 sample()。通道必须与降权进程隔离。`probe.arm(binding,uid,tools)` 返回隔离属性和 `stopAndRead(pid)`，后者提供 binding、pid、group_stopped、evidence_digest 及逐项 events，每项含 name、round、passed。退出时先存时间和实际退出码或信号，sample 返回 exited，停止运行态续期。末次采样只等到退出后 5 秒且不得延长租约。`observe(binding,true)` 将末次读取标志传给底层，不续期。快照仍为 exited 时管理端约每 25 毫秒重读，沿用原 5 秒余量并受心跳与租约较早截止限制。已落盘样本带 collected_at，允许下一次轮询读取。探针失败只保留真实退出，不合成通过计数或实测摘要。回收可从 lastObservation() 取最后观测。需由环境方实证通道、工具、计数和进程组停止。
3. 管理端在清理前保存启动、实际退出或信号、首因及可得的回执。poll 回包丢失后用原租约和新 nonce 调用 `read`，清理中返回 cleaning，结束返回 destroyed，封停返回 quarantined。三端共用 terminalResult。独立记录按任务提供 `{token,reply}`，核绑定、revoked_at、first_reason、observation、起止时间、receipt、isolation、inventory 和 cleanup。成功需原始 finished，销毁后读回的成功降为 MISSING。清理摘要绑定三项资源、相同移除清单、封锁及两路空库存。未认领例外须证明 never_claimed 且未启动。无回执失败仍逐项比对，缺独立记录拒签，清理缺证时只报已证实的封停失败，拒绝补验。读操作不续租、不启动。未能确认认领时仍以 destroy 写撤销。已知失败优先于断联推断，迟到成功不采信。清理超限或无证一律封停，后项零启动。
4. 监督端在管理端之外每秒执行 sweep。见证中断时立刻调用 `fence(binding,"WITNESS")`，独立截止端持久记录首个故障时间并强停。`fault(binding)` 必须可用，返回 `{binding,cause,at}`，at 为 UTC 毫秒。仅已登记且未止动可返回 undefined，缺记录、旧格式、时刻不明或错绑定须拒绝。心跳或硬限触发的止动取较早到期值。管理端再与本地撤销和独立止动时间取最早值，沿用原 120 秒，过期即封停。撤销源或授权不可核为 AUTHORITY_UNAVAILABLE，监督失败为 SUPERVISOR。CANCELLED 另需同部署、SHA、任务、代次的签名取消。原生时钟、止动及两路独立库存仍需现场核验。
5. cleaning 中的故障为暂存值。监督故障前已退出 7 的首因为 TEST，强停后信号 9 保留 SUPERVISOR 和原信号。控制端超过回收限仍断连时，保持封停并记 `failureProof=pending`，tick 只向原租约发新挑战 read。已核的封停失败或原期限内已销毁的失败可补证为 verified，独立记录逐项一致后才报原 ID。错绑定、未知、迟到成功、缺证均不放行。禁止重派、补验、自动解封。

### 跨时限恢复时的接口要求

- `fault(binding)` 在首次扫描前读到已过期租约时，先按原到期时间持久止动。封锁后、两路库存核对后和 disarm 后均须能读到同一记录。管理端按最早有效止动重算截止。签发端直接向独立监督端取 `sources.fault(binding)`。管理端撤销不得晚于独立止动，清理确认不得早于它。仅确证未认领、未启动且有清理证明时免查。封停不能声明未认领。
- 独立截止端使用 `journal` 的 `saveFence(stop)`。首次止动先在本地写入原始故障、刷盘并原子替换，刷目录后调用同步强停，再核见证前驱并提交。即使本地写失败也调用强停。见证失败后本实例拒绝取证，本地与见证头不一致时即使锁持有者已退役也禁止重开。保留两侧记录，独立监督端须持续强停，未经核实不得恢复。若本地介质也失效，须另有底层持续封停证明，禁止凭旧账重启。普通 `save()` 仍先核见证。
- 若普通保存中断导致账本已不可用，`saveFence` 在强停前排他写入同目录的 `<账名>.json.fence`，保留故障行、当时版本及原前驱，刷文件和目录，不再访问见证。它不覆盖原账，也不能用作认证回执。即便普通续期已提交且两头相符，重开见此文件（含不完整文件）一律拒绝。保全原锁、双方版本和待核记录，禁止自动清除或重新起算 120 秒。
- 受保护通道的 finished 样本和回执都必须带 UTC `collected_at`。退出后最多 5 秒内封存。已进入 exited 等待时，用 UTC 和单调时钟固定读取截止，取退出后 5025 毫秒、心跳和租约截止的最早值。旧快照在等待或传输中跨线时只用剩余预算补读一次，返回时再核期限。通道可在复制 exited 时返回 `sample_closed: true`，表明采集已截止且无样本，禁止在接收时推填。首次轮询直接取得 finished 仍按封存时间核验。禁止触发新采集。采集时间缺失、绑定或退出事实不符均拒绝。回执摘要随之变化，整包换版须新建部署分区，旧回执不可补填时间。
- 生产端在子进程退出事件取单调时刻，随 `events.exited(data,exit,observed)` 传入同进程受保护通道。退出通知和持久化占用原 5000 毫秒，采集返回和复制封样时分别核单调及 UTC 截止。25 毫秒只供管理端读已封样本。未封存时若重开文件丢失原单调时基，保留退出事实并关闭采集。已封存样本可按原时刻读回。
- 签发端对每个任务调用 `sources.recovery(task_id)`。独立见证方在控制端首次写入 pending 时保留原 Entry，替换和重启后仍须能读回。明确从未进入补证才返回 null，无法核查则报错。控制端的 verified 只表示本地核过管理回包。报送还需签发端对照原任务、租约、检查 ID、执行观测、撤销及超限时间，独立复算终态和首因。测试通过后库存异常且已封停时只补报原 ID 的 failure，首因及结果均为 CLEANUP。正常销毁后迟到的 PASS 不得补报。

### 独立报送和验收

`evidence.mjs` 提供可分别部署的适配，实际签发进程必须独立于接单、控制和候选。离线装配及反例见 `fixture.mjs`、`handoff.test.mjs`。

- `witnessStore(directory,deployment,role)` 使用独立属主的 0700 目录，按分区逐版排他创建、刷盘和核前驱。外部存储须防尾部截断及与客户端同步回滚。测试只覆盖文件和版本行为。
- `deliverySource` 需要独立日志、原文 archive.put/get、签名 seal、时钟、配置、验签材料及 `authorizations(...).record`。原文端按捕获时间验签，重放不延长有效期。控制端仅用签名头和公开验证材料。外部需能核漏投、补投并限时返回，控制端无权自填区间。
- 独立授权端装配 `authorizations(db,config,keys,registerRetry)`。仅该端可调用 gate 的同步 `registerRetry(request_id,task_id,digest(request))`。验签后、登记 pending 前，由同一有见证的写者与 complete 串行记录请求摘要、同任务是否待核、当时的占用序号。该布尔值存入授权记录的 `reportPending`，门关闭后仍保留，重投原件取原判定。控制端只读 `retryPending(request_id,digest(request))`，查不到或摘要不符暂停处理。授权结算与签发只允许明确登记为 false 的补验生效。换版须核签新分区，不能为存量请求补填 false。
- `issueCheckpoint(request,sources)` 只将 proposal 当作待证历史。原文端复验投递、仓库、安装、ref、before/P、连续性与语义摘要。另核独立基线 origin、clock 时隙、approvals.all()、measures.get(task_id) 的原始绑定与管理回执、reports.get(task_id) 的真实报送 ID 和结论、reports.status(key) 的冲突状态，再由独立 seal 签发。不得把原文、签名私钥或报送令牌传给控制端或候选。
- 每次 report 签发还需从 `sources.applied()` 读回经独立见证的控制端版本。核对 sequence、received、cursor、空 inbox 和 outcomes，以及每个 deliveries 条目的 sequence 和 header 摘要。与原文、批准决定、渠道头及已开 gate 一致才可签发。无关控制意图尚未入渠时暂停，补投原件并 drain 后由原任务恢复。远端慢查询后、写前重新挑战，写后仍须双读。本地许可与远端写入无法原子提交。
- 报送端先持久化创建意图 `creating=true` 并完成见证，再申请最终写入许可。仅当许可失败且明确未调用 POST 时，落盘 `creating=false`，保留任务身份，追平后原任务可重试。进程中断或发送结果未知时按可能已发处理，凭独立唯一 ID 对账，禁止重复创建。核读旧报告期间，两次批准表读取之间新增的同任务 pending retry 只暂停签发。补投并 drain 后以 REPORT_PENDING 拒绝该次请求，旧 ID 只读核清后才接受新授权。撤销、换头、错 ID 及结论冲突仍冻结同候选两项。

`authority({purpose,target,nonce})` 返回签名的 Checkpoint，目的为 report、audit 或 release，分别绑定任务 ID、候选摘要或 P。环境方从独立投递、批准和撤销、管理端实测及报送记录产生，不能从待验报告、本地可改账本或调用者声明推断。每次挑战有效期最多 30 秒。记录真实区间、连续游标、完整任务历史，另从最新授权记录给出两项 latest。新代一经批准立即列入，尚未报送的检查 ID 留空。操作前后核版本头、完整性、授权、序号、游标、两项任务、代次、检查 ID、执行状态和各证据摘要。

`reportGate(db,now)` 由独立单写入者维护，数据库须有独立见证。controller 只需 status、begin、freeze、complete 和 retryPending，reporter 只需 candidate、status、freeze，签发端只读 status。每个候选只允许一个待核任务。`begin(key,task,sequence)` 绑定控制端已应用的连续序号，外部写者须独立核对该序号与见证头。全局进度变化暂停写入并保留原意图。仅原任务可在 drain 追平后更新序号，重核完整事实和独立 ID 再继续。audit 和 release 仍要求整个读取期间检查点稳定。进程断开或统一异常时保留原任务和停写状态，重开按原意图和独立记录核 App、任务、代次、SHA、名称及唯一 ID。原 ID 未确认前不可新建。确定冲突时 freeze 永久封住该候选两项的写入和签署，无关候选租约不受影响。仅同任务两次读回通过且控制端已持久化后可 complete。外部端点须按角色、部署及见证版本鉴权，拒绝任意解锁。

报送前复算范围和逐代验历史，先持久化创建意图，登记未完成检查并读回，再派工。创建应答不明仅对账，禁止盲目再建。按相同 ID 重送不可变结论，报送端与控制端分别读回。POST、PATCH 前后及读回后复核授权与候选，只允许预期 ID 落账。撤销、换头或关联冲突须记录并冻结。冻结不能删除远端已有成功，合入前须另做 audit，无法排除旧绿时保持阻断并换新 H。PR 两项名为 mac-pr-install-v1、mac-pr-processtree-v1，主线为 mac-push-install-v1、mac-push-processtree-v1。通过须真实执行和清理确认。仅完整差异证明免测才可 skipped。无执行器或排队耗尽为 action_required，取消为 cancelled，超时为 timed_out，其余失败为 failure。无法报送保留缺失或未完成。只读校验逐页核全部来源、关联、状态与完整摘要，满 1000 条、缺页或歧义即阻断。

## 后续阶段与回退

1. 阶段 A 只保留草稿。B 需在同步后的迁移 PR 上独立实测两项、验证失败与隔离、保留真实检查 ID 和销毁回执。C 由管理员保留原规则 24712889 的 strict、讨论和原有两项来源 15368，叠加两条 PR 检查并绑定真实 App ID。逐项观察缺报确实阻断、正确结果解除，核无新增绕过。任一条件不足均保留旧作业。
2. 父任务核实后才允许 D。在同一 PR 移除安装矩阵的 Mac 一格、进程 job 及 backend 对它的依赖和映射。保留 Ubuntu、Windows 两种 PowerShell、fail-fast 关闭、两处 installer、macos-runtime 和其他专项。更新接线测试并为标签 verify 单独配置 contents、actions、checks 只读，发布前和标签校验均追加独立 push 核验。迁移新 H 重验四项，合入 P 另验两项和原两条工作流。
3. 迁移 P 验毕后由 #41 负责人另行同步。保留其诊断输入、非空 target_sha 排除、文档路径、依赖安装、脚本全测和新增发布构建。三方合并选测断言，不能整文件覆盖。旧 H 的评审、失败或成功均不迁移。同步后重新计算差异并按新 H、P 分别验收。
4. C 前停止并行接入即可。C 后未合入时先验证旧门禁完整，再由管理员按快照撤增量。D 后先冻结合入与发布，保持四项保护，恢复独立服务，走受保护回退 PR 恢复旧矩阵、进程作业、依赖和发布判断。PR 和实际 push 复验通过后，管理员再撤增量。容量不足或无法回退时维持冻结。
