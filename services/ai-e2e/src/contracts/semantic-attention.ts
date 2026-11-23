import { Type, type Static } from '@sinclair/typebox';

export const SemanticAttentionItemSchema = Type.Object(
  {
    id: Type.String(),
    kind: Type.Union([Type.Literal('failed_run'), Type.Literal('open_decision')]),
    contextType: Type.Union([Type.Literal('run'), Type.Literal('authoring')]),
    contextId: Type.String(),
    decisionId: Type.Optional(Type.String()),
    projectId: Type.String(),
    projectName: Type.String(),
    businessVersionId: Type.Optional(Type.String()),
    title: Type.String(),
    status: Type.String(),
    category: Type.Optional(Type.String()),
    question: Type.Optional(Type.String()),
    createdAt: Type.String(),
    workspaceUrl: Type.String(),
    modelCallsUrl: Type.String(),
  },
  { additionalProperties: false }
);

export const SemanticAttentionPageSchema = Type.Object(
  {
    items: Type.Array(SemanticAttentionItemSchema),
    total: Type.Integer({ minimum: 0 }),
    limit: Type.Integer({ minimum: 1 }),
    offset: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false }
);

export type SemanticAttentionItemV1 = Static<typeof SemanticAttentionItemSchema>;
export type SemanticAttentionPageV1 = Static<typeof SemanticAttentionPageSchema>;
