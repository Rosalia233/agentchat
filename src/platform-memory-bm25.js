// C02: an explicit BM25 ranking channel over the existing token sets.
// This is BM25 over pre-tokenised terms (tf is present/absent because #terms is a Set),
// not a rename of the legacy n-gram score. The legacy score remains available as a fallback.
export const BM25_PARAMS = Object.freeze({ k1: 1.2, b: 0.75 });
export const RANKING_CHANNEL_VERSION = 'bm25-set-v1';

/**
 * @param {Array<{id: string, terms: Set<string>}>} documents
 */
export function buildBm25Index(documents) {
  const docs = documents.filter(doc => doc && typeof doc.id === 'string' && doc.terms instanceof Set);
  const documentFrequency = new Map();
  let totalLength = 0;
  for (const doc of docs) {
    totalLength += doc.terms.size;
    for (const term of doc.terms) documentFrequency.set(term, (documentFrequency.get(term) || 0) + 1);
  }
  const averageLength = docs.length ? totalLength / docs.length : 0;
  return { documents: new Map(docs.map(doc => [doc.id, doc.terms])), documentFrequency, size: docs.length, averageLength, version: RANKING_CHANNEL_VERSION };
}

export function bm25Score(index, queryTerms, docId) {
  const terms = index?.documents?.get(docId);
  if (!terms || !queryTerms?.size) return { score: 0, matchedTerms: [] };
  const { k1, b } = BM25_PARAMS;
  const length = terms.size;
  const norm = index.averageLength > 0 ? 1 - b + b * (length / index.averageLength) : 1;
  let score = 0;
  const matchedTerms = [];
  for (const term of queryTerms) {
    const frequency = index.documentFrequency.get(term) || 0;
    if (!frequency || !terms.has(term)) continue;
    const idf = Math.log(1 + (index.size - frequency + 0.5) / (frequency + 0.5));
    // tf = 1 for a set-based term match.
    score += idf * ((1 * (k1 + 1)) / (1 + k1 * norm));
    matchedTerms.push(term);
  }
  return { score, matchedTerms };
}
