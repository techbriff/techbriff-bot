export type TemplateRow = {
  eventType: string;
  waTemplateName: string;
  language: string;
  variables: string[];
  fallbackText: string;
};

export class MissingVariableError extends Error {
  constructor(public readonly path: string) {
    super(`variavel_ausente: ${path}`);
  }
}

function lookup(payload: object, path: string): string {
  let cur: any = payload;
  for (const k of path.split('.')) cur = cur == null ? undefined : cur[k];
  if (cur === undefined || cur === null || cur === '' || typeof cur === 'object') throw new MissingVariableError(path);
  return String(cur);
}

export function renderTemplateParams(t: TemplateRow, payload: object): string[] {
  return t.variables.map((p) => lookup(payload, p));
}

export function renderFallback(t: TemplateRow, payload: object): string {
  return t.fallbackText.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, p: string) => lookup(payload, p));
}
