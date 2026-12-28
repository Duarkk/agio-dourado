/**
 * Efeito visual suave de Chuva de Moedas Douradas (Canvas)
 */
(function () {
  const canvas = document.getElementById('coins-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');

  let active = false;
  let rafId = null;
  let coins = [];

  function resize() {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
  }

  function createCoin(randomY = false) {
    const radius = 5 + Math.random() * 8;
    return {
      x: Math.random() * canvas.width,
      y: randomY ? Math.random() * canvas.height : -20 - Math.random() * 140,
      r: radius,
      speedY: 0.7 + Math.random() * 1.45,
      swayAmp: 0.4 + Math.random() * 0.9,
      swayFreq: 0.012 + Math.random() * 0.018,
      phase: Math.random() * Math.PI * 2,
      spin: Math.random() * Math.PI * 2,
      spinSpeed: 0.02 + Math.random() * 0.045,
      alpha: 0.3 + Math.random() * 0.48
    };
  }

  function initCoins() {
    const count = Math.min(42, Math.max(18, Math.floor(window.innerWidth / 38)));
    coins = Array.from({ length: count }, () => createCoin(true));
  }

  function drawCoin(c) {
    const scaleX = Math.max(0.18, Math.abs(Math.cos(c.spin)));
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.scale(scaleX, 1);
    ctx.globalAlpha = c.alpha;

    const grad = ctx.createRadialGradient(-c.r * 0.3, -c.r * 0.3, 1, 0, 0, c.r);
    grad.addColorStop(0, '#fff2ad');
    grad.addColorStop(0.5, '#d4af37');
    grad.addColorStop(1, '#7a5912');

    ctx.beginPath();
    ctx.arc(0, 0, c.r, 0, Math.PI * 2);
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.lineWidth = 1.2;
    ctx.strokeStyle = '#f9e48e';
    ctx.stroke();

    ctx.restore();
  }

  function loop() {
    if (!active) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    for (let i = 0; i < coins.length; i++) {
      const c = coins[i];
      c.y += c.speedY;
      c.phase += c.swayFreq;
      c.x += Math.sin(c.phase) * c.swayAmp;
      c.spin += c.spinSpeed;

      drawCoin(c);

      if (c.y - c.r > canvas.height + 10) {
        coins[i] = createCoin(false);
      }
    }

    rafId = requestAnimationFrame(loop);
  }

  function setEnabled(enabled) {
    active = Boolean(enabled);
    try { localStorage.setItem('agio_coins', active ? '1' : '0'); } catch (_) {}

    if (active) {
      resize();
      if (coins.length === 0) initCoins();
      canvas.classList.add('active');
      if (!rafId) loop();
    } else {
      canvas.classList.remove('active');
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  }

  window.addEventListener('resize', () => {
    resize();
    if (active) initCoins();
  });

  window.AgioCoins = {
    setEnabled,
    isEnabled: () => active
  };
})();
