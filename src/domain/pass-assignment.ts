export interface AssignablePass {
  readonly seriesId: string;
  readonly seriesName: string;
  readonly termName: string;
  readonly accessMode: "open" | "restricted";
  readonly remainingEvents: number;
  readonly seatsRemaining: number;
}

export interface PassAssignmentCharge {
  readonly memberId: string;
  readonly passPriceSek: number;
  readonly clubFeeSek: number;
}

export interface PassAssignmentCandidate extends PassAssignmentCharge {
  readonly displayName: string;
  readonly paymentRef: string;
  readonly discounted: boolean;
  readonly reason: "already_has_pass" | "self_ledger_blocked" | null;
}

export interface PassAssignmentReview extends AssignablePass {
  readonly members: readonly PassAssignmentCandidate[];
}

export interface BulkPassAssignment {
  readonly seriesId: string;
  readonly eventsCovered: number;
  readonly assignments: readonly PassAssignmentCharge[];
}

export interface BulkPassAssignmentResult {
  readonly assigned: number;
  readonly totalChargedSek: number;
}
