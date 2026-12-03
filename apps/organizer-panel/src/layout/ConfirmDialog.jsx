import { Button } from "@campus-tickets/ui";
import { useEffect, useId, useRef } from "react";

/**
 * A modal confirmation for actions that cannot be undone (PANEL-15): clearing
 * the assignment history, approving or rejecting a flagged transfer, voiding a
 * lost ticket.
 *
 * Built on <dialog> with showModal(): the page behind is inert, Escape closes
 * it as "Vazgeç", and focus goes back to the button that opened it. Focus starts
 * on "Vazgeç" for a danger action and on the action itself otherwise, so a
 * quick Enter never destroys something by accident. While `busy` the buttons
 * are disabled and Escape is ignored, so a request in flight is not abandoned.
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  cancelLabel = "Vazgeç",
  tone = "primary",
  busy = false,
  onConfirm,
  onCancel,
}) {
  const dialog = useRef(null);
  const cancelButton = useRef(null);
  const confirmButton = useRef(null);
  const opener = useRef(null);
  const titleId = useId();
  const bodyId = useId();

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (open && !node.open) {
      opener.current = document.activeElement;
      if (typeof node.showModal === "function") node.showModal();
      else node.setAttribute("open", ""); // browsers (and jsdom) without modal dialogs
      (tone === "danger" ? cancelButton : confirmButton).current?.focus();
    } else if (!open && node.open) {
      if (typeof node.close === "function") node.close();
      else node.removeAttribute("open");
      opener.current?.focus?.();
      opener.current = null;
    }
  }, [open, tone]);

  function onKeyDown(event) {
    if (event.key !== "Escape") return;
    event.preventDefault(); // the dialog closes through `open`, not by itself
    if (!busy) onCancel();
  }

  return (
    <dialog
      ref={dialog}
      className={`panel__dialog panel__dialog--${tone}`}
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      onKeyDown={onKeyDown}
      onCancel={(event) => event.preventDefault()}
    >
      {open && (
        <>
          <h2 id={titleId} className="panel__dialog-title">
            {title}
          </h2>
          <div id={bodyId} className="panel__dialog-body">
            {children}
          </div>
          <div className="panel__dialog-actions">
            <Button ref={cancelButton} variant="secondary" disabled={busy} onClick={onCancel}>
              {cancelLabel}
            </Button>
            <Button ref={confirmButton} variant={tone} busy={busy} disabled={busy} onClick={onConfirm}>
              {confirmLabel}
            </Button>
          </div>
        </>
      )}
    </dialog>
  );
}
