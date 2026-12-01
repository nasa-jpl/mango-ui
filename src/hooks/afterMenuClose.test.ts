// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { useAfterMenuClose } from "./afterMenuClose";

test("runs the latest action once, only after the menu closes", () => {
  const staleAction = vi.fn();
  const action = vi.fn();
  const { rerender, result } = renderHook(
    (props) => useAfterMenuClose(props.action),
    { initialProps: { action: staleAction } },
  );

  // Closing the menu without selecting the item does nothing
  result.current.onCloseAutoFocus();
  result.current.onSelect();
  rerender({ action });
  expect(action).not.toHaveBeenCalled();

  result.current.onCloseAutoFocus();
  result.current.onCloseAutoFocus();
  expect(action).toHaveBeenCalledTimes(1);
  expect(staleAction).not.toHaveBeenCalled();
});
