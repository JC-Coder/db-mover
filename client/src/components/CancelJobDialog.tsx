import { useRef } from "react";
import { Dialog } from "@/components/ui/dialog";

interface ICancelJobDialogProps {
  isDownload: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

export function CancelJobDialog({ isDownload, onClose, onConfirm }: ICancelJobDialogProps) {
  const keepRef = useRef<HTMLButtonElement>(null);

  return (
    <Dialog
      labelledBy="cancel-job-title"
      describedBy="cancel-job-description"
      onClose={onClose}
      initialFocusRef={keepRef}
      className="max-w-md"
    >
      <div className="space-y-4 p-6">
        <h2 id="cancel-job-title" className="text-lg font-semibold">
          {isDownload ? "Cancel this export?" : "Cancel this copy?"}
        </h2>
        <p id="cancel-job-description" className="text-sm leading-relaxed text-[var(--landing-muted)]">
          {isDownload
            ? "The unfinished archive is deleted. Your database is not affected."
            : "The destination is left incomplete. What was already copied stays there, and anything that was already replaced does not come back. The source is not affected."}
        </p>
        <div className="flex items-center justify-end gap-3 pt-2">
          <button
            type="button"
            ref={keepRef}
            onClick={onClose}
            className="rounded-xl px-4 py-2 text-sm font-medium text-[var(--landing-muted)] transition-colors hover:text-[var(--landing-text)]"
          >
            Keep running
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="rounded-xl bg-rose-600 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-rose-700"
          >
            {isDownload ? "Cancel export" : "Cancel copy"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
