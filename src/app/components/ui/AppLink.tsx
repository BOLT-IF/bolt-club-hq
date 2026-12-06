import type { ReactNode } from "react";

import { navigate } from "../../lib/navigate";

/** In-app anchor: plain left-clicks use SPA navigation, modified clicks keep native behaviour. */
export function AppLink({
  href,
  className,
  children,
}: {
  readonly href: string;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <a
      href={href}
      className={className}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        navigate(href);
      }}
    >
      {children}
    </a>
  );
}
