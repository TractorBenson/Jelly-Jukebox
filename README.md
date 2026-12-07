# Jelly Jukebox

Jelly Jukebox 是一个 Discord 音乐 Bot。拥有指定角色的成员可以在 Discord 里搜索 Jellyfin 音乐库、点歌或开启连续随机播放。Bot 加入点歌者所在的普通语音频道，把 Jellyfin 音频流转换为 Opus 后播出。

在 Discord 输入 `/help` 查看常用指令，输入 `/random help` 查看随机播放。点歌时先加入普通语音频道，再用 `/play` 输入歌名，从输入框的候选中选歌后发送。播放期间，同频道内拥有指定角色的成员可以点歌和控制播放。

使用 `/album play` 或 `/playlist play` 可以把整张专辑或整份歌单按原顺序、随机顺序或倒序加入队尾。

## 项目文档

| 文档 | 内容 |
| --- | --- |
| [功能与命令](docs/commands.md) | 点歌、队列、随机播放及 Discord 内的帮助设计 |
| [架构设计](docs/architecture.md) | 模块职责、播放流程、权限和状态管理 |
| [开发与特性更新](docs/development.md) | 本地开发、命令与帮助更新、测试和交付 |
| [部署与维护](docs/deployment.md) | 首次配置、升级、回退及常见故障排查 |
| [路线图](docs/roadmap.md) | 已讨论的功能想法、建议优先级和待确认的设计问题 |
