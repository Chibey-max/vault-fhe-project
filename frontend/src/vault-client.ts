import { BrowserProvider, Contract, getDefaultProvider, type Provider, type Signer } from "ethers";
// The bare "@zama-fhe/relayer-sdk" entry point resolves to the Node build.
// Browser/Vite apps must import the "/web" subpath instead.
import { createInstance, initSDK, SepoliaConfig, type FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import VAULT_ABI from "./ConfidentialAgentVault.abi.json";

/**
 * VAULT_ADDRESS must be set to the real deployed Sepolia address before
 * this app is usable. There is no fallback/mock address on purpose —
 * an unset address fails loudly instead of silently pointing at nothing.
 */
export const VAULT_ADDRESS = import.meta.env.VITE_VAULT_ADDRESS as string | undefined;

/** The block this exact contract was deployed at on Sepolia (see
 *  deployments/sepolia/ConfidentialAgentVault.json). Used as the start of
 *  the event query range — the contract cannot have emitted anything
 *  before this block, so it's always correct, unlike a guessed lookback
 *  window that silently misses older events. */
const DEPLOY_BLOCK = 11_201_420;

let fhevmInstance: FhevmInstance | null = null;
let provider: BrowserProvider | null = null;
let signer: Signer | null = null;

/** Set only after a real, explicit connect — lets a page refresh silently
 *  restore the session without ever prompting for a fresh permission grant
 *  the user hasn't actually revoked. */
const RECONNECT_KEY = "vault-wallet-connected";

async function finishConnect(eth: any): Promise<string> {
  provider = new BrowserProvider(eth);

  const network = await provider.getNetwork();
  if (network.chainId !== 11155111n) {
    try {
      await eth.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: "0xaa36a7" }], // 11155111 in hex
      });
    } catch (switchError: any) {
      // Chain not added to the wallet yet — add it, then switch.
      if (switchError.code === 4902) {
        await eth.request({
          method: "wallet_addEthereumChain",
          params: [
            {
              chainId: "0xaa36a7",
              chainName: "Sepolia",
              nativeCurrency: { name: "Sepolia ETH", symbol: "ETH", decimals: 18 },
              rpcUrls: ["https://rpc.sepolia.org"],
              blockExplorerUrls: ["https://sepolia.etherscan.io"],
            },
          ],
        });
      } else {
        throw new Error("Please switch MetaMask to the Sepolia network and try again.");
      }
    }
    // Re-create the provider — the underlying network changed.
    provider = new BrowserProvider(eth);
  }

  signer = await provider.getSigner();

  // The WASM module (TFHE + KMS) must be explicitly loaded before
  // createInstance can use it — skipping this is what causes the
  // "__wbindgen_malloc is not a function" error.
  await initSDK();

  // SepoliaConfig ships Zama's known ACL / KMS / relayer addresses for
  // Sepolia so we don't hardcode infra addresses ourselves.
  fhevmInstance = await createInstance({
    ...SepoliaConfig,
    network: eth,
  });

  localStorage.setItem(RECONNECT_KEY, "1");
  return signer.getAddress();
}

export async function connectWallet(): Promise<string> {
  const eth = (window as any).ethereum;
  if (!eth) throw new Error("No injected wallet found (install MetaMask or similar).");

  // eth_requestAccounts prompts for permission if not already granted;
  // it resolves immediately (no popup) if the site is already authorized.
  await new BrowserProvider(eth).send("eth_requestAccounts", []);
  return finishConnect(eth);
}

/** Silently restores a previous session on page load -- reads eth_accounts
 *  (never prompts) and only proceeds if this site actually connected
 *  before AND the wallet still reports an authorized account. Returns null
 *  rather than throwing so callers can just skip showing the connected
 *  state instead of surfacing an error for what is a normal, expected case
 *  (no wallet installed, permission revoked, first-ever visit). */
export async function tryReconnectSilently(): Promise<string | null> {
  if (localStorage.getItem(RECONNECT_KEY) !== "1") return null;
  const eth = (window as any).ethereum;
  if (!eth) return null;
  try {
    const accounts: string[] = await eth.request({ method: "eth_accounts" });
    if (!accounts || accounts.length === 0) {
      localStorage.removeItem(RECONNECT_KEY);
      return null;
    }
    return await finishConnect(eth);
  } catch {
    return null;
  }
}

function requireReady() {
  if (!VAULT_ADDRESS) throw new Error("VITE_VAULT_ADDRESS is not set — deploy the contract first.");
  if (!signer || !fhevmInstance) throw new Error("Wallet not connected yet.");
}

function contract() {
  requireReady();
  return new Contract(VAULT_ADDRESS as string, VAULT_ABI, signer as Signer);
}

/** Encrypts a single uint64 amount for a given contract + sender. */
async function encryptAmount(amount: bigint, senderAddress: string) {
  requireReady();
  const input = fhevmInstance!.createEncryptedInput(VAULT_ADDRESS as string, senderAddress);
  input.add64(amount);
  return input.encrypt(); // { handles: bytes32[], inputProof: bytes }
}

export async function registerAgent(agentAddress: string, windowSeconds: number, dailyLimit: bigint) {
  const c = contract();
  const senderAddress = await (signer as Signer).getAddress();
  const enc = await encryptAmount(dailyLimit, senderAddress);
  const tx = await c.registerAgent(agentAddress, windowSeconds, enc.handles[0], enc.inputProof);
  return tx.wait();
}

export async function issueCredit(toAddress: string, amount: bigint) {
  const c = contract();
  const senderAddress = await (signer as Signer).getAddress();
  const enc = await encryptAmount(amount, senderAddress);
  const tx = await c.issueCredit(toAddress, enc.handles[0], enc.inputProof);
  return tx.wait();
}

export async function requestSpend(toAddress: string, amount: bigint) {
  const c = contract();
  const senderAddress = await (signer as Signer).getAddress();
  const enc = await encryptAmount(amount, senderAddress);
  const tx = await c.requestSpend(toAddress, enc.handles[0], enc.inputProof);
  return tx.wait();
}

/** Decrypts an address's confidential balance — only succeeds if the
 *  connected signer has ACL permission on that ciphertext handle. */
export async function decryptBalance(account: string): Promise<bigint> {
  const c = contract();
  const handle: `0x${string}` = await c.balanceOf(account);
  return userDecrypt(handle);
}

async function userDecrypt(handle: `0x${string}`): Promise<bigint> {
  requireReady();
  const keypair = fhevmInstance!.generateKeypair();
  const startTimestamp = Math.floor(Date.now() / 1000);
  const durationDays = 7;
  const contractAddresses = [VAULT_ADDRESS as string];

  const eip712 = fhevmInstance!.createEIP712(keypair.publicKey, contractAddresses, startTimestamp, durationDays);
  const signature = await (signer as Signer).signTypedData(
    eip712.domain,
    { UserDecryptRequestVerification: [...eip712.types.UserDecryptRequestVerification] },
    eip712.message,
  );

  const result = await fhevmInstance!.userDecrypt(
    [{ handle, contractAddress: VAULT_ADDRESS as string }],
    keypair.privateKey,
    keypair.publicKey,
    signature.replace("0x", ""),
    contractAddresses,
    await (signer as Signer).getAddress(),
    startTimestamp,
    durationDays,
  );

  return BigInt(result[handle] as bigint);
}

export function isWalletConnected() {
  return signer !== null;
}

export interface PolicyMeta {
  guardian: string;
  active: boolean;
  windowStart: bigint;
  windowLength: bigint;
  secondsRemaining: bigint;
}

/** Reads real, plaintext (non-secret) policy metadata for any address —
 *  no decryption needed, since guardian/active/window are never encrypted. */
export async function getPolicyMeta(agentAddress: string): Promise<PolicyMeta> {
  const c = contract();
  const [guardian, active, windowStart, windowLength] = await c.policyMeta(agentAddress);
  const secondsRemaining: bigint = await c.windowSecondsRemaining(agentAddress);
  return { guardian, active, windowStart, windowLength, secondsRemaining };
}

/** Lists every agent a guardian has registered, via the contract's own
 *  enumeration helper — no off-chain indexer needed. */
export async function getAgentsOf(guardianAddress: string): Promise<string[]> {
  const c = contract();
  return c.agentsOf(guardianAddress);
}

export interface VaultEvent {
  type:
    | "AgentRegistered"
    | "PolicyUpdated"
    | "AgentRevoked"
    | "AgentReactivated"
    | "CreditIssued"
    | "WindowReset"
    | "SpendAttempted";
  guardian?: string;
  agent?: string;
  to?: string;
  issuer?: string;
  blockNumber: number;
  txHash: string;
}

export interface EventsResult {
  events: VaultEvent[];
  /** The oldest block actually covered by the search -- lets the UI state
   *  honestly what was searched instead of implying "all history" when a
   *  provider's range cap silently limited how far back a query reached. */
  searchedFromBlock: number;
  searchedToBlock: number;
  /** True only if the search actually walked all the way back to the
   *  contract's deployment block -- i.e. this really is the full history,
   *  not just "however far one request happened to reach." */
  reachedDeployBlock: boolean;
}

const EVENT_NAMES: VaultEvent["type"][] = [
  "AgentRegistered",
  "PolicyUpdated",
  "AgentRevoked",
  "AgentReactivated",
  "CreditIssued",
  "WindowReset",
  "SpendAttempted",
];

// Kept comfortably under the tightest known real-world eth_getLogs range
// cap we've actually hit (Infura's public endpoint rejects anything over
// 10,000 blocks with a hard error) -- some providers silently truncate
// instead of erroring, so the fix here is to never ask for a range wide
// enough for that to matter, not to catch an exception that may not come.
const CHUNK_SIZE = 5_000;

/** Reads real historical events straight from the chain — no off-chain
 *  indexer, no cached/fake activity feed. Amounts are deliberately never
 *  part of any event (see the contract's SpendAttempted comment), so this
 *  feed can only ever show that something happened, never how much.
 *
 *  Walks backward from the current block in fixed-size chunks rather than
 *  issuing one query across the whole deploy-to-now range: a single large
 *  request can silently return an empty/partial result on some RPCs
 *  instead of throwing, which would otherwise look identical to "no
 *  events exist." Paging in chunks small enough to always succeed means an
 *  empty result is only ever reported once the search has actually walked
 *  all the way back to the deployment block. */
export async function getRecentEvents(limit = 25, minResults = 5): Promise<EventsResult> {
  const c = contract();
  const currentBlock = await (provider as BrowserProvider).getBlockNumber();

  let toBlock = currentBlock;
  let fromBlock = Math.max(DEPLOY_BLOCK, toBlock - CHUNK_SIZE + 1);
  const events: VaultEvent[] = [];
  let reachedDeployBlock = false;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const perEvent = await Promise.all(EVENT_NAMES.map((name) => c.queryFilter(c.filters[name](), fromBlock, toBlock)));
    perEvent.forEach((logs, i) => {
      for (const log of logs) {
        const args = (log as any).args ?? {};
        events.push({
          type: EVENT_NAMES[i],
          guardian: args.guardian,
          agent: args.agent,
          to: args.to,
          issuer: args.issuer,
          blockNumber: log.blockNumber,
          txHash: log.transactionHash,
        });
      }
    });

    if (fromBlock <= DEPLOY_BLOCK) {
      reachedDeployBlock = true;
      break;
    }
    if (events.length >= minResults) break; // found enough real events -- no need to page further back

    toBlock = fromBlock - 1;
    fromBlock = Math.max(DEPLOY_BLOCK, toBlock - CHUNK_SIZE + 1);
  }

  events.sort((a, b) => b.blockNumber - a.blockNumber);
  return {
    events: events.slice(0, limit),
    searchedFromBlock: fromBlock,
    searchedToBlock: currentBlock,
    reachedDeployBlock,
  };
}
