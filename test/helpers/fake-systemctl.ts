import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';

/**
 * A systemd for `deploy/studio-services.sh` to talk to, shared by the suite
 * that drives the script on its own and the one that drives it from behind the
 * hub's own `StudioServices` — so both are testing the same pretend machine.
 */

export const STUDIO_SERVICES_SCRIPT = path.resolve(import.meta.dirname, '../../deploy/studio-services.sh');

export interface Unit {
  /** The whole unit name, `.service` included, as systemctl lists it. */
  name: string;
  slice: string;
  /** `active`, `activating`, `inactive`, … — systemd's ActiveState. */
  active: string;
  enabled: boolean;
}

/**
 * A systemctl that keeps its units in a tab-separated file and answers the
 * handful of questions the script asks, the way systemctl answers them: a
 * `list-units` pattern is a glob and `--state=` a comma-separated list, and
 * `show -p` answers the one property asked for. Every call is recorded one
 * argument per line. `FAKE_DISABLE_FAILS` names units whose `disable` is
 * refused, `FAKE_WONT_STOP` units whose stop is refused outright, and
 * `FAKE_SLOW_STOP` units that go on stopping — `deactivating` — for as long as
 * anybody waits, like a service holding out against SIGTERM.
 */
export const FAKE_SYSTEMCTL = `#!/usr/bin/env bash
state="$FAKE_SYSTEMD_DIR/units"
touch "$state"
{ printf '%s\\n' '---'; printf '%s\\n' "$@"; } >> "$FAKE_SYSTEMD_DIR/calls"
tab=$(printf '\\t')
set_field() {
  awk -F "$tab" -v OFS="$tab" -v unit="$1" -v field="$2" -v value="$3" \\
    '$1 == unit { $field = value } { print }' "$state" > "$state.new" && mv "$state.new" "$state"
}
for last in "$@"; do :; done
case "$1" in
  list-units)
    states=""; pattern=""
    for arg in "$@"; do
      case "$arg" in
        --state=*) states="\${arg#--state=}" ;;
        list-units|-*) ;;
        *) pattern="$arg" ;;
      esac
    done
    while IFS="$tab" read -r unit slice active enabled; do
      [ -n "$unit" ] || continue
      case "$unit" in $pattern) ;; *) continue ;; esac
      case ",$states," in *",$active,"*) ;; *) continue ;; esac
      printf '%s loaded %s running A service\\n' "$unit" "$active"
    done < "$state" ;;
  show)
    prop=""; prev=""
    for arg in "$@"; do
      [ "$prev" = "-p" ] && prop="$arg"
      prev="$arg"
    done
    while IFS="$tab" read -r unit slice active enabled; do
      [ "$unit" = "$last" ] || continue
      case "$prop" in
        Slice) printf '%s\\n' "$slice" ;;
        ActiveState) printf '%s\\n' "$active" ;;
      esac
    done < "$state" ;;
  disable)
    case " $FAKE_DISABLE_FAILS " in *" $last "*) echo "Failed to disable unit: Access denied" >&2; exit 1 ;; esac
    set_field "$last" 4 no
    case " $FAKE_WONT_STOP " in *" $last "*) echo "Failed to stop $last: Operation refused" >&2; exit 1 ;; esac
    case " $FAKE_SLOW_STOP " in *" $last "*) set_field "$last" 3 deactivating ;; *) set_field "$last" 3 inactive ;; esac ;;
  stop)
    case " $FAKE_WONT_STOP " in *" $last "*) exit 1 ;; esac
    case " $FAKE_SLOW_STOP " in *" $last "*) set_field "$last" 3 deactivating ;; *) set_field "$last" 3 inactive ;; esac ;;
  is-active)
    while IFS="$tab" read -r unit slice active enabled; do
      if [ "$unit" = "$last" ]; then
        [ "$active" = active ] && exit 0
        exit 3
      fi
    done < "$state"
    exit 4 ;;
esac
exit 0
`;

export interface Machine {
  conf: string;
  data: string;
  systemd: string;
  bin: string;
}

export function machine(tmp: () => string, units: Unit[], options: { data?: string } = {}): Machine {
  const conf = tmp();
  const data = options.data ?? tmp();
  const systemd = tmp();
  const bin = tmp();
  writeFileSync(path.join(conf, 'hub.env'), `DATA_DIR=${data}\nPORT=8420\n`);
  mkdirSync(path.join(data, 'studio-services'), { recursive: true });
  writeFileSync(
    path.join(systemd, 'units'),
    units.map((u) => `${u.name}\t${u.slice}\t${u.active}\t${u.enabled ? 'yes' : 'no'}\n`).join(''),
  );
  writeFileSync(path.join(bin, 'systemctl'), FAKE_SYSTEMCTL);
  chmodSync(path.join(bin, 'systemctl'), 0o755);
  return { conf, data, systemd, bin };
}

function scriptEnv(m: Machine, env: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GETHOME_CONF: m.conf,
    // The script reads and writes the data directory as the hub's account. The
    // staged directory belongs to whoever runs the suite, so that is the
    // account — the Wi-Fi suite's arrangement, for the same reason.
    GETHOME_USER: userInfo().username,
    FAKE_SYSTEMD_DIR: m.systemd,
    // `systemctl` must be the fake or nothing at all — never the real one on a
    // developer's Linux machine, where it would stop their own services.
    PATH: `${m.bin}:/usr/bin:/bin`,
    // A unit that is slow to stop is waited for this long rather than the two
    // minutes a hub waits; one that stops at once is not waited for at all.
    GETHOME_STUDIO_STOP_WAIT: '2',
    ...env,
  };
}

/** Run the real script, as the path unit would, and return its exit status. */
export function runStudioServicesScript(m: Machine, env: Record<string, string> = {}): number {
  try {
    execFileSync('bash', [STUDIO_SERVICES_SCRIPT, '--quiet'], { env: scriptEnv(m, env), stdio: 'ignore' });
    return 0;
  } catch (error) {
    return (error as { status?: number }).status ?? -1;
  }
}

export function unitsOf(m: Machine): Unit[] {
  return readFileSync(path.join(m.systemd, 'units'), 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      const [name, slice, active, enabled] = line.split('\t') as [string, string, string, string];
      return { name, slice, active, enabled: enabled === 'yes' };
    });
}

/** Each systemctl call as its argument list. */
export function callsOf(m: Machine): string[][] {
  const file = path.join(m.systemd, 'calls');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('---\n')
    .filter((chunk) => chunk.length > 0)
    .map((chunk) => chunk.replace(/\n$/, '').split('\n'));
}

/**
 * Stand in for `gethome-studio-services.path`: run the script whenever the hub
 * leaves a request, until stopped. Asynchronous, so the hub can be waiting on
 * the answer while the script produces it.
 */
export function watchForRequests(m: Machine, env: Record<string, string> = {}): () => void {
  const request = path.join(m.data, 'studio-services', 'request');
  let running = false;
  const timer = setInterval(() => {
    if (running || !existsSync(request)) return;
    running = true;
    execFile('bash', [STUDIO_SERVICES_SCRIPT, '--quiet'], { env: scriptEnv(m, env) }, () => {
      running = false;
    });
  }, 20);
  return () => clearInterval(timer);
}
