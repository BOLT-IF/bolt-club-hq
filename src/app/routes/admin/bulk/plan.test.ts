import { describe, expect, it } from "vitest";

import {
  CHARGE_COLUMNS,
  IMPORT_COLUMNS,
  MAX_ROWS,
  buildPlan,
  templateCsv,
  type AdminMember,
} from "./plan";

const members: AdminMember[] = [
  { id: "mem_me", email: "Admin@club.se", displayName: "Ada Admin", status: "active" },
  { id: "mem_a", email: "anna@example.se", displayName: "Anna Berg", status: "active" },
  { id: "mem_b", email: "erik@example.se", displayName: "Erik Lindqvist", status: "inactive" },
  { id: "mem_c", email: "sara@example.se", displayName: "Sara Nilsson", status: "pending" },
  { id: "mem_d", email: "gone@example.se", displayName: "Gone Person", status: "erased" },
  { id: "mem_e", email: null, displayName: "No Email", status: "active" },
];

const importPlan = (csv: string) => buildPlan("import", csv, members, "mem_me");
const chargePlan = (csv: string) => buildPlan("charges", csv, members, "mem_me");

describe("column specs", () => {
  it("lists the documented columns", () => {
    expect(IMPORT_COLUMNS.map((c) => [c.key, c.required])).toEqual([
      ["displayName", true],
      ["email", true],
      ["rosterName", false],
      ["paymentRef", false],
    ]);
    expect(CHARGE_COLUMNS.map((c) => [c.key, c.required])).toEqual([
      ["email", true],
      ["amountSek", true],
      ["note", true],
    ]);
    for (const c of [...IMPORT_COLUMNS, ...CHARGE_COLUMNS]) {
      expect(c.label.length).toBeGreaterThan(0);
      expect(c.help.length).toBeGreaterThan(0);
      expect(c.example.length).toBeGreaterThan(0);
    }
    expect(MAX_ROWS).toBe(500);
  });
});

describe("templateCsv", () => {
  it("is a header plus two example rows, comma separated", () => {
    const lines = templateCsv("import").trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("displayName,email,rosterName,paymentRef");
    const charge = templateCsv("charges").trim().split("\n");
    expect(charge).toHaveLength(3);
    expect(charge[0]).toBe("email,amountSek,note");
  });

  it("round-trips through buildPlan with zero errors", () => {
    const importer = buildPlan("import", templateCsv("import"), [], "mem_me");
    expect(importer.fileErrors).toEqual([]);
    expect(importer.counts).toMatchObject({ total: 2, ready: 2, error: 0 });
    expect(importer.canConfirm).toBe(true);

    const exampleMembers: AdminMember[] = ["anna@example.se", "erik@example.se"].map(
      (email, i) => ({
        id: `mem_${String(i)}`,
        email,
        displayName: email,
        status: "active",
      }),
    );
    const charges = buildPlan("charges", templateCsv("charges"), exampleMembers, "mem_me");
    expect(charges.fileErrors).toEqual([]);
    expect(charges.counts).toMatchObject({ total: 2, ready: 2, error: 0 });
    expect(charges.canConfirm).toBe(true);
  });
});

describe("file-level errors", () => {
  it("rejects an empty file, a header-only file and a bad quote", () => {
    for (const csv of ["", "displayName,email\n", 'displayName,email\n"Anna,a@x.se']) {
      const plan = importPlan(csv);
      expect(plan.fileErrors).toHaveLength(1);
      expect(plan.rows).toEqual([]);
      expect(plan.canConfirm).toBe(false);
      expect(plan.counts).toEqual({ total: 0, ready: 0, existing: 0, warning: 0, error: 0 });
    }
    expect(importPlan("").fileErrors[0]).toMatch(/empty/i);
    expect(importPlan("displayName,email\n").fileErrors[0]).toMatch(/no rows/i);
  });

  it("rejects a row with more cells than headers", () => {
    const plan = importPlan("displayName,email\nAnna,a@x.se,extra");
    expect(plan.fileErrors[0]).toMatch(/line 2.*more cells/i);
  });

  it("names unknown and missing columns together with the allowed ones", () => {
    const plan = importPlan("displayName,emial\nAnna,a@x.se");
    expect(plan.fileErrors.join("\n")).toMatch(/unknown column.*emial/i);
    expect(plan.fileErrors.join("\n")).toMatch(/missing.*email/i);
    expect(plan.fileErrors.join("\n")).toMatch(/displayName, email, rosterName, paymentRef/);
    expect(plan.rows).toEqual([]);
  });

  it("refuses a balance column and duplicate columns", () => {
    expect(
      importPlan("displayName,email,openingBalanceSek\nA,a@x.se,100").fileErrors.join(),
    ).toMatch(/openingBalanceSek/);
    expect(importPlan("email,Email,displayName\na@x.se,a@x.se,A").fileErrors.join()).toMatch(
      /more than once/i,
    );
  });

  it("caps files at 500 rows", () => {
    const body = Array.from({ length: 501 }, (_, i) => `Name ${String(i)},m${String(i)}@x.se`);
    const plan = importPlan(["displayName,email", ...body].join("\n"));
    expect(plan.fileErrors[0]).toMatch(/501 rows.*500/);
    expect(plan.rows).toEqual([]);
    const ok = importPlan(["displayName,email", ...body.slice(0, 500)].join("\n"));
    expect(ok.fileErrors).toEqual([]);
    expect(ok.counts.ready).toBe(500);
  });
});

describe("import rows", () => {
  it("matches headers loosely, trims, lowercases email and uppercases the payment reference", () => {
    const plan = importPlan(
      "Display Name;E-mail;roster_name;Payment Ref\nAnna New;New@X.se; Annie ;bc-anna",
    );
    expect(plan.fileErrors).toEqual([]);
    expect(plan.rows).toEqual([
      {
        line: 2,
        status: "ready",
        messages: [],
        displayName: "Anna New",
        email: "new@x.se",
        rosterName: "Annie",
        paymentRef: "BC-ANNA",
      },
    ]);
    expect(plan.canConfirm).toBe(true);
    expect(plan.totalSek).toBe(0);
  });

  it("blank optional cells become null", () => {
    const row = importPlan("displayName,email,rosterName,paymentRef\nAnna,a@x.se,,").rows[0];
    expect(row).toMatchObject({ rosterName: null, paymentRef: null, status: "ready" });
  });

  it("works when the optional columns are absent", () => {
    const row = importPlan("email,displayName\na@x.se,Anna").rows[0];
    expect(row).toMatchObject({ status: "ready", email: "a@x.se", displayName: "Anna" });
  });

  it("flags name, email, roster name and payment reference problems", () => {
    const csv = [
      "displayName,email,rosterName,paymentRef",
      ",a@x.se,,", // 2 name empty
      `${"N".repeat(81)},b@x.se,,`, // 3 name long
      "Cee,,,", // 4 email empty
      "Dee,not-an-email,,", // 5 email invalid
      `Eve,e@x.se,${"R".repeat(41)},`, // 6 roster long
      "Fay,f@x.se,,ab", // 7 ref short
      "Gus,g@x.se,,BC_GUS", // 8 ref bad chars
      "Hal,h@x.se,,-BAD", // 9 ref bad start
    ].join("\n");
    const plan = importPlan(csv);
    expect(plan.rows.map((r) => r.status)).toEqual(Array(8).fill("error"));
    const text = plan.rows.map((r) => r.messages.join(" "));
    expect(text[0]).toMatch(/name/i);
    expect(text[1]).toMatch(/80/);
    expect(text[2]).toMatch(/email.*missing/i);
    expect(text[3]).toMatch(/email.*valid/i);
    expect(text[4]).toMatch(/40/);
    expect(text[5]).toMatch(/payment reference/i);
    expect(text[6]).toMatch(/payment reference/i);
    expect(text[7]).toMatch(/payment reference/i);
    expect(plan.counts).toMatchObject({ total: 8, error: 8, ready: 0 });
    expect(plan.canConfirm).toBe(false);
  });

  it("accepts the length limits exactly", () => {
    const ref = `A${"1".repeat(39)}`; // 40 chars
    const csv = `displayName,email,rosterName,paymentRef\n${"N".repeat(80)},a@x.se,${"R".repeat(40)},${ref}`;
    expect(importPlan(csv).rows[0]?.status).toBe("ready");
  });

  it("flags duplicates inside the file, pointing at the earlier line", () => {
    const plan = importPlan(
      "displayName,email,paymentRef\nA,a@x.se,BC-1\nB,A@X.se,BC-2\nC,c@x.se,bc-1",
    );
    expect(plan.rows.map((r) => r.status)).toEqual(["ready", "error", "error"]);
    expect(plan.rows[1]?.messages.join(" ")).toMatch(/already.*line 2/i);
    expect(plan.rows[2]?.messages.join(" ")).toMatch(/payment reference.*line 2/i);
  });

  it("marks emails already in the club as existing and leaves them out of the ready count", () => {
    const plan = importPlan("displayName,email\nAnna Again,ANNA@example.se\nNew Person,new@x.se");
    expect(plan.rows.map((r) => r.status)).toEqual(["existing", "ready"]);
    expect(plan.rows[0]?.messages.join(" ")).toMatch(/already a member/i);
    expect(plan.counts).toEqual({ total: 2, ready: 1, existing: 1, warning: 0, error: 0 });
    expect(plan.canConfirm).toBe(true);
  });

  it("cannot confirm when every row already exists", () => {
    const plan = importPlan("displayName,email\nAnna Again,anna@example.se");
    expect(plan.counts.existing).toBe(1);
    expect(plan.canConfirm).toBe(false);
  });

  it("blocks an email that belongs to an erased member", () => {
    const row = importPlan("displayName,email\nGone,gone@example.se").rows[0];
    expect(row?.status).toBe("error");
    expect(row?.messages.join(" ")).toMatch(/erased/i);
  });

  it("lets a real error win over already-a-member", () => {
    const row = importPlan(`displayName,email\n${"N".repeat(81)},anna@example.se`).rows[0];
    expect(row?.status).toBe("error");
  });
});

describe("charge rows", () => {
  it("resolves members by email (any case) and fills in their details", () => {
    const plan = chargePlan(
      "Email,Amount,Note\nANNA@example.se,450,Fall 2026 court fees\nerik@example.se,100,Late fee",
    );
    expect(plan.fileErrors).toEqual([]);
    expect(plan.rows[0]).toEqual({
      line: 2,
      status: "ready",
      messages: [],
      displayName: "Anna Berg",
      email: "anna@example.se",
      amountSek: 450,
      note: "Fall 2026 court fees",
      memberId: "mem_a",
      memberStatus: "active",
    });
    expect(plan.rows[1]).toMatchObject({ status: "warning", memberStatus: "inactive" });
    expect(plan.rows[1]?.messages.join(" ")).toMatch(/inactive/i);
  });

  it("accepts the amount aliases", () => {
    for (const h of ["amount", "amountKr", "kr", "Amount SEK", "amount_sek"]) {
      const plan = chargePlan(`email,${h},note\nanna@example.se,10,x`);
      expect(plan.fileErrors).toEqual([]);
      expect(plan.rows[0]?.amountSek).toBe(10);
    }
  });

  it("warns for pending members but still allows the charge", () => {
    const plan = chargePlan("email,amountSek,note\nsara@example.se,50,Courts");
    expect(plan.rows[0]?.status).toBe("warning");
    expect(plan.rows[0]?.messages.join(" ")).toMatch(/pending/i);
    expect(plan.counts).toMatchObject({ ready: 0, warning: 1, error: 0 });
    expect(plan.canConfirm).toBe(true);
    expect(plan.totalSek).toBe(50);
  });

  it("flags unknown, erased and own email", () => {
    const plan = chargePlan(
      [
        "email,amountSek,note",
        "nobody@example.se,10,x",
        "gone@example.se,10,x",
        "admin@club.se,10,x",
        ",10,x",
      ].join("\n"),
    );
    expect(plan.rows.map((r) => r.status)).toEqual(["error", "error", "error", "error"]);
    expect(plan.rows[0]?.messages.join(" ")).toMatch(/no member/i);
    expect(plan.rows[1]?.messages.join(" ")).toMatch(/erased/i);
    expect(plan.rows[2]?.messages.join(" ")).toMatch(/another admin must charge you/i);
    expect(plan.rows[3]?.messages.join(" ")).toMatch(/email.*missing/i);
  });

  it("flags amounts that are not whole kronor above zero", () => {
    const bad = ["120.50", "0", "-5", "1 200", "450 kr", "abc", "", "1234567890", "00"];
    const csv = ["email,amountSek,note", ...bad.map((a) => `anna@example.se,"${a}",n${a}`)].join(
      "\n",
    );
    const plan = chargePlan(csv);
    expect(plan.rows.map((r) => r.status)).toEqual(Array(bad.length).fill("error"));
    for (const r of plan.rows) expect(r.messages.join(" ")).toMatch(/whole.*kronor/i);
    expect(chargePlan("email,amountSek,note\nanna@example.se,999999999,n").rows[0]?.status).toBe(
      "ready",
    );
  });

  it("flags missing and over-long notes", () => {
    const plan = chargePlan(
      `email,amountSek,note\nanna@example.se,10,\nanna@example.se,10,${"n".repeat(501)}\nanna@example.se,10,${"n".repeat(500)}`,
    );
    expect(plan.rows.map((r) => r.status)).toEqual(["error", "error", "ready"]);
    expect(plan.rows[0]?.messages.join(" ")).toMatch(/note.*missing/i);
    expect(plan.rows[1]?.messages.join(" ")).toMatch(/500/);
  });

  it("flags exact duplicate rows (same email, amount and note) but not different notes", () => {
    const plan = chargePlan(
      [
        "email,amountSek,note",
        "anna@example.se,5,Fees",
        "ANNA@example.se,5,Fees",
        "anna@example.se,5,Fees again",
        "anna@example.se,6,Fees",
      ].join("\n"),
    );
    expect(plan.rows.map((r) => r.status)).toEqual(["ready", "error", "ready", "ready"]);
    expect(plan.rows[1]?.messages.join(" ")).toMatch(/duplicate.*line 2/i);
  });

  it("totals ready and warning rows only and computes counts and canConfirm", () => {
    const plan = chargePlan(
      [
        "email,amountSek,note",
        "anna@example.se,450,Fees", // ready
        "erik@example.se,100,Fees", // warning (inactive)
        "nobody@example.se,999,Fees", // error, not counted
      ].join("\n"),
    );
    expect(plan.totalSek).toBe(550);
    expect(plan.counts).toEqual({ total: 3, ready: 1, existing: 0, warning: 1, error: 1 });
    expect(plan.canConfirm).toBe(false);
    const fixed = chargePlan(
      "email,amountSek,note\nanna@example.se,450,Fees\nerik@example.se,100,Fees",
    );
    expect(fixed.canConfirm).toBe(true);
    expect(fixed.totalSek).toBe(550);
  });

  it("ignores members without an email when matching", () => {
    expect(chargePlan("email,amountSek,note\n,5,x").rows[0]?.memberId).toBeUndefined();
  });

  it("rejects a charges file with the import columns", () => {
    const plan = chargePlan("displayName,email\nA,a@x.se");
    expect(plan.fileErrors.join("\n")).toMatch(/unknown column.*displayName/i);
    expect(plan.fileErrors.join("\n")).toMatch(/missing.*amountSek.*note/i);
  });
});
