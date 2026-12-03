/** Provider/SQL codes only: never log raw errors, bodies, keys, or query text. */
export function financialFailureCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && (/^[a-z0-9_]{1,80}$/.test(code) || /^[A-Z0-9]{5}$/.test(code))
    ? code : 'unknown_error';
}
