/**
 * Compact spoken-English -> AST compiler prompt generated directly from `keywords.ts`.
 * Kept lean (~1,300 tokens) so Gemini compiles every rule well inside the 8s SLA.
 *
 * Prompt-injection safety: ONLY rule text ever enters the user prompt.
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
    lines.push(`${b.name} (${b.type}; ${b.scope}): ${b.description}`);
  }

  lines.push('');
  lines.push('FEATURES (49 — format: name | agg | types | key | win | cur | none):');
  for (const f of ALL_FEATURE_SPECS) {
    const types = [...f.eventTypes].length === 4 ? 'OUT4' : [...f.eventTypes].join(',');
    const agg = f.valuePath ? `${f.agg}(${f.valuePath})` : f.agg;
    const filt = f.filter ? ` [${f.filter}]` : '';
    const win = f.windowMinutes === null ? 'all' : `${f.windowMinutes}m`;
    const cur = f.includeCurrent ? 'INCL' : 'excl';
    const none = f.noneValue === 0 ? '0' : 'null';
    lines.push(`${f.name} | ${agg}${filt} | ${types} | ${f.groupKey} | ${win} | ${cur} | ${none}`);
  }

  lines.push('');
  lines.push('EVENT FIELDS (36 — no other event.* paths exist):');
  lines.push(EVENT_FIELD_LIST.join(' '));

  return lines.join('\n');
}

const EXAMPLES = `EXAMPLES:
In: "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules."
Out: {"when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},{"fact":"counterparty.is_new","op":"eq","value":true},{"any":[{"fact":"event.amount","op":"gte","value":50000},{"fact":"f.out_count_10m","op":"gte","value":1}]}]},"then":{"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true},"stop":true}

In: "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest."
Out: {"when":{"all":[{"fact":"f.failed_logins_45m","op":"gte","value":2},{"fact":"f.mins_since_sim_swap","op":"lte","value":60}]},"then":{"decision":"HOLD","reason":"ACCOUNT_TAKEOVER","freeze":false},"stop":false}`;

let cachedSystemPrompt: string | null = null;

export function getCompilerSystemPrompt(): string {
  if (cachedSystemPrompt !== null) return cachedSystemPrompt;

  cachedSystemPrompt = `Translate ONE spoken-English bank fraud rule into exact JSON. Output ONLY raw JSON:
{"when":<cond>,"then":{"decision":D,"reason":R,"freeze":bool},"stop":bool}
cond := {"fact":K,"op":OP,"value":V} | {"all":[...]} | {"any":[...]} | {"not":c}
OP := eq|neq|gt|gte|lt|lte|in|not_in|contains_any|is_missing
D := APPROVE|HOLD|DECLINE
R := ACCOUNT_TAKEOVER|MULE_ACTIVITY|SOCIAL_ENGINEERING_SCAM|CARD_TESTING|DORMANT_REACTIVATION|NONE

RULES:
- Map each fact to ONE exact keyword below. If nothing fits (unlisted window, risk score, undefined), use "UNDEFINED:<desc>". NEVER approximate to another keyword/window.
- Numbers as JSON ints. "the string \\"7000\\""->"7000". "the number 1"->1. true/false->bool. null->null.
- "X or more"/"at least X"->gte; "X or less"/"no more than X"->lte; "more than X"->gt; "less than X"->lt.
- "is not equal to"/"is something other than"->neq; "it is not the case that..."->{"not":...}; "is missing or null"->is_missing (value:null).
- "is one of"->in; "is none of"->not_in (even 1-element); keep order; "contains any of these, ignoring case"->contains_any. Keep explicit empty lists/groups empty [].
- "both/all of these/N things/on top of both"->all; "either/any one of these"->any. Nest exactly as spoken.
- Copy quoted strings verbatim (case, spaces, Bangla) without quotes.
- Plain enums: rails NPSB/BEFTN/RTGS/INTERNAL; segments STUDENT/SALARIED/BUSINESS/ELDERLY/EXPAT_FAMILY/GENERAL; age_band "18-25"/"26-35"/"36-45"/"46-59"/"60+"; entry_mode ONLINE/POS; verdict FRAUD/LEGIT; event.type only when spoken standalone.
- "a transfer to a payee they have never paid before" -> ONLY counterparty.is_new eq true (do NOT add event.type).
- "the amount" -> event.amount. Never add unstated conditions.
- Outcomes: approve/hold/decline; fraud reason or "with no fraud reason"=NONE; "freeze the account"->freeze:true else false; "don't check any further rules"->stop:true, "keep checking the rest"->stop:false.

TRAPS:
- OUT4 (transfers, MFS cash-outs, card payments or bill payments) count: {10,15,20,25,30}->f.out_count_{N}m; 60->f.out_cnt_60m; other->UNDEFINED.
- Failed logins customer: 25->f.failed_25m; 20/30/45/60->f.failed_logins_{N}m. Same DEVICE 30->f.dev_fail_30m.
- Distinct senders to payee: INCL 15->f.senders_15m, 30->f.cp_senders_30m, 60->f.senders_to_cp_60m; excl 60->f.payers_60m.
- OUT4 sum: excl {15,30,60,90}->f.out_sum_{N}m; INCL 30->f.out_sum_30m_inc.
- Card same card_id: 5->f.card_cnt_5m, 10->f.card_count_10m, 15->f.card_txn_15m, 30->f.card_30m; <=100 in 10->f.small_card_10m; max 30 excl->f.card_max_30m; max 120 INCL->f.card_max_120m.
- MFS cash-outs: acct 10->f.cashouts_10m; customer 60->f.cash_count_60m; max acct 45->f.cash_max_45m; distinct agents 90 INCL->f.agents_90m.

${buildKeywordTable()}

${EXAMPLES}`;

  return cachedSystemPrompt;
}

export function buildUserPrompt(ruleText: string, validatorError?: string): string {
  if (!validatorError) {
    return `Rule:\n${ruleText}`;
  }
  return `Rule:\n${ruleText}\n\nFix validation error and return ONLY valid JSON: ${validatorError}`;
}
