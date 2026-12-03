/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- probe inspects JSON response bodies field by field. */
/**
 * QA probes I1: money-system leads (docs/areas/ledger.md).
 * Run with: DATABASE_URL=... npx vitest run --config tests/qa/vitest.config.ts tests/qa/money-probes.db.test.ts
 * Failing assertions are findings; do not weaken them.
 */
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clubFee,
  clubSettings,
  event,
  ledgerEntry,
  paymentClaim,
  pass,
  rsvp,
  series,
  term,
} from "../../db/schema";
import { createApp } from "../../src/worker/app";
import { FixedClock } from "../../src/worker/core/clock";
import { configureRequestDeps } from "../../src/worker/core/context";
import { TEST_IDENTITY_HEADER } from "../../src/worker/core/test-identity";
import { createLedgerService } from "../../src/worker/ledger/service";
import { createTestDatabase, type TestDatabase } from "../../src/worker/test-support/database";
import { makeMember } from "../../src/worker/test-support/factories";

function fakeKv() {
  const store = new Map<string, string>();
  return {
    store,
    get: (k: string) => Promise.resolve(store.get(k) ?? null),
    put: (k: string, v: string) => {
      store.set(k, v);
      return Promise.resolve();
    },
    delete: (k: string) => {
      store.delete(k);
      return Promise.resolve();
    },
  };
}

type Member = Awaited<ReturnType<typeof makeMember>>;

const T0 = new Date("2026-09-15T10:00:00Z"); // Fall 2026 -> clubYear 2026
const PASS_PRICE = 1200;

describe("I1 money probes", () => {
  let t: TestDatabase;
  let clock: FixedClock;
  let env: Cloudflare.Env;
  let keySeq = 0;
  let admin: Member;
  let admin2: Member;

  const app = () => createApp();

  async function api(
    as: Member,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    opts: { body?: unknown; key?: string } = {},
  ) {
    const headers: Record<string, string> = { [TEST_IDENTITY_HEADER]: as.clerkUserId };
    if (method !== "GET") headers["Idempotency-Key"] = opts.key ?? `mp_${String(++keySeq)}`;
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    const res = await app().request(`/api/v1${path}`, init, env);
    const text = await res.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed test helper
    let body: any = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: res.status, body };
  }

  const ledger = () => createLedgerService({ db: t.db, clock });
  const balanceOf = (m: Member) => ledger().balance(m.id);
  const rowsOf = (m: Member) =>
    t.db
      .select()
      .from(ledgerEntry)
      .where(eq(ledgerEntry.memberId, m.id))
      .orderBy(asc(ledgerEntry.createdAt), asc(ledgerEntry.id));

  /** System charge of `amountSek` (owed) on the member's ledger. */
  async function owe(m: Member, amountSek: number, key: string) {
    await ledger().charge({
      memberId: m.id,
      amountSek,
      reason: "manual",
      note: "probe",
      idempotencyKey: key,
    });
  }

  /** An active pass with its pass charge (as POST /passes would leave it), without the offer flow. */
  async function passWithCharge(m: Member, passId: string) {
    await t.db.insert(pass).values({
      id: passId,
      memberId: m.id,
      seriesId: "ser_1",
      priceCharged: PASS_PRICE,
      eventsCovered: 10,
      status: "active",
      purchasedAt: new Date(T0.getTime() - 24 * 3_600_000),
    });
    const { entryId } = await ledger().charge({
      memberId: m.id,
      amountSek: PASS_PRICE,
      reason: "pass",
      passId,
      idempotencyKey: `pass:${passId}`,
    });
    return entryId;
  }

  beforeEach(async () => {
    t = await createTestDatabase();
    clock = new FixedClock(T0);
    env = { ENV: "test", KV: fakeKv() } as unknown as Cloudflare.Env;
    keySeq = 0;
    await t.db
      .insert(clubSettings)
      .values({ id: 1, clubName: "BOLT", clubFeeFallSek: 160, clubFeeSpringSek: 85 })
      .onConflictDoNothing();
    configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
    await t.db.insert(term).values({
      id: "term_1",
      name: "Fall 2026",
      startsOn: "2026-09-01",
      endsOn: "2026-12-15",
      status: "active",
    });
    await t.db.insert(series).values({
      id: "ser_1",
      termId: "term_1",
      name: "Thursday Mixed",
      format: "Mixed Doubles",
      weekday: 4,
      startTime: "19:00",
      durationMin: 90,
      location: "Hall X",
      capacity: 16,
      passPrice: PASS_PRICE,
      adhocFee: 100,
      maxGuestsDefault: 2,
      rsvpCloseOffsetMin: 1440,
      shareSlug: "ser-1",
      passCap: 12,
    });
    admin = await makeMember(t.db, { role: "admin" });
    admin2 = await makeMember(t.db, { role: "admin" });
  });

  afterEach(async () => {
    configureRequestDeps({});
    await t.close();
  });

  // ---------------------------------------------------------------------------------------
  // 1. revoke of a PARTLY-PAID pass
  // ---------------------------------------------------------------------------------------
  it("M1 revoke: full pass-charge reversal + retro charges for used sessions; payments offset (decision 2026-12-03, Option A)", async () => {
    // (a) No sessions used: the 600 they paid becomes unused-value credit.
    // Old docs said revoke only writes off the unpaid part (balance 0) — superseded:
    // the decided semantics reverse the charge in full; the credit is backed by a
    // real payment, and paying it out is the refund-path roadmap item.
    const m = await makeMember(t.db);
    await passWithCharge(m, "pas_m1");
    const pay = await api(admin, "POST", "/admin/payments", {
      body: { memberId: m.id, amountSek: 600, note: "half" },
    });
    expect(pay.status).toBe(201);
    expect(await balanceOf(m)).toBe(600);

    const rev = await api(admin, "POST", "/admin/passes/pas_m1/revoke", { body: {} });
    expect(rev.status).toBe(200);
    expect(rev.body).toMatchObject({ retroChargedRsvps: 0, retroChargedSek: 0 });
    expect(await balanceOf(m)).toBe(-600);
    const rows = await rowsOf(m);
    expect(rows.map((r) => `${r.kind}/${r.reason}:${String(r.amountSek)}`).sort()).toEqual(
      ["charge/pass:1200", "payment/payment:-600", "reversal/revocation:-1200"].sort(),
    );

    // (b) Sessions used under the pass are charged at the drop-in rate, and the
    // payment offsets them: paid 600, used 3 x 100 => 300 of credit remains.
    const m2 = await makeMember(t.db);
    await passWithCharge(m2, "pas_m1b");
    for (const i of [0, 1, 2]) {
      const evId = `evt_m1b_${String(i)}`;
      await t.db.insert(event).values({
        id: evId,
        seriesId: "ser_1",
        kind: "series",
        createdBy: admin.id,
        title: `Thursday ${String(i)}`,
        format: "Mixed Doubles",
        startsAt: new Date(T0.getTime() - (48 - i) * 3_600_000),
        endsAt: new Date(T0.getTime() - (46 - i) * 3_600_000),
        location: "Hall X",
        capacity: 16,
        adhocFee: 100,
        rsvpCloseAt: new Date(T0.getTime() - (72 - i) * 3_600_000),
        allocationMode: "tiered",
        audienceKind: "all",
        shareSlug: `m1b-${String(i)}`,
        status: "closed",
        closedProcessedAt: new Date(T0.getTime() - (70 - i) * 3_600_000),
      });
      await t.db.insert(rsvp).values({
        id: `rsv_m1b_${String(i)}`,
        eventId: evId,
        memberId: m2.id,
        status: "confirmed",
        tier: 1,
        requestedAt: new Date(T0.getTime() - 100 * 3_600_000),
        confirmedAt: new Date(T0.getTime() - (70 - i) * 3_600_000),
      });
    }
    const pay2 = await api(admin, "POST", "/admin/payments", {
      body: { memberId: m2.id, amountSek: 600, note: "half" },
    });
    expect(pay2.status).toBe(201);

    const rev2 = await api(admin, "POST", "/admin/passes/pas_m1b/revoke", { body: {} });
    expect(rev2.status).toBe(200);
    expect(rev2.body).toMatchObject({ retroChargedRsvps: 3, retroChargedSek: 300 });
    expect(await balanceOf(m2)).toBe(-300); // 600 paid, 300 of sessions used

    const retroCharges = (await rowsOf(m2)).filter(
      (r) => r.reason === "adhoc" && r.eventId !== null,
    );
    expect(retroCharges.map((r) => r.amountSek)).toEqual([100, 100, 100]);
    expect(retroCharges.every((r) => r.idempotencyKey.startsWith("revoke:pas_m1b:"))).toBe(true);
  });

  // ---------------------------------------------------------------------------------------
  // 2. waiver targeting a pass charge
  // ---------------------------------------------------------------------------------------
  it("M2 waiver by entryId on a pass charge must not leave an ACTIVE pass with a zeroed charge", async () => {
    const m = await makeMember(t.db);
    const chargeId = await passWithCharge(m, "pas_m2");

    const res = await api(admin, "POST", "/admin/adjustments", {
      body: { type: "waiver", entryId: chargeId, note: "goodwill" },
    });
    const [p] = await t.db.select().from(pass).where(eq(pass.id, "pas_m2"));
    const balance = await balanceOf(m);

    // Invariant derived from ledger.md: a pass charge may only be undone through revoke
    // (reversal is blocked for reason "pass"; "No refund path"). Either the waiver is refused,
    // or the pass must stop being active when its charge is zeroed.
    const consistent = res.status >= 400 || p?.status !== "active";
    expect(consistent, JSON.stringify({ status: res.status, passStatus: p?.status, balance })).toBe(
      true,
    );
  });

  it("M2b control: a plain 'reversal' of a pass charge IS blocked (cannot_reverse_pass)", async () => {
    const m = await makeMember(t.db);
    const chargeId = await passWithCharge(m, "pas_m2b");
    const res = await api(admin, "POST", "/admin/adjustments", {
      body: { type: "reversal", entryId: chargeId, note: "oops" },
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("cannot_reverse_pass");
  });

  // ---------------------------------------------------------------------------------------
  // 3. partial waiver larger than outstanding
  // ---------------------------------------------------------------------------------------
  it("M3 waiving 300 when the member owes 100 (balance may not turn into credit)", async () => {
    const m = await makeMember(t.db);
    await owe(m, 100, "m3-owe");
    const res = await api(admin, "POST", "/admin/adjustments", {
      body: { type: "waiver", memberId: m.id, amountSek: 300, note: "too generous" },
    });
    const balance = await balanceOf(m);
    const itemized = await ledger().itemize(m.id);
    // docs: "a waiver reduces what the member owes" (service.ts adjust); nothing says it can mint credit.
    expect({ status: res.status, balance, creditSek: itemized.creditSek }).toEqual({
      status: 409,
      balance: 100,
      creditSek: 0,
    });
  });

  // ---------------------------------------------------------------------------------------
  // 4. waived club fee vs re-charge
  // ---------------------------------------------------------------------------------------
  it("M4 waived Fall club fee: a second charge for the same member/year (documented: skips only members who PAID)", async () => {
    const m = await makeMember(t.db);
    const charge = await api(admin, "POST", "/admin/club-fees/charge", {
      body: { clubYear: 2026, season: "fall", memberIds: [m.id] },
    });
    expect(charge.body).toMatchObject({ chargedCount: 1, skippedCount: 0 });
    const [fee] = await t.db.select().from(clubFee).where(eq(clubFee.memberId, m.id));
    expect(fee?.ledgerEntryId).toBeTruthy();
    expect(await balanceOf(m)).toBe(160);

    const waive = await api(admin, "POST", "/admin/adjustments", {
      body: { type: "waiver", entryId: fee!.ledgerEntryId, note: "board exemption" },
    });
    expect(waive.status).toBe(201);
    expect(await balanceOf(m)).toBe(0);

    const again = await api(admin, "POST", "/admin/club-fees/charge", {
      body: { clubYear: 2026, season: "fall", memberIds: [m.id] },
    });
    const spring = await api(admin, "POST", "/admin/club-fees/charge", {
      body: { clubYear: 2026, season: "spring", memberIds: [m.id] },
    });
    // Actual (club-fees.ts:65-89, :348-352): a waived charge stays "active"/exempt, so neither a
    // repeat Fall charge nor the Spring batch re-charges. Recorded as design; docs wording says only
    // "Members who paid Fall ... are skipped" (ledger.md Club fees), so this is a doc gap.
    expect(again.body).toMatchObject({ chargedCount: 0, skippedCount: 1 });
    expect(spring.body).toMatchObject({ chargedCount: 0, skippedCount: 1 });
    expect(await balanceOf(m)).toBe(0);
  });

  it("M4b control: an UNPAID (not waived, not paid) Fall fee also skips Spring ('Fall payers' wording)", async () => {
    const m = await makeMember(t.db);
    await api(admin, "POST", "/admin/club-fees/charge", {
      body: { clubYear: 2026, season: "fall", memberIds: [m.id] },
    });
    const spring = await api(admin, "POST", "/admin/club-fees/charge", {
      body: { clubYear: 2026, season: "spring", memberIds: [m.id] },
    });
    expect(spring.body).toMatchObject({ chargedCount: 0, skippedCount: 1 });
    expect(await balanceOf(m)).toBe(160);
  });

  // ---------------------------------------------------------------------------------------
  // 5. claim confirm vs owed balance
  // ---------------------------------------------------------------------------------------
  async function fileClaim(m: Member, amountSek: number, key?: string) {
    return api(m, "POST", "/me/payment-claims", {
      body: { amountSek, paidOn: "2026-09-15" },
      ...(key ? { key } : {}),
    });
  }

  it("M5 member owes 100, claims 500, admin confirms: payment of the full 500 is recorded (contract) -> balance -400", async () => {
    const m = await makeMember(t.db);
    await owe(m, 100, "m5-owe");
    const claim = await fileClaim(m, 500);
    expect(claim.status).toBe(201);
    expect(await balanceOf(m)).toBe(100); // submit never touches the ledger

    const confirm = await api(
      admin,
      "POST",
      `/admin/payment-claims/${String(claim.body.id)}/confirm`,
    );
    expect(confirm.status).toBe(200);

    const payments = (await rowsOf(m)).filter((r) => r.kind === "payment");
    const itemized = await ledger().itemize(m.id);
    // Documented contract (ledger.md: confirm "Records one payment"): claimed amount verbatim.
    expect(payments.map((p) => p.amountSek)).toEqual([-500]);
    expect(await balanceOf(m)).toBe(-400);
    expect(itemized.creditSek).toBe(400);
  });

  it("M5b over-limit claim confirm warns instead of silently minting credit (decision: prepayment is legitimate)", async () => {
    const m = await makeMember(t.db);
    await owe(m, 100, "m5b-owe");
    const claim = await fileClaim(m, 500);
    const confirmed = await api(
      admin,
      "POST",
      `/admin/payment-claims/${String(claim.body.id)}/confirm`,
    );
    // Decided behavior (council + Ashok, 2026-12-03): paying 500 against 100 owed is a
    // legitimate prepayment, so the confirm proceeds — but the admin gets an explicit
    // warning in the response rather than 400 credit appearing silently.
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({
      warning: "claim_exceeds_balance",
      balanceBeforeSek: 100,
    });
    // The credit exists, but it is a real payment the admin consciously confirmed.
    expect(await balanceOf(m)).toBe(-400);
  });

  // ---------------------------------------------------------------------------------------
  // 6. double submit
  // ---------------------------------------------------------------------------------------
  it("M6a same Idempotency-Key twice -> one claim row, same id, one payment on confirm", async () => {
    const m = await makeMember(t.db);
    await owe(m, 100, "m6a-owe");
    const first = await fileClaim(m, 100, "claim-key-1");
    const second = await fileClaim(m, 100, "claim-key-1");
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.body.id).toBe(first.body.id);
    const claims = await t.db.select().from(paymentClaim).where(eq(paymentClaim.memberId, m.id));
    expect(claims).toHaveLength(1);

    const c1 = await api(admin, "POST", `/admin/payment-claims/${String(first.body.id)}/confirm`);
    const c2 = await api(admin2, "POST", `/admin/payment-claims/${String(first.body.id)}/confirm`);
    expect([c1.status, c2.status]).toEqual([200, 200]);
    expect((await rowsOf(m)).filter((r) => r.kind === "payment")).toHaveLength(1);
    expect(await balanceOf(m)).toBe(0);
  });

  it("M6b different Idempotency-Keys, identical body -> duplicate claim is rejected (decision: hard-reject)", async () => {
    const m = await makeMember(t.db);
    await owe(m, 100, "m6b-owe");
    const first = await fileClaim(m, 100, "claim-key-a");
    const second = await fileClaim(m, 100, "claim-key-b");
    // Decided behavior (council + Ashok, 2026-12-03): a re-submitted "I paid" with a
    // fresh key must not create a second pending claim for the same payment — the
    // double-confirm leak was rated the most likely real one by the treasurer.
    expect([first.status, second.status]).toEqual([201, 409]);
    expect(second.body).toMatchObject({ error: "duplicate_claim" });
    const claims = await t.db.select().from(paymentClaim).where(eq(paymentClaim.memberId, m.id));
    expect(claims).toHaveLength(1);

    const c1 = await api(admin, "POST", `/admin/payment-claims/${String(first.body.id)}/confirm`);
    expect(c1.status).toBe(200);
    // One payment, one claim, balance 0: the member paid 100 once and owed 100 once.
    expect(await balanceOf(m)).toBe(0);
  });

  it("M6c confirm of one claim under two different Idempotency-Keys -> still one payment", async () => {
    const m = await makeMember(t.db);
    await owe(m, 100, "m6c-owe");
    const claim = await fileClaim(m, 100);
    const a = await api(admin, "POST", `/admin/payment-claims/${String(claim.body.id)}/confirm`);
    const b = await api(admin2, "POST", `/admin/payment-claims/${String(claim.body.id)}/confirm`);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((await rowsOf(m)).filter((r) => r.kind === "payment")).toHaveLength(1);
    expect(await balanceOf(m)).toBe(0);
  });
});
