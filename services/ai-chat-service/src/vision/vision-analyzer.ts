import { generateText } from 'ai';
import type { LanguageModelV4 } from '@ai-sdk/provider';
import type { DOMSnapshotResponse } from '@nebula-link-evo/shared';
import { getModelRunContext, withModelAttempt } from '../admin/usage-instrumentation.js';
import type { VisionConfig } from './types.js';
import type { VisionMatchResult, VisionPageAnalysis } from './types.js';
import { VisionAnalysisError } from './errors.js';
import { isEligibleModelFailover } from '../admin/model-failover.js';
import {
  buildAnalyzePagePrompt,
  buildElementsContext,
  buildFindingPrompt,
} from './element-finding.js';

export interface VisionModelRoute {
  model: LanguageModelV4;
  provider: string;
  modelId: string;
  config: VisionConfig;
}

export type VisionModelResolver = (
  revisionId?: number
) => VisionModelRoute | Promise<VisionModelRoute>;

export class VisionAnalyzer {
  private model: LanguageModelV4 | VisionModelResolver;
  private config?: VisionConfig;
  private modelIdentity?: { provider: string; modelId: string };

  constructor(
    model: LanguageModelV4 | VisionModelResolver,
    config?: VisionConfig,
    modelIdentity?: { provider: string; modelId: string }
  ) {
    this.model = model;
    this.config = config;
    this.modelIdentity = modelIdentity;
  }

  getConfig(): VisionConfig {
    if (!this.config) throw new Error('Vision config is revision-scoped');
    return this.config;
  }

  async resolveTarget(
    snapshot: DOMSnapshotResponse,
    description: string,
    revisionId?: number,
    signal?: AbortSignal
  ): Promise<VisionMatchResult> {
    const elementsContext = buildElementsContext(snapshot.elements_map);
    const prompt = buildFindingPrompt(elementsContext, description);
    const parsed = await this.generateJson(
      snapshot,
      prompt,
      normalizeTargetResult,
      revisionId,
      signal
    );
    if (parsed.nebula_id !== null && !(parsed.nebula_id in snapshot.elements_map)) {
      return {
        nebula_id: null,
        confidence: 0,
        ambiguous: true,
        reasoning: `Vision model returned invalid nebula_id "${parsed.nebula_id}"`,
      };
    }
    return parsed;
  }

  async analyzePage(
    snapshot: DOMSnapshotResponse,
    objective?: string,
    revisionId?: number,
    signal?: AbortSignal
  ): Promise<VisionPageAnalysis> {
    const elementsContext = buildElementsContext(snapshot.elements_map);
    return this.generateJson(
      snapshot,
      buildAnalyzePagePrompt(elementsContext, objective),
      normalizePageAnalysis,
      revisionId,
      signal
    );
  }

  private async generateJson<T>(
    snapshot: DOMSnapshotResponse,
    prompt: string,
    normalize: (value: unknown) => T,
    revisionId?: number,
    signal?: AbortSignal
  ): Promise<T> {
    const context = getModelRunContext();
    const route = await this.resolveRoute(revisionId ?? context?.configRevision);
    const config = route.config;

    try {
      const generate = () =>
        generateText({
          model: route.model,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'image', image: snapshot.annotated_screenshot_base64 },
                { type: 'text', text: prompt },
              ],
            },
          ],
          maxOutputTokens: config.maxTokens,
          temperature: config.temperature,
          maxRetries: 0,
          abortSignal: combineAbortSignals(signal, AbortSignal.timeout(config.timeoutMs)),
        });

      const result = context
        ? await withModelAttempt(
            context.store,
            {
              provider: route.provider,
              model: route.modelId,
              role: 'vision',
              source: 'vision',
            },
            generate
          )
        : await generate();

      return normalize(this.parseResponse(result.text));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isTimeout = isEligibleModelFailover(error) && isTimeoutError(error);
      throw new VisionAnalysisError(
        isTimeout
          ? { code: 'VISION_TIMEOUT', message, retryable: true }
          : {
              code: 'VISION_ERROR',
              message,
              retryable: isEligibleModelFailover(error),
            }
      );
    }
  }

  private resolveRoute(revisionId?: number): VisionModelRoute | Promise<VisionModelRoute> {
    if (typeof this.model === 'function') {
      if (revisionId === undefined) {
        throw new Error('A pinned configuration revision is required for Vision');
      }
      return this.model(revisionId);
    }
    if (!this.config) throw new Error('Vision config is unavailable');
    return {
      model: this.model,
      provider: this.modelIdentity?.provider ?? 'unknown',
      modelId: this.modelIdentity?.modelId ?? 'unknown',
      config: this.config,
    };
  }

  private parseResponse(text: string): unknown {
    if (!text || !text.trim()) {
      throw new Error('Empty response from vision model');
    }

    try {
      const parsed: unknown = JSON.parse(text);
      return parsed;
    } catch {
      // not pure JSON
    }

    const codeBlockMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (codeBlockMatch) {
      try {
        const parsed: unknown = JSON.parse(codeBlockMatch[1].trim());
        return parsed;
      } catch {
        // code block content not valid JSON
      }
    }

    const braceMatch = text.match(/\{[\s\S]*\}/);
    if (braceMatch) {
      try {
        const parsed: unknown = JSON.parse(braceMatch[0]);
        return parsed;
      } catch {
        // embedded JSON not valid
      }
    }

    throw new Error('Failed to parse vision response');
  }
}

function combineAbortSignals(signal: AbortSignal | undefined, timeout: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as Record<string, unknown>;
  if (record.name === 'TimeoutError') return true;
  const code = typeof record.code === 'string' ? record.code : '';
  if (/(?:^|_)TIMEOUT$/iu.test(code)) return true;
  if (record.cause && typeof record.cause === 'object') return isTimeoutError(record.cause);
  return false;
}

function normalizeTargetResult(value: unknown): VisionMatchResult {
  if (typeof value !== 'object' || value === null) {
    return {
      nebula_id: null,
      confidence: 0,
      ambiguous: true,
      reasoning: 'Vision response is not a JSON object',
    };
  }

  const obj = value as Record<string, unknown>;

  return {
    nebula_id:
      obj.nebula_id === null || typeof obj.nebula_id === 'string'
        ? (obj.nebula_id as string | null)
        : null,
    confidence:
      typeof obj.confidence === 'number' &&
      Number.isFinite(obj.confidence) &&
      obj.confidence >= 0 &&
      obj.confidence <= 1
        ? obj.confidence
        : 0,
    ambiguous: obj.ambiguous === false ? false : true,
    reasoning: typeof obj.reasoning === 'string' ? obj.reasoning : 'No reasoning provided',
  };
}

function normalizePageAnalysis(value: unknown): VisionPageAnalysis {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Vision page analysis is not an object');
  }
  const record = value as Record<string, unknown>;
  const notable = Array.isArray(record.notable_elements)
    ? record.notable_elements.flatMap((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
        const element = item as Record<string, unknown>;
        return typeof element.nebula_id === 'string' && typeof element.description === 'string'
          ? [
              {
                nebula_id: element.nebula_id,
                description: element.description,
                confidence: typeof element.confidence === 'number' ? element.confidence : 0,
              },
            ]
          : [];
      })
    : [];
  return {
    summary: typeof record.summary === 'string' ? record.summary : '',
    notable_elements: notable,
    risks: Array.isArray(record.risks)
      ? record.risks.filter((item): item is string => typeof item === 'string')
      : [],
    reasoning: typeof record.reasoning === 'string' ? record.reasoning : '',
  };
}
