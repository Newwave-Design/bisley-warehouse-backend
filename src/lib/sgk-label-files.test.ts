import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanFileName, cleanZplJobs, looksLikePdf } from './sgk-label-files.js';

test('only real PDFs are accepted, whatever they are called', () => {
  assert.equal(looksLikePdf(Buffer.from('%PDF-1.4\n1 0 obj')), true);
  assert.equal(looksLikePdf(Buffer.from('<html>not a pdf</html>')), false);
  assert.equal(looksLikePdf(Buffer.from('%PDF-')), false);
  assert.equal(looksLikePdf('%PDF-1.4 as text'), false);
});

test('a file name is cleaned and always ends in .pdf', () => {
  assert.equal(cleanFileName('30-11-26.pdf'), '30-11-26.pdf');
  assert.equal(cleanFileName('SGK labels'), 'SGK labels.pdf');
  assert.equal(cleanFileName('a/b\\c:d*.pdf'), 'a b c d .pdf');
  assert.equal(cleanFileName(''), 'SGK-labels.pdf');
});

test('label jobs must be a list of ZPL labels', () => {
  assert.deepEqual(cleanZplJobs([' ^XA^FO0,0^FS^XZ ', '^XA^XZ']), ['^XA^FO0,0^FS^XZ', '^XA^XZ']);
  assert.equal(cleanZplJobs([]), null);
  assert.equal(cleanZplJobs('^XA^XZ'), null);
  assert.equal(cleanZplJobs(['^XA^XZ', 'rm -rf']), null);
  assert.equal(cleanZplJobs([`^XA${'0'.repeat(400_000)}^XZ`]), null);
});
