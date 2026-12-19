import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";

import { clubSettings, receipt, receiptEntry, receiptNumberSeq } from "../../../../db/schema";
import { createTestDatabase, type TestDatabase } from "../../test-support/database";
import { makeLedgerEntry, makeMember } from "../../test-support/factories";

/** S12.0 contract: migration 0013_receipts (RECEIPTS-PLAN-v4 §3). */
describe("0013_receipts migration", () => {
  let t: TestDatabase;

  beforeEach(async () => {
    t = await createTestDatabase();
  });

  afterEach(async () => {
    await t.close();
  });

  const recipient = {
    orgName: "BOLT Idrottsförening",
    orgNr: "802552-8749",
    addressLine1: "Krögers Promenad 1",
    addressLine2: "Sollentuna 191 37",
    email: "styrelsen.boltif@gmail.com",
    reference: "Ashok Bommisetti",
  };

  async function insertReceipt(id: string, number: string, memberId: string) {
    await t.db.insert(receipt).values({
      id,
      number,
      memberId,
      periodKind: "calendar_year",
      periodKey: "2027",
      periodLabel: "Kalenderår 2027",
      issuedAt: new Date("2027-01-10T10:00:00Z"),
      issuedBy: memberId,
      payerName: "Anna Andersson",
      recipientSnapshot: recipient,
      lines: [{ description: "Medlemsavgift", unitPriceSek: 160, quantity: 1, sumSek: 160 }],
      totalSek: 160,
      layoutVersion: 1,
      idempotencyKey: `key_${id}`,
    });
  }

  it("creates the receipt tables", async () => {
    const rows = await t.db.execute<{ table_name: string }>(sql`
      select table_name from information_schema.tables
      where table_schema = current_schema() and table_type = 'BASE TABLE'
    `);
    const names = rows.rows.map((r) => r.table_name);
    expect(names).toEqual(
      expect.arrayContaining(["receipt", "receipt_entry", "receipt_number_seq"]),
    );
  });

  it("seeds the receipt recipient columns on club_settings with KvittoMaker's values", async () => {
    await t.db.insert(clubSettings).values({ id: 1, clubName: "BOLT IF" });
    const [row] = await t.db.select().from(clubSettings).where(eq(clubSettings.id, 1));
    expect(row).toMatchObject({
      receiptOrgName: "BOLT Idrottsförening",
      receiptOrgNr: "802552-8749",
      receiptAddressLine1: "Krögers Promenad 1",
      receiptAddressLine2: "Sollentuna 191 37",
      receiptEmail: "styrelsen.boltif@gmail.com",
      receiptReference: "Ashok Bommisetti",
    });
  });

  it("allows a ledger entry on only one ACTIVE receipt (D15)", async () => {
    const m = await makeMember(t.db);
    const charge = await makeLedgerEntry(t.db, m.id, { amountSek: 160, reason: "club_fee" });
    await insertReceipt("rcp_a", "20270001", m.id);
    await insertReceipt("rcp_b", "20270002", m.id);

    await t.db
      .insert(receiptEntry)
      .values({ receiptId: "rcp_a", ledgerEntryId: charge.id, amountSek: 160 });
    await expect(
      t.db
        .insert(receiptEntry)
        .values({ receiptId: "rcp_b", ledgerEntryId: charge.id, amountSek: 160 }),
    ).rejects.toThrow();
  });

  it("frees the ledger entry once the old receipt's entry goes inactive (void / reissue)", async () => {
    const m = await makeMember(t.db);
    const charge = await makeLedgerEntry(t.db, m.id, { amountSek: 160, reason: "club_fee" });
    await insertReceipt("rcp_a", "20270001", m.id);
    await insertReceipt("rcp_b", "20270002", m.id);
    await t.db
      .insert(receiptEntry)
      .values({ receiptId: "rcp_a", ledgerEntryId: charge.id, amountSek: 160 });

    await t.db
      .update(receiptEntry)
      .set({ active: false })
      .where(eq(receiptEntry.receiptId, "rcp_a"));
    await t.db
      .insert(receiptEntry)
      .values({ receiptId: "rcp_b", ledgerEntryId: charge.id, amountSek: 160 });

    const rows = await t.db
      .select()
      .from(receiptEntry)
      .where(eq(receiptEntry.ledgerEntryId, charge.id));
    expect(rows.filter((r) => r.active)).toHaveLength(1);
    expect(rows).toHaveLength(2);
  });

  it("rejects a duplicate receipt number and a non-positive total or entry amount", async () => {
    const m = await makeMember(t.db);
    const charge = await makeLedgerEntry(t.db, m.id, { amountSek: 160 });
    await insertReceipt("rcp_a", "20270001", m.id);
    await expect(insertReceipt("rcp_b", "20270001", m.id)).rejects.toThrow();
    await expect(
      t.db.insert(receipt).values({
        id: "rcp_zero",
        number: "20270099",
        memberId: m.id,
        periodKind: "term",
        periodKey: "term_1",
        periodLabel: "Vårtermin 2027",
        issuedAt: new Date("2027-01-10T10:00:00Z"),
        issuedBy: m.id,
        payerName: "Anna",
        recipientSnapshot: recipient,
        lines: [],
        totalSek: 0,
        layoutVersion: 1,
        idempotencyKey: "key_zero",
      }),
    ).rejects.toThrow();
    await expect(
      t.db
        .insert(receiptEntry)
        .values({ receiptId: "rcp_a", ledgerEntryId: charge.id, amountSek: 0 }),
    ).rejects.toThrow();
  });

  it("keeps one counter row per year, starting at 0, bounded to 0..9999", async () => {
    await t.db.insert(receiptNumberSeq).values({ year: 2027 });
    const [row] = await t.db.select().from(receiptNumberSeq);
    expect(row).toEqual({ year: 2027, lastSeq: 0 });
    await expect(t.db.insert(receiptNumberSeq).values({ year: 2027 })).rejects.toThrow();
    await expect(
      t.db.insert(receiptNumberSeq).values({ year: 2028, lastSeq: -1 }),
    ).rejects.toThrow();
    await expect(
      t.db.insert(receiptNumberSeq).values({ year: 2029, lastSeq: 10000 }),
    ).rejects.toThrow();
  });

  it("0015: creates FIFO, club_fee, and replaces-unique indexes and enforces CHECKs", async () => {
    const idx = await t.db.execute<{ indexname: string }>(sql`
      select indexname from pg_indexes where schemaname = current_schema()
    `);
    expect(idx.rows.map((r) => r.indexname)).toEqual(
      expect.arrayContaining([
        "ledger_entry_member_fifo_idx",
        "club_fee_member_idx",
        "receipt_replaces_unique",
      ]),
    );

    const m = await makeMember(t.db);
    await insertReceipt("rcp_orig", "20270001", m.id);
    const base = {
      memberId: m.id,
      periodKind: "calendar_year" as const,
      periodKey: "2027",
      periodLabel: "Kalenderår 2027",
      issuedAt: new Date("2027-01-10T10:00:00Z"),
      issuedBy: m.id,
      payerName: "Anna Andersson",
      recipientSnapshot: recipient,
      lines: [{ description: "Medlemsavgift", unitPriceSek: 160, quantity: 1, sumSek: 160 }],
      totalSek: 160,
      layoutVersion: 1,
    };

    // Only one receipt may replace a given receipt.
    await t.db.insert(receipt).values({
      ...base,
      id: "rcp_rep1",
      number: "20270002",
      replacesReceiptId: "rcp_orig",
      idempotencyKey: "key_rep1",
    });
    await expect(
      t.db.insert(receipt).values({
        ...base,
        id: "rcp_rep2",
        number: "20270003",
        replacesReceiptId: "rcp_orig",
        idempotencyKey: "key_rep2",
      }),
    ).rejects.toThrow();

    // layout_version >= 1 and voided receipts require non-blank void_reason.
    await expect(
      t.db.insert(receipt).values({
        ...base,
        id: "rcp_lv0",
        number: "20270004",
        layoutVersion: 0,
        idempotencyKey: "key_lv0",
      }),
    ).rejects.toThrow();
    await expect(
      t.db.insert(receipt).values({
        ...base,
        id: "rcp_void_blank",
        number: "20270005",
        status: "voided",
        voidReason: "   ",
        idempotencyKey: "key_void_blank",
      }),
    ).rejects.toThrow();
  });

  it("0015: enforces immutability triggers on receipt and receipt_entry", async () => {
    const m = await makeMember(t.db);
    const charge = await makeLedgerEntry(t.db, m.id, { amountSek: 160, reason: "club_fee" });
    await insertReceipt("rcp_imm", "20270001", m.id);
    await insertReceipt("rcp_imm2", "20270002", m.id);
    await t.db
      .insert(receiptEntry)
      .values({ receiptId: "rcp_imm", ledgerEntryId: charge.id, amountSek: 160 });

    // receipt: forbid DELETE and frozen-column updates; allow review_ack while active.
    await expect(t.db.delete(receipt).where(eq(receipt.id, "rcp_imm"))).rejects.toThrow();
    await expect(
      t.db.update(receipt).set({ totalSek: 200 }).where(eq(receipt.id, "rcp_imm")),
    ).rejects.toThrow();
    await expect(
      t.db.update(receipt).set({ payerName: "Other" }).where(eq(receipt.id, "rcp_imm")),
    ).rejects.toThrow();
    await expect(
      t.db.update(receipt).set({ voidReason: "nope" }).where(eq(receipt.id, "rcp_imm")),
    ).rejects.toThrow();
    await t.db
      .update(receipt)
      .set({
        reviewAckHash: "abc",
        reviewAckAt: new Date("2027-01-11T10:00:00Z"),
        reviewAckBy: m.id,
      })
      .where(eq(receipt.id, "rcp_imm"));

    // receipt_entry: forbid DELETE, column edits, and false -> true.
    await expect(
      t.db.delete(receiptEntry).where(eq(receiptEntry.receiptId, "rcp_imm")),
    ).rejects.toThrow();
    await expect(
      t.db
        .update(receiptEntry)
        .set({ amountSek: 100 })
        .where(eq(receiptEntry.receiptId, "rcp_imm")),
    ).rejects.toThrow();
    await t.db
      .update(receiptEntry)
      .set({ active: false })
      .where(eq(receiptEntry.receiptId, "rcp_imm"));
    await expect(
      t.db.update(receiptEntry).set({ active: true }).where(eq(receiptEntry.receiptId, "rcp_imm")),
    ).rejects.toThrow();

    // Terminal statuses cannot transition or be mutated.
    await t.db
      .update(receipt)
      .set({ status: "voided", voidReason: "Mistake", statusChangedBy: m.id })
      .where(eq(receipt.id, "rcp_imm"));
    await expect(
      t.db.update(receipt).set({ status: "active" }).where(eq(receipt.id, "rcp_imm")),
    ).rejects.toThrow();
    await expect(
      t.db.update(receipt).set({ voidReason: "Edited" }).where(eq(receipt.id, "rcp_imm")),
    ).rejects.toThrow();

    await t.db
      .update(receipt)
      .set({ status: "replaced", statusChangedBy: m.id })
      .where(eq(receipt.id, "rcp_imm2"));
    await expect(
      t.db
        .update(receipt)
        .set({ status: "voided", voidReason: "Too late" })
        .where(eq(receipt.id, "rcp_imm2")),
    ).rejects.toThrow();
  });
});
