import type { WebhookPoster, WebhookRequest } from "./webhook-poster.js";

export class FakeWebhookPoster implements WebhookPoster {
  readonly requests: WebhookRequest[] = [];
  respond: (request: WebhookRequest, index: number) => Promise<{ status: number }> = () =>
    Promise.resolve({ status: 200 });

  post(request: WebhookRequest): Promise<{ status: number }> {
    this.requests.push(request);
    return this.respond(request, this.requests.length - 1);
  }
}
