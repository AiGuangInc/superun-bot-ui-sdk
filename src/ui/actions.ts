import { isSignedFileEndpointUnsupported, type BotConnectorCardAction, type BotFileDownloadUrl } from '../core/index.js';

export async function downloadChatFile(
  file: Promise<Blob> | (() => Promise<Blob> | undefined) | undefined,
  filename: string,
  getDownloadUrl?: () => Promise<BotFileDownloadUrl> | undefined,
) {
  if (getDownloadUrl) {
    try {
      const signed = await getDownloadUrl();
      if (signed?.url) {
        const anchor = document.createElement('a');
        anchor.href = signed.url;
        anchor.download = filename;
        anchor.rel = 'noopener noreferrer';
        anchor.click();
        return;
      }
    } catch (error) {
      if (!isSignedFileEndpointUnsupported(error) || !file) throw error;
    }
  }
  const blob = await (typeof file === 'function' ? file() : file);
  if (!blob) throw new Error('Attachment downloads are unavailable');
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function openConnectorAuthorization(getAction: () => Promise<BotConnectorCardAction | { authorizationUrl: string }> | '' | undefined) {
  // Open synchronously to retain the browser gesture and detach before navigating.
  const popup = window.open('about:blank', '_blank');
  if (!popup) throw new Error('The browser blocked the authorization window');
  popup.opener = null;
  try {
    const action = await getAction();
    const url = action && 'authorizationUrl' in action ? action.authorizationUrl : undefined;
    if (!url || new URL(url).protocol !== 'https:') throw new Error('Authorization is unavailable');
    popup.location.replace(url);
  } catch (error) {
    popup.close();
    throw error;
  }
}

/** Open a verified HTTPS page from inside a click handler, detached from this window. */
export function openConnectorPage(url: string | undefined): boolean {
  if (!url) return false;
  try {
    if (new URL(url).protocol !== 'https:') return false;
  } catch {
    return false;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
  return true;
}
