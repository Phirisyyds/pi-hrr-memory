/**
 * Holographic Reduced Representations (HRR) with phase encoding.
 *
 * Lightweight TypeScript port of the phase-vector HRR used by Hermes Agent's
 * holographic memory plugin. Each concept (word / n-gram) maps deterministically
 * to a fixed-dimension *phase vector* (angles in [0, 2π)); a document is the
 * circular-mean bundle of its token vectors. Retrieval is associative: cosine
 * similarity between phase vectors scores how well a query's distributed
 * representation overlaps a memory's — partial / fuzzy term overlap still
 * produces a high score, which FTS5 keyword matching cannot do.
 *
 * Determinism: atom vectors are seeded from SHA-256 digests and expanded with a
 * xorshift128 PRNG, so representations are identical across processes and
 * machines without storing any vectors.
 *
 * References:
 *   Plate (1995) — Holographic Reduced Representations
 *   Gayler (2004) — Vector Symbolic Architectures
 */

import { createHash } from 'node:crypto';

/** Phase-vector dimensionality. 128 is plenty for document-level vectors and
 * keeps per-query hashing fast on a phone; bump to 256/512 if precision is
 * needed for very short memories. */
const DIM = 128;
const TWO_PI = 2.0 * Math.PI;

/** Max chars of text fed into a vector; longer text is truncated for speed. */
const MAX_TEXT_CHARS = 2_000;

/** LRU cache for document vectors so repeated / similar texts skip hashing. */
const vectorCache = new Map<string, Float64Array>();
const VECTOR_CACHE_CAP = 512;

/** LRU cache for per-token vectors of a document (for coverage scoring). */
const tokenVecCache = new Map<string, Float64Array[]>();
const TOKEN_VEC_CACHE_CAP = 256;

function cacheGet(key: string): Float64Array | undefined {
  const hit = vectorCache.get(key);
  if (hit !== undefined) {
    // refresh recency
    vectorCache.delete(key);
    vectorCache.set(key, hit);
  }
  return hit;
}

function cacheSet(key: string, vec: Float64Array): void {
  if (vectorCache.size >= VECTOR_CACHE_CAP) {
    const oldest = vectorCache.keys().next().value;
    if (oldest !== undefined) vectorCache.delete(oldest);
  }
  vectorCache.set(key, vec);
}

/** Deterministic xorshift128 PRNG seeded from a 4-byte value. */
function makeXorshift(seed: number): () => number {
  let s0 = (seed >>> 0) || 0x9e3779b9;
  let s1 = (s0 ^ 0x85ebca6b) >>> 0;
  let s2 = (s0 ^ 0xc2b2ae35) >>> 0;
  let s3 = (s0 ^ 0x27d4eb2f) >>> 0;
  return () => {
    let t = s0 ^ (s0 << 11);
    s0 = s1; s1 = s2; s2 = s3;
    s3 = (s3 ^ (s3 >>> 19)) ^ (t ^ (t >>> 8));
    return (s3 >>> 0) / 0x100000000; // [0, 1)
  };
}

/** Encode a single token as a deterministic phase vector. */
export function encodeAtom(term: string, dim: number = DIM): Float64Array {
  const digest = createHash('sha256').update(term).digest();
  const seed = digest.readUInt32LE(0);
  const rand = makeXorshift(seed);
  const vec = new Float64Array(dim);
  for (let i = 0; i < dim; i++) {
    vec[i] = rand() * TWO_PI;
  }
  return vec;
}

/** Bundle vectors by circular mean (element-wise). Returns a phase vector. */
export function bundle(vectors: Float64Array[], dim: number = DIM): Float64Array {
  const out = new Float64Array(dim);
  if (vectors.length === 0) return out;
  for (let d = 0; d < dim; d++) {
    let sinSum = 0;
    let cosSum = 0;
    for (const v of vectors) {
      sinSum += Math.sin(v[d]);
      cosSum += Math.cos(v[d]);
    }
    out[d] = Math.atan2(sinSum, cosSum);
  }
  return out;
}

/** Cosine similarity between two phase vectors: mean(cos(θa − θb)) ∈ [−1, 1]. */
export function cosineSim(a: Float64Array, b: Float64Array): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += Math.cos(a[i] - b[i]);
  }
  return n > 0 ? sum / n : 0;
}

const CJK_RANGE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

function isCjk(ch: string): boolean {
  return CJK_RANGE.test(ch);
}

/**
 * Tokenize text for HRR encoding:
 *  - CJK runs → every single char plus every 2-gram (2-grams repeated ×2 for
 *    extra weight — they carry most of the Chinese lexical signal)
 *  - Latin/digit runs → word tokens
 *  - other punctuation ignored
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const cjkRun: string[] = [];
  const wordRun: string[] = [];

  const flushCjk = () => {
    if (cjkRun.length === 0) return;
    for (let i = 0; i < cjkRun.length; i++) {
      tokens.push(cjkRun[i]); // 1-gram
      if (i + 1 < cjkRun.length) {
        tokens.push(cjkRun[i] + cjkRun[i + 1]);
        tokens.push(cjkRun[i] + cjkRun[i + 1]); // ×2 weight
      }
    }
    cjkRun.length = 0;
  };

  const flushWord = () => {
    if (wordRun.length === 0) return;
    tokens.push(wordRun.join(''));
    wordRun.length = 0;
  };

  for (const ch of text) {
    if (isCjk(ch)) {
      flushWord();
      cjkRun.push(ch);
    } else if (/[a-zA-Z0-9]/.test(ch)) {
      flushCjk();
      wordRun.push(ch.toLowerCase());
    } else {
      flushCjk();
      flushWord();
    }
  }
  flushCjk();
  flushWord();
  return tokens;
}

/** Encode free text into a document-level phase vector (with LRU caching). */
export function textToVector(text: string, dim: number = DIM): Float64Array {
  const key = text.slice(0, MAX_TEXT_CHARS);
  const cached = cacheGet(key);
  if (cached !== undefined) return cached;

  const tokens = tokenize(key);
  const vec = tokens.length > 0
    ? bundle(tokens.map(t => encodeAtom(t, dim)), dim)
    : new Float64Array(dim);

  cacheSet(key, vec);
  return vec;
}

/** Convenience: full cosine similarity between two raw texts. */
export function textSimilarity(a: string, b: string): number {
  if (a.trim().length === 0 || b.trim().length === 0) return 0;
  return cosineSim(textToVector(a), textToVector(b));
}

/** Minimum similarity for a rerank hit to be considered associatively
 * relevant. Below this the ordering falls back to timestamp recency. */
export const HRR_RELEVANCE_THRESHOLD = 0.2;

/**
 * Associative coverage: how much of the *query* is represented in the document.
 *
 * Mean over distinct query tokens of the best cosine match against any
 * document token. A query token that appears in the doc (or shares n-grams
 * with a doc token) scores near 1; unrelated tokens score ~0. This is
 * length-invariant — a long document with a few overlapping concepts does not
 * drown the signal, unlike whole-document circular-mean similarity.
 */
export function queryTokenCoverage(query: string, doc: string): number {
  const qTokens = tokenize(query);
  if (qTokens.length === 0) return 0;
  const uniqueQ = [...new Set(qTokens)];
  if (uniqueQ.length === 0) return 0;

  const docTokens = tokenize(doc);
  const uniqueD = [...new Set(docTokens)];
  if (uniqueD.length === 0) return 0;

  let dVecs = tokenVecCache.get(uniqueD.join('\u0000'));
  if (dVecs === undefined) {
    dVecs = uniqueD.map((t) => encodeAtom(t));
    if (tokenVecCache.size >= TOKEN_VEC_CACHE_CAP) {
      const oldest = tokenVecCache.keys().next().value;
      if (oldest !== undefined) tokenVecCache.delete(oldest);
    }
    tokenVecCache.set(uniqueD.join('\u0000'), dVecs);
  }

  let total = 0;
  for (const qt of uniqueQ) {
    const qv = encodeAtom(qt);
    let best = 0;
    for (const dv of dVecs) {
      const s = cosineSim(qv, dv);
      if (s > best) best = s;
    }
    total += best;
  }
  return total / uniqueQ.length;
}
