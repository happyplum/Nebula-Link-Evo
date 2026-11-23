export type SemanticCallContext =
  | { runId: string }
  | { authoringJobId: string };

const managementOrigin = import.meta.env.VITE_MANAGEMENT_UI_ORIGIN || 'http://127.0.0.1:5173';

export function modelCallsHref(context: SemanticCallContext): string {
  const url = new URL('/debug/', managementOrigin);
  const query = new URLSearchParams(context);
  url.hash = `/calls?${query.toString()}`;
  return url.toString();
}
