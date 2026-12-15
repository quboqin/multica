const COOKIE_NAME = "multica_logged_in";

function invalidateDocumentTabs() {
  if (typeof BroadcastChannel !== "function") return;
  const channel = new BroadcastChannel("multica-document-invalidation");
  channel.postMessage("invalidate");
  channel.close();
}

export function setLoggedInCookie() {
  invalidateDocumentTabs();
  document.cookie = `${COOKIE_NAME}=1; path=/; max-age=31536000; samesite=lax`;
}

export function clearLoggedInCookie() {
  invalidateDocumentTabs();
  document.cookie = `${COOKIE_NAME}=; path=/; max-age=0`;
}
