import { defineConfig } from "vitest/config";

// Unit tests cover pure functions, so they skip the Cloudflare Vite plugin.
export default defineConfig({ test: { include: ["test/*.test.ts"] } });
