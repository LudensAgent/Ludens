import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { describeApiError } from "@ludensagent/web/api/errors";
import { formatJsonSafe } from "@ludensagent/web/format";
import { IconCheck, IconClose, IconCopy, IconLayers } from "@ludensagent/web/icons";
import { tr, useLocale } from "@ludensagent/web/i18n";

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
  useLocale();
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
  icon,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <div className="empty-state-skeleton" aria-hidden="true">
        <div className="empty-state-skel-row">
          <span className="empty-state-skel-dot" />
          <span className="empty-state-skel-bar" style={{ width: "62%" }} />
          <span className="empty-state-skel-bar" style={{ width: "22%", marginInlineStart: "auto" }} />
        </div>
        <div className="empty-state-skel-row">
          <span className="empty-state-skel-dot" />
          <span className="empty-state-skel-bar" style={{ width: "48%" }} />
          <span className="empty-state-skel-bar" style={{ width: "30%", marginInlineStart: "auto" }} />
        </div>
        <div className="empty-state-skel-row">
          <span className="empty-state-skel-dot" />
          <span className="empty-state-skel-bar" style={{ width: "74%" }} />
        </div>
      </div>
      <span className="empty-state-icon" aria-hidden="true">
        {icon ?? <IconLayers size={18} />}
      </span>
      <strong>{title}</strong>
      {description !== undefined && <p className="muted">{description}</p>}
      {action}
    </div>
  );
}

export function CopyButton({
  text,
  label,
}: {
  text: string;
  label?: string;
}) {
  useLocale();
  const resolvedLabel = label ?? tr("复制", "Copy");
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
      aria-label={copied ? tr("已复制", "Copied") : resolvedLabel}
    >
      {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
      <span>{copied ? tr("已复制", "Copied") : resolvedLabel}</span>
    </button>
  );
}

const JSON_TOKEN_RE =
  /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g;

/**
 * Safely tokenizes pretty-printed JSON into syntax-colored React nodes
 * without using `dangerouslySetInnerHTML`.
 */
function renderHighlightedJson(text: string): ReactNode {
  const parts: ReactNode[] = [];
  let cursor = 0;
  let index = 0;
  for (const match of text.matchAll(JSON_TOKEN_RE)) {
    const start = match.index ?? 0;
    const token = match[0];
    if (start > cursor) {
      parts.push(text.slice(cursor, start));
    }
    let className = "tok-num";
    if (token.startsWith('"')) {
      className = token.endsWith(":") ? "tok-key" : "tok-str";
    } else if (token === "true" || token === "false") {
      className = "tok-bool";
    } else if (token === "null") {
      className = "tok-null";
    }
    parts.push(
      <span key={index++} className={className}>
        {token}
      </span>
    );
    cursor = start + token.length;
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts;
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
  useLocale();
  const formatted = useMemo(() => formatJsonSafe(value), [value]);
  const lineCount = useMemo(
    () => (formatted.text.length === 0 ? 0 : formatted.text.split("\n").length),
    [formatted.text]
  );
  const highlighted = useMemo(
    () =>
      formatted.isJson && formatted.text.length <= 24_000
        ? renderHighlightedJson(formatted.text)
        : formatted.text,
    [formatted.isJson, formatted.text]
  );

  return (
    <div className="json-block">
      <div className="json-block-head">
        <span className="json-block-title">
          <span>{label ?? (formatted.isJson ? "JSON" : tr("文本", "Text"))}</span>
          {lineCount > 1 && <span className="mono muted">{tr(`${lineCount} 行`, `${lineCount} lines`)}</span>}
        </span>
        <CopyButton text={formatted.text} />
      </div>
      <pre
        className="json-block-pre"
        style={maxHeight === undefined ? undefined : { maxHeight }}
      >
        {highlighted}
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
  useLocale();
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
          aria-label={tr("关闭窗口", "Close dialog")}
          onClick={onClose}
        >
          <IconClose size={15} />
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
