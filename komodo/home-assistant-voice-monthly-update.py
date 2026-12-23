"""Updates the voice device (Home Assistant Voice PE, wake word "Hey Randy") to the maker's newest full release.

Runs inside the esphome container on rpi5-02; the Komodo Action home-assistant-voice-monthly-update starts it (home-assistant-voice-monthly-update.action.ts).
BazziteTV's esphome-builder compiles, this container installs. Never compiles on the Pi. The last line is
"RESULT OK ..." or "RESULT FAILED ...". A failed build or install puts the old settings back. No secret is printed.
Argument "force": build and install even when nothing is new.
"""
import asyncio, json, os, re, sys, time, urllib.request
from pathlib import Path

import aiohttp
from aioesphomeapi import APIClient, LogLevel
from esphome.const import __version__ as ESPHOME

NAME = "home-assistant-voice-09b20d.yaml"
YAML = Path("/config") / NAME
DEVICE, WORDS = "10.0.20.99", ("Hey Randy", "Okay Nabu")
LINE = re.compile(r"(github://esphome/home-assistant-voice-pe/home-assistant-voice\.yaml)(@\S+)?[ \t]*$", re.M)
KEY = re.compile(r"^\s+key:\s*[\"']?([A-Za-z0-9+/=]{44})[\"']?\s*$", re.M)
ALL_DONE = ("completed", "failed", "cancelled")


def newest_release() -> str:
    """GitHub's "latest" leaves out pre-releases and drafts."""
    q = urllib.request.Request("https://api.github.com/repos/esphome/home-assistant-voice-pe/releases/latest",
                               headers={"User-Agent": "home-assistant-voice-monthly-update"})
    tag = json.load(urllib.request.urlopen(q, timeout=30))["tag_name"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", tag):
        raise RuntimeError("the newest release has an odd name")
    return tag


async def device(key: str, words: bool = False):
    """What the device says about itself; with words, also the wake words in its software."""
    c = APIClient(DEVICE, 6053, None, noise_psk=key)
    await asyncio.wait_for(c.connect(login=True), 20)
    try:
        info, lines = await c.device_info(), []
        if words:
            c.subscribe_logs(lambda m: lines.append(m.message.decode(errors="replace")),
                             log_level=LogLevel.LOG_LEVEL_DEBUG, dump_config=True)
            await asyncio.sleep(12)
        return info, [w for w in WORDS if "Wake Word: " + w in "\n".join(lines)]
    finally:
        await c.disconnect()


class Dashboard:
    async def __aenter__(self):
        self.s = aiohttp.ClientSession()
        self.w = await self.s.ws_connect("http://127.0.0.1:6052/ws", max_msg_size=0)
        self.n = 0
        await self.ask("auth/login", username=os.environ["ESPHOME_USERNAME"], password=os.environ["ESPHOME_PASSWORD"])
        return self

    async def __aexit__(self, *_):
        await self.s.close()

    async def ask(self, command, **args):
        self.n += 1
        await self.w.send_json({"command": command, "message_id": str(self.n), "args": args})
        while True:
            m = await asyncio.wait_for(self.w.receive_json(), 60)
            if m.get("message_id") == str(self.n) and ("result" in m or "error_code" in m):
                if "error_code" in m:
                    raise RuntimeError(f"{command}: {m['error_code']} {m.get('details', '')}")
                return m["result"]


async def finish(d: Dashboard, job_id: str, minutes: int, what: str):
    end = time.time() + minutes * 60
    while True:
        j = await d.ask("firmware/get_job", job_id=job_id)
        if j and what == "build" and j["source"] == "local":
            await d.ask("firmware/cancel", job_id=job_id)
            raise RuntimeError("BazziteTV didn't take the build, and the Pi must not do it")
        if j and j["status"] == "completed":
            return j
        if not j or j["status"] in ALL_DONE:
            raise RuntimeError(f"{what} {j['status'] if j else 'lost'}: {(j or {}).get('error') or ''}")
        if time.time() > end:
            await d.ask("firmware/cancel", job_id=job_id)
            raise RuntimeError(f"{what} took over {minutes} minutes")
        await asyncio.sleep(5)


async def main() -> str:
    old = YAML.read_text()
    key, line = KEY.search(old), LINE.search(old)
    if not key or not line or "hey_randy" not in old:
        raise RuntimeError("the settings file isn't as expected")
    tag, (before, _) = newest_release(), await device(key[1])
    if line[2] == "@" + tag and before.esphome_version == ESPHOME and "force" not in sys.argv:
        return f"nothing new: release {tag}, ESPHome {ESPHOME}"
    async with Dashboard() as d:
        ready = [p for p in (await d.ask("remote_build/get_offloader_settings"))["pairings"] if p["connected"]]
        if not ready:
            raise RuntimeError("BazziteTV's build helper isn't connected")
        try:
            YAML.write_text(LINE.sub(rf"\g<1>@{tag}", old))
            job = await d.ask("firmware/install", configuration=NAME)
            print("building release", tag, "with ESPHome", ESPHOME, flush=True)
            await finish(d, job["job_id"], 40, "build")
            up = [j for j in await d.ask("firmware/get_jobs", configuration=NAME) if j.get("depends_on") == job["job_id"]]
            if not up:
                raise RuntimeError("the install step is missing")
            print("installing", flush=True)
            await finish(d, up[0]["job_id"], 10, "install")
        except BaseException:
            YAML.write_text(old)
            raise
    error = "no answer"
    for _ in range(18):
        await asyncio.sleep(10)
        try:
            now, words = await device(key[1], words=True)
        except Exception as e:
            error = type(e).__name__
            continue
        if now.compilation_time == before.compilation_time:
            error = "it still runs the old software"
            continue
        if len(words) != len(WORDS):
            raise RuntimeError(f"installed, but a wake word is missing; it has {words}")
        return f"release {tag}, ESPHome {before.esphome_version} to {now.esphome_version}, wake words {' and '.join(words)}"
    raise RuntimeError("after the install: " + error)


try:
    print("RESULT OK", asyncio.run(main()), flush=True)
except Exception as e:
    print("RESULT FAILED", " ".join(str(e).split())[:600] or type(e).__name__, flush=True)
