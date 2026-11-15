import type { ToolPackageInput } from "@ludens/core/tool-packages/types.ts";

/**
 * Reference system packages describing the existing P7 resource tools.
 *
 * They are composition examples, not automatic capabilities: a caller must
 * enable progressive disclosure and include them explicitly. They describe
 * only the current API and never game strategy or world facts.
 */
export function createReferenceToolPackages(): ToolPackageInput[] {
  return [
    {
      manifest: {
        id: "resource-access",
        version: "1.0.0",
        title: "Resource access",
        description:
          "Query and read authorized external resources through the registered resource tools.",
        tags: ["resource", "knowledge", "memory", "capability"],
        toolNames: ["resource__query", "resource__read"],
        quickGuide:
          "resource__query takes a source (memory, knowledge, cognitive, worldState, capability), a query, and optional providerIds, limit, and cursor. resource__read takes providerId and documentId plus optional version, section, contentHash, mode, and cursor. Results are bounded; follow nextCursor for more pages.",
        documents: [
          { id: "query", title: "Querying resources" },
          { id: "read", title: "Reading a reference" },
        ],
      },
      documents: [
        {
          id: "query",
          title: "Querying resources",
          sections: [
            {
              id: "inputs",
              title: "Inputs",
              content:
                "source selects one authorized resource kind. query is the retrieval text. providerIds, limit, and cursor are optional bounds. The response contains entries, references, completeness, issues, and truncation evidence.",
            },
            {
              id: "outputs",
              title: "References and cursors",
              content:
                "References identify a providerId and documentId. They are metadata, not proof of availability. When truncated is true, pass nextCursor to continue. An empty result does not authorize querying every provider.",
            },
          ],
        },
        {
          id: "read",
          title: "Reading a reference",
          sections: [
            {
              id: "exact",
              title: "Exact and latest reads",
              content:
                "Pass providerId and documentId from a discovered reference. Supply version or contentHash for an exact read; mode defaults to exact when either is present, otherwise latest. A missing version returns failure rather than silently reading latest.",
            },
            {
              id: "sections",
              title: "Sections and paging",
              content:
                "section limits the read to a named section. The response reports the resolved ref, entry, references, truncated, and nextCursor. Only registered document ids are read; arbitrary paths and URLs are not accepted.",
            },
          ],
        },
      ],
    },
    {
      manifest: {
        id: "capability-access",
        version: "1.0.0",
        title: "Capability catalog access",
        description:
          "List capability metadata and read its documentation through the existing resource tools.",
        tags: ["capability", "skill", "guide"],
        toolNames: ["capability__list", "resource__read"],
        quickGuide:
          "capability__list returns bounded capability metadata and cursors. A usage type of guide is documentation, not an executable function. relatedTools and executionToolName are hints; use a real registered tool only after checking that it is visible and authorized. Read bodies through resource__read.",
        documents: [
          { id: "boundaries", title: "Capability boundaries" },
        ],
      },
      documents: [
        {
          id: "boundaries",
          title: "Capability boundaries",
          sections: [
            {
              id: "usage",
              title: "Usage and executables",
              content:
                "Capability usage.type distinguishes guide from executable descriptions. A guide cannot be invoked. A referenced executionToolName must still correspond to a registered, visible, and authorized tool.",
            },
            {
              id: "unknown",
              title: "Unknown capabilities",
              content:
                "If no registered execution tool exists, report the capability as unavailable. Do not synthesize a handler from description text, and do not treat relatedTools as automatically enabled.",
            },
          ],
        },
      ],
    },
  ];
}
