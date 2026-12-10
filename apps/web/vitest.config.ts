import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    environment: "node",
    restoreMocks: true,
    coverage: {
      provider: "v8",
      // Batch 1 production modules. The shell and static prototype pages are
      // exercised by the later page tests and the T5 smoke run.
      include: [
        "src/api/**/*.ts",
        "src/auth/**/*.ts",
        "src/stream/**/*.ts",
        "src/app.tsx",
        "src/charts.tsx",
        "src/command-palette.tsx",
        "src/format.ts",
        "src/routing.ts",
        "src/i18n.ts",
        "src/toast.tsx",
        "src/ui.tsx",
        "src/console-context.tsx",
        "src/pages/login.tsx",
        "src/pages/adapter-summary.ts",
        "src/pages/connection-schema.ts",
        "src/pages/session-draft.ts",
        "src/pages/session-selectors.ts",
        "src/pages/use-action.ts",
      ],
    },
  },
});
