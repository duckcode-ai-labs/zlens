import { describe, expect, it } from 'vitest';
import { formatStoryValue } from './value-format.js';

// Outputs the formatters gave before R3 moved them onto the one core formatter (main deb01989 + #412).
// A change here is a change to what people read: make it on purpose.
const VALUES = [0,0.5,1,3.5,12.345,99.995,100,999.5,1234.5678,12345,99999,100000,911395,1362123458.19,33116752392.08,-2500.5,-0.004,0.0587];

describe('story values keep their outputs on the core formatter (R3)', () => {
  it('short from a million up, whole money without cents', () => {
    expect(VALUES.map((value) => formatStoryValue(value))).toEqual(["0","0.5","1","3.5","12.35","100","100","999.5","1,234.57","12,345","99,999","100,000","911,395","1.4B","33.1B","-2,500.5","-0","0.06"]);
    expect(VALUES.map((value) => formatStoryValue(value, { kind: 'currency' }))).toEqual(["$0","$0.50","$1","$3.50","$12.35","$100.00","$100","$1,000","$1,235","$12,345","$99,999","$100,000","$911,395","$1.4B","$33.1B","-$2,501","-$0.00","$0.06"]);
    expect(VALUES.map((value) => formatStoryValue(value, { kind: 'currency', currency: 'EUR' }))).toEqual(["€0","€0.50","€1","€3.50","€12.35","€100.00","€100","€1,000","€1,235","€12,345","€99,999","€100,000","€911,395","€1.4B","€33.1B","-€2,501","-€0.00","€0.06"]);
    expect(VALUES.map((value) => formatStoryValue(value, { kind: 'percent' }))).toEqual(["0%","50%","100%","3.5%","12.35%","100%","100%","999.5%","1,234.57%","12,345%","99,999%","100,000%","911,395%","1,362,123,458.19%","33,116,752,392.08%","-2,500.5%","-0.4%","5.87%"]);
  });
});
