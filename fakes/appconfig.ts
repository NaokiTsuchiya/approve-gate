export class FakeAppConfig {
  readonly requests: string[] = [];
  readonly contexts: (string | null)[] = [];
  local = false;
  private readonly configurations = new Map<string, { status: number; body: unknown }>();

  set(application: string, environment: string, profile: string, body: unknown, status = 200): void {
    this.configurations.set(`/applications/${application}/environments/${environment}/configurations/${profile}`, {
      status,
      body,
    });
  }

  handle(request: Request): Response {
    const { pathname } = new URL(request.url);
    this.requests.push(pathname);
    this.contexts.push(request.headers.get("context"));
    const found = this.configurations.get(pathname);
    if (request.method !== "GET" || !found) return Response.json({ Message: "not found" }, { status: 404 });
    return typeof found.body === "string"
      ? new Response(found.body, { status: found.status })
      : Response.json(found.body, { status: found.status });
  }
}
