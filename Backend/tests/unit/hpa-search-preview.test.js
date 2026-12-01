'use strict';

// The search preview under an answer (GET /hpa-proxy/search-results): the download asks HPA for
// three columns only, and the page gets the rows it asks for with the size of the whole search.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { createRouter, hpaSearchDownloadUrl } = require('../../src/http/routes/hpaProxy');

test('a search page becomes HPA\'s download API with three columns; a + in the path is a space', () => {
  const url = hpaSearchDownloadUrl('https://www.proteinatlas.org/search/tissue_category_rna:liver;Tissue+enriched+AND+chromosome:4');
  assert.equal(url.origin, 'https://www.proteinatlas.org');
  assert.equal(url.pathname, '/api/search_download.php');
  assert.equal(url.searchParams.get('search'), 'tissue_category_rna:liver;Tissue enriched AND chromosome:4');
  assert.equal(url.searchParams.get('columns'), 'g,eg,gd');
  assert.equal(url.searchParams.get('format'), 'json');
  assert.equal(url.searchParams.get('compress'), 'no');
  // A value AtlasAI wrote with encodeURIComponent keeps its own plus sign and comma.
  assert.equal(
    hpaSearchDownloadUrl('https://www.proteinatlas.org/search/protein_class:A%2BB%2CC').searchParams.get('search'),
    'protein_class:A+B,C'
  );
});

test('anything but an HPA search page is refused before a request is made', () => {
  for (const bad of [
    'https://example.org/search/ALB',
    'http://www.proteinatlas.org/search/ALB',
    'https://www.proteinatlas.org/ENSG00000163631-ALB',
    'https://www.proteinatlas.org/search/',
    'https://www.proteinatlas.org/search/%E0%A4%A',
    'not a url'
  ]) {
    assert.throws(() => hpaSearchDownloadUrl(bad), TypeError, bad);
  }
});

function serve(router, run) {
  const app = express();
  const logged = [];
  app.use((req, _res, next) => { req.log = { error: (event, msg, fields) => logged.push({ event, fields }) }; next(); });
  app.use('/hpa-proxy', router);
  const server = http.createServer(app);
  return new Promise((resolve, reject) => server.listen(0, '127.0.0.1', async () => {
    try { await run(`http://127.0.0.1:${server.address().port}/hpa-proxy/search-results`, logged); resolve(); } catch (error) { reject(error); } finally { server.close(); }
  }));
}

const SEARCH = encodeURIComponent('https://www.proteinatlas.org/search/tissue_category_rna:Detected+in+all');
const ROWS = Array.from({ length: 12 }, (_, i) => ({ Gene: `G${i}`, Ensembl: `ENSG${String(i).padStart(11, '0')}`, 'Gene description': 'd' }));

test('limit returns the first rows and the size of the whole search; without it, every row', async () => {
  await serve(createRouter({ fetchSearchResults: async () => ROWS }), async base => {
    const preview = await (await fetch(`${base}?url=${SEARCH}&limit=5`)).json();
    assert.deepEqual(preview.rows.map(row => row.Gene), ['G0', 'G1', 'G2', 'G3', 'G4']);
    assert.equal(preview.totalCount, 12);
    const all = await (await fetch(`${base}?url=${SEARCH}`)).json();
    assert.equal(all.rows.length, 12);
    assert.equal(all.totalCount, 12);
    for (const bad of ['0', '-1', 'abc', '2.5', '1001']) {
      const response = await fetch(`${base}?url=${SEARCH}&limit=${bad}`);
      assert.equal(response.status, 400, bad);
      assert.deepEqual(await response.json(), { error: 'invalid_limit' });
    }
  });
});

test('a search still too big says so; other failures stay generic, and both are logged', async () => {
  const tooLarge = Object.assign(new Error('HPA response exceeded the configured size limit.'), { code: 'HPA_RESPONSE_TOO_LARGE' });
  await serve(createRouter({ fetchSearchResults: async () => { throw tooLarge; } }), async (base, logged) => {
    const response = await fetch(`${base}?url=${SEARCH}&limit=5`);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'hpa_search_too_large' });
    assert.equal(logged[0].event, 'HPA_PROXY_SEARCH_FAILED');
    assert.equal(logged[0].fields.search, '/search/tissue_category_rna:Detected+in+all');
  });
  await serve(createRouter({ fetchSearchResults: async () => { throw new Error('socket hang up'); } }), async base => {
    const response = await fetch(`${base}?url=${SEARCH}&limit=5`);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'hpa_upstream_failed' });
  });
  await serve(createRouter(), async base => {
    const response = await fetch(`${base}?url=${encodeURIComponent('https://example.org/search/ALB')}&limit=5`);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_hpa_url' });
  });
});
