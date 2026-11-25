import type { ToolPackageInput } from "@ludens/core/tool-packages/types.ts";

/**
 * Progressive disclosure metadata for the L5.6 cognition and learning tools.
 *
 * This package only documents already-registered tools. Loading it changes
 * what the model can see; it does not create a goal, authorize a target write
 * or expand the trusted scope.
 */
export function createCognitiveLearningToolPackages(): ToolPackageInput[] {
  return [
    {
      manifest: {
        id: "cognitive-learning",
        version: "1.0.0",
        title: "Cognitive analysis and learning review",
        description:
          "Run an explicit cognitive analysis over selected modules and exact refs, then propose and explicitly review one bounded learning candidate.",
        tags: ["cognitive", "learning", "memory", "review"],
        toolNames: [
          "cognitive__analyze",
          "learning__propose",
          "learning__review",
        ],
        quickGuide:
          "cognitive__analyze takes operation (context|evaluate), explicit moduleIds (such as ['economics'] for carried + remembered storage holdings or ['environment'] for observed facilities), inputRefs (pass [] to analyze live observed world state), and an optional narrowing budget; it never runs unselected modules. learning__propose saves one candidate with resolved evidence and one target. learning__review takes the candidate's exact ref plus expectedProposalHash and accept|reject|defer; acceptance applies only that frozen target after the approval intent is persisted.",
        documents: [
          {
            id: "analysis",
            title: "Selecting a cognitive analysis",
          },
          {
            id: "learning",
            title: "Proposing and reviewing learning",
          },
        ],
      },
      documents: [
        {
          id: "analysis",
          title: "Selecting a cognitive analysis",
          sections: [
            {
              id: "selection",
              title: "Explicit selection",
              content:
                "Pass one or more moduleIds from the authorized composition and the exact refs L7 already selected. The tool does not read unselected sources, expand the module set, or choose a topic for you. A budget may narrow the trusted ceiling but never raise it.",
            },
            {
              id: "evidence",
              title: "Evidence and diagnostics",
              content:
                "The response separates selected modules/refs from refs the trusted resolver actually read. Injected context remains owned by the Context Engine. Partial, unavailable and truncated diagnostics are evidence, not permission to broaden the query.",
            },
          ],
        },
        {
          id: "learning",
          title: "Proposing and reviewing learning",
          sections: [
            {
              id: "propose",
              title: "Candidate formation",
              content:
                "learning__propose records a bounded candidate. Evidence is resolved by the trusted bridge; a missing or unanchored source stays unavailable and makes the candidate unapprovable. No long-term Memory or asset revision happens at proposal time.",
            },
            {
              id: "review",
              title: "Explicit review",
              content:
                "learning__review names the exact candidate revision and the proposal hash shown by propose. reject/defer never write a target. accept performs only the candidate's single frozen target write; accepted is not applied, and applied does not prove the claim is true.",
            },
          ],
        },
      ],
    },
  ];
}
