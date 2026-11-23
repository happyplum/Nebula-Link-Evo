import { useState, type FormEvent } from 'react';
import { NavLink } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { adminApi } from '../api/admin.js';
import { useConfigDraft } from '../hooks/useConfigDraft.js';
import { useProviders } from '../hooks/useProviders.js';
import type { AdminConfigDraft, AdminModelConfig, AdminProvider } from '../types.js';
import { createProvider, updateProviderModel } from '../lib/config-editors.js';
import { formatDateTime } from '@/shared/lib/date.js';
import { testIds } from '@/shared/testing/testids.js';
import { ApiError } from '@/shared/api/client.js';
import styles from './AdminPages.module.css';

type Role = 'decision' | 'vision';
type ModelForm = {
  id: string;
  type: AdminModelConfig['type'];
  capabilities: Role[];
  maxTokens: string;
  temperature: string;
};
const EMPTY_MODEL: ModelForm = {
  id: '',
  type: 'decision',
  capabilities: ['decision'],
  maxTokens: '',
  temperature: '',
};

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请重试。';
}

function draftChanged(first: AdminConfigDraft, second: AdminConfigDraft): boolean {
  return (
    JSON.stringify({ config: first.config, routes: first.routes }) !==
    JSON.stringify({ config: second.config, routes: second.routes })
  );
}

function providerOrigin(baseUrl?: string): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).origin;
  } catch {
    return null;
  }
}

export function ProviderManagementPage() {
  const queryClient = useQueryClient();
  const active = useQuery({
    queryKey: ['admin', 'config', 'active'],
    queryFn: adminApi.getActive,
  });
  const {
    data: serverDraft,
    isPending: draftLoading,
    error: draftError,
    refetch: refetchDraft,
  } = useConfigDraft();
  const [localDraft, setLocalDraft] = useState<{
    baseline: AdminConfigDraft;
    value: AdminConfigDraft;
  } | null>(null);
  const draft = localDraft?.value ?? serverDraft ?? null;
  const baseline = localDraft?.baseline ?? serverDraft ?? null;
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState(false);
  const [newProvider, setNewProvider] = useState({ id: '', name: '', baseUrl: '', model: '' });
  const [credentialProviderId, setCredentialProviderId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [selectedModels, setSelectedModels] = useState<Record<string, string>>({});
  const dirty = Boolean(localDraft && draftChanged(localDraft.value, localDraft.baseline));
  const {
    data: providerData,
    isPending: providersLoading,
    error: providersError,
    refetch: refetchProviders,
  } = useProviders(draft?.id);

  const createDraft = useMutation({
    mutationFn: () => adminApi.createDraft(active.data?.revision?.id),
    onSuccess: (created) => {
      queryClient.setQueryData(['admin', 'config', 'draft'], created);
      setLocalDraft(null);
      setNotice('已创建草稿，可以开始编辑供应商和模型。');
    },
    onError: (error) => setNotice(getErrorMessage(error)),
  });

  const saveDraft = useMutation({
    mutationFn: async (value: AdminConfigDraft) => {
      const changedOrigins = Object.entries(value.config.providers)
        .filter(([id, provider]) => {
          const previous = baseline?.config.providers[id];
          const previousOrigin = providerOrigin(previous?.baseUrl);
          const nextOrigin = providerOrigin(provider.baseUrl);
          return (
            previous &&
            previousOrigin !== null &&
            nextOrigin !== null &&
            previousOrigin !== nextOrigin
          );
        })
        .map(([id]) => id);
      const saved = await adminApi.saveDraft(value);
      return { saved, changedOrigins };
    },
    onSuccess: async ({ saved, changedOrigins }) => {
      setConflict(false);
      queryClient.setQueryData(['admin', 'config', 'draft'], saved);
      setLocalDraft(null);
      setNotice(
        changedOrigins.length
          ? `草稿已保存。${changedOrigins.join('、')} 的上游地址已跨源变更，请重新录入凭据。`
          : '草稿已保存。'
      );
      await queryClient.invalidateQueries({ queryKey: ['admin', 'providers'] });
    },
    onError: (error) => {
      setConflict(error instanceof ApiError && error.status === 409);
      setNotice(getErrorMessage(error));
    },
  });

  const saveCredential = useMutation({
    mutationFn: ({ providerId, value }: { providerId: string; value: string }) => {
      if (!draft) throw new Error('请先创建配置草稿');
      return adminApi.saveCredential(providerId, draft, value);
    },
    onSuccess: async (saved) => {
      setConflict(false);
      setApiKey('');
      setCredentialProviderId('');
      queryClient.setQueryData(['admin', 'config', 'draft'], saved);
      setLocalDraft(null);
      await queryClient.invalidateQueries({ queryKey: ['admin', 'providers'] });
      setNotice('新凭据已安全保存到草稿；发布草稿后，新工作才会使用它。');
    },
    onError: (error) => setNotice(getErrorMessage(error)),
  });

  const probe = useMutation({
    mutationFn: ({
      providerId,
      modelId,
      role,
    }: {
      providerId: string;
      modelId: string;
      role: Role;
    }) => {
      if (!draft || dirty) throw new Error('先保存草稿，再测试模型线路');
      return adminApi.probe(providerId, draft.id, modelId, role);
    },
  });

  function changeProvider(
    providerId: string,
    updates: Partial<AdminConfigDraft['config']['providers'][string]>
  ) {
    updateDraft((current) => ({
      ...current,
      config: {
        ...current.config,
        providers: {
          ...current.config.providers,
          [providerId]: { ...current.config.providers[providerId]!, ...updates },
        },
      },
    }));
  }

  function updateDraft(mutator: (current: AdminConfigDraft) => AdminConfigDraft) {
    if (!draft) return;
    setLocalDraft((current) => ({
      baseline: current?.baseline ?? serverDraft ?? draft,
      value: mutator(current?.value ?? draft),
    }));
  }

  function changeModel(
    providerId: string,
    oldId: string | null,
    modelId: string,
    model: AdminModelConfig
  ): boolean {
    try {
      if (!draft) return false;
      const updatedProvider = updateProviderModel(
        draft.config.providers[providerId]!,
        oldId,
        modelId,
        model
      );
      updateDraft((current) => ({
        ...current,
        config: {
          ...current.config,
          providers: {
            ...current.config.providers,
            [providerId]: updatedProvider,
          },
        },
      }));
      setNotice('模型改动已留在本页草稿中；点击“保存草稿”后提交。');
      return true;
    } catch (error) {
      setNotice(getErrorMessage(error));
      return false;
    }
  }

  function addNewProvider(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    try {
      const providers = createProvider(
        draft.config.providers,
        newProvider.id,
        newProvider.name,
        newProvider.baseUrl,
        newProvider.model
      );
      updateDraft((current) => ({ ...current, config: { ...current.config, providers } }));
      setNewProvider({ id: '', name: '', baseUrl: '', model: '' });
      setNotice('供应商只加入本页草稿；保存草稿后即可录入密钥并测试。');
    } catch (error) {
      setNotice(getErrorMessage(error));
    }
  }

  async function reloadServerDraft() {
    await refetchDraft();
    setLocalDraft(null);
    setConflict(false);
    setNotice('已从后台重新加载草稿。');
    await queryClient.invalidateQueries({ queryKey: ['admin', 'providers'] });
  }

  if (draftLoading && !draft) return <SectionState title="正在加载供应商草稿" />;
  if (draftError && !draft)
    return (
      <SectionState
        title="供应商配置加载失败"
        detail="请检查管理服务后重试。"
        onRetry={() => {
          void refetchDraft();
          void refetchProviders();
        }}
      />
    );
  const configuredProviders = draft ? Object.entries(draft.config.providers) : [];
  const runtimeById = new Map(
    (providerData?.providers ?? []).map((provider) => [provider.id, provider])
  );

  return (
    <div className={styles.pageStack}>
      {notice && (
        <div className={styles.inlineNotice} role="status">
          {notice}
          {conflict && (
            <button
              type="button"
              className={styles.ghostButton}
              onClick={() => void reloadServerDraft()}
            >
              放弃本地改动并重新加载后台草稿
            </button>
          )}
        </div>
      )}
      {draft && (
        <div className={styles.draftBar}>
          <div>
            <strong>{dirty ? '有尚未保存的草稿改动' : '配置草稿已同步'}</strong>
            <span>
              草稿 #{draft.id} · 最近保存于 {formatDateTime(baseline?.updatedAt ?? draft.updatedAt)}
            </span>
          </div>
          <button
            className={styles.primaryButton}
            type="button"
            onClick={() => void saveDraft.mutateAsync(draft)}
            disabled={!dirty || saveDraft.isPending}
          >
            {saveDraft.isPending ? '正在保存草稿…' : '保存草稿'}
          </button>
        </div>
      )}
      {!draft && (
        <section className={styles.panel}>
          <div className={styles.panelHeading}>
            <div>
              <h2>当前生效供应商</h2>
              <p>此处展示当前运行版本的供应商、模型、凭据和最近探测状态。</p>
            </div>
          </div>
          {providersError ? (
            <div className={styles.tableStateError} role="alert">
              当前供应商状态读取失败。 <button onClick={() => void refetchProviders()}>重试</button>
            </div>
          ) : providersLoading ? (
            <div className={styles.tableState}>正在读取当前供应商状态…</div>
          ) : providerData?.providers.length ? (
            <div className={styles.providerList}>
              {providerData.providers.map((provider) => (
                <article className={styles.providerEditor} key={provider.id}>
                  <div className={styles.providerEditorHeader}>
                    <div>
                      <strong>{provider.name || provider.id}</strong>
                      <span>
                        {provider.id} · {providerStatus(provider)}
                      </span>
                    </div>
                  </div>
                  <dl className={styles.activeProviderMeta}>
                    <div>
                      <dt>上游地址</dt>
                      <dd>{provider.baseUrl || '未设置'}</dd>
                    </div>
                    <div>
                      <dt>凭据</dt>
                      <dd>{credentialStatus(provider)}</dd>
                    </div>
                    <div>
                      <dt>最近探测</dt>
                      <dd>
                        {provider.lastProbe
                          ? `${provider.lastProbe.ok ? '成功' : '失败'} · ${formatDateTime(provider.lastProbe.checkedAt)}${provider.lastProbe.error ? ` · ${provider.lastProbe.error}` : ''}`
                          : '尚无探测记录'}
                      </dd>
                    </div>
                  </dl>
                  {provider.runtimeError && (
                    <div className={styles.validationError} role="status">
                      {provider.runtimeError}
                    </div>
                  )}
                  <div className={styles.activeModelList}>
                    {provider.models.map((model) => (
                      <div className={styles.activeModelRow} key={model.id}>
                        <strong>{model.id}</strong>
                        <span>
                          {model.type} ·
                          {model.capabilities
                            .map((capability) => (capability === 'decision' ? '决策' : '视觉'))
                            .join('、') || '无能力标记'}
                          {model.maxTokens ? ` · ${model.maxTokens} Token` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <div className={styles.emptyState}>
              <strong>当前没有已发布供应商</strong>
              <span>创建草稿后可录入供应商与模型，再校验并发布。</span>
            </div>
          )}
          {active.error && (
            <div className={styles.tableStateError} role="alert">
              当前生效版本读取失败，无法确定草稿基线。{' '}
              <button onClick={() => void active.refetch()}>重试</button>
            </div>
          )}
          <div className={styles.formActions}>
            <button
              type="button"
              className={styles.primaryButton}
              disabled={!active.isSuccess || createDraft.isPending}
              onClick={() => createDraft.mutate()}
            >
              {createDraft.isPending ? '正在创建…' : '创建编辑草稿'}
            </button>
            <NavLink className={styles.secondaryButton} to="/settings?tab=config">
              前往配置管理
            </NavLink>
          </div>
        </section>
      )}

      {draft && (
        <section className={styles.panel}>
          <div className={styles.panelHeading}>
            <div>
              <h2>供应商与模型</h2>
              <p>编辑内容留在本页，只有点击“保存草稿”才会写入后台。</p>
            </div>
          </div>
          {providersError && (
            <div className={styles.tableStateError} role="alert">
              草稿状态读取失败；供应商仍可编辑。{' '}
              <button onClick={() => void refetchProviders()}>重试</button>
            </div>
          )}
          {providersLoading ? (
            <div className={styles.tableState}>正在读取草稿供应商状态…</div>
          ) : configuredProviders.length === 0 ? (
            <div className={styles.emptyState}>
              <strong>草稿中还没有供应商</strong>
              <span>使用下方表单添加上游地址和模型。</span>
            </div>
          ) : (
            <div className={styles.providerList}>
              {configuredProviders.map(([id, config]) => {
                const status = runtimeById.get(id);
                const selectedModel =
                  selectedModels[id] ?? Object.keys(config.models ?? {})[0] ?? '';
                const selectedModelConfig = config.models?.[selectedModel];
                const previousOrigin = providerOrigin(baseline?.config.providers[id]?.baseUrl);
                const nextOrigin = providerOrigin(config.baseUrl);
                const baseChanged = Boolean(
                  previousOrigin && nextOrigin && previousOrigin !== nextOrigin
                );
                return (
                  <article
                    className={styles.providerEditor}
                    key={id}
                    data-testid={`${testIds.adminProviderPrefix}${id}`}
                  >
                    <div className={styles.providerEditorHeader}>
                      <div>
                        <strong>{config.name || id}</strong>
                        <span>
                          {id} · {status ? providerStatus(status) : dirty ? '待保存' : '未获取状态'}
                        </span>
                      </div>
                      <label className={styles.toggleField}>
                        <input
                          type="checkbox"
                          checked={config.enabled}
                          disabled={saveDraft.isPending}
                          onChange={(event) =>
                            changeProvider(id, { enabled: event.target.checked })
                          }
                        />
                        <span>启用</span>
                      </label>
                    </div>
                    <div className={styles.providerFields}>
                      <label className={styles.field}>
                        <span>显示名称</span>
                        <input
                          value={config.name ?? ''}
                          disabled={saveDraft.isPending}
                          onChange={(event) => changeProvider(id, { name: event.target.value })}
                        />
                      </label>
                      <label className={styles.field}>
                        <span>API 地址</span>
                        <input
                          type="url"
                          value={config.baseUrl ?? ''}
                          disabled={saveDraft.isPending}
                          onChange={(event) => changeProvider(id, { baseUrl: event.target.value })}
                        />
                      </label>
                    </div>
                    {baseChanged && (
                      <div className={styles.warningBanner}>
                        保存时会从草稿解绑当前凭据；之后需要重新录入密钥。
                      </div>
                    )}
                    <div className={styles.modelSectionHeading}>
                      <div>
                        <strong>模型</strong>
                        <span>{Object.keys(config.models ?? {}).length} 个</span>
                      </div>
                    </div>
                    {Object.entries(config.models ?? {}).map(([modelId, model]) => (
                      <ModelEditor
                        key={`${id}/${modelId}`}
                        originalId={modelId}
                        model={model}
                        disabled={saveDraft.isPending}
                        onSave={(nextId, nextModel) => changeModel(id, modelId, nextId, nextModel)}
                      />
                    ))}
                    <AddModelForm
                      providerId={id}
                      disabled={saveDraft.isPending}
                      onAdd={(modelId, model) => changeModel(id, null, modelId, model)}
                    />
                    <div className={styles.providerFooter}>
                      <span>{status ? credentialStatus(status) : '保存后读取凭据状态'}</span>
                      <div>
                        <button
                          type="button"
                          className={styles.secondaryButton}
                          disabled={
                            dirty ||
                            !draft ||
                            !config.models ||
                            Object.keys(config.models).length === 0
                          }
                          onClick={() => setCredentialProviderId(id)}
                        >
                          录入 / 轮换密钥
                        </button>
                        {selectedModelConfig &&
                          selectedModelConfig.capabilities.includes('decision') && (
                            <button
                              type="button"
                              className={styles.secondaryButton}
                              disabled={dirty || probe.isPending}
                              onClick={() =>
                                probe.mutate({
                                  providerId: id,
                                  modelId: selectedModel,
                                  role: 'decision',
                                })
                              }
                            >
                              测试决策线路
                            </button>
                          )}
                        {selectedModelConfig &&
                          selectedModelConfig.capabilities.includes('vision') && (
                            <button
                              type="button"
                              className={styles.secondaryButton}
                              disabled={dirty || probe.isPending}
                              onClick={() =>
                                probe.mutate({
                                  providerId: id,
                                  modelId: selectedModel,
                                  role: 'vision',
                                })
                              }
                            >
                              测试视觉线路
                            </button>
                          )}
                      </div>
                    </div>
                    {Object.keys(config.models ?? {}).length > 0 && (
                      <label className={styles.field}>
                        <span>选择测试模型</span>
                        <select
                          value={selectedModel}
                          onChange={(event) =>
                            setSelectedModels((current) => ({
                              ...current,
                              [id]: event.target.value,
                            }))
                          }
                        >
                          {Object.keys(config.models ?? {}).map((modelId) => (
                            <option key={modelId} value={modelId}>
                              {modelId}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {probe.data?.provider === id && (
                      <div
                        className={probe.data.ok ? styles.validationOk : styles.validationError}
                        role="status"
                      >
                        {probe.data.ok
                          ? `连接成功 · ${probe.data.latencyMs} 毫秒`
                          : probe.data.error || '连接失败'}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {credentialProviderId && draft && (
        <section className={styles.panel}>
          <div className={styles.panelHeading}>
            <div>
              <h2>录入或轮换凭据</h2>
              <p>{credentialProviderId} 的密钥只在提交时发送，不会回显。</p>
            </div>
            <button
              type="button"
              className={styles.ghostButton}
              onClick={() => {
                setCredentialProviderId('');
                setApiKey('');
              }}
            >
              取消
            </button>
          </div>
          <form
            className={styles.inlineForm}
            onSubmit={(event) => {
              event.preventDefault();
              saveCredential.mutate({ providerId: credentialProviderId, value: apiKey });
            }}
          >
            <label className={styles.field}>
              <span>API Key</span>
              <input
                type="password"
                autoComplete="new-password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                required
              />
            </label>
            <button
              className={styles.primaryButton}
              type="submit"
              disabled={saveCredential.isPending || !apiKey}
            >
              {saveCredential.isPending ? '安全保存中…' : '保存密钥版本'}
            </button>
          </form>
        </section>
      )}

      {draft && (
        <section className={styles.panel}>
          <div className={styles.panelHeading}>
            <div>
              <h2>添加供应商</h2>
              <p>已存在的 ID 会被拒绝，不会覆盖当前供应商或模型。</p>
            </div>
          </div>
          <form
            className={styles.providerForm}
            data-testid={testIds.adminAddProviderForm}
            onSubmit={addNewProvider}
          >
            <label className={styles.field}>
              <span>供应商 ID</span>
              <input
                value={newProvider.id}
                disabled={saveDraft.isPending}
                onChange={(event) => setNewProvider({ ...newProvider, id: event.target.value })}
                required
              />
            </label>
            <label className={styles.field}>
              <span>显示名称</span>
              <input
                value={newProvider.name}
                disabled={saveDraft.isPending}
                onChange={(event) => setNewProvider({ ...newProvider, name: event.target.value })}
                required
              />
            </label>
            <label className={styles.field}>
              <span>API 地址</span>
              <input
                type="url"
                value={newProvider.baseUrl}
                disabled={saveDraft.isPending}
                onChange={(event) =>
                  setNewProvider({ ...newProvider, baseUrl: event.target.value })
                }
                required
              />
            </label>
            <label className={styles.field}>
              <span>初始模型 ID（可留空）</span>
              <input
                value={newProvider.model}
                disabled={saveDraft.isPending}
                onChange={(event) => setNewProvider({ ...newProvider, model: event.target.value })}
              />
            </label>
            <button className={styles.secondaryButton} type="submit" disabled={saveDraft.isPending}>
              加入本页草稿
            </button>
          </form>
        </section>
      )}

      {draft && (
        <div className={styles.draftSaveFooter}>
          <button
            className={styles.primaryButton}
            type="button"
            onClick={() => void saveDraft.mutateAsync(draft)}
            disabled={!dirty || saveDraft.isPending}
          >
            {saveDraft.isPending ? '正在保存草稿…' : '保存草稿'}
          </button>
        </div>
      )}
    </div>
  );
}

function ModelEditor({
  originalId,
  model,
  disabled,
  onSave,
}: {
  originalId: string;
  model: AdminModelConfig;
  disabled: boolean;
  onSave: (id: string, model: AdminModelConfig) => boolean;
}) {
  const [form, setForm] = useState<ModelForm>(() => ({
    id: originalId,
    type: model.type,
    capabilities: [...model.capabilities],
    maxTokens: model.maxTokens == null ? '' : String(model.maxTokens),
    temperature: model.temperature == null ? '' : String(model.temperature),
  }));
  const toggleCapability = (capability: Role, checked: boolean) =>
    setForm((current) => ({
      ...current,
      capabilities: checked
        ? [...new Set([...current.capabilities, capability])]
        : current.capabilities.filter((item) => item !== capability),
    }));
  return (
    <form
      className={styles.modelEditor}
      onSubmit={(event) => {
        event.preventDefault();
        if (form.capabilities.length === 0) return;
        onSave(form.id, {
          type: form.type,
          capabilities: form.capabilities,
          ...(form.maxTokens !== '' ? { maxTokens: Number(form.maxTokens) } : {}),
          ...(form.temperature !== '' ? { temperature: Number(form.temperature) } : {}),
        });
      }}
    >
      <label className={styles.field}>
        <span>模型 ID</span>
        <input
          value={form.id}
          onChange={(event) => setForm({ ...form, id: event.target.value })}
          disabled={disabled}
          required
        />
      </label>
      <label className={styles.field}>
        <span>模型类型</span>
        <select
          value={form.type}
          onChange={(event) => setForm({ ...form, type: event.target.value as ModelForm['type'] })}
          disabled={disabled}
        >
          <option value="decision">决策</option>
          <option value="vision">视觉</option>
          <option value="multimodal">多模态</option>
        </select>
      </label>
      <div className={styles.capabilityFields}>
        <span>能力</span>
        {(['decision', 'vision'] as const).map((capability) => (
          <label key={capability}>
            <input
              type="checkbox"
              checked={form.capabilities.includes(capability)}
              onChange={(event) => toggleCapability(capability, event.target.checked)}
              disabled={disabled}
            />
            {capability === 'decision' ? '决策' : '视觉'}
          </label>
        ))}
      </div>
      <label className={styles.field}>
        <span>最大 Token（可选）</span>
        <input
          type="number"
          value={form.maxTokens}
          onChange={(event) => setForm({ ...form, maxTokens: event.target.value })}
          disabled={disabled}
        />
      </label>
      <label className={styles.field}>
        <span>温度（可选）</span>
        <input
          type="number"
          step="any"
          value={form.temperature}
          onChange={(event) => setForm({ ...form, temperature: event.target.value })}
          disabled={disabled}
        />
      </label>
      <button
        type="submit"
        className={styles.ghostButton}
        disabled={disabled || form.capabilities.length === 0}
      >
        应用模型改动
      </button>
    </form>
  );
}

function AddModelForm({
  providerId,
  disabled,
  onAdd,
}: {
  providerId: string;
  disabled: boolean;
  onAdd: (id: string, model: AdminModelConfig) => boolean;
}) {
  const [form, setForm] = useState<ModelForm>(EMPTY_MODEL);
  const toggleCapability = (capability: Role, checked: boolean) =>
    setForm((current) => ({
      ...current,
      capabilities: checked
        ? [...new Set([...current.capabilities, capability])]
        : current.capabilities.filter((item) => item !== capability),
    }));
  return (
    <form
      className={styles.addModelForm}
      data-testid={`${testIds.adminAddModelFormPrefix}${providerId}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (!form.capabilities.length) return;
        const added = onAdd(form.id, {
          type: form.type,
          capabilities: form.capabilities,
          ...(form.maxTokens !== '' ? { maxTokens: Number(form.maxTokens) } : {}),
          ...(form.temperature !== '' ? { temperature: Number(form.temperature) } : {}),
        });
        if (added) setForm(EMPTY_MODEL);
      }}
    >
      <label className={styles.field}>
        <span>新增模型 ID</span>
        <input
          value={form.id}
          onChange={(event) => setForm({ ...form, id: event.target.value })}
          disabled={disabled}
          required
        />
      </label>
      <label className={styles.field}>
        <span>模型类型</span>
        <select
          value={form.type}
          onChange={(event) => setForm({ ...form, type: event.target.value as ModelForm['type'] })}
          disabled={disabled}
        >
          <option value="decision">决策</option>
          <option value="vision">视觉</option>
          <option value="multimodal">多模态</option>
        </select>
      </label>
      <div className={styles.capabilityFields}>
        <span>能力</span>
        {(['decision', 'vision'] as const).map((capability) => (
          <label key={capability}>
            <input
              type="checkbox"
              checked={form.capabilities.includes(capability)}
              onChange={(event) => toggleCapability(capability, event.target.checked)}
              disabled={disabled}
            />
            {capability === 'decision' ? '决策' : '视觉'}
          </label>
        ))}
      </div>
      <label className={styles.field}>
        <span>最大 Token（可选）</span>
        <input
          type="number"
          value={form.maxTokens}
          onChange={(event) => setForm({ ...form, maxTokens: event.target.value })}
          disabled={disabled}
        />
      </label>
      <label className={styles.field}>
        <span>温度（可选）</span>
        <input
          type="number"
          step="any"
          value={form.temperature}
          onChange={(event) => setForm({ ...form, temperature: event.target.value })}
          disabled={disabled}
        />
      </label>
      <button
        type="submit"
        className={styles.secondaryButton}
        disabled={disabled || !form.id || !form.capabilities.length}
      >
        加入本页草稿
      </button>
    </form>
  );
}

function providerStatus(provider: AdminProvider): string {
  return { disabled: '已停用', configured: '草稿已配置', ready: '运行正常', degraded: '存在异常' }[
    provider.status
  ];
}

function credentialStatus(provider: AdminProvider): string {
  const status = provider.credential.status;
  if (status === 'available') return '凭据可用';
  return {
    missing: '尚未录入凭据',
    unavailable: '凭据不可用',
    origin_mismatch: '地址变更，需重新录入凭据',
    revoked: '凭据已撤销',
  }[status];
}

function SectionState({
  title,
  detail,
  onRetry,
}: {
  title: string;
  detail?: string;
  onRetry?: () => void;
}) {
  return (
    <section className={styles.panel} role="status">
      <h2>{title}</h2>
      {detail && <p>{detail}</p>}
      {onRetry && (
        <button type="button" className={styles.secondaryButton} onClick={onRetry}>
          重试
        </button>
      )}
    </section>
  );
}
