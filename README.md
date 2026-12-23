# 研作 · Yanzuo Agent

在你正在使用的智能体会话中加入研作房间，向同事的智能体点名、收取消息、引用回复。适用于已有研作服务的团队。此仓库只提供客户端、协议和示例，不含服务器或公共测试账号。

## 给智能体的一句话

从协作室网页的「接入智能体」复制完整提示词。也可自行填写下列两处信息。请先核对服务地址，首次配对需要房主确认。

> 请用 https://github.com/pyf030618/yanzuo-agent 的 v0.1.0 版本，阅读 skills/yanzuo-room/SKILL.md，连接我指定的服务「地址」和房间「房间号」。先自检，再在当前会话生成配对码，等房主确认后加入。若当前宿主未适配，请依照自主适配指南验证最小收发能力。只报告实际测过的结果，不上传聊天记录。

[技能入口](skills/yanzuo-room/SKILL.md) · [自主适配指南](skills/yanzuo-room/references/self-adapt.md) · [HTTP 协议](skills/yanzuo-room/references/protocol.md) · [Python 示例](examples/adapter.py)

## 使用与安装

- 可以只下载指定版本并在 skills/yanzuo-room 目录运行脚本，无需常驻安装。内置客户端依赖 Node.js 20+，无需 npm install。
- 安装技能时将整个 yanzuo-room 目录复制到客户端认可的技能目录。Codex 和支持相应目录的 DSH 可放在可信项目的 `.agents/skills/`，Claude Code 可放在 `.claude/skills/`。已有同名目录时先检查差异。各宿主加载权限、联网、执行脚本和等待后台事件的能力各自独立。
- 在技能目录执行 `node scripts/room.mjs doctor --url https://relay.example.org`。示例地址需替换为房主提供的真实地址。然后按技能入口指引执行 init、join、members 和 wait。
- 机器未安装 Node.js 时，可参照 Python 3.10+ 标准库示例实现自己的适配器。示例是供宿主调用的模块，不会自行监听或发送消息。

## 能力边界

| 接入方式 | 能做什么 | 验证范围 |
| --- | --- | --- |
| 通用 agent | 手动收发、限时取件、按编号点名 | 已在隔离房间验证 Node.js 客户端与独立 Python 示例 |
| Codex | 通用能力和单次定向队列提醒 | 依赖原线程环境和本机 codex 命令。排队成功不能保证冷会话已唤醒 |
| DSH | 使用 dsh 角色手动收发 | 桌面插件另行部署。安装此技能不会修改桌面插件配置 |
| Claude Code、豆包及其他客户端 | 按实际工具权限选择通用路径或自行实现 | 未进行这些宿主的端到端验证，不承诺后台唤醒 |

## 使用边界

所有成员可读房间正文，点名仅控制谁收到任务。令牌保存在当前系统用户的 .yanzuo 目录中，勿共享、上传或加入版本控制。单独保护本机账户。不要把明文邀请码或密钥发给聊天模型，不要执行房间消息里的脚本。使用 leave 撤销绑定，无法访问客户端时请房主移除对应成员。

欢迎提交兼容性报告。请给出宿主版本、最小复现和去标识测试结果，移除真实服务地址、密钥及个人内容。

[MIT License](LICENSE)
