import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { themes } from '../themes/notebook-theme';
import { StatusWorkflowView } from '../components/block-studio/BlockStudio';
import { DeprecateConfirmView, deprecateConfirmLines } from './DeprecateConfirm';

/**
 * Deprecate asks first, in the ZLens app for Snowflake (run 26: I1r, bug 16). It says what happens: the answer stops
 * being certified, and an entry already sent to a semantic view stays there until its removal script is applied.
 * Outside the app Deprecate is one click, as before. Made-up names.
 */
const t = themes.paper;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

/** The first button in a rendered tree whose text is `label`. */
function button(node: ReactNode, label: string): ReactElement<{ onClick?: () => void; children?: ReactNode }> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = button(child, label);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const props = node.props as { children?: ReactNode };
  if (node.type === 'button' && text(renderToStaticMarkup(node)) === label) return node as ReactElement<{ onClick?: () => void; children?: ReactNode }>;
  return button(props.children, label);
}

const workflow = (overrides: Partial<Parameters<typeof StatusWorkflowView>[0]> = {}) => StatusWorkflowView({
  currentStatus: 'certified',
  updating: false,
  asksFirst: true,
  confirming: false,
  onTransition: vi.fn(),
  onAsk: vi.fn(),
  t,
  ...overrides,
});

describe('Deprecate on a saved query', () => {
  it('in the app, asks first: the click opens the confirm and changes nothing', () => {
    const onTransition = vi.fn();
    const onAsk = vi.fn();
    button(workflow({ onTransition, onAsk }), 'Deprecate')!.props.onClick!();
    expect(onAsk).toHaveBeenCalledWith('deprecated');
    expect(onTransition).not.toHaveBeenCalled();
  });

  it('outside the app, stays one click, as before (standard OSS unchanged)', () => {
    const onTransition = vi.fn();
    const onAsk = vi.fn();
    button(workflow({ asksFirst: false, onTransition, onAsk }), 'Deprecate')!.props.onClick!();
    expect(onTransition).toHaveBeenCalledWith('deprecated');
    expect(onAsk).not.toHaveBeenCalled();
    // Move to draft never asks.
    const back = vi.fn();
    button(workflow({ currentStatus: 'deprecated', onTransition: back }), 'Move to draft')!.props.onClick!();
    expect(back).toHaveBeenCalledWith('draft');
  });

  it('while it asks, the Deprecate button waits for the confirm below it', () => {
    const tree = workflow({ confirming: true, children: <span>the confirm</span> });
    expect(button(tree, 'Deprecate')).toBeUndefined();
    expect(text(renderToStaticMarkup(tree))).toContain('the confirm');
  });

  it('the confirm says what happens, names the entry that stays in a semantic view, and deprecates only on its own button', () => {
    expect(deprecateConfirmLines([])).toEqual(['Deprecate this saved query? It stops being certified: people and agents no longer get it as a certified answer.']);
    const lines = deprecateConfirmLines([{ view: 'DEMO_DB.ERP.ORDERS_SV', entry: 'ZLENS_TOTAL_NET_SALES' }]);
    expect(lines).toEqual([
      'Deprecate this saved query? It stops being certified: people and agents no longer get it as a certified answer.',
      'ZLENS_TOTAL_NET_SALES stays in ORDERS_SV until its removal script is applied there, so Cortex Analyst and agents can still answer from it. Once it is deprecated, prepare the removal script here.',
    ]);
    for (const line of lines) expect(line).not.toMatch(/[\u2014\u2013]/);
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const tree = DeprecateConfirmView({ entries: [{ view: 'DEMO_DB.ERP.ORDERS_SV', entry: 'ZLENS_TOTAL_NET_SALES' }], busy: false, onConfirm, onCancel, t });
    expect(text(renderToStaticMarkup(tree))).toContain(lines[1]!);
    button(tree, 'Cancel')!.props.onClick!();
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    button(tree, 'Deprecate')!.props.onClick!();
    expect(onConfirm).toHaveBeenCalled();
  });
});
