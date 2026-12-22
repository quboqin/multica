# 有界发布核验接线（本地候选，未准入现场）

固定用途：本仓 `1349369744 / quboqin/multica`，实际合入并收到 push 的 P、一个预期 tag、一个最长五分钟的前台 verifier 会话。这里的五分钟仅限制等待挑战，不改变测试租约、原授权期限、90/120 秒回收或发布结果年龄。原两测试 Check 和 Required 来源不变；新增 `mac-release-authority-v1` 为 **非 Required** 回执，只有原 App 4739483 reporter 可写。

## 入口与权限

经过同版独立审定和正常部署批准后，由原合法部署操作者使用既有受保护入口：

```sh
/usr/bin/python3 -I -B /Library/MulticaMac/native-launch.py /Library/MulticaMac/operator.json verifier release-session <P完整SHA> <实际tag> <UTC截止>
```

这不是本次安装或执行指令。受保护 holder 配置须新增 `release`，**仅**含 `head`、`tag`、`until`、`workflow_digest`。`head/tag/until` 必须逐字等于 launcher 三参数，SHA 等于本代实际批准的 P；workflow_digest 是实际 P 的 `.github/workflows/release.yml` 字节 SHA256。配置由既有保管/审批端保护，本地 CLI 或 Actions 环境不能签发它。`approved_sha`、本代镜像、真实 push.before/P、部署和模板仍按原流程批准，不能沿用 PR F 或 M 的回执。

bootstrap 仍严格固定程序清单，新增 `release.mjs`、`release-bridge.mjs` 两模块摘要；native-launch.py 也有实质字节变化，须走原七程序完整摘要/manifest/部署审签及同版安全迁移。不能在 M 上零散替换文件。没有新增私钥、身份、入站网络、runner 或常驻服务。

verifier 在同一受保护进程以真实 services 调 `verifyCurrentPush` 包围四项读取。holder 经原 verifier mTLS RPC 独立重复计算，保存唯一会话后才由 launcher **流式输出精确 ready 记录**。launcher 继续前台持有子进程并以墙钟和单调钟限制截止；发布责任人只有看到 ready 后才可在原批准发布流程中推这一个 tag。失败、失联或超时退出，不把已经输出 ready 当作最终放行。reader、operator、FD3、mTLS、App 私钥及 writer token 均不进入 Actions。

原 release verify 仍只声明 contents/actions/checks read。它还需要独立审签并设置的**公开**仓库变量 `MAC_RELEASE_DEPLOYMENT`（本代部署摘要，不是布尔开关或凭据）；缺失即拒绝。实际 tag/P 必须来自 GitHub 环境和 API，并匹配 checkout；变量本身不能授权。两个官方 `actions/upload-artifact@v4` 步骤使用作业自己的运行时 artifact 通道，没有增加仓库 Actions 写权限。其余发布作业、打包、凭据和依赖保持。

## 两阶段协议

1. `release-challenge.mjs begin` 先核真实运行/attempt、同仓、tag push、P、tag 解引用及本版 workflow；产生随机 nonce。小型 artifact **名称**携 attempt/begin/nonce；内容仅固定无密说明，不作为授权输入。
2. holder 只读查询公开 GitHub 的真实 run/artifact 元数据，完整稳定分页；核本代固定 workflow 摘要、repo、tag/P、运行、attempt、时序、唯一 nonce、非过期和小尺寸。未完成上传不会产生可接受的 artifact。只查名和元数据，不下载日志或 artifact 内容。
3. 每个挑战都在 holder 通过原 `verifyCurrentPush` 的新签名见证验证真实 before/P、最新代次、撤销/未知、Check ID 和完整原 summary 摘要；重读两 Actions push run 的 ID/attempt/结论及两 App Check。holder 保存计算所得记录，不能接收调用者指定结论。reporter 的固定 `release-receipt <记录摘要>` 只接受该受保护待报记录，报前再次核当前权威，原两道写门和独立角色仍生效。
4. 标签只读原 App 的回执，读四检查，然后以**新 nonce**提交 complete artifact，其名还绑定规范四项 digest。末次 holder 要求与标签前、begin 同一见证序号/head、同代两项及四项 digest；签名撤销、在途未定、latest/见证变化、错摘要或共同期限已过均拒绝。标签对 complete 回执再核实际 App、部署、repo/ref/tag/P/before、run/attempt、阶段/nonce/artifact ID、两项代次/ID/摘要、见证和共同有效期；本 attempt 只能消费一次。
5. 原 checkpoint 有效期至多 30 秒。每条回执不超过该期限、会话截止及 begin 共同截止。若四项读回、第二次上传与正式回读无法在共同期限完成，本轮拒绝；不能靠延长原授权或缓存绿灯解决。新 attempt 必须新挑战。传输限流/不可见/超时也拒绝，现场须验证实际延迟和 API 配额，不声称离线已证。

放行的线性化依据是保管端为该末次挑战重新读取的权威序列。此前收到的撤销/未知/代次变化阻断；此后新到的撤销不被描述为永久可撤回的 GitHub 原子事务。回执仅证明本次标签核验时、共同有效期内的状态，不是后续发布期间的永久保证。发布失败/不确定时会话冻结，写入结果不明不重复 POST；重启从 holder 权威快照把未完成会话关闭，不能恢复旧 ready/待报记录或重用 nonce。新审核会话须依正常保管流程处理关闭记录。

## 官方接口与尚待现场验收

- [官方 artifact API](https://docs.github.com/en/rest/actions/artifacts#list-workflow-run-artifacts)：公开资源可匿名读；认证通道需 Actions read。生产 holder 沿公开只读通道读取运行及 artifact，避免给限仓 App 另加 Actions 权限。
- [官方 upload-artifact v4](https://github.com/actions/upload-artifact#v4---whats-new)：上传结束后立即可由 API 查询。此为接口契约，**不代表本仓现场可见性已验证**。
- [运行及 attempt API](https://docs.github.com/en/rest/actions/workflow-runs#get-a-workflow-run-attempt) 和 [Checks API](https://docs.github.com/en/rest/checks/runs#create-a-check-run)：生产适配使用原受信 reader、原 App reporter；未给 Actions 私钥或签发权限。

现场仍需同版部署审签、持续排他和旧 holder 退场证据、真实 App 身份/权限/回读通道、P 两项真实测试及两条 push Actions、受审 tag workflow 和公开部署摘要绑定；核真实运行中 v4 artifact 的即时可见性、匿名配额/时序和两次固定 App 回执。必须实际覆盖两读间撤销但旧绿保留的拒绝。离线使用自有签名键、合成角色/仓库/artifact 和 loopback HTTP，无真实 App/GitHub 上传、完整 Darwin mTLS 或现场成功证据。默认无链路时拒绝。

迁移顺序仍是 M 实测/两项 App → 同源新增 Required 缺项真实阻断 → 最终 F 同版独立验收/PR 四项/讨论齐 → 合入 P 实际 push 四项 → 本会话标签前及标签内双核。当前 M 现场未满足准入，两项真实 Mac/App 回执仍为 0，本地候选不提供阶段 B 切换、推送或发布批准。
