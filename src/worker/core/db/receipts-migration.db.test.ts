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

  it("keeps one counter row per year, starting at 0", async () => {
    await t.db.insert(receiptNumberSeq).values({ year: 2027 });
    const [row] = await t.db.select().from(receiptNumberSeq);
    expect(row).toEqual({ year: 2027, lastSeq: 0 });
    await expect(t.db.insert(receiptNumberSeq).values({ year: 2027 })).rejects.toThrow();
  });
});
