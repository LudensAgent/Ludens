import type {
  BlueprintBoundsView, BlueprintPhaseProgressView, BlueprintProgressView, SessionBlueprintDetailView,
} from "@ludensagent/control-plane/api-types";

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

export const lifecycleLabels = { planned: "已规划", in_progress: "施工中", paused: "已暂停", completed: "已完成", abandoned: "已放弃" };
export const dimensions = ({ min, max }: BlueprintBoundsView) => `${max.x - min.x + 1}×${max.y - min.y + 1}×${max.z - min.z + 1}`;
