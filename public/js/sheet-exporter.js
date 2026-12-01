/* ============================================================================
   EXPORTADOR DE FICHAS, CARDS E TABELAS (PNG / SVG / HTML / PDF / CLIPBOARD)
   - Offline-first (zero dependências de CDN): XMLSerializer + SVG <foreignObject>
   - Converte imagens/tokens locais em Data URI para SVG portável e Canvas PNG sem taint
   - Faz snapshot de inputs/selects/textareas de fichas editáveis de personagem
   - Respeita estritamente as travas de Conhecimento (hidden/sighted) e permissão GM
   ============================================================================ */

(function (global) {
    'use strict';

    const DEFAULT_EXPORT_STYLE_RULES = `
        .export-canvas-root {
            margin: 0;
            padding: 20px;
            background: #14151a;
            color: #e2e4ec;
            font-family: Verdana, Tahoma, "Trebuchet MS", sans-serif;
            font-size: 13px;
            line-height: 1.5;
            box-sizing: border-box;
            width: 100%;
            height: auto !important;
            overflow: visible !important;
        }
        .export-canvas-root * {
            box-sizing: border-box;
            animation: none !important;
            transition: none !important;
        }
        .export-canvas-root .curio-rules-wrap,
        .export-canvas-root .info-container {
            animation: none !important;
            opacity: 1 !important;
            transform: none !important;
        }
        .export-canvas-root .display-foreground {
            position: static !important;
            padding: 0 !important;
            max-width: none !important;
        }
        .export-canvas-root .item-detail {
            display: block !important;
        }
        .export-canvas-root .tab-content {
            display: none;
        }
        .export-canvas-root .tab-content.active {
            display: block !important;
        }
        .export-canvas-root .page-container {
            display: flex;
            flex-wrap: wrap;
            gap: 20px;
            align-items: flex-start;
            justify-content: center;
        }
        .export-canvas-root .monster-card,
        .export-canvas-root .info-container,
        .export-canvas-root .map-viewer-card,
        .export-canvas-root .text-block-card {
            margin-left: auto;
            margin-right: auto;
        }
        .export-canvas-root .full-artwork {
            max-height: none !important;
        }
        .export-canvas-root .wm-lib-list,
        .export-canvas-root .list-group {
            max-height: none !important;
            overflow: visible !important;
        }
        .export-static-field {
            display: inline-flex;
            align-items: center;
            min-height: 24px;
            padding: 3px 8px;
            border-radius: 4px;
            border: 1px solid #494c5c;
            background: rgba(15, 16, 22, 0.72);
            color: #f0f2f8;
            font-size: 12.5px;
            font-weight: 600;
            line-height: 1.35;
            white-space: pre-wrap;
            word-break: break-word;
            max-width: 100%;
        }
        .export-static-field.is-parchment {
            background: rgba(255, 255, 255, 0.45);
            border-color: #9e8a64;
            color: #1e1d1a;
        }
        .export-static-textarea {
            display: block;
            width: 100%;
            min-height: 44px;
            padding: 7px 9px;
            border-radius: 4px;
            border: 1px solid #494c5c;
            background: rgba(15, 16, 22, 0.72);
            color: #eef0f7;
            font-size: 12.5px;
            line-height: 1.45;
            white-space: pre-wrap;
            word-break: break-word;
        }
        .export-static-check {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 16px;
            height: 16px;
            border-radius: 3px;
            border: 1.5px solid #75798f;
            background: #14151b;
            color: #d8b467;
            font-size: 11px;
            font-weight: 800;
            vertical-align: middle;
        }
        .export-static-check.is-checked {
            border-color: #d8b467;
            background: rgba(216, 180, 103, 0.2);
        }
        .export-missing-img-badge {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            padding: 10px 14px;
            border: 1px dashed #64687d;
            border-radius: 6px;
            background: rgba(20, 21, 27, 0.75);
            color: #b4b9cb;
            font-size: 11.5px;
        }
    `;

    const REMOVE_EXPORT_SELECTORS = [
        '.knowledge-control-bar',
        '.entry-toolbar',
        '.tabs-header',
        '.map-controls',
        '.token-copy-hint',
        '.export-dropdown',
        '[data-export-hide]',
        '.tab-content:not(.active)',
        'audio',
        'script',
        'input[type="file"]',
        '.btn-action-bar',
        '.btn-summon-card',
        '.btn-save-primary',
        '.btn-mini',
        '.btn-remove-mini',
        '.btn-add-mini',
        '.wm-tabs-bar'
    ];

    const imageDataUriCache = new Map();
    let listenersBound = false;

    function notify(msg) {
        if (typeof showToast === 'function') showToast(msg);
        else if (typeof global.showToast === 'function') global.showToast(msg);
    }

    function escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function slugifySafe(raw) {
        if (typeof slugify === 'function') {
            const s = slugify(raw);
            if (s) return s;
        } else if (typeof global.slugify === 'function') {
            const s = global.slugify(raw);
            if (s) return s;
        }
        return String(raw || 'ficha')
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'ficha';
    }

    function isGmUser() {
        if (typeof isEffectiveGmUser === 'function') return !!isEffectiveGmUser();
        return typeof global.isEffectiveGmUser === 'function' ? !!global.isEffectiveGmUser() : true;
    }

    function resolveActiveItemContext() {
        try {
            if (typeof activeItemContext !== 'undefined' && activeItemContext) return activeItemContext;
        } catch (e) {}
        if (typeof global.activeItemContext !== 'undefined' && global.activeItemContext) {
            return global.activeItemContext;
        }
        if (typeof global.getActiveCompendiumContext === 'function') {
            return global.getActiveCompendiumContext();
        }
        return null;
    }

    function resolveCurrentCategory() {
        try {
            if (typeof currentCategory !== 'undefined' && currentCategory) return currentCategory;
        } catch (e) {}
        if (typeof global.currentCategory !== 'undefined' && global.currentCategory) {
            return global.currentCategory;
        }
        return 'monsters';
    }

    function resolveKnowledgeLevel(cat, key) {
        if (typeof getEffectiveKnowledgeLevel === 'function') {
            return getEffectiveKnowledgeLevel(cat, key);
        }
        if (typeof global.getEffectiveKnowledgeLevel === 'function') {
            return global.getEffectiveKnowledgeLevel(cat, key);
        }
        return 'studied';
    }

    /**
     * Checks whether the current user is permitted to export the requested target sheet.
     * Prevents players from leaking hidden/sighted-only monster stats via export buttons.
     */
    function getExportEligibility(targetType) {
        const gm = isGmUser();

        if (targetType === 'compendium') {
            const ctx = resolveActiveItemContext();
            if (!ctx) {
                // Fallback de segurança caso exista card visível não-selado para o GM
                const fg = document.querySelector('#dynamic-display-area .display-foreground');
                const visibleCard = fg && fg.querySelector('.monster-card, .info-container, .map-viewer-card, .text-block-card, .page-container');
                const isSealed = fg && fg.querySelector('.knowledge-seal-box, .knowledge-sighted-card');
                if (gm && visibleCard && !isSealed) {
                    const heading = fg.querySelector('.monster-title, .monster-card h1, .monster-card h2, .info-title, .map-viewer-title');
                    return {
                        allowed: true,
                        title: (heading && heading.textContent.trim()) || 'ficha-compendio',
                        category: resolveCurrentCategory()
                    };
                }
                return { allowed: false, reason: 'no_entry', message: 'Nenhuma ficha ativa no Compêndio para exportar.' };
            }
            const cat = ctx.category || resolveCurrentCategory();
            const key = ctx.key || '';
            const effLvl = resolveKnowledgeLevel(cat, key);

            const canExport = gm || effLvl === 'studied' || (cat === 'maps' && effLvl !== 'hidden');
            if (!canExport) {
                return {
                    allowed: false,
                    reason: 'knowledge_locked',
                    message: '🔒 Você precisa Estudar esta ficha antes de exportá-la como imagem/SVG.'
                };
            }
            return {
                allowed: true,
                title: ctx.itemData?.title || key || 'ficha',
                category: cat
            };
        }

        if (targetType === 'wildmagic') {
            if (!gm) {
                return {
                    allowed: false,
                    reason: 'gm_only',
                    message: '🔒 A Calculadora de Magia Selvagem é exclusiva do Host/Mestre.'
                };
            }
            return { allowed: true, title: 'magia-selvagem', category: 'wildmagic' };
        }

        if (targetType === 'character') {
            const nameInput = document.getElementById('cf-name');
            const titleEl = document.querySelector('#dynamic-display-area .info-title');
            const title = (nameInput && nameInput.value.trim())
                || (titleEl && titleEl.textContent.replace(/^🧙‍♂️?\s*/u, '').trim())
                || 'personagem';
            return { allowed: true, title, category: 'character' };
        }

        if (targetType === 'curio_rules') {
            const titleEl = document.querySelector('#dynamic-display-area .info-title');
            return {
                allowed: true,
                title: (titleEl && titleEl.textContent.trim()) || 'curiosidades-regras',
                category: 'curio_rules'
            };
        }

        if (targetType === 'quests') {
            return { allowed: true, title: 'missoes-quests', category: 'quests' };
        }

        if (targetType === 'hitdice') {
            return { allowed: true, title: 'dados-de-vida', category: 'hitdice' };
        }

        return { allowed: true, title: 'ficha-compendio', category: targetType || 'sheet' };
    }

    /**
     * Resolves the active DOM container element inside `#dynamic-display-area` for cloning.
     */
    function resolveSourceElement(targetType, customSelector) {
        if (customSelector) {
            const el = typeof customSelector === 'string' ? document.querySelector(customSelector) : customSelector;
            if (el) return el;
        }
        const display = document.getElementById('dynamic-display-area');
        if (!display) return null;

        if (targetType === 'compendium') {
            return display.querySelector('.display-foreground') || display;
        }
        return display.querySelector('.info-container')
            || display.querySelector('.display-foreground')
            || display.firstElementChild
            || display;
    }

    /**
     * Converts a UTF-8 string cleanly into base64 without losing multi-byte accents/emojis.
     */
    function toBase64Utf8(str) {
        const bytes = new TextEncoder().encode(String(str));
        let bin = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return btoa(bin);
    }

    function blobToDataUri(blob) {
        return new Promise((resolve, reject) => {
            if (!blob) return reject(new Error('Blob vazio'));
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('Falha ao ler blob'));
            reader.readAsDataURL(blob);
        });
    }

    async function resolveImageAsDataUri(rawUrl, origImg) {
        if (!rawUrl || /^data:/i.test(rawUrl)) return rawUrl || '';
        const cacheKey = String(origImg?.currentSrc || origImg?.src || rawUrl);
        if (imageDataUriCache.has(cacheKey)) {
            return imageDataUriCache.get(cacheKey);
        }

        let resolved = '';
        try {
            if (typeof global.fetch === 'function') {
                const fetchUrl = cacheKey || rawUrl;
                const res = await global.fetch(fetchUrl, { credentials: 'same-origin' });
                if (res && res.ok) {
                    const blob = await res.blob();
                    resolved = await blobToDataUri(blob);
                }
            }
        } catch (err) {
            // Fallback para canvas caso fetch falhe em ambiente restrito
        }

        if (!resolved && origImg && origImg.complete && origImg.naturalWidth > 0) {
            try {
                const c = document.createElement('canvas');
                c.width = origImg.naturalWidth;
                c.height = origImg.naturalHeight;
                const ctx = c.getContext('2d');
                if (ctx) {
                    ctx.drawImage(origImg, 0, 0);
                    resolved = c.toDataURL('image/png');
                }
            } catch (err) {
                resolved = '';
            }
        }

        if (resolved) {
            imageDataUriCache.set(cacheKey, resolved);
        }
        return resolved;
    }

    /**
     * Collects all accessible stylesheet rules and inline `<style>` tags in the active sheet
     * so exported SVG/HTML files preserve 100% of Compêndio visual styling.
     */
    function collectCssBundle(sourceRoot) {
        const chunks = [];

        if (typeof document.styleSheets !== 'undefined') {
            for (const sheet of Array.from(document.styleSheets)) {
                try {
                    const rules = sheet.cssRules || sheet.rules;
                    if (!rules) continue;
                    const lines = [];
                    for (const rule of Array.from(rules)) {
                        const txt = rule.cssText || '';
                        if (txt) lines.push(txt);
                    }
                    if (lines.length) chunks.push(lines.join('\n'));
                } catch (err) {
                    // Ignora folhas bloqueadas por CORS caso existam
                }
            }
        }

        if (sourceRoot) {
            const inlineStyles = sourceRoot.querySelectorAll('style');
            inlineStyles.forEach((st) => {
                if (st.textContent) chunks.push(st.textContent);
            });
        }

        chunks.push(DEFAULT_EXPORT_STYLE_RULES);
        return chunks.join('\n\n');
    }

    /**
     * Copies live state of inputs, selects, and textareas into static readable elements
     * BEFORE stripping interactive controls. Matching is done 1:1 on unpruned clone vs source.
     */
    function snapshotFormControls(sourceRoot, cloneRoot) {
        const srcInputs = Array.from(sourceRoot.querySelectorAll('input'));
        const clnInputs = Array.from(cloneRoot.querySelectorAll('input'));

        srcInputs.forEach((srcEl, idx) => {
            const clnEl = clnInputs[idx];
            if (!clnEl || !clnEl.parentNode) return;
            const type = String(srcEl.type || 'text').toLowerCase();
            if (type === 'file' || type === 'hidden' || type === 'button' || type === 'submit') return;

            const inParchment = !!srcEl.closest('.monster-card');
            if (type === 'checkbox' || type === 'radio') {
                const mark = document.createElement('span');
                mark.className = 'export-static-check' + (srcEl.checked ? ' is-checked' : '');
                mark.textContent = srcEl.checked ? '✓' : '';
                clnEl.parentNode.replaceChild(mark, clnEl);
                return;
            }

            const span = document.createElement('span');
            span.className = 'export-static-field' + (inParchment ? ' is-parchment' : '');
            const styleAttr = srcEl.getAttribute('style');
            if (styleAttr) span.setAttribute('style', styleAttr);
            const val = srcEl.value !== undefined && srcEl.value !== ''
                ? String(srcEl.value)
                : (srcEl.getAttribute('placeholder') || '-');
            span.textContent = val;
            clnEl.parentNode.replaceChild(span, clnEl);
        });

        const srcSelects = Array.from(sourceRoot.querySelectorAll('select'));
        const clnSelects = Array.from(cloneRoot.querySelectorAll('select'));
        srcSelects.forEach((srcEl, idx) => {
            const clnEl = clnSelects[idx];
            if (!clnEl || !clnEl.parentNode) return;
            const span = document.createElement('span');
            span.className = 'export-static-field' + (srcEl.closest('.monster-card') ? ' is-parchment' : '');
            const styleAttr = srcEl.getAttribute('style');
            if (styleAttr) span.setAttribute('style', styleAttr);
            const selectedOpt = srcEl.options && srcEl.selectedIndex >= 0 ? srcEl.options[srcEl.selectedIndex] : null;
            span.textContent = (selectedOpt && selectedOpt.text) || srcEl.value || '-';
            clnEl.parentNode.replaceChild(span, clnEl);
        });

        const srcAreas = Array.from(sourceRoot.querySelectorAll('textarea'));
        const clnAreas = Array.from(cloneRoot.querySelectorAll('textarea'));
        srcAreas.forEach((srcEl, idx) => {
            const clnEl = clnAreas[idx];
            if (!clnEl || !clnEl.parentNode) return;
            const box = document.createElement('div');
            box.className = 'export-static-textarea';
            box.textContent = srcEl.value || srcEl.textContent || '-';
            clnEl.parentNode.replaceChild(box, clnEl);
        });
    }

    function stripInlineEventHandlers(root) {
        const all = [root, ...Array.from(root.querySelectorAll('*'))];
        for (const el of all) {
            if (!el.attributes) continue;
            for (const attr of Array.from(el.attributes)) {
                if (/^on/i.test(attr.name)) {
                    el.removeAttribute(attr.name);
                }
            }
        }
    }

    async function inlineImagesAndMedia(sourceRoot, cloneRoot) {
        const srcImgs = Array.from(sourceRoot.querySelectorAll('img'));
        const clnImgs = Array.from(cloneRoot.querySelectorAll('img'));

        for (let i = 0; i < clnImgs.length; i++) {
            const clnImg = clnImgs[i];
            const srcImg = srcImgs[i] || clnImg;
            // Ignora imagens de fallback ocultas ou quebradas propositalmente (ex.: monster sem retrato custom)
            if (srcImg.style?.display === 'none' || clnImg.style?.display === 'none') {
                clnImg.remove();
                continue;
            }
            const rawAttr = clnImg.getAttribute('src') || '';
            const resolvedSrc = srcImg.currentSrc || srcImg.src || rawAttr;
            if (!resolvedSrc && !rawAttr) {
                clnImg.remove();
                continue;
            }

            const dataUri = await resolveImageAsDataUri(resolvedSrc || rawAttr, srcImg);
            if (dataUri) {
                clnImg.setAttribute('src', dataUri);
                clnImg.removeAttribute('loading');
            } else if (clnImg.parentNode) {
                const alt = clnImg.getAttribute('alt') || 'Imagem';
                const badge = document.createElement('div');
                badge.className = 'export-missing-img-badge';
                badge.textContent = '🖼️ ' + alt;
                clnImg.parentNode.replaceChild(badge, clnImg);
            }
        }

        // Inline background-image: url(...) se houver caminhos locais relativos
        const styledEls = Array.from(cloneRoot.querySelectorAll('[style*="url("]'));
        for (const el of styledEls) {
            const styleVal = el.getAttribute('style') || '';
            const matches = Array.from(styleVal.matchAll(/url\((['"]?)([^'"()]+)\1\)/gi));
            let nextStyle = styleVal;
            for (const m of matches) {
                const rawUrl = m[2];
                if (!rawUrl || /^data:/i.test(rawUrl)) continue;
                const dataUri = await resolveImageAsDataUri(rawUrl, null);
                if (dataUri) {
                    nextStyle = nextStyle.split(m[0]).join(`url("${dataUri}")`);
                }
            }
            if (nextStyle !== styleVal) {
                el.setAttribute('style', nextStyle);
            }
        }
    }

    function measureCloneBounds(cloneRoot, cssText, sourceEl) {
        const rect = typeof sourceEl.getBoundingClientRect === 'function'
            ? sourceEl.getBoundingClientRect()
            : { width: 0, height: 0 };

        let targetWidth = Math.ceil(rect.width || sourceEl.scrollWidth || 0);
        if (!targetWidth || targetWidth < 680) targetWidth = 980;
        if (targetWidth > 1440) targetWidth = 1440;

        const isHeadless = !document.body || !rect || (rect.width === 0 && rect.height === 0);
        if (isHeadless) {
            return { width: targetWidth, height: 1200 };
        }

        const host = document.createElement('div');
        host.setAttribute('aria-hidden', 'true');
        host.style.cssText = [
            'position: fixed',
            'left: -99999px',
            'top: 0',
            `width: ${targetWidth}px`,
            'visibility: hidden',
            'pointer-events: none',
            'z-index: -1',
            'background: #14151a'
        ].join(';');

        const styleNode = document.createElement('style');
        styleNode.textContent = cssText;
        host.appendChild(styleNode);

        const clonedMeasure = cloneRoot.cloneNode(true);
        host.appendChild(clonedMeasure);
        document.body.appendChild(host);

        let measuredWidth = Math.max(targetWidth, Math.ceil(host.scrollWidth || targetWidth));
        const primaryCard = clonedMeasure.querySelector('.page-container, .monster-card, .info-container, .map-viewer-card, .text-block-card');
        if (primaryCard && typeof primaryCard.getBoundingClientRect === 'function') {
            const cardW = Math.ceil(primaryCard.getBoundingClientRect().width || 0);
            if (cardW >= 420 && cardW + 40 < measuredWidth) {
                measuredWidth = cardW + 40;
                host.style.width = `${measuredWidth}px`;
            }
        }
        const measuredHeight = Math.max(240, Math.ceil(host.scrollHeight || 600));
        document.body.removeChild(host);

        return {
            width: Math.min(measuredWidth, 2400),
            height: Math.min(measuredHeight + 4, 24000)
        };
    }

    /**
     * Builds a sanitized, styled snapshot subtree alongside CSS bundle and measured dimensions.
     */
    async function buildPreparedSnapshot(targetType, options) {
        const opts = options || {};
        const check = getExportEligibility(targetType);
        if (!check.allowed) {
            notify(check.message || 'Exportação bloqueada.');
            return { ok: false, reason: check.reason };
        }

        const sourceEl = resolveSourceElement(targetType, opts.selector);
        if (!sourceEl) {
            notify('⚠️ Nenhuma ficha visível encontrada para exportar.');
            return { ok: false, reason: 'no_source' };
        }

        const cssText = collectCssBundle(sourceEl);
        const rawClone = sourceEl.cloneNode(true);

        // 1. Snapshot form controls before deleting hidden panels so 1:1 indices hold
        snapshotFormControls(sourceEl, rawClone);

        // 2. Inline images as data URIs before deleting unused nodes (preserve 1:1 img indices)
        await inlineImagesAndMedia(sourceEl, rawClone);

        // 3. Remove UI toolbars, audio tags, tabs header, hidden tabs, and inline styles (moved to bundle)
        for (const sel of REMOVE_EXPORT_SELECTORS) {
            rawClone.querySelectorAll(sel).forEach((node) => node.remove());
        }
        rawClone.querySelectorAll('style').forEach((node) => node.remove());

        // 4. Strip interactive event attributes (onclick/onchange/onerror)
        stripInlineEventHandlers(rawClone);

        // 5. Wrap cleanly in `.export-canvas-root`
        const wrapper = document.createElement('div');
        wrapper.className = 'export-canvas-root';
        wrapper.appendChild(rawClone);

        const bounds = measureCloneBounds(wrapper, cssText, sourceEl);
        const filenameBase = `ficha-${slugifySafe(opts.filename || check.title)}`;

        return {
            ok: true,
            title: check.title,
            category: check.category,
            filenameBase,
            cssText,
            wrapper,
            bounds
        };
    }

    /**
     * Builds valid standalone SVG XML wrapping the prepared XHTML sheet inside `<foreignObject>`.
     */
    function buildSvgDocument(prepared) {
        const width = prepared.bounds.width;
        const height = prepared.bounds.height;
        const XHTML_NS = 'http://www.w3.org/1999/xhtml';

        const xhtmlContainer = document.createElementNS(XHTML_NS, 'div');
        xhtmlContainer.setAttribute('xmlns', XHTML_NS);

        const styleEl = document.createElementNS(XHTML_NS, 'style');
        styleEl.textContent = prepared.cssText;
        xhtmlContainer.appendChild(styleEl);

        const SVG_NS = 'http://www.w3.org/2000/svg';
        const clonedWrapper = prepared.wrapper.cloneNode(true);
        // Garante namespace XHTML (e preserva SVG_NS em subárvores <svg> internas) ao serializar via XMLSerializer
        const importToXhtml = (node, currentNs) => {
            if (node.nodeType === 3) return document.createTextNode(node.nodeValue || '');
            if (node.nodeType !== 1) return null;
            const tag = node.tagName.toLowerCase();
            const targetNs = tag === 'svg' ? SVG_NS : (currentNs || XHTML_NS);
            const resolvedTag = targetNs === XHTML_NS ? tag : (tag === 'svg' ? 'svg' : node.tagName);
            const out = document.createElementNS(targetNs, resolvedTag);
            for (const attr of Array.from(node.attributes)) {
                try {
                    out.setAttribute(attr.name, attr.value);
                } catch (err) {
                    // Ignora atributos inválidos
                }
            }
            const nextChildNs = tag === 'foreignobject' ? XHTML_NS : targetNs;
            for (const child of Array.from(node.childNodes)) {
                const c = importToXhtml(child, nextChildNs);
                if (c) out.appendChild(c);
            }
            return out;
        };

        const xhtmlContent = importToXhtml(clonedWrapper, XHTML_NS);
        if (xhtmlContent) xhtmlContainer.appendChild(xhtmlContent);

        let serializedXhtml = '';
        if (typeof global.XMLSerializer === 'function') {
            serializedXhtml = new global.XMLSerializer().serializeToString(xhtmlContainer);
        } else {
            serializedXhtml = xhtmlContainer.outerHTML;
        }

        return [
            '<?xml version="1.0" encoding="UTF-8"?>',
            `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xhtml="${XHTML_NS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
            `  <title>${escapeHtml(prepared.title)}</title>`,
            `  <foreignObject x="0" y="0" width="100%" height="100%">`,
            `    ${serializedXhtml}`,
            `  </foreignObject>`,
            '</svg>'
        ].join('\n');
    }

    function buildHtmlDocument(prepared) {
        return [
            '<!DOCTYPE html>',
            '<html lang="pt-BR">',
            '<head>',
            '<meta charset="UTF-8">',
            `<title>${escapeHtml(prepared.title)} — Ficha Exportada</title>`,
            `<style>\nbody { margin: 0; padding: 0; background: #14151a; color: #e2e4ec; }\n${prepared.cssText}\n</style>`,
            '</head>',
            '<body>',
            prepared.wrapper.outerHTML,
            '</body>',
            '</html>'
        ].join('\n');
    }

    function computeSafePngScale(width, height) {
        const MAX_DIM = 8192;
        const MAX_AREA = 32000000;
        let scale = 2;
        if (width * scale > MAX_DIM || height * scale > MAX_DIM || (width * scale * height * scale) > MAX_AREA) {
            scale = 1.5;
        }
        if (width * scale > MAX_DIM || height * scale > MAX_DIM || (width * scale * height * scale) > MAX_AREA) {
            scale = 1;
        }
        return scale;
    }

    function renderSvgToPngBlob(svgText, width, height) {
        return new Promise((resolve, reject) => {
            const scale = computeSafePngScale(width, height);
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(width * scale));
            canvas.height = Math.max(1, Math.round(height * scale));
            const ctx = canvas.getContext('2d');
            if (!ctx) {
                return reject(new Error('Contexto Canvas 2D indisponível neste navegador.'));
            }

            const img = new global.Image();
            img.onload = () => {
                try {
                    ctx.fillStyle = '#14151a';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    ctx.scale(scale, scale);
                    ctx.drawImage(img, 0, 0, width, height);
                    if (typeof canvas.toBlob === 'function') {
                        canvas.toBlob((blob) => {
                            if (blob) resolve(blob);
                            else reject(new Error('Falha ao codificar imagem PNG.'));
                        }, 'image/png');
                    } else {
                        const dataUrl = canvas.toDataURL('image/png');
                        resolve(dataUrl);
                    }
                } catch (err) {
                    reject(err);
                }
            };
            img.onerror = () => reject(new Error('Navegador bloqueou a rasterização SVG→PNG desta ficha.'));
            img.src = `data:image/svg+xml;base64,${toBase64Utf8(svgText)}`;
        });
    }

    function triggerBlobDownload(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => {
            try { URL.revokeObjectURL(url); } catch (e) {}
        }, 1500);
    }

    function openPrintView(htmlDocument) {
        const popup = typeof global.open === 'function' ? global.open('', '_blank', 'width=1024,height=780') : null;
        if (popup && popup.document) {
            popup.document.open();
            popup.document.write(htmlDocument);
            popup.document.close();
            setTimeout(() => {
                try {
                    popup.focus();
                    popup.print();
                } catch (e) {}
            }, 250);
            return true;
        }

        // Fallback via iframe oculto caso o navegador bloqueie pop-ups
        const iframe = document.createElement('iframe');
        iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
        document.body.appendChild(iframe);
        const doc = iframe.contentWindow && iframe.contentWindow.document;
        if (doc) {
            doc.open();
            doc.write(htmlDocument);
            doc.close();
            setTimeout(() => {
                try {
                    iframe.contentWindow.focus();
                    iframe.contentWindow.print();
                } finally {
                    setTimeout(() => iframe.remove(), 2000);
                }
            }, 250);
            return true;
        }
        iframe.remove();
        return false;
    }

    /**
     * Main export entrypoint supporting 'png', 'svg', 'copy-png', 'html', and 'pdf'.
     */
    async function exportActiveSheet(targetType, format, options) {
        closeAllExportMenus();
        const fmt = String(format || 'png').toLowerCase();
        const prepared = await buildPreparedSnapshot(targetType, options);
        if (!prepared || !prepared.ok) return prepared;

        if (fmt === 'html') {
            const htmlDoc = buildHtmlDocument(prepared);
            const blob = new Blob([htmlDoc], { type: 'text/html;charset=utf-8' });
            triggerBlobDownload(blob, `${prepared.filenameBase}.html`);
            notify(`🌐 "${prepared.title}" exportado em .HTML offline!`);
            return { ok: true, format: 'html', filename: `${prepared.filenameBase}.html`, content: htmlDoc };
        }

        if (fmt === 'pdf' || fmt === 'print') {
            const htmlDoc = buildHtmlDocument(prepared);
            const printed = openPrintView(htmlDoc);
            notify(printed
                ? `🖨️ Janela de impressão / PDF aberta para "${prepared.title}"!`
                : '⚠️ Permita pop-ups ou use Exportar .HTML para imprimir.');
            return { ok: printed, format: 'pdf' };
        }

        const svgText = buildSvgDocument(prepared);
        if (fmt === 'svg') {
            const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
            triggerBlobDownload(blob, `${prepared.filenameBase}.svg`);
            notify(`📐 "${prepared.title}" exportado em .SVG!`);
            return { ok: true, format: 'svg', filename: `${prepared.filenameBase}.svg`, content: svgText };
        }

        if (fmt === 'png' || fmt === 'copy-png') {
            notify('⏳ Gerando imagem PNG em alta resolução...');
            try {
                const pngResult = await renderSvgToPngBlob(svgText, prepared.bounds.width, prepared.bounds.height);
                if (fmt === 'copy-png') {
                    if (global.navigator?.clipboard && typeof global.ClipboardItem === 'function' && pngResult && typeof pngResult !== 'string') {
                        await global.navigator.clipboard.write([new global.ClipboardItem({ 'image/png': pngResult })]);
                        notify(`📋 Imagem PNG de "${prepared.title}" copiada para a área de transferência!`);
                        return { ok: true, format: 'copy-png' };
                    }
                    // Fallback seguro para download caso clipboard API não esteja liberada (HTTP LAN)
                    if (pngResult && typeof pngResult !== 'string') {
                        triggerBlobDownload(pngResult, `${prepared.filenameBase}.png`);
                    }
                    notify('ℹ️ Área de transferência bloqueada neste contexto HTTP — baixamos o arquivo .PNG diretamente!');
                    return { ok: true, format: 'png-fallback', filename: `${prepared.filenameBase}.png` };
                }

                if (pngResult && typeof pngResult !== 'string') {
                    triggerBlobDownload(pngResult, `${prepared.filenameBase}.png`);
                } else {
                    const a = document.createElement('a');
                    a.href = pngResult;
                    a.download = `${prepared.filenameBase}.png`;
                    a.click();
                }
                notify(`🖼️ "${prepared.title}" exportado em .PNG!`);
                return { ok: true, format: 'png', filename: `${prepared.filenameBase}.png` };
            } catch (err) {
                notify(`❌ Falha ao gerar PNG (${err.message || err}). Dica: exporte como .SVG ou .HTML.`);
                return { ok: false, format: fmt, error: String(err.message || err) };
            }
        }

        return { ok: false, reason: 'unknown_format' };
    }

    function closeAllExportMenus() {
        document.querySelectorAll('.export-dropdown.open').forEach((dd) => {
            dd.classList.remove('open');
            const btn = dd.querySelector('.export-dropdown-trigger');
            if (btn) btn.setAttribute('aria-expanded', 'false');
        });
    }

    function toggleExportMenu(btnEl, event) {
        if (event) {
            event.preventDefault();
            event.stopPropagation();
        }
        const container = btnEl && btnEl.closest('.export-dropdown');
        if (!container) return;
        const wasOpen = container.classList.contains('open');
        closeAllExportMenus();
        if (!wasOpen) {
            if (typeof btnEl.getBoundingClientRect === 'function' && typeof global.innerWidth === 'number') {
                const rect = btnEl.getBoundingClientRect();
                if (rect.right < 245 && (global.innerWidth - rect.left) >= 245) {
                    container.classList.add('align-left');
                } else if (rect.right >= 245) {
                    container.classList.remove('align-left');
                }
            }
            container.classList.add('open');
            btnEl.setAttribute('aria-expanded', 'true');
        }
    }

    function ensureGlobalListeners() {
        if (listenersBound || typeof document === 'undefined') return;
        listenersBound = true;
        document.addEventListener('click', (ev) => {
            if (!ev.target || !ev.target.closest('.export-dropdown')) {
                closeAllExportMenus();
            }
        });
        document.addEventListener('keydown', (ev) => {
            if (ev.key === 'Escape') {
                closeAllExportMenus();
            }
        });
    }

    /**
     * Generates a compact accessible export dropdown menu markup for toolbars.
     */
    function renderExportDropdownHtml(targetType, opts) {
        ensureGlobalListeners();
        const o = opts || {};
        const safeTarget = String(targetType || 'compendium').replace(/[^a-z0-9_]/gi, '');
        const label = escapeHtml(o.label || '🖼️ Exportar ▾');
        const alignClass = o.align === 'left' ? ' align-left' : '';

        return `
            <div class="export-dropdown${alignClass}" data-export-target="${safeTarget}" data-export-hide="1">
                <button type="button" class="btn-action-bar export-dropdown-trigger" aria-haspopup="true" aria-expanded="false" onclick="CompendioExporter.toggleMenu(this, event)" title="Exportar ficha visual em PNG, SVG, HTML ou PDF">
                    ${label}
                </button>
                <div class="export-dropdown-menu" role="menu">
                    <button type="button" class="export-menu-item" role="menuitem" onclick="CompendioExporter.exportActiveSheet('${safeTarget}', 'png')">🖼️ Exportar .PNG <small>Alta Qualidade</small></button>
                    <button type="button" class="export-menu-item" role="menuitem" onclick="CompendioExporter.exportActiveSheet('${safeTarget}', 'svg')">📐 Exportar .SVG <small>Card Vetorial</small></button>
                    <button type="button" class="export-menu-item" role="menuitem" onclick="CompendioExporter.exportActiveSheet('${safeTarget}', 'copy-png')">📋 Copiar Imagem <small>Clipboard PNG</small></button>
                    <button type="button" class="export-menu-item" role="menuitem" onclick="CompendioExporter.exportActiveSheet('${safeTarget}', 'html')">🌐 Exportar .HTML <small>Página Offline</small></button>
                    <button type="button" class="export-menu-item" role="menuitem" onclick="CompendioExporter.exportActiveSheet('${safeTarget}', 'pdf')">🖨️ Imprimir / PDF <small>Documento</small></button>
                </div>
            </div>
        `;
    }

    ensureGlobalListeners();

    global.CompendioExporter = {
        getExportEligibility,
        collectCssBundle,
        snapshotFormControls,
        buildPreparedSnapshot,
        buildSvgDocument,
        buildHtmlDocument,
        exportActiveSheet,
        toggleMenu: toggleExportMenu,
        closeAllMenus: closeAllExportMenus,
        renderExportDropdownHtml,
        computeSafePngScale,
        toBase64Utf8
    };
})(typeof window !== 'undefined' ? window : globalThis);
