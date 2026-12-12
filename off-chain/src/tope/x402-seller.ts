import express from "express";
import type { FacilitatorCardanoSigner } from "@x402/cardano";
import { ExactCardanoScheme as CardanoFacilitator } from "@x402/cardano/exact/facilitator";
import { ExactCardanoScheme as CardanoServer } from "@x402/cardano/exact/server";
import { x402Facilitator } from "@x402/core/facilitator";
import { type FacilitatorClient, x402ResourceServer } from "@x402/core/server";
import type { Network, SupportedResponse } from "@x402/core/types";
import { paymentMiddleware } from "@x402/express";

// A small x402 seller for the demo and the tests: an API that answers only
// once it has been paid, in ADA, on Cardano. It is the official stack end to
// end: the Express middleware, the resource server, the Cardano server scheme
// and the Cardano facilitator scheme, with the facilitator in-process instead
// of behind HTTP. The only Tope piece is the facilitator signer you pass in
// (wrap it with `acceptZeroWithdrawals` so smart wallets can pay).

/** An in-process facilitator client, so the seller needs no facilitator URL. */
export function localFacilitatorClient(facilitator: x402Facilitator): FacilitatorClient {
  return {
    verify: facilitator.verify.bind(facilitator),
    settle: facilitator.settle.bind(facilitator),
    // The facilitator lists networks as plain strings; they are `ns:ref` ids.
    getSupported: async () => facilitator.getSupported() as unknown as SupportedResponse,
  };
}

export type DemoSellerOptions = {
  /** Where the seller is paid. */
  payTo: string;
  /** Price of one quote, in lovelace. */
  priceLovelace: bigint;
  signer: FacilitatorCardanoSigner;
  network?: Network;
  /** Block confirmations before the seller answers. 0 = included in a block. */
  confirmations?: number;
};

/** `GET /quote/:symbol`: a (made-up) price quote, 402 until paid. */
export function demoSeller(options: DemoSellerOptions) {
  const network = options.network ?? ("cardano:preprod" as Network);
  const facilitator = new x402Facilitator().register(network, new CardanoFacilitator(options.signer));
  const server = new x402ResourceServer(localFacilitatorClient(facilitator)).register(network, new CardanoServer());

  const app = express();
  app.use(
    paymentMiddleware(
      {
        "GET /quote/:symbol": {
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
      },
      server,
    ),
  );
  app.get("/quote/:symbol", (req, res) => {
    res.json({
      symbol: String(req.params.symbol).toUpperCase(),
      note: "demo data from Tope's example seller",
      price: 0.42,
      at: new Date().toISOString(),
    });
  });
  return app;
}
