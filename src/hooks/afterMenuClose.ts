import { useRef } from "react";

/**
 * Runs a menu item's action once its menu has fully closed. Use this for items that open a
 * dialog: an open menu blocks clicks on the rest of the page, and a dialog opened before
 * the menu has finished closing can leave them blocked.
 *
 * Pass `onSelect` to the menu item and `onCloseAutoFocus` to the menu's content.
 */
export function useAfterMenuClose(action: () => void) {
  const selectedRef = useRef(false);
  return {
    onCloseAutoFocus: () => {
      if (selectedRef.current) {
        selectedRef.current = false;
        action();
      }
    },
    onSelect: () => {
      selectedRef.current = true;
    },
  };
}
