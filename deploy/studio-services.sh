#!/usr/bin/env bash
# gethome hub — stop gethome studio's services on this machine, when the hub asks.
#
#   studio-services.sh          stop every one that is running, and say which
#
# Installed as /usr/local/lib/gethome-studio-services.sh and started by
# gethome-studio-services.path when the hub writes
# <DATA_DIR>/studio-services/request.
#
# ── Why this exists ────────────────────────────────────────────────────────
# gethome studio's services can run on the hub's own machine: system units,
# ds-<service>-<project key>.service, in ds.slice, under memory ceilings set
# from what was free on the day they were put there. A board changes after that
# day. When it ran short of memory the hub used to hand a radio back while the
# services went on running, and nothing at all stopped a service filling the
# card that the hub's next update has to fit on.
#
# So the services go first — they are the visitors here — and the hub decides
# when (src/core/radio-pressure.ts for memory, src/core/studio-services.ts for
# the card). Stopping a unit is root's, and the hub runs as an account whose
# point is that it cannot touch anybody else's. So the trade the radio switch,
# the update and the Wi-Fi networks already make: the hub writes one line into
# a directory it owns, a .path unit notices, and this script — root, started by
# systemd, reachable from nothing else — does the work. No sudo rule, and no
# systemctl from the service user.
#
# ── What it stops, and what it never touches ──────────────────────────────
# * Every unit systemd is running or starting that is **both** named in the
#   shape these services are named in — ds-, a lowercase letter or digit, then
#   up to 62 more of those or dashes — **and** whose Slice is ds.slice. Either
#   alone would be a guess: somebody else may call a unit ds-something, and
#   ds.slice is a name anything can ask for.
# * Stopped with `systemctl disable --now`, and a plain `stop` where that
#   fails. Disabled as well as stopped, so it stays stopped across a reboot
#   until somebody starts it again (`enable --now`), rather than coming back at
#   the next boot to do the same thing to the same board.
# * Never anything else: not the hub's own units, not Zigbee2MQTT, and nothing
#   outside ds.slice or named otherwise.
#
# ── The directory is the hub user's, and this is root ──────────────────────
# Everything under <DATA_DIR>/studio-services is read and written as the hub's
# account (`as_hub`), never as root. Root following a name in a directory
# somebody else controls follows whatever they put there — a request that is a
# link to a file only root may read, an answer written through a link into a
# file only root may write. As the account, such a link reaches only what that
# account could reach already. Only systemctl runs as root, because only it
# needs to. And nothing in the request reaches systemctl: the request is an id
# and nothing else, and which units to stop is asked of systemd itself.
#
# ── What it writes ─────────────────────────────────────────────────────────
# `result`: the request's id, one `unit=` line per unit it stopped, by the
# service's name (no .service), and when. An answer
# with no units still answers, so the hub stops waiting: nothing was running by
# the time root looked, and the hub then writes nothing down and says nothing.
set -uo pipefail
# Names are checked with ranges below, and a range means what it says only in
# the C locale.
export LC_ALL=C

CONF_DIR="${GETHOME_CONF:-/etc/gethome}"
HUB_ENV="$CONF_DIR/hub.env"
# The account the hub runs as and the data directory belongs to. The group
# stands in for an older unit that named only that, as wifi-networks.sh says.
HUB_USER="${GETHOME_USER:-${GETHOME_GROUP:-gethome}}"
SLICE="ds.slice"

read_env() { sed -n "s/^$1=//p" "$2" 2>/dev/null | tail -n1; }

DATA_DIR=$(read_env DATA_DIR "$HUB_ENV")
[[ -n "$DATA_DIR" ]] || DATA_DIR=/var/lib/gethome/data

SERVICES_DIR="$DATA_DIR/studio-services"
REQUEST="$SERVICES_DIR/request"
RESULT_FILE="$SERVICES_DIR/result"

# How long the stops are waited for, at most, counted from the moment this
# script starts. systemd gives a service ninety seconds to stop by default and
# then kills it, so this covers one that ignores SIGTERM — and it stays well
# inside the unit's TimeoutStartSec=180, so the answer is always written before
# systemd would kill this script, whatever the services do.
STOP_WAIT="${GETHOME_STUDIO_STOP_WAIT:-120}"
[[ "$STOP_WAIT" =~ ^[0-9]+$ ]] || STOP_WAIT=120
DEADLINE=$((SECONDS + STOP_WAIT))

QUIET=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --quiet) QUIET=1; shift ;;
    *) shift ;;
  esac
done

say() { [[ -n "$QUIET" ]] || printf '%s\n' "$*"; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Run a command as the hub's account — see "the directory is the hub user's"
# above. setpriv first, because it is a plain setresuid with no PAM session to
# write journal lines; runuser where it is missing. Both are util-linux, which
# Debian marks essential. Not running as root — the suite, or anybody running
# this by hand — there is nothing to drop.
as_hub() {
  local uid gid
  if [[ "$(id -u)" != "0" ]]; then
    "$@"
    return
  fi
  uid="$(id -u "$HUB_USER" 2>/dev/null)" || return 1
  gid="$(id -g "$HUB_USER" 2>/dev/null)" || return 1
  if command -v setpriv >/dev/null 2>&1; then
    setpriv --reuid="$uid" --regid="$gid" --clear-groups -- "$@"
  elif command -v runuser >/dev/null 2>&1; then
    runuser -u "$HUB_USER" -- "$@"
  else
    return 1
  fi
}

# Written beside its final name and renamed into place, because the hub reads
# it at any moment and half an answer is an answer with units missing. Created
# 0640, as the account, so nothing is changed through a path afterwards.
write_file() {
  # shellcheck disable=SC2016 # expanded by the inner shell, as the hub's account
  printf '%s' "$2" | as_hub sh -c '
    umask 027
    tmp="$1.tmp.$$"
    if cat > "$tmp" && mv -f "$tmp" "$1"; then exit 0; fi
    rm -f "$tmp"
    exit 1
  ' sh "$1" 2>/dev/null
}

field() { printf '%s\n' "$2" | sed -n "s/^$1=//p" | head -n1; }

# The request's id, written in place by the hub — the shape radio-mode and the
# update request use, because one small write is what PathModified is sure to
# notice. A torn read costs a second look.
read_request() {
  local raw id
  raw="$(as_hub cat "$REQUEST" 2>/dev/null)" || return 1
  id="$(field id "$raw")"
  [[ "$id" =~ ^[A-Za-z0-9._-]{8,64}$ ]] || return 1
  printf '%s' "$id"
}

# The shape these services are named in, without .service — the same pattern
# the hub holds as STUDIO_UNIT, so it reads back only what this would stop.
studio_name() { [[ "$1" =~ ^ds-[a-z0-9][a-z0-9-]{0,62}$ ]]; }

# Every ds-* service systemd is running, starting or reloading — a service in
# a restart loop is "activating", and it would be back in a moment. What each
# one is gets checked below; this only narrows the list.
candidates() {
  systemctl list-units --type=service --state=active,activating,reloading \
    --plain --no-legend --no-pager 'ds-*.service' 2>/dev/null | awk '{ print $1 }'
}

# Disabled and stopped, or plainly stopped where disabling is refused — asked
# for and not waited on (`--no-block`), so every unit's stop runs at once and a
# pass takes as long as its slowest unit rather than all of them end to end:
# three services that each hold out for systemd's ninety seconds, stopped one
# after another, would outlast this unit's own three minutes and leave no
# answer at all. Fails only where systemd refused both.
request_stop() {
  systemctl disable --now --no-block "$1" >/dev/null 2>&1 \
    || systemctl stop --no-block "$1" >/dev/null 2>&1
}

# Where a unit is now, as systemd says it.
state() { systemctl show -p ActiveState --value "$1" 2>/dev/null; }

# Not running any more — or on its way down, which once the deadline has come
# means a stop that is systemd's job now, and systemd finishes one with SIGKILL.
gone() {
  case "$(state "$1")" in
    inactive|failed|deactivating) return 0 ;;
    *) return 1 ;;
  esac
}

apply_one() {
  local id unit name slice content settling count=0 refused=0
  local units=() asked=" "
  id="$(read_request)"
  if [[ -z "$id" ]]; then
    sleep 1
    id="$(read_request)"
  fi
  # Consumed before any work: this file is what re-arms the path unit, and a
  # run that dies must not leave one to be picked up again for ever. As root
  # only when the account cannot be switched to: `rm` unlinks a name and
  # follows nothing, so that fallback cannot be pointed anywhere.
  as_hub rm -f "$REQUEST" 2>/dev/null || rm -f "$REQUEST"
  [[ -n "$id" ]] || return 0

  content="# Written by gethome-studio-services. Do not edit.
# The units of gethome studio's this machine stopped for the hub. See deploy/studio-services.sh.
id=${id}
"
  while read -r unit; do
    [[ -n "$unit" ]] || continue
    name="${unit%.service}"
    [[ "$unit" == "${name}.service" ]] || continue
    studio_name "$name" || continue
    slice="$(systemctl show -p Slice --value "$unit" 2>/dev/null)"
    [[ "$slice" == "$SLICE" ]] || continue
    units+=("$unit")
  done < <(candidates)

  # Every stop is asked for before any is waited on.
  for unit in ${units[@]+"${units[@]}"}; do
    if request_stop "$unit"; then asked+="$unit "; fi
  done
  # Then waited for, until none is still on its way down, or the deadline.
  while (( SECONDS < DEADLINE )); do
    settling=""
    for unit in ${units[@]+"${units[@]}"}; do
      [[ "$asked" == *" $unit "* ]] || continue
      case "$(state "$unit")" in
        active|activating|deactivating|reloading) settling=1; break ;;
      esac
    done
    [[ -n "$settling" ]] || break
    sleep 1
  done
  # A unit systemd refused to stop, or one still running, was not stopped and
  # is not reported as stopped.
  for unit in ${units[@]+"${units[@]}"}; do
    name="${unit%.service}"
    if [[ "$asked" == *" $unit "* ]] && gone "$unit"; then
      content+="unit=${name}
"
      count=$((count + 1))
      say "Stopped ${name}."
    else
      refused=$((refused + 1))
      say "Could not stop ${name}."
    fi
  done
  content+="at=$(now)
"
  as_hub mkdir -p "$SERVICES_DIR" 2>/dev/null || true
  write_file "$RESULT_FILE" "$content" || say "Could not write ${RESULT_FILE}."
  if (( refused > 0 )); then
    say "Stopped ${count} of gethome studio's services; ${refused} would not stop."
  else
    say "Stopped ${count} of gethome studio's services."
  fi
}

# A request written while the last one was being answered does not re-trigger a
# PathModified unit that is still running, so look again before leaving. The
# hub asks one question at a time, which keeps this to one pass in practice;
# the bound is for a hub that somehow does not.
for _ in 1 2 3; do
  # A link counts as there even when it points somewhere the account cannot
  # see, so that it is consumed like any other request that does not read.
  as_hub test -e "$REQUEST" 2>/dev/null || as_hub test -L "$REQUEST" 2>/dev/null || break
  apply_one
done

# Always zero, for the reason update-runner.sh gives: a service that would not
# stop is not a failed unit, and enough failed starts park the service — and
# the path unit with it — until somebody runs `reset-failed` on a machine
# nobody is sitting at. The outcome is in the result file, which is what the
# hub reads.
exit 0
