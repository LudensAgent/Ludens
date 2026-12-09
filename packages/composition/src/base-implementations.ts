/**
 * Builds the trusted Base Implementation catalog for one adapter host from
 * the exact L6 registrations recorded by the F2 install saga.
 *
 * Entries declare identity only. The adapter host binds its own dispatch by
 * `bindingKey`; the placeholder `invoke` throws so a mis-wired host fails
 * loudly instead of appearing to execute anything.
 */

import type { BaseSkillImplementation } from "@ludensagent/execution";
import type { RegistryContext, SkillRegistry } from "@ludensagent/capabilities/registry";
import type { PackageRecord } from "@ludensagent/composition/packages/types";
import type { BaseImplementationCatalogInput } from "@ludensagent/composition/adapter-module";

export class BaseImplementationError extends Error {
  readonly code:
    | "missing_registration"
    | "registration_mismatch"
    | "not_bound";

  constructor(
    code: BaseImplementationError["code"],
    message: string
  ) {
    super(message);
    this.name = "BaseImplementationError";
    this.code = code;
  }
}

export interface CreateBaseImplementationsInput {
  readonly registry: SkillRegistry;
  readonly record: PackageRecord;
  /** Stable actor identity for the read-only Registry context. */
  readonly actorId: string;
}

/**
 * Reads every base Skill referenced by the package record and returns one
 * identity entry per exact registration. Namespaces come from the record, so
 * the reader is scoped to exactly what the package registered.
 */
export async function createPackageBaseImplementations(
  input: CreateBaseImplementationsInput
): Promise<BaseImplementationCatalogInput> {
  const namespaces = [
    ...new Set(
      input.record.baseRegistrations.map(
        (registration) => registration.skillRef.namespace
      )
    ),
  ];
  const context: RegistryContext = {
    actorId: input.actorId,
    source: "composition",
    permissions: ["registry.read"],
    readableNamespaces: namespaces,
  };
  const entries: BaseSkillImplementation[] = [];
  for (const registration of input.record.baseRegistrations) {
    const view = await input.registry.getExact(registration.skillRef, context);
    const base = view.baseRegistration;
    if (base === null) {
      throw new BaseImplementationError(
        "missing_registration",
        `base registration ${registration.registrationId} is missing from the Registry`
      );
    }
    if (base.registrationId !== registration.registrationId) {
      throw new BaseImplementationError(
        "registration_mismatch",
        `base registration ${registration.registrationId} does not match the Registry view`
      );
    }
    entries.push({
      identity: {
        registrationId: base.registrationId,
        providerRegistrationRevision: base.providerRegistrationRevision,
        bindingKey: base.implementation.bindingKey,
        implementationId: base.implementation.implementationId,
        implementationVersion: base.implementation.implementationVersion,
      },
      async invoke() {
        throw new BaseImplementationError(
          "not_bound",
          "base implementations are bound by the adapter host; invoke the lease port"
        );
      },
    });
  }
  return { entries };
}
