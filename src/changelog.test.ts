// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

/**
 * The changelog's top heading names the version `gpcn --version` reports.
 *
 * Releases are cut from these headings, and the version moves with the change
 * that ships in it, so the two have to agree in every commit.
 */
export function topHeadingVersion(changelog: string): string | undefined {
  return /^## (\d+\.\d+\.\d+)\b/m.exec(changelog)?.[1];
}

describe('the changelog', () => {
  it('heads with the version in package.json', () => {
    const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
    expect(topHeadingVersion(readFileSync('CHANGELOG.md', 'utf8'))).toBe(version);
  });

  it('reads the version from the first heading only', () => {
    expect(topHeadingVersion('# Changelog\n\n## 1.7.0 — 2027-01-02\n\n## 1.6.0 — 2026-12-03\n')).toBe('1.7.0');
  });
});
