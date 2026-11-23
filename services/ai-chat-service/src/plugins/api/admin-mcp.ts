import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  McpAdminError,
  McpAdminService,
  type CreateManagedMcpInput,
} from '../../admin/mcp-admin.js';

export interface McpAdminRouteOptions {
  service: McpAdminService;
  assertLocalAdmin(request: FastifyRequest): Promise<void> | void;
}

const ToolSchema = Type.Object(
  {
    name: Type.String(),
    description: Type.Optional(Type.String()),
    inputSchema: Type.Record(Type.String(), Type.Unknown()),
  },
  { additionalProperties: false }
);

const ServerSchema = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    url: Type.String(),
    status: Type.Union([
      Type.Literal('disabled'),
      Type.Literal('disabled_pending_restart'),
      Type.Literal('draft'),
      Type.Literal('discovered'),
      Type.Literal('pending_restart'),
      Type.Literal('active'),
      Type.Literal('quarantined'),
    ]),
    tools: Type.Array(ToolSchema),
    discoveredSha256: Type.Optional(Type.String()),
    approvedSha256: Type.Optional(Type.String()),
    pendingRestart: Type.Boolean(),
    credentialConfigured: Type.Boolean(),
    credentialStatus: Type.Union([
      Type.Literal('available'),
      Type.Literal('missing'),
      Type.Literal('unavailable'),
      Type.Literal('origin_mismatch'),
      Type.Literal('revoked'),
      Type.Literal('unconfigured'),
    ]),
  },
  { additionalProperties: false }
);

const CreateBodySchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 32 }),
    url: Type.String({ minLength: 1, maxLength: 2048 }),
    credential: Type.Optional(
      Type.Object(
        {
          headerName: Type.String({ minLength: 1, maxLength: 128 }),
          value: Type.String({ minLength: 1, maxLength: 16_384 }),
        },
        { additionalProperties: false }
      )
    ),
  },
  { additionalProperties: false }
);

const IdParamsSchema = Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }) });
const ApproveBodySchema = Type.Object({
  discoverySha256: Type.String({ minLength: 64, maxLength: 64 }),
});

export const mcpAdminRoutes: FastifyPluginAsyncTypebox<McpAdminRouteOptions> = async (
  fastify,
  options
) => {
  fastify.get(
    '/',
    { schema: { response: { 200: Type.Object({ servers: Type.Array(ServerSchema) }) } } },
    async (request) => {
      await options.assertLocalAdmin(request);
      return { servers: options.service.list() };
    }
  );

  fastify.post(
    '/',
    {
      schema: {
        body: CreateBodySchema,
        response: { 201: Type.Object({ server: ServerSchema }) },
      },
    },
    async (request, reply) => {
      await options.assertLocalAdmin(request);
      try {
        const server = options.service.create(request.body as CreateManagedMcpInput);
        return reply.code(201).send({ server });
      } catch (error) {
        return sendAdminError(reply, error);
      }
    }
  );

  fastify.post(
    '/:id/discover',
    {
      schema: {
        params: IdParamsSchema,
        response: { 200: Type.Object({ server: ServerSchema }) },
      },
    },
    async (request, reply) => {
      await options.assertLocalAdmin(request);
      try {
        const server = await options.service.discover(request.params.id);
        return { server };
      } catch (error) {
        return sendAdminError(reply, error);
      }
    }
  );

  fastify.post(
    '/:id/approve',
    {
      schema: {
        params: IdParamsSchema,
        body: ApproveBodySchema,
        response: { 200: Type.Object({ server: ServerSchema }) },
      },
    },
    async (request, reply) => {
      await options.assertLocalAdmin(request);
      try {
        return { server: options.service.approve(request.params.id, request.body.discoverySha256) };
      } catch (error) {
        return sendAdminError(reply, error);
      }
    }
  );

  fastify.delete(
    '/:id',
    {
      schema: {
        params: IdParamsSchema,
        response: { 200: Type.Object({ server: ServerSchema }) },
      },
    },
    async (request, reply) => {
      await options.assertLocalAdmin(request);
      try {
        return { server: options.service.disable(request.params.id) };
      } catch (error) {
        return sendAdminError(reply, error);
      }
    }
  );
};

function sendAdminError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof McpAdminError) {
    const status =
      error.code === 'MCP_SERVER_NOT_FOUND'
        ? 404
        : error.code === 'MCP_DISCOVERY_FAILED'
          ? 502
          : error.code === 'MCP_TOOLS_CHANGED'
            ? 409
            : 400;
    return reply.code(status).send({ error: error.message, code: error.code });
  }
  return reply.code(500).send({ error: 'MCP management request failed', code: 'MCP_ADMIN_ERROR' });
}
