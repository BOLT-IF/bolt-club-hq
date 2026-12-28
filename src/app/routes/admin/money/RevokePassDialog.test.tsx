import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../../api/client";
import { ToastProvider } from "../../../components/ui";
import { RevokePassDialog } from "./RevokePassDialog";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  cleanup();
  configureApiClient({});
});

const renderDialog = (props: Partial<Parameters<typeof RevokePassDialog>[0]> = {}) =>
  render(
    <ToastProvider>
      <RevokePassDialog
        target={{
          passId: "pas_1",
          memberName: "Bo Berg",
          seriesLabel: "Monday MD",
        }}
        onClose={vi.fn()}
        onRevoked={vi.fn()}
        {...props}
      />
    </ToastProvider>,
  );

describe("RevokePassDialog (A10)", () => {
  it("keeps Confirm Revocation disabled while loading and when preview fails (never guesses full price)", async () => {
    let fail = true;
    configureApiClient({
      fetch: vi.fn((input: string) => {
        if (input === "/api/v1/admin/passes/pas_1/revoke-preview") {
          return fail
            ? Promise.resolve(json(500, { error: "boom" }))
            : Promise.resolve(
                json(200, {
                  unpaidSek: 900,
                  reverseAmountSek: 600,
                  waiverCoverSek: 300,
                  overdueClosedCount: 0,
                  affectedOpenSessions: [],
                  retroChargedSessions: [],
                  totalRetroChargeSek: 0,
                }),
              );
        }
        return Promise.resolve(json(404, { error: "unexpected" }));
      }),
    });

    renderDialog();
    const confirmBtn = screen.getByRole<HTMLButtonElement>("button", {
      name: "Confirm Revocation",
    });
    expect(confirmBtn.disabled).toBe(true);

    expect(await screen.findByText(/couldn’t load the revocation preview/i)).toBeTruthy();
    expect(confirmBtn.disabled).toBe(true);

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
    expect(await screen.findByText("600 kr")).toBeTruthy();
    expect(confirmBtn.disabled).toBe(false);
  });

  it("shows exact preview breakdown (waiver, overdue closes, affected open dates & guests, retro charges) and revokes with Idempotency-Key", async () => {
    const calls: Array<{ method: string; path: string; key: string | null }> = [];
    const onRevoked = vi.fn();

    configureApiClient({
      fetch: vi.fn((input: string, init?: RequestInit) => {
        const path = input.replace("/api/v1", "");
        const method = init?.method ?? "GET";
        calls.push({ method, path, key: new Headers(init?.headers).get("Idempotency-Key") });
        if (method === "GET" && path === "/admin/passes/pas_1/revoke-preview") {
          return Promise.resolve(
            json(200, {
              unpaidSek: 600,
              reverseAmountSek: 600,
              waiverCoverSek: 300,
              overdueClosedCount: 1,
              affectedOpenSessions: [
                {
                  eventId: "evt_open",
                  title: "Monday MD #4",
                  startsAt: "2027-03-22T18:00:00.000Z",
                  rsvpCloseAt: "2027-03-21T18:00:00.000Z",
                  adhocFee: 85,
                  activeGuestCount: 2,
                },
              ],
              retroChargedSessions: [
                {
                  eventId: "evt_past",
                  title: "Monday MD #2",
                  startsAt: "2027-03-08T18:00:00.000Z",
                  adhocFee: 85,
                },
              ],
              totalRetroChargeSek: 85,
            }),
          );
        }
        return Promise.resolve(json(200, { pass: { id: "pas_1", status: "revoked" } }));
      }),
    });

    const { container } = renderDialog({ onRevoked });
    expect(await screen.findByText("600 kr")).toBeTruthy();
    expect(screen.getByText(/300 kr waiver/i)).toBeTruthy();
    expect(screen.getByText(/1 overdue session was closed/i)).toBeTruthy();
    expect(screen.getByText(/Monday MD #4/)).toBeTruthy();
    expect(screen.getByText(/2 guests/)).toBeTruthy();
    expect(screen.getByText(/Monday MD #2/)).toBeTruthy();
    expect(screen.getByText(/Total retroactive charge: 85 kr/i)).toBeTruthy();

    const results = await axe.run(container);
    expect(results.violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Confirm Revocation" }));
    await waitFor(() => {
      const post = calls.find(
        (c) => c.method === "POST" && c.path === "/admin/passes/pas_1/revoke",
      );
      expect(post?.key).toBeTruthy();
      expect(onRevoked).toHaveBeenCalledTimes(1);
    });
  });
});
