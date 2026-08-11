# INTEGRATION — 把 HRR 融进 pi-hermes-memory 的 session_search

`session_search` 的检索链路原来是：`FTS5 MATCH → OR fallback → LIKE fallback`，全部按时间倒序，中文基本搜不到。

集成后：`宽召回 → HRR 联想重排 → 单字宽召回兜底`。

## 改动点（src/store/）

### 1. `hrr.ts`（新文件）

本包的 `src/hrr.ts` 原样拷贝过去即可，零依赖。

### 2. `session-search.ts`（三处）

**a) import**

```ts
import { queryTokenCoverage } from './hrr.js';
```

**b) 重排函数**

```ts
function rerankByHrr(query: string, results: SessionSearchResult[], limit: number): SessionSearchResult[] {
  if (results.length === 0) return results;
  const scored = results.map((r) => ({ r, sim: queryTokenCoverage(query, r.content) }));
  scored.sort((a, b) => {
    const simDiff = b.sim - a.sim;
    if (Math.abs(simDiff) > 1e-9) return simDiff;
    return a.r.timestamp < b.r.timestamp ? 1 : a.r.timestamp > b.r.timestamp ? -1 : 0;
  });
  return scored.slice(0, limit).map((s) => s.r);
}
const RECALL_MULTIPLIER = 5;
const MIN_RECALL = 50;
```

**c) 检索主体**

- 所有 `executeSearch` 的 SQL `LIMIT` 改用 `recallLimit = Math.max(limit * RECALL_MULTIPLIER, MIN_RECALL)`
- 所有返回点包一层 `emit(results) => rerankByHrr(query, results, limit)`
- FTS5/LIKE 全空时增加单字兜底：

```ts
const singleCharTerms = collectSingleCharTerms(query); // CJK 单字 + \w+ 词
if (singleCharTerms.length > 0) {
  const wideResults = executeSearch({ type: 'like', terms: singleCharTerms });
  if (wideResults.length > 0) return emit(wideResults);
}
```

## 效果验证

```bash
# 单测联想（需把 hrr.ts 拷出 node_modules 才能 strip-types 加载）
node --experimental-strip-types -e "
import('./hrr.ts').then(({ queryTokenCoverage }) => {
  // 共享部分 n-gram 的查询/文档 → 覆盖率明显 > 不相关的对照
  console.log(queryTokenCoverage('部分重叠词A', '包含重叠词的文档内容').toFixed(3));
  // 完全相同 → ~1.0；完全无关 → ~0.1 以下
});
"
```

## 注意

- 检索性能：50 候选 × ~200 token ≈ 35ms/次，LRU 缓存（512 文档向量 + 256 token 向量集）可复用
- 改动会随 `pi-hermes-memory` 包更新被覆盖——用 `patch-package` 或保存补丁，被覆盖后一键重打
