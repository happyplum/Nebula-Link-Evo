import { setTimeout as delay } from 'node:timers/promises';
import type { Locator, Page } from 'playwright';
import { BrowserService } from '../browser-engine/index.js';
import { BrowserExecutionError } from './errors.js';
import type { BrowserExecutionBrowser } from './service.js';
import type {
  BrowserRawArtifact,
  BrowserLocatorCandidate,
  BrowserOperationExecutionResult,
  BrowserOperationRequestV1,
  BrowserTargetRefV1,
  ExecuteBrowserOperationInput,
  ResolvedBrowserTarget,
} from './types.js';

const OWNER = 'browser-execution';
const ALLOWED_KEYS = new Set([
  'Enter',
  'Tab',
  'Escape',
  'Space',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);
const ALLOWED_MODIFIERS = new Set(['Alt', 'Control', 'Meta', 'Shift']);

interface ResolvedLocator {
  locator: Locator;
  target: ResolvedBrowserTarget;
}

export class PlaywrightBrowserExecutionBrowser implements BrowserExecutionBrowser {
  constructor(private readonly browserService: BrowserService = BrowserService.getInstance()) {}

  async open(options: {
    viewport: { width: number; height: number };
    cdpPort: number;
  }): Promise<void> {
    await this.browserService.open(false, options.viewport, options.cdpPort, OWNER);
  }

  async close(): Promise<void> {
    await this.browserService.close(OWNER);
  }

  async getTabs() {
    return this.browserService.getTabs(OWNER);
  }

  setOnUnexpectedStateChange(callback: (reason: string) => void): void {
    this.browserService.setOnStateChange(callback);
  }

  async execute(input: ExecuteBrowserOperationInput): Promise<BrowserOperationExecutionResult> {
    await this.selectTab(input.tabId);

    const { request } = input;
    if (request.operation === 'tabs') {
      return { actual: await this.browserService.getTabs(OWNER) };
    }
    if (request.operation === 'switch_tab') {
      const { tabId } = request.args;
      await this.browserService.switchTab(tabId, OWNER);
      return { actual: { activeTabId: tabId } };
    }
    if (request.operation === 'close_tab') {
      const { returnToTabId } = request.args;
      await this.browserService.closeActiveTab(returnToTabId, OWNER);
      return { actual: { activeTabId: returnToTabId } };
    }

    return this.browserService.withPage(OWNER, async (page) => this.executeOnPage(page, request));
  }

  async captureScreenshot(tabId?: string): Promise<BrowserRawArtifact> {
    await this.selectTab(tabId);
    const { screenshot } = await this.browserService.screenshot(false, OWNER);
    return {
      kind: 'screenshot',
      mimeType: 'image/png',
      bytes: Buffer.from(screenshot, 'base64'),
    };
  }

  async captureDomSnapshot(tabId?: string): Promise<BrowserRawArtifact> {
    await this.selectTab(tabId);
    const snapshot = await this.browserService.getSimplifiedDOMV2(OWNER);
    return {
      kind: 'dom_snapshot',
      mimeType: 'application/json',
      bytes: Buffer.from(JSON.stringify(snapshot)),
      snapshotId: snapshot.snapshot_id,
    };
  }

  private async selectTab(tabId?: string): Promise<void> {
    if (!tabId) return;
    const tabs = await this.browserService.getTabs(OWNER);
    const active = tabs.find((tab) => tab.isActive);
    if (active?.id !== tabId) {
      await this.browserService.switchTab(tabId, OWNER);
    }
  }

  private async executeOnPage(
    page: Page,
    request: BrowserOperationRequestV1
  ): Promise<BrowserOperationExecutionResult> {
    switch (request.operation) {
      case 'page_state':
        return {
          actual: {
            url: page.url(),
            title: await page.title(),
            viewport: page.viewportSize(),
          },
        };
      case 'dom_snapshot':
        return { actual: { captured: true } };
      case 'url':
        return { actual: page.url() };
      case 'title':
        return { actual: await page.title() };
      case 'navigate': {
        const { url, waitUntil = 'domcontentloaded' } = request.args;
        if (!['commit', 'domcontentloaded', 'load'].includes(waitUntil)) {
          throw new BrowserExecutionError('validation_failed', 'navigate.waitUntil is invalid');
        }
        await page.goto(url, {
          waitUntil: waitUntil as 'commit' | 'domcontentloaded' | 'load',
          timeout: remainingTimeout(request.deadlineAt),
        });
        return { actual: { url: page.url(), title: await page.title() } };
      }
      case 'press': {
        const key = parseKey(request);
        if (request.target) {
          const resolved = await resolveTarget(page, request);
          await resolved.locator.press(key, { timeout: remainingTimeout(request.deadlineAt) });
          return { resolvedTarget: resolved.target };
        }
        await page.keyboard.press(key);
        return {};
      }
      case 'scroll': {
        const { direction, amount } = request.args;
        if (!['up', 'down', 'left', 'right'].includes(direction) || amount < 1 || amount > 5000) {
          throw new BrowserExecutionError('validation_failed', 'scroll arguments are invalid');
        }
        const x = direction === 'left' ? -amount : direction === 'right' ? amount : 0;
        const y = direction === 'up' ? -amount : direction === 'down' ? amount : 0;
        if (request.target) {
          const resolved = await resolveTarget(page, request);
          await resolved.locator.evaluate(
            (element, delta) => {
              element.scrollBy(delta.x, delta.y);
            },
            { x, y },
            { timeout: remainingTimeout(request.deadlineAt) }
          );
          return { resolvedTarget: resolved.target };
        }
        await page.mouse.wheel(x, y);
        return {};
      }
      default:
        return this.executeTargetOperation(page, request);
    }
  }

  private async executeTargetOperation(
    page: Page,
    request: BrowserOperationRequestV1
  ): Promise<BrowserOperationExecutionResult> {
    const resolved = await resolveTarget(page, request);
    const locator = resolved.locator;

    switch (request.operation) {
      case 'target_state': {
        const count = resolved.target.matchedCount;
        const first = locator.first();
        return {
          resolvedTarget: resolved.target,
          actual: {
            count,
            visible: count > 0 && (await first.isVisible().catch(() => false)),
            enabled: count > 0 && (await first.isEnabled().catch(() => false)),
            editable: count > 0 && (await first.isEditable().catch(() => false)),
            checked: count > 0 && (await first.isChecked().catch(() => false)),
          },
        };
      }
      case 'text':
        return { resolvedTarget: resolved.target, actual: await locator.first().textContent() };
      case 'value':
        return { resolvedTarget: resolved.target, actual: await locator.first().inputValue() };
      case 'attribute':
        return {
          resolvedTarget: resolved.target,
          actual: await locator.first().getAttribute(request.args.name),
        };
      case 'count':
        return { resolvedTarget: resolved.target, actual: resolved.target.matchedCount };
      case 'click':
        await locator.click({
          button: optionalMouseButton(request),
          clickCount: optionalClickCount(request),
          timeout: remainingTimeout(request.deadlineAt),
        });
        break;
      case 'fill':
        await locator.fill(request.args.value, {
          timeout: remainingTimeout(request.deadlineAt),
        });
        break;
      case 'type_text': {
        const delay = request.args.delayMs ?? 0;
        if (!Number.isInteger(delay) || delay < 0 || delay > 100) {
          throw new BrowserExecutionError('validation_failed', 'type_text.delayMs is invalid');
        }
        await locator.pressSequentially(request.args.value, {
          delay,
          timeout: remainingTimeout(request.deadlineAt),
        });
        break;
      }
      case 'select_option':
        await locator.selectOption(request.args.values, {
          timeout: remainingTimeout(request.deadlineAt),
        });
        break;
      case 'check':
        await locator.check({ timeout: remainingTimeout(request.deadlineAt) });
        break;
      case 'uncheck':
        await locator.uncheck({ timeout: remainingTimeout(request.deadlineAt) });
        break;
      case 'focus':
        await locator.focus({ timeout: remainingTimeout(request.deadlineAt) });
        break;
      case 'blur':
        await locator.blur({ timeout: remainingTimeout(request.deadlineAt) });
        break;
      case 'hover':
        await locator.hover({ timeout: remainingTimeout(request.deadlineAt) });
        break;
      default:
        throw new BrowserExecutionError(
          'validation_failed',
          `Browser operation ${request.operation} is not implemented`
        );
    }
    return { resolvedTarget: resolved.target };
  }
}

async function resolveTarget(
  page: Page,
  request: BrowserOperationRequestV1
): Promise<ResolvedLocator> {
  const { target } = request;
  if (!target) {
    throw new BrowserExecutionError(
      'validation_failed',
      `Browser operation ${request.operation} requires a target`
    );
  }
  if (!target.semantic.trim() || target.candidates.length === 0) {
    throw new BrowserExecutionError('validation_failed', 'Browser target is incomplete');
  }

  const allowMissing =
    (request.operation === 'count' || request.operation === 'target_state') &&
    target.expected.cardinality === 'zero_or_one';
  const allowMany = request.operation === 'count' && target.expected.cardinality === 'at_least_one';
  const deadline = request.kind === 'act' ? Date.now() + remainingTimeout(request.deadlineAt) : 0;
  const failures: Array<{ strategy: string; count: number; reason: string }> = [];
  // Recheck only the locators. The caller issues the action once after resolution.
  do {
    failures.length = 0;
    let missing: ResolvedLocator | undefined;
    for (const [index, candidate] of target.candidates.entries()) {
      const locator = locatorForCandidate(page, candidate);
      const count = await locator.count();
      const resolved = {
        locator,
        target: {
          semantic: target.semantic,
          strategy: candidate.strategy,
          candidateIndex: index,
          matchedCount: count,
        },
      };
      if (count === 0 && allowMissing) {
        // A stale candidate cannot prove absence while another candidate still matches.
        missing ??= resolved;
        continue;
      }
      if (count === 0 || (count > 1 && !allowMany)) {
        failures.push({ strategy: candidate.strategy, count, reason: 'cardinality' });
        continue;
      }
      const reason = await unmetExpectation(locator.first(), target.expected);
      if (reason) {
        failures.push({ strategy: candidate.strategy, count, reason });
        continue;
      }
      return resolved;
    }
    if (missing && failures.length === 0) return missing;

    const remaining = deadline - Date.now();
    if (remaining <= 0 || failures.some((failure) => failure.count > 1)) break;
    await delay(Math.min(50, remaining));
  } while (Date.now() < deadline);

  throw new BrowserExecutionError(
    'validation_failed',
    `Browser target could not be resolved uniquely: ${target.semantic}`,
    { details: { candidates: failures } }
  );
}

async function unmetExpectation(locator: Locator, expected: BrowserTargetRefV1['expected']) {
  if (expected.visible && !(await locator.isVisible())) return 'not_visible';
  if (expected.enabled && !(await locator.isEnabled())) return 'not_enabled';
  if (expected.editable && !(await locator.isEditable())) return 'not_editable';
}

function locatorForCandidate(page: Page, candidate: BrowserLocatorCandidate): Locator {
  switch (candidate.strategy) {
    case 'role':
      return page.getByRole(candidate.role as Parameters<Page['getByRole']>[0], {
        ...(candidate.name !== undefined ? { name: candidate.name } : {}),
        exact: candidate.exact,
      });
    case 'test_id':
      return page.getByTestId(candidate.value);
    case 'label':
      return page.getByLabel(candidate.value, { exact: candidate.exact });
    case 'placeholder':
      return page.getByPlaceholder(candidate.value, { exact: candidate.exact });
    case 'text':
      return page.getByText(candidate.value, { exact: candidate.exact });
    case 'css':
      return page.locator(candidate.value);
    case 'xpath':
      return page.locator(`xpath=${candidate.value}`);
  }
}

function optionalMouseButton(
  request: Extract<BrowserOperationRequestV1, { operation: 'click' }>
): 'left' | 'middle' | 'right' | undefined {
  return request.args?.button;
}

function optionalClickCount(
  request: Extract<BrowserOperationRequestV1, { operation: 'click' }>
): 1 | 2 | undefined {
  return request.args?.clickCount;
}

function parseKey(request: Extract<BrowserOperationRequestV1, { operation: 'press' }>): string {
  const { key: raw } = request.args;
  if (typeof raw === 'string') {
    if (!ALLOWED_KEYS.has(raw)) {
      throw new BrowserExecutionError('validation_failed', 'press.key is not allowed');
    }
    return raw;
  }
  const { key, modifiers } = raw;
  if (!ALLOWED_KEYS.has(key) || modifiers.some((item) => !ALLOWED_MODIFIERS.has(item))) {
    throw new BrowserExecutionError('validation_failed', 'press.key is invalid');
  }
  return [...new Set(modifiers), key].join('+');
}

function remainingTimeout(deadlineAt: string): number {
  const remaining = new Date(deadlineAt).getTime() - Date.now();
  if (remaining <= 0) {
    throw new BrowserExecutionError('state_conflict', 'Browser operation deadline has passed');
  }
  return Math.min(remaining, 30_000);
}
