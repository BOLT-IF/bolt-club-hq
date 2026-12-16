import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../../api/client";
import { ToastProvider } from "../../../components/ui/Toast";
import { registeredFrontendRoutes } from "../../registry";
import { BulkPage } from "./BulkPage";

const MEMBERS = [
  { id: "mem_admin", email: "admin@boltif.eu", displayName: "Admin User", status: "active" },
  { id: "m_anna", email: "anna@example.se", displayName: "Anna Berg", status: "active" },
  { id: "m_erik", email: "erik@example.se", displayName: "Erik Lindqvist", status: "active" },
  { id: "m_sara", email: "sara@example.se", displayName: "Sara Nilsson", status: "inactive" },
];

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly key: string | null;
}

type Responder = (call: Call) => Response | undefined;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function mockApi(respond: Responder = () => undefined): Call[] {
  const calls: Call[] = [];
  configureApiClient({
    fetch: vi.fn((input: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const call: Call = {
        method: init?.method ?? "GET",
        path: input.replace("/api/v1", ""),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        key: headers.get("Idempotency-Key"),
      };
      calls.push(call);
      const custom = respond(call);
      if (custom) return Promise.resolve(custom);
      if (call.path === "/me")
        return Promise.resolve(json(200, { id: "mem_admin", role: "admin" }));
      if (call.path === "/admin/members") return Promise.resolve(json(200, { members: MEMBERS }));
      if (call.path === "/admin/adjustments") {
        return Promise.resolve(json(201, { entryId: "led_1", balanceSek: 450 }));
      }
      return Promise.resolve(json(404, { error: "not_found" }));
    }),
  });
  return calls;
}

function setWide(wide: boolean) {
  window.matchMedia = vi.fn((query: string) => ({
    matches: query.includes("min-width") ? wide : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
}

function renderPage() {
  return render(
    <ToastProvider>
      <BulkPage />
    </ToastProvider>,
  );
}

function paste(text: string) {
  fireEvent.click(screen.getByRole("button", { name: "Paste CSV Instead" }));
  fireEvent.change(screen.getByLabelText("CSV Text"), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
}

function switchTo(name: "Import Members" | "Add Charges") {
  fireEvent.click(screen.getByRole("tab", { name }));
}

beforeEach(() => {
  setWide(true);
});

afterEach(() => {
  cleanup();
  configureApiClient({});
});

describe("Bulk Actions route", () => {
  it("is registered at /admin/bulk", () => {
    expect(registeredFrontendRoutes().some((r) => r.path === "/admin/bulk")).toBe(true);
  });
});

describe("BulkPage on narrow screens", () => {
  it("asks the admin to open the page on a computer, with a Copy Link button", () => {
    setWide(false);
    mockApi();
    renderPage();

    expect(screen.getByRole("heading", { level: 1, name: "Bulk Actions" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Open on a Computer" })).toBeTruthy();
    expect(screen.getByText(/they need a bigger screen/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Copy Link/ })).toBeTruthy();
    expect(screen.queryByRole("tablist")).toBeNull();
  });
});

describe("BulkPage upload step", () => {
  it("shows the CSV format table for Import Members, then for Add Charges", () => {
    mockApi();
    renderPage();

    expect(screen.getByRole("tab", { name: "Import Members" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    const format = screen.getByRole("table", { name: /CSV columns/ });
    expect(within(format).getByText("displayName")).toBeTruthy();
    expect(within(format).getByText("paymentRef")).toBeTruthy();
    expect(within(format).getAllByText("Required")).toHaveLength(2);
    expect(within(format).getAllByText("Optional")).toHaveLength(2);
    expect(screen.getByText("Existing members are left unchanged.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Download Template/ }).getAttribute("download")).toBe(
      "bolt-import-members-template.csv",
    );

    switchTo("Add Charges");
    const charges = screen.getByRole("table", { name: /CSV columns/ });
    expect(within(charges).getByText("amountSek")).toBeTruthy();
    expect(within(charges).getAllByText("Required")).toHaveLength(3);
    expect(screen.getByText("Members are matched by email.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Download Template/ }).getAttribute("download")).toBe(
      "bolt-add-charges-template.csv",
    );
  });

  it("shows file-level problems in an error card and stays on the upload step", async () => {
    mockApi();
    renderPage();
    switchTo("Add Charges");
    paste("emial,amountSek,note\nanna@example.se,450,Fall fees\n");

    const card = await screen.findByRole("alert");
    expect(within(card).getByText("Unknown column: emial.")).toBeTruthy();
    expect(within(card).getByText(/Allowed columns: email, amountSek, note/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Charge/ })).toBeNull();
    expect(screen.getByRole("table", { name: /CSV columns/ })).toBeTruthy();
  });

  it("reads an uploaded file straight into Review", async () => {
    mockApi();
    renderPage();
    switchTo("Add Charges");
    const file = new File(["email,amountSek,note\nanna@example.se,450,Fall fees\n"], "fees.csv", {
      type: "text/csv",
    });
    fireEvent.change(screen.getByLabelText("Choose File"), { target: { files: [file] } });

    expect(await screen.findByText("fees.csv")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Charge 450 kr" })).toBeTruthy();
  });

  it("refuses a file that isn't a CSV with a plain explanation", async () => {
    mockApi();
    renderPage();
    const file = new File(["PK"], "members.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    fireEvent.change(screen.getByLabelText("Choose File"), { target: { files: [file] } });

    const card = await screen.findByRole("alert");
    expect(within(card).getByText(/Save it as CSV/)).toBeTruthy();
  });
});

describe("BulkPage review step", () => {
  it("shows row errors, defaults to the Errors filter and blocks confirm", async () => {
    mockApi();
    renderPage();
    switchTo("Add Charges");
    paste(
      [
        "email,amountSek,note",
        "anna@example.se,450,Fall fees",
        "nobody@example.se,450,Fall fees",
        "erik@example.se,450 kr,Fall fees",
      ].join("\n"),
    );

    await screen.findByText("Pasted CSV");
    expect(screen.getByText("2 rows need fixing before you can continue.")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Errors (2)" })).toHaveProperty("checked", true);
    expect(screen.getByText("No member has this email.")).toBeTruthy();
    expect(screen.queryByText("Anna Berg")).toBeNull();
    const confirm = screen.getByRole("button", { name: /^Charge/ });
    expect(confirm).toHaveProperty("disabled", true);

    fireEvent.click(screen.getByRole("radio", { name: "All (3)" }));
    expect(screen.getByText("Anna Berg")).toBeTruthy();
  });

  it("says in plain words when everyone in an import file is already a member", async () => {
    mockApi();
    renderPage();
    paste("displayName,email\nAnna Berg,anna@example.se\nErik Lindqvist,erik@example.se\n");

    expect(
      await screen.findByText("Everyone in this file is already a member. Nothing to import."),
    ).toBeTruthy();
    expect(screen.getAllByText("Already a Member")).toHaveLength(2);
    expect(screen.getByRole("radio", { name: "Already Members (2)" })).toBeTruthy();
    const primary = screen.getByRole("button", { name: "Import Members" });
    expect(primary).toHaveProperty("disabled", true);
    expect(primary.className).toContain("bcq-btn--primary");
    expect(screen.queryByText(/rows? needs? fixing/)).toBeNull();
  });

  it("asks before switching mode when a file is loaded", async () => {
    mockApi();
    renderPage();
    paste("displayName,email\nJohan Ek,johan@example.se\n");
    await screen.findByText("Pasted CSV");

    switchTo("Add Charges");
    const dialog = screen.getByRole("dialog", { name: "Switch to Add Charges?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Switch" }));

    expect(screen.getByRole("tab", { name: "Add Charges" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(screen.queryByText("Pasted CSV")).toBeNull();
    expect(screen.getByRole("table", { name: /CSV columns/ })).toBeTruthy();
  });
});

describe("BulkPage running and results", () => {
  it("charges after confirm and shows the results with Already Charged rows", async () => {
    const calls = mockApi((call) =>
      call.method === "POST" &&
      call.path === "/admin/adjustments" &&
      (call.body as { memberId: string }).memberId === "m_erik"
        ? json(201, { entryId: "led_2", balanceSek: 450 }, { "Idempotent-Replayed": "true" })
        : undefined,
    );
    renderPage();
    switchTo("Add Charges");
    paste("email,amountSek,note\nanna@example.se,450,Fall fees\nerik@example.se,450,Fall fees\n");

    await screen.findByText("Ready to charge 2 members 900 kr in total.");
    fireEvent.click(screen.getByRole("button", { name: "Charge 900 kr" }));
    const dialog = screen.getByRole("dialog", { name: "Charge 2 Members?" });
    expect(within(dialog).getByText(/900 kr in total/)).toBeTruthy();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Charge Members" }));

    expect(await screen.findByRole("heading", { name: "1 Member Charged" })).toBeTruthy();
    expect(screen.getAllByText("Already Charged").length).toBeGreaterThan(0);
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts.every((c) => c.key?.startsWith("bulk-charge:"))).toBe(true);
    expect(screen.getByRole("radio", { name: "Already Charged (1)" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "View Balances" }).className).toContain(
      "bcq-btn--primary",
    );
    expect(screen.getByRole("button", { name: "Start Over" }).className).toContain(
      "bcq-btn--tonal",
    );
    expect(screen.queryByRole("button", { name: "Retry Failed" })).toBeNull();
  });

  it("imports after confirm with a zero opening balance", async () => {
    const calls = mockApi((call) =>
      call.path === "/admin/members/import"
        ? json(200, {
            createdMembers: 2,
            existingMembers: 0,
            results: [
              { row: 0, email: "johan@example.se", memberAction: "created" },
              { row: 1, email: "maja@example.se", memberAction: "created" },
            ],
          })
        : undefined,
    );
    renderPage();
    paste(
      [
        "displayName,email",
        "Johan Ek,johan@example.se",
        "Maja Holm,maja@example.se",
        "Anna Berg,anna@example.se",
      ].join("\n"),
    );

    await screen.findByText("Ready to import 2 new members.");
    fireEvent.click(screen.getByRole("button", { name: "Import 2 Members" }));
    const dialog = screen.getByRole("dialog", { name: "Import 2 Members?" });
    expect(within(dialog).getByText(/1 existing member is left unchanged/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Import" }));

    expect(await screen.findByRole("heading", { name: "2 Members Imported" })).toBeTruthy();
    const post = calls.find((c) => c.path === "/admin/members/import");
    const rows = (post?.body as { rows: Array<{ openingBalanceSek: number }> }).rows;
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.openingBalanceSek === 0)).toBe(true);
    expect(screen.getByRole("link", { name: /View Members/ })).toBeTruthy();
  });

  it("shows which import row the server refused, with Nothing was imported on the others", async () => {
    let refuse = true;
    const calls = mockApi((call) => {
      if (call.path !== "/admin/members/import") return undefined;
      if (refuse) {
        return json(400, {
          error: "invalid_import_rows",
          errors: [{ row: 1, field: "paymentRef", error: "duplicate_payment_ref" }],
        });
      }
      return json(200, {
        createdMembers: 3,
        existingMembers: 0,
        results: [0, 1, 2].map((row) => ({
          row,
          email: `x${String(row)}`,
          memberAction: "created",
        })),
      });
    });
    renderPage();
    paste(
      [
        "displayName,email,paymentRef",
        "Johan Ek,johan@example.se,BC-JOHAN",
        "Maja Holm,maja@example.se,BC-MAJA",
        "Oskar Lund,oskar@example.se,",
        "Anna Berg,anna@example.se,",
      ].join("\n"),
    );
    await screen.findByText("Ready to import 3 new members.");
    fireEvent.click(screen.getByRole("button", { name: "Import 3 Members" }));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Import 3 Members?" })).getByRole("button", {
        name: "Import",
      }),
    );

    expect(await screen.findByRole("heading", { name: "Nothing Imported" })).toBeTruthy();
    expect(screen.getByText(/The import is all or nothing/)).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Failed (3)" })).toHaveProperty("checked", true);
    expect(screen.getByText("Payment reference appears more than once in the file.")).toBeTruthy();
    expect(
      screen.getAllByText("Nothing was imported because another row has a problem."),
    ).toHaveLength(2);
    fireEvent.click(screen.getByRole("radio", { name: "All (4)" }));
    expect(screen.getAllByText("Already a Member")).toHaveLength(1);
    expect(screen.getByRole("radio", { name: "Already Members (1)" })).toBeTruthy();

    const retry = screen.getByRole("button", { name: "Retry Failed" });
    expect(retry.className).toContain("bcq-btn--primary");
    expect(screen.getByRole("link", { name: "View Members" }).className).toContain(
      "bcq-btn--tonal",
    );
    refuse = false;
    fireEvent.click(retry);
    expect(await screen.findByRole("heading", { name: "3 Members Imported" })).toBeTruthy();
    const imports = calls.filter((c) => c.path === "/admin/members/import");
    expect(imports).toHaveLength(2);
    expect((imports[1]?.body as { rows: unknown[] }).rows).toHaveLength(3);
  });

  it("retries only the failed rows", async () => {
    let failErik = true;
    const calls = mockApi((call) => {
      if (call.method !== "POST") return undefined;
      const { memberId } = call.body as { memberId: string };
      if (memberId === "m_erik" && failErik) return json(500, { error: "boom" });
      return undefined;
    });
    renderPage();
    switchTo("Add Charges");
    paste("email,amountSek,note\nanna@example.se,450,Fall fees\nerik@example.se,300,Fall fees\n");
    await screen.findByText("Pasted CSV");
    fireEvent.click(screen.getByRole("button", { name: "Charge 750 kr" }));
    fireEvent.click(screen.getByRole("button", { name: "Charge Members" }));

    expect(await screen.findByRole("heading", { name: "1 Charged, 1 Failed" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Failed (1)" })).toHaveProperty("checked", true);
    expect(screen.getByRole("button", { name: "Retry Failed" }).className).toContain(
      "bcq-btn--primary",
    );
    expect(screen.getByRole("link", { name: "View Balances" }).className).toContain(
      "bcq-btn--tonal",
    );

    failErik = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry Failed" }));
    expect(await screen.findByRole("heading", { name: "2 Members Charged" })).toBeTruthy();
    const erikPosts = calls.filter(
      (c) => c.method === "POST" && (c.body as { memberId: string }).memberId === "m_erik",
    );
    const annaPosts = calls.filter(
      (c) => c.method === "POST" && (c.body as { memberId: string }).memberId === "m_anna",
    );
    expect(erikPosts).toHaveLength(2);
    expect(annaPosts).toHaveLength(1);
  });

  it("offers Sign In instead of Retry Failed when the session expired", async () => {
    mockApi((call) => (call.method === "POST" ? json(401, { error: "unauthorized" }) : undefined));
    renderPage();
    switchTo("Add Charges");
    paste("email,amountSek,note\nanna@example.se,450,Fall fees\n");
    await screen.findByText("Pasted CSV");
    fireEvent.click(screen.getByRole("button", { name: "Charge 450 kr" }));
    fireEvent.click(screen.getByRole("button", { name: "Charge Members" }));

    await waitFor(() => {
      expect(
        screen.getAllByText("Your session expired. Sign in and run the same file again.").length,
      ).toBeGreaterThan(0);
    });
    expect(screen.getByRole("button", { name: "Sign In" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry Failed" })).toBeNull();
  });

  it("starts over from the results", async () => {
    mockApi();
    renderPage();
    switchTo("Add Charges");
    paste("email,amountSek,note\nanna@example.se,450,Fall fees\n");
    await screen.findByText("Pasted CSV");
    fireEvent.click(screen.getByRole("button", { name: "Charge 450 kr" }));
    fireEvent.click(screen.getByRole("button", { name: "Charge Members" }));
    await screen.findByRole("heading", { name: "1 Member Charged" });

    fireEvent.click(screen.getByRole("button", { name: "Start Over" }));
    expect(screen.getByRole("table", { name: /CSV columns/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Add Charges" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });
});
