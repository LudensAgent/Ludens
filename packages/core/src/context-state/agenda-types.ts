import { MAX_PLAN_TEXT_CHARS } from "@ludensagent/core/context-state/workspace-types.ts";

export const AGENDA_KINDS = ["goal", "idea", "question"] as const;
export const AGENDA_HORIZONS = ["soon", "later"] as const;
export const AGENDA_STATUSES = ["open", "active", "done", "dropped"] as const;
export type AgendaItemKind = typeof AGENDA_KINDS[number];
export type AgendaItemHorizon = typeof AGENDA_HORIZONS[number];
export type AgendaItemStatus = typeof AGENDA_STATUSES[number];

export interface AgendaItemSummary {
  id: string;
  text: string;
  kind: AgendaItemKind;
  horizon: AgendaItemHorizon;
  status: AgendaItemStatus;
  note?: string;
  workspaceId?: string;
  attempts: number;
  updatedAt?: number;
  /** Non-blocking reminder timestamp (epoch ms). Item surfaces as [DUE] once elapsed without pausing actions. */
  checkAfterAt?: number;
}

export interface AgendaItem extends AgendaItemSummary {
  createdAt: number;
  updatedAt: number;
}

export type AgendaAddInput = Pick<AgendaItem, "text" | "note"> &
  Partial<Pick<AgendaItem, "kind" | "horizon">> & {
    /** Optional non-blocking reminder delay in seconds (1..maxCheckAfterSeconds). */
    checkAfterSeconds?: number;
  };
export type AgendaUpdateInput = Partial<AgendaAddInput> & { id: string };
export type AgendaBatchOp =
  | ({ op: "add" } & AgendaAddInput)
  | ({ op: "update" } & AgendaUpdateInput)
  | { op: "done" | "drop"; id: string; note?: string };
export type AgendaBatchResult = AgendaItem & { deduplicated?: boolean };

export interface AgendaLimits {
  maxOpenItems: number;
  maxHistoryItems: number;
  maxTextChars: number;
  maxNoteChars: number;
  maxBatchAdd: number;
  /** Minimum open long-horizon ("later") items eviction must preserve when open items overflow. */
  minLaterReserve: number;
  /** Maximum non-blocking reminder delay in seconds for checkAfterSeconds. */
  maxCheckAfterSeconds: number;
}

export const DEFAULT_AGENDA_LIMITS: Readonly<AgendaLimits> = {
  maxOpenItems: 12, maxHistoryItems: 40, maxTextChars: MAX_PLAN_TEXT_CHARS, maxNoteChars: 180, maxBatchAdd: 8,
  minLaterReserve: 4, maxCheckAfterSeconds: 86_400,
};

export interface AgendaRecord {
  lastId: number;
  items: AgendaItem[];
}

/** One logical agenda. The caller owns its session/world scope. */
export interface AgendaPersistence {
  load(): Promise<AgendaRecord | null>;
  save(record: AgendaRecord): Promise<void>;
}

export interface AgendaStore {
  add(items: readonly AgendaAddInput[]): Promise<(AgendaItem & { deduplicated: boolean })[]>;
  update(input: AgendaUpdateInput): Promise<AgendaItem>;
  setStatus(id: string, status: AgendaItemStatus, opts?: { note?: string }): Promise<AgendaItem>;
  batch?(ops: readonly AgendaBatchOp[]): Promise<AgendaBatchResult[]>;
  activateForWorkspace(id: string, workspaceId: string): Promise<AgendaItem>;
  releaseWorkspace(workspaceId: string): Promise<void>;
  list(options?: { status?: AgendaItemStatus | "all"; limit?: number }): Promise<AgendaItem[]>;
  listOpen(limit?: number): Promise<AgendaItemSummary[]>;
  get(id: string): Promise<AgendaItem | null>;
}
