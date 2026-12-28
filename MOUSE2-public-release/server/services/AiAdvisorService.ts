// Optional AI operations brief from a local Ollama server.
//
// Off by default. Settings (category "ai", edited in the Operations panel):
// ai_enabled, ai_provider (only "ollama"), ai_base_url, ai_model, ai_temperature.
// The prompt holds counts, aircraft and battery names and maintenance titles;
// customer and pilot contact details are never sent.
import { storage } from "../storage.js";
import {
  isMaintenanceDue,
  type AiAssistantStatus,
  type AiOperationsInsight,
  type OpsAircraft,
  type OpsBattery,
  type OpsCustomer,
  type OpsMaintenanceRecord,
  type OperationsSummary,
} from "@shared/schema";

export type AiConfig = {
  enabled: boolean;
  provider: string;
  baseUrl: string;
  model: string;
  temperature: number;
};

export const DEFAULT_AI_CONFIG: AiConfig = {
  enabled: false,
  provider: "ollama",
  baseUrl: "http://127.0.0.1:11434",
  model: "llama3.1:8b-instruct-q4_K_M",
  temperature: 0.3,
};

const STATUS_TIMEOUT_MS = 3_000;
const GENERATE_TIMEOUT_MS = Number(process.env.MOUSE_AI_TIMEOUT_MS) > 0 ? Number(process.env.MOUSE_AI_TIMEOUT_MS) : 120_000;

export interface OperationsBriefInput {
  summary: OperationsSummary;
  customers: OpsCustomer[];
  aircraft: OpsAircraft[];
  batteries: OpsBattery[];
  maintenance: OpsMaintenanceRecord[];
  recentMissionNames: string[];
}

function boolFromUnknown(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return ["1", "true", "yes", "on"].includes(value.toLowerCase());
  return fallback;
}

function numberFromUnknown(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * The server fetches this URL, so it must be plain http(s) and must not point
 * at link-local or cloud metadata addresses. Returns an error text, or null.
 */
export function aiBaseUrlProblem(baseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return "AI base URL is not a valid URL";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "AI base URL must use http or https";
  if (url.username || url.password) return "AI base URL must not contain credentials";
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (/^169\.254\./.test(host) || host.startsWith("fe80:") || host === "metadata.google.internal" || host === "metadata") {
    return "AI base URL must not point at a link-local or metadata address";
  }
  return null;
}

/** The AI brief is switched off or misconfigured (a setup problem, not a service failure). */
export class AiNotConfiguredError extends Error {}

export class AiAdvisorService {
  async getConfig(): Promise<AiConfig> {
    const settings = await storage.getSettingsByCategory("ai");
    const valueByKey = new Map(settings.map((entry) => [entry.key, entry.value]));
    return {
      enabled: boolFromUnknown(valueByKey.get("ai_enabled"), DEFAULT_AI_CONFIG.enabled),
      provider: String(valueByKey.get("ai_provider") || DEFAULT_AI_CONFIG.provider),
      baseUrl: String(valueByKey.get("ai_base_url") || DEFAULT_AI_CONFIG.baseUrl).replace(/\/+$/, ""),
      model: String(valueByKey.get("ai_model") || DEFAULT_AI_CONFIG.model),
      temperature: numberFromUnknown(valueByKey.get("ai_temperature"), DEFAULT_AI_CONFIG.temperature),
    };
  }

  /** Why a brief cannot be generated with this config, or null when it can be tried. */
  private configProblem(config: AiConfig): string | null {
    if (!config.enabled) return "AI assistant is disabled";
    if (config.provider !== "ollama") return `Unsupported AI provider: ${config.provider}`;
    return aiBaseUrlProblem(config.baseUrl);
  }

  async getStatus(): Promise<AiAssistantStatus> {
    const config = await this.getConfig();
    const base = {
      provider: config.provider,
      enabled: config.enabled,
      baseUrl: config.baseUrl,
      configuredModel: config.model,
    };
    if (!config.enabled) return { ...base, status: "disabled", modelAvailable: false };
    const problem = this.configProblem(config);
    if (problem) return { ...base, status: "error", modelAvailable: false, error: problem };

    try {
      const response = await fetch(`${config.baseUrl}/api/tags`, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`Ollama tags request failed (${response.status})`);
      const data = (await response.json()) as { models?: Array<{ name?: string }> };
      const models = Array.isArray(data.models) ? data.models.map((model) => String(model.name || "")).filter(Boolean) : [];
      return {
        ...base,
        status: "online",
        availableModels: models,
        modelAvailable: models.some((model) => model === config.model || model.startsWith(`${config.model}:`)),
      };
    } catch (error: any) {
      const message = error?.name === "TimeoutError" ? "AI service did not answer within 3 s" : error?.message || "AI service offline";
      return { ...base, status: "offline", modelAvailable: false, error: message };
    }
  }

  buildOperationsPrompt(input: OperationsBriefInput): string {
    const dueMaintenance = input.maintenance.filter((item) => isMaintenanceDue(item));
    const activeAircraft = input.aircraft.filter((item) => item.status === "active");
    const weakBatteries = input.batteries.filter((item) => item.healthPercent < 85 || item.status === "service");
    const vipCustomers = input.customers.filter((item) => item.status === "vip");

    return [
      "You are an operations analyst for a drone command platform.",
      "Generate a concise operational brief with these sections: Readiness, Risks, Recommendations, Next Priorities.",
      "Use only the provided data. Do not invent facts.",
      "",
      `Customers: ${input.summary.customerCount} total (${vipCustomers.length} VIP)`,
      `Aircraft: ${input.summary.activeAircraft} active of ${input.aircraft.length} total`,
      `Batteries: ${input.summary.readyBatteries} ready of ${input.batteries.length} total`,
      `Maintenance due: ${input.summary.dueMaintenance}`,
      `Mission count: ${input.summary.missionCount}`,
      `Completed flight sessions: ${input.summary.completedFlightSessions}`,
      `Total flight hours: ${input.summary.totalFlightHours}`,
      "",
      `Active aircraft list: ${activeAircraft.map((item) => `${item.name} (${item.model})`).join(", ") || "none"}`,
      `Weak/service batteries: ${weakBatteries.map((item) => `${item.label} ${item.healthPercent}% ${item.status}`).join(", ") || "none"}`,
      `Due maintenance items: ${dueMaintenance.map((item) => `${item.title} [${item.priority}]`).join(", ") || "none"}`,
      `Recent missions: ${input.recentMissionNames.join(", ") || "none"}`,
      "",
      "Return plain text.",
    ].join("\n");
  }

  async generateOperationsInsight(input: OperationsBriefInput): Promise<AiOperationsInsight> {
    const config = await this.getConfig();
    const problem = this.configProblem(config);
    if (problem) throw new AiNotConfiguredError(problem);

    let response: Response;
    try {
      response = await fetch(`${config.baseUrl}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(GENERATE_TIMEOUT_MS),
        body: JSON.stringify({
          model: config.model,
          prompt: this.buildOperationsPrompt(input),
          stream: false,
          options: { temperature: config.temperature, num_predict: 600, num_ctx: 4096 },
        }),
      });
    } catch (error: any) {
      if (error?.name === "TimeoutError") throw new Error(`AI generation took longer than ${Math.round(GENERATE_TIMEOUT_MS / 1000)} s`);
      throw new Error(`AI service unreachable: ${error?.message || "network error"}`);
    }
    if (!response.ok) throw new Error(`AI generation failed (${response.status})`);

    const data = (await response.json()) as { response?: string };
    const narrative = String(data.response || "").trim();
    if (!narrative) throw new Error("AI returned an empty response");

    return { narrative, generatedAt: new Date().toISOString(), source: `${config.provider}:${config.model}` };
  }
}

export const aiAdvisorService = new AiAdvisorService();
