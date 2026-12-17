/**
 * S12.5 tests first, items 1 and 2: the authorisation matrix for every route, and the
 * FLAG_RECEIPTS + FLAG_MONEY gate (404 on every route when either is off).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ReceiptSnapshot } from "../../domain/receipts/types";
import { createHarness, type Harness, type MemberRow } from "./test-fixtures";

type Role = "owner" | "other" | "admin" | "inactive" | "pending" | "anon";
const ROLES: readonly Role[] = ["owner", "other", "admin", "inactive", "pending", "anon"];

interface Cell {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  expect: Record<Role, number>;
}

describe("receipts authorisation (S12.5 item 1)", () => {
  let h: Harness;
  let who: Record<Role, MemberRow | null>;
  let ownerReceipt: ReceiptSnapshot;
  let inactiveReceipt: ReceiptSnapshot;

  beforeEach(async () => {
    h = await createHarness();
    const owner = await h.member({ displayName: "Owner Olle" });
    const other = await h.member({ displayName: "Other Otto" });
    const inactive = await h.member({ displayName: "Inactive Ines" });
    const pending = await h.member({ displayName: "Pending Per", status: "pending" });
    await h.paid(owner, [100, 200]);
    await h.paid(inactive, [150]);
    ownerReceipt = await h.issueOk(owner);
    inactiveReceipt = await h.issueOk(inactive);
    await h.setStatus(inactive, "inactive");
    who = { owner, other, admin: h.admin, inactive, pending, anon: null };
  });

  afterEach(async () => {
    await h.close();
  });

  const member = { owner: 0, other: 0, admin: 0, inactive: 0, pending: 403, anon: 401 };
  const adminOnly = { owner: 403, other: 403, admin: 0, inactive: 403, pending: 403, anon: 401 };
  const fill = (base: Record<Role, number>, ok: Partial<Record<Role, number>>) =>
    Object.fromEntries(ROLES.map((r) => [r, base[r] === 0 ? (ok[r] ?? 0) : base[r]])) as Record<
      Role,
      number
    >;

  function matrix(): Cell[] {
    const r = ownerReceipt.id;
    const o = who.owner?.id ?? "";
    return [
      { method: "GET", path: "/me/receipts", expect: fill(member, all(200)) },
      { method: "GET", path: "/me/receipts/periods", expect: fill(member, all(200)) },
      {
        method: "GET",
        path: "/me/receipts/preview?kind=calendar_year&key=2027",
        // Everything of the owner and the inactive member is already receipted.
        expect: fill(member, all(409)),
      },
      {
        method: "GET",
        path: "/me/receipts/preview?kind=bogus&key=1",
        expect: fill(member, all(400)),
      },
      { method: "POST", path: "/me/receipts", body: {}, expect: fill(member, all(400)) },
      {
        method: "GET",
        path: `/me/receipts/${r}`,
        // Another member's receipt is 404, admins included (can't probe ids).
        expect: fill(member, { owner: 200, other: 404, admin: 404, inactive: 404 }),
      },
      {
        method: "GET",
        path: `/me/receipts/${inactiveReceipt.id}`,
        expect: fill(member, { owner: 404, other: 404, admin: 404, inactive: 200 }),
      },
      {
        method: "POST",
        path: `/me/receipts/${r}/reissue`,
        body: {},
        expect: fill(member, { owner: 400, other: 404, admin: 404, inactive: 404 }),
      },
      {
        method: "GET",
        path: "/me/receipts/rcp_does_not_exist",
        expect: fill(member, all(404)),
      },
      { method: "GET", path: "/admin/receipts", expect: fill(adminOnly, { admin: 200 }) },
      { method: "GET", path: `/admin/receipts/${r}`, expect: fill(adminOnly, { admin: 200 }) },
      {
        method: "GET",
        path: "/admin/receipts/rcp_does_not_exist",
        expect: fill(adminOnly, { admin: 404 }),
      },
      {
        method: "GET",
        path: `/admin/members/${o}/receipts/periods`,
        expect: fill(adminOnly, { admin: 200 }),
      },
      {
        method: "GET",
        path: "/admin/members/mem_nobody/receipts/periods",
        expect: fill(adminOnly, { admin: 404 }),
      },
      {
        method: "GET",
        path: `/admin/members/${o}/receipts/preview?kind=calendar_year&key=2027`,
        expect: fill(adminOnly, { admin: 409 }),
      },
      {
        method: "GET",
        path: "/admin/members/mem_nobody/receipts/preview?kind=calendar_year&key=2027",
        expect: fill(adminOnly, { admin: 404 }),
      },
      {
        method: "POST",
        path: `/admin/members/${o}/receipts`,
        body: {},
        expect: fill(adminOnly, { admin: 400 }),
      },
      {
        method: "POST",
        path: "/admin/members/mem_nobody/receipts",
        body: {
          kind: "calendar_year",
          key: "2027",
          previewHash: "x",
          payer: { name: "N" },
          lineDescriptions: ["x"],
        },
        expect: fill(adminOnly, { admin: 404 }),
      },
      {
        method: "POST",
        path: `/admin/receipts/${r}/reissue`,
        body: {},
        expect: fill(adminOnly, { admin: 400 }),
      },
      {
        method: "POST",
        path: "/admin/receipts/rcp_nope/reissue",
        body: { payer: { name: "N" }, lineDescriptions: ["x"] },
        expect: fill(adminOnly, { admin: 404 }),
      },
      {
        method: "POST",
        path: `/admin/receipts/${r}/void`,
        body: {},
        expect: fill(adminOnly, { admin: 400 }),
      },
      {
        method: "POST",
        path: "/admin/receipts/rcp_nope/void",
        body: { reason: "x" },
        expect: fill(adminOnly, { admin: 404 }),
      },
      {
        method: "POST",
        path: `/admin/receipts/${r}/keep`,
        body: {},
        expect: fill(adminOnly, { admin: 400 }),
      },
      {
        method: "POST",
        path: "/admin/receipts/rcp_nope/keep",
        body: { stateHash: "x" },
        expect: fill(adminOnly, { admin: 404 }),
      },
    ];
  }

  function all(status: number): Partial<Record<Role, number>> {
    return { owner: status, other: status, admin: status, inactive: status };
  }

  it("every route × {member, other member, admin, inactive, pending, signed out}", async () => {
    const got: string[] = [];
    const want: string[] = [];
    for (const cell of matrix()) {
      for (const role of ROLES) {
        const res =
          cell.method === "GET"
            ? await h.get(cell.path, who[role])
            : await h.post(cell.path, cell.body, who[role]);
        got.push(`${role} ${cell.method} ${cell.path} → ${String(res.status)}`);
        want.push(`${role} ${cell.method} ${cell.path} → ${String(cell.expect[role])}`);
      }
    }
    expect(got).toEqual(want);
  });

  it("a member's list only ever holds their own receipts; an admin's /me list is their own", async () => {
    const own = await (
      await h.get("/me/receipts", who.owner)
    ).json<{ receipts: { id: string; memberId: string }[] }>();
    expect(own.receipts.map((r) => r.id)).toEqual([ownerReceipt.id]);
    const other = await (await h.get("/me/receipts", who.other)).json<{ receipts: unknown[] }>();
    expect(other.receipts).toEqual([]);
    const admin = await (await h.get("/me/receipts", who.admin)).json<{ receipts: unknown[] }>();
    expect(admin.receipts).toEqual([]);
  });

  it("an exited (inactive) member can still list, read and reissue their own receipts", async () => {
    const list = await (
      await h.get("/me/receipts", who.inactive)
    ).json<{ receipts: { id: string }[] }>();
    expect(list.receipts.map((r) => r.id)).toEqual([inactiveReceipt.id]);
    const res = await h.post(
      `/me/receipts/${inactiveReceipt.id}/reissue`,
      {
        payer: { name: "Ines Ny" },
        lineDescriptions: inactiveReceipt.lines.map((l) => l.description),
      },
      who.inactive,
    );
    expect(res.status).toBe(201);
  });

  it("another member can't reissue someone's receipt even with a valid body (404, nothing changes)", async () => {
    const body = {
      payer: { name: "Hijack" },
      lineDescriptions: ownerReceipt.lines.map((l) => l.description),
    };
    expect((await h.post(`/me/receipts/${ownerReceipt.id}/reissue`, body, who.other)).status).toBe(
      404,
    );
    expect((await h.post(`/me/receipts/${ownerReceipt.id}/reissue`, body, who.admin)).status).toBe(
      404,
    );
    expect((await h.receiptRow(ownerReceipt.id)).status).toBe("active");
  });

  it("every POST needs an Idempotency-Key", async () => {
    const res = await h.post("/me/receipts", {}, who.owner, null);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "idempotency_key_required" });
  });
});

describe("receipts feature flags (S12.5 item 2)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  const envs: [string, Record<string, string>][] = [
    ["FLAG_RECEIPTS off", { FLAG_RECEIPTS: "off", FLAG_MONEY: "on" }],
    ["FLAG_MONEY off", { FLAG_RECEIPTS: "on", FLAG_MONEY: "off" }],
    ["both unset", {}],
  ];

  it.each(envs)("%s → 404 on every route for members and admins", async (_n, flags) => {
    const env = { ENV: "test", ...flags } as unknown as Cloudflare.Env;
    const m = await h.member();
    await h.paid(m, [100]);
    const receipt = await h.issueOk(m);
    const routes: ["GET" | "POST", string][] = [
      ["GET", "/me/receipts"],
      ["GET", "/me/receipts/periods"],
      ["GET", "/me/receipts/preview?kind=calendar_year&key=2027"],
      ["POST", "/me/receipts"],
      ["GET", `/me/receipts/${receipt.id}`],
      ["POST", `/me/receipts/${receipt.id}/reissue`],
      ["GET", "/admin/receipts"],
      ["GET", `/admin/receipts/${receipt.id}`],
      ["GET", `/admin/members/${m.id}/receipts/periods`],
      ["GET", `/admin/members/${m.id}/receipts/preview?kind=calendar_year&key=2027`],
      ["POST", `/admin/members/${m.id}/receipts`],
      ["POST", `/admin/receipts/${receipt.id}/reissue`],
      ["POST", `/admin/receipts/${receipt.id}/void`],
      ["POST", `/admin/receipts/${receipt.id}/keep`],
    ];
    // Signed-out and pending callers are refused by the guard first (401/403), as on every
    // /api/v1 route; everyone the guard admits gets 404 while the area is off.
    for (const [method, path] of routes) {
      for (const caller of path.startsWith("/me/") ? [m, h.admin] : [h.admin]) {
        const res =
          method === "GET"
            ? await h.get(path, caller, env)
            : await h.post(path, {}, caller, undefined, env);
        expect(`${method} ${path} → ${String(res.status)}`).toBe(`${method} ${path} → 404`);
      }
    }
    const pending = await h.member({ status: "pending" });
    expect((await h.get("/me/receipts", null, env)).status).toBe(401);
    expect((await h.get("/me/receipts", pending, env)).status).toBe(403);
    // Nothing was written through the closed gate.
    expect((await h.receiptRow(receipt.id)).status).toBe("active");
  });
});
