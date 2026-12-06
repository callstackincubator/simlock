// why: the real WebSocket adapters stay out of the ports barrel so the CLI never loads `ws`; tests that need them import them from here.
export { WebSocketUplinkConnector, WebSocketUplinkListenerFactory } from "./ws-uplink/index.js";
export { FakeWebhookPoster } from "./net/testing.js";
