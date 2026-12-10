# Night Watch assumptions

## Task A rules

- **Compilation failures.** The generated Claude build spec proposes an immediate ACK and a partial ruleset after a failed compile. Rule Language §1.8 and the shared contract require compilation inside the request and HTTP 422 on failure. Task A raises the shared compilation error and preserves the supplied default in its empty ruleset.
- **Rule ID ordering.** The task brief suggests JavaScript string comparison for Unicode code-point order. JavaScript compares UTF-16 code units. The compiler compares code points explicitly, including for IDs containing supplementary characters.
- **Multiple matches.** The official texts specify evaluation order and freezing. The shared contract supplies the combination rule for multiple matches. The evaluator chooses the strongest decision and emits unique reasons in evaluation order, dropping NONE when a fraud reason is present.
- **Fact order.** Task A collects reportable facts in their first appearance across enabled rules in evaluation order. It traverses each condition from left to right and includes facts from rules beyond a matching stop rule.
- **Event field scope.** The shared event preserves its original JSON for delivery identity. Fact and feature lookups apply the published scope of each field. For example, LOGIN contributes no amount to the customer’s outgoing sum, and MFS_CASHOUT contributes no device ID to device features.
- **Wire priority precision.** The shared compiled rule exposes a numeric priority. The compiler sorts with the original lossless priority, so enabled rules remain in exact order even when two metadata values round to the same JavaScript number.
- **Provider budgets.** Anthropic runs first when configured. Concurrent rule texts start their Gemini fallback on alternating configured keys to reduce contention. Each rule shares its deadline across providers and reserves time for the other key. A transient upstream HTTP error gets one retry after fallbacks if time remains.
