import { BrowserProvider, Contract, type Signer } from "ethers";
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

let fhevmInstance: FhevmInstance | null = null;
let provider: BrowserProvider | null = null;
let signer: Signer | null = null;

export async function connectWallet(): Promise<string> {
  const eth = (window as any).ethereum;
  if (!eth) throw new Error("No injected wallet found (install MetaMask or similar).");

  provider = new BrowserProvider(eth);
  await provider.send("eth_requestAccounts", []);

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

  return signer.getAddress();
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
