import React, { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../contracts/api";
import type {
  AiConnectivityResult,
  AiDiscoveryResult,
  AiProviderProfile,
  AiStatus,
  DecisionRouterMode,
  DiscoveredAiServer,
  PrivacyScope,
  UpdateAiConfig,
} from "../../contracts/types";
import { useApp } from "../../state/AppContext";
import { CACHE_KEYS, setCached } from "../../state/dataCache";
import { Icon } from "../shared/Icon";
import { PrivacyBadge } from "../shared/PrivacyBadge";

const DECISION_MODES: Array<{ value: DecisionRouterMode; label: string }> = [
  { value: "off", label: "Off (Rules & Triage only)" },
  { value: "jev", label: "Jev" },
  { value: "jev_compatible", label: "Jev-Compatible" },
  { value: "gemini", label: "Gemini Decisions API" },
  { value: "logprob", label: "OpenAI Logprob" },
  { value: "fallback", label: "Fallback" },
  { value: "compare", label: "Compare (Shadow)" },
];

interface DecisionPreset {
  id: string;
  label: string;
  mode: DecisionRouterMode;
  providerId: string;
  endpoint: string;
  endpointPlaceholder?: string;
  requiresEndpoint?: boolean;
  model: string;
  models: string[];
  keyHint?: string;
}

const DECISION_PRESETS: DecisionPreset[] = [
  { id: "off", label: "Off", mode: "off", providerId: "", endpoint: "", model: "", models: [] },
  {
    id: "local-clef",
    label: "Local Clef",
    mode: "jev_compatible",
    providerId: "local-clef",
    endpoint: "http://127.0.0.1:8787/v1/decide",
    endpointPlaceholder: "http://127.0.0.1:8787/v1/decide",
    model: "clef-finance-v1",
    models: ["clef-finance-v1"],
    keyHint: "Optional for local",
  },
  {
    id: "jev",
    label: "Jev",
    mode: "jev",
    providerId: "jev-primary",
    endpoint: "https://api.typesafe.ai/v1/systemone",
    endpointPlaceholder: "https://api.typesafe.ai/v1/systemone",
    model: "jev-latest",
    models: ["jev-latest", "jev-preview", "jev-1.16.0"],
    keyHint: "TypeSafe API key (Bearer)",
  },
  {
    id: "gemini-decision",
    label: "Gemini Decision 2",
    mode: "gemini",
    providerId: "gemini-decision",
    endpoint: "https://generativelanguage.googleapis.com/v1beta/decisions",
    model: "gemini-decision-2",
    models: ["gemini-decision-2", "gemini-decision-1"],
    keyHint: "AIza… (Gemini API key)",
  },
  {
    id: "openai-logprob",
    label: "OpenAI",
    mode: "logprob",
    providerId: "openai-logprob",
    endpoint: "https://api.openai.com/v1/chat/completions",
    model: "gpt-4o-mini",
    models: ["gpt-4o-mini", "gpt-4.1-mini", "gpt-4o", "gpt-4.1"],
    keyHint: "sk-… (OpenAI API key)",
  },
];

interface InsightsPreset {
  id: string;
  label: string;
  enabled: boolean;
  providerId: string;
  endpoint: string;
  model: string;
  models: string[];
  keyHint?: string;
}

const INSIGHTS_PRESETS: InsightsPreset[] = [
  {
    id: "builtin",
    label: "Built-in Local",
    enabled: false,
    providerId: "mock-insights",
    endpoint: "",
    model: "",
    models: [],
    keyHint: "Not required",
  },
  {
    id: "ollama",
    label: "Ollama",
    enabled: true,
    providerId: "local-ollama",
    endpoint: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:7b-instruct",
    models: ["qwen2.5:14b-instruct", "qwen2.5:7b-instruct", "llama3.2:3b", "mistral:latest"],
    keyHint: "Optional for local",
  },
  {
    id: "gemini",
    label: "Gemini",
    enabled: true,
    providerId: "gemini-insights",
    endpoint: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
    models: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"],
    keyHint: "AIza… (Gemini API key)",
  },
  {
    id: "openai",
    label: "OpenAI",
    enabled: true,
    providerId: "openai-insights",
    endpoint: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    models: ["gpt-4o-mini", "gpt-4.1-mini", "gpt-4.1", "gpt-4o"],
    keyHint: "sk-… (OpenAI API key)",
  },
  {
    id: "claude",
    label: "Claude",
    enabled: true,
    providerId: "anthropic-claude",
    endpoint: "https://api.anthropic.com/v1",
    model: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-haiku-4-5", "claude-opus-4-5"],
    keyHint: "sk-ant-… (Anthropic API key)",
  },
];

const CUSTOM_MODEL_SENTINEL = "__custom__";

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function classifyDraftEndpoint(
  endpoint: string,
  localOnlyOn: boolean,
): { scope: PrivacyScope; host: string } | null {
  const trimmed = endpoint.trim();
  if (!trimmed) return null;
  let host = "";
  try {
    host = new URL(trimmed).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host) return null;
  const isLocal =
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "host.docker.internal";
  if (isLocal) return { scope: "on_this_host", host };
  const isLan =
    host.endsWith(".local") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  if (isLan) return { scope: "on_your_network", host };
  return { scope: localOnlyOn ? "blocked" : "external_host", host };
}

function sortFetchedModels(
  role: "decision" | "insights",
  endpoint: string,
  models: string[],
): string[] {
  const ep = endpoint.toLowerCase();
  if (!ep.includes("generativelanguage.googleapis.com")) return models;
  if (role === "decision") {
    const pinned = ["gemini-decision-2", "gemini-decision-1"];
    const decisionFetched = models.filter((m) => m.includes("decision") && !pinned.includes(m));
    const rest = models.filter((m) => !m.includes("decision"));
    return [...pinned, ...decisionFetched, ...rest];
  }
  const rank = (m: string) => {
    if (m.startsWith("gemini-3")) return 0;
    if (m.startsWith("gemini-2.5")) return 1;
    if (m.startsWith("gemini-2.0")) return 2;
    if (m.startsWith("gemini-")) return 3;
    return 4;
  };
  return [...models].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function formatAiError(err: unknown, feature: string): string {
  const msg = err instanceof Error ? err.message : `Failed ${feature}`;
  if (
    /api endpoint not found/i.test(msg) ||
    (/\b404\b|not found/i.test(msg) && /\/ai\/(models|check|discover)/i.test(msg))
  ) {
    return `Your connected Privacy Vault doesn't support ${feature} yet — update Hearth Vault to the latest release and reconnect.`;
  }
  if (msg.trim() === "HTTP 404" || /^404\b/.test(msg.trim())) {
    return "HTTP 404 — endpoint not found (or update Hearth Vault if running an older server version).";
  }
  return msg;
}

function normalizeDecisionMode(profile: AiProviderProfile): DecisionRouterMode {
  if (!profile.enabled) return "off";
  const kind = profile.kind.toLowerCase();
  if (kind === "jevcompatible" || kind === "jev_compatible") return "jev_compatible";
  if (
    kind === "jev" ||
    kind === "gemini" ||
    kind === "logprob" ||
    kind === "fallback" ||
    kind === "compare" ||
    kind === "off"
  ) {
    return kind;
  }
  return "jev_compatible";
}

export function hasValidAiStatus(aiStatus: AiStatus | null | undefined): aiStatus is AiStatus {
  return Boolean(aiStatus && aiStatus.decision_profile && aiStatus.insights_profile);
}

export function isAiInferenceConfigured(aiStatus: AiStatus | null | undefined): boolean {
  if (!hasValidAiStatus(aiStatus)) return false;
  const decisionOn = Boolean(
    aiStatus.decision_profile.enabled && aiStatus.decision_profile.kind !== "off",
  );
  const insightsOn = Boolean(
    aiStatus.insights_profile.enabled &&
      aiStatus.insights_profile.kind !== "off" &&
      aiStatus.insights_profile.kind !== "local_grounded",
  );
  return decisionOn || insightsOn;
}

export function summarizeAiInference(aiStatus: AiStatus | null | undefined): string {
  if (!hasValidAiStatus(aiStatus)) return "Not configured";
  const parts: string[] = [];
  if (aiStatus.decision_profile.enabled && aiStatus.decision_profile.kind !== "off") {
    parts.push(
      `Categorization: ${aiStatus.decision_profile.model || aiStatus.decision_profile.name}`,
    );
  }
  if (
    aiStatus.insights_profile.enabled &&
    aiStatus.insights_profile.kind !== "off" &&
    aiStatus.insights_profile.kind !== "local_grounded"
  ) {
    parts.push(`Q&A: ${aiStatus.insights_profile.model || aiStatus.insights_profile.name}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "Rules & built-in local only";
}

export interface AiInferenceConfigSectionProps {
  aiStatus: AiStatus | null;
  onAiStatusChange: (next: AiStatus) => void;
  onNetworkLogRefresh?: () => void;
  variant?: "settings" | "onboarding";
  onSaved?: (updated: AiStatus) => void;
  onSkip?: () => void;
  saveLabel?: string;
}

export const AiInferenceConfigSection: React.FC<AiInferenceConfigSectionProps> = ({
  aiStatus,
  onAiStatusChange,
  onNetworkLogRefresh,
  variant = "settings",
  onSaved,
  onSkip,
  saveLabel,
}) => {
  const { currentUser, edition, pushToast } = useApp();
  const isAdmin = currentUser?.role === "admin";
  const isOnboarding = variant === "onboarding";

  const [decisionCheck, setDecisionCheck] = useState<AiConnectivityResult | null>(null);
  const [insightsCheck, setInsightsCheck] = useState<AiConnectivityResult | null>(null);
  const [testingRole, setTestingRole] = useState<"decision" | "insights" | null>(null);
  const aiHydratedRef = useRef(false);
  const aiDirtyRef = useRef(false);

  // AI Provider Configuration Editor state (API keys are never prefilled or displayed)
  const [decisionMode, setDecisionMode] = useState<DecisionRouterMode>("off");
  const [decisionProviderId, setDecisionProviderId] = useState("");
  const [decisionEndpoint, setDecisionEndpoint] = useState("");
  const [decisionModel, setDecisionModel] = useState("");
  const [autoApplyThreshold, setAutoApplyThreshold] = useState("0.85");
  const [decisionApiKey, setDecisionApiKey] = useState("");

  const [insightsEnabled, setInsightsEnabled] = useState(false);
  const [insightsProviderId, setInsightsProviderId] = useState("");
  const [insightsEndpoint, setInsightsEndpoint] = useState("");
  const [insightsModel, setInsightsModel] = useState("");
  const [insightsApiKey, setInsightsApiKey] = useState("");

  const [aiSaving, setAiSaving] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [fetchedDecisionModels, setFetchedDecisionModels] = useState<string[] | null>(null);
  const [fetchedInsightsModels, setFetchedInsightsModels] = useState<string[] | null>(null);
  const [fetchingModelsRole, setFetchingModelsRole] = useState<"decision" | "insights" | null>(null);
  const [decisionModelsStatus, setDecisionModelsStatus] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);
  const [insightsModelsStatus, setInsightsModelsStatus] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);
  const [customDecisionModel, setCustomDecisionModel] = useState(false);
  const [customInsightsModel, setCustomInsightsModel] = useState(false);
  const [decisionAdvancedOpen, setDecisionAdvancedOpen] = useState(false);
  const lastAutoFetchRef = useRef<{ decision: string; insights: string }>({
    decision: "",
    insights: "",
  });

  // Local / LAN AI Server Discovery state (user-initiated only)
  const [scanHost, setScanHost] = useState("");
  const [scanningTarget, setScanningTarget] = useState<"local" | "host" | null>(null);
  const [scanResult, setScanResult] = useState<AiDiscoveryResult | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [pickedModels, setPickedModels] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!aiStatus) return;
    // Preserve unsaved draft edits across background refreshes and discovery scans.
    if (aiHydratedRef.current && aiDirtyRef.current) return;
    aiHydratedRef.current = true;
    setDecisionMode(normalizeDecisionMode(aiStatus.decision_profile));
    setDecisionProviderId(
      aiStatus.decision_profile.id === "off" ? "" : aiStatus.decision_profile.id,
    );
    setDecisionEndpoint(aiStatus.decision_profile.endpoint);
    setDecisionModel(aiStatus.decision_profile.model);
    setAutoApplyThreshold(String(aiStatus.decision_profile.auto_apply_threshold ?? 0.85));

    const insActive =
      aiStatus.insights_profile.kind !== "local_grounded" && aiStatus.insights_profile.enabled;
    setInsightsEnabled(insActive);
    setInsightsProviderId(
      aiStatus.insights_profile.id === "mock-insights" ? "local-ollama" : aiStatus.insights_profile.id,
    );
    setInsightsEndpoint(aiStatus.insights_profile.endpoint);
    setInsightsModel(aiStatus.insights_profile.model);
  }, [aiStatus]);

  const applyFetchedModels = useCallback(
    (role: "decision" | "insights", endpoint: string, rawModels: string[]) => {
      const models = sortFetchedModels(role, endpoint, rawModels);
      if (models.length === 0) return 0;
      if (role === "decision") {
        setFetchedDecisionModels(models);
        setCustomDecisionModel(false);
        setDecisionModel((prev) => (prev.trim() && models.includes(prev.trim()) ? prev : models[0]));
        setDecisionModelsStatus({ kind: "ok", text: `Loaded ${models.length} live models` });
      } else {
        setFetchedInsightsModels(models);
        setCustomInsightsModel(false);
        setInsightsModel((prev) => (prev.trim() && models.includes(prev.trim()) ? prev : models[0]));
        setInsightsModelsStatus({ kind: "ok", text: `Loaded ${models.length} live models` });
      }
      return models.length;
    },
    [],
  );

  const localOnlyOn = Boolean(aiStatus?.local_only_mode);
  const thresholdPct = Math.round(Math.min(1, Math.max(0, Number(autoApplyThreshold) || 0.85)) * 100);

  const handleTestProvider = async (role: "decision" | "insights") => {
    setTestingRole(role);
    if (role === "decision") setDecisionCheck(null);
    else setInsightsCheck(null);

    const endpoint = (role === "decision" ? decisionEndpoint : insightsEndpoint).trim();
    const apiKey = (role === "decision" ? decisionApiKey : insightsApiKey).trim();
    const model = (role === "decision" ? decisionModel : insightsModel).trim();
    const providerId = (role === "decision" ? decisionProviderId : insightsProviderId).trim();

    if (role === "insights" && !insightsEnabled) {
      setInsightsCheck({
        ok: true,
        host: "127.0.0.1",
        privacy_scope: "on_this_host",
        endpoint: "local://sqlcipher",
        models_url: null,
        http_status: 200,
        latency_ms: 0,
        models: [],
        models_error: null,
        decision: null,
        error: null,
      });
      setTestingRole(null);
      return;
    }

    if (!endpoint) {
      if (role === "decision") setDecisionAdvancedOpen(true);
      const missing: AiConnectivityResult = {
        ok: false,
        host: "",
        privacy_scope: "on_this_host",
        endpoint: "",
        models_url: null,
        http_status: null,
        latency_ms: 0,
        models: [],
        models_error: null,
        decision: null,
        error: "Enter an Endpoint URL first before testing connectivity.",
      };
      if (role === "decision") setDecisionCheck(missing);
      else setInsightsCheck(missing);
      setTestingRole(null);
      return;
    }

    try {
      const res = await api.checkAiProvider({
        role,
        endpoint,
        api_key: apiKey || undefined,
        mode: role === "decision" ? decisionMode : undefined,
        model: model || undefined,
        provider_id: providerId || undefined,
        run_decision: role === "decision",
      });
      if (res.models.length > 0) {
        applyFetchedModels(role, endpoint, res.models);
      } else if (res.models_error) {
        const setter = role === "decision" ? setDecisionModelsStatus : setInsightsModelsStatus;
        setter({ kind: "error", text: res.models_error });
      }
      if (role === "decision") setDecisionCheck(res);
      else setInsightsCheck(res);
      onNetworkLogRefresh?.();
      if (res.ok) {
        if (res.decision) {
          pushToast(`Decision test passed in ${res.decision.latency_ms}ms (${res.decision.label})`);
        } else {
          pushToast(`Connected to ${res.host} (${res.models.length} models)`);
        }
      } else if (res.error) {
        pushToast(res.error);
      }
    } catch (err) {
      const msg = formatAiError(err, "connectivity checks");
      const failed: AiConnectivityResult = {
        ok: false,
        host: classifyDraftEndpoint(endpoint, localOnlyOn)?.host ?? "",
        privacy_scope: classifyDraftEndpoint(endpoint, localOnlyOn)?.scope ?? "on_this_host",
        endpoint,
        models_url: null,
        http_status: null,
        latency_ms: 0,
        models: [],
        models_error: null,
        decision: null,
        error: msg,
      };
      if (role === "decision") setDecisionCheck(failed);
      else setInsightsCheck(failed);
      pushToast(msg);
    } finally {
      setTestingRole(null);
    }
  };

  const handleSaveAiConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setAiError(null);

    const threshold = Number(autoApplyThreshold);
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      setAiError("Auto-apply threshold must be between 0.0 and 1.0.");
      return;
    }

    if (decisionMode !== "off") {
      if (!decisionEndpoint.trim()) {
        setDecisionAdvancedOpen(true);
        setAiError("Enter an Endpoint URL for Auto-Categorization before saving.");
        return;
      }
      if (!isValidHttpUrl(decisionEndpoint)) {
        setDecisionAdvancedOpen(true);
        setAiError("Auto-Categorization Endpoint URL must start with http:// or https://.");
        return;
      }
    }

    if (insightsEnabled) {
      if (!insightsEndpoint.trim()) {
        setAiError("Enter an Endpoint URL for Ask Hearth Q&A before saving.");
        return;
      }
      if (!isValidHttpUrl(insightsEndpoint)) {
        setAiError("Ask Hearth Endpoint URL must start with http:// or https://.");
        return;
      }
    }

    const payload: UpdateAiConfig = {
      decision_mode: decisionMode,
      auto_apply_threshold: threshold,
      insights_enabled: insightsEnabled,
    };
    if (decisionProviderId.trim()) payload.decision_provider_id = decisionProviderId.trim();
    if (decisionEndpoint.trim()) payload.decision_endpoint = decisionEndpoint.trim();
    if (decisionModel.trim()) payload.decision_model = decisionModel.trim();
    if (decisionApiKey.trim()) payload.decision_api_key = decisionApiKey.trim();

    if (insightsProviderId.trim()) payload.insights_provider_id = insightsProviderId.trim();
    if (insightsEndpoint.trim()) payload.insights_endpoint = insightsEndpoint.trim();
    if (insightsModel.trim()) payload.insights_model = insightsModel.trim();
    if (insightsApiKey.trim()) payload.insights_api_key = insightsApiKey.trim();

    setAiSaving(true);
    try {
      const updated = await api.updateAiConfig(payload);
      aiDirtyRef.current = false;
      setDecisionApiKey("");
      setInsightsApiKey("");
      onAiStatusChange(updated);
      setCached(CACHE_KEYS.aiStatus, updated);
      pushToast("Saved AI provider configuration");
      onSaved?.(updated);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : "Failed to update AI configuration");
    } finally {
      setAiSaving(false);
    }
  };

  const activeDecisionPreset =
    decisionMode === "off"
      ? "off"
      : DECISION_PRESETS.find(
          (p) => p.mode !== "off" && p.mode === decisionMode && p.providerId === decisionProviderId,
        )?.id ?? "custom";

  const activeInsightsPreset = !insightsEnabled
    ? "builtin"
    : INSIGHTS_PRESETS.find(
        (p) => p.enabled && p.endpoint && insightsEndpoint.trim().startsWith(p.endpoint),
      )?.id ?? "custom";

  const applyDecisionPreset = (preset: DecisionPreset) => {
    setDecisionMode(preset.mode);
    setFetchedDecisionModels(null);
    setDecisionModelsStatus(null);
    setDecisionCheck(null);
    setCustomDecisionModel(false);
    if (preset.mode !== "off") {
      setDecisionProviderId(preset.providerId);
      setDecisionEndpoint(preset.endpoint);
      setDecisionModel(preset.model);
      setDecisionAdvancedOpen(Boolean(preset.requiresEndpoint || !preset.endpoint.trim()));
    } else {
      setDecisionAdvancedOpen(false);
    }
  };

  const applyInsightsPreset = (preset: InsightsPreset) => {
    setInsightsEnabled(preset.enabled);
    setFetchedInsightsModels(null);
    setInsightsModelsStatus(null);
    setInsightsCheck(null);
    setCustomInsightsModel(false);
    if (preset.enabled) {
      setInsightsProviderId(preset.providerId);
      setInsightsEndpoint(preset.endpoint);
      setInsightsModel(preset.model);
    }
  };

  const decisionPresetObj = DECISION_PRESETS.find((p) => p.id === activeDecisionPreset);
  const insightsPresetObj = INSIGHTS_PRESETS.find((p) => p.id === activeInsightsPreset);

  const decisionModelOptions = Array.from(
    new Set([
      ...(fetchedDecisionModels ?? decisionPresetObj?.models ?? []),
      ...(decisionModel.trim() ? [decisionModel.trim()] : []),
    ]),
  );
  const insightsModelOptions = Array.from(
    new Set([
      ...(fetchedInsightsModels ?? insightsPresetObj?.models ?? []),
      ...(insightsModel.trim() ? [insightsModel.trim()] : []),
    ]),
  );

  const handleFetchModels = useCallback(
    async (role: "decision" | "insights", opts?: { silent?: boolean }) => {
      const endpoint = (role === "decision" ? decisionEndpoint : insightsEndpoint).trim();
      const setStatus = role === "decision" ? setDecisionModelsStatus : setInsightsModelsStatus;
      if (!endpoint) {
        if (role === "decision") setDecisionAdvancedOpen(true);
        const msg = "Enter an Endpoint URL first";
        setStatus({ kind: "error", text: msg });
        if (!opts?.silent) pushToast(msg);
        return;
      }
      const apiKey = (role === "decision" ? decisionApiKey : insightsApiKey).trim();
      setFetchingModelsRole(role);
      setStatus(null);
      try {
        const models = await api.listAiModels({
          endpoint,
          api_key: apiKey || undefined,
          role,
        });
        if (models.length === 0) {
          const msg = "Provider returned an empty model list";
          setStatus({ kind: "error", text: msg });
          if (!opts?.silent) pushToast(msg);
          return;
        }
        const count = applyFetchedModels(role, endpoint, models);
        if (!opts?.silent) pushToast(`Loaded ${count} models`);
      } catch (err) {
        const msg = formatAiError(err, "live model listing");
        setStatus({ kind: "error", text: msg });
        if (!opts?.silent) pushToast(msg);
      } finally {
        setFetchingModelsRole(null);
      }
    },
    [decisionEndpoint, insightsEndpoint, decisionApiKey, insightsApiKey, applyFetchedModels, pushToast],
  );

  // Auto-refresh models once after pasting/entering an API key with a valid endpoint URL.
  useEffect(() => {
    if (!isAdmin || decisionMode === "off") return;
    const ep = decisionEndpoint.trim();
    const key = decisionApiKey.trim();
    if (!isValidHttpUrl(ep) || key.length < 8) return;
    const sig = `${ep}|${key}`;
    if (lastAutoFetchRef.current.decision === sig) return;
    const timer = window.setTimeout(() => {
      lastAutoFetchRef.current.decision = sig;
      void handleFetchModels("decision", { silent: true });
    }, 550);
    return () => window.clearTimeout(timer);
  }, [isAdmin, decisionMode, decisionEndpoint, decisionApiKey, handleFetchModels]);

  useEffect(() => {
    if (!isAdmin || !insightsEnabled) return;
    const ep = insightsEndpoint.trim();
    const key = insightsApiKey.trim();
    if (!isValidHttpUrl(ep) || key.length < 8) return;
    const sig = `${ep}|${key}`;
    if (lastAutoFetchRef.current.insights === sig) return;
    const timer = window.setTimeout(() => {
      lastAutoFetchRef.current.insights = sig;
      void handleFetchModels("insights", { silent: true });
    }, 550);
    return () => window.clearTimeout(timer);
  }, [isAdmin, insightsEnabled, insightsEndpoint, insightsApiKey, handleFetchModels]);

  const decisionDraftScope =
    decisionMode === "off"
      ? { scope: "on_this_host" as PrivacyScope, host: "127.0.0.1" }
      : classifyDraftEndpoint(decisionEndpoint, localOnlyOn);
  const insightsDraftScope = !insightsEnabled
    ? { scope: "on_this_host" as PrivacyScope, host: "127.0.0.1" }
    : classifyDraftEndpoint(insightsEndpoint, localOnlyOn);

  const externalDraftHosts = Array.from(
    new Set(
      [decisionDraftScope, insightsDraftScope]
        .filter((s): s is { scope: PrivacyScope; host: string } => s?.scope === "external_host")
        .map((s) => s.host),
    ),
  );
  const hasLanDraft =
    decisionDraftScope?.scope === "on_your_network" ||
    insightsDraftScope?.scope === "on_your_network";

  const hasUnsavedAiChanges = Boolean(
    aiStatus &&
      (decisionMode !== normalizeDecisionMode(aiStatus.decision_profile) ||
        decisionEndpoint.trim() !== aiStatus.decision_profile.endpoint.trim() ||
        decisionModel.trim() !== aiStatus.decision_profile.model.trim() ||
        Number(autoApplyThreshold) !== (aiStatus.decision_profile.auto_apply_threshold ?? 0.85) ||
        decisionApiKey.trim().length > 0 ||
        insightsEnabled !==
          (aiStatus.insights_profile.kind !== "local_grounded" && aiStatus.insights_profile.enabled) ||
        (insightsEnabled &&
          (insightsEndpoint.trim() !== aiStatus.insights_profile.endpoint.trim() ||
            insightsModel.trim() !== aiStatus.insights_profile.model.trim())) ||
        insightsApiKey.trim().length > 0),
  );
  aiDirtyRef.current = hasUnsavedAiChanges;

  const decisionEndpointPlaceholder =
    decisionPresetObj?.endpointPlaceholder ?? "https://api.typesafe.ai/v1/systemone";

  const renderConnectivityResult = (res: AiConnectivityResult | null) => {
    if (!res) return null;
    return (
      <div
        className={`ai-check-box ${res.ok ? "is-ok" : "is-err"}`}
        role="status"
        data-testid="ai-connectivity-result"
      >
        <div className="ai-check-head">
          <span className={`badge tabular-nums ${res.ok ? "badge-local" : "variance-spike"}`}>
            {res.ok ? "Connected" : "Failed"}
            {res.http_status ? ` · HTTP ${res.http_status}` : ""}
            {res.latency_ms > 0 ? ` · ${res.latency_ms}ms` : ""}
          </span>
          {res.host && <span className="mono ai-check-host">{res.host}</span>}
        </div>
        {res.endpoint === "local://sqlcipher" && (
          <div className="ai-check-line">
            Built-in SQLCipher grounded answers ready — no external requests.
          </div>
        )}
        {res.decision && (
          <div className="ai-check-line tabular-nums">
            Sample: <strong>{res.decision.label}</strong> (
            {Math.round(res.decision.confidence * 100)}% confidence · {res.decision.latency_ms}ms)
          </div>
        )}
        {res.models.length > 0 && (
          <div className="ai-check-line tabular-nums">
            {res.models.length} models discovered and added to the dropdown.
          </div>
        )}
        {res.ok && res.models.length === 0 && res.models_error && (
          <div className="ai-check-line ai-check-muted">
            Model list unavailable ({res.models_error}) — choose or enter a model manually.
          </div>
        )}
        {res.error && <div className="ai-check-line ai-check-err">{res.error}</div>}
        {res.models_url && (
          <div className="ai-check-url mono" title={res.models_url}>
            GET {res.models_url}
          </div>
        )}
      </div>
    );
  };

  const decisionKeyPlaceholder =
    DECISION_PRESETS.find((p) => p.id === activeDecisionPreset)?.keyHint ??
    "Leave blank to keep saved key";
  const insightsKeyPlaceholder =
    INSIGHTS_PRESETS.find((p) => p.id === activeInsightsPreset)?.keyHint ??
    "Leave blank to keep saved key";

  const handleScanAi = async (mode: "local" | "host") => {
    setScanningTarget(mode);
    setScanError(null);
    try {
      const res = await api.discoverAiServers(mode === "local" ? null : scanHost);
      setScanResult(res);
      setPickedModels((prev) => {
        const next = { ...prev };
        for (const srv of res.servers) {
          if (!next[srv.base_url] && srv.models.length > 0) {
            next[srv.base_url] = srv.models[0];
          }
        }
        return next;
      });
      onNetworkLogRefresh?.();
    } catch (err) {
      setScanResult(null);
      setScanError(formatAiError(err, "local network discovery"));
    } finally {
      setScanningTarget(null);
    }
  };

  const applyDiscoveredServer = (server: DiscoveredAiServer, role: "decision" | "insights") => {
    const chosenModel = (pickedModels[server.base_url] ?? server.models[0] ?? "").trim();
    if (role === "decision") {
      setDecisionMode(server.decision_mode);
      setDecisionProviderId(server.provider_id);
      setDecisionEndpoint(server.decision_url);
      if (server.models.length > 0) setFetchedDecisionModels(server.models);
      setCustomDecisionModel(false);
      if (chosenModel) setDecisionModel(chosenModel);
      pushToast(
        `Filled Auto-Categorization with ${server.label}${chosenModel ? ` (${chosenModel})` : ""} — click Save to apply`,
      );
    } else {
      setInsightsEnabled(true);
      setInsightsProviderId(server.provider_id);
      setInsightsEndpoint(server.insights_url);
      if (server.models.length > 0) setFetchedInsightsModels(server.models);
      setCustomInsightsModel(false);
      if (chosenModel) setInsightsModel(chosenModel);
      pushToast(
        `Filled Ask Hearth Q&A with ${server.label}${chosenModel ? ` (${chosenModel})` : ""} — click Save to apply`,
      );
    }
  };

  const idPrefix = isOnboarding ? "onboarding-" : "";

  return (
    <div
      className={isOnboarding ? "card ai-config-card onboarding-ai-card" : "card ai-config-card"}
      data-testid={isOnboarding ? "onboarding-ai-setup" : "settings-ai-config"}
    >
      <div className="card-header" style={{ marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
        <div>
          {isOnboarding && (
            <span className="badge badge-local" style={{ marginBottom: 6 }}>
              <Icon name="sparkles" size={11} /> Step 2 of 3 · Recommended before importing
            </span>
          )}
          <h2 className="card-title">
            {isOnboarding ? "Set Up AI Inference" : "AI Provider Configuration"}
          </h2>
          <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
            {isOnboarding
              ? "Configure auto-categorization and Ask Hearth Q&A now so incoming bank syncs and Monarch imports are classified automatically."
              : "Pick how Hearth scores new transactions and answers questions about your ledger."}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {aiStatus && !aiStatus.shadow_profile && (
            <div
              className="ai-policy-pill"
              data-testid={isOnboarding ? "onboarding-ai-policy-card" : "external-cloud-policy-card"}
              title="Requests go directly from your Privacy Vault to the configured provider. API keys never leave your Privacy Vault."
            >
              <PrivacyBadge
                scope={
                  localOnlyOn
                    ? "blocked"
                    : externalDraftHosts.length > 0
                      ? "external_host"
                      : hasLanDraft
                        ? "on_your_network"
                        : "on_this_host"
                }
                host={externalDraftHosts.length > 0 ? externalDraftHosts.join(", ") : undefined}
              />
              <span>
                {localOnlyOn
                  ? "External Cloud Blocked"
                  : externalDraftHosts.length > 0
                    ? "Keys stay in Privacy Vault"
                    : hasLanDraft
                      ? "Local Network AI"
                      : "No Cloud AI Configured"}
              </span>
            </div>
          )}
          {isOnboarding && onSkip && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              data-testid="onboarding-skip-ai-btn"
              onClick={onSkip}
            >
              Skip for now
            </button>
          )}
        </div>
      </div>

      {aiError && (
        <div className="auth-alert" role="alert" style={{ marginBottom: 12 }}>
          {aiError}
        </div>
      )}

      <form onSubmit={(e) => void handleSaveAiConfig(e)} noValidate className="ai-config-form">
        <div className="ai-provider-grid">
          {/* Auto-Categorization (Decision AI) */}
          <section className="ai-provider-panel" aria-label="Auto-Categorization provider">
            <div className="ai-provider-head">
              <div>
                <h3 className="ai-provider-title">Auto-Categorization</h3>
                <p className="ai-provider-sub">Scores incoming transactions against your categories.</p>
              </div>
              {decisionDraftScope ? (
                <PrivacyBadge scope={decisionDraftScope.scope} host={decisionDraftScope.host} />
              ) : (
                <span className="badge chip-shared" data-privacy-scope="unconfigured">
                  Endpoint required
                </span>
              )}
            </div>

            {isAdmin ? (
              <>
                <div className="ai-preset-row" role="group" aria-label="Auto-categorization preset">
                  {DECISION_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`filter-chip ${activeDecisionPreset === preset.id ? "active" : ""}`}
                      aria-pressed={activeDecisionPreset === preset.id}
                      onClick={() => applyDecisionPreset(preset)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                {decisionMode === "off" ? (
                  <div className="ai-off-note">
                    Rules and manual triage only. Pick a preset above to enable automatic category scoring.
                  </div>
                ) : (
                  <div className="ai-fields">
                    <div className="grid-2">
                      <div className="ai-field">
                        <div className="ai-field-label-row">
                          <label htmlFor={`${idPrefix}decision-model-field`} className="section-label">
                            Model
                          </label>
                          {customDecisionModel && decisionModelOptions.length > 0 ? (
                            <button
                              type="button"
                              className="ai-fetch-btn"
                              onClick={() => setCustomDecisionModel(false)}
                            >
                              Pick from list
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="ai-fetch-btn"
                              disabled={fetchingModelsRole !== null || !decisionEndpoint.trim()}
                              onClick={() => void handleFetchModels("decision")}
                            >
                              {fetchingModelsRole === "decision"
                                ? "Fetching…"
                                : fetchedDecisionModels
                                  ? `Refresh (${fetchedDecisionModels.length})`
                                  : "Fetch models"}
                            </button>
                          )}
                        </div>
                        {!customDecisionModel && decisionModelOptions.length > 0 ? (
                          <select
                            id={`${idPrefix}decision-model-field`}
                            className="select mono"
                            value={decisionModel}
                            onChange={(e) => {
                              if (e.target.value === CUSTOM_MODEL_SENTINEL) {
                                setCustomDecisionModel(true);
                              } else {
                                setDecisionModel(e.target.value);
                              }
                            }}
                          >
                            {decisionModelOptions.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                            <option value={CUSTOM_MODEL_SENTINEL}>Custom model…</option>
                          </select>
                        ) : (
                          <input
                            id={`${idPrefix}decision-model-field`}
                            type="text"
                            className="input mono"
                            placeholder="gemini-decision-2"
                            value={decisionModel}
                            onChange={(e) => setDecisionModel(e.target.value)}
                          />
                        )}
                        {fetchingModelsRole === "decision" ? (
                          <span className="ai-model-status">Fetching live models…</span>
                        ) : decisionModelsStatus ? (
                          <span
                            className={`ai-model-status ${
                              decisionModelsStatus.kind === "error" ? "is-err" : "is-ok"
                            }`}
                          >
                            {decisionModelsStatus.text}
                          </span>
                        ) : null}
                      </div>

                      <label className="ai-field">
                        <span className="section-label">Decision API Key</span>
                        <input
                          type="password"
                          className="input mono"
                          placeholder={decisionKeyPlaceholder}
                          value={decisionApiKey}
                          onChange={(e) => setDecisionApiKey(e.target.value)}
                          autoComplete="new-password"
                        />
                      </label>
                    </div>

                    <div className="ai-slider-field">
                      <div className="ai-slider-head">
                        <label htmlFor={`${idPrefix}ai-threshold-range`} className="section-label">
                          Auto-Apply Confidence
                        </label>
                        <strong className="tabular-nums">{thresholdPct}%</strong>
                      </div>
                      <input
                        id={`${idPrefix}ai-threshold-range`}
                        type="range"
                        min="0"
                        max="100"
                        step="5"
                        value={thresholdPct}
                        onChange={(e) => setAutoApplyThreshold((Number(e.target.value) / 100).toFixed(2))}
                      />
                      <div className="ai-slider-hint">
                        Scores ≥ {thresholdPct}% apply the category automatically; lower scores stay as suggestions.
                      </div>
                    </div>

                    <details
                      className="ai-advanced"
                      open={decisionAdvancedOpen || !decisionEndpoint.trim()}
                      onToggle={(e) => setDecisionAdvancedOpen(e.currentTarget.open)}
                    >
                      <summary>
                        Connection &amp; protocol
                        {!decisionEndpoint.trim() && (
                          <span className="ai-req-tag">Endpoint URL required</span>
                        )}
                      </summary>
                      <div className="ai-advanced-body">
                        <label className="ai-field">
                          <span className="section-label">Endpoint URL</span>
                          <input
                            type="url"
                            className={`input mono ${!decisionEndpoint.trim() ? "is-required" : ""}`}
                            placeholder={decisionEndpointPlaceholder}
                            value={decisionEndpoint}
                            onChange={(e) => {
                              setDecisionEndpoint(e.target.value);
                              setDecisionCheck(null);
                            }}
                          />
                          {!decisionEndpoint.trim() ? (
                            <span className="ai-model-status is-err">
                              Paste your {decisionPresetObj?.label ?? "provider"} endpoint URL to fetch models and test connectivity.
                            </span>
                          ) : decisionMode === "jev" ? (
                            <span className="ai-model-status">
                              US-only region: <code>https://api.us.typesafe.ai/v1/systemone</code>
                            </span>
                          ) : null}
                        </label>
                        <div className="grid-2">
                          <label className="ai-field">
                            <span className="section-label">Protocol</span>
                            <select
                              className="select"
                              value={decisionMode}
                              onChange={(e) => setDecisionMode(e.target.value as DecisionRouterMode)}
                            >
                              {DECISION_MODES.map((m) => (
                                <option key={m.value} value={m.value}>
                                  {m.label}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="ai-field">
                            <span className="section-label">Provider ID</span>
                            <input
                              type="text"
                              className="input mono"
                              placeholder="local-clef"
                              value={decisionProviderId}
                              onChange={(e) => setDecisionProviderId(e.target.value)}
                            />
                          </label>
                        </div>
                      </div>
                    </details>
                  </div>
                )}
              </>
            ) : (
              aiStatus && (
                <div className="ai-readonly-meta">
                  <div>
                    <strong>{aiStatus.decision_profile.name}</strong>
                  </div>
                  <div className="mono">{aiStatus.decision_profile.model || "Disabled"}</div>
                </div>
              )
            )}

            {isAdmin && (
              <div className="ai-panel-footer">
                <div className="ai-panel-footer-row">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={testingRole !== null || decisionMode === "off"}
                    onClick={() => void handleTestProvider("decision")}
                  >
                    <Icon name="sparkles" size={12} />{" "}
                    {testingRole === "decision" ? "Testing..." : "Test Decision Provider"}
                  </button>
                  {decisionDraftScope?.scope === "external_host" && (
                    <span className="ai-trust-inline">
                      Sent directly from your Privacy Vault · key never stored in SaaS
                    </span>
                  )}
                </div>
                {renderConnectivityResult(decisionCheck)}
              </div>
            )}
          </section>

          {/* Ask Hearth Q&A (Insights AI) */}
          <section className="ai-provider-panel" aria-label="Ask Hearth Q&A provider">
            <div className="ai-provider-head">
              <div>
                <h3 className="ai-provider-title">Ask Hearth Q&amp;A</h3>
                <p className="ai-provider-sub">Answers natural-language questions about your spending.</p>
              </div>
              {insightsDraftScope ? (
                <PrivacyBadge scope={insightsDraftScope.scope} host={insightsDraftScope.host} />
              ) : (
                <span className="badge chip-shared" data-privacy-scope="unconfigured">
                  Endpoint required
                </span>
              )}
            </div>

            {isAdmin ? (
              <>
                <div className="ai-preset-row" role="group" aria-label="Ask Hearth preset">
                  {INSIGHTS_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`filter-chip ${activeInsightsPreset === preset.id ? "active" : ""}`}
                      aria-pressed={activeInsightsPreset === preset.id}
                      onClick={() => applyInsightsPreset(preset)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                <div className="ai-fields">
                  <div className="grid-2">
                    <div className="ai-field">
                      <div className="ai-field-label-row">
                        <label htmlFor={`${idPrefix}insights-model-field`} className="section-label">
                          Model
                        </label>
                        {insightsEnabled &&
                          (customInsightsModel && insightsModelOptions.length > 0 ? (
                            <button
                              type="button"
                              className="ai-fetch-btn"
                              onClick={() => setCustomInsightsModel(false)}
                            >
                              Pick from list
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="ai-fetch-btn"
                              disabled={fetchingModelsRole !== null || !insightsEndpoint.trim()}
                              onClick={() => void handleFetchModels("insights")}
                            >
                              {fetchingModelsRole === "insights"
                                ? "Fetching…"
                                : fetchedInsightsModels
                                  ? `Refresh (${fetchedInsightsModels.length})`
                                  : "Fetch models"}
                            </button>
                          ))}
                      </div>
                      {insightsEnabled && !customInsightsModel && insightsModelOptions.length > 0 ? (
                        <select
                          id={`${idPrefix}insights-model-field`}
                          className="select mono"
                          value={insightsModel}
                          onChange={(e) => {
                            if (e.target.value === CUSTOM_MODEL_SENTINEL) {
                              setCustomInsightsModel(true);
                            } else {
                              setInsightsModel(e.target.value);
                            }
                          }}
                        >
                          {insightsModelOptions.map((m) => (
                            <option key={m} value={m}>
                              {m}
                            </option>
                          ))}
                          <option value={CUSTOM_MODEL_SENTINEL}>Custom model…</option>
                        </select>
                      ) : (
                        <input
                          id={`${idPrefix}insights-model-field`}
                          type="text"
                          className="input mono"
                          placeholder={insightsEnabled ? "qwen2.5:7b-instruct" : "Built-in SQLCipher"}
                          value={insightsModel}
                          onChange={(e) => setInsightsModel(e.target.value)}
                        />
                      )}
                      {insightsEnabled &&
                        (fetchingModelsRole === "insights" ? (
                          <span className="ai-model-status">Fetching live models…</span>
                        ) : insightsModelsStatus ? (
                          <span
                            className={`ai-model-status ${
                              insightsModelsStatus.kind === "error" ? "is-err" : "is-ok"
                            }`}
                          >
                            {insightsModelsStatus.text}
                          </span>
                        ) : null)}
                    </div>

                    <label className="ai-field">
                      <span className="section-label">Insights API Key</span>
                      <input
                        type="password"
                        className="input mono"
                        placeholder={insightsKeyPlaceholder}
                        value={insightsApiKey}
                        onChange={(e) => setInsightsApiKey(e.target.value)}
                        autoComplete="new-password"
                      />
                    </label>
                  </div>

                  {!insightsEnabled && (
                    <div className="ai-off-note">
                      Using built-in local grounded answers — zero data leaves your vault. Pick an external provider above to use a custom model or API key.
                    </div>
                  )}

                  <details className="ai-advanced" open={insightsEnabled}>
                    <summary>Connection details</summary>
                    <div className="ai-advanced-body">
                      <label className="ai-inline-check">
                        <input
                          type="checkbox"
                          checked={insightsEnabled}
                          onChange={(e) => setInsightsEnabled(e.target.checked)}
                        />
                        <span>Use custom OpenAI-compatible or Ollama endpoint</span>
                      </label>
                      <label className="ai-field">
                        <span className="section-label">Endpoint URL</span>
                        <input
                          type="url"
                          className="input mono"
                          placeholder="http://127.0.0.1:11434/v1"
                          value={insightsEndpoint}
                          onChange={(e) => {
                            setInsightsEndpoint(e.target.value);
                            setInsightsCheck(null);
                          }}
                        />
                      </label>
                      <label className="ai-field">
                        <span className="section-label">Provider ID</span>
                        <input
                          type="text"
                          className="input mono"
                          placeholder="local-ollama"
                          value={insightsProviderId}
                          onChange={(e) => setInsightsProviderId(e.target.value)}
                        />
                      </label>
                    </div>
                  </details>
                </div>
              </>
            ) : (
              aiStatus && (
                <div className="ai-readonly-meta">
                  <div>
                    <strong>{aiStatus.insights_profile.name}</strong>
                  </div>
                  <div className="mono">{aiStatus.insights_profile.model || "Built-in"}</div>
                </div>
              )
            )}
            {isAdmin && (
              <div className="ai-panel-footer">
                <div className="ai-panel-footer-row">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={testingRole !== null}
                    onClick={() => void handleTestProvider("insights")}
                  >
                    <Icon name="sparkles" size={12} />{" "}
                    {testingRole === "insights" ? "Testing..." : "Test Connectivity"}
                  </button>
                  {insightsDraftScope?.scope === "external_host" && (
                    <span className="ai-trust-inline">
                      Sent directly from your Privacy Vault · key never stored in SaaS
                    </span>
                  )}
                </div>
                {renderConnectivityResult(insightsCheck)}
              </div>
            )}
          </section>
        </div>

        {aiStatus?.shadow_profile && (
          <div className="ai-shadow-strip">
            <span className="section-label">Shadow Compare</span>
            <strong>{aiStatus.shadow_profile.name}</strong>
            <code className="mono">{aiStatus.shadow_profile.model}</code>
            <PrivacyBadge
              scope={aiStatus.shadow_profile.privacy_scope}
              host={aiStatus.shadow_profile.host}
            />
          </div>
        )}

        {isAdmin && (
          <div className="ai-config-footer">
            <span className="ai-vault-note">
              <Icon name="lock" size={12} />
              {edition === "saas"
                ? "Keys & secrets stay encrypted in your Privacy Vault — never stored on the Hearth Money SaaS server or displayed."
                : "Keys & secrets stay encrypted in your local SQLCipher Privacy Vault and are never displayed."}
            </span>
            <div className="ai-config-footer-actions">
              {hasUnsavedAiChanges && (
                <span className="badge chip-shared" style={{ fontSize: 10.5 }}>
                  Unsaved changes
                </span>
              )}
              <button type="submit" className="btn btn-primary btn-sm" disabled={aiSaving}>
                {aiSaving
                  ? "Saving AI Config..."
                  : (saveLabel ?? (isOnboarding ? "Save AI & Continue →" : "Save AI Configuration"))}
              </button>
            </div>
          </div>
        )}
      </form>

      {/* Local & LAN AI Server Discovery (Admin, user-initiated only) */}
      {isAdmin && (
        <div className="ai-discovery-box" data-testid="ai-discovery-section">
          <div className="ai-discovery-head">
            <div>
              <span className="section-label">Scan Local Network</span>
              <p className="ai-provider-sub">
                {edition === "saas"
                  ? "Runs from your paired Privacy Vault (not this website) — checks Ollama (11434), LM Studio (1234), llama.cpp (8080/8081), vLLM (8000), and Clef (8787) on the vault's machine or LAN only when you click. Public hosts are never scanned."
                  : "Checks Ollama (11434), LM Studio (1234), llama.cpp (8080/8081), vLLM (8000), and Clef (8787) only when you click. Public hosts are never scanned."}
              </p>
            </div>
            <div className="ai-discovery-controls">
              <button
                type="button"
                className="btn btn-sm"
                disabled={scanningTarget !== null}
                onClick={() => void handleScanAi("local")}
              >
                <Icon name="search" size={12} />
                {scanningTarget === "local"
                  ? "Scanning…"
                  : edition === "saas"
                    ? "Scan vault host"
                    : "Scan this machine"}
              </button>
              <div className="ai-discovery-host-group">
                <input
                  type="text"
                  className="input mono ai-discovery-input"
                  placeholder="192.168.1.42 or studio.local"
                  aria-label="LAN host to scan"
                  value={scanHost}
                  onChange={(e) => setScanHost(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && scanHost.trim() && scanningTarget === null) {
                      e.preventDefault();
                      void handleScanAi("host");
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={scanningTarget !== null || !scanHost.trim()}
                  onClick={() => void handleScanAi("host")}
                >
                  {scanningTarget === "host" ? "Scanning…" : "Scan host"}
                </button>
              </div>
            </div>
          </div>

          {scanError && (
            <div className="auth-alert" role="alert" style={{ marginTop: 8 }}>
              {scanError}
            </div>
          )}

          {scanResult && (
            <div className="ai-discovery-results">
              <div className="ai-discovery-summary" role="status">
                {scanResult.servers.length > 0
                  ? `Found ${scanResult.servers.length} AI ${scanResult.servers.length === 1 ? "server" : "servers"} on ${scanResult.host}`
                  : `No AI servers responded on ${scanResult.host} (checked ${scanResult.probed.join(", ")})`}
              </div>
              {scanResult.hint && (
                <div className="auth-alert" role="status" style={{ marginTop: 8, marginBottom: 0 }}>
                  {scanResult.hint}
                </div>
              )}
              {scanResult.servers.map((srv) => (
                <div key={srv.base_url} className="ai-discovered-row">
                  <div className="ai-discovered-info">
                    <strong>{srv.label}</strong>
                    <code className="mono">{srv.base_url}</code>
                    <PrivacyBadge scope={srv.privacy_scope} />
                    <span className="mono tabular-nums ai-discovered-latency">{srv.latency_ms}ms</span>
                  </div>
                  <div className="ai-discovered-actions">
                    {srv.models.length > 0 ? (
                      <select
                        className="select mono ai-discovered-model"
                        aria-label={`Model for ${srv.label}`}
                        value={pickedModels[srv.base_url] ?? srv.models[0]}
                        onChange={(e) =>
                          setPickedModels((prev) => ({ ...prev, [srv.base_url]: e.target.value }))
                        }
                      >
                        {srv.models.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        className="input mono ai-discovered-model"
                        placeholder="Model ID"
                        value={pickedModels[srv.base_url] ?? ""}
                        onChange={(e) =>
                          setPickedModels((prev) => ({ ...prev, [srv.base_url]: e.target.value }))
                        }
                      />
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => applyDiscoveredServer(srv, "decision")}
                    >
                      Use for Categorization
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => applyDiscoveredServer(srv, "insights")}
                    >
                      Use for Ask Hearth
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
