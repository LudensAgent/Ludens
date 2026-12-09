import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type {
  SkillDataSchema,
  TrialEvidence,
} from "@ludensagent/capabilities/evolution";
import type {
  ContractRef,
  RegistryContext,
  SkillRegistry,
  TrialOutcome,
} from "@ludensagent/capabilities/registry";
import type {
  ExecutionBindingRef,
  ExecutionMaterialStore,
} from "@ludensagent/execution";

export interface DerivedSkillCoverage {
  readonly ref: SkillRef;
  readonly status: "validated" | "active";
  readonly summary?: string;
  /** Compact input contract signature for this exact Skill reference. */
  readonly inputHint?: string;
  readonly dependencies: readonly SkillRef[];
  readonly lineageSources?: readonly SkillRef[];
}

export interface SkillEvidenceRecorderOptions {
  /** Registry remains the only evidence writer. */
  readonly registry: SkillRegistry;
  /** L4 material store; reports are read by executionId. */
  readonly materialStore: ExecutionMaterialStore;
  /**
   * Resolve the exact output contract of the tried Skill. The returned schema
   * is the verify contract bound to the candidate content, not a value chosen
   * by the caller after execution.
   */
  readonly resolveOutputContract: (
    contract: ContractRef,
  ) => Promise<SkillDataSchema | null>;
}

export interface RecordTrialFromExecutionInput {
  readonly executionId: string;
  readonly sessionId: string;
  /** Optional trusted binding assertion; the L4 material remains authoritative. */
  readonly binding?: ExecutionBindingRef;
  readonly ref: SkillRef;
  readonly mutationId: string;
  readonly expectedRevision: number;
}

export type RecordTrialResult =
  | {
      readonly recorded: true;
      readonly outcome: TrialOutcome;
      readonly recordId: string | null;
      readonly evidence: TrialEvidence;
    }
  | {
      readonly recorded: false;
      readonly reason: "execution_not_terminal";
    };

export interface RecordUsageFromExecutionInput {
  readonly executionId: string;
  readonly sessionId: string;
  /** Optional trusted binding assertion; the L4 material remains authoritative. */
  readonly binding?: ExecutionBindingRef;
  readonly ref: SkillRef;
  readonly releaseId: string;
  readonly mutationId: string;
  readonly expectedRevision: number;
}

export type RecordUsageResult =
  | { readonly recorded: true; readonly recordId: string | null }
  | {
      readonly recorded: false;
      readonly reason:
        | "execution_not_terminal"
        | "release_not_found";
    };

export interface SkillEvidenceRecorder {
  recordTrial(
    input: RecordTrialFromExecutionInput,
    context: RegistryContext,
  ): Promise<RecordTrialResult>;
  recordUsage(
    input: RecordUsageFromExecutionInput,
    context: RegistryContext,
  ): Promise<RecordUsageResult>;
}
