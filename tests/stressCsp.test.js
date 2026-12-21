// Regression for #157: strict-CSP sites (no 'unsafe-inline') blocked
// page.addScriptTag({ content }) and crashed every stress cell.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

describe('stress harness CSP handling', () => {
  const src = fs.readFileSync(path.join(__dirname, 'stress/harness.js'), 'utf8');
  it('launches its browser context with bypassCSP so the bundle can be injected', () => {
    const launch = src.slice(src.indexOf('launchPersistentContext('));
    expect(launch.slice(0, 600)).toMatch(/bypassCSP:\s*true/);
  });
});
