// The voice device's monthly update: the text of the Komodo Action voice-update.
// It starts komodo/voice-update.py (its header says what it does) in the esphome container on RPi5-02, in the background,
// and reads its log until the RESULT line. A failed run sends Komodo's own alert.
const SERVER = "RPi5-02", ARGUMENT = "", MINUTES = 60;
const FILE = "/srv/docker/komodo_agent/repos/compose-library/komodo/voice-update.py";
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
async function sh(command: string): Promise<string> {
  const lines: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>((done, fail) => {
        komodo.execute_server_terminal(
          { server: SERVER, terminal: "voice-update", command, init: { command: "bash", recreate: "Always" as any } },
          { onLine: (l: string) => { lines.push(l); }, onFinish: () => done() },
        ).catch(fail);
      }),
      new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("no answer from " + SERVER)), 60_000); }),
    ]);
  } finally {
    clearTimeout(timer);
    await komodo.write("DeleteTerminal", { target: { type: "Server", params: { server: SERVER } }, terminal: "voice-update" } as any).catch(() => {});
  }
  return lines.join("\n");
}

const pulled = await komodo.execute_and_poll("PullRepo", { repo: "compose-library-rpi5-02" });
if (!pulled.success) throw new Error("RPi5-02's copy of the library did not refresh.");
const started = await sh(`docker exec esphome rm -f /dev/shm/voice-update.log; docker exec -i esphome sh -c 'cat > /dev/shm/voice-update.py' < ${FILE} ` +
  `&& docker exec -d esphome sh -c 'python3 /dev/shm/voice-update.py ${ARGUMENT} > /dev/shm/voice-update.log 2>&1' && echo STAR''TED`);
if (!started.includes("STARTED")) throw new Error("The update did not start: " + started.slice(-300));
let last = "";
for (const until = Date.now() + MINUTES * 60_000; Date.now() < until && !/RESULT (OK|FAILED)/.test(last);) {
  await sleep(15);
  last = await sh("docker exec esphome tail -n 4 /dev/shm/voice-update.log").catch(() => last);
}
const result = /RESULT (OK|FAILED).*/.exec(last)?.[0] ?? "RESULT none after " + MINUTES + " minutes: " + last.slice(-300);
console.log(result);
if (!result.startsWith("RESULT OK")) throw new Error("The voice device's update needs a look. " + result);
