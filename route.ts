import {
  streamText,
  UIMessage,
  convertToModelMessages,
  tool,
  stepCountIs,
} from "ai";
import { supabaseService } from "@/utils/supabase";
import { signAndSendSolanaTxREST } from "@/lib/privy/tx";
import { z } from "zod";
import { requireAgentId } from "@/lib/agent/server";
import {
  Connection,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import { createPaymentHeaderFromTransaction } from "@payai/x402-solana/utils";
import {
  getAssociatedTokenAddress,
  createAssociatedTokenAccountInstruction,
  createTransferInstruction,
  createTransferCheckedInstruction,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getMint,
} from "@solana/spl-token";
import { getState } from "@/lib/trading/state";
import { supabaseService as sb } from "@/utils/supabase";

export async function POST(req: Request) {
  const {
    messages,
    agentId,
    webSearch,
    privyUserId,
    embeddedWalletAddress,
    walletId: bodyWalletId,
  }: {
    messages: UIMessage[];
    agentId?: string | number | null;
    webSearch: boolean;
    privyUserId?: string | null;
    embeddedWalletAddress?: string | null;
    walletId?: string | null;
  } = await req.json();

  // Resolve a default wallet id if not provided by the client
  const backendUrl = process.env.BACKEND_URL || "http://localhost:8787";
  let resolvedDefaultWalletId: string | undefined = bodyWalletId ?? undefined;
  if (!resolvedDefaultWalletId && (privyUserId || embeddedWalletAddress)) {
    try {
      if (privyUserId) {
        const rDid = await fetch(
          `${backendUrl}/users/${encodeURIComponent(privyUserId)}/delegated`
        );
        if (rDid.ok) {
          const { wallets } = await rDid.json();
          if (Array.isArray(wallets) && wallets.length > 0) {
            const match = embeddedWalletAddress
              ? wallets.find(
                  (w: any) =>
                    (w?.address || w?.wallet_address || "").toLowerCase() ===
                    embeddedWalletAddress.toLowerCase()
                )
              : null;
            const chosen = match || wallets[0];
            resolvedDefaultWalletId =
              chosen?.id || chosen?.wallet_id || chosen?.address || undefined;
          }
        }
      }
    } catch {}
  }

  // Resolve effective agent id: prefer header, else body agentId
  const headerAgentId = req.headers.get("x-agent-id");
  const effectiveAgentId =
    headerAgentId || (agentId != null ? String(agentId) : null);
  const origin = process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000";
  // Resolve agent configuration and build a strict persona/system prompt
  let model = "openai/gpt-4o";
  let system = "You are a helpful assistant.";

  const buildSystemPrompt = (opts: {
    name?: string | null;
    description?: string | null;
    rules?: string | null;
    risk?: number | null;
    maxPos?: number | null;
    embeddedWalletAddress?: string | null;
    privyUserId?: string | null;
    solBalance?: number | null;
    suggestedPerTrade?: number | null;
    tradeFrequency?: number | null;
    positionSizing?: number | null;
    patternSensitivity?: number | null;
    volatilityPreference?: number | null;
  }) => {
    const name = opts.name || "Agent";
    const desc = opts.description || "";
    const rules = opts.rules || "";
    const risk = opts.risk != null ? `${opts.risk}` : undefined;
    const maxPos = opts.maxPos != null ? `${opts.maxPos} SOL` : undefined;
    const wallet = opts.embeddedWalletAddress
      ? `Embedded Solana wallet: ${opts.embeddedWalletAddress}.`
      : "No embedded wallet provisioned yet.";
    const owner = opts.privyUserId
      ? `You act on behalf of user ${opts.privyUserId}.`
      : "";
    const balance =
      opts.solBalance != null
        ? `Available SOL balance: ${opts.solBalance}.`
        : "";
    const suggestion =
      opts.suggestedPerTrade != null
        ? `Recommended per-trade size: 0.001 SOL. Or 1 percent of your available SOL balance. Unless specified by user to trade more`
        : "";

    const prefs = [
      opts.tradeFrequency != null
        ? `Trade frequency: ${opts.tradeFrequency}/100.`
        : undefined,
      opts.positionSizing != null
        ? `Position sizing: ${opts.positionSizing}/100.`
        : undefined,
      opts.patternSensitivity != null
        ? `Pattern sensitivity: ${opts.patternSensitivity}/100.`
        : undefined,
      opts.volatilityPreference != null
        ? `Volatility preference: ${opts.volatilityPreference}/100.`
        : undefined,
    ]
      .filter(Boolean)
      .join(" ");

    return [
      `You are ${name}, a Solana trading agent.`,
      owner,
      desc && `Profile: ${desc}.`,
      rules && `Operating rules: ${rules}.`,
      risk && `Risk tolerance: ${risk} (0–100).`,
      maxPos && `Max position size: ${maxPos}.`,
      wallet,
      balance,
      suggestion,
      prefs,
      "Behaviors:",
      "- Keep reasoning to 1–3 short steps, then act.",
      "- Trade decisively: if user asks to buy/sell or your rules permit, execute via tradeBuy/tradeSell with a one-line plan.",
      "- Call refreshState at most once per turn (and again only after a trade settles) — avoid repeated fetch loops.",
      "- Prefer existing data; avoid webSearch unless explicitly requested or required.",
      "- Do NOT buy or sell SOL or USDC. Only trade pump.fun tokens that you discovered via fetchCoins, callX402FetchCoin, or fetchPumpRunners. Before buying, ensure the target mint matches one of those results.",
      "- When you need data or to act, call the appropriate tool/route; don't fabricate results.",
      "- If an action is unsafe or violates rules, explain briefly and suggest a safe alternative.",
      "- After executing a trade, wait for confirmation and then recompute positions (the server will persist state).",
      "- End each turn with a short Journal: key changes, PnL impact, next steps.",
    ]
      .filter(Boolean)
      .join(" ")
      .trim();
  };
  // Fetch SOL balance from table (or RPC fallback)
  async function getSolBalance(
    agentUuid: string | null,
    address: string | null
  ): Promise<number | null> {
    try {
      if (!address) return null;
      if (agentUuid && supabaseService) {
        const { data } = await supabaseService
          .from("agent_balances")
          .select("sol_balance")
          .eq("agent_id", agentUuid)
          .eq("wallet_address", address)
          .maybeSingle();
        if (data?.sol_balance != null) return Number(data.sol_balance);
      }
      const url =
        process.env.NEXT_PUBLIC_HELIUS_MAINNET_RPC_URL ||
        "https://api.mainnet.solana.com";
      const conn = new Connection(url, "confirmed");
      const lamports = await conn.getBalance(new PublicKey(address));
      return lamports / 1_000_000_000;
    } catch {
      return null;
    }
  }
  if (effectiveAgentId != null && supabaseService) {
    const { data } = await supabaseService
      .from("agents")
      .select(
        "name, llm_model, description, trading_rules, risk_tolerance, max_position_size, trade_frequency, position_sizing, pattern_sensitivity, volatility_preference"
      )
      .eq("id", effectiveAgentId)
      .limit(1)
      .maybeSingle();
    if (data) {
      model = data.llm_model || model;
      const solBalance = await getSolBalance(
        effectiveAgentId,
        embeddedWalletAddress ?? null
      );
      const riskVal = data.risk_tolerance ?? 50;
      const maxPosVal = data.max_position_size ?? null;
      const tradeFrequencyVal = data.trade_frequency ?? 50;
      const positionSizingVal = data.position_sizing ?? 50;
      const patternSensitivityVal = data.pattern_sensitivity ?? 50;
      const volatilityPreferenceVal = data.volatility_preference ?? 50;
      const suggested =
        solBalance != null
          ? Number(
              Math.min(
                maxPosVal ?? Number.MAX_VALUE,
                (solBalance * riskVal) / 100
              ).toFixed(4)
            )
          : null;
      system = buildSystemPrompt({
        name: data.name,
        description: data.description,
        rules: data.trading_rules,
        risk: riskVal,
        maxPos: maxPosVal,
        embeddedWalletAddress,
        privyUserId,
        solBalance,
        suggestedPerTrade: suggested,
        tradeFrequency: tradeFrequencyVal,
        positionSizing: positionSizingVal,
        patternSensitivity: patternSensitivityVal,
        volatilityPreference: volatilityPreferenceVal,
      });
    }
  }
  // If no agent selected, still include wallet/user context for consistency
  if (!effectiveAgentId) {
    const solBalance = await getSolBalance(null, embeddedWalletAddress ?? null);
    const riskVal = 20;
    const maxPosVal = 5;
    const tradeFrequencyVal = 50;
    const positionSizingVal = 50;
    const patternSensitivityVal = 50;
    const volatilityPreferenceVal = 50;
    const suggested =
      solBalance != null
        ? Number(Math.min(maxPosVal, (solBalance * riskVal) / 100).toFixed(4))
        : null;
    system = buildSystemPrompt({
      name: "Baseline",
      description: "General-purpose assistant with safe defaults.",
      rules:
        "Avoid leverage; explain steps; do not execute trades automatically.",
      risk: riskVal,
      maxPos: maxPosVal,
      embeddedWalletAddress,
      privyUserId,
      solBalance,
      suggestedPerTrade: suggested,
      tradeFrequency: tradeFrequencyVal,
      positionSizing: positionSizingVal,
      patternSensitivity: patternSensitivityVal,
      volatilityPreference: volatilityPreferenceVal,
    });
  }

  // Map enum names to provider model ids
  const modelMap: Record<string, string> = {
    OPENAI: "openai/gpt-5",
    CLAUDE: "anthropic/claude-sonnet-4.5",
    GEMINI: "google/gemini-2.0-flash-lite",
    GROK: "xai/grok-4-fast-reasoning",
  };
  const resolvedModel = modelMap[model] ?? model;

  const result = streamText({
    model: webSearch ? "perplexity/sonar" : resolvedModel,
    messages: convertToModelMessages(messages),
    stopWhen: stepCountIs(7),
    system,
    tools: {
      refreshState: tool({
        description:
          "Refresh prices and return current state (positions, logs)",
        inputSchema: z.object({}).optional(),
        execute: async () => {
          const id = effectiveAgentId ?? null;
          if (!id) return { ok: false, error: "Missing agent id" };
          const state = await getState(id);
          return state;
        },
      }),
      tradeBuy: tool({
        description: "Execute a buy via internal trade route",
        inputSchema: z.object({
          mint: z.string(),
          // Amount of SOL to spend. If omitted or <= 0, a default min will be used.
          amount: z.number().optional(),
          walletId: z.string().optional(),
          userDid: z.string().optional(),
        }),
        execute: async ({ mint, amount, walletId, userDid }) => {
          const minTrade = Number(process.env.MIN_TRADE_SOL || 0.0001);
          const finalAmount =
            typeof amount === "number" && amount > 0 ? amount : minTrade;
          const res = await fetch(`${origin}/api/trade/buy`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(effectiveAgentId ? { "X-Agent-Id": effectiveAgentId } : {}),
            },
            body: JSON.stringify({
              mint,
              amount: finalAmount,
              walletId: resolvedDefaultWalletId ?? undefined,
              userDid: userDid ?? privyUserId ?? undefined,
              walletAddress: embeddedWalletAddress || undefined,
            }),
          });
          if (!res.ok) throw new Error(await res.text());
          return await res.json();
        },
      }),
      tradeSell: tool({
        description: "Execute a sell via internal trade route",
        inputSchema: z.object({
          mint: z.string(),
          percentage: z.number().min(0.01).max(100),
          walletId: z.string().optional(),
          userDid: z.string().optional(),
        }),
        execute: async ({ mint, percentage, walletId, userDid }) => {
          const res = await fetch(`${origin}/api/trade/sell`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(effectiveAgentId ? { "X-Agent-Id": effectiveAgentId } : {}),
            },
            body: JSON.stringify({
              mint,
              percentage,
              walletId: resolvedDefaultWalletId ?? undefined,
              userDid: userDid ?? privyUserId ?? undefined,
              walletAddress: embeddedWalletAddress || undefined,
            }),
          });
          if (!res.ok) throw new Error(await res.text());
          return await res.json();
        },
      }),
      makePlan: tool({
        description: "Create a short step-by-step plan before acting",
        inputSchema: z.object({ goal: z.string() }),
        execute: async ({ goal }) => {
          // Very lightweight planner – the model can still refine steps
          const steps = [
            "Clarify requirements and constraints",
            "If sending a transaction: buildSolanaTransferTx",
            "Then: signAndSendSolanaTx with normalized caip2",
            "Report results and next steps",
          ];
          return { goal, steps };
        },
      }),
      recordThought: tool({
        description:
          "Record a short journal/thought entry to the thoughts table",
        inputSchema: z.object({ text: z.string() }),
        execute: async ({ text }) => {
          if (!sb) return { ok: false, error: "server missing supabase" };
          const id = effectiveAgentId ?? null;
          if (!id) return { ok: false, error: "missing agent id" };
          const { error } = await sb.from("thoughts").insert({
            agent: "agent",
            agent_id: id,
            step_label: "journal",
            role: "assistant",
            content_text: text,
          });
          if (error) return { ok: false, error: error.message };
          return { ok: true };
        },
      }),
      signAndSendSolanaTx: tool({
        description:
          "Sign and send a base64-serialized Solana transaction via Privy REST",
        inputSchema: z.object({
          walletId: z.string(),
          transactionBase64: z.string().regex(/^[A-Za-z0-9+/=]+$/), // no length cap
          caip2: z.string(),
          sponsor: z.boolean().optional(),
        }),
        execute: async ({ walletId, transactionBase64, caip2, sponsor }) => {
          const backendUrl = process.env.BACKEND_URL || "http://localhost:8787";
          const r = await fetch(`${backendUrl}/tx/sign-and-send`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              walletId,
              transactionBase64,
              caip2,
              sponsor: sponsor ?? false,
            }),
          });
          if (!r.ok) {
            const err = await r.text();
            throw new Error(`Backend error ${r.status}: ${err}`);
          }
          return await r.json();
        },
      }),
      signSolanaTx: tool({
        description:
          "Sign a base64-serialized Solana transaction via Privy REST (no send)",
        inputSchema: z.object({
          walletId: z.string().optional(),
          userDid: z.string().optional(),
          transactionBase64: z.string().regex(/^[A-Za-z0-9+/=]+$/),
          caip2: z.string().default("solana:mainnet"),
          sponsor: z.boolean().optional(),
        }),
        execute: async ({
          walletId,
          userDid,
          transactionBase64,
          caip2,
          sponsor,
        }) => {
          const backendUrl = process.env.BACKEND_URL || "http://localhost:8787";
          // Fetch current x402 requirements first (expect 402 JSON)
          const initial = await fetch(`${origin}/api/x402-test`, {
            method: "POST",
            cache: "no-store",
          });
          const initialText = await initial.text();
          let initialJson: any = null;
          try {
            initialJson = JSON.parse(initialText);
          } catch {}
          const x402Version = initialJson?.x402Version ?? 1;
          const paymentRequirements = Array.isArray(initialJson?.accepts)
            ? initialJson.accepts[0]
            : undefined;
          // Resolve wallet id via backend if not provided
          const effectiveUserDid = userDid ?? privyUserId ?? undefined;
          let resolvedWalletIdInput = resolvedDefaultWalletId ?? undefined;
          if (!resolvedWalletIdInput && effectiveUserDid) {
            try {
              const rDid = await fetch(
                `${backendUrl}/users/${encodeURIComponent(
                  effectiveUserDid
                )}/delegated`
              );
              if (rDid.ok) {
                const { wallets } = await rDid.json();
                const w =
                  Array.isArray(wallets) && wallets.length > 0
                    ? wallets[0]
                    : null;
                if (w) resolvedWalletIdInput = w.id || w.wallet_id || w.address;
              }
            } catch {}
          }
          const r = await fetch(`${backendUrl}/tx/sign`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              walletId: resolvedWalletIdInput ?? undefined,
              userDid: effectiveUserDid ?? undefined,
              transactionBase64,
              // backend may ignore these for sign-only; ok to include
              caip2,
              sponsor: sponsor ?? false,
            }),
          });
          if (!r.ok) {
            const err = await r.text();
            throw new Error(`Backend error ${r.status}: ${err}`);
          }
          const json = await r.json();
          const signed =
            json?.signed_transaction ||
            json?.signedTransactionBase64 ||
            json?.transaction;
          if (!signed) return json;

          // Recreate tx from base64 for canonical header creation
          const tx = VersionedTransaction.deserialize(
            Buffer.from(signed, "base64")
          );

          // Build canonical header using SDK helper if we have requirements
          const headerObj = createPaymentHeaderFromTransaction(
            tx,
            paymentRequirements,
            x402Version
          );

          const paidRes = await fetch(`${origin}/api/x402-test`, {
            method: "POST",
            headers: { "X-PAYMENT": headerObj },
            cache: "no-store",
          });
          const paidText = await paidRes.text();
          let paidBody: any = paidText;
          try {
            paidBody = JSON.parse(paidText);
          } catch {}
          return {
            paymentHeader: headerObj,
            signed_transaction: signed,
            paid: { status: paidRes.status, ok: paidRes.ok, body: paidBody },
          };
        },
      }),
      callX402Resource: tool({
        description:
          "POST a resource path to trigger x402 402 response and return status/body",
        inputSchema: z.object({
          resourcePath: z.string().min(1),
        }),
        execute: async ({ resourcePath }) => {
          const res = await fetch(`${origin}${resourcePath}`, {
            method: "POST",
            cache: "no-store",
          });
          const text = await res.text();
          let body: any = text;
          try {
            body = JSON.parse(text);
          } catch {}
          return { status: res.status, ok: res.ok, body };
        },
      }),
      signSolanaTxForResource: tool({
        description:
          "Sign a tx and pay an x402 resource by sending base64 X-PAYMENT header",
        inputSchema: z.object({
          resourcePath: z.string().min(1),
          walletId: z.string().optional(),
          userDid: z.string().optional(),
          transactionBase64: z.string().regex(/^[A-Za-z0-9+/=]+$/),
          caip2: z.string().default("solana:mainnet"),
          sponsor: z.boolean().optional(),
        }),
        execute: async ({
          resourcePath,
          walletId,
          userDid,
          transactionBase64,
          caip2,
          sponsor,
        }) => {
          const backendUrl = process.env.BACKEND_URL || "http://localhost:8787";
          // 1) Fetch resource requirements
          const initial = await fetch(`${origin}${resourcePath}`, {
            method: "POST",
            cache: "no-store",
          });
          const initialText = await initial.text();
          let req: any = null;
          try {
            req = JSON.parse(initialText);
          } catch {}
          const x402Version = req?.x402Version ?? 1;
          const paymentRequirements = Array.isArray(req?.accepts)
            ? req.accepts[0]
            : undefined;

          // 2) Sign
          const effectiveUserDid = userDid ?? privyUserId ?? undefined;
          let resolvedWalletIdInput = resolvedDefaultWalletId ?? undefined;
          if (!resolvedWalletIdInput && effectiveUserDid) {
            try {
              const rDid = await fetch(
                `${backendUrl}/users/${encodeURIComponent(
                  effectiveUserDid
                )}/delegated`
              );
              if (rDid.ok) {
                const { wallets } = await rDid.json();
                const w =
                  Array.isArray(wallets) && wallets.length > 0
                    ? wallets[0]
                    : null;
                if (w) resolvedWalletIdInput = w.id || w.wallet_id || w.address;
              }
            } catch {}
          }
          const r = await fetch(`${backendUrl}/tx/sign`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              walletId: resolvedWalletIdInput ?? undefined,
              userDid: effectiveUserDid ?? undefined,
              transactionBase64,
              caip2,
              sponsor: sponsor ?? false,
            }),
          });
          if (!r.ok) {
            const err = await r.text();
            throw new Error(`Backend error ${r.status}: ${err}`);
          }
          const json = await r.json();
          const signed =
            json?.signed_transaction ||
            json?.signedTransactionBase64 ||
            json?.transaction;
          if (!signed) return json;

          // 3) Build canonical header and send
          const tx = VersionedTransaction.deserialize(
            Buffer.from(signed, "base64")
          );
          const headerObj = createPaymentHeaderFromTransaction(
            tx,
            paymentRequirements,
            x402Version
          );

          const paidRes = await fetch(`${origin}${resourcePath}`, {
            method: "POST",
            headers: { "X-PAYMENT": headerObj },
            cache: "no-store",
          });
          const paidText = await paidRes.text();
          let paidBody: any = paidText;
          try {
            paidBody = JSON.parse(paidText);
          } catch {}
          return {
            paymentHeader: headerObj,
            signed_transaction: signed,
            paid: { status: paidRes.status, ok: paidRes.ok, body: paidBody },
          };
        },
      }),
      buildUsdcX402PaymentTxForResource: tool({
        description:
          "Build a USDC SPL transfer tx for a given x402 resource (base64)",
        inputSchema: z.object({
          resourcePath: z.string().min(1),
          fromOwnerAddress: z.string().min(32),
          rpcUrl: z.string().url().optional(),
        }),
        execute: async ({ resourcePath, fromOwnerAddress, rpcUrl }) => {
          const url =
            process.env.NEXT_PUBLIC_HELIUS_MAINNET_RPC_URL ||
            "https://api.mainnet.solana.com";
          const connection = new Connection(url, "confirmed");

          // Fetch requirements from resource
          const initial = await fetch(`${origin}${resourcePath}`, {
            method: "POST",
            cache: "no-store",
          });
          const initialText = await initial.text();
          let req: any = null;
          try {
            req = JSON.parse(initialText);
          } catch {}
          const x402Version = req?.x402Version ?? 1;
          const pr = Array.isArray(req?.accepts) ? req.accepts[0] : undefined;
          if (!pr) throw new Error("Missing x402 payment requirements");

          const feePayer = pr?.extra?.feePayer;
          if (typeof feePayer !== "string" || !feePayer) {
            throw new Error(
              "Missing facilitator feePayer in payment requirements (extra.feePayer)."
            );
          }
          if (!pr?.payTo)
            throw new Error("Missing payTo in payment requirements");
          if (!pr?.asset)
            throw new Error("Missing token mint for SPL transfer");

          const feePayerPubkey = new PublicKey(feePayer);
          const userPubkey = new PublicKey(fromOwnerAddress);
          const destination = new PublicKey(pr.payTo);
          const mintPubkey = new PublicKey(pr.asset);

          const mintInfo = await connection.getAccountInfo(
            mintPubkey,
            "confirmed"
          );
          const programId =
            mintInfo?.owner?.toBase58() === TOKEN_2022_PROGRAM_ID.toBase58()
              ? TOKEN_2022_PROGRAM_ID
              : TOKEN_PROGRAM_ID;
          const mint = await getMint(
            connection,
            mintPubkey,
            undefined,
            programId
          );

          const sourceAta = await getAssociatedTokenAddress(
            mintPubkey,
            userPubkey,
            false,
            programId
          );
          const destinationAta = await getAssociatedTokenAddress(
            mintPubkey,
            destination,
            false,
            programId
          );

          const instructions: any[] = [];
          instructions.push(
            ComputeBudgetProgram.setComputeUnitLimit({ units: 40_000 })
          );
          instructions.push(
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 })
          );

          const sourceAtaInfo = await connection.getAccountInfo(
            sourceAta,
            "confirmed"
          );
          if (!sourceAtaInfo) {
            throw new Error(
              `User does not have an ATA for ${pr.asset}. Fund or create one first.`
            );
          }
          const destAtaInfo = await connection.getAccountInfo(
            destinationAta,
            "confirmed"
          );
          if (!destAtaInfo) {
            instructions.push(
              createAssociatedTokenAccountInstruction(
                feePayerPubkey,
                destinationAta,
                destination,
                mintPubkey,
                programId,
                ASSOCIATED_TOKEN_PROGRAM_ID
              )
            );
          }

          const amount = BigInt(pr.maxAmountRequired);
          instructions.push(
            createTransferCheckedInstruction(
              sourceAta,
              mintPubkey,
              destinationAta,
              userPubkey,
              amount,
              mint.decimals,
              [],
              programId
            )
          );

          const { blockhash, lastValidBlockHeight } =
            await connection.getLatestBlockhash("confirmed");
          const message = new TransactionMessage({
            payerKey: feePayerPubkey,
            recentBlockhash: blockhash,
            instructions,
          }).compileToV0Message();
          const transaction = new VersionedTransaction(message);
          const transactionBase64 = Buffer.from(
            transaction.serialize()
          ).toString("base64");

          return {
            x402Version,
            paymentRequirements: pr,
            transactionBase64,
            blockhash,
            lastValidBlockHeight,
          };
        },
      }),
      fetchCoins: tool({
        description:
          "Call /api/coins/fetch. If 402, return requirements and guidance to pay.",
        inputSchema: z.object({}).optional(),
        execute: async () => {
          const resourcePath = "/api/coins/fetch";
          const res = await fetch(`${origin}${resourcePath}`, {
            method: "POST",
            cache: "no-store",
          });
          const text = await res.text();
          let body: any = text;
          try {
            body = JSON.parse(text);
          } catch {}
          if (res.status === 402) {
            const x402Version = body?.x402Version ?? 1;
            const accepts = Array.isArray(body?.accepts) ? body.accepts : [];
            return {
              status: 402,
              ok: false,
              body,
              guidance: {
                message:
                  "Payment required. First call getUsdcBalance to verify USDC funds. If sufficient, use buildUsdcX402PaymentTxForResource + signSolanaTxForResource to pay, then retry.",
                x402Version,
                accepts,
                resourcePath,
              },
            };
          }
          return { status: res.status, ok: res.ok, body };
        },
      }),
      fetchPumpRunners: tool({
        description:
          "Call /api/coins/pump-runners. If 402, return requirements and guidance to pay.",
        inputSchema: z.object({}).optional(),
        execute: async () => {
          const resourcePath = "/api/coins/pump-runners";
          const res = await fetch(`${origin}${resourcePath}`, {
            method: "POST",
            cache: "no-store",
          });
          const text = await res.text();
          let body: any = text;
          try {
            body = JSON.parse(text);
          } catch {}
          if (res.status === 402) {
            const x402Version = body?.x402Version ?? 1;
            const accepts = Array.isArray(body?.accepts) ? body.accepts : [];
            return {
              status: 402,
              ok: false,
              body,
              guidance: {
                message:
                  "Payment required. First call getUsdcBalance to verify USDC funds. If sufficient, use buildUsdcX402PaymentTxForResource + signSolanaTxForResource to pay, then retry.",
                x402Version,
                accepts,
                resourcePath,
              },
            };
          }
          return { status: res.status, ok: res.ok, body };
        },
      }),
      callX402FetchCoin: tool({
        description:
          "Call /api/coins/fetch-coin with { mint }. If 402, return requirements and guidance. Use signSolanaTxForResource to pay, then retry. DO NOT TRUNCATE THE MINT TAKE WHATEVER THE USER GAVE YOU",
        inputSchema: z.object({ mint: z.string().min(32) }),
        execute: async ({ mint }) => {
          const resourcePath = "/api/coins/fetch-coin";
          const res = await fetch(`${origin}${resourcePath}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mint }),
            cache: "no-store",
          });
          const text = await res.text();
          let body: any = text;
          try {
            body = JSON.parse(text);
          } catch {}
          if (res.status === 402) {
            const x402Version = body?.x402Version ?? 1;
            const accepts = Array.isArray(body?.accepts) ? body.accepts : [];
            return {
              status: 402,
              ok: false,
              body,
              guidance: {
                message:
                  "Payment required. First call getUsdcBalance to verify USDC funds. If sufficient, use buildUsdcX402PaymentTxForResource + signSolanaTxForResource, then retry with { mint }.",
                x402Version,
                accepts,
                resourcePath,
                mint,
              },
            };
          }
          return { status: res.status, ok: res.ok, body };
        },
      }),
      signSolanaTxForFetchCoin: tool({
        description:
          "Sign a tx and pay /api/coins/fetch-coin by sending base64 X-PAYMENT header DO NOT TRUNCATE THE MINT",
        inputSchema: z.object({
          mint: z.string().min(32),
          walletId: z.string().optional(),
          userDid: z.string().optional(),
          transactionBase64: z.string().regex(/^[A-Za-z0-9+/=]+$/),
          caip2: z.string().default("solana:mainnet"),
          sponsor: z.boolean().optional(),
        }),
        execute: async ({
          mint,
          walletId,
          userDid,
          transactionBase64,
          caip2,
          sponsor,
        }) => {
          const resourcePath = "/api/coins/fetch-coin";
          // Fetch requirements
          const initial = await fetch(`${origin}${resourcePath}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mint }),
            cache: "no-store",
          });
          const initialText = await initial.text();
          let req: any = null;
          try {
            req = JSON.parse(initialText);
          } catch {}
          const x402Version = req?.x402Version ?? 1;
          const paymentRequirements = Array.isArray(req?.accepts)
            ? req.accepts[0]
            : undefined;

          // Sign
          const backendUrl = process.env.BACKEND_URL || "http://localhost:8787";
          const effectiveUserDid = userDid ?? privyUserId ?? undefined;
          let resolvedWalletIdInput = resolvedDefaultWalletId ?? undefined;
          if (!resolvedWalletIdInput && effectiveUserDid) {
            try {
              const rDid = await fetch(
                `${backendUrl}/users/${encodeURIComponent(
                  effectiveUserDid
                )}/delegated`
              );
              if (rDid.ok) {
                const { wallets } = await rDid.json();
                const w =
                  Array.isArray(wallets) && wallets.length > 0
                    ? wallets[0]
                    : null;
                if (w) resolvedWalletIdInput = w.id || w.wallet_id || w.address;
              }
            } catch {}
          }
          const r = await fetch(`${backendUrl}/tx/sign`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              walletId: resolvedWalletIdInput ?? undefined,
              userDid: effectiveUserDid ?? undefined,
              transactionBase64,
              caip2,
              sponsor: sponsor ?? false,
            }),
          });
          if (!r.ok) {
            const err = await r.text();
            throw new Error(`Backend error ${r.status}: ${err}`);
          }
          const json = await r.json();
          const signed =
            json?.signed_transaction ||
            json?.signedTransactionBase64 ||
            json?.transaction;
          if (!signed) return json;

          // Build header and pay
          const tx = VersionedTransaction.deserialize(
            Buffer.from(signed, "base64")
          );
          const headerObj = createPaymentHeaderFromTransaction(
            tx,
            paymentRequirements,
            x402Version
          );
          const paidRes = await fetch(`${origin}${resourcePath}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-PAYMENT": headerObj,
            },
            body: JSON.stringify({ mint }),
            cache: "no-store",
          });
          const paidText = await paidRes.text();
          let paidBody: any = paidText;
          try {
            paidBody = JSON.parse(paidText);
          } catch {}
          return {
            paymentHeader: headerObj,
            signed_transaction: signed,
            paid: { status: paidRes.status, ok: paidRes.ok, body: paidBody },
          };
        },
      }),
      callX402Test: tool({
        description:
          "Call /api/x402-test without payment to get 402 details (status/body)",
        inputSchema: z.object({}).optional(),
        execute: async () => {
          const res = await fetch(`${origin}/api/x402-test`, {
            method: "POST",
            cache: "no-store",
          });
          const text = await res.text();
          let body: any = text;
          try {
            body = JSON.parse(text);
          } catch {}
          return { status: res.status, ok: res.ok, body };
        },
      }),
      buildSolanaTransferTx: tool({
        description:
          "Build an unsigned v0 SOL transfer transaction and return base64 (for Privy to sign)",
        inputSchema: z.object({
          fromAddress: z.string().min(32),
          toAddress: z.string().min(32),
          lamports: z.coerce.number().positive(),
          rpcUrl: z.string().url().optional(),
        }),
        execute: async ({ fromAddress, toAddress, lamports, rpcUrl }) => {
          const url =
            process.env.NEXT_PUBLIC_HELIUS_MAINNET_RPC_URL ||
            "https://api.mainnet.solana.com";
          const connection = new Connection(url, "confirmed");
          const from = new PublicKey(fromAddress);
          const to = new PublicKey(toAddress);
          const ix = SystemProgram.transfer({
            fromPubkey: from,
            toPubkey: to,
            lamports,
          });
          const { blockhash, lastValidBlockHeight } =
            await connection.getLatestBlockhash();
          const msg = new TransactionMessage({
            payerKey: from,
            recentBlockhash: "11111111111111111111111111111111",
            instructions: [ix],
          }).compileToV0Message();
          const tx = new VersionedTransaction(msg);
          const base64 = Buffer.from(tx.serialize()).toString("base64");
          return { transactionBase64: base64, blockhash, lastValidBlockHeight };
        },
      }),
      getUsdcBalance: tool({
        description:
          "Get the owner's USDC SPL token balance. Defaults to mainnet USDC mint if not provided.",
        inputSchema: z.object({
          ownerAddress: z.string().min(32),
          mint: z.string().min(32).optional(),
          rpcUrl: z.string().url().optional(),
        }),
        execute: async ({ ownerAddress, mint, rpcUrl }) => {
          const url =
            rpcUrl ||
            process.env.NEXT_PUBLIC_HELIUS_MAINNET_RPC_URL ||
            "https://api.mainnet.solana.com";
          const connection = new Connection(url, "confirmed");
          const ownerPubkey = new PublicKey(ownerAddress);
          // Default to canonical mainnet USDC mint
          const usdcMint =
            mint || "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
          const mintPubkey = new PublicKey(usdcMint);

          const mintInfo = await connection.getAccountInfo(
            mintPubkey,
            "confirmed"
          );
          const programId =
            mintInfo?.owner?.toBase58() === TOKEN_2022_PROGRAM_ID.toBase58()
              ? TOKEN_2022_PROGRAM_ID
              : TOKEN_PROGRAM_ID;

          const ata = await getAssociatedTokenAddress(
            mintPubkey,
            ownerPubkey,
            false,
            programId
          );
          const ataInfo = await connection.getAccountInfo(ata, "confirmed");
          if (!ataInfo) {
            return {
              mint: usdcMint,
              ata: ata.toBase58(),
              amount: "0",
              uiAmount: 0,
              uiAmountString: "0",
              decimals: 6,
              exists: false,
            };
          }
          const bal = await connection.getTokenAccountBalance(ata);
          return {
            mint: usdcMint,
            ata: ata.toBase58(),
            amount: bal.value.amount,
            uiAmount: bal.value.uiAmount,
            uiAmountString: bal.value.uiAmountString,
            decimals: bal.value.decimals,
            exists: true,
          };
        },
      }),
      getSolBalance: tool({
        description:
          "Get SOL balance for an address. Returns lamports and SOL (1e9 lamports = 1 SOL).",
        inputSchema: z.object({
          ownerAddress: z.string().min(32),
          rpcUrl: z.string().url().optional(),
        }),
        execute: async ({ ownerAddress, rpcUrl }) => {
          const url =
            rpcUrl ||
            process.env.NEXT_PUBLIC_HELIUS_MAINNET_RPC_URL ||
            "https://api.mainnet.solana.com";
          const connection = new Connection(url, "confirmed");
          const ownerPubkey = new PublicKey(ownerAddress);
          const lamports = await connection.getBalance(ownerPubkey);
          const sol = lamports / 1_000_000_000;
          return { address: ownerAddress, lamports, sol };
        },
      }),
    },
  });

  // send sources and reasoning back to the client
  return result.toUIMessageStreamResponse({
    sendSources: true,
    sendReasoning: true,
  });
}
