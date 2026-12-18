import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { configureApiClient } from "../../../api/client";
import { registeredFrontendRoutes, resolveRoute } from "../../registry";
import { NewEventPage } from "./NewEventPage";

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function stubApi(responses: Record<string, { status?: number; body: unknown }>) {
  const calls: Call[] = [];
  configureApiClient({
    fetch: (input, init) => {
      calls.push({ url: input, init });
      const hit = responses[`${init?.method ?? "GET"} ${input.replace("/api/v1", "")}`];
      return Promise.resolve(
        new Response(JSON.stringify(hit?.body ?? { error: "not_found" }), {
          status: hit?.status ?? (hit ? 200 : 404),
        }),
      );
    },
  });
  return calls;
}

const me = (role: "member" | "admin") => ({
  "GET /events/oneoff/options": {
    body: {
      canSetFee: role === "admin",
      series: [{ id: "ser_1", name: "Sunday Open", termName: "Spring" }],
      members: [
        { id: "m1", displayName: "Ada Lovelace" },
        { id: "m2", displayName: "Bo Berg" },
      ],
    },
  },
});

function fill() {
  fireEvent.change(screen.getByLabelText(/title/i), { target: { value: "Friday hit" } });
  fireEvent.change(screen.getByLabelText(/date/i), { target: { value: "2027-03-12" } });
  fireEvent.change(screen.getByLabelText(/^start/i), { target: { value: "19:00" } });
  fireEvent.change(screen.getByLabelText(/^end/i), { target: { value: "20:30" } });
  fireEvent.change(screen.getByLabelText(/spots/i), { target: { value: "8" } });
}

beforeEach(() => {
  window.history.replaceState({}, "", "/events/new");
});

afterEach(() => {
  cleanup();
  configureApiClient({});
});

describe("/events/new", () => {
  it("is registered, and wins over /events/:slug", () => {
    expect(registeredFrontendRoutes().map((r) => r.path)).toContain("/events/new");
    expect(resolveRoute("/events/new")?.route.path).toBe("/events/new");
  });

  it("a member sees outside-app cost field, group selector, and no club tiered controls", async () => {
    stubApi(me("member"));
    render(<NewEventPage />);
    expect(await screen.findByLabelText(/title/i)).toBeTruthy();
    expect(screen.getByLabelText(/estimated cost/i)).toBeTruthy();
    expect(screen.getByLabelText(/who can join/i)).toBeTruthy();
    expect(screen.queryByLabelText(/tiered/i)).toBeNull();
    expect(screen.getByText(/settled directly with you/i)).toBeTruthy();
  });

  it("an admin can pick club vs member scope, fee, tiered allocation, and audience group", async () => {
    stubApi(me("admin"));
    render(<NewEventPage />);
    expect(await screen.findByLabelText(/event type/i)).toBeTruthy();
    expect(screen.getByLabelText(/club fee/i)).toBeTruthy();
    expect(screen.getByLabelText(/tiered/i)).toBeTruthy();
    expect(screen.getByLabelText(/who can join/i)).toBeTruthy();
  });

  it("submits Stockholm wall time as UTC with an Idempotency-Key, then opens the event", async () => {
    const calls = stubApi({
      ...me("member"),
      "POST /events": { status: 201, body: { event: { id: "evt_1", slug: "abc123xyz0" } } },
    });
    render(<NewEventPage />);
    await screen.findByLabelText(/title/i);
    fill();
    fireEvent.click(screen.getByRole("button", { name: /create event/i }));

    await waitFor(() => {
      expect(window.location.pathname).toBe("/events/abc123xyz0");
    });
    const post = calls.find((c) => c.init?.method === "POST")!;
    expect(new Headers(post.init!.headers).get("Idempotency-Key")).toBeTruthy();
    expect(JSON.parse(post.init!.body as string)).toEqual({
      title: "Friday hit",
      location: null,
      format: "Men's Doubles",
      // 19:00 Stockholm in March (CET, UTC+1) is 18:00 UTC.
      startsAt: "2027-03-12T18:00:00.000Z",
      endsAt: "2027-03-12T19:30:00.000Z",
      capacity: 8,
      maxGuestsPerMember: 1,
    });
  });

  it("shows the server's validation error in an alert", async () => {
    stubApi({
      ...me("member"),
      "POST /events": {
        status: 400,
        body: { error: "invalid_body", message: "Ends before it starts" },
      },
    });
    render(<NewEventPage />);
    await screen.findByLabelText(/title/i);
    fill();
    fireEvent.click(screen.getByRole("button", { name: /create event/i }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/ends before it starts/i);
  });

  it("has no axe violations", async () => {
    stubApi(me("admin"));
    const { container } = render(<NewEventPage />);
    await screen.findByLabelText(/fee/i);
    const result = await axe.run(container);
    expect(result.violations).toEqual([]);
  });

  it("renders segmented cost mode toggle with accessible radiogroup and 44px touch targets", async () => {
    stubApi(me("member"));
    render(<NewEventPage />);
    const group = await screen.findByRole("radiogroup", { name: "Cost mode" });
    const perPerson = screen.getByRole("radio", { name: "Each attendee pays" });
    const total = screen.getByRole("radio", { name: "Split total cost" });
    expect(group.contains(perPerson)).toBe(true);
    expect(group.contains(total)).toBe(true);
    expect(perPerson.getAttribute("aria-checked")).toBe("true");
    expect(total.getAttribute("aria-checked")).toBe("false");
    expect(perPerson.className).toContain("bcq-segmented__btn");
    expect(total.className).toContain("bcq-segmented__btn");
  });

  it("switches to Total cost (kr), clears 0, and shows scope-dependent helper text", async () => {
    stubApi(me("admin"));
    render(<NewEventPage />);
    await screen.findByLabelText(/club fee/i);

    fireEvent.click(screen.getByRole("radio", { name: "Split total cost" }));
    const totalInput = screen.getByLabelText<HTMLInputElement>("Total cost (kr)");
    expect(totalInput.value).toBe("");
    expect(totalInput.min).toBe("1");
    expect(totalInput.required).toBe(true);
    expect(
      screen.getByText("Each attendee's share is billed through BOLT HQ when RSVPs close."),
    ).toBeTruthy();
    expect(screen.queryByText(/Paid immediate events charge on confirmation/i)).toBeNull();

    // Switching admin scope to member shows member-scope split helper.
    fireEvent.change(screen.getByLabelText(/event type/i), { target: { value: "member" } });
    expect(screen.getByLabelText("Total cost (kr)")).toBeTruthy();
    expect(
      screen.getByText(
        "The split is shown for information. You collect the money outside the app.",
      ),
    ).toBeTruthy();
  });

  it("submits adhocFee and adhocFeeMode: total for both club and member events", async () => {
    const clubCalls = stubApi({
      ...me("admin"),
      "POST /events": { status: 201, body: { event: { id: "evt_1", slug: "club-total" } } },
    });
    render(<NewEventPage />);
    await screen.findByLabelText(/event type/i);
    fill();
    fireEvent.click(screen.getByRole("radio", { name: "Split total cost" }));
    fireEvent.change(screen.getByLabelText("Total cost (kr)"), { target: { value: "200" } });
    fireEvent.click(screen.getByRole("button", { name: /create event/i }));

    await waitFor(() => {
      expect(window.location.pathname).toBe("/events/club-total");
    });
    const clubPost = clubCalls.find((c) => c.init?.method === "POST")!;
    expect(JSON.parse(clubPost.init!.body as string)).toMatchObject({
      eventScope: "club",
      adhocFee: 200,
      adhocFeeMode: "total",
    });

    cleanup();
    window.history.replaceState({}, "", "/events/new");
    const memberCalls = stubApi({
      ...me("member"),
      "POST /events": { status: 201, body: { event: { id: "evt_2", slug: "member-total" } } },
    });
    render(<NewEventPage />);
    await screen.findByLabelText(/title/i);
    fill();
    fireEvent.click(screen.getByRole("radio", { name: "Split total cost" }));
    expect(
      screen.getByText(
        "The split is shown for information. You collect the money outside the app.",
      ),
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Total cost (kr)"), { target: { value: "200" } });
    fireEvent.click(screen.getByRole("button", { name: /create event/i }));

    await waitFor(() => {
      expect(window.location.pathname).toBe("/events/member-total");
    });
    const memberPost = memberCalls.find((c) => c.init?.method === "POST")!;
    expect(JSON.parse(memberPost.init!.body as string)).toMatchObject({
      adhocFee: 200,
      adhocFeeMode: "total",
    });
  });

  it("supports arrow-key roving focus on the cost-mode radiogroup and uses a switch for Tiered Allocation", async () => {
    stubApi(me("admin"));
    render(<NewEventPage />);
    await screen.findByLabelText(/event type/i);

    const perPerson = screen.getByRole("radio", { name: "Each attendee pays" });
    const splitTotal = screen.getByRole("radio", { name: "Split total cost" });
    expect(perPerson.getAttribute("tabindex")).toBe("0");
    expect(splitTotal.getAttribute("tabindex")).toBe("-1");

    perPerson.focus();
    fireEvent.keyDown(perPerson, { key: "ArrowRight" });
    expect(splitTotal.getAttribute("aria-checked")).toBe("true");
    expect(splitTotal.getAttribute("tabindex")).toBe("0");
    expect(perPerson.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(splitTotal);

    fireEvent.keyDown(splitTotal, { key: "ArrowLeft" });
    expect(perPerson.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(perPerson);

    const tieredSwitch = screen.getByRole("switch", { name: /tiered allocation/i });
    expect((tieredSwitch as HTMLInputElement).checked).toBe(true);
  });

  it("has no axe violations in total mode", async () => {
    stubApi(me("admin"));
    const { container } = render(<NewEventPage />);
    await screen.findByLabelText(/fee/i);
    fireEvent.click(screen.getByRole("radio", { name: "Split total cost" }));
    const result = await axe.run(container);
    expect(result.violations).toEqual([]);
  });
});
