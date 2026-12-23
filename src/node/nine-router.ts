import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { NineRouterClient, type NineRouterConfig } from "../core/index.js";

export function loadLocalEnv(path = ".env"): void {
  if (existsSync(path)) loadEnvFile(path);
}

export function nineRouterConfig(env: NodeJS.ProcessEnv = process.env): NineRouterConfig {
  const timestamps = env.NINE_ROUTER_STT_TIMESTAMPS?.trim();
  if (timestamps && !["auto", "segments", "chunk"].includes(timestamps))
    throw new Error("NINE_ROUTER_STT_TIMESTAMPS must be auto, segments or chunk");
  return {
    baseUrl: env.NINE_ROUTER_BASE_URL?.trim() || "http://localhost:20128/v1",
    apiKey: env.NINE_ROUTER_API_KEY?.trim() || undefined,
    sttModel: env.NINE_ROUTER_STT_MODEL?.trim() || undefined,
    llmModel: env.NINE_ROUTER_LLM_MODEL?.trim() || undefined,
    ttsModel: env.NINE_ROUTER_TTS_MODEL?.trim() || undefined,
    sttTimestamps: (timestamps || "auto") as NineRouterConfig["sttTimestamps"]
  };
}

export function createNineRouterFromEnv(requirements: { stt: boolean; llm: boolean; tts: boolean }, signal: AbortSignal) {
  loadLocalEnv();
  return new NineRouterClient(nineRouterConfig()).createProviders(requirements, signal);
}
