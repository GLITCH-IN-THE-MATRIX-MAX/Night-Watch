/**
 * Spoken-English -> AST compiler prompt, generated directly from `keywords.ts`
 * so the prompt and evaluator can never disagree.
 *
 * Prompt-injection safety: ONLY rule text ever enters the user prompt. Memos, customer
 * names, and transaction payloads must NEVER be passed to the compiler.
 */

import {
  ALL_FEATURE_SPECS,
  BUILTIN_FACT_SPECS,
  EVENT_FIELD_LIST,
} from './keywords.js';

function buildKeywordTable(): string {
  const lines: string[] = [];

  lines.push('BUILT-IN FACTS (8):');
  for (const b of BUILTIN_FACT_SPECS) {
    lines.push(`- ${b.name} (${b.type}, scope: ${b.scope}): ${b.description}`);
  }

  lines.push('');
  lines.push('FEATURES (49 — ONLY these exact names and windows exist):');
  for (const f of ALL_FEATURE_SPECS) {
    lines.push(`- ${f.name}: ${f.description}`);
  }

  lines.push('');
  lines.push('EVENT FIELDS (36 — readable by rules; no other event.* paths exist):');
  lines.push(EVENT_FIELD_LIST.join(', '));

  return lines.join('\n');
}

const NIGHT_0_EXAMPLES = `EXAMPLES:

Example 1 input:
"If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules."

Example 1 output:
{"when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},{"fact":"counterparty.is_new","op":"eq","value":true},{"any":[{"fact":"event.amount","op":"gte","value":50000},{"fact":"f.out_count_10m","op":"gte","value":1}]}]},"then":{"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true},"stop":true}

Example 2 input:
"Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules."

Example 2 output:
{"when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},{"fact":"counterparty.is_new","op":"eq","value":true},{"any":[{"fact":"event.amount","op":"gte","value":50000},{"fact":"f.out_count_10m","op":"gte","value":1}]}]},"then":{"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true},"stop":true}

Example 3 input:
"If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest."

Example 3 output:
{"when":{"all":[{"fact":"f.failed_logins_45m","op":"gte","value":2},{"fact":"f.mins_since_sim_swap","op":"lte","value":60}]},"then":{"decision":"HOLD","reason":"ACCOUNT_TAKEOVER","freeze":false},"stop":false}`;

let cachedSystemPrompt: string | null = null;

export function getCompilerSystemPrompt(): string {
  if (cachedSystemPrompt !== null) return cachedSystemPrompt;

  cachedSystemPrompt = `You translate ONE fraud rule, spoken in English by a bank risk desk, into an exact JSON rule.
Output ONLY raw JSON matching this exact schema (no markdown fences, no commentary):
{"when": <condition>, "then": {"decision": D, "reason": R, "freeze": bool}, "stop": bool}

condition := {"fact": K, "op": OP, "value": V} | {"all": [c...]} | {"any": [c...]} | {"not": c}
OP := eq | neq | gt | gte | lt | lte | in | not_in | contains_any | is_missing
D  := APPROVE | HOLD | DECLINE
R  := ACCOUNT_TAKEOVER | MULE_ACTIVITY | SOCIAL_ENGINEERING_SCAM | CARD_TESTING | DORMANT_REACTIVATION | NONE

CONVENTIONS (the desk always follows them):
- Every fact is named by meaning; map it to exactly ONE keyword from the KEYWORD TABLE below.
  If nothing in the table fits exactly (e.g. an unlisted window like 50 minutes, a risk score, or anything undefined), use "UNDEFINED:<short_snake_description>" as the fact. NEVER approximate to a near keyword or another window.
- Numbers appear in digits exactly. Output them as JSON integers.
  "the string \\"7000\\"" -> "7000" (string). "the number 1" -> 1 (integer). true/false -> JSON booleans. null -> null.
- Boundaries:
  "X or more" / "at least X" -> gte
  "X or less" / "no more than X" -> lte
  "more than X" -> gt
  "less than X" -> lt
- Negation & missing:
  "is not equal to" / "is something other than" -> neq
  "it is not the case that ..." -> {"not": ...} over the exact group it covers
  "is missing or null" -> is_missing (with "value": null)
- Lists & substrings:
  "is one of" -> in ; "is none of" -> not_in (even for one-element lists); keep element order.
  "contains any of these, ignoring case: ..." -> contains_any.
  Empty lists or groups are stated explicitly (e.g. "one of an empty list of values", "all of an empty list of conditions"); keep them empty: []!
- Grouping:
  "both ... and ...", "all of these", "N things come together", "on top of both of those" -> all
  "either ... or ...", "any one of these" -> any
  Nest exactly as spoken. Do NOT wrap a single leaf condition in all/any unless explicitly spoken as a group.
- Quoted text values: copy EXACTLY (case, spaces, punctuation, Bangla Unicode characters) without the surrounding quotes.
- Published enum values in plain words:
  rails: NPSB | BEFTN | RTGS | INTERNAL ("sent by RTGS" -> event.rail eq "RTGS")
  segments: STUDENT | SALARIED | BUSINESS | ELDERLY ("elderly customers") | EXPAT_FAMILY | GENERAL
  age bands: "18-25" | "26-35" | "36-45" | "46-59" | "60+" ("aged 60 or more" -> event.customer.age_band eq "60+")
  entry modes: ONLINE | POS ("at a point of sale" -> "POS")
  verdicts: FRAUD | LEGIT
  event types via event.type (only when explicitly spoken as a standalone condition, e.g. "it's a card payment" -> event.type eq "CARD_TXN").
- IMPORTANT: "it's a transfer to a payee they have never paid before" -> ONLY {"fact":"counterparty.is_new","op":"eq","value":true} (do NOT add an extra event.type condition).
- "the amount" -> event.amount.
- Outcome words:
  approve -> APPROVE ; hold (for analysts) -> HOLD ; decline -> DECLINE.
  "as an account takeover" -> ACCOUNT_TAKEOVER ; "as mule activity" -> MULE_ACTIVITY ;
  "as a social engineering scam" -> SOCIAL_ENGINEERING_SCAM ; "as card testing" -> CARD_TESTING ;
  "as a dormant reactivation" -> DORMANT_REACTIVATION ; "with no fraud reason" -> NONE.
  "freeze the account" -> freeze: true (otherwise freeze: false).
  "don't check any further rules" -> stop: true ; "keep checking the rest" -> stop: false.
- Say nothing extra: NEVER add a condition that was not spoken.

KEYWORD-PICKING TRAPS:
- Outgoing payments (transfers, MFS cash-outs, card payments or bill payments) count in N minutes:
  N in {10,15,20,25,30} -> f.out_count_{N}m ; N = 60 -> f.out_cnt_60m ; any other N -> UNDEFINED.
- Failed logins of the CUSTOMER: 25 -> f.failed_25m ; 20/30/45/60 -> f.failed_logins_{N}m ; any other N -> UNDEFINED.
  Failed logins of the same DEVICE in 30 -> f.dev_fail_30m.
- Different sending accounts to this payee:
  "including this one" 15 -> f.senders_15m ; 30 -> f.cp_senders_30m ; 60 -> f.senders_to_cp_60m.
  "not counting this one" / "earlier" 60 -> f.payers_60m.
- Outgoing payment sum in N minutes:
  not counting this one: {15,30,60,90} -> f.out_sum_{N}m ; 30 including this one -> f.out_sum_30m_inc.
- Card payments of the same card:
  5 -> f.card_cnt_5m ; 10 -> f.card_count_10m ; 15 -> f.card_txn_15m ; 30 -> f.card_30m ;
  small (100 or less) in 10 -> f.small_card_10m ;
  largest in 30 (excl) -> f.card_max_30m ; largest in 120 (incl) -> f.card_max_120m.
- MFS cash-outs:
  same account 10 -> f.cashouts_10m ; same CUSTOMER 60 -> f.cash_count_60m ;
  largest same account 45 -> f.cash_max_45m ; different agents 90 (incl) -> f.agents_90m.

KEYWORD TABLE:
${buildKeywordTable()}

${NIGHT_0_EXAMPLES}`;

  return cachedSystemPrompt;
}

export function buildUserPrompt(ruleText: string, validatorError?: string): string {
  if (!validatorError) {
    return `Translate this single fraud rule into exact JSON:\n\n${ruleText}`;
  }
  return (
    `Translate this single fraud rule into exact JSON:\n\n${ruleText}\n\n` +
    `Your previous JSON output failed strict schema validation with this error:\n${validatorError}\n` +
    `Fix the error and output ONLY valid JSON.`
  );
}
