const RANGES = {
  "7d": {
    mrr: "$14,280",
    mrrDelta: "+11.2% vs prior 7d",
    activation: "66.8%",
    activationDelta: "+2.4 pts",
    latency: "104ms",
    latencyDelta: "-14ms faster",
    churn: "1.1%",
    churnDelta: "Improving",
  },
  "30d": {
    mrr: "$48,920",
    mrrDelta: "+18.4% vs prior period",
    activation: "64.2%",
    activationDelta: "+4.1 pts",
    latency: "112ms",
    latencyDelta: "-21ms faster",
    churn: "1.4%",
    churnDelta: "Stable",
  },
  "90d": {
    mrr: "$138,400",
    mrrDelta: "+46.9% QoQ",
    activation: "61.5%",
    activationDelta: "+7.8 pts",
    latency: "118ms",
    latencyDelta: "-34ms faster",
    churn: "1.6%",
    churnDelta: "Down 0.3 pts",
  },
};

document.querySelectorAll(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    const data = RANGES[btn.dataset.range] || RANGES["30d"];
    document.getElementById("val-mrr").textContent = data.mrr;
    document.getElementById("delta-mrr").textContent = data.mrrDelta;
    document.getElementById("val-activation").textContent = data.activation;
    document.getElementById("delta-activation").textContent = data.activationDelta;
    document.getElementById("val-latency").textContent = data.latency;
    document.getElementById("delta-latency").textContent = data.latencyDelta;
    document.getElementById("val-churn").textContent = data.churn;
    document.getElementById("delta-churn").textContent = data.churnDelta;
  });
});

document.querySelectorAll(".nav-item").forEach((item) => {
  item.addEventListener("click", () => {
    document.querySelectorAll(".nav-item").forEach((n) => n.classList.remove("active"));
    item.classList.add("active");
  });
});
