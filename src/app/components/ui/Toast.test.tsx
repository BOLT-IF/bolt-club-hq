import { fireEvent, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ToastProvider, useToast } from "./Toast";

function Trigger() {
  const toast = useToast();
  return (
    <button
      onClick={() => {
        toast.show("Term created");
      }}
    >
      Show
    </button>
  );
}

it("cancels pending toast dismissals when the provider unmounts", () => {
  vi.useFakeTimers();
  try {
    const view = render(
      <ToastProvider>
        <Trigger />
      </ToastProvider>,
    );
    const initial = vi.getTimerCount();
    fireEvent.click(view.getByRole("button"));
    expect(vi.getTimerCount()).toBeGreaterThan(initial);
    view.unmount();
    expect(vi.getTimerCount()).toBe(initial);
  } finally {
    vi.useRealTimers();
  }
});
