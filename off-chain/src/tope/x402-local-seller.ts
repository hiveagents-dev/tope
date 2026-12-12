import type { FacilitatorCardanoSigner } from "@x402/cardano";
import { ExactCardanoScheme as CardanoFacilitator } from "@x402/cardano/exact/facilitator";
import { ExactCardanoScheme as CardanoServer } from "@x402/cardano/exact/server";
import { x402Facilitator } from "@x402/core/facilitator";
import {
  type FacilitatorClient,
  type HTTPAdapter,
  type HTTPResponseInstructions,
  type RoutesConfig,
  x402HTTPResourceServer,
  x402ResourceServer,
} from "@x402/core/server";
import type { Network, SupportedResponse } from "@x402/core/types";

// An x402 seller that lives in a `fetch` function: the official resource server
// (`x402HTTPResourceServer`, what @x402/express wraps), the Cardano server and
// facilitator schemes, and a request handler, with no HTTP server around them.
// The dashboard uses it to give the agent something real to buy on preprod
// from a static page: the payment is verified and broadcast by the official
// facilitator code, through the page's own chain provider.

/** Header on a 402 carrying the facilitator's refusal message. */
export const REFUSAL_HEADER = "x-tope-facilitator-refusal";

export type SellerHandler = (url: URL) => unknown | Promise<unknown>;

export type LocalSellerOptions = {
  payTo: string;
  priceLovelace: bigint;
  signer: FacilitatorCardanoSigner;
  network?: Network;
  confirmations?: number;
  /** Route pattern, e.g. `GET /quote/:symbol`. */
  route?: string;
  handler?: SellerHandler;
};

function localFacilitator(network: Network, signer: FacilitatorCardanoSigner): FacilitatorClient {
  const facilitator = new x402Facilitator().register(network, new CardanoFacilitator(signer));
  return {
    verify: facilitator.verify.bind(facilitator),
    settle: facilitator.settle.bind(facilitator),
    getSupported: async () => facilitator.getSupported() as unknown as SupportedResponse,
  };
}

function toResponse(instructions: HTTPResponseInstructions, extraHeaders: Record<string, string> = {}): Response {
  const headers = new Headers({ ...instructions.headers, ...extraHeaders });
  const body =
    instructions.body === undefined
      ? null
      : typeof instructions.body === "string"
        ? instructions.body
        : JSON.stringify(instructions.body);
  if (body !== null && !headers.has("content-type")) headers.set("content-type", "application/json");
  return new Response(body, { status: instructions.status, headers });
}

/** A `fetch` that answers like an x402-protected API on `origin`. */
export function localSellerFetch(origin: string, options: LocalSellerOptions): typeof fetch {
  const network = options.network ?? ("cardano:preprod" as Network);
  const route = options.route ?? "GET /quote/:symbol";
  const routes: RoutesConfig = {
    [route]: {
      accepts: {
        scheme: "exact",
        network,
        payTo: options.payTo,
        price: { amount: options.priceLovelace.toString(), asset: "lovelace" },
        maxTimeoutSeconds: 120,
        extra: { confirmationPolicy: { l1Confirmations: options.confirmations ?? 0 } },
      },
      description: "A demo market quote, paid per request",
      mimeType: "application/json",
    },
  };
  // Keep the facilitator's last refusal, so the 402 can say why (the x402
  // response carries only the reason code).
  const facilitator = localFacilitator(network, options.signer);
  const refusal: { last?: string } = {};
  const reporting: FacilitatorClient = {
    ...facilitator,
    verify: async (payload, requirements) => {
      const v = await facilitator.verify(payload, requirements);
      if (!v.isValid) refusal.last = [v.invalidReason, v.invalidMessage].filter(Boolean).join(": ");
      return v;
    },
  };
  const resourceServer = new x402ResourceServer(reporting).register(
    network,
    new CardanoServer(),
  );
  const http = new x402HTTPResourceServer(resourceServer, routes);
  let ready: Promise<void> | undefined;
  const handler: SellerHandler =
    options.handler ??
    ((url) => ({
      symbol: decodeURIComponent(url.pathname.split("/").pop() ?? "").toUpperCase(),
      note: "demo data from Tope's example seller",
      price: 0.42,
      at: new Date().toISOString(),
    }));

  return (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== new URL(origin).origin) return fetch(request);

    const header = (name: string) => request.headers.get(name) ?? undefined;
    const adapter: HTTPAdapter = {
      getHeader: header,
      getMethod: () => request.method,
      getPath: () => url.pathname,
      getUrl: () => url.toString(),
      getAcceptHeader: () => header("accept") ?? "application/json",
      getUserAgent: () => header("user-agent") ?? "tope-agent",
      getQueryParams: () => Object.fromEntries(url.searchParams),
      getQueryParam: (name) => url.searchParams.get(name) ?? undefined,
    };
    const context = {
      adapter,
      path: url.pathname,
      decodedPath: decodeURIComponent(url.pathname),
      method: request.method,
      paymentHeader: header("payment-signature") ?? header("x-payment"),
    };
    if (!http.requiresPayment(context)) return new Response("Not found", { status: 404 });
    ready ??= http.initialize();
    await ready;

    refusal.last = undefined;
    const result = await http.processHTTPRequest(context);
    if (result.type === "payment-error") {
      const why = refusal.last as string | undefined;
      const detail: Record<string, string> = why
        ? { [REFUSAL_HEADER]: why.replace(/[^\x20-\x7e]/g, "?").slice(0, 500) }
        : {};
      return toResponse(result.response, detail);
    }
    if (result.type === "no-payment-required") return Response.json(await handler(url));

    // Paid and verified: run the handler, then settle before answering.
    const body = JSON.stringify(await handler(url));
    const settled = await http.processSettlement(
      result.paymentPayload,
      result.paymentRequirements,
      result.declaredExtensions,
      {
        request: context,
        responseBody: new TextEncoder().encode(body) as never,
        responseHeaders: { "content-type": "application/json" },
      },
      undefined,
      result.beforeHandlerSettlement,
    );
    if (!settled.success) return toResponse(settled.response, settled.headers);
    return new Response(body, { status: 200, headers: { "content-type": "application/json", ...settled.headers } });
  }) as typeof fetch;
}
