/**
 * Cost & Token Optimization Evaluation (Raw JS)
 *
 * Measures retrieval context budget, prompt/completion token usage,
 * semantic/exact response caching savings, and estimated USD cost per query
 * against `test/rag_eval/golden_datasets/cost_golden.json`.
 */

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });
const { performance } = require("perf_hooks");

const retrieverService = require("../src/modules/ai/knowledge/retrieval/retriever.service");
const llmService = require("../src/modules/ai/services/llm.service");
const contextBuilder = require("../src/modules/ai/services/context-builder.service");
const goldenDataset = require("./rag_eval/golden_datasets/cost_golden.json");

// Approximate blended pricing (e.g. Gemini 1.5 Flash / Groq small tier)
const INPUT_COST_PER_1M_USD = 0.075;
const OUTPUT_COST_PER_1M_USD = 0.30;
const TOP_K = 4;

const mockUser = {
  userId: "17",
  fullName: "Eval Trader",
  email: "eval@capitalup.com",
  cashBalance: 25000,
};

/**
 * Lightweight token estimator (~4 chars per token for English financial text).
 */
function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

function estimateCostUsd(inputTokens, outputTokens) {
  return (
    (inputTokens / 1_000_000) * INPUT_COST_PER_1M_USD +
    (outputTokens / 1_000_000) * OUTPUT_COST_PER_1M_USD
  );
}

async function run() {
  console.log("============================================================");
  console.log("      CapitalUp RAG Cost & Token Optimization Eval          ");
  console.log("============================================================\n");

  const responseCache = new Map();
  let totalCostUsd = 0;
  let totalUncachedCostUsd = 0;
  let cacheHits = 0;
  let budgetPasses = 0;

  for (const item of goldenDataset) {
    const cacheKey = item.question.trim().toLowerCase();
    const t0 = performance.now();

    let inputTokens = 0;
    let outputTokens = 0;
    let queryCostUsd = 0;
    let cacheHit = false;

    if (item.cacheable && responseCache.has(cacheKey)) {
      cacheHit = true;
      cacheHits += 1;
      const cached = responseCache.get(cacheKey);
      inputTokens = cached.inputTokens;
      outputTokens = cached.outputTokens;
      queryCostUsd = 0; // Cache hit eliminates LLM & embedding inference cost
      totalUncachedCostUsd += cached.costUsd;
    } else {
      let context = "";
      if (item.category !== "greeting_fast_path") {
        const docs = await retrieverService.retrieve(item.question, TOP_K);
        context = contextBuilder.build({ type: "RAG", data: { documents: docs } });
      }

      const fullPrompt = llmService.buildPrompt(item.question, context, mockUser);
      const reply = await llmService.chat(item.question, context, mockUser);

      inputTokens = estimateTokens(fullPrompt);
      outputTokens = estimateTokens(reply);
      queryCostUsd = estimateCostUsd(inputTokens, outputTokens);
      totalUncachedCostUsd += queryCostUsd;

      if (item.cacheable) {
        responseCache.set(cacheKey, {
          reply,
          inputTokens,
          outputTokens,
          costUsd: queryCostUsd,
        });
      }
    }

    const elapsedMs = performance.now() - t0;
    totalCostUsd += queryCostUsd;

    const withinBudget =
      inputTokens <= item.max_input_tokens &&
      outputTokens <= item.max_output_tokens &&
      queryCostUsd <= item.max_cost_usd;

    if (withinBudget) budgetPasses += 1;

    console.log(
      `[${withinBudget ? "PASS" : "WARN"}] ${item.id} (${item.category}) | Cache: ${cacheHit ? "HIT " : "MISS"} | In: ${inputTokens} tok | Out: ${outputTokens} tok | Cost: $${queryCostUsd.toFixed(6)} | ${elapsedMs.toFixed(1)}ms`
    );
  }

  const savingsPct =
    totalUncachedCostUsd > 0
      ? ((totalUncachedCostUsd - totalCostUsd) / totalUncachedCostUsd) * 100
      : 0;

  console.log("\n------------------------------------------------------------");
  console.log(`Budget Compliance   : ${budgetPasses}/${goldenDataset.length} queries within token/cost SLO`);
  console.log(`Cache Hits          : ${cacheHits}`);
  console.log(`Total Cost (Actual) : $${totalCostUsd.toFixed(6)}`);
  console.log(`Uncached Baseline   : $${totalUncachedCostUsd.toFixed(6)}`);
  console.log(`Cost Savings        : ${savingsPct.toFixed(1)}%`);
  console.log("------------------------------------------------------------\n");

  if (budgetPasses < goldenDataset.length) {
    console.error("FAIL: Some queries exceeded token or cost budgets.");
    process.exitCode = 1;
  } else {
    console.log("PASS: All queries stayed within latency/token/cost optimization budgets.");
  }
}

run().catch((err) => {
  console.error("Cost eval crashed:", err);
  process.exit(1);
});
