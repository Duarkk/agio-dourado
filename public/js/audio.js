/**
 * Sistema de Áudio — Ágio Dourado
 * Trata erros silenciosamente caso algum arquivo ainda não exista em /public/audio.
 */
(function () {
  const AUDIO_FILES = {
    compra: '/audio/compra.mp3',
    erro_esgotado: '/audio/erro_esgotado.mp3',
    remover_carrinho: '/audio/remover_carrinho.mp3',
    adicionar_carrinho: '/audio/adicionar_carrinho.mp3',
    notificacao_divina: '/audio/notificacao_divina.mp3',
    seta: '/audio/seta.mp3',
    hover: '/audio/hover.mp3',
    click: '/audio/click.mp3',
    musica_ambiente: '/audio/musica_ambiente.mp3',
    audio_mercante: '/audio/audio_mercante.mp4'
  };

  let sfxEnabled = true;
  let musicEnabled = true;
  let unlocked = false;
  let lastHoverAt = 0;
  let merchantGreetingPlayed = false;

  const sfxCache = {};
  let ambientMusic = null;
  let merchantGreetingAudio = null;

  function safeCreateAudio(src, loop = false, volume = 0.7) {
    try {
      const audio = new Audio(src);
      audio.loop = loop;
      audio.volume = volume;
      audio.preload = 'auto';
      audio.addEventListener('error', () => {});
      return audio;
    } catch (_) {
      return null;
    }
  }

  function initAudioObjects() {
    if (!ambientMusic) {
      ambientMusic = safeCreateAudio(AUDIO_FILES.musica_ambiente, true, 0.30);
    }
    for (const [key, src] of Object.entries(AUDIO_FILES)) {
      if (key === 'musica_ambiente' || key === 'audio_mercante') continue;
      if (!sfxCache[key]) {
        const vol = key === 'hover' ? 0.22 : key === 'click' ? 0.42 : 0.78;
        sfxCache[key] = safeCreateAudio(src, false, vol);
      }
    }
  }

  function playSfx(name) {
    if (!sfxEnabled) return;
    if (name === 'hover') {
      const now = Date.now();
      if (now - lastHoverAt < 95) return;
      lastHoverAt = now;
    }
    initAudioObjects();
    const base = sfxCache[name];
    if (!base) return;
    try {
      const clone = base.cloneNode();
      clone.volume = base.volume;
      clone.addEventListener('error', () => {});
      const p = clone.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) {}
  }

  function playMerchantGreetingOnce() {
    if (merchantGreetingPlayed) return;
    merchantGreetingPlayed = true;
    try {
      if (!merchantGreetingAudio) {
        merchantGreetingAudio = safeCreateAudio(AUDIO_FILES.audio_mercante, false, 0.85);
      }
      if (!merchantGreetingAudio) return;
      merchantGreetingAudio.currentTime = 0;
      const p = merchantGreetingAudio.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          // Se o navegador bloqueou antes de um gesto, permite tentar 1 vez no primeiro clique
          merchantGreetingPlayed = false;
        });
      }
    } catch (_) {}
  }

  function resetMerchantGreeting() {
    merchantGreetingPlayed = false;
    if (merchantGreetingAudio) {
      try {
        merchantGreetingAudio.pause();
        merchantGreetingAudio.currentTime = 0;
      } catch (_) {}
    }
  }

  function updateMusicState() {
    initAudioObjects();
    if (!ambientMusic) return;
    if (unlocked && musicEnabled) {
      try {
        const p = ambientMusic.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) {}
    } else {
      try {
        ambientMusic.pause();
      } catch (_) {}
    }
  }

  function unlock() {
    unlocked = true;
    initAudioObjects();
    updateMusicState();
  }

  function setSfxEnabled(val) {
    sfxEnabled = Boolean(val);
    try { localStorage.setItem('agio_sfx', sfxEnabled ? '1' : '0'); } catch (_) {}
  }

  function setMusicEnabled(val) {
    musicEnabled = Boolean(val);
    if (musicEnabled) unlocked = true;
    try { localStorage.setItem('agio_music', musicEnabled ? '1' : '0'); } catch (_) {}
    updateMusicState();
  }

  try {
    const savedSfx = localStorage.getItem('agio_sfx');
    if (savedSfx !== null) sfxEnabled = savedSfx === '1';
    const savedMusic = localStorage.getItem('agio_music');
    if (savedMusic !== null) musicEnabled = savedMusic === '1';
  } catch (_) {}

  document.addEventListener('click', (e) => {
    const target = e.target.closest('button, a, .tag-chip, .immersion-switch');
    if (target && !target.classList.contains('carousel-arrow')) {
      playSfx('click');
    }
  });

  document.addEventListener('mouseover', (e) => {
    const target = e.target.closest('.sfx-interactive, .item-card, .contract-card, .tag-chip');
    if (target && !target.contains(e.relatedTarget)) {
      playSfx('hover');
    }
  });

  window.AgioAudio = {
    unlock,
    playSfx,
    playMerchantGreetingOnce,
    resetMerchantGreeting,
    setSfxEnabled,
    setMusicEnabled,
    isSfxEnabled: () => sfxEnabled,
    isMusicEnabled: () => musicEnabled
  };
})();
