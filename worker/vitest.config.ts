import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Use grammY's web build in tests, the same one Cloudflare runs, so it calls the global fetch we fake.
export default defineConfig({
  resolve: {
    alias: [{ find: /^grammy$/, replacement: fileURLToPath(new URL("./node_modules/grammy/out/web.mjs", import.meta.url)) }],
  },
  test: { include: ["test/**/*.test.ts"] },
});
