import { readFile } from 'node:fs/promises';
import { buildBootstrapAuthoringOutput } from './semantic-authoring-fixture.mjs';

const TASK_INPUT_SCHEMAS = new Set([
  'nebula.ai-e2e.authoring-task-input/1.0',
  'nebula.ai-e2e.authoring-verification-input/1.0',
  'nebula.ai-e2e.page-task-input/1.0',
]);

export async function semanticJourneyCompletion(body, journeyPlanPath) {
  const input = findTaskInput(body.messages);
  if (!input) throw new Error('Semantic journey Agent input was not found');
  const plan = JSON.parse(await readFile(journeyPlanPath, 'utf8'));
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const toolResults = messages.filter((message) => isRecord(message) && message.role === 'tool');
  const isAuthoring = input.schema === 'nebula.ai-e2e.authoring-task-input/1.0';
  const isVerification = input.schema === 'nebula.ai-e2e.authoring-verification-input/1.0';
  const isFormalRun = input.schema === 'nebula.ai-e2e.page-task-input/1.0';
  const shouldExecute =
    isAuthoring || isVerification || (isFormalRun && plan.formalResult !== 'outcome_unknown');
  const authorizedSteps = Array.isArray(input.authorizedSteps)
    ? input.authorizedSteps.filter(isRecord)
    : [];
  const authorizedStep = authorizedSteps[toolResults.length];
  const stepId =
    authorizedStep?.stepId ??
    (isAuthoring
      ? 'observe-current-page'
      : isVerification
        ? 'verify-current-page'
        : 'script-observe');
  const expectedToolCalls = authorizedSteps.length || 1;
  const call =
    shouldExecute && toolResults.length < expectedToolCalls
      ? { name: 'nebula__browser_control__operation_execute', args: { stepId } }
      : {
          name: 'submit_result',
          args: {
            result: isAuthoring
              ? (plan.authoringOutput ?? buildBootstrapAuthoringOutput(input))
              : {
                  result: isFormalRun ? plan.formalResult : 'succeeded',
                  reasonClass:
                    isFormalRun && plan.formalResult === 'outcome_unknown'
                      ? 'connection_lost_after_dispatch'
                      : 'acceptance_passed',
                  summary:
                    isFormalRun && plan.formalResult === 'outcome_unknown'
                      ? 'The browser outcome cannot be proven'
                      : 'Semantic browser verification passed',
                  ...(isFormalRun ? { confirmedOutputsJson: '{}' } : {}),
                },
          },
        };
  return {
    message: {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: `semantic-${Date.now()}-${toolResults.length}`,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        },
      ],
    },
    finishReason: 'tool_calls',
    usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
  };
}

function findTaskInput(value) {
  if (typeof value === 'string') {
    try {
      return findTaskInput(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(value)) {
    for (const child of value) {
      const found = findTaskInput(child);
      if (found) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (typeof value.schema === 'string' && TASK_INPUT_SCHEMAS.has(value.schema)) return value;
  for (const child of Object.values(value)) {
    const found = findTaskInput(child);
    if (found) return found;
  }
  return undefined;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
