// Runs at the end of `npm run build`. Everything in dist is public, so the build fails if a
// Google Sheets link got into it. Reports file names only, never the link.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const distDirectory = path.resolve(path.dirname(scriptPath), '../dist');
// Also matches a link whose slashes are escaped or percent-encoded.
const googleSheetLink = /docs\.google\.com(?:\\?\/|%2F)spreadsheets/i;

export async function filesWithSheetLinks(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const matches = [];

  for (const entry of entries.filter((item) => item.isFile())) {
    const file = path.join(entry.parentPath, entry.name);
    if (googleSheetLink.test(await readFile(file, 'latin1'))) matches.push(path.relative(directory, file));
  }

  return matches.sort();
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const matches = await filesWithSheetLinks(distDirectory);

  if (matches.length > 0) {
    console.error(`The built site contains a Google Sheets link in: ${matches.join(', ')}. Move it to a server setting.`);
    process.exit(1);
  }

  console.log('No Google Sheets link in the built site.');
}
