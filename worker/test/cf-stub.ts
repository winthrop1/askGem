/** Stands in for the "cloudflare:workers" module, which only exists on Cloudflare. */
export class DurableObject<E = unknown> {
  constructor(
    protected ctx: any,
    protected env: E,
  ) {}
}
