// Which URLs the desktop shell treats as the GCS itself. Only the exact local
// origin the shell started (http://127.0.0.1:<port> or localhost:<port>) may
// load in an app window or call the preload's electronAPI; any other http(s)
// URL goes to the system browser, and other schemes are refused.

function parse(url) {
  try {
    return new URL(String(url));
  } catch {
    return null;
  }
}

function isAppUrl(url, port) {
  const u = parse(url);
  if (!u || u.protocol !== 'http:') return false;
  if (!['127.0.0.1', 'localhost'].includes(u.hostname)) return false;
  return Number(u.port) === Number(port);
}

/** 'app' (load in the shell), 'external' (system browser) or 'deny'. */
function classifyUrl(url, port) {
  if (isAppUrl(url, port)) return 'app';
  const u = parse(url);
  if (u && (u.protocol === 'https:' || u.protocol === 'http:')) return 'external';
  return 'deny';
}

module.exports = { isAppUrl, classifyUrl };
