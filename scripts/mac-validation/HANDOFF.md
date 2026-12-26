# PR #42 固定候选交接（MAGI-118）

本文件是待审交接，不是现场执行批准。当前回交的完整 SHA/tree/input 以随附 manifest 为准；部署配置不能填写本文件中的占位值。候选接续原功能分支，复用 B6 `6a3feee2ca77fb2ad2d822b84b57c757b0181bc4`，并合入主线 `e421aa07bdcb129b40b34e5e70e71722a73ac1e9`。没有实体 Mac、App 签发或 Checks 写入实测结果。

## 本轮范围与验收

| 要求 | 本候选交付 | 尚未证明 |
| --- | --- | --- |
| 两项在 test 账户执行，不注册 runner | 原受控 launcher、固定 Bash/Go 命令、单槽和独立回收均复用 | 现场账号/权限/维护窗口/同版部署、两项真实运行 |
| 保留真实失败、缺项和提交绑定 | 原 policy/intake/checks 与 B6 发布核验拒绝路径 | multica-magic 实际权限、投递及独立回读 |
| 保持现行保护与其余 CI | 本地仅准备旧 Mac 两项替换；Mobile、诊断入口、其他 job 保留 | 两项新来源 required 尚未配置，禁止提前切换 |
| PR/合并/标签证据衔接 | 下述准确断点和既有可执行接口 | “仅一轮实跑覆盖全部提交”不受现有模型支持 |

本单没有新增 FR/NFR 编号、接口或埋点定义。沿用 MAGI-97/98 合同；不改文档产品、数据模型和测试命令，不产生新产品埋点。验收以本单上述四项为准。

## 与已发布版本的差异

v0.10.1 的业务、限定 CI 例外及 v0.10.2 的 What's new 从当前主线完整保留，MAGI-114 移除每日 CI 的变更也保留。`ci-scope.mjs` 与 `.github/ci-paths.json` 沿用当前主线，旧例外不会扩展至本候选。B6 与主线冲突只涉及 backend 的 dependencies/映射及 installer matrix；保留主线 `target_sha` 诊断条件，采用 B6 的两项迁出。Mobile Verify、macos-runtime、Darwin vet、Ubuntu/Windows 安装和 macOS App 打包均保留。

候选包含完整的阶段 B 工作流，所以只能先离线评审。当前线上规则 24712889 为 active、strict、bypass=[]，仅要求 Actions 15368 的 ci-gate/mobile；移除旧作业前必须建立 App 4739483 两条来源绑定的 required 保护。不能仅把 Draft 当作保护替代。未将此候选推到原 PR，未修改保护或公共变量。

## 首轮与一轮限制：必须先裁决

现有源码存在三个明确断点：

1. `intake.mjs` 的 `verifyPull` 要求远端 PR head/ref 等于 tested_sha、当前 base 相等、mergeable=true，并验证 GitHub merge 的双亲 `[base,head]` 及与 head 同树。因此离线候选 F 不能在 PR 仍指向旧 M 时通过 `control pr42` 作为 F 的正式 PR 测试；`control manual` 又产生不同事件/检查名，不能充当 PR 检查。
2. `CUTOVER.md` 的既有顺序要求旧作业仍在时先取得真实两项 App PR 检查、追加来源绑定保护并逐项证明缺项阻断，随后才推删旧作业的最终 F。F 与初测 head 不同，原 intake/approval/template/result 都绑定 SHA，不能转用初测回执。
3. GitHub 正常 merge/squash/rebase 后得到实际 P；`checks.mjs verifyPush`、`release.mjs requirePushChecks` 另要求 event=push、真实 before/P、tested_sha=P、同 P 的最新代次和独立权威。F 的 PR 结果即便同树也无法成为 P 的 push 结果。发布标签必须指向 P，不能反指 F 或挪用旧绿。

所以本候选可供完整代码审查，**尚无符合“一轮固定提交实测→切换→正常合并→发布”全部约束的现场执行候选**。这不是靠重试、runner 注册或补一个变量能消除的阻断。不得以本地回执写成 Actions 成功。

仓库现有模型支持的最小路线是：旧作业保持的引导候选 C（先正常合入最新基线，仅迁入已审控制组件，不移除旧 job）→审定并实跑 C→绑定来源追加两 required 并分别核缺项阻断→正常推最终切换 F→独立实跑 F/四项 PR 检查→正常合入实际 P→按真实 push.before/P 重新选测和实跑→四项 push 检查→标签前与标签内双核。C/F/P 各自重新批准并保留证据；超出本轮“一轮”的执行次数不能自行安排。

若坚持仅一轮，需要架构先审定新的、可证明的跨 C/F/P 证据合同及可信转换接口，修改精确 SHA/事件绑定与引导顺序，并定义失败撤销、代码或基线变化拒绝、实际合并树和来源校验。现有代码没有该能力；本轮没有实现同树即复用、静态授权文件、豁免开关或保护绕过。请先裁决次数或合同，不能直接执行本候选。

## 获审以后交给现场的实际入口

先核当前 PR/base/head/tree/input，与随附 manifest 一致；重新生成完整受审 manifest、19 模块和 7 原生程序摘要、两模板、部署与 operator 配置。不是把 B6 的旧 deployment 或签名拷过来。`NATIVE.md` 的 17 模块旧清单由 `RELEASE-SESSION.md` 的 19 模块说明补充，真实 bootstrap 严格核 19 项。

原受保护入口，必须由已批准操作者运行，不在 `test` 账户手工执行 launcher 或持有凭据：

```sh
/usr/bin/python3 -I -B /Library/MulticaMac/native-launch.py /Library/MulticaMac/operator.json control pr42
```

该命令只提交固定批准的 PR #42 意图，不是一条独立完成全部测试的 shell 命令。同一代部署的 manager/独立 watchdog 必须已在场、原两写门受审，镜像/来源和 site 证据有效；intake accept、controller tick、manager serve、reporter report 使用 `NATIVE.md` 与 `runtime.mjs` 的原角色流程。不能在缺这些部署能力时声称入口可用。批准及签发留在候选之外。

受控 supervisor 在专用 `test` UID 执行原命令，两项串行、各一次任务；Go 命令内三轮不缩减：

```sh
# cwd: reviewed source root
bash scripts/install.test.sh
# cwd: reviewed source root/server; approved Darwin ARM64 Go 1.27.4
go test ./internal/daemon/processtree/ -v -count=3 -timeout=5m
```

安装原 8 例和 Go 原两例/每轮1000次竞争保持。运行时 Node 必须是 bootstrap 固定的 v22.22.3，离线 Linux 测试 Node 版本不是现场版本替代。工具只读、私有 HOME/TMP/空缓存、禁止候选联网/凭据/控制 socket、SPI 和 sandbox 拒绝项、UID 独占及原实例退休均需现场独立证明。尚未开始时 execution=not_started，exit_code/signal=null，不能写 PASS。

## 脱敏回交格式

附件 `receipt-template.json` 是人工交接模板，**不能被当作 Checks summary、签名或授权输入**。未知填 null，失败照实填。每项保留实际任务/代/开始结束/exec-wait/原停止时间/清理/独立回读证据摘要；Check 只记录真实 ID 与来源。不得附原始日志、账户目录、证书、私钥、token 或完整进程清单。

机器检查必须由原 reporter 生成 `checks.mjs summary()` 的 schema2 原字节，独立 reader 核 GitHub Check ID/app/head/完整摘要与当前权威、原投递和最新代次一致。人工 JSON 和截图不能替代。安装和进程项缺任一、失败、取消、错误 SHA/App、缺清理、未知执行、存储未证或失联均保持阻断。

## 初始状态、停止与恢复

本轮初始状态：无新现场执行、无新签发/临时授权、无新服务、真实两项和 App 回读均未完成；旧窗口及短时签发全部失效。MAGI-119 提供新的脱敏现场准入，不重问已确认的权限与 MDM。未准入时保持派工与 Checks 两写门关闭。

身份/基线/提交/部署漂移、旧启动者或实例未退、权限/维护证据不足、缺实际截止或恢复接管人时禁止启动。运行失败保留首因与真实 wait；心跳失联90秒、六小时硬限及真实撤销取最早，清理不晚于原 stop+120秒；执行结束5秒内封存，发布共同见证30秒不延长。清理或状态未知时冻结，不能重试新代、清账、批杀或自行重启。

停止/撤销走原受保护 `control cancel|revoke <subject>` 和独立监督回收，保留原 journal/签收/清理状态；只按已证实例和资源操作。失败的回收必须交独立现场人员处理，不能把退出非零当作未产生副作用。实际运行前须有受审同代停止、机外接管与恢复安排；本单不执行这些动作。

## 发布与权限缺口

App 4739483、installation 157022661 只作已知标识；实际 Checks write、metadata/contents/PR read、回调事件、角色 mTLS 与独立只读回读尚待 MAGI-119 核实。不得从安装记录推断可签发，不取得私钥。规则新增属于管理员受审操作，本单不写。两 public MAC_RELEASE_* 变量、同代受保护发布配置、实际 P、artifact 可见性/配额及共同30秒链路也尚未生产验证。

P 的四项真实 push 结果全部有效后，原发布人使用 `RELEASE-SESSION.md` 的 verifier release-session P v0.10.3 until；标签 verify 再经两次 artifact 挑战和原 App 非 required `mac-release-authority-v1` 回执读当前权威。缺项、撤销、过期、错 attempt/摘要均拒绝。MAC_RELEASE_* 只提供公开绑定元数据，不授权。打包作业不迁移，Mac App 仍由正式发布单按现有作业尝试。

回滚优先保持原主线和规则现状。本候选未同步时无现场回滚；实际切换后先冻结合入/发布，经正常 PR 恢复旧作业、矩阵和依赖，真正检查通过并经管理员审定后才撤新增保护。不得恢复旧账本或删除未知记录。
