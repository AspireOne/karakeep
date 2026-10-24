/// <reference types="vitest" />

import { defineConfig } from "vitest/config";

// The app imports its own root modules by bare specifier ("network", "utils"),
// which tsc resolves through tsconfig's baseUrl. Vite needs this to resolve
// them the same way. (Other packages still do it with the older
// vite-tsconfig-paths plugin.)
export default defineConfig({
  resolve: { tsconfigPaths: true },
});
