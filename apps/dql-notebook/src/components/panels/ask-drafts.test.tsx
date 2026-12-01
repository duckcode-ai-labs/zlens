import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { themes } from '../../themes/notebook-theme';
import { askSaveDefaultName, draftNameFromPath, pickableBlocks, savedQueryNameFromQuestion } from '../blocks/block-types';
import { ClearAskDrafts, clearAskDraftsPrompt } from './BuildSidebar';

describe('automatic Ask drafts in the notebook', () => {
  it('pickers leave out the drafts Ask saved on its own', () => {
    const blocks = [
      { name: 'lakers_top_rebounders', automaticDraft: undefined },
      { name: 'about_2009', automaticDraft: true },
      { name: 'my_edited_draft', automaticDraft: false },
    ];
    expect(pickableBlocks(blocks).map((block) => block.name)).toEqual(['lakers_top_rebounders', 'my_edited_draft']);
  });

  it('names a draft by its whole name, not its path', () => {
    expect(draftNameFromPath('domains/nba/blocks/_drafts/how_many_points_lebron_james_score_2012_playoffs.dql')).toBe('how_many_points_lebron_james_score_2012_playoffs');
  });

  it('names a saved answer from its question as a short title, cut only between words (run 2, bug 9)', () => {
    expect(savedQueryNameFromQuestion('Which nations had the most net revenue in 1997?')).toBe('Which nations had the most net revenue in 1997');
    // At most 60 characters, cut between words, never on a dangling small word.
    const long = savedQueryNameFromQuestion('How many regular season games did the Golden State Warriors win in 2016?');
    expect(long).toBe('How many regular season games did the Golden State Warriors');
    expect(long.length).toBeLessThanOrEqual(60);
    expect(savedQueryNameFromQuestion('what is the total net revenue for every nation in the whole of the year 1997 by ship date')).toBe('What is the total net revenue for every nation in the whole');
    expect(savedQueryNameFromQuestion('2016 playoff scorers')).toBe('2016 playoff scorers');
    expect(savedQueryNameFromQuestion('??')).toBe('Saved answer');
  });

  it("offers the answer's own name when it reads as a name, else the question as a title, never a code name", () => {
    expect(askSaveDefaultName('Which nations had the most net revenue in 1997?')).toBe('Which nations had the most net revenue in 1997');
    expect(askSaveDefaultName('Which nations had the most net revenue in 1997?', 'ai_answer_net_revenue_by_nation_1997')).toBe('Which nations had the most net revenue in 1997');
    expect(askSaveDefaultName('Which nations had the most net revenue in 1997?', 'Net revenue by nation')).toBe('Net revenue by nation');
    expect(askSaveDefaultName('', 'ai_answer_net_revenue_by_nation_1997')).toBe('Ai answer net revenue by nation 1997');
    expect(askSaveDefaultName('   ')).toBe('Saved answer');
  });

  it('offers a short name from what the answer works out, not the whole question (V18 p8, issue 8)', () => {
    const question = 'Which nations had the most net revenue by order date in 1997?';
    const sql = 'SELECT NATION, SUM(NET_REVENUE) AS net_revenue FROM ZLENS_REVIEW.TPCH.TPCH_REVENUE WHERE ORDER_YEAR = 1997 GROUP BY NATION ORDER BY net_revenue DESC LIMIT 10';
    const name = askSaveDefaultName(question, 'ai_answer_which_nations', { sql });
    expect(name).toBe('Net revenue by nation, 1997 (order year)');
    expect(name.split(' ').length).toBeLessThanOrEqual(7);
    // A metric answer says the same from its metrics, dimensions and filters.
    expect(askSaveDefaultName(question, undefined, { metrics: ['net_revenue'], dimensions: ['nation'], filters: [{ dimension: 'order_year', operator: '=', values: ['1997'] }] })).toBe('Net revenue by nation, 1997 (order year)');
    // The answer's own readable name still comes first; with no number to name, the question as a title.
    expect(askSaveDefaultName(question, 'Net revenue by nation', { sql })).toBe('Net revenue by nation');
    expect(askSaveDefaultName('Who scored the most in 2016?', undefined, { sql: 'SELECT player_name, points FROM scorers WHERE season = 2016' })).toBe('Who scored the most in 2016');
  });

  it('"Clear drafts" asks once, saying what goes and what stays', () => {
    expect(clearAskDraftsPrompt(29)).toBe('Remove 29 automatic drafts? Saved queries you edited or certified stay.');
    expect(clearAskDraftsPrompt(1)).toBe('Remove 1 automatic draft? Saved queries you edited or certified stay.');
    const idle = renderToStaticMarkup(createElement(ClearAskDrafts, { count: 29, onCleared: () => undefined, t: themes.light }));
    expect(idle).toContain('29 automatic drafts from Ask');
    expect(idle).toContain('Clear drafts');
    expect(idle).not.toContain('Remove 29');
    const confirming = renderToStaticMarkup(createElement(ClearAskDrafts, { count: 29, onCleared: () => undefined, t: themes.light, initialStep: 'confirm' }));
    expect(confirming).toContain('Remove 29 automatic drafts? Saved queries you edited or certified stay.');
    expect(confirming).toContain('>Remove<');
    expect(confirming).toContain('>Cancel<');
  });
});
