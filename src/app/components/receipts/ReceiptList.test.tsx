import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ReceiptList } from "./ReceiptList";
import { RECEIPT_ITEMS } from "./receipts.fixtures";
import { StatusPill } from "./StatusPill";
import { expectAxeClean } from "./test-utils";

afterEach(cleanup);

describe("ReceiptList", () => {
  it("shows active receipts with number, UI period, issue date, total and review pill", () => {
    const onOpen = vi.fn();
    render(<ReceiptList items={RECEIPT_ITEMS} onOpen={onOpen} onOpenReplacement={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "Your Receipts" })).toBeTruthy();
    const first = screen.getByRole("button", { name: /20270004/ });
    expect(within(first).getByText("20270004").className).toContain("bcq-rcpt-num");
    expect(within(first).getByText("Spring 2027")).toBeTruthy();
    const timeEl = within(first).getByText("Dec 17, 2026");
    expect(timeEl.tagName).toBe("TIME");
    expect(timeEl.getAttribute("datetime")).toBe("2026-12-17");
    expect(within(first).getByText("1 230 kr")).toBeTruthy();
    const flagged = screen.getByRole("button", { name: /20260012/ });
    expect(within(flagged).getByText("Needs Review")).toBeTruthy();
    expect(within(first).queryByText("Needs Review")).toBeNull();
    fireEvent.click(first);
    expect(onOpen).toHaveBeenCalledWith("rcp_4");
  });

  it("shows the empty state when there are no active receipts", () => {
    render(<ReceiptList items={[]} onOpen={vi.fn()} onOpenReplacement={vi.fn()} />);
    expect(screen.getByText("No Receipts Yet")).toBeTruthy();
    expect(screen.queryByText(/Past Receipts/)).toBeNull();
  });

  it("collapses replaced and voided receipts into a closed 'Past Receipts (N)' disclosure", () => {
    render(<ReceiptList items={RECEIPT_ITEMS} onOpen={vi.fn()} onOpenReplacement={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: "Past Receipts (2)" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/Replaced by/)).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByText("20270009").className).toContain("bcq-rcpt-num");
  });

  it("replaced row is tappable and opens the replacement; voided row is inert with no chevron", () => {
    const onOpen = vi.fn();
    const onOpenReplacement = vi.fn();
    render(
      <ReceiptList items={RECEIPT_ITEMS} onOpen={onOpen} onOpenReplacement={onOpenReplacement} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Past Receipts (2)" }));

    const replaced = screen.getByRole("button", { name: /20260008/ });
    expect(within(replaced).getByText("Replaced")).toBeTruthy();
    expect(replaced.querySelector(".bcq-grouped-row__chevron")).not.toBeNull();
    fireEvent.click(replaced);
    expect(onOpenReplacement).toHaveBeenCalledWith("rcp_9");
    expect(onOpen).not.toHaveBeenCalled();

    const voidedNumber = screen.getByText("20260003");
    const voidedRow = voidedNumber.closest("li");
    expect(voidedRow).not.toBeNull();
    expect(voidedRow?.querySelector("button")).toBeNull();
    expect(voidedRow?.querySelector("a")).toBeNull();
    expect(voidedRow?.querySelector(".bcq-grouped-row__chevron")).toBeNull();
    expect(within(voidedRow as HTMLElement).getByText("Voided")).toBeTruthy();
    expect(
      within(voidedRow as HTMLElement).getByText("Voided: Issued to the wrong member"),
    ).toBeTruthy();
    // Status-only rows never show a total or a download affordance
    expect(within(voidedRow as HTMLElement).queryByText(/kr/)).toBeNull();
  });

  it("is axe-clean (collapsed and expanded)", async () => {
    const { container } = render(
      <ReceiptList items={RECEIPT_ITEMS} onOpen={vi.fn()} onOpenReplacement={vi.fn()} />,
    );
    await expectAxeClean(container);
    fireEvent.click(screen.getByRole("button", { name: "Past Receipts (2)" }));
    await expectAxeClean(container);
  });
});

describe("StatusPill", () => {
  it("uses the specified tones and labels", () => {
    render(
      <div>
        <StatusPill status="active" />
        <StatusPill status="replaced" />
        <StatusPill status="voided" />
        <StatusPill status="needs_review" />
      </div>,
    );
    expect(screen.getByText("Active").className).toContain("bcq-chip--success");
    expect(screen.getByText("Replaced").className).toContain("bcq-chip--neutral");
    expect(screen.getByText("Voided").className).toContain("bcq-chip--danger");
    expect(screen.getByText("Needs Review").className).toContain("bcq-chip--warning");
  });
});
