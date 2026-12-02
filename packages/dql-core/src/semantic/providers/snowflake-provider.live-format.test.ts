import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SemanticLayer } from '../semantic-layer.js';
import { SNOWFLAKE_SEMI_ADDITIVE_METRIC_TYPE, importSnowflakeSemanticView, snowflakeMetricFacts } from './snowflake-provider.js';

/**
 * The importer against rows Snowflake returned live on 2 Dec 2026 (Phase 0 of
 * the advanced analytics build), read from inside a Native App: a view with a
 * NON ADDITIVE BY metric, a view-level derived metric, a private fact and
 * metric, custom instructions and a verified query.
 */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/snowflake-flight-ops.live-2026-12-02.json', import.meta.url), 'utf-8')) as {
  view: { database: string; schema: string; name: string };
  desc_semantic_view: Array<Record<string, unknown>>;
  show_semantic_dimensions_for_metric: Record<string, Array<Record<string, unknown>>>;
};
const view = { name: fixture.view.name, databaseName: fixture.view.database, schemaName: fixture.view.schema };

describe('Snowflake semantic views, live format of 2 Dec 2026', () => {
  it('imports every public object it understands, and names everything else', () => {
    const layer = new SemanticLayer();
    const report = importSnowflakeSemanticView(layer, view, fixture.desc_semantic_view, { yaml: null, yamlError: 'not read in this test', dimensionsForMetric: fixture.show_semantic_dimensions_for_metric });
    expect(report.imported).toEqual({ tables: 3, relationships: 2, dimensions: 6, metrics: 5, nonAdditiveMetrics: 1 });
    expect(report.leftOut).toEqual([
      { kind: 'custom_instructions', name: 'custom instructions', reason: 'instructions for Cortex are not part of the model' },
      { kind: 'verified_query', name: '1 verified query', reason: 'verified queries are not imported yet' },
      { kind: 'metric', name: 'TOTAL_DEP_DELAY', reason: 'it is private in the semantic view' },
    ]);
    expect(layer.getCube('flight_ops_flights')?.joins.map((join) => join.sql)).toEqual(['${left}.AIRLINE_CODE = ${right}.AIRLINE_CODE', '${left}.CANCELLATION_CODE = ${right}.CANCELLATION_CODE']);
  });

  it('NON ADDITIVE BY from DESC: never a plain sum, with the dimension in Snowflake\'s order', () => {
    const layer = new SemanticLayer();
    importSnowflakeSemanticView(layer, view, fixture.desc_semantic_view);
    const lastDay = layer.getMetric('flights_on_last_day')!;
    expect(lastDay).toMatchObject({ metricType: SNOWFLAKE_SEMI_ADDITIVE_METRIC_TYPE, type: 'custom', table: '' });
    expect(snowflakeMetricFacts(lastDay)?.nonAdditiveBy).toEqual([{ dimension: 'flight_ops_flights.flight_date', snowflakeName: 'FLIGHTS.FLIGHT_DATE', sort: 'desc', nulls: 'last' }]);
    expect(layer.composeQuery({ metrics: ['flights_on_last_day'], dimensions: ['airline_name'], driver: 'snowflake' })).toBeFalsy();
    // Its twin without the clause is a plain count of flights.
    expect(layer.getMetric('flight_count')).toMatchObject({ type: 'sum', sql: '(1)', metricType: 'simple' });
    expect(layer.composeQuery({ metrics: ['flight_count'], dimensions: ['airline_name'], driver: 'snowflake' })?.sql).toContain('FLIGHTS_DB.AA_FLIGHTS.AIRLINES');
  });

  it('the view-level derived metric is a ratio over one table\'s metrics; a private fact still builds a public metric', () => {
    const layer = new SemanticLayer();
    importSnowflakeSemanticView(layer, view, fixture.desc_semantic_view);
    expect(layer.getMetric('cancellation_rate')).toMatchObject({ metricType: 'ratio', cube: 'flight_ops_flights', typeParams: { numerator: { name: 'cancelled_flights' }, denominator: { name: 'flight_count' } } });
    expect(layer.composeQuery({ metrics: ['cancellation_rate'], dimensions: ['reason'], driver: 'snowflake' })?.sql).toMatch(/NULLIF/);
    expect(layer.getMetric('avg_dep_delay')).toMatchObject({ type: 'avg', sql: '(DEP_DELAY_MINUTES)' });
    expect(layer.getMetric('total_dep_delay')).toBeUndefined();
  });

  it('the dimensions per metric: Snowflake\'s own list where it answered, the same list from the structure elsewhere', () => {
    const layer = new SemanticLayer();
    importSnowflakeSemanticView(layer, view, fixture.desc_semantic_view, { dimensionsForMetric: fixture.show_semantic_dimensions_for_metric });
    const all = ['flight_ops_airlines.airline_name', 'flight_ops_flights.flight_date', 'flight_ops_flights.flight_month', 'flight_ops_flights.origin_airport', 'flight_ops_flights.origin_state', 'flight_ops_reasons.reason'];
    expect(snowflakeMetricFacts(layer.getMetric('cancellation_rate')!)).toMatchObject({ validDimensions: all, validDimensionsSource: 'show_semantic_dimensions' });
    expect(snowflakeMetricFacts(layer.getMetric('flights_on_last_day')!)).toMatchObject({ validDimensions: all, validDimensionsSource: 'show_semantic_dimensions' });
    // From the view's structure, the same six (order aside): flights reaches airlines and reasons many-to-one.
    expect([...snowflakeMetricFacts(layer.getMetric('flight_count')!)!.validDimensions!].sort()).toEqual([...all].sort());
  });
});
