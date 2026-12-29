import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { settle } from "./a11y";

test.use({ serviceWorkers: "block" });

const reply = (status: number, body: unknown) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});

async function expectCleanA11yAndNoOverflow(page: Page, label: string) {
  await settle(page);
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth, `no horizontal overflow on ${label}`).toBeLessThanOrEqual(
    overflow.innerWidth + 1,
  );
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(
    results.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(" ")).join(", ")})`),
    `axe on ${label}`,
  ).toEqual([]);
}

interface SeriesStore {
  persona: "admin" | "captain" | "eventOnly";
  accessMode: "open" | "restricted";
  invitedIds: string[];
  eventOnlyBooked: boolean;
}

async function mockInviteOnlyApp(page: Page, store: SeriesStore) {
  await page.addInitScript(() => {
    window.localStorage.setItem("bcq.install.dismissed", "1");
  });

  const startsAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const endsAt = new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString();
  const rsvpCloseAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();

  const members = [
    { id: "mem_admin", displayName: "Admin Alice", rosterName: "Alice" },
    { id: "mem_cap", displayName: "Captain Carl", rosterName: "Carl" },
    { id: "mem_iris", displayName: "Invited Iris", rosterName: "Iris" },
    { id: "mem_eve", displayName: "EventOnly Eve", rosterName: "Eve" },
  ];

  const meFor = () =>
    store.persona === "admin"
      ? {
          id: "mem_admin",
          displayName: "Admin Alice",
          role: "admin",
          status: "active",
          seriesIds: [],
        }
      : store.persona === "captain"
        ? {
            id: "mem_cap",
            displayName: "Captain Carl",
            role: "member",
            status: "active",
            seriesIds: ["ser_1"],
          }
        : {
            id: "mem_eve",
            displayName: "EventOnly Eve",
            role: "member",
            status: "active",
            seriesIds: [],
          };

  await page.route("**/api/v1/**", (route) => route.abort());
  await page.route("**/api/v1/config", (route) =>
    route.fulfill(reply(200, { flags: { events: true, money: true, inbox: true, polls: true } })),
  );
  await page.route("**/api/v1/me", (route) => route.fulfill(reply(200, meFor())));
  await page.route("**/api/v1/me/profile", (route) => route.fulfill(reply(200, meFor())));
  await page.route("**/api/v1/notifications", (route) =>
    route.fulfill(reply(200, { items: [], unreadCount: 0 })),
  );
  await page.route("**/api/v1/members", (route) => route.fulfill(reply(200, { members })));
  await page.route("**/api/v1/me/attendance", (route) =>
    route.fulfill(
      reply(200, {
        stats: { attendedCount: 0, lateCancelledCount: 0, noShowCount: 0 },
        items: [],
      }),
    ),
  );

  const seriesRow = () => ({
    id: "ser_1",
    termId: "trm_1",
    termName: "Spring 2027",
    termStatus: "active",
    name: "Invite-Only Thursday",
    format: "Mixed Doubles",
    level: null,
    weekday: 4,
    startTime: "19:00",
    durationMin: 90,
    location: "Court 1",
    capacity: 8,
    passPrice: 1200,
    discountedPassPrice: null,
    adhocFee: 85,
    maxGuestsDefault: 0,
    rsvpCloseOffsetMin: 720,
    autoPromoteCutoffMin: null,
    shareSlug: "invite-thu",
    skipDates: [],
    skipDatesLocked: true,
    passCap: 8,
    accessMode: store.accessMode,
    invitedCount: store.invitedIds.length,
    canEditAdminFields: store.persona === "admin",
    captains: [{ id: "mem_cap", displayName: "Captain Carl" }],
    passHolders: [],
  });

  const invitationsPayload = () => {
    const invitedSet = new Set(store.invitedIds);
    return {
      series: {
        id: "ser_1",
        name: "Invite-Only Thursday",
        termId: "trm_1",
        accessMode: store.accessMode,
        isClosed: false,
      },
      invited: members
        .filter((m) => invitedSet.has(m.id))
        .map((m) => ({
          memberId: m.id,
          displayName: m.displayName,
          status: "active",
          createdAt: "2027-01-01T10:00:00.000Z",
          hasActivePass: false,
          upcomingBookingCount: 0,
        })),
      automaticAccess: {
        passHolders: [],
        captains: [{ memberId: "mem_cap", displayName: "Captain Carl" }],
      },
      candidates: members.filter((m) => !invitedSet.has(m.id)),
    };
  };

  await page.route("**/api/v1/series", (route) => {
    if (store.persona === "eventOnly") return route.fulfill(reply(200, { series: [] }));
    return route.fulfill(reply(200, { series: [seriesRow()] }));
  });
  await page.route("**/api/v1/series/ser_1", (route) =>
    route.fulfill(reply(200, { series: seriesRow() })),
  );
  await page.route("**/api/v1/series/ser_1/invitations", (route) => {
    if (route.request().method() === "PATCH") {
      const body = JSON.parse(route.request().postData() ?? "{}") as {
        add?: string[];
        remove?: string[];
      };
      const next = new Set(store.invitedIds);
      for (const id of body.add ?? []) next.add(id);
      for (const id of body.remove ?? []) next.delete(id);
      store.invitedIds = [...next];
    }
    return route.fulfill(reply(200, invitationsPayload()));
  });

  const eventDto = () => ({
    id: "evt_1",
    slug: "invite-thu-1",
    seriesId: "ser_1",
    seriesAccessMode: store.accessMode,
    kind: "series",
    title: "Invite-Only Thursday",
    format: "Mixed Doubles",
    startsAt,
    endsAt,
    location: "Court 1",
    capacity: 8,
    adhocFee: 85,
    adhocFeeMode: "per_person",
    settledShareSek: null,
    maxGuestsPerMember: 0,
    rsvpCloseAt,
    allocationMode: "tiered",
    bookingPolicy: "v2",
    status: "scheduled",
    readOnly: false,
  });

  await page.route("**/api/v1/events", (route) => {
    const canSee =
      store.persona !== "eventOnly" ||
      store.invitedIds.includes("mem_eve") ||
      store.eventOnlyBooked;
    return route.fulfill(
      reply(200, {
        events: canSee ? [eventDto()] : [],
        myPassSeriesIds: [],
        now: new Date().toISOString(),
      }),
    );
  });

  await page.route("**/api/v1/events/by-slug/invite-thu-1", (route) => {
    if (
      store.persona === "eventOnly" &&
      !store.invitedIds.includes("mem_eve") &&
      !store.eventOnlyBooked
    ) {
      return route.fulfill(reply(403, { error: "not_eligible" }));
    }
    return route.fulfill(
      reply(200, {
        event: eventDto(),
        viewer: {
          canManage: store.persona !== "eventOnly",
          canSeeAttendees: true,
          eventOnlyAccess: store.persona === "eventOnly" && !store.invitedIds.includes("mem_eve"),
        },
      }),
    );
  });

  await page.route("**/api/v1/events/evt_1/attendees", (route) => {
    const attendees = store.eventOnlyBooked
      ? [
          {
            memberId: "mem_eve",
            displayName: "EventOnly Eve",
            status: "requested",
            guestCount: 0,
            guests: [],
            requestedAt: new Date().toISOString(),
          },
        ]
      : [];
    return route.fulfill(reply(200, { eventId: "evt_1", capacity: 8, attendees, declined: [] }));
  });

  await page.route("**/api/v1/events/evt_1/rsvp", (route) => {
    if (route.request().method() === "DELETE") {
      store.eventOnlyBooked = false;
      return route.fulfill(
        reply(200, { rsvp: { id: "r_eve", status: "cancelled", tier: 2, guests: [] } }),
      );
    }
    return route.fulfill(
      reply(200, {
        rsvp: store.eventOnlyBooked
          ? { id: "r_eve", status: "requested", tier: 2, guests: [] }
          : null,
        coveredByPass: false,
      }),
    );
  });

  await page.route("**/api/v1/events/evt_1/roster/add/preview", (route) =>
    route.fulfill(
      reply(200, {
        preview: {
          policy: "v2",
          eventStatus: "scheduled",
          memberId: "mem_eve",
          memberDisplayName: "EventOnly Eve",
          existingStatus: null,
          alreadyConfirmed: false,
          payerMemberId: "mem_eve",
          payerDisplayName: "EventOnly Eve",
          chargeSek: 0,
          coveredByPass: false,
          hasRetainedCharge: false,
          currentConfirmed: 0,
          currentCapacity: 8,
          finalConfirmed: 1,
          finalCapacity: 8,
          isFull: false,
          beforeStart: true,
          requiresWaiterClaim: false,
          eligibleQueueCount: 0,
          requiresOverride: false,
          displacedOfferCount: 0,
          displacedSeats: [],
          singleEventAccess: true,
          expected: {
            chargeSek: 0,
            finalCapacity: 8,
            displacedOfferCount: 0,
            displacedSeatIds: [],
            currentConfirmed: 0,
          },
        },
      }),
    ),
  );

  await page.route("**/api/v1/events/evt_1/roster/add", (route) => {
    store.eventOnlyBooked = true;
    return route.fulfill(
      reply(200, { rsvp: { id: "r_eve", status: "requested", tier: 2, guests: [] } }),
    );
  });
}

test.describe("S15.2 Invite-Only series & single-event participation (B02, B03)", () => {
  test("captain manages Invited Players outside admin chrome, adds This Event Only, and event-only cancel redirects to Events with History link", async ({
    page,
  }) => {
    const store: SeriesStore = {
      persona: "captain",
      accessMode: "restricted",
      invitedIds: [],
      eventOnlyBooked: false,
    };
    await mockInviteOnlyApp(page, store);

    // 1. Captain reaches /my-series via More sheet (outside /admin/) and adds Invited Iris.
    await page.setViewportSize({ width: 320, height: 667 });
    await page.goto("/");
    await page.getByRole("button", { name: /More/ }).click();
    await page.getByRole("link", { name: /My Series/i }).click();
    await expect(page).toHaveURL(/\/my-series$/);
    await expect(page.getByText("Invite-Only", { exact: true })).toBeVisible();
    await expectCleanA11yAndNoOverflow(page, "my-series 320px");

    await page.getByRole("link", { name: /Invited Players/i }).click();
    await expect(page).toHaveURL(/\/series\/ser_1\/invited$/);
    await expect(
      page.getByText(
        "Adding someone lets them book this series and buy a pass. No message is sent.",
      ),
    ).toBeVisible();
    await page.getByRole("button", { name: /Add Players/i }).click();
    await page.getByRole("checkbox", { name: "Invited Iris" }).click();
    await page.getByRole("button", { name: /Add Selected/i }).click();
    await expect(page.getByText("Invited Iris")).toBeVisible();
    await expectCleanA11yAndNoOverflow(page, "series-invited 320px");

    // 2. Captain opens event and adds EventOnly Eve via This Event Only.
    await page.goto("/events/invite-thu-1");
    await page.getByRole("button", { name: "Add Player", exact: true }).click();
    const eveRow = page.getByRole("button", { name: /EventOnly Eve/i });
    await expect(eveRow).toContainText("This Event Only");
    await eveRow.click();
    await expect(page.getByText(/Not on Invited Players/i)).toBeVisible();
    await page.getByRole("button", { name: "Add for Event" }).click();
    await expect(page.getByText("Added EventOnly Eve.")).toBeVisible();
    await expect(page.getByText("EventOnly Eve", { exact: true })).toBeVisible();

    // 3. Event-only participant cancels booking -> sees last-access warning -> lands on Events with History link.
    store.persona = "eventOnly";
    await page.goto("/events/invite-thu-1");
    await page.getByRole("button", { name: /Cancel Request/i }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(/removes your last access/i);
    await dialog.getByRole("button", { name: "Confirm Cancel" }).click();

    await expect(page).toHaveURL(/\/events$/);
    const notice = page.getByRole("status").filter({ hasText: /invite-only/i });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("Invite-Only Thursday");
    await expect(notice.getByRole("link", { name: /Attendance History/i })).toHaveAttribute(
      "href",
      "/history",
    );
    await expectCleanA11yAndNoOverflow(page, "events-notice 320px");
  });
});
