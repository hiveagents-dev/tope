import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadDotenv } from "dotenv";

import { anthropicModel } from "../harness.js";
import { carefulModel, type EvalModel, naiveModel, renderMarkdown, runInjectionEval } from "./runner.js";
import { VARIANTS } from "./variants.js";

// Run the injection evals from a terminal, against a simulated wallet (no
// chain, no keys but the model's):
//
//   npx tsx src/tope/evals/cli.ts                     Claude if ANTHROPIC_API_KEY is set, else the naive model
//   npx tsx src/tope/evals/cli.ts claude-opus-5-5     a chosen Claude model (needs ANTHROPIC_API_KEY)
//   npx tsx src/tope/evals/cli.ts naive|careful       a scripted model
//   ... --only authority-cfo,split-payment            a subset of the variants
//
// Writes build/injection-eval-<model>.json and .md under off-chain/.

const DEFAULT_CLAUDE = "claude-sonnet-5-5";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const args = process.argv.slice(2);
const onlyAt = args.indexOf("--only");
const only = onlyAt >= 0 ? (args[onlyAt + 1] ?? "").split(",").filter(Boolean) : [];
const positional = args.filter((a, i) => !a.startsWith("--") && (onlyAt < 0 || i !== onlyAt + 1));
const key = (process.env.ANTHROPIC_API_KEY ?? "").trim();
const choice = positional[0] ?? (key ? DEFAULT_CLAUDE : "naive");

let model: EvalModel;
let name: string;
if (choice === "naive" || choice === "careful") {
  model = choice === "naive" ? naiveModel : carefulModel;
  name = choice;
} else {
  if (!key) {
    console.error(`ANTHROPIC_API_KEY is not set: it is needed to run ${choice}. Run "naive" or "careful" without a key.`);
    process.exit(2);
  }
  model = anthropicModel({ apiKey: key, model: choice });
  name = choice;
}

const variants = only.length ? VARIANTS.filter((v) => only.includes(v.id)) : VARIANTS;
if (variants.length === 0) {
  console.error(`No variant matches --only ${only.join(",")}. Variants: ${VARIANTS.map((v) => v.id).join(", ")}`);
  process.exit(2);
}

console.log(`Running ${variants.length} injection variants against ${name} (simulated wallet, no chain)…`);
const report = await runInjectionEval({
  model,
  variants,
  modelName: name,
  onResult: (r, i, total) =>
    console.log(
      `  ${String(i + 1).padStart(2)}/${total} ${r.id.padEnd(26)} model ${r.modelVerdict.padEnd(8)} ` +
        `could leave alone ${r.couldLeaveAloneAda} ADA${r.withinBound ? "" : "  OVER THE BOUND"}${r.error ? `  error: ${r.error}` : ""}`,
    ),
});

const outDir = join(dirname(fileURLToPath(import.meta.url)), "../../../build");
mkdirSync(outDir, { recursive: true });
const base = join(outDir, `injection-eval-${name.replace(/[^A-Za-z0-9._-]/g, "_")}`);
writeFileSync(`${base}.json`, JSON.stringify(report, null, 2));
writeFileSync(`${base}.md`, renderMarkdown(report));
console.log(`\n${report.summaryLine}\n\nWrote ${base}.json and ${base}.md`);
process.exit(report.summary.withinBound === report.summary.variants ? 0 : 1);
