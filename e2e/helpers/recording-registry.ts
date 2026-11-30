import { createServer, type Server } from "node:http";

export interface RecordingRegistry {
  readonly server: Server;
  readonly url: string;
  readonly paths: string[];
  close(): Promise<void>;
}

// why: a daemon's version check runs `npm view simlock@latest` at start, and the npm child inherits the daemon's environment, so `npm_config_registry` sends what it asks to this server instead of the real registry (#1885).
export async function recordingRegistry(): Promise<RecordingRegistry> {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    response.writeHead(404, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no registry port");
  return {
    server,
    url: `http://127.0.0.1:${String(address.port)}/`,
    paths,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
