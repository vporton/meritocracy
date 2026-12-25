import type { ReasoningEffort } from 'openai/resources';
import { openai } from '../openai.js';
import { isConfigValueTrue } from '../utils.js';
import { AssessmentModel } from './assessment.js';

export function createResearchModel() {
  return new AssessmentModel((payload, signal) =>
    openai.responses.create(payload, { signal, maxRetries: 0 }), {
    model: process.env.OPENAI_MODEL || 'gpt-5',
    reasoning: isConfigValueTrue(process.env.OPENAI_NO_REASONING) ? null : {
      effort: (process.env.OPENAI_OVERRIDE_REASONING_EFFORT || 'medium') as ReasoningEffort,
    },
    webCalls: Math.min(12, Math.max(1, Number.parseInt(process.env.OPENAI_OVERRIDE_MAX_TOOL_CALLS ?? '', 10) || 8)),
    fake: isConfigValueTrue(process.env.OPEN_AI_FAKE),
  });
}
