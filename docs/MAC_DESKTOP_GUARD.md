# Mac 桌面锁屏检测与验收

## 巡检端如何处理

先调用 `computer_status`，读取 `structuredContent.macDesktop`。本分支的 `automaticUnlock` 始终为 `false`。其他平台和旧版服务端可能没有这个字段。

| state | 工具的 structuredContent.issue | 处理 |
| --- | --- | --- |
| unlocked | 无锁屏错误 | 继续按现有权限执行，微信能否暴露控件仍需单独验证 |
| locked | MAC_SCREEN_LOCKED | 停止本轮桌面巡检，提示本人在 Mac 解锁后重新检查 |
| inactive | MAC_SESSION_INACTIVE | 回到运行 LocalMCP 的本机用户桌面 |
| unknown | MAC_SESSION_UNKNOWN | 无法确认会话，检查系统版本和控制台状态 |

状态检查不能预留桌面。在实际执行时仍要处理错误。批量操作发生错误时检查 `failed_step` 和 `executed`，复核已执行动作的效果，避免整批重放。锁屏错误不能用来推断微信有没有新消息。

## 检测边界

- `src/tools/mac-desktop.js` 在本机读取 IORegistry 的 `IOConsoleUsers`，只对当前进程用户的前台会话作判断。探测超时、格式异常或存在多个前台会话时返回 unknown。不会返回账户名或会话标识。
- 这是系统实现细节，可能随版本变化。仅当当前用户登录已完成时，才将锁屏标记缺失按解锁处理。探测结果只能用于提前报错，不能充当身份凭据。
- `system.js` 在全屏和窗口截图前后检查，期间锁屏则丢弃截图。`desktop-cua.js` 在驱动调用前检查，并在读取窗口或控件状态后复查。驱动工具列表和权限诊断仍可用。`computer.js` 另行检查直接读取的光标位置。
- 检查与系统操作之间存在时间差。已经交给驱动的动作（包括单次下发的多步操作）无法由此撤销。此保护不拦截 shell、AppleScript、打开文件或其他非 CUA 工具，也不会在解锁后自动重试。

## 真机复测

1. 在测试 Mac 的独立工作树准备 Node.js 24 或以上版本和项目依赖，使用登录桌面的同一个用户。先在解锁状态运行 `node --test scripts/tests/mac-desktop.test.js`。通过测试实例确认状态为 unlocked，复查截图、微信窗口与控件树，记录屏幕录制和辅助功能授权情况。
2. 由本机用户锁屏，保持机器唤醒。经已授权的远程终端进入工作树，运行 `LOCALMCP_TEST_LOCKED_MAC=1 node --test scripts/tests/mac-desktop.test.js`。该测试使用独立工具注册表和临时数据目录，调用真实状态探针，检查四种只读操作均返回 MAC_SCREEN_LOCKED，且无图像。它不启动新服务，不向微信发送输入。
3. 由本人手动解锁，重新查询状态并重新读取目标窗口。切换至另一用户时，原进程应返回 inactive。若已解锁仍无控件，单独排查目标应用的辅助功能支持。

## 临时解锁还需要什么

[12 月 25 日的梳理](https://munderdiffl.in/blog/codex-computer-use/)与 [OpenAI 的 Locked use 说明](https://developers.openai.com/codex/app/computer-use/#locked-use)都提到授权插件。OpenAI 将授权限于自身受信回合，LocalMCP 不能借用这项授权。

独立实现需要用户主动开启、管理员批准的系统级插件安装、经过签名及隔离验证的授权组件和可回滚的授权策略。[Apple 授权插件文档](https://developer.apple.com/documentation/security/extending-authorization-services-with-plug-ins)介绍了插件和策略机制，没有提供通用的一键临时解锁接口。屏幕录制和辅助功能权限只解决桌面可见后的访问问题。

[Apple 对输入监控的说明](https://developer.apple.com/videos/play/wwdc2019/701/)区分了只读事件监听和修改事件。安全验收还需验证物理键鼠与合成输入的区分、所有显示器遮挡、回合与一次性授权绑定、监听失效或进程退出时重锁，以及本地输入后暂停自动解锁直至本人手动解锁。单靠轮询或事件监听无法证明这些条件成立。本分支没有修改系统登录策略。
