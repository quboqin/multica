export const RELEASES_URL = "https://github.com/quboqin/multica/releases";
export const DESKTOP_DOWNLOAD_URL = `${RELEASES_URL}/latest`;

export function releaseNotesUrl(version: string): string {
  return `${RELEASES_URL}/tag/v${encodeURIComponent(version.replace(/^v/, ""))}`;
}
