import { ReactNode, RefObject, useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

interface IDialogProps {
  labelledBy: string;
  describedBy?: string;
  onClose: () => void;
  // Focused on opening, instead of the first control.
  initialFocusRef?: RefObject<HTMLElement>;
  // Focused on closing, for when the control that opened the dialog cannot take focus back.
  returnFocusRef?: RefObject<HTMLElement>;
  className?: string;
  children: ReactNode;
}

/** A modal on the native <dialog>, which traps focus and closes with Escape by itself. */
export function Dialog({
  labelledBy,
  describedBy,
  onClose,
  initialFocusRef,
  returnFocusRef,
  className,
  children,
}: IDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const startedOutsideRef = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    const opener = document.activeElement;
    dialog?.showModal();
    initialFocusRef?.current?.focus();
    return () => {
      dialog?.close();
      if (returnFocusRef) returnFocusRef.current?.focus();
      else if (opener instanceof HTMLElement) opener.focus();
    };
  }, [initialFocusRef, returnFocusRef]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        startedOutsideRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        // Selecting text can end outside the dialog, which is no reason to close it.
        if (startedOutsideRef.current && event.target === event.currentTarget) onClose();
      }}
      className={cn(
        "m-auto w-[calc(100%-2rem)] rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-card)] p-0 text-[var(--landing-text)] shadow-2xl backdrop:bg-black/75 backdrop:backdrop-blur-sm",
        className,
      )}
    >
      {children}
    </dialog>
  );
}
