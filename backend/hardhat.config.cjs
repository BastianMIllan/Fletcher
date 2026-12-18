require("@nomicfoundation/hardhat-toolbox");
// Auto-load wrapper/.env if dotenv is installed (npm i). Optional — you can also export inline.
try {
  require("dotenv").config();
} catch {
  /* dotenv not installed — relying on already-exported env vars */
}

// The Robinhood deployer + worker/operator signer (0x-hex). DEPLOYER_PRIVATE_KEY kept as a legacy alias.
const RAW_PK = process.env.ROBINHOOD_PRIVATE_KEY || process.env.DEPLOYER_PRIVATE_KEY || "";
const PK = RAW_PK ? [RAW_PK.startsWith("0x") ? RAW_PK : `0x${RAW_PK}`] : [];
// Per-chain deployer keys for the multichain rollout — fall back to the shared key if a
// chain-specific one isn't set (an EVM address is chain-independent). Set BASE_PRIVATE_KEY /
// BSC_PRIVATE_KEY to isolate each chain's treasury.
const keyOr = (raw) => (raw ? [raw.startsWith("0x") ? raw : `0x${raw}`] : PK);
const BASE_PK = keyOr(process.env.BASE_PRIVATE_KEY);
const BSC_PK = keyOr(process.env.BSC_PRIVATE_KEY);

/** @type {import('hardhat/config').HardhatUserConfig} */
module.exports = {
  solidity: {
    version: "0.8.28",
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun" },
  },
  paths: {
    sources: "contracts",
    tests: "test",
    cache: "cache",
    artifacts: "artifacts",
  },
  networks: {
    // Dry-run forking, config-level (hardhat_reset mid-run loses the `chains` hardfork hints):
    //  - SIM_FORK_URL=<rpc>  fork ANY chain for the multichain simulations (scripts/sim-multichain.cjs);
    //    `chains` teaches hardhat the hardfork schedule of foreign chain ids (Base 8453, BSC 56) —
    //    without it, executing on a forked block fails with "No known hardfork … in chain id 8453".
    //  - FORK_RH=1           fork Robinhood Chain to rehearse deploys — zero real ETH spent.
    hardhat: process.env.SIM_FORK_URL
      ? {
          forking: { url: process.env.SIM_FORK_URL },
          chains: { 8453: { hardforkHistory: { cancun: 0 } }, 56: { hardforkHistory: { cancun: 0 } } },
        }
      : process.env.FORK_RH
        ? { forking: { url: process.env.ROBINHOOD_RPC || "https://rpc.mainnet.chain.robinhood.com" }, chainId: 4663 }
        : {},
    // Robinhood Chain MAINNET (the FLETCHER settlement chain). ETH gas, chainId 4663.
    // url + key come from .env (ROBINHOOD_RPC, ROBINHOOD_PRIVATE_KEY). Deploy with:
    //   npx hardhat run scripts/deploy.cjs --network robinhood
    robinhood: {
      url: process.env.ROBINHOOD_RPC || "https://rpc.mainnet.chain.robinhood.com",
      chainId: 4663,
      accounts: PK,
    },
    // ANVIL FORK of Robinhood Chain — the rehearsal target for the ack-verifier cutover
    // (scripts/deploy-ack-verifier.cjs FORK_RH=1). Hardhat's OWN fork engine cannot be used for
    // 4663: it ignores `networks.hardhat.chains` when executing on a forked block, so every
    // eth_call against the real MirrorCard dies with "No known hardfork … in chain with id 4663".
    // anvil auto-detects the hardfork schedule, so the rehearsal talks to it over JSON-RPC —
    // the same reason scripts/sim-anvil.cjs exists for Base/BSC. Start it first:
    //   anvil --fork-url $ROBINHOOD_RPC --port 8546 --chain-id 4663
    // (--chain-id is belt-and-braces: block.chainid is a field of the ack digest, so a fork that
    //  renumbered itself to anvil's default 31337 would rehearse a different domain separator.)
    robinhoodFork: {
      url: process.env.FORK_RPC || "http://127.0.0.1:8546",
      chainId: 4663,
    },
    // Robinhood testnet (chainId 46630) for a free dry-run before mainnet.
    robinhoodTestnet: {
      url: process.env.ROBINHOOD_TESTNET_RPC || "https://rpc.testnet.chain.robinhood.com",
      chainId: 46630,
      accounts: PK,
    },
    // MULTICHAIN — Base mainnet (chainId 8453, ETH gas, 6-dec USDC). Deploy with:
    //   npx hardhat run scripts/deploy.cjs --network base
    // (set USDC=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913, OWNER/TREASURY as desired).
    base: {
      url: process.env.BASE_RPC || "https://mainnet.base.org",
      chainId: 8453,
      accounts: BASE_PK,
    },
    // BSC mainnet (chainId 56, BNB gas, 18-dec USDT/USDC). Deploy with:
    //   npx hardhat run scripts/deploy.cjs --network bsc
    // (set USDC=<BSC USDT 0x55d3…7955 or USDC 0x8AC7…580d>).
    bsc: {
      url: process.env.BSC_RPC || "https://bsc-dataseed.binance.org",
      chainId: 56,
      accounts: BSC_PK,
    },
  },
  // Blockscout verification (robinhoodchain.blockscout.com). Verify with:
  //   npx hardhat verify --network robinhood <address> <constructor args>
  etherscan: {
    apiKey: {
      robinhood: "blockscout",
      base: process.env.BASESCAN_API_KEY || "",
      bsc: process.env.BSCSCAN_API_KEY || "",
    },
    customChains: [
      {
        network: "robinhood",
        chainId: 4663,
        urls: { apiURL: "https://robinhoodchain.blockscout.com/api", browserURL: "https://robinhoodchain.blockscout.com" },
      },
    ],
  },
};
