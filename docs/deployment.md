# 部署与维护

在有权访问 Docker daemon 的服务器终端，从项目根目录执行下列命令。服务使用 Docker Compose 构建，Bot 容器需要访问 Jellyfin，并能向 Discord 建立 HTTPS、WebSocket 和语音 UDP 连接。

## 首次配置

1. 在 [Discord Developer Portal](https://discord.com/developers/applications) 创建专用 Application，从 **General Information** 复制 Application ID，从 **Bot** 页面取得 Bot Token。在 **Installation** 启用 **Guild Install**，选择 `bot` 和 `applications.commands`，由有 **Manage Server** 权限的成员安装到目标服务器。
2. 在 Discord 开启开发者模式，复制服务器 ID 和指定点歌角色 ID。如需在无人退出判断中排除带有某个角色的成员，也复制该角色的 ID。给 Bot 在目标语音频道的 **View Channel**、**Connect** 和 **Speak** 权限。文本频道的 **Send Messages** 权限用于播放错误和断线提示。
3. 在 Jellyfin 创建非管理员专用用户，允许访问和播放目标音乐库。使用该用户登录取得响应里的 `AccessToken`。Bot 启动时会调用 `/Users/Me` 核对用户身份。
4. 首次部署时从 [配置模板](../.env.example) 创建 `.env`。按下表填写所需配置。将 `.env` 权限设为 `600`，避免提交或分享含有实际凭据的文件。

```sh
if [ ! -e .env ]; then
  (umask 077; cp .env.example .env)
fi
chmod 600 .env
```

| 环境变量 | 值 |
| --- | --- |
| `DISCORD_APPLICATION_ID` | Discord Application ID |
| `DISCORD_GUILD_ID` | 目标 Discord 服务器 ID |
| `DISCORD_DJ_ROLE_ID` | 允许点歌和播放控制的角色 ID |
| `DISCORD_BOTS_ROLE_ID` | 无人退出判断时排除的角色 ID，可留空 |
| `DISCORD_BOT_TOKEN` | Discord Bot Token |
| `JELLYFIN_URL` | Bot 运行环境可达的 Jellyfin 基础 URL，包含适用的反向代理路径 |
| `JELLYFIN_LIBRARY` | 音乐库的精确名称，遇到同名库时可填库 ID |
| `JELLYFIN_ACCESS_TOKEN` | 专用非管理员 Jellyfin 用户的登录令牌 |

### Jellyfin 地址

| Jellyfin 部署方式 | Bot 配置 |
| --- | --- |
| 本机端口仅绑定 `127.0.0.1:8096` | [Compose 覆盖文件](../compose.override.yaml) 让 Bot 使用 Linux 宿主机网络。设置 `JELLYFIN_URL=http://127.0.0.1:8096`。 |
| 本机端口可从 Docker 网桥访问 | 使用 [基础 Compose 配置](../compose.yaml) 和 `http://host.docker.internal:8096`。可用 `docker compose -f compose.yaml` 运行后文命令。 |
| 只在另一个容器网络内监听 | 用 Compose 覆盖文件将 Bot 加入 Jellyfin 的外部 Docker 网络，设置容器可解析的服务名及端口。 |
| 通过反向代理访问 | 填写容器可达的基础 URL，保留反向代理的路径前缀，以实际 HTTPS 地址为准。 |

后文命令会使用 Compose 默认加载的覆盖配置。如果使用自定义的 Compose 文件组合，请在检查、启动和查看日志时始终使用同一组文件。

### 获取或刷新 Jellyfin 用户令牌

如果 Jellyfin 地址是 `http://127.0.0.1:8096`，填好 `.env` 的服务器 ID 和 Jellyfin URL，并保留 `JELLYFIN_ACCESS_TOKEN=` 这一行。运行下面的脚本，按提示输入专用账号和密码。脚本会验证新令牌，再写入 `.env`。

```sh
python3 scripts/refresh-jellyfin-token.py
```

如果使用其他 Jellyfin URL，在能够访问该地址的终端用以下命令取得令牌。需要 Bash、`curl` 和 `jq`。命令将令牌写入权限受限的临时文件，复制到 `.env` 后删除该临时文件。

```bash
(
  set -euo pipefail
  read -rp 'Jellyfin URL: ' jellyfin_url
  read -rp 'Discord server ID: ' guild_id
  [[ $guild_id =~ ^[0-9]{17,20}$ ]]
  read -rp 'Jellyfin username: ' username
  read -rsp 'Jellyfin password: ' password
  printf '\n'
  umask 077
  token_file=$(mktemp)
  trap 'rm -f -- "$token_file"' EXIT
  printf '%s' "$password" |
    jq -Rs --arg username "$username" '{Username: $username, Pw: .}' |
    curl --silent --show-error --fail --max-time 15 \
      -H 'Content-Type: application/json' \
      -H "Authorization: MediaBrowser Client=\"Discord Music Bot\", Device=\"Discord Bot\", DeviceId=\"discord-music-${guild_id}\", Version=\"1.0.0\"" \
      --data-binary @- "${jellyfin_url%/}/Users/AuthenticateByName" |
    jq -er '.AccessToken | select(type == "string" and length > 0)' > "$token_file"
  printf '令牌保存在 %s\n' "$token_file"
  read -rp '把令牌填入 .env 后按 Enter 删除临时文件。' _
)
```

## 启动和更新

首次部署与源码更新使用同一组命令。先构建新镜像，再从同一网络环境检查 Jellyfin。检查成功后启动或更新服务。

```sh
docker compose config --quiet &&
docker compose build &&
docker compose run --rm --no-deps music-bot node dist/index.js --check-jellyfin &&
docker compose up -d --no-build music-bot
```

只改 `.env` 或 Compose 网络时，重新执行 Jellyfin 检查，然后用 `docker compose up -d --no-build --force-recreate music-bot` 载入新配置。更换容器会清空播放队列和连续随机状态。

```sh
docker compose logs -f --tail=30 music-bot
```

看到 `Connected to the configured Jellyfin music library.` 表示曲库鉴权成功。看到 `Discord music commands registered and ready.` 后，在 Discord 检查 `/help` 及各功能的帮助子命令。测试单曲点歌，并选一张专辑和一份 Bot 有权访问的歌单试听。Jellyfin 检查只验证用户和曲库，语音连接、编码和收听效果需要靠实际试听验收。

## 回退

在更新前可为正在运行的镜像保留一个本地回退标签。以下标签和命令使用当前默认 Compose 项目名 `music-bot`。

```sh
running_container="$(docker compose ps -q music-bot)"
test -n "$running_container" &&
  docker image tag "$(docker inspect --format '{{.Image}}' "$running_container")" music-bot-music-bot:rollback
```

需要回退时恢复旧镜像标签，再重新创建容器。如果更新同时修改了 Compose 或环境变量，也要恢复与旧镜像兼容的配置。服务启动时会重新注册该版本的 Discord 指令。

```sh
docker image tag music-bot-music-bot:rollback music-bot-music-bot:latest &&
docker compose up -d --no-build --pull never --force-recreate music-bot
```

## 常见故障

| 表现 | 排查方式 |
| --- | --- |
| BuildKit 在下载 Node 基础镜像时失败 | 尝试先运行 `docker pull node:24-bookworm-slim`，再构建。可用 `docker compose build --build-arg NODE_IMAGE=node:24-bookworm` 选用同系列的完整镜像。 |
| `Cannot reach Jellyfin` | 检查 Bot 容器所用的地址及网络。宿主机访问 `http://127.0.0.1:8096/System/Info/Public` 成功可以确认本机监听，容器连通性以 `--check-jellyfin` 的结果为准。 |
| `Jellyfin returned HTTP 401` | 确认 `.env` 中的是该 Jellyfin 实例签发的用户令牌。用上述流程重新登录并验证令牌。 |
| 找不到音乐库 | 检查账号能否看到并播放该库，核对音乐库精确名称或 ID。 |
| Discord 里看不到命令 | 检查启动日志、Bot 安装状态、目标服务器 ID 和 Application ID。确认运行的是刚构建的镜像。 |
| Bot 提示语音频道权限不足或频道已满 | 在目标语音频道的权限页核对 Bot 的查看、连接和发言权限，以及频道人数上限。 |
| Bot 能入频道但没有声音 | 查看 Bot 日志，验证另一个已知可播放的曲目。检查 Bot 是否被服务器静音，以及是否能与 Discord 语音服务器交换 UDP 数据。 |
| 一首歌中途被跳过 | 按下方步骤提取播放失败日志。 |

### 提取播放失败日志

在出现跳歌或中途停播后，从项目根目录运行以下命令，查看最近 10 分钟的播放失败和语音断线记录。

```sh
docker compose logs --since=10m --timestamps music-bot 2>&1 |
  grep -E 'Jellyfin audio stream resumed|Track playback failed|Discord voice session ended'
```

保留故障前后相邻的记录。如果连续几首都失败，保留每一首对应的日志。单曲失败行包含 Jellyfin 曲目 ID、失败阶段、已播放时长、当时的语音连接状态和可用的错误码。Jellyfin 有提供曲目时长时，日志也会列出预期时长。服务器声明了音频字节数时，取流中断会记录已收到和应收到的字节数。排查时可以附上 Discord 提示中的歌名。

如果 Jellyfin 静态音频流中断，Bot 会在文件大小和版本可验证时尝试续传。日志中的 `Jellyfin audio stream resumed` 会显示续传的字节位置。如果服务器拒绝续传、返回的文件已变更，或再次中断并达到重试限制，Bot 会记录失败并继续队列。

如果没有匹配项，或故障发生得更早，可以扩大时间范围查看完整日志。

```sh
docker compose logs --since=30m --timestamps music-bot
```

在 Discord 中使用命令见 [功能与命令](commands.md)。发布前的变更检查见 [开发与特性更新](development.md)。

## 私有配置与 Git 历史清理

实际的 Discord 应用、服务器和角色 ID、Bot Token、Jellyfin 地址、曲库名称或 ID、用户令牌都放在本地 `.env`。Jellyfin 登录账号和密码在刷新令牌时输入。提交前检查暂存区，配置模板保留空值和通用示例。使用下列命令确认私有配置被忽略，以及索引中只有 `.env.example` 这样的公共模板。

```sh
git check-ignore -- .env .env.local info.md
git ls-files -- .env '.env.*' info.md
```

如果私有值曾经提交，即使随后删除，也要清理包含旧值的文件版本和提交消息。令牌或密码一旦泄露，先轮换凭据并用新值更新本地配置，再处理 Git 历史。

1. 列出所有曾经含有私有信息的文件路径和旧值。整份私有文件从历史移除，混在源码、文档或提交消息里的值用通用占位符替换。先检查工作区和暂存区，修正当前文件。保留暂存区为空，以便稍后更换索引。
2. 在 Git 工作区外建权限为 `700` 的临时目录，把替换规则保存在该目录内。每行使用 `literal:原值==>占位符` 格式。用编辑器填写，避免实际值进入命令历史。

   ```sh
   umask 077
   private_dir=$(mktemp -d /tmp/music-bot-privacy.XXXXXX)
   ${EDITOR:-vi} "$private_dir/replacements.txt"
   ```

3. 在独立的镜像克隆中执行 [`git filter-repo`](https://github.com/newren/git-filter-repo/blob/main/Documentation/git-filter-repo.txt)。下面以根目录的 `.env`、`info.md` 为例，按实际历史补充旧文件名及其他私有配置文件路径。使用支持 `--sensitive-data-removal` 的版本。

   ```sh
   git clone --mirror --no-local . "$private_dir/history.git"
   git -C "$private_dir/history.git" filter-repo \
     --sensitive-data-removal --no-fetch \
     --invert-paths --path .env --path info.md \
     --replace-text "$private_dir/replacements.txt" \
     --replace-message "$private_dir/replacements.txt"
   ```

4. 在清理副本运行 `git fsck --strict`。通过 `git log --all -- .env info.md` 确认已移除的路径没有提交，用私有值清单扫描所有保留的分支、标签、文件和提交消息。仅输出匹配的文件名或变量名。核对各分支的新旧文件差异与预期一致。
5. 用清理副本准备新的 `.git`，再替换旧的 `.git`。先将镜像从 bare 仓库转换为普通工作区的 Git 元数据（设置 `core.bare=false`，用 `git read-tree HEAD` 初始化索引）。核对原仓库的引用和暂存区仍与检查时一致。把旧 `.git` 移到仓库外的私有备份目录，再装入新的 `.git`。然后用 `git status`、`git check-ignore` 和历史扫描复核。工作区文件和 `.env` 原地保留，旧备份和替换规则需按私有资料存放。

如果旧历史已推送，按远端的分支、标签和拉取请求引用一并处理。外部克隆或缓存可能仍保留旧数据。详见 [GitHub 的历史清理指南](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository)。
