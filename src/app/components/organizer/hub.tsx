import { useCallback, useEffect, useState } from "react";

import type { SlotProps } from "../../routes/events/slots";
import { InvitedPlayersSheet } from "../../routes/admin/terms/InvitedPlayersSheet";
import {
  countConfirmedSpotsFromView,
  getEventAttendees,
  RSVP_UPDATED_EVENT,
  type EventAttendeesView,
} from "../rsvp/api";
import { CapacityPanel } from "../rsvp/claim-capacity";
import { BottomSheet, GroupedList, StatusChip } from "../ui";
import { AddPlayerSheet } from "./AddMemberSheet";
import { AttendancePanel, type MarkableAttendance } from "./attendance";
import { EventEditPanel } from "./edit";
import { RosterLinkPanel } from "./roster-link";
import "./hub.css";

type ActiveSheet =
  "attendance" | "add_player" | "capacity" | "roster_link" | "edit" | "invited" | null;

function AttendanceIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9 11l3 3L22 4" />
      <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
    </svg>
  );
}

function CapacityIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  );
}

function DrawLinkIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect width="8" height="4" x="8" y="2" rx="1" ry="1" />
      <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
      <path d="M12 11h4" />
      <path d="M12 16h4" />
      <path d="M8 11h.01" />
      <path d="M8 16h.01" />
    </svg>
  );
}

function EditEventIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <line x1="21" x2="14" y1="4" y2="4" />
      <line x1="10" x2="3" y1="4" y2="4" />
      <line x1="21" x2="12" y1="12" y2="12" />
      <line x1="8" x2="3" y1="12" y2="12" />
      <line x1="21" x2="16" y1="20" y2="20" />
      <line x1="12" x2="3" y1="20" y2="20" />
      <line x1="14" x2="14" y1="2" y2="6" />
      <line x1="8" x2="8" y1="10" y2="14" />
      <line x1="16" x2="16" y1="18" y2="22" />
    </svg>
  );
}

/**
 * Compact Inset Grouped List for organizer controls (`OrganizerToolsSlot`).
 * Keeps infrequent/multi-field admin forms inside Bottom Sheets instead of pinning
 * four full-height cards onto the Event Detail screen.
 */
export function OrganizerToolsHub({ event, viewer }: SlotProps) {
  const [sheet, setSheet] = useState<ActiveSheet>(null);
  const [returnToAttendance, setReturnToAttendance] = useState(false);
  const [attendanceRefresh, setAttendanceRefresh] = useState(0);
  const [draftState, setDraftState] = useState<{
    readonly eventId: string;
    readonly marks: Record<string, MarkableAttendance>;
  }>({ eventId: event.id, marks: {} });
  const [attendeesForAdd, setAttendeesForAdd] = useState<{
    readonly eventId: string;
    readonly data: EventAttendeesView;
  } | null>(null);
  const [attendeesLoading, setAttendeesLoading] = useState(false);
  const [attendeesError, setAttendeesError] = useState<string | null>(null);
  const [capacityOverride, setCapacityOverride] = useState<{
    readonly eventId: string;
    readonly value: number;
  } | null>(null);

  const attendanceDraft = draftState.eventId === event.id ? draftState.marks : {};

  const updateAttendanceDraft = useCallback(
    (
      updater:
        | Record<string, MarkableAttendance>
        | ((prev: Record<string, MarkableAttendance>) => Record<string, MarkableAttendance>),
    ) => {
      setDraftState((prev) => {
        const current = prev.eventId === event.id ? prev.marks : {};
        const nextMarks = typeof updater === "function" ? updater(current) : updater;
        return { eventId: event.id, marks: nextMarks };
      });
    },
    [event.id],
  );

  const loadAttendeesForAdd = useCallback(() => {
    setAttendeesLoading(true);
    setAttendeesError(null);
    getEventAttendees(event.id)
      .then((data) => {
        setAttendeesForAdd({ eventId: event.id, data });
        if (data.capacity > 0) setCapacityOverride({ eventId: event.id, value: data.capacity });
        setAttendeesError(null);
      })
      .catch(() => {
        setAttendeesError("Couldn't load roster. Please try again.");
      })
      .finally(() => {
        setAttendeesLoading(false);
      });
  }, [event.id]);

  const openAddPlayerFromAttendance = useCallback(() => {
    setReturnToAttendance(true);
    setSheet("add_player");
    loadAttendeesForAdd();
  }, [loadAttendeesForAdd]);

  const capacity = capacityOverride?.eventId === event.id ? capacityOverride.value : event.capacity;

  useEffect(() => {
    if (!viewer.canManage || event.status === "cancelled") return;
    const onUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ eventId?: string }>).detail;
      if (!detail.eventId || detail.eventId === event.id) {
        getEventAttendees(event.id)
          .then((data) => {
            if (data.capacity > 0) setCapacityOverride({ eventId: event.id, value: data.capacity });
          })
          .catch(() => {});
      }
    };
    window.addEventListener(RSVP_UPDATED_EVENT, onUpdated);
    return () => {
      window.removeEventListener(RSVP_UPDATED_EVENT, onUpdated);
    };
  }, [viewer.canManage, event.status, event.id]);

  if (!viewer.canManage || event.status === "cancelled") return null;

  const canModifyEvent = !event.readOnly && event.status !== "completed";

  return (
    <div className="bcq-org-hub">
      <GroupedList.Section title="Organizer Tools">
        <GroupedList.Row
          icon={<AttendanceIcon />}
          iconTone="emerald"
          label="Attendance"
          subtitle="Mark who attended or no-showed"
          chevron
          onClick={() => {
            setSheet("attendance");
          }}
        />
        {canModifyEvent ? (
          <GroupedList.Row
            icon={<CapacityIcon />}
            iconTone="neutral"
            label="Event Capacity"
            subtitle="Add or reduce spots"
            trailing={
              <StatusChip tone="neutral">
                <span className="bcq-org-hub__num">{capacity} spots</span>
              </StatusChip>
            }
            chevron
            onClick={() => {
              setSheet("capacity");
            }}
          />
        ) : null}
        <GroupedList.Row
          icon={<DrawLinkIcon />}
          iconTone="amber"
          label="Roster & Draw Link"
          subtitle="Copy player list or open draw generator"
          chevron
          onClick={() => {
            setSheet("roster_link");
          }}
        />
        {canModifyEvent ? (
          <GroupedList.Row
            icon={<EditEventIcon />}
            iconTone="neutral"
            label="Edit or Cancel Event"
            subtitle="Time, location, fee, or cancellation"
            chevron
            onClick={() => {
              setSheet("edit");
            }}
          />
        ) : null}
        {event.seriesId && event.seriesAccessMode === "restricted" ? (
          <GroupedList.Row
            icon={<CapacityIcon />}
            iconTone="amber"
            label="Invited Players"
            subtitle="Manage who can join this series"
            chevron
            onClick={() => {
              setSheet("invited");
            }}
          />
        ) : null}
      </GroupedList.Section>

      <BottomSheet
        open={sheet === "attendance"}
        title="Attendance"
        onClose={() => {
          setReturnToAttendance(false);
          setSheet(null);
        }}
      >
        <div className="bcq-sheet-embed">
          <AttendancePanel
            event={{ ...event, capacity }}
            viewer={viewer}
            draft={attendanceDraft}
            onDraftChange={updateAttendanceDraft}
            onOpenAddPlayer={openAddPlayerFromAttendance}
            refreshSignal={attendanceRefresh}
          />
        </div>
      </BottomSheet>

      {sheet === "add_player" ? (
        <AddPlayerSheet
          open
          event={{ ...event, capacity }}
          attendees={attendeesForAdd?.eventId === event.id ? attendeesForAdd.data.attendees : []}
          attendeesLoading={attendeesLoading}
          attendeesError={attendeesError}
          onRetryAttendees={loadAttendeesForAdd}
          confirmedSpots={
            attendeesForAdd?.eventId === event.id
              ? countConfirmedSpotsFromView(attendeesForAdd.data)
              : 0
          }
          capacity={
            attendeesForAdd?.eventId === event.id && attendeesForAdd.data.capacity > 0
              ? attendeesForAdd.data.capacity
              : capacity
          }
          onClose={() => {
            if (returnToAttendance) {
              setReturnToAttendance(false);
              setSheet("attendance");
            } else {
              setSheet(null);
            }
          }}
          onAdded={() => {
            setAttendanceRefresh((n) => n + 1);
          }}
        />
      ) : null}

      <BottomSheet
        open={sheet === "capacity"}
        title="Event Capacity"
        onClose={() => {
          setSheet(null);
        }}
      >
        <div className="bcq-sheet-embed">
          <CapacityPanel event={{ ...event, capacity }} viewer={viewer} />
        </div>
      </BottomSheet>

      <BottomSheet
        open={sheet === "roster_link"}
        title="Roster & Draw"
        onClose={() => {
          setSheet(null);
        }}
      >
        <div className="bcq-sheet-embed">
          <RosterLinkPanel event={event} viewer={viewer} />
        </div>
      </BottomSheet>

      <BottomSheet
        open={sheet === "edit"}
        title="Manage Event"
        onClose={() => {
          setSheet(null);
        }}
      >
        <div className="bcq-sheet-embed">
          <EventEditPanel event={event} viewer={viewer} />
        </div>
      </BottomSheet>

      {event.seriesId && event.seriesAccessMode === "restricted" ? (
        <InvitedPlayersSheet
          open={sheet === "invited"}
          seriesId={event.seriesId}
          onClose={() => {
            setSheet(null);
          }}
        />
      ) : null}
    </div>
  );
}
