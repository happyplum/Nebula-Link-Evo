import type { AdminConfig, AdminConfigDraft, AdminModelConfig } from '../types.js';

export type ProviderConfig = AdminConfig['providers'][string];

export function splitModelRoute(route: string): { providerId: string; modelId: string } | null {
  const separator = route.indexOf('/');
  if (separator <= 0 || separator === route.length - 1) return null;
  return { providerId: route.slice(0, separator), modelId: route.slice(separator + 1) };
}

export function createProvider(
  providers: AdminConfig['providers'],
  id: string,
  name: string,
  baseUrl: string,
  initialModelId?: string
): AdminConfig['providers'] {
  const providerId = id.trim();
  if (!providerId || providers[providerId]) throw new Error('供应商 ID 不能为空或已存在');
  const modelId = initialModelId?.trim();
  return {
    ...providers,
    [providerId]: {
      name: name.trim(),
      baseUrl: baseUrl.trim(),
      enabled: true,
      apiKey: '',
      models: modelId ? { [modelId]: { type: 'decision', capabilities: ['decision'] } } : {},
    },
  };
}

export function updateProviderModel(
  provider: ProviderConfig,
  currentId: string | null,
  modelIdInput: string,
  model: AdminModelConfig
): ProviderConfig {
  const modelId = modelIdInput.trim();
  if (!modelId) throw new Error('模型 ID 不能为空');
  const models = { ...(provider.models ?? {}) };
  if (currentId && currentId !== modelId) delete models[currentId];
  if (models[modelId] && currentId !== modelId) throw new Error('该模型 ID 已存在');
  models[modelId] = model;
  return { ...provider, models };
}

export function availableModelRoutes(config: AdminConfig, role: 'decision' | 'vision') {
  return Object.entries(config.providers).flatMap(([providerId, provider]) =>
    provider.enabled
      ? Object.entries(provider.models ?? {})
          .filter(([, model]) => model.capabilities.includes(role))
          .map(([modelId]) => ({
            value: `${providerId}/${modelId}`,
            label: `${provider.name ?? providerId} · ${modelId}`,
          }))
      : []
  );
}

export function addBackupRoute(
  routes: AdminConfigDraft['routes'],
  role: 'decision' | 'vision',
  route: string
): AdminConfigDraft['routes'] {
  if (!route || routes[role].includes(route)) return routes;
  return { ...routes, [role]: [...routes[role], route] };
}

export function moveBackupRoute(
  routes: AdminConfigDraft['routes'],
  role: 'decision' | 'vision',
  backupIndex: number,
  direction: -1 | 1
): AdminConfigDraft['routes'] {
  const index = backupIndex + 1;
  const target = index + direction;
  if (index <= 0 || target <= 0 || target >= routes[role].length) return routes;
  const values = [...routes[role]];
  [values[index], values[target]] = [values[target]!, values[index]!];
  return { ...routes, [role]: values };
}

export function removeBackupRoute(
  routes: AdminConfigDraft['routes'],
  role: 'decision' | 'vision',
  backupIndex: number
): AdminConfigDraft['routes'] {
  const index = backupIndex + 1;
  if (index <= 0 || index >= routes[role].length) return routes;
  return {
    ...routes,
    [role]: routes[role].filter((_, candidateIndex) => candidateIndex !== index),
  };
}
