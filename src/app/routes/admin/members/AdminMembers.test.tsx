import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../../api/client";
import { ToastProvider } from "../../../components/ui/Toast";
import { registeredFrontendRoutes } from "../../registry";
import { AdminMembers } from "./AdminMembers";

interface Row {
  id: string;
  displayName: string;
  rosterName: string | null;
  email: string | null;
  role: "member" | "admin";
  status: "pending" | "active" | "inactive" | "erased";
  paymentRef: string;
}

const ada: Row = {
  id: "m1",
  displayName: "Ada Lovelace",
  rosterName: null,
  email: "ada@example.com",
  role: "admin",
  status: "active",
  paymentRef: "BC-ADA",
};
const bo: Row = { ...ada, id: "m2", displayName: "Bo Berg", role: "member", paymentRef: "BC-BO" };
const cy: Row = {
  ...bo,
  id: "m3",
  displayName: "Cy Dahl",
  status: "inactive",
  paymentRef: "BC-CY",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setup(
  rows: Row[],
  patch: (path: string, body: unknown) => Response = () => json(200, {}),
  meId: string | null = null,
) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const fetch = vi.fn((input: string, init?: RequestInit) => {
    const path = input.replace("/api/v1", "");
    const method = init?.method ?? "GET";
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    if (method === "GET" && path === "/me") {
      return Promise.resolve(meId ? json(200, { id: meId }) : json(404, { error: "not_found" }));
    }
    if (method === "GET") return Promise.resolve(json(200, { members: rows }));
    return Promise.resolve(patch(path, body));
  });
  configureApiClient({ fetch });
  render(
    <ToastProvider>
      <AdminMembers />
    </ToastProvider>,
  );
  return calls;
}

beforeEach(() => {
  window.history.pushState({}, "", "/admin/members");
});
afterEach(() => {
  cleanup();
  configureApiClient({});
});

describe("admin members page", () => {
  it("is registered at /admin/members", () => {
    expect(registeredFrontendRoutes().map((r) => r.path)).toContain("/admin/members");
  });

  it("lists members with compact cards (no inline action buttons) and overflow trigger", async () => {
    setup([ada, bo, cy]);
    const item = await screen.findByRole("listitem", { name: /Bo Berg/ });
    expect(within(item).getByText("BC-BO")).toBeTruthy();
    expect(within(item).getByText("Active")).toBeTruthy();
    expect(within(item).getByText("Member")).toBeTruthy();
    expect(within(item).getByText("ada@example.com")).toBeTruthy();
    expect(within(item).queryByRole("button", { name: "Make admin" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Edit payment reference" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Deactivate" })).toBeNull();
    expect(within(item).getByRole("button", { name: "Actions for Bo Berg" })).toBeTruthy();

    const gone = screen.getByRole("listitem", { name: /Cy Dahl/ });
    expect(within(gone).getByText("Inactive")).toBeTruthy();
    expect(within(screen.getByRole("listitem", { name: /Ada/ })).getByText("Admin")).toBeTruthy();
  });

  it("shows an empty state and an error state with retry", async () => {
    setup([]);
    expect(await screen.findByText(/No members/i)).toBeTruthy();
    cleanup();
    configureApiClient({ fetch: () => Promise.resolve(json(403, { error: "forbidden" })) });
    render(
      <ToastProvider>
        <AdminMembers />
      </ToastProvider>,
    );
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try Again" })).toBeTruthy();
  });

  it("promoting via the action sheet PATCHes the role and refreshes the list", async () => {
    const calls = setup([ada, bo]);
    const item = await screen.findByRole("listitem", { name: /Bo Berg/ });
    fireEvent.click(within(item).getByRole("button", { name: "Actions for Bo Berg" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/BC-BO/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Make Admin" }));
    await waitFor(() => {
      expect(calls).toContainEqual({
        method: "PATCH",
        path: "/members/m2/role",
        body: { role: "admin" },
      });
    });
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "GET" && c.path === "/admin/members")).toHaveLength(
        2,
      );
    });
  });

  it("deactivating transitions the sheet to a confirmation step that names the consequence", async () => {
    const calls = setup([ada, bo]);
    const item = await screen.findByRole("listitem", { name: /Bo Berg/ });
    fireEvent.click(within(item).getByRole("button", { name: "Actions for Bo Berg" }));
    const sheet = await screen.findByRole("dialog");
    fireEvent.click(within(sheet).getByRole("button", { name: "Deactivate Member" }));
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);

    const confirm = await screen.findByRole("dialog", { name: /Deactivate Bo Berg\?/i });
    expect(within(confirm).getByText(/future RSVPs/i)).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: "Deactivate" }));
    await waitFor(() => {
      expect(calls).toContainEqual({
        method: "PATCH",
        path: "/members/m2/status",
        body: { status: "inactive" },
      });
    });
  });

  it("an inactive member can be reactivated from the action sheet", async () => {
    const calls = setup([ada, cy]);
    const item = await screen.findByRole("listitem", { name: /Cy Dahl/ });
    fireEvent.click(within(item).getByRole("button", { name: "Actions for Cy Dahl" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Reactivate" }));
    await waitFor(() => {
      expect(calls).toContainEqual({
        method: "PATCH",
        path: "/members/m3/status",
        body: { status: "active" },
      });
    });
  });

  it("shows the server's last-admin refusal in plain words", async () => {
    setup([ada], () => json(409, { error: "last_admin" }));
    const item = await screen.findByRole("listitem", { name: /Ada/ });
    fireEvent.click(within(item).getByRole("button", { name: "Actions for Ada Lovelace" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove Admin" }));
    expect(await screen.findByText(/last admin/i)).toBeTruthy();
  });

  it("edits the payment reference from the action sheet and explains a clash", async () => {
    const calls = setup([ada, bo], (_path, body) =>
      (body as { paymentRef?: string }).paymentRef === "BC-ADA"
        ? json(409, { error: "payment_ref_taken" })
        : json(200, {}),
    );
    const item = await screen.findByRole("listitem", { name: /Bo Berg/ });
    fireEvent.click(within(item).getByRole("button", { name: "Actions for Bo Berg" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit Payment Reference" }));
    const input = await screen.findByLabelText("Payment reference");
    fireEvent.change(input, { target: { value: "BC-ADA" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/already used/i)).toBeTruthy();

    fireEvent.change(input, { target: { value: "BC-NEW" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(calls).toContainEqual({
        method: "PATCH",
        path: "/members/m2",
        body: { paymentRef: "BC-NEW" },
      });
    });
  });

  it("lets an admin approve a pending member directly", async () => {
    const pending: Row = {
      ...bo,
      id: "m4",
      displayName: "Dee Direct",
      status: "pending",
      paymentRef: "BC-DEE",
    };
    const calls = setup([ada, pending]);
    const item = await screen.findByRole("listitem", { name: /Dee Direct/ });
    fireEvent.click(within(item).getByRole("button", { name: "Approve Dee Direct" }));
    await waitFor(() => {
      expect(calls).toContainEqual({
        method: "POST",
        path: "/members/m4/approve",
        body: undefined,
      });
    });
  });

  it("filters by search and quick filter chips, and shows Clear Filters empty state", async () => {
    setup([ada, bo, cy]);
    await screen.findByRole("listitem", { name: /Ada Lovelace/ });

    expect(screen.getByRole("link", { name: /Invite/i }).getAttribute("href")).toBe(
      "/admin/approvals",
    );

    fireEvent.click(screen.getByRole("button", { name: /Admins \(1\)/i }));
    expect(screen.getByRole("listitem", { name: /Ada Lovelace/ })).toBeTruthy();
    expect(screen.queryByRole("listitem", { name: /Bo Berg/ })).toBeNull();

    const search = screen.getByLabelText("Search members");
    fireEvent.change(search, { target: { value: "zzzz-no-match" } });
    expect(screen.getByText("No Matching Members")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clear Filters" }));
    expect(screen.getByRole("listitem", { name: /Bo Berg/ })).toBeTruthy();
    expect(screen.getByRole("listitem", { name: /Cy Dahl/ })).toBeTruthy();
  });

  it("filters to pending members who need approval and shows a clean empty state when none are pending", async () => {
    const pending: Row = {
      ...bo,
      id: "m4",
      displayName: "Dee Direct",
      status: "pending",
      paymentRef: "BC-DEE",
    };
    setup([ada, bo, cy, pending]);
    await screen.findByRole("listitem", { name: /Ada Lovelace/ });

    const pendingBtn = screen.getByRole("button", { name: /Pending \(1\)/i });
    expect(pendingBtn.className).toContain("bcq-filter-chip--attention");
    fireEvent.click(pendingBtn);

    expect(screen.getByRole("listitem", { name: /Dee Direct/ })).toBeTruthy();
    expect(screen.queryByRole("listitem", { name: /Ada Lovelace/ })).toBeNull();
    expect(screen.queryByRole("listitem", { name: /Bo Berg/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Approve Dee Direct" })).toBeTruthy();

    cleanup();
    setup([ada, bo, cy]);
    await screen.findByRole("listitem", { name: /Ada Lovelace/ });

    const zeroPendingBtn = screen.getByRole("button", { name: /Pending \(0\)/i });
    expect(zeroPendingBtn.className).not.toContain("bcq-filter-chip--attention");
    fireEvent.click(zeroPendingBtn);

    expect(screen.getByText("No Pending Approvals")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show All Members" }));
    expect(screen.getByRole("listitem", { name: /Ada Lovelace/ })).toBeTruthy();
  });

  it("shows You badge and disables self-demotion and self-deactivation for signed-in admin", async () => {
    setup([ada, bo], undefined, "m1");
    const selfItem = await screen.findByRole("listitem", { name: /Ada Lovelace/ });
    expect(within(selfItem).getByText("You")).toBeTruthy();

    fireEvent.click(within(selfItem).getByRole("button", { name: "Actions for Ada Lovelace" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByRole<HTMLButtonElement>("button", { name: "Remove Admin" }).disabled,
    ).toBe(true);
    expect(
      within(dialog).getByRole<HTMLButtonElement>("button", { name: "Deactivate Member" }).disabled,
    ).toBe(true);
    expect(
      within(dialog).getByRole<HTMLButtonElement>("button", { name: "Edit Payment Reference" })
        .disabled,
    ).toBe(false);
    expect(within(dialog).getByText(/your own account/i)).toBeTruthy();
  });
});
