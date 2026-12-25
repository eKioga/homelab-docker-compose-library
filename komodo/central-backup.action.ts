// Deskpost Central's nightly backup: the text of the Komodo Action central-backup (00:30, before Nautical at 01:00).
// Central makes its own snapshot (it refuses while a write is unfinished); this copies it to the Backups share on the
// other volume, compares every file, and only then removes snapshots older than the newest KEEP, in both places.
// A failed run sends Komodo's own alert.
const CONTAINER = "deskpost-2-central-central-1", KEEP = 7;
const FROM = "/volume2/docker/deskpost-2-central/backup", SHARE = "/volume1/Backups", FOLDER = "deskpost-2-central";
const inner = `set -e; umask 077; mkdir -p /b/${FOLDER}; chown 10001:10001 /b/${FOLDER}; chmod 700 /b/${FOLDER}; test -d /s/$N/books; ` +
  `test ! -e /b/${FOLDER}/$N; cp -a /s/$N /b/${FOLDER}/$N; diff -r /s/$N /b/${FOLDER}/$N; ` +
  `for d in /s /b/${FOLDER}; do cd $d; ls -d central-20* | sort | head -n -${KEEP} | while read o; do rm -rf ./$o; done; done; ` +
  `echo FILES $(find /b/${FOLDER}/$N -type f | wc -l) KEPT $(ls -d /s/central-20* | wc -l) $(ls -d /b/${FOLDER}/central-20* | wc -l)`;
// The helper image is fetched first and quietly: it can be gone from the NAS by the next night, and docker's "Unable to find image" line
// inside the result made two good backups (2026-12-24 and 25) count as failed.
const command = `docker image inspect alpine >/dev/null 2>&1 || docker pull -q alpine >/dev/null 2>&1; A=$(docker exec ${CONTAINER} /nodejs/bin/node src/central/index.ts backup 2>&1); ` +
  `N=$(echo "$A" | grep -oE 'central-20[0-9TZ.-]+-[0-9a-f]{8}-[0-9a-f-]{27}' | head -1); ` +
  `if [ -z "$N" ]; then printf 'RES%s no snapshot: %s\\n' ULT "$A"; else ` +
  `O=$(docker run --rm --network none -e N=$N -v ${FROM}:/s -v ${SHARE}:/b alpine sh -c '${inner}' 2>&1) ` +
  `&& printf 'RES%s OK %s %s\\n' ULT "$N" "$O" || printf 'RES%s copy failed: %s\\n' ULT "$O"; fi`;
const lines: string[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
try {
  await Promise.race([
    new Promise<void>((done, fail) => {
      komodo.execute_server_terminal(
        { server: "NAS-LAB", terminal: "central-backup", command, init: { command: "bash", recreate: "Always" as any } },
        { onLine: (l: string) => { lines.push(l); }, onFinish: () => done() },
      ).catch(fail);
    }),
    new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("no answer from NAS-LAB in 180 s")), 180_000); }),
  ]);
} finally {
  clearTimeout(timer);
  await komodo.write("DeleteTerminal", { target: { type: "Server", params: { server: "NAS-LAB" } }, terminal: "central-backup" } as any).catch(() => {});
}
const result = /RESULT .*/.exec(lines.join("\n"))?.[0] ?? "RESULT none: " + lines.slice(-3).join(" ");
console.log(result);
if (!/^RESULT OK .* FILES [1-9]/.test(result)) throw new Error("Central's backup needs a look. " + result);
