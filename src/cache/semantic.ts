/**
 * Lightweight, zero-external-API semantic vectorization for L2 prompt caching.
 * Combines stopword-filtered word unigrams, word bigrams, and 4-char subwords into an
 * L2-normalized sparse vector, plus a strict numeric-token guard so queries referencing
 * different IDs, prices, or error codes ("invoice 1001" vs "invoice 1002") NEVER collide.
 */

const STOPWORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "to", "of", "in", "on", "for",
  "with", "at", "by", "from", "as", "do", "does", "did", "can", "could", "would",
  "should", "please", "me", "my", "our", "we", "i", "you", "your", "it", "this", "that",
]);

export type SparseVector = Record<string, number>;

export function extractNumericSignature(text: string): string {
  const matches = text.match(/\b\d+(?:\.\d+)?\b/g);
  if (!matches || matches.length === 0) return "";
  return [...new Set(matches)].sort().join(",");
}

export function tokenizeSemantic(text: string): string[] {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return [];
  const rawTokens = cleaned.split(" ");
  const filtered = rawTokens.filter((token) => token.length > 1 && !STOPWORDS.has(token));
  return filtered.length > 0 ? filtered : rawTokens;
}

export function embedPrompt(text: string): SparseVector {
  const tokens = tokenizeSemantic(text);
  const counts: SparseVector = {};

  for (const token of tokens) {
    const key = `w:${token}`;
    counts[key] = (counts[key] ?? 0) + 1.5;

    if (token.length >= 5) {
      for (let i = 0; i <= token.length - 4; i++) {
        const gram = `c:${token.slice(i, i + 4)}`;
        counts[gram] = (counts[gram] ?? 0) + 0.35;
      }
    }
  }

  for (let i = 0; i < tokens.length - 1; i++) {
    const bigram = `b:${tokens[i]}_${tokens[i + 1]}`;
    counts[bigram] = (counts[bigram] ?? 0) + 1.0;
  }

  let normSq = 0;
  for (const val of Object.values(counts)) {
    normSq += val * val;
  }
  const norm = Math.sqrt(normSq);
  if (norm === 0) return {};

  const normalized: SparseVector = {};
  for (const [k, val] of Object.entries(counts)) {
    normalized[k] = val / norm;
  }
  return normalized;
}

export function cosineSimilarity(a: SparseVector, b: SparseVector): number {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  const [smaller, larger] = keysA.length <= keysB.length ? [a, b] : [b, a];

  let dot = 0;
  for (const [key, valA] of Object.entries(smaller)) {
    const valB = larger[key];
    if (valB !== undefined) {
      dot += valA * valB;
    }
  }
  return Math.min(1, Math.max(0, dot));
}
