import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { describeApiError } from "@ludens/console/api/errors";
import { formatJsonSafe } from "@ludens/console/format";

export type BadgeTone = "neutral" | "info" | "positive" | "warning" | "critical";

export function PageHeader({
  title,
  description,
  eyebrow,
  actions,
}: {
  title: string;
  description?: string;
  eyebrow?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div className="page-header-copy">
        {eyebrow !== undefined && (
          <div className="page-header-eyebrow">{eyebrow}</div>
        )}
        <h1>{title}</h1>
        {description !== undefined && <p className="muted">{description}</p>}
      </div>
      {actions !== undefined && <div className="toolbar">{actions}</div>}
    </header>
  );
}

export function Badge({
  children,
  tone = "neutral",
  dot = false,
  live = false,
}: {
  children: ReactNode;
  tone?: BadgeTone;
  dot?: boolean;
  live?: boolean;
}) {
  return (
    <span className={`badge badge-${tone}${live ? " badge-live" : ""}`}>
      {dot && <span className="badge-dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  return error === undefined ? null : (
    <p className="note" role="alert">
      {describeApiError(error)}
    </p>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <strong>{title}</strong>
      {description !== undefined && <p className="muted">{description}</p>}
      {action}
    </div>
  );
}

export function CopyButton({
  text,
  label = "复制",
}: {
  text: string;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_600);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = () => {
    if (typeof navigator === "undefined" || navigator.clipboard === undefined) {
      return;
    }
    void navigator.clipboard
      .writeText(text)
      .then(() => setCopied(true))
      .catch(() => undefined);
  };

  return (
    <button
      className="button sm text"
      type="button"
      onClick={copy}
      aria-label={copied ? "已复制" : label}
    >
      {copied ? "已复制" : label}
    </button>
  );
}

export function JsonBlock({
  value,
  label,
  maxHeight,
}: {
  value: unknown;
  label?: string;
  maxHeight?: string;
}) {
  const formatted = formatJsonSafe(value);
  return (
    <div className="json-block">
      <div className="json-block-head">
        <span>{label ?? (formatted.isJson ? "JSON" : "文本")}</span>
        <CopyButton text={formatted.text} />
      </div>
      <pre
        className="json-block-pre"
        style={maxHeight === undefined ? undefined : { maxHeight }}
      >
        {formatted.text}
      </pre>
    </div>
  );
}

/**
 * Accessible native `<dialog>` modal with backdrop dismissal (only when both
 * pointer-down and click happen on the backdrop), Escape handling, safe
 * unmount cleanup without double-closing, and focus restoration.
 */
export function Modal({
  title,
  subtitle,
  size = "md",
  closeLabel,
  children,
  footer,
  onClose,
}: {
  title: string;
  subtitle?: string;
  size?: "sm" | "md" | "lg";
  /** When set, prepends a default close button in the modal footer. */
  closeLabel?: string;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const backdropPressed = useRef(false);
  const unmounting = useRef(false);
  const titleId = useId();

  useEffect(() => {
    unmounting.current = false;
    if (document.activeElement instanceof HTMLElement) {
      triggerRef.current = document.activeElement;
    }
    const dialog = dialogRef.current;
    if (dialog && !dialog.open && typeof dialog.showModal === "function") {
      dialog.showModal();
    }
    titleRef.current?.focus();
    return () => {
      unmounting.current = true;
      if (dialog?.open && typeof dialog.close === "function") {
        dialog.close();
      }
      triggerRef.current?.focus();
    };
  }, []);

  const hasFooter = closeLabel !== undefined || footer !== undefined;

  return (
    <dialog
      ref={dialogRef}
      className="modal-dialog"
      data-size={size}
      aria-labelledby={titleId}
      onClose={() => {
        // HTML `<dialog>.close()` fires its `close` event asynchronously; under
        // React StrictMode double-effects, a stale close event from cleanup can
        // arrive after the dialog has already reopened (`open === true`).
        if (!unmounting.current && !dialogRef.current?.open) {
          onClose();
        }
      }}
      onMouseDown={(event) => {
        backdropPressed.current = event.target === dialogRef.current;
      }}
      onClick={(event) => {
        if (backdropPressed.current && event.target === dialogRef.current) {
          onClose();
        }
        backdropPressed.current = false;
      }}
    >
      <header className="modal-head">
        <div className="modal-head-copy">
          <h2 id={titleId} ref={titleRef} tabIndex={-1}>
            {title}
          </h2>
          {subtitle !== undefined && <p>{subtitle}</p>}
        </div>
        <button
          className="button sm text icon-only"
          type="button"
          aria-label="关闭窗口"
          onClick={onClose}
        >
          ✕
        </button>
      </header>
      <div className="modal-body">{children}</div>
      {hasFooter && (
        <footer className="modal-foot">
          {closeLabel !== undefined && (
            <button className="button" type="button" onClick={onClose}>
              {closeLabel}
            </button>
          )}
          {footer}
        </footer>
      )}
    </dialog>
  );
}
