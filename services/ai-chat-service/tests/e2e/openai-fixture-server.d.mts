export interface OpenAiFixtureCompletion {
  message: { content?: string; tool_calls?: Array<Record<string, unknown>> };
  finishReason?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

export function startOpenAiFixture(options: {
  credentials: Record<string, string>;
  complete: (
    body: Record<string, unknown>,
    owner: string
  ) => Promise<OpenAiFixtureCompletion> | OpenAiFixtureCompletion;
  onAuthorizedRequest?: (owner: string) => void;
  onUnauthorizedRequest?: (details: { hasAuthorizationHeader: boolean }) => void;
  getState?: () => Record<string, unknown>;
}): Promise<{ baseUrl: string; stateUrl: string; close: () => Promise<void> }>;
