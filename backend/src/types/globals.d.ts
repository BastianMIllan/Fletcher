// Minimal ambient typing for Node's global fetch (Node 18+ provides it at
// runtime). Avoids pulling the whole DOM lib into a backend service; types only
// the slice of the Response we actually use.

export {};

declare global {
  function fetch(
    input: string | URL,
    init?: { method?: string; headers?: Record<string, string>; body?: string | FormData; cache?: string },
  ): Promise<{
    ok: boolean;
    status: number;
    text(): Promise<string>;
    json(): Promise<unknown>;
    arrayBuffer(): Promise<ArrayBuffer>;
    headers: { get(name: string): string | null };
  }>;
}
