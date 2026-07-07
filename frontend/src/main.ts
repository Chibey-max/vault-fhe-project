import {
  connectWallet,
  registerAgent,
  issueCredit,
  requestSpend,
  decryptBalance,
  getPolicyMeta,
  VAULT_ADDRESS,
} from "./vault-client";

const $ = (id: string) => document.getElementById(id) as HTMLElement;

function log(elId: string, msg: string, kind: "ok" | "err" | "" = "") {
  const el = $(elId);
  const line = document.createElement("div");
  if (kind) line.className = kind;
  line.textContent = msg;
  el.prepend(line);
}

// Show the configured address (or a loud warning) rather than a fake one.
$("contractAddrLabel").textContent = VAULT_ADDRESS ?? "NOT SET — see README";

let connectedAddress: string | null = null;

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
  try {
    connectedAddress = await connectWallet();
    ($("connectBtn") as HTMLButtonElement).textContent =
      connectedAddress.slice(0, 6) + "…" + connectedAddress.slice(-4);
  } catch (e: any) {
    alert(e.message ?? String(e));
  }
});

$("g-register").addEventListener("click", async () => {
  try {
    const agent = ($("g-agent") as HTMLInputElement).value.trim();
    const limit = ($("g-limit") as HTMLInputElement).value.trim();
    if (!agent || !limit) return log("g-log", "Enter an agent address and a limit first.", "err");
    log("g-log", `Encrypting limit and registering ${agent}…`);
    await registerAgent(agent, 24 * 60 * 60, BigInt(Math.round(Number(limit) * 1e6)));
    log("g-log", `Registered. Daily limit is now ciphertext on-chain.`, "ok");
  } catch (e: any) {
    log("g-log", e.message ?? String(e), "err");
  }
});

$("g-fundBtn").addEventListener("click", async () => {
  try {
    const agent = ($("g-agent") as HTMLInputElement).value.trim();
    const amount = ($("g-fund") as HTMLInputElement).value.trim();
    if (!agent || !amount) return log("g-log", "Enter an agent address and an amount first.", "err");
    log("g-log", `Encrypting credit and funding ${agent}…`);
    await issueCredit(agent, BigInt(Math.round(Number(amount) * 1e6)));
    log("g-log", `Funded. Balance is ciphertext on-chain.`, "ok");
  } catch (e: any) {
    log("g-log", e.message ?? String(e), "err");
  }
});

$("a-spend").addEventListener("click", async () => {
  try {
    const to = ($("a-to") as HTMLInputElement).value.trim();
    const amount = ($("a-amount") as HTMLInputElement).value.trim();
    if (!to || !amount) return log("a-log", "Enter a recipient and an amount first.", "err");
    log("a-log", `Encrypting spend request…`);
    await requestSpend(to, BigInt(Math.round(Number(amount) * 1e6)));
    log("a-log", `Submitted. Decrypting resulting balance…`);
    if (connectedAddress) {
      const bal = await decryptBalance(connectedAddress);
      log("a-log", `New balance (decrypted for you only): ${Number(bal) / 1e6}`, "ok");
    }
  } catch (e: any) {
    log("a-log", e.message ?? String(e), "err");
  }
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
