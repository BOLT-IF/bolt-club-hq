import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AdminReceiptView,
  ReceiptListItem,
  ReceiptPeriodOption,
  ReceiptPreview,
  ReceiptSnapshot,
} from "../../../../../domain/receipts/types";
import { configureApiClient } from "../../../../api/client";
import { installMemoryStorage } from "../../../../components/receipts/test-utils";
import { ToastProvider } from "../../../../components/ui/Toast";
import { FeatureFlagsProvider } from "../../../../lib/flags";
import { registeredFrontendRoutes } from "../../../registry";
import { AdminReceiptSheet } from "./AdminReceiptSheet";
import { AdminReceiptsPage } from "./AdminReceiptsPage";
import { IssueForMemberSheet } from "./IssueForMemberSheet";
import { describeAdminReceiptError, isFinalRefusal } from "./receiptsAdminApi";
import { ApiError } from "../../../../api/client";

const mockUsePreparedPdf = vi.fn();
const mockSavePdf = vi.fn();

vi.mock("../../../../lib/receipt-pdf/usePreparedPdf", () => ({
  usePreparedPdf: (...args: unknown[]) => mockUsePreparedPdf(...args) as unknown,
}));

vi.mock("../../../../lib/receipt-pdf/savePdf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../lib/receipt-pdf/savePdf")>();
  return {
    ...actual,
    savePdf: (...args: unknown[]) => mockSavePdf(...args) as unknown,
  };
});

function json(status: number, body: unknown, headers?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function setWideScreen(wide: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes("min-width: 768px") ? wide : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
      onchange: null,
    })),
  });
}

const activeItem: ReceiptListItem = {
  id: "rcpt_1",
  number: "20270001",
  periodLabel: "Vårtermin 2027",
  periodKind: "term",
  issuedOn: "2027-01-15",
  totalSek: 1200,
  status: "active",
  needsReview: false,
  memberId: "m1",
  memberName: "Anna Andersson",
  replacedById: null,
  replacedByNumber: null,
  voidReason: null,
};

const flaggedItem: ReceiptListItem = {
  id: "rcpt_2",
  number: "20270002",
  periodLabel: "Kalenderår 2027",
  periodKind: "calendar_year",
  issuedOn: "2027-01-16",
  totalSek: 300,
  status: "active",
  needsReview: true,
  memberId: "m2",
  memberName: "Bo Berg",
  replacedById: null,
  replacedByNumber: null,
  voidReason: null,
};

const activeView: AdminReceiptView = {
  id: "rcpt_1",
  number: "20270001",
  issuedOn: "2027-01-15",
  periodLabel: "Vårtermin 2027",
  payer: { name: "Anna Andersson", address: "Storgatan 1", personnummer: "19900101-0017" },
  recipient: {
    orgName: "BOLT Badminton",
    orgNr: "802400-0001",
    addressLine1: "Hallvägen 1",
    addressLine2: "111 22 Stockholm",
    email: "club@bolt.se",
    reference: "Kassör",
  },
  lines: [{ description: "Pass Spring 2027", unitPriceSek: 1200, quantity: 1, sumSek: 1200 }],
  totalSek: 1200,
  layoutVersion: 1,
  status: "active",
  memberId: "m1",
  memberName: "Anna Andersson",
  issuedByName: "Admin Clara",
  replacedById: null,
  replacedByNumber: null,
  voidReason: null,
  needsReview: false,
  stateHash: "sh_active",
  reviewDetail: [],
};

const flaggedView: AdminReceiptView = {
  ...activeView,
  id: "rcpt_2",
  number: "20270002",
  periodLabel: "Kalenderår 2027",
  memberId: "m2",
  memberName: "Bo Berg",
  payer: { name: "Bo Berg", address: null, personnummer: null },
  totalSek: 300,
  lines: [{ description: "Drop-in fees", unitPriceSek: 150, quantity: 2, sumSek: 300 }],
  needsReview: true,
  stateHash: "sh_flagged_1",
  reviewDetail: [
    {
      entryId: "over_cash",
      label: "Receipts exceed cash paid",
      was: "300 kr receipted",
      now: "200 kr paid",
    },
    {
      entryId: "led_1",
      label: "Pass Spring 2027",
      was: "1 200 kr paid",
      now: "reversed",
    },
  ],
};

const replacedView: AdminReceiptView = {
  ...activeView,
  id: "rcpt_old",
  number: "20270003",
  status: "replaced",
  replacedById: "rcpt_new",
  replacedByNumber: "20270009",
  stateHash: null,
  reviewDetail: [],
};

const voidedView: AdminReceiptView = {
  ...activeView,
  id: "rcpt_void",
  number: "20270004",
  status: "voided",
  voidReason: "Issued by mistake",
  stateHash: null,
  reviewDetail: [],
};

const snapshotCreated: ReceiptSnapshot = {
  id: "rcpt_created",
  number: "20270010",
  issuedOn: "2027-01-20",
  periodLabel: "Kalenderår 2027",
  payer: { name: "Bo Berg", address: "New St 5", personnummer: null },
  recipient: activeView.recipient,
  lines: [{ description: "Terminsavgift 2027", unitPriceSek: 120, quantity: 1, sumSek: 120 }],
  totalSek: 120,
  layoutVersion: 1,
  status: "active",
};

const periodOptions: ReceiptPeriodOption[] = [
  {
    ref: { kind: "term", key: "term_spring" },
    label: "Spring 2027",
    availableCount: 1,
    availableSek: 120,
    alreadyOnReceipts: [],
    excluded: { unpaidCount: 1, unpaidSek: 120, partlyPaidCount: 0 },
  },
  {
    ref: { kind: "calendar_year", key: "2027" },
    label: "2027",
    availableCount: 1,
    availableSek: 120,
    alreadyOnReceipts: [],
    excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
  },
];

const previewV1: ReceiptPreview = {
  ref: { kind: "calendar_year", key: "2027" },
  periodLabel: "Kalenderår 2027",
  lines: [{ description: "Terminsavgift 2027", unitPriceSek: 120, quantity: 1, sumSek: 120 }],
  totalSek: 120,
  previewHash: "hash_v1",
  alreadyOnReceipts: [],
  excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
  payerDefaults: { name: "Bo Berg" },
};

const previewV2: ReceiptPreview = {
  ...previewV1,
  lines: [{ description: "Terminsavgift 2027", unitPriceSek: 120, quantity: 2, sumSek: 240 }],
  totalSek: 240,
  previewHash: "hash_v2",
};

function renderWith(node: React.ReactNode, flags = { money: true, receipts: true }) {
  render(
    <FeatureFlagsProvider flags={flags}>
      <ToastProvider>{node}</ToastProvider>
    </FeatureFlagsProvider>,
  );
}

beforeEach(() => {
  installMemoryStorage();
  window.history.pushState({}, "", "/admin/money/receipts");
  window.localStorage.clear();
  setWideScreen(true);
  mockUsePreparedPdf.mockReset();
  mockUsePreparedPdf.mockReturnValue({
    status: "ready",
    bytes: new Uint8Array([37, 80, 68, 70]),
    filename: "kvitto-20270001-Anna-Andersson.pdf",
    retry: vi.fn(),
  });
  mockSavePdf.mockReset();
  mockSavePdf.mockResolvedValue("downloaded");
});

afterEach(() => {
  cleanup();
  configureApiClient({});
});

describe("admin receipts route & helpers", () => {
  it("registers /admin/money/receipts", () => {
    const paths = registeredFrontendRoutes().map((r) => r.path);
    expect(paths).toContain("/admin/money/receipts");
  });

  it("maps error codes and final refusal classification", () => {
    expect(
      describeAdminReceiptError(
        new ApiError(409, {
          error: "unprintable_text",
          message: "Ask an admin to rename the term.",
        }),
      ),
    ).toBe("Ask an admin to rename the term.");
    expect(describeAdminReceiptError(new ApiError(409, { error: "over_cash" }))).toMatch(/cash/i);
    expect(describeAdminReceiptError(new ApiError(409, { error: "preview_stale" }))).toBe(
      "This member's payments changed. We've refreshed the receipt.",
    );
    expect(
      describeAdminReceiptError(new ApiError(409, { error: "idempotency_key_payload_mismatch" })),
    ).toMatch(/different details/i);
    expect(isFinalRefusal(new ApiError(409, { error: "preview_stale" }))).toBe(true);
    expect(isFinalRefusal(new ApiError(409, { error: "idempotency_key_in_progress" }))).toBe(false);
    expect(isFinalRefusal(new ApiError(500, { error: "boom" }))).toBe(false);
  });
});

describe("AdminReceiptsPage", () => {
  it("defaults to Needs Review when needsReviewCount > 0 and searches by exact number", async () => {
    const requests: string[] = [];
    configureApiClient({
      fetch: vi.fn((input: string) => {
        const path = input.replace("/api/v1", "");
        requests.push(path);
        if (path === "/admin/receipts?status=all") {
          return Promise.resolve(
            json(200, { receipts: [flaggedItem, activeItem], needsReviewCount: 1 }),
          );
        }
        if (path.includes("q=20270001")) {
          return Promise.resolve(json(200, { receipts: [activeItem], needsReviewCount: 1 }));
        }
        return Promise.resolve(
          json(200, { receipts: [flaggedItem, activeItem], needsReviewCount: 1 }),
        );
      }),
    });

    renderWith(<AdminReceiptsPage />);
    const flaggedChip = await screen.findByRole("radio", { name: "Needs Review (1)" });
    expect((flaggedChip as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("20270002")).toBeTruthy();
    expect(screen.queryByText("20270001")).toBeNull();

    const search = screen.getByPlaceholderText("Search name or number");
    fireEvent.change(search, { target: { value: "20270001" } });
    await waitFor(() => {
      expect(requests.some((r) => r.includes("q=20270001"))).toBe(true);
    });
    expect(await screen.findByText("20270001")).toBeTruthy();
  });

  it("defaults to Active when needsReviewCount is 0 and shows Bulk Issue primary button on desktop", async () => {
    setWideScreen(true);
    configureApiClient({
      fetch: vi.fn(() =>
        Promise.resolve(json(200, { receipts: [activeItem], needsReviewCount: 0 })),
      ),
    });

    renderWith(<AdminReceiptsPage />);
    const activeChip = await screen.findByRole("radio", { name: "Active" });
    expect((activeChip as HTMLInputElement).checked).toBe(true);
    const bulkBtn = screen.getByRole("button", { name: "Bulk Issue" });
    expect(bulkBtn.className).toContain("bcq-btn--primary");
    fireEvent.click(bulkBtn);
    expect(window.location.pathname).toBe("/admin/money/receipts/bulk");
  });

  it("shows non-navigating Bulk Issue row with Copy Link on mobile", async () => {
    setWideScreen(false);
    configureApiClient({
      fetch: vi.fn(() =>
        Promise.resolve(json(200, { receipts: [activeItem], needsReviewCount: 0 })),
      ),
    });

    renderWith(<AdminReceiptsPage />);
    await screen.findByText("20270001");
    expect(screen.queryByRole("button", { name: "Bulk Issue" })).toBeNull();
    const rowTitle = screen.getByText("Bulk Issue");
    expect(screen.getByText("Open on a computer")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Copy Link/i })).toBeTruthy();
    expect(rowTitle.closest("a")).toBeNull();
    expect(rowTitle.closest("button")).toBeNull();
  });

  it("keeps filter chips interactive after initial load failure", async () => {
    const requests: string[] = [];
    let calls = 0;
    configureApiClient({
      fetch: vi.fn((input: string) => {
        const path = input.replace("/api/v1", "");
        requests.push(path);
        calls += 1;
        if (calls === 1) return Promise.resolve(json(500, { error: "boom" }));
        return Promise.resolve(json(200, { receipts: [activeItem], needsReviewCount: 0 }));
      }),
    });

    renderWith(<AdminReceiptsPage />);
    await screen.findByRole("button", { name: /try again/i });
    fireEvent.click(screen.getByRole("radio", { name: "Active" }));
    await waitFor(() => {
      expect(requests.some((r) => r.includes("status=active"))).toBe(true);
    });
    expect(await screen.findByText("20270001")).toBeTruthy();
  });

  it("retries initial load error with ?status=all and selects the default filter chip", async () => {
    let calls = 0;
    configureApiClient({
      fetch: vi.fn(() => {
        calls += 1;
        if (calls === 1) return Promise.resolve(json(500, { error: "boom" }));
        return Promise.resolve(
          json(200, { receipts: [flaggedItem, activeItem], needsReviewCount: 1 }),
        );
      }),
    });

    renderWith(<AdminReceiptsPage />);
    const retry = await screen.findByRole("button", { name: /try again/i });
    fireEvent.click(retry);
    const flaggedChip = await screen.findByRole("radio", { name: "Needs Review (1)" });
    expect((flaggedChip as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("20270002")).toBeTruthy();
  });
});

describe("AdminReceiptSheet", () => {
  it("prepares PDF for active receipt and exposes Fix Details & Void Receipt in overflow menu", async () => {
    renderWith(
      <AdminReceiptSheet
        open
        view={activeView}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onOpenReceipt={vi.fn()}
      />,
    );

    expect(mockUsePreparedPdf).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Issued By")).toBeTruthy();
    expect(screen.getByText("Admin Clara")).toBeTruthy();
    // Primary button is Download PDF (non-touch matchMedia mock)
    const dl = screen.getByRole("button", { name: /download pdf/i });
    fireEvent.click(dl);
    expect(mockSavePdf).toHaveBeenCalledTimes(1);
    // No duplicate Fix Details in footer
    expect(screen.queryByRole("button", { name: "Fix Details" })).toBeNull();

    // Open overflow menu
    fireEvent.click(screen.getByRole("button", { name: /receipt actions/i }));
    const sheet = await screen.findByRole("dialog", { name: "Receipt Actions" });
    expect(within(sheet).getByRole("button", { name: "Fix Details" })).toBeTruthy();
    expect(within(sheet).getByRole("button", { name: "Void Receipt" })).toBeTruthy();
  });

  it("never prepares PDF and hides actions for replaced receipt, while allowing jump to replacement", () => {
    const onOpenReceipt = vi.fn();
    renderWith(
      <AdminReceiptSheet
        open
        view={replacedView}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onOpenReceipt={onOpenReceipt}
      />,
    );

    expect(mockUsePreparedPdf).not.toHaveBeenCalled();
    expect(screen.getByText("Pass Spring 2027")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /save pdf|download pdf/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /fix details/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /receipt actions/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /replaced by 20270009/i }));
    expect(onOpenReceipt).toHaveBeenCalledWith("rcpt_new");
  });

  it("never prepares PDF and shows Voided: {reason} banner for voided receipt", () => {
    renderWith(
      <AdminReceiptSheet
        open
        view={voidedView}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onOpenReceipt={vi.fn()}
      />,
    );

    expect(mockUsePreparedPdf).not.toHaveBeenCalled();
    expect(screen.getByText("Pass Spring 2027")).toBeTruthy();
    expect(screen.getByText("Voided: Issued by mistake")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /save pdf|download pdf/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /fix details/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /receipt actions/i })).toBeNull();
  });

  it("omits trailing colon when voidReason is blank", () => {
    renderWith(
      <AdminReceiptSheet
        open
        view={{ ...voidedView, voidReason: "   " }}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onOpenReceipt={vi.fn()}
      />,
    );
    expect(screen.getByText("Voided", { selector: ".bcq-admin-rcpt-banner" })).toBeTruthy();
  });

  it("disables Keep As Is when over_cash is present and shows explanation", () => {
    renderWith(
      <AdminReceiptSheet
        open
        view={flaggedView}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onOpenReceipt={vi.fn()}
      />,
    );

    expect(screen.getByText("Payments Changed Since Issue")).toBeTruthy();
    expect(
      screen.getByText("Receipts exceed cash paid: was 300 kr receipted, now 200 kr paid"),
    ).toBeTruthy();
    expect(screen.getByText("Pass Spring 2027: was 1 200 kr paid, now reversed")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Keep As Is" }).disabled).toBe(
      true,
    );
    expect(screen.getByText(/can't be kept as is/i)).toBeTruthy();
  });

  it("sends stateHash on Keep As Is for non-over_cash review items and handles 409 not_active", async () => {
    const calls: { path: string; body: unknown; key: string | null }[] = [];
    let attempt = 0;
    const onClose = vi.fn();
    const onRefresh = vi.fn();
    const nonOverCashView: AdminReceiptView = {
      ...flaggedView,
      reviewDetail: [
        {
          entryId: "led_1",
          label: "Pass Spring 2027",
          was: "1 200 kr paid",
          now: "reversed",
        },
      ],
    };
    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const path = input.replace("/api/v1", "");
        const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ path, body, key: new Headers(init?.headers).get("Idempotency-Key") });
        attempt += 1;
        if (attempt === 1) return Promise.resolve(json(409, { error: "over_cash" }));
        if (attempt === 2) return Promise.resolve(json(409, { error: "review_state_changed" }));
        return Promise.resolve(json(409, { error: "not_active" }));
      }),
    });

    renderWith(
      <AdminReceiptSheet
        open
        view={nonOverCashView}
        onClose={onClose}
        onRefresh={onRefresh}
        onOpenReceipt={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Keep As Is" }));
    await waitFor(() => {
      expect(calls[0]?.path).toBe("/admin/receipts/rcpt_2/keep");
      expect(calls[0]?.body).toEqual({ stateHash: "sh_flagged_1" });
      expect(calls[0]?.key).toBeTruthy();
    });
    expect(await screen.findByText(/exceed the cash paid/i)).toBeTruthy();
    expect(onRefresh).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Keep As Is" }));
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(await screen.findByText(/changed again/i)).toBeTruthy();
    expect(onRefresh).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "Keep As Is" }));
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(onRefresh).toHaveBeenCalledTimes(3);
  });

  it("requires non-blank reason in void confirm dialog and calls void API", async () => {
    const calls: { path: string; body: unknown; key: string | null }[] = [];
    const onRefresh = vi.fn();
    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const path = input.replace("/api/v1", "");
        const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ path, body, key: new Headers(init?.headers).get("Idempotency-Key") });
        return Promise.resolve(json(200, { status: "voided" }));
      }),
    });

    renderWith(
      <AdminReceiptSheet
        open
        view={activeView}
        onClose={vi.fn()}
        onRefresh={onRefresh}
        onOpenReceipt={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /receipt actions/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Void Receipt" }));
    const confirmDialog = await screen.findByRole("dialog", { name: "Void Receipt 20270001?" });
    const voidBtn = within(confirmDialog).getByRole("button", { name: "Void Receipt" });
    expect(voidBtn.closest(".bcq-sheet__footer")).not.toBeNull();
    expect((voidBtn as HTMLButtonElement).disabled).toBe(true);

    const reasonInput = within(confirmDialog).getByLabelText(/reason/i);
    fireEvent.change(reasonInput, { target: { value: "   " } });
    expect((voidBtn as HTMLButtonElement).disabled).toBe(true);
    expect(calls).toHaveLength(0);

    fireEvent.change(reasonInput, { target: { value: "Wrong payer" } });
    expect((voidBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(voidBtn);
    await waitFor(() => {
      expect(calls[0]?.path).toBe("/admin/receipts/rcpt_1/void");
      expect(calls[0]?.body).toEqual({ reason: "Wrong payer" });
      expect(calls[0]?.key).toBeTruthy();
    });
    expect(onRefresh).toHaveBeenCalled();
  });

  it("handles 410 receipt_not_active replay on reissue by closing and refreshing", async () => {
    const onClose = vi.fn();
    const onRefresh = vi.fn();
    configureApiClient({
      fetch: vi.fn(() => Promise.resolve(json(410, { error: "receipt_not_active" }))),
    });

    renderWith(
      <AdminReceiptSheet
        open
        view={activeView}
        onClose={onClose}
        onRefresh={onRefresh}
        onOpenReceipt={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /receipt actions/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Fix Details" }));
    const reissueDialog = await screen.findByRole("dialog", { name: "Fix Receipt 20270001" });
    fireEvent.click(within(reissueDialog).getByRole("button", { name: "Reissue Receipt" }));

    expect(await screen.findByText("This receipt is no longer valid.")).toBeTruthy();
    expect(onClose).toHaveBeenCalled();
    expect(onRefresh).toHaveBeenCalled();
  });
});

describe("IssueForMemberSheet", () => {
  it("handles preview_stale without unmounting, shows toast and banner, rotates key, and swaps to ReceiptSheet on 201", async () => {
    let previewCalls = 0;
    let postCalls = 0;
    const postKeys: (string | null)[] = [];
    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const path = input.replace("/api/v1", "");
        if (path === "/admin/members/m2/receipts/periods") {
          return Promise.resolve(json(200, { periods: periodOptions }));
        }
        if (path.startsWith("/admin/members/m2/receipts/preview")) {
          previewCalls += 1;
          return Promise.resolve(json(200, previewCalls === 1 ? previewV1 : previewV2));
        }
        if (init?.method === "POST" && path === "/admin/members/m2/receipts") {
          postCalls += 1;
          postKeys.push(new Headers(init.headers).get("Idempotency-Key"));
          if (postCalls === 1) return Promise.resolve(json(409, { error: "preview_stale" }));
          return Promise.resolve(json(201, snapshotCreated));
        }
        return Promise.resolve(json(404, { error: "not_found" }));
      }),
    });

    window.localStorage.setItem(
      "bcq.receipt-payer.v1",
      JSON.stringify({ address: "Should Not Use", personnummer: "19900101-1234" }),
    );

    renderWith(<IssueForMemberSheet open memberId="m2" memberName="Bo Berg" onClose={vi.fn()} />);

    // Default tab is Term when any term is available
    const termTab = await screen.findByRole("radio", { name: "Term" });
    expect((termTab as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Spring 2027/ }));
    const issueDialog = await screen.findByRole("dialog", { name: "Receipt for Spring 2027" });
    // Admins keep editable Name and Line descriptions.
    expect(within(issueDialog).getByLabelText("Name")).toBeTruthy();
    expect(within(issueDialog).getByLabelText("Line 1 Description")).toBeTruthy();
    const addressInput = within(issueDialog).getByLabelText<HTMLTextAreaElement>(/address/i);
    expect(addressInput.value).toBe("");

    fireEvent.change(addressInput, { target: { value: "New St 5" } });
    fireEvent.click(within(issueDialog).getByRole("button", { name: "Issue Receipt" }));

    expect(
      await screen.findByText("This member's payments changed. We've refreshed the receipt."),
    ).toBeTruthy();
    expect(
      await within(issueDialog).findByText("Review the updated items, then try again."),
    ).toBeTruthy();
    await waitFor(() => {
      expect(previewCalls).toBe(2);
    });
    // Typed payer field preserved
    expect(within(issueDialog).getByLabelText<HTMLTextAreaElement>(/address/i).value).toBe(
      "New St 5",
    );

    // Retry issue -> 201 -> swaps to ReceiptSheet with prepared PDF
    fireEvent.click(within(issueDialog).getByRole("button", { name: "Issue Receipt" }));
    const receiptDialog = await screen.findByRole("dialog", { name: "Receipt 20270010" });
    expect(postKeys).toHaveLength(2);
    expect(postKeys[0]).toBeTruthy();
    expect(postKeys[1]).toBeTruthy();
    expect(postKeys[1]).not.toBe(postKeys[0]);
    expect(mockUsePreparedPdf).toHaveBeenCalledTimes(1);
    fireEvent.click(within(receiptDialog).getByRole("button", { name: /download pdf/i }));
    expect(mockSavePdf).toHaveBeenCalledTimes(1);
    // localStorage untouched
    expect(window.localStorage.getItem("bcq.receipt-payer.v1")).toBe(
      JSON.stringify({ address: "Should Not Use", personnummer: "19900101-1234" }),
    );
  });

  it("closes preview and reloads periods when re-preview after preview_stale returns nothing_to_receipt", async () => {
    let periodCalls = 0;
    let previewCalls = 0;
    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const path = input.replace("/api/v1", "");
        if (path === "/admin/members/m2/receipts/periods") {
          periodCalls += 1;
          return Promise.resolve(json(200, { periods: periodOptions }));
        }
        if (path.startsWith("/admin/members/m2/receipts/preview")) {
          previewCalls += 1;
          if (previewCalls === 1) return Promise.resolve(json(200, previewV1));
          return Promise.resolve(json(409, { error: "nothing_to_receipt" }));
        }
        if (init?.method === "POST" && path === "/admin/members/m2/receipts") {
          return Promise.resolve(json(409, { error: "preview_stale" }));
        }
        return Promise.resolve(json(404, { error: "not_found" }));
      }),
    });

    renderWith(<IssueForMemberSheet open memberId="m2" memberName="Bo Berg" onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /Spring 2027/ }));
    const issueDialog = await screen.findByRole("dialog", { name: "Receipt for Spring 2027" });
    fireEvent.click(within(issueDialog).getByRole("button", { name: "Issue Receipt" }));

    expect(await screen.findByRole("dialog", { name: "Receipt for Bo Berg" })).toBeTruthy();
    await waitFor(() => {
      expect(periodCalls).toBe(2);
    });
    expect(screen.getByText("There are no paid items left to put on a receipt.")).toBeTruthy();
  });

  it("closes sheet and toasts on 410 replay from issue", async () => {
    const onClose = vi.fn();
    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const path = input.replace("/api/v1", "");
        if (path === "/admin/members/m2/receipts/periods") {
          return Promise.resolve(json(200, { periods: periodOptions }));
        }
        if (path.startsWith("/admin/members/m2/receipts/preview")) {
          return Promise.resolve(json(200, previewV1));
        }
        if (init?.method === "POST" && path === "/admin/members/m2/receipts") {
          return Promise.resolve(json(410, { error: "receipt_not_active" }));
        }
        return Promise.resolve(json(404, { error: "not_found" }));
      }),
    });

    renderWith(<IssueForMemberSheet open memberId="m2" memberName="Bo Berg" onClose={onClose} />);
    fireEvent.click(await screen.findByRole("button", { name: /Spring 2027/ }));
    const issueDialog = await screen.findByRole("dialog", { name: "Receipt for Spring 2027" });
    fireEvent.click(within(issueDialog).getByRole("button", { name: "Issue Receipt" }));
    expect(await screen.findByText("This receipt is no longer valid.")).toBeTruthy();
    expect(onClose).toHaveBeenCalled();
  });

  it("hides Open Money link inside ExcludedNote when issuing from a member's ledger", async () => {
    configureApiClient({
      fetch: vi.fn((input: string) => {
        const path = input.replace("/api/v1", "");
        if (path === "/admin/members/m2/receipts/periods") {
          return Promise.resolve(json(200, { periods: periodOptions }));
        }
        return Promise.resolve(json(404, { error: "not_found" }));
      }),
    });

    renderWith(<IssueForMemberSheet open memberId="m2" memberName="Bo Berg" onClose={vi.fn()} />);
    await screen.findByRole("dialog", { name: "Receipt for Bo Berg" });
    fireEvent.click(screen.getByRole("radio", { name: "Term" }));
    expect(
      await screen.findByText("1 item isn't fully paid yet, so it can't go on a receipt."),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open Money" })).toBeNull();
  });
});
