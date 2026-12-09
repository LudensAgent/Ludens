import type { CapabilityDescriptor } from "@ludensagent/core/extensions/types.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";

export interface CapabilityAvailabilityOptions {
  isToolAvailable(name: string): boolean;

  /** Optional synchronous authorization hint from the composition policy. */
  isToolAuthorized?(name: string): boolean;
}

/**
 * An executable descriptor is only available when its declared P2 tool is in
 * the current tool view and usable. A guide skill needs no execution entry.
 */
export function resolveCapabilityAvailability(
  descriptor: CapabilityDescriptor,
  options: CapabilityAvailabilityOptions
): CapabilityDescriptor {
  if (descriptor.usage.type !== "tool") {
    return descriptor;
  }
  const toolName = descriptor.usage.executionToolName;
  const registered = options.isToolAvailable(toolName);
  const authorized =
    options.isToolAuthorized === undefined ||
    options.isToolAuthorized(toolName);
  if (registered && authorized) {
    return descriptor;
  }
  // The reason explains an unknown availability. A resolver downgrade has a
  // concrete reason instead, so the old explanation must not linger.
  const { availabilityReason: _availabilityReason, ...rest } = descriptor;
  return {
    ...rest,
    availability: "unavailable",
    unavailableReason:
      descriptor.unavailableReason ??
      (registered
        ? `execution tool ${toolName} is not authorized by the current tool policy`
        : `execution tool ${toolName} is not available in the current tool view`),
  };
}

/**
 * Adapts the current P2 tool view to a capability resolver. It never grants
 * permission: a registered tool may still be denied by the P2 AccessPolicy.
 */
export function createCapabilityResolver(
  tools: Pick<ToolRegistry, "get">,
  options: { isToolAuthorized?: (name: string) => boolean } = {}
): (descriptor: CapabilityDescriptor) => CapabilityDescriptor {
  const isToolAvailable = (name: string): boolean => {
    const tool = tools.get(name);
    return (
      tool !== undefined &&
      (tool.availability === "available" ||
        tool.availability === "limited")
    );
  };
  return (descriptor) =>
    resolveCapabilityAvailability(descriptor, {
      isToolAvailable,
      ...(options.isToolAuthorized === undefined
        ? {}
        : { isToolAuthorized: options.isToolAuthorized }),
    });
}
