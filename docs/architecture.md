# 架构设计

Bot 是一个 TypeScript 服务，使用 Node.js 24、`discord.js`、`@discordjs/voice` 和 FFmpeg。一个实例服务一个配置好的 Discord 服务器，通过一个专用 Jellyfin 用户访问指定音乐库。

```mermaid
flowchart LR
    User[Discord 成员] -->|指令和选歌| Gateway[Discord Gateway]
    Gateway --> Commands[命令与权限检查]
    Commands -->|搜索和随机选歌| Jellyfin[Jellyfin API]
    Commands --> Queue[语音会话与播放队列]
    Queue -->|按歌曲 ID 取流| Jellyfin
    Jellyfin -->|原始音频流| FFmpeg[FFmpeg 编码为 Ogg Opus]
    FFmpeg --> Voice[Discord 语音连接]
    Voice -->|语音播放| Channel[Discord 语音频道]
```

## 模块职责

| 模块 | 职责 |
| --- | --- |
| [src/index.ts](../src/index.ts) | 验证 Jellyfin 音乐库，登录 Discord，注册目标服务器的斜杠指令，处理退出信号。 |
| [src/config.ts](../src/config.ts) | 从环境变量读取 Discord ID、令牌、Jellyfin 地址及曲库，构造稳定的 Jellyfin 客户端设备 ID。 |
| [src/commands.ts](../src/commands.ts) | 定义指令和帮助，检查 Discord 角色与语音频道，处理输入框自动补全和队列操作，创建或复用播放会话。 |
| [src/jellyfin.ts](../src/jellyfin.ts) | 使用用户令牌获取身份、定位音乐库、搜索和随机选歌、读取专辑及歌单，并将音频响应转换为可读流。 |
| [src/playback.ts](../src/playback.ts) | 管理语音连接、当前歌曲、待播队列、连续随机及停止、切歌、断线等状态变化。 |
| [src/audio.ts](../src/audio.ts) | 通过管道把 Jellyfin 音频流交给 FFmpeg，输出 48 kHz 双声道 Ogg Opus，并在取消时终止进程。 |

## 启动与权限

1. Jellyfin 客户端请求 `GET /Users/Me` 验证专用非管理员用户，再请求 `GET /UserViews` 找到符合配置的音乐库。`--check-jellyfin` 在这一步成功后退出。
2. Bot 使用 Discord Gateway 的 `Guilds` 和 `GuildVoiceStates` intents。登录后确认 Application ID 和目标服务器，再调用 Discord API 一次注册该服务器的完整命令列表。因此应为本项目专用一个 Discord Application。
3. 搜索、选歌和播放控制都会检查配置的点歌角色及成员当前所在的普通语音频道。若已有播放会话，控制操作必须来自会话所在频道。Bot 加入频道需要查看、连接与发言权限，实际收听范围由 Discord 频道访问权限决定。

## 从选歌到播放

- 搜索与随机选歌都调用 `GET /Items`，附上 Jellyfin 用户 ID、音乐库 ID 和 `Audio` 类型过滤。`/play` 的自动补全最多返回 10 首，并在有新输入时取消同一用户上一次尚未完成的搜索。补全查询超过约 1 秒时返回空候选。
- 候选值携带曲目 ID。Bot 绑定最近的候选批次到请求者及语音频道，提交时只接受该用户在该频道所得的未过期候选，并重新检查角色和会话。候选有效期两分钟。直接输入歌名时，仅在查到唯一精确匹配且结果完整时入队。
- 专辑与歌单复用自动补全。候选值包含项目类型与 Jellyfin ID。提交后分页展开曲目，专辑按碟号与曲号读取，歌单按 Jellyfin 保存的顺序读取，再用配置音乐库校验歌单音频项。
- 取回并校验完整曲目列表后，按原顺序、随机顺序或倒序一次性追加到队尾。批次内的相对顺序不会被并发入队的其他请求打断。曲目读取失败或会话变化时不入队。
- 每个实例维护一个语音会话。空闲时，新的点歌请求可以让 Bot 加入请求者所在频道。有当前歌曲、待播歌曲或连续随机任务时，该会话归当前语音频道使用。
- 播放时按歌曲 ID 请求 `GET /Audio/{itemId}/stream?static=true`，边读边编码。Jellyfin 用户令牌只在 Bot 发给 Jellyfin 的请求头里使用。音频资源经 `@discordjs/voice` 通过 Discord 语音连接发送，语音库处理 DAVE 加密。
- 队列状态保存在进程内。手动点歌和 `/random add` 按入队顺序处理。连续随机只在队列为空时向 Jellyfin 请求补歌。如果抽歌期间收到了新的入队请求，先播已有队列。
- 跳过、停止、关闭连续随机或进程退出时，使用取消信号中断对应的请求或音频处理。关闭连续随机取消自动抽歌并保留当前歌曲及手动队列。队列播完且关闭连续随机后，空闲两分钟自动离开。语音连接 20 秒内未建立或恢复时结束会话。进程重启会清空队列和连续随机状态。
- 语音成员变动时，命令层从当前会话频道的语音状态计算听众人数。忽略 Bot 自己及持有 `DISCORD_BOTS_ROLE_ID` 所指角色的其他成员。角色信息尚不可用的在场成员会计为听众。播放会话单独维护无人计时，听众回来时取消，连续两分钟无人时复查频道并结束会话。

用户操作见 [功能与命令](commands.md)。扩展流程见 [开发与特性更新](development.md)。
