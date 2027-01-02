import { timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

/**
 * How `gethome-hubctl owner-code` proves it is on the hub's own machine.
 *
 * An owner whose only device is lost had no way back in: a code that brings an
 * owner in needs an owner to make it, `gethome-hubctl claim` stops at a hub
 * that is claimed, and what was left was `uninstall`, which takes the home with
 * it. Whoever holds root on this machine can already read and change the
 * database under the hub, so the way back is theirs to ask for — and this is
 * the asking, which is the pairing code's argument turned round: reading that
 * file is the access it stands for, and here writing one is.
 *
 * `gethome-hubctl` writes 32 random bytes into `<data>/owner-proof` as the
 * hub's account and sends the same bytes with its request. The directory is
 * that account's and 0750, so only root and the account itself can put them
 * there, and the account owns the database besides. The hub makes the code
 * itself rather than having the script write to the database: a second process
 * on a 512 MB board is memory it does not have, and one that writes behind the
 * running hub is a change nobody in the home is told of.
 */
export const OWNER_PROOF_FILE = 'owner-proof';

/** Long enough for `curl` on a busy board; the script removes the file itself. */
export const OWNER_PROOF_MAX_AGE_MS = 60_000;

/** 32 bytes, as lowercase hex. */
const PROOF = /^[0-9a-f]{64}$/;

/**
 * Whether a request came from this machine — the address the socket reports,
 * which Fastify hands over as it is because this server trusts no proxy header.
 *
 * It is the outer of two checks, not the one that decides: something else on
 * this machine may pass on requests from outside, and then every one of them
 * says loopback. What that something cannot do is write the file.
 */
export function isFromThisMachine(address: string): boolean {
  const plain = address.toLowerCase().replace(/^::ffff:/, '');
  return plain === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(plain);
}

/**
 * Whether `presented` is the proof on the disk, and if so, the end of it: a
 * proof that has worked is deleted before anything is done with it, so it
 * cannot be sent a second time.
 *
 * One that is wrong leaves the file: it is a minute's worth of 256 bits, and
 * deleting it would let anything that can reach loopback get in the way of the
 * person at the keyboard. Never through a link, and never anything but a file.
 */
export function takeOwnerProof(dataDir: string, presented: unknown, now = Date.now()): boolean {
  if (typeof presented !== 'string' || !PROOF.test(presented)) return false;
  const file = path.join(dataDir, OWNER_PROOF_FILE);
  let stored: string;
  try {
    const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const about = fstatSync(descriptor);
      // Both ways, because a board with no clock of its own can be set back
      // between the write and the read as easily as forward.
      if (!about.isFile() || about.size > 256) return false;
      if (Math.abs(now - about.mtimeMs) > OWNER_PROOF_MAX_AGE_MS) return false;
      stored = readFileSync(descriptor, 'utf8').trim();
    } finally {
      closeSync(descriptor);
    }
  } catch {
    return false;
  }
  if (!PROOF.test(stored)) return false;
  if (!timingSafeEqual(Buffer.from(stored, 'hex'), Buffer.from(presented, 'hex'))) return false;
  try {
    rmSync(file);
  } catch {
    // A proof that cannot be ended is one that could be used again.
    return false;
  }
  return true;
}
