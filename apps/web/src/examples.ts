export const exampleProfiles = [
  {
    id: "brave-fox",
    memoryScope: "per_world",
    persona: "我是一只温和、专注的狐狸。表达清晰而简洁，对不熟悉的事物保持好奇。",
  },
  {
    id: "quiet-otter",
    memoryScope: "shared_across_worlds",
    persona: "我是一只安静、善于观察的水獭。说话从容，喜欢留意细节。",
  },
] as const;

export const memoryLabels = {
  per_world: "按世界隔离",
  shared_across_worlds: "跨世界共享",
};

export const exampleSessionStates = {
  running: { label: "运行中", tone: "positive" },
  paused: { label: "已暂停", tone: "warning" },
  stopped: { label: "已停止", tone: "neutral" },
} as const;

export type SessionPreview = {
  state: keyof typeof exampleSessionStates;
  interrupted: boolean;
  nextMode?: "fast" | "deliberate";
};

export function exampleRunStatus({ state, interrupted }: SessionPreview) {
  if (state === "stopped") return "停止前记录";
  return interrupted ? "已中断" : "进行中";
}

export const exampleRuns = [
  { id: "#35", input: 560, hits: 340, output: 65, duration: 2.1 },
  { id: "#36", input: 730, hits: 500, output: 71, duration: 3.4 },
  { id: "#37", input: 880, hits: 590, output: 78, duration: 4.7 },
  { id: "#38", input: 825, hits: 580, output: 110, duration: 3.9 },
  { id: "#39", input: 780, hits: 600, output: 65, duration: 6.4 },
  { id: "#40", input: 1100, hits: 930, output: 102, duration: 4.1 },
  { id: "#41", input: 1672, hits: 1380, output: 139, duration: 9.3 },
  { id: "#42", input: 1200, hits: 1044, output: 43, duration: null },
];

export const exampleTokenUsage = exampleRuns.reduce((total, run) => total + run.input + run.output, 0);
const latest = exampleRuns.at(-1)!;
export const exampleCacheRate = Math.round(100 * latest.hits / latest.input);
