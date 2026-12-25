import { AsyncLocalStorage } from 'node:async_hooks';

// Take one snapshot for the operation, including async model and tool calls.
const botOptions = new AsyncLocalStorage();
const releasedFeatures = new Set([
  "QQA_R651_ISOLATED_CANDIDATE",
  "QQA_R651_TASK_RELEVANCE",
  "QQA_R651_VERIFIED_LOOKUP",
  "QQA_Q5_ISOLATED_CANDIDATE",
  "QQA_R651_MEMORY_FOLLOWUP_BUDGET",
  "QQA_R651_SEARCH_SOURCE_PREVIEW",
  "QQA_R651_NEIGHBOR_SOURCE_PREVIEW",
  "QQA_R651_RECALL_TURN_INTENT",
  "QQA_R656_CLOUD_EMPTY_RETRY",
  "QQA_R657_ACTION_CONSTRAINTS",
  "QQA_R660_PRIOR_COMMITMENT",
  "QQA_R661_DEADLINE_EVIDENCE",
  "QQA_R665_EXPLICIT_EVIDENCE",
  "QQA_R668_ANCHORED_DECISION",
  "QQA_R669_EXPERIENCE",
  "QQA_R671_NONSTREAM_FINAL",
  "QQA_R672_RESERVE_FINAL_OUTPUT",
  "QQA_R673_RETRY_TRUNCATED_FINAL",
  "QQA_R682_DUE_REMINDER",
  "QQA_R686_CONVERSATION_FOCUS",
  "QQA_R696_OWNER_PROMISE",
  "QQA_R697_CONFIRMED_DUE_PLAN"
]);

export function withBotMemory(bot, operation) {
  return botOptions.run(bot?.memoryEngine?.enhanced === true, operation);
}

export function memoryFeature(flag) {
  return botOptions.getStore() === true && releasedFeatures.has(flag);
}
