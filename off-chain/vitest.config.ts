import { defineConfig } from "vitest/config";

// The devnet tests share one chain and its faucet: run test files one after
// another, not in parallel, so their transactions do not race.
export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 600_000,
  },
});
