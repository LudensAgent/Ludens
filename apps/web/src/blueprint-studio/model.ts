import type {
  BlueprintBoundsView, BlueprintPhaseProgressView, BlueprintProgressView, SessionBlueprintDetailView,
} from "@ludensagent/control-plane/api-types";
import { tr } from "@ludensagent/web/i18n";

type SessionPlan = SessionBlueprintDetailView["blueprint"];

/** Local schematics may contain only geometry. A persisted local phase can also be waiting for observation. */
export type StudioBlueprint = Pick<SessionPlan, "blueprintId" | "title" | "bounds" | "cells" | "countsByExpect" | "route">
  & Partial<Pick<SessionPlan, "revision" | "status" | "note" | "statusReason" | "currentPhaseId">>
  & {
    readonly progress?: Omit<BlueprintProgressView, "phases"> & {
      readonly phases?: readonly (Omit<BlueprintPhaseProgressView, "status"> & {
        readonly status: BlueprintPhaseProgressView["status"] | "blocked_unobserved";
      })[];
    };
  };

export function lifecycleLabel(status: "planned" | "in_progress" | "paused" | "completed" | "abandoned"): string {
  switch (status) {
    case "planned": return tr("已规划", "Planned");
    case "in_progress": return tr("施工中", "In Progress");
    case "paused": return tr("已暂停", "Paused");
    case "completed": return tr("已完成", "Completed");
    case "abandoned": return tr("已放弃", "Abandoned");
  }
}
export const dimensions = ({ min, max }: BlueprintBoundsView) => `${max.x - min.x + 1}×${max.y - min.y + 1}×${max.z - min.z + 1}`;
