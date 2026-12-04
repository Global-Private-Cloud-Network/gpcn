// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * Every git-tracked source file opens with the copyright and SPDX lines, after
 * a shebang where one exists. The marker follows the extension alone: `#` for
 * shell, PowerShell and YAML, `//` for TypeScript and JavaScript.
 *
 * The file list comes from git rather than a glob, so a new file is covered the
 * moment it is tracked, and nothing under node_modules or dist is read.
 */
const COVERED = ['*.ts', '*.mjs', '*.sh', '*.ps1', '*.yml', '*.yaml'];
const HASH = ['.sh', '.ps1', '.yml', '.yaml'];
const CHECKER = 'scripts/licenseHeader.mjs';

function expectedHeader(file: string): string[] {
  const marker = HASH.some((ext) => file.endsWith(ext)) ? '#' : '//';
  return [`${marker} Copyright (c) GPCN Inc.`, `${marker} SPDX-License-Identifier: MPL-2.0`];
}

/** The two lines after any byte-order mark and shebang, and whether a blank line or the end follows. */
function opening(file: string): string[] {
  const lines = readFileSync(file, 'utf8')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/);
  const start = lines[0].startsWith('#!') ? 1 : 0;
  const ends = lines.length <= start + 2 || lines[start + 2] === '';
  return [...lines.slice(start, start + 2), ends ? 'blank' : 'not blank'];
}

function headed(file: string): boolean {
  return opening(file).join('\n') === [...expectedHeader(file), 'blank'].join('\n');
}

describe('license headers', () => {
  it('opens every tracked source file with the copyright and SPDX lines', () => {
    const files = execFileSync('git', ['ls-files', ...COVERED], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    expect(files.length).toBeGreaterThan(100);
    const missing = files.filter((file) => !headed(file));
    expect(missing).toEqual([]);
  });

  it('has the checker refuse a file without the header, or without the blank line after it, by name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpcn-license-'));
    try {
      const bare = join(dir, 'bare.ts');
      const crowded = join(dir, 'crowded.ts');
      const carrying = join(dir, 'carrying.sh');
      writeFileSync(bare, 'export const x = 1;\n');
      writeFileSync(crowded, `${expectedHeader(crowded).join('\n')}\nexport const x = 1;\n`);
      writeFileSync(carrying, `#!/usr/bin/env bash\n${expectedHeader(carrying).join('\n')}\n\necho ok\n`);
      const result = spawnSync('node', [CHECKER, '--check', bare, crowded, carrying], { encoding: 'utf8' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`Missing license header: ${bare}`);
      expect(result.stderr).toContain(`Missing license header: ${crowded}`);
      expect(result.stderr).not.toContain(carrying);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds the header once, keeps a shebang first and writes nothing on a second run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpcn-license-'));
    try {
      const files: Record<string, string> = {
        'bare.ts': 'export const x = 1;\n',
        'shebang.sh': '#!/usr/bin/env bash\necho ok\n',
        'crlf.yml': 'name: x\r\non: push\r\n',
        'bom.ps1': '\uFEFFWrite-Host ok\r\n',
      };
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
      const paths = Object.keys(files).map((name) => join(dir, name));

      const first = spawnSync('node', [CHECKER, ...paths], { encoding: 'utf8' });
      expect(first.status).toBe(0);
      const read = (name: string) => readFileSync(join(dir, name), 'utf8');
      expect(read('bare.ts')).toBe(
        '// Copyright (c) GPCN Inc.\n// SPDX-License-Identifier: MPL-2.0\n\nexport const x = 1;\n',
      );
      expect(read('shebang.sh')).toBe(
        '#!/usr/bin/env bash\n# Copyright (c) GPCN Inc.\n# SPDX-License-Identifier: MPL-2.0\n\necho ok\n',
      );
      expect(read('crlf.yml')).toBe(
        '# Copyright (c) GPCN Inc.\r\n# SPDX-License-Identifier: MPL-2.0\r\n\r\nname: x\r\non: push\r\n',
      );
      expect(read('bom.ps1')).toBe(
        '\uFEFF# Copyright (c) GPCN Inc.\r\n# SPDX-License-Identifier: MPL-2.0\r\n\r\nWrite-Host ok\r\n',
      );
      for (const path of paths) expect(headed(path)).toBe(true);

      const after = readdirSync(dir).map((name) => readFileSync(join(dir, name)));
      const second = spawnSync('node', [CHECKER, ...paths], { encoding: 'utf8' });
      expect(second.status).toBe(0);
      expect(readdirSync(dir).map((name) => readFileSync(join(dir, name)))).toEqual(after);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
