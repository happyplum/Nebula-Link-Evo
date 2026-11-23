import { describe, expect, it } from 'vitest';
import type { AdminConfig, AdminConfigDraft } from '../types.js';
import {
  addBackupRoute,
  availableModelRoutes,
  createProvider,
  moveBackupRoute,
  removeBackupRoute,
  splitModelRoute,
  updateProviderModel,
} from './config-editors.js';

const config = {
  providers: {
    alpha: {
      name: 'Alpha',
      enabled: true,
      apiKey: '',
      baseUrl: 'https://alpha.invalid',
      models: { 'model/large': { type: 'multimodal', capabilities: ['decision', 'vision'] } },
    },
    inactive: {
      name: 'Inactive',
      enabled: false,
      apiKey: '',
      baseUrl: 'https://inactive.invalid',
      models: { vision: { type: 'vision', capabilities: ['vision'] } },
    },
  },
} as unknown as AdminConfig;

const routes: AdminConfigDraft['routes'] = {
  decision: ['alpha/model/large', 'backup/fast', 'backup/safe'],
  vision: ['alpha/model/large'],
};

describe('admin configuration editors', () => {
  it('rejects an existing provider ID rather than replacing its config or models', () => {
    expect(() =>
      createProvider(config.providers, 'alpha', 'Changed', 'https://other.invalid', 'new-model')
    ).toThrow('供应商 ID 不能为空或已存在');
    expect(config.providers.alpha.models).toHaveProperty('model/large');
  });

  it('adds or renames a model without losing other model properties or entries', () => {
    const provider = config.providers.alpha;
    const updated = updateProviderModel(provider, 'model/large', 'model/new', {
      type: 'vision',
      capabilities: ['vision'],
      maxTokens: 4096,
    });
    expect(updated.models).toEqual({
      'model/new': { type: 'vision', capabilities: ['vision'], maxTokens: 4096 },
    });
    expect(() =>
      updateProviderModel(
        {
          ...provider,
          models: { ...provider.models, other: { type: 'decision', capabilities: ['decision'] } },
        },
        'model/large',
        'other',
        { type: 'vision', capabilities: ['vision'] }
      )
    ).toThrow('该模型 ID 已存在');
  });

  it('keeps slashes in model IDs when displaying and filtering route choices', () => {
    expect(splitModelRoute('alpha/model/large')).toEqual({
      providerId: 'alpha',
      modelId: 'model/large',
    });
    expect(availableModelRoutes(config, 'vision')).toEqual([
      { value: 'alpha/model/large', label: 'Alpha · model/large' },
    ]);
    expect(availableModelRoutes(config, 'decision')).toHaveLength(1);
  });

  it('adds, reorders, and removes only backup routes while preserving the primary route', () => {
    const withExtra = addBackupRoute(routes, 'decision', 'backup/accurate');
    expect(withExtra.decision).toEqual([
      'alpha/model/large',
      'backup/fast',
      'backup/safe',
      'backup/accurate',
    ]);
    const reordered = moveBackupRoute(withExtra, 'decision', 2, -1);
    expect(reordered.decision).toEqual([
      'alpha/model/large',
      'backup/fast',
      'backup/accurate',
      'backup/safe',
    ]);
    expect(removeBackupRoute(reordered, 'decision', 1).decision).toEqual([
      'alpha/model/large',
      'backup/fast',
      'backup/safe',
    ]);
    expect(moveBackupRoute(routes, 'decision', 0, -1)).toBe(routes);
  });
});
