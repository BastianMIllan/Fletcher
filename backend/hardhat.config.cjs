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
    // Dry-run: fork Robinhood Chain locally (FORK_RH=1) to rehearse the deploy against real
    // chain state with a fake funded account — zero real ETH spent.
    hardhat: process.env.FORK_RH
      ? { forking: { url: process.env.ROBINHOOD_RPC || process.env.BASE_RPC || "https://rpc.mainnet.chain.robinhood.com" }, chainId: 4663 }
      : {},
    // Robinhood Chain MAINNET (the FLETCHER settlement chain). ETH gas, chainId 4663.
    // url + key come from .env (ROBINHOOD_RPC or BASE_RPC, BASE_PRIVATE_KEY). Deploy with:
    //   npx hardhat run scripts/deploy.cjs --network robinhood
    robinhood: {
      url: process.env.ROBINHOOD_RPC || process.env.BASE_RPC || "https://rpc.mainnet.chain.robinhood.com",
      chainId: 4663,
      accounts: PK,
    },
    // Robinhood testnet (chainId 46630) for a free dry-run before mainnet.
    robinhoodTestnet: {
      url: process.env.ROBINHOOD_TESTNET_RPC || "https://rpc.testnet.chain.robinhood.com",
      chainId: 46630,
      accounts: PK,
    },
  },
  // Blockscout verification (robinhoodchain.blockscout.com). Verify with:
  //   npx hardhat verify --network robinhood <address> <constructor args>
  etherscan: {
    apiKey: { robinhood: "blockscout" },
    customChains: [
      {
        network: "robinhood",
        chainId: 4663,
        urls: { apiURL: "https://robinhoodchain.blockscout.com/api", browserURL: "https://robinhoodchain.blockscout.com" },
      },
    ],
  },
};
