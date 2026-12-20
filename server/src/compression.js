// Perf Batch 1: gzip compression with Node's built-in zlib (no new
// dependency to ship in the installer). Before this, every API list and
// every JS/CSS asset crossed the wire uncompressed — a 304 KB sale list
// and ~664 KB gzip-able startup payload paid full price on shop LANs.
//
// Safety rules (behaviour must not change):
// - Only when the client sends Accept-Encoding: gzip.
// - Only compressible text types (JSON/text/JS/CSS/SVG/XML), >= 1 KB,
//   <= 16 MB buffered; binary (PDF/ZIP/images), SSE, range responses and
//   already-encoded responses pass through untouched.
// - Set-Cookie responses are never compressed.
// - ETag is weakened with a -gzip suffix so caches never mix variants.
const zlib = require('zlib');

const MIN_BYTES = 1024;
const MAX_BYTES = 16 * 1024 * 1024;
const COMPRESSIBLE = /^(application\/json|application\/javascript|text\/|image\/svg\+xml|application\/xml)/i;

// Immutable build assets are re-gzipped on every cold tab otherwise;
// cache the compressed bytes keyed by URL + source length + ETag.
const cache = new Map(); // key -> Buffer
let cacheBytes = 0;
const CACHE_MAX_BYTES = 32 * 1024 * 1024;

function cacheGet(key) {
  const buf = cache.get(key);
  if (buf) { cache.delete(key); cache.set(key, buf); } // LRU touch
  return buf || null;
}
function cacheSet(key, buf) {
  if (buf.length > CACHE_MAX_BYTES) return;
  while (cacheBytes + buf.length > CACHE_MAX_BYTES && cache.size) {
    const [oldKey, oldBuf] = cache.entries().next().value;
    cache.delete(oldKey);
    cacheBytes -= oldBuf.length;
  }
  cache.set(key, buf);
  cacheBytes += buf.length;
}

function compression(req, res, next) {
  const accept = String(req.headers['accept-encoding'] || '');
  if (req.method === 'HEAD' || !/\bgzip\b/i.test(accept) || req.headers.range) {
    return next();
  }
  const chunks = [];
  let buffered = 0;
  let passthrough = false;
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);

  function decide() {
    if (passthrough) return false;
    const type = String(res.getHeader('Content-Type') || '');
    if (!COMPRESSIBLE.test(type)) return false;
    if (/text\/event-stream/i.test(type)) return false;
    if (res.getHeader('Content-Encoding')) return false;
    if (res.getHeader('Content-Range')) return false;
    if (res.getHeader('Set-Cookie')) return false;
    if (res.statusCode === 204 || res.statusCode === 304) return false;
    return buffered >= MIN_BYTES && buffered <= MAX_BYTES;
  }

  res.write = function write(chunk, encoding, callback) {
    if (passthrough) return origWrite(chunk, encoding, callback);
    if (chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined);
      chunks.push(buf);
      buffered += buf.length;
      if (buffered > MAX_BYTES) {
        // Too big to buffer: flush what we held and stream the rest.
        passthrough = true;
        for (const c of chunks) origWrite(c);
        chunks.length = 0;
      }
    }
    if (typeof encoding === 'function') encoding();
    else if (typeof callback === 'function') callback();
    return true;
  };

  res.end = function end(chunk, encoding, callback) {
    if (typeof chunk === 'function') { callback = chunk; chunk = null; }
    if (typeof encoding === 'function') { callback = encoding; encoding = undefined; }
    if (!passthrough && chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined);
      chunks.push(buf);
      buffered += buf.length;
    }
    if (passthrough || !decide()) {
      res.write = origWrite;
      res.end = origEnd;
      for (const c of chunks) origWrite(c);
      return origEnd(callback);
    }
    const body = Buffer.concat(chunks, buffered);
    const cacheable = req.method === 'GET' && req.path.startsWith('/build/');
    const cacheKey = cacheable
      ? `${req.originalUrl}|${body.length}|${res.getHeader('ETag') || ''}`
      : null;
    const finish = (gz) => {
      res.removeHeader('Content-Length');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', gz.length);
      const vary = String(res.getHeader('Vary') || '');
      if (!/accept-encoding/i.test(vary)) {
        res.setHeader('Vary', vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding');
      }
      const etag = res.getHeader('ETag');
      if (etag) res.setHeader('ETag', String(etag).replace(/"$/, '-gzip"'));
      res.write = origWrite;
      res.end = origEnd;
      return origEnd(gz, callback);
    };
    if (cacheKey) {
      const hit = cacheGet(cacheKey);
      if (hit) return finish(hit);
    }
    zlib.gzip(body, { level: 4 }, (err, gz) => {
      if (err || gz.length >= body.length) {
        res.write = origWrite;
        res.end = origEnd;
        return origEnd(body, callback);
      }
      if (cacheKey) cacheSet(cacheKey, gz);
      return finish(gz);
    });
    return res;
  };

  next();
}

module.exports = { compression };
