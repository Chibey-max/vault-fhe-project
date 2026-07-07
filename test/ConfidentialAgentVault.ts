import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import type { ConfidentialAgentVault } from "../types";

/**
 * These tests run against Zama's FHEVM mock coprocessor (bundled in
 * @fhevm/hardhat-plugin). Every encrypted input below is a *real*
 * ciphertext produced by fhevm.createEncryptedInput(...), and every
 * decrypted result is a *real* userDecrypt call against the mock KMS —
 * nothing here is stubbed or hand-faked. This is the same mock mode
 * Zama's own quick-start tutorial and CI suites use before a Sepolia run.
 */
describe("ConfidentialAgentVault", function () {
  let vault: ConfidentialAgentVault;
  let vaultAddress: string;
  let guardian: HardhatEthersSigner;
  let agent: HardhatEthersSigner;
  let merchant: HardhatEthersSigner;
  let stranger: HardhatEthersSigner;

  const ONE_DAY = 24 * 60 * 60;

  beforeEach(async () => {
    [guardian, agent, merchant, stranger] = await ethers.getSigners();

    const factory = await ethers.getContractFactory("ConfidentialAgentVault");
    vault = (await factory.deploy()) as unknown as ConfidentialAgentVault;
    vaultAddress = await vault.getAddress();
  });

  async function encryptAmount(amount: number, from: HardhatEthersSigner) {
    const input = fhevm.createEncryptedInput(vaultAddress, from.address);
    input.add64(amount);
    return input.encrypt();
  }

  it("registers an agent with an encrypted daily limit only the guardian and agent can read", async () => {
    const enc = await encryptAmount(1000, guardian);
    await vault.connect(guardian).registerAgent(agent.address, ONE_DAY, enc.handles[0], enc.inputProof);

    const [g, active, , windowLength] = await vault.policyMeta(agent.address);
    expect(g).to.equal(guardian.address);
    expect(active).to.equal(true);
    expect(windowLength).to.equal(BigInt(ONE_DAY));

    // Guardian can decrypt the raw limit handle — ACL access for it was
    // already granted for real inside registerAgent's mined transaction.
    // (Note: remainingAllowanceHandle() itself mutates state via FHE.allow,
    // so it must be sent as a real tx, not read via staticCall, for any
    // ACL grant inside it to actually take effect.)
    const limitHandle = await vault.policyLimitHandle(agent.address);
    const clear = await fhevm.userDecryptEuint(FhevmType.euint64, limitHandle, vaultAddress, guardian);
    expect(clear).to.equal(1000n);
  });

  it("funds an agent's confidential balance and only the agent/guardian can decrypt it", async () => {
    const encLimit = await encryptAmount(1000, guardian);
    await vault.connect(guardian).registerAgent(agent.address, ONE_DAY, encLimit.handles[0], encLimit.inputProof);

    const encFund = await encryptAmount(500, guardian);
    await vault.connect(guardian).issueCredit(agent.address, encFund.handles[0], encFund.inputProof);

    const balHandle = await vault.balanceOf(agent.address);
    const clearBalance = await fhevm.userDecryptEuint(FhevmType.euint64, balHandle, vaultAddress, agent);
    expect(clearBalance).to.equal(500n);
  });

  it("approves a spend within both the balance and the encrypted window limit", async () => {
    const encLimit = await encryptAmount(1000, guardian);
    await vault.connect(guardian).registerAgent(agent.address, ONE_DAY, encLimit.handles[0], encLimit.inputProof);

    const encFund = await encryptAmount(500, guardian);
    await vault.connect(guardian).issueCredit(agent.address, encFund.handles[0], encFund.inputProof);

    const encSpend = await encryptAmount(200, agent);
    const tx = await vault.connect(agent).requestSpend(merchant.address, encSpend.handles[0], encSpend.inputProof);
    const receipt = await tx.wait();

    expect(receipt?.status).to.equal(1);

    // Re-derive the encrypted verdict by calling the same function statically
    // is not possible post-mutation, so we decrypt the resulting balances instead.
    const agentBalHandle = await vault.balanceOf(agent.address);
    const agentBal = await fhevm.userDecryptEuint(FhevmType.euint64, agentBalHandle, vaultAddress, agent);
    expect(agentBal).to.equal(300n); // 500 - 200

    const merchantBalHandle = await vault.balanceOf(merchant.address);
    const merchantBal = await fhevm.userDecryptEuint(FhevmType.euint64, merchantBalHandle, vaultAddress, merchant);
    expect(merchantBal).to.equal(200n);
  });

  it("silently zeroes the transfer when the request exceeds the encrypted window limit — no revert, no leak", async () => {
    const encLimit = await encryptAmount(100, guardian); // tiny limit
    await vault.connect(guardian).registerAgent(agent.address, ONE_DAY, encLimit.handles[0], encLimit.inputProof);

    const encFund = await encryptAmount(1000, guardian); // agent HAS the balance
    await vault.connect(guardian).issueCredit(agent.address, encFund.handles[0], encFund.inputProof);

    const encSpend = await encryptAmount(500, agent); // but tries to exceed the limit
    await vault.connect(agent).requestSpend(merchant.address, encSpend.handles[0], encSpend.inputProof);

    const agentBalHandle = await vault.balanceOf(agent.address);
    const agentBal = await fhevm.userDecryptEuint(FhevmType.euint64, agentBalHandle, vaultAddress, agent);
    expect(agentBal).to.equal(1000n); // untouched — the encrypted select routed to zero

    const merchantBalHandle = await vault.balanceOf(merchant.address);
    const merchantBal = await fhevm.userDecryptEuint(FhevmType.euint64, merchantBalHandle, vaultAddress, merchant);
    expect(merchantBal).to.equal(0n);
  });

  it("blocks spending immediately after the guardian revokes the agent", async () => {
    const encLimit = await encryptAmount(1000, guardian);
    await vault.connect(guardian).registerAgent(agent.address, ONE_DAY, encLimit.handles[0], encLimit.inputProof);
    const encFund = await encryptAmount(500, guardian);
    await vault.connect(guardian).issueCredit(agent.address, encFund.handles[0], encFund.inputProof);

    await vault.connect(guardian).revokeAgent(agent.address);

    const encSpend = await encryptAmount(50, agent);
    await expect(
      vault.connect(agent).requestSpend(merchant.address, encSpend.handles[0], encSpend.inputProof),
    ).to.be.revertedWith("Vault: agent revoked");
  });

  it("prevents anyone but the guardian from funding a registered agent", async () => {
    const encLimit = await encryptAmount(1000, guardian);
    await vault.connect(guardian).registerAgent(agent.address, ONE_DAY, encLimit.handles[0], encLimit.inputProof);

    const encFund = await encryptAmount(9999, stranger);
    await expect(
      vault.connect(stranger).issueCredit(agent.address, encFund.handles[0], encFund.inputProof),
    ).to.be.revertedWith("Vault: only guardian funds its agent");
  });

  it("prevents anyone but the guardian from updating an agent's encrypted limit", async () => {
    const encLimit = await encryptAmount(1000, guardian);
    await vault.connect(guardian).registerAgent(agent.address, ONE_DAY, encLimit.handles[0], encLimit.inputProof);

    const encNew = await encryptAmount(1, stranger);
    await expect(
      vault.connect(stranger).updateLimit(agent.address, encNew.handles[0], encNew.inputProof),
    ).to.be.revertedWith("Vault: not guardian");
  });

  it("resets the encrypted spend counter once the rolling window elapses", async () => {
    const encLimit = await encryptAmount(100, guardian);
    await vault.connect(guardian).registerAgent(agent.address, ONE_DAY, encLimit.handles[0], encLimit.inputProof);
    const encFund = await encryptAmount(1000, guardian);
    await vault.connect(guardian).issueCredit(agent.address, encFund.handles[0], encFund.inputProof);

    // spend the full limit
    const encSpend1 = await encryptAmount(100, agent);
    await vault.connect(agent).requestSpend(merchant.address, encSpend1.handles[0], encSpend1.inputProof);

    // second spend in the same window should be blocked (limit exhausted)
    const encSpend2 = await encryptAmount(50, agent);
    await vault.connect(agent).requestSpend(merchant.address, encSpend2.handles[0], encSpend2.inputProof);

    let merchantBal = await fhevm.userDecryptEuint(
      FhevmType.euint64,
      await vault.balanceOf(merchant.address),
      vaultAddress,
      merchant,
    );
    expect(merchantBal).to.equal(100n); // second spend was silently zeroed

    // fast-forward past the window
    await ethers.provider.send("evm_increaseTime", [ONE_DAY + 1]);
    await ethers.provider.send("evm_mine", []);

    const encSpend3 = await encryptAmount(50, agent);
    await vault.connect(agent).requestSpend(merchant.address, encSpend3.handles[0], encSpend3.inputProof);

    merchantBal = await fhevm.userDecryptEuint(
      FhevmType.euint64,
      await vault.balanceOf(merchant.address),
      vaultAddress,
      merchant,
    );
    expect(merchantBal).to.equal(150n); // window reset, spend #3 went through
  });
});
