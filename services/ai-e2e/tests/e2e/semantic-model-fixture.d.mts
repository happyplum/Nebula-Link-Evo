export declare function semanticJourneyCompletion(
  body: Record<string, unknown>,
  journeyPlanPath: string
): Promise<{
  message: Record<string, unknown>;
  finishReason: 'tool_calls';
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}>;
