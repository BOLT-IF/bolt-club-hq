import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ExcludedNote } from "./ExcludedNote";
import { PeriodKindTabs } from "./PeriodKindTabs";
import { PeriodList } from "./PeriodList";
import { PERIODS } from "./receipts.fixtures";
import { expectAxeClean } from "./test-utils";

afterEach(cleanup);

describe("PeriodKindTabs", () => {
  it("shows the three kinds as a 44px segmented control and reports changes", () => {
    const onChange = vi.fn();
    render(<PeriodKindTabs value="calendar_year" onChange={onChange} />);
    const group = screen.getByRole("radiogroup", { name: "Period Type" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((r) => (r as HTMLInputElement).labels?.[0]?.textContent)).toEqual([
      "Term",
      "Club Year",
      "Calendar Year",
    ]);
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Calendar Year" }).checked).toBe(
      true,
    );
    for (const r of radios) {
      expect((r as HTMLInputElement).labels?.[0]?.classList.contains("bcq-rcpt-seg__label")).toBe(
        true,
      );
    }
    fireEvent.click(screen.getByRole("radio", { name: "Club Year" }));
    expect(onChange).toHaveBeenCalledWith("club_year");
  });
});

describe("PeriodList", () => {
  it("renders titles and subtitles exactly as specified", () => {
    render(<PeriodList periods={PERIODS} onSelect={vi.fn()} />);
    expect(screen.getByText("14 items · 1 230 kr ready")).toBeTruthy();
    expect(screen.getByText("Already on receipt 20260012")).toBeTruthy();
    expect(screen.getByText("1 item · 120 kr ready")).toBeTruthy();
  });

  it("a period with nothing available and nothing already receipted reads 'Nothing ready yet'", () => {
    render(<PeriodList periods={PERIODS} onSelect={vi.fn()} />);
    expect(screen.getByText("Nothing ready yet")).toBeTruthy();
    expect(screen.queryByText(/0 items/)).toBeNull();
    expect(screen.queryByText(/\b0 kr ready/)).toBeNull();
    const row = screen.getByText("2025").closest("li");
    expect(row?.querySelector("button")).toBeNull();
    expect(row?.querySelector(".bcq-grouped-row__chevron")).toBeNull();
    expect(row?.querySelector(".bcq-rcpt-muted")).not.toBeNull();
  });

  it("only rows with something available are tappable, and tapping reports the option", () => {
    const onSelect = vi.fn();
    render(<PeriodList periods={PERIODS} onSelect={onSelect} />);
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: /2027/ }));
    expect(onSelect).toHaveBeenCalledWith(PERIODS[0]);
    // Unavailable rows have no chevron and are not buttons
    const muted = screen.getByText("2026").closest("li");
    expect(muted?.querySelector("button")).toBeNull();
    expect(muted?.querySelector(".bcq-grouped-row__chevron")).toBeNull();
    expect(muted?.querySelector(".bcq-rcpt-muted")).not.toBeNull();
  });

  it("shows the compact empty state when there are no periods", () => {
    render(<PeriodList periods={[]} onSelect={vi.fn()} />);
    expect(screen.getByText("No Paid Items Yet")).toBeTruthy();
  });

  it("is axe-clean", async () => {
    const { container } = render(
      <div>
        <PeriodKindTabs value="term" onChange={vi.fn()} />
        <PeriodList periods={PERIODS} onSelect={vi.fn()} />
        <ExcludedNote excluded={{ unpaidCount: 1, unpaidSek: 120, partlyPaidCount: 1 }} />
      </div>,
    );
    await expectAxeClean(container);
  });
});

describe("ExcludedNote", () => {
  it("counts unpaid plus partly paid, with no kronor figure (plural)", () => {
    render(<ExcludedNote excluded={{ unpaidCount: 1, unpaidSek: 120, partlyPaidCount: 1 }} />);
    expect(
      screen.getByText("2 items aren't fully paid yet, so they can't go on a receipt."),
    ).toBeTruthy();
    expect(screen.queryByText(/kr/)).toBeNull();
  });

  it("uses singular wording for one item", () => {
    render(<ExcludedNote excluded={{ unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 1 }} />);
    expect(
      screen.getByText("1 item isn't fully paid yet, so it can't go on a receipt."),
    ).toBeTruthy();
  });

  it("renders nothing when nothing is excluded", () => {
    const { container } = render(
      <ExcludedNote excluded={{ unpaidCount: 0, unpaidSek: 0, partlyPaidCount: 0 }} />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("links to Money without underline styling", () => {
    render(<ExcludedNote excluded={{ unpaidCount: 2, unpaidSek: 240, partlyPaidCount: 0 }} />);
    const link = screen.getByRole("link", { name: "Open Money" });
    expect(link.getAttribute("href")).toBe("/money");
    expect(link.className).toContain("bcq-chevron-link");
  });
});
