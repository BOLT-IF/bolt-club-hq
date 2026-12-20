import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AdminReceiptView } from "../../../domain/receipts/types";
import { ReceiptSheet, type ReceiptSheetProps } from "./ReceiptSheet";
import { SNAPSHOT } from "./receipts.fixtures";
import { expectAxeClean } from "./test-utils";

afterEach(cleanup);

function setup(
  over: Partial<ReceiptSheetProps> = {},
  omit: readonly ("pdf" | "onFixDetails")[] = [],
) {
  const onSave = vi.fn();
  const onRetry = vi.fn();
  const onClose = vi.fn();
  const onFixDetails = vi.fn();
  const props: ReceiptSheetProps = {
    open: true,
    receipt: SNAPSHOT,
    touch: false,
    pdf: { status: "ready", onSave, onRetry },
    onFixDetails,
    onClose,
    ...over,
  };
  const { pdf, onFixDetails: fix, ...rest } = props;
  const finalProps: ReceiptSheetProps = {
    ...rest,
    ...(omit.includes("pdf") || pdf === undefined ? {} : { pdf }),
    ...(omit.includes("onFixDetails") || fix === undefined ? {} : { onFixDetails: fix }),
  };
  const utils = render(<ReceiptSheet {...finalProps} />);
  return { ...utils, props, onSave, onRetry, onClose, onFixDetails };
}

describe("ReceiptSheet — copy (§8.1 D)", () => {
  it("shows the number title, summary card, lines and total", () => {
    setup();
    expect(screen.getByRole("dialog", { name: "Receipt 20270004" })).toBeTruthy();
    expect(screen.getByText("Spring 2027")).toBeTruthy();
    expect(screen.getByText("Dec 17, 2026")).toBeTruthy();
    expect(screen.getByText("Anna Lindqvist")).toBeTruthy();
    expect(screen.getByText("Personnummer ending ••34")).toBeTruthy();
    expect(screen.getByText("Medlemsavgift, Vårtermin 2027")).toBeTruthy();
    expect(screen.getByText("150 kr")).toBeTruthy();
    expect(screen.getByText("1 080 kr")).toBeTruthy();
    expect(screen.getByText("Total")).toBeTruthy();
    expect(screen.getByText("1 230 kr")).toBeTruthy();
  });

  it("never shows the full personnummer or address", () => {
    setup();
    expect(document.body.textContent).not.toContain("19850314");
    expect(document.body.textContent).not.toContain("Storgatan");
  });

  it("omits the personnummer line when there is none", () => {
    setup({ receipt: { ...SNAPSHOT, payer: { ...SNAPSHOT.payer, personnummer: null } } });
    expect(screen.queryByText(/Personnummer ending/)).toBeNull();
  });

  it("shows a Needs Review pill when flagged", () => {
    setup({ needsReview: true });
    expect(screen.getByText("Needs Review")).toBeTruthy();
  });
});

describe("ReceiptSheet — PDF button (§7.4)", () => {
  it("reads 'Download PDF' on desktop and 'Save PDF' on touch devices", () => {
    const { unmount } = setup({ touch: false });
    expect(screen.getByRole("button", { name: "Download PDF" })).toBeTruthy();
    unmount();
    setup({ touch: true });
    expect(screen.getByRole("button", { name: "Save PDF" })).toBeTruthy();
  });

  it("is disabled and reads 'Preparing…' while preparing", () => {
    const { onSave } = setup({ pdf: { status: "preparing", onSave: vi.fn(), onRetry: vi.fn() } });
    const btn = screen.getByRole<HTMLButtonElement>("button", { name: "Preparing…" });
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("calls onSave synchronously inside the click handler when ready", () => {
    const { onSave } = setup({ touch: true });
    fireEvent.click(screen.getByRole("button", { name: "Save PDF" }));
    // fireEvent is synchronous and no microtask can have run: the call must already have happened.
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("on transient error shows 'Couldn't prepare the PDF' with Try Again; Save stays disabled", () => {
    const onRetry = vi.fn();
    setup({
      pdf: { status: "error", errorCode: "receipt_asset_unavailable", onSave: vi.fn(), onRetry },
    });
    const alert = screen.getByRole("alert");
    expect(within(alert).getByText("Couldn't prepare the PDF")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Download PDF" }).disabled).toBe(
      true,
    );
    fireEvent.click(within(alert).getByRole("button", { name: "Try Again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("on permanent error shows a specific message without Try Again; Save stays disabled", () => {
    const cases: readonly [string, RegExp][] = [
      ["unprintable_text", /can't print/i],
      ["unknown_layout_version", /newer version/i],
      ["receipt_not_active", /no longer active/i],
    ];
    for (const [errorCode, expected] of cases) {
      const { unmount } = setup({
        pdf: { status: "error", errorCode, onSave: vi.fn(), onRetry: vi.fn() },
      });
      const alert = screen.getByRole("alert");
      expect(within(alert).getByText(expected)).toBeTruthy();
      expect(within(alert).queryByRole("button", { name: "Try Again" })).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "Download PDF" }).disabled).toBe(
        true,
      );
      unmount();
    }
  });

  it("has exactly one primary button", () => {
    setup();
    const dialog = screen.getByRole("dialog");
    const primaries = Array.from(dialog.querySelectorAll("button")).filter((b) =>
      b.className.includes("bcq-btn--primary"),
    );
    expect(primaries).toHaveLength(1);
  });
});

describe("ReceiptSheet — Fix Details", () => {
  it("shows a tonal Fix Details for active receipts when a handler is given", () => {
    const { onFixDetails } = setup();
    const btn = screen.getByRole("button", { name: "Fix Details" });
    expect(btn.className).toContain("bcq-btn--tonal");
    fireEvent.click(btn);
    expect(onFixDetails).toHaveBeenCalledTimes(1);
  });

  it("hides Fix Details when no handler is given", () => {
    setup({}, ["onFixDetails"]);
    expect(screen.queryByRole("button", { name: "Fix Details" })).toBeNull();
  });
});

describe("ReceiptSheet — adminSlot (§8.2 F)", () => {
  it("renders banner, header action, summary extra and review slots", () => {
    setup({
      adminSlot: {
        banner: <p>Banner node</p>,
        headerAction: <button type="button">Header action node</button>,
        summaryExtra: <p>Issued by Admin User</p>,
        review: <section>Payments changed since issue</section>,
      },
    });
    expect(screen.getByText("Banner node")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Header action node" })).toBeTruthy();
    expect(screen.getByText("Issued by Admin User")).toBeTruthy();
    expect(screen.getByText("Payments changed since issue")).toBeTruthy();
  });

  const voided: AdminReceiptView = {
    ...SNAPSHOT,
    status: "voided",
    memberId: "mem_1",
    memberName: "Anna Lindqvist",
    issuedByName: "Admin User",
    replacedById: null,
    replacedByNumber: null,
    voidReason: "Issued to the wrong member",
    needsReview: false,
    stateHash: null,
    reviewDetail: [],
  };

  it("shows non-active receipts read-only: status pill, full content, no Save/Download/Fix Details (⚑4)", () => {
    setup({ receipt: voided }, ["pdf", "onFixDetails"]);
    expect(screen.getByText("Voided")).toBeTruthy();
    expect(screen.getByText("Medlemsavgift, Vårtermin 2027")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /PDF|Preparing/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Fix Details" })).toBeNull();
  });

  it("never shows a PDF button for a non-active receipt even if pdf is passed", () => {
    setup({ receipt: voided });
    expect(screen.queryByRole("button", { name: /PDF|Preparing/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Fix Details" })).toBeNull();
  });
});

describe("ReceiptSheet — a11y", () => {
  it("is axe-clean in ready, preparing and error states", async () => {
    for (const status of ["ready", "preparing", "error"] as const) {
      const { unmount } = setup({ pdf: { status, onSave: vi.fn(), onRetry: vi.fn() } });
      await expectAxeClean(document.body);
      unmount();
    }
  });

  it("uses mono for the receipt number inside the body is not required, but money is tabular", () => {
    setup();
    expect(screen.getByText("1 230 kr").className).toContain("bcq-rcpt-money");
  });
});
