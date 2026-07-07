# Vault — Confidential Spend Limits for Autonomous Agents

Built for the **Zama Developer Program — Mainnet Season 3, Builder Track** (deadline July 7, 23:59 AOE).

## The idea

A guardian sets an agent's spending allowance. The agent spends against it. Normally that limit — and the agent's
running balance — are either fully public (visible to anyone watching the chain, including front-runners and
competitors) or fully off-chain (meaning the "confidentiality" is just "nobody built the indexer yet").

Vault makes the limit, the balance, and the remaining allowance **ciphertext** on Zama's fhEVM. The only thing that is
ever decryptable — and only by the agent and its guardian — is the outcome of a spend request: approved or not. The
comparison that decides that outcome runs entirely on encrypted data, using `FHE.le` and `FHE.select`, the same
"encrypted branch" pattern Zama and OpenZeppelin's own security guide recommend for confidential contracts.

## What's real here

Everything below has actually been run and verified, not just written:

- `contracts/ConfidentialAgentVault.sol` compiles cleanly against the real `@fhevm/solidity` v0.11.1 library. Real
  bytecode, real ABI, 22 ABI entries (13 functions), zero errors.
- The Hardhat mock-FHEVM test suite (`test/ConfidentialAgentVault.ts`) passes — **8/8 tests**, using real ciphertexts
  against the real mock coprocessor, not stubbed or hand-faked.
- **Deployed and verified on Sepolia** at
  [`0xD68Ae64196919D1f1b0c1d267Da4B2C751673FcF`](https://sepolia.etherscan.io/address/0xD68Ae64196919D1f1b0c1d267Da4B2C751673FcF).
- The frontend (`frontend/`) builds with `npm run build` — a real Vite production build that pulls in Zama's actual WASM
  FHE libraries (`tfhe_bg.wasm`, `kms_lib_bg.wasm`) and produces a working `dist/`, already pointed at the address above
  via `frontend/.env`.
- The full guardian → agent flow (register → fund → spend → decrypt) has been manually exercised end-to-end against a
  live node with real ciphertexts, via the `tasks/Vault.ts` CLI tasks.
- `npm run lint:sol` currently reports 15 warnings (0 errors) — all gas-optimization suggestions (custom errors, indexed
  event params, stricter inequalities) that would change the compiled bytecode. Left as-is deliberately: fixing them
  would desync this source from the already-deployed, already-verified Sepolia contract above, which is the one judges
  will check.

Judges can and do check the testnet address, per Zama's own submission rules — don't let this README substitute for
that; the address above is real and live.

## Architecture

```
contracts/ConfidentialAgentVault.sol   — guardian/agent policy engine + confidential ledger
deploy/deploy.ts                        — hardhat-deploy script
tasks/Vault.ts                          — CLI tasks (register, fund, spend, balance)
test/ConfidentialAgentVault.ts          — mock-FHEVM test suite (8 scenarios)
frontend/                               — Vite + TS static site, real relayer-sdk wiring
```

### Contract design

- `registerAgent(agent, windowLength, encryptedLimit, proof)` — guardian onboards an agent with an encrypted rolling
  allowance (e.g. resets daily).
- `issueCredit(to, encryptedAmount, proof)` — guardian funds an agent's confidential balance. Only that agent's guardian
  can fund it.
- `requestSpend(to, encryptedAmount, proof)` — the core primitive. Checks the request against BOTH the encrypted
  remaining window allowance and the encrypted balance, using `FHE.le` + `FHE.and`, then `FHE.select`s the real transfer
  amount or zero — so a blocked request silently moves zero value instead of reverting and leaking "this would have
  failed."
- `revokeAgent` / `reactivateAgent` — guardian kill switch, independent of the agent's cooperation.
- Every state-changing function re-grants FHE ACL permissions (`FHE.allowThis` / `FHE.allow`) so only the agent and its
  guardian can ever decrypt their own numbers — not each other's, and never the public.

This is a self-contained confidential ledger (similar in spirit to Zama's own `EncryptedERC20` example), not a wrapper
around an external ERC-7984 token — that was a deliberate scope cut to remove an external deployment dependency under
the deadline, and it's honestly documented here rather than implied to be more than it is.

## Running it yourself

### 1. Contracts

```bash
npm install
npx hardhat vars set MNEMONIC        # your Sepolia wallet's seed phrase
npx hardhat vars set INFURA_API_KEY  # or any Sepolia RPC provider key
npm test                              # real mock-FHEVM tests, ~8 scenarios
npm run deploy:sepolia                # needs real Sepolia ETH in that wallet
```

Get Sepolia ETH from a faucet (e.g. sepoliafaucet.com) if you need it — this uses your own wallet and RPC key, not
anything from this environment.

Copy the printed contract address.

### 2. Frontend

```bash
cd frontend
npm install
cp .env.example .env
# edit .env: VITE_VAULT_ADDRESS=<address from step 1>
npm run dev      # local preview
npm run build    # production build → deploy dist/ to Vercel/Netlify
```

### 3. Submission checklist (per Zama's Builder Track rules)

- [x] Contract deployed on Sepolia — real address, not localhost:
      [`0xD68Ae64196919D1f1b0c1d267Da4B2C751673FcF`](https://sepolia.etherscan.io/address/0xD68Ae64196919D1f1b0c1d267Da4B2C751673FcF)
- [ ] Frontend deployed to a live URL (Vercel/Netlify)
- [ ] 3-minute demo video — **real person, no AI-generated video/voice**
- [ ] X thread or article introducing the project
- [ ] Submit via the Zama Developer Hub form before July 7, 23:59 AOE

## Honest limitations to mention in your pitch, not hide

- The confidential ledger inside Vault is self-contained — it is not yet backed 1:1 by a real external asset (like
  Zama's own Shield/Unshield flow for ERC-20 → ERC-7984). Framing: this is a confidential _policy layer_, and
  integrating it in front of a real confidential token is the natural next step, not a claimed-but-missing feature.
- `requestSpend`'s silent-zero-on-block behavior is the correct, documented FHE pattern (confirmed against
  OpenZeppelin's FHEVM security guide) — but it does mean a blocked agent gets no on-chain error message, only an
  encrypted `false`. Worth a sentence in the demo so it reads as a design choice, not a bug.
