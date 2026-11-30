import { describe, expect, it } from 'vitest';
import { formatMetricValue, formatContribution } from './apps-api.js';
import { formatValue as formatSemanticValue } from './commands/semantic.js';

// Outputs the formatters gave before R3 moved them onto the one core formatter (main deb01989 + #412).
// A change here is a change to what people read: make it on purpose.
const VALUES = [0,0.5,1,3.5,12.345,99.995,100,999.5,1234.5678,12345,99999,100000,911395,1362123458.19,33116752392.08,-2500.5,-0.004,0.0587];

describe('server number text keeps its outputs on the core formatter (R3)', () => {
  it('App build notes: whole from 100 up, rounding as Math.round did', () => {
    expect(VALUES.map(formatMetricValue)).toEqual(["0","0.5","1","3.5","12.35","100","100","1,000","1,235","12,345","99,999","100,000","911,395","1,362,123,458","33,116,752,392","-2,500","-0","0.06"]);
    expect(VALUES.map(formatContribution)).toEqual(["+0","+0.5","+1","+3.5","+12.35","+100","+100","+1,000","+1,235","+12,345","+99,999","+100,000","+911,395","+1,362,123,458","+33,116,752,392","-2,500","-0","+0.06"]);
  });

  it('zlens semantic: four decimals under one, two otherwise', () => {
    expect(VALUES.map(formatSemanticValue)).toEqual(["0","0.5000","1","3.50","12.35","100.00","100","999.50","1,234.57","12,345","99,999","100,000","911,395","1,362,123,458.19","33,116,752,392.08","-2,500.50","-0.0040","0.0587"]);
  });
});
