const apiRoot = import.meta.env?.DEV ? 'http://localhost:8080/api' : '/api';

type InitialSettings = { databaseScope: string } & (
  { value: string; directoryRevision: string } | { error: string }
);

export function createApi(request: typeof fetch) {
  // Share the first live settings response across concurrent page loads.
  // Keep this identity until reload, even if another database takes over the port.
  let initial: Promise<InitialSettings> | undefined;

  function getInitialSettings() {
    return initial ??= request(apiRoot + '/settings', { cache: 'no-store' })
      .then(async response => {
        const data: InitialSettings = await response.json();
        if (typeof data.databaseScope !== 'string' || !data.databaseScope.trim()) {
          throw new Error('Could not identify the database. Check your Finn server version.');
        }
        if (!response.ok && !('error' in data)) throw new Error('Could not load settings.');
        return data;
      })
      .catch(error => {
        initial = undefined;
        throw error;
      });
  }

  async function apiFetch(path: string, options: RequestInit = {}) {
    const { databaseScope } = await getInitialSettings();
    const headers = new Headers(options.headers);
    headers.set('X-Finn-Database', databaseScope);
    return request(apiRoot + path, { ...options, headers });
  }

  return { apiFetch, getInitialSettings };
}

export const { apiFetch, getInitialSettings } = createApi(fetch);
