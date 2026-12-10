import { tr } from "@ludensagent/web/i18n";

export const exampleProfiles = [
  {
    id: "brave-fox",
    memoryScope: "per_world",
    get persona() {
      return tr(
        "我是一只温和、专注的狐狸。表达清晰而简洁，对不熟悉的事物保持好奇。",
        "I am a gentle, focused fox. I speak clearly and concisely, and stay curious about unfamiliar things."
      );
    },
  },
  {
    id: "quiet-otter",
    memoryScope: "shared_across_worlds",
    get persona() {
      return tr(
        "我是一只安静、善于观察的水獭。说话从容，喜欢留意细节。",
        "I am a quiet, observant otter. I speak calmly and enjoy paying attention to details."
      );
    },
  },
] as const;

export const memoryLabels = {
  get per_world() {
    return tr("按世界隔离", "Per-world isolated");
  },
  get shared_across_worlds() {
    return tr("跨世界共享", "Shared across worlds");
  },
};

export const exampleSessionStates = {
  running: {
    get label() {
      return tr("运行中", "Running");
    },
    tone: "positive",
  },
  paused: {
    get label() {
      return tr("已暂停", "Paused");
    },
    tone: "warning",
  },
  stopped: {
    get label() {
      return tr("已停止", "Stopped");
    },
    tone: "neutral",
  },
} as const;

export type SessionPreview = {
  state: keyof typeof exampleSessionStates;
  interrupted: boolean;
  nextMode?: "fast" | "deliberate";
};

export function exampleRunStatus({ state, interrupted }: SessionPreview) {
  if (state === "stopped") return tr("停止前记录", "Pre-stop record");
  return interrupted ? tr("已中断", "Interrupted") : tr("进行中", "In progress");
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
