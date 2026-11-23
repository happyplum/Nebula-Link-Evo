import { createServer } from 'node:http';

/**
 * Starts a loopback-only OpenAI-compatible endpoint for isolated service E2E.
 * `complete` returns `{ message, finishReason, usage }` for one chat request.
 */
export async function startOpenAiFixture({
  credentials,
  complete,
  onAuthorizedRequest,
  onUnauthorizedRequest,
  getState,
}) {
  const keyOwners = new Map(Object.entries(credentials));
  let requestCount = 0;
  let unauthorizedRequestCount = 0;
  const server = createServer((request, response) => {
    if (request.url === '/__e2e/state') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ requestCount, unauthorizedRequestCount, ...(getState?.() ?? {}) })
      );
      return;
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    requestCount += 1;
    const owner = keyOwners.get(request.headers.authorization?.replace(/^Bearer\s+/u, ''));
    if (!owner) {
      unauthorizedRequestCount += 1;
      onUnauthorizedRequest?.({ hasAuthorizationHeader: Boolean(request.headers.authorization) });
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Invalid local E2E credential' } }));
      request.resume();
      return;
    }
    void readJson(request)
      .then(async (body) => {
        onAuthorizedRequest?.(owner);
        const result = await complete(body, owner);
        if (response.destroyed) return;
        const id = `fixture-${requestCount}`;
        const usage = result.usage ?? { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const finishReason = result.finishReason ?? 'stop';
        const message = result.message ?? { role: 'assistant', content: '' };
        if (body.stream === true) {
          response.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          response.write(
            `data: ${JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created: 1,
              model: 'fixture',
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', ...chunkMessage(message) },
                  finish_reason: null,
                },
              ],
            })}\n\n`
          );
          response.write(
            `data: ${JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created: 1,
              model: 'fixture',
              choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
            })}\n\n`
          );
          response.write(
            `data: ${JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created: 1,
              model: 'fixture',
              choices: [],
              usage,
            })}\n\n`
          );
          response.end('data: [DONE]\n\n');
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id,
            object: 'chat.completion',
            created: 1,
            model: 'fixture',
            choices: [
              { index: 0, message: { role: 'assistant', ...message }, finish_reason: finishReason },
            ],
            usage,
          })
        );
      })
      .catch(() => {
        if (!response.headersSent) response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Invalid local E2E request' } }));
      });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Could not start OpenAI fixture server');
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl: `${origin}/v1`,
    stateUrl: `${origin}/__e2e/state`,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      ),
  };
}

function chunkMessage(message) {
  if (!message.tool_calls) return { content: message.content ?? '' };
  return {
    tool_calls: message.tool_calls.map((tool, index) => ({ index, ...tool })),
  };
}

async function readJson(request) {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  return JSON.parse(raw || '{}');
}
