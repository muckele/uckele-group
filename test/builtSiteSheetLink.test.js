import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { filesWithSheetLinks } from '../scripts/check-built-site.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the built-site check names each file that holds a Google Sheets link', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'built-site-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'assets'));
  await writeFile(path.join(directory, 'index.html'), '<a href="/api/admin/deal-hunter/daily-deal-sheet">Sheet</a>');
  assert.deepEqual(await filesWithSheetLinks(directory), []);

  await writeFile(path.join(directory, 'assets', 'plain.js'), 'a="https://docs.google.com/spreadsheets/d/example/edit"');
  await writeFile(path.join(directory, 'assets', 'escaped.js'), String.raw`a="https:\/\/docs.google.com\/spreadsheets\/d\/example"`);
  await writeFile(path.join(directory, 'assets', 'encoded.js'), 'a="https%3A%2F%2Fdocs.google.com%2Fspreadsheets%2Fd%2Fexample"');
  assert.deepEqual(await filesWithSheetLinks(directory), [
    path.join('assets', 'encoded.js'), path.join('assets', 'escaped.js'), path.join('assets', 'plain.js'),
  ]);
});

test('no Google Sheets link is in the source files that the public site is built from', async () => {
  for (const directory of ['src', 'public', 'shared']) {
    assert.deepEqual(await filesWithSheetLinks(path.join(rootDir, directory)), [], directory);
  }
});
