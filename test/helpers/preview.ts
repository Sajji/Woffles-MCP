/**
 * Apply calls (confirm=true) need the token their preview returned. Tests that
 * exercise the apply path directly get the same token from the registry, so
 * they do not have to run a preview (and its Collibra requests) first.
 */
export function withPreviewToken<T extends object>(
  registry: { previewTokenFor(name: string, args: any): string },
  name: string,
  args: T,
): T {
  return (args as { confirm?: unknown }).confirm === true ? { ...args, preview_token: registry.previewTokenFor(name, args) } : args;
}
