import { describe, expect, it } from 'vitest';
import { OUTCOME_WORDS, REFUSAL_SENTENCES, savedQueryWords, checksPassedSentence, containsInternalCode, explainAskRun, isAskPipelineReceipt, passedCheckCount, plainReason, plainRefs, readerDetail, rowCountWords, withoutConfigHints, type RunExplanation } from './ask-run-explanation';

const base = (overrides: Record<string, unknown>) => ({ version: 1, dispatches: [], tiers: [], candidates: [], refusals: [], story: [], timings: {}, ...overrides });

const semanticAnswer = base({
  reading: 'Total ignored usage for Capital One by day.',
  intent: { kind: 'analytics', reading: 'Total ignored usage for Capital One by day.', unresolved: [] },
  dispatches: [{ purpose: 'intent:resolve', ms: 24_100, reply: '{"version":1}', label: 'read', attempt: 1, at: 1 }],
  tiers: [
    { round: 0, tier: 'certified', outcome: 'skipped', detail: 'no_certified_block: the project has no certified block' },
    { round: 0, tier: 'semantic', outcome: 'prepared' },
  ],
  refusals: [{ tier: 'certified', code: 'no_certified_block', message: 'the project has no certified block' }],
  executed: { tier: 'semantic', rowCount: 30, ms: 400, proofs: [] },
  timings: { resolve: 24_100, prepare: 900, execute: 400, total: 26_000, context: 800 },
  context: { used: { relations: ['usage.daily_facts'], joins: [], tier: 'semantic' } },
  warehouse: { attempts: 1, failures: 0, executions: 1 },
});

const aiAnswer = base({
  reading: 'Lost opportunities to Splunk in FY26.',
  intent: { kind: 'analytics', reading: 'Lost opportunities to Splunk in FY26.', unresolved: [] },
  dispatches: [
    { purpose: 'intent:resolve', ms: 14_000, reply: '{}', label: 'read', attempt: 1, at: 1 },
    { purpose: 'intent:draft', ms: 5_000, reply: 'SELECT COUNT(*) FROM sales.opportunities', label: 'draft', attempt: 1, outcome: 'sql', at: 2 },
    { purpose: 'intent:draft', ms: 4_000, reply: "SELECT COUNT(*) FROM sales.opportunities WHERE competitor = 'Splunk'", label: 'fix', attempt: 2, outcome: 'sql', at: 3 },
  ],
  tiers: [{ round: 97, tier: 'exploratory', outcome: 'prepared', detail: 'schema lane' }],
  checks: [
    { id: 'stated_values', label: 'Applies every value the question states', passed: false, message: 'it does not apply "Splunk" from the question', attempt: 1 },
    { id: 'stated_values', label: 'Applies every value the question states', passed: true, message: 'applies Splunk', attempt: 2 },
    { id: 'join_fanout', label: 'Joins do not count rows more than once', passed: true, message: 'no join multiplies the rows it totals', attempt: 2 },
  ],
  story: [{ phase: 'schema', title: 'Drafted SQL over sales.opportunities', state: 'done', detail: 'SELECT …', at: 2 }],
  executed: { tier: 'exploratory', rowCount: 1, ms: 120, proofs: ["applied on the data: competitor = 'Splunk'"] },
  timings: { resolve: 14_000, schema_draft: 9_000, total: 24_000 },
  context: { used: { relations: ['sales.opportunities'], joins: [] } },
  warehouse: { attempts: 1, failures: 0, executions: 1 },
});

const declinedGap = base({
  reading: 'Churn by region.',
  intent: { kind: 'analytics', reading: 'Churn by region.', unresolved: [] },
  dispatches: [{ purpose: 'intent:resolve', ms: 9_000, label: 'read', attempt: 1 }, { purpose: 'intent:draft', ms: 3_000, reply: 'NO_SQL: nothing records churn', label: 'draft', attempt: 1, outcome: 'declined' }],
  tiers: [{ round: 97, tier: 'exploratory', outcome: 'refused', detail: 'exploration_declined: nothing records churn' }],
  refusals: [{ tier: 'exploratory', code: 'exploration_declined', message: 'these tables hold orders only; nothing records churn or region' }],
  timings: { resolve: 9_000, total: 12_000 },
});

const readingFailure = base({
  dispatches: [],
  failure: { stage: 'resolve', reason: 'provider_timeout', message: 'the AI model took too long to read the question; retry the same question' },
});

const warehouseFailure = base({
  reading: 'Revenue by month.',
  intent: { kind: 'analytics', reading: 'Revenue by month.', unresolved: [] },
  dispatches: [{ purpose: 'intent:resolve', ms: 8_000 }],
  tiers: [{ round: 0, tier: 'semantic', outcome: 'prepared' }],
  failure: { stage: 'execute', reason: 'execution_failed', message: "Warehouse 'COMPUTE_WH' is suspended", warehouse: { class: 'warehouse_suspended' } },
  warehouse: { attempts: 1, failures: 1, executions: 0 },
});

const allText = (explanation: RunExplanation) => [explanation.headline, ...explanation.steps.flatMap((step) => [step.title, step.reason, ...step.notes, ...step.checks.map((check) => check.message), ...step.aiCalls.map((call) => call.label)])];

describe('how an Ask run was answered, as steps in plain words', () => {
  it('a semantic answer: read, certified skipped with its reason, semantic compiled, warehouse rows, answered from the semantic layer', () => {
    const explanation = explainAskRun({ receipt: semanticAnswer, payload: { kind: 'uncertified' }, status: 'completed' })!;
    expect(explanation.ending).toBe('answered');
    expect(explanation.steps.map((step) => [step.kind, step.outcome])).toEqual([
      ['read', 'done'], ['certified', 'skipped'], ['semantic', 'done'], ['warehouse', 'done'], ['answer', 'done'],
    ]);
    expect(explanation.steps[1]!.reason).toBe('No certified saved query matches this question.');
    expect(explanation.steps[3]!.reason).toBe('30 rows.');
    expect(explanation.headline).toBe('Answered from the semantic layer.');
    expect(explanation.totalMs).toBe(26_800);
    expect(explanation.dataUsed.tables).toEqual(['usage.daily_facts']);
  });

  it('an AI-SQL answer: governed tiers not needed, two drafting calls, a check that failed and was fixed, and the filters it applied', () => {
    const explanation = explainAskRun({ receipt: aiAnswer, payload: { kind: 'uncertified', sql: "SELECT COUNT(*) FROM sales.opportunities WHERE competitor = 'Splunk'", proof: [] }, status: 'completed' })!;
    expect(explanation.steps.map((step) => [step.kind, step.outcome])).toEqual([
      ['read', 'done'], ['semantic', 'skipped'], ['ai_sql', 'done'], ['checks', 'done'], ['warehouse', 'done'], ['answer', 'done'],
    ]);
    const ai = explanation.steps.find((step) => step.kind === 'ai_sql')!;
    expect(ai.aiCalls.map((call) => call.label)).toEqual(['Drafted SQL', 'Fixed a failed check']);
    expect(ai.reason).toBe('Wrote one read-only statement over sales.opportunities, redrafted once.');
    expect(ai.sql).toContain("competitor = 'Splunk'");
    expect(explanation.steps.find((step) => step.kind === 'checks')!.reason).toBe('All checks passed after 1 failed check was fixed.');
    expect(explanation.dataUsed.filters).toEqual(["competitor = 'Splunk'"]);
    expect(explanation.headline).toBe('Answered from SQL written by AI from the tables (review before relying on it).');
  });

  it('the result check sits among the drafting calls and is not counted as a redraft', () => {
    const reviewed = base({
      ...aiAnswer,
      dispatches: [
        { purpose: 'intent:resolve', ms: 14_000, reply: '{}', label: 'read', attempt: 1, at: 1 },
        { purpose: 'intent:draft', ms: 5_000, reply: 'SELECT COUNT(*) FROM sales.opportunities', label: 'draft', attempt: 1, outcome: 'sql', at: 2 },
        { purpose: 'intent:review', ms: 2_000, reply: '{"answers": false, "problem": "it does not keep Splunk"}', label: 'review', attempt: 2, outcome: 'revise', at: 3 },
        { purpose: 'intent:draft', ms: 4_000, reply: "SELECT COUNT(*) FROM sales.opportunities WHERE competitor = 'Splunk'", label: 'revise', attempt: 3, outcome: 'sql', at: 4 },
      ],
    });
    const ai = explainAskRun({ receipt: reviewed, payload: { kind: 'uncertified', sql: "SELECT COUNT(*) FROM sales.opportunities WHERE competitor = 'Splunk'", proof: [] }, status: 'completed' })!.steps.find((step) => step.kind === 'ai_sql')!;
    expect(ai.aiCalls.map((call) => [call.label, call.outcome])).toEqual([['Drafted SQL', 'sql'], ['Checked the result against the question', 'revise'], ['Revised the SQL after the result check', 'sql']]);
    expect(ai.reason).toBe('Wrote one read-only statement over sales.opportunities, redrafted once.');
  });

  it('a certified saved query tried before AI-written SQL and not used says which one and why, never "Skipped"', () => {
    const why = 'the block\'s period on ORDER_DATE is set by its inputs from_year and to_year, which cannot hold 1996-01-01 up to 1996-04-01 exactly';
    const receipt = base({
      ...aiAnswer,
      tiers: [{ round: 0, tier: 'certified', outcome: 'refused', detail: `Top customers by number of orders: ${why}` }, { round: 97, tier: 'exploratory', outcome: 'prepared', detail: 'schema lane' }],
      refusals: [{ tier: 'certified', code: 'block_not_applicable', message: `block:uncategorized.Top customers by number of orders: ${why}`, repairable: false }],
    });
    const steps = explainAskRun({ receipt, payload: { kind: 'uncertified', sql: 'SELECT 1', proof: [] }, status: 'completed' })!.steps;
    expect(steps.slice(0, 3).map((step) => [step.title, OUTCOME_WORDS[step.outcome]])).toEqual([
      ['Read the question', 'Done'], ['Certified saved queries', OUTCOME_WORDS.refused], ['AI wrote SQL', 'Done'],
    ]);
    // "the block" is the engine's word: the reader reads "the saved query" (C3, V18 p25; the old output was that bug).
    expect(steps[1]!.reason).toBe(`A certified saved query exists, but it does not answer this question as asked: Top customers by number of orders: ${why.replace("the block's", "the saved query's")}.`);
    expect(steps.some((step) => /is not about a certified saved query/.test(step.reason))).toBe(false);
  });

  it('a declined gap says the AI looked and found nothing, and that nothing ran', () => {
    const explanation = explainAskRun({ receipt: declinedGap, payload: { kind: 'no_answer', gap: { kind: 'not_modeled', message: 'these tables hold orders only; nothing records churn or region' } }, status: 'blocked' })!;
    expect(explanation.ending).toBe('gap');
    expect(explanation.steps.map((step) => [step.kind, step.outcome])).toEqual([
      ['read', 'done'], ['semantic', 'skipped'], ['ai_sql', 'not_found'], ['warehouse', 'not_reached'], ['gap', 'not_found'],
    ]);
    expect(explanation.steps[2]!.reason).toBe('The AI looked at the tables and found nothing that answers this: these tables hold orders only; nothing records churn or region.');
    expect(explanation.steps[2]!.aiCalls[0]!.outcome).toBe('declined');
    // Step 2 never says the AI wrote SQL that step 3 calls "Not used" (V2, listing retake F9).
    expect(explanation.steps[1]!.reason).toBe('The question is not about a certified saved query or a semantic metric, so the AI looked for it in the tables.');
    const answered = explainAskRun({ receipt: base({ ...declinedGap, refusals: [], tiers: [{ round: 97, tier: 'exploratory', outcome: 'prepared' }], executed: { tier: 'exploratory', rowCount: 1, ms: 10, proofs: [] } }), payload: { kind: 'uncertified' }, status: 'completed' })!;
    expect(answered.steps[1]!.reason).toBe('The question is not about a certified saved query or a semantic metric, so the AI wrote the SQL.');
  });

  it('"Not in this data": steps titled for what happened, never "AI wrote SQL" or "Not used" when no SQL was written (V3 tester retest)', () => {
    // "What was our payroll in 1997?": the AI looked at the tables, found nothing, and wrote no SQL.
    const payroll = explainAskRun({ receipt: base({ ...declinedGap, reading: 'Payroll in 1997.', refusals: [{ tier: 'exploratory', code: 'exploration_declined', message: 'no table records payroll or salaries' }] }), payload: { kind: 'no_answer', gap: { kind: 'not_modeled', message: 'no table records payroll or salaries' } }, status: 'blocked' })!;
    const titled = payroll.steps.map((step) => [step.title, OUTCOME_WORDS[step.outcome]]);
    expect(titled).toEqual([
      ['Read the question', 'Done'],
      ['Certified saved queries and semantic layer', 'Skipped'],
      ['Looked for the data', 'Not in this data'],
      ['Ran on the warehouse', 'Not reached'],
      ['Answer', 'Not in this data'],
    ]);
    expect(payroll.headline).toBe('Not in this data: no table records payroll or salaries');
    expect(payroll.steps.map((step) => step.title)).not.toContain('AI wrote SQL');
    expect(payroll.steps.map((step) => OUTCOME_WORDS[step.outcome])).not.toContain('Not used');
    // The AI call that wrote no SQL says so too.
    expect(payroll.steps[2]!.aiCalls.map((call) => call.label)).toEqual(['Looked for the data']);
    // A run that wrote SQL still says it did.
    const answered = explainAskRun({ receipt: aiAnswer, payload: { kind: 'uncertified', proof: [] }, status: 'completed' })!;
    expect(answered.steps.find((step) => step.kind === 'ai_sql')!.title).toBe('AI wrote SQL');
  });

  it('a gap that is a stop, not a finding about the data, ends "No answer · Failed", never "Not used"', () => {
    const stopped = explainAskRun({ receipt: declinedGap, payload: { kind: 'no_answer', gap: { kind: 'not_modeled', message: 'the AI-written SQL failed a check, so it was not run' } }, status: 'blocked' })!;
    expect(stopped.steps.at(-1)).toMatchObject({ kind: 'gap', title: 'No answer', outcome: 'failed' });
    expect(stopped.headline).toMatch(/^No answer: /);
    const denied = explainAskRun({ receipt: base({ reading: 'Salaries.', tiers: [{ round: 0, tier: 'semantic', outcome: 'refused' }], refusals: [{ tier: 'semantic', code: 'policy_denied', message: 'denied' }] }), payload: { gap: { kind: 'denied', message: 'A project policy does not allow this question.' } }, status: 'blocked' })!;
    expect(denied.steps.at(-1)).toMatchObject({ title: 'No answer', outcome: 'failed' });
    // An AI step that wrote no SQL and did not run is not titled as if it had.
    const off = explainAskRun({ receipt: base({ reading: 'Churn.', refusals: [{ tier: 'exploratory', code: 'exploration_failed', message: 'the model returned nothing' }], tiers: [{ round: 97, tier: 'exploratory', outcome: 'refused' }] }), payload: { gap: { kind: 'unsupported', message: 'The AI could not write SQL for this question.' } }, status: 'blocked' })!;
    expect(off.steps.find((step) => step.kind === 'ai_sql')).toMatchObject({ title: 'AI-written SQL', outcome: 'failed' });
  });

  it('a long gap reads short in the headline, names tables without quotes, and lists what was searched once', () => {
    const message = 'There is no sales region dimension or churn definition (e.g., customer status/inactivity flag) in any listed relation (searched "jaffle_shop"."dev"."orders", "jaffle_shop"."raw"."raw_customers"). Ask for a modeled measure instead.';
    const explanation = explainAskRun({
      receipt: { ...declinedGap, refusals: [{ tier: 'exploratory', code: 'exploration_declined', message }] },
      payload: { gap: { kind: 'not_modeled', message } },
      status: 'blocked',
    })!;
    expect(explanation.headline).toBe('Not in this data: There is no sales region dimension or churn definition (e.g., customer status/inactivity flag) in any listed relation.');
    expect(explanation.steps.find((step) => step.kind === 'ai_sql')!.reason).toContain('(searched jaffle_shop.dev.orders, jaffle_shop.raw.raw_customers)');
    expect(explanation.steps.find((step) => step.kind === 'gap')!.reason).not.toContain('searched');
    for (const step of explanation.steps) expect(step.reason).not.toContain('"jaffle_shop"');
  });

  it('a reading failure stops at the first step, and a warehouse failure names the warehouse', () => {
    const read = explainAskRun({ receipt: readingFailure, payload: { kind: 'no_answer', executionError: 'the AI model took too long', failedStage: 'resolve' }, status: 'blocked' })!;
    expect(read.ending).toBe('failed');
    expect(read.steps[0]!.outcome).toBe('failed');
    expect(read.headline).toMatch(/^Stopped while reading the question/);
    const warehouse = explainAskRun({ receipt: warehouseFailure, payload: { kind: 'no_answer', executionError: 'suspended', failedStage: 'execute' }, status: 'blocked' })!;
    expect(warehouse.steps.find((step) => step.kind === 'warehouse')).toMatchObject({ outcome: 'failed', reason: expect.stringMatching(/^The warehouse is not running\./) });
    expect(warehouse.headline).toMatch(/^Stopped while running on the warehouse/);
  });

  it('a reading that ran out of time is not "Done": it says the SQL was written from the question\'s words (V12 retest)', () => {
    const slow = { ...aiAnswer, checks: [], story: [
      { phase: 'read', title: 'Ran out of time to check the reading', state: 'missed', detail: 'no time was left to correct the reading', at: 1 },
      { phase: 'schema', title: 'Drafted SQL over sales.opportunities', state: 'done', at: 2 },
    ] };
    const explanation = explainAskRun({ receipt: slow, payload: { sql: 'SELECT 1' }, status: 'completed' }) as RunExplanation;
    expect(explanation.steps[0]).toMatchObject({ kind: 'read', outcome: 'failed', reason: 'The AI model took too long to read the question, so the SQL was written from the question\'s words.' });
    expect(explanation.ending).toBe('answered');
  });

  it('a conversation is one step; a run the pipeline did not write is not explained here', () => {
    const chat = explainAskRun({ receipt: base({ intent: { kind: 'conversation', reading: 'A greeting.' } }), status: 'completed' })!;
    expect(chat.steps).toHaveLength(1);
    expect(chat.ending).toBe('conversation');
    expect(explainAskRun({ receipt: { mode: 'authoritative_v2', tierAttempts: [] } })).toBeUndefined();
    expect(isAskPipelineReceipt(undefined)).toBe(false);
  });

  it('data used lists the tables the answer read, never every table the question could have read', () => {
    const certified = explainAskRun({
      receipt: { ...semanticAnswer, executed: { tier: 'certified', rowCount: 12, ms: 8, proofs: [] }, context: { used: { relations: [], joins: [] } }, physicalBindings: [{ relation: '"jaffle_shop"."dev"."customers"', completeness: 'complete', columns: 7 }, { relation: '"jaffle_shop"."dev"."orders"', completeness: 'complete', columns: 9 }] },
      payload: { certifiedBlockRef: 'block:monthly_revenue' },
      status: 'completed',
    })!;
    expect(certified.dataUsed.tables).toEqual([]);
    expect(certified.dataUsed.certifiedBlock).toBe('monthly revenue');
    const quoted = explainAskRun({ receipt: { ...aiAnswer, context: { used: { relations: ['"jaffle_shop"."dev"."orders"'], joins: [] } } }, payload: {}, status: 'completed' })!;
    expect(quoted.dataUsed.tables).toEqual(['jaffle_shop.dev.orders']);
  });

  it('a question that named a retired block says it was answered from the replacement, on the certified step', () => {
    const retired = base({
      reading: 'Paid claims.',
      intent: { kind: 'analytics', reading: 'Paid claims.', unresolved: [] },
      tiers: [{ round: 0, tier: 'certified', outcome: 'prepared' }],
      executed: { tier: 'certified', rowCount: 1, ms: 5, proofs: [] },
      story: [
        { version: 1, phase: 'tier', title: 'Certified blocks: prepared an answer', state: 'done', at: 1 },
        { version: 1, phase: 'tier', title: 'Claims Summary was retired on 2026-09-30; answered from Claims Dataset', state: 'done', at: 2 },
      ],
    });
    const explanation = explainAskRun({ receipt: retired, payload: { certifiedBlockRef: 'block:claims.Claims Dataset' }, status: 'completed' })!;
    const certified = explanation.steps.find((step) => step.id === 'tier-certified')!;
    expect(certified.outcome).toBe('done');
    expect(certified.notes).toContain('Claims Summary was retired on 2026-09-30; answered from Claims Dataset.');
  });

  it('an older pipeline receipt without recorded checks still shows the checks its story holds', () => {
    const older = { ...aiAnswer, checks: undefined, story: [...(aiAnswer.story as unknown[]), { phase: 'schema', title: 'Checked the drafted SQL', state: 'done', detail: 'applies Splunk', at: 4 }] };
    const explanation = explainAskRun({ receipt: older, payload: {}, status: 'completed' })!;
    expect(explanation.steps.find((step) => step.kind === 'checks')!.checks).toEqual([{ label: 'Checked the drafted SQL', passed: true, message: 'applies Splunk' }]);
  });

  it('no step, reason or label carries an internal code, and every refusal code has a sentence', () => {
    for (const [receipt, payload, status] of [[semanticAnswer, { kind: 'uncertified' }, 'completed'], [aiAnswer, { kind: 'uncertified' }, 'completed'], [declinedGap, { gap: { message: 'x' } }, 'blocked'], [warehouseFailure, { failedStage: 'execute' }, 'blocked']] as const) {
      const explanation = explainAskRun({ receipt, payload: payload as Record<string, unknown>, status })!;
      for (const text of allText(explanation)) expect(containsInternalCode(text), text).toBe(false);
    }
    for (const code of ['no_certified_block', 'exploration_not_opted_in', 'semantic_compile_failed', 'exploration_declined', 'execution_failed']) expect(REFUSAL_SENTENCES[code]).toBeTruthy();
    expect(plainRefs('metric:orders.total_revenue by dimension:orders.region sha256:abc123')).toBe('total revenue by region');
    expect(plainReason('semantic_compile_failed', 'the native semantic engine could not compose metrics revenue')).toBe('The semantic engine could not compile this question: the native semantic engine could not compose metrics revenue.');
  });
});

describe('a trace read by someone other than the asker (values withheld)', () => {
  // The shape the server sends a steward reviewing hints (apps/cli host/trace-review.ts): no reading, no AI replies,
  // check labels without messages, story steps titled by their phase, no proofs, the SQL masked.
  const withheld = base({
    intent: { kind: 'analytics', measures: [], groupBy: [], display: [], filters: [{ ref: 'column:sales.opportunities.competitor', op: 'eq' }] },
    dispatches: [
      { purpose: 'intent:resolve', ms: 14_000, label: 'read', attempt: 1, at: 1 },
      { purpose: 'intent:draft', ms: 5_000, label: 'draft', attempt: 1, outcome: 'sql', at: 2 },
      { purpose: 'intent:draft', ms: 4_000, label: 'fix', attempt: 2, outcome: 'sql', at: 3 },
    ],
    tiers: [{ round: 97, tier: 'exploratory', outcome: 'prepared' }],
    checks: [
      { id: 'stated_values', label: 'Applies every value the question states', passed: false, attempt: 1 },
      { id: 'stated_values', label: 'Applies every value the question states', passed: true, attempt: 2 },
    ],
    story: [{ phase: 'schema', title: 'Wrote SQL from the tables', state: 'done', at: 2 }],
    executed: { tier: 'exploratory', rowCountBucket: '2-10', ms: 120, proofs: [] },
    timings: { resolve: 14_000, schema_draft: 9_000, total: 24_000 },
    context: { used: { relations: ['sales.opportunities'], joins: [] } },
    warehouse: { attempts: 1, failures: 0, executions: 1 },
  });

  it('still explains every step, with the check labels standing in for their messages', () => {
    const explanation = explainAskRun({ receipt: withheld, payload: { sql: "SELECT COUNT(*) AS column_1 FROM sales.opportunities WHERE competitor = '?'", sqlLiteralsMasked: true, rowCountBucket: '2-10', columns: ['column_1'] }, status: 'completed' }) as RunExplanation;
    expect(explanation.ending).toBe('answered');
    expect(explanation.steps.map((step) => step.kind)).toEqual(['read', 'semantic', 'ai_sql', 'checks', 'warehouse', 'answer']);
    expect(explanation.aiCalls.every((call) => call.reply === undefined)).toBe(true);
    expect(explanation.steps.find((step) => step.kind === 'checks')!.reason).toBe('All checks passed after 1 failed check was fixed.');
    expect(explanation.steps.find((step) => step.kind === 'ai_sql')!.sql).toContain("'?'");
    expect(explanation.dataUsed.tables).toEqual(['sales.opportunities']);
    // A row-count range, not the count.
    expect(explanation.steps.find((step) => step.kind === 'warehouse')!.reason).toBe('About 2-10 rows.');
    expect(rowCountWords('none')).toBe('No rows');
    expect(rowCountWords('1')).toBe('1 row');
  });
});

describe('config keys never reach a business reader (V11 tester)', () => {
  // The exact detail the V11 tester saw under "Did not look for "Boston" in stored values".
  const hostDetail = 'no text column of these tables is allowlisted for value search (agent.runtimeValueGrounding.searchSafeColumns); the AI chooses the field from names and descriptions';

  it('says what the setting means instead of naming it', () => {
    expect(withoutConfigHints(hostDetail)).toBe('Searching stored values is not turned on for these tables, so the AI chose the field from its name and description.');
    expect(containsInternalCode(hostDetail)).toBe(true);
    expect(containsInternalCode(withoutConfigHints(hostDetail))).toBe(false);
  });

  it('drops an aside or a sentence that names a setting, and keeps the rest', () => {
    expect(withoutConfigHints('this project lists no tables Ask may read: warehouse modeling is on (modeling.mode in dql.config.json) and no warehouse catalog has been synced yet'))
      .toBe('this project lists no tables Ask may read: warehouse modeling is on and no warehouse catalog has been synced yet');
    expect(withoutConfigHints('Value lookup is disabled for this project. Enable agent.runtimeValueGrounding in dql.config.json to let DQL confirm a named value.'))
      .toBe('Value lookup is disabled for this project.');
    expect(withoutConfigHints('Set agent.resultReview.mode to on.')).toBe('A project setting that an admin controls is not turned on.');
  });

  it('leaves text without a config key, and SQL, exactly as they are', () => {
    expect(withoutConfigHints('Did not look for "Boston" in stored values')).toBe('Did not look for "Boston" in stored values');
    const sql = "SELECT agent.runtimeValueGrounding FROM t -- dql.config.json";
    expect(withoutConfigHints(sql)).toBe(sql);
    expect(plainRefs('the step failed (agent.valueProfile.include is empty)')).toBe('the step failed');
  });

  it('a stored run keeps its old detail, and "How it was answered" still shows it in words', () => {
    const explanation = explainAskRun({
      receipt: base({
        reading: 'Playoff wins of the Boston Celtics in 2008.',
        intent: { kind: 'analytics', reading: 'Playoff wins of the Boston Celtics in 2008.', unresolved: [] },
        story: [{ phase: 'search', title: 'Did not look for "Boston" in stored values', state: 'missed', detail: hostDetail, at: 1 }],
        failure: { stage: 'resolve', message: 'the reading could not be settled' },
      }),
      status: 'blocked',
    }) as RunExplanation;
    const read = explanation.steps.find((step) => step.kind === 'read')!;
    expect(read.story).toEqual([expect.objectContaining({ title: 'Did not look for "Boston" in stored values', detail: 'Searching stored values is not turned on for these tables, so the AI chose the field from its name and description.' })]);
    expect(JSON.stringify(explanation)).not.toMatch(/runtimeValueGrounding|searchSafeColumns|allowlisted/);
  });

  // V12 claims check and payroll page: "All 2 checks passed", "probe 164 ms · pack 1223 ms", and the certified tier
  // saying the payroll question "is modeled: warriors ppg …".
  it('says check counts in plain English and keeps internal words off the steps page', () => {
    expect([1, 2, 3].map(checksPassedSentence)).toEqual(['The check passed.', 'Both checks passed.', 'All 3 checks passed.']);
    expect(readerDetail('probe 164 ms · pack 1223 ms')).toBeUndefined();
    expect(readerDetail('base 20 ms')).toBeUndefined();
    expect(readerDetail('no certified block or semantic metric answers this ("player payroll in 2016" is modeled: warriors ppg regular vs playoffs 2016, player. Use warriors ppg instead of reporting a gap.)'))
      .toBe('No certified saved query or semantic metric answers this, so the AI wrote the SQL from the tables.');
    expect(readerDetail('Matched the certified block for this ranking.')).toBe('Matched the certified saved query for this ranking.');
    const payroll = explainAskRun({
      receipt: base({
        tiers: [{ round: 0, tier: 'certified', outcome: 'refused' }],
        refusals: [{ tier: 'certified', code: 'block_not_applicable', message: 'no certified block ("player payroll in 2016" is modeled: warriors ppg regular vs playoffs 2016, player)' }],
        story: [{ version: 1, phase: 'context', title: 'Searched the project: 10 tables', detail: 'probe 164 ms · pack 1223 ms', state: 'done', at: 1 }],
      }),
      payload: { gap: { kind: 'not_modeled', message: 'No column holds player salary or payroll data' } },
      status: 'blocked',
    })!;
    expect(payroll.steps.find((step) => step.kind === 'certified')?.reason).toBe('No certified saved query matches this question.');
    expect(JSON.stringify(payroll)).not.toMatch(/is modeled|probe 164 ms/);
    const answered = explainAskRun({ receipt: base({ checks: [{ label: 'A', passed: true }, { label: 'B', passed: true }], executed: { tier: 'exploratory', rowCount: 1 } }), payload: {}, status: 'completed' });
    expect(passedCheckCount(answered)).toBe(2);
    expect(answered?.steps.find((step) => step.kind === 'checks')?.reason).toBe('Both checks passed.');
  });
});

describe('a semantic metric read by a table column (Snowflake test 1, B6)', () => {
  it('the governed step names the column that sent it to the AI, never "not about a semantic metric"', () => {
    const receipt = base({
      ...aiAnswer,
      reading: 'Revenue by month in 2011.',
      intent: {
        kind: 'analytics', reading: 'Revenue by month in 2011.', unresolved: [],
        measures: [{ ref: 'metric:revenue' }],
        time: { ref: 'column:retail.online_retail.INVOICE_DATE', grain: 'month' },
        groupBy: [{ ref: 'column:retail.online_retail.INVOICE_DATE', role: 'time', grain: 'month' }],
        filters: [],
      },
    });
    const explanation = explainAskRun({ receipt, payload: { kind: 'uncertified' }, status: 'completed' })!;
    expect(explanation.steps.find((step) => step.id === 'governed')!.reason)
      .toBe('The question uses the semantic metric revenue, but INVOICE_DATE is a table column, not a semantic dimension, so the AI wrote the SQL.');
  });
});


describe('"Not used" reasons in plain words (C3, V18 p25)', () => {
  it('says the saved query, never the block, and drops the author\'s metricMappings hint', () => {
    expect(plainReason('block_not_applicable', 'block:sales.Net sales Q1: the block is fixed to order_date from 2025-01-01 up to 2025-04-01 and has no filter for another period (the question asks for 2024-01-01 up to 2024-04-01)'))
      .toBe('A certified saved query exists, but it does not answer this question as asked: Net sales Q1: the saved query is fixed to order_date from 2025-01-01 up to 2025-04-01 and has no filter for another period (the question asks for 2024-01-01 up to 2024-04-01).');
    const mapped = plainReason('block_not_applicable', 'net sales is not a plain aggregate over one column (sum of quantity * price), so it cannot be compared with the block; the block can declare it with metricMappings');
    expect(mapped).toBe('A certified saved query exists, but it does not answer this question as asked: net sales is not a plain aggregate over one column (sum of quantity * price), so it cannot be compared with the saved query.');
    for (const reason of [mapped, plainReason('block_not_applicable', 'grouping by region is not an output of the block (net_sales, year); the block SQL could not be read structurally')]) {
      expect(reason).not.toMatch(/\bblocks?\b|metricMappings/);
    }
  });

  it('names a table by its own name, never its full path, and leaves web addresses and SQL alone', () => {
    expect(plainReason('block_not_applicable', 'net sales reads "ACME_DB"."SALES"."SALES_COPY", the block reads ACME_DB.SALES.RESELLER_SALES.'))
      .toBe('A certified saved query exists, but it does not answer this question as asked: net sales reads SALES_COPY, the saved query reads RESELLER_SALES.');
    expect(savedQueryWords('see docs.example.com for more')).toBe('see docs.example.com for more');
    expect(savedQueryWords('SELECT * FROM DB.SCHEMA.T WHERE block = 1')).toBe('SELECT * FROM DB.SCHEMA.T WHERE block = 1');
    expect(savedQueryWords('a.b.c.d stays whole; the blocked row stays as written')).toBe('a.b.c.d stays whole; the blocked row stays as written');
  });

  it('the story under the step says it the same way', () => {
    expect(readerDetail('the block\'s period on ORDER_DATE is set by its inputs')).toBe("the saved query's period on ORDER_DATE is set by its inputs");
  });
});
