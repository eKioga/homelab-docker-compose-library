#!/bin/bash
# Brings one host's Komodo containers up to the newest image and to the present compose file. If they don't come up
# healthy, the last good file, images and data are put back.
#   update.sh <base folder> <compose file> [folders under base to copy first, with everything stopped]
# Runs in a helper container of its own, never inside the agent it replaces. The Komodo Actions `komodo-update-1-core`
# and `komodo-update-2-agents` start it. The outcome is in <base>/update-state/result: OK, UPDATED, WENT-BACK or FAILED.
set -u
BASE=$1; FILE=$2; shift 2; COPY=("$@"); ST=$BASE/update-state; WAIT=${WAIT:-240}
mkdir -p "$ST"; chmod 700 "$ST"; rm -f "$ST/result"
say(){ echo "$(date '+%F %T') $*"; }
finish(){ say "$*"; echo "$1 $(date +%s) ${*:2}" > "$ST/result"; [ "$1" = OK ] || [ "$1" = UPDATED ]; exit; }
dc(){ docker compose -f "$@"; }
healthy(){ # every container runs, and is healthy if it has a health check
  local t=0 c bad; while [ $t -lt "$WAIT" ]; do sleep 3; t=$((t+3)); bad=0
    [ -n "$(dc "$1" ps -aq)" ] || bad=1
    for c in $(dc "$1" ps -aq); do case "$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$c")" in "running "|"running healthy") ;; *) bad=1;; esac; done
    [ $bad = 0 ] && [ $t -ge 9 ] && return 0; done; return 1; }

sleep "${START_DELAY:-15}"   # lets the call that started this finish before the agent is replaced
dc "$FILE" config -q || finish FAILED "the compose file is not valid; nothing changed"
dc "$FILE" config --images | sort -u > "$ST/images"
# Keep the images that run now under a tag of their own: once a download moves their tag, Docker may drop them.
for c in $(dc "$FILE" ps -aq); do docker inspect -f '{{.Config.Image}} {{.Image}}' "$c"; done | sort -u > "$ST/before"
n=0; while read -r i id; do n=$((n+1)); docker tag "$id" "update-keep:$n" || finish FAILED "could not keep $i; nothing changed"; done < "$ST/before"
retag(){ n=0; while read -r i id; do n=$((n+1)); docker tag "update-keep:$n" "$i"; done < "$ST/before"; }
now(){ sha256sum < "$FILE"; while read -r i; do docker image inspect -f '{{.Id}}' "$i"; done < "$ST/images"; }
dc "$FILE" pull -q || finish FAILED "the download failed; nothing changed"
dc "$FILE" up -d --dry-run 2>&1 | grep -qiE 'recreate|creat|start' || {
  healthy "$FILE" || finish FAILED "nothing new, but a container is not healthy"
  cp "$FILE" "$ST/good.yml"; finish OK "nothing new"; }
if [ -f "$ST/bad" ] && [ "$(now)" = "$(cat "$ST/bad")" ]; then retag; finish WENT-BACK "still the version that failed before; skipped, the old one runs"; fi

say "something is new, updating"
if [ ${#COPY[@]} -gt 0 ]; then
  dc "$FILE" stop -t 30 >/dev/null 2>&1; rm -rf "$ST/copy"; mkdir "$ST/copy"
  for d in "${COPY[@]}"; do cp -a "$BASE/$d" "$ST/copy/" || { dc "$FILE" start; finish FAILED "could not copy $d; started again unchanged"; }; done
fi
dc "$FILE" up -d --quiet-pull 2>&1 | tail -3
if healthy "$FILE"; then rm -f "$ST/bad"; cp "$FILE" "$ST/good.yml"; finish UPDATED "$(paste -sd' ' "$ST/images")"; fi

say "not healthy, going back"; now > "$ST/bad"
for c in $(dc "$FILE" ps -aq); do echo "--- $(docker inspect -f '{{.Name}} {{.State.Status}}' "$c")"; docker logs --tail 15 "$c" 2>&1 | cut -c1-300; done
dc "$FILE" stop -t 30 >/dev/null 2>&1
retag
for d in "${COPY[@]}"; do rm -rf "$ST/failed-$(basename "$d")"; mv "$BASE/$d" "$ST/failed-$(basename "$d")"; cp -a "$ST/copy/$d" "$BASE/$d"; done
G=$ST/good.yml; [ -f "$G" ] || G=$FILE
dc "$G" up -d --force-recreate --pull never 2>&1 | tail -3
if healthy "$G"; then finish WENT-BACK "the new version did not come up healthy; the old one runs again"; else finish FAILED "neither the new nor the old version is healthy"; fi
