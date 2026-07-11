// One-time: create an Address Lookup Table holding the STATIC accounts of the CCTP receive,
// so the receive tx fits under Solana's 1232-byte limit (it's 1264 without). Prints the ALT
// address -> set CCTP_RECEIVE_ALT in .env.
try { require("dotenv").config(); } catch {}
const {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, AddressLookupTableProgram,
} = require("@solana/web3.js");

const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const TMM = new PublicKey("CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe");
const MT = new PublicKey("CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC");
const REMOTE_USDC_BASE32 = (() => { const b = Buffer.alloc(32); Buffer.from("833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "hex").copy(b, 12); return b; })();
const pda = (s, p) => PublicKey.findProgramAddressSync(s, p)[0];
const ata = (o, m) => PublicKey.findProgramAddressSync([o.toBytes(), TOKEN_PROGRAM.toBytes(), m.toBytes()], ATA_PROGRAM)[0];
function solKp(s) { const t = (s || "").trim(); const b = t.startsWith("[") ? Uint8Array.from(JSON.parse(t)) : require("bs58").decode(t); return Keypair.fromSecretKey(b); }
async function confirmSig(conn, sig) { for (let i = 0; i < 45; i++) { const st = (await conn.getSignatureStatuses([sig])).value[0]; if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) { if (st.err) throw new Error("tx failed: " + JSON.stringify(st.err)); return; } await new Promise((r) => setTimeout(r, 1500)); } throw new Error("timeout " + sig); }

(async () => {
  const conn = new Connection(process.env.SOLANA_RPC, "confirmed");
  const owner = solKp(process.env.SOLANA_TREASURY_SECRET);
  const srcSeed = Buffer.from("6"); // Base source domain
  const feeAta = new PublicKey(process.env.CCTP_FEE_RECIPIENT_ATA);

  // The static (per-message-invariant) accounts of the receive vector.
  const addresses = [
    pda([Buffer.from("message_transmitter_authority"), TMM.toBytes()], MT),
    pda([Buffer.from("message_transmitter")], MT),
    TMM,
    SystemProgram.programId,
    pda([Buffer.from("token_messenger")], TMM),
    pda([Buffer.from("remote_token_messenger"), srcSeed], TMM),
    pda([Buffer.from("token_minter")], TMM),
    pda([Buffer.from("local_token"), USDC.toBytes()], TMM),
    pda([Buffer.from("token_pair"), srcSeed, REMOTE_USDC_BASE32], TMM),
    feeAta,
    ata(owner.publicKey, USDC),
    pda([Buffer.from("custody"), USDC.toBytes()], TMM),
    TOKEN_PROGRAM,
    pda([Buffer.from("__event_authority")], TMM),
    pda([Buffer.from("__event_authority")], MT),
    MT,
  ];

  const slot = await conn.getSlot("finalized");
  const [createIx, alt] = AddressLookupTableProgram.createLookupTable({ authority: owner.publicKey, payer: owner.publicKey, recentSlot: slot });
  const extendIx = AddressLookupTableProgram.extendLookupTable({ payer: owner.publicKey, authority: owner.publicKey, lookupTable: alt, addresses });

  const tx = new Transaction().add(createIx).add(extendIx);
  const { blockhash } = await conn.getLatestBlockhash();
  tx.recentBlockhash = blockhash; tx.feePayer = owner.publicKey; tx.sign(owner);
  const sig = await conn.sendRawTransaction(tx.serialize());
  await confirmSig(conn, sig);
  console.log("✅ ALT created + filled (" + addresses.length + " accounts). tx:", sig);
  console.log("\nCCTP_RECEIVE_ALT=" + alt.toBase58());
  console.log("\n-> add that line to wrapper/.env");
})().catch((e) => { console.error(e); process.exit(1); });
