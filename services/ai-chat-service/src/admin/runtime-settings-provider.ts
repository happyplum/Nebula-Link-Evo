import { SettingsProvider, type SettingsNamespace } from '@deepseek-ai/dsh-settings';

/** In-memory projection used by the DSH adapter. Durable settings belong to GatewayConfigStore. */
export class RuntimeSettingsProvider extends SettingsProvider {
  readonly writable = true;
  private runtimeDocument: Record<string, unknown> = {};

  protected async load(): Promise<Record<string, unknown>> {
    return structuredClone(this.runtimeDocument);
  }

  protected async persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void> {
    this.runtimeDocument = { ...this.runtimeDocument, [String(ns)]: structuredClone(section) };
  }
}
