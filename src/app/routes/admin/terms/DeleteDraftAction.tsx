import { useState } from "react";

import { ApiError, apiFetch, newIdempotencyKey } from "../../../api/client";
import { Button, ConfirmDialog, useToast } from "../../../components/ui";
import { navigate } from "../../../lib/navigate";
import { errorMessage } from "./shared";

export function DeleteDraftAction({
  kind,
  name,
  path,
  returnTo,
  onConflict,
}: {
  readonly kind: "Series" | "Term";
  readonly name: string;
  readonly path: string;
  readonly returnTo: string;
  readonly onConflict: () => void;
}) {
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [idempotencyKey] = useState(newIdempotencyKey);

  async function remove() {
    setBusy(true);
    try {
      await apiFetch(path, { method: "DELETE", idempotencyKey });
      toast.show(`${kind} deleted`, "success");
      navigate(returnTo, { replace: true });
    } catch (error) {
      toast.show(errorMessage(error), "danger");
      if (error instanceof ApiError && error.status === 409) onConflict();
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  return (
    <div className="bcq-draft-actions">
      <Button
        variant="destructive-tonal"
        onClick={() => {
          setConfirming(true);
        }}
      >
        Delete Draft {kind}
      </Button>
      <ConfirmDialog
        open={confirming}
        title={`Delete draft ${kind.toLowerCase()}?`}
        description={
          kind === "Series"
            ? `“${name}” and its generated sessions will be permanently deleted.`
            : `“${name}” will be permanently deleted.`
        }
        confirmLabel={busy ? "Deleting…" : `Delete ${kind}`}
        destructive
        disabled={busy}
        onConfirm={() => void remove()}
        onCancel={() => {
          setConfirming(false);
        }}
      />
    </div>
  );
}
