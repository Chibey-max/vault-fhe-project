import {
  connectWallet,
  tryReconnectSilently,
  registerAgent,
  issueCredit,
  requestSpend,
  decryptBalance,
  getPolicyMeta,
  getAgentsOf,
  getRecentEvents,
  VAULT_ADDRESS,
} from "./vault-client";

const $ = (id: string) => document.getElementById(id) as HTMLElement;

function log(elId: string, msg: string, kind: "ok" | "err" | "" = "") {
  const el = $(elId);
  el.querySelector(".empty")?.remove();
  const line = document.createElement("div");
  if (kind) line.className = kind;
  line.textContent = msg;
  el.prepend(line);
}

/** Real loading feedback for anything that waits on a Sepolia transaction or
 *  an RPC round-trip — without it, a 15-30s confirmation looks like nothing
 *  is happening at all. Disables the button and shows a spinner for the
 *  duration, always restoring it afterward, success or failure. */
async function withBusy(buttonId: string, busyLabel: string, fn: () => Promise<void>) {
  const btn = $(buttonId) as HTMLButtonElement;
  const originalText = btn.textContent;
  btn.disabled = true;
  btn.classList.add("is-busy");
  btn.textContent = busyLabel;
  try {
    await fn();
  } finally {
    btn.disabled = false;
    btn.classList.remove("is-busy");
    btn.textContent = originalText;
  }
}

// Show the configured address (or a loud warning) rather than a fake one.
$("contractAddrLabel").textContent = VAULT_ADDRESS ?? "NOT SET — see README";

let connectedAddress: string | null = null;

function markConnected(address: string) {
  connectedAddress = address;
  const btn = $("connectBtn") as HTMLButtonElement;
  btn.classList.add("wallet-connected");
  btn.innerHTML = `<span class="wallet-dot"></span>${address.slice(0, 6)}…${address.slice(-4)}`;
  ($("heroTryBtn") as HTMLButtonElement).textContent = "Jump to live tools ↓";
}

// Silently restore a previous session on load -- no prompt, no popup; just
// skips straight past if there's nothing to restore (first visit, no
// wallet, or the user revoked access since the last visit).
tryReconnectSilently().then((address) => {
  if (address) markConnected(address);
});

// THEME TOGGLE — persists the explicit choice; the inline head script already
// applied the initial theme (localStorage, else system preference) before paint.
$("themeToggle").addEventListener("click", () => {
  const current = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
  const next = current === "light" ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", next);
  localStorage.setItem("vault-theme", next);
});

// SCROLL REVEAL — one IntersectionObserver drives every .reveal /
// .reveal-group section; each target reveals once, the first time it enters view.
if ("IntersectionObserver" in window) {
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          io.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.15, rootMargin: "0px 0px -40px 0px" },
  );
  document.querySelectorAll(".reveal, .reveal-group").forEach((el) => io.observe(el));
}

// HERO — animates in on load rather than on scroll, since it starts in view.
requestAnimationFrame(() => requestAnimationFrame(() => $("hero").classList.add("is-visible")));

$("connectBtn").addEventListener("click", async () => {
  const btn = $("connectBtn") as HTMLButtonElement;
  const originalText = btn.textContent;
  btn.disabled = true;
  btn.classList.add("is-busy");
  btn.textContent = "Connecting…";
  try {
    const address = await connectWallet();
    markConnected(address);
  } catch (e: any) {
    alert(e.message ?? String(e));
    btn.textContent = originalText;
  } finally {
    btn.disabled = false;
    btn.classList.remove("is-busy");
  }
});

$("g-register").addEventListener("click", async () => {
  if (!connectedAddress) return log("g-log", "Connect a wallet first.", "err");
  const agent = ($("g-agent") as HTMLInputElement).value.trim();
  const limit = ($("g-limit") as HTMLInputElement).value.trim();
  if (!agent || !limit) return log("g-log", "Enter an agent address and a limit first.", "err");
  await withBusy("g-register", "Confirm in wallet…", async () => {
    try {
      log("g-log", `Encrypting limit and registering ${agent}…`);
      await registerAgent(agent, 24 * 60 * 60, BigInt(Math.round(Number(limit) * 1e6)));
      log("g-log", `Registered. Daily limit is now ciphertext on-chain.`, "ok");
    } catch (e: any) {
      log("g-log", e.message ?? String(e), "err");
    }
  });
});

$("g-fundBtn").addEventListener("click", async () => {
  if (!connectedAddress) return log("g-log", "Connect a wallet first.", "err");
  const agent = ($("g-agent") as HTMLInputElement).value.trim();
  const amount = ($("g-fund") as HTMLInputElement).value.trim();
  if (!agent || !amount) return log("g-log", "Enter an agent address and an amount first.", "err");
  await withBusy("g-fundBtn", "Confirm in wallet…", async () => {
    try {
      log("g-log", `Encrypting credit and funding ${agent}…`);
      await issueCredit(agent, BigInt(Math.round(Number(amount) * 1e6)));
      log("g-log", `Funded. Balance is ciphertext on-chain.`, "ok");
    } catch (e: any) {
      log("g-log", e.message ?? String(e), "err");
    }
  });
});

$("a-spend").addEventListener("click", async () => {
  if (!connectedAddress) return log("a-log", "Connect a wallet first.", "err");
  const to = ($("a-to") as HTMLInputElement).value.trim();
  const amount = ($("a-amount") as HTMLInputElement).value.trim();
  if (!to || !amount) return log("a-log", "Enter a recipient and an amount first.", "err");
  await withBusy("a-spend", "Confirm in wallet…", async () => {
    try {
      log("a-log", `Encrypting spend request…`);
      await requestSpend(to, BigInt(Math.round(Number(amount) * 1e6)));
      log("a-log", `Submitted. Decrypting resulting balance…`);
      const bal = await decryptBalance(connectedAddress as string);
      log("a-log", `New balance (decrypted for you only): ${Number(bal) / 1e6}`, "ok");
    } catch (e: any) {
      log("a-log", e.message ?? String(e), "err");
    }
  });
});

$("checkBtn").addEventListener("click", async () => {
  const verdict = $("verdictBox");
  if (!connectedAddress) {
    verdict.className = "verdict";
    verdict.innerHTML = `<span class="badge">—</span> Connect a wallet first.`;
    return;
  }
  const addr = ($("checkAddr") as HTMLInputElement).value.trim();
  if (!addr) {
    verdict.className = "verdict";
    verdict.innerHTML = `<span class="badge">—</span> Enter an agent address to inspect.`;
    return;
  }
  await withBusy("checkBtn", "Reading…", async () => {
    try {
      const meta = await getPolicyMeta(addr);
      if (meta.guardian === "0x0000000000000000000000000000000000000000") {
        verdict.className = "verdict blocked";
        verdict.innerHTML = `<span class="badge">NOT REGISTERED</span> This address has no guardian/policy on-chain.`;
        return;
      }
      const status = meta.active ? "ACTIVE" : "REVOKED";
      verdict.className = meta.active ? "verdict allowed" : "verdict blocked";
      verdict.innerHTML = `<span class="badge">${status}</span> Guardian: ${meta.guardian.slice(0, 6)}…${meta.guardian.slice(-4)} · Window: ${meta.windowLength}s · Resets in: ${meta.secondsRemaining}s`;
    } catch (e: any) {
      verdict.className = "verdict blocked";
      verdict.innerHTML = `<span class="badge">ERROR</span> ${e.message ?? String(e)}`;
    }
  });
});

$("decryptBtn").addEventListener("click", async () => {
  const box = $("decryptBox");
  if (!connectedAddress) {
    box.className = "verdict";
    box.innerHTML = `<span class="badge">—</span> Connect a wallet first.`;
    return;
  }
  const addr = ($("decryptAddr") as HTMLInputElement).value.trim();
  if (!addr) {
    box.className = "verdict";
    box.innerHTML = `<span class="badge">—</span> Enter an address to decrypt.`;
    return;
  }
  await withBusy("decryptBtn", "Sign to decrypt…", async () => {
    try {
      const bal = await decryptBalance(addr);
      box.className = "verdict allowed";
      box.innerHTML = `<span class="badge">DECRYPTED</span> Confidential balance: ${Number(bal) / 1e6}`;
    } catch (e: any) {
      box.className = "verdict blocked";
      box.innerHTML = `<span class="badge">NOT AUTHORIZED</span> ${e.message ?? String(e)}`;
    }
  });
});

$("loadAgentsBtn").addEventListener("click", async () => {
  if (!connectedAddress) return log("agents-list", "Connect a wallet first.", "err");
  await withBusy("loadAgentsBtn", "Reading…", async () => {
    try {
      log("agents-list", "Reading agentsOf(you) on-chain…");
      const agents = await getAgentsOf(connectedAddress as string);
      if (agents.length === 0) return log("agents-list", "No agents registered by this wallet yet.");
      for (const agent of agents) {
        const meta = await getPolicyMeta(agent);
        const status = meta.active ? "ACTIVE" : "REVOKED";
        log(
          "agents-list",
          `${agent} — ${status} · window ${meta.windowLength}s · resets in ${meta.secondsRemaining}s`,
          meta.active ? "ok" : "err",
        );
      }
    } catch (e: any) {
      log("agents-list", e.message ?? String(e), "err");
    }
  });
});

$("loadActivityBtn").addEventListener("click", async () => {
  if (!connectedAddress) return log("activity-list", "Connect a wallet first.", "err");
  await withBusy("loadActivityBtn", "Reading…", async () => {
    try {
      log("activity-list", "Reading recent events on-chain…");
      const { events, searchedFromBlock, searchedToBlock, reachedDeployBlock } = await getRecentEvents(25);
      if (events.length === 0) {
        const range = `blocks ${searchedFromBlock}–${searchedToBlock}`;
        const coverage = reachedDeployBlock ? "the full contract history" : range;
        return log("activity-list", `No events found. Searched ${coverage} (${range}).`);
      }
      for (const e of events) {
        const who = e.agent ?? e.guardian ?? e.to ?? "";
        log("activity-list", `#${e.blockNumber} ${e.type} — ${who.slice(0, 10)}… (tx ${e.txHash.slice(0, 10)}…)`);
      }
    } catch (e: any) {
      log("activity-list", e.message ?? String(e), "err");
    }
  });
});
