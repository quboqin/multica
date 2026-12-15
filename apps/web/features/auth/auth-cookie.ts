const COOKIE_NAME = "multica_logged_in";

function invalidateDocumentTabs() {
  if (typeof BroadcastChannel !== "function") return;
  const channel = new BroadcastChannel("multica-document-invalidation");
  channel.postMessage("invalidate");
  channel.close();
}

export function setLoggedInCookie() {
  invalidateDocumentTabs();
  restoreLoggedInCookie();
}

// A new tab's successful /me read only renews the middleware hint.
// It has not replaced any credentials in existing document tabs.
export function restoreLoggedInCookie() {
  document.cookie = `${COOKIE_NAME}=1; path=/; max-age=31536000; samesite=lax`;
}

export function clearLoggedInCookie() {
  invalidateDocumentTabs();
  document.cookie = `${COOKIE_NAME}=; path=/; max-age=0`;
}
