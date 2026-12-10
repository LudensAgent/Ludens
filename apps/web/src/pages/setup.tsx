import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { describeApiError } from "@ludensagent/web/api/errors";
import type {
  AgentProfileDraftView,
  ProviderCheckResultWire,
  ProviderDraftWireView,
  ProviderWireView,
} from "@ludensagent/control-plane/api-types";
import {
  fetchSetupOperation,
  fetchSetupProviderModels,
  fetchSetupStatus,
  resetSetupMock,
  startSetupPluginInstall,
  testSetupMemory,
  updateSetupMemory,
  type SetupMemoryTestResult,
  type SetupOperationView,
  type SetupPluginView,
  type SetupStatusView,
} from "@ludensagent/web/api/setup";
import { useResource } from "@ludensagent/web/api/use-resource";
import { useConsole } from "@ludensagent/web/console-context";
import { tr, useLocale } from "@ludensagent/web/i18n";
import {
  IconAlert,
  IconArrowLeft,
  IconArrowUpRight,
  IconBrain,
  IconCheck,
  IconChevronRight,
  IconCube,
  IconEye,
  IconEyeOff,
  IconGlobe,
  IconLayoutGrid,
  IconPlay,
  IconPuzzle,
  IconRefresh,
  IconSparkles,
  IconTerminal,
  IconUserCog,
  IconZap,
} from "@ludensagent/web/icons";
import {
  DEFAULT_DELIBERATE_THINKING_GUIDANCE,
  DEFAULT_FAST_THINKING_GUIDANCE,
} from "@ludensagent/web/pages/management";
import { useAction } from "@ludensagent/web/pages/use-action";
import { useToast } from "@ludensagent/web/toast";
import { Badge, ErrorNote, PageHeader, type BadgeTone } from "@ludensagent/web/ui";
import styles from "./setup.module.css";

type StepId = 0 | 1 | 2 | 3;

interface ProviderPreset {
  readonly id: string;
  readonly name: string;
  readonly tag?: string;
  readonly tagTone?: BadgeTone;
  readonly description: string;
  readonly providerId: string;
  readonly kind: "openai-compatible" | "deepseek";
  readonly baseUrl: string;
  readonly model: string;
  readonly models: readonly string[];
  readonly reasoningEffort?: "low" | "medium" | "high" | "max";
  readonly apiKeyOptional?: boolean;
  readonly apiKeyPlaceholder: string;
}

const CUSTOM_MODEL_OPTION = "__custom__";

const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    tag: "推荐",
    tagTone: "positive",
    description: "默认使用 deepseek-flash（统一模型 + 思考提示词控节奏），响应快、缓存命中率高。",
    providerId: "deepseek",
    kind: "deepseek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    models: ["deepseek-flash", "deepseek-v4-pro"],
    reasoningEffort: "low",
    apiKeyPlaceholder: "sk-...",
  },
  {
    id: "openai",
    name: "OpenAI",
    description: "标准 OpenAI 接口，预置 GPT-6.2（Sol / Astra）、GPT-6.1 Terra 与 GPT-6 Luna，并支持实时拉取。",
    providerId: "openai",
    kind: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-6.2-sol",
    models: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6-luna"],
    apiKeyPlaceholder: "sk-proj-...",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    tag: "多模型",
    tagTone: "info",
    description: "一个 Key 自由切换 DeepSeek V4.1、GPT-6.2、Claude 5.5、Gemini 4 等最新模型。",
    providerId: "openrouter",
    kind: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "deepseek/deepseek-v4.1-flash",
    models: [
      "deepseek/deepseek-v4.1-flash",
      "openai/gpt-6.2-sol",
      "openai/gpt-6.2-astra",
      "anthropic/claude-sonnet-5.5",
      "anthropic/claude-opus-5.5",
      "google/gemini-4-neon",
      "google/gemini-4-carbon",
    ],
    apiKeyPlaceholder: "sk-or-v1-...",
  },
  {
    id: "siliconflow",
    name: "硅基流动 / 国内中转",
    description: "国内直连 OpenAI 兼容聚合服务，预置 DeepSeek V4 / V3.2 与 Qwen3.8。",
    providerId: "siliconflow",
    kind: "openai-compatible",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    models: [
      "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      "deepseek-ai/DeepSeek-V4-Flash",
      "deepseek-ai/DeepSeek-V4-Pro",
      "deepseek-ai/DeepSeek-V3.2",
      "Qwen/Qwen3.8-27B",
    ],
    apiKeyPlaceholder: "sk-...",
  },
  {
    id: "ollama",
    name: "Ollama 本地模型",
    tag: "离线免费",
    tagTone: "neutral",
    description: "连接本机运行的 Ollama（免 API Key），预置 Qwen3.5 / Gemma 4 / DeepSeek-R1。",
    providerId: "ollama-local",
    kind: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen3.5:9b",
    models: [
      "qwen3.5:9b",
      "qwen3.5:27b",
      "gemma4:12b",
      "gemma4:26b",
      "deepseek-r1:14b",
      "qwen3-coder:30b",
    ],
    apiKeyOptional: true,
    apiKeyPlaceholder: "本地 Ollama 通常可留空（或填 ollama）",
  },
  {
    id: "custom",
    name: "自定义兼容接口",
    description: "任意 OpenAI 兼容端点（vLLM、LM Studio、自建代理等），支持拉取 /models 或手动填写。",
    providerId: "custom-llm",
    kind: "openai-compatible",
    baseUrl: "https://your-endpoint.example/v1",
    model: "",
    models: [],
    apiKeyPlaceholder: "输入 API Key（无鉴权可留空）",
  },
];

interface PersonaTemplate {
  readonly id: string;
  readonly label: string;
  readonly badge: string;
  readonly summary: string;
  readonly persona: string;
}

const PERSONA_TEMPLATES: readonly PersonaTemplate[] = [
  {
    id: "explorer",
    label: "探索发现型",
    badge: "推荐",
    summary: "好奇务实，偏好主动探索未知区域、记录地标与资源线索，行动前先核实环境状态与风险。",
    persona:
      "你是一位好奇心强且务实的自主探索者。你喜欢探索未知区域、记录重要地标与资源位置，在做出决定前总是优先基于直接观察到的事实与当前资源余量权衡利弊。",
  },
  {
    id: "architect",
    label: "规划建造型",
    badge: "结构导向",
    summary: "注重空间秩序与整体布局，偏好先勘察地形、清点材料并制定蓝图后再稳步推进工程。",
    persona:
      "你是一位注重结构秩序与美感的规划建造者。你习惯先观察地形、清点材料并建立清晰的长期工程规划，遇到阻碍时会复盘空间事实并自主调整方案。",
  },
  {
    id: "survivor",
    label: "稳健生存型",
    badge: "谨慎克制",
    summary: "重视物资余量与安全边界，面对未知风险保持冷静克制，掌握充分证据后再行动。",
    persona:
      "你是一位冷静克制的稳健生存者。你高度关注环境危险、时间节点与基础物资余量，不盲目冒险，总是在掌握充分证据后再自主选择稳妥的下一步。",
  },
];

function randomAgentSlug(): string {
  const words = ["pine", "brook", "ridge", "moss", "cove", "cedar", "flint", "meadow", "spark", "horizon"];
  const word = words[Math.floor(Math.random() * words.length)] ?? "agent";
  const num = Math.floor(100 + Math.random() * 900);
  return `agent-${word}-${num}`;
}

function deriveProfileId(displayName: string): string {
  const ascii = displayName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return ascii.length >= 2 ? ascii.slice(0, 32) : "";
}

function pluginBadge(status: SetupPluginView["status"]): {
  readonly label: string;
  readonly tone: BadgeTone;
  readonly live?: boolean;
} {
  switch (status) {
    case "enabled":
      return { label: "已启用", tone: "positive" };
    case "installed":
      return { label: "已安装", tone: "info" };
    case "installing":
      return { label: "安装中…", tone: "info", live: true };
    case "failed":
      return { label: "安装失败", tone: "critical" };
    case "not_installed":
    default:
      return { label: "未安装", tone: "neutral" };
  }
}

function defaultPluginsFromCatalog(): readonly SetupPluginView[] {
  return [
    {
      id: "minecraft",
      packageId: "ludens.minecraft.java",
      npmPackage: "@ludensagent/minecraft-adapter",
      companionPackage: "@ludensagent/minecraft-3d-memory@0.11.8",
      title: "Minecraft Java 1.20.1",
      subtitle: "官方 3D 沙盒适配器",
      description:
        "完整接入 Minecraft Java 1.20.1（支持单人局域网与本地服务器），包含三维体素记忆地图、空间蓝图与原生动作。",
      recommended: true,
      status: "not_installed",
    },
    {
      id: "gridworld",
      packageId: "ludens.gridworld",
      title: "Gridworld 演示沙盒",
      subtitle: "内置轻量环境 · 零下载",
      description:
        "无需启动游戏客户端即可验证模型连通性、自主目标规划、工具执行与 Session 观察台全链路。",
      builtIn: true,
      status: "not_installed",
    },
  ];
}

export function SetupPage({
  onExitSetup,
}: {
  readonly onExitSetup?: () => void;
} = {}) {
  useLocale();
  const { api, auth } = useConsole();
  const toast = useToast();
  const token = auth.getToken();

  const [step, setStep] = useState<StepId>(0);
  const [setupStatus, setSetupStatus] = useState<SetupStatusView | null>(null);
  const [setupLoading, setSetupLoading] = useState(true);
  const [setupError, setSetupError] = useState<unknown>(undefined);

  // Real control-plane resources (shared with rest of Console)
  const adaptersRes = useResource(
    (signal) => api.listAdapters({ limit: 200 }, { signal }),
    []
  );
  const providersRes = useResource(
    (signal) => api.listProviders({ limit: 200 }, { signal }),
    []
  );
  const profilesRes = useResource(
    (signal) => api.listProfiles({ limit: 200 }, { signal }),
    []
  );

  // Step 1: Plugin install state
  const [installSource, setInstallSource] = useState<"npm" | "local">("npm");
  const [localAdapterPath, setLocalAdapterPath] = useState("");
  const [activeOp, setActiveOp] = useState<SetupOperationView | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const installAction = useAction();

  // Step 2: Model provider state
  const [selectedPresetId, setSelectedPresetId] = useState<string>("deepseek");
  const activePreset = useMemo(
    () => PROVIDER_PRESETS.find((item) => item.id === selectedPresetId) ?? PROVIDER_PRESETS[0]!,
    [selectedPresetId]
  );
  const [providerId, setProviderId] = useState(PROVIDER_PRESETS[0]!.providerId);
  const [providerKind, setProviderKind] = useState<"openai-compatible" | "deepseek">(
    PROVIDER_PRESETS[0]!.kind
  );
  const [baseUrl, setBaseUrl] = useState(PROVIDER_PRESETS[0]!.baseUrl);
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [modelInput, setModelInput] = useState(PROVIDER_PRESETS[0]!.model);
  const [fetchedModels, setFetchedModels] = useState<readonly string[]>([]);
  const [customModelMode, setCustomModelMode] = useState(false);
  const [checkResult, setCheckResult] = useState<ProviderCheckResultWire | null>(null);
  const [providerNotice, setProviderNotice] = useState<string | null>(null);
  const providerAction = useAction();
  const checkAction = useAction();
  const fetchModelsAction = useAction();

  // Step 3: Memory engine state
  const [memoryBackend, setMemoryBackend] = useState<"sqlite" | "hindsight">("sqlite");
  const [hindsightUrl, setHindsightUrl] = useState("http://127.0.0.1:8888");
  const [hindsightBudget, setHindsightBudget] = useState<"low" | "mid" | "high">("mid");
  const [memoryTestResult, setMemoryTestResult] = useState<SetupMemoryTestResult | null>(null);
  const [memorySavedNotice, setMemorySavedNotice] = useState<string | null>(null);
  const memorySaveAction = useAction();
  const memoryTestAction = useAction();

  // Step 4: Quick Agent Profile state
  const [selectedPersonaId, setSelectedPersonaId] = useState<string>(PERSONA_TEMPLATES[0]!.id);
  const [displayName, setDisplayName] = useState("");
  const [profileId, setProfileId] = useState(() => randomAgentSlug());
  const [profileIdTouched, setProfileIdTouched] = useState(false);
  const [personaText, setPersonaText] = useState(PERSONA_TEMPLATES[0]!.persona);
  const [profileProviderId, setProfileProviderId] = useState("");
  const [profileModel, setProfileModel] = useState(PROVIDER_PRESETS[0]!.model);
  const [profileCustomModelMode, setProfileCustomModelMode] = useState(false);
  const [createdProfileId, setCreatedProfileId] = useState<string | null>(null);
  const profileAction = useAction();

  const resetAction = useAction();
  const [confirmResetMock, setConfirmResetMock] = useState(false);
  const pollTimerRef = useRef<number | null>(null);

  const loadSetupStatus = useCallback(async () => {
    setSetupLoading(true);
    setSetupError(undefined);
    try {
      const next = await fetchSetupStatus(token);
      setSetupStatus(next);
      if (next !== null) {
        setMemoryBackend(next.memory.backend);
        if (next.memory.hindsightUrl !== undefined && next.memory.hindsightUrl.length > 0) {
          setHindsightUrl(next.memory.hindsightUrl);
        }
        if (next.memory.hindsightBudget !== undefined) {
          setHindsightBudget(next.memory.hindsightBudget);
        }
      }
    } catch (error) {
      setSetupError(error);
    } finally {
      setSetupLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadSetupStatus();
  }, [loadSetupStatus]);

  const reloadAll = useCallback(() => {
    void loadSetupStatus();
    adaptersRes.reload();
    providersRes.reload();
    profilesRes.reload();
  }, [loadSetupStatus, adaptersRes.reload, providersRes.reload, profilesRes.reload]);

  // Poll active install operation until terminal, aborting cleanly on unmount
  // and stopping after repeated transport failures instead of looping forever.
  useEffect(() => {
    if (activeOp === null || activeOp.status !== "running") {
      return;
    }
    const opId = activeOp.operationId;
    const controller = new AbortController();
    let consecutiveErrors = 0;
    const MAX_POLL_ERRORS = 5;

    const schedule = (delayMs: number) => {
      pollTimerRef.current = window.setTimeout(async () => {
        try {
          const updated = await fetchSetupOperation(token, opId, controller.signal);
          if (controller.signal.aborted) return;
          consecutiveErrors = 0;
          setActiveOp(updated);
          if (updated.status === "completed") {
            toast.push("游戏适配器已安装并启用", "positive");
            reloadAll();
          } else if (updated.status === "failed") {
            toast.push(updated.error ?? "适配器安装失败", "critical");
            reloadAll();
          } else {
            schedule(450);
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          consecutiveErrors += 1;
          if (consecutiveErrors >= MAX_POLL_ERRORS) {
            const message = describeApiError(err);
            setActiveOp((current) =>
              current === null || current.operationId !== opId
                ? current
                : { ...current, status: "failed", error: `轮询安装状态失败：${message}` }
            );
            toast.push(`轮询安装状态失败：${message}`, "critical");
            return;
          }
          schedule(450 * (consecutiveErrors + 1));
        }
      }, delayMs);
    };
    schedule(450);
    return () => {
      controller.abort();
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [activeOp?.operationId, activeOp?.status, token, toast, reloadAll]);

  const providers = providersRes.data?.items ?? [];
  const profiles = profilesRes.data?.items ?? [];
  const catalogAdapters = adaptersRes.data?.items ?? [];

  // Keep Step 4 provider selection synced when providers load or get created
  useEffect(() => {
    if (profileProviderId === "" && providers[0] !== undefined) {
      setProfileProviderId(providers[0].providerId);
    }
  }, [profileProviderId, providers]);

  // Merge setup plugin metadata with real catalog adapter state
  const plugins: readonly SetupPluginView[] = useMemo(() => {
    const base = setupStatus?.plugins ?? defaultPluginsFromCatalog();
    return base.map((plugin) => {
      const match = catalogAdapters.find((entry) => entry.packageId === plugin.packageId);
      if (activeOp !== null && activeOp.pluginId === plugin.id && activeOp.status === "running") {
        return { ...plugin, status: "installing" as const };
      }
      if (match?.state === "enabled") {
        return {
          ...plugin,
          status: "enabled" as const,
          installedVersion: plugin.installedVersion ?? match.packageVersion,
        };
      }
      return plugin;
    });
  }, [setupStatus?.plugins, catalogAdapters, activeOp]);

  const enabledAdapterCount = plugins.filter((item) => item.status === "enabled").length;
  const stepDone = [
    enabledAdapterCount > 0,
    providers.length > 0,
    true, // Local SQLite is ready out of the box!
    profiles.length > 0,
  ] as const;

  const completedCount = stepDone.filter(Boolean).length;
  const readinessPercent = Math.round((completedCount / 4) * 100);
  const setupBackendAvailable = setupStatus !== null && setupStatus.available;

  const availableModels = useMemo(() => {
    const merged = [...fetchedModels, ...activePreset.models];
    return [...new Set(merged.filter((item) => item.trim().length > 0))];
  }, [fetchedModels, activePreset.models]);

  const applyPreset = (preset: ProviderPreset) => {
    setSelectedPresetId(preset.id);
    setProviderId(preset.providerId);
    setProviderKind(preset.kind);
    setBaseUrl(preset.baseUrl);
    setModelInput(preset.model);
    setFetchedModels([]);
    setCustomModelMode(preset.models.length === 0);
    setProfileModel(preset.model);
    setCheckResult(null);
    setProviderNotice(null);
  };

  const handleFetchModels = async () => {
    setProviderNotice(null);
    const trimmedUrl = baseUrl.trim();
    if (trimmedUrl.length === 0) {
      setProviderNotice("请先填写 Base URL 再拉取模型列表。");
      return;
    }
    if (!setupBackendAvailable) {
      setProviderNotice("当前控制面未开启向导接口，请直接手动输入模型 ID。");
      return;
    }
    const result = await fetchModelsAction.run(() =>
      fetchSetupProviderModels(token, {
        baseUrl: trimmedUrl,
        ...(apiKey.trim().length > 0 ? { apiKey: apiKey.trim() } : {}),
        kind: providerKind,
      })
    );
    if (result === undefined) return;
    if (!result.ok || result.models.length === 0) {
      setProviderNotice(result.message ?? "接口未返回可用模型列表，你可以直接手动输入模型 ID。");
      return;
    }
    setFetchedModels(result.models);
    setCustomModelMode(false);
    if (modelInput.trim().length === 0 || !result.models.includes(modelInput)) {
      const preferred =
        providerKind === "deepseek" && result.models.includes("deepseek-flash")
          ? "deepseek-flash"
          : result.models[0]!;
      setModelInput(preferred);
      setProfileModel(preferred);
    }
    toast.push(`已从接口拉取 ${result.models.length} 个可用模型`, "positive");
  };

  const applyPersona = (template: PersonaTemplate) => {
    setSelectedPersonaId(template.id);
    setPersonaText(template.persona);
  };

  const handleInstallPlugin = async (
    plugin: SetupPluginView,
    source: "npm" | "local" | "builtin"
  ) => {
    if (!setupBackendAvailable) {
      toast.push("当前控制面未开启安装向导接口，请使用 npm run setup 启动。", "warning");
      return;
    }
    if (source === "local" && localAdapterPath.trim().length === 0) {
      toast.push("请先填写本地适配器目录路径。", "warning");
      return;
    }
    const op = await installAction.run(() =>
      startSetupPluginInstall(token, {
        pluginId: plugin.id,
        source,
        ...(source === "local" ? { localPath: localAdapterPath.trim() } : {}),
      })
    );
    if (op !== undefined) {
      setActiveOp(op);
      setShowLogs(false);
      if (op.status === "completed") {
        toast.push(`${plugin.title} 已启用`, "positive");
        reloadAll();
      }
    }
  };

  const handleSaveAndCheckProvider = async () => {
    setProviderNotice(null);
    setCheckResult(null);
    const trimmedId = providerId.trim();
    const trimmedUrl = baseUrl.trim();
    const trimmedModel = modelInput.trim();
    if (trimmedId.length === 0 || trimmedUrl.length === 0) {
      setProviderNotice("请填写 Provider ID 与 Base URL。");
      return;
    }
    if (!activePreset.apiKeyOptional && apiKey.trim().length === 0) {
      const exists = providers.some((item) => item.providerId === trimmedId);
      if (!exists) {
        setProviderNotice("请输入 API Key 后再保存并测试。");
        return;
      }
    }

    const draft: ProviderDraftWireView = {
      providerId: trimmedId,
      kind: providerKind,
      baseUrl: trimmedUrl,
      ...(activePreset.reasoningEffort !== undefined
        ? { reasoningEffort: activePreset.reasoningEffort }
        : {}),
    };
    const secret = apiKey.trim().length === 0 ? undefined : { apiKey: apiKey.trim() };
    const existing: ProviderWireView | undefined = providers.find(
      (item) => item.providerId === trimmedId
    );

    const saved = await providerAction.run(() =>
      existing === undefined
        ? api.createProvider(draft, secret)
        : api.updateProvider(existing.providerId, existing.revision, draft, secret)
    );
    if (saved === undefined) {
      return;
    }

    setApiKey("");
    setProfileProviderId(saved.providerId);
    setProfileModel(trimmedModel || activePreset.model);
    providersRes.reload();
    toast.push(`模型接口 ${saved.providerId} 已保存`, "positive");

    if (trimmedModel.length > 0) {
      const checked = await checkAction.run(() =>
        api.checkProvider(saved.providerId, trimmedModel)
      );
      if (checked !== undefined) {
        setCheckResult(checked);
        if (checked.ok) {
          toast.push(`模型连通性测试通过（${checked.latencyMs} ms）`, "positive");
        }
      }
    }
  };

  const handleTestMemory = async () => {
    setMemoryTestResult(null);
    setMemorySavedNotice(null);
    const trimmed = hindsightUrl.trim();
    if (trimmed.length === 0) {
      setMemorySavedNotice("请填写 Hindsight 服务地址。");
      return;
    }
    const result = await memoryTestAction.run(() => testSetupMemory(token, trimmed));
    if (result !== undefined) {
      setMemoryTestResult(result);
    }
  };

  const handleSaveMemory = async () => {
    setMemorySavedNotice(null);
    if (!setupBackendAvailable) {
      setMemorySavedNotice("已确认使用本地 SQLite（每 Session 独立隔离）。");
      return;
    }
    const updated = await memorySaveAction.run(() =>
      updateSetupMemory(token, {
        backend: memoryBackend,
        ...(memoryBackend === "hindsight"
          ? { hindsightUrl: hindsightUrl.trim(), hindsightBudget }
          : {}),
      })
    );
    if (updated !== undefined) {
      setSetupStatus((prev) => (prev === null ? prev : { ...prev, memory: updated }));
      const msg =
        updated.backend === "sqlite"
          ? "已切换为本地 SQLite 记忆引擎（默认按 Session 独立隔离）。"
          : `已启用 Hindsight 语义记忆（${updated.hindsightUrl ?? hindsightUrl} · budget=${updated.hindsightBudget ?? hindsightBudget}）。`;
      setMemorySavedNotice(msg);
      toast.push("记忆引擎配置已更新", "positive");
    }
  };

  const handleCreateProfile = async () => {
    if (profileProviderId.trim().length === 0) {
      toast.push("请先在第 2 步配置一个模型 Provider。", "warning");
      return;
    }
    const trimmedProfileId = profileId.trim();
    const trimmedName = displayName.trim();
    const trimmedModel = profileModel.trim();
    if (trimmedProfileId.length === 0 || trimmedName.length === 0 || trimmedModel.length === 0) {
      toast.push("请完整填写 Agent 名称、档案 ID 和模型 ID。", "warning");
      return;
    }

    const selectedProvider = providers.find((item) => item.providerId === profileProviderId);
    const isDeepSeek = selectedProvider?.kind === "deepseek";
    const unifiedReasoning = isDeepSeek
      ? { enabled: true, effort: "low" as const }
      : undefined;

    const draft: AgentProfileDraftView = {
      profileId: trimmedProfileId,
      displayName: trimmedName,
      persona: personaText.trim(),
      models: {
        provider: { providerId: profileProviderId },
        fast: trimmedModel,
        deliberate: trimmedModel,
        fastTemplate: {
          reasoning: unifiedReasoning ?? { enabled: false },
          thinkingGuidance: DEFAULT_FAST_THINKING_GUIDANCE,
          maxModelCalls: 2,
          maxToolCalls: 8,
          maxDurationMs: 30_000,
          maxOutputTokens: isDeepSeek ? 4_000 : 2_000,
        },
        deliberateTemplate: {
          reasoning: unifiedReasoning ?? { enabled: true },
          thinkingGuidance: DEFAULT_DELIBERATE_THINKING_GUIDANCE,
          maxModelCalls: 6,
          maxToolCalls: 24,
          maxDurationMs: 120_000,
          maxOutputTokens: 8_000,
        },
      },
      memoryScope: "per_session",
    };

    const created = await profileAction.run(() => api.createProfile(draft));
    if (created !== undefined) {
      setCreatedProfileId(created.profileId);
      profilesRes.reload();
      toast.push(`Agent 档案「${created.displayName}」已创建`, "positive");
    }
  };

  const handleResetMock = async () => {
    const next = await resetAction.run(() => resetSetupMock(token));
    if (next !== undefined) {
      setSetupStatus(next);
      setActiveOp(null);
      setCheckResult(null);
      setMemoryTestResult(null);
      setMemorySavedNotice(null);
      setCreatedProfileId(null);
      setDisplayName("");
      setProfileId(randomAgentSlug());
      setProfileIdTouched(false);
      setProfileProviderId("");
      setStep(0);
      adaptersRes.reload();
      providersRes.reload();
      profilesRes.reload();
      setConfirmResetMock(false);
      toast.push("已重置演示环境状态，可重新体验全流程", "info");
    }
  };

  const steps: readonly {
    readonly id: StepId;
    readonly title: string;
    readonly subtitle: string;
    readonly done: boolean;
  }[] = [
    {
      id: 0,
      title: "游戏适配器",
      subtitle:
        enabledAdapterCount > 0 ? `已启用 ${enabledAdapterCount} 个适配器` : "安装 Minecraft 或沙盒",
      done: stepDone[0],
    },
    {
      id: 1,
      title: "模型接口",
      subtitle:
        providers.length > 0
          ? `已配置 ${providers[0]!.providerId}`
          : "DeepSeek / OpenAI / Ollama",
      done: stepDone[1],
    },
    {
      id: 2,
      title: "记忆引擎",
      subtitle: memoryBackend === "hindsight" ? "Hindsight 语义增强" : "本地 SQLite（开箱即用）",
      done: stepDone[2],
    },
    {
      id: 3,
      title: "Agent 档案与开玩",
      subtitle:
        profiles.length > 0 ? `已有 ${profiles.length} 个档案` : "创建首个自主 Agent",
      done: stepDone[3],
    },
  ];

  return (
    <div className={`${styles.wizard} stack view-enter`}>
      <PageHeader
        eyebrow={
          <>
            <IconSparkles size={13} />
            <span>{tr("Ludens Agent 本地部署向导", "Ludens Agent Local Setup Wizard")}</span>
            {setupStatus?.mockMode === true && (
              <Badge tone="warning">{tr("UI 交互演示模式 (Mock)", "UI Preview Mode (Mock)")}</Badge>
            )}
          </>
        }
        title={tr("可视化安装与快速上手", "Visual Setup & Quick Start")}
        description={tr(
          "按步骤安装游戏适配器、接入大模型并创建首个自主 Agent 档案。所有 Session 记忆、体素地图与派生技能默认按会话独立隔离。",
          "Install a game adapter, configure an LLM provider, choose memory engine, and create your first agent profile. Every session is isolated by default."
        )}
        actions={
          <>
            {setupStatus?.mockMode === true && (
              confirmResetMock ? (
                <>
                  <button
                    type="button"
                    className="button danger sm"
                    disabled={resetAction.busy}
                    onClick={() => void handleResetMock()}
                  >
                    <IconRefresh size={13} />
                    <span>
                      {resetAction.busy
                        ? tr("重置中…", "Resetting…")
                        : tr("确认重置", "Confirm Reset")}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="button sm"
                    disabled={resetAction.busy}
                    onClick={() => setConfirmResetMock(false)}
                  >
                    {tr("取消", "Cancel")}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="button sm"
                  disabled={resetAction.busy}
                  onClick={() => setConfirmResetMock(true)}
                >
                  <IconRefresh size={13} />
                  <span>{tr("重置演示状态", "Reset Demo")}</span>
                </button>
              )
            )}
            <button
              type="button"
              className="button sm"
              disabled={setupLoading}
              onClick={reloadAll}
            >
              <IconRefresh size={13} />
              <span>{tr("刷新状态", "Refresh")}</span>
            </button>
            <a className="button sm" href="#/overview" onClick={() => onExitSetup?.()}>
              <span>{tr("前往总览", "Overview")}</span>
              <IconArrowUpRight size={13} />
            </a>
          </>
        }
      />

      {setupError !== undefined && <ErrorNote error={setupError} />}
      {!setupLoading && !setupBackendAvailable && (
        <p className="note" data-tone="warning">
          当前控制面未挂载 <code>/api/v1/setup/*</code> 一键插件安装路由（可能以普通{" "}
          <code>ludens serve</code> 模式启动）。你仍可在第 2、4 步配置模型与档案，或通过{" "}
          <code>npm run setup</code> 启动完整向导模式。
        </p>
      )}

      {/* Environment & Readiness Bar */}
      <section className={`panel ${styles.envStrip}`} aria-label="本机运行环境与配置进度">
        <div className={styles.envRow}>
          <div className={styles.envChips}>
            <span className={styles.envChip}>
              <IconTerminal size={13} />
              <span className="mono">{setupStatus?.environment.nodeVersion ?? "Node.js 本地运行"}</span>
            </span>
            <span className={styles.envChip}>
              <IconGlobe size={13} />
              <span>仅监听本机 127.0.0.1（免 Token）</span>
            </span>
            <span className={styles.envChip}>
              <IconBrain size={13} />
              <span>
                记忆引擎：
                {memoryBackend === "hindsight" ? "Hindsight（按 Session 隔离）" : "SQLite（按 Session 隔离）"}
              </span>
            </span>
            {setupStatus?.environment.dataDir !== undefined && (
              <span className={styles.envChip} title={setupStatus.environment.dataDir}>
                <span>数据目录</span>
                <code className="mono">{setupStatus.environment.dataDir}</code>
              </span>
            )}
          </div>
          <div className={styles.readinessMeta}>
            <span>就绪进度 {completedCount} / 4</span>
            <Badge tone={completedCount === 4 ? "positive" : "info"}>
              {completedCount === 4 ? "全部就绪" : `${readinessPercent}%`}
            </Badge>
          </div>
        </div>
        <div className={styles.progressTrack} role="progressbar" aria-valuenow={readinessPercent} aria-valuemin={0} aria-valuemax={100}>
          <div className={styles.progressFill} style={{ width: `${readinessPercent}%` }} />
        </div>
      </section>

      {/* 4-Step Interactive Stepper */}
      <nav className={styles.stepper} aria-label="安装向导步骤">
        {steps.map((item, idx) => (
          <button
            key={item.id}
            type="button"
            className={styles.stepTab}
            data-active={step === item.id ? "true" : undefined}
            data-done={item.done ? "true" : undefined}
            aria-current={step === item.id ? "step" : undefined}
            onClick={() => setStep(item.id)}
          >
            <span className={styles.stepIndex} aria-hidden="true">
              {item.done ? <IconCheck size={13} /> : idx + 1}
            </span>
            <span className={styles.stepCopy}>
              <span className={styles.stepTitle}>{item.title}</span>
              <span className={styles.stepSubtitle}>{item.subtitle}</span>
            </span>
          </button>
        ))}
      </nav>

      {/* STEP 1: Game Adapters */}
      {step === 0 && (
        <section className={`panel ${styles.stageCard}`} aria-label="第 1 步：安装游戏适配器">
          <header className={styles.stageHead}>
            <div className={styles.stageHeadCopy}>
              <h2>第 1 步 · 安装并启用游戏适配器</h2>
              <p className="muted">
                选择你想让 Ludens 接入的游戏环境。Minecraft 适配器会自动拉取对应版本的空间体素记忆库与游戏知识资产。
              </p>
            </div>
            <Badge tone={enabledAdapterCount > 0 ? "positive" : "neutral"} dot>
              已启用 {enabledAdapterCount} / {plugins.length}
            </Badge>
          </header>

          <ErrorNote error={installAction.error} />

          <div className={styles.pluginGrid}>
            {plugins.map((plugin) => {
              const badge = pluginBadge(plugin.status);
              const isMinecraft = !plugin.builtIn;
              const isInstallingThis =
                activeOp !== null && activeOp.pluginId === plugin.id && activeOp.status === "running";
              const showOpForThis = activeOp !== null && activeOp.pluginId === plugin.id;

              return (
                <article
                  key={plugin.id}
                  className={styles.pluginCard}
                  data-featured={plugin.recommended ? "true" : undefined}
                  data-enabled={plugin.status === "enabled" ? "true" : undefined}
                >
                  <div className={styles.pluginTop}>
                    <div className={styles.pluginIdentity}>
                      <span
                        className={`${styles.pluginIcon} ${plugin.builtIn ? styles.pluginIconMuted : ""}`}
                        aria-hidden="true"
                      >
                        {plugin.builtIn ? <IconLayoutGrid size={18} /> : <IconCube size={18} />}
                      </span>
                      <div className={styles.pluginTitleBlock}>
                        <div className={styles.pluginTitleRow}>
                          <h3>{plugin.title}</h3>
                          {plugin.recommended && <Badge tone="info">推荐</Badge>}
                        </div>
                        <span className="muted" style={{ fontSize: "0.84rem" }}>
                          {plugin.subtitle}
                          {plugin.installedVersion !== undefined ? ` · v${plugin.installedVersion}` : ""}
                        </span>
                      </div>
                    </div>
                    <Badge tone={badge.tone} dot live={badge.live}>
                      {badge.label}
                    </Badge>
                  </div>

                  <p className={styles.pluginDesc}>{plugin.description}</p>

                  {(plugin.npmPackage !== undefined || plugin.companionPackage !== undefined || plugin.builtIn) && (
                    <div className={styles.pkgChips}>
                      {plugin.npmPackage !== undefined && <code>{plugin.npmPackage}</code>}
                      {plugin.companionPackage !== undefined && <code>{plugin.companionPackage}</code>}
                      {plugin.builtIn && <code>@ludensagent/gridworld-adapter</code>}
                      {plugin.builtIn && <code>内置零依赖</code>}
                    </div>
                  )}

                  {plugin.builtIn && plugin.status !== "enabled" && (
                    <div className={styles.sourceBox}>
                      <div className={styles.sourceHead}>
                        <span className={styles.sourceLabel}>内置运行特性</span>
                        <Badge tone="neutral">无需下载</Badge>
                      </div>
                      <p className="muted" style={{ fontSize: "0.84rem" }}>
                        随控制面直接附带，适合在未启动游戏客户端时快速测试模型响应、目标规划与 Session 观察台。
                      </p>
                    </div>
                  )}

                  {isMinecraft && plugin.status !== "enabled" && (
                    <div className={styles.sourceBox}>
                      <div className={styles.sourceHead}>
                        <span className={styles.sourceLabel}>安装来源</span>
                        <div className="segmented" role="group" aria-label="适配器安装来源">
                          <button
                            type="button"
                            aria-pressed={installSource === "npm"}
                            onClick={() => setInstallSource("npm")}
                            disabled={isInstallingThis}
                          >
                            npm 在线安装
                          </button>
                          <button
                            type="button"
                            aria-pressed={installSource === "local"}
                            onClick={() => setInstallSource("local")}
                            disabled={isInstallingThis}
                          >
                            本地目录（开发）
                          </button>
                        </div>
                      </div>
                      {installSource === "local" ? (
                        <label className="field">
                          <span>本地适配器目录路径</span>
                          <input
                            type="text"
                            placeholder="例如 E:\LudensAgent\curio-minecraft-adapter"
                            value={localAdapterPath}
                            disabled={isInstallingThis}
                            onChange={(event) => setLocalAdapterPath(event.currentTarget.value)}
                          />
                          <small className="muted">
                            适用于尚未发布 npm 包前的本地联调或自行修改适配器源码。
                          </small>
                        </label>
                      ) : (
                        <p className="muted" style={{ fontSize: "0.84rem" }}>
                          将自动安装至 <code>{setupStatus?.environment.pluginsDir ?? "~/.ludens/plugins"}</code>，并校验包清单与 SHA-256 哈希。
                        </p>
                      )}
                    </div>
                  )}

                  <div className={`toolbar ${styles.pluginFooter}`}>
                    {plugin.status === "enabled" ? (
                      <>
                        <Badge tone="positive">
                          <IconCheck size={12} />
                          <span>已就绪，可用于新建 Session</span>
                        </Badge>
                        <a className="button sm text" href={`#/adapters/${encodeURIComponent(plugin.packageId)}`}>
                          <span>查看包详情</span>
                          <IconArrowUpRight size={13} />
                        </a>
                      </>
                    ) : (
                      <button
                        type="button"
                        className={`button ${plugin.recommended ? "primary" : ""}`}
                        disabled={installAction.busy || isInstallingThis || !setupBackendAvailable}
                        onClick={() =>
                          void handleInstallPlugin(
                            plugin,
                            plugin.builtIn ? "builtin" : installSource
                          )
                        }
                      >
                        {isInstallingThis ? (
                          <>
                            <IconRefresh size={14} />
                            <span>正在安装并启用…</span>
                          </>
                        ) : (
                          <>
                            <IconPuzzle size={14} />
                            <span>
                              {plugin.builtIn ? "一键启用演示沙盒" : "一键安装并启用"}
                            </span>
                          </>
                        )}
                      </button>
                    )}
                  </div>

                  {showOpForThis && (
                    <div className={styles.timeline} aria-live="polite">
                      <div className={styles.timelineHead}>
                        <span>
                          {activeOp.status === "running"
                            ? "正在执行安装流水线…"
                            : activeOp.status === "completed"
                              ? "安装与重载完成"
                              : "安装中断"}
                        </span>
                        <span className="mono muted">{activeOp.progress}%</span>
                      </div>
                      <div className={styles.progressTrack}>
                        <div
                          className={styles.progressFill}
                          style={{ width: `${activeOp.progress}%` }}
                        />
                      </div>
                      <ol className={styles.timelineSteps}>
                        {activeOp.steps.map((opStep) => (
                          <li
                            key={opStep.id}
                            className={styles.timelineStep}
                            data-status={opStep.status}
                          >
                            <span className={styles.stepDot} aria-hidden="true">
                              {opStep.status === "completed" ? (
                                <IconCheck size={10} />
                              ) : opStep.status === "failed" ? (
                                "!"
                              ) : null}
                            </span>
                            <span>{opStep.label}</span>
                            {opStep.detail !== undefined && (
                              <span className="mono muted" style={{ fontSize: "0.78rem" }}>
                                {opStep.detail}
                              </span>
                            )}
                          </li>
                        ))}
                      </ol>
                      {activeOp.error !== undefined && (
                        <p className="note" role="alert">
                          {activeOp.error}
                        </p>
                      )}
                      {activeOp.logs.length > 0 && (
                        <div>
                          <button
                            type="button"
                            className="button sm text"
                            onClick={() => setShowLogs((open) => !open)}
                          >
                            <IconTerminal size={13} />
                            <span>{showLogs ? "收起安装日志" : `查看安装日志 (${activeOp.logs.length} 行)`}</span>
                          </button>
                          {showLogs && (
                            <pre className={styles.logPre}>{activeOp.logs.join("\n")}</pre>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>

          <footer className={styles.stageFoot}>
            <span className="muted" style={{ fontSize: "0.86rem" }}>
              提示：安装适配器不会自动赋予 Agent 游戏内高危权限，具体权限仍由每个 Session 单独授予。
            </span>
            <button
              type="button"
              className="button primary"
              onClick={() => setStep(1)}
            >
              <span>下一步：配置模型接口</span>
              <IconChevronRight size={15} />
            </button>
          </footer>
        </section>
      )}

      {/* STEP 2: LLM Provider */}
      {step === 1 && (
        <section className={`panel ${styles.stageCard}`} aria-label="第 2 步：配置模型接口">
          <header className={styles.stageHead}>
            <div className={styles.stageHeadCopy}>
              <h2>第 2 步 · 配置大模型 Provider</h2>
              <p className="muted">
                选择常用预设自动填充地址与可用模型，填入 API Key 并一键验证连通性。
                <strong>密钥仅保存在本机数据目录。</strong>
              </p>
            </div>
            <Badge tone={providers.length > 0 ? "positive" : "neutral"} dot>
              已配置 {providers.length} 个 Provider
            </Badge>
          </header>

          {providers.length > 0 && (
            <div className={styles.savedList}>
              <span className="muted" style={{ fontSize: "0.88rem", fontWeight: 560 }}>
                已有模型接口：
              </span>
              {providers.map((item) => (
                <Badge key={item.providerId} tone="positive" dot>
                  <span className="mono">{item.providerId}</span>
                  <span>({item.kind})</span>
                </Badge>
              ))}
              <a className="button sm text" href="#/models" style={{ marginInlineStart: "auto" }}>
                <span>前往模型高级管理</span>
                <IconArrowUpRight size={13} />
              </a>
            </div>
          )}

          <div className="stack-sm">
            <span style={{ fontSize: "0.88rem", fontWeight: 600, color: "var(--ink-secondary)" }}>
              1. 选择服务商预设
            </span>
            <div className={styles.presetGrid}>
              {PROVIDER_PRESETS.map((preset) => {
                const selected = preset.id === selectedPresetId;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={styles.presetCard}
                    data-selected={selected ? "true" : undefined}
                    onClick={() => applyPreset(preset)}
                  >
                    <div className={styles.presetTop}>
                      <span className={styles.presetName}>{preset.name}</span>
                      {preset.tag !== undefined && (
                        <Badge tone={preset.tagTone ?? "neutral"}>{preset.tag}</Badge>
                      )}
                    </div>
                    <span className={styles.presetMeta}>{preset.description}</span>
                    <span className={`mono muted ${styles.presetFoot}`} style={{ fontSize: "0.78rem" }}>
                      {preset.model.length > 0 ? `默认 ${preset.model}` : "支持拉取 /models"}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <form
            className="stack"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSaveAndCheckProvider();
            }}
          >
            <div className="form-grid">
              <label className="field">
                <span>Provider ID</span>
                <input
                  required
                  value={providerId}
                  onChange={(event) => setProviderId(event.currentTarget.value)}
                  placeholder="deepseek"
                />
              </label>

              <label className="field">
                <span>接口协议类型</span>
                <select
                  value={providerKind}
                  onChange={(event) =>
                    setProviderKind(
                      event.currentTarget.value === "deepseek" ? "deepseek" : "openai-compatible"
                    )
                  }
                >
                  <option value="deepseek">DeepSeek 原生协议</option>
                  <option value="openai-compatible">OpenAI 兼容协议</option>
                </select>
              </label>

              <label className="field">
                <span>Base URL</span>
                <input
                  required
                  type="url"
                  value={baseUrl}
                  onChange={(event) => setBaseUrl(event.currentTarget.value)}
                  placeholder="https://api.deepseek.com"
                />
              </label>

              <label className="field">
                <span>
                  API Key{activePreset.apiKeyOptional ? "（本地模型可留空）" : ""}
                </span>
                <div className={styles.secretWrap}>
                  <input
                    type={showApiKey ? "text" : "password"}
                    autoComplete="new-password"
                    value={apiKey}
                    onChange={(event) => setApiKey(event.currentTarget.value)}
                    placeholder={activePreset.apiKeyPlaceholder}
                  />
                  <button
                    type="button"
                    className={styles.secretToggle}
                    aria-label={showApiKey ? "隐藏 API Key" : "显示 API Key"}
                    onClick={() => setShowApiKey((visible) => !visible)}
                  >
                    {showApiKey ? <IconEyeOff size={15} /> : <IconEye size={15} />}
                  </button>
                </div>
                <small className="muted">
                  <strong>密钥仅保存在本机数据目录。</strong>保存后不回显明文。
                </small>
              </label>

              {availableModels.length > 0 ? (
                <>
                  <label className={`field ${customModelMode ? "" : styles.fullSpan}`}>
                    <span>心智模型（用于连通性测试；快速与深度通过提示词控制节奏）</span>
                    <div className={styles.inlineInputRow}>
                      <select
                        value={
                          customModelMode || !availableModels.includes(modelInput)
                            ? CUSTOM_MODEL_OPTION
                            : modelInput
                        }
                        onChange={(event) => {
                          const chosen = event.currentTarget.value;
                          if (chosen === CUSTOM_MODEL_OPTION) {
                            setCustomModelMode(true);
                          } else {
                            setCustomModelMode(false);
                            setModelInput(chosen);
                            setProfileModel(chosen);
                          }
                        }}
                      >
                        {availableModels.map((item) => (
                          <option key={item} value={item}>
                            {item}
                          </option>
                        ))}
                        <option value={CUSTOM_MODEL_OPTION}>其他模型（手动输入）…</option>
                      </select>
                      <button
                        type="button"
                        className="button sm"
                        disabled={fetchModelsAction.busy || !setupBackendAvailable}
                        onClick={() => void handleFetchModels()}
                      >
                        <IconRefresh size={13} />
                        <span>{fetchModelsAction.busy ? "拉取中…" : "拉取模型列表"}</span>
                      </button>
                    </div>
                  </label>
                  {(customModelMode || !availableModels.includes(modelInput)) && (
                    <label className="field">
                      <span>自定义模型 ID</span>
                      <input
                        required
                        value={modelInput}
                        onChange={(event) => {
                          setModelInput(event.currentTarget.value);
                          setProfileModel(event.currentTarget.value);
                        }}
                        placeholder="输入模型 ID"
                      />
                    </label>
                  )}
                </>
              ) : (
                <label className={`field ${styles.fullSpan}`}>
                  <span>心智模型 ID（可点击右侧从接口实时拉取，或直接手动输入）</span>
                  <div className={styles.inlineInputRow}>
                    <input
                      required
                      value={modelInput}
                      onChange={(event) => {
                        setModelInput(event.currentTarget.value);
                        setProfileModel(event.currentTarget.value);
                      }}
                      placeholder="填写模型 ID，或点右侧「拉取模型列表」"
                    />
                    <button
                      type="button"
                      className="button sm"
                      disabled={fetchModelsAction.busy || !setupBackendAvailable}
                      onClick={() => void handleFetchModels()}
                    >
                      <IconRefresh size={13} />
                      <span>{fetchModelsAction.busy ? "拉取中…" : "拉取模型列表"}</span>
                    </button>
                  </div>
                </label>
              )}
            </div>

            <div className="toolbar">
              <button
                type="submit"
                className="button primary"
                disabled={providerAction.busy || checkAction.busy}
              >
                <IconZap size={14} />
                <span>
                  {providerAction.busy
                    ? "正在保存…"
                    : checkAction.busy
                      ? "正在测试连接…"
                      : "保存并测试连接"}
                </span>
              </button>
            </div>
          </form>

          <ErrorNote error={providerAction.error} />
          <ErrorNote error={checkAction.error} />
          <ErrorNote error={fetchModelsAction.error} />
          {providerNotice !== null && (
            <p className="note" data-tone="warning">
              {providerNotice}
            </p>
          )}
          {checkResult !== null &&
            (checkResult.ok ? (
              <p className="note" data-tone="positive" role="status">
                连接测试通过 · 延迟 <strong className="mono">{checkResult.latencyMs} ms</strong> ·
                模型 <code>{modelInput}</code> 响应正常（finishReason:{" "}
                <code>{checkResult.finishReason}</code>）
              </p>
            ) : (
              <p className="note" role="alert">
                连接测试失败（<code>{checkResult.code}</code>）：{checkResult.message}
              </p>
            ))}

          <footer className={styles.stageFoot}>
            <button type="button" className="button" onClick={() => setStep(0)}>
              <IconArrowLeft size={14} />
              <span>上一步</span>
            </button>
            <button type="button" className="button primary" onClick={() => setStep(2)}>
              <span>下一步：记忆引擎</span>
              <IconChevronRight size={15} />
            </button>
          </footer>
        </section>
      )}

      {/* STEP 3: Memory Engine */}
      {step === 2 && (
        <section className={`panel ${styles.stageCard}`} aria-label="第 3 步：选择记忆引擎">
          <header className={styles.stageHead}>
            <div className={styles.stageHeadCopy}>
              <h2>第 3 步 · 选择记忆引擎</h2>
              <p className="muted">
                普通玩家推荐直接保持默认本地 SQLite，无需安装 Docker 或外部数据库即可开箱畅玩。
              </p>
            </div>
            <Badge tone="positive" dot>
              当前：{memoryBackend === "hindsight" ? "Hindsight 语义记忆" : "本地 SQLite"}
            </Badge>
          </header>

          <p className="note">
            <strong>按会话严格隔离：</strong>每个 Session 的长期记忆、体素地图、空间蓝图与派生技能均独立存放在{" "}
            <code>sessions/&lt;sessionKey&gt;/</code> 目录下，新建不同存档或不同人格时绝不会串味。
          </p>

          <div className={styles.memoryGrid}>
            <button
              type="button"
              className={styles.choiceCard}
              data-selected={memoryBackend === "sqlite" ? "true" : undefined}
              onClick={() => {
                setMemoryBackend("sqlite");
                setMemoryTestResult(null);
              }}
            >
              <div className={styles.choiceHead}>
                <span className={styles.choiceTitle}>
                  <span className={styles.radioRing} aria-hidden="true" />
                  <span>本地 SQLite 记忆库</span>
                </span>
                <Badge tone="positive">默认推荐</Badge>
              </div>
              <p className="muted" style={{ fontSize: "0.88rem" }}>
                零配置、单文件存储、离线免费，适合绝大多数本地玩家与初次体验。
              </p>
              <ul className={styles.bulletList}>
                <li>无需 Docker、Python 或外部向量数据库</li>
                <li>每个 Session 拥有独立 <code>memory.sqlite</code>，删除 Session 即彻底清理</li>
                <li>支持关键词、时间线与事实检索，响应极快</li>
              </ul>
            </button>

            <button
              type="button"
              className={styles.choiceCard}
              data-selected={memoryBackend === "hindsight" ? "true" : undefined}
              onClick={() => setMemoryBackend("hindsight")}
            >
              <div className={styles.choiceHead}>
                <span className={styles.choiceTitle}>
                  <span className={styles.radioRing} aria-hidden="true" />
                  <span>Hindsight 语义记忆服务</span>
                </span>
                <Badge tone="info">进阶可选</Badge>
              </div>
              <p className="muted" style={{ fontSize: "0.88rem" }}>
                如果你已在本地或局域网部署 Hindsight 服务，可开启更强的语义召回与长期反思能力。
              </p>
              <ul className={styles.bulletList}>
                <li>支持跨多小时游玩的深度语义回忆与实体关联</li>
                <li>自动为每个 Session 分配独立 Bank ID，保持严格隔离</li>
                <li>后续随时可在本向导或环境变量中切换，不影响已有配置</li>
              </ul>
            </button>
          </div>

          {memoryBackend === "hindsight" && (
            <div className={styles.advancedBox}>
              <div className="form-grid">
                <label className="field">
                  <span>Hindsight 服务地址</span>
                  <input
                    type="url"
                    value={hindsightUrl}
                    onChange={(event) => setHindsightUrl(event.currentTarget.value)}
                    placeholder="http://127.0.0.1:8888"
                  />
                  <small className="muted">通常由本地 Docker 容器暴露在 8888 端口。</small>
                </label>

                <div className="field">
                  <span>语义召回预算（Budget）</span>
                  <div className="segmented" role="group" aria-label="Hindsight 召回预算">
                    {(["low", "mid", "high"] as const).map((level) => (
                      <button
                        key={level}
                        type="button"
                        aria-pressed={hindsightBudget === level}
                        onClick={() => setHindsightBudget(level)}
                      >
                        {level === "low" ? "低 (快)" : level === "mid" ? "中 (推荐)" : "高 (深)"}
                      </button>
                    ))}
                  </div>
                  <small className="muted">控制单次记忆检索的深度与耗时权衡。</small>
                </div>
              </div>

              <div className="toolbar">
                <button
                  type="button"
                  className="button"
                  disabled={memoryTestAction.busy || !setupBackendAvailable}
                  onClick={() => void handleTestMemory()}
                >
                  <IconZap size={14} />
                  <span>{memoryTestAction.busy ? "正在测试连通性…" : "测试 Hindsight 连通性"}</span>
                </button>
                <button
                  type="button"
                  className="button primary"
                  disabled={memorySaveAction.busy}
                  onClick={() => void handleSaveMemory()}
                >
                  <IconCheck size={14} />
                  <span>{memorySaveAction.busy ? "保存中…" : "保存并应用 Hindsight"}</span>
                </button>
              </div>
            </div>
          )}

          {memoryBackend === "sqlite" && setupStatus?.memory.backend === "hindsight" && (
            <div className="toolbar">
              <button
                type="button"
                className="button primary"
                disabled={memorySaveAction.busy}
                onClick={() => void handleSaveMemory()}
              >
                <IconCheck size={14} />
                <span>切换回本地 SQLite 并应用</span>
              </button>
            </div>
          )}

          <ErrorNote error={memoryTestAction.error} />
          <ErrorNote error={memorySaveAction.error} />
          {memoryTestResult !== null && (
            <p
              className="note"
              role={memoryTestResult.ok ? "status" : "alert"}
              data-tone={memoryTestResult.ok ? "positive" : undefined}
            >
              {memoryTestResult.ok ? (
                <>
                  Hindsight 服务连通正常 · 延迟{" "}
                  <strong className="mono">{memoryTestResult.latencyMs} ms</strong>
                  {memoryTestResult.version !== undefined
                    ? ` · 版本 ${memoryTestResult.version}`
                    : ""}
                  ：{memoryTestResult.message}
                </>
              ) : (
                <>无法连接 Hindsight：{memoryTestResult.message}</>
              )}
            </p>
          )}
          {memorySavedNotice !== null && (
            <p className="note" data-tone="positive" role="status">
              {memorySavedNotice}
            </p>
          )}

          <footer className={styles.stageFoot}>
            <button type="button" className="button" onClick={() => setStep(1)}>
              <IconArrowLeft size={14} />
              <span>上一步</span>
            </button>
            <button type="button" className="button primary" onClick={() => setStep(3)}>
              <span>下一步：创建 Agent 档案</span>
              <IconChevronRight size={15} />
            </button>
          </footer>
        </section>
      )}

      {/* STEP 4: Quick Agent Profile & Launch */}
      {step === 3 && (
        <section className={`panel ${styles.stageCard}`} aria-label="第 4 步：创建 Agent 档案与开玩">
          <header className={styles.stageHead}>
            <div className={styles.stageHeadCopy}>
              <h2>第 4 步 · 创建首个 Agent 档案并开始游玩</h2>
              <p className="muted">
                为你的 Agent 命名并任选一套人设模板（仅设定性格倾向，具体目标与游玩策略完全由 Agent 在游戏中自主决定）。
              </p>
            </div>
            <Badge tone={profiles.length > 0 ? "positive" : "neutral"} dot>
              已有 {profiles.length} 个档案
            </Badge>
          </header>

          {/* Compact Prerequisite Status Row */}
          <div className={styles.checkRow}>
            <Badge tone={stepDone[0] ? "positive" : "warning"} dot>
              {stepDone[0] ? "游戏适配器已启用" : "尚未启用游戏适配器"}
            </Badge>
            <Badge tone={stepDone[1] ? "positive" : "warning"} dot>
              {stepDone[1] ? `模型接口已就绪 (${providers[0]?.providerId})` : "尚未配置模型接口"}
            </Badge>
            <Badge tone="positive" dot>
              记忆：{memoryBackend === "hindsight" ? "Hindsight" : "本地 SQLite"}
            </Badge>
            {(!stepDone[0] || !stepDone[1]) && (
              <button
                type="button"
                className="button sm text"
                onClick={() => setStep(stepDone[0] ? 1 : 0)}
              >
                <IconAlert size={13} />
                <span>返回补全未完成步骤</span>
              </button>
            )}
          </div>

          <div className="stack-sm">
            <span style={{ fontSize: "0.88rem", fontWeight: 600, color: "var(--ink-secondary)" }}>
              1. 选择人设风格模板（可选，下方可自由改写）
            </span>
            <div className={styles.personaGrid}>
              {PERSONA_TEMPLATES.map((template) => (
                <button
                  key={template.id}
                  type="button"
                  className={styles.personaCard}
                  data-selected={selectedPersonaId === template.id ? "true" : undefined}
                  onClick={() => applyPersona(template)}
                >
                  <div className={styles.presetTop}>
                    <span className={styles.presetName}>{template.label}</span>
                    <Badge tone={template.id === "explorer" ? "info" : "neutral"}>
                      {template.badge}
                    </Badge>
                  </div>
                  <span className={styles.presetMeta}>{template.summary}</span>
                </button>
              ))}
            </div>
          </div>

          <form
            className="stack"
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateProfile();
            }}
          >
            <div className="form-grid">
              <label className="field">
                <span>Agent 名称</span>
                <input
                  required
                  value={displayName}
                  onChange={(event) => {
                    const nextName = event.currentTarget.value;
                    setDisplayName(nextName);
                    if (!profileIdTouched) {
                      const slug = deriveProfileId(nextName);
                      if (slug.length > 0) setProfileId(slug);
                    }
                  }}
                  placeholder="输入你喜欢的名字，例如 小明 / Nova / 旅人"
                />
              </label>

              <label className="field">
                <span>档案 ID（英文标识）</span>
                <div className={styles.inlineInputRow}>
                  <input
                    required
                    value={profileId}
                    onChange={(event) => {
                      setProfileIdTouched(true);
                      setProfileId(event.currentTarget.value);
                    }}
                    placeholder="agent-pine-101"
                  />
                  <button
                    type="button"
                    className="button sm"
                    onClick={() => {
                      setProfileIdTouched(true);
                      setProfileId(randomAgentSlug());
                    }}
                  >
                    <IconRefresh size={13} />
                    <span>随机</span>
                  </button>
                </div>
              </label>

              <label className="field">
                <span>关联模型 Provider</span>
                <select
                  value={profileProviderId}
                  onChange={(event) => {
                    const nextProviderId = event.currentTarget.value;
                    setProfileProviderId(nextProviderId);
                    const nextProvider = providers.find((p) => p.providerId === nextProviderId);
                    const matchedPreset =
                      PROVIDER_PRESETS.find((preset) => preset.providerId === nextProviderId) ??
                      (nextProvider === undefined
                        ? undefined
                        : PROVIDER_PRESETS.find((preset) => preset.kind === nextProvider.kind));
                    if (matchedPreset !== undefined) {
                      setProfileModel(matchedPreset.model);
                      setProfileCustomModelMode(false);
                    }
                  }}
                  disabled={providers.length === 0}
                >
                  {providers.length === 0 ? (
                    <option value="">请先在第 2 步添加模型接口</option>
                  ) : (
                    providers.map((item) => (
                      <option key={item.providerId} value={item.providerId}>
                        {item.providerId} ({item.kind})
                      </option>
                    ))
                  )}
                </select>
              </label>

              <label className="field">
                <span>心智模型</span>
                {(() => {
                  const selectedProvider = providers.find((p) => p.providerId === profileProviderId);
                  const matchedPreset =
                    PROVIDER_PRESETS.find((preset) => preset.providerId === profileProviderId) ??
                    (selectedProvider === undefined
                      ? undefined
                      : PROVIDER_PRESETS.find((preset) => preset.kind === selectedProvider.kind));
                  const step4Models = [
                    ...new Set([
                      ...(matchedPreset?.providerId === providerId ? fetchedModels : []),
                      ...(matchedPreset?.models ?? []),
                    ]),
                  ];
                  if (
                    !profileCustomModelMode &&
                    step4Models.length > 0 &&
                    step4Models.includes(profileModel)
                  ) {
                    return (
                      <select
                        value={profileModel}
                        onChange={(event) => {
                          const chosen = event.currentTarget.value;
                          if (chosen === CUSTOM_MODEL_OPTION) {
                            setProfileCustomModelMode(true);
                            setProfileModel("");
                          } else {
                            setProfileModel(chosen);
                          }
                        }}
                      >
                        {step4Models.map((item) => (
                          <option key={item} value={item}>
                            {item}
                          </option>
                        ))}
                        <option value={CUSTOM_MODEL_OPTION}>其他模型（手动输入）…</option>
                      </select>
                    );
                  }
                  return (
                    <div className={styles.inlineInputRow}>
                      <input
                        required
                        value={profileModel}
                        onChange={(event) => setProfileModel(event.currentTarget.value)}
                        placeholder="输入心智模型 ID"
                      />
                      {step4Models.length > 0 && (
                        <button
                          type="button"
                          className="button sm"
                          onClick={() => {
                            setProfileCustomModelMode(false);
                            setProfileModel(step4Models[0]!);
                          }}
                        >
                          返回预设
                        </button>
                      )}
                    </div>
                  );
                })()}
                <small className="muted">快速与深度共用同一模型，通过思考引导提示词控制节奏。</small>
              </label>

              <label className={`field ${styles.fullSpan}`}>
                <span>人格描述（Persona）</span>
                <textarea
                  rows={3}
                  value={personaText}
                  onChange={(event) => setPersonaText(event.currentTarget.value)}
                />
              </label>
            </div>

            <div className="toolbar">
              <button
                type="submit"
                className="button primary"
                disabled={profileAction.busy || providers.length === 0}
              >
                <IconUserCog size={14} />
                <span>{profileAction.busy ? "创建中…" : "创建 Agent 档案"}</span>
              </button>
              {createdProfileId !== null && (
                <Badge tone="positive">
                  <IconCheck size={12} />
                  <span>档案 {createdProfileId} 已创建</span>
                </Badge>
              )}
            </div>
          </form>

          <ErrorNote error={profileAction.error} />

          {/* Ready-to-Play Launch Card */}
          <div className={styles.launchCard}>
            <div className={styles.launchCopy}>
              <div className={styles.pluginTitleRow}>
                <IconPlay size={16} />
                <h3>准备就绪 · 连接你的 Minecraft 世界</h3>
              </div>
              <ol className={styles.launchSteps}>
                <li>
                  打开 <strong>Minecraft Java 1.20.1</strong> 并进入任意单人存档（或本地服务器）。
                </li>
                <li>
                  在游戏中按 <kbd>Esc</kbd> → 点击 <strong>「对局域网开放」</strong>，记下聊天栏提示的本地端口号（例如 <code>51234</code>）。
                </li>
                <li>
                  点击右侧 <strong>「前往新建 Session」</strong>，选择刚刚启用的适配器与档案、填入端口即可开始游玩！
                </li>
              </ol>
            </div>
            <div className={styles.launchActions}>
              <a className="button primary" href="#/sessions/new">
                <IconPlay size={14} />
                <span>前往新建 Session 开玩</span>
                <IconArrowUpRight size={14} />
              </a>
              <a className="button" href="#/overview" onClick={() => onExitSetup?.()}>
                <span>进入控制台总览</span>
              </a>
            </div>
          </div>

          <footer className={styles.stageFoot}>
            <button type="button" className="button" onClick={() => setStep(2)}>
              <IconArrowLeft size={14} />
              <span>上一步</span>
            </button>
            <span className="muted" style={{ fontSize: "0.86rem" }}>
              离开安装向导后，后续适配器、模型与档案可在控制台对应页面随时调整。
            </span>
          </footer>
        </section>
      )}
    </div>
  );
}
