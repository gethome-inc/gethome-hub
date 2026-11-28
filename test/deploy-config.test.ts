import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const installer = readFileSync(path.join(repoRoot, 'deploy', 'install.sh'), 'utf8');

const mosquittoBinary = ['/usr/sbin/mosquitto', '/usr/local/sbin/mosquitto', '/opt/homebrew/sbin/mosquitto']
  .find((candidate) => existsSync(candidate));

/**
 * `deploy/` has no type checker behind it, and the configuration it writes is
 * only exercised on a Raspberry Pi. These are the checks that can be made here.
 */
describe('deploy/install.sh', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Pull a heredoc body out of the installer by its delimiter.
   *
   * Quoted or not: the broker drop-in became unquoted when it started naming
   * the password and ACL files it writes, and a helper that silently matched
   * neither would have turned "this config is wrong" into "this test cannot
   * find the config".
   */
  function heredoc(delimiter: string): string {
    const pattern = new RegExp(`<<'?${delimiter}'?\\n([\\s\\S]*?)\\n${delimiter}\\n`);
    const found = installer.match(pattern);
    expect(found, `heredoc ${delimiter} not found in install.sh`).not.toBeNull();
    return found![1]!;
  }

  /**
   * One systemd unit as `install.sh` writes it, from its heredoc marker to the
   * terminator.
   *
   * **Not "up to the next mention of `gethome-hubctl`", which is what three of
   * these did.** That worked only while no line above the units happened to
   * name it, so a *comment* added anywhere earlier in the file silently
   * inverted the slice and emptied it — and an assertion on `''` passes for
   * several of the things these tests check. The heredoc has an exact end;
   * use it.
   */
  function unitBody(service: string): string {
    const start = installer.indexOf(`${service} >/dev/null <<UNIT`);
    expect(start, `${service} is not written by install.sh`).toBeGreaterThan(-1);
    const end = installer.indexOf('\nUNIT\n', start);
    expect(end, `${service}'s heredoc is not terminated`).toBeGreaterThan(start);
    return installer.slice(start, end);
  }

  /**
   * The broker config as it lands on a Pi: our drop-in and ACL with the
   * installer's own paths swapped for ones this test owns.
   */
  function brokerFiles(dir: string, port: number): { conf: string; acl: string } {
    const substitutions: Record<string, string> = {
      '${MQTT_PASSWD_FILE}': path.join(dir, 'gethome.passwd'),
      '${MQTT_ACL_FILE}': path.join(dir, 'gethome.acl'),
      '${MQTT_ENV}': '/etc/gethome/mqtt.env',
      '${MQTT_HUB_USER}': 'gethome-hub',
      '${MQTT_APP_USER}': 'gethome',
    };
    const substitute = (text: string): string =>
      Object.entries(substitutions).reduce((acc, [from, to]) => acc.split(from).join(to), text);
    return {
      conf: substitute(heredoc('MOSQ')).replace('listener 1883', `listener ${port}`),
      acl: substitute(heredoc('MOSQACL')),
    };
  }

  /**
   * **The regression that cost a whole install round.**
   *
   * Our drop-in is included *after* the distribution's own mosquitto.conf,
   * which already sets `persistence` and `persistence_location`. Repeating a
   * string option there is not an override — mosquitto treats it as a fatal
   * config error and refuses to start, so the broker was down, port 1883 was
   * closed, and Zigbee could not work at all on a hub that had otherwise
   * installed perfectly.
   *
   * The failure was invisible because the installer discarded the reason. This
   * test is the cheap half of the fix: it parses our drop-in together with a
   * copy of Debian's config, exactly as mosquitto will on the Pi.
   */
  it('writes a mosquitto drop-in that loads alongside the distribution config', () => {
    const dropIn = heredoc('MOSQ');
    expect(dropIn).toContain('listener 1883');
    // **The broker asks for a password.** It used to be `allow_anonymous true`,
    // which meant anybody on the home Wi-Fi could publish
    // `zigbee2mqtt/<device>/set` and work every light and lock in the house
    // without a hub token — the whole role table on port 8420 sitting next to
    // an open door on 1883.
    expect(dropIn).toContain('allow_anonymous false');
    expect(dropIn).toMatch(/^password_file /m);
    expect(dropIn).toMatch(/^acl_file /m);
    // The fallback is the *other* file, and it must stay a separate branch: a
    // hub whose installer could not set a password up has to keep working.
    expect(heredoc('MOSQ_OPEN')).toContain('allow_anonymous true');

    // Whatever else it grows, it must not repeat what Debian already sets.
    for (const duplicated of ['persistence_location', 'log_dest', 'pid_file']) {
      expect(dropIn, `${duplicated} is already set by the distribution config`)
        .not.toMatch(new RegExp(`^\\s*${duplicated}\\b`, 'm'));
    }

    if (!mosquittoBinary) return; // Proven above; the live parse needs the broker.

    const dir = mkdtempSync(path.join(tmpdir(), 'gethome-mosq-'));
    dirs.push(dir);
    mkdirSync(path.join(dir, 'conf.d'));
    const files = brokerFiles(dir, 1883);
    writeFileSync(path.join(dir, 'conf.d', 'gethome.conf'), files.conf + '\n');
    writeFileSync(path.join(dir, 'gethome.acl'), files.acl + '\n');
    writeFileSync(path.join(dir, 'gethome.passwd'), '');
    // Debian / Raspberry Pi OS ship exactly this.
    writeFileSync(
      path.join(dir, 'mosquitto.conf'),
      [
        'persistence true',
        `persistence_location ${dir}/`,
        `log_dest file ${dir}/mosquitto.log`,
        `include_dir ${dir}/conf.d`,
        '',
      ].join('\n'),
    );

    let output = '';
    try {
      // Parses the config and exits; `-h` never opens a socket, so this is safe
      // to run in CI next to whatever else is using 1883.
      output = execFileSync(mosquittoBinary, ['-c', path.join(dir, 'mosquitto.conf'), '-h'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      output = `${failure.stdout ?? ''}${failure.stderr ?? ''}`;
    }
    expect(output).not.toMatch(/Duplicate .* value in configuration/i);
    expect(output).not.toMatch(/^\s*Error:/im);
  });

  /**
   * **A hub's broker has to start where AppArmor confines mosquitto.**
   *
   * AppArmor's own profile for `/usr/sbin/mosquitto`, which Ubuntu 26.04's
   * `apparmor` package ships as `/etc/apparmor.d/mosquitto`, lets the broker
   * read its configuration only under `/etc/mosquitto`: a file directly in it,
   * or anything in `conf.d/`, `certs/` or `ca_certificates/`. On a machine
   * that loads the profile, a password file or an ACL anywhere else is a broker
   * that will not start — port 1883 closed, Zigbee and every MQTT device gone,
   * on a hub that installed perfectly. Running a broker cannot catch that here,
   * because CI unloads the profile so that `deploy-mqtt-acl.test.ts` can start
   * one from a temporary directory, so the paths are read off the installer.
   */
  it('keeps every file the broker reads where AppArmor lets mosquitto read it', () => {
    const variables = new Map(
      [...installer.matchAll(/^(MQTT_\w+_FILE)="([^"$]+)"$/gm)].map(([, name, value]) => [name!, value!]),
    );
    const resolve = (raw: string): string =>
      raw.replace(/^"|"$/g, '').replace(/\$\{?(\w+)\}?/g, (whole, name: string) => variables.get(name) ?? whole);

    // What the installer writes for the broker — the drop-in from its own
    // heredocs, the password file and the ACL by renaming each into place —
    // and what the broker is told to open.
    const written = [
      ...[...installer.matchAll(/tee\s+(\S+)\s+>\/dev\/null\s+<<'?MOSQ\w*'?$/gm)].map(([, target]) => resolve(target!)),
      ...[...installer.matchAll(/mv -f "\$stage\/\w+" ("\$MQTT_\w+_FILE")/g)].map(([, target]) => resolve(target!)),
    ];
    const directives = /^\s*(password_file|acl_file|psk_file|include_dir|cafile|capath|certfile|keyfile|crlfile)\s+(\S+)/gm;
    const opened = ['MOSQ', 'MOSQ_OPEN'].flatMap((delimiter) =>
      [...heredoc(delimiter).matchAll(directives)].map(([, directive, file]) => ({
        directive: directive!,
        file: resolve(file!),
      })),
    );
    // Found at all, or this would pass on an installer it can no longer read.
    expect(written.length, 'the broker’s files are no longer found in install.sh').toBeGreaterThanOrEqual(4);
    expect(opened.map((entry) => entry.directive)).toEqual(expect.arrayContaining(['password_file', 'acl_file']));

    const readable = (file: string): boolean =>
      /^\/etc\/mosquitto\/[^/]+$/.test(file) || /^\/etc\/mosquitto\/(conf\.d|certs|ca_certificates)(\/|$)/.test(file);
    for (const file of [...written, ...opened.map((entry) => entry.file)]) {
      expect(readable(file), `mosquitto confined by AppArmor cannot read ${file}: keep it under /etc/mosquitto`).toBe(
        true,
      );
    }
  });

  /**
   * **Never lock the hub out of its own broker.**
   *
   * Turning authentication on is three files that all have to land: the
   * password file, the ACL, and the drop-in that names them. mosquitto opens
   * the first two *after* dropping privileges to its own account, so a
   * root-owned 0600 password file is a broker that refuses to start —
   * "Error: Unable to open pwfile", port 1883 closed, Zigbee and every MQTT
   * device gone, on a hub that installed perfectly. Reproduced against
   * mosquitto 2.0.18.
   *
   * An open broker is a hole. A broker that will not start is a hub with no
   * radios at all, and this installer must never pick the second while trying
   * to fix the first — so every step that can fail has to clear `MQTT_SECURED`
   * and fall back, rather than leave the drop-in pointing at a file nobody can
   * read.
   */
  /**
   * **The broker's two files are the broker's own.** mosquitto opens them as
   * its own account, and from 2.0.16 on it also checks their owner and group
   * against that account, warning at every start and every reload — "owner is
   * not mosquitto. Future versions will refuse to load this file" — about the
   * `root:mosquitto` 0640 this used to write. A release that refuses would be a
   * hub whose broker does not start after an `apt upgrade`, so both files go to
   * the account and its primary group, 0600. What a broker says about the
   * result is `deploy-mqtt-acl.test.ts`, which runs this function and has one
   * read them; this pins how it gets there.
   */
  it('writes the broker its files as its own, before they take their names', () => {
    const start = installer.indexOf('write_broker_files() {');
    expect(start, 'install.sh no longer writes the broker its files in one place').toBeGreaterThan(0);
    const write = installer.slice(start, installer.indexOf('\n}\n', start));

    expect(installer).toMatch(/^MQTT_BROKER_USER="mosquitto"$/m);
    // Its primary group, which is the gid the broker has once it is that
    // account — dropped to as root or started as it by `User=`.
    expect(write).toMatch(/group="\$\(id -gn "\$MQTT_BROKER_USER" 2>\/dev\/null\)"/);
    expect(write).toMatch(/\$SUDO chown "\$MQTT_BROKER_USER:\$group" "\$stage\/passwd" "\$stage\/acl"/);
    expect(write).toMatch(/\$SUDO chmod 0600 "\$stage\/passwd" "\$stage\/acl"/);
    expect(installer).not.toMatch(/chown root:mosquitto/);

    // Built in a directory of root's beside the two files — so renaming them
    // is a rename — and made the broker's there, before either takes its name.
    expect(write).toMatch(/stage="\$\{MQTT_PASSWD_FILE%\/\*\}\/\.gethome-staging"/);
    expect(write).toMatch(/\$SUDO mkdir -m 0700 "\$stage"/);
    expect(write.indexOf('chmod 0600')).toBeLessThan(write.indexOf('mv -f'));
    expect(write).toMatch(/mv -f "\$stage\/acl" "\$MQTT_ACL_FILE"/);
    expect(write).toMatch(/mv -f "\$stage\/passwd" "\$MQTT_PASSWD_FILE"/);

    // `mosquitto_passwd -c` only ever on a name that does not exist yet: from
    // 2.1 it opens with O_EXCL and refuses one that does ("File exists"), which
    // on the final name would be every update after the first falling back to
    // an open broker. The staging directory is emptied first for the same
    // reason.
    expect(write).toMatch(/mosquitto_passwd -c -b "\$stage\/passwd"/);
    expect(installer).not.toMatch(/mosquitto_passwd -c[^\n]*\$MQTT_PASSWD_FILE/);
    expect(write.indexOf('rm -rf "$stage"')).toBeLessThan(write.indexOf('mkdir -m 0700'));

    // However it fails, neither final file is left for the drop-in to name.
    expect(write).toMatch(/\$SUDO rm -f "\$MQTT_PASSWD_FILE" "\$MQTT_ACL_FILE"/);
  });

  it('refuses to switch the broker to passwords unless every part of it landed', () => {
    const section = installer.slice(
      installer.indexOf('# ── Mosquitto ──'),
      installer.indexOf('# ── mDNS ──'),
    );
    expect(section).not.toBe('');

    // Nothing is written on the strength of `mosquitto_passwd` existing.
    expect(section).toMatch(/command -v mosquitto_passwd/);
    // Off until every part of it has landed: the flag starts empty, and the
    // one line that sets it is the success of the function that writes both
    // files — every way that can fail leaves it empty and the broker open.
    expect(section).toMatch(/^MQTT_SECURED=""$/m);
    expect(section.match(/MQTT_SECURED=1/g)).toHaveLength(1);
    expect(section).toMatch(/if write_broker_files; then\n\s+MQTT_SECURED=1\n/);
    // The drop-in, the credentials file and the ACL are all behind it.
    expect(section).toMatch(/if \[\[ -n "\$MQTT_SECURED" \]\]; then/);

    // **The passwords are minted once and kept.** Rotating them on every run
    // would silently break every integration the owner had wired in, on every
    // update — and `gethome-hubctl update` is this script again.
    expect(section).toMatch(/mqtt_env_value MQTT_PASSWORD/);
    expect(section).toMatch(/mqtt_env_value MQTT_INTEGRATION_PASSWORD/);
    expect(section, 'an existing password has to survive a re-run')
      .toMatch(/\[\[ -n "\$MQTT_HUB_PASS" \]\] \|\| MQTT_HUB_PASS=/);

    // A stale credentials file beside an open broker is the other way round of
    // the same lockout: both services would send a password nobody is checking.
    expect(section).toMatch(/rm -f "\$MQTT_ENV"/);
  });

  /**
   * **The passwords are minted once, and a re-run must not touch them.**
   *
   * `gethome-hubctl update` is this script again, and so is every install the
   * owner re-runs — so a `gen_secret` on each pass would silently break every
   * board they had wired in, every time the hub updated, with no message
   * anywhere. Reading the installer cannot prove that; this runs its own two
   * functions against a file the test owns, the way the cgroup test runs
   * `enable_memory_cgroup`.
   */
  it('mints broker passwords once and reuses them on every later run', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gethome-cred-'));
    dirs.push(dir);

    /** One pass of the installer's credential block, in isolation. */
    const pass = (): { hub: string; app: string; wasOpen: string } => {
      const output = execFileSync(
        'bash',
        [
          '-c',
          `set -euo pipefail
           SUDO=""
           CONF_DIR="$2"
           MQTT_ENV="$CONF_DIR/mqtt.env"
           eval "$(sed -n '/^gen_secret() {/,/^}/p' "$1")"
           eval "$(sed -n '/^mqtt_env_value() {/,/^}/p' "$1")"
           MQTT_HUB_PASS="$(mqtt_env_value MQTT_PASSWORD)"
           MQTT_APP_PASS="$(mqtt_env_value MQTT_INTEGRATION_PASSWORD)"
           MQTT_WAS_OPEN=""
           [[ -z "$MQTT_HUB_PASS" && -f "$CONF_DIR/hub.env" ]] && MQTT_WAS_OPEN=1
           [[ -n "$MQTT_HUB_PASS" ]] || MQTT_HUB_PASS="$(gen_secret)"
           [[ -n "$MQTT_APP_PASS" ]] || MQTT_APP_PASS="$(gen_secret)"
           printf '%s %s %s\n' "$MQTT_HUB_PASS" "$MQTT_APP_PASS" "\${MQTT_WAS_OPEN:-no}"
           printf 'MQTT_PASSWORD=%s\nMQTT_INTEGRATION_PASSWORD=%s\n' \
             "$MQTT_HUB_PASS" "$MQTT_APP_PASS" > "$MQTT_ENV"`,
          'bash',
          path.join(repoRoot, 'deploy', 'install.sh'),
          dir,
        ],
        { encoding: 'utf8' },
      ).trim().split(' ');
      return { hub: output[0]!, app: output[1]!, wasOpen: output[2]! };
    };

    const first = pass();
    // 32 hex characters. Hex because this value also travels through a
    // `mqtt://user:pass@host` URL and gets pasted into ESP32 sketches, where a
    // `/` or a `+` would have to be percent-encoded by every reader.
    expect(first.hub).toMatch(/^[0-9a-f]{32}$/);
    expect(first.app).toMatch(/^[0-9a-f]{32}$/);
    expect(first.app, 'the two accounts must not share a password').not.toBe(first.hub);
    // A hub that did not exist before is not one whose integrations just broke.
    expect(first.wasOpen).toBe('no');

    const second = pass();
    expect(second.hub, 'an update must not rotate the broker password').toBe(first.hub);
    expect(second.app).toBe(first.app);

    // An existing hub whose broker had no password: new credentials, and the
    // one warning that says the owner's own boards have stopped publishing.
    rmSync(path.join(dir, 'mqtt.env'));
    writeFileSync(path.join(dir, 'hub.env'), 'PORT=8420\n');
    const upgraded = pass();
    expect(upgraded.wasOpen).toBe('1');
    expect(upgraded.hub).not.toBe(first.hub);
    // And it is said once, not on every run afterwards.
    expect(pass().wasOpen).toBe('no');
  });

  /**
   * The credentials reach both services through systemd, and never through
   * hub.env — which is written *only when it is absent*, so a new variable in
   * it would never reach a hub being upgraded. That is the same trap that makes
   * a `GETHOME_UPDATE=1` line there the wrong answer.
   */
  it('hands the broker credentials to both units, after hub.env', () => {
    const hubUnit = unitBody('gethome-hubd.service');
    const z2mUnit = unitBody('gethome-zigbee2mqtt.service');

    for (const unit of [hubUnit, z2mUnit]) {
      expect(unit).not.toBe('');
      // Optional, with a leading dash: a hub whose installer could not set a
      // password up has no such file and must still start.
      expect(unit).toMatch(/^EnvironmentFile=-\$\{CONF_DIR\}\/mqtt\.env$/m);
    }

    // **Order is the rollback story.** `install.sh` puts the previous build
    // back when a new one fails its health check, and that build may predate
    // MQTT_USERNAME — but every build the hub has ever had reads MQTT_URL, and
    // a later EnvironmentFile is the one that wins.
    const hubEnvAt = hubUnit.indexOf('EnvironmentFile=${CONF_DIR}/hub.env');
    const mqttEnvAt = hubUnit.indexOf('EnvironmentFile=-${CONF_DIR}/mqtt.env');
    expect(hubEnvAt).toBeGreaterThan(-1);
    expect(mqttEnvAt, 'mqtt.env has to be read after hub.env').toBeGreaterThan(hubEnvAt);

    const credentials = heredoc('MQTTENV');
    expect(credentials).toMatch(/^MQTT_URL=mqtt:\/\/\$\{MQTT_HUB_USER\}:/m);
    expect(credentials).toMatch(/^MQTT_USERNAME=/m);
    expect(credentials).toMatch(/^MQTT_INTEGRATION_USERNAME=/m);
    // Zigbee2MQTT reads its own names for the same account — an override, never
    // an edit to configuration.yaml, which holds the network key.
    expect(credentials).toMatch(/^ZIGBEE2MQTT_CONFIG_MQTT_USER=/m);
    expect(credentials).toMatch(/^ZIGBEE2MQTT_CONFIG_MQTT_PASSWORD=/m);
    expect(installer, 'the file holds every password on this machine')
      .toMatch(/chmod 0600 "\$MQTT_ENV"/);
  });

  it('refuses 32-bit systems by name, and only builds 64-bit bundles', () => {
    // Every supported board (Zero 2 W, 3, 4, 5) is 64-bit, and 32-bit has no
    // prebuilt SQLite binding. The installer and CI have to agree on that, or
    // a Pi is told to download something nobody publishes.
    expect(installer).toMatch(/armv7l\|armv8l\)/);
    expect(installer).toMatch(/64-bit operating system|64-bit system/);
    expect(installer).not.toMatch(/NODE_ARCH="linux-armv7l"/);

    const workflow = readFileSync(path.join(repoRoot, '.github/workflows/bundle.yml'), 'utf8');
    expect(workflow).toContain('linux-arm64');
    expect(workflow).toContain('linux-x64');
    expect(workflow).not.toContain('linux-armv7l');
  });

  /**
   * The Zero 2 W path, which cannot be reproduced on a build machine: these are
   * the values that decide whether the hub survives on 512 MB.
   *
   * `MemoryMax` on hubd is the one that has to stay gone. Measured, the hub is
   * 119 MB resident with Matter off and 178 MB with it on, and a hard cap near
   * that turns a busy minute into a kill — which is what a 260 MB ceiling was
   * doing during the install. Throttling with `MemoryHigh` slows the cgroup
   * down instead and lets the garbage collector catch up.
   */
  it('sizes a 512 MB board to throttle rather than kill, and budgets it one radio', () => {
    const small = installer.slice(
      installer.indexOf('if [[ "$RAM_MB" -gt 0 && "$RAM_MB" -le 1024 ]]'),
      installer.indexOf('# ── System packages'),
    );
    expect(small).not.toBe('');
    expect(small).toContain('HUB_MEM_HIGH="MemoryHigh=');
    expect(small, 'a hard cap on hubd is what caused the restarts').not.toMatch(/HUB_MEM_MAX=/);
    // Zigbee2MQTT keeps a hard cap: it is the optional process and should die
    // on its own rather than take the hub down with it.
    expect(small).toContain('Z2M_MEM_MAX="MemoryMax=');

    // One radio, not none. The installer used to switch Matter off here
    // outright, which was wrong whenever no coordinator was plugged in — the
    // board then ran neither radio. It now records the *budget* and lets
    // gethome-zigbee-detect spend it, since that is the only thing that knows
    // whether the stick is actually there.
    expect(small).toContain('RADIO_BUDGET=one');
    expect(small, 'the radio decision moved to the detector').not.toContain('MATTER_DEFAULT=');

    // --optimize-for-size is rejected by NODE_OPTIONS, so it can only reach
    // the hub through the unit's own command line.
    expect(small).toContain('--optimize-for-size');
    expect(
      installer.slice(installer.indexOf('ExecStart=${NODE_BIN}')),
      'the V8 flags have to be argv, not NODE_OPTIONS',
    ).toMatch(/ExecStart=\$\{NODE_BIN\} \$\{HUB_V8_FLAGS\}/);

    // And the unit must not carry a MemoryMax for hubd from anywhere else.
    const hubUnit = unitBody('gethome-hubd.service');
    expect(hubUnit).toContain('${HUB_MEM_HIGH}');
    // A directive, not the word — the comment above it explains why there
    // isn't one, and matching prose would make this test unfixable.
    expect(hubUnit).not.toMatch(/^\s*MemoryMax=/m);
  });

  /**
   * A radio budget is a measurement of the machine, and the machine moves.
   *
   * `hub.env` is written only when absent — right for the settings in it, and
   * wrong for `GETHOME_RADIO`, which is what this script measured from the RAM
   * it found. Moving the SD card into a bigger Pi is the commonest way a home
   * grows, and it carries that file along: a card that started in a Zero 2 W
   * went on telling a Pi 5 it had memory for one radio, for ever, because
   * re-running the installer does not rewrite an existing file either.
   *
   * The direction is the whole of it. Widening a stale `one` removes a
   * restriction; narrowing a stored `both` would stamp on the documented
   * hand-edit and on the owner's own override, so it must never happen.
   */
  it('widens a stale radio budget when the card has moved to a bigger board, and never narrows one', () => {
    const block = installer.slice(installer.indexOf('STORED_RADIO='));
    expect(block, 'the reconcile is gone').not.toBe('');

    // Both halves of the guard, in this order: a stored `one` on a board that
    // now measures `both`. Either side dropped turns this into something that
    // can take a radio away from a board that was measured for two.
    expect(block).toMatch(/\$STORED_RADIO" == "one".*\$RADIO_BUDGET" == "both"/);
    // Nothing may rewrite the file in the other direction.
    expect(block.slice(0, block.indexOf('\nfi\n')))
      .not.toMatch(/GETHOME_RADIO=both\$?\/GETHOME_RADIO=one/);

    // A temp file, never `sed -i`: BSD sed reads the next argument as a backup
    // suffix, which is the portability trap this repo has already paid for.
    expect(block.slice(0, 2000), 'sed -i is not portable').not.toMatch(/sed -i /);
  });

  /**
   * The small tier is two tiers, and the test above cannot tell.
   *
   * That one slices the whole `-le 1024` block, so every assertion in it is
   * satisfied by *either* branch — it would stay green if the 512 MB values
   * were deleted outright. This pins the split: that a 1 GB board gets its own,
   * larger ceilings, and that the 512 MB ones are still there to be inherited
   * by nothing.
   *
   * The fault it exists to prevent is the one that was shipped: a 1 GB board
   * ran on `MemoryHigh=200M`, sized for a board with ~415 MB of MemTotal, so
   * the hub was throttled with hundreds of megabytes free — and throttling is
   * what `radio-pressure.ts` acts on, which means a radio could be handed back
   * on a board whose memory was never the problem.
   */
  it('gives a 1 GB board its own ceilings rather than a 512 MB board\'s', () => {
    const smallTier = installer.slice(
      installer.indexOf('if [[ "$RAM_MB" -gt 0 && "$RAM_MB" -le 1024 ]]'),
      installer.indexOf('# ── System packages'),
    );
    const splitAt = smallTier.indexOf('if [[ "$RAM_MB" -le "$TIGHT_BOARD_MAX_MB" ]]');
    expect(splitAt, 'the small tier no longer splits on memory').toBeGreaterThan(-1);
    const tight = smallTier.slice(splitAt, smallTier.indexOf('  else', splitAt));
    const roomy = smallTier.slice(smallTier.indexOf('  else', splitAt));

    // The measured 512 MB values, which are the ones that cannot be reproduced
    // on a build machine and so can only be pinned here.
    expect(tight).toContain('TIGHT_BOARD=1');
    expect(tight).toContain('HUB_MEM_HIGH="MemoryHigh=200M"');
    expect(tight).toContain('Z2M_MEM_MAX="MemoryMax=230M"');

    // A 1 GB board raises every one of them. Compared as numbers rather than
    // pinned to a literal: what matters is that the roomier tier is roomier,
    // not which round number it landed on.
    const ceiling = (block: string, name: string): number => {
      const found = block.match(new RegExp(`${name}="Memory(?:High|Max)=(\\d+)M"`));
      expect(found, `${name} missing from the 1 GB tier`).not.toBeNull();
      return Number(found![1]);
    };
    expect(ceiling(roomy, 'HUB_MEM_HIGH')).toBeGreaterThan(ceiling(tight, 'HUB_MEM_HIGH'));
    expect(ceiling(roomy, 'Z2M_MEM_HIGH')).toBeGreaterThan(ceiling(tight, 'Z2M_MEM_HIGH'));
    expect(ceiling(roomy, 'Z2M_MEM_MAX')).toBeGreaterThan(ceiling(tight, 'Z2M_MEM_MAX'));

    // Still no hard cap on the hub, on either side of the split: that is what
    // turned a busy minute into a restart.
    expect(smallTier).not.toMatch(/HUB_MEM_MAX=/);
    // And --optimize-for-size on both, since NODE_OPTIONS refuses it and the
    // unit's command line is the only way it reaches the hub. Only the
    // semi-space pin — memory bought with GC throughput — is the tight tier's.
    //
    // Matched against the *assignment*, never the block: the comment beside it
    // names the flag to explain why it is gone, and asserting on prose is how a
    // test becomes unfixable (the `MemoryMax` check above says the same).
    const v8Flags = (block: string): string => {
      const found = block.match(/HUB_V8_FLAGS="([^"]*)"/);
      expect(found, 'HUB_V8_FLAGS missing').not.toBeNull();
      return found![1]!;
    };
    expect(v8Flags(roomy)).toContain('--optimize-for-size');
    expect(v8Flags(roomy), 'the semi-space pin is a scarcity trade')
      .not.toContain('--max-semi-space-size');
    expect(v8Flags(tight)).toContain('--max-semi-space-size=1');

    // The threshold has to separate two families of hardware with nothing near
    // it: a Zero 2 W reports 415-490 MB of MemTotal, a "1 GB" Pi 920-970.
    const split = installer.match(/TIGHT_BOARD_MAX_MB=(\d+)/);
    expect(split).not.toBeNull();
    const value = Number(split![1]);
    expect(value).toBeGreaterThan(490);
    expect(value).toBeLessThan(920);

    // Both halves are still one radio: raising a ceiling is not promoting a
    // board, and the 1 GB tier has never been measured.
    expect(smallTier).toContain('RADIO_BUDGET=one');
    expect(roomy, 'the budget is decided once, above the split').not.toContain('RADIO_BUDGET=');
  });

  /**
   * A room drawing moves ~40 MB through the hub in objects only a full
   * collection frees, and a 512 MB board's hub runs ~15 MB under its
   * `MemoryHigh` — on 2026-10-23 one drawing held it at the limit long enough
   * for the pressure watch to stand Matter down. Two things give it back, and
   * both are this tier's alone: `--expose-gc`, which `src/room-pictures/store.ts`
   * needs before it can collect, and glibc tuned to return what is freed.
   */
  it('lets a 512 MB hub hand a drawing’s memory back', () => {
    const smallTier = installer.slice(
      installer.indexOf('if [[ "$RAM_MB" -gt 0 && "$RAM_MB" -le 1024 ]]'),
      installer.indexOf('# ── System packages'),
    );
    const splitAt = smallTier.indexOf('if [[ "$RAM_MB" -le "$TIGHT_BOARD_MAX_MB" ]]');
    const tight = smallTier.slice(splitAt, smallTier.indexOf('  else', splitAt));
    const roomy = smallTier.slice(smallTier.indexOf('  else', splitAt));

    // Assignments, never prose: the comments beside them name both.
    expect(tight.match(/HUB_V8_FLAGS="([^"]*)"/)?.[1]).toContain('--expose-gc');
    expect(tight).toMatch(/^\s*HUB_MALLOC_ENV="Environment=MALLOC_MMAP_THRESHOLD_=131072 MALLOC_ARENA_MAX=2"$/m);
    expect(roomy.match(/HUB_V8_FLAGS="([^"]*)"/)?.[1]).not.toContain('--expose-gc');
    expect(roomy).not.toMatch(/^\s*HUB_MALLOC_ENV=/m);
    // Empty everywhere else, and in the unit on its own line, where an empty
    // value is an empty line rather than a broken directive.
    expect(installer).toMatch(/^HUB_MALLOC_ENV=""$/m);
    expect(unitBody('gethome-hubd.service')).toMatch(/^\$\{HUB_MALLOC_ENV\}$/m);
    expect(unitBody('gethome-zigbee2mqtt.service')).not.toContain('MALLOC');
  });

  /**
   * `StartLimitIntervalSec=` and `StartLimitBurst=` are [Unit] options —
   * systemd moved them there in v230 and answers the old [Service] placement
   * with "Unknown key 'StartLimitIntervalSec' in section [Service], ignoring".
   *
   * The cost is quiet twice over: a warning on every unit load, so the hub's
   * journal carried eight of them per install, and a restart rate limit that
   * silently does not exist — the thing meant to stop a broken hub from
   * hammering itself into an unreadable log was never in force.
   */
  it('puts the systemd restart limits in the section systemd reads', () => {
    const units = [
      unitBody('gethome-hubd.service'),
      unitBody('gethome-zigbee2mqtt.service'),
    ];
    for (const unit of units) {
      expect(unit).not.toBe('');
      // Split on the section *header*, not the first mention of it: the
      // comment above these keys names `[Service]` while explaining why they
      // are not in it, and a bare indexOf finds the prose first.
      const service = unit.slice(unit.indexOf('\n[Service]\n'));
      for (const key of ['StartLimitIntervalSec', 'StartLimitBurst']) {
        expect(unit, `${key} must be set at all`).toMatch(new RegExp(`^${key}=`, 'm'));
        expect(service, `${key} in [Service] is ignored by systemd`)
          .not.toMatch(new RegExp(`^${key}=`, 'm'));
      }
    }
  });

  /**
   * The two units behind "update my hub from the app".
   *
   * The hub writes a run id into its own data directory; `gethome-update.path`
   * notices and starts `gethome-update.service`, which is root. Three
   * properties of that pair are load-bearing and none of them is obvious from
   * reading the unit, so they are pinned here.
   */
  describe('the update units', () => {
    // From each heredoc marker to its own terminator — never to the next
    // mention of a helper, which a hoist of that helper's definition (it is
    // now near the top) would move above these and silently empty the slice,
    // passing every assertion on ''. The `unitBody` helper slices to `\nUNIT\n`.
    const updateService = unitBody('gethome-update.service');
    const updatePath = unitBody('gethome-update.path');

    it('watches the file the hub actually writes', () => {
      expect(updatePath).toMatch(/^PathModified=\$\{DATA_DIR\}\/update\/request$/m);
      expect(updatePath).toMatch(/^Unit=gethome-update\.service$/m);
    });

    it('never runs the update service at boot', () => {
      // A [Install] section plus `systemctl enable` would update a hub every
      // time the machine came up, which nobody asked for — and the path unit
      // is the only thing that should ever start this.
      expect(updateService).not.toMatch(/^\[Install\]$/m);
      expect(installer).not.toMatch(/systemctl enable[^\n]*gethome-update\.service/);
      // The path unit is the half that *is* enabled.
      expect(installer).toMatch(/systemctl enable --now gethome-update\.path/);
    });

    it('is not ordered after the hub it restarts', () => {
      // The installer this runs restarts gethome-hubd half way through. A unit
      // ordered after the hub is a unit systemd may stop when the hub stops,
      // which would kill an update in the middle of writing /opt/gethome.
      expect(updateService).not.toMatch(/^After=gethome-hubd/m);
    });

    it('does not let systemd time the update out', () => {
      // A Type=oneshot otherwise gets 90 seconds. A real update is apt, a
      // bundle download, migrations onto an SD card and up to four minutes of
      // health check — and the likeliest place a timeout lands is after the
      // symlink has moved to the new build and before the check that would
      // have rolled it back, killing the only thing that could undo it.
      expect(updateService).toMatch(/^TimeoutStartSec=infinity$/m);
    });

    it('passes the hub account to the runner, so its data-directory I/O can drop to it', () => {
      // update-runner.sh is root and does its <data>/update reads and writes as
      // this account (as_hub). Without the account named in the unit it would
      // fall back to the `gethome` default — right today, but the unit is where
      // the name belongs, beside the Wi-Fi unit that already carries it.
      expect(updateService).toMatch(/^Environment=GETHOME_USER=\$\{SERVICE_USER\}$/m);
    });

    it('makes the hub’s data directories as the hub’s account, not root through a path', () => {
      // /var/lib/gethome is the hub account's. Root makes only the top of the
      // tree and hands it over; the account makes <data> and <data>/update, so
      // a name under it the account replaced with a link is one root never
      // follows — as `mkdir -p` and `chmod` both do. `chown -R` stays root's.
      expect(installer).toMatch(/as_service_user mkdir -p "\$DATA_DIR" "\$DATA_DIR\/update"/);
      expect(installer).toMatch(/as_service_user chmod 0750 \/var\/lib\/gethome "\$DATA_DIR"/);
      // The old root mkdir/chmod of the hub's own directories must not return.
      expect(installer).not.toMatch(/\$SUDO mkdir -p "\$INSTALL_DIR" "\$DATA_DIR"/);
      expect(installer).not.toMatch(/\$SUDO chmod 0750 \/var\/lib\/gethome/);
    });
  });

  /**
   * The two units behind "add another Wi-Fi network for my hub" — the update
   * pair's shape, and the same three things are load-bearing.
   */
  describe('the Wi-Fi network units', () => {
    const wifi = installer.slice(
      installer.indexOf('manage_wifi_networks() {'),
      installer.indexOf('WIFI_NETWORKS_UNITS=""'),
    );
    const wifiPath = wifi.slice(
      wifi.indexOf('gethome-wifi.path >/dev/null <<UNIT'),
      wifi.indexOf('gethome-wifi.service >/dev/null <<UNIT'),
    );
    const wifiService = wifi.slice(
      wifi.indexOf('gethome-wifi.service >/dev/null <<UNIT'),
      wifi.indexOf('<<DISPATCH'),
    );

    it('watches the file the hub actually writes', () => {
      // `src/core/wifi-networks.ts` writes `<data>/wifi/request`; a unit
      // watching any other path is a setting that queues changes for ever.
      expect(wifiPath).toMatch(/^PathModified=\$\{DATA_DIR\}\/wifi\/request$/m);
      expect(wifiPath).toMatch(/^Unit=gethome-wifi\.service$/m);
    });

    it('never runs the service at boot, and enables the path unit that starts it', () => {
      expect(wifiService).not.toMatch(/^\[Install\]$/m);
      expect(installer).not.toMatch(/systemctl enable[^\n]*gethome-wifi\.service/);
      expect(installer).toMatch(/systemctl enable --now gethome-wifi\.path/);
    });

    /**
     * The data directory is the hub's account's, so a name in it is whatever
     * that account made it — and root following one follows whatever was
     * planted: `touch` and `tee` through a link write where it points, and
     * `chmod` on a directory that has become a link changes the mode of the
     * directory it names. The installer's own writes there go through
     * `as_service_user`; only `chown -R` stays root's, because without -H or
     * -L it changes a link itself and never descends through one.
     */
    it('writes inside the hub’s directories only as the hub’s account', () => {
      // The helper is defined once, near the top, and slicing to its own `\n}\n`
      // keeps this to the definition even though it now sits far from here.
      const helperStart = installer.indexOf('as_service_user() {');
      const helper = installer.slice(helperStart, installer.indexOf('\n}\n', helperStart));
      expect(helper).toContain('setpriv --reuid="$uid" --regid="$gid" --clear-groups --');
      expect(helper).toContain('runuser -u "$SERVICE_USER" --');
      // The write sites: the update capability and all of the Wi-Fi directory.
      // Bounded to that region — not to the hoisted definition above — so a line
      // elsewhere cannot quietly pass or fail this.
      const block = installer.slice(
        installer.indexOf('# What the hub reads to know this machine'),
        installer.indexOf('WIFI_NETWORKS_UNITS=""'),
      );
      for (const line of block.split('\n')) {
        if (!/\$SUDO\b/.test(line) || !/(wifi_dir|DATA_DIR)/.test(line)) continue;
        expect(line.trim(), line).toMatch(/^\$SUDO chown -R "\$SERVICE_USER:\$SERVICE_USER" /);
      }
      expect(block).toMatch(/as_service_user touch "\$\{DATA_DIR\}\/update\/enabled"/);
      expect(block).toMatch(/as_service_user touch "\$wifi_dir\/enabled"/);
      expect(block).toMatch(/as_service_user tee "\$wifi_dir\/unsupported"/);
      expect(block).toMatch(/as_service_user chmod 0750 "\$wifi_dir"/);
    });

    it('runs the script it installs, naming the account it reads and writes the data directory as', () => {
      expect(wifiService).toMatch(/^ExecStart=\$\{helper\} --quiet$/m);
      // The data directory is the hub's, so the script touches it only as the
      // hub's account — and has to be told which account that is, from the
      // unit, the dispatcher and the installer's own first run alike.
      expect(wifiService).toMatch(/^Environment=GETHOME_USER=\$\{SERVICE_USER\}$/m);
      expect(wifi).toMatch(/GETHOME_USER=\$\{SERVICE_USER\} GETHOME_GROUP=\$\{SERVICE_USER\} exec \$\{helper\} --list/);
      expect(wifi).toMatch(/env GETHOME_CONF="\$CONF_DIR" GETHOME_USER="\$SERVICE_USER"/);
      expect(wifi).toContain('"$HUB_DIR/deploy/wifi-networks.sh"');
    });

    it('rewrites the list on every association, and nothing else from the dispatcher', () => {
      const dispatch = wifi.slice(wifi.indexOf('<<DISPATCH'), wifi.lastIndexOf('\nDISPATCH'));
      expect(dispatch).toMatch(/up\|down/);
      expect(dispatch).toMatch(/--list --quiet/);
    });

    it('says why on a machine without NetworkManager instead of installing units for it', () => {
      // `src/core/wifi-networks.ts` reads this word, and an app says "this
      // hub's system manages Wi-Fi itself" rather than "update your hub".
      const before = wifi.slice(0, wifi.indexOf('gethome-wifi.path'));
      expect(before).toMatch(/command -v nmcli[\s\S]*no-networkmanager[\s\S]*return 0/);
      // Installed is not running: a machine with nmcli and the daemon off is
      // one where every change would fail, so it is asked whether it answers.
      expect(before).toMatch(/nmcli -t general status/);
    });
  });

  /**
   * A broker account for each device (`src/core/mqtt-device-accounts.ts`,
   * `deploy/mqtt-accounts.sh`). What the broker does with the files is
   * `test/deploy-mqtt-acl.test.ts`, on a real one; this is the part only the
   * installer can get wrong, and each of these is a way a hub that installed
   * perfectly would have no working broker, or boards that stop working.
   */
  describe('device accounts on the broker', () => {
    const acl = heredoc('MOSQACL');
    const merge = installer.slice(
      installer.indexOf('# ── A device that holds its own account keeps it across this run'),
      installer.indexOf('# ── Add nothing the distribution'),
    );
    const units = installer.slice(
      installer.indexOf('manage_mqtt_device_accounts() {'),
      installer.indexOf('MQTT_ACCOUNTS_UNITS=""'),
    );
    const accountsPath = units.slice(
      units.indexOf('gethome-mqtt-accounts.path >/dev/null <<UNIT'),
      units.indexOf('gethome-mqtt-accounts.service >/dev/null <<UNIT'),
    );
    const accountsService = units.slice(units.indexOf('gethome-mqtt-accounts.service >/dev/null <<UNIT'));
    const script = readFileSync(path.join(repoRoot, 'deploy', 'mqtt-accounts.sh'), 'utf8');

    it('confines every device account with two lines, in words every broker parses', () => {
      // `%u` is the name a client signed in with, so these are every device's
      // own topics and no line is written per device.
      expect(acl).toMatch(/^pattern readwrite gethome\/device\/%u\/#$/m);
      expect(acl).toMatch(/^pattern readwrite gethome\/discovery\/%u\/#$/m);
      // Still only the three verbs: a word an older broker does not know is a
      // fatal parse error, which is a hub with no Zigbee and no MQTT.
      for (const line of acl.split('\n')) {
        if (line === '' || line.startsWith('#')) continue;
        expect(line, line).toMatch(/^(user \S+|(topic|pattern) (read|write|readwrite) \S+)$/);
      }
      expect(acl).not.toMatch(/\bdeny\b/);
    });

    it('ends its ACL on the line the root script writes below', () => {
      // The script keeps everything down to this line and replaces what
      // follows; an ACL without it is one the script refuses to touch, so a
      // marker that moved or changed is device accounts silently off.
      expect(acl.split('\n').at(-1)).toBe('# gethome:device-accounts');
      expect(script).toMatch(/^ACL_MARKER='# gethome:device-accounts'$/m);
    });

    it('puts the devices back after writing the password file afresh, and before the broker restarts', () => {
      // `mosquitto_passwd -c` begins the file again on every update. The
      // devices go back from the hub's list in between, or every board in the
      // home is refused the moment its hub is updated.
      const fresh = installer.indexOf('if write_broker_files; then');
      const back = installer.indexOf('bash "$HUB_DIR/deploy/mqtt-accounts.sh" --no-reload --quiet');
      const restart = installer.indexOf('systemctl restart mosquitto');
      expect(fresh).toBeGreaterThan(0);
      expect(back).toBeGreaterThan(fresh);
      expect(restart).toBeGreaterThan(back);
      // Told which account the data directory belongs to, like every script
      // that reads it; and unable to stop the install.
      expect(merge).toMatch(/GETHOME_CONF="\$CONF_DIR" GETHOME_USER="\$SERVICE_USER"/);
      expect(merge).toMatch(/mqtt-accounts\.sh" --no-reload --quiet >\/dev\/null 2>&1 \|\| true/);
      // The hub's note of what was applied goes first, as the hub's account,
      // so a run that could not happen is asked for again at the hub's start.
      expect(merge).toMatch(/as_service_user rm -f "\$\{DATA_DIR\}\/mqtt-accounts\/result"/);
      expect(merge.indexOf('mqtt-accounts/result')).toBeLessThan(merge.indexOf('--no-reload'));
    });

    it('offers device accounts only where the broker asks for a password and stores one as the hub writes it', () => {
      // The hub writes a device's line itself — `$7$`, PBKDF2-SHA512 — so no
      // password ever crosses to root. Where the broker's own tool wrote
      // anything else, the hub does not know the form, and says it cannot.
      expect(merge).toMatch(/if \[\[ -n "\$MQTT_SECURED" \]\]; then/);
      expect(merge).toContain('substr($2, 1, 3) == "$7$"');
      expect(merge).toMatch(/MQTT_DEVICE_ACCOUNTS=1/);
      expect(units).toMatch(/\[\[ -n "\$MQTT_DEVICE_ACCOUNTS" \]\] \|\| return 0/);
      // And the capability is taken away before that decision, so a hub whose
      // broker has since been left open stops offering what it cannot apply.
      const off = units.indexOf('as_service_user rm -f "$accounts_dir/enabled"');
      expect(off).toBeGreaterThan(0);
      expect(off).toBeLessThan(units.indexOf('[[ -n "$MQTT_DEVICE_ACCOUNTS" ]]'));
    });

    it('hands the broker its files the way the installer does', () => {
      // Two writers, one ownership: the installer tells the script which
      // account the broker is — on its own run and in the unit the path starts
      // — and the script hands every file it rewrites to that account and its
      // primary group, 0600, exactly as `write_broker_files` does. A file the
      // script wrote any other way would have the broker warning again at the
      // very reload that applied it.
      expect(merge).toMatch(/GETHOME_MQTT_USER="\$MQTT_BROKER_USER"/);
      expect(accountsService).toMatch(/^Environment=GETHOME_MQTT_USER=\$\{MQTT_BROKER_USER\}$/m);
      expect(script).toMatch(/^BROKER_USER="\$\{GETHOME_MQTT_USER:-mosquitto\}"$/m);
      expect(script).toMatch(/group="\$\(id -gn "\$BROKER_USER" 2>\/dev\/null\)"/);
      expect(script).toMatch(/chown "\$BROKER_USER:\$group" "\$tmp"/);
      expect(script).toMatch(/chmod 0600 "\$tmp"/);
      expect(script).not.toMatch(/root:\$BROKER_GROUP|chmod 0640/);
    });

    it('watches the file the hub actually writes', () => {
      // `src/core/mqtt-device-accounts.ts` writes `<data>/mqtt-accounts/request`.
      expect(units).toMatch(/local accounts_dir="\$\{DATA_DIR\}\/mqtt-accounts"/);
      expect(accountsPath).toMatch(/^PathModified=\$\{accounts_dir\}\/request$/m);
      expect(accountsPath).toMatch(/^Unit=gethome-mqtt-accounts\.service$/m);
    });

    it('never runs the service at boot, never parks it, and enables the path unit that starts it', () => {
      expect(accountsService).not.toMatch(/^\[Install\]$/m);
      expect(installer).not.toMatch(/systemctl enable[^\n]*gethome-mqtt-accounts\.service/);
      expect(installer).toMatch(/systemctl enable --now gethome-mqtt-accounts\.path/);
      // In [Unit], where systemd reads it: five boards set up in ten seconds
      // would otherwise park the service and the path unit with it, and a
      // device deleted after that would keep its account.
      const unitSection = accountsService.slice(
        accountsService.indexOf('[Unit]'),
        accountsService.indexOf('[Service]'),
      );
      expect(unitSection).toMatch(/^StartLimitIntervalSec=0$/m);
      expect(accountsService).toMatch(/^ExecStart=\$\{helper\} --quiet$/m);
      expect(accountsService).toMatch(/^Environment=GETHOME_USER=\$\{SERVICE_USER\}$/m);
      expect(units).toContain('"$HUB_DIR/deploy/mqtt-accounts.sh"');
    });

    it('writes inside the hub’s directory only as the hub’s account', () => {
      for (const line of units.split('\n')) {
        if (!/\$SUDO\b/.test(line) || !/accounts_dir/.test(line)) continue;
        expect(line.trim(), line).toMatch(/^\$SUDO chown -R "\$SERVICE_USER:\$SERVICE_USER" /);
      }
      expect(units).toMatch(/as_service_user mkdir -p "\$accounts_dir"/);
      expect(units).toMatch(/as_service_user touch "\$accounts_dir\/enabled"/);
      expect(units).toMatch(/as_service_user chmod 0750 "\$accounts_dir"/);
    });

    it('has a root script that never fails its unit and never changes the hub’s files as root', () => {
      // Always 0: a list that could not be applied is not a failed unit.
      // (The one `exit 1` in the file is the inner shell's that writes the
      // answer as the hub's account, indented inside its own quotes.)
      expect(script.trimEnd().split('\n').at(-1)).toBe('exit 0');
      expect(script).not.toMatch(/^exit [1-9]/m);
      expect(script).not.toMatch(/^set -[a-z]*e/m);
      // Everything under the data directory is read and written through
      // `as_hub`; the only chown and chmod are of the temporary file that
      // becomes one of the broker's two.
      for (const line of script.split('\n')) {
        if (line.trim().startsWith('#')) continue;
        if (/\b(chown|chmod)\b/.test(line)) expect(line, line).toContain('"$tmp"');
        if (/(LIST_FILE|REQUEST_FILE|RESULT_FILE)/.test(line) && /\b(cat|head|test|sed)\b/.test(line)) {
          expect(line, line).toMatch(/as_hub|read_hub_file/);
        }
      }
    });

    it('is taken off the machine with the hub', () => {
      const hubctl = readFileSync(path.join(repoRoot, 'deploy', 'gethome-hubctl'), 'utf8');
      expect(hubctl).toContain('gethome-mqtt-accounts.path');
      expect(hubctl).toContain('/usr/local/lib/gethome-mqtt-accounts.sh');
      // And whatever an interrupted install left where it builds the broker's
      // two files, which holds the broker's password hashes.
      expect(hubctl).toContain('rm -rf /etc/mosquitto/.gethome-staging');
      expect(installer).toMatch(/stage="\$\{MQTT_PASSWD_FILE%\/\*\}\/\.gethome-staging"/);
      expect(installer).toMatch(/^MQTT_PASSWD_FILE="\/etc\/mosquitto\/gethome\.passwd"$/m);
    });
  });

  /**
   * The two units behind "stop gethome studio's services before the hub gives
   * anything of its own away" — the update pair's shape again. The hub writes
   * `<data>/studio-services/request`; the path unit starts a root oneshot that
   * stops the running ones and writes which back.
   */
  describe('the units that stop gethome studio’s services', () => {
    const units = installer.slice(
      installer.indexOf('manage_studio_services() {'),
      installer.indexOf('STUDIO_SERVICES_UNITS=""'),
    );
    const servicesPath = unitBody('gethome-studio-services.path');
    const servicesUnit = unitBody('gethome-studio-services.service');
    const script = readFileSync(path.join(repoRoot, 'deploy', 'studio-services.sh'), 'utf8');

    it('watches the file the hub actually writes', () => {
      // `src/core/studio-services.ts` writes `<data>/studio-services/request`.
      expect(units).toMatch(/local services_dir="\$\{DATA_DIR\}\/studio-services"/);
      expect(servicesPath).toMatch(/^PathModified=\$\{services_dir\}\/request$/m);
      expect(servicesPath).toMatch(/^Unit=gethome-studio-services\.service$/m);
    });

    it('never runs the service at boot, never parks it, and enables the path unit that starts it', () => {
      expect(servicesUnit).not.toMatch(/^\[Install\]$/m);
      expect(installer).not.toMatch(/systemctl enable[^\n]*gethome-studio-services\.service/);
      expect(installer).toMatch(/systemctl enable --now gethome-studio-services\.path/);
      // In [Unit], where systemd reads it: a refusal to start parks the path
      // unit too, and a hub that can no longer stop a service gives up a radio.
      const unitSection = servicesUnit.slice(servicesUnit.indexOf('[Unit]'), servicesUnit.indexOf('[Service]'));
      expect(unitSection).toMatch(/^StartLimitIntervalSec=0$/m);
      expect(servicesUnit).toMatch(/^ExecStart=\$\{helper\} --quiet$/m);
      expect(servicesUnit).toMatch(/^Environment=GETHOME_USER=\$\{SERVICE_USER\}$/m);
      expect(units).toContain('"$HUB_DIR/deploy/studio-services.sh"');
    });

    it('times the root script out before the hub stops waiting for it', () => {
      // The hub waits 200 s for an answer, so one can only arrive later across
      // a restart — which the hub collects at start. Longer here and an answer
      // could land on a hub that had already given up, with nothing said.
      const timeout = /^TimeoutStartSec=(\d+)$/m.exec(servicesUnit);
      expect(timeout).not.toBeNull();
      const hub = readFileSync(path.join(repoRoot, 'src', 'core', 'studio-services.ts'), 'utf8');
      const wait = /^const ANSWER_WAIT_MS = ([\d_]+);$/m.exec(hub);
      expect(wait).not.toBeNull();
      expect(Number(timeout![1]) * 1000).toBeLessThan(Number(wait![1]!.replace(/_/g, '')));
      // And the script bounds its own wait for the stops below the unit's
      // timeout, so its answer is written before systemd would kill it.
      const stopWait = /^STOP_WAIT="\$\{GETHOME_STUDIO_STOP_WAIT:-(\d+)\}"$/m.exec(script);
      expect(stopWait).not.toBeNull();
      expect(Number(stopWait![1])).toBeLessThan(Number(timeout![1]));
    });

    it('writes inside the hub’s directory only as the hub’s account, and the capability last', () => {
      for (const line of units.split('\n')) {
        if (!/\$SUDO\b/.test(line) || !/services_dir/.test(line)) continue;
        expect(line.trim(), line).toMatch(/^\$SUDO chown -R "\$SERVICE_USER:\$SERVICE_USER" /);
      }
      expect(units).toMatch(/as_service_user mkdir -p "\$services_dir"/);
      expect(units).toMatch(/as_service_user chmod 0750 "\$services_dir"/);
      // Taken away first and written back only once the units are, so a hub
      // whose script could not be installed never says it can stop anything.
      const off = units.indexOf('as_service_user rm -f "$services_dir/enabled"');
      const install = units.indexOf('"$HUB_DIR/deploy/studio-services.sh"');
      const on = units.indexOf('as_service_user touch "$services_dir/enabled"');
      expect(off).toBeGreaterThan(0);
      expect(install).toBeGreaterThan(off);
      expect(on).toBeGreaterThan(units.indexOf('gethome-studio-services.service >/dev/null <<UNIT'));
    });

    it('has a root script that never fails its unit, and touches the hub’s files only as the hub', () => {
      expect(script.trimEnd().split('\n').at(-1)).toBe('exit 0');
      expect(script).not.toMatch(/^exit [1-9]/m);
      expect(script).not.toMatch(/^set -[a-z]*e/m);
      for (const line of script.split('\n')) {
        if (line.trim().startsWith('#')) continue;
        expect(line, line).not.toMatch(/\b(chown|chmod|chgrp)\b/);
        if (/(REQUEST|RESULT_FILE)/.test(line) && /\b(cat|test|mkdir)\b/.test(line)) {
          expect(line, line).toMatch(/as_hub/);
        }
      }
      // What it stops is asked of systemd and checked twice — the name's shape
      // and the slice — and nothing in the request reaches systemctl.
      expect(script).toContain('[[ "$1" =~ ^ds-[a-z0-9][a-z0-9-]{0,62}$ ]]');
      expect(script).toMatch(/^SLICE="ds\.slice"$/m);
      expect(script).toMatch(/systemctl disable --now --no-block "\$1" >\/dev\/null 2>&1 \\\n\s*\|\| systemctl stop --no-block "\$1"/);
    });

    it('checks a name exactly as the hub does', () => {
      // Two copies of one pattern, in two languages: the hub reads back only
      // what the script would have stopped.
      const hub = readFileSync(path.join(repoRoot, 'src', 'core', 'studio-services.ts'), 'utf8');
      expect(hub).toContain('export const STUDIO_UNIT = /^ds-[a-z0-9][a-z0-9-]{0,62}$/;');
      expect(script).toContain('^ds-[a-z0-9][a-z0-9-]{0,62}$');
    });

    it('is taken off the machine with the hub', () => {
      const hubctl = readFileSync(path.join(repoRoot, 'deploy', 'gethome-hubctl'), 'utf8');
      expect(hubctl).toContain('gethome-studio-services.path');
      expect(hubctl).toContain('/usr/local/lib/gethome-studio-services.sh');
    });
  });

  /**
   * The pairing code lives in `<data>/pairing-code`, a name in the hub account's
   * own directory, and the installer prints it into output that lands in the
   * hub-readable update log. Read by root through that path, a link the account
   * planted there would be a read of any root-only file; read as the account, it
   * is not. The same `as_service_user` the directory writes above go through.
   */
  it('reads the pairing code as the hub’s account, not root through a path', () => {
    expect(installer).toMatch(/as_service_user cat "\$DATA_DIR\/pairing-code"/);
    expect(installer).not.toMatch(/\$SUDO cat "\$DATA_DIR\/pairing-code"/);
  });

  /**
   * @@ROLLBACK@@ is what tells "the new build wouldn't start and the hub put
   * itself back" from "the hub is down". Both end in `fail()`, and after either
   * the `current` symlink points where it started, so nothing else can.
   */
  it('announces a rollback as its own marker', () => {
    const rollback = installer.indexOf("printf '@@ROLLBACK:%s@@");
    expect(rollback, '@@ROLLBACK@@ must be printed').toBeGreaterThan(0);
    const rollbackSection = installer.slice(rollback, rollback + 400);
    expect(rollbackSection, 'it belongs with the flip back, not with the failure text')
      .toContain('Rolling back to the build that was running before');
    expect(installer, 'and the header list is the contract').toContain('@@ROLLBACK:<build>@@');
  });

  it('keeps the installer step ids Studio mirrors', () => {
    // Renaming one of these silently breaks the app's install checklist —
    // `FirstBootMonitor.installSteps` and `PiInstallView.steps()` hard-code them.
    for (const step of ['system', 'runtime', 'download', 'zigbee', 'start', 'autostart', 'health']) {
      expect(installer, `@@STEP:${step}@@ is a cross-repo contract`)
        .toMatch(new RegExp(`\\bstep ${step}\\b`));
    }
  });

  /**
   * **The caps above were not in force on a single Raspberry Pi.**
   *
   * Raspberry Pi OS ships `cgroup_disable=memory` in `cmdline.txt`, so the
   * kernel has no memory controller to enforce them with. Observed on a
   * Zero 2 W: the units carried the right numbers, `systemctl show` read them
   * straight back, and `MemoryCurrent` was `[not set]` with no `memory.*` file
   * anywhere in the unit's cgroup.
   *
   * The fix edits the file that decides whether the board boots at all, so it
   * is worth more than a text match: this runs the installer's own function
   * against a `cmdline.txt` the test owns, exactly the way
   * `GETHOME_ZIGBEE_SCAN_DIR` lets the Zigbee tests stage a coordinator.
   */
  /**
   * **`Storage=auto` is not persistence, and the difference is invisible.**
   * Found on a Zero 2 W whose `/var/log/journal` existed and was empty:
   * journald had never adopted it, so `journalctl --list-boots` answered with
   * the current boot and nothing else, and every outage the owner was trying
   * to explain had been thrown away by the reboot that ended it.
   */
  it('makes the system log survive a reboot, within a bound the card can take', () => {
    const journald = heredoc('JOURNALD');
    // Stated, never inferred from a directory that may or may not be there.
    expect(journald).toContain('Storage=persistent');
    // And bounded: journald's own default is 10% of the filesystem, which on
    // the cards these run on is gigabytes of writes nobody asked for.
    expect(journald).toMatch(/^SystemMaxUse=\d+M$/m);
    expect(journald).toMatch(/^RuntimeMaxUse=\d+M$/m);
    const cap = Number(/^SystemMaxUse=(\d+)M$/m.exec(journald)![1]);
    expect(cap).toBeGreaterThanOrEqual(16);
    expect(cap).toBeLessThanOrEqual(256);
    // The directory and the flush are what actually move it off /run — the
    // drop-in alone leaves the logs exactly where they were.
    expect(installer).toContain('mkdir -p /var/log/journal');
    expect(installer).toContain('journalctl --flush');
  });

  /**
   * The hub's traffic tap writes nothing to disk, and Zigbee2MQTT's log wrote
   * all of it: at `info`, its default, every message it publishes goes into its
   * log file, topic and payload, and through the console into the journal the
   * installer keeps across reboots (the test above). Holding the MQTT namespace
   * at `warning` stops it and leaves the rest of the log alone.
   *
   * **The quoting is most of what this pins.** systemd removes double quotes
   * wherever they stand in an `Environment=` line — checked against v255's own
   * `extract_first_word` — so the JSON survives only inside quotes around the
   * whole assignment. Without them Zigbee2MQTT is handed `{z2m:mqtt:warning}`,
   * rejects its own settings and does not start: Zigbee gone on every hub the
   * next update reaches.
   */
  it('keeps what Zigbee2MQTT publishes out of its log and the journal', () => {
    const z2mUnit = unitBody('gethome-zigbee2mqtt.service');
    const line = /^Environment='ZIGBEE2MQTT_CONFIG_ADVANCED_LOG_NAMESPACED_LEVELS=(.*)'$/m.exec(z2mUnit);
    expect(line, 'the whole assignment has to be single-quoted, or systemd strips the JSON\'s quotes')
      .not.toBeNull();
    // Only the MQTT namespace. Everything else Zigbee2MQTT says at `info` — a
    // device joining, an interview, an update — is what a person reads when
    // pairing goes wrong, and none of it is the traffic.
    expect(JSON.parse(line![1]!)).toEqual({ 'z2m:mqtt': 'warning' });
  });

  it('turns the memory cgroup back on without breaking the boot', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gethome-cmdline-'));
    dirs.push(dir);
    const controllers = path.join(dir, 'controllers');
    const cmdline = path.join(dir, 'cmdline.txt');

    /** Run `enable_memory_cgroup` out of install.sh against those two files. */
    const rewrite = (): string => {
      execFileSync(
        'bash',
        [
          '-c',
          `set -euo pipefail
           SUDO=""
           warn() { :; }
           eval "$(sed -n '/^memory_cgroup_live() {/,/^}/p' "$1")"
           eval "$(sed -n '/^enable_memory_cgroup() {/,/^}/p' "$1")"
           enable_memory_cgroup`,
          'bash',
          path.join(repoRoot, 'deploy', 'install.sh'),
        ],
        { env: { ...process.env, GETHOME_CGROUP_CONTROLLERS: controllers, GETHOME_CMDLINE: cmdline } },
      );
      return readFileSync(cmdline, 'utf8');
    };

    // Verbatim from the Zero 2 W this was found on, double space included.
    const original =
      'coherent_pool=1M 8250.nr_uarts=0 cgroup_disable=memory snd_bcm2835.enable_hdmi=1  ' +
      'console=ttyS0,115200 root=PARTUUID=7d25da7f-02 rootfstype=ext4 fsck.repair=yes rootwait quiet splash';

    writeFileSync(controllers, 'cpuset cpu io pids\n'); // no `memory` — the Pi's default
    writeFileSync(cmdline, `${original}\n`);

    const rewritten = rewrite();
    // **One line.** The firmware reads the first and ignores the rest, so a
    // stray newline silently drops every parameter after it.
    expect(rewritten.trimEnd()).not.toContain('\n');
    expect(rewritten).not.toContain('cgroup_disable=memory');
    expect(rewritten).toContain('cgroup_enable=memory');
    expect(rewritten).toContain('cgroup_memory=1');
    // Nothing else may be lost — this file is the difference between a Pi that
    // boots and one that has to be fixed in another machine.
    for (const kept of original.split(/\s+/).filter((p) => p && p !== 'cgroup_disable=memory')) {
      expect(rewritten, `${kept} was dropped from the kernel command line`).toContain(kept);
    }

    // Re-running the installer is the ordinary case: `gethome-hubctl update`
    // is this script again.
    expect(rewrite()).toBe(rewritten);

    // A command line with no `root=` is not one we understand, and a wrong
    // guess there is a Pi that doesn't come back. Leave it exactly as it was.
    const unfamiliar = 'quiet splash cgroup_disable=memory\n';
    writeFileSync(cmdline, unfamiliar);
    expect(rewrite()).toBe(unfamiliar);

    // Debian, Ubuntu, and a Pi that has already been through this: the
    // controller is live, so there is nothing to do and nothing to say.
    writeFileSync(controllers, 'cpuset cpu io memory pids\n');
    writeFileSync(cmdline, `${original}\n`);
    expect(rewrite()).toBe(`${original}\n`);
  });

  /**
   * **The hub must not be paged out, and everything else still may be.**
   *
   * Measured on a Zero 2 W up 38 hours: hubd resident 35 MB with 55 MB of
   * itself in zram, Zigbee2MQTT resident 24 MB with 83 MB in zram, 25 MB of
   * the pair written back onto the SD card by Raspberry Pi OS's own
   * `rpi-zram-writeback` — while 110 MB of RAM sat free and the board was
   * idle. Nothing needed that memory; the kernel took it because the hub is
   * the thing on this machine that goes hours without being asked anything.
   *
   * What it costs is the fault this exists to remove: the board is up, the
   * automations keep firing off a hot working set of their own, and the app
   * and SSH go quiet together for as long as it takes to fault a hundred
   * megabytes back through zstd and, for the written-back part, off a card
   * 4 KB at a time. The app gives `GET /hub` four seconds.
   */
  it('keeps the hub out of swap and leaves the swap to everything else', () => {
    const hubUnit = unitBody('gethome-hubd.service');
    expect(hubUnit, 'a hub that has to be paged in before it answers reads as unreachable')
      .toMatch(/^MemorySwapMax=0$/m);

    // And only the hub. Zigbee2MQTT is the optional process — the one the hard
    // MemoryMax and the +500 OOM score already nominate — so pinning it too
    // would spend the headroom that makes a 512 MB board hold two radios.
    const z2mUnit = unitBody('gethome-zigbee2mqtt.service');
    expect(z2mUnit).not.toMatch(/^MemorySwapMax=/m);

    // The tuning stays as it was: zram is still what the rest of the board
    // spends, which is the only reason pinning the hub is affordable.
    const sysctl = heredoc('SYSCTL');
    expect(sysctl).toMatch(/^vm\.swappiness=\d+$/m);
  });

  /**
   * `MemoryMax` was the whole of "Zigbee2MQTT should die before the hub does",
   * and it needs a cgroup controller the Pi disables. `oom_score_adj` needs
   * nothing, works from the first start, and says the same thing to the only
   * component that actually makes the choice.
   */
  it('lets the kernel pick Zigbee2MQTT first when the board runs out of memory', () => {
    const adjust = (unit: string): number => {
      const found = unit.match(/^OOMScoreAdjust=(-?\d+)$/m);
      expect(found, 'OOMScoreAdjust is what works without the memory cgroup').not.toBeNull();
      return Number(found![1]);
    };
    const hub = adjust(unitBody('gethome-hubd.service'));
    const z2m = adjust(unitBody('gethome-zigbee2mqtt.service'));
    expect(hub, 'the optional process is the one that should be picked').toBeLessThan(z2m);
    // Not -1000: that exempts the hub from the OOM killer outright, so a hub
    // that is itself leaking takes the machine down instead of being restarted
    // into a working one.
    expect(hub).toBeGreaterThan(-1000);
  });

  /**
   * Raspberry Pi OS Trixie ships its own zram (`systemd-zram-setup@zram0`),
   * and this installer added a second one beside it — two 415 MB devices and
   * an 830 MB `SwapTotal` on a board with 415 MB of RAM, where the compressed
   * pages live in the very memory they are saving.
   *
   * The cause is the guard, not the intent: our unit is deliberately early
   * (`Before=swap.target`), so at the moment it asks "is a zram swap running?"
   * the system's own is configured but not yet on. The question has to be one
   * that can be answered at any point in the boot.
   */
  it('stands down from zram when the distribution already provides it', () => {
    expect(installer).toMatch(/^zram_provided_by_the_system\(\) \{/m);
    expect(installer, 'the installer has to consult it, not just define it')
      .toContain('zram_provided_by_the_system; then');

    const zram = heredoc('ZRAM');
    const configured = zram.indexOf('zram-generator.conf');
    const created = zram.indexOf('hot_add');
    expect(configured, 'the boot-time script must ask the same question').toBeGreaterThan(-1);
    expect(created, 'and ask it before it creates a device').toBeGreaterThan(configured);
    // The running-device check may stay as a second line of defence, but it
    // cannot be the first: being early is exactly what defeated it.
    expect(zram.slice(0, configured)).not.toContain('swapon --show');
  });

  /**
   * **A backtick in an unquoted heredoc is a command, not punctuation.**
   *
   * `<<'DELIM'` is literal; `<<DELIM` expands variables *and* runs command
   * substitution — which is what the unit heredocs need for `${CONF_DIR}`. A
   * markdown habit in a comment inside one of them put three lines of
   * "MemoryMax: command not found" into a real install log, in front of the
   * user, and silently emptied those words out of the file that was written.
   * Nothing failed: bash substitutes the empty output of a failed command and
   * carries on, so `set -e` and the ERR trap never saw it.
   */
  it('never puts a backtick in a heredoc bash will expand', () => {
    const opens = [...installer.matchAll(/<<(')?([A-Z][A-Z0-9_]*)\1?\n/g)];
    let checked = 0;
    for (const open of opens) {
      if (open[1] === "'") continue; // quoted: the body is literal
      const delimiter = open[2]!;
      const start = open.index! + open[0].length;
      const end = installer.indexOf(`\n${delimiter}\n`, start);
      expect(end, `heredoc ${delimiter} is never closed`).toBeGreaterThan(-1);
      checked += 1;
      // An escaped backtick is fine — hub.env carries one deliberately.
      expect(
        installer.slice(start, end).replace(/\\`/g, ''),
        `a backtick in the unquoted heredoc ${delimiter} runs as a command`,
      ).not.toContain('`');
    }
    expect(checked, 'found no unquoted heredocs at all — this scan is broken')
      .toBeGreaterThan(0);
  });

  /**
   * A desktop image is the largest single thing in the way on a 512 MB board —
   * measured at ~75 MB on a Zero 2 W with nothing plugged into its HDMI, which
   * is more than the hub's whole Matter adapter on the one board that has to
   * choose between radios. Switching somebody's desktop off is not the
   * installer's business; saying what it costs is.
   */
  it('says what a desktop image costs on a small board', () => {
    const small = installer.slice(installer.indexOf('# ── Memory headroom'));
    expect(small).toContain('graphical.target');
    expect(small, 'name the fix, don\'t just name the problem')
      .toContain('set-default multi-user.target');
  });

  /**
   * avahi must not hand out an address the hub cannot be reached at.
   *
   * Two rules, one reason: `docker0`'s 172.17.0.1 is an interface nothing
   * answers on, and an AAAA record is an address *family* nothing answers on,
   * because the API binds `0.0.0.0`. A client takes whichever answer arrives
   * first, so either one is a hub that cannot be found while it is sitting
   * there working.
   *
   * Asserted against the installer's text rather than by running `avahi_set`.
   * That function's body is an awk program whose own `}` lines would end any
   * `/^ *avahi_set() {/,/^ *}/` extraction several lines early, so a
   * behavioural test here would be a test of the wrong half of a function —
   * and the thing worth pinning is that the rule is *issued* at all.
   */
  it('tells avahi to publish no address the hub does not answer on', () => {
    const avahi = installer.slice(installer.indexOf('AVAHI_CONF=/etc/avahi/avahi-daemon.conf'));
    expect(avahi).toContain('avahi_set server deny-interfaces docker0');
    expect(avahi, 'the hub is IPv4-only; AAAA over IPv4 is the answer clients take first')
      .toContain('avahi_set publish publish-aaaa-on-ipv4 no');
  });
});

/**
 * CI's shellcheck step names its scripts one by one, and a list like that
 * forgets: `wifi-credentials.sh` shipped root-run on every hub without ever
 * being checked. So every script in `deploy/` must be on it — a shebang is
 * what makes a file a script here, since `gethome-hubctl` has no extension.
 */
/**
 * The profile copy and the networks list each arrived with a dispatcher
 * numbered 53, on two branches at once. NetworkManager runs dispatchers in name
 * order, so a shared number still works — and is one more thing the next one
 * collides with, so each has a number of its own.
 */
describe('NetworkManager dispatchers', () => {
  it('each have a number of their own', () => {
    const installer = readFileSync(path.join(repoRoot, 'deploy', 'install.sh'), 'utf8');
    const numbers = [...installer.matchAll(/dispatcher\.d\/(\d+)-gethome-[a-z-]+\}/g)].map((match) => match[1]);
    expect(numbers).toEqual(expect.arrayContaining(['50', '52', '53', '54']));
    expect(new Set(numbers).size).toBe(numbers.length);
  });
});

describe('CI', () => {
  it('shellchecks every script in deploy/', () => {
    const ci = readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
    const step = ci.split('\n').find((line) => line.includes('run: shellcheck'));
    expect(step, 'no shellcheck step in ci.yml').toBeDefined();
    const deployDir = path.join(repoRoot, 'deploy');
    const scripts = readdirSync(deployDir)
      .filter((name) => readFileSync(path.join(deployDir, name), 'utf8').startsWith('#!'))
      .sort();
    expect(scripts).toContain('wifi-profile.sh');
    for (const script of scripts) expect(step, `deploy/${script} is not shellchecked`).toContain(`deploy/${script}`);
  });
});
