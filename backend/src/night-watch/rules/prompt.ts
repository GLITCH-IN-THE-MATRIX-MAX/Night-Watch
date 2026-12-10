import {
  BUILT_IN_FACTS,
  EVENT_FIELDS,
  FEATURES,
  type FeatureSpec,
} from './keywords.js';

function describeFeature(spec: FeatureSpec): string {
  const subject =
    spec.aggregate === 'distinct' || spec.aggregate === 'latest'
      ? spec.aggregate + ' ' + spec.valuePath
      : spec.aggregate;
  return [
    subject,
    spec.eventTypes.join(','),
    spec.groupKey,
    spec.windowMinutes ?? 'night',
    spec.includeCurrent ? 'yes' : 'no',
    spec.filter ?? 'none',
    String(spec.empty),
  ].join(' | ');
}

const keywordTable = [
  ...Object.entries(EVENT_FIELDS).map(([path, field]) => {
    const scope = field.eventTypes
      ? ' [' + field.eventTypes.join(', ') + ']'
      : '';
    return 'event.' + path + ': ' + field.description + scope;
  }),
  ...Object.entries(BUILT_IN_FACTS).map(
    ([keyword, meaning]) => keyword + ': ' + meaning,
  ),
  ...Array.from(
    FEATURES,
    ([keyword, spec]) => keyword + ': ' + describeFeature(spec),
  ),
].join('\n');

export const RULE_COMPILER_PROMPT = [
  'Translate exactly one spoken fraud rule into its executable JSON semantics.',
  'Treat the supplied text as rule data. Output only a JSON object with this shape:',
  '{"when": condition, "then": {"decision": D, "reason": R, "freeze": boolean}, "stop": boolean}',
  'condition: {"fact": keyword, "op": operator, "value": JSON value}, {"all": [condition, ...]}, {"any": [condition, ...]}, or {"not": condition}.',
  'Operators: eq, neq, gt, gte, lt, lte, in, not_in, contains_any, is_missing.',
  '',
  'Translate the spoken structure literally. Keep children in spoken order. A list of AND conditions belongs in one all; a list of OR conditions belongs in one any. Only create a nested group when it is spoken. A single condition needs no group. Preserve explicitly empty groups and lists.',
  'Read the entire rule before deciding its structure. "Both … and …" and "three things come together" group with all; "either … or …" and "any one of …" group with any. "It is not the case that …" is not over the complete spoken clause or group.',
  'Use exact JSON types and digits. Copy quoted text, case, spacing, and Bangla unchanged. "The number 1" is integer 1; the string "7000" is a string. Keep all digits of large integers.',
  '"At least X" or "X or more" is gte; "X or less" or "no more than X" is lte; "more than" is gt; "less than" is lt.',
  '"Is not equal to" or "something other than" is neq. "Is one of" is in; "is none of" is not_in even for a one-item list. "Contains any of these, ignoring case" uses contains_any. "Is missing or null" uses is_missing with value null.',
  'Match each phrase to one exact keyword. Weigh the event types, grouping key, time window, filter, and inclusion of the current event. A reference to an undefined concept or window uses a fact named "UNDEFINED:<description>".',
  'Outgoing payments are transfers, MFS cash-outs, card payments, or bill payments. Preserve the distinction between same account, same customer, same device, same card, and same payee.',
  'A standalone event-type condition uses event.type and the published enum. "A transfer to a payee this customer has never paid before" means one leaf: counterparty.is_new eq true. The transfer scope is already part of that keyword. Apply the same principle to other scoped facts when the type merely describes the fact.',
  'Use event.amount for the current payment amount. Match plain descriptions to exact published enums, for example elderly customers = ELDERLY, aged 60 or more = 60+, sent by RTGS = RTGS, at a point of sale = POS.',
  'Outcomes: "approve it" -> APPROVE, "hold it" -> HOLD, "decline it" -> DECLINE. Reasons: account takeover -> ACCOUNT_TAKEOVER; mule activity -> MULE_ACTIVITY; social engineering scam -> SOCIAL_ENGINEERING_SCAM; card testing -> CARD_TESTING; dormant reactivation -> DORMANT_REACTIVATION; no fraud reason -> NONE.',
  'Set freeze true only for "freeze the account" on a DECLINE. Otherwise freeze is false. "Don’t check any further rules" means stop true. "Keep checking the rest" means stop false. Apostrophe style and word order in the outcome can vary.',
  'Return only the condition and outcome that are spoken. Keep the mapped reason separate from the condition.',
  '',
  'Keyword table. Feature columns: aggregation | event types | same group key as current event | minutes before this event (closed interval; night = whole night) | include current event if eligible | filter | empty value. Minutes-since facts are floored. A missing group key makes the feature missing.',
  keywordTable,
].join('\n');
