import React from 'react';

// The preview of an HPA search under an answer: its first genes and a link to the rest on the
// Protein Atlas. The server sends only the rows shown and the size of the whole search
// (GET /hpa-proxy/search-results?url=...&limit=...), so a search of thousands of genes costs the
// page a few rows.

export const SEARCH_PREVIEW_ROWS = 5;

// The request for one search's preview.
export function searchPreviewUrl(endpoint, searchUrl) {
  return `${endpoint}?url=${encodeURIComponent(searchUrl)}&limit=${SEARCH_PREVIEW_ROWS}`;
}

// How many genes of the search are not shown: the server's total, less those shown.
export function moreGenes(data, shown) {
  const total = Number.isFinite(data?.totalCount) ? data.totalCount : (data?.rows?.length || 0);
  return Math.max(0, total - shown);
}

// A failed preview request as an error carrying the server's code (such as hpa_search_too_large).
export async function previewError(response) {
  let code = null;
  try {
    code = (await response.json())?.error || null;
  } catch {
    // A body that is not JSON leaves the code unknown.
  }
  return Object.assign(new Error(`HTTP ${response.status}`), { code });
}

// What the preview says when its rows could not be loaded.
export function SearchPreviewError({ code, searchUrl }) {
  if (code === 'hpa_search_too_large') {
    return (
      <div className="HPAG-search-results-error">
        This search matches too many genes to preview here.{' '}
        <a href={searchUrl} target="_blank" rel="noopener noreferrer">Open it on the Protein Atlas</a>
      </div>
    );
  }
  return <div className="HPAG-search-results-error">Failed to load results</div>;
}
