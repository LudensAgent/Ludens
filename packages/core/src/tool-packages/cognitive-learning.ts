import type { ToolPackageInput } from "@ludensagent/core/tool-packages/types.ts";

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
          'Call cognitive__analyze with {"operation":"context","moduleIds":["economics"],"inputRefs":[]} for carried holdings, observed storage and unverified remembered storage. Add stockTargets for reserve gaps or candidates to compare resource, time, durability, space and risk costs. Use ["environment"] for observed facilities. For itemized results use evaluate with a project subject. learning__propose saves one candidate with resolved evidence and one target. learning__review takes its exact ref, expectedProposalHash and accept|reject|defer. Acceptance applies the frozen target after the approval intent is persisted.',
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
                'Select the modules and optionally supply a topic. An omitted context topic uses the selected module names. With economics and inputRefs [], a stock target such as {"resourceId":"supply","reserve":6} compares six units with available holdings. Supply candidates with your own estimates for a comparison in declaration order. With active workspace needs available, economics reports requirement coverage when stockTargets is omitted. The budget may narrow the trusted ceiling.',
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
