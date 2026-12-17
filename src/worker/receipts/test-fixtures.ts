/**
 * Shared harness for the receipts DB suites (S12.5). Test-only: no production file imports it
 * (asserted by `immutability.test.ts`).
 */
import { eq } from "drizzle-orm";

import { member, receipt, receiptEntry, receiptNumberSeq } from "../../../db/schema";
import type { ReceiptPreview, ReceiptSnapshot } from "../../domain/receipts/types";
import { FixedClock } from "../core/clock";
import { configureRequestDeps } from "../core/context";
import type { CurrentMember } from "../core/ports";
import { TEST_IDENTITY_HEADER } from "../core/test-identity";
import { createLedgerService } from "../ledger/service";
import { createTestDatabase, type TestDatabase } from "../test-support/database";
import { makeMember, type MemberOverrides } from "../test-support/factories";
import receiptsRoutes from "./routes";

/** Both flags on: the receipts routes answer. */
export const ON_ENV = {
  ENV: "test",
  FLAG_RECEIPTS: "on",
  FLAG_MONEY: "on",
} as unknown as Cloudflare.Env;

export type MemberRow = Awaited<ReturnType<typeof makeMember>>;

/** Skatteverket's example personnummer (Luhn-valid), long and short forms. */
export const PNR_LONG = "19811218-9876";
export const PNR_SHORT = "811218-9876";

export const actorOf = (m: MemberRow): CurrentMember => ({
  id: m.id,
  role: m.role,
  status: m.status,
  seriesIds: [],
});

export interface IssueOptions {
  kind?: string;
  key?: string;
  payer?: { name: string; address?: string | null; personnummer?: string | null };
  descriptions?: string[];
  /** Defaults to the member routes; pass `/admin/members/<id>/receipts` for admin issue. */
  base?: string;
  idempotencyKey?: string;
}

export interface Harness {
  t: TestDatabase;
  clock: FixedClock;
  admin: MemberRow;
  get(path: string, who?: MemberRow | null, env?: Cloudflare.Env): Promise<Response>;
  /** `key` undefined → a fresh Idempotency-Key; null → no header. */
  post(
    path: string,
    body: unknown,
    who?: MemberRow | null,
    key?: string | null,
    env?: Cloudflare.Env,
  ): Promise<Response>;
  member(overrides?: MemberOverrides): Promise<MemberRow>;
  /** System charges (adhoc, no event) then one admin payment of `pay` (default: the sum). */
  paid(m: MemberRow, amounts: number[], pay?: number): Promise<string[]>;
  charge(m: MemberRow, amountSek: number): Promise<string>;
  pay(m: MemberRow, amountSek: number): Promise<string>;
  /** Admin reversal of a whole entry. */
  reverse(entryId: string): Promise<string>;
  preview(who: MemberRow, opts?: IssueOptions): Promise<ReceiptPreview>;
  /** Preview, then POST with the preview's hash and default descriptions. */
  issue(who: MemberRow, opts?: IssueOptions): Promise<{ res: Response; preview: ReceiptPreview }>;
  /** `issue` that must succeed (201). */
  issueOk(who: MemberRow, opts?: IssueOptions): Promise<ReceiptSnapshot>;
  lastSeq(year: number): Promise<number>;
  receiptRow(id: string): Promise<typeof receipt.$inferSelect>;
  entriesOf(receiptId: string): Promise<(typeof receiptEntry.$inferSelect)[]>;
  setStatus(m: MemberRow, status: "active" | "inactive" | "pending"): Promise<void>;
  close(): Promise<void>;
}

export async function createHarness(now = "2027-03-01T10:00:00Z"): Promise<Harness> {
  const t = await createTestDatabase();
  const clock = new FixedClock(now);
  configureRequestDeps({ db: () => Promise.resolve(t.db), clock });
  const admin = await makeMember(t.db, { role: "admin", displayName: "Admin Anna" });
  const ledger = () => createLedgerService({ db: t.db, clock });
  let n = 0;

  const headers = (who: MemberRow | null | undefined, key?: string | null) => ({
    "Content-Type": "application/json",
    ...(who ? { [TEST_IDENTITY_HEADER]: who.clerkUserId } : {}),
    ...(key ? { "Idempotency-Key": key } : {}),
  });

  const h: Harness = {
    t,
    clock,
    admin,
    get: (path, who, env = ON_ENV) =>
      Promise.resolve(receiptsRoutes.request(path, { headers: headers(who) }, env)),
    post: (path, body, who, key, env = ON_ENV) =>
      Promise.resolve(
        receiptsRoutes.request(
          path,
          {
            method: "POST",
            headers: headers(who, key === undefined ? crypto.randomUUID() : key),
            body: JSON.stringify(body),
          },
          env,
        ),
      ),
    member: (overrides = {}) => makeMember(t.db, overrides),
    async charge(m, amountSek) {
      n += 1;
      const { entryId } = await ledger().charge({
        memberId: m.id,
        amountSek,
        reason: "adhoc",
        idempotencyKey: `t-charge:${m.id}:${String(n)}`,
      });
      return entryId;
    },
    async pay(m, amountSek) {
      n += 1;
      const { entryId } = await ledger().recordPayment({
        memberId: m.id,
        amountSek,
        actor: actorOf(admin),
        idempotencyKey: `t-pay:${m.id}:${String(n)}`,
      });
      return entryId;
    },
    async reverse(entryId) {
      n += 1;
      const { entryId: id } = await ledger().reverse({
        entryId,
        actor: actorOf(admin),
        note: "test reversal",
        idempotencyKey: `t-rev:${entryId}:${String(n)}`,
      });
      return id;
    },
    async paid(m, amounts, pay) {
      const ids: string[] = [];
      for (const amount of amounts) ids.push(await h.charge(m, amount));
      clock.advance(60_000);
      const total = pay ?? amounts.reduce((s, a) => s + a, 0);
      if (total > 0) await h.pay(m, total);
      clock.advance(60_000);
      return ids;
    },
    async preview(who, opts = {}) {
      const base = opts.base ?? "/me/receipts";
      const res = await h.get(
        `${base}/preview?kind=${opts.kind ?? "calendar_year"}&key=${opts.key ?? "2027"}`,
        who,
      );
      if (res.status !== 200) {
        throw new Error(`preview ${String(res.status)}: ${await res.text()}`);
      }
      return res.json<ReceiptPreview>();
    },
    async issue(who, opts = {}) {
      const preview = await h.preview(who, opts);
      const res = await h.post(
        opts.base ?? "/me/receipts",
        {
          kind: opts.kind ?? "calendar_year",
          key: opts.key ?? "2027",
          previewHash: preview.previewHash,
          payer: opts.payer ?? { name: preview.payerDefaults.name },
          lineDescriptions: opts.descriptions ?? preview.lines.map((l) => l.description),
        },
        who,
        opts.idempotencyKey,
      );
      return { res, preview };
    },
    async issueOk(who, opts = {}) {
      const { res } = await h.issue(who, opts);
      if (res.status !== 201) throw new Error(`issue ${String(res.status)}: ${await res.text()}`);
      return res.json<ReceiptSnapshot>();
    },
    async lastSeq(year) {
      const [row] = await t.db
        .select()
        .from(receiptNumberSeq)
        .where(eq(receiptNumberSeq.year, year));
      return row?.lastSeq ?? 0;
    },
    async receiptRow(id) {
      const [row] = await t.db.select().from(receipt).where(eq(receipt.id, id));
      if (!row) throw new Error(`no receipt ${id}`);
      return row;
    },
    entriesOf: (receiptId) =>
      t.db.select().from(receiptEntry).where(eq(receiptEntry.receiptId, receiptId)),
    async setStatus(m, status) {
      await t.db.update(member).set({ status }).where(eq(member.id, m.id));
    },
    async close() {
      configureRequestDeps({});
      await t.close();
    },
  };
  return h;
}
