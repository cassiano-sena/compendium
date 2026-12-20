/* =========================================================
 * COMPENDIUM — MULTI-FICHAS, PDF VIEWER & CONTROLE DE ACESSO
 * Suporte a múltiplas fichas/PDFs por personagem, sub-fichas
 * de inventário/magias/pets/monstros, fallback em texto e
 * bloqueio padrão por jogador com compartilhamento seletivo
 * (o Mestre sempre visualiza tudo).
 * ========================================================= */

(function (global) {
    'use strict';

    const DB_NAME = 'compendio_pdf_blobs_v1';
    const DB_STORE = 'pdfs';
    const objectUrlCache = new Map(); // sheetId -> { url, blob }
    let dbPromise = null;

    function _getPlayers() {
        try { return typeof playersData !== 'undefined' ? playersData : (global.playersData || []); } catch (e) { return global.playersData || []; }
    }
    function _getCharacters() {
        try { return typeof charactersData !== 'undefined' ? charactersData : (global.charactersData || []); } catch (e) { return global.charactersData || []; }
    }
    function _getCompendio() {
        try { return typeof compendioData !== 'undefined' ? compendioData : (global.compendioData || null); } catch (e) { return global.compendioData || null; }
    }
    function _getActivePlayerSafe() {
        try {
            if (typeof getActivePlayer === 'function') return getActivePlayer();
        } catch (e) {}
        return { id: '', name: 'Visitante', role: 'player', isUnauthenticated: true };
    }
    function _isGm(player) {
        const p = player || _getActivePlayerSafe();
        try {
            if (typeof isEffectiveGmUser === 'function') return Boolean(isEffectiveGmUser(p));
        } catch (e) {}
        return Boolean(p && p.role === 'gm' && global.isHostClient !== false);
    }
    function _esc(s) {
        if (typeof escapeHtmlText === 'function') return escapeHtmlText(s);
        return String(s ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }
    function _toast(msg) {
        if (typeof showToast === 'function') showToast(msg);
    }
    function _saveAndBroadcast(charObj) {
        if (typeof saveLocalPersistence === 'function') saveLocalPersistence();
        if (typeof CompendioNetAdapter !== 'undefined') {
            if (CompendioNetAdapter.sendDelta && charObj) {
                CompendioNetAdapter.sendDelta({ type: 'CHARACTER_UPDATE', character: charObj });
            } else if (CompendioNetAdapter.broadcastCharacters) {
                CompendioNetAdapter.broadcastCharacters();
            }
        }
    }

    function _openBlobDb() {
        if (typeof indexedDB === 'undefined') return Promise.resolve(null);
        if (dbPromise) return dbPromise;
        dbPromise = new Promise(resolve => {
            try {
                const req = indexedDB.open(DB_NAME, 1);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains(DB_STORE)) {
                        db.createObjectStore(DB_STORE, { keyPath: 'id' });
                    }
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(null);
            } catch (e) {
                resolve(null);
            }
        });
        return dbPromise;
    }

    function dataUrlToBlob(dataUrl, fallbackType = 'application/pdf') {
        if (!dataUrl || typeof dataUrl !== 'string') return null;
        const commaIdx = dataUrl.indexOf(',');
        if (commaIdx < 0) return null;
        const header = dataUrl.slice(0, commaIdx);
        const b64 = dataUrl.slice(commaIdx + 1);
        const mimeMatch = header.match(/data:([^;]+);base64/i);
        const mime = mimeMatch ? mimeMatch[1] : fallbackType;
        const binStr = atob(b64);
        const len = binStr.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) bytes[i] = binStr.charCodeAt(i);
        return new Blob([bytes], { type: mime });
    }

    function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('Falha ao ler Blob'));
            reader.readAsDataURL(blob);
        });
    }

    async function saveBlobToIdb(sheetId, blob) {
        try {
            const db = await _openBlobDb();
            if (!db || !blob) return false;
            return await new Promise(resolve => {
                const tx = db.transaction(DB_STORE, 'readwrite');
                tx.objectStore(DB_STORE).put({ id: sheetId, blob, updatedAt: Date.now() });
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => resolve(false);
            });
        } catch (e) {
            return false;
        }
    }

    async function loadBlobFromIdb(sheetId) {
        try {
            const db = await _openBlobDb();
            if (!db) return null;
            return await new Promise(resolve => {
                const tx = db.transaction(DB_STORE, 'readonly');
                const req = tx.objectStore(DB_STORE).get(sheetId);
                req.onsuccess = () => resolve(req.result?.blob || null);
                req.onerror = () => resolve(null);
            });
        } catch (e) {
            return null;
        }
    }

    function getCachedObjectUrl(sheet) {
        if (!sheet || !sheet.id) return '';
        const existing = objectUrlCache.get(sheet.id);
        if (existing && existing.url) return existing.url;
        if (sheet.pdfDataUrl && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
            try {
                const blob = dataUrlToBlob(sheet.pdfDataUrl);
                if (blob) {
                    const url = URL.createObjectURL(blob);
                    objectUrlCache.set(sheet.id, { url, blob });
                    saveBlobToIdb(sheet.id, blob).catch(() => {});
                    return url;
                }
            } catch (e) {}
        }
        return '';
    }

    function buildServerPdfUrl(charObj, sheetObj) {
        if (!sheetObj?.storageFileId) return '';
        if (typeof location === 'undefined' || !/^https?:/i.test(location.protocol || '')) return '';
        const meta = (typeof CompendioNetAdapter !== 'undefined' && CompendioNetAdapter._getClientMeta)
            ? CompendioNetAdapter._getClientMeta()
            : {};
        const params = new URLSearchParams();
        if (charObj?.id) params.set('charId', charObj.id);
        if (sheetObj?.id) params.set('sheetId', sheetObj.id);
        params.set('fileId', sheetObj.storageFileId);
        if (meta.deviceId) params.set('deviceId', meta.deviceId);
        if (meta.clientId) params.set('clientId', meta.clientId);
        if (meta.senderId) params.set('playerId', meta.senderId);
        if (meta.passcode) params.set('passcode', meta.passcode);
        return `/api/character-sheets/file?${params.toString()}`;
    }

    function getPdfViewerUrl(charObj, sheetObj) {
        if (!sheetObj) return '';
        // Prioriza blob URL já em memória para exibição instantânea sem corrida de rede/sync
        const cachedBlobUrl = getCachedObjectUrl(sheetObj);
        if (cachedBlobUrl) return cachedBlobUrl;
        if (sheetObj.storageFileId && typeof location !== 'undefined' && /^https?:/i.test(location.protocol || '')) {
            return buildServerPdfUrl(charObj, sheetObj);
        }
        return '';
    }

    async function hydratePdfPreviewIfNeeded(charId, sheetId) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !Array.isArray(c.sheets)) return '';
        const sheet = c.sheets.find(s => s && s.id === sheetId);
        if (!sheet) return '';
        const urlNow = getPdfViewerUrl(c, sheet);
        if (urlNow) return urlNow;
        const idbBlob = await loadBlobFromIdb(sheet.id);
        if (idbBlob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
            const url = URL.createObjectURL(idbBlob);
            objectUrlCache.set(sheet.id, { url, blob: idbBlob });
            const iframe = document.getElementById(`pdf-viewer-frame-${sheet.id}`);
            if (iframe && iframe.src !== url) iframe.src = url;
            return url;
        }
        return '';
    }

    async function storePdfBlobForSheet(charObj, sheetObj, blobOrFile, precomputedDataUrl = '') {
        if (!charObj || !sheetObj || !blobOrFile) return sheetObj;
        try {
            const blob = blobOrFile instanceof Blob ? blobOrFile : new Blob([blobOrFile], { type: 'application/pdf' });
            if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
                const url = URL.createObjectURL(blob);
                objectUrlCache.set(sheetObj.id, { url, blob });
            }
            await saveBlobToIdb(sheetObj.id, blob);

            const dataUrl = precomputedDataUrl || await blobToDataUrl(blob);
            sheetObj.pdfDataUrl = dataUrl;

            if (typeof location !== 'undefined' && /^https?:/i.test(location.protocol || '') && typeof fetch === 'function') {
                const meta = (typeof CompendioNetAdapter !== 'undefined' && CompendioNetAdapter._getClientMeta)
                    ? CompendioNetAdapter._getClientMeta()
                    : {};
                const fetchOpts = {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        charId: charObj.id,
                        sheetId: sheetObj.id,
                        fileName: sheetObj.fileName || `${sheetObj.title || 'ficha'}.pdf`,
                        mimeType: 'application/pdf',
                        base64: dataUrl,
                        deviceId: meta.deviceId || '',
                        senderId: meta.senderId || charObj.ownerId || '',
                        senderRole: meta.senderRole || '',
                        passcode: meta.passcode || ''
                    })
                };
                let resp = null;
                if (typeof CompendioNetAdapter !== 'undefined' && typeof CompendioNetAdapter._fetchWithTimeout === 'function') {
                    resp = await CompendioNetAdapter._fetchWithTimeout('/api/character-sheets/file', fetchOpts, 30000).catch(() => null);
                } else if (typeof AbortController !== 'undefined') {
                    const ctrl = new AbortController();
                    const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, 30000);
                    try {
                        resp = await fetch('/api/character-sheets/file', Object.assign({ signal: ctrl.signal }, fetchOpts)).catch(() => null);
                    } finally {
                        clearTimeout(timer);
                    }
                } else {
                    resp = await fetch('/api/character-sheets/file', fetchOpts).catch(() => null);
                }
                if (resp && resp.status === 413) {
                    _toast('⚠️ PDF excedeu o limite de 20 MB no servidor; mantido apenas localmente.');
                } else if (resp && resp.ok) {
                    const json = await resp.json().catch(() => null);
                    if (json && json.ok && json.storageFileId) {
                        sheetObj.storageFileId = json.storageFileId;
                        // Mantém cópia leve quando já salvo no servidor
                        if (sheetObj.pdfDataUrl && sheetObj.pdfDataUrl.length > 65536) {
                            sheetObj.pdfDataUrl = '';
                        }
                    }
                }
            }
        } catch (e) {}
        return sheetObj;
    }

    function ensureCharacterSheets(c) {
        if (!c || typeof c !== 'object') return c;
        if (!Array.isArray(c.sharedWith)) c.sharedWith = [];
        if (typeof c.sharedWithAll !== 'boolean') c.sharedWithAll = false;
        if (!Array.isArray(c.sheets)) c.sheets = [];
        if (!c.activeSubSheetId) c.activeSubSheetId = 'main';

        // Migração automática de ficha PDF legada
        if (c.sheets.length === 0 && c.pdfDataUrl) {
            c.sheets.push({
                id: 'sheet-legacy-pdf',
                kind: 'pdf',
                title: 'Ficha PDF Importada',
                fileName: `${c.name || 'personagem'}.pdf`,
                locked: true,
                privateOnly: false,
                sharedWith: [],
                sharedWithAll: false,
                extractedText: c.extractedText || '',
                pdfDataUrl: c.pdfDataUrl || '',
                storageFileId: c.storageFileId || '',
                createdAt: Date.now(),
                updatedAt: Date.now()
            });
        }
        c.sheets.forEach(s => {
            if (!s || typeof s !== 'object') return;
            if (!s.id) s.id = 'sheet-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1000);
            if (!Array.isArray(s.sharedWith)) s.sharedWith = [];
            if (typeof s.sharedWithAll !== 'boolean') s.sharedWithAll = false;
            if (typeof s.locked !== 'boolean') s.locked = true;
            if (typeof s.privateOnly !== 'boolean') s.privateOnly = false;
        });
        return c;
    }

    function canEditCharacterSheets(c, player = null) {
        if (!c) return false;
        const p = player || _getActivePlayerSafe();
        if (_isGm(p)) return true;
        if (!p || p.isUnauthenticated || !p.id) return false;
        return Boolean(c.ownerId && c.ownerId === p.id);
    }

    function canViewSharedCharacterSheet(c, player = null) {
        if (!c) return false;
        const p = player || _getActivePlayerSafe();
        if (_isGm(p)) return true;
        if (!p || p.isUnauthenticated || !p.id) return false;
        if (c.ownerId && c.ownerId === p.id) return true;
        if (c.sharedWithAll === true) return true;
        return Array.isArray(c.sharedWith) && c.sharedWith.includes(p.id);
    }

    function canViewCharacterSubSheet(c, sheet, player = null) {
        if (!c) return false;
        const p = player || _getActivePlayerSafe();
        if (_isGm(p)) return true;
        if (!p || p.isUnauthenticated || !p.id) return false;
        if (c.ownerId && c.ownerId === p.id) return true;
        if (!sheet) return canViewSharedCharacterSheet(c, p);
        if (sheet.sharedWithAll === true) return true;
        if (Array.isArray(sheet.sharedWith) && sheet.sharedWith.includes(p.id)) return true;
        return Boolean(canViewSharedCharacterSheet(c, p) && sheet.privateOnly !== true && sheet.locked !== true);
    }

    function getVisibleSubSheets(c, player = null) {
        ensureCharacterSheets(c);
        const p = player || _getActivePlayerSafe();
        return (c.sheets || []).filter(s => canViewCharacterSubSheet(c, s, p));
    }

    function hasAnyVisibleContentForPlayer(c, player = null) {
        const p = player || _getActivePlayerSafe();
        if (_isGm(p)) return true;
        if (c && p && !p.isUnauthenticated && c.ownerId && c.ownerId === p.id) return true;
        return canViewSharedCharacterSheet(c, p) || getVisibleSubSheets(c, p).length > 0;
    }

    function selectSubSheet(charId, subSheetId) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c) return;
        ensureCharacterSheets(c);
        c.activeSubSheetId = subSheetId || 'main';
        if (typeof renderCharacterModule === 'function') renderCharacterModule();
    }

    function togglePdfViewerMode(charId, sheetId, mode) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c) return;
        const sheet = (c.sheets || []).find(s => s && s.id === sheetId);
        if (!sheet) return;
        sheet._viewMode = mode || (sheet._viewMode === 'text' ? 'pdf' : 'text');
        if (typeof renderCharacterModule === 'function') renderCharacterModule();
    }

    function togglePdfHeight(charId, sheetId) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c) return;
        const sheet = (c.sheets || []).find(s => s && s.id === sheetId);
        if (!sheet) return;
        sheet._expandedHeight = !sheet._expandedHeight;
        if (typeof renderCharacterModule === 'function') renderCharacterModule();
    }

    async function attachPdfSubSheetFromFile(charId, fileOrBlob) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !canEditCharacterSheets(c)) {
            _toast('🔒 Sem permissão para adicionar PDF nesta ficha.');
            return;
        }
        if (!fileOrBlob) return;
        ensureCharacterSheets(c);
        const fileName = fileOrBlob.name || 'Ficha.pdf';
        _toast(`📄 Anexando "${fileName}" e extraindo texto de fallback...`);

        let extractedText = '';
        let extractedFields = {};
        try {
            if (typeof extractTextAndFieldsFromPdf === 'function') {
                const ab = await fileOrBlob.arrayBuffer();
                const res = await extractTextAndFieldsFromPdf(ab);
                extractedText = res?.fullText || '';
                extractedFields = res?.fields || {};
            }
        } catch (e) {}

        const sheetId = 'sheet-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1000);
        const newSheet = {
            id: sheetId,
            kind: 'pdf',
            title: fileName.replace(/\.[^.]+$/, '') || 'Ficha PDF',
            fileName,
            locked: true,
            privateOnly: false,
            sharedWith: [],
            sharedWithAll: false,
            extractedText: String(extractedText || '').slice(0, 60000),
            extractedFieldCount: Object.keys(extractedFields || {}).length,
            pdfDataUrl: '',
            storageFileId: '',
            createdAt: Date.now(),
            updatedAt: Date.now()
        };
        await storePdfBlobForSheet(c, newSheet, fileOrBlob);
        c.sheets.push(newSheet);
        c.activeSubSheetId = sheetId;
        _saveAndBroadcast(c);
        if (typeof renderCharacterModule === 'function') renderCharacterModule();
        _toast(`✅ PDF "${newSheet.title}" anexado (bloqueado para outros jogadores por padrão).`);
    }

    function createCustomSubSheet(charId, opts = {}) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !canEditCharacterSheets(c)) {
            _toast('🔒 Apenas o dono da ficha ou o Mestre podem criar sub-fichas.');
            return null;
        }
        ensureCharacterSheets(c);
        const kind = ['pdf', 'inventory', 'spells', 'companion', 'notes'].includes(opts.kind) ? opts.kind : 'notes';
        const defaultTitles = {
            inventory: 'Inventário Separado',
            spells: 'Grimório / Magias',
            companion: 'Companheiro / Pet',
            notes: 'Anotações Extras',
            pdf: 'Ficha PDF'
        };
        const sheetId = 'sheet-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1000);
        const sheet = {
            id: sheetId,
            kind,
            title: String(opts.title || defaultTitles[kind] || 'Sub-Ficha').trim().slice(0, 80),
            fileName: opts.fileName || '',
            locked: true,
            privateOnly: false,
            sharedWith: [],
            sharedWithAll: false,
            content: String(opts.content || ''),
            extractedText: String(opts.extractedText || ''),
            compendiumRef: opts.compendiumRef || null,
            hpCurrent: opts.hpCurrent ?? null,
            hpMax: opts.hpMax ?? null,
            hpTemp: opts.hpTemp ?? 0,
            ac: opts.ac ?? null,
            tokenImg: opts.tokenImg || '',
            createdAt: Date.now(),
            updatedAt: Date.now()
        };
        c.sheets.push(sheet);
        c.activeSubSheetId = sheetId;
        _saveAndBroadcast(c);
        if (typeof renderCharacterModule === 'function') renderCharacterModule();
        return sheet;
    }

    function updateSubSheetField(charId, sheetId, field, value) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !canEditCharacterSheets(c)) return;
        const s = (c.sheets || []).find(x => x && x.id === sheetId);
        if (!s) return;
        s[field] = value;
        s.updatedAt = Date.now();
        _saveAndBroadcast(c);
    }

    function applyCompanionDamageOrHeal(charId, sheetId, amount, isDamage = true) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !canEditCharacterSheets(c)) return;
        const s = (c.sheets || []).find(x => x && x.id === sheetId);
        if (!s) return;
        const amt = Math.max(0, Math.abs(Math.floor(Number(amount) || 0)));
        if (!amt) return;
        const maxHp = Math.max(1, Number(s.hpMax) || 10);
        let curHp = Math.max(0, Number(s.hpCurrent) || 0);
        let curTemp = Math.max(0, Number(s.hpTemp) || 0);
        if (isDamage) {
            const absorbed = Math.min(curTemp, amt);
            curTemp -= absorbed;
            curHp = Math.max(0, curHp - (amt - absorbed));
        } else {
            curHp = Math.min(maxHp, curHp + amt);
        }
        s.hpTemp = curTemp;
        s.hpCurrent = curHp;
        s.updatedAt = Date.now();
        _saveAndBroadcast(c);
        if (typeof renderCharacterModule === 'function') renderCharacterModule();
    }

    function removeSubSheet(charId, sheetId) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !canEditCharacterSheets(c)) return;
        ensureCharacterSheets(c);
        const target = c.sheets.find(s => s && s.id === sheetId);
        if (!target) return;
        if (typeof confirm === 'function' && !confirm(`Remover a sub-ficha "${target.title}"?`)) return;
        c.sheets = c.sheets.filter(s => s && s.id !== sheetId);
        if (c.activeSubSheetId === sheetId) {
            c.activeSubSheetId = c.sheets[0] ? c.sheets[0].id : 'main';
        }
        _saveAndBroadcast(c);
        if (typeof renderCharacterModule === 'function') renderCharacterModule();
        _toast(`🗑️ Sub-ficha "${target.title}" removida.`);
    }

    async function reparsePdfSheetIntoCharacter(charId, sheetId) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !canEditCharacterSheets(c)) return;
        const sheet = (c.sheets || []).find(s => s && s.id === sheetId);
        if (!sheet) return;
        if (typeof extractTextAndFieldsFromPdf !== 'function' || typeof parseCharacterFromPdfData !== 'function') {
            _toast('⚠️ Parser de PDF indisponível.');
            return;
        }
        try {
            let ab = null;
            const url = getPdfViewerUrl(c, sheet);
            if (url && typeof fetch === 'function') {
                const resp = await fetch(url);
                if (resp.ok) ab = await resp.arrayBuffer();
            }
            if (!ab && sheet.pdfDataUrl) {
                const blob = dataUrlToBlob(sheet.pdfDataUrl);
                if (blob) ab = await blob.arrayBuffer();
            }
            if (!ab) {
                _toast('⚠️ Não foi possível obter os bytes do PDF para re-extração.');
                return;
            }
            const pdfData = await extractTextAndFieldsFromPdf(ab);
            sheet.extractedText = pdfData.fullText || sheet.extractedText || '';
            const parsed = parseCharacterFromPdfData(pdfData, sheet.fileName || sheet.title || 'Ficha.pdf');
            const preserveFields = {
                id: c.id,
                ownerId: c.ownerId,
                ownerName: c.ownerName,
                sheets: c.sheets,
                activeSubSheetId: c.activeSubSheetId,
                sharedWith: c.sharedWith,
                sharedWithAll: c.sharedWithAll,
                splashArtImg: c.splashArtImg,
                splashArtFit: c.splashArtFit,
                iconImg: c.iconImg,
                iconFit: c.iconFit,
                tokenImg: c.tokenImg,
                tokenFit: c.tokenFit,
                linkedItems: c.linkedItems,
                customResources: c.customResources,
                gold: c.gold
            };
            Object.assign(c, parsed, preserveFields);
            _saveAndBroadcast(c);
            if (typeof renderCharacterModule === 'function') renderCharacterModule();
            _toast(`🪄 Campos extraídos de "${sheet.title}" e aplicados à ficha base!`);
        } catch (err) {
            _toast('⚠️ Erro na re-extração do PDF: ' + err.message);
        }
    }

    function toggleCharacterShareAll(charId, flag) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !canEditCharacterSheets(c)) return;
        ensureCharacterSheets(c);
        c.sharedWithAll = Boolean(flag);
        _saveAndBroadcast(c);
        if (typeof renderShareModal === 'function') renderShareModal(charId);
        if (typeof renderCharacterModule === 'function') renderCharacterModule();
    }

    function toggleCharacterSharePlayer(charId, targetPlayerId, flag) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !canEditCharacterSheets(c)) return;
        ensureCharacterSheets(c);
        const set = new Set(c.sharedWith || []);
        if (flag) set.add(targetPlayerId);
        else set.delete(targetPlayerId);
        c.sharedWith = Array.from(set);
        _saveAndBroadcast(c);
        if (typeof renderShareModal === 'function') renderShareModal(charId);
        if (typeof renderCharacterModule === 'function') renderCharacterModule();
    }

    function toggleSubSheetShareAll(charId, sheetId, flag) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !canEditCharacterSheets(c)) return;
        const s = (c.sheets || []).find(x => x && x.id === sheetId);
        if (!s) return;
        s.sharedWithAll = Boolean(flag);
        if (flag) s.locked = false;
        s.updatedAt = Date.now();
        _saveAndBroadcast(c);
        renderShareModal(charId, sheetId);
        if (typeof renderCharacterModule === 'function') renderCharacterModule();
    }

    function toggleSubSheetSharePlayer(charId, sheetId, targetPlayerId, flag) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !canEditCharacterSheets(c)) return;
        const s = (c.sheets || []).find(x => x && x.id === sheetId);
        if (!s) return;
        const set = new Set(s.sharedWith || []);
        if (flag) {
            set.add(targetPlayerId);
            s.locked = false;
        } else {
            set.delete(targetPlayerId);
        }
        s.sharedWith = Array.from(set);
        if (s.sharedWith.length === 0 && !s.sharedWithAll) s.locked = true;
        s.updatedAt = Date.now();
        _saveAndBroadcast(c);
        renderShareModal(charId, sheetId);
        if (typeof renderCharacterModule === 'function') renderCharacterModule();
    }

    function _listCompendiumCreatures() {
        const comp = _getCompendio();
        if (!comp) return [];
        const out = [];
        ['monsters', 'npcs'].forEach(cat => {
            const catObj = comp[cat];
            if (!catObj || typeof catObj !== 'object') return;
            Object.entries(catObj).forEach(([gKey, group]) => {
                if (!group || typeof group !== 'object') return;
                const map = group.children || group.items;
                if (map && typeof map === 'object') {
                    Object.entries(map).forEach(([iKey, item]) => {
                        if (!item) return;
                        out.push({
                            value: `${cat}|${gKey}|${iKey}`,
                            category: cat,
                            groupKey: gKey,
                            itemKey: iKey,
                            title: item.title || iKey,
                            groupTitle: group.title || gKey
                        });
                    });
                } else if (group.title || group.paths) {
                    out.push({
                        value: `${cat}||${gKey}`,
                        category: cat,
                        groupKey: '',
                        itemKey: gKey,
                        title: group.title || gKey,
                        groupTitle: cat === 'npcs' ? 'NPC' : 'Monstro'
                    });
                }
            });
        });
        out.sort((a, b) => a.title.localeCompare(b.title));
        return out;
    }

    async function _resolveCompendiumCreatureJson(ref) {
        if (!ref) return null;
        if (ref.jsonData) return ref.jsonData;
        const comp = _getCompendio();
        const item = ref.groupKey
            ? (comp?.[ref.category]?.[ref.groupKey]?.children?.[ref.itemKey] || comp?.[ref.category]?.[ref.groupKey]?.items?.[ref.itemKey])
            : comp?.[ref.category]?.[ref.itemKey];
        if (!item) return null;
        let jsonData = null;
        const paths = (item.paths || []).filter(p => String(p).toLowerCase().endsWith('.json'));
        for (const p of paths) {
            try {
                if (typeof fetch === 'function' && location.protocol.startsWith('http')) {
                    const r = await fetch('./' + encodeURI(String(p).replace(/^\.\//, '')));
                    if (r.ok) { jsonData = await r.json(); break; }
                }
            } catch (e) {}
        }
        if (jsonData) ref.jsonData = jsonData;
        return jsonData;
    }

    async function loadCompanionStatblockHtml(charId, sheetId, containerId) {
        const el = document.getElementById(containerId);
        if (!el) return;
        const c = _getCharacters().find(x => x && x.id === charId);
        const sheet = (c?.sheets || []).find(s => s && s.id === sheetId);
        if (!sheet || !sheet.compendiumRef) {
            el.innerHTML = '';
            return;
        }
        const json = await _resolveCompendiumCreatureJson(sheet.compendiumRef);
        if (!json) {
            el.innerHTML = `<div style="font-size:12px; color:#9da2b8;">Ficha vinculada do Compêndio: <strong>${_esc(sheet.compendiumRef.title || sheet.title)}</strong></div>`;
            return;
        }
        if (sheet.hpMax === null || sheet.hpMax === undefined) {
            const hpVal = Number(json.hp?.average ?? json.hp ?? 15) || 15;
            sheet.hpMax = hpVal;
            if (sheet.hpCurrent === null || sheet.hpCurrent === undefined) sheet.hpCurrent = hpVal;
        }
        if (sheet.ac === null || sheet.ac === undefined) {
            const rawAc = Array.isArray(json.ac) ? (typeof json.ac[0] === 'object' ? json.ac[0].ac : json.ac[0]) : json.ac;
            sheet.ac = Number(rawAc) || 13;
        }
        if (typeof renderMonsterStatblock === 'function') {
            el.innerHTML = renderMonsterStatblock(json);
        } else {
            el.innerHTML = `<pre style="white-space:pre-wrap; font-size:12px;">${_esc(JSON.stringify(json, null, 2))}</pre>`;
        }
    }

    async function spawnCompanionToTabletop(charId, sheetId) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !canEditCharacterSheets(c)) return;
        const s = (c.sheets || []).find(x => x && x.id === sheetId);
        if (!s) return;
        if (s.compendiumRef && typeof spawnCompendiumEntityToken === 'function') {
            await spawnCompendiumEntityToken(
                s.compendiumRef.category,
                s.compendiumRef.groupKey,
                s.compendiumRef.itemKey,
                s.title,
                {
                    revealedToPlayers: true,
                    placeInteractive: true,
                    customOwnerId: c.ownerId || ''
                }
            );
            return;
        }
        if (typeof sendCharacterToTabletop === 'function') {
            const tempCompanionChar = {
                id: `${c.id}-${s.id}`,
                name: s.title || `Pet de ${c.name}`,
                ownerId: c.ownerId || '',
                ownerName: c.ownerName || '',
                hpCurrent: Number(s.hpCurrent ?? 20),
                hpMax: Number(s.hpMax ?? 20),
                hpTemp: Number(s.hpTemp ?? 0),
                ac: Number(s.ac ?? 13),
                tokenImg: s.tokenImg || c.tokenImg || c.iconImg || ''
            };
            const list = _getCharacters();
            if (typeof tabletopState !== 'undefined' && tabletopState && Array.isArray(tabletopState.tokens)) {
                const tokId = 'tok-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1000);
                const tok = {
                    id: tokId,
                    type: 'npc',
                    name: tempCompanionChar.name,
                    ownerId: tempCompanionChar.ownerId,
                    controllerPlayerIds: tempCompanionChar.ownerId ? [tempCompanionChar.ownerId] : [],
                    hpCurrent: tempCompanionChar.hpCurrent,
                    hpMax: tempCompanionChar.hpMax,
                    hpTemp: tempCompanionChar.hpTemp,
                    ac: tempCompanionChar.ac,
                    imgSrc: tempCompanionChar.tokenImg,
                    imgFit: { zoom: 1, x: 50, y: 20, flipX: false, ringColor: '#4fc3f7' },
                    x: 168,
                    y: 168,
                    size: 1,
                    revealedToPlayers: true,
                    revealStatsToPlayers: true,
                    hiddenFromPlayers: false
                };
                if (typeof startInteractiveTokenPlacement === 'function') {
                    startInteractiveTokenPlacement(tok);
                } else {
                    tabletopState.tokens.push(tok);
                    if (typeof saveLocalPersistence === 'function') saveLocalPersistence();
                    if (typeof switchMainModule === 'function') switchMainModule('tabletop');
                }
                _toast(`🐾 Invocando "${tok.name}" no Tabletop!`);
            }
        }
    }

    function openAddSubSheetModal(charId) {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !canEditCharacterSheets(c)) {
            _toast('🔒 Sem permissão para adicionar sub-fichas.');
            return;
        }
        let modal = document.getElementById('char-subsheet-add-modal');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'char-subsheet-add-modal';
            modal.className = 'player-modal-backdrop';
            modal.onclick = (e) => { if (e.target === modal) modal.style.display = 'none'; };
            document.body.appendChild(modal);
        }
        const creatures = _listCompendiumCreatures();
        const creatureOpts = ['<option value="">-- Criatura Customizada (sem vínculo) --</option>']
            .concat(creatures.slice(0, 400).map(cr => `<option value="${_esc(cr.value)}">${cr.category === 'npcs' ? '👤' : '🐉'} ${_esc(cr.title)} (${_esc(cr.groupTitle)})</option>`))
            .join('');

        modal.innerHTML = `
            <div class="player-modal-card" style="width:520px; max-width:95vw;">
                <h3 style="margin:0 0 10px 0; color:#e6c87a;">📚 Nova Sub-Ficha / PDF / Companheiro</h3>
                <p style="font-size:12px; color:#b4b8c8; margin:0 0 12px 0;">
                    Por padrão, toda sub-ficha nasce <strong>🔒 Bloqueada</strong> para outros jogadores (apenas você e o Mestre veem). Depois você pode escolher com quem compartilhar.
                </p>

                <div style="background:rgba(93,173,226,0.12); border:1px solid #4fc3f7; border-radius:6px; padding:10px; margin-bottom:12px;">
                    <div style="font-weight:bold; color:#81d4fa; font-size:13px; margin-bottom:6px;">📄 Opção 1: Anexar Ficha PDF Adicional</div>
                    <input type="file" id="subsheet-pdf-file-${_esc(charId)}" accept=".pdf,application/pdf" class="form-control" style="padding:6px;">
                    <div style="font-size:11px; color:#9da2b8; margin-top:4px;">Abre direto no PDF Viewer integrado + gera cópia de texto extraído como fallback.</div>
                </div>

                <div style="background:rgba(216,180,103,0.08); border:1px solid #4e5062; border-radius:6px; padding:10px;">
                    <div style="font-weight:bold; color:#e6c87a; font-size:13px; margin-bottom:8px;">📝 Opção 2: Criar Sub-Ficha de Jogo ou Pet / Invocação</div>
                    <div class="form-grid" style="margin-bottom:8px;">
                        <div class="form-group">
                            <label>Tipo</label>
                            <select id="new-subsheet-kind" class="form-control" onchange="document.getElementById('new-subsheet-pet-box').style.display = this.value === 'companion' ? 'block' : 'none';">
                                <option value="inventory">🎒 Inventário / Tesouros Separado</option>
                                <option value="spells">✨ Grimório / Magias Separado</option>
                                <option value="companion">🐺 Companheiro / Pet / Monstro / Alter-Ego</option>
                                <option value="notes">📜 História / Anotações / Diário</option>
                            </select>
                        </div>
                        <div class="form-group">
                            <label>Título da Aba</label>
                            <input type="text" id="new-subsheet-title" class="form-control" placeholder="Ex: Mochila de Carga, Lobo das Sombras...">
                        </div>
                    </div>
                    <div id="new-subsheet-pet-box" style="display:none; background:#14151b; border:1px solid #3c3e4d; border-radius:6px; padding:8px; margin-bottom:8px;">
                        <label style="font-size:11.5px; color:#b8bccf; display:block; margin-bottom:4px;">Vincular Criatura do Compêndio (Opcional)</label>
                        <select id="new-subsheet-creature" class="form-control" style="margin-bottom:8px;">${creatureOpts}</select>
                        <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:6px;">
                            <div><label style="font-size:11px;">PV Máx</label><input type="number" id="new-subsheet-hp" class="form-control" value="24" min="1"></div>
                            <div><label style="font-size:11px;">CA</label><input type="number" id="new-subsheet-ac" class="form-control" value="14" min="1"></div>
                            <div><label style="font-size:11px;">PV Temp</label><input type="number" id="new-subsheet-temp" class="form-control" value="0" min="0"></div>
                        </div>
                    </div>
                    <div class="form-group">
                        <label>Conteúdo / Notas Iniciais (com suporte a dados ex: 1d20+6, 2d8+4)</label>
                        <textarea id="new-subsheet-content" class="form-control" style="min-height:70px;" placeholder="Itens, magias preparadas, ataques do familiar ou anotações..."></textarea>
                    </div>
                    <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:10px;">
                        <button type="button" class="btn-action-bar" onclick="document.getElementById('char-subsheet-add-modal').style.display='none'">Cancelar</button>
                        <button type="button" class="btn-summon-card" onclick="CompendioSheetVault._confirmAddFromModal('${_esc(charId)}')">＋ Criar Sub-Ficha</button>
                    </div>
                </div>
            </div>
        `;

        const fileInp = document.getElementById(`subsheet-pdf-file-${charId}`);
        if (fileInp) {
            fileInp.onchange = async (ev) => {
                const f = ev.target.files && ev.target.files[0];
                if (!f) return;
                modal.style.display = 'none';
                await attachPdfSubSheetFromFile(charId, f);
            };
        }
        modal.style.display = 'flex';
    }

    async function _confirmAddFromModal(charId) {
        const kind = document.getElementById('new-subsheet-kind')?.value || 'notes';
        let title = (document.getElementById('new-subsheet-title')?.value || '').trim();
        const content = document.getElementById('new-subsheet-content')?.value || '';
        const creatureVal = document.getElementById('new-subsheet-creature')?.value || '';
        let compendiumRef = null;
        let hpMax = null;
        let hpCurrent = null;
        let hpTemp = 0;
        let ac = null;

        if (kind === 'companion') {
            hpMax = Math.max(1, Number(document.getElementById('new-subsheet-hp')?.value) || 24);
            hpCurrent = hpMax;
            hpTemp = Math.max(0, Number(document.getElementById('new-subsheet-temp')?.value) || 0);
            ac = Math.max(1, Number(document.getElementById('new-subsheet-ac')?.value) || 14);
            if (creatureVal) {
                const [cat, gKey, iKey] = creatureVal.split('|');
                const comp = _getCompendio();
                const entry = gKey
                    ? (comp?.[cat]?.[gKey]?.children?.[iKey] || comp?.[cat]?.[gKey]?.items?.[iKey])
                    : comp?.[cat]?.[iKey];
                compendiumRef = { category: cat, groupKey: gKey, itemKey: iKey, title: entry?.title || iKey };
                if (!title) title = entry?.title || iKey;
                const json = await _resolveCompendiumCreatureJson(compendiumRef);
                if (json) {
                    const avgHp = Number(json.hp?.average ?? json.hp ?? 0);
                    if (avgHp > 0) { hpMax = avgHp; hpCurrent = avgHp; }
                    const rawAc = Array.isArray(json.ac) ? (typeof json.ac[0] === 'object' ? json.ac[0].ac : json.ac[0]) : json.ac;
                    if (Number(rawAc) > 0) ac = Number(rawAc);
                }
            }
        }
        createCustomSubSheet(charId, {
            kind,
            title,
            content,
            compendiumRef,
            hpMax,
            hpCurrent,
            hpTemp,
            ac
        });
        const modal = document.getElementById('char-subsheet-add-modal');
        if (modal) modal.style.display = 'none';
    }

    function openShareModal(charId, focusSheetId = '') {
        renderShareModal(charId, focusSheetId);
    }

    function renderShareModal(charId, focusSheetId = '') {
        const c = _getCharacters().find(x => x && x.id === charId);
        if (!c || !canEditCharacterSheets(c)) {
            _toast('🔒 Apenas o dono da ficha ou o Mestre podem alterar o compartilhamento.');
            return;
        }
        ensureCharacterSheets(c);
        let modal = document.getElementById('char-share-modal');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'char-share-modal';
            modal.className = 'player-modal-backdrop';
            modal.onclick = (e) => { if (e.target === modal) modal.style.display = 'none'; };
            document.body.appendChild(modal);
        }

        const players = _getPlayers().filter(p => p && p.role !== 'gm' && p.id !== c.ownerId);
        const charPlayerBoxes = players.length === 0
            ? '<span style="font-size:11.5px; color:#8f94a8;">Nenhum outro jogador cadastrado na sessão.</span>'
            : players.map(p => {
                const checked = Array.isArray(c.sharedWith) && c.sharedWith.includes(p.id) ? 'checked' : '';
                return `
                    <label style="display:inline-flex; align-items:center; gap:5px; background:#1b1d26; border:1px solid #3c3e4d; border-radius:999px; padding:3px 9px; font-size:12px; cursor:pointer;">
                        <input type="checkbox" ${checked} onchange="CompendioSheetVault.toggleCharacterSharePlayer('${_esc(c.id)}', '${_esc(p.id)}', this.checked)">
                        <span>${_esc(p.avatarEmoji || '🛡️')} ${_esc(p.name)}</span>
                    </label>
                `;
            }).join('');

        const sheetsHtml = (c.sheets || []).length === 0
            ? '<div style="font-size:12px; color:#8f94a8; padding:8px 0;">Nenhuma sub-ficha/PDF criada ainda para este personagem.</div>'
            : (c.sheets || []).map(s => {
                const isFocused = focusSheetId && s.id === focusSheetId;
                const sharedCount = (s.sharedWith || []).length;
                const statusBadge = s.sharedWithAll
                    ? '<span class="sheet-lock-badge shared">🌐 Todos os Jogadores</span>'
                    : (sharedCount > 0
                        ? `<span class="sheet-lock-badge shared">🤝 Compartilhada (${sharedCount})</span>`
                        : '<span class="sheet-lock-badge locked">🔒 Bloqueada</span>');
                const boxes = players.map(p => {
                    const chk = Array.isArray(s.sharedWith) && s.sharedWith.includes(p.id) ? 'checked' : '';
                    return `
                        <label style="display:inline-flex; align-items:center; gap:4px; background:#16171f; border:1px solid #343746; border-radius:999px; padding:2px 8px; font-size:11.5px; cursor:pointer;">
                            <input type="checkbox" ${chk} onchange="CompendioSheetVault.toggleSubSheetSharePlayer('${_esc(c.id)}', '${_esc(s.id)}', '${_esc(p.id)}', this.checked)">
                            <span>${_esc(p.avatarEmoji || '🛡️')} ${_esc(p.name)}</span>
                        </label>
                    `;
                }).join('');

                return `
                    <div style="border:1px solid ${isFocused ? '#e6c87a' : '#3a3d4d'}; background:${isFocused ? 'rgba(216,180,103,0.08)' : '#1a1c24'}; border-radius:6px; padding:9px; margin-bottom:8px;">
                        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:6px;">
                            <strong style="font-size:12.5px; color:#f0ece1;">${_esc(_kindIcon(s.kind))} ${_esc(s.title)}</strong>
                            ${statusBadge}
                        </div>
                        <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
                            <label style="display:inline-flex; align-items:center; gap:4px; font-size:11.5px; color:#ffd54f; cursor:pointer; margin-right:6px;">
                                <input type="checkbox" ${s.sharedWithAll ? 'checked' : ''} onchange="CompendioSheetVault.toggleSubSheetShareAll('${_esc(c.id)}', '${_esc(s.id)}', this.checked)">
                                <span>Mostrar para Todos</span>
                            </label>
                            ${boxes}
                        </div>
                    </div>
                `;
            }).join('');

        modal.innerHTML = `
            <div class="player-modal-card" style="width:580px; max-width:95vw; max-height:88vh; overflow-y:auto;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                    <h3 style="margin:0; color:#e6c87a;">🔒 Privacidade & Compartilhamento — ${_esc(c.name)}</h3>
                    <button type="button" class="btn-mini" onclick="document.getElementById('char-share-modal').style.display='none'">✕</button>
                </div>
                <div style="background:rgba(216,180,103,0.12); border:1px solid #d8b467; border-radius:6px; padding:7px 10px; font-size:12px; color:#f3dfb0; margin-bottom:12px;">
                    👑 <strong>Regra da Mesa:</strong> Fichas e PDFs são bloqueados para outros jogadores por padrão. O <strong>Mestre (GM)</strong> sempre pode ver tudo; você decide exatamente quem pode ler cada ficha ou PDF.
                </div>

                <div style="border:1px solid #3c3e4d; border-radius:6px; padding:10px; margin-bottom:12px; background:#15161d;">
                    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:8px;">
                        <strong style="color:#e6c87a; font-size:13px;">📋 Visão Geral da Ficha Base (Somente Leitura)</strong>
                        <label style="display:inline-flex; align-items:center; gap:5px; font-size:12px; color:#81d4fa; cursor:pointer;">
                            <input type="checkbox" ${c.sharedWithAll ? 'checked' : ''} onchange="CompendioSheetVault.toggleCharacterShareAll('${_esc(c.id)}', this.checked)">
                            <span>🌐 Compartilhar Base com Todos</span>
                        </label>
                    </div>
                    <div style="display:flex; gap:6px; flex-wrap:wrap;">${charPlayerBoxes}</div>
                </div>

                <div>
                    <h4 style="margin:0 0 8px 0; font-size:13px; color:#b8bccf;">📚 Permissões por Sub-Ficha / PDF</h4>
                    ${sheetsHtml}
                </div>
                <div style="display:flex; justify-content:flex-end; margin-top:10px;">
                    <button type="button" class="btn-summon-card" onclick="document.getElementById('char-share-modal').style.display='none'">Concluir</button>
                </div>
            </div>
        `;
        modal.style.display = 'flex';
    }

    function _kindIcon(kind) {
        if (kind === 'pdf') return '📄';
        if (kind === 'inventory') return '🎒';
        if (kind === 'spells') return '✨';
        if (kind === 'companion') return '🐺';
        return '📜';
    }

    function _renderPdfSheetBodyHtml(c, sheet, isEditable) {
        const viewerUrl = getPdfViewerUrl(c, sheet);
        const frameHeight = sheet._expandedHeight ? '820px' : '560px';
        const showTextFallback = sheet._viewMode === 'text' || !viewerUrl;
        const extractedText = sheet.extractedText || c.extractedText || '';
        const pendingBlobHydrate = (!viewerUrl && !sheet._viewMode);

        if (pendingBlobHydrate) {
            setTimeout(() => { hydratePdfPreviewIfNeeded(c.id, sheet.id); }, 25);
        }

        const toolbar = `
            <div class="pdf-viewer-toolbar" data-export-hide="1">
                <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                    <span style="font-size:12px; font-weight:700; color:#81d4fa;">📄 ${_esc(sheet.fileName || sheet.title)}</span>
                    ${sheet.storageFileId ? '<span class="sheet-lock-badge shared">☁️ Servidor Protegido</span>' : '<span class="sheet-lock-badge">💾 Local</span>'}
                </div>
                <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                    <button type="button" class="btn-mini" onclick="CompendioSheetVault.togglePdfViewerMode('${_esc(c.id)}', '${_esc(sheet.id)}', '${showTextFallback ? 'pdf' : 'text'}')">
                        ${showTextFallback ? '📄 Ver PDF Incorporado' : '📝 Ver Texto Extraído (Fallback)'}
                    </button>
                    ${!showTextFallback ? `<button type="button" class="btn-mini" onclick="CompendioSheetVault.togglePdfHeight('${_esc(c.id)}', '${_esc(sheet.id)}')">${sheet._expandedHeight ? '🗗 Reduzir Altura' : '⛶ Expandir Leitura'}</button>` : ''}
                    ${viewerUrl ? `<a class="btn-mini" style="text-decoration:none;" href="${_esc(viewerUrl)}" target="_blank" rel="noopener">🪟 Nova Aba</a>` : ''}
                    ${viewerUrl ? `<a class="btn-mini" style="text-decoration:none;" href="${_esc(viewerUrl)}" download="${_esc(sheet.fileName || 'ficha.pdf')}">⬇️ Baixar</a>` : ''}
                    ${isEditable ? `<button type="button" class="btn-mini" onclick="CompendioSheetVault.reparsePdfSheetIntoCharacter('${_esc(c.id)}', '${_esc(sheet.id)}')" title="Re-extrai atributos/PV/CA deste PDF para os campos base">🪄 Aplicar na Ficha Base</button>` : ''}
                    ${isEditable ? `<button type="button" class="btn-mini" onclick="CompendioSheetVault.openShareModal('${_esc(c.id)}', '${_esc(sheet.id)}')">🔒 Compartilhar</button>` : ''}
                    ${isEditable ? `<button type="button" class="btn-mini danger" onclick="CompendioSheetVault.removeSubSheet('${_esc(c.id)}', '${_esc(sheet.id)}')">🗑️</button>` : ''}
                </div>
            </div>
        `;

        if (showTextFallback) {
            const enrichedFallback = (typeof CompendioDice !== 'undefined' && extractedText)
                ? CompendioDice.enrichTextWithRollButtons(_esc(extractedText)).replace(/\n/g, '<br>')
                : _esc(extractedText || 'Nenhum texto plano extraído deste PDF. Use "Ver PDF Incorporado" acima.');
            return `
                ${toolbar}
                <div class="pdf-fallback-box">
                    <div style="font-size:11px; color:#d8b467; font-weight:bold; margin-bottom:6px; text-transform:uppercase;">📝 Texto Extraído do PDF (Modo Fallback / Pesquisa Rápida)</div>
                    <div style="font-size:12.5px; line-height:1.55; color:#e6e2d8; max-height:520px; overflow-y:auto;">${enrichedFallback}</div>
                </div>
            `;
        }

        const serverFallbackUrl = (sheet.storageFileId && typeof location !== 'undefined' && /^https?:/i.test(location.protocol || ''))
            ? buildServerPdfUrl(c, sheet)
            : '';
        return `
            ${toolbar}
            <div class="pdf-viewer-frame-wrap">
                <iframe id="pdf-viewer-frame-${_esc(sheet.id)}" class="pdf-viewer-frame" style="height:${frameHeight};" src="${_esc(viewerUrl)}" title="${_esc(sheet.title)}" ${serverFallbackUrl && viewerUrl !== serverFallbackUrl ? `onerror="this.src='${_esc(serverFallbackUrl)}'"` : ''}></iframe>
            </div>
            ${extractedText ? `
                <details style="margin-top:8px; background:#14151c; border:1px solid #353746; border-radius:6px; padding:6px 10px;">
                    <summary style="cursor:pointer; font-size:11.5px; color:#b8bccf; font-weight:bold;">📝 Fallback rápido: ver texto extraído (${extractedText.length} caracteres)</summary>
                    <div style="margin-top:8px; max-height:260px; overflow-y:auto; font-size:12px; color:#dcd8ce; white-space:pre-wrap;">${_esc(extractedText)}</div>
                </details>
            ` : ''}
        `;
    }

    function _renderCompanionSheetBodyHtml(c, sheet, isEditable) {
        const containerId = `companion-statblock-${sheet.id}`;
        if (sheet.compendiumRef) {
            setTimeout(() => { loadCompanionStatblockHtml(c.id, sheet.id, containerId); }, 20);
        }
        const enrichedNotes = (typeof CompendioDice !== 'undefined' && sheet.content)
            ? CompendioDice.enrichTextWithRollButtons(_esc(sheet.content)).replace(/\n/g, '<br>')
            : '';

        return `
            <div class="pdf-viewer-toolbar">
                <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                    <strong style="color:#80cbc4; font-size:13px;">🐺 ${_esc(sheet.title)}</strong>
                    ${sheet.compendiumRef ? `<span class="sheet-lock-badge shared">📘 ${_esc(sheet.compendiumRef.title)}</span>` : ''}
                </div>
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                    ${isEditable ? `<button type="button" class="btn-summon-card" style="padding:4px 10px; font-size:11.5px;" onclick="CompendioSheetVault.spawnCompanionToTabletop('${_esc(c.id)}', '${_esc(sheet.id)}')">🎲 Invocar no Tabletop</button>` : ''}
                    ${isEditable ? `<button type="button" class="btn-mini" onclick="CompendioSheetVault.openShareModal('${_esc(c.id)}', '${_esc(sheet.id)}')">🔒 Compartilhar</button>` : ''}
                    ${isEditable ? `<button type="button" class="btn-mini danger" onclick="CompendioSheetVault.removeSubSheet('${_esc(c.id)}', '${_esc(sheet.id)}')">🗑️</button>` : ''}
                </div>
            </div>
            <div class="char-stats-combat-row" style="grid-template-columns:repeat(auto-fit, minmax(120px, 1fr)); margin-bottom:10px;">
                <div class="stat-pill">
                    <span class="stat-label">PV Atuais / Máx</span>
                    ${isEditable ? `
                        <div style="display:flex; gap:4px; align-items:center; justify-content:center;">
                            <input type="number" class="form-control" style="width:54px; padding:2px 4px; text-align:center;" value="${Number(sheet.hpCurrent ?? sheet.hpMax ?? 10)}" onchange="CompendioSheetVault.updateSubSheetField('${_esc(c.id)}', '${_esc(sheet.id)}', 'hpCurrent', Math.max(0, Number(this.value)||0))">
                            <span>/</span>
                            <input type="number" class="form-control" style="width:54px; padding:2px 4px; text-align:center;" value="${Number(sheet.hpMax ?? 10)}" onchange="CompendioSheetVault.updateSubSheetField('${_esc(c.id)}', '${_esc(sheet.id)}', 'hpMax', Math.max(1, Number(this.value)||1))">
                        </div>
                        <div style="display:flex; gap:4px; justify-content:center; margin-top:4px;">
                            <button type="button" class="card-mini-btn danger" onclick="CompendioSheetVault.applyCompanionDamageOrHeal('${_esc(c.id)}', '${_esc(sheet.id)}', 5, true)">-5</button>
                            <button type="button" class="card-mini-btn" onclick="CompendioSheetVault.applyCompanionDamageOrHeal('${_esc(c.id)}', '${_esc(sheet.id)}', 5, false)">+5</button>
                        </div>
                    ` : `<strong style="font-size:16px;">${Number(sheet.hpCurrent ?? 10)}/${Number(sheet.hpMax ?? 10)}</strong>`}
                </div>
                <div class="stat-pill">
                    <span class="stat-label">💧 PV Temp</span>
                    ${isEditable ? `
                        <input type="number" min="0" class="form-control" style="width:68px; margin:0 auto; padding:2px 4px; text-align:center; color:#4fc3f7;" value="${Number(sheet.hpTemp) || 0}" onchange="CompendioSheetVault.updateSubSheetField('${_esc(c.id)}', '${_esc(sheet.id)}', 'hpTemp', Math.max(0, Number(this.value)||0))">
                    ` : `<strong style="font-size:16px; color:#4fc3f7;">${Number(sheet.hpTemp) || 0}</strong>`}
                </div>
                <div class="stat-pill">
                    <span class="stat-label">🛡️ CA</span>
                    ${isEditable ? `
                        <input type="number" min="1" class="form-control" style="width:64px; margin:0 auto; padding:2px 4px; text-align:center;" value="${Number(sheet.ac ?? 13)}" onchange="CompendioSheetVault.updateSubSheetField('${_esc(c.id)}', '${_esc(sheet.id)}', 'ac', Math.max(1, Number(this.value)||1))">
                    ` : `<strong style="font-size:16px;">${Number(sheet.ac ?? 13)}</strong>`}
                </div>
            </div>
            ${sheet.compendiumRef ? `<div id="${_esc(containerId)}" style="margin-bottom:10px; max-height:420px; overflow-y:auto; background:#14151c; border:1px solid #353746; border-radius:6px; padding:10px;"><span style="color:#9da2b8; font-size:12px;">Carregando statblock do Compêndio...</span></div>` : ''}
            <div class="form-group">
                <label>Habilidades, Comandos & Notas do Companheiro</label>
                ${isEditable
                    ? `<textarea class="form-control" style="min-height:110px;" onchange="CompendioSheetVault.updateSubSheetField('${_esc(c.id)}', '${_esc(sheet.id)}', 'content', this.value)">${_esc(sheet.content || '')}</textarea>`
                    : `<div class="pdf-fallback-box">${enrichedNotes || '<em>Sem anotações adicionais.</em>'}</div>`}
            </div>
            ${isEditable && enrichedNotes ? `<div style="margin-top:6px; font-size:12px; line-height:1.6;">⚡ <strong>Rolagens Rápidas:</strong><br>${enrichedNotes}</div>` : ''}
        `;
    }

    function _renderTextSubSheetBodyHtml(c, sheet, isEditable) {
        const enriched = (typeof CompendioDice !== 'undefined' && sheet.content)
            ? CompendioDice.enrichTextWithRollButtons(_esc(sheet.content)).replace(/\n/g, '<br>')
            : '';
        return `
            <div class="pdf-viewer-toolbar">
                <strong style="color:#e6c87a; font-size:13px;">${_esc(_kindIcon(sheet.kind))} ${_esc(sheet.title)}</strong>
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                    ${isEditable ? `<button type="button" class="btn-mini" onclick="CompendioSheetVault.openShareModal('${_esc(c.id)}', '${_esc(sheet.id)}')">🔒 Compartilhar</button>` : ''}
                    ${isEditable ? `<button type="button" class="btn-mini danger" onclick="CompendioSheetVault.removeSubSheet('${_esc(c.id)}', '${_esc(sheet.id)}')">🗑️</button>` : ''}
                </div>
            </div>
            ${isEditable ? `
                <div style="margin-bottom:8px;">
                    <input type="text" class="form-control" style="font-weight:bold; margin-bottom:6px;" value="${_esc(sheet.title)}" onchange="CompendioSheetVault.updateSubSheetField('${_esc(c.id)}', '${_esc(sheet.id)}', 'title', this.value)">
                    <textarea class="form-control" style="min-height:180px;" placeholder="Use rolagens como 1d20+8 ou 2d6+4 para criar botões clicáveis..." onchange="CompendioSheetVault.updateSubSheetField('${_esc(c.id)}', '${_esc(sheet.id)}', 'content', this.value)">${_esc(sheet.content || '')}</textarea>
                </div>
            ` : ''}
            <div class="pdf-fallback-box">
                <div style="font-size:12.5px; line-height:1.65;">${enriched || '<em style="color:#8f94a8;">Sub-ficha vazia.</em>'}</div>
            </div>
        `;
    }

    function renderMultiSheetSectionHtml(c, isEditable = true) {
        ensureCharacterSheets(c);
        const visibleSheets = getVisibleSubSheets(c);
        const lockedHiddenCount = Math.max(
            Number(c._lockedSheetCount) || 0,
            Math.max(0, (c.sheets || []).length - visibleSheets.length)
        );
        if (!isEditable && visibleSheets.length === 0 && lockedHiddenCount === 0) return '';

        const activeId = c.activeSubSheetId || 'main';
        const activeSheet = activeId === 'main' ? null : visibleSheets.find(s => s && s.id === activeId) || null;

        const tabButtons = [
            isEditable
                ? `<button type="button" class="subsheet-tab-btn ${activeId === 'main' || !activeSheet ? 'active' : ''}" onclick="CompendioSheetVault.selectSubSheet('${_esc(c.id)}', 'main')">📋 Ficha Base</button>`
                : ''
        ].filter(Boolean);

        visibleSheets.forEach(s => {
            const isActive = activeSheet && activeSheet.id === s.id;
            const shareIcon = s.sharedWithAll ? '🌐' : ((s.sharedWith || []).length > 0 ? '🤝' : '🔒');
            tabButtons.push(`
                <button type="button" class="subsheet-tab-btn ${isActive ? 'active' : ''}" onclick="CompendioSheetVault.selectSubSheet('${_esc(c.id)}', '${_esc(s.id)}')">
                    <span>${_esc(_kindIcon(s.kind))} ${_esc(s.title)}</span>
                    <span style="font-size:10.5px; opacity:0.85;">${shareIcon}</span>
                </button>
            `);
        });

        let activeBodyHtml = '';
        if (activeSheet) {
            if (activeSheet.kind === 'pdf') activeBodyHtml = _renderPdfSheetBodyHtml(c, activeSheet, isEditable);
            else if (activeSheet.kind === 'companion') activeBodyHtml = _renderCompanionSheetBodyHtml(c, activeSheet, isEditable);
            else activeBodyHtml = _renderTextSubSheetBodyHtml(c, activeSheet, isEditable);
        }

        const quickPdfInputId = `quick-attach-pdf-${c.id}`;
        const rightControls = isEditable ? `
            <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;" data-export-hide="1">
                <input type="file" id="${_esc(quickPdfInputId)}" accept=".pdf,application/pdf" style="display:none" onchange="if(this.files&&this.files[0]){CompendioSheetVault.attachPdfSubSheetFromFile('${_esc(c.id)}', this.files[0]); this.value='';}">
                <button type="button" class="btn-mini" onclick="document.getElementById('${_esc(quickPdfInputId)}').click()">＋ PDF</button>
                <button type="button" class="btn-mini" onclick="CompendioSheetVault.openAddSubSheetModal('${_esc(c.id)}')">＋ Sub-Ficha / Pet</button>
                <button type="button" class="btn-mini" onclick="CompendioSheetVault.openShareModal('${_esc(c.id)}')" title="Gerenciar bloqueio por jogador e quem pode ver esta ficha/PDFs">🔒 Privacidade (${c.sharedWithAll ? 'Todos' : ((c.sharedWith || []).length ? (c.sharedWith.length + ' jog.') : 'Privado')})</button>
            </div>
        ` : (lockedHiddenCount > 0 ? `<span class="sheet-lock-badge locked">🔒 ${lockedHiddenCount} sub-ficha(s) privada(s)</span>` : '');

        return `
            <div class="form-section multisheet-vault-box" id="multisheet-vault-${_esc(c.id)}">
                <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
                    <h3 class="form-section-title" style="margin:0; border:none; padding:0;">📚 Multi-Fichas, PDF Viewer & Companheiros (${visibleSheets.length})</h3>
                    ${rightControls}
                </div>
                <div class="subsheet-tabs-row">${tabButtons.join('')}</div>
                ${activeBodyHtml ? `<div class="subsheet-active-body">${activeBodyHtml}</div>` : (isEditable && visibleSheets.length > 0 ? '<div style="font-size:11.5px; color:#9da2b8; margin-top:4px;">💡 Clique em qualquer aba acima para abrir o PDF Viewer embutido, sub-ficha ou companheiro/pet (ou mantenha "📋 Ficha Base" para editar os campos principais abaixo).</div>' : '')}
            </div>
        `;
    }

    function renderSharedReadOnlyCharacterHtml(c, testFilesDropdown = '') {
        ensureCharacterSheets(c);
        const p = _getActivePlayerSafe();
        const ownerName = (typeof getOwnerShown === 'function') ? getOwnerShown(c) : (c.ownerName || 'Jogador');
        const publicIconHtml = (typeof CompendioCharMedia !== 'undefined' && CompendioCharMedia.renderCharacterAvatarThumbHtml)
            ? CompendioCharMedia.renderCharacterAvatarThumbHtml(c, 42, '👁️')
            : '';
        const publicShowcaseHtml = (typeof CompendioCharMedia !== 'undefined' && CompendioCharMedia.renderShowcase)
            ? CompendioCharMedia.renderShowcase(c, false)
            : '';
        const fullBaseShared = canViewSharedCharacterSheet(c, p);
        const visibleSheets = getVisibleSubSheets(c, p);
        if ((c.activeSubSheetId === 'main' || !c.activeSubSheetId) && visibleSheets.length > 0 && !fullBaseShared) {
            c.activeSubSheetId = visibleSheets[0].id;
        }
        const multiSheetHtml = renderMultiSheetSectionHtml(c, false);

        const baseDetailsHtml = fullBaseShared ? `
            <div class="form-section" style="border-color:#4fc3f7;">
                <h3 class="form-section-title">🤝 Ficha Base Compartilhada (Somente Leitura)</h3>
                <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(120px, 1fr)); gap:8px; margin-bottom:10px;">
                    <div class="stat-pill"><span class="stat-label">PV</span><strong>${Number(c.hpCurrent) || 0}/${Number(c.hpMax) || 0}${Number(c.hpTemp) > 0 ? ` <span style="color:#4fc3f7;">(+${Number(c.hpTemp)})</span>` : ''}</strong></div>
                    <div class="stat-pill"><span class="stat-label">CA</span><strong>${Number(c.ac) || 10}</strong></div>
                    <div class="stat-pill"><span class="stat-label">Deslocamento</span><strong>${_esc(c.speed || '9m')}</strong></div>
                </div>
                ${c.inventory ? `<div style="margin-bottom:8px;"><strong style="font-size:12px; color:#d8b467;">Inventário & Ataques:</strong><div class="pdf-fallback-box">${_esc(c.inventory).replace(/\n/g, '<br>')}</div></div>` : ''}
                ${c.notes ? `<div><strong style="font-size:12px; color:#d8b467;">Notas:</strong><div class="pdf-fallback-box">${_esc(c.notes).replace(/\n/g, '<br>')}</div></div>` : ''}
            </div>
        ` : `
            <div class="knowledge-seal-box">
                <strong>🔒 ${visibleSheets.length > 0 ? 'Somente sub-fichas autorizadas estão liberadas' : 'Ficha Privada de Outro Jogador'}</strong>
                <p style="font-size:12.5px; margin:6px 0 0 0; color:#b8b2a6;">
                    ${visibleSheets.length > 0
                        ? `<strong>${_esc(ownerName)}</strong> compartilhou ${visibleSheets.length} sub-ficha(s)/PDF(s) abaixo com você. Os demais dados privados pertencem apenas a <strong>${_esc(ownerName)}</strong> e ao <strong>Mestre (GM)</strong>.`
                        : `Atributos exatos, PDFs privados, inventário e anotações pessoais pertencem apenas a <strong>${_esc(ownerName)}</strong> e ao <strong>Mestre (GM)</strong>.`
                    }
                </p>
            </div>
        `;

        return `
            <div class="info-container" style="max-width:860px;">
                <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; border-bottom:2px groove var(--border-color); padding-bottom:10px; margin-bottom:14px;">
                    <div class="char-hero-title-wrap">
                        ${publicIconHtml}
                        <div>
                            <h2 class="info-title" style="margin:0; border:none; padding:0;">${publicIconHtml ? '' : '👁️ '}${_esc(c.name)} (${fullBaseShared || visibleSheets.length > 0 ? 'Compartilhada' : 'Visão Pública de Grupo'})</h2>
                            <div style="font-size:12px; color:#a0a4b8; margin-top:4px;">
                                Personagem controlado por: <strong>${_esc(ownerName)}</strong>
                            </div>
                        </div>
                    </div>
                    <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;" data-export-hide="1">
                        <button type="button" class="btn-summon-card" onclick="if(typeof openNewCharacterChoiceModal==='function'){openNewCharacterChoiceModal();}else{createNewCharacterForActivePlayer();}">＋ Criar Meu Personagem</button>
                        <button type="button" class="btn-action-bar" onclick="document.getElementById('universal-sheet-import-input').click()">📥 Importar (.JSON / .PDF / .HTML)</button>
                        ${testFilesDropdown}
                    </div>
                </div>
                ${publicShowcaseHtml}
                <div class="form-section">
                    <p style="font-size:14px; margin:6px 0;"><strong>Raça / Origem:</strong> ${_esc(c.race || 'Desconhecido')}</p>
                    <p style="font-size:14px; margin:6px 0;"><strong>Classe / Arquétipo:</strong> ${_esc(c.classLevel || 'Aventureiro')}</p>
                    <p style="font-size:14px; margin:6px 0;"><strong>Estado Aparente:</strong> ${typeof describeQualitativeHealth === 'function' ? describeQualitativeHealth(c.hpCurrent, c.hpMax, 'pc') : 'Ativo'}</p>
                </div>
                ${multiSheetHtml}
                ${baseDetailsHtml}
            </div>
        `;
    }

    global.CompendioSheetVault = {
        ensureCharacterSheets,
        storePdfBlobForSheet,
        getPdfViewerUrl,
        hydratePdfPreviewIfNeeded,
        canEditCharacterSheets,
        canViewSharedCharacterSheet,
        canViewCharacterSubSheet,
        getVisibleSubSheets,
        hasAnyVisibleContentForPlayer,
        selectSubSheet,
        togglePdfViewerMode,
        togglePdfHeight,
        attachPdfSubSheetFromFile,
        createCustomSubSheet,
        updateSubSheetField,
        applyCompanionDamageOrHeal,
        removeSubSheet,
        reparsePdfSheetIntoCharacter,
        toggleCharacterShareAll,
        toggleCharacterSharePlayer,
        toggleSubSheetShareAll,
        toggleSubSheetSharePlayer,
        openAddSubSheetModal,
        _confirmAddFromModal,
        openShareModal,
        renderShareModal,
        loadCompanionStatblockHtml,
        spawnCompanionToTabletop,
        renderMultiSheetSectionHtml,
        renderSharedReadOnlyCharacterHtml
    };
})(typeof window !== 'undefined' ? window : globalThis);
