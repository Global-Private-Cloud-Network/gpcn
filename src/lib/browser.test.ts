// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach } from 'vitest';

const execFileMock = vi.fn();
vi.mock('child_process', () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

const { launchCommand, assertOpenableUrl, openInBrowser } = await import('./browser.js');

beforeEach(() => {
  execFileMock.mockReset();
});

describe('opening a URL the API supplied', () => {
  it('never routes a URL through cmd on Windows', () => {
    // Not `cmd /c start "" <url>`, which leaves the URL unquoted, because Node
    // quotes only arguments that contain whitespace and a URL has none.
    const { file, args } = launchCommand('https://console.example/x&ver', 'win32');
    expect(file).not.toMatch(/cmd/i);
    expect(args).not.toContain('/c');
    expect(args).toContain('https://console.example/x&ver');
  });

  it('uses the platform opener directly elsewhere', () => {
    expect(launchCommand('https://a', 'darwin')).toEqual({ file: 'open', args: ['https://a'] });
    expect(launchCommand('https://a', 'linux')).toEqual({ file: 'xdg-open', args: ['https://a'] });
  });

  it('opens https and nothing else', () => {
    expect(() => assertOpenableUrl('https://console.example/session/abc')).not.toThrow();
    expect(() => assertOpenableUrl('http://console.example/session/abc')).toThrow(/only https/);
    expect(() => assertOpenableUrl('file:///etc/passwd')).toThrow(/only https/);
    expect(() => assertOpenableUrl('javascript:alert(1)')).toThrow(/only https/);
    expect(() => assertOpenableUrl('not a url')).toThrow(/not a URL/);
  });

  // The guard and the launcher are each tested on their own, which passes
  // whether or not the function that composes them calls the guard. Without
  // it in openInBrowser, `vm console --open` hands an arbitrary scheme from an
  // API response to the platform opener.
  it.each([
    ['a file URL', 'file:///etc/passwd'],
    ['a plain http URL', 'http://console.example/x'],
    ['a javascript URL', 'javascript:alert(1)'],
    ['something that is not a URL at all', 'not a url'],
  ])('refuses %s without spawning anything', (_label, url) => {
    expect(() => openInBrowser(url)).toThrow();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('spawns the platform opener for an https URL', () => {
    // The other half: a guard that refused everything would pass the cases
    // above while breaking the feature.
    openInBrowser('https://console.example/session/abc');
    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [file, args] = execFileMock.mock.calls[0] as [string, string[]];
    expect(file).toBe(launchCommand('https://console.example/session/abc').file);
    expect(args).toContain('https://console.example/session/abc');
  });

  it('says so when the opener is not there', () => {
    // Unreported, a missing opener — no xdg-open on a headless box, which is
    // common — fails silently: the command reports success, no browser
    // appears, and nothing says why.
    const warned: string[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
      warned.push(a.map(String).join(' '));
    });
    execFileMock.mockImplementation((_file: string, _args: string[], cb?: (e: Error) => void) => {
      cb?.(Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' }));
    });
    try {
      openInBrowser('https://console.example/session/abc');
    } finally {
      spy.mockRestore();
    }
    expect(warned.join('\n')).toMatch(/Could not open a browser/);
    // Names the opener it tried, so the reader knows what to install.
    expect(warned.join('\n')).toMatch(/xdg-open|open|rundll32/);
  });

  it('says nothing when the opener starts', () => {
    const warned: string[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
      warned.push(a.map(String).join(' '));
    });
    execFileMock.mockImplementation((_file: string, _args: string[], cb?: (e: Error | null) => void) => {
      cb?.(null);
    });
    try {
      openInBrowser('https://console.example/session/abc');
    } finally {
      spy.mockRestore();
    }
    expect(warned).toEqual([]);
  });

  it('hands the opener one literal argument, metacharacters and all', () => {
    // What matters is that the URL arrives as a single argv entry, and that is
    // checkable on every platform. Spawning `cmd /c echo` would measure what
    // cmd does rather than what this code does, run on Windows only, and fail
    // on a non-English Windows for an unrelated reason.
    const { args } = launchCommand('https://console.example/x&ver%PATH%^|', 'win32');
    expect(args).toHaveLength(2);
    expect(args[1]).toBe('https://console.example/x&ver%PATH%^|');
  });
});
