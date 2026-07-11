require("@nomicfoundation/hardhat-toolbox");
// Auto-load wrapper/.env if dotenv is installed (npm i). Optional — you can also export inline.
try {
  require("dotenv").config();
} catch {
  /* dotenv not installed — relying on already-exported env vars */
}

// Accept either name for the deployer key (worker uses BASE_PRIVATE_KEY; frontend used DEPLOYER_PRIVATE_KEY).
const RAW_PK = process.env.BASE_PRIVATE_KEY || process.env.DEPLOYER_PRIVATE_KEY || "";
const PK = RAW_PK ? [RAW_PK.startsWith("0x") ? RAW_PK : `0x${RAW_PK}`] : [];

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
    // Dry-run: fork real Base mainnet locally (FORK_BASE=1) so we can rehearse the deploy
    // against the REAL USDC/Wormhole state with a fake funded account — zero real ETH spent.
    hardhat: process.env.FORK_BASE
      ? { forking: { url: process.env.BASE_RPC || "https://mainnet.base.org" }, chainId: 8453 }
      : {},
    // Base MAINNET. url + key come from wrapper/.env (BASE_RPC, BASE_PRIVATE_KEY).
    base: {
      url: process.env.BASE_RPC || "https://mainnet.base.org",
      chainId: 8453,
      accounts: PK,
    },
  },
};
