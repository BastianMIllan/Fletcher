"use client";

// /link — your personal gacha bot. Three steps, all on one page:
//   1. Connect wallet (wagmi, same as everywhere else)
//   2. Sign in with X (OAuth via /api/x/start -> callback -> signed cookie)
//   3. Sign the link message (gasless EIP-191) -> the worker stores @handle <-> wallet
// Plus the tweet-rip allowance manager: the USDC approval to XBotIntake IS your spending
// cap — raise, lower, or revoke it here any time. No allowance, no tweet-rips. Simple.

import { useCallback, useEffect, useState } from "react";
import { useAccount, usePublicClient, useSignMessage, useWriteContract } from "wagmi";
import { ROBINHOOD_CHAIN_ID } from "@/lib/chain";
import { ripLiveConfig, ERC20_APPROVE_ABI } from "@/lib/rip-live";

const XBOT_INTAKE = (process.env.NEXT_PUBLIC_XBOT_INTAKE_ADDR ?? "") as `0x${string}`;
const BOT_HANDLE = process.env.NEXT_PUBLIC_X_BOT_HANDLE ?? "Fletcher_cards";

// Byte-match fletcher-backend/src/xbot.ts (the worker verifies these exact strings).
const linkMessage = (handle: string, wallet: string, ts: number) =>
  `FLETCHER: link X @${handle} to ${wallet.toLowerCase()} ts ${ts}`;
const unlinkMessage = (wallet: string, ts: number) => `FLETCHER: unlink X from ${wallet.toLowerCase()} ts ${ts}`;

const UNLIMITED = (1n << 256n) - 1n;
const PRESETS = [50, 100, 500, 1000] as const;

// One-time approval that lets the bot escrow-sell a pulled card on a "SELL" tweet. Same
// setApprovalForAll the website's instant-sell uses — granted to the SettlementDesk (mover),
// a verified contract, never a raw EOA.
const ERC721_APPROVAL_ABI = [
  { type: "function", name: "isApprovedForAll", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "operator", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "setApprovalForAll", stateMutability: "nonpayable", inputs: [{ name: "operator", type: "address" }, { name: "approved", type: "bool" }], outputs: [] },
] as const;

export default function LinkPage() {
  const { address } = useAccount();
  const publicClient = usePublicClient({ chainId: ROBINHOOD_CHAIN_ID });
  const { signMessageAsync } = useSignMessage();
  const { writeContractAsync } = useWriteContract();
  const cfg = ripLiveConfig();

  const [linkedHandle, setLinkedHandle] = useState<string | null>(null);
  const [verifiedHandle, setVerifiedHandle] = useState<string | null>(null);
  const [allowance, setAllowance] = useState<bigint | null>(null);
  const [sellApproved, setSellApproved] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    setErr(null);
    if (!address || !cfg) {
      setLinkedHandle(null);
      setAllowance(null);
      setLoaded(true);
      return;
    }
    try {
      const [linkRes, meRes] = await Promise.all([
        fetch(`${cfg.workerUrl}/xbot/link/${address}`, { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
        fetch(`/api/x/me`, { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
      ]);
      setLinkedHandle((linkRes as { linked?: boolean; handle?: string }).linked ? (linkRes as { handle?: string }).handle ?? null : null);
      setVerifiedHandle((meRes as { verified?: boolean; handle?: string }).verified ? (meRes as { handle?: string }).handle ?? null : null);
      if (publicClient && XBOT_INTAKE) {
        const a = (await publicClient.readContract({
          address: cfg.usdcAddress,
          abi: ERC20_APPROVE_ABI,
          functionName: "allowance",
          args: [address, XBOT_INTAKE],
        })) as bigint;
        setAllowance(a);
      }
      // Instant-sell approval: read the worker's mover (SettlementDesk) + mirror, then check
      // whether this wallet has already granted setApprovalForAll (e.g. from a prior site sell).
      if (publicClient) {
        try {
          const wc = (await (await fetch(`${cfg.workerUrl}/config`)).json()) as { mover?: `0x${string}`; treasury?: `0x${string}`; mirror?: `0x${string}` };
          const operator = wc.mover ?? wc.treasury;
          if (operator && wc.mirror) {
            const ok = (await publicClient.readContract({
              address: wc.mirror,
              abi: ERC721_APPROVAL_ABI,
              functionName: "isApprovedForAll",
              args: [address, operator],
            })) as boolean;
            setSellApproved(ok);
          }
        } catch {
          /* worker config unreachable — leave the toggle in its loading state */
        }
      }
    } catch (e) {
      // Transient read failures (a busy RPC, mostly) — keep the page calm, log the detail.
      console.warn("link page refresh failed:", e);
      setErr("The network is busy — some numbers may take a moment to load. Refresh if this persists.");
    }
    setLoaded(true);
  }, [address, cfg, publicClient]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const linkWallet = async () => {
    if (!address || !verifiedHandle) return;
    setBusy("link");
    setErr(null);
    try {
      const ts = Date.now();
      const sig = await signMessageAsync({ message: linkMessage(verifiedHandle, address, ts) });
      const r = await fetch("/api/x/link", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wallet: address, ts, sig }),
      });
      const j = (await r.json()) as { error?: string };
      if (!r.ok) throw new Error(j.error ?? `link failed (${r.status})`);
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const unlink = async () => {
    if (!address || !cfg) return;
    setBusy("unlink");
    setErr(null);
    try {
      const ts = Date.now();
      const sig = await signMessageAsync({ message: unlinkMessage(address, ts) });
      const r = await fetch(`${cfg.workerUrl}/xbot/unlink`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wallet: address, ts, sig }),
      });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? "unlink failed");
      await refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const setCap = async (amount: bigint, label: string) => {
    if (!address || !cfg || !XBOT_INTAKE || !publicClient) return;
    setBusy(label);
    setErr(null);
    try {
      const hash = await writeContractAsync({
        address: cfg.usdcAddress,
        abi: ERC20_APPROVE_ABI,
        functionName: "approve",
        args: [XBOT_INTAKE, amount],
        chainId: ROBINHOOD_CHAIN_ID,
      });
      await publicClient.waitForTransactionReceipt({ hash });
      await refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/user rejected|user denied/i.test(msg)) setErr(msg);
    } finally {
      setBusy(null);
    }
  };

  const enableInstantSell = async () => {
    if (!address || !cfg || !publicClient) return;
    setBusy("approve-sell");
    setErr(null);
    try {
      const wc = (await (await fetch(`${cfg.workerUrl}/config`)).json()) as { mover?: `0x${string}`; treasury?: `0x${string}`; mirror?: `0x${string}` };
      const operator = wc.mover ?? wc.treasury;
      if (!operator || !wc.mirror) throw new Error("worker config unavailable — try again in a minute");
      const hash = await writeContractAsync({
        address: wc.mirror,
        abi: ERC721_APPROVAL_ABI,
        functionName: "setApprovalForAll",
        args: [operator, true],
        chainId: ROBINHOOD_CHAIN_ID,
      });
      await publicClient.waitForTransactionReceipt({ hash });
      await refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/user rejected|user denied/i.test(msg)) setErr(msg);
    } finally {
      setBusy(null);
    }
  };

  const capLabel =
    allowance === null ? "—" : allowance >= UNLIMITED / 2n ? "Unlimited" : allowance === 0n ? "Off" : `$${(Number(allowance) / 1e6).toLocaleString()}`;

  // Which option is the CURRENT cap — that one gets the red highlight (never "Unlimited" by
  // default; red marks your active choice, not a suggestion).
  const activeCap =
    allowance === null
      ? null
      : allowance === 0n
        ? "revoke"
        : allowance >= UNLIMITED / 2n
          ? "unlimited"
          : (PRESETS.find((x) => BigInt(x) * 1_000_000n === allowance) && `$${PRESETS.find((x) => BigInt(x) * 1_000_000n === allowance)}`) || "custom";

  const capBtn = (selected: boolean): React.CSSProperties => ({
    padding: "9px 16px",
    borderRadius: 10,
    fontSize: 13,
    fontWeight: 700,
    border: `1px solid ${selected ? "var(--sc-red, #9aff00)" : "var(--sc-border-hi, #283150)"}`,
    background: selected ? "rgba(154, 255, 0,0.14)" : "rgba(255,255,255,0.03)",
    color: "#fff",
  });

  const card: React.CSSProperties = {
    background: "var(--sc-surface-solid, #121522)",
    border: "1px solid var(--sc-border, #1b2030)",
    borderRadius: 18,
    padding: "22px 24px",
    marginBottom: 16,
  };
  const tag: React.CSSProperties = {
    fontSize: 10,
    fontWeight: 800,
    letterSpacing: 1.4,
    textTransform: "uppercase",
    color: "var(--sc-red, #9aff00)",
    border: "1px solid rgba(154, 255, 0,0.38)",
    borderRadius: 999,
    padding: "3px 10px",
  };

  return (
    <div style={{ maxWidth: 660, margin: "0 auto", padding: "36px 20px 60px" }}>
      <span style={tag}>FLETCHER BOT</span>
      <h1 style={{ fontSize: 30, fontWeight: 800, color: "#fff", margin: "14px 0 8px" }}>Rip packs straight from X</h1>
      <p className="dim" style={{ fontSize: 14, lineHeight: 1.65, margin: "0 0 26px" }}>
        Link your X account to your wallet and tweet {`@${BOT_HANDLE}`} things like {"“"}open a $25 gacha{"”"} — the bot
        rips the real pack with your USDC and replies with what you pulled. You stay in control: the allowance below is
        your spending cap, and you can change or revoke it any time.
      </p>

      {/* STEP 1+2+3 — identity */}
      <div style={card}>
        <h2 style={{ fontSize: 16, fontWeight: 800, color: "#fff", margin: "0 0 10px" }}>Your link</h2>
        {!address ? (
          <p className="dim" style={{ fontSize: 13.5, margin: 0 }}>
            Connect your wallet (top right) to get started.
          </p>
        ) : linkedHandle ? (
          <>
            <p style={{ fontSize: 14, color: "var(--sc-green, #2fe2a0)", margin: "0 0 6px", fontWeight: 700 }}>
              Linked: @{linkedHandle}
            </p>
            <p className="dim" style={{ fontSize: 12.5, margin: "0 0 14px" }}>
              Wallet {address.slice(0, 6)}…{address.slice(-4)} answers to @{linkedHandle} on X.
            </p>
            <button
              onClick={unlink}
              disabled={busy !== null}
              style={{
                padding: "9px 16px",
                borderRadius: 10,
                fontSize: 13,
                fontWeight: 700,
                border: "1px solid var(--sc-border-hi, #283150)",
                color: "var(--sc-text-dim)",
                background: "transparent",
              }}
            >
              {busy === "unlink" ? "Unlinking…" : "Unlink this wallet"}
            </button>
          </>
        ) : verifiedHandle ? (
          <>
            <p style={{ fontSize: 14, color: "#fff", margin: "0 0 6px", fontWeight: 700 }}>X verified: @{verifiedHandle}</p>
            <p className="dim" style={{ fontSize: 12.5, margin: "0 0 14px" }}>
              One signature to finish — it proves this wallet is yours. Gasless.
            </p>
            <button className="sc-btn-primary" disabled={busy !== null} onClick={linkWallet}>
              {busy === "link" ? "Linking…" : `Link wallet to @${verifiedHandle}`}
            </button>
          </>
        ) : (
          <>
            <p className="dim" style={{ fontSize: 13.5, margin: "0 0 14px" }}>
              Sign in with your X account so the bot knows which wallet is yours.
            </p>
            <a className="sc-btn-primary" href="/api/x/start" style={{ display: "inline-block", textDecoration: "none" }}>
              Sign in with X
            </a>
          </>
        )}
      </div>

      {/* ALLOWANCE — the cap */}
      <div style={card}>
        <h2 style={{ fontSize: 16, fontWeight: 800, color: "#fff", margin: "0 0 6px" }}>Tweet-rip allowance</h2>
        <p className="dim" style={{ fontSize: 12.5, lineHeight: 1.6, margin: "0 0 14px" }}>
          The bot can only spend what you approve here — this allowance is your cap. Each tweet-rip pulls that pack's
          live price from your wallet at rip time; nothing is ever parked with us. Set it to Off and tweet-rips stop
          instantly.
        </p>
        {!XBOT_INTAKE ? (
          <p className="dim" style={{ fontSize: 13, margin: 0 }}>Launching soon.</p>
        ) : !address ? (
          <p className="dim" style={{ fontSize: 13, margin: 0 }}>Connect your wallet to manage it.</p>
        ) : !linkedHandle ? (
          // Link first — the cap only means something once an X account can spend against it,
          // and gating here also avoids hammering the RPC with reads nobody can act on yet.
          <p className="dim" style={{ fontSize: 13, margin: 0 }}>Link your X account above first — then set your cap here.</p>
        ) : (
          <>
            <p style={{ fontSize: 14, margin: "0 0 14px" }}>
              <span className="dim">Current cap: </span>
              <span style={{ fontWeight: 800, color: allowance === 0n ? "var(--sc-text-dim)" : "#fff" }}>{capLabel}</span>
            </p>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {PRESETS.map((p) => (
                <button key={p} disabled={busy !== null} onClick={() => setCap(BigInt(p) * 1_000_000n, `$${p}`)} style={capBtn(activeCap === `$${p}`)}>
                  {busy === `$${p}` ? "Confirming…" : `$${p}`}
                </button>
              ))}
              <button disabled={busy !== null} onClick={() => setCap(UNLIMITED, "unlimited")} style={capBtn(activeCap === "unlimited")}>
                {busy === "unlimited" ? "Confirming…" : "Unlimited"}
              </button>
              <button
                disabled={busy !== null}
                onClick={() => setCap(0n, "revoke")}
                style={{ ...capBtn(activeCap === "revoke"), color: activeCap === "revoke" ? "#fff" : "var(--sc-text-dim)", background: activeCap === "revoke" ? "rgba(154, 255, 0,0.14)" : "transparent" }}
              >
                {busy === "revoke" ? "Confirming…" : "Revoke (Off)"}
              </button>
            </div>
          </>
        )}
      </div>

      {/* INSTANT-SELL FROM X — one-time NFT approval */}
      <div style={card}>
        <h2 style={{ fontSize: 16, fontWeight: 800, color: "#fff", margin: "0 0 6px" }}>Instant-sell from X</h2>
        <p className="dim" style={{ fontSize: 12.5, lineHeight: 1.6, margin: "0 0 14px" }}>
          When the bot replies with your pull, you can tweet {"“"}SELL{"”"} to cash out 85% instantly. Because a card is
          an NFT in your wallet, that needs a one-time approval so the bot can move it to the buyback desk on your word —
          the same approval the site{"’"}s instant-sell uses, granted to a verified contract. Skip it and you can still
          tweet {"“"}KEEP{"”"} or sell on the site whenever you like.
        </p>
        {!address ? (
          <p className="dim" style={{ fontSize: 13, margin: 0 }}>Connect your wallet to enable it.</p>
        ) : !linkedHandle ? (
          <p className="dim" style={{ fontSize: 13, margin: 0 }}>Link your X account above first — then enable selling from X.</p>
        ) : sellApproved === null ? (
          <p className="dim" style={{ fontSize: 13, margin: 0 }}>Checking…</p>
        ) : sellApproved ? (
          <p style={{ fontSize: 14, color: "var(--sc-green, #2fe2a0)", margin: 0, fontWeight: 700 }}>
            Enabled — reply SELL on any pull to cash out instantly.
          </p>
        ) : (
          <button className="sc-btn-primary" disabled={busy !== null} onClick={enableInstantSell}>
            {busy === "approve-sell" ? "Confirming…" : "Enable instant-sell from X"}
          </button>
        )}
      </div>

      {/* HOW IT WORKS */}
      <div style={card}>
        <h2 style={{ fontSize: 16, fontWeight: 800, color: "#fff", margin: "0 0 10px" }}>How a tweet-rip works</h2>
        <ol className="dim" style={{ fontSize: 13, lineHeight: 1.9, margin: 0, paddingLeft: 18 }}>
          <li>
            Tweet {`@${BOT_HANDLE}`} — {"“"}open a $25 gacha{"”"}, {"“"}rip a starter pack{"”"}, your call.
          </li>
          <li>The bot checks the machine is stocked; if Collector Crypt is low it tells you to try again in a few minutes.</li>
          <li>Your USDC pays the live pack price through the same rail as a normal rip — no markup, no custody.</li>
          <li>The bot replies with the card you pulled — image, year, grade, market price and the 85% buyback.</li>
          <li>Reply SELL to cash out instantly (bot sends the payout tx), or KEEP to leave it in your vault.</li>
        </ol>
      </div>

      {err && (
        <p style={{ color: "var(--sc-red, #9aff00)", fontSize: 13, margin: "4px 0 0" }}>{err}</p>
      )}
      {!loaded && <p className="dim" style={{ fontSize: 12.5 }}>Loading…</p>}
    </div>
  );
}
