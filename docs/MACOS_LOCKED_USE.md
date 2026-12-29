# macOS 锁屏工作（Locked Use）可行性评估、原生输入回锁守护与真机验证指引

本文记录针对 Codex macOS `locked use` 机制的系统调研、真机实证、LocalMCP 当前可交付能力与硬卡点边界，以及离线测试与安全真机验证步骤。

> **协作分工与互补关系**：
> - `fix/mac-lock-guard`（Codex 侧）：负责 `src/tools/` 下的锁屏状态探测（`computer_status.macDesktop`）、CUA 与截图入口保护（锁屏返回 `MAC_SCREEN_LOCKED`）与真机锁屏探测验证。
> - `feat/macos-locked-use-guard`（本分支）：聚焦授权插件可行性与 fail-closed 原型、离线 `authorizationdb` 共存与回滚规划、原生 `IOHIDManager` 物理输入监测与 `SACLockScreenImmediate` 即时回锁守护，零修改 `src/tools/` 现有文件。

---

## 1. 对接契约与安全边界

本分支与 `src/tools/` 侧严格对齐以下契约：

- `computer_status.macDesktop.state`: `"locked" | "unlocked" | "inactive" | "unknown"`
- `computer_status.macDesktop.automaticUnlock`: 恒为 `false`
- 锁屏拦截错误码：`MAC_SCREEN_LOCKED`
- **安全红线**：
  1. 本分支**不提供**绕开 macOS 锁屏/登录认证的代码；`tools/macos-locked-use/plugin/LocalMcpAuthPlugin.c` 原型在 `MechanismInvoke` 中恒返回 `kAuthorizationResultDeny`，强制回落至原生 `use-login-window-ui`。
  2. 本分支**不提供**修改系统 `authorizationdb` 或向 `/Library/Security/SecurityAgentPlugins/` 写入插件的安装脚本，仅提供纯内存离线解析、共存审计、干跑规划与回滚校验（`src/core/macos-locked-use.js`）。
  3. 仅防御性能力（本地物理输入监测、TTL/父进程断开自动回锁、可选全屏隐私遮罩）提供可离线编译运行的原生实现。

---

## 2. Codex `locked use` 的 macOS 系统机制实证

结合公开梳理（`https://munderdiffl.in/blog/codex-computer-use/`，2026-12-25 更新）及在目标 Mac（`macOS 26.3.1 (a) arm64`）上的只读核查结果，Codex 实现锁屏工作的完整链路如下：

1. **授权数据库链路（`system.login.screensaver`）**：
   - 将 `system.login.screensaver` 设为 `class: rule`、`k-of-n: 1`，规则顺序为：
     1. 自定义插件子规则（如 `com.openai.sky.CUAService.AuthorizationPlugin.remote`，`class: evaluate-mechanisms`，`mechanisms: ["CodexComputerUseAuthorizationPlugin:allow"]`，`tries: 1`，`shared: true`）
     2. 原生兜底规则 `use-login-window-ui`
   - 当屏保/锁屏触发鉴权时，若无有效可信 Computer Use 回合，插件快速拒绝，由 `k-of-n: 1` 回退到原生 Touch ID / 密码界面；若命中活跃可信回合，则放行临时解锁。
2. **代码签名与系统校验**：
   - 实测已安装的 `CodexComputerUseAuthorizationPlugin.bundle` 采用 `Developer ID Application` 证书签名并启用 **Hardened Runtime (`flags=0x10000(runtime)`)**，再由 Apple Notarization 公证。
   - `SecurityAgent` / `SecurityAgentHelper` / `authorizationhost` 对加载进系统认证路径的第三方插件执行严格的代码签名与 Library Validation 校验。
3. **解锁期防护（隐私遮罩 + 物理输入即时回锁）**：
   - 解锁期间在所有显示器铺设隐私遮罩窗口（Curtain）。
   - 监测本地物理键盘/指针输入，一旦本机有人触碰键鼠立刻重新上锁（调用 `login.framework` 的 `SACLockScreenImmediate` 等即时锁屏路径）。
4. **公开已知副作用与风险**：
   - **Login Keychain 失步/锁死**：不经用户密码的编程式解锁无法同步解开登录钥匙串，容易导致 OneDrive、Adobe、Git/SSH 凭据访问异常。
   - **Touch ID / 日常解锁卡顿或锁死**：任何挂在 `system.login.screensaver` 关键路径上的 IPC 阻塞或异常都会直接拖慢甚至卡住日常本机解锁。
   - **微信无障碍树与遮罩采集分化**：微信在 macOS 上未完整暴露无障碍控件树，且 `NSWindow.sharingType = .none` 在 macOS 15+ 全屏 `screencapture` 与 `ScreenCaptureKit` 之间行为并不完全一致，解锁后仍需优先结合单窗截图（`screencapture -x -o -l <window_id>`）与坐标交互。

---

## 3. LocalMCP 当前卡点与所需授权（为什么 `automaticUnlock` 必须保持 `false`）

| 维度 | 现状实证 | 所需授权 / 前置条件 |
| --- | --- | --- |
| Apple 代码签名 | `desktop/build/build-release-mac.cjs` 当前为 `identity: null` 且 `CSC_IDENTITY_AUTO_DISCOVERY: "false"`；目标 Mac 上 `security find-identity -v -p codesigning` 为 `0 valid identities found` | 申请并配置企业/个人 **Apple Developer ID Application** 证书，在 CI 中开启 `--options runtime`（Hardened Runtime）签名 |
| Apple 公证（Notarization） | 当前无 Apple Notary 凭据与 `.bundle` / `.pkg` 公证流水线 | 对 `SecurityAgentPlugin` bundle 及安装包执行 `notarytool` 公证并 staple 票据，满足 `SecurityAgentHelper` / `authorizationhost` 加载策略 |
| 管理员提权与核心认证库写入 | 写入 `/Library/Security/SecurityAgentPlugins/`（`root:wheel`）与 `security authorizationdb write system.login.screensaver` 需显式管理员提权 | 必须由本机管理员通过显式交互式授权界面确认安装与卸载，绝不能静默执行，且必须保留 `use-login-window-ui` 与既有第三方插件共存 |
| 可信远端回合认证与安全审计 | 尚未建立面向锁屏解锁的强绑定短期票据、独立安全审计与 Keychain 副作用缓解机制 | 必须完成端到端威胁建模、防重放与应急恢复机制评审后，才可评估将 fail-closed 原型升级为真实解锁机制 |
| 输入监控权限（防御性回锁） | 仅原生本地输入监测（`IOHIDManager`）所需，不涉及 `authorizationdb` 或 root | 用户在 **系统设置 -> 隐私与安全性 -> 输入监控（Input Monitoring）** 中手动勾选授予宿主/二进制权限 |

---

## 4. 本分支已交付组件

1. **`src/core/macos-locked-use.js`**（纯 ESM、零外部依赖）：
   - `normalizeMacDesktopStatus()`：对齐 `computer_status.macDesktop` 契约，强制 `automaticUnlock: false`，锁屏时输出 `errorCode: "MAC_SCREEN_LOCKED"`。
   - `parseAuthDbPlistXml()` / `renderAuthDbPlistXml()` / `auditScreensaverAuthDb()`：纯离线解析与审计 `system.login.screensaver` plist，识别既有第三方插件与无兜底锁死风险。
   - `planScreensaverAuthDbDryRun()` / `verifyScreensaverAuthDbRollback()`：纯离线干跑共存规划与回滚校验（恒返回 `dryRunOnly: true, executable: false, automaticUnlock: false`）。
   - `createLocalInputGuardController()`：原生 `LocalInputGuard` 子进程状态机（支持忽略 `synthetic: true`、收到物理本地输入即时触发回锁、TTL 看门狗、子进程崩溃 fail-closed 回锁）。
   - `diagnoseMacLockedUseReadiness()`：分离报告防御性输入回锁就绪度与自动解锁阻断原因。
2. **`tools/macos-locked-use/guard/LocalInputGuard.swift`**：
   - `--mode status`：只读查询 `CGSessionCopyCurrentDictionary()`，输出标准 `macDesktop` 契约 JSON。
   - `--mode monitor`：使用 `IOHIDManager` 监测物理键盘/鼠标/触控板硬件报告（天然不响应 `CGEvent` / AX 合成事件），支持 `--ttl-ms` 看门狗、`--stdin-eof-relock` 父进程断开回锁、`--curtain` 全屏遮罩、`--dry-run` 安全演练。
   - `--mode lock`：必须显式传 `--confirm-lock` 才执行 `SACLockScreenImmediate`（`login.framework` 动态加载，失败兜底 `CGSession -suspend` / `pmset displaysleepnow`），否则默认干跑。
3. **`tools/macos-locked-use/plugin/LocalMcpAuthPlugin.c` & `Info.plist`**：
   - 标准 `Security/AuthorizationPlugin.h` ABI 原型，刻意 fail-closed 恒返回 `kAuthorizationResultDeny`，仅用于验证离线编译与接口形态。
4. **`tools/macos-locked-use/scripts/build-offline.sh`**：
   - 仅在 `tools/macos-locked-use/build/` 内完成本地离线编译，不提权、不复制系统目录、不改 `authorizationdb`。
5. **`scripts/tests/macos-locked-use.test.js`**：
   - 跨平台离线单测，覆盖契约归一化、真实 macOS 26.3.1 plist 解析与共存回滚、输入回锁状态机（物理输入/合成忽略/崩溃 fail-closed/TTL/干跑）、就绪度诊断以及源码级安全红线断言。

---

## 5. 安全的真机分步验证步骤（零系统授权修改、零解锁）

以下步骤全部在 Mac 上以普通用户权限执行，**不会修改 `authorizationdb`、不会安装系统插件、不会解锁屏幕**：

1. **离线编译验证（仅写入工作区 `build/`）**：
   ```bash
   bash tools/macos-locked-use/scripts/build-offline.sh
   ```
   预期产出：
   - `tools/macos-locked-use/build/localmcp-input-guard`
   - `tools/macos-locked-use/build/LocalMcpLockedUseAuthorizationPlugin.bundle`（未安装）
2. **只读会话状态探针验证**：
   ```bash
   ./tools/macos-locked-use/build/localmcp-input-guard --mode status
   ```
   预期输出含 `"automaticUnlock":false` 及与当前桌面一致的 `"state"`（`unlocked` / `locked` / `inactive`）。
3. **物理输入监测干跑验证（不锁屏）**：
   - 在 **系统设置 -> 隐私与安全性 -> 输入监控** 勾选运行终端（或 `localmcp-input-guard`）。
   - 执行：
     ```bash
     ./tools/macos-locked-use/build/localmcp-input-guard --mode monitor --ttl-ms 15000 --dry-run
     ```
   - 预期先输出 `{"type":"ready",...,"dryRun":true}`；轻按键盘或移动物理鼠标后，立即输出 `{"type":"local_input","deviceKind":"keyboard"|"pointer","synthetic":false,"dryRun":true}` 和 `{"type":"relocked","method":"dry_run",...}` 并退出。
4. **（可选，仅在现场确认时）真实物理输入即时回锁验证**：
   - 在用户坐在本机前时执行：
     ```bash
     ./tools/macos-locked-use/build/localmcp-input-guard --mode monitor --ttl-ms 15000
     ```
   - 触碰本地键盘或鼠标后，屏幕应通过 `SACLockScreenImmediate` 立即切回锁屏界面。
5. **只读核验 `authorizationdb` 未被任何操作触碰**：
   ```bash
   security authorizationdb read system.login.screensaver
   ```
   确认内容与验证前完全一致。
