import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { SEARCH_PREVIEW_ROWS, SearchPreviewError, moreGenes, previewError, searchPreviewUrl } from './searchPreview';

const SEARCH = 'https://www.proteinatlas.org/search/tissue_category_rna:Detected+in+all';

test('the preview asks the server for the rows it shows', () => {
  expect(SEARCH_PREVIEW_ROWS).toBe(5);
  expect(searchPreviewUrl('http://api.test/hpa-proxy/search-results', SEARCH))
    .toBe(`http://api.test/hpa-proxy/search-results?url=${encodeURIComponent(SEARCH)}&limit=5`);
});

test('View N more counts from the size of the whole search, not the rows received', () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ Gene: `G${i}` }));
  expect(moreGenes({ rows, totalCount: 8813 }, 5)).toBe(8808);
  expect(moreGenes({ rows }, 5)).toBe(0);
  expect(moreGenes({ rows: rows.slice(0, 3), totalCount: 3 }, 3)).toBe(0);
});

test('a failed request keeps the server\'s code', async () => {
  const tooLarge = await previewError({ status: 502, json: async () => ({ error: 'hpa_search_too_large' }) });
  expect(tooLarge.code).toBe('hpa_search_too_large');
  expect(tooLarge.message).toBe('HTTP 502');
  const noJson = await previewError({ status: 500, json: async () => { throw new SyntaxError('Unexpected token'); } });
  expect(noJson.code).toBeNull();
});

test('a search too big to preview says so and links to it on HPA; anything else stays as it was', () => {
  const { rerender } = render(<SearchPreviewError code="hpa_search_too_large" searchUrl={SEARCH} />);
  expect(screen.getByText(/too many genes to preview here/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Open it on the Protein Atlas' })).toHaveAttribute('href', SEARCH);
  rerender(<SearchPreviewError code="hpa_upstream_failed" searchUrl={SEARCH} />);
  expect(screen.getByText('Failed to load results')).toBeInTheDocument();
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
});
