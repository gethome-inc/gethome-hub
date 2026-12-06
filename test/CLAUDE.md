# `test/` — traps in the suites themselves

Loaded when Claude works with files under `test/`. The root `CLAUDE.md` keeps
the testing rules that bind `src/` and `deploy/` as well: the shell-portability
trap, the four suites any access change owes, and what `npm run typecheck`
covers.

- **A mock's history is per test, and a `beforeAll` that exercises one is the
  trap.** Vitest clears every mock before each test (`clearMocks`, its default
  since 5.0), so `mock.calls` in a test body is that test's calls and nothing
  else — write counts relative to the test, never as the suite's running total.
  The half that is not merely a rewrite is the one place a suite asserts on what
  a *hook* did: the clear runs before the first test, so
  `expect(m).not.toHaveBeenCalled()` about a `beforeAll` is an assertion that
  cannot fail — the same shape as the shell trap in the root `CLAUDE.md`, where
  the test looked green because it had stopped reaching anything. Take the count
  in the hook and assert on that (`test/integration/zigbee-adapter.test.ts` is
  the worked example, and it is the only suite here with a mock outside an
  `it`). The running-total form hides the other direction too: a wait for "at
  least two calls" that the previous test had already satisfied returned at
  once, so the race it existed to close was never actually held open.
- **And a wait gates nothing when something else can satisfy it.** The same
  shape again, one suite over, and this one only ever bit in CI:
  `test/integration/mqtt-roundtrip.test.ts` waited for
  `registry.listDevices().length >= 10` and then asserted that the MQTT
  convention device was among them. Two adapters fill that list and
  `registry.start()` starts them in turn, so the Zigbee fixtures — sixteen of
  them, six past the ten asked for — met the gate on their own while the
  convention device behind the second adapter was still arriving. It passed for
  months because adopting sixteen devices takes long enough that the other
  adapter usually got there, and then failed on a loaded runner reading exactly
  the sixteen Zigbee devices and no `Pool pump`. **Wait for the thing the
  assertion is about**, not for a number that anything in the process can reach:
  every other test in that file already did, waiting on a device *by name* or on
  the state it was about to check. Where the count is the point, derive it from
  the fixture rather than writing it out, or adding a fixture quietly shrinks
  the wait; and give `waitFor` a label, since "timed out waiting for condition"
  names neither the suite's problem nor yours.
- **A fake keeps to the tools the script itself runs.** The deploy suites run
  real scripts on a PATH of their own fakes plus a few host tools linked in by
  name, so no run can reach the machine's own `modprobe`, `systemctl` or
  `nmcli` — which assumes whatever `command -v` names works on its own. It may
  not: some sandboxes put an `rm` first on the PATH that checks each call and
  hands it on to the next `rm` it finds, and on a PATH that holds only that
  wrapper there is no next one, so every call fails.
  `test/deploy-wifi.test.ts`'s fake `modprobe -r` took the radio away with
  exactly that `rm`, so in such a sandbox the radio never went away, the
  watchdog read it as back at once, and five reload tests failed there while
  CI passed them — set aside as "failing on `main` too", which was true and
  explained nothing. It is the root `CLAUDE.md`'s portability trap one layer
  over: the userland under the *fake* this time rather than under the script,
  and green CI again saying only that CI's machine was not that one. What
  makes it a rule is the difference between the two kinds of tool: a broken
  one the script runs shows in the script's own results, while one only a fake
  runs quietly stops the fake being the machine it stands in for. So that fake
  moves the radio aside and back with `mv`, which the script needs anyway,
  instead of deleting it with `rm` and rebuilding it with `mkdir` and `ln`; and
  **a fake writes what it could not do into what the test asserts on**, so the
  diff names the cause rather than a call that went missing further down.
