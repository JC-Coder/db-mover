const CREDENTIAL_KEYS = /^(db_mover_draft_|migration_|browser_credentials_)/;

let hasLoaded = false;

/** Scripts from other sites can read this tab's storage, so they stay out while it holds credentials. */
export const canLoadThirdPartyScripts = (): boolean => {
  try {
    return !Object.keys(sessionStorage).some((key) => CREDENTIAL_KEYS.test(key));
  } catch {
    return true;
  }
};

/** Adds the script and returns true, or returns false when this tab holds credentials. */
export const loadThirdPartyScript = (script: HTMLScriptElement, parent: HTMLElement): boolean => {
  if (!canLoadThirdPartyScripts()) return false;
  hasLoaded = true;
  parent.appendChild(script);
  return true;
};

export const hasLoadedThirdPartyScripts = (): boolean => hasLoaded;
