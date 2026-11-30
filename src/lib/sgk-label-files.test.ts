import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanFileName, cleanLabelUpload, looksLikePdf } from './sgk-label-files.js';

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

test('label jobs must be ZPL, and each page keeps the order it belongs to', () => {
  assert.deepEqual(cleanLabelUpload({ jobs: [' ^XA^FO0,0^FS^XZ ', '^XA^XZ'], orders: ['000797ov', 'junk'] }), { jobs: ['^XA^FO0,0^FS^XZ', '^XA^XZ'], orders: ['000797OV', ''] });
  assert.deepEqual(cleanLabelUpload(['^XA^XZ']), { jobs: ['^XA^XZ'], orders: [''] });
  assert.equal(cleanLabelUpload({ jobs: [] }), null);
  assert.equal(cleanLabelUpload('^XA^XZ'), null);
  assert.equal(cleanLabelUpload({ jobs: ['^XA^XZ', 'rm -rf'] }), null);
  assert.equal(cleanLabelUpload({ jobs: [`^XA${'0'.repeat(400_000)}^XZ`] }), null);
});
