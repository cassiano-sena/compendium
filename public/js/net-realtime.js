/* =========================================================================
   FASE 5: MULTIPLAYER REAL-TIME PARA ATÉ 8 JOGADORES (SSE + POLLING + DELTAS)
   Sincroniza Tabletop, Fichas, Runa de Combate, Rolagens de Dados, Pings,
   Névoa de Guerra, Conhecimento Assimétrico e Regras entre dispositivos.
   ========================================================================= */

window.onlinePlayersList = window.onlinePlayersList || [];
window.localClientId = window.localClientId || ('cl-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 10000));
window.ttActiveInteraction = window.ttActiveInteraction || null;
window.remoteTabletopCursors = window.remoteTabletopCursors || {};
window.activeTabletopRulers = window.activeTabletopRulers || {};

(function upgradeNetAdapter() {
    if (typeof CompendioNetAdapter === 'undefined') return;

    CompendioNetAdapter.sse = null;
    CompendioNetAdapter.lastServerUpdatedAt = 0;
    CompendioNetAdapter._lastServerRevision = 0;
    CompendioNetAdapter.pollTimer = null;
    CompendioNetAdapter._cursorLastSentAt = 0;
    CompendioNetAdapter._rulerLastSentAt = 0;
    CompendioNetAdapter._writeQueue = Promise.resolve();
    CompendioNetAdapter._inFlightNonEphemeralCount = 0;
    CompendioNetAdapter._syncInFlight = false;
    CompendioNetAdapter._syncQueuedAgain = false;
    CompendioNetAdapter._lastHostLocalTabletopMutationAt = 0;
    CompendioNetAdapter._sseRetryTimer = null;
    CompendioNetAdapter._sseRetryDelayMs = 1500;

    const origInit = CompendioNetAdapter.init.bind(CompendioNetAdapter);

    CompendioNetAdapter.init = function() {
        origInit();
        this._lastStudyReqId = '';
        this._lastCatalogJson = '';
        this._lastKnowledgeJson = '';
        this._lastQuestsJson = '';
        this._lastHitDiceJson = '';
        this._seenPingIds = new Set();
        this._hasAppliedInitialSnapshot = false;
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !this._visListenerBound) {
            this._visListenerBound = true;
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible' && tabletopState?.networkMode === 'lan-sse') {
                    if ((!this.sse || this.sse.readyState === 2) && !window.roomGateBlockState && !window._waitingRoomActive) {
                        this.connectRealtimeServer({ forceReconnect: true });
                    }
                }
            });
        }

        // Estende o listener do BroadcastChannel para Combate, Dados, Ping e Regras
        if (this.channel) {
            const prevOnMessage = this.channel.onmessage;
            this.channel.onmessage = (ev) => {
                if (prevOnMessage) prevOnMessage(ev);
                const msg = ev.data;
                if (!msg || !msg.type) return;
                this.handleIncomingRealtimeMessage(msg);
            };
        }

        this.connectRealtimeServer();
    };

    CompendioNetAdapter._getClientMeta = function() {
        const p = typeof getActivePlayer === 'function' ? getActivePlayer() : null;
        const deviceId = typeof getOrCreateDeviceId === 'function'
            ? getOrCreateDeviceId()
            : (window.localDeviceId || window.localClientId);
        const passcode = typeof getActiveRoomPasscode === 'function' ? getActiveRoomPasscode() : '';
        const isHost = window.isHostClient === true;
        const resolvedId = isHost
            ? ((typeof activePlayerId !== 'undefined' && activePlayerId) ? activePlayerId : (p?.id || 'gm-master'))
            : ((typeof activePlayerId !== 'undefined' && activePlayerId && activePlayerId !== 'gm-master' && p && !p.isUnauthenticated && p.role !== 'gm') ? activePlayerId : '');
        const resolvedRole = (isHost && p && p.role === 'gm') ? 'gm' : 'player';
        return {
            clientId: window.localClientId,
            deviceId,
            senderId: resolvedId,
            senderName: p && !p.isUnauthenticated ? p.name : 'Não autenticado',
            senderRole: resolvedRole,
            senderColor: p?.color || '#d8b467',
            senderAvatar: p?.avatarEmoji || (resolvedRole === 'gm' ? '👑' : '🛡️'),
            passcode
        };
    };

    CompendioNetAdapter._handleServerRejection = function(status, data, opts = {}) {
        if (!data) return;
        if (data.waiting === true) {
            if (window.isHostClient === true) return;
            window.entryApproved = false;
            if (this.sse) {
                try { this.sse.close(); } catch (e) {}
                this.sse = null;
            }
            if (typeof enterWaitingRoomFlow === 'function') enterWaitingRoomFlow(data);
            return;
        }
        if (data.approvalRequired) {
            if (typeof showToast === 'function' && data.error) showToast('⏳ ' + data.error);
            return;
        }
        if (data.gmBlocked || data.accountRequired) {
            // Nunca bloqueia o Host físico nem trava toda a UI por delta efêmero em transição de perfil
            if (window.isHostClient === true || opts.isEphemeral) return;
            if (typeof activePlayerId !== 'undefined') activePlayerId = '';
            if (typeof document !== 'undefined' && document.body && window.isHostClient !== true) {
                document.body.classList.add('remote-locked-preauth');
            }
            if (typeof openProfileManagerModal === 'function') openProfileManagerModal('login');
            if (typeof showToast === 'function' && data.error) showToast('🔒 ' + data.error);
            return;
        }
        if (typeof showRoomGateModal !== 'function') return;
        if (data.banned) showRoomGateModal('banned', data.error || 'Acesso bloqueado pelo Mestre.');
        else if (data.kicked) showRoomGateModal('kicked', data.error || 'Você foi desconectado da sala.');
        else if (data.closed) showRoomGateModal('room_closed', data.error || 'A sala foi encerrada pelo Mestre.');
        else if (status === 401 || data.authRequired) showRoomGateModal('auth_required', data.error || 'Digite a senha da sala.');
    };

    // Executa fetch com AbortController para que uma requisição pendurada nunca trave a fila _writeQueue do Host
    CompendioNetAdapter._fetchWithTimeout = async function(url, options = {}, timeoutMs = 15000) {
        const opts = Object.assign({}, options || {});
        if (!timeoutMs || timeoutMs <= 0 || typeof AbortController === 'undefined' || opts.signal) {
            return await fetch(url, opts);
        }
        const ctrl = new AbortController();
        opts.signal = ctrl.signal;
        const timer = setTimeout(() => {
            try { ctrl.abort(); } catch (e) {}
        }, timeoutMs);
        try {
            return await fetch(url, opts);
        } finally {
            clearTimeout(timer);
        }
    };

    CompendioNetAdapter.postSessionPayload = async function(extraBody, opts = {}) {
        if (!serverWritable) return null;
        const deltaType = extraBody?.delta?.type;
        const isEphemeral = Boolean(
            deltaType && ['CURSOR_MOVE', 'RULER_UPDATE', 'RULER_CLEAR', 'CLIENT_EPHEMERAL_CLEAR', 'PRESENCE_UPDATE', 'STUDY_REQUEST'].includes(deltaType)
        );
        const timeoutMs = Number(opts?.timeoutMs) || (isEphemeral ? 8000 : (extraBody?.compendioData ? 25000 : 15000));
        const execPost = async () => {
            try {
                const meta = this._getClientMeta();
                const res = await this._fetchWithTimeout('/api/session', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(Object.assign(meta, extraBody))
                }, timeoutMs);
                const data = await res.json().catch(() => null);
                if (!res.ok) {
                    if (res.status === 413 && !isEphemeral && typeof showToast === 'function') {
                        showToast('⚠️ ' + (data?.error || 'Dados muito grandes para sincronizar de uma vez.'));
                    } else {
                        this._handleServerRejection(res.status, data, { isEphemeral });
                    }
                    if (extraBody && extraBody.returnErrorObject) {
                        return Object.assign({ ok: false, status: res.status }, data || {});
                    }
                    return null;
                }
                if (data && data.updatedAt) this.lastServerUpdatedAt = Math.max(this.lastServerUpdatedAt || 0, Number(data.updatedAt) || 0);
                if (data && typeof data.revision === 'number') this._lastServerRevision = Math.max(this._lastServerRevision || 0, data.revision);
                return data;
            } catch (e) {
                if (!isEphemeral && e && e.name === 'AbortError' && typeof showToast === 'function') {
                    showToast('⏱️ Tempo limite de sincronização atingido. A fila foi destravada automaticamente.');
                }
                return null;
            }
        };

        if (isEphemeral) {
            return await execPost();
        }

        // Serializa escritas persistentes/estruturais em FIFO para eliminar condição de corrida entre múltiplos cliques/jogadores
        if (extraBody && (extraBody.tabletop || (deltaType && /^(TOKEN_|SHAPE_|FOG_|TEXTBOX_|DRAWING_|TABLETOP_)/.test(deltaType))) && window.isHostClient === true) {
            this._lastHostLocalTabletopMutationAt = Date.now();
        }
        const wasIdle = (this._inFlightNonEphemeralCount || 0) === 0;
        this._inFlightNonEphemeralCount = (this._inFlightNonEphemeralCount || 0) + 1;
        const prev = this._writeQueue || Promise.resolve();
        const task = (wasIdle ? execPost() : prev.catch(() => null).then(() => execPost())).finally(() => {
            this._inFlightNonEphemeralCount = Math.max(0, (this._inFlightNonEphemeralCount || 1) - 1);
        });
        this._writeQueue = task.catch(() => null);
        return await task;
    };

    CompendioNetAdapter.handleIncomingRealtimeMessage = function(msg) {
        if (!msg) return;
        const isTyping = document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);

        if (msg.type === 'DELTA' && msg.delta) {
            if (msg.clientId && msg.clientId === window.localClientId) return;
            this.applyIncomingDelta(msg.delta, msg);
            return;
        }

        if (msg.type === 'COMBAT_SYNC') {
            if (Array.isArray(msg.combatCards)) {
                combatCards = msg.combatCards;
                localStorage.setItem(STORAGE_KEY_CARDS, JSON.stringify(combatCards));
            }
            if (msg.combatTurn) {
                window.combatTurnState = msg.combatTurn;
            }
            if (!isTyping && typeof renderCombatHand === 'function') renderCombatHand();
            if (!isTyping && activeModule === 'tabletop' && typeof renderTabletopModule === 'function') renderTabletopModule();
        } else if (msg.type === 'DICE_ROLL' && msg.roll) {
            if (!window.diceLogData.some(r => r.id === msg.roll.id)) {
                window.diceLogData.push(msg.roll);
                if (typeof CompendioDice !== 'undefined') {
                    CompendioDice.save();
                    CompendioDice.renderWidget();
                }
                const activePl = getActivePlayer();
                const isGm = (typeof isEffectiveGmUser === 'function')
                    ? isEffectiveGmUser(activePl)
                    : Boolean(activePl && !activePl.isUnauthenticated && activePl.role === 'gm' && window.isHostClient !== false);
                if (!msg.roll.isSecret || isGm) {
                    const actorShown = typeof getPlayerDisplayName === 'function'
                        ? getPlayerDisplayName(msg.roll.actorId || msg.senderId, msg.roll.actorName)
                        : msg.roll.actorName;
                    showToast(`🎲 ${actorShown} rolou ${msg.roll.label}: ${msg.roll.total}`);
                    if (typeof CompendioDice3D !== 'undefined' && CompendioDice3D.shouldShowRemote()) {
                        CompendioDice3D.showRoll(msg.roll, { isRemote: true });
                    }
                }
            }
        } else if (msg.type === 'DICE_CLEAR') {
            window.diceLogData = [];
            if (typeof CompendioDice !== 'undefined') {
                CompendioDice.save();
                CompendioDice.renderWidget();
            }
        } else if (msg.type === 'MAP_PING' && msg.ping) {
            const ping = msg.ping;
            if (ping.senderClientId && ping.senderClientId === window.localClientId) return;
            this._seenPingIds = this._seenPingIds || new Set();
            if (ping.id && this._seenPingIds.has(ping.id)) return;
            if (ping.id) {
                this._seenPingIds.add(ping.id);
                if (this._seenPingIds.size > 120) {
                    const first = this._seenPingIds.values().next().value;
                    this._seenPingIds.delete(first);
                }
            }
            if (ping.mapInstanceId && typeof tabletopState === 'object' && tabletopState?.activeMapInstanceId && ping.mapInstanceId !== tabletopState.activeMapInstanceId) {
                return;
            }
            if (activeModule === 'tabletop' && typeof triggerTabletopPingAt === 'function') {
                const pingSender = typeof getPlayerDisplayName === 'function'
                    ? getPlayerDisplayName(ping.senderId, ping.senderName)
                    : ping.senderName;
                triggerTabletopPingAt(ping.x, ping.y, pingSender, false, ping.color, {
                    id: ping.id,
                    mapInstanceId: ping.mapInstanceId || ''
                });
            }
        } else if (msg.type === 'RULES_SYNC') {
            if (msg.rules) window.activeRulesConfig = msg.rules;
            if (Array.isArray(msg.activeMods)) window.installedMods = msg.activeMods;
            if (typeof CompendioModAPI !== 'undefined' && CompendioModAPI.rebuildActiveModHooks) {
                CompendioModAPI.rebuildActiveModHooks();
            }
            if (typeof CompendioRules !== 'undefined') CompendioRules.refreshAllScreens();
        } else if (msg.type === 'STUDY_REQUEST') {
            const isGmNow = typeof isEffectiveGmUser === 'function'
                ? isEffectiveGmUser()
                : Boolean(getActivePlayer()?.role === 'gm' && window.isHostClient !== false);
            if (isGmNow) {
                if (typeof window.enqueueIncomingStudyRequest === 'function') {
                    window.enqueueIncomingStudyRequest(msg);
                }
                if (typeof showToast === 'function') {
                    const aspectTxt = Array.isArray(msg.aspectLabels) && msg.aspectLabels.length
                        ? ` [${msg.aspectLabels.join(', ')}]`
                        : '';
                    const rollTxt = msg.rollSummary ? ` (${msg.rollSummary})` : '';
                    showToast(`🖐️ ${msg.playerName || 'Jogador'} pediu para ESTUDAR${aspectTxt}: "${msg.entityTitle || msg.entityKey}"${rollTxt}`);
                }
            }
        }
    };

    CompendioNetAdapter.applyServerSessionSnapshot = function(sess, meta = {}) {
        if (!sess || typeof sess !== 'object') return;
        if (!meta.fromInit && typeof sess.revision === 'number' && this._lastServerRevision > 0 && sess.revision < this._lastServerRevision) {
            return;
        }
        if (typeof sess.revision === 'number') {
            this._lastServerRevision = meta.fromInit ? sess.revision : Math.max(this._lastServerRevision || 0, sess.revision);
        }
        const isFirstSnapshot = !this._hasAppliedInitialSnapshot;
        this._hasAppliedInitialSnapshot = true;
        this._seenPingIds = this._seenPingIds || new Set();
        if (sess.lastPing && sess.lastPing.id) {
            const pAge = sess.lastPing.ts ? (Date.now() - Number(sess.lastPing.ts)) : Infinity;
            if (isFirstSnapshot || pAge > 8000) {
                this._seenPingIds.add(sess.lastPing.id);
            } else {
                this.handleIncomingRealtimeMessage({ type: 'MAP_PING', ping: sess.lastPing });
            }
        }
        if (typeof fetchCompendiumLocalAssets === 'function') fetchCompendiumLocalAssets();
        if (window.isHostClient === true && sess.hostInitialized === false && typeof this._hasLocalHostCampaignData === 'function' && this._hasLocalHostCampaignData()) {
            window.hasReceivedHostSessionSnapshot = true;
            if (sess.roomConfig && typeof sess.roomConfig === 'object') {
                window.onlineRoomConfig = sess.roomConfig;
            }
            this.syncServerSession();
            return;
        }
        const isTyping = document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);
        const studioOpen = document.getElementById('studio-modal-backdrop')?.classList.contains('open');
        const roleBefore = typeof getActivePlayer === 'function' ? getActivePlayer()?.role : null;

        // No Host, sincronizações disparadas por terceiros nunca devem regredir tabletop/players locais enquanto houver edição recente/em voo
        const hostProtectAuthority = window.isHostClient === true &&
            window.hasReceivedHostSessionSnapshot === true &&
            meta.senderId && !['server', 'host-approval', 'host-scan'].includes(meta.senderId) &&
            ((this._inFlightNonEphemeralCount || 0) > 0 || (Date.now() - (this._lastHostLocalTabletopMutationAt || 0) < 4000));

        let catalogChanged = false;
        let knowledgeChanged = false;
        let questsChanged = false;
        let hitDiceChanged = false;

        if (sess.roomConfig && typeof sess.roomConfig === 'object') {
            window.onlineRoomConfig = sess.roomConfig;
        }
        window.hasReceivedHostSessionSnapshot = true;
        if (!hostProtectAuthority && Array.isArray(sess.players) && (!window.isHostClient || sess.players.length > 0)) {
            const localPinMap = new Map((playersData || []).map(p => [p.id, p.pin || '']));
            playersData = sess.players.map(p => {
                const merged = (p.pin === undefined && window.isHostClient && localPinMap.has(p.id))
                    ? Object.assign({}, p, { pin: localPinMap.get(p.id) })
                    : Object.assign({}, p);
                return typeof ensurePlayerExtendedFields === 'function' ? ensurePlayerExtendedFields(merged) : merged;
            });
            if (window.isHostClient === true && !playersData.some(p => p && p.role === 'gm')) {
                playersData.unshift({ id: 'gm-master', name: 'Mestre (GM)', role: 'gm', pin: '', color: '#d8b467', avatarEmoji: '👑' });
            }
            if (window._autoSelectApprovedPlayerId && playersData.some(p => p.id === window._autoSelectApprovedPlayerId && p.role !== 'gm')) {
                const autoId = window._autoSelectApprovedPlayerId;
                window._autoSelectApprovedPlayerId = null;
                if (typeof switchProfileImmediately === 'function') switchProfileImmediately(autoId);
                if (typeof closeProfileManagerModal === 'function') closeProfileManagerModal(true);
            } else if (!isTyping && typeof renderPlayerIdentitySelector === 'function') {
                renderPlayerIdentitySelector();
            }
        }
        if (Array.isArray(sess.characters) && (!window.isHostClient || sess.hostInitialized !== false || sess.characters.length > 0)) {
            charactersData = sess.characters.map(ch => {
                if (typeof CompendioSheetVault !== 'undefined' && CompendioSheetVault.ensureCharacterSheets) {
                    return CompendioSheetVault.ensureCharacterSheets(ch);
                }
                return ch;
            });
            if (!isTyping && activeModule === 'character') renderCharacterModule();
        }
        if (!hostProtectAuthority && sess.tabletop && typeof sess.tabletop === 'object' && Array.isArray(sess.tabletop.tokens)) {
            const rawInter = window.ttActiveInteraction;
            if (rawInter && typeof rawInter === 'object' && !rawInter.at) rawInter.at = Date.now();
            const inter = (rawInter && (!rawInter.at || Date.now() - rawInter.at < 20000)) ? rawInter : null;
            if (rawInter && !inter) window.ttActiveInteraction = null;
            const prevLocalTokens = (tabletopState && Array.isArray(tabletopState.tokens)) ? tabletopState.tokens : [];
            const prevLocalShapes = (tabletopState && Array.isArray(tabletopState.aoeTemplates)) ? tabletopState.aoeTemplates : [];
            const prevLocalFog = (tabletopState && Array.isArray(tabletopState.fogRegions)) ? tabletopState.fogRegions : [];
            const prevLocalText = (tabletopState && Array.isArray(tabletopState.textBoxes)) ? tabletopState.textBoxes : [];
            const prevLocalDraw = (tabletopState && Array.isArray(tabletopState.drawings)) ? tabletopState.drawings : [];
            tabletopState = sess.tabletop;
            if (!Array.isArray(tabletopState.fogRegions)) tabletopState.fogRegions = [];
            if (!Array.isArray(tabletopState.textBoxes)) tabletopState.textBoxes = [];
            if (!Array.isArray(tabletopState.drawings)) tabletopState.drawings = [];
            if (tabletopState.gridSnap !== undefined && tabletopState.snapToGrid === undefined) {
                tabletopState.snapToGrid = Boolean(tabletopState.gridSnap);
            }
            // Preserva objeto sendo arrastado/editado localmente para nunca cancelar ações simultâneas
            if (inter && inter.type === 'token' && inter.id) {
                const mine = prevLocalTokens.find(t => t.id === inter.id);
                const idx = tabletopState.tokens.findIndex(t => t.id === inter.id);
                if (mine && idx >= 0) tabletopState.tokens[idx] = mine;
            } else if (inter && inter.type === 'shape' && inter.id && Array.isArray(tabletopState.aoeTemplates)) {
                const mine = prevLocalShapes.find(s => s.id === inter.id);
                const idx = tabletopState.aoeTemplates.findIndex(s => s.id === inter.id);
                if (mine && idx >= 0) tabletopState.aoeTemplates[idx] = mine;
            } else if (inter && inter.type === 'fog' && inter.id && Array.isArray(tabletopState.fogRegions)) {
                const mine = prevLocalFog.find(f => f.id === inter.id);
                const idx = tabletopState.fogRegions.findIndex(f => f.id === inter.id);
                if (mine && idx >= 0) tabletopState.fogRegions[idx] = mine;
            } else if (inter && inter.type === 'textbox' && inter.id && Array.isArray(tabletopState.textBoxes)) {
                const mine = prevLocalText.find(tb => tb.id === inter.id);
                const idx = tabletopState.textBoxes.findIndex(tb => tb.id === inter.id);
                if (mine && idx >= 0) tabletopState.textBoxes[idx] = mine;
            } else if (inter && inter.type === 'drawing' && inter.id && Array.isArray(tabletopState.drawings)) {
                const mine = prevLocalDraw.find(dr => dr.id === inter.id);
                const idx = tabletopState.drawings.findIndex(dr => dr.id === inter.id);
                if (mine && idx >= 0) tabletopState.drawings[idx] = mine;
            }
            if (!isTyping && !inter && activeModule === 'tabletop') renderTabletopModule();
        }

        if (Array.isArray(sess.ephemeralCursors)) {
            const nextCursors = {};
            sess.ephemeralCursors.forEach(c => {
                if (c && c.clientId && c.clientId !== window.localClientId) {
                    nextCursors[c.clientId] = c;
                }
            });
            window.remoteTabletopCursors = nextCursors;
            if (typeof renderRemoteCursorsLayer === 'function') renderRemoteCursorsLayer();
        }
        if (Array.isArray(sess.ephemeralRulers)) {
            const myRuler = window.activeTabletopRulers[window.localClientId];
            const nextRulers = {};
            if (myRuler) nextRulers[window.localClientId] = myRuler;
            sess.ephemeralRulers.forEach(r => {
                if (r && r.clientId && r.clientId !== window.localClientId) {
                    nextRulers[r.clientId] = r;
                }
            });
            window.activeTabletopRulers = nextRulers;
            if (typeof renderTabletopRulersLayer === 'function') renderTabletopRulersLayer();
        }

        if (sess.knowledge && typeof sess.knowledge === 'object') {
            const nextKnowJson = JSON.stringify(sess.knowledge);
            const curKnowJson = this._lastKnowledgeJson || (typeof entityKnowledge !== 'undefined' ? JSON.stringify(entityKnowledge) : '');
            if (nextKnowJson !== curKnowJson || (Object.keys(sess.knowledge).length === 0 && typeof entityKnowledge !== 'undefined' && Object.keys(entityKnowledge).length > 0)) {
                this._lastKnowledgeJson = nextKnowJson;
                entityKnowledge = sess.knowledge;
                knowledgeChanged = true;
            } else {
                this._lastKnowledgeJson = nextKnowJson;
            }
        }

        if (sess.compendioData && typeof sess.compendioData === 'object') {
            const nextCatJson = JSON.stringify(sess.compendioData);
            const curCatJson = this._lastCatalogJson || (typeof compendioData !== 'undefined' ? JSON.stringify(compendioData) : '');
            if (nextCatJson !== curCatJson) {
                this._lastCatalogJson = nextCatJson;
                if (typeof compendioData !== 'undefined' && compendioData && typeof compendioData === 'object') {
                    Object.keys(compendioData).forEach(k => delete compendioData[k]);
                    Object.assign(compendioData, sess.compendioData);
                }
                catalogChanged = true;
            } else {
                this._lastCatalogJson = nextCatJson;
            }
        }

        if (Array.isArray(sess.quests)) {
            const nextQuestsJson = JSON.stringify(sess.quests);
            const curQuestsJson = this._lastQuestsJson || (typeof questsData !== 'undefined' ? JSON.stringify(questsData) : '');
            if (nextQuestsJson !== curQuestsJson) {
                this._lastQuestsJson = nextQuestsJson;
                questsData = sess.quests;
                questsChanged = true;
            } else {
                this._lastQuestsJson = nextQuestsJson;
            }
        }

        if (Array.isArray(sess.hitDice)) {
            const nextHdJson = JSON.stringify(sess.hitDice);
            const curHdJson = this._lastHitDiceJson || (typeof hitDiceData !== 'undefined' ? JSON.stringify(hitDiceData) : '');
            if (nextHdJson !== curHdJson) {
                this._lastHitDiceJson = nextHdJson;
                hitDiceData = sess.hitDice;
                hitDiceChanged = true;
            } else {
                this._lastHitDiceJson = nextHdJson;
            }
        }

        if (sess.lastStudyRequest && sess.lastStudyRequest.id && sess.lastStudyRequest.id !== this._lastStudyReqId) {
            this._lastStudyReqId = sess.lastStudyRequest.id;
            const isGmNow = typeof isEffectiveGmUser === 'function'
                ? isEffectiveGmUser()
                : Boolean(getActivePlayer()?.role === 'gm' && window.isHostClient !== false);
            if (isGmNow) {
                if (typeof window.enqueueIncomingStudyRequest === 'function') {
                    window.enqueueIncomingStudyRequest(sess.lastStudyRequest);
                }
                if (typeof showToast === 'function') {
                    const aspectTxt = Array.isArray(sess.lastStudyRequest.aspectLabels) && sess.lastStudyRequest.aspectLabels.length
                        ? ` [${sess.lastStudyRequest.aspectLabels.join(', ')}]`
                        : '';
                    showToast(`🖐️ ${sess.lastStudyRequest.playerName || 'Jogador'} pediu para ESTUDAR${aspectTxt}: "${sess.lastStudyRequest.entityTitle || sess.lastStudyRequest.entityKey}"`);
                }
            }
        }

        if (Array.isArray(sess.combatCards)) {
            combatCards = sess.combatCards;
            if (sess.combatTurn) window.combatTurnState = sess.combatTurn;
            if (!isTyping && typeof renderCombatHand === 'function') renderCombatHand();
            if (!isTyping && !window.ttActiveInteraction && activeModule === 'tabletop' && typeof renderTabletopModule === 'function') renderTabletopModule();
        }
        if (Array.isArray(sess.diceLog) && sess.diceLog.length > window.diceLogData.length) {
            window.diceLogData = sess.diceLog;
            if (typeof CompendioDice !== 'undefined') CompendioDice.renderWidget();
        }
        let rulesOrModsChanged = false;
        if (sess.rules && typeof sess.rules === 'object') {
            const nextRJson = JSON.stringify(sess.rules);
            if (nextRJson !== this._lastRulesJson) {
                this._lastRulesJson = nextRJson;
                window.activeRulesConfig = sess.rules;
                rulesOrModsChanged = true;
            }
        }
        if (Array.isArray(sess.activeMods)) {
            const nextMJson = JSON.stringify(sess.activeMods.map(m => ({ id: m.id, enabled: m.enabled, version: m.version, scriptCode: m.scriptCode, rulesPatch: m.rulesPatch })));
            if (nextMJson !== this._lastModsJson) {
                this._lastModsJson = nextMJson;
                window.installedMods = sess.activeMods;
                if (typeof CompendioModAPI !== 'undefined' && CompendioModAPI.rebuildActiveModHooks) {
                    CompendioModAPI.rebuildActiveModHooks();
                }
                rulesOrModsChanged = true;
            }
        }
        if (rulesOrModsChanged && typeof CompendioRules !== 'undefined') {
            CompendioRules.updateRulesSidebarBadge();
            if (!isTyping && !window.ttActiveInteraction && CompendioRules.refreshAllScreens) CompendioRules.refreshAllScreens();
        }
        if (window.isHostClient === true && sess.wildMagic && typeof CompendioWildMagic !== 'undefined' && CompendioWildMagic.isAuthorized()) {
            const nextWmJson = JSON.stringify(sess.wildMagic);
            if (nextWmJson !== this._lastWildMagicJson) {
                this._lastWildMagicJson = nextWmJson;
                CompendioWildMagic.applyServerState(sess.wildMagic);
            }
        }

        if (typeof ensureSafeInitialProfileForClient === 'function') ensureSafeInitialProfileForClient();
        if (typeof updateSidebarIdentityAndRoomUI === 'function') updateSidebarIdentityAndRoomUI();
        if (document.getElementById('profiles-lobby-backdrop')?.classList.contains('open') && typeof renderProfileManagerModal === 'function') {
            renderProfileManagerModal(window._activeProfileTab || 'login');
        }
        if (typeof renderPlayerIdentitySelector === 'function') {
            renderPlayerIdentitySelector();
        }

        const roleAfter = typeof getActivePlayer === 'function' ? getActivePlayer()?.role : null;
        const roleChanged = roleBefore !== roleAfter;

        if ((catalogChanged || knowledgeChanged || questsChanged || hitDiceChanged) && window.isHostClient && typeof saveLocalPersistence === 'function') {
            saveLocalPersistence();
        }

        if ((catalogChanged || knowledgeChanged || questsChanged || hitDiceChanged || roleChanged) && !studioOpen && typeof refreshCompendiumViewAfterSync === 'function') {
            refreshCompendiumViewAfterSync({
                catalogChanged: catalogChanged || roleChanged,
                knowledgeChanged: knowledgeChanged || roleChanged,
                questsChanged,
                hitDiceChanged
            });
        }
    };

    CompendioNetAdapter.connectRealtimeServer = async function(options = {}) {
        const forceReconnect = Boolean(options && options.forceReconnect);
        if (this._connectingRealtime && !forceReconnect) return;
        if (!forceReconnect && this.sse && this.sse.readyState !== 2 && tabletopState.networkMode === 'lan-sse') {
            return;
        }
        // Sequência monotônica impede que reconexões concorrentes (forceReconnect/visibilitychange) abram dois EventSource
        const connectSeq = (this._connectSeq = (this._connectSeq || 0) + 1);
        this._connectingRealtime = true;
        try {
            const devId = typeof getOrCreateDeviceId === 'function' ? getOrCreateDeviceId() : (window.localDeviceId || window.localClientId);
            const stRes = await this._fetchWithTimeout(`/api/status?deviceId=${encodeURIComponent(devId)}`, { cache: 'no-store' }, 8000);
            if (this._connectSeq !== connectSeq) return;
            if (!stRes.ok) return;
            const stData = await stRes.json();
            if (this._connectSeq !== connectSeq) return;
            if (!stData || !stData.multiplayerReady) return;

            if (typeof stData.isHostClient === 'boolean') window.isHostClient = stData.isHostClient;
            window.entryApproved = stData.isHostClient === true || stData.entryApproved !== false;
            if (stData.room) window.onlineRoomConfig = stData.room;
            if (Array.isArray(stData.onlinePlayers)) window.onlinePlayersList = stData.onlinePlayers;
            if (Array.isArray(stData.waitingRoom)) window.waitingRoomList = stData.waitingRoom;
            if (Array.isArray(stData.pendingApprovals)) window.pendingApprovalsList = stData.pendingApprovals;

            if (!stData.isHostClient && stData.entryApproved === false) {
                if (this.sse) {
                    try { this.sse.close(); } catch (e) {}
                    this.sse = null;
                }
                if (typeof enterWaitingRoomFlow === 'function') enterWaitingRoomFlow(stData);
                return;
            }

            if ((window.isHostClient || window.hasReceivedHostSessionSnapshot) && typeof ensureSafeInitialProfileForClient === 'function') {
                ensureSafeInitialProfileForClient();
            }
            if (typeof updateSidebarIdentityAndRoomUI === 'function') updateSidebarIdentityAndRoomUI();
            if (typeof updateConnectedPlayersPresenceUI === 'function') updateConnectedPlayersPresenceUI();

            tabletopState.networkMode = stData.sseReady ? 'lan-sse' : 'lan-poll';
            const meta = this._getClientMeta();

            if (stData.sseReady && typeof EventSource !== 'undefined') {
                if (!forceReconnect && this.sse && this.sse.readyState !== 2) return;
                if (this.sse) {
                    try { this.sse.close(); } catch (e) {}
                    this.sse = null;
                }
                const params = new URLSearchParams({
                    clientId: meta.clientId,
                    deviceId: meta.deviceId,
                    playerId: meta.senderId,
                    playerName: meta.senderName,
                    role: meta.senderRole,
                    color: meta.senderColor,
                    avatarEmoji: meta.senderAvatar,
                    passcode: meta.passcode
                });
                this._sseConnectedPlayerId = meta.senderId || '';
                const es = new EventSource(`/api/events?${params.toString()}`);
                this.sse = es;

                es.addEventListener('init', (ev) => {
                    try {
                        this._sseRetryDelayMs = 1500;
                        if (this._sseRetryTimer) {
                            clearTimeout(this._sseRetryTimer);
                            this._sseRetryTimer = null;
                        }
                        const data = JSON.parse(ev.data);
                        if (typeof data.isHostClient === 'boolean') window.isHostClient = data.isHostClient;
                        window.entryApproved = data.isHostClient === true || data.entryApproved !== false;
                        if (data.room) window.onlineRoomConfig = data.room;
                        if (Array.isArray(data.onlinePlayers)) window.onlinePlayersList = data.onlinePlayers;
                        if (Array.isArray(data.waitingRoom)) window.waitingRoomList = data.waitingRoom;
                        if (Array.isArray(data.pendingApprovals)) window.pendingApprovalsList = data.pendingApprovals;
                        window.roomGateBlockState = null;

                        if (data.session) {
                            const hasHostLocalData = typeof this._hasLocalHostCampaignData === 'function' && this._hasLocalHostCampaignData();
                            if (window.isHostClient && data.session.hostInitialized === false) {
                                window.hasReceivedHostSessionSnapshot = true;
                                this._hasAppliedInitialSnapshot = true;
                                if (!hasHostLocalData) {
                                    this.applyServerSessionSnapshot(data.session, { fromInit: true });
                                }
                                this.syncServerSession();
                            } else {
                                this.applyServerSessionSnapshot(data.session, { fromInit: true });
                            }
                        } else if (typeof ensureSafeInitialProfileForClient === 'function') {
                            ensureSafeInitialProfileForClient();
                        }
                        if (typeof updateSidebarIdentityAndRoomUI === 'function') updateSidebarIdentityAndRoomUI();
                        if (typeof updateConnectedPlayersPresenceUI === 'function') updateConnectedPlayersPresenceUI();
                        if (activeModule === 'tabletop' && typeof renderTabletopModule === 'function') renderTabletopModule();
                        else if (activeModule === 'character' && typeof renderCharacterModule === 'function') renderCharacterModule();
                        else if (activeModule === 'compendium' && !window.isHostClient && typeof refreshCompendiumViewAfterSync === 'function') {
                            refreshCompendiumViewAfterSync({ catalogChanged: true, knowledgeChanged: true });
                        }
                    } catch (e) {}
                });

                es.onerror = () => {
                    if (this.sse !== es) return;
                    if (window.roomGateBlockState || window._waitingRoomActive) return;
                    if (es.readyState === 2) {
                        try { es.close(); } catch (e) {}
                        this.sse = null;
                        if (!this._sseRetryTimer) {
                            const waitMs = Math.min(8000, this._sseRetryDelayMs || 1500);
                            this._sseRetryDelayMs = Math.min(8000, Math.round(waitMs * 1.5));
                            this._sseRetryTimer = setTimeout(() => {
                                this._sseRetryTimer = null;
                                if (!window.roomGateBlockState && !window._waitingRoomActive) {
                                    this.connectRealtimeServer({ forceReconnect: true });
                                }
                            }, waitMs);
                        }
                    }
                };

                es.addEventListener('waiting_room_update', (ev) => {
                    try {
                        const data = JSON.parse(ev.data);
                        if (Array.isArray(data.waitingRoom)) {
                            const prevCount = Array.isArray(window.waitingRoomList) ? window.waitingRoomList.length : 0;
                            window.waitingRoomList = data.waitingRoom;
                            if (window.isHostClient && data.waitingRoom.length > prevCount && typeof showToast === 'function') {
                                const latest = data.waitingRoom[data.waitingRoom.length - 1];
                                showToast(`⏳ Sala de Espera: "${latest?.requestedName || 'Visitante'}" aguarda aprovação para entrar!`);
                            }
                            if (typeof updateSidebarIdentityAndRoomUI === 'function') updateSidebarIdentityAndRoomUI();
                            if (document.getElementById('multiplayer-room-backdrop')?.classList.contains('open') && typeof renderMultiplayerRoomModal === 'function') {
                                renderMultiplayerRoomModal(window._activeRoomTab || 'room');
                            }
                        }
                    } catch (e) {}
                });

                es.addEventListener('approval_queue_update', (ev) => {
                    try {
                        const data = JSON.parse(ev.data);
                        if (Array.isArray(data.pendingApprovals)) {
                            const prevPending = (window.pendingApprovalsList || []).filter(a => a.status === 'pending').length;
                            window.pendingApprovalsList = data.pendingApprovals;
                            const nextPending = data.pendingApprovals.filter(a => a.status === 'pending').length;
                            if (window.isHostClient && nextPending > prevPending && typeof showToast === 'function') {
                                showToast(`📋 Nova solicitação (${nextPending} pendente) em 🌐 Sala / 👥 Contas!`);
                            }
                            if (typeof updateSidebarIdentityAndRoomUI === 'function') updateSidebarIdentityAndRoomUI();
                            if (document.getElementById('multiplayer-room-backdrop')?.classList.contains('open') && typeof renderMultiplayerRoomModal === 'function') {
                                renderMultiplayerRoomModal(window._activeRoomTab || 'room');
                            }
                            if (document.getElementById('profiles-lobby-backdrop')?.classList.contains('open') && typeof renderProfileManagerModal === 'function') {
                                renderProfileManagerModal(window._activeProfileTab || 'login');
                            }
                        }
                    } catch (e) {}
                });

                es.addEventListener('approval_resolved', (ev) => {
                    try {
                        const data = JSON.parse(ev.data);
                        const myDev = typeof getOrCreateDeviceId === 'function' ? getOrCreateDeviceId() : '';
                        if (data.requestedByDeviceId && data.requestedByDeviceId === myDev) {
                            const req = data.request || {};
                            if (req.status === 'approved') {
                                if (req.type === 'player_create' && data.createdPlayerId) {
                                    window._autoSelectApprovedPlayerId = data.createdPlayerId;
                                    if (playersData.some(p => p.id === data.createdPlayerId)) {
                                        if (typeof switchProfileImmediately === 'function') switchProfileImmediately(data.createdPlayerId);
                                        if (typeof closeProfileManagerModal === 'function') closeProfileManagerModal(true);
                                    }
                                }
                                if (typeof showToast === 'function') showToast('✅ Solicitação aprovada pelo Host/Mestre!');
                            } else if (req.status === 'rejected') {
                                if (typeof showToast === 'function') showToast(`❌ Solicitação recusada: ${req.reason || 'Negada pelo Host.'}`);
                            }
                        }
                    } catch (e) {}
                });

                es.addEventListener('presence', (ev) => {
                    try {
                        const data = JSON.parse(ev.data);
                        if (Array.isArray(data.onlinePlayers)) {
                            window.onlinePlayersList = data.onlinePlayers;
                            if (typeof updateSidebarIdentityAndRoomUI === 'function') updateSidebarIdentityAndRoomUI();
                            if (typeof updateConnectedPlayersPresenceUI === 'function') {
                                updateConnectedPlayersPresenceUI();
                            } else if (activeModule === 'tabletop' && typeof renderTabletopModule === 'function') {
                                renderTabletopModule();
                            }
                            if (document.getElementById('multiplayer-room-backdrop')?.classList.contains('open') && typeof renderMultiplayerRoomModal === 'function') {
                                renderMultiplayerRoomModal(window._activeRoomTab || 'room');
                            }
                        }
                    } catch (e) {}
                });

                es.addEventListener('room_update', (ev) => {
                    try {
                        const data = JSON.parse(ev.data);
                        if (data.room) window.onlineRoomConfig = data.room;
                        if (Array.isArray(data.onlinePlayers)) window.onlinePlayersList = data.onlinePlayers;
                        if (typeof ensureSafeInitialProfileForClient === 'function') ensureSafeInitialProfileForClient();
                        if (typeof updateSidebarIdentityAndRoomUI === 'function') updateSidebarIdentityAndRoomUI();
                        if (typeof updateConnectedPlayersPresenceUI === 'function') updateConnectedPlayersPresenceUI();
                        if (document.getElementById('multiplayer-room-backdrop')?.classList.contains('open') && typeof renderMultiplayerRoomModal === 'function') {
                            renderMultiplayerRoomModal(window._activeRoomTab || 'room');
                        }
                    } catch (e) {}
                });

                ['kicked', 'banned', 'room_closed', 'room_locked', 'room_full', 'auth_required', 'approval_required'].forEach(evtName => {
                    es.addEventListener(evtName, (ev) => {
                        try {
                            const data = JSON.parse(ev.data || '{}');
                            es.close();
                            if (this.sse === es) this.sse = null;
                            if (evtName === 'room_closed' && window.onlineRoomConfig) {
                                window.onlineRoomConfig.isOpen = false;
                            }
                            if (evtName === 'approval_required') {
                                window.entryApproved = false;
                                if (typeof enterWaitingRoomFlow === 'function') enterWaitingRoomFlow(data);
                                return;
                            }
                            if (typeof updateSidebarIdentityAndRoomUI === 'function') updateSidebarIdentityAndRoomUI();
                            if (typeof showRoomGateModal === 'function') {
                                showRoomGateModal(evtName, data.reason || '');
                            }
                        } catch (e) {}
                    });
                });

                es.addEventListener('delta', (ev) => {
                    try {
                        const data = JSON.parse(ev.data);
                        if (typeof data?.revision === 'number') {
                            this._lastServerRevision = Math.max(this._lastServerRevision || 0, data.revision);
                        }
                        if (!data || data.senderClientId === window.localClientId) return;
                        const d = data.delta;
                        if (!d) return;
                        this.applyIncomingDelta(d, data);
                    } catch (e) {}
                });

                es.addEventListener('sync', (ev) => {
                    try {
                        const data = JSON.parse(ev.data);
                        if (!data || data.senderClientId === window.localClientId) return;
                        if (data.session) this.applyServerSessionSnapshot(data.session, { senderId: data.senderId || '', senderClientId: data.senderClientId || '' });
                    } catch (e) {}
                });
            } else {
                // Fallback de Polling para server.ps1 (trava _pollInFlight evita requisições sobrepostas se o servidor demorar >2.5s)
                if (this.pollTimer) clearInterval(this.pollTimer);
                this._pollInFlight = false;
                this.pollTimer = setInterval(async () => {
                    if (this._pollInFlight) return;
                    this._pollInFlight = true;
                    try {
                        const m = this._getClientMeta();
                        const qs = new URLSearchParams({
                            clientId: m.clientId,
                            deviceId: m.deviceId,
                            playerId: m.senderId,
                            playerName: m.senderName,
                            role: m.senderRole,
                            color: m.senderColor,
                            avatarEmoji: m.senderAvatar,
                            passcode: m.passcode
                        });
                        const r = await this._fetchWithTimeout(`/api/session?${qs.toString()}`, { cache: 'no-store' }, 10000);
                        const d = await r.json().catch(() => null);
                        if (!r.ok) {
                            this._handleServerRejection(r.status, d);
                            return;
                        }
                        if (d && typeof d.isHostClient === 'boolean') window.isHostClient = d.isHostClient;
                        if (d && d.room) window.onlineRoomConfig = d.room;
                        if (d && Array.isArray(d.onlinePlayers)) window.onlinePlayersList = d.onlinePlayers;
                        if (typeof updateSidebarIdentityAndRoomUI === 'function') updateSidebarIdentityAndRoomUI();
                        if (typeof updateConnectedPlayersPresenceUI === 'function') updateConnectedPlayersPresenceUI();
                        if (d && d.session) {
                            const isFirstPoll = this.lastServerUpdatedAt === 0;
                            const hasHostLocalData = typeof this._hasLocalHostCampaignData === 'function' && this._hasLocalHostCampaignData();
                            if (isFirstPoll && window.isHostClient && d.session.hostInitialized === false) {
                                window.hasReceivedHostSessionSnapshot = true;
                                this._hasAppliedInitialSnapshot = true;
                                this.lastServerUpdatedAt = d.session.updatedAt || Date.now();
                                if (!hasHostLocalData) {
                                    this.applyServerSessionSnapshot(d.session);
                                }
                                this.syncServerSession();
                            } else if (
                                d.session.updatedAt > this.lastServerUpdatedAt &&
                                !(typeof d.session.revision === 'number' && this._lastServerRevision && d.session.revision < this._lastServerRevision)
                            ) {
                                this.lastServerUpdatedAt = d.session.updatedAt;
                                this.applyServerSessionSnapshot(d.session);
                            }
                        }
                    } catch (e) {
                    } finally {
                        this._pollInFlight = false;
                    }
                }, 2500);
            }
        } catch (e) {
        } finally {
            if (this._connectSeq === connectSeq) {
                this._connectingRealtime = false;
            }
        }
    };

    CompendioNetAdapter.sendPresenceUpdate = async function() {
        await this.postSessionPayload({ delta: { type: 'PRESENCE_UPDATE' } });
        if (window.isHostClient !== true && serverWritable) {
            try {
                const m = this._getClientMeta();
                if (m.senderId && m.senderId !== 'gm-master') {
                    // Se o SSE foi aberto antes do login (URL sem playerId), reconecta com a URL autenticada para sobreviver a auto-reconnects futuros
                    if (tabletopState?.networkMode === 'lan-sse' && this.sse && this._sseConnectedPlayerId !== m.senderId) {
                        this.connectRealtimeServer({ forceReconnect: true });
                        return;
                    }
                    const qs = new URLSearchParams({
                        clientId: m.clientId || '',
                        deviceId: m.deviceId || '',
                        playerId: m.senderId || '',
                        passcode: m.passcode || ''
                    });
                    const r = await this._fetchWithTimeout(`/api/session?${qs.toString()}`, { cache: 'no-store' }, 10000);
                    if (r.ok) {
                        const d = await r.json().catch(() => null);
                        if (d && d.session) {
                            this.applyServerSessionSnapshot(d.session, { senderId: 'server', fromPresenceRefresh: true });
                        }
                    }
                }
            } catch (e) {}
        }
    };

    CompendioNetAdapter.applyIncomingDelta = function(d, data = {}) {
        if (!d || typeof d !== 'object') return;
        const rawInter = window.ttActiveInteraction;
        if (rawInter && typeof rawInter === 'object' && !rawInter.at) rawInter.at = Date.now();
        const inter = (rawInter && (!rawInter.at || Date.now() - rawInter.at < 20000)) ? rawInter : null;
        if (rawInter && !inter) window.ttActiveInteraction = null;

        if (d.type === 'CHARACTER_UPDATE' && d.character && d.character.id) {
            if (!Array.isArray(charactersData)) charactersData = [];
            const idx = charactersData.findIndex(c => c && c.id === d.character.id);
            const updatedChar = idx >= 0
                ? Object.assign({}, charactersData[idx], d.character)
                : Object.assign({}, d.character);
            if (idx >= 0) charactersData[idx] = updatedChar;
            else charactersData.push(updatedChar);
            if (typeof CompendioCharMedia !== 'undefined' && CompendioCharMedia.ensureCharacterMediaFields) {
                CompendioCharMedia.ensureCharacterMediaFields(updatedChar);
            }
            if (typeof CompendioSheetVault !== 'undefined' && CompendioSheetVault.ensureCharacterSheets) {
                CompendioSheetVault.ensureCharacterSheets(updatedChar);
            }
            if (typeof saveLocalPersistence === 'function' && window.isHostClient === true) {
                saveLocalPersistence();
            }
            const isTyping = document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);
            if (!isTyping && activeModule === 'character' && typeof renderCharacterModule === 'function') {
                renderCharacterModule();
            } else if (activeModule === 'tabletop' && !inter) {
                if (typeof refreshTabletopInitiativeWidget === 'function') refreshTabletopInitiativeWidget();
                if (typeof renderTabletopModule === 'function' && window.ttDrawerOpen) updateTokenDrawerUI?.();
            }
            return;
        }

        if (d.type === 'CHARACTERS_SYNC' && Array.isArray(d.characters)) {
            charactersData = d.characters;
            if (typeof saveLocalPersistence === 'function' && window.isHostClient === true) {
                saveLocalPersistence();
            }
            const isTyping = document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);
            if (!isTyping && activeModule === 'character' && typeof renderCharacterModule === 'function') {
                renderCharacterModule();
            }
            return;
        }

        if (d.type === 'DICE_ROLL' && d.roll) {
            this.handleIncomingRealtimeMessage({ type: 'DICE_ROLL', senderId: data.senderId, roll: d.roll });
            return;
        }
        if (d.type === 'DICE_CLEAR') {
            this.handleIncomingRealtimeMessage({ type: 'DICE_CLEAR' });
            return;
        }
        if (d.type === 'MAP_PING' && d.ping) {
            this.handleIncomingRealtimeMessage({ type: 'MAP_PING', ping: d.ping });
            return;
        }
        if (d.type === 'STUDY_REQUEST') {
            if (d.id) this._lastStudyReqId = d.id;
            this.handleIncomingRealtimeMessage({
                type: 'STUDY_REQUEST',
                id: d.id || d.requestId || '',
                requestId: d.requestId || d.id || '',
                tokenId: d.tokenId || '',
                aspects: Array.isArray(d.aspects) ? d.aspects : ['full'],
                aspectLabels: Array.isArray(d.aspectLabels) ? d.aspectLabels : [],
                rollSummary: d.rollSummary || '',
                note: d.note || '',
                entityKey: d.entityKey,
                entityTitle: d.entityTitle,
                playerId: d.playerId || data.senderId,
                playerName: d.playerName || data.senderName
            });
            return;
        }
        if (d.type === 'CURSOR_MOVE') {
            const cid = d.clientId || data.senderClientId || data.senderId;
            if (!cid || cid === window.localClientId) return;
            if (d.visible === false) delete window.remoteTabletopCursors[cid];
            else window.remoteTabletopCursors[cid] = Object.assign({ clientId: cid }, d);
            if (typeof renderRemoteCursorsLayer === 'function') renderRemoteCursorsLayer();
            return;
        }
        if (d.type === 'RULER_UPDATE' && d.ruler) {
            const cid = d.clientId || d.ruler.clientId || data.senderClientId || data.senderId;
            if (!cid || cid === window.localClientId) return;
            window.activeTabletopRulers[cid] = Object.assign({ clientId: cid }, d.ruler);
            if (typeof renderTabletopRulersLayer === 'function') renderTabletopRulersLayer();
            return;
        }
        if (d.type === 'RULER_CLEAR') {
            const cid = d.clientId || data.senderClientId || data.senderId;
            if (!cid || cid === window.localClientId) return;
            delete window.activeTabletopRulers[cid];
            if (typeof renderTabletopRulersLayer === 'function') renderTabletopRulersLayer();
            return;
        }
        if (d.type === 'CLIENT_EPHEMERAL_CLEAR') {
            const cid = d.clientId;
            if (!cid) return;
            delete window.remoteTabletopCursors[cid];
            delete window.activeTabletopRulers[cid];
            if (typeof renderRemoteCursorsLayer === 'function') renderRemoteCursorsLayer();
            if (typeof renderTabletopRulersLayer === 'function') renderTabletopRulersLayer();
            return;
        }

        if (!tabletopState || typeof tabletopState !== 'object') return;
        if (!Array.isArray(tabletopState.tokens)) tabletopState.tokens = [];
        if (!Array.isArray(tabletopState.aoeTemplates)) tabletopState.aoeTemplates = [];
        if (!Array.isArray(tabletopState.fogRegions)) tabletopState.fogRegions = [];
        if (!Array.isArray(tabletopState.fogRects)) tabletopState.fogRects = [];
        if (!Array.isArray(tabletopState.textBoxes)) tabletopState.textBoxes = [];
        if (!Array.isArray(tabletopState.drawings)) tabletopState.drawings = [];

        if (d.type === 'TOKEN_MOVE' && d.token) {
            if (inter && inter.type === 'token' && inter.id === d.token.id) return;
            const localIsGm = typeof isEffectiveGmUser === 'function' ? isEffectiveGmUser() : (window.isHostClient === true);
            if (!localIsGm && d.token.hiddenFromPlayers) {
                tabletopState.tokens = tabletopState.tokens.filter(t => t.id !== d.token.id);
                if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
                return;
            }
            const idx = tabletopState.tokens.findIndex(t => t.id === d.token.id);
            if (idx >= 0) Object.assign(tabletopState.tokens[idx], d.token);
            else tabletopState.tokens.push(d.token);
            if (activeModule === 'tabletop') {
                if (typeof updateTabletopTokenDom === 'function' && updateTabletopTokenDom(d.token.id)) return;
                if (!inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            }
            return;
        }
        if (d.type === 'TOKEN_UPSERT' && d.token) {
            if (inter && inter.type === 'token' && inter.id === d.token.id) return;
            const localIsGm = typeof isEffectiveGmUser === 'function' ? isEffectiveGmUser() : (window.isHostClient === true);
            if (!localIsGm && d.token.hiddenFromPlayers) {
                tabletopState.tokens = tabletopState.tokens.filter(t => t.id !== d.token.id);
                if (typeof selectedTabletopTokenId !== 'undefined' && selectedTabletopTokenId === d.token.id) selectedTabletopTokenId = null;
                if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
                return;
            }
            const idx = tabletopState.tokens.findIndex(t => t.id === d.token.id);
            if (idx >= 0) tabletopState.tokens[idx] = Object.assign({}, tabletopState.tokens[idx], d.token);
            else tabletopState.tokens.push(d.token);
            if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            return;
        }
        if (d.type === 'TOKEN_DELETE' && d.tokenId) {
            tabletopState.tokens = tabletopState.tokens.filter(t => t.id !== d.tokenId);
            if (typeof selectedTabletopTokenId !== 'undefined' && selectedTabletopTokenId === d.tokenId) selectedTabletopTokenId = null;
            if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            return;
        }
        if (d.type === 'SHAPE_UPSERT' && d.shape) {
            if (inter && inter.type === 'shape' && inter.id === d.shape.id) return;
            const idx = tabletopState.aoeTemplates.findIndex(s => s.id === d.shape.id);
            if (idx >= 0) tabletopState.aoeTemplates[idx] = Object.assign({}, tabletopState.aoeTemplates[idx], d.shape);
            else tabletopState.aoeTemplates.push(d.shape);
            if (activeModule === 'tabletop') {
                if (typeof updateTabletopShapeDom === 'function' && updateTabletopShapeDom(d.shape.id)) return;
                if (!inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            }
            return;
        }
        if (d.type === 'SHAPE_DELETE' && d.shapeId) {
            tabletopState.aoeTemplates = tabletopState.aoeTemplates.filter(s => s.id !== d.shapeId);
            if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            return;
        }
        if (d.type === 'FOG_UPSERT' && d.fog) {
            if (inter && inter.type === 'fog' && inter.id === d.fog.id) return;
            const idx = tabletopState.fogRegions.findIndex(f => f && f.id === d.fog.id);
            if (idx >= 0) tabletopState.fogRegions[idx] = Object.assign({}, tabletopState.fogRegions[idx], d.fog);
            else tabletopState.fogRegions.push(d.fog);
            tabletopState.fogRects = tabletopState.fogRects.filter(f => f && f.id !== d.fog.id);
            if (activeModule === 'tabletop') {
                if (typeof updateTabletopFogDom === 'function' && updateTabletopFogDom(d.fog.id)) return;
                if (!inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            }
            return;
        }
        if (d.type === 'FOG_DELETE' && d.fogId) {
            tabletopState.fogRegions = tabletopState.fogRegions.filter(f => f && f.id !== d.fogId);
            tabletopState.fogRects = tabletopState.fogRects.filter(f => f && f.id !== d.fogId);
            if (typeof window !== 'undefined' && window.selectedFogId === d.fogId) window.selectedFogId = null;
            if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            return;
        }
        if (d.type === 'FOG_TOGGLE') {
            tabletopState.fogEnabled = Boolean(d.fogEnabled);
            if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            return;
        }
        if (d.type === 'TEXTBOX_UPSERT' && d.textBox) {
            if (inter && inter.type === 'textbox' && inter.id === d.textBox.id) return;
            const localIsGm = typeof isEffectiveGmUser === 'function' ? isEffectiveGmUser() : (window.isHostClient === true);
            if (!localIsGm && d.textBox.hiddenFromPlayers) {
                tabletopState.textBoxes = tabletopState.textBoxes.filter(tb => tb && tb.id !== d.textBox.id);
                if (window.selectedTextBoxId === d.textBox.id) window.selectedTextBoxId = null;
                if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
                return;
            }
            const idx = tabletopState.textBoxes.findIndex(tb => tb && tb.id === d.textBox.id);
            if (idx >= 0) tabletopState.textBoxes[idx] = Object.assign({}, tabletopState.textBoxes[idx], d.textBox);
            else tabletopState.textBoxes.push(d.textBox);
            if (activeModule === 'tabletop') {
                if (typeof updateTabletopTextBoxDom === 'function' && updateTabletopTextBoxDom(d.textBox.id)) return;
                if (!inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            }
            return;
        }
        if (d.type === 'TEXTBOX_DELETE' && d.textBoxId) {
            tabletopState.textBoxes = tabletopState.textBoxes.filter(tb => tb && tb.id !== d.textBoxId);
            if (window.selectedTextBoxId === d.textBoxId) window.selectedTextBoxId = null;
            if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            return;
        }
        if (d.type === 'DRAWING_UPSERT' && d.drawing) {
            if (inter && inter.type === 'drawing' && inter.id === d.drawing.id) return;
            const localIsGm = typeof isEffectiveGmUser === 'function' ? isEffectiveGmUser() : (window.isHostClient === true);
            if (!localIsGm && d.drawing.hiddenFromPlayers) {
                tabletopState.drawings = tabletopState.drawings.filter(dr => dr && dr.id !== d.drawing.id);
                if (window.selectedDrawingId === d.drawing.id) window.selectedDrawingId = null;
                if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
                return;
            }
            const idx = tabletopState.drawings.findIndex(dr => dr && dr.id === d.drawing.id);
            if (idx >= 0) tabletopState.drawings[idx] = Object.assign({}, tabletopState.drawings[idx], d.drawing);
            else tabletopState.drawings.push(d.drawing);
            if (activeModule === 'tabletop') {
                if (typeof updateTabletopDrawingDom === 'function' && updateTabletopDrawingDom(d.drawing.id)) return;
                if (!inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            }
            return;
        }
        if (d.type === 'DRAWING_DELETE' && d.drawingId) {
            tabletopState.drawings = tabletopState.drawings.filter(dr => dr && dr.id !== d.drawingId);
            if (window.selectedDrawingId === d.drawingId) window.selectedDrawingId = null;
            if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            return;
        }
        if (d.type === 'TABLETOP_SCENE_SYNC' && d.scene && typeof d.scene === 'object') {
            Object.assign(tabletopState, d.scene);
            tabletopState.fogRects = [];
            if (typeof selectedTabletopTokenId !== 'undefined') selectedTabletopTokenId = null;
            window.selectedShapeId = null;
            window.selectedTextBoxId = null;
            window.selectedDrawingId = null;
            window.selectedFogId = null;
            if (window.tabletopCamera) window.tabletopCamera.initialized = false;
            if (typeof saveLocalPersistence === 'function') saveLocalPersistence();
            if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            return;
        }
        if (d.type === 'TABLETOP_META' && d.meta) {
            Object.assign(tabletopState, d.meta);
            if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            return;
        }
        if ((d.type === 'CHEST_UPDATE' || d.type === 'CHEST_LOOT') && d.tokenId) {
            const tok = tabletopState.tokens.find(t => t.id === d.tokenId);
            if (tok) {
                if (d.patch && typeof d.patch === 'object') Object.assign(tok, d.patch);
                if (d.updatedToken && typeof d.updatedToken === 'object') Object.assign(tok, d.updatedToken);
            }
            if (typeof refreshOpenChestOrGoldModal === 'function') refreshOpenChestOrGoldModal(d.tokenId);
            if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            return;
        }
        if (d.type === 'GOLD_COLLECT' && d.tokenId) {
            if (d.removed) {
                tabletopState.tokens = tabletopState.tokens.filter(t => t.id !== d.tokenId);
            } else {
                const tok = tabletopState.tokens.find(t => t.id === d.tokenId);
                if (tok && d.remainingGold !== undefined) tok.goldAmount = d.remainingGold;
            }
            if (typeof refreshOpenChestOrGoldModal === 'function') refreshOpenChestOrGoldModal(d.tokenId);
            if (activeModule === 'tabletop' && !inter && typeof renderTabletopModule === 'function') renderTabletopModule();
            return;
        }
        if (d.type === 'COMBAT_PATCH') {
            if (!Array.isArray(combatCards)) combatCards = [];
            if (d.card && d.card.id) {
                const idx = combatCards.findIndex(c => c.id === d.card.id);
                if (idx >= 0) combatCards[idx] = Object.assign({}, combatCards[idx], d.card);
                else combatCards.push(d.card);
            }
            if (d.removeCardId) combatCards = combatCards.filter(c => c.id !== d.removeCardId);
            if (d.combatTurn && typeof d.combatTurn === 'object') {
                window.combatTurnState = Object.assign({}, window.combatTurnState || {}, d.combatTurn);
            }
            try { localStorage.setItem(STORAGE_KEY_CARDS, JSON.stringify(combatCards)); } catch (e) {}
            if (typeof renderCombatHand === 'function') renderCombatHand();
            if (activeModule === 'tabletop') {
                const initHud = document.querySelector('.tt-init-tracker');
                if (initHud && typeof renderDynamicInitiativeTrackerHtml === 'function') {
                    initHud.outerHTML = renderDynamicInitiativeTrackerHtml();
                }
            }
        }
    };

    CompendioNetAdapter.sendDelta = async function(deltaObj, opts = {}) {
        if (!deltaObj || !deltaObj.type) return null;
        if (this.channel && !opts.skipChannel) {
            const fallbackId = window.isHostClient ? 'gm-master' : '';
            this.channel.postMessage({
                type: 'DELTA',
                clientId: window.localClientId,
                senderId: (typeof activePlayerId !== 'undefined' && activePlayerId) ? activePlayerId : fallbackId,
                delta: deltaObj
            });
        }
        if (!serverWritable) return { ok: true, localOnly: true };
        return await this.postSessionPayload({
            delta: deltaObj,
            returnErrorObject: Boolean(opts.returnErrorObject)
        });
    };

    CompendioNetAdapter.sendCursorMove = function(x, y, visible = true) {
        const now = Date.now();
        const rx = Math.round(x);
        const ry = Math.round(y);
        if (visible) {
            if (now - (this._cursorLastSentAt || 0) < 95) return;
            if (this._cursorLastX !== undefined && Math.abs(rx - this._cursorLastX) < 4 && Math.abs(ry - this._cursorLastY) < 4) return;
        }
        this._cursorLastSentAt = now;
        this._cursorLastX = rx;
        this._cursorLastY = ry;
        const p = typeof getActivePlayer === 'function' ? getActivePlayer() : null;
        if (!p || p.isUnauthenticated || !p.id) return;
        const pName = typeof getPlayerDisplayName === 'function' ? getPlayerDisplayName(p) : (p.name || 'Jogador');
        this.sendDelta({
            type: 'CURSOR_MOVE',
            clientId: window.localClientId,
            playerId: p.id,
            playerName: pName,
            color: p.color || '#4fc3f7',
            x: rx,
            y: ry,
            visible
        });
    };

    CompendioNetAdapter.sendRulerUpdate = function(rulerObj, force = false) {
        const now = Date.now();
        if (!force && now - (this._rulerLastSentAt || 0) < 55) return;
        this._rulerLastSentAt = now;
        this.sendDelta({
            type: 'RULER_UPDATE',
            clientId: window.localClientId,
            ruler: Object.assign({}, rulerObj, { clientId: window.localClientId })
        });
    };

    CompendioNetAdapter.sendRulerClear = function(cid = null) {
        this.sendDelta({
            type: 'RULER_CLEAR',
            clientId: cid || window.localClientId
        });
    };

    CompendioNetAdapter.broadcastTokenDelta = function(action, tokenOrId) {
        if (action === 'delete') return this.sendDelta({ type: 'TOKEN_DELETE', tokenId: tokenOrId });
        if (action === 'move') return this.sendDelta({ type: 'TOKEN_MOVE', token: tokenOrId });
        return this.sendDelta({ type: 'TOKEN_UPSERT', token: tokenOrId });
    };

    CompendioNetAdapter.broadcastShapeDelta = function(action, shapeOrId) {
        if (action === 'delete') return this.sendDelta({ type: 'SHAPE_DELETE', shapeId: shapeOrId });
        return this.sendDelta({ type: 'SHAPE_UPSERT', shape: shapeOrId });
    };

    CompendioNetAdapter.broadcastFogDelta = function(action, fogOrFlag) {
        if (action === 'toggle') return this.sendDelta({ type: 'FOG_TOGGLE', fogEnabled: Boolean(fogOrFlag) });
        if (action === 'delete') return this.sendDelta({ type: 'FOG_DELETE', fogId: fogOrFlag });
        return this.sendDelta({ type: 'FOG_UPSERT', fog: fogOrFlag });
    };

    CompendioNetAdapter.broadcastTextBoxDelta = function(action, textBoxOrId) {
        if (action === 'delete') return this.sendDelta({ type: 'TEXTBOX_DELETE', textBoxId: textBoxOrId });
        return this.sendDelta({ type: 'TEXTBOX_UPSERT', textBox: textBoxOrId });
    };

    CompendioNetAdapter.broadcastDrawingDelta = function(action, drawingOrId) {
        if (action === 'delete') return this.sendDelta({ type: 'DRAWING_DELETE', drawingId: drawingOrId });
        return this.sendDelta({ type: 'DRAWING_UPSERT', drawing: drawingOrId });
    };

    CompendioNetAdapter.broadcastTabletopSceneSync = function(scenePayload) {
        return this.sendDelta({ type: 'TABLETOP_SCENE_SYNC', scene: scenePayload });
    };

    CompendioNetAdapter.broadcastTabletopMeta = function(metaObj) {
        return this.sendDelta({ type: 'TABLETOP_META', meta: metaObj });
    };

    CompendioNetAdapter.broadcastChestLoot = async function(payload) {
        if (!serverWritable) return { ok: true, localOnly: true };
        return await this.sendDelta(Object.assign({ type: 'CHEST_LOOT' }, payload), { returnErrorObject: true });
    };

    CompendioNetAdapter.broadcastGoldCollect = async function(payload) {
        if (!serverWritable) return { ok: true, localOnly: true };
        return await this.sendDelta(Object.assign({ type: 'GOLD_COLLECT' }, payload), { returnErrorObject: true });
    };

    CompendioNetAdapter.broadcastCombatPatch = function(patch) {
        return this.sendDelta(Object.assign({ type: 'COMBAT_PATCH' }, patch));
    };

    CompendioNetAdapter.broadcastCombat = function() {
        const isHostGm = (window.isHostClient === true) && (typeof isEffectiveGmUser === 'function' ? isEffectiveGmUser() : true);
        if (this.channel && isHostGm) {
            this.channel.postMessage({
                type: 'COMBAT_SYNC',
                senderId: activePlayerId,
                combatCards,
                combatTurn: window.combatTurnState
            });
        }
        if (!isHostGm) return;
        this.postSessionPayload({
            combatCards,
            combatTurn: window.combatTurnState
        });
    };

    CompendioNetAdapter.broadcastRules = function() {
        if (this.channel) {
            this.channel.postMessage({
                type: 'RULES_SYNC',
                senderId: activePlayerId,
                rules: window.activeRulesConfig,
                activeMods: window.installedMods
            });
        }
        this.postSessionPayload({
            rules: window.activeRulesConfig,
            activeMods: window.installedMods
        });
    };

    CompendioNetAdapter.sendDiceRoll = async function(rollRecord) {
        if (this.channel) {
            this.channel.postMessage({ type: 'DICE_ROLL', senderId: activePlayerId, roll: rollRecord });
        }
        await this.postSessionPayload({ delta: { type: 'DICE_ROLL', roll: rollRecord } });
    };

    CompendioNetAdapter.clearDiceLog = async function() {
        if (this.channel) {
            this.channel.postMessage({ type: 'DICE_CLEAR', senderId: activePlayerId });
        }
        await this.postSessionPayload({ delta: { type: 'DICE_CLEAR' } });
    };

    CompendioNetAdapter.sendMapPing = async function(pingObj) {
        if (pingObj && pingObj.id) {
            this._seenPingIds = this._seenPingIds || new Set();
            this._seenPingIds.add(pingObj.id);
        }
        if (this.channel) {
            this.channel.postMessage({ type: 'MAP_PING', senderId: activePlayerId, senderClientId: window.localClientId, ping: pingObj });
        }
        await this.postSessionPayload({ delta: { type: 'MAP_PING', ping: pingObj } });
    };

    CompendioNetAdapter._hasLocalHostCampaignData = function() {
        try {
            if (Array.isArray(charactersData) && charactersData.length > 0) return true;
            if (Array.isArray(playersData) && playersData.some(p => p && p.id !== 'gm-master' && p.role !== 'gm')) return true;
            if (typeof tabletopState === 'object' && tabletopState) {
                if ((tabletopState.tokens && tabletopState.tokens.length > 0) || Boolean(tabletopState.mapPath)) return true;
                if ((tabletopState.aoeTemplates && tabletopState.aoeTemplates.length > 0) || (tabletopState.fogRegions && tabletopState.fogRegions.length > 0)) return true;
            }
            if (Array.isArray(questsData) && questsData.length > 0) return true;
            if (Array.isArray(hitDiceData) && hitDiceData.length > 0) return true;
            if (Array.isArray(combatCards) && combatCards.length > 0) return true;
            if (typeof entityKnowledge === 'object' && entityKnowledge && Object.keys(entityKnowledge).length > 0) return true;
        } catch (e) {}
        return false;
    };

    const _baseBroadcastTabletop = CompendioNetAdapter.broadcastTabletop ? CompendioNetAdapter.broadcastTabletop.bind(CompendioNetAdapter) : null;
    CompendioNetAdapter.broadcastTabletop = function() {
        if (window.isHostClient === true) this._lastHostLocalTabletopMutationAt = Date.now();
        if (_baseBroadcastTabletop) return _baseBroadcastTabletop();
        if (this.channel) this.channel.postMessage({ type: 'TABLETOP_SYNC', senderId: activePlayerId, state: tabletopState });
        return this.syncServerSession();
    };

    CompendioNetAdapter.syncServerSession = async function(syncOpts = {}) {
        const forceCatalog = Boolean(syncOpts && syncOpts.forceCatalog);
        if (forceCatalog) this._syncForceCatalogPending = true;
        if (this._syncInFlight) {
            this._syncQueuedAgain = true;
            return this._activeSyncPromise || null;
        }
        const runSyncOnce = async () => {
            const needForceCatalog = Boolean(this._syncForceCatalogPending);
            this._syncForceCatalogPending = false;
            const activeP = typeof getActivePlayer === 'function' ? getActivePlayer() : null;
            if (window.isHostClient !== true) {
                if (!window.hasReceivedHostSessionSnapshot) return;
                if (!activeP || activeP.isUnauthenticated || !activeP.id || activeP.role === 'gm') return;
                const ownChars = Array.isArray(charactersData) ? charactersData.filter(c => c && c.ownerId === activeP.id) : [];
                await this.postSessionPayload({ characters: ownChars }, { timeoutMs: 15000 });
                return;
            }
            const senderIsGm = (window.isHostClient === true) && activeP && activeP.role === 'gm';
            const payload = {
                baseRevision: Number(this._lastServerRevision) || 0,
                players: playersData,
                characters: charactersData,
                tabletop: tabletopState,
                combatCards,
                combatTurn: window.combatTurnState,
                diceLog: window.diceLogData,
                rules: window.activeRulesConfig,
                activeMods: window.installedMods
            };
            let sentCompJson = null;
            if (senderIsGm) {
                payload.knowledge = entityKnowledge;
                if (typeof compendioData !== 'undefined') {
                    // Envia o catálogo completo apenas na primeira sincronização, quando houver alteração real ou quando forceCatalog=true
                    let curCompJson = '';
                    try { curCompJson = JSON.stringify(compendioData); } catch (e) {}
                    if (needForceCatalog || !this._hasSyncedCatalogOnce || !curCompJson || curCompJson !== this._lastSentCatalogJson) {
                        payload.compendioData = compendioData;
                        sentCompJson = curCompJson;
                    }
                }
                if (typeof questsData !== 'undefined') payload.quests = questsData;
                if (typeof hitDiceData !== 'undefined') payload.hitDice = hitDiceData;
                if (typeof CompendioWildMagic !== 'undefined' && CompendioWildMagic.isAuthorized()) {
                    payload.wildMagic = CompendioWildMagic.exportStateForBackup();
                    this._lastWildMagicJson = JSON.stringify(payload.wildMagic);
                }
            }
            const resData = await this.postSessionPayload(payload, { timeoutMs: 25000 });
            if (resData && resData.ok && sentCompJson !== null) {
                this._hasSyncedCatalogOnce = true;
                this._lastSentCatalogJson = sentCompJson;
            }
        };

        this._syncInFlight = true;
        this._syncQueuedAgain = false;
        this._activeSyncPromise = (async () => {
            try {
                await runSyncOnce();
                while (this._syncQueuedAgain) {
                    this._syncQueuedAgain = false;
                    await runSyncOnce();
                }
            } finally {
                this._syncInFlight = false;
                this._activeSyncPromise = null;
            }
        })();
        return await this._activeSyncPromise;
    };
})();
