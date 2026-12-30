import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ReceiptListItem,
  ReceiptPreview,
  ReceiptSnapshot,
} from "../../../../../../domain/receipts/types";
import { configureApiClient } from "../../../../../api/client";
import { ToastProvider } from "../../../../../components/ui/Toast";
import { FeatureFlagsProvider } from "../../../../../lib/flags";
import { receiptFilename } from "../../../../../lib/receipt-pdf/filename";
import { registeredFrontendRoutes } from "../../../../registry";
import { BulkReceiptsPage } from "./BulkReceiptsPage";

const mockDrawReceiptPdf = vi.fn<(snapshot: ReceiptSnapshot) => Promise<Uint8Array>>();

vi.mock("../../../../../lib/receipt-pdf/draw", () => ({
  drawReceiptPdf: (snapshot: ReceiptSnapshot) => mockDrawReceiptPdf(snapshot),
}));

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

const TERMS = [
  {
    id: "t_spring_27",
    name: "Spring Term",
    startsOn: "2027-01-17",
    endsOn: "2027-05-16",
    season: "spring",
    clubYear: 2026,
    status: "open",
  },
  {
    id: "t_fall_26",
    name: "Fall Term",
    startsOn: "2026-08-20",
    endsOn: "2026-12-15",
    season: "fall",
    clubYear: 2026,
    status: "closed",
  },
];

const MEMBERS = [
  { id: "m1", displayName: "Anna Andersson", email: "anna@example.com", status: "active" },
  { id: "m2", displayName: "Bo Berg", email: "bo@example.com", status: "active" },
  { id: "m3", displayName: "Carin Carlsson", email: "carin@example.com", status: "active" },
  { id: "m4", displayName: "David Dahl", email: "david@example.com", status: "active" },
  { id: "m5", displayName: "Erased Person", email: "erased@example.com", status: "erased" },
];

const RECIPIENT = {
  orgName: "BOLT IF",
  orgNr: "802500-1234",
  addressLine1: "Testgatan 1",
  addressLine2: "111 22 Stockholm",
  email: "info@bolt.se",
  reference: "Kassör",
};

function makePreview(
  memberId: string,
  name: string,
  totalSek: number,
  hash = "h1",
): ReceiptPreview {
  return {
    ref: { kind: "term", key: "t_spring_27" },
    periodLabel: "Vårtermin 2027",
    lines: [
      { description: "Terminsavgift", unitPriceSek: totalSek, quantity: 1, sumSek: totalSek },
    ],
    totalSek,
    previewHash: `${hash}-${memberId}`,
    alreadyOnReceipts: [],
    excluded: { unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 },
    payerDefaults: { name },
  };
}

function makeSnapshot(
  memberId: string,
  name: string,
  number: string,
  totalSek: number,
  address: string | null = null,
  personnummer: string | null = null,
): ReceiptSnapshot {
  return {
    id: `rcp_${memberId}`,
    number,
    issuedOn: "2027-02-01",
    periodLabel: "Vårtermin 2027",
    payer: { name, address, personnummer },
    recipient: RECIPIENT,
    lines: [
      { description: "Terminsavgift", unitPriceSek: totalSek, quantity: 1, sumSek: totalSek },
    ],
    totalSek,
    layoutVersion: 1,
    status: "active",
  };
}

function renderPage(flags = { money: true, receipts: true }) {
  return render(
    <FeatureFlagsProvider flags={flags}>
      <ToastProvider>
        <BulkReceiptsPage />
      </ToastProvider>
    </FeatureFlagsProvider>,
  );
}

beforeEach(() => {
  setWideScreen(true);
  mockDrawReceiptPdf.mockReset();
  mockDrawReceiptPdf.mockImplementation((snapshot) =>
    Promise.resolve(new TextEncoder().encode(`%PDF-1.4 ${snapshot.number} ${snapshot.payer.name}`)),
  );
});

afterEach(() => {
  cleanup();
  configureApiClient({});
  vi.restoreAllMocks();
});

describe("BulkReceiptsPage", () => {
  it("registers /admin/money/receipts/bulk route", () => {
    expect(registeredFrontendRoutes().some((r) => r.path === "/admin/money/receipts/bulk")).toBe(
      true,
    );
  });

  it("gates on money and receipts flags", async () => {
    const fetchMock = vi.fn();
    configureApiClient({ fetch: fetchMock });

    renderPage({ money: true, receipts: false });
    expect(await screen.findByText(/not switched on/i)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();

    cleanup();
    renderPage({ money: false, receipts: true });
    expect(await screen.findByText(/not switched on/i)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows Open on a Computer with Copy Link below 768px", async () => {
    setWideScreen(false);
    const fetchMock = vi.fn();
    configureApiClient({ fetch: fetchMock });

    renderPage();
    expect(await screen.findByText("Open on a Computer")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Copy Link/i })).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("validates pasted CSV errors and blocks Continue to Review until fixed or skipped", async () => {
    configureApiClient({
      fetch: (url) => {
        if (url.endsWith("/terms")) return Promise.resolve(json(200, { terms: TERMS }));
        if (url.endsWith("/admin/members")) return Promise.resolve(json(200, { members: MEMBERS }));
        return Promise.resolve(json(404, { error: "not_found" }));
      },
    });

    renderPage();
    const select = await screen.findByRole("combobox", { name: "Period" });
    expect((select as HTMLSelectElement).value).toBe("t_spring_27");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    const textarea = await screen.findByLabelText(/Paste CSV/i);
    fireEvent.change(textarea, {
      target: { value: "email,personnummer\nunknown@example.com,\nanna@example.com,bad-pnr" },
    });

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(/unknown@example\.com/i)).toBeTruthy();
    expect(within(alert).getByText(/personnummer/i)).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Continue to Review" }).disabled,
    ).toBe(true);

    // Fixing CSV re-enables Continue to Review and Clear button is tonal (not bare text)
    const clearBtn = screen.getByRole("button", { name: "Clear" });
    expect(clearBtn.className).toContain("bcq-btn--tonal");
    fireEvent.change(textarea, {
      target: { value: "email,address,personnummer\nanna@example.com,Storgatan 1,19811218-9876" },
    });
    await waitFor(() => {
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "Continue to Review" }).disabled,
      ).toBe(false);
    });
  });

  it("Skip preserves CSV draft and proceeds to Review with names only", async () => {
    configureApiClient({
      fetch: (url) => {
        if (url.endsWith("/terms")) return Promise.resolve(json(200, { terms: TERMS }));
        if (url.endsWith("/admin/members")) {
          return Promise.resolve(json(200, { members: MEMBERS.slice(0, 1) }));
        }
        if (url.includes("/admin/receipts?")) {
          return Promise.resolve(json(200, { receipts: [], needsReviewCount: 0 }));
        }
        if (url.includes("/receipts/preview?")) {
          return Promise.resolve(json(200, makePreview("m1", "Anna Andersson", 1200)));
        }
        return Promise.resolve(json(404, { error: "not_found" }));
      },
    });

    renderPage();
    await screen.findByRole("combobox", { name: "Period" });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    const textarea = await screen.findByLabelText(/Paste CSV/i);
    fireEvent.change(textarea, {
      target: { value: "email,personnummer\nanna@example.com,bad-pnr" },
    });
    expect(await screen.findByRole("alert")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    const table = await screen.findByRole("table");
    await waitFor(() => {
      expect(within(table).getByText("Anna Andersson")).toBeTruthy();
      expect(within(table).getByText("Name only")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect((await screen.findByLabelText<HTMLTextAreaElement>(/Paste CSV/i)).value).toBe(
      "email,personnummer\nanna@example.com,bad-pnr",
    );
  });

  it("shows review statuses and enforces bounded concurrency <= 2 for preview fetches", async () => {
    let activePreviews = 0;
    let peakPreviews = 0;
    const activeReceipts: ReceiptListItem[] = [
      {
        id: "r_old",
        number: "20270001",
        periodLabel: "Vårtermin 2027",
        periodKind: "term",
        issuedOn: "2027-01-20",
        totalSek: 500,
        status: "active",
        needsReview: false,
        memberId: "m2",
        memberName: "Bo Berg",
        replacedById: null,
        replacedByNumber: null,
        voidReason: null,
      },
    ];

    configureApiClient({
      fetch: async (url) => {
        if (url.endsWith("/terms")) return json(200, { terms: TERMS });
        if (url.endsWith("/admin/members")) return json(200, { members: MEMBERS });
        if (url.includes("/admin/receipts?")) {
          return json(200, { receipts: activeReceipts, needsReviewCount: 0 });
        }
        if (url.includes("/receipts/preview?")) {
          activePreviews += 1;
          peakPreviews = Math.max(peakPreviews, activePreviews);
          await new Promise((resolve) => setTimeout(resolve, 15));
          activePreviews -= 1;

          if (url.includes("/m1/")) return json(200, makePreview("m1", "Anna Andersson", 1200));
          if (url.includes("/m2/")) return json(409, { error: "nothing_to_receipt" });
          if (url.includes("/m3/")) return json(409, { error: "nothing_to_receipt" });
          if (url.includes("/m4/")) {
            return json(409, { error: "over_cash" });
          }
        }
        return json(404, { error: "not_found" });
      },
    });

    renderPage();
    await screen.findByLabelText(/Period/i);
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    const textarea = await screen.findByLabelText(/Paste CSV/i);
    fireEvent.change(textarea, {
      target: { value: "email,address\nanna@example.com,Storgatan 1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue to Review" }));

    const table = await screen.findByRole("table");
    await waitFor(() => {
      expect(within(table).getByText("Anna Andersson")).toBeTruthy();
      expect(within(table).getByText("Ready")).toBeTruthy();
      expect(within(table).getByText("Already Receipted")).toBeTruthy();
      expect(within(table).getByText("Nothing to Receipt")).toBeTruthy();
      expect(within(table).getByText("Error")).toBeTruthy();
      expect(within(table).getByText("From CSV")).toBeTruthy();
    });

    expect(peakPreviews).toBeLessThanOrEqual(2);
    // Erased member should not even be previewed
    expect(within(table).queryByText("Erased Person")).toBeNull();
    expect(screen.getByRole("button", { name: "Issue 1 Receipt" })).toBeTruthy();
  });

  it("runs sequentially with separate receipt attempt keys, handles replay and 410, retries only failed rows, and builds a valid ZIP", async () => {
    const issueCalls: Array<{ memberId: string; key: string; body: unknown }> = [];
    let failM2Once = true;
    let m2PreviewVersion = 1;

    configureApiClient({
      fetch: (url, init) => {
        if (url.endsWith("/terms")) return Promise.resolve(json(200, { terms: TERMS }));
        if (url.endsWith("/admin/members")) {
          return Promise.resolve(json(200, { members: MEMBERS.slice(0, 4) }));
        }
        if (url.includes("/admin/receipts?")) {
          return Promise.resolve(json(200, { receipts: [], needsReviewCount: 0 }));
        }
        if (url.includes("/receipts/preview?")) {
          if (url.includes("/m1/")) {
            return Promise.resolve(json(200, makePreview("m1", "Anna Andersson", 1200)));
          }
          if (url.includes("/m2/")) {
            return Promise.resolve(
              json(200, makePreview("m2", "Bo Berg", 800, `v${String(m2PreviewVersion)}`)),
            );
          }
          if (url.includes("/m3/")) {
            return Promise.resolve(json(200, makePreview("m3", "Carin Carlsson", 600)));
          }
          if (url.includes("/m4/")) {
            return Promise.resolve(json(200, makePreview("m4", "David Dahl", 400)));
          }
        }
        if (init?.method === "POST" && url.includes("/admin/members/")) {
          const match = /\/admin\/members\/([^/]+)\/receipts$/.exec(url);
          const memberId = match?.[1] ?? "";
          const headers = new Headers(init.headers);
          const key = headers.get("Idempotency-Key") ?? "";
          const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : null;
          issueCalls.push({ memberId, key, body });

          if (memberId === "m1") {
            return Promise.resolve(
              json(
                201,
                makeSnapshot(
                  "m1",
                  "Anna Andersson",
                  "20270001",
                  1200,
                  "Storgatan 1",
                  "19811218-9876",
                ),
              ),
            );
          }
          if (memberId === "m2") {
            if (failM2Once) {
              failM2Once = false;
              m2PreviewVersion = 2;
              return Promise.resolve(json(409, { error: "preview_stale" }));
            }
            return Promise.resolve(json(201, makeSnapshot("m2", "Bo Berg", "20270002", 800)));
          }
          if (memberId === "m3") {
            return Promise.resolve(
              json(201, makeSnapshot("m3", "Carin Carlsson", "20270003", 600), {
                "Idempotent-Replayed": "true",
              }),
            );
          }
          if (memberId === "m4") {
            return Promise.resolve(
              json(410, {
                error: "receipt_not_active",
                status: "voided",
                voidReason: "Duplicate",
              }),
            );
          }
        }
        return Promise.resolve(json(404, { error: "not_found" }));
      },
    });

    // Capture ZIP download blob & filename
    let capturedBlob: Blob | null = null;
    let capturedFilename = "";
    const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      capturedBlob = blob as Blob;
      return "blob:mock-zip";
    });
    const revokeUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      capturedFilename = this.download;
    });

    try {
      renderPage();
      await screen.findByLabelText(/Period/i);
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));

      const textarea = await screen.findByLabelText(/Paste CSV/i);
      fireEvent.change(textarea, {
        target: {
          value: "email,address,personnummer\nanna@example.com,Storgatan 1,19811218-9876",
        },
      });
      fireEvent.click(screen.getByRole("button", { name: "Continue to Review" }));

      const issueBtn = await screen.findByRole("button", { name: "Issue 4 Receipts" });
      fireEvent.click(issueBtn);

      // Confirm dialog
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText("Issue 4 Receipts?")).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Issue Receipts" }));

      // Results step
      const resultsTable = await screen.findByRole("table");
      await waitFor(() => {
        expect(within(resultsTable).getByText("20270001")).toBeTruthy();
        expect(within(resultsTable).getByText("20270003")).toBeTruthy();
        expect(within(resultsTable).getByText("Already Issued")).toBeTruthy();
        expect(within(resultsTable).getByText(/no longer valid/i)).toBeTruthy();
      });

      const originalKeys = issueCalls.map((c) => c.key);
      expect(originalKeys).toHaveLength(4);
      expect(new Set(originalKeys).size).toBe(4);
      expect(originalKeys.every(Boolean)).toBe(true);

      // Confirm CSV payer details (address + normalized personnummer) were sent for m1
      expect((issueCalls[0]?.body as { payer: Record<string, unknown> }).payer).toEqual({
        name: "Anna Andersson",
        address: "Storgatan 1",
        personnummer: "19811218-9876",
      });

      // Retry Failed re-previews m2 (preview_stale → fresh hash) and does NOT retry m4 (410 receipt_not_active)
      issueCalls.length = 0;
      fireEvent.click(screen.getByRole("button", { name: "Retry Failed" }));
      const retryTable = await screen.findByRole("table");
      await waitFor(() => {
        expect(within(retryTable).getByText("20270002")).toBeTruthy();
      });
      expect(issueCalls).toHaveLength(1);
      expect(issueCalls[0]?.key).not.toBe(originalKeys[1]);
      // Confirm fresh previewHash was used for m2 on retry
      expect((issueCalls[0]?.body as { previewHash: string }).previewHash).toBe("v2-m2");
      // Only non-retryable 410 remains failed, so Retry Failed is hidden
      expect(screen.queryByRole("button", { name: "Retry Failed" })).toBeNull();

      // Download ZIP contains only the 3 active snapshots (m1, m2, m3) — m4 (410) is excluded!
      fireEvent.click(screen.getByRole("button", { name: "Download ZIP" }));
      await waitFor(() => {
        expect(clickSpy).toHaveBeenCalledTimes(1);
      });
      expect(capturedFilename).toBe("kvitton-vartermin-2027.zip");
      expect(capturedBlob).not.toBeNull();
      const zipBytes = new Uint8Array(await capturedBlob!.arrayBuffer());
      const unzipped = unzipSync(zipBytes);
      const expectedNames = [
        receiptFilename(makeSnapshot("m1", "Anna Andersson", "20270001", 1200)),
        receiptFilename(makeSnapshot("m2", "Bo Berg", "20270002", 800)),
        receiptFilename(makeSnapshot("m3", "Carin Carlsson", "20270003", 600)),
      ].sort();
      expect(Object.keys(unzipped).sort()).toEqual(expectedNames);
      const firstName = expectedNames[0];
      expect(firstName).toBeDefined();
      const firstFile = firstName ? unzipped[firstName] : undefined;
      expect(firstFile).toBeDefined();
      expect(new TextDecoder().decode(firstFile)).toContain("%PDF-1.4 20270001");
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
      clickSpy.mockRestore();
    }
  });

  it("Retry Failed resends original previewHash without re-previewing after a network drop", async () => {
    let previewCallsForM1 = 0;
    let postCallsForM1 = 0;
    const seenHashes: string[] = [];
    const seenKeys: (string | null)[] = [];

    configureApiClient({
      fetch: (url, init) => {
        if (url.endsWith("/terms")) return Promise.resolve(json(200, { terms: TERMS }));
        if (url.endsWith("/admin/members")) {
          return Promise.resolve(json(200, { members: MEMBERS.slice(0, 1) }));
        }
        if (url.includes("/admin/receipts?")) {
          return Promise.resolve(json(200, { receipts: [], needsReviewCount: 0 }));
        }
        if (url.includes("/receipts/preview?")) {
          previewCallsForM1 += 1;
          return Promise.resolve(json(200, makePreview("m1", "Anna Andersson", 1200, "orig")));
        }
        if (init?.method === "POST" && url.includes("/admin/members/m1/receipts")) {
          postCallsForM1 += 1;
          const body =
            typeof init.body === "string"
              ? (JSON.parse(init.body) as { previewHash: string })
              : { previewHash: "" };
          seenHashes.push(body.previewHash);
          seenKeys.push(new Headers(init.headers).get("Idempotency-Key"));
          if (postCallsForM1 === 1) {
            return Promise.reject(new TypeError("Failed to fetch"));
          }
          return Promise.resolve(
            json(201, makeSnapshot("m1", "Anna Andersson", "20270010", 1200), {
              "Idempotent-Replayed": "true",
            }),
          );
        }
        return Promise.resolve(json(404, { error: "not_found" }));
      },
    });

    renderPage();
    await screen.findByRole("combobox", { name: "Period" });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue to Review" }));

    const issueBtn = await screen.findByRole("button", { name: "Issue 1 Receipt" });
    // Guard against fast double-click issuing twice
    fireEvent.click(issueBtn);
    const dialog = await screen.findByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", { name: "Issue Receipt" });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);

    const resultsTable = await screen.findByRole("table");
    await waitFor(() => {
      expect(within(resultsTable).getByText("Failed")).toBeTruthy();
    });
    expect(postCallsForM1).toBe(1);
    expect(previewCallsForM1).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Retry Failed" }));
    const retryTable = await screen.findByRole("table");
    await waitFor(() => {
      expect(within(retryTable).getByText("Already Issued")).toBeTruthy();
      expect(within(retryTable).getByText("20270010")).toBeTruthy();
    });
    expect(previewCallsForM1).toBe(1);
    expect(seenHashes).toEqual(["orig-m1", "orig-m1"]);
    expect(seenKeys[0]).toBeTruthy();
    expect(seenKeys[1]).toBe(seenKeys[0]);

    // A later review of the same member and period gets a new attempt.
    fireEvent.click(screen.getByRole("button", { name: "Start Over" }));
    await screen.findByRole("combobox", { name: "Period" });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue to Review" }));
    fireEvent.click(await screen.findByRole("button", { name: "Issue 1 Receipt" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Issue Receipt" }),
    );
    await waitFor(() => {
      expect(seenKeys).toHaveLength(3);
    });
    expect(seenKeys[2]).not.toBe(seenKeys[0]);
  });

  it("stops remaining POSTs on 401 mid-run and marks remaining rows failed", async () => {
    const postIds: string[] = [];

    const onUnauthorized = vi.fn();
    configureApiClient({
      fetch: (url, init) => {
        if (url.endsWith("/terms")) return Promise.resolve(json(200, { terms: TERMS }));
        if (url.endsWith("/admin/members")) {
          return Promise.resolve(json(200, { members: MEMBERS.slice(0, 3) }));
        }
        if (url.includes("/admin/receipts?")) {
          return Promise.resolve(json(200, { receipts: [], needsReviewCount: 0 }));
        }
        if (url.includes("/receipts/preview?")) {
          if (url.includes("/m1/")) {
            return Promise.resolve(json(200, makePreview("m1", "Anna Andersson", 1200)));
          }
          if (url.includes("/m2/")) {
            return Promise.resolve(json(200, makePreview("m2", "Bo Berg", 800)));
          }
          if (url.includes("/m3/")) {
            return Promise.resolve(json(200, makePreview("m3", "Carin Carlsson", 600)));
          }
        }
        if (init?.method === "POST" && url.includes("/admin/members/")) {
          const match = /\/admin\/members\/([^/]+)\/receipts$/.exec(url);
          const id = match?.[1] ?? "";
          postIds.push(id);
          if (id === "m1") {
            return Promise.resolve(
              json(201, makeSnapshot("m1", "Anna Andersson", "20270001", 1200)),
            );
          }
          return Promise.resolve(json(401, { error: "unauthorized" }));
        }
        return Promise.resolve(json(404, { error: "not_found" }));
      },
      onUnauthorized,
    });

    renderPage();
    await screen.findByRole("combobox", { name: "Period" });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue to Review" }));

    fireEvent.click(await screen.findByRole("button", { name: "Issue 3 Receipts" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Issue Receipts" }));

    const table = await screen.findByRole("table");
    await waitFor(() => {
      expect(within(table).getAllByText(/session expired/i)).toHaveLength(2);
    });
    expect(screen.getByRole("button", { name: "Sign In" }).className).toContain("bcq-btn--primary");
    expect(screen.getByRole("button", { name: "Download ZIP" }).className).toContain(
      "bcq-btn--tonal",
    );
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Finished with Some Issues" })).toBeTruthy();
    expect(postIds).toEqual(["m1", "m2"]);
  });

  it("hides Retry Failed for permanent 4xx errors and shows Nothing Issued headline when none succeeded", async () => {
    configureApiClient({
      fetch: (url, init) => {
        if (url.endsWith("/terms")) return Promise.resolve(json(200, { terms: TERMS }));
        if (url.endsWith("/admin/members")) {
          return Promise.resolve(json(200, { members: MEMBERS.slice(0, 2) }));
        }
        if (url.includes("/admin/receipts?")) {
          return Promise.resolve(json(200, { receipts: [], needsReviewCount: 0 }));
        }
        if (url.includes("/receipts/preview?")) {
          if (url.includes("/m1/")) {
            return Promise.resolve(json(200, makePreview("m1", "Anna Andersson", 1200)));
          }
          return Promise.resolve(json(200, makePreview("m2", "Bo Berg", 800)));
        }
        if (init?.method === "POST" && url.includes("/admin/members/m1/receipts")) {
          return Promise.resolve(json(409, { error: "receipt_details_missing" }));
        }
        if (init?.method === "POST" && url.includes("/admin/members/m2/receipts")) {
          return Promise.resolve(json(409, { error: "unprintable_text" }));
        }
        return Promise.resolve(json(404, { error: "not_found" }));
      },
    });

    renderPage();
    await screen.findByRole("combobox", { name: "Period" });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue to Review" }));
    fireEvent.click(await screen.findByRole("button", { name: "Issue 2 Receipts" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Issue Receipts" }),
    );

    expect(await screen.findByRole("heading", { name: "Nothing Issued" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry Failed" })).toBeNull();
  });

  it("supports stopping an in-flight preview scan cleanly", async () => {
    let previewSignal: AbortSignal | undefined;
    configureApiClient({
      fetch: (url, init) => {
        if (url.endsWith("/terms")) return Promise.resolve(json(200, { terms: TERMS }));
        if (url.endsWith("/admin/members")) {
          return Promise.resolve(json(200, { members: MEMBERS.slice(0, 1) }));
        }
        if (url.includes("/admin/receipts?")) {
          return Promise.resolve(json(200, { receipts: [], needsReviewCount: 0 }));
        }
        if (url.includes("/receipts/preview?")) {
          previewSignal = init?.signal ?? undefined;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return Promise.resolve(json(404, { error: "not_found" }));
      },
    });

    renderPage();
    await screen.findByRole("combobox", { name: "Period" });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue to Review" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));

    expect(previewSignal?.aborted).toBe(true);
    expect(await screen.findByText(/stopped before finishing/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try Again" })).toBeTruthy();
  });

  it("aborts in-flight preview fetches on unmount", async () => {
    let previewSignal: AbortSignal | undefined;

    configureApiClient({
      fetch: (url, init) => {
        if (url.endsWith("/terms")) return Promise.resolve(json(200, { terms: TERMS }));
        if (url.endsWith("/admin/members")) {
          return Promise.resolve(json(200, { members: MEMBERS.slice(0, 1) }));
        }
        if (url.includes("/admin/receipts?")) {
          return Promise.resolve(json(200, { receipts: [], needsReviewCount: 0 }));
        }
        if (url.includes("/receipts/preview?")) {
          previewSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => undefined);
        }
        return Promise.resolve(json(404, { error: "not_found" }));
      },
    });

    const { unmount } = renderPage();
    await screen.findByRole("combobox", { name: "Period" });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue to Review" }));

    await waitFor(() => {
      expect(previewSignal).toBeDefined();
    });
    expect(previewSignal?.aborted).toBe(false);
    unmount();
    expect(previewSignal?.aborted).toBe(true);
  });

  it("preserves selected calendar_year period when resizing across 768px", async () => {
    let listeners: Array<() => void> = [];
    let isWide = true;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        get matches() {
          return query.includes("min-width: 768px") ? isWide : false;
        },
        media: query,
        addEventListener: vi.fn((_ev: string, cb: () => void) => {
          if (query.includes("min-width: 768px")) listeners.push(cb);
        }),
        removeEventListener: vi.fn((_ev: string, cb: () => void) => {
          listeners = listeners.filter((fn) => fn !== cb);
        }),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
        onchange: null,
      })),
    });

    configureApiClient({
      fetch: (url) => {
        if (url.endsWith("/terms")) return Promise.resolve(json(200, { terms: TERMS }));
        if (url.endsWith("/admin/members")) {
          return Promise.resolve(json(200, { members: MEMBERS.slice(0, 1) }));
        }
        if (url.includes("/admin/receipts?")) {
          return Promise.resolve(json(200, { receipts: [], needsReviewCount: 0 }));
        }
        if (url.includes("/receipts/preview?")) {
          return Promise.resolve(json(200, makePreview("m1", "Anna Andersson", 1200)));
        }
        if (url.includes("/admin/members/m1/receipts")) {
          return Promise.resolve(json(201, makeSnapshot("m1", "Anna Andersson", "20270001", 1200)));
        }
        return Promise.resolve(json(404, { error: "not_found" }));
      },
    });

    let capturedFilename = "";
    const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-zip");
    const revokeUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      capturedFilename = this.download;
    });

    try {
      const { act } = await import("@testing-library/react");
      renderPage();
      await screen.findByRole("combobox", { name: "Period" });
      fireEvent.click(screen.getByRole("radio", { name: "Calendar Year" }));
      const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Period" });
      const selectedYear = select.value;
      expect(selectedYear).toMatch(/^\d{4}$/);

      // Shrink below 768px then widen back above 768px
      act(() => {
        isWide = false;
        for (const cb of listeners) cb();
      });
      expect(await screen.findByText("Open on a Computer")).toBeTruthy();

      act(() => {
        isWide = true;
        for (const cb of listeners) cb();
      });
      const restored = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Period" });
      expect(restored.value).toBe(selectedYear);

      // Proceed to ZIP and verify filename uses the preserved calendar year
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      fireEvent.click(await screen.findByRole("button", { name: "Continue to Review" }));
      fireEvent.click(await screen.findByRole("button", { name: "Issue 1 Receipt" }));
      fireEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", { name: "Issue Receipt" }),
      );
      fireEvent.click(await screen.findByRole("button", { name: "Download ZIP" }));
      await waitFor(() => {
        expect(capturedFilename).toBe(`kvitton-kalenderar-${selectedYear}.zip`);
      });
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
      clickSpy.mockRestore();
    }
  });
});
