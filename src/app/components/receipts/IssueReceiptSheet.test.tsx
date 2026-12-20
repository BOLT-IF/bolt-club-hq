import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IssueReceiptSheet, type IssueReceiptSheetProps } from "./IssueReceiptSheet";
import { REMEMBERED_PAYER_KEY } from "./rememberedPayer";
import { LINES } from "./receipts.fixtures";
import { expectAxeClean, installMemoryStorage, stubValidatePersonnummer } from "./test-utils";

beforeEach(() => {
  installMemoryStorage();
});
afterEach(cleanup);

function setup(over: Partial<IssueReceiptSheetProps> = {}) {
  const onSubmit = vi.fn<IssueReceiptSheetProps["onSubmit"]>(() => Promise.resolve());
  const onClose = vi.fn();
  const props: IssueReceiptSheetProps = {
    open: true,
    mode: "issue",
    periodLabel: "Spring 2027",
    lines: LINES,
    alreadyOnReceipts: [{ number: "20270004", count: 3 }],
    initialPayer: { name: "Anna Lindqvist" },
    validatePersonnummer: stubValidatePersonnummer,
    memberId: "m1",
    onSubmit,
    onClose,
    ...over,
  };
  const utils = render(<IssueReceiptSheet {...props} />);
  return { ...utils, props, onSubmit, onClose };
}

const name = () => screen.getByLabelText<HTMLInputElement>("Name");
const address = () => screen.getByLabelText<HTMLTextAreaElement>("Address");
const pnr = () => screen.getByLabelText<HTMLInputElement>("Personnummer");
const issueBtn = () => screen.getByRole<HTMLButtonElement>("button", { name: "Issue Receipt" });

describe("IssueReceiptSheet — issue mode copy (§8.1 C)", () => {
  it("shows every specified string", () => {
    setup();
    expect(screen.getByRole("dialog", { name: "Receipt for Spring 2027" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Items" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Payer" })).toBeTruthy();
    expect(screen.getByText("120 kr × 9 = 1 080 kr")).toBeTruthy();
    expect(screen.getByText("150 kr × 1 = 150 kr")).toBeTruthy();
    expect(screen.getByText("Total")).toBeTruthy();
    expect(screen.getByText("1 230 kr")).toBeTruthy();
    expect(
      screen.getByText("3 items are already on receipt 20270004 and aren't included."),
    ).toBeTruthy();
    expect(name().value).toBe("Anna Lindqvist");
    expect(address().placeholder).toBe("Street, postcode and town");
    expect(address().rows).toBe(3);
    expect(pnr().placeholder).toBe("YYYYMMDD-XXXX");
    expect(pnr().getAttribute("inputmode")).toBe("text");
    expect(screen.getByText("Remember on This Device")).toBeTruthy();
    expect(screen.getByText("Address and personnummer stay on this phone only.")).toBeTruthy();
    expect(
      screen.getByText(
        "Once issued, these items can't go on another receipt. You can fix details later by reissuing.",
      ),
    ).toBeTruthy();
    expect(issueBtn()).toBeTruthy();
  });

  it("omits the already-on-receipt note when there is none", () => {
    setup({ alreadyOnReceipts: [] });
    expect(screen.queryByText(/already on receipt/)).toBeNull();
  });

  it("has exactly one primary button, in the sticky footer", () => {
    setup();
    const dialog = screen.getByRole("dialog");
    const primaries = Array.from(dialog.querySelectorAll("button")).filter((b) =>
      b.className.includes("bcq-btn--primary"),
    );
    expect(primaries).toEqual([issueBtn()]);
    expect(issueBtn().closest(".bcq-sheet__footer")).not.toBeNull();
  });

  it("uses 16px-safe, 44px-target controls", () => {
    setup();
    for (const el of [name(), address(), pnr()]) {
      expect(el.className).toContain("bcq-rcpt-input");
    }
    expect(issueBtn().className).toContain("bcq-btn");
    const toggle = screen.getByRole("switch", { name: /Remember on This Device/ });
    expect(toggle.closest("label")?.className).toContain("bcq-rcpt-switch-card");
  });

  it("is axe-clean", async () => {
    setup();
    await expectAxeClean(document.body);
  });

  it("is axe-clean with errors showing", async () => {
    setup();
    fireEvent.change(pnr(), { target: { value: "123" } });
    fireEvent.blur(pnr());
    await expectAxeClean(document.body);
  });
});

describe("IssueReceiptSheet — validation", () => {
  it("shows an inline error when Name or a line description is cleared", () => {
    setup();
    expect(issueBtn().disabled).toBe(false);
    fireEvent.change(name(), { target: { value: "   " } });
    expect(issueBtn().disabled).toBe(true);
    expect(name().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Enter a name (1–80 characters).")).toBeTruthy();
    fireEvent.change(name(), { target: { value: "" } });
    expect(issueBtn().disabled).toBe(true);
    fireEvent.change(name(), { target: { value: "Bo" } });
    expect(issueBtn().disabled).toBe(false);
    expect(screen.queryByText("Enter a name (1–80 characters).")).toBeNull();
    fireEvent.change(name(), { target: { value: "x".repeat(81) } });
    expect(issueBtn().disabled).toBe(true);
  });

  it("shows invalid personnummer error on blur with role=alert, and clears it when fixed", () => {
    setup();
    expect(screen.queryByText(/Invalid personnummer/)).toBeNull();
    fireEvent.change(pnr(), { target: { value: "1234" } });
    fireEvent.blur(pnr());
    const err = screen.getByText("Invalid personnummer. Use YYYYMMDD-XXXX or YYMMDD-XXXX.");
    expect(err.getAttribute("role")).toBe("alert");
    expect(pnr().getAttribute("aria-invalid")).toBe("true");
    expect(pnr().getAttribute("aria-describedby")).toContain(err.id);
    fireEvent.change(pnr(), { target: { value: "19850314-1234" } });
    expect(screen.queryByText(/Invalid personnummer/)).toBeNull();
  });

  it("accepts an empty personnummer (optional)", () => {
    setup();
    fireEvent.focus(pnr());
    fireEvent.blur(pnr());
    expect(screen.queryByText(/Invalid personnummer/)).toBeNull();
  });

  it("tapping Issue with an invalid personnummer shows the error and does not submit", () => {
    const { onSubmit } = setup();
    fireEvent.change(pnr(), { target: { value: "1234" } });
    fireEvent.click(issueBtn());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(
      screen.getByText("Invalid personnummer. Use YYYYMMDD-XXXX or YYMMDD-XXXX."),
    ).toBeTruthy();
    expect(document.activeElement).toBe(pnr());
  });

  it("blocks a description over 120 characters and shows a counter past 100", () => {
    setup();
    const first = screen.getByLabelText<HTMLTextAreaElement>("Line 1 Description");
    expect(first.maxLength).toBe(120);
    expect(screen.queryByText(/\/120/)).toBeNull();
    fireEvent.change(first, { target: { value: "a".repeat(101) } });
    expect(screen.getByText("101/120")).toBeTruthy();
    expect(issueBtn().disabled).toBe(false);
    fireEvent.change(first, { target: { value: "a".repeat(121) } });
    expect(screen.getByText("121/120")).toBeTruthy();
    expect(first.getAttribute("aria-invalid")).toBe("true");
    expect(issueBtn().disabled).toBe(true);
  });

  it("descriptions are auto-growing textareas (1 row, 120 max) so long wording stays visible", () => {
    setup();
    const first = screen.getByLabelText<HTMLTextAreaElement>("Line 2 Description");
    expect(first.tagName).toBe("TEXTAREA");
    expect(first.rows).toBe(1);
    expect(first.maxLength).toBe(120);
    expect(first.className).toContain("bcq-rcpt-desc");
    expect(first.className).toContain("bcq-rcpt-input");
  });

  it("Enter does not add a newline and pasted newlines become spaces", () => {
    setup();
    const first = screen.getByLabelText<HTMLTextAreaElement>("Line 1 Description");
    const notPrevented = fireEvent.keyDown(first, { key: "Enter" });
    expect(notPrevented).toBe(false);
    fireEvent.change(first, { target: { value: "Medlemsavgift\nVårtermin\r\n2027" } });
    expect(first.value).toBe("Medlemsavgift Vårtermin 2027");
  });

  it("blocks an empty description and shows an inline error", () => {
    setup();
    fireEvent.change(screen.getByLabelText("Line 2 Description"), { target: { value: "  " } });
    expect(screen.getByText("Enter an item description.")).toBeTruthy();
    expect(issueBtn().disabled).toBe(true);
  });

  it("does not allow amounts to be edited (only descriptions, name, address, personnummer are fields)", () => {
    setup();
    expect(screen.getAllByRole("textbox")).toHaveLength(5);
    expect(screen.queryByRole("spinbutton")).toBeNull();
  });

  it("limits the address to 3 lines and 160 characters, normalizing CR and warning on truncation", () => {
    setup();
    fireEvent.change(address(), { target: { value: "a\r\nb\rc" } });
    expect(address().value).toBe("a\nb\nc");
    expect(screen.queryByText(/Extra lines were removed/)).toBeNull();
    fireEvent.change(address(), { target: { value: "a\nb\nc\nd" } });
    expect(address().value).toBe("a\nb\nc");
    expect(
      screen.getByText("Address can have up to 3 lines. Extra lines were removed."),
    ).toBeTruthy();
    expect(address().maxLength).toBe(160);
  });

  it("keeps edits independent for duplicate lines sharing description and unit price", () => {
    setup({
      lines: [
        { description: "Drop-in", unitPriceSek: 120, quantity: 1, sumSek: 120 },
        { description: "Drop-in", unitPriceSek: 120, quantity: 1, sumSek: 120 },
      ],
    });
    const line1 = screen.getByLabelText<HTMLTextAreaElement>("Line 1 Description");
    const line2 = screen.getByLabelText<HTMLTextAreaElement>("Line 2 Description");
    fireEvent.change(line2, { target: { value: "Drop-in Guest" } });
    expect(line1.value).toBe("Drop-in");
    expect(line2.value).toBe("Drop-in Guest");
  });
});

describe("IssueReceiptSheet — submit and remembering", () => {
  it("submits trimmed values", async () => {
    const { onSubmit } = setup();
    fireEvent.change(screen.getByLabelText("Line 1 Description"), {
      target: { value: "  Medlemsavgift  " },
    });
    fireEvent.change(name(), { target: { value: " Anna L " } });
    fireEvent.change(address(), { target: { value: "Storgatan 12" } });
    fireEvent.change(pnr(), { target: { value: "19850314-1234" } });
    fireEvent.click(issueBtn());
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    expect(onSubmit).toHaveBeenCalledWith({
      descriptions: ["Medlemsavgift", "Terminsavgift för badmintonspel, Vårtermin 2027"],
      payer: { name: "Anna L", address: "Storgatan 12", personnummer: "19850314-1234" },
    });
  });

  it("sends null for blank address and personnummer", async () => {
    const { onSubmit } = setup();
    fireEvent.click(issueBtn());
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalled();
    });
    expect(onSubmit.mock.calls[0]?.[0].payer).toEqual({
      name: "Anna Lindqvist",
      address: null,
      personnummer: null,
    });
  });

  it("remember toggle is on by default and writes storage after a successful issue", async () => {
    const { onSubmit } = setup();
    const toggle = screen.getByRole<HTMLInputElement>("switch", {
      name: /Remember on This Device/,
    });
    expect(toggle.checked).toBe(true);
    fireEvent.change(address(), { target: { value: "Storgatan 12" } });
    fireEvent.change(pnr(), { target: { value: "19850314-1234" } });
    expect(window.localStorage.getItem(REMEMBERED_PAYER_KEY)).toBeNull();
    fireEvent.click(issueBtn());
    await waitFor(() => {
      expect(window.localStorage.getItem(REMEMBERED_PAYER_KEY)).not.toBeNull();
    });
    expect(onSubmit).toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem(REMEMBERED_PAYER_KEY) ?? "null")).toEqual({
      memberId: "m1",
      address: "Storgatan 12",
      personnummer: "19850314-1234",
    });
  });

  it("with the toggle off, a successful issue clears storage", async () => {
    window.localStorage.setItem(
      REMEMBERED_PAYER_KEY,
      JSON.stringify({ memberId: "m1", address: "Old", personnummer: "19850314-1234" }),
    );
    setup();
    fireEvent.click(screen.getByRole("switch", { name: /Remember on This Device/ }));
    fireEvent.click(issueBtn());
    await waitFor(() => {
      expect(window.localStorage.getItem(REMEMBERED_PAYER_KEY)).toBeNull();
    });
  });

  it("does not touch storage when the issue fails", async () => {
    window.localStorage.setItem(
      REMEMBERED_PAYER_KEY,
      JSON.stringify({ memberId: "m1", address: "Old", personnummer: "" }),
    );
    setup({ onSubmit: vi.fn(() => Promise.reject(new Error("boom"))) });
    fireEvent.change(address(), { target: { value: "New street" } });
    fireEvent.click(issueBtn());
    await screen.findByRole("alert");
    expect(JSON.parse(window.localStorage.getItem(REMEMBERED_PAYER_KEY) ?? "null")).toEqual({
      memberId: "m1",
      address: "Old",
      personnummer: "",
    });
  });

  it("prefills address and personnummer from this device in issue mode for the same member only", () => {
    window.localStorage.setItem(
      REMEMBERED_PAYER_KEY,
      JSON.stringify({ memberId: "m1", address: "Storgatan 12", personnummer: "19850314-1234" }),
    );
    const { unmount } = setup();
    expect(address().value).toBe("Storgatan 12");
    expect(pnr().value).toBe("19850314-1234");
    unmount();

    setup({ memberId: "m2" });
    expect(address().value).toBe("");
    expect(pnr().value).toBe("");
    expect(window.localStorage.getItem(REMEMBERED_PAYER_KEY)).toBeNull();
  });

  it("ignores onClose while submit is busy", async () => {
    let resolve: () => void = () => undefined;
    const onSubmit = vi.fn<IssueReceiptSheetProps["onSubmit"]>(
      () =>
        new Promise<void>((r) => {
          resolve = r;
        }),
    );
    const { onClose } = setup({ onSubmit });
    fireEvent.click(issueBtn());
    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      resolve();
      await Promise.resolve();
    });
  });

  it("rememberPayer={false}: no toggle, no prefill from storage, no writes", async () => {
    window.localStorage.setItem(
      REMEMBERED_PAYER_KEY,
      JSON.stringify({ address: "Storgatan 12", personnummer: "19850314-1234" }),
    );
    const setItem = vi.spyOn(window.localStorage, "setItem");
    const getItem = vi.spyOn(window.localStorage, "getItem");
    const removeItem = vi.spyOn(window.localStorage, "removeItem");
    const { onSubmit } = setup({ rememberPayer: false });
    expect(screen.queryByRole("switch")).toBeNull();
    expect(address().value).toBe("");
    expect(pnr().value).toBe("");
    expect(getItem).not.toHaveBeenCalled();
    fireEvent.change(address(), { target: { value: "Admin typed" } });
    fireEvent.click(issueBtn());
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalled();
    });
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("shows a spinner and disables the button while the issue is pending", async () => {
    let resolve: () => void = () => undefined;
    const onSubmit = vi.fn<IssueReceiptSheetProps["onSubmit"]>(
      () =>
        new Promise<void>((r) => {
          resolve = r;
        }),
    );
    setup({ onSubmit });
    fireEvent.click(issueBtn());
    expect(issueBtn().disabled).toBe(true);
    expect(issueBtn().getAttribute("aria-busy")).toBe("true");
    expect(issueBtn().querySelector(".bcq-rcpt-spinner")).not.toBeNull();
    fireEvent.click(issueBtn());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolve();
      await Promise.resolve();
    });
    expect(issueBtn().disabled).toBe(false);
  });
});

describe("IssueReceiptSheet — errors and refresh", () => {
  it("on rejection keeps every typed value, shows one error banner without redundant Try Again, and primary button re-submits", async () => {
    const onSubmit = vi
      .fn<IssueReceiptSheetProps["onSubmit"]>()
      .mockRejectedValueOnce(new Error("Couldn't issue the receipt"))
      .mockResolvedValueOnce(undefined);
    setup({ onSubmit });
    fireEvent.change(address(), { target: { value: "Storgatan 12" } });
    fireEvent.change(screen.getByLabelText("Line 1 Description"), { target: { value: "Edited" } });
    fireEvent.click(issueBtn());
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Couldn't issue the receipt")).toBeTruthy();
    expect(within(alert).queryByRole("button", { name: "Try Again" })).toBeNull();
    expect(address().value).toBe("Storgatan 12");
    expect(screen.getByLabelText<HTMLTextAreaElement>("Line 1 Description").value).toBe("Edited");
    fireEvent.click(issueBtn());
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("shows an error passed in via the error prop", () => {
    setup({ error: "Something went wrong" });
    expect(within(screen.getByRole("alert")).getByText("Something went wrong")).toBeTruthy();
  });

  it("when lines are refreshed (stale preview) the payer fields keep their typed values", () => {
    const { rerender, props } = setup();
    fireEvent.change(address(), { target: { value: "Typed address" } });
    fireEvent.change(pnr(), { target: { value: "19850314-1234" } });
    const refreshed = [
      { description: "Medlemsavgift, Vårtermin 2027", unitPriceSek: 150, quantity: 1, sumSek: 150 },
      {
        description: "Terminsavgift för badmintonspel, Vårtermin 2027",
        unitPriceSek: 120,
        quantity: 8,
        sumSek: 960,
      },
    ];
    rerender(<IssueReceiptSheet {...props} lines={refreshed} />);
    expect(address().value).toBe("Typed address");
    expect(pnr().value).toBe("19850314-1234");
    expect(screen.getByText("120 kr × 8 = 960 kr")).toBeTruthy();
    expect(screen.getByText("1 110 kr")).toBeTruthy();
  });
});

describe("IssueReceiptSheet — reissue mode", () => {
  const reissue: Partial<IssueReceiptSheetProps> = {
    mode: "reissue",
    receiptNumber: "20270004",
    alreadyOnReceipts: [],
    initialPayer: {
      name: "Anna Lindqvist",
      address: "Snapshot street 1",
      personnummer: "19850314-1234",
    },
  };

  it("uses the Fix Receipt title, the reissue helper and the Reissue Receipt button", () => {
    setup(reissue);
    expect(screen.getByRole("dialog", { name: "Fix Receipt 20270004" })).toBeTruthy();
    expect(
      screen.getByText("You'll get a new receipt number. The old one is marked as replaced."),
    ).toBeTruthy();
    expect(screen.queryByText(/Once issued, these items can't go on another receipt/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Issue Receipt" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reissue Receipt" })).toBeTruthy();
  });

  it("prefills the payer from the snapshot, not from this device", () => {
    window.localStorage.setItem(
      REMEMBERED_PAYER_KEY,
      JSON.stringify({ address: "Device street", personnummer: "19000101-0000" }),
    );
    setup(reissue);
    expect(address().value).toBe("Snapshot street 1");
    expect(pnr().value).toBe("19850314-1234");
  });

  it("is axe-clean", async () => {
    setup(reissue);
    await expectAxeClean(document.body);
  });
});

describe("IssueReceiptSheet — readOnlyDetails (member mode)", () => {
  it("renders lines and payer name read-only while keeping Address and Personnummer editable", async () => {
    const { onSubmit } = setup({ readOnlyDetails: true });
    expect(screen.queryByLabelText("Name")).toBeNull();
    expect(screen.queryByLabelText("Line 1 Description")).toBeNull();
    expect(screen.getByText("Anna Lindqvist")).toBeTruthy();
    expect(
      screen.getByText("Uses your profile name. Update it in Profile if needed."),
    ).toBeTruthy();
    expect(screen.getByText("Medlemsavgift, Vårtermin 2027")).toBeTruthy();
    expect(screen.getByText("1 230 kr")).toBeTruthy();
    // Only Address and Personnummer are textboxes.
    expect(screen.getAllByRole("textbox")).toHaveLength(2);

    fireEvent.change(address(), { target: { value: "Storgatan 12" } });
    fireEvent.change(pnr(), { target: { value: "19850314-1234" } });
    fireEvent.click(issueBtn());
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    expect(onSubmit).toHaveBeenCalledWith({
      descriptions: [
        "Medlemsavgift, Vårtermin 2027",
        "Terminsavgift för badmintonspel, Vårtermin 2027",
      ],
      payer: { name: "Anna Lindqvist", address: "Storgatan 12", personnummer: "19850314-1234" },
    });
  });

  it("is axe-clean in read-only details mode", async () => {
    setup({ readOnlyDetails: true });
    await expectAxeClean(document.body);
  });
});
