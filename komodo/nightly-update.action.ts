// Komodo keeps itself up to date: the text of two Komodo Actions, alike except for PART.
//   komodo-update-1-core    PART 1, 05:00  database backup, then Komodo itself and NAS-LAB's agent
//   komodo-update-2-agents  PART 2, 05:20  checks part 1, then every other agent, one at a time
// Two parts, because a script inside Komodo stops when Komodo restarts. A failed run sends Komodo's own alert.
// Each host runs komodo/update.sh from its copy of this library, in a helper container named komodo-update.
const PART = 1;
const HOSTS: Record<string, { base: string; lib: string; file: string; copy: string }> = {
  "NAS-LAB": { base: "/volume2/docker/komodo", lib: "/volume2/docker/komodo/periphery/repos/compose-library", file: "komodo-nas-lab", copy: "mongo keys" },
  "RPi5-02": { base: "/srv/docker/komodo_agent", lib: "/srv/docker/komodo_agent/repos/compose-library", file: "komodo-agent-rpi5-02", copy: "keys" },
  "RPi5-01": { base: "/srv/docker/komodo_agent", lib: "/srv/docker/komodo_agent/repos/compose-library", file: "komodo-agent-rpi5-01", copy: "keys" },
  "RPi5-03": { base: "/etc/komodo", lib: "/etc/komodo/repos/compose-library", file: "komodo-agent-rpi5-03", copy: "" },
  "RPi5-04": { base: "/etc/komodo", lib: "/etc/komodo/repos/compose-library", file: "komodo-agent-rpi5-04", copy: "" },
  "VPS-RackNerd": { base: "/home/kioga/docker/komodo_agent", lib: "/home/kioga/docker/komodo_agent/repos/compose-library", file: "komodo-agent-vps-racknerd", copy: "keys" },
  "BazziteTV": { base: "/var/mnt/disk2/docker/komodo_agent", lib: "/var/mnt/disk2/docker/komodo_agent/repos/compose-library", file: "komodo-agent-bazzite-tv", copy: "keys" },
  "NAS-Streaming": { base: "/volume1/docker/komodo_agent", lib: "/volume1/docker/komodo_agent/repos/compose-library", file: "komodo-agent-nas-streaming", copy: "keys" },
};
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
async function limit<T>(p: Promise<T>, s: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;   // cleared at the end: a waiting timer keeps the script open
  const late = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error(what + ": no answer in " + s + " s")), s * 1000); });
  try { return await Promise.race([p, late]); } finally { clearTimeout(timer); }
}

async function sh(server: string, command: string): Promise<string> {
  const lines: string[] = [];
  await limit(new Promise<void>((done, fail) => {
    komodo.execute_server_terminal(
      { server, terminal: "komodo-update", command, init: { command: "bash", recreate: "Always" as any } },
      { onLine: (l: string) => { lines.push(l); }, onFinish: () => done() },
    ).catch(fail);
  }), 60, server);
  await komodo.write("DeleteTerminal", { target: { type: "Server", params: { server } }, terminal: "komodo-update" } as any).catch(() => {});
  return lines.join("\n");
}

async function start(server: string) {
  const h = HOSTS[server];
  const pulled = await limit(komodo.execute_and_poll("PullRepo", { repo: "compose-library-" + server.toLowerCase() }), 120, server + " library copy");
  if (!pulled.success) throw new Error("its copy of the library did not refresh");
  await sh(server, `docker rm -f komodo-update >/dev/null 2>&1; docker run -d --name komodo-update --no-healthcheck --label komodo.skip --entrypoint bash ` +
    `-v /var/run/docker.sock:/var/run/docker.sock -v ${h.base}:${h.base} ghcr.io/moghtech/komodo-periphery:2 ` +
    `${h.lib}/komodo/update.sh ${h.base} ${h.lib}/komodo/${h.file}.yml ${h.copy}`);
}

// The helper's last line, once it has ended: "<date> <time> OK|UPDATED|WENT-BACK|FAILED ..."
async function outcome(server: string, minutes: number, newerThan: number): Promise<string> {
  const until = Date.now() + minutes * 60_000;
  while (Date.now() < until) {
    try {
      const out = await sh(server, `docker inspect -f 'STATE {{.State.Status}} {{.State.StartedAt}}' komodo-update; docker logs --tail 1 komodo-update 2>&1`);
      const state = /STATE (\w+) (\S+)/.exec(out);
      const last = /(OK|UPDATED|WENT-BACK|FAILED)\b.*/.exec(out.split("\n").filter((l) => !l.includes("STATE ")).join("\n"));
      if (state?.[1] === "exited" && Date.parse(state[2]) >= newerThan) return last?.[0] ?? "FAILED: it ended without a result";
    } catch { /* the agent is restarting */ }
    await sleep(10);
  }
  return "FAILED: no result in " + minutes + " minutes";
}

const bad: string[] = [];
if (PART === 1) {
  const backup = await komodo.execute_and_poll("BackupCoreDatabase", {});
  if (!backup.success) throw new Error("The database backup failed, so nothing was updated.");
  await start("NAS-LAB");
  console.log("Backup made. Komodo's own update runs now; komodo-update-2-agents reports how it went.");
} else {
  const core = await outcome("NAS-LAB", 5, Date.now() - 3 * 3600_000);
  console.log("Komodo and NAS-LAB:", core);
  if (!/^(OK|UPDATED)/.test(core)) throw new Error("Komodo itself: " + core + ". The agents were left alone.");
  for (const server of Object.keys(HOSTS).filter((s) => s !== "NAS-LAB")) {
    let r: string;
    try { const t = Date.now() - 60_000; await start(server); r = await outcome(server, 12, t); } catch (e) { r = "FAILED: " + (e as Error).message; }
    console.log(server + ":", r);
    if (!/^(OK|UPDATED)/.test(r)) bad.push(server + ": " + r);
  }
  const { version } = await komodo.read("GetVersion", {});
  for (const s of await komodo.read("ListServers", {})) {
    if (s.info.state !== "Ok" || s.info.version !== version) bad.push(`${s.name}: ${s.info.state}, version ${s.info.version}, Komodo is ${version}`);
    if (!HOSTS[s.name]) bad.push(s.name + ": not in this script's list, so it isn't being updated");
  }
  if (bad.length) throw new Error("Needs a look:\n" + bad.join("\n"));
  console.log("All machines run Komodo " + version + ".");
}
