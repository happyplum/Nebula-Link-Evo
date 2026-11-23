import Fastify, { type FastifyInstance } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { up as up014 } from '../../../database/migrations/014-semantic-asset-foundation.js';
import { up as up015 } from '../../../database/migrations/015-semantic-asset-governance.js';
import { up as up016 } from '../../../database/migrations/016-semantic-workflow-foundation.js';
import { up as up017 } from '../../../database/migrations/017-semantic-evidence-integration-foundation.js';
import { up as up018 } from '../../../database/migrations/018-authoring-amendments.js';
import { BusinessVersionRepository } from '../../../database/repositories/business-version-repository.js';
import { SemanticQueryRepository } from '../../../database/repositories/semantic-query-repository.js';
import { SemanticWorkflowRepository } from '../../../database/repositories/semantic-workflow-repository.js';
import { SemanticQueryService } from '../../../services/semantic-query-service.js';
import { SemanticControlEventHub } from '../../../services/semantic-control-event-hub.js';
import errorHandlerPlugin from '../../plugins/error-handler.js';
import semanticControlRoutes from '../semantic-control.js';
import { functionalScriptFixture } from '../../../test-support/functional-script-fixture.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

describe('semantic control read routes', () => {
  let db: DatabaseSync;
  let app: FastifyInstance;
  let versions: BusinessVersionRepository;
  let workflows: SemanticWorkflowRepository;
  let eventHub: SemanticControlEventHub;
  let fixture: ReturnType<typeof createFixture>;

  beforeEach(async () => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL)');
    db.prepare("INSERT INTO projects (id, name) VALUES ('project-1', 'Project')").run();
    up014(db);
    up015(db);
    up016(db);
    up017(db);
    up018(db);
    eventHub = new SemanticControlEventHub();
    versions = new BusinessVersionRepository(db);
    workflows = new SemanticWorkflowRepository(db, eventHub);
    fixture = createFixture(db, versions);
    const service = new SemanticQueryService(new SemanticQueryRepository(db, versions));
    app = Fastify().withTypeProvider<TypeBoxTypeProvider>();
    app.register(errorHandlerPlugin);
    app.register(semanticControlRoutes, { prefix: '/api/v1', service, eventHub });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('negotiates capabilities and projects the browser-centered workspace', async () => {
    const capabilities = await app.inject({ method: 'GET', url: '/api/v1/capabilities' });
    const workspace = await app.inject({
      method: 'GET',
      url: `/api/v1/business-versions/${fixture.versionId}/workspace`,
      headers: { 'x-correlation-id': 'correlation-1' },
    });

    expect(capabilities.statusCode).toBe(200);
    expect(capabilities.json()).toMatchObject({
      data: {
        schema: 'nebula.service-capabilities/1.0',
        service: 'ai-e2e',
        features: {
          workspaceProjection: true,
          authoringCommands: true,
          runCommands: true,
          snapshotFirstEvents: true,
        },
        limits: { maxActiveBrowserSessions: 1 },
      },
      meta: { requestId: expect.any(String) },
    });
    expect(workspace.statusCode).toBe(200);
    expect(workspace.json()).toMatchObject({
      data: {
        schema: 'nebula.ai-e2e.workspace/1.0',
        version: { id: fixture.versionId },
        prdDocuments: [{ documentKey: 'main', rawContent: '# 登录需求' }],
        pages: [{ id: fixture.pageId, pageKey: 'login' }],
        functionalModules: [{ id: fixture.functionalModuleId, moduleKey: 'login' }],
        functionalScripts: [{ id: fixture.scriptId }],
        scenarios: [{ id: fixture.scenarioId }],
      },
      meta: { correlationId: 'correlation-1' },
    });
  });

  it('returns immutable revision history and validates the asset type', async () => {
    const history = await app.inject({
      method: 'GET',
      url: `/api/v1/assets/functional_script/${fixture.scriptId}/revisions`,
    });
    const invalidType = await app.inject({
      method: 'GET',
      url: `/api/v1/assets/arbitrary/${fixture.scriptId}/revisions`,
    });

    expect(history.statusCode).toBe(200);
    expect(history.json().data).toMatchObject({
      assetType: 'functional_script',
      assetId: fixture.scriptId,
      currentRevisionId: fixture.scriptRevisionId,
      revisions: [
        {
          id: fixture.scriptRevisionId,
          lifecycle: 'current',
          payload: { schema: 'nebula.ai-e2e.functional-script/1.0' },
          verifications: [],
          dependencies: [],
        },
      ],
    });
    expect(invalidType.statusCode).toBe(400);
    expect(invalidType.json()).toMatchObject({
      retryable: false,
      correlationId: expect.any(String),
    });
  });

  it('returns authoritative authoring and run snapshots with persistent event logs', async () => {
    const authoring = workflows.createAuthoringJob({
      projectId: 'project-1',
      businessVersionId: fixture.versionId,
      mode: 'repair',
      idempotencyKey: 'repair-login',
      stage: 'repair_script',
      strategyVersion: 'semantic-v1',
      sourceFingerprint: 'failure-1',
      input: { scriptId: fixture.scriptId },
      createdBy: 'user-1',
    });
    workflows.createAuthoringTask({
      jobId: authoring.id,
      taskKey: 'repair-script',
      type: 'generate_script',
      targetType: 'functional_script',
      targetId: fixture.scriptId,
      inputRedacted: { reason: 'selector changed' },
      toolPolicyHash: HASH_A,
      skillPolicyHash: HASH_B,
      budget: { maxAttempts: 2 },
    });
    const run = workflows.createRun({
      projectId: 'project-1',
      businessVersionId: fixture.versionId,
      clientRunId: 'verify-repair-login',
      purpose: 'authoring_verification',
      authoringJobId: authoring.id,
      scenarioRevisionId: fixture.scenarioRevisionId,
      deploymentRevisionId: 'deployment-revision',
      sideEffectPolicyVersion: 'policy-v1',
      sideEffectProjection: { environment: 'test', effects: [] },
      planSchemaId: 'nebula.ai-e2e.run-plan/1.0',
      plan: { calls: [] },
      todos: [],
      dependencies: [],
    });

    const authoringSnapshot = await app.inject({
      method: 'GET',
      url: `/api/v1/authoring-jobs/${authoring.id}`,
    });
    const runSnapshot = await app.inject({ method: 'GET', url: `/api/v1/runs/${run.id}` });
    const eventLog = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${run.id}/event-log?afterSeq=0&limit=1`,
    });

    expect(authoringSnapshot.json()).toMatchObject({
      data: {
        job: { id: authoring.id, lifecycle: 'created' },
        tasks: [{ taskKey: 'repair-script', state: 'ready' }],
        browserJob: { id: authoring.browserJobId, state: 'queued' },
        seq: 2,
      },
      meta: { stateVersion: 1 },
    });
    expect(runSnapshot.json()).toMatchObject({
      data: {
        run: { id: run.id, engine: 'semantic_v1', lifecycle: 'created' },
        plan: { payload: { calls: [] } },
        todos: [],
        browserJob: { id: authoring.browserJobId },
        seq: 1,
      },
      meta: { stateVersion: 1 },
    });
    expect(eventLog.json()).toMatchObject({
      data: { events: [{ seq: 1, type: 'run.created' }], nextAfterSeq: 1 },
    });
  });

  it('lists cross-project failed runs and open decisions with stable destinations', async () => {
    const timestamp = '2099-01-01T00:00:00.000Z';
    db.prepare(
      `INSERT INTO business_version_validations
        (id, business_version_id, deployment_revision_id, asset_graph_sha256,
         verification_scope_sha256, verification_scope_json, status, is_current, created_at)
       VALUES ('validation-1', ?, 'deployment-revision', ?, ?, '{}', 'valid', 1, ?)`
    ).run(fixture.versionId, 'a'.repeat(64), 'b'.repeat(64), new Date().toISOString());
    const run = workflows.createRun({
      id: 'run-z',
      projectId: 'project-1',
      businessVersionId: fixture.versionId,
      clientRunId: 'attention-run',
      purpose: 'formal',
      scenarioRevisionId: fixture.scenarioRevisionId,
      deploymentRevisionId: 'deployment-revision',
      assetGraphSha256: 'a'.repeat(64),
      verificationScopeSha256: 'b'.repeat(64),
      sideEffectPolicyVersion: 'policy-v1',
      sideEffectProjection: { environment: 'test', effects: [] },
      planSchemaId: 'nebula.ai-e2e.run-plan/1.0',
      plan: { calls: [] },
      todos: [],
      dependencies: [],
    });
    db.prepare("UPDATE test_runs SET lifecycle = 'completed', outcome = 'failed' WHERE id = ?").run(
      run.id
    );
    db.prepare('UPDATE test_runs SET created_at = ? WHERE id = ?').run(timestamp, run.id);

    db.prepare("INSERT INTO projects (id, name) VALUES ('project-2', 'Project 2')").run();
    const otherFixture = createFixture(db, versions, 'project-2');
    db.prepare(
      `INSERT INTO business_version_validations
        (id, business_version_id, deployment_revision_id, asset_graph_sha256,
         verification_scope_sha256, verification_scope_json, status, is_current, created_at)
       VALUES ('validation-2', ?, ?, ?, ?, '{}', 'valid', 1, ?)`
    ).run(
      otherFixture.versionId,
      otherFixture.deploymentRevisionId,
      'c'.repeat(64),
      'd'.repeat(64),
      timestamp
    );
    const otherRun = workflows.createRun({
      id: 'run-a',
      projectId: 'project-2',
      businessVersionId: otherFixture.versionId,
      clientRunId: 'attention-run-2',
      purpose: 'formal',
      scenarioRevisionId: otherFixture.scenarioRevisionId,
      deploymentRevisionId: otherFixture.deploymentRevisionId,
      assetGraphSha256: 'c'.repeat(64),
      verificationScopeSha256: 'd'.repeat(64),
      sideEffectPolicyVersion: 'policy-v1',
      sideEffectProjection: { environment: 'test', effects: [] },
      planSchemaId: 'nebula.ai-e2e.run-plan/1.0',
      plan: { calls: [] },
      todos: [],
      dependencies: [],
    });
    db.prepare("UPDATE test_runs SET lifecycle = 'completed', outcome = 'failed', created_at = ? WHERE id = ?")
      .run(timestamp, otherRun.id);
    const authoring = workflows.createAuthoringJob({
      id: 'authoring-project-2',
      projectId: 'project-2',
      businessVersionId: otherFixture.versionId,
      mode: 'repair',
      idempotencyKey: 'attention-authoring',
      stage: 'repair_script',
      strategyVersion: 'semantic-v1',
      sourceFingerprint: 'attention',
      input: { scriptId: otherFixture.scriptId },
      createdBy: 'user-1',
    });
    db.prepare(
      `INSERT INTO decision_requests
        (id, context_type, context_id, authoring_job_id, status, category, required_authority,
         question, facts_json, options_json, impact_json, created_by, created_at)
       VALUES ('decision-1', 'authoring', ?, ?, 'open', 'scope_approval', 'human',
         'Approve the authoring scope?', '{}', '[]', '{}', 'user-1', ?)`
    ).run(authoring.id, authoring.id, timestamp);

    const firstPage = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/e2e/attention?limit=1&offset=0',
    });
    const secondPage = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/e2e/attention?limit=1&offset=1',
    });
    const thirdPage = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/e2e/attention?limit=1&offset=2',
    });

    expect(firstPage.statusCode).toBe(200);
    expect(firstPage.json().data).toMatchObject({
      total: 3,
      limit: 1,
      offset: 0,
      items: [
        {
          kind: 'failed_run',
          contextType: 'run',
          contextId: otherRun.id,
          projectId: 'project-2',
          workspaceUrl: `/ai-e2e/#/semantic/project-2/runs/${otherRun.id}`,
          modelCallsUrl: `/debug/#/calls?runId=${otherRun.id}`,
        },
      ],
    });
    expect(secondPage.json().data.items[0]).toMatchObject({
      kind: 'failed_run',
      contextId: run.id,
      projectId: 'project-1',
      status: 'failed',
    });
    expect(thirdPage.json().data.items[0]).toMatchObject({
      kind: 'open_decision',
      contextType: 'authoring',
      contextId: authoring.id,
      decisionId: 'decision-1',
      projectId: 'project-2',
      workspaceUrl: `/ai-e2e/#/semantic/project-2/authoring/${otherFixture.versionId}?job=${authoring.id}`,
      modelCallsUrl: `/debug/#/calls?authoringJobId=${authoring.id}`,
    });
  });

  it('uses the v1 problem envelope for missing snapshots', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/runs/missing' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      code: 'not_found',
      message: "Run 'missing' not found",
      retryable: false,
      correlationId: expect.any(String),
    });
  });

  it('preserves authoring and run snapshot-first SSE wire bytes and headers', async () => {
    const authoring = workflows.createAuthoringJob({
      projectId: 'project-1',
      businessVersionId: fixture.versionId,
      mode: 'repair',
      idempotencyKey: 'wire-frame',
      stage: 'repair_script',
      strategyVersion: 'semantic-v1',
      sourceFingerprint: 'wire-frame',
      input: { scriptId: fixture.scriptId },
      createdBy: 'user-1',
    });
    const run = workflows.createRun({
      projectId: 'project-1',
      businessVersionId: fixture.versionId,
      clientRunId: 'wire-frame-run',
      purpose: 'authoring_verification',
      authoringJobId: authoring.id,
      scenarioRevisionId: fixture.scenarioRevisionId,
      deploymentRevisionId: 'deployment-revision',
      sideEffectPolicyVersion: 'policy-v1',
      sideEffectProjection: { environment: 'test', effects: [] },
      planSchemaId: 'nebula.ai-e2e.run-plan/1.0',
      plan: { calls: [] },
      todos: [],
      dependencies: [],
    });
    const authoringSnapshot = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/authoring-jobs/${authoring.id}`,
      })
    ).json().data as { seq: number; stateVersion: number; [key: string]: unknown };
    const runSnapshot = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/runs/${run.id}`,
      })
    ).json().data as { seq: number; stateVersion: number; [key: string]: unknown };
    const serverUrl = await app.listen({ port: 0, host: '127.0.0.1' });

    const readFirstFrame = async (path: string) => {
      const controller = new AbortController();
      try {
        const response = await fetch(new URL(path, serverUrl), { signal: controller.signal });
        const reader = response.body?.getReader();
        if (!reader) throw new Error('Semantic SSE response has no body');
        let frame = '';
        const decoder = new TextDecoder();
        while (!frame.endsWith('\n\n')) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error('Semantic SSE response ended before its snapshot');
          frame += decoder.decode(chunk.value, { stream: true });
        }
        return { response, frame };
      } finally {
        controller.abort();
      }
    };
    const authoringStream = await readFirstFrame(`/api/v1/authoring-jobs/${authoring.id}/events`);
    const runStream = await readFirstFrame(`/api/v1/runs/${run.id}/events`);
    const expectedFrame = (
      event: 'authoring.snapshot' | 'run.snapshot',
      snapshot: { seq: number; stateVersion: number; [key: string]: unknown }
    ) =>
      `id: ${snapshot.seq}\nevent: ${event}\nretry: 1000\ndata: ${JSON.stringify({
        schema: 'nebula.ai-e2e.snapshot-event/1.0',
        seq: snapshot.seq,
        stateVersion: snapshot.stateVersion,
        snapshot,
      })}\n\n`;

    for (const response of [authoringStream.response, runStream.response]) {
      expect(response.status).toBe(200);
      expect({
        contentType: response.headers.get('content-type'),
        cacheControl: response.headers.get('cache-control'),
        connection: response.headers.get('connection'),
        buffering: response.headers.get('x-accel-buffering'),
      }).toEqual({
        contentType: 'text/event-stream; charset=utf-8',
        cacheControl: 'no-cache, no-transform',
        connection: 'keep-alive',
        buffering: 'no',
      });
    }
    expect(authoringStream.frame).toBe(expectedFrame('authoring.snapshot', authoringSnapshot));
    expect(runStream.frame).toBe(expectedFrame('run.snapshot', runSnapshot));
  });

  it('streams subscribed control events in the existing CH4 frame format', async () => {
    const authoring = workflows.createAuthoringJob({
      projectId: 'project-1',
      businessVersionId: fixture.versionId,
      mode: 'repair',
      idempotencyKey: 'subscribed-event',
      stage: 'repair_script',
      strategyVersion: 'semantic-v1',
      sourceFingerprint: 'subscribed-event',
      input: { scriptId: fixture.scriptId },
      createdBy: 'user-1',
    });
    const serverUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();

    try {
      const response = await fetch(
        new URL(`/api/v1/authoring-jobs/${authoring.id}/events`, serverUrl),
        { signal: controller.signal }
      );
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Semantic SSE response has no body');
      const decoder = new TextDecoder();
      const readFrame = async () => {
        let frame = '';
        while (!frame.endsWith('\n\n')) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error('Semantic SSE response ended before the next frame');
          frame += decoder.decode(chunk.value, { stream: true });
        }
        return frame;
      };
      const snapshotFrame = await readFrame();
      const event = {
        id: 'live-authoring-event',
        seq: 2,
        schemaVersion: 1 as const,
        type: 'authoring.state_changed',
        entityType: 'authoring_job',
        entityId: authoring.id,
        stateVersion: 2,
        payload: { to: 'running' },
        occurredAt: new Date().toISOString(),
      };
      eventHub.publishControlEvent('authoring', authoring.id, event);

      expect(response.status).toBe(200);
      expect(snapshotFrame).toContain('event: authoring.snapshot\n');
      expect(await readFrame()).toBe(
        `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
      );
    } finally {
      controller.abort();
    }
  });
});

function createFixture(
  db: DatabaseSync,
  versions: BusinessVersionRepository,
  projectId = 'project-1'
) {
  const now = new Date().toISOString();
  const deploymentProfileId = projectId === 'project-1' ? 'deployment' : `${projectId}-deployment`;
  const deploymentRevisionId =
    projectId === 'project-1' ? 'deployment-revision' : `${projectId}-deployment-revision`;
  db.prepare(
    `INSERT INTO deployment_profiles (id, project_id, profile_key, name, created_at)
     VALUES (?, ?, 'test', 'Test', ?)`
  ).run(deploymentProfileId, projectId, now);
  db.prepare(
    `INSERT INTO deployment_profile_revisions
      (id, deployment_profile_id, revision_no, lifecycle, schema_id, payload_json,
       content_sha256, validation_status, change_reason, created_by_type, created_at)
     VALUES (?, ?, 1, 'current',
       'nebula.ai-e2e.deployment-profile/1.0', ?, ?, 'valid', 'fixture', 'system', ?)`
  ).run(
    deploymentRevisionId,
    deploymentProfileId,
    JSON.stringify({
      schema: 'nebula.ai-e2e.deployment-profile/1.0',
      environment: 'test',
      origin: 'https://example.test',
      allowedOrigins: ['https://example.test'],
    }),
    HASH_A,
    now
  );
  const version = versions.create({
    projectId,
    versionKey: 'release-1',
    name: 'Release 1',
    createdBy: 'system',
    requestId: `create-version-${projectId}`,
    deploymentRevisionId,
  }).version;
  db.prepare(
    `INSERT INTO version_prd_documents
      (id, business_version_id, document_key, format, raw_content, content_sha256,
       parsed_json, is_current, created_at)
     VALUES (?, ?, 'main', 'markdown', '# 登录需求', ?, ?, 1, ?)`
  ).run(`${projectId}-prd-1`, version.id, HASH_B, JSON.stringify({ functionalPoints: ['login.success'] }), now);
  const page = versions.createPage({
    businessVersionId: version.id,
    pageKey: 'login',
    payload: {
      schema: 'nebula.ai-e2e.page-definition/1.0',
      name: '登录页',
      routeMode: 'path',
      routeTemplate: '/login',
      identityQuery: {},
      runtimeParams: {},
      ignoredQueryKeys: [],
      authRequirement: { kind: 'anonymous' },
      recognition: [],
      allowedTransitionPageIds: [],
    },
    createdBy: 'system',
  });
  const businessModule = versions.createBusinessModule({
    businessVersionId: version.id,
    moduleKey: 'account',
    payload: {
      schema: 'nebula.ai-e2e.business-module/1.0',
      name: '账号',
      sortOrder: 0,
      prdSourceRefs: [],
    },
    createdBy: 'system',
  });
  const functionalModule = versions.createFunctionalModule({
    businessVersionId: version.id,
    businessModuleId: businessModule.id,
    moduleKey: 'login',
    primaryPageDefinitionId: page.id,
    payload: {
      schema: 'nebula.ai-e2e.functional-module/1.0',
      name: '登录',
      sortOrder: 0,
      primaryPageDefinitionId: page.id,
    },
    createdBy: 'system',
  });
  const script = versions.createFunctionalScript({
    businessVersionId: version.id,
    functionalModuleId: functionalModule.id,
    scriptKey: 'login.success',
    name: '成功登录',
    payload: functionalScriptFixture({
      scriptKey: 'login.success',
      name: '成功登录',
      moduleId: functionalModule.id,
      pageId: page.id,
    }),
    createdBy: 'system',
    readinessStatus: 'verified',
  });
  const scenario = versions.createScenario({
    businessVersionId: version.id,
    scenarioKey: 'login-flow',
    name: '登录流程',
    payload: {
      schema: 'nebula.ai-e2e.scenario/1.0',
      scenarioKey: 'login-flow',
      name: '登录流程',
      purpose: '验证登录',
      prdSourceRefs: [],
      actors: [],
      initialAuth: { kind: 'anonymous' },
      inputs: [],
      finalAcceptance: [],
      calls: [],
      edges: [],
      exports: [],
    },
    createdBy: 'system',
    readinessStatus: 'verified',
  });
  return {
    versionId: version.id,
    deploymentRevisionId,
    pageId: page.id,
    functionalModuleId: functionalModule.id,
    scriptId: script.id,
    scriptRevisionId: script.currentRevision.id,
    scenarioId: scenario.id,
    scenarioRevisionId: scenario.currentRevision.id,
  };
}
