(function () {
  const state = {
    user: null,
    tags: [],
    items: [],
    contracts: [],
    players: [],
    coupons: [],
    activityLogs: [],
    selectedTagIds: new Set(),
    searchQuery: '',
    adminItemSearch: '',
    sortOrder: 'asc',
    cart: [],
    activeCoupon: null, // { id, code, benefit_type, benefit_value, applies_to_all, tag_ids }
    sse: null,
    pendingAcceptContract: null
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  // ---------- IMAGE CROP / PREVIEW (create + edit) ----------
  let itemImageSlots = []; // { kind:'existing'|'new', originalUrl, displayUrl, file, crop:{x,y,zoom}, name, originalName }
  let itemImageObjectUrls = [];
  let inspectCarouselTimer = null;
  let shopCarouselTimers = [];

  function stopShopCarousels() {
    shopCarouselTimers.forEach(({ timer }) => { if (timer) clearInterval(timer); });
    shopCarouselTimers = [];
  }

  // Mantém os cards do carrossel exatamente com o mesmo tamanho dos cards do grid padrão.
  function updateShopCarouselCardWidths() {
    const container = $('#shop-sections');
    if (!container) return;
    const gap = 22;
    const narrow = window.matchMedia('(max-width: 900px)').matches;
    container.querySelectorAll('.carousel-track').forEach(track => {
      const width = track.clientWidth;
      if (!width) return;
      let cardWidth;
      if (narrow) {
        cardWidth = width;
      } else {
        const cols = Math.max(1, Math.min(5, Math.floor((width + gap) / (295 + gap))));
        cardWidth = (width - gap * (cols - 1)) / cols;
      }
      track.style.setProperty('--carousel-card-width', `${Math.max(180, cardWidth)}px`);
    });
  }

  function animateCarouselScroll(track, targetLeft, wrapper) {
    const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
    const target = Math.max(0, Math.min(maxScroll, targetLeft));
    const start = track.scrollLeft;
    const delta = target - start;
    if (Math.abs(delta) < 1) return;

    if (wrapper) {
      wrapper.classList.remove('is-sliding');
      void wrapper.offsetWidth;
      wrapper.classList.add('is-sliding');
      clearTimeout(wrapper._slideClearTimer);
      wrapper._slideClearTimer = setTimeout(() => wrapper.classList.remove('is-sliding'), 860);
    }

    if (track._slideRaf) { cancelAnimationFrame(track._slideRaf); track._slideRaf = null; }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      track.scrollLeft = target;
      return;
    }
    const duration = Math.min(900, Math.max(480, 460 + Math.abs(delta) * 0.28));
    const startedAt = performance.now();
    const ease = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const run = now => {
      if (!document.body.contains(track)) { track._slideRaf = null; return; }
      const progress = Math.min(1, (now - startedAt) / duration);
      track.scrollLeft = start + delta * ease(progress);
      if (progress < 1) {
        track._slideRaf = requestAnimationFrame(run);
      } else {
        track._slideRaf = null;
        track.scrollLeft = target;
      }
    };
    track._slideRaf = requestAnimationFrame(run);
  }

  function revokeItemObjectUrls() {
    itemImageObjectUrls.forEach(u => { try { URL.revokeObjectURL(u); } catch(_){} });
    itemImageObjectUrls = [];
  }

  function clearItemImagePreviews() {
    revokeItemObjectUrls();
    itemImageSlots = [];
    const grid = $('#item-image-preview-grid');
    if (grid) grid.innerHTML = '';
  }

  function getItemRatio() {
    return 9/16;
  }

  function getStageMetrics(stage, img, crop, ratio = getItemRatio()) {
    const rect = stage.getBoundingClientRect();
    const stageW = rect.width || stage.clientWidth || 1;
    const stageH = rect.height || Math.max(1, Math.round(stageW / ratio));
    const natW = img.naturalWidth || 1;
    const natH = img.naturalHeight || 1;
    const cover = Math.max(stageW / natW, stageH / natH);
    const baseW = natW * cover;
    const baseH = natH * cover;
    const zoom = Math.min(3, Math.max(1, Number(crop?.zoom) || 1));
    const scaledW = baseW * zoom;
    const scaledH = baseH * zoom;
    const maxX = Math.max(0, (scaledW - stageW) / 2);
    const maxY = Math.max(0, (scaledH - stageH) / 2);
    // x/y são normalizados (fração da largura/altura do palco) para o recorte
    // ser idêntico em qualquer tamanho de tela.
    const maxXFrac = maxX / stageW;
    const maxYFrac = maxY / stageH;
    return { stageW, stageH, baseW, baseH, zoom, maxX, maxY, maxXFrac, maxYFrac };
  }

  function clampCrop(stage, img, crop, ratio = getItemRatio()) {
    const m = getStageMetrics(stage, img, crop, ratio);
    return {
      x: Math.min(m.maxXFrac, Math.max(-m.maxXFrac, Number(crop?.x) || 0)),
      y: Math.min(m.maxYFrac, Math.max(-m.maxYFrac, Number(crop?.y) || 0)),
      zoom: m.zoom
    };
  }

  function applyCropToImage(stage, img, crop, ratio = getItemRatio()) {
    const safe = clampCrop(stage, img, crop, ratio);
    const m = getStageMetrics(stage, img, safe, ratio);
    const px = safe.x * m.stageW;
    const py = safe.y * m.stageH;
    img.style.width = m.baseW + 'px';
    img.style.height = m.baseH + 'px';
    img.style.transform = 'translate(calc(-50% + ' + px + 'px), calc(-50% + ' + py + 'px)) scale(' + safe.zoom + ')';
    return safe;
  }

  function renderItemImagePreviews() {
    const grid = $('#item-image-preview-grid');
    if (!grid) return;
    grid.innerHTML = '';
    const ratioClass = 'image-preview-portrait';
    itemImageSlots.forEach((slot, index) => {
      const src = slot.originalUrl;
      const label = slot.kind === 'new' ? 'Nova imagem' : 'Imagem atual';
      grid.insertAdjacentHTML('beforeend', 
        '<div class="item-preview-card" data-crop-index="' + index + '">' +
          '<div class="item-crop-heading">Imagem ' + (index + 1) + ' de ' + itemImageSlots.length + ' <span class="muted">(' + label + ')</span></div>' +
          '<div class="item-image-preview crop-stage ' + ratioClass + '" data-crop-stage>' +
            '<img src="' + escapeHtml(src) + '" alt="Recorte da imagem ' + (index + 1) + '" draggable="false" />' +
            '<span class="crop-guide" aria-hidden="true"></span>' +
          '</div>' +
          '<label class="crop-zoom-label">Ajustar zoom' +
            '<input type="range" min="1" max="3" step="0.01" value="' + Number(slot.crop?.zoom || 1) + '" data-crop-zoom="' + index + '" />' +
          '</label>' +
          '<div class="item-crop-actions">' +
            '<button type="button" class="btn btn-outline btn-sm crop-move-btn sfx-interactive" data-crop-move="-1" aria-label="Mover imagem para a esquerda" title="Mover para a esquerda"' + (index === 0 ? ' disabled' : '') + '>←</button>' +
            '<button type="button" class="btn btn-outline btn-sm crop-move-btn sfx-interactive" data-crop-move="1" aria-label="Mover imagem para a direita" title="Mover para a direita"' + (index === itemImageSlots.length - 1 ? ' disabled' : '') + '>→</button>' +
            '<button type="button" class="btn btn-outline btn-sm sfx-interactive" data-crop-remove="' + index + '">Remover</button>' +
            '<button type="button" class="btn btn-outline btn-sm sfx-interactive" data-crop-replace="' + index + '">Substituir</button>' +
          '</div>' +
          '<small class="muted item-crop-filename">' + escapeHtml(slot.name || ('imagem-' + (index + 1))) + ' - arraste para enquadrar</small>' +
          '<input type="file" accept="image/*" class="hidden" data-crop-replace-input="' + index + '" />' +
        '</div>');
    });

    grid.querySelectorAll('[data-crop-stage]').forEach(stage => {
      const card = stage.closest('[data-crop-index]');
      const index = Number(card.dataset.cropIndex);
      const img = stage.querySelector('img');
      let dragging = false, startX = 0, startY = 0, originX = 0, originY = 0;

      const paint = () => { if (img.naturalWidth) itemImageSlots[index].crop = applyCropToImage(stage, img, itemImageSlots[index].crop); };
      img.addEventListener('load', () => {
        if (!itemImageSlots[index].crop) itemImageSlots[index].crop = { x: 0, y: 0, zoom: 1 };
        itemImageSlots[index].crop = applyCropToImage(stage, img, itemImageSlots[index].crop);
        const zoomInput = card.querySelector('[data-crop-zoom]');
        if (zoomInput) zoomInput.value = String(itemImageSlots[index].crop.zoom);
      });
      if (img.complete && img.naturalWidth) img.dispatchEvent(new Event('load'));

      stage.addEventListener('pointerdown', e => {
        if (!img.naturalWidth) return;
        dragging = true; if (stage.setPointerCapture) stage.setPointerCapture(e.pointerId);
        startX = e.clientX; startY = e.clientY;
        originX = itemImageSlots[index].crop.x; originY = itemImageSlots[index].crop.y;
        stage.classList.add('is-dragging');
      });
      stage.addEventListener('pointermove', e => {
        if (!dragging) return;
        const rect = stage.getBoundingClientRect();
        const stageW = rect.width || 1;
        const stageH = rect.height || 1;
        itemImageSlots[index].crop.x = originX + (e.clientX - startX) / stageW;
        itemImageSlots[index].crop.y = originY + (e.clientY - startY) / stageH;
        itemImageSlots[index].crop = clampCrop(stage, img, itemImageSlots[index].crop);
        paint();
      });
      const stop = () => { dragging = false; stage.classList.remove('is-dragging'); };
      stage.addEventListener('pointerup', stop);
      stage.addEventListener('pointercancel', stop);
      stage.addEventListener('pointerleave', stop);

      card.querySelector('[data-crop-zoom]').addEventListener('input', e => {
        itemImageSlots[index].crop.zoom = Number(e.target.value);
        itemImageSlots[index].crop = clampCrop(stage, img, itemImageSlots[index].crop);
        paint();
      });
    });

    grid.querySelectorAll('[data-crop-move]').forEach(btn => {
      btn.addEventListener('click', () => {
        const card = btn.closest('[data-crop-index]');
        const i = Number(card?.dataset.cropIndex);
        const j = i + Number(btn.dataset.cropMove);
        if (!Number.isInteger(i) || j < 0 || j >= itemImageSlots.length) return;
        [itemImageSlots[i], itemImageSlots[j]] = [itemImageSlots[j], itemImageSlots[i]];
        renderItemImagePreviews();
      });
    });

    grid.querySelectorAll('[data-crop-remove]').forEach(btn => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.cropRemove);
        const removed = itemImageSlots.splice(i, 1)[0];
        if (removed && removed.kind === 'new' && removed.originalUrl && removed.originalUrl.startsWith('blob:')) {
          try { URL.revokeObjectURL(removed.originalUrl); } catch(_){}
        }
        renderItemImagePreviews();
      });
    });

    grid.querySelectorAll('[data-crop-replace]').forEach(btn => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.cropReplace);
        const inp = grid.querySelector('[data-crop-replace-input="' + i + '"]');
        if (inp) inp.click();
      });
    });

    grid.querySelectorAll('[data-crop-replace-input]').forEach(input => {
      input.addEventListener('change', () => {
        const file = input.files && input.files[0];
        const i = Number(input.dataset.cropReplaceInput);
        input.value = '';
        if (!file || !itemImageSlots[i]) return;
        if (file.type && !file.type.startsWith('image/')) {
          showToast('Apenas arquivos de imagem são permitidos.', 'error');
          return;
        }
        const url = URL.createObjectURL(file);
        itemImageObjectUrls.push(url);
        itemImageSlots[i] = {
          kind: 'new',
          originalUrl: url,
          displayUrl: '',
          file,
          crop: { x: 0, y: 0, zoom: 1 },
          name: file.name,
          originalName: file.name
        };
        renderItemImagePreviews();
      });
    });
  }

  function addFilesToItemSlots(files) {
    const rawList = Array.from(files || []);
    const list = rawList.filter(file => file && (!file.type || file.type.startsWith('image/')));
    if (list.length !== rawList.length) {
      showToast('Apenas arquivos de imagem são permitidos.', 'error');
    }
    if (list.length === 0) return;
    const remaining = Math.max(0, 3 - itemImageSlots.length);
    if (remaining === 0) {
      showToast('Cada item pode ter no maximo 3 imagens. Remova uma para adicionar outra.', 'error');
      return;
    }
    const toAdd = list.slice(0, remaining);
    if (list.length > remaining) showToast('Somente as primeiras imagens foram adicionadas (limite de 3).', 'error');
    toAdd.forEach(file => {
      const url = URL.createObjectURL(file);
      itemImageObjectUrls.push(url);
      itemImageSlots.push({
        kind: 'new',
        originalUrl: url,
        displayUrl: '',
        file,
        crop: { x: 0, y: 0, zoom: 1 },
        name: file.name,
        originalName: file.name
      });
    });
    renderItemImagePreviews();
  }

  function loadExistingItemSlots(item) {
    clearItemImagePreviews();
    const metas = Array.isArray(item?.images_meta) && item.images_meta.length
      ? item.images_meta
      : (Array.isArray(item?.images) ? item.images : (item?.image_url ? [item.image_url] : [])).map(u => ({ image_url: u, original_image_url: u, crop: null }));
    itemImageSlots = metas.slice(0, 3).map((m, idx) => ({
      kind: 'existing',
      originalUrl: m.original_image_url || m.image_url,
      displayUrl: m.image_url,
      file: null,
      crop: (m.crop && typeof m.crop === 'object')
        ? { x: Number(m.crop.x) || 0, y: Number(m.crop.y) || 0, zoom: Math.min(3, Math.max(1, Number(m.crop.zoom) || 1)) }
        : { x: 0, y: 0, zoom: 1 },
      name: 'Imagem ' + (idx + 1),
      originalName: 'imagem-' + (idx + 1)
    }));
    renderItemImagePreviews();
  }

  function loadImageForCrop(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      if (!src.startsWith('blob:') && !src.startsWith('data:')) img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Falha ao carregar imagem para recorte.'));
      img.src = src;
    });
  }

  async function renderCroppedImage(src, stage, cropInput, ratio, outW, outH) {
    const image = await loadImageForCrop(src);
    const stageRect = stage && stage.getBoundingClientRect ? stage.getBoundingClientRect() : null;
    const stageW = (stageRect && stageRect.width) || (stage && stage.clientWidth) || 300;
    const stageH = (stageRect && stageRect.height) || (stage && stage.clientHeight) || Math.round(stageW / ratio);
    const cover = Math.max(stageW / image.naturalWidth, stageH / image.naturalHeight);
    const baseW = image.naturalWidth * cover;
    const baseH = image.naturalHeight * cover;
    const crop = clampCrop(stage || { getBoundingClientRect: () => ({ width: stageW, height: stageH }) }, image, cropInput || { x: 0, y: 0, zoom: 1 }, ratio);
    const scaledW = baseW * crop.zoom;
    const scaledH = baseH * crop.zoom;
    const offsetX = crop.x * stageW;
    const offsetY = crop.y * stageH;
    const scaleOut = outW / stageW;
    const drawW = scaledW * scaleOut;
    const drawH = scaledH * scaleOut;
    const dx = (outW - drawW) / 2 + offsetX * scaleOut;
    const dy = (outH - drawH) / 2 + offsetY * scaleOut;

    const canvas = document.createElement('canvas');
    canvas.width = outW; canvas.height = outH;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#120809';
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(image, dx, dy, drawW, drawH);

    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    if (!blob) throw new Error('Falha ao gerar recorte da imagem.');
    return { blob, crop };
  }

  async function renderCroppedFileFromSlot(slot, index) {
    const stage = $('#item-image-preview-grid').querySelector('[data-crop-index="' + index + '"] [data-crop-stage]');
    const ratio = getItemRatio();
    const outW = 1200;
    const outH = Math.round(outW / ratio);
    const { blob, crop } = await renderCroppedImage(slot.originalUrl, stage, slot.crop, ratio, outW, outH);
    const safeName = (slot.originalName || slot.name || ('imagem-' + (index+1))).replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9-_]+/g, '-');
    return { file: new File([blob], safeName + '-crop.jpg', { type: 'image/jpeg' }), crop };
  }

  // ---------- CROP DO CONTRATO (capa do card em paisagem + modal em 9:16) ----------
  const CONTRACT_CARD_RATIO = 400 / 210;
  const CONTRACT_MODAL_RATIO = 9 / 16;
  const contractCrop = {
    originalUrl: '',
    file: null,
    kind: 'none',
    card: { x: 0, y: 0, zoom: 1 },
    modal: { x: 0, y: 0, zoom: 1 }
  };
  let contractCropObjectUrl = '';

  function contractStageEl(kind) { return document.querySelector('[data-contract-stage="' + kind + '"]'); }
  function contractRatio(kind) { return kind === 'card' ? CONTRACT_CARD_RATIO : CONTRACT_MODAL_RATIO; }
  function paintContractStage(kind) {
    const stage = contractStageEl(kind);
    const img = stage && stage.querySelector('img');
    if (!stage || !img || !img.naturalWidth) return;
    contractCrop[kind] = applyCropToImage(stage, img, contractCrop[kind], contractRatio(kind));
    const zoom = document.querySelector('[data-contract-zoom="' + kind + '"]');
    if (zoom) zoom.value = String(contractCrop[kind].zoom);
  }
  function showContractCropGrid(show) {
    const grid = $('#contract-image-previews');
    if (grid) grid.classList.toggle('hidden', !show);
  }
  function loadContractCropSource(url, opts = {}) {
    contractCrop.originalUrl = url || '';
    contractCrop.file = opts.file || null;
    contractCrop.kind = opts.kind || (url ? 'existing' : 'none');
    contractCrop.card = opts.card || { x: 0, y: 0, zoom: 1 };
    contractCrop.modal = opts.modal || { x: 0, y: 0, zoom: 1 };
    if (!url) { showContractCropGrid(false); return; }
    showContractCropGrid(true);
    ['card', 'modal'].forEach(kind => {
      const stage = contractStageEl(kind);
      const img = stage.querySelector('img');
      img.onload = () => paintContractStage(kind);
      img.src = url;
      if (img.complete && img.naturalWidth) paintContractStage(kind);
    });
  }
  function resetContractCrop() {
    if (contractCropObjectUrl) { try { URL.revokeObjectURL(contractCropObjectUrl); } catch(_){} contractCropObjectUrl = ''; }
    contractCrop.originalUrl = ''; contractCrop.file = null; contractCrop.kind = 'none';
    contractCrop.card = { x: 0, y: 0, zoom: 1 }; contractCrop.modal = { x: 0, y: 0, zoom: 1 };
    ['card', 'modal'].forEach(kind => { const s = contractStageEl(kind); const i = s && s.querySelector('img'); if (i) { i.onload = null; i.removeAttribute('src'); } });
    showContractCropGrid(false);
  }
  function bindContractCropStage(kind) {
    const stage = contractStageEl(kind);
    if (!stage) return;
    const img = stage.querySelector('img');
    const zoom = document.querySelector('[data-contract-zoom="' + kind + '"]');
    const ratio = contractRatio(kind);
    let dragging = false, startX = 0, startY = 0, originX = 0, originY = 0;
    stage.addEventListener('pointerdown', e => {
      if (!img.naturalWidth) return;
      dragging = true; if (stage.setPointerCapture) stage.setPointerCapture(e.pointerId);
      startX = e.clientX; startY = e.clientY; originX = contractCrop[kind].x; originY = contractCrop[kind].y;
      stage.classList.add('is-dragging');
    });
    stage.addEventListener('pointermove', e => {
      if (!dragging) return;
      const rect = stage.getBoundingClientRect();
      contractCrop[kind].x = originX + (e.clientX - startX) / (rect.width || 1);
      contractCrop[kind].y = originY + (e.clientY - startY) / (rect.height || 1);
      contractCrop[kind] = clampCrop(stage, img, contractCrop[kind], ratio);
      paintContractStage(kind);
    });
    const stop = () => { dragging = false; stage.classList.remove('is-dragging'); };
    stage.addEventListener('pointerup', stop);
    stage.addEventListener('pointercancel', stop);
    stage.addEventListener('pointerleave', stop);
    zoom.addEventListener('input', () => {
      contractCrop[kind].zoom = Number(zoom.value);
      contractCrop[kind] = clampCrop(stage, img, contractCrop[kind], ratio);
      paintContractStage(kind);
    });
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function formatMoney(value) {
    return `${Number(value || 0).toLocaleString('pt-BR', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    })} Rublos`;
  }

  async function api(url, options = {}) {
    const opts = { credentials: 'same-origin', ...options };
    if (opts.body && !(opts.body instanceof FormData) && typeof opts.body === 'object') {
      opts.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || 'Erro inesperado na comunicação com o servidor.');
      err.status = res.status;
      err.code = data.code;
      throw err;
    }
    return data;
  }

  function showToast(message, type = 'info', duration = 4200) {
    const container = $('#toast-container');
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateX(24px)';
      el.style.transition = 'all 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, duration);
  }

  function showDivineToast(title, message) {
    window.AgioAudio?.playSfx('notificacao_divina');
    const container = $('#toast-container');
    const el = document.createElement('div');
    el.className = 'toast toast-divine';
    el.innerHTML = `
      <div class="toast-divine-title">✦ ${escapeHtml(title)}</div>
      <div class="toast-divine-msg">${escapeHtml(message)}</div>
    `;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateX(24px)';
      el.style.transition = 'all 0.35s ease';
      setTimeout(() => el.remove(), 360);
    }, 6500);
  }

  function showBalanceChangeNotification(data) {
    const change = Number(data.change || 0);
    if (change === 0) {
      showDivineToast(data.title || 'O mercador atualizou seu saldo', data.message || '');
      return;
    }

    const isCredit = change > 0;
    const effectClass = isCredit ? 'balance-credit' : 'balance-debit';
    document.body.classList.remove('balance-credit', 'balance-debit');
    void document.body.offsetWidth;
    document.body.classList.add(effectClass);
    window.setTimeout(() => document.body.classList.remove(effectClass), 1700);

    window.AgioAudio?.playSfx(isCredit ? 'notificacao_divina' : 'erro_esgotado');
    const container = $('#toast-container');
    const el = document.createElement('div');
    el.className = `toast ${isCredit ? 'toast-balance-credit' : 'toast-balance-debit'}`;
    el.innerHTML = `
      <div class="toast-divine-title">${isCredit ? '✦ Rublos recebidos' : '⚠ Rublos retirados'}</div>
      <div class="toast-divine-msg">${escapeHtml(data.message || '')}</div>
    `;
    container.appendChild(el);
    window.setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateX(24px)';
      el.style.transition = 'all 0.35s ease';
      window.setTimeout(() => el.remove(), 360);
    }, 6500);
  }

  function openModal(id) {
    const m = document.getElementById(id);
    if (m) {
      m.classList.remove('hidden');
      document.documentElement.classList.add('modal-open');
    }
  }

  function closeModal(id) {
    const m = document.getElementById(id);
    if (m) {
      m.classList.add('hidden');
      if (!document.querySelector('.modal:not(.hidden)')) {
        document.documentElement.classList.remove('modal-open');
      }
    }
  }

  function saveCart() {
    try {
      const key = state.user ? `agio_cart_${state.user.id}` : 'agio_cart';
      localStorage.setItem(key, JSON.stringify(state.cart));
    } catch (_) {}
  }

  function loadCart() {
    try {
      const key = state.user ? `agio_cart_${state.user.id}` : 'agio_cart';
      const raw = localStorage.getItem(key);
      state.cart = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(state.cart)) state.cart = [];
    } catch (_) {
      state.cart = [];
    }
  }

  // ==================== CONTROLES DE IMERSÃO ====================
  function initImmersionControls() {
    const coinsCb = $('#toggle-coins');
    const uniqueGlowCb = $('#toggle-unique-glow');
    const sfxCb = $('#toggle-sfx');
    const musicCb = $('#toggle-music');

    const savedCoins = localStorage.getItem('agio_coins') === '1';
    coinsCb.checked = savedCoins;
    window.AgioCoins?.setEnabled(savedCoins);

    const applyUniqueGlow = (enabled) => {
      document.body.classList.toggle('hide-unique-glow', !enabled);
    };
    const savedUniqueGlow = localStorage.getItem('agio_unique_glow') !== '0';
    if (uniqueGlowCb) {
      uniqueGlowCb.checked = savedUniqueGlow;
      applyUniqueGlow(savedUniqueGlow);
      uniqueGlowCb.addEventListener('change', () => {
        localStorage.setItem('agio_unique_glow', uniqueGlowCb.checked ? '1' : '0');
        applyUniqueGlow(uniqueGlowCb.checked);
      });
    }

    sfxCb.checked = window.AgioAudio?.isSfxEnabled() ?? true;
    musicCb.checked = window.AgioAudio?.isMusicEnabled() ?? true;

    coinsCb.addEventListener('change', () => window.AgioCoins?.setEnabled(coinsCb.checked));
    sfxCb.addEventListener('change', () => window.AgioAudio?.setSfxEnabled(sfxCb.checked));
    musicCb.addEventListener('change', () => window.AgioAudio?.setMusicEnabled(musicCb.checked));
  }

  // ==================== SSE ====================
  function connectSse() {
    if (state.sse) {
      state.sse.close();
      state.sse = null;
    }
    const es = new EventSource('/api/events');
    state.sse = es;

    es.addEventListener('balance_updated', (ev) => {
      const data = JSON.parse(ev.data);
      if (state.user) {
        state.user.balance = data.balance;
        updateWalletUI();
        updateCartUI();
      }
      showBalanceChangeNotification(data);
      if ($('#tab-profile').classList.contains('active')) loadProfile();
    });

    es.addEventListener('new_contract', (ev) => {
      const data = JSON.parse(ev.data);
      showDivineToast(data.title || 'Um novo contrato está disponível', data.message || '');
      loadContracts();
    });

    es.addEventListener('reputation_updated', (ev) => {
      const data = JSON.parse(ev.data);
      if (state.user) {
        if (data.reputation_title !== undefined) state.user.reputation_title = data.reputation_title;
        if (data.merchant_note !== undefined) state.user.merchant_note = data.merchant_note;
        if (data.display_name !== undefined) {
          state.user.display_name = data.display_name;
          updateWalletUI();
        }
      }
      showDivineToast(data.title || 'Atualização do mercador', data.message || '');
      if ($('#tab-profile').classList.contains('active')) loadProfile();
    });

    es.addEventListener('catalog_updated', () => {
      loadCatalog();
    });

    es.addEventListener('contracts_updated', () => {
      loadContracts();
      if ($('#tab-profile').classList.contains('active')) loadProfile();
    });

    es.addEventListener('activity_logged', (ev) => {
      if (state.user?.role !== 'admin') return;
      const log = JSON.parse(ev.data);
      state.activityLogs.unshift(log);
      if (state.activityLogs.length > 120) state.activityLogs.pop();
      renderActivityFeed();
    });
  }

  // ==================== AUTH & ENTRY ====================
  function updateWalletUI() {
    if (!state.user) return;
    const isAdmin = state.user.role === 'admin';
    $('#user-greeting').textContent = isAdmin
      ? `${state.user.display_name} • Mestre`
      : state.user.display_name;
    $('#header-balance').textContent = isAdmin ? 'Ilimitado' : formatMoney(state.user.balance);
    $('#cart-wallet-balance').textContent = isAdmin ? 'Ilimitado' : formatMoney(state.user.balance);
    $('#nav-admin-tab').classList.toggle('hidden', !isAdmin);
    $('#btn-open-cart').classList.toggle('hidden', isAdmin);
    $('#header-wallet').classList.toggle('hidden', isAdmin);
  }

  async function enterApp(user, fromLoginSubmit = false) {
    state.user = user;
    loadCart();
    updateWalletUI();
    updateCartUI();

    $('#login-screen').classList.add('hidden');
    $('#app-shell').classList.remove('hidden');

    if (user.role === 'player') {
      if (fromLoginSubmit) {
        window.AgioAudio?.playMerchantGreetingOnce();
      } else {
        const playOnce = () => {
          window.AgioAudio?.unlock();
          window.AgioAudio?.playMerchantGreetingOnce();
          window.removeEventListener('pointerdown', playOnce);
        };
        window.addEventListener('pointerdown', playOnce);
      }
    }

    connectSse();
    await Promise.all([loadCatalog(), loadContracts()]);
    if (user.role === 'admin') {
      await Promise.all([loadAdminPlayers(), loadAdminCoupons(), loadActivityLogs()]);
      renderAdminOverview();
      loadAudioStatus();
    }
  }

  async function checkExistingSession() {
    try {
      const data = await api('/api/auth/me');
      await enterApp(data.user, false);
    } catch (_) {
      $('#login-screen').classList.remove('hidden');
      $('#app-shell').classList.add('hidden');
    }
  }

  // ==================== NAVEGAÇÃO ====================
  function switchTab(tabName) {
    $$('.nav-tab').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === tabName));
    $$('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${tabName}`));

    if (tabName === 'shop') loadCatalog();
    if (tabName === 'contracts') loadContracts();
    if (tabName === 'profile') loadProfile();
    if (tabName === 'admin' && state.user?.role === 'admin') {
      loadCatalog();
      loadContracts();
      loadAdminPlayers();
      loadAdminCoupons();
      loadActivityLogs();
      loadAudioStatus();
    }
  }

  function switchAdminSubTab(name) {
    $$('.admin-tab').forEach(b => b.classList.toggle('active', b.dataset.adminTab === name));
    $$('.admin-panel').forEach(p => p.classList.toggle('active', p.id === `admin-panel-${name}`));
    if (name === 'players') loadAdminPlayers();
    if (name === 'coupons') loadAdminCoupons();
    if (name === 'activity') loadActivityLogs();
    if (name === 'settings') loadAudioStatus();
  }

  // ==================== HELPERS DE CUPOM & ESTOQUE ====================
  function isItemEligibleForCoupon(item, coupon) {
    if (!coupon || coupon.benefit_type === 'unlock_item') return false;
    if (coupon.applies_to_all) return true;
    const itemTagIds = (item.tags || []).map(t => t.id);
    return itemTagIds.some(tid => (coupon.tag_ids || []).includes(tid));
  }

  function getItemDiscountedPrice(item, coupon) {
    const base = Number(item.price || 0);
    if (!isItemEligibleForCoupon(item, coupon)) return base;
    if (coupon.benefit_type === 'percent') {
      return Math.max(0, Number((base * (1 - coupon.benefit_value / 100)).toFixed(2)));
    }
    if (coupon.benefit_type === 'fixed') {
      return Math.max(0, Number((base - coupon.benefit_value).toFixed(2)));
    }
    return base;
  }

  function getItemStockStatus(item) {
    const manualOn = Boolean(item.in_stock);
    const cur = Number(item.estoque_atual ?? 0);
    const ini = Number(item.estoque_inicial ?? 1);

    if (manualOn && cur > 0) {
      return { available: true, stamp: null, label: ini === 1 ? 'Peça Única' : `Restam ${cur} unid.` };
    }
    if (manualOn && ini === 1 && cur <= 0) {
      return { available: false, stamp: 'VENDIDO', label: 'Vendido' };
    }
    return { available: false, stamp: 'FORA DE ESTOQUE', label: 'Fora de Estoque' };
  }

  function renderCouponBanners() {
    const shopBanner = $('#active-coupon-banner');
    const removeBtn = $('#btn-remove-coupon');
    const cartStatus = $('#cart-coupon-status');

    if (!state.activeCoupon) {
      shopBanner.classList.add('hidden');
      removeBtn.classList.add('hidden');
      cartStatus.classList.add('hidden');
      return;
    }

    const c = state.activeCoupon;
    const cartRules = {
      single_item_multi_qty: 'um item em qualquer quantidade',
      multi_item_multi_qty: 'vários itens em qualquer quantidade',
      multi_item_single_qty: 'vários itens, uma unidade de cada',
      single_item_single_qty: 'um item, uma unidade'
    };
    const desc = c.benefit_type === 'percent'
      ? `${c.benefit_value}% de desconto`
      : c.benefit_type === 'fixed'
        ? `${formatMoney(c.benefit_value)} de desconto`
        : 'Item secreto desbloqueado';

    const usageDetails = c.usage_rule === 'once_per_player'
      ? ` — compra: ${escapeHtml(cartRules[c.cart_rule] || cartRules.multi_item_multi_qty)}`
      : '';
    shopBanner.innerHTML = `✦ Código ativo: <strong>${escapeHtml(c.code)}</strong> (${escapeHtml(desc)})${usageDetails} — Itens elegíveis estão iluminados em ouro.`;
    shopBanner.classList.remove('hidden');
    removeBtn.classList.remove('hidden');

    cartStatus.innerHTML = `✦ Código <strong>${escapeHtml(c.code)}</strong> ativo (${escapeHtml(desc)})${usageDetails} <button type="button" class="btn-link" id="btn-cart-remove-coupon">Remover</button>`;
    cartStatus.classList.remove('hidden');
    const remCart = $('#btn-cart-remove-coupon');
    if (remCart) remCart.addEventListener('click', clearActiveCoupon);
  }

  function clearActiveCoupon() {
    state.activeCoupon = null;
    $('#shop-coupon-input').value = '';
    $('#cart-coupon-input').value = '';
    renderCouponBanners();
    renderShopSections();
    updateCartUI();
  }

  async function applyCouponCode(rawCode) {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!code) {
      showToast('Digite um código secreto.', 'error');
      return;
    }
    try {
      const res = await api('/api/coupons/validate', {
        method: 'POST',
        body: { code }
      });

      if (res.unlocked_item) {
        await loadCatalog();
        showDivineToast('Segredo Revelado!', res.message);
      } else {
        state.activeCoupon = res.coupon;
        $('#shop-coupon-input').value = res.coupon.code;
        $('#cart-coupon-input').value = res.coupon.code;
        showDivineToast('Código Aceito pelo Mercador', res.message);
        renderCouponBanners();
        renderShopSections();
        updateCartUI();
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // ==================== LOJA & TAGS ====================
  async function loadCatalog() {
    try {
      const [tags, items] = await Promise.all([api('/api/tags'), api('/api/items')]);
      state.tags = tags;
      state.items = items;

      const validIds = new Set(tags.map(t => t.id));
      for (const id of Array.from(state.selectedTagIds)) {
        if (!validIds.has(id)) state.selectedTagIds.delete(id);
      }

      renderShopTagFilters();
      renderShopSections();
      updateCartUI();
      if (state.user?.role === 'admin') {
        renderAdminOverview();
        renderAdminStockTable();
        renderAdminTags();
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderShopTagFilters() {
    const wrap = $('#shop-tag-filters');
    // Sem mostrar quantidade de itens ao lado, conforme pedido
    wrap.innerHTML = state.tags.map(tag => {
      const active = state.selectedTagIds.has(tag.id) ? 'active' : '';
      return `<button class="tag-chip sfx-interactive ${active}" data-tag-id="${tag.id}">${escapeHtml(tag.name)}</button>`;
    }).join('');

    wrap.querySelectorAll('.tag-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = Number(btn.dataset.tagId);
        if (state.selectedTagIds.has(id)) state.selectedTagIds.delete(id);
        else state.selectedTagIds.add(id);
        renderShopTagFilters();
        renderShopSections();
      });
    });
  }

  function sortItems(list) {
    return [...list].sort((a, b) => {
      const diff = Number(a.price) - Number(b.price);
      return state.sortOrder === 'desc' ? -diff : diff;
    });
  }

  function matchesSearch(item) {
    if (!state.searchQuery) return true;
    const q = state.searchQuery.toLowerCase();
    return (
      item.name.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      (item.effects || '').toLowerCase().includes(q) ||
      item.tags.some(t => t.name.toLowerCase().includes(q))
    );
  }

  // Imagens originais (sem recorte) alinhadas com a galeria exibida no item.
  function getItemFullImages(item) {
    const images = Array.isArray(item?.images) && item.images.length
      ? item.images
      : [item?.image_url || '/img/item-chave.svg'];
    const meta = Array.isArray(item?.images_meta) ? item.images_meta : [];
    return images.map((displayUrl, idx) => {
      const m = meta[idx];
      if (m && m.original_image_url) return m.original_image_url;
      if (idx === 0 && item?.image_original_url) return item.image_original_url;
      return displayUrl;
    });
  }

  function ensureImageLightbox() {
    let box = document.getElementById('image-lightbox');
    if (box) return box;
    box = document.createElement('div');
    box.id = 'image-lightbox';
    box.className = 'image-lightbox hidden';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', 'Imagem completa do item');
    box.innerHTML = '<img alt="Imagem completa do item" />';
    box.addEventListener('click', closeImageLightbox);
    document.body.appendChild(box);
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeImageLightbox();
    });
    return box;
  }

  function openImageLightbox(src, alt) {
    if (!src) return;
    const box = ensureImageLightbox();
    const img = box.querySelector('img');
    img.src = src;
    img.alt = alt || 'Imagem completa do item';
    box.classList.remove('hidden');
  }

  function closeImageLightbox() {
    const box = document.getElementById('image-lightbox');
    if (box) box.classList.add('hidden');
  }

  function buildItemCardHtml(item) {
    const stock = getItemStockStatus(item);
    const oosClass = stock.available ? '' : 'out-of-stock';
    const stampHtml = stock.stamp ? `<div class="sold-stamp">${escapeHtml(stock.stamp)}</div>` : '';
    const stockBadge = stock.available
      ? `<span class="stock-chip ${Number(item.estoque_inicial) === 1 ? 'unique' : ''}">${escapeHtml(stock.label)}</span>`
      : '';

    const eligibleCoupon = isItemEligibleForCoupon(item, state.activeCoupon);
    const couponGlowClass = eligibleCoupon ? 'coupon-glow' : '';
    const basePrice = Number(item.price);
    const finalPrice = getItemDiscountedPrice(item, state.activeCoupon);

    const priceHtml = eligibleCoupon && finalPrice < basePrice
      ? `<div class="price-stack"><span class="price-old">${formatMoney(basePrice)}</span><span class="item-price">${formatMoney(finalPrice)}</span></div>`
      : `<span class="item-price">${formatMoney(basePrice)}</span>`;

    const tagsHtml = item.tags.map(t => `<span class="mini-tag">${escapeHtml(t.name)}</span>`).join('');
    const itemImages = Array.isArray(item.images) && item.images.length
      ? item.images
      : [item.image_url || '/img/item-chave.svg'];
    const isAdmin = state.user?.role === 'admin';
    const isUnique = Number(item.estoque_inicial) === 1;
    const uniqueClass = isUnique ? 'is-unique' : '';
    const actionBtn = isAdmin
      ? `<button class="btn btn-outline btn-sm sfx-interactive" data-admin-edit-item="${item.id}">Editar</button>`
      : (stock.available
          ? `<button class="btn btn-crimson btn-sm sfx-interactive" data-add-cart="${item.id}">+ Sacola</button>`
          : `<button class="btn btn-outline btn-sm sfx-interactive" data-oos-click="${item.id}">Indisponível</button>`);

    return `
      <article class="item-card ${oosClass} ${couponGlowClass} ${uniqueClass}" data-card-item="${item.id}" data-in-stock="${stock.available ? '1' : '0'}">
        <div class="item-image-wrap" data-image-ratio="1:1" data-gallery-images="${escapeHtml(JSON.stringify(itemImages))}">
          <img class="image-fit-contain" data-item-gallery-image src="${escapeHtml(itemImages[0])}" alt="${escapeHtml(item.name)}" title="Clique duas vezes para ver a imagem completa" loading="lazy" />
          
          ${stockBadge}
          ${stampHtml}
        </div>
        <div class="item-body">
          <h4 class="item-title">${escapeHtml(item.name)}</h4>
          <p class="item-desc">${escapeHtml(item.description)}</p>
          <div class="item-tags-row">${tagsHtml}</div>
          <div class="item-footer">
            ${priceHtml}
            <div class="item-card-btns">
              <button class="btn btn-outline btn-sm sfx-interactive" data-inspect-item="${item.id}">Ver</button>
              ${actionBtn}
            </div>
          </div>
        </div>
      </article>
    `;
  }

  function renderShopSections() {
    const container = $('#shop-sections');
    stopShopCarousels();
    const selected = state.selectedTagIds;
    const tagsToDisplay = selected.size > 0
      ? state.tags.filter(t => selected.has(t.id))
      : state.tags;

    const sectionsHtml = [];

    for (const tag of tagsToDisplay) {
      const matchingItems = sortItems(
        state.items.filter(item => item.tags.some(t => t.id === tag.id) && matchesSearch(item))
      );
      if (matchingItems.length === 0) continue;

      const cardsHtml = matchingItems.map(buildItemCardHtml).join('');
      const isCarousel = matchingItems.length > 5;

      const listHtml = isCarousel
        ? `
          <div class="carousel-wrapper">
            <button type="button" class="carousel-arrow prev" data-carousel-dir="-1" aria-label="Voltar">‹</button>
            <div class="carousel-track">${cardsHtml}</div>
            <button type="button" class="carousel-arrow next" data-carousel-dir="1" aria-label="Avançar">›</button>
          </div>
        `
        : `<div class="items-grid">${cardsHtml}</div>`;

      sectionsHtml.push(`
        <section class="shop-category-section">
          <div class="category-banner">
            <h3>${escapeHtml(tag.name)}</h3>
            <div class="category-line"></div>
          </div>
          ${listHtml}
        </section>
      `);
    }

    if (sectionsHtml.length === 0) {
      container.innerHTML = `<div class="empty-state">Nenhum artigo encontrado para os filtros atuais.</div>`;
      return;
    }

    container.innerHTML = sectionsHtml.join('');
    updateShopCarouselCardWidths();

    // Setas do carrossel com som e deslize suave
    container.querySelectorAll('.carousel-arrow').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        window.AgioAudio?.playSfx('seta');
        const wrapper = btn.closest('.carousel-wrapper');
        const track = wrapper.querySelector('.carousel-track');
        const dir = Number(btn.dataset.carouselDir);
        const card = track.querySelector('.item-card');
        const step = (card ? card.getBoundingClientRect().width : 295) + 22;
        animateCarouselScroll(track, track.scrollLeft + dir * step, wrapper);
      });
    });

    // Carrossel automático da vitrine: desliza sozinho com o mesmo efeito das setas,
    // volta ao início ao chegar no fim, pausa com o mouse em cima e reinicia o timer ao interagir.
    container.querySelectorAll('.carousel-track').forEach(track => {
      const control = { timer: null, paused: false };
      const advance = () => {
        if (!document.body.contains(track)) { clearInterval(control.timer); control.timer = null; return; }
        const card = track.querySelector('.item-card');
        const step = (card ? card.getBoundingClientRect().width : 295) + 22;
        const maxScroll = track.scrollWidth - track.clientWidth;
        if (maxScroll <= 4) return;
        const wrapper = track.closest('.carousel-wrapper');
        if (track.scrollLeft >= maxScroll - 8) {
          animateCarouselScroll(track, 0, wrapper);
        } else {
          animateCarouselScroll(track, track.scrollLeft + step, wrapper);
        }
      };
      const start = () => {
        if (control.timer) clearInterval(control.timer);
        control.timer = null;
        if (control.paused) return;
        control.timer = setInterval(advance, 4200);
      };
      start();
      shopCarouselTimers.push(control);
      const wrapper = track.closest('.carousel-wrapper');
      if (wrapper) {
        wrapper.querySelectorAll('.carousel-arrow').forEach(btn => btn.addEventListener('click', start));
        wrapper.addEventListener('mouseenter', () => {
          control.paused = true;
          if (control.timer) clearInterval(control.timer);
          control.timer = null;
        });
        wrapper.addEventListener('mouseleave', () => {
          control.paused = false;
          start();
        });
      }
    });

    container.querySelectorAll('[data-add-cart]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        addToCart(Number(btn.dataset.addCart));
      });
    });

    container.querySelectorAll('[data-inspect-item]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openInspectModal(Number(btn.dataset.inspectItem));
      });
    });

    container.querySelectorAll('[data-oos-click]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleOutOfStockClick();
      });
    });

    container.querySelectorAll('.item-card').forEach(card => {
      card.addEventListener('click', (event) => {
        const id = Number(card.dataset.cardItem);
        const run = () => {
          if (card.dataset.inStock === '0') {
            handleOutOfStockClick();
            return;
          }
          openInspectModal(id);
        };
        const onImage = !!(event.target.closest && event.target.closest('.item-image-wrap'));
        if (onImage) {
          // Espera um pouco para distinguir clique simples de duplo clique na imagem.
          if (card._imgClickTimer) clearTimeout(card._imgClickTimer);
          card._imgClickTimer = setTimeout(() => {
            card._imgClickTimer = null;
            run();
          }, 260);
          return;
        }
        run();
      });
      card.addEventListener('dblclick', (event) => {
        if (!event.target.closest || !event.target.closest('.item-image-wrap')) return;
        if (card._imgClickTimer) {
          clearTimeout(card._imgClickTimer);
          card._imgClickTimer = null;
        }
        event.preventDefault();
        event.stopPropagation();
        const item = state.items.find(i => i.id === Number(card.dataset.cardItem));
        if (!item) return;
        openImageLightbox(getItemFullImages(item)[0], item.name);
      });
    });

    container.querySelectorAll('[data-admin-edit-item]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openItemModal(Number(btn.dataset.adminEditItem));
      });
    });
  }

  function openInspectModal(itemId) {
    const item = state.items.find(i => i.id === itemId);
    if (!item) return;

    const isAdmin = state.user?.role === 'admin';
    const stock = getItemStockStatus(item);
    const eligibleCoupon = isItemEligibleForCoupon(item, state.activeCoupon);
    const basePrice = Number(item.price);
    const finalPrice = getItemDiscountedPrice(item, state.activeCoupon);

    const priceHtml = eligibleCoupon && finalPrice < basePrice
      ? `<div class="price-stack"><span class="price-old">${formatMoney(basePrice)}</span><div class="inspect-price">${formatMoney(finalPrice)}</div></div>`
      : `<div class="inspect-price">${formatMoney(basePrice)}</div>`;

    const tagsHtml = item.tags.map(t => `<span class="mini-tag">${escapeHtml(t.name)}</span>`).join('');
    const actionBtn = isAdmin
      ? `<button class="btn btn-gold sfx-interactive" id="inspect-edit-btn">Editar Item</button>`
      : (stock.available
          ? `<button class="btn btn-crimson btn-lg sfx-interactive" id="inspect-add-btn">+ Adicionar à Sacola</button>`
          : `<button class="btn btn-outline btn-lg sfx-interactive" id="inspect-oos-btn">Item Indisponível</button>`);

    const effectsText = (item.effects || '').trim() || 'Nenhum efeito especial registrado além de sua descrição.';
    const loreText = (item.history_lore || '').trim() || 'Os registros sobre a origem deste item foram perdidos ou rasgados do livro do mercador.';
    const itemImages = Array.isArray(item.images) && item.images.length
      ? item.images
      : [item.image_url || '/img/item-chave.svg'];
    const galleryControls = itemImages.length > 1
      ? `
        <div class="inspect-gallery-controls" aria-label="Navegação da galeria">
          <button type="button" aria-label="Imagem anterior" data-inspect-gallery-step="-1">‹</button>
          <div class="inspect-carousel-dots" aria-label="Selecionar imagem">
            ${itemImages.map((_, idx) => `<button type="button" class="inspect-carousel-dot${idx === 0 ? ' active' : ''}" aria-label="Ver imagem ${idx + 1}" aria-pressed="${idx === 0}" data-inspect-gallery-dot="${idx}"></button>`).join('')}
          </div>
          <span>1 / ${itemImages.length}</span>
          <button type="button" aria-label="Próxima imagem" data-inspect-gallery-step="1">›</button>
        </div>
      `
      : '';

    $('#inspect-content').innerHTML = `
      <div class="inspect-media ${stock.available ? '' : 'out-of-stock'}" data-image-ratio="9:16" data-gallery-images="${escapeHtml(JSON.stringify(itemImages))}">
        <div class="inspect-image-frame">
          <img data-inspect-gallery-image src="${escapeHtml(itemImages[0])}" alt="${escapeHtml(item.name)}" title="Clique duas vezes para ver a imagem completa" />
        </div>
        ${galleryControls}
        ${stock.stamp ? `<div class="sold-stamp">${escapeHtml(stock.stamp)}</div>` : ''}
      </div>
      <div class="inspect-body">
        <h3>${escapeHtml(item.name)}</h3>
        <div class="item-tags-row">${tagsHtml} <span class="mini-tag">${escapeHtml(stock.label)}</span></div>
        ${priceHtml}
        <p class="inspect-desc">${escapeHtml(item.description)}</p>

        <div class="inspect-effects-box">
          <div class="inspect-effects-title">✦ Efeitos</div>
          <p class="inspect-effects-text">${escapeHtml(effectsText)}</p>
        </div>

        <button type="button" class="btn-lore-trigger sfx-interactive" id="btn-open-item-lore">
          <span>📖 Ler sobre o Histórico Completo do Item</span>
          <span>Abrir →</span>
        </button>

        <div class="modal-actions">${actionBtn}</div>
      </div>
    `;
    openModal('modal-item-inspect');

    const updateInspectGallery = (gallery, requestedIndex) => {
      const images = JSON.parse(gallery.dataset.galleryImages);
      const image = gallery.querySelector('[data-inspect-gallery-image]');
      const current = Number(image.dataset.galleryIndex || 0);
      const next = (requestedIndex + images.length) % images.length;
      const direction = requestedIndex >= current ? 1 : -1;
      image.dataset.galleryIndex = String(next);
      image.src = images[next];
      if (next !== current) {
        image.classList.remove('slide-next', 'slide-prev');
        void image.offsetWidth;
        image.classList.add(direction > 0 ? 'slide-next' : 'slide-prev');
      }
      const counter = gallery.querySelector('.inspect-gallery-controls span');
      if (counter) counter.textContent = `${next + 1} / ${images.length}`;
      gallery.querySelectorAll('[data-inspect-gallery-dot]').forEach((dot, idx) => {
        const active = idx === next;
        dot.classList.toggle('active', active);
        dot.setAttribute('aria-pressed', String(active));
      });
    };
    $('#inspect-content').querySelectorAll('[data-inspect-gallery-step]').forEach(btn => {
      btn.addEventListener('click', event => {
        event.stopPropagation();
        const gallery = btn.closest('[data-gallery-images]');
        const image = gallery.querySelector('[data-inspect-gallery-image]');
        const current = Number(image.dataset.galleryIndex || 0);
        updateInspectGallery(gallery, current + Number(btn.dataset.inspectGalleryStep));
      });
    });
    const inspectImageEl = $('#inspect-content [data-inspect-gallery-image]');
    if (inspectImageEl) {
      inspectImageEl.addEventListener('dblclick', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const idx = Number(inspectImageEl.dataset.galleryIndex || 0);
        const originals = getItemFullImages(item);
        openImageLightbox(originals[idx] || itemImages[idx], item.name);
      });
    }
    $('#inspect-content').querySelectorAll('[data-inspect-gallery-dot]').forEach(dot => {
      dot.addEventListener('click', event => {
        event.stopPropagation();
        updateInspectGallery(dot.closest('[data-gallery-images]'), Number(dot.dataset.inspectGalleryDot));
      });
    });

    // Carrossel automático: avança sozinho a cada 4s; setas/bolinhas continuam manuais e reiniciam o timer.
    if (inspectCarouselTimer) { clearInterval(inspectCarouselTimer); inspectCarouselTimer = null; }
    const inspectGallery = $('#inspect-content [data-gallery-images]');
    if (itemImages.length > 1 && inspectGallery) {
      const scheduleInspectCarousel = () => {
        if (inspectCarouselTimer) clearInterval(inspectCarouselTimer);
        inspectCarouselTimer = setInterval(() => {
          const modal = $('#modal-item-inspect');
          const lb = document.getElementById('image-lightbox');
          if (!modal || modal.classList.contains('hidden')) {
            clearInterval(inspectCarouselTimer); inspectCarouselTimer = null; return;
          }
          if ((lb && !lb.classList.contains('hidden')) || inspectGallery.matches(':hover')) return;
          const image = inspectGallery.querySelector('[data-inspect-gallery-image]');
          if (!image) return;
          const current = Number(image.dataset.galleryIndex || 0);
          updateInspectGallery(inspectGallery, current + 1);
        }, 4000);
      };
      scheduleInspectCarousel();
      inspectGallery.querySelectorAll('[data-inspect-gallery-step], [data-inspect-gallery-dot]').forEach(btn => {
        btn.addEventListener('click', scheduleInspectCarousel);
      });
    }

    $('#btn-open-item-lore').addEventListener('click', () => {
      $('#history-modal-title').textContent = `Histórico: ${item.name}`;
      $('#history-modal-body').textContent = loreText;
      openModal('modal-item-history');
    });

    const addBtn = $('#inspect-add-btn');
    if (addBtn) {
      addBtn.addEventListener('click', () => {
        addToCart(item.id);
        closeModal('modal-item-inspect');
      });
    }
    const oosBtn = $('#inspect-oos-btn');
    if (oosBtn) oosBtn.addEventListener('click', handleOutOfStockClick);
    const editBtn = $('#inspect-edit-btn');
    if (editBtn) {
      editBtn.addEventListener('click', () => {
        closeModal('modal-item-inspect');
        openItemModal(item.id);
      });
    }
  }

  function handleOutOfStockClick() {
    window.AgioAudio?.playSfx('erro_esgotado');
    showToast('Este item não está disponível no momento.', 'error');
  }

  // ==================== CARRINHO ====================
  function addToCart(itemId) {
    const item = state.items.find(i => i.id === itemId);
    if (!item) return;
    const stock = getItemStockStatus(item);
    if (!stock.available) {
      handleOutOfStockClick();
      return;
    }

    const maxStock = Number(item.estoque_atual || 0);
    const existing = state.cart.find(c => c.id === item.id);
    if (existing) {
      if (existing.quantity + 1 > maxStock) {
        window.AgioAudio?.playSfx('erro_esgotado');
        showToast(`Limite de estoque atingido! Restam apenas ${maxStock} unidade(s) de "${item.name}".`, 'error');
        return;
      }
      existing.quantity += 1;
    } else {
      state.cart.push({
        id: item.id,
        name: item.name,
        price: Number(item.price),
        image_url: item.image_url,
        quantity: 1
      });
    }

    saveCart();
    updateCartUI();
    window.AgioAudio?.playSfx('adicionar_carrinho');

    const badge = $('#cart-count');
    badge.classList.remove('pulse');
    void badge.offsetWidth;
    badge.classList.add('pulse');

    showToast(`"${item.name}" adicionado à sacola.`, 'success', 2400);
  }

  function changeCartQty(itemId, delta) {
    const entry = state.cart.find(c => c.id === itemId);
    if (!entry) return;
    const item = state.items.find(i => i.id === itemId);
    const maxStock = item ? Number(item.estoque_atual || 0) : entry.quantity;

    if (delta > 0 && entry.quantity + delta > maxStock) {
      window.AgioAudio?.playSfx('erro_esgotado');
      showToast(`Estoque máximo disponível: ${maxStock} unidade(s).`, 'error');
      return;
    }

    entry.quantity += delta;
    if (entry.quantity <= 0) {
      removeFromCart(itemId);
      return;
    }
    saveCart();
    updateCartUI();
  }

  function removeFromCart(itemId) {
    state.cart = state.cart.filter(c => c.id !== itemId);
    saveCart();
    updateCartUI();
    window.AgioAudio?.playSfx('remover_carrinho');
  }

  function updateCartUI() {
    const totalQty = state.cart.reduce((s, i) => s + i.quantity, 0);
    let originalSubtotal = 0;
    let finalTotal = 0;

    const enriched = state.cart.map(c => {
      const liveItem = state.items.find(i => i.id === c.id) || { ...c, tags: [] };
      const unitBase = Number(liveItem.price ?? c.price);
      const unitFinal = getItemDiscountedPrice(liveItem, state.activeCoupon);
      const eligible = isItemEligibleForCoupon(liveItem, state.activeCoupon) && unitFinal < unitBase;
      originalSubtotal += unitBase * c.quantity;
      finalTotal += unitFinal * c.quantity;
      return { ...c, unitBase, unitFinal, eligible, image_url: liveItem.image_url || c.image_url };
    });

    originalSubtotal = Number(originalSubtotal.toFixed(2));
    finalTotal = Number(finalTotal.toFixed(2));
    const discountAmount = Number(Math.max(0, originalSubtotal - finalTotal).toFixed(2));

    $('#cart-count').textContent = totalQty;
    $('#cart-total').textContent = formatMoney(finalTotal);

    if (discountAmount > 0) {
      $('#cart-subtotal-row').classList.remove('hidden');
      $('#cart-discount-row').classList.remove('hidden');
      $('#cart-subtotal-original').textContent = formatMoney(originalSubtotal);
      $('#cart-discount-value').textContent = `-${formatMoney(discountAmount)}`;
    } else {
      $('#cart-subtotal-row').classList.add('hidden');
      $('#cart-discount-row').classList.add('hidden');
    }

    if (state.user) {
      const bal = Number(state.user.balance || 0);
      $('#cart-wallet-balance').textContent = state.user.role === 'admin' ? 'Ilimitado' : formatMoney(bal);
      const rem = bal - finalTotal;
      const remEl = $('#cart-remaining-balance');
      if (state.user.role === 'admin') {
        remEl.textContent = 'Ilimitado';
        remEl.className = 'gold-text';
      } else if (rem < 0) {
        remEl.textContent = `Faltam ${formatMoney(Math.abs(rem))}`;
        remEl.className = 'text-danger';
      } else {
        remEl.textContent = formatMoney(rem);
        remEl.className = 'gold-text';
      }
    }

    const wrap = $('#cart-items');
    if (enriched.length === 0) {
      wrap.innerHTML = `<div class="empty-state">Sua sacola está vazia.</div>`;
      return;
    }

    wrap.innerHTML = enriched.map(c => {
      const priceLine = c.eligible
        ? `<s class="muted">${formatMoney(c.unitBase)}</s> <strong class="gold-text">${formatMoney(c.unitFinal)}</strong> cada`
        : `${formatMoney(c.unitBase)} cada`;

      return `
        <div class="cart-item ${c.eligible ? 'coupon-glow' : ''}">
          <img src="${escapeHtml(c.image_url || '/img/item-chave.svg')}" alt="${escapeHtml(c.name)}" />
          <div class="cart-item-info">
            <h4>${escapeHtml(c.name)}</h4>
            <span>${priceLine} • Subtotal: <strong class="gold-text">${formatMoney(c.unitFinal * c.quantity)}</strong></span>
            <div class="cart-qty-controls">
              <button class="qty-btn sfx-interactive" data-qty-dec="${c.id}">-</button>
              <span>${c.quantity}</span>
              <button class="qty-btn sfx-interactive" data-qty-inc="${c.id}">+</button>
            </div>
          </div>
          <button class="btn btn-danger btn-xs sfx-interactive" data-remove-cart="${c.id}">Remover</button>
        </div>
      `;
    }).join('');

    wrap.querySelectorAll('[data-qty-dec]').forEach(btn => {
      btn.addEventListener('click', () => changeCartQty(Number(btn.dataset.qtyDec), -1));
    });
    wrap.querySelectorAll('[data-qty-inc]').forEach(btn => {
      btn.addEventListener('click', () => changeCartQty(Number(btn.dataset.qtyInc), 1));
    });
    wrap.querySelectorAll('[data-remove-cart]').forEach(btn => {
      btn.addEventListener('click', () => removeFromCart(Number(btn.dataset.removeCart)));
    });
  }

  async function checkoutCart() {
    if (state.cart.length === 0) {
      showToast('Sua sacola está vazia.', 'error');
      return;
    }
    try {
      const payload = {
        items: state.cart.map(c => ({ id: c.id, quantity: c.quantity })),
        coupon_code: state.activeCoupon ? state.activeCoupon.code : null
      };
      const result = await api('/api/purchases/checkout', { method: 'POST', body: payload });
      state.user.balance = result.balance;
      state.cart = [];
      state.activeCoupon = null;
      $('#shop-coupon-input').value = '';
      $('#cart-coupon-input').value = '';
      saveCart();
      renderCouponBanners();
      updateWalletUI();
      updateCartUI();
      $('#cart-drawer').classList.add('hidden');

      window.AgioAudio?.playSfx('compra');
      showToast(result.message || 'Compra concluída com sucesso!', 'success', 5000);
      await loadCatalog();
      if ($('#tab-profile').classList.contains('active')) loadProfile();
    } catch (err) {
      if (err.code === 'OUT_OF_STOCK') {
        window.AgioAudio?.playSfx('erro_esgotado');
      }
      showToast(err.message, 'error', 5000);
    }
  }

  // ==================== CONTRATOS (CLICÁVEL PARA LER MELHOR) ====================
  async function loadContracts() {
    try {
      state.contracts = await api('/api/contracts');
      renderContracts();
      if (state.user?.role === 'admin') {
        renderAdminOverview();
        renderAdminContracts();
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function openContractReadModal(contractId) {
    const c = state.contracts.find(x => x.id === contractId);
    if (!c) return;
    const isAdmin = state.user?.role === 'admin';

    let actionHtml = '';
    if (isAdmin) {
      actionHtml = `<button class="btn btn-gold sfx-interactive" id="read-contract-edit">Editar Contrato</button>`;
    } else if (c.accepted_by_me) {
      actionHtml = `<span class="accepted-pill">✓ Pacto Selado</span>`;
    } else if (c.status === 'closed') {
      actionHtml = `<span class="muted">Contrato Encerrado</span>`;
    } else {
      actionHtml = `<button class="btn btn-crimson btn-lg sfx-interactive" id="read-contract-accept">Aceitar Contrato</button>`;
    }

    $('#contract-read-content').innerHTML = `
      <div class="inspect-media ${c.status === 'closed' ? 'out-of-stock' : ''}">
        <div class="inspect-image-frame">
          <img src="${escapeHtml(c.image_modal_url || c.image_url || '/img/contract-necroterio.svg')}" alt="${escapeHtml(c.title)}" />
        </div>
      </div>
      <div class="inspect-body">
        <span class="hero-kicker">Dificuldade: ${escapeHtml(c.difficulty)}</span>
        <h3>${escapeHtml(c.title)}</h3>
        <div class="inspect-price">${formatMoney(c.reward_money)}</div>
        <p class="inspect-desc">${escapeHtml(c.description)}</p>
        <div class="contract-meta">
          ${c.reward_extras ? `<div><strong>Recompensas possíveis:</strong> ${escapeHtml(c.reward_extras)}</div>` : ''}
          ${c.deadline ? `<div><strong>Prazo limite:</strong> ${escapeHtml(c.deadline)}</div>` : ''}
          ${c.punishment ? `<div class="contract-punishment"><strong>Punição por descumprimento:</strong> ${escapeHtml(c.punishment)}</div>` : ''}
        </div>
        <div class="modal-actions">${actionHtml}</div>
      </div>
    `;
    openModal('modal-contract-read');

    const accBtn = $('#read-contract-accept');
    if (accBtn) {
      accBtn.addEventListener('click', () => {
        closeModal('modal-contract-read');
        promptAcceptContract(c.id);
      });
    }
    const editBtn = $('#read-contract-edit');
    if (editBtn) {
      editBtn.addEventListener('click', () => {
        closeModal('modal-contract-read');
        openContractModal(c.id);
      });
    }
  }

  function promptAcceptContract(contractId) {
    const contract = state.contracts.find(c => c.id === contractId);
    if (!contract) return;
    state.pendingAcceptContract = contract;
    $('#accept-contract-title').textContent = contract.title;
    $('#accept-contract-details').innerHTML = `
      <div><strong>Dificuldade:</strong> ${escapeHtml(contract.difficulty)}</div>
      <div><strong>Pagamento:</strong> ${formatMoney(contract.reward_money)}</div>
      ${contract.deadline ? `<div><strong>Prazo:</strong> ${escapeHtml(contract.deadline)}</div>` : ''}
      ${contract.punishment ? `<div><strong>Punição:</strong> ${escapeHtml(contract.punishment)}</div>` : ''}
    `;
    openModal('modal-contract-accept');
  }

  function renderContracts() {
    const grid = $('#contracts-grid');
    if (state.contracts.length === 0) {
      grid.innerHTML = `<div class="empty-state">Nenhum contrato disponível no mural no momento.</div>`;
      return;
    }

    const isAdmin = state.user?.role === 'admin';

    grid.innerHTML = state.contracts.map(c => {
      const diffClass = String(c.difficulty || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const closedClass = c.status === 'closed' ? 'closed' : '';
      let footerAction = '';

      if (isAdmin) {
        footerAction = `<button class="btn btn-outline btn-sm sfx-interactive" data-admin-edit-contract="${c.id}">Editar</button>`;
      } else if (c.accepted_by_me) {
        footerAction = `<span class="accepted-pill">✓ Pacto Selado</span>`;
      } else if (c.status === 'closed') {
        footerAction = `<span class="muted">Encerrado</span>`;
      } else {
        footerAction = `<button class="btn btn-crimson btn-sm sfx-interactive" data-accept-contract="${c.id}">Aceitar Contrato</button>`;
      }

      return `
        <article class="contract-card ${closedClass}" data-read-contract="${c.id}">
          <div class="contract-image-wrap">
            <img src="${escapeHtml(c.image_url || '/img/contract-necroterio.svg')}" alt="${escapeHtml(c.title)}" loading="lazy" />
            <span class="difficulty-badge ${escapeHtml(diffClass)}">${escapeHtml(c.difficulty)}</span>
          </div>
          <div class="contract-body">
            <h3 class="contract-title">${escapeHtml(c.title)}</h3>
            <p class="contract-desc">${escapeHtml(c.description)}</p>
            <div class="contract-meta">
              <div><strong>Pagamento:</strong> <span class="gold-text">${formatMoney(c.reward_money)}</span></div>
              ${c.reward_extras ? `<div><strong>Recompensas possíveis:</strong> ${escapeHtml(c.reward_extras)}</div>` : ''}
              ${c.deadline ? `<div><strong>Prazo limite:</strong> ${escapeHtml(c.deadline)}</div>` : ''}
              ${c.punishment ? `<div class="contract-punishment"><strong>Punição por descumprimento:</strong> ${escapeHtml(c.punishment)}</div>` : ''}
            </div>
            <div class="contract-footer">
              <button class="btn btn-outline btn-sm sfx-interactive" data-btn-read-contract="${c.id}">Ler Detalhes</button>
              ${footerAction}
            </div>
          </div>
        </article>
      `;
    }).join('');

    grid.querySelectorAll('.contract-card').forEach(card => {
      card.addEventListener('click', () => openContractReadModal(Number(card.dataset.readContract)));
    });
    grid.querySelectorAll('[data-btn-read-contract]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openContractReadModal(Number(btn.dataset.btnReadContract));
      });
    });
    grid.querySelectorAll('[data-accept-contract]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        promptAcceptContract(Number(btn.dataset.acceptContract));
      });
    });
    grid.querySelectorAll('[data-admin-edit-contract]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openContractModal(Number(btn.dataset.adminEditContract));
      });
    });
  }

  async function confirmAcceptContract() {
    if (!state.pendingAcceptContract) return;
    try {
      const res = await api(`/api/contracts/${state.pendingAcceptContract.id}/accept`, { method: 'POST' });
      closeModal('modal-contract-accept');
      state.pendingAcceptContract = null;
      showDivineToast('Contrato Selado', res.message || 'O contrato foi registrado em seu perfil.');
      await loadContracts();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // ==================== PERFIL ====================
  async function loadProfile() {
    try {
      const data = await api('/api/profile');
      state.user = data.user;
      updateWalletUI();

      // Mostra o nome do jogador em vez de "Registro Pessoal"
      $('#profile-display-heading').textContent = data.user.display_name;
      $('#input-own-name').value = data.user.display_name;
      $('#profile-subtitle').textContent = `@${data.user.username}`;
      $('#profile-balance').textContent = data.user.role === 'admin' ? 'Ilimitado' : formatMoney(data.user.balance);
      $('#profile-total-spent').textContent = formatMoney(data.total_spent);
      $('#profile-contracts-count').textContent = data.contracts.length;
      $('#profile-reputation-title').textContent = data.user.reputation_title || 'Recém-Chegado';
      $('#profile-merchant-note').textContent = `"${data.user.merchant_note || 'Sem observações registradas.'}"`;
      const shareInventory = $('#profile-share-inventory');
      shareInventory.checked = Boolean(data.share_inventory);
      shareInventory.closest('.inventory-share-toggle').classList.toggle('hidden', data.user.role !== 'player');

      const inventoryBody = $('#profile-inventory-tbody');
      if (data.inventory.length === 0) {
        inventoryBody.innerHTML = '<tr><td colspan="4" class="muted">Nenhum item disponível no inventário.</td></tr>';
      } else {
        inventoryBody.innerHTML = data.inventory.map(item => `
          <tr>
            <td>${escapeHtml(item.item_name)}</td>
            <td>${escapeHtml(item.last_purchased_at)}</td>
            <td><strong>${item.quantity}</strong></td>
            <td><button type="button" class="btn btn-outline btn-xs sfx-interactive" data-use-inventory="${escapeHtml(item.item_name)}">Dar baixa (1)</button></td>
          </tr>
        `).join('');
        inventoryBody.querySelectorAll('[data-use-inventory]').forEach(button => {
          button.addEventListener('click', async () => {
            try {
              await api('/api/profile/inventory/use', {
                method: 'POST',
                body: { item_name: button.dataset.useInventory, quantity: 1 }
              });
              await loadProfile();
            } catch (err) {
              showToast(err.message, 'error');
            }
          });
        });
      }

      const cList = $('#profile-contracts-list');
      if (data.contracts.length === 0) {
        cList.innerHTML = `<p class="muted">Nenhum contrato assumido ainda.</p>`;
      } else {
        cList.innerHTML = data.contracts.map(c => `
          <div class="profile-contract-item">
            <h4>${escapeHtml(c.title)} <small class="muted">(${escapeHtml(c.difficulty)})</small></h4>
            <p><strong>Pagamento:</strong> ${formatMoney(c.reward_money)} • <strong>Aceito em:</strong> ${escapeHtml(c.accepted_at)}</p>
            ${c.deadline ? `<p><strong>Prazo:</strong> ${escapeHtml(c.deadline)}</p>` : ''}
          </div>
        `).join('');
      }

      const tbody = $('#profile-purchases-tbody');
      if (data.purchases.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" class="muted">Nenhuma compra registrada até o momento.</td></tr>`;
      } else {
        tbody.innerHTML = data.purchases.map(p => `
          <tr>
            <td>${escapeHtml(p.item_name)}</td>
            <td>${escapeHtml(p.purchased_at)}</td>
            <td><strong>${p.quantity}x</strong></td>
            <td class="gold-text">${formatMoney(p.total_price)}</td>
          </tr>
        `).join('');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // ==================== ADMIN: OVERVIEW & TABELA DE ESTOQUE ====================
  function renderAdminOverview() {
    const el = $('#admin-overview-stats');
    if (!el) return;
    const totalItems = state.items.length;
    const outItems = state.items.filter(i => !getItemStockStatus(i).available).length;
    const openContracts = state.contracts.filter(c => c.status === 'open').length;
    const totalPlayers = state.players.length;

    el.innerHTML = `
      <div class="stat-card"><span class="stat-label">Itens no Acervo</span><strong class="stat-value gold-text">${totalItems}</strong></div>
      <div class="stat-card"><span class="stat-label">Indisponíveis / Vendidos</span><strong class="stat-value">${outItems}</strong></div>
      <div class="stat-card"><span class="stat-label">Contratos Abertos</span><strong class="stat-value gold-text">${openContracts}</strong></div>
      <div class="stat-card"><span class="stat-label">Jogadores Ativos</span><strong class="stat-value">${totalPlayers}</strong></div>
    `;
  }

  function renderAdminStockTable() {
    const tbody = $('#admin-stock-tbody');
    const q = state.adminItemSearch.trim().toLowerCase();
    const filtered = q
      ? state.items.filter(i => i.name.toLowerCase().includes(q) || i.tags.some(t => t.name.toLowerCase().includes(q)))
      : state.items;

    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="4" class="muted">Nenhum item encontrado.</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered.map(item => {
      const st = getItemStockStatus(item);
      const pillClass = st.available ? 'in' : (st.stamp === 'VENDIDO' ? 'sold' : 'out');
      const exclusiveTag = item.is_exclusive ? '<span class="mini-tag">Secreto</span>' : '';

      return `
        <tr>
          <td>
            <div class="stock-item-cell">
              <img class="admin-thumb" src="${escapeHtml(item.image_url || '/img/item-chave.svg')}" alt="${escapeHtml(item.name)}" />
              <div>
                <strong class="gold-text">${escapeHtml(item.name)}</strong> ${exclusiveTag}
                <div class="muted">${formatMoney(item.price)}</div>
              </div>
            </div>
          </td>
          <td>
            <input type="number" min="1" step="1" class="stock-initial-input" value="${Number(item.estoque_inicial || 1)}" data-stock-ini="${item.id}" title="1 = Peça Única, > 1 = Múltiplo" />
          </td>
          <td>
            <div class="stock-current-cell">
              <span class="stock-current-num">${Number(item.estoque_atual ?? 0)}</span>
              <span class="stock-pill ${pillClass}">${escapeHtml(st.label)}</span>
            </div>
          </td>
          <td>
            <div class="admin-row-actions">
              <button class="btn btn-outline btn-xs sfx-interactive" data-stock-delta="${item.id}" data-delta="-1">-1</button>
              <button class="btn btn-outline btn-xs sfx-interactive" data-stock-delta="${item.id}" data-delta="1">+1</button>
              <button class="btn btn-gold btn-xs sfx-interactive" data-stock-restore="${item.id}">Restaurar</button>
              <button class="btn ${item.in_stock ? 'btn-outline' : 'btn-danger'} btn-xs sfx-interactive" data-toggle-stock="${item.id}" data-next-stock="${item.in_stock ? '0' : '1'}">
                ${item.in_stock ? 'Ativo' : 'Desativado'}
              </button>
              <button class="btn btn-outline btn-xs sfx-interactive" data-edit-item="${item.id}">Editar</button>
              <button class="btn btn-danger btn-xs sfx-interactive" data-delete-item="${item.id}">Excluir</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    tbody.querySelectorAll('[data-stock-ini]').forEach(inp => {
      inp.addEventListener('change', async () => {
        const val = Math.max(1, Math.floor(Number(inp.value) || 1));
        inp.value = val;
        try {
          await api(`/api/items/${inp.dataset.stockIni}/stock`, {
            method: 'PATCH',
            body: { estoque_inicial: val }
          });
          showToast('Estoque inicial atualizado.', 'success', 2000);
          await loadCatalog();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    tbody.querySelectorAll('[data-stock-delta]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/items/${btn.dataset.stockDelta}/stock`, {
            method: 'PATCH',
            body: { delta: Number(btn.dataset.delta) }
          });
          await loadCatalog();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    tbody.querySelectorAll('[data-stock-restore]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/items/${btn.dataset.stockRestore}/stock`, {
            method: 'PATCH',
            body: { restore: true }
          });
          showToast('Estoque restaurado para o inicial!', 'success', 2200);
          await loadCatalog();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    tbody.querySelectorAll('[data-toggle-stock]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const inStock = btn.dataset.nextStock === '1';
        try {
          await api(`/api/items/${btn.dataset.toggleStock}/stock`, {
            method: 'PATCH',
            body: { in_stock: inStock }
          });
          await loadCatalog();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    tbody.querySelectorAll('[data-edit-item]').forEach(btn => {
      btn.addEventListener('click', () => openItemModal(Number(btn.dataset.editItem)));
    });

    tbody.querySelectorAll('[data-delete-item]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Deseja excluir este item permanentemente?')) return;
        try {
          await api(`/api/items/${btn.dataset.deleteItem}`, { method: 'DELETE' });
          showToast('Item removido do acervo.', 'success');
          await loadCatalog();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  }

  function openItemModal(itemId = null) {
    const item = itemId ? state.items.find(i => i.id === itemId) : null;
    $('#modal-item-title').textContent = item ? 'Editar Item' : 'Novo Item';
    $('#item-id').value = item ? item.id : '';
    $('#item-name').value = item ? item.name : '';
    $('#item-description').value = item ? item.description : '';
    $('#item-effects').value = item ? (item.effects || '') : '';
    $('#item-history-lore').value = item ? (item.history_lore || '') : '';
    $('#item-image-ratio').value = '9:16';
    $('#item-price').value = item ? item.price : '';
    $('#item-estoque-inicial').value = item ? (item.estoque_inicial ?? 1) : 1;
    $('#item-estoque-atual').value = item ? (item.estoque_atual ?? 1) : 1;
    $('#item-stock').value = item ? (item.in_stock ? '1' : '0') : '1';
    $('#item-exclusive').value = item ? (item.is_exclusive ? '1' : '0') : '0';

    clearItemImagePreviews();
    const fileInput = $('#item-images');
    if (fileInput) fileInput.value = '';
    const currentGallery = $('#item-image-current-gallery');
    if (currentGallery) { currentGallery.innerHTML = ''; currentGallery.classList.add('hidden'); }

    $('#item-visibility-wrap').classList.toggle('hidden', $('#item-exclusive').value !== '1');

    const selectedVis = new Set(item ? (item.visible_user_ids || []) : []);
    $('#item-visibility-checkboxes').innerHTML = state.players.length
      ? state.players.map(p => `
          <label class="tag-checkbox-label">
            <input type="checkbox" value="${p.id}" ${selectedVis.has(p.id) ? 'checked' : ''} />
            <span>${escapeHtml(p.display_name)}</span>
          </label>
        `).join('')
      : '<span class="muted">Nenhum jogador cadastrado ainda.</span>';

    const selectedIds = new Set(item ? item.tags.map(t => t.id) : []);
    $('#item-tags-checkboxes').innerHTML = state.tags.map(t => `
      <label class="tag-checkbox-label">
        <input type="checkbox" value="${t.id}" ${selectedIds.has(t.id) ? 'checked' : ''} />
        <span>${escapeHtml(t.name)}</span>
      </label>
    `).join('');

    openModal('modal-item');
    const itemModalBox = $('#modal-item .modal-box');
    if (itemModalBox) itemModalBox.scrollTop = 0;
    // Renderiza os crops só depois do modal visível, para o palco ter dimensões reais.
    if (item) {
      loadExistingItemSlots(item);
    } else {
      renderItemImagePreviews(); // empty state
    }
  }

  // ==================== ADMIN: CUPONS ====================
  async function loadAdminCoupons() {
    try {
      state.coupons = await api('/api/admin/coupons');
      renderAdminCoupons();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderAdminCoupons() {
    const tbody = $('#admin-coupons-tbody');
    if (state.coupons.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="muted">Nenhum cupom cadastrado ainda.</td></tr>`;
      return;
    }

    tbody.innerHTML = state.coupons.map(c => {
      const benefit = c.benefit_type === 'percent'
        ? `${c.benefit_value}% de desconto`
        : c.benefit_type === 'fixed'
          ? `${formatMoney(c.benefit_value)} de desconto`
          : `Desbloqueia: ${c.unlock_item_name || 'Item #' + c.unlock_item_id}`;
      const cats = c.applies_to_all
        ? 'Todas as categorias'
        : (c.tags.map(t => t.name).join(', ') || 'Nenhuma');
      const cartRuleLabels = {
        single_item_multi_qty: 'um item / várias unidades',
        multi_item_multi_qty: 'vários itens / várias unidades',
        multi_item_single_qty: 'vários itens / uma unidade cada',
        single_item_single_qty: 'um item / uma unidade'
      };
      const rule = c.usage_rule === 'once_per_player'
        ? `Uso único / jogador — ${cartRuleLabels[c.cart_rule] || cartRuleLabels.multi_item_multi_qty}`
        : 'Ilimitado';

      return `
        <tr>
          <td><strong class="gold-text">${escapeHtml(c.code)}</strong></td>
          <td>${escapeHtml(benefit)}</td>
          <td>${escapeHtml(cats)}</td>
          <td>${escapeHtml(rule)} <small class="muted">(${c.usage_count} usos)</small></td>
          <td><span class="stock-pill ${c.active ? 'in' : 'sold'}">${c.active ? 'Ativo' : 'Inativo'}</span></td>
          <td>
            <div class="admin-row-actions">
              <button class="btn btn-outline btn-xs sfx-interactive" data-edit-coupon="${c.id}">Editar</button>
              <button class="btn btn-danger btn-xs sfx-interactive" data-delete-coupon="${c.id}">Excluir</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    tbody.querySelectorAll('[data-edit-coupon]').forEach(btn => {
      btn.addEventListener('click', () => openCouponModal(Number(btn.dataset.editCoupon)));
    });
    tbody.querySelectorAll('[data-delete-coupon]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Excluir este cupom permanentemente?')) return;
        try {
          await api(`/api/admin/coupons/${btn.dataset.deleteCoupon}`, { method: 'DELETE' });
          showToast('Cupom excluído.', 'success');
          await loadAdminCoupons();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  }

  function updateCouponModalFields() {
    const type = $('#coupon-benefit-type').value;
    const isUnlock = type === 'unlock_item';
    $('#coupon-value-group').classList.toggle('hidden', isUnlock);
    $('#coupon-unlock-group').classList.toggle('hidden', !isUnlock);
    $('#coupon-value-label').textContent = type === 'percent' ? 'Porcentagem (%)' : 'Valor Fixo (Rublos)';

    const appliesAll = $('#coupon-applies-all').value === '1';
    $('#coupon-tags-wrap').classList.toggle('hidden', appliesAll || isUnlock);
  }

  function openCouponModal(couponId = null) {
    const c = couponId ? state.coupons.find(x => x.id === couponId) : null;
    $('#modal-coupon-title').textContent = c ? 'Editar Cupom' : 'Novo Cupom / Código Secreto';
    $('#coupon-id').value = c ? c.id : '';
    $('#coupon-code').value = c ? c.code : '';
    $('#coupon-benefit-type').value = c ? c.benefit_type : 'percent';
    $('#coupon-benefit-value').value = c ? c.benefit_value : 10;
    $('#coupon-usage-rule').value = c ? c.usage_rule : 'once_per_player';
    $('#coupon-cart-rule').value = c ? (c.cart_rule || 'multi_item_multi_qty') : 'multi_item_multi_qty';
    $('#coupon-applies-all').value = c ? (c.applies_to_all ? '1' : '0') : '1';
    $('#coupon-active').value = c ? (c.active ? '1' : '0') : '1';

    $('#coupon-unlock-item').innerHTML = state.items.map(i => `
      <option value="${i.id}" ${c && c.unlock_item_id === i.id ? 'selected' : ''}>${escapeHtml(i.name)}</option>
    `).join('');

    const selectedTags = new Set(c ? (c.tag_ids || []) : []);
    $('#coupon-tags-checkboxes').innerHTML = state.tags.map(t => `
      <label class="tag-checkbox-label">
        <input type="checkbox" value="${t.id}" ${selectedTags.has(t.id) ? 'checked' : ''} />
        <span>${escapeHtml(t.name)}</span>
      </label>
    `).join('');

    updateCouponModalFields();
    openModal('modal-coupon');
  }

  // ==================== ADMIN: TAGS ====================
  function renderAdminTags() {
    const wrap = $('#admin-tags-list');
    wrap.innerHTML = state.tags.map(t => `
      <div class="admin-tag-card">
        <div>
          <strong>${escapeHtml(t.name)}</strong>
          <div class="muted">${t.item_count} ${t.item_count === 1 ? 'item' : 'itens'}</div>
        </div>
        <button class="btn btn-danger btn-sm sfx-interactive" data-delete-tag="${t.id}">Excluir</button>
      </div>
    `).join('');

    wrap.querySelectorAll('[data-delete-tag]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Remover esta categoria (tag)?')) return;
        try {
          await api(`/api/tags/${btn.dataset.deleteTag}`, { method: 'DELETE' });
          showToast('Categoria removida.', 'success');
          await loadCatalog();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  }

  // ==================== ADMIN: CONTRATOS ====================
  function renderAdminContracts() {
    const list = $('#admin-contracts-list');
    if (state.contracts.length === 0) {
      list.innerHTML = `<div class="empty-state">Nenhum contrato publicado.</div>`;
      return;
    }

    list.innerHTML = state.contracts.map(c => {
      const acceptNames = (c.acceptances || []).map(a => a.display_name).join(', ');
      return `
        <div class="admin-row">
          <img class="admin-thumb" src="${escapeHtml(c.image_url || '/img/contract-necroterio.svg')}" alt="${escapeHtml(c.title)}" />
          <div class="admin-row-info">
            <h4>${escapeHtml(c.title)} — <span class="gold-text">${formatMoney(c.reward_money)}</span></h4>
            <p>
              Dificuldade: <strong>${escapeHtml(c.difficulty)}</strong> •
              <span class="stock-pill ${c.status === 'open' ? 'in' : 'sold'}">${c.status === 'open' ? 'Aberto' : 'Encerrado'}</span> •
              Aceito por: <strong>${acceptNames ? escapeHtml(acceptNames) : 'Ninguém ainda'}</strong>
            </p>
          </div>
          <div class="admin-row-actions">
            <button class="btn btn-outline btn-sm sfx-interactive" data-toggle-contract="${c.id}" data-next-status="${c.status === 'open' ? 'closed' : 'open'}">
              ${c.status === 'open' ? 'Encerrar' : 'Reabrir'}
            </button>
            <button class="btn btn-outline btn-sm sfx-interactive" data-edit-contract="${c.id}">Editar</button>
            <button class="btn btn-danger btn-sm sfx-interactive" data-delete-contract="${c.id}">Excluir</button>
          </div>
        </div>
      `;
    }).join('');

    list.querySelectorAll('[data-toggle-contract]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/contracts/${btn.dataset.toggleContract}/status`, {
            method: 'PATCH',
            body: { status: btn.dataset.nextStatus }
          });
          showToast('Status do contrato atualizado.', 'success');
          await loadContracts();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    list.querySelectorAll('[data-edit-contract]').forEach(btn => {
      btn.addEventListener('click', () => openContractModal(Number(btn.dataset.editContract)));
    });

    list.querySelectorAll('[data-delete-contract]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Excluir este contrato permanentemente?')) return;
        try {
          await api(`/api/contracts/${btn.dataset.deleteContract}`, { method: 'DELETE' });
          showToast('Contrato excluído.', 'success');
          await loadContracts();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  }

  function openContractModal(contractId = null) {
    const c = contractId ? state.contracts.find(x => x.id === contractId) : null;
    $('#modal-contract-title').textContent = c ? 'Editar Contrato' : 'Novo Contrato';
    $('#contract-id').value = c ? c.id : '';
    $('#contract-title').value = c ? c.title : '';
    $('#contract-description').value = c ? c.description : '';
    $('#contract-difficulty').value = c ? c.difficulty : 'Perigoso';
    $('#contract-reward-money').value = c ? c.reward_money : 0;
    $('#contract-reward-extras').value = c ? (c.reward_extras || '') : '';
    $('#contract-deadline').value = c ? (c.deadline || '') : '';
    $('#contract-status').value = c ? c.status : 'open';
    $('#contract-punishment').value = c ? (c.punishment || '') : '';
    $('#contract-image').value = '';
    resetContractCrop();
    openModal('modal-contract');
    if (c) {
      const cardUrl = c.image_url || '';
      const hasCustom = cardUrl.startsWith('/uploads/');
      if (hasCustom) {
        loadContractCropSource(c.image_original_url || cardUrl, {
          kind: 'existing',
          card: c.image_crop || { x: 0, y: 0, zoom: 1 },
          modal: c.image_modal_crop || { x: 0, y: 0, zoom: 1 }
        });
      }
    }
  }

  // ==================== ADMIN: JOGADORES ====================
  async function loadAdminPlayers() {
    try {
      state.players = await api('/api/admin/players');
      renderAdminOverview();
      renderAdminPlayers();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderAdminPlayers() {
    const wrap = $('#admin-players-list');
    if (state.players.length === 0) {
      wrap.innerHTML = `<div class="empty-state">Nenhum jogador cadastrado ainda. Use a aba "Criar Perfil".</div>`;
      return;
    }

    const repPresets = ['Freguês Curioso', 'Bom Pagador', 'Cliente de Sangue', 'Sócio das Sombras', 'Devedor Marcado'];

    wrap.innerHTML = state.players.map(p => `
      <div class="player-card" data-player-card="${p.id}">
        <div class="player-card-header">
          <div>
            <h4>${escapeHtml(p.display_name)}</h4>
            <small>@${escapeHtml(p.username)} • Gasto: ${formatMoney(p.total_spent)} • Contratos: ${p.contracts_count}</small>
          </div>
          <div class="player-balance-big">${formatMoney(p.balance)}</div>
        </div>

        <div class="player-section-box">
          <span class="player-section-title">Nome do Personagem</span>
          <div class="player-balance-controls">
            <input type="text" value="${escapeHtml(p.display_name)}" data-player-name-input="${p.id}" />
            <button class="btn btn-outline btn-xs sfx-interactive" data-save-player-name="${p.id}">Alterar Nome</button>
          </div>
        </div>

        <div class="player-section-box">
          <span class="player-section-title">Carteira em Rublos (Notifica em tempo real)</span>
          <div class="quick-rubles-row">
            <button class="btn btn-outline btn-xs sfx-interactive" data-quick-bal="${p.id}" data-mode="add" data-amt="100">+100</button>
            <button class="btn btn-outline btn-xs sfx-interactive" data-quick-bal="${p.id}" data-mode="add" data-amt="500">+500</button>
            <button class="btn btn-outline btn-xs sfx-interactive" data-quick-bal="${p.id}" data-mode="add" data-amt="1000">+1000</button>
            <button class="btn btn-danger btn-xs sfx-interactive" data-quick-bal="${p.id}" data-mode="sub" data-amt="100">-100</button>
          </div>
          <div class="player-balance-controls">
            <input type="number" step="0.01" placeholder="Valor em Rublos" data-bal-input="${p.id}" />
            <button class="btn btn-gold btn-xs sfx-interactive" data-bal-btn="${p.id}" data-mode="add">Adicionar</button>
            <button class="btn btn-danger btn-xs sfx-interactive" data-bal-btn="${p.id}" data-mode="sub">Remover</button>
            <button class="btn btn-outline btn-xs sfx-interactive" data-bal-btn="${p.id}" data-mode="set">Definir</button>
          </div>
        </div>

        <div class="player-section-box">
          <span class="player-section-title">Avaliação do Mercante</span>
          <div class="form-group">
            <label>Título / Reputação</label>
            <input type="text" list="rep-presets-list-${p.id}" value="${escapeHtml(p.reputation_title)}" data-rep-title="${p.id}" />
            <datalist id="rep-presets-list-${p.id}">
              ${repPresets.map(r => `<option value="${escapeHtml(r)}"></option>`).join('')}
            </datalist>
          </div>
          <div class="form-group" style="margin-bottom: 10px;">
            <label>Nota do Mercador</label>
            <textarea rows="2" data-rep-note="${p.id}">${escapeHtml(p.merchant_note)}</textarea>
          </div>
          <button class="btn btn-gold btn-sm sfx-interactive" data-save-rep="${p.id}">Salvar Avaliação</button>
        </div>

        <div class="admin-row-actions">
          <button class="btn btn-outline btn-sm sfx-interactive" data-view-player="${p.id}">Histórico</button>
          <button class="btn btn-outline btn-sm sfx-interactive" data-reset-pass="${p.id}">Nova Senha</button>
          <button class="btn btn-danger btn-sm sfx-interactive" data-delete-player="${p.id}">Remover</button>
        </div>
      </div>
    `).join('');

    wrap.querySelectorAll('[data-save-player-name]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.savePlayerName);
        const display_name = wrap.querySelector(`[data-player-name-input="${id}"]`).value.trim();
        try {
          await api(`/api/admin/players/${id}/name`, { method: 'PATCH', body: { display_name } });
          showToast('Nome do jogador atualizado!', 'success');
          await loadAdminPlayers();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    async function updatePlayerBalance(id, mode, amount) {
      if (Number.isNaN(amount)) {
        showToast('Digite um valor numérico válido em Rublos.', 'error');
        return;
      }
      try {
        await api(`/api/admin/players/${id}/balance`, { method: 'PATCH', body: { mode, amount } });
        showToast('Saldo em Rublos atualizado! Jogador notificado em tempo real.', 'success');
        await loadAdminPlayers();
      } catch (err) {
        showToast(err.message, 'error');
      }
    }

    wrap.querySelectorAll('[data-quick-bal]').forEach(btn => {
      btn.addEventListener('click', () => updatePlayerBalance(Number(btn.dataset.quickBal), btn.dataset.mode, Number(btn.dataset.amt)));
    });
    wrap.querySelectorAll('[data-bal-btn]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = Number(btn.dataset.balBtn);
        const val = Number(wrap.querySelector(`[data-bal-input="${id}"]`).value);
        updatePlayerBalance(id, btn.dataset.mode, val);
      });
    });

    wrap.querySelectorAll('[data-save-rep]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.saveRep);
        const reputation_title = wrap.querySelector(`[data-rep-title="${id}"]`).value;
        const merchant_note = wrap.querySelector(`[data-rep-note="${id}"]`).value;
        try {
          await api(`/api/admin/players/${id}/reputation`, { method: 'PATCH', body: { reputation_title, merchant_note } });
          showToast('Avaliação do mercador salva!', 'success');
          await loadAdminPlayers();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    wrap.querySelectorAll('[data-view-player]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          const data = await api(`/api/admin/players/${btn.dataset.viewPlayer}/details`);
          $('#player-details-title').textContent = `Registro: ${data.player.display_name}`;
          const purchasesHtml = data.purchases.length
            ? data.purchases.map(pr => `<li><strong>${escapeHtml(pr.item_name)}</strong> (${pr.quantity}x) — ${formatMoney(pr.total_price)} <small class="muted">${escapeHtml(pr.purchased_at)}</small></li>`).join('')
            : '<li class="muted">Nenhuma compra ainda.</li>';
          const inventoryHtml = data.player.share_inventory
            ? (data.inventory.length
              ? data.inventory.map(item => `<li><strong>${escapeHtml(item.item_name)}</strong> — ${item.quantity} un. <small class="muted">Última compra: ${escapeHtml(item.last_purchased_at)}</small></li>`).join('')
              : '<li class="muted">Nenhum item disponível no inventário.</li>')
            : '<li class="muted">O jogador não autorizou a visualização do inventário.</li>';
          const contractsHtml = data.contracts.length
            ? data.contracts.map(c => `<li><strong>${escapeHtml(c.title)}</strong> (${escapeHtml(c.difficulty)}) — ${formatMoney(c.reward_money)} <small class="muted">${escapeHtml(c.accepted_at)}</small></li>`).join('')
            : '<li class="muted">Nenhum contrato aceito ainda.</li>';

          $('#player-details-body').innerHTML = `
            <p><strong>Saldo atual:</strong> <span class="gold-text">${formatMoney(data.player.balance)}</span></p>
            <h4 class="gold-text mt-20">Inventário Atual</h4>
            <ul>${inventoryHtml}</ul>
            <h4 class="gold-text mt-20">Compras</h4>
            <ul>${purchasesHtml}</ul>
            <h4 class="gold-text mt-20">Contratos Aceitos</h4>
            <ul>${contractsHtml}</ul>
          `;
          openModal('modal-player-details');
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    wrap.querySelectorAll('[data-reset-pass]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const newPass = prompt('Digite a nova senha para este jogador:');
        if (!newPass) return;
        try {
          await api(`/api/admin/players/${btn.dataset.resetPass}/password`, { method: 'PATCH', body: { password: newPass } });
          showToast('Senha do jogador redefinida.', 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    wrap.querySelectorAll('[data-delete-player]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Remover esta conta de jogador permanentemente?')) return;
        try {
          await api(`/api/admin/players/${btn.dataset.deletePlayer}`, { method: 'DELETE' });
          showToast('Conta removida.', 'success');
          await loadAdminPlayers();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  }

  // ==================== ADMIN: LOG DE ATIVIDADES ====================
  async function loadActivityLogs() {
    try {
      state.activityLogs = await api('/api/admin/activity-logs');
      renderActivityFeed();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderActivityFeed() {
    const feed = $('#admin-activity-feed');
    if (!feed) return;
    if (state.activityLogs.length === 0) {
      feed.innerHTML = `<div class="empty-state">Nenhuma atividade registrada até o momento.</div>`;
      return;
    }

    feed.innerHTML = state.activityLogs.map(log => `
      <div class="activity-item type-${escapeHtml(log.type)}">
        <div>
          <strong>${escapeHtml(log.description)}</strong>
        </div>
        <span class="activity-time">${escapeHtml(log.created_at)}</span>
      </div>
    `).join('');
  }

  async function loadAudioStatus() {
    try {
      const status = await api('/api/audio-status');
      $('#audio-status-list').innerHTML = Object.entries(status).map(([file, exists]) => `
        <div class="audio-status-item">
          <span>${escapeHtml(file)}</span>
          <span class="${exists ? 'status-ok' : 'status-missing'}">${exists ? 'Ativo ✓' : 'Ausente'}</span>
        </div>
      `).join('');
    } catch (_) {}
  }

  // ==================== EVENT BINDINGS ====================
  function bindEvents() {
    $('#login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      window.AgioAudio?.unlock();

      const errEl = $('#login-error');
      errEl.classList.add('hidden');
      try {
        const data = await api('/api/auth/login', {
          method: 'POST',
          body: {
            username: $('#login-username').value.trim(),
            password: $('#login-password').value
          }
        });
        await enterApp(data.user, true);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });

    $('#btn-logout').addEventListener('click', async () => {
      if (state.sse) state.sse.close();
      await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
      window.AgioAudio?.resetMerchantGreeting();
      state.user = null;
      state.activeCoupon = null;
      $('#app-shell').classList.add('hidden');
      $('#login-screen').classList.remove('hidden');
      $('#login-password').value = '';
    });

    $$('.nav-tab').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    $$('.profile-section-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        $$('.profile-section-tab').forEach(tab => tab.classList.toggle('active', tab === btn));
        $$('.profile-section-panel').forEach(panel => panel.classList.toggle('active', panel.id === `profile-section-${btn.dataset.profileSection}`));
      });
    });
    $('#profile-share-inventory').addEventListener('change', async (event) => {
      try {
        await api('/api/profile/inventory-visibility', {
          method: 'PATCH',
          body: { share_inventory: event.target.checked }
        });
        showToast(event.target.checked ? 'O Mestre agora pode ver seu inventário.' : 'Seu inventário está privado para o Mestre.', 'success');
      } catch (err) {
        event.target.checked = !event.target.checked;
        showToast(err.message, 'error');
      }
    });

    $$('.admin-tab').forEach(btn => {
      btn.addEventListener('click', () => switchAdminSubTab(btn.dataset.adminTab));
    });

    $('#shop-search').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderShopSections();
    });
    $('#admin-item-search').addEventListener('input', (e) => {
      state.adminItemSearch = e.target.value;
      renderAdminStockTable();
    });

    $('#shop-sort').addEventListener('change', (e) => {
      state.sortOrder = e.target.value;
      renderShopSections();
    });
    $('#btn-clear-tags').addEventListener('click', () => {
      state.selectedTagIds.clear();
      state.searchQuery = '';
      $('#shop-search').value = '';
      renderShopTagFilters();
      renderShopSections();
    });

    // Cupons (Loja e Sacola)
    $('#shop-coupon-form').addEventListener('submit', (e) => {
      e.preventDefault();
      applyCouponCode($('#shop-coupon-input').value);
    });
    $('#btn-remove-coupon').addEventListener('click', clearActiveCoupon);
    $('#cart-coupon-form').addEventListener('submit', (e) => {
      e.preventDefault();
      applyCouponCode($('#cart-coupon-input').value);
    });

    // Cart Drawer
    $('#btn-open-cart').addEventListener('click', () => {
      updateCartUI();
      $('#cart-drawer').classList.remove('hidden');
    });
    $('#btn-close-cart').addEventListener('click', () => $('#cart-drawer').classList.add('hidden'));
    $('#cart-backdrop').addEventListener('click', () => $('#cart-drawer').classList.add('hidden'));
    $('#btn-checkout').addEventListener('click', checkoutCart);

    // Fechar qualquer modal (inclusive o pop-up largo de histórico)
    $$('[data-close-modal]').forEach(el => {
      el.addEventListener('click', () => closeModal(el.dataset.closeModal));
    });

    // Editar próprio nome no perfil
    $('#btn-toggle-edit-name').addEventListener('click', () => {
      $('#form-edit-own-name').classList.toggle('hidden');
      $('#input-own-name').focus();
    });
    $('#btn-cancel-edit-name').addEventListener('click', () => {
      $('#form-edit-own-name').classList.add('hidden');
    });
    $('#form-edit-own-name').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/profile/name', {
          method: 'PATCH',
          body: { display_name: $('#input-own-name').value.trim() }
        });
        state.user = res.user;
        updateWalletUI();
        $('#form-edit-own-name').classList.add('hidden');
        showToast('Seu nome foi atualizado!', 'success');
        await loadProfile();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Aceite irreversível contrato
    $('#btn-confirm-accept-contract').addEventListener('click', confirmAcceptContract);

    // Admin: novo item
    $('#item-exclusive').addEventListener('change', () => {
      $('#item-visibility-wrap').classList.toggle('hidden', $('#item-exclusive').value !== '1');
    });
    $('#item-images').addEventListener('change', (e) => {
      addFilesToItemSlots(Array.from(e.target.files || []));
      e.target.value = ''; // permite selecionar o mesmo arquivo novamente
    });
    $('#item-image-ratio').addEventListener('change', () => {
      // Mantém as imagens e crops atuais, apenas re-renderiza no novo formato
      renderItemImagePreviews();
    });
    window.addEventListener('resize', () => {
      updateShopCarouselCardWidths();
      const modal = $('#modal-item');
      if (modal && !modal.classList.contains('hidden') && itemImageSlots.length) {
        renderItemImagePreviews();
      }
    });
    $('#btn-new-item').addEventListener('click', () => openItemModal(null));
    $('#form-item').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = $('#item-id').value;
      if (itemImageSlots.length === 0) {
        showToast('Selecione ao menos 1 imagem para o item.', 'error');
        return;
      }
      if (itemImageSlots.length > 3) {
        showToast('Cada item pode ter no máximo 3 imagens.', 'error');
        return;
      }

      const fd = new FormData();
      fd.append('name', $('#item-name').value.trim());
      fd.append('description', $('#item-description').value.trim());
      fd.append('effects', $('#item-effects').value.trim());
      fd.append('history_lore', $('#item-history-lore').value.trim());
      fd.append('image_ratio', $('#item-image-ratio').value);
      fd.append('price', $('#item-price').value);
      fd.append('estoque_inicial', $('#item-estoque-inicial').value);
      fd.append('estoque_atual', $('#item-estoque-atual').value);
      fd.append('in_stock', $('#item-stock').value);
      fd.append('is_exclusive', $('#item-exclusive').value);

      const tagIds = Array.from($('#item-tags-checkboxes').querySelectorAll('input:checked')).map(cb => Number(cb.value));
      fd.append('tag_ids', JSON.stringify(tagIds));

      const visIds = Array.from($('#item-visibility-checkboxes').querySelectorAll('input:checked')).map(cb => Number(cb.value));
      fd.append('visible_user_ids', JSON.stringify(visIds));

      try {
        const displaySlotIndexes = [];
        const originalSlotIndexes = [];
        const galleryMeta = [];

        for (let index = 0; index < itemImageSlots.length; index++) {
          const slot = itemImageSlots[index];
          const rendered = await renderCroppedFileFromSlot(slot, index);
          slot.crop = rendered.crop;

          fd.append('images', rendered.file);
          displaySlotIndexes.push(index);

          if (slot.kind === 'new' && slot.file) {
            fd.append('original_images', slot.file);
            originalSlotIndexes.push(index);
          }

          galleryMeta.push({
            slot: index,
            image_url: slot.kind === 'existing' ? slot.displayUrl : '',
            original_url: slot.kind === 'existing' ? slot.originalUrl : '',
            crop: rendered.crop
          });
        }

        fd.append('new_file_slot_indexes', JSON.stringify(displaySlotIndexes));
        fd.append('original_file_slot_indexes', JSON.stringify(originalSlotIndexes));
        fd.append('gallery_meta', JSON.stringify(galleryMeta));

        await api(id ? `/api/items/${id}` : '/api/items', {
          method: id ? 'PUT' : 'POST',
          body: fd
        });
        clearItemImagePreviews();
        $('#item-images').value = '';
        closeModal('modal-item');
        showToast(id ? 'Item atualizado!' : 'Novo item adicionado ao acervo!', 'success');
        await loadCatalog();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Admin: cupons
    $('#btn-new-coupon').addEventListener('click', () => openCouponModal(null));
    $('#coupon-benefit-type').addEventListener('change', updateCouponModalFields);
    $('#coupon-applies-all').addEventListener('change', updateCouponModalFields);
    $('#form-coupon').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = $('#coupon-id').value;
      const tagIds = Array.from($('#coupon-tags-checkboxes').querySelectorAll('input:checked')).map(cb => Number(cb.value));
      const payload = {
        code: $('#coupon-code').value.trim().toUpperCase(),
        benefit_type: $('#coupon-benefit-type').value,
        benefit_value: Number($('#coupon-benefit-value').value) || 0,
        unlock_item_id: $('#coupon-benefit-type').value === 'unlock_item' ? Number($('#coupon-unlock-item').value) : null,
        applies_to_all: $('#coupon-applies-all').value === '1',
        usage_rule: $('#coupon-usage-rule').value,
        cart_rule: $('#coupon-cart-rule').value,
        active: $('#coupon-active').value === '1',
        tag_ids: tagIds
      };

      try {
        await api(id ? `/api/admin/coupons/${id}` : '/api/admin/coupons', {
          method: id ? 'PUT' : 'POST',
          body: payload
        });
        closeModal('modal-coupon');
        showToast(id ? 'Cupom atualizado!' : 'Cupom criado com sucesso!', 'success');
        await loadAdminCoupons();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Admin: nova tag
    $('#form-new-tag').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/tags', { method: 'POST', body: { name: $('#new-tag-name').value.trim() } });
        $('#new-tag-name').value = '';
        showToast('Nova categoria criada e publicada na loja!', 'success');
        await loadCatalog();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Admin: novo contrato
    $('#btn-new-contract').addEventListener('click', () => openContractModal(null));
    bindContractCropStage('card');
    bindContractCropStage('modal');
    $('#contract-image').addEventListener('change', () => {
      const file = $('#contract-image').files[0];
      if (!file) return;
      if (file.type && !file.type.startsWith('image/')) {
        showToast('Apenas arquivos de imagem são permitidos.', 'error');
        $('#contract-image').value = '';
        return;
      }
      if (contractCropObjectUrl) { try { URL.revokeObjectURL(contractCropObjectUrl); } catch(_){} }
      contractCropObjectUrl = URL.createObjectURL(file);
      loadContractCropSource(contractCropObjectUrl, { file, kind: 'new' });
    });
    $('#form-contract').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = $('#contract-id').value;
      const fd = new FormData();
      fd.append('title', $('#contract-title').value.trim());
      fd.append('description', $('#contract-description').value.trim());
      fd.append('difficulty', $('#contract-difficulty').value);
      fd.append('reward_money', $('#contract-reward-money').value);
      fd.append('reward_extras', $('#contract-reward-extras').value.trim());
      fd.append('deadline', $('#contract-deadline').value.trim());
      fd.append('status', $('#contract-status').value);
      fd.append('punishment', $('#contract-punishment').value.trim());
      if (contractCrop.originalUrl) {
        if (contractCrop.file) fd.append('image', contractCrop.file);
        try {
          const cardRender = await renderCroppedImage(contractCrop.originalUrl, contractStageEl('card'), contractCrop.card, CONTRACT_CARD_RATIO, 800, 420);
          const modalRender = await renderCroppedImage(contractCrop.originalUrl, contractStageEl('modal'), contractCrop.modal, CONTRACT_MODAL_RATIO, 1200, 2133);
          fd.append('card_image', new File([cardRender.blob], 'contrato-card.jpg', { type: 'image/jpeg' }));
          fd.append('modal_image', new File([modalRender.blob], 'contrato-modal.jpg', { type: 'image/jpeg' }));
          fd.append('image_crop_json', JSON.stringify(cardRender.crop));
          fd.append('image_modal_crop_json', JSON.stringify(modalRender.crop));
        } catch (err) {
          showToast(err.message || 'Falha ao gerar o recorte da imagem do contrato.', 'error');
          return;
        }
      }

      try {
        await api(id ? `/api/contracts/${id}` : '/api/contracts', {
          method: id ? 'PUT' : 'POST',
          body: fd
        });
        closeModal('modal-contract');
        showToast(id ? 'Contrato atualizado!' : 'Contrato publicado no mural!', 'success');
        await loadContracts();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Admin: criar perfil
    $('#form-new-player').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/players', {
          method: 'POST',
          body: {
            username: $('#player-username').value.trim(),
            display_name: $('#player-display-name').value.trim(),
            password: $('#player-password').value,
            balance: Number($('#player-balance').value) || 0,
            reputation_title: $('#player-reputation').value.trim(),
            merchant_note: $('#player-merchant-note').value.trim()
          }
        });
        e.target.reset();
        $('#player-balance').value = '500';
        $('#player-reputation').value = 'Recém-Chegado';
        showToast('Perfil de jogador criado com sucesso!', 'success');
        await loadAdminPlayers();
        switchAdminSubTab('players');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Admin: logs & senha
    $('#btn-refresh-logs').addEventListener('click', loadActivityLogs);
    $('#form-admin-password').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/change-password', {
          method: 'PATCH',
          body: { password: $('#admin-new-password').value }
        });
        $('#admin-new-password').value = '';
        showToast('Senha do Mestre atualizada com sucesso!', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }

  initImmersionControls();
  bindEvents();
  checkExistingSession();
})();
