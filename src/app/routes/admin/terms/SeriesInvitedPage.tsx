import { useBackTarget } from "../../../shell/AppShell";
import { useRouteParams } from "../../registry";
import { InvitedPlayersPanel } from "./InvitedPlayersSheet";
import { AreaGate } from "./shared";
import "./terms.css";

export function SeriesInvitedPage() {
  const { id = "" } = useRouteParams();
  useBackTarget({ label: "My Series", fallback: "/my-series" });

  return (
    <AreaGate>
      <section className="bcq-page bcq-stack">
        <InvitedPlayersPanel key={id} seriesId={id} />
      </section>
    </AreaGate>
  );
}
