# 原生 Mac 固定任务入口

本地实现待独立 QA、架构及管理员现场验收。没有现场证据时拒绝接单，不以 Linux 测试、进程退出、单组清空或管理员口头确认代替原生核销。原两项正式验证各 0 次；专用 App 回执仍待证。本增量不改保护、Actions、检查来源或发布路径。

## 固定范围

仅接受 H `83c9e48475c04adb9877e72aabf98a97f7f96d21`，B `7ebe9efc862d37a7615f9548ef94babc1fc0f9fb` 和已有完整 Lease。命令不可由请求覆盖：

- `install-v1`：源码根的 `/bin/bash scripts/install.test.sh`。
- `processtree-v1`：`server` 中的私有 Go `test ./internal/daemon/processtree/ -v -count=3 -timeout=5m`。

`native-supervisor.py` 为一次任务创建会话，降至普通 UID/GID，清附加组、环境及继承句柄，设置私有 HOME/TMP/缓存，拒绝网络和 Mach/XPC 代启动，源码和工具只读。使用已有 Python 标准库及 Darwin SPI，不安装框架。Go 1.27.4 归档在许可前预取，部署端离线校验 SHA256 `91a44a2b8a716600ad94a4f143e156116620db8828086a6e3602291be9bd0bb4`，使用前逐项比对解包工具与归档，拒绝额外文件。源码按 Git blob/tree 重新计算整树，核完整 tree 和输入摘要。

两名 root 监督进程都在任务 UID/会话外。观察端独立建会话，先确认任务及基线再释放启动管道；主监督退出或控制断联后仍独立撤许可和清理。两端按实际/有效 UID 并集枚举，审计令牌前后读取，并核启动时间、UID、会话及映像。仅以 `proc_signal_with_audittoken` 发信号，不退化到 PID、进程组或 UID 批杀。TERM 后，对尚存实例 STOP、确认停态、再次枚举新生进程，再逐实例 KILL。不同进程组不影响归属；已经退出的原组长不是清理边界。

末次实际心跳 +90 秒、硬截止、撤销或监督故障取最早者。墙钟与单调时钟共同限时，原撤销记录只建一次；续租不能复活已到期许可，重新加载也不能覆盖已认领目录。清理窗口沿原停止点 +120 秒，重开及墙钟回拨均不延长。基线漂移、未知会话、实例或映像竞态、权限/信号拒绝均不报清理成功，继续止损可归属目标。许可只释放一次，后续同目录执行因 `claimed.json` 独占创建而拒绝。

## 真实边界与必须补齐的来源

进程组/会话不是强隔离。该版本只认领本次会话中实际及有效/保存 UID 一致的实例；另建会话或变更身份无法独立归属时，封停、不杀未知、不报通过。不能保证封住外部启动者、账户外代启动或访问隔离时不得批准。基线服务只保护完整实例；不以名称、路径前缀或全 UID 零进程代替服务核验。服务换代也不是自动允许项。

现场须先由管理员/独立审核建立以下带有效期的实际证据，摘要写入 root 所有的 `site.json`；程序不会生成这些证据或将自声明升级为证据：

1. 优先复用 `test` 的独占任务时段、无其他登录和外部启动者。不能保证独占则由管理员在同一次准备中提供非登录、无其他启动者的专用普通 UID；本程序不自行创建账户。
2. 双端基线，平台签名/服务登记/实例核验，保留正常系统服务。
3. 当前系统的跨 UID 审计令牌读取、按令牌停止及 SPI 可用性。缺少符号或权限即停。[Apple libproc 私有接口声明](https://github.com/apple-oss-distributions/xnu/blob/main/libsyscall/wrappers/libproc/libproc.h)。ABI 取本机 SDK 的 `proc_bsdinfo`、`TASK_AUDIT_TOKEN`，当前代码要求 ARM64、136 字节结构和 8 字令牌；部署仍需实证。
4. 实际沙箱拒绝网络、个人资料、凭据、管理句柄和外部代启动的合成正反对照。[sandbox-exec / sandbox_init 已弃用](https://keith.github.io/xcode-man-pages/sandbox-exec.1.html)，系统不再支持或策略不能覆盖固定调用链时，停止而不扩大允许表。
5. 现有受保护测试探针及认证连接。程序不读取测试 stdout/stderr，不从输出或退出 0 生成覆盖计数。没有真实探针及原 5 秒采集证明时，仍为缺证失败。

原始系统接口、沙箱及上述跨身份操作本轮均未执行。便携测试只验证算法与协议，不能代替这些条件。

## 与现有签收链路接线

`native.mjs` 为候选外受信 provider 增加 `nativeDriver`、`nativeReclamation`。原 `guardedDriver`、deadlineOwner、权限撤回、实际 peer 认证、独立见证及 manager 通信保持。此版本不开放公开 CLI、任意命令、自动派工、runner 或常驻入口。现有安装连接器必须从受保护通道提供实际能力；本地测试的替身不部署。

- `plan.json` 精确字段：`schema binding token base_sha policy_digest identity_digest uid gid baseline site_digest source_tree source_digest go_archive_digest program_digest`。`binding` 沿用 JS `digest(token)`；`source_digest` 为原 `token.input_digest`。`image_digest` 在该分支绑定经审批的原生包/工具/策略，不声称它是 VM 镜像。
- `site.json`：`identity_digest exclusive_until evidence`；`evidence` 恰含 `exclusive_identity no_external_starters protected_services sandbox_denials spi_cross_uid protected_probe` 六项实际证据摘要。有效期必须覆盖原硬截止。不得填占位摘要或拿旧样本追认正式任务。
- `approval.json` 恰为 `plan_digest program_digest site_digest`，须与独立批准的本代内容一致。Python `digest` 是 UTF-8、按键排序、无空白的 SHA256；Lease binding 保持已有 JS JSON 字段顺序，二者不可混用。
- root 的 `control.json` 恰为 `binding heartbeat revoked`。只有已认证、未退役的控制端能原子更新它，实际轮询才续心跳，读取不续租。不可交任务账户或日常账户持有这些写能力。
- `native-supervisor.py` 输出受保护的 `processes.json` 和观察端 `observer.json`；文件内含实际停止、双读及目录核销，标准输出仅给摘要。主监督失联时，单独观察端继续清理但不足以形成双端批准。
- 连接器独立确认两名监督进程退出、本代 launchd 服务卸载、许可/全部可写状态不存在、新上下文无旧标记后，才形成 `retirement`。用 `nativeReclamation` 校验原始双端字节及退役记录，传给 `nativeDriver`；驱动还从独立端重新读 `secondary` 和空清单，不能复制主端声明。
- 原生 isolation/inventory/cleanup 有显式 `kind: native-v1`，绑定同任务、完整 SHA、代次、策略、身份、现场证据及两名监督身份。原生证明不含伪造的 `powered_off`、VM 磁盘或介质删除字段。原 VM 条件及失败语义保留；VM/原生证据互换会拒绝。缺原生隔离、单端回执、陈旧/超时/错绑、未知残留均拒绝，不能仅以 native 标记准入。

`processes.json` 本身不是测试 PASS，也不是服务退役证明。只有原受保护覆盖回执及完整原生核销同时成立，原 manager 才批准。真实 IPC、探针、权限撤回及 App 报送仍需原流程独立验收；不新增可绕过它们的自签成功入口。

## 审定后一次管理员准备

本轮只交这些命令供审阅，未暂存、加载或调度任何 Mac 候选。dada/管理员统一执行，不要求用户重复演练。

管理员先将已审 `native-stage.py` 与 `native-supervisor.py` 安装到同一个 root 所有且普通账户不可写的目录，对安装后的实际字节核本交付 SHA256。用受审连接器准备一次 `bundle.tar`，仅含两项固定输入需要的 `source/`、完整离线核验的 `go/`、官方 `go.tar.gz`、`native-supervisor.py` 及上述四份 JSON。全部为普通文件/目录、无符号链接；包的完整 SHA256 与本代 plan 需独立审批。凭据和原日志不进包、不交付。

```sh
# REVIEWED_TOOLS / APPROVED_BUNDLE / APPROVED_SHA 由管理端已审记录提供。
# 暂存拒绝已有代次，不会启动服务。运行前审批及本代租约必须有效。
sudo /usr/bin/python3 -I -B "$REVIEWED_TOOLS/native-stage.py" "$APPROVED_BUNDLE" "$APPROVED_SHA"
```

唯一目标为 `/Library/PrivilegedHelperTools/multica-native/<完整 binding>`，描述文件固定 `xyz.multica.native.<binding>`，`KeepAlive=false`、无自动重派、无 Mach 服务、无原始日志。`AbandonProcessGroup=true` 防止 launchd 的默认进程组回收误止独立观察端。stage 失败留本代失败记录，不复用目录。stage 完成仍需 root 管理端实际核准现场证据、只读工具/源码、身份和包字节。

仅当独立 QA/架构允许现场后，由管理员对**这一代**运行：

```sh
sudo /bin/launchctl bootstrap system "/Library/PrivilegedHelperTools/multica-native/$BINDING/service.plist"
```

[launchctl system 域修改需要 root](https://keith.github.io/xcode-man-pages/launchctl.1.html)。不在本阶段执行该命令，不设置免密 sudo。真实控制续租/撤销由原已认证连接器承接；没有连接器就不加载。

撤销时先经原控制入口关闭再派工/续租，原子写本代 `revoked=true`。等待原 120 秒内双端按实例核销及停止，不通过卸载服务替代任务回收。确证监督端已退、任务及未知清单为空后才 `sudo /bin/launchctl bootout "system/xyz.multica.native.$BINDING"`。独立复查只删除本代服务、本代只读输入/工具及状态目录，查无同代许可/可写目录，再验证新上下文无旧哨兵。任何未知保留封停和原首因，不杀未知服务、不删除/复用未核清目录。

## 本地复验

使用 README 的一次性离线低 UID、无宿主挂载环境。便携 Python 可在另一相同隔离配置、预装 Python 的固定本地镜像中运行；不得把这些 Linux 结果写成 Darwin 实测。

```sh
node --test scripts/mac-validation/native.test.mjs
python3 scripts/mac-validation/native_supervisor_test.py
node --test scripts/mac-validation/*.test.mjs
```

当前真实跨 UID、动态跨组/原组长先退、清理中再派生、控制退出、原 90/120 秒、外部代启动拒绝、系统服务保留、服务卸载及真实探针均待 dada/管理员在审定后统一验证。若任一必要来源无法提供，该入口保持停用，按确切缺口回交。
