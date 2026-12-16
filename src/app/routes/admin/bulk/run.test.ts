import { afterEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../../api/client";
import { buildPlan, type AdminMember, type Plan, type PlanRow } from "./plan";
import { chargeKey, runCharges, runImport, sha256Hex } from "./run";

const members: AdminMember[] = [
  { id: "mem_a", email: "anna@x.se", displayName: "Anna", status: "active" },
  { id: "mem_b", email: "bo@x.se", displayName: "Bo", status: "inactive" },
  { id: "mem_c", email: "cy@x.se", displayName: "Cy", status: "active" },
];

interface Call {
  method: string;
  url: string;
  key: string | null;
  body: unknown;
}

type Responder = (call: Call, index: number) => [number, unknown, boolean?] | Promise<never>;

function install(respond: Responder) {
  const calls: Call[] = [];
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      key: headers.get("Idempotency-Key"),
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
    };
    calls.push(call);
    const result = respond(call, calls.length - 1);
    if (result instanceof Promise) return result;
    const [status, body, replayed] = result;
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: {
          "content-type": "application/json",
          ...(replayed ? { "Idempotent-Replayed": "true" } : {}),
        },
      }),
    );
  });
  configureApiClient({ fetch: fetchMock, onUnauthorized: vi.fn() });
  return calls;
}

afterEach(() => {
  configureApiClient({});
});

const importPlan = (csv: string): Plan => buildPlan("import", csv, members, "mem_me");
const chargePlan = (csv: string): Plan => buildPlan("charges", csv, members, "mem_me");

describe("sha256Hex", () => {
  it("hashes to lowercase hex", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("runImport", () => {
  const csv =
    "displayName,email,rosterName,paymentRef\nNew One,new1@x.se,One,bc-one\nNew Two,new2@x.se,,";

  it("sends one POST with opening balance 0 and a stable content key", async () => {
    const calls = install(() => [
      200,
      {
        createdMembers: 2,
        existingMembers: 0,
        results: [
          { row: 0, email: "new1@x.se", memberAction: "created" },
          { row: 1, email: "new2@x.se", memberAction: "created" },
        ],
      },
    ]);
    const plan = importPlan(csv);
    const outcomes = await runImport(plan);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe("/api/v1/admin/members/import");
    expect(calls[0]?.body).toEqual({
      rows: [
        {
          displayName: "New One",
          email: "new1@x.se",
          rosterName: "One",
          paymentRef: "BC-ONE",
          openingBalanceSek: 0,
        },
        { displayName: "New Two", email: "new2@x.se", openingBalanceSek: 0 },
      ],
    });
    expect(calls[0]?.key).toMatch(/^bulk-import:[0-9a-f]{64}$/);
    expect(outcomes).toEqual([
      { line: 2, result: "done", message: "Imported" },
      { line: 3, result: "done", message: "Imported" },
    ]);

    await runImport(plan);
    expect(calls[1]?.key).toBe(calls[0]?.key);
  });

  it("does not send rows that are already members, and reports them as skipped", async () => {
    const calls = install(() => [
      200,
      {
        createdMembers: 1,
        existingMembers: 0,
        results: [{ row: 0, email: "new@x.se", memberAction: "created" }],
      },
    ]);
    const outcomes = await runImport(
      importPlan("displayName,email\nAnna Again,anna@x.se\nNew,new@x.se"),
    );
    expect((calls[0]?.body as { rows: unknown[] }).rows).toHaveLength(1);
    expect(outcomes).toEqual([
      { line: 2, result: "skipped", message: "Already a member" },
      { line: 3, result: "done", message: "Imported" },
    ]);
  });

  it("makes no request when there is nothing new to import", async () => {
    const calls = install(() => [500, {}]);
    const outcomes = await runImport(importPlan("displayName,email\nAnna Again,anna@x.se"));
    expect(calls).toEqual([]);
    expect(outcomes).toEqual([{ line: 2, result: "skipped", message: "Already a member" }]);
  });

  it("treats a replayed import as skipped for every row", async () => {
    install(() => [
      200,
      {
        createdMembers: 2,
        existingMembers: 0,
        results: [
          { row: 0, email: "new1@x.se", memberAction: "created" },
          { row: 1, email: "new2@x.se", memberAction: "created" },
        ],
      },
      true,
    ]);
    const outcomes = await runImport(importPlan(csv));
    expect(outcomes.map((o) => [o.result, o.message])).toEqual([
      ["skipped", "Already imported"],
      ["skipped", "Already imported"],
    ]);
  });

  it("maps a server-side existing member to skipped", async () => {
    install(() => [
      200,
      {
        createdMembers: 1,
        existingMembers: 1,
        results: [
          { row: 0, email: "new1@x.se", memberAction: "existing" },
          { row: 1, email: "new2@x.se", memberAction: "created" },
        ],
      },
    ]);
    const outcomes = await runImport(importPlan(csv));
    expect(outcomes.map((o) => o.result)).toEqual(["skipped", "done"]);
  });

  it("maps server row errors back to CSV lines and fails the rest as not imported", async () => {
    install(() => [
      400,
      {
        error: "invalid_import_rows",
        errors: [{ row: 1, field: "email", error: "invalid_email" }],
      },
    ]);
    const outcomes = await runImport(importPlan(csv));
    expect(outcomes).toEqual([
      {
        line: 2,
        result: "failed",
        message: "Nothing was imported because another row has a problem.",
      },
      { line: 3, result: "failed", message: "Email isn't a valid address." },
    ]);
  });

  it("explains an expired session", async () => {
    install(() => [401, { error: "unauthorized" }]);
    const outcomes = await runImport(importPlan(csv));
    expect(outcomes.every((o) => o.result === "failed")).toBe(true);
    expect(outcomes[0]?.message).toBe("Your session expired. Sign in and run the same file again.");
  });

  it("explains an erased member, a taken payment reference and a network failure", async () => {
    install(() => [409, { error: "member_erased" }]);
    expect((await runImport(importPlan(csv)))[0]?.message).toMatch(/erased/i);
    install(() => [409, { error: "payment_ref_taken" }]);
    expect((await runImport(importPlan(csv)))[0]?.message).toMatch(/payment reference/i);
    install(() => Promise.reject(new TypeError("offline")));
    const outcomes = await runImport(importPlan(csv));
    expect(outcomes.every((o) => o.result === "failed")).toBe(true);
    expect(outcomes[0]?.message).toMatch(/connection/i);
  });
});

describe("runCharges", () => {
  const csv =
    "email,amountSek,note\nanna@x.se,120,Fall courts\nbo@x.se,80,Fall courts\ncy@x.se,50,Fall courts";

  it("posts one keyed manual charge per row, in order, with progress", async () => {
    const calls = install((call) => [
      201,
      { entryId: "led_x", balanceSek: (call.body as { amountSek: number }).amountSek },
    ]);
    const progress: { done: number; total: number }[] = [];
    const outcomes = await runCharges(chargePlan(csv), (p) => progress.push({ ...p }));

    expect(calls.map((c) => [c.method, c.url])).toEqual(
      Array(3).fill(["POST", "/api/v1/admin/adjustments"]),
    );
    expect(calls.map((c) => c.body)).toEqual([
      { type: "charge", memberId: "mem_a", amountSek: 120, note: "Fall courts" },
      { type: "charge", memberId: "mem_b", amountSek: 80, note: "Fall courts" },
      { type: "charge", memberId: "mem_c", amountSek: 50, note: "Fall courts" },
    ]);
    expect(calls.map((c) => c.key)).toEqual([
      await chargeKey("mem_a", 120, "Fall courts"),
      await chargeKey("mem_b", 80, "Fall courts"),
      await chargeKey("mem_c", 50, "Fall courts"),
    ]);
    expect(calls[0]?.key).toMatch(/^bulk-charge:[0-9a-f]{64}$/);
    expect(outcomes).toEqual([
      { line: 2, result: "done", message: "Charged", balanceSek: 120 },
      { line: 3, result: "done", message: "Charged", balanceSek: 80 },
      { line: 4, result: "done", message: "Charged", balanceSek: 50 },
    ]);
    expect(progress).toEqual([
      { done: 0, total: 3 },
      { done: 1, total: 3 },
      { done: 2, total: 3 },
      { done: 3, total: 3 },
    ]);
  });

  it("changes the key when member, amount or note changes", async () => {
    const base = await chargeKey("mem_a", 120, "a");
    expect(await chargeKey("mem_a", 120, "a")).toBe(base);
    expect(await chargeKey("mem_a", 120, "b")).not.toBe(base);
    expect(await chargeKey("mem_a", 121, "a")).not.toBe(base);
    expect(await chargeKey("mem_b", 120, "a")).not.toBe(base);
  });

  it("maps a replayed charge to skipped", async () => {
    install((call, i) => [
      201,
      { entryId: "led_x", balanceSek: 10 },
      i === 1 && call.method === "POST",
    ]);
    const outcomes = await runCharges(chargePlan(csv), () => undefined);
    expect(outcomes.map((o) => [o.result, o.message])).toEqual([
      ["done", "Charged"],
      ["skipped", "Already charged"],
      ["done", "Charged"],
    ]);
    expect(outcomes[1]?.balanceSek).toBe(10);
  });

  it("continues past a failed row and describes the failure", async () => {
    const calls = install((_call, i) =>
      i === 1 ? [409, { error: "member_not_found" }] : [201, { entryId: "led_x", balanceSek: 1 }],
    );
    const outcomes = await runCharges(chargePlan(csv), () => undefined);
    expect(calls).toHaveLength(3);
    expect(outcomes.map((o) => o.result)).toEqual(["done", "failed", "done"]);
    expect(outcomes[1]?.message).toBe("That member no longer exists.");
  });

  it("uses a generic message for other failures, including network errors", async () => {
    install((_call, i) =>
      i === 0 ? [500, { error: "boom" }] : Promise.reject(new TypeError("offline")),
    );
    const outcomes = await runCharges(chargePlan(csv), () => undefined);
    expect(outcomes.map((o) => o.result)).toEqual(["failed", "failed", "failed"]);
    expect(outcomes[0]?.message).toBe("Couldn't save. Check your connection and try again.");
  });

  it("stops at a 401 and marks the remaining rows failed", async () => {
    const calls = install((_call, i) =>
      i === 0 ? [201, { entryId: "led_x", balanceSek: 1 }] : [401, { error: "unauthorized" }],
    );
    const outcomes = await runCharges(chargePlan(csv), () => undefined);
    expect(calls).toHaveLength(2);
    expect(outcomes.map((o) => o.result)).toEqual(["done", "failed", "failed"]);
    const expired = "Your session expired. Sign in and run the same file again.";
    expect(outcomes[1]?.message).toBe(expired);
    expect(outcomes[2]?.message).toBe(expired);
    expect(outcomes.map((o) => o.line)).toEqual([2, 3, 4]);
  });

  it("does not redirect to sign-in on 401 (the caller explains it)", async () => {
    install(() => [401, { error: "unauthorized" }]);
    const onUnauthorized = vi.fn();
    configureApiClient({
      fetch: () => Promise.resolve(new Response("{}", { status: 401 })),
      onUnauthorized,
    });
    await runCharges(chargePlan(csv), () => undefined);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("stops when aborted, leaving finished rows done and the rest failed for retry", async () => {
    const controller = new AbortController();
    const calls = install((_call, i) => {
      if (i === 0) controller.abort();
      return [201, { entryId: "led_x", balanceSek: 1 }];
    });
    const outcomes = await runCharges(chargePlan(csv), () => undefined, controller.signal);
    expect(calls).toHaveLength(1);
    expect(outcomes.map((o) => o.result)).toEqual(["done", "failed", "failed"]);
    expect(outcomes[1]?.message).toBe("Stopped before this row was charged.");
  });

  it("only charges ready and warning rows", async () => {
    const calls = install(() => [201, { entryId: "led_x", balanceSek: 1 }]);
    const plan = chargePlan(csv);
    const outcomes = await runCharges(
      {
        ...plan,
        rows: plan.rows.slice(0, 2).concat({ ...(plan.rows[2] as PlanRow), status: "error" }),
      },
      () => undefined,
    );
    expect(calls).toHaveLength(2);
    expect(outcomes).toHaveLength(2);
  });
});
