import { and, eq, gt, isNull } from 'drizzle-orm';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/client.js';
import { invites, members, tokens } from '../db/schema.js';
import { generateNumericCode, generateToken, sha256Hex } from './crypto.js';
import type { AccessService } from './access.js';
import { proofTokenId } from './hub-proof.js';
import { lastUsedDue } from './last-used.js';
import type { Logger } from '../logging.js';

/**
 * The legacy two-word vocabulary, kept because `members.role` is kept.
 *
 * What a member may actually do comes from `AccessService` and the role row
 * `roleId` points at — a home can have as many roles as it likes. This says
 * only "is this the owner", which is still a real question: the owner cannot
 * be removed, cannot have its role changed, and is answered `true` by every
 * permission check without a table being read.
 */
export type MemberRole = 'owner' | 'member';

export interface Member {
  id: string;
  name: string;
  role: MemberRole;
  /** The role row this member holds; null on a row an older build wrote. */
  roleId: string | null;
}

export interface ClaimResult {
  token: string;
  member: Member;
  /**
   * True when the code signed an **existing** member in on another device
   * rather than creating one — the sign-in half of `createSignInCode`.
   *
   * The caller needs it for two things it cannot work out from the member
   * alone: which sentence goes in the activity log, and whether the name the
   * client sent was used or ignored.
   */
  signedIn: boolean;
}

function toMember(row: { id: string; name: string; role: string; roleId: string | null }): Member {
  return {
    id: row.id,
    name: row.name,
    role: row.role === 'owner' ? 'owner' : 'member',
    roleId: row.roleId,
  };
}

const INVITE_TTL_MS = 15 * 60 * 1000;
const CLAIM_REPLAY_TTL_MS = 5 * 60 * 1000;

/**
 * Pairing-code claim flow:
 *
 * - While the hub has no owner, boot makes sure an 8-digit pairing code exists,
 *   logs it, and keeps it in <dataDir>/pairing-code so installers (the Studio
 *   app, `gethome-hubctl`) can surface it.
 * - The first successful `claim` with that code creates the `owner` member
 *   and invalidates the code.
 * - Owners mint short-lived invite codes; claiming one creates a `member`.
 * - A **sign-in code** is the same code with a member named on it, and it
 *   creates nobody: claiming one issues another token for that member. A
 *   person is a member row and a device is a token row, so somebody's second
 *   phone — or the same phone after the app was deleted and installed again —
 *   has to arrive as another token, not another person. It used to arrive as
 *   another person, which left their AI conversations, their line in the
 *   activity log and their own favorites behind on a member nobody could ever
 *   sign in as again.
 * - Tokens are opaque 32-byte values returned in plaintext exactly once;
 *   only their sha256 is stored.
 *
 * **The code survives restarts on purpose.** It used to be re-minted on every
 * boot, which meant any code that had been read — the `@@PAIRING@@` marker from
 * the install, or a value Studio fetched over SSH a minute ago — was a
 * different number by the time somebody pressed Claim. On a small board where
 * the hub restarts (an update, an OOM kill, a power cut) that turned a finished
 * install into `invalid_code` with nothing the user could do about it. Rotation
 * bought nothing either: the code only ever proves physical access to the
 * machine, and reading the file *is* that access. So the file is now the source
 * of truth, and it is deleted the moment the hub is claimed.
 */
export class PairingService {
  private bootCode: string | null = null;

  /**
   * Claims write to the database and invalidate the code. Serialising them
   * stops two overlapping requests both becoming owner while the first insert
   * is still in flight.
   */
  private claimQueue: Promise<unknown> = Promise.resolve();

  /**
   * A claim that succeeded on the hub but whose response never arrived — a
   * timeout on a busy Pi, a Wi-Fi blip — used to look identical to a wrong
   * code, because the retry found the code already spent. A client that sends
   * the same opaque `claimId` twice gets the same answer twice instead.
   */
  private readonly recentClaims = new Map<string, { result: ClaimResult; expiresAt: number }>();

  /** Called when the hub gains its owner, so mDNS can re-publish `claimed`. */
  onClaimed?: () => void;

  constructor(
    private readonly db: Db,
    private readonly dataDir: string,
    private readonly log: Logger,
    /**
     * Who may do what. Claiming has to write `role_id`, not only the legacy
     * word, and the new member has to be in the in-memory map before their
     * first request — which arrives immediately, since the token is handed
     * back by this very call.
     */
    private readonly access: AccessService,
  ) {}

  async boot(): Promise<void> {
    const owner = await this.db.query.members.findFirst({ where: eq(members.role, 'owner') });
    if (owner) {
      this.clearBootCode();
      return;
    }
    this.bootCode = this.readStoredCode() ?? this.mintAndStoreCode();
    this.log.info(
      `Hub is unclaimed. Pairing code: ${this.bootCode} — enter it in the GetHome app to become the owner.`,
    );
  }

  get claimed(): boolean {
    return this.bootCode === null;
  }

  async claim(
    code: string,
    memberName: string,
    deviceName?: string,
    claimId?: string,
  ): Promise<ClaimResult | null> {
    const work = this.claimQueue.then(
      () => this.claimSerialized(code, memberName, deviceName, claimId),
      () => this.claimSerialized(code, memberName, deviceName, claimId),
    );
    // The queue must not reject, or every later claim inherits the failure.
    this.claimQueue = work.catch(() => undefined);
    return work;
  }

  private async claimSerialized(
    code: string,
    memberName: string,
    deviceName?: string,
    claimId?: string,
  ): Promise<ClaimResult | null> {
    this.dropExpiredClaims();
    if (claimId) {
      const previous = this.recentClaims.get(claimId);
      if (previous) return previous.result;
    }

    const normalized = code.replace(/\D/g, '');

    if (this.bootCode !== null) {
      if (normalized !== this.bootCode) return null;
      const ownerRoleId = this.access.builtinRoleId('owner') ?? null;
      const [owner] = await this.db
        .insert(members)
        .values({ name: memberName, role: 'owner', roleId: ownerRoleId })
        .returning();
      if (!owner) return null;
      this.access.noteMember(owner.id, ownerRoleId);
      this.clearBootCode();
      this.log.info(`Hub claimed by owner "${memberName}".`);
      this.onClaimed?.();
      return this.rememberClaim(
        claimId,
        await this.issueToken(owner.id, owner.name, 'owner', ownerRoleId, deviceName),
      );
    }

    // Claimed hub: the code must match a live, unused invite.
    const codeHash = sha256Hex(normalized);
    const invite = await this.db.query.invites.findFirst({
      where: and(eq(invites.codeHash, codeHash), isNull(invites.usedBy), gt(invites.expiresAt, new Date())),
    });
    if (!invite) return null;

    // A **sign-in code**: the invite names somebody who is already in the
    // home, so this issues them another token and inserts nothing. The name
    // the client sent is deliberately dropped — the code says who this is, and
    // a field somebody filled in on a reconnect screen must not rename them
    // for the whole house. `PATCH /members/me` is where a rename lives.
    if (invite.memberId) {
      const existing = await this.db.query.members.findFirst({
        where: eq(members.id, invite.memberId),
      });
      // Their row went while the code was in somebody's hand. Codes minted for
      // a member are deleted with them, so this is the race rather than the
      // ordinary case — and a code that resolves to nobody is not a code.
      if (!existing) return null;
      await this.db.update(invites).set({ usedBy: existing.id }).where(eq(invites.id, invite.id));
      const role = existing.role === 'owner' ? 'owner' : 'member';
      this.log.info(`Member "${existing.name}" signed in on another device.`);
      return this.rememberClaim(
        claimId,
        await this.issueToken(existing.id, existing.name, role, existing.roleId, deviceName, true),
      );
    }
    // The invite names the role. A code minted before roles existed carries
    // only the legacy word, and `member` is what that has always meant.
    const roleRecord =
      (invite.roleId ? this.access.role(invite.roleId) : undefined) ??
      this.access.roleByKeyName(invite.role === 'owner' ? 'owner' : 'member');
    const roleId = roleRecord?.id ?? null;
    const role = roleRecord?.key === 'owner' ? 'owner' : 'member';
    const [member] = await this.db
      .insert(members)
      .values({ name: memberName, role, roleId })
      .returning();
    if (!member) return null;
    this.access.noteMember(member.id, roleId);
    await this.db.update(invites).set({ usedBy: member.id }).where(eq(invites.id, invite.id));
    this.log.info(`Member "${memberName}" joined via invite as ${roleRecord?.name ?? role}.`);
    return this.rememberClaim(
      claimId,
      await this.issueToken(member.id, member.name, role, roleId, deviceName),
    );
  }

  /**
   * Mint an invite code, for a role.
   *
   * `invites.role` has carried a role since the first migration and the claim
   * path has honoured it just as long — the route simply never passed one, so
   * every invite was a `member` invite. `roleId` is the real answer now and
   * the word beside it is the rollback mirror, exactly as on `members`.
   *
   * `createdBy` is null for a code asked for on the hub's own machine, where
   * there is no member to name (`core/owner-proof.ts`).
   */
  async createInvite(
    createdBy: string | null,
    roleId?: string,
  ): Promise<{ code: string; expiresAt: Date; roleId: string | null }> {
    const code = generateNumericCode();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    const role = roleId ? this.access.role(roleId) : undefined;
    const resolved = role?.id ?? this.access.builtinRoleId('member') ?? null;
    await this.db.insert(invites).values({
      codeHash: sha256Hex(code),
      role: role?.key === 'owner' ? 'owner' : 'member',
      roleId: resolved,
      createdBy,
      expiresAt,
    });
    return { code, expiresAt, roleId: resolved };
  }

  /**
   * Mint a **sign-in code** for somebody already in the home.
   *
   * The same eight digits, the same fifteen minutes, the same single use, the
   * same `/pair` route — the only difference is that claiming it issues a
   * token for the member named here instead of inserting one. That is the
   * whole of what makes a second phone, or a reinstalled app, come back as the
   * same person rather than as a stranger with the same name.
   *
   * `role`/`roleId` are written as the role that member holds **right now**,
   * and nothing on this path ever reads them back: the member already has a
   * role, and `claim` takes it from the member row. They are the rollback
   * mirror the columns beside them have always been — a build from before this
   * column has no idea the code names anybody, so it would admit its holder as
   * a new member, and the mirror at least admits them at the level the home
   * had actually given them.
   *
   * Who may ask is the route's business, not this one's: for yourself it is
   * the floor, and for somebody else it is `member.invite` with the owner's
   * own guard on top.
   */
  async createSignInCode(
    createdBy: string | null,
    memberId: string,
  ): Promise<{ code: string; expiresAt: Date; memberId: string; memberName: string } | null> {
    const member = await this.db.query.members.findFirst({ where: eq(members.id, memberId) });
    if (!member) return null;
    const code = generateNumericCode();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    await this.db.insert(invites).values({
      codeHash: sha256Hex(code),
      role: member.role === 'owner' ? 'owner' : 'member',
      roleId: member.roleId,
      memberId: member.id,
      createdBy,
      expiresAt,
    });
    return { code, expiresAt, memberId: member.id, memberName: member.name };
  }

  /**
   * The home's owners, for somebody on the hub's own machine to say which of
   * them they are (`POST /hub/owner-code`), the one who came by last first.
   *
   * `lastUsedAt` is what tells two of them apart when the names do not — a Mac
   * that has been in a drawer since spring, and the phone used this morning —
   * and it is null for an owner whose devices never came back after pairing.
   */
  async owners(): Promise<{ memberId: string; name: string; lastUsedAt: Date | null }[]> {
    const rows = await this.db
      .select({ memberId: members.id, name: members.name, lastUsedAt: tokens.lastUsedAt })
      .from(members)
      .leftJoin(tokens, eq(tokens.memberId, members.id))
      .where(eq(members.role, 'owner'));
    const latest = new Map<string, { memberId: string; name: string; lastUsedAt: Date | null }>();
    for (const row of rows) {
      const known = latest.get(row.memberId);
      if (!known || (row.lastUsedAt?.getTime() ?? 0) > (known.lastUsedAt?.getTime() ?? 0)) {
        latest.set(row.memberId, row);
      }
    }
    return [...latest.values()].sort(
      (a, b) =>
        (b.lastUsedAt?.getTime() ?? 0) - (a.lastUsedAt?.getTime() ?? 0) || a.name.localeCompare(b.name),
    );
  }

  /** Resolve a bearer token to its member, refreshing last_used_at now and then. */
  async verifyToken(token: string): Promise<Member | null> {
    const row = await this.db.query.tokens.findFirst({ where: eq(tokens.tokenHash, sha256Hex(token)) });
    if (!row) return null;
    const member = await this.db.query.members.findFirst({ where: eq(members.id, row.memberId) });
    if (!member) return null;
    // Every authenticated request would otherwise write a row — see
    // `LAST_USED_RESOLUTION_MS`, which API keys share.
    if (lastUsedDue(row.lastUsedAt?.getTime() ?? 0, Date.now())) {
      try {
        await this.db.update(tokens).set({ lastUsedAt: new Date() }).where(eq(tokens.id, row.id));
      } catch {
        // Never fail a request because a timestamp didn't stick.
      }
    }
    return toMember(member);
  }

  /**
   * A member by id — what an API key resolves to.
   *
   * Read from the table on every request, the way `verifyToken` reads it, so a
   * key whose member has just been removed is worth nothing and the name on
   * what it does is the member's name as it stands now.
   */
  async member(memberId: string): Promise<Member | null> {
    const member = await this.db.query.members.findFirst({ where: eq(members.id, memberId) });
    return member ? toMember(member) : null;
  }

  /**
   * The stored hash of the token an app names by `proofTokenId` — for
   * `POST /hub/proof`, which proves this hub to an app without the token
   * travelling. A scan rather than an index: a home holds a few dozen tokens,
   * and the id is a hash of the stored hash, which no column carries.
   */
  async tokenHashForProof(id: string): Promise<string | undefined> {
    const rows = await this.db.select({ tokenHash: tokens.tokenHash }).from(tokens);
    return rows.find((row) => proofTokenId(row.tokenHash) === id)?.tokenHash;
  }

  private async issueToken(
    memberId: string,
    memberName: string,
    role: MemberRole,
    roleId: string | null,
    deviceName?: string,
    signedIn = false,
  ): Promise<ClaimResult> {
    const token = generateToken();
    await this.db.insert(tokens).values({
      memberId,
      tokenHash: sha256Hex(token),
      deviceName: deviceName ?? null,
    });
    return { token, member: { id: memberId, name: memberName, role, roleId }, signedIn };
  }

  private get codeFile(): string {
    return path.join(this.dataDir, 'pairing-code');
  }

  private readStoredCode(): string | null {
    try {
      if (!existsSync(this.codeFile)) return null;
      const stored = readFileSync(this.codeFile, 'utf8').replace(/\D/g, '');
      return stored.length >= 6 ? stored : null;
    } catch {
      return null;
    }
  }

  private mintAndStoreCode(): string {
    const code = generateNumericCode();
    mkdirSync(this.dataDir, { recursive: true });
    writeFileSync(this.codeFile, code + '\n', { mode: 0o600 });
    return code;
  }

  private clearBootCode(): void {
    this.bootCode = null;
    rmSync(this.codeFile, { force: true });
  }

  private rememberClaim(claimId: string | undefined, result: ClaimResult): ClaimResult {
    if (claimId) {
      this.recentClaims.set(claimId, { result, expiresAt: Date.now() + CLAIM_REPLAY_TTL_MS });
    }
    return result;
  }

  private dropExpiredClaims(): void {
    const now = Date.now();
    for (const [id, claim] of this.recentClaims) {
      if (claim.expiresAt <= now) this.recentClaims.delete(id);
    }
  }
}
