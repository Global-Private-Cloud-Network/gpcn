// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { execFile } from 'child_process';
import { printWarn } from './output.js';

/**
 * Opening a URL the API handed us, without letting it run anything.
 *
 * On Windows it does not go through `cmd /c start "" <url>`. `execFile`
 * avoids *a* shell, but `cmd /c` *is* one, and Node only quotes an argument
 * that contains whitespace. A URL has none, so it would reach cmd bare, where
 * `&`, `|`, `^` and `%VAR%` are all live: with `echo` standing in for `start`
 * and `&ver` appended to the URL, the same construction runs `ver`. The URL
 * comes from the API, so that is remote code execution from a server response
 * — from anything that can answer for the API — on every Windows machine that
 * runs `vm console --open`.
 *
 * `rundll32 url.dll,FileProtocolHandler` opens a URL with the default handler
 * and takes its argument literally, so there is no parser to escape for.
 * macOS and Linux are not routed through a shell.
 */
export function launchCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } {
  if (platform === 'win32') return { file: 'rundll32', args: ['url.dll,FileProtocolHandler', url] };
  if (platform === 'darwin') return { file: 'open', args: [url] };
  return { file: 'xdg-open', args: [url] };
}

/**
 * The only URLs worth handing to a browser from here.
 *
 * Checked on every platform, not only Windows, because a `file:` or a custom
 * scheme handed to the default handler does whatever that handler does, and
 * the value came from the network. A console lives on https and nowhere else.
 */
export function assertOpenableUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Refusing to open '${url}': it is not a URL.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing to open '${url}': only https URLs are opened.`);
  }
}

export function openInBrowser(url: string): void {
  assertOpenableUrl(url);
  const { file, args } = launchCommand(url);
  // The callback is the error path. Without it a missing opener — no
  // `xdg-open` on a headless box, which is common — fails silently: the
  // command reports success, no browser appears, and nothing says why.
  execFile(file, args, (err) => {
    if (err) printWarn(`Could not open a browser with '${file}': ${err.message}. The URL is above.`);
  });
}
