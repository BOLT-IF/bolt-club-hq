import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { settle } from "./a11y";

// WebKit's service worker bypasses Playwright page.route() once sw.js claims the client.
test.use({ serviceWorkers: "block" });

const reply = (status: number, body: unknown) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});

interface CreatedEventState {
  readonly id: string;
  readonly slug: string;
  readonly kind: "admin_oneoff" | "member_oneoff";
  readonly title: string;
  readonly format: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly rsvpCloseAt: string;
  readonly location: string | null;
  readonly capacity: number;
  readonly adhocFee: number;
  readonly adhocFeeMode: "per_person" | "total";
  readonly maxGuestsPerMember: number;
  readonly allocationMode: "tiered" | "instant";
}

async function expectNoAxeViolations(page: Page, step: string) {
  await settle(page);
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(
    results.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(" ")).join(", ")})`),
    `axe on ${step}`,
  ).toEqual([]);
}

async function mockSplitCostApi(page: Page, role: "admin" | "member") {
  const unmocked: string[] = [];
  let closed = false;
  let postPayload: Record<string, unknown> | null = null;
  let createdEvent: CreatedEventState | null = null;

  const isAdmin = role === "admin";
  const meId = isAdmin ? "mem_admin" : "mem_member";
  const meName = isAdmin ? "Admin Alice" : "Member Bob";

  await page.addInitScript(() => {
    window.localStorage.setItem("bcq.install.dismissed", "1");
  });

  const eventDto = () => {
    if (!createdEvent) return null;
    return {
      id: createdEvent.id,
      slug: createdEvent.slug,
      seriesId: null,
      kind: createdEvent.kind,
      title: createdEvent.title,
      format: createdEvent.format,
      startsAt: createdEvent.startsAt,
      endsAt: createdEvent.endsAt,
      location: createdEvent.location,
      capacity: createdEvent.capacity,
      adhocFee: createdEvent.adhocFee,
      adhocFeeMode: createdEvent.adhocFeeMode,
      settledShareSek: closed ? 14 : null,
      maxGuestsPerMember: createdEvent.maxGuestsPerMember,
      rsvpCloseAt: createdEvent.rsvpCloseAt,
      allocationMode: createdEvent.allocationMode,
      audienceKind: "all",
      audienceLabel: null,
      status: closed ? "closed" : "scheduled",
      readOnly: false,
    };
  };

  // Catch-all registered first (Playwright evaluates routes in reverse order).
  await page.route("**/api/v1/**", (route) => {
    unmocked.push(`${route.request().method()} ${route.request().url()}`);
    return route.abort();
  });

  await page.route("**/api/v1/config", (route) =>
    route.fulfill(reply(200, { flags: { events: true, money: true, inbox: true, polls: true } })),
  );
  await page.route("**/api/v1/me", (route) =>
    route.fulfill(
      reply(200, {
        id: meId,
        displayName: meName,
        role,
        status: "active",
        paymentRef: isAdmin ? "BC-ADMIN" : "BC-BOB",
      }),
    ),
  );
  await page.route("**/api/v1/me/profile", (route) =>
    route.fulfill(
      reply(200, {
        id: meId,
        displayName: meName,
        paymentRef: isAdmin ? "BC-ADMIN" : "BC-BOB",
      }),
    ),
  );
  await page.route("**/api/v1/notifications", (route) =>
    route.fulfill(reply(200, { items: [], unreadCount: 0 })),
  );
  await page.route("**/api/v1/events/oneoff/options", (route) =>
    route.fulfill(
      reply(200, {
        canSetFee: isAdmin,
        series: [],
        members: [],
        feeModes: [
          { value: "per_person", label: "Each attendee pays" },
          {
            value: "total",
            label: "Split total cost",
            hints: {
              club: "Each attendee's share is billed through BOLT HQ when RSVPs close.",
              member: "The split is shown for information. You collect the money outside the app.",
            },
          },
        ],
      }),
    ),
  );
  await page.route("**/api/v1/events{,?*}", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      postPayload = body;
      const scope = body.eventScope === "member" ? "member" : "club";
      const kind = isAdmin && scope === "club" ? "admin_oneoff" : "member_oneoff";
      createdEvent = {
        id: "evt_split_1",
        slug: kind === "admin_oneoff" ? "friday-court-split" : "member-court-split",
        kind,
        title: typeof body.title === "string" ? body.title : "Split Event",
        format: typeof body.format === "string" ? body.format : "Men's Doubles",
        startsAt: typeof body.startsAt === "string" ? body.startsAt : "2027-04-16T17:00:00.000Z",
        endsAt: typeof body.endsAt === "string" ? body.endsAt : "2027-04-16T18:30:00.000Z",
        rsvpCloseAt: "2027-04-15T17:00:00.000Z",
        location: typeof body.location === "string" ? body.location : null,
        capacity: Number(body.capacity ?? 15),
        adhocFee: Number(body.adhocFee ?? 200),
        adhocFeeMode: body.adhocFeeMode === "total" ? "total" : "per_person",
        maxGuestsPerMember: Number(body.maxGuestsPerMember ?? 1),
        allocationMode: body.allocationMode === "tiered" ? "tiered" : "instant",
      };
      await route.fulfill(reply(201, { event: { id: createdEvent.id, slug: createdEvent.slug } }));
      return;
    }
    const dto = eventDto();
    await route.fulfill(reply(200, { events: dto ? [dto] : [] }));
  });
  await page.route("**/api/v1/events/by-slug/*", (route) => {
    const dto = eventDto();
    if (!dto) return route.fulfill(reply(404, { error: "not_found" }));
    return route.fulfill(
      reply(200, {
        event: dto,
        viewer: { canManage: true, canSeeAttendees: true },
      }),
    );
  });
  await page.route("**/api/v1/events/*/rsvp", (route) => {
    const confirmed = closed || createdEvent?.kind === "member_oneoff";
    return route.fulfill(
      reply(200, {
        rsvp: {
          id: "rsvp_1",
          status: confirmed ? "confirmed" : "requested",
          tier: 2,
          guests: [],
        },
      }),
    );
  });
  await page.route("**/api/v1/events/*/rsvp/postclose", (route) =>
    route.fulfill(
      reply(200, {
        rsvp: { id: "rsvp_1", status: "confirmed", tier: 2, guests: [] },
        freeSpots: 0,
        waitlistCount: 0,
        isPastCutoff: false,
        contactNames: ["Admin Alice"],
      }),
    ),
  );
  await page.route("**/api/v1/events/*/attendees", (route) => {
    const confirmedCount = closed ? 15 : 1;
    const status = closed || createdEvent?.kind === "member_oneoff" ? "confirmed" : "requested";
    return route.fulfill(
      reply(200, {
        eventId: createdEvent?.id ?? "evt_split_1",
        capacity: createdEvent?.capacity ?? 15,
        attendees: Array.from({ length: confirmedCount }, (_, i) => ({
          memberId: i === 0 ? meId : `mem_${String(i + 1)}`,
          displayName: i === 0 ? meName : `Player ${String(i + 1)}`,
          status,
          guestCount: 0,
          requestedAt: "2027-04-14T10:00:00.000Z",
        })),
        declined: [],
      }),
    );
  });
  await page.route("**/api/v1/me/ledger", (route) => {
    if (closed && createdEvent && createdEvent.kind === "admin_oneoff") {
      return route.fulfill(
        reply(200, {
          balanceSek: 14,
          owedSek: 14,
          creditSek: 0,
          items: [
            {
              id: "led_split_1",
              kind: "charge",
              reason: "adhoc",
              amountSek: 14,
              status: "unpaid",
              allocatedSek: 0,
              outstandingSek: 14,
              note: null,
              createdAt: "2027-04-15T17:05:00.000Z",
              reversesEntryId: null,
              passId: null,
              eventId: createdEvent.id,
              eventTitle: createdEvent.title,
              eventStartsAt: createdEvent.startsAt,
              guestId: null,
              guestName: null,
            },
          ],
        }),
      );
    }
    return route.fulfill(reply(200, { balanceSek: 0, owedSek: 0, creditSek: 0, items: [] }));
  });
  await page.route("**/api/v1/settings/public", (route) =>
    route.fulfill(
      reply(200, {
        clubName: "BOLT IF",
        bank: { accountHolder: "BOLT IF", bankgiro: "5402-9681", swish: "1234567890" },
        paymentInstructions: "Use your payment reference.",
      }),
    ),
  );
  await page.route("**/api/v1/me/payment-claims", (route) =>
    route.fulfill(reply(200, { claims: [] })),
  );
  await page.route("**/api/v1/passes/offers", (route) =>
    route.fulfill(reply(200, { offers: [], passes: [] })),
  );

  return {
    unmocked,
    getPostPayload: () => postPayload,
    advancePastClose: () => {
      closed = true;
    },
  };
}

test("club total-mode one-off creates split event, hides pre-close estimate, and bills 14 kr share after close", async ({
  page,
}) => {
  const mock = await mockSplitCostApi(page, "admin");

  await page.goto("/events/new");
  await expect(page.getByRole("heading", { level: 1, name: "New Event" })).toBeVisible();

  await page.getByRole("radio", { name: "Split total cost" }).click();
  await expect(page.getByLabel("Total cost (kr)")).toBeVisible();
  await expect(
    page.getByText("Each attendee's share is billed through BOLT HQ when RSVPs close."),
  ).toBeVisible();
  await expectNoAxeViolations(page, "new club total event");

  await page.getByLabel("Title", { exact: true }).fill("Friday Court Split");
  await page.getByLabel("Date", { exact: true }).fill("2027-04-16");
  await page.getByLabel("Start", { exact: true }).fill("19:00");
  await page.getByLabel("End", { exact: true }).fill("20:30");
  await page.getByLabel("Spots", { exact: true }).fill("15");
  await page.getByLabel("Total cost (kr)", { exact: true }).fill("200");
  await page.getByRole("button", { name: "Create Event" }).click();

  await expect(page).toHaveURL(/\/events\/friday-court-split$/);
  expect(mock.getPostPayload()).toMatchObject({
    adhocFee: 200,
    adhocFeeMode: "total",
    capacity: 15,
    eventScope: "club",
  });

  await expect(page.getByText("Cost: 200 kr total, split among attendees")).toBeVisible();
  await expect(page.getByText("Your share is set when RSVPs close.")).toBeVisible();
  await expect(page.getByText(/14 kr|13 kr/)).toHaveCount(0);
  await expectNoAxeViolations(page, "club total pre-close detail");

  mock.advancePastClose();
  await page.reload();

  await expect(page.getByText("Each attendee pays 14 kr")).toBeVisible();
  await expect(page.getByText("200 kr total · Billed via BOLT HQ")).toBeVisible();
  await expectNoAxeViolations(page, "club total post-close detail");

  await page.goto("/money");
  const balance = page.getByRole("region", { name: "Balance" });
  await expect(balance.getByText("14 kr", { exact: true })).toBeVisible();
  await expect(balance.getByText("Balance Due")).toBeVisible();
  const entries = page.getByRole("list", { name: "Ledger entries" });
  await expect(entries.getByText("Friday Court Split")).toBeVisible();
  await expect(entries.getByText("14 kr")).toBeVisible();

  expect(mock.unmocked).toEqual([]);
});

test("member total-mode one-off is display-only and leaves the ledger empty after close", async ({
  page,
}) => {
  const mock = await mockSplitCostApi(page, "member");

  await page.goto("/events/new");
  await expect(page.getByRole("heading", { level: 1, name: "New Event" })).toBeVisible();

  await page.getByRole("radio", { name: "Split total cost" }).click();
  await expect(page.getByLabel("Total cost (kr)")).toBeVisible();
  await expect(
    page.getByText("The split is shown for information. You collect the money outside the app."),
  ).toBeVisible();

  await page.getByLabel("Title", { exact: true }).fill("Member Court Split");
  await page.getByLabel("Date", { exact: true }).fill("2027-04-16");
  await page.getByLabel("Start", { exact: true }).fill("19:00");
  await page.getByLabel("End", { exact: true }).fill("20:30");
  await page.getByLabel("Spots", { exact: true }).fill("15");
  await page.getByLabel("Total cost (kr)", { exact: true }).fill("200");
  await page.getByRole("button", { name: "Create Event" }).click();

  await expect(page).toHaveURL(/\/events\/member-court-split$/);
  await expect(page.getByText("Cost: 200 kr total, split among attendees")).toBeVisible();
  await expect(page.getByText("Settled outside the app")).toBeVisible();
  await expect(page.getByText("Your share is set when RSVPs close.")).toHaveCount(0);

  mock.advancePastClose();
  await page.reload();

  await expect(page.getByText("Each attendee pays 14 kr")).toBeVisible();
  await expect(page.getByText("200 kr total · Settled outside the app")).toBeVisible();

  await page.goto("/money");
  const balance = page.getByRole("region", { name: "Balance" });
  await expect(balance.getByText("0 kr", { exact: true })).toBeVisible();
  await expect(balance.getByText("All Paid")).toBeVisible();
  await expect(page.getByText("No Activity Yet")).toBeVisible();
  await expect(page.getByText("Member Court Split")).toHaveCount(0);

  expect(mock.unmocked).toEqual([]);
});
