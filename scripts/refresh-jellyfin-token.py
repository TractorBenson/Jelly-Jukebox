from getpass import getpass
from http.client import HTTPConnection
import json
from pathlib import Path
import re
from tempfile import NamedTemporaryFile


def refresh() -> None:
    env_path = Path(__file__).resolve().parents[1] / ".env"
    original = env_path.read_text()
    replacements = list(re.finditer(r"^JELLYFIN_ACCESS_TOKEN=.*$", original, re.MULTILINE))
    if len(replacements) != 1:
        raise SystemExit(".env must contain exactly one JELLYFIN_ACCESS_TOKEN entry.")

    address = re.search(r"^JELLYFIN_URL=(.+)$", original, re.MULTILINE)
    if not address or address[1].strip() != "http://127.0.0.1:8096":
        raise SystemExit("This script is for the local Jellyfin deployment on 127.0.0.1:8096.")
    guild = re.search(r"^DISCORD_GUILD_ID=(\d{17,20})$", original, re.MULTILINE)
    if not guild:
        raise SystemExit("Set DISCORD_GUILD_ID in .env.")

    username = input("Jellyfin 专用用户名: ").strip()
    password = getpass("Jellyfin 密码: ")
    authorization = (
        'MediaBrowser Client="Discord Music Bot", Device="Discord Bot", '
        f'DeviceId="discord-music-{guild[1]}", Version="1.0.0"'
    )

    connection = HTTPConnection("127.0.0.1", 8096, timeout=10)
    try:
        connection.request(
            "POST", "/Users/AuthenticateByName",
            body=json.dumps({"Username": username, "Pw": password}).encode(),
            headers={"Authorization": authorization, "Content-Type": "application/json"},
        )
        response = connection.getresponse()
        if response.status != 200:
            raise SystemExit(f"Jellyfin 登录失败，HTTP {response.status}。.env 未更新。")
        token = json.load(response).get("AccessToken", "")
        if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9]+", token):
            raise SystemExit("Jellyfin 未返回有效格式的 AccessToken。.env 未更新。")

        connection.request(
            "GET", "/Users/Me",
            headers={"Authorization": f'{authorization}, Token="{token}"'},
        )
        response = connection.getresponse()
        if response.status != 200:
            raise SystemExit(f"Jellyfin 用户令牌验证失败，HTTP {response.status}。.env 未更新。")
        user = json.load(response)
        if user.get("Policy", {}).get("IsAdministrator") is not False:
            raise SystemExit("请使用非管理员 Jellyfin 账号。.env 未更新。")
    finally:
        connection.close()

    match = replacements[0]
    updated = original[:match.start()] + f"JELLYFIN_ACCESS_TOKEN={token}" + original[match.end():]
    with NamedTemporaryFile(mode="w", dir=env_path.parent, prefix=".env.", delete=False) as temp:
        temp.write(updated)
    Path(temp.name).replace(env_path)
    print("Jellyfin 用户令牌已验证并写入 .env。")


if __name__ == "__main__":
    try:
        refresh()
    except (OSError, ValueError, EOFError):
        raise SystemExit("无法登录本机 Jellyfin 或写入 .env，请检查服务或文件权限。") from None
