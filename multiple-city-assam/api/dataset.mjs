import { put, get, list } from '@vercel/blob';
import { gunzipSync } from 'node:zlib';

const AUTH_EXPECTED_HASH = '1ed3abf8ced1fbf8f569fc513c827c4fbc9b924e9b435d588e20e1d4cbee2b90';
const META_PATH = 'assam-dataset/meta.json';
const DATA_PATH = 'assam-dataset/latest.json';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-mca-auth',
  'Cache-Control': 'no-store, no-cache, must-revalidate'
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS
    }
  });
}

function isBlobConfigured() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.VERCEL_BLOB_API_URL || process.env.BLOB_STORE_ID);
}

async function readBlobJson(pathname) {
  const accessMode = process.env.BLOB_ACCESS === 'public' ? 'public' : 'private';
  try {
    const res = await get(pathname, { access: accessMode, useCache: false });
    if (res && res.statusCode === 200 && res.stream) {
      const text = await new Response(res.stream).text();
      return JSON.parse(text);
    }
  } catch (err) {
    const fallbackAccess = accessMode === 'private' ? 'public' : 'private';
    try {
      const res2 = await get(pathname, { access: fallbackAccess, useCache: false });
      if (res2 && res2.statusCode === 200 && res2.stream) {
        const text = await new Response(res2.stream).text();
        return JSON.parse(text);
      }
    } catch (err2) {
      const msg = String((err2 && err2.message) || '');
      if (!/not found|does not exist/i.test(msg)) {
        console.error('readBlobJson fallback error:', pathname, err2);
      }
    }
  }

  try {
    const { blobs } = await list({ prefix: pathname, limit: 1 });
    if (blobs && blobs.length > 0 && blobs[0].url) {
      const r = await fetch(`${blobs[0].url}?t=${Date.now()}`, { cache: 'no-store' });
      if (r.ok) return await r.json();
    }
  } catch (e) {}
  return null;
}

async function writeBlobJson(pathname, obj) {
  const body = JSON.stringify(obj);
  const preferredAccess = process.env.BLOB_ACCESS === 'public' ? 'public' : 'private';
  try {
    return await put(pathname, body, {
      access: preferredAccess,
      allowOverwrite: true,
      addRandomSuffix: false,
      contentType: 'application/json; charset=utf-8',
      cacheControlMaxAge: 0
    });
  } catch (err) {
    const msg = String((err && err.message) || '');
    if (/public|private|access/i.test(msg)) {
      const altAccess = preferredAccess === 'private' ? 'public' : 'private';
      return await put(pathname, body, {
        access: altAccess,
        allowOverwrite: true,
        addRandomSuffix: false,
        contentType: 'application/json; charset=utf-8',
        cacheControlMaxAge: 0
      });
    }
    throw err;
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(request) {
  try {
    if (!isBlobConfigured()) {
      return jsonResponse({ configured: false, hasCloudData: false });
    }

    const url = new URL(request.url);
    const metaOnly = url.searchParams.get('meta') === '1';

    if (metaOnly) {
      const meta = await readBlobJson(META_PATH);
      if (!meta || !meta.version) {
        return jsonResponse({ configured: true, hasCloudData: false });
      }
      return jsonResponse({
        configured: true,
        hasCloudData: true,
        version: meta.version,
        fileName: meta.fileName,
        savedAt: meta.savedAt,
        count: meta.count,
        updatedAt: meta.updatedAt
      });
    }

    const data = await readBlobJson(DATA_PATH);
    if (!data || (!data.csvText && !Array.isArray(data.records))) {
      return jsonResponse({ configured: true, hasCloudData: false });
    }

    return jsonResponse({
      configured: true,
      hasCloudData: true,
      version: data.version,
      fileName: data.fileName,
      savedAt: data.savedAt,
      count: data.count,
      updatedAt: data.updatedAt,
      csvText: data.csvText || ''
    });
  } catch (err) {
    console.error('GET /api/dataset failed:', err);
    return jsonResponse({ error: 'Failed to read shared dataset' }, 500);
  }
}

export async function POST(request) {
  try {
    const authHeader = request.headers.get('x-mca-auth') || '';
    if (authHeader !== AUTH_EXPECTED_HASH) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    if (!isBlobConfigured()) {
      return jsonResponse({
        configured: false,
        error: 'Cloud Blob storage is not connected on this deployment yet.'
      }, 503);
    }

    const url = new URL(request.url);
    const contentType = (request.headers.get('content-type') || '').toLowerCase();

    let fileName = 'Uploaded Survey CSV';
    let savedAt = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    let count = 0;
    let csvText = '';

    if (contentType.includes('application/gzip')) {
      const buf = Buffer.from(await request.arrayBuffer());
      csvText = gunzipSync(buf).toString('utf8');
      fileName = url.searchParams.get('fileName') || fileName;
      savedAt = url.searchParams.get('savedAt') || savedAt;
      count = Number(url.searchParams.get('count') || '0') || 0;
    } else {
      const body = await request.json();
      fileName = String((body && body.fileName) || fileName);
      savedAt = String((body && body.savedAt) || savedAt);
      count = Number((body && body.count) || 0) || 0;
      csvText = String((body && body.csvText) || '');
    }

    if (!csvText || csvText.trim().length < 20) {
      return jsonResponse({ error: 'Empty or invalid CSV payload' }, 400);
    }

    const version = `v_${Date.now()}`;
    const updatedAt = new Date().toISOString();

    await Promise.all([
      writeBlobJson(DATA_PATH, { version, fileName, savedAt, count, updatedAt, csvText }),
      writeBlobJson(META_PATH, { version, fileName, savedAt, count, updatedAt })
    ]);

    return jsonResponse({
      ok: true,
      configured: true,
      version,
      fileName,
      savedAt,
      count,
      updatedAt
    });
  } catch (err) {
    console.error('POST /api/dataset failed:', err);
    return jsonResponse({ error: err && err.message ? err.message : 'Failed to store shared dataset' }, 500);
  }
}
