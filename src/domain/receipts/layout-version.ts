/**
 * The PDF layout version stamped onto every newly issued receipt (RECEIPTS-PLAN-v4 §7.5).
 *
 * A receipt always redraws with the layout it was issued with, so a released layout is
 * frozen. Any visual change ships as a new layout version (new `layouts/vN.ts`, new
 * `public/receipts/vN/` assets, new golden PDFs) and then bumps this number. Never lower it.
 */
export const CURRENT_LAYOUT_VERSION = 2;
