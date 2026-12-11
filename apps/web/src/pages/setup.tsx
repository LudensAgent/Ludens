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

function getProviderPresets(): readonly ProviderPreset[] {
  return [
    {
      id: "deepseek",
      name: "DeepSeek",
      tag: tr("推荐", "Recommended"),
      tagTone: "positive",
      description: tr(
        "默认使用 deepseek-flash（统一模型 + 思考提示词控节奏），响应快、缓存命中率高。",
        "Uses deepseek-flash by default (unified model with thinking guidance for pacing) — fast responses and high cache hit rate."
      ),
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
      description: tr(
        "标准 OpenAI 接口，预置 GPT-6.2（Sol / Astra）、GPT-6.1 Terra 与 GPT-6 Luna，并支持实时拉取。",
        "Standard OpenAI API with presets for GPT-6.2 (Sol / Astra), GPT-6.1 Terra, and GPT-6 Luna, plus live model discovery."
      ),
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
      tag: tr("多模型", "Multi-Model"),
      tagTone: "info",
      description: tr(
        "一个 Key 自由切换 DeepSeek V4.1、GPT-6.2、Claude 5.5、Gemini 4 等最新模型。",
        "Switch freely across DeepSeek V4.1, GPT-6.2, Claude 5.5, Gemini 4, and more with a single API key."
      ),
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
      name: tr("硅基流动 / 国内中转", "SiliconFlow / CN Relay"),
      description: tr(
        "国内直连 OpenAI 兼容聚合服务，预置 DeepSeek V4 / V3.2 与 Qwen3.8。",
        "Direct China-accessible OpenAI-compatible aggregator with DeepSeek V4 / V3.2 and Qwen3.8 presets."
      ),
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
      name: tr("Ollama 本地模型", "Ollama Local"),
      tag: tr("离线免费", "Offline Free"),
      tagTone: "neutral",
      description: tr(
        "连接本机运行的 Ollama（免 API Key），预置 Qwen3.5 / Gemma 4 / DeepSeek-R1。",
        "Connect to local Ollama (no API key required) with Qwen3.5, Gemma 4, and DeepSeek-R1 presets."
      ),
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
      apiKeyPlaceholder: tr(
        "本地 Ollama 通常可留空（或填 ollama）",
        "Usually optional for local Ollama (or enter ollama)"
      ),
    },
    {
      id: "custom",
      name: tr("自定义兼容接口", "Custom OpenAI-Compatible"),
      description: tr(
        "任意 OpenAI 兼容端点（vLLM、LM Studio、自建代理等），支持拉取 /models 或手动填写。",
        "Any OpenAI-compatible endpoint (vLLM, LM Studio, self-hosted proxy, etc.) with /models discovery or manual input."
      ),
      providerId: "custom-llm",
      kind: "openai-compatible",
      baseUrl: "https://your-endpoint.example/v1",
      model: "",
      models: [],
      apiKeyPlaceholder: tr(
        "输入 API Key（无鉴权可留空）",
        "Enter API key (leave empty if unauthenticated)"
      ),
    },
  ];
}

interface PersonaTemplate {
  readonly id: string;
  readonly label: string;
  readonly badge: string;
  readonly summary: string;
  readonly persona: string;
}

function getPersonaTemplates(): readonly PersonaTemplate[] {
  return [
    {
      id: "explorer",
      label: tr("探索发现型", "Explorer"),
      badge: tr("推荐", "Recommended"),
      summary: tr(
        "好奇务实，偏好主动探索未知区域、记录地标与资源线索，行动前先核实环境状态与风险。",
        "Curious and pragmatic; prefers exploring uncharted areas, recording landmarks and resource leads, and verifying risks before acting."
      ),
      persona: tr(
        "你是一位好奇心强且务实的自主探索者。你喜欢探索未知区域、记录重要地标与资源位置，在做出决定前总是优先基于直接观察到的事实与当前资源余量权衡利弊。",
        "You are a curious, pragmatic autonomous explorer. You enjoy charting unknown areas and noting key landmarks and resources, always weighing decisions against direct observations and current supplies."
      ),
    },
    {
      id: "architect",
      label: tr("规划建造型", "Architect"),
      badge: tr("结构导向", "Structured"),
      summary: tr(
        "注重空间秩序与整体布局，偏好先勘察地形、清点材料并制定蓝图后再稳步推进工程。",
        "Focused on spatial order and layout; prefers surveying terrain, taking inventory, and planning blueprints before building steadily."
      ),
      persona: tr(
        "你是一位注重结构秩序与美感的规划建造者。你习惯先观察地形、清点材料并建立清晰的长期工程规划，遇到阻碍时会复盘空间事实并自主调整方案。",
        "You are a thoughtful builder who values structure and aesthetics. You survey terrain, count materials, and plan long-term projects clearly, reviewing spatial facts and adapting when blocked."
      ),
    },
    {
      id: "survivor",
      label: tr("稳健生存型", "Survivor"),
      badge: tr("谨慎克制", "Cautious"),
      summary: tr(
        "重视物资余量与安全边界，面对未知风险保持冷静克制，掌握充分证据后再行动。",
        "Prioritizes supply reserves and safety margins; stays calm around unknown risks and acts only with solid evidence."
      ),
      persona: tr(
        "你是一位冷静克制的稳健生存者。你高度关注环境危险、时间节点与基础物资余量，不盲目冒险，总是在掌握充分证据后再自主选择稳妥的下一步。",
        "You are a calm, disciplined survivor. You closely track environmental hazards, timing, and essential supplies, avoiding reckless risks and choosing measured next steps based on solid evidence."
      ),
    },
  ];
}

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
      return { label: tr("已启用", "Enabled"), tone: "positive" };
    case "installed":
      return { label: tr("已安装", "Installed"), tone: "info" };
    case "installing":
      return { label: tr("安装中…", "Installing…"), tone: "info", live: true };
    case "failed":
      return { label: tr("安装失败", "Install Failed"), tone: "critical" };
    case "not_installed":
    default:
      return { label: tr("未安装", "Not Installed"), tone: "neutral" };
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
      subtitle: tr("官方 3D 沙盒适配器", "Official 3D Sandbox Adapter"),
      description: tr(
        "完整接入 Minecraft Java 1.20.1（支持单人局域网与本地服务器），包含三维体素记忆地图、空间蓝图与原生动作。",
        "Full integration for Minecraft Java 1.20.1 (single-player LAN and local servers), including 3D voxel memory atlas, spatial blueprints, and native actions."
      ),
      recommended: true,
      status: "not_installed",
    },
    {
      id: "gridworld",
      packageId: "ludens.gridworld",
      title: tr("Gridworld 演示沙盒", "Gridworld Demo Sandbox"),
      subtitle: tr("内置轻量环境 · 零下载", "Built-in Lightweight Env · Zero Download"),
      description: tr(
        "无需启动游戏客户端即可验证模型连通性、自主目标规划、工具执行与 Session 视图全链路。",
        "Verify model connectivity, autonomous goal planning, tool execution, and the Session view end-to-end without launching a game client."
      ),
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
  const locale = useLocale();
  const { api, auth } = useConsole();
  const toast = useToast();
  const token = auth.getToken();

  const providerPresets = useMemo(() => getProviderPresets(), [locale]);
  const personaTemplates = useMemo(() => getPersonaTemplates(), [locale]);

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
    () => providerPresets.find((item) => item.id === selectedPresetId) ?? providerPresets[0]!,
    [providerPresets, selectedPresetId]
  );
  const [providerId, setProviderId] = useState(() => providerPresets[0]!.providerId);
  const [providerKind, setProviderKind] = useState<"openai-compatible" | "deepseek">(
    () => providerPresets[0]!.kind
  );
  const [baseUrl, setBaseUrl] = useState(() => providerPresets[0]!.baseUrl);
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [modelInput, setModelInput] = useState(() => providerPresets[0]!.model);
  const [fetchedModels, setFetchedModels] = useState<readonly string[]>([]);
  const [customModelMode, setCustomModelMode] = useState(false);
  const [checkResult, setCheckResult] = useState<ProviderCheckResultWire | null>(null);
  const [providerNotice, setProviderNotice] = useState<string | null>(null);
  const [providerDirty, setProviderDirty] = useState(false);
  const [providerSavedInStep, setProviderSavedInStep] = useState(false);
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
  const [selectedPersonaId, setSelectedPersonaId] = useState<string>(() => personaTemplates[0]!.id);
  const [displayName, setDisplayName] = useState("");
  const [profileId, setProfileId] = useState(() => randomAgentSlug());
  const [profileIdTouched, setProfileIdTouched] = useState(false);
  const [personaText, setPersonaText] = useState(() => personaTemplates[0]!.persona);
  const [profileProviderId, setProfileProviderId] = useState("");
  const [profileModel, setProfileModel] = useState(() => providerPresets[0]!.model);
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
            toast.push(tr("游戏适配器已安装并启用", "Game adapter installed and enabled"), "positive");
            reloadAll();
          } else if (updated.status === "failed") {
            toast.push(updated.error ?? tr("适配器安装失败", "Adapter installation failed"), "critical");
            reloadAll();
          } else {
            schedule(450);
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          consecutiveErrors += 1;
          if (consecutiveErrors >= MAX_POLL_ERRORS) {
            const message = describeApiError(err);
            const pollErr = tr(`轮询安装状态失败：${message}`, `Failed to poll install status: ${message}`);
            setActiveOp((current) =>
              current === null || current.operationId !== opId
                ? current
                : { ...current, status: "failed", error: pollErr }
            );
            toast.push(pollErr, "critical");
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
  }, [setupStatus?.plugins, catalogAdapters, activeOp, locale]);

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
    setProviderDirty(true);
  };

  const handleFetchModels = async () => {
    setProviderNotice(null);
    const trimmedUrl = baseUrl.trim();
    if (trimmedUrl.length === 0) {
      setProviderNotice(tr("请先填写 Base URL 再拉取模型列表。", "Please enter a Base URL before fetching models."));
      return;
    }
    if (!setupBackendAvailable) {
      setProviderNotice(
        tr(
          "当前控制面未开启向导接口，请直接手动输入模型 ID。",
          "The Setup Wizard API is unavailable on this Control Plane. Please enter the model ID manually."
        )
      );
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
      setProviderNotice(
        result.message ??
          tr(
            "接口未返回可用模型列表，你可以直接手动输入模型 ID。",
            "No models were returned by the endpoint. You can enter the model ID manually."
          )
      );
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
    toast.push(
      tr(
        `已从接口拉取 ${result.models.length} 个可用模型`,
        `Fetched ${result.models.length} available models`
      ),
      "positive"
    );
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
      toast.push(
        tr(
          "当前控制面未开启安装向导接口，请使用 npm run setup 启动。",
          "The Setup Wizard API is unavailable. Start with `npm run setup`."
        ),
        "warning"
      );
      return;
    }
    if (source === "local" && localAdapterPath.trim().length === 0) {
      toast.push(tr("请先填写本地适配器目录路径。", "Please enter the local adapter directory path."), "warning");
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
        toast.push(tr(`${plugin.title} 已启用`, `${plugin.title} enabled`), "positive");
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
      setProviderNotice(tr("请填写 Provider ID 与 Base URL。", "Please enter both Provider ID and Base URL."));
      return;
    }
    if (!activePreset.apiKeyOptional && apiKey.trim().length === 0) {
      const exists = providers.some((item) => item.providerId === trimmedId);
      if (!exists) {
        setProviderNotice(
          tr("请输入 API Key 后再保存并测试。", "Please enter an API key before saving and verifying.")
        );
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
    setProviderDirty(false);
    setProviderSavedInStep(true);
    setProfileProviderId(saved.providerId);
    setProfileModel(trimmedModel || activePreset.model);
    providersRes.reload();
    toast.push(
      tr(`模型接口 ${saved.providerId} 已保存`, `Model Provider ${saved.providerId} saved`),
      "positive"
    );

    if (trimmedModel.length > 0) {
      const checked = await checkAction.run(() =>
        api.checkProvider(saved.providerId, trimmedModel)
      );
      if (checked !== undefined) {
        setCheckResult(checked);
        if (checked.ok) {
          toast.push(
            tr(
              `模型连通性测试通过（${checked.latencyMs} ms）`,
              `Connection verified (${checked.latencyMs} ms)`
            ),
            "positive"
          );
        }
      }
    }
  };

  const handleTestMemory = async () => {
    setMemoryTestResult(null);
    setMemorySavedNotice(null);
    const trimmed = hindsightUrl.trim();
    if (trimmed.length === 0) {
      setMemorySavedNotice(tr("请填写 Hindsight 服务地址。", "Please enter the Hindsight service URL."));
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
      setMemorySavedNotice(
        tr(
          "已确认使用本地 SQLite（每 Session 独立隔离）。",
          "Confirmed local SQLite (isolated per Session)."
        )
      );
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
          ? tr(
              "已切换为本地 SQLite 记忆引擎（默认按 Session 独立隔离）。",
              "Switched to local SQLite memory engine (isolated per Session by default)."
            )
          : tr(
              `已启用 Hindsight 语义记忆（${updated.hindsightUrl ?? hindsightUrl} · budget=${updated.hindsightBudget ?? hindsightBudget}）。`,
              `Enabled Hindsight semantic memory (${updated.hindsightUrl ?? hindsightUrl} · budget=${updated.hindsightBudget ?? hindsightBudget}).`
            );
      setMemorySavedNotice(msg);
      toast.push(tr("记忆引擎配置已更新", "Memory engine configuration updated"), "positive");
    }
  };

  const handleCreateProfile = async () => {
    if (profileProviderId.trim().length === 0) {
      toast.push(
        tr("请先在第 2 步配置一个模型 Provider。", "Please configure a Model Provider in Step 2 first."),
        "warning"
      );
      return;
    }
    const trimmedProfileId = profileId.trim();
    const trimmedName = displayName.trim();
    const trimmedModel = profileModel.trim();
    if (trimmedProfileId.length === 0 || trimmedName.length === 0 || trimmedModel.length === 0) {
      toast.push(
        tr("请完整填写 Agent 名称、档案 ID 和模型 ID。", "Please fill in Agent Name, Profile ID, and Model ID."),
        "warning"
      );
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
          maxOutputTokens: 2_048,
        },
        deliberateTemplate: {
          reasoning: unifiedReasoning ?? { enabled: true },
          thinkingGuidance: DEFAULT_DELIBERATE_THINKING_GUIDANCE,
          maxModelCalls: 6,
          maxToolCalls: 24,
          maxDurationMs: 120_000,
          maxOutputTokens: 4_000,
        },
      },
      memoryScope: "per_session",
    };

    const created = await profileAction.run(() => api.createProfile(draft));
    if (created !== undefined) {
      setCreatedProfileId(created.profileId);
      profilesRes.reload();
      toast.push(
        tr(`Agent 档案「${created.displayName}」已创建`, `Agent Profile "${created.displayName}" created`),
        "positive"
      );
    }
  };

  const handleResetMock = async () => {
    const next = await resetAction.run(() => resetSetupMock(token));
    if (next !== undefined) {
      setSetupStatus(next);
      setActiveOp(null);
      setCheckResult(null);
      setProviderDirty(false);
      setProviderSavedInStep(false);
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
      toast.push(
        tr("已重置演示环境状态，可重新体验全流程", "Demo state reset; you can replay the full setup flow"),
        "info"
      );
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
      title: tr("游戏适配器", "Game Adapter"),
      subtitle:
        enabledAdapterCount > 0
          ? tr(`已启用 ${enabledAdapterCount} 个适配器`, `${enabledAdapterCount} adapter(s) enabled`)
          : tr("安装 Minecraft 或沙盒", "Install Minecraft or Sandbox"),
      done: stepDone[0],
    },
    {
      id: 1,
      title: tr("模型接口", "Model Provider"),
      subtitle:
        providers.length > 0
          ? tr(`已配置 ${providers[0]!.providerId}`, `Configured ${providers[0]!.providerId}`)
          : "DeepSeek / OpenAI / Ollama",
      done: stepDone[1],
    },
    {
      id: 2,
      title: tr("记忆引擎", "Memory Engine"),
      subtitle:
        memoryBackend === "hindsight"
          ? tr("Hindsight 语义增强", "Hindsight Semantic Memory")
          : tr("本地 SQLite（开箱即用）", "Local SQLite (Ready Out of the Box)"),
      done: stepDone[2],
    },
    {
      id: 3,
      title: tr("Agent 档案与开玩", "Agent Profile & Play"),
      subtitle:
        profiles.length > 0
          ? tr(`已有 ${profiles.length} 个档案`, `${profiles.length} profile(s) ready`)
          : tr("创建首个自主 Agent", "Create your first autonomous Agent"),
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
          "按步骤安装游戏适配器、接入大模型并创建首个自主 Agent 档案。所有 Session 记忆、Voxel Atlas 与派生技能默认按会话独立隔离。",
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
      <aside
        className={styles.securityBanner}
        aria-label={tr("部署安全警告", "Deployment security warning")}
      >
        <span className={styles.securityBannerIcon} aria-hidden="true">
          <IconAlert size={18} />
        </span>
        <div className={styles.securityBannerCopy}>
          <strong className={styles.securityBannerTitle}>
            {tr(
              "安全警告：仅限本机使用，严禁公网部署",
              "Security Warning: Local Use Only — Do Not Deploy Publicly"
            )}
          </strong>
          <p className={styles.securityBannerText}>
            {tr(
              "当前版本未内置身份鉴权组件，任何可访问此页面的客户端均可直接修改配置、安装插件并操作 Agent。请务必仅在本机回环地址（127.0.0.1）运行，切勿直接部署或端口映射到公网。",
              "This version does not include a built-in authentication component. Anyone who can reach this interface can modify settings, install plugins, and control Agents. Keep it bound to localhost (127.0.0.1) and never deploy or expose it directly to the public internet."
            )}
          </p>
        </div>
      </aside>
      {!setupLoading && !setupBackendAvailable && (
        <p className="note" data-tone="warning">
          {tr("当前控制面未挂载 ", "This Control Plane does not mount the ")}
          <code>/api/v1/setup/*</code>
          {tr(" 一键插件安装路由（可能以普通 ", " plugin install routes (it may be running in standard ")}
          <code>ludens serve</code>
          {tr(" 模式启动）。你仍可在第 2、4 步配置模型与档案，或通过 ", " mode). You can still configure providers and profiles in Steps 2 & 4, or run ")}
          <code>npm run setup</code>
          {tr(" 启动完整向导模式。", " for the full Setup Wizard.")}
        </p>
      )}

      {/* Environment & Readiness Bar */}
      <section className={`panel ${styles.envStrip}`} aria-label={tr("本机运行环境与配置进度", "Local Environment & Setup Progress")}>
        <div className={styles.envRow}>
          <div className={styles.envChips}>
            <span className={styles.envChip}>
              <IconTerminal size={13} />
              <span className="mono">{setupStatus?.environment.nodeVersion ?? tr("Node.js 本地运行", "Node.js Local")}</span>
            </span>
            <span className={styles.envChip}>
              <IconGlobe size={13} />
              <span>{tr("仅监听本机 127.0.0.1（免 Token）", "Localhost 127.0.0.1 only (no token)")}</span>
            </span>
            <span className={styles.envChip}>
              <IconBrain size={13} />
              <span>
                {tr("记忆引擎：", "Memory Engine: ")}
                {memoryBackend === "hindsight"
                  ? tr("Hindsight（按 Session 隔离）", "Hindsight (per-Session isolated)")
                  : tr("SQLite（按 Session 隔离）", "SQLite (per-Session isolated)")}
              </span>
            </span>
            {setupStatus?.environment.dataDir !== undefined && (
              <span className={styles.envChip} title={setupStatus.environment.dataDir}>
                <span>{tr("数据目录", "Data Dir")}</span>
                <code className="mono">{setupStatus.environment.dataDir}</code>
              </span>
            )}
          </div>
          <div className={styles.readinessMeta}>
            <span>{tr(`就绪进度 ${completedCount} / 4`, `Readiness ${completedCount} / 4`)}</span>
            <Badge tone={completedCount === 4 ? "positive" : "info"}>
              {completedCount === 4 ? tr("全部就绪", "All Ready") : `${readinessPercent}%`}
            </Badge>
          </div>
        </div>
        <div className={styles.progressTrack} role="progressbar" aria-valuenow={readinessPercent} aria-valuemin={0} aria-valuemax={100}>
          <div className={styles.progressFill} style={{ width: `${readinessPercent}%` }} />
        </div>
      </section>

      {/* 4-Step Interactive Stepper */}
      <nav className={styles.stepper} aria-label={tr("安装向导步骤", "Setup Wizard Steps")}>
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
        <section className={`panel ${styles.stageCard}`} aria-label={tr("第 1 步：安装游戏适配器", "Step 1: Install Game Adapter")}>
          <header className={styles.stageHead}>
            <div className={styles.stageHeadCopy}>
              <h2>{tr("第 1 步 · 安装并启用游戏适配器", "Step 1 · Install & Enable Game Adapter")}</h2>
              <p className="muted">
                {tr(
                  "选择你想让 Ludens 接入的游戏环境。Minecraft 适配器会自动拉取对应版本的空间体素记忆库与游戏知识资产。",
                  "Choose the game environment for Ludens. The Minecraft adapter automatically fetches its matching 3D voxel memory library and game knowledge assets."
                )}
              </p>
            </div>
            <Badge tone={enabledAdapterCount > 0 ? "positive" : "neutral"} dot>
              {tr(`已启用 ${enabledAdapterCount} / ${plugins.length}`, `${enabledAdapterCount} / ${plugins.length} enabled`)}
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
                          {plugin.recommended && <Badge tone="info">{tr("推荐", "Recommended")}</Badge>}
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
                      {plugin.builtIn && <code>{tr("内置零依赖", "Built-in · Zero Deps")}</code>}
                    </div>
                  )}

                  {plugin.builtIn && plugin.status !== "enabled" && (
                    <div className={styles.sourceBox}>
                      <div className={styles.sourceHead}>
                        <span className={styles.sourceLabel}>{tr("内置运行特性", "Built-in Runtime")}</span>
                        <Badge tone="neutral">{tr("无需下载", "No Download")}</Badge>
                      </div>
                      <p className="muted" style={{ fontSize: "0.84rem" }}>
                        {tr(
                          "随控制面直接附带，适合在未启动游戏客户端时快速测试模型响应、目标规划与 Session 视图。",
                          "Bundled with the Control Plane — ideal for testing model responses, goal planning, and the Session view without launching a game client."
                        )}
                      </p>
                    </div>
                  )}

                  {isMinecraft && plugin.status !== "enabled" && (
                    <div className={styles.sourceBox}>
                      <div className={styles.sourceHead}>
                        <span className={styles.sourceLabel}>{tr("安装来源", "Install Source")}</span>
                        <div className="segmented" role="group" aria-label={tr("适配器安装来源", "Adapter Install Source")}>
                          <button
                            type="button"
                            aria-pressed={installSource === "npm"}
                            onClick={() => setInstallSource("npm")}
                            disabled={isInstallingThis}
                          >
                            {tr("npm 在线安装", "Install from npm")}
                          </button>
                          <button
                            type="button"
                            aria-pressed={installSource === "local"}
                            onClick={() => setInstallSource("local")}
                            disabled={isInstallingThis}
                          >
                            {tr("本地目录（开发）", "Local Directory (Dev)")}
                          </button>
                        </div>
                      </div>
                      {installSource === "local" ? (
                        <label className="field">
                          <span>{tr("本地适配器目录路径", "Local Adapter Directory Path")}</span>
                          <input
                            type="text"
                            placeholder={tr("例如 E:\\LudensAgent\\curio-minecraft-adapter", "e.g. E:\\LudensAgent\\curio-minecraft-adapter")}
                            value={localAdapterPath}
                            disabled={isInstallingThis}
                            onChange={(event) => setLocalAdapterPath(event.currentTarget.value)}
                          />
                          <small className="muted">
                            {tr(
                              "适用于尚未发布 npm 包前的本地联调或自行修改适配器源码。",
                              "For local development before npm publishing or when modifying adapter source code."
                            )}
                          </small>
                        </label>
                      ) : (
                        <p className="muted" style={{ fontSize: "0.84rem" }}>
                          {tr("将自动安装至 ", "Installs automatically to ")}
                          <code>{setupStatus?.environment.pluginsDir ?? "~/.ludens/plugins"}</code>
                          {tr("，并校验包清单与 SHA-256 哈希。", " with manifest and SHA-256 hash verification.")}
                        </p>
                      )}
                    </div>
                  )}

                  <div className={`toolbar ${styles.pluginFooter}`}>
                    {plugin.status === "enabled" ? (
                      <>
                        <Badge tone="positive">
                          <IconCheck size={12} />
                          <span>{tr("已就绪，可用于新建 Session", "Ready for new Sessions")}</span>
                        </Badge>
                        <a className="button sm text" href={`#/adapters/${encodeURIComponent(plugin.packageId)}`}>
                          <span>{tr("查看包详情", "Package Details")}</span>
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
                            <span>{tr("正在安装并启用…", "Installing & Enabling…")}</span>
                          </>
                        ) : (
                          <>
                            <IconPuzzle size={14} />
                            <span>
                              {plugin.builtIn
                                ? tr("一键启用演示沙盒", "Enable Demo Sandbox")
                                : tr("一键安装并启用", "Install & Enable")}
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
                            ? tr("正在执行安装流水线…", "Running install pipeline…")
                            : activeOp.status === "completed"
                              ? tr("安装与重载完成", "Install & reload complete")
                              : tr("安装中断", "Install interrupted")}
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
                            <span>
                              {showLogs
                                ? tr("收起安装日志", "Hide Install Logs")
                                : tr(`查看安装日志 (${activeOp.logs.length} 行)`, `View Install Logs (${activeOp.logs.length} lines)`)}
                            </span>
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
              {tr(
                "提示：安装适配器不会自动赋予 Agent 游戏内高危权限，具体权限仍由每个 Session 单独授予。",
                "Note: Installing an adapter does not automatically grant high-risk in-game permissions; grants are configured per Session."
              )}
            </span>
            <button
              type="button"
              className="button primary"
              onClick={() => setStep(1)}
            >
              <span>{tr("下一步：配置模型接口", "Next: Configure Model Provider")}</span>
              <IconChevronRight size={15} />
            </button>
          </footer>
        </section>
      )}

      {/* STEP 2: LLM Provider */}
      {step === 1 && (
        <section className={`panel ${styles.stageCard}`} aria-label={tr("第 2 步：配置模型接口", "Step 2: Configure Model Provider")}>
          <header className={styles.stageHead}>
            <div className={styles.stageHeadCopy}>
              <h2>{tr("第 2 步 · 配置大模型 Provider", "Step 2 · Configure Model Provider")}</h2>
              <p className="muted">
                {tr(
                  "选择常用预设自动填充地址与可用模型，填入 API Key 并一键验证连通性。",
                  "Pick a preset to auto-fill the endpoint and models, enter your API key, and verify connectivity in one click."
                )}
                <strong>{tr("密钥仅保存在本机数据目录。", "Keys are stored locally in your data directory only.")}</strong>
              </p>
            </div>
            <Badge tone={providers.length > 0 ? "positive" : "neutral"} dot>
              {tr(`已配置 ${providers.length} 个 Provider`, `${providers.length} provider(s) configured`)}
            </Badge>
          </header>

          {providers.length > 0 && (
            <div className={styles.savedList}>
              <span className="muted" style={{ fontSize: "0.88rem", fontWeight: 560 }}>
                {tr("已有模型接口：", "Configured Model Providers:")}
              </span>
              {providers.map((item) => (
                <Badge key={item.providerId} tone="positive" dot>
                  <span className="mono">{item.providerId}</span>
                  <span>({item.kind})</span>
                </Badge>
              ))}
              <a className="button sm text" href="#/models" style={{ marginInlineStart: "auto" }}>
                <span>{tr("前往模型高级管理", "Advanced Model Settings")}</span>
                <IconArrowUpRight size={13} />
              </a>
            </div>
          )}

          <div className="stack-sm">
            <span style={{ fontSize: "0.88rem", fontWeight: 600, color: "var(--ink-secondary)" }}>
              {tr("1. 选择服务商预设", "1. Choose a Provider Preset")}
            </span>
            <div className={styles.presetGrid}>
              {providerPresets.map((preset) => {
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
                      {preset.model.length > 0
                        ? tr(`默认 ${preset.model}`, `Default ${preset.model}`)
                        : tr("支持拉取 /models", "Supports /models discovery")}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <form
            id="setup-provider-form"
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
                  onChange={(event) => {
                    setProviderId(event.currentTarget.value);
                    setProviderDirty(true);
                  }}
                  placeholder="deepseek"
                />
              </label>

              <label className="field">
                <span>{tr("接口协议类型", "API Protocol")}</span>
                <select
                  value={providerKind}
                  onChange={(event) => {
                    setProviderKind(
                      event.currentTarget.value === "deepseek" ? "deepseek" : "openai-compatible"
                    );
                    setProviderDirty(true);
                  }}
                >
                  <option value="deepseek">{tr("DeepSeek 原生协议", "DeepSeek Native")}</option>
                  <option value="openai-compatible">{tr("OpenAI 兼容协议", "OpenAI-Compatible")}</option>
                </select>
              </label>

              <label className="field">
                <span>Base URL</span>
                <input
                  required
                  type="url"
                  value={baseUrl}
                  onChange={(event) => {
                    setBaseUrl(event.currentTarget.value);
                    setProviderDirty(true);
                  }}
                  placeholder="https://api.deepseek.com"
                />
              </label>

              <label className="field">
                <span>
                  API Key{activePreset.apiKeyOptional ? tr("（本地模型可留空）", " (optional for local models)") : ""}
                </span>
                <div className={styles.secretWrap}>
                  <input
                    type={showApiKey ? "text" : "password"}
                    autoComplete="new-password"
                    value={apiKey}
                    onChange={(event) => {
                      setApiKey(event.currentTarget.value);
                      setProviderDirty(true);
                    }}
                    placeholder={activePreset.apiKeyPlaceholder}
                  />
                  <button
                    type="button"
                    className={styles.secretToggle}
                    aria-label={showApiKey ? tr("隐藏 API Key", "Hide API Key") : tr("显示 API Key", "Show API Key")}
                    onClick={() => setShowApiKey((visible) => !visible)}
                  >
                    {showApiKey ? <IconEyeOff size={15} /> : <IconEye size={15} />}
                  </button>
                </div>
                <small className="muted">
                  <strong>{tr("密钥仅保存在本机数据目录。", "Keys are stored locally in your data directory only.")}</strong>
                  {tr("保存后不回显明文。", " Plaintext is never shown again after saving.")}
                </small>
              </label>

              {availableModels.length > 0 ? (
                <>
                  <label className={`field ${customModelMode ? "" : styles.fullSpan}`}>
                    <span>
                      {tr(
                        "心智模型（用于连通性测试；快速与深度通过提示词控制节奏）",
                        "Mind Model (used for connection check; Fast Mind & Deliberate Mind pacing is controlled via prompts)"
                      )}
                    </span>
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
                        <option value={CUSTOM_MODEL_OPTION}>{tr("其他模型（手动输入）…", "Other model (manual input)…")}</option>
                      </select>
                      <button
                        type="button"
                        className="button sm"
                        disabled={fetchModelsAction.busy || !setupBackendAvailable}
                        onClick={() => void handleFetchModels()}
                      >
                        <IconRefresh size={13} />
                        <span>{fetchModelsAction.busy ? tr("拉取中…", "Fetching…") : tr("拉取模型列表", "Fetch Models")}</span>
                      </button>
                    </div>
                  </label>
                  {(customModelMode || !availableModels.includes(modelInput)) && (
                    <label className="field">
                      <span>{tr("自定义模型 ID", "Custom Model ID")}</span>
                      <input
                        required
                        value={modelInput}
                        onChange={(event) => {
                          setModelInput(event.currentTarget.value);
                          setProfileModel(event.currentTarget.value);
                        }}
                        placeholder={tr("输入模型 ID", "Enter model ID")}
                      />
                    </label>
                  )}
                </>
              ) : (
                <label className={`field ${styles.fullSpan}`}>
                  <span>
                    {tr(
                      "心智模型 ID（可点击右侧从接口实时拉取，或直接手动输入）",
                      "Mind Model ID (fetch live from endpoint or enter manually)"
                    )}
                  </span>
                  <div className={styles.inlineInputRow}>
                    <input
                      required
                      value={modelInput}
                      onChange={(event) => {
                        setModelInput(event.currentTarget.value);
                        setProfileModel(event.currentTarget.value);
                      }}
                      placeholder={tr("填写模型 ID，或点右侧「拉取模型列表」", "Enter model ID, or click Fetch Models")}
                    />
                    <button
                      type="button"
                      className="button sm"
                      disabled={fetchModelsAction.busy || !setupBackendAvailable}
                      onClick={() => void handleFetchModels()}
                    >
                      <IconRefresh size={13} />
                      <span>{fetchModelsAction.busy ? tr("拉取中…", "Fetching…") : tr("拉取模型列表", "Fetch Models")}</span>
                    </button>
                  </div>
                </label>
              )}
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
                {tr("连接测试通过 · 延迟 ", "Connection verified · Latency ")}
                <strong className="mono">{checkResult.latencyMs} ms</strong>
                {tr(" · 模型 ", " · Model ")}
                <code>{modelInput}</code>
                {tr(" 响应正常（finishReason: ", " responded normally (finishReason: ")}
                <code>{checkResult.finishReason}</code>
                {tr("）", ")")}
              </p>
            ) : (
              <p className="note" role="alert">
                {tr("连接测试失败（", "Connection check failed (")}
                <code>{checkResult.code}</code>
                {tr("）：", "): ")}
                {checkResult.message}
              </p>
            ))}

          <footer className={styles.stageFoot}>
            <button type="button" className="button" onClick={() => setStep(0)}>
              <IconArrowLeft size={14} />
              <span>{tr("上一步", "Back")}</span>
            </button>
            <div className="toolbar">
              {(providers.length > 0 || providerSavedInStep) && !providerDirty ? (
                <>
                  <button
                    type="submit"
                    form="setup-provider-form"
                    className="button"
                    disabled={providerAction.busy || checkAction.busy}
                  >
                    <IconZap size={14} />
                    <span>
                      {checkAction.busy
                        ? tr("正在测试连接…", "Verifying…")
                        : tr("重新测试连接", "Re-verify")}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="button primary"
                    disabled={providerAction.busy || checkAction.busy}
                    onClick={() => setStep(2)}
                  >
                    <span>{tr("下一步：记忆引擎", "Next: Memory Engine")}</span>
                    <IconChevronRight size={15} />
                  </button>
                </>
              ) : (
                <>
                  {providers.length > 0 && (
                    <button
                      type="button"
                      className="button"
                      disabled={providerAction.busy || checkAction.busy}
                      onClick={() => setStep(2)}
                    >
                      <span>{tr("不修改，下一步", "Skip & Next")}</span>
                      <IconChevronRight size={15} />
                    </button>
                  )}
                  <button
                    type="submit"
                    form="setup-provider-form"
                    className="button primary"
                    disabled={providerAction.busy || checkAction.busy}
                  >
                    <IconZap size={14} />
                    <span>
                      {providerAction.busy
                        ? tr("正在保存…", "Saving…")
                        : checkAction.busy
                          ? tr("正在测试连接…", "Verifying Connection…")
                          : tr("保存并测试连接", "Save & Verify Connection")}
                    </span>
                  </button>
                </>
              )}
            </div>
          </footer>
        </section>
      )}

      {/* STEP 3: Memory Engine */}
      {step === 2 && (
        <section className={`panel ${styles.stageCard}`} aria-label={tr("第 3 步：选择记忆引擎", "Step 3: Choose Memory Engine")}>
          <header className={styles.stageHead}>
            <div className={styles.stageHeadCopy}>
              <h2>{tr("第 3 步 · 选择记忆引擎", "Step 3 · Choose Memory Engine")}</h2>
              <p className="muted">
                {tr(
                  "普通玩家推荐直接保持默认本地 SQLite，无需安装 Docker 或外部数据库即可开箱畅玩。",
                  "For most users, keep the default local SQLite — no Docker or external database required."
                )}
              </p>
            </div>
            <Badge tone="positive" dot>
              {tr("当前：", "Current: ")}
              {memoryBackend === "hindsight"
                ? tr("Hindsight 语义记忆", "Hindsight Semantic Memory")
                : tr("本地 SQLite", "Local SQLite")}
            </Badge>
          </header>

          <p className="note">
            <strong>{tr("按会话严格隔离：", "Strict per-Session isolation: ")}</strong>
            {tr("每个 Session 的长期记忆、Voxel Atlas、空间蓝图与派生技能均独立存放在 ", "Each Session's long-term memory, Voxel Atlas, spatial blueprints, and learned skills are stored separately under ")}
            <code>sessions/&lt;sessionKey&gt;/</code>
            {tr(" 目录下，新建不同存档或不同人格时绝不会串味。", " so different saves or personas never bleed into each other.")}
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
                  <span>{tr("本地 SQLite 记忆库", "Local SQLite Memory")}</span>
                </span>
                <Badge tone="positive">{tr("默认推荐", "Recommended")}</Badge>
              </div>
              <p className="muted" style={{ fontSize: "0.88rem" }}>
                {tr(
                  "零配置、单文件存储、离线免费，适合绝大多数本地玩家与初次体验。",
                  "Zero-config, single-file storage, offline and free — ideal for most local players and getting started."
                )}
              </p>
              <ul className={styles.bulletList}>
                <li>{tr("无需 Docker、Python 或外部向量数据库", "No Docker, Python, or external vector database required")}</li>
                <li>
                  {tr("每个 Session 拥有独立 ", "Each Session has its own ")}
                  <code>memory.sqlite</code>
                  {tr("，删除 Session 即彻底清理", "; deleting a Session cleans it up completely")}
                </li>
                <li>{tr("支持关键词、时间线与事实检索，响应极快", "Fast keyword, timeline, and fact retrieval")}</li>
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
                  <span>{tr("Hindsight 语义记忆服务", "Hindsight Semantic Memory Service")}</span>
                </span>
                <Badge tone="info">{tr("进阶可选", "Advanced")}</Badge>
              </div>
              <p className="muted" style={{ fontSize: "0.88rem" }}>
                {tr(
                  "如果你已在本地或局域网部署 Hindsight 服务，可开启更强的语义召回与长期反思能力。",
                  "If you run a Hindsight service locally or on your LAN, enable deeper semantic recall and long-term reflection."
                )}
              </p>
              <ul className={styles.bulletList}>
                <li>{tr("支持跨多小时游玩的深度语义回忆与实体关联", "Deep semantic recall and entity linking across multi-hour play")}</li>
                <li>{tr("自动为每个 Session 分配独立 Bank ID，保持严格隔离", "Automatically assigns a dedicated Bank ID per Session for strict isolation")}</li>
                <li>{tr("后续随时可在本向导或环境变量中切换，不影响已有配置", "Switch anytime in this wizard or via environment variables without affecting existing configs")}</li>
              </ul>
            </button>
          </div>

          {memoryBackend === "hindsight" && (
            <div className={styles.advancedBox}>
              <div className="form-grid">
                <label className="field">
                  <span>{tr("Hindsight 服务地址", "Hindsight Service URL")}</span>
                  <input
                    type="url"
                    value={hindsightUrl}
                    onChange={(event) => setHindsightUrl(event.currentTarget.value)}
                    placeholder="http://127.0.0.1:8888"
                  />
                  <small className="muted">
                    {tr("通常由本地 Docker 容器暴露在 8888 端口。", "Typically exposed on port 8888 by a local Docker container.")}
                  </small>
                </label>

                <div className="field">
                  <span>{tr("语义召回预算（Budget）", "Semantic Recall Budget")}</span>
                  <div className="segmented" role="group" aria-label={tr("Hindsight 召回预算", "Hindsight Recall Budget")}>
                    {(["low", "mid", "high"] as const).map((level) => (
                      <button
                        key={level}
                        type="button"
                        aria-pressed={hindsightBudget === level}
                        onClick={() => setHindsightBudget(level)}
                      >
                        {level === "low"
                          ? tr("低 (快)", "Low (Fast)")
                          : level === "mid"
                            ? tr("中 (推荐)", "Mid (Recommended)")
                            : tr("高 (深)", "High (Deep)")}
                      </button>
                    ))}
                  </div>
                  <small className="muted">
                    {tr("控制单次记忆检索的深度与耗时权衡。", "Controls the trade-off between recall depth and latency.")}
                  </small>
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
                  <span>
                    {memoryTestAction.busy
                      ? tr("正在测试连通性…", "Verifying Connection…")
                      : tr("测试 Hindsight 连通性", "Verify Hindsight Connection")}
                  </span>
                </button>
                <button
                  type="button"
                  className="button primary"
                  disabled={memorySaveAction.busy}
                  onClick={() => void handleSaveMemory()}
                >
                  <IconCheck size={14} />
                  <span>
                    {memorySaveAction.busy
                      ? tr("保存中…", "Saving…")
                      : tr("保存并应用 Hindsight", "Save & Apply Hindsight")}
                  </span>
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
                <span>{tr("切换回本地 SQLite 并应用", "Switch Back to Local SQLite & Apply")}</span>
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
                  {tr("Hindsight 服务连通正常 · 延迟 ", "Hindsight connected · Latency ")}
                  <strong className="mono">{memoryTestResult.latencyMs} ms</strong>
                  {memoryTestResult.version !== undefined
                    ? tr(` · 版本 ${memoryTestResult.version}`, ` · Version ${memoryTestResult.version}`)
                    : ""}
                  {tr("：", ": ")}
                  {memoryTestResult.message}
                </>
              ) : (
                <>
                  {tr("无法连接 Hindsight：", "Cannot connect to Hindsight: ")}
                  {memoryTestResult.message}
                </>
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
              <span>{tr("上一步", "Back")}</span>
            </button>
            <button type="button" className="button primary" onClick={() => setStep(3)}>
              <span>{tr("下一步：创建 Agent 档案", "Next: Create Agent Profile")}</span>
              <IconChevronRight size={15} />
            </button>
          </footer>
        </section>
      )}

      {/* STEP 4: Quick Agent Profile & Launch */}
      {step === 3 && (
        <section className={`panel ${styles.stageCard}`} aria-label={tr("第 4 步：创建 Agent 档案与开玩", "Step 4: Create Agent Profile & Play")}>
          <header className={styles.stageHead}>
            <div className={styles.stageHeadCopy}>
              <h2>{tr("第 4 步 · 创建首个 Agent 档案并开始游玩", "Step 4 · Create Your First Agent Profile & Play")}</h2>
              <p className="muted">
                {tr(
                  "为你的 Agent 命名并任选一套人设模板（仅设定性格倾向，具体目标与游玩策略完全由 Agent 在游戏中自主决定）。",
                  "Name your Agent and optionally pick a Persona template (sets personality tendencies only; goals and gameplay strategy are decided autonomously by the Agent)."
                )}
              </p>
            </div>
            <Badge tone={profiles.length > 0 ? "positive" : "neutral"} dot>
              {tr(`已有 ${profiles.length} 个档案`, `${profiles.length} profile(s)`)}
            </Badge>
          </header>

          {/* Compact Prerequisite Status Row */}
          <div className={styles.checkRow}>
            <Badge tone={stepDone[0] ? "positive" : "warning"} dot>
              {stepDone[0]
                ? tr("游戏适配器已启用", "Game Adapter enabled")
                : tr("尚未启用游戏适配器", "No Game Adapter enabled")}
            </Badge>
            <Badge tone={stepDone[1] ? "positive" : "warning"} dot>
              {stepDone[1]
                ? tr(`模型接口已就绪 (${providers[0]?.providerId})`, `Model Provider ready (${providers[0]?.providerId})`)
                : tr("尚未配置模型接口", "No Model Provider configured")}
            </Badge>
            <Badge tone="positive" dot>
              {tr("记忆：", "Memory: ")}
              {memoryBackend === "hindsight" ? "Hindsight" : tr("本地 SQLite", "Local SQLite")}
            </Badge>
            {(!stepDone[0] || !stepDone[1]) && (
              <button
                type="button"
                className="button sm text"
                onClick={() => setStep(stepDone[0] ? 1 : 0)}
              >
                <IconAlert size={13} />
                <span>{tr("返回补全未完成步骤", "Complete Missing Steps")}</span>
              </button>
            )}
          </div>

          <div className="stack-sm">
            <span style={{ fontSize: "0.88rem", fontWeight: 600, color: "var(--ink-secondary)" }}>
              {tr("1. 选择人设风格模板（可选，下方可自由改写）", "1. Choose a Persona Template (optional; editable below)")}
            </span>
            <div className={styles.personaGrid}>
              {personaTemplates.map((template) => (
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
                <span>{tr("Agent 名称", "Agent Name")}</span>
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
                  placeholder={tr("输入你喜欢的名字，例如 小明 / Nova / 旅人", "Enter a display name, e.g. Nova / Scout / Traveler")}
                />
              </label>

              <label className="field">
                <span>{tr("档案 ID（英文标识）", "Profile ID (ASCII slug)")}</span>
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
                    <span>{tr("随机", "Randomize")}</span>
                  </button>
                </div>
              </label>

              <label className="field">
                <span>{tr("关联模型 Provider", "Model Provider")}</span>
                <select
                  value={profileProviderId}
                  onChange={(event) => {
                    const nextProviderId = event.currentTarget.value;
                    setProfileProviderId(nextProviderId);
                    const nextProvider = providers.find((p) => p.providerId === nextProviderId);
                    const matchedPreset =
                      providerPresets.find((preset) => preset.providerId === nextProviderId) ??
                      (nextProvider === undefined
                        ? undefined
                        : providerPresets.find((preset) => preset.kind === nextProvider.kind));
                    if (matchedPreset !== undefined) {
                      setProfileModel(matchedPreset.model);
                      setProfileCustomModelMode(false);
                    }
                  }}
                  disabled={providers.length === 0}
                >
                  {providers.length === 0 ? (
                    <option value="">{tr("请先在第 2 步添加模型接口", "Add a Model Provider in Step 2 first")}</option>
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
                <span>{tr("心智模型", "Mind Model")}</span>
                {(() => {
                  const selectedProvider = providers.find((p) => p.providerId === profileProviderId);
                  const matchedPreset =
                    providerPresets.find((preset) => preset.providerId === profileProviderId) ??
                    (selectedProvider === undefined
                      ? undefined
                      : providerPresets.find((preset) => preset.kind === selectedProvider.kind));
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
                        <option value={CUSTOM_MODEL_OPTION}>{tr("其他模型（手动输入）…", "Other model (manual input)…")}</option>
                      </select>
                    );
                  }
                  return (
                    <div className={styles.inlineInputRow}>
                      <input
                        required
                        value={profileModel}
                        onChange={(event) => setProfileModel(event.currentTarget.value)}
                        placeholder={tr("输入心智模型 ID", "Enter Mind model ID")}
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
                          {tr("返回预设", "Use Preset")}
                        </button>
                      )}
                    </div>
                  );
                })()}
                <small className="muted">
                  {tr(
                    "快速与深度共用同一模型，通过思考引导提示词控制节奏。",
                    "Fast Mind and Deliberate Mind share one model, with pacing guided by thinking prompts."
                  )}
                </small>
              </label>

              <label className={`field ${styles.fullSpan}`}>
                <span>{tr("人格描述（Persona）", "Persona")}</span>
                <textarea
                  rows={3}
                  value={personaText}
                  onChange={(event) => setPersonaText(event.currentTarget.value)}
                />
              </label>
            </div>

            <div className="toolbar">
              {providers.length === 0 ? (
                <>
                  <button
                    type="button"
                    className="button primary"
                    onClick={() => setStep(1)}
                  >
                    <IconArrowLeft size={14} />
                    <span>{tr("前往第 2 步配置模型接口", "Go to Step 2: Configure Model Provider")}</span>
                  </button>
                  <span className="muted" style={{ fontSize: "0.86rem" }}>
                    {tr(
                      "创建 Agent 档案前，需要先完成至少一个模型接口配置。",
                      "Configure at least one Model Provider before creating an Agent Profile."
                    )}
                  </span>
                </>
              ) : (
                <button
                  type="submit"
                  className="button primary"
                  disabled={profileAction.busy}
                >
                  <IconUserCog size={14} />
                  <span>{profileAction.busy ? tr("创建中…", "Creating…") : tr("创建 Agent 档案", "Create Agent Profile")}</span>
                </button>
              )}
              {createdProfileId !== null && (
                <Badge tone="positive">
                  <IconCheck size={12} />
                  <span>{tr(`档案 ${createdProfileId} 已创建`, `Profile ${createdProfileId} created`)}</span>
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
                <h3>{tr("准备就绪 · 连接你的 Minecraft 世界", "Ready to Play · Connect Your Minecraft World")}</h3>
              </div>
              <ol className={styles.launchSteps}>
                <li>
                  {tr("打开 ", "Open ")}
                  <strong>Minecraft Java 1.20.1</strong>
                  {tr(" 并进入任意单人存档（或本地服务器）。", " and enter any single-player world (or local server).")}
                </li>
                <li>
                  {tr("在游戏中按 ", "In-game, press ")}
                  <kbd>Esc</kbd>
                  {tr(" → 点击 ", " → click ")}
                  <strong>{tr("「对局域网开放」", '"Open to LAN"')}</strong>
                  {tr("，记下聊天栏提示的本地端口号（例如 ", " and note the local port shown in chat (e.g. ")}
                  <code>51234</code>
                  {tr("）。", ").")}
                </li>
                <li>
                  {tr("点击右侧 ", "Click ")}
                  <strong>{tr("「前往新建 Session」", '"New Session"')}</strong>
                  {tr("，选择刚刚启用的适配器与档案、填入端口即可开始游玩！", " on the right, pick your adapter and profile, enter the port, and start playing!")}
                </li>
              </ol>
            </div>
            <div className={styles.launchActions}>
              <a className="button primary" href="#/sessions/new">
                <IconPlay size={14} />
                <span>{tr("前往新建 Session 开玩", "New Session & Play")}</span>
                <IconArrowUpRight size={14} />
              </a>
              <a className="button" href="#/overview" onClick={() => onExitSetup?.()}>
                <span>{tr("进入控制台总览", "Go to Overview")}</span>
              </a>
            </div>
          </div>

          <footer className={styles.stageFoot}>
            <button type="button" className="button" onClick={() => setStep(2)}>
              <IconArrowLeft size={14} />
              <span>{tr("上一步", "Back")}</span>
            </button>
            <span className="muted" style={{ fontSize: "0.86rem" }}>
              {tr(
                "离开安装向导后，后续适配器、模型与档案可在对应页面随时调整。",
                "After leaving the Setup Wizard, you can adjust adapters, models, and profiles anytime from their respective pages."
              )}
            </span>
          </footer>
        </section>
      )}
    </div>
  );
}
