/**
 * RAG Retrieval Evaluation: Recall@K, Precision@K, MRR, and Hit Rate
 *
 * Evaluates the LangChain + Qdrant retriever (`retriever.service.js`) against
 * `test/rag_eval/golden_datasets/retrieval_golden.json`.
 *
 * Targets:
 *   - Recall@K    >= 90.0%
 *   - Precision@K >= 90.0%
 */

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const retrieverService = require("../src/modules/ai/knowledge/retrieval/retriever.service");
const goldenDataset = require("./rag_eval/golden_datasets/retrieval_golden.json");

const TOP_K = 4;
const TARGET_RECALL = 0.90;
const TARGET_PRECISION = 0.90;

/**
 * Determine whether a retrieved chunk is relevant to a golden test case.
 * A chunk is relevant if its source/fileName matches `expected_documents`
 * OR it contains at least 2 of the `expected_keywords`.
 */
function isChunkRelevant(chunk, testCase) {
  const fileName = (chunk.fileName || chunk.source || "").toLowerCase();
  const expectedDocs = (testCase.expected_documents || []).map((d) => d.toLowerCase());
  const docMatch = expectedDocs.some((doc) => fileName.includes(doc));

  const text = (chunk.text || "").toLowerCase();
  const keywords = (testCase.expected_keywords || []).map((k) => k.toLowerCase());
  const keywordHits = keywords.filter((kw) => text.includes(kw)).length;
  const keywordMatch = keywords.length > 0 && keywordHits >= Math.min(2, keywords.length);

  return docMatch || keywordMatch;
}

/**
 * Compute Recall@K, Precision@K, and Reciprocal Rank for one query.
 */
function scoreRetrieval(retrievedDocs, testCase) {
  const expectedDocs = new Set(
    (testCase.expected_documents || []).map((d) => d.toLowerCase())
  );

  if (retrievedDocs.length === 0) {
    return { recall: 0, precision: 0, rr: 0, hit: false };
  }

  // Recall: fraction of expected_documents covered in top-K retrieved results
  const retrievedFiles = new Set(
    retrievedDocs
      .map((d) => (d.fileName || d.source || "").toLowerCase())
      .filter(Boolean)
  );

  let matchedExpectedDocs = 0;
  for (const expDoc of expectedDocs) {
    for (const retFile of retrievedFiles) {
      if (retFile.includes(expDoc)) {
        matchedExpectedDocs += 1;
        break;
      }
    }
  }
  const recall = expectedDocs.size > 0 ? matchedExpectedDocs / expectedDocs.size : 1;

  // Precision@K: fraction of retrieved chunks in top-K that are relevant
  let relevantCount = 0;
  let firstRelevantRank = null;

  retrievedDocs.forEach((doc, idx) => {
    if (isChunkRelevant(doc, testCase)) {
      relevantCount += 1;
      if (firstRelevantRank === null) {
        firstRelevantRank = idx + 1;
      }
    }
  });

  const precision = relevantCount / retrievedDocs.length;
  const rr = firstRelevantRank ? 1 / firstRelevantRank : 0;

  return {
    recall,
    precision,
    rr,
    hit: relevantCount > 0,
  };
}

async function run() {
  console.log("============================================================");
  console.log("  CapitalUp RAG Retrieval Evaluation (LangChain + Qdrant)   ");
  console.log("============================================================\n");
  console.log(`Dataset cases : ${goldenDataset.length}`);
  console.log(`Top-K         : ${TOP_K}`);
  console.log(`Targets       : Recall >= ${(TARGET_RECALL * 100).toFixed(0)}%, Precision >= ${(TARGET_PRECISION * 100).toFixed(0)}%\n`);

  const results = [];

  for (const item of goldenDataset) {
    const t0 = performance.now();
    const docs = await retrieverService.retrieve(item.question, TOP_K);
    const latencyMs = performance.now() - t0;

    const metrics = scoreRetrieval(docs, item);
    results.push({ id: item.id, category: item.category, latencyMs, ...metrics });

    const status =
      metrics.recall >= (item.min_recall || TARGET_RECALL) &&
      metrics.precision >= (item.min_precision || TARGET_PRECISION)
        ? "PASS"
        : "WARN";

    console.log(
      `[${status}] ${item.id} (${item.category}) | Recall: ${(metrics.recall * 100).toFixed(1)}% | Precision: ${(metrics.precision * 100).toFixed(1)}% | MRR: ${metrics.rr.toFixed(2)} | ${latencyMs.toFixed(1)}ms`
    );
  }

  const avgRecall = results.reduce((s, r) => s + r.recall, 0) / results.length;
  const avgPrecision = results.reduce((s, r) => s + r.precision, 0) / results.length;
  const avgMrr = results.reduce((s, r) => s + r.rr, 0) / results.length;
  const hitRate = results.filter((r) => r.hit).length / results.length;

  console.log("\n------------------------------------------------------------");
  console.log(`Average Recall@${TOP_K}    : ${(avgRecall * 100).toFixed(2)}% (Target >= ${(TARGET_RECALL * 100).toFixed(0)}%)`);
  console.log(`Average Precision@${TOP_K} : ${(avgPrecision * 100).toFixed(2)}% (Target >= ${(TARGET_PRECISION * 100).toFixed(0)}%)`);
  console.log(`Mean Reciprocal Rank : ${avgMrr.toFixed(4)}`);
  console.log(`Hit Rate             : ${(hitRate * 100).toFixed(2)}%`);
  console.log("------------------------------------------------------------\n");

  const passed = avgRecall >= TARGET_RECALL && avgPrecision >= TARGET_PRECISION;
  if (!passed) {
    console.error("FAIL: Retrieval metrics did not meet the 90% Recall & 90% Precision SLO.");
    process.exitCode = 1;
  } else {
    console.log("PASS: Retrieval meets 90%+ Recall and 90%+ Precision SLO.");
  }
}

run().catch((err) => {
  console.error("Retrieval eval crashed:", err);
  process.exit(1);
});
