import { describe, expect, it } from 'vitest';
import { formatValue } from './ask-pipeline/outcomes.js';
import { parseExactDecimal } from './analytical-execution-graph.js';
import { investigationNumber } from './research/investigation/report.js';
import { formatNarrationNumber } from './narrate.js';
import { formatResultNumber } from './conversation/result-ops.js';
import { formatStoryFactValue } from './dashboard-story.js';

// Outputs the formatters gave before R3 moved them onto the one core formatter (main deb01989 + #412).
// A change here is a change to what people read: make it on purpose.
const VALUES = [0,0.5,1,3.5,12.345,99.995,100,999.5,1234.5678,12345,99999,100000,911395,1362123458.19,33116752392.08,-2500.5,-0.004,0.0587];

describe('agent number text keeps its outputs on the core formatter (R3)', () => {
  it('answer prose: digits only, as toFixed wrote them', () => {
    const metas = [undefined, { kind: 'percent', unit: 'fraction' }, { kind: 'percent', unit: 'percentage_points' }, { kind: 'percent', unit: 'percent', decimals: 2 }, { kind: 'count' }, { kind: 'currency' }, { kind: 'number', decimals: 3 }] as const;
    const expected: Record<string, string[]> = {
      "undefined": ["0","0.50","1","3.50","12.35","100.00","100","999.50","1234.57","12345","99999","100000","911395","1362123458.19","33116752392.08","-2500.50","-0.00","0.06"],
      "{\"kind\":\"percent\",\"unit\":\"fraction\"}": ["0.0%","50.0%","100.0%","350.0%","1234.5%","9999.5%","10000.0%","99950.0%","123456.8%","1234500.0%","9999900.0%","10000000.0%","91139500.0%","136212345819.0%","3311675239208.0%","-250050.0%","-0.4%","5.9%"],
      "{\"kind\":\"percent\",\"unit\":\"percentage_points\"}": ["0.0 pp","0.5 pp","1.0 pp","3.5 pp","12.3 pp","100.0 pp","100.0 pp","999.5 pp","1234.6 pp","12345.0 pp","99999.0 pp","100000.0 pp","911395.0 pp","1362123458.2 pp","33116752392.1 pp","-2500.5 pp","-0.0 pp","0.1 pp"],
      "{\"kind\":\"percent\",\"unit\":\"percent\",\"decimals\":2}": ["0.00%","0.50%","1.00%","3.50%","12.35%","100.00%","100.00%","999.50%","1234.57%","12345.00%","99999.00%","100000.00%","911395.00%","1362123458.19%","33116752392.08%","-2500.50%","-0.00%","0.06%"],
      "{\"kind\":\"count\"}": ["0","1","1","4","12","100","100","1000","1235","12345","99999","100000","911395","1362123458","33116752392","-2500","0","0"],
      "{\"kind\":\"currency\"}": ["0.00","0.50","1.00","3.50","12.35","100.00","100.00","999.50","1234.57","12345.00","99999.00","100000.00","911395.00","1362123458.19","33116752392.08","-2500.50","-0.00","0.06"],
      "{\"kind\":\"number\",\"decimals\":3}": ["0.000","0.500","1.000","3.500","12.345","99.995","100.000","999.500","1234.568","12345.000","99999.000","100000.000","911395.000","1362123458.190","33116752392.080","-2500.500","-0.004","0.059"],
    };
    for (const meta of metas) {
      const key = meta === undefined ? 'undefined' : JSON.stringify(meta);
      expect(VALUES.map((value) => formatValue(value, meta as never)), key).toEqual(expected[key]);
    }
  });

  it('narration: 1.4M, 911.4K', () => {
    expect(VALUES.map(formatNarrationNumber)).toEqual(["0","0.50","1","3.50","12.35","100.00","100","999.50","1.2K","12.3K","100.0K","100.0K","911.4K","1362.1M","33116.8M","-2.5K","-0.00","0.06"]);
  });

  it('result follow-ups: grouped, up to three decimals', () => {
    expect(VALUES.map(formatResultNumber)).toEqual(["0","0.5","1","3.5","12.345","99.995","100","999.5","1,234.57","12,345","99,999","100,000","911,395","1,362,123,458.19","33,116,752,392.08","-2,500.5","-0.004","0.059"]);
  });

  it('dashboard story facts: their unit and decimals', () => {
    const expected: Record<string, string[]> = {
      "undefined": ["0","0.5","1","3.5","12.35","100","100","999.5","1,234.57","12,345","99,999","100,000","911,395","1,362,123,458.19","33,116,752,392.08","-2,500.5","-0","0.06"],
      "percent": ["0%","50%","100%","350%","1,234.5%","9,999.5%","10,000%","99,950%","123,456.78%","1,234,500%","9,999,900%","10,000,000%","91,139,500%","136,212,345,819%","3,311,675,239,208%","-250,050%","-0.4%","5.87%"],
      "percent:1": ["0.0%","50.0%","100.0%","350.0%","1,234.5%","9,999.5%","10,000.0%","99,950.0%","123,456.8%","1,234,500.0%","9,999,900.0%","10,000,000.0%","91,139,500.0%","136,212,345,819.0%","3,311,675,239,208.0%","-250,050.0%","-0.4%","5.9%"],
      "currency:USD": ["$0.00","$0.50","$1.00","$3.50","$12.35","$100.00","$100.00","$999.50","$1,234.57","$12,345.00","$99,999.00","$100,000.00","$911,395.00","$1,362,123,458.19","$33,116,752,392.08","-$2,500.50","-$0.00","$0.06"],
      "currency:EUR:0": ["€0","€1","€1","€4","€12","€100","€100","€1,000","€1,235","€12,345","€99,999","€100,000","€911,395","€1,362,123,458","€33,116,752,392","-€2,501","-€0","€0"],
      "number:2": ["0.00","0.50","1.00","3.50","12.35","100.00","100.00","999.50","1,234.57","12,345.00","99,999.00","100,000.00","911,395.00","1,362,123,458.19","33,116,752,392.08","-2,500.50","-0.00","0.06"],
      "number": ["0","0.5","1","3.5","12.35","100","100","999.5","1,234.57","12,345","99,999","100,000","911,395","1,362,123,458.19","33,116,752,392.08","-2,500.5","-0","0.06"],
    };
    for (const unit of [undefined, 'percent', 'percent:1', 'currency:USD', 'currency:EUR:0', 'number:2', 'number']) {
      expect(VALUES.map((value) => formatStoryFactValue(value, unit)), String(unit)).toEqual(expected[String(unit)]);
    }
  });
});

describe('answer prose reads a warehouse\'s numeric text and a quarter as the table shows them (B3, D1)', () => {
  it('a share returned as text reads as a percent; a quarter as "Q1 2024"', () => {
    expect(formatValue('0.091112233293042612', { name: 'discount_rate', kind: 'percent', unit: 'fraction' })).toBe('9.1%');
    expect(formatValue('26622', { name: 'orders', kind: 'count' })).toBe('26622');
    expect(formatValue('2024-01-01', { name: 'order_quarter', kind: 'date', grain: 'quarter' })).toBe('Q1 2024');
    expect(formatValue(new Date(Date.UTC(2024, 3, 1)), { name: 'order_quarter', kind: 'date', grain: 'quarter' })).toBe('Q2 2024');
    // The why answer's cards read as its sentence does: with thousands separators.
    expect(investigationNumber(parseExactDecimal('26622')!, { name: 'orders', kind: 'count' }).formatted).toBe('26,622');
    expect(investigationNumber(parseExactDecimal('2480.5')!, { name: 'revenue', kind: 'currency' }).formatted).toBe('2,480.50');
    // Text with no meta, or a code, stays as it is.
    expect(formatValue('0.0911')).toBe('0.0911');
    expect(formatValue('00123', { name: 'code', kind: 'text' })).toBe('00123');
  });
});
