import { RefObject, useEffect, useRef } from "react";
import { TriangleAlert } from "lucide-react";

interface IReplaceTablesDialogProps {
  // null means the destination could not be checked.
  tables: string[] | null;
  dbType: string;
  returnFocusRef: RefObject<HTMLElement>;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ReplaceTablesDialog({
  tables,
  dbType,
  returnFocusRef,
  onCancel,
  onConfirm,
}: IReplaceTablesDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    cancelRef.current?.focus();
    return () => {
      dialog?.close();
      returnFocusRef.current?.focus();
    };
  }, [returnFocusRef]);

  const title = tables
    ? `Replace ${tables.length} existing table${tables.length === 1 ? "" : "s"}?`
    : "Could not check the destination";

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="replace-tables-title"
      aria-describedby="replace-tables-description"
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-card)] p-0 text-[var(--landing-text)] shadow-2xl backdrop:bg-black/75 backdrop:backdrop-blur-sm"
    >
      <div className="space-y-4 p-6">
        <div className="flex items-center gap-3">
          <TriangleAlert className="h-5 w-5 shrink-0 text-amber-500" />
          <h3 id="replace-tables-title" className="text-lg font-semibold">
            {title}
          </h3>
        </div>
        <p id="replace-tables-description" className="text-sm leading-relaxed text-[var(--landing-muted)]">
          {tables
            ? "These tables already exist in the destination. The copy deletes them, with all their rows, and creates them again from the source."
            : "Any destination table with the same name as a copied table will be deleted, with all its rows, and created again from the source."}
          {dbType === "postgres" && " Views that depend on them are deleted too and are not created again."}
          {" This cannot be undone."}
        </p>
        {tables && (
          <ul
            tabIndex={0}
            aria-label="Tables that will be replaced"
            className="max-h-48 space-y-1 overflow-y-auto rounded-xl border border-[var(--landing-border)] bg-[var(--landing-bg)] p-3 font-mono text-sm"
          >
            {tables.map((table) => (
              <li key={table} className="break-all">
                {table}
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-center justify-end gap-3 pt-2">
          <button
            type="button"
            ref={cancelRef}
            onClick={onCancel}
            className="rounded-xl px-4 py-2 text-sm font-medium text-[var(--landing-muted)] transition-colors hover:text-[var(--landing-text)]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="rounded-xl bg-rose-600 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-rose-700"
          >
            {tables ? "Replace and copy" : "Copy anyway"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
