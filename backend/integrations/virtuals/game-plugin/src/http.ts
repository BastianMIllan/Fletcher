// Minimal fetch layer: JSON in/out, timeouts, consistent errors. Node >= 18 (global fetch).

export class FletcherHttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: string,
  ) {
    super(`HTTP ${status} from ${url}${body ? `: ${body.slice(0, 300)}` : ""}`);
    this.name = "FletcherHttpError";
  }
}

export class FletcherHttp {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number = 15_000,
  ) {}

  get base(): string {
    return this.baseUrl;
  }

  async get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  private async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const url = this.baseUrl.replace(/\/+$/, "") + path;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        signal: ctrl.signal,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      if (!res.ok) throw new FletcherHttpError(res.status, url, text);
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new FletcherHttpError(res.status, url, `non-JSON response: ${text.slice(0, 120)}`);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
