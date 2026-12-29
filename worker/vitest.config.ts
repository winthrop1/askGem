import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Use grammY's web build in tests, the same one Cloudflare runs, so it calls the global fetch we fake.
export default defineConfig({
  resolve: {
    alias: [
      { find: /^grammy$/, replacement: here("./node_modules/grammy/out/web.mjs") },
      { find: /^cloudflare:workers$/, replacement: here("./test/cf-stub.ts") },
    ],
  },
  test: { include: ["test/**/*.test.ts"] },
});
