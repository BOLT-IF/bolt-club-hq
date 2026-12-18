import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { configureApiClient } from "../../api/client";
import type { EventDetail, EventViewer } from "../../api/events";
import { EventEditPanel } from "./edit";

const baseEvent: EventDetail = {
  id: "evt_1",
  slug: "thu-mix-1",
  seriesId: "ser_1",
  kind: "series",
  title: "Thursday Mixed #1",
  format: "Mixed Doubles",
  startsAt: "2027-04-01T18:00:00.000Z",
  endsAt: "2027-04-01T19:30:00.000Z",
  location: "Hall X",
  capacity: 12,
  adhocFee: 100,
  maxGuestsPerMember: 1,
  rsvpCloseAt: "2027-04-01T12:00:00.000Z",
  allocationMode: "tiered",
  status: "scheduled",
  readOnly: false,
};

const managerViewer: EventViewer = { canManage: true, canSeeAttendees: true };

afterEach(() => {
  cleanup();
  configureApiClient({});
});

describe("EventEditPanel (S4.4c)", () => {
  it("renders nothing for non-managers or cancelled events", () => {
    const { container: c1 } = render(
      <EventEditPanel event={baseEvent} viewer={{ canManage: false, canSeeAttendees: true }} />,
    );
    expect(c1.firstChild).toBeNull();

    const { container: c2 } = render(
      <EventEditPanel event={{ ...baseEvent, status: "cancelled" }} viewer={managerViewer} />,
    );
    expect(c2.firstChild).toBeNull();
  });

  it("locks the fee input when the event is closed", () => {
    render(<EventEditPanel event={{ ...baseEvent, status: "closed" }} viewer={managerViewer} />);
    const feeInput = screen.getByLabelText<HTMLInputElement>(/Drop-in fee/i);
    expect(feeInput.disabled).toBe(true);
    expect(screen.getByText(/Fee cannot change after close/i)).toBeTruthy();
  });

  it("submits details changes with an Idempotency-Key", async () => {
    let sentBody: Record<string, unknown> | null = null;
    let sentKey: string | null = null;
    configureApiClient({
      fetch: (input, init) => {
        if (input === "/api/v1/events/evt_1/details" && init?.method === "PATCH") {
          sentBody = JSON.parse(typeof init.body === "string" ? init.body : "{}") as Record<
            string,
            unknown
          >;
          sentKey = new Headers(init.headers).get("Idempotency-Key");
          return Promise.resolve(
            new Response(JSON.stringify({ event: baseEvent }), { status: 200 }),
          );
        }
        return Promise.resolve(new Response("not found", { status: 404 }));
      },
    });

    render(<EventEditPanel event={baseEvent} viewer={managerViewer} />);
    fireEvent.change(screen.getByLabelText(/Location/i), { target: { value: "Hall Y" } });
    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));

    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("Changes saved");
    });
    expect(sentKey).toBeTruthy();
    expect(sentBody).toMatchObject({ location: "Hall Y", adhocFee: 100 });
  });

  it("confirms and cancels an event", async () => {
    let cancelCalled = false;
    configureApiClient({
      fetch: (input, init) => {
        if (input === "/api/v1/events/evt_1/cancel" && init?.method === "POST") {
          cancelCalled = true;
          return Promise.resolve(
            new Response(JSON.stringify({ event: { ...baseEvent, status: "cancelled" } }), {
              status: 200,
            }),
          );
        }
        return Promise.resolve(new Response("not found", { status: 404 }));
      },
    });

    render(<EventEditPanel event={baseEvent} viewer={managerViewer} />);
    fireEvent.click(screen.getByRole("button", { name: /Cancel event/i }));
    const confirmButtons = screen.getAllByRole("button", { name: /Cancel event/i });
    const confirmBtn = confirmButtons[confirmButtons.length - 1];
    if (!confirmBtn) throw new Error("Confirm button not found");
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(cancelCalled).toBe(true);
      expect(screen.getByText(/Event cancelled/i)).toBeTruthy();
    });
  });

  it("formats and saves start/end times in Europe/Stockholm regardless of local timezone", async () => {
    vi.stubEnv("TZ", "America/New_York");
    let sentBody: Record<string, unknown> | null = null;
    try {
      configureApiClient({
        fetch: (input, init) => {
          if (input === "/api/v1/events/evt_1/details" && init?.method === "PATCH") {
            sentBody = JSON.parse(typeof init.body === "string" ? init.body : "{}") as Record<
              string,
              unknown
            >;
            return Promise.resolve(
              new Response(JSON.stringify({ event: baseEvent }), { status: 200 }),
            );
          }
          return Promise.resolve(new Response("not found", { status: 404 }));
        },
      });

      render(<EventEditPanel event={baseEvent} viewer={managerViewer} />);
      const startsInput = screen.getByLabelText<HTMLInputElement>(/Starts/i);
      const endsInput = screen.getByLabelText<HTMLInputElement>(/Ends/i);

      // 2027-04-01T18:00:00.000Z is 20:00 CEST (UTC+2) in Europe/Stockholm
      expect(startsInput.value).toBe("2027-04-01T20:00");
      expect(endsInput.value).toBe("2027-04-01T21:30");

      fireEvent.change(startsInput, { target: { value: "2027-04-01T20:30" } });
      fireEvent.change(endsInput, { target: { value: "2027-04-01T22:00" } });
      fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));

      await waitFor(() => {
        expect(screen.getByRole("status").textContent).toContain("Changes saved");
      });
      expect(sentBody).toMatchObject({
        startsAt: "2027-04-01T18:30:00.000Z",
        endsAt: "2027-04-01T20:00:00.000Z",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("shows Total Cost (kr) with min 1 and validation message for total-mode events", async () => {
    render(
      <EventEditPanel
        event={{
          ...baseEvent,
          kind: "admin_oneoff",
          seriesId: null,
          adhocFee: 200,
          adhocFeeMode: "total",
        }}
        viewer={managerViewer}
      />,
    );

    const feeInput = screen.getByLabelText<HTMLInputElement>("Total Cost (kr)");
    expect(feeInput.min).toBe("1");

    fireEvent.change(feeInput, { target: { value: "0" } });
    fireEvent.submit(feeInput.closest("form")!);

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Total cost must be a whole number of kronor (1 or more).",
    );
  });

  it("lets organizers switch cost mode on scheduled club and member one-offs, locks on close, and hides mode on series", async () => {
    let sentBody: Record<string, unknown> | null = null;
    configureApiClient({
      fetch: (input, init) => {
        if (input === "/api/v1/events/evt_1/details" && init?.method === "PATCH") {
          sentBody = JSON.parse(typeof init.body === "string" ? init.body : "{}") as Record<
            string,
            unknown
          >;
          return Promise.resolve(
            new Response(JSON.stringify({ event: baseEvent }), { status: 200 }),
          );
        }
        return Promise.resolve(new Response("not found", { status: 404 }));
      },
    });

    // Series event hides cost mode toggle.
    render(<EventEditPanel event={baseEvent} viewer={managerViewer} />);
    expect(screen.queryByRole("radiogroup", { name: /cost mode/i })).toBeNull();
    cleanup();

    // Scheduled club one-off can switch per_person -> total and submit adhocFeeMode.
    render(
      <EventEditPanel
        event={{
          ...baseEvent,
          kind: "admin_oneoff",
          seriesId: null,
          adhocFee: 0,
          adhocFeeMode: "per_person",
        }}
        viewer={managerViewer}
      />,
    );
    fireEvent.click(screen.getByRole("radio", { name: "Split total cost" }));
    const totalInput = screen.getByLabelText<HTMLInputElement>("Total Cost (kr)");
    expect(totalInput.value).toBe("");
    fireEvent.change(totalInput, { target: { value: "200" } });
    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));

    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("Changes saved");
    });
    expect(sentBody).toMatchObject({ adhocFee: 200, adhocFeeMode: "total" });
    cleanup();

    // Scheduled member one-off can also edit fee & mode.
    sentBody = null;
    render(
      <EventEditPanel
        event={{
          ...baseEvent,
          kind: "member_oneoff",
          seriesId: null,
          adhocFee: 200,
          adhocFeeMode: "total",
        }}
        viewer={managerViewer}
      />,
    );
    const memberFeeInput = screen.getByLabelText<HTMLInputElement>("Total Cost (kr)");
    expect(memberFeeInput.disabled).toBe(false);
    expect(
      screen.getByText(
        "The split is shown for information. You collect the money outside the app.",
      ),
    ).toBeTruthy();
    fireEvent.change(memberFeeInput, { target: { value: "240" } });
    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("Changes saved");
    });
    expect(sentBody).toMatchObject({ adhocFee: 240, adhocFeeMode: "total" });
    cleanup();

    // Closed one-off disables both mode radios and fee input.
    render(
      <EventEditPanel
        event={{
          ...baseEvent,
          kind: "admin_oneoff",
          seriesId: null,
          status: "closed",
          adhocFee: 200,
          adhocFeeMode: "total",
          settledShareSek: 14,
        }}
        viewer={managerViewer}
      />,
    );
    expect(
      screen.getByRole<HTMLButtonElement>("radio", { name: "Split total cost" }).disabled,
    ).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>("Total Cost (kr)").disabled).toBe(true);
  });
});
