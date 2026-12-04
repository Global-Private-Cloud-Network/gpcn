// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * Puts the license header at the top of each file named on the command line,
 * after a shebang where one exists, followed by one blank line. A file that
 * already carries it is left alone, so running it twice changes nothing.
 * `types:generate` runs it on the generated `src/api/schema.d.ts`, which would
 * otherwise lose the header on every regeneration.
 *
 *   node scripts/licenseHeader.mjs <files...>          add the header
 *   node scripts/licenseHeader.mjs --check <files...>  exit 1 naming each file without it
 *
 * The comment marker depends on the extension alone: `#` for shell,
 * PowerShell and YAML, `//` for everything else. The header lines end as the
 * file's first line does, so a CRLF file gets CRLF header lines, and a
 * byte-order mark stays at byte 0. `--check` also needs the blank line after
 * the header.
 */
import { readFileSync, writeFileSync } from 'fs';
import { pathToFileURL } from 'url';

const HEADER_LINES = ['Copyright (c) GPCN Inc.', 'SPDX-License-Identifier: MPL-2.0'];

const HASH_EXTENSIONS = ['.sh', '.ps1', '.yml', '.yaml'];

export function headerFor(file) {
  const marker = HASH_EXTENSIONS.some((ext) => file.endsWith(ext)) ? '#' : '//';
  return HEADER_LINES.map((line) => `${marker} ${line}`);
}

const BOM = '\uFEFF';

/** The text without a leading byte-order mark, its lines, and where the header goes. */
function read(text) {
  const bom = text.startsWith(BOM) ? BOM : '';
  const body = text.slice(bom.length);
  const lines = body.split(/\r?\n/);
  const start = lines[0].startsWith('#!') ? 1 : 0;
  return { bom, body, lines, start };
}

/** The two header lines, where they belong. */
function carriesLines(file, lines, start) {
  return headerFor(file).every((line, i) => lines[start + i] === line);
}

/** The two header lines where they belong, then a blank line or the end of the file. */
export function hasHeader(file, text) {
  const { lines, start } = read(text);
  const after = lines[start + 2];
  return carriesLines(file, lines, start) && (after === undefined || after === '');
}

/**
 * The text with the header put after the byte-order mark and the shebang. The
 * header's lines end as the file's first line does. A file whose first lines
 * already carry the header is returned as it is, whatever its endings.
 */
export function withHeader(file, text) {
  const { bom, body, lines, start } = read(text);
  if (carriesLines(file, lines, start)) return text;
  const firstBreak = body.indexOf('\n');
  const eol = firstBreak > 0 && body[firstBreak - 1] === '\r' ? '\r\n' : '\n';
  const header = [...headerFor(file), ''].join(eol) + eol;
  if (start === 0) return bom + header + body;
  const shebang = firstBreak === -1 ? body + eol : body.slice(0, firstBreak + 1);
  return bom + shebang + header + body.slice(shebang.length);
}

function main(args) {
  const check = args[0] === '--check';
  const files = check ? args.slice(1) : args;
  if (files.length === 0) {
    console.error('Usage: node scripts/licenseHeader.mjs [--check] <files...>');
    return 2;
  }
  const missing = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    if (check) {
      if (!hasHeader(file, text)) missing.push(file);
    } else {
      const next = withHeader(file, text);
      if (next !== text) writeFileSync(file, next);
    }
  }
  for (const file of missing) console.error(`Missing license header: ${file}`);
  return missing.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
