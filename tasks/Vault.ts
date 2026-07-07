import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";
import { FhevmType } from "@fhevm/hardhat-plugin";

task("vault:address", "Prints the deployed ConfidentialAgentVault address").setAction(async (_args, hre) => {
  const deployment = await hre.deployments.get("ConfidentialAgentVault");
  console.log("ConfidentialAgentVault:", deployment.address);
});

task("vault:register", "Guardian registers an agent with an encrypted daily limit")
  .addParam("agent", "Agent address")
  .addParam("limit", "Daily spend limit (plaintext units, will be encrypted client-side)")
  .addOptionalParam("window", "Window length in seconds", "86400")
  .setAction(async (args: TaskArguments, hre) => {
    const { ethers, fhevm, deployments } = hre;
    await fhevm.initializeCLIApi();
    const [guardian] = await ethers.getSigners();
    const deployment = await deployments.get("ConfidentialAgentVault");
    const vault = await ethers.getContractAt("ConfidentialAgentVault", deployment.address);

    const input = fhevm.createEncryptedInput(deployment.address, guardian.address);
    input.add64(Number(args.limit));
    const enc = await input.encrypt();

    const tx = await vault
      .connect(guardian)
      .registerAgent(args.agent, Number(args.window), enc.handles[0], enc.inputProof);
    await tx.wait();
    console.log(`Registered agent ${args.agent} with encrypted daily limit. Tx: ${tx.hash}`);
  });

task("vault:fund", "Guardian issues encrypted credit to an address")
  .addParam("to", "Recipient address")
  .addParam("amount", "Amount to credit (plaintext units, encrypted client-side)")
  .setAction(async (args: TaskArguments, hre) => {
    const { ethers, fhevm, deployments } = hre;
    await fhevm.initializeCLIApi();
    const [guardian] = await ethers.getSigners();
    const deployment = await deployments.get("ConfidentialAgentVault");
    const vault = await ethers.getContractAt("ConfidentialAgentVault", deployment.address);

    const input = fhevm.createEncryptedInput(deployment.address, guardian.address);
    input.add64(Number(args.amount));
    const enc = await input.encrypt();

    const tx = await vault.connect(guardian).issueCredit(args.to, enc.handles[0], enc.inputProof);
    await tx.wait();
    console.log(`Credited ${args.to}. Tx: ${tx.hash}`);
  });

task("vault:spend", "Agent requests a confidential spend")
  .addParam("to", "Recipient address")
  .addParam("amount", "Amount to spend (plaintext units, encrypted client-side)")
  .addOptionalParam("signerIndex", "Index of the agent signer", "1")
  .setAction(async (args: TaskArguments, hre) => {
    const { ethers, fhevm, deployments } = hre;
    await fhevm.initializeCLIApi();
    const signers = await ethers.getSigners();
    const agent = signers[Number(args.signerIndex)];
    const deployment = await deployments.get("ConfidentialAgentVault");
    const vault = await ethers.getContractAt("ConfidentialAgentVault", deployment.address);

    const input = fhevm.createEncryptedInput(deployment.address, agent.address);
    input.add64(Number(args.amount));
    const enc = await input.encrypt();

    const tx = await vault.connect(agent).requestSpend(args.to, enc.handles[0], enc.inputProof);
    const receipt = await tx.wait();
    console.log(`Spend request submitted. Tx: ${tx.hash}, status: ${receipt?.status === 1 ? "mined" : "failed"}`);
    console.log("Decrypt the agent's new balance with: npx hardhat vault:balance --account <agent>");
  });

task("vault:balance", "Decrypts and prints an address's confidential balance (caller must have ACL access)")
  .addParam("account", "Address whose balance to read")
  .addOptionalParam("signerIndex", "Index of the signer performing the decrypt", "0")
  .setAction(async (args: TaskArguments, hre) => {
    const { ethers, fhevm, deployments } = hre;
    await fhevm.initializeCLIApi();
    const signers = await ethers.getSigners();
    const caller = signers[Number(args.signerIndex)];
    const deployment = await deployments.get("ConfidentialAgentVault");
    const vault = await ethers.getContractAt("ConfidentialAgentVault", deployment.address);

    const handle = await vault.balanceOf(args.account);
    const clear = await fhevm.userDecryptEuint(FhevmType.euint64, handle, deployment.address, caller);
    console.log(`Decrypted balance of ${args.account}: ${clear.toString()}`);
  });
