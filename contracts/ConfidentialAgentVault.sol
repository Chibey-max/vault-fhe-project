// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

import {FHE, euint64, ebool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title Vault — Confidential Spend-Limit Wallet for Autonomous Agents
/// @author Vault contributors
/// @notice A guardian issues an agent an encrypted, time-windowed spending
///         allowance and an encrypted credit balance. The agent can move
///         value to any recipient as long as the request clears BOTH checks
///         homomorphically, on-chain, with no plaintext amount, limit, or
///         balance ever appearing in calldata, storage, or events.
/// @dev Every arithmetic and comparison operation below runs on ciphertext
///      handles via the Zama fhEVM coprocessor (FHE.add/sub/le/and/select).
///      Nothing here is simulated or mocked — this is the exact
///      "encrypted-branch" pattern Zama/OpenZeppelin recommend for
///      confidential contracts: compute both outcomes, then FHE.select
///      the real one, so the code path never depends on secret data.
contract ConfidentialAgentVault is ZamaEthereumConfig {
    struct AgentPolicy {
        address guardian; // who set this agent's policy
        bool active; // guardian can pause an agent instantly
        euint64 periodLimit; // encrypted max spend per rolling window
        euint64 spentInPeriod; // encrypted running total in current window
        uint64 windowStart; // plaintext: WHEN the window began (not how much)
        uint64 windowLength; // plaintext: window duration in seconds
    }

    /// @dev Confidential credit ledger. Any address (agent or plain
    ///      recipient/merchant) can hold an encrypted balance here.
    mapping(address account => euint64 balance) private _balances;

    /// @dev One policy per agent address, set by that agent's guardian.
    mapping(address agent => AgentPolicy policy) private _policies;

    /// @dev Enumeration helper so a guardian's dashboard can list its agents
    ///      without needing an off-chain indexer.
    mapping(address guardian => address[] agents) private _agentsOf;

    /// @notice Emitted when a guardian onboards a new agent.
    /// @param guardian The address that registered the agent.
    /// @param agent The agent that was registered.
    /// @param windowLength The rolling allowance window, in seconds.
    event AgentRegistered(address indexed guardian, address indexed agent, uint64 windowLength);
    /// @notice Emitted when a guardian changes an agent's encrypted spend limit.
    /// @param guardian The agent's guardian.
    /// @param agent The agent whose limit changed.
    event PolicyUpdated(address indexed guardian, address indexed agent);
    /// @notice Emitted when a guardian pauses an agent's spending rights.
    /// @param guardian The agent's guardian.
    /// @param agent The agent that was revoked.
    event AgentRevoked(address indexed guardian, address indexed agent);
    /// @notice Emitted when a guardian restores a previously revoked agent.
    /// @param guardian The agent's guardian.
    /// @param agent The agent that was reactivated.
    event AgentReactivated(address indexed guardian, address indexed agent);
    /// @notice Emitted when any address's confidential balance is funded.
    /// @param issuer The address that funded the balance.
    /// @param to The address whose balance was credited.
    event CreditIssued(address indexed issuer, address indexed to);
    /// @notice Emitted when an agent's rolling spend window resets.
    /// @param agent The agent whose window reset.
    /// @param newWindowStart The timestamp the new window began.
    event WindowReset(address indexed agent, uint64 newWindowStart);
    /// @notice Emitted on every spend request, whether it clears or not.
    /// @dev Deliberately carries NO amount — only that an attempt happened.
    /// @param agent The agent that requested the spend.
    /// @param to The intended recipient.
    /// @param timestamp The block timestamp of the request.
    event SpendAttempted(address indexed agent, address indexed to, uint256 timestamp);

    modifier onlyGuardianOf(address agent) {
        require(_policies[agent].guardian == msg.sender, "Vault: not guardian");
        _;
    }

    // ---------------------------------------------------------------
    // Guardian actions
    // ---------------------------------------------------------------

    /// @notice A guardian onboards a new agent with an encrypted spend cap
    ///         that refills every `windowLength` seconds.
    /// @param agent The address to register as an agent.
    /// @param windowLength The rolling allowance window, in seconds.
    /// @param encryptedLimit The agent's encrypted per-window spend cap.
    /// @param inputProof Proof authenticating `encryptedLimit` for this contract and sender.
    function registerAgent(
        address agent,
        uint64 windowLength,
        externalEuint64 encryptedLimit,
        bytes calldata inputProof
    ) external {
        require(agent != address(0), "Vault: zero agent");
        require(_policies[agent].guardian == address(0), "Vault: already registered");
        require(windowLength > 0, "Vault: bad window");

        euint64 limit = FHE.fromExternal(encryptedLimit, inputProof);
        euint64 zero = FHE.asEuint64(0);

        _policies[agent] = AgentPolicy({
            guardian: msg.sender,
            active: true,
            periodLimit: limit,
            spentInPeriod: zero,
            windowStart: uint64(block.timestamp),
            windowLength: windowLength
        });
        _agentsOf[msg.sender].push(agent);

        _grantPolicyAccess(agent);

        emit AgentRegistered(msg.sender, agent, windowLength);
    }

    /// @notice Guardian raises or lowers an agent's encrypted allowance.
    ///         The new number is never revealed on-chain, only that it changed.
    /// @param agent The agent whose limit is being changed.
    /// @param encryptedNewLimit The agent's new encrypted per-window spend cap.
    /// @param inputProof Proof authenticating `encryptedNewLimit` for this contract and sender.
    function updateLimit(
        address agent,
        externalEuint64 encryptedNewLimit,
        bytes calldata inputProof
    ) external onlyGuardianOf(agent) {
        AgentPolicy storage p = _policies[agent];
        p.periodLimit = FHE.fromExternal(encryptedNewLimit, inputProof);
        _grantPolicyAccess(agent);
        emit PolicyUpdated(msg.sender, agent);
    }

    /// @notice Instantly pause an agent's spending rights (kill switch).
    /// @param agent The agent to revoke.
    function revokeAgent(address agent) external onlyGuardianOf(agent) {
        _policies[agent].active = false;
        emit AgentRevoked(msg.sender, agent);
    }

    /// @notice Restore a previously revoked agent.
    /// @param agent The agent to reactivate.
    function reactivateAgent(address agent) external onlyGuardianOf(agent) {
        _policies[agent].active = true;
        emit AgentReactivated(msg.sender, agent);
    }

    /// @notice Fund any address's confidential balance (agent or recipient).
    ///         If `to` is a registered agent, only its guardian may fund it —
    ///         so an agent's spendable balance always stays under guardian control.
    /// @param to The address whose confidential balance is credited.
    /// @param encryptedAmount The encrypted amount to credit.
    /// @param inputProof Proof authenticating `encryptedAmount` for this contract and sender.
    function issueCredit(address to, externalEuint64 encryptedAmount, bytes calldata inputProof) external {
        address guardianOfTo = _policies[to].guardian;
        if (guardianOfTo != address(0)) {
            require(msg.sender == guardianOfTo, "Vault: only guardian funds its agent");
        }

        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        _balances[to] = FHE.add(_balances[to], amount);

        FHE.allowThis(_balances[to]);
        FHE.allow(_balances[to], to);
        FHE.allow(_balances[to], msg.sender);

        emit CreditIssued(msg.sender, to);
    }

    // ---------------------------------------------------------------
    // Agent action
    // ---------------------------------------------------------------

    /// @notice The core primitive: an agent asks to move an encrypted amount
    ///         to `to`. The transfer only actually happens — homomorphically —
    ///         if it clears the agent's remaining encrypted window allowance
    ///         AND its encrypted balance. Only the resulting `allowed` flag
    ///         is ever decryptable, and only by the agent and its guardian.
    /// @param to The intended recipient of the spend.
    /// @param encryptedAmount The encrypted amount to spend.
    /// @param inputProof Proof authenticating `encryptedAmount` for this contract and sender.
    /// @return allowed An encrypted boolean the caller can userDecrypt off-chain.
    function requestSpend(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (ebool allowed) {
        AgentPolicy storage p = _policies[msg.sender];
        require(p.guardian != address(0), "Vault: not a registered agent");
        require(p.active, "Vault: agent revoked");
        require(to != address(0), "Vault: zero recipient");

        _rollWindowIfElapsed(msg.sender, p);

        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);

        euint64 remainingAllowance = FHE.sub(p.periodLimit, p.spentInPeriod);
        ebool withinLimit = FHE.le(amount, remainingAllowance);
        ebool sufficientBalance = FHE.le(amount, _balances[msg.sender]);
        allowed = FHE.and(withinLimit, sufficientBalance);

        euint64 transferAmount = FHE.select(allowed, amount, FHE.asEuint64(0));

        _balances[msg.sender] = FHE.sub(_balances[msg.sender], transferAmount);
        _balances[to] = FHE.add(_balances[to], transferAmount);
        p.spentInPeriod = FHE.add(p.spentInPeriod, transferAmount);

        // ACL: sender + guardian can read their own ledger state;
        // recipient can read only its own resulting balance.
        FHE.allowThis(_balances[msg.sender]);
        FHE.allow(_balances[msg.sender], msg.sender);
        FHE.allow(_balances[msg.sender], p.guardian);

        FHE.allowThis(_balances[to]);
        FHE.allow(_balances[to], to);

        FHE.allowThis(p.spentInPeriod);
        FHE.allow(p.spentInPeriod, msg.sender);
        FHE.allow(p.spentInPeriod, p.guardian);

        FHE.allowThis(allowed);
        FHE.allow(allowed, msg.sender);
        FHE.allow(allowed, p.guardian);

        emit SpendAttempted(msg.sender, to, block.timestamp);
    }

    // ---------------------------------------------------------------
    // Views (plaintext metadata only — never amounts)
    // ---------------------------------------------------------------

    /// @notice Returns the ciphertext handle for an address's confidential balance.
    /// @param account The address to look up.
    function balanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    /// @notice Returns the ciphertext handle for an agent's per-window spend limit.
    /// @param agent The agent to look up.
    function policyLimitHandle(address agent) external view returns (euint64) {
        return _policies[agent].periodLimit;
    }

    /// @notice Returns a fresh ciphertext handle for an agent's remaining allowance
    ///         in the current window (periodLimit minus spentInPeriod).
    /// @dev Not a view function: FHE.sub registers a fresh ciphertext handle
    ///      on-chain even for a "read", so it must run as a normal call.
    /// @param agent The agent to look up.
    function remainingAllowanceHandle(address agent) external returns (euint64) {
        AgentPolicy storage p = _policies[agent];
        euint64 remaining = FHE.sub(p.periodLimit, p.spentInPeriod);
        FHE.allowThis(remaining);
        FHE.allow(remaining, msg.sender);
        return remaining;
    }

    /// @notice Returns an agent's plaintext (non-secret) policy metadata.
    /// @param agent The agent to look up.
    /// @return guardian The agent's guardian address.
    /// @return active Whether the agent's spending rights are currently active.
    /// @return windowStart The timestamp the current rolling window began.
    /// @return windowLength The rolling window's duration, in seconds.
    function policyMeta(
        address agent
    ) external view returns (address guardian, bool active, uint64 windowStart, uint64 windowLength) {
        AgentPolicy storage p = _policies[agent];
        return (p.guardian, p.active, p.windowStart, p.windowLength);
    }

    /// @notice Lists every agent a guardian has registered.
    /// @param guardian The guardian to look up.
    function agentsOf(address guardian) external view returns (address[] memory) {
        return _agentsOf[guardian];
    }

    /// @notice Seconds remaining until an agent's rolling window resets.
    /// @param agent The agent to look up.
    function windowSecondsRemaining(address agent) external view returns (uint64) {
        AgentPolicy storage p = _policies[agent];
        uint64 elapsed = uint64(block.timestamp) - p.windowStart;
        if (elapsed >= p.windowLength) return 0;
        return p.windowLength - elapsed;
    }

    // ---------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------

    function _rollWindowIfElapsed(address agent, AgentPolicy storage p) internal {
        if (block.timestamp >= p.windowStart + p.windowLength) {
            p.windowStart = uint64(block.timestamp);
            p.spentInPeriod = FHE.asEuint64(0);
            FHE.allowThis(p.spentInPeriod);
            FHE.allow(p.spentInPeriod, agent);
            FHE.allow(p.spentInPeriod, p.guardian);
            emit WindowReset(agent, p.windowStart);
        }
    }

    function _grantPolicyAccess(address agent) internal {
        AgentPolicy storage p = _policies[agent];
        FHE.allowThis(p.periodLimit);
        FHE.allow(p.periodLimit, p.guardian);
        FHE.allow(p.periodLimit, agent);

        FHE.allowThis(p.spentInPeriod);
        FHE.allow(p.spentInPeriod, p.guardian);
        FHE.allow(p.spentInPeriod, agent);
    }
}
