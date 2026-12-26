# 原生 Mac 固定任务入口

MAGI-118二次交付以 [ADOPTION.md](./ADOPTION.md) 为当前协议；受保护模块现为20项（新增adoption.mjs），7个原生程序不变。以下保留原native/VM与发布接线背景，旧窗口、旧部署批准及旧多轮安排不能复用。

MAGI-118 当前候选、现场入口及一轮实测的模型限制见 [HANDOFF.md](./HANDOFF.md)。本轮没有新的现场准入或真实 Mac/App 回执；下述旧窗口与历史回报不可复用。

本版供独立 QA、架构和管理员审阅。Darwin 特权运行、mTLS 部署、真实 App 投递及原两命令各为 0 次。MAGI-96 的 `unprovisioned` 配置不是授权。缺真实身份、权限或 site 证据时拒绝启动。本轮不现场安装、执行候选、push、CI 或改变保护。

## 固定批准与证据

最终完整 SHA、tree、B、Git 对象输入摘要和两命令由外部独立批准；没有自身 SHA 常量。连接器复核 Git 提交、祖先、整树、batch。stage 对同一不可变内存快照验摘要和解包，并核实际加载的 supervisor/helper/client 字节。

原测试及断言不改：`bash scripts/install.test.sh` 原 8 项；`server` 中 Go Darwin ARM64 1.27.4 的 `go test ./internal/daemon/processtree/ -v -count=3 -timeout=5m`，原两例各三轮、退出竞争每轮原 1000 次。

新证据类型 `native-exec-wait-v1`，策略由 `nativePolicy` 导出。独立 root 监督器在放行前登记 Darwin NOTE_EXEC，核 exec 错误管道，持有原子进程并实际 wait。真实执行和 wait 后才能签收；落盘完成另记完成时间和摘要，只读封存对，窗口为 wait 后 5 秒。receipt 没有 cases，没有逐循环计数或新增逐次探针。VM 的原策略、cases、探针及失败语义保留，不能互换。

通过另需物理回收：真实 fenced/removed、双端回读、worker/observer wait、许可和可写目录清除、固定服务注销及新空上下文。运行中的认证 poll 才续租；prepare/read/封存回读均不续租。心跳 +90 秒、六小时硬截止和撤销取最早停止点；更早的认证迟到记录仍取最小，清理 +120 秒不能从发现时刻重算。业务原因与停止原因分别保留。

## 一次安装物料

未经审定不得执行本节命令。由 dada/管理员在真实身份和权限齐备后一次安装，不要求用户反复操作。全部程序、配置、信任根及祖先 root 所有、不可组/他人写、无符号链接，固定根 `/Library/MulticaMac`：

- 已批准 Node 22.22.3 → node；mac-validation-bootstrap.mjs → bootstrap.mjs；部署公钥 → authority.pem。
- 根 provider.mjs 原始内容为 `export { connect } from "./bundle/native-connect.mjs";`，原始字节摘要进入 manifest.adapter。
- bundle 精确 20 个 .mjs：adoption/checks/controller/evidence/guest/intake/journal/manager/native/native-connect/native-custodian/objects/policy/provider/release/release-bridge/runtime/service/store/trust，不含测试。
- 七个 native-*.py：supervisor/helper/client/stage/prepare/package/launch，放根目录；固定绝对程序路径到 SHA256 的映射进入 manifest.native.files。
- 各普通角色独立 UID、私有 GID、0700 日志目录。连接配置和 mTLS 私钥 root:该角色私有 GID、0640；保管及 operator 私钥 root 0600。任务身份不属于这些组。
- 公开 manager socket 目录 owner=manager、group=controller 主 GID、模式 2710，socket 0660；另核内核 UID/GID。目录 setgid 使 socket 继承正确组；manager 私有主 GID 不与 controller 共用。

仍使用原 schema 2 部署签名及实际 bootstrap/module/adapter/git/node 摘要。新增 native.files 仅钉住七个程序。含 deployment 的角色配置在 manifest 定稿后生成，不能反向放入同一 manifest 摘要形成自引用。

保管/真实收件入口：

```sh
sudo env -i PATH=/usr/bin:/bin LANG=C TZ=UTC /Library/MulticaMac/node /Library/MulticaMac/bundle/native-custodian.mjs /Library/MulticaMac/holder-config.json
```

启动先核 GitHub /app、installation、限本仓 token 和仓库清单，成功后才监听。启动核验只要求已配置的 provisioned 身份，不要求开启派工。POST /webhook 验原始投递字节 HMAC、仓库 1349369744、installation、事件及重复；/grant、/control、/rpc、/verify-app 另验真实 TLS socket 的证书角色。读写 token 分开申请并核返回权限；写 Checks 须同时开启 dispatch_enabled 和 check_writes_enabled，且仅 reporter 可取写令牌。API 依据：[GitHub Apps REST](https://docs.github.com/en/rest/apps/apps)、[installation token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)。本轮未调用真实 App API。

只读核验使用同一受控 HTTPS 入口：`POST /verify-app`，JSON 精确为 `{"deployment":"受审部署摘要"}`，由已登记 verifier 客户端证书访问。证书链及指纹→verifier 由服务端实际 TLS socket 确认，不采信请求头、body 自报角色或自选权限。operator/reporter、错 deployment、多余字段均拒绝。即使 dispatch_enabled=false、check_writes_enabled=false 仍可核验，但 unprovisioned 仍拒绝。服务只申请当前安装、仓库 1349369744 的 metadata:read 短期令牌，独立核 App、安装未暂停、精确权限/事件、返回令牌范围及实际仓库列表；结果只有 deployment/app_id/installation_id/repository_id/repository/permissions/events/token_permissions/expires_at/verified_at，不返回令牌、JWT 或签发材料，不产生 deployment grant。正常 verifier 的独立 Checks 读回与 reporter 的写入接口未合并。现有 Darwin 持有端的平台、root、文件及启动授权边界未放宽，此接口不是云端服务拆分。

HTTPS 成功信封始终包含 value：操作返回 undefined 时明确编码 `{"ok":true,"value":null}`，实际 null/0/false/字符串/对象按原值编码。此约定覆盖 settle 首次及同结果重投、gate.begin 同序列重投、gate.complete 和 gate.freeze，不改业务方法或授权/保存结果。拒绝、保存失败仍沿非 2xx 的 `{"ok":false}`，不能归一为成功。Python 客户端保持原严格读取，缺 value、畸形或拒绝不能被当作成功。

离线传输回归为 `native-https.integration.mjs`，使用真实环回 mTLS、原服务端编码与独立 Python main 进程；fixture 中仅将临时文件的 Linux owner 元数据替换为受保护目录条件，TLS/HTTP/JSON/Python 解码不替换。此测试不能证明生产 root 属主或现场 mTLS 部署。先在独立临时目录用 `python3 scripts/mac-validation/native-https-certs.fixture.py <全新测试目录>` 生成两天有效的自有 CA/服务/角色证书，再以 `MULTICA_TEST_TLS_DIRECTORY=<测试目录> node --test scripts/mac-validation/native-https.integration.mjs` 执行；需要既有 Node/Python3/OpenSSL 工具，仅在获准离线隔离中使用，结束后删除临时测试身份，不传输或复用生产凭据。

Webhook 与 control 共用同一同步收件事务，archive、签名投递账、inbox、accepted 及控制重试的授权/gate 状态在 holder.json 一次原子替换及文件/父目录 fsync 完成后才回 2xx。accepted 绑定 delivery ID、原始 envelope 摘要和投递序号；重投先核同 ID 同内容、原签名投递及语义，已有归档但未完成入队的旧中断会补齐一次。已有 inbox 不重复追加，已确认后出队的投递不因重投再次入队；没有 accepted 的旧快照允许同 ID 安全重放，既有通道仍按 ID 幂等，不宣称跨消费者恰好一次。事务回滚保留 gate 对象身份，避免原授权账引用脱离恢复后的状态。

任何 holder 保存异常均保守标记内存 storage_uncertain 并冻结该进程的后续变更入口，尤其不能把 rename 后父目录 fsync 失败当成“没有落盘”。原子快照可能已包含第一笔回执；即使收件内存已回滚，也不允许同进程接收第二笔、重投、control、grant、变更 RPC 或继续保存来覆盖它。存储恢复只由真正重启从受保护 holder.json 重新加载权威快照完成，没有 RPC 解冻或删除标记的捷径；缺失/损坏快照拒绝启动，孤立临时文件不作成功证据。只读 /verify-app 不写 holder，仍不产生启动或写 Checks 权限。在途原生监督器与原 90/120 秒边界未改。回退保留受保护 holder 状态及独立账本，不能还原旧快照重用投递或 nonce。

holder-config 必填：state、dispatch_enabled、check_writes_enabled、repository_id、config（原 App/installation/image/policy/deployment）、manifest、approved_sha、origin、approved_mirror（tip/pulls）、directory、host/port、tls（key/cert/ca）、certificates（fingerprint256 → role）、private_keys（deployment/control/channel/witness）、app_private_key、webhook_secret、manager_key、roles（每个 uid/gid/directory）、templates（两命令各一个 prepare 配置路径）、native_client 和 prepare 固定程序路径。保管目录 root 0700，holder.json 初始 `{}`。角色目录的 root 祖先中放 root 只读 deployment.json，供见证回读核祖先。真实私钥由持有端提供，不在仓库或附件中。

connections/<role>.json：enabled/role/deployment/client/custodian/public。custodian 指向本角色 root 0640 客户端配置：kind=custodian、uid/gid/role/deployment、url=https://已绑定收件域/rpc、ca/cert/private_key。public 只放原角色要求的 directory/mirror/socket/group 等公开参数，原 provider 按角色收窄能力。

operator.json：state/url/ca/cert/private_key/roles/approved_sha，root 0600。实际子进程挑战经 /grant 换一次最长 60 秒 FD3 签名，bootstrap 再核真实身份及固定 invocation。实际调用者：

```sh
sudo /usr/bin/python3 -I -B /Library/MulticaMac/native-launch.py /Library/MulticaMac/operator.json manager init
sudo /usr/bin/python3 -I -B /Library/MulticaMac/native-launch.py /Library/MulticaMac/operator.json manager serve
```

serve 是显式前台服务，由部署端既有服务管理器管理。其他角色沿同一 launcher：controller init 的唯一参数为批准 origin；mirror sync、intake accept、controller tick、reporter report 沿原接口。`native-launch.py ... control manual` 固定本代批准 SHA 和 qqb_main，仍经真实 intake/controller。相同受审 deployment+SHA 表示一个 manual 意图，服务端导出稳定 delivery/request ID；重试返回原投递，不另造随机请求，不更新已经封存的签名或 60 秒有效期。未提交前保存失败没有可读孤立投递；提交结果不明先冻结，重启后重投从原档案和原签名通道确认，过期的已接收请求仅回原回执，不重新授权。要另起一次测试尝试须沿原 `control retry <subject>` 的审批与代次规则，不能靠重复 manual 换新 ID。`control approve|cancel|revoke|retry <subject>` 沿原授权账，不直接执行候选。旧随机 manual 孤立记录不自动配对或重新签发，须保留供独立复核。未审定前不得启动这些入口。

## 操作人发起固定 PR #42 验证

`manual` 保持原分支语义，不能交付 PR Check。获准时使用同一 operator mTLS 入口的 `control pr42`，无任意 ref/PR 参数；launcher 只发送 action=pr42、批准完整 SHA、subject=null。实际调用形式是 `native-launch.py <operator.json> control pr42`，本轮不得执行。`/control` body 精确为 action/sha/subject，只有既有 operator 证书可调用，verifier 无权签发意图。

受审 schema 2 部署 manifest 可带 `pr42`，精确字段为 repo_id/pr/source_repo_id/source_ref/ref/head_sha/base_sha。repo_id 与 source_repo_id 固定 1349369744、pr 固定 42、source_ref 固定 `refs/heads/agent/kiki/4e0050b72484`、ref 固定 `refs/heads/qqb_main`；head_sha/base_sha 是独立批准且届时远端读回的完整非零 SHA，必须不同。不能把历史 H 或 B 当未来待测版。该对象进入部署签名与 deployment 摘要，bootstrap 验固定范围后传入运行配置，holder-config.config.pr42 必须从同一 manifest 复制，approved_sha/operator.json/候选模板的 head 也须一致。缺该批准对象时 pr42 拒绝，不影响原 manual/push/VM。

持有端创建 schema 3 的 control 签名意图，封存上述仓库/PR/来源/基线、完整 head、deployment、稳定 request_id、原 60 秒期限。此为操作人控制来源，不伪装 pull_request webhook。重复操作沿相同完整绑定返回原投递；同事务保存 archive/channel/inbox/accepted，storage-uncertain 仍冻结，重启后只从权威快照恢复。缺证和过期首次请求不接单，重复已接收只读回原记录而不续签。更换来源或批准对象需重新独立审定，不能拼接旧签名。

intake 验 control 签名及固定批准，候选仍按 event=pr 沿原 PR 路径核 GitHub 仓库 1349369744/quboqin/multica、#42 开放、同仓来源完整 ref 和当前 head、目标及批准基线。来源 branch ref 在 PR 检查前后各独立读回；复用原 PR 双读、可合并性、镜像 `refs/pull/42/head` 与 `/merge`、双亲 [base,head]、与待测 head 同树、Git 完整差异与 API 文件列表校验。闭合/漂移拒绝，合并元数据未知则原队列保留，绝不派工。原审批敏感差异仍须独立 approve；不能以签名请求替代候选审批。

候选保留 operator request ID，和同头 webhook 形成不同来源键；Checks 名仍精确为 `mac-pr-install-v1` 与 `mac-pr-processtree-v1`，不加 manual/request 后缀。见证保留原 control 来源与完整原件语义，reporter/审计按此来源、同 SHA、任务代次、Check ID 和结果核验；同头跨来源冲突沿原规则冻结，不能复用另一来源的绿色结果。是否命中两项仍按原完整差异决定，少一项即停止现场交付，不修改原测试/策略/VM。

## 模板与每代权限

先提供 root 只读完整 Git 源码树、原可执行位、已核官方 Go 包及实际 site.json。Go 包 SHA256 固定 91a44a2b8a716600ad94a4f143e156116620db8828086a6e3602291be9bd0bb4。管理员完成现场权限验收后，各命令一次生成模板：

```sh
sudo /usr/bin/python3 -I -B /Library/MulticaMac/native-package.py /Library/MulticaMac/install-package.json /Library/MulticaMac/templates/install.tar
```

package 配置：reviewed=true、candidate（tested_sha/tree/base_sha/command_id/input_digest/policy_digest）、source/go_archive/site/uid/gid/image_digest/execution_policy/programs。programs 为 supervisor/helper/client 文件名到批准字节 SHA256，程序返回 template_digest 和 tools_digest。源码树重算 Git tree，工具使用前再次核真实摘要。prepare 配置：candidate/template/template_digest/staging/manager_uid/manager_gid/deployment，均 root 只读。不能用占位 site 摘要开启 reviewed。

沙箱只额外允许读取 `/` 这个目录 vnode，供 Darwin libignition 在进程启动前用作 openat 根；`literal` 不包含任何子路径，也不授予写、执行或 Mach/XPC 权限。部署前须在获准身份用无密系统 Bash/true 验证实际 exec/wait 到 0，并确认清单外执行、受保护读、目录外写、设备写打开、网络和自建 Mach 名查找仍拒绝。异常信号不能当作负例通过。监督器字节改变后须重新核程序/镜像/候选/模板和独立批准；不能沿用旧部署签名或直接覆盖在途监督器。

native-prepare.py <prepare-config> 是保管端的 stdin Lease 入口。arm 仅认领；clone 暂存及注册每租约临时 helper；prepare 不启动候选。只有一次 execute 放行原命令。根 Unix socket 每连接一次性 challenge，HMAC 绑定原始请求、角色、deployment、binding 和操作；核内核 UID/GID、期限、旧代及重放。manager/只读 observer/root custodian 独立凭据；候选无控制句柄或密钥，私有 HOME/TMP/缓存、只读源码/工具、禁止网络及 Mach/XPC 代启动。

两次 proc_listpids 分别清 errno；查询失败为未知，合法空查询才为空。按真实/有效 UID 并集、审计令牌、启动时间、会话及映像核实例，只用 proc_signal_with_audittoken 发信号。原组长先退或另组不解除归属。未知会话、身份漂移、信号拒绝不报通过，不全 UID 批杀。掉线后独立 watchdog 沿原停止点回收；独立进程注销固定 launchd 标签并核控制实例、新空上下文。保管端再次以 root 核退役进程实例已消失及实际 UID 清单，才给最终回执。

## 现场门禁与回退

site.json：identity_digest/exclusive_until/evidence。evidence 精确为 exclusive_identity/no_external_starters/protected_services/sandbox_denials/spi_cross_uid 的真实独立报告摘要。package 的隔离布尔字段依赖这些审定事实，不是自动现场检测结论。SPI/sandbox_init 不可用、权限不足、基线漂移、未知实例或无法封住外部启动者均停止，不扩大允许表。

复用已安装的 multica-magic；App 注册或安装不是用户待办。实际签发身份、HTTPS/mTLS/持有端或 site 证据未齐时，由交付端补齐并独立审定。只读核验成功不启用 webhook/派工/Checks 写入，也不代表受控启动授权、现场实跑或发布获批。2026-12-21 16:59:48 UTC 的 Mac 验证窗口已结束，本轮离线修复不恢复该窗口。异常写者接管沿原独立退休证明要求冻结；本连接器不按 PID、超时或锁存在自授接管权限，resume 尚未接真实独立退休来源时明确拒绝。

helper 异常死亡后的独立接管复用现有保管端。认证 manager maintenance 的 recover/abort/fence 请求，由保管端调用 root 只读安装的 `native-helper.py --recover`。stdin 固定为当前 active token、原始 stop 和 manifest 中 helper/supervisor/client 的批准字节摘要；路径只由 binding 派生，不能传任意 PID、目录或命令。回收前核受保护 plan/approval、双控制实例、worker/observer 实例记录。worker 在受保护 gate 放行前留实例记录，监督器在 task gate 前留 observer 和 session 归属。控制实例仅发审计令牌信号，原 SID 内任务由 Reaper 回收，再 fork 独立只读扫描并实际 wait，最后精确 bootout、核实例消失、目录/许可/socket 和空新上下文。

回收 actor 在 fork 后自行打开 root 所有的 `retirement.lock`，全程持有同一 inode 的独占 flock；保管端同步接管使用同一入口。`retiring.json` 以原子替换记录 binding、原 stop 和 reserved/running/complete。reserved 尚未允许信号或清理副作用，只有取得独占锁且原 stop 完全一致、仍在原截止前，才能由现有保管端继续；running 先持久化自身 audit 实例才允许副作用。活动锁只等待，不重复清理；已解锁但 running/旧格式/未知状态即使原 worker 已死也冻结，须人工复核。锁或 SPI 不可用、归属记录缺失、截止已过均不恢复。

物理清场、独立双读、服务卸载和所有证据权限完成后，先准备带摘要的 complete 认领，再准备 retirement 临时文件的最终 root:manager 私有 GID/0640 权限和 fsync，最后原子 rename 发布成功。成功发布后不再执行可能失败的权限或持久化操作；掉电可能丢失尚未刷新的最终 rename，此时按缺成功记录冻结，不推断通过。发布前故障在原锁内记 recovery-failed；即使失败记录无法写入，缺最终发布也拒绝成功。

所有退役回读（含 inventory/destroy/read）在同一锁上取得非阻塞共享锁，前后复核无 recovery-failed、complete 认领、同 binding/原 stop、记录摘要、捕获实例和最终权限。写者未退出锁、字段冲突或并发变化均拒绝。保管端还两次独立调用 root retirement（原 retirer 消失与实际 UID 清单复核），稳定事实一致后才允许 disarm 释放占用，任一失败保留 active。recovery-processes/observer 只是清理记录，不能替代 exec/wait 或产生 PASS。worker 非零退出保存真实 wait 失败与原 stop；成功清理后，业务回执的 fault=SUPERVISOR 不被较早 WITHDRAWN 覆盖，原物理 stop 及其时间不变，合法撤回与真实清理失败仍按原规则处理。

仅认领未准备时，abort 可返回同代 never_claimed 并释放自身占用，旧 binding 不能复活。准备已发起但结果不明时，须由受保护记录独立证明归属；已返回物料但 Git/clone 拒绝时，先将同代物料交清理账再销毁。缺控制/worker/observer 记录、包或 token 不匹配、实例换代、未知任务/基线漂移、回收失败或原 stop+120 秒已过，都保留首次失败并冻结，不删除未知资源。

角色 journal 的故障回读由同一保管端的 `native-helper.py --journal` 提供，只查内核、不发信号。签发 FD3 时核真实 bootstrap PID、UID、受审 Node 字节和审计实例；commit 将同一会话实例与锁 owner、原见证 head 绑定。retired 仅核已捕获原实例确已消失，不按 PID/超时推断；旧 head/异 owner 拒绝，没有独立捕获的历史写者继续冻结。控制账首次 failureProof pending 快照在独立保管账保留，authority 沿原规则回读。resume 原独立调用授权要求未放宽。所有新字节和 bootstrap 的 process 签发字段须重新审定签名。

回退先关收件/新派工，核在途同代清空及固定服务注销，再回退代码和配置；未知/失败目录留待管理员核验。本轮 PR42 绑定补丁可单独回退至 J，此前 storage-uncertain/manual 事务、只读核验、回收防护和日历增量保留；原生累计增量和日历增量仍分开保留。旧版不能解释新 pr42 签名投递，不删账或恢复旧快照来绕过，须先独立核清在途意图。旧格式认领不迁移或猜测成功，不逆掉日历或修改原测试；storage-uncertain 也不能靠降级清除后续写入门禁。批准、安装、现场两项和检查写均须独立审定，本报告不是现场授权。
