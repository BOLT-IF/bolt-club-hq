/**
 * S12.5 tests first, items 6 and 7: gap-free numbering under concurrency and one winner per
 * ledger entry.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { receipt, receiptEntry } from "../../../db/schema";
import type { ReceiptSnapshot } from "../../domain/receipts/types";
import { createHarness, type Harness } from "./test-fixtures";

describe("concurrent issue (S12.5 items 6, 7)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  it("6: 20 concurrent issues for 20 members → 20270001…20270020, contiguous, no gaps or duplicates", async () => {
    const members = [];
    for (let i = 0; i < 20; i++) {
      const m = await h.member();
      await h.paid(m, [100 + i]);
      members.push(m);
    }
    const previews = await Promise.all(members.map((m) => h.preview(m)));
    const results = await Promise.all(
      members.map((m, i) =>
        h.post(
          "/me/receipts",
          {
            kind: "calendar_year",
            key: "2027",
            previewHash: previews[i]?.previewHash,
            payer: { name: "Kim" },
            lineDescriptions: previews[i]?.lines.map((l) => l.description),
          },
          m,
        ),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array.from({ length: 20 }, () => 201));
    const snaps = await Promise.all(results.map((r) => r.json<ReceiptSnapshot>()));
    const numbers = snaps.map((s) => s.number).sort();
    const expected = Array.from({ length: 20 }, (_, i) => `2027${String(i + 1).padStart(4, "0")}`);
    expect(numbers).toEqual(expected);
    expect(new Set(numbers).size).toBe(20);
    expect(await h.lastSeq(2027)).toBe(20);
    // Each member got their own amount: numbers map 1:1 onto members.
    expect(new Set(snaps.map((s) => s.totalSek)).size).toBe(20);
  });

  it("7: two concurrent issues for the same member and period → exactly one 201, one 409, no number burned", async () => {
    for (let round = 0; round < 5; round++) {
      const m = await h.member();
      await h.paid(m, [100, 200]);
      const preview = await h.preview(m);
      const body = {
        kind: "calendar_year",
        key: "2027",
        previewHash: preview.previewHash,
        payer: { name: "Kim" },
        lineDescriptions: preview.lines.map((l) => l.description),
      };
      const before = await h.lastSeq(2027);
      // Different keys (two devices), so the idempotency layer doesn't collapse them.
      const [a, b] = await Promise.all([
        h.post("/me/receipts", body, m, `dev-a-${String(round)}`),
        h.post(`/admin/members/${m.id}/receipts`, body, h.admin, `dev-b-${String(round)}`),
      ]);
      const statuses = [a.status, b.status].sort();
      expect(statuses).toEqual([201, 409]);
      const loser = a.status === 409 ? a : b;
      expect(await loser.json()).toMatchObject({ error: "preview_stale" });
      expect(await h.lastSeq(2027)).toBe(before + 1);
    }
    const receipts = await h.t.db.select().from(receipt);
    expect(receipts.map((r) => r.number).sort()).toEqual([
      "20270001",
      "20270002",
      "20270003",
      "20270004",
      "20270005",
    ]);
    // Every ledger entry is on exactly one active receipt.
    const entries = await h.t.db.select().from(receiptEntry);
    expect(entries).toHaveLength(10);
    expect(new Set(entries.map((e) => e.ledgerEntryId)).size).toBe(10);
  });

  it("concurrent reissue and void of one receipt → one wins, no orphan active entries, no gap", async () => {
    const m = await h.member();
    await h.paid(m, [100]);
    const snap = await h.issueOk(m);
    const [re, vo] = await Promise.all([
      h.post(
        `/me/receipts/${snap.id}/reissue`,
        { payer: { name: "Kim" }, lineDescriptions: snap.lines.map((l) => l.description) },
        m,
      ),
      h.post(`/admin/receipts/${snap.id}/void`, { reason: "Fel" }, h.admin),
    ]);
    const statuses = [re.status, vo.status];
    expect(statuses.filter((s) => s === 409)).toHaveLength(1);
    const active = (await h.t.db.select().from(receiptEntry)).filter((e) => e.active);
    if (re.status === 201) {
      expect(active).toHaveLength(1);
      expect(await h.lastSeq(2027)).toBe(2);
    } else {
      expect(active).toHaveLength(0);
      expect(await h.lastSeq(2027)).toBe(1);
    }
  });

  it("P-H: a reissue and a new issue for the same member in parallel → both 201, contiguous, disjoint", async () => {
    for (let round = 0; round < 5; round++) {
      const m = await h.member();
      await h.paid(m, [100]);
      const r1 = await h.issueOk(m);
      await h.paid(m, [70]);
      const preview = await h.preview(m);
      const before = await h.lastSeq(2027);
      const [re, is] = await Promise.all([
        h.post(
          `/me/receipts/${r1.id}/reissue`,
          { payer: { name: "Kim" }, lineDescriptions: r1.lines.map((l) => l.description) },
          m,
        ),
        h.post(
          "/me/receipts",
          {
            kind: "calendar_year",
            key: "2027",
            previewHash: preview.previewHash,
            payer: { name: "Kim" },
            lineDescriptions: preview.lines.map((l) => l.description),
          },
          m,
        ),
      ]);
      expect([re.status, is.status]).toEqual([201, 201]);
      expect(await h.lastSeq(2027)).toBe(before + 2);
      const active = (await h.t.db.select().from(receiptEntry)).filter((e) => e.active);
      expect(new Set(active.map((e) => e.ledgerEntryId)).size).toBe(active.length);
    }
  });

  it("P-F: two concurrent reissues of one receipt (two devices) → one 201, one 409, no gap", async () => {
    for (let round = 0; round < 5; round++) {
      const m = await h.member();
      await h.paid(m, [100 + round]);
      const snap = await h.issueOk(m);
      const before = await h.lastSeq(2027);
      const body = {
        payer: { name: "Kim" },
        lineDescriptions: snap.lines.map((l) => l.description),
      };
      const [x, y] = await Promise.all([
        h.post(`/me/receipts/${snap.id}/reissue`, body, m, `ra-${String(round)}`),
        h.post(`/admin/receipts/${snap.id}/reissue`, body, h.admin, `rb-${String(round)}`),
      ]);
      expect([x.status, y.status].sort()).toEqual([201, 409]);
      const loser = x.status === 409 ? x : y;
      expect(await loser.json()).toEqual({ error: "not_active" });
      expect(await h.lastSeq(2027)).toBe(before + 1);
      const active = (await h.t.db.select().from(receiptEntry)).filter((e) => e.active);
      expect(new Set(active.map((e) => e.ledgerEntryId)).size).toBe(active.length);
    }
  });

  it("F3: issues and reissues for many members in parallel never deadlock (no 500), numbers stay contiguous", async () => {
    // Reviewer B: issue locked the number then inserted entries; reissue deactivated entries
    // then locked the number. Opposite orders deadlocked in 6 of 8 rounds.
    for (let round = 0; round < 4; round++) {
      const work: (() => Promise<Response>)[] = [];
      for (let i = 0; i < 4; i++) {
        const m = await h.member();
        await h.paid(m, [100 + i]);
        const r1 = await h.issueOk(m);
        await h.paid(m, [50 + i]);
        const preview = await h.preview(m);
        work.push(() =>
          h.post(
            `/me/receipts/${r1.id}/reissue`,
            { payer: { name: "Kim" }, lineDescriptions: r1.lines.map((l) => l.description) },
            m,
          ),
        );
        work.push(() =>
          h.post(
            "/me/receipts",
            {
              kind: "calendar_year",
              key: "2027",
              previewHash: preview.previewHash,
              payer: { name: "Kim" },
              lineDescriptions: preview.lines.map((l) => l.description),
            },
            m,
          ),
        );
      }
      const before = await h.lastSeq(2027);
      const results = await Promise.all(work.map((fn) => fn()));
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s >= 500)).toEqual([]);
      // A serialization conflict, if Postgres reports one, is a 409 retry, never a 500.
      for (const r of results.filter((x) => x.status === 409)) {
        expect(await r.json()).toEqual({ error: "retry" });
      }
      const ok = statuses.filter((s) => s === 201).length;
      expect(await h.lastSeq(2027)).toBe(before + ok);
      const numbers = (await h.t.db.select({ n: receipt.number }).from(receipt))
        .map((r) => r.n)
        .sort();
      expect(numbers).toEqual(numbers.map((_, i) => `2027${String(i + 1).padStart(4, "0")}`));
      const active = (await h.t.db.select().from(receiptEntry)).filter((e) => e.active);
      expect(new Set(active.map((e) => e.ledgerEntryId)).size).toBe(active.length);
    }
  });
});
