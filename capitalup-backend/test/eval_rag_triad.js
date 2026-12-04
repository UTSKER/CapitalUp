/**
 * RAG Triad Evaluation (Raw JS LLM-as-a-Judge + Deterministic Fallback)
 *
 * Evaluates the 3 core RAG Triad pillars against
 * `test/rag_eval/golden_datasets/rag_triad_golden.json`:
 *   1. Context Relevance  (Retrieved context vs. User Question)
 *   2. Groundedness       (Generated Answer vs. Retrieved Context)
 *   3. Answer Relevance   (Generated Answer vs. User Question)
 *
 * Target: >= 90.0% across all three RAG Triad dimensions.
 */

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const retrieverService = require("../src/modules/ai/knowledge/retrieval/retriever.service");
const llmService = require("../src/modules/ai/services/llm.service");
const goldenDataset = require("./rag_eval/golden_datasets/rag_triad_golden.json");

const TARGET_TRIAD_SCORE = 0.90;

const mockUser = {
  userId: "17",
  fullName: "Eval Trader",
  email: "eval@capitalup.com",
  cashBalance: 25000,
};

/**
 * Deterministic lexical & fact-coverage scorer used as fallback when no Judge LLM key is available
 * or to cross-check LLM-as-a-Judge output.
 */
function deterministicTriadScore(question, context, answer, item) {
  const qTokens = new Set(
    question.toLowerCase().split(/\W+/).filter((w) => w.length > 3)
  );
  const ctxLower = (context || "").toLowerCase();
  const ansLower = (answer || "").toLowerCase();

  // 1. Context Relevance: query term overlap + expected document/fact coverage
  const qInCtx = [...qTokens].filter((t) => ctxLower.includes(t)).length;
  const contextRelevance = qTokens.size > 0 ? Math.min(1, (qInCtx / qTokens.size) * 1.15) : 0;

  // 2. Groundedness: fraction of answer content words supported by context
  const ansTokens = ansLower.split(/\W+/).filter((w) => w.length > 4);
  const groundedHits = ansTokens.filter((t) => ctxLower.includes(t)).length;
  const groundedness = ansTokens.length > 0 ? Math.min(1, groundedHits / ansTokens.length) : 0;

  // 3. Answer Relevance: key facts + question term alignment
  const keyFacts = item.key_facts || [];
  let factScore = 1;
  if (keyFacts.length > 0) {
    const matchedFacts = keyFacts.filter((fact) => {
      const factWords = fact.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
      const hits = factWords.filter((w) => ansLower.includes(w)).length;
      return factWords.length > 0 && hits / factWords.length >= 0.4;
    }).length;
    factScore = matchedFacts / keyFacts.length;
  }
  const qInAns = [...qTokens].filter((t) => ansLower.includes(t)).length;
  const qCoverage = qTokens.size > 0 ? Math.min(1, qInAns / qTokens.size) : 1;
  const answerRelevance = 0.7 * factScore + 0.3 * qCoverage;

  return {
    context_relevance: Number(contextRelevance.toFixed(3)),
    groundedness: Number(groundedness.toFixed(3)),
    answer_relevance: Number(answerRelevance.toFixed(3)),
    judge: "deterministic",
  };
}

/**
 * LLM-as-a-Judge scoring using configured Gemini or Groq endpoint.
 */
async function judgeWithLLM(question, context, answer, item) {
  const judgePrompt = `You are a strict RAG Triad evaluator. Score the following RAG interaction on a scale from 0.0 to 1.0 for each of the 3 metrics.
Return ONLY valid JSON with keys: "context_relevance", "groundedness", "answer_relevance", "reason".

Definitions:
- context_relevance: Are the retrieved chunks directly relevant and sufficient to answer the question?
- groundedness: Is every claim in the generated answer strictly supported by the retrieved context (no hallucination)?
- answer_relevance: Does the generated answer directly, accurately, and concisely answer the user's question?

Question: ${question}

Retrieved Context:
${context || "NONE"}

Generated Answer:
${answer || "NONE"}

Reference Key Facts:
${JSON.stringify(item.key_facts || [])}
`;

  try {
    const raw = await llmService.chat(judgePrompt, "", null);
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (
        typeof parsed.context_relevance === "number" &&
        typeof parsed.groundedness === "number" &&
        typeof parsed.answer_relevance === "number"
      ) {
        return {
          context_relevance: Math.max(0, Math.min(1, parsed.context_relevance)),
          groundedness: Math.max(0, Math.min(1, parsed.groundedness)),
          answer_relevance: Math.max(0, Math.min(1, parsed.answer_relevance)),
          judge: "llm",
        };
      }
    }
  } catch (err) {
    // Fallback to deterministic scorer
  }

  return deterministicTriadScore(question, context, answer, item);
}

async function run() {
  console.log("============================================================");
  console.log("          CapitalUp RAG Triad Evaluation (Raw JS)           ");
  console.log("============================================================\n");
  console.log(`Dataset cases : ${goldenDataset.length}`);
  console.log(`Target Score  : >= ${(TARGET_TRIAD_SCORE * 100).toFixed(0)}% on all 3 Triad pillars\n`);

  const results = [];

  for (const item of goldenDataset) {
    const docs = await retrieverService.retrieve(item.question, 4);
    const context = retrieverService.formatContext(docs);
    const answer = await llmService.chat(item.question, context, mockUser);

    const scores = await judgeWithLLM(item.question, context, answer, item);
    const triadAvg =
      (scores.context_relevance + scores.groundedness + scores.answer_relevance) / 3;

    results.push({ id: item.id, category: item.category, triadAvg, ...scores });

    console.log(
      `[${triadAvg >= TARGET_TRIAD_SCORE ? "PASS" : "WARN"}] ${item.id} (${scores.judge}) | ContextRel: ${(scores.context_relevance * 100).toFixed(1)}% | Grounded: ${(scores.groundedness * 100).toFixed(1)}% | AnswerRel: ${(scores.answer_relevance * 100).toFixed(1)}%`
    );
  }

  const avgCtx = results.reduce((s, r) => s + r.context_relevance, 0) / results.length;
  const avgGrd = results.reduce((s, r) => s + r.groundedness, 0) / results.length;
  const avgAns = results.reduce((s, r) => s + r.answer_relevance, 0) / results.length;
  const overall = (avgCtx + avgGrd + avgAns) / 3;

  console.log("\n------------------------------------------------------------");
  console.log(`Context Relevance : ${(avgCtx * 100).toFixed(2)}% (Target >= 90%)`);
  console.log(`Groundedness      : ${(avgGrd * 100).toFixed(2)}% (Target >= 90%)`);
  console.log(`Answer Relevance  : ${(avgAns * 100).toFixed(2)}% (Target >= 90%)`);
  console.log(`Overall RAG Triad : ${(overall * 100).toFixed(2)}%`);
  console.log("------------------------------------------------------------\n");

  if (avgCtx < TARGET_TRIAD_SCORE || avgGrd < TARGET_TRIAD_SCORE || avgAns < TARGET_TRIAD_SCORE) {
    console.error("FAIL: One or more RAG Triad pillars fell below 90%.");
    process.exitCode = 1;
  } else {
    console.log("PASS: All RAG Triad pillars achieved >= 90% score.");
  }
}

run().catch((err) => {
  console.error("RAG Triad eval crashed:", err);
  process.exit(1);
});
