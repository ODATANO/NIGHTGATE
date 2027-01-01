#!/bin/sh
# Restarts an unhealthy NIGHTGATE container, which docker only marks. Cron runs it every minute: `* * * * * /opt/nightgate/watchdog.sh`.
# After 3 unhealthy checks it asks the server which check fails. The node: no restart, which would not bring the node back. The crawler: it cycles the crawler.
# Anything else, no answer, or 3 checks after the cycle: it restarts the container. Never while the host stalls or within NIGHTGATE_WATCHDOG_START_GRACE seconds of the start.

C=${NIGHTGATE_CONTAINER:-odatano-nightgate}
RUN=${NIGHTGATE_WATCHDOG_STATE_DIR:-/run}
STATE=$RUN/nightgate-watchdog.count
CYCLED=$RUN/nightgate-watchdog.cycled          # epoch seconds of the last crawler cycle
NOTED=$RUN/nightgate-watchdog.noted            # the last decision not to restart and how often it was taken in a row
PASSING=$RUN/nightgate-watchdog.passing        # checks in a row in which every check passed and the container stayed unhealthy
LOG=${NIGHTGATE_WATCHDOG_LOG:-$(dirname "$0")/watchdog.log}
GUARD=${NIGHTGATE_HOST_GUARD:-}                        # a command that vetoes a restart: it fails and prints why
CYCLE_GRACE=${NIGHTGATE_WATCHDOG_CYCLE_GRACE:-900}   # seconds a cycle counts as tried
START_GRACE=${NIGHTGATE_WATCHDOG_START_GRACE:-900}   # seconds after a start in which no restart happens
STOP_WAIT=${NIGHTGATE_WATCHDOG_STOP_WAIT:-90}       # seconds a server that still answers gets to save its wallet states

now() { date -u +%FT%TZ; }

# Indexer service from inside the container: node is there, the operator
# password too, and 127.0.0.1:<PORT> needs no published port. Prints
# "<status> <body>"; status 0 = no answer.
api() {
    docker exec "$C" node -e '
const [method, path] = process.argv.slice(1);
const user = process.env.NIGHTGATE_HTTP_USER || "nightgate";
const auth = "Basic " + Buffer.from(user + ":" + (process.env.NIGHTGATE_HTTP_PASSWORD || "")).toString("base64");
const port = process.env.PORT || "4004";
fetch("http://127.0.0.1:" + port + path, {
    method,
    headers: { accept: "application/json", authorization: auth, "content-type": "application/json" },
    body: method === "POST" ? "{}" : undefined,
    signal: AbortSignal.timeout(20000)
}).then(async r => { console.log(r.status + " " + (await r.text()).replace(/\s+/g, " ").slice(0, 400)); })
  .catch(e => { console.log("0 " + ((e && e.message) || e)); });
' "$1" "$2" 2>/dev/null
}

# Prints "<failing> <phase, checks and warnings>". failing is server, node, crawler or none.
# It is unknown when the server gave no answer with checks in it.
readiness() {
    docker exec "$C" node -e '
const port = process.env.PORT || "4004";
fetch("http://127.0.0.1:" + port + "/odata/v4/midnight-indexer/getReadiness()", { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000) })
    .then(r => r.json())
    .then(b => {
        const c = b.checks;
        const failing = !c ? "unknown"
            : c.database === false || c.runtime === false || c.initialization === false ? "server"
            : c.node === false ? "node"
            : c.crawler === false ? "crawler" : "none";
        console.log(failing + " " + JSON.stringify({ phase: b.phase, checks: c, warnings: b.runtimeWarnings }).slice(0, 600));
    })
    .catch(e => { console.log("unknown " + ((e && e.message) || e)); });
' 2>/dev/null
}

cycle_crawler() {
    p=$(api POST "/odata/v4/midnight-indexer/pauseCrawler")
    sleep 3
    r=$(api POST "/odata/v4/midnight-indexer/resumeCrawler")
    echo "$(now) crawler cycle: pause -> $p | resume -> $r" >> "$LOG"
    for answer in "$p" "$r"; do
        case "$answer" in
            403*) echo "$(now) crawler cycle refused: the server user needs the admin role, set NIGHTGATE_HTTP_ROLES=admin" >> "$LOG"; break ;;
        esac
    done
    case "$r" in
        200*) return 0 ;;
        *) return 1 ;;
    esac
}

# A server that answers can handle the stop signal and saves its wallet states. One that does not answer cannot, so waiting helps nothing.
stop_wait() {
    case "$(api GET "/odata/v4/midnight-indexer/getLiveness()")" in
        200*) echo "$STOP_WAIT" ;;
        *) echo 5 ;;
    esac
}

# How often in a row the decision $1 was taken, this time included.
repeat() {
    noted=$(cat "$NOTED" 2>/dev/null)
    if [ "${noted%% *}" = "$1" ]; then echo $(( ${noted##* } + 1 )); else echo 1; fi
}

# Ends the run without a restart. The decision $1 with the reason $2 is logged the first time and on every 15th check.
skip() {
    count=$(repeat "$1")
    echo "$1 $count" > "$NOTED"
    if [ "$count" -eq 1 ] || [ $((n % 15)) -eq 0 ]; then
        echo "$(now) unhealthy for $n checks, $2 | $detail" >> "$LOG"
    fi
    exit 0
}

# One run at a time: a restart can outlast the minute until the next cron run. Status 1 says another run holds the lock.
exec 9>"$RUN/nightgate-watchdog.lock"
flock -n 9 2>/dev/null
[ $? -eq 1 ] && exit 0

if ! st=$(docker inspect -f '{{.State.Health.Status}}' "$C" 2>/dev/null); then
    echo "$(now) container $C not found; set NIGHTGATE_CONTAINER" >> "$LOG"
    logger -t nightgate-watchdog "container $C not found; set NIGHTGATE_CONTAINER"
    exit 0
fi
n=$(cat "$STATE" 2>/dev/null || echo 0)
if [ "$st" != unhealthy ]; then
    [ "$n" != 0 ] && echo 0 > "$STATE"
    rm -f "$NOTED" "$PASSING"
    exit 0
fi

n=$((n + 1)); echo "$n" > "$STATE"
[ "$n" -ge 3 ] || exit 0

answer=$(readiness)
failing=${answer%% *}
detail=${answer#* }
[ "$failing" = none ] || rm -f "$PASSING"
case "$failing" in
    server|crawler) why="the $failing check fails" ;;
    node) skip node "no restart: the node check fails, and a restart does not bring the node back" ;;
    none)
        # The health status follows a passing answer within one probe. If it does not, the server is too slow for the probe.
        passing=$(( $(cat "$PASSING" 2>/dev/null || echo 0) + 1 )); echo "$passing" > "$PASSING"
        [ "$passing" -lt 3 ] && skip none "no restart yet: every check passes, waiting for the health status to follow"
        why="every check passes, but the health probe still fails" ;;
    unknown) why="the server gave no readiness answer" ;;
    *) failing=unknown; detail=${answer:-no answer from the container}; why="the server gave no readiness answer" ;;
esac

cycled_at=$(cat "$CYCLED" 2>/dev/null || echo 0)
age=$(( $(date +%s) - cycled_at ))
if [ "$failing" = crawler ] && [ "$age" -gt "$CYCLE_GRACE" ]; then
    echo "$(now) unhealthy for $n checks, only the crawler is down: cycling it in place | $detail" >> "$LOG"
    logger -t nightgate-watchdog "unhealthy for $n checks, cycling the crawler of $C"
    date +%s > "$CYCLED"
    if cycle_crawler; then
        echo 0 > "$STATE"
        rm -f "$NOTED"
        exit 0
    fi
    echo "$(now) crawler cycle failed; falling through to the restart" >> "$LOG"
fi

started_at=$(docker inspect -f '{{.State.StartedAt}}' "$C" 2>/dev/null)
started_epoch=$(date -u -d "$started_at" +%s 2>/dev/null || echo 0)
uptime=$(( $(date +%s) - started_epoch ))
if [ "$started_epoch" -gt 0 ] && [ "$uptime" -lt "$START_GRACE" ]; then
    skip grace "$why, restart skipped: container started ${uptime}s ago, start grace is ${START_GRACE}s"
fi

if [ -x "$GUARD" ] && ! msg=$("$GUARD"); then
    skip guard "$why, restart skipped: $msg"
fi

wait=$(stop_wait)
echo "$(now) unhealthy for $n checks, $why: docker restart -t $wait $C | $detail" >> "$LOG"
logger -t nightgate-watchdog "unhealthy for $n checks, restarting $C"
docker restart -t "$wait" "$C" >> "$LOG" 2>&1
echo 0 > "$STATE"
rm -f "$CYCLED" "$NOTED" "$PASSING"
exit 0
