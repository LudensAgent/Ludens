/**
 * Lightweight non-intrusive Toast notification system.
 *
 * Pages can call `useToast()` unconditionally; if rendered outside
 * `ToastProvider` (such as isolated unit tests), `push` is a safe no-op.
 * The `aria-live="polite"` viewport stays mounted so assistive technologies
 * reliably announce newly pushed notifications.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { IconAlert, IconCheck, IconClose, IconSparkles } from "@ludensagent/web/icons";
import { tr, useLocale } from "@ludensagent/web/i18n";

export type ToastTone = "info" | "positive" | "warning" | "critical";

export interface ToastItem {
  readonly id: number;
  readonly message: string;
  readonly tone: ToastTone;
}

export interface ToastApi {
  push(message: string, tone?: ToastTone): void;
  dismiss(id: number): void;
}

const noopToast: ToastApi = {
  push: () => undefined,
  dismiss: () => undefined,
};

const ToastContext = createContext<ToastApi>(noopToast);

export function useToast(): ToastApi {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { readonly children: ReactNode }) {
  useLocale();
  const [items, setItems] = useState<readonly ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
    setItems((current) => current.filter((item) => item.id !== id));
  }, []);

  const push = useCallback((message: string, tone: ToastTone = "info") => {
    const id = nextId.current++;
    setItems((current) => {
      const next = [...current, { id, message, tone }];
      if (next.length > 4) {
        const evicted = next.slice(0, next.length - 4);
        for (const old of evicted) {
          const oldTimer = timers.current.get(old.id);
          if (oldTimer !== undefined) {
            clearTimeout(oldTimer);
            timers.current.delete(old.id);
          }
        }
        return next.slice(-4);
      }
      return next;
    });
    const timer = setTimeout(() => {
      timers.current.delete(id);
      setItems((current) => current.filter((item) => item.id !== id));
    }, 4_200);
    timers.current.set(id, timer);
  }, []);

  useEffect(() => {
    const activeTimers = timers.current;
    return () => {
      for (const timer of activeTimers.values()) {
        clearTimeout(timer);
      }
      activeTimers.clear();
    };
  }, []);

  const api = useMemo<ToastApi>(() => ({ push, dismiss }), [push, dismiss]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div
        className="toast-viewport"
        aria-live="polite"
        aria-label={tr("系统提示", "Notifications")}
        data-empty={items.length === 0 ? "true" : undefined}
      >
        {items.map((item) => (
          <div key={item.id} className="toast-item" data-tone={item.tone}>
            <span className="toast-icon" aria-hidden="true">
              {item.tone === "positive" ? (
                <IconCheck size={14} />
              ) : item.tone === "critical" || item.tone === "warning" ? (
                <IconAlert size={14} />
              ) : (
                <IconSparkles size={14} />
              )}
            </span>
            <span className="toast-message">{item.message}</span>
            <button
              type="button"
              className="toast-close"
              aria-label={tr("关闭提示", "Dismiss notification")}
              onClick={() => dismiss(item.id)}
            >
              <IconClose size={13} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
