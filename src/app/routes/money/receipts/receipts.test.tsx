import { Suspense } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../../api/client";
import type {
  ReceiptListItem,
  ReceiptPeriodOption,
  ReceiptPreview,
  ReceiptSnapshot,
} from "../../../../domain/receipts/types";
import { REMEMBERED_PAYER_KEY } from "../../../components/receipts";
import { ToastProvider } from "../../../components/ui";
import { FeatureFlagsProvider } from "../../../lib/flags";
import { AuthProvider } from "../../../auth/AuthProvider";
import { registeredFrontendRoutes } from "../../registry";

const pdfMocks = vi.hoisted(() => ({
  usePreparedPdf: vi.fn(),
  savePdf: vi.fn(),
}));

const clerkMocks = vi.hoisted(() => ({
  signOut: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../../lib/receipt-pdf/usePreparedPdf", () => ({
  usePreparedPdf: (snapshot: ReceiptSnapshot) => pdfMocks.usePreparedPdf(snapshot) as unknown,
}));

vi.mock("../../../lib/receipt-pdf/savePdf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/receipt-pdf/savePdf")>();
  return {
    ...actual,
    savePdf: (bytes: Uint8Array, filename: string) => pdfMocks.savePdf(bytes, filename) as unknown,
  };
});

vi.mock("@clerk/react", () => ({
  ClerkProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useClerk: () => ({ signOut: clerkMocks.signOut }),
  useAuth: () => ({ isLoaded: true, isSignedIn: true, getToken: () => Promise.resolve("tok") }),
}));

vi.mock("../../../../sw/push-client", () => ({
  unsubscribePush: () => Promise.resolve(),
}));

vi.mock("../../../../sw/client", () => ({
  clearAppCaches: () => Promise.resolve(),
}));

import { SignOutPage } from "../../auth/SignOutPage";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const PERIODS: ReceiptPeriodOption[] = [
  {
    ref: { kind: "term", key: "term_spring_2027" },
    label: "Spring 2027",
    availableCount: 3,
    availableSek: 1440,
    alreadyOnReceipts: [],
    excluded: { unpaidCount: 1, unpaidSek: 120, partlyPaidCount: 0 },
  },
  {
    ref: { kind: "calendar_year", key: "2027" },
    label: "2027",
    availableCount: 2,
    availableSek: 1320,
    alreadyOnReceipts: [],
    excluded: { unpaidCount: 1, unpaidSek: 120, partlyPaidCount: 1 },
  },
  {
    ref: { kind: "calendar_year", key: "2026" },
    label: "2026",
    availableCount: 1,
    availableSek: 120,
    alreadyOnReceipts: [{ number: "20260001", count: 1 }],
    excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
  },
];

const PREVIEW: ReceiptPreview = {
  ref: { kind: "term", key: "term_spring_2027" },
  periodLabel: "Vårtermin 2027",
  lines: [
    {
      description: "Terminsavgift för badmintonspel, Vårtermin 2027",
      unitPriceSek: 1200,
      quantity: 1,
      sumSek: 1200,
    },
    {
      description: "Enstaka pass, Vårtermin 2027",
      unitPriceSek: 120,
      quantity: 1,
      sumSek: 120,
    },
  ],
  totalSek: 1320,
  previewHash: "hash_v1",
  alreadyOnReceipts: [{ number: "20260001", count: 1 }],
  excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
  payerDefaults: { name: "Anna Andersson" },
};

const ACTIVE_LIST_ITEM: ReceiptListItem = {
  id: "r_active",
  number: "20270001",
  periodLabel: "Vårtermin 2027",
  periodKind: "term",
  issuedOn: "2027-01-20",
  totalSek: 1200,
  status: "active",
  needsReview: false,
  memberId: "m1",
  memberName: "Anna Andersson",
  replacedById: null,
  replacedByNumber: null,
  voidReason: null,
};

const REPLACED_LIST_ITEM: ReceiptListItem = {
  id: "r_old",
  number: "20260002",
  periodLabel: "Hösttermin 2026",
  periodKind: "term",
  issuedOn: "2026-11-10",
  totalSek: 960,
  status: "replaced",
  needsReview: false,
  memberId: "m1",
  memberName: "Anna Andersson",
  replacedById: "r_active",
  replacedByNumber: "20270001",
  voidReason: null,
};

const VOIDED_LIST_ITEM: ReceiptListItem = {
  id: "r_void",
  number: "20260003",
  periodLabel: "Hösttermin 2026",
  periodKind: "term",
  issuedOn: "2026-11-12",
  totalSek: 120,
  status: "voided",
  needsReview: false,
  memberId: "m1",
  memberName: "Anna Andersson",
  replacedById: null,
  replacedByNumber: null,
  voidReason: "Duplicate entry",
};

const SNAPSHOT: ReceiptSnapshot = {
  id: "r_active",
  number: "20270001",
  issuedOn: "2027-01-20",
  periodLabel: "Vårtermin 2027",
  payer: { name: "Anna Andersson", address: "Storgatan 1", personnummer: "19900101-1239" },
  recipient: {
    orgName: "BOLT IF",
    orgNr: "802400-0001",
    addressLine1: "Hallvägen 1",
    addressLine2: "111 22 Stockholm",
    email: "info@bolt.se",
    reference: "Kassör",
  },
  lines: [
    {
      description: "Terminsavgift för badmintonspel, Vårtermin 2027",
      unitPriceSek: 1200,
      quantity: 1,
      sumSek: 1200,
    },
  ],
  totalSek: 1200,
  layoutVersion: 1,
  status: "active",
};

const NEW_SNAPSHOT: ReceiptSnapshot = {
  ...SNAPSHOT,
  id: "r_new",
  number: "20270002",
  periodLabel: "Kalenderår 2027",
  totalSek: 1320,
  lines: PREVIEW.lines,
};

function renderReceipts(
  flags: Readonly<Record<string, boolean>> = { money: true, receipts: true },
  flagsLoaded = true,
) {
  const route = registeredFrontendRoutes().find((r) => r.path === "/money/receipts");
  expect(route).toBeDefined();
  const Component = route!.component;
  return render(
    <FeatureFlagsProvider flags={flags} loaded={flagsLoaded}>
      <ToastProvider>
        <Suspense fallback={null}>
          <Component />
        </Suspense>
      </ToastProvider>
    </FeatureFlagsProvider>,
  );
}

function setMatchMedia(coarse: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: coarse && query.includes("pointer: coarse"),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
      onchange: null,
    }),
  });
}

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => {
      data.clear();
    },
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

describe("member receipts screen (/money/receipts)", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/money/receipts");
    Object.defineProperty(window, "localStorage", { value: memoryStorage(), configurable: true });
    setMatchMedia(false);
    Object.defineProperty(window.navigator, "onLine", { value: true, configurable: true });
    pdfMocks.usePreparedPdf.mockReset();
    pdfMocks.usePreparedPdf.mockReturnValue({
      status: "ready",
      bytes: new Uint8Array([37, 80, 68, 70]),
      filename: "kvitto-20270002-Anna-Andersson.pdf",
      retry: vi.fn(),
    });
    pdfMocks.savePdf.mockReset();
    pdfMocks.savePdf.mockResolvedValue("downloaded");
    clerkMocks.signOut.mockReset();
    clerkMocks.signOut.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    configureApiClient({});
    window.localStorage.clear();
  });

  it("registers /money/receipts and stays gated when money or receipts flag is off", async () => {
    const fetchMock = vi.fn();
    configureApiClient({ fetch: fetchMock });
    renderReceipts({ money: true, receipts: false });
    expect(
      await screen.findByText("Receipts are not switched on yet.", {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();

    cleanup();
    renderReceipts({ money: false, receipts: true });
    expect(await screen.findByText("Receipts are not switched on yet.")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("loads periods and receipts, defaults to Term when available, sums ExcludedNote without kr, and never calls usePreparedPdf on list view", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods: PERIODS }));
      if (url === "/api/v1/me/receipts") {
        return Promise.resolve(
          json({ receipts: [ACTIVE_LIST_ITEM, REPLACED_LIST_ITEM, VOIDED_LIST_ITEM] }),
        );
      }
      return Promise.resolve(json({ error: "unexpected" }, 500));
    });
    configureApiClient({ fetch: fetchMock });
    renderReceipts();

    expect(await screen.findByText("Get a Receipt")).toBeTruthy();
    expect(screen.getByText("Your Receipts")).toBeTruthy();
    // Term radio is default because it has availableCount > 0; Club Year is not offered.
    const termRadio = screen.getByRole<HTMLInputElement>("radio", { name: "Term" });
    expect(termRadio.checked).toBe(true);
    expect(screen.queryByRole("radio", { name: "Club Year" })).toBeNull();

    // ExcludedNote on Term: 1 item singular, no kronor.
    expect(
      screen.getByText("1 item isn't fully paid yet, so it can't go on a receipt."),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Money" }).getAttribute("href")).toBe("/money");
    const noteEl = screen.getByText(/isn't fully paid yet/);
    expect(noteEl.textContent).not.toMatch(/kr/);

    // Switching to Calendar Year sums unpaid + partly paid across Calendar Year periods: (1+1) + (0+0) = 2.
    fireEvent.click(screen.getByRole("radio", { name: "Calendar Year" }));
    expect(
      screen.getByText("2 items aren't fully paid yet, so they can't go on a receipt."),
    ).toBeTruthy();

    // PDF engine hook must NOT be called just from viewing the receipts list.
    expect(pdfMocks.usePreparedPdf).not.toHaveBeenCalled();
  });

  it("falls back to Calendar Year when Term has no available items but Calendar Year does", async () => {
    const periods: ReceiptPeriodOption[] = [
      {
        ref: { kind: "term", key: "t1" },
        label: "Spring 2027",
        availableCount: 0,
        availableSek: 0,
        alreadyOnReceipts: [],
        excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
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
    configureApiClient({
      fetch: (url: string) => {
        if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods }));
        if (url === "/api/v1/me/receipts") return Promise.resolve(json({ receipts: [] }));
        return Promise.resolve(json({}, 500));
      },
    });
    renderReceipts();
    await screen.findByText("Get a Receipt");
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Calendar Year" }).checked).toBe(
      true,
    );
  });

  it("issues a receipt end-to-end with locked profile name and read-only lines, swaps to ActiveReceiptSheet, calls savePdf synchronously and toasts Saved on download", async () => {
    setMatchMedia(true);
    let capturedBody: Record<string, unknown> | null = null;
    let capturedKey: string | null = null;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/v1/me")
        return Promise.resolve(json({ id: "m1", displayName: "Anna Andersson" }));
      if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods: PERIODS }));
      if (url === "/api/v1/me/receipts" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(json({ receipts: [] }));
      }
      if (url === "/api/v1/me/receipts/preview?kind=term&key=term_spring_2027") {
        return Promise.resolve(json(PREVIEW));
      }
      if (url === "/api/v1/me/receipts" && init?.method === "POST") {
        capturedKey = new Headers(init.headers).get("Idempotency-Key");
        capturedBody = JSON.parse(typeof init.body === "string" ? init.body : "{}") as Record<
          string,
          unknown
        >;
        return Promise.resolve(json(NEW_SNAPSHOT, 201));
      }
      return Promise.resolve(json({ error: "unexpected" }, 500));
    });
    configureApiClient({ fetch: fetchMock });
    renderReceipts();

    const row = await screen.findByRole("button", { name: /Spring 2027/ });
    fireEvent.click(row);
    const dialog = await screen.findByRole("dialog", { name: "Receipt for Spring 2027" });
    // Member cannot edit payer name or line descriptions.
    expect(within(dialog).queryByLabelText("Name")).toBeNull();
    expect(within(dialog).queryByLabelText("Line 1 Description")).toBeNull();
    expect(within(dialog).getByText("Anna Andersson")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Address"), {
      target: { value: "Storgatan 10\n111 22 Stockholm" },
    });
    fireEvent.change(within(dialog).getByLabelText("Personnummer"), {
      target: { value: "19900101-1239" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Issue Receipt" }));

    const receiptDialog = await screen.findByRole("dialog", { name: "Receipt 20270002" });
    expect(capturedKey).toBeTruthy();
    expect(capturedBody).toEqual({
      kind: "term",
      key: "term_spring_2027",
      previewHash: "hash_v1",
      payer: {
        address: "Storgatan 10\n111 22 Stockholm",
        personnummer: "19900101-1239",
      },
    });
    expect(pdfMocks.usePreparedPdf).toHaveBeenCalledWith(NEW_SNAPSHOT);

    // Touch device shows Save PDF; calls savePdf synchronously inside click handler.
    const saveBtn = within(receiptDialog).getByRole("button", { name: "Save PDF" });
    fireEvent.click(saveBtn);
    expect(pdfMocks.savePdf).toHaveBeenCalledTimes(1);
    expect(pdfMocks.savePdf).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      "kvitto-20270002-Anna-Andersson.pdf",
    );
    expect(await screen.findByText("Saved")).toBeTruthy();
  });

  it("handles preview_stale by refreshing preview, keeping typed address & personnummer, and not writing remembered payer", async () => {
    let previewCalls = 0;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/v1/me")
        return Promise.resolve(json({ id: "m1", displayName: "Anna Andersson" }));
      if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods: PERIODS }));
      if (url === "/api/v1/me/receipts" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(json({ receipts: [] }));
      }
      if (url === "/api/v1/me/receipts/preview?kind=term&key=term_spring_2027") {
        previewCalls += 1;
        return Promise.resolve(
          json({
            ...PREVIEW,
            previewHash: previewCalls === 1 ? "hash_v1" : "hash_v2",
            totalSek: previewCalls === 1 ? 1320 : 1440,
          }),
        );
      }
      if (url === "/api/v1/me/receipts" && init?.method === "POST") {
        return Promise.resolve(json({ error: "preview_stale" }, 409));
      }
      return Promise.resolve(json({ error: "unexpected" }, 500));
    });
    configureApiClient({ fetch: fetchMock });
    renderReceipts();

    fireEvent.click(await screen.findByRole("button", { name: /Spring 2027/ }));
    const dialog = await screen.findByRole("dialog", { name: "Receipt for Spring 2027" });
    const addressInput = within(dialog).getByLabelText<HTMLTextAreaElement>("Address");
    const pnrInput = within(dialog).getByLabelText<HTMLInputElement>("Personnummer");
    fireEvent.change(addressInput, { target: { value: "Nya gatan 5" } });
    fireEvent.change(pnrInput, { target: { value: "19900101-1239" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Issue Receipt" }));

    expect(
      await screen.findByText("Your payments changed. We've refreshed the receipt."),
    ).toBeTruthy();
    expect(
      await within(dialog).findByText("Review the updated items, then try again."),
    ).toBeTruthy();
    await waitFor(() => {
      expect(previewCalls).toBe(2);
    });
    // Sheet stays mounted with typed values intact.
    expect(within(dialog).getByLabelText<HTMLTextAreaElement>("Address").value).toBe("Nya gatan 5");
    expect(within(dialog).getByLabelText<HTMLInputElement>("Personnummer").value).toBe(
      "19900101-1239",
    );
    // Remembered payer must NOT be written on failure.
    expect(window.localStorage.getItem(REMEMBERED_PAYER_KEY)).toBeNull();
  });

  it("reissues an active receipt with updated address (lines and name locked) and swaps to the new snapshot", async () => {
    let reissueBody: Record<string, unknown> | null = null;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/v1/me")
        return Promise.resolve(json({ id: "m1", displayName: "Anna Updated" }));
      if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods: PERIODS }));
      if (url === "/api/v1/me/receipts")
        return Promise.resolve(json({ receipts: [ACTIVE_LIST_ITEM] }));
      if (url === "/api/v1/me/receipts/r_active") return Promise.resolve(json(SNAPSHOT));
      if (url === "/api/v1/me/receipts/r_active/reissue" && init?.method === "POST") {
        reissueBody = JSON.parse(typeof init.body === "string" ? init.body : "{}") as Record<
          string,
          unknown
        >;
        return Promise.resolve(json({ ...SNAPSHOT, id: "r_reissued", number: "20270009" }, 201));
      }
      return Promise.resolve(json({ error: "unexpected" }, 500));
    });
    configureApiClient({ fetch: fetchMock });
    renderReceipts();

    fireEvent.click(await screen.findByRole("button", { name: /20270001/ }));
    const sheet = await screen.findByRole("dialog", { name: "Receipt 20270001" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Fix Details" }));

    const fixSheet = await screen.findByRole("dialog", { name: "Fix Receipt 20270001" });
    // Shows current profile name read-only; no editable Name or line description fields.
    expect(within(fixSheet).getByText("Anna Updated")).toBeTruthy();
    expect(within(fixSheet).queryByLabelText("Name")).toBeNull();
    expect(within(fixSheet).queryByLabelText("Line 1 Description")).toBeNull();
    fireEvent.change(within(fixSheet).getByLabelText("Address"), {
      target: { value: "Ny gata 9" },
    });
    fireEvent.click(within(fixSheet).getByRole("button", { name: "Reissue Receipt" }));

    await screen.findByRole("dialog", { name: "Receipt 20270009" });
    expect(reissueBody).toEqual({
      payer: {
        address: "Ny gata 9",
        personnummer: "19900101-1239",
      },
    });
  });

  it("renders Past Receipts rows without Save buttons; replaced opens replacement and voided is inert", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods: PERIODS }));
      if (url === "/api/v1/me/receipts") {
        return Promise.resolve(
          json({ receipts: [ACTIVE_LIST_ITEM, REPLACED_LIST_ITEM, VOIDED_LIST_ITEM] }),
        );
      }
      if (url === "/api/v1/me/receipts/r_active") return Promise.resolve(json(SNAPSHOT));
      return Promise.resolve(json({ error: "unexpected" }, 500));
    });
    configureApiClient({ fetch: fetchMock });
    renderReceipts();

    const toggle = await screen.findByRole("button", { name: /Past Receipts \(2\)/ });
    fireEvent.click(toggle);

    // No Save/Download buttons in the list.
    expect(screen.queryByRole("button", { name: /Save PDF|Download PDF/i })).toBeNull();
    // Voided row is inert (not a button).
    expect(screen.queryByRole("button", { name: /20260003/ })).toBeNull();
    expect(screen.getByText("20260003")).toBeTruthy();

    // Replaced row opens the new receipt.
    fireEvent.click(screen.getByRole("button", { name: /20260002/ }));
    expect(await screen.findByRole("dialog", { name: "Receipt 20270001" })).toBeTruthy();
  });

  it("handles 410 on GET /me/receipts/:id by closing sheet, showing toast, and refreshing lists", async () => {
    let listCalls = 0;
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods: PERIODS }));
      if (url === "/api/v1/me/receipts") {
        listCalls += 1;
        return Promise.resolve(json({ receipts: [ACTIVE_LIST_ITEM] }));
      }
      if (url === "/api/v1/me/receipts/r_active") {
        return Promise.resolve(json({ error: "receipt_not_active", status: "voided" }, 410));
      }
      return Promise.resolve(json({ error: "unexpected" }, 500));
    });
    configureApiClient({ fetch: fetchMock });
    renderReceipts();

    fireEvent.click(await screen.findByRole("button", { name: /20270001/ }));
    expect(await screen.findByText("This receipt is no longer valid.")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => {
      expect(listCalls).toBe(2);
    });
  });

  it("handles 410 on POST /me/receipts replay by closing sheet, showing toast, refreshing lists, and not writing remembered payer", async () => {
    let listCalls = 0;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/v1/me") return Promise.resolve(json({ id: "m1" }));
      if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods: PERIODS }));
      if (url === "/api/v1/me/receipts" && (!init?.method || init.method === "GET")) {
        listCalls += 1;
        return Promise.resolve(json({ receipts: [] }));
      }
      if (url === "/api/v1/me/receipts/preview?kind=term&key=term_spring_2027") {
        return Promise.resolve(json(PREVIEW));
      }
      if (url === "/api/v1/me/receipts" && init?.method === "POST") {
        return Promise.resolve(json({ error: "receipt_not_active", status: "voided" }, 410));
      }
      return Promise.resolve(json({ error: "unexpected" }, 500));
    });
    configureApiClient({ fetch: fetchMock });
    renderReceipts();

    fireEvent.click(await screen.findByRole("button", { name: /Spring 2027/ }));
    const dialog = await screen.findByRole("dialog", { name: "Receipt for Spring 2027" });
    fireEvent.change(within(dialog).getByLabelText("Address"), {
      target: { value: "Storgatan 1" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Issue Receipt" }));

    expect(await screen.findByText("This receipt is no longer valid.")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(listCalls).toBe(2);
    });
    expect(window.localStorage.getItem(REMEMBERED_PAYER_KEY)).toBeNull();
  });

  it("shows toast and closes sheet when re-preview after preview_stale returns nothing_to_receipt", async () => {
    let previewCalls = 0;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/v1/me") return Promise.resolve(json({ id: "m1" }));
      if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods: PERIODS }));
      if (url === "/api/v1/me/receipts" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(json({ receipts: [] }));
      }
      if (url === "/api/v1/me/receipts/preview?kind=term&key=term_spring_2027") {
        previewCalls += 1;
        return previewCalls === 1
          ? Promise.resolve(json(PREVIEW))
          : Promise.resolve(json({ error: "nothing_to_receipt" }, 409));
      }
      if (url === "/api/v1/me/receipts" && init?.method === "POST") {
        return Promise.resolve(json({ error: "preview_stale" }, 409));
      }
      return Promise.resolve(json({ error: "unexpected" }, 500));
    });
    configureApiClient({ fetch: fetchMock });
    renderReceipts();

    fireEvent.click(await screen.findByRole("button", { name: /Spring 2027/ }));
    const dialog = await screen.findByRole("dialog", { name: "Receipt for Spring 2027" });
    fireEvent.change(within(dialog).getByLabelText("Address"), {
      target: { value: "Storgatan 1" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Issue Receipt" }));

    expect(
      await screen.findByText("Nothing is ready to receipt for this period right now."),
    ).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(window.localStorage.getItem(REMEMBERED_PAYER_KEY)).toBeNull();
  });

  it("handles 409 not_active on reissue by closing sheets, showing toast, and refreshing lists", async () => {
    let listCalls = 0;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/v1/me") return Promise.resolve(json({ id: "m1" }));
      if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods: PERIODS }));
      if (url === "/api/v1/me/receipts") {
        listCalls += 1;
        return Promise.resolve(json({ receipts: [ACTIVE_LIST_ITEM] }));
      }
      if (url === "/api/v1/me/receipts/r_active") return Promise.resolve(json(SNAPSHOT));
      if (url === "/api/v1/me/receipts/r_active/reissue" && init?.method === "POST") {
        return Promise.resolve(json({ error: "not_active" }, 409));
      }
      return Promise.resolve(json({ error: "unexpected" }, 500));
    });
    configureApiClient({ fetch: fetchMock });
    renderReceipts();

    fireEvent.click(await screen.findByRole("button", { name: /20270001/ }));
    const sheet = await screen.findByRole("dialog", { name: "Receipt 20270001" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Fix Details" }));
    const fixSheet = await screen.findByRole("dialog", { name: "Fix Receipt 20270001" });
    fireEvent.click(within(fixSheet).getByRole("button", { name: "Reissue Receipt" }));

    expect(await screen.findByText("This receipt is no longer valid.")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(listCalls).toBe(2);
    });
  });

  it("reissues with rememberPayer={false} so stored defaults are never overwritten", async () => {
    window.localStorage.setItem(
      REMEMBERED_PAYER_KEY,
      JSON.stringify({ memberId: "m1", address: "Keep Me", personnummer: "19900101-1239" }),
    );
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/v1/me") return Promise.resolve(json({ id: "m1" }));
      if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods: PERIODS }));
      if (url === "/api/v1/me/receipts")
        return Promise.resolve(json({ receipts: [ACTIVE_LIST_ITEM] }));
      if (url === "/api/v1/me/receipts/r_active") return Promise.resolve(json(SNAPSHOT));
      if (url === "/api/v1/me/receipts/r_active/reissue" && init?.method === "POST") {
        return Promise.resolve(json({ ...SNAPSHOT, id: "r_reissued", number: "20270009" }, 201));
      }
      return Promise.resolve(json({ error: "unexpected" }, 500));
    });
    configureApiClient({ fetch: fetchMock });
    renderReceipts();

    fireEvent.click(await screen.findByRole("button", { name: /20270001/ }));
    const sheet = await screen.findByRole("dialog", { name: "Receipt 20270001" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Fix Details" }));
    const fixSheet = await screen.findByRole("dialog", { name: "Fix Receipt 20270001" });
    expect(within(fixSheet).queryByRole("switch", { name: /Remember/i })).toBeNull();
    fireEvent.click(within(fixSheet).getByRole("button", { name: "Reissue Receipt" }));
    await screen.findByRole("dialog", { name: "Receipt 20270009" });
    expect(JSON.parse(window.localStorage.getItem(REMEMBERED_PAYER_KEY) ?? "null")).toEqual({
      memberId: "m1",
      address: "Keep Me",
      personnummer: "19900101-1239",
    });
  });

  it("handles 410 on POST /me/receipts/:id/reissue replay by closing sheets, showing toast, and refreshing lists", async () => {
    let listCalls = 0;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/v1/me") return Promise.resolve(json({ id: "m1" }));
      if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods: PERIODS }));
      if (url === "/api/v1/me/receipts") {
        listCalls += 1;
        return Promise.resolve(json({ receipts: [ACTIVE_LIST_ITEM] }));
      }
      if (url === "/api/v1/me/receipts/r_active") return Promise.resolve(json(SNAPSHOT));
      if (url === "/api/v1/me/receipts/r_active/reissue" && init?.method === "POST") {
        return Promise.resolve(json({ error: "receipt_not_active", status: "replaced" }, 410));
      }
      return Promise.resolve(json({ error: "unexpected" }, 500));
    });
    configureApiClient({ fetch: fetchMock });
    renderReceipts();

    fireEvent.click(await screen.findByRole("button", { name: /20270001/ }));
    const sheet = await screen.findByRole("dialog", { name: "Receipt 20270001" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Fix Details" }));
    const fixSheet = await screen.findByRole("dialog", { name: "Fix Receipt 20270001" });
    fireEvent.click(within(fixSheet).getByRole("button", { name: "Reissue Receipt" }));

    expect(await screen.findByText("This receipt is no longer valid.")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(listCalls).toBe(2);
    });
  });

  it("renders over_cash and server unprintable_text message errors clearly", async () => {
    const serverMsg =
      "The club's receipt details can't be printed. An admin can fix them in Settings under Receipt Details.";
    let mode: "preview_unprintable" | "over_cash" = "preview_unprintable";
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/v1/me") return Promise.resolve(json({ id: "m1" }));
      if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods: PERIODS }));
      if (url === "/api/v1/me/receipts" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(json({ receipts: [] }));
      }
      if (url === "/api/v1/me/receipts/preview?kind=term&key=term_spring_2027") {
        return mode === "preview_unprintable"
          ? Promise.resolve(
              json(
                { error: "unprintable_text", field: "recipient.orgName", message: serverMsg },
                409,
              ),
            )
          : Promise.resolve(json(PREVIEW));
      }
      if (url === "/api/v1/me/receipts" && init?.method === "POST") {
        return Promise.resolve(json({ error: "over_cash" }, 409));
      }
      return Promise.resolve(json({ error: "unexpected" }, 500));
    });
    configureApiClient({ fetch: fetchMock });
    renderReceipts();

    fireEvent.click(await screen.findByRole("button", { name: /Spring 2027/ }));
    expect(await screen.findByText(serverMsg)).toBeTruthy();

    mode = "over_cash";
    fireEvent.click(screen.getByRole("button", { name: /Spring 2027/ }));
    const dialog = await screen.findByRole("dialog", { name: "Receipt for Spring 2027" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Issue Receipt" }));
    expect(
      await within(dialog).findByText(
        "Your active receipts already cover everything you've paid in cash.",
      ),
    ).toBeTruthy();
  });

  it("shows honest offline ErrorState with Try Again retry and recovers when online", async () => {
    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    let fail = true;
    configureApiClient({
      fetch: (url: string) => {
        if (fail) return Promise.reject(new TypeError("Failed to fetch"));
        if (url === "/api/v1/me/receipts/periods")
          return Promise.resolve(json({ periods: PERIODS }));
        if (url === "/api/v1/me/receipts") return Promise.resolve(json({ receipts: [] }));
        return Promise.resolve(json({}, 500));
      },
    });
    renderReceipts();

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Couldn't load receipts")).toBeTruthy();
    expect(within(alert).getByText(/offline/i)).toBeTruthy();

    fail = false;
    Object.defineProperty(window.navigator, "onLine", { value: true, configurable: true });
    fireEvent.click(within(alert).getByRole("button", { name: "Try Again" }));
    expect(await screen.findByText("Get a Receipt")).toBeTruthy();
  });

  it("rotates Idempotency-Key after final 4xx refusal and keeps it across 5xx retries", async () => {
    const keys: string[] = [];
    let attempt = 0;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/v1/me") return Promise.resolve(json({ id: "m1" }));
      if (url === "/api/v1/me/receipts/periods") return Promise.resolve(json({ periods: PERIODS }));
      if (url === "/api/v1/me/receipts" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(json({ receipts: [] }));
      }
      if (url === "/api/v1/me/receipts/preview?kind=term&key=term_spring_2027") {
        return Promise.resolve(json(PREVIEW));
      }
      if (url === "/api/v1/me/receipts" && init?.method === "POST") {
        keys.push(new Headers(init.headers).get("Idempotency-Key") ?? "");
        attempt += 1;
        if (attempt === 1) return Promise.resolve(json({ error: "boom" }, 500));
        if (attempt === 2) return Promise.resolve(json({ error: "over_cash" }, 409));
        return Promise.resolve(json(NEW_SNAPSHOT, 201));
      }
      return Promise.resolve(json({ error: "unexpected" }, 500));
    });
    configureApiClient({ fetch: fetchMock });
    renderReceipts();

    fireEvent.click(await screen.findByRole("button", { name: /Spring 2027/ }));
    const dialog = await screen.findByRole("dialog", { name: "Receipt for Spring 2027" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Issue Receipt" }));
    await within(dialog).findByRole("alert");

    // 5xx retry keeps the same key.
    fireEvent.click(within(dialog).getByRole("button", { name: "Issue Receipt" }));
    await within(dialog).findByText(
      "Your active receipts already cover everything you've paid in cash.",
    );
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);

    // Final 4xx (over_cash) rotates the key for the next attempt.
    fireEvent.click(within(dialog).getByRole("button", { name: "Issue Receipt" }));
    await screen.findByRole("dialog", { name: "Receipt 20270002" });
    expect(keys[2]).toBeTruthy();
    expect(keys[2]).not.toBe(keys[1]);
  });

  it("SignOutPage clears bcq.receipt-payer.v1 even when serviceWorker and caches are absent", async () => {
    window.localStorage.setItem(
      REMEMBERED_PAYER_KEY,
      JSON.stringify({ address: "Storgatan 1", personnummer: "19900101-1239" }),
    );
    const hadSw = "serviceWorker" in navigator;
    const origSw = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    const hadCaches = "caches" in window;
    const origCaches = Object.getOwnPropertyDescriptor(window, "caches");
    if (hadSw) {
      Reflect.deleteProperty(navigator, "serviceWorker");
    }
    if (hadCaches) {
      Reflect.deleteProperty(window, "caches");
    }
    try {
      render(
        <AuthProvider publishableKey="pk_test_abc">
          <SignOutPage />
        </AuthProvider>,
      );
      await waitFor(() => {
        expect(window.localStorage.getItem(REMEMBERED_PAYER_KEY)).toBeNull();
      });
    } finally {
      if (origSw) Object.defineProperty(navigator, "serviceWorker", origSw);
      if (origCaches) Object.defineProperty(window, "caches", origCaches);
    }
  });
});
