# 有界发布核验接线（本地候选，未准入现场）

MAGI-118二次交付以 [ADOPTION.md](./ADOPTION.md) 为当前协议；受保护模块现为20项（新增adoption.mjs），7个原生程序不变。以下保留原native/VM与发布接线背景，旧窗口、旧部署批准及旧多轮安排不能复用。

MAGI-118 当前候选、现场入口及一轮实测的模型限制见 [HANDOFF.md](./HANDOFF.md)。本轮没有新的现场准入或真实 Mac/App 回执；下述旧窗口与历史回报不可复用。

固定用途：本仓 `1349369744 / quboqin/multica`，实际合入并收到 push 的 P、一个预期 tag、一个最长五分钟的前台 verifier 会话。这里的五分钟仅限制等待挑战，不改变测试租约、原授权期限、90/120 秒回收或发布结果年龄。原两测试 Check 和 Required 来源不变；新增 `mac-release-authority-v1` 为 **非 Required** 回执，只有原 App 4739483 reporter 可写。

## 入口与权限

经过同版独立审定和正常部署批准后，由原合法部署操作者使用既有受保护入口：

```sh
/usr/bin/python3 -I -B /Library/MulticaMac/native-launch.py /Library/MulticaMac/operator.json verifier release-session <P完整SHA> <实际tag> <UTC截止>
```

这不是本次安装或执行指令。受保护 holder 配置须新增 `release`，**仅**含 `head`、`tag`、`until`、`workflow_digest`。`head/tag/until` 必须逐字等于 launcher 三参数，SHA 等于本代实际批准的 P；workflow_digest 是实际 P 的 `.github/workflows/release.yml` 字节 SHA256。配置由既有保管/审批端保护，本地 CLI 或 Actions 环境不能签发它。`approved_sha`、本代镜像、真实 push.before/P、部署和模板仍按原流程批准，不能沿用 PR F 或 M 的回执。

bootstrap 仍严格固定程序清单，新增 `release.mjs`、`release-bridge.mjs` 两模块摘要；native-launch.py 也有实质字节变化，须走原七程序完整摘要/manifest/部署审签及同版安全迁移。不能在 M 上零散替换文件。没有新增私钥、身份、入站网络、runner 或常驻服务。

verifier 在同一受保护进程以真实 services 调 `verifyCurrentPush` 包围四项读取。holder 经原 verifier mTLS RPC 独立重复计算，保存唯一会话后才由 launcher **流式输出精确 ready 记录**。launcher 继续前台持有子进程并以墙钟和单调钟限制截止；发布责任人只有看到 ready 后才可在原批准发布流程中推这一个 tag。失败、失联或超时退出，不把已经输出 ready 当作最终放行。reader、operator、FD3、mTLS、App 私钥及 writer token 均不进入 Actions。

原 release verify 仍只声明 contents/actions/checks read。它还需要独立审签并设置的**公开**仓库变量 `MAC_RELEASE_DEPLOYMENT`（本代部署摘要）和 `MAC_RELEASE_UNTIL`（与本次受保护配置逐字相同的 UTC 会话截止）；二者都不是布尔开关或凭据，缺失即拒绝。截止只限制等待，不签发权威。实际 tag/P 必须来自 GitHub 环境和 API，并匹配 checkout；变量本身不能授权。两个官方 `actions/upload-artifact@v4` 步骤使用作业自己的运行时 artifact 通道，没有增加仓库 Actions 写权限。其余发布作业、打包、凭据和依赖保持。

## 两阶段协议

1. `release-challenge.mjs begin` 先核真实运行/attempt、同仓、tag push、P、tag 解引用及本版 workflow；产生随机 nonce。小型 artifact **名称**携 attempt/begin/nonce；内容仅固定无密说明，不作为授权输入。
2. holder 只读查询公开 GitHub 的真实 run/artifact 元数据，完整稳定分页；核本代固定 workflow 摘要、repo、tag/P、运行、attempt、时序、唯一 nonce、非过期和小尺寸。未完成上传不会产生可接受的 artifact。只查名和元数据，不下载日志或 artifact 内容。
3. 每个挑战都在 holder 通过原 `verifyCurrentPush` 的新签名见证验证真实 before/P、最新代次、撤销/未知、Check ID 和完整原 summary 摘要；重读两 Actions push run 的 ID/attempt/结论及两 App Check。reporter 先创建 **queued、非成功** Check，完整读回唯一 ID。holder 独立重读这个实际 ID 和原摘要，再重核同代、同序列、最新权威和共同期限，把**绑定此 ID 与完整最终 summary digest 的放行决定先持久化**；只有成功获得该决定的 reporter 才能 PATCH 原 ID 为 success。创建/决定提交失败绝不公开成功。完成前再核根账本顺序及期限，先到撤销或账本空窗仍拒绝。原两道写门及独立角色不变。

   POST 或完成响应丢失时仅完整读回/核对原 receipt 和原 ID。创建意图先落盘，不能因找不到结果而再 POST；已发送完成但原 ID 仍非终态属于写入未知。提交后的 delivery/ack 保存失败不重新制造授权，也不把已提交的早先决定谎称为“提交前失败”。`schema:2` 最终回执显式含真实 `check_run_id`；旧 schema1 成功不当作本协议决定。
4. 标签只读原 App 的回执，读四检查，然后以**新 nonce**提交 complete artifact，其名还绑定规范四项 digest。末次 holder 要求与标签前、begin 同一见证序号/head、同代两项及四项 digest；签名撤销、在途未定、latest/见证变化、错摘要或共同期限已过均拒绝。标签对 complete 回执再核实际 App、部署、repo/ref/tag/P/before、run/attempt、阶段/nonce/artifact ID、两项代次/ID/摘要、见证和共同有效期；本 attempt 只能消费一次。末次回执等待结束后，消费入口还使用原只读身份重新读取当前 tag→P、实际 run/attempt 状态及运行开始点，再核原共同期限，最后才登记 consumed。只移动 tag、旧 P 四项与回执仍绿也拒绝；证明边界止于这些实际读回时刻，不承诺未来变更原子可撤回。
5. 原 checkpoint 有效期至多 30 秒。每条回执不超过该期限、会话截止及 begin 共同截止。若四项读回、第二次上传与正式回读无法在共同期限完成，本轮拒绝；不能靠延长原授权或缓存绿灯解决。新 attempt 必须新挑战。传输限流/不可见/超时也拒绝，现场须验证实际延迟和 API 配额，不声称离线已证。

外部 GitHub REST 的整秒时间由独立 `restTime` 严格解析，内部签名 `policy.time` 仍要求规范毫秒 UTC，不放宽。整秒只表明一个秒区间；同秒阶段先后另由真实 run/attempt、新 nonce、单调 artifact ID、阶段及 digest 绑定。queued/waiting/pending/requested 且身份匹配时只在剩余会话内等待；终止、错绑、歧义均拒绝。rerun 用真实 `run_started_at` 和 attempt 绑定，不以整个 run 的首次 created_at 筛掉新 attempt。

无回执等待的上限是实际 `MAC_RELEASE_UNTIL` 与已有 begin expiry 的较早值，不是从每次调用重新加30秒；这不把等待当新鲜见证。holder 等待时只发现一次固定 run ID，以后每轮真实读当前 run/attempt 与完整 artifacts；只在新挑战出现时核完整来源。只有按固定 P 寻址的 workflow **字节**可缓存，repo/workflow 状态、tag、attempt/artifact 和权威仍真实读回。匿名约60次/小时/出口IP；限流/不可见/共同期限不足均拒绝，不能自动换凭据或扩权。

## 失败后的合法新会话

正常关闭、超时、异常和重启都明确 `open=false/closed=true`，保存旧记录。只有原合法 operator/verifier 可通过同一受保护 launcher 启动 **`verifier release-retry <P> <tag> <UTC截止>`**。三参数仍须逐字等于原保管端当前批准的受保护配置；P/tag/受审 workflow 不变。新的会话截止可以重新限定这一个前台等待窗口，但不能修改或延长任何原控制签名、测试授权/租约或证据有效期；新的真实 `verifyCurrentPush` 会再次核其当前是否有效，已失效即拒绝。Actions 的公开截止元数据须匹配这个新会话，不沿用旧值。

重试入口先在 holder 实际 RPC 入口**按代封闭准入并等待所有已受理调用收尾**，再按保存的内核实例令牌**真实确认旧 owner 和所有旧 reporter 已退场**，保存实例及核验时刻。reporter 由 holder 记录启动意图、PID、grant 实例和真实 close；仅发送 TERM 不构成退场。无实例且没有可信 close 记录、旧进程仍活或旧 B3 reporter 归属无法证明时拒绝。不能按 PID/名称猜测或删账本。

holder 持久登记每个已受理 release 调用的固定角色/方法、代、进入及返回标记，不保存原始请求或凭据。旧 verifier 退出不等于其已受理 poll 返回；retry 封闭旧代后不接新调用，等待其在实际剩余截止内全部结束，最终登记未证或超时则拒绝/冻结，不强杀。重启发现未完成调用记录时不能推定已返回，也不能清账继续。

guard、authority 的 owner、保存、查回以及派 reporter 都绑定原代对象。已受理旧调用可以把真实迟返观测保存到原代；封闭后不能新派 reporter，不能转而使用新 owner。只有调用全部收尾且持久登记可信，才核旧实例退场、未知写，并沿原子切换路径归档；子进程close和持久决定/原ID读回仍按原约定，不用退出非零推定未提交。

退场后沿原读通道逐条核旧 pending/决定的唯一原 Check ID/状态/原摘要。未开始写可以核销；只创建非终态且从未发送完成可记为放弃；发送过创建却找不到唯一 ID、发送过完成仍未定态、错误 ID/摘要或重复都保持冻结。实际已完成成功只有匹配**既存持久决定**才可核销，不能把旧 B3 无决定的绿灯补认成新授权。全部保留在 `release_history`。原 run ID 和最高已见 attempt 从本代、继承 retry、历史及回执共同取约束，不能因一代尚未观察到新 attempt 就退回 null；后代只能收紧。被核销的同一旧终态 attempt 可在真实剩余期限等待递增，不发回执；较旧观测和另一 run 拒绝。即使发现更高 attempt 后因本代不允许中途切换而拒绝，该最高观测也先持久保留。新一代不继承 ready/回执，只收原 run 的实际更高 attempt 与两新 nonce，重核四项与权威，不重打标签或另建 App。

新代切换前先完成旧实例退场与原 ID 核销，然后一次原子保存完整 `owner/session/pin/opened/ready=false`、继承下限、nonce 记录和旧代归档；不先写 owner-only 半帧。fsync/rename 边界重启只能读到旧代或完整新代。随后真实当前授权验证成功并持久登记，才发 ready；恢复新帧不等于恢复授权。未知写未核销前不能切换，存储未证仍冻结。已经提交且 GitHub 已成功而后置确认失败，仍按持久决定和真实原 ID 对账，不能用非零退出码推定未提交。

放行点是 holder **决定持久化**的权威序列，不是最后一次 ack。先于决定或完成授权点的撤销/未知/变更拒绝；之后新到的撤销不被描述为可回滚已提交决定的 GitHub 分布式原子事务。两阶段之间撤销仍阻断末次，回执仅证明本次核验时共同期限内的状态，不是后续发布期间的永久保证。

## 官方接口与尚待现场验收

- [官方 artifact API](https://docs.github.com/en/rest/actions/artifacts#list-workflow-run-artifacts)：公开资源可匿名读；认证通道需 Actions read。生产 holder 沿公开只读通道读取运行及 artifact，避免给限仓 App 另加 Actions 权限。
- [官方 upload-artifact v4](https://github.com/actions/upload-artifact#v4---whats-new)：上传结束后立即可由 API 查询。此为接口契约，**不代表本仓现场可见性已验证**。
- [运行及 attempt API](https://docs.github.com/en/rest/actions/workflow-runs#get-a-workflow-run-attempt) 和 [Checks API](https://docs.github.com/en/rest/checks/runs#create-a-check-run)：生产适配使用原受信 reader、原 App reporter；未给 Actions 私钥或签发权限。

现场仍需同版部署审签、持续排他和旧 holder 退场证据、真实 App 身份/权限/回读通道、P 两项真实测试及两条 push Actions、受审 tag workflow 和公开部署摘要绑定；核真实运行中 v4 artifact 的即时可见性、匿名配额/时序和两次固定 App 回执。必须实际覆盖两读间撤销但旧绿保留的拒绝。离线使用自有签名键、合成角色/仓库/artifact 和 loopback HTTP，无真实 App/GitHub 上传、完整 Darwin mTLS 或现场成功证据。默认无链路时拒绝。

迁移顺序仍是 M 实测/两项 App → 同源新增 Required 缺项真实阻断 → 最终 F 同版独立验收/PR 四项/讨论齐 → 合入 P 实际 push 四项 → 本会话标签前及标签内双核。当前 M 现场未满足准入，两项真实 Mac/App 回执仍为 0，本地候选不提供阶段 B 切换、推送或发布批准。
