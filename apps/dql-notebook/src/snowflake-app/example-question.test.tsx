import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { themes } from '../themes/notebook-theme';
import {
  EXAMPLE_QUESTION_HINT,
  SavePanel,
  exampleQuestionShown,
  withExampleQuestion,
} from '../components/block-studio/BlockStudio';
import { blockExampleQuestions, blockSourceQuestion } from '../utils/block-studio';
import { UseInYourAgentsView } from './UseInYourAgents';
import type { AgentToolsPageData } from './agent-tools';
import { setSnowflakeApp } from './snowflake-app-mode';

/**
 * The Example question field (run 25, I4): Use in your agents said "Give it an example question" and no screen had a
 * place to type one. In the app for Snowflake the saved query's Metadata tab has it, pre-filled with the question Ask
 * answered, and the not-offered line opens it. Made-up names.
 */
const t = themes.paper;
const noop = () => undefined;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

afterEach(() => setSnowflakeApp(false));

const FROM_ASK = `block "Total net sales" {
  pattern = "custom"
  source_question = "What was net sales in the first quarter of 2025?"
  type = "semantic"
  status = "certified"
  owner = "DATA_LEAD"
  metrics = ["total_net_sales"]
}
`;

describe('what the field shows and writes', () => {
  it('is pre-filled with the question Ask answered; an example question, once given, wins', () => {
    expect(exampleQuestionShown(FROM_ASK)).toBe('What was net sales in the first quarter of 2025?');
    const given = withExampleQuestion(FROM_ASK, 'Net sales in Q1 2025?');
    expect(exampleQuestionShown(given)).toBe('Net sales in Q1 2025?');
    expect(exampleQuestionShown('block "x" {\n  type = "custom"\n}\n')).toBe('');
  });

  it('writes the first example question and keeps the others and the question Ask answered', () => {
    const given = withExampleQuestion(FROM_ASK, 'Net sales in Q1 2025?');
    expect(blockExampleQuestions(given)).toEqual(['Net sales in Q1 2025?']);
    expect(blockSourceQuestion(given)).toBe('What was net sales in the first quarter of 2025?');
    const two = `${given.replace('examples = [{ question = "Net sales in Q1 2025?" }]', 'examples = [{ question = "Net sales in Q1 2025?" }, { question = "Q1 2025 net sales" }]')}`;
    expect(blockExampleQuestions(withExampleQuestion(two, 'What were net sales in Q1 2025?'))).toEqual(['What were net sales in Q1 2025?', 'Q1 2025 net sales']);
    // Cleared, the first example goes and the field falls back to the question Ask answered.
    const cleared = withExampleQuestion(given, '');
    expect(blockExampleQuestions(cleared)).toEqual([]);
    expect(exampleQuestionShown(cleared)).toBe('What was net sales in the first quarter of 2025?');
  });
});

describe('the Metadata tab', () => {
  const panel = () => renderToStaticMarkup(
    <SavePanel
      metadata={{ name: 'Total net sales', domain: 'uncategorized', description: '', owner: 'DATA_LEAD', tags: [] }}
      draftMetadata={null}
      source={FROM_ASK}
      onSourceChange={noop}
      onChange={noop}
      t={t}
    />,
  );

  it('has the Example question field in the app, pre-filled, with what it is for', () => {
    setSnowflakeApp(true);
    const html = panel();
    expect(html).toContain('aria-label="Example question"');
    expect(html).toContain('value="What was net sales in the first quarter of 2025?"');
    expect(text(html)).toContain(`Example question ${EXAMPLE_QUESTION_HINT}`);
  });

  it('is unchanged outside the app', () => {
    setSnowflakeApp(false);
    const html = panel();
    expect(html).not.toContain('Example question');
    expect(html).toContain('placeholder="Saved query name"');
  });
});

describe('Use in your agents', () => {
  const data = (notOffered: AgentToolsPageData['notOffered']): AgentToolsPageData => ({
    appName: 'ZLENS_APP',
    list: { state: 'written', answers: 2, offered: 0, current: { answers: 2, offered: 0 } },
    notOffered,
    server: { name: 'ZLENS_APP.APP_PUBLIC.ZLENS_TOOLS', status: 'created' },
    warehouse: { name: 'ZLENS_APP_WH', chosen: false, known: true, ownWarehouseGrant: 'granted' },
    unreadableTables: [],
    snippets: { grants: '', schemaGrants: null, warehouseOption: '', check: '', mcpSpec: '', procedureSpec: '', instructions: '' },
    exactWordingNote: '',
  });
  const NO_QUESTION = 'It has no question. Give it an example question, word for word as people ask it, and certify it again.';

  it('a saved query with no question links straight to its Example question field', () => {
    const html = renderToStaticMarkup(
      <UseInYourAgentsView
        data={data([
          { name: 'Gross margin', reason: NO_QUESTION, path: 'blocks/gross_margin.dql', needsQuestion: true },
          { name: 'top_stores', reason: 'Its SQL has a row count in 2 places.', path: 'blocks/top_stores.dql' },
        ])}
        onGiveQuestion={noop}
        t={t}
      />,
    );
    expect(html.match(/data-testid="agent-tools-give-question"/g)?.length).toBe(1);
    expect(text(html)).toContain(`Gross margin : ${NO_QUESTION} Give it an example question`);
  });

  it('no link without a page to open or a way to open it (saved queries read-only)', () => {
    const entry = { name: 'Gross margin', reason: NO_QUESTION, needsQuestion: true as const };
    expect(renderToStaticMarkup(<UseInYourAgentsView data={data([entry])} onGiveQuestion={noop} t={t} />)).not.toContain('agent-tools-give-question');
    expect(renderToStaticMarkup(<UseInYourAgentsView data={data([{ ...entry, path: 'blocks/gross_margin.dql' }])} t={t} />)).not.toContain('agent-tools-give-question');
  });
});
