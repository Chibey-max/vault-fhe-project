import type { DeployFunction } from "hardhat-deploy/types";
import type { HardhatRuntimeEnvironment } from "hardhat/types";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  const deployed = await deploy("ConfidentialAgentVault", {
    from: deployer,
    log: true,
  });

  console.log(`ConfidentialAgentVault deployed at: ${deployed.address}`);
};

export default func;
func.id = "deploy_confidential_agent_vault";
func.tags = ["ConfidentialAgentVault"];
