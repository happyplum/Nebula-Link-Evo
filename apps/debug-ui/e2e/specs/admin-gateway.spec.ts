import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/test.fixture';

test.describe('AI 网关管理', () => {
  test('从管理首页配置供应商，发布、查看调用、导出并回滚', async ({ debugPage }) => {
    test.setTimeout(120_000);
    const fixture = JSON.parse(
      await readFile(
        join(process.env.NEBULA_E2E_RUN_ROOT ?? '', 'admin-provider-fixture-admin.json'),
        'utf8'
      )
    ) as { baseUrl: string; stateUrl: string };

    await debugPage.goto('/debug/#/overview');
    await expect(debugPage.getByRole('heading', { name: '运行总览' })).toBeVisible();
    await expect(debugPage.getByRole('link', { name: '管理供应商' })).toBeVisible();
    await debugPage.getByRole('link', { name: '配置模型和工具' }).click();
    await debugPage.getByRole('tab', { name: '配置管理' }).click();
    await debugPage.getByRole('button', { name: '从当前版本创建草稿' }).click();
    await expect(debugPage.getByText(/已创建配置草稿/u)).toBeVisible();

    const currentConfig = await readActiveConfig(debugPage);
    const startingRevisionId = currentConfig.revision.id;

    await debugPage.getByRole('link', { name: '供应商与模型' }).click();
    const addProviderForm = debugPage.getByTestId('admin-add-provider-form');
    await addProviderForm.getByLabel('供应商 ID').fill('local_fixture');
    await addProviderForm.getByLabel('显示名称').fill('本机模型上游');
    await addProviderForm.getByLabel('API 地址').fill(fixture.baseUrl);
    await addProviderForm.getByLabel('模型 ID').fill('chat-model');
    await addProviderForm.getByRole('button', { name: '加入本页草稿' }).click();

    const providerRow = debugPage.getByRole('article').filter({ hasText: '本机模型上游' });
    await expect(providerRow).toBeVisible();
    await providerRow.getByLabel('新增模型 ID').fill('chat-model-secondary');
    await providerRow.getByRole('button', { name: '加入本页草稿' }).click();
    await expect(providerRow).toContainText('chat-model-secondary');
    await debugPage.getByRole('button', { name: '保存草稿' }).first().click();
    await expect(debugPage.getByText('草稿已保存。')).toBeVisible();

    await providerRow.getByRole('button', { name: '录入 / 轮换密钥' }).click();
    await debugPage.getByLabel('API Key').fill('e2e-local-provider-key');
    await debugPage.getByRole('button', { name: '保存密钥版本' }).click();
    await expect(
      debugPage.getByText('新凭据已安全保存到草稿；发布草稿后，新工作才会使用它。')
    ).toBeVisible();

    await providerRow.getByRole('button', { name: '测试决策线路' }).click();
    await expect(providerRow.getByRole('status')).toContainText('连接成功', {
      timeout: 30_000,
    });
    await expect
      .poll(async () => (await readProviderState(fixture.stateUrl)).authorizedRequestCount)
      .toBeGreaterThan(0);

    await debugPage.getByRole('link', { name: '模型路由' }).click();
    await debugPage.getByRole('link', { name: '配置模型' }).click();
    await debugPage.getByRole('tab', { name: '配置管理' }).click();
    await debugPage.getByLabel('默认决策模型').selectOption('local_fixture/chat-model');
    await debugPage.getByRole('button', { name: '保存草稿' }).click();
    await expect(debugPage.getByText('草稿已保存。')).toBeVisible();
    await debugPage.getByRole('button', { name: '校验配置' }).click();
    await expect(debugPage.getByRole('status').filter({ hasText: '校验通过' })).toBeVisible();
    const publishResponse = debugPage.waitForResponse((response) =>
      response.url().includes('/api/v1/admin/config/publish')
    );
    await debugPage.getByRole('button', { name: '发布版本' }).click();
    const published = await publishResponse;
    expect(published.status(), JSON.stringify(published.request().postDataJSON())).toBe(200);
    await expect
      .poll(() => debugPage.getByRole('status').allTextContents())
      .toContain('配置已发布，新会话和新任务将使用当前版本。');
    await expect
      .poll(async () => (await readActiveConfig(debugPage)).revision.id)
      .toBeGreaterThan(startingRevisionId);

    const publishedConfig = await readActiveConfig(debugPage);
    expect(publishedConfig.config.defaults.decision).toBe('local_fixture/chat-model');

    const generateResponse = await debugPage.evaluate(async () => {
      const response = await fetch('/api/v1/ai/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'Reply with the local fixture response' }),
      });
      return { status: response.status, body: await response.json() };
    });
    expect(generateResponse.status, JSON.stringify(generateResponse.body)).toBe(200);
    expect(generateResponse.body).toMatchObject({
      success: true,
      text: 'Local fixture response',
      model: 'local_fixture/chat-model',
    });

    await debugPage.getByRole('link', { name: '调用与 Token' }).click();
    const callRow = debugPage.getByRole('row').filter({ hasText: '独立生成' });
    await expect(callRow).toContainText('local_fixture');
    await expect(callRow).toContainText('独立生成');
    await expect(callRow).toContainText('成功');
    await expect(callRow).toContainText('入 7 · 出 3');
    await expect(callRow).toContainText('chat-model');

    await debugPage.getByRole('link', { name: '配置管理' }).click();
    await debugPage.getByRole('tab', { name: '配置管理' }).click();
    const downloadPromise = debugPage.waitForEvent('download');
    await debugPage.getByRole('button', { name: '导出脱敏配置' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('nebula-ai-config-redacted.json');
    const exportPath = await download.path();
    if (!exportPath) throw new Error('The exported configuration did not create a download file.');
    const exported = await readFile(exportPath, 'utf8');
    expect(exported).toContain('local_fixture');
    expect(exported).not.toContain('e2e-local-provider-key');

    const originalRevision = debugPage
      .getByText('版本 ' + startingRevisionId, { exact: true })
      .locator('../..');
    debugPage.once('dialog', (dialog) => dialog.accept());
    await originalRevision.getByRole('button', { name: '回滚此版本' }).click();
    await expect(debugPage.getByText('已从历史版本创建新配置版本。')).toBeVisible();
    await expect
      .poll(async () => (await readActiveConfig(debugPage)).config.defaults.decision)
      .toBe('test/decision');

    const finalState = await readProviderState(fixture.stateUrl);
    expect(finalState.authorizedRequestCount).toBeGreaterThanOrEqual(2);
    await debugPage.getByRole('link', { name: '浏览器调试' }).click();
    await expect(debugPage.getByTestId('debug-shell')).toBeVisible();
    await expect(debugPage).toHaveURL(/\/debug\/#\/$/u);
  });
});

async function readActiveConfig(page: Page) {
  const result = await page.evaluate(async () => {
    const response = await fetch('/api/v1/admin/config/active');
    return { ok: response.ok, body: await response.json() };
  });
  expect(result.ok).toBeTruthy();
  return result.body as {
    revision: { id: number };
    config: { defaults: { decision: string } };
  };
}

async function readProviderState(url: string): Promise<{
  requestCount: number;
  authorizedRequestCount: number;
}> {
  const response = await fetch(url);
  expect(response.ok).toBeTruthy();
  return response.json() as Promise<{ requestCount: number; authorizedRequestCount: number }>;
}
