import { DefaultExecutor } from "./default.js";
import { AutoClawExecutor } from "./autoclaw.js";
import { CodexExecutor } from "./codex.js";
import { GlmExecutor } from "./glm.js";
import { WorkBuddyExecutor, WorkBuddyAiExecutor } from "./workbuddy.js";
import { KiroExecutor } from "./kiro.js";
import { OpenCodeExecutor } from "./opencode.js";
import { OpenCodeGoExecutor } from "./opencode-go.js";
import { OpenCodeZenExecutor } from "./opencode-zen.js";

// Providers with custom protocols or upstream request requirements use their
// specialized executor; OpenAI-compatible providers use DefaultExecutor.
const executors = {
  autoclaw: new AutoClawExecutor(),
  codex: new CodexExecutor(),
  glm: new GlmExecutor(),
  workbuddy: new WorkBuddyExecutor(),
  "workbuddy-ai": new WorkBuddyAiExecutor(),
  kiro: new KiroExecutor(),
  opencode: new OpenCodeExecutor(),
  "opencode-go": new OpenCodeGoExecutor(),
  "opencode-zen": new OpenCodeZenExecutor(),
};

const defaultCache = new Map();

export function getExecutor(provider) {
  if (Object.prototype.hasOwnProperty.call(executors, provider)) return executors[provider];
  if (!defaultCache.has(provider)) defaultCache.set(provider, new DefaultExecutor(provider));
  return defaultCache.get(provider);
}

export function hasSpecializedExecutor(provider) {
  return Object.prototype.hasOwnProperty.call(executors, provider);
}

export { BaseExecutor } from "./base.js";
export { DefaultExecutor } from "./default.js";
export { AutoClawExecutor } from "./autoclaw.js";
export { CodexExecutor } from "./codex.js";
export { GlmExecutor } from "./glm.js";
export { WorkBuddyExecutor, WorkBuddyAiExecutor } from "./workbuddy.js";
export { KiroExecutor } from "./kiro.js";
export { OpenCodeExecutor } from "./opencode.js";
export { OpenCodeGoExecutor } from "./opencode-go.js";
export { OpenCodeZenExecutor } from "./opencode-zen.js";
