const solc = require("solc");
const fs = require("fs");
const path = require("path");

function findImports(importPath) {
  const candidates = [path.join(__dirname, "node_modules", importPath), path.join(__dirname, importPath)];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return { contents: fs.readFileSync(c, "utf8") };
    }
  }
  return { error: "File not found: " + importPath };
}

const source = fs.readFileSync(path.join(__dirname, "contracts", "ConfidentialAgentVault.sol"), "utf8");

const input = {
  language: "Solidity",
  sources: {
    "ConfidentialAgentVault.sol": { content: source },
  },
  settings: {
    evmVersion: "cancun",
    optimizer: { enabled: true, runs: 800 },
    outputSelection: {
      "*": { "*": ["abi", "evm.bytecode.object", "evm.gasEstimates"] },
    },
  },
};

const output = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));

let hasError = false;
if (output.errors) {
  for (const err of output.errors) {
    if (err.severity === "error") {
      hasError = true;
      console.log("ERROR:\n" + err.formattedMessage);
    } else {
      console.log("WARNING:\n" + err.formattedMessage);
    }
  }
}

if (!hasError) {
  const contract = output.contracts["ConfidentialAgentVault.sol"]["ConfidentialAgentVault"];
  const bytecodeSize = contract.evm.bytecode.object.length / 2;
  console.log("\n✅ COMPILED SUCCESSFULLY");
  console.log("Contract: ConfidentialAgentVault");
  console.log("Bytecode size:", bytecodeSize, "bytes");
  console.log("Number of public/external functions in ABI:", contract.abi.filter((f) => f.type === "function").length);
  console.log("\nABI function list:");
  contract.abi
    .filter((f) => f.type === "function")
    .forEach((f) => console.log(" -", f.name + "(" + f.inputs.map((i) => i.type).join(",") + ")"));
} else {
  process.exit(1);
}
