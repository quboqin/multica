# 单轮实跑与逐对象采用协议（MAGI-120）

这是 MAGI-118 五次交付的待审离线实现，不是现场许可。本轮不推远端、不改保护/权限、不签发、不写真实 Checks、不执行 Mac。源提交 C 与三个预定空提交 N1/N2/F 的完整 SHA、tree、input、模块摘要以随附 manifest 和 objects.json 为准，名单不得写入 C 的源码树。

## 已实现的边界

`adoption.mjs` 是新增的受保护第20个模块。原7个 native Python 程序、两项测试命令/断言和 policy 路径不变。部署必须重新核 bootstrap、20模块、7程序、模板与完整源码摘要，不能在旧 holder 上散换文件。旧现场 r1 的提交、93路径及日期常量不能套用。

受控 operator 仍仅通过原 `control pr42` 收件 C；原 supervisor 在 test UID 串行执行安装8项及进程两例各3轮/每轮1000次。`arm` 在受保护 holder 中先持久记录每命令的一次使用，再准许认领；manual/retry 在单轮配置下拒绝。后续目标进入 controller 时只调用验证，不创建 attempt、租约或 prepare。本单轮部署中的普通通知只作观察，不创建任务或与受控意图形成冲突；整个 required 分支的普通 PR 仍须由既有独立承接通路处理。普通 push 由受信端依据真实 #42 合入元数据分类。

C 的原 schema2 运行/清理和 Check 原件保持原文。`verifier adoption-seal` 经现有 verifyCandidate、独立授权/manager账本和 GitHub原检查核真，封存源摘要。要求每项只有原一代、真实native exec/wait、退出0、物理清理、原lease未过期及完整环境输入。原件被替换、较新代、取消/撤销/未决授权、物理状态未知即不能再采用。原job可按旧规则变stale，不能清stale冒签；源原件与另账仍保留，关闭未合入或错误事件不能成为合法目标。

## 树外批准，避免自引用

1. 新部署 manifest 的 `adoption` **只含** `executed_sha`、`nodes:[N1,N2,F]`，不含 deployment 自身、plan摘要或结果。bootstrap 固定20模块，并把这份已签的路由绑定传给各角色。
2. holder-config 的 `adoption_plan` 是既有 control key 签署的 `adoption-plan` 信封。record 精确字段见 approvedPlan：schema/repo_id/pr/source_ref/base_sha/executed_sha/nodes/tree/input_digest/environment_digest/deployment/approved_at/expires_at。先定 C/空提交和 manifest，再算 deployment，最后签 plan；没有循环摘要，也没有新增密钥或签发权限。该原批准不得续长源lease，capture再次核 plan截止不晚于两项原lease。
3. `environment_digest` 由实际native receipt的命令/相对cwd/Bash/Go/tools/execution_policy、原模板摘要、Node/bootstrap、20模块/7程序和镜像重算。实际源码是 objects.source 的完整mode/path/blob/length/batch，非路径白名单。guest只得到 C 的只读无.git源码、原私有环境和工具，不接收目标SHA、目标Git元数据或目标构建注入；目标绝不创建新执行token。源实际lease/测量/回执亦进入source_digest，不能用表格布尔值声明等价。
4. 每次形成真实head/试合并或push后，既有审批端在树外分别签 `adoption-target`：plan_digest、subject_sha、event、pr_head、merge_sha、before、after、independent_digest、expires_at。push 批准还必须含 `merge_decision_digest`，引用下述 F 原决定。subject是独立核定的**唯一GitHub合并框求值对象**，不能拿 Actions head字段猜。holder可从固定受保护 `adoption_targets_path` 逐次读签名记录；无文件时可用启动时受保护的 adoption_targets。未知/错签/过期拒绝。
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
# N1/N2 由 controller 收件核销为 observed / merge_allowed=false；通用 verify 仍要求两项
# F：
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

## 三次交付：精确收件、探针和合并责任端

一次名额在实际 arm 前核原 control delivery/request ID、候选 key、#42/B/C/ref/试合并及当前完整 inspect，先持久绑定 `adoption_source`，再消耗每命令名额。seal 只取此 job，按原接收时间验证同一签名意图，不续期。普通通知先到、后到、其他同 SHA PR 都不能占用 C 名额。此部署不承担其他 PR 的执行。

controller 的目标入口为 `observe(request, delivery)`。holder 从原投递再次解析请求，在 head/merge 中只接受一个有效的外部批准求值对象；N1/N2 各验证应有项的原 ID、私账最高代、决定/摘要及另一项确实缺失，再保存观察。F 激活必须复读这些私有观察和原批准。线上 Expected 见证仍由独立端提供，观察不是绿灯。未知写或较新未决代冻结整个目标。

采用验证的末次复读比较源、完整目标批准、激活/规则/探针、撤销前沿、最高私账/公开代、原 ID、摘要和期限。前沿仍保留全部控制授权、报告/恢复、物理活动及退场状态；原始 webhook 队列不再充当撤销。当前目标的 PR、源 ref、base/main 及 merge 父链仍逐次从真实 API/Git 核实，因此无关 PR 或合法关闭/push 到达顺序不能误撤证据，真实分支变化/撤销仍阻断。

Actions prepare 在原五分钟上限内等待唯一两项且已激活的 F/P；C/N1/N2 不会获得独立模式。consume 可等待原 ID 的合法 queued/in_progress，完整校验当前 nonce/run/attempt/stage/摘要/30秒；重复、错源、换 ID、失败、撤销或超时阻断。只有该原 ID 的成功终态和末次复读才能解锁。

在 F 合并前，既有受保护责任端调用 `verifier adoption-merge-ready SUBJECT pr`。这是只读核验，不调用 merge、不增加 App 权限。它双读四项（Actions15368 ci-gate/mobile 的当前真实 workflow run/attempt/suite/Check，加上 App 两项原 ID/代/摘要）、当前规则/探针、目标批准、撤销和有效期，封存最多30秒的 `merge_decision`。截止不超过原批准。既有受信合并执行端必须在该截止前再次消费这份决定，按 expected_head=F 执行原有正常 merge；禁止凭旧绿色手动延迟合并。

合并后，**同一个既有受信责任端**核真实 PR `merged_at`/P 与父链，沿原 control 签署树外 `adoption-merge`，record 精确为 `decision_digest expected_head merge_sha method merged_at`，method 必须为 merge。由 root 固定 `adoption_merge_path`（或受保护启动配置 adoption_merge）装载。P 的新 target 批准必须引用该原决定。P holder 再核此签名、真实 GitHub merged_at 落在原30秒内、F 的实际求值对象和两项原报告/最高私账、原 Actions 检查与 run attempt；缺原决定/报告、未决或撤销均不接纳。之后才走既有 P 四项和标签双读。

现有 controller tick/drain/audit 在取得控制器账本锁前调用根端 expire；已获准的 tick grant 先在 holder 本地检查并持久封停，再允许后续取令牌。schedule 不作为本部署许可的监督入口。目标/源授权截止或撤销时先持久封停，再按既有 reporter 追加失败 Checks，保留原件；写入未知保持阻断。线上须证明已有监督循环按截止值守并能完成公开失败回读。GitHub 的静态绿色 Check 本身不能原子限制人工 merge 的时间；若既有受信合并责任端不能保证在决定截止前操作，或独立截止监督不能交接，**停在 F，不能合并**。本实现没有给专用 App 增加 merge/Actions/管理权限，也没有声称上述外部责任端已配通。

## GitHub 合入时间与持久恢复边界

`adoption-merge.merged_at` 必须与真实 PR 原文字节一致，只在此外部字段边界接受规范 UTC `YYYY-MM-DDTHH:MM:SSZ` 或 `.sssZ`，并以日历往返校验拒绝归一化日期、偏移、非规范精度或空值。内部签发和截止仍使用原严格毫秒格式。整秒 T 代表 `[T,T+1000ms)`；它的整个精度区间都须落入原授权 `[issued_at,expires_at)`，不能仅有交集。毫秒值按原精确边界校验。签发为 `.500Z` 而原 PR 只给同秒整秒值时不能证明合入在签发之后，须拒绝，不回取整签发、不向后延截止、不擅自给回执添加精确时间。签发为 `.000Z` 且整秒末尾早于截止的同秒路径可证明合法。原30秒上限不变。

holder 在读网络前，按本轮 plan.approved_at 起点复核既有签名投递流及归档 HMAC。#42 未合入关闭、基线/目标/源分支改变或计划外 head 会留下永久终止记录；之后同 head 重开也不能借旧批准继续。计划内 head、正常 F 合入关闭和无关 PR 保持原语义；PR 与 P 目标还显式独立读取实际源 ref。新一轮不能清除此终止记录来复用旧名额。

CI 首个终态与最末读都固定同一个 ID 和同一摘要，输出 independent 前再核原等待截止。P 在回查 F 已封存的 Actions run 时，还读取对应工作流的最新运行列表，更新 run 已排队且无同名 Check 也会阻断。

P 仍不创建执行 job。holder 用既有 witness key 对只观察的 B→P 结果、原请求、投递与采用观察摘要签署 `adoption-transfer`；controller 将原观察和证明随现有受见证账本保存。重新打开时按原投递签名/语义和转移签名回放游标，保留原 push job 的顺序与恢复校验，拒绝缺失、篡改、重复、分叉和断链。这个历史游标证明不是新的执行许可。

到期本地封停、终止记录不依赖 GitHub 令牌可用性；公开失败回报仍可能因令牌或网络失败而未知。已有独立监督的实际部署、按期运行和公开失败原 ID 回读尚须真实核验，不能由离线 tick 用例替代。合并责任端仍须在动作时拒绝已过期的 merge-ready。

## 最终提交点的收件复核与单次读钟

merge-ready 的签发/截止由同一次可信读钟计算，并取源plan、目标批准、激活的更早截止；原决定在P复核时也必须满足 `0 < expires-issued <= 30000ms`。GitHub整秒完整区间及毫秒半开边界保持原规则。P可以在合入后审计原决定，但实际合入时刻必须仍在原窗口内，不能用晚到的审计续长该窗口。

arm 在token/inspect等待结束后、占用命令名额前再次同步核至最新已认证投递并复核封停、活动槽与原token期限；merge-ready 在最终复读后也调用同一guard扫描最新认证历史，再以单次读钟签发和落盘。最终扫描至持久提交之间不等待外部调用。关闭后重开、ref先变后回、监督端已封停均能阻止在途决定；无关通知不改变本轮资格。此处复用原终止分类和批准通道，未增加执行次数或权限，实际独立监督仍须原责任端验证。
