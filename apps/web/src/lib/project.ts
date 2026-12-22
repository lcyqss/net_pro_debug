let activeProjectId = '';

export function setActiveProjectId(id: string): void {
  activeProjectId = id;
}

export function getActiveProjectId(): string {
  return activeProjectId;
}

/** 带当前项目上下文的 fetch，供各页面对当前项目的工作区/场景/探测/历史接口使用。 */
export function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers ?? {});
  if (activeProjectId) headers.set('X-NetDebug-Project', activeProjectId);
  return fetch(input, { ...init, headers });
}
