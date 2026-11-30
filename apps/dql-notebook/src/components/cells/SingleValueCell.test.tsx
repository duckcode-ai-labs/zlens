import { describe, expect, it } from 'vitest';
import { singleValueText } from './SingleValueCell';

// Outputs the formatters gave before R3 moved them onto the one core formatter (main deb01989 + #412).
// A change here is a change to what people read: make it on purpose.
const VALUES = [0,0.5,1,3.5,12.345,99.995,100,999.5,1234.5678,12345,99999,100000,911395,1362123458.19,33116752392.08,-2500.5,-0.004,0.0587];

describe('a Single value cell keeps its outputs on the core formatter (R3)', () => {
  it('number, currency, percent and duration', () => {
    expect(VALUES.map((value) => singleValueText(value, 'number'))).toEqual(["0","0.50","1","3.50","12.35","100.00","100","999.50","1,234.57","12,345","99,999","100,000","911,395","1,362,123,458.19","33,116,752,392.08","-2,500.5","-0.00","0.06"]);
    expect(VALUES.map((value) => singleValueText(value, 'currency'))).toEqual(["$0.00","$0.50","$1.00","$3.50","$12.35","$100.00","$100.00","$999.50","$1,234.57","$12,345.00","$99,999.00","$100,000.00","$911,395.00","$1,362,123,458.19","$33,116,752,392.08","-$2,500.50","-$0.00","$0.06"]);
    expect(VALUES.map((value) => singleValueText(value, 'percent'))).toEqual(["0.0%","50.0%","100.0%","350.0%","1234.5%","9999.5%","10000.0%","99950.0%","123456.8%","1234500.0%","9999900.0%","10000000.0%","91139500.0%","136212345819.0%","3311675239208.0%","-250050.0%","-0.4%","5.9%"]);
    expect(VALUES.map((value) => singleValueText(value, 'duration'))).toEqual(["0.0s","0.5s","1.0s","3.5s","12.3s","1.7m","1.7m","16.7m","20.6m","3.4h","27.8h","27.8h","253.2h","378367.6h","9199097.9h","-2500.5s","-0.0s","0.1s"]);
    expect(singleValueText(null, 'number')).toBe('—');
  });
});
