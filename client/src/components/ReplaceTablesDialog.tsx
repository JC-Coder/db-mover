import { RefObject, useEffect, useRef } from "react";
import { TriangleAlert } from "lucide-react";
import { IReplacedObjects } from "@/types/browser";

interface IReplaceTablesDialogProps {
  // null means the destination could not be checked.
  replaced: IReplacedObjects | null;
  dbType: string;
  returnFocusRef: RefObject<HTMLElement>;
  onCancel: () => void;
  onConfirm: () => void;
}

function NameList({ label, names }: { label: string; names: string[] }) {
  return (
    <ul
      tabIndex={0}
      aria-label={label}
      className="max-h-48 space-y-1 overflow-y-auto rounded-xl border border-[var(--landing-border)] bg-[var(--landing-bg)] p-3 font-mono text-sm"
    >
      {names.map((name) => (
        <li key={name} className="break-all">
          {name}
        </li>
      ))}
    </ul>
  );
}

export function ReplaceTablesDialog({
  replaced,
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

  const names = replaced ? [...replaced.tables, ...replaced.definitions] : [];
  const noun = replaced && replaced.definitions.length > 0 ? "item" : "table";
  const title = replaced
    ? `Replace ${names.length} existing ${noun}${names.length === 1 ? "" : "s"}?`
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
          {replaced
            ? "The destination already has everything listed here. The copy deletes it, including every row in the tables, and creates it again from the source."
            : "Any destination table, view or function with the same name as a copied one will be deleted, including every row in the tables, and created again from the source."}
          {!replaced && dbType === "postgres" && " Anything else that uses them may be deleted for good."}
          {" This cannot be undone."}
        </p>
        {replaced && <NameList label="What will be replaced" names={names} />}
        {replaced && replaced.lost.length > 0 && (
          <>
            <p className="text-sm leading-relaxed text-[var(--landing-muted)]">
              These use something above, so they are deleted too. The copy does not bring them back.
            </p>
            <NameList label="What will be deleted for good" names={replaced.lost} />
          </>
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
            {replaced ? "Replace and copy" : "Copy anyway"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
