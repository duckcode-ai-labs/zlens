import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { metricSavedNotice } from './DbtFirstModelingPage';

describe('New metric says the metric it saved by name, never its file (L2, V18 p25)', () => {
  it('names the metric', () => {
    expect(metricSavedNotice('Revenue')).toBe('Saved the metric “Revenue”. Ask and saved queries can use it now.');
  });

  it('the drawer hands back the metric\'s name, not the path the server wrote', () => {
    const page = readFileSync(join(__dirname, 'DbtFirstModelingPage.tsx'), 'utf8');
    expect(page).toContain('onSaved={(label) => { setMetricDrawerOpen(false); setNotice(metricSavedNotice(label)); }}');
    expect(page).toContain('onSaved(label.trim() || titleCase(slugName));');
    expect(page).not.toContain('Metric saved to ${path}');
  });
});
