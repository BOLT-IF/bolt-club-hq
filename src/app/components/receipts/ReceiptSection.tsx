import { useId, type ReactNode } from "react";

import "./receipts.css";

/** Labelled page section with the uppercase subheader (PWA_UI_Rules §5: empty sections stay labelled). */
export function ReceiptSection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="bcq-rcpt-section" aria-labelledby={id}>
      <h2 id={id} className="bcq-section-subheader">
        {title}
      </h2>
      {children}
    </section>
  );
}
