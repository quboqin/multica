# 独立 Mac 检查切换候选

MAGI-118 当前候选、现场入口及一轮实测的模型限制见 [HANDOFF.md](./HANDOFF.md)。本轮没有新的现场准入或真实 Mac/App 回执；下述旧窗口与历史回报不可复用。

本地阶段 B 准备，未启用、未推送，不改变现场 M 的部署或批准。沿 MAGI-97 已审合同，只迁移安装矩阵的 macos-latest 一格及 macos-processtree 作业。Ubuntu、Windows（PowerShell 5.1/7）、macos-runtime full、Darwin vet、其他检查、构建与发布依赖均保留。ci-scope 的 success/skipped 严格判定不变；失败、取消、缺失不能成为成功。

## 同一迁移 PR 的顺序

1. 当前 M 的真实独立两项执行、清场、App 4739483 的两条 PR Check 及独立审定必须先闭合。普通 UID 无密样本、离线夹具、Mac 迁移读回、M 的 CI 其他项成功都不能代替这些事实。
2. 管理员保存规则快照，在不改变 strict 24712889、Actions 15368 的 ci-gate/mobile 及其他规则的前提下，追加同目标、无 bypass、来源明确的 mac-pr-install-v1 与 mac-pr-processtree-v1（App 4739483）。只读核实际有效规则及合并框。保留旧托管作业的合法新提交须分别证明“缺安装”“缺进程”由对应新 Required Check 阻断；其他失败引起的 blocked 不算证据。拿不到来源绑定或独立缺项阻断实证，禁止继续。
3. 只有前两步和独立阶段裁决均通过，负责人才能授权把本切换候选的最终完整提交 F 正常同步原 PR42。F 若有任何新改动或基线推进，应重新固定 SHA/tree/input、远端源和 B、有序 merge 双亲及同树、完整差异、批准与部署/模板。M 的回执不属于 F。禁止先推删作业再补规则；本地 patch 可提前评审，不能提前推送或启用。
4. 对实际 F 重新独立实跑两项并按原代次、原签名/时限和清理验收，由专用 App 报到 F；同一 F 的 PR 事件 Actions 真实产生 ci-gate/mobile。四项都有效、所有保留检查无异常、严格跟上基线、讨论解决并完成评审，才可交合入。先到的两条 Actions 绿色、M 的独立绿色或 synthetic merge 上的检查均不能借用。PR merge ref 若树不一致或 GitHub 实际判定对象不明，保持冻结，不双挂同一回执。
5. 合入得到实际 P 后，按真实 push before/P 重新选测并取得 mac-push-install-v1、mac-push-processtree-v1 及同 P 的 CI/Mobile Verify push 结果。即使 P 与 F 同树也不是同 SHA。发布责任人实际打标签前须经已有受保护 verifier verify-push P 与本读端，对照真实投递的before/P、独立最新Check ID及原摘要digest，读前/读后核当前授权；标签verify再重读四项及同P当前放行依据。缺当前权威读回、已撤销或旧绿未失效均拒绝，不凭静态文件准入。发布Actions只读结果，不派工或写Mac Checks。

## 读端边界

check-release-ci 保留精确 P 最新 qqb_main push 的 CI/Mobile Verify 验证，复用已有 github/listRuns 的 filter=all 完整分页、objects 的无替换 Git 对象/祖先/diff 以及 policy.decide。release.mjs读取已存在schema2 App摘要并返回摘要digest；verifyCurrentPush在四项读回前后复用原checks.verifyPush，核真实签名投递、最新记录、撤销和各次稳定性，再核两次独立结果与所读Check ID/摘要完全一致。Git祖先本身不能证明实际push.before；该值仍须由受保护原投递及对应摘要核验。

固定公开App ID4739483，区别于安装ID157022661。同名generation必须自1连续且每一相邻Check ID严格递增，独立最新记录须与当前读取一致；缺代/倒序/重复/歧义均拒绝。两项同仓、ref、before/P、tree、deployment和现行policy，重算选测、命中及paths digest。应测仅收success/PASS及执行清理证据；未选仅收可重算的skipped/UNMATCHED。错来源、跨部署冲突、坏信封、缺分页、较新失败/取消/待办拒绝。删除此前误加的统一七日发布硬限；七天原指配置Required Check的近期成功，不是发布失效期。同P较旧但当前权威核验仍有效的记录可读回，未来/倒置时间、真实授权到期/撤销/缺证仍拒绝，不延长原六小时租约和90/120秒。

**发布当前权威接线已成本地候选，尚未生产验收。** 标签前改走受保护 `verifier release-session P tag until`，同进程接真实 services/四项/verifyCurrentPush；holder 独立核真并借公开 GitHub artifact 挑战、原 reporter 固定非 Required 回执连到标签两阶段只读验收。完整参数、根配置/公开部署绑定、bootstrap 两新增模块与 launcher 字节迁移、共同有效期、重启冻结、官方接口依据及现场缺件见 [RELEASE-SESSION.md](./RELEASE-SESSION.md)。独立审定和真实同版正反验收前继续阻断。旧默认 CLI 缺 services 仍失败，不能把静态文件、变量、Git 祖先或旧绿当当前权威。
release verify 作业只加 contents/actions/checks read。其他发布者的 write 权限、作业及依赖不变，不加入 App 凭据。原签发身份、同代撤回、原生与 VM 测试路径和日历不改；发布会话仅复用原角色与受保护接线。

## 回退及现场边界

阶段裁决前保持 M、旧工作流及原规则现状。追加保护后未合入的回退先证旧门禁完整有效，再由管理员按快照处理增量；不私自删除新必需项。已切换后先冻结合入和发布，维持四项来源保护，经受保护 PR 恢复旧矩阵/作业/依赖与发布校验；PR 和实际 push 真过后才允许撤新检查。旧托管 Mac 无法运行或独立端失联时继续冻结，不临时放宽来源/跳过或强推。

最新用户允许现场跨原22:00吉隆坡排期；实际截止和完整六小时独占由 dada/momo 在现场核实。这个授权不提供本地候选现场准入，也不授权本轮推送、切换、App签发或发布。本轮 CI 准备独立于正在进行的 M 迁移，不重派现场工作。
