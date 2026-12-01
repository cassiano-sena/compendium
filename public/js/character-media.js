/* ============================================================================
   ESTÚDIO VISUAL DE PERSONAGENS: SPLASH ART, ÍCONE & TOKEN PERSONALIZADO
   - Suporte a importação (arquivo local PNG/JPG/WebP/GIF/SVG, Drag & Drop ou URL)
   - Ajuste não-destrutivo em tempo real: Zoom (1x-3x), Posição X/Y, Espelhamento e Anel
   - Opção de assentar recorte direto em PNG via Canvas + Lightbox em tela cheia
   - Sincroniza ficha, lista, gaveta, tokens no Tabletop e HUD de Iniciativa
   ============================================================================ */

(function (global) {
    'use strict';

    const DEFAULT_SPLASH_FIT = { zoom: 1, x: 50, y: 20, flipX: false };
    const DEFAULT_ICON_FIT = { zoom: 1, x: 50, y: 20, flipX: false };
    const DEFAULT_TOKEN_FIT = { zoom: 1, x: 50, y: 20, flipX: false, ringColor: '' };

    const SLOT_META = {
        splash: {
            title: 'Splash Art (Ilustração)',
            imgField: 'splashArtImg',
            fitField: 'splashArtFit',
            aspectLabel: 'Cartão / Retrato amplo (recomendado até 1600px)',
            maxCanvasSpan: 1600,
            defaults: DEFAULT_SPLASH_FIT
        },
        icon: {
            title: 'Ícone / Avatar',
            imgField: 'iconImg',
            fitField: 'iconFit',
            aspectLabel: 'Lista lateral, cabeçalho e Iniciativa (1:1)',
            maxCanvasSpan: 512,
            defaults: DEFAULT_ICON_FIT
        },
        token: {
            title: 'Token do Tabletop',
            imgField: 'tokenImg',
            fitField: 'tokenFit',
            aspectLabel: 'Peça circular no mapa tático (1:1)',
            maxCanvasSpan: 512,
            defaults: DEFAULT_TOKEN_FIT
        }
    };

    let studioDraft = null; // { charId, tab, slots: { splash: {img, fit}, icon: {img, fit}, token: {img, fit} } }

    function _getChars() {
        try { if (typeof charactersData !== 'undefined' && Array.isArray(charactersData)) return charactersData; } catch (e) {}
        return Array.isArray(global.charactersData) ? global.charactersData : [];
    }
    function _getTabletop() {
        try { if (typeof tabletopState !== 'undefined' && tabletopState) return tabletopState; } catch (e) {}
        return global.tabletopState || null;
    }
    function _getCombatCards() {
        try { if (typeof combatCards !== 'undefined' && Array.isArray(combatCards)) return combatCards; } catch (e) {}
        return Array.isArray(global.combatCards) ? global.combatCards : [];
    }
    function _getActiveModule() {
        try { if (typeof activeModule !== 'undefined') return activeModule; } catch (e) {}
        return global.activeModule;
    }
    function _getNet() {
        try { if (typeof CompendioNetAdapter !== 'undefined' && CompendioNetAdapter) return CompendioNetAdapter; } catch (e) {}
        return global.CompendioNetAdapter || null;
    }
    function _canAccessSheet(c) {
        if (typeof canAccessFullCharacterSheet === 'function') return canAccessFullCharacterSheet(c);
        if (typeof global.canAccessFullCharacterSheet === 'function') return global.canAccessFullCharacterSheet(c);
        return true;
    }
    function _getOwnerColor(ownerId) {
        if (!ownerId) return '#d8b467';
        if (typeof getPlayerColor === 'function') return getPlayerColor(ownerId);
        if (typeof global.getPlayerColor === 'function') return global.getPlayerColor(ownerId);
        return '#d8b467';
    }
    function _saveAll() {
        if (typeof saveLocalPersistence === 'function') saveLocalPersistence();
        else if (typeof global.saveLocalPersistence === 'function') global.saveLocalPersistence();
    }
    function _rerenderViews() {
        if (typeof renderCharacterModule === 'function') renderCharacterModule();
        else if (typeof global.renderCharacterModule === 'function') global.renderCharacterModule();
        if (_getActiveModule() === 'tabletop') {
            if (typeof renderTabletopModule === 'function') renderTabletopModule();
            else if (typeof global.renderTabletopModule === 'function') global.renderTabletopModule();
        }
        if (typeof refreshTabletopInitiativeWidget === 'function') refreshTabletopInitiativeWidget();
        else if (typeof global.refreshTabletopInitiativeWidget === 'function') global.refreshTabletopInitiativeWidget();
    }

    function _esc(s) {
        if (typeof escapeHtmlText === 'function') return escapeHtmlText(s);
        if (typeof global.escapeHtmlText === 'function') return global.escapeHtmlText(s);
        return String(s ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function _notify(msg) {
        if (typeof showToast === 'function') showToast(msg);
        else if (typeof global.showToast === 'function') global.showToast(msg);
    }

    function _clamp(n, min, max, fallback) {
        const v = Number(n);
        return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;
    }

    function normalizeMediaFit(rawFit, kind = 'icon') {
        const base = SLOT_META[kind]?.defaults || DEFAULT_ICON_FIT;
        const src = (rawFit && typeof rawFit === 'object') ? rawFit : {};
        const out = {
            zoom: Math.round(_clamp(src.zoom, 1, 3, base.zoom) * 100) / 100,
            x: Math.round(_clamp(src.x, 0, 100, base.x) * 10) / 10,
            y: Math.round(_clamp(src.y, 0, 100, base.y) * 10) / 10,
            flipX: Boolean(src.flipX)
        };
        if (kind === 'token') {
            out.ringColor = (typeof src.ringColor === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(src.ringColor.trim()))
                ? src.ringColor.trim()
                : '';
        }
        return out;
    }

    function ensureCharacterMediaFields(c) {
        if (!c || typeof c !== 'object') return c;
        c.splashArtImg = typeof c.splashArtImg === 'string' ? c.splashArtImg.trim() : '';
        c.iconImg = typeof c.iconImg === 'string' ? c.iconImg.trim() : '';
        c.tokenImg = typeof c.tokenImg === 'string' ? c.tokenImg.trim() : '';
        c.splashArtFit = normalizeMediaFit(c.splashArtFit, 'splash');
        c.iconFit = normalizeMediaFit(c.iconFit, 'icon');
        c.tokenFit = normalizeMediaFit(c.tokenFit, 'token');
        return c;
    }

    /**
     * Resolves display sources & fit objects with sensible cross-slot fallbacks
     * while exposing whether each slot has its own customized image.
     */
    function resolveCharacterVisuals(c) {
        ensureCharacterMediaFields(c);
        if (!c) {
            return {
                splashSrc: '', splashFit: normalizeMediaFit(null, 'splash'),
                iconSrc: '', iconFit: normalizeMediaFit(null, 'icon'),
                tokenSrc: '', tokenFit: normalizeMediaFit(null, 'token'),
                hasAny: false
            };
        }
        const splashSrc = c.splashArtImg || c.iconImg || c.tokenImg || '';
        const iconSrc = c.iconImg || c.tokenImg || c.splashArtImg || '';
        const tokenSrc = c.tokenImg || c.iconImg || c.splashArtImg || '';
        return {
            splashSrc,
            splashFit: c.splashArtImg ? c.splashArtFit : (c.iconImg ? c.iconFit : c.tokenFit),
            iconSrc,
            iconFit: c.iconImg ? c.iconFit : (c.tokenImg ? c.tokenFit : c.splashArtFit),
            tokenSrc,
            tokenFit: c.tokenImg ? c.tokenFit : (c.iconImg ? c.iconFit : c.splashArtFit),
            ownSplash: Boolean(c.splashArtImg),
            ownIcon: Boolean(c.iconImg),
            ownToken: Boolean(c.tokenImg),
            hasAny: Boolean(splashSrc || iconSrc || tokenSrc)
        };
    }

    function buildFramedImgStyleCss(rawFit) {
        const f = normalizeMediaFit(rawFit, 'token');
        const sx = f.flipX ? -f.zoom : f.zoom;
        const sy = f.zoom;
        const needsTransform = f.zoom !== 1 || f.flipX;
        const transformCss = needsTransform ? `transform: scale(${sx}, ${sy}); transform-origin: ${f.x}% ${f.y}%;` : '';
        return `width:100%; height:100%; object-fit:cover; object-position:${f.x}% ${f.y}%; ${transformCss} display:block;`;
    }

    function renderCharacterAvatarThumbHtml(c, sizePx = 24, fallbackEmoji = '🛡️', extraClass = '') {
        const vis = resolveCharacterVisuals(c);
        const sz = Math.max(16, Number(sizePx) || 24);
        if (!vis.iconSrc) {
            return `<span class="char-avatar-fallback ${extraClass}" style="width:${sz}px; height:${sz}px; font-size:${Math.round(sz * 0.56)}px;">${fallbackEmoji}</span>`;
        }
        const imgStyle = buildFramedImgStyleCss(vis.iconFit);
        return `
            <span class="char-avatar-clip ${extraClass}" style="width:${sz}px; height:${sz}px;">
                <img src="${_esc(vis.iconSrc)}" alt="" style="${imgStyle}">
            </span>
        `;
    }

    function _readFileAsDataUrl(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('Falha ao ler arquivo de imagem.'));
            reader.readAsDataURL(file);
        });
    }

    function _readFileAsText(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('Falha ao ler SVG.'));
            reader.readAsText(file);
        });
    }

    function _optimizeRasterDataUrlIfHuge(rawDataUrl, maxSpan, origMime = 'image/png') {
        return new Promise((resolve) => {
            if (typeof global.Image === 'undefined' || typeof document === 'undefined') {
                resolve(rawDataUrl);
                return;
            }
            const img = new global.Image();
            img.onload = () => {
                const nw = img.naturalWidth || 0;
                const nh = img.naturalHeight || 0;
                if (!nw || !nh || (Math.max(nw, nh) <= maxSpan && rawDataUrl.length <= 520000)) {
                    resolve(rawDataUrl);
                    return;
                }
                try {
                    const ratio = Math.min(1, maxSpan / Math.max(nw, nh));
                    const w = Math.max(64, Math.round(nw * ratio));
                    const h = Math.max(64, Math.round(nh * ratio));
                    const c = document.createElement('canvas');
                    c.width = w;
                    c.height = h;
                    const ctx = c.getContext('2d');
                    if (!ctx) {
                        resolve(rawDataUrl);
                        return;
                    }
                    ctx.imageSmoothingEnabled = true;
                    ctx.imageSmoothingQuality = 'high';
                    ctx.drawImage(img, 0, 0, w, h);
                    const isJpeg = /jpe?g/i.test(origMime);
                    const encoded = isJpeg ? c.toDataURL('image/jpeg', 0.9) : c.toDataURL('image/png');
                    resolve(encoded && encoded.length < rawDataUrl.length ? encoded : rawDataUrl);
                } catch (err) {
                    resolve(rawDataUrl);
                }
            };
            img.onerror = () => resolve(rawDataUrl);
            img.src = rawDataUrl;
        });
    }

    /**
     * Converts any imported image file (SVG, PNG, JPG, WebP, GIF) into an optimized data URI.
     */
    async function processUploadedCharacterImageFile(file, kind = 'token') {
        if (!file) return '';
        const name = String(file.name || '').toLowerCase();
        const type = String(file.type || '').toLowerCase();
        if (type.includes('svg') || name.endsWith('.svg')) {
            const svgText = (await _readFileAsText(file)).trim();
            if (typeof global.svgMarkupToDataUri === 'function') {
                return global.svgMarkupToDataUri(svgText);
            }
            return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgText)}`;
        }
        const rawDataUrl = await _readFileAsDataUrl(file);
        const cap = SLOT_META[kind]?.maxCanvasSpan || 1024;
        return _optimizeRasterDataUrlIfHuge(rawDataUrl, cap, type || 'image/png');
    }

    /**
     * Renders an image + current zoom/pan/flip fit into a crisp standalone cropped PNG data URI.
     */
    function bakeAdjustedCropToPngDataUrl(srcUrl, fit, kind = 'token') {
        return new Promise((resolve, reject) => {
            if (!srcUrl || typeof global.Image === 'undefined') {
                return reject(new Error('Imagem indisponível para gerar recorte.'));
            }
            const f = normalizeMediaFit(fit, kind);
            const isSplash = kind === 'splash';
            const outW = isSplash ? 720 : 384;
            const outH = isSplash ? 960 : 384;
            const img = new global.Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => {
                try {
                    const nw = img.naturalWidth || outW;
                    const nh = img.naturalHeight || outH;
                    const canvas = document.createElement('canvas');
                    canvas.width = outW;
                    canvas.height = outH;
                    const ctx = canvas.getContext('2d');
                    if (!ctx) return reject(new Error('Canvas indisponível.'));
                    ctx.imageSmoothingEnabled = true;
                    ctx.imageSmoothingQuality = 'high';

                    const baseScale = Math.max(outW / nw, outH / nh);
                    const drawW = nw * baseScale;
                    const drawH = nh * baseScale;
                    const ox = (outW - drawW) * (f.x / 100);
                    const oy = (outH - drawH) * (f.y / 100);
                    const pivotX = outW * (f.x / 100);
                    const pivotY = outH * (f.y / 100);

                    ctx.save();
                    ctx.translate(pivotX, pivotY);
                    ctx.scale(f.flipX ? -f.zoom : f.zoom, f.zoom);
                    ctx.translate(-pivotX, -pivotY);
                    ctx.drawImage(img, ox, oy, drawW, drawH);
                    ctx.restore();

                    resolve(canvas.toDataURL('image/png'));
                } catch (err) {
                    reject(err);
                }
            };
            img.onerror = () => reject(new Error('Falha ao carregar imagem para recorte (verifique CORS se for URL externa).'));
            img.src = srcUrl;
        });
    }

    /**
     * Quick single-slot upload helper (can be triggered directly from character showcase cards).
     */
    async function quickUploadCharacterSlot(charId, kind, fileInputEl) {
        const file = fileInputEl?.files && fileInputEl.files[0];
        if (!file) return;
        const c = _getChars().find(x => x && x.id === charId);
        if (!c || !_canAccessSheet(c)) {
            _notify('🔒 Sem permissão para editar a aparência deste personagem.');
            return;
        }
        ensureCharacterMediaFields(c);
        const meta = SLOT_META[kind];
        if (!meta) return;
        try {
            const dataUrl = await processUploadedCharacterImageFile(file, kind);
            c[meta.imgField] = dataUrl;
            _syncLiveEntitiesForCharacter(c);
            _saveAll();
            _broadcastCharacterVisualUpdate(c);
            _rerenderViews();
            _notify(`✅ ${meta.title} de "${c.name}" atualizada!`);
        } catch (err) {
            _notify(`⚠️ Falha ao importar imagem: ${err.message || err}`);
        } finally {
            if (fileInputEl) fileInputEl.value = '';
        }
    }

    function _syncLiveEntitiesForCharacter(c) {
        const vis = resolveCharacterVisuals(c);
        const tt = _getTabletop();
        if (tt && Array.isArray(tt.tokens)) {
            tt.tokens.forEach(tok => {
                if (tok && tok.refId === c.id) {
                    tok.imgSrc = vis.tokenSrc;
                    tok.imgFit = Object.assign({}, vis.tokenFit);
                }
            });
        }
        const cards = _getCombatCards();
        if (Array.isArray(cards)) {
            cards.forEach(card => {
                if (card && card.charId === c.id) {
                    card.iconImg = vis.iconSrc;
                    card.iconFit = Object.assign({}, vis.iconFit);
                }
            });
        }
    }

    function _broadcastCharacterVisualUpdate(c) {
        const net = _getNet();
        if (!net) return;
        if (typeof net.sendDelta === 'function') {
            net.sendDelta({ type: 'CHARACTER_UPDATE', character: c });
        } else if (typeof net.broadcastCharacters === 'function') {
            net.broadcastCharacters();
        }
        const tt = _getTabletop();
        if (tt && Array.isArray(tt.tokens) && typeof net.broadcastTokenDelta === 'function') {
            tt.tokens.forEach(tok => {
                if (tok && tok.refId === c.id) {
                    net.broadcastTokenDelta('upsert', tok);
                }
            });
        }
    }

    /* ------------------------------------------------------------------------
       MODAL DO ESTÚDIO DE APARÊNCIA (SPLASH ART • ÍCONE • TOKEN)
       ------------------------------------------------------------------------ */
    function _ensureModalBackdropExists() {
        if (typeof document === 'undefined') return null;
        let backdrop = document.getElementById('char-media-studio-backdrop');
        if (!backdrop) {
            backdrop = document.createElement('div');
            backdrop.id = 'char-media-studio-backdrop';
            backdrop.className = 'modal-backdrop';
            backdrop.onclick = (ev) => {
                if (ev.target === backdrop) closeCharacterMediaStudio();
            };
            backdrop.innerHTML = `<div class="studio-modal" style="max-width:860px; width:min(95vw,860px);"><div id="char-media-studio-content"></div></div>`;
            document.body?.appendChild(backdrop);
        }
        return backdrop;
    }

    function openCharacterMediaStudioModal(charId, initialTab = 'splash') {
        const c = _getChars().find(x => x && x.id === charId);
        if (!c) {
            _notify('⚠️ Personagem não encontrado.');
            return;
        }
        if (!_canAccessSheet(c)) {
            _notify('🔒 Apenas o dono deste personagem ou o Mestre podem editar a aparência.');
            return;
        }
        ensureCharacterMediaFields(c);
        studioDraft = {
            charId: c.id,
            charName: c.name,
            tab: SLOT_META[initialTab] ? initialTab : 'splash',
            slots: {
                splash: { img: c.splashArtImg || '', fit: Object.assign({}, c.splashArtFit) },
                icon: { img: c.iconImg || '', fit: Object.assign({}, c.iconFit) },
                token: { img: c.tokenImg || '', fit: Object.assign({}, c.tokenFit) }
            }
        };
        const backdrop = _ensureModalBackdropExists();
        renderCharacterMediaStudioModal();
        if (backdrop) backdrop.classList.add('open');
    }

    function closeCharacterMediaStudio() {
        studioDraft = null;
        const backdrop = document.getElementById('char-media-studio-backdrop');
        if (backdrop) backdrop.classList.remove('open');
    }

    function setMediaStudioTab(tab) {
        if (!studioDraft || !SLOT_META[tab]) return;
        studioDraft.tab = tab;
        renderCharacterMediaStudioModal();
    }

    function updateMediaStudioSlotField(field, value) {
        if (!studioDraft) return;
        const slot = studioDraft.slots[studioDraft.tab];
        if (!slot) return;
        if (field === 'img') {
            slot.img = String(value || '').trim();
        } else {
            slot.fit[field] = value;
            slot.fit = normalizeMediaFit(slot.fit, studioDraft.tab);
        }
        _refreshStudioPreviewOnly();
    }

    function resetMediaStudioSlotFit() {
        if (!studioDraft) return;
        const tab = studioDraft.tab;
        const slot = studioDraft.slots[tab];
        if (!slot) return;
        slot.fit = Object.assign({}, SLOT_META[tab].defaults);
        renderCharacterMediaStudioModal();
    }

    function clearMediaStudioSlotImage() {
        if (!studioDraft) return;
        const slot = studioDraft.slots[studioDraft.tab];
        if (!slot) return;
        slot.img = '';
        renderCharacterMediaStudioModal();
    }

    function copyImageBetweenStudioSlots(sourceTab) {
        if (!studioDraft || !studioDraft.slots[sourceTab]) return;
        const srcSlot = studioDraft.slots[sourceTab];
        const destTab = studioDraft.tab;
        const destSlot = studioDraft.slots[destTab];
        const resolved = srcSlot.img || studioDraft.slots.splash.img || studioDraft.slots.icon.img || studioDraft.slots.token.img;
        if (!resolved) {
            _notify('⚠️ Nenhuma imagem disponível para copiar ainda.');
            return;
        }
        destSlot.img = resolved;
        renderCharacterMediaStudioModal();
        _notify(`📋 Imagem copiada para ${SLOT_META[destTab].title}. Agora ajuste zoom e posição como preferir!`);
    }

    async function handleStudioModalFileUpload(inputOrFiles) {
        if (!studioDraft) return;
        const file = inputOrFiles?.files ? inputOrFiles.files[0] : (Array.isArray(inputOrFiles) ? inputOrFiles[0] : inputOrFiles);
        if (!file) return;
        const tab = studioDraft.tab;
        try {
            const dataUrl = await processUploadedCharacterImageFile(file, tab);
            studioDraft.slots[tab].img = dataUrl;
            renderCharacterMediaStudioModal();
            _notify(`🖼️ Imagem carregada em ${SLOT_META[tab].title}!`);
        } catch (err) {
            _notify(`⚠️ Erro ao carregar imagem: ${err.message || err}`);
        }
    }

    async function bakeStudioSlotCrop() {
        if (!studioDraft) return;
        const tab = studioDraft.tab;
        const slot = studioDraft.slots[tab];
        if (!slot || !slot.img) {
            _notify('⚠️ Importe ou informe uma imagem primeiro.');
            return;
        }
        try {
            const pngUrl = await bakeAdjustedCropToPngDataUrl(slot.img, slot.fit, tab);
            slot.img = pngUrl;
            const prevRing = tab === 'token' ? slot.fit.ringColor : '';
            slot.fit = Object.assign({}, SLOT_META[tab].defaults);
            if (tab === 'token' && prevRing) slot.fit.ringColor = prevRing;
            renderCharacterMediaStudioModal();
            _notify('✂️ Recorte convertido em PNG ajustado com sucesso!');
        } catch (err) {
            _notify(`⚠️ ${err.message || err}`);
        }
    }

    function saveCharacterMediaStudio() {
        if (!studioDraft) return;
        const c = _getChars().find(x => x && x.id === studioDraft.charId);
        if (!c) return closeCharacterMediaStudio();
        ensureCharacterMediaFields(c);
        c.splashArtImg = studioDraft.slots.splash.img;
        c.splashArtFit = normalizeMediaFit(studioDraft.slots.splash.fit, 'splash');
        c.iconImg = studioDraft.slots.icon.img;
        c.iconFit = normalizeMediaFit(studioDraft.slots.icon.fit, 'icon');
        c.tokenImg = studioDraft.slots.token.img;
        c.tokenFit = normalizeMediaFit(studioDraft.slots.token.fit, 'token');

        _syncLiveEntitiesForCharacter(c);
        _saveAll();
        _broadcastCharacterVisualUpdate(c);
        closeCharacterMediaStudio();
        _rerenderViews();
        _notify(`🎨 Aparência de "${c.name}" salva e sincronizada!`);
    }

    function startDragAdjustStudioPreview(e) {
        if (!studioDraft || e.button !== 0) return;
        e.preventDefault();
        const slot = studioDraft.slots[studioDraft.tab];
        if (!slot || !slot.img) return;
        const startClientX = e.clientX;
        const startClientY = e.clientY;
        const origX = Number(slot.fit.x) || 50;
        const origY = Number(slot.fit.y) || 20;
        const sens = 0.28 / Math.max(1, Number(slot.fit.zoom) || 1);

        function onMove(mv) {
            const dx = (mv.clientX - startClientX) * sens;
            const dy = (mv.clientY - startClientY) * sens;
            // Arrastar para direita move o foco para a esquerda no objeto (inverso intuitivo de câmera/enquadramento)
            slot.fit.x = Math.round(_clamp(origX - dx, 0, 100, 50) * 10) / 10;
            slot.fit.y = Math.round(_clamp(origY - dy, 0, 100, 20) * 10) / 10;
            _refreshStudioPreviewOnly(true);
        }
        function onUp() {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
        }
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
    }

    function onWheelAdjustStudioPreview(e) {
        if (!studioDraft) return;
        const slot = studioDraft.slots[studioDraft.tab];
        if (!slot || !slot.img) return;
        e.preventDefault();
        const step = e.deltaY < 0 ? 0.1 : -0.1;
        slot.fit.zoom = Math.round(_clamp((Number(slot.fit.zoom) || 1) + step, 1, 3, 1) * 100) / 100;
        _refreshStudioPreviewOnly(true);
    }

    function _refreshStudioPreviewOnly(syncSliders = false) {
        if (!studioDraft || typeof document === 'undefined') return;
        const tab = studioDraft.tab;
        const slot = studioDraft.slots[tab];
        const previewImg = document.getElementById('char-studio-preview-img');
        if (previewImg && slot) {
            previewImg.setAttribute('style', buildFramedImgStyleCss(slot.fit));
        }
        const previewFrame = document.getElementById('char-studio-preview-frame');
        if (previewFrame && tab === 'token' && slot) {
            previewFrame.style.borderColor = slot.fit.ringColor || '#d8b467';
        }
        if (syncSliders && slot) {
            const zIn = document.getElementById('char-studio-zoom-range');
            const xIn = document.getElementById('char-studio-x-range');
            const yIn = document.getElementById('char-studio-y-range');
            const zLbl = document.getElementById('char-studio-zoom-val');
            const xLbl = document.getElementById('char-studio-x-val');
            const yLbl = document.getElementById('char-studio-y-val');
            if (zIn) zIn.value = String(slot.fit.zoom);
            if (xIn) xIn.value = String(slot.fit.x);
            if (yIn) yIn.value = String(slot.fit.y);
            if (zLbl) zLbl.textContent = `${Number(slot.fit.zoom).toFixed(2)}×`;
            if (xLbl) xLbl.textContent = `${Math.round(slot.fit.x)}%`;
            if (yLbl) yLbl.textContent = `${Math.round(slot.fit.y)}%`;
        }
    }

    function renderCharacterMediaStudioModal() {
        const container = document.getElementById('char-media-studio-content');
        if (!container || !studioDraft) return;
        const tab = studioDraft.tab;
        const meta = SLOT_META[tab];
        const slot = studioDraft.slots[tab];
        const f = normalizeMediaFit(slot.fit, tab);
        const frameClass = tab === 'splash' ? 'is-splash' : (tab === 'icon' ? 'is-icon' : 'is-token');
        const ringStyle = (tab === 'token' && f.ringColor) ? `border-color:${_esc(f.ringColor)}; box-shadow:0 0 18px ${_esc(f.ringColor)}88;` : '';

        const cObj = _getChars().find(x => x && x.id === studioDraft.charId);
        const defaultOwnerColor = cObj ? _getOwnerColor(cObj.ownerId) : '#d8b467';

        const copyButtons = [];
        if (tab !== 'splash' && studioDraft.slots.splash.img) {
            copyButtons.push(`<button type="button" class="btn-mini" onclick="CompendioCharMedia.copySlot('splash')">📋 Usar Splash Art</button>`);
        }
        if (tab !== 'icon' && studioDraft.slots.icon.img) {
            copyButtons.push(`<button type="button" class="btn-mini" onclick="CompendioCharMedia.copySlot('icon')">📋 Usar Ícone</button>`);
        }
        if (tab !== 'token' && studioDraft.slots.token.img) {
            copyButtons.push(`<button type="button" class="btn-mini" onclick="CompendioCharMedia.copySlot('token')">📋 Usar Token</button>`);
        }

        container.innerHTML = `
            <div class="studio-header">
                <h2>🎨 Aparência de ${_esc(studioDraft.charName)} — Splash Art, Ícone &amp; Token</h2>
                <button class="btn-close-modal" type="button" onclick="CompendioCharMedia.closeStudio()">✕</button>
            </div>
            <div class="char-studio-body">
                <div class="char-studio-tabs">
                    <button type="button" class="${tab === 'splash' ? 'btn-save-primary' : 'btn-action-bar'}" onclick="CompendioCharMedia.setTab('splash')">🖼️ Splash Art ${studioDraft.slots.splash.img ? '✓' : ''}</button>
                    <button type="button" class="${tab === 'icon' ? 'btn-save-primary' : 'btn-action-bar'}" onclick="CompendioCharMedia.setTab('icon')">🔰 Ícone / Avatar ${studioDraft.slots.icon.img ? '✓' : ''}</button>
                    <button type="button" class="${tab === 'token' ? 'btn-save-primary' : 'btn-action-bar'}" onclick="CompendioCharMedia.setTab('token')">🪙 Token de Mesa ${studioDraft.slots.token.img ? '✓' : ''}</button>
                </div>

                <div class="char-studio-grid">
                    <!-- Coluna Esquerda: Preview Interativo -->
                    <div class="char-studio-preview-col">
                        <div class="char-studio-preview-stage"
                             ondragover="event.preventDefault(); this.classList.add('is-drag-over');"
                             ondragleave="this.classList.remove('is-drag-over');"
                             ondrop="event.preventDefault(); this.classList.remove('is-drag-over'); if(event.dataTransfer?.files?.[0]) CompendioCharMedia.handleFileUpload(event.dataTransfer.files);">
                            <div id="char-studio-preview-frame"
                                 class="char-studio-frame ${frameClass}"
                                 style="${ringStyle}"
                                 onmousedown="CompendioCharMedia.startDragPreview(event)"
                                 onwheel="CompendioCharMedia.onWheelPreview(event)"
                                 title="Arraste para reposicionar • Role o mouse para dar Zoom">
                                ${slot.img
                                    ? `<img id="char-studio-preview-img" src="${_esc(slot.img)}" alt="" style="${buildFramedImgStyleCss(f)}" draggable="false">`
                                    : `<div class="char-studio-empty">Arraste uma imagem aqui<br>ou clique em <strong>Importar Imagem</strong></div>`
                                }
                            </div>
                        </div>
                        <div style="font-size:11px; color:#a4a9be; text-align:center; margin-top:6px;">
                            ${slot.img ? '🖱️ Arraste a imagem para enquadrar · Scroll para Zoom' : meta.aspectLabel}
                        </div>
                    </div>

                    <!-- Coluna Direita: Importação e Ajustes Finos -->
                    <div class="char-studio-controls-col">
                        <div class="form-section" style="margin-bottom:10px;">
                            <h3 class="form-section-title">1. Importar ou Vincular Imagem</h3>
                            <input type="file" id="char-studio-file-input" accept="image/*,.svg" style="display:none;" onchange="CompendioCharMedia.handleFileUpload(this)">
                            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:8px;">
                                <button type="button" class="btn-summon-card" onclick="document.getElementById('char-studio-file-input').click()">📂 Importar do PC (.PNG / .JPG / .WebP / .SVG)</button>
                                ${copyButtons.join('')}
                            </div>
                            <label style="font-size:11px; color:#b8bdd0; display:block; margin-bottom:3px;">Ou URL / caminho local (ex: ./npc/heroi.png ou https://...):</label>
                            <div style="display:flex; gap:6px;">
                                <input type="text" class="form-control" style="flex:1; font-size:12px;" value="${_esc(slot.img.startsWith('data:') ? '' : slot.img)}" placeholder="${slot.img.startsWith('data:') ? 'Imagem embutida (arquivo importado)' : 'https://... ou ./pasta/imagem.png'}" onchange="CompendioCharMedia.updateField('img', this.value); CompendioCharMedia.renderStudio();">
                                ${slot.img ? `<button type="button" class="btn-mini danger" onclick="CompendioCharMedia.clearSlotImage()" title="Remover imagem deste slot">🗑️</button>` : ''}
                            </div>
                        </div>

                        <div class="form-section" style="margin-bottom:10px;">
                            <h3 class="form-section-title">2. Ajustar Enquadramento &amp; Estilo</h3>
                            <div class="char-studio-slider-row">
                                <label>🔍 Zoom <span id="char-studio-zoom-val">${f.zoom.toFixed(2)}×</span></label>
                                <input id="char-studio-zoom-range" type="range" min="1" max="3" step="0.05" value="${f.zoom}" oninput="CompendioCharMedia.updateField('zoom', Number(this.value)); document.getElementById('char-studio-zoom-val').textContent=Number(this.value).toFixed(2)+'×';">
                            </div>
                            <div class="char-studio-slider-row">
                                <label>↔️ Posição Horizontal <span id="char-studio-x-val">${Math.round(f.x)}%</span></label>
                                <input id="char-studio-x-range" type="range" min="0" max="100" step="1" value="${f.x}" oninput="CompendioCharMedia.updateField('x', Number(this.value)); document.getElementById('char-studio-x-val').textContent=Math.round(this.value)+'%';">
                            </div>
                            <div class="char-studio-slider-row">
                                <label>↕️ Posição Vertical <span id="char-studio-y-val">${Math.round(f.y)}%</span></label>
                                <input id="char-studio-y-range" type="range" min="0" max="100" step="1" value="${f.y}" oninput="CompendioCharMedia.updateField('y', Number(this.value)); document.getElementById('char-studio-y-val').textContent=Math.round(this.value)+'%';">
                            </div>
                            <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin-top:8px;">
                                <label style="display:flex; align-items:center; gap:5px; font-size:12px; cursor:pointer;">
                                    <input type="checkbox" ${f.flipX ? 'checked' : ''} onchange="CompendioCharMedia.updateField('flipX', this.checked)"> 🪞 Espelhar Horizontal
                                </label>
                                ${tab === 'token' ? `
                                    <label style="display:flex; align-items:center; gap:5px; font-size:12px;">
                                        🎨 Borda do Token:
                                        <input type="color" value="${_esc(f.ringColor || defaultOwnerColor)}" style="width:26px; height:22px; padding:0; border:none; background:none; cursor:pointer;" onchange="CompendioCharMedia.updateField('ringColor', this.value)">
                                        ${f.ringColor ? `<button type="button" class="btn-mini" onclick="CompendioCharMedia.updateField('ringColor', ''); CompendioCharMedia.renderStudio();">Cor da Conta</button>` : ''}
                                    </label>
                                ` : ''}
                            </div>
                            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:10px;">
                                <button type="button" class="btn-mini" onclick="CompendioCharMedia.resetFit()">↺ Centralizar Ajuste</button>
                                ${slot.img ? `<button type="button" class="btn-mini" onclick="CompendioCharMedia.bakeCrop()" title="Gera um arquivo PNG leve já recortado no zoom e posição atuais">✂️ Fixar Recorte em PNG</button>` : ''}
                            </div>
                        </div>
                    </div>
                </div>

                <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:12px; border-top:1px solid #353848; padding-top:10px;">
                    <button type="button" class="btn-action-bar" onclick="CompendioCharMedia.closeStudio()">Cancelar</button>
                    <button type="button" class="btn-save-primary" onclick="CompendioCharMedia.saveStudio()">✓ Salvar &amp; Aplicar na Ficha e Mesa</button>
                </div>
            </div>
        `;
    }

    /* ------------------------------------------------------------------------
       VITRINE NA FICHA & LIGHTBOX DA SPLASH ART
       ------------------------------------------------------------------------ */
    function renderCharacterVisualShowcaseHtml(c, canEdit) {
        const vis = resolveCharacterVisuals(c);
        const safeId = `'${String(c.id).replace(/'/g, "\\'")}'`;

        if (!canEdit && !vis.hasAny) return '';

        const splashTile = vis.splashSrc
            ? `
                <div class="char-splash-frame" onclick="CompendioCharMedia.openLightbox(${safeId})" title="Clique para ampliar a Splash Art">
                    <img src="${_esc(vis.splashSrc)}" alt="${_esc(c.name)}" style="${buildFramedImgStyleCss(vis.splashFit)}">
                    <span class="char-splash-zoom-chip" data-export-hide="1">🔍 Ampliar</span>
                </div>
            `
            : `
                <div class="char-splash-frame is-empty" ${canEdit ? `onclick="CompendioCharMedia.openStudio(${safeId}, 'splash')"` : ''}>
                    <span>🖼️ Sem Splash Art<br>${canEdit ? '<small>Clique para importar</small>' : ''}</span>
                </div>
            `;

        if (!canEdit) {
            return `
                <div class="char-showcase-public">
                    ${splashTile}
                </div>
            `;
        }

        const iconPreview = vis.iconSrc
            ? `<div class="char-mini-slot-circle"><img src="${_esc(vis.iconSrc)}" alt="" style="${buildFramedImgStyleCss(vis.iconFit)}"></div>`
            : `<div class="char-mini-slot-circle is-empty">🔰</div>`;

        const ringCss = vis.tokenFit?.ringColor ? `border-color:${_esc(vis.tokenFit.ringColor)};` : '';
        const tokenPreview = vis.tokenSrc
            ? `<div class="char-mini-slot-circle is-token" style="${ringCss}"><img src="${_esc(vis.tokenSrc)}" alt="" style="${buildFramedImgStyleCss(vis.tokenFit)}"></div>`
            : `<div class="char-mini-slot-circle is-token is-empty" style="${ringCss}">🪙</div>`;

        return `
            <div class="form-section char-visual-showcase-card">
                <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px; border-bottom:1px solid #383a45; padding-bottom:6px;">
                    <h3 class="form-section-title" style="margin:0; border:none; padding:0;">🎨 Aparência Visual (Splash Art, Ícone &amp; Token)</h3>
                    <button type="button" class="btn-summon-card" style="padding:4px 10px; font-size:11.5px;" data-export-hide="1" onclick="CompendioCharMedia.openStudio(${safeId}, 'splash')">✨ Abrir Estúdio de Aparência</button>
                </div>
                <div class="char-showcase-grid">
                    <div class="char-showcase-splash-col">
                        ${splashTile}
                        <div class="char-slot-actions" data-export-hide="1">
                            <input type="file" id="char-quick-splash-${_esc(c.id)}" accept="image/*,.svg" style="display:none;" onchange="CompendioCharMedia.quickUpload(${safeId}, 'splash', this)">
                            <button type="button" class="btn-mini" onclick="document.getElementById('char-quick-splash-${_esc(c.id)}').click()">📥 Splash</button>
                            <button type="button" class="btn-mini" onclick="CompendioCharMedia.openStudio(${safeId}, 'splash')">🎛️ Ajustar</button>
                        </div>
                    </div>
                    <div class="char-showcase-small-col">
                        <div class="char-small-slot-box">
                            ${iconPreview}
                            <div style="flex:1; min-width:0;">
                                <strong style="color:#f2cf83; font-size:12px;">🔰 Ícone / Avatar</strong>
                                <div style="font-size:10.5px; color:#9da3b8;">Lista, cabeçalho e Iniciativa</div>
                                <div class="char-slot-actions" data-export-hide="1" style="margin-top:5px;">
                                    <input type="file" id="char-quick-icon-${_esc(c.id)}" accept="image/*,.svg" style="display:none;" onchange="CompendioCharMedia.quickUpload(${safeId}, 'icon', this)">
                                    <button type="button" class="btn-mini" onclick="document.getElementById('char-quick-icon-${_esc(c.id)}').click()">📥 Importar</button>
                                    <button type="button" class="btn-mini" onclick="CompendioCharMedia.openStudio(${safeId}, 'icon')">🎛️ Ajustar</button>
                                </div>
                            </div>
                        </div>
                        <div class="char-small-slot-box">
                            ${tokenPreview}
                            <div style="flex:1; min-width:0;">
                                <strong style="color:#f2cf83; font-size:12px;">🪙 Token de Mesa</strong>
                                <div style="font-size:10.5px; color:#9da3b8;">Peça do Tabletop &amp; anel de cor</div>
                                <div class="char-slot-actions" data-export-hide="1" style="margin-top:5px;">
                                    <input type="file" id="char-quick-token-${_esc(c.id)}" accept="image/*,.svg" style="display:none;" onchange="CompendioCharMedia.quickUpload(${safeId}, 'token', this)">
                                    <button type="button" class="btn-mini" onclick="document.getElementById('char-quick-token-${_esc(c.id)}').click()">📥 Importar</button>
                                    <button type="button" class="btn-mini" onclick="CompendioCharMedia.openStudio(${safeId}, 'token')">🎛️ Ajustar</button>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        `;
    }

    function openCharacterSplashLightbox(charId) {
        const c = _getChars().find(x => x && x.id === charId);
        if (!c || typeof document === 'undefined') return;
        const vis = resolveCharacterVisuals(c);
        if (!vis.splashSrc) return;
        let lb = document.getElementById('char-splash-lightbox');
        if (!lb) {
            lb = document.createElement('div');
            lb.id = 'char-splash-lightbox';
            lb.className = 'char-lightbox-backdrop';
            lb.onclick = () => lb.classList.remove('open');
            document.body?.appendChild(lb);
        }
        lb.innerHTML = `
            <div class="char-lightbox-card" onclick="event.stopPropagation()">
                <div class="char-lightbox-hdr">
                    <strong>🖼️ ${_esc(c.name)} ${c.classLevel ? `· ${_esc(c.classLevel)}` : ''}</strong>
                    <button type="button" class="btn-mini" onclick="document.getElementById('char-splash-lightbox')?.classList.remove('open')">✕ Fechar</button>
                </div>
                <img src="${_esc(vis.splashSrc)}" alt="${_esc(c.name)}" style="${vis.splashFit.flipX ? 'transform:scaleX(-1);' : ''}">
            </div>
        `;
        lb.classList.add('open');
    }

    global.CompendioCharMedia = {
        SLOT_META,
        normalizeMediaFit,
        ensureCharacterMediaFields,
        resolveCharacterVisuals,
        buildFramedImgStyleCss,
        renderCharacterAvatarThumbHtml,
        processUploadedCharacterImageFile,
        bakeAdjustedCropToPngDataUrl,
        quickUpload: quickUploadCharacterSlot,
        openStudio: openCharacterMediaStudioModal,
        closeStudio: closeCharacterMediaStudio,
        renderStudio: renderCharacterMediaStudioModal,
        setTab: setMediaStudioTab,
        updateField: updateMediaStudioSlotField,
        resetFit: resetMediaStudioSlotFit,
        clearSlotImage: clearMediaStudioSlotImage,
        copySlot: copyImageBetweenStudioSlots,
        handleFileUpload: handleStudioModalFileUpload,
        bakeCrop: bakeStudioSlotCrop,
        saveStudio: saveCharacterMediaStudio,
        startDragPreview: startDragAdjustStudioPreview,
        onWheelPreview: onWheelAdjustStudioPreview,
        renderShowcase: renderCharacterVisualShowcaseHtml,
        openLightbox: openCharacterSplashLightbox
    };
})(typeof window !== 'undefined' ? window : globalThis);
