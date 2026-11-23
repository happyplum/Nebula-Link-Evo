/**
 * Chat Routes - Unified entry point
 * Registers all chat sub-plugins with appropriate prefixes
 */
import { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import sessionRoutes from './chat-sessions.js';
import controlRoutes from './chat-control.js';
import streamRoutes from './chat-stream.js';
import connectivityTestRoutes from './chat-connectivity-test.js';
import type { GatewayConfigStore } from '../../admin/config-store.js';
import type { CredentialVault } from '../../admin/credential-vault.js';
import type { AdminRuntimePort } from '../../admin/routes.js';
import type { GatewayUsageStore } from '../../admin/usage-store.js';

interface ChatRoutesOptions {
  configStore: GatewayConfigStore;
  credentialVault: CredentialVault;
  runtime: AdminRuntimePort;
  usageStore: GatewayUsageStore;
}

const chatRoutes: FastifyPluginAsyncTypebox<ChatRoutesOptions> = async (fastify, options) => {
  // Register session routes at /sessions prefix
  // Routes: GET /, GET /:id, POST /:id/messages
  await fastify.register(sessionRoutes, { prefix: '/sessions' });

  // Register control routes at /sessions prefix (for /sessions/:id/{pause,resume,cancel,interrupt})
  // Routes: POST /:id/interrupt, POST /:id/cancel, POST /:id/pause, POST /:id/resume
  //         GET /:id/status, GET /:id/operations
  await fastify.register(controlRoutes, { prefix: '/sessions' });

  // Register stream routes at /sessions prefix (for /sessions/:id/stream)
  // Route: GET /:id/stream
  await fastify.register(streamRoutes, { prefix: '/sessions' });

  // Register connectivity test route (no prefix - direct at /connectivity-test)
  // Route: POST /connectivity-test
  await fastify.register(connectivityTestRoutes, options);
};

export default chatRoutes;
