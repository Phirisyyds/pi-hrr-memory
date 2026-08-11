# pi-hrr-memory

Holographic Reduced Representations (HRR) 联想记忆层——给 Pi coding agent 的会话检索（SQLite FTS5）加**全息联想**能力。

## 它解决什么问题

FTS5 是关键词匹配：搜一个词必须字面命中，中文没有分词时对 CJK 几乎失效（整个串当一个 token）。

HRR 用**分布式相位向量**编码文本：
- 每个词/字 → SHA-256 种子 + xorshift128 → 128 维相位向量（确定性，跨进程可复现，无需存向量）
- 中文 1-gram + 2-gram 分词（2-gram 双倍权重）
- `queryTokenCoverage`：查询 token 对文档的**最大匹配覆盖率**——部分线索就能回忆起整条记忆

典型效果：查询与目标文本**没有共享关键词**（只有部分 1/2-gram 重叠）时，覆盖率评分仍能显著区分相关/不相关，而 FTS5 完全搜不到。

## 用法

```ts
import { queryTokenCoverage, textSimilarity, tokenize } from 'pi-hrr-memory';

// 联想检索：查询对文档的覆盖率评分（排序用，0~1）
const score = queryTokenCoverage('搜索词A', '记忆内容B');

// 文档级相似度（短文本对）
const sim = textSimilarity('词A', '词B');

// 分词预览（1-gram + 2-gram，2-gram 重复两次加权）
console.log(tokenize('示例文本'));
```

## 集成到 Pi 的 session_search（推荐做法）

在 `pi-hermes-memory` 包的 `src/store/session-search.ts` 中：

1. **宽召回**：FTS5/LIKE 的 `LIMIT` 从 `limit` 提到 `max(limit*5, 50)`，给重排留空间
2. **HRR 重排**：召回结果按 `queryTokenCoverage(query, content)` 降序（时间作 tie-break）
3. **单字兜底**：FTS5/LIKE 全空时，用查询的 CJK 单字 + 英文词做一次宽 LIKE 召回，再交给 HRR 重排——救「纯联想词」场景

参考 `INTEGRATION.md` 的完整 diff 思路。

## 设计要点

- **128 维**：文档级向量足够，手机上每次检索 ~35ms（50 候选），LRU 缓存命中更快
- **确定性**：SHA-256 摘要做 xorshift128 种子，不同进程/机器结果一致，无需持久化向量
- **无依赖**：纯 Node crypto + 数学，零 npm 依赖

## License

MIT
