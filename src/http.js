/**
 * Small HTTP header helpers.
 *
 * Kept out of server.js so they can be unit-tested: importing server.js starts
 * a listener.
 */

/**
 * Build a content-disposition value that survives non-ASCII filenames.
 *
 * Node rejects header values outside Latin-1, so interpolating a name like
 * "café.txt" raw throws and the download 500s. RFC 5987 covers it: an ASCII
 * fallback for old clients plus a percent-encoded `filename*` that modern ones
 * prefer. encodeURIComponent leaves ' ( ) * alone and those are not valid
 * attr-chars, so they get encoded too.
 */
export function contentDisposition(name) {
  const ascii = String(name).replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(String(name)).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
