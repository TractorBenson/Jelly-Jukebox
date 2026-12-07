# 开发与特性更新

## 本地开发

使用 Node.js 24.17 或更新的 Node.js 24 版本，以及带 `libopus` 的 FFmpeg。依赖和脚本定义在 [package.json](../package.json)，TypeScript 采用 ESM，源码在 `src/`，编译结果写入 `dist/`。

```sh
npm install
npm test
```

`npm test` 先执行完整的 TypeScript 构建，再运行本地测试。测试模拟 Jellyfin API，并调用真实 FFmpeg 验证编码和取消行为。开发机需要连接实际服务时，使用部署文档配置自己的 `.env`，然后运行下列命令。

```sh
npm run build
node --env-file=.env dist/index.js --check-jellyfin
node --env-file=.env dist/index.js
```

如需边开发边验证指令，使用测试 Discord Application 和测试服务器。启动会用代码中的完整列表更新配置服务器上的指令，运行中的实例和开发实例应使用不同的 Discord Bot 凭据。

## 新增或修改特性

1. **定义入口和权限。** 在 [src/commands.ts](../src/commands.ts) 更新斜杠命令列表、参数说明和处理分支。新增播放操作时复用点歌角色及语音频道校验。涉及异步取歌时，在改变队列前重新确认频道和会话仍有效。
2. **把状态留在对应模块。** 队列、切歌和取消逻辑放在 `PlaybackSession`，曲库查询、鉴权和取流放在 `Jellyfin`，音频管道放在 `encodeOpus`。复用现有会话和播放循环。涉及自动补歌时检查手动点歌、切歌、停止及断线期间的表现。
3. **同步命令帮助。** 常用命令或点歌步骤有变化时更新 `/help`。规模较大的功能提供自己的帮助子命令，例如 `/random help`，在普通 `/help` 里只写入口。帮助回复保持私有，帮助入口在播放权限检查前处理，使其可在语音频道外查看。现有命令描述与帮助共用 `controls` 和 `randomActions`，修改时沿用这些定义。
4. **同步项目文档。** 更新 [功能与命令](commands.md) 的用户可见行为。架构边界或状态规则有变化时更新 [架构设计](architecture.md)。若有新环境变量，更新 `src/config.ts`、`.env.example` 及 [部署与维护](deployment.md)，并明确已有部署是否需要补配置。
5. **构建并验收。** 先跑 `npm test`。涉及队列、权限或语音的变更再用测试服务器验证实际操作。部署后重新打开 Discord 指令面板，确认主命令、子命令和各自帮助都已注册。

## 测试范围

- 曲库接口覆盖鉴权、音乐库范围、音频取流、精确歌名匹配，以及随机选歌的空库和重复候选。
- 音频测试覆盖 MP3、FLAC 转 Opus、损坏音频和取消后释放输入流。
- Discord 实测覆盖有无点歌角色、不同语音频道、输入一个字时的候选、选中候选后提交、同名歌曲区分、队列顺序、暂停与恢复、跳过与停止。改动随机功能时，确认随机选中的歌曲加入队尾、手动队列优先、关闭连续随机后当前歌曲播完。改动帮助时，在语音频道外检查普通帮助及各命令组帮助。
