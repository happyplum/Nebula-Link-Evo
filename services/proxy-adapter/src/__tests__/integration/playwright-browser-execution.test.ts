import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  BrowserOperationDescriptor,
  BrowserOperationRequestV1,
} from '@nebula-link-evo/shared/types/browser-execution';
import type { BrowserService } from '../../browser-engine/index.js';
import { PlaywrightBrowserExecutionBrowser } from '../../browser-execution/playwright-browser.js';

describe('PlaywrightBrowserExecutionBrowser', () => {
  let browser: Browser;
  let page: Page;
  let executor: PlaywrightBrowserExecutionBrowser;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
    const browserService = {
      getTabs: async () => [
        { id: 'tab-1', url: page.url(), title: await page.title(), isActive: true },
      ],
      switchTab: async () => undefined,
      closeActiveTab: async () => undefined,
      getSimplifiedDOMV2: async () => ({ snapshot_id: 'snapshot-1' }),
      screenshot: async () => ({
        screenshot: (await page.screenshot()).toString('base64'),
        viewport: page.viewportSize(),
      }),
      withPage: async <T>(_owner: string, callback: (activePage: Page) => Promise<T>) =>
        callback(page),
      open: async () => undefined,
      close: async () => undefined,
      setOnStateChange: () => undefined,
    } as unknown as BrowserService;
    executor = new PlaywrightBrowserExecutionBrowser(browserService);
  });

  beforeEach(async () => {
    await page.setContent(`
      <label for="username">User name</label>
      <input id="username" />
      <button type="button" onclick="document.querySelector('#result').textContent = 'Created ' + document.querySelector('#username').value">Add user</button>
      <p id="result"></p>
    `);
  });

  afterAll(async () => {
    await browser.close();
  });

  it('resolves semantic locator candidates and performs visible form actions', async () => {
    const fill = request({
      kind: 'act',
      operation: 'fill',
      target: {
        semantic: '用户名输入框',
        candidates: [{ strategy: 'label', value: 'User name', exact: true }],
        expected: { cardinality: 'exactly_one', visible: true, editable: true },
      },
      args: { value: 'alice' },
    });
    const click = request({
      kind: 'act',
      operation: 'click',
      target: {
        semantic: '新增用户按钮',
        candidates: [{ strategy: 'role', role: 'button', name: 'Add user', exact: true }],
        expected: { cardinality: 'exactly_one', visible: true, enabled: true },
      },
    });

    const fillResult = await executor.execute(envelope(fill));
    const clickResult = await executor.execute(envelope(click));
    const observed = await executor.execute(
      envelope(
        request({
          kind: 'observe',
          operation: 'text',
          target: {
            semantic: '创建结果',
            candidates: [{ strategy: 'css', value: '#result' }],
            expected: { cardinality: 'exactly_one', visible: true },
          },
        })
      )
    );

    expect(fillResult.resolvedTarget).toMatchObject({ strategy: 'label', matchedCount: 1 });
    expect(clickResult.resolvedTarget).toMatchObject({ strategy: 'role', matchedCount: 1 });
    expect(observed.actual).toBe('Created alice');
  });

  it.each(['missing', 'disabled'])('waits for a %s button and clicks once', async (state) => {
    await page.setContent('<button disabled onclick="this.value++" value="0">Save</button>');
    await page.locator('button').evaluate((button, initial) => {
      if (initial === 'missing') button.remove();
      setTimeout(() => {
        button.removeAttribute('disabled');
        if (!button.isConnected) document.body.append(button);
      }, 300);
    }, state);

    const result = await executor.execute(saveButtonClick(2_000));
    expect(result.resolvedTarget).toMatchObject({ candidateIndex: 1, matchedCount: 1 });
    expect(await page.locator('button').getAttribute('value')).toBe('1');
  });

  it('keeps the last candidate diagnostics if the button stays disabled', async () => {
    await page.setContent('<button disabled>Save</button>');
    await expect(executor.execute(saveButtonClick(150))).rejects.toMatchObject({
      code: 'validation_failed',
      details: {
        candidates: [
          { strategy: 'test_id', count: 0, reason: 'cardinality' },
          { strategy: 'role', count: 1, reason: 'not_enabled' },
        ],
      },
    });
  });

  it('reports target ambiguity instead of silently picking the first match', async () => {
    await page.setContent('<button>Save</button><button>Save</button>');
    const ambiguous = request({
      kind: 'act',
      operation: 'click',
      target: {
        semantic: '保存按钮',
        candidates: [{ strategy: 'role', role: 'button', name: 'Save', exact: true }],
        expected: { cardinality: 'exactly_one', visible: true },
      },
    });

    await expect(executor.execute(envelope(ambiguous))).rejects.toMatchObject({
      code: 'validation_failed',
      details: { candidates: [{ strategy: 'role', count: 2, reason: 'cardinality' }] },
    });
  });

  it.each(['target_state', 'count'] as const)(
    'reports absence for %s only when every candidate is missing',
    async (operation) => {
      const target = {
        semantic: '新增用户按钮',
        candidates: [
          { strategy: 'test_id', value: 'old-add-user' },
          { strategy: 'role', role: 'button', name: 'Add user', exact: true },
        ],
        expected: { cardinality: 'zero_or_one' },
      } satisfies BrowserOperationRequestV1['target'];
      const observe = () =>
        executor.execute(envelope(request({ kind: 'observe', operation, target })));

      const present = await observe();
      expect(present.resolvedTarget).toMatchObject({ candidateIndex: 1, matchedCount: 1 });
      expect(present.actual).toEqual(
        operation === 'count' ? 1 : expect.objectContaining({ count: 1 })
      );

      await page.setContent('<p>User added</p>');
      const absent = await observe();
      expect(absent.resolvedTarget?.matchedCount).toBe(0);
      expect(absent.actual).toEqual(
        operation === 'count' ? 0 : expect.objectContaining({ count: 0, visible: false })
      );

      await page.setContent('<button>Add user</button><button>Add user</button>');
      await expect(observe()).rejects.toMatchObject({ code: 'validation_failed' });
    }
  );

  it('captures real PNG bytes and a serializable DOM snapshot from the active page', async () => {
    const screenshot = await executor.captureScreenshot('tab-1');
    const dom = await executor.captureDomSnapshot('tab-1');

    expect(screenshot.bytes.subarray(1, 4).toString('ascii')).toBe('PNG');
    expect(JSON.parse(dom.bytes.toString('utf8'))).toEqual({ snapshot_id: 'snapshot-1' });
    expect(dom.snapshotId).toBe('snapshot-1');
  });
});

function saveButtonClick(timeoutMs: number) {
  return envelope(
    request({
      kind: 'act',
      operation: 'click',
      deadlineAt: new Date(Date.now() + timeoutMs).toISOString(),
      target: {
        semantic: '保存按钮',
        candidates: [
          { strategy: 'test_id', value: 'old-save' },
          { strategy: 'role', role: 'button', name: 'Save', exact: true },
        ],
        expected: { cardinality: 'exactly_one', visible: true, enabled: true },
      },
    })
  );
}

function request(
  overrides: BrowserOperationDescriptor &
    Partial<Pick<BrowserOperationRequestV1, 'target' | 'deadlineAt'>>
): BrowserOperationRequestV1 {
  return {
    schema: 'nebula.browser.operation/1.0',
    operationId: crypto.randomUUID(),
    leaseSequence: 1,
    deadlineAt: new Date(Date.now() + 30_000).toISOString(),
    ...overrides,
  };
}

function envelope(requestValue: BrowserOperationRequestV1) {
  return {
    sessionId: 'session-1',
    leaseId: 'lease-1',
    leaseToken: 'secret',
    tabId: 'tab-1',
    request: requestValue,
  };
}
