'use strict';

// Narrow proxy for allowlisted Human Protein Atlas endpoints.

const express = require('express');
const https = require('https');
const { log } = require('../../logging/logger');

const HPA_HOST = 'www.proteinatlas.org';
const JSON_LIMIT_BYTES = 64 * 1024 * 1024;
const HTML_LIMIT_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20000;

function requireHpaUrl(value, { searchOnly = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError('Invalid HPA URL.');
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== HPA_HOST ||
    url.port ||
    url.username ||
    url.password ||
    (searchOnly && !url.pathname.startsWith('/search/'))
  ) {
    throw new TypeError('URL is not an allowlisted HPA URL.');
  }
  return url;
}

// An HPA request failure with what the log needs to explain it: which check stopped it (code),
// how much had arrived against the limit, HPA's HTTP status and how long it took.
function hpaError(message, code, details) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function readResponse(url, { parseJson, maxBytes, redirects = 0 }) {
  const safeUrl = requireHpaUrl(url);
  const startedMs = Date.now();
  return new Promise((resolve, reject) => {
    const request = https.get(safeUrl, response => {
      if (
        response.statusCode >= 300 &&
        response.statusCode < 400 &&
        response.headers.location &&
        redirects > 0
      ) {
        response.resume();
        const redirectUrl = new URL(response.headers.location, safeUrl);
        try {
          requireHpaUrl(redirectUrl);
        } catch (error) {
          reject(error);
          return;
        }
        readResponse(redirectUrl, { parseJson, maxBytes, redirects: redirects - 1 })
          .then(resolve, reject);
        return;
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        reject(hpaError(`HPA returned HTTP ${response.statusCode}.`, 'HPA_HTTP_STATUS', {
          upstreamStatus: response.statusCode,
          durationMs: Date.now() - startedMs
        }));
        return;
      }

      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          request.destroy(hpaError('HPA response exceeded the configured size limit.', 'HPA_RESPONSE_TOO_LARGE', {
            bytesRead: bytes,
            limitBytes: maxBytes,
            upstreamStatus: response.statusCode,
            durationMs: Date.now() - startedMs
          }));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve(parseJson ? JSON.parse(text) : text);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(hpaError('HPA request timed out.', 'HPA_TIMEOUT', {
      timeoutMs: REQUEST_TIMEOUT_MS,
      durationMs: Date.now() - startedMs
    })));
    request.on('error', reject);
  });
}

/**
 * Fetch HPA search results as JSON
 * HPA supports ?format=json&download=yes on search URLs
 */
function httpGetJson(url) {
  return readResponse(url, { parseJson: true, maxBytes: JSON_LIMIT_BYTES });
}

function httpGetHtml(url, maxRedirects = 3) {
  return readResponse(url, { parseJson: false, maxBytes: HTML_LIMIT_BYTES, redirects: maxRedirects });
}

/**
 * Parse gene page HTML to extract tabrow thumbnails
 * Returns object with section -> { img, link, title }
 */
function parseGeneThumbnails(html, ensgId) {
  const thumbnails = {};
  const sections = ['tissue', 'brain', 'single+cell', 'subcellular', 'cancer', 'blood', 'cell+line', 'structure', 'interaction'];

  // Extract the full gene ID (e.g., ENSG00000121410-A1BG) from the HTML
  const fullIdMatch = html.match(new RegExp(`(${ensgId}-[A-Z0-9]+)`, 'i'));
  const fullId = fullIdMatch ? fullIdMatch[1] : ensgId;

  for (const section of sections) {
    // Match the <a> tag for this section - handle ENSG-GeneName format
    // Escape + in section names (single+cell, cell+line) for regex
    const escapedSection = section.replace(/\+/g, '\\+');
    const linkPattern = new RegExp(`<a[^>]+href="/${fullId}/${escapedSection}"[^>]*>([\\s\\S]*?)</a>`, 'i');
    const linkMatch = html.match(linkPattern);

    if (linkMatch) {
      const block = linkMatch[0]; // Use full match including the <a> tag for title extraction
      const innerBlock = linkMatch[1];

      // Extract all URLs from background-image (there can be two: white.gif and the actual image)
      const bgMatch = innerBlock.match(/background-image:[^;]*/i);
      let imgUrl = null;

      if (bgMatch) {
        // Find all url() in the background-image
        const urlMatches = bgMatch[0].match(/url\(['"]?([^'")\s]+)['"]?\)/gi);
        if (urlMatches) {
          for (const urlMatch of urlMatches) {
            const extracted = urlMatch.match(/url\(['"]?([^'")\s]+)['"]?\)/i);
            if (extracted && extracted[1] && !extracted[1].includes('white.gif')) {
              imgUrl = extracted[1];
              break;
            }
          }
        }
      }

      // Fix relative URLs
      if (imgUrl) {
        if (imgUrl.startsWith('//')) imgUrl = 'https:' + imgUrl;
        else if (imgUrl.startsWith('/')) imgUrl = 'https://www.proteinatlas.org' + imgUrl;
      }

      // Extract title
      const titleMatch = block.match(/title="([^"]+)"/i);

      // Normalize section name
      const sectionKey = section.replace(/\+/g, '_');
      thumbnails[sectionKey] = {
        img: imgUrl,
        link: `https://www.proteinatlas.org/${fullId}/${section}`,
        title: titleMatch ? titleMatch[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/<[^>]+>/g, ' ').trim() : null
      };
    }
  }

  return thumbnails;
}

async function fetchHpaSearchResults(searchUrl) {
  // HPA's ?format=json&download=yes returns ALL results at once (not paginated)
  const url = requireHpaUrl(searchUrl, { searchOnly: true });
  url.searchParams.set('format', 'json');
  url.searchParams.set('download', 'yes');

  const data = await httpGetJson(url);
  const rows = Array.isArray(data) ? data : (data?.rows || []);
  return rows;
}

// The HPA search expression of a search URL, for the log: it says which search failed (gene and
// tissue terms, never personal data), cut to a readable length.
function hpaSearchPath(value) {
  try {
    const url = new URL(String(value || ''));
    return decodeURIComponent(url.pathname).slice(0, 300);
  } catch {
    return null;
  }
}

/**
 * Create Express router for HPA proxy endpoints
 */
function createRouter() {
  const router = express.Router();

  router.get('/search-results', async (req, res) => {
    try {
      const { url } = req.query;

      if (!url) {
        return res.status(400).json({ error: 'url parameter required' });
      }

      // HPA JSON download returns complete result set in one request
      const rows = await fetchHpaSearchResults(url);

      res.json({
        rows,
        totalCount: rows.length
      });
    } catch (err) {
      if (err instanceof TypeError) return res.status(400).json({ error: 'invalid_hpa_url' });
      (req.log || log).error('HPA_PROXY_SEARCH_FAILED', err?.message || 'HPA search request failed', {
        search: hpaSearchPath(req.query?.url),
        error: err
      });
      return res.status(502).json({ error: 'hpa_upstream_failed' });
    }
  });

  // Fetch thumbnails for a single gene
  router.get('/gene-thumbnails', async (req, res) => {
    try {
      const { ensg } = req.query;
      if (!/^ENSG\d{11}$/i.test(String(ensg || ''))) {
        return res.status(400).json({ error: 'ensg parameter required' });
      }

      const normalizedEnsg = String(ensg).toUpperCase();
      const url = `https://${HPA_HOST}/${normalizedEnsg}`;

      const html = await httpGetHtml(url);
      const thumbnails = parseGeneThumbnails(html, normalizedEnsg);

      res.json({ ensg: normalizedEnsg, thumbnails });
    } catch (err) {
      (req.log || log).error('HPA_PROXY_THUMBNAILS_FAILED', err?.message || 'HPA gene thumbnails request failed', { error: err });
      res.status(502).json({ error: 'hpa_upstream_failed' });
    }
  });

  // Batch fetch thumbnails for multiple genes (up to 10)
  router.get('/gene-thumbnails-batch', async (req, res) => {
    try {
      const { genes } = req.query;
      if (!genes) {
        return res.status(400).json({ error: 'genes parameter required' });
      }

      const geneList = [...new Set(genes.split(',').map(gene => gene.trim().toUpperCase()))].slice(0, 10);
      if (geneList.some(gene => !/^ENSG\d{11}$/.test(gene))) {
        return res.status(400).json({ error: 'invalid_ensg' });
      }
      const results = {};

      await Promise.all(geneList.map(async (ensg) => {
        try {
          const url = `https://${HPA_HOST}/${ensg}`;
          const html = await httpGetHtml(url);
          results[ensg] = parseGeneThumbnails(html, ensg);
        } catch (err) {
          (req.log || log).warn('HPA_PROXY_GENE_PAGE_FAILED', err?.message || 'HPA gene page request failed', { ensg, error: err });
          results[ensg] = null;
        }
      }));

      res.json(results);
    } catch (err) {
      (req.log || log).error('HPA_PROXY_BATCH_THUMBNAILS_FAILED', err?.message || 'HPA batch thumbnails request failed', { error: err });
      res.status(502).json({ error: 'hpa_upstream_failed' });
    }
  });

  return router;
}

module.exports = { createRouter, fetchHpaSearchResults };
