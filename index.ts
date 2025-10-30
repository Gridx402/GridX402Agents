import "dotenv/config";
import express from "express";
import { z } from "zod";
import { PrivyClient, type AuthorizationContext } from "@privy-io/node";
import cors from "cors";
const app = express();
app.use(cors({ origin: "*" }));
app.use(express.json({ limit: "1mb" }));

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env ${name}`);
  return v;
}

const privy = new PrivyClient({
  appId: env("PRIVY_APP_ID"),
  appSecret: env("PRIVY_APP_SECRET"),
});

// health
app.get("/health", (_req, res) => res.json({ ok: true }));

// List delegated wallets for a user DID
app.get("/users/:did/delegated", async (req, res) => {
  try {
    const did = req.params.did;
    const r = await fetch(
      `https://auth.privy.io/api/v1/users/${encodeURIComponent(did)}`,
      {
        headers: {
          "privy-app-id": env("PRIVY_APP_ID"),
          Authorization: `Basic ${Buffer.from(
            `${env("PRIVY_APP_ID")}:${env("PRIVY_APP_SECRET")}`
          ).toString("base64")}`,
        },
      }
    );
    if (!r.ok) throw new Error(`Privy users API ${r.status}`);
    const user = await r.json();
    const delegated = (user.linked_accounts || []).filter(
      (a: any) =>
        a?.type === "wallet" &&
        a?.chain_type === "solana" &&
        a?.delegated === true
    );
    res.json({ wallets: delegated });
  } catch (e: any) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

// Sign+Send Solana tx using Privy Node SDK (authorization_context with session signer key)
app.post("/tx/sign-and-send", async (req, res) => {
  console.log("REQ", req.body);
  try {
    const schema = z.object({
      walletId: z.string().optional(),
      userDid: z.string().optional(),
      transactionBase64: z.string(),
      caip2: z.string(),
      sponsor: z.boolean().optional(),
    });
    const {
      walletId: walletIdInput,
      userDid,
      transactionBase64,
      caip2,
      sponsor = false,
    } = schema.parse(req.body);

    // Normalize CAIP-2 for Solana networks. Accept aliases like "solana:devnet".
    const normalizeSolanaCaip2 = (input: string): string => {
      const v = input.toLowerCase();
      if (v === "solana:devnet" || v === "solana-devnet" || v === "devnet") {
        return "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"; // devnet genesis hash
      }
      if (v === "solana:testnet" || v === "solana-testnet" || v === "testnet") {
        return "solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY1"; // testnet genesis hash
      }
      if (
        v === "solana:mainnet" ||
        v === "solana" ||
        v === "solana-mainnet" ||
        v === "mainnet" ||
        v === "mainnet-beta"
      ) {
        return "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"; // mainnet-beta genesis hash
      }
      return input;
    };
    const caip2Normalized = normalizeSolanaCaip2(caip2);
    console.log("CAIP2 NORMALIZED", caip2Normalized);
    const authorization_context: AuthorizationContext = {
      authorization_private_keys: [env("PRIVY_AUTHORIZATION_PRIVATE_KEY")],
    };
    console.log("AUTHORIZATION CONTEXT", authorization_context);

    // Resolve a valid wallet id. If a DID was provided (or walletId looks like a DID),
    // fetch delegated wallets and pick the first Solana one.
    let resolvedWalletId = walletIdInput || undefined;
    const looksLikeDid = (s?: string) => (s ?? "").startsWith("did:privy:");
    if (!resolvedWalletId || looksLikeDid(resolvedWalletId)) {
      const did = looksLikeDid(resolvedWalletId) ? resolvedWalletId! : userDid;
      if (!did) {
        throw new Error("walletId or userDid is required");
      }
      const r = await fetch(
        `https://auth.privy.io/api/v1/users/${encodeURIComponent(did)}`,
        {
          headers: {
            "privy-app-id": env("PRIVY_APP_ID"),
            Authorization: `Basic ${Buffer.from(
              `${env("PRIVY_APP_ID")}:${env("PRIVY_APP_SECRET")}`
            ).toString("base64")}`,
          },
        }
      );
      if (!r.ok) throw new Error(`Privy users API ${r.status}`);
      const user = await r.json();
      const delegated = (user.linked_accounts || []).filter(
        (a: any) =>
          a?.type === "wallet" &&
          a?.chain_type === "solana" &&
          a?.delegated === true
      );
      if (!delegated.length)
        throw new Error("No delegated Solana wallets for user");
      resolvedWalletId =
        delegated[0]?.id || delegated[0]?.wallet_id || delegated[0]?.address;
      if (!resolvedWalletId)
        throw new Error("Could not resolve wallet id from delegated accounts");
    }
    console.log("RESOLVED WALLET ID:", resolvedWalletId);
    const { transaction_id, hash } = await privy
      .wallets()
      .solana()
      .signAndSendTransaction(resolvedWalletId, {
        transaction: transactionBase64,
        caip2: caip2Normalized,
        sponsor,
        authorization_context,
      });
    console.log("HASH", hash);
    console.log("TRANSACTION ID", transaction_id);
    res.json({ hash, transaction_id });
  } catch (e: any) {
    console.error("SEND ERROR", e);
    res.status(500).json({ error: String(e?.message || e) });
  }
});

// Sign Solana transaction using Privy Node SDK (do not send)
app.post("/tx/sign", async (req, res) => {
  try {
    const schema = z.object({
      walletId: z.string().optional(),
      userDid: z.string().optional(),
      transactionBase64: z.string(),
      caip2: z.string(),
      sponsor: z.boolean().optional(),
    });
    const {
      walletId: walletIdInput,
      userDid,
      transactionBase64,
      caip2,
      sponsor = false,
    } = schema.parse(req.body);

    // Normalize CAIP-2 for Solana networks.
    const normalizeSolanaCaip2 = (input: string): string => {
      const v = input.toLowerCase();
      if (v === "solana:devnet" || v === "solana-devnet" || v === "devnet") {
        return "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"; // devnet genesis hash
      }
      if (v === "solana:testnet" || v === "solana-testnet" || v === "testnet") {
        return "solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY1"; // testnet genesis hash
      }
      if (
        v === "solana:mainnet" ||
        v === "solana-mainnet" ||
        v === "mainnet" ||
        v === "mainnet-beta"
      ) {
        return "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"; // mainnet-beta genesis hash
      }
      return input;
    };
    const caip2Normalized = normalizeSolanaCaip2(caip2);

    const authorization_context: AuthorizationContext = {
      authorization_private_keys: [env("PRIVY_AUTHORIZATION_PRIVATE_KEY")],
    };

    // Resolve a valid wallet id, allowing DID lookup for delegated Solana wallets.
    let resolvedWalletId = walletIdInput || undefined;
    const looksLikeDid = (s?: string) => (s ?? "").startsWith("did:privy:");
    if (!resolvedWalletId || looksLikeDid(resolvedWalletId)) {
      const did = looksLikeDid(resolvedWalletId) ? resolvedWalletId! : userDid;
      if (!did) {
        throw new Error("walletId or userDid is required");
      }
      const r = await fetch(
        `https://auth.privy.io/api/v1/users/${encodeURIComponent(did)}`,
        {
          headers: {
            "privy-app-id": env("PRIVY_APP_ID"),
            Authorization: `Basic ${Buffer.from(
              `${env("PRIVY_APP_ID")}:${env("PRIVY_APP_SECRET")}`
            ).toString("base64")}`,
          },
        }
      );
      if (!r.ok) throw new Error(`Privy users API ${r.status}`);
      const user = await r.json();
      const delegated = (user.linked_accounts || []).filter(
        (a: any) =>
          a?.type === "wallet" &&
          a?.chain_type === "solana" &&
          a?.delegated === true
      );
      if (!delegated.length)
        throw new Error("No delegated Solana wallets for user");
      resolvedWalletId =
        delegated[0]?.id || delegated[0]?.wallet_id || delegated[0]?.address;
      if (!resolvedWalletId)
        throw new Error("Could not resolve wallet id from delegated accounts");
    }

    // Sign only (do not send)
    const { signed_transaction } = await privy
      .wallets()
      .solana()
      .signTransaction(resolvedWalletId, {
        transaction: transactionBase64,
        authorization_context,
      });
    console.log("SIGNED TRANSACTION", signed_transaction);

    res.json({ signed_transaction });
  } catch (e: any) {
    console.error("SIGN ERROR", e);
    res.status(500).json({ error: String(e?.message || e) });
  }
});

const port = Number(process.env.PORT || 8787);
app.listen(port, () => {
  console.log(`Backend listening on http://localhost:${port}`);
});
