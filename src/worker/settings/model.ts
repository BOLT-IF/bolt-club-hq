/** Club settings as the API sees them (PLAN §5.1 ClubSettings). Money is whole kronor. */
import type { ReceiptRecipient } from "../../domain/receipts/types";

export interface BankDetails {
  accountHolder?: string;
  bankName?: string;
  accountNumber?: string;
  iban?: string;
  bankgiro?: string;
}

export interface QuietHours {
  /** "HH:MM", 24 h, Stockholm time. */
  start: string;
  end: string;
}

/** Series/event defaults an admin can preset. All whole numbers. */
export const DEFAULT_KEYS = [
  "capacity",
  "durationMin",
  "passPrice",
  "adhocFee",
  "maxGuestsDefault",
  "rsvpCloseOffsetMin",
] as const;
export type DefaultKey = (typeof DEFAULT_KEYS)[number];

export interface ClubSettingsValue {
  clubName: string;
  bank: BankDetails | null;
  paymentInstructions: string | null;
  quietHours: QuietHours | null;
  autoPromoteCutoffMin: number;
  clubFeeFallSek: number;
  clubFeeSpringSek: number;
  defaults: Partial<Record<DefaultKey, number>>;
  accountCodes: Record<string, string>;
  rosterAppUrl: string | null;
  /** Printed as the recipient on every new receipt (S12.2). Admin only, never public. */
  receipt: ReceiptRecipient;
}

/** Served before an admin has saved anything (PLAN A9, §5.1 defaults). */
export const DEFAULT_SETTINGS: ClubSettingsValue = {
  clubName: "BOLT IF",
  bank: null,
  paymentInstructions: null,
  quietHours: { start: "22:00", end: "08:00" },
  autoPromoteCutoffMin: 180,
  clubFeeFallSek: 160,
  clubFeeSpringSek: 85,
  defaults: {},
  accountCodes: {},
  rosterAppUrl: null,
  // Same values as the db/schema/club.ts column defaults.
  receipt: {
    orgName: "BOLT Idrottsförening",
    orgNr: "802552-8749",
    addressLine1: "Krögers Promenad 1",
    addressLine2: "Sollentuna 191 37",
    email: "styrelsen.boltif@gmail.com",
    reference: "Ashok Bommisetti",
  },
};

/** What an active member may see. Everything else (codes, rules, defaults) stays admin only. */
export type PublicSettings = Pick<
  ClubSettingsValue,
  "clubName" | "bank" | "paymentInstructions" | "quietHours" | "rosterAppUrl"
>;

export function toPublicSettings(settings: ClubSettingsValue): PublicSettings {
  return {
    clubName: settings.clubName,
    bank: settings.bank,
    paymentInstructions: settings.paymentInstructions,
    quietHours: settings.quietHours,
    rosterAppUrl: settings.rosterAppUrl,
  };
}
