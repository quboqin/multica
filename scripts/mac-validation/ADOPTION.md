# 单轮实跑与逐对象采用协议（MAGI-120）

这是 MAGI-118 二次交付的待审离线实现，不是现场许可。本轮不推远端、不改保护/权限、不签发、不写真实 Checks、不执行 Mac。源提交 C 与三个预定空提交 N1/N2/F 的完整 SHA、tree、input、模块摘要以随附 manifest 和 objects.json 为准，名单不得写入 C 的源码树。

## 已实现的边界

`adoption.mjs` 是新增的受保护第20个模块。原7个 native Python 程序、两项测试命令/断言和 policy 路径不变。部署必须重新核 bootstrap、20模块、7程序、模板与完整源码摘要，不能在旧 holder 上散换文件。旧现场 r1 的提交、93路径及日期常量不能套用。

受控 operator 仍仅通过原 `control pr42` 收件 C；原 supervisor 在 test UID 串行执行安装8项及进程两例各3轮/每轮1000次。`arm` 在受保护 holder 中先持久记录每命令的一次使用，再准许认领；manual/retry 在单轮配置下拒绝。后续目标进入 controller 时只调用验证，不创建 attempt、租约或 prepare。普通PR不继承 C；普通push先由受信端依据真实 #42 合入元数据分类，不属于迁移则走原路径。

C 的原 schema2 运行/清理和 Check 原件保持原文。`verifier adoption-seal` 经现有 verifyCandidate、独立授权/manager账本和 GitHub原检查核真，封存源摘要。要求每项只有原一代、真实native exec/wait、退出0、物理清理、原lease未过期及完整环境输入。原件被替换、较新代、取消/撤销/未决授权、物理状态未知即不能再采用。原job可按旧规则变stale，不能清stale冒签；源原件与另账仍保留，关闭未合入或错误事件不能成为合法目标。

## 树外批准，避免自引用

1. 新部署 manifest 的 `adoption` **只含** `executed_sha`、`nodes:[N1,N2,F]`，不含 deployment 自身、plan摘要或结果。bootstrap 固定20模块，并把这份已签的路由绑定传给各角色。
2. holder-config 的 `adoption_plan` 是既有 control key 签署的 `adoption-plan` 信封。record 精确字段见 approvedPlan：schema/repo_id/pr/source_ref/base_sha/executed_sha/nodes/tree/input_digest/environment_digest/deployment/approved_at/expires_at。先定 C/空提交和 manifest，再算 deployment，最后签 plan；没有循环摘要，也没有新增密钥或签发权限。该原批准不得续长源lease，capture再次核 plan截止不晚于两项原lease。
3. `environment_digest` 由实际native receipt的命令/相对cwd/Bash/Go/tools/execution_policy、原模板摘要、Node/bootstrap、20模块/7程序和镜像重算。实际源码是 objects.source 的完整mode/path/blob/length/batch，非路径白名单。guest只得到 C 的只读无.git源码、原私有环境和工具，不接收目标SHA、目标Git元数据或目标构建注入；目标绝不创建新执行token。源实际lease/测量/回执亦进入source_digest，不能用表格布尔值声明等价。
4. 每次形成真实head/试合并或push后，既有审批端在树外分别签 `adoption-target`：plan_digest、subject_sha、event、pr_head、merge_sha、before、after、independent_digest、expires_at。subject是独立核定的**唯一GitHub合并框求值对象**，不能拿 Actions head字段猜。holder可从固定受保护 `adoption_targets_path` 逐次读签名记录；无文件时可用启动时受保护的 adoption_targets。未知/错签/过期拒绝。
5. F/P 另需 `adoption-activation`：plan_digest/rules_digest/probes/branch_scope_digest/expires_at。rules_digest绑定当前有效rules及完整24712889规则集，核 active/strict/无bypass、仍允许正常merge commit、原Actions两项和App两项来源。probes各含独立merge_box_digest、实际求值subject、missing项、完整Checks摘要。根端重读N1/N2 Check列表及对应target批准；缺另一项或异源、摘要变化均拒绝。branch_scope_digest必须由独立审查证明整个required分支范围有正常承接通路后签发；本实例只跑 C，不能据此声称其他PR已准备好。缺此结论不激活。

所有这些信封只由原受保护审批/保管通路提供；候选、Actions、人工模板和test不能提交真假结论或获得签发钥匙。公开环境变量、标签、Draft和时间均不能激活。固定路径由 root 配置给出且逐次 protectedBytes 核owner/祖先/符号链接；不接受调用方传文件路径。

## 正常次序与准确入口

独立复核通过后才由父单安排正常快进原PR至C。首写前及恢复时两份独立观察核真实原分支/base/head、pull head/merge ref、PR API mergeable=true、有序双亲[B,C]、同树、Git/API全差异和两项命中、input。离线包没有伪造这些将来才会形成的GitHub引用。

原操作者仍使用受保护 launcher：

```sh
/usr/bin/python3 -I -B /Library/MulticaMac/native-launch.py /Library/MulticaMac/operator.json control pr42
# 原 manager/intake/controller/reporter/watchdog 角色必须已同版部署且获准
/usr/bin/python3 -I -B /Library/MulticaMac/native-launch.py /Library/MulticaMac/operator.json verifier adoption-seal
```

此处是审查用接口，不是本轮现场操作指令。C实跑/清理的两项真实schema2结果及独立见证齐全后，管理员才按MAGI-120追加同源required，分别在N1/N2核合并框Expected的真实缺项，不把总blocked或Draft当反例。

之后每个目标由已有受信角色读取其树外批准并调用：

```sh
# N1仅报进程采用；N2仅报安装采用；F/P报两项
... verifier adoption-publish SUBJECT pr
... verifier adoption-verify SUBJECT pr
# 仅真实 push 后：SUBJECT=P
... verifier adoption-publish P push
... verifier verify-push P
```

上面省略号代表完全相同的原launcher前缀。N1/N2/F单父依次[C,N1,N2]且完整tree/input与C相同；试合并要求当前[B,head]及同树，真实P只允许GitHub正常merge commit、#42已merged、push原投递before=B/after=P/非强推、当前qqb_main=P、有序双亲[B,F]。squash/rebase、manual假push、旧ref、额外head/base/字节/模式/工具差异均拒绝，不派第二轮。

App在各subject上新建schema3 `adopted-execution-v1` Check，保留 executed_sha=C、subject_sha、executed_on_subject=false及源scope任务/代/Check ID/完整摘要、清理/exec摘要、输入/环境/部署、批准/目标摘要、期限、撤销前沿。禁止采用决定转引另一个采用决定。reporter先建非终态原ID，holder重新核当前授权并持久决定后才可将**同一ID**完成success；写入未知仅按原ID核销，不另POST成功。

## CI与发布实际接线

C已预置双路径，但保留旧Mac作业、矩阵格和backend汇总依赖。普通PR/push选择原路径。#42缺有效采用/激活证据时，changes明确非零，原ci-gate非成功且不会先分配托管Mac。F/P两项采用齐备后，changes通过 `adoption-ci.mjs prepare` 产生随机公开artifact挑战；原受保护verifier按真实run/attempt/工作流原blob/subject/阶段/唯一nonce核验，并产出原App非required `mac-ci-authority-v1`。Actions consume只读核来源、两项原摘要、规则激活、当前撤销前沿及共同30秒，随后才选择Ubuntu/Windows安装和跳过旧Mac进程项。最终ci-gate再做**新nonce的独立阶段**，不能用矩阵选择阶段的旧回执解锁最终汇总。

受信端每个实际CI阶段的接口为 `... verifier adoption-ci SUBJECT pr RUN_ID`（push用push）。只读公开API读取真实run/artifact，不下载原日志/制品内容，不给App加Actions权限。实际准入须安排原有值守及时调用；无挑战、错attempt/工作流/多nonce、匿名配额或时序不足即阻断，不能靠变量续期。源撤销发生在两阶段之间，第二阶段无许可；一次consume状态写入consumed，重放拒绝。

原required ci-gate/mobile仍由Actions15368产生。P的真实两条push Actions结果不能用PR/手动结果代替。release读端同时兼容原精确schema2和新schema3；新P调用根端逐对象verify，原release-session标签前与begin/complete双阶段都再核当前源/目标/Check ID/见证和真实tag→P，原30秒及原ID对账保持。MAC_RELEASE_DEPLOYMENT/UNTIL与受保护release配置仍须真实审定；它们不是采用开关。adoption模式下 approved_sha/operator/revoke仍钉C，release.pin.head与真实target批准钉P，不能把源配置改成P后借旧源原件。

## 撤销、未知和停止

源cancel/revoke在capture时已影响独立授权；controller尝试先撤回采用结果，再按旧规则处理原job，不清stale。holder先持久 revoked，再由固定reporter为先前目标追加同名failure原ID记录，原C实跑事实不改写；失败写入未知时不谎称公开撤回完成。撤回能力在正向批准过期后仍只可发布失败，不能新造成功。真正的GitHub写入/分布式先后不在离线伪装成原子事务；末次有效读回之后才发生的新撤销不能追溯撤回已完成合入，必须冻结标签与后续发布。

仍保留原90秒失联、stop+120秒回收、6小时硬限、wait后5秒封存；新协议无租约/prepare/exec入口。原始记录、采用、失败/未知和撤销账全部保留。storage_uncertain/待定POST/错误ID/过期/缺证均冻结；不得清账、续原授权或跑第二轮。

## 尚待真实独立证明

BLK-01已新增采用路径，BLK-02已恢复旧门禁并加入受信挑战，但**真实远端ref/merge-box求值、规则双缺项、分支范围正常承接尚未证明**。BLK-03 App4739483/安装157022661的真实mTLS权限/单仓/独立读回仍0。BLK-04新增CI两阶段与原release双阶段的公开artifact可见性/匿名配额/30秒时序和公开变量/受保护配置尚未生产验证。旧r1现场绑定须原交付端重制、首写及恢复双核；本包不含私钥、有效批准或现场执行件。

以上缺任一就保留旧路径/非成功汇总，不能推断允许现场、改保护或发布。机外接管、新维护窗口、20模块/7程序迁移和源C模板亦须原独立审批。Mac App打包保持原release作业另行尝试。
