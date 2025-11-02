let coins = 0;
let autoRate = 0;
let minerCost = 10;

const coinsEl = document.getElementById('coins')!;
const rateEl  = document.getElementById('rate')!;
const mineBtn = document.getElementById('mineBtn')!;
const buyBtn  = document.getElementById('buyMinerBtn')!;

function render() {
  coinsEl.textContent = coins.toFixed(0);
  rateEl.textContent  = autoRate.toFixed(0);
  (buyBtn as HTMLButtonElement).textContent = `Buy Mini Miner (+1/sec) — Cost: ${minerCost}`;
  (buyBtn as HTMLButtonElement).disabled = coins < minerCost;
}

mineBtn.addEventListener('click', () => {
  coins += 1;
  render();
});

buyBtn.addEventListener('click', () => {
  if (coins >= minerCost) {
    coins -= minerCost;
    autoRate += 1;
    minerCost = Math.ceil(minerCost * 1.6);
    render();
  }
});

setInterval(() => {
  coins += autoRate;
  render();
}, 1000);

render();
